// Schema migrations. Each step is a pure function from the previous shape to
// the next. Only v1 → v2 exists today.
//
// v1 (pre-0.2, localStorage `asx.workspace.v1`): bare snapshot
//   { version: 1, savedAt, graph, versions, events, adrDrafts, intent, plannerPrompt }
// v2: enveloped document with format marker, projectId, checksum, audit log.
// Changes: + projectId (minted), + audit (empty), graph.metadata.revision
// defaults to 0 (versions too), missing arrays default to [].

import { nanoid } from 'nanoid';
import type { ArchitectureGraph } from '@/types/graph';
import type { WorkspaceContent, WorkspaceDocument, WorkspaceError } from './format';
import { BLANK_INTENT, CURRENT_SCHEMA_VERSION, WORKSPACE_FORMAT } from './format';
import {
  CRITICALITIES,
  DIRECTIONS,
  EXPOSURES,
  LINK_ENCRYPTIONS,
  PROTOCOLS,
  REGIONS,
  RUNTIMES,
  SERVICE_CATEGORIES,
  isValidId,
} from '@/lib/graph/schema';

export function newProjectId(): string {
  return `prj_${nanoid(16)}`;
}

/**
 * v1 was written by an executor that did not validate enums or references
 * and a sanitizer that accepted arbitrary AI-chosen ids. Rather than refuse
 * such workspaces, repair them deterministically and report every repair.
 * Repairs: invalid ids are remapped (references follow), invalid enum values
 * are replaced by conservative defaults, dangling/duplicate connections are
 * dropped, duplicate service ids are renamed.
 */
export function repairLegacyGraph(g: ArchitectureGraph, where: string, warnings: string[]): ArchitectureGraph {
  if (!g || typeof g !== 'object') return g;
  const note = (m: string) => {
    if (warnings.length < 200) warnings.push(`${where}: ${m}`);
  };
  const oneOf = (set: readonly string[], v: unknown) => typeof v === 'string' && set.includes(v);
  const idMap = new Map<string, string>();
  const seen = new Set<string>();
  const services = (Array.isArray(g.services) ? g.services : []).map((raw, i) => {
    const s = { ...(raw as unknown as Record<string, unknown>) };
    let id = typeof s.id === 'string' ? s.id : '';
    if (!isValidId(id) || seen.has(id)) {
      const fresh = `svc_m${i}_${(id || 'x').replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40) || 'x'}`;
      note(`service id "${id}" remapped to "${fresh}"`);
      if (id && !idMap.has(id)) idMap.set(id, fresh);
      id = fresh;
    }
    seen.add(id);
    s.id = id;
    if (typeof s.name !== 'string' || !s.name.trim()) {
      s.name = id;
      note(`service ${id}: missing name set to id`);
    }
    if (!oneOf(SERVICE_CATEGORIES, s.type)) { note(`service ${id}: type "${String(s.type)}" → compute`); s.type = 'compute'; }
    if (!oneOf(RUNTIMES, s.runtime)) { note(`service ${id}: runtime "${String(s.runtime)}" → unknown`); s.runtime = 'unknown'; }
    if (!oneOf(REGIONS, s.region)) { note(`service ${id}: region "${String(s.region)}" → global`); s.region = 'global'; }
    if (!oneOf(CRITICALITIES, s.criticality)) { note(`service ${id}: criticality "${String(s.criticality)}" → medium`); s.criticality = 'medium'; }
    if (s.exposure !== undefined && !oneOf(EXPOSURES, s.exposure)) { note(`service ${id}: invalid exposure removed`); delete s.exposure; }
    if (!Array.isArray(s.tags) || !s.tags.every((t) => typeof t === 'string')) { if (s.tags !== undefined) note(`service ${id}: invalid tags reset`); s.tags = []; }
    if (s.encryption !== undefined && (typeof s.encryption !== 'object' || s.encryption === null)) { note(`service ${id}: invalid encryption removed`); delete s.encryption; }
    if (s.observability !== undefined && typeof s.observability !== 'boolean') { note(`service ${id}: invalid observability removed`); delete s.observability; }
    if (s.description !== undefined && typeof s.description !== 'string') delete s.description;
    if (s.group !== undefined && typeof s.group !== 'string') delete s.group;
    if (s.position !== undefined) {
      const p = s.position as { x?: unknown; y?: unknown } | null;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) delete s.position;
    }
    return s as unknown as ArchitectureGraph['services'][number];
  });
  const ids = new Set(services.map((s) => s.id));
  const cseen = new Set<string>();
  const connections: ArchitectureGraph['connections'] = [];
  (Array.isArray(g.connections) ? g.connections : []).forEach((raw, i) => {
    const c = { ...(raw as unknown as Record<string, unknown>) };
    const src = idMap.get(c.source as string) ?? (c.source as string);
    const tgt = idMap.get(c.target as string) ?? (c.target as string);
    if (!ids.has(src) || !ids.has(tgt)) {
      note(`connection "${String(c.id)}" dropped: references a missing service`);
      return;
    }
    c.source = src;
    c.target = tgt;
    let id = typeof c.id === 'string' ? c.id : '';
    if (!isValidId(id) || cseen.has(id)) {
      const fresh = `c_m${i}`;
      note(`connection id "${id}" remapped to "${fresh}"`);
      id = fresh;
    }
    cseen.add(id);
    c.id = id;
    if (!oneOf(PROTOCOLS, c.protocol)) { note(`connection ${id}: protocol "${String(c.protocol)}" → https`); c.protocol = 'https'; }
    if (!oneOf(DIRECTIONS, c.direction)) { note(`connection ${id}: direction → unidirectional`); c.direction = 'unidirectional'; }
    if (!oneOf(LINK_ENCRYPTIONS, c.encryption)) { note(`connection ${id}: encryption "${String(c.encryption)}" → none (conservative)`); c.encryption = 'none'; }
    if (c.label !== undefined && typeof c.label !== 'string') delete c.label;
    if (c.async !== undefined && typeof c.async !== 'boolean') delete c.async;
    connections.push(c as unknown as ArchitectureGraph['connections'][number]);
  });
  const metadata = g.metadata && typeof g.metadata === 'object' ? g.metadata : ({} as ArchitectureGraph['metadata']);
  const now = new Date(0).toISOString();
  return {
    services,
    connections,
    constraints: Array.isArray(g.constraints) ? g.constraints : [],
    decisions: Array.isArray(g.decisions) ? g.decisions : [],
    metadata: {
      ...metadata,
      name: typeof metadata.name === 'string' ? metadata.name : 'Recovered project',
      createdAt: typeof metadata.createdAt === 'string' ? metadata.createdAt : now,
      updatedAt: typeof metadata.updatedAt === 'string' ? metadata.updatedAt : now,
      revision: Number.isInteger(metadata.revision) ? metadata.revision : 0,
    },
  };
}

