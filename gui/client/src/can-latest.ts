/**
 * Per-ID latest-value aggregation and stale detection for live CAN frames.
 *
 * Rows are keyed by `(network, extended, id)` in first-seen insertion order so fixed-row views keep
 * every CAN identifier at a stable position even across dual-bus traffic with overlapping IDs.
 */

import type { CanFrame } from './can';
import { formatCanDataHex } from './can-j1939';

/** Minimum virtual-time silence before an ID is considered stale (ms). */
const MIN_STALE_THRESHOLD_MS = 500;

/** Multiplier applied to `lastIntervalMs` when computing the stale threshold. */
const STALE_INTERVAL_MULTIPLIER = 3;

/** Maximum distinct `(network, extended, id)` entries tracked incrementally per run. */
export const MAX_CAN_LATEST_KEYS = 4096;

/** Aggregated fixed-row entry for a single `(network, id, extended)` stream. */
export interface CanLatestEntry {
  /** Stable key `${network}\0${extended ? 'ext' : 'std'}\0${id}`. */
  key: string;
  /** Most recently observed frame for this key. */
  latestFrame: CanFrame;
  /** Compact hex payload of the immediately preceding frame for this key, or `null` on first sight. */
  prevDataHex: string | null;
  /** Space-separated uppercase hex payload of the preceding frame, or `null` on first sight. */
  prevDataSpaced: string | null;
  /**
   * Byte-level change flags aligned with the bytes of `latestFrame.dataHex`.
   * All `false` on the first frame; on subsequent frames, `true` for any byte whose value changed
   * relative to the previous frame or that was newly added by DLC / CAN-FD payload growth.
   */
  changedBytes: readonly boolean[];
  /** True when the byte length differs from the previous frame (`false` on first sight). */
  lengthChanged: boolean;
  /** True when any byte changed or the payload length changed (`false` on first sight). */
  hasChanges: boolean;
  /** Total number of frames observed for this key in the aggregated sequence. */
  count: number;
  /**
   * Recent inter-frame interval (`latest.atMs - prevTimed.atMs`) when both frames have virtual
   * timestamps; preserves the last computed timed interval across untimed frames; `null` until at
   * least two timed frames exist for this key.
   */
  lastIntervalMs: number | null;
  /** Most recent non-null virtual timestamp observed for this key (`null` if never timed). */
  lastAtMs: number | null;
}

interface MutableLatestState {
  key: string;
  latestFrame: CanFrame;
  prevDataHex: string | null;
  prevCleanHex: string;
  changedBytes: readonly boolean[];
  lengthChanged: boolean;
  hasChanges: boolean;
  count: number;
  lastIntervalMs: number | null;
  lastAtMs: number | null;
}

const EMPTY_CHANGED_BYTES: readonly boolean[] = Object.freeze([]);
const ALL_FALSE_BY_LEN: (readonly boolean[])[] = [EMPTY_CHANGED_BYTES];

function allFalseBytes(byteCount: number): readonly boolean[] {
  if (byteCount <= 0) return EMPTY_CHANGED_BYTES;
  let cached = ALL_FALSE_BY_LEN[byteCount];
  if (!cached) {
    cached = Object.freeze(new Array<boolean>(byteCount).fill(false));
    ALL_FALSE_BY_LEN[byteCount] = cached;
  }
  return cached;
}

function latestKey(frame: CanFrame): string {
  return `${frame.network}\0${frame.extended ? 'ext' : 'std'}\0${frame.id}`;
}

function normalizeCompactHex(dataHex: string): string {
  if (!dataHex) return '';
  let clean = dataHex;
  for (let i = 0; i < dataHex.length; i++) {
    if (dataHex.charCodeAt(i) <= 32) {
      clean = dataHex.replace(/\s+/g, '');
      break;
    }
  }
  return clean.length === 0 ? '' : clean.toUpperCase();
}

function byteCountOfHex(cleanHex: string): number {
  return cleanHex.length === 0 ? 0 : Math.ceil(cleanHex.length / 2);
}

/**
 * Incremental per-`(network, extended, id)` latest-value accumulator.
 *
 * Preserves first-seen row order across the entire run independently of trace ring eviction,
 * tracks byte-level changes + DLC changes (including RTR), and bounds distinct keys via
 * `maxKeys` without evicting existing entries.
 */
export class CanLatestAccumulator {
  private readonly byKey = new Map<string, MutableLatestState>();
  private entriesCache: readonly CanLatestEntry[] | null = null;
  private overflow = 0;

  constructor(private readonly maxKeys: number = MAX_CAN_LATEST_KEYS) {}

