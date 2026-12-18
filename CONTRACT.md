# WAX Apiary neXus — LiveHive Contract

Status: **public contract with implementation markers**. This is the detailed
public contract for the Hive Coordination Fabric. The code baseline is the
`ac60d2d` origin (2026-12-17) plus the M20 implementation commits.
Implemented rules are marked implemented; agreed work not yet implemented is
marked **Pending / not implemented (TODO)** or **TBD**; current workarounds are
marked **Temporary**. Exact internal schemas, algorithms, defaults, error
tables and open items are in
[DESIGN-DETAILS.md](DESIGN-DETAILS.md); the high-level design is
[ARCHITECTURE.md](ARCHITECTURE.md).

Error handling and extreme recovery are not yet defined. The current temporary
drop policy is in §7.5 and DESIGN-DETAILS §13.

## 1. Scope

This contract defines:

- the `live.json` document and LiveHive object model;
- bee kinds and their public configuration;
- spread, gather and beeline behavior;
- sessions, bindings, admission and lifecycle;
- the `PheromoneField` runtime state and write-back;
- save/load/unload, persistence layout and recovery boundaries;
- the control HTTP API and CLI surface.

It does not define native harness wire protocols, a UI, remote multi-tenant
behavior, or a plugin loader.

## 2. `live.json`

`live.json` is keyed by `beeId` for bees/bindings and by `beelineId` for
beelines. It is a complete current-shape document with `schemaVersion: 1`; old
documents carrying removed fields (`branches`, `required`, `combine`, etc.) are
rejected, not migrated. There is no revision field, CAS or lease.

```json
{
  "schemaVersion": 1,
  "liveId": "demo",
  "bees": {
    "plan": {
      "kind": "forager",
      "config": { "connection": "codex", "prompt": "Plan: {{message}}" },
      "reads": ["message"],
      "writes": ["message"],
      "outgoing": ["to-split"]
    },
    "split": {
      "kind": "spread",
      "config": { "strategy": "clone", "targets": ["left", "right"] },
      "outgoing": []
    },
    "left": {
      "kind": "forager",
      "config": { "connection": "codex", "prompt": "{{message}}" },
      "outgoing": ["left-merge"]
    },
    "right": {
      "kind": "forager",
      "config": { "connection": "dsh", "prompt": "{{message}}" },
      "outgoing": ["right-merge"]
    },
    "merge": {
      "kind": "gather",
      "config": {
        "strategy": "assemble",
        "types": {
          "left": {
            "match": { "path": "side", "equals": "left" },
            "count": 1,
            "reads": ["message"]
          },
          "right": {
            "match": { "path": "side", "equals": "right" },
            "count": 1,
            "reads": ["message", "meta.score"]
          },
          "default": { "count": 1 }
        }
      },
      "outgoing": ["to-done"]
    },
    "done": {
      "kind": "forager",
      "config": { "connection": "codex", "prompt": "Write the decision" },
      "outgoing": []
    }
  },
  "beelines": {
    "to-split": { "fromBee": "plan", "toBee": "split" },
    "left-merge": { "fromBee": "left", "toBee": "merge" },
    "right-merge": { "fromBee": "right", "toBee": "merge" },
    "to-done": { "fromBee": "merge", "toBee": "done" }
  },
  "bindings": {
    "plan": "s1",
    "left": "s2",
    "right": "s3",
    "done": "s4"
  }
}
```

- `bees` is a non-empty map keyed by bee id; `bindings` and `beelines` are maps
  keyed by their ids. `outgoing` and beeline sources must agree.
- A control bee (condition/counter/spread/gather/user) may have no binding. A
  bee with no outgoing beeline is terminal.
- Spread has no beelines: its targets live in `config.targets`. Gather has one
  receptor and at most one normal outgoing beeline. Condition has exactly two
  outgoing beelines, `when: "true"` and `when: "false"`. Counter has exactly
  two outgoing beelines, `when: "continue"` and `when: "done"`. Other
  non-spread bees have at most one outgoing beeline and no `when` outcome.
- `live.json` and `HiveTemplate` tolerate unknown top-level fields (they are
  ignored and not preserved); nested objects/schedules/params/config reject
  unknown fields (approved). Honey v2 is strict everywhere and fails closed,
  except the retired gather `tombstones` field accepted only for legacy
  tolerance (ignored without content validation).
- **Runtime fields (M20 A1/A3, implemented):** `live.json` accepts optional
  `runtime: { minIntervalMs?: positive integer, queueMax?: positive integer }`
  with defaults **500** and **1024**, plus optional per-Bee `minIntervalMs`
  overriding the runtime pacing default. Values are positive integers with no
  hard `>= 1000` floor; `runtime` rejects unknown fields.
- The gather shape includes the reserved `default` type shown above
  (**Implemented M20b1** config/matching and **M20b2** packet-queue runtime/
  persistence, see §3.2).
- `liveId` is at most 128 characters and safe as a path segment. `templateId`
  and other public limits follow DESIGN-DETAILS §15.2.
- `HiveTemplate` has `{ schemaVersion: 1, templateId, hive: { bees, beelines },
  defaults: { beeId: SessionParams }, schedules? }`. Its exact public shape is
  **Pending / not implemented (TODO/TBD, H13)**; current code remains
  authoritative until redesigned.

## 3. Bee

```text
Bee = {
  beeId,
  kind,          // forager | worker | condition | counter | spread | gather | user
  config,
  reads?,        // dot paths needed from the value
  writes?,       // dot paths required in the filtered reply
  fallback?,     // static values for missing read paths
  filter?,       // { allow?: dotPath[], deny?: dotPath[] }
  minIntervalMs?,// positive integer; overrides runtime.minIntervalMs
  outgoing: [beelineId],
  roleLabel?,    // comment/label only; max 256
  sessionMode?   // reuse | fresh_once | always_fresh
}
```

