import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compareText, fmtMs, fmtValue, splitVariableName } from '../src/format.ts';
import { text as i18nText } from '../src/i18n.ts';
import {
  decimate,
  defaultFit,
  holdSegments,
  initialView,
  laneRange,
  makeScale,
  mergeEqual,
  niceTicks,
  packRows,
  readoutText,
  stateBandLayout,
  valueAt,
  writeWords,
} from '../src/layout.ts';
import { buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';
import { axisLabels, clampLaneHeadWidth, laneHeadBounds } from '../src/waveform-svg.ts';
import {
  FIXTURES,
  REFERENCES,
  findNodes,
  fixture,
  makeDynamicTimeline,
  makeSeries,
  model,
  reference,
  series,
  withMockDom,
} from './support.mjs';

test('every reference file and fixture is read, with a lane for each variable and nothing it cannot draw', () => {
  const files = [REFERENCES, FIXTURES].flatMap((dir) =>
    fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.timeline.json'))
      .map((f) => path.join(dir, f)),
  );
  assert.ok(files.length >= 8, 'the references and the fixtures are there');
  for (const file of files) {
    const name = path.basename(file);
    const text = fs.readFileSync(file, 'utf8');
    const read = readTimeline(text, name);
    assert.equal(read.error, undefined, `${name}: ${read.error}`);
    const m = buildModel(read.timeline);
    assert.equal(m.vars.length, read.timeline.variables.length, name);
    assert.deepEqual(
      m.vars.flatMap((v) => v.notes),
      [],
      name,
    );
    assert.equal(m.inputs.length + m.others.length, m.vars.length, name);
    const sc = read.timeline.scenario;
    assert.equal(Boolean(m.failure), Boolean(sc && sc.status === 'failed'), name);
    const recTo = read.timeline.recorded_to_ms ?? 0;
    assert.ok(m.domain[1] >= recTo, name);
  }
});

test('the fixtures say only what the launcher writes: points within the record, counts that add up', () => {
  const files = [REFERENCES, FIXTURES].flatMap((dir) =>
    fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.timeline.json'))
      .map((f) => path.join(dir, f)),
  );
  for (const file of files) {
    const name = path.basename(file);
    const tl = JSON.parse(fs.readFileSync(file, 'utf8'));
    const to = tl.recorded_to_ms ?? null;
    // No point after the end of the record; a failed run's record ends at the failed step's time.
    for (const s of tl.series)
      for (const p of s.points)
        assert.ok(to !== null && p[0] <= to, `${name}: ${s.variable} ${p[0]}`);
    const failed = tl.steps.find((st) => st.status === 'failed');
    if (tl.scenario?.status === 'failed') assert.equal(to, failed.at_ms, `${name}: recorded_to_ms`);
    // The points a limit counts: all of a sampled series, and of a written one all but the points of a set.
    const counted = (s) => {
      if (s.source === 'sampled') return s.points;
      const sets = tl.lines
        .filter((l) => l.variable === s.variable && l.kind === 'set')
        .map((l) => l.from_ms);
      return s.points.filter((p) => {
        const i = sets.indexOf(p[0]);
        if (i >= 0) sets.splice(i, 1);
        return i < 0;
      });
    };
    const { points_per_series: perSeries, points_total: total, dropped } = tl.limits;
    let all = 0;
    for (const s of tl.series) {
      const n = counted(s).length;
      all += n;
      assert.ok(n <= perSeries, `${name}: ${s.variable} ${s.source} has ${n} points`);
    }
    assert.ok(all <= total, name);
    for (const d of dropped) {
      const s = tl.series.find((x) => x.variable === d.variable && x.source === d.source);
      const kept = counted(s);
      assert.ok(d.dropped_from_ms <= d.dropped_before_ms, name);
      assert.equal(kept[0][0], d.dropped_before_ms, `${name}: the oldest point kept`);
      if (s.source === 'written' && all < total) assert.equal(kept.length, perSeries, name);
    }
  }
});

test('a file that is not a timeline of format 2 or 3 is refused with what to do', () => {
  const good = reference('waits');
  const v1 = {
    ...good,
    vehicle_sil_timeline: 1,
    stage: 'run',
    scenario: { ...good.scenario, recorded_to_ms: good.recorded_to_ms },
  };
  delete v1.recorded_to_ms;
  const cases = [
    ['{', /is not JSON/],
    [[], /no "vehicle_sil_timeline" key/],
    [v1, /format 1 .*reads format 2 \/ 3 only/],
    [{ ...good, vehicle_sil_timeline: 4 }, /format 4 .*reads format 2 \/ 3 only/],
    [{ ...good, steps: undefined }, /no "steps" array/],
    [{ ...good, series: [1] }, /series\[0\] is not an object/],
    [{ ...good, scenario: undefined }, /no "scenario" object/],
    [{ ...good, scenario: 'bad' }, /no "scenario" object/],
  ];
  for (const [input, pattern] of cases) {
    const read = readTimeline(typeof input === 'string' ? input : JSON.stringify(input), 'x.json');
    assert.match(read.error ?? '', pattern);
    assert.match(read.error, /"x\.json"/);
  }
  assert.match(readTimeline(v1).error, /written by vehicle-sil/);
  assert.match(
    readTimeline(v1, 'old.json', (key, args) => i18nText('ja', key, args)).error,
    /版 1.*版 2 \/ 3 だけ/,
  );
  assert.match(readTimeline({ ...good, vehicle_sil_timeline: 4 }).error, /written by vehicle-sil/);
  assert.equal(readTimeline({ ...good, vehicle_sil_timeline: 2 }).error, undefined);
  assert.equal(readTimeline({ ...good, vehicle_sil_timeline: 3 }).error, undefined);

  // Dual v2/v3 normalization: frozen v2 input normalizes without mutation to canonical v3 failure structure.
  const frozenV2 = Object.freeze({
    ...good,
    vehicle_sil_timeline: 2,
    steps: Object.freeze(
      good.steps.map((st) =>
        Object.freeze({ ...st, failed: st.failure ? Object.freeze({ ...st.failure }) : null }),
      ),
    ),
  });
  const resV2 = readTimeline(frozenV2);
  assert.equal(resV2.error, undefined);
  assert.equal(resV2.timeline.vehicle_sil_timeline, 3);
  assert.equal(frozenV2.vehicle_sil_timeline, 2);
  assert.equal('failed' in resV2.timeline.steps[0], false);
  assert.equal(readTimeline({ ...good, stage: 'ignored-extra' }).error, undefined);

  // Required top-level recorded_to_ms validation: reject missing, wrong type, non-finite, or negative; allow null and >= 0 floats.
  const noRec = { ...good };
  delete noRec.recorded_to_ms;
  for (const bad of [
    noRec,
    { ...good, recorded_to_ms: undefined },
    { ...good, recorded_to_ms: '100' },
    { ...good, recorded_to_ms: true },
    { ...good, recorded_to_ms: [] },
    { ...good, recorded_to_ms: {} },
    { ...good, recorded_to_ms: Number.NaN },
    { ...good, recorded_to_ms: Number.POSITIVE_INFINITY },
    { ...good, recorded_to_ms: Number.NEGATIVE_INFINITY },
    { ...good, recorded_to_ms: -1 },
    { ...good, recorded_to_ms: -50 },
  ]) {
    const enErr = readTimeline(bad, 'bad.json').error ?? '';
    assert.match(enErr, /"recorded_to_ms"/);
    const jaErr =
      readTimeline(bad, 'bad.json', (key, args) => i18nText('ja', key, args)).error ?? '';
    assert.match(jaErr, /"recorded_to_ms"/);
  }
  assert.equal(readTimeline({ ...good, recorded_to_ms: null }).error, undefined);
  assert.equal(readTimeline({ ...good, recorded_to_ms: 0 }).error, undefined);
  assert.equal(readTimeline({ ...good, recorded_to_ms: 12.5 }).error, undefined);
  assert.equal(buildModel({ ...good, recorded_to_ms: -50 }).recordedTo, 0);
});

test('keys the page does not know, and keys that later versions add, change nothing', () => {
  const plain = model(reference('motions'));
  const data = reference('motions');
  data.events = [{ kind: 'first_clip', at_ms: 30, text: 'clipped' }];
  data.future = { anything: true };
  data.series[0].clipped = [1, 2];
  data.lines[0].background = true;
  data.lines[0].stopped = 'replaced';
  data.steps[0].background = [0];
  const m = model(data);
  assert.deepEqual(
    m.vars.map((v) => [v.name, v.notes, v.written?.t, v.sampled?.t]),
    plain.vars.map((v) => [v.name, v.notes, v.written?.t, v.sampled?.t]),
  );
  assert.deepEqual(m.domain, plain.domain);
});

test('values the page does not know are named, not drawn wrongly', () => {
  const data = reference('waits');
  data.series.push({
    variable: 'Body.level',
    source: 'computed',
    encoding: 'all',
    points: [[0, 1]],
  });
  data.series.push({
    variable: 'Body.body.speed',
    source: 'sampled',
    encoding: 'minmax',
    points: [[0, 1, 2, 3]],
  });
  data.steps[1].watch.mode = 'between';
  data.steps[4].watch.conditions[0].compare[0].op = 'within';
  data.steps[0].kind = 'freeze';
  data.steps[0].status = 'paused';
  data.lines[0].kind = 'freeze';
  // Values that are not of their variable's type (a hand-edited or broken file): named, and not drawn.
  const bools = reference('motions');
  const lamp = bools.series.find((s) => s.variable === 'Door.lamp' && s.source === 'written');
  lamp.points = [
    [0, 'false'],
    [10, 1],
    [20, true],
  ];
  const ratio = bools.series.find((s) => s.variable === 'Door.ratio');
  ratio.points[1][1] = true;
  const typed = model(bools);
  assert.deepEqual(typed.byName.get('Door.lamp').notes, [
    'Note: 2 values of the written series are not true or false, as its type bool says, so they are not drawn (the first: "false" at 0 ms).'.slice(
      'Note: '.length,
    ),
  ]);
  assert.deepEqual(typed.byName.get('Door.lamp').written.v, [undefined, undefined, true]);
  assert.match(
    typed.byName.get('Door.ratio').notes.join(),
    /1 value of the written series is not a number/,
  );
  assert.equal(
    readoutText('sent', valueAt(typed.byName.get('Door.lamp').written, 5, 100)),
    'sent: a value that is not of the type (see the note)',
  );
  const m = model(data);
  const level = m.byName.get('Body.level');
  const speed = m.byName.get('Body.body.speed');
  assert.ok(level.notes.some((n) => /does not know the source "computed"/.test(n)));
  assert.ok(speed.notes.some((n) => /does not know the encoding "minmax"/.test(n)));
  assert.ok(speed.notes.some((n) => /step 2 .*does not know the mode "between"/.test(n)));
  assert.ok(speed.notes.some((n) => /step 5 .*does not know "within"/.test(n)));
  // The known ones are still drawn: the sampled series that came first, the wait of step 4.
  assert.equal(speed.sampled.t.length, 7);
  assert.deepEqual(
    speed.bands.map((b) => b.step),
    [4],
  );
  assert.equal(m.lines[0].kind, 'freeze');
});

test('a refused write: which writes are in the ECU, which are not, and which one is the cause', () => {
  const m = model(reference('write_refused'));
  const f = m.failure;
  assert.equal(f.step.index, 2);
  assert.equal(f.at, 40);
  assert.equal(f.code, 'scenario-write');
  assert.deepEqual(
    f.writes.map((w) => [w.variable, w.valueText, w.applied, w.cause]),
    [
      ['Body.mode', 'auto (2)', true, false],
      ['Body.level', '13', false, true],
    ],
  );
  assert.equal(m.byName.get('Body.level').failing, true);
  assert.equal(m.byName.get('Body.mode').failing, false, 'an applied write is not a failure');
  // The ECU kept 7: the written series holds 7 up to the end, and 13 is drawn as not applied.
  const segs = holdSegments(m.byName.get('Body.level').written, m.recordedTo, null);
  assert.deepEqual(
    segs.map((x) => [x.from, x.to, x.v, x.state]),
    [
      [0, 40, 7, 'sent'],
      [40, 40, 13, 'not-applied'],
      [40, 40, 7, 'held'],
    ],
  );
  assert.deepEqual(valueAt(m.byName.get('Body.level').written, 40, 40), {
    value: 13,
    state: 'not-applied',
    kept: { value: 7 },
  });
});

test('a condition that failed: its lane, its value and its band; the other condition of the step is not red', () => {
  const m = model(reference('fails_beside'));
  assert.deepEqual(m.failure.conditions, [
    {
      variable: 'Body.body.speed',
      compare: 'le 200',
      value: 210,
      valueText: '210',
      sampleMs: 140,
      mode: 'during',
    },
  ]);
  const speed = m.byName.get('Body.body.speed');
  assert.equal(speed.failing, true);
  assert.deepEqual(
    speed.bands.map((b) => [b.step, b.mode, b.from, b.to, b.until, b.failed]),
    [[2, 'during', 50, 140, 250, true]],
  );
  const level = m.byName.get('Body.level');
  assert.equal(level.failing, false);
  // Step 3 did not run, so its condition has no interval and no band.
  assert.deepEqual(
    level.bands.map((b) => [b.step, b.failed, b.status]),
    [[2, false, 'failed']],
  );
  assert.deepEqual(speed.marks, [{ kind: 'condition', at: 140, value: 210, text: '210' }]);
});

test('a wait that held is a band up to the time it held, with its limit beside', () => {
  const m = model(reference('waits'));
  const speed = m.byName.get('Body.body.speed');
  const wait = speed.bands.find((b) => b.step === 4);
  assert.deepEqual([wait.mode, wait.from, wait.to, wait.limit], ['once', 80, 80, 580]);
  const within = speed.bands.find((b) => b.step === 2);
  assert.deepEqual([within.from, within.to, within.limit], [0, 10, 200]);
});

test('the page opens on the failure: a little before the failed step to the end of the record', () => {
  const failed = model(reference('fails_beside'));
  const [t0, t1] = initialView(failed);
  assert.ok(t0 > 0 && t0 < 50, `starts before the failed step (${t0})`);
  assert.ok(t1 > 140 && t1 <= failed.domain[1], `ends after the record (${t1})`);
  const passed = model(reference('motions'));
  assert.deepEqual(initialView(passed), passed.domain);
});

test('time to position and back, and round axis ticks', () => {
  const scale = makeScale(100, 300, 400);
  assert.equal(scale.x(100), 0);
  assert.equal(scale.x(300), 400);
  assert.equal(scale.x(150), 100);
  assert.equal(scale.t(100), 150);
  assert.deepEqual(niceTicks(0, 100, 5), [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(niceTicks(23, 153.5, 4), [50, 100, 150]);
});

test('steps that overlap go on separate rows, others share one', () => {
  const { rows, count } = packRows(
    [
      { x0: 0, x1: 50 },
      { x0: 20, x1: 60 },
      { x0: 55, x1: 80 },
      { x0: 70, x1: 90 },
    ],
    4,
  );
  assert.deepEqual(rows, [0, 1, 0, 1]);
  assert.equal(count, 2);
});

test('points from not_applied_from on: not applied where the writes say so, else not known', () => {
  // The failed step's write of point 2 was not applied; point 3 was sent after it: not known.
  const s = series([0, 10, 20, 30], [1, 2, 3, 4], {
    notAppliedFrom: 2,
    applied: new Map([[2, false]]),
    beforeApplied: true,
  });
  assert.deepEqual(
    holdSegments(s, 50, null).map((x) => [x.from, x.to, x.v, x.state]),
    [
      [0, 10, 1, 'sent'],
      [10, 20, 2, 'sent'],
      [20, 30, 3, 'not-applied'],
      [30, 50, 4, 'not-known'],
      // The ECU keeps 2 only as long as that is known: up to the point whose result is not known.
      [20, 30, 2, 'held'],
    ],
  );
  assert.deepEqual(valueAt(s, 25, 50), { value: 3, state: 'not-applied', kept: { value: 2 } });
  assert.deepEqual(valueAt(s, 35, 50), { value: 4, state: 'not-known' });
  assert.deepEqual(valueAt(s, 15, 50), { value: 2 });
  assert.equal(valueAt(s, -1, 50), null);
  // Every point not applied: the ECU keeps the value before them to the end.
  const all = series([0, 10, 20], [1, 2, 3], {
    notAppliedFrom: 1,
    applied: new Map([
      [1, false],
      [2, false],
    ]),
    beforeApplied: true,
  });
  assert.deepEqual(
    holdSegments(all, 50, null)
      .filter((x) => x.state === 'held')
      .map((x) => [x.from, x.to, x.v]),
    [[10, 50, 1]],
  );
  assert.deepEqual(valueAt(all, 30, 50).kept, { value: 1 });
  // Where the file does not say that the value before was applied, no value is drawn as kept.
  const unsaid = { ...all, beforeApplied: false };
  assert.ok(holdSegments(unsaid, 50, null).every((x) => x.state !== 'held'));
  assert.deepEqual(valueAt(unsaid, 30, 50).kept, { lastSent: 1 });
});

test('a write whose result is not known is never drawn or worded as not applied', () => {
  const m = model(fixture('applied_unknown'));
  assert.deepEqual(
    m.failure.writes.map((w) => [w.variable, w.applied, w.cause]),
    [
      ['Body.mode', null, false],
      ['Body.level', null, false],
    ],
  );
  for (const name of ['Body.level', 'Body.mode']) {
    const written = m.byName.get(name).written;
    const segs = holdSegments(written, m.recordedTo, null);
    assert.ok(
      segs.every((x) => x.state !== 'not-applied' && x.state !== 'held'),
      `${name}: ${JSON.stringify(segs)}`,
    );
    assert.ok(segs.some((x) => x.state === 'not-known'));
  }
  const level = m.byName.get('Body.level');
  const at40 = valueAt(level.written, 40, m.recordedTo, null);
  assert.deepEqual(at40, { value: 13, state: 'not-known' });
  const text = readoutText('sent', at40, level.info);
  assert.equal(text, 'sent 13 (not known whether the ECU applied it)');
  assert.doesNotMatch(text, /not applied|the ECU has/);
});

test('a bool and an enum write that was not applied stay visible above the value the ECU kept', () => {
  // As the launcher writes it: the record ends at the failed step's time, and a step at that same time sent
  // its write after the refused one (its result is not known). All of it is at 40 ms, with no length.
  const m = model(fixture('state_not_applied'));
  for (const [name, sentValue, laterValue, keptValue] of [
    ['Body.mode', 2, 1, 0],
    ['Body.lamp', true, false, false],
  ]) {
    const written = m.byName.get(name).written;
    // The value before was set by step 1, which passed: the file says it is in the ECU.
    assert.equal(written.beforeApplied, true, name);
    const segs = mergeEqual(holdSegments(written, m.recordedTo, null));
    assert.deepEqual(
      segs.map((x) => [x.from, x.to, x.v, x.state]),
      [
        [0, 40, keptValue, 'sent'],
        [40, 40, sentValue, 'not-applied'],
        [40, 40, laterValue, 'not-known'],
        [40, 40, keptValue, 'held'],
      ],
      name,
    );
    const layout = stateBandLayout(segs, 10, 20);
    const held = layout.findIndex((x) => x.seg.state === 'held');
    const shown = layout.filter(
      (x) => x.seg.state === 'not-applied' || x.seg.state === 'not-known',
    );
    assert.equal(held, 0, 'the kept value is drawn first');
    assert.equal(shown.length, 2);
    // Nothing that is drawn later covers them, and the kept value's strip is under them, not on them.
    for (const x of shown) {
      assert.ok(layout.indexOf(x) > held);
      assert.ok(x.y + x.height <= layout[held].y, `${name}: ${JSON.stringify(layout)}`);
    }
  }
  // At 40 ms the read-out has the last point of that time: the one sent after the refused write.
  const mode = m.byName.get('Body.mode');
  assert.equal(
    readoutText('sent', valueAt(mode.written, 40, m.recordedTo, null), mode.info),
    'sent on (1) (not known whether the ECU applied it)',
  );
  assert.equal(valueAt(mode.written, 41, m.recordedTo, null), null, 'nothing after the record');
});

test('the value the ECU kept is drawn only where the file says that value was applied', () => {
  // The run failed at a write that was refused at once, while the write of 9 for the same time (step 2, a set
  // whose result was not looked at: unfinished) was still waiting. Whether the ECU has 9 or 7 is not known.
  const data = reference('write_refused');
  const [set7, refused, expect] = data.steps;
  data.steps = [
    set7,
    {
      ...set7,
      index: 2,
      line: 8,
      text: 'set Body.level = 9',
      status: 'unfinished',
      start_ms: 40,
      at_ms: null,
      end_ms: null,
      lines: [1],
    },
    { ...refused, index: 3, lines: [2, 3] },
    { ...expect, index: 4 },
  ];
  data.lines = [
    data.lines[0],
    { ...data.lines[0], line: 8, step: 2, from_ms: 40, to_ms: 40, base: 9, text: 'Body.level = 9' },
    ...data.lines.slice(1).map((l) => ({ ...l, step: 3 })),
  ];
  const written = data.series.find((s) => s.variable === 'Body.level' && s.source === 'written');
  written.points = [
    [0, 7],
    [40, 9],
    [40, 13],
  ];
  written.not_applied_from = 2;
  data.steps[2].failure.writes.find((w) => w.variable === 'Body.level').point = 2;
  const m = model(data);
  const level = m.byName.get('Body.level');
  assert.equal(level.written.beforeApplied, false);
  const segs = holdSegments(level.written, m.recordedTo, null);
  assert.ok(
    segs.every((x) => x.state !== 'held'),
    JSON.stringify(segs),
  );
  const at = valueAt(level.written, 40, m.recordedTo, null);
  assert.deepEqual(at, { value: 13, state: 'not-applied', kept: { lastSent: 9 } });
  const text = readoutText('sent', at, level.info);
  assert.equal(
    text,
    'sent 13 (not applied; the ECU keeps what it had: the last value sent before is 9, and the file does not say whether it was applied)',
  );
  assert.doesNotMatch(text, /the ECU has/);
  // The same without the line of the 9: nothing says which step sent it.
  data.lines.splice(1, 1);
  assert.equal(model(data).byName.get('Body.level').written.beforeApplied, false);
  // As the launcher wrote it (7 set by step 1, which passed): the ECU has 7.
  const refusedOnly = model(reference('write_refused')).byName.get('Body.level');
  assert.equal(refusedOnly.written.beforeApplied, true);
  assert.equal(
    readoutText('sent', valueAt(refusedOnly.written, 40, 40, null), refusedOnly.info),
    'sent 13 (not applied; the ECU has 7)',
  );
});

test('inside the interval whose points were dropped, the read-out says so instead of an older value', () => {
  const m = model(fixture('dropped_ramp'));
  const level = m.byName.get('Body.level');
  const gap = level.gaps.written;
  assert.deepEqual(gap, { from: 10, before: 7990, dropped: 798 });
  // The ramp wrote every 10 ms from 10 ms to 8010 ms: those dropped and those kept.
  assert.equal(gap.dropped + level.written.t.filter((t) => t >= gap.before).length, 801);
  const inside = valueAt(level.written, 5000, m.recordedTo, gap);
  assert.deepEqual(inside, { missing: true });
  assert.equal(
    readoutText('sent', inside, level.info),
    "sent: values dropped at the file's limits",
  );
  assert.deepEqual(valueAt(level.written, 5, m.recordedTo, gap), { value: 5 });
  assert.deepEqual(valueAt(level.written, 8005, m.recordedTo, gap), { value: 80.905 });
});

test('the words of a failed write follow the file: refused, not known, not sent', () => {
  const refused = model(reference('write_refused')).failure;
  const words = writeWords(refused);
  assert.equal(words.heading, 'Writes for 40 ms');
  assert.match(words.explain, /^Applied: .* Not applied: the ECU refused it/);
  assert.doesNotMatch(words.explain, /never reached|Not known/);
  assert.deepEqual(refused.writes.map(words.cause), ['', 'the cause of the failure']);
  const unknown = writeWords(model(fixture('applied_unknown')).failure);
  assert.equal(unknown.explain, 'Not known: no result says whether the ECU applied it.');
  // A step that failed before it sent anything: one write with point null.
  const data = reference('write_refused');
  data.steps[1].failure.writes = [
    { variable: 'Body.level', at_ms: 40, value: 13, point: null, applied: false, reason: null },
  ];
  data.steps[1].failure.write = 0;
  const notSent = model(data).failure;
  const said = writeWords(notSent);
  assert.deepEqual(notSent.writes.map(said.cause), ['not sent: the cause of the failure']);
  assert.doesNotMatch(said.heading + said.explain, /sent together|refused:/);
});

test('a failed write whose point went at the limits is not called "not sent"', () => {
  // point null also means that the point was dropped at the file's limits: limits.dropped names the series.
  const data = reference('write_refused');
  const level = data.steps[1].failure.writes.find((w) => w.variable === 'Body.level');
  level.point = null;
  const mode = data.steps[1].failure.writes.find((w) => w.variable === 'Body.mode');
  mode.point = null;
  mode.applied = null;
  data.limits.dropped = [
    {
      variable: 'Body.level',
      source: 'written',
      dropped: 1,
      dropped_from_ms: 40,
      dropped_before_ms: null,
    },
  ];
  const m = model(data);
  const words = writeWords(m.failure);
  assert.deepEqual(m.failure.writes.map(words.cause), [
    // Sent (its result is not known), so not "not sent"; and no series of it lost points.
    '',
    "the cause of the failure; its point was dropped at the file's limits",
  ]);
  const mark = m.byName.get('Body.level').marks.find((mk) => mk.kind === 'write');
  assert.equal(mark.sent, true);
});

test('points are not joined across the interval whose points were dropped at the limits', () => {
  const gap = { from: 10, before: 30, dropped: 5 };
  const segs = holdSegments(series([0, 10, 20, 30, 40], [1, 2, 3, 4, 5]), 60, gap);
  assert.deepEqual(
    segs.map((x) => [x.from, x.to, x.state]),
    [
      [0, 10, 'sent'],
      [10, 10, 'alone'],
      [20, 20, 'alone'],
      [30, 40, 'sent'],
      [40, 60, 'sent'],
    ],
  );
  // A hold that would cross the start of the interval stops there.
  const across = holdSegments(series([0, 30], [1, 2]), 60, { from: 10, before: 30 });
  assert.deepEqual(
    across.map((x) => [x.from, x.to]),
    [
      [0, 10],
      [30, 60],
    ],
  );
});

test('a sampled value lasts until last_ms, not beyond', () => {
  const s = { ...series([0, 10], [5, 6]), source: 'sampled', lastMs: 30 };
  assert.deepEqual(valueAt(s, 30, 100), { value: 6 });
  assert.equal(valueAt(s, 31, 100), null);
  const segs = holdSegments(s, 30, null);
  assert.deepEqual(
    segs.map((x) => [x.from, x.to, x.state]),
    [
      [0, 10, 'seen'],
      [10, 30, 'seen'],
    ],
  );
});

test('many points are thinned out to about 2 per pixel column, keeping the min and max', () => {
  const n = 100000;
  const t = Array.from({ length: n }, (_, i) => i);
  const v = t.map(
    (i) => Math.sin(i / 50) * 100 + (i === 41234 ? 500 : 0) - (i === 77777 ? 500 : 0),
  );
  const segs = holdSegments(series(t, v), n, null);
  const scale = makeScale(0, n, 500);
  const shown = decimate(segs, scale);
  assert.ok(shown.length <= 1000, `${shown.length} segments`);
  assert.equal(Math.max(...shown.map((x) => x.max)), Math.max(...v));
  assert.equal(Math.min(...shown.map((x) => x.min)), Math.min(...v));
  // Few points in view: kept as they are.
  const zoomed = decimate(segs, makeScale(1000, 1100, 500));
  assert.ok(zoomed.every((x) => x.min === x.v && x.max === x.v));
  assert.ok(zoomed.length >= 100 && zoomed.length <= 103);
});

test('a lane starts in the declared range unless the values would be a flat line in it', () => {
  const lane = (min, max, values) => ({
    info: { type: 'integer', min, max },
    written: series(
      values.map((_, i) => i),
      values,
    ),
    sampled: null,
    bands: [],
    marks: [],
  });
  assert.equal(defaultFit(lane(0, 100, [14, 30])), true);
  assert.equal(defaultFit(lane(0, 100, [0, 90])), false);
  assert.equal(defaultFit(lane(null, null, [0, 90])), true);
  assert.deepEqual(laneRange(lane(0, 100, [14, 30]), false), [0, 100]);
  const [lo, hi] = laneRange(lane(0, 100, [14, 30]), true);
  assert.ok(lo < 14 && lo > 12 && hi > 30 && hi < 32);
  assert.deepEqual(laneRange(lane(0, 100, [7, 7]), true), [6.3, 7.7]);
});

test('neighbouring segments with the same value are joined for bands', () => {
  const segs = holdSegments(series([0, 10, 20, 30], [0, 0, 2, 2]), 40, null);
  assert.deepEqual(
    mergeEqual(segs).map((x) => [x.from, x.to, x.v]),
    [
      [0, 20, 0],
      [20, 40, 2],
    ],
  );
});

test('values are written the way the launcher writes them', () => {
  const mode = { type: 'enum', items: [{ name: 'auto', value: 2 }] };
  assert.equal(fmtValue(2, mode), 'auto (2)');
  assert.equal(fmtValue(3, mode), '3');
  assert.equal(fmtValue(true), 'true');
  assert.equal(fmtValue(null), 'null');
  assert.equal(fmtValue(0.5348311458534407), '0.534831');
  assert.equal(fmtValue(0.5348311458534407, null, true), '0.5348311458534407');
  assert.equal(compareText([{ op: 'near', value: 200, tolerance: 0.5 }]), 'near 200 ± 0.5');
  assert.equal(fmtMs(12.5), '12.5 ms');
});

test('axisLabels removes padding fractions for integer lanes across small, negative, constant, and large ranges', () => {
  // Small range [0, 2] -> padded [-0.16, 2.16]: labels 2 and 0 (not 2.16 / -0.16, and no -0)
  const small = axisLabels('integer', -0.16, 2.16);
  assert.deepEqual(small, { top: 2, bottom: 0, single: false });
  assert.equal(Object.is(small.bottom, -0), false);

  // Negative integer range [-5, -2] -> padded [-5.24, -1.76]
  assert.deepEqual(axisLabels('integer', -5.24, -1.76), { top: -2, bottom: -5, single: false });

  // Small constant integers collapse cleanly to one integer label
  assert.deepEqual(axisLabels('integer', 4.5, 5.5), { top: 5, bottom: 5, single: true });
  assert.deepEqual(axisLabels('integer', -3.3, -2.7), { top: -3, bottom: -3, single: true });

  // Constant 0 ([-1, 1]) and larger constants ([90, 110]) have distinct integer bounds
  assert.deepEqual(axisLabels('integer', -1, 1), { top: 1, bottom: -1, single: false });
  assert.deepEqual(axisLabels('integer', 90, 110), { top: 110, bottom: 90, single: false });

  // Large range [0, 1001] -> padded [-80.08, 1081.08]
  assert.deepEqual(axisLabels('integer', -80.08, 1081.08), {
    top: 1081,
    bottom: -80,
    single: false,
  });

  // Real lanes preserve fractional bounds untouched
  assert.deepEqual(axisLabels('real', -0.16, 2.16), { top: 2.16, bottom: -0.16, single: false });
});

test('integer lanes render integer y-axis labels while keeping visual waveform padding', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      variables: [
        {
          name: 'ECU.mode',
          participant: 'ECU',
          type: 'integer',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
        },
        {
          name: 'ECU.const_small',
          participant: 'ECU',
          type: 'integer',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
        },
        {
          name: 'ECU.neg',
          participant: 'ECU',
          type: 'integer',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
        },
        {
          name: 'ECU.real_sig',
          participant: 'ECU',
          type: 'real',
          causality: 'output',
          unit: '',
          min: null,
          max: null,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: false,
        },
      ],
      series: [
        makeSeries('ECU.mode', 'sampled', [
          [0, 0],
          [50, 2],
        ]),
        makeSeries('ECU.const_small', 'sampled', [
          [0, 5],
          [50, 5],
        ]),
        makeSeries('ECU.neg', 'sampled', [
          [0, -5],
          [50, -2],
        ]),
        makeSeries('ECU.real_sig', 'sampled', [
          [0, 0],
          [50, 2],
        ]),
      ],
    });
    const el = new Element();
    el.isConnected = true;
    el.data = tl;
    el.connectedCallback();
    await Promise.resolve();

    const lanes = findNodes(
      el._shadow.getElementById('chart'),
      (n) =>
        typeof n.className === 'string' &&
        n.className.startsWith('lane ') &&
        !n.className.includes('axis'),
    );
    const byName = new Map();
    for (const lane of lanes) {
      const code = findNodes(lane, (n) => n.className?.includes('var-name'))[0];
      const labels = findNodes(lane, (n) => n.getAttribute('class') === 'range-label').map(
        (n) => n.textContent,
      );
      const paths = findNodes(
        lane,
        (n) => n.tagName === 'path' && n.getAttribute('class')?.includes('seen'),
      );
      byName.set(code.textContent, { labels, paths });
    }

    assert.deepEqual(byName.get('ECU.mode').labels, ['2', '0']);
    assert.deepEqual(byName.get('ECU.const_small').labels, ['5']);
    assert.deepEqual(byName.get('ECU.neg').labels, ['-2', '-5']);
    assert.deepEqual(byName.get('ECU.real_sig').labels, ['2.16', '-0.16']);

    // Verify visual padding is preserved for ECU.mode (height=76, area=[4, 72]):
    // value 0 and value 2 should be plotted strictly inside (4, 72), not clipped to 4 or 72.
    const modePath = byName.get('ECU.mode').paths[0].getAttribute('d');
    const ys = [...modePath.matchAll(/[MLH] ?[\d.+-]+(?: ([\d.+-]+))?|V([\d.+-]+)/g)]
      .map((m) => Number(m[1] ?? m[2]))
      .filter((n) => Number.isFinite(n));
    assert.ok(ys.length >= 2, `expected plotted y coordinates in ${modePath}`);
    for (const yVal of ys) {
      assert.ok(yVal > 4 && yVal < 72, `expected visual padding inside (4, 72), got y=${yVal}`);
    }
  });
});

