# Production Readiness Audit — Architect Studio X

Audit baseline: commit `ef52c22` (branch `main` at time of audit).
Method: every source file under `client/src` and `server/src` was read; findings
below cite the file and the behaviour observed in code, not README claims.
Baseline gates at audit time (actually executed):

| Gate | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | pass |
| Unit tests | `cd client && npx vitest run` | 46/46 pass (5 files) |
| Build | `npm run build` | pass (single 591 kB JS chunk, warning) |
| Lint | `npm run lint` | **not configured** (`echo 'no lint configured'`) |
| Server tests | — | **none exist** |
| CI | — | **no `.github/workflows`** |

Remediation status for each finding is tracked in
[`IMPLEMENTATION_STATUS.md`](./IMPLEMENTATION_STATUS.md).

---

## 1. Executive summary

The core idea is implemented more faithfully than most prototypes of this kind:
there is a typed `ArchitectureGraph`, a pure executor (`lib/graph/mutations.ts`),
an approval gate (`store/mutationStore.ts` + `lib/ai/pipeline.ts`), deterministic
validation rules, and a semantic diff. The AI providers really do emit plans,
not graph state.

It is **not production-ready**, for four reasons that are each individually
blocking:

1. **The AI proxy is a credential-exfiltration and SSRF endpoint.** `cors()` with
   no options + a client-controllable `baseURL` means any web page the user
   visits can make the local server send `Authorization: Bearer $OPENAI_API_KEY`
   to an attacker-chosen host (P0-SEC-1).
2. **Mutation replay is not deterministic.** The executor mints IDs with
   `nanoid` and timestamps with `new Date()` *during* application, so the same
   approved plan produces a different graph every time it is applied (P0-DOM-1).
3. **Persistence silently loses data.** A single `localStorage` slot, all write
   errors swallowed, unvalidated deserialization, and "New Project" deletes the
   only copy of the previous project (P0-DATA-1..4).
4. **Several validation rules assert things the graph cannot prove** (SPOF,
   WAF coverage, backups, observability), and the cost panel adds fixed
   $8,450/month of invented line items to every graph (P0-VAL-1, P1-VAL-2).

There is no authentication, no authorization, no audit trail beyond an in-memory
event list capped at 200 entries, no lint, no CI, and no server tests.

## 2. Current architecture (as implemented)

```
Browser (React 18 + Vite + Zustand)                    Node (Express 4)
┌──────────────────────────────────────────────┐       ┌───────────────────────┐
│ components/*  ── projection (React Flow) ──┐ │       │ server/src/index.ts   │
│                                            │ │ /api  │  POST /api/ai/chat    │──▶ OpenAI / OpenRouter /
│ store/graphStore  (graph, undo/redo)  ◀────┘ │──────▶│  POST /api/ai/ollama  │──▶ Azure / custom / Ollama
│ store/mutationStore (pending plan)           │       │  GET  /api/health     │
│ store/versionStore (snapshots + events)      │       └───────────────────────┘
│ store/adrStore, intentStore, insightsStore   │
│ lib/graph/mutations   ← executor (pure)      │
│ lib/ai/{planner,pipeline,providers}          │
│ lib/validation/{engine,rules}                │
│ lib/persistence/workspace → localStorage     │
└──────────────────────────────────────────────┘
```

* **Source of truth:** `ArchitectureGraph` in `graphStore`. React Flow nodes are
  rebuilt from it in `components/canvas/buildFlow.ts`. ✔
* **Write paths into `graphStore.graph`** (verified by grep for `setGraph` and
  `setState`):
  1. `applyMutationToGraph` / `applyPlanToGraph` → executor ✔
  2. `setGraph` — used by template load, New Project, version restore,
     one-step undo (`pipeline.undoLastApply`) — whole-graph replacement, no executor.
  3. `setGraphName` — direct metadata edit, no executor.
  4. `setNodePosition`, `autoLayout`, `pipeline.ts:169 setState(applyLayout(..))`
     — positional, documented as cosmetic.
  5. `App.tsx:37` — `useGraphStore.setState({ graph: snap.graph })` on load,
     unvalidated, does not bump `semanticRev`.
