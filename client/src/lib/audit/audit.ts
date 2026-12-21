// Structured, hash-chained audit events.
//
// Guarantees (application level only — see docs/SECURITY_ASSESSMENT.md §6):
//   * Append-only API: there is no update or delete function.
//   * Each event commits to its predecessor (`prevHash`) and its own content
//     (`hash`), so any edit, reorder or deletion inside the chain is
//     DETECTABLE by verifyAuditChain().
// Non-guarantees: someone with write access to the storage can truncate the
// tail or rewrite the whole chain consistently. Tamper RESISTANCE requires an
// external anchor (server-side WORM storage, signed checkpoints) — planned
// with server persistence.

import { canonicalJSON, sha256Hex } from '@/lib/graph/integrity';

export type AuditEventType =
  | 'plan.proposed'
  | 'plan.approved'
  | 'plan.rejected'
  | 'plan.conflict'
  | 'plan.reverted'
  | 'graph.mutated'
  | 'document.created'
  | 'document.replaced'
  | 'document.imported'
  | 'document.recovered'
  | 'version.saved'
  | 'version.restored';

export interface AuditActor {
  type: 'user' | 'ai' | 'system';
  /** Stable identifier: OIDC subject when signed in, 'local-user' offline. */
  id: string;
}

export interface AuditEventInput {
  type: AuditEventType;
  actor: AuditActor;
  projectId: string;
  organizationId?: string;
  workspaceId?: string;
  planId?: string;
  mutationIds?: string[];
  previousRevision?: number;
  newRevision?: number;
  beforeHash?: string;
  afterHash?: string;
  decision?: 'approved' | 'rejected';
  correlationId?: string;
  /** Small, JSON-serializable supporting facts (counts, reasons, provider). */
  evidence?: Record<string, unknown>;
}

export interface AuditEvent extends AuditEventInput {
  seq: number;
  id: string;
  at: string;
  prevHash: string;
  hash: string;
}

export const GENESIS_HASH = '0'.repeat(64);

function eventHash(e: Omit<AuditEvent, 'hash'>): string {
  return sha256Hex(canonicalJSON(e));
}

export function appendAuditEvent(
  chain: readonly AuditEvent[],
  input: AuditEventInput,
  at: string = new Date().toISOString(),
): AuditEvent[] {
  const prev = chain.at(-1);
  const seq = prev ? prev.seq + 1 : 1;
  const body: Omit<AuditEvent, 'hash'> = {
    ...JSON.parse(JSON.stringify(input)),
    seq,
    id: `aud_${seq.toString(36)}_${sha256Hex(at + seq + input.type).slice(0, 8)}`,
    at,
    prevHash: prev ? prev.hash : GENESIS_HASH,
  };
  return [...chain, { ...body, hash: eventHash(body) }];
}

export type ChainVerification = { ok: true; length: number } | { ok: false; brokenAt: number; reason: string };

export function verifyAuditChain(chain: readonly AuditEvent[]): ChainVerification {
  let prevHash = GENESIS_HASH;
  let prevSeq = 0;
  for (let i = 0; i < chain.length; i++) {
    const e = chain[i];
    if (e.seq !== prevSeq + 1) return { ok: false, brokenAt: i, reason: 'sequence gap or reorder' };
    if (e.prevHash !== prevHash) return { ok: false, brokenAt: i, reason: 'previous-hash mismatch' };
    const { hash, ...body } = e;
    if (eventHash(body) !== hash) return { ok: false, brokenAt: i, reason: 'content hash mismatch' };
    prevHash = hash;
    prevSeq = e.seq;
  }
  return { ok: true, length: chain.length };
}
