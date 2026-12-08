import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { URLSearchParams } from 'node:url';
import { pickLanguage, text } from '../src/i18n.ts';
import {
  FAULT_BAND_MIN_WIDTH_PX,
  FAULT_BAR_MIN_WIDTH_PX,
  faultBandGeometry,
  isFaultActiveAt,
  layoutFaultItems,
  makeScale,
} from '../src/layout.ts';
import { LANGUAGES, MESSAGES } from '../src/messages.ts';
import { modelMetadata } from '../src/model.ts';
import { readFaults } from '../src/reader.ts';
import {
  TIMELINE_DIR,
  findNodes,
  makeDynamicTimeline,
  makeSeries,
  model,
  reference,
  withMockDom,
} from './support.mjs';

function makeFaultTimeline(faults, overrides = {}) {
  return makeDynamicTimeline({
    recorded_to_ms: 1000,
    scenario: {
      file: 'scenarios/fault_cut.yaml',
      name: 'can fault cut',
      status: 'passed',
      over_at_ms: 1000,
      end_ms: 1000,
    },
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 800],
          [200, 1500],
          [800, 2200],
        ],
        { last_ms: 1000 },
      ),
      makeSeries(
        'Dashboard.speed',
        'sampled',
        [
          [0, 800],
          [200, 1500],
          [800, 1500],
        ],
        { last_ms: 1000 },
      ),
    ],
    faults,
    ...overrides,
  });
}

test('missing faults key loads with faults: [], zero fault DOM elements, and zero regression', async () => {
  const legacyTl = reference('waits');
  assert.equal('faults' in legacyTl, false);
  const m = model(legacyTl);
  assert.deepEqual(m.faults, []);
  const meta = modelMetadata(m, 'waits.timeline.json');
  assert.deepEqual(meta.faults, []);

  assert.deepEqual(readFaults(undefined), []);
  assert.deepEqual(readFaults(null), []);
  assert.deepEqual(readFaults('not-an-array'), []);

  await withMockDom(async ({ Element }) => {
    const el = new Element();
    let loadDetail = null;
    el.addEventListener('load', (e) => {
      loadDetail = e.detail;
    });
    el.data = legacyTl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    assert.deepEqual(loadDetail.faults, []);
    assert.equal(el._shadow.getElementById('faults-drawer').hidden, true);
    assert.equal(el._shadow.querySelectorAll('[data-testid=faults-summary]').length, 0);
    assert.equal(el._shadow.querySelectorAll('[data-testid=fault-band]').length, 0);
    assert.equal(el._shadow.querySelectorAll('[data-testid=fault-bar]').length, 0);
    assert.equal(
      findNodes(
        el._shadow.getElementById('chart'),
        (n) => typeof n.className === 'string' && n.className.split(/\s+/).includes('faults'),
      ).length,
      0,
    );
  });
});

