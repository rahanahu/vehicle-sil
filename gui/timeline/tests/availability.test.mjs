import assert from 'node:assert/strict';
import test from 'node:test';
import { expectedAt } from '../src/bands.ts';
import { diffTimelines, earliestDivergenceMs } from '../src/diff.ts';
import { valueAt } from '../src/layout.ts';
import { buildModel } from '../src/model.ts';
import { availabilityAt, availabilityGapsOf, readTimeline } from '../src/reader.ts';
import { findNodes, withMockDom } from './support.mjs';

function makeAvailabilityTimeline(overrides = {}) {
  return {
    vehicle_sil_timeline: 3,
    file: 'simulation.yaml',
    recorded_to_ms: 200,
    scenario: {
      file: 'scenario.yaml',
      name: 'availability',
      status: 'passed',
      over_at_ms: 200,
      end_ms: 200,
    },
    variables: [
      {
        name: 'AuxEcu.aux.lever_pos',
        participant: 'AuxEcu',
        type: 'real',
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos availability active',
        status: 'passed',
        start_ms: 200,
        at_ms: 200,
        end_ms: 200,
        watch: {
          mode: 'at',
          from_ms: 200,
          to_ms: null,
          conditions: [
            {
              variable: 'AuxEcu.aux.lever_pos',
              compare: [],
              availability: 'active',
            },
          ],
        },
      },
    ],
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 1,
        first_ms: 0,
        last_ms: 0,
        not_applied_from: null,
        points: [[0, 0.0]],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 20, state: 'active' },
        ],
      },
    ],
    limits: {
      points_per_series: 100000,
      points_total: 1000000,
      dropped: [],
      availability_per_series: 100000,
      availability_total: 1000000,
      availability_dropped: [],
    },
    ...overrides,
  };
}

test('availabilityAt is independent of series.last_ms and preserves open-ended availability_dropped (dropped_before_ms: null)', () => {
  const doc = makeAvailabilityTimeline({
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 1,
        first_ms: 0,
        last_ms: 10,
        not_applied_from: null,
        points: [[0, 0.8]],
        availability: [
          { at_ms: 10, state: 'unknown' },
          { at_ms: 40, state: 'inactive' },
          { at_ms: 120, state: 'active' },
          { at_ms: 180, state: null },
        ],
      },
    ],
  });
  const res = readTimeline(doc);
  assert.equal(res.error, undefined);
  const s = res.timeline.series[0];

  assert.equal(availabilityAt(s.availability, -1, 200, []), null);
  assert.equal(availabilityAt(s.availability, 5, 200, []), null);
  assert.equal(availabilityAt(s.availability, 10, 200, []), 'unknown');
  assert.equal(availabilityAt(s.availability, 39.9, 200, []), 'unknown');
  assert.equal(availabilityAt(s.availability, 40, 200, []), 'inactive');
  // Beyond series.last_ms (10) still evaluates piecewise-constant state up to recorded_to_ms.
  assert.equal(availabilityAt(s.availability, 150, 200, []), 'active');
  assert.equal(availabilityAt(s.availability, 180, 200, []), null);
  assert.equal(availabilityAt(s.availability, 200.1, 200, []), null);

  // Bounded eviction gap.
  const boundedGaps = availabilityGapsOf(
    {
      availability_dropped: [
        {
          variable: 'AuxEcu.aux.lever_pos',
          dropped: 4,
          dropped_from_ms: 0,
          dropped_before_ms: 40,
        },
      ],
    },
    'AuxEcu.aux.lever_pos',
  );
  assert.equal(availabilityAt(s.availability, 15, 200, boundedGaps), null);
  assert.equal(availabilityAt(s.availability, 40, 200, boundedGaps), 'inactive');

  // Open-ended eviction gap (dropped_before_ms === null must be preserved, not discarded like gapOf).
  const openGaps = availabilityGapsOf(
    {
      availability_dropped: [
        {
          variable: 'AuxEcu.aux.lever_pos',
          dropped: 3,
          dropped_from_ms: 20,
          dropped_before_ms: null,
        },
      ],
    },
    'AuxEcu.aux.lever_pos',
  );
  assert.equal(openGaps.length, 1);
  assert.equal(openGaps[0].before, null);
  assert.equal(availabilityAt(s.availability, 10, 200, openGaps), 'unknown');
  assert.equal(availabilityAt(s.availability, 20, 200, openGaps), null);
  assert.equal(availabilityAt(s.availability, 150, 200, openGaps), null);
});

