import assert from 'node:assert/strict';
import test from 'node:test';
import {
  failureJumpView,
  initialView,
  layoutStepItems,
  makeScale,
  niceTicks,
  panView,
  sameStartGroups,
  stepFocusView,
  stepViewFor,
} from '../src/layout.ts';
import { modelMetadata } from '../src/model.ts';
import {
  findNodes,
  fixture,
  makeDynamicTimeline,
  makeSeries,
  model,
  reference,
  withMockDom,
} from './support.mjs';

test('logic analyzer: event lane sits below variable lanes and is omitted cleanly when steps is empty', async () => {
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    el.data = reference('fails_beside');
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const chart = el._shadow.getElementById('chart');
    const laneClasses = chart.children
      .filter((c) => typeof c.className === 'string' && c.className.split(' ').includes('lane'))
      .map((c) => c.className);
    assert.ok(laneClasses[0].includes('axis'), 'axis lane is first');
    assert.ok(laneClasses.at(-1).includes('steps'), 'steps lane is at the bottom below waveforms');

    // Eventless timeline omits the event lane completely and uses clean summary text.
    const eventless = JSON.parse(JSON.stringify(reference('motions')));
    eventless.steps = [];
    eventless.lines = [];
    const el2 = new Element();
    el2.data = eventless;
    el2.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    const chart2 = el2._shadow.getElementById('chart');
    const stepLanes2 = chart2.children.filter(
      (c) => typeof c.className === 'string' && c.className.split(' ').includes('steps'),
    );
    assert.equal(stepLanes2.length, 0, 'eventless recording omits empty steps lane');
    assert.equal(el2._shadow.getElementById('step-details').hidden, true);
    const summaryText = el2._shadow.getElementById('summary').textContent;
    assert.match(summaryText, /Passed \(no scenario steps\)/);
    assert.doesNotMatch(summaryText, /0 steps/);
  });
});

test('logic analyzer: pixel-width row packing prevents label overlap and labels narrow bars concisely', () => {
  const scale = makeScale(0, 940, 1000);
  const steps = [
    {
      index: 3,
      kind: 'ramp',
      name: 'prefill brake pressure',
      status: 'passed',
      start_ms: 100,
      at_ms: 120,
      end_ms: 120,
    },
    {
      index: 4,
      kind: 'set',
      name: 'engage AEB and regen cut',
      status: 'passed',
      start_ms: 200,
      at_ms: 200,
      end_ms: 200,
    },
    {
      index: 5,
      kind: 'ramp',
      name: 'short ramp',
      status: 'passed',
      start_ms: 200,
      at_ms: 220,
      end_ms: 220,
    },
    {
      index: 6,
      kind: 'ramp',
      name: 'ramp deceleration to -7.5 m/s^2',
      status: 'passed',
      start_ms: 220,
      at_ms: 520,
      end_ms: 520,
    },
  ];
  const { items, rows } = layoutStepItems(steps, scale, 940);
  // Every pair of items on the same row must have non-overlapping pixel boxes.
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (rows[i] !== rows[j]) continue;
      assert.ok(
        items[i].x1 <= items[j].x0 || items[j].x1 <= items[i].x0,
        `items #${items[i].st.index} and #${items[j].st.index} overlap on row ${rows[i]}`,
      );
    }
  }
  // Point event #4 and adjacent bar #6 cannot share the same row because #4's label extends past 220 ms.
  const idx4 = items.findIndex((it) => it.st.index === 4);
  const idx6 = items.findIndex((it) => it.st.index === 6);
  assert.notEqual(rows[idx4], rows[idx6], '#4 label and #6 bar are placed on separate rows');
  // Narrow bars (#3, #5 ~21px wide) get concise #N labels instead of being blank.
  const it3 = items.find((it) => it.st.index === 3);
  const it5 = items.find((it) => it.st.index === 5);
  assert.equal(it3.displayLabel, '#3');
  assert.equal(it5.displayLabel, '#5');
});

test('logic analyzer: simultaneous events render cluster badge and list all siblings with unordered wording', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = JSON.parse(JSON.stringify(reference('fails_beside')));
    tl.steps = [
      {
        index: 1,
        line: 5,
        kind: 'set',
        name: 'override pulse',
        text: 'set Body.level = 30',
        status: 'passed',
        start_ms: 50,
        at_ms: 50,
        end_ms: 50,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        ...tl.steps[1],
        index: 2,
        start_ms: 50,
        name: 'braking check',
      },
    ];
    const groups = sameStartGroups(tl.steps);
    assert.equal(groups.size, 1);
    assert.deepEqual(
      groups.get(50).map((s) => s.index),
      [1, 2],
    );

    const Element = MockElement;
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    const clusters = el._shadow.querySelectorAll('.sim-cluster');
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].getAttribute('tabindex'), '0');
    assert.equal(clusters[0].getAttribute('role'), 'button');
    assert.match(clusters[0].textContent, /×2/);

    const banner = el._shadow.querySelectorAll('[data-testid=simultaneous-banner]');
    assert.equal(banner.length, 1);
    assert.match(banner[0].textContent, /display order does not imply causal order/i);
    const items = el._shadow.querySelectorAll('[data-sim-step]');
    assert.equal(items.length, 2);

    // Japanese wording explicitly states non-causal order.
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await new Promise((r) => Promise.resolve().then(r));
    const bannerJa = el._shadow.querySelectorAll('[data-testid=simultaneous-banner]');
    assert.equal(bannerJa.length, 1);
    assert.match(bannerJa[0].textContent, /表示順は因果関係を示しません/);
  });
});

