# WAX Apiary neXus — Design Details and Open Issues

This document is the companion to [ARCHITECTURE.md](ARCHITECTURE.md). It holds
the exact rules, defaults, limits, schemas, algorithms, file layouts, public
field shapes, error tables, current implementation gaps and undecided design
items. The high-level architecture states directions and ownership;
[CONTRACT.md](CONTRACT.md) states the public contract with status markers.

Status markers used below:

- **Approved / implemented** — final owner-approved rule, and the current code
  describes it. The code baseline is origin `ac60d2d` (2026-12-17) plus the M20
  implementation commits.
- **Pending / not implemented (TODO)** — an agreed direction or rule that the
  current code does not implement yet. Current behavior in the same area is
  temporary or divergent and must not be presented as the final rule.
- **Temporary** — an explicit placeholder or current workaround whose final
  replacement is named but not yet implemented.
- **TBD** — not decided. Current behavior is recorded only as implementation
  state; do not infer a final rule from it.

## 1. Core values and transport objects

### 1.1 `Value`, `Pheromone`, queue entry

**Approved / implemented.**

- A `Value` is a free JSON object: a non-null, non-array object whose values are
  JSON data. `message` is the universal text convention; `attachments` is the
  file/attachment convention; every other field is arbitrary. There is no
  `kind` tag and no `structured` wrapper. `kind` inside a Value is ordinary
  data.
- A `Pheromone` is exactly `{ value }`. It has no id, timestamp, run/wake/trace
  identity, lineage, branch, cursor or registry entry.
- A receptor queue entry is exactly `{ value, enqueuedAt }`. `enqueuedAt` is an
  ISO timestamp owned by the entry, not by the Pheromone.
- A normal beeline moves the same Pheromone object and merges write-back into
  its value. Only `spread` (one to many values) and `gather` (many inputs to a
  package value) change cardinality.
- A value is plain data. No control-plane operation, public route or
  persistence key may invent message identity.

### 1.2 Attachments

**Approved / implemented (M20b3; C2/R15/D18).**

- WAX's contract, runtime, forager and user validation do not classify
  attachments as image/audio/file and have no extension table. The shared
  input hint is `{ path: string | null; mediaType?: string }`. `mediaType` is
  a hint, not an enum or an identity.
- A malformed attachment entry is not silently discarded. It is normalized and
  passed to the adapter: a non-empty string `path` stays as-is and every other
  value becomes `null`; a present `mediaType` is coerced with `String(...)`,
  while a missing `mediaType` stays omitted. A non-object entry becomes
  `{ path: null }`, retaining its slot. A non-array `attachments` field yields
  no attachments on the forager path; user validation still rejects a
  non-array where an attachment list is required. `readAttachments` and user
  validation apply this normalization, and forager input-to-adapter hints use
  it too.
- Attachments are independent of prompt text. There is no synthetic
  `"See attached input."` prompt dependency. An adapter must actually pass
  attachments to the model (a path manifest, native file reference or another
  adapter-chosen mechanism); the exact mechanism is adapter-local.
  The final manifest format is adapter-owned and not standardized by this
  contract. Optional standardization of a non-image manifest remains pending
  and **TBD** if the owner wants it.
- Implemented delivery (M20b3): each adapter decides inline images locally.
  Codex puts the main text first, sends native `localImage` for an
  adapter-decided image with a usable path, and appends a separate
  adapter-owned text reference block for every remaining hint (including
  non-images and null paths). DSH/ACP inlines adapter-decided images only when
  `imageEnabled` and the file is readable, with no WAX byte cap; non-images,
  disabled images, unreadable paths and null paths are delivered in a separate
  adapter-owned text reference block rather than silently skipped.
- The former 25 MiB DSH inline-image cap is removed from WAX (D18); WAX imposes
  no such hard limit. Unreadable or oversized attachment handling remains
  adapter policy.

## 2. Coordination documents and validation

### 2.1 `live.json`

**Approved / implemented** (with gather/Bee details implemented as noted
below).

```text
LiveHive = {
  schemaVersion: 1,
  liveId: string,
  bees: { [beeId]: Bee },
  beelines: { [beelineId]: Beeline },
  bindings: { [beeId]: sessionId },
  schedules?: Schedule[],
  runtime?: { minIntervalMs?: positive integer, queueMax?: positive integer }
}

Bee = {
  beeId: record key,
  kind: "forager" | "worker" | "condition" | "counter" | "spread" | "gather" | "user",
  config: object,
  reads?: dotPath[],
  writes?: dotPath[],
  fallback?: { [dotPath]: JsonValue },
  filter?: { allow?: dotPath[], deny?: dotPath[] },
  minIntervalMs?: positive integer,
  outgoing: beelineId[],
  roleLabel?: string,
  sessionMode?: "reuse" | "fresh_once" | "always_fresh"
}

Beeline = { fromBee: beeId, toBee: beeId,
            when?: "true" | "false" | "continue" | "done" }
```

- `live.json` is the only persisted home of explicit topology and bindings.
  There is no revision field, CAS or lease. The current schema is accepted
  only; old shapes (`branches`, `required`, `combine`, etc.) are rejected, not
  migrated.
- Bees are a non-empty map keyed by bee id; beelines are a map keyed by
  beeline id. `outgoing` and the beeline source set are two views of the same
  edge set and must agree.
- No bee may require a binding unless it is a `forager`; control bees have no
  session binding.
- A spread has no outgoing beelines; its targets live in `config.targets`.
  Condition has exactly one `true` and one `false` outgoing beeline. Counter
  has exactly one `continue` and one `done` outgoing beeline. Other non-spread
  bees have at most one outgoing beeline and no `when`. `when` is legal only
  on condition beelines (`true`/`false`) and counter beelines
  (`continue`/`done`).
- `counter` is a public control Bee kind with config `{ max: positive integer,
  step?: positive integer }` (`step` defaults to 1), and exactly two outgoing
  beelines, one `continue` and one `done`; its persisted count lives in field
  node state (§2.4, §3.4).
- No `graphRevision` is stored in `live.json`. The runtime computes an internal
  content revision for Honey compatibility checks only.
- **Runtime configuration fields (M20 A1/A3, implemented):** `live.json`
  accepts an optional `runtime` object with `runtime.minIntervalMs` (default
  **500**) and `runtime.queueMax` (default **1024**), plus optional per-Bee
  `minIntervalMs` overriding the runtime pacing default. Values are positive
  integers; no hard `>= 1000` pacing floor remains. The `runtime` object is
  strict and accepts only `minIntervalMs` and `queueMax` (not `queueTtlMs`).
- **Top-level leniency:** unknown top-level fields in `live.json` and
  `HiveTemplate` are tolerated (ignored and not preserved on rewrite). Nested
  objects — bees, beelines, schedules, session params and config subobjects —
  are strict and reject unknown fields. **Approved / implemented.**
- **Honey v2 strictness:** any unknown field or unknown hover kind in Honey
  fails closed. **Approved / implemented.**

### 2.2 `HiveTemplate`

**Pending / not implemented (TODO/TBD, H13):** the current shape is
provisionally accepted and remains in code until the final public shape is
designed.

```text
HiveTemplate = {
  schemaVersion: 1,
  templateId: string,
  hive: { bees, beelines },
  defaults: { [beeId]: { harness?, model?, reasoning? } },
  schedules?: Schedule[]
}
```

`defaults` is a required object keyed by bee id; each value may carry only
`harness`, `model` and `reasoning`. Instantiating a template merges per-bee
overrides over template defaults, writes a new `live.json` with empty explicit
bindings, and loads it. A template is not a LiveHive and holds no field,
session or binding.

### 2.3 Schedule

A `Schedule` is optional saved trigger state on a LiveHive, not a Bee kind. It
produces no execution/output identity; at its due time it delivers to
`targetBee`.

Current shape (still in code):

```text
Schedule = { scheduleId: string, targetBee: beeId, at: string } // exactly one
         | { scheduleId: string, targetBee: beeId, everyMs: positive integer }
```

- `at` is an ISO-8601 instant with `Z` or explicit offset; timezone-less time
  is rejected. `everyMs >= 1000` applies through the runtime parser.
- **Any Bee target (C1, implemented M20a3):** `targetBee` may be any defined
  Bee, including control bees (`gather`, `spread`, `condition`, `counter`,
  etc.). The former task-only restriction is removed from schema/config
  validation and runtime trigger validation; a scheduled control Bee applies
  its own rules to the delivered Value.
- Current delivery Value is the fixed placeholder `{ message: "" }`.
- **Pending / not implemented (TODO/TBD, H14):** schedule input becomes a Value
  template defined on the schedule with time-related variables (for example
  current time and time since the last activation/fire). Exact field shape,
  variable names, semantics, first-fire missing values, rendering rules and
  persistence of last-fire times are undecided. The current fixed empty
  message is a temporary placeholder, not the final schedule input design.

### 2.4 Paths, rules and parse-time validation

**Approved / implemented (R22 retains existing parse-time checks).**

- **Dot paths:** segments separated by `.`, each matching `[A-Za-z0-9_-]+`.
  No JSONPath, no escaping, no empty segments. `__proto__`, `constructor` and
  `prototype` are forbidden. Numeric indices (`0`, `1`, ...) are legal only for
  reads; writes, filter paths and drop paths address arrays as whole values and
  reject index segments.
- **Forager prompt placeholders (R13, implemented M20b3):** placeholder syntax
  is validated at parse time (non-empty simple dot path, terminated braces),
  but a placeholder need not be declared in `reads` or `fallback`.
- **IDs:** runtime ids/edges/triggers match `^[a-z0-9][a-z0-9._-]{0,63}$`.
  Public document string fields are non-empty, at most their published length,
  and reject ASCII control characters. Live ids are at most 128 characters and
  may not contain path separators, `.` or `..`; template ids are at most 128
  safe filename characters (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, not `.`/`..`). The
  approved D19/D19b public limits are listed in §15.