- **Value** is a free JSON object. `message` is the universal text convention;
  `attachments` is a hint list `{ path, mediaType? }`. Every other field is
  arbitrary JSON. There is no `kind`/`structured` wrapper.
- **Attachments (C2/R15/D18, implemented M20b3):** WAX runtime, forager and
  user validation do not classify image/audio/file and have no extension
  table. The shared input hint is `AttachmentHint { path: string | null;
  mediaType?: string }`; each adapter decides how to deliver an attachment to
  its model. A malformed entry is normalized and passed to the adapter rather
  than dropped: a non-empty string path stays, every other path becomes `null`;
  a present `mediaType` is stringified with `String(...)`, a missing one stays
  omitted; a non-object entry becomes `{ path: null }` and keeps its slot. A
  non-array attachments field yields no hints on the forager path; user
  validation still rejects non-arrays where an attachment list is required.
  There is no synthetic `"See attached input."` prompt; adapters actually pass
  attachments, including non-image files, via adapter-owned text/reference
  blocks in their input items. The final manifest format is adapter-owned and
  not fixed here; optional standardization of a non-image manifest remains
  pending/TBD. Codex uses native `localImage` when its own mediaType/
  extension rule identifies an image with a usable path and a reference block
  for every other hint. DSH/ACP inlines readable adapter-decided images only
  when prompt capabilities allow images, with no WAX byte cap, and emits a
  reference block for disabled, non-image, unreadable or null-path entries.
- **RoleLabel** is currently label-only: it never routes or binds a session.
  **Pending / not implemented (TODO/TBD):** RoleLabel injection and its final
  semantics beyond this metadata label.
- **Built-in I/O defaults:** forager `reads: []`, `writes: ["message"]`;
  worker `reads: []`, `writes: ["message"]`;
  condition/counter/user/spread/gather `reads: []`, `writes: []`. An instance
  may override either list. **Implemented (M20b3, R14):** forager has no
  built-in `reads`; it does not default to `message` and does not auto-send
  anything.
- **reads (mandatory when declared):** a missing declared path fails activation
  unless `fallback` supplies a static default. `reads` is omitted or empty for
  a gather entry -> entry `{}`. Fallback values are static JSON. Prompt
  placeholders are decoupled from reads (see forager below).
- **writes:** asserts that the filtered reply contains every listed path;
  `null` counts as present; an empty list requires nothing. It is not an
  allowlist.
- **filter:** `allow` keeps paths equal to/under an allow entry, then `deny`
  removes paths equal to/under a deny entry; deny wins. Removed paths are
  logged as paths only, never bodies. Runs before the `writes` check and merge.
- **write-back:** after filter and writes check, deep-merge the whole reply:
  objects recursively merge, arrays/scalars/`null` replace. An independent
  `drop` list is applied after merge; value and drop on the same reply path is
  an error, missing drop path is a logged no-op, array index in drop is a
  config error. `forager`/`worker` accept the `{ value, drop }` result envelope.
- **lastOutput:** field-owned memory-only cache. Forager/worker write it on a
  successful activation with the cloned full resulting Value after filtered
  reply, merge and drop (R11, **implemented M20b2**): fields supplied by input
  are included and dropped paths are excluded. User writes the answered value;
  gather writes its package; condition/counter/spread do not. Not persisted,
  released on unload.
- **sessionMode:**
  - `reuse` (and explicit `bindings`): use the named session; missing or
    mismatched binding is an ordinary binding error;
  - `always_fresh`: new session for every Bee activation, no stable binding
    (**Approved, C4**);
  - ordinary fresh (no binding, omitted mode/imported `always`): new session
    per load, no retained mapping (**Approved, C4**);
  - `fresh_once`: **Implemented (M20c2, H1/D20)** — load creates no session
    and writes no binding. First activation/trigger lazily creates the native
    session with ordinary fresh metadata rules (harness/defaults/project); the
    empty-prompt path still skips before conversation creation. Promotion
    happens at the first successful native completion (adapter reported
    `completed`), before runtime reply validation, filtering, write-back and
    drop; a later reply-validation/write-back failure does not undo promotion.
    It promotes to an ordinary explicitly bound forager by writing
    `bindings[nodeId] = sessionId` into `live.json` (repository save plus
    service cache update), guarded by two memory-only checks: a per-graph host
    promotion gate deactivated when that graph instance is released (explicit
    unload, TTL sweep, dispose or rollback), and a per-live service generation
    token deactivated synchronously before a new load/migrate awaits host load
    (installed only after successful load). Completions from a released or
    superseded graph instance are silent no-ops (no write; old executor result
    still succeeds and the late-result path reloads with current session
    bindings). Plain service unload deactivates the old graph gate but leaves
    the service token armed so a host-internal late-result reload arms a fresh
    graph gate and can promote never-triggered lazy bees; migrate or a newer
    service load invalidates the old token so old late reloads cannot write
    into the newer live. Once bound, `sessionMode` is not treated specially
    and explicit-binding precedence applies. Subsequent activations/loads/
    unloads reuse that session; project mismatch follows ordinary binding
    validation (`wrong-project`), while the session record's harness is
    authoritative as with any explicit binding (`instantiateForagers` passes
    no expected harness context, so the LiveHive path has no wrong-harness
    check), never silent delete/recreate. Empty prompts, native
    failed/cancelled/unknown outcomes and submit errors do not promote: the
    loaded node may keep its lazily created session for retry, reload before
    success creates a fresh one, and the old unbound session remains until
    session sweep. If promotion persistence fails, that activation fails (no
    committed output or write-back), the session stays attached for retry, and
    the next successful native completion retries promotion. No flow reads or
    writes `<daemonDir>/graph-bindings.json`; the old file is left untouched
    on disk. `GraphBindingStore` and its production wiring are removed.
