import { expectedAt } from './bands.ts';
import { effectiveDomain } from './context.ts';
import type { TimelineContext } from './context.ts';
import { h, s } from './dom.ts';
import {
  renderCanFramesChrome,
  renderCanFramesRows,
  renderEcuEventsChrome,
  renderEcuEventsRows,
  renderFaultsDrawer,
  syncCanFramesCursor,
  syncEcuEventsCursor,
  syncFaultsCursor,
} from './drawers.ts';
import { formatEventParticipant } from './events-can.ts';
import {
  callStackFrames,
  conditionText,
  fmtMs,
  stepDisplayLine,
  stepFile,
  stepTitle,
} from './format.ts';
import { faultDirectionWord, faultEndReasonWord, faultPlacementWord } from './i18n.ts';
import {
  compareReadoutText,
  failureJumpView,
  faultDirectionClass,
  faultDropsReadoutText,
  faultEffectiveText,
  faultPlacementClass,
  faultReadoutText,
  faultTargetLabel,
  isFaultActiveAt,
  makeScale,
  panView,
  readoutText,
  sameStartGroups,
  stepFocusView,
  stepViewFor,
  valueAt,
} from './layout.ts';
import { availabilityAt } from './reader.ts';
import {
  renderHeader,
  renderParticipants,
  renderSummary,
  renderTables,
  statusClass,
} from './summary-tables.ts';
import {
  faultNetworkKindBadge,
  isCanOpenableFault,
  isNum,
  isObject,
  nonEmptyString,
  parseNumber,
  stepFailureOf,
} from './types.ts';
import type {
  RawStep,
  TimelineModel,
  TimelineView,
  VehicleSilTimelineFault,
  VehicleSilTimelineFocusOptions,
} from './types.ts';
import {
  axisLane,
  clampLaneHeadWidth,
  effectiveLaneHeadWidth,
  eventsLane,
  faultsLane,
  laneHeadBounds,
  lanesToDraw,
  plotWidth,
  renderHiddenVars,
  stepLane,
  variableLane,
} from './waveform-svg.ts';

/** Per-instance guard preventing duplicate `opencan` dispatch when a browser fires `click` right after `pointerup`. */
const suppressedFaultClick = new WeakMap<TimelineContext, number | null>();

function suppressNextFaultClick(c: TimelineContext, faultIndex: number): void {
  suppressedFaultClick.set(c, faultIndex);
  queueMicrotask(() => {
    if (suppressedFaultClick.get(c) === faultIndex) suppressedFaultClick.set(c, null);
  });
}

/** The fault of an index, or undefined. */
export function faultOf(
  c: TimelineContext,
  index: number | null,
): VehicleSilTimelineFault | undefined {
  return c.state.model && index !== null
    ? c.state.model.faults.find((f) => f.index === index)
    : undefined;
}

/** Focuses the cursor at a fault's start time and dispatches `opencan` when the fault is CAN (or legacy unknown). */
export function activateFaultImpl(c: TimelineContext, faultIndex: number): boolean {
  const fault = faultOf(c, faultIndex);
  if (!fault) return false;
  const atMs = fault.effectiveStartMs ?? fault.requestedStartMs;
  pinCursorImpl(c, atMs, { faultIndex: fault.index });
  if (isCanOpenableFault(fault)) {
    c.emit(
      'opencan',
      {
        atMs,
        fault: { ...fault, dropCounts: { ...fault.dropCounts } },
      },
      true,
    );
  }
  return true;
}

/** The step of an index, or undefined. */
export function stepOf(c: TimelineContext, index: number | null): RawStep | undefined {
  return c.state.model ? c.state.model.steps.find((st) => st.index === index) : undefined;
}

/** Syncs selected row highlighting in the steps table. */
export function syncStepSelection(c: TimelineContext): void {
  for (const row of c.root.querySelectorAll('tr[data-step]')) {
    const htmlRow = row as HTMLElement;
    htmlRow.classList.toggle('selected', Number(htmlRow.dataset['step']) === c.state.step);
  }
}

/** Renders one step's details body (heading, call stack, watch conditions or text). */
export function renderStepBlock(
  c: TimelineContext,
  m: TimelineModel,
  step: RawStep,
  clickable: boolean,
): HTMLElement[] {
  const title = stepTitle(step, m.tl.scenario?.file ?? null, c.t);
  const stepName = nonEmptyString(step.name);
  const frames = callStackFrames(step.call_stack, m.tl.scenario?.file ?? null, c.t);
  const timings = c.t('step.times', {
    start: fmtMs(step.start_ms),
    decided: fmtMs(step.at_ms),
    end: fmtMs(step.end_ms),
  });
  const watch = step.watch;
  const conditions = Array.isArray(watch?.conditions)
    ? watch.conditions.filter((cond) => isObject(cond) && typeof cond.variable === 'string')
    : [];
  const isAny = watch?.combinator === 'any';
  const modes: Record<string, string> = isAny
    ? {
        once: 'step.matchAnyOnce',
        at: 'step.matchAnyAt',
        always: 'step.matchAnyThroughout',
        during: 'step.matchAnyThroughout',
      }
    : {
        once: 'step.matchOnce',
        at: 'step.matchAt',
        always: 'step.matchThroughout',
        during: 'step.matchThroughout',
      };
  const mode = watch && Object.hasOwn(modes, watch.mode) ? modes[watch.mode] : null;
  const titleEl = clickable
    ? h('button', {
        type: 'button',
        class: 'link',
        onclick: () => focusStepImpl(c, step.index, { preserveZoom: true }),
        text: title,
      })
    : h('strong', { text: title });
  return [
    h(
      'div',
      { class: clickable ? 'sim-item-head' : 'detail-heading' },
      titleEl,
      stepName ? h('span', { text: stepName }) : null,
      h('span', { class: 'muted', text: timings }),
    ),
    frames.length
      ? h(
          'div',
          { class: 'muted small', 'data-testid': 'step-call-stack' },
          `${c.t('failure.calledFrom')} ${frames.join(' → ')}`,
        )
      : null,
    conditions.length && watch
      ? h(
          'div',
          {},
          mode
            ? h('div', {
                text: c.t(mode, { from: fmtMs(watch.from_ms), to: fmtMs(watch.to_ms) }),
              })
            : null,
          h(
            'ul',
            {},
            conditions.map((cond) =>
              h(
                'li',
                {},
                h('code', { text: cond.variable }),
                ` ${conditionText(cond.compare, cond.availability, m.byName.get(cond.variable)?.info, c.t, cond.transition)}`,
              ),
            ),
          ),
        )
      : h('div', { text: step.text ?? '' }),
    step.message ? h('div', { class: 'message st-failed', text: step.message }) : null,
  ].filter((el): el is HTMLDivElement => el !== null);
}

/** A readable description of the step (and all simultaneous sibling steps), kept outside the plot. */
export function updateStepDetails(c: TimelineContext, preferred?: RawStep | null): void {
  const m = c.state.model;
  const panel = c.$('step-details');
  if (!panel) return;
  const step =
    preferred ??
    stepOf(c, c.state.step) ??
    m?.failure?.step ??
    m?.steps.find((st) => Array.isArray(st.watch?.conditions) && st.watch.conditions.length) ??
    m?.steps[0];
  panel.hidden = !step;
  if (!step || !m) return;
  const simGroups = m.simGroups ?? sameStartGroups(m.steps);
  const siblings = isNum(step.start_ms) ? simGroups.get(step.start_ms) : null;
  const sig = siblings
    ? `sim:${step.start_ms}:${step.index}:${siblings.map((x) => x.index).join(',')}`
    : String(step.index);
  if (panel.dataset['step'] === sig) return;
  panel.dataset['step'] = sig;
  if (siblings && siblings.length >= 2) {
    panel.replaceChildren(
      h('div', {
        class: 'sim-banner',
        'data-testid': 'simultaneous-banner',
        text: c.t('step.simultaneousHeading', {
          at: fmtMs(step.start_ms),
          count: siblings.length,
        }),
      }),
      h(
        'div',
        { class: 'sim-list', 'data-testid': 'simultaneous-list' },
        ...siblings.map((sib) =>
          h(
            'div',
            {
              class: `sim-item${sib.index === step.index ? ' selected' : ''}`,
              'data-sim-step': sib.index,
            },
            ...renderStepBlock(c, m, sib, true),
          ),
        ),
      ),
    );
    panel.scrollTop = 0;
    return;
  }
  panel.replaceChildren(...renderStepBlock(c, m, step, false));
  panel.scrollTop = 0;
}