- **Declarative rule:** `{ path, equals }`, `{ path, oneOf: non-empty array }`,
  `{ path, exists: true }` or `{ path, type }`, where `type` is one of
  `string`, `number`, `boolean`, `object`, `array`, `null`. Exactly one operator
  is required. Equality is deep JSON equality; missing path does not match.
- **Code-block rule:** `{ code: non-empty string }`. Syntax is checked at parse
  time as the body of `function (value, helpers)`. At run time it receives a
  cloned `value` and frozen `helpers.getPath` only, in a fresh `node:vm`
  context with a synchronous timeout of **100 ms**. `process`, `require` and
  `console` are shadowed out. Configuration is trusted local code; `vm` is
  best-effort isolation, not a security boundary. A matcher must return a
  boolean; a group key must return a non-empty string. A runtime throw, timeout
  or wrong result type is a typed rule error. The cloned value is pure:
  mutating it never writes back (R18, approved).
- **Accepted parse-time validations (R22):** unknown fields in strict objects,
  rule syntax, code-rule syntax, positive integers where required, counter
  `max` positive integer and `step` default `1` positive integer, schedule
  `everyMs >= 1000`, ISO instant shape, duplicate paths/beelines, ID patterns,
  live/template schema version, graph edge constraints, worker fields and
  control config shapes.
- **Counter:** `{ max: positive integer, step?: positive integer, default 1 }`;
  each activation adds `step` to its stored count and branches `done` once
  `count >= max`, else `continue`. Public in `live.json` with exactly two
  outgoing beelines, one `continue` and one `done`; unknown config fields are
  rejected.

## 3. Bee kinds and configuration

Built-in kinds below are implemented. **Pending / not implemented (TODO/TBD):**
plugin-defined Bee kinds (public contract and loader) and RoleLabel injection
or semantics beyond the current label-only metadata.

### 3.1 Built-in I/O defaults

Current built-in `reads`/`writes`:

| kind | reads | writes |
| --- | --- | --- |
| forager | `[]` | `["message"]` |
| worker | `[]` | `["message"]` |
| condition | `[]` | `[]` |
| counter | `[]` | `[]` |
| user | `[]` | `[]` |
| spread | `[]` | `[]` |
| gather | `[]` | `[]` |

**Approved / implemented (M20b3, R14):** an instance may override
`reads`/`writes`. The forager built-in `reads` is `[]`; it does not default to
`["message"]` and does not automatically send `message`. A forager sends only
what its prompt template defines; write `prompt: "{{message}}"` to reproduce
the old behavior. Other kinds' defaults are unchanged.

### 3.2 Forager

**Approved / implemented (M20b3, R13/R14).**

Config: `{ connection: non-empty string, prompt: non-empty string }`.
`connection` is metadata used to infer a harness for fresh bindings when it is
`codex` or `dsh`; the binding chooses the actual session.

- Prompt template placeholders are arbitrary simple dot paths and need not be
  declared in `reads` or `fallback` (R13). String values render verbatim;
  `null` renders `"null"`; numbers and booleans use `String(...)`; objects and
  arrays render as JSON (R14). A placeholder whose path is absent and has no
  fallback renders as the empty string. A path explicitly declared in `reads`
  that is absent and has no fallback still fails the mandatory read check before
  rendering. Prompt syntax validation still rejects empty, non-dot-path and
  unterminated placeholders.
- Declared `reads` are still mandatory input requirements; `fallback` supplies
  static defaults for missing paths, and prompt rendering receives the full
  resolved Value (including fallback-enriched fields). Prompt access and read
  validation are decoupled.
- Built-in forager `reads` is `[]`; a forager sends only what its template
  defines. There is no attachment-only `"See attached input."` prompt.
  `serializeValue` projects a whole Value to text: a string `message` renders
  as itself;
  otherwise JSON is used. An attachment-only Value is JSON preserving its
  structure, not an empty string. Attachments are delivered separately by the
  adapter (§1.2).
- If the rendered prompt is empty (or whitespace only), the forager sends
  nothing to the adapter, does not submit an execution, and does not create a
  fresh conversation. Current error/drop placeholder (until final error
  handling): `WorkspaceForagerExecutor` throws a typed
  `ForagerExecutionError` with state `failed` and static detail
  `rendered prompt is empty` (no raw prompt content in the message); the
  runtime records the node failure and drops that input under §13.2's
  temporary error+drop policy.
- Model reply becomes `{ message, attachments? }`; `message` is reply text and
  returned attachments use normalized hint entries.

### 3.3 Worker

**Approved / implemented (R16/R17, M20a2).**

Config: `{ command: non-empty string, args?: string[], cwd?: string,
timeoutMs?: positive integer, outputLimitBytes?: positive integer }`.
`command` and each arg reject NUL. Defaults: `args: []`, `cwd: "."`,
`timeoutMs: 60000`, `outputLimitBytes: 65536` (64 KiB per stream).

- Spawning is argv-only with `shell: false`; the worker launches one
  program/script file and is not a shell-scripting surface.
- stdout `trimEnd()` becomes `{ message }` on success. A non-zero exit is a
  worker failure. Timeout or output-cap violation kills the process tree;
  stderr is never written into the Value. The configured output limit applies
  to stdout and stderr separately.
- `cwd` may point to any directory; the caller is responsible for path safety.
  Relative values resolve against the daemon/process working directory and
  absolute values are allowed. There is no `projectDirectory` requirement,
  containment check or `..` rejection. Empty/NUL values are invalid; the path
  must exist and be a directory (normal OS errors are wrapped as
  `WorkerCwdError` with `invalid`, `missing`, `not-directory` or `unavailable`).
- **Approved / implemented (D21b):** after killing, wait up to **5 s**
  (`KILL_GRACE`) for close and up to **2 s** for `taskkill` on Windows.
- Failure codes currently distinguish `cwd`, `spawn`, `timeout`,
  `output-cap`, `exit`.

### 3.4 Condition, counter and user

- **Condition:** config `{ when: Rule }`. Resolves its declared reads, evaluates
  `when` against the value, produces no new Value, and moves the same
  Pheromone along the `true` or `false` beeline. Not an output-producing Bee.
- **Counter:** config `{ max: positive integer, step?: positive integer (default
  1) }`, with exactly one `continue` and one `done` outgoing beeline. Each
  activation adds `step` to its persisted count and branches `done` once
  `count >= max`, else `continue`. Not an output-producing Bee. See §2.4.
- **User:** config `{ modality, prompt: non-empty string, choices? }`. Current
  modalities: `text`, `message`, `choice`, `yes-no`, `image`, `file`.
  `choice` requires a non-empty list of unique non-empty strings; `choices` is
  rejected for other modalities.
  - `text`/`message` require string `message`; `message` also accepts an
    optional `attachments` array (must be an array when present; no upper
    count bound). `yes-no` requires boolean `boolean`. `choice` requires
    string `choice` among the configured labels. `image` and `file` keep their
    public names but each validates only that `attachments` is a non-empty
    array; both accept multiple entries and perform no media-type or extension
    classification (implemented M20b3).
  - Answer mappings: `text`/`message` -> `message` plus `attachments` for
    `message`; `choice` -> `choice`; `yes-no` -> `boolean`; attachments ->
    `attachments` hints using the shared `readAttachments` normalization
    (malformed entries retain their slots as `{ path: null }` and a present
    `mediaType` is stringified). A JSON object answer is used as-is when no
    modality restricts it.
  - A user bee parks its Pheromone as a persisted hover with a random token
    `hv_<uuid>`; answer updates the same Pheromone and continues. It writes a
    last output equal to the answered value.

## 4. Reads, writes, fallback, filter and write-back

**Approved / implemented unless marked otherwise.**

- **reads:** list of read-mode dot paths. A declared path missing from the
  activation value is a `BeeIoError` (`missing-read`) unless a static
  `fallback` entry supplies it. Fallback is applied to a copy for the
  activation, never mutating the stored Pheromone value. Missing fallback keys
  not listed in `reads` are also patched for prompt access. Prompt placeholders
  are decoupled from reads: they read any path in the resolved activation input
  (fallback values included) and an absent path renders empty text, while a
  declared read without a value or fallback still fails before rendering
  (M20b3 R13/R14).
- **writes:** list of write-mode dot paths asserted against the filtered reply
  after filtering and before merge. `null` counts as present; an empty list
  requires nothing. Missing declared path is `missing-write`. It is an
  assertion, not an allowlist.
- **filter:** optional `{ allow?: path[], deny?: path[] }`, both lists use write
  path rules. If `allow` is non-empty, only fields equal to or below an allow
  path survive (ancestor objects retained only to carry allowed descendants;
  empty ones removed). Then every field equal to or below a `deny` path is
  removed; deny wins on overlap. Removed paths are logged as paths only, never
  bodies. Filter runs before the writes check and before merge.
- **write-back:** the whole filtered reply is deep-merged into the current
  value: plain objects merge recursively; arrays, scalars and `null` replace.
  The Pheromone keeps moving with the updated value.
- **drop:** a result may carry an independent `drop` list of write-mode dot
  paths applied after merge. A reply containing a field also named in `drop`
  is a `drop-overlap` error (even if a filter would remove it first). Missing
  drop paths are logged no-ops. Array indices in drop paths are configuration
  errors. `forager` and `worker` can produce the `{ value, drop }` result
  envelope; a plain value is the common case.
- **last output:** field-owned, memory-only, not persisted to Honey, released
  on unload, overwritten by the next successful activation. Forager and worker
  store the full merged Value after filter, merge and drop (R11, implemented
  M20b2), including fields inherited from input and excluding dropped paths;
  gather stores its package; user stores the answered value; condition/counter/
  spread write none.

