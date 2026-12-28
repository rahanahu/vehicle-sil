import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeJ1939Id,
  filterCanFrames,
  filterEcuEvents,
  formatCanDataHex,
  formatCanIdHex,
  formatEventParticipant,
} from '../src/events-can.ts';
import { modelMetadata } from '../src/model.ts';
import { findNodes, fixture, flush, model, mount, reference, withMockDom } from './support.mjs';

test('virtual-time ECU events: parsing, grouping, filtering, ticks, drawer, pinCursor(), and events_dropped banner', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('ecu_events');
    const m = model(tl);
    assert.equal(m.events.length, 5);
    assert.equal(m.eventsDropped.length, 0);
    assert.equal(m.eventGroups.length, 3);
    // Simultaneous timestamps are grouped (0 ms: 2 info -> info; 300 ms: 1 warning -> warning; 520 ms: error+info -> error).
    assert.deepEqual(
      m.eventGroups.map((g) => [g.atMs, g.severity, g.events.length]),
      [
        [0, 'info', 2],
        [300, 'warning', 1],
        [520, 'error', 2],
      ],
    );

    // filterEcuEvents supports participant, level, text query, and visible zoom range
    assert.equal(filterEcuEvents(m.events, { participant: 'Engine' }).length, 3);
    assert.equal(filterEcuEvents(m.events, { level: 'warning' }).length, 1);
    assert.equal(filterEcuEvents(m.events, { query: 'heartbeat' }).length, 1);
    assert.equal(
      filterEcuEvents(m.events, { visibleOnly: true, view: [200, 400] })
        .map((e) => e.atMs)
        .join(','),
      '300',
    );

    const meta = modelMetadata(m, 'ecu_events.timeline.json');
    assert.equal(meta.eventCount, 5);

    // Timeline with recording.events=false shows disabled status banner, 0 events, and no events lane
    const disabledTl = reference('waits');
    const disabledMeta = modelMetadata(model(disabledTl), 'waits.timeline.json');
    assert.equal(disabledMeta.eventCount, 0);
    assert.equal(disabledMeta.eventsRecording, 'disabled');
    const Element = MockElement;
    const elDisabled = await mount(Element, disabledTl);
    assert.equal(elDisabled._shadow.getElementById('ecu-events').hidden, false);
    const disabledBanner = elDisabled._shadow.querySelectorAll(
      '[data-testid=events-status-banner]',
    )[0];
    assert.ok(disabledBanner, 'recording disabled should render status banner');
    assert.equal(disabledBanner.attrs['data-events-recording'], 'disabled');
    assert.match(disabledBanner.textContent, /recording disabled/i);
    assert.equal(elDisabled._shadow.querySelectorAll('[data-testid=ecu-event-tick]').length, 0);

    // Enabled with 0 events is distinguished from disabled and legacy unknown
    const enabledEmptyTl = {
      ...JSON.parse(JSON.stringify(disabledTl)),
      recording: { events: true },
      events: [],
      limits: {
        ...disabledTl.limits,
        events_per_participant: 2000,
        events_total: 5000,
        events_dropped: [],
      },
    };
    const elEnabledEmpty = await mount(Element, enabledEmptyTl);
    const enabledBanner = elEnabledEmpty._shadow.querySelectorAll(
      '[data-testid=events-status-banner]',
    )[0];
    assert.ok(enabledBanner, 'recording enabled with 0 events should render status banner');
    assert.equal(enabledBanner.attrs['data-events-recording'], 'enabled');
    assert.match(enabledBanner.textContent, /recording was enabled/i);
    assert.equal(elEnabledEmpty._shadow.querySelectorAll('[data-testid=ecu-event-tick]').length, 0);

    // Legacy timeline without recording metadata and without events preserves uncertainty (unknown)
    const legacyUnknownTl = JSON.parse(JSON.stringify(disabledTl));
    delete legacyUnknownTl.recording;
    const elLegacy = await mount(Element, legacyUnknownTl);
    assert.equal(
      modelMetadata(model(legacyUnknownTl), 'legacy.timeline.json').eventsRecording,
      'unknown',
    );
    const unknownBanner = elLegacy._shadow.querySelectorAll(
      '[data-testid=events-status-banner]',
    )[0];
    assert.ok(unknownBanner, 'legacy timeline should render unknown recording status banner');
    assert.equal(unknownBanner.attrs['data-events-recording'], 'unknown');
    assert.match(unknownBanner.textContent, /cannot be determined/i);
    assert.equal(elLegacy._shadow.querySelectorAll('[data-testid=ecu-event-tick]').length, 0);

    // Render ecu_events fixture even with hide="header summary help tables toolbar" (embedded mode)
    const el = new Element();
    el.hide = 'header summary help tables toolbar';
    el.data = tl;
    const cursorEvents = [];
    el.addEventListener('cursorchange', (e) => cursorEvents.push(e.detail.cursor));
    el.connectedCallback();
    await flush();

    assert.equal(el._shadow.getElementById('ecu-events').hidden, false);
    const ticks = el._shadow.querySelectorAll('[data-testid=ecu-event-tick]');
    assert.equal(ticks.length, 3);
    assert.ok(
      findNodes(
        el._shadow.getElementById('chart'),
        (n) => n.tagName === 'text' && n.textContent === '×2',
      ).length >= 2,
      'simultaneous timestamps should show ×2 badges',
    );
    const rows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(rows.length, 5);
    assert.equal(el._shadow.querySelectorAll('[data-testid=events-dropped-banner]').length, 0);

    // Clicking a row pins the waveform cursor at that exact virtual time and updates Δt
    rows[2].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 300);
    assert.equal(cursorEvents[cursorEvents.length - 1], 300);
    assert.equal(rows[2].attrs['aria-selected'], 'true');
    const deltas = el._shadow.querySelectorAll('.ev-delta').map((n) => n.textContent);
    assert.deepEqual(deltas, ['-300 ms', '-300 ms', '0 ms', '+220 ms', '+220 ms']);

    // Public pinCursor() clamps to domain, emits cursorchange, and is not clobbered by pending from/to/cursor microtasks
    assert.equal(el.pinCursor(520), true);
    assert.equal(el.cursor, 520);
    assert.equal(cursorEvents[cursorEvents.length - 1], 520);
    assert.equal(el.pinCursor(-50), true);
    assert.equal(el.cursor, 0);
    assert.equal(el.pinCursor('not-a-number'), false);

    // Synchronous el.from / el.to + el.pinCursor() must pan into view and keep the panned view after microtask flush
    el.from = 0;
    el.to = 100;
    assert.equal(el.pinCursor(520), true);
    await flush();
    assert.equal(el.cursor, 520);
    assert.ok(el.from <= 520 && el.to >= 520, `expected 520 inside [${el.from}, ${el.to}]`);

    // Synchronous el.from / el.to + in-view el.pinCursor(50) must still redraw #range, emit viewchange, and refresh visibleOnly rows
    el.resetView();
    const visibleToggle = el._shadow.getElementById('ecu-events-visible-only');
    visibleToggle.checked = true;
    visibleToggle.dispatchEvent({ type: 'change', target: visibleToggle });
    assert.equal(el._shadow.querySelectorAll('[data-testid=ecu-event-row]').length, 5);
    const viewEvents = [];
    el.addEventListener('viewchange', (e) => viewEvents.push(e.detail));
    el.from = 0;
    el.to = 100;
    assert.equal(el.pinCursor(50), true);
    await flush();
    assert.equal(el.cursor, 50);
    assert.equal(el.from, 0);
    assert.equal(el.to, 100);
    assert.deepEqual(viewEvents[viewEvents.length - 1], { from: 0, to: 100 });
    assert.ok(
      el._shadow.getElementById('range').textContent.includes('Showing 0 ms to 100 ms'),
      el._shadow.getElementById('range').textContent,
    );
    assert.deepEqual(
      el._shadow
        .querySelectorAll('[data-testid=ecu-event-row]')
        .map((n) => n.attrs['data-event-at']),
      ['0', '0'],
    );
    visibleToggle.checked = false;
    visibleToggle.dispatchEvent({ type: 'change', target: visibleToggle });

    // Synchronous el.cursor = null / el.cursor = 100 + el.pinCursor() must remain pinned after microtask flush
    el.cursor = null;
    assert.equal(el.pinCursor(300), true);
    await flush();
    assert.equal(el.cursor, 300);

    el.cursor = 100;
    assert.equal(el.pinCursor(300), true);
    await flush();
    assert.equal(el.cursor, 300);
    el.resetView();

    // Empty manual --record-events timeline (0 signals, 0 events, recorded_to_ms != null) shows neutral EN & JA summary
    const emptyEventsManual = fixture('manual_run');
    emptyEventsManual.variables = [];
    emptyEventsManual.series = [];
    emptyEventsManual.events = [];
    const elEmptyEv = await mount(Element, emptyEventsManual);
    assert.ok(
      elEmptyEv._shadow
        .getElementById('summary')
        .textContent.includes('No signals or ECU events recorded up to 500 ms'),
      elEmptyEv._shadow.getElementById('summary').textContent,
    );
    elEmptyEv.setAttribute('lang', 'ja');
    elEmptyEv.attributeChangedCallback('lang', null, 'ja');
    await flush();
    assert.ok(
      elEmptyEv._shadow
        .getElementById('summary')
        .textContent.includes('500 ms までに記録された信号や ECU イベントはありません'),
      elEmptyEv._shadow.getElementById('summary').textContent,
    );

    // Filtering by participant and text + visible-only toggle synced to zoom
    const partSelect = el._shadow.getElementById('ecu-events-participant');
    partSelect.value = 'Dashboard';
    partSelect.dispatchEvent({ type: 'change', target: partSelect });
    assert.equal(el._shadow.querySelectorAll('[data-testid=ecu-event-row]').length, 2);

    partSelect.value = '';
    partSelect.dispatchEvent({ type: 'change', target: partSelect });
    const visibleCb = el._shadow.getElementById('ecu-events-visible-only');
    visibleCb.checked = true;
    visibleCb.dispatchEvent({ type: 'change', target: visibleCb });
    el.from = 250;
    el.to = 350;
    await flush();
    const zoomedRows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(zoomedRows.length, 1);
    assert.equal(zoomedRows[0].attrs['data-event-at'], '300');

    // events_dropped honesty banner renders for both dropped and agent_dropped entries (EN & JA)
    const droppedTl = globalThis.structuredClone(tl);
    droppedTl.limits.events_dropped = [
      {
        participant: 'Engine',
        dropped: 12,
        dropped_from_ms: 0,
        dropped_before_ms: 200,
        agent_dropped: 3,
      },
    ];
    const elDrop = await mount(Element, droppedTl);
    const bannerEn = elDrop._shadow.querySelectorAll('[data-testid=events-dropped-banner]')[0];
    assert.ok(bannerEn, 'events_dropped honesty banner must render');
    assert.ok(
      bannerEn.textContent.includes('Engine: 12 dropped (0 ms to 200 ms)'),
      bannerEn.textContent,
    );
    assert.ok(bannerEn.textContent.includes('3 dropped in ECU queue'), bannerEn.textContent);

    elDrop.setAttribute('lang', 'ja');
    elDrop.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const bannerJa = elDrop._shadow.querySelectorAll('[data-testid=events-dropped-banner]')[0];
    assert.ok(
      bannerJa.textContent.includes('一部の ECU イベントが欠けています。'),
      bannerJa.textContent,
    );
    assert.ok(bannerJa.textContent.includes('ECU 側キューで 3 件欠落'), bannerJa.textContent);
  });
});

