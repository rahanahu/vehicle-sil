import { fmtMs, fmtNum, fmtValue } from './format.ts';
import { faultDirectionWord, faultEndReasonWord, faultPlacementWord, t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import {
  faultNetworkKindBadge,
  isCanOpenableFault,
  isNum,
  isObject,
  nonEmptyString,
  stepFailureOf,
} from './types.ts';
import type {
  DecimatedSegment,
  FailureModel,
  FailureWriteModel,
  FaultBandGeometry,
  FaultLayoutItem,
  HoldSegment,
  PointState,
  RawSeriesGap,
  RawStep,
  RawVariable,
  ScalarValue,
  Scale,
  SeriesGap,
  SeriesModel,
  StepLayoutItem,
  TimelineModel,
  TimelineView,
  ValueAtResult,
  VariableModel,
  VehicleSilTimelineFault,
  VehicleSilTimelineFocusOptions,
} from './types.ts';

/** Maps virtual time [t0, t1] to x in [0, width]. */
export function makeScale(t0: number, t1: number, width: number): Scale {
  const k = width / (t1 - t0 || 1);
  return { t0, t1, width, x: (tVal) => (tVal - t0) * k, t: (x) => t0 + x / k };
}

/** The view when the page opens: pre-failure lead-in (~80% pre-failure / ~20% tail) respecting recordedTo, or all. */
export function initialView(model: TimelineModel, domainOverride?: TimelineView): TimelineView {
  const [d0, d1] = domainOverride ?? model.domain;
  const f = model.failure;
  if (!f || !isNum(f.at)) return [d0, d1];
  const start = f.step && isNum(f.step.start_ms) ? Math.min(f.step.start_ms, f.at) : f.at;
  const right = Math.max(f.at, model.recordedTo ?? f.at);
  const span = Math.max(right - start, (d1 - d0) * 0.2, (model.timeStep ?? 1) * 4);
  const t0 = Math.max(d0, Math.min(start - span * 0.3, f.at - span * 0.8));
  const t1 = Math.min(d1, right + span * 0.15);
  return [t0, Math.max(t1, t0 + 1e-9)];
}

/** Shifts a view horizontally by deltaMs, clamped to domain while preserving the current zoom span. */
export function panView(
  domain: TimelineView,
  currentView: TimelineView,
  deltaMs: number,
): TimelineView {
  const [d0, d1] = domain;
  const [t0, t1] = currentView;
  const span = Math.min(d1 - d0, t1 - t0);
  let nt0 = t0 + deltaMs;
  let nt1 = nt0 + span;
  if (nt0 < d0) {
    nt0 = d0;
    nt1 = d0 + span;
  } else if (nt1 > d1) {
    nt1 = d1;
    nt0 = d1 - span;
  }
  return [nt0, Math.max(nt1, nt0 + 1e-9)];
}

/** View for a step; caps failed steps at recordedTo so unrecorded tails do not dominate. */
export function stepViewFor(
  model: TimelineModel,
  st: RawStep,
  domainOverride?: TimelineView,
): TimelineView {
  const [d0, d1] = domainOverride ?? model.domain;
  const from = st.start_ms as number;
  const stepFail = stepFailureOf(st);
  const failAt =
    st.status === 'failed'
      ? stepFail && isNum(stepFail.at_ms)
        ? stepFail.at_ms
        : isNum(st.at_ms)
          ? st.at_ms
          : null
      : null;
  if (failAt !== null) {
    const right = Math.max(failAt, model.recordedTo ?? failAt);
    const span = Math.max(
      right - Math.min(from, failAt),
      (d1 - d0) * 0.2,
      (model.timeStep ?? 1) * 4,
    );
    const t0 = Math.max(d0, Math.min(from - span * 0.3, failAt - span * 0.8));
    const t1 = Math.min(d1, right + span * 0.15);
    return [t0, Math.max(t1, t0 + 1e-9)];
  }
  const ends = [st.end_ms, st.at_ms, isObject(st.watch) ? st.watch.to_ms : null].filter(isNum);
  const to = Math.max(from, ...ends);
  const pad = Math.max((to - from) * 0.25, (model.timeStep ?? 1) * 3);
  return [Math.max(d0, from - pad), Math.min(d1, to + pad)];
}

/** View for jumping to the failure: honors explicit leadMs/trailMs, or preserves zoom span (~80% pre-failure) when zoomed in. */
export function failureJumpView(
  model: TimelineModel,
  currentView: TimelineView | null,
  optionsOrPreserve: boolean | VehicleSilTimelineFocusOptions = true,
  domainOverride?: TimelineView,
): TimelineView {
  const f = model.failure;
  const dom = domainOverride ?? model.domain;
  if (!f || !isNum(f.at)) return currentView ?? dom;
  const [d0, d1] = dom;
  const opts: VehicleSilTimelineFocusOptions = isObject(optionsOrPreserve)
    ? (optionsOrPreserve as VehicleSilTimelineFocusOptions)
    : { preserveZoom: optionsOrPreserve !== false };
  const hasLead = isNum(opts.leadMs) && opts.leadMs > 0;
  const hasTrail = isNum(opts.trailMs) && opts.trailMs >= 0;
  if (hasLead || hasTrail) {
    const lead = hasLead ? (opts.leadMs as number) : Math.max(150, (opts.trailMs as number) * 0.5);
    const trail = hasTrail ? (opts.trailMs as number) : (opts.leadMs as number) * 0.25;
    const t0 = Math.max(d0, f.at - lead);
    const t1 = Math.min(d1, f.at + trail);
    return [t0, Math.max(t1, t0 + 1e-9)];
  }
  const preserveZoom = opts.preserveZoom !== false;
  const domainSpan = d1 - d0;
  const curSpan = currentView ? currentView[1] - currentView[0] : domainSpan;
  if (preserveZoom && currentView && curSpan > 0 && curSpan < domainSpan * 0.98) {
    let t0 = f.at - curSpan * 0.8;
    let t1 = t0 + curSpan;
    if (t0 < d0) {
      t0 = d0;
      t1 = Math.min(d1, d0 + curSpan);
    } else if (t1 > d1) {
      t1 = d1;
      t0 = Math.max(d0, d1 - curSpan);
    }
    return [t0, Math.max(t1, t0 + 1e-9)];
  }
  return initialView(model, dom);
}

/** View for focusing a step: preserves viewport when already visible (including whole-run zoom) if preserveZoom is true. */
export function stepFocusView(
  model: TimelineModel,
  st: RawStep | null | undefined,
  currentView: TimelineView | null,
  preserveZoom = false,
  domainOverride?: TimelineView,
): TimelineView {
  const dom = domainOverride ?? model.domain;
  if (!st || !isNum(st.start_ms)) return currentView ?? dom;
  const [d0, d1] = dom;
  const domainSpan = d1 - d0;
  const curSpan = currentView ? currentView[1] - currentView[0] : domainSpan;
  const stepFail = stepFailureOf(st);
  const target =
    st.status === 'failed'
      ? stepFail && isNum(stepFail.at_ms)
        ? stepFail.at_ms
        : isNum(st.at_ms)
          ? st.at_ms
          : st.start_ms
      : st.start_ms;
  if (preserveZoom && currentView && curSpan > 0) {
    const margin = curSpan * 0.02;
    const leftOk =
      currentView[0] <= d0 + 1e-9 ? target >= currentView[0] : target >= currentView[0] + margin;
    const rightOk =
      currentView[1] >= d1 - 1e-9 ? target <= currentView[1] : target <= currentView[1] - margin;
    if (leftOk && rightOk) return [currentView[0], currentView[1]];
  }
  if (st.status === 'failed' && model.failure && model.failure.step?.index === st.index) {
    return failureJumpView(model, currentView, preserveZoom, dom);
  }
  if (preserveZoom && currentView && curSpan > 0 && curSpan < domainSpan * 0.98) {
    let t0 = target - curSpan * 0.5;
    let t1 = t0 + curSpan;
    if (t0 < d0) {
      t0 = d0;
      t1 = Math.min(d1, d0 + curSpan);
    } else if (t1 > d1) {
      t1 = d1;
      t0 = Math.max(d0, d1 - curSpan);
    }
    return [t0, Math.max(t1, t0 + 1e-9)];
  }
  return stepViewFor(model, st, dom);
}

/** Conservative rendered width in px for SVG labels (ASCII vs wide/CJK characters). */
export function estimateTextWidth(str: unknown): number {
  let w = 0;
  for (const ch of String(str || '')) w += (ch.codePointAt(0) ?? 0) > 0x7f ? 11.5 : 6.8;
  return w;
}

/** Truncates a label with an ellipsis so its estimated pixel width does not exceed maxPx. */
export function truncateLabel(str: unknown, maxPx: number): string {
  const s = String(str || '');
  if (estimateTextWidth(s) <= maxPx) return s;
  const ellipsisW = 8;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = (ch.codePointAt(0) ?? 0) > 0x7f ? 11.5 : 6.8;
    if (w + cw + ellipsisW > maxPx) break;
    out += ch;
    w += cw;
  }
  return out ? `${out}…` : '…';
}

