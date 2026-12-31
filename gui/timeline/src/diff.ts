import { formatCanIdHex } from './events-can.ts';
import { isBlockedBySeriesGaps } from './layout.ts';
import {
  availabilityAt,
  availabilityGapsOf,
  participantOf,
  readFaults,
  readTimeline,
} from './reader.ts';
import { isNum, isObject } from './types.ts';
import type {
  RawAvailabilityEntry,
  RawCanEvidence,
  RawCanEvidenceSignal,
  RawCanFrame,
  RawComparison,
  RawDropped,
  RawEcuEvent,
  RawFailedCompared,
  RawFailedCondition,
  RawFailedWrite,
  RawPeerGeneration,
  RawSeries,
  RawSeriesGap,
  RawStep,
  RawTimeline,
  ScalarValue,
  TimelineAvailabilityReason,
  TimelineAvailabilityState,
  TimelineTransition,
  TimelineTransitionReason,
  VehicleSilTimelineFault,
} from './types.ts';

/** Built-in per-participant wall-clock metrics excluded during determinism comparisons. */
export const WALL_CLOCK_VARIABLES = ['peer.speed', 'peer.app_time_max_us'] as const;
const WALL_CLOCK_SET: ReadonlySet<string> = new Set(WALL_CLOCK_VARIABLES);
/** Reserved controller participant name that cannot be a user-configured participant (libs/config). */
const RESERVED_PARTICIPANT_NAMES: ReadonlySet<string> = new Set(['SimulationController']);
/** Shared explicit whitespace set (Unicode White_Space + BOM U+FEFF), kept identical to Python timeline.py. */
const SHARED_WHITESPACE_CODE_POINTS: ReadonlySet<number> = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000, 0xfeff,
]);

/**
 * Returns `true` if `fullName` is a participant-prefixed wall-clock metric
 * (e.g. `Engine.peer.speed` or `Dashboard.peer.app_time_max_us`).
 * Deterministic built-in variables (`ecu.connected`, `peer.steps`, `j1939.*`, `can.*`, `lin.*`, `eth.*`)
 * return `false`.
 */
export function isWallClockVariable(fullName: string): boolean {
  if (typeof fullName !== 'string') {
    // eslint-disable-next-line no-restricted-syntax -- API error, not shown in page UI
    throw new TypeError(`fullName must be a string, got ${typeof fullName}`);
  }
  const dot = fullName.indexOf('.');
  if (dot <= 0) return false;
  const varName = fullName.slice(dot + 1);
  if (!WALL_CLOCK_SET.has(varName)) return false;
  const participant = fullName.slice(0, dot);
  if (participant.startsWith('-') || RESERVED_PARTICIPANT_NAMES.has(participant)) {
    return false;
  }
  let allWhitespace = true;
  for (const ch of participant) {
    const code = ch.codePointAt(0);
    if (code === undefined || code < 0x20 || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) {
      return false;
    }
    if (!SHARED_WHITESPACE_CODE_POINTS.has(code)) {
      allWhitespace = false;
    }
  }
  return !allWhitespace;
}

export interface TimelineDiffOptions {
  /** Absolute numeric tolerance (default `1e-9`). */
  atol?: number;
  /** Relative numeric tolerance (default `0`). */
  rtol?: number;
  /** Restrict comparison to one or more full variable names (`<Participant>.<name>`). */
  variables?: string | readonly string[] | null;
  /** Restrict comparison to one or more participant names. */
  participants?: string | readonly string[] | null;
  /** Exclude wall-clock metrics (`isWallClockVariable`) during comparison (default `true`). */
  excludeWallClock?: boolean;
  /** Maximum diverged variable entries returned (default `50`). */
  maxVariables?: number;
  /** Maximum per-side event diff entries returned (default `20`). */
  maxEvents?: number;
  /** Maximum per-side CAN frame diff entries returned (default `20`). */
  maxCan?: number;
  /** Maximum per-side fault diff entries returned (default `20`). */
  maxFaults?: number;
}

export interface TimelineScenarioFailureDiff {
  readonly beforeFailedAtMs: number | null;
  readonly afterFailedAtMs: number | null;
  readonly beforeCode: string | null;
  readonly afterCode: string | null;
}

export interface TimelineStepConditionDiff {
  readonly condition: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeVariable: string | null;
  readonly afterVariable: string | null;
  readonly beforeExpected: RawComparison[] | null;
  readonly afterExpected: RawComparison[] | null;
  readonly beforeActual: ScalarValue;
  readonly afterActual: ScalarValue;
  readonly beforeSampleMs: number | null;
  readonly afterSampleMs: number | null;
  readonly beforeExpectedAvailability: TimelineAvailabilityState | null;
  readonly afterExpectedAvailability: TimelineAvailabilityState | null;
  readonly beforeActualAvailability: TimelineAvailabilityState | null;
  readonly afterActualAvailability: TimelineAvailabilityState | null;
  readonly beforeAvailabilityMs: number | null;
  readonly afterAvailabilityMs: number | null;
  readonly beforeAvailabilitySinceMs: number | null;
  readonly afterAvailabilitySinceMs: number | null;
  readonly beforeAvailabilityReason: TimelineAvailabilityReason | null;
  readonly afterAvailabilityReason: TimelineAvailabilityReason | null;
  readonly beforeExpectedTransition?: TimelineTransition | null;
  readonly afterExpectedTransition?: TimelineTransition | null;
  readonly beforePrevious?: ScalarValue;
  readonly afterPrevious?: ScalarValue;
  readonly beforePreviousSampleMs?: number | null;
  readonly afterPreviousSampleMs?: number | null;
  readonly beforeTransitionReason?: TimelineTransitionReason | null;
  readonly afterTransitionReason?: TimelineTransitionReason | null;
  readonly beforeCompared: RawFailedCompared[] | null;
  readonly afterCompared: RawFailedCompared[] | null;
}

export interface TimelineStepWriteDiff {
  readonly index: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeVariable: string | null;
  readonly afterVariable: string | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeValue: ScalarValue;
  readonly afterValue: ScalarValue;
  readonly beforeApplied: boolean | null;
  readonly afterApplied: boolean | null;
  readonly beforeReason: string | null;
  readonly afterReason: string | null;
}

export interface TimelineStepCanSignalDiff {
  readonly name: string;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeExpected: string | null;
  readonly afterExpected: string | null;
  readonly beforeActual: string | null;
  readonly afterActual: string | null;
  readonly beforeState: string | null;
  readonly afterState: string | null;
  readonly beforeMatched: boolean | null;
  readonly afterMatched: boolean | null;
}

export interface TimelineStepCanEvidenceDiff {
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeNetwork: string | null;
  readonly afterNetwork: string | null;
  readonly beforeKind: string | null;
  readonly afterKind: string | null;
  readonly beforeMessage: string | null;
  readonly afterMessage: string | null;
  readonly beforeCanId: number | null;
  readonly afterCanId: number | null;
  readonly beforeExtended: boolean | null;
  readonly afterExtended: boolean | null;
  readonly beforePgn: number | null;
  readonly afterPgn: number | null;
  readonly beforeSa: number | null;
  readonly afterSa: number | null;
  readonly beforeDa: number | null;
  readonly afterDa: number | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeStartedAtMs: number | null;
  readonly afterStartedAtMs: number | null;
  readonly beforeObservableAtMs: number | null;
  readonly afterObservableAtMs: number | null;
  readonly beforeAckAtMs: number | null;
  readonly afterAckAtMs: number | null;
  readonly beforeMatchedCount: number | null;
  readonly afterMatchedCount: number | null;
  readonly signalDiffs: TimelineStepCanSignalDiff[];
}

export interface TimelineStepDiff {
  readonly index: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly kind: string | null;
  readonly beforeKind: string | null;
  readonly text: string | null;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly beforeStatus: string | null;
  readonly afterStatus: string | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeCode: string | null;
  readonly afterCode: string | null;
  readonly beforeFailureWrite: number | null;
  readonly afterFailureWrite: number | null;
  readonly beforeFailureWriteVariable: string | null;
  readonly afterFailureWriteVariable: string | null;
  readonly beforeWatchCombinator?: string | null;
  readonly afterWatchCombinator?: string | null;
  readonly conditionDiffs: TimelineStepConditionDiff[];
  readonly writeDiffs: TimelineStepWriteDiff[];
  readonly canEvidenceDiff: TimelineStepCanEvidenceDiff | null;
}

export interface TimelineVariableDiff {
  readonly variable: string;
  readonly source: string;
  readonly firstDivergenceMs: number;
  readonly beforeAtFirst: ScalarValue;
  readonly afterAtFirst: ScalarValue;
  readonly maxAbsDiff: number | null;
  readonly maxDiffMs: number | null;
  readonly finalBefore: ScalarValue;
  readonly finalAfter: ScalarValue;
  readonly lastBefore: ScalarValue;
  readonly lastBeforeMs: number | null;
  readonly lastAfter: ScalarValue;
  readonly lastAfterMs: number | null;
}

export interface TimelineAvailabilityDiff {
  readonly variable: string;
  readonly firstDivergenceMs: number;
  readonly beforeAtFirst: TimelineAvailabilityState | null;
  readonly afterAtFirst: TimelineAvailabilityState | null;
  readonly finalBefore: TimelineAvailabilityState | null;
  readonly finalAfter: TimelineAvailabilityState | null;
  readonly transitionsBefore: number;
  readonly transitionsAfter: number;
}

export interface TimelineSeriesGapDiff {
  readonly variable: string;
  readonly source: string;
  readonly beforeGaps: RawSeriesGap[];
  readonly afterGaps: RawSeriesGap[];
}

export interface TimelinePeerGenerationDiff {
  readonly participant: string;
  readonly generation: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly before: RawPeerGeneration | null;
  readonly after: RawPeerGeneration | null;
}

export interface TimelineEventDiffEntry {
  readonly atMs: number;
  readonly participant: string;
  readonly generation?: number;
  readonly generationReset?: number;
  readonly level: string;
  readonly text: string;
}

export interface TimelineCanDiffEntry {
  readonly atMs: number;
  readonly network: string;
  readonly id: number;
  readonly idHex: string;
  readonly extended: boolean;
  readonly dlc: number;
  readonly data: string;
  readonly rtr: boolean;
  readonly fd: boolean;
}

