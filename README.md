

# Architect Studio X

A visual architecture workspace where you design systems on a canvas,
weigh tradeoffs, and evolve the design over time. The graph underneath
the canvas is typed, deterministic, and the source of truth, AI
proposes structured changes, a deterministic engine validates them, and
nothing touches the graph until you click **Approve**.

![Architect Studio X: start from a template, validate, inspect a service, ask AI for a change, approve it](docs/screenshots/workspace-demo.gif)

- **Visual-first.** The canvas is the product. Panels and JSON are
  projections of the graph.
- **Proposal-gated AI.** AI returns structured mutation plans; you
  review and approve before anything is applied.
- **Deterministic, honest validation.** Versioned rules run as pure
  functions over the graph, never an LLM call. Each finding says whether
  it is a *fact* about the model, an *assumption*, or a *policy*
  violation, and shows its evidence.
- **Local-first and portable.** Runs in your browser and is fully usable
  offline with no API key. Projects export as checksummed `.asx` files
  you can keep in Git.
- **Hardened server.** The optional API server holds provider keys, so
  the browser never does. It enforces an upstream allowlist, OIDC
  authentication, RBAC, rate limits and quotas.

---

## Why it exists

Whiteboards and generic diagram tools lose structure the moment you
close them. Most "AI architecture" tools regenerate the whole picture
each time you ask for a change. Architect Studio X is the in-between:
the canvas is how you think, the typed graph is how the system reasons,
and every change, manual or AI-proposed, flows through one auditable
mutation executor.

Closer to "version control + structured editor for architecture" than
to either a whiteboard or a one-shot generator.

---

## Quickstart

Requirements: Node 20.3+ and npm 9+.

```bash
git clone https://github.com/Balchandar/Architect-Studio-X.git
cd Architect-Studio-X
npm ci
npm run dev
```

The client runs on <http://localhost:5173> and the proxy on
<http://localhost:3001>. No API key is needed, the **Demo Planner**
runs entirely offline and exercises the full Plan → Review → Approve
loop.

---

## Core workflow

```
Intent → Compose → Review → Approve → Apply → Snapshot → Validate
```

1. **Sketch** services on the canvas, or load a starter template.
2. **Compose** a change request in the bottom bar
   (e.g. _"add observability"_).
3. The planner returns a structured mutation plan, never a diagram.
4. The approval modal shows the plan grouped by service, the
   deterministic impact, validation findings it resolves, and any new
   findings it would introduce.
5. **Approve** applies the plan atomically and writes a version
   snapshot. **Reject** discards it.
6. Run **Validate** any time to refresh the right-panel insights.

The canvas, the JSON view, the diff viewer, the ADR drafts, and the
event log are all projections of the typed graph.

---

## How the parts fit together

```mermaid
flowchart LR
    A[Intent<br/><sub>constraints, stack, compliance</sub>] --> B[Compose<br/><sub>bottom bar prompt</sub>]
    B --> C[Mutation Plan<br/><sub>structured JSON, never auto-applied</sub>]
    C --> D{Approval}
    D -- Reject --> X[Discarded<br/><sub>event logged</sub>]
    D -- Approve --> E[Mutation Executor<br/><sub>single writer, atomic</sub>]
    E --> F[(Typed Graph)]
    F --> G[Validation<br/><sub>deterministic rules</sub>]
    F --> H[ADR Drafts]
    F --> I[Version History]
    F --> J[Semantic Diff]
```

The mutation executor (`client/src/lib/graph/mutations.ts`) is the only
path for semantic edits. Manual edits, renames and AI plans all go through
it.

- IDs are minted when a mutation is created, so replay is deterministic.
- Every commit is atomic, increments `metadata.revision`, and records
  before and after semantic hashes.
- An AI plan carries the `{revision, hash}` it was previewed against. If
  the graph changed since then, approval is refused as a conflict rather
  than applied to a graph you didn't review.

Whole-document replacement has its own explicit path (`setGraph`):
templates, version restore, import and New Project. Each is recorded in
the audit log.

---

## Feature summary

| Area       | Capability                                                                              |
| ---------- | --------------------------------------------------------------------------------------- |
| Canvas     | Typed Add menu, dagre auto-layout, undo/redo, fit view, node + edge inspectors          |
| Compose    | Bottom prompt bar with model selector; Enter to send, Shift+Enter for newline           |
| Planner    | Strict-JSON mutation plans; hallucinated IDs sanitized at parse time                    |
| Approval   | Plan grouped by service; deterministic impact, resolved + new findings, planner warnings |
| Validation | 14 versioned rules (incl. 2 opt-in policy rules); fact / assumption / policy findings with evidence |
| ADRs       | Drafts auto-generated from approved plans and from validation runs                      |
| Versioning | Auto-snapshot on approve; semantic diff grouped by service with theme chips             |
| Workspace  | `.asx` export/import (SHA-256 checksum), v1 migration, corruption recovery + quarantine |
| Audit      | Append-only, hash-chained audit events for plans, approvals, imports, restores          |
| History    | 50-deep undo / redo (positional drags excluded)                                         |
| Templates  | Five starters: Healthcare, Commerce, IDP, Fintech, AI Inference                         |
| Theme      | Light default + dark, choice persisted per browser                                      |
| Trust      | `Rule` and `AI` badges on every finding; AI never mutates the graph directly            |

