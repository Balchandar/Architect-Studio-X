# Validation Framework

Status: **implemented** (`client/src/lib/validation/`).

Tests:

- `client/src/lib/validation/framework.test.ts`: contract, registry, policy
  and false-positive cases
- `client/src/lib/validation/rules.test.ts`
- `client/src/lib/insights/derive.test.ts`

Validation is deterministic and pure: the same graph and policy always give
the same findings. It never calls an AI model.

## 1. Finding kinds: what a finding claims

| Kind | Meaning | Example |
|---|---|---|
| **fact** | A property the model states explicitly. True of the *model*. It is only true of the real system if the model is accurate. | `exposure = public` on a database |
| **assumption** | The model lacks the information to decide. The finding says what it could not verify. Lower confidence, usually `suggestion` severity. | "No redundancy is modelled for Orders DB". The graph has no HA attribute, so absence of a replica is not proof of a SPOF. |
| **policy** | A violation of an organization rule that was explicitly configured. | Service in `ap-south-1` when policy allows only `eu-*` |
| **runtime** | Derived from telemetry or deployed state. | *Reserved: no runtime source exists yet.* |

The UI shows a badge for non-fact kinds. When a finding is expanded it also
shows the rule id and version, the evidence and the remediation.

Wording rule: facts describe the **model** ("is declared", "is modelled").
Assumptions say "not modelled" or "cannot verify". No rule claims
compliance.

## 2. Rule contract (`contract.ts`)

```ts
interface ValidationRule {
  id: string;              // /^[a-z]+(\.[a-z0-9-]+)+$/, e.g. "security.plaintext-link"
  version: number;         // bump whenever behaviour changes
  category: 'security' | 'reliability' | 'observability' | 'cost' | 'data-governance' | 'cloud' | 'architecture';
  kind: 'fact' | 'assumption' | 'policy' | 'runtime';   // default; a finding may override
  defaultSeverity: Severity;
  confidence: 'low' | 'medium' | 'high';
  title: string; description: string; remediation: string;
  defaultParams?: Record<string, unknown>;
  enabledByDefault?: boolean;                 // policy rules: false
  appliesTo?(ctx): boolean;                   // "skipped" vs "ran with 0 findings"
  evaluate(ctx: { graph, index, params }): RuleFinding[];
}
interface RuleFinding {
  id: string;              // stable across runs (used for resolved/new deltas)
  title: string; detail: string;
  affectedNodeIds?: string[];
  evidence: string[];      // concrete model facts, e.g. "db.exposure = public"
  kind?/severity?/confidence?/remediation?   // per-finding overrides
}
```

`ctx.index` is a pre-built adjacency index (`byId`, `out`, `in`). Rules are
O(S + C) apart from the documented BFS and DFS rules.

## 3. Registry and execution (`registry.ts`, `engine.ts`)

`RuleRegistry.register` rejects:

- malformed ids
- duplicate ids
- versions that are not positive integers

`runRules(graph, registry, policy)` returns a `ValidationReport`:

- `findings: Insight[]`: each finding carries `ruleId`, `ruleVersion`,
  `findingKind`, `evidence` and `remediation`.
- `runs: RuleRun[]`: one entry per rule, with status `ran`, `skipped`,
  `disabled` or `error`.
- A rule that throws is recorded as `error` with its message. It is **not**
  hidden, and it does not abort other rules.
- `policy: {name, version}`: kept as evidence of which policy produced the
  result.

## 4. Policy configuration (no executable plugins)

Organizations customize validation with **data**, not code:

```json
{
  "schemaVersion": 1,
  "name": "acme-baseline",
  "version": "2026.12",
  "rules": {
    "reliability.single-region": { "enabled": false },
    "security.plaintext-link":   { "severity": "warning" },
    "policy.allowed-regions":    { "enabled": true, "params": { "regions": ["eu-west-1", "eu-central-1"] } },
    "policy.required-tags":      { "enabled": true, "params": { "tags": ["owner", "cost-center"], "minCriticality": "high" } }
  }
}
```

`parsePolicy` rejects:

- an unknown `schemaVersion`
- unknown rule ids, so typos are caught rather than silently ignored
- invalid severities
- non-boolean `enabled`
- non-object `params`

A policy rule that is enabled without the parameters it needs is reported
as `skipped`. It never "passes" vacuously.

Policy is applied in code with `setValidationPolicy()`. There is **no UI or
server distribution of policies yet**. That is roadmap item G-3 in
ENTERPRISE_ADOPTION_ROADMAP.md.

**Why no plugins:** third-party executable rules would run inside the page
that holds workspace data. New rule *logic* is contributed as reviewed code
implementing `ValidationRule`, with tests. Configuration covers
per-organization variation.

