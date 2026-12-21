# Enterprise Adoption Roadmap & Product Evaluation

This document evaluates where Architect Studio X stands for adoption by an
architecture team. It covers what is true today, what blocks adoption, and
the order to remove blockers. It also records one decision that changes the
product philosophy and is therefore **left to the maintainers**.

## 1. Product evaluation (Phase 10)

### Who it is for

Platform and solution architects who need to:

- reason about changes to a system's shape
- get AI proposals they can *review*, not pictures they must trust
- leave a reviewable trail (versions, ADR drafts, audit events)

### What is differentiated

1. **The graph is the artifact.** The graph is typed and validated, it has
   a revision and a semantic hash, and the layout is derived from it.
2. **AI proposes, a human approves.** Plans are dry-run, diffed and
   validated before approval. They are rejected on base conflict, and
   approval is recorded with before and after hashes.
3. **Honest validation.** Every finding says whether it is a fact about
   the model, an assumption or a policy violation, and gives evidence.
4. **Local-first.** It works fully offline with the demo planner. The
   project is a portable, checksummed `.asx` file that can live in Git.

### Adoption friction observed in code

| Friction | Severity | Notes |
|---|---|---|
| Projects live in one browser profile. Sharing means exporting files. | High for teams | Fine for individuals; `.asx` + Git is a workable interim. |
| No in-app sign-in. OIDC needs an auth proxy. | Medium | Standard for internal tools. Documented. |
| No policy distribution UI. Policies are code-installed JSON. | Medium | The framework exists (VALIDATION_FRAMEWORK.md §4). |
| Cost estimate is indicative only. | Low | Labelled honestly. Real pricing needs cloud price APIs. |
| No import from IaC or cloud accounts. | Medium | Users must model by hand or start from templates. |
| One project per browser at a time. | Medium | Multi-project needs a project list over the persistence interface. |

### Adoption path that works **today**

1. An individual architect uses it locally, offline or with a configured
   provider.
2. They export `.asx` to a Git repository, so changes are reviewed in pull
   requests next to ADRs.
3. The team deploys the server with OIDC behind their SSO proxy. That
   gives AI access with quotas and RBAC, and no keys in browsers.
4. The organization installs a validation policy (allowed regions,
   required tags) in their build of the client.

## 2. Phase 6 decision: server-side governance — **stopped and explained**

The brief asks that enterprise authorization be enforced server-side, with
organizations, projects and roles. Here is what is enforced server-side
**today**:

- **Identity:** OIDC JWT verification.
- **Roles:** the RBAC matrix, applied to the only server resources that
  exist, the AI endpoints (`ai:invoke`).
- **Abuse controls:** rate limits and quotas per principal.

The **audit event model** is implemented. Events are structured and
hash-chained, and carry `organizationId`, `projectId`, actor, revisions and
hashes. Today it is stored **in the workspace**.

The rest of the RBAC matrix cannot honestly be enforced server-side yet,
because the server holds no projects. The unenforced permissions are
`project:read`, `project:write`, `plan:approve`, `policy:manage` and
`audit:read`. They are defined, but presenting them as enforced would be a
placeholder security control, which the brief forbids.

Enforcing them requires a **server of record**: projects, plans,
approvals and audit stored server-side, with the browser as a cache. That
**changes the product philosophy**:

- It moves from local-first with optional sync to server-authoritative.
- It adds a database, migrations, backups and multi-tenancy to operations.
- It moves the trust boundary for approvals from the user's machine to the
  service.

I did not make that change unilaterally. The codebase is prepared for it:

- `WorkspacePersistence` is an interface.
- Mutations are deterministic and replayable, with revision preconditions.
  That is exactly what server-side optimistic concurrency needs.
- Audit events already have the server schema.

**Recommended direction, to be decided by the maintainers:** keep
local-first as the default and add an **optional** server persistence
adapter. Teams that opt in get the following, while individuals keep the
offline product unchanged:

- server-enforced project RBAC
- `plan:approve` separation of duties (the proposer cannot approve)
- an audit log anchored in append-only server storage

## 3. Roadmap

IDs are referenced from SECURITY_ASSESSMENT.md and IMPLEMENTATION_STATUS.md.

### G: Governance (needs the §2 decision)

| ID | Item | Depends on | Acceptance criteria |
|---|---|---|---|
| G-1 | In-app OIDC login (Authorization Code + PKCE). Token is held in memory and refreshed silently. | — | Works with no auth proxy. Token is never stored in localStorage. E2E against a test IdP. |
| G-2 | Optional server persistence adapter: `PUT /projects/:id` with `If-Match: <revision>:<hash>`, replaying mutations server-side. | §2 decision | Conflicting writes get 409. Server replay hash equals client hash. `project:read`/`write` enforced, with tests per role. |
| G-3 | Policy distribution: org policy served by the server (`policy:manage` to edit), versioned, recorded in validation reports. | G-2 | The client uses the org policy. The report names the policy version. Editing needs `arch_admin`. |
| G-4 | Server audit log: append-only table plus periodic signed checkpoints. `audit:read` endpoint and export. | G-2 | Truncation is detectable against a checkpoint. Read is role-gated. |
| G-5 | Signed `.asx` exports (org key, detached signature). | G-2 | Import verifies the signature when policy requires it. |
| G-6 | Separation of duties: a plan's proposer cannot approve it when the org policy says so. | G-2 | Server rejects self-approval with 403. Test included. |

### E: Engineering and operations (no philosophy change)

| ID | Item | Acceptance criteria |
|---|---|---|
| E-1 | Multi-project local workspace (project list over `WorkspacePersistence`, IndexedDB adapter for size). | More than 5 MB projects. Switching projects never loses unsaved state. |
| E-2 | Shared rate-limit and quota store (Redis) behind the existing `CounterStore` interface. | Limits hold across replicas (integration test). |
| E-3 | Upgrade vite 6+ and vitest 2+ to clear dev-only advisories. | `npm audit` is clean. All gates pass. |
| E-4 | Pin Actions by SHA. Dependabot. Container image scanning and SBOM. | CI attests SBOM. Scanner gates on high severity. |
| E-5 | Browser render benchmarks (canvas at 500 and 1,000 nodes) to complement the domain benchmarks. | Budgets in TARGET_ARCHITECTURE §8 are measured in CI. |
| E-6 | Code-split the client bundle (591 kB, one chunk). | Initial JS under 300 kB gzip-equivalent target, measured. |

### P: Product capability

| ID | Item |
|---|---|
| P-1 | IaC and cloud import (Terraform state, CloudFormation) into the graph, as proposals through the same approval gate. |
| P-2 | Drift detection: compare the imported runtime graph with the modelled graph. Findings of kind `runtime`. |
| P-3 | ADR lifecycle (proposed → accepted → superseded) linked to plans and versions. |
| P-4 | Pricing-aware cost (provider price APIs, region-aware) replacing the indicative model. |
| P-5 | GitHub integration: open a PR with the `.asx` and generated ADRs on approval. |

### Suggested sequence

1. **E-3** and **E-4**: hygiene.
2. **E-1**: removes the single-project limit.
3. **§2 decision**.
4. If opting in: **G-1**, then **G-2**, then **G-6** and **G-3**, then
   **G-4** and **G-5**.
5. **P-1**, then **P-2**, for the largest product value.
