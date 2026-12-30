import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ActionError } from '@vehicle-sil/gui-client';
import type { SessionView } from '@vehicle-sil/gui-client/low';
import { ControlBar } from './control-bar';
import { ManualInputScreen } from './core/session/manual-input-screen';
import { SimulationTime } from './core/session/simulation-time';
import {
  OK_CONTROL,
  controlBarProviders,
  createControlBarMocks,
  type ControlBarMockInit,
} from './testing/control-bar-test-harness';

async function mount(init: ControlBarMockInit = {}) {
  const mocks = createControlBarMocks(init);
  const failure = signal<ReturnType<SimulationTime['failure']>>(null);
  const manual = {
    changes: signal(0),
    inputs: {
      discarded: false,
      queuedFailure: null as ManualInputScreen['inputs']['queuedFailure'],
    },
  };
  TestBed.configureTestingModule({
    imports: [ControlBar],
    providers: [
      ...controlBarProviders(mocks),
      provideRouter([{ path: 'design', children: [] }]),
      { provide: ManualInputScreen, useValue: manual },
      { provide: SimulationTime, useValue: { ...mocks.time, failure } },
    ],
  });
  const fixture = TestBed.createComponent(ControlBar);
  await fixture.whenStable();
  const root = fixture.nativeElement as HTMLElement;
  const get = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { mocks, fixture, root, get, manual, failure };
}

describe('ControlBar operation feedback', () => {
  it.each(['step', 'resume'] as const)(
    'distinguishes admitted inputs from a failed %s',
    async (op) => {
      const { fixture, get, manual, failure, mocks } = await mount();
      const problem = { code: 'epoch-mismatch', message: 'the time epoch changed' };
      failure.set({ op, problem });
      await fixture.whenStable();
      expect(get('header-action-error')?.textContent).toContain('操作を受け付けられませんでした');
      manual.inputs.queuedFailure = {
        op,
        error: new ActionError(problem.code, problem.message, 'unknown', [], undefined, {
          run_id: '1',
          seq: 42,
          state: 'queued',
          done: false,
          peers: {},
        }),
        timeOutcome: 'refused',
      };
      manual.changes.set(1);
      await fixture.whenStable();
      const text = get('header-action-error')?.textContent;
      expect(text).toContain('入力は受付済みです');
      expect(text).toContain('epoch-mismatch');
      expect(text).toContain(op === 'step' ? 'ステップ送り' : '再開');
      expect(text).toContain('現在の値を確認');
      expect(text).not.toContain('操作を受け付けられませんでした');

      mocks.onRunPage.set(true);
      await fixture.whenStable();
      expect(get('header-action-error')).toBeNull();
      mocks.onRunPage.set(false);
      mocks.failure.set({ op: 'stop', problem: { code: 'stop-failed', message: 'stop failed' } });
      await fixture.whenStable();
      expect(get('header-action-error')?.textContent).toContain('stop failed');
    },
  );

  it('announces a discarded unsent draft without blocking another edit', async () => {
    const { fixture, get, manual } = await mount();
    manual.inputs.discarded = true;
    manual.changes.set(1);
    await fixture.whenStable();
    expect(get('header-input-discarded')?.getAttribute('role')).toBe('status');
    expect(get('header-input-discarded')?.textContent).toContain('未送信');
    manual.inputs.discarded = false;
    manual.changes.set(2);
    await fixture.whenStable();
    expect(get('header-input-discarded')).toBeNull();
  });

  it('names the saved file on Design and still starts the launch draft', async () => {
    const { fixture, get, mocks } = await mount({
      draft: { file: 'saved.yaml' },
      controls: { start: OK_CONTROL },
    });
    await TestBed.inject(Router).navigateByUrl('/design');
    await fixture.whenStable();
    const start = get('start')!;
    expect(start.textContent).toContain('保存済み');
    expect(start.title).toContain('saved.yaml');
    start.click();
    expect(mocks.calls.startDraft).toBe(1);
  });

  it('labels Pause and Stop with the shared Run even with a different selected file', async () => {
    const { fixture, get, mocks } = await mount({
      draft: { file: 'simulation.live.yaml' },
      session: {
        id: '1',
        state: 'running',
        launcher: { running: true },
        file: 'second.yaml',
      } as SessionView,
      status: { run: 'running', run_id: '1' },
      controls: { pause: OK_CONTROL, stop: OK_CONTROL },
    });
    expect(get('header-run-file')?.textContent).toContain('second.yaml');
    for (const name of ['pause', 'stop']) {
      expect(get(name)?.getAttribute('aria-label')).toContain('second.yaml');
      expect(get(name)?.title).toContain('second.yaml');
    }
    mocks.session.set(null);
    await fixture.whenStable();
    expect(get('header-run-file')).toBeNull();
  });

  it('names each disabled action and uses the same Step label as the time panel', async () => {
    const blocked = { ok: false, reason: { code: 'not-paused', message: 'not paused' } };
    const { get, root } = await mount({
      controls: {
        start: { ok: false, reason: { code: 'already-running', message: 'running' } },
        pause: OK_CONTROL,
        resume: blocked,
        step: blocked,
      },
    });
    expect(get('header-step')?.getAttribute('aria-label')).toBe('ステップ送り');
    expect(root.querySelector('#header-start-why')?.textContent).toContain('開始: 実行中');
    expect(root.querySelector('#header-resume-why')?.textContent).toContain('再開: 一時停止');
    expect(get('header-step')?.getAttribute('aria-describedby')).toBe('header-step-why');
    expect(root.querySelector('#header-step-why')?.textContent).toContain('ステップ送り');
  });
});
