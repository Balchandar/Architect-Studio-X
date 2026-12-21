// Deterministic mutation executor. The ONLY place that produces a new
// ArchitectureGraph from a previous one by a semantic edit. All graph edits
// — user, AI, or template — must flow through here.
//
// Determinism contract (see docs/TARGET_ARCHITECTURE.md §2.1):
//   * Entity IDs are minted in createMutation(), never during application.
//   * The executor never reads the clock: metadata.updatedAt is taken from
//     mutation.createdAt.
//   * Payload values are deep-copied into the graph; the result shares no
//     mutable references with the mutation.
//   => applyPlan(base, plan) yields an identical graph every time.

import { nanoid } from 'nanoid';
import type { ArchitectureGraph, Connection, ServiceNode } from '@/types/graph';
import type {
  GraphMutation,
  MutationAction,
  MutationPayloadByAction,
  MutationPlan,
  MutationResult,
} from '@/types/mutations';
import {
  CONNECTION_PATCH_FIELDS,
  REGIONS,
  RUNTIMES,
  SERVICE_PATCH_FIELDS,
  connectionFieldErrors,
  isValidId,
  serviceFieldErrors,
  unknownKeys,
} from './schema';
import { graphRevision, semanticHash } from './integrity';

const SERVICE_DEFAULTS: Pick<
  ServiceNode,
  'runtime' | 'region' | 'criticality' | 'tags' | 'exposure' | 'encryption' | 'observability'
> = {
  runtime: 'kubernetes',
  region: 'us-east-1',
  criticality: 'medium',
  tags: [],
  exposure: 'internal',
  encryption: { atRest: true, inTransit: true },
  observability: false,
};

export class MutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MutationError';
  }
}

