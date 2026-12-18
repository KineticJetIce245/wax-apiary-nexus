# WAX Apiary neXus

WAX Apiary neXus is a local coordination runtime for composing native AI
harnesses — Codex app-server, DeepSeek Harness/ACP and future harnesses — into
**LiveHive**s without reimplementing their session logic.

Native harnesses keep their own sessions, execution, persistence and approval
channels. WAX coordinates LiveHives, bees, work routing, waits and durable
snapshots around them. It is not a replacement agent runtime.

The current architecture is the **Hive Coordination Fabric** (short form
**Coordination Fabric**). The earlier design is referred to only historically
as the **legacy single-composition runtime**.

## Shape

```text
waxd
  ├─ ControlServer / CLI        one loopback endpoint, delivery entry points
  ├─ Coordination Fabric        LiveHives, bees, beelines, schedules, dispatch
  │    └─ PheromoneField        field-owned runtime state and output cache
  ├─ Session layer              global SessionRegistry, AdapterPool, Workspaces
  │    └─ Harness adapters      Codex / DSH-ACP protocol, admission, approvals
  └─ Native harnesses           native sessions and processes
```

The control plane delivers into a LiveHive and forgets the request. It keeps no
execution registry, run record or per-request identifier.

## Objects and behavior

- **LiveHive** is a loaded graph of **bees** joined by **beelines**, with
  session bindings and optional saved triggers. A **HiveTemplate** is a
  reusable graph plus per-bee session defaults.
- **Value** is free-form JSON. `message` is the text convention, `attachments`
  is a hint list, and other fields are arbitrary data.
- **Pheromone** is only `{ value }`; it has no id, timestamp or lineage. A
  receptor holds `{ value, enqueuedAt }` queue entries. Normal edges move the
  same Pheromone; only spread and gather change cardinality.
- **PheromoneField** owns all execution state: per-bee FIFO receptors, active
  and paced work, user hovers, gather accumulation, counters and memory-only
  last outputs. Each awake Bee drains itself; there is no global pump.
- **External delivery** enters any loaded Bee; a control Bee applies its own
  rules to the delivered value. Schedules are saved triggers that may target
  any Bee, including control Bees.
- **Bees** read declared inputs, write results back into the Value, and may
  filter replies. Foragers run model prompts through native sessions; workers
  run one argv program without a shell; conditions route; user bees wait for a
  human answer.
- **Spread** fans one value out as clones or projections; **gather** packages
  inputs through assemble or batch, with bounded queues, ordered matching,
  fallbacks and the reserved catch-all `default` type.
- **Attachments** are path/type hints. WAX does not classify media; adapters
  deliver native images and reference text for other hints.
- **Sessions** are native leases in one global registry. Adapters own prompt
  admission and approval ownership; WAX never auto-allows an approval. ACP
  sessions are automation-only and own their approval channel exclusively.
- **Persistence** is `live.json` for topology/bindings and Honey snapshots for
  field and scheduler state. Last outputs are memory-only; no run history is
  kept.
- **Dispatch** runs ephemeral work in an ephemeral graph. It never returns
  model output or a run handle; the graph is not saved as a LiveHive, is not
  externally addressable, and is released at Rest when no future scheduled
  trigger remains.

Exact rules, defaults, schemas, status markers and open questions are in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md). The high-level design is
[ARCHITECTURE.md](ARCHITECTURE.md); the public contract is
[CONTRACT.md](CONTRACT.md).

## Commands

```text
waxd (--harness <codex|dsh> | --harnesses <codex,dsh>) [options]
wax live list|new|load|instantiate|save|unload|inspect|migrate
wax trigger <liveId> <beeId> [--input <text> | --input-json <json> | --input-file <path>]
wax answer <liveId> <beeId> [--input <text> | --input-json <json> | --input-file <path>] [--token <hv_...>]
wax template compose|list
wax dispatch [<input> | --input <text> | --input-json <json> | --input-file <path>] [--harness <codex|dsh>] [--session <sessionId>]
wax guard list|decide <requestId> --decision allow_once|reject_once|cancelled
wax session list|close <sessionId>|sweep
```