export interface TimelineDiffResult {
  readonly identical: boolean;
  readonly beforeRecordedToMs: number | null;
  readonly afterRecordedToMs: number | null;
  readonly commonEndMs: number;
  readonly endTimeDiffMs: number;
  readonly beforeStatus: string | null;
  readonly afterStatus: string | null;
  readonly scenarioFailureDiff: TimelineScenarioFailureDiff | null;
  readonly stepDiffs: TimelineStepDiff[];
  readonly addedVariables: string[];
  readonly removedVariables: string[];
  readonly variables: {
    readonly items: TimelineVariableDiff[];
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly availability: {
    readonly items: TimelineAvailabilityDiff[];
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly events: {
    readonly onlyBefore: TimelineEventDiffEntry[];
    readonly onlyAfter: TimelineEventDiffEntry[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly can: {
    readonly sourceBefore: 'inline_preview';
    readonly sourceAfter: 'inline_preview';
    readonly scanLimited: boolean;
    readonly requestedEvictedBefore: boolean;
    readonly requestedEvictedAfter: boolean;
    readonly onlyBefore: TimelineCanDiffEntry[];
    readonly onlyAfter: TimelineCanDiffEntry[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly faults: {
    readonly onlyBefore: VehicleSilTimelineFault[];
    readonly onlyAfter: VehicleSilTimelineFault[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly seriesGapDiffs?: TimelineSeriesGapDiff[];
  readonly peerGenerationDiffs?: TimelinePeerGenerationDiff[];
}

interface DroppedGap {
  readonly fromMs: number;
  readonly beforeMs: number | null;
}

interface DiffSeries {
  readonly variable: string;
  readonly source: string;
  readonly times: number[];
  readonly values: ScalarValue[];
  readonly appliedLen: number;
  readonly lastMs: number | null;
  readonly droppedGaps: DroppedGap[];
  readonly unobservedGaps: RawSeriesGap[];
  readonly availability: RawAvailabilityEntry[] | null;
}

const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const i64View = new BigInt64Array(f64Buf);

function nextAfterPosInf(x: number): number {
  if (!Number.isFinite(x)) return x;
  if (x === 0) return Number.MIN_VALUE;
  f64View[0] = x;
  i64View[0] = x > 0 ? i64View[0] + 1n : i64View[0] - 1n;
  return f64View[0];
}

function validateNonNegFinite(v: number, name: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    // eslint-disable-next-line no-restricted-syntax -- API error, not shown in page UI
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return v === 0 ? 0 : v;
}

function validateNonNegInt(v: number, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    // eslint-disable-next-line no-restricted-syntax -- API error, not shown in page UI
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return v;
}

function normalizeFilter(
  values: string | readonly string[] | null | undefined,
  name: string,
): Set<string> | null {
  if (values === null || values === undefined) return null;
  if (typeof values === 'string') return new Set([values]);
  if (Array.isArray(values)) {
    const out = new Set<string>();
    for (const item of values) {
      if (typeof item !== 'string') {
        // eslint-disable-next-line no-restricted-syntax -- API error, not shown in page UI
        throw new TypeError(`${name} entries must be strings`);
      }
      out.add(item);
    }
    return out;
  }
  // eslint-disable-next-line no-restricted-syntax -- API error, not shown in page UI
  throw new TypeError(`${name} must be a string, array of strings, or null`);
}

function valuesClose(
  a: unknown,
  b: unknown,
  atol: number,
  rtol: number,
): { isClose: boolean; absDiff: number | null; overflowed: boolean } {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (na === null && nb === null) return { isClose: true, absDiff: null, overflowed: false };
  if (na === null || nb === null) return { isClose: false, absDiff: null, overflowed: false };
  if (typeof na === 'boolean' || typeof nb === 'boolean') {
    return {
      isClose: typeof na === 'boolean' && typeof nb === 'boolean' && na === nb,
      absDiff: null,
      overflowed: false,
    };
  }
  if (isNum(na) && isNum(nb)) {
    const diff = Math.abs(nb - na);
    if (Number.isFinite(diff)) {
      const maxMag = Math.max(Math.abs(na), Math.abs(nb));
      const tol = atol + rtol * maxMag;
      const isClose = !Number.isFinite(tol) ? true : diff <= tol;
      return { isClose, absDiff: diff, overflowed: false };
    }
    const halfDiff = Math.abs(nb * 0.5 - na * 0.5);
    const halfMax = Math.max(Math.abs(na * 0.5), Math.abs(nb * 0.5));
    const halfTol = atol * 0.5 + rtol * halfMax;
    const isClose = !Number.isFinite(halfTol) ? true : halfDiff <= halfTol;
    return { isClose, absDiff: null, overflowed: true };
  }
  return { isClose: na === nb, absDiff: null, overflowed: false };
}

function upperBound(arr: readonly number[], target: number, hi: number): number {
  let lo = 0;
  let high = hi;
  while (lo < high) {
    const mid = (lo + high) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else high = mid;
  }
  return lo;
}

function holdIndex(series: DiffSeries, atMs: number): number {
  if (series.appliedLen === 0) return -1;
  if (series.source === 'sampled' && series.lastMs !== null && atMs > series.lastMs) {
    return -1;
  }
  const idx = upperBound(series.times, atMs, series.appliedLen) - 1;
  if (idx < 0) return -1;
  const prevMs = series.times[idx];
  if (isBlockedBySeriesGaps(series.unobservedGaps, prevMs, atMs)) return -1;
  if (prevMs === atMs) return idx;
  for (const g of series.droppedGaps) {
    if (g.fromMs <= atMs && (g.beforeMs === null || g.beforeMs > prevMs)) {
      return -1;
    }
  }
  return idx;
}

function lastObservedInRange(
  series: DiffSeries | undefined,
  commonEndMs: number,
): { value: ScalarValue; atMs: number | null } {
  if (!series || series.appliedLen === 0 || commonEndMs < 0) {
    return { value: null, atMs: null };
  }
  let boundMs = commonEndMs;
  if (series.source === 'sampled' && series.lastMs !== null) {
    if (series.lastMs < 0) {
      return { value: null, atMs: null };
    }
    boundMs = Math.min(commonEndMs, series.lastMs);
    if (series.lastMs <= commonEndMs) {
      const idx = holdIndex(series, series.lastMs);
      if (idx >= 0) {
        return {
          value: series.values[idx],
          atMs: series.lastMs === 0 ? 0 : series.lastMs,
        };
      }
    }
  }
  const hi = upperBound(series.times, boundMs, series.appliedLen);
  if (hi <= 0) {
    return { value: null, atMs: null };
  }
  const idx = hi - 1;
  const tObs = series.times[idx];
  if (tObs < 0) {
    return { value: null, atMs: null };
  }
  return {
    value: series.values[idx],
    atMs: tObs === 0 ? 0 : tObs,
  };
}

function parseDiffSeries(doc: RawTimeline): Map<string, DiffSeries> {
  const gapsByKey = new Map<string, DroppedGap[]>();
  const rawDropped =
    isObject(doc.limits) && Array.isArray(doc.limits.dropped) ? doc.limits.dropped : [];
  for (const d of rawDropped as RawDropped[]) {
    if (!isObject(d) || typeof d.variable !== 'string' || typeof d.source !== 'string') continue;
    if (!isNum(d.dropped) || d.dropped <= 0 || !isNum(d.dropped_from_ms)) continue;
    const beforeMs = isNum(d.dropped_before_ms) ? d.dropped_before_ms : null;
    const key = `${d.variable}\0${d.source}`;
    const list = gapsByKey.get(key) ?? [];
    list.push({ fromMs: d.dropped_from_ms, beforeMs });
    gapsByKey.set(key, list);
  }

  const out = new Map<string, DiffSeries>();
  for (const s of (doc.series || []) as RawSeries[]) {
    if (!isObject(s) || typeof s.variable !== 'string' || typeof s.source !== 'string') continue;
    if (!Array.isArray(s.points)) continue;
    let ti = 0;
    let vi = 1;
    if (Array.isArray(s.columns)) {
      ti = s.columns.indexOf('at_ms');
      vi = s.columns.indexOf('value');
      if (ti < 0 || vi < 0) continue;
    }
    const times: number[] = [];
    const values: ScalarValue[] = [];
    for (const pt of s.points) {
      if (!Array.isArray(pt) || !isNum(pt[ti])) continue;
      times.push(pt[ti]);
      const val = pt[vi];
      values.push(val === undefined ? null : (val as ScalarValue));
    }
    const appliedLen =
      Number.isInteger(s.not_applied_from) && (s.not_applied_from as number) >= 0
        ? Math.min(times.length, s.not_applied_from as number)
        : times.length;
    const lastMs = isNum(s.last_ms) ? s.last_ms : null;
    const key = `${s.variable}\0${s.source}`;
    out.set(key, {
      variable: s.variable,
      source: s.source,
      times,
      values,
      appliedLen,
      lastMs,
      droppedGaps: gapsByKey.get(key) ?? [],
      unobservedGaps: Array.isArray(s.gaps) ? s.gaps.map((g) => ({ ...g })) : [],
      availability: Array.isArray(s.availability) ? s.availability : null,
    });
  }
  return out;
}

function parseEvents(doc: RawTimeline): TimelineEventDiffEntry[] {
  if (!Array.isArray(doc.events)) return [];
  const out: TimelineEventDiffEntry[] = [];
  for (const ev of doc.events as RawEcuEvent[]) {
    if (!isObject(ev) || !isNum(ev.at_ms) || ev.at_ms < 0) continue;
    const generation =
      typeof ev.generation === 'number' && Number.isSafeInteger(ev.generation) && ev.generation >= 1
        ? ev.generation
        : undefined;
    const generationReset =
      generation !== undefined &&
      typeof ev.generation_reset === 'number' &&
      Number.isSafeInteger(ev.generation_reset) &&
      ev.generation_reset >= 1
        ? ev.generation_reset
        : undefined;
    out.push({
      atMs: ev.at_ms === 0 ? 0 : ev.at_ms,
      participant: typeof ev.participant === 'string' ? ev.participant : '',
      ...(generation !== undefined ? { generation } : {}),
      ...(generationReset !== undefined ? { generationReset } : {}),
      level: typeof ev.level === 'string' && ev.level ? ev.level : 'info',
      text: typeof ev.text === 'string' ? ev.text : '',
    });
  }
  return out;
}

function parseCanFrames(doc: RawTimeline): TimelineCanDiffEntry[] {
  if (!Array.isArray(doc.can_frames)) return [];
  const out: TimelineCanDiffEntry[] = [];
  for (const fr of doc.can_frames as RawCanFrame[]) {
    if (!isObject(fr) || !isNum(fr.at_ms) || fr.at_ms < 0) continue;
    if (typeof fr.id !== 'number' || !Number.isInteger(fr.id)) continue;
    const extended = fr.extended === true;
    const data = typeof fr.data === 'string' ? fr.data.replace(/\s+/g, '').toUpperCase() : '';
    const dlc =
      typeof fr.dlc === 'number' && Number.isInteger(fr.dlc) ? fr.dlc : Math.floor(data.length / 2);
    out.push({
      atMs: fr.at_ms === 0 ? 0 : fr.at_ms,
      network: typeof fr.network === 'string' ? fr.network : '',
      id: fr.id,
      idHex: formatCanIdHex(fr.id, extended),
      extended,
      dlc,
      data,
      rtr: fr.rtr === true,
      fd: fr.fd === true,
    });
  }
  return out;
}

function inlineCanEvictedInRange(doc: RawTimeline, commonEndMs: number): boolean {
  const canDropped =
    isObject(doc.limits) && Array.isArray(doc.limits.can_dropped) ? doc.limits.can_dropped : [];
  for (const entry of canDropped) {
    if (!isObject(entry)) continue;
    const dropped = isNum(entry['dropped']) ? entry['dropped'] : 0;
    if (dropped <= 0) continue;
    const fromMs = isNum(entry['dropped_from_ms']) ? entry['dropped_from_ms'] : 0;
    const beforeMs = isNum(entry['dropped_before_ms']) ? entry['dropped_before_ms'] : null;
    if (fromMs <= commonEndMs && (beforeMs === null || beforeMs > 0)) {
      return true;
    }
  }
  return false;
}

function endMsOf(
  doc: RawTimeline,
  seriesMap: ReadonlyMap<string, DiffSeries>,
  events: readonly TimelineEventDiffEntry[],
  canFrames: readonly TimelineCanDiffEntry[],
): number {
  if (isNum(doc.recorded_to_ms)) {
    return doc.recorded_to_ms === 0 ? 0 : doc.recorded_to_ms;
  }
  let end = 0;
  for (const s of seriesMap.values()) {
    if (s.times.length > 0) {
      const lastPt = s.times[s.times.length - 1];
      if (lastPt > end) end = lastPt;
    }
    if (s.availability !== null && s.availability.length > 0) {
      const lastAv = s.availability[s.availability.length - 1];
      if (isObject(lastAv) && isNum(lastAv.at_ms) && lastAv.at_ms > end) {
        end = lastAv.at_ms;
      }
    }
    for (const ug of s.unobservedGaps) {
      if (isNum(ug.after_ms) && ug.after_ms > end) end = ug.after_ms;
      if (isNum(ug.before_ms) && ug.before_ms > end) end = ug.before_ms;
    }
  }
  for (const ev of events) {
    if (ev.atMs > end) end = ev.atMs;
  }
  for (const fr of canFrames) {
    if (fr.atMs > end) end = fr.atMs;
  }
  return end;
}

function cloneFault(f: VehicleSilTimelineFault): VehicleSilTimelineFault {
  return { ...f, dropCounts: { ...f.dropCounts } };
}

function faultBaseDiffKey(f: VehicleSilTimelineFault): string {
  return JSON.stringify([
    f.placement,
    f.network,
    f.participant,
    f.controller,
    f.direction,
    f.requestedStartMs,
    f.requestedEndMs,
    f.effectiveStartMs,
    f.effectiveEndMs,
    f.endReason,
    f.dropCounts.txCanceled,
    f.dropCounts.rxSuppressed,
    f.matchedControllers,
  ]);
}

function compareTextAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFaultOrder(a: VehicleSilTimelineFault, b: VehicleSilTimelineFault): number {
  const sa = a.effectiveStartMs ?? a.requestedStartMs;
  const sb = b.effectiveStartMs ?? b.requestedStartMs;
  if (sa !== sb) return sa - sb;
  if (a.requestedStartMs !== b.requestedStartMs) return a.requestedStartMs - b.requestedStartMs;
  if (a.index !== b.index) return a.index - b.index;
  return (
    compareTextAsc(a.placement, b.placement) ||
    compareTextAsc(a.network, b.network) ||
    compareTextAsc(a.participant, b.participant)
  );
}

function diffFaultLists(
  faultsA: readonly VehicleSilTimelineFault[],
  faultsB: readonly VehicleSilTimelineFault[],
): { onlyBefore: VehicleSilTimelineFault[]; onlyAfter: VehicleSilTimelineFault[] } {
  const groupsA = new Map<string, VehicleSilTimelineFault[]>();
  const groupsB = new Map<string, VehicleSilTimelineFault[]>();
  for (const f of faultsA) {
    const k = faultBaseDiffKey(f);
    const list = groupsA.get(k) ?? [];
    list.push(f);
    groupsA.set(k, list);
  }
  for (const f of faultsB) {
    const k = faultBaseDiffKey(f);
    const list = groupsB.get(k) ?? [];
    list.push(f);
    groupsB.set(k, list);
  }

  const allKeys = new Set<string>([...groupsA.keys(), ...groupsB.keys()]);
  const onlyBefore: VehicleSilTimelineFault[] = [];
  const onlyAfter: VehicleSilTimelineFault[] = [];

  for (const baseKey of allKeys) {
    const ga = groupsA.get(baseKey) ?? [];
    const gb = groupsB.get(baseKey) ?? [];
    if (gb.length === 0) {
      for (const f of ga) onlyBefore.push(cloneFault(f));
      continue;
    }
    if (ga.length === 0) {
      for (const f of gb) onlyAfter.push(cloneFault(f));
      continue;
    }

    const byKindA = new Map<string | null, VehicleSilTimelineFault[]>();
    const byKindB = new Map<string | null, VehicleSilTimelineFault[]>();
    for (const f of ga) {
      const list = byKindA.get(f.networkKind) ?? [];
      list.push(f);
      byKindA.set(f.networkKind, list);
    }
    for (const f of gb) {
      const list = byKindB.get(f.networkKind) ?? [];
      list.push(f);
      byKindB.set(f.networkKind, list);
    }

    const kinds = [...new Set<string | null>([...byKindA.keys(), ...byKindB.keys()])].sort(
      (a, b) => {
        if (a === b) return 0;
        if (a === null) return -1;
        if (b === null) return 1;
        return compareTextAsc(a, b);
      },
    );

    let remANone: VehicleSilTimelineFault[] = [];
    let remAKnown: VehicleSilTimelineFault[] = [];
    let remBNone: VehicleSilTimelineFault[] = [];
    let remBKnown: VehicleSilTimelineFault[] = [];

    for (const kind of kinds) {
      const la = byKindA.get(kind) ?? [];
      const lb = byKindB.get(kind) ?? [];
      const matched = Math.min(la.length, lb.length);
      if (kind === null) {
        remANone = remANone.concat(la.slice(matched));
        remBNone = remBNone.concat(lb.slice(matched));
      } else {
        remAKnown = remAKnown.concat(la.slice(matched));
        remBKnown = remBKnown.concat(lb.slice(matched));
      }
    }

    // Wildcard null (v2 ecu_gate) cancels a known kind on the opposite side.
    const wildA = Math.min(remANone.length, remBKnown.length);
    remANone = remANone.slice(wildA);
    remBKnown = remBKnown.slice(wildA);

    const wildB = Math.min(remBNone.length, remAKnown.length);
    remBNone = remBNone.slice(wildB);
    remAKnown = remAKnown.slice(wildB);

    for (const f of remANone) onlyBefore.push(cloneFault(f));
    for (const f of remAKnown) onlyBefore.push(cloneFault(f));
    for (const f of remBNone) onlyAfter.push(cloneFault(f));
    for (const f of remBKnown) onlyAfter.push(cloneFault(f));
  }

  onlyBefore.sort(compareFaultOrder);
  onlyAfter.sort(compareFaultOrder);
  return { onlyBefore, onlyAfter };
}

function cloneJson<T>(val: T): T {
  if (Array.isArray(val)) {
    return val.map((item) => cloneJson(item)) as unknown as T;
  }
  if (isObject(val)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneJson(v);
    }
    return out as T;
  }
  return val;
}

function strictScalarEqual(a: unknown, b: unknown): boolean {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (na === null || nb === null) return na === null && nb === null;
  if (typeof na === 'boolean' || typeof nb === 'boolean') {
    return typeof na === 'boolean' && typeof nb === 'boolean' && na === nb;
  }
  if (isNum(na) && isNum(nb)) {
    return na === nb;
  }
  return typeof na === typeof nb && na === nb;
}

function expectedEqual(
  expA: readonly RawComparison[] | null,
  expB: readonly RawComparison[] | null,
): boolean {
  if (expA === null || expB === null) return expA === null && expB === null;
  if (expA.length !== expB.length) return false;
  for (let i = 0; i < expA.length; i++) {
    const ca = expA[i];
    const cb = expB[i];
    if (ca.op !== cb.op) return false;
    if (!strictScalarEqual(ca.value ?? null, cb.value ?? null)) return false;
    if ((ca.variable ?? null) !== (cb.variable ?? null)) return false;
    if (!strictScalarEqual(ca.tolerance ?? null, cb.tolerance ?? null)) return false;
  }
  return true;
}

function comparedEqual(
  cmpA: readonly RawFailedCompared[] | null,
  cmpB: readonly RawFailedCompared[] | null,
  atol: number,
  rtol: number,
): boolean {
  if (cmpA === null || cmpB === null) return cmpA === null && cmpB === null;
  if (cmpA.length !== cmpB.length) return false;
  for (let i = 0; i < cmpA.length; i++) {
    const xa = cmpA[i];
    const xb = cmpB[i];
    if ((xa.variable ?? null) !== (xb.variable ?? null)) return false;
    if (!valuesClose(xa.value ?? null, xb.value ?? null, atol, rtol).isClose) return false;
    if (!valuesClose(xa.sample_ms ?? null, xb.sample_ms ?? null, atol, rtol).isClose) return false;
  }
  return true;
}

function stepFailureWriteInfo(step: RawStep | undefined): {
  write: number | null;
  variable: string | null;
} {
  if (!isObject(step) || !isObject(step.failure)) return { write: null, variable: null };
  const wIdx = step.failure.write;
  if (typeof wIdx !== 'number' || !Number.isInteger(wIdx)) {
    return { write: null, variable: null };
  }
  const writes = step.failure.writes;
  if (Array.isArray(writes) && wIdx >= 0 && wIdx < writes.length && isObject(writes[wIdx])) {
    const v = writes[wIdx].variable;
    return { write: wIdx, variable: typeof v === 'string' ? v : null };
  }
  return { write: wIdx, variable: null };
}

function diffStepConditions(
  sa: RawStep,
  sb: RawStep,
  atol: number,
  rtol: number,
): TimelineStepConditionDiff[] {
  const fa = isObject(sa.failure) ? sa.failure : null;
  const fb = isObject(sb.failure) ? sb.failure : null;
  const rawA = fa && Array.isArray(fa.conditions) ? fa.conditions : [];
  const rawB = fb && Array.isArray(fb.conditions) ? fb.conditions : [];
  const condsA = new Map<number, RawFailedCondition>();
  const condsB = new Map<number, RawFailedCondition>();
  rawA.forEach((c, i) => {
    if (!isObject(c)) return;
    const cid = typeof c.condition === 'number' && Number.isInteger(c.condition) ? c.condition : i;
    condsA.set(cid, c);
  });
  rawB.forEach((c, i) => {
    if (!isObject(c)) return;
    const cid = typeof c.condition === 'number' && Number.isInteger(c.condition) ? c.condition : i;
    condsB.set(cid, c);
  });

  const allCids = [...new Set<number>([...condsA.keys(), ...condsB.keys()])].sort((a, b) => a - b);
  const diffs: TimelineStepConditionDiff[] = [];
  for (const cid of allCids) {
    const ca = condsA.get(cid);
    const cb = condsB.get(cid);
    if (!ca && cb) {
      const expB = Array.isArray(cb.expected) ? cloneJson(cb.expected) : null;
      const cmpB =
        Array.isArray(cb.compared) && cb.compared.length > 0 ? cloneJson(cb.compared) : null;
      diffs.push({
        condition: cid,
        change: 'added',
        beforeVariable: null,
        afterVariable: typeof cb.variable === 'string' ? cb.variable : null,
        beforeExpected: null,
        afterExpected: expB,
        beforeActual: null,
        afterActual: cb.actual === undefined ? null : cb.actual,
        beforeSampleMs: null,
        afterSampleMs: isNum(cb.sample_ms) ? cb.sample_ms : null,
        beforeExpectedAvailability: null,
        afterExpectedAvailability:
          typeof cb.expected_availability === 'string' ? cb.expected_availability : null,
        beforeActualAvailability: null,
        afterActualAvailability:
          typeof cb.actual_availability === 'string' ? cb.actual_availability : null,
        beforeAvailabilityMs: null,
        afterAvailabilityMs: isNum(cb.availability_ms) ? cb.availability_ms : null,
        beforeAvailabilitySinceMs: null,
        afterAvailabilitySinceMs: isNum(cb.availability_since_ms) ? cb.availability_since_ms : null,
        beforeAvailabilityReason: null,
        afterAvailabilityReason:
          typeof cb.availability_reason === 'string' ? cb.availability_reason : null,
        ...(typeof cb.expected_transition === 'string' ||
        (cb.previous !== undefined && cb.previous !== null) ||
        isNum(cb.previous_sample_ms) ||
        typeof cb.transition_reason === 'string'
          ? {
              beforeExpectedTransition: null,
              afterExpectedTransition:
                typeof cb.expected_transition === 'string' ? cb.expected_transition : null,
              beforePrevious: null,
              afterPrevious: cb.previous === undefined ? null : cb.previous,
              beforePreviousSampleMs: null,
              afterPreviousSampleMs: isNum(cb.previous_sample_ms) ? cb.previous_sample_ms : null,
              beforeTransitionReason: null,
              afterTransitionReason:
                typeof cb.transition_reason === 'string' ? cb.transition_reason : null,
            }
          : {}),
        beforeCompared: null,
        afterCompared: cmpB,
      });
    } else if (ca && !cb) {
      const expA = Array.isArray(ca.expected) ? cloneJson(ca.expected) : null;
      const cmpA =
        Array.isArray(ca.compared) && ca.compared.length > 0 ? cloneJson(ca.compared) : null;
      diffs.push({
        condition: cid,
        change: 'removed',
        beforeVariable: typeof ca.variable === 'string' ? ca.variable : null,
        afterVariable: null,
        beforeExpected: expA,
        afterExpected: null,
        beforeActual: ca.actual === undefined ? null : ca.actual,
        afterActual: null,
        beforeSampleMs: isNum(ca.sample_ms) ? ca.sample_ms : null,
        afterSampleMs: null,
        beforeExpectedAvailability:
          typeof ca.expected_availability === 'string' ? ca.expected_availability : null,
        afterExpectedAvailability: null,
        beforeActualAvailability:
          typeof ca.actual_availability === 'string' ? ca.actual_availability : null,
        afterActualAvailability: null,
        beforeAvailabilityMs: isNum(ca.availability_ms) ? ca.availability_ms : null,
        afterAvailabilityMs: null,
        beforeAvailabilitySinceMs: isNum(ca.availability_since_ms)
          ? ca.availability_since_ms
          : null,
        afterAvailabilitySinceMs: null,
        beforeAvailabilityReason:
          typeof ca.availability_reason === 'string' ? ca.availability_reason : null,
        afterAvailabilityReason: null,
        ...(typeof ca.expected_transition === 'string' ||
        (ca.previous !== undefined && ca.previous !== null) ||
        isNum(ca.previous_sample_ms) ||
        typeof ca.transition_reason === 'string'
          ? {
              beforeExpectedTransition:
                typeof ca.expected_transition === 'string' ? ca.expected_transition : null,
              afterExpectedTransition: null,
              beforePrevious: ca.previous === undefined ? null : ca.previous,
              afterPrevious: null,
              beforePreviousSampleMs: isNum(ca.previous_sample_ms) ? ca.previous_sample_ms : null,
              afterPreviousSampleMs: null,
              beforeTransitionReason:
                typeof ca.transition_reason === 'string' ? ca.transition_reason : null,
              afterTransitionReason: null,
            }
          : {}),
        beforeCompared: cmpA,
        afterCompared: null,
      });
    } else if (ca && cb) {
      const varA = typeof ca.variable === 'string' ? ca.variable : null;
      const varB = typeof cb.variable === 'string' ? cb.variable : null;
      const expA = Array.isArray(ca.expected) ? ca.expected : null;
      const expB = Array.isArray(cb.expected) ? cb.expected : null;
      const actA: ScalarValue = ca.actual === undefined ? null : ca.actual;
      const actB: ScalarValue = cb.actual === undefined ? null : cb.actual;
      const msA = isNum(ca.sample_ms) ? ca.sample_ms : null;
      const msB = isNum(cb.sample_ms) ? cb.sample_ms : null;
      const expAvA = typeof ca.expected_availability === 'string' ? ca.expected_availability : null;
      const expAvB = typeof cb.expected_availability === 'string' ? cb.expected_availability : null;
      const actAvA = typeof ca.actual_availability === 'string' ? ca.actual_availability : null;
      const actAvB = typeof cb.actual_availability === 'string' ? cb.actual_availability : null;
      const avMsA = isNum(ca.availability_ms) ? ca.availability_ms : null;
      const avMsB = isNum(cb.availability_ms) ? cb.availability_ms : null;
      const avSinceA = isNum(ca.availability_since_ms) ? ca.availability_since_ms : null;
      const avSinceB = isNum(cb.availability_since_ms) ? cb.availability_since_ms : null;
      const avReasonA = typeof ca.availability_reason === 'string' ? ca.availability_reason : null;
      const avReasonB = typeof cb.availability_reason === 'string' ? cb.availability_reason : null;
      const expTrA = typeof ca.expected_transition === 'string' ? ca.expected_transition : null;
      const expTrB = typeof cb.expected_transition === 'string' ? cb.expected_transition : null;
      const prevA: ScalarValue = ca.previous === undefined ? null : ca.previous;
      const prevB: ScalarValue = cb.previous === undefined ? null : cb.previous;
      const prevMsA = isNum(ca.previous_sample_ms) ? ca.previous_sample_ms : null;
      const prevMsB = isNum(cb.previous_sample_ms) ? cb.previous_sample_ms : null;
      const trReasonA = typeof ca.transition_reason === 'string' ? ca.transition_reason : null;
      const trReasonB = typeof cb.transition_reason === 'string' ? cb.transition_reason : null;
      const cmpA = Array.isArray(ca.compared) && ca.compared.length > 0 ? ca.compared : null;
      const cmpB = Array.isArray(cb.compared) && cb.compared.length > 0 ? cb.compared : null;

      const changed =
        varA !== varB ||
        !expectedEqual(expA, expB) ||
        !valuesClose(actA, actB, atol, rtol).isClose ||
        !valuesClose(msA, msB, atol, rtol).isClose ||
        expAvA !== expAvB ||
        actAvA !== actAvB ||
        !valuesClose(avMsA, avMsB, atol, rtol).isClose ||
        !valuesClose(avSinceA, avSinceB, atol, rtol).isClose ||
        avReasonA !== avReasonB ||
        expTrA !== expTrB ||
        !valuesClose(prevA, prevB, atol, rtol).isClose ||
        !valuesClose(prevMsA, prevMsB, atol, rtol).isClose ||
        trReasonA !== trReasonB ||
        !comparedEqual(cmpA, cmpB, atol, rtol);
      if (changed) {
        diffs.push({
          condition: cid,
          change: 'changed',
          beforeVariable: varA,
          afterVariable: varB,
          beforeExpected: expA !== null ? cloneJson(expA) : null,
          afterExpected: expB !== null ? cloneJson(expB) : null,
          beforeActual: actA,
          afterActual: actB,
          beforeSampleMs: msA,
          afterSampleMs: msB,
          beforeExpectedAvailability: expAvA,
          afterExpectedAvailability: expAvB,
          beforeActualAvailability: actAvA,
          afterActualAvailability: actAvB,
          beforeAvailabilityMs: avMsA,
          afterAvailabilityMs: avMsB,
          beforeAvailabilitySinceMs: avSinceA,
          afterAvailabilitySinceMs: avSinceB,
          beforeAvailabilityReason: avReasonA,
          afterAvailabilityReason: avReasonB,
          ...(expTrA !== null ||
          expTrB !== null ||
          prevA !== null ||
          prevB !== null ||
          prevMsA !== null ||
          prevMsB !== null ||
          trReasonA !== null ||
          trReasonB !== null
            ? {
                beforeExpectedTransition: expTrA,
                afterExpectedTransition: expTrB,
                beforePrevious: prevA,
                afterPrevious: prevB,
                beforePreviousSampleMs: prevMsA,
                afterPreviousSampleMs: prevMsB,
                beforeTransitionReason: trReasonA,
                afterTransitionReason: trReasonB,
              }
            : {}),
          beforeCompared: cmpA !== null ? cloneJson(cmpA) : null,
          afterCompared: cmpB !== null ? cloneJson(cmpB) : null,
        });
      }
    }
  }
  return diffs;
}

function diffStepWrites(
  sa: RawStep,
  sb: RawStep,
  atol: number,
  rtol: number,
): TimelineStepWriteDiff[] {
  const fa = isObject(sa.failure) ? sa.failure : null;
  const fb = isObject(sb.failure) ? sb.failure : null;
  const writesA: RawFailedWrite[] = fa && Array.isArray(fa.writes) ? fa.writes : [];
  const writesB: RawFailedWrite[] = fb && Array.isArray(fb.writes) ? fb.writes : [];
  const count = Math.max(writesA.length, writesB.length);
  const diffs: TimelineStepWriteDiff[] = [];
  for (let widx = 0; widx < count; widx++) {
    const wa = widx < writesA.length ? writesA[widx] : undefined;
    const wb = widx < writesB.length ? writesB[widx] : undefined;
    if (!wa && wb) {
      diffs.push({
        index: widx,
        change: 'added',
        beforeVariable: null,
        afterVariable: typeof wb.variable === 'string' ? wb.variable : null,
        beforeAtMs: null,
        afterAtMs: isNum(wb.at_ms) ? wb.at_ms : null,
        beforeValue: null,
        afterValue: wb.value === undefined ? null : wb.value,
        beforeApplied: null,
        afterApplied: typeof wb.applied === 'boolean' ? wb.applied : null,
        beforeReason: null,
        afterReason: typeof wb.reason === 'string' ? wb.reason : null,
      });
    } else if (wa && !wb) {
      diffs.push({
        index: widx,
        change: 'removed',
        beforeVariable: typeof wa.variable === 'string' ? wa.variable : null,
        afterVariable: null,
        beforeAtMs: isNum(wa.at_ms) ? wa.at_ms : null,
        afterAtMs: null,
        beforeValue: wa.value === undefined ? null : wa.value,
        afterValue: null,
        beforeApplied: typeof wa.applied === 'boolean' ? wa.applied : null,
        afterApplied: null,
        beforeReason: typeof wa.reason === 'string' ? wa.reason : null,
        afterReason: null,
      });
    } else if (wa && wb) {
      const varA = typeof wa.variable === 'string' ? wa.variable : null;
      const varB = typeof wb.variable === 'string' ? wb.variable : null;
      const atA = isNum(wa.at_ms) ? wa.at_ms : null;
      const atB = isNum(wb.at_ms) ? wb.at_ms : null;
      const valA: ScalarValue = wa.value === undefined ? null : wa.value;
      const valB: ScalarValue = wb.value === undefined ? null : wb.value;
      const appA = typeof wa.applied === 'boolean' ? wa.applied : null;
      const appB = typeof wb.applied === 'boolean' ? wb.applied : null;
      const reasonA = typeof wa.reason === 'string' ? wa.reason : null;
      const reasonB = typeof wb.reason === 'string' ? wb.reason : null;
      const changed =
        varA !== varB ||
        !valuesClose(atA, atB, atol, rtol).isClose ||
        !valuesClose(valA, valB, atol, rtol).isClose ||
        !strictScalarEqual(appA, appB) ||
        reasonA !== reasonB;
      if (changed) {
        diffs.push({
          index: widx,
          change: 'changed',
          beforeVariable: varA,
          afterVariable: varB,
          beforeAtMs: atA,
          afterAtMs: atB,
          beforeValue: valA,
          afterValue: valB,
          beforeApplied: appA,
          afterApplied: appB,
          beforeReason: reasonA,
          afterReason: reasonB,
        });
      }
    }
  }
  return diffs;
}

const CAN_EVIDENCE_STRICT_FIELDS = [
  'network',
  'kind',
  'message',
  'can_id',
  'extended',
  'pgn',
  'sa',
  'da',
  'matched_count',
] as const;

const CAN_EVIDENCE_TIME_FIELDS = [
  'at_ms',
  'started_at_ms',
  'observable_at_ms',
  'ack_at_ms',
] as const;

const CAN_SIGNAL_FIELDS = ['expected', 'actual', 'state', 'matched'] as const;

function buildCanEvidenceDiffEntry(
  change: 'added' | 'removed' | 'changed',
  cea: RawCanEvidence | null,
  ceb: RawCanEvidence | null,
  signalDiffs: TimelineStepCanSignalDiff[],
): TimelineStepCanEvidenceDiff {
  return {
    change,
    beforeNetwork: cea && typeof cea.network === 'string' ? cea.network : null,
    afterNetwork: ceb && typeof ceb.network === 'string' ? ceb.network : null,
    beforeKind: cea && typeof cea.kind === 'string' ? cea.kind : null,
    afterKind: ceb && typeof ceb.kind === 'string' ? ceb.kind : null,
    beforeMessage: cea && typeof cea.message === 'string' ? cea.message : null,
    afterMessage: ceb && typeof ceb.message === 'string' ? ceb.message : null,
    beforeCanId: cea && isNum(cea.can_id) ? cea.can_id : null,
    afterCanId: ceb && isNum(ceb.can_id) ? ceb.can_id : null,
    beforeExtended: cea && typeof cea.extended === 'boolean' ? cea.extended : null,
    afterExtended: ceb && typeof ceb.extended === 'boolean' ? ceb.extended : null,
    beforePgn: cea && isNum(cea.pgn) ? cea.pgn : null,
    afterPgn: ceb && isNum(ceb.pgn) ? ceb.pgn : null,
    beforeSa: cea && isNum(cea.sa) ? cea.sa : null,
    afterSa: ceb && isNum(ceb.sa) ? ceb.sa : null,
    beforeDa: cea && isNum(cea.da) ? cea.da : null,
    afterDa: ceb && isNum(ceb.da) ? ceb.da : null,
    beforeAtMs: cea && isNum(cea.at_ms) ? cea.at_ms : null,
    afterAtMs: ceb && isNum(ceb.at_ms) ? ceb.at_ms : null,
    beforeStartedAtMs: cea && isNum(cea.started_at_ms) ? cea.started_at_ms : null,
    afterStartedAtMs: ceb && isNum(ceb.started_at_ms) ? ceb.started_at_ms : null,
    beforeObservableAtMs: cea && isNum(cea.observable_at_ms) ? cea.observable_at_ms : null,
    afterObservableAtMs: ceb && isNum(ceb.observable_at_ms) ? ceb.observable_at_ms : null,
    beforeAckAtMs: cea && isNum(cea.ack_at_ms) ? cea.ack_at_ms : null,
    afterAckAtMs: ceb && isNum(ceb.ack_at_ms) ? ceb.ack_at_ms : null,
    beforeMatchedCount: cea && isNum(cea.matched_count) ? cea.matched_count : null,
    afterMatchedCount: ceb && isNum(ceb.matched_count) ? ceb.matched_count : null,
    signalDiffs,
  };
}

function indexCanSignals(ce: RawCanEvidence): Map<string, RawCanEvidenceSignal> {
  const map = new Map<string, RawCanEvidenceSignal>();
  if (Array.isArray(ce.signals)) {
    for (const s of ce.signals) {
      if (isObject(s) && typeof s.name === 'string') {
        map.set(s.name, s);
      }
    }
  }
  return map;
}

function diffStepCanEvidence(
  sa: RawStep,
  sb: RawStep,
  atol: number,
  rtol: number,
): TimelineStepCanEvidenceDiff | null {
  const cea = isObject(sa.can_evidence) ? (sa.can_evidence as RawCanEvidence) : null;
  const ceb = isObject(sb.can_evidence) ? (sb.can_evidence as RawCanEvidence) : null;
  if (!cea && !ceb) return null;
  if (!cea && ceb) {
    const sigsB = indexCanSignals(ceb);
    const sigDiffs: TimelineStepCanSignalDiff[] = [...sigsB.keys()]
      .sort(compareTextAsc)
      .map((name) => {
        const sg = sigsB.get(name)!;
        return {
          name,
          change: 'added',
          beforeExpected: null,
          afterExpected: typeof sg.expected === 'string' ? sg.expected : null,
          beforeActual: null,
          afterActual: typeof sg.actual === 'string' ? sg.actual : null,
          beforeState: null,
          afterState: typeof sg.state === 'string' ? sg.state : null,
          beforeMatched: null,
          afterMatched: typeof sg.matched === 'boolean' ? sg.matched : null,
        };
      });
    return buildCanEvidenceDiffEntry('added', null, ceb, sigDiffs);
  }
  if (cea && !ceb) {
    const sigsA = indexCanSignals(cea);
    const sigDiffs: TimelineStepCanSignalDiff[] = [...sigsA.keys()]
      .sort(compareTextAsc)
      .map((name) => {
        const sg = sigsA.get(name)!;
        return {
          name,
          change: 'removed',
          beforeExpected: typeof sg.expected === 'string' ? sg.expected : null,
          afterExpected: null,
          beforeActual: typeof sg.actual === 'string' ? sg.actual : null,
          afterActual: null,
          beforeState: typeof sg.state === 'string' ? sg.state : null,
          afterState: null,
          beforeMatched: typeof sg.matched === 'boolean' ? sg.matched : null,
          afterMatched: null,
        };
      });
    return buildCanEvidenceDiffEntry('removed', cea, null, sigDiffs);
  }

  const ceA = cea!;
  const ceB = ceb!;
  let ceChanged = false;
  for (const field of CAN_EVIDENCE_STRICT_FIELDS) {
    if (!strictScalarEqual(ceA[field] ?? null, ceB[field] ?? null)) {
      ceChanged = true;
      break;
    }
  }
  if (!ceChanged) {
    for (const field of CAN_EVIDENCE_TIME_FIELDS) {
      if (!valuesClose(ceA[field] ?? null, ceB[field] ?? null, atol, rtol).isClose) {
        ceChanged = true;
        break;
      }
    }
  }

  const sigsA = indexCanSignals(ceA);
  const sigsB = indexCanSignals(ceB);
  const allNames = [...new Set<string>([...sigsA.keys(), ...sigsB.keys()])].sort(compareTextAsc);
  const sigDiffs: TimelineStepCanSignalDiff[] = [];
  for (const name of allNames) {
    const sga = sigsA.get(name);
    const sgb = sigsB.get(name);
    if (!sga && sgb) {
      sigDiffs.push({
        name,
        change: 'added',
        beforeExpected: null,
        afterExpected: typeof sgb.expected === 'string' ? sgb.expected : null,
        beforeActual: null,
        afterActual: typeof sgb.actual === 'string' ? sgb.actual : null,
        beforeState: null,
        afterState: typeof sgb.state === 'string' ? sgb.state : null,
        beforeMatched: null,
        afterMatched: typeof sgb.matched === 'boolean' ? sgb.matched : null,
      });
    } else if (sga && !sgb) {
      sigDiffs.push({
        name,
        change: 'removed',
        beforeExpected: typeof sga.expected === 'string' ? sga.expected : null,
        afterExpected: null,
        beforeActual: typeof sga.actual === 'string' ? sga.actual : null,
        afterActual: null,
        beforeState: typeof sga.state === 'string' ? sga.state : null,
        afterState: null,
        beforeMatched: typeof sga.matched === 'boolean' ? sga.matched : null,
        afterMatched: null,
      });
    } else if (sga && sgb) {
      let sigChanged = false;
      for (const sf of CAN_SIGNAL_FIELDS) {
        if (!strictScalarEqual(sga[sf] ?? null, sgb[sf] ?? null)) {
          sigChanged = true;
          break;
        }
      }
      if (sigChanged) {
        sigDiffs.push({
          name,
          change: 'changed',
          beforeExpected: typeof sga.expected === 'string' ? sga.expected : null,
          afterExpected: typeof sgb.expected === 'string' ? sgb.expected : null,
          beforeActual: typeof sga.actual === 'string' ? sga.actual : null,
          afterActual: typeof sgb.actual === 'string' ? sgb.actual : null,
          beforeState: typeof sga.state === 'string' ? sga.state : null,
          afterState: typeof sgb.state === 'string' ? sgb.state : null,
          beforeMatched: typeof sga.matched === 'boolean' ? sga.matched : null,
          afterMatched: typeof sgb.matched === 'boolean' ? sgb.matched : null,
        });
      }
    }
  }

  if (!ceChanged && sigDiffs.length === 0) return null;
  return buildCanEvidenceDiffEntry('changed', ceA, ceB, sigDiffs);
}

function watchCombinatorOf(step: RawStep | undefined): string | null {
  if (!step || !isObject(step.watch)) return null;
  return typeof step.watch.combinator === 'string' ? step.watch.combinator : 'all';
}

function watchCombinatorDiffers(combA: string | null, combB: string | null): boolean {
  if (combA === combB) return false;
  return !((combA === null && combB === 'all') || (combA === 'all' && combB === null));
}

function selectVariables(
  doc: RawTimeline,
  varFilter: Set<string> | null,
  partFilter: Set<string> | null,
  excludeWallClock: boolean,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of doc.variables || []) {
    if (!isObject(v) || typeof v.name !== 'string' || !v.name || seen.has(v.name)) continue;
    const part =
      typeof v.participant === 'string' && v.participant ? v.participant : participantOf(v.name);
    if (varFilter !== null && !varFilter.has(v.name)) continue;
    if (partFilter !== null && !partFilter.has(part)) continue;
    if (excludeWallClock && isWallClockVariable(v.name)) continue;
    seen.add(v.name);
    out.push(v.name);
  }
  return out;
}

function compareSeriesGapOrder(a: RawSeriesGap, b: RawSeriesGap): number {
  if (a.after_ms !== b.after_ms) return a.after_ms - b.after_ms;
  const ba = a.before_ms ?? Infinity;
  const bb = b.before_ms ?? Infinity;
  if (ba !== bb) return ba - bb;
  if (a.from_generation !== b.from_generation) return a.from_generation - b.from_generation;
  const ta = a.to_generation ?? -1;
  const tb = b.to_generation ?? -1;
  if (ta !== tb) return ta - tb;
  return compareTextAsc(a.kind, b.kind);
}

function seriesGapsEqual(
  gapsA: readonly RawSeriesGap[],
  gapsB: readonly RawSeriesGap[],
  atol: number,
  rtol: number,
): boolean {
  if (gapsA.length !== gapsB.length) return false;
  for (let i = 0; i < gapsA.length; i++) {
    const a = gapsA[i];
    const b = gapsB[i];
    if (!valuesClose(a.after_ms, b.after_ms, atol, rtol).isClose) return false;
    if (!valuesClose(a.before_ms, b.before_ms, atol, rtol).isClose) return false;
    if (a.kind !== b.kind) return false;
    if (a.from_generation !== b.from_generation) return false;
    if (a.to_generation !== b.to_generation) return false;
  }
  return true;
}

function diffPeerGenerations(
  docA: RawTimeline,
  docB: RawTimeline,
  partFilter: Set<string> | null,
  atol: number,
  rtol: number,
): TimelinePeerGenerationDiff[] {
  const mapA = new Map<string, RawPeerGeneration>();
  const mapB = new Map<string, RawPeerGeneration>();
  for (const pg of docA.peer_generations ?? []) {
    if (partFilter !== null && !partFilter.has(pg.participant)) continue;
    mapA.set(JSON.stringify([pg.participant, pg.generation]), { ...pg });
  }
  for (const pg of docB.peer_generations ?? []) {
    if (partFilter !== null && !partFilter.has(pg.participant)) continue;
    mapB.set(JSON.stringify([pg.participant, pg.generation]), { ...pg });
  }
  const allEntries: { key: string; participant: string; generation: number }[] = [];
  const seen = new Set<string>();
  for (const [key, pg] of [...mapA.entries(), ...mapB.entries()]) {
    if (seen.has(key)) continue;
    seen.add(key);
    allEntries.push({ key, participant: pg.participant, generation: pg.generation });
  }
  allEntries.sort(
    (a, b) => compareTextAsc(a.participant, b.participant) || a.generation - b.generation,
  );
  const diffs: TimelinePeerGenerationDiff[] = [];
  for (const { key, participant, generation } of allEntries) {
    const a = mapA.get(key) ?? null;
    const b = mapB.get(key) ?? null;
    if (!a && b) {
      diffs.push({ participant, generation, change: 'added', before: null, after: b });
    } else if (a && !b) {
      diffs.push({ participant, generation, change: 'removed', before: a, after: null });
    } else if (a && b) {
      const same =
        valuesClose(a.first_step_ms, b.first_step_ms, atol, rtol).isClose &&
        a.first_step_origin === b.first_step_origin &&
        a.reconnects === b.reconnects;
      if (!same) {
        diffs.push({ participant, generation, change: 'changed', before: a, after: b });
      }
    }
  }
  return diffs;
}

/**
 * Compares two vehicle-sil timelines (JSON string or parsed object, format 2, 3, or 4)
 * with the same semantics as Python `vehicle_sil_control.timeline.diff_timelines()`.
 *
 * - Normalizes v2, v3, and v4 inputs non-destructively via `readTimeline()`.
 * - Excludes wall-clock metrics (`isWallClockVariable()`) by default (`excludeWallClock: true`),
 *   keeping deterministic built-in variables (`ecu.connected`, `peer.steps`, `j1939.*`, `can.*`, `lin.*`, `eth.*`).
 * - Compares each `(variable, source)` series independently on the timestamp union in `[0, commonEndMs]`
 *   with gap-aware zero-order hold and `atol`/`rtol`.
 * - Compares steps, events, inline CAN frames, and faults (skipping `networkKind` diffs only when
 *   one side is a v2 unknown `null`).
 */
export function diffTimelines(
  before: unknown,
  after: unknown,
  options: TimelineDiffOptions = {},
): TimelineDiffResult {
  const resA = readTimeline(before);
  if (resA.error !== undefined) {
    throw new Error(`Invalid 'before' timeline: ${resA.error}`);
  }
  const resB = readTimeline(after);
  if (resB.error !== undefined) {
    throw new Error(`Invalid 'after' timeline: ${resB.error}`);
  }
  const docA = resA.timeline;
  const docB = resB.timeline;

  const atol = validateNonNegFinite(options.atol ?? 1e-9, 'atol');
  const rtol = validateNonNegFinite(options.rtol ?? 0, 'rtol');
  const excludeWallClock = options.excludeWallClock ?? true;
  const maxVariables = validateNonNegInt(options.maxVariables ?? 50, 'maxVariables');
  const maxEvents = validateNonNegInt(options.maxEvents ?? 20, 'maxEvents');
  const maxCan = validateNonNegInt(options.maxCan ?? 20, 'maxCan');
  const maxFaults = validateNonNegInt(options.maxFaults ?? 20, 'maxFaults');
  const varFilter = normalizeFilter(options.variables, 'variables');
  const partFilter = normalizeFilter(options.participants, 'participants');

  const seriesA = parseDiffSeries(docA);
  const seriesB = parseDiffSeries(docB);
  const eventsA = parseEvents(docA);
  const eventsB = parseEvents(docB);
  const canA = parseCanFrames(docA);
  const canB = parseCanFrames(docB);

  const endA = endMsOf(docA, seriesA, eventsA, canA);
  const endB = endMsOf(docB, seriesB, eventsB, canB);
  const commonEndMs = Math.min(endA, endB);
  const endTimeDiffMs = endB - endA;

  const beforeStatus =
    isObject(docA.scenario) && typeof docA.scenario.status === 'string'
      ? docA.scenario.status
      : null;
  const afterStatus =
    isObject(docB.scenario) && typeof docB.scenario.status === 'string'
      ? docB.scenario.status
      : null;

  const beforeFailedAtMs =
    isObject(docA.scenario) && isNum(docA.scenario.failed_at_ms)
      ? docA.scenario.failed_at_ms
      : null;
  const afterFailedAtMs =
    isObject(docB.scenario) && isNum(docB.scenario.failed_at_ms)
      ? docB.scenario.failed_at_ms
      : null;
  const beforeScCode =
    isObject(docA.scenario) && typeof docA.scenario.code === 'string' ? docA.scenario.code : null;
  const afterScCode =
    isObject(docB.scenario) && typeof docB.scenario.code === 'string' ? docB.scenario.code : null;
  const scAtSame = valuesClose(beforeFailedAtMs, afterFailedAtMs, atol, rtol).isClose;
  const scenarioFailureDiff: TimelineScenarioFailureDiff | null =
    !scAtSame || beforeScCode !== afterScCode
      ? {
          beforeFailedAtMs,
          afterFailedAtMs,
          beforeCode: beforeScCode,
          afterCode: afterScCode,
        }
      : null;

  // Step differences (unaffected by variable/participant/wall-clock filters)
  const stepsA = new Map<number, RawStep>();
  const stepsB = new Map<number, RawStep>();
  (docA.steps || []).forEach((s, i) => {
    const idx = Number.isInteger(s.index) ? s.index : i + 1;
    stepsA.set(idx, s);
  });
  (docB.steps || []).forEach((s, i) => {
    const idx = Number.isInteger(s.index) ? s.index : i + 1;
    stepsB.set(idx, s);
  });
  const allStepIdxs = [...new Set<number>([...stepsA.keys(), ...stepsB.keys()])].sort(
    (a, b) => a - b,
  );
  const stepDiffs: TimelineStepDiff[] = [];
  for (const idx of allStepIdxs) {
    const sa = stepsA.get(idx);
    const sb = stepsB.get(idx);
    if (!sa && sb) {
      const fwB = stepFailureWriteInfo(sb);
      const textB = typeof sb.text === 'string' ? sb.text : null;
      stepDiffs.push({
        index: idx,
        change: 'added',
        kind: typeof sb.kind === 'string' ? sb.kind : null,
        beforeKind: null,
        text: textB,
        beforeText: null,
        afterText: textB,
        beforeStatus: null,
        afterStatus: typeof sb.status === 'string' ? sb.status : null,
        beforeAtMs: null,
        afterAtMs: isNum(sb.at_ms) ? sb.at_ms : null,
        beforeCode: null,
        afterCode: typeof sb.code === 'string' ? sb.code : null,
        beforeFailureWrite: null,
        afterFailureWrite: fwB.write,
        beforeFailureWriteVariable: null,
        afterFailureWriteVariable: fwB.variable,
        conditionDiffs: [],
        writeDiffs: [],
        canEvidenceDiff: null,
      });
    } else if (sa && !sb) {
      const fwA = stepFailureWriteInfo(sa);
      const kindA = typeof sa.kind === 'string' ? sa.kind : null;
      const textA = typeof sa.text === 'string' ? sa.text : null;
      stepDiffs.push({
        index: idx,
        change: 'removed',
        kind: kindA,
        beforeKind: kindA,
        text: textA,
        beforeText: textA,
        afterText: null,
        beforeStatus: typeof sa.status === 'string' ? sa.status : null,
        afterStatus: null,
        beforeAtMs: isNum(sa.at_ms) ? sa.at_ms : null,
        afterAtMs: null,
        beforeCode: typeof sa.code === 'string' ? sa.code : null,
        afterCode: null,
        beforeFailureWrite: fwA.write,
        afterFailureWrite: null,
        beforeFailureWriteVariable: fwA.variable,
        afterFailureWriteVariable: null,
        conditionDiffs: [],
        writeDiffs: [],
        canEvidenceDiff: null,
      });
    } else if (sa && sb) {
      const atA = isNum(sa.at_ms) ? sa.at_ms : null;
      const atB = isNum(sb.at_ms) ? sb.at_ms : null;
      const atSame = valuesClose(atA, atB, atol, rtol).isClose;
      const statusA = typeof sa.status === 'string' ? sa.status : null;
      const statusB = typeof sb.status === 'string' ? sb.status : null;
      const codeA = typeof sa.code === 'string' ? sa.code : null;
      const codeB = typeof sb.code === 'string' ? sb.code : null;
      const kindA = typeof sa.kind === 'string' ? sa.kind : null;
      const kindB = typeof sb.kind === 'string' ? sb.kind : null;
      const textA = typeof sa.text === 'string' ? sa.text : null;
      const textB = typeof sb.text === 'string' ? sb.text : null;
      const combA = watchCombinatorOf(sa);
      const combB = watchCombinatorOf(sb);
      const combDiffers = watchCombinatorDiffers(combA, combB);
      const fwA = stepFailureWriteInfo(sa);
      const fwB = stepFailureWriteInfo(sb);
      const conditionDiffs = diffStepConditions(sa, sb, atol, rtol);
      const writeDiffs = diffStepWrites(sa, sb, atol, rtol);
      const canEvidenceDiff = diffStepCanEvidence(sa, sb, atol, rtol);
      if (
        statusA !== statusB ||
        codeA !== codeB ||
        !atSame ||
        kindA !== kindB ||
        textA !== textB ||
        combDiffers ||
        fwA.write !== fwB.write ||
        conditionDiffs.length > 0 ||
        writeDiffs.length > 0 ||
        canEvidenceDiff !== null
      ) {
        stepDiffs.push({
          index: idx,
          change: 'changed',
          kind: kindB,
          beforeKind: kindA,
          text: textB,
          beforeText: textA,
          afterText: textB,
          beforeStatus: statusA,
          afterStatus: statusB,
          beforeAtMs: atA,
          afterAtMs: atB,
          beforeCode: codeA,
          afterCode: codeB,
          beforeFailureWrite: fwA.write,
          afterFailureWrite: fwB.write,
          beforeFailureWriteVariable: fwA.variable,
          afterFailureWriteVariable: fwB.variable,
          ...(combDiffers ? { beforeWatchCombinator: combA, afterWatchCombinator: combB } : {}),
          conditionDiffs,
          writeDiffs,
          canEvidenceDiff,
        });
      }
    }
  }

  // Variable comparison
  const namesA = selectVariables(docA, varFilter, partFilter, excludeWallClock);
  const namesB = selectVariables(docB, varFilter, partFilter, excludeWallClock);
  const setA = new Set(namesA);
  const setB = new Set(namesB);
  const addedVariables = namesB.filter((n) => !setA.has(n)).sort(compareTextAsc);
  const removedVariables = namesA.filter((n) => !setB.has(n)).sort(compareTextAsc);
  const commonVariables = namesA.filter((n) => setB.has(n));

  const extraSourcesByVar = new Map<string, Set<string>>();
  for (const s of [...seriesA.values(), ...seriesB.values()]) {
    if (s.source !== 'sampled' && s.source !== 'written') {
      const set = extraSourcesByVar.get(s.variable) ?? new Set<string>();
      set.add(s.source);
      extraSourcesByVar.set(s.variable, set);
    }
  }

  const diverged: TimelineVariableDiff[] = [];
  const seriesGapDiffs: TimelineSeriesGapDiff[] = [];
  for (const varName of commonVariables) {
    const sources: string[] = [];
    for (const src of ['sampled', 'written']) {
      if (seriesA.has(`${varName}\0${src}`) || seriesB.has(`${varName}\0${src}`)) {
        sources.push(src);
      }
    }
    const extras = extraSourcesByVar.get(varName);
    if (extras) {
      sources.push(...[...extras].sort(compareTextAsc));
    }

    for (const sourceLabel of sources) {
      const sa = seriesA.get(`${varName}\0${sourceLabel}`);
      const sb = seriesB.get(`${varName}\0${sourceLabel}`);
      const hiA = sa ? upperBound(sa.times, commonEndMs, sa.appliedLen) : 0;
      const hiB = sb ? upperBound(sb.times, commonEndMs, sb.appliedLen) : 0;

      const tsSet = new Set<number>();
      let hasEarlyHorizon = false;
      const collectSeries = (s: DiffSeries | undefined, hi: number) => {
        if (!s) return;
        for (let i = 0; i < hi; i++) tsSet.add(s.times[i]);
        for (const g of s.droppedGaps) {
          if (g.fromMs >= 0 && g.fromMs <= commonEndMs) tsSet.add(g.fromMs);
          if (g.beforeMs !== null && g.beforeMs >= 0 && g.beforeMs <= commonEndMs) {
            tsSet.add(g.beforeMs);
          }
        }
        for (const ug of s.unobservedGaps) {
          if (ug.after_ms >= 0 && ug.after_ms <= commonEndMs) tsSet.add(ug.after_ms);
          if (ug.before_ms !== null && ug.before_ms >= 0 && ug.before_ms <= commonEndMs) {
            tsSet.add(ug.before_ms);
          }
          const upper = ug.before_ms !== null ? Math.min(ug.before_ms, commonEndMs) : commonEndMs;
          if (ug.after_ms >= 0 && ug.after_ms < upper) {
            const mid = (ug.after_ms + upper) / 2;
            if (mid > ug.after_ms && mid < upper) {
              tsSet.add(mid);
            } else {
              const afterStep = nextAfterPosInf(ug.after_ms);
              if (afterStep < upper) tsSet.add(afterStep);
            }
          }
          if (ug.before_ms === null && ug.after_ms < commonEndMs) {
            tsSet.add(commonEndMs);
          }
        }
        if (s.source === 'sampled' && s.lastMs !== null) {
          if (s.lastMs >= 0 && s.lastMs <= commonEndMs) tsSet.add(s.lastMs);
          if (s.lastMs < commonEndMs) hasEarlyHorizon = true;
        }
      };
      collectSeries(sa, hiA);
      collectSeries(sb, hiB);
      if (hasEarlyHorizon) tsSet.add(commonEndMs);

      const gapsInRangeA = (sa?.unobservedGaps ?? [])
        .filter((g) => g.after_ms >= 0 && g.after_ms <= commonEndMs)
        .map((g) => ({ ...g }))
        .sort(compareSeriesGapOrder);
      const gapsInRangeB = (sb?.unobservedGaps ?? [])
        .filter((g) => g.after_ms >= 0 && g.after_ms <= commonEndMs)
        .map((g) => ({ ...g }))
        .sort(compareSeriesGapOrder);
      if (!seriesGapsEqual(gapsInRangeA, gapsInRangeB, atol, rtol)) {
        seriesGapDiffs.push({
          variable: varName,
          source: sourceLabel,
          beforeGaps: gapsInRangeA,
          afterGaps: gapsInRangeB,
        });
      }

      const timesUnion = [...tsSet].sort((a, b) => a - b);
      let firstDivMs: number | null = null;
      let beforeAtFirst: ScalarValue = null;
      let afterAtFirst: ScalarValue = null;
      let maxAbsDiff: number | null = null;
      let maxDiffMs: number | null = null;
      let maxDiffOverflowed = false;

      const checkSample = (probeT: number) => {
        const idxA = sa ? holdIndex(sa, probeT) : -1;
        const idxB = sb ? holdIndex(sb, probeT) : -1;
        const valA: ScalarValue = idxA >= 0 && sa ? sa.values[idxA] : null;
        const valB: ScalarValue = idxB >= 0 && sb ? sb.values[idxB] : null;
        const cmp = valuesClose(valA, valB, atol, rtol);
        if (!cmp.isClose) {
          if (firstDivMs === null) {
            firstDivMs = probeT;
            beforeAtFirst = valA;
            afterAtFirst = valB;
          }
          if (cmp.overflowed) {
            if (!maxDiffOverflowed) {
              maxDiffOverflowed = true;
              maxAbsDiff = null;
              maxDiffMs = probeT;
            }
          } else if (!maxDiffOverflowed && cmp.absDiff !== null) {
            if (maxAbsDiff === null || cmp.absDiff > maxAbsDiff) {
              maxAbsDiff = cmp.absDiff;
              maxDiffMs = probeT;
            }
          }
        }
      };

      const lastMsA = sa && sa.source === 'sampled' ? sa.lastMs : null;
      const lastMsB = sb && sb.source === 'sampled' ? sb.lastMs : null;
      for (const tVal of timesUnion) {
        checkSample(tVal);
        if (tVal < commonEndMs && (tVal === lastMsA || tVal === lastMsB)) {
          const tAfter = nextAfterPosInf(tVal);
          if (tAfter <= commonEndMs) {
            checkSample(tAfter);
          }
        }
      }

      if (firstDivMs !== null) {
        const endIdxA = sa ? holdIndex(sa, commonEndMs) : -1;
        const endIdxB = sb ? holdIndex(sb, commonEndMs) : -1;
        const lastA = lastObservedInRange(sa, commonEndMs);
        const lastB = lastObservedInRange(sb, commonEndMs);
        diverged.push({
          variable: varName,
          source: sourceLabel,
          firstDivergenceMs: firstDivMs,
          beforeAtFirst,
          afterAtFirst,
          maxAbsDiff,
          maxDiffMs,
          finalBefore: endIdxA >= 0 && sa ? sa.values[endIdxA] : null,
          finalAfter: endIdxB >= 0 && sb ? sb.values[endIdxB] : null,
          lastBefore: lastA.value,
          lastBeforeMs: lastA.atMs,
          lastAfter: lastB.value,
          lastAfterMs: lastB.atMs,
        });
      }
    }
  }
  diverged.sort(
    (a, b) =>
      a.firstDivergenceMs - b.firstDivergenceMs ||
      compareTextAsc(a.variable, b.variable) ||
      compareTextAsc(a.source, b.source),
  );

  // I/O availability history comparison over [0, commonEndMs] (symmetric with variable selection).
  const beforeRecToForAvail = isNum(docA.recorded_to_ms) ? docA.recorded_to_ms : null;
  const afterRecToForAvail = isNum(docB.recorded_to_ms) ? docB.recorded_to_ms : null;
  const availDiverged: TimelineAvailabilityDiff[] = [];
  for (const varName of commonVariables) {
    const sa = seriesA.get(`${varName}\0sampled`);
    const sb = seriesB.get(`${varName}\0sampled`);
    const availA = sa ? sa.availability : null;
    const availB = sb ? sb.availability : null;
    if (availA === null && availB === null) continue;

    const gapsA = availabilityGapsOf(docA.limits, varName);
    const gapsB = availabilityGapsOf(docB.limits, varName);
    const avTsSet = new Set<number>([0, commonEndMs]);
    let transitionsBefore = 0;
    if (availA !== null) {
      for (const e of availA) {
        if (e.at_ms >= 0 && e.at_ms <= commonEndMs) {
          transitionsBefore++;
          avTsSet.add(e.at_ms);
        }
      }
    }
    let transitionsAfter = 0;
    if (availB !== null) {
      for (const e of availB) {
        if (e.at_ms >= 0 && e.at_ms <= commonEndMs) {
          transitionsAfter++;
          avTsSet.add(e.at_ms);
        }
      }
    }
    for (const g of gapsA) {
      if (g.from >= 0 && g.from <= commonEndMs) avTsSet.add(g.from);
      if (g.before !== null && g.before >= 0 && g.before <= commonEndMs) avTsSet.add(g.before);
    }
    for (const g of gapsB) {
      if (g.from >= 0 && g.from <= commonEndMs) avTsSet.add(g.from);
      if (g.before !== null && g.before >= 0 && g.before <= commonEndMs) avTsSet.add(g.before);
    }

    const probeTimes = [...avTsSet].sort((a, b) => a - b);
    let firstDivMs: number | null = null;
    let beforeAtFirst: TimelineAvailabilityState | null = null;
    let afterAtFirst: TimelineAvailabilityState | null = null;
    for (const tVal of probeTimes) {
      if (tVal < 0 || tVal > commonEndMs) continue;
      const stA = availabilityAt(availA, tVal, beforeRecToForAvail, gapsA);
      const stB = availabilityAt(availB, tVal, afterRecToForAvail, gapsB);
      if (stA !== stB) {
        firstDivMs = tVal;
        beforeAtFirst = stA;
        afterAtFirst = stB;
        break;
      }
    }
    if (firstDivMs !== null) {
      availDiverged.push({
        variable: varName,
        firstDivergenceMs: firstDivMs,
        beforeAtFirst,
        afterAtFirst,
        finalBefore: availabilityAt(availA, commonEndMs, beforeRecToForAvail, gapsA),
        finalAfter: availabilityAt(availB, commonEndMs, afterRecToForAvail, gapsB),
        transitionsBefore,
        transitionsAfter,
      });
    }
  }
  availDiverged.sort(
    (a, b) => a.firstDivergenceMs - b.firstDivergenceMs || compareTextAsc(a.variable, b.variable),
  );

  // Events multiset diff in [0, commonEndMs]
  const evCountsA = new Map<string, { entry: TimelineEventDiffEntry; count: number }>();
  const evCountsB = new Map<string, { entry: TimelineEventDiffEntry; count: number }>();
  for (const ev of eventsA) {
    if (ev.atMs < 0 || ev.atMs > commonEndMs) continue;
    if (partFilter !== null && !partFilter.has(ev.participant)) continue;
    const key = JSON.stringify([
      ev.atMs,
      ev.participant,
      ev.generation ?? null,
      ev.generationReset ?? 0,
      ev.level,
      ev.text,
    ]);
    const rec = evCountsA.get(key);
    if (rec) rec.count++;
    else evCountsA.set(key, { entry: ev, count: 1 });
  }
  for (const ev of eventsB) {
    if (ev.atMs < 0 || ev.atMs > commonEndMs) continue;
    if (partFilter !== null && !partFilter.has(ev.participant)) continue;
    const key = JSON.stringify([
      ev.atMs,
      ev.participant,
      ev.generation ?? null,
      ev.generationReset ?? 0,
      ev.level,
      ev.text,
    ]);
    const rec = evCountsB.get(key);
    if (rec) rec.count++;
    else evCountsB.set(key, { entry: ev, count: 1 });
  }
  const evOnlyBefore: TimelineEventDiffEntry[] = [];
  const evOnlyAfter: TimelineEventDiffEntry[] = [];
  for (const [key, recA] of evCountsA.entries()) {
    const diff = recA.count - (evCountsB.get(key)?.count ?? 0);
    for (let i = 0; i < diff; i++) evOnlyBefore.push({ ...recA.entry });
  }
  for (const [key, recB] of evCountsB.entries()) {
    const diff = recB.count - (evCountsA.get(key)?.count ?? 0);
    for (let i = 0; i < diff; i++) evOnlyAfter.push({ ...recB.entry });
  }
  const sortEvents = (a: TimelineEventDiffEntry, b: TimelineEventDiffEntry) =>
    a.atMs - b.atMs ||
    compareTextAsc(a.participant, b.participant) ||
    (a.generation ?? 0) - (b.generation ?? 0) ||
    (a.generationReset ?? 0) - (b.generationReset ?? 0) ||
    compareTextAsc(a.level, b.level) ||
    compareTextAsc(a.text, b.text);
  evOnlyBefore.sort(sortEvents);
  evOnlyAfter.sort(sortEvents);
  const evDiffTotal = evOnlyBefore.length + evOnlyAfter.length;

  // Inline CAN frame multiset diff in [0, commonEndMs]
  const canCountsA = new Map<string, { entry: TimelineCanDiffEntry; count: number }>();
  const canCountsB = new Map<string, { entry: TimelineCanDiffEntry; count: number }>();
  for (const fr of canA) {
    if (fr.atMs < 0 || fr.atMs > commonEndMs) continue;
    const key = JSON.stringify([
      fr.atMs,
      fr.network,
      fr.id,
      fr.extended,
      fr.dlc,
      fr.data,
      fr.rtr,
      fr.fd,
    ]);
    const rec = canCountsA.get(key);
    if (rec) rec.count++;
    else canCountsA.set(key, { entry: fr, count: 1 });
  }
  for (const fr of canB) {
    if (fr.atMs < 0 || fr.atMs > commonEndMs) continue;
    const key = JSON.stringify([
      fr.atMs,
      fr.network,
      fr.id,
      fr.extended,
      fr.dlc,
      fr.data,
      fr.rtr,
      fr.fd,
    ]);
    const rec = canCountsB.get(key);
    if (rec) rec.count++;
    else canCountsB.set(key, { entry: fr, count: 1 });
  }
  const canOnlyBefore: TimelineCanDiffEntry[] = [];
  const canOnlyAfter: TimelineCanDiffEntry[] = [];
  for (const [key, recA] of canCountsA.entries()) {
    const diff = recA.count - (canCountsB.get(key)?.count ?? 0);
    for (let i = 0; i < diff; i++) canOnlyBefore.push({ ...recA.entry });
  }
  for (const [key, recB] of canCountsB.entries()) {
    const diff = recB.count - (canCountsA.get(key)?.count ?? 0);
    for (let i = 0; i < diff; i++) canOnlyAfter.push({ ...recB.entry });
  }
  const sortCan = (a: TimelineCanDiffEntry, b: TimelineCanDiffEntry) =>
    a.atMs - b.atMs ||
    compareTextAsc(a.network, b.network) ||
    a.id - b.id ||
    compareTextAsc(a.data, b.data);
  canOnlyBefore.sort(sortCan);
  canOnlyAfter.sort(sortCan);
  const canDiffTotal = canOnlyBefore.length + canOnlyAfter.length;
  const canEvictedBefore = inlineCanEvictedInRange(docA, commonEndMs);
  const canEvictedAfter = inlineCanEvictedInRange(docB, commonEndMs);

  // Faults multiset diff
  const faultsA = readFaults(docA.faults).filter(
    (f) => partFilter === null || partFilter.has(f.participant),
  );
  const faultsB = readFaults(docB.faults).filter(
    (f) => partFilter === null || partFilter.has(f.participant),
  );
  const { onlyBefore: faultsOnlyBefore, onlyAfter: faultsOnlyAfter } = diffFaultLists(
    faultsA,
    faultsB,
  );
  const faultsDiffTotal = faultsOnlyBefore.length + faultsOnlyAfter.length;

  seriesGapDiffs.sort(
    (a, b) => compareTextAsc(a.variable, b.variable) || compareTextAsc(a.source, b.source),
  );
  const peerGenerationDiffs = diffPeerGenerations(docA, docB, partFilter, atol, rtol);

  const beforeRecordedToMs = isNum(docA.recorded_to_ms) ? docA.recorded_to_ms : null;
  const afterRecordedToMs = isNum(docB.recorded_to_ms) ? docB.recorded_to_ms : null;
  const endClose = valuesClose(endA, endB, atol, rtol).isClose;
  const endEqual = endClose && (beforeRecordedToMs === null) === (afterRecordedToMs === null);

  const identical =
    endEqual &&
    beforeStatus === afterStatus &&
    scenarioFailureDiff === null &&
    stepDiffs.length === 0 &&
    addedVariables.length === 0 &&
    removedVariables.length === 0 &&
    diverged.length === 0 &&
    seriesGapDiffs.length === 0 &&
    peerGenerationDiffs.length === 0 &&
    availDiverged.length === 0 &&
    evDiffTotal === 0 &&
    canDiffTotal === 0 &&
    !canEvictedBefore &&
    !canEvictedAfter &&
    faultsDiffTotal === 0;

  return {
    identical,
    beforeRecordedToMs,
    afterRecordedToMs,
    commonEndMs,
    endTimeDiffMs,
    beforeStatus,
    afterStatus,
    scenarioFailureDiff,
    stepDiffs,
    addedVariables,
    removedVariables,
    variables: {
      items: diverged.slice(0, maxVariables),
      total: diverged.length,
      limit: maxVariables,
      truncated: diverged.length > maxVariables,
    },
    availability: {
      items: availDiverged.slice(0, maxVariables),
      total: availDiverged.length,
      limit: maxVariables,
      truncated: availDiverged.length > maxVariables,
    },
    events: {
      onlyBefore: evOnlyBefore.slice(0, maxEvents),
      onlyAfter: evOnlyAfter.slice(0, maxEvents),
      totalBefore: evOnlyBefore.length,
      totalAfter: evOnlyAfter.length,
      total: evDiffTotal,
      limit: maxEvents,
      truncated: evOnlyBefore.length > maxEvents || evOnlyAfter.length > maxEvents,
    },
    can: {
      sourceBefore: 'inline_preview',
      sourceAfter: 'inline_preview',
      scanLimited: false,
      requestedEvictedBefore: canEvictedBefore,
      requestedEvictedAfter: canEvictedAfter,
      onlyBefore: canOnlyBefore.slice(0, maxCan),
      onlyAfter: canOnlyAfter.slice(0, maxCan),
      totalBefore: canOnlyBefore.length,
      totalAfter: canOnlyAfter.length,
      total: canDiffTotal,
      limit: maxCan,
      truncated: canOnlyBefore.length > maxCan || canOnlyAfter.length > maxCan,
    },
    faults: {
      onlyBefore: faultsOnlyBefore.slice(0, maxFaults),
      onlyAfter: faultsOnlyAfter.slice(0, maxFaults),
      totalBefore: faultsOnlyBefore.length,
      totalAfter: faultsOnlyAfter.length,
      total: faultsDiffTotal,
      limit: maxFaults,
      truncated: faultsOnlyBefore.length > maxFaults || faultsOnlyAfter.length > maxFaults,
    },
    seriesGapDiffs,
    peerGenerationDiffs,
  };
}

/** Options for `earliestDivergenceMs()`. */
export interface EarliestDivergenceOptions {
  /** Absolute numeric tolerance for comparing timestamp pairs (default `1e-9`). */
  atol?: number;
  /** Relative numeric tolerance for comparing timestamp pairs (default `0`). */
  rtol?: number;
}

function comparedEntryEqual(
  a: RawFailedCompared | undefined,
  b: RawFailedCompared | undefined,
  atol: number,
  rtol: number,
): boolean {
  if (!a || !b) return false;
  const varA = typeof a.variable === 'string' ? a.variable : null;
  const varB = typeof b.variable === 'string' ? b.variable : null;
  if (varA !== varB) return false;
  if (!valuesClose(a.value, b.value, atol, rtol).isClose) return false;
  return valuesClose(a.sample_ms, b.sample_ms, atol, rtol).isClose;
}

/**
 * Returns the earliest finite non-negative virtual timestamp (`ms`) across all diverged categories
 * in a `TimelineDiffResult`, or `null` when `diff.identical` is `true` or no timestamped divergence
 * candidate exists (e.g., end-time-only, added/removed variables only, or CAN ring eviction only).
 *
 * Each category list produced by `diffTimelines()` is sorted ascending by timestamp before
 * truncation; if a caller intentionally excludes a category with `max* = 0`, only retained diff
 * entries are considered.
 */
export function earliestDivergenceMs(
  diff: TimelineDiffResult,
  options?: EarliestDivergenceOptions,
): number | null {
  const atol = validateNonNegFinite(options?.atol ?? 1e-9, 'atol');
  const rtol = validateNonNegFinite(options?.rtol ?? 0, 'rtol');
  if (!diff || diff.identical) return null;

  let best: number | null = null;
  const consider = (t: number | null | undefined): void => {
    if (isNum(t) && t >= 0) {
      const normalized = t === 0 ? 0 : t;
      if (best === null || normalized < best) best = normalized;
    }
  };

  for (const item of diff.variables.items) {
    consider(item.firstDivergenceMs);
  }
  for (const item of diff.availability?.items ?? []) {
    consider(item.firstDivergenceMs);
  }
  for (const item of diff.seriesGapDiffs ?? []) {
    const matchedAfter = new Set<number>();
    for (const bg of item.beforeGaps) {
      const idx = item.afterGaps.findIndex(
        (ag, j) =>
          !matchedAfter.has(j) &&
          valuesClose(bg.after_ms, ag.after_ms, atol, rtol).isClose &&
          valuesClose(bg.before_ms, ag.before_ms, atol, rtol).isClose &&
          bg.kind === ag.kind &&
          bg.from_generation === ag.from_generation &&
          bg.to_generation === ag.to_generation,
      );
      if (idx >= 0) {
        matchedAfter.add(idx);
      } else {
        consider(bg.after_ms);
        consider(bg.before_ms);
      }
    }
    item.afterGaps.forEach((ag, j) => {
      if (!matchedAfter.has(j)) {
        consider(ag.after_ms);
        consider(ag.before_ms);
      }
    });
  }
  for (const pg of diff.peerGenerationDiffs ?? []) {
    if (pg.change === 'added') {
      consider(pg.after?.first_step_ms);
    } else if (pg.change === 'removed') {
      consider(pg.before?.first_step_ms);
    } else if (
      !valuesClose(pg.before?.first_step_ms, pg.after?.first_step_ms, atol, rtol).isClose
    ) {
      consider(pg.before?.first_step_ms);
      consider(pg.after?.first_step_ms);
    }
  }

  for (const sd of diff.stepDiffs) {
    const stepCandidates: number[] = [];
    const pushStep = (t: number | null | undefined): void => {
      if (isNum(t) && t >= 0) stepCandidates.push(t === 0 ? 0 : t);
    };

    if (
      sd.change !== 'changed' ||
      sd.beforeStatus !== sd.afterStatus ||
      sd.beforeCode !== sd.afterCode ||
      sd.beforeKind !== sd.kind ||
      sd.beforeText !== sd.afterText ||
      sd.beforeFailureWrite !== sd.afterFailureWrite ||
      !valuesClose(sd.beforeAtMs, sd.afterAtMs, atol, rtol).isClose
    ) {
      pushStep(sd.beforeAtMs);
      pushStep(sd.afterAtMs);
    }

    for (const cd of sd.conditionDiffs) {
      pushStep(cd.beforeSampleMs);
      pushStep(cd.afterSampleMs);
      pushStep(cd.beforeAvailabilityMs);
      pushStep(cd.afterAvailabilityMs);
      const bc = Array.isArray(cd.beforeCompared) ? cd.beforeCompared : [];
      const ac = Array.isArray(cd.afterCompared) ? cd.afterCompared : [];
      if (cd.change !== 'changed') {
        for (const item of bc) pushStep(item.sample_ms);
        for (const item of ac) pushStep(item.sample_ms);
      } else if (bc.length > 0 || ac.length > 0) {
        const len = Math.max(bc.length, ac.length);
        for (let i = 0; i < len; i++) {
          if (!comparedEntryEqual(bc[i], ac[i], atol, rtol)) {
            pushStep(bc[i]?.sample_ms);
            pushStep(ac[i]?.sample_ms);
          }
        }
      }
    }

    for (const wd of sd.writeDiffs) {
      pushStep(wd.beforeAtMs);
      pushStep(wd.afterAtMs);
    }

    const ce = sd.canEvidenceDiff;
    if (ce !== null) {
      if (ce.change !== 'changed') {
        pushStep(ce.beforeStartedAtMs);
        pushStep(ce.afterStartedAtMs);
        pushStep(ce.beforeAtMs);
        pushStep(ce.afterAtMs);
        pushStep(ce.beforeObservableAtMs);
        pushStep(ce.afterObservableAtMs);
        pushStep(ce.beforeAckAtMs);
        pushStep(ce.afterAckAtMs);
      } else {
        const timePairs: readonly [number | null, number | null][] = [
          [ce.beforeStartedAtMs, ce.afterStartedAtMs],
          [ce.beforeAtMs, ce.afterAtMs],
          [ce.beforeObservableAtMs, ce.afterObservableAtMs],
          [ce.beforeAckAtMs, ce.afterAckAtMs],
        ];
        const divergedCeTimes: number[] = [];
        for (const [bt, at] of timePairs) {
          if (!valuesClose(bt, at, atol, rtol).isClose) {
            if (isNum(bt) && bt >= 0) divergedCeTimes.push(bt === 0 ? 0 : bt);
            if (isNum(at) && at >= 0) divergedCeTimes.push(at === 0 ? 0 : at);
          }
        }
        if (divergedCeTimes.length > 0) {
          for (const t of divergedCeTimes) stepCandidates.push(t);
        } else {
          pushStep(ce.beforeObservableAtMs);
          pushStep(ce.afterObservableAtMs);
          pushStep(ce.beforeAtMs);
          pushStep(ce.afterAtMs);
        }
      }
    }

    if (stepCandidates.length === 0) {
      pushStep(sd.beforeAtMs);
      pushStep(sd.afterAtMs);
    }
    for (const t of stepCandidates) consider(t);
  }

  const sfd = diff.scenarioFailureDiff;
  if (sfd !== null) {
    if (
      !valuesClose(sfd.beforeFailedAtMs, sfd.afterFailedAtMs, atol, rtol).isClose ||
      sfd.beforeCode !== sfd.afterCode
    ) {
      consider(sfd.beforeFailedAtMs);
      consider(sfd.afterFailedAtMs);
    }
  }

  for (const fault of diff.faults.onlyBefore) {
    consider(fault.effectiveStartMs ?? fault.requestedStartMs);
  }
  for (const fault of diff.faults.onlyAfter) {
    consider(fault.effectiveStartMs ?? fault.requestedStartMs);
  }

  for (const ev of diff.events.onlyBefore) {
    consider(ev.atMs);
  }
  for (const ev of diff.events.onlyAfter) {
    consider(ev.atMs);
  }

  for (const fr of diff.can.onlyBefore) {
    consider(fr.atMs);
  }
  for (const fr of diff.can.onlyAfter) {
    consider(fr.atMs);
  }

  return best;
}