function fail(msg: string): never {
  throw new MutationError(msg);
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export function newServiceId(): string {
  return `svc_${nanoid(8)}`;
}
export function newConnectionId(): string {
  return `c_${nanoid(8)}`;
}

/**
 * Build a mutation. For creates, the entity ID is minted HERE and stored in
 * the payload so that replaying the mutation is deterministic. The payload
 * is deep-copied so later edits to the caller's object cannot alter it.
 */
export function createMutation<A extends MutationAction>(
  action: A,
  payload: MutationPayloadByAction[A],
  opts: { reason?: string; source?: 'user' | 'ai'; id?: string; createdAt?: string } = {},
): GraphMutation<A> {
  const p = clone(payload) as MutationPayloadByAction[A];
  if (action === 'add_service') {
    const sp = p as MutationPayloadByAction['add_service'];
    if (sp?.service && sp.service.id === undefined) sp.service.id = newServiceId();
  } else if (action === 'add_connection') {
    const cp = p as MutationPayloadByAction['add_connection'];
    if (cp?.connection && cp.connection.id === undefined) cp.connection.id = newConnectionId();
  }
  return {
    id: opts.id ?? `mut_${nanoid(10)}`,
    action,
    payload: p,
    reason: opts.reason,
    source: opts.source ?? 'user',
    createdAt: opts.createdAt ?? new Date().toISOString(),
  };
}

export function createPlan(
  summary: string,
  mutations: GraphMutation[],
  opts: {
    rationale?: string;
    source?: 'user' | 'ai';
    warnings?: string[];
    base?: ArchitectureGraph;
  } = {},
): MutationPlan {
  return {
    id: `plan_${nanoid(10)}`,
    summary,
    rationale: opts.rationale,
    mutations,
    source: opts.source ?? 'user',
    createdAt: new Date().toISOString(),
    warnings: opts.warnings,
    base: opts.base ? planBaseOf(opts.base) : undefined,
  };
}

export function planBaseOf(graph: ArchitectureGraph): { revision: number; hash: string } {
  return { revision: graphRevision(graph), hash: semanticHash(graph) };
}

function touch(graph: ArchitectureGraph, m: GraphMutation): ArchitectureGraph {
  return { ...graph, metadata: { ...graph.metadata, updatedAt: m.createdAt } };
}

function requireObject(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function assertNoErrors(errors: string[]) {
  if (errors.length) fail(errors.join('; '));
}

function buildService(partial: Record<string, unknown>): ServiceNode {
  const p = partial as Partial<ServiceNode> & { name: string; type: ServiceNode['type'] };
  const node: ServiceNode = {
    id: p.id as string,
    type: p.type,
    name: p.name.trim(),
    description: p.description,
    runtime: p.runtime ?? SERVICE_DEFAULTS.runtime,
    region: p.region ?? SERVICE_DEFAULTS.region,
    criticality: p.criticality ?? SERVICE_DEFAULTS.criticality,
    tags: clone(p.tags ?? SERVICE_DEFAULTS.tags),
    exposure: p.exposure ?? SERVICE_DEFAULTS.exposure,
    encryption: {
      atRest: p.encryption?.atRest ?? SERVICE_DEFAULTS.encryption!.atRest,
      inTransit: p.encryption?.inTransit ?? SERVICE_DEFAULTS.encryption!.inTransit,
    },
    observability: p.observability ?? SERVICE_DEFAULTS.observability,
    position: clone(p.position),
    group: p.group,
  };
  return node;
}

/**
 * Apply a single mutation deterministically. Returns a new graph; the input
 * graph is never modified. Throws MutationError on any validation failure.
 * Does NOT bump the revision — revisions are per committed batch
 * (see commitMutations / applyPlan).
 */
export function applyMutation(graph: ArchitectureGraph, mutation: GraphMutation): ArchitectureGraph {
  if (!mutation || typeof mutation !== 'object') fail('mutation must be an object');
  const payload = requireObject(mutation.payload, `${mutation.action} payload`);
  const serviceIds = () => new Set(graph.services.map((s) => s.id));

  switch (mutation.action) {
    case 'add_service': {
      const svc = requireObject(payload.service, 'add_service.service');
      if (!svc.name || !svc.type) fail('add_service requires service.name and service.type');
      if (svc.id === undefined) fail('add_service requires service.id (mint ids with createMutation for deterministic replay)');
      if (!isValidId(svc.id)) fail(`add_service: invalid id "${String(svc.id)}"`);
      assertNoErrors(unknownKeys(svc, ['id', ...SERVICE_PATCH_FIELDS]).map((k) => `add_service: unknown field "${k}"`));
      assertNoErrors(serviceFieldErrors(svc, 'service'));
      if (graph.services.some((s) => s.id === svc.id)) fail(`service id ${String(svc.id)} already exists`);
      return touch({ ...graph, services: [...graph.services, buildService(svc)] }, mutation);
    }

    case 'remove_service': {
      const id = payload.id;
      if (!graph.services.some((s) => s.id === id)) fail(`remove_service: unknown id ${String(id)}`);
      return touch(
        {
          ...graph,
          services: graph.services.filter((s) => s.id !== id),
          connections: graph.connections.filter((c) => c.source !== id && c.target !== id),
        },
        mutation,
      );
    }

    case 'update_service': {
      const id = payload.id;
      const patch = requireObject(payload.patch, 'update_service.patch');
      if (!graph.services.some((s) => s.id === id)) fail(`update_service: unknown id ${String(id)}`);
      if ('id' in patch && patch.id !== id) fail('update_service: id is immutable');
      const { id: _ignored, ...rest } = patch;
      assertNoErrors(unknownKeys(rest, SERVICE_PATCH_FIELDS).map((k) => `update_service: field "${k}" is not patchable`));
      assertNoErrors(serviceFieldErrors(rest, 'patch'));
      const safe = clone(rest) as Partial<ServiceNode>;
      return touch(
        { ...graph, services: graph.services.map((s) => (s.id === id ? { ...s, ...safe, id: s.id } : s)) },
        mutation,
      );
    }

    case 'add_connection': {
      const conn = requireObject(payload.connection, 'add_connection.connection');
      if (conn.id === undefined) fail('add_connection requires connection.id (mint ids with createMutation for deterministic replay)');
      if (!isValidId(conn.id)) fail(`add_connection: invalid id "${String(conn.id)}"`);
      assertNoErrors(unknownKeys(conn, ['id', ...CONNECTION_PATCH_FIELDS]).map((k) => `add_connection: unknown field "${k}"`));
      for (const req of ['source', 'target', 'protocol', 'direction', 'encryption'] as const) {
        if (conn[req] === undefined) fail(`add_connection: ${req} is required`);
      }
      assertNoErrors(connectionFieldErrors(conn, 'connection'));
      const ids = serviceIds();
      if (!ids.has(conn.source as string)) fail(`add_connection: unknown source ${String(conn.source)}`);
      if (!ids.has(conn.target as string)) fail(`add_connection: unknown target ${String(conn.target)}`);
      if (graph.connections.some((c) => c.id === conn.id)) fail(`connection id ${String(conn.id)} already exists`);
      const next: Connection = {
        id: conn.id as string,
        source: conn.source as string,
        target: conn.target as string,
        protocol: conn.protocol as Connection['protocol'],
        direction: conn.direction as Connection['direction'],
        encryption: conn.encryption as Connection['encryption'],
        label: conn.label as string | undefined,
        async: conn.async as boolean | undefined,
      };
      return touch({ ...graph, connections: [...graph.connections, next] }, mutation);
    }

    case 'remove_connection': {
      const id = payload.id;
      if (!graph.connections.some((c) => c.id === id)) fail(`remove_connection: unknown id ${String(id)}`);
      return touch({ ...graph, connections: graph.connections.filter((c) => c.id !== id) }, mutation);
    }

    case 'update_connection': {
      const id = payload.id;
      const patch = requireObject(payload.patch, 'update_connection.patch');
      if (!graph.connections.some((c) => c.id === id)) fail(`update_connection: unknown id ${String(id)}`);
      if ('id' in patch && patch.id !== id) fail('update_connection: id is immutable');
      const { id: _ignored, ...rest } = patch;
      assertNoErrors(unknownKeys(rest, CONNECTION_PATCH_FIELDS).map((k) => `update_connection: field "${k}" is not patchable`));
      assertNoErrors(connectionFieldErrors(rest, 'patch'));
      const ids = serviceIds();
      if ('source' in rest && !ids.has(rest.source as string)) fail(`update_connection: unknown source ${String(rest.source)}`);
      if ('target' in rest && !ids.has(rest.target as string)) fail(`update_connection: unknown target ${String(rest.target)}`);
      const safe = clone(rest) as Partial<Connection>;
      return touch(
        { ...graph, connections: graph.connections.map((c) => (c.id === id ? { ...c, ...safe, id: c.id } : c)) },
        mutation,
      );
    }

    case 'add_region': {
      const region = payload.region;
      if (!region) fail('add_region requires region');
      if (!(REGIONS as readonly unknown[]).includes(region)) fail(`add_region: invalid region "${String(region)}"`);
      const list = payload.applyToServiceIds ?? [];
      if (!Array.isArray(list)) fail('add_region.applyToServiceIds must be an array');
      const known = serviceIds();
      const unknown = (list as unknown[]).filter((x) => !known.has(x as string));
      if (unknown.length) fail(`add_region: unknown service ids ${unknown.join(', ')}`);
      const ids = new Set(list as string[]);
      const r = region as ServiceNode['region'];
      const services = ids.size ? graph.services.map((s) => (ids.has(s.id) ? { ...s, region: r } : s)) : graph.services;
      // Region is recorded on metadata (deduped) so the change is meaningful
      // even when no specific services are relabeled.
      const regions = graph.metadata.regions ?? [];
      const nextRegions = regions.includes(r) ? regions : [...regions, r];
      return touch({ ...graph, services, metadata: { ...graph.metadata, regions: nextRegions } }, mutation);
    }

    case 'update_runtime': {
      const id = payload.serviceId;
      if (!graph.services.some((s) => s.id === id)) fail(`update_runtime: unknown service ${String(id)}`);
      if (!(RUNTIMES as readonly unknown[]).includes(payload.runtime)) fail(`update_runtime: invalid runtime "${String(payload.runtime)}"`);
      const runtime = payload.runtime as ServiceNode['runtime'];
      return touch({ ...graph, services: graph.services.map((s) => (s.id === id ? { ...s, runtime } : s)) }, mutation);
    }

    case 'update_security': {
      const p = payload as unknown as MutationPayloadByAction['update_security'];
      if (!graph.services.some((s) => s.id === p.serviceId)) fail(`update_security: unknown service ${String(p.serviceId)}`);
      assertNoErrors(unknownKeys(payload, ['serviceId', 'encryption', 'exposure', 'criticality', 'observability']).map((k) => `update_security: unknown field "${k}"`));
      const fields: Record<string, unknown> = {};
      for (const k of ['encryption', 'exposure', 'criticality', 'observability'] as const) if (k in payload) fields[k] = payload[k];
      assertNoErrors(serviceFieldErrors(fields, 'update_security'));
      return touch(
        {
          ...graph,
          services: graph.services.map((s) => {
            if (s.id !== p.serviceId) return s;
            return {
              ...s,
              encryption: p.encryption
                ? {
                    atRest: p.encryption.atRest ?? s.encryption?.atRest ?? true,
                    inTransit: p.encryption.inTransit ?? s.encryption?.inTransit ?? true,
                  }
                : s.encryption,
              exposure: p.exposure ?? s.exposure,
              criticality: p.criticality ?? s.criticality,
              observability: p.observability ?? s.observability,
            };
          }),
        },
        mutation,
      );
    }

    case 'update_metadata': {
      assertNoErrors(unknownKeys(payload, ['name', 'description']).map((k) => `update_metadata: field "${k}" is not patchable`));
      const { name, description } = payload as MutationPayloadByAction['update_metadata'];
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200))
        fail('update_metadata: name must be a non-empty string ≤ 200 chars');
      if (description !== undefined && (typeof description !== 'string' || description.length > 4000))
        fail('update_metadata: description must be a string ≤ 4000 chars');
      return touch(
        {
          ...graph,
          metadata: {
            ...graph.metadata,
            ...(name !== undefined ? { name: name.trim() } : {}),
            ...(description !== undefined ? { description } : {}),
          },
        },
        mutation,
      );
    }

    default: {
      const exhaustive: never = mutation.action;
      fail(`unknown mutation action: ${String(exhaustive)}`);
    }
  }
}

