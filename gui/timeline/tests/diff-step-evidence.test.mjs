import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffTimelines, earliestDivergenceMs } from '../src/diff.ts';
import { text as i18nText } from '../src/i18n.ts';
import { readTimeline } from '../src/reader.ts';
import { REPO_ROOT } from './support.mjs';

const SHARED_FIXTURE_PATH = path.join(
  REPO_ROOT,
  'tests',
  'fixtures',
  'timeline_diff_step_evidence.json',
);

const PATH_TOKEN_RE = /[^.[\]]+|\[\d+\]/g;

function applyFixtureMutations(base, sets, deletes) {
  const out = globalThis.structuredClone(base);
  if (sets) {
    for (const [fieldPath, value] of Object.entries(sets)) {
      const tokens = fieldPath.match(PATH_TOKEN_RE);
      if (!tokens || tokens.length === 0) {
        throw new Error(`Empty fixture path: ${fieldPath}`);
      }
      let cur = out;
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const tok = tokens[i];
        cur = tok.startsWith('[') ? cur[Number(tok.slice(1, -1))] : cur[tok];
      }
      const last = tokens[tokens.length - 1];
      if (last.startsWith('[')) {
        cur[Number(last.slice(1, -1))] = globalThis.structuredClone(value);
      } else {
        cur[last] = globalThis.structuredClone(value);
      }
    }
  }
  if (deletes) {
    for (const fieldPath of deletes) {
      const tokens = fieldPath.match(PATH_TOKEN_RE);
      if (!tokens || tokens.length === 0 || tokens[tokens.length - 1].startsWith('[')) {
        throw new Error(`Delete path must target an object key: ${fieldPath}`);
      }
      let cur = out;
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const tok = tokens[i];
        cur = tok.startsWith('[') ? cur[Number(tok.slice(1, -1))] : cur[tok];
      }
      const last = tokens[tokens.length - 1];
      if (!Object.hasOwn(cur, last)) {
        throw new Error(`Delete target missing in fixture: ${fieldPath}`);
      }
      delete cur[last];
    }
  }
  return out;
}

function loadSharedFixture() {
  const raw = JSON.parse(fs.readFileSync(SHARED_FIXTURE_PATH, 'utf8'));
  const timelines = raw.timelines ?? {};
  const defaultOptions = raw.default_options ?? {};

  const diff_cases = raw.diff_cases.map((tc) => {
    const before = Object.hasOwn(tc, 'before')
      ? globalThis.structuredClone(tc.before)
      : applyFixtureMutations(timelines[tc.base], tc.before_set, tc.before_delete);
    const after = Object.hasOwn(tc, 'after')
      ? globalThis.structuredClone(tc.after)
      : applyFixtureMutations(before, tc.after_set, tc.after_delete);
    return {
      id: tc.id,
      description: tc.description,
      before,
      after,
      options: { ...defaultOptions, ...(tc.options ?? {}) },
      expected: tc.expected,
    };
  });

  const invalid_timelines = raw.invalid_timelines.map((tc) => {
    if (Object.hasOwn(tc, 'raw_json') || Object.hasOwn(tc, 'payload')) {
      return tc;
    }
    return {
      id: tc.id,
      description: tc.description,
      payload: applyFixtureMutations(timelines[tc.base], tc.set, tc.delete),
    };
  });

  return {
    description: raw.description,
    diff_cases,
    invalid_timelines,
    raw_json_int_boundary_cases: raw.raw_json_int_boundary_cases,
  };
}

const SHARED_FIXTURE = loadSharedFixture();

/** Keys whose array elements remain raw snake_case timeline document entries. */
const DOCUMENT_PAYLOAD_KEYS = new Set([
  'before_expected',
  'after_expected',
  'before_compared',
  'after_compared',
]);

