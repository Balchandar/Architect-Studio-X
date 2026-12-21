# Workspace Format — `.asx` (schema version 2)

Status: **implemented** (`client/src/lib/workspace/`). Tests:
`client/src/lib/workspace/workspace.test.ts`, `e2e/smoke.mjs`.

An `.asx` file is one UTF-8 JSON document holding one project. The same
document is what the browser keeps in `localStorage`. An exported file is
byte-for-byte the browser's representation, with no lossy conversion.

## 1. Envelope

```jsonc
{
  "format": "architect-studio-x.workspace",   // exact string, required
  "schemaVersion": 2,                          // integer, required
  "projectId": "prj_V1StGXR8_Z5jdHi6",         // stable identity, /^[A-Za-z0-9_-]{6,64}$/
  "createdAt": "2026-12-01T10:00:00.000Z",     // project creation (ISO-8601)
  "savedAt":   "2026-12-21T17:00:00.000Z",     // this save
  "generator": { "app": "architect-studio-x", "version": "0.2.0" },
  "content": { ... },                          // §2
  "integrity": { "algorithm": "sha256", "contentHash": "<64 hex>" }  // §3
}
```

`projectId` is minted once (`prj_` + 16 nanoid characters) and is kept
across saves, exports, imports and machines. **New Project** mints a new
one. Import keeps the file's id.

## 2. Content

| Field | Type | Notes |
|---|---|---|
| `graph` | `ArchitectureGraph` | Source of truth: `services`, `connections`, `constraints`, `decisions`, `metadata` (`name`, `createdAt`, `updatedAt`, `revision`, `regions?`, …). Validated on load: enums, ID pattern, unique IDs, referential integrity of every connection. |
| `versions` | `ArchitectureVersion[]` | Named snapshots (full graph copies). |
| `events` | `ArchitectureEvent[]` | UI activity feed. This is **not** the audit log, and it may be truncated. |
| `adrDrafts` | `ADRDraft[]` | Generated decision-record drafts. |
| `intent` | `IntentState` | Planner intent. Missing fields are filled from defaults, with a warning. |
| `plannerPrompt` | `string` | Last compose-bar text. |
| `audit` | `AuditEvent[]` | Append-only, hash-chained audit events (§5). |

## 3. Integrity

`contentHash = SHA-256(canonicalJSON(content))`.

Canonical JSON sorts object keys lexicographically at every depth, uses
no whitespace, and drops `undefined` members (as `JSON.stringify` does).
Array order is significant.

The checksum is verified **before** any normalization. A single changed
byte in `content` therefore makes the load fail with `checksum-mismatch`.

The checksum detects **accidental** corruption and casual edits. It is not
a signature: anyone can recompute it. Authenticity needs a signature or a
server-held copy (see ENTERPRISE_ADOPTION_ROADMAP.md).

## 4. Loading rules (`parseWorkspace`)

The checks run in this order. Each failure is a typed `WorkspaceError`.
Nothing fails silently.

1. Size ≤ 25 MB, otherwise `too-large`.
2. Valid JSON, otherwise `invalid-json`.
3. Legacy v1 (`version: 1`, no `format`) → migrate (§6).
4. `format` must match, otherwise `unknown-format`.
5. `schemaVersion` greater than 2 → `unsupported-version`, which tells the
   user to upgrade the app. Older files are **never** downgraded or
   truncated.
6. `projectId` and `integrity` must be present, otherwise
   `schema-invalid`.
7. The checksum must match, otherwise `checksum-mismatch`.
8. Structural validation of `content`, otherwise `schema-invalid` with
   details.
9. A broken audit chain is a **warning**, not a load failure. The data
   stays usable and the warning is shown to the user.

## 5. Audit events

```jsonc
{ "seq": 3, "id": "aud_…", "at": "…", "type": "plan.approved",
  "actor": { "type": "user", "id": "local-user" }, "projectId": "prj_…",
  "planId": "plan_…", "mutationIds": ["mut_…"],
  "previousRevision": 4, "newRevision": 5, "beforeHash": "…", "afterHash": "…",
  "decision": "approved", "evidence": { "provider": "demo" },
  "prevHash": "<hash of seq 2>", "hash": "SHA-256(canonicalJSON(event without hash))" }
```

**Event types:**

- `plan.proposed`, `plan.approved`, `plan.rejected`, `plan.conflict`,
  `plan.reverted`
- `graph.mutated`
- `document.created`, `document.replaced`, `document.imported`,
  `document.recovered`
- `version.saved`, `version.restored`

The first event's `prevHash` is 64 zeros.

**Guarantees.** The API is append-only. Any in-chain edit, reorder or
deletion is detectable with `verifyAuditChain`.

**Non-guarantees.** Tail truncation, or a consistent rewrite of the whole
chain by someone with storage access, is **not** detectable locally. Tamper
resistance needs an external anchor, such as a server-side WORM store or
signed checkpoints.

## 6. Migration from v1

The pre-v2 app stored `{version:1, savedAt, graph, versions, events,
adrDrafts, intent, plannerPrompt}` under `localStorage['asx.workspace.v1']`.
`migrateV1` does the following:

- Mints a `projectId` and takes `createdAt` from `graph.metadata.createdAt`.
- Repairs the graph, reporting each repair as a warning:
  - remaps IDs that do not match the ID pattern (and rewrites the edges
    that reference them)
  - replaces unknown enum values with defaults
  - drops edges that point at missing services
  - de-duplicates IDs
- Sets `metadata.revision` to 0 if it is missing, and starts an empty
  audit chain.
- Writes v2 to the primary slot, then deletes the v1 key only **after** the
  v2 write has been verified.

## 7. Browser persistence (`LocalStorageWorkspacePersistence`)

| Key | Purpose |
|---|---|
| `asx.workspace.v2` | primary |
| `asx.workspace.v2.prev` | previous good save (rotated only if the current primary parses) |
| `asx.workspace.v2.backup` | written before **New Project**, and when a different project would overwrite the slot |
| `asx.workspace.v2.quarantine` | first corrupt payload found; never overwritten automatically |
| `asx.workspace.v2.tmp` | staging slot for verified writes |
| `asx.workspace.v1` | legacy; removed after a successful migration |

**Load cascade:** primary → prev → backup → v1. Every slot that fails to
parse is quarantined and reported. Recovering from `prev` restores the
**last good save**, which can be one save older than the corrupt one. The
UI says so, and the recovered state is written back at once.

**Save:**

1. Serialize.
2. Write to `tmp` and read it back.
3. Rotate the old primary to `prev`, but only if it is valid.
4. Write the primary and verify it.
5. Clear `tmp`.

Quota errors come back as `{ok:false, kind:'quota'}` and show in the top
bar as a persistent error. Autosave is not retried in a silent loop.

**Multi-tab:** when another tab writes the primary slot (detected with the
`storage` event), this tab stops autosaving. It shows a "blocked" status
instead of overwriting.

## 8. Compatibility policy

- **Additive fields** (optional members) do not bump `schemaVersion`.
  Readers ignore unknown members inside `content` objects.
- **Breaking changes** (renamed or removed fields, changed semantics) bump
  `schemaVersion`. They ship with a pure `migrateVn` function and
  fixtures.
- Readers refuse **newer** versions explicitly and never guess.
- `generator.version` is informational. Compatibility is decided by
  `schemaVersion` only.

## 9. Git friendliness

Export uses compact JSON by default. `serializeWorkspace(doc, true)` writes
pretty JSON with two-space indentation, which diffs well.

Because the checksum covers *content* and not formatting, a pretty-printed
file and a compact file with the same content verify identically.