/**
 * Apply many mutations sequentially, collecting every error (non-atomic).
 * Used for diagnostics/preview only — committing must use commitMutations or
 * applyPlan, which are atomic.
 */
export function applyMutations(
  graph: ArchitectureGraph,
  mutations: GraphMutation[],
): { graph: ArchitectureGraph; result: MutationResult } {
  let next = graph;
  const applied: GraphMutation[] = [];
  const errors: MutationResult['errors'] = [];
  for (const m of mutations) {
    try {
      next = applyMutation(next, m);
      applied.push(m);
    } catch (err) {
      errors.push({ mutationId: m?.id ?? '?', message: (err as Error).message });
    }
  }
  return { graph: next, result: { ok: errors.length === 0, applied, errors } };
}

/**
 * Atomic commit of a mutation batch: either every mutation applies and the
 * revision advances by exactly one, or the original graph is returned.
 */
export function commitMutations(
  graph: ArchitectureGraph,
  mutations: GraphMutation[],
): { graph: ArchitectureGraph; result: MutationResult } {
  const beforeHash = semanticHash(graph);
  const { graph: next, result } = applyMutations(graph, mutations);
  if (!result.ok) {
    return { graph, result: { ...result, applied: [], beforeHash, revision: graphRevision(graph) } };
  }
  const revision = graphRevision(graph) + 1;
  const committed: ArchitectureGraph = { ...next, metadata: { ...next.metadata, revision } };
  return { graph: committed, result: { ...result, beforeHash, afterHash: semanticHash(committed), revision } };
}

