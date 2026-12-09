import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffTimelines, earliestDivergenceMs } from '../src/diff.ts';
import { pickLanguage, text } from '../src/i18n.ts';
import { defaultFit, laneRange } from '../src/layout.ts';
import { LANGUAGES, MESSAGES } from '../src/messages.ts';
import { BAND_HEIGHT, COMPARE_BAND_EXTRA, STRIP_HEIGHT } from '../src/types.ts';
import {
  TIMELINE_DIR,
  findNodes,
  makeDynamicTimeline,
  makeSeries,
  model,
  withMockDom,
} from './support.mjs';

const flush = () => new Promise((r) => Promise.resolve().then(r));
const tick = () => new Promise((r) => globalThis.setTimeout(r, 0));

function wireObserved(el, observed) {
  const observedSet = new Set(observed);
  const origSet = el.setAttribute.bind(el);
  const origRemove = el.removeAttribute.bind(el);
  el.setAttribute = (name, value) => {
    const before = el.getAttribute(name);
    const next = String(value);
    origSet(name, next);
    if (observedSet.has(name)) el.attributeChangedCallback(name, before, next);
  };
  el.removeAttribute = (name) => {
    const had = el.hasAttribute(name);
    const before = el.getAttribute(name);
    origRemove(name);
    if (had && observedSet.has(name)) el.attributeChangedCallback(name, before, null);
  };
}

function makeBaseDoc(overrides = {}) {
  return makeDynamicTimeline({
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: {
      file: 'scenarios/check.yaml',
      name: 'compare check',
      status: 'passed',
      over_at_ms: 100,
      end_ms: 100,
    },
    variables: [
      {
        name: 'Engine.throttle',
        participant: 'Engine',
        type: 'real',
        causality: 'input',
        unit: '%',
        min: 0,
        max: 100,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: true,
      },
      {
        name: 'Engine.flag',
        participant: 'Engine',
        type: 'bool',
        causality: 'input',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: true,
      },
    ],
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 50],
        [80, 60],
      ]),
      makeSeries(
        'Engine.throttle',
        'sampled',
        [
          [0, 10],
          [40, 48],
          [80, 58],
        ],
        { last_ms: 100 },
      ),
      makeSeries('Engine.flag', 'written', [
        [0, false],
        [50, true],
      ]),
      makeSeries(
        'Engine.flag',
        'sampled',
        [
          [0, false],
          [50, true],
        ],
        { last_ms: 100 },
      ),
    ],
    ...overrides,
  });
}

// --- earliestDivergenceMs() unit tests

test('earliestDivergenceMs returns null for identical, end-time-only, added/removed vars only, and CAN eviction only', () => {
  const base = makeBaseDoc();
  assert.equal(earliestDivergenceMs(diffTimelines(base, base)), null);

  // End-time-only difference (identical on [0, 100])
  const longer = makeBaseDoc({
    recorded_to_ms: 200,
    scenario: { ...base.scenario, over_at_ms: 200, end_ms: 200 },
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 50],
        [80, 60],
        [150, 90],
      ]),
      makeSeries(
        'Engine.throttle',
        'sampled',
        [
          [0, 10],
          [40, 48],
          [80, 58],
          [150, 88],
        ],
        { last_ms: 200 },
      ),
      makeSeries('Engine.flag', 'written', [
        [0, false],
        [50, true],
      ]),
      makeSeries(
        'Engine.flag',
        'sampled',
        [
          [0, false],
          [50, true],
        ],
        { last_ms: 200 },
      ),
    ],
  });
  const endOnly = diffTimelines(base, longer);
  assert.equal(endOnly.identical, false);
  assert.equal(endOnly.endTimeDiffMs, 100);
  assert.equal(earliestDivergenceMs(endOnly), null);

  // Added variable only
  const withExtraVar = makeBaseDoc({
    variables: [
      ...base.variables,
      {
        name: 'Brake.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        min: 0,
        max: 100,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: false,
      },
    ],
  });
  const addedOnly = diffTimelines(base, withExtraVar);
  assert.equal(addedOnly.identical, false);
  assert.deepEqual(addedOnly.addedVariables, ['Brake.pressure']);
  assert.equal(earliestDivergenceMs(addedOnly), null);

  // CAN eviction only
  const evicted = makeBaseDoc({
    limits: {
      points_per_series: 10000,
      points_total: 100000,
      dropped: [],
      can_dropped: [{ network: 'CAN1', dropped: 5, dropped_from_ms: 10, dropped_before_ms: 30 }],
    },
  });
  const evictOnly = diffTimelines(base, evicted);
  assert.equal(evictOnly.identical, false);
  assert.equal(evictOnly.can.requestedEvictedAfter, true);
  assert.equal(earliestDivergenceMs(evictOnly), null);

  assert.throws(() => earliestDivergenceMs(endOnly, { atol: -1 }), RangeError);
  assert.throws(() => earliestDivergenceMs(endOnly, { rtol: Number.NaN }), RangeError);
});

