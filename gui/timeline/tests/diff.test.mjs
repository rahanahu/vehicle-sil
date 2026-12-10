import assert from 'node:assert/strict';
import test from 'node:test';
import { WALL_CLOCK_VARIABLES, diffTimelines, isWallClockVariable } from '../src/diff.ts';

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

test('isWallClockVariable matches only participant-prefixed peer.speed and peer.app_time_max_us', () => {
  assert.deepEqual([...WALL_CLOCK_VARIABLES], ['peer.speed', 'peer.app_time_max_us']);
  assert.equal(isWallClockVariable('Engine.peer.speed'), true);
  assert.equal(isWallClockVariable('Dashboard.peer.app_time_max_us'), true);
  for (const nonWall of [
    'peer.speed',
    'peer.app_time_max_us',
    '.peer.speed',
    ' .peer.speed',
    'Engine\0.peer.speed',
    'Engine.my_peer.speed',
    'Engine.peer.speed_extra',
    'Engine.peer.steps',
    'Engine.ecu.connected',
    'Engine.j1939.CAN1.frames_sent',
    'Engine.can.CAN1.frames_sent',
    'Engine.lin.LIN1.frames_sent',
    'Engine.eth.ETH1.frames_sent',
    'Engine.engine.speed',
  ]) {
    assert.equal(isWallClockVariable(nonWall), false, nonWall);
  }
  assert.throws(() => isWallClockVariable(123), TypeError);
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