## 5. Spread

**Approved / implemented (R23, M20a2).**

Final config and behavior:

```text
Spread = {
  strategy: "clone" | "cleave",
  targets: BeelineTarget[] | { [beeId]: JsonValue } | { [beeId]: dotPath[] }
}
```

- `clone` copies the whole value to each target. Targets may be an ordered
  BeeId list or a BeeId-keyed map; map values are ignored for clone. Ordered
  list entries are emitted in order and may repeat a BeeId, emitting one copy
  per entry.
- `cleave` is a BeeId-keyed map to dot-path arrays. A part contains only the
  listed paths, nested by dot path; a missing source path is an error. An empty
  path array yields an empty part `{}`.
- An empty target set (clone list, clone map or cleave map) is allowed and
  behaves like a terminal Bee with no next target: it emits nothing and raises
  no error.
- Missing target bee, missing cleave read path, or target/part mismatch is a
  typed error and the whole emission is rejected before anything is sent;
  partial emission only occurs from per-target capacity failure (§11).
  Target existence and part alignment are the only pre-emission checks. A
  spread has no last output, writes no value, keeps no tracking, cancellation
  or rollback state, and never uses beelines.
- **Temporary (R9):** if one target receptor is full, that copy is dropped and
  logged while other copies continue. Final partial-failure policy is deferred
  to error handling (§13).

## 6. Gather

### 6.1 Final rules

**Status (M20b2):** the gather config schema and validation, reserved `default`
type shapes, declaration-order first-hit matching, whole-Value `default`
entries, per-ordinary-type `fallback` projection, assemble-only
`assembleQueueMax` (default 256) and batch-only `typeQueueMax` (default 256),
codec round-trip, bounded FIFO packet queues (R1), tombstone removal with
shape-tolerant legacy restore, merged full `lastOutput` (R11) and R20 inspect
counts are implemented.

- Gather is one Bee with one input receptor; `pool` is not a separate strategy.
  `strategy` is `assemble` (default) or `batch`. Both keep internal state owned
  by the gather node, persisted in Honey.
- **Implemented (M20b1):** `types` must be non-empty; each type name must be
  non-empty. Ordinary types have a `match` rule. Matching scans declared
  ordinary types in order; **first hit wins**, no ambiguity error. An input
  matching no ordinary type is handled by the reserved catch-all type
  `default` if configured; otherwise it is a typed error and dropped.
- **Implemented (M20b1):** `default` is a reserved type name with no matcher,
  reads or fallback. It catches unmatched input and stores the **whole Value**
  unchanged as its entry. A type named `default` carrying `match` is invalid;
  `default` has no `reads` or `fallback` in either strategy and may be the only
  declared type.
- **Implemented (M20b1) per-strategy config for `default`:**
  - in `assemble`, `{ "count": <positive integer> }` (required; no
    match/reads/fallback/unknown fields) is the
    per-packet maximum number of optional `default` slots. If `assemble`
    declares ordinary types, `default` is optional and a packet emits when all
    ordinary types reach their counts; if `assemble` declares only `default`,
    it is a pure packetizer and a packet emits when the default slot reaches
    its configured `count`. Ordinary assemble types must have `match` and
    positive `count` (plus optional `reads`/`fallback`).
  - in `batch`, `default` config is `{}` only (no `count`, `reads`, `fallback`
    or unknown fields). Batch may declare only `default`, which is a pure
    packager: non-signal inputs enter `default`; a signal emits
    `{ default: [...] }`. Ordinary batch types require `match` and may have
    `reads`/`fallback`, but have no `count`. Batch packages include every
    declared type key in declaration order, including `default`.
- `reads` projection (R2, approved; **Implemented M20b1**): omitted/empty reads
  produces `{}` for each entry (R3); one read path produces its scalar value;
  multiple read paths produce an object nested by dot path
  (`["message","meta.score"]` becomes `{ message, meta: { score } }`). Missing
  declared read path is an error unless the gather type supplies a fallback.
  `reads: []` (or omitted) still yields `{}`.
- **Implemented (M20b1), R8:** each ordinary gather type has optional
  `fallback: { "<dot path>": <JsonValue> }`, the same shape and path/value
  validation as Bee-level `fallback`. A missing read path is filled in the
  projected entry from that fallback value, including `null` as a present
  value; without a fallback it remains a typed `GatherInputError` and the
  incoming input is dropped. `default` entries are whole Values and never use
  reads or fallback.

`assemble` final:

- **Implemented (M20b2), R1:** the internal accumulation structure is an
  ordered FIFO list of incomplete packets/groups (`groups`). For each incoming
  entry (ordinary type or `default`), the oldest packet matching its key (any
  packet when the config has no `groupBy`) whose slot for that type still has
  capacity is chosen; capacity is the ordinary type's `count`, or the
  `default` slot's `count`. If no packet has room, a new packet is appended
  with an empty queue for every declared type (and the key when keyed).
  Multiple open packets for the same key may queue concurrently. No input is
  discarded merely because a slot is full.
- **Implemented (M20b2):** assemble has optional config `assembleQueueMax`, a
  positive integer defaulting to **256** (rejected on batch). It is the maximum
  number of incomplete packets/groups across all keys for that gather. If a
  new packet would be required while `groups.length >= assembleQueueMax`, the
  incoming input is rejected with typed `GatherInputError` (`gather-input`),
  logged and dropped; existing packets are not mutated. Accepting an input into
  an existing packet that still has room does not increase the packet count
  and remains allowed at the bound. This bound is separate from `typeQueueMax`.
- `typeQueueMax` is **not** used by assemble; it is batch-only and rejected on
  assemble configs (M20b1). There is no `count <= typeQueueMax` cross-check;
  that relation is obsolete (R6).
- `default` in assemble is an optional slot with a configured maximum count
  (required positive integer `default.count`, e.g. `{ "count": 1 }`), not a
  minimum that must be met. A `default` arrival may create a packet; ordinary
  types being present also starts/advances packets. With ordinary types, a
  packet emits as soon as all ordinary types reach their counts, even when
  `default` is empty or unfilled; with only `default`, a packet emits when its
  default slot reaches `default.count`. The emitted package contains every
  declared type key in declaration order; an empty default is `[]`. When the
  default slot is full, another default opens a new packet under R1.
- A packet completes and emits `{ type: [entries], ... }` immediately; it is
  removed from `groups` while other open packets remain, and a completed key
  may open new work later. Rest is blocked while any incomplete packet/group
  remains (R7, implemented M20b2).

`batch` final:

- `batch.signal` is checked before type matching. A matching input is consumed
  as the flush signal, is not part of the package and produces one package from
  everything accumulated; queues then reset. An empty flush still emits one
  package containing every declared type as `[]` (R4, approved).
- `default` in batch receives every unmatched input as a whole Value. Ordinary
  types accumulate projected entries. A batch declaring only `default` is a
  pure packager: every non-signal input enters `default`; a signal emits
  `{ default: [...] }`; its `default` config is `{}` only.
- `typeQueueMax` remains the per-type queue bound for batch, default **256**;
  it includes the `default` queue under the same per-type bound.
- Signal may arrive from any edge, trigger, schedule or answer to the gather;
  there is no origin flag.

Common final rules:

- Completed packets leave no tombstone and a key may open new work later
  (implemented M20b2). New `field.json` snapshots never write `tombstones`.
  Persisted Honey stays `schemaVersion: 2`; there is no schema version bump.
  Restore accepts legacy `tombstones` entries inside persisted gather state
  without validating their contents (any JSON value) and ignores them, not
  reapplying them as closed keys. No other v2 schema change is introduced by
  tombstone removal.
- Incomplete packets/groups and non-empty batch accumulation block Rest.
- `inspect`/status `gathers` count: assemble counts incomplete
  packets/groups (multiple open packets for the same key count separately; no
  tombstones); batch counts `1` when any queue is non-empty, else `0` (R20,
  implemented M20b2).
- Gather packages are explicit outputs and write `lastOutput`; gather does not
  use ordinary merge/write-back or `writes`/`filter`.

### 6.2 Current implementation notes

Baseline origin `ac60d2d`; M20b1 added the gather config and matching layer and
M20b2 completed the runtime, persistence and status layer. Current behavior
matches §6.1:

- Config/validation (M20b1): non-empty `types`; reserved `default` (`{ count }`
  in assemble, `{}` in batch; no match/reads/fallback); assemble ordinary types
  require `match` and positive `count`; batch ordinary types require `match`
  and reject `count`; ordinary types accept optional `reads` (default `[]`) and
  `fallback`; `assembleQueueMax` (default 256) bounds incomplete packets on
  assemble and is rejected on batch; `typeQueueMax` (default 256) is batch-only
  and rejected on assemble. The codec round-trips all of these shapes.
- Matching/projection (M20b1): ordinary types are scanned in declaration order
  and the first hit wins (no ambiguity error). Unmatched input goes to
  `default` as the whole Value cloned unchanged when declared, otherwise it is
  a typed drop. Ordinary `reads` projection shapes `{}`/scalar/nested object; a
  missing read path now uses `fallback[path]` (cloned, `null` present) when
  defined and otherwise drops with `GatherInputError`. Batch checks the signal
  first and accepts `default` as a whole-Value queue; package keys follow
  declaration order including `default`.
- Assemble runtime (M20b2): ordered FIFO packets; the oldest packet matching
  the key (or any packet when unkeyed) with capacity for the entry's type is
  used; a full slot opens a new packet subject to `assembleQueueMax`; needing
  a new packet at the bound is a typed drop with existing packets unchanged.
  Completion removes only the emitted packet and keeps other packets open.
  `default` is optional with partial/empty arrays emitted, default-only is a
  packetizer, and no tombstones are created. Any incomplete packet or
  non-empty batch queue blocks Rest.
