# Deployment

Architect Studio X ships as **one process**: the API server (AI proxy,
auth boundary, abuse controls) optionally serving the built SPA.

Workspace data lives in each user's browser (`localStorage`, plus `.asx`
files the user exports). **The server stores nothing.** Consequences:

- There is no database to back up. Users back up their projects by
  exporting `.asx` files (see §7).
- Server restarts reset the in-memory rate-limit and quota counters.

## 1. Modes

| Mode | Use | Auth | Bind |
|---|---|---|---|
| Local / offline | One person on their machine. The demo planner needs no network or keys. | `AUTH_MODE=none` (loopback only) | `127.0.0.1` |
| Team / production | Shared deployment behind TLS | `AUTH_MODE=oidc` (required: boot fails otherwise) | `0.0.0.0` behind a reverse proxy |

## 2. Local

```bash
npm ci
npm run dev                 # client :5173 (proxying /api) + server :3001
# or, production build on one port:
npm run build
SERVE_CLIENT_DIR=client/dist CORS_ALLOWED_ORIGINS=http://127.0.0.1:3001 npm start
```

AI providers are optional. Without them, use **Demo Planner (offline)**. To
enable one, set the server environment variables (see
`server/.env.example`), for example `OPENAI_API_KEY=…`. Keys are never
entered in the browser.

## 3. Container

```bash
docker build -t architect-studio-x .
docker run -d --name asx -p 127.0.0.1:3001:3001 \
  -e NODE_ENV=production \
  -e AUTH_MODE=oidc \
  -e OIDC_ISSUER=https://login.example.com/realms/eng \
  -e OIDC_AUDIENCE=architect-studio-x \
  -e OIDC_ROLES_CLAIM=realm_access.roles \
  -e CORS_ALLOWED_ORIGINS=https://studio.example.com \
  -e TRUST_PROXY=1 \
  --env-file /secure/asx-provider-keys.env \
  architect-studio-x
```

> Supply provider keys (`OPENAI_API_KEY`, …) with your orchestrator's
> secret mechanism: Kubernetes Secrets exposed as environment variables, an
> env file readable only by the deploy user, or a vault agent. Never bake
> them into images. Reading secrets from `*_FILE` paths is **not**
> implemented.

Image properties:

- Multi-stage build with production dependencies only.
- Runs as the `node` user and listens on port 3001.
- Has a `HEALTHCHECK` on `/api/health`.

CI builds the image on every push. It asserts that a production
configuration without auth exits with code 78, and that the container
serves health, readiness and the SPA.

## 4. Configuration reference

Config is validated at boot. Every problem is listed and the process
exits **78**: fail fast, never half-configured. The full list is in
`server/.env.example`.

**Production requirements:**

- `NODE_ENV=production` and `AUTH_MODE=oidc` with `OIDC_ISSUER` and
  `OIDC_AUDIENCE`. `OIDC_JWKS_URI` is optional; it is discovered from the
  issuer.
- `CORS_ALLOWED_ORIGINS`: exact https origins. `*` is rejected.
- `TRUST_PROXY`: the hop count (e.g. `1`) or CIDRs of your proxy.
  `true` is rejected.
- Provider base URLs must be https and inside `PROVIDER_ALLOWED_HOSTS`.
  Cloud metadata and link-local addresses are always refused.

**Cost and abuse controls:**

- `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`: per user.
- `AI_DAILY_QUOTA[_<CHANNEL>]`
- `AI_MAX_TOKENS`, `AI_MAX_MESSAGES`, `AI_MAX_PROMPT_CHARS`
- `BODY_LIMIT_BYTES`
- `UPSTREAM_TIMEOUT_MS`, `UPSTREAM_MAX_RESPONSE_BYTES`
- `AI_ALLOWED_MODELS_<CHANNEL>`

**Roles.** Map IdP groups or roles into the claim named by
`OIDC_ROLES_CLAIM`. Recognized values: `org_admin`, `arch_admin`,
`architect`, `reviewer`, `contributor`, `viewer`. Unknown values are
ignored. AI use requires `ai:invoke`, which `architect`, `contributor`,
`arch_admin` and `org_admin` have.

