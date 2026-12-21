// Architect Studio X API server: a hardened AI proxy. Provider credentials
// and upstream URLs come exclusively from server configuration (see
// docs/DEPLOYMENT.md and server/.env.example). Workspace state lives in the
// browser; this server stores nothing.

import { ConfigError, loadConfig } from './config.js';
import { createApp, collectSecrets } from './app.js';
import { createLogger } from './log.js';

function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
  const log = createLogger(cfg.logLevel, { secrets: collectSecrets(cfg) });
  const app = createApp(cfg, { logger: log });
  const server = app.listen(cfg.port, cfg.host, () => {
    log.info('server.listening', {
      host: cfg.host,
      port: cfg.port,
      env: cfg.env,
      auth: cfg.auth.mode,
      channels: Object.keys(cfg.providers),
      ollama: !!cfg.ollama,
      corsAllowedOrigins: cfg.corsAllowedOrigins,
    });
  });
  // Bound slow clients; upstream timeout is enforced separately.
  server.requestTimeout = cfg.upstreamTimeoutMs + 10_000;
  server.headersTimeout = 30_000;

  const shutdown = (signal: string) => {
    log.info('server.shutdown', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
