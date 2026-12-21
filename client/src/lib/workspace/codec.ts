// Serialize / validated-deserialize `.asx` workspace documents.
// Every load path (localStorage, file import, future server) goes through
// parseWorkspace(); nothing is trusted because it came from "our" storage.

import { canonicalJSON, sha256Hex } from '@/lib/graph/integrity';
import { validateConnection, validateServiceNode } from '@/lib/graph/schema';
import { verifyAuditChain } from '@/lib/audit/audit';
import type { ArchitectureGraph } from '@/types/graph';
import type { IntentState } from '@/types/intent';
import {
  BLANK_INTENT,
  CURRENT_SCHEMA_VERSION,
  MAX_WORKSPACE_BYTES,
  WORKSPACE_FORMAT,
  type ParseResult,
  type WorkspaceContent,
  type WorkspaceDocument,
} from './format';
import { migrateV1 } from './migrate';

export const APP_VERSION = '0.2.0';

export function contentHash(content: WorkspaceContent): string {
  return sha256Hex(canonicalJSON(content));
}

export function buildDocument(
  content: WorkspaceContent,
  meta: { projectId: string; createdAt: string; savedAt?: string },
): WorkspaceDocument {
  return {
    format: WORKSPACE_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    projectId: meta.projectId,
    createdAt: meta.createdAt,
    savedAt: meta.savedAt ?? new Date().toISOString(),
    generator: { app: 'architect-studio-x', version: APP_VERSION },
    content,
    integrity: { algorithm: 'sha256', contentHash: contentHash(content) },
  };
}

export function serializeWorkspace(doc: WorkspaceDocument, pretty = false): string {
  return pretty ? JSON.stringify(doc, null, 2) : JSON.stringify(doc);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

export function validateGraph(g: unknown, where = 'graph'): string[] {
  if (!isObj(g)) return [`${where} must be an object`];
  const e: string[] = [];
  if (!Array.isArray(g.services)) e.push(`${where}.services must be an array`);
  if (!Array.isArray(g.connections)) e.push(`${where}.connections must be an array`);
  if (!Array.isArray(g.constraints)) e.push(`${where}.constraints must be an array`);
  if (!Array.isArray(g.decisions)) e.push(`${where}.decisions must be an array`);
  if (!isObj(g.metadata)) e.push(`${where}.metadata must be an object`);
  else {
    if (!isStr(g.metadata.name)) e.push(`${where}.metadata.name must be a string`);
    if (!isStr(g.metadata.createdAt)) e.push(`${where}.metadata.createdAt must be a string`);
    const r = g.metadata.revision;
    if (r !== undefined && !(Number.isInteger(r) && (r as number) >= 0)) e.push(`${where}.metadata.revision invalid`);
  }
  if (e.length) return e;
  const services = g.services as unknown[];
  const connections = g.connections as unknown[];
  services.forEach((s, i) => e.push(...validateServiceNode(s, `${where}.services[${i}]`)));
  connections.forEach((c, i) => e.push(...validateConnection(c, `${where}.connections[${i}]`)));
  if (e.length) return e.slice(0, 50);
  const ids = new Set<string>();
  for (const s of services as { id: string }[]) {
    if (ids.has(s.id)) e.push(`${where}: duplicate service id "${s.id}"`);
    ids.add(s.id);
  }
  const cids = new Set<string>();
  for (const c of connections as { id: string; source: string; target: string }[]) {
    if (cids.has(c.id)) e.push(`${where}: duplicate connection id "${c.id}"`);
    cids.add(c.id);
    if (!ids.has(c.source) || !ids.has(c.target)) e.push(`${where}: connection "${c.id}" references a missing service`);
  }
  return e.slice(0, 50);
}

function normalizeIntent(v: unknown, warnings: string[]): IntentState {
  if (v === undefined) return { ...BLANK_INTENT };
  if (!isObj(v)) {
    warnings.push('intent was not an object and was reset');
    return { ...BLANK_INTENT };
  }
  const out: IntentState = { ...BLANK_INTENT };
  for (const key of Object.keys(BLANK_INTENT) as (keyof IntentState)[]) {
    const def = BLANK_INTENT[key];
    const val = v[key];
    if (val === undefined) continue;
    if (Array.isArray(def)) {
      if (Array.isArray(val) && val.every(isStr)) (out[key] as string[]) = val.slice(0, 100);
      else warnings.push(`intent.${key} ignored (expected string list)`);
    } else if (key === 'model') {
      if (['auto', 'gpt', 'claude', 'gemini', 'ollama'].includes(val as string)) out.model = val as IntentState['model'];
      else warnings.push('intent.model ignored (unknown model)');
    } else if (isStr(val)) {
      (out[key] as string) = val;
    } else warnings.push(`intent.${key} ignored (expected string)`);
  }
  return out;
}

/** Validates and normalizes content; returns errors that make it unusable. */
export function validateContent(raw: unknown): { content?: WorkspaceContent; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(raw)) return { errors: ['content must be an object'], warnings };
  errors.push(...validateGraph(raw.graph));
  const versions = raw.versions ?? [];
  if (!Array.isArray(versions)) errors.push('versions must be an array');
  else
    versions.forEach((v, i) => {
      if (!isObj(v) || !isStr(v.id) || !isStr(v.label) || !isStr(v.createdAt)) errors.push(`versions[${i}] malformed`);
      else errors.push(...validateGraph(v.graph, `versions[${i}].graph`));
    });
  const events = raw.events ?? [];
  if (!Array.isArray(events) || !events.every((e) => isObj(e) && isStr(e.id) && isStr(e.kind) && isStr(e.at)))
    errors.push('events must be an array of {id, kind, at, message}');
  const adrDrafts = raw.adrDrafts ?? [];
  if (!Array.isArray(adrDrafts) || !adrDrafts.every((d) => isObj(d) && isStr(d.id) && isStr(d.title)))
    errors.push('adrDrafts must be an array of {id, title, ...}');
  const audit = raw.audit ?? [];
  if (!Array.isArray(audit)) errors.push('audit must be an array');
  if (raw.plannerPrompt !== undefined && !isStr(raw.plannerPrompt)) warnings.push('plannerPrompt ignored (not a string)');
  if (errors.length) return { errors: errors.slice(0, 50), warnings };

  const auditCheck = verifyAuditChain(audit as never);
  if (!auditCheck.ok) {
    warnings.push(`audit chain failed verification at entry ${auditCheck.brokenAt} (${auditCheck.reason}); history may have been edited`);
  }
  return {
    errors,
    warnings,
    content: {
      graph: raw.graph as ArchitectureGraph,
      versions: versions as WorkspaceContent['versions'],
      events: events as WorkspaceContent['events'],
      adrDrafts: adrDrafts as WorkspaceContent['adrDrafts'],
      intent: normalizeIntent(raw.intent, warnings),
      plannerPrompt: isStr(raw.plannerPrompt) ? raw.plannerPrompt : '',
      audit: audit as WorkspaceContent['audit'],
    },
  };
}

