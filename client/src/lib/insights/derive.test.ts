import { describe, it, expect } from 'vitest';
import { deriveInsights } from './derive';
import { sampleGraph } from '@/lib/graph/__fixtures__/graph';

describe('estimateCost (via deriveInsights)', () => {
  it('totals every line item, not just the top contributors', () => {
    const g = sampleGraph();
    for (let i = 0; i < 6; i++) {
      g.services.push({ ...g.services[1], id: `extra${i}`, name: `Worker ${i}` });
    }
    const { cost } = deriveInsights(g);
    expect(cost.topContributors.length).toBe(5);
    const contributorSum = cost.topContributors.reduce((n, c) => n + c.monthly, 0);
    expect(cost.monthlyTotal).toBeGreaterThan(contributorSum);
  });

  it('does not invent baseline line items for unmodelled costs', () => {
    const { cost } = deriveInsights(sampleGraph());
    // 3 modelled, priced services only (gateway, compute, data).
    expect(cost.lineItemCount).toBe(3);
    expect(cost.topContributors.map((c) => c.name)).not.toContain('Data Transfer');
    expect(cost.basis).toBe('indicative');
  });

  it('estimates zero for an empty graph', () => {
    const g = sampleGraph();
    g.services = [];
    g.connections = [];
    expect(deriveInsights(g).cost.monthlyTotal).toBe(0);
  });

  it('keeps contributors sorted descending by monthly cost', () => {
    const { cost } = deriveInsights(sampleGraph());
    const monthlies = cost.topContributors.map((c) => c.monthly);
    const sortedDesc = [...monthlies].sort((a, b) => b - a);
    expect(monthlies).toEqual(sortedDesc);
  });
});
