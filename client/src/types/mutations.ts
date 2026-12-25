// Strongly typed mutation system. The mutation executor is the ONLY path
// allowed to modify the architecture graph. AI providers must produce
// structured plans of these mutations — they NEVER mutate state directly.

import type {
  Connection,
  Criticality,
  Region,
  Runtime,
  ServiceCategory,
  ServiceNode,
} from './graph';

export type MutationAction =
  | 'add_service'
  | 'remove_service'
  | 'update_service'
  | 'add_connection'
  | 'remove_connection'
  | 'update_connection'
  | 'add_region'
  | 'update_runtime'
  | 'update_security'
  | 'update_metadata';

/**
 * `service.id` is optional only at the call site: `createMutation` mints it
 * at construction time so the persisted mutation is replayable. The executor
 * rejects an add_service whose payload has no id.
 */
export interface AddServicePayload {
  service: Partial<ServiceNode> & { name: string; type: ServiceCategory };
}
export interface RemoveServicePayload {
  id: string;
}
export interface UpdateServicePayload {
  id: string;
  patch: Partial<ServiceNode>;
}
export interface AddConnectionPayload {
  connection: Omit<Connection, 'id'> & { id?: string };
}
export interface RemoveConnectionPayload {
  id: string;
}
export interface UpdateConnectionPayload {
  id: string;
  patch: Partial<Connection>;
}
export interface AddRegionPayload {
  region: Region;
  // Apply a region label to a set of services. If empty, region is recorded
  // on metadata only and no services are mutated.
  applyToServiceIds?: string[];
}
export interface UpdateRuntimePayload {
  serviceId: string;
  runtime: Runtime;
}
export interface UpdateSecurityPayload {
  serviceId: string;
  encryption?: { atRest?: boolean; inTransit?: boolean };
  exposure?: ServiceNode['exposure'];
  criticality?: Criticality;
  observability?: boolean;
}

export interface UpdateMetadataPayload {
  name?: string;
  description?: string;
}

export type MutationPayloadByAction = {
  add_service: AddServicePayload;
  remove_service: RemoveServicePayload;
  update_service: UpdateServicePayload;
  add_connection: AddConnectionPayload;
  remove_connection: RemoveConnectionPayload;
  update_connection: UpdateConnectionPayload;
  add_region: AddRegionPayload;
  update_runtime: UpdateRuntimePayload;
  update_security: UpdateSecurityPayload;
  update_metadata: UpdateMetadataPayload;
};

export interface GraphMutation<A extends MutationAction = MutationAction> {
  id: string;
  action: A;
  payload: MutationPayloadByAction[A];
  reason?: string;
  source?: 'user' | 'ai';
  createdAt: string;
}

export interface MutationPlan {
  id: string;
  summary: string;
  rationale?: string;
  mutations: GraphMutation[];
  source: 'user' | 'ai';
  createdAt: string;
  // Optional warnings produced by the planner (deterministic checks).
  warnings?: string[];
  /** Precondition: the graph this plan was composed against. Approval is
   *  refused if the current graph's semantic hash differs (optimistic
   *  concurrency). Absent only for legacy/in-flight plans. */
  base?: { revision: number; hash: string };
  /** Where the plan came from — model, prompt version, request correlation,
   *  token usage, and whether the offline planner substituted for a failed
   *  provider. */
  provenance?: PlanProvenance;
}

export interface PlanProvenance {
  provider: string;
  model?: string;
  promptVersion?: string;
  correlationId?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  fallbackFrom?: string;
  fallbackReason?: string;
  /** 'agent': tool-calling loop; 'single-shot': one JSON completion. */
  mode?: 'agent' | 'single-shot' | 'deterministic';
  /** Tools the agent ran while composing the plan (names, outcome, ms). */
  agentSteps?: { tool: string; ok: boolean; error?: string; ms: number }[];
}

export interface MutationResult {
  ok: boolean;
  applied: GraphMutation[];
  errors: { mutationId: string; message: string }[];
  /** Set when the plan's base precondition did not match the graph. */
  conflict?: boolean;
  beforeHash?: string;
  afterHash?: string;
  /** Revision of the resulting graph (unchanged on failure). */
  revision?: number;
}