---

## The approval gate

This is the central invariant of the project:

- AI providers return a **structured plan**, never a diagram.
- The plan is dry-run-applied against an in-memory copy of the graph;
  it can only be approved if the apply succeeds.
- Approve / reject / conflict / revert are recorded in the hash-chained
  audit log, together with the plan's provenance (provider, model, prompt
  version) and the before and after revision and hash.
- If the graph changed after the plan was previewed, approval is refused
  (`plan.conflict`).
- Manual edits go through the same mutation executor.

Plans the planner sanitizer drops automatically:

- Mutations that reference IDs not in the current graph (and not
  introduced earlier in the same plan).
- Creates whose ID collides with an existing entity, and every later
  mutation that references the colliding ID. They are never silently
  rebound to the existing entity.
- Mutations that fail a dry run against the simulated graph (invalid
  enums or fields, dangling edges).
- Mutations with unknown actions or malformed payloads.
- `add_service` mutations missing `name` or `type`.

Anything dropped is surfaced as a warning chip on the approval modal.

---

## Validation rules

Deterministic rules with a stable id and version. Full reference:
[`docs/VALIDATION_FRAMEWORK.md`](./docs/VALIDATION_FRAMEWORK.md).

| Kind | Meaning |
| ---- | ------- |
| **fact** | The model explicitly states it (e.g. a datastore declared `exposure=public`). |
| **assumption** | The model can't prove it either way (e.g. no redundancy *modelled* for a critical DB). Lower confidence; verify before acting. |
| **policy** | Violates an organization rule you configured (allowed regions, required tags). Off by default. |

Rules cover:

- **Security:** public datastores, plaintext links, payment integrations
  without mTLS, datastores unencrypted at rest, public internal-tier
  services, and WAF bypass or absence.
- **Reliability:** single region, datastore redundancy, backup paths and
  synchronous dependency cycles.
- **Observability:** whether it is modelled, and coverage of critical
  services.

Organizations tune rules with a JSON policy: enable or disable, override
severity, and set parameters. Executable plugins are deliberately not
supported.

The cost panel is an **indicative** estimate for modelled services only.
It excludes data transfer, storage volume, licensing and discounts.

---

## AI providers

| Option                  | Channel                            | Server env vars                                       |
| ----------------------- | ---------------------------------- | ----------------------------------------------------- |
| Demo Planner (offline)  | Deterministic mock, no network     | -                                                     |
| GPT                     | OpenAI-compatible `/chat`          | `OPENAI_API_KEY`, `OPENAI_BASE_URL?`                  |
| Claude                  | Routed through OpenRouter          | `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL?`          |
| Gemini                  | Routed through OpenRouter          | `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL?`          |
| Ollama (local)          | `/api/chat` against `OLLAMA_BASE_URL` | `OLLAMA_BASE_URL?` (default `http://localhost:11434`) |

Azure OpenAI and other OpenAI-compatible gateways are configured with
`AZURE_OPENAI_*` and `CUSTOM_OPENAI_*`.

Provider keys and upstream URLs come **only** from the server's
environment. The browser never sees a key. A request cannot choose an
upstream URL: any `baseURL` in a request body is rejected, and configured
URLs must be in `PROVIDER_ALLOWED_HOSTS`. **Settings → Models** shows which
channels the server has configured. It has no key fields.

If the selected channel is not configured or fails, the client falls back
to the offline Demo Planner. The plan is clearly labelled as a fallback,
with the reason. Requests time out, can be cancelled, and retry only on
502/503/504.

---

## Repository layout

```
.
├── client/                    React + TypeScript + Vite frontend
│   └── src/
│       ├── components/        canvas, panels, compose bar, layout
│       ├── lib/
│       │   ├── ai/            planner, sanitizer, providers, transport
│       │   ├── audit/         hash-chained audit events
│       │   ├── graph/         mutation executor, schema, integrity (hash), diff, layout
│       │   ├── validation/    rule contract, registry/policy, built-in rules
│       │   └── workspace/     .asx format, codec, migration, persistence
│       ├── perf/              benchmark harness (npm run bench -w client)
│       ├── store/             Zustand stores; graphStore is the only graph writer
│       └── types/
├── server/                    API server: AI proxy, auth, RBAC, limits (stores nothing)
│   ├── src/security/          OIDC verification, RBAC, rate limits, CORS/headers
│   └── test/                  integration + security tests
├── e2e/smoke.mjs              Playwright smoke test against the production build
├── docs/                      audit, architecture, security, format, deployment, roadmap
├── Dockerfile
└── .github/workflows/ci.yml
```

---

## Development

