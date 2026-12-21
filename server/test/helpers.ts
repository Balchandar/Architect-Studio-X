import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createApp, type AppDeps } from '../src/app.js';
import { createLogger } from '../src/log.js';

export interface UpstreamCall {
  url: string;
  init: RequestInit;
}

export function silentLogger(lines: string[] = []) {
  return createLogger('debug', { sink: (l) => lines.push(l), secrets: ['sk-test-secret-key-123456'] });
}

export function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    OPENAI_API_KEY: 'sk-test-secret-key-123456',
    ...extra,
  };
}

export async function startApp(
  env: Record<string, string>,
  upstream: (url: string, init: RequestInit) => Promise<Response> | Response,
  deps: Partial<AppDeps> = {},
): Promise<{ url: string; calls: UpstreamCall[]; cfg: AppConfig; logs: string[]; close: () => Promise<void> }> {
  const cfg = loadConfig(env);
  const calls: UpstreamCall[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return upstream(url, init);
  }) as typeof fetch;
  const app = createApp(cfg, { fetch: fakeFetch, logger: silentLogger(logs), ...deps });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    cfg,
    logs,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export const okChat = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: '{"mutations":[]}' } }], usage: { prompt_tokens: 5 } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

export const validChatBody = (extra: Record<string, unknown> = {}) => ({
  channel: 'openai',
  model: 'gpt-4o-mini',
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ],
  ...extra,
});

export function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// ---- OIDC test issuer -------------------------------------------------------

export interface TestIssuer {
  issuer: string;
  jwksUri: string;
  jwks: { keys: Record<string, unknown>[] };
  sign: (claims: Record<string, unknown>, opts?: { kid?: string; key?: KeyObject; alg?: string }) => string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function createTestIssuer(): TestIssuer {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const issuer = 'https://idp.example.test';
  return {
    issuer,
    jwksUri: `${issuer}/jwks`,
    jwks: { keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] },
    sign: (claims, opts = {}) => {
      const header = { alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' };
      const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
      const sig = sign('sha256', Buffer.from(data), opts.key ?? privateKey);
      return `${data}.${b64url(sig)}`;
    },
  };
}
