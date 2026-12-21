import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { sampleGraph } from './__fixtures__/graph';
import {
  applyMutation,
  applyPlan,
  commitMutations,
  createMutation,
  createPlan,
  verifyReplay,
} from './mutations';
import { canonicalJSON, semanticHash, sha256Hex } from './integrity';
import { diffGraphs } from './diff';
import { rawPlanToPlan } from '@/lib/ai/planner';
import type { ArchitectureGraph } from '@/types/graph';
import type { GraphMutation, MutationAction } from '@/types/mutations';

describe('sha256 / canonical JSON', () => {
  it('matches NIST test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256Hex('a'.repeat(1000))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
  });

  it('agrees with node:crypto on varied inputs incl. non-ASCII and block boundaries', () => {
    for (const input of ['é', '日本語のテキスト', '🚀'.repeat(17), 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(119)]) {
      expect(sha256Hex(input)).toBe(createHash('sha256').update(input, 'utf8').digest('hex'));
    }
  });

  it('canonical JSON is key-order independent', () => {
    expect(canonicalJSON({ b: 1, a: { d: 2, c: undefined, e: [1, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"d":2,"e":[1,{"y":2,"z":1}]},"b":1}',
    );
  });

  it('semantic hash ignores positions, updatedAt and revision but not meaning', () => {
    const g = sampleGraph();
    const h = semanticHash(g);
    const moved: ArchitectureGraph = {
      ...g,
      services: g.services.map((s) => ({ ...s, position: { x: 999, y: 1 } })),
      metadata: { ...g.metadata, updatedAt: '2030-01-01T00:00:00Z', revision: 42 },
    };
    expect(semanticHash(moved)).toBe(h);
    const renamed = { ...g, services: g.services.map((s, i) => (i === 0 ? { ...s, name: 'X' } : s)) };
    expect(semanticHash(renamed)).not.toBe(h);
  });
});

describe('deterministic replay', () => {
  const plan = () =>
    createPlan(
      'add cache',
      [
        createMutation('add_service', { service: { name: 'Cache', type: 'cache' } }),
        createMutation('add_connection', {
          connection: { source: 'svc', target: 'db', protocol: 'tcp', direction: 'unidirectional', encryption: 'tls' },
        }),
      ],
      { base: sampleGraph() },
    );

  it('mints entity ids at construction, not application', () => {
    const m = createMutation('add_service', { service: { name: 'A', type: 'compute' } });
    expect(m.payload.service.id).toMatch(/^svc_/);
    const g1 = applyMutation(sampleGraph(), m);
    const g2 = applyMutation(sampleGraph(), m);
    expect(g1.services.at(-1)!.id).toBe(m.payload.service.id);
    expect(canonicalJSON(g1)).toBe(canonicalJSON(g2));
  });

  it('the same plan on the same base yields byte-identical graphs, repeatedly', () => {
    const p = plan();
    const outs = Array.from({ length: 5 }, () => canonicalJSON(applyPlan(sampleGraph(), p).graph));
    expect(new Set(outs).size).toBe(1);
  });

  it('a persisted (JSON round-tripped) plan replays identically', () => {
    const p = plan();
    const a = applyPlan(sampleGraph(), p);
    const replayed = JSON.parse(JSON.stringify(p));
    const b = applyPlan(sampleGraph(), replayed);
    expect(b.result.afterHash).toBe(a.result.afterHash);
    expect(canonicalJSON(b.graph)).toBe(canonicalJSON(a.graph));
  });

  it('verifyReplay confirms the recorded after-hash', () => {
    const p = plan();
    const { result } = applyPlan(sampleGraph(), p, { enforceBase: true });
    expect(verifyReplay(sampleGraph(), p, result.afterHash!)).toEqual({ ok: true, actualHash: result.afterHash });
    expect(verifyReplay(sampleGraph(), p, 'f'.repeat(64)).ok).toBe(false);
  });

  it('executor never reads the clock: updatedAt comes from the mutation', () => {
    const m = createMutation('update_runtime', { serviceId: 'svc', runtime: 'lambda' }, { createdAt: '2026-05-05T00:00:00.000Z' });
    expect(applyMutation(sampleGraph(), m).metadata.updatedAt).toBe('2026-05-05T00:00:00.000Z');
  });

  it('rejects creates without ids (non-replayable mutations)', () => {
    const m: GraphMutation = {
      id: 'm1',
      action: 'add_service',
      payload: { service: { name: 'A', type: 'compute' } },
      createdAt: '2026-01-01T00:00:00Z',
    };
    expect(() => applyMutation(sampleGraph(), m)).toThrow(/requires service.id/);
  });

  it('result shares no mutable references with the payload', () => {
    const m = createMutation('add_service', { service: { id: 'n', name: 'N', type: 'compute', tags: ['a'] } });
    const g = applyMutation(sampleGraph(), m);
    m.payload.service.tags!.push('mutated-later');
    expect(g.services.find((s) => s.id === 'n')!.tags).toEqual(['a']);
  });

  it('createMutation deep-copies the caller payload', () => {
    const service = { id: 'k', name: 'K', type: 'compute' as const, tags: ['x'] };
    const m = createMutation('add_service', { service });
    service.tags.push('y');
    expect(m.payload.service.tags).toEqual(['x']);
  });
});

describe('revisions, atomicity and optimistic concurrency', () => {
  it('commits advance the revision by exactly one per batch', () => {
    const g = sampleGraph();
    const { graph: g1, result } = commitMutations(g, [
      createMutation('update_runtime', { serviceId: 'svc', runtime: 'lambda' }),
      createMutation('update_runtime', { serviceId: 'svc', runtime: 'fargate' }),
    ]);
    expect(result.revision).toBe(1);
    expect(g1.metadata.revision).toBe(1);
    expect(result.beforeHash).toBe(semanticHash(g));
    expect(result.afterHash).toBe(semanticHash(g1));
  });

  it('partial failure leaves the graph and revision untouched (atomic rollback)', () => {
    const g = sampleGraph();
    const before = canonicalJSON(g);
    const { graph, result } = commitMutations(g, [
      createMutation('add_service', { service: { id: 'ok', name: 'OK', type: 'compute' } }),
      createMutation('update_connection', { id: 'c1', patch: { target: 'ghost' } }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.applied).toEqual([]);
    expect(graph).toBe(g);
    expect(canonicalJSON(graph)).toBe(before);
  });

  it('refuses a plan whose base no longer matches (concurrent edit)', () => {
    const base = sampleGraph();
    const p = createPlan('x', [createMutation('update_runtime', { serviceId: 'svc', runtime: 'lambda' })], { base });
    const edited = commitMutations(base, [createMutation('update_service', { id: 'svc', patch: { name: 'Renamed' } })]).graph;
    const r = applyPlan(edited, p, { enforceBase: true });
    expect(r.result.ok).toBe(false);
    expect(r.result.conflict).toBe(true);
    expect(r.graph).toBe(edited);
  });

  it('cosmetic moves do not create conflicts', () => {
    const base = sampleGraph();
    const p = createPlan('x', [createMutation('update_runtime', { serviceId: 'svc', runtime: 'lambda' })], { base });
    const moved = { ...base, services: base.services.map((s) => ({ ...s, position: { x: 5, y: 5 } })) };
    expect(applyPlan(moved, p, { enforceBase: true }).result.ok).toBe(true);
  });

  it('refuses a plan with no base when enforcing', () => {
    const p = createPlan('x', []);
    expect(applyPlan(sampleGraph(), p, { enforceBase: true }).result.conflict).toBe(true);
  });

  it('out-of-order mutations fail atomically (connection before its service)', () => {
    const add = createMutation('add_service', { service: { id: 'late', name: 'Late', type: 'compute' } });
    const link = createMutation('add_connection', {
      connection: { source: 'svc', target: 'late', protocol: 'grpc', direction: 'unidirectional', encryption: 'tls' },
    });
    expect(commitMutations(sampleGraph(), [link, add]).result.ok).toBe(false);
    expect(commitMutations(sampleGraph(), [add, link]).result.ok).toBe(true);
  });
});

describe('executor input validation', () => {
  const g = sampleGraph();
  const bad: [string, GraphMutation][] = [
    ['duplicate service id', createMutation('add_service', { service: { id: 'svc', name: 'Dup', type: 'compute' } })],
    ['invalid category', createMutation('add_service', { service: { name: 'X', type: 'mainframe' as never } })],
    ['invalid id chars', createMutation('add_service', { service: { id: 'has space', name: 'X', type: 'compute' } })],
    ['unknown add_service field', createMutation('add_service', { service: { name: 'X', type: 'compute', evil: 1 } as never })],
    ['retarget edge to unknown node', createMutation('update_connection', { id: 'c1', patch: { target: 'ghost' } })],
    ['invalid protocol patch', createMutation('update_connection', { id: 'c1', patch: { protocol: 'smtp' as never } })],
    ['changing connection id', createMutation('update_connection', { id: 'c1', patch: { id: 'c9' } })],
    ['changing service id', createMutation('update_service', { id: 'svc', patch: { id: 'other' } })],
    ['invalid region patch', createMutation('update_service', { id: 'svc', patch: { region: 'mars-1' as never } })],
    ['non-patchable field', createMutation('update_service', { id: 'svc', patch: { owner: 'x' } as never })],
    ['empty name', createMutation('update_service', { id: 'svc', patch: { name: '  ' } })],
    ['invalid runtime', createMutation('update_runtime', { serviceId: 'svc', runtime: 'mainframe' as never })],
    ['invalid exposure', createMutation('update_security', { serviceId: 'svc', exposure: 'world' as never })],
    ['add_region unknown service', createMutation('add_region', { region: 'eu-west-1', applyToServiceIds: ['ghost'] })],
    ['add_region invalid region', createMutation('add_region', { region: 'moon' as never })],
    ['connection missing protocol', createMutation('add_connection', { connection: { source: 'svc', target: 'db', direction: 'unidirectional', encryption: 'tls' } as never })],
    ['connection id collision', createMutation('add_connection', { connection: { id: 'c1', source: 'svc', target: 'db', protocol: 'sql', direction: 'unidirectional', encryption: 'tls' } })],
    ['metadata empty name', createMutation('update_metadata', { name: '' })],
  ];
  it.each(bad)('rejects %s', (_n, m) => {
    expect(() => applyMutation(g, m)).toThrow();
  });

  it('update_metadata renames through the executor', () => {
    const next = applyMutation(g, createMutation('update_metadata', { name: 'Renamed' }));
    expect(next.metadata.name).toBe('Renamed');
    expect(diffGraphs(g, next).some((d) => d.kind === 'metadata-changed')).toBe(true);
  });
});

describe('semantic diff completeness', () => {
  it('reports connection endpoint changes and description edits', () => {
    const g = sampleGraph();
    const g2 = applyMutation(
      applyMutation(g, createMutation('update_connection', { id: 'c1', patch: { target: 'db' } })),
      createMutation('update_service', { id: 'svc', patch: { description: 'new' } }),
    );
    const d = diffGraphs(g, g2);
    expect(d.find((e) => e.kind === 'connection-modified')?.detail).toMatch(/target/);
    expect(d.find((e) => e.kind === 'service-modified')?.detail).toMatch(/description/);
  });
});

describe('AI plan sanitizer', () => {
  it('drops a colliding create and every later reference to that id', () => {
    const plan = rawPlanToPlan(
      {
        mutations: [
          { action: 'add_service', payload: { service: { id: 'svc', name: 'New Audit', type: 'compute' } } },
          {
            action: 'add_connection',
            payload: { connection: { source: 'api', target: 'svc', protocol: 'https', direction: 'unidirectional', encryption: 'tls' } },
          },
          { action: 'update_runtime', payload: { serviceId: 'db', runtime: 'managed' } },
        ],
      },
      sampleGraph(),
    );
    expect(plan.mutations.map((m) => m.action)).toEqual(['update_runtime']);
    expect(plan.warnings?.join(' ')).toMatch(/already exists/);
  });

  it('does not mutate the raw model output', () => {
    const raw = { mutations: [{ action: 'add_service', payload: { service: { name: 'A', type: 'compute' } } }] };
    const snapshot = JSON.stringify(raw);
    rawPlanToPlan(raw, sampleGraph());
    expect(JSON.stringify(raw)).toBe(snapshot);
  });

  it('drops references to services removed earlier in the same plan', () => {
    const plan = rawPlanToPlan(
      {
        mutations: [
          { action: 'remove_service', payload: { id: 'db' } },
          { action: 'update_runtime', payload: { serviceId: 'db', runtime: 'managed' } },
        ],
      },
      sampleGraph(),
    );
    expect(plan.mutations).toHaveLength(1);
  });

  it('drops schema-invalid payloads (enum injection) via dry-run', () => {
    const plan = rawPlanToPlan(
      { mutations: [{ action: 'update_service', payload: { id: 'svc', patch: { exposure: 'everyone' } } }] },
      sampleGraph(),
    );
    expect(plan.mutations).toHaveLength(0);
    expect(plan.warnings?.[0]).toMatch(/exposure/);
  });

  it('refuses update_metadata from planners', () => {
    const plan = rawPlanToPlan({ mutations: [{ action: 'update_metadata', payload: { name: 'pwned' } }] }, sampleGraph());
    expect(plan.mutations).toHaveLength(0);
  });

  it('stamps the plan base and every sanitized plan applies cleanly', () => {
    const g = sampleGraph();
    const plan = rawPlanToPlan(
      { mutations: [{ action: 'add_service', payload: { service: { id: 'x', name: 'X', type: 'cache' } } }] },
      g,
    );
    expect(plan.base?.hash).toBe(semanticHash(g));
    expect(applyPlan(g, plan, { enforceBase: true }).result.ok).toBe(true);
  });
});

// ---- Property-based: random mutation sequences ---------------------------
// Seeded PRNG (mulberry32) so failures are reproducible without a new
// dependency. Invariants checked after every committed step:
//   I1 referential integrity: every connection endpoint exists
//   I2 unique ids
//   I3 replay of the recorded history from the initial graph reproduces
//      the exact final graph
//   I4 failed commits never change the graph

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomMutation(g: ArchitectureGraph, rnd: () => number, i: number): GraphMutation {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const svcIds = [...g.services.map((s) => s.id), 'ghost'];
  const connIds = [...g.connections.map((c) => c.id), 'ghost-c'];
  const actions: MutationAction[] = [
    'add_service', 'add_service', 'remove_service', 'update_service', 'add_connection', 'add_connection',
    'remove_connection', 'update_connection', 'add_region', 'update_runtime', 'update_security',
  ];
  const opts = { createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`, id: `m${i}` };
  switch (pick(actions)) {
    case 'add_service':
      return createMutation('add_service', { service: { id: rnd() < 0.1 ? pick(svcIds) : `s${i}`, name: `S${i}`, type: pick(['compute', 'data', 'cache'] as const) } }, opts);
    case 'remove_service':
      return createMutation('remove_service', { id: pick(svcIds) }, opts);
    case 'update_service':
      return createMutation('update_service', { id: pick(svcIds), patch: rnd() < 0.2 ? { region: 'nowhere' as never } : { name: `N${i}` } }, opts);
    case 'add_connection':
      return createMutation('add_connection', { connection: { id: `c${i}`, source: pick(svcIds), target: pick(svcIds), protocol: 'grpc', direction: 'unidirectional', encryption: pick(['none', 'tls', 'mtls'] as const) } }, opts);
    case 'remove_connection':
      return createMutation('remove_connection', { id: pick(connIds) }, opts);
    case 'update_connection':
      return createMutation('update_connection', { id: pick(connIds), patch: { target: pick(svcIds) } }, opts);
    case 'add_region':
      return createMutation('add_region', { region: 'eu-west-1', applyToServiceIds: rnd() < 0.5 ? [] : [pick(svcIds)] }, opts);
    case 'update_runtime':
      return createMutation('update_runtime', { serviceId: pick(svcIds), runtime: 'lambda' }, opts);
    default:
      return createMutation('update_security', { serviceId: pick(svcIds), observability: true }, opts);
  }
}

describe('property: random mutation sequences preserve invariants', () => {
  for (const seed of [1, 7, 42, 1337, 2026]) {
    it(`seed ${seed}`, () => {
      const rnd = mulberry32(seed);
      const initial = sampleGraph();
      let g = initial;
      const history: GraphMutation[][] = [];
      for (let i = 0; i < 300; i++) {
        const batch = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, k) => randomMutation(g, rnd, i * 10 + k));
        const before = canonicalJSON(g);
        const { graph: next, result } = commitMutations(g, batch);
        if (!result.ok) {
          expect(canonicalJSON(next)).toBe(before); // I4
          continue;
        }
        g = next;
        history.push(batch);
        const ids = new Set(g.services.map((s) => s.id));
        for (const c of g.connections) {
          expect(ids.has(c.source) && ids.has(c.target)).toBe(true); // I1
        }
        expect(ids.size).toBe(g.services.length); // I2
        expect(new Set(g.connections.map((c) => c.id)).size).toBe(g.connections.length);
      }
      // I3: replay recorded history (after a persistence round-trip).
      const replayHistory = JSON.parse(JSON.stringify(history)) as GraphMutation[][];
      let r = initial;
      for (const batch of replayHistory) {
        const out = commitMutations(r, batch);
        expect(out.result.ok).toBe(true);
        r = out.graph;
      }
      expect(canonicalJSON(r)).toBe(canonicalJSON(g));
      expect(history.length).toBeGreaterThan(20);
    });
  }
});