function snakeKeyToCamel(key) {
  return key.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

/**
 * Converts Python snake_case diff structures (`scenario_failure_diff`, `step_diffs`, etc.)
 * to TypeScript camelCase while preserving raw document payload keys inside `beforeExpected`,
 * `afterExpected`, `beforeCompared`, and `afterCompared`.
 */
function convertDiffPayloadToCamel(value, preserveKeys = false) {
  if (Array.isArray(value)) {
    return value.map((item) => convertDiffPayloadToCamel(item, preserveKeys));
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (preserveKeys) {
        out[k] = convertDiffPayloadToCamel(v, true);
      } else {
        const camel = snakeKeyToCamel(k);
        out[camel] = convertDiffPayloadToCamel(v, DOCUMENT_PAYLOAD_KEYS.has(k));
      }
    }
    return out;
  }
  return value;
}

test('shared fixture diff_cases: exact Python<->TS parity on identical, scenarioFailureDiff, and stepDiffs', () => {
  assert.ok(SHARED_FIXTURE.diff_cases.length > 0);
  for (const tc of SHARED_FIXTURE.diff_cases) {
    const opts = tc.options;
    const beforeSnap = globalThis.structuredClone(tc.before);
    const afterSnap = globalThis.structuredClone(tc.after);
    const diffOpts = {
      atol: opts.atol,
      rtol: opts.rtol,
      variables: opts.variables,
      participants: opts.participants,
      excludeWallClock: opts.exclude_wall_clock,
    };

    const result = diffTimelines(tc.before, tc.after, diffOpts);

    // Caller objects must never be mutated.
    assert.deepEqual(tc.before, beforeSnap, `${tc.id}: before mutated`);
    assert.deepEqual(tc.after, afterSnap, `${tc.id}: after mutated`);

    const expectedScenarioFailureDiff = convertDiffPayloadToCamel(
      tc.expected.scenario_failure_diff,
    );
    const expectedStepDiffs = convertDiffPayloadToCamel(tc.expected.step_diffs);

    assert.equal(result.identical, tc.expected.identical, `${tc.id}: identical`);
    assert.equal(result.variables.total, tc.expected.variables_total, `${tc.id}: variables.total`);
    if (Object.hasOwn(tc.expected, 'variables_items')) {
      const expectedVarItems = convertDiffPayloadToCamel(tc.expected.variables_items);
      assert.deepEqual(result.variables.items, expectedVarItems, `${tc.id}: variables.items`);
    }
    assert.deepEqual(
      result.scenarioFailureDiff,
      expectedScenarioFailureDiff,
      `${tc.id}: scenarioFailureDiff`,
    );
    assert.deepEqual(result.stepDiffs, expectedStepDiffs, `${tc.id}: stepDiffs`);

    // JSON string inputs produce identical output and strict JSON contains no internal metadata keys.
    const fromStrings = diffTimelines(
      JSON.stringify(tc.before),
      JSON.stringify(tc.after),
      diffOpts,
    );
    assert.deepEqual(fromStrings, result, `${tc.id}: string vs object parity`);
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes('_reasons'), false, `${tc.id}: no _reasons`);
    assert.equal(encoded.includes('changed_fields'), false, `${tc.id}: no changed_fields`);
  }
});

test('shared fixture invalid_timelines: readTimeline returns localized { error } and diffTimelines throws', () => {
  assert.ok(SHARED_FIXTURE.invalid_timelines.length > 0);
  const validBaseline = SHARED_FIXTURE.diff_cases[0].before;
  for (const tc of SHARED_FIXTURE.invalid_timelines) {
    const input = 'raw_json' in tc ? tc.raw_json : tc.payload;
    const enRes = readTimeline(input, `${tc.id}.timeline.json`);
    assert.equal(enRes.timeline, undefined, `${tc.id}: expected timeline undefined`);
    assert.equal(typeof enRes.error, 'string', `${tc.id}: expected error string`);
    assert.ok(enRes.error.length > 0, `${tc.id}: non-empty error`);

    const jaRes = readTimeline(input, `${tc.id}.timeline.json`, (key, args) =>
      i18nText('ja', key, args),
    );
    assert.equal(jaRes.timeline, undefined, `${tc.id}: expected ja timeline undefined`);
    assert.equal(typeof jaRes.error, 'string', `${tc.id}: expected ja error string`);
    assert.ok(jaRes.error.length > 0, `${tc.id}: non-empty ja error`);

    assert.throws(() => diffTimelines(input, validBaseline), Error, `${tc.id}: before throws`);
    assert.throws(() => diffTimelines(validBaseline, input), Error, `${tc.id}: after throws`);
  }
});

