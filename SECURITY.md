# Security Policy

## Supported versions

Architect Studio X is pre-1.0. Security fixes are only applied to the
`main` branch. Pin to a tagged release if you need a stable target.

## Reporting a vulnerability

Please do **not** open a public issue for security problems. Instead, email
the maintainers at `security@<project-domain>` with:

- A short description of the issue.
- Steps to reproduce, including any relevant graph fixture or compose prompt.
- The affected commit SHA or release tag.
- Your assessment of impact (data exposure, key exfiltration, etc.).

You will receive an acknowledgement within 3 business days. A fix and a
public advisory will be coordinated before disclosure.

## Scope

Architect Studio X has two parts:

- **Client:** a React SPA. Workspace data lives in the browser
  (`localStorage` key `asx.workspace.v2`, plus related backup slots) and in
  `.asx` files the user exports. It holds no provider credentials.
- **Server:** an API process. It proxies AI requests to providers
  configured **only** by server environment variables, and it can serve
  the built SPA. It authenticates requests (OIDC in production), enforces
  RBAC, rate limits and quotas, and stores no application data.

The threat model, the controls (with the tests that verify each one) and
the residual risks are in
[`docs/SECURITY_ASSESSMENT.md`](./docs/SECURITY_ASSESSMENT.md).

In scope:

- Credential leakage through the proxy, logs or error responses.
- SSRF, or any way to make the server call a host outside its configured
  allowlist.
- Authentication or authorization bypass, including bypassing rate limits
  or quotas.
- Prompt-injection paths that produce plans bypassing the sanitizer,
  executor validation or the approval gate.
- XSS or unsafe HTML rendering in the canvas or panels.
- Workspace integrity bugs: corruption that is not detected, or data loss
  that is not reported.

Out of scope:

- Issues that require the attacker to already control the user's machine
  or browser profile.
- Issues in upstream AI providers (report those to the provider).
- Behaviour of unsupported or forked builds.
- Known residual risks listed in `docs/SECURITY_ASSESSMENT.md` §4 (reports
  that improve on them are still welcome).

## Handling of secrets

- API keys live only in server-side environment variables. The client has
  no key or URL inputs.
- Older versions stored keys typed into Settings in `localStorage`
  (`asx.providers`). Current versions delete that key on startup.
- Server logs redact configured secrets and `Authorization` values.
