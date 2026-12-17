/**
 * Defaults and bounds shared by the composition parsers.
 *
 * The queue defaults only seed `defaults` in a composition. `typeQueueMax` is
 * the batch per-type gather queue bound and `assembleQueueMax` the assemble
 * incomplete-packet bound, each carried in the gather config.
 */

export const DEFAULT_MIN_INTERVAL_MS = 500;
export const DEFAULT_QUEUE_MAX = 1024;
export const DEFAULT_QUEUE_TTL_MS = 604_800_000;
export const DEFAULT_TYPE_QUEUE_MAX = 256;
export const DEFAULT_ASSEMBLE_QUEUE_MAX = 256;
