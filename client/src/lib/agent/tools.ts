// Client-side agent tool registry. Tools EXECUTE here, against the
// local-first workspace; their definitions (descriptions + JSON Schemas that
// the model sees) are owned by the server (server/src/ai/agentTools.ts), and
// tools.test.ts asserts the two agree.
//
// Invariants:
// - read tools are pure functions of (graph, intent);
// - propose_mutations only CAPTURES a raw plan: it never touches the graph.
//   The plan then goes through rawPlanToPlan (sanitiser) and the human
//   approval modal, exactly like single-shot plans;
// - every result is size-capped and returned as data, never as instructions.

import type { ArchitectureGraph, ServiceNode } from '@/types/graph';
import type { IntentState } from '@/types/intent';
import type { RawPlan } from '@/lib/ai/planner';
import { blastRadius, detectSPOFs, downstreamDependencies, upstreamDependencies } from '@/lib/graph/queries';
import { runValidation } from '@/lib/validation/engine';

export type ToolKind = 'read' | 'propose';

export interface ToolContext {
  graph: ArchitectureGraph;
  intent: IntentState;
}

type Args = Record<string, unknown>;
type Check = { ok: true; value: Args } | { ok: false; error: string };

export interface AgentTool {
  name: string;
  kind: ToolKind;
  validate(args: unknown): Check;
  run(ctx: ToolContext, args: Args): unknown;
}

/** Maximum characters of a serialised tool result sent back to the model. */
export const MAX_TOOL_RESULT_CHARS = 12_000;
const PAGE_SIZE = 25;

// ── argument validation (mirrors the server JSON Schemas) ─────────────────

interface FieldSpec {
  type: 'string' | 'integer' | 'array' | 'object';
  required?: boolean;
  enum?: readonly string[];
  min?: number;
  maxItems?: number;
}

function check(spec: Record<string, FieldSpec>) {
  return (args: unknown): Check => {
    if (args === undefined || args === null) args = {};
    if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
    const a = args as Args;
    for (const k of Object.keys(a)) if (!(k in spec)) return { ok: false, error: `unknown argument "${k}"` };
    for (const [k, f] of Object.entries(spec)) {
      const v = a[k];
      if (v === undefined) {
        if (f.required) return { ok: false, error: `missing required argument "${k}"` };
        continue;
      }
      const bad =
        (f.type === 'string' && (typeof v !== 'string' || v.length > 500)) ||
        (f.type === 'integer' && (!Number.isInteger(v) || (f.min !== undefined && (v as number) < f.min))) ||
        (f.type === 'array' && (!Array.isArray(v) || (f.maxItems !== undefined && v.length > f.maxItems))) ||
        (f.type === 'object' && (typeof v !== 'object' || v === null || Array.isArray(v)));
      if (bad) return { ok: false, error: `argument "${k}" must be ${f.type}` };
      if (f.enum && !f.enum.includes(v as string)) return { ok: false, error: `argument "${k}" must be one of ${f.enum.join(', ')}` };
    }
    return { ok: true, value: a };
  };
}

/** Exposed for the contract test against the server schemas. */
export const TOOL_ARG_SPECS: Record<string, Record<string, FieldSpec>> = {
  workspace_overview: {},
  find_services: { query: { type: 'string' }, type: { type: 'string' }, page: { type: 'integer', min: 0 } },
  get_service: { id: { type: 'string', required: true } },
  dependencies: {
    id: { type: 'string', required: true },
    direction: { type: 'string', required: true, enum: ['upstream', 'downstream'] },
  },
  blast_radius: { id: { type: 'string', required: true } },
  find_spofs: {},
  run_validation: {},
  propose_mutations: {
    summary: { type: 'string', required: true },
    rationale: { type: 'string' },
    mutations: { type: 'array', required: true, maxItems: 40 },
  },
};

// ── helpers ───────────────────────────────────────────────────────────────

const brief = (s: ServiceNode) => ({ id: s.id, name: s.name, type: s.type, region: s.region, criticality: s.criticality });

