import assert from 'node:assert/strict';
import test from 'node:test';
import { expectedAt } from '../src/bands.ts';
import { diffTimelines } from '../src/diff.ts';
import { valueAt } from '../src/layout.ts';
import { buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';
import { findNodes, withMockDom } from './support.mjs';

function makeTransitionTimeline(overrides = {}) {
  return {
    vehicle_sil_timeline: 4,
    file: 'simulation.yaml',
    recorded_to_ms: 200,
    scenario: {
      file: 'scenario.yaml',
      name: 'edge transitions',
      status: 'passed',
      over_at_ms: 200,
      end_ms: 200,
    },
    variables: [
      {
        name: 'Dashboard.dashboard.engine_lost',
        participant: 'Dashboard',
        type: 'bool',
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        kind: 'wait_until',
        text: 'wait_until Dashboard.dashboard.engine_lost transition rising (timeout 100 ms)',
        status: 'passed',
        start_ms: 100,
        at_ms: 150,
        end_ms: 160,
        watch: {
          mode: 'once',
          from_ms: 100,
          to_ms: 200,
          conditions: [
            {
              variable: 'Dashboard.dashboard.engine_lost',
              compare: [],
              transition: 'rising',
            },
          ],
        },
      },
    ],
    series: [
      {
        variable: 'Dashboard.dashboard.engine_lost',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 21,
        first_ms: 0,
        last_ms: 200,
        not_applied_from: null,
        points: [
          [0, false],
          [150, true],
        ],
      },
    ],
    limits: {
      points_per_series: 100000,
      points_total: 1000000,
      dropped: [],
    },
    ...overrides,
  };
}

test('empty compare: [] on transition watch never draws value slices or reports false ok at intermediate timestamps', () => {
  const res = readTimeline(makeTransitionTimeline());
  assert.equal(res.error, undefined);
  const model = buildModel(res.timeline);
  const v = model.byName.get('Dashboard.dashboard.engine_lost');
  assert.ok(v);
  assert.equal(v.bands.length, 1);
  assert.equal(v.bands[0].transition, 'rising');
  assert.deepEqual(v.bands[0].slices, []);

  // Intermediate timestamp inside [100, 150]: must be neutral (pending), never ok!
  const mid = expectedAt(v, 120, valueAt(v.sampled, 120));
  assert.ok(mid);
  assert.equal(mid.status, 'neutral');
  assert.match(mid.text, /transition rising/);

  // Passed decision timestamp (to = 150 ms): ok.
  const end = expectedAt(v, 150, valueAt(v.sampled, 150));
  assert.ok(end);
  assert.equal(end.status, 'ok');
  assert.match(end.text, /transition rising/);
});

test('failed transition step preserves transition metadata and reports bad status at failure time', () => {
  const doc = makeTransitionTimeline({
    scenario: {
      file: 'scenario.yaml',
      name: 'edge transitions',
      status: 'failed',
      over_at_ms: 100,
      end_ms: 200,
    },
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect Dashboard.dashboard.engine_lost transition rising',
        status: 'failed',
        start_ms: 100,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'not true at 100 ms',
        watch: {
          mode: 'at',
          from_ms: 100,
          to_ms: null,
          conditions: [
            {
              variable: 'Dashboard.dashboard.engine_lost',
              compare: [],
              transition: 'rising',
            },
          ],
        },
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Dashboard.dashboard.engine_lost',
              expected: [],
              actual: false,
              sample_ms: 100,
              expected_transition: 'rising',
              previous: false,
              previous_sample_ms: 95,
              transition_reason: 'mismatch',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
  });
  const res = readTimeline(doc);
  assert.equal(res.error, undefined);
  const model = buildModel(res.timeline);
  assert.ok(model.failure);
  assert.equal(model.failure.conditions.length, 1);
  const fc = model.failure.conditions[0];
  assert.equal(fc.compare, 'transition rising');
  assert.equal(fc.expectedTransition, 'rising');
  assert.equal(fc.previous, false);
  assert.equal(fc.previousSampleMs, 95);
  assert.equal(fc.transitionReason, 'mismatch');

  const v = model.byName.get('Dashboard.dashboard.engine_lost');
  const atFail = expectedAt(v, 100, valueAt(v.sampled, 100));
  assert.ok(atFail);
  assert.equal(atFail.status, 'bad');
  assert.match(atFail.text, /transition rising/);
});

test('readTimeline rejects invalid transition operators and reasons (including unchanged)', () => {
  const badWatch = makeTransitionTimeline();
  badWatch.steps[0].watch.conditions[0].transition = 'unchanged';
  assert.ok(readTimeline(badWatch).error);

  const badReason = makeTransitionTimeline({
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        start_ms: 100,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        watch: {
          mode: 'at',
          from_ms: 100,
          to_ms: null,
          conditions: [
            { variable: 'Dashboard.dashboard.engine_lost', compare: [], transition: 'rising' },
          ],
        },
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Dashboard.dashboard.engine_lost',
              expected: [],
              actual: false,
              sample_ms: 100,
              expected_transition: 'rising',
              previous: false,
              previous_sample_ms: 95,
              transition_reason: 'bogus_reason',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
  });
  assert.ok(readTimeline(badReason).error);
});

test('diffTimelines detects transition failure diffs without adding transition keys to non-transition diffs', () => {
  const failDoc = (reason, prevMs) =>
    makeTransitionTimeline({
      scenario: {
        file: 'scenario.yaml',
        name: 't',
        status: 'failed',
        over_at_ms: 100,
        end_ms: 200,
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          text: 'expect Dashboard.dashboard.engine_lost transition rising',
          status: 'failed',
          start_ms: 100,
          at_ms: 100,
          end_ms: 100,
          code: 'scenario-failed',
          watch: {
            mode: 'at',
            from_ms: 100,
            to_ms: null,
            conditions: [
              { variable: 'Dashboard.dashboard.engine_lost', compare: [], transition: 'rising' },
            ],
          },
          failure: {
            at_ms: 100,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                variable: 'Dashboard.dashboard.engine_lost',
                expected: [],
                actual: false,
                sample_ms: 100,
                expected_transition: 'rising',
                previous: false,
                previous_sample_ms: prevMs,
                transition_reason: reason,
              },
            ],
            writes: [],
            write: null,
          },
        },
      ],
    });

  const a = readTimeline(failDoc('mismatch', 95)).timeline;
  const b = readTimeline(failDoc('no_new_sample_at_time', 90)).timeline;
  const d = diffTimelines(a, b);
  assert.equal(d.identical, false);
  assert.equal(d.stepDiffs.length, 1);
  assert.equal(d.stepDiffs[0].conditionDiffs.length, 1);
  const cd = d.stepDiffs[0].conditionDiffs[0];
  assert.equal(cd.beforeTransitionReason, 'mismatch');
  assert.equal(cd.afterTransitionReason, 'no_new_sample_at_time');
  assert.equal(cd.beforePreviousSampleMs, 95);
  assert.equal(cd.afterPreviousSampleMs, 90);
});

