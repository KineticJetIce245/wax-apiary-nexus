# WAX Apiary neXus — Architecture

Status: **target architecture**. This document states the high-level design:
objects, ownership, flows and principles. Exact rules, defaults, schemas,
algorithms, current implementation gaps, temporary placeholders and open issues
live in [DESIGN-DETAILS.md](DESIGN-DETAILS.md). The detailed public contract is
[CONTRACT.md](CONTRACT.md); [README.md](README.md) is the short overview.

## 1. One sentence

A **LiveHive** is a loaded graph of **bees** connected by **beelines**; its
**PheromoneField** owns all execution state, and the control plane only
delivers input into that field.

WAX is a local coordination runtime, not a replacement agent runtime. Native
harnesses — Codex app-server, DeepSeek Harness/ACP and future harnesses — keep
their native sessions, turns, persistence and approval channels. WAX coordinates
topology, routing, waits, session binding and durable snapshots around them.

## 2. Runtime shape

```text
Control / CLI        waxd control endpoint, clients, delivery entry points
       |
Coordination Fabric  LiveHives, bees, beelines, schedules, dispatch,
       |             snapshots and lifecycle
       |
Session layer        global SessionRegistry, AdapterPool, Workspaces
       |
Adapters             Codex and DSH/ACP adapters: native protocol, prompt
       |             admission, approval bridge and attachment delivery
Native harnesses     native sessions and processes
```

Dependencies point downward: coordination code may use sessions and adapters;
sessions do not know about LiveHives; native harnesses do not know about WAX.
The architecture has one name, **Hive Coordination Fabric** (short form
**Coordination Fabric**). Historical contrast with the **legacy
single-composition runtime** uses that description.

The control plane owns no execution registry. It validates a request, hands it
to a LiveHive/Bee, acknowledges the handoff and forgets the request.

## 3. Core objects

| Object | Meaning |
| --- | --- |
| `LiveHive` | First-class loaded graph: bees, beelines, session bindings, optional schedules and one `PheromoneField`. |
| `Bee` | Execution position: a kind, configuration, I/O declarations, outgoing beelines, optional `RoleLabel`, and session mode. Task bees execute; control bees route or collect. |
| `Value` | Free-form JSON object carried as the unit of work. `message` is the universal text convention and `attachments` is a hint list; other fields are arbitrary. |
| `Pheromone` | `{ value }` only. It has no identity, timestamp, lineage, branch or run handle. |
| `PheromoneField` | The single owner of live runtime state: per-bee receptors and slots, hovers, gather accumulation, counters and per-bee outputs. |
| `Beeline` | Directed, statically configured connection between bees. Condition outcomes are edge labels, not branches or identities. |
| `Spread` | Control bee that emits copies or projected parts to target bees. It is fire-and-forget and keeps no tracking state. |
| `Gather` | Control bee with one receptor and internal batching state. It turns many inputs into packages and is the fan-in point. |
| `BeeBinding` | `{ beeId, sessionId }` association for a bee that needs a native session. |
| `Session` | Native session lease held in the global session registry: harness and routing metadata around a native conversation. |
| `HiveTemplate` | Saved graph plus per-bee default session parameters; optional, not required to create a LiveHive. |
| `Schedule` | Optional saved trigger attached to a LiveHive; not a Bee kind and not an execution identity. |
| `RoleLabel` | Human-readable label only; it never routes or binds. |
| `Dispatch` | An ephemeral graph created for on-demand work; not a persisted LiveHive. |

There is no Agent, Revision, Definition or Actor object. There is no
control-plane Run, Wake or Trace object, no `runId`/`traceId` and no run-history
store. `LiveHiveHost`, `LiveHiveStatus`, `LiveHiveId` and
`CompositionDefinition` are internal engine names, not additional public
objects.

## 4. Delivery and execution

### 4.1 External entry

`trigger` is the generic external delivery entry. It packages input as one
Pheromone and appends a queue entry to the target Bee's receptor. Any loaded Bee
may be the entry Bee; a control bee then applies its own rules to that value.
The request returns after handoff. It creates no run, trace, callback or
queryable request identity.

