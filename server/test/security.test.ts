import { afterEach, describe, expect, it } from 'vitest';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { ConfigError, loadConfig } from '../src/config.js';
import { redact } from '../src/log.js';
import { baseEnv, createTestIssuer, okChat, post, startApp, validChatBody } from './helpers.js';

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((c) => c()));
  closers = [];
});
async function app(...args: Parameters<typeof startApp>) {
  const a = await startApp(...args);
  closers.push(a.close);
  return a;
}

describe('SSRF and provider URL controls', () => {
  it('rejects a request-supplied baseURL and makes no upstream call', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody({ baseURL: 'https://attacker.example' }));
    expect(res.status).toBe(400);
    expect((await res.json()).details.join(' ')).toMatch(/unknown field "baseURL"/);
    expect(a.calls).toHaveLength(0);
  });

  it('rejects a request-supplied Ollama baseURL pointing at cloud metadata', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/ollama`, {
      baseURL: 'http://169.254.169.254/latest/meta-data',
      model: 'llama3.1',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(res.status).toBe(400);
    expect(a.calls).toHaveLength(0);
  });

  it('sends the API key only to the configured host', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(200);
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(a.calls[0].init.redirect).toBe('error');
  });

  it('refuses to boot with a provider URL outside the host allowlist', () => {
    expect(() => loadConfig(baseEnv({ OPENAI_BASE_URL: 'https://evil.example/v1' }))).toThrow(ConfigError);
  });

  it('refuses metadata / link-local upstreams even if allowlisted', () => {
    expect(() =>
      loadConfig(
        baseEnv({ OLLAMA_BASE_URL: 'http://169.254.169.254', PROVIDER_ALLOWED_HOSTS: '169.254.169.254' }),
      ),
    ).toThrow(/forbidden/);
  });

  it('refuses plain http for hosted providers and embedded credentials', () => {
    expect(() => loadConfig(baseEnv({ OPENAI_BASE_URL: 'http://api.openai.com/v1' }))).toThrow(/https/);
    expect(() =>
      loadConfig(baseEnv({ OPENAI_BASE_URL: 'https://user:pw@api.openai.com/v1' })),
    ).toThrow(/credentials/);
  });

  it('supports wildcard host entries for Azure deployments', () => {
    const cfg = loadConfig(
      baseEnv({
        AZURE_OPENAI_KEY: 'az-key-123456',
        AZURE_OPENAI_BASE_URL: 'https://contoso.openai.azure.com/openai/deployments/x',
        PROVIDER_ALLOWED_HOSTS: 'api.openai.com,*.openai.azure.com',
      }),
    );
    expect(cfg.providers.azure?.baseURL).toBe('https://contoso.openai.azure.com/openai/deployments/x');
  });
});

describe('request validation', () => {
  it.each([
    ['non-object body', '[]'],
    ['missing messages', { channel: 'openai', model: 'gpt-4o-mini' }],
    ['bad role', validChatBody({ messages: [{ role: 'tool', content: 'x' }] })],
    ['bad model id', validChatBody({ model: 'gpt 4; rm -rf' })],
    ['bad temperature', validChatBody({ temperature: 9 })],
    ['bad response_format', validChatBody({ response_format: { type: 'json_schema', schema: {} } })],
    ['unknown channel', validChatBody({ channel: 'anthropic-direct' })],
  ])('rejects %s with 400', async (_name, body) => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, body);
    expect(res.status).toBe(400);
    expect(a.calls).toHaveLength(0);
  });

  it('rejects malformed JSON without echoing the parser message', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, '{"model":');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid-json' });
  });

  it('rejects oversized payloads with 413', async () => {
    const a = await app(baseEnv({ BODY_LIMIT_BYTES: '2048' }), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] }));
    expect(res.status).toBe(413);
    expect(a.calls).toHaveLength(0);
  });

  it('enforces message-count and prompt-size limits', async () => {
    const a = await app(baseEnv({ AI_MAX_MESSAGES: '2', AI_MAX_PROMPT_CHARS: '100' }), okChat);
    const many = await post(
      `${a.url}/api/ai/chat`,
      validChatBody({ messages: [1, 2, 3].map(() => ({ role: 'user', content: 'x' })) }),
    );
    expect(many.status).toBe(400);
    const big = await post(`${a.url}/api/ai/chat`, validChatBody({ messages: [{ role: 'user', content: 'x'.repeat(200) }] }));
    expect(big.status).toBe(400);
  });

  it('caps max_tokens server-side', async () => {
    const a = await app(baseEnv({ AI_MAX_TOKENS: '500' }), okChat);
    await post(`${a.url}/api/ai/chat`, validChatBody({ max_tokens: 100000 }));
    expect(JSON.parse(String(a.calls[0].init.body)).max_tokens).toBe(500);
  });

  it('enforces the per-channel model allowlist', async () => {
    const a = await app(baseEnv({ AI_ALLOWED_MODELS_OPENAI: 'gpt-4o-mini' }), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody({ model: 'gpt-4o' }));
    expect(res.status).toBe(400);
  });

  it('returns 501 for an unconfigured channel', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody({ channel: 'azure' }));
    expect(res.status).toBe(501);
  });
});

describe('CORS', () => {
  it('rejects disallowed origins without CORS headers', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), { Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(a.calls).toHaveLength(0);
  });

  it('allows the configured dev origin, including preflight', async () => {
    const a = await app(baseEnv(), okChat);
    const pre = await fetch(`${a.url}/api/ai/chat`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), { Origin: 'http://localhost:5173' });
    expect(res.status).toBe(200);
  });

  it('refuses wildcard origins in config', () => {
    expect(() => loadConfig(baseEnv({ CORS_ALLOWED_ORIGINS: '*' }))).toThrow(ConfigError);
  });
});

describe('authentication (OIDC)', () => {
  const issuer = createTestIssuer();
  const oidcEnv = baseEnv({
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: 'asx-api',
    OIDC_JWKS_URI: issuer.jwksUri,
  });
  const upstream = (url: string) =>
    url === issuer.jwksUri ? new Response(JSON.stringify(issuer.jwks), { status: 200 }) : okChat();
  const now = Math.floor(Date.now() / 1000);
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: issuer.issuer,
    aud: 'asx-api',
    sub: 'user-1',
    exp: now + 300,
    roles: ['architect'],
    ...extra,
  });
  const authed = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('rejects missing credentials with 401', async () => {
    const a = await app(oidcEnv, upstream);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(401);
    expect(a.calls.filter((c) => c.url.includes('openai'))).toHaveLength(0);
  });

  it('accepts a valid token and attributes the principal', async () => {
    const a = await app(oidcEnv, upstream);
    const me = await fetch(`${a.url}/api/me`, { headers: authed(issuer.sign(claims())) });
    expect(await me.json()).toMatchObject({ sub: 'user-1', roles: ['architect'], authMode: 'oidc' });
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), authed(issuer.sign(claims())));
    expect(res.status).toBe(200);
  });

  it.each([
    ['expired', claims({ exp: now - 3600 })],
    ['wrong audience', claims({ aud: 'other' })],
    ['wrong issuer', claims({ iss: 'https://evil.example' })],
    ['not yet valid', claims({ nbf: now + 3600 })],
  ])('rejects %s tokens', async (_n, c) => {
    const a = await app(oidcEnv, upstream);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), authed(issuer.sign(c)));
    expect(res.status).toBe(401);
  });

  it('rejects tokens signed by an unknown key', async () => {
    const a = await app(oidcEnv, upstream);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), authed(issuer.sign(claims(), { key: privateKey })));
    expect(res.status).toBe(401);
  });

  it('rejects alg=none and tampered payloads', async () => {
    const a = await app(oidcEnv, upstream);
    const good = issuer.sign(claims());
    const [h, , s] = good.split('.');
    const tampered = `${h}.${Buffer.from(JSON.stringify(claims({ roles: ['org_admin'] }))).toString('base64url')}.${s}`;
    expect((await post(`${a.url}/api/ai/chat`, validChatBody(), authed(tampered))).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","kid":"k1"}').toString('base64url')}.${good.split('.')[1]}.`;
    expect((await post(`${a.url}/api/ai/chat`, validChatBody(), authed(none))).status).toBe(401);
  });

  it('enforces RBAC server-side: viewer may not invoke AI', async () => {
    const a = await app(oidcEnv, upstream);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody(), authed(issuer.sign(claims({ roles: ['viewer'] }))));
    expect(res.status).toBe(403);
    const unknownRole = await post(
      `${a.url}/api/ai/chat`,
      validChatBody(),
      authed(issuer.sign(claims({ roles: ['superuser'] }))),
    );
    expect(unknownRole.status).toBe(403);
    const contributor = await post(
      `${a.url}/api/ai/chat`,
      validChatBody(),
      authed(issuer.sign(claims({ roles: ['contributor'] }))),
    );
    expect(contributor.status).toBe(200);
  });

  it('rejects symmetric (HS256) tokens even with a valid-looking structure', async () => {
    const a = await app(oidcEnv, upstream);
    const header = Buffer.from('{"alg":"HS256","kid":"k1","typ":"JWT"}').toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims())).toString('base64url');
    const sig = createHmac('sha256', 'guessable').update(`${header}.${payload}`).digest('base64url');
    expect((await post(`${a.url}/api/ai/chat`, validChatBody(), authed(`${header}.${payload}.${sig}`))).status).toBe(401);
  });

  it('refuses TRUST_PROXY=true (spoofable client IPs) and parses hop counts as numbers', async () => {
    expect(() => loadConfig(baseEnv({ TRUST_PROXY: 'true' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ TRUST_PROXY: 'TRUE' }))).toThrow(ConfigError);
    expect(loadConfig(baseEnv({ TRUST_PROXY: '1' })).trustProxy).toBe(1);
    expect(loadConfig(baseEnv({ TRUST_PROXY: 'loopback' })).trustProxy).toBe('loopback');
    // The app must boot and serve with a hop count (Express would reject "1" as an address).
    const a = await app(baseEnv({ TRUST_PROXY: '1' }), upstream);
    const res = await fetch(`${a.url}/api/health`, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
    expect(res.status).toBe(200);
  });

  it('refuses AUTH_MODE=none in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', AUTH_MODE: 'none', CORS_ALLOWED_ORIGINS: '' })).toThrow(
      /not permitted/,
    );
  });
});

