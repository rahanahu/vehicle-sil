import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WALL_CLOCK_VARIABLES,
  diffTimelines,
  earliestDivergenceMs,
  isWallClockVariable,
} from '../src/diff.ts';
import { valueAt } from '../src/layout.ts';
import { buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';

function minimalTimeline(overrides = {}) {
  return {
    vehicle_sil_timeline: 3,
    vehicle_sil: '0.11.0',
    file: 'sim.yaml',
    variant: null,
    params: [],
    time_step_ms: 10,
    scenario: null,
    recorded_to_ms: 100,
    variables: [],
    steps: [],
    series: [],
    lines: [],
    findings: [],
    limits: { points_per_series: 100000, points_total: 1000000, dropped: [] },
    ...overrides,
  };
}

test('isWallClockVariable matches only valid participant-prefixed peer.speed and peer.app_time_max_us', () => {
  assert.deepEqual([...WALL_CLOCK_VARIABLES], ['peer.speed', 'peer.app_time_max_us']);
  // Valid participant prefixes (matched identically in tests/control_server/test_timeline_unit.py)
  for (const validWall of [
    'Engine.peer.speed',
    'Dashboard.peer.app_time_max_us',
    'Engine ECU.peer.speed',
    'Engine ECU.peer.app_time_max_us',
    'Engine\u00a0ECU.peer.speed',
    'エンジン ECU.peer.speed',
    'エンジン.peer.app_time_max_us',
    'Engine\u{1f697}.peer.speed',
    ' Engine .peer.speed',
    ' SimulationController.peer.speed',
    '\ufeffEngine.peer.speed',
    'A\u0085B.peer.speed',
    'A\u3000B.peer.app_time_max_us',
  ]) {
    assert.equal(isWallClockVariable(validWall), true, JSON.stringify(validWall));
  }
  for (const nonWall of [
    '',
    'peer.speed',
    'peer.app_time_max_us',
    '.peer.speed',
    '.peer.app_time_max_us',
    ' .peer.speed',
    '   .peer.speed',
    '\u0085.peer.speed',
    '\ufeff.peer.speed',
    '\u3000.peer.speed',
    '\u2000\u200a.peer.speed',
    '\u00a0\u1680\u2028\u2029\u202f\u205f.peer.speed',
    '\x00.peer.speed',
    'Engine\x00.peer.speed',
    'Engine\x1b.peer.speed',
    'Engine\n.peer.speed',
    'Engine\tECU.peer.speed',
    'Engine\r.peer.speed',
    'Engine\x1f.peer.speed',
    '\x7f.peer.speed',
    'Engine\x7f.peer.speed',
    '\ud800.peer.speed',
    'Engine\ud800.peer.speed',
    'Engine\udfff.peer.speed',
    'Engine\udc00\ud800.peer.speed',
    '-Engine.peer.speed',
    '-.peer.speed',
    'SimulationController.peer.speed',
    'SimulationController.peer.app_time_max_us',
    'A.B.peer.speed',
    'Engine ECU.sub.peer.speed',
    'Engine.my_peer.speed',
    'Engine.peer.speed2',
    'Engine.peer.speed_extra',
    'Engine.peer.steps',
    'Engine.ecu.connected',
    'Engine.j1939.pgn',
    'Engine.j1939.CAN1.frames_sent',
    'Engine.can.CAN1.frames_sent',
    'Engine.lin.LIN1.frames_sent',
    'Engine.eth.ETH1.frames_sent',
    'Engine.engine.speed',
  ]) {
    assert.equal(isWallClockVariable(nonWall), false, JSON.stringify(nonWall));
  }
  for (const badType of [
    null,
    undefined,
    123,
    ['Engine.peer.speed'],
    { name: 'Engine.peer.speed' },
  ]) {
    assert.throws(() => isWallClockVariable(badType), TypeError);
  }
});

test('diffTimelines excludes spaced-participant wall-clock vars by default while keeping deterministic targets', () => {
  function makeRecord(speed, appTimeMaxUs, steps = 10, pressure = 160) {
    return minimalTimeline({
      vehicle_sil_timeline: 3,
      recorded_to_ms: 100,
      scenario: null,
      variables: [
        {
          name: 'Engine ECU.pressure',
          type: 'real',
          recorded: true,
          written: false,
          watched: false,
        },
        {
          name: 'Engine ECU.peer.steps',
          type: 'integer',
          recorded: true,
          written: false,
          watched: false,
        },
        {
          name: 'Engine ECU.peer.speed',
          type: 'real',
          recorded: true,
          written: false,
          watched: false,
        },
        {
          name: 'Engine ECU.peer.app_time_max_us',
          type: 'real',
          recorded: true,
          written: false,
          watched: false,
        },
      ],
      series: [
        {
          variable: 'Engine ECU.pressure',
          source: 'sampled',
          encoding: 'changes',
          points: [
            [0, pressure],
            [100, pressure],
          ],
        },
        {
          variable: 'Engine ECU.peer.steps',
          source: 'sampled',
          encoding: 'changes',
          points: [
            [0, 1],
            [100, steps],
          ],
        },
        {
          variable: 'Engine ECU.peer.speed',
          source: 'sampled',
          encoding: 'changes',
          points: [
            [0, 1.0],
            [100, speed],
          ],
        },
        {
          variable: 'Engine ECU.peer.app_time_max_us',
          source: 'sampled',
          encoding: 'changes',
          points: [
            [0, 10.0],
            [100, appTimeMaxUs],
          ],
        },
      ],
    });
  }

  const docA = makeRecord(1.5, 20.0);
  const docBWall = makeRecord(8.5, 95.0);
  const docBSteps = makeRecord(8.5, 95.0, 11);

  // Verify deterministic comparison targets remain present and populated (non-vacuous comparison)
  // and zero-order hold across an empty interior interval [20, 40] remains intact.
  for (const doc of [docA, docBWall]) {
    const parsed = readTimeline(doc);
    assert.equal(parsed.error, undefined, parsed.error);
    const model = buildModel(parsed.timeline);
    assert.ok(model.byName.has('Engine ECU.pressure'));
    assert.ok(model.byName.has('Engine ECU.peer.steps'));
    const pressure = model.byName.get('Engine ECU.pressure');
    assert.ok(pressure?.sampled);
    assert.deepEqual(valueAt(pressure.sampled, 30, model.recordedTo), { value: 160 });
    assert.deepEqual(valueAt(pressure.sampled, 50, model.recordedTo), { value: 160 });
  }

  // 1. Wall-clock-only differences on a participant with internal space are excluded by default.
  const wallOnly = diffTimelines(docA, docBWall);
  assert.equal(wallOnly.identical, true);
  assert.equal(wallOnly.variables.total, 0);
  assert.deepEqual(wallOnly.addedVariables, []);
  assert.deepEqual(wallOnly.removedVariables, []);

  // 2. Deterministic peer.steps divergence on the same spaced participant is still reported alone.
  const stepsDiff = diffTimelines(docA, docBSteps);
  assert.equal(stepsDiff.identical, false);
  assert.equal(stepsDiff.variables.total, 1);
  assert.equal(stepsDiff.variables.items[0].variable, 'Engine ECU.peer.steps');

  // 3. Disabling default exclusion reports both wall-clock metrics.
  const noExclude = diffTimelines(docA, docBWall, { excludeWallClock: false });
  assert.equal(noExclude.identical, false);
  assert.equal(noExclude.variables.total, 2);
  assert.deepEqual(noExclude.variables.items.map((x) => x.variable).sort(), [
    'Engine ECU.peer.app_time_max_us',
    'Engine ECU.peer.speed',
  ]);
});

test('diffTimelines compares v2-vs-v3 identically, excludes wall-clock vars by default, and preserves deterministic builtins', () => {
  const v2 = minimalTimeline({
    vehicle_sil_timeline: 2,
    recorded_to_ms: 200,
    scenario: { file: 's.yaml', name: 'det', status: 'failed', over_at_ms: 100, end_ms: 200 },
    variables: [
      { name: 'E.level', type: 'integer', written: false, watched: true },
      { name: 'E.peer.speed', type: 'real', recorded: true, written: false, watched: false },
      {
        name: 'E.peer.app_time_max_us',
        type: 'real',
        recorded: true,
        written: false,
        watched: false,
      },
      { name: 'E.peer.steps', type: 'integer', recorded: true, written: false, watched: false },
      { name: 'E.ecu.connected', type: 'bool', recorded: true, written: false, watched: false },
      {
        name: 'E.can.CAN0.frames_sent',
        type: 'integer',
        recorded: true,
        written: false,
        watched: false,
      },
    ],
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
            { variable: 'E.level', compare: [{ op: 'eq', value: 10, tolerance: null }] },
          ],
        },
        failed: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [{ condition: 0, value: 9, sample_ms: 100 }],
          writes: [],
          write: null,
        },
      },
    ],
    series: [
      {
        variable: 'E.level',
        source: 'sampled',
        points: [
          [0, 9],
          [100, 9],
        ],
      },
      {
        variable: 'E.peer.speed',
        source: 'sampled',
        points: [
          [0, 1.2],
          [100, 3.4],
        ],
      },
      {
        variable: 'E.peer.app_time_max_us',
        source: 'sampled',
        points: [
          [0, 10],
          [100, 20],
        ],
      },
      {
        variable: 'E.peer.steps',
        source: 'sampled',
        points: [
          [0, 1],
          [100, 10],
        ],
      },
      {
        variable: 'E.ecu.connected',
        source: 'sampled',
        points: [
          [0, true],
          [100, true],
        ],
      },
      {
        variable: 'E.can.CAN0.frames_sent',
        source: 'sampled',
        points: [
          [0, 0],
          [100, 5],
        ],
      },
    ],
    faults: [
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'CAN0',
        participant: 'E',
        direction: 'tx',
        requested_start_ms: 10,
        requested_end_ms: 50,
        effective_start_ms: 10,
        effective_end_ms: 50,
        end_reason: 'scheduled_end',
        drop_counts: { tx_canceled: 1, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 1,
        placement: 'ecu_gate',
        network: 'LIN0',
        participant: 'E',
        direction: 'rx',
        requested_start_ms: 60,
        requested_end_ms: 90,
        effective_start_ms: 60,
        effective_end_ms: 90,
        end_reason: 'cleared',
        drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
        matched_controllers: 1,
      },
    ],
  });

  const v3 = globalThis.structuredClone(v2);
  v3.vehicle_sil_timeline = 3;
  v3.steps[0].failure = {
    at_ms: 100,
    code: 'scenario-failed',
    conditions: [
      {
        condition: 0,
        variable: 'E.level',
        expected: [{ op: 'eq', value: 10, tolerance: null }],
        actual: 9,
        sample_ms: 100,
      },
    ],
    writes: [],
    write: null,
  };
  delete v3.steps[0].failed;
  // Wall-clock values differ wildly between runs
  v3.series[1].points = [
    [0, 88.0],
    [100, 145.5],
  ];
  v3.series[2].points = [
    [0, 500],
    [100, 999],
  ];
  v3.faults[0].network_kind = 'can';
  v3.faults[1].network_kind = 'lin';

  // v2 vs v3 (including JSON string input) is identical: wall-clock excluded and v2 ecu_gate null networkKind matches 'lin'
  const mixed = diffTimelines(JSON.stringify(v2), v3);
  assert.equal(mixed.identical, true);
  assert.equal(mixed.variables.total, 0);
  assert.equal(mixed.faults.total, 0);

  // excludeWallClock: false catches peer.speed and peer.app_time_max_us differences
  const withWall = diffTimelines(v2, v3, { excludeWallClock: false });
  assert.equal(withWall.identical, false);
  assert.deepEqual(withWall.variables.items.map((x) => x.variable).sort(), [
    'E.peer.app_time_max_us',
    'E.peer.speed',
  ]);

  // Deterministic builtin change (can.CAN0.frames_sent) IS detected
  const v3CanDiff = globalThis.structuredClone(v3);
  v3CanDiff.series[5].points = [
    [0, 0],
    [100, 6],
  ];
  const canDiff = diffTimelines(v3, v3CanDiff);
  assert.equal(canDiff.identical, false);
  assert.equal(canDiff.variables.items[0].variable, 'E.can.CAN0.frames_sent');
  assert.equal(canDiff.variables.items[0].firstDivergenceMs, 100);

  // v3 vs v3 network_kind mismatch IS detected (NOT skipped when both sides are known)
  const v3Eth = globalThis.structuredClone(v3);
  v3Eth.faults[1].network_kind = 'ethernet';
  const kindDiff = diffTimelines(v3, v3Eth);
  assert.equal(kindDiff.identical, false);
  assert.equal(kindDiff.faults.total, 2);
  assert.equal(kindDiff.faults.onlyBefore[0].networkKind, 'lin');
  assert.equal(kindDiff.faults.onlyAfter[0].networkKind, 'ethernet');
});