- Persistence/restore (M20b2): new v2 snapshots omit `tombstones`; legacy v2
  states with a `tombstones` field (any JSON contents) are accepted and
  ignored. Restore accepts multiple/duplicate packet keys when grouped and
  multiple unkeyed packets, enforces per-type slot caps and
  `groups.length <= assembleQueueMax`, rejects completed packets, and keeps
  batch `typeQueueMax` bounds.
- Outputs/status (M20b2): forager/worker write full merged `lastOutput`
  (inherited fields included, drops applied); gather packages and user answers
  write their outputs; condition/counter/spread write none; inspect `gathers`
  uses the R20 counts.
- Errors in matching, missing reads, missing/empty group keys and queue/packet
  bounds are typed errors (`GatherInputError`/`RuleExecutionError`), logged
  through the runtime log and the incoming input is dropped; other state is
  unchanged.

## 7. Field state, drains, pacing and queues

### 7.1 State and lifecycle

**Approved / implemented.**

- Field node state may hold: FIFO `receptor` entries, one `pending` pacing slot,
  one `active` Pheromone, one `hover` spec, `hoverPheromone`, gather state,
  `lastActivatedAt`, and kind-specific `state` (counter count). Field snapshot
  adds per-node `lastOutput` in memory view, but durable Honey omits `lastOutput`.
- Rest is true when no node has active, pending, receptor entries, hover or
  gather state that blocks Rest. Rest is derived by the field after mutations,
  not maintained by a host loop.
- Each Bee owns a self-driven drain. Enqueue wakes the Bee; one active
  activation per Bee; pending is the paced head of receptor, not a second
  queue. Different Bees drain concurrently. Failed activation clears active,
  logs and continues with the next receptor entry; never retries.
- A terminal Bee moves its Pheromone to field outputs (last output) and no
  further edge; output remains until overwritten/unload.
- External `trigger` delivery may enter any loaded Bee as the entry Bee,
  including control bees (they apply their own rules to the delivered Value).
  `answer` is restricted to the Bee currently holding a user hover.
- A schedule may target any loaded Bee, including control bees (C1, implemented
  M20a3, as in §2.3).

### 7.2 Pacing and receptor policies

- **Pacing (R12, implemented):** `minIntervalMs` defaults to **500 ms**,
  configured through `live.json` `runtime.minIntervalMs` and optional per-Bee
  `minIntervalMs` override (both positive integers with no hard `>= 1000`
  floor). There is no separate pacing config-file key. Pacing is measured
  from `lastActivatedAt`; if the next activation is early, the Bee schedules
  its own timer and ends the current drain round.
- **queueMax (D2, implemented):** receptor waiting-entry capacity, default
  **1024**. Active and pending do not count. `reject` refuses a new entry with
  typed full error; `block` waits outside the state lock for capacity.
  Configured through `live.json` `runtime.queueMax` (positive integer, default
  **1024**); `runtime` rejects unknown fields and `queueTtlMs` is not part of
  the public runtime object.
- **queueTtlMs:** approved semantics (R10) are that it expires only receptor
  waiting entries, measured from each entry's `enqueuedAt`; pending, active,
  hovers and gather accumulations never expire. Default D3 is deferred to error
  handling and is **TBD**; current code uses 604,800,000 ms (7 days) as an
  internal runtime default. That current number is not final.
- **Overflow policy defaults:** current default is `reject`; optional `block`
  has a 30 s default timeout and FIFO waiter ordering, with `block` waiting
  outside the field lock. Final default policy, block timeout and waiter
  ordering D6/D7 are deferred to error handling and are **TBD**.
- Public trigger/answer overflow responses currently are:
  `429 bee-receptor-full` with `{liveId, beeId, pending, limit, policy}` and
  `429 bee-receptor-block-timeout` with the same fields plus `waitedMs`.
  Internal move/spread overflow follows §13 temporary policy.

### 7.3 `settle` and host wait bound

**Approved / implemented (R19, D10).**

- `settle(maxWaitMs?)` is an observation, not an execution driver or budget. It
  greedily loops: wait for currently running drains; when a bound is supplied,
  also wait for pacing timers due within the shared wall-clock budget; repeat
  for newly started drains/timers until quiet or budget expiry.
- Without `maxWaitMs`, it waits for current drains but not future pacing timers.
  Work started externally after it returns is not its concern. Expiry returns
  without cancelling, dropping or replaying anything.
- Host option `maxWaitMs` defaults to **30000 ms** and bounds host observation
  for `settle`/save/dispatch. It is not an execution timeout. Explicit `unload`
  snapshots immediately and does not wait for it. The same setting is exposed
  as waxd CLI `--max-wait-ms <ms>` and ControlServer option `maxWaitMs`
  (implemented M20a3): a non-negative integer at most **2147483647 ms** (Node's
  maximum timer delay), default 30000; fractional, unsafe and overflow values
  are rejected; the host option name `maxWaitMs` is fixed and 0 means no
  waiting.

## 8. Guards and approvals

**Approved / implemented** except later error-handling notes.

- An approval request opens a guard hover with token `gd_<uuid>` and pending
  metadata `{ requestId, executionId, summary, options, createdAt, liveId?,
  beeId?, sessionId? }`.
- Guard timeout default is **120000 ms** (120 s; C3/H6/D8), with fixed option
  name `guardTimeoutMs` on waxd/ControlServer/Host/runtime and positive-integer
  validation bounded to at most **2147483647 ms** (Node's maximum timer
  delay); fractional, unsafe and overflow values are rejected at every layer.
  It is exposed as waxd CLI `--guard-timeout-ms <ms>` with default **120000**
  (implemented M20a3); ControlServer passes the setting to both the
  host/runtime and the GuardBroker fallback.
- The **runtime timeout is the sole effective guard deadline**. The control
  broker's fallback timer has the same default only to protect against a missed
  runtime notification; it must not become a second policy deadline. The
  runtime expiry resolves `{ decision: "cancelled", expired: true }`; the
  forager delegates to the normal execution cancel path with cancel reason
  `approval-timeout`.
- Guard later needs revisiting for error handling (owner note); current
  timeout/cancel mapping is approved now.
- Decision/expiry behavior (H5/H7):
  - Unknown request id -> `404 not-found`.
  - Decision for expired request -> `409 guard-expired`.
  - Decision for already decided/cancelled request -> `409 conflict`.
  - Shutdown cancels every pending request as `cancelled`, never allows.
  - No handler or handler exception defaults to `reject_once` when offered,
    otherwise `cancelled`; never automatic allow.
- Forager execution error mapping (H7): cancelled with
  `cancelReason = "approval-timeout"` -> `409 approval-timeout`; other cancelled
  -> `409 execution-cancelled`; `failed` or `unknown` -> `500 internal`.
- ACP owns its session's approval channel; there is no GUI hand-off,
  pass-through or unowned approval. ACP sessions are automation-only. A future
  send-message ingress is separate and cannot decide approvals.
- Pending guard blocks idle unload; user hover does not (a user hover is
  persisted and answerable after reload). A guard hover itself cannot be
  restored after its native request is gone; it is not auto-allowed.
- **TBD (H8):** uncertain native submit/close failures that preserve active
  session association and mark `unknown`, and `stop()` marking running
  executions `unknown`/preserving active, are deferred to error handling. They
  are not approved final rules.

## 9. Sessions, bindings and late results

### 9.1 Session records and admission

- Global `SessionRegistry` keyed by `sessionId`; record has harness, project
  id/directory, optional model/reasoning and native conversation mapping.
  Harness is decided by the session record when attached.
- Multiple LiveHives may explicitly share a session. `SessionOwnership` is
  reference-counted bookkeeping, not a mutex. Within one LiveHive duplicate
  explicit binding of one session to multiple foragers is rejected.
- At most one active execution per native session. DSH/ACP adapter owns one
  in-memory per-session FIFO queue; WAX is low priority relative to direct
  user use. Codex adapter has no queue and returns `409 session-busy` when a
  second submission conflicts. Adapter pending work is memory-only and never
  replayed after restart; no public queue id exists.
- Binding validation and graph load/restore never reject because a session is
  busy (implemented M20c1, H2). Busy is handled only at prompt submission: a
  non-queue adapter raises `SessionBusyError` (mapped to `409 session-busy` on
  synchronous surfaces); a queue-capable adapter queues FIFO. `trigger` and
  `dispatch` remain delivery-only `202` handoffs; a refused activation is
  logged/dropped under the current error+drop placeholder, and final error
  handling remains TBD.
- Dispatch validation is rejected before any graph handoff (M20c3, C5
  business-error part): missing session choice (`sessionParams` and `sessionId`
  both absent) is a typed `DispatchValidationError` with message
  `forager 'bee' has no session binding`; a fresh dispatch without a project
  is typed `dispatch needs a project for a fresh session`; empty or
  whitespace-only string input is rejected in HTTP and service validation.
  These map to `400 bad-request` on HTTP (never 500). Ambiguous/multi-harness
  fresh dispatch without an explicit harness surfaces the existing
  `BindingValidationError` issue `forager 'bee' fresh binding needs an explicit
  harness` as `400 bad-request`, while a single-harness default still resolves.
  Dispatch `202 { ok:true }` stays delivery-only with no output/run id; after
  handoff a refused activation remains under the error+drop placeholder.
- `Workspace.replace` waits **10 s** by default for a cancelled execution to
  settle (existing behavior with owner constraint). Other session lifecycle
  details are in the adapter/session modules.

### 9.2 Session modes

