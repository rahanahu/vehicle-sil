import { fmtMs } from './format.ts';
import { t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import { FORMAT, KNOWN, SUPPORTED_FORMATS, isNum, isObject, knows } from './types.ts';
import type {
  RawFailed,
  RawFailedCondition,
  RawFailedWrite,
  RawLimits,
  RawSeries,
  RawStep,
  RawTimeline,
  ScalarValue,
  SeriesGap,
  SeriesModel,
  TimelineNetworkKind,
  VehicleSilTimelineFault,
} from './types.ts';

export type ReadTimelineResult =
  { timeline: RawTimeline; error?: undefined } | { error: string; timeline?: undefined };

const SUPPORTED_FORMAT_LABEL = SUPPORTED_FORMATS.join(' / ');
const VALID_NETWORK_KINDS = new Set<string>(['can', 'lin', 'ethernet']);

function normalizeFailureObject(rawFail: RawFailed, rawWatch: RawStep['watch']): RawFailed {
  const watchConds =
    isObject(rawWatch) && Array.isArray(rawWatch.conditions) ? rawWatch.conditions : [];
  const conditions: RawFailedCondition[] = Array.isArray(rawFail.conditions)
    ? rawFail.conditions.map((fc) => {
        if (!isObject(fc)) return fc;
        const condIdx = fc.condition;
        const wc =
          typeof condIdx === 'number' && Number.isInteger(condIdx) && isObject(watchConds[condIdx])
            ? watchConds[condIdx]
            : null;
        const out: RawFailedCondition = { ...fc };
        if (!('actual' in out)) {
          out.actual = 'value' in fc ? fc.value : null;
        }
        delete out.value;
        if (typeof out.variable !== 'string' && wc && typeof wc.variable === 'string') {
          out.variable = wc.variable;
        }
        if (!Array.isArray(out.expected) && wc && Array.isArray(wc.compare)) {
          out.expected = wc.compare.map((cmp) => (isObject(cmp) ? { ...cmp } : cmp));
        }
        return out;
      })
    : [];
  const writes: RawFailedWrite[] = Array.isArray(rawFail.writes)
    ? rawFail.writes.map((w) => (isObject(w) ? { ...w, reason: w.reason ?? null } : w))
    : [];
  return { ...rawFail, conditions, writes };
}

function normalizeTimelineSteps(raw: Record<string, unknown>, fmt: number): RawTimeline {
  const rawSteps = raw['steps'] as Record<string, unknown>[];
  let anyChanged = fmt !== FORMAT;
  const normalizedSteps = rawSteps.map((st) => {
    const step = st as unknown as RawStep;
    const hasFailureKey = 'failure' in step;
    const rawFail = hasFailureKey
      ? isObject(step.failure)
        ? step.failure
        : null
      : fmt === 2 && isObject(step.failed)
        ? step.failed
        : null;
    if (fmt === 2 || isObject(step.failure) || 'failed' in step) {
      anyChanged = true;
      const copy: RawStep = { ...step };
      delete copy.failed;
      copy.failure = rawFail ? normalizeFailureObject(rawFail, copy.watch) : null;
      return copy;
    }
    return step;
  });
  if (!anyChanged) return raw as unknown as RawTimeline;
  return {
    ...(raw as unknown as RawTimeline),
    vehicle_sil_timeline: FORMAT,
    steps: normalizedSteps,
  };
}

/**
 * Reads the text (or the parsed JSON) of a timeline file (format 2 or 3).
 * Returns { timeline } (normalized to canonical format 3 without mutating input) or { error }.
 */
export function readTimeline(
  input: unknown,
  name?: string | null,
  tr: Translator = t,
): ReadTimelineResult {
  const label = name ? tr('file.named', { name }) : tr('file.this');
  const how = tr('file.howToWrite');
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { error: tr('read.notJson', { label, error: msg, how }) };
    }
  }
  if (!isObject(data) || !('vehicle_sil_timeline' in data)) {
    return { error: tr('read.notTimeline', { label, how }) };
  }
  const rawFormat = data['vehicle_sil_timeline'];
  if (
    typeof rawFormat !== 'number' ||
    !Number.isInteger(rawFormat) ||
    !SUPPORTED_FORMATS.includes(rawFormat as (typeof SUPPORTED_FORMATS)[number])
  ) {
    const by =
      typeof data['vehicle_sil'] === 'string'
        ? tr('read.writtenBy', { version: data['vehicle_sil'] })
        : '';
    const format = rawFormat === undefined ? 'undefined' : JSON.stringify(rawFormat);
    return { error: tr('read.otherFormat', { label, format, by, known: SUPPORTED_FORMAT_LABEL }) };
  }
  if (data['scenario'] !== null && !isObject(data['scenario'])) {
    return { error: tr('read.noScenario', { label, how }) };
  }
  if (!Object.prototype.hasOwnProperty.call(data, 'recorded_to_ms')) {
    return { error: tr('read.badRecordedTo', { label, how }) };
  }
  const recTo = data['recorded_to_ms'];
  if (recTo !== null && (!isNum(recTo) || recTo < 0)) {
    return { error: tr('read.badRecordedTo', { label, how }) };
  }
  for (const key of ['variables', 'steps', 'series'] as const) {
    const arr = data[key];
    if (!Array.isArray(arr)) {
      return { error: tr('read.noArray', { label, key, how }) };
    }
    const bad = arr.findIndex((item) => !isObject(item));
    if (bad >= 0) {
      return { error: tr('read.notObject', { label, key, index: bad, how }) };
    }
  }
  const variables = data['variables'] as Record<string, unknown>[];
  if (variables.some((v) => typeof v['name'] !== 'string')) {
    return { error: tr('read.noName', { label, how }) };
  }
  return { timeline: normalizeTimelineSteps(data, rawFormat) };
}