/** Groups steps that share the exact same numeric start_ms (count >= 2). */
export function sameStartGroups(steps?: readonly RawStep[] | null): Map<number, RawStep[]> {
  const byStart = new Map<number, RawStep[]>();
  for (const st of steps || []) {
    if (!isNum(st.start_ms)) continue;
    let list = byStart.get(st.start_ms);
    if (!list) {
      list = [];
      byStart.set(st.start_ms, list);
    }
    list.push(st);
  }
  const groups = new Map<number, RawStep[]>();
  for (const [at, list] of byStart) {
    if (list.length >= 2) groups.set(at, list);
  }
  return groups;
}

/**
 * Computes pixel-width-aware layout and row packing for steps visible in `scale`.
 * Accounts for actual rendered label widths and concise `#N` labels on narrow bars so labels never collide.
 */
export function layoutStepItems(
  steps: readonly RawStep[] | null | undefined,
  scale: Scale,
  domainEnd: number,
): { items: StepLayoutItem[]; rows: number[]; count: number } {
  const items: StepLayoutItem[] = [];
  const maxPointLabelPx = Math.min(240, Math.max(88, scale.width * 0.42));
  for (const st of steps || []) {
    if (!isNum(st.start_ms)) continue;
    const start = st.start_ms;
    let end = [st.end_ms, st.at_ms].filter(isNum).reduce((a, b) => Math.max(a, b), start);
    const open = st.status === 'unfinished';
    if (open) end = domainEnd;
    const limit =
      isObject(st.watch) &&
      st.watch.mode === 'once' &&
      isNum(st.watch.to_ms) &&
      st.watch.to_ms > end
        ? st.watch.to_ms
        : null;
    if ((limit ?? end) < scale.t0 || start > scale.t1) continue;
    const stName = nonEmptyString(st.name);
    const fullLabel = stName ? `#${st.index} ${stName}` : `#${st.index} ${st.kind}`;
    const rawX0 = scale.x(start);
    const rawX1 = scale.x(end);
    const xs = Math.max(0, rawX0);
    const xe = Math.min(scale.width, scale.x(limit ?? end));
    const barW = rawX1 - rawX0;
    const point = barW < 2;
    let displayLabel = fullLabel;
    let left = false;
    let inside = false;
    let narrow = false;
    let x0: number;
    let x1: number;

    if (point || st.status === 'skipped') {
      displayLabel = truncateLabel(fullLabel, maxPointLabelPx);
      const labelPx = estimateTextWidth(displayLabel) + 8;
      left = xs + 8 + labelPx > scale.width && xs - 8 - labelPx >= 0;
      x0 = left ? Math.max(0, xs - 8 - labelPx) : Math.max(0, xs - 7);
      x1 = left ? Math.min(scale.width, xs + 7) : Math.min(scale.width, xs + 8 + labelPx);
    } else {
      const visBarW = Math.min(scale.width, rawX1) - xs;
      const fullPx = estimateTextWidth(fullLabel) + 10;
      if (visBarW >= fullPx) {
        inside = true;
        x0 = xs;
        x1 = xe;
      } else if (visBarW < 42) {
        narrow = true;
        const idxLabel = `#${st.index}`;
        const idxPx = estimateTextWidth(idxLabel) + 6;
        displayLabel = idxLabel;
        if (visBarW >= idxPx) {
          inside = true;
          x0 = xs;
          x1 = Math.max(xe, xs + visBarW);
        } else {
          left = xe + 4 + idxPx > scale.width && xs - 4 - idxPx >= 0;
          x0 = left ? Math.max(0, xs - 4 - idxPx) : xs;
          x1 = left ? Math.max(xe, xs + 2) : Math.min(scale.width, xe + 4 + idxPx);
        }
      } else if (visBarW >= 68) {
        inside = true;
        displayLabel = truncateLabel(fullLabel, visBarW - 8);
        x0 = xs;
        x1 = xe;
      } else {
        displayLabel = truncateLabel(fullLabel, Math.min(180, scale.width * 0.35));
        const labelPx = estimateTextWidth(displayLabel) + 8;
        left = xe + 5 + labelPx > scale.width && xs - 5 - labelPx >= 0;
        x0 = left ? Math.max(0, xs - 5 - labelPx) : xs;
        x1 = left ? xe : Math.min(scale.width, xe + 5 + labelPx);
      }
    }
    items.push({
      st,
      start,
      end,
      limit,
      open,
      point,
      label: fullLabel,
      displayLabel,
      inside,
      narrow,
      left,
      x0,
      x1,
    });
  }
  const packed = packRows(items, 8);
  return { items, rows: packed.rows, count: packed.count };
}