test('earliestDivergenceMs picks exact diverged timestamps without masking by unchanged earlier fields', () => {
  // 1. RTS/CTS can_evidence: unchanged started_at_ms=50 must NOT mask at_ms change 80 -> 85
  const rtsBefore = makeBaseDoc({
    steps: [
      {
        index: 1,
        kind: 'expect_can',
        status: 'passed',
        start_ms: 40,
        at_ms: 100,
        end_ms: 100,
        can_evidence: {
          network: 'J1939',
          kind: 'j1939',
          pgn: 61444,
          sa: 0,
          started_at_ms: 50,
          at_ms: 80,
          observable_at_ms: 100,
          ack_at_ms: 100,
          matched_count: 1,
          signals: [],
        },
      },
    ],
  });
  const rtsAfterAt = makeBaseDoc({
    steps: [
      {
        ...rtsBefore.steps[0],
        can_evidence: { ...rtsBefore.steps[0].can_evidence, at_ms: 85 },
      },
    ],
  });
  assert.equal(earliestDivergenceMs(diffTimelines(rtsBefore, rtsAfterAt)), 80);

  // 2. Non-time can_evidence attribute (sa 0 -> 3): falls back to observableAtMs / atMs (80), NOT started_at_ms (50)
  const rtsAfterSa = makeBaseDoc({
    steps: [
      {
        ...rtsBefore.steps[0],
        can_evidence: { ...rtsBefore.steps[0].can_evidence, sa: 3 },
      },
    ],
  });
  assert.equal(earliestDivergenceMs(diffTimelines(rtsBefore, rtsAfterSa)), 80);

  // 3. conditionDiffs with null sampleMs falls back to step at_ms (90)
  const condNullBefore = makeBaseDoc({
    scenario: { file: 's.yaml', name: 's', status: 'failed', over_at_ms: 90, end_ms: 90 },
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        start_ms: 10,
        at_ms: 90,
        end_ms: 90,
        code: 'scenario-failed',
        failure: {
          at_ms: 90,
          code: 'scenario-failed',
          write: null,
          writes: [],
          conditions: [
            {
              condition: 0,
              variable: 'Engine.throttle',
              expected: [{ op: 'eq', value: 10, tolerance: null }],
              actual: null,
              sample_ms: null,
            },
          ],
        },
      },
    ],
  });
  const condNullAfter = makeBaseDoc({
    scenario: condNullBefore.scenario,
    steps: [
      {
        ...condNullBefore.steps[0],
        failure: {
          ...condNullBefore.steps[0].failure,
          conditions: [
            {
              ...condNullBefore.steps[0].failure.conditions[0],
              expected: [{ op: 'eq', value: 20, tolerance: null }],
            },
          ],
        },
      },
    ],
  });
  assert.equal(earliestDivergenceMs(diffTimelines(condNullBefore, condNullAfter)), 90);

  // 4. conditionDiffs with compared[]: unchanged compared[0]@20 does NOT mask changed compared[1]@70
  const cmpBefore = makeBaseDoc({
    scenario: { file: 's.yaml', name: 's', status: 'failed', over_at_ms: 90, end_ms: 90 },
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        start_ms: 10,
        at_ms: 90,
        end_ms: 90,
        code: 'scenario-failed',
        failure: {
          at_ms: 90,
          code: 'scenario-failed',
          write: null,
          writes: [],
          conditions: [
            {
              condition: 0,
              variable: 'Engine.throttle',
              expected: [{ op: 'eq', value: null, variable: 'Ref.a', tolerance: null }],
              actual: 50,
              sample_ms: 85,
              compared: [
                { variable: 'Ref.a', value: 10, sample_ms: 20 },
                { variable: 'Ref.b', value: 30, sample_ms: 70 },
              ],
            },
          ],
        },
      },
    ],
  });
  const cmpAfter = makeBaseDoc({
    scenario: cmpBefore.scenario,
    steps: [
      {
        ...cmpBefore.steps[0],
        failure: {
          ...cmpBefore.steps[0].failure,
          conditions: [
            {
              ...cmpBefore.steps[0].failure.conditions[0],
              compared: [
                { variable: 'Ref.a', value: 10, sample_ms: 20 },
                { variable: 'Ref.b', value: 35, sample_ms: 75 },
              ],
            },
          ],
        },
      },
    ],
  });
  assert.equal(earliestDivergenceMs(diffTimelines(cmpBefore, cmpAfter)), 70);

  // 5. Cross-category minimum: event@15, fault@25, can@30, variable@40, scenarioFailure@80
  const crossBefore = makeBaseDoc({
    scenario: {
      file: 's.yaml',
      name: 's',
      status: 'failed',
      over_at_ms: 100,
      end_ms: 100,
      failed_at_ms: 80,
      code: 'scenario-write',
    },
  });
  const crossAfter = makeBaseDoc({
    scenario: {
      ...crossBefore.scenario,
      failed_at_ms: 95,
    },
    events: [{ at_ms: 15, participant: 'Engine', level: 'warning', text: 'spike' }],
    can_frames: [{ at_ms: 30, network: 'CAN1', id: 0x100, extended: false, dlc: 1, data: 'aa' }],
    faults: [
      {
        index: 0,
        placement: 'ecu_gate',
        network: 'CAN1',
        participant: 'Engine',
        direction: 'tx',
        requested_start_ms: 25,
        effective_start_ms: 25,
        effective_end_ms: 50,
        end_reason: 'scheduled_end',
        drop_counts: { tx_canceled: 1, rx_suppressed: 0 },
        matched_controllers: 1,
      },
    ],
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 99],
        [80, 60],
      ]),
      ...crossBefore.series.slice(1),
    ],
  });
  assert.equal(earliestDivergenceMs(diffTimelines(crossBefore, crossAfter)), 15);
});

