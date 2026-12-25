// Express application factory. All dependencies (config, fetch, clock,
// logger, counter store) are injected so the security behaviour is testable
// without network access.

import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import type { AppConfig } from './config.js';
import { createLogger, type Logger } from './log.js';
import { correlationId, corsAllowlist, securityHeaders } from './security/http.js';
import { createAuthMiddleware } from './security/auth.js';
import { requirePermission, type Principal } from './security/rbac.js';
import { DailyQuota, FixedWindowLimiter, MemoryCounterStore, type CounterStore } from './security/rateLimit.js';
import { parseChatRequest, parseOllamaRequest, MAX_TOOL_CALLS_PER_MESSAGE, type ToolCall } from './ai/schema.js';
import { deniedTools, toolDefinitions } from './ai/agentTools.js';
import { postJSON, UpstreamError } from './ai/upstream.js';

export interface AppDeps {
  fetch?: typeof fetch;
  now?: () => number;
  logger?: Logger;
  counterStore?: CounterStore;
}

export function collectSecrets(cfg: AppConfig): string[] {
  return Object.values(cfg.providers).map((p) => p!.apiKey);
}

export function createApp(cfg: AppConfig, deps: AppDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? createLogger(cfg.logLevel, { secrets: collectSecrets(cfg) });
  const store = deps.counterStore ?? new MemoryCounterStore(now);
  const limiter = new FixedWindowLimiter(store, cfg.rateLimit.windowMs, cfg.rateLimit.max, now);
  const quota = new DailyQuota(store, now);

  const app = express();
  // No endpoint accepts nested query objects; the simple (node:querystring)
  // parser removes qs from the request path entirely.
  app.set('query parser', 'simple');
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);

  app.use(correlationId());
  app.use(securityHeaders({ hsts: cfg.env === 'production' }));

  // Access log (no bodies, no headers).
  app.use((req, res, next) => {
    const start = now();
    res.on('finish', () => {
      const p = res.locals.principal as Principal | undefined;
      log.info('http.request', {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: now() - start,
        correlationId: res.locals.correlationId,
        principal: p?.sub,
        ip: req.ip,
      });
    });
    next();
  });

  // ---- Unauthenticated probes -------------------------------------------
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.get('/api/ready', (_req, res) => {
    // Config was validated at boot; readiness = process can serve requests.
    res.json({ ok: true, auth: cfg.auth.mode });
  });

  // ---- Protected API -----------------------------------------------------
  const api = express.Router();
  api.use(corsAllowlist(cfg.corsAllowedOrigins));
  api.use(createAuthMiddleware(cfg, fetchImpl, log, now));
  api.use((req, res, next) => {
    const p = res.locals.principal as Principal;
    const d = limiter.check(p.authMode === 'oidc' ? `sub:${p.sub}` : `ip:${req.ip}`);
    res.setHeader('RateLimit-Remaining', String(d.remaining));
    if (!d.allowed) {
      res.setHeader('Retry-After', String(d.retryAfterSec));
      res.status(429).json({ error: 'rate-limited', correlationId: res.locals.correlationId });
      return;
    }
    next();
  });
  api.use(express.json({ limit: cfg.bodyLimitBytes, strict: true }));

  /** Which providers are configured — never returns URLs or keys. */
  api.get('/ai/providers', requirePermission('ai:invoke'), (_req, res) => {
    res.json({
      channels: Object.values(cfg.providers).map((p) => ({ channel: p!.channel, models: p!.allowedModels })),
      ollama: cfg.ollama ? { models: cfg.ollama.allowedModels } : null,
    });
  });

  api.get('/me', (_req, res) => {
    const p = res.locals.principal as Principal;
    res.json({ sub: p.sub, roles: p.roles, authMode: p.authMode });
  });

  const consumeQuota = (res: Response, key: string, limit: number) => {
    const q = quota.consume(key, limit);
    if (!q.allowed) {
      res.setHeader('Retry-After', String(q.retryAfterSec));
      res.status(429).json({ error: 'quota-exceeded', correlationId: res.locals.correlationId });
      return false;
    }
    return true;
  };

  const abortOnClose = (req: Request, res: Response) => {
    const ctrl = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ctrl.abort();
    });
    void req;
    return ctrl.signal;
  };

  api.post('/ai/chat', requirePermission('ai:invoke'), async (req, res, next) => {
    const parsed = parseChatRequest(req.body, cfg);
    if (!parsed.ok) {
      res.status(400).json({ error: 'invalid-request', details: parsed.errors, correlationId: res.locals.correlationId });
      return;
    }
    const r = parsed.value;
    const provider = cfg.providers[r.channel];
    if (!provider) {
      res.status(501).json({ error: 'ai-provider-not-configured', channel: r.channel, correlationId: res.locals.correlationId });
      return;
    }
    // Gatekeeping for agent tools: a principal is only offered tools its
    // roles permit (e.g. propose_mutations needs project:write).
    if (r.tools) {
      const principal = res.locals.principal as Principal;
      const denied = deniedTools(principal.roles, r.tools);
      if (denied.length) {
        res.status(403).json({
          error: 'forbidden',
          permission: denied[0].permission,
          tools: denied.map((t) => t.name),
          correlationId: res.locals.correlationId,
        });
        return;
      }
    }
    if (!consumeQuota(res, `channel:${r.channel}`, provider.dailyQuota)) return;
    try {
      const body: Record<string, unknown> = {
        model: r.model,
        messages: r.messages,
        temperature: r.temperature ?? 0.2,
        max_tokens: Math.min(r.max_tokens ?? cfg.maxTokensCap, cfg.maxTokensCap),
      };
      if (r.response_format) body.response_format = r.response_format;
      if (r.tools) {
        body.tools = toolDefinitions(r.tools);
        body.tool_choice = r.tool_choice ?? 'auto';
      }
      const data = (await postJSON(
        fetchImpl,
        `${provider.baseURL}/chat/completions`,
        { [provider.authHeader]: `${provider.authPrefix}${provider.apiKey}` },
        body,
        { timeoutMs: cfg.upstreamTimeoutMs, maxResponseBytes: cfg.upstreamMaxResponseBytes, signal: abortOnClose(req, res) },
      )) as { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[]; usage?: Record<string, unknown> };
      const message = data?.choices?.[0]?.message;
      const toolCalls = r.tools ? extractToolCalls(message?.tool_calls, r.tools) : null;
      if (toolCalls === 'invalid') throw new UpstreamError('upstream-bad-response', 502, undefined, 'invalid tool_calls');
      const content = message?.content;
      const hasCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
      if (typeof content !== 'string' && !(hasCalls && (content === null || content === undefined))) {
        throw new UpstreamError('upstream-bad-response', 502);
      }
      log.info('ai.chat', {
        correlationId: res.locals.correlationId,
        channel: r.channel,
        model: r.model,
        usage: pickUsage(data.usage),
        toolsOffered: r.tools?.length ?? 0,
      });
      // Audit what the model asked to run (names and sizes, never arguments).
      if (hasCalls) {
        for (const c of toolCalls) {
          log.info('ai.tool_call', {
            correlationId: res.locals.correlationId,
            sub: (res.locals.principal as Principal | undefined)?.sub,
            tool: c.function.name,
            argBytes: c.function.arguments.length,
          });
        }
      }
      res.json({
        content: typeof content === 'string' ? content : null,
        ...(hasCalls ? { tool_calls: toolCalls } : {}),
        usage: pickUsage(data.usage),
        correlationId: res.locals.correlationId,
      });
    } catch (err) {
      next(err);
    }
  });

  api.post('/ai/ollama', requirePermission('ai:invoke'), async (req, res, next) => {
    if (!cfg.ollama) {
      res.status(501).json({ error: 'ai-provider-not-configured', channel: 'ollama', correlationId: res.locals.correlationId });
      return;
    }
    const parsed = parseOllamaRequest(req.body, cfg);
    if (!parsed.ok) {
      res.status(400).json({ error: 'invalid-request', details: parsed.errors, correlationId: res.locals.correlationId });
      return;
    }
    if (!consumeQuota(res, 'channel:ollama', cfg.ollama.dailyQuota)) return;
    const r = parsed.value;
    try {
      const data = (await postJSON(
        fetchImpl,
        `${cfg.ollama.baseURL}/api/chat`,
        {},
        {
          model: r.model,
          messages: r.messages,
          format: r.format,
          stream: false,
          options: { ...r.options, num_predict: cfg.maxTokensCap },
        },
        { timeoutMs: cfg.upstreamTimeoutMs, maxResponseBytes: cfg.upstreamMaxResponseBytes, signal: abortOnClose(req, res) },
      )) as { message?: { content?: unknown }; prompt_eval_count?: number; eval_count?: number };
      const content = data?.message?.content;
      if (typeof content !== 'string') throw new UpstreamError('upstream-bad-response', 502);
      const usage = { prompt_tokens: data.prompt_eval_count, completion_tokens: data.eval_count };
      log.info('ai.ollama', { correlationId: res.locals.correlationId, model: r.model, usage });
      res.json({ content, usage, correlationId: res.locals.correlationId });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api', api);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not-found', correlationId: res.locals.correlationId }));

  if (cfg.serveClientDir) {
    const dir = path.resolve(cfg.serveClientDir);
    app.use(express.static(dir, { index: 'index.html', fallthrough: true, maxAge: '1h' }));
    app.get('*', (_req, res) => res.sendFile(path.join(dir, 'index.html')));
  }

  // Central error handler: classify, log details server-side, return a
  // generic body with the correlation ID. Never echo upstream/internal text.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const correlationId = res.locals.correlationId;
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ error: 'payload-too-large', correlationId });
      return;
    }
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid-json', correlationId });
      return;
    }
    if (err instanceof UpstreamError) {
      log.warn('ai.upstream_failed', {
        correlationId,
        code: err.code,
        upstreamStatus: err.upstreamStatus,
        detail: err.detail,
      });
      res.status(err.httpStatus).json({ error: err.code, correlationId });
      return;
    }
    log.error('http.unhandled', { correlationId, err });
    res.status(500).json({ error: 'internal-error', correlationId });
  });

  return app;
}

/**
 * Validate tool calls returned by the upstream model: only tools that were
 * offered in THIS request, bounded count, string arguments. Anything else is
 * treated as a bad upstream response rather than passed to the browser.
 */
export function extractToolCalls(v: unknown, offered: readonly string[]): ToolCall[] | 'invalid' {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_TOOL_CALLS_PER_MESSAGE) return 'invalid';
  const out: ToolCall[] = [];
  for (const c of v) {
    const fn = (c as { function?: { name?: unknown; arguments?: unknown } })?.function;
    const id = (c as { id?: unknown })?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return 'invalid';
    if (!fn || typeof fn.name !== 'string' || !offered.includes(fn.name)) return 'invalid';
    if (typeof fn.arguments !== 'string' || fn.arguments.length > 64_000) return 'invalid';
    out.push({ id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
  }
  return out;
}

function pickUsage(u: Record<string, unknown> | undefined) {
  if (!u || typeof u !== 'object') return undefined;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return { prompt_tokens: n(u.prompt_tokens), completion_tokens: n(u.completion_tokens), total_tokens: n(u.total_tokens) };
}
