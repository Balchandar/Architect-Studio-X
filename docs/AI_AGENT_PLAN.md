# AI Agent Plan: tools, context, prompts, MCP

Status: **phase 1 implemented** (see §8); phases 2–4 are proposals.

Decisions (confirmed by the product owner):
1. Positioning: an **AI architecture workspace**, not a code IDE.
2. The agent loop runs in the browser; **the server is the gatekeeper for AI calls**
   (tool catalogue, role gating, quotas, audit).
3. **Internal tools only for now.** No MCP client to external servers (§4.5b is out
   of scope). The `asx-mcp` server (§4.5a) stays a later proposal, not scheduled.

## 1. Positioning decision (needs sign-off)

The request was "make it a real AI-powered IDE". Two readings:

| Reading | What it means | Verdict |
|---|---|---|
| Code IDE (files, terminal, code editing) | Compete with Cursor, Claude Code, Copilot | **Reject.** Changes the product philosophy, crowded market, no advantage over those tools. |
| Agentic architecture workspace | An agent with typed tools over the semantic graph, validation and versions; exposed to code IDEs via MCP | **Recommended.** Builds on the parts that are actually differentiated (graph model, deterministic validation, approval-gated mutations). |

The rest of this plan assumes the second reading. Under the original brief this is a
"stop and explain" point: if a code IDE is really what you want, this plan does not
apply.

## 2. Where we are (*exists today*)

- `lib/ai/planner.ts`: one system prompt, one user prompt (intent plus *all*
  services and connections as JSON), one model call, strict JSON plan parsed
  into `MutationPlan`.
- Plans are never auto-applied: `MutationApprovalModal` → deterministic executor.
- Server `/api/ai/chat` and `/api/ai/ollama`: keys server-side, strict schema,
  messages are `{role: system|user|assistant, content: string}`. **No tool
  calling** is possible through the proxy today.
- Pure, testable graph functions already exist and are the natural tool backends:
  `queries.ts` (blast radius, SPOFs, dependency tree, paths), `summary.ts`,
  `diff.ts`, `validation/engine.ts`.

Limits of the current design:
- The full graph goes into every prompt, so cost grows linearly and large
  workspaces exceed the context window.
- There is no multi-step reasoning: the model can't look things up and then decide.
- There is no conversation history.
- The prompt is unversioned, so you can't tell which prompt produced which plan.

## 3. Target architecture

```
 Browser (local-first; the graph lives here)            Server (keys live here)
 ┌───────────────────────────────────────────┐        ┌──────────────────────┐
 │ Agent loop (max steps, abort, budget)     │ ─────▶ │ /api/ai/chat         │
 │  ├─ Prompt assembler (layered, versioned) │ tools  │  tool schema allow-  │
 │  ├─ Context engine (budget, retrieval,    │ +msgs  │  list, role gating,  │
 │  │   compaction, meter)                   │ ◀───── │  quotas, audit log   │
 │  ├─ Tool registry ──▶ graph/validation    │ tool_  └──────────────────────┘
 │  │   (read tools run locally)             │ calls
 │  └─ propose_* tools ──▶ MutationPlan ──▶ approval modal ──▶ executor
 └───────────────────────────────────────────┘
 asx-mcp (Node CLI, stdio) ── same pure libs over a .asx file ──▶ external agents
```

**Decision: the agent loop runs in the browser.**
- Why: the graph is local-first. Running the loop on the server would mean
  uploading the workspace on every turn and would break offline use with Ollama.
- The server only ever sees model traffic, which it already sees today.
- Trade-off (fact): tool *execution* happens on a client the user controls, so the
  server cannot enforce what a tool does. The server can still enforce:
  - which tools the model is offered, through a server-side allowlist of tool
    names and schemas
  - which roles may be offered write-proposal tools
  - quotas
  - an audit of every tool call the model requested

  For a local-first product that is the honest boundary. Real server-side
  enforcement would need server-held workspaces, which is roadmap item E-2, not
  this plan.

## 4. Components

### 4.1 System tools (built-in tool registry)

One registry, `lib/agent/tools/`. Each tool has: `name`, `description`, JSON Schema
`input`, `kind: read | propose`, a `run(ctx, input)` function, and an output size
cap. No schema library: validators are hand-written, matching `server/src/ai/schema.ts`.

