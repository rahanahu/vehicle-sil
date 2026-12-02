import { Component, Provider, viewChild } from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { BATCH_MS, SocketFactory } from '@vehicle-sil/gui-client';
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

  /** 画面を開き、サーバーの情報と一覧に答え、最初の照合の要求まで進める。 */
  readonly openWithFiles = async (): Promise<ComponentFixture<RunPageTestHost>> => {
    const fixture = TestBed.createComponent(RunPageTestHost);
    TestBed.tick();
    this.http.expectOne('api/app').flush(this.response('app'));
    this.http.expectOne('api/configs').flush(this.response('configs'));
    this.fake.last().open();
    this.fake.last().send(this.server('ws-pass')[0]);
    this.fake.last().send(this.server('ws-pass')[1]);
    await this.advance(BATCH_MS);
    TestBed.tick();
    return fixture;
  };
}

export function createRunPageHarness<F extends FakeWebSocketsLike>(
  createFake: () => F,
  timers: FakeTimersLike,
): RunPageHarness<F> {
  return new RunPageHarness(createFake, timers);
}
