// Environment-based configuration. Parsed and validated once at boot; any
// invalid value throws ConfigError so the process fails fast instead of
// failing at request time. No other module reads process.env.

export type Channel = 'openai' | 'openrouter' | 'azure' | 'custom';
export const CHANNELS: readonly Channel[] = ['openai', 'openrouter', 'azure', 'custom'];

export interface ProviderConfig {
  channel: Channel;
  baseURL: string; // validated absolute URL, no trailing slash
  apiKey: string;
  authHeader: 'Authorization' | 'api-key';
  authPrefix: string;
  allowedModels: string[] | null; // null = any syntactically valid model
  dailyQuota: number; // requests per UTC day across all principals; 0 = unlimited
}

export interface OllamaConfig {
  baseURL: string;
  allowedModels: string[] | null;
  dailyQuota: number;
}

export interface OidcConfig {
  issuer: string;
  audience: string;
  jwksUri: string | null; // null → discovered from issuer
  rolesClaim: string;
  clockSkewSec: number;
}

export interface AppConfig {
  env: 'development' | 'production' | 'test';
  host: string;
  port: number;
  /** Hop count (number) or Express trust list ("loopback", CIDRs). */
  trustProxy: number | string | false;
  corsAllowedOrigins: string[];
  auth: { mode: 'none' } | { mode: 'oidc'; oidc: OidcConfig };
  rateLimit: { windowMs: number; max: number };
  bodyLimitBytes: number;
  upstreamTimeoutMs: number;
  upstreamMaxResponseBytes: number;
  maxTokensCap: number;
  maxMessages: number;
  maxPromptChars: number;
  providerAllowedHosts: string[];
  providers: Partial<Record<Channel, ProviderConfig>>;
  ollama: OllamaConfig | null;
  serveClientDir: string | null;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const DEFAULT_PROVIDER_HOSTS = [
  'api.openai.com',
  'openrouter.ai',
  'localhost',
  '127.0.0.1',
  '::1',
];

const DEFAULT_URLS: Partial<Record<Channel, string>> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(
  env: Env,
  key: string,
  def: number,
  problems: string[],
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${key} must be an integer in [${min}, ${max}] (got "${raw}")`);
    return def;
  }
  return n;
}

/** IPv4 link-local / cloud metadata ranges are never valid upstreams. */
function isForbiddenHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^169\.254\./.test(h)) return true; // AWS/GCP/Azure metadata, link-local
  if (h === 'metadata.google.internal') return true;
  if (h.startsWith('fe80:') || h === 'fd00:ec2::254') return true;
  if (h === '0.0.0.0' || h === '::') return true;
  return false;
}

export function hostAllowed(host: string, allowlist: string[]): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isForbiddenHost(h)) return false;
  return allowlist.some((entry) => {
    const e = entry.toLowerCase();
    if (e.startsWith('*.')) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
    return h === e;
  });
}

function validateUpstreamURL(
  key: string,
  raw: string,
  allowlist: string[],
  problems: string[],
  { allowHttp }: { allowHttp: boolean },
): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    problems.push(`${key} is not a valid URL`);
    return null;
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    problems.push(`${key} must use https${allowHttp ? ' (or http for loopback/allowlisted hosts)' : ''}`);
    return null;
  }
  if (u.username || u.password) {
    problems.push(`${key} must not embed credentials`);
    return null;
  }
  if (!hostAllowed(u.hostname, allowlist)) {
    problems.push(
      `${key} host "${u.hostname}" is not in PROVIDER_ALLOWED_HOSTS (or is a forbidden metadata/link-local address)`,
    );
    return null;
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const problems: string[] = [];
  const nodeEnv = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development';
  const isProd = nodeEnv === 'production';

  const host = env.HOST?.trim() || '127.0.0.1';
  const port = int(env, 'PORT', 3001, problems, 0, 65535);

  // CORS: explicit allowlist. Dev defaults to the Vite dev server only.
  let corsAllowedOrigins = list(env.CORS_ALLOWED_ORIGINS);
  if (env.CORS_ALLOWED_ORIGINS === undefined && !isProd) {
    corsAllowedOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173'];
  }
  for (const o of corsAllowedOrigins) {
    if (o === '*') problems.push('CORS_ALLOWED_ORIGINS must not contain "*"');
    else {
      try {
        const u = new URL(o);
        if (u.origin !== o) problems.push(`CORS origin "${o}" must be a bare origin (scheme://host[:port])`);
        if (isProd && u.protocol !== 'https:') problems.push(`CORS origin "${o}" must be https in production`);
      } catch {
        problems.push(`CORS origin "${o}" is not a valid URL`);
      }
    }
  }

  // Auth.
  const authMode = (env.AUTH_MODE ?? (isProd ? '' : 'none')).trim();
  let auth: AppConfig['auth'] = { mode: 'none' };
  if (authMode === 'none') {
    if (isProd) {
      problems.push('AUTH_MODE=none is not permitted when NODE_ENV=production; configure AUTH_MODE=oidc');
    }
  } else if (authMode === 'oidc') {
    const issuer = env.OIDC_ISSUER?.trim();
    const audience = env.OIDC_AUDIENCE?.trim();
    if (!issuer) problems.push('OIDC_ISSUER is required when AUTH_MODE=oidc');
    if (!audience) problems.push('OIDC_AUDIENCE is required when AUTH_MODE=oidc');
    if (issuer) {
      try {
        const u = new URL(issuer);
        if (u.protocol !== 'https:' && isProd) problems.push('OIDC_ISSUER must be https in production');
      } catch {
        problems.push('OIDC_ISSUER is not a valid URL');
      }
    }
    const jwksUri = env.OIDC_JWKS_URI?.trim() || null;
    if (jwksUri) {
      try {
        new URL(jwksUri);
      } catch {
        problems.push('OIDC_JWKS_URI is not a valid URL');
      }
    }
    auth = {
      mode: 'oidc',
      oidc: {
        issuer: issuer ?? '',
        audience: audience ?? '',
        jwksUri,
        rolesClaim: env.OIDC_ROLES_CLAIM?.trim() || 'roles',
        clockSkewSec: int(env, 'OIDC_CLOCK_SKEW_SEC', 60, problems, 0, 300),
      },
    };
  } else {
    problems.push(`AUTH_MODE must be "none" or "oidc" (got "${authMode}")`);
  }

  const providerAllowedHosts = env.PROVIDER_ALLOWED_HOSTS
    ? list(env.PROVIDER_ALLOWED_HOSTS)
    : DEFAULT_PROVIDER_HOSTS;

  const defaultQuota = int(env, 'AI_DAILY_QUOTA', 1000, problems, 0);
  const providers: AppConfig['providers'] = {};
  const channelEnv: Record<Channel, { key: string; url: string; header: ProviderConfig['authHeader']; prefix: string }> = {
    openai: { key: 'OPENAI_API_KEY', url: 'OPENAI_BASE_URL', header: 'Authorization', prefix: 'Bearer ' },
    openrouter: { key: 'OPENROUTER_API_KEY', url: 'OPENROUTER_BASE_URL', header: 'Authorization', prefix: 'Bearer ' },
    azure: { key: 'AZURE_OPENAI_KEY', url: 'AZURE_OPENAI_BASE_URL', header: 'api-key', prefix: '' },
    custom: { key: 'CUSTOM_OPENAI_KEY', url: 'CUSTOM_OPENAI_BASE_URL', header: 'Authorization', prefix: 'Bearer ' },
  };
  for (const ch of CHANNELS) {
    const spec = channelEnv[ch];
    const apiKey = env[spec.key]?.trim();
    if (!apiKey) continue;
    const rawUrl = env[spec.url]?.trim() || DEFAULT_URLS[ch];
    if (!rawUrl) {
      problems.push(`${spec.url} is required when ${spec.key} is set`);
      continue;
    }
    const baseURL = validateUpstreamURL(spec.url, rawUrl, providerAllowedHosts, problems, {
      allowHttp: !isProd && ch === 'custom',
    });
    if (!baseURL) continue;
    const models = list(env[`AI_ALLOWED_MODELS_${ch.toUpperCase()}`]);
    providers[ch] = {
      channel: ch,
      baseURL,
      apiKey,
      authHeader: spec.header,
      authPrefix: spec.prefix,
      allowedModels: models.length ? models : null,
      dailyQuota: int(env, `AI_DAILY_QUOTA_${ch.toUpperCase()}`, defaultQuota, problems, 0),
    };
  }

  let ollama: OllamaConfig | null = null;
  // Explicit OLLAMA_BASE_URL is validated strictly. The implicit dev default
  // (localhost:11434) is only enabled if the allowlist permits localhost.
  const explicitOllama = env.OLLAMA_BASE_URL?.trim();
  const ollamaRaw =
    explicitOllama ||
    (!isProd && hostAllowed('localhost', providerAllowedHosts) ? 'http://localhost:11434' : '');
  if (ollamaRaw && env.OLLAMA_ENABLED !== 'false') {
    const baseURL = validateUpstreamURL('OLLAMA_BASE_URL', ollamaRaw, providerAllowedHosts, problems, {
      allowHttp: true,
    });
    if (baseURL) {
      const models = list(env.AI_ALLOWED_MODELS_OLLAMA);
      ollama = {
        baseURL,
        allowedModels: models.length ? models : null,
        dailyQuota: int(env, 'AI_DAILY_QUOTA_OLLAMA', 0, problems, 0),
      };
    }
  }

  let trustProxy: number | string | false = false;
  const tp = env.TRUST_PROXY?.trim();
  if (tp) {
    // Express accepts hop counts, "loopback", CIDRs. Never blanket "true".
    // A hop count MUST be passed as a number: Express parses a string as an
    // address list, so "1" would be treated as an (invalid) IP.
    if (/^true$/i.test(tp)) problems.push('TRUST_PROXY=true is unsafe; use a hop count (e.g. 1) or CIDR list');
    else if (/^\d+$/.test(tp)) trustProxy = Number(tp);
    else if (/^false$/i.test(tp)) trustProxy = false;
    else trustProxy = tp;
  }

  const logLevel = (env.LOG_LEVEL ?? 'info') as AppConfig['logLevel'];
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) problems.push('LOG_LEVEL must be debug|info|warn|error');

  const cfg: AppConfig = {
    env: nodeEnv,
    host,
    port,
    trustProxy,
    corsAllowedOrigins,
    auth,
    rateLimit: {
      windowMs: int(env, 'RATE_LIMIT_WINDOW_MS', 60_000, problems, 1000),
      max: int(env, 'RATE_LIMIT_MAX', 30, problems, 1),
    },
    bodyLimitBytes: int(env, 'BODY_LIMIT_BYTES', 256 * 1024, problems, 1024, 4 * 1024 * 1024),
    upstreamTimeoutMs: int(env, 'UPSTREAM_TIMEOUT_MS', 60_000, problems, 1000, 600_000),
    upstreamMaxResponseBytes: int(env, 'UPSTREAM_MAX_RESPONSE_BYTES', 2 * 1024 * 1024, problems, 1024),
    maxTokensCap: int(env, 'AI_MAX_TOKENS', 4096, problems, 1, 200_000),
    maxMessages: int(env, 'AI_MAX_MESSAGES', 16, problems, 1, 256),
    maxPromptChars: int(env, 'AI_MAX_PROMPT_CHARS', 120_000, problems, 100),
    providerAllowedHosts,
    providers,
    ollama,
    serveClientDir: env.SERVE_CLIENT_DIR?.trim() || null,
    logLevel,
  };
  if (problems.length) throw new ConfigError(problems);
  return cfg;
}