test('splitVariableName separates prefix and trailing signal name without altering plain names', () => {
  assert.deepEqual(splitVariableName('Dashboard.dash.display_speed_kph'), {
    prefix: 'Dashboard.dash.',
    tail: 'display_speed_kph',
  });
  assert.deepEqual(splitVariableName('Transmission.trans.engine_comm_lost'), {
    prefix: 'Transmission.trans.',
    tail: 'engine_comm_lost',
  });
  assert.deepEqual(splitVariableName('ECU.mode'), { prefix: 'ECU.', tail: 'mode' });
  assert.equal(splitVariableName('plain_signal'), null);
  assert.equal(splitVariableName('.leading'), null);
  assert.equal(splitVariableName('trailing.'), null);
});

test('laneHeadBounds and clampLaneHeadWidth keep safe bounds across compact and wide charts', () => {
  assert.deepEqual(laneHeadBounds(800, false), {
    stacked: false,
    defaultWidth: 220,
    min: 120,
    max: 520,
  });
  assert.deepEqual(laneHeadBounds(800, true), {
    stacked: false,
    defaultWidth: 196,
    min: 120,
    max: 520,
  });
  assert.deepEqual(laneHeadBounds(600, true), {
    stacked: false,
    defaultWidth: 132,
    min: 120,
    max: 498,
  });
  assert.equal(laneHeadBounds(400, true).stacked, true);
  assert.equal(laneHeadBounds(600, false).stacked, true);
  assert.equal(clampLaneHeadWidth(50, 800, false), 120);
  assert.equal(clampLaneHeadWidth(900, 800, false), 520);
  assert.equal(clampLaneHeadWidth(310, 800, false), 310);
});

