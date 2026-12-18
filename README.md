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
  session bindings and an optional saved trigger list. A **HiveTemplate** is a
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
  any Bee in the approved design.
- **Bees** read declared inputs, write results back into the Value, and may
  filter replies. Foragers run model prompts through native sessions; workers
  run one argv program without a shell; conditions route; user bees wait for a
  human answer.
- **Spread** fans one value out as clones or projections; **gather** packages
  inputs through assemble or batch. Gathering has one receptor and bounded
  internal accumulation, including the reserved catch-all `default` type.
- **Sessions** are native leases in one global registry. Adapters own prompt
  admission and approval ownership; WAX never auto-allows an approval. ACP
  sessions are automation-only and own their approval channel exclusively.
- **Persistence** is `live.json` for topology/bindings and Honey snapshots for
  field and scheduler state. Last outputs are memory-only. There is no run
  history store.
- **Dispatch** creates an ephemeral graph for on-demand work. It never returns
  model output or a run handle; ephemeral graphs are not saved as LiveHives,
  are unaddressable from public/HTTP/CLI surfaces, and are released at Rest
  once no future scheduled trigger remains.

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
or run-history route. Inputs as strings or JSON objects are a temporary surface
convention, not the core object contract. Dispatch validation failures (missing
session choice or fresh project, ambiguous fresh harness, empty or
whitespace-only string input) are typed `400 bad-request` rejections before
handoff; after a `202` acceptance, activation failures remain under the current
error+drop placeholder.

## Current state and known gaps