/**
 * Apply a plan atomically. If ANY mutation fails, the original graph is
 * returned unchanged. With `enforceBase` (the approval path), a plan whose
 * recorded base hash differs from the current graph is refused as a
 * conflict: the user reviewed a diff against a different graph.
 */
export function applyPlan(
  graph: ArchitectureGraph,
  plan: MutationPlan,
  opts: { enforceBase?: boolean } = {},
): { graph: ArchitectureGraph; result: MutationResult } {
  if (opts.enforceBase) {
    const current = semanticHash(graph);
    if (!plan.base) {
      return { graph, result: { ok: false, applied: [], conflict: true, errors: [{ mutationId: plan.id, message: 'plan has no base revision; re-plan against the current graph' }] } };
    }
    if (plan.base.hash !== current) {
      return {
        graph,
        result: {
          ok: false,
          applied: [],
          conflict: true,
          beforeHash: current,
          errors: [
            {
              mutationId: plan.id,
              message: `graph changed since this plan was composed (planned against revision ${plan.base.revision}, now ${graphRevision(graph)}); reject and re-plan`,
            },
          ],
        },
      };
    }
  }
  return commitMutations(graph, plan.mutations);
}

/** Re-apply a plan to its base graph and check the result hash matches. */
export function verifyReplay(
  base: ArchitectureGraph,
  plan: MutationPlan,
  expectedAfterHash: string,
): { ok: boolean; actualHash?: string; error?: string } {
  const { result } = applyPlan(base, plan, { enforceBase: !!plan.base });
  if (!result.ok) return { ok: false, error: result.errors.map((e) => e.message).join('; ') };
  return { ok: result.afterHash === expectedAfterHash, actualHash: result.afterHash };
}