/** Round tick values for an axis, about `count` of them. */
export function niceTicks(t0: number, t1: number, count: number): number[] {
  const span = t1 - t0;
  if (!(span > 0) || !Number.isFinite(span)) return [t0];
  const raw = span / Math.max(1, count);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  if (!(step > 0) || !Number.isFinite(step)) return [t0];
  const out: number[] = [];
  for (let tk = Math.ceil(t0 / step) * step; tk <= t1 + step * 1e-9;) {
    out.push(Number(tk.toPrecision(12)));
    const next = tk + step;
    if (!(next > tk) || out.length >= 200) break;
    tk = next;
  }
  return out;
}

/**
 * Puts intervals (in pixels: { x0, x1 }) on rows so that none overlap: the first row with room, in order.
 * Returns { rows: [row index per item], count }.
 */
export function packRows(
  items: readonly { x0: number; x1: number }[],
  gap: number,
): { rows: number[]; count: number } {
  const ends: number[] = [];
  const rows = items.map((it) => {
    let r = ends.findIndex((e) => e + gap <= it.x0);
    if (r < 0) {
      r = ends.length;
      ends.push(-Infinity);
    }
    ends[r] = it.x1;
    return r;
  });
  return { rows, count: Math.max(1, ends.length) };
}

/** Whether a state is of a point that was sent and is not known to be in the ECU. */
export const unapplied = (state: string): boolean =>
  state === 'not-applied' || state === 'not-known';

/**
 * What is known of point i of a series. sampled: 'seen'. written: 'sent' before not_applied_from; from it on
 * 'not-applied' where the failed step's writes say the ECU did not apply it (applied false), and 'not-known'
 * otherwise (applied null, or a point sent after them: the schema says these are not known to have been applied).
 */
