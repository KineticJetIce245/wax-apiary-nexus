/** LiveHive model: bees, beelines and the two persisted documents. */

import type { FilterConfig, JsonValue } from '../runtime/index.js';

export const BEE_KINDS = [
  'forager',
  'worker',
  'condition',
  'counter',
  'spread',
  'gather',
  'user',
] as const;

export type BeeKind = (typeof BEE_KINDS)[number];

export type BeelineWhen = 'true' | 'false' | 'continue' | 'done';

export const SESSION_MODES = ['reuse', 'fresh_once', 'always_fresh'] as const;

export type SessionMode = (typeof SESSION_MODES)[number];

/** Parameters used when a forager bee creates a native session. */
export interface SessionParams {
  readonly harness?: string;
  readonly model?: string;
  readonly reasoning?: string;
}

/** One execution position in a LiveHive. The record key is its beeId. */
export interface Bee {
  readonly kind: BeeKind;
  readonly config: Readonly<Record<string, unknown>>;
  /** Dot paths the Bee needs from the delivered value. */
  readonly reads?: readonly string[];
  /** Dot paths that must be present in the filtered reply. */
  readonly writes?: readonly string[];
  /** Static values for missing read paths. */
  readonly fallback?: Readonly<Record<string, JsonValue>>;
  /** Optional output gate applied before the writes check. */
  readonly filter?: FilterConfig;
  /** Optional per-Bee pacing override in milliseconds; positive integer. */
  readonly minIntervalMs?: number;
  /** Beeline ids whose `fromBee` is this bee. */
  readonly outgoing: readonly string[];
  /** Human-readable only; it never participates in routing or binding. */
  readonly roleLabel?: string;
  readonly sessionMode?: SessionMode;
}

/** One directed connection between two bees. The record key is its beelineId. */
export interface Beeline {
  readonly fromBee: string;
  readonly toBee: string;
  /**
   * Branch outcome: `true`/`false` for a condition beeline and
   * `continue`/`done` for a counter beeline. A normal edge has no outcome
   * label, and a spread's targets live in its config rather than in beelines.
   */
  readonly when?: BeelineWhen;
}

/**
 * One time configuration; it is not an execution identity. A scheduled wake
 * may target any Bee and uses the existing empty text input because a LiveHive
 * schedule has no input field.
 */
export interface Schedule {
  readonly scheduleId: string;
  readonly targetBee: string;
  /** Exactly one of `at` and `everyMs` is present. */
  readonly at?: string;
  /** Positive integer milliseconds; scheduled wakes use the empty input value. */
  readonly everyMs?: number;
}

/** Structure shared by a saved template and a live hive. */
export interface HiveGraph {
  readonly bees: Readonly<Record<string, Bee>>;
  readonly beelines: Readonly<Record<string, Beeline>>;
}

/**
 * A loaded graph. `live.json` is the only persisted home of the bindings; there
 * is deliberately no second binding document in this layer.
 */
export interface LiveHive extends HiveGraph {
  readonly schemaVersion: 1;
  readonly liveId: string;
  /** beeId -> sessionId; only bees that need a native session appear here. */
  readonly bindings: Readonly<Record<string, string>>;
  readonly schedules?: readonly Schedule[];
  /** Composition-wide runtime defaults; omitted fields use runtime defaults. */
  readonly runtime?: {
    readonly minIntervalMs?: number;
    readonly queueMax?: number;
  };
}

/** A saved graph plus per-bee default session parameters. */
export interface HiveTemplate {
  readonly schemaVersion: 1;
  readonly templateId: string;
  readonly hive: HiveGraph;
  readonly defaults: Readonly<Record<string, SessionParams>>;
  readonly schedules?: readonly Schedule[];
}

/** One beeId -> sessionId pair. It has no identity of its own. */
export interface BeeBinding {
  readonly beeId: string;
  readonly sessionId: string;
}