The daemon is the only host. Removed commands have no aliases and exit 2.
Detailed CLI flags and HTTP request/response shapes are in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md).

## HTTP surface

```text
POST /lives                     create
POST /lives/load                load or lazy-load
POST /lives/instantiate         instantiate template
POST /lives/trigger             deliver input as one Pheromone
POST /lives/answer              answer a user hover
POST /lives/save                snapshot without releasing
POST /lives/unload              snapshot and release
POST /lives/migrate             replace topology (currently unload/reload)
GET  /lives                     list loaded/unloaded LiveHives
GET  /lives/:id/inspect         status and field outputs
GET  /lives/:id/output          memory-only last outputs
GET  /templates                 list templates
POST /templates                 compose template
POST /dispatch                  submit ephemeral work
GET  /guards                    pending approval requests
POST /guard/decide              decide one approval request
GET  /sessions                  session summaries
POST /sessions/close            close session
POST /sessions/sweep            sweep idle sessions
GET  /health                    health metadata
```

`trigger`, `answer` and `dispatch` acknowledge with `202 { ok: true }` and
return no output, run id or trace id. Observation uses `inspect`, `output` and
the LiveHive's state, not a per-request result route. There is no queue-status
or run-history route. Input encoding as strings or JSON objects is a
replaceable surface convention, not the core object contract.

## Current state

### Implemented

- LiveHive lifecycle, templates, any-Bee schedules, sessions and Guards, with
  Codex and DSH-ACP adapters.
- Spread and bounded gather packets, including reserved `default` matching,
  per-type fallbacks, inspect counts and tombstone-free snapshots.
- Forager prompt/read decoupling, adapter-owned attachment delivery, worker
  argv execution with arbitrary cwd and configurable output limit.
- Runtime pacing and receptor capacity configuration, configurable Guard/host
  wait timeouts, lazy loading when only `live.json` exists, and typed dispatch
  validation.
- Lazy `fresh_once` creation promoted to an ordinary explicit binding in
  `live.json`; legacy `graph-bindings.json` is untouched and unused.
- Ephemeral dispatch graphs that are unaddressable from public surfaces and
  released at Rest with no future scheduled trigger.

### Not implemented / pending

- **Final error handling and recovery (TBD):** activation errors and internal
  drops still follow the temporary error+drop placeholder; backpressure,
  freeze, queue defaults and crash consistency await design.
- **Unload and late-result redesign (H2b/H3/H4, pending/TBD):** detaching
  unload from in-flight native waits and the ownership/retry policy for late
  results are not yet implemented.
- **Dispatch remainder (pending/TBD):** arbitrary on-the-fly graph/node
  construction and the ownerless reply receiver for unowned results.
- **Observability (pending/TBD):** default daemon log/event sinks, log file,
  drop/failure counters and query surface are not wired; `inspect`/`output`
  remain the observable surfaces.
- **Honey layout migration (pending/TBD):** snapshots still live under the
  apiaries path; the target `lives/<liveId>/honey/...` layout and migration of
  existing state are not implemented.
- **In-place topology editing (H11, pending/TBD):** `migrate` remains a
  temporary unload/reload replacement.
- **Schedule input templates (H14, TBD):** schedules still deliver the
  placeholder empty message; time-variable Value templates are undecided.
- **`HiveTemplate` final shape (H13, TBD):** current shape remains provisional.
- **Future Bee concepts (TBD):** plugin-defined Bee kinds and RoleLabel
  injection are not implemented; RoleLabel is currently label-only.
- **Non-image attachment manifest (optional, TBD):** delivery uses
  adapter-owned reference text; a standardized non-image manifest format is
  not fixed by the contract.

Final error handling and other pending designs above are not final guarantees.
See [DESIGN-DETAILS.md](DESIGN-DETAILS.md) for exact rules, current behavior and
open questions.

Local design notes and working logs live outside this repository in `../docs/`.