| Tool | Kind | Backend |
|---|---|---|
| `workspace_overview` | read | `summary.ts` + counts by type/region/zone |
| `find_services` | read | name/type/tag/region filter, paged |
| `get_service` | read | one service with its connections |
| `dependencies` | read | `upstream/downstreamDependencies`, `dependencyTree` |
| `blast_radius` | read | `blastRadius` |
| `find_spofs` | read | `detectSPOFs` |
| `run_validation` | read | `validation/engine.ts` (deterministic; findings with rule ids) |
| `explain_rule` | read | validation registry metadata |
| `list_versions` / `diff_versions` | read | version store + `diff.ts` |
| `get_intent` | read | intent store |
| `propose_mutations` | propose | builds a `MutationPlan` through the existing `rawPlanToPlan` sanitiser, **returns it to the approval modal, never applies it** |
| `draft_adr` | propose | ADR draft into the ADR store (already user-reviewed) |

Rules:
- Every tool result is wrapped as untrusted data, because service names and
  descriptions are user-controlled and can carry prompt injection.
- Outputs are capped and paged.
- The agent can never call the executor directly. There is no `apply_*` tool.
- **Keep the tool count small and the schemas tight.** In Claude Code's own context
  meter, MCP tool definitions alone take 11% of context. Every tool definition is
  paid on every call, so the target is about 12 tools and under 3K tokens of
  definitions in total.

### 4.2 Context engine

`lib/agent/context.ts` assembles each request inside a per-model token budget
(stored in `models.ts`).

1. **Pinned:** system prompt, tool definitions, intent, selected node(s), and the
   latest validation findings (ids and titles only).
2. **Graph:** under about 60 services, a compact summary inline. Above that,
   a summary only, and the model pulls detail through `find_services` /
   `get_service`. This replaces "dump the whole graph".
3. **Conversation:** recent turns verbatim. Older turns are compacted into a
   summary message, and tool results older than N turns are replaced by a
   one-line stub.
4. **Meter:** a UI breakdown like the screenshot's, by bucket: system prompt,
   tools, graph, conversation, findings. Token counts are **estimates**
   (≈ chars/4) until the provider returns `usage`, and are labelled as
   estimates in the UI.

### 4.3 System prompts

`lib/agent/prompts/` holds layered, versioned prompt files:
- `core`: identity, the output contract, and the safety rules (data vs
  instructions, propose-only, cite rule ids)
- `mode`: one of *design*, *review*, *explain*, *migrate*
- `workspace`: rendered intent and constraints
- `tools`: generated from the registry

Each assembled prompt carries a content hash. The hash is recorded on every plan
and event-log entry, so a plan can be traced to the exact prompt that produced it.
The current `PLANNER_SYSTEM_PROMPT` becomes the `core + design` pair and stays the
fallback path.

### 4.4 Providers and the server proxy

- Extend `/api/ai/chat` schema:
  - allow `tools`, assistant `tool_calls` and `role: tool` messages
  - tool names must be in a server allowlist, and the schemas must match the
    server's copy (no arbitrary tool definitions from the client)
  - per-message, per-request and tool-count caps
  - `propose_*` tools are offered only to roles with `graph:write`
  - every requested tool call is logged as `ai.tool_call` (name, size, correlation
    id, never contents)
- Do the same for `/api/ai/ollama`. Ollama tool calling depends on the model.
  Detect support, and fall back to today's single-shot JSON planner for models
  without it.
- Mock provider: scripted, deterministic tool-call sequences. This keeps
  offline/demo mode working and makes the agent loop unit-testable.

### 4.5 MCP

**4.5a — ASX as an MCP server (recommended, phase 4).**
- `packages/asx-mcp`: a Node stdio CLI, `asx-mcp --workspace path.asx`.
- It exposes the *read* tools above, implemented with the same pure libraries,
  which are already DOM-free TypeScript.
- Write path: `propose_mutations` writes a pending proposal file next to the
  workspace. The browser app shows it in the approval modal on import. Nothing is
  applied without a human.
- Value: Claude Code, Cursor and similar tools can query the architecture
  ("what breaks if I remove Redis?") while writing code. This is the
  differentiated integration.
- Dependency: `@modelcontextprotocol/sdk`, one runtime dependency, justified by
  the protocol surface; alternatively a hand-written stdio JSON-RPC layer.
  To decide at implementation time.

**4.5b — ASX as an MCP client (needs your decision; not recommended yet).**
Connecting to external MCP servers (cloud inventory, Terraform state, docs)
conflicts with two standing constraints:
- "no arbitrary executable third-party plugins": stdio servers are arbitrary
  processes
- "provider credentials never in the browser": remote MCP servers need tokens

