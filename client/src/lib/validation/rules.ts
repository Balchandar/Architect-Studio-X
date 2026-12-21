// Built-in validation rules. Each rule states what kind of claim it makes
// (fact / assumption / policy) and only claims what the graph can support.
// Finding IDs are stable (used to compute before/after deltas in plan review).

import type { ServiceNode } from '@/types/graph';
import { neighborsIn, neighborsOut, type GraphIndex, type ValidationRule } from './contract';

const DATASTORE = new Set(['data', 'storage', 'cache']);
const HA_TAGS = /^(ha|multi-az|replicated|replica|clustered|high-availability)$/i;
const BACKUP_TAGS = /^(backup|archive|dr|pitr|snapshot)$/i;

const nameOf = (idx: GraphIndex, id: string) => idx.byId.get(id)?.name ?? id;
const hasTag = (s: ServiceNode, re: RegExp) => s.tags.some((t) => re.test(t));

export const publicDatastore: ValidationRule = {
  id: 'security.public-datastore',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'critical',
  confidence: 'high',
  title: 'Datastore declared publicly exposed',
  description: 'A data, storage or cache service is modelled with exposure=public.',
  remediation: 'Place the datastore in a private network and expose it only through an application tier, gateway or private endpoint.',
  evaluate: ({ graph }) =>
    graph.services
      .filter((s) => DATASTORE.has(s.type) && s.exposure === 'public')
      .map((s) => ({
        id: `r.public-db.${s.id}`,
        title: `${s.name} is declared reachable from the public internet`,
        detail: `${s.name} is a ${s.type} service with exposure=public in the model. Datastores should not be directly internet-exposed.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.type = ${s.type}`, `${s.id}.exposure = public`],
      })),
};

export const plaintextLink: ValidationRule = {
  id: 'security.plaintext-link',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'critical',
  confidence: 'high',
  title: 'Connection declared without transport encryption',
  description: 'A connection is modelled with encryption=none.',
  remediation: 'Enable TLS on the link, or mTLS where peer identity matters.',
  evaluate: ({ graph, index }) =>
    graph.connections
      .filter((c) => c.encryption === 'none')
      .map((c) => ({
        id: `r.no-tls.${c.id}`,
        title: `${nameOf(index, c.source)} → ${nameOf(index, c.target)} is declared plaintext`,
        detail: `The ${c.protocol} link is modelled with encryption=none.`,
        affectedNodeIds: [c.source, c.target],
        evidence: [`${c.id}.encryption = none`, `${c.id}.protocol = ${c.protocol}`],
      })),
};

export const paymentExternalMtls: ValidationRule = {
  id: 'security.payment-external-mtls',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Payment integration with an external party without mTLS',
  description:
    'A service identified as payment-related connects to an external service without mTLS. Tagging with pay/pci is a fact; identification by name only is an assumption.',
  remediation: 'Use mTLS (or an equivalent mutually authenticated channel) for out-of-network payment integrations.',
  evaluate: ({ graph, index }) => {
    const out = [];
    for (const p of graph.services) {
      const tagged = hasTag(p, /pay|pci/i);
      if (!tagged && !/payment/i.test(p.name)) continue;
      const links = [...(index.out.get(p.id) ?? []), ...(index.in.get(p.id) ?? [])];
      const seen = new Set<string>();
      for (const link of links) {
        if (seen.has(link.id)) continue;
        seen.add(link.id);
        const otherId = link.source === p.id ? link.target : link.source;
        const other = index.byId.get(otherId);
        if (other?.type !== 'external' || link.encryption === 'mtls') continue;
        out.push({
          id: `r.payment-mtls.${link.id}`,
          title: `${p.name} ↔ ${other.name} should use mTLS`,
          detail: `Link ${link.id} to external ${other.name} uses ${link.encryption}.${tagged ? '' : ` ${p.name} was identified as payment-related by its name only.`}`,
          affectedNodeIds: [p.id, other.id],
          kind: tagged ? ('fact' as const) : ('assumption' as const),
          confidence: tagged ? ('high' as const) : ('medium' as const),
          evidence: [
            tagged ? `${p.id}.tags include pay/pci` : `${p.id}.name matches /payment/`,
            `${other.id}.type = external`,
            `${link.id}.encryption = ${link.encryption}`,
          ],
        });
      }
    }
    return out;
  },
};