- `counter` is a control Bee with config `{ max: positive integer, step?:
  positive integer }` (`step` defaults to 1) and exactly two outgoing beelines,
  `when: "continue"` and `when: "done"`. Each activation adds `step` to its
  persisted count and branches `done` once `count >= max`, else `continue`.
  Internal loop safety also uses condition plus receptor overflow.
- **Pending / not implemented (TODO/TBD):** plugin-defined Bee kinds beyond
  these built-ins, including their public contract and loader.

### 3.1 Spread config

```text
Spread = { strategy: "clone", targets: BeeId[] | { [BeeId]: JsonValue } }
       | { strategy: "cleave", targets: { [BeeId]: dotPath[] } }
```

- **clone** copies the whole value to each target. Ordered list or map keyed by
  BeeId. Ordered list entries are emitted in order and may repeat a BeeId, one
  copy per entry. **cleave** emits a projection containing only listed dot
  paths for that target; a missing source path is an error and nothing is
  emitted. An empty cleave path array yields an empty part `{}`.
- Targets must exist. A missing target, missing cleave path, or part/target
  mismatch rejects the whole emission.
- **Implemented (R23, M20a2):** empty target sets are allowed (terminal, emit
  nothing, no error), duplicate target BeeIds are allowed in ordered lists
  (each entry emits a copy in order), and an empty cleave path array yields a
  `{}` part. Map form behavior is unchanged.
- A spread has no last output, writes no value, keeps no per-emission tracking
  or rollback state. Target-full behavior is currently **Temporary R9** (drop
  that copy and log, continue other copies); final policy is deferred to error
  handling.

### 3.2 Gather config

```text
Gather = {
  strategy?: "assemble" | "batch",   // default "assemble"
  types: {
    [name]: {
      match?: Rule,                   // ordinary types only; forbidden on "default"
      count?: positive integer,       // assemble ordinary or default max; absent in batch
      reads?: dotPath[],              // ordinary types only
      fallback?: { [dotPath]: JsonValue } // ordinary types only; same as Bee fallback
    }
  },
  groupBy?: dotPath | { code },
  batch?: { signal: Rule },
  typeQueueMax?: positive integer     // batch only; default 256
  assembleQueueMax?: positive integer // assemble only; default 256; bounds incomplete packets
}
```

**Status (M20b2):** the config schema/validation, reserved `default` shapes,
declaration-order first-hit matching, whole-Value `default` entries,
per-ordinary-type `fallback` projection, assemble-only `assembleQueueMax`
(default 256), batch-only `typeQueueMax` (default 256), codec round-trip,
bounded FIFO packet-queue runtime (R1), tombstone removal with shape-tolerant
legacy restore, merged full `lastOutput` (R11) and R20 counts are implemented.
Final rules:

- `types` must be non-empty; type names non-empty. `default` is a reserved
  catch-all name with no matcher, reads or fallback; a `default` type with
  `match` is invalid. Ordinary types are matched in declaration order, **first
  hit wins**; no ambiguity outcome. An input matching no ordinary type goes to
  `default` if configured, whole Value unchanged and no reads projection;
  otherwise it is a typed error and dropped. This matching/default behavior is
  **Implemented (M20b1)**.
- Per-strategy shape (**Implemented M20b1/M20b2**): assemble ordinary types
  require `match` and positive
  `count`; assemble `default` is exactly `{ "count": <positive integer> }`, the
  per-packet maximum optional default slots. If ordinary types exist, default is
  optional and packets emit when all ordinary types reach their counts; a
  `default`-only assemble is a pure packetizer and emits when its default slot
  reaches `count`. Batch ordinary types require `match` and have no `count`;
  batch `default` is exactly `{}` (no count/reads/fallback/groupBy). A
  `default`-only batch is a pure packager: non-signal inputs enter `default`,
  and a signal emits `{ default: [...] }`.
- `reads` projection: omitted/empty -> `{}`; one path -> scalar; several paths
  -> nested object by dot path. Each ordinary type may have optional
  `fallback: { "<dot path>": <JsonValue> }`, the same shape and validation as
  Bee `fallback` (R8, **Implemented M20b1**). A missing read path is filled from its
  fallback value in the projected entry, including `null` as a present value;
  without a fallback it is a typed `GatherInputError` and the input is dropped.
  `default` entries are whole Values and never use reads or fallback.
- **assemble (R1, implemented M20b2):** internal state is an ordered FIFO list
  of incomplete packets/groups. Each incoming entry (ordinary type or
  `default`) joins the oldest packet matching its key when `groupBy` is
  configured (any packet when unkeyed) whose slot for that type still has
  capacity; capacity is the ordinary type's `count` or the `default` slot's
  `count`. If no packet has room, a new packet is appended with empty queues
  for every declared type and the entry's key when keyed. A full type slot in
  the current packet opens a new packet for the same key instead of dropping
  the input; multiple open packets per key are allowed. Optional
  `assembleQueueMax` (positive integer, default **256**, assemble-only) is the
  maximum number of incomplete packets/groups across all keys for that gather.
  If a new packet would be required while `groups.length >= assembleQueueMax`,
  the incoming input is rejected with typed `GatherInputError`, logged and
  dropped, never silently ignored; existing packets are unchanged. Accepting
  an input into an existing packet that still has room does not increase the
  packet count and remains allowed at the bound. `typeQueueMax` does not apply
  to assemble; no `count <= typeQueueMax` rule exists (assemble rejects
  `typeQueueMax`; batch rejects `assembleQueueMax`, both M20b1). `default` is
  an optional slot with required positive `count`: arrival may create a packet,
  ordinary types reaching their counts emit the packet even if default is
  empty/unfilled and emit `[]` for an empty slot; a valid partial default is
  emitted as accumulated, and a further default after the slot fills opens
  another packet subject to the bound. A completed packet emits
  `{ type: [entries], ... }` in declared order and is removed while other
  packets stay open; a completed key can open work again. A default-only
  packet emits when its slot reaches `count`.
