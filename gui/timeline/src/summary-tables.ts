import type { TimelineContext } from './context.ts';
import { cols, h } from './dom.ts';
import {
  callStackFrames,
  fmtMs,
  fmtValue,
  isRoundedInteger,
  stepDisplayLine,
  stepFile,
} from './format.ts';
import { writeWords } from './layout.ts';
import { KNOWN, isNum, isObject, knows, nonEmptyString, stepFailureOf } from './types.ts';
import type {
  FailureModel,
  FailureWriteModel,
  RawFailedCondition,
  RawStep,
  TimelineModel,
} from './types.ts';

export function statusClass(st: unknown): string {
  return knows(KNOWN.stepStatus, st) || st === 'incomplete' ? String(st) : 'unknown';
}

export function appliedIcon(applied: boolean | null): HTMLElement {
  return h('span', {
    class: 'icon',
    'aria-hidden': 'true',
    text: applied === true ? '✓' : applied === false ? '✗' : '?',
  });
}

export function renderHeader(c: TimelineContext, m: TimelineModel): void {
  const tl = m.tl;
  const sc = isObject(tl.scenario) ? tl.scenario : null;
  const configFile = nonEmptyString(tl.file);
  const titleEl = c.$('title');
  if (titleEl) {
    titleEl.textContent = m.isManual
      ? configFile
        ? c.t('manual.titleFile', { file: configFile })
        : c.t('manual.title')
      : (m.name ?? c.t('page.noName'));
  }
  const status = m.isManual
    ? null
    : h('span', {
        class: `badge st-${statusClass(m.status)}`,
        title: String(m.status),
        text: c.statusWord(m.status),
      });
  const facts = (
    [
      ['fact.file', c.state.file],
      ['fact.scenario', sc ? sc.file : null],
      ['fact.case', sc ? nonEmptyString(sc.case) : null],
      ['fact.configuration', tl.file],
      ['fact.variant', tl.variant],
      ['fact.timeStep', m.timeStep !== null ? fmtMs(m.timeStep) : null],
      [
        'fact.recordedTo',
        m.recordedTo !== null
          ? m.failure && isNum(m.failure.at) && m.recordedTo > m.failure.at
            ? c.t('fact.recordedToAfterFailure', {
                to: fmtMs(m.recordedTo),
                tail: fmtMs(m.recordedTo - m.failure.at),
              })
            : fmtMs(m.recordedTo)
          : c.t('fact.nothingRecorded'),
      ],
      ['fact.version', tl.vehicle_sil],
    ] as [string, unknown][]
  ).filter(([, v]) => v !== null && v !== undefined);
  const params = Array.isArray(tl.params) ? tl.params.filter((p) => isObject(p)) : [];
  const items: HTMLElement[] = [];
  if (status) items.push(status);
  items.push(
    ...facts.map(([k, v]) =>
      h('span', { class: 'fact' }, h('span', { class: 'muted', text: `${c.t(k)} ` }), String(v)),
    ),
    ...params.map((p) =>
      h(
        'span',
        { class: 'fact' },
        h('span', { class: 'muted', text: `${c.t('fact.param')} ` }),
        `${p.name} = ${fmtValue(p.value)}`,
        h('span', { class: 'muted', text: ` (${p.from})` }),
      ),
    ),
  );
  c.$('facts')?.replaceChildren(...items);
}