export function updateCursor(c: TimelineContext, hoveredStep?: RawStep | null): void {
  const st = c.state;
  const m = st.model;
  const at = st.cursor;
  const chart = c.$('chart');
  if (!chart) return;
  const cursorLine = c.$('cursor-line');
  if (cursorLine) {
    cursorLine.className = ['cursor-line', st.pinned ? 'pinned' : ''].filter(Boolean).join(' ');
  }
  const unpinBtn = c.$('unpin-cursor');
  if (unpinBtn) unpinBtn.hidden = !st.pinned;
  const clearRefBtn = c.$('clear-ref');
  if (clearRefBtn) clearRefBtn.hidden = st.refCursor === null;

  if (
    m &&
    st.view &&
    st.refCursor !== null &&
    st.refCursor >= st.view[0] &&
    st.refCursor <= st.view[1]
  ) {
    const refScale = makeScale(st.view[0], st.view[1], st.width);
    chart.setAttribute('data-ref', '');
    chart.style.setProperty('--ref-x', `${refScale.x(st.refCursor)}px`);
  } else {
    chart.removeAttribute('data-ref');
  }

  if (!m || !st.view || at === null || at < st.view[0] || at > st.view[1]) {
    chart.removeAttribute('data-hover');
    chart.removeAttribute('data-cursor-side');
    for (const { el, hoverValue, hoverExpect } of st.readouts) {
      el.title = el.textContent = '';
      hoverValue.textContent = '';
      hoverExpect.textContent = '';
      hoverExpect.className = 'hover-expect';
      hoverExpect.hidden = true;
    }
    const time = c.$('cursor-time');
    if (time) time.title = time.textContent = c.t('chart.virtualTime');
    const steps = c.$('cursor-steps');
    if (steps) steps.title = steps.textContent = '';
    const evReadout = c.$('cursor-events');
    if (evReadout) evReadout.title = evReadout.textContent = '';
    const faultReadout = c.$('cursor-faults');
    if (faultReadout) faultReadout.title = faultReadout.textContent = '';
    updateStepDetails(c);
    syncEcuEventsCursor(c);
    syncCanFramesCursor(c);
    syncFaultsCursor(c);
    return;
  }
  const scale = makeScale(st.view[0], st.view[1], st.width);
  const x = scale.x(at);
  const right = x < scale.width / 2;
  chart.setAttribute('data-cursor-side', right ? 'right' : 'left');
  chart.style.setProperty('--cursor-x', `${x}px`);
  chart.style.setProperty(
    '--cursor-room',
    `${Math.max(0, Math.floor((right ? scale.width - x : x) - 8))}px`,
  );
  const cm = st.compareModel;
  for (const { el, hoverValue, hoverExpect, v } of st.readouts) {
    const parts: string[] = [];
    const end = m.recordedTo;
    const w = valueAt(v.written, at, end, v.gaps.written);
    const sv = valueAt(v.sampled, at, end, v.gaps.sampled);
    const compareV = cm?.byName.get(v.name) ?? null;
    if (cm && compareV) {
      const cRec = cm.recordedTo;
      const cw =
        compareV.written && !(isNum(cRec) && at > cRec)
          ? valueAt(compareV.written, at, cRec, compareV.gaps.written)
          : null;
      const csv =
        compareV.sampled && !(isNum(cRec) && at > cRec)
          ? valueAt(compareV.sampled, at, cRec, compareV.gaps.sampled)
          : null;
      const sentText = compareReadoutText('sent', w, cw, v.info, compareV.info, c.t);
      const seenText = compareReadoutText('seen', sv, csv, v.info, compareV.info, c.t);
      if (sentText) parts.push(sentText);
      if (seenText) parts.push(seenText);
      const hasAfterAvail =
        Array.isArray(v.sampled?.availability) || Boolean(v.availabilityGaps?.length);
      const hasBeforeAvail =
        Array.isArray(compareV.sampled?.availability) || Boolean(compareV.availabilityGaps?.length);
      if (hasAfterAvail || hasBeforeAvail) {
        const avAfter = availabilityAt(v.sampled?.availability, at, end, v.availabilityGaps);
        const avBefore = availabilityAt(
          compareV.sampled?.availability,
          at,
          cRec,
          compareV.availabilityGaps,
        );
        const noneLabel = c.t('readout.availabilityNone');
        if (avBefore === avAfter) {
          parts.push(c.t('readout.availability', { state: avAfter ?? noneLabel }));
        } else {
          parts.push(
            c.t('readout.compare', {
              word: c.t('word.availability'),
              before: avBefore ?? noneLabel,
              after: avAfter ?? noneLabel,
            }),
          );
        }
      }
    } else {
      if (w) parts.push(readoutText('sent', w, v.info, c.t));
      if (sv) parts.push(readoutText('seen', sv, v.info, c.t));
      if (Array.isArray(v.sampled?.availability) || Boolean(v.availabilityGaps?.length)) {
        const av = availabilityAt(v.sampled?.availability, at, end, v.availabilityGaps);
        parts.push(c.t('readout.availability', { state: av ?? c.t('readout.availabilityNone') }));
      }
    }
    const values = parts.join(' · ');
    const exp = expectedAt(v, at, sv, c.t, end);
    const full = exp ? (values ? `${values} · ${exp.text}` : exp.text) : values;
    el.title = el.textContent = full;
    hoverValue.textContent = values || (exp ? c.t('mark.noValue') : '—');
    if (exp) {
      hoverExpect.hidden = false;
      hoverExpect.className = `hover-expect ${exp.status}`;
      hoverExpect.textContent = exp.text;
    } else {
      hoverExpect.hidden = true;
      hoverExpect.className = 'hover-expect';
      hoverExpect.textContent = '';
    }
  }
  const time = c.$('cursor-time');
  const atText = fmtMs(Number(at.toPrecision(6)));
  let timeText = st.pinned
    ? c.t('chart.cursorPinned', { at: atText })
    : c.t('chart.cursor', { at: atText });
  if (st.refCursor !== null) {
    const diff = Number((at - st.refCursor).toPrecision(6));
    const sign = diff > 0 ? '+' : '';
    timeText = c.t('chart.cursorDelta', { at: timeText, delta: `${sign}${fmtMs(diff)}` });
  }
  if (time) time.title = time.textContent = timeText;
  const active = m.steps.filter((step) => {
    if (!isNum(step.start_ms)) return false;
    const e = [step.end_ms, step.at_ms]
      .filter(isNum)
      .reduce((a, b) => Math.max(a, b), step.start_ms);
    return at >= step.start_ms && (at <= e || step.status === 'unfinished');
  });
  const steps = c.$('cursor-steps');
  if (steps) {
    steps.title = steps.textContent = active
      .map((step) => `#${step.index} ${step.kind} (${c.statusWord(step.status)})`)
      .join(', ');
  }
  const evReadout = c.$('cursor-events');
  if (evReadout) {
    const atEvents = m.events.filter((ev) => Math.abs(ev.atMs - at) < 1e-6);
    evReadout.title = evReadout.textContent = atEvents
      .map(
        (ev) =>
          `${formatEventParticipant(ev.participant, ev.generation, ev.generationReset)} [${ev.level}]: ${ev.text}`,
      )
      .join(' · ');
  }
  const faultReadout = c.$('cursor-faults');
  if (faultReadout) {
    const atFaults = m.faults.filter((fault) => isFaultActiveAt(fault, at));
    faultReadout.title = faultReadout.textContent = atFaults
      .map((fault) => faultReadoutText(fault, c.t))
      .join(' | ');
  }
  const inspected = hoveredStep ?? (hoveredStep === undefined ? stepOf(c, st.step) : null);
  updateStepDetails(c, inspected ?? active.find((step) => isObject(step.watch)) ?? active[0]);
  syncEcuEventsCursor(c);
  syncCanFramesCursor(c);
  syncFaultsCursor(c);
}

