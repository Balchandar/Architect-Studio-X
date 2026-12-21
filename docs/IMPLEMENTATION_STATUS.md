# Implementation Status

- Branch: `claude/stoic-einstein-gux2fg`
- Baseline: `ef52c22`
- Findings referenced (P0-SEC-1, …) are defined in
  [PRODUCTION_READINESS_AUDIT.md](./PRODUCTION_READINESS_AUDIT.md).

Every "Result" below is the output of a command that was actually run.
CI results come from GitHub Actions run `50860717082` on commit `dac69f2`:
both jobs succeeded.

## Summary

| Phase | Status | Commit(s) |
|---|---|---|
| 1. Audit + target architecture | Done | `c4fabed` |
| 2. Proxy security | Done (P0-SEC-1…10). In-process limits only (R-1). | `af66398`, `23756d5` |
| 3. Workspace persistence and `.asx` | Done (P0-DATA-1…3, P1-DATA-4, -6 partial) | `9270217` |
| 4. Mutation engine | Done (P0-DOM-1…4, P1-DATA-5) | `a587f92` |
| 5. Validation framework | Done (P0-VAL-1a…e, P1-VAL-2, P1-VAL-3) | `b942e35` |
| 6. Governance / RBAC / audit | **Partial, by decision.** Server-side RBAC covers the resources that exist (AI). The audit model is implemented. Project RBAC needs a server of record: see ENTERPRISE_ADOPTION_ROADMAP §2. | `af66398`, `9270217` |
| 7. AI hardening | Done: timeouts, retry, cancellation, provenance, prompt version, injection delimiting, labelled fallback. The offline demo planner still works (E2E). | `a587f92` |
| 8. Performance | Measured. No optimization was warranted by the numbers. | `dac69f2` |
| 9. Engineering gates | Done: lint → typecheck → unit → server → audit → secret scan → build → E2E, plus a container job. | `0b757b2` |
| 10. Product adoption | Evaluation and roadmap written | this commit |

**Production readiness verdict:**

- **Ready** for local and single-user use, and for a single-replica team
  deployment behind an OIDC auth proxy. The gates pass and the controls
  are tested.
- **Not ready** for multi-tenant, team-of-record use: there is no server
  persistence, project RBAC is unenforced, and limits are per replica.
  See the roadmap.

---

## Phase 1: Audit and target architecture

- **Work:** read every source file and recorded the findings with file,
  impact, remediation and acceptance criteria.
- **Files:** `docs/PRODUCTION_READINESS_AUDIT.md`,
  `docs/TARGET_ARCHITECTURE.md`.
- **Baseline results:**
  - `npm run typecheck`: pass.
  - `npx vitest run` (client): 46/46.
  - `npm run build`: pass, with a 591 kB chunk warning.
  - There was no lint, no server tests and no CI.

## Phase 2: Proxy security

- **Work:**
  - Upstreams come from config only, with a host allowlist that blocks
    metadata and link-local addresses.
  - Strict request schemas reject unknown fields such as `baseURL`.
  - CORS allowlist.
  - OIDC JWT verification (JWKS, RS256/ES256, iss/aud/exp/nbf).
    `AUTH_MODE=none` is loopback-only and refused in production.
  - RBAC matrix.
  - Rate limit per principal and daily quota per channel.
  - Body, message, prompt and token caps.
  - Upstream timeout, size cap and `redirect:'error'`.
  - Classified errors with correlation IDs, and a redacting JSON logger.
  - Security headers and CSP.
  - Config validation with exit code 78.
  - Graceful shutdown. Default bind is `127.0.0.1`.
- **Later fix (`23756d5`):** `TRUST_PROXY=1` was passed to Express as a
  string, which Express reads as an address list. It silently trusted no
  proxy, so per-IP rate limiting collapsed behind a reverse proxy. Hop
  counts are now numbers. The test fails before the fix and passes after.
  The root cause was confirmed directly against Express.
- **Files:**
  - `server/src/{config,app,index,log}.ts`
  - `server/src/security/{auth,rbac,rateLimit,http}.ts`
  - `server/src/ai/{schema,upstream}.ts`
  - `server/.env.example`
  - `server/test/*`
  - `server/tsconfig*.json`
  - client `SettingsModal.tsx`: key and URL inputs removed, legacy keys
    purged.
