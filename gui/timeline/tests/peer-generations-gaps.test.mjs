import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activeBandSlice, expectedAt, rhsSampleSegments } from '../src/bands.ts';
import { diffTimelines, earliestDivergenceMs } from '../src/diff.ts';
import { decimate, holdSegments, makeScale, mergeEqual, valueAt } from '../src/layout.ts';
import { buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';
import { FORMAT, SUPPORTED_FORMATS } from '../src/types.ts';
import {
  REPO_ROOT,
  TIMELINE_DIR,
  findNodes,
  flush,
  makeDynamicTimeline,
  makeSeries,
  makeStep,
  makeVariable,
  mount,
  withMockDom,
} from './support.mjs';

const fromWeb = createRequire(path.join(REPO_ROOT, 'gui', 'web', 'package.json'));

function makeV4Timeline(overrides = {}) {
  return makeDynamicTimeline({
    vehicle_sil_timeline: 4,
    scenario: null,
    recorded_to_ms: 100,
    variables: [makeVariable('Engine.speed', { unit: 'rpm', min: 0, max: 6000, recorded: true })],
    steps: [],
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 42],
          [80, 42],
        ],
        {
          last_ms: 100,
          gaps: [
            {
              after_ms: 30,
              before_ms: 80,
              kind: 'generation_changed',
              from_generation: 1,
              to_generation: 2,
            },
          ],
        },
      ),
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
        first_step_ms: 80,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
    ...overrides,
  });
}

test('v2/v3/v4 format support, explicit format 1/5 rejection, v2/v3 v4-field rejection, and lossless canonical v4 round-trip', () => {
  assert.equal(FORMAT, 4);
  assert.deepEqual([...SUPPORTED_FORMATS], [2, 3, 4]);

  const legacyBase = makeDynamicTimeline({
    scenario: null,
    recorded_to_ms: 100,
    variables: [makeVariable('Engine.speed', { unit: 'rpm', min: 0, max: 6000, recorded: true })],
    steps: [],
    series: [makeSeries('Engine.speed', 'sampled', [[0, 42]], { last_ms: 100 })],
  });
  for (const fmt of [2, 3, 4]) {
    const input = { ...legacyBase, vehicle_sil_timeline: fmt };
    const res = readTimeline(input);
    assert.equal(res.error, undefined, `format ${fmt}: ${res.error}`);
    assert.equal(res.timeline.vehicle_sil_timeline, 4);
    assert.equal(input.vehicle_sil_timeline, fmt, 'input must not be mutated');
  }

  const v4 = makeV4Timeline();
  for (const badFmt of [0, 1, 5, 4.5, '4', null]) {
    const res = readTimeline({ ...v4, vehicle_sil_timeline: badFmt }, 'bad.timeline.json');
    assert.equal(res.timeline, undefined);
    assert.match(res.error ?? '', /reads format 2 \/ 3 \/ 4 only/);
  }

  // v4-only peer_generations and series[].gaps MUST be rejected on format 2 and 3 (even when empty).
  for (const oldFmt of [2, 3]) {
    const withPg = {
      ...legacyBase,
      vehicle_sil_timeline: oldFmt,
      peer_generations: v4.peer_generations,
    };
    const pgRes = readTimeline(withPg, 'old.timeline.json');
    assert.equal(pgRes.timeline, undefined);
    assert.match(pgRes.error ?? '', /"peer_generations"/);

    const withEmptyPg = { ...legacyBase, vehicle_sil_timeline: oldFmt, peer_generations: [] };
    const emptyPgRes = readTimeline(withEmptyPg, 'old.timeline.json');
    assert.equal(emptyPgRes.timeline, undefined);
    assert.match(emptyPgRes.error ?? '', /"peer_generations"/);

    const withGaps = {
      ...legacyBase,
      vehicle_sil_timeline: oldFmt,
      series: [
        makeSeries('Engine.speed', 'sampled', [[0, 42]], {
          last_ms: 100,
          gaps: v4.series[0].gaps,
        }),
      ],
    };
    const gapsRes = readTimeline(withGaps, 'old.timeline.json');
    assert.equal(gapsRes.timeline, undefined);
    assert.match(gapsRes.error ?? '', /"series\[0\]\.gaps"/);

    const withEmptyGaps = {
      ...legacyBase,
      vehicle_sil_timeline: oldFmt,
      series: [
        makeSeries('Engine.speed', 'sampled', [[0, 42]], {
          last_ms: 100,
          gaps: [],
        }),
      ],
    };
    const emptyGapsRes = readTimeline(withEmptyGaps, 'old.timeline.json');
    assert.equal(emptyGapsRes.timeline, undefined);
    assert.match(emptyGapsRes.error ?? '', /"series\[0\]\.gaps"/);

    // v4-only events[].generation MUST be rejected on format 2 and 3.
    for (const badGen of [1, null, undefined]) {
      const withEventGen = {
        ...legacyBase,
        vehicle_sil_timeline: oldFmt,
        events: [
          { at_ms: 10, participant: 'Engine', generation: badGen, level: 'info', text: 'boot' },
        ],
      };
      const evGenRes = readTimeline(withEventGen, 'old.timeline.json');
      assert.equal(evGenRes.timeline, undefined);
      assert.match(evGenRes.error ?? '', /"events\[0\]\.generation"/);
      assert.throws(() => diffTimelines(withEventGen, v4), /events\[0\]\.generation/);
    }

    // v4-only events[].generation_reset MUST be rejected on format 2 and 3 (both with and without generation).
    const withEventResetOnly = {
      ...legacyBase,
      vehicle_sil_timeline: oldFmt,
      events: [
        { at_ms: 10, participant: 'Engine', generation_reset: 1, level: 'info', text: 'boot' },
      ],
    };
    const evResetOnlyRes = readTimeline(withEventResetOnly, 'old.timeline.json');
    assert.equal(evResetOnlyRes.timeline, undefined);
    assert.match(evResetOnlyRes.error ?? '', /"events\[0\]\.generation_reset"/);
    assert.throws(() => diffTimelines(withEventResetOnly, v4), /events\[0\]\.generation_reset/);
    const withEventGenAndReset = {
      ...legacyBase,
      vehicle_sil_timeline: oldFmt,
      events: [
        {
          at_ms: 10,
          participant: 'Engine',
          generation: 1,
          generation_reset: 1,
          level: 'info',
          text: 'boot',
        },
      ],
    };
    const evGenAndResetRes = readTimeline(withEventGenAndReset, 'old.timeline.json');
    assert.equal(evGenAndResetRes.timeline, undefined);
    assert.match(evGenAndResetRes.error ?? '', /"events\[0\]\.generation"/);
    assert.throws(() => diffTimelines(withEventGenAndReset, v4), /events\[0\]\.generation/);

    assert.throws(() => diffTimelines(withPg, v4), /peer_generations/);
    assert.throws(() => diffTimelines(withGaps, v4), /series\[0\]\.gaps/);
  }

  // Round-trip through JSON preserves v4, peer_generations, and series[].gaps without loss or downgrade.
  const first = readTimeline(v4);
  assert.equal(first.error, undefined);
  assert.equal(first.timeline.vehicle_sil_timeline, 4);
  const second = readTimeline(JSON.stringify(first.timeline));
  assert.equal(second.error, undefined);
  assert.equal(second.timeline.vehicle_sil_timeline, 4);
  assert.deepEqual(second.timeline.peer_generations, v4.peer_generations);
  assert.deepEqual(second.timeline.series[0].gaps, v4.series[0].gaps);

  // -0 normalizes to +0 on peer_generations and series[].gaps.
  const negZero = makeV4Timeline({
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: -0,
        first_step_origin: 'zero',
        reconnects: -0,
      },
    ],
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: -0,
            before_ms: -0,
            kind: 'disconnected',
            from_generation: 1,
            to_generation: 1,
          },
        ],
      }),
    ],
  });
  const nzRes = readTimeline(negZero);
  assert.equal(nzRes.error, undefined);
  assert.equal(Object.is(nzRes.timeline.peer_generations[0].first_step_ms, 0), true);
  assert.equal(Object.is(nzRes.timeline.peer_generations[0].reconnects, 0), true);
  assert.equal(Object.is(nzRes.timeline.series[0].gaps[0].after_ms, 0), true);
  assert.equal(Object.is(nzRes.timeline.series[0].gaps[0].before_ms, 0), true);
});