export function pointState(series: SeriesModel, i: number): PointState {
  if (series.source === 'sampled') return 'seen';
  const naf = series.notAppliedFrom;
  if (naf === null || i < naf) return 'sent';
  const applied = series.applied ? series.applied.get(i) : undefined;
  return applied === false ? 'not-applied' : applied === true ? 'sent' : 'not-known';
}

/**
 * The value the ECU kept from the first point of not_applied_from on, while it is known: up to the first point
 * that is not 'not-applied'. Returns { from, to, v } or null (no such point, not known from the start, or the
 * file does not say that the value before was applied: beforeApplied).
 */
export function keptValue(
  series: SeriesModel,
  end: number | null,
): { from: number; to: number; v: ScalarValue } | null {
  const naf = series.notAppliedFrom;
  const n = series.t.length;
  if (
    naf === null ||
    naf < 1 ||
    naf >= n ||
    series.beforeApplied !== true ||
    pointState(series, naf) !== 'not-applied'
  )
    return null;
  if (isBlockedBySeriesGaps(series.gaps, series.t[naf - 1], series.t[naf])) return null;
  let to = Math.max(end ?? series.t[n - 1], series.t[n - 1]);
  for (let i = naf + 1; i < n; i++) {
    if (pointState(series, i) !== 'not-applied') {
      to = series.t[i];
      break;
    }
  }
  if (Array.isArray(series.gaps) && series.gaps.length > 0) {
    to = clampEndToSeriesGaps(series.gaps, series.t[naf - 1], to).to;
    if (to < series.t[naf]) return null;
  }
  return { from: series.t[naf], to, v: series.v[naf - 1] };
}

/**
 * Single boundary rule for one `series[].gaps` entry: returns true when `gap` blocks
 * zero-order hold from `from` to `to`.
 *
 * Positive-width (`before_ms > after_ms`) and trailing (`before_ms === null`) gaps block
 * holds starting at or before `after_ms` once `to > after_ms`. Zero-width
 * (`before_ms === after_ms`) gaps block only holds strictly before `after_ms` once
 * `to > after_ms`, so a real sample at `after_ms` continues holding.
 */
function gapBlocksHold(gap: RawSeriesGap, from: number, to: number): boolean {
  if (!(to > gap.after_ms)) return false;
  return gap.before_ms === null || gap.before_ms > gap.after_ms
    ? from <= gap.after_ms
    : from < gap.after_ms;
}

/**
 * Returns true when any unobserved gap in `gaps` blocks zero-order hold from `tPrev` to `atMs`.
 * Real sample endpoints (`atMs === gap.after_ms` or `atMs === gap.before_ms`) are never blocked.
 */
export function isBlockedBySeriesGaps(
  gaps: readonly RawSeriesGap[] | null | undefined,
  tPrev: number,
  atMs: number,
): boolean {
  if (!Array.isArray(gaps) || gaps.length === 0) return false;
  for (const g of gaps) {
    if (gapBlocksHold(g, tPrev, atMs)) return true;
  }
  return false;
}

/**
 * Clamps a zero-order-hold segment end `to` (starting at `from`) against any blocking
 * unobserved gap in `gaps`, returning `{ to, clamped }`.
 */
export function clampEndToSeriesGaps(
  gaps: readonly RawSeriesGap[] | null | undefined,
  from: number,
  to: number,
): { to: number; clamped: boolean } {
  let clampedTo = to;
  let clamped = false;
  if (!Array.isArray(gaps) || gaps.length === 0) return { to: clampedTo, clamped };
  for (const g of gaps) {
    if (gapBlocksHold(g, from, clampedTo)) {
      clampedTo = g.after_ms;
      clamped = true;
    }
  }
  return { to: clampedTo, clamped };
}

/**
 * The segments of a series held from each point to the next: { from, to, v, base, state }.
 */
export function holdSegments(
  series: SeriesModel,
  end: number | null,
  gap?: SeriesGap | null,
): HoldSegment[] {
  const segs: HoldSegment[] = [];
  const n = series.t.length;
  const naf = series.notAppliedFrom;
  const unobservedGaps = Array.isArray(series.gaps) && series.gaps.length > 0 ? series.gaps : null;
  for (let i = 0; i < n; i++) {
    const from = series.t[i];
    let to = i + 1 < n ? series.t[i + 1] : Math.max(end ?? from, from);
    let state = pointState(series, i);
    if (gap) {
      if (from >= gap.from && from < gap.before) {
        to = from;
        if (!unapplied(state)) state = 'alone';
      } else if (from < gap.from && to > gap.from) {
        to = gap.from;
      }
    }
    if (unobservedGaps) {
      to = clampEndToSeriesGaps(unobservedGaps, from, to).to;
    }
    if (naf !== null && i === naf - 1) to = Math.min(to, series.t[naf]);
    segs.push({
      from,
      to,
      v: series.v[i],
      base: series.base ? series.base[i] : undefined,
      state,
    });
  }
  const kept = series.source === 'sampled' ? null : keptValue(series, end);
  if (kept) segs.push({ ...kept, base: undefined, state: 'held' });
  return segs;
}