- **Tests:** `server/test/security.test.ts`, 45 tests. They cover SSRF,
  validation, CORS, OIDC, RBAC, rate limits and quotas, upstream failure
  modes, headers and redaction.
- **Result:** `npm test -w server` → 45 passed.
- **Risks / deferred:**
  - R-1: in-process limits.
  - R-2: login handled by an auth proxy.
  - See SECURITY_ASSESSMENT §4.

## Phase 3: Workspace persistence

- **Work:**
  - `.asx` v2 envelope with projectId, schemaVersion and SHA-256 content
    checksum.
  - Validated parsing with typed errors.
  - v1 migration with reported repairs.
  - Persistence interface with a localStorage adapter: primary, prev,
    backup, quarantine and tmp slots, verified writes, quota errors
    surfaced.
  - Backup before New Project.
  - Multi-tab write blocking.
  - Export and import with tamper rejection.
  - Hash-chained audit log.
- **Files:**
  - `client/src/lib/workspace/{format,codec,migrate,persistence}.ts`
  - `client/src/lib/audit/audit.ts`
  - `client/src/store/{workspaceSession,workspaceStore,auditStore}.ts`
  - `App.tsx`, `TopBar.tsx`, `NewProjectModal.tsx`
  - `lib/persistence/workspace.ts` deleted.
- **Tests:** `workspace.test.ts` (20) and E2E steps 1 and 3–8.
- **Result:** 20/20. The E2E passed (see Phase 9).
- **Deferred:**
  - IndexedDB and multi-project (E-1).
  - Signed exports (G-5).
  - The UI activity feed (`events`) is still capped. The audit log is
    not.

## Phase 4: Mutation engine

- **Work:**
  - IDs are minted at `createMutation`, and timestamps come from
    `mutation.createdAt`. Replay is therefore deterministic.
  - Field, enum and ID-pattern validation and referential integrity are
    checked in the executor.
  - Atomic `commitMutations` with `revision + 1` and before and after
    `semanticHash`.
  - The plan base `{revision, hash}` is enforced on approval (conflict).
  - `verifyReplay`.
  - `update_metadata` action: renaming goes through the executor.
  - Sanitizer dry-run with ID poisoning.
  - More complete diff.
  - Undo and redo keep the revision monotonic.
- **Files:**
  - `client/src/lib/graph/{mutations,schema,integrity,diff}.ts`
  - `client/src/store/graphStore.ts`
  - `client/src/lib/ai/{pipeline,planner}.ts`
  - types and the components listed in commit `a587f92`
- **Tests:** `determinism.test.ts` (49). It covers:
  - SHA-256 against NIST vectors and node:crypto
  - replay, duplicates, missing references, invalid connections
  - partial failure and rollback, out-of-order application, concurrent
    conflict
  - sanitizer collisions
  - a property-based run of 5 seeds × 300 steps
- **Result:** client 95/95 at that commit.

## Phase 5: Validation framework

- **Work:**
  - Rule contract: id, version, category, kind, severity, confidence,
    evidence, remediation and applicability.
  - Registry and JSON policy with no executable plugins.
  - Finding kinds: fact, assumption and policy (runtime is reserved).
  - False-positive fixes for SPOF, WAF, backup, observability and
    single-region.
  - New rules: synchronous cycle, plus the policy rules allowed-regions
    and required-tags.
  - Invented cost baselines removed, and the estimate labelled
    indicative.
  - The UI shows kind, evidence and remediation.
- **Files:**
  - `client/src/lib/validation/{contract,registry,rules,engine}.ts`
  - `lib/insights/derive.ts`
  - `types/insights.ts`
  - `RightPanel.tsx`
- **Tests:** `framework.test.ts` (20), `rules.test.ts` (10, updated),
  `derive.test.ts` (4).
- **Result:** client 137/137. Findings on the five templates and the
  sample were reviewed by hand. No rule errors.

## Phase 6: Governance

- **Done:**
  - Server-side identity (OIDC) and the RBAC matrix, enforced on AI
    endpoints.
  - Per-principal rate limits.
  - Audit event schema with organization, project, actor, revisions and
    hashes, hash-chained and recorded for every plan, approval, revert,
    conflict, import, recovery and version event.
- **Not done, and why:** project-level permissions have no server resource
  to protect. Enforcing them needs server persistence, which changes the
  local-first philosophy. The decision is escalated in
  ENTERPRISE_ADOPTION_ROADMAP §2, and the permissions are not presented as
  enforced.

## Phase 7: AI hardening