test('logic analyzer: pre-failure framing, zoom-preserving jump/focus, pan clamping, and end-edge state marker', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = makeDynamicTimeline({
      variables: [
        {
          name: 'Brake.pressure',
          participant: 'Brake',
          type: 'real',
          causality: 'output',
          unit: 'bar',
          min: 0,
          max: 200,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'Brake.fault_latch',
          participant: 'Brake',
          type: 'bool',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'ADAS.aeb_state',
          participant: 'ADAS',
          type: 'enum',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [
            { name: 'braking', value: 1 },
            { name: 'degraded', value: 2 },
          ],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
      ],
      steps: [
        {
          index: 1,
          line: 4,
          kind: 'set',
          text: 'set initial',
          status: 'passed',
          start_ms: 0,
          at_ms: 0,
          end_ms: 0,
          code: null,
          message: null,
          lines: [],
          watch: null,
          failed: null,
        },
        {
          index: 2,
          line: 8,
          kind: 'ramp',
          name: 'long braking ramp',
          text: 'ramp Brake.pressure to 120 over 400 ms',
          status: 'failed',
          start_ms: 540,
          at_ms: 640,
          end_ms: 940,
          code: 'scenario-failed',
          message: 'pressure dropped',
          lines: [],
          watch: {
            mode: 'during',
            from_ms: 540,
            to_ms: 940,
            conditions: [
              { variable: 'Brake.pressure', compare: [{ op: 'ge', value: 100, tolerance: null }] },
            ],
          },
          failed: {
            at_ms: 640,
            code: 'scenario-failed',
            conditions: [{ condition: 0, value: 88, sample_ms: 640 }],
            writes: [],
            write: null,
          },
        },
      ],
      series: [
        makeSeries(
          'Brake.pressure',
          'sampled',
          [
            [0, 120],
            [600, 110],
            [640, 88],
          ],
          { last_ms: 640 },
        ),
        makeSeries(
          'Brake.fault_latch',
          'sampled',
          [
            [0, false],
            [640, true],
          ],
          { last_ms: 640 },
        ),
        makeSeries(
          'ADAS.aeb_state',
          'sampled',
          [
            [0, 1],
            [620, 2],
          ],
          { last_ms: 640 },
        ),
      ],
    });
    tl.scenario.status = 'failed';
    tl.recorded_to_ms = 640;
    tl.scenario.over_at_ms = 650;

    const m = model(tl);
    // Pre-failure framing respects recorded_to_ms = 640 instead of wasting 60% on 640..940 unrecorded tail.
    const [i0, i1] = initialView(m);
    assert.ok((640 - i0) / (i1 - i0) >= 0.75, `expected >=75% pre-failure, got [${i0}, ${i1}]`);
    const [s0, s1] = stepViewFor(m, m.steps[1]);
    assert.ok(
      (640 - s0) / (s1 - s0) >= 0.75,
      `failed stepView respects recordedTo: [${s0}, ${s1}]`,
    );

    // Zoom-preserving jump keeps exact 150 ms zoom span and positions 640 ms at 80%.
    const [j0, j1] = failureJumpView(m, [150, 300], true);
    assert.ok(Math.abs(j1 - j0 - 150) < 1e-6);
    assert.ok(Math.abs(j0 - 520) < 1e-6 && Math.abs(j1 - 670) < 1e-6);

    // panView clamps cleanly without changing span.
    assert.deepEqual(panView([0, 1000], [100, 250], -200), [0, 150]);
    assert.deepEqual(panView([0, 1000], [800, 950], 200), [850, 1000]);

    // modelMetadata computes relatedToFailure and changedNearFailure accurately.
    const meta = modelMetadata(m, 'brake.timeline.json');
    assert.equal(meta.recordedTo, 640);
    assert.equal(meta.stepCount, 2);
    assert.equal(meta.failure.step, 2);
    assert.equal(meta.failure.at, 640);
    const byVar = new Map(meta.variables.map((v) => [v.name, v]));
    assert.equal(byVar.get('Brake.pressure').relatedToFailure, true);
    assert.equal(byVar.get('ADAS.aeb_state').relatedToFailure, false);
    assert.equal(byVar.get('ADAS.aeb_state').changedNearFailure, true);

    // Element API: jumpToFailure preserves zoom, pins cursor, selects failed step, and survives variables filter.
    const Element = MockElement;
    const el = new Element();
    let loaded = null;
    el.addEventListener('load', (e) => {
      loaded = e.detail;
    });
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(loaded.failure.at, 640);

    // End-edge bool transition at recorded_to_ms (640 ms) draws crisp → true badge.
    const edgeLabels = el._shadow.querySelectorAll('.state-edge-label');
    assert.ok(
      edgeLabels.some((n) => n.textContent.includes('→ true')),
      'end-edge transition marker renders → true',
    );

    el.from = 150;
    el.to = 300;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el.jumpToFailure({ preserveZoom: true }), true);
    assert.ok(Math.abs(el.to - el.from - 150) < 1e-6);
    assert.equal(el.cursor, 640);
    assert.equal(el.step, 2);

    // Filtering signals (including empty array) never resets zoom, cursor, or step.
    el.variables = ['Brake.pressure'];
    await new Promise((r) => Promise.resolve().then(r));
    assert.ok(Math.abs(el.to - el.from - 150) < 1e-6);
    assert.equal(el.cursor, 640);
    assert.equal(el.step, 2);

    el.variables = [];
    await new Promise((r) => Promise.resolve().then(r));
    const varNames = el._shadow.querySelectorAll('.var-name');
    assert.equal(varNames.length, 0, 'explicit empty variables array hides all variable lanes');
    assert.equal(el.cursor, 640);
    assert.equal(el.step, 2);
  });
});

test('logic analyzer: niceTicks terminates at extreme zoom and >= 2^53 timestamps', () => {
  // Extreme zoom where step falls below float64 ULP around t0 must never infinite-loop.
  const huge = 2 ** 53;
  const ticksHuge = niceTicks(huge, huge + 1, 5);
  assert.ok(ticksHuge.length >= 1 && ticksHuge.length <= 200);
  const tinySpan = niceTicks(100, 100 + 1e-15, 5);
  assert.ok(tinySpan.length >= 1 && tinySpan.length <= 200);
});