test('reader strictly validates peer_generations[] and series[].gaps[] and exposes them on model without conflating limits.dropped', () => {
  const base = makeV4Timeline();

  // Valid model exposes peerGenerations and series.gaps separately from limits.dropped (v.gaps).
  const parsed = readTimeline(base);
  assert.equal(parsed.error, undefined);
  const m = buildModel(parsed.timeline);
  assert.deepEqual(m.peerGenerations, base.peer_generations);
  assert.deepEqual(m.dropped, []);
  const speed = m.byName.get('Engine.speed');
  assert.deepEqual(speed.gaps, {});
  assert.deepEqual(speed.sampled.gaps, base.series[0].gaps);

  // Malformed peer_generations cases
  const badPgCases = [
    { peer_generations: null },
    { peer_generations: 'bad' },
    { peer_generations: [123] },
    {
      peer_generations: [
        {
          participant: '',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 0,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1.5,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: -1,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: Number.NaN,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: Number.POSITIVE_INFINITY,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: '',
          reconnects: 0,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: -1,
        },
      ],
    },
    {
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0.5,
        },
      ],
    },
    // Duplicate (participant, generation)
    {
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
          generation: 1,
          first_step_ms: 10,
          first_step_origin: 'unknown',
          reconnects: 1,
        },
      ],
    },
  ];
  for (const override of badPgCases) {
    const res = readTimeline({ ...base, ...override });
    assert.equal(res.timeline, undefined, `expected reject for ${JSON.stringify(override)}`);
    assert.match(res.error ?? '', /peer_generations/);
  }

  // Malformed series[].gaps cases
  const withGap = (gaps) => ({
    ...base,
    series: [makeSeries('Engine.speed', 'sampled', [[0, 42]], { last_ms: 100, gaps })],
  });
  const badGapCases = [
    null,
    'bad',
    [42],
    [{ after_ms: -1, before_ms: 80, kind: 'disconnected', from_generation: 1, to_generation: 1 }],
    [
      {
        after_ms: Number.NaN,
        before_ms: 80,
        kind: 'disconnected',
        from_generation: 1,
        to_generation: 1,
      },
    ],
    [{ after_ms: 80, before_ms: 30, kind: 'disconnected', from_generation: 1, to_generation: 1 }],
    [
      {
        after_ms: 30,
        before_ms: Number.POSITIVE_INFINITY,
        kind: 'disconnected',
        from_generation: 1,
        to_generation: 1,
      },
    ],
    [{ after_ms: 30, before_ms: 80, kind: '', from_generation: 1, to_generation: 1 }],
    [{ after_ms: 30, before_ms: 80, kind: 'disconnected', from_generation: 0, to_generation: 1 }],
    [{ after_ms: 30, before_ms: 80, kind: 'disconnected', from_generation: 1.5, to_generation: 1 }],
    [{ after_ms: 30, before_ms: 80, kind: 'disconnected', from_generation: 1, to_generation: 0 }],
    [{ after_ms: 30, before_ms: 80, kind: 'disconnected', from_generation: 1, to_generation: 2.5 }],
    [{ after_ms: 30, before_ms: 80, kind: 'disconnected', from_generation: 1 }],
  ];
  for (const badGaps of badGapCases) {
    const res = readTimeline(withGap(badGaps));
    assert.equal(res.timeline, undefined, `expected reject for ${JSON.stringify(badGaps)}`);
    assert.match(res.error ?? '', /series\[0\]\.gaps/);
  }

  // Malformed events and events[].generation cases on v4
  for (const badEvents of ['bad', 123, {}]) {
    const res = readTimeline({ ...base, events: badEvents });
    assert.equal(
      res.timeline,
      undefined,
      `expected reject for events=${JSON.stringify(badEvents)}`,
    );
    assert.match(res.error ?? '', /"events"/);
  }
  for (const badItem of [null, 42, 'str', []]) {
    const res = readTimeline({ ...base, events: [badItem] });
    assert.equal(
      res.timeline,
      undefined,
      `expected reject for events[0]=${JSON.stringify(badItem)}`,
    );
    assert.match(res.error ?? '', /"events\[0\]"/);
  }
  for (const badGen of [
    null,
    undefined,
    0,
    -0,
    -1,
    1.5,
    '1',
    true,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const res = readTimeline({
      ...base,
      events: [
        { at_ms: 10, participant: 'Engine', generation: badGen, level: 'info', text: 'boot' },
      ],
    });
    assert.equal(
      res.timeline,
      undefined,
      `expected reject for events[0].generation=${String(badGen)}`,
    );
    assert.match(res.error ?? '', /"events\[0\]\.generation"/);
  }

  // events: null is tolerated without crashing
  const nullEventsRes = readTimeline({ ...base, events: null });
  assert.equal(nullEventsRes.error, undefined);

  // Valid v4 events[].generation preserves generation, omits key when absent, clones without mutating input, and round-trips losslessly
  const evInput = makeV4Timeline({
    events: [
      { at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'started' },
      { at_ms: 50, participant: 'Engine', level: 'warning', text: 'unattributed' },
      {
        at_ms: 80,
        participant: 'Engine',
        generation: Number.MAX_SAFE_INTEGER,
        level: 'info',
        text: 'restarted',
      },
    ],
  });
  const evParsed = readTimeline(evInput);
  assert.equal(evParsed.error, undefined);
  assert.notEqual(evParsed.timeline.events, evInput.events);
  assert.notEqual(evParsed.timeline.events[0], evInput.events[0]);
  assert.equal(evParsed.timeline.events[0].generation, 1);
  assert.equal('generation' in evParsed.timeline.events[1], false);
  assert.equal(evParsed.timeline.events[2].generation, Number.MAX_SAFE_INTEGER);
  evParsed.timeline.events[0].text = 'mutated';
  assert.equal(
    evInput.events[0].text,
    'started',
    'readTimeline must clone events without mutating input',
  );

  const evRoundTrip = readTimeline(JSON.stringify(evInput));
  assert.equal(evRoundTrip.error, undefined);
  assert.equal(evRoundTrip.timeline.events[0].generation, 1);
  assert.equal('generation' in evRoundTrip.timeline.events[1], false);
  assert.equal(evRoundTrip.timeline.events[2].generation, Number.MAX_SAFE_INTEGER);

  // Malformed events[].generation_reset cases on v4
  for (const badReset of [
    null,
    0,
    -0,
    -1,
    1.5,
    '1',
    true,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const res = readTimeline({
      ...base,
      events: [
        {
          at_ms: 10,
          participant: 'Engine',
          generation: 1,
          generation_reset: badReset,
          level: 'info',
          text: 'boot',
        },
      ],
    });
    assert.equal(
      res.timeline,
      undefined,
      `expected reject for events[0].generation_reset=${String(badReset)}`,
    );
    assert.match(res.error ?? '', /"events\[0\]\.generation_reset"/);
  }

  // events[].generation_reset requires valid generation on the same event
  const resetWithoutGenRes = readTimeline({
    ...base,
    events: [
      { at_ms: 10, participant: 'Engine', generation_reset: 1, level: 'info', text: 'boot' },
    ],
  });
  assert.equal(resetWithoutGenRes.timeline, undefined);
  assert.match(resetWithoutGenRes.error ?? '', /"events\[0\]\.generation_reset"/);

  // Valid v4 events[].generation_reset (1, JSON 1.0, MAX_SAFE_INTEGER) round-trips losslessly; absent/undefined omits key
  const resetInput = makeV4Timeline({
    events: [
      {
        at_ms: 10,
        participant: 'Engine',
        generation: 1,
        generation_reset: 1,
        level: 'info',
        text: 'rejoined',
      },
      { at_ms: 20, participant: 'Engine', generation: 1, level: 'info', text: 'initial' },
      {
        at_ms: 30,
        participant: 'Engine',
        generation: 1,
        generation_reset: undefined,
        level: 'info',
        text: 'explicit-undef',
      },
      {
        at_ms: 40,
        participant: 'Engine',
        generation: 1,
        generation_reset: Number.MAX_SAFE_INTEGER,
        level: 'info',
        text: 'max-safe',
      },
    ],
  });
  const resetParsed = readTimeline(resetInput);
  assert.equal(resetParsed.error, undefined);
  assert.equal(resetParsed.timeline.events[0].generation_reset, 1);
  assert.equal('generation_reset' in resetParsed.timeline.events[1], false);
  assert.equal('generation_reset' in resetParsed.timeline.events[2], false);
  assert.equal(resetParsed.timeline.events[3].generation_reset, Number.MAX_SAFE_INTEGER);

  const resetOutJson = JSON.stringify(resetParsed.timeline);
  assert.match(resetOutJson, /"generation_reset":1,/);
  assert.match(resetOutJson, /"generation_reset":9007199254740991,/);
  assert.doesNotMatch(resetOutJson, /"generation_reset":\d+\./);
  const resetRoundTrip = readTimeline(resetOutJson);
  assert.equal(resetRoundTrip.error, undefined);
  assert.equal(resetRoundTrip.timeline.events[0].generation_reset, 1);
  assert.equal('generation_reset' in resetRoundTrip.timeline.events[1], false);
  assert.equal('generation_reset' in resetRoundTrip.timeline.events[2], false);
  assert.equal(resetRoundTrip.timeline.events[3].generation_reset, Number.MAX_SAFE_INTEGER);

  // JSON 1.0 parses as JS 1 and is accepted on events[].generation_reset
  const resetFloatOneJson = JSON.stringify(
    makeV4Timeline({
      events: [
        {
          at_ms: 10,
          participant: 'Engine',
          generation: 1,
          generation_reset: 1,
          level: 'info',
          text: 'f1',
        },
      ],
    }),
  ).replaceAll('"generation_reset":1', '"generation_reset":1.0');
  const resetFloatOneRes = readTimeline(resetFloatOneJson);
  assert.equal(resetFloatOneRes.error, undefined);
  assert.equal(resetFloatOneRes.timeline.events[0].generation_reset, 1);
  assert.match(JSON.stringify(resetFloatOneRes.timeline), /"generation_reset":1,/);
});