test('diffTimelines supports atol/rtol, sampled last_ms horizon, dropped gaps, events, and CAN frames', () => {
  const base = minimalTimeline({
    recorded_to_ms: 200,
    variables: [{ name: 'E.x', type: 'real', recorded: true, written: false, watched: false }],
    series: [
      {
        variable: 'E.x',
        source: 'sampled',
        last_ms: 200,
        points: [
          [0, 100.0],
          [100, 200.0],
        ],
      },
    ],
    events: [{ at_ms: 10, participant: 'E', level: 'info', text: 'boot' }],
    can_frames: [{ at_ms: 20, network: 'CAN0', id: 0x123, extended: false, dlc: 2, data: '0102' }],
  });

  const drift = globalThis.structuredClone(base);
  drift.series[0].points = [
    [0, 100.0],
    [100, 201.0],
  ];
  assert.equal(diffTimelines(base, drift, { atol: 1e-9, rtol: 0 }).identical, false);
  assert.equal(diffTimelines(base, drift, { atol: 0, rtol: 0.01 }).identical, true);

  // Early sampled last_ms horizon diverges strictly after 100 ms
  const early = globalThis.structuredClone(base);
  early.series[0].last_ms = 100;
  const horizonDiff = diffTimelines(base, early);
  assert.equal(horizonDiff.identical, false);
  assert.ok(horizonDiff.variables.items[0].firstDivergenceMs > 100);
  assert.equal(horizonDiff.variables.items[0].beforeAtFirst, 200.0);
  assert.equal(horizonDiff.variables.items[0].afterAtFirst, null);

  // Dropped gap creates divergence at dropped_from_ms
  const gapped = globalThis.structuredClone(base);
  gapped.limits.dropped = [
    { variable: 'E.x', source: 'sampled', dropped: 5, dropped_from_ms: 50, dropped_before_ms: 90 },
  ];
  const gapDiff = diffTimelines(base, gapped);
  assert.equal(gapDiff.identical, false);
  assert.equal(gapDiff.variables.items[0].firstDivergenceMs, 50);

  // Events and CAN frames diffs
  const changedIo = globalThis.structuredClone(base);
  changedIo.events.push({ at_ms: 30, participant: 'E', level: 'warn', text: 'late' });
  changedIo.can_frames.push({
    at_ms: 40,
    network: 'CAN0',
    id: 0x124,
    extended: false,
    dlc: 1,
    data: 'FF',
  });
  const ioDiff = diffTimelines(base, changedIo);
  assert.equal(ioDiff.identical, false);
  assert.equal(ioDiff.events.totalAfter, 1);
  assert.equal(ioDiff.can.totalAfter, 1);
});