export function parseWorkspace(text: string, opts: { newProjectId?: () => string } = {}): ParseResult {
  if (text.length > MAX_WORKSPACE_BYTES) {
    return { ok: false, error: { kind: 'too-large', message: `Workspace exceeds ${MAX_WORKSPACE_BYTES} bytes` } };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: { kind: 'invalid-json', message: `Not valid JSON: ${(err as Error).message}` } };
  }
  if (!isObj(raw)) return { ok: false, error: { kind: 'unknown-format', message: 'Workspace must be a JSON object' } };

  // Legacy v1 (localStorage snapshot, no envelope, no checksum).
  if (raw.version === 1 && raw.format === undefined) {
    const migrated = migrateV1(raw, opts.newProjectId);
    if (!migrated.ok) return migrated;
    const checked = validateContent(migrated.doc.content);
    if (!checked.content) {
      return { ok: false, error: { kind: 'schema-invalid', message: 'Legacy workspace is invalid', details: checked.errors } };
    }
    const doc = buildDocument(checked.content, migrated.doc);
    return { ok: true, doc, migratedFrom: 1, warnings: [...migrated.warnings, ...checked.warnings] };
  }

  if (raw.format !== WORKSPACE_FORMAT) {
    return { ok: false, error: { kind: 'unknown-format', message: 'Not an Architect Studio X workspace' } };
  }
  if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      error: {
        kind: 'unsupported-version',
        message: `Workspace schema ${String(raw.schemaVersion)} is newer than this app supports (${CURRENT_SCHEMA_VERSION}); upgrade the app.`,
      },
    };
  }
  if (raw.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    return { ok: false, error: { kind: 'unsupported-version', message: `Unknown schema version ${raw.schemaVersion}` } };
  }
  if (!isStr(raw.projectId) || !/^[A-Za-z0-9_-]{6,64}$/.test(raw.projectId)) {
    return { ok: false, error: { kind: 'schema-invalid', message: 'projectId missing or invalid' } };
  }
  const integrity = raw.integrity;
  if (!isObj(integrity) || integrity.algorithm !== 'sha256' || !isStr(integrity.contentHash)) {
    return { ok: false, error: { kind: 'schema-invalid', message: 'integrity block missing' } };
  }
  // Checksum is computed over the content exactly as stored, before any
  // normalization, so a single flipped byte is detected.
  if (contentHash(raw.content as WorkspaceContent) !== integrity.contentHash) {
    return {
      ok: false,
      error: { kind: 'checksum-mismatch', message: 'Workspace content does not match its checksum (corrupted or edited)' },
    };
  }
  const checked = validateContent(raw.content);
  if (!checked.content) {
    return { ok: false, error: { kind: 'schema-invalid', message: 'Workspace content is invalid', details: checked.errors } };
  }
  const doc: WorkspaceDocument = {
    format: WORKSPACE_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    projectId: raw.projectId,
    createdAt: isStr(raw.createdAt) ? raw.createdAt : checked.content.graph.metadata.createdAt,
    savedAt: isStr(raw.savedAt) ? raw.savedAt : '',
    generator: { app: 'architect-studio-x', version: APP_VERSION },
    content: checked.content,
    integrity: { algorithm: 'sha256', contentHash: contentHash(checked.content) },
  };
  return { ok: true, doc, warnings: checked.warnings };
}