// --- Layout: laneRange / defaultFit with compareV

test('laneRange expands declared range on !fit when baseline exceeds [min, max] and fits both when fit=true', () => {
  const afterModel = model(makeBaseDoc());
  const beforeModel = model(
    makeBaseDoc({
      series: [
        makeSeries('Engine.throttle', 'written', [
          [0, 10],
          [40, 140],
        ]),
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, -15],
            [40, 48],
          ],
          { last_ms: 100 },
        ),
      ],
    }),
  );
  const v = afterModel.byName.get('Engine.throttle');
  const cv = beforeModel.byName.get('Engine.throttle');

  assert.equal(laneRange.length, 2);
  assert.deepEqual(laneRange(v, false), [0, 100]);
  assert.deepEqual(laneRange(v, false, cv), [-15, 140]);
  const [fitLo, fitHi] = laneRange(v, true, cv);
  assert.ok(fitLo < -15 && fitHi > 140);

  // Small-span primary (10..12) would auto-fit alone, but with baseline spanning 0..90 defaultFit becomes false
  const narrowAfter = model(
    makeBaseDoc({
      series: [
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 10],
            [50, 12],
          ],
          { last_ms: 100 },
        ),
      ],
    }),
  );
  const wideBefore = model(
    makeBaseDoc({
      series: [
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 0],
            [50, 90],
          ],
          { last_ms: 100 },
        ),
      ],
    }),
  );
  assert.equal(defaultFit(narrowAfter.byName.get('Engine.throttle')), true);
  assert.equal(
    defaultFit(narrowAfter.byName.get('Engine.throttle'), wideBefore.byName.get('Engine.throttle')),
    false,
  );
});

// --- Element DOM rendering, readouts, discrete +6px non-collision, effectiveDomain, #compare-error / #compare-note, divergenceAt