test('diffTimelines matches Python Timeline.end_ms when recorded_to_ms is null (last_ms, unapplied writes, steps)', () => {
  // 1. Differing last_ms on sampled series with recorded_to_ms: null does not shift end_ms.
  const nullRecA = minimalTimeline({
    recorded_to_ms: null,
    variables: [{ name: 'E.x', type: 'real', recorded: true, written: false, watched: false }],
    series: [{ variable: 'E.x', source: 'sampled', last_ms: 100, points: [[0, 100]] }],
  });
  const nullRecB = globalThis.structuredClone(nullRecA);
  nullRecB.series[0].last_ms = 200;
  const lastMsDiff = diffTimelines(nullRecA, nullRecB);
  assert.equal(lastMsDiff.identical, true);
  assert.equal(lastMsDiff.commonEndMs, 0);
  assert.equal(lastMsDiff.endTimeDiffMs, 0);

  // 2. Unapplied writes beyond not_applied_from still contribute s.times[last] to end_ms (matching Python s.times[-1]).
  const unappliedA = minimalTimeline({
    recorded_to_ms: null,
    variables: [{ name: 'E.cmd', type: 'integer', written: true, watched: false }],
    series: [
      {
        variable: 'E.cmd',
        source: 'written',
        not_applied_from: 1,
        points: [
          [0, 1],
          [50, 2],
        ],
      },
    ],
  });
  const unappliedB = globalThis.structuredClone(unappliedA);
  unappliedB.series[0].points = [
    [0, 1],
    [80, 2],
  ];
  const unappliedDiff = diffTimelines(unappliedA, unappliedB);
  assert.equal(unappliedDiff.identical, false);
  assert.equal(unappliedDiff.commonEndMs, 50);
  assert.equal(unappliedDiff.endTimeDiffMs, 30);

  // 3. Steps timestamps do not affect end_ms when recorded_to_ms is null, while events/can_frames do.
  const stepOnlyA = minimalTimeline({
    recorded_to_ms: null,
    steps: [{ index: 1, kind: 'set', status: 'passed', start_ms: 0, at_ms: 0, end_ms: 90 }],
  });
  const stepOnlyB = minimalTimeline({
    recorded_to_ms: null,
    steps: [{ index: 1, kind: 'set', status: 'passed', start_ms: 0, at_ms: 0, end_ms: 120 }],
  });
  const stepDiff = diffTimelines(stepOnlyA, stepOnlyB);
  assert.equal(stepDiff.identical, true);
  assert.equal(stepDiff.commonEndMs, 0);
  assert.equal(stepDiff.endTimeDiffMs, 0);

  const evA = minimalTimeline({
    recorded_to_ms: null,
    events: [{ at_ms: 40, participant: 'E', level: 'info', text: 'ok' }],
  });
  const evB = minimalTimeline({
    recorded_to_ms: null,
    events: [{ at_ms: 40, participant: 'E', level: 'info', text: 'ok' }],
  });
  const evDiff = diffTimelines(evA, evB);
  assert.equal(evDiff.identical, true);
  assert.equal(evDiff.commonEndMs, 40);

  // 4. Series availability timestamps extend end_ms when recorded_to_ms is null.
  const avA = minimalTimeline({
    recorded_to_ms: null,
    variables: [{ name: 'E.x', type: 'real', recorded: true, written: false, watched: false }],
    series: [
      {
        variable: 'E.x',
        source: 'sampled',
        points: [[0, 0]],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 20, state: 'active' },
        ],
      },
    ],
  });
  const avB = minimalTimeline({
    recorded_to_ms: null,
    variables: [{ name: 'E.x', type: 'real', recorded: true, written: false, watched: false }],
    series: [
      {
        variable: 'E.x',
        source: 'sampled',
        points: [[0, 0]],
        availability: [
          { at_ms: 0, state: 'unknown' },
          { at_ms: 40, state: 'active' },
        ],
      },
    ],
  });
  const avDiff = diffTimelines(avA, avB);
  assert.equal(avDiff.identical, false);
  assert.equal(avDiff.commonEndMs, 20);
  assert.equal(avDiff.endTimeDiffMs, 20);
  assert.equal(avDiff.availability.total, 1);
  assert.equal(avDiff.availability.items[0].firstDivergenceMs, 20);
});

