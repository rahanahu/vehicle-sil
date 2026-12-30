import assert from 'node:assert/strict';
import test from 'node:test';
import { holdSegments, keptValue, makeScale, readoutText, valueAt } from '../src/layout.ts';
import { appliedBefore, buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';
import {
  findNodes,
  makeDynamicTimeline,
  makeSeries,
  makeStep,
  makeVariable,
  mount,
  withMockDom,
} from './support.mjs';

function makeLifecycleTimeline(overrides = {}) {
  return makeDynamicTimeline({
    vehicle_sil_timeline: 4,
    recorded_to_ms: 100,
    scenario: {
      file: 'lifecycle.yaml',
      name: 'lifecycle',
      status: 'failed',
      over_at_ms: 80,
      end_ms: null,
      failed_at_ms: 80,
    },
    variables: [
      makeVariable('Engine.engine.throttle', {
        unit: '%',
        min: 0,
        max: 100,
        written: true,
        watched: false,
      }),
    ],
    steps: [
      makeStep({
        index: 1,
        kind: 'set',
        line: 4,
        status: 'passed',
        start_ms: 10,
        at_ms: 10,
        end_ms: 10,
        lines: [0],
      }),
      makeStep({
        index: 2,
        kind: 'stop',
        line: 6,
        status: 'passed',
        start_ms: 20,
        at_ms: 25,
        end_ms: 30,
        text: 'stop Engine',
      }),
      makeStep({
        index: 3,
        kind: 'start',
        line: 8,
        status: 'passed',
        start_ms: 50,
        at_ms: 70,
        end_ms: 80,
        text: 'start Engine',
      }),
      makeStep({
        index: 4,
        kind: 'set',
        line: 10,
        status: 'failed',
        start_ms: 80,
        at_ms: 80,
        end_ms: null,
        code: 'scenario-write',
        message: 'rejected write after restart',
        lines: [1],
        failure: {
          at_ms: 80,
          code: 'scenario-write',
          conditions: [],
          writes: [
            {
              variable: 'Engine.engine.throttle',
              at_ms: 80,
              value: 80,
              point: 1,
              applied: false,
              reason: 'rejected',
            },
          ],
          write: 0,
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.engine.throttle',
        'written',
        [
          [10, 60],
          [80, 80],
        ],
        {
          not_applied_from: 1,
          gaps: [
            {
              after_ms: 20,
              before_ms: 80,
              kind: 'ecu_stopped',
              from_generation: 1,
              to_generation: 2,
            },
          ],
        },
      ),
    ],
    lines: [
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 4,
        step: 1,
        from_ms: 10,
        to_ms: 10,
        base: 60,
        base_source: 'written',
        shape: null,
        text: 'Engine.engine.throttle = 60',
      },
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 10,
        step: 4,
        from_ms: 80,
        to_ms: 80,
        base: 80,
        base_source: 'written',
        shape: null,
        text: 'Engine.engine.throttle = 80',
      },
    ],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 0,
      },
      {
        participant: 'Engine',
        generation: 2,
        first_step_ms: 70,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
    ...overrides,
  });
}

test('rejected first post-restart write never infers pre-stop value across ecu_stopped gap', () => {
  const raw = makeLifecycleTimeline();
  const parsed = readTimeline(JSON.stringify(raw));
  assert.ok(parsed.timeline, `unexpected load error: ${parsed.error}`);
  const model = buildModel(parsed.timeline);
  const v = model.byName.get('Engine.engine.throttle');
  assert.ok(v?.written);

  // appliedBefore must reject cross-gap carry-over.
  assert.equal(appliedBefore(v, parsed.timeline), false);
  assert.equal(v.written.beforeApplied, false);

  // keptValue and holdSegments must not synthesize a held segment for pre-stop 60.
  assert.equal(keptValue(v.written, 100), null);
  const segs = holdSegments(v.written, 100);
  assert.equal(
    segs.some((s) => s.state === 'held'),
    false,
    'expected no held segment across ecu_stopped gap',
  );
  // Pre-stop point 10 clamps at gap after_ms (20).
  assert.equal(segs[0].from, 10);
  assert.equal(segs[0].to, 20);
  assert.equal(segs[0].v, 60);
  // Post-restart rejected point 80 stays not-applied without held 60 strip.
  assert.equal(segs[1].from, 80);
  assert.equal(segs[1].state, 'not-applied');

  // Inside gap: strictly null.
  assert.equal(valueAt(v.written, 50, 100), null);
  // Endpoints before gap still read 60.
  assert.deepEqual(valueAt(v.written, 20, 100), { value: 60 });
  // After rejected write at 80: kept must be null (neither value:60 nor lastSent:60).
  const at80 = valueAt(v.written, 80, 100);
  assert.deepEqual(at80, { value: 80, state: 'not-applied', kept: null });
  const at90 = valueAt(v.written, 90, 100);
  assert.deepEqual(at90, { value: 80, state: 'not-applied', kept: null });
  const readout90 = readoutText('sent', at90, v.info);
  assert.equal(readout90.includes('60'), false, `readout leaked pre-stop value: ${readout90}`);

  // Even if beforeApplied is manually forced true on a SeriesModel, keptValue/holdSegments/valueAt still block it.
  const forcedSeries = { ...v.written, beforeApplied: true };
  assert.equal(keptValue(forcedSeries, 100), null);
  assert.equal(
    holdSegments(forcedSeries, 100).some((s) => s.state === 'held'),
    false,
  );
  assert.deepEqual(valueAt(forcedSeries, 90, 100), { value: 80, state: 'not-applied', kept: null });
});

test('rejected write AFTER a passed post-restart write still keeps same-generation value', () => {
  const raw = makeLifecycleTimeline({
    recorded_to_ms: 120,
    scenario: {
      file: 'lifecycle.yaml',
      name: 'lifecycle',
      status: 'failed',
      over_at_ms: 100,
      end_ms: null,
      failed_at_ms: 100,
    },
    steps: [
      makeStep({
        index: 1,
        kind: 'set',
        line: 4,
        status: 'passed',
        start_ms: 10,
        at_ms: 10,
        end_ms: 10,
        lines: [0],
      }),
      makeStep({
        index: 2,
        kind: 'stop',
        line: 6,
        status: 'passed',
        start_ms: 20,
        at_ms: 25,
        end_ms: 30,
      }),
      makeStep({
        index: 3,
        kind: 'start',
        line: 8,
        status: 'passed',
        start_ms: 50,
        at_ms: 70,
        end_ms: 80,
      }),
      makeStep({
        index: 4,
        kind: 'set',
        line: 10,
        status: 'passed',
        start_ms: 80,
        at_ms: 80,
        end_ms: 80,
        lines: [1],
      }),
      makeStep({
        index: 5,
        kind: 'set',
        line: 12,
        status: 'failed',
        start_ms: 100,
        at_ms: 100,
        end_ms: null,
        code: 'scenario-write',
        message: 'second post-restart write rejected',
        lines: [2],
        failure: {
          at_ms: 100,
          code: 'scenario-write',
          conditions: [],
          writes: [
            {
              variable: 'Engine.engine.throttle',
              at_ms: 100,
              value: 95,
              point: 2,
              applied: false,
              reason: 'rejected',
            },
          ],
          write: 0,
        },
      }),
    ],
    series: [
      makeSeries(
        'Engine.engine.throttle',
        'written',
        [
          [10, 60],
          [80, 40],
          [100, 95],
        ],
        {
          not_applied_from: 2,
          gaps: [
            {
              after_ms: 20,
              before_ms: 80,
              kind: 'ecu_stopped',
              from_generation: 1,
              to_generation: 2,
            },
          ],
        },
      ),
    ],
    lines: [
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 4,
        step: 1,
        from_ms: 10,
        to_ms: 10,
        base: 60,
        base_source: 'written',
        shape: null,
        text: 'set 60',
      },
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 10,
        step: 4,
        from_ms: 80,
        to_ms: 80,
        base: 40,
        base_source: 'written',
        shape: null,
        text: 'set 40',
      },
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 12,
        step: 5,
        from_ms: 100,
        to_ms: 100,
        base: 95,
        base_source: 'written',
        shape: null,
        text: 'set 95',
      },
    ],
  });
  const parsed = readTimeline(JSON.stringify(raw));
  assert.ok(parsed.timeline, `unexpected load error: ${parsed.error}`);
  const model = buildModel(parsed.timeline);
  const v = model.byName.get('Engine.engine.throttle');
  assert.ok(v?.written);
  assert.equal(v.written.beforeApplied, true);
  assert.deepEqual(keptValue(v.written, 120), { from: 100, to: 120, v: 40 });
  assert.deepEqual(valueAt(v.written, 110, 120), {
    value: 95,
    state: 'not-applied',
    kept: { value: 40 },
  });
});