test('shared fixture raw_json_int_boundary_cases: 53-bit safe integer parity and above-2^53 acceptance', () => {
  assert.ok(SHARED_FIXTURE.raw_json_int_boundary_cases.length > 0);
  for (const tc of SHARED_FIXTURE.raw_json_int_boundary_cases) {
    const resBefore = readTimeline(tc.before_json, `${tc.id}_before.timeline.json`);
    const resAfter = readTimeline(tc.after_json, `${tc.id}_after.timeline.json`);
    assert.equal(resBefore.error, undefined, `${tc.id}: before accepted`);
    assert.equal(resAfter.error, undefined, `${tc.id}: after accepted`);

    const diff = diffTimelines(tc.before_json, tc.after_json);
    assert.equal(diff.identical, tc.expected_identical_ts, `${tc.id}: expected_identical_ts`);
  }
});

test('readTimeline canonical normalization: -0 -> +0, optional keys, can_evidence compat nulls and started_at_ms === at_ms', () => {
  const raw = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: -0,
    scenario: {
      file: 's.yaml',
      name: 'norm',
      status: 'failed',
      failed_at_ms: -0,
    },
    variables: [],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        at_ms: -0,
        failure: {
          at_ms: -0,
          code: 'scenario-failed',
          conditions: [
            {
              variable: 'Ecu.x',
              expected: [{ op: 'eq', value: -0, variable: null }],
              actual: -0,
              sample_ms: -0,
              compared: [],
            },
          ],
          writes: [],
        },
      },
      {
        index: 2,
        kind: 'expect_can',
        status: 'passed',
        at_ms: 260,
        can_evidence: {
          network: 'J1939_CAN',
          kind: 'j1939',
          pgn: 61444,
          sa: 0,
          da: null,
          message: null,
          at_ms: 260,
          started_at_ms: 260,
          observable_at_ms: 260,
          ack_at_ms: null,
          matched_count: 1,
          signals: [],
        },
      },
    ],
    series: [],
  };

  const parsed = readTimeline(raw);
  assert.equal(parsed.error, undefined, parsed.error);
  const tl = parsed.timeline;

  assert.equal(Object.is(tl.recorded_to_ms, 0), true);
  assert.equal(Object.is(tl.scenario.failed_at_ms, 0), true);
  assert.equal(Object.is(tl.steps[0].at_ms, 0), true);
  assert.equal(Object.is(tl.steps[0].failure.at_ms, 0), true);

  const cond0 = tl.steps[0].failure.conditions[0];
  assert.equal(cond0.condition, 0);
  assert.equal(Object.is(cond0.actual, 0), true);
  assert.equal(Object.is(cond0.sample_ms, 0), true);
  assert.equal(Object.is(cond0.expected[0].value, 0), true);
  assert.equal('variable' in cond0.expected[0], false);
  assert.equal(cond0.expected[0].tolerance, null);
  assert.equal('compared' in cond0, false);
  assert.equal(tl.steps[0].failure.write, null);

  const ce = tl.steps[1].can_evidence;
  for (const omitted of ['started_at_ms', 'ack_at_ms', 'da', 'message']) {
    assert.equal(omitted in ce, false, `${omitted} should be omitted`);
  }
  assert.equal(ce.at_ms, 260);
  assert.equal(ce.observable_at_ms, 260);

  assert.equal(diffTimelines(raw, tl).identical, true);
});