/** Moves the cursor as the user does, and says so. */
export function moveCursor(c: TimelineContext, at: number, hoveredStep?: RawStep | null): void {
  const changed = at !== c.state.cursor;
  c.state.cursor = at;
  updateCursor(c, hoveredStep);
  if (changed) c.emit('cursorchange', { cursor: at });
}

export function renderChart(c: TimelineContext): void {
  const m = c.state.model;
  if (!m || !c.state.view) return;
  const chart = c.$('chart');
  if (!chart) return;
  const railBounds = laneHeadBounds(chart.clientWidth, c.options.compact);
  const activeHead = effectiveLaneHeadWidth(c);
  if (!railBounds.stacked && c.state.laneHeadWidth !== null) {
    chart.style.setProperty('--_lane-head-custom', `${activeHead}px`);
  } else {
    chart.style.removeProperty('--_lane-head-custom');
  }
  const width = plotWidth(c);
  c.state.width = width;
  const scale = makeScale(c.state.view[0], c.state.view[1], width);
  c.state.readouts = [];
  chart.removeAttribute('data-hover');
  chart.removeAttribute('data-pinned-hover');
  const redraw = () => renderChart(c);
  renderParticipants(c, m, redraw);
  renderHiddenVars(c, redraw);
  const children: HTMLElement[] = [axisLane(c, m, scale)];
  if (m.faults.some((fault) => fault.applied)) {
    children.push(
      faultsLane(c, m, scale, (faultIndex, fromClick) => {
        if (fromClick && suppressedFaultClick.get(c) === faultIndex) {
          suppressedFaultClick.set(c, null);
          return;
        }
        activateFaultImpl(c, faultIndex);
      }),
    );
  }
  const { inputs, others, groups, missing } = lanesToDraw(c, m);
  // A name of the variables property that matches nothing is said, not dropped in silence.
  const note = c.$('chart-note');
  if (note) {
    const names = [...m.inputs, ...m.others].map((v) => v.name);
    note.hidden = missing.length === 0;
    note.textContent = missing.length
      ? c.t('chart.noMatch', {
          names: missing.join(', '),
          have: names.slice(0, 5).join(', ') + (names.length > 5 ? ', …' : ''),
        })
      : '';
  }
  const compareNote = c.$('compare-note');
  if (compareNote) {
    const cm = c.state.compareModel;
    const onlyInCompare = cm
      ? cm.vars.filter((cv) => !m.byName.has(cv.name)).map((cv) => cv.name)
      : [];
    compareNote.hidden = onlyInCompare.length === 0;
    compareNote.textContent = onlyInCompare.length
      ? c.t('compare.baselineOnlyVars', {
          count: onlyInCompare.length,
          names: onlyInCompare.slice(0, 5).join(', ') + (onlyInCompare.length > 5 ? ', …' : ''),
        })
      : '';
  }
  if (inputs.length) {
    if (groups) children.push(h('div', { class: 'group', text: c.t('chart.inputs') }));
    children.push(...inputs.map((v) => variableLane(c, m, v, scale, redraw)));
  }
  if (others.length) {
    if (groups) {
      children.push(
        h('div', {
          class: 'group',
          text: c.t(m.isManual ? 'chart.recorded' : 'chart.others'),
        }),
      );
    }
    children.push(...others.map((v) => variableLane(c, m, v, scale, redraw)));
  }
  // Shared-axis event lane sits BELOW the waveform lanes (and is omitted cleanly when steps is empty).
  if (m.steps.length > 0) {
    children.push(
      stepLane(c, m, scale, {
        onFocusCluster: (clusterAt, stepIndex) => focusClusterImpl(c, clusterAt, stepIndex),
        onFocusStep: (stepIndex, opts) => focusStepImpl(c, stepIndex, opts),
      }),
    );
  }
  if (m.events.length > 0) {
    children.push(
      eventsLane(c, m, scale, (atMs, opts) => {
        pinCursorImpl(c, atMs, opts);
      }),
    );
  }
  chart.replaceChildren(
    ...children,
    h('div', {
      id: 'cursor-line',
      class: `cursor-line${c.state.pinned ? ' pinned' : ''}`,
      'aria-hidden': 'true',
    }),
    h('div', { class: 'hover-line', 'aria-hidden': 'true' }),
    h('div', { class: 'ref-line', 'aria-hidden': 'true' }),
    h('div', {
      id: 'rail-resizer',
      class: 'rail-resizer',
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
      'aria-label': c.t('chart.resizeRail'),
      'aria-valuemin': String(railBounds.min),
      'aria-valuemax': String(railBounds.max),
      'aria-valuenow': String(activeHead || railBounds.defaultWidth),
      title: c.t('chart.resizeRailHint'),
      'data-testid': 'timeline-rail-resizer',
    }),
    h('div', {
      id: 'step-tooltip',
      class: 'step-tooltip small',
      role: 'tooltip',
      hidden: true,
    }),
    h('div', {
      id: 'fault-tooltip',
      class: 'fault-tooltip small',
      role: 'tooltip',
      hidden: true,
    }),
  );
  const detailsEl = c.$('step-details');
  if (detailsEl) delete detailsEl.dataset['step'];
  const dom = effectiveDomain(c);
  const rangeEl = c.$('range');
  if (rangeEl) {
    rangeEl.textContent = c.t('chart.showing', {
      from: fmtMs(scale.t0),
      to: fmtMs(scale.t1),
      start: fmtMs(dom[0]),
      end: fmtMs(dom[1]),
    });
  }
  const showFailureBtn = c.$('show-failure');
  if (showFailureBtn) showFailureBtn.hidden = !(m.failure && isNum(m.failure.at));
  const showDivergenceBtn = c.$('show-divergence');
  if (showDivergenceBtn) {
    const divAt = c.options.divergenceAt;
    showDivergenceBtn.hidden = !(divAt !== null && isNum(divAt) && divAt >= 0);
  }
  const atLeft = scale.t0 <= dom[0] + 1e-6;
  const atRight = scale.t1 >= dom[1] - 1e-6;
  const panLeftBtn = c.$<HTMLButtonElement>('pan-left');
  if (panLeftBtn) panLeftBtn.disabled = atLeft;
  const panRightBtn = c.$<HTMLButtonElement>('pan-right');
  if (panRightBtn) panRightBtn.disabled = atRight;
  updateCursor(c);
}

export function renderAll(c: TimelineContext): void {
  const m = c.state.model;
  if (!m) return;
  const pin = (
    atMs: number,
    opts?: { eventIndex?: number | null; canIndex?: number | null; faultIndex?: number | null },
  ) => {
    pinCursorImpl(c, atMs, opts);
  };
  renderHeader(c, m);
  renderSummary(c, m);
  renderParticipants(c, m, () => renderChart(c));
  renderTables(c, m, (st, scroll) => showStep(c, st, scroll));
  renderFaultsDrawer(c, m, pin, (faultIndex) => activateFaultImpl(c, faultIndex));
  renderEcuEventsChrome(c, m, pin);
  renderCanFramesChrome(c, m, pin);
  renderChart(c);
}