test('element compare overlay renders independent written/sampled ghosts, readouts, discrete +6px strip below held, and non-clipping', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    wireObserved(el, Element.observedAttributes);

    // Primary has a passed write at 0 ms and a refused write at 50 ms, creating a 'held' strip on Engine.flag written band
    const afterDoc = makeBaseDoc({
      scenario: { file: 's.yaml', name: 's', status: 'failed', over_at_ms: 80, end_ms: 100 },
      steps: [
        {
          index: 1,
          kind: 'set',
          status: 'passed',
          start_ms: 0,
          at_ms: 0,
          end_ms: 0,
          code: null,
          failure: null,
        },
        {
          index: 2,
          kind: 'set',
          status: 'failed',
          start_ms: 50,
          at_ms: 50,
          end_ms: 50,
          code: 'scenario-write',
          failure: {
            at_ms: 50,
            code: 'scenario-write',
            write: 0,
            conditions: [],
            writes: [
              {
                variable: 'Engine.flag',
                at_ms: 50,
                value: true,
                point: 1,
                applied: false,
                reason: 'refused',
              },
            ],
          },
        },
      ],
      lines: [
        {
          variable: 'Engine.flag',
          kind: 'set',
          step: 1,
          from_ms: 0,
          to_ms: 0,
          text: 'Engine.flag = false',
        },
      ],
      series: [
        makeSeries('Engine.throttle', 'written', [
          [0, 10],
          [40, 50],
          [80, 60],
        ]),
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 10],
            [40, 55],
            [80, 58],
          ],
          { last_ms: 100 },
        ),
        makeSeries(
          'Engine.flag',
          'written',
          [
            [0, false],
            [50, true],
          ],
          { not_applied_from: 1 },
        ),
        makeSeries(
          'Engine.flag',
          'sampled',
          [
            [0, false],
            [50, false],
          ],
          { last_ms: 100 },
        ),
      ],
    });

    // Baseline differs on throttle written & sampled, has an extra variable, and extends to 250 ms
    const beforeDoc = makeBaseDoc({
      recorded_to_ms: 250,
      scenario: { file: 's.yaml', name: 's', status: 'passed', over_at_ms: 250, end_ms: 250 },
      variables: [
        ...afterDoc.variables,
        {
          name: 'Aux.onlyBaseline',
          participant: 'Aux',
          type: 'real',
          causality: 'output',
          unit: 'V',
          min: 0,
          max: 12,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
        },
      ],
      series: [
        makeSeries('Engine.throttle', 'written', [
          [0, 10],
          [40, 40],
          [80, 60],
          [200, 75],
        ]),
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 10],
            [40, 45],
            [80, 58],
            [200, 74],
          ],
          { last_ms: 250 },
        ),
        makeSeries('Engine.flag', 'written', [
          [0, false],
          [50, false],
          [150, true],
        ]),
        makeSeries(
          'Engine.flag',
          'sampled',
          [
            [0, false],
            [50, true],
          ],
          { last_ms: 250 },
        ),
        makeSeries('Aux.onlyBaseline', 'sampled', [[0, 12]], { last_ms: 250 }),
      ],
      limits: {
        points_per_series: 10000,
        points_total: 100000,
        dropped: [
          {
            variable: 'Engine.throttle',
            source: 'sampled',
            dropped: 2,
            dropped_from_ms: 60,
            dropped_before_ms: 75,
          },
        ],
      },
    });

    const compareLoads = [];
    el.addEventListener('compareload', (ev) =>
      compareLoads.push({ detail: ev.detail, bubbles: ev.bubbles }),
    );
    el.data = afterDoc;
    el.compareFileName = 'before.timeline.json';
    el.compareData = beforeDoc;
    el.divergenceAt = 40;
    el.connectedCallback();
    await flush();

    assert.equal(compareLoads.length, 1);
    assert.deepEqual(compareLoads[0], { detail: { file: 'before.timeline.json' }, bubbles: false });
    assert.ok(el.loadedTimeline);
    assert.ok(el.loadedCompareTimeline);

    // 1. Numeric lane has both ghost-sent and ghost-seen BEFORE primary .series paths
    const throttleSvg = el._shadow
      .querySelectorAll('svg')
      .find((n) => n.getAttribute('aria-label')?.startsWith('Engine.throttle:'));
    assert.ok(throttleSvg);
    const paths = findNodes(throttleSvg, (n) => n.tagName === 'path');
    const ghostSentIdx = paths.findIndex((p) =>
      (p.getAttribute('class') || '').includes('ghost-sent'),
    );
    const ghostSeenIdx = paths.findIndex((p) =>
      (p.getAttribute('class') || '').includes('ghost-seen'),
    );
    const primarySeenIdx = paths.findIndex((p) =>
      (p.getAttribute('class') || '').includes('series seen'),
    );
    const primarySentIdx = paths.findIndex((p) =>
      (p.getAttribute('class') || '').includes('series sent'),
    );
    assert.ok(ghostSentIdx >= 0 && ghostSeenIdx >= 0, 'both written and sampled ghost paths exist');
    assert.ok(
      ghostSentIdx < primarySentIdx && ghostSeenIdx < primarySeenIdx,
      'ghosts drawn beneath primary',
    );
    assert.equal(paths[ghostSentIdx].getAttribute('stroke-dasharray'), '4 3');
    assert.equal(paths[ghostSentIdx].getAttribute('pointer-events'), 'none');

    // 2. Discrete lane height expands by +6px per sub-band, and ghost-state sits strictly below 'held'
    const flagSvg = el._shadow
      .querySelectorAll('svg')
      .find((n) => n.getAttribute('aria-label')?.startsWith('Engine.flag:'));
    assert.ok(flagSvg);
    assert.equal(
      Number(flagSvg.getAttribute('height')),
      STRIP_HEIGHT + 2 * (BAND_HEIGHT + COMPARE_BAND_EXTRA) + 8,
    );
    const heldRects = findNodes(
      flagSvg,
      (n) => n.tagName === 'rect' && (n.getAttribute('class') || '').includes('state sent held'),
    );
    const ghostSentRects = findNodes(
      flagSvg,
      (n) => n.tagName === 'rect' && (n.getAttribute('class') || '').includes('ghost-sent'),
    );
    assert.ok(heldRects.length > 0, 'held strip exists on Engine.flag written band');
    assert.ok(ghostSentRects.length > 0, 'ghost-sent strip exists on Engine.flag written band');
    const heldBottom =
      Number(heldRects[0].getAttribute('y')) + Number(heldRects[0].getAttribute('height'));
    const ghostTop = Number(ghostSentRects[0].getAttribute('y'));
    assert.ok(
      ghostTop >= heldBottom + 1,
      `ghost strip (${ghostTop}) must sit below held (${heldBottom})`,
    );
    assert.equal(Number(ghostSentRects[0].getAttribute('height')), 5);

    // 3. #compare-note reports baseline-only variable independently of #chart-note
    const compareNote = el._shadow.getElementById('compare-note');
    assert.equal(compareNote.hidden, false);
    assert.match(compareNote.textContent, /Aux\.onlyBaseline/);

    // 4. divergence-line rendered and #show-divergence button visible & jumps/pins at 40 ms
    const divLines = findNodes(
      el._shadow,
      (n) => n.tagName === 'line' && n.getAttribute('data-part') === 'divergence-line',
    );
    assert.ok(divLines.length > 0);
    const showDivBtn = el._shadow.getElementById('show-divergence');
    assert.equal(showDivBtn.hidden, false);
    showDivBtn.click();
    assert.equal(el.cursor, 40);

    // 5. Cursor readout at 40 ms shows independent sent & seen deltas; at 80 ms shows identical values normally; at 65 ms shows dropped baseline
    const laneReadout = (varName) => {
      const lane = el._shadow
        .querySelectorAll('.lane')
        .find((l) => l.textContent.includes(varName));
      return lane.querySelector('.readout').textContent;
    };
    assert.equal(laneReadout('Engine.throttle'), 'sent 40 → 50 (Δ +10) · seen 45 → 55 (Δ +10)');
    assert.equal(laneReadout('Engine.flag'), 'sent false · seen false');

    el.pinCursor(55);
    assert.equal(laneReadout('Engine.flag'), 'sent false → true (not applied) · seen true → false');

    el.pinCursor(80);
    assert.equal(laneReadout('Engine.throttle'), 'sent 60 · seen 58');

    el.pinCursor(65);
    assert.match(laneReadout('Engine.throttle'), /seen dropped → 55/);

    // 6. effectiveDomain allows resetView() and pinCursor(220) beyond primary domain [0, 100]
    const primaryEnd = model(afterDoc).domain[1];
    const compareEnd = model(beforeDoc).domain[1];
    assert.ok(compareEnd > primaryEnd);
    el.resetView();
    assert.equal(el.from, 0);
    assert.equal(el.to, compareEnd);
    assert.equal(el.pinCursor(220), true);
    assert.equal(el.cursor, 220);
    assert.match(laneReadout('Engine.throttle'), /sent 75 → —/);

    // 7. Clearing compareData clamps view back to primary domain and emits no compareload
    el.compareData = null;
    await flush();
    assert.equal(compareLoads.length, 1);
    assert.equal(el.loadedCompareTimeline, null);
    assert.equal(el.to, primaryEnd);
    assert.equal(compareNote.hidden, true);
  });
});