test('readFaults & buildModel parse can_bus_simulator, ecu_gate, open-ended requested_end_ms, and 0-match unapplied faults', () => {
  const tl = makeFaultTimeline([
    {
      index: 0,
      placement: 'can_bus_simulator',
      network: 'J1939_CAN',
      participant: 'Engine',
      controller: 'J1939_CAN',
      direction: 'tx',
      requested_start_ms: 200,
      requested_end_ms: 800,
      effective_start_ms: 200,
      effective_end_ms: 800,
      end_reason: 'scheduled_end',
      drop_counts: { tx_canceled: 6, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 1,
      placement: 'ecu_gate',
      network: 'J1939_CAN',
      participant: 'Dashboard',
      direction: 'rx',
      requested_start_ms: 300,
      requested_end_ms: null,
      effective_start_ms: 300,
      effective_end_ms: 1000,
      end_reason: 'run_ended',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 2,
      placement: 'can_bus_simulator',
      network: 'AUX_CAN',
      participant: 'GhostECU',
      direction: 'both',
      requested_start_ms: 400,
      effective_start_ms: null,
      effective_end_ms: null,
      end_reason: 'run_ended',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 0,
    },
  ]);

  const m = model(tl);
  assert.equal(m.faults.length, 3);

  assert.deepEqual(m.faults[0], {
    index: 0,
    placement: 'can_bus_simulator',
    network: 'J1939_CAN',
    networkKind: 'can',
    participant: 'Engine',
    controller: 'J1939_CAN',
    direction: 'tx',
    requestedStartMs: 200,
    requestedEndMs: 800,
    effectiveStartMs: 200,
    effectiveEndMs: 800,
    endReason: 'scheduled_end',
    dropCounts: { txCanceled: 6, rxSuppressed: 0 },
    matchedControllers: 1,
    applied: true,
  });

  assert.deepEqual(m.faults[1], {
    index: 1,
    placement: 'ecu_gate',
    network: 'J1939_CAN',
    networkKind: null,
    participant: 'Dashboard',
    controller: null,
    direction: 'rx',
    requestedStartMs: 300,
    requestedEndMs: null,
    effectiveStartMs: 300,
    effectiveEndMs: 1000,
    endReason: 'run_ended',
    dropCounts: { txCanceled: 0, rxSuppressed: 0 },
    matchedControllers: 1,
    applied: true,
  });

  assert.deepEqual(m.faults[2], {
    index: 2,
    placement: 'can_bus_simulator',
    network: 'AUX_CAN',
    networkKind: 'can',
    participant: 'GhostECU',
    controller: null,
    direction: 'both',
    requestedStartMs: 400,
    requestedEndMs: null,
    effectiveStartMs: null,
    effectiveEndMs: null,
    endReason: 'run_ended',
    dropCounts: { txCanceled: 0, rxSuppressed: 0 },
    matchedControllers: 0,
    applied: false,
  });

  const meta = modelMetadata(m, 'fault_cut.timeline.json');
  assert.equal(meta.faults.length, 3);
  assert.equal(meta.faults[0].dropCounts.txCanceled, 6);
  assert.equal(meta.faults[2].applied, false);
});

test('faultBandGeometry & layoutFaultItems handle unapplied null windows, zero-width intervals without NaN, and overlapping lane stacking', () => {
  const scale = makeScale(0, 1000, 500);
  const faults = readFaults([
    {
      index: 0,
      placement: 'can_bus_simulator',
      network: 'CAN0',
      participant: 'A',
      direction: 'tx',
      requested_start_ms: 100,
      requested_end_ms: 500,
      effective_start_ms: 100,
      effective_end_ms: 500,
      end_reason: 'scheduled_end',
      drop_counts: { tx_canceled: 3, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 1,
      placement: 'ecu_gate',
      network: 'CAN0',
      participant: 'B',
      direction: 'rx',
      requested_start_ms: 300,
      requested_end_ms: 700,
      effective_start_ms: 300,
      effective_end_ms: 700,
      end_reason: 'cleared',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 2,
      placement: 'can_bus_simulator',
      network: 'CAN0',
      participant: 'C',
      direction: 'both',
      requested_start_ms: 600,
      requested_end_ms: 900,
      effective_start_ms: 600,
      effective_end_ms: 900,
      end_reason: 'scheduled_end',
      drop_counts: { tx_canceled: 1, rx_suppressed: 2 },
      matched_controllers: 1,
    },
    {
      index: 3,
      placement: 'can_bus_simulator',
      network: 'CAN0',
      participant: 'ZeroWidth',
      direction: 'tx',
      requested_start_ms: 400,
      requested_end_ms: 400,
      effective_start_ms: 400,
      effective_end_ms: 400,
      end_reason: 'cleared',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 4,
      placement: 'can_bus_simulator',
      network: 'CAN0',
      participant: 'Unapplied',
      direction: 'rx',
      requested_start_ms: 200,
      requested_end_ms: 400,
      effective_start_ms: null,
      effective_end_ms: null,
      end_reason: 'run_ended',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 0,
    },
  ]);

  // Exact band geometry for [100, 500) on [0, 1000] -> width 500: x=50, width=200
  const g0 = faultBandGeometry(faults[0], scale);
  assert.deepEqual(g0, { x: 50, width: 200, zeroWidth: false });

  // Zero-width applied interval [400, 400): finite visible minimum-width marker without NaN
  const gZero = faultBandGeometry(faults[3], scale);
  assert.ok(gZero !== null);
  assert.equal(gZero.zeroWidth, true);
  assert.equal(gZero.width, FAULT_BAND_MIN_WIDTH_PX);
  assert.ok(Number.isFinite(gZero.x) && gZero.x >= 0 && gZero.x + gZero.width <= scale.width);

  // Unapplied fault (effective_* === null): NEVER produces a bogus [0, 0) band
  assert.equal(faultBandGeometry(faults[4], scale), null);

  // Zero-width at exact left/right edges clamps cleanly inside [0, scale.width]
  const gEdge = faultBandGeometry(
    { ...faults[3], effectiveStartMs: 0, effectiveEndMs: 0 },
    scale,
    FAULT_BAR_MIN_WIDTH_PX,
  );
  assert.deepEqual(gEdge, { x: 0, width: FAULT_BAR_MIN_WIDTH_PX, zeroWidth: true });

  // Greedy row packing stacks overlapping faults (#0 [100,500), #1 [300,700), #3 [400,400)) on separate rows,
  // while non-overlapping #2 [600,900) reuses row 0 after #0 ends at 500. Unapplied #4 is excluded.
  const packed = layoutFaultItems(faults, scale);
  assert.equal(packed.items.length, 4);
  assert.equal(
    packed.items.some((it) => it.fault.index === 4),
    false,
  );
  const rowByIndex = new Map(packed.items.map((it, i) => [it.fault.index, packed.rows[i]]));
  assert.equal(rowByIndex.get(0), 0);
  assert.equal(rowByIndex.get(1), 1);
  assert.equal(rowByIndex.get(3), 2);
  assert.equal(rowByIndex.get(2), 0);
  assert.equal(packed.count, 3);
});

test('DOM rendering: pointer-events: none bands, stacked accessible strip, hover/focus readout, drawer, opencan dispatch, EN/JA parity, and unapplied-only safety', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeFaultTimeline([
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'J1939_CAN',
        participant: 'Engine',
        controller: 'J1939_CAN',
        direction: 'tx',
        requested_start_ms: 200,
        requested_end_ms: 600,
        effective_start_ms: 200,
        effective_end_ms: 600,
        end_reason: 'scheduled_end',
        drop_counts: { tx_canceled: 6, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 1,
        placement: 'ecu_gate',
        network: 'J1939_CAN',
        participant: 'Dashboard',
        direction: 'rx',
        requested_start_ms: 400,
        requested_end_ms: null,
        effective_start_ms: 400,
        effective_end_ms: 900,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 2,
        placement: 'can_bus_simulator',
        network: 'AUX_CAN',
        participant: 'ZeroNode',
        direction: 'both',
        requested_start_ms: 500,
        requested_end_ms: 500,
        effective_start_ms: 500,
        effective_end_ms: 500,
        end_reason: 'aborted',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 3,
        placement: 'can_bus_simulator',
        network: 'AUX_CAN',
        participant: 'MissingEcu',
        direction: 'rx',
        requested_start_ms: 750,
        requested_end_ms: null,
        effective_start_ms: null,
        effective_end_ms: null,
        end_reason: 'run_ended',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 0,
      },
    ]);

    const el = new Element();
    const openCanEvents = [];
    const cursorEvents = [];
    el.addEventListener('opencan', (e) => openCanEvents.push(e.detail));
    el.addEventListener('cursorchange', (e) => cursorEvents.push(e.detail.cursor));
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    // 1. Vertical fault bands on each variable lane: only the 3 applied faults (never unapplied #3), pointer-events="none"
    const bands = el._shadow.querySelectorAll('[data-testid=fault-band]');
    assert.equal(bands.length, 6, '3 applied faults × 2 variable lanes');
    for (const band of bands) {
      assert.equal(band.getAttribute('pointer-events'), 'none');
      assert.equal(band.getAttribute('aria-hidden'), 'true');
      assert.notEqual(band.getAttribute('data-fault-index'), '3');
      const w = Number(band.getAttribute('width'));
      const x = Number(band.getAttribute('x'));
      assert.ok(Number.isFinite(x) && Number.isFinite(w) && w > 0);
    }
    const simBand = bands.find((b) => b.getAttribute('data-fault-index') === '0');
    const gateBand = bands.find((b) => b.getAttribute('data-fault-index') === '1');
    const zeroBand = bands.find((b) => b.getAttribute('data-fault-index') === '2');
    assert.ok(simBand.getAttribute('class').includes('fault-p-sim'));
    assert.ok(simBand.getAttribute('class').includes('fault-d-tx'));
    assert.ok(gateBand.getAttribute('class').includes('fault-p-gate'));
    assert.ok(gateBand.getAttribute('class').includes('fault-d-rx'));
    assert.ok(zeroBand.getAttribute('class').includes('fault-zero-width'));

    // 2. Stacked Faults strip bars: 3 applied bars stacked on rows 0, 1, 2 (overlapping)
    const bars = el._shadow.querySelectorAll('[data-testid=fault-bar]');
    assert.equal(bars.length, 3);
    const barByIdx = new Map(bars.map((b) => [Number(b.getAttribute('data-fault-index')), b]));
    assert.equal(barByIdx.get(0).getAttribute('data-fault-row'), '0');
    assert.equal(barByIdx.get(1).getAttribute('data-fault-row'), '1');
    assert.equal(barByIdx.get(2).getAttribute('data-fault-row'), '2');
    for (const bar of bars) {
      assert.equal(bar.getAttribute('tabindex'), '0');
      assert.equal(bar.getAttribute('role'), 'button');
      const aria = bar.getAttribute('aria-label');
      assert.ok(aria && aria.length > 10);
    }
    assert.ok(barByIdx.get(0).getAttribute('aria-label').includes('CAN bus simulator'));
    assert.ok(barByIdx.get(0).getAttribute('aria-label').includes('TX 6 / RX 0'));
    assert.ok(barByIdx.get(0).getAttribute('aria-label').includes('scheduled end'));

    // Zero-width fault bar includes a visible zero-width tick line
    assert.equal(
      findNodes(barByIdx.get(2), (n) => n.tagName === 'line').length,
      1,
      'zero-width applied fault bar draws centered vertical tick marker',
    );

    // 3. Focus readout on fault bar shows floating tooltip & lane readout with full metadata
    const chart = el._shadow.getElementById('chart');
    chart.dispatchEvent({ type: 'focusin', target: barByIdx.get(0) });
    const tip = el._shadow.getElementById('fault-tooltip');
    assert.equal(tip.hidden, false);
    assert.ok(tip.textContent.includes('CAN bus simulator'));
    assert.ok(tip.textContent.includes('J1939_CAN'));
    assert.ok(tip.textContent.includes('Engine / J1939_CAN'));
    assert.ok(tip.textContent.includes('TX 6 / RX 0'));
    assert.ok(tip.textContent.includes('scheduled end'));
    assert.ok(
      el._shadow.getElementById('cursor-faults').textContent.includes('Engine / J1939_CAN'),
    );
    chart.dispatchEvent({ type: 'focusout', target: barByIdx.get(0) });
    assert.equal(tip.hidden, true);

    // 4. Click on fault bar pins cursor at effectiveStartMs (200) and dispatches opencan
    barByIdx.get(0).dispatchEvent({
      type: 'click',
      stopPropagation() {},
      preventDefault() {},
    });
    assert.equal(el.cursor, 200);
    assert.equal(openCanEvents.length, 1);
    assert.equal(openCanEvents[0].atMs, 200);
    assert.equal(openCanEvents[0].fault.index, 0);
    assert.equal(openCanEvents[0].fault.placement, 'can_bus_simulator');

    // Keyboard Enter activates on keydown
    barByIdx.get(1).dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      stopPropagation() {},
      preventDefault() {},
    });
    assert.equal(el.cursor, 400);
    assert.equal(openCanEvents.length, 2);
    assert.equal(openCanEvents[1].atMs, 400);
    assert.equal(openCanEvents[1].fault.placement, 'ecu_gate');

    // Keyboard Space activates on keyup (matching native <button>)
    let spacePrevented = false;
    barByIdx.get(2).dispatchEvent({
      type: 'keydown',
      key: ' ',
      stopPropagation() {},
      preventDefault() {
        spacePrevented = true;
      },
    });
    assert.equal(spacePrevented, true);
    assert.equal(openCanEvents.length, 2, 'Space keydown does not fire early');
    barByIdx.get(2).dispatchEvent({
      type: 'keyup',
      key: ' ',
      stopPropagation() {},
      preventDefault() {},
    });
    assert.equal(el.cursor, 500);
    assert.equal(openCanEvents.length, 3);
    assert.equal(openCanEvents[2].atMs, 500);
    assert.equal(openCanEvents[2].fault.index, 2);

    // 5. Summary banner & drawer list ALL 4 faults (including unapplied #3 with unapplied label & open-ended ∞)
    const summaryBanner = el._shadow.querySelectorAll('[data-testid=faults-summary]')[0];
    assert.ok(
      summaryBanner.textContent.includes('Communication faults: 4 (3 applied, 1 unapplied)'),
    );

    const drawer = el._shadow.getElementById('faults-drawer');
    assert.equal(drawer.hidden, false);
    const rows = el._shadow.querySelectorAll('[data-testid=fault-row]');
    assert.equal(rows.length, 4);
    assert.ok(rows[1].textContent.includes('400 ms to ∞'), rows[1].textContent);
    assert.ok(rows[3].textContent.includes('Unapplied (0 matched)'), rows[3].textContent);
    assert.equal(rows[3].getAttribute('data-applied'), 'false');

    // Clicking Open CAN button on unapplied fault #3 dispatches opencan at requestedStartMs (750)
    const openBtns = el._shadow.querySelectorAll('[data-testid=fault-open-can]');
    assert.equal(openBtns.length, 4);
    assert.ok(openBtns[3].getAttribute('aria-label').startsWith('Open CAN'));
    openBtns[3].dispatchEvent({
      type: 'click',
      stopPropagation() {},
      preventDefault() {},
    });
    assert.equal(el.cursor, 750);
    assert.equal(openCanEvents.length, 4);
    assert.equal(openCanEvents[3].atMs, 750);
    assert.equal(openCanEvents[3].fault.index, 3);
    assert.equal(openCanEvents[3].fault.applied, false);

    // 6. Japanese language parity
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await new Promise((r) => Promise.resolve().then(r));
    const jaSummary = el._shadow.querySelectorAll('[data-testid=faults-summary]')[0].textContent;
    assert.ok(jaSummary.includes('通信フォールト: 4 件（適用 3 件、未適用 1 件）'), jaSummary);
    const jaDrawerText = el._shadow.getElementById('faults-drawer').textContent;
    assert.ok(jaDrawerText.includes('CAN バスシミュレーター'), jaDrawerText);
    assert.ok(jaDrawerText.includes('ECU ゲート'), jaDrawerText);
    assert.ok(jaDrawerText.includes('未適用（一致 0）'), jaDrawerText);
    assert.ok(jaDrawerText.includes('CAN を開く'), jaDrawerText);
    assert.ok(jaDrawerText.includes('400 ms 〜 ∞'), jaDrawerText);

    // 7. Timeline with ONLY unapplied faults omits Faults strip & overlay bands but still renders summary & drawer
    const unappliedOnly = makeFaultTimeline([
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'J1939_CAN',
        participant: 'Ghost',
        direction: 'both',
        requested_start_ms: 150,
        requested_end_ms: 350,
        effective_start_ms: null,
        effective_end_ms: null,
        end_reason: 'run_ended',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 0,
      },
    ]);
    const elUnapplied = new Element();
    elUnapplied.data = unappliedOnly;
    elUnapplied.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(elUnapplied._shadow.querySelectorAll('[data-testid=fault-band]').length, 0);
    assert.equal(elUnapplied._shadow.querySelectorAll('[data-testid=fault-bar]').length, 0);
    assert.equal(elUnapplied._shadow.getElementById('faults-drawer').hidden, false);
    assert.equal(elUnapplied._shadow.querySelectorAll('[data-testid=fault-row]').length, 1);
  });
});