export function describeMutation(m: GraphMutation): string {
  switch (m.action) {
    case 'add_service': {
      const p = m.payload as MutationPayloadByAction['add_service'];
      return `Add service: ${p.service.name} (${p.service.type})`;
    }
    case 'remove_service': {
      const p = m.payload as MutationPayloadByAction['remove_service'];
      return `Remove service: ${p.id}`;
    }
    case 'update_service': {
      const p = m.payload as MutationPayloadByAction['update_service'];
      const fields = Object.keys(p.patch).join(', ');
      return `Update service ${p.id} (${fields || 'no fields'})`;
    }
    case 'add_connection': {
      const p = m.payload as MutationPayloadByAction['add_connection'];
      return `Add connection ${p.connection.source} → ${p.connection.target} (${p.connection.protocol})`;
    }
    case 'remove_connection': {
      const p = m.payload as MutationPayloadByAction['remove_connection'];
      return `Remove connection ${p.id}`;
    }
    case 'update_connection': {
      const p = m.payload as MutationPayloadByAction['update_connection'];
      return `Update connection ${p.id}`;
    }
    case 'add_region': {
      const p = m.payload as MutationPayloadByAction['add_region'];
      return `Add region ${p.region}${p.applyToServiceIds?.length ? ` (${p.applyToServiceIds.length} services)` : ''}`;
    }
    case 'update_runtime': {
      const p = m.payload as MutationPayloadByAction['update_runtime'];
      return `Update runtime of ${p.serviceId} → ${p.runtime}`;
    }
    case 'update_security': {
      const p = m.payload as MutationPayloadByAction['update_security'];
      return `Update security of ${p.serviceId}`;
    }
    case 'update_metadata': {
      const p = m.payload as MutationPayloadByAction['update_metadata'];
      return p.name !== undefined ? `Rename project → ${p.name}` : 'Update project metadata';
    }
  }
}