test('virtual-time CAN frames: J1939 PDU1/PDU2 + 11-bit decode, filtering, click-to-pin, nearest highlight, dropped/untimed banner, 20k pagination, XSS safety, and legacy v1 invariance', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    // 1. Exact stateless 29-bit J1939 decode (PDU1 global, PDU1 specific, PDU2 null DA, DP/EDP)
    assert.deepEqual(decodeJ1939Id(0x18eeff00), {
      priority: 6,
      pgn: 0xee00,
      pgnHex: '0xEE00',
      sa: 0x00,
      saHex: '0x00',
      da: 0xff,
      daHex: '0xFF',
      daKind: 'global',
      pdu1: true,
    });
    assert.deepEqual(decodeJ1939Id(0x18ea1700), {
      priority: 6,
      pgn: 0xea00,
      pgnHex: '0xEA00',
      sa: 0x00,
      saHex: '0x00',
      da: 0x17,
      daHex: '0x17',
      daKind: 'specific',
      pdu1: true,
    });
    assert.deepEqual(decodeJ1939Id(0x0cf00400), {
      priority: 3,
      pgn: 0xf004,
      pgnHex: '0xF004',
      sa: 0x00,
      saHex: '0x00',
      da: null,
      daHex: null,
      daKind: 'none',
      pdu1: false,
    });
    // DP=1, EDP=1 (0x1B F0 04 2A -> P=6, EDP=1, DP=1, PF=0xF0, PS=0x04, SA=0x2A)
    assert.deepEqual(decodeJ1939Id(0x1bf0042a), {
      priority: 6,
      pgn: 0x3f004,
      pgnHex: '0x3F004',
      sa: 0x2a,
      saHex: '0x2A',
      da: null,
      daHex: null,
      daKind: 'none',
      pdu1: false,
    });
    assert.equal(formatCanIdHex(0x0cf00400, true), '0x0CF00400');
    assert.equal(formatCanIdHex(0x123, false), '0x123');
    assert.equal(formatCanDataHex('0102030405060708'), '01 02 03 04 05 06 07 08');
    assert.equal(formatCanDataHex(''), '');
    assert.equal(formatCanDataHex(null), '');
    assert.equal(formatCanDataHex(undefined), '');
    assert.equal(formatCanDataHex(123), '');

    // 2. Fixture parsing, metadata, and filtering
    const tl = fixture('can_frames');
    const m = model(tl);
    assert.equal(m.canFrames.length, 5);
    assert.equal(m.canDropped.length, 0);
    assert.equal(m.canFrames[0].idHex, '0x18EEFF00');
    assert.equal(m.canFrames[0].j1939.daKind, 'global');
    assert.equal(m.canFrames[1].j1939.daHex, '0x17');
    assert.equal(m.canFrames[1].j1939.daKind, 'specific');
    assert.equal(m.canFrames[2].j1939.pgnHex, '0xF004');
    assert.equal(m.canFrames[2].j1939.da, null);
    assert.equal(m.canFrames[2].j1939.daHex, null);
    assert.equal(m.canFrames[2].j1939.daKind, 'none');
    assert.equal(m.canFrames[3].j1939, null);
    assert.equal(m.canFrames[3].fd, true);
    assert.equal(m.canFrames[4].rtr, true);
    assert.equal(modelMetadata(m, 'can_frames.timeline.json').canFrameCount, 5);

    // Raw mode (default): filters by network, 3-rule raw CAN ID prefix, data, flags, visible range — never implicitly decodes J1939
    assert.equal(filterCanFrames(m.canFrames, { network: 'AUX_CAN' }).length, 2);
    assert.equal(filterCanFrames(m.canFrames, { query: 'F004' }).length, 0);
    assert.equal(filterCanFrames(m.canFrames, { query: '0CF004' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { query: 'CF004' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { query: '0x00→0x17' }).length, 0);
    assert.equal(filterCanFrames(m.canFrames, { query: '0xEA00' }).length, 0);
    assert.equal(filterCanFrames(m.canFrames, { query: '18EA1700' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { query: 'DE AD' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { query: 'rtr' }).length, 1);
    assert.equal(
      filterCanFrames(m.canFrames, { visibleOnly: true, view: [80, 260] })
        .map((f) => f.atMs)
        .join(','),
      '100,250',
    );
    // J1939 mode: excludes 11-bit STD frames, supports Src/Dest/PGN filters, and handles null daHex safely
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939' }).length, 3);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', query: '0x00→0x17' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', query: 'null' }).length, 0);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', destMode: 'global' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', destMode: 'none' }).length, 1);
    assert.equal(
      filterCanFrames(m.canFrames, { mode: 'j1939', destMode: 'specific', destAddr: '0x17' })
        .length,
      1,
    );
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', pgn: '0xEA00' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', pgn: 'EA' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', pgn: '0000EA00' }).length, 1);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', pgn: '00000EA00' }).length, 0);
    assert.equal(filterCanFrames(m.canFrames, { mode: 'j1939', pgn: 'ZZ' }).length, 0);

    // 3. Legacy timeline without can_frames or can_log remains unchanged (0 frames, hidden #can-frames)
    const legacyTl = reference('waits');
    assert.equal(modelMetadata(model(legacyTl), 'waits.timeline.json').canFrameCount, 0);
    assert.equal(modelMetadata(model(legacyTl), 'waits.timeline.json').canLog, null);
    const Element = MockElement;
    const elLegacy = await mount(Element, legacyTl);
    assert.equal(elLegacy._shadow.getElementById('can-frames').hidden, true);

    // 3b. Standalone JSON declaring external .canlog explicitly shows inline preview notice (never claims "missing")
    const canLogMeta = {
      format: 1,
      max_bytes: 67108864,
      total_frames: 500,
      retained_frames: 500,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 500,
      oldest_ms: 10,
      latest_ms: 500,
    };
    const elPartialPreview = await mount(Element, {
      ...JSON.parse(JSON.stringify(tl)),
      can_log: canLogMeta,
    });
    assert.equal(elPartialPreview._shadow.getElementById('can-frames').hidden, false);
    const partialBanner = elPartialPreview._shadow.querySelectorAll(
      '[data-testid=can-log-preview-banner]',
    )[0];
    assert.ok(partialBanner, 'partial inline preview with can_log should show preview banner');
    assert.match(partialBanner.textContent, /Inline preview only/i);
    assert.match(partialBanner.textContent, /500/);
    assert.match(partialBanner.textContent, /cannot inspect sibling/i);
    assert.doesNotMatch(partialBanner.textContent, /\bmissing\b/i);

    const elEmptyPreview = await mount(Element, {
      ...JSON.parse(JSON.stringify(legacyTl)),
      can_frames: [],
      can_log: canLogMeta,
    });
    assert.equal(elEmptyPreview._shadow.getElementById('can-frames').hidden, false);
    const emptyBanner = elEmptyPreview._shadow.querySelectorAll(
      '[data-testid=can-log-preview-banner]',
    )[0];
    assert.ok(emptyBanner, 'empty inline preview with can_log should still show preview banner');
    assert.match(emptyBanner.textContent, /Inline preview is empty/i);
    assert.match(emptyBanner.textContent, /500/);
    assert.doesNotMatch(emptyBanner.textContent, /\bmissing\b/i);

    const elCompletePreview = await mount(Element, {
      ...JSON.parse(JSON.stringify(tl)),
      can_log: {
        ...canLogMeta,
        total_frames: tl.can_frames.length,
        retained_frames: tl.can_frames.length,
      },
    });
    const completeBanner = elCompletePreview._shadow.querySelectorAll(
      '[data-testid=can-log-preview-banner]',
    )[0];
    assert.ok(
      completeBanner,
      'complete inline preview with can_log should still indicate inline preview',
    );
    assert.match(completeBanner.textContent, /Inline preview/i);
    assert.doesNotMatch(completeBanner.textContent, /\bmissing\b/i);

    // 4. Embedded drawer rendering (even with hide="tables"), zero CAN SVG elements on chart, click-to-pin, Δt, nearest highlight
    const el = new Element();
    el.hide = 'header summary help tables toolbar';
    el.data = tl;
    const cursorEvents = [];
    el.addEventListener('cursorchange', (e) => cursorEvents.push(e.detail.cursor));
    el.connectedCallback();
    await flush();

    assert.equal(el._shadow.getElementById('can-frames').hidden, false);
    const rows = el._shadow.querySelectorAll('[data-testid=can-frame-row]');
    assert.equal(rows.length, 5);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-dropped-banner]').length, 0);
    // Raw mode is default: explicit Raw CAN | J1939 toggle is rendered, and NO implicit J1939 decode badges appear on 29-bit EXT frames
    assert.equal(
      el._shadow.querySelectorAll('[data-testid=can-frames-mode-raw]')[0].attrs['aria-pressed'],
      'true',
    );
    assert.equal(
      el._shadow.querySelectorAll('[data-testid=can-frames-mode-j1939]')[0].attrs['aria-pressed'],
      'false',
    );
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-j1939-excluded]').length, 0);
    assert.ok(
      rows[1].textContent.includes('0x18EA1700') &&
        !rows[1].textContent.includes('PGN') &&
        !rows[1].textContent.includes('→'),
    );
    assert.ok(
      rows[2].textContent.includes('0x0CF00400') &&
        !rows[2].textContent.includes('PGN') &&
        !rows[2].textContent.includes('→'),
    );
    assert.ok(
      rows[3].textContent.includes('0x123') &&
        rows[3].textContent.includes('FD') &&
        !rows[3].textContent.includes('PGN'),
    );
    assert.ok(rows[4].textContent.includes('0x200') && rows[4].textContent.includes('RTR'));

    // Click 100 ms row -> pins cursor at 100 ms, marks selected + aria-selected="true", updates Δt
    rows[2].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 100);
    assert.equal(cursorEvents[cursorEvents.length - 1], 100);
    assert.equal(rows[2].attrs['aria-selected'], 'true');
    assert.ok(rows[2].className.includes('selected'));
    const deltas = el._shadow.querySelectorAll('.can-delta').map((n) => n.textContent);
    assert.deepEqual(deltas, ['-100 ms', '-80 ms', '0 ms', '+150 ms', '+200 ms']);

    // Pinning cursor at 240 ms via pinCursor() clears selectedCanIndex and highlights nearest frame (250 ms)
    assert.equal(el.pinCursor(240), true);
    assert.equal(el.cursor, 240);
    assert.ok(!rows[2].className.includes('selected'));
    assert.ok(rows[3].className.includes('nearest-to-cursor'), rows[3].className);
    assert.ok(!rows[2].className.includes('nearest-to-cursor'), rows[2].className);

    // Unpin clears selected/active state; clearing cursor removes nearest highlight and resets Δt
    el.unpinCursor();
    assert.ok(!rows[2].className.includes('selected'));
    assert.equal(rows[2].attrs['aria-selected'], 'false');
    el.cursor = null;
    await flush();
    assert.equal(el.cursor, null);
    assert.ok(!rows[3].className.includes('nearest-to-cursor'));
    assert.deepEqual(
      el._shadow.querySelectorAll('.can-delta').map((n) => n.textContent),
      ['—', '—', '—', '—', '—'],
    );

    // Network dropdown, search, and Visible range only synced to zoom
    const netSelect = el._shadow.getElementById('can-frames-network');
    netSelect.value = 'AUX_CAN';
    netSelect.dispatchEvent({ type: 'change', target: netSelect });
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 2);
    netSelect.value = '';
    netSelect.dispatchEvent({ type: 'change', target: netSelect });

    const searchInput = el._shadow.getElementById('can-frames-search');
    searchInput.value = '0x18EA1700';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 1);
    searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });

    const visibleCb = el._shadow.getElementById('can-frames-visible-only');
    visibleCb.checked = true;
    visibleCb.dispatchEvent({ type: 'change', target: visibleCb });
    el.from = 90;
    el.to = 260;
    await flush();
    assert.deepEqual(
      el._shadow.querySelectorAll('[data-testid=can-frame-row]').map((n) => n.attrs['data-can-at']),
      ['100', '250'],
    );

    // 5. Mutual exclusion between ECU event selection and CAN frame selection
    const bothTl = globalThis.structuredClone(tl);
    bothTl.events = [{ at_ms: 20, participant: 'Engine', level: 'info', text: 'claimed' }];
    const elBoth = await mount(Element, bothTl);
    const evRow = elBoth._shadow.querySelectorAll('[data-testid=ecu-event-row]')[0];
    const canRow = elBoth._shadow.querySelectorAll('[data-testid=can-frame-row]')[2];
    canRow.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.ok(canRow.className.includes('selected'));
    evRow.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.ok(evRow.className.includes('selected'));
    assert.ok(!canRow.className.includes('selected'));
    canRow.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.ok(canRow.className.includes('selected'));
    assert.ok(!evRow.className.includes('selected'));

    // 6. can_dropped + untimed_dropped honesty banner (EN & JA), including empty can_frames with untimed_dropped > 0
    const dropOnlyTl = globalThis.structuredClone(tl);
    dropOnlyTl.can_frames = [];
    dropOnlyTl.limits.can_dropped = [
      {
        network: 'J1939_CAN',
        dropped: 42,
        dropped_from_ms: 0,
        dropped_before_ms: 150,
        untimed_dropped: 7,
      },
    ];
    const elDrop = await mount(Element, dropOnlyTl);
    assert.equal(elDrop._shadow.getElementById('can-frames').hidden, false);
    const bannerEn = elDrop._shadow.querySelectorAll('[data-testid=can-dropped-banner]')[0];
    assert.ok(bannerEn, 'can_dropped banner must render even when can_frames is empty');
    assert.ok(
      bannerEn.textContent.includes('J1939_CAN: 42 dropped (0 ms to 150 ms)'),
      bannerEn.textContent,
    );
    assert.ok(
      bannerEn.textContent.includes('7 untimed frames dropped (no virtual timestamp)'),
      bannerEn.textContent,
    );

    elDrop.setAttribute('lang', 'ja');
    elDrop.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const bannerJa = elDrop._shadow.querySelectorAll('[data-testid=can-dropped-banner]')[0];
    assert.ok(
      bannerJa.textContent.includes('一部の CAN フレームが欠けています。'),
      bannerJa.textContent,
    );
    assert.ok(bannerJa.textContent.includes('仮想時刻なしの 7 件を除外'), bannerJa.textContent);

    // 7. Manual CAN-only and multi-stream summaries (EN & JA)
    const manualCanTl = fixture('manual_run');
    manualCanTl.variables = [];
    manualCanTl.series = [];
    manualCanTl.can_frames = tl.can_frames.slice(0, 3);
    const elManualCan = await mount(Element, manualCanTl);
    assert.ok(
      elManualCan._shadow
        .getElementById('summary')
        .textContent.includes('Recorded 3 CAN frames up to 500 ms'),
      elManualCan._shadow.getElementById('summary').textContent,
    );
    elManualCan.setAttribute('lang', 'ja');
    elManualCan.attributeChangedCallback('lang', null, 'ja');
    await flush();
    assert.ok(
      elManualCan._shadow
        .getElementById('summary')
        .textContent.includes('3 件の CAN フレームを 500 ms まで記録しました'),
      elManualCan._shadow.getElementById('summary').textContent,
    );

    // 8. 20,000 frames pagination caps initial DOM render at 500 rows with Show all button
    const bigTl = globalThis.structuredClone(tl);
    bigTl.can_frames = Array.from({ length: 20_000 }, (_, i) => ({
      at_ms: i * 0.1,
      network: 'J1939_CAN',
      id: 0x0cf00400,
      extended: true,
      dlc: 8,
      data: '0000006009000000',
    }));
    const elBig = await mount(Element, bigTl);
    assert.equal(elBig._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 500);
    const showAllBtn = elBig._shadow.querySelectorAll('[data-testid=can-frames-show-all]')[0];
    assert.ok(showAllBtn && showAllBtn.textContent.includes('20000'));
    // Zero CAN SVG elements added to the chart
    assert.equal(
      findNodes(elBig._shadow.getElementById('chart'), (n) =>
        (n.attrs?.['data-testid'] || '').includes('can'),
      ).length,
      0,
    );

    // 9. XSS safety: HTML tags in network / data stay plain text (zero injected elements)
    const xssTl = globalThis.structuredClone(tl);
    xssTl.can_frames = [
      {
        at_ms: 10,
        network: '<img src=x onerror=alert(1)>',
        id: 0x123,
        extended: false,
        dlc: 2,
        data: '<script>alert(2)</script>',
      },
    ];
    const elXss = await mount(Element, xssTl);
    const xssBox = elXss._shadow.getElementById('can-frames');
    assert.equal(findNodes(xssBox, (n) => n.tagName === 'img' || n.tagName === 'script').length, 0);
    assert.ok(xssBox.textContent.includes('<img src=x onerror=alert(1)>'));
  });
});

