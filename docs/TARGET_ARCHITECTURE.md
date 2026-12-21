# Target Architecture — Architect Studio X

This document describes where the system is going and why. It preserves the
existing product invariants; it does not replace the semantic graph, the
executor, or the approval gate. Items are marked **[implemented]**,
**[partial]** or **[planned]**; `IMPLEMENTATION_STATUS.md` is authoritative.

## 1. Invariants (non-negotiable)

1. `ArchitectureGraph` is the source of truth; the canvas is a projection.
2. Every **semantic** change is a `GraphMutation` applied by `lib/graph/mutations.ts`.
3. AI produces `MutationPlan`s only; plans are parsed → schema-validated →
   sanitized → dry-run → validated → shown → applied only after human approval.
4. Replay is deterministic: `apply(base, plan)` is a pure function of its inputs.
5. Validation is deterministic and AI-independent.
6. Provider credentials never reach the browser.
7. Authorization is enforced server-side.
8. Local-first/offline (Demo Planner, browser persistence) keeps working with no server config.

## 2. Domain layer (`client/src/lib`, no React imports)

```
lib/graph/
  mutations.ts   executor: applyMutation / applyPlan (pure, atomic, deterministic)
  schema.ts      enum sets + payload/patch validation shared by executor & sanitizer   [implemented]
  integrity.ts   canonical JSON, sha256, semanticHash, revision helpers                 [implemented]
  diff.ts        semantic diff
lib/validation/
  contract.ts    ValidationRule contract, Finding kinds                                 [implemented]
  registry.ts    versioned rule registry + policy config application                    [implemented]
  rules.ts       built-in rules
lib/workspace/
  format.ts      .asx v2 document type                                                  [implemented]
  codec.ts       serialize / validated deserialize / checksum                           [implemented]
  migrate.ts     v1 → v2                                                                [implemented]
  persistence.ts WorkspacePersistence interface + localStorage adapter                  [implemented]
lib/audit/
  audit.ts       AuditEvent model, hash-chained append-only log                         [implemented]
```

### 2.1 Mutation determinism

* IDs for created entities are minted in `createMutation` (construction time)
  and stored in the payload. The executor **rejects** creates without an id.
* The executor never reads the clock; `metadata.updatedAt` is set from
  `mutation.createdAt`.
* `metadata.revision` (integer) increments once per applied plan / single mutation.
* `semanticHash(graph)` = SHA-256 of canonical JSON of the graph with
  cosmetic fields removed (`position`, `updatedAt`, `revision`).
* `MutationPlan.base = { revision, hash }` is captured when the plan is created
  against a graph. `applyPlan` with `{ enforceBase: true }` rejects a plan whose
  base hash does not match the current graph (optimistic concurrency). The
  approval path always enforces it.
* `ApprovalRecord`/audit events carry `beforeHash` and `afterHash`;
  `verifyReplay(base, plan, expectedHash)` recomputes and compares.

### 2.2 Write paths

| Path | Classification | Mechanism |
|---|---|---|
| Canvas/inspector edits, AI plans | semantic mutation | executor |
| Project rename | semantic mutation | `update_metadata` action (new) |
| Node drag, auto-layout | projection state | `setNodePosition`/`autoLayout`, excluded from semantic hash |
| New project, template, open/import workspace, restore version, undo/redo | **document replacement** | `graphStore.replaceDocument(graph, reason)`; revision continues monotonically; recorded as audit event. Not a mutation: it changes *which* document is open, not the document's content by an edit. |

Undo/redo stay snapshot-based (cheap, already correct) and are document
replacements, which is honest: they are not replayable edits.

## 3. Workspace (`.asx`)

See `WORKSPACE_FORMAT.md`. Single JSON document with `format`, `schemaVersion`,
`projectId`, content and a SHA-256 `integrity.contentHash`. Browser persistence
writes primary + rotating backup slots; a corrupt primary is quarantined, never
overwritten. Export downloads a `.asx` file; import validates, migrates and
verifies before replacing the open document. File System Access API and
server-backed adapters implement the same `WorkspacePersistence` interface **[planned]**.

## 4. Validation framework

See `VALIDATION_FRAMEWORK.md`. Rules declare `id`, `version`, `category`,
`kind` (`fact` | `assumption` | `policy` | `runtime`), default severity,
evidence and remediation. A policy config (JSON) can disable rules, override
severity, and set organization parameters; no third-party executable code.

## 5. Server (`server/src`)

```
config.ts      env parsing + validation, fail fast
app.ts         createApp(config, deps) — testable, injectable fetch & clock
security/
  cors.ts      origin allowlist
  headers.ts   security headers
  auth.ts      AuthProvider: 'none' (loopback/dev only) | 'oidc' (JWT via JWKS)
  rbac.ts      roles → permissions; requirePermission middleware
  rateLimit.ts fixed-window limiter per principal + per-channel daily quota
ai/
  providers.ts channel registry from config; host allowlist; no request overrides
  schema.ts    request validation (messages, model allowlist, token caps)
  proxy.ts     upstream call with timeout, size cap, safe errors
log.ts         JSON logger with secret redaction, correlation IDs
index.ts       boot
```

Production deployment: Express behind a TLS-terminating reverse proxy
(nginx/Caddy/ALB). OIDC tokens are obtained either by a future client login
flow or by an auth proxy (e.g. oauth2-proxy with `--set-authorization-header`)
that forwards `Authorization: Bearer <id_token>`. The server verifies the JWT
itself — it never trusts an unauthenticated identity header.

## 6. Governance (P2) [planned]

Roles: `org_admin`, `arch_admin`, `architect`, `reviewer`, `contributor`,
`viewer`. Permission matrix lives in `server/src/security/rbac.ts` and is the
single enforcement point. Today the only protected resource is AI invocation
(`ai:invoke`). When server-side projects exist, each route declares a
permission; the browser never decides authorization. Multi-user review
requires server persistence of plans and approvals (plan → review → approve
with separation of duties: proposer ≠ approver for `reviewer`-gated projects).

## 7. AI orchestration

Keep the `AIProvider` interface; no orchestration framework. Additions:
request timeout + `AbortSignal` cancellation, bounded retry on 429/5xx only,
explicit fallback disclosure (plan marked `fallbackFrom`), prompt version
constant embedded in plan metadata, correlation ID from server, token usage
returned by the proxy. Untrusted text (service names, intent) is passed as
JSON data inside a delimited block; the system prompt instructs the model to
treat it as data. Defence-in-depth is the sanitizer + approval gate, not the prompt.

## 8. Performance budgets [measured — see IMPLEMENTATION_STATUS.md Phase 8]

| Graph | Budget |
|---|---|
| 100 nodes | drag at 60 fps; validate < 10 ms |
| 500 nodes | validate < 50 ms; plan preview < 150 ms |
| 1,000 nodes | initial render < 1 s; validate < 100 ms |
| Persistence | no full-workspace serialization on drag; debounced on semantic change only |

Domain operations are benchmarked by `npm run bench -w client`, which runs on generated graphs. At 1,000 nodes, validation takes about 1.6 ms and a commit about 11 ms, so no optimization is warranted yet. Browser render budgets are not yet measured (roadmap E-5).

## 9. What we deliberately do not add

No microservices, no message bus, no database until server persistence is
actually built, no LangChain/LangGraph, no executable plugins, no CRDT
collaboration (single-writer is intentional).