- **batch:** `signal` is checked before type matching; a matching input is
  consumed and flushes one package containing every declared type; empty flush
  still emits every declared type as `[]`. `default` collects all unmatched
  inputs (whole Value). A default-only batch is a pure packager: non-signal
  inputs enter `default`; signal emits `{ default: [...] }`. `typeQueueMax`
  remains the per-type bound (default 256), including `default` queue under the
  same per-type rule. Matching, `default` and per-type `fallback` are
  **Implemented M20b1**.
- **No tombstones (D5/O9, implemented M20b2):** completed assemble packets
  leave no closed-key marker. Persisted Honey stays `schemaVersion: 2` with no
  version bump. New `field.json` snapshots never write `tombstones`. Honey v2
  parsing accepts legacy `tombstones` inside persisted gather state (any JSON
  contents, no entry validation) and ignores it; unknown other gather fields
  are still rejected. Restore accepts multiple/duplicate packet keys when
  grouped and multiple unkeyed packets, enforces per-type slot caps and
  `groups.length <= assembleQueueMax`, and rejects completed packets.
- Incomplete packets/groups or non-empty batch queues block Rest.
- `inspect` `gathers` count: assemble incomplete packets/groups (same-key
  multiple count separately, no tombstones); batch non-empty queue set = 1,
  else 0 (R20, **implemented M20b2**).
- Implementation notes (M20b2): all rules above are implemented. Batch accepts
  `default` (a default-only pure packager works), rejects `count` and
  `groupBy`, and bounds its per-type queues including `default` by
  `typeQueueMax`. Gather input errors drop the incoming input and leave other
  gather state unchanged (current temporary policy).

### 3.3 Forager, worker, condition, user

- **Forager (R13/R14, implemented M20b3):** config `{ connection: non-empty
  string, prompt: non-empty string }`.
  - Placeholders are arbitrary simple dot paths with syntax validation only
    (non-empty, dot path, terminated braces); they need not be declared in
    `reads`/`fallback`. Present values project as: string as-is, `null` ->
    `"null"`, numbers/booleans -> `String`, objects/arrays -> JSON. An absent
    path without fallback renders as the empty string.
  - Declared reads remain mandatory: a missing declared read without fallback
    still fails before rendering. Fallback values are patched into the
    activation input and are usable by prompt placeholders.
  - Built-in reads is `[]`; no automatic `message`. The prompt must include
    `{{message}}` to send it. There is no synthetic `"See attached input."`
    prompt.
  - If the rendered prompt is empty or whitespace-only, nothing is sent to the
    adapter, no execution is submitted, and no fresh conversation is created.
    Current error/drop placeholder (until final error handling):
    `WorkspaceForagerExecutor` throws a typed `ForagerExecutionError` with
    state `failed` and static detail `rendered prompt is empty` (no raw prompt
    content in the message), and the runtime records failure/drop under the
    temporary error+drop policy.
  - Whole-value `serializeValue`: a string `message` as-is, otherwise JSON;
    an attachment-only Value renders as JSON preserving structure, not empty
    text.
  - Attachments are delivered separately by adapters (§3 attachments).
- **Worker (R16/R17, implemented M20a2):** config `{ command: non-empty string,
  args?: string[], cwd?: string, timeoutMs?: positive integer,
  outputLimitBytes?: positive integer }`; defaults `args: []`, `cwd: "."`,
  timeout 60 s (60000 ms), per-stream output cap 64 KiB (65536 bytes). Spawning
  is argv-only with `shell: false`. stdout `trimEnd()` -> `{ message }`;
  non-zero exit fails; timeout/output-cap kills the process tree; stderr never
  enters the Value. Kill grace 5 s / taskkill wait 2 s approved. `cwd` may
  point anywhere: relative values resolve against the daemon/process working
  directory, absolute values are allowed, and there is no `projectDirectory`
  containment requirement or `..` rejection. Empty/NUL `cwd` values are
  invalid and the path must exist and be a directory (normal OS errors are
  `WorkerCwdError`); the caller owns path safety. Both `timeoutMs` and
  `outputLimitBytes` are positive integers and apply per stream.
- **Condition:** `{ when: Rule }`, selects `true`/`false` edge, produces no new
  value or last output.
- **User:** `{ modality, prompt, choices? }`, modalities `text`,
  `message`, `choice`, `yes-no`, `image`, `file`; `choice` requires non-empty
  unique choices. Answer validates modality and binds value to hovered
  Pheromone. **Implemented (M20b3):** no media/image classification; public
  names `image` and `file` remain, each validates only that `attachments` is a
  non-empty array (multiple entries accepted), and both map to the same
  normalized attachment hints. `message` keeps a string `message` plus an
  optional `attachments` array (must be an array when present, no upper count
  bound). Malformed entries retain slots via the shared hint normalization
  (`path` -> `null`, present `mediaType` -> `String(...)`).
