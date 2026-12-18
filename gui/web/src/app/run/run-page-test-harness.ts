import { Component, Provider, viewChild } from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { BATCH_MS, type SocketFactory } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { ControlBar } from '../control-bar';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { CHECK_DELAY_MS, RunPage } from './run-page';
import { ACTION_GUARD } from './run-status';

@Component({
  imports: [ControlBar, RunPage],
  template: `<app-control-bar /><app-run-page />`,
})
export class RunPageTestHost {
  readonly runPage = viewChild.required(RunPage);
}

export interface FakeSocketLike {
  open(): void;
  send(message: unknown): void;
}

export interface FakeWebSocketsLike {
  readonly factory: SocketFactory;
  last(): FakeSocketLike;
}

export interface FakeTimersLike {
  useFakeTimers(): unknown;
  useRealTimers(): unknown;
  advanceTimersByTimeAsync(ms: number): Promise<unknown>;
}

/** Shared TestBed + protocol-fixture harness for `RunPage` component specs. */
export class RunPageHarness<F extends FakeWebSocketsLike> {
  private examples = new Map<string, unknown>();
  fake!: F;
  http!: HttpTestingController;

  constructor(
    private readonly createFake: () => F,
    private readonly timers: FakeTimersLike,
  ) {}

  setExamples(examples: Map<string, unknown>): void {
    this.examples = examples;
  }

  readonly response = (name: string): object => {
    const result = (this.examples.get(name) as { response: object }).response;
    return name === 'run' ? { ...result, instance: '0123456789abcdef' } : result;
  };

  readonly server = (name: string): unknown[] => {
    return (this.examples.get(name) as { server: unknown[] }).server;
  };

  async setup(extraProviders: readonly Provider[] = []): Promise<void> {
    this.timers.useFakeTimers();
    await this.configure(extraProviders);
  }

  async reconfigure(extraProviders: readonly Provider[] = []): Promise<void> {
    TestBed.resetTestingModule();
    await this.configure(extraProviders);
  }

