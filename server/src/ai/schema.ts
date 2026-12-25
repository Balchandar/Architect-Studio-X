// Strict request validation for the AI endpoints. Hand-written (no schema
// library) because the surface is two small payloads. Unknown keys are
// rejected — in particular the legacy `baseURL` override, which was the
// credential-exfiltration / SSRF vector.

import { CHANNELS, type AppConfig, type Channel } from '../config.js';
import { AGENT_TOOL_NAMES } from './agentTools.js';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** null only on an assistant message that carries tool_calls. */
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** Bounds for agent (tool-calling) requests. */
export const MAX_TOOLS_PER_REQUEST = 12;
export const MAX_TOOL_CALLS_PER_MESSAGE = 8;
const TOOL_CALL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ChatRequest {
  channel: Channel;
  model: string;
  messages: ChatMessage[];
  /** Tool NAMES from the server catalogue; the server expands definitions. */
  tools?: string[];
  tool_choice?: 'auto' | 'required';
  response_format?: { type: 'json_object' | 'text' };
  temperature?: number;
  max_tokens?: number;
}

export interface OllamaRequest {
  model: string;
  messages: ChatMessage[];
  format?: 'json';
  options?: { temperature?: number };
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ROLES = new Set(['system', 'user', 'assistant']);

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function rejectUnknown(obj: Record<string, unknown>, allowed: string[], where: string, errors: string[]) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`${where}: unknown field "${k}"`);
}

function parseToolCalls(v: unknown, where: string, seen: Set<string>, errors: string[]): { calls: ToolCall[]; size: number } {
  const calls: ToolCall[] = [];
  let size = 0;
  if (!Array.isArray(v) || v.length === 0) {
    errors.push(`${where}.tool_calls must be a non-empty array`);
    return { calls, size };
  }
  if (v.length > MAX_TOOL_CALLS_PER_MESSAGE) errors.push(`${where}.tool_calls: at most ${MAX_TOOL_CALLS_PER_MESSAGE} allowed`);
  v.forEach((c, j) => {
    const w = `${where}.tool_calls[${j}]`;
    if (!isObj(c) || !isObj(c.function)) return void errors.push(`${w} must be {id,type,function}`);
    rejectUnknown(c, ['id', 'type', 'function'], w, errors);
    rejectUnknown(c.function, ['name', 'arguments'], `${w}.function`, errors);
    const { name, arguments: args } = c.function;
    if (typeof c.id !== 'string' || !TOOL_CALL_ID_RE.test(c.id)) errors.push(`${w}.id invalid`);
    if (c.type !== 'function') errors.push(`${w}.type must be "function"`);
    if (typeof name !== 'string' || !AGENT_TOOL_NAMES.has(name)) errors.push(`${w}.function.name is not an allowed tool`);
    if (typeof args !== 'string') errors.push(`${w}.function.arguments must be a string`);
    else size += args.length;
    if (typeof c.id === 'string') seen.add(c.id);
    calls.push({ id: String(c.id), type: 'function', function: { name: String(name), arguments: String(args) } });
  });
  return { calls, size };
}

function parseMessages(v: unknown, cfg: AppConfig, errors: string[], allowTools = false): ChatMessage[] {
  if (!Array.isArray(v) || v.length === 0) {
    errors.push('messages must be a non-empty array');
    return [];
  }
  if (v.length > cfg.maxMessages) errors.push(`messages: at most ${cfg.maxMessages} allowed`);
  let total = 0;
  const out: ChatMessage[] = [];
  // Tool results must answer a tool call issued earlier in the transcript.
  const callIds = new Set<string>();
  v.forEach((m, i) => {
    const w = `messages[${i}]`;
    if (!isObj(m)) return void errors.push(`${w} must be an object`);
    if (allowTools && m.role === 'tool') {
      rejectUnknown(m, ['role', 'content', 'tool_call_id'], w, errors);
      if (typeof m.tool_call_id !== 'string' || !callIds.has(m.tool_call_id)) {
        errors.push(`${w}.tool_call_id does not match an earlier tool call`);
      }
      if (typeof m.content !== 'string') errors.push(`${w}.content must be a string`);
      else total += m.content.length;
      out.push({ role: 'tool', content: String(m.content), tool_call_id: String(m.tool_call_id) });
      return;
    }
    if (allowTools && m.role === 'assistant' && m.tool_calls !== undefined) {
      rejectUnknown(m, ['role', 'content', 'tool_calls'], w, errors);
      if (m.content !== null && typeof m.content !== 'string') errors.push(`${w}.content must be a string or null`);
      else if (typeof m.content === 'string') total += m.content.length;
      const { calls, size } = parseToolCalls(m.tool_calls, w, callIds, errors);
      total += size;
      out.push({ role: 'assistant', content: (m.content as string | null) ?? null, tool_calls: calls });
      return;
    }
    rejectUnknown(m, ['role', 'content'], w, errors);
    if (typeof m.role !== 'string' || !ROLES.has(m.role)) errors.push(`${w}.role invalid`);
    if (typeof m.content !== 'string') errors.push(`${w}.content must be a string`);
    else total += m.content.length;
    out.push({ role: m.role as ChatMessage['role'], content: String(m.content) });
  });
  if (total > cfg.maxPromptChars) errors.push(`messages: total content exceeds ${cfg.maxPromptChars} characters`);
  return out;
}