test('dither overlay until clips at written ecu_stopped boundary (single stop, no next write, no renewed overlay)', async () => {
  const raw = makeDynamicTimeline({
    vehicle_sil_timeline: 4,
    recorded_to_ms: 200,
    scenario: {
      file: 'dither_stop.yaml',
      name: 'dither stop',
      status: 'passed',
      over_at_ms: 200,
      end_ms: 200,
    },
    variables: [
      makeVariable('Engine.engine.throttle', {
        unit: '%',
        min: 0,
        max: 100,
        written: true,
        watched: false,
      }),
    ],
    steps: [
      makeStep({
        index: 1,
        kind: 'set',
        line: 5,
        status: 'passed',
        start_ms: 10,
        at_ms: 10,
        end_ms: 10,
        lines: [0],
      }),
      makeStep({
        index: 2,
        kind: 'stop',
        line: 7,
        status: 'passed',
        start_ms: 50,
        at_ms: 55,
        end_ms: 60,
      }),
    ],
    series: [
      makeSeries(
        'Engine.engine.throttle',
        'written',
        [
          [10, 21, 20],
          [20, 19, 20],
        ],
        {
          columns: ['at_ms', 'value', 'base'],
          gaps: [
            {
              after_ms: 50,
              before_ms: null,
              kind: 'ecu_stopped',
              from_generation: 1,
              to_generation: null,
            },
          ],
        },
      ),
    ],
    lines: [
      {
        variable: 'Engine.engine.throttle',
        kind: 'set',
        line: 5,
        step: 1,
        from_ms: 10,
        to_ms: 10,
        base: 20,
        base_source: 'written',
        shape: null,
        text: 'Engine.engine.throttle = 20',
      },
      {
        variable: 'Engine.engine.throttle',
        kind: 'dither',
        line: 3,
        step: null,
        from_ms: 10,
        to_ms: null,
        base: null,
        base_source: null,
        shape: { type: 'sine', amplitude: 1, hz: 10 },
        text: 'dither sine',
      },
    ],
  });

  const parsed = readTimeline(JSON.stringify(raw));
  assert.ok(parsed.timeline, `unexpected load error: ${parsed.error}`);
  const model = buildModel(parsed.timeline);
  const v = model.byName.get('Engine.engine.throttle');
  const dither = v.lines.find((l) => l.kind === 'dither');
  assert.ok(dither);
  assert.equal(dither.until, 50);

  // Also verify SVG rendering clips the dither bar width at x(50), not domain end (~208).
  await withMockDom(async ({ Element }) => {
    const el = await mount(Element, raw);
    const ditherGroups = findNodes(
      el._shadow,
      (n) => n.tagName === 'g' && String(n.getAttribute('class') || '').includes('line-dither'),
    );
    assert.equal(ditherGroups.length, 1);
    const rect = findNodes(ditherGroups[0], (n) => n.tagName === 'rect')[0];
    assert.ok(rect);
    const plotSvg = findNodes(el._shadow, (n) => n.tagName === 'svg' && n.getAttribute('width'))[0];
    const plotW = Number(plotSvg.getAttribute('width'));
    const scale = makeScale(model.domain[0], model.domain[1], plotW);
    const expectedWidth = Math.max(2, scale.x(50) - scale.x(10));
    const renderedWidth = Number(rect.getAttribute('width'));
    assert.ok(
      Math.abs(renderedWidth - expectedWidth) < 1e-6,
      `expected clipped dither width ${expectedWidth}, got ${renderedWidth}`,
    );
  });
});

