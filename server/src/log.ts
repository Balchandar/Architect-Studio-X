// Structured JSON logger with secret redaction. Every log line is one JSON
// object on stdout/stderr. Redaction is applied to keys that look like
// credentials AND to values matching common token shapes, so a secret that
// slips into an error message is still masked.

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEY = /(authorization|api[-_]?key|apikey|token|secret|password|cookie|credential)/i;
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI / OpenRouter style keys
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // JWTs
];

export function redactString(s: string, extraSecrets: string[] = []): string {
  let out = s;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[REDACTED]');
  }
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

export function redact(value: unknown, extraSecrets: string[] = [], depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return redactString(value, extraSecrets);
  if (Array.isArray(value)) return value.map((v) => redact(v, extraSecrets, depth + 1));
  if (value && typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: redactString(value.message, extraSecrets) };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, extraSecrets, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(
  level: Level,
  opts: { secrets?: string[]; sink?: (line: string, level: Level) => void } = {},
): Logger {
  const secrets = opts.secrets ?? [];
  const sink =
    opts.sink ??
    ((line: string, lvl: Level) => {
      if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
      else process.stdout.write(line + '\n');
    });
  const emit = (lvl: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return;
    const rec = { ts: new Date().toISOString(), level: lvl, msg, ...(fields ? (redact(fields, secrets) as object) : {}) };
    sink(JSON.stringify(rec), lvl);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}
