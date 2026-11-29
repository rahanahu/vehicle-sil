import { SessionView } from '@vehicle-sil/gui-client';
import {
  CLEARED_PAGE_INTENT,
  RECORD_AFTER_FAIL_MS_MAX,
  RunChoices,
  STOP_AT_MS_MAX,
  buildRunIntent,
  carriedFor,
  carriedStopFor,
  fallbackSessionIntent,
  isInvalidPositiveInt,
  ownPageIntent,
  readRunChoices,
  resolveAfterScenarioSource,
  resolveCaseSource,
  resolveParamOverridesSource,
  resolvePreferredFile,
  resolveRecordAfterFailSource,
  resolveStopAtSource,
  sameIntent,
} from './run-choices';

function minimalSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'run-1',
    file: 'sim.yaml',
    disable: ['Brake'],
    manual: ['ManualEcu'],
    speed: 2,
    startPaused: false,
    check: {
      result: 'passed',
      errors: 0,
      warnings: 0,
      findings: [],
      participants: [],
      networks: [],
      stop_at_ms: 5000,
      variant: 'default',
    },
    intent: {
      disable: ['Brake'],
      manual: ['ManualEcu'],
      variant: 'v1',
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      params: { throttle: 50 },
      after_scenario: 'pause',
      record_after_fail_ms: 250,
    },
    scenario: null,
    result: null,
    launcher: { running: false, pid: null, exitCode: null },
    launcherState: null,
    phase: null,
    participants: [],
    logs: [],
    problems: [],
    problemsOmitted: 0,
    stopRequests: 0,
    elapsedMs: 0,
    time: null,
    outside: null,
    runOutcome: null,
    timelineUrl: null,
    ...overrides,
  } as unknown as SessionView;
}