test('CAN and ECU event row selection clears cleanly on jumpToFailure(), focusStep(), ArrowRight, and el.cursor = null with zero dual aria-selected', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('can_frames');
    // Convert step 2 into a failed step at 300 ms so jumpToFailure() targets 300 ms while step 1 is at 0 ms
    tl.scenario.status = 'failed';
    tl.scenario.over_at_ms = 300;
    tl.recorded_to_ms = 300;
    tl.steps[1].status = 'failed';
    tl.steps[1].code = 'scenario-failed';
    tl.steps[1].message = 'speed too low';
    tl.steps[1].failed = {
      at_ms: 300,
      code: 'scenario-failed',
      conditions: [{ condition: 0, value: 1200, sample_ms: 300 }],
      writes: [],
      write: null,
    };
    tl.events = [
      { at_ms: 100, participant: 'Engine', level: 'info', text: 'ramp started' },
      { at_ms: 300, participant: 'Engine', level: 'error', text: 'speed check failed' },
    ];

    const Element = MockElement;
    const el = await mount(Element, tl);

    const canRows = () => el._shadow.querySelectorAll('[data-testid=can-frame-row]');
    const evRows = () => el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    const click = (node) =>
      node.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });

    // 1. Click CAN row 0 (0 ms), then jumpToFailure() -> 300 ms: row 0 clears .selected & aria-selected, only row 4 (300 ms) is active
    click(canRows()[0]);
    assert.ok(canRows()[0].className.includes('selected'));
    assert.equal(el.jumpToFailure(), true);
    assert.equal(el.cursor, 300);
    assert.ok(!canRows()[0].className.includes('selected'));
    assert.equal(canRows()[0].attrs['aria-selected'], 'false');
    assert.deepEqual(
      canRows()
        .filter((r) => r.attrs['aria-selected'] === 'true')
        .map((r) => r.attrs['data-can-index']),
      ['4'],
    );

    // Same for ECU event row 0 (100 ms) + jumpToFailure() -> 300 ms: no dual aria-selected
    click(evRows()[0]);
    assert.ok(evRows()[0].className.includes('selected'));
    assert.equal(el.jumpToFailure(), true);
    assert.ok(!evRows()[0].className.includes('selected'));
    assert.equal(evRows()[0].attrs['aria-selected'], 'false');
    assert.deepEqual(
      evRows()
        .filter((r) => r.attrs['aria-selected'] === 'true')
        .map((r) => r.attrs['data-event-index']),
      ['1'],
    );

    // 2. Click CAN row 2 (100 ms), then focusStep(1) -> 0 ms: row 2 clears .selected & aria-selected
    click(canRows()[2]);
    assert.ok(canRows()[2].className.includes('selected'));
    assert.equal(el.focusStep(1), true);
    assert.equal(el.cursor, 0);
    assert.ok(!canRows()[2].className.includes('selected'));
    assert.equal(canRows()[2].attrs['aria-selected'], 'false');

    // 3. Click CAN row 2 (100 ms), then ArrowRight on #chart -> 110 ms: row 2 clears .selected & aria-selected
    click(canRows()[2]);
    assert.ok(canRows()[2].className.includes('selected'));
    const chart = el._shadow.getElementById('chart');
    chart.dispatchEvent({
      type: 'keydown',
      key: 'ArrowRight',
      shiftKey: false,
      preventDefault() {},
    });
    assert.equal(el.cursor, 110);
    assert.ok(!canRows()[2].className.includes('selected'));
    assert.equal(canRows()[2].attrs['aria-selected'], 'false');

    // 4. Click CAN row 2 (100 ms) and ECU event row 0 (100 ms), then el.cursor = null: clears .selected & aria-selected
    click(canRows()[2]);
    assert.ok(canRows()[2].className.includes('selected'));
    el.cursor = null;
    await flush();
    assert.equal(el.cursor, null);
    assert.equal(
      canRows().filter(
        (r) => r.className.includes('selected') || r.attrs['aria-selected'] === 'true',
      ).length,
      0,
    );

    click(evRows()[0]);
    assert.ok(evRows()[0].className.includes('selected'));
    el.cursor = null;
    await flush();
    assert.equal(
      evRows().filter(
        (r) => r.className.includes('selected') || r.attrs['aria-selected'] === 'true',
      ).length,
      0,
    );
  });
});