export const datastoreAtRest: ValidationRule = {
  id: 'security.datastore-unencrypted-at-rest',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Datastore declared unencrypted at rest',
  description: 'A datastore is modelled with encryption.atRest=false.',
  remediation: 'Enable storage-level encryption (KMS-managed keys or platform encryption).',
  evaluate: ({ graph }) =>
    graph.services
      .filter((s) => DATASTORE.has(s.type) && s.encryption?.atRest === false)
      .map((s) => ({
        id: `r.no-rest.${s.id}`,
        title: `${s.name} is declared unencrypted at rest`,
        detail: `${s.name} is modelled with encryption.atRest = false.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.encryption.atRest = false`],
      })),
};

export const singleRegion: ValidationRule = {
  id: 'reliability.single-region',
  version: 2,
  category: 'reliability',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'All regional services modelled in one region',
  description:
    'Every compute/data service is placed in the same region. Services marked global (managed edge/global services) are not counted.',
  remediation: 'Model a failover region (active-passive) or a multi-region deployment for critical paths, or record the accepted risk in an ADR.',
  evaluate: ({ graph }) => {
    const inScope = graph.services.filter((s) => !['client', 'cdn', 'external'].includes(s.type) && s.region !== 'global');
    if (inScope.length === 0) return [];
    const regions = new Set(inScope.map((s) => s.region));
    if (regions.size !== 1 || regions.has('multi-region')) return [];
    const region = [...regions][0];
    const declared = (graph.metadata.regions ?? []).filter((r) => r !== region);
    return [
      {
        id: 'r.single-region',
        title: `All regional services are modelled in ${region}`,
        detail:
          `${inScope.length} service(s) are placed only in ${region}; a regional outage would affect all of them.` +
          (declared.length ? ` Regions ${declared.join(', ')} are declared on the project but no service is placed there.` : ''),
        evidence: [`regions of ${inScope.length} in-scope services = {${region}}`, ...(declared.length ? [`metadata.regions = ${declared.join(', ')}`] : [])],
      },
    ];
  },
};

export const observabilityNotModelled: ValidationRule = {
  id: 'observability.not-modelled',
  version: 2,
  category: 'observability',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'No observability components modelled',
  description: 'The model contains compute or data services but no observability service. This does not prove the real system is uninstrumented.',
  remediation: 'Model the metrics/logging/tracing stack and connect critical services to it.',
  evaluate: ({ graph }) => {
    const relevant = graph.services.some((s) => s.type === 'compute' || s.type === 'data');
    if (!relevant || graph.services.some((s) => s.type === 'observability')) return [];
    return [
      {
        id: 'r.missing-obs',
        title: 'No observability stack is modelled',
        detail: 'The architecture contains compute/data services but no observability component. If one exists, add it to the model.',
        evidence: ['0 services with type = observability'],
      },
    ];
  },
};

export const observabilityCoverage: ValidationRule = {
  id: 'observability.critical-coverage',
  version: 1,
  category: 'observability',
  kind: 'assumption',
  defaultSeverity: 'suggestion',
  confidence: 'medium',
  title: 'Critical service with no modelled telemetry path',
  description:
    'An observability component exists, but a high/critical compute service neither declares observability=true nor connects to an observability node. Presence of an observability node does not prove coverage.',
  remediation: 'Set observability=true once instrumented, or model the telemetry connection.',
  appliesTo: ({ graph }) => graph.services.some((s) => s.type === 'observability'),
  evaluate: ({ graph, index }) =>
    graph.services
      .filter((s) => s.type === 'compute' && (s.criticality === 'high' || s.criticality === 'critical'))
      .filter((s) => s.observability !== true)
      .filter((s) => ![...neighborsOut(index, s.id), ...neighborsIn(index, s.id)].some((n) => index.byId.get(n)?.type === 'observability'))
      .map((s) => ({
        id: `r.obs-coverage.${s.id}`,
        title: `Telemetry for ${s.name} is not modelled`,
        detail: `${s.name} (${s.criticality}) has observability unset and no link to an observability service. It may be instrumented in reality; the model does not say.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.observability = ${String(s.observability)}`, `no edge between ${s.id} and an observability node`],
      })),
};