| public mode | final behavior | status |
| --- | --- | --- |
| explicit binding / `reuse` | Uses the named session; missing or mismatched binding is an ordinary binding error. | Approved / implemented |
| `always_fresh` | Creates a new session for every Bee activation and stores no stable binding. | Approved / implemented (C4) |
| ordinary fresh (no explicit binding, imported `always` or omitted mode) | Creates a new session per load; no mapping retained. | Approved / implemented (C4) |
| `fresh_once` | Lazy creation on first activation/trigger; after first success becomes an ordinary explicitly bound forager. | Approved / implemented (M20c2, H1/D20) |

`fresh_once` final rules (H1/D20, implemented M20c2):

- Load does not create a session and does not write any mapping or binding.
- On the first activation/trigger, the session layer lazily creates the native
  session with the same harness/defaults/project metadata rules as ordinary
  fresh creation. An empty rendered prompt still fails before conversation
  creation (M20b3). While the graph stays loaded, the node retains that
  conversation for later activations.
- Promotion happens at the first successful **native completion** (the adapter
  reported `completed`), before runtime reply validation, filtering, write-back
  and drop. If runtime reply validation or write-back fails later, that
  activation fails but promotion is not undone. The host invokes the
  LiveHiveService promotion callback bound to that load generation, which
  writes `bindings[nodeId] = sessionId` into `live.json` (repository save plus
  cache update). Once bound, `sessionMode` is no longer treated as special;
  explicit binding precedence applies. Subsequent activations, loads and
  unloads reuse that session like any explicitly bound forager. Project
  mismatch follows ordinary binding validation (`wrong-project`); the session
  record's harness is authoritative as with any explicit binding
  (`instantiateForagers` passes no expected harness context, so the LiveHive
  path has no wrong-harness check), and there is never silent replacement.
- Empty rendered prompts, native failure/cancel/unknown outcomes, submit errors
  and promotion persistence failures do not promote. The loaded node may retain
  its lazily created session for retry; a reload before success creates a fresh
  session, leaving the old one unbound/unreferenced until session sweep. If
  promotion persistence itself fails, that activation fails (its output and
  write-back are not committed), the lazily created session stays attached for
  retry, and the next successful native completion retries promotion.
- Superseded promotions are silent no-ops that do not write `live.json` and do
  not fail the old executor's native result. Every loaded graph instance has a
  memory-only host promotion gate; releasing that instance (explicit unload,
  TTL sweep, host dispose or load rollback) deactivates the gate immediately,
  so an in-flight completion from an evicted/disposed graph cannot call the
  service promotion callback. LiveHiveService additionally owns a memory-only
  per-live service generation token: a new load/migrate deactivates the
  previous token synchronously before awaiting host load (closing the
  replacement window) and installs the new token only after a successful load,
  restoring the old token if a failed load leaves the old graph loaded. Plain
  service unload leaves the service token armed while the host gate
  deactivates the released graph; a host-internal late-result reload (Honey
  path) therefore gets a fresh active graph gate with the same armed service
  callback, so a never-triggered lazy bee can promote on its later activation.
  After migrate or a newer service load the old token remains inactive, so an
  old generation's host-internal late reload cannot write into the newer live.
  Late-result reload bindings are computed at reload time from the current
  instantiated session map, overlaid on original bindings for lazy bees that
  never created a session.
- `GraphBindingStore` and its waxd/ControlServer/GraphHost/instantiateForagers
  wiring are removed. No current flow reads or writes
  `<daemonDir>/graph-bindings.json`; the old file is left untouched on disk
  for a later owner decision.
- Concept budget: `lazy_once` extends the existing fresh binding mode/target;
  it adds no registry, tracker or durable state. Pending promotion is owned by
  the per-load lazy executor target and its host callback and is released with
  the load; a memory-only per-graph `promotionGate` owned by the host registry
  (deactivated on release/dispose) and a memory-only per-live `LoadGeneration`
  token owned by LiveHiveService (replaced/deactivated on new load or migrate,
  retained across plain unload for internal late reload) guard races. Binding
  truth remains exclusively `live.json` (with the service's in-memory cache
  mirror), and sessions remain owned by the global registry.

### 9.3 Busy checks, graph unload and late results

**H2 busy part — implemented (M20c1):** busy-session checks were removed from
binding validation and graph load/instantiate/restore, and `allowBusySessions`
and the `busy-session` binding issue were deleted. Busy is handled only when
actually submitting a prompt to the native session (non-queue adapter raises
`SessionBusyError`, 409 `session-busy` on synchronous surfaces; DSH/queue-capable
adapter FIFO queueing). Delivery surfaces only acknowledge field handoff (202);
a refused activation is logged/dropped under the current placeholder policy,
not an HTTP binding/load error.

**Pending / not implemented (TODO/TBD, H2b/H3/H4):** graph loadedness and a
forager waiting for a native receipt are to be decoupled. Unloading/disposing a
graph must not dispose or unsubscribe an in-flight forager waiter; when the
receipt arrives, the result attempts to return to the graph (reloading its
snapshot if unloaded), and if it cannot be attributed to a graph, it goes to the
ownerless reply receiver pending design under dispatch. Redesign of late-result
wait ownership and graph unload is pending; the current mechanism that extends
the whole old instantiated executor until all pending executions finish is
**not approved** as the final architecture.

Late-result retry schedule, conflict/overwrite policy when multiple outcomes
target one node, exhaustion behavior, unload snapshot-failure behavior, and
late-result reload semantics are also not final. Current code (notes only):
retry delays `[100, 250, 1000] ms`, outcomes kept in a per-node map that
overwrites an earlier outcome for the same node, retry exhaustion leaves the
outcome pending; failed unload snapshot keeps the graph loaded; successful
unload detaches immediately and late outcomes attempt to reload the graph; old
executor stays alive while pending. None of these are guaranteed final rules.

### 9.4 Topology migration and in-place editing

**Pending / not implemented (TODO/TBD, H11):** owner vision is that topology
edits should happen in place on a loaded graph without an unload. Current
`migrate` (unload, write new `live.json`, load again; on failure restores
previous `live` file but not a reloaded graph; restores Honey only when graph
revision is unchanged) is temporary until the in-place design is done. Do not
treat its rollback scope as the final topology change contract.

## 10. Dispatch and ephemeral graphs

**Implemented (M20c3) for C5 typed validation and C5e parts:** non-addressable
ephemeral graphs and Rest/no-future cleanup. **Pending / not implemented
(TODO/TBD):** arbitrary on-the-fly graph/node dispatch and the ownerless reply
receiver.

- Dispatch is redesigned around arbitrary nodes/graphs created on the fly, not
  a hard-coded single-forager graph. Any appropriate Bee kind/configuration may
  be dispatched. (TBD)
- Missing session choice is a typed business/binding error, not `TypeError` /
  500. Implemented typed messages (M20c3):
  `forager '<id>' has no session binding` and
  `fresh binding needs an explicit harness`.
- Ephemeral graphs are marked `ephemeral`; no new silent state is added.
  - They must be unaddressable from every external surface: public trigger,
    answer, inspect, output, save, unload, load/migrate, list and CLI/HTTP must
    not reach them even if an id is known or inferred. Merely hiding a generated
    id is insufficient. (Implemented M20c3.)
  - Schedulers may target an ephemeral graph (for example a delayed trigger).
  - Destruction condition: the graph is at Rest **and** has no future scheduled
    delivery (`at` unfired counts as future; `every` always has a future
    occurrence; no scheduler/empty triggers has none). If a future schedule
    remains, it stays alive until then. (Implemented M20c3.)
- Results with no owning caller use a dedicated ownerless reply receiver, also
  usable by other ownerless result paths. Receiver design and integration are
  deferred (`TBD`).
- Dispatch still returns `202 { ok:true }`, never output or a run handle, and
  never creates a persisted LiveHive, catalog entry, Honey file, `runId` or
  `traceId`.

Current implementation (M20c3 slice; full C5/C5e redesign still TBD):

- Creates an ephemeral single-forager graph with internal bee id `bee`, prompt
  `{{message}}`; accepts either `sessionParams` or existing `sessionId`
  (conflict checks for existing). Fresh sessions need a project and, in a
  multi-harness registry, an explicit harness; a single-harness registry still
  resolves its only harness. Validation failures before load are typed `400
  bad-request`: missing session choice (`forager 'bee' has no session
  binding`), missing project for fresh (`dispatch needs a project for a fresh
  session`), ambiguous multi-harness missing explicit harness (`forager 'bee'
  fresh binding needs an explicit harness` via `BindingValidationError`), and
  empty/whitespace-only string input in both HTTP and service validation.
  Invalid object/other-root input stays `400 bad-request`. An accepted dispatch
  returns `202 {ok:true}` with no output or run id; activation failures after
  handoff still follow the current error+drop placeholder.
- The existing `statusOf(graphId)` read surface carries an optional
  `ephemeral: true` marker for loaded ephemeral graphs only; normal status
  output is unchanged. Public `LiveHiveService` operations by id (`trigger`,
  `answer`, `save`, `unload`, `load`, `new`, `instantiate`, `migrate`) and
  `LiveHiveReadService` `inspect`/`output` treat an ephemeral id as `not-found`
  (HTTP 404, CLI exit 1 with `code=not-found`); `list` excludes it and no
  `live.json`, catalog entry or Honey file is created. Host-internal
  `trigger`/`answer`/`statusOf`/`bindingsOf`/`outputsOf`/`unload` still serve
  `DispatchService` and the late-result path.
- Release is observed at Rest and requires the scheduler to report no future
  occurrence (`SchedulerService.hasFuture`): a future `at` keeps the ephemeral
  graph loaded while resting until it fires and the graph returns Rest; an
  `every` trigger always has a future occurrence so the graph stays loaded; a
  graph without schedules releases at Rest as before. Unload stops the
  scheduler through the existing host unload path; normal graphs keep their
  Rest/Honey behavior.