/** Short, human-friendly label for a mutation, used in grouped views. */
export function mutationShortLabel(m: GraphMutation): string {
  switch (m.action) {
    case 'add_service': {
      const p = m.payload as MutationPayloadByAction['add_service'];
      return `Added ${p.service.type}: ${p.service.name}`;
    }
    case 'remove_service':
      return 'Removed service';
    case 'update_service': {
      const p = m.payload as MutationPayloadByAction['update_service'];
      const fields = Object.keys(p.patch).join(', ');
      return `Updated ${fields || 'fields'}`;
    }
    case 'add_connection': {
      const p = m.payload as MutationPayloadByAction['add_connection'];
      return `Added ${p.connection.protocol} link to ${p.connection.target}`;
    }
    case 'remove_connection':
      return 'Removed connection';
    case 'update_connection':
      return 'Updated connection';
    case 'add_region': {
      const p = m.payload as MutationPayloadByAction['add_region'];
      return `Added region ${p.region}`;
    }
    case 'update_runtime': {
      const p = m.payload as MutationPayloadByAction['update_runtime'];
      return `Runtime → ${p.runtime}`;
    }
    case 'update_security':
      return 'Tightened security';
    case 'update_metadata':
      return 'Updated project metadata';
  }
}

/**
 * Bucket a list of mutations by the service id they primarily affect.
 * `__global__` collects mutations that don't have a clear service anchor
 * (e.g. add_region without a service list).
 */
export function groupMutationsByService(
  mutations: GraphMutation[],
): { serviceId: string; mutations: GraphMutation[] }[] {
  const buckets = new Map<string, GraphMutation[]>();
  const push = (key: string, m: GraphMutation) => {
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(m);
  };
  for (const m of mutations) {
    switch (m.action) {
      case 'add_service': {
        const p = m.payload as MutationPayloadByAction['add_service'];
        push(p.service.id ?? `__new__:${p.service.name}`, m);
        break;
      }
      case 'remove_service':
      case 'update_service':
      case 'update_runtime':
      case 'update_security': {
        const p = m.payload as { id?: string; serviceId?: string };
        push(p.id ?? p.serviceId ?? '__global__', m);
        break;
      }
      case 'add_connection': {
        const p = m.payload as MutationPayloadByAction['add_connection'];
        push(p.connection.source, m);
        break;
      }
      case 'remove_connection':
      case 'update_connection':
      case 'update_metadata':
        push('__global__', m);
        break;
      case 'add_region': {
        const p = m.payload as MutationPayloadByAction['add_region'];
        const ids = p.applyToServiceIds ?? [];
        if (ids.length === 0) push('__global__', m);
        else for (const id of ids) push(id, m);
        break;
      }
    }
  }
  return [...buckets.entries()].map(([serviceId, mutations]) => ({
    serviceId,
    mutations,
  }));
}

export function affectedNodeIds(m: GraphMutation): string[] {
  switch (m.action) {
    case 'add_service':
      return [];
    case 'remove_service':
      return [(m.payload as MutationPayloadByAction['remove_service']).id];
    case 'update_service':
      return [(m.payload as MutationPayloadByAction['update_service']).id];
    case 'add_connection': {
      const p = m.payload as MutationPayloadByAction['add_connection'];
      return [p.connection.source, p.connection.target];
    }
    case 'remove_connection':
      return [];
    case 'update_connection':
      return [];
    case 'add_region':
      return (m.payload as MutationPayloadByAction['add_region']).applyToServiceIds ?? [];
    case 'update_runtime':
      return [(m.payload as MutationPayloadByAction['update_runtime']).serviceId];
    case 'update_security':
      return [(m.payload as MutationPayloadByAction['update_security']).serviceId];
    case 'update_metadata':
      return [];
  }
}
