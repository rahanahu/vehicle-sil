import { compareText, conditionText, fmtNum } from './format.ts';
import { t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import { clampEndToSeriesGaps, isBlockedBySeriesGaps } from './layout.ts';
import { availabilitySinceAt } from './reader.ts';
import { KNOWN, compareTarget, isNum, isObject, knows, stepFailureOf } from './types.ts';
import type {
  BandSlice,
  DiscreteBandSlice,
  NumericBandSlice,
  RawComparison,
  RawStep,
  RawVariable,
  ResolvedComparison,
  ScalarValue,
  TimelineAvailabilityState,
  TimelineTransition,
  ValueAtResult,
  VariableModel,
  WatchBand,
} from './types.ts';

export interface RhsSampleSegment {
  from: number;
  to: number;
  value: number | boolean;
  atEnd: boolean;
  closedEnd?: boolean;
}

/**
 * Zero-order-hold segments of a right-hand variable's sampled series within [from, to].
 * Uses rhsVar.sampled exclusively (never written), skips unobserved intervals and gaps.sampled,
 * and in "during" mode uses only samples with sample_ms >= from.
 */
export function rhsSampleSegments(
  rhsVar: VariableModel | null | undefined,
  from: number,
  to: number,
  mode: string,
): RhsSampleSegment[] {
  if (!rhsVar || !rhsVar.sampled || !rhsVar.sampled.t.length) return [];
  const s = rhsVar.sampled;
  const gap =
    rhsVar.gaps && rhsVar.gaps.sampled && rhsVar.gaps.sampled.before > rhsVar.gaps.sampled.from
      ? rhsVar.gaps.sampled
      : null;
  const unobservedGaps = Array.isArray(s.gaps) && s.gaps.length > 0 ? s.gaps : null;
  const n = s.t.length;
  const instant = to === from;
  const segs: RhsSampleSegment[] = [];
  for (let i = 0; i < n; i++) {
    const tStart = s.t[i];
    const tNext = i + 1 < n ? s.t[i + 1] : null;
    const val = s.v[i];
    if (val === null || val === undefined) continue;
    if (mode === 'during' && tStart < from) continue;
    if (gap && tStart >= gap.from && tStart < gap.before) continue;
    let rawEnd = tNext !== null ? tNext : Math.max(to, s.lastMs ?? tStart, tStart);
    if (gap && tStart < gap.from && rawEnd > gap.from) rawEnd = gap.from;
    let gapClamped = false;
    if (unobservedGaps) {
      const clamped = clampEndToSeriesGaps(unobservedGaps, tStart, rawEnd);
      rawEnd = clamped.to;
      gapClamped = clamped.clamped;
    }
    if (instant) {
      if (gap && from >= gap.from && from < gap.before) continue;
      if (isBlockedBySeriesGaps(unobservedGaps, tStart, from)) continue;
      const active =
        tStart <= from && (tNext === null || gapClamped ? from <= rawEnd : from < rawEnd);
      if (active) segs.push({ from, to, value: val, atEnd: true });
    } else {
      const coversTo =
        !(gap && to >= gap.from && to < gap.before) &&
        !isBlockedBySeriesGaps(unobservedGaps, tStart, to) &&
        tStart <= to &&
        (tNext === null || gapClamped ? to <= rawEnd : to < rawEnd);
      const a = Math.max(tStart, from);
      const b = Math.min(rawEnd, to);
      const closedEnd =
        gapClamped &&
        rawEnd === b &&
        !(gap && b >= gap.from && b < gap.before) &&
        !isBlockedBySeriesGaps(unobservedGaps, tStart, b);
      if (b > a) {
        segs.push(
          closedEnd
            ? { from: a, to: b, value: val, atEnd: coversTo, closedEnd: true }
            : { from: a, to: b, value: val, atEnd: coversTo },
        );
      } else if (closedEnd && a === b && a >= from && a <= to) {
        segs.push({ from: a, to: a, value: val, atEnd: coversTo, closedEnd: true });
      } else if (tStart === to && coversTo) {
        segs.push({ from: to, to, value: val, atEnd: true });
      }
    }
  }
  return segs;
}

type NumericIntersection = Omit<NumericBandSlice, 'from' | 'to' | 'atEnd'>;
type DiscreteIntersection = Omit<DiscreteBandSlice, 'from' | 'to' | 'atEnd'>;

/** Intersection of resolved numeric comparisons on a slice, or null when empty. */
export function intersectNumeric(
  resolved: ResolvedComparison[],
  info?: RawVariable | null,
): NumericIntersection | null {
  let lo = -Infinity;
  let loOpen = false;
  let hi = Infinity;
  let hiOpen = false;
  let hasBound = false;
  const excluded: number[] = [];
  for (const r of resolved) {
    if (!isNum(r.value)) return null;
    if (r.op === 'ge') {
      hasBound = true;
      if (r.value > lo) {
        lo = r.value;
        loOpen = false;
      }
    } else if (r.op === 'gt') {
      hasBound = true;
      if (r.value > lo || (r.value === lo && !loOpen)) {
        lo = r.value;
        loOpen = true;
      }
    } else if (r.op === 'le') {
      hasBound = true;
      if (r.value < hi) {
        hi = r.value;
        hiOpen = false;
      }
    } else if (r.op === 'lt') {
      hasBound = true;
      if (r.value < hi || (r.value === hi && !hiOpen)) {
        hi = r.value;
        hiOpen = true;
      }
    } else if (r.op === 'eq') {
      hasBound = true;
      if (r.value > lo) {
        lo = r.value;
        loOpen = false;
      }
      if (r.value < hi) {
        hi = r.value;
        hiOpen = false;
      }
    } else if (r.op === 'near') {
      if (!isNum(r.tolerance) || r.tolerance < 0) return null;
      hasBound = true;
      const nLo = r.value - r.tolerance;
      const nHi = r.value + r.tolerance;
      if (nLo > lo) {
        lo = nLo;
        loOpen = false;
      }
      if (nHi < hi) {
        hi = nHi;
        hiOpen = false;
      }
    } else if (r.op === 'ne') {
      if (!excluded.includes(r.value)) excluded.push(r.value);
    }
  }
  if (lo > hi) return null;
  if (lo === hi && (loOpen || hiOpen || excluded.includes(lo))) return null;
  if (info && info.type === 'integer' && (lo !== -Infinity || hi !== Infinity)) {
    const intLo = lo === -Infinity ? -Infinity : loOpen ? Math.floor(lo) + 1 : Math.ceil(lo);
    const intHi = hi === Infinity ? Infinity : hiOpen ? Math.ceil(hi) - 1 : Math.floor(hi);
    if (intLo > intHi) return null;
    if (intLo === intHi && excluded.includes(intLo)) return null;
    if (
      Number.isSafeInteger(intLo) &&
      Number.isSafeInteger(intHi) &&
      intHi - intLo < excluded.length
    ) {
      let allExcluded = true;
      for (let k = intLo; k <= intHi; k++) {
        if (!excluded.includes(k)) {
          allExcluded = false;
          break;
        }
      }
      if (allExcluded) return null;
    }
  }
  return { discrete: false, lo, loOpen, hi, hiOpen, hasBound, excluded, resolved };
}

/** Intersection of resolved discrete (bool/enum) comparisons on a slice, or null when empty. */
export function intersectDiscrete(
  resolved: ResolvedComparison[],
  info?: RawVariable | null,
): DiscreteIntersection | null {
  let required: number | boolean | undefined;
  const forbidden: (number | boolean)[] = [];
  for (const r of resolved) {
    if (r.value === null || r.value === undefined) return null;
    if (r.op === 'eq') {
      if (required !== undefined && required !== r.value) return null;
      required = r.value;
    } else if (r.op === 'ne') {
      if (!forbidden.includes(r.value)) forbidden.push(r.value);
    }
  }
  if (required !== undefined && forbidden.includes(required)) return null;
  if (required === undefined) {
    if (info && info.type === 'bool' && forbidden.includes(false) && forbidden.includes(true))
      return null;
    if (
      info &&
      info.type === 'enum' &&
      Array.isArray(info.items) &&
      info.items.length > 0 &&
      info.items.every((item) => item && forbidden.includes(item.value))
    )
      return null;
  }
  return {
    discrete: true,
    value: required !== undefined ? required : null,
    excluded: forbidden,
    resolved,
  };
}

export function sameSlice(a: BandSlice, b: BandSlice): boolean {
  if (a.discrete !== b.discrete || a.to !== b.from) return false;
  if (a.discrete && b.discrete) {
    if (a.value !== b.value || a.excluded.length !== b.excluded.length) return false;
    return a.excluded.every((x, i) => x === b.excluded[i]);
  }
  if (a.discrete || b.discrete) return false;
  if (
    a.lo !== b.lo ||
    a.loOpen !== b.loOpen ||
    a.hi !== b.hi ||
    a.hiOpen !== b.hiOpen ||
    a.hasBound !== b.hasBound ||
    a.excluded.length !== b.excluded.length ||
    a.resolved.length !== b.resolved.length
  )
    return false;
  return (
    a.excluded.every((x, i) => x === b.excluded[i]) &&
    a.resolved.every(
      (r, i) =>
        r.op === b.resolved[i].op &&
        r.value === b.resolved[i].value &&
        r.tolerance === b.resolved[i].tolerance,
    )
  );
}

/**
 * Resolves a band's comparisons into non-empty ZOH slices over [from, to], intersecting all comparisons
 * in the condition at every elementary sub-interval.
 */
export function resolveBandSlices(
  compare: readonly RawComparison[],
  from: number,
  to: number,
  mode: string,
  info: RawVariable | null | undefined,
  byName: Map<string, VariableModel> | null | undefined,
): BandSlice[] {
  if (!compare.length) return [];
  const discrete = Boolean(info && (info.type === 'bool' || info.type === 'enum'));
  const sources = compare.map((c) => {
    const target = compareTarget(c);
    if (!target) return { c, segs: null };
    return {
      c,
      segs: rhsSampleSegments(byName ? byName.get(target) : null, from, to, mode),
    };
  });
  if (sources.some((src) => src.segs && src.segs.length === 0)) return [];

  const intervals: [number, number][] = [];
  if (to === from) {
    intervals.push([from, to]);
  } else {
    const pts = new Set<number>([from, to]);
    const pointTs = new Set<number>();
    for (const src of sources) {
      if (!src.segs) continue;
      for (const seg of src.segs) {
        pts.add(seg.from);
        pts.add(seg.to);
        if (seg.from === seg.to) pointTs.add(seg.from);
        else if (seg.closedEnd) pointTs.add(seg.to);
      }
    }
    const ts = [...pts].sort((a, b) => a - b);
    if (ts.length > 0 && pointTs.has(ts[0])) intervals.push([ts[0], ts[0]]);
    for (let i = 0; i + 1 < ts.length; i++) {
      if (ts[i + 1] > ts[i]) {
        intervals.push([ts[i], ts[i + 1]]);
        if (pointTs.has(ts[i + 1])) intervals.push([ts[i + 1], ts[i + 1]]);
      }
    }
  }

  const slices: BandSlice[] = [];
  for (const [a, b] of intervals) {
    const resolved: ResolvedComparison[] = [];
    let missing = false;
    let atEnd = true;
    for (const src of sources) {
      let val: number | boolean | null | undefined;
      if (!src.segs) {
        val = src.c.value;
      } else {
        const seg =
          b > a
            ? src.segs.find((sg) => sg.from <= a && sg.to >= b)
            : (src.segs.find((sg) => sg.from === a && sg.to === a && (sg.closedEnd || sg.atEnd)) ??
              src.segs.find(
                (sg) => sg.from <= a && (a < sg.to || (a === sg.to && (sg.closedEnd || sg.atEnd))),
              ));
        if (!seg) {
          missing = true;
          break;
        }
        if (b > a && (b !== to || !seg.atEnd)) atEnd = false;
        val = seg.value;
      }
      resolved.push({
        op: src.c.op,
        value: val,
        tolerance: src.c.op === 'near' && isNum(src.c.tolerance) ? src.c.tolerance : null,
      });
    }
    if (missing) continue;
    const body = discrete ? intersectDiscrete(resolved, info) : intersectNumeric(resolved, info);
    if (!body) continue;
    const slice: BandSlice = { from: a, to: b, atEnd, ...body };
    const prev = slices[slices.length - 1];
    if (prev && sameSlice(prev, slice)) {
      prev.to = slice.to;
      prev.atEnd = slice.atEnd;
    } else {
      slices.push(slice);
    }
  }
  return slices;
}

/** Numeric y-position for a "once" band's timeout extension line, resolving dynamic compare[0] when value is null. */
export function resolveLimitValue(
  compare: readonly RawComparison[],
  slices: readonly BandSlice[],
): number | null {
  const last = slices.length ? slices[slices.length - 1] : null;
  if (last && !last.discrete) {
    if (last.resolved.length && isNum(last.resolved[0].value)) return last.resolved[0].value;
    const num = last.resolved.find((r) => isNum(r.value));
    if (num && isNum(num.value)) return num.value;
    if (isNum(last.lo) && isNum(last.hi)) return (last.lo + last.hi) / 2;
    if (isNum(last.lo)) return last.lo;
    if (isNum(last.hi)) return last.hi;
  }
  for (const c of compare) {
    if (isNum(c.value)) return c.value;
  }
  return null;
}

/**
 * The bands that conditions put on a variable's lane. A band covers the samples the condition looks at:
 * at: the instant from_ms; always and during: from_ms to to_ms, but not past the failure of the step or the
 * end of the record (`recordedTo`), since no sample was looked at after them; once: from_ms to the time it held
 * (passed) or to the limit, with a thin line on to the limit. `until` is the end the scenario gave.
 */
export function watchBands(
  step: RawStep,
  variable: string,
  recordedTo: number | null,
  byName: Map<string, VariableModel> | null | undefined,
  tr: Translator = t,
): { bands: WatchBand[]; notes: string[] } {
  const w = step.watch;
  if (!isObject(w) || !Array.isArray(w.conditions) || !isNum(w.from_ms))
    return { bands: [], notes: [] };
  const bands: WatchBand[] = [];
  const notes: string[] = [];
  const stepFail = stepFailureOf(step);
  const failedConditions =
    stepFail && Array.isArray(stepFail.conditions)
      ? stepFail.conditions
          .map((c) => c && c.condition)
          .filter((n): n is number => typeof n === 'number')
      : [];
  const targetVar = byName ? byName.get(variable) : null;
  const rawCombinator = w.combinator;
  if (rawCombinator !== undefined && !knows(KNOWN.combinator, rawCombinator)) {
    notes.push(tr('band.unknownCombinator', { step: step.index, combinator: rawCombinator }));
    return { bands: [], notes };
  }
  const combinator: 'all' | 'any' = rawCombinator === 'any' ? 'any' : 'all';
  w.conditions.forEach((c, index) => {
    if (!isObject(c) || c.variable !== variable) return;
    if (!knows(KNOWN.mode, w.mode)) {
      notes.push(tr('band.unknownMode', { step: step.index, mode: w.mode }));
      return;
    }
    const compare = Array.isArray(c.compare) ? c.compare.filter(isObject) : [];
    const unknownOp = compare.find((x) => !knows(KNOWN.op, x.op));
    if (unknownOp) {
      notes.push(tr('band.unknownOp', { step: step.index, op: unknownOp.op }));
      return;
    }
    const from = w.from_ms;
    let to = isNum(w.to_ms) ? w.to_ms : from;
    let limit: number | null = null;
    const until = to;
    if (w.mode === 'once') {
      limit = isNum(w.to_ms) ? w.to_ms : null;
      if (step.status === 'passed' && isNum(step.at_ms)) to = step.at_ms;
      else if (step.status === 'failed' && stepFail && isNum(stepFail.at_ms)) to = stepFail.at_ms;
    } else if (w.mode === 'during' || w.mode === 'always') {
      if (step.status === 'failed' && stepFail && isNum(stepFail.at_ms))
        to = Math.min(to, stepFail.at_ms);
      if (isNum(recordedTo)) to = Math.min(to, recordedTo);
    }
    const bandTo = Math.max(to, from);
    const dynamic = compare.some((x) => compareTarget(x) !== null);
    const slices = resolveBandSlices(
      compare,
      from,
      bandTo,
      w.mode,
      targetVar && targetVar.info,
      byName,
    );
    const availability =
      typeof c.availability === 'string' ? (c.availability as TimelineAvailabilityState) : null;
    const transition =
      typeof c.transition === 'string' ? (c.transition as TimelineTransition) : null;
    bands.push({
      step: step.index,
      condition: index,
      mode: w.mode,
      combinator,
      from,
      to: bandTo,
      until: Math.max(until, from),
      limit,
      limitValue: resolveLimitValue(compare, slices),
      compare,
      availability,
      transition,
      dynamic,
      slices,
      status: knows(KNOWN.stepStatus, step.status) ? step.status : 'unknown',
      failed: failedConditions.includes(index),
    });
  });
  return { bands, notes };
}

const TIME_EPS = 1e-6;

/** Finds the resolved slice of a band active at virtual time `at`, if any. */
export function activeBandSlice(band: WatchBand, at: number): BandSlice | null {
  const slices = Array.isArray(band.slices) ? band.slices : [];
  if (!slices.length) return null;
  for (let i = slices.length - 1; i >= 0; i--) {
    const sl = slices[i];
    if (sl.from === sl.to && Math.abs(sl.from - at) <= TIME_EPS) return sl;
  }
  for (const sl of slices) {
    if (sl.from <= at + TIME_EPS && at < sl.to) return sl;
  }
  for (let i = slices.length - 1; i >= 0; i--) {
    const sl = slices[i];
    if (sl.atEnd === true && Math.abs(at - sl.to) <= TIME_EPS) return sl;
  }
  if (Math.abs(at - band.to) <= TIME_EPS) {
    for (let i = slices.length - 1; i >= 0; i--) {
      const sl = slices[i];
      if (sl.atEnd !== false && sl.from - TIME_EPS <= at && at <= sl.to + TIME_EPS) return sl;
    }
  }
  return null;
}

/** Evaluates whether a scalar sampled value satisfies a resolved band slice. */
export function sliceMatchesValue(slice: BandSlice, value: ScalarValue): boolean {
  if (value === null || value === undefined) return false;
  if (slice.discrete) {
    if (slice.value !== null && value !== slice.value) return false;
    return !slice.excluded.includes(value);
  }
  if (!isNum(value)) return false;
  if (slice.lo !== -Infinity && (slice.loOpen ? value <= slice.lo : value < slice.lo)) return false;
  if (slice.hi !== Infinity && (slice.hiOpen ? value >= slice.hi : value > slice.hi)) return false;
  return !slice.excluded.includes(value);
}

/** Signed violation offset of a numeric value outside a numeric slice's bounds, or null if none. */
export function numericSliceDelta(slice: NumericBandSlice, value: ScalarValue): number | null {
  if (!isNum(value)) return null;
  if (slice.hi !== Infinity && (slice.hiOpen ? value >= slice.hi : value > slice.hi)) {
    const d = value - slice.hi;
    return d === 0 ? null : d;
  }
  if (slice.lo !== -Infinity && (slice.loOpen ? value <= slice.lo : value < slice.lo)) {
    const d = value - slice.lo;
    return d === 0 ? null : d;
  }
  return null;
}

export interface ExpectedReadout {
  text: string;
  status: 'ok' | 'bad' | 'neutral';
}

function latestSampleTimeAt(v: VariableModel, at: number): number | null {
  const s = v.sampled;
  if (!s || s.t.length === 0) return null;
  let lo = 0;
  let hi = s.t.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (s.t[mid] <= at + TIME_EPS) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? s.t[lo - 1] : null;
}

/**
 * Computes a concise expected-vs-actual readout for a variable at virtual time `at`.
 * Returns null when no watch band covers `at`.
 */
export function expectedAt(
  v: VariableModel,
  at: number,
  actual: ValueAtResult | null,
  tr: Translator = t,
  recordedTo: number | null = null,
): ExpectedReadout | null {
  const active = v.bands.filter((b) => at >= b.from - TIME_EPS && at <= b.to + TIME_EPS);
  if (!active.length) return null;
  const parts: string[] = [];
  let status: 'ok' | 'bad' | 'neutral' = 'ok';
  const elevate = (next: 'ok' | 'bad' | 'neutral') => {
    if (next === 'bad' || (next === 'neutral' && status === 'ok')) status = next;
  };
  const hasActual = Boolean(
    actual && !actual.missing && actual.value !== undefined && actual.value !== null,
  );
  const handledAnySteps = new Set<number>();
  for (const b of active) {
    if (b.combinator === 'any') {
      if (handledAnySteps.has(b.step)) continue;
      handledAnySteps.add(b.step);
      const group = active.filter((x) => x.combinator === 'any' && x.step === b.step);
      const branchTexts: string[] = [];
      let anyOk = false;
      let anyFailedEnd = false;
      let anyFailed = false;
      let anyMissing = false;
      for (const gb of group) {
        const gsl = activeBandSlice(gb, at);
        const gExp =
          gb.dynamic && gsl
            ? compareText(gsl.resolved, v.info, tr)
            : compareText(gb.compare, v.info, tr);
        if (gExp) branchTexts.push(gExp);
        if (gb.failed && Math.abs(at - gb.to) <= TIME_EPS) anyFailedEnd = true;
        if (gb.failed || gb.status === 'failed') anyFailed = true;
        if (!gsl || !hasActual) {
          anyMissing = true;
        } else if (sliceMatchesValue(gsl, actual?.value)) {
          anyOk = true;
        }
      }
      if (!branchTexts.length) continue;
      const expected = branchTexts.join(tr('compare.or'));
      if (anyOk && !anyFailedEnd) {
        parts.push(tr('readout.expectAnyOk', { expected }));
      } else if (anyFailedEnd || (anyFailed && !anyMissing)) {
        elevate('bad');
        parts.push(tr('readout.expectAnyNg', { expected }));
      } else {
        elevate('neutral');
        parts.push(tr('readout.expectAnyPending', { expected }));
      }
      continue;
    }
    const sl = activeBandSlice(b, at);
    const hasValCmp = b.compare.length > 0;
    const hasAvail = b.availability !== null && b.availability !== undefined;
    const hasTransition = b.transition !== null && b.transition !== undefined;
    const expected =
      hasAvail || hasTransition
        ? conditionText(
            b.dynamic && sl ? sl.resolved : b.compare,
            b.availability,
            v.info,
            tr,
            b.transition,
          )
        : b.dynamic && sl
          ? compareText(sl.resolved, v.info, tr)
          : compareText(b.compare, v.info, tr);
    if (!expected) continue;
    const atFailedEnd = b.failed && Math.abs(at - b.to) <= TIME_EPS;

    if (hasTransition) {
      // Transition watches have empty compare: [] (never evaluate as an always-in-range value band).
      const atPassedEnd = !b.failed && b.status === 'passed' && Math.abs(at - b.to) <= TIME_EPS;
      if (atFailedEnd) {
        elevate('bad');
        parts.push(tr('readout.expectNg', { expected, delta: '' }));
      } else if (atPassedEnd) {
        parts.push(tr('readout.expectOk', { expected }));
      } else {
        elevate('neutral');
        parts.push(tr('readout.expectPending', { expected }));
      }
      continue;
    }

    if (!hasAvail) {
      if (!sl || !hasActual) {
        if (atFailedEnd) {
          elevate('bad');
          parts.push(tr('readout.expectNg', { expected, delta: '' }));
        } else {
          elevate('neutral');
          parts.push(tr('readout.expectPending', { expected }));
        }
        continue;
      }
      const ok = sliceMatchesValue(sl, actual?.value);
      if (ok) {
        parts.push(tr('readout.expectOk', { expected }));
      } else if (b.mode === 'once' && !b.failed) {
        elevate('neutral');
        parts.push(tr('readout.expectPending', { expected }));
      } else {
        elevate('bad');
        let delta = '';
        if (!sl.discrete) {
          const d = numericSliceDelta(sl, actual?.value);
          if (d !== null) {
            const rounded = Number(d.toPrecision(6));
            delta = `${rounded > 0 ? '+' : ''}${fmtNum(rounded)}`;
          }
        }
        parts.push(tr('readout.expectNg', { expected, delta }));
      }
      continue;
    }

    let valState: 'ok' | 'bad' | 'pending' = 'ok';
    if (hasValCmp) {
      if (!sl || !hasActual) {
        valState = atFailedEnd ? 'bad' : 'pending';
      } else if (sliceMatchesValue(sl, actual?.value)) {
        valState = 'ok';
      } else if (b.mode === 'once' && !b.failed) {
        valState = 'pending';
      } else {
        valState = 'bad';
      }
    }

    let availState: 'ok' | 'bad' | 'pending';
    const availObs = availabilitySinceAt(
      v.sampled?.availability,
      at,
      recordedTo,
      v.availabilityGaps,
    );
    if (!availObs || availObs.state === null) {
      availState = atFailedEnd ? 'bad' : 'pending';
    } else if (availObs.state !== b.availability) {
      availState = b.mode === 'once' && !b.failed ? 'pending' : 'bad';
    } else if (hasValCmp) {
      const sampleTime = latestSampleTimeAt(v, at);
      if (sampleTime === null || sampleTime < availObs.atMs - TIME_EPS) {
        availState = atFailedEnd ? 'bad' : 'pending';
      } else {
        availState = 'ok';
      }
    } else {
      availState = 'ok';
    }

    if (valState === 'bad' || availState === 'bad' || atFailedEnd) {
      elevate('bad');
      let delta = '';
      if (hasValCmp && valState === 'bad' && sl && !sl.discrete && hasActual) {
        const d = numericSliceDelta(sl, actual?.value);
        if (d !== null) {
          const rounded = Number(d.toPrecision(6));
          delta = `${rounded > 0 ? '+' : ''}${fmtNum(rounded)}`;
        }
      }
      parts.push(tr('readout.expectNg', { expected, delta }));
    } else if (valState === 'pending' || availState === 'pending') {
      elevate('neutral');
      parts.push(tr('readout.expectPending', { expected }));
    } else {
      parts.push(tr('readout.expectOk', { expected }));
    }
  }
  if (!parts.length) return null;
  return { text: parts.join(' · '), status };
}