test('logic analyzer: short-run leadMs, non-sticky navigation, quiet restoration, participants hiding, and single edge label', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const shortTl = makeDynamicTimeline({
      variables: [
        {
          name: 'Brake.pressure',
          participant: 'Brake',
          type: 'real',
          causality: 'output',
          unit: 'bar',
          min: 0,
          max: 180,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'Brake.fault_latch',
          participant: 'Brake',
          type: 'bool',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'ADAS.override',
          participant: 'ADAS',
          type: 'bool',
          causality: 'input',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: true,
          watched: true,
        },
      ],
      steps: [
        {
          index: 1,
          line: 5,
          kind: 'set',
          text: 'set ADAS.override = true',
          status: 'passed',
          start_ms: 200,
          at_ms: 200,
          end_ms: 200,
          code: null,
          message: null,
          lines: [],
          watch: null,
          failed: null,
        },
        {
          index: 2,
          line: 8,
          kind: 'expect',
          text: 'expect Brake.fault_latch eq false',
          status: 'failed',
          start_ms: 200,
          at_ms: 250,
          end_ms: 300,
          code: 'scenario-failed',
          message: 'fault latched',
          lines: [],
          watch: {
            mode: 'during',
            from_ms: 200,
            to_ms: 300,
            conditions: [
              {
                variable: 'Brake.fault_latch',
                compare: [{ op: 'eq', value: false, tolerance: null }],
              },
            ],
          },
          failed: {
            at_ms: 250,
            code: 'scenario-failed',
            conditions: [{ condition: 0, value: true, sample_ms: 250 }],
            writes: [],
            write: null,
          },
        },
      ],
      series: [
        makeSeries('Brake.pressure', 'sampled', [[0, 100]], { last_ms: 250 }),
        makeSeries(
          'Brake.fault_latch',
          'sampled',
          [
            [0, false],
            [250, true],
          ],
          { last_ms: 250 },
        ),
        makeSeries(
          'ADAS.override',
          'written',
          [
            [0, false],
            [200, true],
          ],
          { encoding: 'all', last_ms: 250 },
        ),
      ],
    });
    shortTl.scenario.status = 'failed';
    shortTl.recorded_to_ms = 250;
    shortTl.scenario.over_at_ms = 260;

    const m = model(shortTl);
    // Short run: -300 ms covers the full domain and is NEVER narrower than -150 ms.
    const [f150, t150] = failureJumpView(m, m.domain, { leadMs: 150 });
    const [f300, t300] = failureJumpView(m, m.domain, { leadMs: 300 });
    assert.ok(
      t300 - f300 >= t150 - f150,
      `-300 ms (${f300}..${t300}) must not be narrower than -150 ms (${f150}..${t150})`,
    );
    assert.equal(f300, m.domain[0]);
    assert.equal(t300, m.domain[1]);

    // Simultaneous-start written signal (ADAS.override written at 200 ms == failed step start_ms) is relatedToFailure.
    const meta = modelMetadata(m, 'short.timeline.json');
    const adasVar = meta.variables.find((v) => v.name === 'ADAS.override');
    assert.equal(adasVar.relatedToFailure, true);

    // stepFocusView preserves whole-run view when step is already visible inside it.
    assert.deepEqual(stepFocusView(m, m.steps[0], m.domain, true), m.domain);

    // Calling jumpToFailure inside a `data` load listener still emits cursorchange/stepselect (c.quiet cleared/restored).
    const Element = MockElement;
    const el = new Element();
    const emitted = [];
    el.addEventListener('cursorchange', (e) => emitted.push(['cursorchange', e.detail]));
    el.addEventListener('stepselect', (e) => emitted.push(['stepselect', e.detail]));
    el.addEventListener('viewchange', (e) => emitted.push(['viewchange', e.detail]));
    el.addEventListener('load', () => {
      el.jumpToFailure({ leadMs: 150 });
    });
    el.data = shortTl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    assert.ok(emitted.some(([type]) => type === 'cursorchange'));
    assert.ok(emitted.some(([type]) => type === 'stepselect'));
    assert.equal(el.cursor, 250);
    assert.equal(el.step, 2);

    // Failed end-edge bool transition has ONLY ONE → true label (no duplicate colliding black & red labels).
    const edgeLabels = el._shadow
      .querySelectorAll('.state-edge-label')
      .filter((n) => n.textContent.includes('→ true'));
    assert.equal(
      edgeLabels.length,
      1,
      'exactly one non-colliding → true label on failing bool lane',
    );

    // Non-sticky resetView / pan / zoomOut / unpinCursor work without leaking sticky options across reload.
    el.resetView();
    assert.equal(el.from, m.domain[0]);
    assert.equal(el.to, m.domain[1]);
    el.jumpToFailure({ leadMs: 150 });
    const beforePan = el.from;
    el.pan(-0.25);
    assert.ok(el.from < beforePan);
    el.zoomOut();
    el.unpinCursor();

    // Built-in #participants hides automatically when `variables` is host-managed.
    assert.equal(el._shadow.getElementById('participants').hidden, false);
    el.variables = ['Brake.fault_latch'];
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el._shadow.getElementById('participants').hidden, true);
    el.variables = null;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el._shadow.getElementById('participants').hidden, false);
  });
});