test('XSS safety: untrusted HTML/script strings in fault fields stay plain text without injected DOM nodes', async () => {
  await withMockDom(async ({ Element }) => {
    const payload = '<img src=x onerror=alert(1)><script>evil()</script>';
    const tl = makeFaultTimeline([
      {
        index: 0,
        placement: payload,
        network: payload,
        participant: payload,
        controller: payload,
        direction: payload,
        requested_start_ms: 100,
        requested_end_ms: 500,
        effective_start_ms: 100,
        effective_end_ms: 500,
        end_reason: payload,
        drop_counts: { tx_canceled: 2, rx_suppressed: 1 },
        matched_controllers: 1,
      },
    ]);
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const bar = el._shadow.querySelectorAll('[data-testid=fault-bar]')[0];
    el._shadow.getElementById('chart').dispatchEvent({ type: 'focusin', target: bar });

    assert.equal(
      findNodes(el._shadow, (n) => n.tagName === 'img' || n.tagName === 'script').length,
      0,
      'no injected img or script elements anywhere in shadow DOM',
    );
    const drawer = el._shadow.getElementById('faults-drawer');
    assert.ok(drawer.textContent.includes(payload));
    const tip = el._shadow.getElementById('fault-tooltip');
    assert.ok(tip.textContent.includes(payload));
  });
});

