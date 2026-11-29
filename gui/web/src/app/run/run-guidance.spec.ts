import { CheckResult, SessionView } from '@vehicle-sil/gui-client';
import {
  LAUNCHER_SOURCE,
  MANUAL_STAYS,
  blockedByReasons,
  caseDisabledReasonText,
  connectionBannerText,
  findManualStays,
  groupSessionProblems,
  runtimeNoteText,
} from './run-guidance';

function baseBlockedInput() {
  return {
    selected: 'sim.yaml',
    speedInvalid: false,
    pauseAfterScenario: false,
    stopAtInvalid: false,
    chosenScenario: null,
    recordAfterFailSupported: false,
    recordAfterFailInvalid: false,
    paramInvalid: false,
    scenarioChoice: null,
    scenariosError: undefined,
    scenariosHasValue: true,
    scenariosIsLoading: false,
    checkIsLoading: false,
    checkError: undefined,
    shownCheck: {
      result: 'passed',
      errors: 0,
      warnings: 0,
      findings: [],
      participants: [],
      networks: [],
    } as unknown as CheckResult,
  };
}

describe('run-guidance', () => {
  it('groups session problems, skips launcher-stderr, and separates explained codes', () => {
    const session = {
      result: null,
      launcher: { running: false },
      problems: [
        { code: 'launcher-stderr', message: 'stderr line' },
        { code: 'no-result', message: 'exited' },
        { code: 'launcher-silent', message: 'silent' },
        { code: 'parse', message: 'first' },
        { code: 'parse', message: 'second' },
      ],
      problemsOmitted: 3,
    } as unknown as SessionView;

    const grouped = groupSessionProblems(session);
    expect(grouped.groups).toEqual([{ code: 'parse', message: 'second', count: 2 }]);
    expect(grouped.explained.map((g) => g.code)).toEqual(['no-result', 'launcher-silent']);
    expect(grouped.hidden).toBe(3);
  });

  it('finds manual participants reported as remaining in launcher logs after result', () => {
    const session = {
      result: { result: 'passed' },
      participants: [
        { name: 'ManualA', manual: true },
        { name: 'AutoB', manual: false },
      ],
      logs: [
        { source: 'ManualA', line: `ManualA${MANUAL_STAYS}` },
        { source: LAUNCHER_SOURCE, line: `ManualA${MANUAL_STAYS} after end` },
        { source: LAUNCHER_SOURCE, line: `AutoB${MANUAL_STAYS}` },
      ],
    } as unknown as SessionView;

    expect(findManualStays(session)).toEqual(
      new Map([['ManualA', `ManualA${MANUAL_STAYS} after end`]]),
    );
  });

  it('formats runtime notes and ignores internal cold reasons', () => {
    expect(
      runtimeNoteText({
        state: 'ready',
        mode: 'hot',
        config: 'sim.yaml',
        reason: null,
        message: null,
      }),
    ).toContain('sim.yaml');
    expect(
      runtimeNoteText({
        state: 'idle',
        mode: 'cold',
        config: null,
        reason: 'fixed-registry',
        message: null,
      }),
    ).toContain('registry_uri');
    expect(
      runtimeNoteText({
        state: 'idle',
        mode: 'cold',
        config: null,
        reason: 'launcher-unsupported',
        message: null,
      }),
    ).toBeNull();
  });

  it('evaluates blockedByReasons priority and connectionBannerText', () => {
    expect(blockedByReasons(baseBlockedInput())).toEqual([]);
    expect(blockedByReasons({ ...baseBlockedInput(), selected: null }).length).toBe(1);
    expect(
      blockedByReasons({
        ...baseBlockedInput(),
        pauseAfterScenario: true,
        stopAtInvalid: true,
      }),
    ).toEqual([]);
    expect(
      connectionBannerText({
        incompatible: 'v1 != v4',
        connectionState: 'closed',
        tryAgainReason: 'too-many-connections',
      }),
    ).toBeNull();
    expect(
      connectionBannerText({
        incompatible: null,
        connectionState: 'closed',
        tryAgainReason: 'too-many-connections',
      }),
    ).toBeTruthy();
    expect(caseDisabledReasonText({ name: 'c1', only: ['v2'], disabled: true })).toContain('v2');
    expect(caseDisabledReasonText({ name: 'c1', only: ['v2'], disabled: false })).toBeNull();
  });
});
