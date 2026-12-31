import type { HistoryPoint, WaveformGapKind } from './variables-types';

/** One numeric sample within a continuous waveform segment. */
export interface WaveformSegmentPoint {
  readonly sampleMs: number;
  readonly value: number;
  readonly raw: number | boolean;
}

/** A maximal contiguous run of valid samples with no continuity break inside. */
export interface WaveformSegment {
  readonly points: readonly WaveformSegmentPoint[];
  /**
   * Present only when an upstream continuity break (`gapBefore: true`) occurred before this
   * segment's first point, including when one or more invalid/`null` points sat between the break
   * and this segment's first valid sample. Omitted for splits caused solely by a `null`,
   * non-finite, or excluded boolean sample without an upstream `gapBefore` flag.
   */
  readonly gapBefore?: WaveformGapKind;
}

/** Pure data-windowing and conversion options for `toWaveformSegments()`. */
export interface WaveformSegmentOptions {
  /** Inclusive lower bound of the virtual-time window (ms). */
  readonly fromMs?: number;
  /** Inclusive upper bound of the virtual-time window (ms). */
  readonly toMs?: number;
  /** Convert boolean values to `1` / `0` when true (default: `true`). */
  readonly booleanAsNumber?: boolean;
}

/**
 * Splits a variable's ordered `HistoryPoint` array into contiguous, rendering-agnostic segments.
 *
 * Segmentation and metadata rules:
 * - Breaks on upstream `gapBefore: true`, `null`, non-finite numbers or timestamps, booleans (when
 *   `booleanAsNumber` is `false`), non-monotonic `sampleMs` (`<= previous`), and samples outside
 *   the inclusive `[fromMs, toMs]` window.
 * - When an upstream `gapBefore: true` lands on a skipped point (`null`, non-finite, or excluded
 *   boolean), its `gapKind` is carried forward across any number of consecutive skipped points and
 *   attached to the next valid segment.
 * - A standalone `null` (or non-finite / excluded boolean) without `gapBefore` splits the curve
 *   without attaching `gapBefore` to the following segment.
 * - Under `[fromMs, toMs]` clipping, a leading in-window point retains its own `gapBefore` (or one
 *   carried across immediately preceding skipped points), while any break already consumed by an
 *   earlier valid out-of-window sample is not leaked into the window.
 */
export function toWaveformSegments(
  points: readonly HistoryPoint[],
  options: WaveformSegmentOptions = {},
): readonly WaveformSegment[] {
  if (points.length === 0) return [];
  const fromMs = options.fromMs;
  const toMs = options.toMs;
  const hasFrom = typeof fromMs === 'number' && Number.isFinite(fromMs);
  const hasTo = typeof toMs === 'number' && Number.isFinite(toMs);
  const booleanAsNumber = options.booleanAsNumber ?? true;

  const segments: WaveformSegment[] = [];
  let current: WaveformSegmentPoint[] = [];
  let currentGap: WaveformGapKind | undefined;
  let pendingGap: WaveformGapKind | undefined;
  let prevMs = -Infinity;

  const flush = () => {
    if (current.length === 0) return;
    if (currentGap !== undefined) {
      segments.push({ points: current, gapBefore: currentGap });
    } else {
      segments.push({ points: current });
    }
    current = [];
    currentGap = undefined;
  };

  for (const pt of points) {
    if (!pt) {
      flush();
      prevMs = -Infinity;
      continue;
    }
    if (pt.gapBefore) {
      pendingGap = pt.gapKind ?? 'peer-change';
    }
    if (typeof pt.sampleMs !== 'number' || !Number.isFinite(pt.sampleMs)) {
      flush();
      prevMs = -Infinity;
      continue;
    }
    const raw = pt.value;
    if (raw === null || (typeof raw === 'boolean' && !booleanAsNumber)) {
      flush();
      continue;
    }
    const value = typeof raw === 'boolean' ? (raw ? 1 : 0) : raw;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      flush();
      continue;
    }
    if ((hasFrom && pt.sampleMs < fromMs!) || (hasTo && pt.sampleMs > toMs!)) {
      flush();
      pendingGap = undefined;
      continue;
    }
    if (current.length > 0 && (pendingGap !== undefined || pt.sampleMs <= prevMs)) {
      flush();
    }
    if (current.length === 0 && pendingGap !== undefined) {
      currentGap = pendingGap;
    }
    pendingGap = undefined;
    current.push({ sampleMs: pt.sampleMs, value, raw });
    prevMs = pt.sampleMs;
  }
  flush();
  return segments;
}