```bash
npm run dev          # client :5173 + server :3001
npm run lint         # ESLint (typescript-eslint, react-hooks)
npm run typecheck    # client + server
npm test             # client unit tests + server integration/security tests
npm run build        # client (vite) + server (tsc)
npm run e2e          # Playwright smoke against the built app (run build first)
npm run check        # lint + typecheck + test + build
npm run bench -w client   # domain performance benchmarks
```

CI (`.github/workflows/ci.yml`) runs these steps on every push and pull
request:

1. lint
2. typecheck
3. client unit tests
4. server integration and security tests
5. `npm audit` (production dependencies gate the build)
6. gitleaks secret scan
7. build
8. E2E

A second job builds the container image. It checks that the image refuses
an unauthenticated production config, and that it serves health and the
SPA.

### Configuring providers

Copy `server/.env.example` to `server/.env`. All settings are documented
there. For example:

```bash
OPENAI_API_KEY=...
OPENROUTER_API_KEY=...
OLLAMA_BASE_URL=http://localhost:11434
```

To deploy for a team (OIDC, reverse proxy, container), see
[`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md).

---

## Documentation

| Document | Contents |
| -------- | -------- |
| [Production readiness audit](./docs/PRODUCTION_READINESS_AUDIT.md) | Findings by severity, with file references |
| [Target architecture](./docs/TARGET_ARCHITECTURE.md) | Invariants, layers, performance budgets |
| [Implementation status](./docs/IMPLEMENTATION_STATUS.md) | What was done per phase, with test and CI results |
| [Security assessment](./docs/SECURITY_ASSESSMENT.md) | Threat model, controls and how each is verified, residual risks |
| [Workspace format](./docs/WORKSPACE_FORMAT.md) | `.asx` specification, migration, recovery |
| [Validation framework](./docs/VALIDATION_FRAMEWORK.md) | Rule contract, finding kinds, policy configuration |
| [Deployment](./docs/DEPLOYMENT.md) | Container, OIDC behind a proxy, operations, backup, upgrade |
| [Enterprise adoption roadmap](./docs/ENTERPRISE_ADOPTION_ROADMAP.md) | Product evaluation, governance decision, sequenced roadmap |

---

## Comparison

A short positioning table, workflow models, not vendor names.

|                  | Traditional diagram tools   | AI diagram generators       | Architect Studio X                                       |
| ---------------- | --------------------------- | --------------------------- | -------------------------------------------------------- |
| Primary artefact | Pixels / shapes             | Generated picture           | Typed graph                                              |
| AI role          | None                        | One-shot full generation    | Structured **mutation plans** over the existing graph    |
| AI authority     | -                           | Often direct                | Proposal-only; human approval required                   |
| Validation       | Manual                      | Manual or none              | Deterministic rule engine                                |
| Versioning       | Snapshot of pixels          | Re-prompts                  | Graph snapshots + semantic diff grouped by service       |
| Auditability     | Limited                     | Limited                     | Hash-chained audit log: plans, approvals, revisions, hashes |

---

## Non-goals

- General-purpose drawing or whiteboarding.
- Autonomous agents that mutate state without approval.
- Replacing IaC, observability, deployment, or runtime systems.
- Real-time multi-user collaboration.
- Plugin marketplace or executable extension system (rules are
  configured with data, not code).
- Compliance certification tooling. Findings describe the *model* and
  never claim compliance.

The project stays focused on architecture reasoning workflows. If
something looks like it pushes toward the list above, it probably
doesn't belong here.

---

## Current limitations

An honest read of what isn't there yet. The full list is in
[`docs/SECURITY_ASSESSMENT.md`](./docs/SECURITY_ASSESSMENT.md) §4 and the
[roadmap](./docs/ENTERPRISE_ADOPTION_ROADMAP.md).

- **Projects live in the browser** (`localStorage`, one active project per
  browser profile). Share and back them up as `.asx` files. There is no
  server-side project storage.
- **Project-level permissions are not enforced server-side.** The server
  enforces identity, roles and quotas for AI use. Project read, write and
  approve permissions need server persistence, which would change the
  local-first design. That decision is pending; see the roadmap §2.
- **No in-app sign-in.** OIDC deployments use an authenticating reverse
  proxy that forwards the bearer token. The server verifies the token
  itself.
- **Rate limits and quotas are per process.** Run a single replica, or
  add gateway limits.
- **Multi-tab:** a second tab that edits the same project blocks
  autosave in the other tab. There is no merge.
- The audit log is tamper-*evident* within the chain, not tamper-proof.
  `.asx` checksums detect corruption but are not signatures.
- The cost estimate is indicative, not pricing-aware.

---

## Contributing

Contributions are welcome, please read [`CONTRIBUTING.md`](./CONTRIBUTING.md)
first. The architectural rules are non-negotiable: the graph stays the
source of truth, validation stays deterministic, and AI proposals stay
gated by the approval modal.

- Bugs and feature requests: open a GitHub issue
- Security: see [`SECURITY.md`](./SECURITY.md)
- Conduct: see [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)

---

## License

Apache License 2.0 — see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
