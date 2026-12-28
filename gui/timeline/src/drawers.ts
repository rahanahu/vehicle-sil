import type { CanFilterState, TimelineContext } from './context.ts';
import { h } from './dom.ts';
import {
  eventSeverityClass,
  filterCanFrames,
  filterEcuEvents,
  formatEventParticipant,
} from './events-can.ts';
import type { CanTraceMode, J1939DestFilterMode } from './events-can.ts';
import { fmtMs } from './format.ts';
import { faultDirectionWord, faultEndReasonWord, faultPlacementWord } from './i18n.ts';
import {
  faultDirectionClass,
  faultDropsText,
  faultEffectiveText,
  faultPlacementClass,
  faultTargetLabel,
  faultWindowText,
  isFaultActiveAt,
} from './layout.ts';
import { faultNetworkKindBadge, isCanOpenableFault, isNum } from './types.ts';
import type { TimelineModel } from './types.ts';

function canMode(f: CanFilterState): CanTraceMode {
  return f.mode === 'j1939' ? 'j1939' : 'raw';
}

function canDestMode(f: CanFilterState): J1939DestFilterMode {
  return f.destMode === 'specific' || f.destMode === 'global' || f.destMode === 'none'
    ? f.destMode
    : 'all';
}

export const ECU_EVENTS_PAGE_LIMIT = 500;
export const CAN_FRAMES_PAGE_LIMIT = 500;

export type PinCursorCallback = (
  atMs: number,
  options?: { eventIndex?: number | null; canIndex?: number | null; faultIndex?: number | null },
) => void;

export type OpenCanCallback = (faultIndex: number) => void;

/** Computes the Δt string for an event timestamp relative to the active reference/pinned/hover cursor. */
export function eventDeltaText(c: TimelineContext, atMs: number): string {
  const st = c.state;
  const base =
    st.refCursor !== null
      ? st.refCursor
      : st.pinned && st.pinnedCursor !== null
        ? st.pinnedCursor
        : st.cursor;
  if (base === null || !isNum(base)) return '—';
  const diff = Number((atMs - base).toPrecision(6));
  if (Math.abs(diff) < 1e-9) return '0 ms';
  return `${diff > 0 ? '+' : ''}${fmtMs(diff)}`;
}

