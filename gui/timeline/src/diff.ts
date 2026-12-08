import { formatCanIdHex } from './events-can.ts';
import { participantOf, readFaults, readTimeline } from './reader.ts';
import { isNum, isObject } from './types.ts';
import type {
  RawCanFrame,
  RawDropped,
  RawEcuEvent,
  RawSeries,
  RawStep,
  RawTimeline,
  ScalarValue,
  VehicleSilTimelineFault,
} from './types.ts';

/** Built-in per-participant wall-clock metrics excluded during determinism comparisons. */
export const WALL_CLOCK_VARIABLES = ['peer.speed', 'peer.app_time_max_us'] as const;
const WALL_CLOCK_SET: ReadonlySet<string> = new Set(WALL_CLOCK_VARIABLES);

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
  const participant = fullName.slice(0, dot);
  if (/[\s\0]/.test(participant)) return false;
  const varName = fullName.slice(dot + 1);
  return WALL_CLOCK_SET.has(varName);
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

export interface TimelineStepDiff {
  readonly index: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly kind: string | null;
  readonly text: string | null;
  readonly beforeStatus: string | null;
  readonly afterStatus: string | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeCode: string | null;
  readonly afterCode: string | null;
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
}

export interface TimelineEventDiffEntry {
  readonly atMs: number;
  readonly participant: string;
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
  readonly stepDiffs: TimelineStepDiff[];
  readonly addedVariables: string[];
  readonly removedVariables: string[];
  readonly variables: {
    readonly items: TimelineVariableDiff[];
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
  for (const g of series.droppedGaps) {
    if (g.fromMs <= atMs && (g.beforeMs === null || g.beforeMs > prevMs)) {
      return -1;
    }
  }
  return idx;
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
    });
  }
  return out;
}

function parseEvents(doc: RawTimeline): TimelineEventDiffEntry[] {
  if (!Array.isArray(doc.events)) return [];
  const out: TimelineEventDiffEntry[] = [];
  for (const ev of doc.events as RawEcuEvent[]) {
    if (!isObject(ev) || !isNum(ev.at_ms) || ev.at_ms < 0) continue;
    out.push({
      atMs: ev.at_ms === 0 ? 0 : ev.at_ms,
      participant: typeof ev.participant === 'string' ? ev.participant : '',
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
    if (s.appliedLen > 0) {
      const lastPt = s.times[s.appliedLen - 1];
      if (lastPt > end) end = lastPt;
    }
    if (s.lastMs !== null && s.lastMs > end) end = s.lastMs;
  }
  for (const st of (doc.steps || []) as RawStep[]) {
    if (isNum(st.start_ms) && st.start_ms > end) end = st.start_ms;
    if (isNum(st.at_ms) && st.at_ms > end) end = st.at_ms;
    if (isNum(st.end_ms) && st.end_ms > end) end = st.end_ms;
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

/**
 * Compares two vehicle-sil timelines (JSON string or parsed object, format 2 or 3)
 * with the same semantics as Python `vehicle_sil_control.timeline.diff_timelines()`.
 *
 * - Normalizes v2 and v3 inputs non-destructively via `readTimeline()`.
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

  // Step differences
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
      stepDiffs.push({
        index: idx,
        change: 'added',
        kind: typeof sb.kind === 'string' ? sb.kind : null,
        text: typeof sb.text === 'string' ? sb.text : null,
        beforeStatus: null,
        afterStatus: typeof sb.status === 'string' ? sb.status : null,
        beforeAtMs: null,
        afterAtMs: isNum(sb.at_ms) ? sb.at_ms : null,
        beforeCode: null,
        afterCode: typeof sb.code === 'string' ? sb.code : null,
      });
    } else if (sa && !sb) {
      stepDiffs.push({
        index: idx,
        change: 'removed',
        kind: typeof sa.kind === 'string' ? sa.kind : null,
        text: typeof sa.text === 'string' ? sa.text : null,
        beforeStatus: typeof sa.status === 'string' ? sa.status : null,
        afterStatus: null,
        beforeAtMs: isNum(sa.at_ms) ? sa.at_ms : null,
        afterAtMs: null,
        beforeCode: typeof sa.code === 'string' ? sa.code : null,
        afterCode: null,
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
      if (statusA !== statusB || codeA !== codeB || !atSame || kindA !== kindB) {
        stepDiffs.push({
          index: idx,
          change: 'changed',
          kind: kindB,
          text: typeof sb.text === 'string' ? sb.text : null,
          beforeStatus: statusA,
          afterStatus: statusB,
          beforeAtMs: atA,
          afterAtMs: atB,
          beforeCode: codeA,
          afterCode: codeB,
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
        if (s.source === 'sampled' && s.lastMs !== null) {
          if (s.lastMs >= 0 && s.lastMs <= commonEndMs) tsSet.add(s.lastMs);
          if (s.lastMs < commonEndMs) hasEarlyHorizon = true;
        }
      };
      collectSeries(sa, hiA);
      collectSeries(sb, hiB);
      if (hasEarlyHorizon) tsSet.add(commonEndMs);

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

  // Events multiset diff in [0, commonEndMs]
  const evCountsA = new Map<string, { entry: TimelineEventDiffEntry; count: number }>();
  const evCountsB = new Map<string, { entry: TimelineEventDiffEntry; count: number }>();
  for (const ev of eventsA) {
    if (ev.atMs < 0 || ev.atMs > commonEndMs) continue;
    if (partFilter !== null && !partFilter.has(ev.participant)) continue;
    const key = JSON.stringify([ev.atMs, ev.participant, ev.level, ev.text]);
    const rec = evCountsA.get(key);
    if (rec) rec.count++;
    else evCountsA.set(key, { entry: ev, count: 1 });
  }
  for (const ev of eventsB) {
    if (ev.atMs < 0 || ev.atMs > commonEndMs) continue;
    if (partFilter !== null && !partFilter.has(ev.participant)) continue;
    const key = JSON.stringify([ev.atMs, ev.participant, ev.level, ev.text]);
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

  const beforeRecordedToMs = isNum(docA.recorded_to_ms) ? docA.recorded_to_ms : null;
  const afterRecordedToMs = isNum(docB.recorded_to_ms) ? docB.recorded_to_ms : null;
  const endClose = valuesClose(endA, endB, atol, rtol).isClose;
  const endEqual = endClose && (beforeRecordedToMs === null) === (afterRecordedToMs === null);

  const identical =
    endEqual &&
    beforeStatus === afterStatus &&
    stepDiffs.length === 0 &&
    addedVariables.length === 0 &&
    removedVariables.length === 0 &&
    diverged.length === 0 &&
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
    stepDiffs,
    addedVariables,
    removedVariables,
    variables: {
      items: diverged.slice(0, maxVariables),
      total: diverged.length,
      limit: maxVariables,
      truncated: diverged.length > maxVariables,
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
  };
}