test('CAN drawer explicit Raw CAN | J1939 toggle: columns, STD exclusion notice, and Specific (0x21/0x33) vs Global (0xFF) vs PDU2 (—) filters without DBC', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('can_frames');
    tl.can_frames = [
      // Same PDU1 PGN 0xEF00 (Proprietary A), SA 0x10, Specific DA 0x21
      {
        at_ms: 10,
        network: 'J1939_CAN',
        id: 0x18ef2110,
        extended: true,
        dlc: 8,
        data: '0102030405060708',
      },
      // Same PDU1 PGN 0xEF00, SA 0x10, Specific DA 0x33
      {
        at_ms: 20,
        network: 'J1939_CAN',
        id: 0x18ef3310,
        extended: true,
        dlc: 8,
        data: '1112131415161718',
      },
      // Same PDU1 PGN 0xEF00, SA 0x10, Global DA 0xFF
      {
        at_ms: 30,
        network: 'J1939_CAN',
        id: 0x18efff10,
        extended: true,
        dlc: 8,
        data: '2122232425262728',
      },
      // PDU2 PGN 0xF004 (EEC1), SA 0x00, no DA (da: null, daKind: 'none')
      {
        at_ms: 40,
        network: 'J1939_CAN',
        id: 0x0cf00400,
        extended: true,
        dlc: 8,
        data: '0000008025000000',
      },
      // Non-J1939 11-bit standard CAN frame
      {
        at_ms: 50,
        network: 'AUX_CAN',
        id: 0x123,
        extended: false,
        dlc: 4,
        data: 'DEADBEEF',
      },
    ];

    const el = await mount(MockElement, tl);

    const click = (node) =>
      node.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });

    // Default Raw CAN mode: all 5 frames visible, no excluded banner, no implicit J1939 decode badges
    const rawTable = el._shadow.querySelectorAll('[data-testid=can-frames-table]')[0];
    assert.equal(rawTable.attrs['data-mode'], 'raw');
    assert.deepEqual(
      rawTable.querySelectorAll('th').map((th) => th.textContent),
      ['Time', 'Δt', 'Network', 'CAN ID', 'DLC', 'Data'],
    );
    const rawRows = el._shadow.querySelectorAll('[data-testid=can-frame-row]');
    assert.equal(rawRows.length, 5);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-j1939-excluded]').length, 0);
    for (const r of rawRows) {
      assert.ok(!r.textContent.includes('PGN'), `raw row must not imply J1939: ${r.textContent}`);
    }

    // Switch explicitly to J1939 frames mode (preserving mode='j1939' & data-testid="can-frames-mode-j1939")
    const j1939ModeBtn = el._shadow.querySelectorAll('[data-testid=can-frames-mode-j1939]')[0];
    assert.equal(j1939ModeBtn.textContent, 'J1939 frames');
    click(j1939ModeBtn);
    assert.equal(
      el._shadow.querySelectorAll('[data-testid=can-frames-mode-j1939]')[0].attrs['aria-pressed'],
      'true',
    );
    // No 0xEC00 / 0xEB00 TP frames in this fixture -> TP raw-frame notice banner does not render
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-j1939-tp-notice]').length, 0);
    const jTable = el._shadow.querySelectorAll('[data-testid=can-frames-table]')[0];
    assert.equal(jTable.attrs['data-mode'], 'j1939');
    assert.deepEqual(
      jTable.querySelectorAll('th').map((th) => th.textContent),
      ['Time', 'Δt', 'Bus', 'Src', 'Dest', 'PGN', 'Data'],
    );

    // Excluded-STD notice banner reports 1 excluded 11-bit standard frame
    const excludedBanner = el._shadow.querySelectorAll('[data-testid=can-j1939-excluded]')[0];
    assert.ok(excludedBanner, 'excluded-STD notice banner must render in J1939 mode');
    assert.ok(excludedBanner.textContent.includes('1 11-bit standard frame excluded'));

    // Only the 4 extended frames remain; verify Src, Dest (0x21, 0x33, 0xFF without Global label, —), PGN + raw CAN ID
    const jRows = el._shadow.querySelectorAll('[data-testid=can-frame-row]');
    assert.equal(jRows.length, 4);
    assert.deepEqual(
      jRows.map((r) => r.querySelectorAll('.can-j1939-src')[0].textContent),
      ['0x10', '0x10', '0x10', '0x00'],
    );
    assert.deepEqual(
      jRows.map((r) => [
        r.querySelectorAll('.can-j1939-dest')[0].textContent,
        r.querySelectorAll('.can-j1939-dest')[0].attrs['data-da-kind'],
      ]),
      [
        ['0x21', 'specific'],
        ['0x33', 'specific'],
        ['0xFF', 'global'],
        ['—', 'none'],
      ],
    );
    assert.ok(
      !jRows[2].textContent.includes('Global'),
      '0xFF must render cleanly without (Global)',
    );
    assert.ok(!jRows[3].textContent.includes('null'), 'PDU2 must never render null');
    assert.ok(
      jRows[0].querySelectorAll('.can-j1939-pgn')[0].textContent.includes('0xEF00') &&
        jRows[0].querySelectorAll('.can-raw-id')[0].textContent === '0x18EF2110',
    );
    assert.ok(
      jRows[3].querySelectorAll('.can-j1939-pgn')[0].textContent.includes('0xF004') &&
        jRows[3].querySelectorAll('.can-raw-id')[0].textContent === '0x0CF00400',
    );

    // Filter by PGN 0xEF00 -> 3 frames (0x21, 0x33, 0xFF)
    const pgnInput = el._shadow.getElementById('can-frames-j1939-pgn');
    pgnInput.value = '0xEF00';
    pgnInput.dispatchEvent({ type: 'input', target: pgnInput });
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 3);

    // Filter Dest = specific -> shows Dest addr input, narrows to 0x21 & 0x33
    const destModeSel = el._shadow.getElementById('can-frames-j1939-dest-mode');
    const destAddrInput = el._shadow.getElementById('can-frames-j1939-dest-addr');
    assert.equal(destAddrInput.hidden, true);
    destModeSel.value = 'specific';
    destModeSel.dispatchEvent({ type: 'change', target: destModeSel });
    assert.equal(destAddrInput.hidden, false);
    assert.deepEqual(
      el._shadow
        .querySelectorAll('[data-testid=can-frame-row]')
        .map((r) => r.querySelectorAll('.can-j1939-dest')[0].textContent),
      ['0x21', '0x33'],
    );

    // Narrow Specific Dest addr to 0x21, then 0x33
    destAddrInput.value = '0x21';
    destAddrInput.dispatchEvent({ type: 'input', target: destAddrInput });
    assert.deepEqual(
      el._shadow.querySelectorAll('[data-testid=can-frame-row]').map((r) => r.attrs['data-can-at']),
      ['10'],
    );
    destAddrInput.value = '33';
    destAddrInput.dispatchEvent({ type: 'input', target: destAddrInput });
    assert.deepEqual(
      el._shadow.querySelectorAll('[data-testid=can-frame-row]').map((r) => r.attrs['data-can-at']),
      ['20'],
    );

    // Switch Dest = global -> hides Dest addr input, shows only 0xFF
    destModeSel.value = 'global';
    destModeSel.dispatchEvent({ type: 'change', target: destModeSel });
    assert.equal(destAddrInput.hidden, true);
    assert.deepEqual(
      el._shadow.querySelectorAll('[data-testid=can-frame-row]').map((r) => r.attrs['data-can-at']),
      ['30'],
    );

    // Clear PGN, switch Dest = none -> shows only PDU2 (—)
    pgnInput.value = '';
    pgnInput.dispatchEvent({ type: 'input', target: pgnInput });
    destModeSel.value = 'none';
    destModeSel.dispatchEvent({ type: 'change', target: destModeSel });
    assert.deepEqual(
      el._shadow.querySelectorAll('[data-testid=can-frame-row]').map((r) => r.attrs['data-can-at']),
      ['40'],
    );

    // Filter Src = 0x10 with Dest = all -> 3 frames; search "null" matches 0 frames
    destModeSel.value = 'all';
    destModeSel.dispatchEvent({ type: 'change', target: destModeSel });
    const srcInput = el._shadow.getElementById('can-frames-j1939-src');
    srcInput.value = '0x10';
    srcInput.dispatchEvent({ type: 'input', target: srcInput });
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 3);
    srcInput.value = '';
    srcInput.dispatchEvent({ type: 'input', target: srcInput });
    const searchInput = el._shadow.getElementById('can-frames-search');
    searchInput.value = 'null';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 0);
    searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });

    // Language switch to JA preserves J1939 mode and translates columns & excluded banner
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    assert.deepEqual(
      el._shadow
        .querySelectorAll('[data-testid=can-frames-table]')[0]
        .querySelectorAll('th')
        .map((th) => th.textContent),
      ['時刻', 'Δt', 'バス', 'Src', 'Dest', 'PGN', 'データ'],
    );
    assert.ok(
      el._shadow
        .querySelectorAll('[data-testid=can-j1939-excluded]')[0]
        .textContent.includes('11-bit 標準フレーム 1 件は J1939 対象外'),
    );

    // Switch back to Raw CAN mode -> all 5 frames visible again, excluded banner removed
    click(el._shadow.querySelectorAll('[data-testid=can-frames-mode-raw]')[0]);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 5);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-j1939-excluded]').length, 0);
  });
});