test('stepFocusView preserves whole-run view when selecting steps at domain edges d0 and d1', () => {
  const tl = makeDynamicTimeline({
    variables: [
      {
        name: 'Brake.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        min: 0,
        max: 180,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        line: 1,
        kind: 'set',
        name: 'init',
        text: 'x = 0',
        start_ms: 0,
        at_ms: 0,
        end_ms: 0,
        status: 'passed',
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 2,
        line: 2,
        kind: 'wait',
        name: 'mid',
        text: 'wait 940 ms',
        start_ms: 0,
        at_ms: 940,
        end_ms: 940,
        status: 'passed',
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 3,
        line: 3,
        kind: 'check',
        name: 'end',
        text: 'x == 1',
        start_ms: 940,
        at_ms: 940,
        end_ms: 940,
        status: 'passed',
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
    ],
    series: [
      makeSeries(
        'Brake.pressure',
        'sampled',
        [
          [0, 0],
          [940, 1],
        ],
        { last_ms: 940 },
      ),
    ],
  });
  tl.recorded_to_ms = 940;
  tl.scenario.over_at_ms = 940;
  const m = model(tl);
  assert.equal(m.domain[0], 0);
  assert.ok(m.domain[1] > 940);

  // Step at start_ms = d0 (0 ms) keeps the whole-run view instead of collapsing to stepViewFor().
  assert.deepEqual(stepFocusView(m, m.steps[0], m.domain, true), m.domain);
  // Step at start_ms = d1 also keeps the whole-run view.
  const endEdgeStep = { ...m.steps[2], start_ms: m.domain[1], end_ms: m.domain[1] };
  assert.deepEqual(stepFocusView(m, endEdgeStep, m.domain, true), m.domain);
  // Step at start_ms = 0 when zoomed to [0, 200] (flush with d0) also keeps [0, 200].
  assert.deepEqual(stepFocusView(m, m.steps[0], [0, 200], true), [0, 200]);
  // Step at 199 when zoomed to [0, 200] (NOT flush with d1) still pans to keep margin from the cropped right edge.
  const nearCroppedRight = { ...m.steps[2], start_ms: 199, end_ms: 199 };
  const panned = stepFocusView(m, nearCroppedRight, [0, 200], true);
  assert.ok(panned[1] > 200 && panned[1] - panned[0] === 200);
});

test('modelMetadata keeps watched strictly from info.watched and exposes recorded for extra recorded signals', () => {
  const tl = makeDynamicTimeline({
    variables: [
      {
        name: 'Engine.engine.throttle',
        participant: 'Engine',
        type: 'real',
        causality: 'input',
        unit: '%',
        min: 0,
        max: 100,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: false,
      },
      {
        name: 'Engine.engine.speed',
        participant: 'Engine',
        type: 'integer',
        causality: 'output',
        unit: 'rpm',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
      {
        name: 'Dashboard.dashboard.engine_speed',
        participant: 'Dashboard',
        type: 'integer',
        causality: 'output',
        unit: 'rpm',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: false,
        recorded: true,
      },
    ],
    steps: [
      {
        index: 1,
        line: 5,
        kind: 'set',
        text: 'set Engine.engine.throttle = 50',
        status: 'passed',
        start_ms: 0,
        at_ms: 0,
        end_ms: 0,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
    ],
    series: [
      makeSeries('Engine.engine.throttle', 'written', [[0, 50]], { encoding: 'all' }),
      makeSeries(
        'Engine.engine.speed',
        'sampled',
        [
          [0, 0],
          [100, 1200],
        ],
        { last_ms: 100 },
      ),
      makeSeries(
        'Dashboard.dashboard.engine_speed',
        'sampled',
        [
          [0, 0],
          [100, 1180],
        ],
        { last_ms: 100 },
      ),
    ],
  });
  tl.recorded_to_ms = 100;
  tl.scenario.over_at_ms = 100;
  const m = model(tl);
  const meta = modelMetadata(m, 'extra.timeline.json');
  const byName = new Map(meta.variables.map((v) => [v.name, v]));

  assert.equal(byName.get('Engine.engine.throttle').written, true);
  assert.equal(byName.get('Engine.engine.throttle').watched, false);
  assert.equal(byName.get('Engine.engine.throttle').recorded, false);

  assert.equal(byName.get('Engine.engine.speed').written, false);
  assert.equal(byName.get('Engine.engine.speed').watched, true);
  assert.equal(byName.get('Engine.engine.speed').recorded, false);

  // Extra recorded signal has sampled points but watched MUST remain false and recorded true.
  const extra = byName.get('Dashboard.dashboard.engine_speed');
  assert.equal(extra.written, false);
  assert.equal(extra.watched, false);
  assert.equal(extra.recorded, true);
  assert.equal(m.byName.get('Dashboard.dashboard.engine_speed').sampled.v[1], 1180);
});

test('post-failure tail: failureJumpView honors trailMs, variableChangedNear scans post-failure window, header shows tail span, and plain failed timelines stay unchanged', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/tail.yaml',
        name: 'post-failure tail',
        status: 'failed',
        over_at_ms: 210,
        end_ms: null,
      },
      recorded_to_ms: 500,
      variables: [
        {
          name: 'Engine.engine.speed',
          participant: 'Engine',
          type: 'integer',
          causality: 'output',
          unit: 'rpm',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'Dashboard.dashboard.engine_speed',
          participant: 'Dashboard',
          type: 'integer',
          causality: 'output',
          unit: 'rpm',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
          recorded: true,
        },
        {
          name: 'Static.flag',
          participant: 'Static',
          type: 'bool',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
          recorded: true,
        },
      ],
      steps: [
        {
          index: 1,
          line: 5,
          kind: 'wait_until',
          text: 'wait_until Engine.engine.speed ge 1700',
          status: 'failed',
          start_ms: 0,
          at_ms: 200,
          end_ms: null,
          code: 'scenario-timeout',
          message: 'timed out at 200 ms',
          lines: [],
          watch: {
            mode: 'once',
            from_ms: 0,
            to_ms: 200,
            conditions: [
              {
                variable: 'Engine.engine.speed',
                compare: [{ op: 'ge', value: 1700, tolerance: null }],
              },
            ],
          },
          failed: {
            at_ms: 200,
            code: 'scenario-timeout',
            conditions: [{ condition: 0, value: 1200, sample_ms: 200 }],
            writes: [],
            write: null,
          },
        },
      ],
      series: [
        makeSeries(
          'Engine.engine.speed',
          'sampled',
          [
            [0, 800],
            [200, 1200],
            [350, 1600],
            [500, 1850],
          ],
          { last_ms: 500 },
        ),
        // Changes ONLY after failure (at 280 ms, within +150 ms of failure at 200 ms)
        makeSeries(
          'Dashboard.dashboard.engine_speed',
          'sampled',
          [
            [0, 800],
            [280, 1450],
            [500, 1820],
          ],
          { last_ms: 500 },
        ),
        // Never changes after t=0 -> must remain changedNearFailure: false
        makeSeries('Static.flag', 'sampled', [[0, false]], { last_ms: 500 }),
      ],
    });

    const m = model(tl);
    assert.equal(m.recordedTo, 500);
    assert.equal(m.failure.at, 200);

    // 1. failureJumpView with explicit leadMs + trailMs frames [200 - 150, 200 + 300] = [50, 500].
    assert.deepEqual(failureJumpView(m, m.domain, { leadMs: 150, trailMs: 300 }), [50, 500]);
    // Explicit trailMs = 0 clamps right edge to failure timestamp.
    assert.deepEqual(failureJumpView(m, m.domain, { leadMs: 150, trailMs: 0 }), [50, 200]);
    // Without trailMs, existing leadMs * 0.25 behavior is preserved.
    assert.deepEqual(failureJumpView(m, m.domain, { leadMs: 150 }), [50, 237.5]);

    // 2. variableChangedNear / modelMetadata catches signals changing right after failure in (200, 350].
    const meta = modelMetadata(m, 'tail.timeline.json');
    const byName = new Map(meta.variables.map((v) => [v.name, v]));
    assert.equal(byName.get('Engine.engine.speed').changedNearFailure, true);
    assert.equal(byName.get('Dashboard.dashboard.engine_speed').changedNearFailure, true);
    assert.equal(byName.get('Static.flag').changedNearFailure, false);

    // 3. Header fact displays post-failure recorded span in EN and JA.
    const Element = MockElement;
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    const factsEn = el._shadow.getElementById('facts').textContent;
    assert.ok(factsEn.includes('recorded to 500 ms (+300 ms after failure)'), factsEn);

    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await new Promise((r) => Promise.resolve().then(r));
    const factsJa = el._shadow.getElementById('facts').textContent;
    assert.ok(factsJa.includes('記録の終わり 500 ms（失敗後 +300 ms）'), factsJa);

    // 4. Plain failed timeline (recorded_to_ms === failed.at_ms, no `recorded` key) shows plain recordedTo without post-failure suffix.
    const legacy = JSON.parse(JSON.stringify(tl));
    legacy.recorded_to_ms = 200;
    legacy.variables = [legacy.variables[0]];
    legacy.series = [
      makeSeries(
        'Engine.engine.speed',
        'sampled',
        [
          [0, 800],
          [200, 1200],
        ],
        { last_ms: 200 },
      ),
    ];
    const elLegacy = new Element();
    elLegacy.data = legacy;
    elLegacy.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    const legacyFacts = elLegacy._shadow.getElementById('facts').textContent;
    assert.ok(legacyFacts.includes('recorded to 200 ms'), legacyFacts);
    assert.ok(!legacyFacts.includes('after failure'), legacyFacts);
  });
});

