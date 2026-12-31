import { activeBandSlice } from './bands.ts';
import type { TimelineContext } from './context.ts';
import { h, s, tooltip } from './dom.ts';
import type { PinCursorCallback } from './drawers.ts';
import { formatEventParticipant } from './events-can.ts';
import {
  callStackFrames,
  compareText,
  conditionText,
  fmtMs,
  fmtNum,
  fmtValue,
  lineTitle,
  splitVariableName,
  stepTitle,
} from './format.ts';
import {
  decimate,
  defaultFit,
  estimateTextWidth,
  faultAriaLabel,
  faultBandGeometry,
  faultDirectionClass,
  faultPlacementClass,
  faultReadoutText,
  faultTargetLabel,
  holdSegments,
  keptValue,
  laneKind,
  laneRange,
  layoutFaultItems,
  layoutStepItems,
  mergeEqual,
  niceTicks,
  packRows,
  pointState,
  sameStartGroups,
  stateBandLayout,
  truncateLabel,
  unapplied,
} from './layout.ts';
import { faultDirectionWord } from './i18n.ts';
import { statusClass } from './summary-tables.ts';
import {
  BAND_HEIGHT,
  COMPACT_NUMBER_HEIGHT,
  COMPARE_BAND_EXTRA,
  FAULT_ROW,
  KNOWN,
  LANE_NUMBER_HEIGHT,
  STEP_ROW,
  STRIP_HEIGHT,
  faultNetworkKindBadge,
  isNum,
  knows,
  nonEmptyString,
} from './types.ts';
import type {
  ConditionMark,
  HoldSegment,
  PointState,
  RawVariable,
  ScalarValue,
  Scale,
  SeriesGap,
  SeriesModel,
  TimelineModel,
  VariableModel,
  WatchBand,
} from './types.ts';

/** Minimum and maximum user-resized width (px) of the left signal-name column. */
export const MIN_LANE_HEAD_WIDTH = 120;
export const MAX_LANE_HEAD_WIDTH = 520;

/** Responsive defaults and resize bounds for the left signal-name column. */
export function laneHeadBounds(
  clientWidth: number,
  compact: boolean,
): { stacked: boolean; defaultWidth: number; min: number; max: number } {
  const stacked = compact ? clientWidth < 480 : clientWidth < 720;
  const defaultWidth = stacked ? 0 : compact ? (clientWidth >= 720 ? 196 : 132) : 220;
  const minPlot = compact ? 100 : 160;
  const max =
    clientWidth > 0
      ? Math.max(MIN_LANE_HEAD_WIDTH, Math.min(MAX_LANE_HEAD_WIDTH, clientWidth - minPlot - 2))
      : MAX_LANE_HEAD_WIDTH;
  return { stacked, defaultWidth, min: MIN_LANE_HEAD_WIDTH, max };
}

/** Clamps a requested left-rail width (px) to the safe range for the current chart width. */
export function clampLaneHeadWidth(raw: number, clientWidth: number, compact: boolean): number {
  const { min, max } = laneHeadBounds(clientWidth, compact);
  return Math.round(Math.min(max, Math.max(min, raw)));
}

/** Effective left-rail width (px): 0 in stacked layout, user width when resized, else CSS default. */
export function effectiveLaneHeadWidth(c: TimelineContext): number {
  const chart = c.$('chart');
  const clientWidth = chart ? chart.clientWidth : 0;
  const compact = c.options.compact;
  const { stacked, defaultWidth } = laneHeadBounds(clientWidth, compact);
  if (stacked) return 0;
  if (c.state.laneHeadWidth === null) return defaultWidth;
  return clampLaneHeadWidth(c.state.laneHeadWidth, clientWidth, compact);
}

/** The width of a lane's plot: the chart less the column of the lane heads (as timeline.css lays them out). */
export function plotWidth(c: TimelineContext): number {
  const chart = c.$('chart');
  const clientWidth = chart ? chart.clientWidth : 0;
  const compact = c.options.compact;
  const head = effectiveLaneHeadWidth(c);
  return Math.max(compact ? 100 : 160, clientWidth - head - 2);
}

/**
 * The lanes of the variables to draw, in order: with the variables property, those it names (a name, or a
 * prefix ending in '*') in its order, else the inputs of the scenario first. groups: whether to head the two
 * groups (only without the property). missing: the entries of the property that match no variable of the file.
 */
export function lanesToDraw(
  c: TimelineContext,
  m: TimelineModel,
): { inputs: VariableModel[]; others: VariableModel[]; groups: boolean; missing: string[] } {
  const wanted = c.options.variables;
  const visible = (v: VariableModel) =>
    !c.state.hidden.has(v.participant) && (wanted !== null || !c.state.hiddenVars.has(v.name));
  if (wanted === null) {
    const inputs = m.inputs.filter(visible);
    return { inputs, others: m.others.filter(visible), groups: true, missing: [] };
  }
  if (wanted.length === 0) {
    return { inputs: [], others: [], groups: false, missing: [] };
  }
  const every = [...m.inputs, ...m.others];
  const all = every.filter(visible);
  const chosen: VariableModel[] = [];
  const missing: string[] = [];
  for (const pattern of wanted) {
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : null;
    const matches = (v: VariableModel) =>
      prefix !== null ? v.name.startsWith(prefix) : v.name === pattern;
    if (!every.some(matches)) missing.push(pattern);
    for (const v of all) {
      if (!chosen.includes(v) && matches(v)) chosen.push(v);
    }
  }
  return { inputs: chosen, others: [], groups: false, missing };
}

/** Inline restore chip bar for locally-hidden lanes (when `variables` is not externally controlled). */
export function renderHiddenVars(c: TimelineContext, onRedraw: () => void): void {
  const box = c.$('hidden-vars');
  if (!box) return;
  if (c.options.variables !== null || c.state.hiddenVars.size === 0) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const names = [...c.state.hiddenVars];
  box.hidden = false;
  box.replaceChildren(
    h('span', { class: 'muted small', text: c.t('chart.hiddenVars', { count: names.length }) }),
    ...names.map((name) =>
      h('button', {
        type: 'button',
        class: 'restore-chip',
        title: c.t('chart.restoreVar', { name }),
        onclick: () => {
          c.state.hiddenVars.delete(name);
          onRedraw();
        },
        text: `${name} ↺`,
      }),
    ),
    h('button', {
      type: 'button',
      class: 'link small',
      onclick: () => {
        c.state.hiddenVars.clear();
        onRedraw();
      },
      text: c.t('chart.restoreAll'),
    }),
  );
}

export function laneShell(
  head: HTMLElement,
  height: number,
  scale: Scale,
  cls?: string,
): { lane: HTMLElement; svg: SVGElement } {
  const svg = s('svg', {
    class: 'plot',
    width: scale.width,
    height,
    viewBox: `0 0 ${scale.width} ${height}`,
    role: 'img',
  });
  const lane = h(
    'div',
    { class: `lane ${cls || ''}` },
    h('div', { class: 'lane-head' }, head),
    h('div', { class: 'lane-plot' }, svg),
  );
  return { lane, svg };
}

/** The marks every lane has: the part after the record, the failure time. Drawn before the data. */
export function commonBack(svg: SVGElement, m: TimelineModel, scale: Scale, height: number): void {
  if (m.recordedTo !== null && m.recordedTo < scale.t1) {
    const x = Math.max(0, scale.x(m.recordedTo));
    s('rect', { class: 'unrecorded', x, y: 0, width: scale.width - x, height }, svg);
  }
  if (m.recordedTo === null)
    s('rect', { class: 'unrecorded', x: 0, y: 0, width: scale.width, height }, svg);
}

export function commonFront(
  svg: SVGElement,
  m: TimelineModel,
  scale: Scale,
  height: number,
  divergenceAt?: number | null,
): void {
  if (m.failure && isNum(m.failure.at) && m.failure.at >= scale.t0 && m.failure.at <= scale.t1) {
    const x = scale.x(m.failure.at);
    s('line', { class: 'fail-line', x1: x, x2: x, y1: 0, y2: height }, svg);
  }
  if (
    divergenceAt !== null &&
    divergenceAt !== undefined &&
    isNum(divergenceAt) &&
    divergenceAt >= 0 &&
    divergenceAt >= scale.t0 &&
    divergenceAt <= scale.t1
  ) {
    const x = scale.x(divergenceAt);
    s(
      'line',
      {
        class: 'divergence-line',
        'data-part': 'divergence-line',
        x1: x,
        x2: x,
        y1: 0,
        y2: height,
      },
      svg,
    );
  }
}

/**
 * Draws semi-transparent shaded vertical fault bands across a waveform lane for applied faults.
 * Unapplied faults (`effectiveStartMs === null || effectiveEndMs === null`) are skipped cleanly,
 * and every band sets `pointer-events="none"` so cursor pinning and drag zoom are never blocked.
 */
export function drawFaultBands(
  svg: SVGElement,
  m: TimelineModel,
  scale: Scale,
  height: number,
): void {
  if (!m.faults.length) return;
  for (const fault of m.faults) {
    const geom = faultBandGeometry(fault, scale);
    if (!geom) continue;
    const cls = [
      'fault-band',
      faultPlacementClass(fault.placement),
      faultDirectionClass(fault.direction),
      geom.zeroWidth ? 'fault-zero-width' : '',
    ]
      .filter(Boolean)
      .join(' ');
    s(
      'rect',
      {
        class: cls,
        'data-testid': 'fault-band',
        'data-fault-index': fault.index,
        'data-placement': fault.placement,
        'data-direction': fault.direction,
        ...(fault.networkKind ? { 'data-network-kind': fault.networkKind } : {}),
        'pointer-events': 'none',
        'aria-hidden': 'true',
        x: geom.x,
        y: 0,
        width: geom.width,
        height,
      },
      svg,
    );
  }
}

/**
 * Compact stacked Faults strip in the waveform where each applied fault bar is clickable
 * and keyboard-accessible, focusing the cursor at `effectiveStartMs` and dispatching `opencan`.
 */