test('same-time confirmations keep their recording order and repeated entries on reload', () => {
  const events = ['stop confirmed', 'start confirmed', 'start confirmed'].map((text) => ({
    at_ms: 80,
    participant: 'Engine',
    level: 'info',
    text,
  }));
  const input = makeV4Timeline({ events });
  const eventRead = readTimeline(input);
  assert.equal(eventRead.error, undefined);
  const saved = readTimeline(JSON.stringify(eventRead.timeline));
  assert.deepEqual(saved.timeline.events, events);
  assert.deepEqual(
    buildModel(saved.timeline).events.map((ev) => ev.text),
    events.map((ev) => ev.text),
  );
  eventRead.timeline.events[0].text = 'mutated';
  assert.equal(input.events[0].text, 'stop confirmed');
});

test('unregistered peer gen 1 rejoin ordering, safe-integer JSON round-trip, and per-layer numeric contracts', () => {
  const maxSafe = Number.MAX_SAFE_INTEGER; // 9007199254740991 (2^53 - 1)
  const aboveSafe = maxSafe + 1; // 9007199254740992 (2^53)

  // (a) Unregistered peer disconnect -> explicit ForgetPeer -> same-name gen 1 rejoin:
  // repeated gen 1 events (including identical entries) stay in array order without overwrite/drop.
  const rejoinEvents = [
    { at_ms: 10, participant: 'TempPeer', generation: 1, level: 'info', text: 'joined' },
    { at_ms: 20, participant: 'TempPeer', generation: 1, level: 'warning', text: 'disconnected' },
    { at_ms: 30, participant: 'TempPeer', generation: 1, level: 'info', text: 'joined' },
    { at_ms: 30, participant: 'TempPeer', generation: 1, level: 'info', text: 'joined' },
  ];
  const rejoinDoc = makeV4Timeline({ events: rejoinEvents });
  const rejoinParsed = readTimeline(rejoinDoc);
  assert.equal(rejoinParsed.error, undefined);
  assert.deepEqual(rejoinParsed.timeline.events, rejoinEvents);
  const rejoinModel = buildModel(rejoinParsed.timeline);
  assert.deepEqual(
    rejoinModel.events.map((ev) => ({
      index: ev.index,
      atMs: ev.atMs,
      participant: ev.participant,
      generation: ev.generation,
      level: ev.level,
      text: ev.text,
    })),
    rejoinEvents.map((ev, index) => ({
      index,
      atMs: ev.at_ms,
      participant: ev.participant,
      generation: ev.generation,
      level: ev.level,
      text: ev.text,
    })),
  );

  // (b) Lossless JSON round-trip for emitter interoperability range (1 and 2^53 - 1).
  const interopDoc = makeV4Timeline({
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
        generation: maxSafe,
        first_step_ms: 80,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
    events: [
      { at_ms: 10, participant: 'Engine', level: 'info', text: 'g1', generation: 1 },
      { at_ms: 80, participant: 'Engine', level: 'info', text: 'gmax', generation: maxSafe },
    ],
  });
  const interopJson = JSON.stringify(interopDoc);
  assert.match(interopJson, /"generation":1,/);
  assert.match(interopJson, /"generation":9007199254740991,/);
  assert.match(interopJson, /"generation":1\}/);
  assert.match(interopJson, /"generation":9007199254740991\}/);
  assert.doesNotMatch(interopJson, /"generation":\d+\./);
  const interopReparsed = JSON.parse(interopJson);
  const interopRes = readTimeline(interopReparsed);
  assert.equal(interopRes.error, undefined);
  assert.deepEqual(
    interopRes.timeline.events.map((ev) => ev.generation),
    [1, maxSafe],
  );
  assert.deepEqual(
    interopRes.timeline.peer_generations.map((pg) => pg.generation),
    [1, maxSafe],
  );
  const interopOutJson = JSON.stringify(interopRes.timeline);
  assert.match(interopOutJson, /"generation":1,/);
  assert.match(interopOutJson, /"generation":9007199254740991,/);
  assert.match(interopOutJson, /"generation":1\}/);
  assert.match(interopOutJson, /"generation":9007199254740991\}/);
  assert.doesNotMatch(interopOutJson, /"generation":\d+\./);
  const interopOutParsed = JSON.parse(interopOutJson);
  assert.deepEqual(
    interopOutParsed.events.map((ev) => ev.generation),
    [1, maxSafe],
  );
  assert.deepEqual(
    interopOutParsed.peer_generations.map((pg) => pg.generation),
    [1, maxSafe],
  );

  // (c) TS per-layer numeric contract:
  // JSON 1.0 parses as JS 1 and is accepted across events[], peer_generations[], and series[].gaps[].
  const floatOneJson = JSON.stringify(
    makeV4Timeline({
      peer_generations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
      series: [
        makeSeries(
          'Engine.speed',
          'sampled',
          [
            [0, 42],
            [80, 42],
          ],
          {
            last_ms: 100,
            gaps: [
              {
                after_ms: 30,
                before_ms: 80,
                kind: 'generation_changed',
                from_generation: 1,
                to_generation: 2,
              },
            ],
          },
        ),
      ],
      events: [{ at_ms: 10, participant: 'Engine', generation: 1, level: 'info', text: 'f1' }],
    }),
  )
    .replaceAll('"generation":1', '"generation":1.0')
    .replaceAll('"from_generation":1', '"from_generation":1.0')
    .replaceAll('"to_generation":2', '"to_generation":2.0');
  const floatOneRes = readTimeline(floatOneJson);
  assert.equal(floatOneRes.error, undefined);
  assert.equal(floatOneRes.timeline.events[0].generation, 1);
  assert.equal(floatOneRes.timeline.peer_generations[0].generation, 1);
  assert.equal(floatOneRes.timeline.series[0].gaps[0].from_generation, 1);
  assert.equal(floatOneRes.timeline.series[0].gaps[0].to_generation, 2);

  // 2^53 (MAX_SAFE_INTEGER + 1) is rejected on events[].generation...
  const aboveSafeEventRes = readTimeline(
    makeV4Timeline({
      events: [
        { at_ms: 10, participant: 'Engine', generation: aboveSafe, level: 'info', text: 'over' },
      ],
    }),
  );
  assert.equal(aboveSafeEventRes.timeline, undefined);
  assert.match(aboveSafeEventRes.error ?? '', /"events\[0\]\.generation"/);

  // ...while existing peer_generations[] and series[].gaps[] readers accept 2^53 for backward compatibility.
  const aboveSafeLegacyReaderRes = readTimeline(
    makeV4Timeline({
      peer_generations: [
        {
          participant: 'Engine',
          generation: aboveSafe,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
      series: [
        makeSeries(
          'Engine.speed',
          'sampled',
          [
            [0, 42],
            [80, 42],
          ],
          {
            last_ms: 100,
            gaps: [
              {
                after_ms: 30,
                before_ms: 80,
                kind: 'generation_changed',
                from_generation: aboveSafe,
                to_generation: aboveSafe,
              },
            ],
          },
        ),
      ],
    }),
  );
  assert.equal(aboveSafeLegacyReaderRes.error, undefined);
  assert.equal(aboveSafeLegacyReaderRes.timeline.peer_generations[0].generation, aboveSafe);
  assert.equal(aboveSafeLegacyReaderRes.timeline.series[0].gaps[0].from_generation, aboveSafe);
  assert.equal(aboveSafeLegacyReaderRes.timeline.series[0].gaps[0].to_generation, aboveSafe);
});