test('diffTimelines distinguishes events[].generation (Gen 1 vs Gen 2, attributed vs unattributed) and sorts matching Python', () => {
  const makeV4Ev = (events) =>
    minimalTimeline({
      vehicle_sil_timeline: 4,
      recorded_to_ms: 100,
      events,
    });

  // 1. Identical (at_ms, participant, level, text) with Gen 1 vs Gen 2 -> NOT identical
  const gen1 = makeV4Ev([
    { at_ms: 25, participant: 'Engine', generation: 1, level: 'info', text: 'ready' },
  ]);
  const gen2 = makeV4Ev([
    { at_ms: 25, participant: 'Engine', generation: 2, level: 'info', text: 'ready' },
  ]);
  const diffGen = diffTimelines(gen1, gen2);
  assert.equal(diffGen.identical, false);
  assert.equal(diffGen.events.totalBefore, 1);
  assert.equal(diffGen.events.totalAfter, 1);
  assert.deepEqual(diffGen.events.onlyBefore, [
    { atMs: 25, participant: 'Engine', generation: 1, level: 'info', text: 'ready' },
  ]);
  assert.deepEqual(diffGen.events.onlyAfter, [
    { atMs: 25, participant: 'Engine', generation: 2, level: 'info', text: 'ready' },
  ]);
  assert.equal(earliestDivergenceMs(diffGen), 25);

  // 2. Identical (at_ms, participant, generation, level, text) -> identical
  assert.equal(diffTimelines(gen1, globalThis.structuredClone(gen1)).identical, true);

  // 3. Attributed (Gen 1) vs legacy/unattributed (undefined) -> NOT identical; generation omitted when absent
  const unattributed = makeV4Ev([
    { at_ms: 25, participant: 'Engine', level: 'info', text: 'ready' },
  ]);
  const diffAttr = diffTimelines(unattributed, gen1);
  assert.equal(diffAttr.identical, false);
  assert.equal(diffAttr.events.totalBefore, 1);
  assert.equal(diffAttr.events.totalAfter, 1);
  assert.equal('generation' in diffAttr.events.onlyBefore[0], false);
  assert.equal(diffAttr.events.onlyAfter[0].generation, 1);

  // 4. Same-generation reconnect (two Gen 1 events) vs restart (Gen 1 + Gen 2) -> distinguished
  const reconnect = makeV4Ev([
    { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'online' },
    { at_ms: 80, participant: 'Engine', generation: 1, level: 'info', text: 'online' },
  ]);
  const restart = makeV4Ev([
    { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'online' },
    { at_ms: 80, participant: 'Engine', generation: 2, level: 'info', text: 'online' },
  ]);
  const recVsRest = diffTimelines(reconnect, restart);
  assert.equal(recVsRest.identical, false);
  assert.deepEqual(recVsRest.events.onlyBefore, [
    { atMs: 80, participant: 'Engine', generation: 1, level: 'info', text: 'online' },
  ]);
  assert.deepEqual(recVsRest.events.onlyAfter, [
    { atMs: 80, participant: 'Engine', generation: 2, level: 'info', text: 'online' },
  ]);
  assert.equal(earliestDivergenceMs(recVsRest), 80);

  // 5. Sort order matches Python (at_ms, participant, generation ?? 0, level, text)
  const unsorted = makeV4Ev([
    { at_ms: 40, participant: 'Engine', generation: 2, level: 'error', text: 'a' },
    { at_ms: 40, participant: 'Engine', level: 'warning', text: 'z' },
    { at_ms: 40, participant: 'Engine', generation: 1, level: 'info', text: 'm' },
  ]);
  const empty = makeV4Ev([]);
  const sortDiff = diffTimelines(empty, unsorted);
  assert.equal(sortDiff.identical, false);
  assert.deepEqual(
    sortDiff.events.onlyAfter.map((e) => [e.generation, e.level, e.text]),
    [
      [undefined, 'warning', 'z'],
      [1, 'info', 'm'],
      [2, 'error', 'a'],
    ],
  );
  assert.equal('generation' in sortDiff.events.onlyAfter[0], false);
});

