// Authentication boundary.
//
//  - mode "none": local single-user development. Requests are attributed to a
//    fixed local principal with the `architect` role. Refused in production by
//    config validation, and additionally restricted to loopback peers here.
//  - mode "oidc": every request must carry `Authorization: Bearer <JWT>`
//    issued by the configured OIDC provider. The signature is verified
//    against the issuer's JWKS (RS256 / ES256), and iss / aud / exp / nbf are
//    checked. Roles come from a configurable claim and are filtered to the
//    known role set; unknown roles grant nothing.
//
// This is a real verifier, not a stub. Token acquisition (login redirect) is
// outside the server: deploy behind an auth proxy (e.g. oauth2-proxy with
// --set-authorization-header) or add a client OIDC flow. See docs.

import { createPublicKey, verify as cryptoVerify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig, OidcConfig } from '../config.js';
import type { Logger } from '../log.js';
import { isRole, type Principal, type Role } from './rbac.js';

export class AuthError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'AuthError';
  }
}

type FetchFn = typeof fetch;

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function parseJSONSegment(seg: string): Record<string, unknown> {
  try {
    const v = JSON.parse(b64urlDecode(seg).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new AuthError('malformed token');
  }
}

interface JwksCache {
  keys: Map<string, { key: KeyObject; alg?: string; kty: string }>;
  fetchedAt: number;
}

export class OidcVerifier {
  private cache: JwksCache | null = null;
  private jwksUri: string | null;
  private lastForcedRefresh = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly cfg: OidcConfig,
    private readonly fetchImpl: FetchFn,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10 * 60_000,
  ) {
    this.jwksUri = cfg.jwksUri;
  }

  private async resolveJwksUri(): Promise<string> {
    if (this.jwksUri) return this.jwksUri;
    const url = `${this.cfg.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!res.ok) throw new AuthError('oidc discovery failed');
    const doc = (await res.json()) as { issuer?: string; jwks_uri?: string };
    if (doc.issuer !== this.cfg.issuer) throw new AuthError('oidc discovery issuer mismatch');
    if (typeof doc.jwks_uri !== 'string') throw new AuthError('oidc discovery missing jwks_uri');
    this.jwksUri = doc.jwks_uri;
    return doc.jwks_uri;
  }

  private async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const uri = await this.resolveJwksUri();
      const res = await this.fetchImpl(uri, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!res.ok) throw new AuthError('jwks fetch failed');
      const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string; alg?: string; use?: string })[] };
      const keys = new Map<string, { key: KeyObject; alg?: string; kty: string }>();
      for (const jwk of body.keys ?? []) {
        if (!jwk.kid || (jwk.use && jwk.use !== 'sig')) continue;
        if (jwk.kty !== 'RSA' && jwk.kty !== 'EC') continue;
        try {
          keys.set(jwk.kid, { key: createPublicKey({ key: jwk, format: 'jwk' }), alg: jwk.alg, kty: jwk.kty });
        } catch {
          // skip unusable key
        }
      }
      this.cache = { keys, fetchedAt: this.now() };
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async keyFor(kid: string) {
    if (!this.cache || this.now() - this.cache.fetchedAt > this.ttlMs) await this.refresh();
    let k = this.cache?.keys.get(kid);
    // Unknown kid → maybe rotated. Refresh at most every 30s to bound abuse.
    if (!k && this.now() - this.lastForcedRefresh > 30_000) {
      this.lastForcedRefresh = this.now();
      await this.refresh();
      k = this.cache?.keys.get(kid);
    }
    if (!k) throw new AuthError('unknown signing key');
    return k;
  }

  async verify(token: string): Promise<Principal> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('malformed token');
    const header = parseJSONSegment(parts[0]);
    const claims = parseJSONSegment(parts[1]);
    const alg = header.alg;
    if (alg !== 'RS256' && alg !== 'ES256') throw new AuthError('unsupported alg');
    if (typeof header.kid !== 'string') throw new AuthError('missing kid');
    const k = await this.keyFor(header.kid);
    if ((alg === 'RS256' && k.kty !== 'RSA') || (alg === 'ES256' && k.kty !== 'EC')) {
      throw new AuthError('alg/key mismatch');
    }
    if (k.alg && k.alg !== alg) throw new AuthError('alg/key mismatch');
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = b64urlDecode(parts[2]);
    const ok =
      alg === 'RS256'
        ? cryptoVerify('sha256', data, k.key, sig)
        : cryptoVerify('sha256', data, { key: k.key, dsaEncoding: 'ieee-p1363' }, sig);
    if (!ok) throw new AuthError('bad signature');

    const nowSec = Math.floor(this.now() / 1000);
    const skew = this.cfg.clockSkewSec;
    if (claims.iss !== this.cfg.issuer) throw new AuthError('issuer mismatch');
    const aud = claims.aud;
    const audOk = Array.isArray(aud) ? aud.includes(this.cfg.audience) : aud === this.cfg.audience;
    if (!audOk) throw new AuthError('audience mismatch');
    if (typeof claims.exp !== 'number' || claims.exp + skew < nowSec) throw new AuthError('token expired');
    if (typeof claims.nbf === 'number' && claims.nbf - skew > nowSec) throw new AuthError('token not yet valid');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new AuthError('missing sub');

    const rawRoles = readClaim(claims, this.cfg.rolesClaim);
    const roleList = Array.isArray(rawRoles)
      ? rawRoles
      : typeof rawRoles === 'string'
        ? rawRoles.split(/[\s,]+/)
        : [];
    const roles = [...new Set(roleList.filter(isRole))] as Role[];
    return { sub: claims.sub, roles, authMode: 'oidc', issuer: this.cfg.issuer };
  }
}

/** Supports dotted paths, e.g. "realm_access.roles" (Keycloak). */
function readClaim(claims: Record<string, unknown>, path: string): unknown {
  let cur: unknown = claims;
  for (const seg of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function createAuthMiddleware(cfg: AppConfig, fetchImpl: FetchFn, log: Logger, now: () => number = Date.now) {
  if (cfg.auth.mode === 'none') {
    return (req: Request, res: Response, next: NextFunction) => {
      // Defence in depth: even in dev, "none" only serves the local machine.
      if (!isLoopback(req.socket.remoteAddress)) {
        res.status(401).json({ error: 'unauthenticated', correlationId: res.locals.correlationId });
        return;
      }
      const principal: Principal = { sub: 'local-user', roles: ['architect'], authMode: 'none' };
      res.locals.principal = principal;
      next();
    };
  }
  const verifier = new OidcVerifier(cfg.auth.oidc, fetchImpl, now);
  return async (req: Request, res: Response, next: NextFunction) => {
    const h = req.headers.authorization;
    if (!h || !/^Bearer\s+\S+$/.test(h)) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthenticated', correlationId: res.locals.correlationId });
      return;
    }
    try {
      res.locals.principal = await verifier.verify(h.replace(/^Bearer\s+/, ''));
      next();
    } catch (err) {
      const reason = err instanceof AuthError ? err.reason : 'verification error';
      log.warn('auth.rejected', { reason, correlationId: res.locals.correlationId });
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer error="invalid_token"')
        .json({ error: 'unauthenticated', correlationId: res.locals.correlationId });
    }
  };
}
