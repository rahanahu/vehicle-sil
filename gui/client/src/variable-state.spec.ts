import {
  appliedRangeValue,
  hasRange,
  isWriteError,
  missingVariables,
  normalizeNumberText,
  parseVariableNumber,
  pendingVariablePeers,
  sameCondition,
  validateVariableNumber,
  valueCondition,
  writeBlock,
  type ValueCondition,
  type WriteStatus,
} from './variable-state';
import { VariableInfo, VariablesState } from './variables';

const info = (fields: Partial<VariableInfo>): VariableInfo => ({
  name: 'x',
  type: 'real',
  role: 'input',
  writable: true,
  builtin: false,
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const OUTPUT = { role: 'output', writable: false } as const;

describe('the condition of a value and whether it can be written', () => {
  const reading = { value: 1, sampleMs: 100, simMs: 100, paused: false };
  const base = { status: 'ready', known: true, connected: true, peerConnected: true } as const;

  it('tells a value that is missing, waited for, live, of a stopped time, old or the last of a run', () => {
    expect(
      valueCondition({ ...base, status: 'unknown', known: false, reading: undefined }).kind,
    ).toBe('unavailable');
    expect(valueCondition({ ...base, known: false, reading: undefined }).kind).toBe('missing');
    expect(valueCondition({ ...base, reading: undefined }).kind).toBe('waiting');
    expect(valueCondition({ ...base, reading }).kind).toBe('live');
    expect(valueCondition({ ...base, reading: { ...reading, paused: true } }).kind).toBe('paused');
    expect(valueCondition({ ...base, reading, connected: false })).toMatchObject({
      kind: 'stale',
      why: 'connection',
    });
    expect(valueCondition({ ...base, reading, status: 'connecting' })).toMatchObject({
      kind: 'stale',
      why: 'reconnecting',
    });
    // Kept reading after a reconnect to the same run stays stale until refreshed, without masking active faults or ended
    expect(valueCondition({ ...base, reading, awaitingRefresh: true })).toMatchObject({
      kind: 'stale',
      why: 'connection',
    });
    expect(
      valueCondition({ ...base, reading, status: 'connecting', awaitingRefresh: true }),
    ).toMatchObject({
      kind: 'stale',
      why: 'reconnecting',
    });
    expect(
      valueCondition({ ...base, reading, peerConnected: false, awaitingRefresh: true }),
    ).toMatchObject({
      kind: 'stale',
      why: 'peer',
    });
    expect(
      valueCondition({ ...base, reading, readFailing: true, awaitingRefresh: true }),
    ).toMatchObject({
      kind: 'stale',
      why: 'reading',
    });
    expect(valueCondition({ ...base, reading, status: 'ended', awaitingRefresh: true }).kind).toBe(
      'ended',
    );
    expect(valueCondition({ ...base, reading, peerConnected: false })).toMatchObject({
      kind: 'stale',
      why: 'peer',
    });
    // Reading values keeps failing (a reason while still ready): the last value read is stale
    expect(valueCondition({ ...base, reading, readFailing: true })).toMatchObject({
      kind: 'stale',
      why: 'reading',
    });
    expect(valueCondition({ ...base, reading, status: 'ended', readFailing: true }).kind).toBe(
      'ended',
    );
    expect(valueCondition({ ...base, reading, status: 'ended', peerConnected: false }).kind).toBe(
      'ended',
    );
  });

  it('distinguishes stop-point lag from read failures on the same cached sample', () => {
    const input = {
      ...base,
      reading,
      pauseStopPoint: {
        paused: true,
        pausedAtNs: 500_000_000n,
        timeEpoch: 2,
        holding: false,
      },
    };
    const waiting = valueCondition(input);
    const failed = valueCondition({ ...input, readFailing: true });
    expect(sameCondition(waiting, failed)).toBe(false);
    expect(failed).toEqual({ kind: 'stale', why: 'reading', reading });
  });

  it('downgrades paused reading to live when simulation resumes past its time_epoch', () => {
    const pausedEpoch4 = { ...reading, paused: true, timeEpoch: 4, simNs: 100_000_000n };
    // Resumed to time_epoch 5 -> older epoch 4 paused reading becomes live immediately
    expect(
      valueCondition({
        ...base,
        reading: pausedEpoch4,
        pauseStopPoint: { paused: false, pausedAtNs: null, timeEpoch: 5, holding: false },
      }),
    ).toEqual({ kind: 'live', reading: pausedEpoch4 });

    // Without timeEpoch or with equal/newer timeEpoch, paused reading stays paused (pre-state delivery)
    const pausedNoEpoch = { ...reading, paused: true };
    expect(
      valueCondition({
        ...base,
        reading: pausedNoEpoch,
        pauseStopPoint: { paused: false, pausedAtNs: null, timeEpoch: 5, holding: false },
      }),
    ).toEqual({ kind: 'paused', reading: pausedNoEpoch });

    const pausedNewerEpoch = { ...reading, paused: true, timeEpoch: 6, simNs: 200_000_000n };
    expect(
      valueCondition({
        ...base,
        reading: pausedNewerEpoch,
        pauseStopPoint: { paused: false, pausedAtNs: null, timeEpoch: 5, holding: false },
      }),
    ).toEqual({ kind: 'paused', reading: pausedNewerEpoch });
  });

  it('lets a parameter be written only before the first step', () => {
    const parameter = info({ role: 'parameter' });
    const ready = {
      status: 'ready',
      connected: true,
      peerConnected: true,
      launcherRefuses: false,
    } as const;
    expect(writeBlock({ ...ready, info: parameter, beforeStart: true })).toBeNull();
    expect(writeBlock({ ...ready, info: parameter, beforeStart: false })).toBe('parameter');
    expect(writeBlock({ ...ready, info: info({}), beforeStart: false })).toBeNull();
    expect(writeBlock({ ...ready, info: info(OUTPUT), beforeStart: true })).toBe('read-only');
    expect(writeBlock({ ...ready, info: undefined, beforeStart: true })).toBe('missing');
    expect(writeBlock({ ...ready, peerConnected: false, info: info({}), beforeStart: true })).toBe(
      'peer-disconnected',
    );
    expect(writeBlock({ ...ready, connected: false, info: info({}), beforeStart: true })).toBe(
      'disconnected',
    );
    expect(writeBlock({ ...ready, status: 'ended', info: info({}), beforeStart: false })).toBe(
      'ended',
    );
    expect(writeBlock({ ...ready, status: 'failed', info: info({}), beforeStart: false })).toBe(
      'not-ready',
    );
  });

  it("puts the launcher's answer after the facts of the variable and before the client's prediction", () => {
    const ready = { status: 'ready', connected: true, launcherRefuses: true } as const;
    // The launcher refuses: a parameter says so, not "start the run paused" (which would not help)
    expect(
      writeBlock({
        ...ready,
        info: info({ role: 'parameter' }),
        beforeStart: false,
        peerConnected: true,
      }),
    ).toBe('launcher');
    expect(writeBlock({ ...ready, info: info({}), beforeStart: true, peerConnected: true })).toBe(
      'launcher',
    );
    expect(
      writeBlock({ ...ready, info: info(OUTPUT), beforeStart: true, peerConnected: true }),
    ).toBe('read-only');
    expect(writeBlock({ ...ready, info: info({}), beforeStart: true, peerConnected: false })).toBe(
      'peer-disconnected',
    );
    expect(
      writeBlock({
        ...ready,
        status: 'ended',
        info: info({}),
        beforeStart: true,
        peerConnected: true,
      }),
    ).toBe('ended');
  });

  it('compares two conditions by their kind, value and reason', () => {
    const other = { ...reading };
    expect(sameCondition({ kind: 'live', reading }, { kind: 'live', reading })).toBe(true);
    expect(sameCondition({ kind: 'live', reading }, { kind: 'live', reading: other })).toBe(false);
    expect(sameCondition({ kind: 'live', reading }, { kind: 'paused', reading })).toBe(false);
    expect(
      sameCondition(
        { kind: 'stale', reading, why: 'peer' },
        { kind: 'stale', reading, why: 'connection' },
      ),
    ).toBe(false);
    expect(
      sameCondition(
        { kind: 'unavailable', status: 'unknown' },
        { kind: 'unavailable', status: 'unknown' },
      ),
    ).toBe(true);
    expect(
      sameCondition(
        { kind: 'unavailable', status: 'unknown' },
        { kind: 'unavailable', status: 'failed' },
      ),
    ).toBe(false);
    expect(sameCondition({ kind: 'waiting' }, { kind: 'waiting' })).toBe(true);
  });

  it('tells a failed write by its sentence, and a range by both of its ends', () => {
    expect(isWriteError({ kind: 'applied', at_ms: 1 })).toBe(false);
    expect(isWriteError({ kind: 'invalid', message: 'x' })).toBe(true);
    expect(isWriteError({ kind: 'no-answer', message: 'x', code: null })).toBe(true);
    expect(hasRange({ min: 0, max: 100 })).toBe(true);
    expect(hasRange({ min: null, max: 100 })).toBe(false);
    expect(hasRange({ min: 5, max: 5 })).toBe(false);
  });

  it('normalizes and validates variable numbers consistently (safe integers, full-width, bounds)', () => {
    expect(normalizeNumberText('　－１２．５　')).toBe('-12.5');
    expect(normalizeNumberText('  ＋４２ ')).toBe('+42');

    const intVar = { type: 'integer', min: null, max: null };
    const rangedInt = { type: 'integer', min: 1, max: 10 };
    const realVar = { type: 'real', min: null, max: null };

    expect(parseVariableNumber(intVar, '')).toEqual({ problem: 'not-a-number' });
    expect(parseVariableNumber(intVar, '　')).toEqual({ problem: 'not-a-number' });
    expect(parseVariableNumber(intVar, 'Infinity')).toEqual({ problem: 'not-a-number' });
    expect(parseVariableNumber(intVar, '2.5')).toEqual({ problem: 'not-integer' });
    expect(parseVariableNumber(intVar, '1e20')).toEqual({ problem: 'not-integer' });
    expect(parseVariableNumber(intVar, '１ｅ２０')).toEqual({ problem: 'not-integer' });
    expect(validateVariableNumber(intVar, Number.MAX_SAFE_INTEGER + 1)).toEqual({
      problem: 'not-integer',
    });
    expect(validateVariableNumber(intVar, -(Number.MAX_SAFE_INTEGER + 1))).toEqual({
      problem: 'not-integer',
    });
    expect(validateVariableNumber(intVar, Number.MAX_SAFE_INTEGER)).toEqual({
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(validateVariableNumber(intVar, Number.MIN_SAFE_INTEGER)).toEqual({
      value: Number.MIN_SAFE_INTEGER,
    });
    expect(parseVariableNumber(intVar, '　－４２　')).toEqual({ value: -42 });

    expect(parseVariableNumber(rangedInt, '0')).toEqual({ problem: 'below' });
    expect(parseVariableNumber(rangedInt, '１１')).toEqual({ problem: 'above' });
    expect(parseVariableNumber({ type: 'integer', min: 10, max: 5 }, '7')).toEqual({
      problem: 'invalid-range',
    });
    expect(parseVariableNumber({ type: 'integer', min: 5, max: 5 }, '5')).toEqual({ value: 5 });

    expect(parseVariableNumber(realVar, '１２．５')).toEqual({ value: 12.5 });
    expect(parseVariableNumber(realVar, '1e20')).toEqual({ value: 1e20 });

    // Negative zero normalizes to +0; non-finite bounds fail closed as invalid-range
    const zeroFromText = parseVariableNumber(realVar, '-0');
    expect('value' in zeroFromText && Object.is(zeroFromText.value, 0)).toBe(true);
    const zeroFromNum = validateVariableNumber(intVar, -0);
    expect('value' in zeroFromNum && Object.is(zeroFromNum.value, 0)).toBe(true);
    expect(validateVariableNumber({ type: 'real', min: Number.NaN, max: 10 }, 5)).toEqual({
      problem: 'invalid-range',
    });
    expect(
      validateVariableNumber({ type: 'real', min: 0, max: Number.POSITIVE_INFINITY }, 5),
    ).toEqual({
      problem: 'invalid-range',
    });
  });

  it('reports missingVariables only once the run catalog is authoritative and never flags availability=unknown', () => {
    const pumpVar = info({ name: 'pump.actual_output', role: 'output', writable: false });
    const baseState: VariablesState = {
      run_id: 'run-1',
      status: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [{ name: 'Pump', connected: true, step0_eligible: true, variables: [pumpVar] }],
      peers_omitted: 0,
      variables_omitted: 0,
      availability: new Map([['Pump', new Map([['pump.actual_output', 'unknown']])]]),
    };

    const typoRefs = [
      { peer: 'Pump', name: 'pump.actual_outpu' },
      { peer: 'Pump', name: 'pump.actual_output' },
      { peer: 'Pump', name: 'pump.actual_outpu' },
    ];

    // Not authoritative yet -> never warn during startup, connection wait, or failed (nor for a legacy `off`)
    for (const status of ['unknown', 'connecting', 'off', 'failed'] as const) {
      expect(missingVariables(typoRefs, { ...baseState, status })).toEqual([]);
    }

    // Authoritative ready catalog: flags deduplicated typo, never flags known variable with availability='unknown'
    expect(missingVariables(typoRefs, baseState)).toEqual(['Pump.pump.actual_outpu']);
    expect(missingVariables([{ peer: 'Pump', name: 'pump.actual_output' }], baseState)).toEqual([]);

    // Authoritative ended catalog also flags typos, including misspelled peer names
    expect(
      missingVariables([{ peer: 'Pum', name: 'pump.actual_output' }], {
        ...baseState,
        status: 'ended',
      }),
    ).toEqual(['Pum.pump.actual_output']);

    // Truncated server catalog -> do not emit false positives
    expect(missingVariables(typoRefs, { ...baseState, peers_omitted: 1 })).toEqual([]);
    expect(missingVariables(typoRefs, { ...baseState, variables_omitted: 1 })).toEqual([]);
  });

  it('defers missingVariables for configured late-connecting peers while still catching connected-peer typos and unknown peers', () => {
    const engineSpeed = info({ name: 'speed', role: 'output', writable: false });
    const pumpSpeed = info({ name: 'speed', role: 'output', writable: false });
    const session = {
      state: 'running' as const,
      launcher: {
        running: true,
        mode: 'cold' as const,
        processAlive: true,
        exitCode: null,
        signal: null,
        silentSeconds: null,
      },
      result: null,
      check: {
        file: 'dual.yaml',
        result: 'passed' as const,
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        findings: [],
        scenario: null,
        networks: [],
        participants: [
          {
            name: 'Engine',
            line: 2,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described' as const,
            variables: [
              {
                name: 'speed',
                type: 'real' as const,
                causality: 'output' as const,
                unit: 'rpm',
                min: null,
                max: null,
                builtin: false,
              },
            ],
            control: { transport: 'silkit', wire_version: 1, wire_revision: 0 },
          },
          {
            name: 'Pump',
            line: 5,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described' as const,
            variables: [
              {
                name: 'speed',
                type: 'real' as const,
                causality: 'output' as const,
                unit: 'rpm',
                min: null,
                max: null,
                builtin: false,
              },
            ],
            control: { transport: 'silkit', wire_version: 1, wire_revision: 0 },
          },
          {
            name: 'DisabledEcu',
            line: 8,
            required: false,
            enabled: false,
            manual: false,
            step_ms: 10,
            status: 'disabled' as const,
            variables: null,
            control: null,
          },
          {
            name: 'PlainBridge',
            line: 10,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described' as const,
            variables: [],
            control: null,
          },
        ],
      },
      participants: [
        {
          name: 'Engine',
          state: 'joined' as const,
          required: true,
          pid: 1,
          exitCode: null,
          signal: null,
          failure: null,
          message: null,
          stopRequested: false,
          omittedFields: [],
          controlLink: {
            state: 'connected' as const,
            variables: 1,
            version: 1,
            late_messages: null,
          },
          manual: false,
          commandLine: null,
          workingDirectory: null,
          environment: {},
        },
        {
          name: 'Pump',
          state: 'started' as const,
          required: true,
          pid: 2,
          exitCode: null,
          signal: null,
          failure: null,
          message: null,
          stopRequested: false,
          omittedFields: [],
          controlLink: null,
          manual: false,
          commandLine: null,
          workingDirectory: null,
          environment: {},
        },
        {
          name: 'NoHelloEcu',
          state: 'joined' as const,
          required: true,
          pid: 3,
          exitCode: null,
          signal: null,
          failure: null,
          message: null,
          stopRequested: false,
          omittedFields: [],
          controlLink: {
            state: 'no_hello' as const,
            variables: null,
            version: null,
            late_messages: null,
          },
          manual: false,
          commandLine: null,
          workingDirectory: null,
          environment: {},
        },
        {
          name: 'FailedEcu',
          state: 'failed' as const,
          required: true,
          pid: 4,
          exitCode: 1,
          signal: null,
          failure: 'crashed',
          message: null,
          stopRequested: false,
          omittedFields: [],
          controlLink: null,
          manual: false,
          commandLine: null,
          workingDirectory: null,
          environment: {},
        },
      ],
    };

    const pending = pendingVariablePeers(session);
    expect([...pending].sort()).toEqual(['Engine', 'Pump']);

    // Engine connected first -> status='ready', peersOmitted=0, variablesOmitted=0, only Engine in peers
    const engineOnlyState: VariablesState = {
      run_id: 'run-2ecu',
      status: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [{ name: 'Engine', connected: true, step0_eligible: true, variables: [engineSpeed] }],
      peers_omitted: 0,
      variables_omitted: 0,
      availability: new Map(),
    };
    const refs = [
      { peer: 'Engine', name: 'speed' },
      { peer: 'Engine', name: 'spee' },
      { peer: 'Pump', name: 'speed' },
      { peer: 'Unknown', name: 'foo' },
      { peer: 'DisabledEcu', name: 'bar' },
      { peer: 'PlainBridge', name: 'baz' },
      { peer: 'NoHelloEcu', name: 'qux' },
      { peer: 'FailedEcu', name: 'quux' },
    ];
    expect(missingVariables(refs, engineOnlyState, { pendingPeers: pending })).toEqual([
      'Engine.spee',
      'Unknown.foo',
      'DisabledEcu.bar',
      'PlainBridge.baz',
      'NoHelloEcu.qux',
      'FailedEcu.quux',
    ]);

    // Pump connects -> genuine typo Pump.spee warns, valid Pump.speed does not
    const bothPeersState: VariablesState = {
      ...engineOnlyState,
      peers: [
        { name: 'Engine', connected: true, step0_eligible: true, variables: [engineSpeed] },
        { name: 'Pump', connected: true, step0_eligible: true, variables: [pumpSpeed] },
      ],
    };
    expect(
      missingVariables(
        [
          { peer: 'Pump', name: 'speed' },
          { peer: 'Pump', name: 'spee' },
        ],
        bothPeersState,
        { pendingPeers: pending },
      ),
    ).toEqual(['Pump.spee']);

    // Run ends -> pendingVariablePeers is empty and status='ended' flags peers that never connected
    expect(pendingVariablePeers({ ...session, state: 'ended' }).size).toBe(0);
    expect(
      missingVariables(
        [{ peer: 'Pump', name: 'speed' }],
        { ...engineOnlyState, status: 'ended' },
        {
          pendingPeers: pending,
        },
      ),
    ).toEqual(['Pump.speed']);
  });

  it('returns appliedRangeValue only when live sampleMs is strictly before applied at_ms with a finite number', () => {
    const sampleAt = (sampleMs: number) => ({
      value: 10,
      sampleMs,
      simMs: sampleMs,
      paused: false,
    });
    const liveAt = (sampleMs: number): ValueCondition => ({
      kind: 'live',
      reading: sampleAt(sampleMs),
    });
    const applied = (
      at_ms: number | null,
      value: Extract<WriteStatus, { kind: 'applied' }>['value'],
    ): WriteStatus => ({
      kind: 'applied',
      at_ms,
      seq: 2,
      value,
    });

    const cases: readonly [string, ValueCondition, WriteStatus, number | null][] = [
      ['sampleMs < at_ms returns applied value', liveAt(130), applied(140, 80), 80],
      ['sampleMs < at_ms preserves zero', liveAt(130), applied(140, 0), 0],
      ['sampleMs < at_ms preserves negative finite', liveAt(130), applied(140, -12.5), -12.5],
      ['sampleMs === at_ms returns null', liveAt(140), applied(140, 80), null],
      ['sampleMs > at_ms returns null', liveAt(150), applied(140, 80), null],
      ['at_ms === null returns null', liveAt(100), applied(null, 80), null],
      ['at_ms Infinity returns null', liveAt(100), applied(Number.POSITIVE_INFINITY, 80), null],
      ['sampleMs -Infinity returns null', liveAt(Number.NEGATIVE_INFINITY), applied(140, 80), null],
      ['sampleMs NaN returns null', liveAt(Number.NaN), applied(140, 80), null],
      [
        'stale (connection) returns null',
        { kind: 'stale', reading: sampleAt(100), why: 'connection' },
        applied(140, 80),
        null,
      ],
      [
        'stale (peer) returns null',
        { kind: 'stale', reading: sampleAt(100), why: 'peer' },
        applied(140, 80),
        null,
      ],
      [
        'paused returns null',
        { kind: 'paused', reading: { ...sampleAt(100), paused: true } },
        applied(140, 80),
        null,
      ],
      ['ended returns null', { kind: 'ended', reading: sampleAt(100) }, applied(140, 80), null],
      ['missing returns null', { kind: 'missing' }, applied(140, 80), null],
      ['waiting returns null', { kind: 'waiting' }, applied(140, 80), null],
      [
        'unavailable returns null',
        { kind: 'unavailable', status: 'connecting' },
        applied(140, 80),
        null,
      ],
      ['idle status returns null', liveAt(100), { kind: 'idle' }, null],
      ['sending status returns null', liveAt(100), { kind: 'sending', value: 80 }, null],
      ['queued status returns null', liveAt(100), { kind: 'queued', seq: 1, value: 80 }, null],
      ['invalid status returns null', liveAt(100), { kind: 'invalid', message: 'bad' }, null],
      [
        'dropped status returns null',
        liveAt(100),
        { kind: 'dropped', message: 'drop', value: 80 },
        null,
      ],
      [
        'refused status returns null',
        liveAt(100),
        { kind: 'refused', message: 'nope', code: 'out-of-range', value: 80 },
        null,
      ],
      [
        'failed (not-applied) returns null',
        liveAt(100),
        { kind: 'failed', message: 'late', code: 'late', phase: 'not-applied', value: 80 },
        null,
      ],
      [
        'failed (unknown) returns null',
        liveAt(100),
        { kind: 'failed', message: 'unknown', code: 'cancelled', phase: 'unknown', value: 80 },
        null,
      ],
      [
        'no-answer status returns null',
        liveAt(100),
        { kind: 'no-answer', message: 'timeout', code: 'write-timeout', value: 80 },
        null,
      ],
      [
        'closed status returns null',
        liveAt(100),
        { kind: 'closed', message: 'closed', code: 'closed', value: 80 },
        null,
      ],
      ['undefined value returns null', liveAt(100), applied(140, undefined), null],
      ['null value returns null', liveAt(100), applied(140, null), null],
      ['boolean value returns null', liveAt(100), applied(140, true), null],
      ['string value returns null', liveAt(100), applied(140, '80'), null],
      ['NaN value returns null', liveAt(100), applied(140, Number.NaN), null],
      ['Infinity value returns null', liveAt(100), applied(140, Number.POSITIVE_INFINITY), null],
      ['-Infinity value returns null', liveAt(100), applied(140, Number.NEGATIVE_INFINITY), null],
    ];

    for (const [label, condition, status, expected] of cases) {
      expect(appliedRangeValue(condition, status), label).toBe(expected);
    }
  });
});
