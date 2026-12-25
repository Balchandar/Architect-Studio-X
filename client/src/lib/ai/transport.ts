// Browser → server-proxy transport for AI calls. The browser never holds
// provider credentials or chooses upstream URLs; it only names a channel.
//
// Adds: request timeout, caller cancellation, bounded retry with backoff on
// transient statuses (429 quota is NOT retried — it is a policy decision),
// correlation ID propagation, and typed errors.

export const PROMPT_VERSION = 'planner-v2';

export class AITransportError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly correlationId?: string,
  ) {
    super(`${code}${status ? ` (HTTP ${status})` : ''}${correlationId ? ` [ref ${correlationId}]` : ''}`);
    this.name = 'AITransportError';
  }
}

export interface AIResponse {
  /** '' when the model replied only with tool calls. */
  content: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  correlationId?: string;
}

const RETRYABLE = new Set([502, 503, 504]);

function newRequestId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function postAI(
  path: '/api/ai/chat' | '/api/ai/ollama',
  body: Record<string, unknown>,
  opts: { timeoutMs?: number; signal?: AbortSignal; retries?: number; fetchImpl?: typeof fetch } = {},
): Promise<AIResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const retries = Math.min(opts.retries ?? 1, 3);
  const requestId = newRequestId();
  let lastErr: AITransportError | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new AITransportError('cancelled', 0, requestId);
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 90_000);
    const signal = opts.signal ? anySignal([timeout, opts.signal]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      if (opts.signal?.aborted) throw new AITransportError('cancelled', 0, requestId);
      lastErr = new AITransportError(timeout.aborted ? 'timeout' : 'network-error', 0, requestId);
      if (attempt < retries) {
        await backoff(attempt);
        continue;
      }
      throw lastErr;
    }
    let data: {
      content?: unknown;
      tool_calls?: AIResponse['tool_calls'];
      error?: string;
      correlationId?: string;
      usage?: AIResponse['usage'];
    } = {};
    try {
      data = await res.json();
    } catch {
      // non-JSON body (e.g. dev proxy error page)
    }
    const hasCalls = Array.isArray(data.tool_calls) && data.tool_calls.length > 0;
    if (res.ok && (typeof data.content === 'string' || hasCalls)) {
      return {
        content: typeof data.content === 'string' ? data.content : '',
        ...(hasCalls ? { tool_calls: data.tool_calls } : {}),
        usage: data.usage,
        correlationId: data.correlationId ?? requestId,
      };
    }
    lastErr = new AITransportError(
      res.ok ? 'empty-response' : data.error ?? 'request-failed',
      res.status,
      data.correlationId ?? requestId,
    );
    if (RETRYABLE.has(res.status) && attempt < retries) {
      await backoff(attempt);
      continue;
    }
    throw lastErr;
  }
  throw lastErr ?? new AITransportError('request-failed', 0, requestId);
}

function backoff(attempt: number) {
  const ms = Math.min(4000, 500 * 2 ** attempt) + Math.floor(Math.random() * 200);
  return new Promise((r) => setTimeout(r, ms));
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (anyFn) return anyFn(signals);
  const ctrl = new AbortController();
  for (const s of signals) {
    if (s.aborted) ctrl.abort();
    else s.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  return ctrl.signal;
}