test('filterCanFrames Raw mode enforces 3-rule CAN ID prefix matching while preserving network, flags, payload, and J1939 search', async () => {
  const mkFrame = (index, opts) => ({
    index,
    atMs: index * 10,
    network: opts.network ?? 'CAN1',
    id: opts.id,
    idHex: formatCanIdHex(opts.id, opts.extended),
    extended: opts.extended,
    dlc: opts.dlc ?? 8,
    data: opts.data ?? 'AABBCCDDEEFF0011',
    dataSpaced: formatCanDataHex(opts.data ?? 'AABBCCDDEEFF0011'),
    rtr: opts.rtr ?? false,
    fd: opts.fd ?? false,
    j1939: opts.extended ? decodeJ1939Id(opts.id) : null,
  });

  const frames = [
    mkFrame(0, { id: 0x123, extended: false, network: 'BUS_A', data: 'DEADBEEF', fd: true }),
    mkFrame(1, { id: 0x5123, extended: true, network: 'BUS_A', data: 'AABBCCDD' }),
    mkFrame(2, { id: 0x01234567, extended: true, network: 'BUS_B', data: '44556677' }),
    mkFrame(3, { id: 0x00123456, extended: true, network: 'BUS_B', data: '44556677' }),
    mkFrame(4, { id: 0x012, extended: false, network: 'BUS_C', data: '8899AABB', rtr: true }),
    mkFrame(5, { id: 0x00000012, extended: true, network: 'BUS_C', data: 'CCDDEEFF' }),
    mkFrame(6, { id: 0x500, extended: false, network: 'AUX_NET', data: '99123456' }),
    mkFrame(7, { id: 0x0cf00400, extended: true, network: 'J1939_CAN', data: '0000008025000000' }),
  ];

  const ids = (opts) => filterCanFrames(frames, opts).map((f) => f.idHex);

  // Empty / whitespace query matches all frames
  assert.equal(filterCanFrames(frames, { query: '' }).length, frames.length);
  assert.equal(filterCanFrames(frames, { query: '   \t ' }).length, frames.length);

  // Rule 1 & 3: unpadded hex prefix ("123") matches 0x123, 0x01234567, 0x00123456, NOT 0x5123;
  // also matches frame 6 (0x500) ONLY because its payload contains "123456"
  assert.deepEqual(ids({ query: '123' }), ['0x123', '0x01234567', '0x00123456', '0x500']);
  assert.deepEqual(ids({ network: 'BUS_A', query: '123' }), ['0x123']);
  assert.deepEqual(ids({ network: 'BUS_A', query: '0x123' }), ['0x123']);
  assert.deepEqual(ids({ query: '0X123' }), ['0x123', '0x01234567', '0x00123456']);

  // Non-prefix CAN ID substrings are rejected when not in payload/network/flags
  assert.deepEqual(ids({ query: '23' }), ['0x500']);
  assert.deepEqual(ids({ query: '5123' }), ['0x00005123']);
  assert.deepEqual(ids({ query: 'F004' }), []);
  assert.deepEqual(ids({ query: '0CF004' }), ['0x0CF00400']);
  assert.deepEqual(ids({ query: 'CF004' }), ['0x0CF00400']);

  // Rule 1 & 2: zero-padded prefixes and exact numeric match with leading zeros
  assert.deepEqual(ids({ query: '00000123' }), ['0x123']);
  assert.deepEqual(ids({ query: '0x0123' }), ['0x123', '0x01234567']);
  assert.deepEqual(ids({ query: '0x00123' }), ['0x123', '0x00123456']);
  assert.deepEqual(ids({ query: '01' }), ['0x01234567', '0x012']);
  assert.deepEqual(ids({ network: 'BUS_C', query: '01' }), ['0x012']);
  assert.deepEqual(ids({ query: '0000001' }), ['0x00000012']);

  // Edge cases: bare 0x, >8 hex digits, out-of-range ID queries
  assert.deepEqual(ids({ query: '0x' }), []);
  assert.deepEqual(ids({ query: '0X' }), []);
  assert.deepEqual(ids({ query: '000000123' }), []);
  assert.deepEqual(ids({ query: '20000000' }), []);
  assert.deepEqual(ids({ network: 'BUS_A', query: '800' }), []);

  // Non-ID Raw searches: payload (compact & spaced, including hex-like "1234"), network, flags
  assert.deepEqual(ids({ query: '1234' }), ['0x01234567', '0x00123456', '0x500']);
  assert.deepEqual(ids({ network: 'AUX_NET', query: '1234' }), ['0x500']);
  assert.deepEqual(ids({ query: '991234' }), ['0x500']);
  assert.deepEqual(ids({ query: '12 34' }), ['0x500']);
  assert.deepEqual(ids({ query: 'deadbeef' }), ['0x123']);
  assert.deepEqual(ids({ query: 'DE AD' }), ['0x123']);
  assert.deepEqual(ids({ query: 'aux_net' }), ['0x500']);
  assert.deepEqual(ids({ query: 'rtr' }), ['0x012']);
  assert.deepEqual(ids({ query: 'fd' }), ['0x123']);
  assert.deepEqual(ids({ query: 'std' }), ['0x123', '0x012', '0x500']);
  assert.deepEqual(ids({ query: 'ext' }), [
    '0x00005123',
    '0x01234567',
    '0x00123456',
    '0x00000012',
    '0x0CF00400',
  ]);

  // J1939 mode search behavior remains intact (PGN, SA/DA, idHex substring, payload, flags)
  assert.deepEqual(ids({ mode: 'j1939', query: 'F004' }), ['0x0CF00400']);
  assert.deepEqual(ids({ mode: 'j1939', query: '0x00→—' }), ['0x0CF00400']);
  assert.deepEqual(ids({ mode: 'j1939', query: '80 25' }), ['0x0CF00400']);
  assert.deepEqual(ids({ mode: 'j1939', query: '5123' }), ['0x00005123']);

  // Drawer DOM integration: #can-frames-search applies 3-rule Raw CAN ID prefix search
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('can_frames');
    tl.can_frames = [
      { at_ms: 10, network: 'CAN1', id: 0x123, extended: false, dlc: 4, data: 'DEADBEEF' },
      { at_ms: 20, network: 'CAN1', id: 0x5123, extended: true, dlc: 4, data: 'AABBCCDD' },
      { at_ms: 30, network: 'CAN1', id: 0x00123456, extended: true, dlc: 4, data: '11223344' },
    ];
    const el = await mount(MockElement, tl);

    const searchInput = el._shadow.getElementById('can-frames-search');
    const visibleIds = () =>
      el._shadow
        .querySelectorAll('[data-testid=can-frame-row]')
        .map((r) => r.querySelectorAll('.can-id-cell')[0].querySelectorAll('code')[0].textContent);

    searchInput.value = '123';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.deepEqual(visibleIds(), ['0x123', '0x00123456']);

    searchInput.value = '0x00123';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.deepEqual(visibleIds(), ['0x123', '0x00123456']);

    searchInput.value = '0x001234';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.deepEqual(visibleIds(), ['0x00123456']);

    searchInput.value = '0x';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.deepEqual(visibleIds(), []);

    searchInput.value = 'DE AD';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    assert.deepEqual(visibleIds(), ['0x123']);
  });
});