* **AI flow:** `usePlanner` → `provider.plan()` → `parsePlanResponse` →
  `rawPlanToPlan` (sanitizer) → `proposePlan` (pending) → modal shows
  `previewPlan` (dry-run + validation delta) → `approvePending` → executor →
  auto-layout → ADR draft → version snapshot → events. Human approval is
  enforced: nothing calls `applyPlanToGraph` except `approvePending`. ✔
* **Server:** 144 lines, two proxy endpoints, no state.

## 3. Component-level assessment

| Component | Assessment |
|---|---|
| Graph model (`types/graph.ts`) | Clean, typed. No revision, no project ID, no schema version. `ADR` and `Constraint` arrays exist but are never mutated by any action. |
| Executor (`lib/graph/mutations.ts`) | Pure and immutable at the top level; atomic `applyPlan`. Non-deterministic IDs/timestamps; no enum validation; `update_connection` can point an edge at a non-existent node; patch objects are shallow-merged by reference. |
| Graph store | Good separation of semantic vs cosmetic revision (`semanticRev`). Three non-executor semantic write paths. No precondition check between "plan previewed" and "plan approved". |
| Planner/sanitizer | Good: action allowlist, hallucinated-ID dropping, forward references. Bugs: mutates the raw payload in place; an `add_service` whose explicit id collides has its id deleted and later mutations referencing that id are silently re-bound to the **existing** service; references to services removed earlier in the plan are not tracked. No enum/shape validation. |
| Providers | Clean `AIProvider` interface. No request timeout for OpenAI-compatible calls, no cancellation, failures silently fall back to the demo planner (only a warning string records it). No correlation ID, token usage, or prompt version. |
| Approval workflow | Mandatory, single path. Pending plan is not bound to the graph revision it was planned against. |
| Validation (`lib/validation`) | Deterministic, isolated from AI ✔. Rules are bare functions with no ID/version/kind. Several rules over-claim (see §5). Engine swallows rule exceptions to `console.error` only. |
| ADR generation | Deterministic drafts from diff ✔. Drafts capped at 30 and evicted silently. |
| Versions / events | Full-graph snapshot per version, unbounded count; events capped at 200 with silent eviction — not an audit trail. Author hard-coded `'You (local)'`. |
| Semantic diff | Ignores `description`, connection `source`/`target` changes, constraints and decisions. |
| Persistence | One localStorage key, errors swallowed, `as` cast instead of validation, no migration, no export/import, no backup. |
| Server | See §4. |
| Tests | 46 unit tests on pure logic; none on stores, persistence, server, or UI. |
| CI/CD | None. |

## 4. Security vulnerabilities

