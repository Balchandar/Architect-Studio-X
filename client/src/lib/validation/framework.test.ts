import { describe, it, expect } from 'vitest';
import { defaultRegistry, runValidation, validate } from './engine';
import { parsePolicy, RuleRegistry, runRules } from './registry';
import type { ValidationRule } from './contract';
import { sampleGraph } from '@/lib/graph/__fixtures__/graph';
import type { ArchitectureGraph, ServiceNode } from '@/types/graph';

const svc = (over: Partial<ServiceNode> & Pick<ServiceNode, 'id' | 'type' | 'name'>): ServiceNode => ({
  runtime: 'managed',
  region: 'us-east-1',
  criticality: 'medium',
  tags: [],
  ...over,
});

function g(): ArchitectureGraph {
  return structuredClone(sampleGraph());
}

const ids = (graph: ArchitectureGraph) => runValidation(graph).map((i) => i.id);

describe('rule contract', () => {
  it('every built-in rule declares the full contract', () => {
    for (const r of defaultRegistry.list()) {
      expect(r.id).toMatch(/^[a-z]+(\.[a-z0-9-]+)+$/);
      expect(r.version).toBeGreaterThanOrEqual(1);
      expect(['fact', 'assumption', 'policy', 'runtime']).toContain(r.kind);
      expect(r.title.length).toBeGreaterThan(0);
      expect(r.description.length).toBeGreaterThan(0);
      expect(r.remediation.length).toBeGreaterThan(0);
    }
  });

  it('every finding carries rule id, version, kind and evidence', () => {
    const graph = g();
    graph.connections[0].encryption = 'none';
    for (const f of runValidation(graph)) {
      expect(f.ruleId).toBeTruthy();
      expect(f.ruleVersion).toBeGreaterThanOrEqual(1);
      expect(f.findingKind).toBeTruthy();
      expect(f.evidence?.length).toBeGreaterThan(0);
      expect(f.remediation).toBeTruthy();
    }
  });

  it('is deterministic', () => {
    expect(runValidation(g())).toEqual(runValidation(g()));
  });
});

describe('registry', () => {
  const rule: ValidationRule = {
    id: 'test.rule',
    version: 1,
    category: 'security',
    kind: 'fact',
    defaultSeverity: 'warning',
    confidence: 'high',
    title: 't',
    description: 'd',
    remediation: 'r',
    evaluate: () => [{ id: 'x', title: 'x', detail: 'x', evidence: ['e'] }],
  };

  it('rejects duplicate ids, bad ids and bad versions', () => {
    const r = new RuleRegistry().register(rule);
    expect(() => r.register(rule)).toThrow(/duplicate/);
    expect(() => new RuleRegistry().register({ ...rule, id: 'Bad Id' })).toThrow(/invalid rule id/);
    expect(() => new RuleRegistry().register({ ...rule, version: 0 })).toThrow(/version/);
  });

  it('reports a throwing rule as an error run instead of hiding it', () => {
    const r = new RuleRegistry()
      .register({ ...rule, id: 'test.boom', evaluate: () => { throw new Error('kaboom'); } })
      .register(rule);
    const report = runRules(g(), r);
    expect(report.runs.find((x) => x.ruleId === 'test.boom')).toMatchObject({ status: 'error', error: expect.stringContaining('kaboom') });
    expect(report.findings.map((f) => f.id)).toEqual(['x']);
  });
});