test('manual run timeline (scenario: null): neutral header & summary, no pass/fail badge or warning, omits empty scenario tables', async () => {
  await withMockDom(async ({ Element: MockElement }) => {
    const tl = fixture('manual_run');
    const m = model(tl);
    assert.equal(m.isManual, true);
    assert.equal(m.status, null);
    assert.equal(m.recordedTo, 500);
    assert.equal(m.steps.length, 0);
    assert.equal(m.lines.length, 0);
    assert.equal(m.failure, null);

    const meta = modelMetadata(m, 'simulation.timeline.json');
    assert.equal(meta.manual, true);
    assert.equal(meta.scenario, null);
    assert.equal(meta.status, 'manual');
    assert.equal(meta.recordedTo, 500);
    assert.equal(meta.stepCount, 0);
    assert.equal(meta.failure, null);
    assert.deepEqual(
      meta.variables.map((v) => [v.name, v.written, v.watched, v.recorded]),
      [
        ['Engine.engine.speed', false, false, true],
        ['Dashboard.dashboard.engine_speed', false, false, true],
      ],
    );

    // Legacy scenario timeline reports manual: false
    const scenarioMeta = modelMetadata(model(reference('waits')), 'waits.timeline.json');
    assert.equal(scenarioMeta.manual, false);

    const Element = MockElement;
    const el = new Element();
    el.data = tl;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    assert.equal(el._shadow.getElementById('title').textContent, 'Manual run (simulation.yaml)');
    const facts = el._shadow.getElementById('facts');
    assert.equal(
      findNodes(facts, (n) => (n.attrs?.class ?? '').includes('badge')).length,
      0,
      'manual run must not render a pass/fail badge',
    );
    assert.ok(facts.textContent.includes('recorded to 500 ms'), facts.textContent);

    const summary = el._shadow.getElementById('summary');
    assert.equal(el._shadow.querySelectorAll('[data-testid=not-decided]').length, 0);
    assert.equal(findNodes(summary, (n) => (n.attrs?.class ?? '').includes('warn')).length, 0);
    const manualBanner = el._shadow.querySelectorAll('[data-testid=manual-summary]')[0];
    assert.ok(manualBanner, 'neutral manual summary banner should render');
    assert.ok(
      manualBanner.textContent.includes('Recorded 2 signals up to 500 ms'),
      manualBanner.textContent,
    );

    // Empty Steps and Input lines tables are omitted, and empty Findings is omitted too
    assert.equal(el._shadow.querySelectorAll('[data-testid=steps-table]').length, 0);
    assert.equal(el._shadow.querySelectorAll('[data-testid=lines-table]').length, 0);
    assert.equal(el._shadow.querySelectorAll('[data-testid=findings-table]').length, 0);
    const enChartText = el._shadow.getElementById('chart').textContent;
    assert.ok(enChartText.includes('Recorded variables'), enChartText);
    assert.ok(!enChartText.toLowerCase().includes('scenario'), enChartText);

    // Japanese locale renders neutral JA header, summary, and chart group label
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el._shadow.getElementById('title').textContent, '手動実行（simulation.yaml）');
    assert.ok(
      el._shadow
        .getElementById('summary')
        .textContent.includes('2 個の信号を 500 ms まで記録しました'),
    );
    const jaChartText = el._shadow.getElementById('chart').textContent;
    assert.ok(jaChartText.includes('記録した変数'), jaChartText);
    assert.ok(!jaChartText.includes('シナリオ'), jaChartText);

    // Manual run with findings + dropped + late values keeps findings table and notices
    const withNotices = JSON.parse(JSON.stringify(tl));
    withNotices.findings = [
      {
        severity: 'warning',
        code: 'control-link-late-values',
        file: null,
        line: null,
        message: 'late values',
      },
    ];
    withNotices.limits.dropped = [
      {
        variable: 'Engine.engine.speed',
        source: 'sampled',
        dropped: 3,
        dropped_from_ms: 0,
        dropped_before_ms: 30,
      },
    ];
    const elNotices = new Element();
    elNotices.data = withNotices;
    elNotices.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    assert.ok(
      elNotices._shadow.getElementById('summary').textContent.includes('Points are missing.'),
    );
    assert.ok(
      elNotices._shadow.getElementById('summary').textContent.includes('ECU values arrived late'),
    );
    assert.equal(elNotices._shadow.querySelectorAll('[data-testid=findings-table]').length, 1);
    assert.equal(elNotices._shadow.querySelectorAll('[data-testid=steps-table]').length, 0);

    // Manual run with recorded_to_ms: null (zero samples recorded)
    const emptyManual = JSON.parse(JSON.stringify(tl));
    emptyManual.recorded_to_ms = null;
    emptyManual.series = [];
    const elEmpty = new Element();
    elEmpty.data = emptyManual;
    elEmpty.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));
    assert.ok(
      elEmpty._shadow
        .getElementById('summary')
        .textContent.includes('Manual run: no samples recorded'),
    );
    assert.ok(elEmpty._shadow.getElementById('facts').textContent.includes('nothing recorded'));
  });
});