## 5. Reverse proxy, TLS and login

The SPA does not run an OIDC login flow itself (roadmap G-1). In OIDC mode,
put an authenticating proxy in front of the server. It signs the user in
and forwards the access token as `Authorization: Bearer`. The server
verifies that token itself (signature, issuer, audience, expiry). **It does
not trust any identity header.**

Example with oauth2-proxy and nginx:

```nginx
server {
  listen 443 ssl http2;
  server_name studio.example.com;
  ssl_certificate     /etc/ssl/studio.crt;
  ssl_certificate_key /etc/ssl/studio.key;
  client_max_body_size 512k;

  location /oauth2/ { proxy_pass http://oauth2-proxy:4180; }
  location = /api/health { proxy_pass http://asx:3001; }   # probes
  location / {
    auth_request /oauth2/auth;
    error_page 401 = /oauth2/sign_in;
    auth_request_set $auth_header $upstream_http_authorization;
    proxy_set_header Authorization $auth_header;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 75s;     # ≥ UPSTREAM_TIMEOUT_MS
    proxy_pass http://asx:3001;
  }
}
```

The matching oauth2-proxy flags:

- `--set-authorization-header=true`
- `--pass-access-token=true`
- `--oidc-issuer-url=<same as OIDC_ISSUER>`

Make sure the access token's `aud` matches `OIDC_AUDIENCE`.

The server sends HSTS in production and a strict CSP. TLS terminates at
the proxy.

## 6. Health, readiness and operations

| Endpoint | Meaning |
|---|---|
| `GET /api/health` | The process is up (liveness). |
| `GET /api/ready` | The config is valid and the server is accepting requests (readiness). Returns the `auth` mode. |

- **Logs:** JSON lines on stdout (`http.request`, `auth.rejected`,
  `ai.upstream_failed`, `http.unhandled`, …). Each carries a `correlationId`, which is also
  returned to clients as `X-Request-Id`. Secrets and `Authorization`
  values are redacted.
- **Graceful shutdown:** on SIGTERM the server stops accepting requests and
  drains, with a 10 s cap.
- **Scaling:** run **one replica**, or accept that the rate limits and
  quotas apply per replica (SECURITY_ASSESSMENT.md R-1). The process is
  otherwise stateless.

## 7. Backup and restore

The server holds no data. Project data is per user, per browser:

- **Back up:** Top bar → **Export** writes `<project>.asx`, a checksummed
  file. Commit it to Git or store it in your document system.
- **Restore:** Top bar → **Import** a `.asx` file. Tampered or corrupt
  files are rejected with the reason.
- **Automatic local safety net:**
  - the previous good save
  - a backup taken before **New Project**
  - quarantine of corrupt data

  See WORKSPACE_FORMAT.md §7.
- Clearing browser site data deletes local projects. Export first.

## 8. Upgrade and rollback

- `.asx` and local storage are **forward-migrated** on load. v1 is
  migrated to v2, and the v1 key is removed only after the v2 write is
  verified.
- **An older app refuses to open a newer schema** (`unsupported-version`)
  rather than corrupting it.
- Before upgrading a deployment, ask users to export important projects.
  After a rollback to an older app version, projects already migrated to a
  newer schema will not open until the app is upgraded again.
- Server config changes take effect on restart. Invalid config stops the
  new process from starting (exit 78), so a rolling update keeps the old
  replica serving.

## 9. Pre-production checklist

- [ ] `npm run check` passes (lint, typecheck, tests, build) and `npm run e2e` passes.
- [ ] `AUTH_MODE=oidc` and the token audience is verified against the IdP.
- [ ] The roles claim is mapped, and a `viewer` user gets 403 on AI calls.
- [ ] `CORS_ALLOWED_ORIGINS` is exactly the public origin.
- [ ] `TRUST_PROXY` matches the proxy topology.
- [ ] Provider keys come from a secret store. `PROVIDER_ALLOWED_HOSTS` is
      minimal. Model allowlists are set.
- [ ] Quotas and token caps are sized to budget.
- [ ] Logs are shipped, and alerts exist on `ai.upstream_failed` rate and
      on 429s.
- [ ] Users know that projects live in the browser, and how to export.