/**
 * Where each segment of a bool or enum band goes, in the order drawn: { seg, y, height }. The value kept in the
 * ECU ('held') is a strip under the row, drawn first, so that it never covers a write that was not applied or
 * whose result is not known (the row above it is shorter by the strip).
 */
export function stateBandLayout<T extends { state: PointState }>(
  segs: readonly T[],
  y0: number,
  height: number,
): { seg: T; y: number; height: number }[] {
  const strip = 5;
  const held = segs.filter((seg) => seg.state === 'held');
  const rowHeight = held.length ? height - strip - 1 : height;
  return [
    ...held.map((seg) => ({ seg, y: y0 + height - strip, height: strip })),
    ...segs.filter((seg) => seg.state !== 'held').map((seg) => ({ seg, y: y0, height: rowHeight })),
  ];
}

/**
 * Thins out the segments in view [t0, t1] to about 2 per pixel column: segments that start in the same column
 * become one with the column's min and max (drawn as a vertical stroke) and its last value. Segments of
 * another state or with a value that is not a number are kept as they are.
 */
export function decimate(segs: readonly HoldSegment[], scale: Scale): DecimatedSegment[] {
  const visible = segs.filter((s) => s.to >= scale.t0 && s.from <= scale.t1);
  if (visible.length <= 2 * Math.max(1, scale.width)) {
    return visible.map((s) => ({ ...s, min: s.v, max: s.v }));
  }
  const out: DecimatedSegment[] = [];
  let cur: DecimatedSegment | null = null;
  let col: number | null = null;
  for (const s of visible) {
    const c = Math.floor(scale.x(s.from));
    const numeric = isNum(s.v);
    if (
      cur &&
      numeric &&
      c === col &&
      s.state === cur.state &&
      isNum(cur.v) &&
      Math.abs(cur.to - s.from) <= 1e-9
    ) {
      cur.to = s.to;
      cur.min = Math.min(cur.min as number, s.v as number);
      cur.max = Math.max(cur.max as number, s.v as number);
      cur.v = s.v;
      cur.base = s.base;
      continue;
    }
    cur = { ...s, min: s.v, max: s.v };
    col = c;
    out.push(cur);
  }
  return out;
}

/**
 * The value of a series at time t, or null where it has none.
 */
export function valueAt(
  series: SeriesModel | null | undefined,
  tVal: number,
  end: number | null,
  gap?: SeriesGap | null,
): ValueAtResult | null {
  if (!series || !series.t.length || tVal < series.t[0]) return null;
  let lo = 0;
  let hi = series.t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (series.t[mid] <= tVal) lo = mid;
    else hi = mid - 1;
  }
  // Where the drawing stops: a sampled value at last_ms; a sent one at the end, or at its last point after it.
  const last = series.t[series.t.length - 1];
  const limit =
    series.source === 'sampled' ? (series.lastMs ?? end) : isNum(end) ? Math.max(end, last) : end;
  if (isNum(limit) && tVal > limit) return null;
  if (isBlockedBySeriesGaps(series.gaps, series.t[lo], tVal)) return null;
  if (gap && tVal >= gap.from && tVal < gap.before && series.t[lo] !== tVal)
    return { missing: true };
  const state = pointState(series, lo);
  if (state === 'not-known') return { value: series.v[lo], state };
  if (state === 'not-applied') {
    // The ECU has the value before not_applied_from only while every point since was not applied
    // and no unobserved gap separates the pre-failure point from the rejected write or query time.
    const naf = series.notAppliedFrom as number;
    let known = true;
    for (let i = naf; i <= lo && known; i++) known = pointState(series, i) === 'not-applied';
    let kept: ValueAtResult['kept'] = null;
    if (known && naf === 0) kept = { value: undefined };
    else if (
      known &&
      !isBlockedBySeriesGaps(series.gaps, series.t[naf - 1], series.t[naf]) &&
      !isBlockedBySeriesGaps(series.gaps, series.t[naf - 1], tVal)
    ) {
      if (series.beforeApplied === true) kept = { value: series.v[naf - 1] };
      else kept = { lastSent: series.v[naf - 1] };
    }
    return { value: series.v[lo], state, kept };
  }
  return { value: series.v[lo] };
}

/** The words of the cursor's read-out for one series ('sent' or 'seen') at a time: see valueAt(). */
export function readoutText(
  source: string,
  at: ValueAtResult,
  info?: RawVariable | null,
  tr: Translator = t,
): string {
  const word = tr(`word.${source}`);
  if (at.missing) return tr('readout.missing', { word });
  if (at.value === undefined) return tr('readout.wrongType', { word });
  const value = tr('readout.value', { word, value: fmtValue(at.value, info) });
  if (at.state === 'not-known') return tr('readout.notKnown', { value });
  if (at.state !== 'not-applied') return value;
  if (at.kept && 'lastSent' in at.kept)
    return tr('readout.notAppliedLastSent', { value, last: fmtValue(at.kept.lastSent, info) });
  const has = !at.kept
    ? tr('readout.hasUnknown')
    : at.kept.value === undefined
      ? tr('readout.hasEarlier')
      : fmtValue(at.kept.value, info);
  return tr('readout.notApplied', { value, has });
}

