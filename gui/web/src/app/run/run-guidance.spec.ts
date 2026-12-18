import { ActionError, type CheckResult, type LaunchDraftSnapshot } from '@vehicle-sil/gui-client';
import type { SessionView } from '@vehicle-sil/gui-client/low';
import { makeDraftSnapshot } from '../testing/control-bar-test-harness';
import {
  LAUNCHER_SOURCE,
  MANUAL_STAYS,
  blockedByDraft,
  caseDisabledReasonText,
  connectionBannerText,
  deferredCheckText,
  findManualStays,
  groupSessionProblems,
  runtimeNoteText,
} from './run-guidance';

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

  it('formats blockedByDraft strictly from LaunchDraftSnapshot startRefusal and check states', () => {
    const readySnap = makeDraftSnapshot();
    expect(blockedByDraft(readySnap)).toEqual([]);

    const unselected = makeDraftSnapshot({ file: null });
    expect(blockedByDraft(unselected)).toEqual(['構成ファイルを選んでください。']);

    const unconfirmed = makeDraftSnapshot({
      file: null,
      startRefusal: { code: 'file-unconfirmed', message: 'truncated' },
    });
    expect(blockedByDraft(unconfirmed)[0]).toContain('打ち切られた');

    const deferred: LaunchDraftSnapshot = {
      ...readySnap,
      check: {
        ...readySnap.check,
        status: 'deferred',
        matchesCurrent: false,
        reason: { code: 'check-deferred-while-running', message: 'deferred' },
      },
    };
    expect(blockedByDraft(deferred)[0]).toContain('実行中のため照合を保留');
    expect(
      deferredCheckText({ code: 'check-deferred-while-running', message: 'deferred' }),
    ).toContain('自動照合');

    const failedCheck: LaunchDraftSnapshot = {
      ...readySnap,
      check: {
        ...readySnap.check,
        status: 'ready',
        matchesCurrent: true,
        result: {
          result: 'failed',
          errors: 2,
          warnings: 0,
          findings: [],
          participants: [],
          networks: [],
        } as unknown as CheckResult,
      },
    };
    expect(blockedByDraft(failedCheck)[0]).toContain('2');

    const erroredCheck: LaunchDraftSnapshot = {
      ...readySnap,
      check: {
        ...readySnap.check,
        status: 'error',
        matchesCurrent: false,
        error: new ActionError('failed', 'boom', 'unknown'),
      },
    };
    expect(blockedByDraft(erroredCheck)[0]).toContain('boom');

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