test('T5: diffTimelines and earliestDivergenceMs detect intermediate availability divergence when all steps pass at identical times', () => {
  const runA = makeAvailabilityTimeline();
  const runB = makeAvailabilityTimeline({
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 1,
        first_ms: 0,
        last_ms: 0,
        not_applied_from: null,
        points: [[0, 0.0]],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 40, state: 'inactive' },
          { at_ms: 120, state: 'active' },
        ],
      },
    ],
  });

  const diff = diffTimelines(runA, runB);
  assert.equal(diff.identical, false);
  assert.deepEqual(diff.stepDiffs, []);
  assert.deepEqual(diff.variables.items, []);
  assert.deepEqual(diff.availability, {
    items: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        firstDivergenceMs: 20,
        beforeAtFirst: 'active',
        afterAtFirst: 'unknown',
        finalBefore: 'active',
        finalAfter: 'active',
        transitionsBefore: 2,
        transitionsAfter: 3,
      },
    ],
    total: 1,
    limit: 50,
    truncated: false,
  });
  assert.equal(earliestDivergenceMs(diff), 20);

  // Truncation with maxVariables=0 still marks identical=false.
  const truncated = diffTimelines(runA, runB, { maxVariables: 0 });
  assert.equal(truncated.identical, false);
  assert.equal(truncated.availability.total, 1);
  assert.equal(truncated.availability.truncated, true);
  assert.deepEqual(truncated.availability.items, []);

  // Participant filter excludes variable symmetrically with diff.variables.
  const filtered = diffTimelines(runA, runB, { participants: ['OtherEcu'] });
  assert.equal(filtered.identical, true);
  assert.equal(filtered.availability.total, 0);
});