describe('policy', () => {
  it('rejects unknown rules, bad severities and wrong schema versions', () => {
    expect(parsePolicy({ schemaVersion: 2 }, defaultRegistry).errors).toContain('policy.schemaVersion must be 1');
    expect(parsePolicy({ schemaVersion: 1, rules: { 'nope.rule': {} } }, defaultRegistry).errors[0]).toMatch(/unknown rule/);
    expect(
      parsePolicy({ schemaVersion: 1, rules: { 'security.plaintext-link': { severity: 'fatal' } } }, defaultRegistry).errors[0],
    ).toMatch(/severity/);
    expect(parsePolicy('rm -rf', defaultRegistry).errors).toEqual(['policy must be an object']);
  });

  it('can disable a rule and override severity', () => {
    const graph = g();
    graph.connections[0].encryption = 'none';
    const { policy } = parsePolicy(
      {
        schemaVersion: 1,
        rules: {
          'reliability.single-region': { enabled: false },
          'security.plaintext-link': { severity: 'warning' },
        },
      },
      defaultRegistry,
    );
    const report = validate(graph, policy!);
    expect(report.findings.some((f) => f.id === 'r.single-region')).toBe(false);
    expect(report.findings.find((f) => f.id.startsWith('r.no-tls.'))?.severity).toBe('warning');
    expect(report.runs.find((r) => r.ruleId === 'reliability.single-region')?.status).toBe('disabled');
  });

  it('policy rules are off by default and enforce configured params', () => {
    expect(ids(g()).some((i) => i.startsWith('p.'))).toBe(false);
    const { policy } = parsePolicy(
      {
        schemaVersion: 1,
        rules: {
          'policy.allowed-regions': { enabled: true, params: { regions: ['eu-west-1'] } },
          'policy.required-tags': { enabled: true, params: { tags: ['owner'], minCriticality: 'critical' } },
        },
      },
      defaultRegistry,
    );
    const findings = validate(g(), policy!).findings;
    const region = findings.filter((f) => f.id.startsWith('p.region.'));
    expect(region.map((f) => f.id).sort()).toEqual(['p.region.api', 'p.region.db', 'p.region.svc']);
    expect(region[0].findingKind).toBe('policy');
    // only the critical DB needs tags
    expect(findings.filter((f) => f.id.startsWith('p.tags.')).map((f) => f.id)).toEqual(['p.tags.db']);
  });

  it('an enabled policy rule with no params is skipped, not vacuously passing', () => {
    const { policy } = parsePolicy({ schemaVersion: 1, rules: { 'policy.allowed-regions': { enabled: true } } }, defaultRegistry);
    expect(validate(g(), policy!).runs.find((r) => r.ruleId === 'policy.allowed-regions')?.status).toBe('skipped');
  });
});

