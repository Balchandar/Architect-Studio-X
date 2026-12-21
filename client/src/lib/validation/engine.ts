import type { ArchitectureGraph } from '@/types/graph';
import type { Insight } from '@/types/insights';
import { BUILT_IN_RULES } from './rules';
import { DEFAULT_POLICY, RuleRegistry, runRules, type ValidationPolicy, type ValidationReport } from './registry';

export const defaultRegistry = new RuleRegistry();
for (const r of BUILT_IN_RULES) defaultRegistry.register(r);

let activePolicy: ValidationPolicy = DEFAULT_POLICY;

/** Install an organization policy (already validated with parsePolicy). */
export function setValidationPolicy(policy: ValidationPolicy) {
  activePolicy = policy;
}
export function getValidationPolicy(): ValidationPolicy {
  return activePolicy;
}

export function validate(graph: ArchitectureGraph, policy: ValidationPolicy = activePolicy): ValidationReport {
  return runRules(graph, defaultRegistry, policy);
}

/** Findings only — the shape used by insights, plan preview and ADR drafts. */
export function runValidation(graph: ArchitectureGraph): Insight[] {
  const report = validate(graph);
  for (const r of report.runs) {
    if (r.status === 'error') console.error(`validation rule ${r.ruleId}@${r.version} failed: ${r.error}`);
  }
  return report.findings;
}

export function summarizeBySeverity(insights: Insight[]) {
  const counts = { critical: 0, warning: 0, suggestion: 0, info: 0, ok: 0 };
  for (const i of insights) counts[i.severity]++;
  return counts;
}