test('switching from a longer baseline to a shorter baseline clamps out-of-domain and overlapping zoomed views', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    wireObserved(el, Element.observedAttributes);

    const primaryDoc = makeBaseDoc();
    const longBaseline = makeBaseDoc({
      recorded_to_ms: 300,
      scenario: { file: 's.yaml', name: 'long', status: 'passed', over_at_ms: 300, end_ms: 300 },
      series: [
        makeSeries('Engine.throttle', 'written', [
          [0, 10],
          [300, 75],
        ]),
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 10],
            [300, 74],
          ],
          { last_ms: 300 },
        ),
      ],
    });
    const shortBaseline = makeBaseDoc({
      recorded_to_ms: 80,
      scenario: { file: 's.yaml', name: 'short', status: 'passed', over_at_ms: 80, end_ms: 80 },
      series: [
        makeSeries('Engine.throttle', 'written', [
          [0, 10],
          [80, 40],
        ]),
        makeSeries(
          'Engine.throttle',
          'sampled',
          [
            [0, 10],
            [80, 38],
          ],
          { last_ms: 80 },
        ),
      ],
    });
    const primaryEnd = model(primaryDoc).domain[1];

    el.data = primaryDoc;
    el.compareData = longBaseline;
    el.connectedCallback();
    await flush();

    // 1. Zoom strictly inside the extended baseline tail [180, 258], then switch to shorter baseline.
    el.from = 180;
    el.to = 258;
    await flush();
    assert.equal(el.from, 180);
    assert.equal(el.to, 258);

    el.compareData = shortBaseline;
    await flush();
    assert.equal(el.from, 0);
    assert.equal(el.to, primaryEnd);
    assert.match(el._shadow.getElementById('range').textContent, /Showing 0 ms to/);

    // Subsequent zoom operations work normally after clamping.
    el.from = 20;
    el.to = 60;
    await flush();
    assert.equal(el.from, 20);
    assert.equal(el.to, 60);
    el.zoomOut();
    assert.ok(el.from < 20 && el.to > 60 && el.to <= primaryEnd);

    // 2. Partial overlap [50, 220] clamps upper bound to primaryEnd while keeping lower bound 50.
    el.compareData = longBaseline;
    await flush();
    el.from = 50;
    el.to = 220;
    await flush();
    assert.equal(el.from, 50);
    assert.equal(el.to, 220);

    el.compareData = shortBaseline;
    await flush();
    assert.equal(el.from, 50);
    assert.equal(el.to, primaryEnd);

    // 3. In-bounds zoom [20, 60] is preserved unchanged across baseline switches.
    el.from = 20;
    el.to = 60;
    await flush();
    el.compareData = longBaseline;
    await flush();
    assert.equal(el.from, 20);
    assert.equal(el.to, 60);
    el.compareData = shortBaseline;
    await flush();
    assert.equal(el.from, 20);
    assert.equal(el.to, 60);
  });
});