## 5. Built-in rules

| Rule id (v) | Kind | Default severity | Finding id | Notes |
|---|---|---|---|---|
| `security.public-datastore` (2) | fact | critical | `r.public-db.<svc>` | data, storage or cache with `exposure=public` |
| `security.plaintext-link` (2) | fact | critical | `r.no-tls.<conn>` | `encryption=none` |
| `security.payment-external-mtls` (2) | fact / **assumption** | warning | `r.payment-mtls.<conn>` | Fact if the service is tagged `pay`/`pci`. Assumption if it is identified by name only. |
| `security.datastore-unencrypted-at-rest` (2) | fact | warning | `r.no-rest.<svc>` | Only when `atRest === false` is declared, not when it is unset. |
| `security.public-service-without-edge` (2) | fact | warning | `r.iface.<svc>` | compute or data with `exposure=public` and no `public-facing` tag |
| `security.waf-coverage` (2) | **fact** (bypass) / **assumption** (absent) | warning / suggestion | `r.waf-bypass.<gw>`, `r.no-waf.<gw>` | See §6 |
| `reliability.single-region` (2) | fact | warning | `r.single-region` | Ignores `global` and edge, client and external nodes. Mentions declared but unused `metadata.regions`. |
| `reliability.datastore-redundancy-not-modelled` (2) | **assumption**, low | suggestion | `r.spof.<svc>` | Honours `ha`/`multi-az`/`replicated` tags, `multi-region`, and modelled replica or standby nodes |
| `reliability.backup-not-modelled` (2) | **assumption** | suggestion | `r.no-backup.<svc>` | Needs a *connected* backup, archive or snapshot storage node, or a `backup`/`pitr` tag |
| `reliability.synchronous-cycle` (1) | fact | warning | `r.sync-cycle.<ids>` | DFS over non-async edges; capped at 10 cycles |
| `observability.not-modelled` (2) | fact | warning | `r.missing-obs` | No observability node at all |
| `observability.critical-coverage` (1) | **assumption** | suggestion | `r.obs-coverage.<svc>` | High or critical compute with `observability !== true` and no edge to an observability node |
| `policy.allowed-regions` (1) | policy | critical | `p.region.<svc>` | Off by default. Params: `regions[]`, `includeGlobal` |
| `policy.required-tags` (1) | policy | warning | `p.tags.<svc>` | Off by default. Params: `tags[]`, `minCriticality`. `owner` matches `owner` or `owner:<x>`. |

## 6. False-positive corrections (audit P0-VAL-1)

| Before | After |
|---|---|
| Any high-criticality DB "is a single point of failure" | Assumption, low confidence. Silenced by HA tags, a modelled replica or standby, or multi-region placement. |
| Any node named `*waf*` anywhere silenced the WAF rule. No WAF meant a "missing WAF" statement of fact. | If a WAF is modelled: a BFS from ingress nodes (client, external, public CDN) that does not pass through the WAF. Reaching a public gateway is a **fact** (`r.waf-bypass`) with the path as evidence. If no WAF is modelled, it is an **assumption** (the gateway may provide one). A gateway tagged `waf` counts as covered. |
| Any storage node tagged `backup` silenced backup findings for every DB | The backup node must be connected to that DB, or the DB must carry a `backup`/`pitr` tag. |
| Any observability node silenced observability | Split into "not modelled" (fact) and per-critical-service coverage (assumption). |
| Single-region defaulted its text to `us-east-1` | Uses the actual region. Ignores global services. Notes declared but unused regions. |

## 7. Cost estimate honesty (audit P1-VAL-2)

Before, `estimateCost` added fixed line items to every graph:

- Data Transfer: $3,400
- EC2/EKS: $3,050
- Others: $2,000

A one-node graph therefore cost $8,450 or more. Those items are removed.

The estimate now covers modelled services only, at coarse per-type list
prices. It is labelled `basis: 'indicative'` and lists what it excludes:

- data transfer
- storage volume
- licensing
- support
- discounts

The panel shows this caveat. Static suggestions (`s.replica`,
`s.gateway-cache`) are marked as low-confidence assumptions.

## 8. Adding a rule

1. Implement `ValidationRule` in `rules.ts`, or a new module imported by
   `engine.ts`.
2. Choose the kind honestly. If the model cannot prove the condition, the
   rule is an `assumption`.
3. Every finding needs a stable `id`, at least one `evidence` line, and
   wording about the *model*.
4. Add tests for a positive case, a negative case and at least one
   near-miss false-positive case.
5. Bump `version` whenever the behaviour of an existing rule changes.