describe('run-choices', () => {
  it('validates carried choices and rejects malformed payloads', () => {
    const valid: RunChoices = {
      session: 'run-1',
      chosen: 'sim.yaml',
      file: 'sim.yaml',
      disable: ['A'],
      manual: ['B'],
      record: ['E.x'],
      recordAfterFailMs: '100',
      recordEvents: true,
      recordCan: false,
      speed: 'max',
      stopAt: '500',
      stopAtEdited: true,
      stopSession: 'run-1',
      variant: 'v1',
      scenario: 's.yaml',
      case: 'c1',
      params: { k: 1, flag: true, label: 'ok' },
      afterScenario: 'pause',
      startPaused: true,
      logSource: '',
    };
    expect(readRunChoices(valid)).toEqual(valid);
    expect(readRunChoices(null)).toBeNull();
    expect(readRunChoices({ ...valid, stopAtEdited: true, stopAt: undefined })).toBeNull();
    expect(readRunChoices({ ...valid, afterScenario: 'invalid' })).toBeNull();
    expect(readRunChoices({ ...valid, params: { bad: [1, 2] } })).toBeNull();
  });

  it('scopes carried choices and stopSession correctly', () => {
    const carried: RunChoices = {
      session: 's1',
      chosen: 'a.yaml',
      file: 'a.yaml',
      disable: [],
      speed: 1,
      stopAt: '',
      stopAtEdited: true,
      stopSession: null,
      logSource: '',
    };
    expect(carriedFor(carried, 's1')).toBe(carried);
    expect(carriedFor(carried, 's2')).toBeNull();
    expect(carriedStopFor(carried, null)).toBe(carried);
    expect(carriedStopFor(carried, 's1')).toBeNull();
  });

  it('resolves preferred file in priority order: listed session, initial file, first listed', () => {
    expect(resolvePreferredFile(['a.yaml', 'b.yaml'], 'b.yaml', 'a.yaml')).toBe('b.yaml');
    expect(resolvePreferredFile(['a.yaml', 'b.yaml'], 'missing.yaml', 'init.yaml')).toBe(
      'init.yaml',
    );
    expect(resolvePreferredFile(['a.yaml', 'b.yaml'], null, null)).toBe('a.yaml');
    expect(resolvePreferredFile([], null, null)).toBeNull();
  });

  it('restores stopAt, case, params, recordAfterFailMs, and afterScenario from session or carried', () => {
    const session = minimalSession();
    expect(resolveStopAtSource('sim.yaml', session, null)).toEqual({
      file: 'sim.yaml',
      id: 'run-1',
      value: '5000',
    });
    expect(resolveCaseSource('sim.yaml', session, 'scenarios/a.yaml', null).value).toBe('c1');
    expect(
      resolveParamOverridesSource('sim.yaml', session, 'scenarios/a.yaml', 'c1', null).value,
    ).toEqual({ throttle: 50 });
    expect(resolveRecordAfterFailSource('sim.yaml', session, 'scenarios/a.yaml', null).value).toBe(
      '250',
    );
    expect(resolveAfterScenarioSource('sim.yaml', session, 'scenarios/a.yaml', null).value).toBe(
      'pause',
    );
  });

  it('validates positive integer bounds for stopAt and recordAfterFailMs', () => {
    expect(isInvalidPositiveInt('', STOP_AT_MS_MAX)).toBe(false);
    expect(isInvalidPositiveInt('1', STOP_AT_MS_MAX)).toBe(false);
    expect(isInvalidPositiveInt(String(STOP_AT_MS_MAX), STOP_AT_MS_MAX)).toBe(false);
    expect(isInvalidPositiveInt('0', STOP_AT_MS_MAX)).toBe(true);
    expect(isInvalidPositiveInt('-5', STOP_AT_MS_MAX)).toBe(true);
    expect(isInvalidPositiveInt('1.5', STOP_AT_MS_MAX)).toBe(true);
    expect(
      isInvalidPositiveInt(String(RECORD_AFTER_FAIL_MS_MAX + 1), RECORD_AFTER_FAIL_MS_MAX),
    ).toBe(true);
  });

  it('builds deterministic Intent, projects ownPageIntent, and builds fallbackSessionIntent', () => {
    const intent = buildRunIntent({
      disabled: new Set(['Z', 'A']),
      manual: ['M'],
      variant: 'v1',
      scenario: 's.yaml',
      scenarioCase: 'c1',
      paramOverrides: { b: 2, a: 1 },
      handoverSupported: true,
      afterScenario: 'pause',
      recordSignalsAvailable: true,
      recordedSignals: ['E.rpm'],
      recordAfterFailSupported: true,
      recordAfterFailMs: '500',
      recordAfterFailInvalid: false,
      recordEventsAvailable: true,
      recordEvents: true,
      recordCanAvailable: true,
      recordCan: true,
      speed: 2,
      stopAt: '1000',
      stopAtInvalid: false,
      startPaused: true,
      connect: { CAN0: 'vcan0' },
    });
    expect(intent).toEqual({
      disable: ['A', 'Z'],
      manual: ['M'],
      variant: 'v1',
      scenario: 's.yaml',
      case: 'c1',
      params: { a: 1, b: 2 },
      after_scenario: 'pause',
      record: ['E.rpm'],
      record_after_fail_ms: 500,
      record_events: true,
      record_can: true,
      speed: 2,
      connect: { CAN0: 'vcan0' },
    });
    expect(sameIntent(intent, { ...intent })).toBe(true);
    const own = ownPageIntent(intent);
    expect('connect' in own).toBe(false);
    expect(own.stop_at_ms).toBeUndefined();
    expect(CLEARED_PAGE_INTENT.disable).toBeUndefined();

    const fallback = fallbackSessionIntent(minimalSession({ intent: null, startPaused: true }));
    expect(fallback).toEqual({
      disable: ['Brake'],
      manual: ['ManualEcu'],
      variant: 'default',
      speed: 2,
      start_paused: true,
    });
  });
});
