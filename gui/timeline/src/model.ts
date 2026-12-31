import { watchBands } from './bands.ts';
import {
  decodeJ1939Id,
  formatCanDataHex,
  formatCanIdHex,
  groupEventsByTime,
} from './events-can.ts';
import { conditionText, fmtValue, stepDisplayLine, stepFile } from './format.ts';
import { t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import { isBlockedBySeriesGaps, sameStartGroups } from './layout.ts';
import {
  availabilityGapsOf,
  gapOf,
  participantOf,
  readCanLogMeta,
  readEventsRecording,
  readFaults,
  readSeries,
} from './reader.ts';
import {
  KNOWN,
  compareTarget,
  isNum,
  isObject,
  knows,
  nonEmptyString,
  stepFailureOf,
} from './types.ts';
import type {
  CanFrameModel,
  EcuEventModel,
  FailureConditionModel,
  FailureModel,
  FailureWriteModel,
  IndexedLine,
  RawFailedCondition,
  RawPeerGeneration,
  RawTimeline,
  RawVariable,
  ScalarValue,
  TimelineModel,
  TimelineView,
  VariableModel,
  VehicleSilTimelineLoadDetail,
} from './types.ts';

function nonNegMs(v: unknown): number | null {
  return isNum(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
}

/** The failure to lead the eye to: the failed step (or scenario-level failure) and what failed, in numbers and names. */
export function failureOf(
  tl: RawTimeline,
  byName: Map<string, VariableModel>,
  tr: Translator = t,
): FailureModel | null {
  const sc = isObject(tl.scenario) ? tl.scenario : null;
  const scFailedAt = sc && sc.status === 'failed' ? nonNegMs(sc.failed_at_ms) : null;
  const step = tl.steps.find((s) => s.status === 'failed');
  if (!step) {
    if (!sc || sc.status !== 'failed') return null;
    const scFile = nonEmptyString(sc.file);
    let code = nonEmptyString(sc.code);
    let message = typeof sc.message === 'string' && sc.message !== '' ? sc.message : null;
    let file = nonEmptyString(sc.failed_file) ?? scFile;
    let line =
      typeof sc.failed_line === 'number' && Number.isInteger(sc.failed_line) && sc.failed_line > 0
        ? sc.failed_line
        : null;
    if (code === null && message === null && Array.isArray(tl.findings)) {
      const err = tl.findings.find((x) => isObject(x) && x.severity === 'error');
      if (isObject(err)) {
        code = nonEmptyString(err.code);
        message = typeof err.message === 'string' && err.message !== '' ? err.message : null;
        if (nonEmptyString(err.file)) file = nonEmptyString(err.file);
        if (typeof err.line === 'number' && Number.isInteger(err.line) && err.line > 0) {
          line = err.line;
        }
      }
    }
    return {
      step: null,
      file,
      line,
      name: nonEmptyString(sc.failed_name),
      callStack: Array.isArray(sc.failed_call_stack) ? sc.failed_call_stack.filter(isObject) : [],
      at: scFailedAt,
      code,
      message,
      conditions: [],
      writes: [],
    };
  }
  const f = stepFailureOf(step);
  const conditions: FailureConditionModel[] = (f && Array.isArray(f.conditions) ? f.conditions : [])
    .filter((c): c is RawFailedCondition => isObject(c))
    .map((c) => {
      const wc =
        isObject(step.watch) &&
        Array.isArray(step.watch.conditions) &&
        typeof c.condition === 'number'
          ? step.watch.conditions[c.condition]
          : null;
      const variable = nonEmptyString(c.variable) ?? (isObject(wc) ? wc.variable : null);
      const info = variable !== null ? byName.get(variable) : undefined;
      const compareArr = Array.isArray(c.expected)
        ? c.expected
        : isObject(wc) && Array.isArray(wc.compare)
          ? wc.compare
          : null;
      const expectedAvailability = (nonEmptyString(c.expected_availability) ??
        (isObject(wc)
          ? nonEmptyString(wc.availability)
          : null)) as FailureConditionModel['expectedAvailability'];
      const actualAvailability = nonEmptyString(
        c.actual_availability,
      ) as FailureConditionModel['actualAvailability'];
      const availabilityMs = isNum(c.availability_ms) ? c.availability_ms : null;
      const availabilitySinceMs = isNum(c.availability_since_ms) ? c.availability_since_ms : null;
      const availabilityReason = nonEmptyString(
        c.availability_reason,
      ) as FailureConditionModel['availabilityReason'];
      const expectedTransition = (nonEmptyString(c.expected_transition) ??
        (isObject(wc)
          ? nonEmptyString(wc.transition)
          : null)) as FailureConditionModel['expectedTransition'];
      const previousVal = ('previous' in c ? c.previous : null) as ScalarValue;
      const previousSampleMs = isNum(c.previous_sample_ms) ? c.previous_sample_ms : null;
      const transitionReason = nonEmptyString(
        c.transition_reason,
      ) as FailureConditionModel['transitionReason'];
      const actualVal = ('actual' in c ? c.actual : c.value) as ScalarValue;
      const compared = (Array.isArray(c.compared) ? c.compared : [])
        .filter((rhs) => isObject(rhs))
        .map((rhs) => {
          const rhsName = nonEmptyString(rhs['variable']);
          const rhsInfo = rhsName ? byName.get(rhsName) : null;
          const rhsVal = (rhs['value'] === undefined ? null : rhs['value']) as ScalarValue;
          return {
            variable: rhsName,
            value: rhsVal,
            valueText: rhsVal === null ? null : fmtValue(rhsVal, rhsInfo && rhsInfo.info, true),
            sampleMs: isNum(rhs['sample_ms']) ? rhs['sample_ms'] : null,
          };
        });
      const condCompareText =
        compareArr || expectedAvailability || expectedTransition
          ? conditionText(
              compareArr ?? [],
              expectedAvailability,
              info && info.info,
              tr,
              expectedTransition,
            )
          : null;
      const entry: FailureConditionModel = {
        variable,
        compare: condCompareText || null,
        value: actualVal,
        valueText:
          actualVal === null || actualVal === undefined
            ? null
            : fmtValue(actualVal, info && info.info, true),
        sampleMs: isNum(c.sample_ms) ? c.sample_ms : null,
        mode: isObject(step.watch) ? step.watch.mode : null,
      };
      if (
        expectedAvailability !== null ||
        actualAvailability !== null ||
        availabilityMs !== null ||
        availabilitySinceMs !== null ||
        availabilityReason !== null
      ) {
        entry.expectedAvailability = expectedAvailability;
        entry.actualAvailability = actualAvailability;
        entry.availabilityMs = availabilityMs;
        entry.availabilitySinceMs = availabilitySinceMs;
        entry.availabilityReason = availabilityReason;
      }
      if (
        expectedTransition !== null ||
        previousVal !== null ||
        previousSampleMs !== null ||
        transitionReason !== null
      ) {
        entry.expectedTransition = expectedTransition;
        entry.previous = previousVal;
        entry.previousText =
          previousVal === null || previousVal === undefined
            ? null
            : fmtValue(previousVal, info && info.info, true);
        entry.previousSampleMs = previousSampleMs;
        entry.transitionReason = transitionReason;
      }
      if (compared.length) entry.compared = compared;
      return entry;
    });
  const writes: (FailureWriteModel | null)[] = (f && Array.isArray(f.writes) ? f.writes : []).map(
    (w, i) => {
      if (!isObject(w)) return null;
      const info = byName.get(w.variable);
      const point = Number.isInteger(w.point) ? (w.point as number) : null;
      return {
        variable: w.variable,
        at: isNum(w.at_ms) ? w.at_ms : null,
        value: w.value,
        valueText:
          w.value === null || w.value === undefined
            ? tr('write.notComputed')
            : fmtValue(w.value, info && info.info, true),
        point,
        applied: w.applied === true ? true : w.applied === false ? false : null,
        pointDropped:
          point === null &&
          isObject(tl.limits) &&
          Array.isArray(tl.limits.dropped) &&
          tl.limits.dropped.some(
            (d) => isObject(d) && d.variable === w.variable && d.source === 'written',
          ),
        cause: f?.write === i,
      };
    },
  );
  const known = writes.filter((w): w is FailureWriteModel => w !== null);
  const at = scFailedAt ?? (f ? nonNegMs(f.at_ms) : null) ?? nonNegMs(step.at_ms);
  return {
    step,
    file: stepFile(step, tl.scenario?.file ?? null),
    line: stepDisplayLine(step),
    name: nonEmptyString(step.name),
    callStack: Array.isArray(step.call_stack) ? step.call_stack.filter(isObject) : [],
    at,
    code: (f && f.code) || step.code || null,
    message: typeof step.message === 'string' ? step.message : null,
    conditions,
    writes: known,
  };
}

/**
 * Whether the file says that the point before not_applied_from of v's written series is in the ECU, so that the
 * ECU kept that value after the writes it did not apply.
 */
export function appliedBefore(v: VariableModel, tl: RawTimeline): boolean {
  const series = v.written;
  if (!series) return false;
  const naf = series.notAppliedFrom;
  if (naf === null || naf < 1 || naf > series.t.length) return false;
  const i = naf - 1;
  if (naf < series.t.length && isBlockedBySeriesGaps(series.gaps, series.t[i], series.t[naf])) {
    return false;
  }
  if (series.applied && series.applied.get(i) === true) return true;
  if (tl.scenario?.status === 'passed') return true;
  if (series.dithered || v.lines.some((l) => l.kind === 'dither')) return false;
  const tVal = series.t[i];
  const of = v.lines.filter(
    (l) =>
      isNum(l.from_ms) &&
      l.from_ms <= tVal &&
      (l.to_ms === null || (isNum(l.to_ms) && tVal <= l.to_ms)),
  );
  return (
    of.length > 0 &&
    of.every((l) => {
      const step = tl.steps.find((s) => isObject(s) && s.index === l.step);
      return step !== undefined && step.status === 'passed';
    })
  );
}

/** Builds everything the page draws from a file that readTimeline() accepted. */
export function buildModel(tl: RawTimeline, tr: Translator = t): TimelineModel {
  const sc = isObject(tl.scenario) ? tl.scenario : null;
  const isManual = sc === null;
  const recordedTo = isNum(tl.recorded_to_ms) ? Math.max(0, tl.recorded_to_ms) : null;
  const timeStep = isNum(tl.time_step_ms) && tl.time_step_ms > 0 ? tl.time_step_ms : null;
  const vars: VariableModel[] = [];
  const byName = new Map<string, VariableModel>();
  const addVar = (info: RawVariable): VariableModel => {
    const v: VariableModel = {
      name: info.name,
      participant:
        typeof info.participant === 'string' ? info.participant : participantOf(info.name),
      info,
      written: null,
      sampled: null,
      notes: [],
      bands: [],
      lines: [],
      marks: [],
      gaps: {},
      availabilityGaps: availabilityGapsOf(tl.limits, info.name),
      failing: false,
    };
    vars.push(v);
    byName.set(v.name, v);
    return v;
  };
  tl.variables.forEach(addVar);
  const varOf = (name: string): VariableModel =>
    byName.get(name) || addVar({ name, type: 'unknown', written: false, watched: false });

  for (const s of tl.series) {
    if (typeof s.variable !== 'string') continue;
    const v = varOf(s.variable);
    const read = readSeries(s, v.info.type, tr);
    if (read.note !== undefined) {
      v.notes.push(read.note);
      continue;
    }
    if (read.series.source === 'written' && !v.written) v.written = read.series;
    else if (read.series.source === 'sampled' && !v.sampled) v.sampled = read.series;
    else continue;
    v.notes.push(...read.notes);
    const gap = gapOf(tl.limits, s.variable, s.source);
    if (gap) v.gaps[s.source] = gap;
  }
  for (const v of vars) {
    if (!knows(KNOWN.type, v.info.type) && (v.written || v.sampled)) {
      v.notes.push(tr('variable.unknownType', { type: v.info.type }));
    }
  }

  const lines: IndexedLine[] = (Array.isArray(tl.lines) ? tl.lines : [])
    .map((line, index) => (isObject(line) ? { ...line, index } : null))
    .filter((l): l is IndexedLine => l !== null);
  for (const line of lines)
    if (typeof line.variable === 'string') varOf(line.variable).lines.push(line);
  // A dither lasts until the earlier of the next dither line of the same variable
  // or the first applicable written ecu_stopped boundary (after_ms >= from_ms).
  for (const v of vars) {
    const dithers = v.lines.filter((l) => l.kind === 'dither');
    const stopBoundaries = (v.written?.gaps ?? [])
      .filter((g) => g.kind === 'ecu_stopped' && isNum(g.after_ms))
      .map((g) => g.after_ms)
      .sort((a, b) => a - b);
    dithers.forEach((l, i) => {
      let until: number | null = i + 1 < dithers.length ? (dithers[i + 1].from_ms ?? null) : null;
      if (isNum(l.from_ms) && stopBoundaries.length > 0) {
        const stopAt = stopBoundaries.find((tStop) => tStop >= (l.from_ms as number));
        if (stopAt !== undefined && (until === null || stopAt < until)) {
          until = stopAt;
        }
      }
      l.until = until;
    });
  }

  for (const step of tl.steps) {
    if (!isObject(step.watch) || !Array.isArray(step.watch.conditions)) continue;
    const names = new Set(step.watch.conditions.filter(isObject).map((c) => c.variable));
    for (const name of names) {
      if (typeof name !== 'string') continue;
      const v = varOf(name);
      const { bands, notes } = watchBands(step, name, recordedTo, byName, tr);
      v.bands.push(...bands);
      v.notes.push(...notes);
    }
  }

  const failure = failureOf(tl, byName, tr);
  if (failure) {
    const stepFail = stepFailureOf(failure.step);
    const rawFailed =
      stepFail && Array.isArray(stepFail.conditions)
        ? stepFail.conditions.filter((fc): fc is RawFailedCondition => isObject(fc))
        : [];
    const watchConds =
      isObject(failure.step?.watch) && Array.isArray(failure.step.watch.conditions)
        ? failure.step.watch.conditions
        : [];
    failure.conditions.forEach((c, idx) => {
      if (typeof c.variable === 'string') {
        const v = varOf(c.variable);
        v.failing = true;
        const fc = rawFailed[idx];
        const wc =
          isObject(fc) && typeof fc.condition === 'number' ? watchConds[fc.condition] : null;
        const compareItems =
          isObject(fc) && Array.isArray(fc.expected)
            ? fc.expected
            : isObject(wc) && Array.isArray(wc.compare)
              ? wc.compare
              : [];
        let markText = c.valueText;
        if (typeof c.expectedAvailability === 'string') {
          const avText = tr('readout.availability', {
            state: c.actualAvailability ?? tr('readout.availabilityNone'),
          });
          if (compareItems.length === 0) {
            markText = avText;
          } else {
            const valPart = c.valueText ?? tr('mark.noValue');
            const sep = tr('conditions.comparedSep');
            markText =
              c.availabilityReason !== null && c.availabilityReason !== undefined
                ? `${avText}${sep}${valPart}`
                : `${valPart}${sep}${avText}`;
          }
        }
        const markAt = c.sampleMs ?? c.availabilityMs ?? failure.at;
        const dup = v.marks.some(
          (mk) =>
            mk.kind === 'condition' &&
            mk.at === markAt &&
            Object.is(mk.value, c.value) &&
            mk.text === markText,
        );
        if (!dup) {
          v.marks.push({
            kind: 'condition',
            at: markAt,
            value: c.value,
            text: markText,
          });
        }
      }
      if (Array.isArray(c.compared)) {
        for (const rhs of c.compared) {
          if (typeof rhs.variable !== 'string' || rhs.variable === '') continue;
          const rv = varOf(rhs.variable);
          rv.failing = true;
          const at = rhs.sampleMs ?? failure.at;
          const against = c.variable ?? '?';
          const dup = rv.marks.some(
            (mk) =>
              mk.kind === 'compared' &&
              mk.at === at &&
              mk.value === rhs.value &&
              mk.against === against,
          );
          if (!dup) {
            rv.marks.push({
              kind: 'compared',
              at,
              value: rhs.value,
              text: rhs.valueText,
              against,
            });
          }
        }
      }
    });
    for (const w of failure.writes) {
      if (typeof w.variable !== 'string') continue;
      const v = varOf(w.variable);
      if (w.cause || w.applied !== true) v.failing = true;
      if (v.written && w.point !== null) {
        if (!v.written.applied) v.written.applied = new Map();
        v.written.applied.set(w.point, w.applied);
      }
      v.marks.push({
        kind: 'write',
        at: w.at ?? failure.at,
        value: w.value,
        applied: w.applied,
        sent: w.point !== null || w.pointDropped,
        cause: w.cause,
      });
    }
    if (!failure.step) {
      for (const v of vars) {
        if (v.written && v.written.notAppliedFrom !== null) v.failing = true;
      }
    }
  }

  for (const v of vars) if (v.written) v.written.beforeApplied = appliedBefore(v, tl);

  // The time range of the whole run: the record, and the steps and lines that the run decided.
  let end = recordedTo ?? 0;
  for (const step of tl.steps) {
    if (step.status === 'not_run') continue;
    for (const tVal of [step.start_ms, step.at_ms, step.end_ms])
      if (isNum(tVal)) end = Math.max(end, tVal);
  }
  for (const l of lines)
    for (const tVal of [l.from_ms, l.to_ms]) if (isNum(tVal)) end = Math.max(end, tVal);
  for (const v of vars) {
    for (const s of [v.written, v.sampled]) {
      if (s && s.t.length) end = Math.max(end, s.t[s.t.length - 1]);
      if (s && Array.isArray(s.availability) && s.availability.length) {
        end = Math.max(end, s.availability[s.availability.length - 1].at_ms);
      }
      if (s && Array.isArray(s.gaps) && s.gaps.length) {
        for (const g of s.gaps) {
          if (isNum(g.after_ms)) end = Math.max(end, g.after_ms);
          if (isNum(g.before_ms)) end = Math.max(end, g.before_ms);
        }
      }
    }
  }
  if (failure && isNum(failure.at)) end = Math.max(end, failure.at);
  const margin = Math.max(timeStep ?? 0, end * 0.04, end > 0 ? 0 : 10);
  const domain: TimelineView = [0, end + margin];

  const inputs = vars.filter((v) => v.info.written === true || (v.written && !v.info.watched));
  const others = vars.filter((v) => !inputs.includes(v));
  const findings = Array.isArray(tl.findings) ? tl.findings.filter((x) => isObject(x)) : [];
  const dropped =
    isObject(tl.limits) && Array.isArray(tl.limits.dropped)
      ? tl.limits.dropped.filter((x) => isObject(x))
      : [];
  const rawEvents = Array.isArray(tl.events) ? tl.events : [];
  const events: EcuEventModel[] = [];
  for (let i = 0; i < rawEvents.length; i++) {
    const ev = rawEvents[i];
    if (!isObject(ev) || !isNum(ev.at_ms)) continue;
    const level = nonEmptyString(ev.level) ?? 'info';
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
    events.push({
      index: events.length,
      atMs: ev.at_ms,
      participant: typeof ev.participant === 'string' ? ev.participant : '',
      ...(generation !== undefined ? { generation } : {}),
      ...(generationReset !== undefined ? { generationReset } : {}),
      level,
      text: typeof ev.text === 'string' ? ev.text : '',
    });
    end = Math.max(end, ev.at_ms);
  }
  const eventsDropped =
    isObject(tl.limits) && Array.isArray(tl.limits.events_dropped)
      ? tl.limits.events_dropped.filter(
          (d) =>
            isObject(d) &&
            ((isNum(d.dropped) && d.dropped > 0) ||
              (isNum(d.agent_dropped) && d.agent_dropped > 0)),
        )
      : [];
  const rawCanFrames = Array.isArray(tl.can_frames) ? tl.can_frames : [];
  const canFrames: CanFrameModel[] = [];
  for (let i = 0; i < rawCanFrames.length; i++) {
    const fr = rawCanFrames[i];
    if (!isObject(fr) || !isNum(fr.at_ms) || !isNum(fr.id)) continue;
    const id = Math.trunc(fr.id) >>> 0;
    const extended = Boolean(fr.extended);
    const dlc = isNum(fr.dlc) ? Math.trunc(fr.dlc) : 0;
    const data = typeof fr.data === 'string' ? fr.data.toUpperCase() : '';
    const rtr = fr.rtr === true;
    const fd = fr.fd === true;
    const j1939 = extended ? decodeJ1939Id(id) : null;
    canFrames.push({
      index: canFrames.length,
      atMs: fr.at_ms,
      network: typeof fr.network === 'string' ? fr.network : '',
      id,
      idHex: formatCanIdHex(id, extended),
      extended,
      dlc,
      data,
      dataSpaced: formatCanDataHex(data),
      rtr,
      fd,
      j1939,
    });
    end = Math.max(end, fr.at_ms);
  }
  const canDropped =
    isObject(tl.limits) && Array.isArray(tl.limits.can_dropped)
      ? tl.limits.can_dropped.filter(
          (d) =>
            isObject(d) &&
            ((isNum(d.dropped) && d.dropped > 0) ||
              (isNum(d.untimed_dropped) && d.untimed_dropped > 0)),
        )
      : [];
  const eventsRecording = readEventsRecording(tl);
  const canLog = readCanLogMeta(tl.can_log);
  const faults = readFaults(tl.faults);
  const peerGenerations: RawPeerGeneration[] = Array.isArray(tl.peer_generations)
    ? tl.peer_generations.filter(isObject).map((g) => ({ ...g }))
    : [];
  let hasAppliedFault = false;
  for (const fault of faults) {
    if (fault.applied && fault.effectiveEndMs !== null) {
      hasAppliedFault = true;
      end = Math.max(end, fault.effectiveEndMs);
    }
  }
  const finalMargin = Math.max(timeStep ?? 0, end * 0.04, end > 0 ? 0 : 10);
  const finalDomain: TimelineView = [0, end + finalMargin];
  return {
    tl,
    isManual,
    name: sc ? nonEmptyString(sc.name) : null,
    caseName: sc ? nonEmptyString(sc.case) : null,
    status: sc ? sc.status : null,
    recordedTo,
    overAt: sc && isNum(sc.over_at_ms) ? sc.over_at_ms : null,
    timeStep,
    steps: tl.steps,
    simGroups: sameStartGroups(tl.steps),
    lines,
    vars,
    byName,
    inputs,
    others,
    failure,
    findings,
    dropped,
    events,
    eventGroups: groupEventsByTime(events),
    eventsDropped,
    eventsRecording,
    canFrames,
    canDropped,
    canLog,
    faults,
    peerGenerations,
    late: findings.some((f) => f.code === 'control-link-late-values'),
    domain: events.length > 0 || canFrames.length > 0 || hasAppliedFault ? finalDomain : domain,
  };
}

/** Whether a variable had any recorded value change in [at - windowMs, min(recordedTo, at + windowMs)] (or [at - windowMs, at] without a post-failure tail). */
export function variableChangedNear(
  v: VariableModel,
  at: number | null,
  windowMs: number,
  recordedTo: number | null = null,
): boolean {
  if (!isNum(at)) return false;
  const from = at - windowMs;
  const to = isNum(recordedTo) && recordedTo > at ? Math.min(recordedTo, at + windowMs) : at;
  for (const series of [v.written, v.sampled]) {
    if (!series || !series.t.length) continue;
    for (let i = 0; i < series.t.length; i++) {
      const tVal = series.t[i];
      if (tVal < from || tVal > to) continue;
      if (i === 0 ? tVal > 0 : series.v[i] !== series.v[i - 1]) return true;
    }
  }
  return false;
}

/** Builds the additive `load` event detail from a parsed model. */
export function modelMetadata(
  model: TimelineModel,
  file?: string | null,
): VehicleSilTimelineLoadDetail {
  const f = model.failure;
  const related = new Set<string>();
  if (f) {
    for (const c of f.conditions) {
      if (typeof c.variable === 'string') related.add(c.variable);
      if (Array.isArray(c.compared)) {
        for (const rhs of c.compared) {
          if (typeof rhs.variable === 'string') related.add(rhs.variable);
        }
      }
    }
    for (const w of f.writes) {
      if (typeof w.variable === 'string') related.add(w.variable);
    }
    if (f.step) {
      if (isObject(f.step.watch) && Array.isArray(f.step.watch.conditions)) {
        for (const wc of f.step.watch.conditions) {
          if (!isObject(wc)) continue;
          if (typeof wc.variable === 'string') related.add(wc.variable);
          if (Array.isArray(wc.compare)) {
            for (const cmp of wc.compare) {
              const target = compareTarget(cmp);
              if (target) related.add(target);
            }
          }
        }
      }
      for (const l of model.lines) {
        if (l.step === f.step.index && typeof l.variable === 'string') related.add(l.variable);
      }
      // Include signals written at the exact same virtual start timestamp as the failed step.
      if (isNum(f.step.start_ms)) {
        const simAt = f.step.start_ms;
        const simStepIndices = new Set(
          model.steps.filter((st) => st.start_ms === simAt).map((st) => st.index),
        );
        for (const l of model.lines) {
          if (
            l.step !== null &&
            l.step !== undefined &&
            simStepIndices.has(l.step) &&
            typeof l.variable === 'string'
          )
            related.add(l.variable);
        }
        for (const v of model.vars) {
          if (v.written && v.written.t.includes(simAt)) related.add(v.name);
        }
      }
    } else if (isNum(f.at)) {
      for (const v of model.vars) {
        if (v.written && (v.written.notAppliedFrom !== null || v.written.t.includes(f.at))) {
          related.add(v.name);
        }
      }
    }
  }
  const nearWindow = Math.max(150, (model.timeStep ?? 10) * 15);
  return {
    file: file ?? null,
    manual: Boolean(model.isManual),
    scenario: model.name ?? null,
    status: model.status ?? 'manual',
    start: model.domain[0],
    end: model.domain[1],
    recordedTo: model.recordedTo,
    stepCount: model.steps.length,
    eventCount: model.events.length,
    eventsRecording: model.eventsRecording,
    canFrameCount: model.canFrames.length,
    canLog: model.canLog ? { ...model.canLog } : null,
    failure: f
      ? {
          step: f.step ? f.step.index : null,
          at: f.at,
          name: f.name,
          text: f.step && typeof f.step.text === 'string' ? f.step.text : (f.code ?? ''),
          message: f.message,
          conditions: f.conditions.map((c) => ({
            variable: c.variable,
            compare: c.compare,
            valueText: c.valueText,
            sampleMs: c.sampleMs,
            compared: Array.isArray(c.compared)
              ? c.compared.map((rhs) => ({
                  variable: rhs.variable,
                  valueText: rhs.valueText,
                  sampleMs: rhs.sampleMs,
                }))
              : [],
          })),
          writes: f.writes.map((w) => ({
            variable: w.variable,
            at: w.at,
            valueText: w.valueText,
            applied: w.applied,
            cause: w.cause,
          })),
        }
      : null,
    variables: model.vars.map((v) => ({
      name: v.name,
      participant: v.participant,
      type: typeof v.info.type === 'string' ? v.info.type : 'unknown',
      causality: typeof v.info.causality === 'string' ? v.info.causality : null,
      unit: typeof v.info.unit === 'string' ? v.info.unit : '',
      written: Boolean(v.info.written || v.written),
      watched: Boolean(v.info.watched),
      recorded: Boolean(v.info.recorded),
      failing: v.failing,
      relatedToFailure: v.failing || related.has(v.name),
      changedNearFailure:
        f && isNum(f.at) ? variableChangedNear(v, f.at, nearWindow, model.recordedTo) : false,
    })),
    faults: model.faults.map((fault) => ({
      ...fault,
      dropCounts: { ...fault.dropCounts },
    })),
  };
}