The current code provides the coordination core, one daemon and control
endpoint, Codex and DSH-ACP adapters, LiveHive lifecycle, templates, schedules,
guards, sessions, and dispatch as an ephemeral single-forager graph. Public
`counter` Bees and `live.json` `runtime.minIntervalMs`/per-Bee `minIntervalMs`
(default 500 ms) and `runtime.queueMax` (default 1024) are implemented. Spread
R23 relaxations (empty target sets, duplicate ordered targets, empty cleave
path arrays) and worker cwd freedom without a project directory plus
configurable `worker.config.outputLimitBytes` (default 65536 bytes) are
implemented (M20a2). M20a3 implements schedules targeting any Bee including
control Bees (C1), waxd `--guard-timeout-ms` (default 120000) and
`--max-wait-ms` (default 30000) with matching ControlServer/host options
(both bounded by Node's 2147483647 ms timer limit; C3/D10), and trigger/answer
lazy-load whenever only `live.json` exists with Honey optional (H10).
M20b1 implements the gather config and matching layer: reserved `default`
type (`{ count }` in assemble, `{}` in batch), declaration-order first-hit
matching, whole-Value `default` entries, per-ordinary-type `fallback` maps,
assemble-only `assembleQueueMax` (default 256), batch-only `typeQueueMax`
(default 256), and codec round-trip. M20b2 implements bounded FIFO gather
packet queues (`assembleQueueMax` counts incomplete packets; full slots open
new packets per key; needing a new packet at the bound is a logged typed drop
with existing packets unchanged), `schemaVersion: 2` snapshots without written
tombstones (legacy `tombstones` accepted and ignored on restore), R20 inspect
gather counts (incomplete packets; batch `1` when non-empty), and merged
full-value `lastOutput` for forager/worker write-back including inherited
fields with drops applied. M20b3 implements forager prompt/read decoupling
(R13/R14): built-in forager reads is `[]`, placeholders need not be declared,
present values project as text/JSON, absent paths render empty, fallback
values feed prompts, `serializeValue` uses JSON for non-string-message values,
there is no synthetic attachment prompt, and an empty/whitespace rendered
prompt fails with a typed `ForagerExecutionError` without creating a
conversation or submitting to the Workspace/adapter. M20b3 also implements
the attachment contract (C2/R15/D18/附C2): WAX runtime/forager/user validation
classifies nothing, normalizes every attachment slot to `{ path: string |
null; mediaType?: string }` (non-object slots become `{ path: null }`, present
`mediaType` is stringified), user `image`/`file` modalities require only a
non-empty list, Codex and DSH/ACP adapters deliver native images when they
choose and pass all remaining hints in adapter-owned text reference blocks;
DSH's 25 MiB inline-image cap is removed. `waxd --help`/`-h` prints usage without
starting adapters. M20c1 implements H2's busy part: binding validation and graph
load/restore never reject a busy session; `busy-session` binding issues and
`allowBusySessions` are removed. Busy is handled only at prompt submission
through Workspace/adapter admission: a non-queue adapter raises
`SessionBusyError` (mapped to 409 `session-busy` on synchronous surfaces), while
a queue-capable adapter FIFO-queues. `trigger`/`dispatch` stay delivery-only 202
handoffs; a refused activation is logged/dropped under the current placeholder
policy (final error handling TBD). M20c2 implements H1/D20: `fresh_once` load
creates no session and writes no binding; its first activation lazily creates a
session with ordinary fresh metadata (empty prompts skip before creation).
Promotion happens at the first successful native completion, before runtime
reply validation/write-back/drop; a later write-back failure does not undo it.
It writes `bindings[nodeId] = sessionId` into `live.json`/cache, guarded by the
per-graph host promotion gate (deactivated on explicit unload, TTL sweep,
dispose or rollback) and per-live service generation token (deactivated before
a replacement/new service load or migrate; plain unload keeps it armed so a
host-internal late-result reload gets a fresh active gate and can promote
never-triggered lazy bees, while old generations cannot write into newer
lives). A stale completion is a silent no-op and does not fail the old late
result. It then reuses that session across activations, unloads and reloads as
an ordinary explicit binding.
Project mismatch follows ordinary `wrong-project` validation; the session
harness stays authoritative as for any explicit binding (no LiveHive
wrong-harness check), with no silent replacement. Empty prompts and native
failed/cancelled/unknown outcomes do not promote (the loaded node keeps its
session for retry; reload before success creates fresh and the old session
stays unreferenced until sweep); a promotion persistence failure fails that
activation, commits no output and retries promotion on the next successful
native completion. Legacy
`graph-bindings.json` is never read or written and is left untouched on disk;
the `GraphBindingStore` wiring and class are removed. M20c3 implements the
decided C5 business-error and C5e (1)(3) parts: dispatch validation rejects
missing session choice (`forager 'bee' has no session binding`), fresh missing
project, ambiguous multi-harness fresh missing explicit harness
(`forager 'bee' fresh binding needs an explicit harness`), and empty or
whitespace-only string input as typed `400 bad-request` before handoff, while a
single-harness default still resolves. An accepted dispatch still acknowledges
`202 { ok: true }` with no output or run id. Ephemeral graphs are marked and
exposed through the existing `statusOf(graphId)` read surface with an optional
`ephemeral: true` marker only for ephemeral graphs (normal status output is
unchanged): public
trigger/answer/save/unload/load/new/instantiate/migrate, read inspect/output and
list, HTTP and CLI treat a known `dispatch-<uuid>` id as not-found/not listed,
and no live.json, catalog or Honey entry is created. Schedules may target an
ephemeral graph; destruction waits until the graph is at Rest with no future
scheduled trigger (`at` unfired counts as future, `every` always counts), while
normal graph Rest/Honey behavior is unchanged. The following
approved directions and resolved design details are **not yet implemented**;
DESIGN-DETAILS records their exact status and planned slice where assigned:

- decoupling graph unload from in-flight native waits (H2b/H3/H4
  late-result/unload redesign remains TBD);
- arbitrary on-the-fly ephemeral graph/node dispatch and an ownerless reply
  receiver;
- the approved observability wiring, log file, counters and query surface;
- Honey layout under `lives/<liveId>/honey/...` with migration of existing
  apiaries-path state.

Still **TBD / not defined**: final error handling and extreme recovery
(including some defaults and late-result/unload mechanics), in-place topology
editing, schedule input value templates with time variables, and the detail
level of observability outputs. The final non-image attachment manifest format
is adapter-owned and not fixed. The current temporary behavior must not be read
as a final guarantee. See [DESIGN-DETAILS.md](DESIGN-DETAILS.md) for exact
status, current gaps and open questions.

Local design notes and working logs live outside this repository in `../docs/`.