describe('rate limiting and quotas', () => {
  it('returns 429 with Retry-After after the window budget is spent', async () => {
    const a = await app(baseEnv({ RATE_LIMIT_MAX: '3' }), okChat);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await post(`${a.url}/api/ai/chat`, validChatBody())).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('enforces a per-channel daily quota', async () => {
    const a = await app(baseEnv({ AI_DAILY_QUOTA_OPENAI: '2' }), okChat);
    const s = [];
    for (let i = 0; i < 3; i++) s.push((await post(`${a.url}/api/ai/chat`, validChatBody())).status);
    expect(s).toEqual([200, 200, 429]);
    expect(a.calls).toHaveLength(2);
  });
});

describe('upstream failure handling', () => {
  it('does not leak upstream error bodies', async () => {
    const a = await app(baseEnv(), () => new Response('internal host db-7.corp failed; key sk-test-secret-key-123456', { status: 500 }));
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toMatch(/db-7|sk-test/);
    expect(JSON.parse(text)).toMatchObject({ error: 'upstream-error' });
    // and the server-side log is redacted
    expect(a.logs.join('\n')).not.toContain('sk-test-secret-key-123456');
  });

  it('maps network errors to 502 without the error message', async () => {
    const a = await app(baseEnv(), () => {
      throw new Error('connect ECONNREFUSED 10.0.0.5:443');
    });
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('10.0.0.5');
  });

  it('times out slow upstreams with 504', async () => {
    const a = await app(
      baseEnv({ UPSTREAM_TIMEOUT_MS: '1000' }),
      (_u, init) =>
        new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        }),
    );
    const t = Date.now();
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(504);
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it('rejects oversized upstream responses', async () => {
    const a = await app(baseEnv({ UPSTREAM_MAX_RESPONSE_BYTES: '1024' }), () => new Response('x'.repeat(10_000)));
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: 'upstream-too-large' });
  });

  it('rejects structurally invalid upstream JSON', async () => {
    const a = await app(baseEnv(), () => new Response(JSON.stringify({ choices: [] })));
    const res = await post(`${a.url}/api/ai/chat`, validChatBody());
    expect(res.status).toBe(502);
  });
});

describe('headers, probes, logging', () => {
  it('sets security headers and a correlation ID', async () => {
    const a = await app(baseEnv(), okChat);
    const res = await fetch(`${a.url}/api/health`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('provider listing never exposes keys or URLs', async () => {
    const a = await app(baseEnv(), okChat);
    const text = await (await fetch(`${a.url}/api/ai/providers`)).text();
    expect(text).not.toContain('sk-test');
    expect(text).not.toContain('api.openai.com');
    expect(JSON.parse(text).channels[0].channel).toBe('openai');
  });

  it('redacts secret-like keys and values', () => {
    const out = redact({ apiKey: 'abc', nested: { msg: 'Bearer abc.def.ghi and sk-abcdefghijkl' } }) as any;
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.nested.msg).not.toMatch(/abc\.def|sk-abc/);
  });
});
