// CORS allowlist, security headers and correlation IDs.

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Strict CORS: only exact allowlisted origins receive CORS headers. A request
 * that carries a non-allowlisted Origin is REJECTED (not merely left without
 * headers) — browsers would still send simple POSTs, and this server spends
 * credentials, so the Origin check doubles as CSRF protection.
 */
export function corsAllowlist(allowed: string[]) {
  const set = new Set(allowed);
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === undefined) return next(); // non-browser / same-origin navigation
    if (!set.has(origin)) {
      res.status(403).json({ error: 'origin-not-allowed', correlationId: res.locals.correlationId });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
    next();
  };
}

export function securityHeaders(opts: { hsts: boolean }) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-store');
    } else {
      // SPA shell. React Flow sets inline styles, hence style-src 'unsafe-inline'.
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
    }
    if (opts.hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

const REQ_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function correlationId() {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    const id = typeof incoming === 'string' && REQ_ID.test(incoming) ? incoming : randomUUID();
    res.locals.correlationId = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}