function formatCompareScalar(
  res: ValueAtResult | null | undefined,
  info: RawVariable | null | undefined,
  tr: Translator,
): string {
  if (!res) return '—';
  if (res.missing) return tr('readout.compareMissing');
  if (res.value === undefined) return '?';
  const base = fmtValue(res.value, info);
  if (res.state === 'not-applied') return `${base}${tr('state.notAppliedSuffix')}`;
  if (res.state === 'not-known') return `${base}${tr('state.notKnownSuffix')}`;
  return base;
}

function isNumericVariableInfo(info?: RawVariable | null): boolean {
  return !info || (info.type !== 'bool' && info.type !== 'enum');
}

/**
 * Formats one series ('sent' or 'seen') cursor readout when comparing a baseline (`before`) against
 * the primary timeline (`after`). Identical values reuse `readoutText()`; differences format as
 * `<word> <before> → <after> (Δ <diff>)` for numeric values and `<word> <before> → <after>` for
 * discrete, missing, or type-mismatched values.
 */
export function compareReadoutText(
  source: string,
  after: ValueAtResult | null,
  before: ValueAtResult | null,
  afterInfo?: RawVariable | null,
  beforeInfo?: RawVariable | null,
  tr: Translator = t,
): string | null {
  if (!after && !before) return null;
  if (after && before) {
    const bothMissing = Boolean(after.missing && before.missing);
    const sameValue =
      !after.missing &&
      !before.missing &&
      after.value !== undefined &&
      before.value !== undefined &&
      typeof after.value === typeof before.value &&
      after.value === before.value &&
      (after.state ?? null) === (before.state ?? null);
    if (bothMissing || sameValue) {
      return readoutText(source, after, afterInfo, tr);
    }
  }
  const word = tr(`word.${source}`);
  const beforeStr = formatCompareScalar(before, beforeInfo, tr);
  const afterStr = formatCompareScalar(after, afterInfo, tr);
  if (
    before &&
    after &&
    !before.missing &&
    !after.missing &&
    isNum(before.value) &&
    isNum(after.value) &&
    isNumericVariableInfo(beforeInfo) &&
    isNumericVariableInfo(afterInfo)
  ) {
    const diff = Number((after.value - before.value).toPrecision(6));
    const normalized = diff === 0 ? 0 : diff;
    const sign = normalized > 0 ? '+' : '';
    return tr('readout.compareDelta', {
      word,
      before: beforeStr,
      after: afterStr,
      delta: `${sign}${fmtNum(normalized)}`,
    });
  }
  return tr('readout.compare', { word, before: beforeStr, after: afterStr });
}

export interface WriteWordsResult {
  heading: string;
  explain: string;
  cause: (w: FailureWriteModel) => string;
}

/**
 * The words of the table of a failed step's writes, from what the file says of each write: applied, point (null:
 * not sent, or its point was dropped at the limits) and whether it is the cause.
 */
export function writeWords(
  f: Pick<FailureModel, 'at' | 'writes'>,
  tr: Translator = t,
): WriteWordsResult {
  const at = f.writes.length && f.writes[0].at !== null ? f.writes[0].at : f.at;
  const has = (applied: boolean | null) => f.writes.some((w) => w.applied === applied);
  const explain = [
    has(true) ? tr('writes.explainApplied') : null,
    has(false) ? tr('writes.explainNotApplied') : null,
    has(null) ? tr('writes.explainNotKnown') : null,
  ]
    .filter(Boolean)
    .join(' ');
  const cause = (w: FailureWriteModel): string => {
    if (w.point === null && w.pointDropped) {
      const dropped = tr('writes.pointDropped');
      return w.cause ? tr('writes.causeAnd', { what: dropped }) : dropped;
    }
    if (w.point === null && w.applied === false)
      return w.cause ? tr('writes.notSentCause') : tr('writes.notSent');
    return w.cause ? tr('writes.cause') : '';
  };
  return { heading: tr('writes.heading', { at: fmtMs(at) }), explain, cause };
}