- `client/src/lib/ai/transport.ts`:
  - timeout and AbortSignal cancellation
  - retry on 502, 503 and 504 only
  - `X-Request-Id`
  - `PROMPT_VERSION = planner-v2`
- Plans carry `provenance` (provider, model, prompt version, request id,
  `fallbackFrom`).
- Falling back to the demo planner adds a visible warning and is never
  silent. An abort is never converted into a fallback.
- Prompts delimit untrusted graph data. The plan is capped at 40
  mutations.
- LangChain and LangGraph were not introduced.
- Tests: planner and determinism suites.

## Phase 8: Performance (measure first)

Command: `npm run bench -w client`. It uses vitest bench on deterministic
synthetic graphs with 1.5 edges per node. It runs in Node, so browser
rendering is **not** measured (E-5).

Mean time per operation (ms):

| Operation | 100 | 500 | 1,000 | 5,000 services |
|---|---|---|---|---|
| validate (all rules) | 0.06 | 0.47 | 1.62 | 21.2 |
| deriveInsights | 0.08 | 0.70 | 2.12 | 24.4 |
| semanticHash | 0.49 | 2.55 | 5.86 | 29.7 |
| commit 1 mutation (validate, apply, 2 hashes) | 1.00 | 5.11 | 10.96 | 58.5 |
| serialize workspace (hash + JSON) | 0.61 | 3.24 | 6.76 | 41.3 |
| parse + verify workspace | 1.33 | 7.55 | 13.55 | 76.8 |

**Against budgets (TARGET_ARCHITECTURE §8):**

- Validation at 1,000 nodes takes 1.6 ms against a 100 ms budget.
- Commits take ≤ 11 ms at 1,000 nodes.
- Drags are positional and do not commit.

**Conclusion:** no optimization is justified by the data.

Hashing (pure-TS SHA-256) dominates commit cost. If 5k-node graphs become
common, the first candidate is a WebCrypto async hash for persistence
only.

## Phase 9: Engineering gates

- **Work:**
  - ESLint flat config (typescript-eslint, react-hooks). It found and
    fixed 8 errors: unused imports and a useless escape.
  - Root `lint`, `test`, `e2e` and `check` scripts.
  - `e2e/smoke.mjs`: Playwright against the production build served by
    the server.
  - `.github/workflows/ci.yml`.
  - Dockerfile and `.dockerignore`.
  - `.gitleaks.toml`.
  - `npm audit --omit=dev` brought to 0: express, body-parser and
    proxy-addr updates, a `qs` override, the simple query parser, and the
    unused `cors` removed.
- **Results (local):**
  - `npm run lint`: 0 errors, 7 warnings (`no-explicit-any`, by design
    in JSON-parsing code).
  - `npm run typecheck`: pass.
  - `npm test`: client 137 and server 45 pass.
  - `npm run build`: pass.
  - `npm run e2e`: 8/8 steps.
  - gitleaks v8.21.2 over full history: no leaks after allowlisting the
    two fake fixture keys.
  - `npm audit --omit=dev`: 0 vulnerabilities.
- **Results (CI):**
  - Run `50860717082`, job "verify": every step succeeded.
  - Job "container": the image built, the exit-78 check passed and the
    health/SPA check passed.
- **Deferred:**
  - Dev-only advisories in vite 5 and vitest 1 (E-3).
  - Action SHA pinning (E-4).
  - Bundle code-splitting (E-6).

## Phase 10: Product adoption

See ENTERPRISE_ADOPTION_ROADMAP.md: evaluation, friction, the adoption
path that works today, and a sequenced roadmap.

---

## Constraint check

| Constraint | Status |
|---|---|
| No rewrite, no removed features, graph model kept | Kept. The executor is extended; the graph types gained only optional `metadata.revision`. Settings key fields were removed as **decorative**: they were never used, and they stored secrets in plaintext. |
| No unnecessary dependencies | Added dev-only: eslint and its plugins, playwright (pinned). Runtime dependencies were *reduced* (cors removed). |
| No fake auth or placeholder controls | OIDC is real JWKS verification. Unenforceable project permissions are documented as such. |
| Offline mode intact | Demo planner, no-network E2E. |
| Persistence errors never silent | Typed results, UI status, quarantine. |
| No executable plugins; no LangChain or LangGraph | Policy is JSON only. |
| Credentials never in the browser | Server env only; legacy keys purged. |
