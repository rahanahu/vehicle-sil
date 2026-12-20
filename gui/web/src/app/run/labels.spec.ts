import { OperationName } from '@vehicle-sil/gui-client';
import { reasonText } from '../widgets/control-labels';
import {
  extractRemediationCommands,
  failureLine,
  sanitizeCliWording,
  simulationLabel,
  stepStateLabel,
} from './labels';

describe('stepStateLabel', () => {
  it('translates skipped scenario steps', () => {
    expect(stepStateLabel('skipped')).toBe('飛ばした');
  });
});

describe('simulationLabel', () => {
  it('says the scenario ended only when it was over (passed or failed)', () => {
    expect(simulationLabel('ended', 'passed')).toBe('シナリオが終わった');
    expect(simulationLabel('ended', 'failed')).toBe('シナリオが終わった');
    // ended before the scenario was over: a participant stopped it, as in a run without a scenario
    expect(simulationLabel('ended', 'incomplete')).toBe(simulationLabel('ended'));
    expect(simulationLabel('ended', null)).toBe('participant が止めた');
    expect(simulationLabel('reached_stop_at', 'failed')).toBe('stop_at_ms まで動いた');
  });
});

describe('reasonText', () => {
  it('says the reason of an operation in the words of the screen, by the code the owner gave', () => {
    const reason = (code: string) => ({ code, message: `english ${code}` });
    expect(reasonText('start', reason('already-running'))).toBe('実行中は開始できません。');
    expect(reasonText('stop', reason('not-running'))).toBe('止める実行はありません。');
    expect(reasonText('step', reason('not-running'))).toContain('時刻の操作');
    expect(reasonText('step', reason('not-paused'))).toContain('ステップ送り');
    expect(reasonText('resume', reason('not-paused'))).toBe('一時停止していません。');
  });

  it('passes on the English sentence of a code that it has no words for', () => {
    expect(reasonText('speed', { code: 'outside-real-time', message: 'keeps real time' })).toBe(
      'keeps real time',
    );
  });
});

describe('failureLine', () => {
  const failure = (op: OperationName, code: string) => ({
    op,
    problem: { code, message: `english ${code}` },
  });

  it("says that the launcher did not answer a time command in the words of the screen, and passes on the owner's sentence otherwise", () => {
    expect(failureLine(failure('step', 'no-answer'), 5000)).toEqual({
      text: 'ランチャーが命令（step）に 5 秒たっても答えません。入力を読んでいないかもしれません。もう一度送れます。',
      english: false,
    });
    // 開始と停止の no-answer はサーバーが答えなかったこと: 持ち主の文
    expect(failureLine(failure('stop', 'no-answer'), 5000)).toEqual({
      text: 'english no-answer',
      english: true,
    });
    expect(failureLine(failure('resume', 'not-paused'), 5000)).toEqual({
      text: 'english not-paused',
      english: true,
    });
  });

  it("leaves out what is not the failure of an operation, and the time failures that are not the user's mistake", () => {
    expect(failureLine(null)).toBeNull();
    for (const code of ['offline', 'rejected', 'incompatible', 'launcher-crashed', 'run-failed'])
      expect(failureLine(failure('start', code))).toBeNull();
    for (const code of ['interrupted', 'not-running'])
      expect(failureLine(failure('step', code), 5000)).toBeNull();
    // 停止の not-running（止める前に実行が終わった）は、いまどおり帯の下に出す
    expect(failureLine(failure('stop', 'not-running'))?.text).toBe('english not-running');
  });

  it('localizes staged-parameters-with-scenario when unlocalized and preserves localized messages', () => {
    expect(failureLine(failure('start', 'staged-parameters-with-scenario'))).toEqual({
      text: 'シナリオ実行では Step-0 予約済みパラメーターを併用できません。予約をクリアするか、フリーランに切り替えてから開始してください。',
      english: false,
    });
    expect(
      failureLine({
        op: 'start',
        problem: {
          code: 'staged-parameters-with-scenario',
          message: 'カスタム翻訳メッセージ',
        },
        localized: true,
      }),
    ).toEqual({
      text: 'カスタム翻訳メッセージ',
      english: false,
    });
  });

  it('surfaces Step-0 target refusal, partial receipt recovery, and initial catalog failure with stop-and-restart guidance', () => {
    const notStep0 = failureLine(failure('start', 'not-step0-target'));
    expect(notStep0?.english).toBe(false);
    expect(notStep0?.text).toContain('english not-step0-target');
    expect(notStep0?.text).toContain('停止');

    const partial = failureLine(failure('start', 'write-not-queued'));
    expect(partial?.english).toBe(false);
    expect(partial?.text).toContain('english write-not-queued');
    expect(partial?.text).toContain('自動再開しませんでした');

    const initialFail = failureLine(failure('start', 'not-ready'));
    expect(initialFail?.english).toBe(false);
    expect(initialFail?.text).toContain('english not-ready');
    expect(initialFail?.text).toContain('初期カタログ');
  });
});

describe('sanitizeCliWording', () => {
  it('replaces CLI-only "the lines [X] above" phrases with English GUI Logs-tab wording', () => {
    expect(
      sanitizeCliWording(
        "network 'CAN': connection lost; the lines [can_bridge] above show what the bridge wrote",
      ),
    ).toBe("network 'CAN': connection lost; check the Logs tab for [can_bridge] bridge output");
    expect(
      sanitizeCliWording(
        "participant 'Engine' exited with code 139: the lines [Engine] above show what it wrote",
      ),
    ).toBe("participant 'Engine' exited with code 139: check the Logs tab for [Engine] output");
    expect(
      sanitizeCliWording(
        'the simulation was aborted: the lines above show what the participants wrote',
      ),
    ).toBe('the simulation was aborted: check the Logs tab for participant output');
    expect(
      sanitizeCliWording('the other findings and the lines above say why the simulation ended'),
    ).toBe('check the other findings and the Logs tab to see why the simulation ended');
    expect(sanitizeCliWording('if that is not expected, the lines above show which one')).toBe(
      'if that is not expected, check the Logs tab to see which participant stopped it',
    );
    expect(sanitizeCliWording('normal finding message without CLI wording')).toBe(
      'normal finding message without CLI wording',
    );
  });
});

describe('extractRemediationCommands', () => {
  it('extracts quoted shell remediation commands without duplicates', () => {
    const msg =
      "cannot open a packet socket on 'eth0': EPERM. A network interface needs CAP_NET_RAW: run 'sudo setcap cap_net_raw+ep /opt/vehicle-sil/bin/vehicle_sil_ethernet_bridge' once, or run as root. Bring it up with 'sudo ip link set eth0 up'.";
    expect(extractRemediationCommands(msg)).toEqual([
      'sudo setcap cap_net_raw+ep /opt/vehicle-sil/bin/vehicle_sil_ethernet_bridge',
      'sudo ip link set eth0 up',
    ]);
    expect(extractRemediationCommands('plain error without commands')).toEqual([]);
  });
});
