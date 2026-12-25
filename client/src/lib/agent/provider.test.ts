import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenAIProvider } from '@/lib/ai/openai';
import { sampleGraph } from '@/lib/graph/__fixtures__/graph';
import type { IntentState } from '@/types/intent';

const intent = { businessGoal: '', constraints: [], compliance: [], preferredStack: [], avoid: [], budget: '' } as unknown as IntentState;
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const proposal = { summary: 'Add cache', mutations: [{ action: 'add_service', payload: { service: { id: 'cache', name: 'Cache', type: 'cache' } } }] };

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Stubs fetch with the server proxy's response shapes; records request bodies. */
function stubServer(replies: Response[]) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return replies.shift() ?? new Response('{}', { status: 500 });
  });
  return bodies;
}

describe('OpenAI-compatible provider, agent mode', () => {
  it('runs the agent through the proxy and records steps in provenance', async () => {
    const bodies = stubServer([
      ok({ content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'find_spofs', arguments: '{}' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
      ok({ content: null, tool_calls: [{ id: 'b', type: 'function', function: { name: 'propose_mutations', arguments: JSON.stringify(proposal) } }], usage: { prompt_tokens: 20, completion_tokens: 5 } }),
    ]);
    const plan = await createOpenAIProvider('gpt', { channel: 'openai', model: 'm' }).plan({ graph: sampleGraph(), intent, prompt: 'cache' });
    // The browser sends tool NAMES only, never definitions.
    expect(bodies[0].tools).toContain('find_spofs');
    expect(JSON.stringify(bodies[0].tools)).not.toContain('description');
    expect(plan.provenance?.mode).toBe('agent');
    expect(plan.provenance?.agentSteps?.map((s) => s.tool)).toEqual(['find_spofs', 'propose_mutations']);
    expect(plan.provenance?.usage?.total_tokens).toBe(37);
    expect(plan.mutations).toHaveLength(1);
  });

  it('falls back to the single-shot planner with a visible warning when tool calling is refused', async () => {
    const bodies = stubServer([
      new Response(JSON.stringify({ error: 'invalid-request' }), { status: 400 }),
      ok({ content: JSON.stringify(proposal) }),
    ]);
    const plan = await createOpenAIProvider('gpt', { channel: 'openai', model: 'm' }).plan({ graph: sampleGraph(), intent, prompt: 'cache' });
    expect(bodies[1].tools).toBeUndefined();
    expect(plan.provenance?.mode).toBe('single-shot');
    expect(plan.warnings?.some((w) => w.includes('Agent mode unavailable'))).toBe(true);
  });
});