export const datastoreRedundancy: ValidationRule = {
  id: 'reliability.datastore-redundancy-not-modelled',
  version: 2,
  category: 'reliability',
  kind: 'assumption',
  defaultSeverity: 'suggestion',
  confidence: 'low',
  title: 'No redundancy modelled for a critical datastore',
  description:
    'A high/critical data service has no modelled replica/peer and no HA tag. The model has no HA attribute, so this cannot be verified — many managed databases are HA by configuration.',
  remediation: "Model the replica or HA peer, tag the service 'ha'/'multi-az' if the platform provides it, or record the accepted risk.",
  evaluate: ({ graph }) => {
    const out = [];
    for (const s of graph.services) {
      if (s.type !== 'data' || (s.criticality !== 'high' && s.criticality !== 'critical')) continue;
      if (s.region === 'multi-region' || hasTag(s, HA_TAGS)) continue;
      const peers = graph.services.filter(
        (o) => o.id !== s.id && o.type === s.type && (hasTag(o, /replica|standby/i) || /replica|standby/i.test(o.name)),
      );
      if (peers.length) continue;
      out.push({
        id: `r.spof.${s.id}`,
        title: `No redundancy is modelled for ${s.name}`,
        detail: `${s.name} (${s.criticality}) has no modelled replica/standby and no HA tag. If it truly runs as a single instance it is a single point of failure.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.criticality = ${s.criticality}`, `no 'ha'/'multi-az' tag`, `no replica/standby service modelled`],
      });
    }
    return out;
  },
};

export const publicComputeWithoutEdge: ValidationRule = {
  id: 'security.public-service-without-edge',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Internal-tier service declared public',
  description: "A compute or data service is declared exposure=public and is not tagged 'public-facing'.",
  remediation: "Front it with a gateway/load balancer/private network, or tag it 'public-facing' if that is intended.",
  evaluate: ({ graph }) =>
    graph.services
      .filter((s) => (s.type === 'compute' || s.type === 'data') && s.exposure === 'public' && !s.tags.includes('public-facing'))
      .map((s) => ({
        id: `r.iface.${s.id}`,
        title: `${s.name} is declared public without an edge layer`,
        detail: `${s.name} is a ${s.type} service with exposure=public and no 'public-facing' tag.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.type = ${s.type}`, `${s.id}.exposure = public`],
      })),
};

export const backupNotModelled: ValidationRule = {
  id: 'reliability.backup-not-modelled',
  version: 2,
  category: 'reliability',
  kind: 'assumption',
  defaultSeverity: 'suggestion',
  confidence: 'medium',
  title: 'No backup path modelled for a database',
  description:
    "A data service has no connection to a backup/archive storage node and no backup tag. A backup node existing elsewhere in the graph does not prove this database is backed up, and a modelled backup does not prove restores work.",
  remediation: "Connect the database to its backup target, or tag it 'backup'/'pitr' if the platform provides it; verify restores separately.",
  evaluate: ({ graph, index }) =>
    graph.services
      .filter((s) => s.type === 'data' && !hasTag(s, BACKUP_TAGS))
      .filter((s) => {
        const ns = [...neighborsOut(index, s.id), ...neighborsIn(index, s.id)];
        return !ns.some((n) => {
          const o = index.byId.get(n);
          return o?.type === 'storage' && (hasTag(o, BACKUP_TAGS) || /backup|archive|snapshot/i.test(o.name));
        });
      })
      .map((s) => ({
        id: `r.no-backup.${s.id}`,
        title: `No backup path is modelled for ${s.name}`,
        detail: `${s.name} is not connected to a backup/archive storage node and has no backup tag.`,
        affectedNodeIds: [s.id],
        evidence: [`no edge from ${s.id} to storage tagged backup/archive/dr`, `${s.id}.tags lack backup/pitr`],
      })),
};