/** Renders the ECU Events honesty banner + filter chrome + table shell (visible even when hide="tables"). */
export function renderEcuEventsChrome(
  c: TimelineContext,
  m: TimelineModel,
  onPin: PinCursorCallback,
): void {
  const box = c.$('ecu-events');
  if (!box) return;
  if (m.events.length === 0 && m.eventsDropped.length === 0) {
    const statusKey =
      m.eventsRecording === 'enabled'
        ? 'events.enabledEmpty'
        : m.eventsRecording === 'disabled'
          ? 'events.recordingDisabled'
          : 'events.recordingUnknown';
    const statusClass =
      m.eventsRecording === 'enabled'
        ? ['banner', 'small'].join(' ')
        : ['banner', 'small', 'muted'].join(' ');
    box.hidden = false;
    box.replaceChildren(
      h('div', {
        class: statusClass,
        role: 'status',
        'data-testid': 'events-status-banner',
        'data-events-recording': m.eventsRecording,
        text: c.t(statusKey),
      }),
    );
    return;
  }
  box.hidden = false;
  const f = c.state.eventFilter;
  const participants = [...new Set(m.events.map((ev) => ev.participant).filter(Boolean))].sort();
  const levels = ['info', 'warning', 'error'];
  for (const ev of m.events) {
    if (ev.level && !levels.includes(ev.level)) levels.push(ev.level);
  }

  const droppedParts: string[] = [];
  for (const d of m.eventsDropped) {
    const participant = typeof d.participant === 'string' && d.participant ? d.participant : '?';
    if (isNum(d.dropped) && d.dropped > 0) {
      if (isNum(d.dropped_from_ms) && isNum(d.dropped_before_ms)) {
        droppedParts.push(
          c.t('events.droppedTimeline', {
            participant,
            count: d.dropped,
            from: fmtMs(d.dropped_from_ms),
            to: fmtMs(d.dropped_before_ms),
          }),
        );
      } else {
        droppedParts.push(c.t('events.droppedTimelineNoRange', { participant, count: d.dropped }));
      }
    }
    if (isNum(d.agent_dropped) && d.agent_dropped > 0) {
      droppedParts.push(c.t('events.droppedAgent', { participant, count: d.agent_dropped }));
    }
  }
  const droppedBanner = droppedParts.length
    ? h(
        'div',
        { class: 'banner warn small', 'data-testid': 'events-dropped-banner' },
        h('strong', { text: c.t('events.droppedHeading') }),
        droppedParts.join('; '),
        '.',
      )
    : null;

  const summaryEl = h('summary', {
    id: 'ecu-events-summary',
    text: c.t('events.count', { shown: m.events.length, total: m.events.length }),
  });

  const participantSelect = h(
    'select',
    {
      id: 'ecu-events-participant',
      'data-testid': 'ecu-events-participant',
      'aria-label': c.t('events.filterParticipant'),
      onchange: (e) => {
        c.state.eventFilter.participant = (e.target as HTMLSelectElement).value;
        c.state.eventFilter.showAll = false;
        renderEcuEventsRows(c, onPin);
      },
    },
    h('option', { value: '', text: c.t('events.allParticipants') }),
    ...participants.map((p) => h('option', { value: p, text: p })),
  );
  participantSelect.value = f.participant;

  const levelSelect = h(
    'select',
    {
      id: 'ecu-events-level',
      'data-testid': 'ecu-events-level',
      'aria-label': c.t('events.filterLevel'),
      onchange: (e) => {
        c.state.eventFilter.level = (e.target as HTMLSelectElement).value;
        c.state.eventFilter.showAll = false;
        renderEcuEventsRows(c, onPin);
      },
    },
    h('option', { value: '', text: c.t('events.allLevels') }),
    ...levels.map((lv) => h('option', { value: lv, text: lv })),
  );
  levelSelect.value = f.level;

  const searchInput = h('input', {
    id: 'ecu-events-search',
    type: 'search',
    'data-testid': 'ecu-events-search',
    'aria-label': c.t('events.searchLabel'),
    placeholder: c.t('events.searchPlaceholder'),
    oninput: (e) => {
      c.state.eventFilter.query = (e.target as HTMLInputElement).value;
      c.state.eventFilter.showAll = false;
      renderEcuEventsRows(c, onPin);
    },
  });
  searchInput.value = f.query;

  const visibleToggle = h('input', {
    id: 'ecu-events-visible-only',
    type: 'checkbox',
    'data-testid': 'ecu-events-visible-only',
    checked: f.visibleOnly,
    onchange: (e) => {
      c.state.eventFilter.visibleOnly = Boolean((e.target as HTMLInputElement).checked);
      c.state.eventFilter.showAll = false;
      renderEcuEventsRows(c, onPin);
    },
  });

  const controls =
    m.events.length > 0
      ? h(
          'div',
          { class: 'ecu-events-controls small', 'data-testid': 'ecu-events-controls' },
          participantSelect,
          levelSelect,
          searchInput,
          h(
            'label',
            { class: 'ecu-events-visible-toggle' },
            visibleToggle,
            c.t('events.visibleOnly'),
          ),
        )
      : null;

  const tableWrap =
    m.events.length > 0
      ? h(
          'div',
          { class: 'table-wrap ecu-events-wrap' },
          h(
            'table',
            { class: 'ecu-events-table small', 'data-testid': 'ecu-events-table' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                h('th', { scope: 'col', text: c.t('events.colTime') }),
                h('th', { scope: 'col', text: c.t('events.colDelta') }),
                h('th', { scope: 'col', text: c.t('events.colParticipant') }),
                h('th', { scope: 'col', text: c.t('events.colLevel') }),
                h('th', { scope: 'col', text: c.t('events.colText') }),
              ),
            ),
            h('tbody', { id: 'ecu-events-body' }),
          ),
        )
      : null;

  const panel = h(
    'details',
    { class: 'ecu-events-panel', open: true, 'data-testid': 'ecu-events-panel' },
    summaryEl,
    droppedBanner,
    controls,
    tableWrap,
    h('p', {
      id: 'ecu-events-empty',
      class: 'muted small',
      hidden: true,
      text: c.t('events.noneMatching'),
    }),
    h('div', { id: 'ecu-events-more', class: 'ecu-events-more small', hidden: true }),
  );
  box.replaceChildren(panel);
  if (m.events.length > 0) renderEcuEventsRows(c, onPin);
}