export function renderConditions(
  c: TimelineContext,
  f: FailureModel,
  m: TimelineModel,
): HTMLElement {
  let anyRounded = false;
  const stepFail = stepFailureOf(f.step);
  const rawFailed =
    stepFail && Array.isArray(stepFail.conditions)
      ? stepFail.conditions.filter((c): c is RawFailedCondition => isObject(c))
      : [];
  const watchConds =
    isObject(f.step?.watch) && Array.isArray(f.step.watch.conditions)
      ? f.step.watch.conditions
      : [];
  const items = f.conditions.map((cond, idx) => {
    const what = `${cond.variable ?? '?'} ${cond.compare ?? ''}`.trim();
    const lhsInfo = m && cond.variable ? m.byName.get(cond.variable)?.info : null;
    if (isRoundedInteger(cond.value, lhsInfo)) anyRounded = true;
    const fc = rawFailed[idx];
    const wc = isObject(fc) && typeof fc.condition === 'number' ? watchConds[fc.condition] : null;
    const compareItems =
      isObject(fc) && Array.isArray(fc.expected)
        ? fc.expected
        : isObject(wc) && Array.isArray(wc.compare)
          ? wc.compare
          : [];
    for (const comp of compareItems) {
      if (
        isObject(comp) &&
        (isRoundedInteger(comp.value, lhsInfo) || isRoundedInteger(comp.tolerance, lhsInfo))
      ) {
        anyRounded = true;
      }
    }
    let got: string;
    const hasExpectedAvail = typeof cond.expectedAvailability === 'string';
    const hasExpectedTrans = typeof cond.expectedTransition === 'string';
    if (hasExpectedTrans) {
      const actualPart =
        cond.valueText !== null
          ? c.t('conditions.was', { value: cond.valueText }) +
            (cond.sampleMs !== null ? c.t('conditions.sampleOf', { at: fmtMs(cond.sampleMs) }) : '')
          : cond.transitionReason === 'non_finite' && cond.sampleMs !== null
            ? c.t('conditions.was', { value: 'non-finite' }) +
              c.t('conditions.sampleOf', { at: fmtMs(cond.sampleMs) })
            : c.t('conditions.noValue');
      const prevPart =
        cond.previousSampleMs !== null && cond.previousSampleMs !== undefined
          ? c.t('conditions.transPrev', {
              value: cond.previousText ?? 'null',
              at: fmtMs(cond.previousSampleMs),
            })
          : '';
      let reasonPart = '';
      switch (cond.transitionReason) {
        case 'no_prior_sample':
          reasonPart = c.t('conditions.transNoPriorSample');
          break;
        case 'no_new_sample_at_time':
          reasonPart = c.t('conditions.transNoNewSampleAtTime');
          break;
        case 'generation_reset':
          reasonPart = c.t('conditions.transGenerationReset');
          break;
        case 'sequence_gap':
          reasonPart = c.t('conditions.transSequenceGap');
          break;
        case 'disconnected':
          reasonPart = c.t('conditions.transDisconnected');
          break;
        case 'non_finite':
          reasonPart = c.t('conditions.transNonFinite');
          break;
        default:
          break;
      }
      got = reasonPart
        ? `${reasonPart}${c.t('conditions.availSep')}${actualPart}${prevPart}`
        : `${actualPart}${prevPart}`;
    } else if (hasExpectedAvail) {
      const avSince = cond.availabilitySinceMs ?? null;
      const avSeen = cond.availabilityMs ?? null;
      const avTimes =
        avSince !== null && avSeen !== null
          ? c.t('conditions.availTimes', { since: fmtMs(avSince), seen: fmtMs(avSeen) })
          : avSince !== null
            ? c.t('conditions.availSince', { since: fmtMs(avSince) })
            : avSeen !== null
              ? c.t('conditions.availSeenAt', { seen: fmtMs(avSeen) })
              : '';
      const avStateText = cond.actualAvailability ?? c.t('readout.availabilityNone');
      let availGot: string;
      switch (cond.availabilityReason) {
        case 'not_reported':
          availGot = c.t('conditions.availNotReported');
          break;
        case 'no_sample_yet':
          availGot = c.t('conditions.availNoSampleYet');
          break;
        case 'no_sample_in_window':
          availGot = c.t('conditions.availNoSampleInWindow');
          break;
        case 'disconnected':
          availGot = c.t('conditions.availDisconnected');
          break;
        case 'no_value_since_availability':
          availGot = c.t('conditions.availNoValueSince', { state: avStateText, times: avTimes });
          break;
        default:
          availGot = c.t('conditions.availWas', { state: avStateText, times: avTimes });
          break;
      }
      if (compareItems.length === 0) {
        got = availGot;
      } else {
        let valGot: string;
        if (cond.valueText !== null) {
          valGot =
            c.t('conditions.was', { value: cond.valueText }) +
            (cond.sampleMs !== null
              ? c.t('conditions.sampleOf', { at: fmtMs(cond.sampleMs) })
              : '');
        } else if (cond.mode === 'during') {
          valGot = c.t('conditions.noSample');
        } else {
          valGot = c.t('conditions.noValue');
        }
        got =
          cond.availabilityReason !== null && cond.availabilityReason !== undefined
            ? `${availGot}${c.t('conditions.availSep')}${valGot}`
            : `${valGot}${c.t('conditions.availSep')}${availGot}`;
      }
    } else if (cond.valueText !== null)
      got =
        c.t('conditions.was', { value: cond.valueText }) +
        (cond.sampleMs !== null ? c.t('conditions.sampleOf', { at: fmtMs(cond.sampleMs) }) : '');
    else if (cond.mode === 'during') got = c.t('conditions.noSample');
    else got = c.t('conditions.noValue');
    const parts: (HTMLElement | string)[] = [h('code', { text: what }), `: ${got}`];
    if (Array.isArray(cond.compared) && cond.compared.length) {
      parts.push(c.t('conditions.while'));
      cond.compared.forEach((rhs, i) => {
        if (i > 0) parts.push(c.t('conditions.comparedSep'));
        const rhsInfo = m && rhs.variable ? m.byName.get(rhs.variable)?.info : null;
        if (isRoundedInteger(rhs.value, rhsInfo)) anyRounded = true;
        parts.push(h('code', { text: rhs.variable ?? '?' }));
        if (rhs.valueText !== null) {
          parts.push(
            c.t('conditions.comparedValue', { value: rhs.valueText }) +
              (rhs.sampleMs !== null
                ? c.t('conditions.sampleOf', { at: fmtMs(rhs.sampleMs) })
                : ''),
          );
        } else if (cond.mode === 'during') {
          parts.push(c.t('conditions.comparedNoSample'));
        } else {
          parts.push(c.t('conditions.comparedNoValue'));
        }
      });
    }
    return h('li', {}, ...parts);
  });
  return h(
    'div',
    {},
    h('h4', { text: c.t('conditions.heading') }),
    h('ul', { 'data-testid': 'failed-conditions' }, ...items),
    anyRounded
      ? h('p', {
          class: 'note small',
          'data-testid': 'conditions-rounded-note',
          text: c.t('conditions.rounded', { max: Number.MAX_SAFE_INTEGER }),
        })
      : null,
  );
}