test('J1939 frames mode: EN/JA button label, 1-frame=1-row invariance, and TP (0xEC00 / 0xEB00) raw-frame notice banner', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('manual_run');
    tl.vehicle_sil_timeline = 2;
    tl.can_frames = [
      // BAM TP.CM (PGN 0xEC00, DA 0xFF, SA 0x00) + 2 TP.DT frames (PGN 0xEB00, DA 0xFF, SA 0x00)
      {
        at_ms: 10,
        network: 'J1939_CAN',
        id: 0x1cecff00,
        extended: true,
        dlc: 8,
        data: '200E0002FFCAF000',
      },
      {
        at_ms: 20,
        network: 'J1939_CAN',
        id: 0x1cebff00,
        extended: true,
        dlc: 8,
        data: '0111223344556677',
      },
      {
        at_ms: 30,
        network: 'J1939_CAN',
        id: 0x1cebff00,
        extended: true,
        dlc: 8,
        data: '028899AABBCCDDEE',
      },
    ];
    const el = await mount(MockElement, tl);

    const click = (node) =>
      node.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });

    // Raw mode: button says 'J1939 frames', TP notice is hidden, all 3 frames stay 1 frame = 1 row
    const modeBtnEn = el._shadow.querySelectorAll('[data-testid=can-frames-mode-j1939]')[0];
    assert.equal(modeBtnEn.textContent, 'J1939 frames');
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-j1939-tp-notice]').length, 0);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 3);

    // Switch to J1939 frames mode -> 1-line TP raw-frame notice renders, and 3 frames remain 3 rows (no TP reassembly)
    click(modeBtnEn);
    const tpBannerEn = el._shadow.querySelectorAll('[data-testid=can-j1939-tp-notice]')[0];
    assert.ok(
      tpBannerEn,
      'TP raw-frame notice banner must render when 0xEC00 / 0xEB00 frames exist',
    );
    assert.ok(tpBannerEn.textContent.includes('0xEC00 / 0xEB00'), tpBannerEn.textContent);
    assert.ok(tpBannerEn.textContent.includes('/can'), tpBannerEn.textContent);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 3);

    // Switch to Japanese -> button says 'J1939 フレーム' and TP banner localizes cleanly
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const modeBtnJa = el._shadow.querySelectorAll('[data-testid=can-frames-mode-j1939]')[0];
    assert.equal(modeBtnJa.textContent, 'J1939 フレーム');
    const tpBannerJa = el._shadow.querySelectorAll('[data-testid=can-j1939-tp-notice]')[0];
    assert.ok(tpBannerJa.textContent.includes('0xEC00 / 0xEB00'), tpBannerJa.textContent);
    assert.ok(tpBannerJa.textContent.includes('フレーム単位'), tpBannerJa.textContent);
    assert.equal(el._shadow.querySelectorAll('[data-testid=can-frame-row]').length, 3);
  });
});