test('readTimeline rejects in-memory NaN / Infinity / -Infinity across failure, writes, scenario, and can_evidence', () => {
  const base = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: { file: 's.yaml', name: 'nf', status: 'failed', failed_at_ms: 100 },
    variables: [],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        at_ms: 100,
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Ecu.x',
              expected: [{ op: 'near', value: 10.0, tolerance: 0.1 }],
              actual: 9.0,
              sample_ms: 100.0,
              compared: [{ variable: 'Ecu.y', value: 10.0, sample_ms: 100.0 }],
            },
          ],
          writes: [
            {
              variable: 'Ecu.x',
              at_ms: 50.0,
              value: 1.0,
              point: 0,
              applied: false,
              reason: 'r',
            },
          ],
          write: 0,
        },
        can_evidence: {
          network: 'CAN0',
          kind: 'raw',
          can_id: 256,
          extended: false,
          at_ms: 50.0,
          observable_at_ms: 50.0,
          matched_count: 1,
          signals: [],
        },
      },
    ],
    series: [],
  };

  assert.equal(readTimeline(base).error, undefined);

  const mutators = [
    ['scenario.failed_at_ms', (d, v) => (d.scenario.failed_at_ms = v)],
    ['failure.at_ms', (d, v) => (d.steps[0].failure.at_ms = v)],
    ['actual', (d, v) => (d.steps[0].failure.conditions[0].actual = v)],
    ['sample_ms', (d, v) => (d.steps[0].failure.conditions[0].sample_ms = v)],
    ['expected.value', (d, v) => (d.steps[0].failure.conditions[0].expected[0].value = v)],
    ['expected.tolerance', (d, v) => (d.steps[0].failure.conditions[0].expected[0].tolerance = v)],
    ['compared.value', (d, v) => (d.steps[0].failure.conditions[0].compared[0].value = v)],
    ['compared.sample_ms', (d, v) => (d.steps[0].failure.conditions[0].compared[0].sample_ms = v)],
    ['writes.at_ms', (d, v) => (d.steps[0].failure.writes[0].at_ms = v)],
    ['writes.value', (d, v) => (d.steps[0].failure.writes[0].value = v)],
    ['can_evidence.at_ms', (d, v) => (d.steps[0].can_evidence.at_ms = v)],
    ['can_evidence.observable_at_ms', (d, v) => (d.steps[0].can_evidence.observable_at_ms = v)],
  ];
  for (const [label, mutate] of mutators) {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const cand = globalThis.structuredClone(base);
      mutate(cand, bad);
      const res = readTimeline(cand);
      assert.equal(res.timeline, undefined, `${label}=${String(bad)} should fail`);
      assert.ok(typeof res.error === 'string' && res.error.length > 0);
    }
  }
});

test('writes[].at_ms omitted is allowed while explicit null is rejected, and omitted condition indices default and reject collisions', () => {
  const writeBase = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: { file: 's.yaml', name: 'w', status: 'failed', failed_at_ms: 20 },
    variables: [],
    steps: [
      {
        index: 1,
        kind: 'set',
        status: 'failed',
        at_ms: 20,
        failure: {
          at_ms: 20,
          code: 'scenario-write',
          conditions: [],
          writes: [{ variable: 'Body.mode', point: 0, applied: false }],
          write: 0,
        },
      },
    ],
    series: [],
  };
  assert.equal(readTimeline(writeBase).error, undefined);
  assert.equal(diffTimelines(writeBase, writeBase).identical, true);

  const writeWithNullAtMs = globalThis.structuredClone(writeBase);
  writeWithNullAtMs.steps[0].failure.writes[0].at_ms = null;
  assert.notEqual(readTimeline(writeWithNullAtMs).error, undefined);

  const condBase = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: { file: 's.yaml', name: 'c', status: 'failed', failed_at_ms: 100 },
    variables: [],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        at_ms: 100,
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              variable: 'Ecu.a',
              expected: [{ op: 'eq', value: 1, tolerance: null }],
              actual: 0,
              sample_ms: 100,
            },
            {
              variable: 'Ecu.b',
              expected: [{ op: 'eq', value: 2, tolerance: null }],
              actual: 0,
              sample_ms: 100,
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [],
  };
  const parsedCond = readTimeline(condBase);
  assert.equal(parsedCond.error, undefined);
  assert.deepEqual(
    parsedCond.timeline.steps[0].failure.conditions.map((c) => c.condition),
    [0, 1],
  );

  const colliding = globalThis.structuredClone(condBase);
  colliding.steps[0].failure.conditions[1].condition = 0;
  assert.notEqual(readTimeline(colliding).error, undefined);
});