test('page.js handles opencan: navigates to ../can?timeline=api/timeline/<id>&at=<ms> for safe same-origin src and rejects unsafe URLs', () => {
  const pageCode = fs.readFileSync(path.join(TIMELINE_DIR, 'page.js'), 'utf8');

  function runPage({
    search,
    href = 'http://127.0.0.1:8765/timeline/timeline.html',
    origin = 'http://127.0.0.1:8765',
    protocol = 'http:',
    embeddedData = '',
  }) {
    const navigated = [];
    const listeners = new Map();
    const makeEl = (id, content = '') => ({
      id,
      hidden: false,
      textContent: content,
      value: '',
      dataset: {},
      classList: { add() {}, remove() {} },
      addEventListener() {},
      replaceChildren() {},
      click() {},
    });
    const byId = new Map([
      ['load', makeEl('load')],
      ['page-error', makeEl('page-error')],
      ['open', makeEl('open')],
      ['file', makeEl('file')],
      ['timeline-data', makeEl('timeline-data', embeddedData)],
    ]);
    const timeline = {
      lang: '',
      messages: null,
      token: null,
      src: '',
      data: null,
      fileName: '',
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      pinCursor() {
        return true;
      },
    };
    const mockWindow = {
      VehicleSilTimeline: { MESSAGES, LANGUAGES, pickLanguage, text },
      sessionStorage: { getItem: () => 'tok', setItem() {} },
      addEventListener() {},
    };
    const mockDocument = {
      documentElement: { lang: '' },
      title: '',
      body: { textContent: '', classList: { add() {}, remove() {} } },
      getElementById: (id) => byId.get(id) ?? null,
      querySelector: (sel) => (sel === 'vehicle-sil-timeline' ? timeline : null),
      querySelectorAll: () => [],
      createElement: () => ({ textContent: '' }),
      addEventListener() {},
    };
    const mockLocation = {
      href: href + search,
      origin,
      protocol,
      search,
      hash: '',
      pathname: '/timeline/timeline.html',
      assign(url) {
        navigated.push(url);
      },
    };
    new Function(
      'window',
      'document',
      'location',
      'customElements',
      'history',
      'navigator',
      'URLSearchParams',
      pageCode,
    )(
      mockWindow,
      mockDocument,
      mockLocation,
      { get: () => true },
      { state: null, replaceState() {} },
      { languages: ['en'], language: 'en' },
      URLSearchParams,
    );

    const fireOpenCan = (detail) => {
      for (const fn of listeners.get('opencan') ?? []) fn({ detail });
    };
    return { navigated, fireOpenCan, timeline };
  }

  // Safe root-relative /api/timeline/<id>
  const ok1 = runPage({ search: '?src=%2Fapi%2Ftimeline%2Frun-42_a.1' });
  ok1.fireOpenCan({ atMs: 250.5, fault: { index: 0 } });
  assert.deepEqual(ok1.navigated, ['../can?timeline=api/timeline/run-42_a.1&at=250.5']);

  // Safe same-origin absolute URL
  const ok2 = runPage({ search: '?src=http%3A%2F%2F127.0.0.1%3A8765%2Fapi%2Ftimeline%2Frun7' });
  ok2.fireOpenCan({ atMs: 0, fault: { index: 0 } });
  assert.deepEqual(ok2.navigated, ['../can?timeline=api/timeline/run7&at=0']);

  // Reject unsafe external origins, protocol-relative URLs, path traversal (..), query/hash, non-API paths, file://, and embedded data
  for (const badSrc of [
    'https://evil.example/api/timeline/run1',
    'http://127.0.0.1:9999/api/timeline/run1',
    '//evil.example/api/timeline/run1',
    '../api/timeline/run1',
    '/api/timeline/../session',
    '/api/timeline/foo..bar',
    '/api/timeline/run1/extra',
    '/api/timeline/run1?token=leak',
    '/api/timeline/run1#frag',
    '/static/run1.timeline.json',
    'javascript:alert(1)',
    'data:application/json,{}',
  ]) {
    const res = runPage({ search: `?src=${encodeURIComponent(badSrc)}` });
    res.fireOpenCan({ atMs: 100, fault: { index: 0 } });
    assert.deepEqual(res.navigated, [], `must reject unsafe src: ${badSrc}`);
  }

  // Reject file:// protocol
  const filePage = runPage({
    search: '?src=%2Fapi%2Ftimeline%2Frun1',
    href: 'file:///tmp/timeline.html',
    origin: 'null',
    protocol: 'file:',
  });
  filePage.fireOpenCan({ atMs: 100, fault: { index: 0 } });
  assert.deepEqual(filePage.navigated, []);

  // Reject when embedded or dropped local file data is loaded
  const embedded = runPage({
    search: '?src=%2Fapi%2Ftimeline%2Frun1',
    embeddedData: '{"vehicle_sil_timeline":2}',
  });
  embedded.fireOpenCan({ atMs: 100, fault: { index: 0 } });
  assert.deepEqual(embedded.navigated, []);

  // Reject negative or NaN atMs
  const badAt = runPage({ search: '?src=%2Fapi%2Ftimeline%2Frun1' });
  badAt.fireOpenCan({ atMs: -1, fault: { index: 0 } });
  badAt.fireOpenCan({ atMs: Number.NaN, fault: { index: 0 } });
  assert.deepEqual(badAt.navigated, []);
});