test('diffTimelines distinguishes events[].generation_reset, sorts deterministically, preserves unaffected peer, and validates input', () => {
  const makeV4Ev = (events) =>
    minimalTimeline({
      vehicle_sil_timeline: 4,
      recorded_to_ms: 100,
      events,
    });

  // 1. Before removal (gen 1, reset omitted) vs after removal (gen 1, reset 1) -> NOT identical
  const beforeReset = makeV4Ev([
    { at_ms: 30, participant: 'TempA', generation: 1, level: 'info', text: 'joined' },
  ]);
  const afterReset = makeV4Ev([
    {
      at_ms: 30,
      participant: 'TempA',
      generation: 1,
      generation_reset: 1,
      level: 'info',
      text: 'joined',
    },
  ]);
  const resetDiff = diffTimelines(beforeReset, afterReset);
  assert.equal(resetDiff.identical, false);
  assert.equal(resetDiff.events.totalBefore, 1);
  assert.equal(resetDiff.events.totalAfter, 1);
  assert.equal('generationReset' in resetDiff.events.onlyBefore[0], false);
  assert.deepEqual(resetDiff.events.onlyBefore, [
    { atMs: 30, participant: 'TempA', generation: 1, level: 'info', text: 'joined' },
  ]);
  assert.deepEqual(resetDiff.events.onlyAfter, [
    {
      atMs: 30,
      participant: 'TempA',
      generation: 1,
      generationReset: 1,
      level: 'info',
      text: 'joined',
    },
  ]);
  assert.equal(earliestDivergenceMs(resetDiff), 30);

  // 2. Identical (including generation_reset) -> identical
  assert.equal(diffTimelines(afterReset, globalThis.structuredClone(afterReset)).identical, true);

  // 3. First-time peer B (gen 1, reset omitted) is unaffected by A removal -> 0 diff when filtered to B
  const withAWithoutReset = makeV4Ev([
    { at_ms: 10, participant: 'TempA', generation: 1, level: 'info', text: 'joined' },
    { at_ms: 20, participant: 'TempB', generation: 1, level: 'info', text: 'joined' },
  ]);
  const withAAfterReset = makeV4Ev([
    {
      at_ms: 10,
      participant: 'TempA',
      generation: 1,
      generation_reset: 1,
      level: 'info',
      text: 'joined',
    },
    { at_ms: 20, participant: 'TempB', generation: 1, level: 'info', text: 'joined' },
  ]);
  const diffB = diffTimelines(withAWithoutReset, withAAfterReset, { participants: ['TempB'] });
  assert.equal(diffB.identical, true);
  assert.equal(diffB.events.total, 0);

  // 4. Deterministic sort order: (atMs, participant, generation ?? 0, generationReset ?? 0, level, text)
  const unsorted = makeV4Ev([
    { at_ms: 40, participant: 'TempA', generation: 2, level: 'error', text: 'a' },
    {
      at_ms: 40,
      participant: 'TempA',
      generation: 1,
      generation_reset: 2,
      level: 'info',
      text: 'r2',
    },
    { at_ms: 40, participant: 'TempA', level: 'warning', text: 'none' },
    { at_ms: 40, participant: 'TempA', generation: 1, level: 'info', text: 'r0' },
    {
      at_ms: 40,
      participant: 'TempA',
      generation: 1,
      generation_reset: 1,
      level: 'info',
      text: 'r1',
    },
  ]);
  const sortDiff = diffTimelines(makeV4Ev([]), unsorted);
  assert.equal(sortDiff.identical, false);
  assert.deepEqual(
    sortDiff.events.onlyAfter.map((e) => [e.generation, e.generationReset, e.text]),
    [
      [undefined, undefined, 'none'],
      [1, undefined, 'r0'],
      [1, 1, 'r1'],
      [1, 2, 'r2'],
      [2, undefined, 'a'],
    ],
  );
  assert.equal('generationReset' in sortDiff.events.onlyAfter[0], false);
  assert.equal('generationReset' in sortDiff.events.onlyAfter[1], false);

  // 5. diffTimelines rejects generation_reset without generation and rejects 2^53
  const missingGen = makeV4Ev([
    { at_ms: 10, participant: 'TempA', generation_reset: 1, level: 'info', text: 'bad' },
  ]);
  const overSafe = makeV4Ev([
    {
      at_ms: 10,
      participant: 'TempA',
      generation: 1,
      generation_reset: Number.MAX_SAFE_INTEGER + 1,
      level: 'info',
      text: 'over',
    },
  ]);
  assert.throws(() => diffTimelines(missingGen, makeV4Ev([])), /events\[0\]\.generation_reset/);
  assert.throws(() => diffTimelines(makeV4Ev([]), overSafe), /events\[0\]\.generation_reset/);
});

test('diffTimelines preserves counts and times for repeated ECU events', () => {
  const stop = { at_ms: 25, participant: 'Engine', level: 'info', text: 'stop confirmed' };
  const start = { ...stop, text: 'start confirmed' };
  const run = (events) => minimalTimeline({ vehicle_sil_timeline: 4, events });
  const before = run([stop, start, stop]);
  assert.equal(diffTimelines(before, before).identical, true);
  const diff = diffTimelines(before, run([stop, start, { ...stop, at_ms: 30 }]));
  assert.equal(diff.identical, false);
  assert.equal(earliestDivergenceMs(diff), 25);
  assert.deepEqual(diff.events.onlyBefore, [
    { atMs: 25, participant: 'Engine', level: 'info', text: 'stop confirmed' },
  ]);
  assert.deepEqual(diff.events.onlyAfter, [{ ...diff.events.onlyBefore[0], atMs: 30 }]);
});
