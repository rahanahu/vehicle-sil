import { FrontStatus, SessionView, readServerMessage } from '@vehicle-sil/gui-client';
import { webSocketExamples } from '@vehicle-sil/gui-client/testing';
import {
  extractCrashAlert,
  extractStderrTail,
  failureCodeLabel,
  launcherStderr,
} from './launcher-stderr';

const line = (text: string) => ({
  code: 'launcher-stderr',
  message: `the launcher wrote: ${text}`,
});

describe('launcherStderr', () => {
  it('takes the lines of the launcher that died from the example, without the prefix', async () => {
    const example = (await webSocketExamples()).find((e) => e.name === 'ws-launcher-crash');
    const problems = (example?.server ?? [])
      .map((message) => readServerMessage(message))
      .flatMap((message) => (message?.type === 'error' ? [message] : []));
    const stderr = launcherStderr(problems);
    expect(stderr).toEqual({
      first: [],
      skipped: 0,
      last: ['replay_launcher: dying on purpose (fault launcher-crash)'],
    });
  });

  it('has nothing when the launcher wrote nothing to its standard error', () => {
    expect(launcherStderr([{ code: 'no-result', message: 'ended' }])).toBeNull();
  });

  it('puts the first lines before the gap and the last lines after it', () => {
    const problems = [
      line('first 1'),
      { code: 'seq-gap', message: 'a gap' },
      line('first 2'),
      { code: 'launcher-stderr', message: 'the launcher wrote 120 more lines', skipped: 120 },
      line('last 1'),
      line('last 2'),
    ];
    expect(launcherStderr(problems)).toEqual({
      first: ['first 1', 'first 2'],
      skipped: 120,
      last: ['last 1', 'last 2'],
    });
  });
});

