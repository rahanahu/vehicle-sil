import { signal } from '@angular/core';
import { Control, FrontControls, RunTarget } from '@vehicle-sil/gui-client';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActionError } from '@vehicle-sil/gui-client';
import { ManualInputScreen } from '../core/session/manual-input-screen';
import { OperationFailure } from '../core/session/gui-client';
import { DEFAULT_STEP_MS, SimulationTime } from '../core/session/simulation-time';
import { mockRunInputLifetime } from '../testing/run-input-lifetime-mock';
import { DEFAULT_STEP_MS as REEXPORTED_DEFAULT_STEP_MS, TimePanel } from './time-panel';

const yes: Control = { ok: true, reason: null, caution: null };
const no = (code: string, message: string): Control => ({
  ok: false,
  reason: { code, message },
  caution: null,
});

function createFakeTime(overrides: Record<string, unknown> = {}) {
  return {
    target: signal<RunTarget | null>({ run_id: '1', instance: 'server' }),
    stepText: signal(String(DEFAULT_STEP_MS)),
    simMs: signal(0),
    speed: signal(1),
    actualSpeed: signal(null),
    paused: signal(true),
    paced: signal(false),
    behind: signal(false),
    lateness: signal(null),
    lastCommand: signal(null),
    waiting: signal(false),
    controls: signal({
      pause: no('paused', 'paused'),
      resume: yes,
      step: { ...yes, min_ms: 1, max_ms: 60000 },
      speed: { ...yes, min: 0.01, max: 1000, fastest: true },
    }),
    failure: signal<OperationFailure | null>(null),
    answerTimeoutMs: 5000,
    step: () => Promise.resolve(),
    setSpeed: () => Promise.resolve(),
    ...overrides,
  };
}

describe('TimePanel: the step field', () => {
  let fixture: ComponentFixture<TimePanel>;
  let steps: number[];
  let targets: (RunTarget | null)[];
  const firstRun = { run_id: '1', instance: 'server' };
  const target = signal<RunTarget | null>(firstRun);
  const stepText = signal(String(DEFAULT_STEP_MS));

  beforeEach(async () => {
    steps = [];
    targets = [];
    target.set(firstRun);
    stepText.set(String(DEFAULT_STEP_MS));
    // 一時停止していて、ステップ送りができる時刻
    const time = createFakeTime({
      target,
      stepText,
      step: (ms: number, shown: RunTarget | null) => {
        steps.push(ms);
        targets.push(shown);
        return Promise.resolve();
      },
    });
    TestBed.configureTestingModule({
      providers: [mockRunInputLifetime(), { provide: SimulationTime, useValue: time }],
    });
    fixture = TestBed.createComponent(TimePanel);
    await fixture.whenStable();
  });

  function field(): HTMLInputElement {
    return fixture.nativeElement.querySelector('[data-testid="step-ms"]');
  }

  function error(): HTMLElement {
    return fixture.nativeElement.querySelector('[data-testid="step-ms-error"]');
  }

  async function type(text: string): Promise<void> {
    field().value = text;
    field().dispatchEvent(new Event('input'));
    await fixture.whenStable();
  }

  async function submit(): Promise<void> {
    field().form!.requestSubmit();
    await fixture.whenStable();
  }

  it('steps on submit (the Enter of the field), full-width digits too, and stays on the page', async () => {
    await type('２５');
    let prevented = false;
    field().form!.addEventListener('submit', (e) => (prevented = e.defaultPrevented));
    await submit();
    expect(steps).toEqual([25]);
    expect(prevented).toBe(true);
  });

  it('does not step on the Enter that confirms an input-method conversion', async () => {
    await type('２５');
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
    );
    await fixture.whenStable();
    expect(steps).toEqual([]);
  });

  it('submits the target from the rendered form while a newer run is waiting to render', async () => {
    await type('25');
    const secondRun = { run_id: '2', instance: 'server' };
    target.set(secondRun);
    // The click happened before Angular rendered the new target.
    field().form!.requestSubmit();
    expect(targets).toEqual([firstRun]);
    await fixture.whenStable();
    await submit();
    expect(targets).toEqual([firstRun, secondRun]);
  });

  it('shows an error when the field is left or sent, not while it is typed', async () => {
    await type('0');
    expect(error().textContent?.trim()).toBe('');
    expect(field().getAttribute('aria-invalid')).toBe('false');
    expect(field().hasAttribute('aria-describedby')).toBe(false);

    field().dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(error().textContent).toContain('1 から 60000');
    expect(error().getAttribute('role')).toBe('status');
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(field().getAttribute('aria-describedby')).toBe('step-ms-error');

    // 打ち直すと消える（まだ誤りでも）
    await type('1x');
    expect(error().textContent?.trim()).toBe('');
    expect(field().getAttribute('aria-invalid')).toBe('false');

    // 送ると出る。送らない
    await submit();
    expect(error().textContent).toContain('1 から 60000');
    expect(steps).toEqual([]);
  });

  it('persists stepText via SimulationTime across remounts and re-exports DEFAULT_STEP_MS', async () => {
    expect(REEXPORTED_DEFAULT_STEP_MS).toBe(DEFAULT_STEP_MS);
    await type('250');
    expect(stepText()).toBe('250');
    fixture.destroy();

    const remounted = TestBed.createComponent(TimePanel);
    await remounted.whenStable();
    const input = remounted.nativeElement.querySelector(
      '[data-testid="step-ms"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('250');
    remounted.destroy();
  });
});