/** Rebuilds only the ECU Events table tbody rows (never touches filter inputs or focus). */
export function renderEcuEventsRows(c: TimelineContext, onPin: PinCursorCallback): void {
  const m = c.state.model;
  const tbody = c.$('ecu-events-body');
  if (!m || !tbody) return;
  const f = c.state.eventFilter;
  const matched = filterEcuEvents(m.events, {
    participant: f.participant,
    level: f.level,
    query: f.query,
    visibleOnly: f.visibleOnly,
    view: c.state.view,
  });
  const summaryEl = c.$('ecu-events-summary');
  if (summaryEl) {
    summaryEl.textContent = c.t('events.count', { shown: matched.length, total: m.events.length });
  }
  const emptyEl = c.$('ecu-events-empty');
  if (emptyEl) emptyEl.hidden = matched.length > 0;
  const limit = f.showAll ? matched.length : Math.min(matched.length, ECU_EVENTS_PAGE_LIMIT);
  const slice = matched.slice(0, limit);
  const activeAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  const rows = slice.map((ev) => {
    const lvCls = eventSeverityClass(ev.level);
    const isSelected = c.state.selectedEventIndex === ev.index;
    const isAtCursor = activeAt !== null && Math.abs(ev.atMs - activeAt) < 1e-6;
    const cls = [
      'ecu-event-row',
      isSelected ? 'selected' : '',
      isAtCursor ? 'active-at-cursor' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const pinRow = () => onPin(ev.atMs, { eventIndex: ev.index });
    return h(
      'tr',
      {
        class: cls,
        'data-testid': 'ecu-event-row',
        'data-event-index': ev.index,
        'data-event-at': ev.atMs,
        'aria-selected': isSelected || isAtCursor ? 'true' : 'false',
        tabindex: '0',
        title: c.t('events.pinRow', { at: fmtMs(ev.atMs) }),
        onclick: pinRow,
        onkeydown: (e) => {
          const ke = e as KeyboardEvent;
          if (ke.key === 'Enter' || ke.key === ' ') {
            ke.preventDefault();
            pinRow();
          }
        },
      },
      h('td', { class: 'num', text: fmtMs(ev.atMs) }),
      h('td', { class: 'num ev-delta', text: eventDeltaText(c, ev.atMs) }),
      h(
        'td',
        {},
        h('code', {
          text: formatEventParticipant(ev.participant, ev.generation, ev.generationReset),
        }),
      ),
      h('td', {}, h('span', { class: `ev-level ev-${lvCls}`, text: ev.level })),
      h('td', { text: ev.text }),
    );
  });
  tbody.replaceChildren(...rows);

  const moreEl = c.$('ecu-events-more');
  if (moreEl) {
    if (matched.length > limit) {
      moreEl.hidden = false;
      moreEl.replaceChildren(
        h('span', {
          class: 'muted',
          text: c.t('events.truncated', { shown: limit, total: matched.length }),
        }),
        h('button', {
          type: 'button',
          class: 'link',
          'data-testid': 'ecu-events-show-all',
          text: c.t('events.showAll', { count: matched.length }),
          onclick: () => {
            c.state.eventFilter.showAll = true;
            renderEcuEventsRows(c, onPin);
          },
        }),
      );
    } else {
      moreEl.hidden = true;
      moreEl.replaceChildren();
    }
  }
}

/** Updates Δt cells and active/selected row highlights in-place when cursor or ref changes. */
export function syncEcuEventsCursor(c: TimelineContext): void {
  const tbody = c.$('ecu-events-body');
  if (!tbody || !c.state.model || c.state.model.events.length === 0) return;
  const activeAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  for (const row of tbody.querySelectorAll('[data-event-index]')) {
    const evIdx = Number(row.getAttribute('data-event-index'));
    const evAt = Number(row.getAttribute('data-event-at'));
    const isSelected = c.state.selectedEventIndex === evIdx;
    const isAtCursor = activeAt !== null && Math.abs(evAt - activeAt) < 1e-6;
    row.classList.toggle('selected', isSelected);
    row.classList.toggle('active-at-cursor', isAtCursor);
    row.setAttribute('aria-selected', isSelected || isAtCursor ? 'true' : 'false');
    const deltaCell = row.querySelectorAll('.ev-delta')[0];
    if (deltaCell) deltaCell.textContent = eventDeltaText(c, evAt);
  }
}

/** Renders the CAN Frames honesty banner + filter chrome + table shell (visible even when hide="tables"). */
export function renderCanFramesChrome(
  c: TimelineContext,
  m: TimelineModel,
  onPin: PinCursorCallback,
): void {
  const box = c.$('can-frames');
  if (!box) return;
  if (m.canFrames.length === 0 && m.canDropped.length === 0 && m.canLog === null) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const f = c.state.canFilter;
  const mode = canMode(f);
  const destMode = canDestMode(f);
  const networks = [...new Set(m.canFrames.map((fr) => fr.network).filter(Boolean))].sort();
  const excludedStdCount = m.canFrames.filter((fr) => !fr.extended || !fr.j1939).length;
  const hasTpFrames = m.canFrames.some((fr) =>
    Boolean(fr.extended && fr.j1939 && (fr.j1939.pgn === 0xec00 || fr.j1939.pgn === 0xeb00)),
  );

  const droppedParts: string[] = [];
  for (const d of m.canDropped) {
    const network = typeof d.network === 'string' && d.network ? d.network : '?';
    if (isNum(d.dropped) && d.dropped > 0) {
      if (isNum(d.dropped_from_ms) && isNum(d.dropped_before_ms)) {
        droppedParts.push(
          c.t('can.droppedTimeline', {
            network,
            count: d.dropped,
            from: fmtMs(d.dropped_from_ms),
            to: fmtMs(d.dropped_before_ms),
          }),
        );
      } else {
        droppedParts.push(c.t('can.droppedTimelineNoRange', { network, count: d.dropped }));
      }
    }
    if (isNum(d.untimed_dropped) && d.untimed_dropped > 0) {
      droppedParts.push(c.t('can.droppedUntimed', { network, count: d.untimed_dropped }));
    }
  }
  const droppedBanner = droppedParts.length
    ? h(
        'div',
        { class: 'banner warn small', 'data-testid': 'can-dropped-banner' },
        h('strong', { text: c.t('can.droppedHeading') }),
        droppedParts.join('; '),
        '.',
      )
    : null;

  let canLogPreviewBanner: HTMLElement | null = null;
  if (m.canLog !== null) {
    const inlineCount = m.canFrames.length;
    const totalCount = m.canLog.totalFrames;
    const retainedCount = m.canLog.retainedFrames;
    const previewKey =
      inlineCount === 0 && totalCount > 0
        ? 'can.externalLogPreviewEmpty'
        : inlineCount < totalCount || inlineCount < retainedCount || m.canLog.droppedFrames > 0
          ? 'can.externalLogPreviewPartial'
          : 'can.externalLogPreviewComplete';
    canLogPreviewBanner = h('div', {
      class: 'banner small',
      role: 'status',
      'data-testid': 'can-log-preview-banner',
      'data-preview-kind': previewKey,
      text: c.t(previewKey, {
        inline: inlineCount,
        total: totalCount,
        retained: retainedCount,
      }),
    });
  }

  const excludedBanner =
    mode === 'j1939' && excludedStdCount > 0
      ? h('div', {
          class: 'banner can-j1939-excluded small',
          role: 'status',
          'data-testid': 'can-j1939-excluded',
          text: c.t('can.excludedStd', { count: excludedStdCount }),
        })
      : null;

  const tpNoticeBanner =
    mode === 'j1939' && hasTpFrames
      ? h('div', {
          class: 'banner can-j1939-tp-notice small',
          role: 'status',
          'data-testid': 'can-j1939-tp-notice',
          text: c.t('can.tpRawNotice'),
        })
      : null;

  const summaryEl = h('summary', {
    id: 'can-frames-summary',
    text: c.t('can.count', { shown: m.canFrames.length, total: m.canFrames.length }),
  });

  const modeToggle = h(
    'div',
    {
      class: 'can-mode-toggle',
      role: 'group',
      'aria-label': c.t('can.modeLabel'),
      'data-testid': 'can-frames-mode-toggle',
    },
    h('button', {
      type: 'button',
      class: 'can-mode-btn',
      'data-testid': 'can-frames-mode-raw',
      'aria-pressed': mode === 'raw' ? 'true' : 'false',
      text: c.t('can.modeRaw'),
      onclick: () => {
        if (canMode(c.state.canFilter) === 'raw') return;
        c.state.canFilter.mode = 'raw';
        c.state.canFilter.showAll = false;
        renderCanFramesChrome(c, m, onPin);
      },
    }),
    h('button', {
      type: 'button',
      class: 'can-mode-btn',
      'data-testid': 'can-frames-mode-j1939',
      'aria-pressed': mode === 'j1939' ? 'true' : 'false',
      text: c.t('can.modeProtocol'),
      onclick: () => {
        if (canMode(c.state.canFilter) === 'j1939') return;
        c.state.canFilter.mode = 'j1939';
        c.state.canFilter.showAll = false;
        renderCanFramesChrome(c, m, onPin);
      },
    }),
  );

  const networkSelect = h(
    'select',
    {
      id: 'can-frames-network',
      'data-testid': 'can-frames-network',
      'aria-label': c.t('can.filterNetwork'),
      onchange: (e) => {
        c.state.canFilter.network = (e.target as HTMLSelectElement).value;
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      },
    },
    h('option', { value: '', text: c.t('can.allNetworks') }),
    ...networks.map((net) => h('option', { value: net, text: net })),
  );
  networkSelect.value = f.network;

  const j1939Controls: HTMLElement[] = [];
  if (mode === 'j1939') {
    const srcInput = h('input', {
      id: 'can-frames-j1939-src',
      class: 'can-j1939-input',
      type: 'search',
      'data-testid': 'can-frames-j1939-src',
      'aria-label': c.t('can.filterSrc'),
      placeholder: c.t('can.srcPlaceholder'),
      oninput: (e) => {
        c.state.canFilter.src = (e.target as HTMLInputElement).value;
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      },
    });
    srcInput.value = f.src ?? '';

    const destAddrInput = h('input', {
      id: 'can-frames-j1939-dest-addr',
      class: 'can-j1939-input',
      type: 'search',
      'data-testid': 'can-frames-j1939-dest-addr',
      'aria-label': c.t('can.filterDestAddr'),
      placeholder: c.t('can.destAddrPlaceholder'),
      hidden: destMode !== 'specific',
      oninput: (e) => {
        c.state.canFilter.destAddr = (e.target as HTMLInputElement).value;
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      },
    });
    destAddrInput.value = f.destAddr ?? '';

    const destModeSelect = h(
      'select',
      {
        id: 'can-frames-j1939-dest-mode',
        'data-testid': 'can-frames-j1939-dest-mode',
        'aria-label': c.t('can.filterDestMode'),
        onchange: (e) => {
          const next = (e.target as HTMLSelectElement).value;
          const nextMode: J1939DestFilterMode =
            next === 'specific' || next === 'global' || next === 'none' ? next : 'all';
          c.state.canFilter.destMode = nextMode;
          c.state.canFilter.showAll = false;
          destAddrInput.hidden = nextMode !== 'specific';
          renderCanFramesRows(c, onPin);
        },
      },
      h('option', { value: 'all', text: c.t('can.destAll') }),
      h('option', { value: 'specific', text: c.t('can.destSpecific') }),
      h('option', { value: 'global', text: c.t('can.destGlobal') }),
      h('option', { value: 'none', text: c.t('can.destNone') }),
    );
    destModeSelect.value = destMode;

    const pgnInput = h('input', {
      id: 'can-frames-j1939-pgn',
      class: 'can-j1939-input',
      type: 'search',
      'data-testid': 'can-frames-j1939-pgn',
      'aria-label': c.t('can.filterPgn'),
      placeholder: c.t('can.pgnPlaceholder'),
      oninput: (e) => {
        c.state.canFilter.pgn = (e.target as HTMLInputElement).value;
        c.state.canFilter.showAll = false;
        renderCanFramesRows(c, onPin);
      },
    });
    pgnInput.value = f.pgn ?? '';

    j1939Controls.push(srcInput, destModeSelect, destAddrInput, pgnInput);
  }

  const searchInput = h('input', {
    id: 'can-frames-search',
    type: 'search',
    'data-testid': 'can-frames-search',
    'aria-label': c.t('can.searchLabel'),
    placeholder: c.t(mode === 'j1939' ? 'can.searchPlaceholderProtocol' : 'can.searchPlaceholder'),
    oninput: (e) => {
      c.state.canFilter.query = (e.target as HTMLInputElement).value;
      c.state.canFilter.showAll = false;
      renderCanFramesRows(c, onPin);
    },
  });
  searchInput.value = f.query;

  const visibleToggle = h('input', {
    id: 'can-frames-visible-only',
    type: 'checkbox',
    'data-testid': 'can-frames-visible-only',
    checked: f.visibleOnly,
    onchange: (e) => {
      c.state.canFilter.visibleOnly = Boolean((e.target as HTMLInputElement).checked);
      c.state.canFilter.showAll = false;
      renderCanFramesRows(c, onPin);
    },
  });

  const controls =
    m.canFrames.length > 0
      ? h(
          'div',
          { class: 'can-frames-controls small', 'data-testid': 'can-frames-controls' },
          modeToggle,
          networkSelect,
          ...j1939Controls,
          searchInput,
          h('label', { class: 'can-frames-visible-toggle' }, visibleToggle, c.t('can.visibleOnly')),
        )
      : null;

  const headRow =
    mode === 'j1939'
      ? h(
          'tr',
          {},
          h('th', { scope: 'col', text: c.t('can.colTime') }),
          h('th', { scope: 'col', text: c.t('can.colDelta') }),
          h('th', { scope: 'col', text: c.t('can.colBus') }),
          h('th', { scope: 'col', text: c.t('can.colSrc') }),
          h('th', { scope: 'col', text: c.t('can.colDest') }),
          h('th', { scope: 'col', text: c.t('can.colPgn') }),
          h('th', { scope: 'col', text: c.t('can.colData') }),
        )
      : h(
          'tr',
          {},
          h('th', { scope: 'col', text: c.t('can.colTime') }),
          h('th', { scope: 'col', text: c.t('can.colDelta') }),
          h('th', { scope: 'col', text: c.t('can.colNetwork') }),
          h('th', { scope: 'col', text: c.t('can.colId') }),
          h('th', { scope: 'col', text: c.t('can.colDlc') }),
          h('th', { scope: 'col', text: c.t('can.colData') }),
        );

  const tableWrap =
    m.canFrames.length > 0
      ? h(
          'div',
          { class: 'table-wrap can-frames-wrap' },
          h(
            'table',
            {
              class: 'can-frames-table small',
              'data-testid': 'can-frames-table',
              'data-mode': mode,
            },
            h('thead', {}, headRow),
            h('tbody', { id: 'can-frames-body' }),
          ),
        )
      : null;

  const panel = h(
    'details',
    { class: 'can-frames-panel', open: true, 'data-testid': 'can-frames-panel' },
    summaryEl,
    canLogPreviewBanner,
    droppedBanner,
    excludedBanner,
    tpNoticeBanner,
    controls,
    tableWrap,
    h('p', {
      id: 'can-frames-empty',
      class: 'muted small',
      hidden: true,
      text: c.t('can.noneMatching'),
    }),
    h('div', { id: 'can-frames-more', class: 'can-frames-more small', hidden: true }),
  );
  box.replaceChildren(panel);
  if (m.canFrames.length > 0) renderCanFramesRows(c, onPin);
}

/** Rebuilds only the CAN Frames table tbody rows (never touches filter inputs or focus). */
export function renderCanFramesRows(c: TimelineContext, onPin: PinCursorCallback): void {
  const m = c.state.model;
  const tbody = c.$('can-frames-body');
  if (!m || !tbody) return;
  const f = c.state.canFilter;
  const mode = canMode(f);
  const destMode = canDestMode(f);
  const matched = filterCanFrames(m.canFrames, {
    mode,
    network: f.network,
    query: f.query,
    src: f.src,
    destMode,
    destAddr: f.destAddr,
    pgn: f.pgn,
    visibleOnly: f.visibleOnly,
    view: c.state.view,
  });
  const summaryEl = c.$('can-frames-summary');
  if (summaryEl) {
    summaryEl.textContent = c.t('can.count', {
      shown: matched.length,
      total: m.canFrames.length,
    });
  }
  const emptyEl = c.$('can-frames-empty');
  if (emptyEl) emptyEl.hidden = matched.length > 0;
  const limit = f.showAll ? matched.length : Math.min(matched.length, CAN_FRAMES_PAGE_LIMIT);
  const slice = matched.slice(0, limit);
  const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  const cursorAt = pinnedAt !== null ? pinnedAt : c.state.cursor;
  let nearestDist: number | null = null;
  if (cursorAt !== null && isNum(cursorAt) && slice.length > 0) {
    for (const fr of slice) {
      const d = Math.abs(fr.atMs - cursorAt);
      if (nearestDist === null || d < nearestDist) nearestDist = d;
    }
  }
  const rows = slice.map((fr) => {
    const isSelected = c.state.selectedCanIndex === fr.index;
    const isAtCursor = pinnedAt !== null && Math.abs(fr.atMs - pinnedAt) < 1e-6;
    const isNearest =
      nearestDist !== null &&
      cursorAt !== null &&
      Math.abs(Math.abs(fr.atMs - cursorAt) - nearestDist) < 1e-9;
    const cls = [
      'can-frame-row',
      isSelected ? 'selected' : '',
      isAtCursor ? 'active-at-cursor' : '',
      isNearest ? 'nearest-to-cursor' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const pinRow = () => onPin(fr.atMs, { canIndex: fr.index });
    const rowAttrs = {
      class: cls,
      'data-testid': 'can-frame-row',
      'data-can-index': fr.index,
      'data-can-at': fr.atMs,
      'aria-selected': isSelected || isAtCursor ? 'true' : 'false',
      tabindex: '0',
      title: c.t('can.pinRow', { at: fmtMs(fr.atMs) }),
      onclick: pinRow,
      onkeydown: (e: Event) => {
        const ke = e as KeyboardEvent;
        if (ke.key === 'Enter' || ke.key === ' ') {
          ke.preventDefault();
          pinRow();
        }
      },
    };
    if (mode === 'j1939' && fr.j1939) {
      const j = fr.j1939;
      const pgnChildren: HTMLElement[] = [
        h('code', { text: j.pgnHex }),
        h('span', { class: 'can-raw-id muted', text: fr.idHex }),
      ];
      if (fr.rtr) pgnChildren.push(h('span', { class: 'can-flag', text: c.t('can.flagRtr') }));
      if (fr.fd) pgnChildren.push(h('span', { class: 'can-flag', text: c.t('can.flagFd') }));
      return h(
        'tr',
        rowAttrs,
        h('td', { class: 'num', text: fmtMs(fr.atMs) }),
        h('td', { class: 'num can-delta', text: eventDeltaText(c, fr.atMs) }),
        h('td', {}, h('code', { text: fr.network })),
        h('td', { class: 'can-j1939-src' }, h('code', { text: j.saHex })),
        h(
          'td',
          { class: 'can-j1939-dest', 'data-da-kind': j.daKind },
          j.daHex !== null
            ? h('code', { text: j.daHex })
            : h('span', { class: 'muted', text: '—' }),
        ),
        h('td', { class: 'can-j1939-pgn' }, ...pgnChildren),
        h('td', { class: 'can-data-cell' }, h('code', { text: fr.dataSpaced || '—' })),
      );
    }
    const idChildren: HTMLElement[] = [h('code', { text: fr.idHex })];
    if (fr.rtr) idChildren.push(h('span', { class: 'can-flag', text: c.t('can.flagRtr') }));
    if (fr.fd) idChildren.push(h('span', { class: 'can-flag', text: c.t('can.flagFd') }));
    return h(
      'tr',
      rowAttrs,
      h('td', { class: 'num', text: fmtMs(fr.atMs) }),
      h('td', { class: 'num can-delta', text: eventDeltaText(c, fr.atMs) }),
      h('td', {}, h('code', { text: fr.network })),
      h('td', { class: 'can-id-cell' }, ...idChildren),
      h('td', { class: 'num', text: String(fr.dlc) }),
      h('td', { class: 'can-data-cell' }, h('code', { text: fr.dataSpaced || '—' })),
    );
  });
  tbody.replaceChildren(...rows);

  const moreEl = c.$('can-frames-more');
  if (moreEl) {
    if (matched.length > limit) {
      moreEl.hidden = false;
      moreEl.replaceChildren(
        h('span', {
          class: 'muted',
          text: c.t('can.truncated', { shown: limit, total: matched.length }),
        }),
        h('button', {
          type: 'button',
          class: 'link',
          'data-testid': 'can-frames-show-all',
          text: c.t('can.showAll', { count: matched.length }),
          onclick: () => {
            c.state.canFilter.showAll = true;
            renderCanFramesRows(c, onPin);
          },
        }),
      );
    } else {
      moreEl.hidden = true;
      moreEl.replaceChildren();
    }
  }
}

/** Updates Δt cells and active/selected/nearest row highlights in-place when cursor or ref changes. */
export function syncCanFramesCursor(c: TimelineContext): void {
  const tbody = c.$('can-frames-body');
  if (!tbody || !c.state.model || c.state.model.canFrames.length === 0) return;
  const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  const cursorAt = pinnedAt !== null ? pinnedAt : c.state.cursor;
  const rows = tbody.querySelectorAll('[data-can-index]');
  let nearestDist: number | null = null;
  if (cursorAt !== null && isNum(cursorAt)) {
    for (const row of rows) {
      const frAt = Number(row.getAttribute('data-can-at'));
      const d = Math.abs(frAt - cursorAt);
      if (nearestDist === null || d < nearestDist) nearestDist = d;
    }
  }
  for (const row of rows) {
    const frIdx = Number(row.getAttribute('data-can-index'));
    const frAt = Number(row.getAttribute('data-can-at'));
    const isSelected = c.state.selectedCanIndex === frIdx;
    const isAtCursor = pinnedAt !== null && Math.abs(frAt - pinnedAt) < 1e-6;
    const isNearest =
      nearestDist !== null &&
      cursorAt !== null &&
      Math.abs(Math.abs(frAt - cursorAt) - nearestDist) < 1e-9;
    row.classList.toggle('selected', isSelected);
    row.classList.toggle('active-at-cursor', isAtCursor);
    row.classList.toggle('nearest-to-cursor', isNearest);
    row.setAttribute('aria-selected', isSelected || isAtCursor ? 'true' : 'false');
    const deltaCell = row.querySelectorAll('.can-delta')[0];
    if (deltaCell) deltaCell.textContent = eventDeltaText(c, frAt);
  }
}

/** Renders the selective communication faults drawer listing all applied and unapplied faults. */
export function renderFaultsDrawer(
  c: TimelineContext,
  m: TimelineModel,
  onPin: PinCursorCallback,
  onOpenCan: OpenCanCallback,
): void {
  const box = c.$('faults-drawer');
  if (!box) return;
  if (m.faults.length === 0) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  const rows = m.faults.map((fault) => {
    const jumpAt = fault.effectiveStartMs ?? fault.requestedStartMs;
    const isSelected = c.state.selectedFaultIndex === fault.index;
    const isAtCursor = pinnedAt !== null && isFaultActiveAt(fault, pinnedAt);
    const cls = [
      'fault-row',
      fault.applied ? 'applied' : 'unapplied',
      isSelected ? 'selected' : '',
      isAtCursor ? 'active-at-cursor' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const target = faultTargetLabel(fault);
    const kindBadge = faultNetworkKindBadge(fault.networkKind);
    const canOpen = isCanOpenableFault(fault);
    const pinRow = () => onPin(jumpAt, { faultIndex: fault.index });
    const actionCellContent = canOpen
      ? h('button', {
          type: 'button',
          class: 'fault-open-can',
          'data-testid': 'fault-open-can',
          'data-fault-index': fault.index,
          'aria-label': c.t('faults.openCanLabel', {
            at: fmtMs(jumpAt),
            index: fault.index,
            target,
            network: fault.network,
          }),
          text: c.t('faults.openCan'),
          onclick: (e) => {
            e.stopPropagation();
            onOpenCan(fault.index);
          },
        })
      : h('span', { class: 'muted', text: '—' });
    const networkCellChildren: (HTMLElement | string)[] = kindBadge
      ? [
          h('span', {
            class: 'fault-badge fault-network-kind',
            'data-testid': 'fault-network-kind',
            'data-network-kind': fault.networkKind as string,
            text: kindBadge,
          }),
          ' ',
          h('code', { text: fault.network }),
        ]
      : [h('code', { text: fault.network })];
    return h(
      'tr',
      {
        class: cls,
        'data-testid': 'fault-row',
        'data-fault-index': fault.index,
        'data-applied': fault.applied ? 'true' : 'false',
        'data-placement': fault.placement,
        'data-direction': fault.direction,
        ...(fault.networkKind ? { 'data-network-kind': fault.networkKind } : {}),
        'aria-selected': isSelected || isAtCursor ? 'true' : 'false',
        title: c.t('faults.pinRow', { at: fmtMs(jumpAt) }),
        onclick: pinRow,
      },
      h('td', { class: 'num', text: String(fault.index) }),
      h(
        'td',
        {},
        h('span', {
          class: `fault-badge ${faultPlacementClass(fault.placement)}`,
          text: faultPlacementWord(fault.placement, c.t),
        }),
      ),
      h('td', {}, ...networkCellChildren),
      h('td', {}, h('code', { text: target })),
      h(
        'td',
        {},
        h('span', {
          class: `fault-badge ${faultDirectionClass(fault.direction)}`,
          text: faultDirectionWord(fault.direction, c.t),
        }),
      ),
      h('td', {
        class: 'num',
        text: faultWindowText(fault.requestedStartMs, fault.requestedEndMs, c.t),
      }),
      h(
        'td',
        { class: 'num' },
        h('span', {
          class: `fault-effective${fault.applied ? '' : ' unapplied'}`,
          'data-testid': 'fault-effective',
          text: faultEffectiveText(fault, c.t),
        }),
      ),
      h('td', { text: faultEndReasonWord(fault.endReason, c.t) }),
      h('td', {
        class: 'num',
        text: faultDropsText(fault, c.t),
      }),
      h('td', { class: 'num', text: String(fault.matchedControllers) }),
      h('td', {}, actionCellContent),
    );
  });

  const panel = h(
    'details',
    { class: 'faults-panel', open: true, 'data-testid': 'faults-panel' },
    h('summary', {
      id: 'faults-summary',
      text: c.t('faults.drawerCount', { total: m.faults.length }),
    }),
    h(
      'div',
      { class: 'table-wrap faults-wrap' },
      h(
        'table',
        { class: 'faults-table small', 'data-testid': 'faults-table' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col', text: c.t('faults.colIndex') }),
            h('th', { scope: 'col', text: c.t('faults.colPlacement') }),
            h('th', { scope: 'col', text: c.t('faults.colNetwork') }),
            h('th', { scope: 'col', text: c.t('faults.colTarget') }),
            h('th', { scope: 'col', text: c.t('faults.colDirection') }),
            h('th', { scope: 'col', text: c.t('faults.colRequested') }),
            h('th', { scope: 'col', text: c.t('faults.colEffective') }),
            h('th', { scope: 'col', text: c.t('faults.colEndReason') }),
            h('th', { scope: 'col', text: c.t('faults.colDrops') }),
            h('th', { scope: 'col', text: c.t('faults.colMatched') }),
            h('th', { scope: 'col', text: c.t('faults.colAction') }),
          ),
        ),
        h('tbody', { id: 'faults-body' }, ...rows),
      ),
    ),
  );
  box.replaceChildren(panel);
}

/** Updates active/selected row highlights in `#faults-body` and `.fault-bar` when cursor changes. */
export function syncFaultsCursor(c: TimelineContext): void {
  const m = c.state.model;
  if (!m || m.faults.length === 0) return;
  const pinnedAt = c.state.pinned && c.state.pinnedCursor !== null ? c.state.pinnedCursor : null;
  const byIdx = new Map(m.faults.map((f) => [f.index, f]));
  const tbody = c.$('faults-body');
  if (tbody) {
    for (const row of tbody.querySelectorAll('tr[data-fault-index]')) {
      const idx = Number(row.getAttribute('data-fault-index'));
      const fault = byIdx.get(idx);
      const isSelected = c.state.selectedFaultIndex === idx;
      const isAtCursor = Boolean(pinnedAt !== null && fault && isFaultActiveAt(fault, pinnedAt));
      row.classList.toggle('selected', isSelected);
      row.classList.toggle('active-at-cursor', isAtCursor);
      row.setAttribute('aria-selected', isSelected || isAtCursor ? 'true' : 'false');
    }
  }
  const chart = c.$('chart');
  if (chart) {
    for (const bar of chart.querySelectorAll('[data-fault-bar]')) {
      const idx = Number(bar.getAttribute('data-fault-index'));
      bar.classList.toggle('selected', c.state.selectedFaultIndex === idx);
    }
  }
}