export function renderWrites(c: TimelineContext, f: FailureModel): HTMLElement {
  const words = writeWords(f, c.t);
  const label = (w: FailureWriteModel) =>
    w.applied === true
      ? c.t('writes.applied')
      : w.applied === false
        ? c.t('writes.notApplied')
        : c.t('writes.notKnown');
  return h(
    'div',
    {},
    h('h4', { text: words.heading }),
    h('p', { class: 'muted small', 'data-testid': 'failed-writes-explained' }, words.explain),
    h(
      'table',
      { class: 'writes', 'data-testid': 'failed-writes' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ...['writes.colVariable', 'writes.colValue', 'writes.colInEcu', 'writes.colCause'].map(
            (x) => h('th', { scope: 'col', text: c.t(x) }),
          ),
        ),
      ),
      h(
        'tbody',
        {},
        ...f.writes.map((w) =>
          h(
            'tr',
            { class: w.cause ? 'cause' : null },
            h('td', {}, h('code', { text: w.variable })),
            h('td', { text: w.valueText }),
            h(
              'td',
              { class: `applied-${String(w.applied)}` },
              appliedIcon(w.applied),
              ` ${label(w)}`,
            ),
            h('td', { text: words.cause(w) }),
          ),
        ),
      ),
    ),
  );
}