The only compatible design:
- server-side only
- remote HTTP MCP servers on an admin-configured allowlist
- read-only tools only
- results treated as untrusted data
- per-role gating

That is a meaningful security surface. Defer it until 4.1–4.5a are proven.

## 5. Phases

| Phase | Deliverable | Acceptance (must be demonstrated, not claimed) |
|---|---|---|
| 1 | Tool registry with 8 read tools + `propose_mutations`; browser agent loop (max 8 steps, abort, error surfaced); proxy tool-calling support; mock scripted provider; chat thread in the compose area | Unit tests per tool. Loop tests with the mock provider: success, step limit, abort, malformed tool call, unknown tool. Server tests: tool allowlist rejects unknown/altered tools, role gating, caps. E2E: mock agent calls `find_spofs`, then proposes, and the approval modal opens. |
| 2 | Context engine + compaction + context meter | Tests: budget never exceeded for the 500/1000-node perf fixtures, compaction keeps pinned items, and the meter buckets sum to the total. |
| 3 | Layered versioned prompts, modes, prompt hash on plans and events; eval harness (golden tasks: template + request → plan must pass validation and touch only expected ids; injection fixtures in service names) | `npm run eval` runs against the mock provider in CI. Live providers run on demand, and results are reported, not asserted. |
| 4 | `asx-mcp` stdio server | Tested with an MCP inspector client; proposal round-trip via file → approval modal. |
| 5 | (Only if approved) server-side remote MCP client | Separate threat model first. |

Every phase keeps these properties:
- offline mode works (mock and Ollama)
- no mutation applies without approval
- keys stay server-side
- the existing single-shot planner remains as a fallback

## 6. Risks

- **Prompt injection through graph content.** Mitigation: data wrapping, a
  propose-only write path, the sanitiser, and the approval gate. Wrapping alone is
  not a fix; the approval gate is the real control.
- **Cost and loop runaway.** Mitigation: a step cap, a token budget, existing
  server quotas, and a visible meter.
- **Weak tool calling on small local models.** Mitigation: detect support and fall
  back to the single-shot planner.
- **Scope creep toward a code IDE.** Mitigation: section 1.

## 7. Decisions (resolved, see top)

1. Confirm the positioning: an agentic architecture workspace, not a code IDE.
2. Confirm the agent loop runs in the browser, with the server as a gated proxy.
3. Is the MCP **client** (4.5b) in scope at all, given the plugin and credential
   constraints?

## 8. Phase 1: what was built

| Part | Where |
|---|---|
| Server tool catalogue (definitions, kinds, required permission) | `server/src/ai/agentTools.ts` |
| Request validation: tool names only, tool-call transcripts, `tool_call_id` must answer an earlier call, caps | `server/src/ai/schema.ts` |
| Gatekeeping on `/api/ai/chat`: per-tool permission check (403 before any upstream call), definitions expanded server-side, upstream tool calls re-validated against the tools offered in that request, `ai.tool_call` audit (name + size, never arguments) | `server/src/app.ts` |
| Client tool registry: 7 read tools + `propose_mutations`, hand-written validators, result cap | `client/src/lib/agent/tools.ts` |
| Agent loop: max 8 model calls, cancellation, tool errors fed back to the model, one nudge then `no-plan` | `client/src/lib/agent/loop.ts` |
| Initial context: inline graph ≤ 60 services, otherwise overview only | `client/src/lib/agent/context.ts` |
| Provider: agent → single-shot → Demo Planner, each fallback labelled; `mode`, `agentSteps` and prompt hash in provenance | `client/src/lib/ai/openai.ts` |
| Approval dialog lists the tools the agent ran | `MutationApprovalModal.tsx` |

Tests (run, passing):
- server: 11 tests in `server/test/agentTools.test.ts`
- client: 16 tests in `client/src/lib/agent/`, including:
  - a client/server schema contract test
  - a scripted agent whose plan goes through the sanitiser and the executor
  - provider-level tests against the proxy's response shapes

Not done in phase 1, honestly:
- **Ollama is not tool-enabled.** The `/api/ai/ollama` route still rejects tool
  messages, and Ollama plans stay single-shot.
- **The Demo Planner (offline) stays deterministic.** It does not simulate agent
  steps, because that would imply tool results informed a plan they did not.
- **No live-model run in CI.** Behaviour against a real provider has not been
  exercised here: no provider key is available in this environment.
- **No chat thread UI yet.** The agent runs behind the existing compose bar and
  approval flow.