| ID | Pri | File | Issue | Impact | Remediation | Acceptance criteria |
|---|---|---|---|---|---|---|
| P0-SEC-1 | P0 | `server/src/index.ts` `resolveOpenAIChannel`, `/api/ai/chat` | `baseURL` from the request body overrides the upstream URL **and the server attaches the configured API key** to that request. | Any caller can exfiltrate `OPENAI_API_KEY`/`OPENROUTER_API_KEY`/`AZURE_OPENAI_KEY` by pointing `baseURL` at a host they control. | Remove body-supplied URLs; upstream URLs come from server config only and must match a host allowlist. | Test: request with `baseURL` is rejected (400) and no upstream call is made. |
| P0-SEC-2 | P0 | `server/src/index.ts` `app.use(cors())` | Wildcard CORS on a server that spends credentials. Combined with SEC-1, any website open in the user's browser can drive it (preflight is approved for every origin). | Drive-by key theft / cost abuse from a malicious page. | Explicit origin allowlist; no CORS headers for unknown origins. | Test: disallowed `Origin` gets no `Access-Control-Allow-Origin` and is rejected. |
| P0-SEC-3 | P0 | `/api/ai/ollama` | `baseURL` from request body is fetched server-side with no restriction. | Full SSRF: the server will POST to any internal host (cloud metadata, internal admin APIs) and reflect the upstream body back (`detail: text`). | Ollama URL from server env only; host allowlist; never reflect upstream bodies. | Test: `baseURL: http://169.254.169.254` rejected, no fetch made. |
| P0-SEC-4 | P0 | server | No authentication or authorization on endpoints that spend money. Server binds all interfaces (`app.listen(PORT)`); Vite dev server uses `host: true` and proxies `/api`, so other LAN hosts reach it too. | Anyone on the network can consume provider quota. | Auth middleware (OIDC JWT verification) with a local-only no-auth mode restricted to loopback; default bind `127.0.0.1`; role/permission check server-side. | Tests: missing/invalid token → 401; insufficient role → 403; `AUTH_MODE=none` refused when `NODE_ENV=production`. |
| P0-SEC-5 | P1 | server | No rate limiting, no quotas, no limits on messages count/length or `max_tokens`; 4 MB body limit. | Cost abuse, DoS of upstream quota. | Per-principal rate limit, per-channel daily quotas, payload schema limits, server-enforced token cap, 256 kB body limit. | Tests: N+1th request → 429; oversized body → 413. |
| P0-SEC-6 | P1 | server | No upstream timeout. | Hung sockets accumulate; client waits indefinitely (OpenAI client path has no timeout). | `AbortSignal.timeout` on upstream; client timeout and cancellation. | Test: slow upstream → 504 within configured timeout. |
| P0-SEC-7 | P1 | server | Upstream error bodies and `err.message` are returned to the caller. | Leaks upstream account details/internal hostnames; amplifies SSRF. | Generic error codes + correlation ID; details logged server-side, redacted. | Test: upstream 500 body text absent from response. |
| P1-SEC-8 | P1 | `components/layout/SettingsModal.tsx` | UI collects API keys and stores them **in plaintext localStorage** (`asx.providers`); they are never used. Base URL fields are also never read by any provider. | XSS-reachable secrets with zero functional benefit; misleading UX suggesting keys/URLs are configured. | Remove key and URL inputs; show server-side provider status instead; purge legacy stored keys on load. | `asx.providers` keys purged; no secret input fields in the client. |
| P1-SEC-9 | P1 | server | No security headers, no request logging, no `x-powered-by` removal, no config validation. | Fingerprinting; misconfigurations fail at request time. | Headers, structured redacting logger, validated config at boot (fail fast). | Tests for headers and config errors. |
| P1-SEC-10 | P1 | `lib/ai/planner.ts` | Prompt includes user-controlled names/intent; output is trusted to the sanitizer which does not validate enums or patch fields. | Prompt injection can produce well-formed but semantically wrong patches (e.g. retargeting an edge). Approval gate limits impact. | Strict schema validation of every mutation payload (shared with executor), explicit untrusted-data delimiting in prompts. | Fuzz/property tests: no sanitized plan can create dangling references. |

## 5. Data integrity risks