The external input encoding and CLI/HTTP shapes are a thin surface around the
field, not core object semantics; they are expected to be replaceable. `answer`
is the other delivery: it binds a value to an existing user hover so the same
Pheromone continues. A `Schedule` is a saved trigger that delivers to its target
Bee; it is not a Bee and produces no separate execution identity.

### 4.2 Field ownership and movement

The field owns one receptor and one active slot per Bee. A Bee's awake drain is
self-driven and serial: one active activation per Bee; different Bees may run
concurrently. Pacing, pending slots, hovers and parked activations are field
state, not a host driver loop. Rest is a derived observation — no active,
pending, receptor work, hover or incomplete gather accumulation — never a
delivery completion signal.

A normal beeline moves the same Pheromone object. Only two operations change
cardinality:

- `spread` turns one value into N values by cloning or cleaving;
- `gather` collects inputs and emits a package value.

No other operation invents message identity or lineage. A terminal Bee output
remains available through the field's memory-only last-output cache until
unload; it is not a historical run.

### 4.3 Bees, value flow and control

A Bee definition declares which read paths it requires, which reply paths it
asserts, optional read fallbacks and an optional reply filter. Write-back
merges the accepted reply into the Pheromone value in place; an independent
drop list removes fields after merge. Built-in kinds cover model execution
(`forager`), local argv execution (`worker`), selection (`condition`), bounded
iteration support (`counter`), human waits (`user`), fan-out
(`spread`) and fan-in (`gather`). Exact per-kind defaults and config belong in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md).

A forager sends a prompt template projected from the Value; reading declared
inputs and rendering prompt placeholders are independent concerns. Attachment
meaning belongs to adapters: WAX treats attachments as path/type hints and does
not classify media. A worker runs one program by argv without a shell; it is
not a scripting surface. A `user` Bee parks its Pheromone as a hover until an
answer arrives.

### 4.4 Gather direction

Gather keeps its single input receptor unchanged and owns bounded internal
accumulation:

- `assemble` forms packets/groups from typed inputs, optionally keyed by a
  group value. A full type slot opens another packet for the same key rather
  than discarding the input. Ordinary typed inputs are matched in declaration
  order, first match wins; the reserved `default` type accepts anything not
  matched by an ordinary type.
- `batch` accumulates ordinary typed inputs until a signal input flushes a
  package containing every declared type. The reserved `default` type collects
  unmatched inputs, so a default-only batch behaves as a pure packager.

Incomplete packets/groups and non-empty batch accumulation block Rest. Gather
state is field state and is snapshotted. There are no closed-group tombstones:
completed work leaves no marker that blocks a key forever.

### 4.5 Native execution and approval

Each harness adapter owns native session protocol mechanics. Prompt admission
for WAX-originated work belongs at the adapter boundary: a busy conversation is
a submission concern, not a reason to reject a graph load or bind. Native
approvals are surfaced as runtime Guards. WAX never auto-allows an approval;
the runtime deadline is the single effective deadline and delegates timeout to
the normal cancellation path. ACP owns its session's approval channel
exclusively; ACP sessions are automation-only and offer no GUI or pass-through
approval path.

### 4.6 Sessions and bindings

Sessions form a global registry shared across LiveHives; one LiveHive may mix
harnesses. A binding either names an existing session or creates a fresh one.
`always_fresh` creates a new session per activation without a stable binding;
ordinary fresh creation is per load. `fresh_once` is lazy: loading creates no
session and writes no binding. Its first activation lazily creates a session;
at the first successful native completion (before runtime reply validation and
write-back) the session is written as an ordinary explicit binding in
`live.json`, guarded by a per-graph host promotion gate (deactivated on graph
release, sweep or dispose) and a per-live service generation token (replaced
before new load/migrate), so stale completions are silent no-ops; host-internal
late reloads arm a fresh gate under the current service generation. After that
it is an ordinary explicitly bound forager subject to the same reuse and
project-check rules as any other. Legacy `graph-bindings.json` is never read
or written.

Loading whether a graph exists and waiting for a native reply are independent.
Unloading a graph must not dispose or unsubscribe a forager waiter that is still
awaiting its native receipt. What owns that in-flight waiter, and how late
results are retried, reconciled or routed, is **pending / not implemented
(TODO/TBD)** under redesign; see
[DESIGN-DETAILS.md](DESIGN-DETAILS.md).

