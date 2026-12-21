// Ollama provider. Talks to a local Ollama instance through the server proxy
// at /api/ai/ollama (which forwards to OLLAMA_BASE_URL or http://localhost:11434).

import type { ArchitectureGraph } from '@/types/graph';
import type { Insight } from '@/types/insights';
import type { MutationPlan } from '@/types/mutations';
import type { AIProvider, AISuggestionResult, PlannerRequest } from './provider';
import { createMockProvider } from './mock';
import {
  PLANNER_SYSTEM_PROMPT,
  buildUserPrompt,
  parsePlanResponse,
  rawPlanToPlan,
} from './planner';
import { PROMPT_VERSION, postAI } from './transport';
import { runValidation } from '@/lib/validation/engine';

export interface OllamaConfig {
  model: string; // e.g. qwen2.5, llama3.1 — upstream URL is server config only
}

export function createOllamaProvider(model = 'llama3.1'): AIProvider {
  const cfg: OllamaConfig = { model };
  const fallback = createMockProvider('ollama');
  return {
    id: 'ollama',
    label: `Ollama (${model})`,

    async validate(graph: ArchitectureGraph): Promise<Insight[]> {
      return runValidation(graph);
    },
    async suggest(graph: ArchitectureGraph): Promise<AISuggestionResult> {
      return { insights: runValidation(graph) };
    },
    async plan(req: PlannerRequest): Promise<MutationPlan> {
      try {
        const user = buildUserPrompt(req);
        const res = await postAI(
          '/api/ai/ollama',
          {
            model: cfg.model,
            messages: [
              { role: 'system', content: PLANNER_SYSTEM_PROMPT },
              { role: 'user', content: user },
            ],
            format: 'json',
            options: { temperature: 0.2 },
          },
          { signal: req.signal, timeoutMs: 120_000 },
        );
        const raw = parsePlanResponse(res.content);
        const plan = rawPlanToPlan(raw, req.graph, 'ai');
        return {
          ...plan,
          provenance: {
            provider: 'ollama',
            model: cfg.model,
            promptVersion: PROMPT_VERSION,
            correlationId: res.correlationId,
            usage: res.usage,
          },
        };
      } catch (err) {
        if (req.signal?.aborted) throw err;
        const plan = await fallback.plan(req);
        return {
          ...plan,
          provenance: {
            provider: 'demo-planner',
            promptVersion: PROMPT_VERSION,
            fallbackFrom: `ollama:${cfg.model}`,
            fallbackReason: (err as Error).message,
          },
          warnings: [
            ...(plan.warnings ?? []),
            `Ollama unavailable (${(err as Error).message}); this plan was produced by the offline Demo Planner.`,
          ],
        };
      }
    },
    async summarize(graph: ArchitectureGraph): Promise<string> {
      return fallback.summarize?.(graph) ?? '';
    },
  };
}