export function faultsLane(
  c: TimelineContext,
  m: TimelineModel,
  scale: Scale,
  onActivateFault: (faultIndex: number, fromClick?: boolean) => void,
): HTMLElement {
  const { items, rows, count } = layoutFaultItems(m.faults, scale);
  const rowCount = Math.max(1, count);
  const height = rowCount * FAULT_ROW + 6;
  const head = h(
    'div',
    {},
    h('strong', { text: c.t('faults.stripLabel') }),
    h('div', { class: 'readout small', id: 'cursor-faults' }),
  );
  const { lane, svg } = laneShell(head, height, scale, 'faults');
  svg.setAttribute('aria-label', c.t('faults.stripLabel'));
  commonBack(svg, m, scale, height);
  const bh = FAULT_ROW - 5;
  items.forEach((it, idx) => {
    const fault = it.fault;
    const y = rows[idx] * FAULT_ROW + 3;
    const selected = c.state.selectedFaultIndex === fault.index ? ' selected' : '';
    const cls = [
      'fault-bar',
      faultPlacementClass(fault.placement),
      faultDirectionClass(fault.direction),
      it.zeroWidth ? 'fault-zero-width' : '',
      selected ? 'selected' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const g = s(
      'g',
      {
        class: cls,
        'data-testid': 'fault-bar',
        'data-fault-bar': 'true',
        'data-fault-index': fault.index,
        'data-fault-row': rows[idx],
        'data-placement': fault.placement,
        'data-direction': fault.direction,
        ...(fault.networkKind ? { 'data-network-kind': fault.networkKind } : {}),
        tabindex: '0',
        role: 'button',
        'aria-label': faultAriaLabel(fault, c.t),
      },
      svg,
    );
    s(
      'rect',
      {
        class: 'fault-bar-rect',
        x: it.x,
        y,
        width: it.width,
        height: bh,
        rx: 3,
      },
      g,
    );
    if (it.zeroWidth) {
      const cx = it.x + it.width / 2;
      s('line', { class: 'fault-zero-tick', x1: cx, x2: cx, y1: y - 1, y2: y + bh + 1 }, g);
    }
    if (it.width >= 26) {
      const kindBadge = faultNetworkKindBadge(fault.networkKind);
      const shortText = kindBadge
        ? `${kindBadge} ${faultDirectionWord(fault.direction, c.t)} ${faultTargetLabel(fault)}`
        : `${faultDirectionWord(fault.direction, c.t)} ${faultTargetLabel(fault)}`;
      const display = truncateLabel(shortText, it.width - 8);
      s(
        'text',
        {
          class: 'fault-bar-label',
          x: it.x + 4,
          y: y + bh - 4,
          text: display,
        },
        g,
      );
    }
    tooltip(g, faultReadoutText(fault, c.t));
    g.addEventListener('click', (e) => {
      e.stopPropagation();
      onActivateFault(fault.index, true);
    });
    g.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Enter') {
        ke.preventDefault();
        ke.stopPropagation();
        onActivateFault(fault.index, false);
      } else if (ke.key === ' ') {
        ke.preventDefault();
        ke.stopPropagation();
      }
    });
    g.addEventListener('keyup', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === ' ') {
        ke.preventDefault();
        ke.stopPropagation();
        onActivateFault(fault.index, false);
      }
    });
  });
  commonFront(svg, m, scale, height, c.options.divergenceAt);
  return lane;
}

export function axisLane(c: TimelineContext, m: TimelineModel, scale: Scale): HTMLElement {
  const height = 22;
  const { lane, svg } = laneShell(
    h('span', {
      class: 'muted small',
      id: 'cursor-time',
      'aria-live': 'polite',
      text: c.t('chart.virtualTime'),
    }),
    height,
    scale,
    'axis',
  );
  commonBack(svg, m, scale, height);
  const ticks = niceTicks(scale.t0, scale.t1, Math.max(2, Math.floor(scale.width / 90)));
  const tickBoxes: [number, number][] = [];
  let lastTickRight = -Infinity;
  for (const tk of ticks) {
    const x = scale.x(tk);
    const label = fmtMs(tk);
    const lw = estimateTextWidth(label);
    s('line', { class: 'tick', x1: x, x2: x, y1: height - 6, y2: height }, svg);
    if (x + 3 + lw <= scale.width - 2) {
      if (x + 3 >= lastTickRight + 4) {
        tickBoxes.push([x + 3, x + 3 + lw]);
        lastTickRight = x + 3 + lw;
        s('text', { class: 'tick-label', x: x + 3, y: height - 8, text: label }, svg);
      }
    } else if (x - 4 - lw >= Math.max(2, lastTickRight + 4)) {
      // Flip near-right-edge tick labels inward so ticks like 700 ms / 1000 ms never clip mid-character.
      tickBoxes.push([x - 4 - lw, x - 4]);
      lastTickRight = x - 4;
      s(
        'text',
        { class: 'tick-label', x: x - 4, y: height - 8, 'text-anchor': 'end', text: label },
        svg,
      );
    }
  }
  // Label the shaded unrecorded tail without colliding with axis tick labels.
  if (m.recordedTo !== null && m.recordedTo < scale.t1) {
    const ux = Math.max(0, scale.x(m.recordedTo));
    const label = c.t('chart.unrecorded');
    const lw = estimateTextWidth(label) + 8;
    if (scale.width - ux >= lw + 8) {
      const overlaps = (a: number, b: number) =>
        tickBoxes.some(([t0, t1]) => a < t1 + 4 && b > t0 - 4);
      const leftX = ux + 6;
      const rightX = scale.width - 6;
      if (!overlaps(leftX, leftX + lw)) {
        s('text', { class: 'unrecorded-label', x: leftX, y: height - 8, text: label }, svg);
      } else if (!overlaps(rightX - lw, rightX)) {
        s(
          'text',
          {
            class: 'unrecorded-label',
            x: rightX,
            y: height - 8,
            'text-anchor': 'end',
            text: label,
          },
          svg,
        );
      }
    }
  }
  return lane;
}

export interface StepLaneCallbacks {
  onFocusCluster: (clusterAt: number, stepIndex: number) => void;
  onFocusStep: (stepIndex: number, options: { preserveZoom: boolean }) => void;
}

export function stepLane(
  c: TimelineContext,
  m: TimelineModel,
  scale: Scale,
  callbacks: StepLaneCallbacks,
): HTMLElement {
  const { items, rows, count } = layoutStepItems(m.steps, scale, m.domain[1]);
  const simGroups = m.simGroups ?? sameStartGroups(m.steps);
  const visibleClusters: { at: number; steps: TimelineModel['steps'] }[] = [];
  for (const [at, list] of simGroups) {
    if (at >= scale.t0 && at <= scale.t1) visibleClusters.push({ at, steps: list });
  }
  visibleClusters.sort((a, b) => a.at - b.at);
  // Horizontally de-conflict adjacent ×N cluster badges across sub-rows when clusters sit close in pixels.
  const clusterBadgeBoxes = visibleClusters.map((cl) => {
    const x = scale.x(cl.at);
    const badge = c.t('step.simultaneousBadge', { count: cl.steps.length });
    const bw = Math.max(22, estimateTextWidth(badge) + 8);
    const bx = Math.min(Math.max(2, x - bw / 2), Math.max(2, scale.width - bw - 2));
    return { cl, x, badge, bw, bx, x0: bx, x1: bx + bw };
  });
  const packedClusters = clusterBadgeBoxes.length
    ? packRows(clusterBadgeBoxes, 4)
    : { rows: [], count: 0 };
  const clusterRowH = 18;
  const clusterH = clusterBadgeBoxes.length ? packedClusters.count * clusterRowH + 2 : 0;
  const height = clusterH + count * STEP_ROW + 6;
  const head = h(
    'div',
    {},
    h('strong', { text: c.t('chart.steps') }),
    h('div', { class: 'readout small', id: 'cursor-steps' }),
  );
  const { lane, svg } = laneShell(head, height, scale, 'steps');
  commonBack(svg, m, scale, height);
  drawFaultBands(svg, m, scale, height);

  // Draw simultaneous-timestamp tie lines and clickable/focusable ×N badges.
  clusterBadgeBoxes.forEach(({ cl, x, badge, bw, bx }, ci) => {
    const cy = packedClusters.rows[ci] * clusterRowH + 2;
    s('line', { class: 'sim-tie', x1: x, x2: x, y1: cy + 15, y2: height }, svg);
    const targetStep = cl.steps.find((st) => st.status === 'failed') ?? cl.steps[0];
    const cg = s(
      'g',
      {
        class: 'sim-cluster',
        'data-cluster-at': cl.at,
        'data-step': targetStep.index,
        tabindex: '0',
        role: 'button',
        'aria-label': c.t('step.simultaneousLabel', { at: fmtMs(cl.at), count: cl.steps.length }),
      },
      svg,
    );
    s('rect', { x: bx, y: cy, width: bw, height: 15, rx: 7 }, cg);
    s('text', { x: bx + bw / 2, y: cy + 11, 'text-anchor': 'middle', text: badge }, cg);
    tooltip(
      cg,
      [
        c.t('step.simultaneousHeading', { at: fmtMs(cl.at), count: cl.steps.length }),
        ...cl.steps.map((st) => stepTitle(st, m.tl.scenario?.file ?? null, c.t)),
      ].join('\n'),
    );
    cg.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Enter' || ke.key === ' ') {
        ke.preventDefault();
        ke.stopPropagation();
        callbacks.onFocusCluster(cl.at, targetStep.index);
      }
    });
  });

  items.forEach((it, i) => {
    const y = clusterH + rows[i] * STEP_ROW + 4;
    const bh = STEP_ROW - 6;
    const chosen = it.st.index === c.state.step ? ' selected' : '';
    const isDiamond = it.point && it.st.status !== 'skipped';
    const g = s(
      'g',
      {
        class: `step st-${statusClass(it.st.status)}${isDiamond ? ' step-point' : ''}${chosen}`,
        'data-step': it.st.index,
        'data-step-point': isDiamond ? 'true' : null,
        tabindex: '0',
        role: 'button',
        'aria-label': c.t('step.ariaLabel', {
          index: it.st.index,
          label: nonEmptyString(it.st.name) ?? String(it.st.kind),
          status: c.statusWord(it.st.status),
          at: fmtMs(it.start),
        }),
      },
      svg,
    );
    g.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Enter' || ke.key === ' ') {
        ke.preventDefault();
        ke.stopPropagation();
        callbacks.onFocusStep(it.st.index, { preserveZoom: true });
      }
    });
    const x0 = scale.x(it.start);
    const x1 = scale.x(it.end);
    if (it.st.status === 'skipped') {
      s('rect', { class: 'skipped', x: x0 - 5, y, width: 10, height: bh }, g);
    } else if (isDiamond) {
      s('rect', { class: 'marker-hit', x: x0 - 14, y: y - 3, width: 28, height: bh + 6, rx: 4 }, g);
      s(
        'path',
        { class: 'marker', d: `M${x0} ${y} l6 ${bh / 2} l-6 ${bh / 2} l-6 ${-bh / 2} z` },
        g,
      );
    } else {
      s('rect', { class: 'bar', x: x0, y, width: x1 - x0, height: bh, rx: 3 }, g);
      if (it.open)
        s(
          'path',
          { class: 'open', d: `M${x1 - 7} ${y - 1} l7 ${bh / 2 + 1} l-7 ${bh / 2 + 1}` },
          g,
        );
    }
    if (isNum(it.st.at_ms) && it.st.at_ms !== it.start && it.st.status !== 'unfinished') {
      const xa = scale.x(it.st.at_ms);
      s('line', { class: 'decided', x1: xa, x2: xa, y1: y - 2, y2: y + bh + 2 }, g);
    }
    if (it.limit !== null) {
      const xl = scale.x(it.limit);
      s('line', { class: 'limit', x1, x2: xl, y1: y + bh / 2, y2: y + bh / 2 }, g);
      s('line', { class: 'limit', x1: xl, x2: xl, y1: y + 2, y2: y + bh - 2 }, g);
    }
    if (it.inside && it.narrow) {
      const visX0 = Math.max(0, x0);
      const visX1 = Math.min(scale.width, x1);
      s(
        'text',
        {
          class: 'step-label',
          x: (visX0 + visX1) / 2,
          y: y + bh - 4,
          'text-anchor': 'middle',
          text: it.displayLabel,
        },
        g,
      );
    } else if (it.left) {
      s(
        'text',
        {
          class: 'step-label',
          x: x0 - (it.point ? 8 : 5),
          y: y + bh - 4,
          'text-anchor': 'end',
          text: it.displayLabel,
        },
        g,
      );
    } else {
      const lx = it.point
        ? Math.max(x0, 0) + 8
        : it.inside
          ? Math.max(x0, 0) + 5
          : Math.min(scale.width, scale.x(it.limit ?? it.end)) + 5;
      s(
        'text',
        {
          class: 'step-label',
          x: lx,
          y: y + bh - 4,
          text: it.displayLabel,
        },
        g,
      );
    }
    if (!isDiamond) {
      const stName = nonEmptyString(it.st.name);
      const stFrames = callStackFrames(it.st.call_stack, m.tl.scenario?.file ?? null, c.t);
      const lines = [
        stepTitle(it.st, m.tl.scenario?.file ?? null, c.t),
        stName,
        String(it.st.text ?? ''),
        ...stFrames.map((fr) => `${c.t('failure.calledFrom')} ${fr}`),
        c.t('step.times', {
          start: fmtMs(it.st.start_ms),
          decided: fmtMs(it.st.at_ms),
          end: fmtMs(it.st.end_ms),
        }),
      ].filter((x): x is string => x !== null && x !== '');
      if (it.st.message) lines.push(it.st.message);
      if (typeof it.st.expect_skipped === 'string')
        lines.push(c.t('step.expectSkipped', { why: it.st.expect_skipped }));
      tooltip(g, lines.join('\n'));
    }
  });
  commonFront(svg, m, scale, height, c.options.divergenceAt);
  return lane;
}