/** Shows a part of the run (clamped to it). noDraw: only set it (the caller draws). */
export function setView(c: TimelineContext, view: TimelineView, noDraw?: boolean): void {
  const m = c.state.model;
  if (!m) return;
  const [d0, d1] = effectiveDomain(c);
  let [t0, t1] = view;
  t0 = Math.max(d0, t0);
  t1 = Math.min(d1, t1);
  if (!(t1 > t0)) return;
  const changed = !c.state.view || c.state.view[0] !== t0 || c.state.view[1] !== t1;
  c.state.view = [t0, t1];
  if (noDraw) return;
  renderChart(c);
  const pin = (atMs: number, opts?: { eventIndex?: number | null; canIndex?: number | null }) => {
    pinCursorImpl(c, atMs, opts);
  };
  if (c.state.eventFilter.visibleOnly && m.events.length > 0) renderEcuEventsRows(c, pin);
  if (c.state.canFilter.visibleOnly && m.canFrames.length > 0) renderCanFramesRows(c, pin);
  if (changed) c.emit('viewchange', { from: t0, to: t1 });
}

/** Chooses a step (null: none): marks it on the chart and in the table, and shows it when it has a time. */
export function showStep(
  c: TimelineContext,
  st: RawStep | null,
  scroll?: boolean,
  options?: { preserveZoom?: boolean },
): void {
  const changed = (st ? st.index : null) !== c.state.step;
  c.state.step = st ? st.index : null;
  syncStepSelection(c);
  if (st && isNum(st.start_ms) && c.state.model) {
    const dom = effectiveDomain(c);
    const next = options?.preserveZoom
      ? stepFocusView(c.state.model, st, c.state.view, true, dom)
      : stepViewFor(c.state.model, st, dom);
    setView(c, next);
  } else {
    renderChart(c);
  }
  if (changed) c.emit('stepselect', { step: c.state.step });
  if (scroll) c.$('chart')?.scrollIntoView({ block: 'nearest' });
}

/** Jumps to the failure timestamp, pinning cursor and selecting the failed step (if any). */
export function jumpToFailureImpl(
  c: TimelineContext,
  options?: VehicleSilTimelineFocusOptions,
): boolean {
  const m = c.state.model;
  const f = m?.failure;
  if (!m || !f || !isNum(f.at)) return false;
  const targetAt = f.at;
  const next = failureJumpView(
    m,
    c.state.view,
    options ?? { preserveZoom: true },
    effectiveDomain(c),
  );
  const targetStep = f.step ? f.step.index : null;
  const stepChanged = targetStep !== c.state.step;
  const cursorChanged = targetAt !== c.state.cursor;
  c.state.step = targetStep;
  c.state.selectedEventIndex = null;
  c.state.selectedCanIndex = null;
  c.state.selectedFaultIndex = null;
  c.state.cursor = targetAt;
  c.state.pinned = true;
  c.state.pinnedCursor = targetAt;
  syncStepSelection(c);
  setView(c, next);
  if (cursorChanged) c.emit('cursorchange', { cursor: c.state.cursor });
  if (stepChanged) c.emit('stepselect', { step: c.state.step });
  return true;
}

/** Zooms around `divergenceAt` (clamped to effectiveDomain) and pins the cursor there. */
export function jumpToDivergenceImpl(c: TimelineContext): boolean {
  const m = c.state.model;
  const at = c.options.divergenceAt;
  if (!m || at === null || !isNum(at) || at < 0) return false;
  const [d0, d1] = effectiveDomain(c);
  const clamped = Math.min(d1, Math.max(d0, at));
  const domainSpan = Math.max(0, d1 - d0);
  const half = Math.max(20, domainSpan * 0.1, (m.timeStep ?? 1) * 4);
  let t0 = clamped - half;
  let t1 = clamped + half;
  if (t1 - t0 >= domainSpan) {
    t0 = d0;
    t1 = d1;
  } else if (t0 < d0) {
    t0 = d0;
    t1 = Math.min(d1, d0 + half * 2);
  } else if (t1 > d1) {
    t1 = d1;
    t0 = Math.max(d0, d1 - half * 2);
  }
  setView(c, [t0, Math.max(t1, t0 + 1e-9)]);
  return pinCursorImpl(c, clamped);
}

/** Focuses a step by index, pinning cursor to its virtual timestamp and optionally preserving zoom. */
export function focusStepImpl(
  c: TimelineContext,
  index: number | null,
  options?: VehicleSilTimelineFocusOptions,
): boolean {
  const m = c.state.model;
  const st = stepOf(c, index);
  if (!m || !st) return false;
  const preserve = Boolean(options?.preserveZoom);
  const stFail = stepFailureOf(st);
  const targetAt =
    st.status === 'failed'
      ? stFail && isNum(stFail.at_ms)
        ? stFail.at_ms
        : isNum(st.at_ms)
          ? st.at_ms
          : (st.start_ms ?? null)
      : isNum(st.start_ms)
        ? st.start_ms
        : isNum(st.at_ms)
          ? st.at_ms
          : null;
  const stepChanged = st.index !== c.state.step;
  const cursorChanged = targetAt !== null && targetAt !== c.state.cursor;
  c.state.step = st.index;
  c.state.selectedEventIndex = null;
  c.state.selectedCanIndex = null;
  c.state.selectedFaultIndex = null;
  if (targetAt !== null) {
    c.state.cursor = targetAt;
    c.state.pinned = true;
    c.state.pinnedCursor = targetAt;
  }
  syncStepSelection(c);
  if (isNum(st.start_ms))
    setView(c, stepFocusView(m, st, c.state.view, preserve, effectiveDomain(c)));
  else renderChart(c);
  if (cursorChanged) c.emit('cursorchange', { cursor: c.state.cursor });
  if (stepChanged) c.emit('stepselect', { step: c.state.step });
  return true;
}

/** Focuses a simultaneous-timestamp cluster: pins cursor at the exact cluster virtual timestamp and lists all siblings. */
export function focusClusterImpl(
  c: TimelineContext,
  clusterAt: number,
  stepIndex: number,
): boolean {
  const m = c.state.model;
  const st = stepOf(c, stepIndex);
  if (!m || !st || !isNum(clusterAt) || !c.state.view) return false;
  const stepChanged = st.index !== c.state.step;
  const cursorChanged = clusterAt !== c.state.cursor;
  c.state.step = st.index;
  c.state.selectedEventIndex = null;
  c.state.selectedCanIndex = null;
  c.state.selectedFaultIndex = null;
  c.state.cursor = clusterAt;
  c.state.pinned = true;
  c.state.pinnedCursor = clusterAt;
  syncStepSelection(c);
  const [v0, v1] = c.state.view;
  const span = v1 - v0;
  const inView = clusterAt >= v0 + span * 0.02 && clusterAt <= v1 - span * 0.02;
  if (inView) {
    renderChart(c);
  } else {
    const [d0, d1] = effectiveDomain(c);
    let t0 = clusterAt - span * 0.5;
    let t1 = t0 + span;
    if (t0 < d0) {
      t0 = d0;
      t1 = Math.min(d1, d0 + span);
    } else if (t1 > d1) {
      t1 = d1;
      t0 = Math.max(d0, d1 - span);
    }
    setView(c, [t0, Math.max(t1, t0 + 1e-9)]);
  }
  if (cursorChanged) c.emit('cursorchange', { cursor: c.state.cursor });
  if (stepChanged) c.emit('stepselect', { step: c.state.step });
  return true;
}

export interface PinCursorOptions {
  eventIndex?: number | null;
  canIndex?: number | null;
  faultIndex?: number | null;
  flushedView?: boolean;
}

