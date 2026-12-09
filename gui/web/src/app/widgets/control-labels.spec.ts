import { Control } from '@vehicle-sil/gui-client';
import { controlLine, isCanMonitorStartBlock, reasonLine, reasonText } from './control-labels';

describe('control-labels', () => {
  it('distinguishes external CAN monitor already-running reason from active simulation run', () => {
    const monitorReason = {
      code: 'already-running',
      message: 'an external CAN monitor is active: disconnect it before starting a simulation',
    };
    const expectedMonitorText =
      '外部 CAN モニターが接続中のため開始できません（CAN 画面で切断してください）。';

    expect(reasonText('start', monitorReason)).toBe(expectedMonitorText);
    expect(reasonLine('start', monitorReason)).toEqual({
      text: expectedMonitorText,
      english: false,
    });
    const blockedControl: Control = {
      ok: false,
      reason: monitorReason,
      caution: null,
    };
    expect(controlLine('start', blockedControl)).toEqual({
      text: expectedMonitorText,
      english: false,
    });

    // Case-insensitive match on monitor reason message
    expect(
      reasonText('start', {
        code: 'already-running',
        message: 'External can monitor is connected',
      }),
    ).toBe(expectedMonitorText);

    // Regular simulation run still maps to the standard running message
    const runReason = {
      code: 'already-running',
      message: 'a simulation is running: stop it and wait for it to end before starting another',
    };
    expect(reasonLine('start', runReason)).toEqual({
      text: '実行中は開始できません。',
      english: false,
    });
  });

  it('detects can-monitor-active and external CAN monitor start blocks and unifies force-stop wording', () => {
    expect(isCanMonitorStartBlock({ code: 'can-monitor-active', message: 'active' })).toBe(true);
    expect(
      isCanMonitorStartBlock({
        code: 'already-running',
        message: 'an external CAN monitor is active: disconnect it before starting a simulation',
      }),
    ).toBe(true);
    expect(
      isCanMonitorStartBlock({ code: 'already-running', message: 'a simulation is running' }),
    ).toBe(false);
    expect(isCanMonitorStartBlock(null)).toBe(false);

    expect(reasonText('start', { code: 'can-monitor-active', message: 'monitor active' })).toBe(
      '外部 CAN モニターが接続中のため開始できません（CAN 画面で切断してください）。',
    );
    expect(reasonText('force_stop', { code: 'already-forced', message: 'forced' })).toBe(
      '強制停止を要求しました。',
    );
    expect(reasonText('force_stop', { code: 'busy', message: 'busy' })).toBe(
      '強制停止を要求しました。',
    );
    expect(reasonText('stop', { code: 'busy', message: 'busy' })).toBe('停止を要求しました。');
    expect(reasonText('stop', { code: 'already-stopping', message: 'stopping' })).toBe(
      '停止を要求しました。',
    );
    expect(reasonText('force_stop', { code: 'not-stopping', message: 'stop first' })).toContain(
      '強制停止',
    );
  });

  it('falls back to raw English message for unknown reason codes', () => {
    expect(
      reasonLine('save', {
        code: 'save-disabled',
        message: 'the GUI server was started with --no-save',
      }),
    ).toEqual({
      text: 'the GUI server was started with --no-save',
      english: true,
    });
  });
});