test('30..80 ms gap: valueAt returns Gen-1 at 30 ms, null at 50 ms (never 42 or 0), Gen-2 at 80 ms; holdSegments clamps and SVG breaks cleanly', async () => {
  const doc = makeV4Timeline();
  const parsed = readTimeline(doc);
  assert.equal(parsed.error, undefined);
  const m = buildModel(parsed.timeline);
  const speed = m.byName.get('Engine.speed');
  assert.ok(speed?.sampled);

  // valueAt boundaries
  assert.deepEqual(valueAt(speed.sampled, 0, m.recordedTo), { value: 42 });
  assert.deepEqual(valueAt(speed.sampled, 30, m.recordedTo), { value: 42 });
  assert.equal(valueAt(speed.sampled, 30.001, m.recordedTo), null);
  assert.equal(valueAt(speed.sampled, 50, m.recordedTo), null);
  assert.equal(valueAt(speed.sampled, 79.999, m.recordedTo), null);
  assert.deepEqual(valueAt(speed.sampled, 80, m.recordedTo), { value: 42 });
  assert.deepEqual(valueAt(speed.sampled, 95, m.recordedTo), { value: 42 });

  // holdSegments clamps [0, 80] -> [0, 30] and leaves [80, 100] intact.
  const segs = holdSegments(speed.sampled, m.recordedTo, null);
  assert.deepEqual(
    segs.map((s) => [s.from, s.to, s.v, s.state]),
    [
      [0, 30, 42, 'seen'],
      [80, 100, 42, 'seen'],
    ],
  );
  // mergeEqual does not bridge across the gap even though both sides equal 42.
  assert.deepEqual(
    mergeEqual(segs).map((s) => [s.from, s.to, s.v]),
    [
      [0, 30, 42],
      [80, 100, 42],
    ],
  );

  // Even when zoomed far out so both segments land in the same pixel column, decimate never bridges the gap.
  const tinyScale = makeScale(0, 10000, 10);
  const manyPts = Array.from({ length: 50 }, (_, i) => [i < 25 ? i : 80 + (i - 25), 42]);
  const manyModel = buildModel(
    readTimeline(
      makeV4Timeline({
        recorded_to_ms: 200,
        series: [
          makeSeries('Engine.speed', 'sampled', manyPts, {
            last_ms: 200,
            gaps: [
              {
                after_ms: 30,
                before_ms: 80,
                kind: 'generation_changed',
                from_generation: 1,
                to_generation: 2,
              },
            ],
          }),
        ],
      }),
    ).timeline,
  );
  const dec = decimate(
    holdSegments(manyModel.byName.get('Engine.speed').sampled, 200, null),
    tinyScale,
  );
  assert.ok(
    dec.every((seg) => !(seg.from <= 30 && seg.to > 30)),
    `decimate must never bridge across 30..80 gap: ${JSON.stringify(dec)}`,
  );

  // Rendered SVG path splits cleanly into two disjoint horizontal subpaths with a gap between x(30) and x(80).
  await withMockDom(async ({ Element }) => {
    const el = await mount(Element, doc);
    await flush();
    const seenPaths = findNodes(
      el._shadow.getElementById('chart'),
      (n) => n.tagName === 'path' && (n.attrs.class || '').includes('series seen'),
    );
    assert.equal(seenPaths.length, 1);
    const d = seenPaths[0].attrs.d;
    const moves = [...d.matchAll(/M([0-9.eE+-]+) ([0-9.eE+-]+)L([0-9.eE+-]+) ([0-9.eE+-]+)/g)];
    assert.equal(moves.length, 2, `expected 2 disjoint subpaths across gap, got d=${d}`);
    const [, x0a, , x1a] = moves[0].map(Number);
    const [, x0b, , x1b] = moves[1].map(Number);
    assert.ok(x1a < x0b - 10, `expected visible blank gap between ${x1a} and ${x0b}`);
    assert.ok(x0a < x1a && x0b < x1b);
  });
});

test('trailing gap (before_ms: null), multiple gaps, and schema_incompatible gap block zero-order hold properly', () => {
  // 1. Trailing gap (before_ms: null)
  const trailingDoc = makeV4Timeline({
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: 30,
            before_ms: null,
            kind: 'disconnected',
            from_generation: 1,
            to_generation: null,
          },
        ],
      }),
    ],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 0,
      },
    ],
  });
  const trailingSeries = buildModel(readTimeline(trailingDoc).timeline).byName.get(
    'Engine.speed',
  ).sampled;
  assert.deepEqual(valueAt(trailingSeries, 30, 100), { value: 42 });
  assert.equal(valueAt(trailingSeries, 31, 100), null);
  assert.equal(valueAt(trailingSeries, 100, 100), null);
  assert.deepEqual(
    holdSegments(trailingSeries, 100, null).map((s) => [s.from, s.to, s.v]),
    [[0, 30, 42]],
  );

  // 2. Multiple gaps (Gen 1 -> Gen 2 -> Gen 3)
  const multiDoc = makeV4Timeline({
    recorded_to_ms: 150,
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 10],
          [50, 20],
          [110, 30],
        ],
        {
          last_ms: 150,
          gaps: [
            {
              after_ms: 20,
              before_ms: 50,
              kind: 'generation_changed',
              from_generation: 1,
              to_generation: 2,
            },
            {
              after_ms: 80,
              before_ms: 110,
              kind: 'generation_changed',
              from_generation: 2,
              to_generation: 3,
            },
          ],
        },
      ),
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
        first_step_ms: 50,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
      {
        participant: 'Engine',
        generation: 3,
        first_step_ms: 110,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
  });
  const multiSeries = buildModel(readTimeline(multiDoc).timeline).byName.get(
    'Engine.speed',
  ).sampled;
  assert.deepEqual(valueAt(multiSeries, 20, 150), { value: 10 });
  assert.equal(valueAt(multiSeries, 35, 150), null);
  assert.deepEqual(valueAt(multiSeries, 50, 150), { value: 20 });
  assert.deepEqual(valueAt(multiSeries, 80, 150), { value: 20 });
  assert.equal(valueAt(multiSeries, 95, 150), null);
  assert.deepEqual(valueAt(multiSeries, 110, 150), { value: 30 });
  assert.deepEqual(
    holdSegments(multiSeries, 150, null).map((s) => [s.from, s.to, s.v]),
    [
      [0, 20, 10],
      [50, 80, 20],
      [110, 150, 30],
    ],
  );

  // 3. schema_incompatible gap
  const schemaIncompatDoc = makeV4Timeline({
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: 30,
            before_ms: null,
            kind: 'schema_incompatible',
            from_generation: 1,
            to_generation: 2,
          },
        ],
      }),
    ],
  });
  const schemaIncompatSeries = buildModel(readTimeline(schemaIncompatDoc).timeline).byName.get(
    'Engine.speed',
  ).sampled;
  assert.deepEqual(valueAt(schemaIncompatSeries, 30, 100), { value: 42 });
  assert.equal(valueAt(schemaIncompatSeries, 50, 100), null);
  assert.equal(schemaIncompatSeries.gaps[0].kind, 'schema_incompatible');
});

