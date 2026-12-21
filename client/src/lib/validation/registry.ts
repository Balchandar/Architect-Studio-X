// Rule registry + policy configuration + versioned execution.
//
// Extensibility model: organizations customize validation with a JSON
// policy (enable/disable rules, override severity, supply parameters to
// parameterized policy rules). Arbitrary executable third-party plugins are
// deliberately NOT supported; new rule logic is contributed as reviewed
// code implementing ValidationRule.

import type { ArchitectureGraph } from '@/types/graph';
import type { Insight, Severity } from '@/types/insights';
import { buildIndex, type RuleCategory, type ValidationRule } from './contract';

export interface RulePolicy {
  enabled?: boolean;
  severity?: Severity;
  params?: Record<string, unknown>;
}

export interface ValidationPolicy {
  /** Policy document schema version. */
  schemaVersion: 1;
  /** Organization's own version label for this policy (audit evidence). */
  name?: string;
  version?: string;
  rules?: Record<string, RulePolicy>;
}

export const DEFAULT_POLICY: ValidationPolicy = { schemaVersion: 1, name: 'built-in defaults', version: '1' };

const SEVERITIES: Severity[] = ['critical', 'warning', 'suggestion', 'info', 'ok'];

export function parsePolicy(raw: unknown, registry: RuleRegistry): { policy?: ValidationPolicy; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['policy must be an object'] };
  const p = raw as Record<string, unknown>;
  if (p.schemaVersion !== 1) errors.push('policy.schemaVersion must be 1');
  const rules: Record<string, RulePolicy> = {};
  if (p.rules !== undefined) {
    if (!p.rules || typeof p.rules !== 'object' || Array.isArray(p.rules)) errors.push('policy.rules must be an object');
    else
      for (const [id, v] of Object.entries(p.rules as Record<string, unknown>)) {
        if (!registry.get(id)) {
          errors.push(`policy.rules: unknown rule "${id}"`);
          continue;
        }
        if (!v || typeof v !== 'object') {
          errors.push(`policy.rules.${id} must be an object`);
          continue;
        }
        const rp = v as Record<string, unknown>;
        if (rp.enabled !== undefined && typeof rp.enabled !== 'boolean') errors.push(`policy.rules.${id}.enabled must be boolean`);
        if (rp.severity !== undefined && !SEVERITIES.includes(rp.severity as Severity)) errors.push(`policy.rules.${id}.severity invalid`);
        if (rp.params !== undefined && (typeof rp.params !== 'object' || rp.params === null || Array.isArray(rp.params)))
          errors.push(`policy.rules.${id}.params must be an object`);
        rules[id] = rp as RulePolicy;
      }
  }
  if (errors.length) return { errors };
  return {
    errors,
    policy: {
      schemaVersion: 1,
      name: typeof p.name === 'string' ? p.name : undefined,
      version: typeof p.version === 'string' ? p.version : undefined,
      rules,
    },
  };
}

export class RuleRegistry {
  private rules = new Map<string, ValidationRule>();

  register(rule: ValidationRule): this {
    if (!/^[a-z]+(\.[a-z0-9-]+)+$/.test(rule.id)) throw new Error(`invalid rule id "${rule.id}"`);
    if (this.rules.has(rule.id)) throw new Error(`duplicate rule id "${rule.id}"`);
    if (!Number.isInteger(rule.version) || rule.version < 1) throw new Error(`rule ${rule.id}: version must be a positive integer`);
    this.rules.set(rule.id, rule);
    return this;
  }

  get(id: string) {
    return this.rules.get(id);
  }

  list(): ValidationRule[] {
    return [...this.rules.values()];
  }
}

export interface RuleRun {
  ruleId: string;
  version: number;
  status: 'ran' | 'skipped' | 'disabled' | 'error';
  findings: number;
  error?: string;
}

export interface ValidationReport {
  findings: Insight[];
  runs: RuleRun[];
  policy: { name?: string; version?: string };
}

function insightCategory(c: RuleCategory): Insight['category'] {
  if (c === 'security' || c === 'data-governance') return 'security';
  if (c === 'cost') return 'cost';
  return 'reliability';
}

export function runRules(
  graph: ArchitectureGraph,
  registry: RuleRegistry,
  policy: ValidationPolicy = DEFAULT_POLICY,
): ValidationReport {
  const index = buildIndex(graph);
  const findings: Insight[] = [];
  const runs: RuleRun[] = [];
  for (const rule of registry.list()) {
    const rp = policy.rules?.[rule.id] ?? {};
    const enabled = rp.enabled ?? rule.enabledByDefault ?? true;
    if (!enabled) {
      runs.push({ ruleId: rule.id, version: rule.version, status: 'disabled', findings: 0 });
      continue;
    }
    const ctx = { graph, index, params: { ...(rule.defaultParams ?? {}), ...(rp.params ?? {}) } };
    try {
      if (rule.appliesTo && !rule.appliesTo(ctx)) {
        runs.push({ ruleId: rule.id, version: rule.version, status: 'skipped', findings: 0 });
        continue;
      }
      const out = rule.evaluate(ctx);
      for (const f of out) {
        findings.push({
          id: f.id,
          category: insightCategory(rule.category),
          severity: rp.severity ?? f.severity ?? rule.defaultSeverity,
          confidence: f.confidence ?? rule.confidence,
          title: f.title,
          detail: f.detail,
          affectedNodeIds: f.affectedNodeIds,
          source: 'validation',
          ruleId: rule.id,
          ruleVersion: rule.version,
          ruleCategory: rule.category,
          findingKind: f.kind ?? rule.kind,
          evidence: f.evidence,
          remediation: f.remediation ?? rule.remediation,
        });
      }
      runs.push({ ruleId: rule.id, version: rule.version, status: 'ran', findings: out.length });
    } catch (err) {
      // A faulty rule must not break validation, but it must not be silent:
      // the run is reported as an error so the UI/test can surface it.
      runs.push({ ruleId: rule.id, version: rule.version, status: 'error', findings: 0, error: (err as Error).message });
    }
  }
  return { findings, runs, policy: { name: policy.name, version: policy.version } };
}