/** Compact severity marker/tick strip aligned to the chart's virtual-time X scale. */
export function eventsLane(
  c: TimelineContext,
  m: TimelineModel,
  scale: Scale,
  onPin: PinCursorCallback,
): HTMLElement {
  const height = 24;
  const head = h(
    'div',
    {},
    h('strong', { text: c.t('events.stripLabel') }),
    h('div', { class: 'readout small', id: 'cursor-events' }),
  );
  const { lane, svg } = laneShell(head, height, scale, 'ecu-events');
  commonBack(svg, m, scale, height);
  drawFaultBands(svg, m, scale, height);
  const visible = m.eventGroups.filter((grp) => grp.atMs >= scale.t0 && grp.atMs <= scale.t1);
  let lastBadgeRight = -Infinity;
  for (const grp of visible) {
    const x = scale.x(grp.atMs);
    const count = grp.events.length;
    const label =
      count > 1
        ? c.t('events.clusterLabel', { at: fmtMs(grp.atMs), count })
        : `${fmtMs(grp.atMs)} · ${formatEventParticipant(grp.events[0].participant, grp.events[0].generation, grp.events[0].generationReset)} [${grp.events[0].level}]: ${grp.events[0].text}`;
    const g = s(
      'g',
      {
        class: `ev-tick ev-${grp.severity}`,
        'data-event-at': grp.atMs,
        'data-testid': 'ecu-event-tick',
        tabindex: '0',
        role: 'button',
        'aria-label': label,
      },
      svg,
    );
    s('line', { x1: x, x2: x, y1: 3, y2: height - 3 }, g);
    if (count > 1) {
      const badge = `×${count}`;
      const bw = Math.max(20, estimateTextWidth(badge) + 7);
      const bx = Math.min(Math.max(2, x - bw / 2), Math.max(2, scale.width - bw - 2));
      if (bx >= lastBadgeRight + 2) {
        lastBadgeRight = bx + bw;
        s('rect', { class: 'ev-badge-bg', x: bx, y: 4, width: bw, height: 15, rx: 7 }, g);
        s(
          'text',
          {
            class: 'ev-badge-txt',
            x: bx + bw / 2,
            y: 14.5,
            'text-anchor': 'middle',
            text: badge,
          },
          g,
        );
      } else {
        s('circle', { class: 'ev-dot', cx: x, cy: height / 2, r: 4 }, g);
      }
    } else {
      s('circle', { class: 'ev-dot', cx: x, cy: height / 2, r: 3.5 }, g);
    }
    const tipLines = grp.events.map(
      (ev) =>
        `${fmtMs(ev.atMs)} · ${formatEventParticipant(ev.participant, ev.generation, ev.generationReset)} [${ev.level}]: ${ev.text}`,
    );
    tooltip(g, tipLines.join('\n'));
    g.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Enter' || ke.key === ' ') {
        ke.preventDefault();
        ke.stopPropagation();
        onPin(grp.atMs, { eventIndex: grp.events[0].index });
      }
    });
  }
  commonFront(svg, m, scale, height, c.options.divergenceAt);
  return lane;
}

export interface AxisLabels {
  top: number;
  bottom: number;
  single: boolean;
}

/**
 * Computes y-axis labels for a numeric lane. For `integer` variables, rounds inward from the
 * padded scale `[lo, hi]` so padding fractions (like `2.16 / -0.16`) are never shown as axis
 * labels, while keeping `[lo, hi]` unchanged for waveform rendering.
 */
export function axisLabels(type: string | undefined, lo: number, hi: number): AxisLabels {
  if (type !== 'integer') return { top: hi, bottom: lo, single: false };
  const norm = (n: number) => (n === 0 ? 0 : n);
  const top = norm(Math.floor(hi));
  const bottom = norm(Math.ceil(lo));
  if (top > bottom) return { top, bottom, single: false };
  if (top === bottom) return { top, bottom, single: true };
  const mid = norm(Math.round((lo + hi) / 2));
  return { top: mid, bottom: mid, single: true };
}