test('multiple series[].gaps between consecutive samples clamp at the earliest gap without re-extending old hold', () => {
  const doc = makeV4Timeline({
    recorded_to_ms: 150,
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 10],
          [110, 30],
        ],
        {
          last_ms: 150,
          gaps: [
            {
              after_ms: 20,
              before_ms: 50,
              kind: 'generation_changed',
              from_generation: 1,
              to_generation: 2,
            },
            {
              after_ms: 80,
              before_ms: 110,
              kind: 'generation_changed',
              from_generation: 2,
              to_generation: 3,
            },
          ],
        },
      ),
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
        first_step_ms: null,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
      {
        participant: 'Engine',
        generation: 3,
        first_step_ms: 110,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
  });

  const parsed = readTimeline(doc);
  assert.equal(parsed.error, undefined, parsed.error);
  const series = buildModel(parsed.timeline).byName.get('Engine.speed').sampled;

  assert.deepEqual(
    holdSegments(series, 150, null).map((s) => [s.from, s.to, s.v]),
    [
      [0, 20, 10],
      [110, 150, 30],
    ],
  );
  assert.deepEqual(valueAt(series, 0, 150), { value: 10 });
  assert.deepEqual(valueAt(series, 20, 150), { value: 10 });
  assert.equal(valueAt(series, 35, 150), null);
  assert.equal(valueAt(series, 50, 150), null);
  assert.equal(valueAt(series, 65, 150), null);
  assert.equal(valueAt(series, 80, 150), null);
  assert.equal(valueAt(series, 95, 150), null);
  assert.deepEqual(valueAt(series, 110, 150), { value: 30 });
  assert.deepEqual(valueAt(series, 130, 150), { value: 30 });
});

test('diffTimelines detects equal-value restart vs continuous, reconnect vs restart, 0-sample Gen 2, multiple/trailing gaps, and schema_incompatible', () => {
  // 1. Continuous 42 vs equal-value restart 42 -> gap(30, 80) -> 42
  const continuous = makeV4Timeline({
    series: [makeSeries('Engine.speed', 'sampled', [[0, 42]], { last_ms: 100 })],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 0,
      },
    ],
  });
  const restart = makeV4Timeline();
  const contVsRestart = diffTimelines(continuous, restart);
  assert.equal(contVsRestart.identical, false);
  assert.equal(contVsRestart.variables.total, 1);
  assert.equal(contVsRestart.variables.items[0].variable, 'Engine.speed');
  assert.equal(contVsRestart.variables.items[0].firstDivergenceMs, 55);
  assert.equal(contVsRestart.variables.items[0].beforeAtFirst, 42);
  assert.equal(contVsRestart.variables.items[0].afterAtFirst, null);
  assert.equal(contVsRestart.seriesGapDiffs.length, 1);
  assert.equal(contVsRestart.peerGenerationDiffs.length, 1);
  assert.equal(contVsRestart.peerGenerationDiffs[0].generation, 2);
  assert.equal(contVsRestart.peerGenerationDiffs[0].change, 'added');
  assert.equal(earliestDivergenceMs(contVsRestart), 30);

  // Identical v4 restart compares identical: true
  assert.equal(diffTimelines(restart, globalThis.structuredClone(restart)).identical, true);

  // 2. Same-generation reconnect vs new-generation restart (identical samples & timestamps!)
  const reconnect = makeV4Timeline({
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 42],
          [80, 42],
        ],
        {
          last_ms: 100,
          gaps: [
            {
              after_ms: 30,
              before_ms: 80,
              kind: 'disconnected',
              from_generation: 1,
              to_generation: 1,
            },
          ],
        },
      ),
    ],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 1,
      },
    ],
  });
  const recVsRestart = diffTimelines(reconnect, restart);
  assert.equal(recVsRestart.identical, false);
  assert.equal(
    recVsRestart.variables.total,
    0,
    'scalar waveform values match, structural metadata differs',
  );
  assert.equal(recVsRestart.seriesGapDiffs.length, 1);
  assert.equal(recVsRestart.seriesGapDiffs[0].beforeGaps[0].kind, 'disconnected');
  assert.equal(recVsRestart.seriesGapDiffs[0].afterGaps[0].kind, 'generation_changed');
  assert.equal(recVsRestart.peerGenerationDiffs.length, 2);
  assert.equal(earliestDivergenceMs(recVsRestart), 30);

  // 3. 0-sample Gen 2 (first_step_ms: null) vs single-generation run with identical points
  const zeroSampleGen2 = makeV4Timeline({
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: 30,
            before_ms: null,
            kind: 'disconnected',
            from_generation: 1,
            to_generation: null,
          },
        ],
      }),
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
        first_step_ms: null,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
  });
  const trailingSingleGen = makeV4Timeline({
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: 30,
            before_ms: null,
            kind: 'disconnected',
            from_generation: 1,
            to_generation: null,
          },
        ],
      }),
    ],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 0,
      },
    ],
  });
  const zeroGenDiff = diffTimelines(trailingSingleGen, zeroSampleGen2);
  assert.equal(zeroGenDiff.identical, false);
  assert.equal(zeroGenDiff.peerGenerationDiffs.length, 1);
  assert.deepEqual(zeroGenDiff.peerGenerationDiffs[0], {
    participant: 'Engine',
    generation: 2,
    change: 'added',
    before: null,
    after: {
      participant: 'Engine',
      generation: 2,
      first_step_ms: null,
      first_step_origin: 'unknown',
      reconnects: 0,
    },
  });

  // 4. Trailing gap vs continuous reports interior midpoint mismatch & finalAfter === null
  const contVsTrailing = diffTimelines(continuous, trailingSingleGen);
  assert.equal(contVsTrailing.identical, false);
  assert.equal(contVsTrailing.variables.total, 1);
  assert.equal(contVsTrailing.variables.items[0].firstDivergenceMs, 65);
  assert.equal(contVsTrailing.variables.items[0].beforeAtFirst, 42);
  assert.equal(contVsTrailing.variables.items[0].afterAtFirst, null);
  assert.equal(contVsTrailing.variables.items[0].finalBefore, 42);
  assert.equal(contVsTrailing.variables.items[0].finalAfter, null);

  // 5. schema_incompatible vs disconnected trailing gap
  const schemaIncompat = makeV4Timeline({
    series: [
      makeSeries('Engine.speed', 'sampled', [[0, 42]], {
        last_ms: 100,
        gaps: [
          {
            after_ms: 30,
            before_ms: null,
            kind: 'schema_incompatible',
            from_generation: 1,
            to_generation: 2,
          },
        ],
      }),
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
        first_step_ms: null,
        first_step_origin: 'unknown',
        reconnects: 0,
      },
    ],
  });
  const schemaDiff = diffTimelines(zeroSampleGen2, schemaIncompat);
  assert.equal(schemaDiff.identical, false);
  assert.equal(schemaDiff.seriesGapDiffs.length, 1);
  assert.equal(schemaDiff.seriesGapDiffs[0].beforeGaps[0].kind, 'disconnected');
  assert.equal(schemaDiff.seriesGapDiffs[0].afterGaps[0].kind, 'schema_incompatible');

  // 6. Multiple gaps: unchanged first gap does not mask second gap in earliestDivergenceMs
  const twoGapsA = makeV4Timeline({
    recorded_to_ms: 150,
    series: [
      makeSeries(
        'Engine.speed',
        'sampled',
        [
          [0, 10],
          [30, 20],
          [100, 30],
        ],
        {
          last_ms: 150,
          gaps: [
            {
              after_ms: 10,
              before_ms: 30,
              kind: 'disconnected',
              from_generation: 1,
              to_generation: 1,
            },
            {
              after_ms: 60,
              before_ms: 100,
              kind: 'disconnected',
              from_generation: 1,
              to_generation: 1,
            },
          ],
        },
      ),
    ],
    peer_generations: [
      {
        participant: 'Engine',
        generation: 1,
        first_step_ms: 0,
        first_step_origin: 'zero',
        reconnects: 2,
      },
    ],
  });
  const twoGapsB = globalThis.structuredClone(twoGapsA);
  twoGapsB.series[0].gaps[1].kind = 'generation_changed';
  twoGapsB.series[0].gaps[1].to_generation = 2;
  const twoGapDiff = diffTimelines(twoGapsA, twoGapsB);
  assert.equal(twoGapDiff.identical, false);
  assert.equal(earliestDivergenceMs(twoGapDiff), 60);
});