test('T7b: compound failure banner explains availability mismatch and expectedAt never shows green (OK) at failure time', async () => {
  const doc = makeAvailabilityTimeline({
    recorded_to_ms: 200,
    scenario: {
      file: 'scenario.yaml',
      name: 'unfitted_check',
      status: 'failed',
      over_at_ms: 200,
      end_ms: null,
      failed_at_ms: 200,
    },
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos near 0.8 +/- 0.05 and availability inactive',
        status: 'failed',
        start_ms: 0,
        at_ms: 200,
        end_ms: 200,
        code: 'scenario-failed',
        message: 'availability was active',
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 200,
          conditions: [
            {
              variable: 'AuxEcu.aux.lever_pos',
              compare: [{ op: 'near', value: 0.8, tolerance: 0.05 }],
              availability: 'inactive',
            },
          ],
        },
        failure: {
          at_ms: 200,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'AuxEcu.aux.lever_pos',
              expected: [{ op: 'near', value: 0.8, tolerance: 0.05 }],
              actual: 0.8,
              sample_ms: 200,
              expected_availability: 'inactive',
              actual_availability: 'active',
              availability_ms: 200,
              availability_since_ms: 20,
              availability_reason: 'mismatch',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 2,
        first_ms: 0,
        last_ms: 200,
        not_applied_from: null,
        points: [
          [0, 0.8],
          [200, 0.8],
        ],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 20, state: 'active' },
        ],
      },
    ],
  });

  const parsed = readTimeline(doc);
  assert.equal(parsed.error, undefined);
  const m = buildModel(parsed.timeline);
  const lever = m.byName.get('AuxEcu.aux.lever_pos');
  const sv = valueAt(lever.sampled, 200, m.recordedTo);
  const exp = expectedAt(lever, 200, sv, undefined, m.recordedTo);
  assert.ok(exp !== null);
  assert.equal(exp.status, 'bad');
  assert.equal(exp.text.includes('(OK)'), false);
  assert.ok(exp.text.includes('availability inactive'));
  assert.ok(exp.text.includes('(NG)'));

  // DOM check for failure banner, step details, and cursor readout (single & compare).
  await withMockDom(async ({ Element }) => {
    const flush = () => new Promise((r) => Promise.resolve().then(r));
    const el = new Element();
    el.data = doc;
    el.connectedCallback();
    await flush();

    const failedConds = el._shadow.querySelectorAll('[data-testid=failed-conditions]');
    assert.equal(failedConds.length, 1);
    const condText = failedConds[0].textContent;
    assert.ok(condText.includes('availability inactive'), condText);
    assert.ok(condText.includes('availability was active'), condText);
    assert.equal(condText.includes('it had no value yet'), false);

    // On-chart NG badge and condition-mark tooltip include actual availability before value (EN).
    const chart = el._shadow.getElementById('chart');
    chart.clientWidth = 1400;
    el.resetView();
    const ngBadgesEn = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesEn.length, 1);
    assert.equal(
      ngBadgesEn[0].textContent,
      'NG · Expected near 0.8 ± 0.05 and availability inactive / Actual availability active, 0.8',
    );
    const markTitlesEn = findNodes(
      el._shadow,
      (n) => typeof n.attrs?.class === 'string' && n.attrs.class.includes('mark bad'),
    ).map((mNode) => findNodes(mNode, (ch) => ch.tagName === 'title')[0]?.textContent ?? '');
    assert.equal(markTitlesEn.length, 1);
    assert.ok(markTitlesEn[0].includes('availability active, 0.8'), markTitlesEn[0]);

    // Switch to Japanese and verify NG badge + mark tooltip.
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const ngBadgesJa = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesJa.length, 1);
    assert.equal(
      ngBadgesJa[0].textContent,
      'NG · 期待 near 0.8 ± 0.05 かつ 利用状態 inactive / 実測 利用状態 active、0.8',
    );
    const markTitlesJa = findNodes(
      el._shadow,
      (n) => typeof n.attrs?.class === 'string' && n.attrs.class.includes('mark bad'),
    ).map((mNode) => findNodes(mNode, (ch) => ch.tagName === 'title')[0]?.textContent ?? '');
    assert.equal(markTitlesJa.length, 1);
    assert.ok(markTitlesJa[0].includes('利用状態 active、0.8'), markTitlesJa[0]);
    el.setAttribute('lang', 'en');
    el.attributeChangedCallback('lang', null, 'en');
    await flush();

    // Cursor readout at 200 ms shows availability and NG expectation (never OK).
    el.pinCursor(200);
    const readouts = findNodes(
      el._shadow,
      (n) => typeof n.className === 'string' && n.className.includes('readout'),
    );
    const joined = readouts.map((n) => n.textContent).join(' | ');
    assert.ok(joined.includes('availability active'), joined);
    assert.ok(joined.includes('(NG)'), joined);
    assert.equal(joined.includes('(OK)'), false);

    // Compare mode readout shows availability <before> -> <after>.
    const baseline = makeAvailabilityTimeline({
      series: [
        {
          variable: 'AuxEcu.aux.lever_pos',
          source: 'sampled',
          encoding: 'changes',
          columns: ['at_ms', 'value'],
          samples: 2,
          first_ms: 0,
          last_ms: 200,
          not_applied_from: null,
          points: [
            [0, 0.8],
            [200, 0.8],
          ],
          availability: [
            { at_ms: 0, state: 'unknown' },
            { at_ms: 20, state: 'inactive' },
          ],
        },
      ],
    });
    el.compareData = baseline;
    await flush();
    el.pinCursor(200);
    const cmpReadouts = findNodes(
      el._shadow,
      (n) => typeof n.className === 'string' && n.className.includes('readout'),
    );
    const cmpJoined = cmpReadouts.map((n) => n.textContent).join(' | ');
    assert.ok(cmpJoined.includes('availability inactive → active'), cmpJoined);
  });
});