- Arbitrary on-the-fly graph/node dispatch and the ownerless reply receiver are
  still TODO/TBD.

## 11. Public messages, API and CLI shapes

### 11.1 Surface rules

- One daemon, one `127.0.0.1` loopback HTTP endpoint, bearer token (32 random
  bytes hex generated per start by default), one state root. Only
  `127.0.0.1` accepted.
- Public status projection hides internal engine identities: public status is
  `{ rest, hovered, nodes, recovery?, residency }`; `graphId` and
  `graphRevision` never appear. `nodes` includes per-node state and a `gathers`
  count. Public outputs use `{ liveId, outputs: [{ nodeId, value }] }` sorted
  by node id; output after unload is 404 and output is not run history.
- **Temporary surface default (H9):** HTTP/CLI input packaging is not core
  contract and must remain easy to replace/decouple. Current mapping:
  - input string -> `{ message: string }`; object -> same object as Value
    (not stringified; nested fields stay fields).
  - trigger/answer allow empty string; dispatch rejects empty/whitespace string
    in HTTP and service validation.
  - any other root (array, number, boolean, null) is 400 `bad-request` for
    HTTP input; invalid JSON root or invalid CLI JSON exits 2.
  - CLI `--input-json` and `--input-file` are mutually exclusive and cannot mix
    with `--input` (or positional dispatch input); dispatch has legacy string
    precedence `--input` over positional. A future UI/ingress may replace these
    rules.

### 11.2 HTTP routes

```text
POST /lives
  body: LiveHive | { live: LiveHive, project? }
  ok:   { ok: true, liveId, status }

POST /lives/load
  body: { liveId, path?, live?, project? }   // path and live mutually exclusive
  ok:   { ok: true, liveId, status }

POST /lives/instantiate
  body: { templateId, liveId, overrides?, project? }
  ok:   { ok: true, liveId, status }

POST /lives/trigger
  body: { liveId, beeId, input }             // temp input mapping
  ok:   202 { ok: true }

POST /lives/answer
  body: { liveId, beeId, input, token? }
  ok:   202 { ok: true }

POST /lives/save
  body: { liveId } -> { ok: true, status }

POST /lives/unload
  body: { liveId } -> { ok: true, unloaded: true }

POST /lives/migrate
  body: { liveId, hive, project? }
  ok:   { ok: true, liveId, status }

GET /lives
  ok: { ok: true, lives: [{ liveId, state, status?, catalog? }] }

GET /lives/:id/inspect
  ok: { ok: true, liveId, status?, outputs, catalog? }

GET /lives/:id/output
  ok: { ok: true, liveId, outputs }         // 404 if unloaded

GET /templates
  ok: { ok: true, templates }

POST /templates
  body: HiveTemplate | { template: HiveTemplate }
  ok:   { ok: true, templateId }

POST /dispatch
  body: { input, sessionParams?, sessionId?, project? }
  ok:   202 { ok: true }                    // delivery; typed 400 before handoff

GET /guards
  ok: { ok: true, guards: [PendingGuardSummary] }

POST /guard/decide
  body: { requestId, decision: "allow_once" | "reject_once" | "cancelled" }
  ok:   { ok: true, requestId, decision }

GET /sessions
  ok: { ok: true, sessions: [{ sessionId, harness, projectId, busy, bound }] }

POST /sessions/close
  body: { sessionId } -> { ok: true, closed: true }

POST /sessions/sweep
  body: {} -> { ok: true, report }

GET /health
  ok: { ok: true, harnesses, pid, startedAt }
```

- `project` shape is exactly `{ id: string, directory: string }`; max id 256,
  directory path cap 4096. Session params exactly `{ harness?, model?, reasoning? }`.
- `POST /lives`/`load`/`instantiate` on an already loaded id -> 409 conflict.
  `save`/`unload` missing loaded id -> 404 not-found. `unload` while unsafe or
  locked -> 409 conflict.
- No run/wake/trace route, no per-request id, no queue-status route, no spread
  route, no legacy graph/catalog/run routes, no aliases. `wax live migrate` is
  an explicit structure change, not a Honey layout migration route.
- `inspect` on an unloaded listed/cached live returns catalog identity and empty
  outputs; on unknown id 404. `output` requires loaded.

### 11.3 CLI

```text
waxd (--harness <codex|dsh> | --harnesses <codex,dsh>) [options]
  options: --codex-exe <path> --dsh-root <path> --state-root <dir>
           --apiary <id> --daemon-dir <dir> --port <n>
           --session-ttl-ms <n> --session-sweep-interval-ms <n>
           --guard-timeout-ms <n> --max-wait-ms <n>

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

- `wax live inspect <liveId> --json` prints raw inspect response. Delivery
  commands report accepted only (`accepted` or `{ok:true}` with `--json`),
  never outputs or ids.
- **Waxd timeout options (implemented M20a3; C3/D10):** `--guard-timeout-ms <ms>`
  exposes positive-integer `guardTimeoutMs` (default **120000**, max
  **2147483647**); `--max-wait-ms <ms>` exposes host `maxWaitMs` using the
  host option's non-negative-integer validation (default **30000**, max
  **2147483647**, 0 means no waiting). Fractional, unsafe and overflow values
  are rejected. ControlServer accepts both options and threads them into the
  host/runtime and the GuardBroker fallback. `waxd --help` and `waxd -h` print
  the usage line and exit 0 without starting adapters or a daemon.
- `--harness` filters/validates adapters, not a per-harness daemon selector.
- Removed commands (`wax wake`, `wax live wake`, `wax queue`, `wax run`, `wax
  daemon`, `wax status/log/honey/composition/mcp`, etc.) are usage errors exit
  2 with no aliases.

### 11.4 Error responses

HTTP errors use `{ ok: false, code, error, ...metadata }`. Known mappings:

| status | code | when / extra fields |
| --- | --- | --- |
| 400 | `bad-request` | invalid JSON/body/field/root, invalid live/template/params, invalid composition/bindings/project, invalid answer node, dispatch validation (missing session/project, ambiguous fresh harness, empty/whitespace string input) |
| 401 | `unauthorized` | missing/invalid bearer token |
| 404 | `not-found` | unknown route/live/session/guard, output of unloaded live |
| 405 | `method-not-allowed` | wrong method for route (allow header) |
| 409 | `conflict` | already loaded, unsafe unload, hover not open/token mismatch, guard already settled, dispatch session param conflict, instantiate conflict |
| 409 | `session-busy` | non-queue adapter cannot admit concurrent execution |
| 409 | `approval-timeout` | execution cancelled with approval-timeout provenance |
| 409 | `execution-cancelled` | other cancelled execution |
| 409 | `guard-expired` | decision after guard expiry |
| 409 | `honey-incompatible` | legacy/incompatible Honey snapshot; generic message, no absolute path |
| 413 | `too-large` | request body over max bytes |
| 415 | `unsupported-media-type` | POST without JSON content type |
| 429 | `bee-receptor-full` | receptor full; `{liveId, beeId, pending, limit, policy}` |
| 429 | `bee-receptor-block-timeout` | block timeout; same plus `waitedMs` |
| 500 | `internal` | unknown/internal fault; message sanitized, no prompt/output/token |

`DispatchSessionNotFoundError` maps 404; `DispatchConflictError` 409 conflict;
`DispatchValidationError` maps 400 `bad-request` with its safe business
message; `BindingValidationError` maps 400 `bad-request` (the missing
explicit-harness issue surfaces its deterministic message, other binding issues
stay generic). An ephemeral graph id is `404 not-found` on public live routes.
Unknown answer node/not-user 400; no hover/token mismatch 409 conflict. A
legacy Honey error is returned without path. Forager failed/unknown -> 500
`sanitized internal`, never a native message. Run ids never appear.

## 12. Persistence, layout and state

### 12.1 Current layout (baseline)

```text
<stateRoot>/                                  default ~/.wax
  lives/<liveId>/live.json
  templates/<templateId>.json
  apiaries/<apiary>/compositions/<liveId>/honey/
    field.json
    scheduler.json

<daemonDir>/                                  default ~/.wax/waxd
  sessions.json                               ConversationStore records
  live-catalog.json
  graph-bindings.json                         legacy file (left untouched; never read or written)
  token                                       secret bearer token file
  server.json                                 discovery metadata
  daemon.lock
```

- `HoneyStore` currently derives the `apiaries/<apiary>/compositions/<liveId>/
  honey` path. Apiary and composition/live ids must be safe directory segments
  (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`).
- `live.json` is the source of topology/explicit binding; `templates/` holds
  saved templates. `live-catalog.json` is a durable identity/load-state index;
  on daemon start phantom `loaded` entries from a previous process are cleared.
- Legacy `graph-bindings.json` is not read or written by any current flow and
  is left untouched on disk for a later owner decision. Promoted `fresh_once`
  sessions are ordinary `live.json` `bindings` entries.
- No `runs/` directory or run-record file exists. No log directory exists in
  Honey. Last outputs are not persisted.

### 12.2 Target Honey layout and migration

**Pending / not implemented (TODO/TBD):** target snapshot location is
`<stateRoot>/lives/<liveId>/honey/field.json` and `.../scheduler.json`, beside
the LiveHive's `live.json`. Migration of existing
`apiaries/<apiary>/compositions/.../honey` state, compatibility during
transition, and removal of old directories are **TBD / open**. Do not silently
move or delete old state; Scheduler bookkeeping and snapshots stay readable by
the current code until a migration slice exists.

### 12.3 Snapshot contents and strictness

Current `field.json` schema v2:

```text
{
  schemaVersion: 2,
  compositionId: liveId,
  graphRevision: <12-hex internal content hash>,
  rest: boolean,
  nodes: {
    [beeId]: {
      receptor?: [{ value, enqueuedAt }],
      pending?: { value },
      active?: { value },
      hover?: { token, kind, compositionId, nodeId, expiresAt?, meta? },
      hoverPheromone?: { value },
      gather?: GatherSnapshot,
      lastActivatedAt?: ISO timestamp,
      state?: object
    }
  }
}
```

- Current gather snapshot for assemble: `{ strategy: "assemble", groups:
  [{ key?, entries: {type: [entry...]} }] }` (FIFO incomplete packets;
  multiple packets and duplicate keys allowed; no `tombstones` written).
  Batch: `{ strategy: "batch", groups: [], batch: { type: [entry...] } }`
  (no `tombstones` written).
- Honey v2 parse is strict: exact top-level/node/gather keys (except the
  retired gather `tombstones` tolerance below), unknown fields, unknown hover
  kind, wrong types, bad timestamps fail closed as `HoneyIncompatibleError` ->
  409 `honey-incompatible`. Legacy schema 1/old format is never migrated or
  deleted.
- Restore rejects mismatched `compositionId` or `graphRevision`, unknown nodes,
  completed assemble packets, active gather, keyed groups without a key when
  `groupBy` is configured, keyed groups when no `groupBy` is configured,
  per-type counts above a slot's `count`, `groups.length` over
  `assembleQueueMax`, and batch queues over `typeQueueMax`. Multiple/duplicate
  packet keys when grouped and multiple unkeyed packets are accepted. User
  hover resumes; guard/timer hover is not restored and never auto-allowed.
  Restored active waits for its own result and is not replayed.
- **No tombstones (implemented M20b2):** persisted Honey stays
  `schemaVersion: 2`; no schema version bump occurs. New `field.json` writes
  never emit `tombstones`. Honey v2 parsing accepts legacy `tombstones` inside
  persisted gather state (assemble or batch) without validating its contents
  (any JSON value) and ignores it; unknown other gather fields are still
  rejected. Restore never reapplies legacy tombstones as closed keys. No other
  v2 schema change is introduced by tombstone removal.

### 12.4 Load, save, unload, lazy loading and migration

- `load`: read `live.json` and Honey when present; memory becomes authoritative.
  Disk changes while loaded are ignored until save/unload. A missing Honey
  snapshot starts an empty field.
- **Lazy load (H10, implemented M20a3):** on trigger/answer, an unloaded
  LiveHive is loaded whenever its `live.json` exists. If a Honey snapshot exists
  it restores as before; if no Honey snapshot exists the graph loads with an
  empty field (`restoreHoney: false`). Incompatible existing Honey still fails
  closed; missing `live.json` remains not-found. Honey is optional, not a lazy
  load precondition. `LiveHiveService.honeyForGraph` must match the host's
  lookup: the service checks existence only to choose restore versus empty,
  while the host performs restore and flush. Only a concurrent load that
  already registered the graph is suppressed; post-registration failures
  propagate.
- `save`: host settles current work up to `maxWaitMs`, snapshots field and
  scheduler to Honey (if configured), then updates `live.json`; a failed flush
  leaves memory intact. Does not persist last output or adapter queue.
- `unload`: host snapshots Honey then releases runtime and stops schedulers; a
  running native activation is detached and its late result follows the
  late-result path; sessions remain. On successful host unload `live.json` is
  updated. Current code keeps old executor alive for pending work (not final,
  §9.3); failed snapshot behavior is TBD H4.
- Idle unload: when no field mutation for `idleTtlMs`, host may snapshot and
  release the runtime even with active/hover/open gather; pending guard blocks it.
  TTL defaults: **30 min** when Honey is configured (D9, configurable);
  otherwise 0 in current code. Inspect/output do not refresh TTL.
- `migrate`: current unload/reload replacement described in §9.4, temporary.
- `live.json`, `field.json`, `scheduler.json` and template files are
  individually atomic (same-directory temp file, permission `0600` where
  applicable, fsync, rename; best-effort directory fsync, skipped on Windows).
  They are not a cross-file transaction; crash ordering/consistency is not
  final (§13).
- Scheduler state (`scheduler.json` schema 1) records per-trigger `at` fired /
  `every` next due plus transient `unconfirmed` marker. Occurrence is marked
  durable before callback; missed intervals coalesce instead of replaying a
  burst; crash inside callback reports once without replay; callback failure
  reports and stops. No final schedule-template semantics yet (H14).

## 13. Error handling, temporary drop behavior and TBD list

### 13.1 Final design: not defined

The owner has not defined final error handling/extreme recovery. The following
are explicitly deferred or **TBD**, not final guarantees:

- Backpressure/freeze/resume, overload policy, default queue TTL (D3), default
  receptor overflow policy and block timeout (D6), block waiter order (D7).
- Process stop/restart under failure (SIGINT/SIGTERM/SIGKILL, uncaught
  rejection/exception containment, logging/shutdown policy).
- Power loss, disk corruption and multi-file consistency across `live.json`,
  `field.json`, `scheduler.json`.
- Native child exit/orphan handling and uncertain submit/stop outcomes (H8).
- Field recovery when a restored active's native result is unreachable; no
  automatic replay of side-effecting work.
- Partial fan-out, gather timeout/abort for incomplete packets or batch, and
  final target-full handling for internal move/spread (R9 is temporary).
- Observability destinations/query surfaces beyond approved direction (§14).
- Guard later changes for error handling; late-result retry/unload ownership
  (H3/H4/H2b); topology in-place migration (H11).
- Dispatch arbitrary graph/node construction and the ownerless reply receiver
  (C5/C5e remainder).

### 13.2 Temporary current policy: error + drop

Until replaced:

1. A failed activation clears active, logs a typed failure (when a log sink is
   present), and drops that input. The same Bee continues with its next
   receptor entry; other Bees/LiveHives continue. No replay of side-effecting
   work. A forager's empty or whitespace-only rendered prompt follows this path
   via a typed `ForagerExecutionError` `failed` outcome without calling the
   Workspace/adapter (§3.2, M20b3).
2. An internal move or spread emission to a full target receptor drops that
   copy/item and logs it; no retry, no blocking, other spread copies still
   emit. R9 is approved only as a temporary rule.
3. Assemble/batch typed input errors fail that input and drop it; group/batch
   state otherwise remains. Ordinary types are matched in declaration order
   (first hit wins); unmatched input is captured whole by a configured
   `default` type (M20b1) and only errors when no `default` exists. A missing
   read path is filled from the ordinary type's `fallback` when defined (R8,
   implemented M20b1) and only errors/drops without a matching fallback entry.
   Remaining drop cases are full batch queues (`typeQueueMax`) and a new
   assemble packet required while `groups.length >= assembleQueueMax`
   (M20b2); missing/empty group keys are typed rule errors.
4. Code-block runtime throw/timeout/wrong result type or missing/empty group
   key is a typed rule error and input is dropped.
5. No freeze, backpressure wait, retry or replay for these internal errors.
6. `trigger`/`answer` receptor overflow is returned synchronously to the caller
   (`reject` 429 or `block` wait/timeout), outside this internal drop path.
7. Logs are emitted only when an `onLog` sink is supplied; the default `waxd`
   composition does not supply one, so these records are currently discarded.
8. A restored active whose native result belongs to a previous daemon process
   cannot be completed by a new process; it stays active until a later
   delivery or operator action. This is a temporary recovery limitation, not
   final semantics.
9. Dispatch validation before handoff is a typed `400 bad-request` (C5
   business-error part, M20c3): missing session choice (`forager 'bee' has no
   session binding`), fresh missing project, ambiguous multi-harness fresh
   missing explicit harness, and empty/whitespace string input. After an
   accepted `202` handoff, activation failures (including busy) still follow
   the error+drop placeholder.

## 14. Observability

- Current known gap (C7): the default `waxd` does not wire runtime `onLog`,
  host cleanup/scheduler events `onEvent`, or a persistent request-log sink
  (`logger` defaults to no-op). `inspect` and `output` are the observable
  surfaces today; per-node `gathers` count exists. No log file is defined in
  Honey. Runtime/host event metadata includes lifecycle/drop/failure types such
  as `pheromone.rejected`, `node.failed`, `runtime.restored`,
  `graph.cleanup-failed`, `graph.catalog-failed`, `scheduler.trigger-failed`,
  `scheduler.unconfirmed`; many are discarded by default today.
- **Pending / not implemented (TODO/TBD), C7:** wire runtime log callbacks,
  host events and metadata-only request logger into the default daemon; add a
  log file, drop/failed counters and a query surface. Exact locations,
  formats, severity, retention, counters, and query endpoints/routes are
  **TBD** pending that follow-up design.
- Hard rule: logs/events never contain prompt, model output or token bodies.
  They may carry node/edge ids, event/outcome, counts, error classes/codes and
  non-body metadata. Explicit field outputs use explicit routes only. Request
  logs contain method, sanitized path, status, duration and code/error class,
  never body or token.

## 15. Defaults, constants and limits

### 15.1 Approved implementation and runtime defaults