/** Pins the cursor at `atMs` (clamped to domain), pans into view if outside the zoom window, and emits `cursorchange`. */
export function pinCursorImpl(
  c: TimelineContext,
  atMs: number,
  options?: PinCursorOptions,
): boolean {
  const m = c.state.model;
  if (!m || !isNum(atMs) || !c.state.view) return false;
  const [d0, d1] = effectiveDomain(c);
  const clamped = Math.min(d1, Math.max(d0, atMs));
  const prevCursor = c.state.cursor;
  const wasPinned = c.state.pinned;
  c.state.cursor = clamped;
  c.state.pinned = true;
  c.state.pinnedCursor = clamped;
  if (options && 'eventIndex' in options) {
    c.state.selectedEventIndex = options.eventIndex ?? null;
  } else {
    c.state.selectedEventIndex = null;
  }
  if (options && 'canIndex' in options) {
    c.state.selectedCanIndex = options.canIndex ?? null;
  } else {
    c.state.selectedCanIndex = null;
  }
  if (options && 'faultIndex' in options) {
    c.state.selectedFaultIndex = options.faultIndex ?? null;
  } else {
    c.state.selectedFaultIndex = null;
  }
  const [v0, v1] = c.state.view;
  if (clamped < v0 || clamped > v1) {
    const span = v1 - v0;
    let t0 = clamped - span * 0.5;
    let t1 = t0 + span;
    if (t0 < d0) {
      t0 = d0;
      t1 = Math.min(d1, d0 + span);
    } else if (t1 > d1) {
      t1 = d1;
      t0 = Math.max(d0, d1 - span);
    }
    setView(c, [t0, Math.max(t1, t0 + 1e-9)]);
  } else if (options?.flushedView) {
    renderChart(c);
    const pin = (ms: number, opts?: { eventIndex?: number | null; canIndex?: number | null }) => {
      pinCursorImpl(c, ms, opts);
    };
    if (c.state.eventFilter.visibleOnly && m.events.length > 0) renderEcuEventsRows(c, pin);
    if (c.state.canFilter.visibleOnly && m.canFrames.length > 0) renderCanFramesRows(c, pin);
    c.emit('viewchange', { from: v0, to: v1 });
  } else {
    updateCursor(c);
  }
  if (clamped !== prevCursor || !wasPinned) {
    c.emit('cursorchange', { cursor: c.state.cursor });
  }
  return true;
}

/** Hides the zero-delay custom floating tooltip for diamond step markers. */
export function hideStepTooltip(c: TimelineContext): void {
  const tip = c.$('step-tooltip');
  if (!tip) return;
  tip.hidden = true;
  delete tip.dataset['step'];
  tip.style.removeProperty('--tip-x');
  tip.style.removeProperty('--tip-y');
}

/** Shows and positions the zero-delay custom floating tooltip for a diamond step marker. */
export function showStepTooltip(c: TimelineContext, step: RawStep, anchorEl: Element | null): void {
  const tip = c.$('step-tooltip');
  const chart = c.$('chart');
  const m = c.state.model;
  if (!tip || !chart || !m) return;
  const sig = `${step.index}:${c.language}`;
  if (tip.hidden || tip.dataset['step'] !== sig) {
    const statusCls = statusClass(step.status);
    const statusPrefix = step.status === 'passed' ? '✓ ' : step.status === 'failed' ? '✗ ' : '';
    const statusText = `${statusPrefix}${c.statusWord(step.status)}`;
    const timeText =
      isNum(step.at_ms) && step.at_ms !== step.start_ms
        ? `${fmtMs(step.start_ms)} → ${fmtMs(step.at_ms)}`
        : fmtMs(step.start_ms);
    const stName = nonEmptyString(step.name);
    const headingText = stName ? `#${step.index} ${stName}` : `#${step.index} ${step.kind}`;
    const actionText = nonEmptyString(step.text) ?? stName ?? step.kind;
    const line = stepDisplayLine(step);
    const file = stepFile(step, m.tl.scenario?.file ?? null);
    const whereText =
      line !== null ? c.t('step.tooltipLine', { line, file: file ?? '' }) : (file ?? '');
    const frames = callStackFrames(step.call_stack, m.tl.scenario?.file ?? null, c.t);
    const tipChildren: HTMLElement[] = [
      h(
        'div',
        { class: 'step-tooltip-head' },
        h('strong', { class: 'step-tooltip-title', text: headingText }),
        h('span', {
          class: `badge step-tooltip-status st-${statusCls}`,
          'data-testid': 'step-tooltip-status',
          text: statusText,
        }),
        h('span', {
          class: 'step-tooltip-time',
          'data-testid': 'step-tooltip-time',
          text: timeText,
        }),
      ),
      h('div', {
        class: 'step-tooltip-action',
        'data-testid': 'step-tooltip-action',
        text: actionText,
      }),
    ];
    if (whereText) {
      tipChildren.push(
        h('div', {
          class: 'step-tooltip-meta muted',
          'data-testid': 'step-tooltip-line',
          text: whereText,
        }),
      );
    }
    for (const fr of frames) {
      tipChildren.push(
        h('div', { class: 'step-tooltip-meta muted', text: `${c.t('failure.calledFrom')} ${fr}` }),
      );
    }
    if (step.message) {
      tipChildren.push(h('div', { class: 'step-tooltip-msg st-failed', text: step.message }));
    }
    if (typeof step.expect_skipped === 'string') {
      tipChildren.push(
        h('div', {
          class: 'step-tooltip-meta muted',
          text: c.t('step.expectSkipped', { why: step.expect_skipped }),
        }),
      );
    }
    tip.replaceChildren(...tipChildren);
    tip.dataset['step'] = sig;
  }
  tip.hidden = false;

  const markerEl =
    anchorEl && typeof anchorEl.querySelector === 'function'
      ? (anchorEl.querySelector('.marker') ?? anchorEl)
      : anchorEl;
  if (
    markerEl &&
    typeof markerEl.getBoundingClientRect === 'function' &&
    typeof chart.getBoundingClientRect === 'function'
  ) {
    // Reset coordinates before measuring so stale right-edge positions never shrink-to-fit wrap the tooltip.
    tip.style.setProperty('--tip-x', '6px');
    tip.style.setProperty('--tip-y', '4px');
    const chartRect = chart.getBoundingClientRect();
    const anchorRect = markerEl.getBoundingClientRect();
    const chartW = chart.clientWidth || chartRect.width || 0;
    const tipW = tip.offsetWidth || 240;
    const tipH = tip.offsetHeight || 68;
    const anchorCenterX = anchorRect.left - chartRect.left + anchorRect.width / 2;
    const anchorTop = anchorRect.top - chartRect.top;
    const anchorBottom = anchorRect.bottom - chartRect.top;
    const left = Math.min(Math.max(6, anchorCenterX - tipW / 2), Math.max(6, chartW - tipW - 6));
    const above = anchorTop - tipH - 8;
    const top = above >= 4 ? above : anchorBottom + 8;
    tip.style.setProperty('--tip-x', `${Math.round(left)}px`);
    tip.style.setProperty('--tip-y', `${Math.round(top)}px`);
  }
}

/** Hides the floating hover/focus readout tooltip for fault strip bars. */
export function hideFaultTooltip(c: TimelineContext): void {
  const tip = c.$('fault-tooltip');
  if (!tip) return;
  tip.hidden = true;
  delete tip.dataset['fault'];
  tip.style.removeProperty('--tip-x');
  tip.style.removeProperty('--tip-y');
}

