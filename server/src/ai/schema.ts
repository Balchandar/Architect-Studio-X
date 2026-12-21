// Strict request validation for the AI endpoints. Hand-written (no schema
// library) because the surface is two small payloads. Unknown keys are
// rejected — in particular the legacy `baseURL` override, which was the
// credential-exfiltration / SSRF vector.

import { CHANNELS, type AppConfig, type Channel } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  channel: Channel;
  model: string;
  messages: ChatMessage[];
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

function parseMessages(v: unknown, cfg: AppConfig, errors: string[]): ChatMessage[] {
  if (!Array.isArray(v) || v.length === 0) {
    errors.push('messages must be a non-empty array');
    return [];
  }
  if (v.length > cfg.maxMessages) errors.push(`messages: at most ${cfg.maxMessages} allowed`);
  let total = 0;
  const out: ChatMessage[] = [];
  v.forEach((m, i) => {
    if (!isObj(m)) return void errors.push(`messages[${i}] must be an object`);
    rejectUnknown(m, ['role', 'content'], `messages[${i}]`, errors);
    if (typeof m.role !== 'string' || !ROLES.has(m.role)) errors.push(`messages[${i}].role invalid`);
    if (typeof m.content !== 'string') errors.push(`messages[${i}].content must be a string`);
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
  rejectUnknown(body, ['channel', 'model', 'messages', 'response_format', 'temperature', 'max_tokens'], 'body', errors);
  const channel = (body.channel ?? 'openai') as Channel;
  if (!CHANNELS.includes(channel)) errors.push('channel invalid');
  const provider = cfg.providers[channel];
  const model = parseModel(body.model, provider?.allowedModels ?? null, errors);
  const messages = parseMessages(body.messages, cfg, errors);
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
  return { ok: true, value: { channel, model, messages, response_format, temperature, max_tokens } };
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