/** Whether a value fits its variable's type. null fits all (a real that is no number); a type not known takes all. */
export function fitsType(value: unknown, type: string): boolean {
  if (value === null || !knows(KNOWN.type, type)) return true;
  if (type === 'bool') return typeof value === 'boolean';
  if (type === 'real') return isNum(value);
  return Number.isInteger(value);
}

export type ReadSeriesResult =
  | { series: SeriesModel; notes: string[]; note?: undefined }
  | { note: string; series?: undefined; notes?: undefined };

/**
 * Reads one series of a variable of type `type` into columns. Returns { series, notes } or { note } when the
 * page cannot draw it. A value that is not of the type becomes undefined (not drawn) and is named in the notes.
 */
export function readSeries(s: RawSeries, type: string, tr: Translator = t): ReadSeriesResult {
  const what = tr('series.what', { source: s.source });
  if (!Object.prototype.hasOwnProperty.call(KNOWN.encoding, s.source)) {
    return { note: tr('series.unknownSource', { what, source: s.source }) };
  }
  if (s.encoding !== KNOWN.encoding[s.source]) {
    return { note: tr('series.unknownEncoding', { what, encoding: s.encoding }) };
  }
  if (!Array.isArray(s.points)) return { note: tr('series.noPoints', { what }) };
  let ti = 0;
  let vi = 1;
  let bi = -1;
  if (Array.isArray(s.columns)) {
    ti = s.columns.indexOf('at_ms');
    vi = s.columns.indexOf('value');
    bi = s.columns.indexOf('base');
    if (ti < 0 || vi < 0) {
      return { note: tr('series.noColumns', { what }) };
    }
  }
  const times: number[] = [];
  const v: ScalarValue[] = [];
  const base: ScalarValue[] | null = bi >= 0 ? [] : null;
  const wrong: [number, unknown][] = [];
  let rounded = 0;
  for (const p of s.points) {
    if (!Array.isArray(p) || !isNum(p[ti])) {
      return { note: tr('series.badPoint', { what }) };
    }
    times.push(p[ti]);
    const value = p[vi] === undefined ? null : p[vi];
    if (!fitsType(value, type)) {
      wrong.push([p[ti], value]);
      v.push(undefined);
    } else {
      if (type === 'integer' && value !== null && !Number.isSafeInteger(value)) rounded++;
      v.push(value as ScalarValue);
    }
    if (base) base.push(p[bi] === undefined ? null : (p[bi] as ScalarValue));
  }
  const notes: string[] = [];
  if (wrong.length) {
    const [at, value] = wrong[0];
    notes.push(
      tr('series.wrongType', {
        count: wrong.length,
        what,
        words: tr(`type.${type}`),
        type,
        value: JSON.stringify(value),
        at: fmtMs(at),
      }),
    );
  }
  if (rounded) {
    notes.push(tr('series.rounded', { count: rounded, what, max: Number.MAX_SAFE_INTEGER }));
  }
  return {
    notes,
    series: {
      source: s.source,
      t: times,
      v,
      base,
      applied: null,
      notAppliedFrom: Number.isInteger(s.not_applied_from) ? (s.not_applied_from as number) : null,
      dithered: bi >= 0,
      beforeApplied: false,
      firstMs: isNum(s.first_ms) ? s.first_ms : null,
      lastMs: isNum(s.last_ms) ? s.last_ms : null,
      samples: Number.isInteger(s.samples) ? (s.samples as number) : null,
    },
  };
}