| ID | Pri | File | Issue | Impact | Remediation | Acceptance criteria |
|---|---|---|---|---|---|---|
| P0-DOM-1 | P0 | `lib/graph/mutations.ts` `ensureServiceShape`/`ensureConnectionShape`/`bumpUpdatedAt` | IDs (`nanoid`) and `updatedAt` (`new Date()`) generated during *application*. | Replaying an approved plan yields different entity IDs; graph hashes can never be compared; later mutations in history can't reference earlier-created entities on replay. | Mint IDs at mutation construction and persist them in the payload; executor rejects id-less creates; executor timestamps from `mutation.createdAt`. | Test: applying the same plan twice to the same base yields byte-identical canonical JSON. |
| P0-DOM-2 | P0 | `mutations.ts` `update_connection`, `update_service` | Patch is shallow-merged without validation: can set `source`/`target` to unknown IDs, set enum fields to arbitrary strings. | Dangling edges; graph states the type system says are impossible. | Validate patches (allowed fields, enum membership, reference integrity). | Tests for each invalid patch class. |
| P0-DOM-3 | P0 | `pipeline.ts` `approvePending` | Plan is applied to whatever the graph is at approval time; no check it still matches the graph it was previewed against. | User edits after preview → the approved diff differs from what was reviewed. | Plan records `baseRevision` + `baseHash`; executor/approval rejects on mismatch. | Test: modify graph after proposal → approval refused with conflict. |
| P0-DOM-4 | P1 | `planner.ts` `sanitizePayloadIds` | Colliding explicit id is deleted, later references silently bind to the pre-existing node; raw payload mutated in place. | AI plan silently wires to the wrong service. | Drop colliding creates and every later mutation referencing that id; clone payloads. | Test covering the collision case. |
| P0-DATA-1 | P0 | `lib/persistence/workspace.ts` | `saveWorkspace` swallows every exception (quota exceeded, serialization). | User keeps working believing state is saved. | Return typed result; surface failures in UI. | Test: quota error surfaces as `ok:false`. |
| P0-DATA-2 | P0 | `workspace.ts loadWorkspace`, `App.tsx:35` | `JSON.parse(raw) as WorkspaceSnapshot` — no structural validation; invalid data is either dropped silently (`return null` → empty workspace, then autosave **overwrites** the stored data) or loaded and crashes components. | Corrupted or partially written storage is destroyed on next autosave. | Validated deserialization; corrupt payload quarantined, backup restored, user told. | Tests: corrupt JSON, wrong shape, checksum mismatch each produce an explicit recoverable error and are never overwritten. |
| P0-DATA-3 | P0 | `NewProjectModal.tsx` `performReset` | `clearWorkspace()` deletes the single persisted project with no backup or export. | One click destroys the previous project irrecoverably (the TopBar confirm only appears when `dirty`, and `dirty` is cleared after every approved plan). | Automatic backup before reset; export/import. | Previous workspace recoverable after New Project. |
| P1-DATA-4 | P1 | persistence | No stable project ID, no schema migration path, no portable format, single project per browser profile. | Not portable; cannot be versioned in Git or shared. | `.asx` v2 format with `projectId`, `schemaVersion`, checksum, migration from v1. | v1 fixtures load; round-trip export/import is lossless. |
| P1-DATA-5 | P1 | `graph/diff.ts` | Diff ignores `description`, connection endpoint changes, constraints, decisions. | Review surface can under-report changes. | Include them. | Tests for each. |
| P1-DATA-6 | P2 | `versionStore` | Events evicted after 200, ADR drafts after 30, versions unbounded full snapshots. | "Audit" history silently truncates; storage grows until quota. | Append-only audit log separate from UI event feed; storage budget reporting; delta/compaction later. | Audit entries never evicted at application level. |

## 6. Validation correctness (false positives)

| ID | Pri | Rule | Over-claim | Remediation |
|---|---|---|---|---|
| P0-VAL-1a | P0 | `rule_databaseSpof` | One `data` node of high criticality ⇒ "is a single point of failure". The model has no replica/HA attribute, so this is unknowable. | Report as **assumption** ("no HA declared"), low confidence. |
| P0-VAL-1b | P0 | `rule_wafBeforeApi` | Only checks a node named `*waf*` exists *somewhere*; does not check traffic passes through it. Conversely flags missing WAF even if gateway has WAF built in. | Fact when an edge from an ingress-side node reaches the gateway without traversing the WAF; assumption when no WAF is modelled. |
| P0-VAL-1c | P0 | `rule_missingBackup` | A `storage` node tagged `backup` silences the rule — no edge to the DB required; absence is stated as a fact. | Assumption unless a backup node is connected to the datastore. |
| P0-VAL-1d | P0 | `rule_missingObservability` | Presence of any observability node silences the rule regardless of what is wired to it. | Split: fact "no observability modelled"; assumption for critical services with `observability !== true` and no edge to an observability node. |
| P0-VAL-1e | P1 | `rule_singleRegion` | Defaults to `'us-east-1'` text for empty sets; ignores `metadata.regions`. | Use declared regions; classify as structural fact about the model. |
| P1-VAL-2 | P1 | `insights/derive.ts estimateCost` | Adds fixed "Data Transfer $3,400", "EC2 / EKS $3,050", "Others $2,000" to every graph, including a one-node graph. | Remove invented baseline; label estimate as heuristic. |
| P1-VAL-3 | P1 | engine | Rules have no stable ID/version/category metadata, no evidence, no remediation, no configurable policy. | Rule contract + registry + policy config (see `VALIDATION_FRAMEWORK.md`). |