test('ECU events generation: model propagation, (gen N) display in table/strip/tooltip/readout, and query search without new filter params', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = globalThis.structuredClone(fixture('ecu_events'));
    tl.vehicle_sil_timeline = 4;
    tl.events = [
      { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'boot' },
      { at_ms: 80, participant: 'Engine', generation: 2, level: 'warning', text: 'boot' },
      { at_ms: 120, participant: 'Dashboard', level: 'info', text: 'ready' },
    ];

    const m = model(tl);
    assert.equal(m.events.length, 3);
    assert.equal(m.events[0].generation, 1);
    assert.equal(m.events[1].generation, 2);
    assert.equal('generation' in m.events[2], false);

    // Existing filterEcuEvents matches participant without generation suffix, and query searches `gen N`
    assert.equal(filterEcuEvents(m.events, { participant: 'Engine' }).length, 2);
    assert.deepEqual(
      filterEcuEvents(m.events, { query: 'gen 2' }).map((ev) => [ev.atMs, ev.generation]),
      [[80, 2]],
    );
    assert.deepEqual(
      filterEcuEvents(m.events, { query: 'Engine (gen 1)' }).map((ev) => [ev.atMs, ev.generation]),
      [[10, 1]],
    );
    assert.equal(filterEcuEvents(m.events, { query: 'gen' }).length, 2);

    const el = await mount(MockElement, tl);

    // Drawer table renders `Engine (gen 1)`, `Engine (gen 2)`, and plain `Dashboard`
    const rows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].textContent.includes('Engine (gen 1)'), rows[0].textContent);
    assert.ok(rows[1].textContent.includes('Engine (gen 2)'), rows[1].textContent);
    assert.ok(
      rows[2].textContent.includes('Dashboard') && !rows[2].textContent.includes('(gen'),
      rows[2].textContent,
    );

    // Participant dropdown still lists plain participant names (no separate generation filter)
    const partSelect = el._shadow.getElementById('ecu-events-participant');
    const optionValues = partSelect.children.map((opt) => opt.attrs.value);
    assert.deepEqual(optionValues, ['', 'Dashboard', 'Engine']);

    // Text search input filters by `gen 2`
    const searchInput = el._shadow.getElementById('ecu-events-search');
    searchInput.value = 'gen 2';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });
    const filteredRows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(filteredRows.length, 1);
    assert.equal(filteredRows[0].attrs['data-event-at'], '80');
    searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input', target: searchInput });

    // Waveform event ticks show `(gen N)` in aria-label and tooltip when present, plain participant when absent
    const ticks = el._shadow.querySelectorAll('[data-testid=ecu-event-tick]');
    assert.equal(ticks.length, 3);
    assert.ok(
      ticks[0].attrs['aria-label'].includes('Engine (gen 1) [info]: boot'),
      ticks[0].attrs['aria-label'],
    );
    assert.ok(
      ticks[1].attrs['aria-label'].includes('Engine (gen 2) [warning]: boot'),
      ticks[1].attrs['aria-label'],
    );
    assert.ok(
      ticks[2].attrs['aria-label'].includes('Dashboard [info]: ready') &&
        !ticks[2].attrs['aria-label'].includes('(gen'),
      ticks[2].attrs['aria-label'],
    );
    const tip0 = findNodes(ticks[0], (n) => n.tagName === 'title')[0];
    const tip1 = findNodes(ticks[1], (n) => n.tagName === 'title')[0];
    const tip2 = findNodes(ticks[2], (n) => n.tagName === 'title')[0];
    assert.ok(tip0?.textContent.includes('Engine (gen 1) [info]: boot'), tip0?.textContent);
    assert.ok(tip1?.textContent.includes('Engine (gen 2) [warning]: boot'), tip1?.textContent);
    assert.ok(
      tip2?.textContent.includes('Dashboard [info]: ready') && !tip2?.textContent.includes('(gen'),
      tip2?.textContent,
    );

    // Cursor readout shows `(gen N)` when pinned on attributed event, plain participant when unattributed
    assert.equal(el.pinCursor(80), true);
    const readoutGen = el._shadow.getElementById('cursor-events');
    assert.equal(readoutGen.textContent, 'Engine (gen 2) [warning]: boot');
    assert.equal(el.pinCursor(120), true);
    const readoutPlain = el._shadow.getElementById('cursor-events');
    assert.equal(readoutPlain.textContent, 'Dashboard [info]: ready');
  });
});