/** Shows and positions the floating hover/focus readout for a fault bar. */
export function showFaultTooltip(
  c: TimelineContext,
  fault: VehicleSilTimelineFault,
  anchorEl: Element | null,
): void {
  const tip = c.$('fault-tooltip');
  const chart = c.$('chart');
  if (!tip || !chart) return;
  const sig = `${fault.index}:${c.language}`;
  if (tip.hidden || tip.dataset['fault'] !== sig) {
    const target = faultTargetLabel(fault);
    const dropsText = faultDropsReadoutText(fault, c.t);
    const matchedText = c.t('faults.matched', { count: fault.matchedControllers });
    const kindBadge = faultNetworkKindBadge(fault.networkKind);
    const headChildren: HTMLElement[] = [
      h('span', {
        class: `fault-badge ${faultPlacementClass(fault.placement)}`,
        text: faultPlacementWord(fault.placement, c.t),
      }),
    ];
    if (kindBadge) {
      headChildren.push(
        h('span', {
          class: 'fault-badge fault-network-kind',
          'data-network-kind': fault.networkKind as string,
          text: kindBadge,
        }),
      );
    }
    headChildren.push(
      h('code', { text: fault.network }),
      h('code', { text: target }),
      h('span', {
        class: `fault-badge ${faultDirectionClass(fault.direction)}`,
        text: faultDirectionWord(fault.direction, c.t),
      }),
    );
    tip.replaceChildren(
      h('div', { class: 'fault-tooltip-head' }, ...headChildren),
      h('div', {
        class: 'fault-tooltip-meta',
        text: `${faultEffectiveText(fault, c.t)} · ${faultEndReasonWord(fault.endReason, c.t)}`,
      }),
      h('div', {
        class: 'fault-tooltip-meta muted',
        text: `${dropsText} · ${matchedText}`,
      }),
    );
    tip.dataset['fault'] = sig;
  }
  tip.hidden = false;
  const faultReadout = c.$('cursor-faults');
  if (faultReadout) {
    const text = faultReadoutText(fault, c.t);
    faultReadout.title = faultReadout.textContent = text;
  }
  const rectEl =
    anchorEl && typeof anchorEl.querySelector === 'function'
      ? (anchorEl.querySelector('.fault-bar-rect') ?? anchorEl)
      : anchorEl;
  if (
    rectEl &&
    typeof rectEl.getBoundingClientRect === 'function' &&
    typeof chart.getBoundingClientRect === 'function'
  ) {
    tip.style.setProperty('--tip-x', '6px');
    tip.style.setProperty('--tip-y', '4px');
    const chartRect = chart.getBoundingClientRect();
    const anchorRect = rectEl.getBoundingClientRect();
    const chartW = chart.clientWidth || chartRect.width || 0;
    const tipW = tip.offsetWidth || 260;
    const tipH = tip.offsetHeight || 64;
    const anchorCenterX = anchorRect.left - chartRect.left + anchorRect.width / 2;
    const anchorTop = anchorRect.top - chartRect.top;
    const anchorBottom = anchorRect.bottom - chartRect.top;
    const left = Math.min(Math.max(6, anchorCenterX - tipW / 2), Math.max(6, chartW - tipW - 6));
    const below = anchorBottom + 6;
    const top = anchorTop - tipH - 6 >= 4 ? anchorTop - tipH - 6 : below;
    tip.style.setProperty('--tip-x', `${Math.round(left)}px`);
    tip.style.setProperty('--tip-y', `${Math.round(top)}px`);
  }
}

/**
 * Persistent pointer handler attached once to `#chart` (which renderChart never detaches),
 * so Shift+drag panning keeps pointer capture smoothly across full redraws.
 */