  push(frame: CanFrame): void {
    const key = latestKey(frame);
    const finiteAtMs = frame.atMs !== null && Number.isFinite(frame.atMs) ? frame.atMs : null;
    const existing = this.byKey.get(key);

    if (!existing) {
      if (this.byKey.size >= this.maxKeys) {
        this.overflow += 1;
        return;
      }
      const cleanHex = normalizeCompactHex(frame.dataHex);
      this.byKey.set(key, {
        key,
        latestFrame: frame,
        prevDataHex: null,
        prevCleanHex: cleanHex,
        changedBytes: allFalseBytes(byteCountOfHex(cleanHex)),
        lengthChanged: false,
        hasChanges: false,
        count: 1,
        lastIntervalMs: null,
        lastAtMs: finiteAtMs,
      });
      this.entriesCache = null;
      return;
    }

    const prevFrame = existing.latestFrame;
    const prevClean = existing.prevCleanHex;
    const currClean =
      frame.dataHex === prevFrame.dataHex ? prevClean : normalizeCompactHex(frame.dataHex);

    let changedBytes: readonly boolean[];
    let anyByteChanged = false;
    let lengthChanged: boolean;
    if (currClean === prevClean) {
      changedBytes = allFalseBytes(byteCountOfHex(currClean));
      lengthChanged = frame.dlc !== prevFrame.dlc;
    } else {
      const currByteCount = byteCountOfHex(currClean);
      const prevByteCount = byteCountOfHex(prevClean);
      const flags = new Array<boolean>(currByteCount);
      for (let i = 0; i < currByteCount; i++) {
        const off = i * 2;
        const changed =
          i >= prevByteCount ||
          currClean.charCodeAt(off) !== prevClean.charCodeAt(off) ||
          currClean.charCodeAt(off + 1) !== prevClean.charCodeAt(off + 1);
        flags[i] = changed;
        if (changed) anyByteChanged = true;
      }
      changedBytes = flags;
      lengthChanged = currByteCount !== prevByteCount || frame.dlc !== prevFrame.dlc;
    }

    existing.prevDataHex = prevFrame.dataHex;
    existing.prevCleanHex = currClean;
    existing.latestFrame = frame;
    existing.changedBytes = changedBytes;
    existing.lengthChanged = lengthChanged;
    existing.hasChanges = anyByteChanged || lengthChanged;
    existing.count += 1;

    if (finiteAtMs !== null) {
      if (existing.lastAtMs !== null) {
        existing.lastIntervalMs = finiteAtMs - existing.lastAtMs;
      }
      existing.lastAtMs = finiteAtMs;
    }
    this.entriesCache = null;
  }

  entries(): readonly CanLatestEntry[] {
    if (this.entriesCache !== null) {
      return this.entriesCache;
    }
    const result: CanLatestEntry[] = [];
    for (const state of this.byKey.values()) {
      const prevDataHex = state.prevDataHex;
      result.push({
        key: state.key,
        latestFrame: state.latestFrame,
        prevDataHex,
        prevDataSpaced: prevDataHex === null ? null : formatCanDataHex(prevDataHex),
        changedBytes: state.changedBytes,
        lengthChanged: state.lengthChanged,
        hasChanges: state.hasChanges,
        count: state.count,
        lastIntervalMs: state.lastIntervalMs,
        lastAtMs: state.lastAtMs,
      });
    }
    this.entriesCache = result;
    return result;
  }

  overflowCount(): number {
    return this.overflow;
  }

  reset(): void {
    this.byKey.clear();
    this.entriesCache = [];
    this.overflow = 0;
  }
}

/**
 * Aggregates chronological CAN frames into fixed-row per-`(network, id, extended)` entries,
 * preserving first-seen insertion order.
 */
export function aggregateCanLatest(frames: readonly CanFrame[]): readonly CanLatestEntry[] {
  if (frames.length === 0) return [];
  const accumulator = new CanLatestAccumulator(Number.MAX_SAFE_INTEGER);
  for (const frame of frames) {
    accumulator.push(frame);
  }
  return accumulator.entries();
}

/**
 * Returns whether an aggregated CAN ID row has gone stale relative to `referenceTimeMs`.
 *
 * Returns `false` whenever simulation time is paused, `referenceTimeMs` is `null`, or the entry has
 * no observed virtual timestamp. Otherwise returns `true` when elapsed virtual time strictly
 * exceeds `Math.max((entry.lastIntervalMs ?? 0) * 3, 500)`.
 */
export function isCanLatestStale(
  entry: Pick<CanLatestEntry, 'lastAtMs' | 'lastIntervalMs'>,
  referenceTimeMs: number | null,
  paused: boolean,
): boolean {
  if (paused || referenceTimeMs === null || entry.lastAtMs === null) {
    return false;
  }
  if (!Number.isFinite(referenceTimeMs) || !Number.isFinite(entry.lastAtMs)) {
    return false;
  }
  const interval =
    entry.lastIntervalMs !== null && Number.isFinite(entry.lastIntervalMs)
      ? entry.lastIntervalMs
      : 0;
  const thresholdMs = Math.max(interval * STALE_INTERVAL_MULTIPLIER, MIN_STALE_THRESHOLD_MS);
  return referenceTimeMs - entry.lastAtMs > thresholdMs;
}