## 7. Scalability limitations

* Entire workspace (all version snapshots) serialized to localStorage 400 ms after **any** store change, including node drags (`App.tsx` subscribes to the whole graph store). O(versions × graph) per drag-end.
* `pushHistory` deep-clones the whole graph via `JSON.parse(JSON.stringify())` on every semantic edit (50 entries).
* `previewPlan` / `approvePending` run full validation 2–3 times; several rules are O(S·C) (`rule_paymentMtls` uses `find` inside loops). Acceptable to ~1k nodes but unmeasured.
* `localStorage` quota (~5 MB) caps project size; no detection.
* Server rate limiting/quotas (once added) are in-process; multi-instance deployment requires a shared store.

## 8. Performance bottlenecks (to be measured, not assumed)

No benchmarks exist. Candidates: full-graph persistence per drag; `buildNodes` keyed by a structural key string concatenating every id; validation repeated in preview/approve. Budget targets and a benchmark harness are in `TARGET_ARCHITECTURE.md` §8; optimization should follow measurements.

## 9. Testing gaps

* No tests for: stores, persistence, migration, server, sanitizer collision cases, replay determinism, concurrency/preconditions, UI.
* No E2E, no property-based tests.
* Existing tests assert current (over-claiming) rule behaviour in places.

## 10. Deployment limitations

* `npm start` runs only the API; nothing serves `client/dist` in production. Documented "production server" is the proxy only.
* No Dockerfile, no health/readiness distinction, no config validation, no TLS/reverse-proxy guidance.
* Server binds all interfaces.

## 11. Enterprise adoption blockers

No identity, no RBAC, no multi-project, no server-side persistence, no audit trail, no portable artifact, no policy customization, single-tab only (two tabs overwrite each other's localStorage — last-writer-wins with no detection).

## 12. Technical debt

* Decorative settings (keys/URLs that do nothing) — misleading.
* Mock provider labels (`GPT (mock)` etc.) unused; any real-provider failure silently degrades to the demo planner.
* `applyMutations` (non-atomic) exported alongside atomic `applyPlan`.
* `Constraint`/`ADR` on graph never written by any mutation.
* `semanticRev` is in-memory only.
* No lint; `noUnusedLocals` disabled.

## 13. Prioritized remediation roadmap

**P0 (this iteration)**
1. Proxy security: SEC-1…SEC-7 — config-only upstreams, CORS allowlist, OIDC boundary, RBAC, rate/quota, timeouts, safe errors, headers, logging, config validation, tests.
2. Mutation determinism: DOM-1…DOM-4 — construction-time IDs, deterministic timestamps, patch validation, revision + semantic hash, plan preconditions, replay verification.
3. Workspace integrity: DATA-1…DATA-3 — validated load, explicit errors, quarantine + backup, pre-reset backup.
4. Validation correctness: VAL-1 — finding kinds, rule contract, false-positive fixes.
5. Engineering gates: ESLint, root test script, server tests, CI.

**P1**: `.asx` v2 format + migration + export/import (DATA-4), persistence adapter interface, audit event model, remove decorative secrets (SEC-8), cost estimate honesty (VAL-2), diff completeness (DATA-5), client timeouts/cancellation.

**P2**: Governance (orgs/projects/roles server-side), server-side persistence, policy packs, ADR lifecycle, GitHub integration, multi-tab detection.

**P3**: Drift detection, cloud import, cost-aware analysis, advanced AI capabilities.

Dependencies: (2) precedes audit model (needs hashes/revisions); (3) depends on (2) for hashing utility; governance depends on server persistence and auth boundary from (1).
