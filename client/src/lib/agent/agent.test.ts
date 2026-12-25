import { describe, expect, it } from 'vitest';
import { AGENT_TOOLS as SERVER_TOOLS } from '../../../../server/src/ai/agentTools';
import { sampleGraph } from '@/lib/graph/__fixtures__/graph';
import { rawPlanToPlan } from '@/lib/ai/planner';
import { applyPlan } from '@/lib/graph/mutations';
import type { IntentState } from '@/types/intent';
import { AGENT_TOOLS, ALL_TOOL_NAMES, MAX_TOOL_RESULT_CHARS, TOOL_ARG_SPECS, serialiseResult } from './tools';
import { AgentError, runAgent, type AgentMessage, type AgentTransport, type TransportReply } from './loop';
import { buildAgentUserPrompt, INLINE_GRAPH_MAX_SERVICES } from './context';

const intent = {
  businessGoal: '',
  constraints: [],
  compliance: [],
  preferredStack: [],
  avoid: [],
  budget: '',
  scaleUsers: '',
  scalePeakRps: '',
} as unknown as IntentState;
const ctx = () => ({ graph: sampleGraph(), intent });

let seq = 0;
const call = (name: string, args: unknown = {}) => ({
  id: `c${++seq}`,
  type: 'function' as const,
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

/** A scripted "model": returns the queued replies in order and records requests. */
function scripted(replies: TransportReply[]) {
  const seen: AgentMessage[][] = [];
  const transport: AgentTransport = async ({ messages }) => {
    seen.push(structuredClone(messages));
    const r = replies.shift();
    if (!r) throw new Error('script exhausted');
    return r;
  };
  return { transport, seen };
}

const proposal = {
  summary: 'Add a cache in front of orders',
  mutations: [
    { action: 'add_service', payload: { service: { id: 'cache', name: 'Cache', type: 'cache' } } },
    {
      action: 'add_connection',
      payload: { connection: { source: 'svc', target: 'cache', protocol: 'tcp', direction: 'unidirectional', encryption: 'tls' } },
    },
  ],
};

describe('client/server tool contract', () => {
  it('exposes exactly the server catalogue, with matching kinds', () => {
    expect([...ALL_TOOL_NAMES].sort()).toEqual(SERVER_TOOLS.map((t) => t.name).sort());
    for (const s of SERVER_TOOLS) expect(AGENT_TOOLS[s.name].kind).toBe(s.kind);
  });

  it('client validators mirror the server JSON Schemas (fields, required, enums)', () => {
    for (const s of SERVER_TOOLS) {
      const schema = s.parameters as { properties: Record<string, { type: string; enum?: string[] }>; required: string[] };
      const spec = TOOL_ARG_SPECS[s.name];
      expect(Object.keys(spec).sort(), s.name).toEqual(Object.keys(schema.properties).sort());
      for (const [k, f] of Object.entries(spec)) {
        expect(f.type, `${s.name}.${k}`).toBe(schema.properties[k].type);
        expect(Boolean(f.required), `${s.name}.${k} required`).toBe(schema.required.includes(k));
        expect(f.enum, `${s.name}.${k} enum`).toEqual(schema.properties[k].enum);
      }
    }
  });
});

describe('read tools', () => {
  it('get_service returns the service with its connections', () => {
    const r = AGENT_TOOLS.get_service.run(ctx(), { id: 'api' }) as { service: { id: string }; outbound: unknown[] };
    expect(r.service.id).toBe('api');
    expect(r.outbound.length).toBeGreaterThan(0);
  });

  it('rejects unknown ids with a corrective message and bad arguments by schema', () => {
    expect(() => AGENT_TOOLS.blast_radius.run(ctx(), { id: 'nope' })).toThrow(/find_services/);
    expect(AGENT_TOOLS.dependencies.validate({ id: 'api', direction: 'sideways' }).ok).toBe(false);
    expect(AGENT_TOOLS.get_service.validate({}).ok).toBe(false);
    expect(AGENT_TOOLS.find_spofs.validate({ extra: 1 }).ok).toBe(false);
  });

  it('find_services filters and pages', () => {
    const r = AGENT_TOOLS.find_services.run(ctx(), { query: 'gateway' }) as { total: number; services: { id: string }[] };
    expect(r.services.map((s) => s.id)).toContain('api');
  });

  it('run_validation returns deterministic findings', () => {
    const a = JSON.stringify(AGENT_TOOLS.run_validation.run(ctx(), {}));
    expect(a).toBe(JSON.stringify(AGENT_TOOLS.run_validation.run(ctx(), {})));
  });

  it('caps oversized results', () => {
    const out = serialiseResult({ blob: 'x'.repeat(MAX_TOOL_RESULT_CHARS * 2) });
    expect(out.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(JSON.parse(out).truncated).toBe(true);
  });
});

describe('agent loop', () => {
  it('inspects, proposes, and the plan applies cleanly through the sanitiser and executor', async () => {
    const graph = sampleGraph();
    const { transport, seen } = scripted([
      { content: null, tool_calls: [call('get_service', { id: 'svc' }), call('find_spofs')] },
      { content: null, tool_calls: [call('propose_mutations', proposal)] },
    ]);
    const r = await runAgent({ transport, graph, intent, userPrompt: 'add a cache' });
    expect(r.steps.map((s) => [s.tool, s.ok])).toEqual([
      ['get_service', true],
      ['find_spofs', true],
      ['propose_mutations', true],
    ]);
    expect(r.modelCalls).toBe(2);
    // Second request carries the assistant tool calls and one tool result per call.
    const second = seen[1];
    expect(second.filter((m) => m.role === 'tool')).toHaveLength(2);

    const plan = rawPlanToPlan(r.plan, graph, 'ai');
    const { graph: next, result } = applyPlan(graph, plan);
    expect(result.ok).toBe(true);
    expect(next.services.some((s) => s.name === 'Cache')).toBe(true);
    // The loop itself never mutated the input graph.
    expect(graph.services.some((s) => s.name === 'Cache')).toBe(false);
  });

  it('returns tool errors to the model instead of failing, so it can correct itself', async () => {
    const { transport, seen } = scripted([
      { content: null, tool_calls: [call('blast_radius', { id: 'missing' }), call('get_service', '{not json')] },
      { content: null, tool_calls: [call('propose_mutations', proposal)] },
    ]);
    const r = await runAgent({ transport, graph: sampleGraph(), intent, userPrompt: 'x' });
    expect(r.steps.slice(0, 2).every((s) => !s.ok)).toBe(true);
    const toolMsgs = seen[1].filter((m) => m.role === 'tool') as { content: string }[];
    expect(toolMsgs[0].content).toContain('no service with id');
    expect(toolMsgs[1].content).toContain('not valid JSON');
  });

  it('refuses tools that were not offered for this run', async () => {
    const { transport } = scripted([
      { content: null, tool_calls: [call('propose_mutations', proposal)] },
      { content: '{"summary":"s","mutations":[]}' },
    ]);
    const r = await runAgent({ transport, graph: sampleGraph(), intent, userPrompt: 'x', tools: ['find_spofs'] });
    expect(r.steps[0]).toMatchObject({ tool: 'propose_mutations', ok: false });
    expect(r.plan.mutations).toEqual([]);
  });

  it('stops at the step limit', async () => {
    const replies = Array.from({ length: 5 }, () => ({ content: null, tool_calls: [call('find_spofs')] }));
    const { transport } = scripted(replies);
    await expect(runAgent({ transport, graph: sampleGraph(), intent, userPrompt: 'x', maxSteps: 3 })).rejects.toMatchObject({
      code: 'step-limit',
    });
  });

  it('accepts a JSON plan in text, nudges once on prose, then gives up', async () => {
    const ok = scripted([{ content: '{"summary":"s","mutations":[]}' }]);
    expect((await runAgent({ transport: ok.transport, graph: sampleGraph(), intent, userPrompt: 'x' })).plan.summary).toBe('s');

    const prose = scripted([{ content: 'Sure! I would add a cache.' }, { content: 'Still prose.' }]);
    const err = await runAgent({ transport: prose.transport, graph: sampleGraph(), intent, userPrompt: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect(err.code).toBe('no-plan');
    expect(prose.seen[1].at(-1)).toMatchObject({ role: 'user' });
  });

  it('honours cancellation', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { transport } = scripted([{ content: null, tool_calls: [call('find_spofs')] }]);
    await expect(
      runAgent({ transport, graph: sampleGraph(), intent, userPrompt: 'x', signal: ctrl.signal }),
    ).rejects.toMatchObject({ code: 'cancelled' });
  });
});

describe('initial context', () => {
  it('inlines small graphs and sends only an overview for large ones', () => {
    const small = buildAgentUserPrompt({ graph: sampleGraph(), intent, prompt: 'p' });
    expect(small).toContain('existingServices');
    const big = sampleGraph();
    const base = big.services[0];
    big.services = Array.from({ length: INLINE_GRAPH_MAX_SERVICES + 1 }, (_, i) => ({ ...base, id: `s${i}`, name: `S${i}` }));
    const prompt = buildAgentUserPrompt({ graph: big, intent, prompt: 'p' });
    expect(prompt).not.toContain('existingServices');
    expect(prompt).toContain('"services": 61');
  });
});