export function attachChartPointer(c: TimelineContext): void {
  const chart = c.$('chart');
  if (!chart) return;
  let down: number | null = null;
  let downClientX = 0;
  let downPlotLeft = 0;
  let downStep: RawStep | null = null;
  let downClusterAt: number | null = null;
  let downEventAt: number | null = null;
  let downFaultIndex: number | null = null;
  let downShift = false;
  let panOrigin: TimelineView | null = null;
  let sel: SVGElement | null = null;
  let activeSvg: SVGElement | null = null;
  let activeHeight = 0;
  let capturedId: number | null = null;
  let resizingRail = false;
  let resizePointerId: number | null = null;
  let resizeStartClientX = 0;
  let resizeStartWidth = 0;

  const resizerOf = (target: EventTarget | null): Element | null => {
    const el = target as Element | null;
    return el && typeof el.closest === 'function' ? el.closest('.rail-resizer') : null;
  };
  const plotOf = (target: EventTarget | null): Element | null => {
    const el = target as Element | null;
    return el && typeof el.closest === 'function' ? el.closest('.lane-plot') : null;
  };
  const pointStepOf = (target: EventTarget | null): HTMLElement | null => {
    const el = target as Element | null;
    return el && typeof el.closest === 'function'
      ? (el.closest('[data-step-point]') as HTMLElement | null)
      : null;
  };
  const faultBarOf = (target: EventTarget | null): HTMLElement | null => {
    const el = target as Element | null;
    return el && typeof el.closest === 'function'
      ? (el.closest('[data-fault-bar]') as HTMLElement | null)
      : null;
  };
  const faultIndexOf = (el: HTMLElement | null): number | null => {
    if (!el) return null;
    return parseNumber(el.dataset?.['faultIndex'] ?? el.getAttribute('data-fault-index'));
  };
  const xFromClient = (clientX: number, plotLeft: number) =>
    Math.min(c.state.width, Math.max(0, clientX - plotLeft));
  const clearDrag = () => {
    chart.removeAttribute('data-panning');
    chart.removeAttribute('data-resizing-rail');
    if (capturedId !== null) {
      try {
        chart.releasePointerCapture(capturedId);
      } catch {
        // ignore if capture was already released
      }
    }
    capturedId = null;
    resizingRail = false;
    resizePointerId = null;
    resizeStartClientX = 0;
    resizeStartWidth = 0;
    down = null;
    downStep = null;
    downClusterAt = null;
    downEventAt = null;
    downFaultIndex = null;
    downShift = false;
    panOrigin = null;
    activeSvg = null;
    activeHeight = 0;
    if (sel) sel.remove();
    sel = null;
  };

  chart.addEventListener('pointerdown', (ev) => {
    const e = ev as PointerEvent;
    if (e.button !== 0 || !c.state.model || !c.state.view) return;
    if (resizerOf(e.target)) {
      const bounds = laneHeadBounds(chart.clientWidth, c.options.compact);
      if (bounds.stacked) return;
      hideStepTooltip(c);
      hideFaultTooltip(c);
      chart.removeAttribute('data-hover');
      chart.removeAttribute('data-pinned-hover');
      resizingRail = true;
      resizePointerId = e.pointerId;
      resizeStartClientX = e.clientX;
      resizeStartWidth = effectiveLaneHeadWidth(c);
      chart.setAttribute('data-resizing-rail', '');
      e.preventDefault();
      return;
    }
    const plot = plotOf(e.target);
    if (!plot) return;
    const svg = typeof plot.querySelector === 'function' ? plot.querySelector('svg') : null;
    if (!svg) return;
    hideStepTooltip(c);
    hideFaultTooltip(c);
    chart.removeAttribute('data-hover');
    chart.removeAttribute('data-pinned-hover');
    const r = svg.getBoundingClientRect();
    downPlotLeft = r.left;
    downClientX = e.clientX;
    down = xFromClient(e.clientX, downPlotLeft);
    downShift = Boolean(e.shiftKey);
    panOrigin = downShift ? [c.state.view[0], c.state.view[1]] : null;
    activeSvg = svg;
    activeHeight = Number(svg.getAttribute('height')) || r.height || 0;
    if (downShift) chart.setAttribute('data-panning', '');
    const targetEl = e.target as Element | null;
    const clusterEl =
      targetEl && typeof targetEl.closest === 'function'
        ? (targetEl.closest('[data-cluster-at]') as HTMLElement | null)
        : null;
    downClusterAt = clusterEl ? parseNumber(clusterEl.dataset['clusterAt']) : null;
    const eventEl =
      targetEl && typeof targetEl.closest === 'function'
        ? (targetEl.closest('[data-event-at]') as HTMLElement | null)
        : null;
    downEventAt = eventEl ? parseNumber(eventEl.dataset['eventAt']) : null;
    const faultEl = faultBarOf(targetEl);
    downFaultIndex = faultIndexOf(faultEl);
    const stepEl =
      targetEl && typeof targetEl.closest === 'function'
        ? (targetEl.closest('[data-step]') as HTMLElement | null)
        : null;
    downStep = stepEl ? (stepOf(c, Number(stepEl.dataset['step'])) ?? null) : null;
    if (typeof chart.setPointerCapture === 'function') {
      chart.setPointerCapture(e.pointerId);
      capturedId = e.pointerId;
    }
  });

  chart.addEventListener('pointermove', (ev) => {
    const e = ev as PointerEvent;
    if (!c.state.model || !c.state.view) return;
    if (resizingRail) {
      if (
        capturedId === null &&
        resizePointerId !== null &&
        Math.abs(e.clientX - resizeStartClientX) > 0 &&
        typeof chart.setPointerCapture === 'function'
      ) {
        try {
          chart.setPointerCapture(resizePointerId);
          capturedId = resizePointerId;
        } catch {
          // ignore if pointer is no longer active
        }
      }
      const next = clampLaneHeadWidth(
        resizeStartWidth + (e.clientX - resizeStartClientX),
        chart.clientWidth,
        c.options.compact,
      );
      if (next !== c.state.laneHeadWidth) {
        c.state.laneHeadWidth = next;
        renderChart(c);
      }
      return;
    }
    if (down !== null && downShift && panOrigin) {
      hideStepTooltip(c);
      hideFaultTooltip(c);
      const dx = e.clientX - downClientX;
      if (Math.abs(dx) > 2) {
        const span = panOrigin[1] - panOrigin[0];
        const delta = -(dx / Math.max(1, c.state.width)) * span;
        setView(c, panView(effectiveDomain(c), panOrigin, delta));
      }
      return;
    }
    if (down !== null) {
      hideStepTooltip(c);
      hideFaultTooltip(c);
      const x = xFromClient(e.clientX, downPlotLeft);
      if (!downShift && Math.abs(x - down) > 4 && activeSvg) {
        if (!sel) sel = s('rect', { class: 'selection', y: 0, height: activeHeight }, activeSvg);
        sel.setAttribute('x', String(Math.min(x, down)));
        sel.setAttribute('width', String(Math.abs(x - down)));
      }
      return;
    }
    const plot = plotOf(e.target);
    if (!plot) {
      hideStepTooltip(c);
      hideFaultTooltip(c);
      chart.removeAttribute('data-hover');
      chart.removeAttribute('data-pinned-hover');
      return;
    }
    const pointStepEl = pointStepOf(e.target);
    const pointStep = pointStepEl
      ? (stepOf(c, Number(pointStepEl.dataset['step'] ?? pointStepEl.getAttribute('data-step'))) ??
        null)
      : null;
    if (pointStep) {
      showStepTooltip(c, pointStep, pointStepEl);
    } else {
      hideStepTooltip(c);
    }
    const hoveredFaultEl = faultBarOf(e.target);
    const hoveredFault = hoveredFaultEl ? (faultOf(c, faultIndexOf(hoveredFaultEl)) ?? null) : null;
    if (hoveredFault) {
      showFaultTooltip(c, hoveredFault, hoveredFaultEl);
    } else {
      hideFaultTooltip(c);
    }
    const svg = typeof plot.querySelector === 'function' ? plot.querySelector('svg') : null;
    if (!svg) return;
    const x = xFromClient(e.clientX, svg.getBoundingClientRect().left);
    if (e.pointerType === 'mouse') {
      if (c.state.pinned) {
        chart.setAttribute('data-pinned-hover', '');
        chart.style.setProperty('--hover-x', `${x}px`);
        return;
      }
      chart.setAttribute('data-hover', '');
    }
    if (!c.state.pinned) {
      const scale = makeScale(c.state.view[0], c.state.view[1], c.state.width);
      const targetEl = e.target as Element | null;
      const stepEl =
        targetEl && typeof targetEl.closest === 'function'
          ? (targetEl.closest('[data-step]') as HTMLElement | null)
          : null;
      moveCursor(
        c,
        scale.t(x),
        stepEl ? (stepOf(c, Number(stepEl.dataset['step'])) ?? null) : null,
      );
      if (hoveredFault) showFaultTooltip(c, hoveredFault, hoveredFaultEl);
    }
  });

  chart.addEventListener('pointerleave', () => {
    hideStepTooltip(c);
    hideFaultTooltip(c);
    chart.removeAttribute('data-hover');
    chart.removeAttribute('data-pinned-hover');
  });

  chart.addEventListener('focusin', (ev) => {
    const pointStepEl = pointStepOf(ev.target);
    if (pointStepEl) {
      const step = stepOf(
        c,
        Number(pointStepEl.dataset['step'] ?? pointStepEl.getAttribute('data-step')),
      );
      if (step) showStepTooltip(c, step, pointStepEl);
    } else {
      hideStepTooltip(c);
    }
    const focusedFaultEl = faultBarOf(ev.target);
    if (focusedFaultEl) {
      const fault = faultOf(c, faultIndexOf(focusedFaultEl));
      if (fault) showFaultTooltip(c, fault, focusedFaultEl);
    } else {
      hideFaultTooltip(c);
    }
  });

  chart.addEventListener('focusout', () => {
    hideStepTooltip(c);
    hideFaultTooltip(c);
  });

  chart.addEventListener('pointerup', (ev) => {
    const e = ev as PointerEvent;
    if (resizingRail) {
      clearDrag();
      return;
    }
    if (down === null || !c.state.model || !c.state.view) {
      clearDrag();
      return;
    }
    const x = xFromClient(e.clientX, downPlotLeft);
    const dx = e.clientX - downClientX;
    const dragged = Math.abs(dx) > 4;
    const savedDown = down;
    const savedShift = downShift;
    const savedOrigin = panOrigin;
    const savedStep = downStep;
    const savedClusterAt = downClusterAt;
    const savedEventAt = downEventAt;
    const savedFaultIndex = downFaultIndex;
    clearDrag();

    if (dragged) {
      if (savedFaultIndex !== null) suppressNextFaultClick(c, savedFaultIndex);
      if (savedShift && savedOrigin) {
        const span = savedOrigin[1] - savedOrigin[0];
        const delta = -(dx / Math.max(1, c.state.width)) * span;
        setView(c, panView(effectiveDomain(c), savedOrigin, delta));
      } else {
        const scale = makeScale(c.state.view[0], c.state.view[1], c.state.width);
        setView(c, [scale.t(Math.min(x, savedDown)), scale.t(Math.max(x, savedDown))]);
      }
      return;
    }
    const scale = makeScale(c.state.view[0], c.state.view[1], c.state.width);
    const tVal = scale.t(x);
    if (savedShift) {
      if (savedFaultIndex !== null) suppressNextFaultClick(c, savedFaultIndex);
      if (c.state.refCursor !== null && Math.abs(scale.x(c.state.refCursor) - x) <= 6) {
        c.state.refCursor = null;
      } else {
        c.state.refCursor = tVal;
      }
      updateCursor(c);
    } else if (savedFaultIndex !== null) {
      suppressNextFaultClick(c, savedFaultIndex);
      activateFaultImpl(c, savedFaultIndex);
    } else if (savedClusterAt !== null && savedStep) {
      c.state.selectedEventIndex = null;
      c.state.selectedCanIndex = null;
      c.state.selectedFaultIndex = null;
      focusClusterImpl(c, savedClusterAt, savedStep.index);
    } else if (savedEventAt !== null) {
      const firstEv = c.state.model.events.find((evItem) => evItem.atMs === savedEventAt);
      pinCursorImpl(c, savedEventAt, { eventIndex: firstEv ? firstEv.index : null });
    } else if (savedStep) {
      c.state.selectedEventIndex = null;
      c.state.selectedCanIndex = null;
      c.state.selectedFaultIndex = null;
      const savedFail = stepFailureOf(savedStep);
      const targetAt =
        savedStep.status === 'failed'
          ? (savedFail?.at_ms ?? savedStep.at_ms ?? savedStep.start_ms)
          : (savedStep.start_ms ?? savedStep.at_ms);
      if (isNum(targetAt)) {
        c.state.pinned = true;
        c.state.pinnedCursor = targetAt;
        moveCursor(c, targetAt, savedStep);
      } else {
        syncEcuEventsCursor(c);
        syncCanFramesCursor(c);
        syncFaultsCursor(c);
      }
      showStep(c, savedStep, false, { preserveZoom: true });
    } else {
      c.state.selectedEventIndex = null;
      c.state.selectedCanIndex = null;
      c.state.selectedFaultIndex = null;
      c.state.pinned = true;
      c.state.pinnedCursor = tVal;
      moveCursor(c, tVal);
    }
  });

  chart.addEventListener('pointercancel', clearDrag);
  chart.addEventListener('dblclick', (e) => {
    if (!c.state.model) return;
    if (resizerOf(e.target)) {
      if (c.state.laneHeadWidth !== null) {
        c.state.laneHeadWidth = null;
        renderChart(c);
      }
      return;
    }
    if (plotOf(e.target)) setView(c, effectiveDomain(c));
  });
}

