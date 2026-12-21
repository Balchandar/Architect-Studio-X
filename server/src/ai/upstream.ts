// Upstream HTTP call with timeout, no redirects, and a response size cap.
// Errors are classified into a small set of codes; upstream bodies are
// never returned to the caller (they are logged, redacted, server-side).

export type UpstreamErrorCode =
  | 'upstream-timeout'
  | 'upstream-unreachable'
  | 'upstream-error'
  | 'upstream-rate-limited'
  | 'upstream-auth'
  | 'upstream-bad-response'
  | 'upstream-too-large';

export class UpstreamError extends Error {
  constructor(
    public readonly code: UpstreamErrorCode,
    public readonly httpStatus: number,
    public readonly upstreamStatus?: number,
    public readonly detail?: string,
  ) {
    super(code);
    this.name = 'UpstreamError';
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamError('upstream-too-large', 502);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function postJSON(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: { timeoutMs: number; maxResponseBytes: number; signal?: AbortSignal },
): Promise<unknown> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error', // a redirect could otherwise bounce us to an internal host
      signal,
    });
  } catch (err) {
    if (timeout.aborted) throw new UpstreamError('upstream-timeout', 504);
    throw new UpstreamError('upstream-unreachable', 502, undefined, (err as Error).message);
  }
  let text: string;
  try {
    text = await readCapped(res, opts.maxResponseBytes);
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    if (timeout.aborted) throw new UpstreamError('upstream-timeout', 504);
    throw new UpstreamError('upstream-unreachable', 502, undefined, (err as Error).message);
  }
  if (!res.ok) {
    const detail = text.slice(0, 2000);
    if (res.status === 429) throw new UpstreamError('upstream-rate-limited', 503, res.status, detail);
    if (res.status === 401 || res.status === 403) throw new UpstreamError('upstream-auth', 502, res.status, detail);
    throw new UpstreamError('upstream-error', 502, res.status, detail);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError('upstream-bad-response', 502, res.status);
  }
}