- **Rules and paths:** simple dot paths only (`[A-Za-z0-9_-]+` segments,
  prototype keys forbidden, indices read-only). A rule is a declarative
  `{ path, equals|oneOf|exists|type }` or trusted local code block `{ code }`
  running with cloned `value` and frozen `helpers.getPath` in `node:vm` with a
  100 ms synchronous timeout, no host globals; vm is not a security boundary.
  Code-rule cloned value is pure (R18). Runtime rule errors drop input under
  temporary policy.

### 3.4 Schedule

A schedule is an optional saved trigger on a LiveHive, not a Bee kind. It
targets a Bee and fires `at` (ISO instant) or `everyMs >= 1000`.

- **Implemented (C1, M20a3):** any Bee may be target, including control Bees;
  the former task-only (`forager`/`worker`/`user`) restriction is removed.
- **Temporary:** current delivery input is `{ message: "" }`.
- **Pending / not implemented (TODO/TBD, H14):** schedule input becomes a Value
  template with time-related variables (current time, time since last
  activation/fire, etc.); exact field names/semantics/first-fire/persistence
  are undecided. Schedule does not produce output or execution identity.

## 4. Beeline

```text
Beeline = { beelineId, fromBee, toBee,
            when?: "true" | "false" | "continue" | "done" }
```

- `beelineId` unique in the LiveHive. `when` is a branch outcome only:
  condition beelines use `true`/`false`, counter beelines use
  `continue`/`done`. Normal edges have no outcome label and there is no
  spread/gather branch. A beeline is static, not session/runtime ownership.

## 5. Session, admission and bindings

- `Session = { sessionId, harness, model?, reasoning?, projectId,
  projectDirectory }` in the global registry. WAX stores routing metadata and
  a native conversation mapping; each harness stays native. A session's
  harness is authoritative; conflicting creation spec is an error.
- One session has at most one active execution. Multiple bees/LiveHives may
  share an explicit session. DSH/ACP adapter owns a per-session in-memory FIFO
  for WAX-originated prompts; DSH source untouched; WAX is low priority and
  waits while user uses session. There is no second WAX admission queue. Codex
  is non-queue: concurrent submission -> 409 `session-busy`. Adapter pending
  state is memory-only, no public queue id, never replayed after restart.
- ACP owns its session's entire approval channel. No unowned approval
  pass-through, no GUI approval, no hook. ACP is automation-only: GUI may
  list/resume a persisted session but cannot receive/answer live approvals. A
  separate send-message ingress may be added later; not an approval channel.
- Busy is a prompt submission concern, not graph load/bind (**implemented
  M20c1, H2 busy part**): binding validation and graph load/restore accept
  busy sessions; the `busy-session` binding issue and `allowBusySessions` are
  removed. A non-queue adapter raises `SessionBusyError` on submission (mapped
  to 409 `session-busy` on synchronous surfaces); a queue-capable adapter
  queues FIFO. `trigger` and `dispatch` remain delivery-only 202 handoffs; a
  refused activation is logged/dropped under the current placeholder policy,
  with final error handling still TBD.
- Decoupling graph loading from a forager waiting for a native receipt is
  **Pending / not implemented (TODO/TBD, H2b/H3/H4)**. Unload/dispose must not
  dispose or unsubscribe an in-flight waiter. Late result would return to the
  loaded/reloaded graph or to the pending ownerless reply receiver. Wait
  ownership, retry policy and unload mechanics are **TBD**; current
  old-executor retention and retry behavior are not approved final rules.