test('multiple <vehicle-sil-timeline> instances keep language, messages, cursor, and view isolated without shared enter() state', async () => {
  await withMockDom(async ({ Element }) => {
    const enEl = new Element();
    const jaEl = new Element();

    enEl.setAttribute('lang', 'en');
    enEl.attributeChangedCallback('lang', null, 'en');
    enEl.messages = { en: { 'page.whole': 'EN-Custom-Whole' } };

    jaEl.setAttribute('lang', 'ja');
    jaEl.attributeChangedCallback('lang', null, 'ja');
    jaEl.messages = { ja: { 'page.whole': 'JA-Custom-Whole' } };

    const tlA = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'Scenario A',
        status: 'passed',
        over_at_ms: 100,
        end_ms: null,
      },
      recorded_to_ms: 100,
      series: [
        makeSeries('Engine.speed', 'sampled', [
          [0, 100],
          [50, 200],
        ]),
      ],
    });
    const tlB = makeDynamicTimeline({
      scenario: {
        file: 'scenarios/b.yaml',
        name: 'Scenario B',
        status: 'passed',
        over_at_ms: 200,
        end_ms: null,
      },
      recorded_to_ms: 200,
      series: [
        makeSeries('Engine.speed', 'sampled', [
          [0, 500],
          [100, 900],
        ]),
      ],
    });

    enEl.data = tlA;
    jaEl.data = tlB;
    await Promise.resolve();

    assert.equal(enEl._shadow.getElementById('title').textContent, 'Scenario A');
    assert.equal(jaEl._shadow.getElementById('title').textContent, 'Scenario B');
    assert.equal(enEl._shadow.getElementById('show-all').textContent, 'EN-Custom-Whole');
    assert.equal(jaEl._shadow.getElementById('show-all').textContent, 'JA-Custom-Whole');

    // Mutate cursor and view on jaEl, then verify enEl retains its own language, messages, cursor, and view
    jaEl.pinCursor(100);
    enEl.pinCursor(50);
    assert.equal(enEl.cursor, 50);
    assert.equal(jaEl.cursor, 100);
    assert.match(enEl._shadow.getElementById('cursor-time').textContent, /^Pinned 50 ms/);
    assert.match(jaEl._shadow.getElementById('cursor-time').textContent, /^固定 100 ms/);

    // Invalid input on one element produces an error in its own language without clobbering the other element
    enEl.data = '{broken';
    await Promise.resolve();
    assert.match(enEl._shadow.getElementById('error').textContent, /is not JSON/);
    assert.equal(jaEl._shadow.getElementById('error').hidden, true);
    assert.equal(jaEl._shadow.getElementById('title').textContent, 'Scenario B');
    assert.equal(jaEl.cursor, 100);
  });
});

test('download JSON button and download() method save displayed timeline JSON with localized labels', async () => {
  await withMockDom(async ({ Element }) => {
    const downloads = [];
    const revoked = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origCreateEl = globalThis.document.createElement;
    let blobSeq = 0;
    const blobs = new Map();
    URL.createObjectURL = (blob) => {
      const url = `blob:test/${++blobSeq}`;
      blobs.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
    };
    globalThis.document.createElement = (tag) => {
      const node = origCreateEl(tag);
      if (tag === 'a') {
        const origClick = node.click.bind(node);
        node.click = () => {
          downloads.push({
            href: node.href,
            download: node.download,
            hidden: node.hidden,
            rel: node.rel,
            blob: blobs.get(node.href),
          });
          origClick();
        };
      }
      return node;
    };
    try {
      const el = new Element();
      el.isConnected = true;
      el.connectedCallback();
      await Promise.resolve();

      // Before a timeline is loaded, download() returns false
      assert.equal(el.download(), false);
      assert.equal(downloads.length, 0);

      // Localized button labels in EN and JA
      const btn = el._shadow.getElementById('download-json');
      assert.equal(btn.textContent, 'Download JSON');
      el.setAttribute('lang', 'ja');
      el.attributeChangedCallback('lang', null, 'ja');
      await Promise.resolve();
      assert.equal(btn.textContent, 'JSON をダウンロード');

      // Load raw JSON string with an explicit fileName
      const tl = makeDynamicTimeline({
        scenario: {
          file: 'scenarios/braking.yaml',
          name: 'Braking',
          status: 'passed',
          over_at_ms: 100,
          end_ms: null,
        },
      });
      const raw = JSON.stringify(tl);
      el.fileName = 'braking.timeline.json';
      el.data = raw;
      await Promise.resolve();

      btn.click();
      assert.equal(downloads.length, 1);
      assert.equal(downloads[0].download, 'braking.timeline.json');
      assert.equal(downloads[0].hidden, true);
      assert.equal(downloads[0].rel, 'noopener');
      assert.equal(downloads[0].blob.type, 'application/json');
      assert.equal(await downloads[0].blob.text(), raw);

      // Without fileName, derives <scenario-stem>.timeline.json and serializes object input
      el.fileName = '';
      el.data = tl;
      await Promise.resolve();
      assert.equal(el.download(), true);
      assert.equal(downloads.length, 2);
      assert.equal(downloads[1].download, 'braking.timeline.json');
      assert.deepEqual(JSON.parse(await downloads[1].blob.text()), tl);

      // Non-.json fileName appends .timeline.json; sanitized unsafe characters
      el.fileName = 'run:42';
      el.attributeChangedCallback('file-name', null, 'run:42');
      await Promise.resolve();
      assert.equal(el.download(), true);
      assert.equal(downloads[2].download, 'run_42.timeline.json');

      // Invalid data clears model so download() returns false
      el.data = '{invalid';
      await Promise.resolve();
      assert.equal(el.download(), false);
      assert.equal(downloads.length, 3);

      // Object URLs are scheduled for revocation
      await new Promise((r) => globalThis.setTimeout(r, 10));
      assert.equal(revoked.length, 3);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.document.createElement = origCreateEl;
    }
  });
});