/** Sanitizes a filename stem/basename so it contains no path separators or control characters. */
function sanitizeName(raw: string, isPath: boolean): string {
  const base = isPath ? (raw.replace(/\\/g, '/').split('/').pop() ?? '') : raw;
  return Array.from(base, (ch) => (ch.charCodeAt(0) < 0x20 || /[<>:"/\\|?*]/.test(ch) ? '_' : ch))
    .join('')
    .replace(/^\.+/, '')
    .trim();
}

/** Suggests a `.json` download filename for the currently loaded timeline. */
export function downloadFileName(c: TimelineContext): string {
  const file = c.state.file ? sanitizeName(c.state.file, true) : '';
  if (file) return /\.json$/i.test(file) ? file : `${file}.timeline.json`;
  const m = c.state.model;
  const fromPath = nonEmptyString(m?.tl.scenario?.file) ?? nonEmptyString(m?.tl.file);
  if (fromPath) {
    const stem = sanitizeName(fromPath, true).replace(/\.ya?ml$/i, '');
    if (stem) return /\.json$/i.test(stem) ? stem : `${stem}.timeline.json`;
  }
  const fromName = nonEmptyString(m?.name);
  if (fromName) {
    const stem = sanitizeName(fromName, false);
    if (stem) return /\.json$/i.test(stem) ? stem : `${stem}.timeline.json`;
  }
  return 'timeline' + '.json';
}

/** Saves the currently displayed timeline JSON using a Blob and temporary `<a download>`. */
export function downloadJsonImpl(c: TimelineContext): boolean {
  if (!c.state.model || c.input === null) return false;
  const jsonText = typeof c.input === 'string' ? c.input : JSON.stringify(c.input, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = downloadFileName(c);
  a.rel = 'noopener';
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return true;
}

/** The buttons and keys of the chart. */
export function attachControls(c: TimelineContext): void {
  attachChartPointer(c);
  c.$('show-failure')?.addEventListener('click', () =>
    jumpToFailureImpl(c, { preserveZoom: true }),
  );
  c.$('show-divergence')?.addEventListener('click', () => {
    jumpToDivergenceImpl(c);
  });
  c.$('show-all')?.addEventListener('click', () => {
    if (c.state.model) setView(c, effectiveDomain(c));
  });
  c.$('zoom-out')?.addEventListener('click', () => {
    if (!c.state.view) return;
    const [t0, t1] = c.state.view;
    const half = t1 - t0;
    setView(c, [t0 - half / 2, t1 + half / 2]);
  });
  c.$('pan-left')?.addEventListener('click', () => {
    if (!c.state.model || !c.state.view) return;
    const span = c.state.view[1] - c.state.view[0];
    setView(c, panView(effectiveDomain(c), c.state.view, -span * 0.25));
  });
  c.$('pan-right')?.addEventListener('click', () => {
    if (!c.state.model || !c.state.view) return;
    const span = c.state.view[1] - c.state.view[0];
    setView(c, panView(effectiveDomain(c), c.state.view, span * 0.25));
  });
  c.$('unpin-cursor')?.addEventListener('click', () => {
    c.state.pinned = false;
    c.state.pinnedCursor = null;
    c.state.selectedEventIndex = null;
    c.state.selectedCanIndex = null;
    c.state.selectedFaultIndex = null;
    updateCursor(c);
  });
  c.$('clear-ref')?.addEventListener('click', () => {
    c.state.refCursor = null;
    updateCursor(c);
  });
  c.$('download-json')?.addEventListener('click', () => {
    downloadJsonImpl(c);
  });
  const chart = c.$('chart');
  if (!chart) return;
  chart.addEventListener(
    'wheel',
    (ev) => {
      const e = ev as WheelEvent;
      if (!c.state.model || !c.state.view) return;
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const [t0, t1] = c.state.view;
      const plot =
        typeof chart.querySelector === 'function' ? chart.querySelector('.lane-plot') : null;
      let anchor = c.state.cursor ?? (t0 + t1) / 2;
      if (plot && c.state.width > 0) {
        const r = plot.getBoundingClientRect();
        const px = Math.min(c.state.width, Math.max(0, e.clientX - r.left));
        anchor = makeScale(t0, t1, c.state.width).t(px);
      }
      const k = e.deltaY > 0 ? 1.25 : 0.8;
      const nextSpan = Math.max(1e-6, (t1 - t0) * k);
      const ratio = (anchor - t0) / Math.max(1e-9, t1 - t0);
      setView(c, [anchor - nextSpan * ratio, anchor + nextSpan * (1 - ratio)]);
    },
    { passive: false },
  );
  chart.addEventListener('keydown', (ev) => {
    const e = ev as KeyboardEvent;
    if (!c.state.model || !c.state.view) return;
    const targetEl = e.target as Element | null;
    if (targetEl && typeof targetEl.closest === 'function' && targetEl.closest('.rail-resizer')) {
      const bounds = laneHeadBounds(chart.clientWidth, c.options.compact);
      if (bounds.stacked) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? 32 : 16;
        const delta = e.key === 'ArrowLeft' ? -step : step;
        const next = clampLaneHeadWidth(
          effectiveLaneHeadWidth(c) + delta,
          chart.clientWidth,
          c.options.compact,
        );
        if (next !== c.state.laneHeadWidth) {
          c.state.laneHeadWidth = next;
          renderChart(c);
          c.$('rail-resizer')?.focus?.();
        }
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        if (c.state.laneHeadWidth !== null) {
          c.state.laneHeadWidth = null;
          renderChart(c);
          c.$('rail-resizer')?.focus?.();
        }
        return;
      }
      return;
    }
    if (e.key === 'Escape') {
      hideStepTooltip(c);
      hideFaultTooltip(c);
      if (c.state.pinned || c.state.refCursor !== null) {
        e.preventDefault();
        c.state.pinned = false;
        c.state.pinnedCursor = null;
        c.state.refCursor = null;
        c.state.selectedEventIndex = null;
        c.state.selectedCanIndex = null;
        c.state.selectedFaultIndex = null;
        updateCursor(c);
      }
      return;
    }
    if (e.key === '+' || e.key === '=' || e.key === '-') {
      // Zoom in or out around the cursor (or the middle of the view).
      e.preventDefault();
      const [t0, t1] = c.state.view;
      const cur = c.state.cursor ?? (t0 + t1) / 2;
      const k = e.key === '-' ? 2 : 0.5;
      setView(c, [cur - (cur - t0) * k, cur + (t1 - cur) * k]);
      return;
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    chart.removeAttribute('data-hover');
    const stepT =
      (c.state.model.timeStep ?? (c.state.view[1] - c.state.view[0]) / 100) * (e.shiftKey ? 10 : 1);
    const curT = c.state.cursor ?? c.state.view[0];
    const next = Math.min(
      c.state.view[1],
      Math.max(c.state.view[0], curT + (e.key === 'ArrowLeft' ? -stepT : stepT)),
    );
    c.state.selectedEventIndex = null;
    c.state.selectedCanIndex = null;
    c.state.selectedFaultIndex = null;
    if (c.state.pinned) c.state.pinnedCursor = next;
    moveCursor(c, next);
  });
  let lastWidth = 0;
  new ResizeObserver(() => {
    const w = chart.clientWidth;
    if (c.state.model && w !== lastWidth) {
      lastWidth = w;
      renderChart(c);
    }
  }).observe(chart);
}