function isWaf(s: ServiceNode) {
  return s.type === 'security' && (/waf|firewall/i.test(s.name) || hasTag(s, /^waf$/i));
}

export const wafPath: ValidationRule = {
  id: 'security.waf-coverage',
  version: 2,
  category: 'security',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Ingress path to a gateway bypasses the WAF',
  description:
    'If a WAF is modelled, every path from an ingress node (client, external, public CDN) to a public gateway must traverse it (fact). If no WAF is modelled at all, that is reported as an assumption — the gateway may provide WAF functionality.',
  remediation: 'Route ingress traffic through the WAF, or model that the gateway provides WAF capability.',
  evaluate: ({ graph, index }) => {
    const gateways = graph.services.filter((s) => s.type === 'gateway' && (s.exposure === 'public' || neighborsIn(index, s.id).some((n) => index.byId.get(n)?.type === 'client')));
    if (!gateways.length) return [];
    const wafs = graph.services.filter(isWaf);
    if (!wafs.length) {
      return gateways
        .filter((g) => !hasTag(g, /^waf$/i))
        .map((g) => ({
          id: `r.no-waf.${g.id}`,
          title: `No WAF is modelled in front of ${g.name}`,
          detail: `${g.name} receives public traffic and no WAF is modelled. If the gateway includes WAF capability, tag it 'waf'.`,
          affectedNodeIds: [g.id],
          kind: 'assumption' as const,
          severity: 'suggestion' as const,
          confidence: 'low' as const,
          evidence: ['0 security services named/tagged WAF', `${g.id}.exposure = ${g.exposure ?? 'unset'}`],
        }));
    }
    const wafIds = new Set(wafs.map((w) => w.id));
    const ingress = graph.services.filter((s) => s.type === 'client' || s.type === 'external' || (s.type === 'cdn' && s.exposure === 'public'));
    const out = [];
    for (const g of gateways) {
      // BFS from ingress nodes over directed edges, never entering a WAF.
      const prev = new Map<string, string | null>();
      const queue: string[] = [];
      for (const i of ingress) {
        if (!wafIds.has(i.id)) {
          prev.set(i.id, null);
          queue.push(i.id);
        }
      }
      let hit = false;
      while (queue.length && !hit) {
        const cur = queue.shift()!;
        for (const n of neighborsOut(index, cur)) {
          if (wafIds.has(n) || prev.has(n)) continue;
          prev.set(n, cur);
          if (n === g.id) {
            hit = true;
            break;
          }
          queue.push(n);
        }
      }
      if (!hit) continue;
      const path: string[] = [];
      for (let at: string | null = g.id; at; at = prev.get(at) ?? null) path.unshift(nameOf(index, at));
      out.push({
        id: `r.waf-bypass.${g.id}`,
        title: `Traffic can reach ${g.name} without passing the WAF`,
        detail: `Modelled path ${path.join(' → ')} does not traverse ${wafs.map((w) => w.name).join(' / ')}.`,
        affectedNodeIds: [g.id],
        evidence: [`path: ${path.join(' → ')}`],
      });
    }
    return out;
  },
};

export const syncCycle: ValidationRule = {
  id: 'reliability.synchronous-cycle',
  version: 1,
  category: 'reliability',
  kind: 'fact',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Synchronous dependency cycle',
  description: 'Services call each other synchronously in a cycle (async links excluded). Cycles amplify cascading failures and complicate deployment order.',
  remediation: 'Break the cycle with an async boundary (queue/event), or merge the services.',
  evaluate: ({ graph }) => {
    const adj = new Map<string, string[]>();
    for (const c of graph.connections) {
      if (c.async) continue;
      adj.set(c.source, [...(adj.get(c.source) ?? []), c.target]);
    }
    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const seenKeys = new Set<string>();
    const dfs = (u: string) => {
      color.set(u, 1);
      stack.push(u);
      for (const v of adj.get(u) ?? []) {
        if (color.get(v) === 1) {
          const cyc = stack.slice(stack.indexOf(v));
          const key = [...cyc].sort().join(',');
          if (!seenKeys.has(key) && cycles.length < 10) {
            seenKeys.add(key);
            cycles.push(cyc);
          }
        } else if (!color.get(v)) dfs(v);
      }
      stack.pop();
      color.set(u, 2);
    };
    for (const s of graph.services) if (!color.get(s.id)) dfs(s.id);
    return cycles
      .filter((c) => c.length > 1)
      .map((cyc) => {
        const names = cyc.map((id) => graph.services.find((s) => s.id === id)?.name ?? id);
        return {
          id: `r.sync-cycle.${[...cyc].sort().join('+')}`,
          title: `Synchronous cycle: ${names.join(' → ')} → ${names[0]}`,
          detail: `${cyc.length} services depend on each other synchronously.`,
          affectedNodeIds: cyc,
          evidence: [`cycle over non-async links: ${cyc.join(' → ')} → ${cyc[0]}`],
        };
      });
  },
};