test('dynamic watch bands and expectedAt break cleanly across rhs series[].gaps (closed, trailing, zero-width)', () => {
  // Closed gap 30..80 ms on RHS variable Engine.target (42 -> gap(30, 80) -> 99)
  const closedDoc = makeV4Timeline({
    scenario: {
      file: 'scenarios/tracking.yaml',
      name: 'dynamic gap tracking',
      status: 'passed',
      over_at_ms: 100,
      end_ms: 100,
    },
    variables: [
      makeVariable('Engine.actual', { unit: 'rpm', min: 0, max: 6000, recorded: true }),
      makeVariable('Engine.target', { unit: 'rpm', min: 0, max: 6000, recorded: true }),
    ],
    steps: [
      makeStep({
        index: 1,
        kind: 'expect',
        status: 'passed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        watch: {
          mode: 'always',
          from_ms: 0,
          to_ms: 100,
          conditions: [
            {
              variable: 'Engine.actual',
              compare: [{ op: 'eq', value: null, variable: 'Engine.target', tolerance: null }],
            },
          ],
        },
        failure: null,
      }),
    ],
    series: [
      makeSeries('Engine.actual', 'sampled', [[0, 42]], { last_ms: 100 }),
      makeSeries(
        'Engine.target',
        'sampled',
        [
          [0, 42],
          [80, 99],
        ],
        {
          last_ms: 100,
          gaps: [
            {
              after_ms: 30,
              before_ms: 80,
              kind: 'generation_changed',
              from_generation: 1,
              to_generation: 2,
            },
          ],
        },
      ),
    ],
  });
  delete closedDoc.steps[0].failed;

  const parsed = readTimeline(closedDoc);
  assert.equal(parsed.error, undefined, parsed.error);
  const m = buildModel(parsed.timeline);
  const actualVar = m.byName.get('Engine.actual');
  const targetVar = m.byName.get('Engine.target');
  assert.equal(actualVar.bands.length, 1);

  const band = actualVar.bands[0];
  assert.deepEqual(
    band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
    [
      [0, 30, 42, 42],
      [80, 100, 99, 99],
    ],
  );
  // Inside 30..80 ms gap: no active slice and expectedAt MUST NOT report OK with stale 42!
  assert.equal(activeBandSlice(band, 50), null);
  const exp50 = expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo));
  assert.deepEqual(exp50, { text: 'expected eq Engine.target', status: 'neutral' });
  // Before gap (20 ms), exact after_ms endpoint (30 ms), and after gap (80 ms): real slices work normally.
  assert.deepEqual(expectedAt(actualVar, 20, valueAt(actualVar.sampled, 20, m.recordedTo)), {
    text: 'expected eq 42 (OK)',
    status: 'ok',
  });
  assert.equal(activeBandSlice(band, 30)?.lo, 42);
  assert.deepEqual(expectedAt(actualVar, 30, valueAt(actualVar.sampled, 30, m.recordedTo)), {
    text: 'expected eq 42 (OK)',
    status: 'ok',
  });
  assert.equal(activeBandSlice(band, 30.0001), null);
  assert.equal(activeBandSlice(band, 79.9999), null);
  assert.deepEqual(expectedAt(actualVar, 80, valueAt(actualVar.sampled, 80, m.recordedTo)), {
    text: 'expected eq 99 (NG, -57)',
    status: 'bad',
  });

  // Instant ("at") mode on RHS endpoints vs gap interior: 30 ms and 80 ms resolve, 50 ms is unobserved.
  assert.deepEqual(rhsSampleSegments(targetVar, 30, 30, 'at'), [
    { from: 30, to: 30, value: 42, atEnd: true },
  ]);
  assert.deepEqual(rhsSampleSegments(targetVar, 50, 50, 'at'), []);
  assert.deepEqual(rhsSampleSegments(targetVar, 80, 80, 'at'), [
    { from: 80, to: 80, value: 99, atEnd: true },
  ]);

  // Trailing gap (before_ms: null) stops RHS segment at after_ms (30 ms) and does not cover 100 ms.
  const trailingTarget = buildModel(
    readTimeline(
      makeV4Timeline({
        series: [
          makeSeries('Engine.speed', 'sampled', [[0, 42]], {
            last_ms: 100,
            gaps: [
              {
                after_ms: 30,
                before_ms: null,
                kind: 'disconnected',
                from_generation: 1,
                to_generation: null,
              },
            ],
          }),
        ],
        peer_generations: [
          {
            participant: 'Engine',
            generation: 1,
            first_step_ms: 0,
            first_step_origin: 'zero',
            reconnects: 0,
          },
        ],
      }),
    ).timeline,
  ).byName.get('Engine.speed');
  assert.deepEqual(rhsSampleSegments(trailingTarget, 0, 100, 'always'), [
    { from: 0, to: 30, value: 42, atEnd: false, closedEnd: true },
  ]);
  assert.deepEqual(rhsSampleSegments(trailingTarget, 50, 50, 'at'), []);
  assert.deepEqual(rhsSampleSegments(trailingTarget, 30, 30, 'at'), [
    { from: 30, to: 30, value: 42, atEnd: true },
  ]);

  // Zero-width gap (30..30 ms) with Gen-2 sample at 30 ms preserves [0, 30]=42 and [30, 100]=99.
  const zeroWidthTarget = buildModel(
    readTimeline(
      makeV4Timeline({
        series: [
          makeSeries(
            'Engine.speed',
            'sampled',
            [
              [0, 42],
              [30, 99],
            ],
            {
              last_ms: 100,
              gaps: [
                {
                  after_ms: 30,
                  before_ms: 30,
                  kind: 'generation_changed',
                  from_generation: 1,
                  to_generation: 2,
                },
              ],
            },
          ),
        ],
      }),
    ).timeline,
  ).byName.get('Engine.speed');
  assert.deepEqual(rhsSampleSegments(zeroWidthTarget, 0, 100, 'always'), [
    { from: 0, to: 30, value: 42, atEnd: false },
    { from: 30, to: 100, value: 99, atEnd: true },
  ]);
});

