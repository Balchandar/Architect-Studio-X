// Measure-first performance harness (run: npm run bench -w client).
// Budgets live in docs/TARGET_ARCHITECTURE.md §8; numbers recorded in
// docs/IMPLEMENTATION_STATUS.md.
import { bench, describe } from 'vitest';
import { syntheticGraph } from './generate';
import { runValidation } from '@/lib/validation/engine';
import { semanticHash, canonicalJSON } from '@/lib/graph/integrity';
import { commitMutations, createMutation } from '@/lib/graph/mutations';
import { buildDocument, parseWorkspace, serializeWorkspace } from '@/lib/workspace/codec';
import { BLANK_INTENT } from '@/lib/workspace/format';
import { deriveInsights } from '@/lib/insights/derive';

for (const n of [100, 500, 1000, 5000]) {
  const graph = syntheticGraph(n);
  const doc = buildDocument(
    { graph, versions: [], events: [], adrDrafts: [], intent: BLANK_INTENT, plannerPrompt: '', audit: [] },
    { projectId: 'prj_bench', createdAt: '2026-01-01T00:00:00.000Z', savedAt: '2026-01-01T00:00:00.000Z' },
  );
  const text = serializeWorkspace(doc);
  const mutation = createMutation('update_service', { id: 'svc_1', patch: { name: 'renamed' } }, { createdAt: '2026-01-01T00:00:00.000Z' });

  describe(`${n} services / ${graph.connections.length} connections`, () => {
    bench('validate (all rules)', () => {
      runValidation(graph);
    });
    bench('deriveInsights (validation + cost + suggestions)', () => {
      deriveInsights(graph);
    });
    bench('semanticHash', () => {
      semanticHash(graph);
    });
    bench('commit 1 mutation (validate + apply + 2 hashes)', () => {
      commitMutations(graph, [mutation]);
    });
    bench('serialize workspace (canonical hash + JSON)', () => {
      serializeWorkspace(buildDocument(doc.content, { projectId: 'prj_bench', createdAt: doc.createdAt, savedAt: doc.savedAt }));
    });
    bench('parse + verify workspace', () => {
      parseWorkspace(text);
    });
    bench('canonicalJSON only', () => {
      canonicalJSON(graph);
    });
  });
}
