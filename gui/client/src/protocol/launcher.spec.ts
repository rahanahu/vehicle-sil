import {
  PASSED_THROUGH,
  RECORDS,
  UNKNOWN_EVENTS,
  analyzeLauncherReach,
  rawOf,
} from '../testing/launcher-reach';
import { httpExamples, protocolExamples, webSocketExamples } from '../testing/protocol-examples';
import { readCheckResult, readLauncherEvent, readRunResult } from './launcher';
import { ProtocolError, Unreadable } from './read';

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

describe('the keys of the launcher objects', () => {
  it('all reach what the parsers return, as typed fields or in raw (the untyped ones are listed)', async () => {
    const reach = analyzeLauncherReach(await httpExamples(), await webSocketExamples());
    for (const kind of ['check result', 'run result', 'finding', 'event check', 'event result']) {
      expect(reach.kinds, `the examples have no whole ${kind}`).toContain(kind);
    }
    expect(
      [...reach.notRaw].filter((key) => !RECORDS.includes(key)).sort(),
      'the parsers in protocol/launcher.ts returned objects whose raw is not the launcher object they read: wrap ' +
        'the object the parser returns in withRaw(f, {...})',
    ).toEqual([]);
    expect(
      [...reach.lost].sort(),
      'the examples have keys of launcher objects that the parsers in protocol/launcher.ts neither type nor keep ' +
        'in raw: read them in the parser, or wrap the object it returns in withRaw(f, {...})',
    ).toEqual([]);
    expect(
      [...reach.untyped].filter((key) => !PASSED_THROUGH.includes(key)).sort(),
      'the examples have keys of launcher objects that the parsers do not type (screens find them only in raw): ' +
        'type them in protocol/launcher.ts if screens need them, or add them to PASSED_THROUGH in launcher-reach.ts',
    ).toEqual([]);
    expect(
      PASSED_THROUGH.filter((key) => !reach.untyped.has(key)).sort(),
      'PASSED_THROUGH lists keys that no example has, or that the parsers now type: remove them from it',
    ).toEqual([]);
    expect(
      [...reach.unknownEvents].sort(),
      'the examples have launcher events that readLauncherEvent does not know (it skips them): read them in the ' +
        'parser, or add them to UNKNOWN_EVENTS in launcher-reach.ts',
    ).toEqual(Object.keys(UNKNOWN_EVENTS).sort());
  });
});

/** The run result of the `result` event in an example. */
async function exampleRunResult(name: string): Promise<Fields> {
  const example = (await protocolExamples()).get(name) as { server: unknown[] };
  for (const message of example.server) {
    if (isObject(message) && isObject(message['event']) && message['event']['event'] === 'result') {
      return message['event']['result'] as Fields;
    }
  }
  throw new Error(`${name} has no result event`);
}