test('ECU events generation_reset: formatEventParticipant, model propagation, (gen N, reset R) display, and query filtering', async () => {
  assert.equal(formatEventParticipant('Engine'), 'Engine');
  assert.equal(formatEventParticipant('Engine', 1), 'Engine (gen 1)');
  assert.equal(formatEventParticipant('Engine', 1, 1), 'Engine (gen 1, reset 1)');
  assert.equal(formatEventParticipant('Engine', 2, 3), 'Engine (gen 2, reset 3)');
  assert.equal(formatEventParticipant('Engine', undefined, 1), 'Engine');

  await withMockDom(async ({ Element: MockElement }) => {
    const tl = globalThis.structuredClone(fixture('ecu_events'));
    tl.vehicle_sil_timeline = 4;
    tl.events = [
      { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'boot' },
      {
        at_ms: 80,
        participant: 'Engine',
        generation: 1,
        generation_reset: 1,
        level: 'warning',
        text: 'boot',
      },
      { at_ms: 120, participant: 'Dashboard', level: 'info', text: 'ready' },
    ];

    const m = model(tl);
    assert.equal(m.events.length, 3);
    assert.equal(m.events[0].generation, 1);
    assert.equal('generationReset' in m.events[0], false);
    assert.equal(m.events[1].generation, 1);
    assert.equal(m.events[1].generationReset, 1);
    assert.equal('generation' in m.events[2], false);
    assert.equal('generationReset' in m.events[2], false);

    assert.deepEqual(
      filterEcuEvents(m.events, { query: '(gen 1, reset 1)' }).map((ev) => [
        ev.atMs,
        ev.generation,
        ev.generationReset,
      ]),
      [[80, 1, 1]],
    );
    assert.deepEqual(
      filterEcuEvents(m.events, { query: 'reset 1' }).map((ev) => ev.atMs),
      [80],
    );
    assert.deepEqual(
      filterEcuEvents(m.events, { query: 'Engine (gen 1)' }).map((ev) => ev.atMs),
      [10],
    );
    assert.equal(filterEcuEvents(m.events, { participant: 'Engine' }).length, 2);

    const el = await mount(MockElement, tl);
    const rows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].textContent.includes('Engine (gen 1)'), rows[0].textContent);
    assert.ok(!rows[0].textContent.includes('reset'), rows[0].textContent);
    assert.ok(rows[1].textContent.includes('Engine (gen 1, reset 1)'), rows[1].textContent);
    assert.ok(
      rows[2].textContent.includes('Dashboard') && !rows[2].textContent.includes('(gen'),
      rows[2].textContent,
    );

    const ticks = el._shadow.querySelectorAll('[data-testid=ecu-event-tick]');
    assert.equal(ticks.length, 3);
    assert.ok(
      ticks[1].attrs['aria-label'].includes('Engine (gen 1, reset 1) [warning]: boot'),
      ticks[1].attrs['aria-label'],
    );
    const tip1 = findNodes(ticks[1], (n) => n.tagName === 'title')[0];
    assert.ok(
      tip1?.textContent.includes('Engine (gen 1, reset 1) [warning]: boot'),
      tip1?.textContent,
    );

    assert.equal(el.pinCursor(80), true);
    const readoutReset = el._shadow.getElementById('cursor-events');
    assert.equal(readoutReset.textContent, 'Engine (gen 1, reset 1) [warning]: boot');
  });
});

test('ECU confirmations retain recording order in the drawer, tooltip and search', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = globalThis.structuredClone(fixture('ecu_events'));
    tl.vehicle_sil_timeline = 4;
    tl.events = ['stop', 'start'].map((action) => ({
      at_ms: 80,
      participant: 'Engine',
      level: 'info',
      text: 'Runner: ECU ' + action + ' confirmed',
    }));
    const el = await mount(MockElement, tl);
    const rows = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /Engine.*stop confirmed/);
    assert.match(rows[1].textContent, /Engine.*start confirmed/);
    const ticks = el._shadow.querySelectorAll('[data-testid=ecu-event-tick]');
    assert.equal(ticks.length, 1);
    const tip = findNodes(ticks[0], (n) => n.tagName === 'title')[0];
    assert.match(tip.textContent, /stop confirmed.*start confirmed/s);
    const input = el._shadow.getElementById('ecu-events-search');
    input.value = 'start confirmed';
    input.dispatchEvent({ type: 'input', target: input });
    const filtered = el._shadow.querySelectorAll('[data-testid=ecu-event-row]');
    assert.equal(filtered.length, 1);
    assert.match(filtered[0].textContent, /start confirmed/);
    assert.equal(el.pinCursor(80), true);
  });
});