test('half-open [effectiveStartMs, effectiveEndMs) boundary, controller trimming, and .fault-open-can button aria-selected isolation', async () => {
  // Controller whitespace trimming
  const parsed = readFaults([
    {
      index: 0,
      placement: 'can_bus_simulator',
      network: 'J1939_CAN',
      participant: 'Engine',
      controller: '  J1939_CAN  ',
      direction: 'tx',
      requested_start_ms: 200,
      requested_end_ms: 500,
      effective_start_ms: 200,
      effective_end_ms: 500,
      end_reason: 'scheduled_end',
      drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 1,
      placement: 'ecu_gate',
      network: 'J1939_CAN',
      participant: 'Dashboard',
      controller: '   ',
      direction: 'rx',
      requested_start_ms: 500,
      requested_end_ms: 800,
      effective_start_ms: 500,
      effective_end_ms: 800,
      end_reason: 'cleared',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 1,
    },
    {
      index: 2,
      placement: 'can_bus_simulator',
      network: 'AUX_CAN',
      participant: 'Instant',
      direction: 'both',
      requested_start_ms: 900,
      requested_end_ms: 900,
      effective_start_ms: 900,
      effective_end_ms: 900,
      end_reason: 'cleared',
      drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
      matched_controllers: 1,
    },
  ]);
  assert.equal(parsed[0].controller, 'J1939_CAN');
  assert.equal(parsed[1].controller, null);

  // Unit half-open checks on adjacent [200, 500) and [500, 800) + zero-width [900, 900)
  assert.equal(isFaultActiveAt(parsed[0], 200), true);
  assert.equal(isFaultActiveAt(parsed[0], 499.9), true);
  assert.equal(isFaultActiveAt(parsed[0], 500), false);
  assert.equal(isFaultActiveAt(parsed[1], 500), true);
  assert.equal(isFaultActiveAt(parsed[1], 799.9), true);
  assert.equal(isFaultActiveAt(parsed[1], 800), false);
  assert.equal(isFaultActiveAt(parsed[2], 900), true);
  assert.equal(isFaultActiveAt(parsed[2], 899), false);
  assert.equal(isFaultActiveAt(parsed[2], 901), false);

  await withMockDom(async ({ Element }) => {
    const tl = makeFaultTimeline([
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'J1939_CAN',
        participant: 'Engine',
        controller: '  J1939_CAN  ',
        direction: 'tx',
        requested_start_ms: 200,
        requested_end_ms: 500,
        effective_start_ms: 200,
        effective_end_ms: 500,
        end_reason: 'scheduled_end',
        drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 1,
        placement: 'ecu_gate',
        network: 'J1939_CAN',
        participant: 'Dashboard',
        controller: '   ',
        direction: 'rx',
        requested_start_ms: 500,
        requested_end_ms: 800,
        effective_start_ms: 500,
        effective_end_ms: 800,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
    ]);

    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const rows = () => el._shadow.querySelectorAll('[data-testid=fault-row]');
    const openBtns = () => el._shadow.querySelectorAll('[data-testid=fault-open-can]');

    // At t = 500: ONLY [500, 800) (fault #1) is active, NOT [200, 500) (fault #0)
    el.pinCursor(500);
    assert.equal(rows()[0].className.includes('active-at-cursor'), false);
    assert.equal(rows()[0].getAttribute('aria-selected'), 'false');
    assert.equal(rows()[1].className.includes('active-at-cursor'), true);
    assert.equal(rows()[1].getAttribute('aria-selected'), 'true');
    const readoutAt500 = el._shadow.getElementById('cursor-faults').textContent;
    assert.ok(readoutAt500.includes('Dashboard'), readoutAt500);
    assert.equal(readoutAt500.includes('Engine'), false, readoutAt500);

    // .fault-open-can buttons must NEVER receive aria-selected, .selected, or .active-at-cursor
    for (const btn of openBtns()) {
      assert.equal(btn.hasAttribute('aria-selected'), false);
      assert.equal(btn.className.includes('selected'), false);
      assert.equal(btn.className.includes('active-at-cursor'), false);
    }

    // Clicking Open CAN on fault #1 selects row #1 but still never mutates any .fault-open-can button
    openBtns()[1].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(rows()[1].className.includes('selected'), true);
    for (const btn of openBtns()) {
      assert.equal(btn.hasAttribute('aria-selected'), false);
      assert.equal(btn.className.includes('selected'), false);
      assert.equal(btn.className.includes('active-at-cursor'), false);
    }

    // At t = 800: NEITHER [200, 500) nor [500, 800) is active
    el.pinCursor(800);
    assert.equal(rows()[0].className.includes('active-at-cursor'), false);
    assert.equal(rows()[0].getAttribute('aria-selected'), 'false');
    assert.equal(rows()[1].className.includes('active-at-cursor'), false);
    assert.equal(rows()[1].getAttribute('aria-selected'), 'false');
    assert.equal(el._shadow.getElementById('cursor-faults').textContent, '');
    for (const btn of openBtns()) {
      assert.equal(btn.hasAttribute('aria-selected'), false);
    }
  });
});