test('dynamic watch bands preserve exact interior after_ms endpoints (RLE, explicit sample, during, single-sample trailing, multi-gap, zero-width without sample) and render SVG cleanly', async () => {
  const makeGapWatchDoc = ({
    mode = 'always',
    fromMs = 0,
    toMs = 100,
    actualPoints,
    targetPoints,
    gaps,
    peerGenerations,
  }) => {
    const doc = makeV4Timeline({
      scenario: {
        file: 'scenarios/tracking.yaml',
        name: 'dynamic gap endpoints',
        status: 'passed',
        over_at_ms: 100,
        end_ms: 100,
      },
      variables: [
        makeVariable('Engine.actual', { unit: 'rpm', min: 0, max: 6000, recorded: true }),
        makeVariable('Engine.target', { unit: 'rpm', min: 0, max: 6000, recorded: true }),
      ],
      steps: [
        makeStep({
          index: 1,
          kind: 'expect',
          status: 'passed',
          start_ms: fromMs,
          at_ms: toMs,
          end_ms: toMs,
          watch: {
            mode,
            from_ms: fromMs,
            to_ms: toMs,
            conditions: [
              {
                variable: 'Engine.actual',
                compare: [{ op: 'eq', value: null, variable: 'Engine.target', tolerance: null }],
              },
            ],
          },
          failure: null,
        }),
      ],
      series: [
        makeSeries('Engine.actual', 'sampled', actualPoints, { last_ms: 100 }),
        makeSeries('Engine.target', 'sampled', targetPoints, { last_ms: 100, gaps }),
      ],
      ...(peerGenerations ? { peer_generations: peerGenerations } : {}),
    });
    delete doc.steps[0].failed;
    return doc;
  };

  const loadWatch = (spec) => {
    const doc = makeGapWatchDoc(spec);
    const parsed = readTimeline(doc);
    assert.equal(parsed.error, undefined, parsed.error);
    const m = buildModel(parsed.timeline);
    const actualVar = m.byName.get('Engine.actual');
    const targetVar = m.byName.get('Engine.target');
    return { doc, m, actualVar, targetVar, band: actualVar.bands[0] };
  };

  // 1a. Closed RLE gap: [[0, 42], [80, 99]], gap 30..80, always 0..100
  {
    const { m, actualVar, band } = loadWatch({
      actualPoints: [
        [0, 42],
        [80, 99],
      ],
      targetPoints: [
        [0, 42],
        [80, 99],
      ],
      gaps: [
        {
          after_ms: 30,
          before_ms: 80,
          kind: 'generation_changed',
          from_generation: 1,
          to_generation: 2,
        },
      ],
    });
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [
        [0, 30, 42, 42],
        [80, 100, 99, 99],
      ],
    );
    assert.equal(activeBandSlice(band, 30)?.lo, 42);
    assert.deepEqual(expectedAt(actualVar, 30, valueAt(actualVar.sampled, 30, m.recordedTo)), {
      text: 'expected eq 42 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 50), null);
    assert.deepEqual(expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo)), {
      text: 'expected eq Engine.target',
      status: 'neutral',
    });
    assert.equal(activeBandSlice(band, 80)?.lo, 99);
    assert.deepEqual(expectedAt(actualVar, 80, valueAt(actualVar.sampled, 80, m.recordedTo)), {
      text: 'expected eq 99 (OK)',
      status: 'ok',
    });
  }

  // 1b. Explicit changed sample at interior after_ms: [[0, 42], [30, 55], [80, 99]], gap 30..80, always 0..100
  {
    const { doc, m, actualVar, band } = loadWatch({
      actualPoints: [
        [0, 42],
        [30, 55],
        [80, 99],
      ],
      targetPoints: [
        [0, 42],
        [30, 55],
        [80, 99],
      ],
      gaps: [
        {
          after_ms: 30,
          before_ms: 80,
          kind: 'generation_changed',
          from_generation: 1,
          to_generation: 2,
        },
      ],
    });
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [
        [0, 30, 42, 42],
        [30, 30, 55, 55],
        [80, 100, 99, 99],
      ],
    );
    assert.equal(activeBandSlice(band, 29)?.lo, 42);
    assert.deepEqual(expectedAt(actualVar, 29, valueAt(actualVar.sampled, 29, m.recordedTo)), {
      text: 'expected eq 42 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 30)?.lo, 55);
    assert.deepEqual(expectedAt(actualVar, 30, valueAt(actualVar.sampled, 30, m.recordedTo)), {
      text: 'expected eq 55 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 50), null);
    assert.deepEqual(expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo)), {
      text: 'expected eq Engine.target',
      status: 'neutral',
    });
    assert.equal(activeBandSlice(band, 80)?.lo, 99);

    // SVG watch-band rendering handles interior point slice [30, 30] cleanly without throwing or NaN geometry.
    await withMockDom(async ({ Element }) => {
      const el = await mount(Element, doc);
      await flush();
      const sliceGroups = findNodes(
        el._shadow.getElementById('chart'),
        (n) => n.tagName === 'g' && (n.attrs.class || '').includes('band-slice'),
      );
      assert.equal(sliceGroups.length, 3);
      const rects = findNodes(
        el._shadow.getElementById('chart'),
        (n) => n.tagName === 'rect' && (n.attrs.class || '').includes('allowed'),
      );
      assert.equal(rects.length, 3);
      for (const r of rects) {
        assert.ok(Number.isFinite(Number(r.attrs.x)), `finite x: ${r.attrs.x}`);
        assert.ok(Number(r.attrs.width) > 0, `positive width: ${r.attrs.width}`);
      }
    });
  }

  // 1c. Explicit sample at after_ms with during 30..100
  {
    const { m, actualVar, band } = loadWatch({
      mode: 'during',
      fromMs: 30,
      toMs: 100,
      actualPoints: [
        [0, 42],
        [30, 55],
        [80, 99],
      ],
      targetPoints: [
        [0, 42],
        [30, 55],
        [80, 99],
      ],
      gaps: [
        {
          after_ms: 30,
          before_ms: 80,
          kind: 'generation_changed',
          from_generation: 1,
          to_generation: 2,
        },
      ],
    });
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [
        [30, 30, 55, 55],
        [80, 100, 99, 99],
      ],
    );
    assert.equal(activeBandSlice(band, 30)?.lo, 55);
    assert.deepEqual(expectedAt(actualVar, 30, valueAt(actualVar.sampled, 30, m.recordedTo)), {
      text: 'expected eq 55 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 50), null);
    assert.equal(activeBandSlice(band, 80)?.lo, 99);
  }

  // 2. Single-sample trailing gap: [[30, 55]], gap 30..null, always 0..100
  {
    const { m, actualVar, targetVar, band } = loadWatch({
      actualPoints: [[30, 55]],
      targetPoints: [[30, 55]],
      gaps: [
        {
          after_ms: 30,
          before_ms: null,
          kind: 'disconnected',
          from_generation: 1,
          to_generation: null,
        },
      ],
      peerGenerations: [
        {
          participant: 'Engine',
          generation: 1,
          first_step_ms: 0,
          first_step_origin: 'zero',
          reconnects: 0,
        },
      ],
    });
    assert.deepEqual(rhsSampleSegments(targetVar, 0, 100, 'always'), [
      { from: 30, to: 30, value: 55, atEnd: false, closedEnd: true },
    ]);
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [[30, 30, 55, 55]],
    );
    assert.equal(activeBandSlice(band, 29), null);
    assert.equal(activeBandSlice(band, 30)?.lo, 55);
    assert.deepEqual(expectedAt(actualVar, 30, valueAt(actualVar.sampled, 30, m.recordedTo)), {
      text: 'expected eq 55 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 31), null);
    assert.equal(activeBandSlice(band, 50), null);
    assert.deepEqual(expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo)), {
      text: 'expected eq Engine.target',
      status: 'neutral',
    });
  }

  // 3. Multi-gap (10..20 RLE & 50..70 explicit sample at 50)
  {
    const { m, actualVar, band } = loadWatch({
      actualPoints: [
        [0, 10],
        [20, 20],
        [50, 50],
        [70, 70],
      ],
      targetPoints: [
        [0, 10],
        [20, 20],
        [50, 50],
        [70, 70],
      ],
      gaps: [
        {
          after_ms: 10,
          before_ms: 20,
          kind: 'generation_changed',
          from_generation: 1,
          to_generation: 2,
        },
        {
          after_ms: 50,
          before_ms: 70,
          kind: 'generation_changed',
          from_generation: 2,
          to_generation: 3,
        },
      ],
      peerGenerations: [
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
          first_step_ms: 20,
          first_step_origin: 'unknown',
          reconnects: 0,
        },
        {
          participant: 'Engine',
          generation: 3,
          first_step_ms: 70,
          first_step_origin: 'unknown',
          reconnects: 0,
        },
      ],
    });
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [
        [0, 10, 10, 10],
        [20, 50, 20, 20],
        [50, 50, 50, 50],
        [70, 100, 70, 70],
      ],
    );
    assert.equal(activeBandSlice(band, 10)?.lo, 10);
    assert.deepEqual(expectedAt(actualVar, 10, valueAt(actualVar.sampled, 10, m.recordedTo)), {
      text: 'expected eq 10 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 15), null);
    assert.equal(activeBandSlice(band, 20)?.lo, 20);
    assert.equal(activeBandSlice(band, 49)?.lo, 20);
    assert.equal(activeBandSlice(band, 50)?.lo, 50);
    assert.deepEqual(expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo)), {
      text: 'expected eq 50 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 60), null);
    assert.equal(activeBandSlice(band, 70)?.lo, 70);
  }

  // 4. Zero-width gap 50..50 without a sample at 50: 49 and 50 resolve to 42, 51 is unobserved
  {
    const { m, actualVar, band } = loadWatch({
      actualPoints: [[0, 42]],
      targetPoints: [[0, 42]],
      gaps: [
        {
          after_ms: 50,
          before_ms: 50,
          kind: 'generation_changed',
          from_generation: 1,
          to_generation: 2,
        },
      ],
    });
    assert.deepEqual(
      band.slices.map((sl) => [sl.from, sl.to, sl.lo, sl.hi]),
      [[0, 50, 42, 42]],
    );
    assert.equal(activeBandSlice(band, 49)?.lo, 42);
    assert.equal(activeBandSlice(band, 50)?.lo, 42);
    assert.deepEqual(expectedAt(actualVar, 50, valueAt(actualVar.sampled, 50, m.recordedTo)), {
      text: 'expected eq 42 (OK)',
      status: 'ok',
    });
    assert.equal(activeBandSlice(band, 51), null);
    assert.deepEqual(expectedAt(actualVar, 51, valueAt(actualVar.sampled, 51, m.recordedTo)), {
      text: 'expected eq Engine.target',
      status: 'neutral',
    });
  }
});