test('dither overlay until handles repeated stops, renewed overlays, and pre-stop dither replacement', () => {
  // Case A: Repeated stops with renewed dither on gen 2 and a second stop.
  const repeated = makeDynamicTimeline({
    vehicle_sil_timeline: 4,
    recorded_to_ms: 250,
    variables: [makeVariable('Engine.engine.throttle', { written: true, watched: false })],
    steps: [],
    series: [
      makeSeries(
        'Engine.engine.throttle',
        'written',
        [
          [10, 21, 20],
          [100, 31, 30],
        ],
        {
          columns: ['at_ms', 'value', 'base'],
          gaps: [
            {
              after_ms: 50,
              before_ms: 100,
              kind: 'ecu_stopped',
              from_generation: 1,
              to_generation: 2,
            },
            {
              after_ms: 150,
              before_ms: null,
              kind: 'ecu_stopped',
              from_generation: 2,
              to_generation: null,
            },
          ],
        },
      ),
    ],
    lines: [
      {
        variable: 'Engine.engine.throttle',
        kind: 'dither',
        line: 3,
        step: null,
        from_ms: 10,
        to_ms: null,
        base: null,
        base_source: null,
        shape: { type: 'sine', amplitude: 1, hz: 10 },
        text: 'gen1 dither',
      },
      {
        variable: 'Engine.engine.throttle',
        kind: 'dither',
        line: 12,
        step: 5,
        from_ms: 100,
        to_ms: null,
        base: null,
        base_source: null,
        shape: { type: 'sine', amplitude: 2, hz: 5 },
        text: 'gen2 dither',
      },
    ],
  });
  const mRep = buildModel(repeated);
  const repDithers = mRep.byName
    .get('Engine.engine.throttle')
    .lines.filter((l) => l.kind === 'dither');
  assert.equal(repDithers[0].until, 50);
  assert.equal(repDithers[1].until, 150);

  // Case B: Repeated stops where gen 2 has NO renewed overlay (only a set at 100, second stop at 150).
  const noRenew = {
    ...repeated,
    lines: [repeated.lines[0]],
  };
  const mNoRenew = buildModel(noRenew);
  const noRenewDithers = mNoRenew.byName
    .get('Engine.engine.throttle')
    .lines.filter((l) => l.kind === 'dither');
  assert.equal(noRenewDithers[0].until, 50);

  // Case C: Pre-stop dither replaced by `dither: none` at 30 before stop at 50 -> earlier 30 wins.
  const replacedBeforeStop = {
    ...repeated,
    lines: [
      repeated.lines[0],
      {
        variable: 'Engine.engine.throttle',
        kind: 'dither',
        line: 7,
        step: 2,
        from_ms: 30,
        to_ms: null,
        base: null,
        base_source: null,
        shape: null,
        text: 'dither none',
      },
    ],
  };
  const mReplaced = buildModel(replacedBeforeStop);
  const replacedDithers = mReplaced.byName
    .get('Engine.engine.throttle')
    .lines.filter((l) => l.kind === 'dither');
  assert.equal(replacedDithers[0].until, 30);
});