test('scenario-level failure (post-steps, 0 ms, and legacy unknown): authoritative failed_at_ms without recorded_to_ms fallback', async () => {
  const baseDoc = (scenario, steps, recordedTo) => ({
    vehicle_sil_timeline: 2,
    vehicle_sil: '0.9.0',
    file: 'sim.yaml',
    variant: null,
    params: [],
    time_step_ms: 10,
    scenario,
    recorded_to_ms: recordedTo,
    variables: [
      {
        name: 'Body.level',
        participant: 'Body',
        type: 'integer',
        causality: 'input',
        unit: '',
        min: 0,
        max: 100,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: true,
      },
    ],
    steps,
    series: [
      {
        variable: 'Body.level',
        source: 'written',
        encoding: 'all',
        columns: ['at_ms', 'value', 'base'],
        samples: null,
        first_ms: null,
        last_ms: null,
        not_applied_from: 1,
        points: [
          [0, 92, 97],
          [120, 102, 97],
        ],
      },
    ],
    lines: [],
    findings: [
      {
        severity: 'error',
        code: 'scenario-write',
        file: 's.yaml',
        line: 4,
        participant: null,
        network: null,
        message: 'dither wrote 102 at 120 ms',
        detail: null,
      },
    ],
    limits: { points_per_series: 100000, points_total: 1000000, dropped: [] },
  });

  const passedSteps = [
    {
      index: 1,
      line: 7,
      kind: 'set',
      text: 'set Body.level = 97',
      status: 'passed',
      start_ms: 0,
      at_ms: 0,
      end_ms: 0,
      code: null,
      message: null,
      lines: [],
      watch: null,
      failed: null,
    },
  ];

  // 1. Post-steps failure with failed_at_ms (120) != over_at_ms (130) != recorded_to_ms (200), CAN disabled.
  const postSteps = baseDoc(
    {
      file: 's.yaml',
      name: 'post-steps dither',
      status: 'failed',
      over_at_ms: 130,
      end_ms: 200,
      failed_at_ms: 120,
      code: 'scenario-write',
      message: 'dither wrote 102 at 120 ms',
      failed_line: 4,
    },
    passedSteps,
    200,
  );
  const mPost = model(postSteps);
  assert.ok(mPost.failure);
  assert.equal(mPost.failure.step, null);
  assert.equal(mPost.failure.at, 120);
  assert.equal(mPost.failure.code, 'scenario-write');
  const metaPost = modelMetadata(mPost, 'post.timeline.json');
  assert.equal(metaPost.failure.step, null);
  assert.equal(metaPost.failure.at, 120);
  assert.equal(metaPost.variables[0].failing, true);
  assert.equal(metaPost.variables[0].relatedToFailure, true);

  // 2. 0 ms scenario-level failure is treated as valid (not falsy / not null).
  const zeroFail = baseDoc(
    {
      file: 's.yaml',
      name: 'zero failure',
      status: 'failed',
      over_at_ms: 10,
      end_ms: 50,
      failed_at_ms: 0,
      code: 'scenario-write',
      message: 'dither wrote 102 at 0 ms',
    },
    passedSteps,
    50,
  );
  const mZero = model(zeroFail);
  assert.ok(mZero.failure);
  assert.equal(mZero.failure.step, null);
  assert.equal(mZero.failure.at, 0);

  // 3. Legacy failed scenario without scenario.failed_at_ms and without failed steps:
  //    must NEVER fall back to recorded_to_ms (200) or over_at_ms (130).
  const legacyFail = baseDoc(
    {
      file: 's.yaml',
      name: 'legacy failure',
      status: 'failed',
      over_at_ms: 130,
      end_ms: 200,
    },
    passedSteps,
    200,
  );
  const mLegacy = model(legacyFail);
  assert.ok(mLegacy.failure);
  assert.equal(mLegacy.failure.step, null);
  assert.equal(mLegacy.failure.at, null);

  // 4. DOM element verification: jumpToFailure() pins to 120 ms and 0 ms, returns false for legacy null.
  await withMockDom(async ({ Element }) => {
    const el = new Element();
    el.setAttribute('lang', 'en');
    el.data = postSteps;
    el.connectedCallback();
    await new Promise((r) => Promise.resolve().then(r));

    assert.equal(el.jumpToFailure({ preserveZoom: true }), true);
    assert.equal(el.cursor, 120);
    assert.equal(el.step, null);
    const postSummary = el._shadow.getElementById('summary');
    const postBanner = findNodes(
      postSummary,
      (n) => n.getAttribute('data-testid') === 'failure',
    )[0];
    assert.ok(postBanner, 'renders failure banner instead of not-decided');
    assert.match(postBanner.textContent, /Scenario failed at 120 ms/);
    assert.equal(el._shadow.getElementById('show-failure').hidden, false);

    el.data = zeroFail;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el.jumpToFailure({ preserveZoom: true }), true);
    assert.equal(el.cursor, 0);
    assert.equal(el.step, null);
    const zeroBanner = findNodes(
      el._shadow.getElementById('summary'),
      (n) => n.getAttribute('data-testid') === 'failure',
    )[0];
    assert.ok(zeroBanner);
    assert.match(zeroBanner.textContent, /Scenario failed at 0 ms/);

    el.data = legacyFail;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el.jumpToFailure({ preserveZoom: true }), false);
    assert.equal(el.cursor, null);
    assert.equal(el._shadow.getElementById('show-failure').hidden, true);
    const legacyBanner = findNodes(
      el._shadow.getElementById('summary'),
      (n) => n.getAttribute('data-testid') === 'failure',
    )[0];
    assert.ok(legacyBanner);
    assert.doesNotMatch(legacyBanner.textContent, /200 ms/);
    assert.match(legacyBanner.textContent, /Scenario failed/);

    // 5. F5: Legacy failed step with only start_ms (at_ms/failed.at_ms missing):
    //    must NOT substitute start_ms, jumpToFailure() returns false, and heading has no "at -".
    const legacyStartOnly = baseDoc(
      { file: 's.yaml', name: 'f5', status: 'failed', over_at_ms: 200, end_ms: 200 },
      [
        ...passedSteps,
        {
          index: 2,
          line: 12,
          kind: 'wait_until',
          text: 'wait Body.level >= 99',
          status: 'failed',
          start_ms: 30,
          at_ms: null,
          end_ms: null,
          code: 'scenario-timeout',
          message: 'timed out',
          lines: [],
          watch: null,
          failed: { at_ms: null, code: 'scenario-timeout' },
        },
      ],
      200,
    );
    const mF5 = model(legacyStartOnly);
    assert.ok(mF5.failure);
    assert.equal(mF5.failure.step.index, 2);
    assert.equal(mF5.failure.at, null);
    el.data = legacyStartOnly;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el.jumpToFailure({ preserveZoom: true }), false);
    assert.equal(el.cursor, null);
    assert.equal(el._shadow.getElementById('show-failure').hidden, true);
    const f5BannerEn = findNodes(
      el._shadow.getElementById('summary'),
      (n) => n.getAttribute('data-testid') === 'failure',
    )[0];
    assert.ok(f5BannerEn);
    assert.match(f5BannerEn.textContent, /Step 2 failed/);
    assert.doesNotMatch(f5BannerEn.textContent, /Step 2 failed at/);

    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', 'en', 'ja');
    await new Promise((r) => Promise.resolve().then(r));
    const f5BannerJa = findNodes(
      el._shadow.getElementById('summary'),
      (n) => n.getAttribute('data-testid') === 'failure',
    )[0];
    assert.ok(f5BannerJa);
    assert.match(f5BannerJa.textContent, /手順 2 が失敗しました/);
    assert.doesNotMatch(f5BannerJa.textContent, /手順 2 が .* で失敗しました/);
    el.setAttribute('lang', 'en');
    el.attributeChangedCallback('lang', 'ja', 'en');

    // 6. F6: scenario.failed_at_ms takes precedence over step.failed.at_ms.
    const conflictDoc = baseDoc(
      {
        file: 's.yaml',
        name: 'f6',
        status: 'failed',
        over_at_ms: 45,
        end_ms: 100,
        failed_at_ms: 40,
      },
      [
        {
          index: 1,
          line: 8,
          kind: 'expect',
          text: 'expect Body.level == 100',
          status: 'failed',
          start_ms: 10,
          at_ms: 25,
          end_ms: 25,
          code: 'scenario-failed',
          message: 'mismatch',
          lines: [],
          watch: null,
          failed: { at_ms: 25, code: 'scenario-failed' },
        },
      ],
      100,
    );
    const mF6 = model(conflictDoc);
    assert.equal(mF6.failure.at, 40);
    el.data = conflictDoc;
    await new Promise((r) => Promise.resolve().then(r));
    assert.equal(el.jumpToFailure({ preserveZoom: true }), true);
    assert.equal(el.cursor, 40);

    // 7. F7: failure.at (200) beyond recorded_to_ms (50) extends domain so initialView,
    //    red fail-line, cursor readout, and jumpToFailure() after resetView() all work.
    const beyondRecorded = baseDoc(
      {
        file: 's.yaml',
        name: 'f7',
        status: 'failed',
        over_at_ms: 50,
        end_ms: 50,
        failed_at_ms: 200,
        code: 'scenario-write',
      },
      passedSteps,
      50,
    );
    beyondRecorded.series[0].points = [[0, 92, 97]];
    const mF7 = model(beyondRecorded);
    assert.ok(mF7.domain[1] > 200, `domain ${mF7.domain} must include failure.at=200`);
    const ivF7 = initialView(mF7);
    assert.ok(ivF7[0] <= 200 && ivF7[1] >= 200, `initialView ${ivF7} must contain failure.at=200`);
    el.data = beyondRecorded;
    await new Promise((r) => Promise.resolve().then(r));
    const failLines = findNodes(el._shadow.getElementById('chart'), (n) =>
      (n.getAttribute('class') || '').split(' ').includes('fail-line'),
    );
    assert.ok(failLines.length > 0, 'red fail-line renders when failure.at > recorded_to_ms');
    let lastView = null;
    el.addEventListener('viewchange', (e) => {
      lastView = e.detail;
    });
    el.resetView();
    assert.equal(el.jumpToFailure({ preserveZoom: false }), true);
    assert.equal(el.cursor, 200);
    assert.ok(
      lastView && lastView.from <= 200 && lastView.to >= 200,
      `view ${JSON.stringify(lastView)} must contain failure.at=200 after jump`,
    );
    assert.match(el._shadow.getElementById('cursor-time').textContent, /200 ms/);

    // 8. -0 normalizes to +0.
    const negZero = baseDoc(
      { file: 's.yaml', name: 'nz', status: 'failed', failed_at_ms: -0 },
      passedSteps,
      50,
    );
    assert.equal(Object.is(model(negZero).failure.at, 0), true);
  });
});
