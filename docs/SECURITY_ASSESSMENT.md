# Security Assessment

Scope:

- `server/` (the API process: AI proxy, auth boundary, optional SPA hosting)
- the browser client's handling of credentials and untrusted model output
- workspace integrity
- the supply chain

Each control states **how it is verified**. "Verified" means an automated
test that runs in CI (`npm test`, `npm run e2e`) unless noted.

## 1. Threat model

| Asset | Threats |
|---|---|
| Provider API keys (server env) | Exfiltration by redirecting upstream calls (P0-SEC-1). Leakage in logs or errors. |
| Provider spend / quota | Unauthenticated use. Drive-by use from other websites (CORS). Flooding. |
| Internal network | SSRF through user-supplied upstream URLs (P0-SEC-3). |
| Workspace data (browser) | Silent loss, corruption, overwrite by another tab, tampering with imported files. |
| Graph integrity | Malicious or hallucinated AI plans: prompt injection through names and descriptions, ID collisions, dangling references. |
| Audit trail | Undetected edits to history. |

Trust boundaries:

1. browser ↔ API
2. API ↔ identity provider (JWKS)
3. API ↔ AI providers
4. model output → planner sanitizer → human approval → executor

## 2. Controls and verification

### 2.1 Upstream and credential handling

| Control | Implementation | Verified by |
|---|---|---|
| Upstream URLs come only from server config. Request bodies with `baseURL` (or any unknown field) are rejected. | `ai/schema.ts` (strict, unknown-field rejection) | `security.test.ts`: "rejects baseURL", unknown-field cases. The fake upstream records **zero** calls. |
| Provider host allowlist (exact names or `*.suffix`). Cloud metadata, link-local and `0.0.0.0` are always forbidden. https is required except for loopback or allowlisted hosts. | `config.ts` | Config tests: metadata IP, non-allowlisted host, http to a remote host |
| The client never holds keys. The Settings UI has no key or URL fields. Legacy `asx.providers` in localStorage is purged on startup. | `SettingsModal.tsx`, `main.tsx` | Code inspection, plus the e2e run, which has no key inputs |
| No redirects to upstream (`redirect:'error'`). Response size cap. Timeout. | `ai/upstream.ts` | Tests: oversize → 502, slow → 504, upstream fetch is called with `redirect:'error'` |
| Model allowlist per channel (`AI_ALLOWED_MODELS_<CH>`). Server-side `max_tokens` cap. | `app.ts` | Tests |

### 2.2 Authentication, authorization and abuse

| Control | Implementation | Verified by |
|---|---|---|
| `AUTH_MODE=oidc`: Bearer JWT verified against the issuer's JWKS (RS256/ES256). Checks `iss`, `aud`, `exp`, `nbf` (with skew) and `sub`. `alg:none` and HS256 are refused. JWKS is refreshed on an unknown `kid`, at most once per 30 s. | `security/auth.ts` | Tests: valid, expired, wrong aud, wrong iss, nbf in future, unknown key, `alg:none`, HS256, tampered payload |
| `AUTH_MODE=none` is loopback-only at request time and **refused at boot in production**. Production with no `AUTH_MODE` exits 78. | `auth.ts`, `config.ts` | Tests. The CI container job asserts exit 78. |
| RBAC is server-side. The roles claim maps to `org_admin`, `arch_admin`, `architect`, `reviewer`, `contributor` and `viewer`. AI endpoints require `ai:invoke`. | `security/rbac.ts` | Tests: viewer → 403, unknown role → 403, contributor → 200 |
| CORS origin allowlist. A disallowed `Origin` gets 403 and no ACAO header. `*` is refused in production. | `security/http.ts` | Tests |
| Rate limit per principal (OIDC `sub`) or per IP (none mode). Daily quota per channel. 256 kB body limit. Message count and prompt-size limits. | `security/rateLimit.ts`, `app.ts` | Tests: 429 with `Retry-After`, quota → 429, 413 |
| `trust proxy` is configured explicitly. A hop count is parsed as a **number**. `true` is refused. Background: Express reads the string `"1"` as an address list and silently trusts nothing. That was a bug, found and fixed in this pass. | `config.ts` | Test: `TRUST_PROXY=true` is refused, `1` becomes a number, and the app boots and serves with it |

### 2.3 Errors, logging and headers

| Control | Implementation | Verified by |
|---|---|---|
| Errors are classified (`upstream-timeout`, `upstream-error`, …) and carry a correlation ID. Upstream and internal messages are never echoed. | `app.ts` error handler | Test: an upstream 500 body string is absent from the response |
| Structured JSON logs with redaction of configured secrets, `Authorization` and key-like patterns. | `log.ts` | Test: the secret value never appears in captured logs |
| Security headers: API CSP `default-src 'none'`; SPA CSP (self-only scripts); `nosniff`, `frame-ancestors 'none'`, `Referrer-Policy`; HSTS in production; `x-powered-by` removed. | `security/http.ts` | Header tests. The e2e run proves the SPA works under its CSP. |
| Config is validated at boot and fails fast with every problem listed. | `config.ts` | Tests |
| Simple query parser: no `qs` object parsing on the request path. | `app.ts` | Code inspection |