test('type mismatch suppresses ghost shapes while still showing Before -> After readout without delta', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    wireObserved(el, Element.observedAttributes);
    const afterDoc = makeBaseDoc({
      variables: [
        {
          name: 'Engine.mode',
          participant: 'Engine',
          type: 'integer',
          causality: 'output',
          min: 0,
          max: 5,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
      ],
      series: [makeSeries('Engine.mode', 'sampled', [[0, 2]], { last_ms: 100 })],
    });
    const beforeDoc = makeBaseDoc({
      variables: [
        {
          name: 'Engine.mode',
          participant: 'Engine',
          type: 'bool',
          causality: 'output',
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
      ],
      series: [makeSeries('Engine.mode', 'sampled', [[0, true]], { last_ms: 100 })],
    });
    el.data = afterDoc;
    el.compareData = beforeDoc;
    el.connectedCallback();
    await flush();

    const modeSvg = el._shadow
      .querySelectorAll('svg')
      .find((n) => n.getAttribute('aria-label')?.startsWith('Engine.mode:'));
    assert.equal(
      findNodes(modeSvg, (n) => (n.getAttribute('class') || '').includes('ghost-')).length,
      0,
    );
    el.pinCursor(10);
    const lane = el._shadow
      .querySelectorAll('.lane')
      .find((l) => l.textContent.includes('Engine.mode'));
    assert.equal(lane.querySelector('.readout').textContent, 'seen true → 2');
  });
});

test('#compare-error preserves primary timeline across redraws, localizes on lang change, and clears on valid compareData', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    wireObserved(el, Element.observedAttributes);
    const errors = [];
    el.addEventListener('compareerror', (ev) =>
      errors.push({ detail: ev.detail, bubbles: ev.bubbles }),
    );

    el.data = makeBaseDoc();
    el.compareData = '{ bad json';
    el.connectedCallback();
    await flush();

    assert.equal(errors.length, 1);
    assert.equal(errors[0].bubbles, false);
    assert.equal(el._shadow.getElementById('view').hidden, false);
    const cmpErr = el._shadow.getElementById('compare-error');
    assert.equal(cmpErr.hidden, false);
    assert.equal(cmpErr.getAttribute('role'), 'alert');
    assert.match(cmpErr.textContent, /Cannot show baseline timeline/);

    // Triggering renderChart() via variables change updates #chart-note without wiping #compare-error
    el.variables = ['Engine.throttle', 'NoSuch.var'];
    await flush();
    assert.equal(el._shadow.getElementById('chart-note').hidden, false);
    assert.equal(cmpErr.hidden, false);

    // Switching language re-localizes #compare-error without re-emitting compareerror
    el.setAttribute('lang', 'ja');
    await flush();
    assert.equal(errors.length, 1);
    assert.match(cmpErr.textContent, /基準タイムラインを表示できません/);

    // Loading a valid baseline hides #compare-error
    el.compareData = makeBaseDoc();
    await flush();
    assert.equal(cmpErr.hidden, true);
  });
});