// ---- Parameterized organizational policy rules (off until configured) ----

export const allowedRegionsPolicy: ValidationRule = {
  id: 'policy.allowed-regions',
  version: 1,
  category: 'data-governance',
  kind: 'policy',
  defaultSeverity: 'critical',
  confidence: 'high',
  title: 'Service placed outside allowed regions',
  description: 'Organization data-residency policy: services must be placed in one of params.regions.',
  remediation: 'Move the service to an allowed region or obtain a documented exception.',
  enabledByDefault: false,
  defaultParams: { regions: [] as string[], includeGlobal: true },
  appliesTo: ({ params }) => Array.isArray(params.regions) && (params.regions as unknown[]).length > 0,
  evaluate: ({ graph, params }) => {
    const allowed = new Set(params.regions as string[]);
    if (params.includeGlobal) allowed.add('global');
    return graph.services
      .filter((s) => !['client', 'external'].includes(s.type) && !allowed.has(s.region))
      .map((s) => ({
        id: `p.region.${s.id}`,
        title: `${s.name} is in ${s.region}, outside the allowed regions`,
        detail: `Policy allows: ${[...allowed].join(', ')}.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.region = ${s.region}`, `policy regions = ${[...allowed].join(', ')}`],
      }));
  },
};

export const requiredTagsPolicy: ValidationRule = {
  id: 'policy.required-tags',
  version: 1,
  category: 'cloud',
  kind: 'policy',
  defaultSeverity: 'warning',
  confidence: 'high',
  title: 'Required tags missing',
  description: 'Organization tagging policy: services at or above params.minCriticality must carry every tag in params.tags.',
  remediation: 'Add the required tags (e.g. owner, cost-center, data-classification).',
  enabledByDefault: false,
  defaultParams: { tags: [] as string[], minCriticality: 'high' },
  appliesTo: ({ params }) => Array.isArray(params.tags) && (params.tags as unknown[]).length > 0,
  evaluate: ({ graph, params }) => {
    const order = ['low', 'medium', 'high', 'critical'];
    const min = order.indexOf(String(params.minCriticality));
    const required = params.tags as string[];
    return graph.services
      .filter((s) => order.indexOf(s.criticality) >= (min < 0 ? 0 : min) && !['client', 'external'].includes(s.type))
      .map((s) => ({ s, missing: required.filter((t) => !s.tags.some((x) => x === t || x.startsWith(`${t}:`))) }))
      .filter(({ missing }) => missing.length > 0)
      .map(({ s, missing }) => ({
        id: `p.tags.${s.id}`,
        title: `${s.name} is missing required tags: ${missing.join(', ')}`,
        detail: `Services with criticality ≥ ${String(params.minCriticality)} must carry: ${required.join(', ')}.`,
        affectedNodeIds: [s.id],
        evidence: [`${s.id}.tags = [${s.tags.join(', ')}]`],
      }));
  },
};

export const BUILT_IN_RULES: ValidationRule[] = [
  publicDatastore,
  plaintextLink,
  paymentExternalMtls,
  datastoreAtRest,
  singleRegion,
  observabilityNotModelled,
  observabilityCoverage,
  datastoreRedundancy,
  publicComputeWithoutEdge,
  backupNotModelled,
  wafPath,
  syncCycle,
  allowedRegionsPolicy,
  requiredTagsPolicy,
];