describe('false-positive corrections', () => {
  it('SPOF: no finding when the datastore is tagged HA or a replica is modelled', () => {
    expect(ids(g())).toContain('r.spof.db');
    const tagged = g();
    tagged.services.find((s) => s.id === 'db')!.tags = ['multi-az'];
    expect(ids(tagged)).not.toContain('r.spof.db');
    const replica = g();
    replica.services.push(svc({ id: 'db2', type: 'data', name: 'Orders DB replica' }));
    expect(ids(replica)).not.toContain('r.spof.db');
  });

  it('SPOF is an assumption with low confidence', () => {
    const f = runValidation(g()).find((i) => i.id === 'r.spof.db')!;
    expect(f.findingKind).toBe('assumption');
    expect(f.confidence).toBe('low');
  });

  it('observability: presence alone does not satisfy coverage of critical services', () => {
    const graph = g();
    graph.services.push(svc({ id: 'obs', type: 'observability', name: 'Prometheus' }));
    const out = ids(graph);
    expect(out).not.toContain('r.missing-obs');
    expect(out).toContain('r.obs-coverage.svc');
    // connecting the service to the observability node satisfies the rule
    graph.connections.push({ id: 'c9', source: 'svc', target: 'obs', protocol: 'https', direction: 'unidirectional', encryption: 'tls' });
    expect(ids(graph)).not.toContain('r.obs-coverage.svc');
  });

  it('observability: service declaring observability=true is covered', () => {
    const graph = g();
    graph.services.push(svc({ id: 'obs', type: 'observability', name: 'Prometheus' }));
    graph.services.find((s) => s.id === 'svc')!.observability = true;
    expect(ids(graph)).not.toContain('r.obs-coverage.svc');
  });

  it('backup: an unrelated backup node does not satisfy a database', () => {
    const graph = g();
    graph.services.push(svc({ id: 'bk', type: 'storage', name: 'Backups', tags: ['backup'] }));
    expect(ids(graph)).toContain('r.no-backup.db');
    graph.connections.push({ id: 'c9', source: 'db', target: 'bk', protocol: 'https', direction: 'unidirectional', encryption: 'tls' });
    expect(ids(graph)).not.toContain('r.no-backup.db');
  });

  it('backup: a pitr tag satisfies the rule', () => {
    const graph = g();
    graph.services.find((s) => s.id === 'db')!.tags = ['pitr'];
    expect(ids(graph)).not.toContain('r.no-backup.db');
  });

  it('WAF: a WAF that is not on the ingress path is a bypass fact', () => {
    const graph = g();
    graph.services.push(svc({ id: 'web', type: 'client', name: 'Browser' }));
    graph.services.push(svc({ id: 'waf', type: 'security', name: 'WAF' }));
    graph.connections.push({ id: 'c8', source: 'web', target: 'api', protocol: 'https', direction: 'unidirectional', encryption: 'tls' });
    const bypass = runValidation(graph).find((i) => i.id === 'r.waf-bypass.api');
    expect(bypass?.findingKind).toBe('fact');
    expect(bypass?.evidence?.[0]).toContain('Browser → API Gateway');

    // route through the WAF → no bypass
    graph.connections = graph.connections.filter((c) => c.id !== 'c8');
    graph.connections.push(
      { id: 'c8', source: 'web', target: 'waf', protocol: 'https', direction: 'unidirectional', encryption: 'tls' },
      { id: 'c7', source: 'waf', target: 'api', protocol: 'https', direction: 'unidirectional', encryption: 'tls' },
    );
    expect(ids(graph).some((i) => i.startsWith('r.waf-bypass') || i.startsWith('r.no-waf'))).toBe(false);
  });

  it('WAF: a gateway tagged waf is not reported as missing one', () => {
    const graph = g();
    graph.services.find((s) => s.id === 'api')!.tags.push('waf');
    expect(ids(graph).some((i) => i.startsWith('r.no-waf'))).toBe(false);
  });

  it('single-region ignores global services and is silent for multi-region', () => {
    const graph = g();
    graph.services.push(svc({ id: 'dns', type: 'compute', name: 'Global DNS', region: 'global' }));
    expect(ids(graph)).toContain('r.single-region');
    graph.services.push(svc({ id: 'svc2', type: 'compute', name: 'Orders EU', region: 'eu-west-1' }));
    expect(ids(graph)).not.toContain('r.single-region');
  });

  it('payment rule: name-only match is an assumption, tag match is a fact', () => {
    const graph = g();
    graph.services.push(svc({ id: 'pay', type: 'compute', name: 'Payment Service' }));
    graph.services.push(svc({ id: 'psp', type: 'external', name: 'Card Processor' }));
    graph.connections.push({ id: 'cp', source: 'pay', target: 'psp', protocol: 'https', direction: 'unidirectional', encryption: 'tls' });
    expect(runValidation(graph).find((i) => i.id === 'r.payment-mtls.cp')?.findingKind).toBe('assumption');
    graph.services.find((s) => s.id === 'pay')!.tags = ['pci'];
    expect(runValidation(graph).find((i) => i.id === 'r.payment-mtls.cp')?.findingKind).toBe('fact');
  });

  it('detects synchronous cycles but ignores async links', () => {
    const graph = g();
    graph.connections.push({ id: 'back', source: 'db', target: 'api', protocol: 'https', direction: 'unidirectional', encryption: 'tls' });
    expect(ids(graph).some((i) => i.startsWith('r.sync-cycle.'))).toBe(true);
    graph.connections.find((c) => c.id === 'back')!.async = true;
    expect(ids(graph).some((i) => i.startsWith('r.sync-cycle.'))).toBe(false);
  });
});