test('timeline renders split prefix/tail signal names and supports pointer + keyboard left-rail resizing', async () => {
  await withMockDom(async ({ Element }) => {
    const tl = makeDynamicTimeline({
      variables: [
        {
          name: 'Dashboard.dash.display_speed_kph',
          participant: 'Dashboard',
          type: 'real',
          causality: 'output',
          unit: 'km/h',
          min: 0,
          max: 240,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
        {
          name: 'plain_counter',
          participant: 'Dashboard',
          type: 'integer',
          causality: 'output',
          unit: '',
          min: 0,
          max: 10,
          items: [],
          ecu_step_ms: 10,
          written: false,
          watched: true,
        },
      ],
      series: [
        makeSeries('Dashboard.dash.display_speed_kph', 'sampled', [
          [0, 0],
          [50, 60],
        ]),
        makeSeries('plain_counter', 'sampled', [
          [0, 1],
          [50, 2],
        ]),
      ],
    });
    const el = new Element();
    el.isConnected = true;
    el.data = tl;
    el.connectedCallback();
    await Promise.resolve();

    const chart = el._shadow.getElementById('chart');
    const codes = findNodes(chart, (n) => n.className?.includes('var-name'));
    const speedCode = codes.find((n) => n.textContent === 'Dashboard.dash.display_speed_kph');
    assert.ok(speedCode, 'expected full variable name in textContent');
    assert.equal(speedCode.getAttribute('title'), 'Dashboard.dash.display_speed_kph');
    const prefixNode = findNodes(speedCode, (n) => n.className === 'var-prefix')[0];
    const tailNode = findNodes(speedCode, (n) => n.className === 'var-tail')[0];
    assert.equal(prefixNode?.textContent, 'Dashboard.dash.');
    assert.equal(tailNode?.textContent, 'display_speed_kph');

    const plainCode = codes.find((n) => n.textContent === 'plain_counter');
    assert.ok(plainCode);
    assert.equal(findNodes(plainCode, (n) => n.className === 'var-prefix').length, 0);

    // Dragging the rail resizer widens --_lane-head-custom and shrinks SVG plot width.
    const initialSvgWidth = Number(
      findNodes(chart, (n) => n.tagName === 'svg')[0].getAttribute('width'),
    );
    const resizer = el._shadow.getElementById('rail-resizer');
    assert.ok(resizer, 'expected #rail-resizer inside #chart');
    assert.equal(resizer.getAttribute('role'), 'separator');

    chart.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 1,
      clientX: 220,
      target: resizer,
      preventDefault() {},
    });
    chart.dispatchEvent({
      type: 'pointermove',
      pointerId: 1,
      clientX: 320,
      target: resizer,
    });
    chart.dispatchEvent({
      type: 'pointerup',
      pointerId: 1,
      clientX: 320,
      target: resizer,
    });

    assert.equal(chart.style.getPropertyValue('--_lane-head-custom'), '320px');
    const widenedSvgWidth = Number(
      findNodes(chart, (n) => n.tagName === 'svg')[0].getAttribute('width'),
    );
    assert.equal(widenedSvgWidth, initialSvgWidth - 100);

    // Keyboard ArrowRight / ArrowLeft and Home adjust and reset the rail width.
    const resizerAfterDrag = el._shadow.getElementById('rail-resizer');
    chart.dispatchEvent({
      type: 'keydown',
      key: 'ArrowRight',
      shiftKey: false,
      target: resizerAfterDrag,
      preventDefault() {},
    });
    assert.equal(chart.style.getPropertyValue('--_lane-head-custom'), '336px');

    chart.dispatchEvent({
      type: 'keydown',
      key: 'Home',
      shiftKey: false,
      target: el._shadow.getElementById('rail-resizer'),
      preventDefault() {},
    });
    assert.equal(chart.style.getPropertyValue('--_lane-head-custom'), '');
    assert.equal(
      Number(findNodes(chart, (n) => n.tagName === 'svg')[0].getAttribute('width')),
      initialSvgWidth,
    );

    // Double-click also resets a custom width.
    chart.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 2,
      clientX: 220,
      target: el._shadow.getElementById('rail-resizer'),
      preventDefault() {},
    });
    chart.dispatchEvent({
      type: 'pointermove',
      pointerId: 2,
      clientX: 280,
      target: el._shadow.getElementById('rail-resizer'),
    });
    chart.dispatchEvent({
      type: 'pointerup',
      pointerId: 2,
      clientX: 280,
      target: el._shadow.getElementById('rail-resizer'),
    });
    assert.equal(chart.style.getPropertyValue('--_lane-head-custom'), '280px');
    chart.dispatchEvent({
      type: 'dblclick',
      target: el._shadow.getElementById('rail-resizer'),
    });
    assert.equal(chart.style.getPropertyValue('--_lane-head-custom'), '');
  });
});