export function renderSummary(c: TimelineContext, m: TimelineModel): void {
  const box = c.$('summary');
  if (!box) return;
  const parts: HTMLElement[] = [];
  const f = m.failure;
  if (f) {
    const step = f.step;
    const scFile = m.tl.scenario?.file ?? null;
    if (step) {
      const stepName = nonEmptyString(step.name);
      const failFile = stepFile(step, scFile) || '';
      const failLine = stepDisplayLine(step);
      const failWhere =
        failFile || failLine !== null
          ? c.t('failure.where', { line: failLine, file: failFile })
          : null;
      const where = [step.kind, stepName, failWhere, f.code].filter(Boolean).join(' · ');
      const frames = callStackFrames(step.call_stack, scFile, c.t);
      const stepHeading = isNum(f.at)
        ? c.t('failure.heading', { step: step.index, at: fmtMs(f.at) })
        : c.t('failure.stepHeadingUnknown', { step: step.index });
      parts.push(
        h(
          'div',
          { class: 'banner bad', 'data-testid': 'failure' },
          h('h3', { text: stepHeading }),
          h('p', { class: 'muted small', text: `${where} · ${step.text}` }),
          frames.length
            ? h(
                'p',
                { class: 'muted small', 'data-testid': 'failure-call-stack' },
                `${c.t('failure.calledFrom')} ${frames.join(' → ')}`,
              )
            : null,
          f.message
            ? h('p', { class: 'message', 'data-testid': 'failure-message', text: f.message })
            : null,
          f.conditions.length ? renderConditions(c, f, m) : null,
          f.writes.length ? renderWrites(c, f) : null,
        ),
      );
    } else {
      const failFile = f.file && f.file !== scFile ? f.file : '';
      const failLine = f.line;
      const failWhere =
        failFile || failLine !== null
          ? c.t('failure.where', { line: failLine, file: failFile })
          : null;
      const where = [f.name, failWhere, f.code].filter(Boolean).join(' · ');
      const frames = callStackFrames(f.callStack, scFile, c.t);
      const headingText = isNum(f.at)
        ? c.t('failure.scenarioHeading', { at: fmtMs(f.at) })
        : c.t('failure.scenarioHeadingUnknown');
      parts.push(
        h(
          'div',
          { class: 'banner bad', 'data-testid': 'failure' },
          h('h3', { text: headingText }),
          where ? h('p', { class: 'muted small', text: where }) : null,
          frames.length
            ? h(
                'p',
                { class: 'muted small', 'data-testid': 'failure-call-stack' },
                `${c.t('failure.calledFrom')} ${frames.join(' → ')}`,
              )
            : null,
          f.message
            ? h('p', { class: 'message', 'data-testid': 'failure-message', text: f.message })
            : null,
        ),
      );
    }
  } else if (m.isManual) {
    let heading: string;
    if (m.recordedTo === null) {
      heading = c.t('manual.nothingRecorded');
    } else {
      const to = fmtMs(m.recordedTo);
      const hasVars = m.vars.length > 0;
      const hasEvents = m.events.length > 0;
      const hasCan = m.canFrames.length > 0;
      const streamCount = (hasVars ? 1 : 0) + (hasEvents ? 1 : 0) + (hasCan ? 1 : 0);
      if (streamCount === 0) {
        heading = Array.isArray(m.tl.can_frames)
          ? c.t('manual.recordedEmptyAllTo', { to })
          : c.t('manual.recordedEmptyTo', { to });
      } else if (streamCount === 1) {
        if (hasVars) heading = c.t('manual.recordedTo', { count: m.vars.length, to });
        else if (hasEvents)
          heading = c.t('manual.recordedEventsTo', { count: m.events.length, to });
        else heading = c.t('manual.recordedCanTo', { count: m.canFrames.length, to });
      } else {
        const items: string[] = [];
        if (hasVars) items.push(c.t('manual.partSignals', { count: m.vars.length }));
        if (hasEvents) items.push(c.t('manual.partEvents', { count: m.events.length }));
        if (hasCan) items.push(c.t('manual.partCan', { count: m.canFrames.length }));
        heading = c.t('manual.recordedSummaryTo', {
          items: items.join(c.t('manual.partSep')),
          to,
        });
      }
    }
    parts.push(
      h(
        'div',
        { class: 'banner', 'data-testid': 'manual-summary' },
        h('h3', { text: heading }),
        ...m.findings
          .filter((x) => x.severity === 'error' && typeof x.message === 'string')
          .map((x) => h('p', { class: 'message', text: `${x.code}: ${x.message}` })),
      ),
    );
  } else if (m.status === 'passed') {
    const n = m.steps.length;
    const skipped = m.steps.filter((x) => x.status === 'skipped').length;
    parts.push(
      h(
        'div',
        { class: 'banner ok', 'data-testid': 'passed' },
        h('h3', { text: n === 0 ? c.t('passed.noSteps') : c.t('passed.heading', { count: n }) }),
        skipped ? h('p', { text: c.t('passed.skipped', { count: skipped }) }) : null,
      ),
    );
  } else {
    const msgText =
      m.status === 'not_run'
        ? c.t('notDecided.notRun')
        : m.status === 'incomplete'
          ? c.t('notDecided.incomplete')
          : c.t('notDecided.unknown', { status: m.status });
    parts.push(
      h(
        'div',
        { class: 'banner warn', 'data-testid': 'not-decided' },
        h('h3', { text: c.t('notDecided.heading', { status: c.statusWord(m.status) }) }),
        h('p', { text: msgText }),
        ...m.findings
          .filter((x) => x.severity === 'error' && typeof x.message === 'string')
          .map((x) => h('p', { class: 'message', text: `${x.code}: ${x.message}` })),
      ),
    );
  }
  if (m.dropped.length) {
    parts.push(
      h(
        'div',
        { class: 'banner warn small' },
        h('strong', { text: c.t('dropped.heading') }),
        c.t('dropped.text'),
        m.dropped
          .map((d) =>
            c.t('dropped.item', {
              variable: d.variable,
              source: d.source,
              count: d.dropped,
              from: fmtMs(d.dropped_from_ms),
              to: fmtMs(d.dropped_before_ms),
            }),
          )
          .join('; '),
        '.',
      ),
    );
  }
  if (m.late) {
    parts.push(
      h(
        'div',
        { class: 'banner warn small' },
        h('strong', { text: c.t('late.heading') }),
        c.t('late.text'),
      ),
    );
  }
  if (m.faults.length > 0) {
    const applied = m.faults.filter((fault) => fault.applied).length;
    const unapplied = m.faults.length - applied;
    parts.push(
      h('div', {
        id: 'summary-faults',
        class: 'banner warn small',
        'data-testid': 'faults-summary',
        text: c.t('faults.summaryCount', {
          total: m.faults.length,
          applied,
          unapplied,
        }),
      }),
    );
  }
  box.replaceChildren(...parts);
}