/** The value range of a numeric lane: the declared min and max (expanded if compareV exceeds them), or (fit) the values with some room. */
export function laneRange(
  v: VariableModel,
  fit?: boolean,
  compareV: VariableModel | null = null,
): [number, number] {
  const info = v.info;
  if (!fit && isNum(info.min) && isNum(info.max) && info.max > info.min) {
    let lo = info.min;
    let hi = info.max;
    if (compareV) {
      const takeCompare = (x: unknown) => {
        if (isNum(x)) {
          lo = Math.min(lo, x);
          hi = Math.max(hi, x);
        }
      };
      for (const s of [compareV.written, compareV.sampled]) {
        if (!s) continue;
        s.v.forEach(takeCompare);
        if (s.base) s.base.forEach(takeCompare);
      }
    }
    return [lo, hi];
  }
  let lo = Infinity;
  let hi = -Infinity;
  const take = (x: unknown) => {
    if (isNum(x)) {
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
  };
  for (const s of [v.written, v.sampled, compareV?.written, compareV?.sampled]) {
    if (!s) continue;
    s.v.forEach(take);
    if (s.base) s.base.forEach(take);
  }
  for (const b of v.bands) {
    if (Array.isArray(b.slices) && b.slices.length) {
      for (const sl of b.slices) {
        if (sl.discrete) continue;
        take(sl.lo);
        take(sl.hi);
        if (Array.isArray(sl.excluded)) sl.excluded.forEach(take);
        if (Array.isArray(sl.resolved)) {
          for (const r of sl.resolved) take(r.value);
        }
      }
    }
    for (const c of b.compare) {
      take(c.value);
      if (c.op === 'near' && isNum(c.value) && isNum(c.tolerance)) {
        take(c.value - c.tolerance);
        take(c.value + c.tolerance);
      }
    }
  }
  for (const m of v.marks) take(m.value);
  if (lo === Infinity) return [0, 1];
  if (lo === hi) {
    const d = Math.abs(lo) * 0.1 || 1;
    return [lo - d, hi + d];
  }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

/**
 * Whether a numeric lane starts scaled to its values: when the values use less than a fifth of the declared
 * range (min to max), a lane in the declared range would show a flat line. The lane's button switches.
 */
export function defaultFit(v: VariableModel, compareV: VariableModel | null = null): boolean {
  const info = v.info;
  if (!(isNum(info.min) && isNum(info.max) && info.max > info.min)) return true;
  const [lo, hi] = laneRange(v, true, compareV);
  return hi - lo < (info.max - info.min) / 5;
}

/** Joins neighbouring segments with the same value and state (a band shows each state once). */
export function mergeEqual(segs: readonly HoldSegment[]): HoldSegment[] {
  const out: HoldSegment[] = [];
  for (const seg of segs) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.state === seg.state &&
      prev.v === seg.v &&
      prev.to === seg.from &&
      seg.state !== 'alone'
    ) {
      prev.to = seg.to;
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

/** How a lane draws its variable. */
export function laneKind(v: VariableModel): 'bool' | 'enum' | 'number' {
  if (v.info.type === 'bool') return 'bool';
  if (v.info.type === 'enum') return 'enum';
  return 'number';
}

export const FAULT_BAND_MIN_WIDTH_PX = 4;
export const FAULT_BAR_MIN_WIDTH_PX = 8;

/** CSS class token for a fault's placement (`can_bus_simulator` vs `ecu_gate` vs unknown). */
export function faultPlacementClass(placement: string): string {
  if (placement === 'can_bus_simulator') return 'fault-p-sim';
  if (placement === 'ecu_gate') return 'fault-p-gate';
  return 'fault-p-other';
}

/** CSS class token for a fault's direction (`rx` vs `tx` vs `both` vs unknown). */
export function faultDirectionClass(direction: string): string {
  if (direction === 'rx') return 'fault-d-rx';
  if (direction === 'tx') return 'fault-d-tx';
  if (direction === 'both') return 'fault-d-both';
  return 'fault-d-other';
}

/** Human-readable target label (`participant` or `participant / controller`). */
export function faultTargetLabel(
  fault: Pick<VehicleSilTimelineFault, 'participant' | 'controller'>,
): string {
  return fault.controller ? `${fault.participant} / ${fault.controller}` : fault.participant;
}

/** Formatted virtual-time window for a fault interval (supports open-ended `endMs === null`). */
export function faultWindowText(
  startMs: number | null,
  endMs: number | null,
  tr: Translator = t,
): string {
  if (startMs === null) return tr('faults.unapplied');
  if (endMs === null) return tr('faults.openEnded', { start: fmtMs(startMs) });
  return tr('faults.window', { start: fmtMs(startMs), end: fmtMs(endMs) });
}

/** Formatted effective window text, showing an unapplied label when `effectiveStartMs` or `effectiveEndMs` is null. */
export function faultEffectiveText(fault: VehicleSilTimelineFault, tr: Translator = t): string {
  if (!fault.applied || fault.effectiveStartMs === null || fault.effectiveEndMs === null) {
    return fault.matchedControllers === 0 ? tr('faults.unappliedNoMatch') : tr('faults.unapplied');
  }
  return tr('faults.window', {
    start: fmtMs(fault.effectiveStartMs),
    end: fmtMs(fault.effectiveEndMs),
  });
}

/** Formatted drop counts for table cells and aria labels (`Unmeasured` / `未計測` when unmeasured). */
export function faultDropsText(fault: VehicleSilTimelineFault, tr: Translator = t): string {
  const { txCanceled, rxSuppressed } = fault.dropCounts;
  if (txCanceled === null && rxSuppressed === null) {
    return tr('faults.dropsUnmeasured');
  }
  const unmeasured = tr('faults.dropsUnmeasuredShort');
  return tr('faults.drops', {
    tx: txCanceled === null ? unmeasured : txCanceled,
    rx: rxSuppressed === null ? unmeasured : rxSuppressed,
  });
}

/** Formatted drop counts for single-line readouts and tooltips where no column heading is shown. */
export function faultDropsReadoutText(fault: VehicleSilTimelineFault, tr: Translator = t): string {
  const { txCanceled, rxSuppressed } = fault.dropCounts;
  if (txCanceled === null && rxSuppressed === null) {
    return tr('faults.dropsReadoutUnmeasured');
  }
  return faultDropsText(fault, tr);
}

/** Formatted single-line hover/focus readout for an applied or unapplied fault. */
export function faultReadoutText(fault: VehicleSilTimelineFault, tr: Translator = t): string {
  return tr('faults.readout', {
    placement: faultPlacementWord(fault.placement, tr),
    network: fault.network,
    target: faultTargetLabel(fault),
    direction: faultDirectionWord(fault.direction, tr),
    window: faultEffectiveText(fault, tr),
    drops: faultDropsReadoutText(fault, tr),
    reason: faultEndReasonWord(fault.endReason, tr),
  });
}

/** Accessible `aria-label` for a clickable fault bar in the waveform strip. */
export function faultAriaLabel(fault: VehicleSilTimelineFault, tr: Translator = t): string {
  const kindBadge = faultNetworkKindBadge(fault.networkKind);
  const networkLabel = kindBadge ? `${kindBadge} ${fault.network}` : fault.network;
  const key = isCanOpenableFault(fault) ? 'faults.barAriaLabel' : 'faults.barAriaLabelPin';
  return tr(key, {
    index: fault.index,
    placement: faultPlacementWord(fault.placement, tr),
    network: networkLabel,
    target: faultTargetLabel(fault),
    direction: faultDirectionWord(fault.direction, tr),
    window: faultEffectiveText(fault, tr),
    drops: faultDropsText(fault, tr),
    reason: faultEndReasonWord(fault.endReason, tr),
  });
}

/**
 * Whether an applied fault is active at virtual time `atMs` under half-open `[effectiveStartMs, effectiveEndMs)`
 * semantics (or exact `atMs === effectiveStartMs` for a zero-width applied fault).
 */
export function isFaultActiveAt(fault: VehicleSilTimelineFault, atMs: number): boolean {
  if (!fault.applied || fault.effectiveStartMs === null || fault.effectiveEndMs === null) {
    return false;
  }
  if (!isNum(atMs)) return false;
  return fault.effectiveStartMs === fault.effectiveEndMs
    ? atMs === fault.effectiveStartMs
    : atMs >= fault.effectiveStartMs && atMs < fault.effectiveEndMs;
}

/**
 * Computes clipped horizontal SVG geometry for an applied fault on `scale`.
 * Returns `null` for unapplied faults (`effectiveStartMs === null || effectiveEndMs === null`)
 * or faults completely outside `[scale.t0, scale.t1]`, and enforces a visible minimum width
 * without NaN for zero-width applied intervals (`effectiveStartMs === effectiveEndMs`).
 */
export function faultBandGeometry(
  fault: VehicleSilTimelineFault,
  scale: Scale,
  minWidthPx = FAULT_BAND_MIN_WIDTH_PX,
): FaultBandGeometry | null {
  if (!fault.applied || fault.effectiveStartMs === null || fault.effectiveEndMs === null) {
    return null;
  }
  const start = fault.effectiveStartMs;
  const end = fault.effectiveEndMs;
  if (end < scale.t0 || start > scale.t1) return null;
  const rawX0 = scale.x(start);
  const rawX1 = scale.x(end);
  if (!Number.isFinite(rawX0) || !Number.isFinite(rawX1) || !(scale.width > 0)) return null;
  const clampedX0 = Math.max(0, Math.min(scale.width, rawX0));
  const clampedX1 = Math.max(0, Math.min(scale.width, rawX1));
  const zeroWidth = end === start;
  const rawWidth = clampedX1 - clampedX0;
  if (rawWidth >= minWidthPx) {
    return { x: clampedX0, width: rawWidth, zeroWidth };
  }
  const width = Math.min(minWidthPx, scale.width);
  const center = (clampedX0 + clampedX1) / 2;
  const x = Math.max(0, Math.min(scale.width - width, center - width / 2));
  return { x, width, zeroWidth };
}

/**
 * Packs visible applied faults into non-overlapping horizontal rows for the compact Faults strip.
 * Unapplied faults (`!fault.applied`) are never placed on the waveform strip.
 */
export function layoutFaultItems(
  faults: readonly VehicleSilTimelineFault[] | null | undefined,
  scale: Scale,
): { items: FaultLayoutItem[]; rows: number[]; count: number } {
  const candidates: FaultLayoutItem[] = [];
  for (const fault of faults || []) {
    const geom = faultBandGeometry(fault, scale, FAULT_BAR_MIN_WIDTH_PX);
    if (!geom) continue;
    candidates.push({
      fault,
      x: geom.x,
      width: geom.width,
      x0: geom.x,
      x1: geom.x + geom.width,
      zeroWidth: geom.zeroWidth,
    });
  }
  candidates.sort((a, b) => {
    const as = a.fault.effectiveStartMs ?? 0;
    const bs = b.fault.effectiveStartMs ?? 0;
    if (as !== bs) return as - bs;
    const ae = a.fault.effectiveEndMs ?? 0;
    const be = b.fault.effectiveEndMs ?? 0;
    if (ae !== be) return ae - be;
    return a.fault.index - b.fault.index;
  });
  if (candidates.length === 0) return { items: [], rows: [], count: 0 };
  const packed = packRows(candidates, 2);
  return { items: candidates, rows: packed.rows, count: packed.count };
}
