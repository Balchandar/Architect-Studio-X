// Server-owned agent tool catalogue. The browser asks for tools BY NAME; the
// server expands names into the definitions sent upstream. A client therefore
// cannot inject tool definitions or descriptions (which are prompt text), and
// which tools a principal may be offered is decided here, server-side.
//
// Tools EXECUTE in the browser against the local-first workspace (the server
// never holds the graph). The server controls what the model is offered,
// logs what the model asks for, and gates propose-tools by role. It cannot
// control what client code does with a tool call; see docs/AI_AGENT_PLAN.md §3.
//
// The client keeps hand-written argument validators for each tool; a client
// test asserts they agree with the schemas below.

import { can, type Permission, type Role } from '../security/rbac.js';

export interface AgentToolDef {
  name: string;
  /** read: inspects the workspace. propose: produces a proposal a human approves. */
  kind: 'read' | 'propose';
  /** Permission required (in addition to ai:invoke) to be offered this tool. */
  permission: Permission;
  description: string;
  parameters: Record<string, unknown>;
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const AGENT_TOOLS: readonly AgentToolDef[] = [
  {
    name: 'workspace_overview',
    kind: 'read',
    permission: 'project:read',
    description: 'Summary of the architecture: counts by type, region and zone, and the intent constraints.',
    parameters: obj({}),
  },
  {
    name: 'find_services',
    kind: 'read',
    permission: 'project:read',
    description: 'Search services by case-insensitive name/id substring and/or exact type. Paged, max 25 per page.',
    parameters: obj({
      query: str('Substring of name or id'),
      type: str('Exact service type, e.g. database, gateway, cache'),
      page: { type: 'integer', minimum: 0, description: 'Zero-based page' },
    }),
  },
  {
    name: 'get_service',
    kind: 'read',
    permission: 'project:read',
    description: 'Full details of one service and its direct inbound/outbound connections.',
    parameters: obj({ id: str('Service id') }, ['id']),
  },
  {
    name: 'dependencies',
    kind: 'read',
    permission: 'project:read',
    description: 'Transitive upstream (callers) or downstream (callees) dependencies of a service.',
    parameters: obj(
      { id: str('Service id'), direction: str('upstream or downstream', { enum: ['upstream', 'downstream'] }) },
      ['id', 'direction'],
    ),
  },
  {
    name: 'blast_radius',
    kind: 'read',
    permission: 'project:read',
    description: 'Services affected if the given service fails, with criticality.',
    parameters: obj({ id: str('Service id') }, ['id']),
  },
  {
    name: 'find_spofs',
    kind: 'read',
    permission: 'project:read',
    description: 'Single points of failure detected in the graph.',
    parameters: obj({}),
  },
  {
    name: 'run_validation',
    kind: 'read',
    permission: 'project:read',
    description: 'Run the deterministic validation rules. Returns findings with rule ids and severities.',
    parameters: obj({}),
  },
  {
    name: 'propose_mutations',
    kind: 'propose',
    permission: 'project:write',
    description:
      'Submit the final plan. It is NOT applied: it is shown to a human for approval. Call exactly once, last. ' +
      'Actions: add_service, remove_service, update_service, add_connection, remove_connection, update_connection, ' +
      'add_region, update_runtime, update_security, update_metadata.',
    parameters: obj(
      {
        summary: str('One sentence describing the change'),
        rationale: str('Why, citing tool findings where relevant'),
        mutations: {
          type: 'array',
          maxItems: 40,
          items: obj({ action: str('Mutation action'), payload: { type: 'object' } }, ['action', 'payload']),
        },
      },
      ['summary', 'mutations'],
    ),
  },
];

export const AGENT_TOOL_NAMES = new Set(AGENT_TOOLS.map((t) => t.name));

/** OpenAI-compatible `tools` array for the given names. */
export function toolDefinitions(names: readonly string[]) {
  return AGENT_TOOLS.filter((t) => names.includes(t.name)).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** Tools in `names` that a principal with `roles` may not be offered. */
export function deniedTools(roles: readonly Role[], names: readonly string[]): AgentToolDef[] {
  return AGENT_TOOLS.filter((t) => names.includes(t.name) && !can(roles, t.permission));
}
