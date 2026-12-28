import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BATCH_MS, type ParticipantView } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { RunCommands } from '../core/session/run-commands';
import { ParticipantStatus } from './participant-status';

function participant(name: string, extra: Partial<ParticipantView> = {}): ParticipantView {
  return {
    name,
    state: 'joined',
    required: true,
    pid: 1,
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
    ...extra,
  };
}

function link(
  state: string,
  extra: { variables?: number; version?: number } = {},
): ParticipantView['controlLink'] {
  return { state, variables: null, version: null, late_messages: null, ...extra };
}

@Component({
  imports: [ParticipantStatus],
  template: `<app-participant-status
    [participants]="participants()"
    [launcherGone]="gone()"
    [ended]="ended()"
    [stays]="stays()"
  />`,
})
class Host {
  readonly participants = signal<readonly ParticipantView[]>([]);
  readonly gone = signal(false);
  readonly ended = signal(false);
  readonly stays = signal<ReadonlyMap<string, string>>(new Map());
}

describe('ParticipantStatus', () => {
  let fixture: ComponentFixture<Host>;

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  function row(name: string): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="status-${name}"]`);
  }

  it('shows how each participant is linked to its variables, a trouble in words', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 17 }) }),
      participant('Dashboard', {
        controlLink: link('version_mismatch', { version: 1 }),
      }),
      participant('Gauge', { controlLink: link('no_hello') }),
      participant('Meter', { controlLink: link('not_offered') }),
      participant('Logger', { controlLink: link('none') }),
      participant('Old'),
    ]);
    await fixture.whenStable();
    const control = (name: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="control-${name}"]`);
    expect(control('Engine')?.textContent).toContain('つながった（17 個）');
    expect(control('Dashboard')?.textContent).toContain('形式の版 1 が違う');
    expect(control('Dashboard')?.textContent).toContain('⚠');
    expect(control('Gauge')?.textContent).toContain('hello が来なかった');
    expect(control('Meter')?.textContent).toContain('読み書きの口を出していない');
    expect(control('Meter')?.textContent).not.toContain('⚠');
    expect(control('Logger')?.textContent).toContain('変数: なし');
    expect(control('Old')).toBeNull(); // 口を知らせない古いランチャー
  });

  it('shows a participant whose end was never told as unknown once the launcher is gone', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine'),
      participant('Dashboard', { state: 'ended', exitCode: 0 }),
      participant('Logger', { state: 'disabled', pid: null }),
      participant('Late', { state: null, pid: null }),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.textContent).toContain('参加した');

    fixture.componentInstance.gone.set(true);
    await fixture.whenStable();
    expect(row('Engine')?.textContent).toContain('不明');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="participants-unknown"]')
        ?.textContent,
    ).toContain('ランチャーが先に終わった');
    expect(row('Engine')?.textContent).toContain('最後の知らせ: 参加した');
    expect(row('Engine')?.getAttribute('data-state')).toBe('unknown');
    expect(row('Late')?.textContent).toContain('不明');
    expect(row('Late')?.textContent).not.toContain('最後の知らせ');
    // 終わりが届いたものは、そのまま
    expect(row('Dashboard')?.textContent).toContain('終了した');
    expect(row('Dashboard')?.textContent).toContain('終了コード 0');
    expect(row('Logger')?.textContent).toContain('外した');
  });

  it('shows a participant the launcher has decided failed at once, with the reason in words', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { state: 'failed', failure: 'left_simulation', message: 'it left' }),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.textContent).toContain('失敗');
    expect(row('Engine')?.textContent).toContain('シミュレーションを去った');
    expect(row('Engine')?.getAttribute('data-state')).toBe('bad');
    // ランチャーの英語の値は title に
    expect(row('Engine')?.textContent).not.toContain('left_simulation');
    expect(row('Engine')?.querySelector('[title="left_simulation: it left"]')).not.toBeNull();
    // プロセスが終わっても失敗のまま
    fixture.componentInstance.participants.set([
      participant('Engine', { state: 'ended', exitCode: 0, failure: 'left_simulation' }),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.textContent).toContain('失敗');
    expect(row('Engine')?.getAttribute('data-state')).toBe('bad');
  });

  it('does not show a participant the launcher stopped as failed', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { state: 'ended', exitCode: 130, stopRequested: true }),
      participant('Logger', {
        state: 'ended',
        exitCode: null,
        signal: 'SIGTERM',
        stopRequested: true,
      }),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.getAttribute('data-state')).toBe('stopped');
    expect(row('Logger')?.getAttribute('data-state')).toBe('stopped');
    expect(row('Engine')?.textContent).toContain('■');
  });

  it('shows the command to start a participant the user starts, as text, until it joins', async () => {
    const line = '/ecu/dash --name Dashboard <b>x</b>';
    const manual = { manual: true, commandLine: line, workingDirectory: '/root dir' };
    fixture.componentInstance.participants.set([
      participant('Dashboard', { state: 'manual', pid: null, ...manual }),
    ]);
    await fixture.whenStable();
    expect(row('Dashboard')?.textContent).toContain('自分で起動する: 参加を待っています');
    const command = row('Dashboard')?.querySelector('[data-testid="manual-command-Dashboard"]');
    expect(command?.querySelector('pre')?.textContent).toBe(line); // HTML として読まない
    expect(command?.querySelector('b')).toBeNull();
    expect(command?.textContent).toContain('/root dir');
    // 環境変数を言われていなければ、その行はない
    expect(command?.querySelector('[data-testid="manual-environment-Dashboard"]')).toBeNull();

    fixture.componentInstance.participants.set([
      participant('Dashboard', { state: 'joined', pid: null, ...manual }),
    ]);
    await fixture.whenStable();
    expect(row('Dashboard')?.textContent).toContain('参加した（自分で起動）');
    expect(row('Dashboard')?.querySelector('[data-testid="manual-command-Dashboard"]')).toBeNull();

    // 終わった後も残っているとランチャーが知らせた
    fixture.componentInstance.ended.set(true);
    fixture.componentInstance.stays.set(
      new Map([['Dashboard', 'Dashboard (started by you, manual) ...']]),
    );
    await fixture.whenStable();
    expect(
      row('Dashboard')?.querySelector('[data-testid="manual-stays-Dashboard"]')?.textContent,
    ).toContain('自分で終わらせてください');

    // 参加しないまま終わった
    fixture.componentInstance.participants.set([
      participant('Dashboard', { state: 'manual', pid: null, ...manual }),
    ]);
    await fixture.whenStable();
    expect(row('Dashboard')?.textContent).toContain('参加しなかった（自分で起動）');
    expect(row('Dashboard')?.querySelector('[data-testid="manual-command-Dashboard"]')).toBeNull();
  });

  it('shows each variable to set before the command, by name and value, with its own copy button', async () => {
    const line = '/ecu/dash --name Dashboard';
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      fixture.componentInstance.participants.set([
        participant('Dashboard', {
          state: 'manual',
          pid: null,
          manual: true,
          commandLine: line,
          workingDirectory: '/root',
          environment: { VEHICLE_SIL_LISTEN_ON_NETWORK: '1', OTHER: 'a b' },
        }),
      ]);
      await fixture.whenStable();
      const command = row('Dashboard')?.querySelector('[data-testid="manual-command-Dashboard"]');
      const environment = command?.querySelector('[data-testid="manual-environment-Dashboard"]');
      expect(environment?.textContent).toContain('環境変数を設定します');
      // 名前と値は分けて出す（値に空白があっても、どこまでが値か読める）
      const other = environment?.querySelector('[data-testid="manual-variable-OTHER"]');
      expect(other?.querySelector('.variable-name')?.textContent).toBe('OTHER');
      expect(other?.querySelector('.variable-value')?.textContent).toBe('a b');
      expect(command?.querySelector('pre')?.textContent).toBe(line);

      // 変数のボタンは 名前=値 を写し、そのボタンだけが「コピーしました」になる
      const listen = environment?.querySelector(
        '[data-testid="manual-variable-VEHICLE_SIL_LISTEN_ON_NETWORK"] button',
      ) as HTMLButtonElement;
      listen.click();
      await fixture.whenStable();
      expect(writeText).toHaveBeenLastCalledWith('VEHICLE_SIL_LISTEN_ON_NETWORK=1');
      expect(listen.textContent).toContain('コピーしました');
      expect(other?.querySelector('button')?.textContent).not.toContain('コピーしました');

      // コマンドのボタンは、コマンドだけを写す
      const commandButton = command?.querySelector(':scope > button') as HTMLButtonElement;
      commandButton.click();
      await fixture.whenStable();
      expect(writeText).toHaveBeenLastCalledWith(line);
      expect(commandButton.textContent).toContain('コピーしました');
      expect(listen.textContent).not.toContain('コピーしました');
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('names the fields the server left out', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { omittedFields: ['command', 'environment'] }),
      participant('Dashboard'),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.textContent).toContain('大きすぎて省いた欄: command');
    expect(row('Engine')?.textContent).toContain('environment');
    expect(row('Dashboard')?.textContent).not.toContain('省いた');
  });
});