test('timeline SVG renders transition expect bands and labels on both discrete (bool) and numeric lanes', async () => {
  await withMockDom(async ({ Element }) => {
    const flush = () => new Promise((r) => Promise.resolve().then(r));

    // 1. Discrete bool lane (`rising`): must render .expect-box and .expect-label even with compare: [].
    const boolEl = new Element();
    boolEl.data = makeTransitionTimeline({
      steps: [
        {
          index: 1,
          kind: 'wait_until',
          text: 'wait_until Dashboard.dashboard.engine_lost transition rising (timeout 190 ms)',
          status: 'passed',
          start_ms: 10,
          at_ms: 190,
          end_ms: 200,
          watch: {
            mode: 'once',
            from_ms: 10,
            to_ms: 200,
            conditions: [
              {
                variable: 'Dashboard.dashboard.engine_lost',
                compare: [],
                transition: 'rising',
              },
            ],
          },
        },
      ],
    });
    boolEl.connectedCallback();
    await flush();
    const boolBoxes = findNodes(boolEl._shadow, (n) => n.attrs?.class === 'expect-box');
    const boolLabels = findNodes(boolEl._shadow, (n) => n.attrs?.class === 'expect-label').map(
      (n) => n.textContent,
    );
    assert.equal(boolBoxes.length, 1);
    assert.ok(boolLabels.some((lbl) => /transition rising/.test(lbl)));

    // 2. Numeric lane (`changed` wait_until): must render .expect-label pill even with compare: [].
    const numEl = new Element();
    numEl.data = makeTransitionTimeline({
      variables: [
        { name: 'Engine.engine.speed', participant: 'Engine', type: 'integer', watched: true },
      ],
      steps: [
        {
          index: 1,
          kind: 'wait_until',
          text: 'wait_until Engine.engine.speed transition changed (timeout 100 ms)',
          status: 'passed',
          start_ms: 100,
          at_ms: 150,
          end_ms: 160,
          watch: {
            mode: 'once',
            from_ms: 100,
            to_ms: 200,
            conditions: [{ variable: 'Engine.engine.speed', compare: [], transition: 'changed' }],
          },
        },
      ],
      series: [
        {
          variable: 'Engine.engine.speed',
          source: 'sampled',
          encoding: 'changes',
          columns: ['at_ms', 'value'],
          samples: 21,
          first_ms: 0,
          last_ms: 200,
          not_applied_from: null,
          points: [
            [0, 1000],
            [150, 1200],
          ],
        },
      ],
    });
    numEl.connectedCallback();
    await flush();
    const numLabels = findNodes(numEl._shadow, (n) => n.attrs?.class === 'expect-label').map(
      (n) => n.textContent,
    );
    assert.ok(numLabels.some((lbl) => /transition changed/.test(lbl)));

    // 3. Failed non_finite transition preserves non-finite actual display with sampleMs in summary.
    const nanEl = new Element();
    nanEl.data = makeTransitionTimeline({
      scenario: {
        file: 'scenario.yaml',
        name: 'edge transitions',
        status: 'failed',
        over_at_ms: 150,
        end_ms: 200,
      },
      variables: [
        { name: 'Engine.engine.speed', participant: 'Engine', type: 'real', watched: true },
      ],
      steps: [
        {
          index: 1,
          kind: 'expect',
          text: 'expect Engine.engine.speed transition changed',
          status: 'failed',
          start_ms: 150,
          at_ms: 150,
          end_ms: 150,
          code: 'scenario-failed',
          watch: {
            mode: 'at',
            from_ms: 150,
            to_ms: null,
            conditions: [{ variable: 'Engine.engine.speed', compare: [], transition: 'changed' }],
          },
          failure: {
            at_ms: 150,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                variable: 'Engine.engine.speed',
                expected: [],
                actual: null,
                sample_ms: 150,
                expected_transition: 'changed',
                previous: 1000,
                previous_sample_ms: 140,
                transition_reason: 'non_finite',
              },
            ],
            writes: [],
            write: null,
          },
        },
      ],
      series: [
        {
          variable: 'Engine.engine.speed',
          source: 'sampled',
          encoding: 'changes',
          columns: ['at_ms', 'value'],
          samples: 21,
          first_ms: 0,
          last_ms: 200,
          not_applied_from: null,
          points: [
            [0, 1000],
            [140, 1000],
          ],
        },
      ],
    });
    nanEl.connectedCallback();
    await flush();
    const allText = findNodes(nanEl._shadow, (n) => typeof n.textContent === 'string')
      .map((n) => n.textContent)
      .join(' ');
    assert.match(allText, /non-finite/);
  });
});