test('pure availability failure never says "it had no value yet" and step details render availability condition', async () => {
  const doc = makeAvailabilityTimeline({
    scenario: {
      file: 'scenario.yaml',
      name: 'pure_avail_fail',
      status: 'failed',
      over_at_ms: 50,
      end_ms: null,
      failed_at_ms: 50,
    },
    recorded_to_ms: 50,
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos availability active',
        status: 'failed',
        start_ms: 50,
        at_ms: 50,
        end_ms: 50,
        code: 'scenario-failed',
        watch: {
          mode: 'at',
          from_ms: 50,
          to_ms: null,
          conditions: [
            {
              variable: 'AuxEcu.aux.lever_pos',
              compare: [],
              availability: 'active',
            },
          ],
        },
        failure: {
          at_ms: 50,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'AuxEcu.aux.lever_pos',
              expected: [],
              actual: null,
              sample_ms: null,
              expected_availability: 'active',
              actual_availability: null,
              availability_ms: null,
              availability_since_ms: null,
              availability_reason: 'no_sample_yet',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 0,
        first_ms: null,
        last_ms: null,
        not_applied_from: null,
        points: [],
        availability: [],
      },
    ],
  });

  await withMockDom(async ({ Element }) => {
    const flush = () => new Promise((r) => Promise.resolve().then(r));
    const el = new Element();
    el.data = doc;
    el.connectedCallback();
    await flush();

    const failedConds = el._shadow.querySelectorAll('[data-testid=failed-conditions]');
    assert.equal(failedConds.length, 1);
    const text = failedConds[0].textContent;
    assert.ok(text.includes('availability active'), text);
    assert.ok(text.includes('availability was not reported yet'), text);
    assert.equal(text.includes('it had no value yet'), false);

    const stepDetails = el._shadow.getElementById('step-details');
    assert.ok(stepDetails !== null);
    assert.ok(stepDetails.textContent.includes('availability active'), stepDetails.textContent);

    const chart = el._shadow.getElementById('chart');
    chart.clientWidth = 1400;
    el.resetView();
    const ngBadgesEn = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesEn.length, 1);
    assert.equal(
      ngBadgesEn[0].textContent,
      'NG · Expected availability active / Actual availability unobserved',
    );
    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();
    const ngBadgesJa = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesJa.length, 1);
    assert.equal(ngBadgesJa[0].textContent, 'NG · 期待 利用状態 active / 実測 利用状態 未観測');
  });
});

test('readTimeline strictly validates availability fields symmetrically with Python', () => {
  const cases = [
    (d) => {
      d.steps[0].watch.conditions[0].availability = 'ready';
    },
    (d) => {
      d.steps[0].watch.conditions[0].availability = null;
    },
    (d) => {
      d.series[0].availability = null;
    },
    (d) => {
      d.series[0].availability = [
        { at_ms: 50, state: 'active' },
        { at_ms: 20, state: 'inactive' },
      ];
    },
    (d) => {
      d.series[0].availability = [{ at_ms: 0, state: 'on' }];
    },
    (d) => {
      d.limits.availability_per_series = -1;
    },
    (d) => {
      d.limits.availability_dropped = [
        {
          variable: 'AuxEcu.aux.lever_pos',
          dropped: 1,
          dropped_from_ms: 50,
          dropped_before_ms: 10,
        },
      ];
    },
  ];
  for (const mutate of cases) {
    const doc = makeAvailabilityTimeline();
    mutate(doc);
    const res = readTimeline(doc);
    assert.ok(res.error !== undefined, `expected error for mutated doc`);
  }
});

test('earliestDivergenceMs considers conditionDiffs availabilityMs when sampleMs is null', () => {
  const before = makeAvailabilityTimeline({
    scenario: { file: 's.yaml', name: 'c', status: 'failed', failed_at_ms: 100 },
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos availability active',
        status: 'failed',
        start_ms: 100,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'AuxEcu.aux.lever_pos',
              expected: [],
              actual: null,
              sample_ms: null,
              expected_availability: 'active',
              actual_availability: 'unknown',
              availability_ms: 35,
              availability_since_ms: 10,
              availability_reason: 'mismatch',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [],
  });
  const after = JSON.parse(JSON.stringify(before));
  after.steps[0].failure.conditions[0].actual_availability = 'inactive';
  after.steps[0].failure.conditions[0].availability_ms = 45;

  const diff = diffTimelines(before, after);
  assert.equal(diff.identical, false);
  assert.equal(diff.stepDiffs[0].conditionDiffs[0].beforeAvailabilityMs, 35);
  assert.equal(diff.stepDiffs[0].conditionDiffs[0].afterAvailabilityMs, 45);
  assert.equal(earliestDivergenceMs(diff), 35);
});