export function variableLane(
  c: TimelineContext,
  m: TimelineModel,
  v: VariableModel,
  scale: Scale,
  onRedraw: () => void,
): HTMLElement {
  const kind = laneKind(v);
  const cm = c.state.compareModel;
  const rawCompareV = cm?.byName.get(v.name) ?? null;
  const compareKind = rawCompareV ? laneKind(rawCompareV) : null;
  const compareV =
    rawCompareV && compareKind !== null && (kind === 'number') === (compareKind === 'number')
      ? rawCompareV
      : null;
  const both = Boolean(v.written && v.sampled);
  const strip = v.lines.length ? STRIP_HEIGHT : 0;
  const numberHeight = c.options.compact ? COMPACT_NUMBER_HEIGHT : LANE_NUMBER_HEIGHT;
  const compareWrittenEnd =
    cm && compareV?.written
      ? (cm.recordedTo ??
        (compareV.written.t.length ? compareV.written.t[compareV.written.t.length - 1] : null))
      : null;
  const compareSampledEnd =
    cm && compareV?.sampled
      ? isNum(compareV.sampled.lastMs) && isNum(cm.recordedTo)
        ? Math.min(compareV.sampled.lastMs, cm.recordedTo)
        : (compareV.sampled.lastMs ?? cm.recordedTo)
      : null;
  const discreteBands: {
    cls: 'sent' | 'seen';
    series: SeriesModel | null;
    end: number | null;
    gap: SeriesGap | undefined;
    compareSeries: SeriesModel | null;
    compareEnd: number | null;
    compareGap: SeriesGap | undefined;
    slotHeight: number;
  }[] = [];
  if (kind !== 'number') {
    if (v.written || compareV?.written) {
      const hasPrimary = Boolean(v.written);
      const hasCompare = Boolean(compareV?.written);
      discreteBands.push({
        cls: 'sent',
        series: v.written,
        end:
          m.recordedTo ??
          (v.written && v.written.t.length ? v.written.t[v.written.t.length - 1] : null),
        gap: v.gaps.written,
        compareSeries: compareV?.written ?? null,
        compareEnd: compareWrittenEnd,
        compareGap: compareV?.gaps.written,
        slotHeight: hasPrimary
          ? BAND_HEIGHT + (hasCompare ? COMPARE_BAND_EXTRA : 0)
          : COMPARE_BAND_EXTRA + 4,
      });
    }
    if (v.sampled || compareV?.sampled) {
      const hasPrimary = Boolean(v.sampled);
      const hasCompare = Boolean(compareV?.sampled);
      discreteBands.push({
        cls: 'seen',
        series: v.sampled,
        end: v.sampled ? (v.sampled.lastMs ?? m.recordedTo) : null,
        gap: v.gaps.sampled,
        compareSeries: compareV?.sampled ?? null,
        compareEnd: compareSampledEnd,
        compareGap: compareV?.gaps.sampled,
        slotHeight: hasPrimary
          ? BAND_HEIGHT + (hasCompare ? COMPARE_BAND_EXTRA : 0)
          : COMPARE_BAND_EXTRA + 4,
      });
    }
  }
  const plotH =
    kind === 'number'
      ? numberHeight
      : (discreteBands.length
          ? discreteBands.reduce((acc, b) => acc + b.slotHeight, 0)
          : BAND_HEIGHT) + 8;
  const height = strip + plotH;
  const info = v.info;
  const range =
    isNum(info.min) && isNum(info.max)
      ? c.t('lane.range', { min: fmtNum(info.min), max: fmtNum(info.max) })
      : null;
  const meta = [
    info.causality ?? null,
    info.type,
    info.unit || null,
    range,
    isNum(info.ecu_step_ms) ? c.t('lane.ecuStep', { ms: fmtMs(info.ecu_step_ms) }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const fit = defaultFit(v, compareV) !== c.state.fit.has(v.name);
  const labels = c.options.labels;
  const label =
    labels &&
    Object.prototype.hasOwnProperty.call(labels, v.name) &&
    typeof labels[v.name] === 'string'
      ? labels[v.name]
      : null;
  const readout = h('div', { class: 'readout small' });
  const writtenEnd =
    m.recordedTo ?? (v.written && v.written.t.length ? v.written.t[v.written.t.length - 1] : null);
  // The legend names the states of the sent values that the lane has.
  const writtenStates = new Set<PointState>();
  if (v.written && v.written.notAppliedFrom !== null) {
    for (let i = v.written.notAppliedFrom; i < v.written.t.length; i++)
      writtenStates.add(pointState(v.written, i));
    if (keptValue(v.written, writtenEnd)) writtenStates.add('held');
  }
  const [fitLo, fitHi] = kind === 'number' ? laneRange(v, true, compareV) : [0, 1];
  const fitLabels = axisLabels(info.type, fitLo, fitHi);
  const split = splitVariableName(v.name);
  const varNameEl = split
    ? h(
        'code',
        {
          class: `var-name has-prefix${v.failing ? ' failing' : ''}`,
          title: v.name,
        },
        h('span', { class: 'var-prefix', text: split.prefix }),
        h('span', { class: 'var-tail', text: split.tail }),
      )
    : h('code', {
        class: `var-name${v.failing ? ' failing' : ''}`,
        title: v.name,
        text: v.name,
      });
  const head = h(
    'div',
    {},
    h(
      'div',
      { class: 'lane-head-top' },
      h(
        'div',
        { class: 'lane-title' },
        label ? h('span', { class: 'var-label', text: label }) : null,
        varNameEl,
      ),
      h('button', {
        type: 'button',
        class: 'lane-hide',
        'aria-label': c.t('lane.hide', { name: v.name }),
        title: c.t('lane.hide', { name: v.name }),
        onclick: () => {
          const ev = new CustomEvent('variablehide', {
            detail: { variable: v.name },
            bubbles: true,
            cancelable: true,
          });
          c.host.dispatchEvent(ev);
          if (!ev.defaultPrevented && c.options.variables === null) {
            c.state.hiddenVars.add(v.name);
            onRedraw();
          }
        },
        text: '×',
      }),
    ),
    h('div', { class: 'lane-meta muted small', title: meta, text: meta }),
    h(
      'div',
      { class: 'legend small' },
      v.written
        ? h(
            'span',
            { class: 'key sent' },
            c.t(both && kind !== 'number' ? 'legend.sentUpper' : 'legend.sent'),
          )
        : null,
      v.sampled
        ? h(
            'span',
            { class: 'key seen' },
            c.t(both && kind !== 'number' ? 'legend.seenLower' : 'legend.seen'),
          )
        : null,
      writtenStates.has('not-applied')
        ? h('span', { class: 'key not-applied' }, c.t('legend.notApplied'))
        : null,
      writtenStates.has('not-known')
        ? h('span', { class: 'key not-known' }, c.t('legend.notKnown'))
        : null,
      writtenStates.has('held') ? h('span', { class: 'key held' }, c.t('legend.held')) : null,
      v.written && v.written.base ? h('span', { class: 'key base' }, c.t('legend.base')) : null,
      v.bands.some((b) => b.combinator !== 'any')
        ? h('span', { class: 'key expect' }, c.t('legend.expect'))
        : null,
      v.bands.some((b) => b.combinator === 'any')
        ? h('span', { class: 'key expect' }, c.t('legend.expectAny'))
        : null,
      compareV && (compareV.written || compareV.sampled)
        ? h('span', { class: 'key ghost' }, c.t('legend.baseline'))
        : null,
      kind === 'number' && isNum(info.min) && isNum(info.max)
        ? h('button', {
            type: 'button',
            class: 'link',
            'aria-pressed': fit ? 'true' : 'false',
            title: fit
              ? c.t('fit.toDeclared', { min: fmtNum(info.min), max: fmtNum(info.max) })
              : c.t('fit.toValues', {
                  min: fmtNum(fitLabels.bottom),
                  max: fmtNum(fitLabels.top),
                }),
            onclick: () => {
              if (c.state.fit.has(v.name)) c.state.fit.delete(v.name);
              else c.state.fit.add(v.name);
              onRedraw();
            },
            text: fit ? c.t('fit.values') : c.t('fit.declared'),
          })
        : null,
    ),
    readout,
    ...v.notes.map((n) => h('div', { class: 'note small', text: c.t('lane.note', { text: n }) })),
  );
  const { lane, svg } = laneShell(head, height, scale, v.failing ? 'failing' : '');
  const hoverValue = h('span', { class: 'hover-value' });
  const hoverExpect = h('span', { class: 'hover-expect', hidden: true });
  const hover = h(
    'div',
    { class: 'hover-readout small', 'aria-hidden': 'true' },
    h('strong', { text: label ?? v.name }),
    hoverValue,
    hoverExpect,
  );
  svg.parentElement?.append(hover);
  c.state.readouts.push({ el: readout, hoverValue, hoverExpect, v });
  svg.setAttribute('aria-label', c.t('lane.label', { name: label ?? v.name }));
  commonBack(svg, m, scale, height);
  drawFaultBands(svg, m, scale, height);
  if (strip) drawLines(c, svg, m, v, scale);
  const area = { y0: strip + 4, y1: height - 4 };
  for (const [source, gap] of Object.entries(v.gaps)) {
    if (!gap) continue;
    if (gap.before < scale.t0 || gap.from > scale.t1) continue;
    const x0 = Math.max(0, scale.x(gap.from));
    const x1 = Math.min(scale.width, scale.x(gap.before));
    tooltip(
      s(
        'rect',
        {
          class: 'dropped',
          x: x0,
          y: area.y0,
          width: Math.max(1, x1 - x0),
          height: area.y1 - area.y0,
        },
        svg,
      ),
      c.t('lane.dropped', {
        count: gap.dropped,
        source,
        from: fmtMs(gap.from),
        to: fmtMs(gap.before),
      }),
    );
  }
  const sampledEnd = v.sampled ? (v.sampled.lastMs ?? m.recordedTo) : null;
  if (kind === 'number') {
    const [lo, hi] = laneRange(v, fit, compareV);
    const y = (val: number) => area.y1 - ((val - lo) / (hi - lo || 1)) * (area.y1 - area.y0);
    const yOfMark = (val: ScalarValue) =>
      isNum(val) ? y(Math.min(hi, Math.max(lo, val))) : (area.y0 + area.y1) / 2;
    const labelsY = axisLabels(info.type, lo, hi);
    const rangeBoxes: LabelBox[] = [];
    if (labelsY.single) {
      const topText = fmtNum(labelsY.top);
      const midY = Math.min(area.y1 - 2, Math.max(area.y0 + 9, y(labelsY.top) + 3));
      s('text', { class: 'range-label', x: 2, y: midY, text: topText }, svg);
      rangeBoxes.push({ x0: 0, y0: midY - 10, x1: estimateTextWidth(topText) + 6, y1: midY + 2 });
    } else {
      const topText = fmtNum(labelsY.top);
      const botText = fmtNum(labelsY.bottom);
      s('text', { class: 'range-label', x: 2, y: area.y0 + 9, text: topText }, svg);
      s('text', { class: 'range-label', x: 2, y: area.y1 - 2, text: botText }, svg);
      rangeBoxes.push(
        { x0: 0, y0: area.y0, x1: estimateTextWidth(topText) + 6, y1: area.y0 + 12 },
        { x0: 0, y0: area.y1 - 12, x1: estimateTextWidth(botText) + 6, y1: area.y1 },
      );
    }
    const ngBadgeBoxes = collectNgBadgeBoxes(c, v, scale, yOfMark, area, m);
    drawBandsNumber(c, svg, v, scale, y, area, lo, hi, rangeBoxes, ngBadgeBoxes);
    if (cm && compareV?.sampled) {
      drawGhostNumberSeries(
        svg,
        compareV.sampled,
        compareSampledEnd,
        compareV.gaps.sampled,
        cm.recordedTo,
        scale,
        y,
        'seen',
      );
    }
    if (cm && compareV?.written) {
      drawGhostNumberSeries(
        svg,
        compareV.written,
        compareWrittenEnd,
        compareV.gaps.written,
        cm.recordedTo,
        scale,
        y,
        'sent',
      );
    }
    if (v.sampled)
      drawNumberSeries(
        c,
        svg,
        holdSegments(v.sampled, sampledEnd, v.gaps.sampled),
        scale,
        y,
        'seen',
      );
    if (v.written) {
      const segs = holdSegments(v.written, writtenEnd, v.gaps.written);
      if (v.written.base) drawBase(svg, segs, scale, y);
      drawNumberSeries(c, svg, segs, scale, y, 'sent');
    }
    drawMarks(c, svg, v, scale, yOfMark, area, m);
  } else {
    // A write of the failed step has its mark with its words; its band does not say them again.
    const marked = new Set(v.marks.filter((mk) => mk.kind === 'write').map((mk) => mk.at));
    const condMarked = new Set(
      v.marks.filter((mk) => mk.kind === 'condition' || mk.kind === 'compared').map((mk) => mk.at),
    );
    const yOfMark = () => area.y0 + (BAND_HEIGHT - 4) / 2;
    const ngBadgeBoxes = collectNgBadgeBoxes(c, v, scale, yOfMark, area, m);
    const markCircleBoxes: LabelBox[] = v.marks
      .filter(
        (mk) => mk.kind === 'condition' && isNum(mk.at) && mk.at >= scale.t0 && mk.at <= scale.t1,
      )
      .map((mk) => {
        const mx = scale.x(mk.at as number);
        const my = yOfMark();
        return { x0: mx - 7, y0: my - 7, x1: mx + 7, y1: my + 7 };
      });
    const discreteReservedBoxes: LabelBox[] = [...ngBadgeBoxes, ...markCircleBoxes];
    const ghostDiscreteKind: 'bool' | 'enum' =
      compareKind === 'bool' || compareKind === 'enum' ? compareKind : kind;
    let curY = area.y0;
    for (const band of discreteBands) {
      const primaryH = BAND_HEIGHT - 4;
      if (band.series) {
        drawStateBand(
          c,
          svg,
          mergeEqual(holdSegments(band.series, band.end, band.gap)),
          scale,
          curY,
          primaryH,
          band.cls,
          kind,
          info,
          band.cls === 'sent' ? marked : new Set(),
          condMarked,
          discreteReservedBoxes,
        );
      }
      if (cm && band.compareSeries) {
        const ghostY = band.series ? curY + primaryH + 1 : curY;
        drawGhostStateStrip(
          svg,
          band.compareSeries,
          band.compareEnd,
          band.compareGap,
          cm.recordedTo,
          scale,
          ghostY,
          5,
          band.cls,
          ghostDiscreteKind,
        );
      }
      curY += band.slotHeight;
    }
    drawBandsState(c, svg, v, scale, area, info, discreteReservedBoxes);
    drawMarks(c, svg, v, scale, yOfMark, area, m);
  }
  if (
    !v.written &&
    !v.sampled &&
    !(compareV && (compareV.written || compareV.sampled)) &&
    !v.notes.length
  ) {
    s('text', { class: 'empty-label', x: 6, y: height / 2 + 4, text: c.t('lane.noValues') }, svg);
  }
  commonFront(svg, m, scale, height, c.options.divergenceAt);
  return lane;
}

function drawLines(
  c: TimelineContext,
  svg: SVGElement,
  m: TimelineModel,
  v: VariableModel,
  scale: Scale,
): void {
  for (const l of v.lines) {
    if (!isNum(l.from_ms)) continue;
    const known = knows(KNOWN.lineKind, l.kind);
    const x0 = scale.x(l.from_ms);
    const text = lineTitle(l, m.tl.scenario?.file ?? null, c.t);
    const g = tooltip(s('g', { class: `line-mark line-${known ? l.kind : 'unknown'}` }, svg), text);
    if (!known) {
      s('line', { x1: x0, x2: x0, y1: 1, y2: STRIP_HEIGHT - 2 }, g);
      if (isNum(l.to_ms))
        s('line', { x1: scale.x(l.to_ms), x2: scale.x(l.to_ms), y1: 1, y2: STRIP_HEIGHT - 2 }, g);
      continue;
    }
    if (l.kind === 'set') {
      s('path', { d: `M${x0} 2 l4 4 l-4 4 l-4 -4 z` }, g);
      continue;
    }
    const end =
      l.kind === 'dither' ? (l.until ?? m.domain[1]) : isNum(l.to_ms) ? l.to_ms : l.from_ms;
    if (l.kind === 'dither' && !l.shape) {
      s('path', { d: `M${x0 - 3} 3 l6 6 m0 -6 l-6 6` }, g);
      continue;
    }
    const x1 = scale.x(end);
    s('rect', { x: x0, y: 2, width: Math.max(2, x1 - x0), height: STRIP_HEIGHT - 5, rx: 2 }, g);
    const label =
      l.shape && typeof l.shape.type === 'string'
        ? `${l.kind === 'dither' ? 'dither ' : ''}${l.shape.type}`
        : l.kind;
    if (x1 - x0 > label.length * 6 + 6)
      s('text', { x: Math.max(x0, 0) + 3, y: STRIP_HEIGHT - 4, text: label }, g);
  }
}

/** The title of a segment of a series, by its state (the same words as the read-out and the writes table). */
const STATE_TITLES: Record<string, string> = {
  'not-applied': 'state.notApplied',
  'not-known': 'state.notKnown',
  held: 'state.held',
};

function clippedCompareSegments(
  series: SeriesModel,
  end: number | null,
  gap: SeriesGap | undefined,
  recordedTo: number | null,
): HoldSegment[] {
  const segs = holdSegments(series, end, gap);
  const out: HoldSegment[] = [];
  for (const seg of segs) {
    if (seg.state === 'held') continue;
    if (isNum(recordedTo)) {
      if (seg.from > recordedTo) continue;
      if (seg.to > recordedTo) {
        out.push({ ...seg, to: recordedTo });
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}

function drawGhostNumberSeries(
  svg: SVGElement,
  series: SeriesModel,
  end: number | null,
  gap: SeriesGap | undefined,
  recordedTo: number | null,
  scale: Scale,
  y: (val: number) => number,
  cls: 'sent' | 'seen',
): void {
  const shown = decimate(clippedCompareSegments(series, end, gap, recordedTo), scale);
  const parts: string[] = [];
  let prev: { x: number; y: number; to: number } | null = null;
  for (const seg of shown) {
    if (!isNum(seg.v) || (gap && seg.from >= gap.from && seg.from < gap.before)) {
      prev = null;
      continue;
    }
    const x0 = scale.x(seg.from);
    const x1 = scale.x(seg.to);
    let d = '';
    if (prev && Math.abs(prev.to - seg.from) <= 1e-9 && Math.abs(prev.x - x0) < 0.5) {
      d += `M${x0} ${prev.y}L${x0} ${y(seg.v)}`;
    }
    if (seg.min !== seg.max && isNum(seg.min) && isNum(seg.max)) {
      d += `M${x0} ${y(seg.min)}L${x0} ${y(seg.max)}`;
    }
    d += `M${x0} ${y(seg.v)}L${Math.max(x1, x0 + 0.5)} ${y(seg.v)}`;
    parts.push(d);
    prev = seg.state === 'alone' ? null : { x: x1, y: y(seg.v), to: seg.to };
  }
  if (parts.length) {
    s(
      'path',
      {
        class: `ghost-line ghost-${cls}`,
        d: parts.join(''),
        'stroke-dasharray': '4 3',
        'pointer-events': 'none',
        'aria-hidden': 'true',
      },
      svg,
    );
  }
}

function drawGhostStateStrip(
  svg: SVGElement,
  series: SeriesModel,
  end: number | null,
  gap: SeriesGap | undefined,
  recordedTo: number | null,
  scale: Scale,
  y: number,
  height: number,
  cls: 'sent' | 'seen',
  kind: 'bool' | 'enum',
): void {
  const segs = decimate(mergeEqual(clippedCompareSegments(series, end, gap, recordedTo)), scale);
  for (const seg of segs) {
    if (seg.v === undefined || (gap && seg.from >= gap.from && seg.from < gap.before)) continue;
    const x0 = Math.max(-1, scale.x(seg.from));
    const x1 = Math.min(scale.width + 1, scale.x(seg.to));
    const w = Math.max(seg.to === seg.from || unapplied(seg.state) ? 3 : 0.5, x1 - x0);
    let fillCls: string;
    if (seg.v === null) fillCls = 'null';
    else if (seg.min !== seg.max) fillCls = 'mixed';
    else if (kind === 'bool') fillCls = seg.v ? 'true' : 'false';
    else fillCls = `e${Math.abs(Number(seg.v)) % 3}`;
    s(
      'rect',
      {
        class: `state ghost-state ghost-${cls} v-${fillCls}`,
        x: x0,
        y,
        width: w,
        height,
        'pointer-events': 'none',
        'aria-hidden': 'true',
      },
      svg,
    );
  }
}

function drawNumberSeries(
  c: TimelineContext,
  svg: SVGElement,
  segs: readonly HoldSegment[],
  scale: Scale,
  y: (val: number) => number,
  cls: string,
): void {
  const stateTitle = (st: string) => c.t(STATE_TITLES[st]);
  const shown = decimate(segs, scale);
  const groups: Record<string, string[]> = {
    main: [],
    'not-applied': [],
    'not-known': [],
    held: [],
  };
  let prev: { key: string; x: number; y: number; to: number } | null = null;
  for (const seg of shown) {
    const key = Object.prototype.hasOwnProperty.call(groups, seg.state) ? seg.state : 'main';
    if (!isNum(seg.v)) {
      prev = null;
      continue;
    }
    const x0 = scale.x(seg.from);
    const x1 = scale.x(seg.to);
    let d = '';
    if (
      prev &&
      prev.key === key &&
      Math.abs(prev.to - seg.from) <= 1e-9 &&
      Math.abs(prev.x - x0) < 0.5
    )
      d += `M${x0} ${prev.y}L${x0} ${y(seg.v)}`;
    if (seg.min !== seg.max && isNum(seg.min) && isNum(seg.max))
      d += `M${x0} ${y(seg.min)}L${x0} ${y(seg.max)}`;
    d += `M${x0} ${y(seg.v)}L${Math.max(x1, x0 + 0.5)} ${y(seg.v)}`;
    groups[key].push(d);
    prev = seg.state === 'alone' ? null : { key, x: x1, y: y(seg.v), to: seg.to };
    if (seg.state === 'alone' || unapplied(seg.state)) {
      const pt = s(
        'circle',
        { class: `pt ${cls} ${seg.state}`, cx: x0, cy: y(seg.v), r: 2.5 },
        svg,
      );
      if (unapplied(seg.state))
        tooltip(
          pt,
          c.t('state.at', {
            title: stateTitle(seg.state),
            value: fmtValue(seg.v),
            at: fmtMs(seg.from),
          }),
        );
    }
  }
  if (groups['main'].length) s('path', { class: `series ${cls}`, d: groups['main'].join('') }, svg);
  for (const key of ['held', 'not-applied', 'not-known']) {
    if (groups[key].length)
      tooltip(
        s('path', { class: `series ${cls} ${key}`, d: groups[key].join('') }, svg),
        stateTitle(key),
      );
  }
}

function drawBase(
  svg: SVGElement,
  segs: readonly HoldSegment[],
  scale: Scale,
  y: (val: number) => number,
): void {
  const d = decimate(segs, scale)
    .filter((seg) => isNum(seg.base) && seg.state !== 'held')
    .map(
      (seg) =>
        `M${scale.x(seg.from)} ${y(seg.base as number)}L${Math.max(scale.x(seg.to), scale.x(seg.from) + 0.5)} ${y(seg.base as number)}`,
    )
    .join('');
  if (d) s('path', { class: 'series base', d }, svg);
}

function drawStateBand(
  c: TimelineContext,
  svg: SVGElement,
  segs: readonly HoldSegment[],
  scale: Scale,
  y0: number,
  height: number,
  cls: string,
  kind: 'bool' | 'enum',
  info: RawVariable,
  marked: Set<number | null>,
  condMarked: Set<number | null>,
  reservedBoxes: readonly LabelBox[] = [],
): void {
  const stateTitle = (st: string) => c.t(STATE_TITLES[st]);
  let before: { from: number; y: number; x1: number } | null = null;
  for (const { seg, y, height: rh } of stateBandLayout(decimate(segs, scale), y0, height)) {
    // A value that is not of the variable's type is not drawn (the lane's note names it).
    if (seg.v === undefined) continue;
    let x0 = Math.max(-1, scale.x(seg.from));
    // Points of one time (a write sent after one that was refused) go side by side in the order sent, so that
    // a later one does not cover the one before, and past the mark of a failed write at that time (10 px wide).
    if (before && before.y === y && before.from === seg.from)
      x0 = Math.max(x0, before.x1, marked.has(seg.from) ? scale.x(seg.from) + 6 : -Infinity);
    const x1 = Math.min(scale.width + 1, scale.x(seg.to));
    // A point at the end of the record (or alone in a gap) still gets a visible width.
    const w = Math.max(seg.to === seg.from || unapplied(seg.state) ? 3 : 0.5, x1 - x0);
    before = { from: seg.from, y, x1: x0 + w };
    let fillCls: string;
    if (seg.v === null) fillCls = 'null';
    else if (seg.min !== seg.max) fillCls = 'mixed';
    else if (kind === 'bool') fillCls = seg.v ? 'true' : 'false';
    else fillCls = `e${Math.abs(Number(seg.v)) % 3}`;
    const r = s(
      'rect',
      { class: `state ${cls} ${seg.state} v-${fillCls}`, x: x0, y, width: w, height: rh },
      svg,
    );
    const value = fmtValue(seg.v, info);
    tooltip(
      r,
      seg.state === 'held'
        ? c.t('state.fromTo', {
            title: stateTitle('held'),
            value,
            from: fmtMs(seg.from),
            to: fmtMs(seg.to),
          })
        : unapplied(seg.state)
          ? c.t('state.at', { title: stateTitle(seg.state), value, at: fmtMs(seg.from) })
          : c.t('state.from', { value, from: fmtMs(seg.from) }),
    );
    if (seg.state === 'held' || (unapplied(seg.state) && marked.has(seg.from))) continue;
    const textVal = fillCls === 'mixed' ? '…' : value;
    const name =
      kind === 'enum' && info && Array.isArray(info.items)
        ? (info.items.find((i) => i && i.value === seg.v)?.name ?? textVal)
        : textVal;
    const suffixMap: Record<string, string> = {
      'not-applied': c.t('state.notAppliedSuffix'),
      'not-known': c.t('state.notKnownSuffix'),
    };
    const said = suffixMap[seg.state];
    const label = said && w > (name + said).length * 6.5 + 6 ? name + said : name;
    if (w > label.length * 6.5 + 6) {
      const segVisX0 = Math.max(x0, 0);
      const segVisX1 = Math.min(x0 + w, scale.width);
      const labelW = Math.max(label.length * 6.5, estimateTextWidth(label));
      const baseY = y + rh - 6;
      const lx = placeDiscreteLabelX(
        segVisX0,
        segVisX1,
        labelW,
        baseY - 11,
        baseY + 3,
        reservedBoxes,
      );
      if (lx !== null) {
        s(
          'text',
          {
            class: `state-label ${seg.state}`,
            x: lx,
            y: baseY,
            text: label,
          },
          svg,
        );
      }
    } else if (
      seg.from === seg.to &&
      !unapplied(seg.state) &&
      seg.state !== 'alone' &&
      x0 >= 0 &&
      x0 <= scale.width
    ) {
      // End-edge transition (e.g. bool/enum flips at recorded_to_ms): draw a crisp marker;
      // suppress the duplicate black label if a failure condition mark already labels this timestamp.
      s('line', { class: 'state-edge-tick', x1: x0, x2: x0, y1: y, y2: y + rh }, svg);
      if (!condMarked || !condMarked.has(seg.from)) {
        const edgeText = `→ ${name}`;
        const edgeW = estimateTextWidth(edgeText) + 6;
        const placeLeft = x0 + edgeW + 4 > scale.width;
        const baseY = y + rh - 5;
        const ex0 = placeLeft ? x0 - 4 - edgeW : x0 + 4;
        const edgeBox: LabelBox = {
          x0: ex0 - 2,
          y0: baseY - 11,
          x1: ex0 + Math.ceil(edgeW * 1.12) + 2,
          y1: baseY + 3,
        };
        if (!reservedBoxes.some((rb) => boxesOverlap(edgeBox, rb))) {
          s(
            'text',
            {
              class: 'state-edge-label',
              x: placeLeft ? x0 - 4 : x0 + 4,
              y: baseY,
              'text-anchor': placeLeft ? 'end' : 'start',
              text: edgeText,
            },
            svg,
          );
        }
      }
    }
  }
}

/** Green for a condition that held, red for the one that failed; grey when its step was not decided by it. */
function bandClass(b: WatchBand): string {
  return b.failed ? 'bad' : b.status === 'passed' ? 'ok' : 'neutral';
}

function bandTitle(c: TimelineContext, b: WatchBand, info: RawVariable): string {
  const range =
    b.mode === 'at'
      ? c.t('band.at', { at: fmtMs(b.from) })
      : c.t('band.range', { from: fmtMs(b.from), to: fmtMs(b.until) });
  const limit =
    b.limit !== null && b.limit !== b.to ? c.t('band.limit', { limit: fmtMs(b.limit) }) : '';
  const result = b.failed
    ? c.t('band.didNotHold')
    : b.status === 'passed'
      ? c.t('band.held')
      : c.t('band.stepStatus', { status: c.statusWord(b.status) });
  return c.t(b.combinator === 'any' ? 'band.titleAny' : 'band.title', {
    step: b.step,
    mode: b.mode,
    compare: conditionText(b.compare, b.availability, info, c.t, b.transition),
    range,
    limit,
    result,
  });
}

interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return a.x0 < b.x1 + 2 && a.x1 + 2 > b.x0 && a.y0 < b.y1 + 1 && a.y1 + 1 > b.y0;
}

/**
 * Picks a horizontal start x for a discrete-lane text label inside `[visX0, visX1]` that avoids
 * `reservedBoxes` (e.g. NG diff badges and failure circles). Prefers `visX0 + 3`; shifts past
 * colliding obstacles when room remains inside the segment/band, or returns `null` to suppress.
 */
function placeDiscreteLabelX(
  visX0: number,
  visX1: number,
  textW: number,
  y0: number,
  y1: number,
  reservedBoxes: readonly LabelBox[],
): number | null {
  const defaultX = visX0 + 3;
  if (!reservedBoxes.length) return defaultX;
  const boxW = Math.ceil(textW * 1.12) + 4;
  const makeBox = (lx: number): LabelBox => ({ x0: lx - 2, y0, x1: lx + boxW, y1 });
  const fitsFree = (lx: number) => !reservedBoxes.some((rb) => boxesOverlap(makeBox(lx), rb));
  if (fitsFree(defaultX)) return defaultX;
  const maxRight = visX1 - boxW - 2;
  const candidates: number[] = [];
  const sorted = [...reservedBoxes].sort((a, b) => a.x0 - b.x0);
  for (const rb of sorted) candidates.push(rb.x1 + 5);
  candidates.push(maxRight);
  for (const rb of sorted) candidates.push(rb.x0 - boxW - 5);
  for (const cx of candidates) {
    if (cx < defaultX || cx > maxRight) continue;
    if (fitsFree(cx)) return cx;
  }
  return null;
}

function drawBandsNumber(
  c: TimelineContext,
  svg: SVGElement,
  v: VariableModel,
  scale: Scale,
  y: (val: number) => number,
  area: { y0: number; y1: number },
  lo: number,
  hi: number,
  rangeBoxes: readonly LabelBox[] = [],
  reservedBoxes: readonly LabelBox[] = [],
): void {
  const clampY = (val: number) => y(Math.min(hi, Math.max(lo, val)));
  const placedBoxes: LabelBox[] = [...rangeBoxes, ...reservedBoxes];
  for (const b of v.bands) {
    const bandEnd = b.limit !== null ? Math.max(b.to, b.limit) : b.to;
    if (bandEnd < scale.t0 || b.from > scale.t1) continue;
    const x0 = scale.x(b.from);
    const x1 = Math.max(scale.x(b.to), x0 + 3);
    const g = tooltip(s('g', { class: `band ${bandClass(b)}` }, svg), bandTitle(c, b, v.info));
    const slices = Array.isArray(b.slices) ? b.slices : [];
    let labelAnchorY: number | null = null;
    for (const sl of slices) {
      if (sl.discrete || sl.to < scale.t0 || sl.from > scale.t1) continue;
      const sx0 = scale.x(sl.from);
      const minW = sl.to === sl.from || slices.length === 1 ? 3 : 0.5;
      const sx1 = Math.max(scale.x(sl.to), sx0 + minW);
      const target = b.dynamic
        ? tooltip(
            s('g', { class: 'band-slice' }, g),
            c.t('band.sliceRange', {
              compare: compareText(sl.resolved, v.info, c.t),
              from: fmtMs(sl.from),
              to: fmtMs(sl.to),
            }),
          )
        : g;
      if (sl.hasBound) {
        let top: number;
        let bottom: number;
        if (sl.lo === sl.hi) {
          const cy = clampY(sl.lo);
          [top, bottom] = [cy - 2, cy + 2];
        } else {
          top = sl.hi === Infinity ? area.y0 : clampY(sl.hi);
          bottom = sl.lo === -Infinity ? area.y1 : clampY(sl.lo);
        }
        s(
          'rect',
          {
            class: 'allowed',
            x: sx0,
            y: top,
            width: sx1 - sx0,
            height: Math.max(2, bottom - top),
          },
          target,
        );
      }
      const drawn = new Set<string>();
      const drawLine = (val: number, ne: boolean) => {
        const key = `${ne ? 'ne' : 'th'}:${val}`;
        if (drawn.has(key)) return;
        drawn.add(key);
        const ty = clampY(val);
        if (labelAnchorY === null) labelAnchorY = ty;
        s(
          'line',
          { class: `threshold${ne ? ' ne' : ''}`, x1: sx0, x2: sx1, y1: ty, y2: ty },
          target,
        );
      };
      for (const r of sl.resolved) {
        if (!isNum(r.value)) continue;
        if (r.op === 'ne') drawLine(r.value, true);
        else if (r.op === 'eq') drawLine(r.value, false);
        else if (r.op === 'near') {
          if (r.value >= sl.lo && r.value <= sl.hi) drawLine(r.value, false);
        } else if (r.op === 'ge' || r.op === 'gt') {
          if (r.value === sl.lo) drawLine(sl.lo, false);
        } else if (r.op === 'le' || r.op === 'lt') {
          if (r.value === sl.hi) drawLine(sl.hi, false);
        }
      }
      if (sl.hasBound && sl.lo !== sl.hi) {
        for (const boundVal of [sl.lo, sl.hi]) {
          if (!isNum(boundVal) || drawn.has(`th:${boundVal}`)) continue;
          const by = clampY(boundVal);
          s('line', { class: 'threshold-bound', x1: sx0, x2: sx1, y1: by, y2: by }, target);
        }
      }
    }
    if (b.limit !== null && b.limit > b.to) {
      const xl = scale.x(b.limit);
      const limitVal = isNum(b.limitValue)
        ? b.limitValue
        : isNum(b.compare[0] && b.compare[0].value)
          ? (b.compare[0].value as number)
          : null;
      const ty = limitVal !== null ? clampY(limitVal) : (area.y0 + area.y1) / 2;
      if (labelAnchorY === null) labelAnchorY = ty;
      s('line', { class: 'threshold limit', x1, x2: xl, y1: ty, y2: ty }, g);
    }

    // Place a legible expect label pill on the band (outside .band-slice so slice titles stay exact).
    const visX0 = Math.max(0, x0);
    const visX1 = Math.min(scale.width, x1);
    const coveredByNgBadge =
      b.failed &&
      visX1 - visX0 < 48 &&
      v.marks.some(
        (mk) =>
          mk.kind === 'condition' && isNum(mk.at) && mk.at >= b.from - 1e-6 && mk.at <= b.to + 1e-6,
      );
    const compareStr = conditionText(b.compare, b.availability, v.info, c.t, b.transition);
    if (!coveredByNgBadge && compareStr && visX1 > 0 && visX0 < scale.width) {
      const fullLabel = c.t(b.combinator === 'any' ? 'band.expectAny' : 'band.expect', {
        compare: compareStr,
      });
      const maxLabelPx = Math.max(48, Math.min(220, scale.width - 16));
      const label = truncateLabel(fullLabel, maxLabelPx);
      const pillH = 14;
      const pillW = Math.min(scale.width - 8, Math.ceil(estimateTextWidth(label) + 10));
      const anchorY = labelAnchorY ?? (area.y0 + area.y1) / 2;
      const clampYBox = (topY: number) =>
        Math.min(Math.max(area.y0 + 1, topY), Math.max(area.y0 + 1, area.y1 - pillH - 1));
      const candidateYs: number[] = [clampYBox(anchorY - pillH - 3), clampYBox(anchorY + 3)];
      for (const rb of reservedBoxes) {
        candidateYs.push(clampYBox(rb.y1 + 2), clampYBox(rb.y0 - pillH - 2));
      }
      candidateYs.push(area.y0 + 1, clampYBox(area.y1 - pillH - 1));
      const baseLeft =
        visX0 + 4 + pillW <= scale.width - 4
          ? Math.max(4, visX0 + 4)
          : Math.max(4, Math.min(visX1, scale.width - 4) - pillW);
      let chosenBox: LabelBox | null = null;
      for (const cy of candidateYs) {
        let lx = baseLeft;
        let box: LabelBox = { x0: lx, y0: cy, x1: lx + pillW, y1: cy + pillH };
        // Nudge past y-axis range labels on the left edge when they collide.
        for (const rb of rangeBoxes) {
          if (boxesOverlap(box, rb)) {
            lx = Math.min(Math.max(4, scale.width - pillW - 4), rb.x1 + 4);
            box = { x0: lx, y0: cy, x1: lx + pillW, y1: cy + pillH };
          }
        }
        if (!placedBoxes.some((pb) => boxesOverlap(box, pb))) {
          chosenBox = box;
          break;
        }
      }
      if (chosenBox) {
        placedBoxes.push(chosenBox);
        const tag = s('g', { class: 'expect-tag' }, g);
        s(
          'rect',
          {
            class: 'expect-label-bg',
            x: chosenBox.x0,
            y: chosenBox.y0,
            width: chosenBox.x1 - chosenBox.x0,
            height: pillH,
            rx: 3,
          },
          tag,
        );
        s(
          'text',
          {
            class: 'expect-label',
            x: chosenBox.x0 + 5,
            y: chosenBox.y0 + pillH - 3.5,
            text: label,
          },
          tag,
        );
      }
    }
  }
}

function drawBandsState(
  c: TimelineContext,
  svg: SVGElement,
  v: VariableModel,
  scale: Scale,
  area: { y0: number; y1: number },
  info: RawVariable,
  reservedBoxes: readonly LabelBox[] = [],
): void {
  const placedBoxes: LabelBox[] = [...reservedBoxes];
  for (const b of v.bands) {
    if (b.to < scale.t0 || b.from > scale.t1) continue;
    const g = tooltip(s('g', { class: `band ${bandClass(b)}` }, svg), bandTitle(c, b, info));
    const slices = Array.isArray(b.slices) ? b.slices : [];
    if (!b.dynamic) {
      if (!slices.length && !b.availability && !b.transition) continue;
      const x0 = scale.x(b.from);
      const x1 = Math.max(scale.x(b.to), x0 + 3);
      s(
        'rect',
        {
          class: 'expect-box',
          x: x0,
          y: area.y0 - 2,
          width: x1 - x0,
          height: area.y1 - area.y0 + 4,
        },
        g,
      );
      const visX0 = Math.max(0, x0);
      const visX1 = Math.min(scale.width, x1);
      const textVal = c.t(b.combinator === 'any' ? 'band.expectAny' : 'band.expect', {
        compare: conditionText(b.compare, b.availability, info, c.t, b.transition),
      });
      const textW = estimateTextWidth(textVal);
      if (visX1 - visX0 > textW + 6) {
        const lx = placeDiscreteLabelX(visX0, visX1, textW, area.y1 - 12, area.y1 + 2, placedBoxes);
        if (lx !== null) {
          placedBoxes.push({
            x0: lx - 2,
            y0: area.y1 - 12,
            x1: lx + Math.ceil(textW * 1.12) + 4,
            y1: area.y1 + 2,
          });
          s('text', { class: 'expect-label', x: lx, y: area.y1 - 1, text: textVal }, g);
        }
      }
      continue;
    }
    for (const sl of slices) {
      if (sl.to < scale.t0 || sl.from > scale.t1) continue;
      const sx0 = scale.x(sl.from);
      const minW = sl.to === sl.from || slices.length === 1 ? 3 : 1;
      const sx1 = Math.max(scale.x(sl.to), sx0 + minW);
      const resolvedText = compareText(sl.resolved, info, c.t);
      const sg = tooltip(
        s('g', { class: 'band-slice' }, g),
        c.t('band.sliceRange', {
          compare: resolvedText,
          from: fmtMs(sl.from),
          to: fmtMs(sl.to),
        }),
      );
      s(
        'rect',
        {
          class: 'expect-box dynamic',
          x: sx0,
          y: area.y0 - 2,
          width: sx1 - sx0,
          height: area.y1 - area.y0 + 4,
        },
        sg,
      );
      const visSx0 = Math.max(0, sx0);
      const visSx1 = Math.min(scale.width, sx1);
      const visW = visSx1 - visSx0;
      const label = c.t(b.combinator === 'any' ? 'band.expectAny' : 'band.expect', {
        compare: resolvedText,
      });
      const candidates: [string, number][] = [
        [label, estimateTextWidth(label)],
        [resolvedText, estimateTextWidth(resolvedText)],
      ];
      for (const [textVal, textW] of candidates) {
        if (visW <= textW + 6) continue;
        const lx = placeDiscreteLabelX(
          visSx0,
          visSx1,
          textW,
          area.y1 - 12,
          area.y1 + 2,
          placedBoxes,
        );
        if (lx !== null) {
          placedBoxes.push({
            x0: lx - 2,
            y0: area.y1 - 12,
            x1: lx + Math.ceil(textW * 1.12) + 4,
            y1: area.y1 + 2,
          });
          s('text', { class: 'expect-label', x: lx, y: area.y1 - 1, text: textVal }, sg);
          break;
        }
      }
    }
  }
}

function expectedForConditionMark(
  c: TimelineContext,
  v: VariableModel,
  at: number,
  value: ScalarValue,
  m?: TimelineModel,
): string | null {
  const failedBand =
    v.bands.find((b) => b.failed && at >= b.from - 1e-6 && at <= b.to + 1e-6) ??
    v.bands.find((b) => b.failed);
  if (failedBand) {
    if (failedBand.combinator === 'any') {
      const anyBands = v.bands.filter(
        (b) =>
          b.failed &&
          b.combinator === 'any' &&
          b.step === failedBand.step &&
          at >= b.from - 1e-6 &&
          at <= b.to + 1e-6,
      );
      const group =
        anyBands.length > 0
          ? anyBands
          : v.bands.filter((b) => b.failed && b.combinator === 'any' && b.step === failedBand.step);
      const branchTexts: string[] = [];
      for (const gb of group) {
        const gsl = activeBandSlice(gb, at);
        const txt =
          gb.dynamic && gsl
            ? conditionText(gsl.resolved, gb.availability, v.info, c.t)
            : conditionText(gb.compare, gb.availability, v.info, c.t);
        if (txt) branchTexts.push(txt);
      }
      if (branchTexts.length > 0) {
        return c.t('compare.any', { expected: branchTexts.join(c.t('compare.or')) });
      }
    }
    const sl = activeBandSlice(failedBand, at);
    if (failedBand.dynamic && sl) {
      const resolved = conditionText(sl.resolved, failedBand.availability, v.info, c.t);
      if (resolved) return resolved;
    }
    const raw = conditionText(failedBand.compare, failedBand.availability, v.info, c.t);
    if (raw) return raw;
  }
  const fConds = m?.failure?.conditions;
  if (Array.isArray(fConds)) {
    const stepWatch = m?.failure?.step?.watch;
    const isAny =
      stepWatch !== null &&
      typeof stepWatch === 'object' &&
      !Array.isArray(stepWatch) &&
      stepWatch.combinator === 'any';
    if (isAny) {
      const matches = fConds.filter(
        (fc) =>
          fc.variable === v.name &&
          (fc.sampleMs ?? fc.availabilityMs ?? m?.failure?.at) === at &&
          Object.is(fc.value, value) &&
          fc.compare,
      );
      const group =
        matches.length > 0 ? matches : fConds.filter((fc) => fc.variable === v.name && fc.compare);
      const branchTexts = group.map((fc) => fc.compare).filter((s): s is string => Boolean(s));
      if (branchTexts.length > 0) {
        return c.t('compare.any', { expected: branchTexts.join(c.t('compare.or')) });
      }
    }
    const match =
      fConds.find(
        (fc) =>
          fc.variable === v.name &&
          (fc.sampleMs ?? fc.availabilityMs ?? m?.failure?.at) === at &&
          Object.is(fc.value, value) &&
          fc.compare,
      ) ?? fConds.find((fc) => fc.variable === v.name && fc.compare);
    if (match?.compare) return match.compare;
  }
  return null;
}

interface NgBadgeLayout {
  badgeText: string;
  badgeW: number;
  badgeH: number;
  bx: number;
  by: number;
  endEdgeFlip: boolean;
  box: LabelBox;
}

function layoutNgBadge(
  c: TimelineContext,
  v: VariableModel,
  mk: ConditionMark,
  scale: Scale,
  yOf: (val: ScalarValue) => number,
  area: { y0: number; y1: number },
  discrete: boolean,
  m?: TimelineModel,
): NgBadgeLayout | null {
  if (!isNum(mk.at) || mk.at < scale.t0 || mk.at > scale.t1) return null;
  const x = scale.x(mk.at);
  const cy = yOf(mk.value);
  const endEdgeFlip = Boolean(
    discrete &&
    m &&
    m.recordedTo === mk.at &&
    v.sampled &&
    v.sampled.t.length > 0 &&
    v.sampled.t[v.sampled.t.length - 1] === mk.at,
  );
  const baseLabel = mk.text === null ? c.t('mark.noValue') : mk.text;
  const actualLabel = endEdgeFlip && mk.text !== null ? `→ ${baseLabel}` : baseLabel;
  const expected = expectedForConditionMark(c, v, mk.at, mk.value, m);
  if (!expected) return null;

  const rawBadge = c.t('mark.ngDiff', { expected, actual: actualLabel });
  const rightRoom = Math.max(0, scale.width - x - 11);
  const leftRoom = Math.max(0, x - 11);
  const fullW = Math.ceil(estimateTextWidth(rawBadge) + 12);
  const placeRight = fullW <= rightRoom || (fullW > leftRoom && rightRoom >= leftRoom);
  const sideRoom = Math.floor(placeRight ? rightRoom : leftRoom);
  const availBadgeW = Math.max(20, Math.min(scale.width - 4, sideRoom));
  const rawTextW = estimateTextWidth(rawBadge);
  const maxBadgeTextPx =
    rawTextW <= availBadgeW - 12 ? availBadgeW - 12 : Math.max(8, availBadgeW - 16);
  const badgeText = truncateLabel(rawBadge, maxBadgeTextPx);
  const badgeW = Math.min(availBadgeW, Math.ceil(estimateTextWidth(badgeText) + 12));
  const badgeH = 16;
  const bx = placeRight
    ? Math.max(2, Math.min(scale.width - badgeW - 2, x + 9))
    : Math.max(2, Math.min(scale.width - badgeW - 2, x - 9 - badgeW));
  const preferredTop = cy - badgeH - 4;
  const by =
    preferredTop >= area.y0
      ? preferredTop
      : Math.min(Math.max(area.y0, cy + 6), Math.max(area.y0, area.y1 - badgeH));
  return {
    badgeText,
    badgeW,
    badgeH,
    bx,
    by,
    endEdgeFlip,
    box: { x0: bx, y0: by, x1: bx + badgeW, y1: by + badgeH },
  };
}

function collectNgBadgeBoxes(
  c: TimelineContext,
  v: VariableModel,
  scale: Scale,
  yOf: (val: ScalarValue) => number,
  area: { y0: number; y1: number },
  m?: TimelineModel,
): LabelBox[] {
  const discrete = laneKind(v) !== 'number';
  const boxes: LabelBox[] = [];
  for (const mk of v.marks) {
    if (mk.kind !== 'condition') continue;
    const layout = layoutNgBadge(c, v, mk, scale, yOf, area, discrete, m);
    if (layout) boxes.push(layout.box);
  }
  return boxes;
}

function drawMarks(
  c: TimelineContext,
  svg: SVGElement,
  v: VariableModel,
  scale: Scale,
  yOf: (val: ScalarValue) => number,
  area: { y0: number; y1: number },
  m?: TimelineModel,
): void {
  const discrete = laneKind(v) !== 'number';
  for (const mk of v.marks) {
    if (!isNum(mk.at) || mk.at < scale.t0 || mk.at > scale.t1) continue;
    const x = scale.x(mk.at);
    const cy = yOf(mk.value);
    if (mk.kind === 'condition') {
      const g = tooltip(
        s('g', { class: 'mark bad' }, svg),
        mk.text === null
          ? c.t('mark.noValueAt', { at: fmtMs(mk.at) })
          : c.t('mark.was', { value: mk.text, at: fmtMs(mk.at) }),
      );
      s('circle', { cx: x, cy, r: 5 }, g);
      const ngLayout = layoutNgBadge(c, v, mk, scale, yOf, area, discrete, m);
      if (ngLayout) {
        const badge = s('g', { class: 'ng-diff-badge', 'data-testid': 'ng-diff-badge' }, g);
        s(
          'rect',
          {
            class: 'ng-diff-bg',
            x: ngLayout.bx,
            y: ngLayout.by,
            width: ngLayout.badgeW,
            height: ngLayout.badgeH,
            rx: 3,
          },
          badge,
        );
        s(
          'text',
          {
            class: `ng-diff-text${ngLayout.endEdgeFlip ? ' state-edge-label' : ''}`,
            x: ngLayout.bx + 6,
            y: ngLayout.by + ngLayout.badgeH - 4,
            text: ngLayout.badgeText,
          },
          badge,
        );
      } else {
        const endEdgeFlip = Boolean(
          discrete &&
          m &&
          m.recordedTo === mk.at &&
          v.sampled &&
          v.sampled.t.length > 0 &&
          v.sampled.t[v.sampled.t.length - 1] === mk.at,
        );
        const baseLabel = mk.text === null ? c.t('mark.noValue') : mk.text;
        const actualLabel = endEdgeFlip && mk.text !== null ? `→ ${baseLabel}` : baseLabel;
        const left = x + estimateTextWidth(actualLabel) + 12 > scale.width;
        s(
          'text',
          {
            class: endEdgeFlip ? 'state-edge-label' : null,
            x: left ? x - 8 : x + 8,
            y: Math.max(area.y0 + 10, cy - 4),
            'text-anchor': left ? 'end' : 'start',
            text: actualLabel,
          },
          g,
        );
      }
    } else if (mk.kind === 'compared') {
      const g = tooltip(
        s('g', { class: 'mark bad compared' }, svg),
        mk.text === null
          ? c.t('mark.comparedNoValueAt', { at: fmtMs(mk.at), variable: mk.against ?? '?' })
          : c.t('mark.comparedWas', {
              value: mk.text,
              at: fmtMs(mk.at),
              variable: mk.against ?? '?',
            }),
      );
      s('path', { d: `M${x} ${cy - 6} l6 6 l-6 6 l-6 -6 z` }, g);
      const label = mk.text === null ? c.t('mark.noValue') : mk.text;
      const left = x + label.length * 6.5 + 10 > scale.width;
      s(
        'text',
        {
          x: left ? x - 9 : x + 9,
          y: Math.max(area.y0 + 10, cy - 4),
          'text-anchor': left ? 'end' : 'start',
          text: label,
        },
        g,
      );
    } else {
      const cls = mk.applied === true ? 'ok' : mk.applied === false ? 'bad' : 'warn';
      const word =
        mk.applied === true
          ? c.t('mark.applied')
          : mk.applied === false
            ? mk.sent === false
              ? c.t('mark.notSent')
              : c.t('mark.notApplied')
            : c.t('mark.notKnownWhether');
      const g = tooltip(
        s('g', { class: `mark write ${cls}${mk.cause ? ' cause' : ''}` }, svg),
        c.t('mark.write', {
          value: fmtValue(mk.value, v.info, true),
          at: fmtMs(mk.at),
          word,
          cause: mk.cause ? c.t('mark.cause') : '',
        }),
      );
      s('rect', { x: x - 5, y: cy - 5, width: 10, height: 10, rx: 2 }, g);
      s(
        'text',
        {
          class: 'glyph',
          x,
          y: cy + 4,
          'text-anchor': 'middle',
          text: mk.applied === true ? '✓' : mk.applied === false ? '✗' : '?',
        },
        g,
      );
      const label = c.t('mark.label', {
        value: fmtValue(mk.value, v.info),
        word: mk.applied === null ? c.t('mark.notKnown') : word,
      });
      const left = x + label.length * 6.5 + 10 > scale.width;
      s(
        'text',
        {
          x: left ? x - 9 : x + 9,
          y: Math.max(area.y0 + 10, cy - 6),
          'text-anchor': left ? 'end' : 'start',
          text: label,
        },
        g,
      );
    }
  }
}