  private async configure(extraProviders: readonly Provider[]): Promise<void> {
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    this.fake = this.createFake();
    await TestBed.configureTestingModule({
      imports: [RunPageTestHost],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: this.fake.factory },
        // 押せるようになったばかりのボタンを押しても何もしない間（試験ではすぐ）
        { provide: ACTION_GUARD, useValue: 0 },
        ...extraProviders,
      ],
    }).compileComponents();
    this.http = TestBed.inject(HttpTestingController);
  }

  teardown(): void {
    TestBed.resetTestingModule();
    this.timers.useRealTimers();
    sessionStorage.clear();
    localStorage.removeItem('vehicle-sil-gui-language');
  }

  readonly createFixture = (): ComponentFixture<RunPageTestHost> =>
    TestBed.createComponent(RunPageTestHost);

  readonly runPage = <T = RunPage>(fixture: ComponentFixture<RunPageTestHost>): T =>
    fixture.componentInstance.runPage() as unknown as T;

  readonly text = (fixture: ComponentFixture<unknown>, testId: string): string => {
    const element = fixture.nativeElement as HTMLElement;
    return (element.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  };

  readonly button = (fixture: ComponentFixture<unknown>, testId: string): HTMLButtonElement => {
    const found = (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testId}"]`);
    if (!(found instanceof HTMLButtonElement)) throw new Error(`no button ${testId}`);
    return found;
  };

  /** 押せないか（開始と停止は、フォーカスを残すため aria-disabled で押せなくする）。 */
  readonly disabled = (b: HTMLButtonElement): boolean =>
    b.disabled || b.getAttribute('aria-disabled') === 'true';

  readonly advance = (ms: number): Promise<unknown> => this.timers.advanceTimersByTimeAsync(ms);

  readonly settle = async (): Promise<void> => {
    await this.advance(0);
    TestBed.tick();
  };

  /** シナリオの一覧の要求（ファイルを選ぶたび、実行が終わるたび）に、例の一覧で答える。 */
  readonly answerScenarios = (): void => {
    TestBed.tick();
    for (const request of this.http.match((r) => r.url.startsWith('api/scenarios'))) {
      request.flush(this.response('scenarios'));
    }
  };

  /** 照合を頼むまでの間を待って、照合の要求を 1 つ受け取る。 */
  readonly checkRequest = async () => {
    this.answerScenarios();
    await this.advance(CHECK_DELAY_MS);
    this.answerScenarios();
    return this.http.expectOne('api/check');
  };

  readonly toggle = (fixture: ComponentFixture<unknown>, name: string): void => {
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>(
        `[data-testid="check-participant-${name}"] button[role="switch"]`,
      )
      ?.click();
    TestBed.tick();
  };

  /**
   * 画面を開き、サーバーの情報と一覧に答え、最初の照合の要求まで進める。
   * `app` / `configs` / `ws`（既定は ws-pass の hello と synced）で応答を差し替える。
   */
  readonly openWithFiles = async (
    options: { app?: object; configs?: object; ws?: readonly unknown[] } = {},
  ): Promise<ComponentFixture<RunPageTestHost>> => {
    const fixture = TestBed.createComponent(RunPageTestHost);
    TestBed.tick();
    this.http.expectOne('api/app').flush(options.app ?? this.response('app'));
    this.http.expectOne('api/configs').flush(options.configs ?? this.response('configs'));
    this.fake.last().open();
    for (const message of options.ws ?? this.server('ws-pass').slice(0, 2)) {
      this.fake.last().send(message);
    }
    await this.advance(BATCH_MS);
    TestBed.tick();
    return fixture;
  };

  /** `api/app` の応答に、ランチャーの機能を足したもの。 */
  readonly appWith = (...features: string[]): object => {
    const base = this.response('app') as { launcher: { version: { features: string[] } } };
    const version = base.launcher.version;
    return {
      ...base,
      launcher: {
        ...base.launcher,
        version: { ...version, features: [...new Set([...version.features, ...features])] },
      },
    };
  };

  /** 例の一覧の n 番目のシナリオ / 設定ファイル。 */
  readonly scenarioPath = (n = 0): string =>
    (this.response('scenarios') as { scenarios: { path: string }[] }).scenarios[n]!.path;
  readonly configPath = (n = 0): string =>
    (this.response('configs') as { files: { path: string }[] }).files[n]!.path;

  /** 照合の要求の本文（任意の欄を読む）。 */
  readonly body = (request: { request: { body: unknown } }): Record<string, unknown> =>
    request.request.body as Record<string, unknown>;

  /** 照合を頼むまでの間を待って、通ったと答え、画面が落ち着くまで進める。 */
  readonly passCheck = async (answer: object = this.response('check-passed')): Promise<void> => {
    (await this.checkRequest()).flush(answer);
    await this.settle();
  };

  /** 保留中の照合（と一覧）に、通ったと答える（実行が終わった後の、照合し直し）。 */
  readonly flushChecks = async (): Promise<void> => {
    await this.advance(CHECK_DELAY_MS);
    for (const request of this.http.match('api/check'))
      request.flush(this.response('check-passed'));
    this.answerScenarios();
    await this.settle();
  };

  /** 通った照合の応答に、`check` の欄を足したもの。 */
  readonly checkWith = (check: Record<string, unknown>): object => ({
    check: { ...(this.response('check-passed') as { check: object }).check, ...check },
  });

  /** 押せるようになるのを待って開始を押し、`api/run` の要求を受け取る。 */
  readonly startRun = async (fixture: ComponentFixture<unknown>) => {
    await this.advance(1);
    await this.settle();
    this.button(fixture, 'start').click();
    return this.http.expectOne('api/run');
  };

  /** 終わったセッションの要約（既定は simulation.yaml の例を、bad-lines.yaml の終わった実行にしたもの）。 */
  readonly endedSession = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    const base = (this.server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    return {
      ...base,
      file: 'bad-lines.yaml',
      state: 'ended',
      launcher: {
        mode: 'cold',
        running: false,
        process_alive: false,
        exit_code: 0,
        signal: null,
        silent_s: null,
      },
      allowed: {
        ...(base['allowed'] as Record<string, unknown>),
        start: { ok: true, reason: null, message: null },
      },
      ...overrides,
    };
  };

  /** サーバーのメッセージを送り、画面に届くまで進める。 */
  readonly feed = async (messages: readonly unknown[]): Promise<void> => {
    for (const message of messages) this.fake.last().send(message);
    await this.advance(BATCH_MS);
    TestBed.tick();
  };

  /** セッションの要約とそれに続く synced を送り、画面に届くまで進める。 */
  readonly sendSession = async (session: Record<string, unknown>, seq: number): Promise<void> => {
    this.fake.last().send({ type: 'session', stream_seq: seq, session });
    this.fake
      .last()
      .send({ type: 'synced', stream_seq: seq + 1, run_id: session['id'], last_seq: 1 });
    await this.advance(BATCH_MS);
    TestBed.tick();
  };

  /** 画面の要素（`data-testid`）。`inner` で、その中の要素を選ぶ。 */
  readonly element = <T extends Element = HTMLElement>(
    fixture: ComponentFixture<unknown>,
    testId: string,
    inner = '',
  ): T =>
    (fixture.nativeElement as HTMLElement).querySelector<T>(
      `[data-testid="${testId}"]${inner ? ` ${inner}` : ''}`,
    ) as T;

  /** 入力欄に値を打つ（`blur` も送るなら `blur`）。 */
  readonly type = (target: Element, value: string, blur = false): void => {
    const input = target as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    if (blur) input.dispatchEvent(new Event('blur'));
    TestBed.tick();
  };
}

export function createRunPageHarness<F extends FakeWebSocketsLike>(
  createFake: () => F,
  timers: FakeTimersLike,
): RunPageHarness<F> {
  return new RunPageHarness(createFake, timers);
}

/** `createRunPageHarness` with vitest's timers and `FakeWebSockets`, and the usual hooks registered. */
export function useRunPageHarness(): RunPageHarness<FakeWebSockets> {
  const harness = createRunPageHarness(() => new FakeWebSockets(), {
    useFakeTimers: () => vi.useFakeTimers(),
    useRealTimers: () => vi.useRealTimers(),
    advanceTimersByTimeAsync: (ms) => vi.advanceTimersByTimeAsync(ms),
  });
  beforeAll(async () => harness.setExamples(await protocolExamples()));
  beforeEach(() => harness.setup());
  afterEach(() => harness.teardown());
  return harness;
}
