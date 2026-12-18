import type { SessionView } from '@vehicle-sil/gui-client/low';
import {
  RECORD_AFTER_FAIL_MS_MAX,
  RunChoices,
  STOP_AT_MS_MAX,
  diffRunTarget,
  formatRunTargetSummary,
  isInvalidPositiveInt,
  readRunChoices,
  simulationConfigPaths,
} from './run-choices';

function minimalSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'run-1',
    file: 'sim.yaml',
    speed: 2,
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
      start_paused: false,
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
  it('validates carried choices (including freeRun) and rejects malformed payloads', () => {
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
      freeRun: true,
      logSource: '',
    };
    expect(readRunChoices(valid)).toEqual(valid);
    expect(readRunChoices(null)).toBeNull();
    expect(readRunChoices({ ...valid, stopAtEdited: true, stopAt: undefined })).toBeNull();
    expect(readRunChoices({ ...valid, afterScenario: 'invalid' })).toBeNull();
    expect(readRunChoices({ ...valid, freeRun: 'yes' })).toBeNull();
    expect(readRunChoices({ ...valid, params: { bad: [1, 2] } })).toBeNull();
  });

  it('filters simulation: true configuration paths', () => {
    const files = [
      { path: 'vehicle-sil.yaml', simulation: false },
      { path: 'sim.yaml', simulation: true },
      { path: 'other.yaml', simulation: false },
      { path: 'alt.yaml', simulation: true },
    ];
    expect(simulationConfigPaths(files)).toEqual(['sim.yaml', 'alt.yaml']);
    expect(simulationConfigPaths([{ path: 'notes.yaml', simulation: false }])).toEqual([]);
  });

  it('diffs run targets across file, variant, scenario, case, and normalized params', () => {
    const session = minimalSession();
    const matching = {
      file: 'sim.yaml',
      variant: 'v1',
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      params: { throttle: 50 },
    };
    expect(diffRunTarget(matching, session)).toEqual([]);
    expect(diffRunTarget({ ...matching, file: 'other.yaml' }, session)).toEqual(['file']);
    expect(diffRunTarget({ ...matching, variant: 'v2' }, session)).toEqual(['variant']);
    expect(diffRunTarget({ ...matching, scenario: 'scenarios/b.yaml' }, session)).toEqual([
      'scenario',
    ]);
    expect(diffRunTarget({ ...matching, case: 'c2' }, session)).toEqual(['case']);
    expect(diffRunTarget({ ...matching, params: { throttle: 80 } }, session)).toEqual(['params']);
    expect(diffRunTarget({ ...matching, params: {} }, session)).toEqual(['params']);

    // Empty {} and undefined params are treated as equal; manual runs ignore case/params
    const manualSession = minimalSession({
      check: {
        result: 'passed',
        errors: 0,
        warnings: 0,
        findings: [],
        participants: [],
        networks: [],
        variant: null,
      } as unknown as SessionView['check'],
      intent: { disable: [], manual: [] },
      scenario: null,
    });
    expect(
      diffRunTarget(
        { file: 'sim.yaml', variant: null, scenario: null, case: 'ignored', params: { a: 1 } },
        manualSession,
      ),
    ).toEqual([]);
    expect(formatRunTargetSummary(session)).toBe(
      'sim.yaml (variant: v1) / scenarios/a.yaml [c1] (throttle=50)',
    );
    expect(formatRunTargetSummary(manualSession)).toBe('sim.yaml');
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
});