### 2.4 AI output and graph integrity

| Control | Implementation | Verified by |
|---|---|---|
| Prompts mark graph content as untrusted data. The plan size cap is 40 mutations. | `lib/ai/planner.ts` | Planner tests |
| Sanitizer dry-runs each mutation on a simulated graph. Colliding IDs and every later reference to them are dropped (**poisoned**), never rebound. Payloads are cloned. `update_metadata` from AI is refused. | `planner.ts` | `determinism.test.ts` sanitizer and property tests: no sanitized plan creates dangling references |
| The executor validates enums, patch fields, ID patterns and referential integrity. Commits are atomic. | `lib/graph/mutations.ts`, `schema.ts` | Executor rejection tests, atomicity tests |
| Approval requires the plan's base `{revision, hash}` to match the current graph. Otherwise it is a conflict, not an apply. | `applyPlan(..., {enforceBase})` | Conflict tests; audit `plan.conflict` |
| Fallback to the demo planner is labelled in provenance and warnings, never silent. Aborts are not masked. | `openai.ts`, `ollama.ts` | Tests |

### 2.5 Workspace and audit

| Control | Implementation | Verified by |
|---|---|---|
| `.asx` checksum is verified before normalization. Tampered imports are rejected. Corrupt storage is quarantined, never overwritten. | `lib/workspace/*` | `workspace.test.ts`; e2e steps 5 and 8 |
| Hash-chained audit log: in-chain edits are detectable. | `lib/audit/audit.ts` | Tests |

## 3. Supply chain

- `npm audit --omit=dev` reports **0 vulnerabilities**. CI fails at
  moderate or above.
- Fixes applied in this hardening pass:
  - Upgraded express, body-parser and proxy-addr (proxy-addr had an
    IPv4-mapped IPv6 trust bypass, which matters with `TRUST_PROXY`).
  - `qs` is overridden to `^6.17.2`.
  - The unused `cors` package is removed.
- **Open, dev-only advisories:**
  - `esbuild` (via vite 5 and vitest 1): dev server request forgery.
  - `tinypool` (via vitest 1).

  The fix requires major upgrades (vite 6+, vitest 2+). These packages
  are not in the production image. The dev server binds localhost by
  default. Tracked as deferred work, and reported in CI.
- Secret scanning: gitleaks v8.21.2 runs over full history in CI.
  `.gitleaks.toml` allowlists only two literal fake fixture keys.
- GitHub Actions are pinned to major tags (`@v4`), not SHAs. That is
  acceptable for now. SHA pinning plus Dependabot is recommended (roadmap
  item E-4).
- Container: multi-stage build, production dependencies only, runs as the
  `node` user, has a `HEALTHCHECK`. CI builds the image and checks
  fail-closed boot and health.

## 4. Residual risks and known gaps

| ID | Risk | Status / mitigation |
|---|---|---|
| R-1 | Rate limits and quotas are **in-process**. N replicas allow N× the configured limit, and counters reset on restart. | Run one replica, or front with gateway rate limiting. A shared store (Redis) is roadmap item E-2. The `CounterStore` interface exists for it. |
| R-2 | The browser does not obtain OIDC tokens itself. OIDC deployments need an auth proxy (e.g. oauth2-proxy with `--set-authorization-header`) to inject the bearer token. | Documented in DEPLOYMENT.md. A native PKCE login is roadmap item G-1. |
| R-3 | Workspace data is in browser `localStorage`. Any XSS on the origin can read it. There is no server copy and no encryption at rest beyond the OS profile. | Strict CSP and no `dangerouslySetInnerHTML` in the app. Server persistence is roadmap item G-2. |
| R-4 | The audit chain is tamper-*evident* within the chain only. A truncated tail or a consistent rewrite is undetectable locally. | Needs an external anchor (G-2/G-4). |
| R-5 | `.asx` checksum is not a signature. | Signing is G-5. |
| R-6 | Prompt injection can still yield a *well-formed* plan that is wrong. | Mitigated by human approval with a full semantic diff and validation deltas. Never auto-applied. |
| R-7 | Project-level authorization (`project:read`/`write`, `plan:approve`) exists in the RBAC matrix but has no server resource to protect. Projects are browser-local. | It becomes enforceable with server persistence (G-2). It is not represented as enforced today. |
| R-8 | Dev-dependency advisories (§3). | Major upgrade pending (E-3). |
| R-9 | `/api/health` and `/api/ready` are unauthenticated and reveal `auth` mode only. | Intended for probes. Restrict at the proxy if required. |

## 5. How to re-verify

```bash
npm ci
npm run lint && npm run typecheck
npm test                      # client unit + server integration/security
npm audit --omit=dev
npm run build && npm run e2e  # Playwright smoke against the production server
```