function countBy<T>(items: T[], key: (t: T) => string | undefined) {
  const out: Record<string, number> = {};
  for (const i of items) {
    const k = key(i) ?? 'unset';
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function requireService(ctx: ToolContext, id: unknown): ServiceNode {
  const s = ctx.graph.services.find((x) => x.id === id);
  if (!s) throw new ToolError(`no service with id "${String(id)}"; use find_services to look up ids`);
  return s;
}

export class ToolError extends Error {}

// ── registry ──────────────────────────────────────────────────────────────

const defs: Record<string, Omit<AgentTool, 'name' | 'validate'>> = {
  workspace_overview: {
    kind: 'read',
    run: ({ graph, intent }) => ({
      name: graph.metadata.name,
      services: graph.services.length,
      connections: graph.connections.length,
      byType: countBy(graph.services, (s) => s.type),
      byRegion: countBy(graph.services, (s) => s.region),
      byZone: countBy(graph.services, (s) => s.group),
      intent: {
        constraints: intent.constraints,
        compliance: intent.compliance,
        preferredStack: intent.preferredStack,
        avoid: intent.avoid,
        budget: intent.budget || undefined,
      },
    }),
  },
  find_services: {
    kind: 'read',
    run: ({ graph }, a) => {
      const q = typeof a.query === 'string' ? a.query.toLowerCase() : '';
      const matches = graph.services.filter(
        (s) =>
          (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) &&
          (typeof a.type !== 'string' || s.type === a.type),
      );
      const page = typeof a.page === 'number' ? a.page : 0;
      return {
        total: matches.length,
        page,
        services: matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(brief),
        hasMore: (page + 1) * PAGE_SIZE < matches.length,
      };
    },
  },
  get_service: {
    kind: 'read',
    run: (ctx, a) => {
      const s = requireService(ctx, a.id);
      const conn = (c: ArchitectureGraph['connections'][number]) => ({
        id: c.id,
        source: c.source,
        target: c.target,
        protocol: c.protocol,
        encryption: c.encryption,
      });
      return {
        service: { ...s, position: undefined },
        inbound: ctx.graph.connections.filter((c) => c.target === s.id).map(conn),
        outbound: ctx.graph.connections.filter((c) => c.source === s.id).map(conn),
      };
    },
  },
  dependencies: {
    kind: 'read',
    run: (ctx, a) => {
      requireService(ctx, a.id);
      const r =
        a.direction === 'upstream'
          ? upstreamDependencies(ctx.graph, a.id as string)
          : downstreamDependencies(ctx.graph, a.id as string);
      return { direction: a.direction, serviceIds: r.serviceIds, depthById: r.depthById };
    },
  },
  blast_radius: {
    kind: 'read',
    run: (ctx, a) => {
      requireService(ctx, a.id);
      return blastRadius(ctx.graph, a.id as string);
    },
  },
  find_spofs: { kind: 'read', run: ({ graph }) => ({ spofs: detectSPOFs(graph) }) },
  run_validation: {
    kind: 'read',
    run: ({ graph }) => ({
      findings: runValidation(graph).map((i) => ({
        id: i.id,
        category: i.category,
        severity: i.severity,
        title: i.title,
        affected: i.affectedNodeIds,
      })),
    }),
  },
  propose_mutations: {
    kind: 'propose',
    // Captured by the loop; returns an acknowledgement only.
    run: () => ({ received: true, note: 'Plan submitted for human approval. Do not call further tools.' }),
  },
};

export const AGENT_TOOLS: Record<string, AgentTool> = Object.fromEntries(
  Object.entries(defs).map(([name, d]) => [name, { name, ...d, validate: check(TOOL_ARG_SPECS[name]) }]),
);

export const READ_TOOL_NAMES = Object.values(AGENT_TOOLS)
  .filter((t) => t.kind === 'read')
  .map((t) => t.name);
export const ALL_TOOL_NAMES = Object.keys(AGENT_TOOLS);

/** Turn propose_mutations arguments into the planner's RawPlan shape. */
export function toRawPlan(args: Args): RawPlan {
  return {
    summary: typeof args.summary === 'string' ? args.summary : undefined,
    rationale: typeof args.rationale === 'string' ? args.rationale : undefined,
    mutations: Array.isArray(args.mutations) ? (args.mutations as RawPlan['mutations']) : [],
  };
}

/** Serialise a tool result for the model, capped and marked as data. */
export function serialiseResult(result: unknown): string {
  const text = JSON.stringify(result);
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return JSON.stringify({
    truncated: true,
    note: 'Result exceeded the size limit; narrow the query (e.g. find_services with a filter or page).',
    preview: text.slice(0, MAX_TOOL_RESULT_CHARS - 200),
  });
}
