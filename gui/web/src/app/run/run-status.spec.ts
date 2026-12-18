import { Component, Injectable, computed, inject, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { Subject } from 'rxjs';
import type {
  Control,
  FrontClock,
  FrontControls,
  FrontStatus,
  RunTarget,
} from '@vehicle-sil/gui-client';
import { isRunActive, type ConnectionState, type SessionView } from '@vehicle-sil/gui-client/low';
import type { SessionSummary } from '@vehicle-sil/gui-client/protocol';
import { sessionViewFrom } from '@vehicle-sil/gui-client/testing';
import { ControlBar } from '../control-bar';
import { DraftSpeed, RunCommands } from '../core/session/run-commands';
import { RunInputLifetime } from '../core/session/run-input-lifetime';
import { makeDraftSnapshot } from '../testing/control-bar-test-harness';
import { fakeRunInputLifetime } from '../testing/run-input-lifetime-mock';
import { ServerConnection } from '../core/session/server-connection';
import { DEFAULT_STEP_MS, SimulationTime } from '../core/session/simulation-time';
import { StopAction } from './run-session';
import { ACTION_GUARD, RunStatus } from './run-status';

/** 試験の中の、押せるようになってから押しても何もしない時間（本番より短く）。 */
const GUARD_MS = 200;

@Injectable()
class FakeRunStatusBackend {
  readonly session = signal<SessionView | null>(null);
  target: RunTarget | null = { run_id: '1', instance: 'one' };
  readonly currentTarget = () => this.target;
  forces = 0;
  readonly ready = signal(true);
  readonly starting = signal(false);
  readonly stopping = signal<StopAction | null>(null);
  readonly stopWhileStarting = signal(false);
  readonly otherSelection = signal(false);
  /** 正面の口の `clock` を、この試験で直に決める（null: セッションの写しから組み立てる）。 */
  readonly clockGiven = signal<FrontClock | null>(null);
  /** 正面の口の `status` を、この試験で直に決める（null: セッションの写しから組み立てる）。 */
  readonly statusGiven = signal<FrontStatus | null>(null);
  readonly connectionState = signal<ConnectionState>('open');
  readonly stepText = signal(String(DEFAULT_STEP_MS));
  readonly preferredSpeed = signal<DraftSpeed | null>(null);
  readonly speedView = computed(() => ({
    preferred: this.preferredSpeed(),
    effective: isRunActive(this.session()) ? this.clock().speed : (this.preferredSpeed() ?? 1),
    limits: { min: 0.01, max: 1000, defaultSpeed: 1 as DraftSpeed, fastest: true },
    realTimeLock: null,
    disposed: false,
  }));
  readonly draftSnapshot = signal(makeDraftSnapshot({ file: 'sim.yaml' }));
  starts = 0;
  stops = 0;

  readonly clock = computed<FrontClock>(() => {
    const session = this.session();
    return (
      this.clockGiven() ?? {
        sim_ms: session?.time?.simMs ?? null,
        speed: session?.launcherState?.speed ?? null,
        actual_speed: null,
        pacing: 'not-paced',
      }
    );
  });

  readonly controls = computed<FrontControls>(() => {
    const session = this.session();
    const running = session?.launcher.running ?? false;
    const asked = (session?.stopRequests ?? 0) > 0 || this.stopping() !== null;
    const no = (code: string): Control => ({
      ok: false,
      reason: { code, message: code },
      caution: null,
    });
    const yes: Control = { ok: true, reason: null, caution: null };
    const idle = no('not-running');
    return {
      start: !this.ready()
        ? no('connecting')
        : running
          ? no('already-running')
          : this.starting()
            ? no('busy')
            : yes,
      stop: !(running || this.starting())
        ? no('not-running')
        : asked || this.stopWhileStarting()
          ? no('already-stopping')
          : yes,
      force_stop: running && this.ready() && this.stopping() === null ? yes : idle,
      pause: idle,
      resume: idle,
      step: { ...idle, min_ms: 1, max_ms: 1000 },
      run_until: idle,
      speed: { ...idle, min: 0.1, max: 10, fastest: true },
      write: idle,
      save: yes,
    };
  });

  readonly status = computed<FrontStatus>(() => {
    const given = this.statusGiven();
    if (given) return given;
    const session = this.session();
    const status = (run: FrontStatus['run']): FrontStatus => {
      const r = run === 'ended' ? session?.result : null;
      return {
        link: 'online',
        run,
        run_id: session?.id ?? null,
        target: null,
        file: session?.file ?? null,
        result: r ? { end: r.end, scenario: null, ok: r.ok, message: r.message } : null,
        problem: null,
      };
    };
    if (!session) return status('none');
    if (session.result) return status('ended');
    if (!session.launcher.running) return status('crashed');
    if (session.stopRequests > 0) return status('stopping');
    return status(session.launcherState?.paused ? 'paused' : 'running');
  });
}

@Component({
  imports: [ControlBar, RunStatus],
  template: `
    <app-control-bar />
    <app-run-status
      [session]="backend.session()"
      [currentTarget]="backend.currentTarget"
      [status]="backend.status()"
      [controls]="backend.controls()"
      [ready]="backend.ready()"
      [starting]="backend.starting()"
      [stopping]="backend.stopping()"
      [stopWhileStarting]="backend.stopWhileStarting()"
      [elapsedMs]="null"
      [blockedBy]="[]"
    />
  `,
})
class Host {
  readonly backend = inject(FakeRunStatusBackend);
}

const okAllow = { ok: true, reason: null, message: null };
const defaultAllowed = {
  start: okAllow,
  stop: okAllow,
  force: okAllow,
  save: { ...okAllow, caution: null },
};

function summary(extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: '1',
    file: 'sim.yaml',
    speed: null,
    state: 'running',
    phase: 'running',
    stop: 'none',
    last_seq: 3,
    last_t_ms: null,
    run_t0_ms: 0,
    time: null,
    last_command: null,
    check: null,
    participants: [],
    findings: [],
    result: null,
    launcher: {
      mode: 'cold',
      running: true,
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    allowed: defaultAllowed,
    timeline_url: null,
    intent: {},
    log: {},
    problems: [],
    problems_omitted: 0,
    scenario: null,
    unreadable: [],
    ...extra,
  };
}

/** ランチャーが終わった（プロセスは無い）。 */
const exited = (exit_code: number): SessionSummary['launcher'] => ({
  mode: 'cold',
  running: false,
  process_alive: false,
  exit_code,
  signal: null,
  silent_s: null,
});

const ENDED = {
  state: 'ended',
  launcher: exited(0),
  result: {
    result: 'passed',
    end: 'completed',
    ok: true,
    message: 'The run reached its end without errors',
    findings: [],
    participants: [],
  } as unknown as SessionSummary['result'],
} satisfies Partial<SessionSummary>;

describe('RunStatus', () => {
  let fixture: ComponentFixture<Host>;
  let backend: FakeRunStatusBackend;

  beforeEach(async () => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      providers: [
        FakeRunStatusBackend,
        {
          provide: RunInputLifetime,
          useFactory: (b: FakeRunStatusBackend) =>
            fakeRunInputLifetime(() => b.currentTarget(), b.ready),
          deps: [FakeRunStatusBackend],
        },
        { provide: ACTION_GUARD, useValue: GUARD_MS },
        {
          provide: RunCommands,
          useFactory: (b: FakeRunStatusBackend) => ({
            status: b.status,
            controls: b.controls,
            starting: b.starting,
            resetting: signal(false),
            stopping: b.stopping,
            stopWhileStarting: b.stopWhileStarting,
            preferredSpeed: b.preferredSpeed,
            speedView: b.speedView,
            draftSnapshot: b.draftSnapshot,
            onRunPage: signal(true),
            otherSelection: b.otherSelection,
            draft: {
              get: b.draftSnapshot,
              setFreeRun: (enabled: boolean) =>
                b.draftSnapshot.update((s) => ({
                  ...s,
                  selection: { ...s.selection, freeRun: enabled },
                })),
            },
            setSpeed: (s: DraftSpeed) => {
              b.preferredSpeed.set(s);
              return Promise.resolve();
            },
            startDraft: () => {
              b.starts += 1;
              return Promise.resolve(true);
            },
            stop: () => {
              b.stops += 1;
            },
            forceStop: () => {
              b.forces += 1;
            },
          }),
          deps: [FakeRunStatusBackend],
        },
        {
          provide: SimulationTime,
          useFactory: (b: FakeRunStatusBackend) => ({
            target: computed(() => b.currentTarget()),
            stepText: b.stepText,
            simMs: computed(() => b.clock().sim_ms),
            speed: computed(() => b.clock().speed),
            actualSpeed: computed(() => b.clock().actual_speed),
            paused: computed(() =>
              isRunActive(b.session()) ? (b.session()!.launcherState?.paused ?? null) : null,
            ),
            paced: computed(() => b.clock().pacing === 'on-time'),
            behind: signal(false),
            lateness: signal(null),
            controls: b.controls,
            waiting: signal(false),
            failure: signal(null),
            answerTimeoutMs: 5000,
            pause: () => Promise.resolve(),
            resume: () => Promise.resolve(),
            step: () => Promise.resolve(),
            setSpeed: () => Promise.resolve(),
          }),
          deps: [FakeRunStatusBackend],
        },
        {
          provide: ServerConnection,
          useFactory: (b: FakeRunStatusBackend) => ({
            connectionState: b.connectionState,
            session: b.session,
            currentTarget: () => b.currentTarget(),
          }),
          deps: [FakeRunStatusBackend],
        },
      ],
    });
    fixture = TestBed.createComponent(Host);
    backend = TestBed.inject(FakeRunStatusBackend);
    await settle();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  function query(testId: string): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testId}"]`);
  }

  const startButton = () => query('start') as HTMLButtonElement;
  const stopButton = () => query('stop') as HTMLButtonElement;

  /** 変わった後、押せるようになったボタンが押せるまで待つ。 */
  async function settle(): Promise<void> {
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(GUARD_MS);
    TestBed.tick();
  }

  async function show(session: SessionView | null): Promise<void> {
    backend.session.set(session);
    await settle();
  }

  it('keeps start and stop as two buttons in fixed places, and only one of them can be pressed', async () => {
    const [start, stop] = [startButton(), stopButton()];
    const order = () =>
      [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll(
          'app-control-bar [data-testid="start"], app-control-bar [data-testid="stop"]',
        ),
      ].slice(0, 2);
    expect(order()).toEqual([start, stop]);
    expect(start.textContent).toContain('開始');
    expect(start.getAttribute('aria-disabled')).not.toBe('true');
    expect(stop.getAttribute('aria-disabled')).toBe('true');

    await show(sessionViewFrom(summary()));
    expect(order()).toEqual([start, stop]);
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(stop.getAttribute('aria-disabled')).not.toBe('true');
    start.click();
    expect(backend.starts).toBe(0);
    stop.click();
    expect(backend.stops).toBe(1);
  });

  it('marks newly enabled start and stop buttons aria-disabled while keeping them focusable during ACTION_GUARD_MS', async () => {
    backend.session.set(sessionViewFrom(summary()));
    TestBed.tick();
    // 停止は押せるようになったばかり: disabledInteractive で aria-disabled="true"、フォーカス可能で押しても何もしない
    expect(stopButton().getAttribute('aria-disabled')).toBe('true');
    expect(stopButton().disabled).toBe(false);
    expect(stopButton().getAttribute('data-armed')).toBe('false');
    stopButton().focus();
    expect(document.activeElement).toBe(stopButton());
    stopButton().click();
    expect(backend.stops).toBe(0);
    await vi.advanceTimersByTimeAsync(GUARD_MS);
    TestBed.tick();
    expect(stopButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(stopButton().getAttribute('data-armed')).toBe('true');
    stopButton().click();
    expect(backend.stops).toBe(1);
  });

  it('does not start a run with a click meant for stop just as the run ends', async () => {
    const running = sessionViewFrom(summary());
    await show(running);
    backend.session.set(sessionViewFrom(summary(), summary(ENDED)));
    TestBed.tick();
    // 利用者は同じ位置（停止）を押す: 停止は押せない。開始は別の位置にあり、ACTION_GUARD_MS の間は aria-disabled="true"
    expect(startButton().getAttribute('aria-disabled')).toBe('true');
    expect(startButton().disabled).toBe(false);
    expect(startButton().getAttribute('data-armed')).toBe('false');
    startButton().focus();
    expect(document.activeElement).toBe(startButton());
    stopButton().click();
    startButton().click();
    expect(backend.stops).toBe(0);
    expect(backend.starts).toBe(0);
    expect(startButton().textContent).toContain('開始');
    await vi.advanceTimersByTimeAsync(GUARD_MS);
    TestBed.tick();
    expect(startButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(startButton().getAttribute('data-armed')).toBe('true');
    startButton().click();
    expect(backend.starts).toBe(1);
  });

  it('syncs --app-sticky-top to the sticky status bar height and clears it on destroy', () => {
    const statusEl = (fixture.nativeElement as HTMLElement).querySelector('app-run-status')!;
    const height = Math.ceil(statusEl.getBoundingClientRect().height);
    expect(height).toBeGreaterThan(0);
    expect(document.documentElement.style.getPropertyValue('--app-sticky-top')).toBe(
      `${height + 8}px`,
    );
    fixture.destroy();
    expect(document.documentElement.style.getPropertyValue('--app-sticky-top')).toBe('');
  });

  it('does not confirm a force stop for a different run or server', async () => {
    const answer = new Subject<boolean>();
    vi.spyOn(TestBed.inject(MatDialog), 'open').mockReturnValue({
      afterClosed: () => answer,
    } as never);
    await show(sessionViewFrom(summary(), summary({ stop: 'requested' })));
    (query('force-stop') as HTMLButtonElement).click();
    backend.target = { run_id: '1', instance: 'two' };
    answer.next(true);
    answer.complete();
    expect(backend.forces).toBe(0);
  });

  it('does not show the previous run stop while a new run starts', async () => {
    await show(sessionViewFrom(summary({ ...ENDED, stop: 'requested' })));
    backend.starting.set(true);
    await settle();
    expect(stopButton().textContent).not.toContain('止めています');
    expect(query('outcome')?.textContent).toContain('始めています');
    expect(query('force-stop')).toBeNull();
  });

  it('does not stop without waiting on a second click', async () => {
    const running = sessionViewFrom(summary());
    await show(running);
    stopButton().click();
    backend.stopping.set('stop');
    TestBed.tick();
    stopButton().click();
    // 停止を受け付けた要約が当たった後の 2 回目のクリック
    backend.stopping.set(null);
    await show(sessionViewFrom(summary(), summary({ stop: 'requested' })));
    stopButton().click();
    expect(backend.stops).toBe(1);
    expect(stopButton().textContent).toContain('停止');
    expect(stopButton().textContent).not.toContain('止めています');
    expect(stopButton().getAttribute('title')).toMatch(/停止を要求しました|止めています/);
    expect(stopButton().getAttribute('aria-disabled')).toBe('true');
    expect(query('force-stop')).not.toBeNull();
  });

  it('does not say that it stops once the stopped run has ended', async () => {
    await show(sessionViewFrom(summary({ stop: 'requested' })));
    expect(stopButton().textContent).toContain('停止');
    expect(stopButton().textContent).not.toContain('止めています');
    await show(
      sessionViewFrom(
        summary({
          ...ENDED,
          stop: 'requested',
          launcher: exited(130),
        }),
      ),
    );
    expect(stopButton().getAttribute('aria-disabled')).toBe('true');
    expect(stopButton().textContent).not.toContain('止めています');
    expect(stopButton().textContent).toContain('停止');
  });

  it('says when the simulation is paused, its speed, and how late it is, in words', async () => {
    // 一時停止しているかと速さは、ランチャーの state が言う（time の事象には無い）
    const state = (paused: boolean, speed: number | 'max' = 1) =>
      ({
        seq: 3,
        rev: 3,
        phase: 'running',
        paused,
        paused_at_ms: paused ? 0 : null,
        holding: false,
        speed,
        pacing: null,
        stop: null,
        scenario: false,
        allowed: {},
      }) satisfies SessionSummary['launcher_state'];
    const time = (extra: Partial<NonNullable<SessionSummary['time']>> = {}) => ({
      sim_ms: 0,
      actual_speed: null,
      late_steps: 0,
      max_late_ms: 0,
      slipped_ms: 0,
      late_ms: 0,
      omitted_fields: [] as string[],
      ...extra,
    });
    await show(sessionViewFrom(summary({ time: time(), launcher_state: state(true) })));
    expect(query('outcome')?.textContent).toContain('一時停止中');
    expect(query('header-speed-1')?.getAttribute('aria-pressed')).toBe('true');
    expect(query('sim-time')?.textContent).toContain('0.000');
    expect(query('late')?.textContent?.trim()).toBe('');
    // 読み上げるのは、遅れが「ある」になったときの決まった文だけ（数は読み上げない）
    expect(query('late-announce')?.getAttribute('role')).toBe('status');
    expect(query('late')?.getAttribute('role')).toBeNull();
    // 許容の内の小さな遅れ（刻みの同期のたびに出たり消えたりする）は、遅れとして言わない
    await show(
      sessionViewFrom(
        summary({
          time: time({ sim_ms: 100, late_ms: 3 }),
          launcher_state: state(false),
        }),
      ),
    );
    expect(query('late')?.textContent?.trim()).toBe('');
    expect(query('late-announce')?.textContent?.trim()).toBe('');
    await show(
      sessionViewFrom(
        summary({
          time: time({ sim_ms: 300, late_steps: 1, max_late_ms: 200, slipped_ms: 200 }),
          launcher_state: state(false),
        }),
      ),
    );
    expect(query('outcome')?.textContent).toContain('実行中');
    expect(query('late')?.textContent).toContain('実時間に遅れました');
    expect(query('late')?.textContent).toContain('200 ms');
    expect(query('late-announce')?.textContent?.trim()).toBe('実時間に遅れました。');
    // 数が変わっても、読み上げる文は変わらない
    await show(
      sessionViewFrom(
        summary({
          time: time({ sim_ms: 900, late_steps: 2, max_late_ms: 300, slipped_ms: 500 }),
          launcher_state: state(false),
        }),
      ),
    );
    expect(query('late')?.textContent).toContain('500 ms');
    expect(query('late-announce')?.textContent?.trim()).toBe('実時間に遅れました。');
    // 途中で最速に変えても、それまでの遅れは出したまま
    await show(
      sessionViewFrom(
        summary({
          time: time({ late_steps: 1 }),
          launcher_state: state(false, 'max'),
        }),
      ),
    );
    expect(query('late')?.textContent).toContain('実時間に遅れました');
    expect(query('header-speed-max')?.getAttribute('aria-pressed')).toBe('true');
    // 時刻と速さは正面の口の `clock` のもの（時刻のカードと同じ値）
    backend.clockGiven.set({ sim_ms: 1500, speed: 2, actual_speed: null, pacing: 'on-time' });
    await settle();
    expect(query('header-speed-2')?.getAttribute('aria-pressed')).toBe('true');
    expect(query('sim-time')?.textContent).toContain('1.500');
  });

  it('says only what it waits for while stopping (Stop label stays fixed)', async () => {
    await show(sessionViewFrom(summary({ stop: 'requested' })));
    expect(stopButton().textContent).toContain('停止');
    expect(stopButton().textContent).not.toContain('止めています');
    expect(query('outcome')?.textContent).toContain('参加プロセスの終了を待っています');
    expect(query('outcome')?.textContent).not.toContain('止めています');
    await show(sessionViewFrom(summary({ stop: 'forced' })));
    expect(query('outcome')?.textContent).toContain(
      '残っている参加プロセスの強制終了を待っています',
    );
  });

  it('can be asked to stop while the start waits for its answer', async () => {
    backend.target = null;
    backend.starting.set(true);
    await settle();
    expect(query('outcome')?.textContent).toContain('始めています');
    expect(startButton().getAttribute('aria-disabled')).toBe('true');
    stopButton().click();
    expect(backend.stops).toBe(1);
    backend.stopWhileStarting.set(true);
    await settle();
    expect(query('outcome')?.textContent).toContain('開始をやめます');
    expect(stopButton().textContent).toContain('停止');
    expect(stopButton().getAttribute('title')).toMatch(/停止を要求しました|止めています/);
  });

  it('can stop a running launcher while the WebSocket is down, says what it does not see, and does not start until in step with the server', async () => {
    backend.ready.set(false);
    await show(sessionViewFrom(summary()));
    expect(query('blocked')?.textContent).toContain('最新の状態は見えていませんが');
    stopButton().click();
    expect(backend.stops).toBe(1);
    // 開始は、揃うまでできない
    await show(sessionViewFrom(summary(ENDED)));
    expect(startButton().getAttribute('aria-disabled')).toBe('true');
    startButton().click();
    expect(backend.starts).toBe(0);
    expect(query('blocked')?.textContent).toContain('サーバーと揃うまで');
  });

  it('shows a run that was stopped or interrupted in a neutral tone, not as a failure', async () => {
    for (const [name, end, ok, code, label] of [
      ['stopped', 'stopped', true, 'stopped', '操作で停止'],
      ['incomplete', 'stopped', false, 'stopped', 'シナリオの途中で停止'],
      ['interrupted', 'interrupted', false, 'interrupted', '中断'],
    ] as const) {
      const result = {
        result: name,
        end,
        ok,
        message: 'm',
        findings: [{ severity: 'note', code, message: 'm' }],
        participants: [],
      };
      await show(
        sessionViewFrom(
          summary({
            state: 'ended',
            launcher: exited(0),
            result: result as unknown as SessionSummary['result'],
          }),
        ),
      );
      expect(query('outcome')?.getAttribute('data-tone')).toBe('neutral');
      expect(query('outcome')?.textContent).toContain('■');
      expect(query('outcome')?.textContent).not.toContain('✕');
      expect(query('outcome')?.textContent).toContain(label);
      expect(query('first-error')).toBeNull();
    }
  });

  it('decides the tone and the words from the result of the front door, and shows an end it has no words for in English', async () => {
    const ended = (result: object) =>
      sessionViewFrom(
        summary({
          state: 'ended',
          launcher: exited(1),
          result: {
            findings: [{ severity: 'error', code: 'participant-failed', message: 'it failed' }],
            participants: [],
            ...result,
          } as unknown as SessionSummary['result'],
        }),
      );
    // 止めた実行でも、誤りがあれば失敗（シナリオの途中で止めた実行とは、結果の名前で分ける）
    await show(ended({ result: 'failed', end: 'stopped', ok: false, message: 'm' }));
    expect(query('outcome')?.getAttribute('data-tone')).toBe('bad');
    expect(query('outcome')?.textContent).toContain('✕');
    expect(query('outcome')?.textContent).toContain('失敗');
    expect(query('first-error')?.textContent).toContain('participant-failed: it failed');
    // end で決まらない結果（何も始めなかった null、新しいランチャーの値）は、結果の名前の日本語
    for (const end of [null, 'some_new_end']) {
      await show(ended({ result: 'check_failed', end, ok: false, message: 'm' }));
      expect(query('outcome')?.getAttribute('data-tone')).toBe('bad');
      expect(query('outcome')?.textContent).toContain('照合の誤りで起動しなかった');
      expect(query('outcome')?.querySelector('[lang="en"]')).toBeNull();
    }
    // 名前もない（読めない結果、新しい名前）ときだけ、ランチャーの英語の文に lang="en"
    const message = 'The run ended in a way this screen does not know';
    for (const result of ['', 'some_new_result']) {
      await show(ended({ result, end: null, ok: false, message }));
      expect(query('outcome')?.getAttribute('data-tone')).toBe('bad');
      expect(query('outcome')?.querySelector('[lang="en"]')?.textContent).toBe(message);
    }
    // 前の実行の文の中では、英語の部分だけに lang="en"
    backend.otherSelection.set(true);
    await settle();
    expect(query('outcome')?.textContent).toContain(`前の実行: ${message}`);
    expect(query('outcome')?.querySelector('[lang="en"]')?.textContent).toBe(message);
    backend.otherSelection.set(false);
    await show(ended({ result: 'passed', end: 'completed', ok: true, message: 'm' }));
    expect(query('outcome')?.getAttribute('data-tone')).toBe('good');
    expect(query('outcome')?.textContent).toContain('✓成功');
    expect(query('outcome')?.querySelector('[lang="en"]')).toBeNull();
    expect(query('first-error')).toBeNull();
  });

  it('follows the run state of the front door: a start from another page, and a launcher that stops by itself', async () => {
    await show(sessionViewFrom(summary(ENDED)));
    expect(query('outcome')?.textContent).toContain('成功');
    // ほかの画面の開始が届くのを待つ間は、前の結果を出さない
    backend.statusGiven.set({ ...backend.status(), run: 'starting', result: null });
    await settle();
    expect(query('outcome')?.textContent).toContain('始めています');
    expect(query('outcome')?.getAttribute('data-tone')).toBe('active');
    // ランチャーが自分で止めている間（stop_at_ms に着いた）は、止めるよう頼んでいないので実行中
    await show(sessionViewFrom(summary({ phase: 'stopping' })));
    backend.statusGiven.set({ ...backend.status(), run: 'stopping' });
    await settle();
    expect(query('outcome')?.textContent).toContain('実行中');
  });

  it('says when the launcher has written nothing for a while, in a status region that is always there', async () => {
    expect(query('silent')?.getAttribute('role')).toBe('status');
    await show(
      sessionViewFrom(
        summary({
          launcher: {
            mode: 'cold',
            running: true,
            process_alive: true,
            exit_code: null,
            signal: null,
            silent_s: 10,
          },
        }),
      ),
    );
    expect(query('silent')?.textContent).toContain('10 秒以上、何も届いていません');
    await show(sessionViewFrom(summary()));
    expect(query('silent')?.textContent?.trim()).toBe('');
  });

  it('names the parts it cannot show', async () => {
    await show(
      sessionViewFrom(summary({ unreadable: ['result.participants', 'result.findings'] })),
    );
    expect(query('unreadable')?.textContent).toContain('一部を表示できません');
    expect(query('unreadable')?.textContent).toContain('result.participants');
  });

  it('can stop a launcher that runs on after its result', async () => {
    const result = {
      result: 'passed',
      end: 'completed',
      ok: true,
      message: 'm',
      findings: [],
      participants: [],
    };
    await show(sessionViewFrom(summary({ result: result as unknown as SessionSummary['result'] })));
    expect(stopButton().textContent).toContain('停止');
    expect(stopButton().getAttribute('aria-disabled')).not.toBe('true');
    expect(query('outcome')?.textContent).toContain('ランチャーが終わるのを待っています');
  });

  it('says that the launcher ended without a result, and moves the phases to the end', async () => {
    await show(
      sessionViewFrom(
        summary({
          state: 'ended',
          launcher: exited(70),
        }),
      ),
    );
    expect(query('outcome')?.textContent).toContain('異常終了（終了コード 70）');
    expect(query('outcome')?.getAttribute('role')).toBe('status');
    const phases = (fixture.nativeElement as HTMLElement).querySelector('[aria-label="段階"]');
    expect(phases?.querySelector('[aria-current="step"]')?.textContent).toContain('終了');
    expect(phases?.textContent).toContain('実行（中断）');
    expect(phases?.querySelector('.todo')?.textContent).toContain('停止中');
    expect(startButton().textContent).toContain('開始');
  });

  it('starts, not runs again, when another file is chosen, and says the result is of the run before', async () => {
    await show(
      sessionViewFrom(
        summary({
          state: 'ended',
          launcher: exited(70),
        }),
      ),
    );
    backend.otherSelection.set(true);
    await settle();
    expect(startButton().textContent).toContain('開始');
    expect(startButton().textContent).not.toContain('もう一度');
    expect(query('outcome')?.textContent).toContain('前の実行: 異常終了（終了コード 70）');
  });

  it('shows handover paused/running summary only when active and handed over, never when ended or failed', async () => {
    const handoverState = (paused: boolean) => ({
      seq: 2,
      rev: 2,
      phase: 'running',
      paused,
      paused_at_ms: paused ? 500 : null,
      holding: false,
      speed: 'max' as const,
      pacing: paused ? 'not-paced' : 'on-time',
      stop: { requests: 0, by: null },
      scenario: true,
      handed_over: true,
      scenario_over_at_ms: 500,
      allowed: {},
      outside: [],
    });
    const scenarioSummary = (status: 'passed' | 'failed' | 'incomplete' | null = 'passed') => ({
      file: 'scenarios/a.yaml',
      name: 'a',
      step_count: 1,
      steps: [],
      steps_omitted: 0,
      status,
      over_at_ms: 500,
    });

    await show(
      sessionViewFrom(
        summary({
          launcher_state: handoverState(true),
          scenario: scenarioSummary('passed'),
        }),
      ),
    );
    expect(query('outcome')?.getAttribute('data-tone')).toBe('good');
    expect(query('outcome')?.textContent).toContain('一時停止中');
    expect(query('outcome')?.textContent).toContain('500 ms');

    await show(
      sessionViewFrom(
        summary({
          launcher_state: handoverState(false),
          scenario: scenarioSummary('passed'),
        }),
      ),
    );
    expect(query('outcome')?.getAttribute('data-tone')).toBe('good');
    expect(query('outcome')?.textContent).toContain('実行中');
    expect(query('outcome')?.textContent).toContain('500 ms');

    // Ended or crashed never uses handover summary
    await show(
      sessionViewFrom(
        summary({
          ...ENDED,
          launcher_state: handoverState(true),
          scenario: scenarioSummary('passed'),
        }),
      ),
    );
    expect(query('outcome')?.textContent).not.toContain('引き継ぎ');

    await show(
      sessionViewFrom(
        summary({
          state: 'ended',
          launcher: exited(1),
          launcher_state: handoverState(true),
          scenario: scenarioSummary('passed'),
        }),
      ),
    );
    expect(query('outcome')?.textContent).toContain('異常終了');
    expect(query('outcome')?.textContent).not.toContain('引き継ぎ');
  });

  it('highlights the effective idle launch speed from SpeedPreference without leaking ended session speed', async () => {
    // Ended session on a different config file does not leak its speed into sim.yaml
    await show(sessionViewFrom(summary({ ...ENDED, file: 'other.yaml', speed: 5 })));
    expect(query('header-speed-1')?.getAttribute('aria-pressed')).toBe('true');
    expect(query('header-speed-5')?.getAttribute('aria-pressed')).toBe('false');

    // Ended session on the same config file also does not overwrite preferred idle speed (D7)
    await show(sessionViewFrom(summary({ ...ENDED, file: 'sim.yaml', speed: 5 })));
    expect(query('header-speed-1')?.getAttribute('aria-pressed')).toBe('true');
    expect(query('header-speed-5')?.getAttribute('aria-pressed')).toBe('false');

    // Selecting a Tier 2 idle speed updates SpeedPreference and highlights the chosen speed
    (query('header-speed-2') as HTMLButtonElement).click();
    await settle();
    expect(backend.preferredSpeed()).toBe(2);
    expect(query('header-speed-2')?.getAttribute('aria-pressed')).toBe('true');
    expect(query('header-speed-1')?.getAttribute('aria-pressed')).toBe('false');
  });
});