test('diffTimelines structural comparison is independent of expected[] / compared[] object key order', () => {
  const before = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: { file: 's.yaml', name: 'ko', status: 'failed', failed_at_ms: 100 },
    variables: [],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'failed',
        at_ms: 100,
        code: 'scenario-failed',
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Ecu.x',
              expected: [{ op: 'near', value: 10, tolerance: 0.5 }],
              actual: 9,
              sample_ms: 100,
              compared: [{ variable: 'Ecu.y', value: 10, sample_ms: 100 }],
            },
          ],
          writes: [],
          write: null,
        },
      },
    ],
    series: [],
  };
  const after = {
    ...before,
    steps: [
      {
        ...before.steps[0],
        failure: {
          ...before.steps[0].failure,
          conditions: [
            {
              condition: 0,
              variable: 'Ecu.x',
              expected: [{ tolerance: 0.5, value: 10, op: 'near' }],
              actual: 9,
              sample_ms: 100,
              compared: [{ sample_ms: 100, value: 10, variable: 'Ecu.y' }],
            },
          ],
        },
      },
    ],
  };

  const diff = diffTimelines(before, after);
  assert.equal(diff.identical, true);
  assert.deepEqual(diff.stepDiffs, []);
});

test('earliestDivergenceMs considers step at_ms when only step text changed', () => {
  const tc = SHARED_FIXTURE.diff_cases.find(
    (c) => c.id === 'rc1_ex_b_text_only_change_and_added_removed_steps',
  );
  assert.ok(tc);
  const diff = diffTimelines(tc.before, tc.after);
  assert.equal(diff.identical, false);
  assert.equal(earliestDivergenceMs(diff), 2500);
});