| Area | Default / rule | Status |
| --- | --- | --- |
| Runtime `queueMax` | `live.json` `runtime.queueMax` positive integer, default 1024; internal runtime default 1024 | Approved D2; implemented M20 A1/A3 |
| Runtime `minIntervalMs` | `live.json` `runtime.minIntervalMs` positive integer, default 500 ms; optional per-Bee `minIntervalMs` override; no hard 1000 floor | Approved R12; implemented M20 A1/A3 |
| Runtime `queueTtlMs` | Current 7 days (604800000 ms), only receptor waiting entries expire | Semantics R10 approved; default D3 TBD |
| Gather `typeQueueMax` | 256; batch only (rejected on assemble) | Batch default D4 approved; implemented M20b1 |
| Gather `assembleQueueMax` | Positive integer, default 256; assemble-only config; maximum incomplete packets/groups across all keys for that gather; existing room accepted at bound; needing a new packet at bound is typed `GatherInputError` log + drop with existing packets unchanged | Approved R1; implemented M20b2 |
| Tombstones | Removed (D5); no writer or emitter; legacy v2 entries accepted and ignored on restore; `schemaVersion` stays 2 | Implemented M20b2 |
| Receptor overflow | Current default `reject`; `block` default timeout 30 s, FIFO waiting | Current implementation; final defaults/order D6/D7 TBD |
| Guard timeout | Option `guardTimeoutMs`, positive integer, default 120000 ms, max 2147483647 ms; waxd CLI `--guard-timeout-ms`; runtime sole deadline, broker fallback only | Default/semantics C3/H6 approved; CLI/config exposure implemented M20a3 |
| Idle LiveHive TTL | 30 min with Honey configured, configurable; 0 = disabled; pending Guard blocks unload | Approved D9 |
| Host `maxWaitMs` | Default 30000 ms; waxd CLI `--max-wait-ms` (non-negative integer, max 2147483647 ms, 0 = no waiting); observation bound for settle/save/dispatch | Approved D10; implemented M20a3 |
| Waxd state root | `~/.wax` | Approved D11 |
| Waxd daemon dir | `~/.wax/waxd` | Approved D11 |
| Waxd apiary | `default` | Approved D11 |
| Waxd session TTL / sweep | 2 h (7,200,000 ms) / 60 s | Approved D11 |
| ControlServer max body | 1 MiB (1,048,576 bytes) | Approved D12 |
| ControlServer session TTL / sweep | 0 (disabled) / 60 s | Approved D12 |
| ControlServer graph sweep | 60 s | Approved D12 |
| ControlClient timeout / response cap | 30 s / 2 MiB; max timeout 2,147,483,647 ms | Approved D13 |
| Codex adapter timeouts | initialize 30 s, request 60 s, close-terminal 30 s, stop 5 s | Approved D14 |
| DSH/ACP adapter timeouts | initialize 30 s, session ops 30 s, stop 5 s | Approved D15 |
| Codex probe | timeout 15 s; minimum version 0.166.0, reject startup if lower | Approved D16 |
| ConversationStore lock | wait up to 2 s; stale lock 30 s | Approved D17 |
| DSH inline images | No WAX byte cap; adapter inlines readable images when enabled, otherwise emits an adapter-owned reference manifest | D18 implemented M20b3 |
| Worker default timeout | 60000 ms, `worker.config.timeoutMs` positive integer | Approved R17; implemented |
| Worker per-stream output cap | 65536 bytes (64 KiB), `worker.config.outputLimitBytes` positive integer | Approved R17; implemented M20a2 |
| Worker kill cleanup | 5 s kill grace; 2 s `taskkill` wait | Approved D21b |
| Code rule timeout | 100 ms synchronous | Approved D22 |
| `Workspace.replace` | 10 s default settle wait | Existing owner-constrained behavior |

### 15.2 Public validation limits (D19/D19b)

Approved and currently retained:

- Public HTTP/API id strings: at most **512** characters (non-empty, no
  control characters); `roleLabel` at most **256**.
- `liveId`: at most **128**, safe filename/directory segment rules; rejects
  path separators and `.`/`..`. `templateId`: at most **128**, filename-safe
  regex and not `.`/`..`.
- HTTP request path at most **2048**; public body/path fields such as live
  `path`, project directory and string input at most **4096**.
- Bearer token and answer hover token at most **4096**.
- `project.id` at most **256**.
- Guard client parsing caps remain: summary at most **4096**, request/execution
  ids at most **512**, error messages at most **1024**; client error code
  syntax and response parsing caps retained.
- ControlClient response body at most **2 MiB**; ControlServer body at most
  **1 MiB** by default.
- Guard settled-request memory currently retains **256** request ids; this is
  an internal bound, not a public contract.

## 16. Known implementation gaps checklist

Checked rows are implemented. Unchecked rows are **Pending / not implemented
(TODO/TBD)** and remain contract differences, not optional cleanup:

- [x] Remove attachment classification from WAX runtime/forager/user; deliver
  all normalized `{ path: string | null; mediaType?: string }` hints; keep user
  `image`/`file` names as non-empty attachment-count checks; remove synthetic
  prompt and 25 MiB DSH cap (M20b3 C2/R15/D18).
- [ ] Rename schema-visible rules already covered by public docs; keep
  `live.json`/HiveTemplate top-level lenient, subobject/Honey strict.
- [x] Schedule any Bee including control kinds (M20a3 C1); schedule input
  template remains TBD until H14 design.
- [x] Dispatch typed business errors (missing session/project, ambiguous
  multi-harness missing harness) and empty/whitespace input validation: HTTP 400
  `bad-request`, never 500; single-harness default preserved (M20c3, C5
  business-error part).
- [x] Ephemeral graphs non-addressable from every public service/HTTP/CLI
  surface (404 not-found) and released only at Rest with no future scheduled
  trigger (`at` unfired / any `every`); normal Rest/Honey unchanged (M20c3,
  C5e 1/3).
- [ ] **Pending / not implemented (TODO/TBD):** dispatch redesign remainder —
  arbitrary on-the-fly graph/node dispatch and ownerless reply receiver
  (C5/C5e).
- [x] Guard timeout external waxd/CLI configuration; default 120 s retained
  (M20a3 C3).
- [x] Gather config and matching layer (M20b1): reserved `default` type
  (`{count}` assemble, `{}` batch), ordered first-hit matching, whole-Value
  `default` entries, per-ordinary-type `fallback` map, assemble-only
  `assembleQueueMax` (default 256, parsed/stored), batch-only `typeQueueMax`
  (default 256), and codec round-trip.
- [x] Gather queue/persistence redesign (M20b2): bounded FIFO packets with
  `assembleQueueMax` packet-count runtime behavior (overflow typed
  `GatherInputError` log + drop), merged full `lastOutput`, R20 inspect counts,
  `schemaVersion: 2` without written tombstones and shape-tolerant legacy
  tombstone ignoring.
- [x] Forager prompt/read decoupling, projection, empty prompt sends nothing,
  no built-in reads (M20b3 R13/R14).
- [x] Worker cwd anywhere without project containment; configurable
  `outputLimitBytes` default 65536; configurable `timeoutMs` default 60000
  (M20a2 R16/R17).
- [x] Spread R23 relaxations: empty target sets, duplicate ordered list
  targets, empty cleave path arrays (M20a2 R23).
- [x] `live.json` `runtime.minIntervalMs` default 500, per-Bee `minIntervalMs`,
  and `runtime.queueMax` default 1024 (M20 A1/A3).
- [x] Guard timeout `--guard-timeout-ms` default 120000 and host
  `--max-wait-ms` default 30000, both bounded at 2147483647 ms (M20a3 C3/D10).
- [x] Remove busy-session checks from binding validation and graph
  load/instantiate/restore, and delete `allowBusySessions`; busy is handled
  only at prompt-submission admission (M20c1, H2 busy part).
- [x] `fresh_once` lazy creation, first-success promotion writing
  `bindings[nodeId] = sessionId` into `live.json`, removal of legacy
  `graph-bindings.json` read/write wiring and leaving the old file untouched
  (M20c2, H1/D20).
- [ ] **Pending / not implemented (TODO/TBD):** decouple unload from waiter;
  late-result/unload redesign remains TBD (H2b/H3/H4).
- [x] Lazy load when only `live.json` exists (Honey optional) (M20a3 H10).
- [ ] **Pending / not implemented (TODO/TBD):** H11 in-place topology editing
  design; retire or redefine current migrate.
- [ ] **Pending / not implemented (TODO/TBD):** Honey layout migration to
  `lives/<liveId>/honey/...`; H13 final `HiveTemplate` public shape.
- [ ] **Pending / not implemented (TODO/TBD):** observability wiring, log file,
  counters, query surface; metadata-only logging is an implemented hard rule.
- [ ] **Pending / not implemented (TODO/TBD):** final error-handling design for
  D3/D6/D7, H8, R9, gather timeout, process/crash recovery.
- [ ] **Pending / not implemented (TODO/TBD):** plugin-defined Bee kinds;
  RoleLabel injection/final semantics beyond label-only metadata; optional
  standardization of the adapter-owned non-image attachment manifest.

## 17. Open questions requiring owner/design decisions

1. Late-result wait ownership, reload/unload mechanics, retry and conflict
   policy (H2/H2b/H3/H4).
2. Error handling defaults D3/D6/D7, H8 uncertain outcome semantics, R9 final
   target-full policy, gather timeout and extreme recovery.
3. In-place topology editing semantics and retirement of unload/reload migrate
   (H11).
4. Schedule value template with time variables and persistence of last-fire
   times (H14); schedule target C1 is implemented (M20a3).
5. Dispatch arbitrary graph construction details and ownerless reply receiver
   design (C5/C5e remainder); typed missing-session/fresh-harness errors, blank
   input validation, ephemeral non-addressability and Rest+no-future cleanup
   are decided and implemented (M20c3).
6. Honey layout migration plan from apiaries path to lives path; existing
   state handling.
7. Observability log destination/format/retention, drop/failed counter and
   query surface (O4–O6).
8. `HiveTemplate` exact public shape (H13).
9. Plugin-defined Bee kinds: their public contract and loader slice.
10. `RoleLabel`: final public semantics beyond the current comment/label-only
    behavior.
11. Final non-image attachment manifest format, if the owner chooses to
    standardize what is currently adapter-owned and not fixed by this contract.
12. Eventual error-handling changes to guard semantics (current guard
    timeout/decision behavior and option names are settled).