function parseModel(v: unknown, allowed: string[] | null, errors: string[]): string {
  if (typeof v !== 'string' || !MODEL_RE.test(v)) {
    errors.push('model must be a valid model identifier');
    return '';
  }
  if (allowed && !allowed.includes(v)) errors.push('model is not permitted on this channel');
  return v;
}

function parseTemperature(v: unknown, errors: string[]): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2) {
    errors.push('temperature must be a number in [0, 2]');
    return undefined;
  }
  return v;
}

export function parseChatRequest(body: unknown, cfg: AppConfig): Parsed<ChatRequest> {
  const errors: string[] = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  rejectUnknown(
    body,
    ['channel', 'model', 'messages', 'tools', 'tool_choice', 'response_format', 'temperature', 'max_tokens'],
    'body',
    errors,
  );
  const channel = (body.channel ?? 'openai') as Channel;
  if (!CHANNELS.includes(channel)) errors.push('channel invalid');
  const provider = cfg.providers[channel];
  const model = parseModel(body.model, provider?.allowedModels ?? null, errors);
  const messages = parseMessages(body.messages, cfg, errors, true);
  let tools: string[] | undefined;
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0 || body.tools.length > MAX_TOOLS_PER_REQUEST) {
      errors.push(`tools must be an array of 1..${MAX_TOOLS_PER_REQUEST} tool names`);
    } else {
      tools = [];
      for (const t of body.tools) {
        if (typeof t !== 'string' || !AGENT_TOOL_NAMES.has(t)) errors.push(`tools: "${String(t).slice(0, 40)}" is not an allowed tool`);
        else if (!tools.includes(t)) tools.push(t);
      }
    }
  }
  let tool_choice: ChatRequest['tool_choice'];
  if (body.tool_choice !== undefined) {
    if (body.tool_choice !== 'auto' && body.tool_choice !== 'required') errors.push('tool_choice must be "auto" or "required"');
    else if (!tools) errors.push('tool_choice requires tools');
    else tool_choice = body.tool_choice;
  }
  if (!tools && messages.some((m) => m.role === 'tool' || m.tool_calls)) {
    errors.push('tool messages require tools');
  }
  let response_format: ChatRequest['response_format'];
  if (body.response_format !== undefined) {
    const rf = body.response_format;
    if (!isObj(rf) || (rf.type !== 'json_object' && rf.type !== 'text') || Object.keys(rf).length !== 1) {
      errors.push('response_format must be {"type":"json_object"|"text"}');
    } else response_format = { type: rf.type };
  }
  const temperature = parseTemperature(body.temperature, errors);
  let max_tokens: number | undefined;
  if (body.max_tokens !== undefined) {
    if (!Number.isInteger(body.max_tokens) || (body.max_tokens as number) < 1) errors.push('max_tokens must be a positive integer');
    else max_tokens = body.max_tokens as number;
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { channel, model, messages, tools, tool_choice, response_format, temperature, max_tokens } };
}

export function parseOllamaRequest(body: unknown, cfg: AppConfig): Parsed<OllamaRequest> {
  const errors: string[] = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  rejectUnknown(body, ['model', 'messages', 'format', 'options'], 'body', errors);
  const model = parseModel(body.model, cfg.ollama?.allowedModels ?? null, errors);
  const messages = parseMessages(body.messages, cfg, errors);
  let format: 'json' | undefined;
  if (body.format !== undefined) {
    if (body.format !== 'json') errors.push('format must be "json"');
    else format = 'json';
  }
  let options: OllamaRequest['options'];
  if (body.options !== undefined) {
    if (!isObj(body.options)) errors.push('options must be an object');
    else {
      rejectUnknown(body.options, ['temperature'], 'options', errors);
      options = { temperature: parseTemperature(body.options.temperature, errors) };
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { model, messages, format, options } };
}