### 4.7 Dispatch and ephemeral graphs

Dispatch starts an ephemeral graph for on-demand work, using arbitrary nodes
and graph structure created on the fly rather than a fixed single-forager
shape. It uses the same execution, admission and approval path as any other
graph. Missing session choice is reported as typed binding/configuration
error, not an internal fault.

Typed dispatch validation, non-addressability and Rest/no-future cleanup are
implemented. Arbitrary on-the-fly graph construction and ownerless reply
reception are **pending / not implemented (TODO/TBD)**.

An ephemeral graph carries an `ephemeral` marker only; it needs no additional
silent lifecycle state. It is not externally addressable on any public entry
point, even if an internal identifier exists. Schedules are permitted to
target it. It is destroyed once it is at Rest and has no future scheduled
delivery. Results either flow through the graph or go to a dedicated ownerless
reply receiver pending design for results with no owning caller.

## 5. Persistence and residency

`live.json` is the durable LiveHive topology and explicit bindings; `HiveTemplate`
is a saved graph with session defaults. Honey stores durable field snapshots
and scheduler bookkeeping. The target Honey location is under the LiveHive's
own state directory (`lives/<liveId>/honey/...`); the location and migration of
existing state are **pending / not implemented (TODO/TBD)** and tracked in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md). The current apiaries path remains
temporary.

Honey ownership is fail-closed: incompatible field state is not migrated or
silently discarded, and legacy snapshots are preserved. Per-bee last outputs
are memory-only and disappear on unload. There is no run-record directory and
no persistence of adapter admission queues. A loaded daemon may be idle-unloaded
after a TTL even with active, hovered or partially gathered work; a pending
Guard blocks idle unload. A snapshot is a memory-saving boundary, not an
execution end. Atomic per-file writes do not by themselves make multiple
persisted files a transaction; extreme recovery and cross-file consistency are
not yet defined.

## 6. Failure, recovery and observability

The final error-handling and backpressure design is **not defined**. Deferred
areas include overload policy, freeze/resume, gather timeout, process stop,
crash consistency and uncertain native execution outcomes. The working
principles are: no silent loss, every recorded drop must be observable, no
automatic replay of side-effecting work, and fail closed when state is
uncertain. Current placeholders and the list of deferred decisions are in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md).

Observability is **pending / not implemented (TODO/TBD)** in the default daemon.
The target is that runtime logs and lifecycle events reach an operator-visible
sink and that drop and failure counts can be queried. Logs and events carry
metadata, never prompt, model-output or token bodies; explicit field outputs
use explicit routes. Exact log destinations, formats, counters and query
surfaces remain open.

## 7. Open architecture work

The following items are **pending / not implemented (TODO/TBD)**; their final
mechanics are deliberately not specified here. Exact status, current behavior
and open questions are recorded in [DESIGN-DETAILS.md](DESIGN-DETAILS.md).

- Error handling and extreme recovery, including deferred queue defaults and
  uncertain submission outcomes.
- Ownership of in-flight native waits, unload mechanics, and late-result retry
  and reconciliation.
- In-place topology editing without unload; the current unload/reload migrate
  flow is temporary pending that design.
- Schedule input as a Value template with time-related variables.
- Dispatch arbitrary on-the-fly graph/node construction and ownerless reply
  reception (typed validation, non-addressability and Rest/no-future cleanup
  are implemented).
- Honey layout migration and legacy state handling.
- Observability destinations, counters and query surface.
- Final `HiveTemplate` public shape, plugin-defined Bee kinds, RoleLabel
  injection/final semantics, and optional standardization of the
  adapter-owned non-image attachment manifest.

## 8. Documents

- [README.md](README.md) — short overview and entry surface.
- [ARCHITECTURE.md](ARCHITECTURE.md) — this high-level design.
- [DESIGN-DETAILS.md](DESIGN-DETAILS.md) — exact rules, defaults, schemas,
  implementation status, temporary behavior and open issues.
- [CONTRACT.md](CONTRACT.md) — detailed public contract with implementation
  status markers.
- [AGENTS.md](AGENTS.md) — engineering rules and document conventions.
