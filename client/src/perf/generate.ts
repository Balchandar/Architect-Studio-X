// Deterministic synthetic graphs for performance measurement.
import type { ArchitectureGraph, ServiceNode, Connection } from '@/types/graph';

const TYPES: ServiceNode['type'][] = ['compute', 'compute', 'compute', 'data', 'cache', 'queue', 'gateway', 'storage', 'observability'];

export function syntheticGraph(n: number, seed = 1): ArchitectureGraph {
  let s = seed >>> 0;
  const rnd = () => ((s = (s + 0x6d2b79f5) >>> 0), ((s ^ (s >>> 15)) * (1 | s) >>> 0) / 4294967296);
  const services: ServiceNode[] = [];
  for (let i = 0; i < n; i++) {
    const type = TYPES[i % TYPES.length];
    services.push({
      id: `svc_${i}`,
      type,
      name: `${type}-${i}`,
      runtime: 'kubernetes',
      region: i % 7 === 0 ? 'eu-west-1' : 'us-east-1',
      criticality: (['low', 'medium', 'high', 'critical'] as const)[i % 4],
      tags: i % 5 === 0 ? ['ha'] : [],
      exposure: type === 'gateway' ? 'public' : 'internal',
      encryption: { atRest: true, inTransit: true },
      position: { x: (i % 40) * 200, y: Math.floor(i / 40) * 120 },
    });
  }
  const connections: Connection[] = [];
  const edges = Math.round(n * 1.5);
  for (let i = 0; i < edges; i++) {
    const a = Math.floor(rnd() * n);
    let b = Math.floor(rnd() * n);
    if (b === a) b = (a + 1) % n;
    connections.push({
      id: `c_${i}`,
      source: `svc_${a}`,
      target: `svc_${b}`,
      protocol: 'https',
      direction: 'unidirectional',
      encryption: rnd() < 0.02 ? 'none' : 'tls',
      async: rnd() < 0.3,
    });
  }
  return {
    services,
    connections,
    constraints: [],
    decisions: [],
    metadata: { name: `synthetic-${n}`, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 0 },
  };
}