@Component({
  imports: [ParticipantStatus],
  template: `<app-participant-status
    [participants]="participants()"
    [launcherGone]="gone()"
    [ended]="ended()"
    [stays]="stays()"
    [peerControls]="true"
  />`,
})
class PeerControlHost {
  readonly participants = signal<readonly ParticipantView[]>([]);
  readonly gone = signal(false);
  readonly ended = signal(false);
  readonly stays = signal<ReadonlyMap<string, string>>(new Map());
}

describe('ParticipantStatus peer controls', () => {
  const okAllowed = { ok: true, reason: null, message: null, caution: null };
  const refusalAllowed = (reason: string, message: string) => ({
    ok: false,
    reason,
    message,
    caution: null,
  });

  function makeLauncherState(
    rev: number,
    overrides: Record<string, unknown> = {},
    allowedOverrides: Record<string, unknown> = {},
  ) {
    return {
      event: 'state',
      seq: 10 + rev,
      t_ms: 100 * rev,
      rev,
      phase: 'running',
      paused: false,
      paused_at_ms: null,
      holding: false,
      speed: 1,
      pacing: 'on-time',
      stop: { requests: 0, by: null },
      scenario: false,
      allowed: {
        pause: okAllowed,
        resume: refusalAllowed('not-paused', 'not paused'),
        step: { ...refusalAllowed('not-paused', 'not paused'), min_ms: 10, max_ms: 5000 },
        speed: { ...okAllowed, min: 0.5, max: 100 },
        run_until: okAllowed,
        stop: okAllowed,
        write: okAllowed,
        ...allowedOverrides,
      },
      outside: [],
      ...overrides,
    };
  }

  function makeVarsPayload(
    peers: {
      name: string;
      connected: boolean;
      incarnation?: string;
      connection_id?: number;
    }[],
    state: 'ready' | 'connecting' = 'ready',
  ) {
    return {
      state,
      reason: state === 'connecting' ? 'connecting' : null,
      initial: { state: 'ready' },
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
      peers: peers.map((p) => ({
        name: p.name,
        connected: p.connected,
        step0_eligible: true,
        ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
        ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
        variables: [],
      })),
    };
  }

  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let fixture: ComponentFixture<PeerControlHost>;
  let streamSeq: number;

  function makeHello(
    runId: string,
    peers: { name: string; connected: boolean; incarnation?: string; connection_id?: number }[],
    options: {
      instance?: string;
      launcherState?: Record<string, unknown>;
      scenario?: Record<string, unknown> | null;
    } = {},
  ) {
    const allowed = {
      start: refusalAllowed('already-running', 'already running'),
      stop: okAllowed,
      force: okAllowed,
      save: okAllowed,
    };
    return {
      type: 'hello',
      vehicle_sil_gui: 7,
      version: '0.1.0',
      instance: options.instance ?? 'inst-1',
      stream_seq: ++streamSeq,
      allowed,
      replay: null,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: runId,
        file: 'sim.yaml',
        state: 'running',
        launcher: {
          pid: 1,
          running: true,
          mode: 'cold',
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        stop: 'none',
        phase: 'running',
        launcher_state: options.launcherState ?? makeLauncherState(1),
        allowed,
        timeline_url: null,
        intent: {},
        variables: makeVarsPayload(peers),
        ...(options.scenario !== undefined ? { scenario: options.scenario } : {}),
      },
    };
  }

  async function deliver(...messages: Record<string, unknown>[]): Promise<void> {
    const sock = fake.last();
    for (const msg of messages) {
      sock.send(msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++streamSeq } : msg);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  function toggleButton(name: string): HTMLButtonElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="peer-toggle-${name}"]`,
    );
  }

  function modeSelect(name: string): HTMLSelectElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="peer-mode-${name}"]`,
    );
  }

  function explicitInput(name: string): HTMLInputElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="peer-inputs-${name}"]`,
    );
  }

  function peerNote(name: string): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="peer-note-${name}"]`,
    );
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    streamSeq = 0;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(PeerControlHost);
    fixture.detectChanges();
    await fixture.whenStable();
    http.expectOne('api/configs').flush({ root: '/root', files: [], truncated: false });
    fake.last().open();
  });

  afterEach(() => {
    try {
      http.verify();
    } finally {
      vi.useRealTimers();
      sessionStorage.clear();
    }
  });

  it('shows individual controls only for controllable participants and keeps manual copy intact', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 4 }) }),
      participant('Brake', { state: 'ended', stopRequested: true }),
      participant('Dashboard', {
        state: 'manual',
        pid: null,
        manual: true,
        commandLine: '/ecu/dash --name Dashboard',
      }),
      participant('DisabledEcu', { state: 'disabled', pid: null }),
      participant('Logger', { controlLink: link('none') }),
      participant('NoAgent', { controlLink: link('not_offered') }),
      participant('Mismatch', { controlLink: link('version_mismatch', { version: 1 }) }),
    ]);
    await deliver(
      makeHello('1', [
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: false },
      ]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(toggleButton('Engine')).not.toBeNull();
    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('Engine')?.getAttribute('aria-disabled')).not.toBe('true');

    expect(toggleButton('Brake')).not.toBeNull();
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('start');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).not.toBe('true');
    expect(modeSelect('Brake')).not.toBeNull();

    // Non-controllable participants get zero Start/Stop buttons; manual command copy stays intact.
    expect(toggleButton('Dashboard')).toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="manual-command-Dashboard"]',
      ),
    ).not.toBeNull();
    expect(toggleButton('DisabledEcu')).toBeNull();
    expect(toggleButton('Logger')).toBeNull();
    expect(toggleButton('NoAgent')).toBeNull();
    expect(toggleButton('Mismatch')).toBeNull();
  });

  it('suppresses in-flight double clicks, unlocks on HTTP 200 before WS, supports reset/keep/explicit modes, distinguishes refused/unknown, and blocks during scenario while keeping global Stop active', async () => {
    const runCommands = TestBed.inject(RunCommands);
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true }),
    ]);
    await deliver(makeHello('1', [{ name: 'Brake', connected: false }]), {
      type: 'synced',
      run_id: '1',
      last_seq: 1,
    });

    // Select 'keep' mode and click twice rapidly -> only 1 POST while in flight.
    const select = modeSelect('Brake')!;
    select.value = 'keep';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const btn = toggleButton('Brake')!;
    btn.click();
    btn.click();
    fixture.detectChanges();

    const startReq = http.expectOne('api/runs/1/peers/start');
    expect(startReq.request.body).toEqual({
      instance: 'inst-1',
      peer: 'Brake',
      keep_inputs: 'all',
    });
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.textContent?.trim()).toBe('起動中…');

    // Early HTTP 200 before WS update -> immediately unlocks with 0 automatic retries.
    startReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
    http.verify();

    // One manual re-click before WS update is allowed and surfaces 503 peer-op-busy mutated:false as refused.
    btn.click();
    fixture.detectChanges();
    http.expectOne('api/runs/1/peers/start').flush(
      {
        error: {
          code: 'peer-op-busy',
          message: 'peer op busy',
          detail: { mutated: false },
        },
      },
      { status: 503, statusText: 'Service Unavailable' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('refused');
    expect(peerNote('Brake')?.textContent).toContain('peer op busy');
    expect(peerNote('Brake')?.textContent).not.toContain('成否不明');
    http.verify();

    // WS confirms connected -> Stop button appears; double-click sends 1 pinned Stop and unlocks on 200.
    fixture.componentInstance.participants.set([
      participant('Brake', { controlLink: link('connected', { variables: 1 }) }),
    ]);
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 4 },
      ]),
    });
    expect(btn.getAttribute('data-action')).toBe('stop');
    btn.click();
    btn.click();
    fixture.detectChanges();

    const stopReq = http.expectOne('api/runs/1/peers/stop');
    expect(stopReq.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-2', connection_id: 4 },
    });
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.textContent?.trim()).toBe('停止中…');

    stopReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
    http.verify();

    // Scenario running disables individual peer toggle while leaving global Stop enabled.
    await deliver({
      type: 'event',
      run_id: '1',
      event: makeLauncherState(
        2,
        { scenario: true },
        { write: refusalAllowed('scenario-running', 'scenario is running') },
      ),
    });
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('blocked');
    expect(peerNote('Brake')?.textContent).toContain('シナリオ実行中');
    expect(runCommands.controls().stop.ok).toBe(true);
    btn.click();
    http.verify();

    // Exit scenario, disconnect Brake, test explicit syntax validation (0 HTTP) + 504 unknown diagnostic.
    await deliver(
      { type: 'event', run_id: '1', event: makeLauncherState(3) },
      {
        type: 'variables',
        run_id: '1',
        variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
      },
    );
    const selectAfter = modeSelect('Brake')!;
    selectAfter.value = 'explicit';
    selectAfter.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const input = explicitInput('Brake')!;
    input.value = 'bad_entry';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    btn.click();
    fixture.detectChanges();
    http.verify();
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('local-error');
    expect(peerNote('Brake')?.textContent).toContain('variable=value');

    input.value = 'voltage=22, enabled=true';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    btn.click();
    fixture.detectChanges();
    const explicitReq = http.expectOne('api/runs/1/peers/start');
    expect(explicitReq.request.body).toEqual({
      instance: 'inst-1',
      peer: 'Brake',
      initial_inputs: { voltage: 22, enabled: true },
    });
    explicitReq.flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'peer start timed out',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('unknown');
    expect(peerNote('Brake')?.textContent).toContain('成否不明:');
    expect(peerNote('Brake')?.textContent).toContain('peer start timed out');
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
    http.verify();
  });

  it('discards held pointer and keyboard presses across generation restart, op flip, run switch, and link reconnect, and accepts the next fresh operation', async () => {
    fixture.componentInstance.participants.set([
      participant('Brake', { controlLink: link('connected', { variables: 1 }) }),
    ]);
    await deliver(
      makeHello('1', [{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    const btn = toggleButton('Brake')!;

    // 1. Pointer press held across peer restart (inc-1/2 -> inc-2/5) -> 0 HTTP.
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }));
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 },
      ]),
    });
    btn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    http.verify();

    // 2. Space key held across peer restart (inc-2/5 -> inc-3/7) -> 0 HTTP.
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-3', connection_id: 7 },
      ]),
    });
    btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // 3. Enter key held across operation flip (Stop -> Start) -> 0 HTTP.
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
    });
    btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // 4. Pointer press held across link disconnect/reconnect -> 0 HTTP.
    const socketsBefore = fake.sockets.length;
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }));
    fake.last().close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sockets.length).toBeGreaterThan(socketsBefore);
    fake.last().open();
    await deliver(makeHello('1', [{ name: 'Brake', connected: false }]), {
      type: 'synced',
      run_id: '1',
      last_seq: 10,
    });
    btn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    http.verify();

    // 5. Space key held across Run switch (run 1 -> run 2) -> 0 HTTP.
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliver(
      makeHello('2', [{ name: 'Brake', connected: true, incarnation: 'inc-r2', connection_id: 9 }]),
      { type: 'synced', run_id: '2', last_seq: 1 },
    );
    btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // 6. Fresh Space press on Run 2 sends pinned Stop to run 2 / inc-r2 / 9.
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    fixture.detectChanges();
    const req = http.expectOne('api/runs/2/peers/stop');
    expect(req.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-r2', connection_id: 9 },
    });
    req.flush({
      instance: 'inst-1',
      run_id: '2',
      peer: 'Brake',
      connection_id: 9,
      incarnation: 'inc-r2',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');
  });
});