describe('extractCrashAlert', () => {
  const statusOf = (partial: Partial<FrontStatus> = {}): FrontStatus => ({
    link: 'online',
    run: 'ended',
    run_id: 'r1',
    file: 'sim.yaml',
    result: null,
    problem: null,
    ...partial,
  });

  const sessionOf = (partial: Partial<SessionView> = {}): SessionView =>
    ({
      id: 'r1',
      file: 'sim.yaml',
      participants: [],
      findings: [],
      problems: [],
      logs: [],
      result: null,
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 0,
        signal: null,
        silentSeconds: null,
      },
      ...partial,
    }) as unknown as SessionView;

  it('builds a crash alert with failed participant exit code, sanitized detail, and log tail', () => {
    const session = sessionOf({
      participants: [
        {
          name: 'Engine',
          state: 'failed',
          exitCode: 139,
          signal: null,
          failure: 'process_ended',
          message:
            "participant 'Engine' exited with code 139: the lines [Engine] above show what it wrote",
          stopRequested: false,
          manual: false,
        },
      ] as unknown as SessionView['participants'],
      logs: [
        { seq: 1, key: '1', source: 'Dashboard', line: 'ok' },
        { seq: 2, key: '2', source: 'Engine', line: 'fatal: null deref' },
      ],
    });
    const alert = extractCrashAlert(
      session,
      statusOf({
        run: 'ended',
        result: { end: 'failed', scenario: null, ok: false, message: 'failed' },
      }),
    );
    expect(alert).not.toBeNull();
    expect(alert!.summary).toContain("participant 'Engine'");
    expect(alert!.summary).toContain('139');
    expect(alert!.detail).not.toContain('the lines [Engine] above');
    expect(alert!.detail).toContain('check the Logs tab for [Engine] output');
    expect(alert!.tailLines).toEqual(['[Engine] fatal: null deref']);
    expect(alert!.previewLine).toBe('[Engine] fatal: null deref');
    expect(alert!.targetFragment).toBe('run-log');
  });

  it('builds a crash alert with launcher stderr tail when the launcher crashes', () => {
    const session = sessionOf({
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 70,
        signal: null,
        silentSeconds: null,
      },
      problems: [line('fatal launcher panic'), line('aborting now')],
    });
    const alert = extractCrashAlert(
      session,
      statusOf({
        run: 'crashed',
        result: { end: 'crashed', scenario: null, ok: false, message: 'launcher crashed' },
      }),
    );
    expect(alert).not.toBeNull();
    expect(alert!.summary).toContain('70');
    expect(alert!.tailLines).toEqual(['fatal launcher panic', 'aborting now']);
    expect(alert!.previewLine).toBe('aborting now');
    expect(alert!.targetFragment).toBe('run-stderr');
  });

  it('preserves launcher stderr in tailLines and prefers stderr for previewLine even with >= 10 normal logs', () => {
    const logs = Array.from({ length: 12 }, (_, idx) => ({
      seq: idx + 1,
      key: String(idx + 1),
      source: 'ECU_A',
      line: `heartbeat tick ${idx + 1}`,
    }));
    const session = sessionOf({
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 70,
        signal: null,
        silentSeconds: null,
      },
      problems: [
        line('replay_launcher: dying on purpose (fault launcher-crash)'),
        line('fatal abort detail'),
      ],
      logs,
    });

    const tail = extractStderrTail(session, []);
    expect(tail.hasLauncherStderr).toBe(true);
    expect(tail.lines).toHaveLength(10);
    expect(tail.lines).toContain('replay_launcher: dying on purpose (fault launcher-crash)');
    expect(tail.lines).toContain('fatal abort detail');
    expect(tail.previewLine).toBe('fatal abort detail');

    const alert = extractCrashAlert(
      session,
      statusOf({
        run: 'crashed',
        result: { end: 'crashed', scenario: null, ok: false, message: 'launcher crashed' },
      }),
    );
    expect(alert).not.toBeNull();
    expect(alert!.tailLines).toContain('replay_launcher: dying on purpose (fault launcher-crash)');
    expect(alert!.tailLines).toContain('fatal abort detail');
    expect(alert!.previewLine).toBe('fatal abort detail');
    expect(alert!.targetFragment).toBe('run-stderr');
  });

  it('suppresses stale crash alerts while a new run is starting or status.run_id belongs to a different run', () => {
    const crashedRun1 = sessionOf({
      id: 'r1',
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 70,
        signal: null,
        silentSeconds: null,
      },
      problems: [line('fatal crash from run 1')],
    });
    expect(
      extractCrashAlert(
        crashedRun1,
        statusOf({
          run: 'starting',
          run_id: 'r1',
          result: null,
        }),
      ),
    ).toBeNull();
    expect(
      extractCrashAlert(
        crashedRun1,
        statusOf({
          run: 'crashed',
          run_id: 'r2',
          result: { end: 'crashed', scenario: null, ok: false, message: 'crashed' },
        }),
      ),
    ).toBeNull();
  });

  it('returns null for normal passed, operator-stopped, and pure scenario assertion failures', () => {
    const base = sessionOf();
    expect(
      extractCrashAlert(
        base,
        statusOf({
          run: 'ended',
          result: { end: 'completed', scenario: null, ok: true, message: 'passed' },
        }),
      ),
    ).toBeNull();
    expect(
      extractCrashAlert(
        base,
        statusOf({
          run: 'ended',
          result: { end: 'stopped', scenario: null, ok: true, message: 'stopped' },
        }),
      ),
    ).toBeNull();
    expect(
      extractCrashAlert(
        sessionOf({
          result: {
            result: 'failed',
            end: 'completed',
            ok: false,
            message: 'scenario assertion failed',
            findings: [
              { severity: 'error', code: 'scenario-expect', message: 'expected 10, got 5' },
            ],
            participants: [],
          } as unknown as SessionView['result'],
        }),
        statusOf({
          run: 'ended',
          result: { end: 'completed', scenario: 'failed', ok: false, message: 'scenario failed' },
        }),
      ),
    ).toBeNull();
  });

  it('uses localized failure code labels in crash alert summary and falls back only for unknown codes', () => {
    expect(failureCodeLabel('simulation')).toBe('シミュレーション異常');
    expect(failureCodeLabel('connect-failed')).toBe('外部接続の失敗');
    expect(failureCodeLabel('unknown-future-code')).toBe('unknown-future-code');

    const knownAlert = extractCrashAlert(
      sessionOf({
        findings: [
          {
            severity: 'error',
            code: 'simulation',
            message: 'the simulation was aborted: the lines above show what the participants wrote',
          } as unknown as SessionView['findings'][number],
        ],
      }),
      statusOf({ run: 'running', result: null }),
    );
    expect(knownAlert).not.toBeNull();
    expect(knownAlert!.summary).toBe('実行が予期せず失敗しました（シミュレーション異常）');
    expect(knownAlert!.detail).toBe(
      'the simulation was aborted: check the Logs tab for participant output',
    );

    const unknownAlert = extractCrashAlert(
      sessionOf({
        result: {
          result: 'failed',
          end: 'failed',
          ok: false,
          message: 'failed',
          findings: [{ severity: 'error', code: 'new-launcher-code', message: 'something failed' }],
          participants: [],
        } as unknown as SessionView['result'],
      }),
      statusOf({
        run: 'ended',
        result: { end: 'failed', scenario: null, ok: false, message: 'failed' },
      }),
    );
    expect(unknownAlert).not.toBeNull();
    expect(unknownAlert!.summary).toBe('実行が予期せず失敗しました（new-launcher-code）');
  });
});