test('multibus network_kind renders CAN/LIN/ETH badges and restricts Open CAN & opencan event to CAN or legacy null', async () => {
  const tl = makeFaultTimeline(
    [
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'J1939_CAN',
        network_kind: 'can',
        participant: 'Engine',
        direction: 'tx',
        requested_start_ms: 100,
        requested_end_ms: 300,
        effective_start_ms: 100,
        effective_end_ms: 300,
        end_reason: 'scheduled_end',
        drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 1,
        placement: 'ecu_gate',
        network: 'LIN_BODY',
        network_kind: 'lin',
        participant: 'Body',
        direction: 'rx',
        requested_start_ms: 350,
        requested_end_ms: 550,
        effective_start_ms: 350,
        effective_end_ms: 550,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 2,
        placement: 'ecu_gate',
        network: 'ETH_BACKBONE',
        network_kind: 'ethernet',
        participant: 'Gateway',
        direction: 'both',
        requested_start_ms: 600,
        requested_end_ms: 800,
        effective_start_ms: 600,
        effective_end_ms: 800,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 3,
        placement: 'ecu_gate',
        network: 'LEGACY_BUS',
        participant: 'Legacy',
        direction: 'rx',
        requested_start_ms: 820,
        requested_end_ms: 900,
        effective_start_ms: 820,
        effective_end_ms: 900,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
    ],
    { vehicle_sil_timeline: 3 },
  );

  await withMockDom(async ({ Element }) => {
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    const openEvents = [];
    el.addEventListener('opencan', (e) => openEvents.push(e.detail));

    const badges = el._shadow.querySelectorAll('[data-testid=fault-network-kind]');
    assert.deepEqual(
      badges.map((b) => b.textContent),
      ['CAN', 'LIN', 'ETH'],
    );

    const openBtns = el._shadow.querySelectorAll('[data-testid=fault-open-can]');
    // Only index 0 (can) and index 3 (legacy null) have Open CAN button; index 1 (lin) and 2 (ethernet) do NOT!
    assert.deepEqual(
      openBtns.map((b) => Number(b.getAttribute('data-fault-index'))),
      [0, 3],
    );

    const bars = el._shadow.querySelectorAll('[data-testid=fault-bar]');
    assert.equal(bars.length, 4);
    assert.equal(bars[0].getAttribute('data-network-kind'), 'can');
    assert.equal(bars[1].getAttribute('data-network-kind'), 'lin');
    assert.equal(bars[2].getAttribute('data-network-kind'), 'ethernet');
    assert.equal(bars[3].getAttribute('data-network-kind'), null);

    // Clicking LIN fault bar pins cursor at 350 ms without emitting opencan!
    bars[1].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 350);
    assert.equal(openEvents.length, 0);

    // Clicking Ethernet fault bar pins cursor at 600 ms without emitting opencan!
    bars[2].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 600);
    assert.equal(openEvents.length, 0);

    // Clicking CAN fault bar pins cursor at 100 ms AND emits opencan with networkKind='can'!
    bars[0].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 100);
    assert.equal(openEvents.length, 1);
    assert.equal(openEvents[0].fault.networkKind, 'can');

    // Clicking legacy null fault bar pins cursor at 820 ms AND emits opencan with networkKind=null!
    bars[3].dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.equal(el.cursor, 820);
    assert.equal(openEvents.length, 2);
    assert.equal(openEvents[1].fault.networkKind, null);
  });
});
