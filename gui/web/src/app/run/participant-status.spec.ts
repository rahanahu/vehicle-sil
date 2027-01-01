import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChangeDetectorRef, Component, inject, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { BATCH_MS, type ParticipantView } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { GUI_CLIENT, GUI_FRONT, SOCKET_FACTORY } from '../core/session/gui-client';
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

  it('suppresses old exit data on restart and historical connected links on exit', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', {
        state: 'joined',
        exitCode: 1,
        signal: 'SIGTERM',
        failure: 'process_ended',
      }),
      participant('Diag', { state: 'ended', exitCode: 0, controlLink: link('connected') }),
    ]);
    await fixture.whenStable();
    expect(row('Engine')?.getAttribute('data-state')).toBe('good');
    expect(row('Engine')?.textContent).not.toContain('終了コード');
    expect(row('Engine')?.textContent).not.toContain('SIGTERM');
    expect(row('Diag')?.textContent).not.toContain('つながった');
    expect(row('Diag')?.textContent).toContain('終了コード 0');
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
    [peerControls]="peerControls()"
  />`,
})
class PeerControlHost {
  readonly changeDetector = inject(ChangeDetectorRef);
  readonly participants = signal<readonly ParticipantView[]>([]);
  readonly gone = signal(false);
  readonly ended = signal(false);
  readonly stays = signal<ReadonlyMap<string, string>>(new Map());
  readonly peerControls = signal(true);
}

@Component({
  selector: 'app-test-deferred-peer-control-host',
  imports: [ParticipantStatus],
  template: `<app-participant-status
    [participants]="participants()"
    [launcherGone]="gone()"
    [ended]="ended()"
    [stays]="stays()"
    [peerControls]="peerControls()"
  />`,
})
class DeferredPeerControlHost {
  readonly changeDetector = inject(ChangeDetectorRef);
  readonly participants = signal<readonly ParticipantView[]>([]);
  readonly gone = signal(false);
  readonly ended = signal(false);
  readonly stays = signal<ReadonlyMap<string, string>>(new Map());
  readonly peerControls = signal(false);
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

  function makeCheckParticipant(
    name: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      name,
      line: 1,
      required: true,
      enabled: true,
      manual: false,
      step_ms: 10,
      status: 'ok',
      variables: [],
      control: null,
      role: 'ecu',
      describe: true,
      command: [`/ecu/${name.toLowerCase()}`],
      ...overrides,
    };
  }

  function makeCheck(participants: Record<string, unknown>[]): Record<string, unknown> {
    return {
      vehicle_sil_check: 2,
      file: 'sim.yaml',
      result: 'passed',
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants,
      networks: [],
      findings: [],
      scenario: null,
    };
  }

  function makeHello(
    runId: string,
    peers: { name: string; connected: boolean; incarnation?: string; connection_id?: number }[],
    options: {
      instance?: string;
      launcherState?: Record<string, unknown>;
      scenario?: Record<string, unknown> | null;
      check?: Record<string, unknown> | null;
      participants?: Record<string, unknown>[];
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
        ...(options.check !== undefined ? { check: options.check } : {}),
        ...(options.participants !== undefined ? { participants: options.participants } : {}),
      },
    };
  }

  async function deliverBatch(...messages: Record<string, unknown>[]): Promise<void> {
    const sock = fake.last();
    for (const msg of messages) {
      sock.send(msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++streamSeq } : msg);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
  }

  async function deliverWithoutRender(...messages: Record<string, unknown>[]): Promise<void> {
    // Keep the displayed button unchanged while the WebSocket batch updates live state.
    const view = fixture.componentInstance.changeDetector;
    view.detach();
    try {
      await deliverBatch(...messages);
    } finally {
      view.reattach();
    }
  }

  async function deliver(...messages: Record<string, unknown>[]): Promise<void> {
    await deliverBatch(...messages);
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

  it('classifies each restart from the live feed without the previous failure or stop request', async () => {
    await deliver(makeHello('1', []), { type: 'synced', run_id: '1', last_seq: 1 });
    let seq = 1;
    const process = async (...states: Record<string, unknown>[]) => {
      await deliver(
        ...states.map((state) => ({
          type: 'event',
          run_id: '1',
          event: { event: 'participant', name: 'Engine', seq: ++seq, t_ms: seq * 10, ...state },
        })),
      );
      fixture.componentInstance.participants.set(
        TestBed.inject(GUI_CLIENT).session.session.get()!.participants,
      );
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).querySelector('[data-testid="status-Engine"]')!;
    };
    const failed = await process(
      { state: 'started', pid: 7 },
      { state: 'failed', reason: 'process_ended', message: 'gen1 crash' },
      { state: 'ended', exit_code: 1 },
    );
    expect(failed.getAttribute('data-state')).toBe('bad');
    const clean = await process(
      { state: 'started', pid: 8 },
      { state: 'joined' },
      { state: 'stop_requested' },
      { state: 'ended', exit_code: 0 },
    );
    expect(clean.getAttribute('data-state')).not.toBe('bad');
    expect(clean.textContent).toContain('終了コード 0');
    const killed = await process(
      { state: 'started', pid: 9 },
      { state: 'killed', signal: 'SIGKILL' },
    );
    expect(killed.getAttribute('data-state')).toBe('bad');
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
    expect(peerNote('Brake')?.textContent).toContain('操作中');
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
    expect(peerNote('Brake')).toBeNull();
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

    // Exit scenario and disconnect variables while Brake is still `joined`:
    // until launcher reports `ended`, Start stays disabled and clicking sends 0 HTTP requests.
    await deliver(
      { type: 'event', run_id: '1', event: makeLauncherState(3) },
      {
        type: 'variables',
        run_id: '1',
        variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
      },
    );
    expect(btn.getAttribute('data-action')).toBe('none');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(modeSelect('Brake')).toBeNull();
    btn.click();
    http.verify();

    // Once the launcher delivers participant `ended` on the same Run, Start and input modes re-enable.
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', exitCode: 0, stopRequested: true }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: {
        event: 'participant',
        seq: 14,
        t_ms: 350,
        name: 'Brake',
        state: 'ended',
        exit_code: 0,
        signal: null,
      },
    });
    expect(btn.getAttribute('data-action')).toBe('start');
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');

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

  it('blocks Start while real participant started/joined precedes live variables even when HTTP is idle, and keeps busy and 504 unknown / 409 refused diagnostics visible', async () => {
    // Another screen started Brake: HTTP tracker on this screen is completely idle,
    // yet real launcher state `started` before live variables must block Start (display + send guard).
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'started', controlLink: null }),
    ]);
    await deliver(makeHello('1', []), { type: 'synced', run_id: '1', last_seq: 1 });
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 15, t_ms: 150, name: 'Brake', state: 'started', pid: 42 },
    });
    expect(toggleButton('Brake')).not.toBeNull();
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('none');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).toBe('true');
    expect(toggleButton('Brake')?.textContent?.trim()).toBe('起動中…');
    expect(modeSelect('Brake')).toBeNull();
    toggleButton('Brake')!.click();
    const comp = fixture.debugElement.query(By.directive(ParticipantStatus))
      .componentInstance as unknown as { onTogglePeer(peer: string): void };
    comp.onTogglePeer('Brake');
    http.verify();

    // Brake exits -> Start re-enables; trigger Start POST while Brake is not in variables.peers yet.
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true, controlLink: null }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: {
        event: 'participant',
        seq: 16,
        t_ms: 160,
        name: 'Brake',
        state: 'ended',
        exit_code: 0,
        signal: null,
      },
    });
    const btn = toggleButton('Brake')!;
    expect(btn.getAttribute('data-action')).toBe('start');
    btn.click();
    fixture.detectChanges();
    const firstReq = http.expectOne('api/runs/1/peers/start');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.textContent?.trim()).toBe('起動中…');

    // Launcher reports `started`, then `joined`, BEFORE variables.peers connects Brake.
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'started', controlLink: null }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 17, t_ms: 170, name: 'Brake', state: 'started', pid: 43 },
    });
    expect(toggleButton('Brake')).not.toBeNull();
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).toBe('true');
    expect(toggleButton('Brake')?.textContent?.trim()).toBe('起動中…');
    toggleButton('Brake')!.click();
    http.verify();

    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'joined', controlLink: null }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 18, t_ms: 180, name: 'Brake', state: 'joined', pid: 43 },
    });
    expect(toggleButton('Brake')).not.toBeNull();
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).toBe('true');

    // Start POST fails with 504 (unknown outcome) while still joined without live variables:
    // diagnostic must stay visible and a new Start must NOT be enabled.
    firstReq.flush(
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
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('none');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).toBe('true');
    expect(modeSelect('Brake')).toBeNull();
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('unknown');
    expect(peerNote('Brake')?.textContent).toContain('成否不明:');
    expect(peerNote('Brake')?.textContent).toContain('peer start timed out');
    toggleButton('Brake')!.click();
    http.verify();

    // Process exits -> Start re-enables; next Start hits 409 while `started` precedes live variables.
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true, controlLink: null }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: {
        event: 'participant',
        seq: 19,
        t_ms: 190,
        name: 'Brake',
        state: 'ended',
        exit_code: 0,
        signal: null,
      },
    });
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('start');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).not.toBe('true');

    toggleButton('Brake')!.click();
    fixture.detectChanges();
    const secondReq = http.expectOne('api/runs/1/peers/start');
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'started', controlLink: null }),
    ]);
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 20, t_ms: 200, name: 'Brake', state: 'started', pid: 44 },
    });
    secondReq.flush(
      { error: { code: 'already-active', message: 'Brake already started' } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('none');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).toBe('true');
    expect(peerNote('Brake')?.getAttribute('data-outcome')).toBe('refused');
    expect(peerNote('Brake')?.textContent).toContain('Brake already started');
    expect(peerNote('Brake')?.textContent).toContain('すでに起動');
    expect(peerNote('Brake')?.textContent).not.toContain('成否不明:');
    toggleButton('Brake')!.click();
    http.verify();

    // Live variables arrive -> transitions cleanly to pinned Stop.
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'joined', controlLink: link('connected', { variables: 2 }) }),
    ]);
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-3', connection_id: 9 },
      ]),
    });
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('Brake')?.getAttribute('aria-disabled')).not.toBe('true');
    toggleButton('Brake')!.click();
    fixture.detectChanges();
    const stopReq = http.expectOne('api/runs/1/peers/stop');
    expect(stopReq.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-3', connection_id: 9 },
    });
    stopReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 9,
      incarnation: 'inc-3',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('offers Start for defined enabled:false standby ECUs with positive check evidence, excludes known ineligible roles, and surfaces 409 refusal for indistinguishable control:null entries', async () => {
    const check = makeCheck([
      makeCheckParticipant('Engine'),
      makeCheckParticipant('Standby', { enabled: false, status: 'disabled' }),
      makeCheckParticipant('DisabledNoEvidence', {
        enabled: false,
        status: 'disabled',
        describe: false,
      }),
      makeCheckParticipant('VariantExcluded'),
      makeCheckParticipant('ManualEcu', { manual: true }),
      makeCheckParticipant('BridgePeer', { role: 'bridge' }),
      makeCheckParticipant('TestPeer', { role: 'test' }),
      makeCheckParticipant('NoDescEcu', { describe: false }),
      makeCheckParticipant('EmptyCmdEcu', { command: [] }),
      makeCheckParticipant('FailedEcu', { status: 'failed' }),
      makeCheckParticipant('SkippedEcu', { status: 'skipped' }),
    ]);

    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 2 }) }),
      participant('Standby', { state: 'disabled', pid: null, controlLink: null }),
      participant('DisabledNoCheck', { state: 'disabled', pid: null, controlLink: null }),
      participant('DisabledNoEvidence', { state: 'disabled', pid: null, controlLink: null }),
      participant('VariantExcluded', { state: 'ended', controlLink: null }),
      participant('ManualEcu', { state: 'manual', pid: null, manual: true, commandLine: '/m' }),
      participant('BridgePeer', { state: 'joined', controlLink: null }),
      participant('TestPeer', { state: 'joined', controlLink: null }),
      participant('NoDescEcu', { state: 'joined', controlLink: null }),
      participant('EmptyCmdEcu', { state: 'ended', controlLink: null }),
      participant('FailedEcu', { state: 'failed', controlLink: null }),
      participant('SkippedEcu', { state: 'not_started', controlLink: null }),
    ]);

    await deliver(
      makeHello(
        '1',
        [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }],
        {
          check,
        },
      ),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('Standby')?.getAttribute('data-action')).toBe('start');
    expect(toggleButton('Standby')?.getAttribute('aria-disabled')).not.toBe('true');
    expect(modeSelect('Standby')).not.toBeNull();
    expect(toggleButton('VariantExcluded')?.getAttribute('data-action')).toBe('start');

    // Ineligible roles and disabled entries without positive check evidence remain hidden.
    for (const hidden of [
      'DisabledNoCheck',
      'DisabledNoEvidence',
      'ManualEcu',
      'BridgePeer',
      'TestPeer',
      'NoDescEcu',
      'EmptyCmdEcu',
      'FailedEcu',
      'SkippedEcu',
    ]) {
      expect(toggleButton(hidden), `expected no toggle for ${hidden}`).toBeNull();
    }

    // Starting the defined standby ECU dispatches Start and transitions to pinned Stop when live.
    toggleButton('Standby')!.click();
    fixture.detectChanges();
    const standbyReq = http.expectOne('api/runs/1/peers/start');
    expect(standbyReq.request.body).toEqual({ instance: 'inst-1', peer: 'Standby' });
    standbyReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Standby',
      connection_id: 4,
      incarnation: 'sb-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Standby', connected: true, incarnation: 'sb-1', connection_id: 4 },
      ]),
    });
    expect(toggleButton('Standby')?.getAttribute('data-action')).toBe('stop');

    // Indistinguishable control:null entry surfaces server 409 refusal with 0 retries, and next valid op works.
    toggleButton('VariantExcluded')!.click();
    fixture.detectChanges();
    http
      .expectOne('api/runs/1/peers/start')
      .flush(
        { error: { code: 'ineligible-peer', message: 'excluded by active variant' } },
        { status: 409, statusText: 'Conflict' },
      );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(peerNote('VariantExcluded')?.getAttribute('data-outcome')).toBe('refused');
    expect(peerNote('VariantExcluded')?.textContent).toContain('excluded by active variant');
    http.verify();

    toggleButton('Engine')!.click();
    fixture.detectChanges();
    const stopEngine = http.expectOne('api/runs/1/peers/stop');
    expect(stopEngine.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Engine', incarnation: 'eng-1', connection_id: 1 },
    });
    stopEngine.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Engine',
      connection_id: 1,
      incarnation: 'eng-1',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps held presses valid across unrelated updates while discarding pre-render round-trips and tracker busy round-trips, then accepting the next fresh operation', async () => {
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true }),
      participant('Engine', { controlLink: link('connected', { variables: 1 }) }),
    ]);
    await deliver(
      makeHello('1', [
        { name: 'Brake', connected: false },
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
      ]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    const brakeBtn = toggleButton('Brake')!;

    // 1. Unrelated peer update (Engine disconnects) while holding pointer on Brake -> Brake click succeeds.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: false },
        { name: 'Engine', connected: false },
      ]),
    });
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    const req1 = http.expectOne('api/runs/1/peers/start');
    expect(req1.request.body).toEqual({ instance: 'inst-1', peer: 'Brake' });
    req1.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 2,
      incarnation: 'inc-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 2. Unrelated peer update (Engine reconnects) while holding Space on Brake -> Brake click succeeds.
    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: false },
        { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 3 },
      ]),
    });
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    const req2 = http.expectOne('api/runs/1/peers/start');
    req2.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-1b',
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 3. Pre-render round-trip on same Run: Start -> connected -> Start (pointer + Space both discarded).
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
    );
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 },
      ]),
    });
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
    });
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    http.verify();

    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-3', connection_id: 6 },
      ]),
    });
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
    });
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // Fresh Start press after round-trip succeeds.
    expect(toggleButton('Brake')).toBe(brakeBtn);
    expect(brakeBtn.isConnected).toBe(true);
    expect(brakeBtn.getAttribute('data-action')).toBe('start');
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 3, bubbles: true }),
    );
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
    );
    const freshStart = http.expectOne('api/runs/1/peers/start');
    freshStart.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 8,
      incarnation: 'inc-4',
    });
    await vi.advanceTimersByTimeAsync(0);

    // 4. Pre-render round-trip on same Run: Stop (inc-4/8) -> scenario-running -> same Stop (pointer + Space).
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-4', connection_id: 8 },
      ]),
    });
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 4, bubbles: true }),
    );
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: makeLauncherState(
        2,
        { scenario: true },
        { write: refusalAllowed('scenario-running', 'scenario is running') },
      ),
    });
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: makeLauncherState(3),
    });
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 4, bubbles: true }),
    );
    http.verify();

    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: makeLauncherState(
        4,
        { scenario: true },
        { write: refusalAllowed('scenario-running', 'scenario is running') },
      ),
    });
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: makeLauncherState(5),
    });
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // Fresh Space press after scenario round-trip sends pinned Stop to inc-4/8.
    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    const freshStop = http.expectOne('api/runs/1/peers/stop');
    expect(freshStop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-4', connection_id: 8 },
    });
    freshStop.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 8,
      incarnation: 'inc-4',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    // 5. Tracker own busy round-trip (idle -> starting -> idle) while pointer is held -> old release discarded.
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
    });
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 5, bubbles: true }),
    );
    const comp = fixture.debugElement.query(By.directive(ParticipantStatus))
      .componentInstance as unknown as { onTogglePeer(peer: string): void };
    comp.onTogglePeer('Brake');
    const busyReq = http.expectOne('api/runs/1/peers/start');
    busyReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 9,
      incarnation: 'inc-5',
    });
    await vi.advanceTimersByTimeAsync(0);
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 5, bubbles: true }),
    );
    http.verify();

    // Fresh press after tracker busy round-trip succeeds.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 6, bubbles: true }),
    );
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 6, bubbles: true }),
    );
    const afterBusyReq = http.expectOne('api/runs/1/peers/start');
    afterBusyReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 10,
      incarnation: 'inc-6',
    });
    await vi.advanceTimersByTimeAsync(0);

    // 6. WS session.participants round-trip (ended -> real `started` -> ended) on the same connected DOM node
    // discards held pointer and Space presses while HTTP is idle, then accepts the next fresh Start.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 7, bubbles: true }),
    );
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 30, t_ms: 300, name: 'Brake', state: 'started', pid: 9 },
    });
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: {
        event: 'participant',
        seq: 31,
        t_ms: 310,
        name: 'Brake',
        state: 'ended',
        exit_code: 0,
      },
    });
    expect(toggleButton('Brake')).toBe(brakeBtn);
    expect(brakeBtn.isConnected).toBe(true);
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 7, bubbles: true }),
    );
    http.verify();

    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: { event: 'participant', seq: 32, t_ms: 320, name: 'Brake', state: 'started', pid: 10 },
    });
    await deliverWithoutRender({
      type: 'event',
      run_id: '1',
      event: {
        event: 'participant',
        seq: 33,
        t_ms: 330,
        name: 'Brake',
        state: 'ended',
        exit_code: 0,
      },
    });
    expect(toggleButton('Brake')).toBe(brakeBtn);
    expect(brakeBtn.isConnected).toBe(true);
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // Fresh press after session.participants round-trip succeeds.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 8, bubbles: true }),
    );
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 8, bubbles: true }),
    );
    const afterPartRoundTrip = http.expectOne('api/runs/1/peers/start');
    afterPartRoundTrip.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 11,
      incarnation: 'inc-7',
    });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('preserves mode and explicit inputs across same-Run reconnect but clears them on Run switch', async () => {
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true }),
    ]);
    await deliver(makeHello('1', [{ name: 'Brake', connected: false }]), {
      type: 'synced',
      run_id: '1',
      last_seq: 1,
    });

    const select = modeSelect('Brake')!;
    select.value = 'explicit';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    const input = explicitInput('Brake')!;
    input.value = 'voltage=22';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Same-Run disconnect + reconnect preserves mode and explicit input text.
    fake.last().close();
    await vi.advanceTimersByTimeAsync(2000);
    fake.last().open();
    await deliver(makeHello('1', [{ name: 'Brake', connected: false }]), {
      type: 'synced',
      run_id: '1',
      last_seq: 2,
    });
    expect(modeSelect('Brake')?.value).toBe('explicit');
    expect(explicitInput('Brake')?.value).toBe('voltage=22');

    // True Run switch clears mode and explicit input text back to default reset.
    await deliver(makeHello('2', [{ name: 'Brake', connected: false }]), {
      type: 'synced',
      run_id: '2',
      last_seq: 1,
    });
    expect(modeSelect('Brake')?.value).toBe('reset');
    expect(explicitInput('Brake')).toBeNull();
  });

  it('does not treat disconnected variable peers as controllable for uncontrollable control links, invalidates held presses before render, preserves diagnostics, and keeps valid next ops working', async () => {
    const check = makeCheck([
      makeCheckParticipant('Brake'),
      makeCheckParticipant('Standby', { enabled: false, status: 'disabled' }),
    ]);

    fixture.componentInstance.participants.set([
      participant('NoAgent', { state: 'ended', controlLink: link('not_offered') }),
      participant('Logger', { state: 'ended', controlLink: link('none') }),
      participant('Mismatch', {
        state: 'ended',
        controlLink: link('version_mismatch', { version: 1 }),
      }),
      participant('Brake', { state: 'ended', stopRequested: true, controlLink: null }),
      participant('Standby', { state: 'disabled', pid: null, controlLink: null }),
    ]);

    await deliver(
      makeHello(
        '1',
        [
          { name: 'NoAgent', connected: false },
          { name: 'Logger', connected: false },
          { name: 'Mismatch', connected: false },
          { name: 'Brake', connected: false },
          { name: 'Standby', connected: false },
        ],
        { check },
      ),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    // Disconnected variable rows never override uncontrollable control links.
    for (const blocked of ['NoAgent', 'Logger', 'Mismatch']) {
      expect(toggleButton(blocked), `expected no toggle for ${blocked}`).toBeNull();
    }
    const comp = fixture.debugElement.query(By.directive(ParticipantStatus))
      .componentInstance as unknown as { onTogglePeer(peer: string): void };
    comp.onTogglePeer('NoAgent');
    comp.onTogglePeer('Logger');
    comp.onTogglePeer('Mismatch');
    http.verify();

    const varsFor = (
      noAgent:
        { connected: false } | { connected: true; incarnation: string; connection_id: number },
    ) => ({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'NoAgent', ...noAgent },
        { name: 'Brake', connected: false },
        { name: 'Standby', connected: false },
      ]),
    });

    // A genuinely connected peer is still controllable.
    await deliver(varsFor({ connected: true, incarnation: 'na-1', connection_id: 3 }));
    const sameBtn = toggleButton('NoAgent')!;
    expect(sameBtn.isConnected).toBe(true);
    expect(sameBtn.getAttribute('data-action')).toBe('stop');
    expect(sameBtn.getAttribute('aria-disabled')).not.toBe('true');

    // Same-batch disconnect -> reconnect to the exact same na-1/3 keeps the same connected DOM node,
    // yet invalidates both held pointer and held Space presses (0 HTTP each) before accepting a fresh Stop.
    sameBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    await deliverWithoutRender(
      varsFor({ connected: false }),
      varsFor({ connected: true, incarnation: 'na-1', connection_id: 3 }),
    );
    expect(toggleButton('NoAgent')).toBe(sameBtn);
    expect(sameBtn.isConnected).toBe(true);
    sameBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    http.verify();

    sameBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender(
      varsFor({ connected: false }),
      varsFor({ connected: true, incarnation: 'na-1', connection_id: 3 }),
    );
    expect(toggleButton('NoAgent')).toBe(sameBtn);
    expect(sameBtn.isConnected).toBe(true);
    sameBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    sameBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // Fresh press on the same connected DOM node sends 1 pinned Stop to na-1/3.
    sameBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
    );
    sameBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    fixture.detectChanges();
    const sameNodeStop = http.expectOne('api/runs/1/peers/stop');
    expect(sameNodeStop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'NoAgent', incarnation: 'na-1', connection_id: 3 },
    });
    sameNodeStop.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'NoAgent',
      connection_id: 3,
      incarnation: 'na-1',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    http.verify();

    // With-render disconnect tears down the old button; reconnect mounts a new button.
    // Releasing the old press sends 0 HTTP; a fresh press on the new button sends 1 pinned Stop.
    const oldBtn = sameBtn;
    oldBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 3, bubbles: true }),
    );
    await deliver(varsFor({ connected: false }));
    expect(oldBtn.isConnected).toBe(false);
    expect(toggleButton('NoAgent')).toBeNull();
    oldBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
    );
    http.verify();

    await deliver(varsFor({ connected: true, incarnation: 'na-2', connection_id: 4 }));
    const newBtn = toggleButton('NoAgent')!;
    expect(newBtn).not.toBe(oldBtn);
    expect(newBtn.isConnected).toBe(true);
    oldBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
    );
    http.verify();

    // Stop 504 diagnostic on the new button stays visible after disconnecting to an uncontrollable state,
    // while Start stays blocked.
    newBtn.click();
    fixture.detectChanges();
    const failStop = http.expectOne('api/runs/1/peers/stop');
    expect(failStop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'NoAgent', incarnation: 'na-2', connection_id: 4 },
    });
    failStop.flush(
      {
        error: {
          code: 'peer-stop-timeout',
          message: 'peer stop timed out',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await vi.advanceTimersByTimeAsync(0);
    await deliver(varsFor({ connected: false }));
    expect(peerNote('NoAgent')?.getAttribute('data-outcome')).toBe('unknown');
    expect(peerNote('NoAgent')?.textContent).toContain('成否不明:');
    expect(toggleButton('NoAgent')).toBeNull();
    expect(modeSelect('NoAgent')).toBeNull();
    http.verify();

    // Legitimate next ops: genuinely reconnected Stop, ended controllable ECU Start, and standby ECU Start.
    await deliver(varsFor({ connected: true, incarnation: 'na-3', connection_id: 5 }));
    expect(peerNote('NoAgent')).toBeNull();
    expect(toggleButton('NoAgent')?.getAttribute('data-action')).toBe('stop');
    toggleButton('NoAgent')!.click();
    fixture.detectChanges();
    const okStop = http.expectOne('api/runs/1/peers/stop');
    expect(okStop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'NoAgent', incarnation: 'na-3', connection_id: 5 },
    });
    okStop.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'NoAgent',
      connection_id: 5,
      incarnation: 'na-3',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('start');
    toggleButton('Brake')!.click();
    fixture.detectChanges();
    const brakeStart = http.expectOne('api/runs/1/peers/start');
    expect(brakeStart.request.body).toEqual({ instance: 'inst-1', peer: 'Brake' });
    brakeStart.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'br-1',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(toggleButton('Standby')?.getAttribute('data-action')).toBe('start');
    toggleButton('Standby')!.click();
    fixture.detectChanges();
    const standbyStart = http.expectOne('api/runs/1/peers/start');
    expect(standbyStart.request.body).toEqual({ instance: 'inst-1', peer: 'Standby' });
    standbyStart.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Standby',
      connection_id: 6,
      incarnation: 'sb-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    http.verify();
  });

  it('rejects stale pre-render button clicks across Stop->Start, Start->Stop, Stop target swap, and Run switch for pointer, keyboard, and standalone clicks, then accepts the next post-render op', async () => {
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true, controlLink: null }),
    ]);
    await deliver(
      makeHello('1', [{ name: 'Brake', connected: true, incarnation: 'inc-e2', connection_id: 7 }]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    const clickAllWays = async (button: HTMLButtonElement, pointerId: number) => {
      button.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId, bubbles: true }),
      );
      button.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId, bubbles: true }),
      );
      button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      button.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      button.click();
      await vi.advanceTimersByTimeAsync(0);
    };

    // 1. Rendered Stop (inc-e2:7) -> WS disconnects Brake BEFORE render -> all activations send 0 HTTP.
    const stopBtn = toggleButton('Brake')!;
    expect(stopBtn.getAttribute('data-action')).toBe('stop');
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([{ name: 'Brake', connected: false }]),
    });
    await clickAllWays(stopBtn, 21);
    http.verify();

    // After render, Start succeeds once.
    fixture.detectChanges();
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('start');
    toggleButton('Brake')!.click();
    const startAfterRender = http.expectOne('api/runs/1/peers/start');
    expect(startAfterRender.request.body).toEqual({ instance: 'inst-1', peer: 'Brake' });
    startAfterRender.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 7,
      incarnation: 'inc-e2',
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 2. Rendered Start -> WS connects Brake (inc-e2:7) BEFORE render -> all activations send 0 HTTP.
    const startBtn = toggleButton('Brake')!;
    expect(startBtn.getAttribute('data-action')).toBe('start');
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-e2', connection_id: 7 },
      ]),
    });
    await clickAllWays(startBtn, 22);
    http.verify();

    // After render, Stop (inc-e2:7) succeeds once.
    fixture.detectChanges();
    expect(toggleButton('Brake')?.getAttribute('data-action')).toBe('stop');
    toggleButton('Brake')!.click();
    const stopE2 = http.expectOne('api/runs/1/peers/stop');
    expect(stopE2.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-e2', connection_id: 7 },
    });
    stopE2.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 7,
      incarnation: 'inc-e2',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 3. Rendered Stop (inc-e2:7) -> WS swaps Brake to inc-e3:8 BEFORE render -> all activations send 0 HTTP.
    const staleStopBtn = toggleButton('Brake')!;
    await deliverWithoutRender({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Brake', connected: true, incarnation: 'inc-e3', connection_id: 8 },
      ]),
    });
    await clickAllWays(staleStopBtn, 23);
    http.verify();

    // After render, Stop targets inc-e3:8.
    fixture.detectChanges();
    toggleButton('Brake')!.click();
    const stopE3 = http.expectOne('api/runs/1/peers/stop');
    expect(stopE3.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-e3', connection_id: 8 },
    });
    stopE3.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 8,
      incarnation: 'inc-e3',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 4. Rendered Stop on Run 1 -> WS switches to Run 2 (even same inc-e3:8) BEFORE render -> 0 HTTP.
    const run1StopBtn = toggleButton('Brake')!;
    await deliverWithoutRender(
      makeHello('2', [{ name: 'Brake', connected: true, incarnation: 'inc-e3', connection_id: 8 }]),
      { type: 'synced', run_id: '2', last_seq: 1 },
    );
    expect(toggleButton('Brake')).toBe(run1StopBtn);
    expect(run1StopBtn.isConnected).toBe(true);
    expect(run1StopBtn.getAttribute('data-action')).toBe('stop');
    await clickAllWays(run1StopBtn, 24);
    http.verify();

    // After render on Run 2, Stop hits api/runs/2/peers/stop.
    fixture.detectChanges();
    toggleButton('Brake')!.click();
    const run2Stop = http.expectOne('api/runs/2/peers/stop');
    expect(run2Stop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Brake', incarnation: 'inc-e3', connection_id: 8 },
    });
    run2Stop.flush({
      instance: 'inst-1',
      run_id: '2',
      peer: 'Brake',
      connection_id: 8,
      incarnation: 'inc-e3',
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    http.verify();
  });

  it('invalidates held pointer and Space Start presses on same-batch SessionFeed participant started->ended and joined->ended without over-invalidating unrelated peers or events', async () => {
    fixture.componentInstance.participants.set([
      participant('Brake', { state: 'ended', stopRequested: true, controlLink: null }),
      participant('Engine', { state: 'ended', stopRequested: true, controlLink: null }),
    ]);
    await deliver(
      makeHello('1', [
        { name: 'Brake', connected: false },
        { name: 'Engine', connected: false },
      ]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    const brakeBtn = toggleButton('Brake')!;
    let evSeq = 40;
    const partEv = (runId: string, name: string, state: string) => ({
      type: 'event',
      run_id: runId,
      event: {
        event: 'participant',
        seq: ++evSeq,
        t_ms: evSeq * 10,
        name,
        state,
        pid: state === 'ended' ? null : evSeq,
        ...(state === 'ended' ? { exit_code: 0, signal: null } : {}),
      },
    });

    // 1. Same-batch started -> ended on Brake invalidates held pointer and Space on the same connected DOM node.
    for (const firstState of ['started', 'joined'] as const) {
      brakeBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 30, bubbles: true }),
      );
      await deliverWithoutRender(partEv('1', 'Brake', firstState), partEv('1', 'Brake', 'ended'));
      expect(toggleButton('Brake')).toBe(brakeBtn);
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 30, bubbles: true }),
      );
      http.verify();

      brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await deliverWithoutRender(partEv('1', 'Brake', firstState), partEv('1', 'Brake', 'ended'));
      expect(toggleButton('Brake')).toBe(brakeBtn);
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      http.verify();
    }

    // 2. Unrelated peer (Engine), other Run (run 999), and unrelated log event in the same batch
    // must NOT invalidate held pointer or Space on Brake.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 31, bubbles: true }),
    );
    await deliverWithoutRender(
      partEv('1', 'Engine', 'started'),
      partEv('1', 'Engine', 'ended'),
      partEv('999', 'Brake', 'started'),
      partEv('999', 'Brake', 'ended'),
      {
        type: 'event',
        run_id: '1',
        event: { event: 'log', seq: ++evSeq, t_ms: evSeq * 10, source: 'launcher', line: 'ok' },
      },
    );
    expect(toggleButton('Brake')).toBe(brakeBtn);
    expect(brakeBtn.isConnected).toBe(true);
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 31, bubbles: true }),
    );
    const okPointer = http.expectOne('api/runs/1/peers/start');
    expect(okPointer.request.body).toEqual({ instance: 'inst-1', peer: 'Brake' });
    okPointer.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 12,
      incarnation: 'inc-s1',
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();

    // 3. Held Space on Brake also survives Engine joined -> ended in the same batch and dispatches once.
    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await deliverWithoutRender(partEv('1', 'Engine', 'joined'), partEv('1', 'Engine', 'ended'));
    expect(toggleButton('Brake')).toBe(brakeBtn);
    expect(brakeBtn.isConnected).toBe(true);
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    const okSpace = http.expectOne('api/runs/1/peers/start');
    expect(okSpace.request.body).toEqual({ instance: 'inst-1', peer: 'Brake' });
    okSpace.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 13,
      incarnation: 'inc-s2',
    });
    await vi.advanceTimersByTimeAsync(0);
    http.verify();
  });

  for (const scenario of ['start-to-stop', 'run-swap'] as const) {
    for (const input of ['pointer', 'Space'] as const) {
      it(`discards a ${input} press before the ${scenario} render and accepts the next Stop`, async () => {
        const generation = { incarnation: 'inc-e3', connection_id: 8 };
        const connected = { name: 'Brake', connected: true, ...generation };
        const oldOp = scenario === 'run-swap' ? 'stop' : 'start';
        const newRun = scenario === 'run-swap' ? '2' : '1';
        fixture.componentInstance.participants.set([
          participant('Brake', { state: 'ended', stopRequested: true }),
        ]);
        await deliver(
          makeHello('1', [oldOp === 'stop' ? connected : { name: 'Brake', connected: false }]),
          { type: 'synced', run_id: '1', last_seq: 1 },
        );
        const button = toggleButton('Brake')!;
        const expectDisplay = (runId: string, op: 'start' | 'stop') => {
          expect(toggleButton('Brake')).toBe(button);
          expect(button.isConnected).toBe(true);
          expect(button.disabled).toBe(false);
          expect(button.getAttribute('aria-disabled')).toBeNull();
          expect(button.getAttribute('data-action')).toBe(op);
          expect(button.textContent?.trim()).toBe(op === 'stop' ? '停止' : '開始');
          // The Run can change without changing the label. Inspect the rendered row binding.
          const row = fixture.debugElement.query(By.css('[data-testid="peer-controls-Brake"]'));
          expect(row.context).toMatchObject({
            runTarget: { instance: 'inst-1', run_id: runId },
            op,
            peerTarget: op === 'stop' ? generation : null,
            phase: 'idle',
          });
        };
        const expectLiveStop = () => {
          expect(TestBed.inject(GUI_FRONT).status.get().target).toEqual({
            instance: 'inst-1',
            run_id: newRun,
          });
          expect(TestBed.inject(GUI_CLIENT).variables.state.get().peers).toContainEqual(
            expect.objectContaining(connected),
          );
        };
        const press = (pointerId: number) => {
          button.dispatchEvent(
            input === 'pointer'
              ? new PointerEvent('pointerdown', { button: 0, pointerId, bubbles: true })
              : new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
          );
        };
        const release = (pointerId: number) => {
          if (input === 'Space') {
            button.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
            button.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
          } else {
            button.dispatchEvent(
              new PointerEvent('click', { button: 0, detail: 1, pointerId, bubbles: true }),
            );
          }
        };

        expectDisplay('1', oldOp);
        if (scenario === 'run-swap') {
          await deliverWithoutRender(makeHello('2', [connected]), {
            type: 'synced',
            run_id: '2',
            last_seq: 1,
          });
        } else {
          await deliverWithoutRender({
            type: 'variables',
            run_id: '1',
            variables: makeVarsPayload([connected]),
          });
        }
        expectDisplay('1', oldOp);
        expectLiveStop();
        press(51);
        expectDisplay('1', oldOp);
        expectLiveStop();
        fixture.detectChanges();
        expectDisplay(newRun, 'stop');
        expectLiveStop();
        release(51);
        await vi.advanceTimersByTimeAsync(0);
        http.expectNone(() => true);

        expectDisplay(newRun, 'stop');
        press(52);
        release(52);
        await vi.advanceTimersByTimeAsync(0);
        const stop = http.expectOne({ method: 'POST', url: `api/runs/${newRun}/peers/stop` });
        const target = { peer: 'Brake', ...generation };
        expect(stop.request.body).toEqual({ instance: 'inst-1', target });
        stop.flush({ instance: 'inst-1', run_id: newRun, ...target, forced: false });
        await vi.advanceTimersByTimeAsync(0);
        http.verify();
      });
    }
  }

  it('shows the explicit input format and only writable names of this ECU', async () => {
    fixture.componentInstance.participants.set([participant('Engine', { state: 'ended' })]);
    const hello = makeHello('1', [{ name: 'Engine', connected: false }]);
    const peers = hello.session.variables.peers;
    Object.assign(peers[0], {
      variables: [
        {
          name: 'engine.demand',
          type: 'real',
          role: 'input',
          writable: true,
          availability: 'active',
        },
        {
          name: 'engine.rpm',
          type: 'real',
          role: 'output',
          writable: false,
          availability: 'active',
        },
      ],
    });
    await deliver(hello, { type: 'synced', run_id: '1', last_seq: 1 });
    const mode = modeSelect('Engine')!;
    mode.value = 'explicit';
    mode.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    const input = explicitInput('Engine')!;
    expect(input.placeholder).toContain('engine.throttle=85');
    const hint = document.getElementById(input.getAttribute('aria-describedby')!)?.textContent;
    expect(hint).toContain('カンマ');
    expect(hint).toContain('engine.demand');
    expect(hint).not.toContain('engine.rpm');
  });

  for (const late of [false, true]) {
    it(`retires a ${late ? 'late' : 'visible'} busy refusal after a competing Stop`, async () => {
      const check = makeCheck([makeCheckParticipant('Engine')]);
      const peers = ['Engine', 'DiagA'].map((name, i) => ({
        name,
        connected: true,
        incarnation: 'boot-' + i,
        connection_id: i + 1,
      }));
      fixture.componentInstance.participants.set(peers.map((p) => participant(p.name)));
      await deliver(makeHello('1', peers, { check }), { type: 'synced', run_id: '1', last_seq: 1 });
      const requests = peers.map(({ name }) => {
        toggleButton(name)!.click();
        return http.expectOne('api/runs/1/peers/stop');
      });
      const refuse = async () => {
        for (const req of requests) {
          req.flush(
            {
              error: {
                code: 'peer-op-busy',
                message: 'FAILED_PRECONDITION: busy',
                detail: { mutated: false },
              },
            },
            { status: 409, statusText: 'Conflict' },
          );
        }
        await vi.advanceTimersByTimeAsync(0);
        fixture.detectChanges();
      };
      if (!late) {
        await refuse();
        expect(peerNote('Engine')?.textContent).toContain('FAILED_PRECONDITION: busy');
        expect(peerNote('DiagA')?.textContent).toContain('FAILED_PRECONDITION: busy');
        fixture.componentInstance.participants.set([
          participant('Engine', { state: 'ended', exitCode: 0 }),
          participant('DiagA'),
        ]);
        fixture.detectChanges();
        expect(peerNote('Engine')).toBeNull();
        expect(peerNote('DiagA')?.textContent).toContain('FAILED_PRECONDITION: busy');
      }
      fixture.componentInstance.participants.set(
        peers.map((p) => participant(p.name, { state: 'ended', exitCode: 0 })),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makeVarsPayload(peers.map(({ name }) => ({ name, connected: false }))),
      });
      if (late) await refuse();
      expect(toggleButton('DiagA')).toBeNull();
      expect(modeSelect('DiagA')).toBeNull();
      expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('start');
      expect(peerNote('Engine')).toBeNull();
      expect(peerNote('DiagA')).toBeNull();
    });
  }

  it('offers Stop while a dynamically attached diagnostic is connected and hides registered Start once stopped', async () => {
    const check = makeCheck([makeCheckParticipant('Vehicle')]);
    fixture.componentInstance.participants.set([
      participant('Vehicle', { controlLink: link('connected', { variables: 2 }) }),
      participant('DiagA', { controlLink: link('connected', { variables: 1 }) }),
    ]);

    await deliver(
      makeHello(
        '1',
        [
          { name: 'Vehicle', connected: true, incarnation: 'veh-1', connection_id: 1 },
          { name: 'DiagA', connected: true, incarnation: 'diag-1', connection_id: 2 },
        ],
        { check },
      ),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(toggleButton('Vehicle')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('DiagA')?.getAttribute('data-action')).toBe('stop');

    // Stopping DiagA succeeds and once disconnected, ParticipantStatus hides registered Start
    // because unregistered diagnostics must rejoin through DiagnosticPeer with explicit bus mapping.
    toggleButton('DiagA')!.click();
    const stopReq = http.expectOne('api/runs/1/peers/stop');
    expect(stopReq.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'DiagA', incarnation: 'diag-1', connection_id: 2 },
    });
    stopReq.flush({
      instance: 'inst-1',
      run_id: '1',
      peer: 'DiagA',
      incarnation: 'diag-1',
      connection_id: 2,
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    fixture.componentInstance.participants.set([
      participant('Vehicle', { controlLink: link('connected', { variables: 2 }) }),
      participant('DiagA', {
        state: 'ended',
        exitCode: 0,
        stopRequested: true,
        controlLink: link('disconnected'),
      }),
    ]);
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVarsPayload([
        { name: 'Vehicle', connected: true, incarnation: 'veh-1', connection_id: 1 },
        { name: 'DiagA', connected: false },
      ]),
    });

    expect(toggleButton('Vehicle')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('DiagA')).toBeNull();
    expect(modeSelect('DiagA')).toBeNull();

    // Direct programmatic call must not send a registered peers/start for an unlisted diagnostic.
    const comp = fixture.debugElement.query(By.directive(ParticipantStatus))
      .componentInstance as unknown as { onTogglePeer(peer: string): void };
    comp.onTogglePeer('DiagA');
    http.verify();
  });

  it('hides stale connected controlLink, keeps Stop label without start inputs on WebSocket disconnect, tracks offline/connecting transitions, and restores on reconnect', async () => {
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 4 }) }),
    ]);
    await deliver(
      makeHello('1', [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="control-Engine"]')?.textContent).toContain(
      'つながった',
    );
    expect(toggleButton('Engine')?.textContent?.trim()).toBe('停止');
    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(modeSelect('Engine')).toBeNull();

    // WebSocket drops: hide stale connected controlLink, keep Stop label without showing restart
    // input controls, disable button, and surface offline blocked text.
    fake.last().close();
    fixture.detectChanges();
    expect(root.querySelector('[data-testid="control-Engine"]')).toBeNull();
    expect(toggleButton('Engine')?.textContent?.trim()).toBe('停止');
    expect(toggleButton('Engine')?.getAttribute('aria-label')).toContain('停止');
    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('none');
    expect(toggleButton('Engine')?.getAttribute('aria-disabled')).toBe('true');
    expect(modeSelect('Engine')).toBeNull();
    expect(peerNote('Engine')?.textContent).toContain('接続が切れている');
    toggleButton('Engine')!.click();
    http.verify();

    // Reconnect opens socket before hello/synced: link transitions offline -> connecting and note updates.
    await vi.advanceTimersByTimeAsync(2000);
    fake.last().open();
    fixture.detectChanges();
    expect(root.querySelector('[data-testid="control-Engine"]')).toBeNull();
    expect(modeSelect('Engine')).toBeNull();
    expect(peerNote('Engine')?.textContent).toContain('サーバーへ接続している');

    // Reconnect completes on the same run: connected link and Stop action restore cleanly.
    await deliver(
      makeHello('1', [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }]),
      { type: 'synced', run_id: '1', last_seq: 2 },
    );
    expect(root.querySelector('[data-testid="control-Engine"]')?.textContent).toContain(
      'つながった',
    );
    expect(toggleButton('Engine')?.textContent?.trim()).toBe('停止');
    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('Engine')?.getAttribute('aria-disabled')).not.toBe('true');
    expect(modeSelect('Engine')).toBeNull();
  });

  it('keeps host-supplied disabled participant non-operable when session.check marks it enabled rather than standby', async () => {
    const check = makeCheck([
      makeCheckParticipant('Engine'),
      makeCheckParticipant('MismatchDisabled', { enabled: true, status: 'ok' }),
    ]);
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 2 }) }),
      participant('MismatchDisabled', { state: 'disabled', pid: null, controlLink: null }),
    ]);
    await deliver(
      makeHello(
        '1',
        [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }],
        { check },
      ),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('MismatchDisabled')).toBeNull();
    expect(modeSelect('MismatchDisabled')).toBeNull();
    const comp = fixture.debugElement.query(By.directive(ParticipantStatus))
      .componentInstance as unknown as { onTogglePeer(peer: string): void };
    comp.onTogglePeer('MismatchDisabled');
    http.verify();
  });

  it('disables peer controls immediately when front.run.stop() HTTP 200 confirms stopping before any WS event arrives', async () => {
    const front = TestBed.inject(GUI_FRONT);
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 4 }) }),
    ]);
    await deliver(
      makeHello('1', [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }]),
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('stop');
    expect(toggleButton('Engine')?.getAttribute('aria-disabled')).not.toBe('true');

    const stopPromise = front.run.stop();
    http.expectOne('api/stop-session').flush({ ok: true, instance: 'inst-1', run_id: '1' });
    await stopPromise;
    fixture.detectChanges();

    expect(front.status.get().run).toBe('stopping');
    expect(toggleButton('Engine')?.getAttribute('data-action')).toBe('none');
    expect(toggleButton('Engine')?.getAttribute('aria-disabled')).toBe('true');
    expect(peerNote('Engine')?.getAttribute('data-outcome')).toBe('blocked');
    expect(peerNote('Engine')?.textContent).toContain('実行中のシミュレーションがありません');
    toggleButton('Engine')!.click();
    http.verify();
  });

  it('rejects mid-press and pre-CD clicks across consecutive runs with identical peer identity and accepts the post-CD click on the new run', async () => {
    const identicalPeer = {
      name: 'Engine',
      connected: true,
      incarnation: 'same-inc',
      connection_id: 1,
    };
    fixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 4 }) }),
    ]);
    await deliver(makeHello('1', [identicalPeer]), { type: 'synced', run_id: '1', last_seq: 1 });

    const btn = toggleButton('Engine')!;
    const compCdr = fixture.debugElement
      .query(By.directive(ParticipantStatus))
      .injector.get(ChangeDetectorRef);
    const renderedRow = () =>
      fixture.debugElement.query(By.css('[data-testid="peer-controls-Engine"]')).context as {
        runTarget: { instance: string; run_id: string } | null;
      };
    expect(btn.textContent?.trim()).toBe('停止');
    expect(btn.getAttribute('data-action')).toBe('stop');
    expect(renderedRow().runTarget).toEqual({ instance: 'inst-1', run_id: '1' });

    // Hold ParticipantStatus unrendered across both mid-press switch and pre-CD clicks.
    const hostCdr = fixture.componentInstance.changeDetector;
    hostCdr.detach();
    compCdr.detach();
    try {
      // 1. Mid-press switch Run 1 -> Run 2 with identical peer name, label, and generation -> 0 HTTP.
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 61, bubbles: true }),
      );
      await deliverBatch(makeHello('2', [identicalPeer]), {
        type: 'synced',
        run_id: '2',
        last_seq: 1,
      });
      expect(toggleButton('Engine')).toBe(btn);
      expect(btn.textContent?.trim()).toBe('停止');
      expect(renderedRow().runTarget).toEqual({ instance: 'inst-1', run_id: '1' });
      btn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 61, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      http.verify();

      // 2. Pre-CD clicks (pointer, Space, Enter, standalone .click()) still rendered for Run 1 -> 0 HTTP.
      expect(renderedRow().runTarget).toEqual({ instance: 'inst-1', run_id: '1' });
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 62, bubbles: true }),
      );
      btn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 62, bubbles: true }),
      );
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      btn.click();
      await vi.advanceTimersByTimeAsync(0);
      http.verify();
    } finally {
      compCdr.reattach();
      hostCdr.reattach();
    }

    // 3. After change detection updates rendered row for Run 2 (even with identical PeerControlSnapshot),
    // a fresh click dispatches exactly 1 pinned Stop for Run 2.
    fixture.detectChanges();
    await fixture.whenStable();
    expect(toggleButton('Engine')).toBe(btn);
    expect(btn.textContent?.trim()).toBe('停止');
    expect(renderedRow().runTarget).toEqual({ instance: 'inst-1', run_id: '2' });
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 63, bubbles: true }));
    btn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 63, bubbles: true }),
    );
    const run2Stop = http.expectOne('api/runs/2/peers/stop');
    expect(run2Stop.request.body).toEqual({
      instance: 'inst-1',
      target: { peer: 'Engine', incarnation: 'same-inc', connection_id: 1 },
    });
    run2Stop.flush({
      instance: 'inst-1',
      run_id: '2',
      peer: 'Engine',
      incarnation: 'same-inc',
      connection_id: 1,
      forced: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    http.verify();
  });

  it('rejects pre-CD clicks after WS session ended when peerControls is enabled dynamically from false to true', async () => {
    fixture.destroy();
    const dynFixture = TestBed.createComponent(DeferredPeerControlHost);
    dynFixture.componentInstance.participants.set([
      participant('Engine', { controlLink: link('connected', { variables: 4 }) }),
    ]);
    dynFixture.detectChanges();
    await dynFixture.whenStable();

    const hello = makeHello('1', [
      { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
    ]);
    await deliverBatch(hello, { type: 'synced', run_id: '1', last_seq: 1 });
    dynFixture.detectChanges();
    await dynFixture.whenStable();

    const queryToggle = () =>
      (dynFixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="peer-toggle-Engine"]',
      ) as HTMLButtonElement | null;
    expect(queryToggle()).toBeNull();

    // Enable peerControls dynamically from false -> true.
    dynFixture.componentInstance.peerControls.set(true);
    dynFixture.detectChanges();
    await dynFixture.whenStable();
    dynFixture.detectChanges();

    const btn = queryToggle()!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('data-action')).toBe('stop');
    expect(btn.getAttribute('aria-disabled')).not.toBe('true');

    // Deliver WS `session` ended WITHOUT running Angular change detection.
    const endedSession = {
      ...hello.session,
      state: 'ended',
      phase: 'ended',
      launcher: { ...hello.session.launcher, running: false, process_alive: false, exit_code: 0 },
      result: { end: 'stopped', scenario: null, ok: true, message: null },
      variables: makeVarsPayload([{ name: 'Engine', connected: false }], 'ready'),
    };
    const hostCdr = dynFixture.componentInstance.changeDetector;
    const compCdr = dynFixture.debugElement
      .query(By.directive(ParticipantStatus))
      .injector.get(ChangeDetectorRef);
    hostCdr.detach();
    compCdr.detach();
    try {
      await deliverBatch({ type: 'session', session: endedSession });

      // Button is still rendered as Stop before CD, yet all click types must send 0 HTTP.
      expect(btn.isConnected).toBe(true);
      expect(btn.getAttribute('data-action')).toBe('stop');
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 71, bubbles: true }),
      );
      btn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 71, bubbles: true }),
      );
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      btn.click();
      await vi.advanceTimersByTimeAsync(0);
      http.verify();
    } finally {
      compCdr.reattach();
      hostCdr.reattach();
    }

    dynFixture.detectChanges();
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    dynFixture.destroy();
  });
});
