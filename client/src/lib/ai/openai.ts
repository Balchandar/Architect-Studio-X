// OpenAI-compatible provider. Talks to ANY OpenAI-compatible /chat/completions
// endpoint via the local server proxy at /api/ai/chat. The server keeps API
// keys/base URLs out of the browser and supports OpenAI, OpenRouter, Azure
// OpenAI, vLLM, LiteLLM, etc.

import type { ArchitectureGraph } from '@/types/graph';
import type { Insight } from '@/types/insights';
import type { AIModel } from '@/types/intent';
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
import { AGENT_PROMPT_VERSION, AgentError, runAgent, type AgentTransport } from '@/lib/agent/loop';
import { buildAgentUserPrompt } from '@/lib/agent/context';

export interface OpenAICompatibleConfig {
  // Channel routes the server-side proxy to a backend configured by the
  // operator. The browser cannot choose upstream URLs.
  channel: 'openai' | 'openrouter' | 'azure' | 'custom';
  model: string;
}

export function createOpenAIProvider(
  id: AIModel,
  cfg: OpenAICompatibleConfig,
): AIProvider {
  const fallback = createMockProvider(id);
  return {
    id,
    label: `${id.toUpperCase()} (${cfg.model})`,

    async validate(graph: ArchitectureGraph): Promise<Insight[]> {
      // Validation is deterministic — never delegated to an LLM.
      return runValidation(graph);
    },

    async suggest(graph: ArchitectureGraph): Promise<AISuggestionResult> {
      return { insights: runValidation(graph) };
    },

    async plan(req: PlannerRequest): Promise<MutationPlan> {
      // 1) Agent mode: the model inspects the workspace through tools and
      //    proposes via propose_mutations. Tool definitions, role gating and
      //    audit are enforced by the server proxy.
      let agentFailure: string | undefined;
      try {
        const transport: AgentTransport = async ({ messages, tools, signal }) => {
          const r = await postAI(
            '/api/ai/chat',
            { channel: cfg.channel, model: cfg.model, messages, tools, temperature: 0.2 },
            { signal },
          );
          return { content: r.content || null, tool_calls: r.tool_calls, usage: r.usage, correlationId: r.correlationId };
        };
        const result = await runAgent({
          transport,
          graph: req.graph,
          intent: req.intent,
          userPrompt: buildAgentUserPrompt(req),
          signal: req.signal,
        });
        const plan = rawPlanToPlan(result.plan, req.graph, 'ai');
        return {
          ...plan,
          provenance: {
            provider: cfg.channel,
            model: cfg.model,
            promptVersion: AGENT_PROMPT_VERSION,
            correlationId: result.correlationIds.at(-1),
            usage: {
              prompt_tokens: result.usage.prompt_tokens,
              completion_tokens: result.usage.completion_tokens,
              total_tokens: result.usage.prompt_tokens + result.usage.completion_tokens,
            },
            mode: 'agent',
            agentSteps: result.steps,
          },
        };
      } catch (err) {
        if (req.signal?.aborted || (err instanceof AgentError && err.code === 'cancelled')) throw err;
        agentFailure = (err as Error).message;
      }

      // 2) Single-shot JSON planner (models/gateways without tool calling).
      try {
        const user = buildUserPrompt(req);
        const res = await postAI(
          '/api/ai/chat',
          {
            channel: cfg.channel,
            model: cfg.model,
            messages: [
              { role: 'system', content: PLANNER_SYSTEM_PROMPT },
              { role: 'user', content: user },
            ],
            response_format: { type: 'json_object' },
            temperature: 0.2,
          },
          { signal: req.signal },
        );
        const raw = parsePlanResponse(res.content);
        const plan = rawPlanToPlan(raw, req.graph, 'ai');
        return {
          ...plan,
          provenance: {
            provider: cfg.channel,
            model: cfg.model,
            promptVersion: PROMPT_VERSION,
            correlationId: res.correlationId,
            usage: res.usage,
            mode: 'single-shot',
          },
          warnings: [
            ...(plan.warnings ?? []),
            `Agent mode unavailable (${agentFailure}); this plan was produced by the single-shot planner without tool use.`,
          ],
        };
      } catch (err) {
        if (req.signal?.aborted) throw err;
        // Explicit, visible fallback: the plan is labelled as coming from the
        // offline Demo Planner, never passed off as the requested model's.
        const plan = await fallback.plan(req);
        return {
          ...plan,
          provenance: {
            provider: 'demo-planner',
            promptVersion: PROMPT_VERSION,
            fallbackFrom: `${cfg.channel}:${cfg.model}`,
            fallbackReason: (err as Error).message,
          },
          warnings: [
            ...(plan.warnings ?? []),
            `${cfg.channel} provider unavailable (${(err as Error).message}); this plan was produced by the offline Demo Planner.`,
          ],
        };
      }
    },

    async summarize(graph: ArchitectureGraph): Promise<string> {
      return fallback.summarize?.(graph) ?? '';
    },
  };
}