describe('raw of the launcher objects', () => {
  it('holds a key the library does not know, and stays out of JSON, keys and spreading', async () => {
    const launcher = { ...(await exampleRunResult('ws-pass')), future: { kind: 'new', n: [1, 2] } };
    const result = readRunResult(launcher, 'result');
    expect(result.raw).toBe(launcher);
    expect(result.raw?.['future']).toEqual({ kind: 'new', n: [1, 2] });
    expect(Object.keys(result)).not.toContain('raw');
    expect(JSON.stringify(result)).not.toContain('"raw"');
    expect({ ...result }.raw).toBeUndefined();
    expect(() => {
      (result as { raw?: unknown }).raw = {};
    }).toThrow(TypeError);
  });

  it('types the traffic, the log file and the role', async () => {
    const result = readRunResult(await exampleRunResult('ws-pass'), 'result');
    const network = result.traffic?.networks[0];
    expect(network?.name).toBe('J1939_CAN');
    expect(network?.delivered).toBe(true);
    expect(network?.participants.map((p) => [p.name, p.frames_sent, p.frames_received])).toEqual([
      ['Engine', 11, 0],
      ['Dashboard', 0, 11],
    ]);
    expect(result.traffic?.unplaced).toEqual([
      { participant: 'Logger', reason: 'no_control_link' },
    ]);
    expect(result.participants.map((p) => p.log)).toContain(null);
    const checked = (await httpExamples()).find((e) => e.name === 'check-passed');
    const check = readCheckResult((checked?.response as { check: Fields }).check, 'check');
    expect(check.participants.map((p) => p.role)).toContain('ecu');
  });

  it('reads the check of a run result, which has no participants and networks', async () => {
    const launcher = await exampleRunResult('ws-pass');
    const raw = launcher['check'] as Fields;
    expect(raw).not.toHaveProperty('participants');
    expect(raw).not.toHaveProperty('networks');
    const u = new Unreadable('result');
    const result = readRunResult(launcher, 'result', u);
    expect(u.parts).toEqual([]);
    expect(result.check?.result).toBe('passed');
    expect(result.check?.findings.map((f) => f.code)).toEqual(['not-checked']);
    expect(result.check?.raw).toBe(raw);
    // The check itself must still have them
    expect(() => readCheckResult(raw, 'check')).toThrow(ProtocolError);
  });

  it('is null for an older launcher that does not write the typed keys', async () => {
    const older: Fields = { ...(await exampleRunResult('ws-pass')) };
    delete older['traffic'];
    const result = readRunResult(older, 'result');
    expect(result.traffic).toBeNull();
  });

  it('does not loosen the typed keys: a typed key of the wrong type is still an error', async () => {
    const launcher = await exampleRunResult('ws-pass');
    const traffic = launcher['traffic'] as Fields;
    const network = (traffic['networks'] as Fields[])[0];
    expect(() => readRunResult({ ...launcher, traffic: 'none' }, 'result')).toThrow(ProtocolError);
    expect(() =>
      readRunResult(
        { ...launcher, traffic: { ...traffic, networks: [{ ...network, delivered: 'yes' }] } },
        'r',
      ),
    ).toThrow(/r\.traffic\.networks\[0\]\.delivered/);
    const u = new Unreadable('result');
    const partly = readRunResult({ ...launcher, traffic: 'none' }, 'result', u);
    expect(partly.traffic).toBeNull();
    expect(u.parts).toEqual(['traffic']);
  });

  it('types step, description and enum items on check variables, and handles older or nullable inputs', async () => {
    const checkExample = (await httpExamples()).find((e) => e.name === 'check-text');
    const checkRaw = (checkExample?.response as { check: Fields }).check;
    const parsed = readCheckResult(checkRaw, 'check');
    const engine = parsed.participants.find((p) => p.name === 'Engine');
    const mode = engine?.variables?.find((v) => v.name === 'engine.mode');
    expect(mode).toMatchObject({
      name: 'engine.mode',
      type: 'enum',
      step: null,
      description: 'operating mode',
    });
    expect(mode?.items?.length).toBeGreaterThan(0);
    expect(mode?.items?.[0]).toEqual({ name: 'off', value: 0 });
    expect(mode?.items?.[0]?.raw).toEqual({ name: 'off', value: 0 });

    const withStep = readCheckResult(
      {
        vehicle_sil_check: 2,
        file: 'sim.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        participants: [
          {
            name: 'Engine',
            line: 1,
            required: true,
            enabled: true,
            step_ms: 10,
            status: 'described',
            variables: [
              {
                name: 'engine.throttle',
                type: 'real',
                causality: 'input',
                unit: '%',
                min: 0,
                max: 100,
                step: 0.5,
                description: 'throttle pedal',
                items: [],
                builtin: false,
              },
              {
                // Optional step, description and items omitted; builtin is required
                name: 'engine.legacy',
                type: 'integer',
                causality: 'output',
                builtin: false,
              },
              {
                // Explicit nulls
                name: 'engine.nullable',
                type: 'enum',
                causality: 'input',
                step: null,
                description: null,
                items: null,
                builtin: true,
              },
            ],
            control: null,
          },
        ],
        networks: [],
        findings: [],
        scenario: null,
      },
      'check',
    );
    expect(withStep.participants[0]?.variables).toEqual([
      {
        name: 'engine.throttle',
        type: 'real',
        causality: 'input',
        unit: '%',
        min: 0,
        max: 100,
        step: 0.5,
        description: 'throttle pedal',
        items: [],
        builtin: false,
      },
      {
        name: 'engine.legacy',
        type: 'integer',
        causality: 'output',
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        items: [],
        builtin: false,
      },
      {
        name: 'engine.nullable',
        type: 'enum',
        causality: 'input',
        unit: '',
        min: null,
        max: null,
        step: null,
        description: null,
        items: null,
        builtin: true,
      },
    ]);

    expect(() =>
      readCheckResult(
        {
          vehicle_sil_check: 2,
          file: 'sim.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          stop_at_ms: null,
          participants: [
            {
              name: 'Engine',
              line: 1,
              required: true,
              enabled: true,
              step_ms: 10,
              status: 'described',
              variables: [
                {
                  name: 'engine.mode',
                  type: 'enum',
                  causality: 'input',
                  items: [{ name: 'off', value: 1.5 }],
                },
              ],
              control: null,
            },
          ],
          networks: [],
          findings: [],
          scenario: null,
        },
        'check',
      ),
    ).toThrow(ProtocolError);
  });

  it('reads handed_over, scenario_over_at_ms, and scenario end_ms with fallback for older launchers', () => {
    const state = readLauncherEvent(
      {
        event: 'state',
        seq: 5,
        t_ms: 500,
        rev: 3,
        phase: 'running',
        paused: true,
        paused_at_ms: 500,
        holding: false,
        speed: 1,
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
        allowed: {},
        outside: [],
      },
      'event',
      true,
    );
    expect(state).toMatchObject({
      event: 'state',
      handed_over: true,
      scenario_over_at_ms: 500,
    });
    expect(state?.unreadable).toBeUndefined();

    const legacyState = readLauncherEvent(
      {
        event: 'state',
        seq: 6,
        t_ms: 600,
        rev: 4,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: null,
        scenario: false,
        allowed: {},
      },
      'event',
      true,
    );
    expect(legacyState).toMatchObject({
      event: 'state',
      handed_over: false,
      scenario_over_at_ms: null,
    });
    expect(legacyState?.unreadable).toBeUndefined();

    const badState = readLauncherEvent(
      {
        event: 'state',
        seq: 7,
        t_ms: 700,
        rev: 5,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: null,
        scenario: true,
        handed_over: 'yes',
        scenario_over_at_ms: 'bad',
        allowed: {},
      },
      'event',
      true,
    );
    expect(badState).toMatchObject({
      handed_over: false,
      scenario_over_at_ms: null,
      unreadable: ['state.handed_over', 'state.scenario_over_at_ms'],
    });

    const uCheck = new Unreadable('check');
    const checkWithEndMs = readCheckResult(
      {
        vehicle_sil_check: 2,
        file: 'sim.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        participants: [],
        networks: [],
        findings: [],
        scenario: { file: 'scenarios/a.yaml', name: 'a', steps: 2, end_ms: 1500 },
      },
      'check',
      uCheck,
    );
    expect(checkWithEndMs.scenario?.end_ms).toBe(1500);
    expect(uCheck.parts).toEqual([]);

    const uResult = new Unreadable('result');
    const resultWithEndMs = readRunResult(
      {
        vehicle_sil_run: 3,
        result: 'passed',
        end: 'completed',
        ok: true,
        message: 'ok',
        errors: 0,
        warnings: 0,
        notes: 0,
        simulation: 'ended',
        interrupted_by: null,
        timing: null,
        participants: [],
        findings: [],
        check: null,
        scenario: {
          file: 'scenarios/a.yaml',
          name: 'a',
          status: 'passed',
          over_at_ms: 1500,
          end_ms: 1500,
          steps: [],
        },
      },
      'result',
      uResult,
    );
    expect(resultWithEndMs.scenario?.end_ms).toBe(1500);
    expect(uResult.parts).toEqual([]);
  });

  it('reads step file, name, call_stack (with raw) and scenario case with fallback on legacy or malformed inputs', () => {
    const rawFrame = {
      file: 'scenarios/cases.yaml',
      line: 31,
      name: 'run load check',
      params: { throttle: 50, ok: true, label: '定格' },
    };
    const ev = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 10,
        t_ms: 100,
        index: 1,
        file: 'scenarios/templates/check.yaml',
        line: 22,
        kind: 'set',
        name: '定格: apply',
        text: 'set Engine.engine.throttle = 50',
        status: 'skipped',
        start_ms: 0,
        at_ms: null,
        end_ms: 0,
        code: 'scenario-skipped',
        message: 'absent',
        call_stack: [rawFrame],
      },
      'event',
      true,
    );
    expect(ev?.event).toBe('scenario_step');
    if (ev?.event === 'scenario_step') {
      expect(ev.step.file).toBe('scenarios/templates/check.yaml');
      expect(ev.step.name).toBe('定格: apply');
      expect(ev.step.status).toBe('skipped');
      expect(ev.step.call_stack).toEqual([rawFrame]);
      expect(rawOf(ev.step.call_stack?.[0])).toBe(rawFrame);
    }
    expect(ev?.unreadable).toBeUndefined();

    const chk = readCheckResult(
      {
        vehicle_sil_check: 2,
        file: 'sim.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        participants: [],
        networks: [],
        findings: [],
        scenario: { file: 'scenarios/cases.yaml', name: 'cases', case: '定格', steps: 1 },
      },
      'check',
    );
    expect(chk.scenario?.case).toBe('定格');

    const res = readRunResult(
      {
        vehicle_sil_run: 3,
        result: 'passed',
        end: 'completed',
        ok: true,
        message: 'ok',
        errors: 0,
        warnings: 0,
        notes: 0,
        simulation: 'ended',
        interrupted_by: null,
        timing: null,
        participants: [],
        findings: [],
        check: null,
        scenario: {
          file: 'scenarios/cases.yaml',
          name: 'cases',
          case: '上限直前',
          status: 'passed',
          over_at_ms: 100,
          steps: [{ index: 1, line: 5, kind: 'set', text: 'set', status: 'passed' }],
        },
      },
      'result',
    );
    expect(res.scenario?.case).toBe('上限直前');
    expect(res.scenario?.steps[0]).toMatchObject({ file: null, name: null, call_stack: null });

    const badEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 11,
        t_ms: 110,
        index: 1,
        kind: 'set',
        text: 'set',
        status: 'passed',
        file: 123,
        name: ['bad'],
        call_stack: [
          { file: 'a.yaml', line: 'bad', name: null, params: { inf: Number.POSITIVE_INFINITY } },
        ],
      },
      'event',
      true,
    );
    expect(badEv?.event).toBe('scenario_step');
    if (badEv?.event === 'scenario_step') {
      expect(badEv.step.file).toBeNull();
      expect(badEv.step.name).toBeNull();
      expect(badEv.step.call_stack?.[0]).toEqual({
        file: 'a.yaml',
        line: null,
        name: null,
        params: {},
      });
    }
    expect(badEv?.unreadable).toEqual([
      'scenario_step.file',
      'scenario_step.name',
      'scenario_step.call_stack.line',
      'scenario_step.call_stack.params.inf',
    ]);
  });
});
