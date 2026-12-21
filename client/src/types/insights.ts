export type Severity = 'critical' | 'warning' | 'suggestion' | 'info' | 'ok';
export type Confidence = 'low' | 'medium' | 'high';

export interface Insight {
  id: string;
  category:
    | 'tradeoff'
    | 'security'
    | 'reliability'
    | 'cost'
    | 'suggestion'
    | 'adr'
    | 'validation';
  title: string;
  detail?: string;
  severity: Severity;
  confidence?: Confidence;
  affectedNodeIds?: string[];
  source: 'validation' | 'ai' | 'static';
  // Validation-framework metadata (present on rule findings).
  ruleId?: string;
  ruleVersion?: number;
  ruleCategory?: string;
  /** fact | assumption | policy | runtime — see lib/validation/contract.ts */
  findingKind?: 'fact' | 'assumption' | 'policy' | 'runtime';
  evidence?: string[];
  remediation?: string;
}

export interface CostBreakdownItem {
  name: string;
  monthly: number;
}

export interface CostEstimate {
  monthlyTotal: number;
  currency: 'USD';
  topContributors: CostBreakdownItem[];
  /** 'indicative' = coarse per-type list prices for modelled services only. */
  basis?: 'indicative';
  lineItemCount?: number;
  /** Cost classes deliberately not estimated. */
  excludes?: string[];
}

export interface InsightsBundle {
  tradeoffs: Insight[];
  security: Insight[];
  reliability: Insight[];
  suggestions: Insight[];
  validation: Insight[];
  adr: Insight[];
  cost: CostEstimate;
}