export function participantOf(name: string): string {
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The intervals in which a series lost points at the limits: { from, before, dropped } or null. */
export function gapOf(
  limits: RawLimits | undefined,
  variable: string,
  source: string,
): SeriesGap | null {
  if (!isObject(limits) || !Array.isArray(limits.dropped)) return null;
  const d = limits.dropped.find(
    (x) => isObject(x) && x.variable === variable && x.source === source,
  );
  if (!d || !isNum(d.dropped_from_ms) || !isNum(d.dropped_before_ms)) return null;
  return { from: d.dropped_from_ms, before: d.dropped_before_ms, dropped: d.dropped };
}

/**
 * Parses optional `timeline.faults[]` entries into normalized fault models.
 * Returns `[]` when `raw` is absent or not an array (backward-compatible with format-2 files without `faults`).
 */
export function readFaults(raw: unknown): VehicleSilTimelineFault[] {
  if (!Array.isArray(raw)) return [];
  const faults: VehicleSilTimelineFault[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isObject(item)) continue;
    const requestedStartMs =
      isNum(item['requested_start_ms']) && item['requested_start_ms'] >= 0
        ? item['requested_start_ms']
        : null;
    if (requestedStartMs === null) continue;
    const rawIndex = item['index'];
    const index =
      Number.isInteger(rawIndex) && (rawIndex as number) >= 0
        ? (rawIndex as number)
        : faults.length;
    const requestedEndMs =
      isNum(item['requested_end_ms']) && item['requested_end_ms'] >= 0
        ? item['requested_end_ms']
        : null;
    const effectiveStartMs =
      isNum(item['effective_start_ms']) && item['effective_start_ms'] >= 0
        ? item['effective_start_ms']
        : null;
    const effectiveEndMs =
      isNum(item['effective_end_ms']) && item['effective_end_ms'] >= 0
        ? item['effective_end_ms']
        : null;
    const applied =
      effectiveStartMs !== null && effectiveEndMs !== null && effectiveEndMs >= effectiveStartMs;
    const rawDrop = isObject(item['drop_counts']) ? item['drop_counts'] : null;
    const txCanceled =
      rawDrop && isNum(rawDrop['tx_canceled']) && rawDrop['tx_canceled'] >= 0
        ? Math.trunc(rawDrop['tx_canceled'])
        : 0;
    const rxSuppressed =
      rawDrop && isNum(rawDrop['rx_suppressed']) && rawDrop['rx_suppressed'] >= 0
        ? Math.trunc(rawDrop['rx_suppressed'])
        : 0;
    const matchedControllers =
      isNum(item['matched_controllers']) && item['matched_controllers'] >= 0
        ? Math.trunc(item['matched_controllers'])
        : 0;
    const rawController = item['controller'];
    const controller =
      typeof rawController === 'string' && rawController.trim().length > 0
        ? rawController.trim()
        : null;
    const placement = typeof item['placement'] === 'string' ? item['placement'] : '';
    const rawNetworkKind = item['network_kind'];
    let networkKind: TimelineNetworkKind | null = null;
    if (typeof rawNetworkKind === 'string' && VALID_NETWORK_KINDS.has(rawNetworkKind)) {
      networkKind = rawNetworkKind as TimelineNetworkKind;
    } else if (placement === 'can_bus_simulator') {
      networkKind = 'can';
    }
    faults.push({
      index,
      placement,
      network: typeof item['network'] === 'string' ? item['network'] : '',
      networkKind,
      participant: typeof item['participant'] === 'string' ? item['participant'] : '',
      controller,
      direction: typeof item['direction'] === 'string' ? item['direction'] : '',
      requestedStartMs,
      requestedEndMs,
      effectiveStartMs,
      effectiveEndMs,
      endReason: typeof item['end_reason'] === 'string' ? item['end_reason'] : '',
      dropCounts: { txCanceled, rxSuppressed },
      matchedControllers,
      applied,
    });
  }
  return faults;
}