test('async compareSrc lifecycle: token/headers re-fetch in data mode, aria-busy across both fetches, disconnect/reload, nullable setters', async () => {
  await withMockDom(async ({ Element }) => {
    const savedFetch = globalThis.fetch;
    const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const savedBaseURI = Object.getOwnPropertyDescriptor(globalThis.document, 'baseURI');
    const requests = [];
    const resolvers = [];
    globalThis.document.baseURI = 'http://127.0.0.1:8765/timeline/';
    Object.defineProperty(globalThis, 'location', {
      value: {
        origin: 'http://127.0.0.1:8765',
        protocol: 'http:',
        href: 'http://127.0.0.1:8765/timeline/',
      },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = (url, init) => {
      const entry = {
        url: String(url),
        headers: { ...init.headers },
        signal: init.signal,
        aborted: false,
      };
      init.signal?.addEventListener('abort', () => {
        entry.aborted = true;
      });
      requests.push(entry);
      return new Promise((resolve, reject) => {
        resolvers.push({ resolve, reject, entry });
        init.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    try {
      const el = new Element();
      wireObserved(el, Element.observedAttributes);

      // Nullable setters remove attributes cleanly
      el.compareSrc = '/api/timeline/before';
      assert.equal(el.getAttribute('compare-src'), '/api/timeline/before');
      el.compareSrc = null;
      assert.equal(el.hasAttribute('compare-src'), false);
      assert.equal(el.compareSrc, '');
      el.compareSrc = undefined;
      assert.equal(el.hasAttribute('compare-src'), false);
      el.compareFileName = 'b.json';
      assert.equal(el.compareFileName, 'b.json');
      el.compareFileName = null;
      assert.equal(el.compareFileName, '');

      // Concurrent primary src + compareSrc keep aria-busy="true" until BOTH finish
      el.src = '/api/timeline/after';
      el.compareSrc = '/api/timeline/before';
      el.connectedCallback();
      await flush();
      assert.equal(requests.length, 2);
      assert.equal(el.getAttribute('aria-busy'), 'true');

      const okResp = (doc) => ({
        ok: true,
        status: 200,
        type: 'basic',
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify(doc)),
      });
      resolvers[0].resolve(okResp(makeBaseDoc()));
      await tick();
      assert.equal(
        el.getAttribute('aria-busy'),
        'true',
        'still busy while compareSrc is in flight',
      );
      resolvers[1].resolve(okResp(makeBaseDoc()));
      await tick();
      assert.equal(el.hasAttribute('aria-busy'), false);

      // Token update re-fetches compareSrc even when primary is in data mode
      el.data = makeBaseDoc();
      await flush();
      const countBeforeToken = requests.length;
      el.token = 'secret-tok-1';
      await flush();
      assert.equal(requests.length, countBeforeToken + 1);
      assert.equal(requests.at(-1).url, 'http://127.0.0.1:8765/api/timeline/before');
      assert.equal(requests.at(-1).headers['Authorization'], 'Bearer secret-tok-1');

      // disconnectedCallback aborts in-flight compareSrc and reconnect re-fetches
      el.disconnectedCallback();
      assert.equal(requests.at(-1).aborted, true);
      assert.equal(el.hasAttribute('aria-busy'), false);
      el.connectedCallback();
      await flush();
      assert.equal(requests.length, countBeforeToken + 2);
      resolvers.at(-1).resolve(okResp(makeBaseDoc()));
      await tick();

      // reload() re-fetches compareSrc
      const countBeforeReload = requests.length;
      el.reload();
      await flush();
      assert.equal(requests.length, countBeforeReload + 1);
      resolvers.at(-1).resolve(okResp(makeBaseDoc()));
      await tick();

      // headers update re-fetches compareSrc in data mode
      const countBeforeHeaders = requests.length;
      el.headers = { 'X-Test': '1' };
      await flush();
      assert.equal(requests.length, countBeforeHeaders + 1);
      assert.equal(requests.at(-1).headers['X-Test'], '1');
      resolvers.at(-1).resolve(okResp(makeBaseDoc()));
      await tick();
    } finally {
      globalThis.fetch = savedFetch;
      if (savedLocation) Object.defineProperty(globalThis, 'location', savedLocation);
      else delete globalThis.location;
      if (savedBaseURI) Object.defineProperty(globalThis.document, 'baseURI', savedBaseURI);
      else delete globalThis.document.baseURI;
    }
  });
});

// --- page.js compare integration: ?compare=, needsApiToken(compare), auto divergenceAt, opencan compare, [data-label]

test('page.js supports ?compare=, BroadcastChannel token for compare, auto divergenceAt, opencan compare propagation, and [data-label]', async () => {
  const pageCode = fs.readFileSync(path.join(TIMELINE_DIR, 'page.js'), 'utf8');

  function runPage({ search, tokenInStorage = null, channelToken = null, lang = 'en' }) {
    const navigated = [];
    const listeners = new Map();
    const attrs = new Map();
    const makeEl = (id, dataset = {}) => {
      const elListeners = new Map();
      return {
        id,
        hidden: id === 'clear-compare',
        textContent: '',
        value: '',
        dataset,
        classList: { add() {}, remove() {} },
        addEventListener(type, fn) {
          if (!elListeners.has(type)) elListeners.set(type, []);
          elListeners.get(type).push(fn);
        },
        replaceChildren() {},
        click() {
          for (const fn of elListeners.get('click') ?? []) fn({});
        },
        setAttribute(k, v) {
          attrs.set(`${id}:${k}`, v);
        },
      };
    };
    const openCompareEl = makeEl('open-compare', {
      text: 'page.openCompare',
      label: 'page.openCompareLabel',
    });
    const byId = new Map([
      ['load', makeEl('load')],
      ['page-error', makeEl('page-error')],
      ['open', makeEl('open')],
      ['open-compare', openCompareEl],
      ['clear-compare', makeEl('clear-compare')],
      ['file', makeEl('file')],
      ['compare-file', makeEl('compare-file')],
      ['timeline-data', makeEl('timeline-data')],
    ]);
    const timeline = {
      lang: '',
      messages: null,
      token: null,
      src: '',
      compareSrc: '',
      data: null,
      compareData: null,
      fileName: '',
      compareFileName: '',
      divergenceAt: null,
      loadedTimeline: null,
      loadedCompareTimeline: null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      pinCursor() {
        return true;
      },
    };
    let channelRequested = 0;
    class MockBroadcastChannel {
      constructor() {
        this._handlers = [];
      }
      addEventListener(type, fn) {
        if (type === 'message') this._handlers.push(fn);
      }
      postMessage(msg) {
        channelRequested++;
        if (channelToken && msg.type === 'need-token') {
          globalThis.queueMicrotask(() => {
            for (const fn of this._handlers) {
              fn({ data: { type: 'token', nonce: msg.nonce, token: channelToken } });
            }
          });
        }
      }
      close() {}
    }
    const mockWindow = {
      VehicleSilTimeline: {
        MESSAGES,
        LANGUAGES,
        pickLanguage,
        text,
        diffTimelines,
        earliestDivergenceMs,
      },
      BroadcastChannel: MockBroadcastChannel,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      sessionStorage: { getItem: () => tokenInStorage, setItem() {} },
      addEventListener() {},
    };
    const mockDocument = {
      documentElement: { lang: '' },
      title: '',
      body: { textContent: '', classList: { add() {}, remove() {} } },
      getElementById: (id) => byId.get(id) ?? null,
      querySelector: (sel) => (sel === 'vehicle-sil-timeline' ? timeline : null),
      querySelectorAll: (sel) => {
        if (sel === '[data-label]') return [openCompareEl];
        return [];
      },
      createElement: () => ({ textContent: '' }),
      addEventListener() {},
    };
    const mockLocation = {
      href: `http://127.0.0.1:8765/timeline/timeline.html${search}`,
      origin: 'http://127.0.0.1:8765',
      protocol: 'http:',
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
      { languages: [lang], language: lang },
      globalThis.URLSearchParams,
    );
    const fire = (type, detail) => {
      for (const fn of listeners.get(type) ?? []) fn({ detail });
    };
    return {
      timeline,
      byId,
      navigated,
      attrs,
      fire,
      getChannelRequested: () => channelRequested,
    };
  }

  // 1. Static src + /api/ compare triggers BroadcastChannel token request, sets both, translates [data-label]
  const p1 = runPage({
    search: '?src=static.json&compare=%2Fapi%2Ftimeline%2Fbase1&lang=ja',
    channelToken: 'tok-from-channel',
    lang: 'ja',
  });
  await tick();
  assert.equal(p1.getChannelRequested(), 1);
  assert.equal(p1.timeline.token, 'tok-from-channel');
  assert.equal(p1.timeline.src, 'static.json');
  assert.equal(p1.timeline.compareSrc, '/api/timeline/base1');
  assert.equal(p1.attrs.get('open-compare:aria-label'), MESSAGES.ja['page.openCompareLabel']);
  // Keep #open-compare accessible name disjoint from #open so button name locators stay unambiguous.
  for (const l of LANGUAGES) {
    assert.equal(
      String(MESSAGES[l]['page.openCompareLabel']).includes(String(MESSAGES[l]['page.open'])),
      false,
      `page.openCompareLabel (${l}) must not contain page.open`,
    );
  }

  // 2. Auto-computes divergenceAt once both loadedTimeline and loadedCompareTimeline are ready
  const beforeDoc = makeBaseDoc();
  const afterDoc = makeBaseDoc({
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 95],
        [80, 60],
      ]),
      ...beforeDoc.series.slice(1),
    ],
  });
  p1.timeline.loadedTimeline = afterDoc;
  p1.fire('load', { scenario: 'compare check', manual: false });
  assert.equal(p1.timeline.divergenceAt, null);
  p1.timeline.loadedCompareTimeline = beforeDoc;
  p1.fire('compareload', { file: 'base1' });
  assert.equal(p1.timeline.divergenceAt, 40);

  // 3. opencan propagates safe compare path (both /api/timeline/<id> and api/timeline/<id>) and ignores unsafe compare
  const p2 = runPage({
    search: '?src=%2Fapi%2Ftimeline%2Fafter1&compare=%2Fapi%2Ftimeline%2Fbefore1',
    tokenInStorage: 'tok',
  });
  p2.fire('opencan', { atMs: 40, fault: { index: 0 } });
  assert.deepEqual(p2.navigated, [
    '../can?timeline=api/timeline/after1&compare=api/timeline/before1&at=40',
  ]);

  // Clicking #clear-compare removes compareSrc so subsequent opencan does not revive initial ?compare=
  p2.fire('compareload', { file: 'before1' });
  assert.equal(p2.byId.get('clear-compare').hidden, false);
  p2.byId.get('clear-compare').click();
  assert.equal(p2.byId.get('clear-compare').hidden, true);
  assert.equal(p2.timeline.compareSrc, '');
  p2.fire('opencan', { atMs: 55, fault: { index: 0 } });
  assert.deepEqual(p2.navigated, [
    '../can?timeline=api/timeline/after1&compare=api/timeline/before1&at=40',
    '../can?timeline=api/timeline/after1&at=55',
  ]);

  const p3 = runPage({
    search: '?src=%2Fapi%2Ftimeline%2Fafter1&compare=api%2Ftimeline%2Fbefore2',
    tokenInStorage: 'tok',
  });
  p3.fire('opencan', { atMs: 12.5, fault: { index: 0 } });
  assert.deepEqual(p3.navigated, [
    '../can?timeline=api/timeline/after1&compare=api/timeline/before2&at=12.5',
  ]);

  const p4 = runPage({
    search:
      '?src=%2Fapi%2Ftimeline%2Fafter1&compare=https%3A%2F%2Fevil.example%2Fapi%2Ftimeline%2Fb',
    tokenInStorage: 'tok',
  });
  p4.fire('opencan', { atMs: 12.5, fault: { index: 0 } });
  assert.deepEqual(p4.navigated, ['../can?timeline=api/timeline/after1&at=12.5']);
});