test('pure availability mismatch renders availability NG badge and mark tooltip without "No value" (EN and JA)', async () => {
  const doc = makeAvailabilityTimeline({
    recorded_to_ms: 50,
    scenario: {
      file: 'scenario.yaml',
      name: 'pure_avail_mismatch',
      status: 'failed',
      over_at_ms: 50,
      end_ms: null,
      failed_at_ms: 50,
    },
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos availability inactive',
        status: 'failed',
        start_ms: 0,
        at_ms: 50,
        end_ms: 50,
        code: 'scenario-failed',
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 50,
          conditions: [
            {
              variable: 'AuxEcu.aux.lever_pos',
              compare: [],
              availability: 'inactive',
            },
          ],
        },
        failure: {
          at_ms: 50,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'AuxEcu.aux.lever_pos',
              expected: [],
              actual: null,
              sample_ms: null,
              expected_availability: 'inactive',
              actual_availability: 'active',
              availability_ms: 30,
              availability_since_ms: 10,
              availability_reason: 'mismatch',
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 0,
        first_ms: null,
        last_ms: null,
        not_applied_from: null,
        points: [],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 10, state: 'active' },
          { at_ms: 30, state: 'active' },
        ],
      },
    ],
  });

  await withMockDom(async ({ Element }) => {
    const flush = () => new Promise((r) => Promise.resolve().then(r));
    const el = new Element();
    el.data = doc;
    el.connectedCallback();
    await flush();

    const chart = el._shadow.getElementById('chart');
    chart.clientWidth = 1400;
    el.resetView();

    const ngBadgesEn = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesEn.length, 1);
    assert.equal(
      ngBadgesEn[0].textContent,
      'NG · Expected availability inactive / Actual availability active',
    );
    const markTitlesEn = findNodes(
      el._shadow,
      (n) => typeof n.attrs?.class === 'string' && n.attrs.class.includes('mark bad'),
    ).map((mNode) => findNodes(mNode, (ch) => ch.tagName === 'title')[0]?.textContent ?? '');
    assert.equal(markTitlesEn.length, 1);
    assert.ok(markTitlesEn[0].includes('availability active'), markTitlesEn[0]);
    assert.ok(markTitlesEn[0].includes('30 ms'), markTitlesEn[0]);
    assert.equal(markTitlesEn[0].includes('No value at'), false);

    el.setAttribute('lang', 'ja');
    el.attributeChangedCallback('lang', null, 'ja');
    await flush();

    const ngBadgesJa = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadgesJa.length, 1);
    assert.equal(ngBadgesJa[0].textContent, 'NG · 期待 利用状態 inactive / 実測 利用状態 active');
    const markTitlesJa = findNodes(
      el._shadow,
      (n) => typeof n.attrs?.class === 'string' && n.attrs.class.includes('mark bad'),
    ).map((mNode) => findNodes(mNode, (ch) => ch.tagName === 'title')[0]?.textContent ?? '');
    assert.equal(markTitlesJa.length, 1);
    assert.ok(markTitlesJa[0].includes('利用状態 active'), markTitlesJa[0]);
    assert.ok(markTitlesJa[0].includes('30 ms'), markTitlesJa[0]);
    assert.equal(markTitlesJa[0].includes('値がない'), false);
  });

  // Compound value failure where availability matched (availability_reason: null) puts value first.
  const valFailDoc = makeAvailabilityTimeline({
    recorded_to_ms: 50,
    scenario: {
      file: 'scenario.yaml',
      name: 'compound_val_fail',
      status: 'failed',
      over_at_ms: 50,
      end_ms: null,
      failed_at_ms: 50,
    },
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect AuxEcu.aux.lever_pos near 0.8 +/- 0.05 and availability active',
        status: 'failed',
        start_ms: 0,
        at_ms: 50,
        end_ms: 50,
        code: 'scenario-failed',
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 50,
          conditions: [
            {
              variable: 'AuxEcu.aux.lever_pos',
              compare: [{ op: 'near', value: 0.8, tolerance: 0.05 }],
              availability: 'active',
            },
          ],
        },
        failure: {
          at_ms: 50,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'AuxEcu.aux.lever_pos',
              expected: [{ op: 'near', value: 0.8, tolerance: 0.05 }],
              actual: 0.3,
              sample_ms: 50,
              expected_availability: 'active',
              actual_availability: 'active',
              availability_ms: 50,
              availability_since_ms: 20,
              availability_reason: null,
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [
      {
        variable: 'AuxEcu.aux.lever_pos',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 1,
        first_ms: 50,
        last_ms: 50,
        not_applied_from: null,
        points: [[50, 0.3]],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 20, state: 'active' },
        ],
      },
    ],
  });
  await withMockDom(async ({ Element }) => {
    const flush = () => new Promise((r) => Promise.resolve().then(r));
    const el = new Element();
    el.data = valFailDoc;
    el.connectedCallback();
    await flush();
    const chart = el._shadow.getElementById('chart');
    chart.clientWidth = 1400;
    el.resetView();
    const ngBadges = el._shadow.querySelectorAll('[data-testid=ng-diff-badge]');
    assert.equal(ngBadges.length, 1);
    assert.equal(
      ngBadges[0].textContent,
      'NG · Expected near 0.8 ± 0.05 and availability active / Actual 0.3, availability active',
    );
  });
});