export function migrateV1(
  raw: Record<string, unknown>,
  mintId: () => string = newProjectId,
):
  | { ok: true; doc: WorkspaceDocument; warnings: string[] }
  | { ok: false; error: WorkspaceError } {
  if (!raw.graph || typeof raw.graph !== 'object') {
    return { ok: false, error: { kind: 'schema-invalid', message: 'Legacy workspace has no graph' } };
  }
  const warnings: string[] = [];
  const graph = repairLegacyGraph(raw.graph as ArchitectureGraph, 'graph', warnings);
  const versions = Array.isArray(raw.versions)
    ? (raw.versions as WorkspaceContent['versions'])
        .filter((v) => v && typeof v === 'object' && v.graph && typeof v.graph === 'object')
        .map((v, i) => ({ ...v, graph: repairLegacyGraph(v.graph, `versions[${i}]`, warnings) }))
    : [];
  const content: WorkspaceContent = {
    graph,
    versions,
    events: Array.isArray(raw.events) ? (raw.events as WorkspaceContent['events']) : [],
    adrDrafts: Array.isArray(raw.adrDrafts) ? (raw.adrDrafts as WorkspaceContent['adrDrafts']) : [],
    intent: { ...BLANK_INTENT, ...((raw.intent as object) ?? {}) },
    plannerPrompt: typeof raw.plannerPrompt === 'string' ? raw.plannerPrompt : '',
    audit: [],
  };
  const createdAt =
    typeof graph.metadata?.createdAt === 'string' ? graph.metadata.createdAt : new Date().toISOString();
  return {
    ok: true,
    warnings: ['Migrated from workspace format v1; a new project ID was assigned.', ...warnings],
    doc: {
      format: WORKSPACE_FORMAT,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      projectId: mintId(),
      createdAt,
      savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : createdAt,
      generator: { app: 'architect-studio-x', version: 'migrated-v1' },
      content,
      integrity: { algorithm: 'sha256', contentHash: '' }, // recomputed by caller
    },
  };
}