- A native approval is a runtime Guard hover. Runtime deadline is the only
  effective approval deadline; broker fallback timer only protects missed
  notification. Option name is `guardTimeoutMs` on waxd/ControlServer/Host/
  runtime, default **120000 ms**, positive integer at most **2147483647 ms**
  (Node's maximum timer delay); fractional, unsafe and overflow values are
  rejected. Waxd CLI exposes `--guard-timeout-ms <ms>` (implemented M20a3) and
  its value feeds the runtime and broker fallback. Expiry resolves
  cancelled+expired and uses normal cancel path with `approval-timeout`. Guard
  needs later review for error handling.
- Guard decision behavior (approved): unknown id 404; expired decision 409
  `guard-expired`; already settled 409 `conflict`; shutdown cancels all; no
  handler/exception defaults `reject_once` if offered else `cancelled`; never
  auto-allow. Execution mapping: cancelled+approval-timeout -> 409
  `approval-timeout`; other cancelled -> 409 `execution-cancelled`;
  failed/unknown -> 500. Uncertain submit/close/`stop()` unknown-state rules
  are **TBD** with error handling (H8).
- `fresh_once` lazy binding is implemented (M20c2) per §3; graph unload and
  late-result redesign are tracked in DESIGN-DETAILS §9, with H2b/H3/H4
  unload/wait ownership and late-result mechanics remaining **TBD**.

## 6. `PheromoneField` and delivery

- Field owns per-Bee FIFO receptor entries `{ value, enqueuedAt }`, pending,
  active, hover/hoverPheromone, gather state, counters and memory-only
  lastOutputs. Each awake Bee drives its own drain; no field-wide pump, no
  `maxPumps`.
- `trigger` packages input into one Pheromone and appends to the entry Bee's
  receptor. Any loaded Bee may be entry. The control plane returns after handoff
  and owns no run/request record. `answer` binds to existing user hover and
  continues the same Pheromone.
- A Bee with no outgoing beeline is terminal output. Normal edge moves the same
  Pheromone; spread/gather are the only cardinality changes. No message id,
  lineage or run record.
- Rest blocks on active/pending/receptor/hover and gather incomplete
  packets/non-empty batch queues; it is an observation, not delivery completion.
- Pacing `minIntervalMs` (R12, implemented): default **500 ms** through
  `live.json` `runtime.minIntervalMs`, with optional per-Bee `minIntervalMs`
  override; both positive integers and no hard >=1000 floor. There is no
  separate pacing config-file key.
- Receptor `queueMax` default **1024** approved (D2); active/pending excluded.
  Configured through the `live.json` `runtime.queueMax` field (positive
  integer, default 1024; implemented M20 A1/A3). Current overflow policy
  default reject (429 full), optional block outside lock (429 block timeout
  after default 30 s); final defaults/waiter ordering D6/D7 deferred to error
  handling/TBD.
- `queueTtlMs` approved semantics: only receptor waiting entries expire from
  enqueue instant; pending/active never expire (R10). Default D3 deferred/TBD;
  current internal 7 days is not final.
- `settle(maxWaitMs?)` approved R19: observation, not budget/driver; loops over
  running drains and, with bound, pacing timers due inside shared wall-clock
  budget; returns at bound without cancel/drop/replay; without bound ignores
  future pacing. Host option `maxWaitMs` default **30000 ms** (D10); CLI
  exposure is waxd `--max-wait-ms <ms>` (non-negative integer, default 30000,
  max **2147483647 ms**, 0 = no waiting) and ControlServer option `maxWaitMs`
  (implemented M20a3); fractional, unsafe and overflow values are rejected. It
  bounds observation only, not execution.
- `field.json` is snapshot, not event log; contains no run/trace record and no
  lastOutput cache. Restored active waits for its native result and is not
  replayed; user hovers restore; guard hovers do not.
- Idle TTL default 30 min with Honey (configurable) may snapshot/release even
  with active/hover/open gather; pending guard blocks. Inspect/output do not
  refresh TTL.
- `dispatch` is an ephemeral graph (M20c3 decided C5/C5e parts implemented):
  current fixed one-bee graph returns 202 `{ok:true}`, never output/run id,
  not persisted/catalogued. Validation before handoff is typed `400
  bad-request` (missing session choice/project or ambiguous fresh harness,
  empty/whitespace string input); post-handoff activation failures stay under
  the error+drop placeholder. Ephemeral is marked only, not externally
  addressable through any public surface even with a known id, and is destroyed
  at Rest with no future scheduled delivery (scheduler allowed; `at` unfired
  and any `every` count as future). **Pending / not implemented (TODO/TBD):**
  arbitrary node/graph created on the fly and ownerless reply receiver for
  unowned results.

## 7. Save, load, unload and persistence

### 7.1 Documents and layout

- `live.json` is the topology/binding source of truth. `templates/<templateId>
  .json` stores saved templates. Current Honey lives under
  `<stateRoot>/apiaries/<apiary>/compositions/<liveId>/honey/field.json` and
  `scheduler.json`; daemon files under `<daemonDir>` include `sessions.json`,
  `live-catalog.json`, token/info/lock; a legacy `graph-bindings.json` may
  still exist from an older version but is never read or written.
  **Pending / not implemented (TODO/TBD):** target Honey path is
  `<stateRoot>/lives/<liveId>/honey/...`; migration of existing apiaries-path
  state is TBD/open. The current path is a known layout gap, not the target.
  Legacy `graph-bindings.json` is not read or written by any current flow and
  is left untouched on disk for a later owner decision.
- There is no `runs/` directory, run store or durable output history. Last
  output is memory-only. No log file exists in Honey today. Individual files
  are atomic but multiple files are not one transaction.
- Honey v2 strict fail-closed: unknown field/hover kind, bad shape → 409
  `honey-incompatible`; legacy state kept, never migrated or deleted.
  Top-level leniency for live/template approved; subobjects strict. The sole
  shape tolerance is the retired gather `tombstones` field, accepted only for
  legacy v2 states and ignored without validating its contents.
- **No tombstones (final, implemented M20b2):** persisted Honey stays
  `schemaVersion: 2` with no version bump. New `field.json` snapshots never
  write `tombstones`; restore accepts legacy `tombstones` entries inside
  persisted gather state without validating their contents and ignores them;
  no other v2 schema change is introduced.

### 7.2 Load, lazy load, save, unload, migrate

- `load` reads `live.json` + Honey; memory becomes authoritative. Disk changes
  while loaded are ignored until save/unload. Old/incompatible Honey fails
  closed 409 `honey-incompatible`, old state preserved.
- **Lazy load (H10, implemented M20a3):** trigger/answer loads an unloaded
  LiveHive whenever its `live.json` exists. If a Honey snapshot exists it
  restores as before; if no Honey snapshot exists the field starts empty
  (`restoreHoney: false`); an existing incompatible Honey snapshot still fails
  closed. Missing `live.json` remains not-found. Idle-unloaded LiveHive remains
  listed and can be loaded again.
- `save`: settle current work up to host maxWait, snapshot field and scheduler
  to Honey (when configured), then update `live.json`; does not persist last
  output or admission queue. No log file.
- `unload`: snapshot and release field/runtime immediately, stop scheduler,
  keep sessions/catalog, release memory outputs; running native work is
  detached to late-result path. Current executor-retention mechanism is not
  final (§5, DESIGN-DETAILS §9.3); snapshot-failure scope **TBD** H4. Failed
  snapshot keeps graph loaded in current code (not final).
- Idle unload described in §6.
- **Pending / not implemented (TODO/TBD, H11):** in-place topology editing.
  The current `migrate` unload→write new live→load replacement is temporary and
  is not a Honey layout migration. Current rollback only restores old live file,
  not necessarily old loaded graph, and only restores Honey when revision
  unchanged; none of that is final.
- No revision/CAS/lease. Manual file copy is not a supported LiveHive copy.

### 7.3 Observability

Default `waxd` currently drops runtime logs, host cleanup/scheduler events and
request logs (known gap C7). `inspect` and `output` are current observable
surfaces. **Pending / not implemented (TODO/TBD):** wire callbacks/logger to
default daemon, add log file, drop/failed counters and query surface; exact
destinations/formats/counters TBD. Hard rule: logs never contain prompt,
output or token bodies; metadata only. Explicit output uses explicit routes.

### 7.4 Final error-handling status

Final error handling is **not defined**. Backpressure,
freeze/resume, process stop, crash/cross-file consistency, uncertain native
outcomes, gather timeout, final target-full behavior, queue defaults D3/D6/D7
and observability query surface remain deferred/TBD. Do not treat current
behavior as a guarantee for these.

### 7.5 Current temporary drop policy

Until final error handling lands: failed activation clears active, logs (if a
sink exists) and drops that input; same Bee continues next entry, no replay.
Internal move/spread to full receptor drops that copy/item and logs, other
copies continue (R9 approved temporary). Typed gather/rule errors drop only the
incoming input. No freeze, retry or wait. Trigger/answer receptor overflow is
reported to caller 429 before handoff. Default daemon currently discards log
sinks. A restored active whose native process died remains active until later
delivery/operator action (temporary recovery limit). See DESIGN-DETAILS §13.

## 8. Control API

One loopback `127.0.0.1` endpoint, one bearer token, one daemon/state root.
`--harness` filters/validates adapters, not per-harness daemon selection.

```text
POST /lives                     create LiveHive (live or {live, project?})
POST /lives/load                { liveId, path? | live?, project? }
POST /lives/instantiate         { templateId, liveId, overrides?, project? }
POST /lives/trigger             { liveId, beeId, input } -> 202 {ok:true}
POST /lives/answer              { liveId, beeId, input, token? } -> 202 {ok:true}
POST /lives/save                { liveId }
POST /lives/unload              { liveId } -> {ok:true, unloaded:true}
POST /lives/migrate             { liveId, hive, project? }
GET  /lives                     list loaded/unloaded LiveHives
GET  /lives/:id/inspect         status, outputs, catalog
GET  /lives/:id/output          field outputs (no run id); 404 if unloaded
GET  /templates                 list templates
POST /templates                 compose HiveTemplate (template or {template})
POST /dispatch                  { input, sessionParams?, sessionId?, project? } -> 202
GET  /guards                    pending guard metadata
POST /guard/decide              { requestId, decision: allow_once|reject_once|cancelled }
GET  /sessions                  session summaries
POST /sessions/close            { sessionId }
POST /sessions/sweep            {}
GET  /health                    health metadata
```

- **Temporary input surface (H9):** trigger/answer/dispatch input string is
  packaged `{ message }`, JSON object used as Value as-is, other root 400
  `bad-request`. Trigger/answer allow empty string; dispatch rejects blank
  string in HTTP and service validation. This mapping is a replaceable surface
  default, not core contract.
  Project shape `{ id, directory }`. Detailed field shapes in DESIGN-DETAILS
  §11.
- **trigger** delivery-only, appends one Pheromone, returns 202 `{ok:true}` and
  forgets request; no run/trace id, no wait for execution, no result query.
  Execution state via `inspect`/`output`/logs (observability gap noted).
- **answer** validates hover token, binds value, clears hover, wakes Bee and
  returns 202. If downstream receptor refuses capacity, returns 429 before
  consuming hover; hover stays open/answerable. Unknown/not-user answer -> 400;
  no hover/token mismatch -> 409 conflict.
- Receptor overflow: `reject` -> 429 `bee-receptor-full` with
  `liveId/beeId/pending/limit/policy`, no entry admitted; `block` waits outside
  lock, logs blocked, timeout -> 429 `bee-receptor-block-timeout` plus
  `waitedMs`. Final defaults/policy TBD per deferral.
- Legacy/incompatible Honey -> 409 `honey-incompatible`, generic body no
  absolute path, old state kept. Cannot migrate/delete.
- `GET /lives/:id/output` field last outputs only; no run id/history; 404 after
  unload. Durable result must be written by a downstream Bee. No run/wake/trace
  query, no queue-status route, no spread route, no legacy graph/catalog/run
  routes or aliases.
- Guards endpoints cover WAX/ACP approvals; legacy Graph approval
  pass-through absent. Guard decision single-use; expired 409 `guard-expired`,
  already settled 409 `conflict`, unknown 404. `404`/`409` mapping otherwise.
- Dispatch endpoint returns `202 {ok:true}` as a delivery with no output,
  session id or run/trace id. Validation before handoff returns typed `400
  bad-request` (never 500): missing session choice (`sessionParams` and
  `sessionId` both absent) is `forager 'bee' has no session binding`; fresh
  missing project is `dispatch needs a project for a fresh session`; ambiguous
  multi-harness fresh dispatch without explicit harness surfaces
  `forager 'bee' fresh binding needs an explicit harness`; empty and
  whitespace-only string input is rejected in HTTP and service validation.
  Single-harness fresh default resolution is preserved; other object/root
  validation stays 400. Non-queue busy is refused at submission inside the
  detached activation; dispatch still returns 202 and the refused activation
  is logged/dropped under the current placeholder (409 `session-busy` applies
  only on synchronous surfaces). No dispatch timeout.
- Ephemeral dispatch graphs are marked `ephemeral`, never persisted as a
  LiveHive and never create catalog/Honey/`live.json` entries. They are
  unaddressable from every public surface even when the `dispatch-<uuid>` id is
  known: public live trigger/answer/save/unload/load/new/instantiate/migrate,
  read inspect/output and list, HTTP and CLI treat them as `404 not-found`/not
  listed (CLI exit 1 with `code=not-found`); host-internal trigger/answer/
  statusOf/bindingsOf/outputsOf/unload remain available to DispatchService and
  late results. Schedules may target an ephemeral graph; it is released only
  at Rest with no future scheduled trigger (`at` unfired counts as future,
  `every` always has a future occurrence, no scheduler/empty triggers has
  none). Normal graph Rest/Honey behavior is unchanged. Arbitrary on-the-fly
  graph/node dispatch and the ownerless reply receiver remain TBD.
- Error responses `{ ok:false, code, error, ...metadata }`; common codes in
  DESIGN-DETAILS §11.4. Sanitized 500 never includes native/prompt/output text.
  `DispatchValidationError` maps 400 `bad-request` with its safe business
  message; `DispatchSessionNotFoundError` 404 `not-found`;
  `DispatchConflictError` 409 `conflict`.
- HTTP limits: default request body 1 MiB; path/id/token limits approved D19b.
- `POST /lives/trigger`/`answer` lazy-load whenever `live.json` exists (H10,
  implemented M20a3) as above. `migrate` is topology replacement only.

## 9. CLI

```text
waxd (--harness <codex|dsh> | --harnesses <codex,dsh>) [options]
wax live list|new <live.json>|load <liveId> [path]|instantiate <templateId> <liveId>|
         save <liveId>|unload <liveId>|migrate <liveId> <live.json>|inspect <liveId>
wax trigger <liveId> <beeId> [--input <text> | --input-json <json> | --input-file <path>]
wax answer <liveId> <beeId> [--input <text> | --input-json <json> | --input-file <path>] [--token <hv_...>]
wax template compose <template.json>|list
wax dispatch [<input> | --input <text> | --input-json <json> | --input-file <path>]
             [--harness <codex|dsh>] [--session <sessionId>]
wax guard list|decide <requestId> --decision allow_once|reject_once|cancelled
wax session list|close <sessionId>|sweep
```

- Waxd options: `--codex-exe`, `--dsh-root`, `--state-root`, `--apiary`,
  `--daemon-dir`, `--port`, `--session-ttl-ms`, `--session-sweep-interval-ms`,
  `--guard-timeout-ms`, `--max-wait-ms`.
  Defaults: `~/.wax`, `~/.wax/waxd`, apiary `default`, session TTL 2 h, sweep
  60 s; all configurable. `--guard-timeout-ms <ms>` is a positive integer
  defaulting to 120000 (`guardTimeoutMs`); `--max-wait-ms <ms>` is a
  non-negative integer defaulting to 30000 (host `maxWaitMs`, 0 = no waiting).
  Both are implemented (M20a3), bounded to at most **2147483647 ms** (Node's
  maximum timer delay; fractional, unsafe and overflow values rejected), and
  ControlServer accepts the matching options. `waxd --help` / `-h` prints the
  usage line and exits 0 without starting adapters or a daemon.
- **Temporary input surface (H9):** `--input` string -> `{message}`;
  `--input-json`/`--input-file` parse one JSON object as Value; these two are
  mutually exclusive and cannot combine with `--input` or positional dispatch
  input. Non-object root/invalid JSON exit 2. Dispatch legacy precedence:
  `--input` over positional. These rules are replaceable surface defaults.
- `wax live inspect <liveId> --json` prints raw response; outputs values are
  free JSON. Delivery commands report only acceptance (`accepted` or `{ok:true}`
  with `--json`), never output/run/trace id. No `wax wake`, `wax live wake`,
  `wax queue`, `wax run`, etc.; removed commands exit 2 with no aliases.
- Ephemeral dispatch graphs are unaddressable from `wax live`, `wax trigger`
  and `wax answer`: a known `dispatch-<uuid>` id behaves as an unknown live
  (HTTP 404 `not-found`, CLI exit 1) and never appears in `wax live list`.

## 10. Invariants

1. One daemon, one ControlServer, one state root; one loopback endpoint/token.
2. One AdapterPool; one Workspace per harness; global SessionRegistry. Adapter
   owns prompt admission and ACP approval channel; DSH source untouched.
3. A LiveHive can mix harnesses; `liveId` globally unique; no Agent/Revision/
   Definition/Actor/Run/Trace objects.
4. One native session has at most one active execution; DSH adapter per-session
   FIFO, low priority to direct user; Codex non-queue rejects concurrent with
   409 session-busy. Sharing explicit sessions across LiveHives allowed;
   `SessionOwnership` bookkeeping not mutex.
5. Same-LiveHive mutating operations serialized; different LiveHives may run in
   parallel; delivery short never holds live lock across native execution.
6. Field owns execution state; control plane owns no run tracker, per-request
   id, registry or shadow lifecycle. Delivery ends at handoff. Last output is
   memory-only cache, not run history.
7. No message identity: Pheromone has no id, and no route/registry/persistence
   key/output/wait/idempotency key invents one. Normal beeline moves same
   Pheromone; spread/gather change cardinality only.
8. Logs never contain prompt/output/token bodies; explicit outputs use explicit
   routes.
9. Never auto-allow Guard; ACP owns approval channel with no GUI/pass-through;
   never automatically replay side-effecting work. Restored active waits for
   its own result, never replayed.
10. Loop safety relies on counter/condition plus finite receptor `queueMax`; no
    per-trace hop/duration budget.
11. `unload` keeps catalog/sessions; inspect/output do not refresh TTL; load
    makes memory authoritative and save/unload overwrite disk according to the
    persistence rules.
12. No `runId`/`traceId`/`runs` API or RunStore; removed APIs stay deleted.
    Dispatch is ephemeral, not persisted and not externally addressable; no
    LiveHive copy command.
