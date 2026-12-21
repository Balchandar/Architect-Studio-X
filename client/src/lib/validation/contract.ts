// Validation rule contract. Deterministic, AI-independent, versioned.
// See docs/VALIDATION_FRAMEWORK.md.

import type { ArchitectureGraph, Connection, ServiceNode } from '@/types/graph';
import type { Confidence, Severity } from '@/types/insights';

/**
 * What a finding is allowed to claim:
 *  - fact:       directly provable from the modelled graph ("this link is
 *                declared plaintext"). Says nothing about the real system
 *                beyond what the model declares.
 *  - assumption: inferred from INCOMPLETE information ("no redundancy is
 *                modelled; if none exists this is a single point of
 *                failure"). Must never be presented as a verified violation.
 *  - policy:     evaluated against an explicit organizational policy
 *                supplied in configuration.
 *  - runtime:    verified against live infrastructure/telemetry. No rule
 *                produces this today — reserved for integrations.
 */
export type FindingKind = 'fact' | 'assumption' | 'policy' | 'runtime';

export type RuleCategory =
  | 'security'
  | 'reliability'
  | 'scalability'
  | 'performance'
  | 'observability'
  | 'cost'
  | 'data-governance'
  | 'cloud';

export interface GraphIndex {
  byId: Map<string, ServiceNode>;
  /** Directed adjacency; bidirectional links appear in both directions. */
  out: Map<string, Connection[]>;
  in: Map<string, Connection[]>;
}

export function buildIndex(graph: ArchitectureGraph): GraphIndex {
  const byId = new Map(graph.services.map((s) => [s.id, s]));
  const out = new Map<string, Connection[]>();
  const inn = new Map<string, Connection[]>();
  const push = (m: Map<string, Connection[]>, k: string, c: Connection) => {
    const l = m.get(k);
    if (l) l.push(c);
    else m.set(k, [c]);
  };
  for (const c of graph.connections) {
    push(out, c.source, c);
    push(inn, c.target, c);
    if (c.direction === 'bidirectional') {
      push(out, c.target, c);
      push(inn, c.source, c);
    }
  }
  return { byId, out, in: inn };
}

export function neighborsOut(idx: GraphIndex, id: string): string[] {
  return (idx.out.get(id) ?? []).map((c) => (c.source === id ? c.target : c.source));
}
export function neighborsIn(idx: GraphIndex, id: string): string[] {
  return (idx.in.get(id) ?? []).map((c) => (c.target === id ? c.source : c.target));
}

export interface RuleContext {
  graph: ArchitectureGraph;
  index: GraphIndex;
  /** Rule parameters from the active policy (already merged with defaults). */
  params: Record<string, unknown>;
}

export interface RuleFinding {
  /** Stable finding id (unique per rule + subject). Used for before/after deltas. */
  id: string;
  title: string;
  detail: string;
  affectedNodeIds?: string[];
  /** Override the rule's default kind/severity/confidence for this finding. */
  kind?: FindingKind;
  severity?: Severity;
  confidence?: Confidence;
  /** Concrete graph facts that support the finding (ids, field values, paths). */
  evidence: string[];
  remediation?: string;
}

export interface ValidationRule {
  id: string;
  version: number;
  category: RuleCategory;
  kind: FindingKind;
  defaultSeverity: Severity;
  confidence: Confidence;
  title: string;
  description: string;
  remediation: string;
  defaultParams?: Record<string, unknown>;
  /** Off unless a policy enables it (e.g. rules that need org parameters). */
  enabledByDefault?: boolean;
  /** Skip evaluation when the rule cannot meaningfully apply. */
  appliesTo?: (ctx: RuleContext) => boolean;
  evaluate: (ctx: RuleContext) => RuleFinding[];
}