test('diffTimelines detects watch.combinator changes and diffs same-variable multi-branch any: failures', () => {
  const makeTl = ({ status, combinator, actual }) => ({
    vehicle_sil_timeline: 4,
    vehicle_sil: '0.16.0',
    file: 'simulation.yaml',
    variant: null,
    params: [],
    time_step_ms: 10,
    recorded_to_ms: 20,
    scenario: {
      file: 'any.yaml',
      name: 'any',
      status,
      over_at_ms: 30,
      end_ms: null,
      ...(status === 'failed' ? { failed_at_ms: 20 } : {}),
    },
    variables: [{ name: 'Engine.speed', participant: 'Engine', type: 'real', watched: true }],
    steps: [
      {
        index: 1,
        kind: 'expect',
        text: 'expect any(Engine.speed lt 10 or Engine.speed gt 20)',
        status,
        start_ms: 20,
        at_ms: 20,
        end_ms: 20,
        code: status === 'failed' ? 'scenario-failed' : null,
        watch: {
          mode: 'at',
          ...(combinator !== undefined ? { combinator } : {}),
          from_ms: 20,
          to_ms: null,
          conditions: [
            { variable: 'Engine.speed', compare: [{ op: 'lt', value: 10, tolerance: null }] },
            { variable: 'Engine.speed', compare: [{ op: 'gt', value: 20, tolerance: null }] },
          ],
        },
        failure:
          status === 'failed'
            ? {
                at_ms: 20,
                code: 'scenario-failed',
                conditions: [
                  {
                    condition: 0,
                    variable: 'Engine.speed',
                    expected: [{ op: 'lt', value: 10, tolerance: null }],
                    actual,
                    sample_ms: 20,
                  },
                  {
                    condition: 1,
                    variable: 'Engine.speed',
                    expected: [{ op: 'gt', value: 20, tolerance: null }],
                    actual,
                    sample_ms: 20,
                  },
                ],
                writes: [],
                write: null,
              }
            : null,
      },
    ],
    series: [
      {
        variable: 'Engine.speed',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 2,
        first_ms: 0,
        last_ms: 20,
        not_applied_from: null,
        points: [
          [0, actual],
          [20, actual],
        ],
      },
    ],
    lines: [],
    findings: [],
    limits: { points_per_series: 100000, points_total: 1000000, dropped: [] },
  });

  const passAny = makeTl({ status: 'passed', combinator: 'any', actual: 5 });
  const passAllOmitted = makeTl({ status: 'passed', combinator: undefined, actual: 5 });
  const passAllExplicit = makeTl({ status: 'passed', combinator: 'all', actual: 5 });

  assert.equal(diffTimelines(passAny, JSON.parse(JSON.stringify(passAny))).identical, true);
  assert.equal(diffTimelines(passAllOmitted, passAllExplicit).identical, true);

  const combDiff = diffTimelines(passAllOmitted, passAny);
  assert.equal(combDiff.identical, false);
  assert.equal(combDiff.stepDiffs.length, 1);
  assert.equal(combDiff.stepDiffs[0].beforeWatchCombinator, 'all');
  assert.equal(combDiff.stepDiffs[0].afterWatchCombinator, 'any');

  // Watchless step (watch: null) vs any: step reports beforeWatchCombinator: null -> 'any'.
  const setStep = JSON.parse(JSON.stringify(passAllOmitted));
  setStep.steps[0].kind = 'set';
  setStep.steps[0].text = 'set Engine.speed = 5';
  setStep.steps[0].watch = null;
  const setVsAny = diffTimelines(setStep, passAny);
  assert.equal(setVsAny.identical, false);
  assert.equal(setVsAny.stepDiffs[0].beforeWatchCombinator, null);
  assert.equal(setVsAny.stepDiffs[0].afterWatchCombinator, 'any');

  const failA = makeTl({ status: 'failed', combinator: 'any', actual: 15 });
  const failB = makeTl({ status: 'failed', combinator: 'any', actual: 16 });
  assert.equal(diffTimelines(failA, JSON.parse(JSON.stringify(failA))).identical, true);
  const failDiff = diffTimelines(failA, failB);
  assert.equal(failDiff.identical, false);
  assert.deepEqual(
    failDiff.stepDiffs[0].conditionDiffs.map((c) => c.condition),
    [0, 1],
  );
  assert.equal(failDiff.stepDiffs[0].conditionDiffs[0].afterActual, 16);
  assert.equal(failDiff.stepDiffs[0].conditionDiffs[1].afterActual, 16);

  // Separate-step coexistence of transition: (compare: []) and any: in the same timeline.
  const makeCoexist = ({ status, actual }) => {
    const tl = makeTl({ status, combinator: 'any', actual });
    tl.variables.push({
      name: 'Dashboard.engine_lost',
      participant: 'Dashboard',
      type: 'bool',
      causality: 'output',
      watched: true,
    });
    tl.series.push({
      variable: 'Dashboard.engine_lost',
      source: 'sampled',
      encoding: 'raw',
      last_ms: 20,
      t_ms: [0, 10],
      values: [false, true],
    });
    const transStep = {
      index: 0,
      line: 3,
      kind: 'wait_until',
      text: 'wait_until Dashboard.engine_lost transition rising (timeout 20 ms)',
      status: 'passed',
      start_ms: 0,
      at_ms: 10,
      end_ms: 20,
      code: '',
      message: '',
      watch: {
        mode: 'once',
        from_ms: 0,
        to_ms: 20,
        conditions: [{ variable: 'Dashboard.engine_lost', compare: [], transition: 'rising' }],
      },
      failure: null,
    };
    const anyStep = { ...tl.steps[0], index: 1 };
    tl.steps = [transStep, anyStep];
    return tl;
  };
  const coPass = makeCoexist({ status: 'passed', actual: 5 });
  const coFail = makeCoexist({ status: 'failed', actual: 15 });
  assert.equal(diffTimelines(coPass, JSON.parse(JSON.stringify(coPass))).identical, true);
  const coDiff = diffTimelines(coPass, coFail);
  assert.equal(coDiff.identical, false);
  assert.deepEqual(
    coDiff.stepDiffs.map((s) => s.index),
    [1],
  );
  assert.deepEqual(
    coDiff.stepDiffs[0].conditionDiffs.map((c) => c.condition),
    [0, 1],
  );
});