test('strict TypeScript consumer type-checks v4 fields from vehicle-sil-timeline.d.ts', () => {
  const tsc = fromWeb.resolve('typescript/bin/tsc');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsil-v4-dts-'));
  try {
    fs.copyFileSync(
      path.join(TIMELINE_DIR, 'vehicle-sil-timeline.d.ts'),
      path.join(tmpDir, 'vehicle-sil-timeline.d.ts'),
    );
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      path.join(tmpDir, 'v4-consumer.ts'),
      `
import { buildModel, diffTimelines, readTimeline } from './vehicle-sil-timeline.js';
import type {
  TimelineDiffResult,
  TimelineDocument,
  TimelineDocumentPeerGeneration,
  TimelineDocumentSeriesGap,
  TimelinePeerGenerationDiff,
  TimelineSeriesGapDiff,
} from './vehicle-sil-timeline.js';

const res = readTimeline('{}');
if (res.timeline) {
  const doc: TimelineDocument = res.timeline;
  const gens: TimelineDocumentPeerGeneration[] | undefined = doc.peer_generations;
  const gaps: TimelineDocumentSeriesGap[] | undefined = doc.series[0]?.gaps;
  const evDocGen: number | undefined = doc.events?.[0]?.generation;
  const evDocGenReset: number | undefined = doc.events?.[0]?.generation_reset;
  const model = buildModel(doc);
  const modelGens: TimelineDocumentPeerGeneration[] | undefined = model.peerGenerations;
  const modelEvGen: number | undefined = model.events[0]?.generation;
  const modelEvGenReset: number | undefined = model.events[0]?.generationReset;
  const seriesGaps: TimelineDocumentSeriesGap[] | null | undefined = model.vars[0]?.sampled?.gaps;
  const diff: TimelineDiffResult = diffTimelines(doc, doc);
  const diffEvGen: number | undefined = diff.events.onlyBefore[0]?.generation;
  const diffEvGenReset: number | undefined = diff.events.onlyBefore[0]?.generationReset;
  const gapDiffs: TimelineSeriesGapDiff[] | undefined = diff.seriesGapDiffs;
  const pgDiffs: TimelinePeerGenerationDiff[] | undefined = diff.peerGenerationDiffs;
  void [
    gens,
    gaps,
    evDocGen,
    evDocGenReset,
    modelGens,
    modelEvGen,
    modelEvGenReset,
    seriesGaps,
    diffEvGen,
    diffEvGenReset,
    gapDiffs,
    pgDiffs,
  ];
}
`,
    );
    const cfg = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          target: 'ES2022',
          module: 'nodenext',
          moduleResolution: 'nodenext',
          lib: ['ES2022', 'DOM'],
          types: [],
        },
        files: ['v4-consumer.ts'],
      }),
    );
    execFileSync(process.execPath, [tsc, '-p', cfg], {
      cwd: tmpDir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('derived_invalid gaps split step-hold cleanly for same-value recovery and trailing open gaps', async () => {
  const doc = makeDynamicTimeline({
    vehicle_sil_timeline: 4,
    scenario: null,
    recorded_to_ms: 120,
    variables: [
      makeVariable('Derived.out.delta', { unit: '', min: 0, max: 10, recorded: true }),
      makeVariable('Derived.out.trailing', { unit: '', min: 0, max: 10, recorded: true }),
    ],
    steps: [],
    series: [
      makeSeries(
        'Derived.out.delta',
        'sampled',
        [
          [0, 0],
          [60, 0],
        ],
        {
          last_ms: 120,
          gaps: [
            {
              after_ms: 20,
              before_ms: 60,
              kind: 'derived_invalid',
              from_generation: 1,
              to_generation: 1,
            },
          ],
        },
      ),
      makeSeries('Derived.out.trailing', 'sampled', [[0, 1]], {
        last_ms: 20,
        gaps: [
          {
            after_ms: 20,
            before_ms: null,
            kind: 'derived_invalid',
            from_generation: 1,
            to_generation: null,
          },
        ],
      }),
    ],
  });

  const parsed = readTimeline(doc);
  assert.equal(parsed.error, undefined);
  const model = buildModel(parsed.timeline);

  // 1. Same-value recovery (0 -> Invalid -> 0) splits holdSegments cleanly without bridging.
  const delta = model.byName.get('Derived.out.delta')?.sampled;
  assert.ok(delta);
  assert.deepEqual(valueAt(delta, 20, model.recordedTo), { value: 0 });
  assert.equal(valueAt(delta, 20.001, model.recordedTo), null);
  assert.equal(valueAt(delta, 40, model.recordedTo), null);
  assert.equal(valueAt(delta, 59.999, model.recordedTo), null);
  assert.deepEqual(valueAt(delta, 60, model.recordedTo), { value: 0 });
  const deltaSegs = holdSegments(delta, model.recordedTo, null);
  assert.deepEqual(
    deltaSegs.map((s) => [s.from, s.to, s.v, s.state]),
    [
      [0, 20, 0, 'seen'],
      [60, 120, 0, 'seen'],
    ],
  );
  assert.deepEqual(
    mergeEqual(deltaSegs).map((s) => [s.from, s.to, s.v]),
    [
      [0, 20, 0],
      [60, 120, 0],
    ],
  );

  // 2. Trailing open derived_invalid gap stops holding at after_ms (20 ms).
  const trailing = model.byName.get('Derived.out.trailing')?.sampled;
  assert.ok(trailing);
  assert.deepEqual(valueAt(trailing, 20, model.recordedTo), { value: 1 });
  assert.equal(valueAt(trailing, 20.001, model.recordedTo), null);
  assert.equal(valueAt(trailing, 120, model.recordedTo), null);
  assert.deepEqual(
    holdSegments(trailing, model.recordedTo, null).map((s) => [s.from, s.to, s.v]),
    [[0, 20, 1]],
  );

  // 3. diffTimelines detects absence of derived_invalid gap even with equal endpoint values.
  const withoutGap = JSON.parse(JSON.stringify(doc));
  delete withoutGap.series[0].gaps;
  assert.equal(diffTimelines(doc, doc).identical, true);
  assert.equal(diffTimelines(doc, withoutGap).identical, false);

  // 4. Rendered SVG breaks Derived.out.delta into 2 disjoint subpaths with a visible gap.
  await withMockDom(async ({ Element }) => {
    const el = await mount(Element, doc);
    await flush();
    const seenPaths = findNodes(
      el._shadow.getElementById('chart'),
      (n) => n.tagName === 'path' && (n.attrs.class || '').includes('series seen'),
    );
    assert.ok(seenPaths.length >= 1);
    const d = seenPaths[0].attrs.d;
    const moves = [...d.matchAll(/M([0-9.eE+-]+) ([0-9.eE+-]+)L([0-9.eE+-]+) ([0-9.eE+-]+)/g)];
    assert.equal(
      moves.length,
      2,
      `expected 2 disjoint subpaths for derived_invalid gap, got d=${d}`,
    );
    const [, , , x1a] = moves[0].map(Number);
    const [, x0b] = moves[1].map(Number);
    assert.ok(x1a < x0b - 10, `expected visible gap between ${x1a} and ${x0b}`);
  });
});