describe('TimePanel: why an operation cannot be used', () => {
  /** 外につないで実時間を保つ実行（ランチャーの `allowed` を正面の口が写したもの）。 */
  const REAL_TIME = 'this run is connected outside the simulation and keeps to real time';
  const realTime = (): FrontControls => ({
    start: no('already-running', 'a run is going'),
    stop: yes,
    force_stop: no('not-stopping', 'ask for a stop first'),
    pause: no('outside-real-time', `${REAL_TIME}: pause is refused`),
    resume: no('not-paused', 'the simulation is not paused'),
    step: { ...no('outside-real-time', `${REAL_TIME}: step is refused`), min_ms: 5, max_ms: 1000 },
    run_until: no('outside-real-time', `${REAL_TIME}: run_until is refused`),
    speed: { ...yes, min: 1, max: 1, fastest: false },
    write: yes,
    save: yes,
  });
  let fixture: ComponentFixture<TimePanel>;
  const controls = signal<FrontControls>(realTime());
  const failure = signal<OperationFailure | null>(null);
  const queued = signal<ManualInputScreen['inputs']['queuedFailure']>(null);

  beforeEach(async () => {
    controls.set(realTime());
    failure.set(null);
    queued.set(null);
    const time = createFakeTime({
      simMs: signal(1000),
      actualSpeed: signal(1),
      paused: signal(false),
      paced: signal(true),
      controls,
      failure,
    });
    TestBed.configureTestingModule({
      providers: [
        mockRunInputLifetime(),
        { provide: SimulationTime, useValue: time },
        {
          provide: ManualInputScreen,
          useValue: {
            changes: signal(0),
            inputs: {
              get queuedFailure() {
                return queued();
              },
            },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(TimePanel);
    await fixture.whenStable();
  });

  const query = (testId: string): HTMLElement | null =>
    (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${testId}"]`);
  const described = (element: Element): string =>
    (element.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
      .join(' ');

  it("shows the launcher's sentence for pause and step, in English, and says nothing that would change nothing", async () => {
    const pause = query('pause-hint')!;
    expect(pause.textContent).toContain(`${REAL_TIME}: pause is refused`);
    // 再開の not-paused（押しても何も変わらない）は出さない
    expect(pause.textContent).not.toContain('一時停止していません');
    expect(pause.querySelector('span')?.getAttribute('lang')).toBe('en');
    const stepButton = query('step')!;
    expect(stepButton.getAttribute('aria-disabled')).toBe('true');
    expect(described(stepButton)).toContain(`${REAL_TIME}: step is refused`);
    expect(query('step-hint')!.querySelector('span')?.getAttribute('lang')).toBe('en');
  });

  it('shows the pause caution and enforces the step range', async () => {
    const caution = { code: 'outside-not-real-time', message: 'what is connected does not wait' };
    controls.set({
      ...realTime(),
      pause: { ...yes, caution },
      speed: { ...no('busy', 'wait'), min: 0.5, max: 10, fastest: true },
    });
    await fixture.whenStable();
    expect(query('pause-hint')!.textContent).toContain('what is connected does not wait');
    // ステップ送りの量の下限は controls.step.min_ms
    const field = query('step-ms') as HTMLInputElement;
    field.value = '3';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(query('step-ms-error')!.textContent).toContain('5 から 1000');
  });

  it('shows a reason once on the card, leaves the connection to the band, and keeps both in the descriptions', async () => {
    const all = (code: string, message: string): FrontControls => ({
      ...realTime(),
      pause: no(code, message),
      resume: no(code, message),
      step: { ...no(code, message), min_ms: 1, max_ms: 1000 },
      speed: { ...no(code, message), min: 0.5, max: 10, fastest: true },
    });
    const shownText = (testId: string) =>
      [...(query(testId)?.querySelectorAll('span:not(.quiet)') ?? [])]
        .map((s) => s.textContent?.trim())
        .join(' ');
    // 帯が言う接続の理由は、カードに見せない（ボタンの説明には残る）
    controls.set(all('offline', 'the connection to the GUI server is down'));
    await fixture.whenStable();
    expect(query('pause-hint')).toBeNull();
    expect(shownText('step-hint')).toBe('');
    expect(described(query('step')!)).toContain('サーバーとの接続が切れています');
    // 3 つの操作の同じ文は、カードに 1 回
    const unsupported = 'the launcher has not said yet what it accepts';
    controls.set(all('unsupported', unsupported));
    await fixture.whenStable();
    expect(query('pause-hint')!.textContent?.trim()).toBe(unsupported);
    expect(shownText('step-hint')).toBe('');
  });

  it('does not advise resending after the input batch was accepted', async () => {
    const problem = { code: 'no-answer', message: 'no answer' };
    queued.set({
      op: 'step',
      error: new ActionError(problem.code, problem.message, 'unknown', [], undefined, {
        run_id: '1',
        seq: 7,
        state: 'queued',
        done: false,
        peers: {},
      }),
      timeOutcome: 'unknown',
    });
    failure.set({ op: 'step', problem });
    await fixture.whenStable();
    expect(query('time-refused')?.textContent).toContain('入力は受付済みです');
    expect(query('time-refused')?.textContent).not.toContain('もう一度送れます');
  });

  it("shows the last time command's failure from status.problem, and not what the screen leaves out", async () => {
    const refused = () => query('time-refused')!;
    failure.set({
      op: 'step',
      problem: { code: 'not-paused', message: 'step works while paused' },
    });
    await fixture.whenStable();
    expect(refused().textContent).toContain('命令を受け付けられませんでした');
    expect(refused().querySelector('span')?.getAttribute('lang')).toBe('en');
    expect(refused().textContent).toContain('step works while paused');
    // 答えがない: 画面の文
    failure.set({
      op: 'speed',
      problem: { code: 'no-answer', message: 'the launcher did not answer' },
    });
    await fixture.whenStable();
    expect(refused().textContent).toContain('ランチャーが命令（speed）に 5 秒たっても答えません');
    expect(refused().querySelector('[lang="en"]')).toBeNull();
    // 別の送り手に割り込まれた、実行が先に終わった、実行の失敗は、カードに出さない
    for (const code of ['interrupted', 'not-running', 'run-failed', 'offline']) {
      failure.set({ op: 'step', problem: { code, message: code } });
      await fixture.whenStable();
      expect(refused().textContent?.trim()).toBe('');
    }
  });
});