export function renderParticipants(
  c: TimelineContext,
  m: TimelineModel,
  onRedraw: () => void,
): void {
  const names = [...new Set(m.vars.map((v) => v.participant))];
  const box = c.$('participants');
  if (!box) return;
  if (names.length < 2 || c.options.variables !== null) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren(
    h('span', { class: 'muted', text: `${c.t('participants.label')} ` }),
    ...names.map((p) =>
      h(
        'label',
        { class: 'chip' },
        h('input', {
          type: 'checkbox',
          checked: !c.state.hidden.has(p),
          onchange: (e) => {
            const target = e.target as HTMLInputElement;
            if (target.checked) c.state.hidden.delete(p);
            else c.state.hidden.add(p);
            onRedraw();
          },
        }),
        ` ${p}`,
      ),
    ),
  );
}

export function renderTables(
  c: TimelineContext,
  m: TimelineModel,
  onShowStep: (st: RawStep, scroll: boolean) => void,
): void {
  const scFile = m.tl.scenario?.file ?? null;
  const stepRows = m.steps.map((st) => {
    const result =
      st.message ??
      (typeof st.expect_skipped === 'string'
        ? c.t('step.expectSkipped', { why: st.expect_skipped })
        : '');
    const canShow = isNum(st.start_ms);
    const stFile = nonEmptyString(st.file);
    const stLineNum = stepDisplayLine(st);
    const stLine = stLineNum !== null ? String(stLineNum) : '';
    const lineCell =
      stFile && stFile !== scFile ? (stLine ? `${stFile}:${stLine}` : stFile) : stLine;
    const stName = nonEmptyString(st.name);
    const stFrames = callStackFrames(st.call_stack, scFile, c.t);
    return h(
      'tr',
      {
        class:
          [st.status === 'failed' ? 'failed-row' : '', st.index === c.state.step ? 'selected' : '']
            .filter(Boolean)
            .join(' ') || null,
        'data-step': st.index,
      },
      h(
        'td',
        {},
        canShow
          ? h('button', {
              type: 'button',
              class: 'link',
              title: c.t('step.showOnChart'),
              onclick: () => onShowStep(st, true),
              text: `#${st.index}`,
            })
          : `#${st.index}`,
      ),
      h('td', { text: lineCell }),
      h('td', { text: String(st.kind) }),
      h(
        'td',
        {},
        h('span', {
          class: `badge st-${statusClass(st.status)}`,
          title: String(st.status),
          text: c.statusWord(st.status),
        }),
      ),
      h('td', { class: 'num', text: fmtMs(st.start_ms) }),
      h('td', { class: 'num', text: fmtMs(st.at_ms) }),
      h('td', { class: 'num', text: fmtMs(st.end_ms) }),
      h(
        'td',
        {},
        stName ? h('strong', { text: `${stName} · ` }) : null,
        String(st.text ?? ''),
        stFrames.length
          ? h('div', {
              class: 'muted small',
              text: `${c.t('failure.calledFrom')} ${stFrames.join(' → ')}`,
            })
          : null,
      ),
      h('td', { text: result }),
    );
  });
  const lineRows = m.lines.map((l) =>
    h(
      'tr',
      {},
      h('td', { text: String(l.index) }),
      h('td', {}, h('code', { text: String(l.variable) })),
      h('td', { text: String(l.kind) }),
      h('td', {
        text: l.step === null || l.step === undefined ? c.t('line.inputs') : `#${l.step}`,
      }),
      h('td', { class: 'num', text: fmtMs(l.from_ms) }),
      h('td', { class: 'num', text: fmtMs(l.to_ms) }),
      h('td', {
        text:
          l.base === null || l.base === undefined
            ? ''
            : `${fmtValue(l.base, m.byName.get(l.variable)?.info, true)} (${l.base_source})`,
      }),
      h('td', { text: String(l.text ?? '') }),
    ),
  );
  const findingRows = m.findings.map((x) => {
    const fFile = nonEmptyString(x.file);
    const fLine = x.line === null || x.line === undefined ? '' : String(x.line);
    const fWhere = fFile && fFile !== scFile ? (fLine ? `${fFile}:${fLine}` : fFile) : fLine;
    return h(
      'tr',
      {},
      h('td', { text: String(x.severity ?? '') }),
      h('td', {}, h('code', { text: String(x.code) })),
      h('td', { text: fWhere }),
      h('td', { text: String(x.message ?? c.t('finding.codeOnly')) }),
    );
  });
  const table = (caption: string, heads: string[], rows: HTMLElement[], testid: string) =>
    h(
      'details',
      { open: true },
      h('summary', { text: c.t('tables.count', { caption, count: rows.length }) }),
      rows.length
        ? h(
            'div',
            { class: 'table-wrap' },
            h(
              'table',
              { 'data-testid': testid },
              h('thead', {}, h('tr', {}, ...heads.map((x) => h('th', { scope: 'col', text: x })))),
              h('tbody', {}, ...rows),
            ),
          )
        : h('p', { class: 'muted', text: c.t('tables.none') }),
    );
  const tablesEl = c.$('tables');
  if (!tablesEl) return;
  if (m.isManual) {
    const children: HTMLElement[] = [];
    if (findingRows.length > 0) {
      children.push(
        table(
          c.t('tables.findings'),
          cols(c.t, 'severity', 'code', 'line', 'message'),
          findingRows,
          'findings-table',
        ),
      );
    }
    tablesEl.replaceChildren(...children);
    return;
  }
  tablesEl.replaceChildren(
    table(
      c.t('tables.steps'),
      cols(c.t, 'index', 'line', 'kind', 'status', 'start', 'decided', 'end', 'step', 'result'),
      stepRows,
      'steps-table',
    ),
    table(
      c.t('tables.lines'),
      cols(c.t, 'index', 'variable', 'kind', 'step', 'from', 'to', 'base', 'text'),
      lineRows,
      'lines-table',
    ),
    table(
      c.t('tables.findings'),
      cols(c.t, 'severity', 'code', 'line', 'message'),
      findingRows,
      'findings-table',
    ),
  );
}
