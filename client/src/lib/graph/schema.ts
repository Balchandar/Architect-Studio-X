// Runtime schema for graph entities and mutation payloads. Shared by the
// executor (hard enforcement), the AI plan sanitizer (early rejection with
// a readable warning) and workspace deserialization. TypeScript types alone
// do not protect against AI output, imported files or corrupted storage.

import type {
  Connection,
  Criticality,
  Protocol,
  Region,
  Runtime,
  ServiceCategory,
  ServiceNode,
} from '@/types/graph';

export const SERVICE_CATEGORIES: readonly ServiceCategory[] = [
  'compute', 'data', 'gateway', 'cache', 'queue', 'cdn', 'security', 'observability', 'external', 'client', 'storage',
];
export const RUNTIMES: readonly Runtime[] = [
  'kubernetes', 'lambda', 'ec2', 'fargate', 'managed', 'browser', 'mobile', 'on-prem', 'unknown',
];
export const REGIONS: readonly Region[] = [
  'us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-1', 'global', 'multi-region',
];
export const CRITICALITIES: readonly Criticality[] = ['low', 'medium', 'high', 'critical'];
export const PROTOCOLS: readonly Protocol[] = [
  'http', 'https', 'grpc', 'tcp', 'udp', 'amqp', 'kafka', 'sql', 'mqtt', 'graphql', 'mtls',
];
export const EXPOSURES = ['internal', 'public', 'partner'] as const;
export const DIRECTIONS = ['unidirectional', 'bidirectional'] as const;
export const LINK_ENCRYPTIONS = ['none', 'tls', 'mtls'] as const;

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const MAX_NAME = 200;
const MAX_TEXT = 4000;
const MAX_TAGS = 50;

const oneOf = <T extends string>(set: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (set as readonly string[]).includes(v);

export function isValidId(v: unknown): v is string {
  return typeof v === 'string' && ID_PATTERN.test(v);
}

/** Fields a service patch may change (id is immutable). */
export const SERVICE_PATCH_FIELDS: readonly (keyof ServiceNode)[] = [
  'type', 'name', 'description', 'runtime', 'region', 'criticality', 'tags', 'exposure', 'encryption', 'observability', 'position', 'group',
];
export const CONNECTION_PATCH_FIELDS: readonly (keyof Connection)[] = [
  'source', 'target', 'protocol', 'direction', 'encryption', 'label', 'async',
];

/**
 * Validate the fields present on a (partial) service. Returns a list of
 * problems; empty = valid. `where` prefixes messages.
 */
export function serviceFieldErrors(s: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if ('type' in s && !oneOf(SERVICE_CATEGORIES, s.type)) e.push(`${where}.type "${String(s.type)}" is not a valid category`);
  if ('name' in s && (typeof s.name !== 'string' || !s.name.trim() || s.name.length > MAX_NAME))
    e.push(`${where}.name must be a non-empty string ≤ ${MAX_NAME} chars`);
  if ('description' in s && s.description !== undefined && (typeof s.description !== 'string' || s.description.length > MAX_TEXT))
    e.push(`${where}.description must be a string ≤ ${MAX_TEXT} chars`);
  if ('runtime' in s && s.runtime !== undefined && !oneOf(RUNTIMES, s.runtime)) e.push(`${where}.runtime "${String(s.runtime)}" invalid`);
  if ('region' in s && s.region !== undefined && !oneOf(REGIONS, s.region)) e.push(`${where}.region "${String(s.region)}" invalid`);
  if ('criticality' in s && s.criticality !== undefined && !oneOf(CRITICALITIES, s.criticality))
    e.push(`${where}.criticality "${String(s.criticality)}" invalid`);
  if ('exposure' in s && s.exposure !== undefined && !oneOf(EXPOSURES, s.exposure)) e.push(`${where}.exposure "${String(s.exposure)}" invalid`);
  if ('tags' in s && s.tags !== undefined) {
    if (!Array.isArray(s.tags) || s.tags.length > MAX_TAGS || !s.tags.every((t) => typeof t === 'string' && t.length <= 64))
      e.push(`${where}.tags must be ≤ ${MAX_TAGS} strings`);
  }
  if ('encryption' in s && s.encryption !== undefined) {
    const enc = s.encryption as Record<string, unknown> | null;
    if (!enc || typeof enc !== 'object' || ('atRest' in enc && typeof enc.atRest !== 'boolean') || ('inTransit' in enc && typeof enc.inTransit !== 'boolean'))
      e.push(`${where}.encryption must be { atRest?: boolean, inTransit?: boolean }`);
  }
  if ('observability' in s && s.observability !== undefined && typeof s.observability !== 'boolean')
    e.push(`${where}.observability must be boolean`);
  if ('position' in s && s.position !== undefined) {
    const p = s.position as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) e.push(`${where}.position must be {x,y} numbers`);
  }
  if ('group' in s && s.group !== undefined && (typeof s.group !== 'string' || s.group.length > MAX_NAME))
    e.push(`${where}.group must be a string`);
  return e;
}

export function connectionFieldErrors(c: Record<string, unknown>, where: string): string[] {
  const e: string[] = [];
  if ('source' in c && !isValidId(c.source)) e.push(`${where}.source must be a service id`);
  if ('target' in c && !isValidId(c.target)) e.push(`${where}.target must be a service id`);
  if ('protocol' in c && !oneOf(PROTOCOLS, c.protocol)) e.push(`${where}.protocol "${String(c.protocol)}" invalid`);
  if ('direction' in c && !oneOf(DIRECTIONS, c.direction)) e.push(`${where}.direction "${String(c.direction)}" invalid`);
  if ('encryption' in c && !oneOf(LINK_ENCRYPTIONS, c.encryption)) e.push(`${where}.encryption "${String(c.encryption)}" invalid`);
  if ('label' in c && c.label !== undefined && (typeof c.label !== 'string' || c.label.length > MAX_NAME))
    e.push(`${where}.label must be a string`);
  if ('async' in c && c.async !== undefined && typeof c.async !== 'boolean') e.push(`${where}.async must be boolean`);
  return e;
}

export function unknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

/** Full (non-partial) entity checks, used when deserializing graphs. */
export function validateServiceNode(s: unknown, where: string): string[] {
  if (!s || typeof s !== 'object') return [`${where} must be an object`];
  const o = s as Record<string, unknown>;
  const e: string[] = [];
  if (!isValidId(o.id)) e.push(`${where}.id invalid`);
  for (const req of ['type', 'name', 'runtime', 'region', 'criticality', 'tags'] as const) {
    if (!(req in o)) e.push(`${where}.${req} missing`);
  }
  return [...e, ...serviceFieldErrors(o, where)];
}

export function validateConnection(c: unknown, where: string): string[] {
  if (!c || typeof c !== 'object') return [`${where} must be an object`];
  const o = c as Record<string, unknown>;
  const e: string[] = [];
  if (!isValidId(o.id)) e.push(`${where}.id invalid`);
  for (const req of ['source', 'target', 'protocol', 'direction', 'encryption'] as const) {
    if (!(req in o)) e.push(`${where}.${req} missing`);
  }
  return [...e, ...connectionFieldErrors(o, where)];
}
