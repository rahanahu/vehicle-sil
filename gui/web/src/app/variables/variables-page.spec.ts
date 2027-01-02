import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  ComponentFixture,
  DeferBlockBehavior,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { VariableInfo, VariablePeer } from '@vehicle-sil/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets, httpExamples } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { GUI_CLIENT, SOCKET_FACTORY } from '../core/session/gui-client';
import { EcuVariables } from '../core/session/ecu-variables';
import { ManualInputScreen } from '../core/session/manual-input-screen';
import { RunCommands } from '../core/session/run-commands';
import { WaveformHistoryRetention } from '../core/session/waveform-history-retention';
import { VisibleNow, provideVisibleNow } from '../testing/visible-now';
import { Visibility } from '../widgets/visibility';
import { VariablesPage } from './variables-page';
import { DENSITY_STORAGE_KEY, PINS_STORAGE_KEY, VIEW_MODE_STORAGE_KEY } from './workbench-model';

type Rec = Record<string, unknown>;

const ok = { ok: true, reason: null, message: null, caution: null };
const refusal = (reason: string, message: string) => ({
  ok: false,
  reason,
  message,
  caution: null,
});
const scenarioRunning = { write: refusal('scenario-running', 'scenario plays') };
const noDashboard = {
  file: 'simulation.yaml',
  path: 'simulation.dashboard.yaml',
  found: false,
  errors: [],
  dashboard: null,
};
const SCENARIO = {
  file: 'scenarios/a.yaml',
  name: 'a',
  step_count: 1,
  steps: [],
  steps_omitted: 0,
  status: null,
  over_at_ms: null,
};
const RUNNING_LAUNCHER = {
  mode: 'cold',
  pid: 1,
  running: true,
  process_alive: true,
  exit_code: null,
  signal: null,
  silent_s: null,
};

const makeVar = (overrides: Partial<VariableInfo> & { name: string }): VariableInfo => ({
  type: 'real',
  role: 'output',
  writable: false,
  builtin: false,
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...overrides,
});
const peerOf = (name: string, ...variables: VariableInfo[]): VariablePeer => ({
  name,
  connected: true,
  step0_eligible: true,
  incarnation: `inc-${name}`,
  connection_id: 1,
  variables,
});
const input = (name: string, over: Partial<VariableInfo> = {}) =>
  makeVar({ name, type: 'bool', role: 'input', writable: true, ...over });
const output = (name: string, over: Partial<VariableInfo> = {}) => makeVar({ name, ...over });
const builtin = (name: string, over: Partial<VariableInfo> = {}) =>
  makeVar({ name, type: 'integer', builtin: true, ...over });

const ENGINE = [peerOf('Engine', input('engine.enabled'))];

/** The launcher's state (`launcher_state` of a session, or the body of a `state` event). */
const launcherBody = (over: Rec = {}) => ({
  phase: 'running',
  paused: false,
  paused_at_ms: null,
  holding: false,
  speed: 'max',
  pacing: 'on-time',
  stop: { requests: 0, by: null },
  scenario: false,
  handed_over: false,
  scenario_over_at_ms: null,
  allowed: { write: ok },
  outside: [],
  ...over,
});
const pausedAllowed = (speed: Rec = ok) => ({
  write: ok,
  step: ok,
  resume: ok,
  pause: refusal('paused', 'paused'),
  speed,
});
/** A scenario that finished at 500 ms and left the run paused for manual operation. */
const handedOver = (over: Rec = {}) => ({
  paused: true,
  paused_at_ms: 500,
  paused_at_ns: 500_000_000,
  time_epoch: 1,
  pacing: 'not-paced',
  scenario: true,
  handed_over: true,
  scenario_over_at_ms: 500,
  allowed: pausedAllowed(),
  ...over,
});
const stateEvent = (seq: number, over: Rec = {}, t_ms = seq * 100) => ({
  type: 'event',
  run_id: '1',
  event: { event: 'state', seq, t_ms, rev: seq, ...launcherBody(over) },
});
const variablesMessage = (peers: VariablePeer[], state = 'ready') => ({
  type: 'variables',
  run_id: '1',
  variables: {
    state,
    reason: null,
    initial:
      state === 'connecting'
        ? { state: 'pending' }
        : state === 'failed'
          ? { state: 'failed', code: 'ended', peer: null, reason: null }
          : { state: 'ready' },
    peers: peers.map((p) => ({
      ...p,
      variables: p.variables.map((v) => ({ ...v, availability: 'active' })),
    })),
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
  },
});
const synced = (run: string | null = '1') => ({
  type: 'synced',
  run_id: run,
  last_seq: run ? 1 : 0,
});

function hello(o: { state?: Rec; session?: Rec; peers?: VariablePeer[]; instance?: string } = {}) {
  const allowed = {
    start: refusal('already-running', 'running'),
    stop: ok,
    force: ok,
    save: ok,
  };
  return {
    type: 'hello',
    vehicle_sil_gui: 7,
    features: ['sample-provenance-v1'],
    version: '0.1.0',
    instance: o.instance ?? 'inst-1',
    runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
    session: {
      id: '1',
      run_t0_ms: 0,
      file: 'simulation.yaml',
      speed: 'max',
      state: 'running',
      phase: 'running',
      stop: 'none',
      last_seq: 1,
      last_t_ms: 100,
      time: null,
      last_command: null,
      launcher_state: { seq: 1, rev: 1, ...launcherBody(o.state) },
      allowed,
      timeline_url: null,
      intent: { start_paused: false },
      check: null,
      participants: [],
      findings: [],
      result: null,
      launcher: RUNNING_LAUNCHER,
      log: {},
      problems: [],
      problems_omitted: 0,
      scenario: null,
      variables: variablesMessage(o.peers ?? ENGINE).variables,
      ...o.session,
    },
    allowed,
    replay: null,
  };
}
/** The hello of a server that has no session yet. */
const idleHello = () => ({
  ...hello(),
  session: null,
  allowed: {
    start: ok,
    stop: refusal('not-running', 'not running'),
    force: refusal('not-running', 'not running'),
    save: ok,
  },
});

const checkParticipant = (name: string, variables: Rec[]) => ({
  name,
  line: 1,
  required: true,
  enabled: true,
  manual: false,
  step_ms: 10,
  status: 'described',
  control: null,
  variables: variables.map((v) => ({
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    items: null,
    builtin: false,
    ...v,
  })),
});
const checkBody = (participants: Rec[]) => ({
  check: {
    vehicle_sil_check: 2,
    result: 'passed',
    file: 'simulation.yaml',
    errors: 0,
    warnings: 0,
    notes: 0,
    findings: [],
    networks: [],
    variants: [],
    variant: null,
    scenario: null,
    participants,
  },
});

describe('VariablesPage', () => {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let fixture: ComponentFixture<VariablesPage>;
  let app: object;
  let sampleCheck: Rec;
  let streamSeq = 1;

  beforeAll(async () => {
    const all = await httpExamples();
    const base = all.find((e) => e.name === 'app')?.response as Rec;
    app = base;
    sampleCheck = (all.find((e) => e.name === 'check-passed')?.response as { check: Rec }).check;
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const q = <T extends Element>(selector: string) => el().querySelector<T>(selector);
  const qAll = <T extends Element>(selector: string) => [...el().querySelectorAll<T>(selector)];
  const tid = (id: string) => `[data-testid="${id}"]`;
  const rowOf = (key: string) => q<HTMLElement>(`[data-variable="${key}"]`)!;
  const keysOf = (selector: string, attr: string) =>
    qAll(selector).map((e) => e.getAttribute(attr));
  const textOf = (selector: string) => qAll(selector).map((e) => e.textContent?.trim());
  const text = (id: string) => (q(tid(id))?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const click = (selector: string) => {
    q<HTMLElement>(selector)!.click();
    TestBed.tick();
  };
  const typeInto = (target: HTMLInputElement, value: string) => {
    target.value = value;
    target.dispatchEvent(new Event('input'));
  };
  const pressKey = (target: HTMLInputElement, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
    target.dispatchEvent(event);
    TestBed.tick();
    return event;
  };
  const denseInput = (row: HTMLElement) =>
    row.querySelector<HTMLInputElement>(tid('dense-number-input'))!;
  /** Types into a Workbench row's input and presses Enter. */
  const enterDense = (row: HTMLElement, value: string) => {
    typeInto(denseInput(row), value);
    pressKey(denseInput(row), 'Enter');
  };
  const send = (message: Rec) => fake.last().send({ ...message, stream_seq: streamSeq++ });
  /** Delivers the batched stream messages (and applies them to the view). */
  const flush = async (ms = BATCH_MS) => {
    await vi.advanceTimersByTimeAsync(ms);
    TestBed.tick();
  };
  const renderDefers = async () => {
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
  };
  const answerDashboards = async (reply: Rec = noDashboard) => {
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) req.flush(reply);
    await flush(0);
    await renderDefers();
  };
  const activeWatches = () => {
    const watches = new Set<number>();
    for (const msg of fake.last().sent as Rec[]) {
      if (typeof msg['id'] !== 'number') continue;
      if (msg['type'] === 'watch') watches.add(msg['id']);
      if (msg['type'] === 'unwatch') watches.delete(msg['id']);
    }
    return watches;
  };
  /** Sends one `values` message to every active watch. */
  const sendValues = (
    sampleMs: number,
    peers: Record<string, Record<string, number | boolean | null>>,
  ) => {
    const payload = Object.fromEntries(
      Object.entries(peers).map(([peer, values]) => [peer, { sample_ms: sampleMs, values }]),
    );
    for (const watchId of activeWatches()) {
      send({
        type: 'values',
        watch_id: watchId,
        run_id: '1',
        sim_ms: sampleMs,
        paused: false,
        peers: payload,
      });
    }
  };
  const pushValues = async (
    sampleMs: number,
    peers: Record<string, Record<string, number | boolean | null>>,
  ) => {
    sendValues(sampleMs, peers);
    await flush();
  };
  const writeBody = (writes: Rec) => ({
    run_id: '1',
    instance: 'inst-1',
    writes,
    targets: Object.fromEntries(
      Object.keys(writes).map((peer) => [peer, { incarnation: `inc-${peer}`, connection_id: 1 }]),
    ),
  });

  /** Opens the page against a fake server that answers with `message` (and the given dashboard). */
  async function mount(
    message: Rec = hello(),
    dashboard: Rec = noDashboard,
    visibility?: Pick<Visibility, 'observe'>,
  ) {
    vi.useFakeTimers();
    streamSeq = 1;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [VariablesPage],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        visibility ? { provide: Visibility, useValue: visibility } : provideVisibleNow(),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(VariablesPage);
    TestBed.tick();
    http.expectOne('api/app').flush(app);
    fake.last().open();
    send(message);
    send(synced(message['session'] ? '1' : null));
    await flush();
    await answerDashboards(dashboard);
  }

  /** Mounts a running session with the given peers; `writable: false` makes the launcher refuse writes. */
  const mountPeers = (
    peers: VariablePeer[],
    o: { writable?: boolean; checkParticipants?: readonly string[] } = {},
  ) =>
    mount(
      hello({
        peers,
        state: o.writable === false ? { allowed: { write: scenarioRunning.write } } : {},
        session: o.checkParticipants && {
          check: {
            ...structuredClone(sampleCheck),
            participants: o.checkParticipants.map((name) => ({
              ...structuredClone((sampleCheck['participants'] as Rec[])[0]),
              name,
            })),
          },
        },
      }),
    );

  describe('notices and staging', () => {
    const notice = () => text('variables-notice');
    const toggle = () => q<HTMLButtonElement>('button[role="switch"]')!;

    it('shows scenario-running restriction during replay, unlocks and notifies on handover, and blocks on ended', async () => {
      await mount(
        hello({
          state: { scenario: true, allowed: scenarioRunning },
          session: { scenario: SCENARIO },
        }),
      );

      expect(notice()).toContain('シナリオの実行中は書けません（見るだけです）');
      const sw = toggle();
      expect(sw.getAttribute('aria-disabled')).toBe('true');

      send(stateEvent(2, handedOver(), 500));
      await flush();
      expect(notice()).toContain('500 ms で完了し、手動操作のため一時停止しています');
      expect(notice()).toContain('上部のバーからステップ送りや再開ができます');
      expect(notice()).toContain('目標速度が最速 (Max) のままです');
      expect(sw.getAttribute('aria-disabled')).not.toBe('true');
      sw.click();
      TestBed.tick();
      http.expectNone('api/write');
      expect(sw.getAttribute('aria-checked')).toBe('true');
      expect(text('widget-unsent')).toContain('未送信');

      // Switching to 1x while still paused after handover clears the Max speed note
      send(stateEvent(3, handedOver({ speed: 1, pacing: 'on-time' }), 500));
      await flush();
      expect(notice()).toContain('500 ms で完了し、手動操作のため一時停止しています');
      expect(notice()).toContain('上部のバーからステップ送りや再開ができます');
      expect(notice()).not.toContain('最速 (Max)');

      // Ended session never displays handover notice and blocks writes
      send(variablesMessage(ENGINE, 'ended'));
      await flush();
      expect(notice()).toContain('実行は終わりました');
      expect(notice()).not.toContain('手動操作のため一時停止');
      expect(sw.getAttribute('aria-disabled')).toBe('true');
    });

    it('tells the user they can step or resume from the top bar when held before the first step or paused', async () => {
      await mount(
        hello({
          state: {
            paused: true,
            paused_at_ms: 0,
            holding: true,
            pacing: 'not-paced',
            allowed: pausedAllowed(),
          },
          session: { intent: { start_paused: true } },
        }),
      );
      expect(notice()).toContain('最初のステップの前で止まっています');
      expect(notice()).toContain('上部のバーからステップ送りや再開ができます');
      expect(notice()).not.toContain('最速 (Max)');

      // Regular pause after stepping (not holding, not handed over)
      send(
        stateEvent(2, {
          paused: true,
          paused_at_ms: 100,
          pacing: 'not-paced',
          allowed: pausedAllowed(),
        }),
      );
      await flush();
      expect(notice()).toContain('一時停止しています');
      expect(notice()).toContain('上部のバーからステップ送りや再開ができます');
      expect(notice()).not.toContain('最速 (Max)');
    });

    it('omits the handover Max-speed note when switching to 1x is disallowed', async () => {
      await mount(
        hello({
          state: handedOver({ allowed: pausedAllowed({ ...ok, min: 2, max: 10 }) }),
          session: { scenario: SCENARIO },
        }),
      );
      expect(notice()).toContain('500 ms で完了し、手動操作のため一時停止しています');
      expect(notice()).not.toContain('最速 (Max)');

      // Also omitted when speed changes are refused altogether
      send(
        stateEvent(
          2,
          handedOver({
            allowed: pausedAllowed(refusal('outside-real-time', 'speed change refused')),
          }),
          500,
        ),
      );
      await flush();
      expect(notice()).toContain('500 ms で完了し、手動操作のため一時停止しています');
      expect(notice()).not.toContain('最速 (Max)');
    });

    it('separates multiple loaded panel modules cleanly without concatenating them', async () => {
      await mount(hello({ state: { speed: 1 } }), {
        ...noDashboard,
        found: true,
        dashboard: {
          title: null,
          panels: [
            { module: 'panels/a.js', url: 'panels/key/panels/a.js' },
            { module: 'panels/b.js', url: 'panels/key/panels/b.js' },
          ],
          sections: [{ title: 'Engine', collapsed: false, items: [{ auto: 'Engine' }] }],
        },
      });

      expect(q(tid('dashboard-modules'))).not.toBeNull();
      expect(text('dashboard-modules')).toBe(
        '読み込んだパネルのモジュール: panels/a.js, panels/b.js',
      );
    });

    it('allows staging role: parameter values before a run from check metadata and in ended state, with count pill and clear action', async () => {
      await mount(idleHello());

      // Publish pre-run check metadata via LaunchDraft with a role: parameter variable and a role: input variable
      const runCommands = TestBed.inject(RunCommands);
      for (const req of http.match('api/configs')) {
        req.flush({
          root: '/root',
          files: [{ path: 'simulation.yaml', simulation: true, modified: '', size: 10 }],
          truncated: false,
        });
      }
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'simulation.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      runCommands.draft.setFile('simulation.yaml');
      const checked = runCommands.draft.check();
      http.expectOne('api/check').flush(
        checkBody([
          checkParticipant('Engine', [
            {
              name: 'engine.gain',
              type: 'real',
              causality: 'parameter',
              min: 0,
              max: 10,
              step: 0.5,
              description: 'Loop gain',
            },
            { name: 'engine.enabled', type: 'bool', causality: 'input' },
          ]),
        ]),
      );
      await checked;
      await flush(0);
      await answerDashboards();

      expect(q(tid('variables-stage-hint'))).not.toBeNull();

      // Non-parameter input stays disabled before start
      expect(
        rowOf('Engine/engine.enabled')
          .querySelector('button[role="switch"]')
          ?.getAttribute('aria-disabled'),
      ).toBe('true');

      // Parameter variable is editable via slider numeric input to stage a Step-0 value
      const paramFrame = rowOf('Engine/engine.gain');
      const numInput = paramFrame.querySelector<HTMLInputElement>(tid('slider-number-input'))!;
      expect(numInput.disabled).toBe(false);
      typeInto(numInput, '4.5');
      numInput.form!.requestSubmit();
      TestBed.tick();

      expect(runCommands.stagedParameters().get('Engine.engine.gain')).toBe(4.5);
      expect(paramFrame.querySelector(tid('widget-staged'))).not.toBeNull();
      expect(text('variables-staged-count')).toContain('Step-0 予約済み: 1 件');
      expect(text('staged-param-chip')).toContain('Engine.engine.gain=4.5');

      // Clear all removes the staged parameter from Front and updates the UI
      click(tid('variables-staged-clear'));
      expect(runCommands.stagedParameterCount()).toBe(0);
      expect(q(tid('variables-staged-count'))).toBeNull();
      expect(paramFrame.querySelector(tid('widget-staged'))).toBeNull();

      // A disconnected server still permits new local edits to the checked Step-0 draft.
      fake.last().close(1006);
      await flush(0);
      const offlineInput = rowOf('Engine/engine.gain').querySelector<HTMLInputElement>(
        tid('slider-number-input'),
      )!;
      expect(offlineInput.disabled).toBe(false);
      typeInto(offlineInput, '5.5');
      // A retry that never synchronizes must not discard a local edit.
      await flush(1000);
      const attempt = fake.last();
      attempt.open();
      attempt.close(1006);
      await flush(1000);
      expect(fake.last()).not.toBe(attempt);
      expect(offlineInput.value).toBe('5.5');
      offlineInput.form!.querySelector<HTMLButtonElement>(tid('slider-number-submit'))!.click();
      TestBed.tick();
      expect(runCommands.stagedParameters().get('Engine.engine.gain')).toBe(5.5);
      http.expectNone('api/write');
    });

    it('switches from ended Config A variables to newly checked Config B parameters and clears data-changed on Workbench unstage', async () => {
      const engineMode = makeVar({
        name: 'engine.mode',
        type: 'integer',
        role: 'parameter',
        writable: true,
        max: 2,
        step: 1,
      });
      await mount(
        hello({
          state: {
            phase: 'ended',
            speed: 1,
            stop: { requests: 1, by: 'stop' },
            allowed: { write: refusal('ended', 'run ended') },
          },
          session: {
            file: 'forever.yaml',
            state: 'ended',
            phase: 'ended',
            allowed: {
              start: ok,
              stop: refusal('not-running', 'not running'),
              force: refusal('not-running', 'not running'),
              save: ok,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              findings: [],
              participants: [],
            },
            launcher: { ...RUNNING_LAUNCHER, running: false, process_alive: false, exit_code: 0 },
            variables: variablesMessage(
              [{ ...peerOf('Engine', engineMode), connected: false }],
              'ended',
            ).variables,
          },
        }),
      );
      expect(q('[data-variable="Engine/engine.mode"]')).not.toBeNull();
      expect(text('variables-notice')).toContain('実行は終わりました');

      // Switch to Config B (simulation.yaml) with Brake.brake.gain parameter via LaunchDraft
      const runCommands = TestBed.inject(RunCommands);
      for (const req of http.match('api/configs')) {
        req.flush({
          root: '/root',
          files: [
            { path: 'forever.yaml', simulation: true, modified: '', size: 10 },
            { path: 'simulation.yaml', simulation: true, modified: '', size: 10 },
          ],
          truncated: false,
        });
      }
      await flush(0);
      runCommands.draft.setFile('simulation.yaml');
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'simulation.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      const checked = runCommands.draft.check();
      http
        .expectOne('api/check')
        .flush(
          checkBody([
            checkParticipant('Brake', [
              { name: 'brake.gain', type: 'real', causality: 'parameter', max: 10, step: 0.5 },
            ]),
          ]),
        );
      await checked;
      await flush(0);
      await answerDashboards();

      // Stale ended Config A variable is replaced by Config B's parameter and stale ended notice is hidden
      expect(q('[data-variable="Engine/engine.mode"]')).toBeNull();
      expect(q('[data-variable="Brake/brake.gain"]')).not.toBeNull();
      expect(text('variables-notice')).toBe('');

      // Switch to Workbench mode, stage Brake.brake.gain, and unstage via dense-unstage
      click(tid('view-mode-workbench'));
      const row = q<HTMLElement>('app-dense-variable-row[data-variable="Brake/brake.gain"]')!;
      expect(row).not.toBeNull();
      enterDense(row, '3.5');
      expect(row.getAttribute('data-staged')).toBe('true');
      expect(row.getAttribute('data-changed')).toBe('true');

      const unstage = row.querySelector<HTMLButtonElement>(tid('dense-unstage'))!;
      expect(unstage).not.toBeNull();
      unstage.click();
      TestBed.tick();
      expect(runCommands.stagedParameterCount()).toBe(0);
      expect(row.getAttribute('data-staged')).toBeNull();
      expect(row.getAttribute('data-changed')).toBeNull();
    });

    it('prioritizes token rejection over closed connection with one recovery notice and keeps local filters operable', async () => {
      await mountPeers([
        peerOf('Engine', input('engine.enabled')),
        peerOf('Body', output('body.voltage')),
      ]);

      send({
        type: 'error',
        run_id: null,
        code: 'unauthorized',
        message: 'bad token',
        detail: null,
      });
      await flush();

      expect(q(tid('no-token'))).toBeNull();
      expect(qAll(tid('variables-notice'))).toHaveLength(1);
      expect(notice()).toBe(
        '⚠ サーバーがこの画面の鍵（トークン）を受け付けませんでした。このタブでは操作できません。サーバーが新しく表示した URL を新しいタブで開くか、アドレスバーに貼り付けて再読み込みしてください。',
      );
      expect(q(tid('variables-notice'))?.getAttribute('data-tone')).toBe('warn');
      expect(q<HTMLButtonElement>(tid('dashboard-reload'))?.disabled).toBe(true);

      // Search, ECU filter, and view mode switch stay enabled while rejected.
      const filterInput = q<HTMLInputElement>(tid('variables-filter'))!;
      expect(filterInput.disabled).toBe(false);
      typeInto(filterInput, 'voltage');
      TestBed.tick();
      expect(text('variables-count')).toContain('1');

      click(tid('view-mode-workbench'));
      expect(q(tid('dense-workbench-view'))).not.toBeNull();
      http.expectNone((r) => r.url.startsWith('api/dashboard'));
    });
  });

  describe('ECU selector and High-Density Workbench', () => {
    const workbench = () => localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    const sectionTitles = () => textOf(tid('dashboard-section'));
    const wbSections = () => keysOf(tid('workbench-ecu-section'), 'data-ecu');
    const denseKeys = () => keysOf('app-dense-variable-row', 'data-variable');
    const samplePeers = () => [
      peerOf(
        'Engine',
        input('ecu.connected'),
        input('engine.enabled'),
        output('engine.warning', { type: 'bool' }),
        input('engine.demand', { type: 'real', min: 0, max: 100, step: 0.5, unit: '%' }),
        input('engine.offset', { type: 'integer', unit: 'ms' }),
        output('engine.speed', { min: 0, max: 6000, step: 1, unit: 'rpm' }),
      ),
      peerOf(
        'Body',
        output('body.headlamp', { type: 'bool' }),
        output('body.voltage', { unit: 'V' }),
      ),
    ];
    const idleValues = {
      Engine: {
        'engine.enabled': false,
        'engine.warning': false,
        'engine.demand': 10,
        'engine.offset': 0,
        'engine.speed': 1000,
      },
      Body: { 'body.headlamp': false, 'body.voltage': 12.0 },
    };
    /** Re-renders the page after switching view mode (Standard views are deferred). */
    const switchView = async (mode: 'standard' | 'workbench') => {
      click(tid(`view-mode-${mode}`));
      await renderDefers();
    };

    it('defaults to "すべて" and standard mode, and filters ECUs via per-ECU selector pills', async () => {
      await mountPeers(samplePeers());

      const allPill = q<HTMLButtonElement>(tid('ecu-pill-all'))!;
      const ecuPills = qAll<HTMLButtonElement>(tid('ecu-pill'));
      expect(allPill.getAttribute('aria-pressed')).toBe('true');
      expect(textOf(tid('ecu-pill'))).toEqual(['Engine', 'Body']);
      expect(q(tid('view-mode-standard'))?.getAttribute('aria-pressed')).toBe('true');
      expect(q(tid('density-selector'))).toBeNull();
      expect(sectionTitles()).toEqual(['Engine', 'Body']);

      ecuPills[0].click();
      TestBed.tick();
      expect(ecuPills[0].getAttribute('aria-pressed')).toBe('true');
      expect(allPill.getAttribute('aria-pressed')).toBe('false');
      expect(sectionTitles()).toEqual(['Engine']);

      allPill.click();
      TestBed.tick();
      expect(sectionTitles()).toEqual(['Engine', 'Body']);
    });

    it('appends a late peer to a file layout and shows its named result separately from zero counts', async () => {
      await mount(hello(), {
        ...noDashboard,
        found: true,
        dashboard: {
          title: 'Bench',
          panels: [],
          sections: [{ title: 'Configured', collapsed: false, items: [{ auto: 'Engine' }] }],
        },
      });
      expect(sectionTitles()).toEqual(['Configured']);
      const description = 'outcome of the diagnostic test request';
      const diagnostic = peerOf(
        'Diagnostic',
        output('diagnostic.result', {
          type: 'enum',
          description,
          enum: [
            { name: 'timed_out', value: 2 },
            { name: 'send_failed', value: 3 },
          ],
        }),
        output('diagnostic.succeeded', { type: 'integer' }),
      );
      send(variablesMessage([...ENGINE, diagnostic]));
      await flush();
      await renderDefers();
      expect(sectionTitles()).toEqual(['Configured', 'Diagnostic']);
      click(`${tid('ecu-pill')}[data-ecu="Diagnostic"]`);
      expect(sectionTitles()).toEqual(['Diagnostic']);
      expect(text('variables-count')).toBe('3 個中 2 個');
      await flush();
      await pushValues(100, { Diagnostic: { 'diagnostic.result': 2, 'diagnostic.succeeded': 0 } });
      const result = rowOf('Diagnostic/diagnostic.result');
      expect(result.querySelector('.name')?.getAttribute('title')).toBe(description);
      expect(text('widget-enum-description')).toBe(description);
      expect(
        rowOf('Diagnostic/diagnostic.succeeded')
          .querySelector(tid('widget-value'))
          ?.textContent?.trim(),
      ).toBe('0');
      expect(result.querySelector(tid('widget-value'))?.textContent?.trim()).toBe('timed_out');
      await pushValues(200, { Diagnostic: { 'diagnostic.result': 3 } });
      expect(result.querySelector(tid('widget-value'))?.textContent?.trim()).toBe('send_failed');
      await switchView('workbench');
      await flush();
      await pushValues(300, { Diagnostic: { 'diagnostic.result': 2 } });
      const dense = rowOf('Diagnostic/diagnostic.result');
      expect(dense.querySelector(tid('dense-name'))?.getAttribute('title')).toContain(description);
      expect(dense.querySelector(tid('dense-value'))?.textContent).toBe('timed_out');
      await switchView('standard');
      send(variablesMessage(ENGINE));
      await flush();
      expect(sectionTitles()).toEqual(['Configured']);
    });

    it('uses only the matching participant mapping for bus labels and keeps executable write keys', async () => {
      const gates = () =>
        ['connected', 'tx', 'rx'].map((key) => input(`ecu.bus.DIAG_CAN.${key}`, { builtin: true }));
      const { check } = checkBody([
        {
          ...checkParticipant('Diagnostic', []),
          network_map: [{ name: 'J1939_CAN', from: 'DIAG_CAN', line: 5 }],
        },
      ]);
      await mount(
        hello({
          peers: [peerOf('Diagnostic', ...gates()), peerOf('Attached', ...gates())],
          session: {
            check: {
              ...check,
              networks: [{ name: 'J1939_CAN', kind: 'can', participants: ['Diagnostic'] }],
            },
          },
        }),
      );
      expect(textOf(tid('bus-gate-network'))).toEqual(['J1939_CAN (DIAG_CAN)', 'DIAG_CAN']);
      expect(textOf(tid('bus-gate-kind'))).toEqual(['CAN']);
      expect(q(tid('bus-gate-modes'))?.getAttribute('aria-label')).toContain(
        'J1939_CAN (DIAG_CAN)',
      );
      expect(q(tid('bus-gate-mode-tx-cut'))?.getAttribute('aria-label')).toContain(
        'J1939_CAN (DIAG_CAN)',
      );
      const search = q<HTMLInputElement>(tid('variables-filter'))!;
      typeInto(search, 'j1939_can tx');
      TestBed.tick();
      expect(textOf(tid('bus-gate-network'))).toEqual(['J1939_CAN (DIAG_CAN)']);
      await switchView('workbench');
      expect(textOf(tid('bus-gate-network'))).toEqual(['J1939_CAN (DIAG_CAN)']);
      typeInto(search, 'DIAG_CAN');
      TestBed.tick();
      expect(textOf(tid('bus-gate-network'))).toEqual(['J1939_CAN (DIAG_CAN)', 'DIAG_CAN']);
      await switchView('standard');
      click(tid('bus-gate-mode-tx-cut'));
      await flush();
      expect(http.expectOne('api/write').request.body).toEqual(
        writeBody({
          Diagnostic: {
            'ecu.bus.DIAG_CAN.connected': true,
            'ecu.bus.DIAG_CAN.tx': false,
            'ecu.bus.DIAG_CAN.rx': true,
          },
        }),
      );
    });

    it('keeps small dashboards subscribed off screen and defers again when the catalog grows', async () => {
      const peers = (size: number) => [
        peerOf(
          'Bench',
          ...Array.from({ length: size }, (_, i) => output(`flag${i}`, { type: 'bool' })),
        ),
      ];
      await mountPeers(peers(64));
      const viewport = TestBed.inject(Visibility) as unknown as VisibleNow;
      viewport.tell(false);
      await flush();
      await pushValues(100, { Bench: { flag63: true } });
      const last = () => rowOf('Bench/flag63');
      expect(last().querySelector(tid('widget-value'))?.textContent?.trim()).toBe('オン');
      send(variablesMessage(peers(65)));
      await flush();
      expect(last().querySelector(tid('widget-condition'))?.textContent).toContain(
        '表示すると値を取得します',
      );
      viewport.tell(true);
      await flush();
      expect(last().querySelector(tid('widget-condition'))?.textContent).toContain(
        '値はまだありません',
      );
      viewport.tell(false);
      await flush();
      send(variablesMessage(peers(64)));
      await flush();
      await flush();
      await pushValues(200, { Bench: { flag63: false } });
      expect(last().querySelector(tid('widget-value'))?.textContent?.trim()).toBe('オフ');
    });

    it('watches small Workbench rows off screen and leaves large grids viewport-bound', async () => {
      workbench();
      await mountPeers(samplePeers());
      const viewport = TestBed.inject(Visibility) as unknown as VisibleNow;
      viewport.tell(false);
      await flush();
      await pushValues(100, idleValues);
      const speed = () => rowOf('Engine/engine.speed').querySelector(tid('dense-value'))!;
      expect(speed().textContent).toContain('1000');
      send(
        variablesMessage([
          ...samplePeers(),
          peerOf('Extra', ...Array.from({ length: 400 }, (_, i) => output(`x${i}`))),
        ]),
      );
      await flush();
      viewport.tell(false);
      await flush();
      expect(activeWatches().size).toBe(0);
      expect(speed().textContent).toBe('…');
      expect(speed().closest('[title]')?.getAttribute('title')).toContain(
        '表示すると値を取得します',
      );
    });

    it('keeps write errors and block reasons ahead of off-screen hints in Workbench', async () => {
      workbench();
      await mountPeers([
        ...samplePeers(),
        peerOf('Extra', ...Array.from({ length: 65 }, (_, i) => output(`x${i}`))),
      ]);
      const offset = rowOf('Engine/engine.offset');
      enterDense(offset, '1e20');
      const viewport = TestBed.inject(Visibility) as unknown as VisibleNow;
      viewport.tell(false);
      await flush();
      expect(denseInput(offset).title).toContain('整数を入れてください');
      pressKey(denseInput(offset), 'Escape');
      expect(denseInput(offset).title).toContain('表示すると値を取得します');
      send(stateEvent(2, { allowed: scenarioRunning }));
      await flush();
      expect(denseInput(offset).title).toContain('シナリオの実行中は書けません');
    });

    it('receives the paused sample after switching to Workbench without a new step', async () => {
      const throttle = input('engine.throttle', { type: 'real', min: 0, max: 100, step: 5 });
      await mount(hello({ peers: [peerOf('Engine', throttle)], state: handedOver() }));
      // At a pause the server only sends an initial frame for each new watch.
      const replied = new Set<number>();
      const answerNewWatches = async () => {
        await flush();
        for (const id of activeWatches()) {
          if (replied.has(id)) continue;
          replied.add(id);
          send({
            type: 'values',
            watch_id: id,
            run_id: '1',
            paused: true,
            sim_ms: 500,
            sim_ns: 500_000_000,
            time_epoch: 1,
            peers: { Engine: { sample_ms: 500, values: { 'engine.throttle': 20 } } },
          });
        }
        await flush();
      };
      await answerNewWatches();
      expect(text('widget-value')).toBe('20');
      await switchView('workbench');
      await answerNewWatches();
      const row = rowOf('Engine/engine.throttle');
      expect(row.querySelector<HTMLInputElement>(tid('dense-slider'))?.value).toBe('20');
      enterDense(row, '50');
      expect(text('dense-unsent')).toBe('未送信（受信値 20）');
      http.expectNone('api/write');
    });

    it('toggles between Standard and Workbench modes and persists mode and S/M/L density in localStorage', async () => {
      await mountPeers(samplePeers());

      click(tid('view-mode-workbench'));
      expect(localStorage.getItem(VIEW_MODE_STORAGE_KEY)).toBe('workbench');
      const wb = q<HTMLElement>(tid('dense-workbench-view'))!;
      expect(wb).not.toBeNull();
      expect(wb.getAttribute('data-density')).toBe('M');
      expect(q(tid('density-M'))?.getAttribute('aria-pressed')).toBe('true');

      for (const density of ['S', 'L']) {
        click(tid(`density-${density}`));
        expect(wb.getAttribute('data-density')).toBe(density);
        expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe(density);
      }

      // Remount picks up persisted workbench mode and L density
      TestBed.resetTestingModule();
      await mountPeers(samplePeers());
      expect(q(tid('view-mode-workbench'))?.getAttribute('aria-pressed')).toBe('true');
      expect(q(tid('dense-workbench-view'))?.getAttribute('data-density')).toBe('L');
    });

    it('renders DI toggle switch, DO LED lamp, AI slider+input+unit, and AO level bar+value+unit and writes changes', async () => {
      workbench();
      await mountPeers(samplePeers());
      await pushValues(100, {
        Engine: {
          'engine.enabled': false,
          'engine.warning': true,
          'engine.demand': 25.5,
          'engine.offset': 12,
          'engine.speed': 3000,
        },
        Body: { 'body.headlamp': false, 'body.voltage': 12.4 },
      });
      const part = (row: HTMLElement, id: string) =>
        row.querySelector<HTMLElement>(tid(id))?.textContent?.trim();

      // DI toggle switch
      const diRow = rowOf('Engine/engine.enabled');
      expect(part(diRow, 'dense-badge')).toBe('DI');
      const diSwitch = diRow.querySelector<HTMLButtonElement>(tid('dense-switch'))!;
      expect(diSwitch.getAttribute('role')).toBe('switch');
      expect(diSwitch.getAttribute('aria-checked')).toBe('false');
      expect(part(diRow, 'dense-value')).toBe('OFF');
      diSwitch.click();
      TestBed.tick();
      const diWrite = http.expectOne('api/write');
      expect(diWrite.request.body).toEqual(writeBody({ Engine: { 'engine.enabled': true } }));
      diWrite.flush({ run_id: '1', operation: 1 });
      TestBed.tick();
      expect(diSwitch.getAttribute('aria-checked')).toBe('true');
      expect(part(diRow, 'dense-value')).toBe('ON');

      // DO LED lamp (on and off)
      const doRow = rowOf('Engine/engine.warning');
      expect(part(doRow, 'dense-badge')).toBe('DO');
      expect(doRow.querySelector(tid('dense-led'))?.getAttribute('data-on')).toBe('true');
      expect(part(doRow, 'dense-value')).toBe('ON');
      const offLedRow = rowOf('Body/body.headlamp');
      expect(offLedRow.querySelector(tid('dense-led'))?.getAttribute('data-on')).toBe('false');
      expect(part(offLedRow, 'dense-value')).toBe('OFF');

      // AI ranged numeric input: mini slider + spin-button-free input + unit
      const aiRanged = rowOf('Engine/engine.demand');
      expect(part(aiRanged, 'dense-badge')).toBe('AI');
      expect(aiRanged.querySelector(tid('dense-slider'))).not.toBeNull();
      const aiInput = denseInput(aiRanged);
      expect(aiInput.type).toBe('text');
      expect(aiInput.getAttribute('inputmode')).toBe('decimal');
      expect(aiInput.value).toBe('25.5');
      expect(part(aiRanged, 'dense-unit')).toBe('%');

      // Out-of-range numeric entry shows validation error and does not send HTTP write
      enterDense(aiRanged, '999');
      expect(aiRanged.querySelector(tid('dense-error'))?.textContent).toContain('100');
      http.expectNone('api/write');

      // Valid numeric entry sends write
      enterDense(aiRanged, '62.5');
      const aiWrite = http.expectOne('api/write');
      expect(aiWrite.request.body).toEqual(writeBody({ Engine: { 'engine.demand': 62.5 } }));
      aiWrite.flush({ run_id: '1', operation: 2 });

      // AI unbounded numeric input: no slider, has input + unit
      const aiUnbounded = rowOf('Engine/engine.offset');
      expect(aiUnbounded.querySelector(tid('dense-slider'))).toBeNull();
      expect(aiUnbounded.querySelector(tid('dense-number-input'))).not.toBeNull();
      expect(part(aiUnbounded, 'dense-unit')).toBe('ms');

      // AO ranged numeric output: level bar + value + unit
      const aoRanged = rowOf('Engine/engine.speed');
      expect(part(aoRanged, 'dense-badge')).toBe('AO');
      expect(aoRanged.querySelector<HTMLElement>('.level-fill')!.style.inlineSize).toBe('50%');
      expect(part(aoRanged, 'dense-value')).toBe('3000');
      expect(part(aoRanged, 'dense-unit')).toBe('rpm');

      // AO unbounded numeric output: no level bar, has value + unit
      const aoUnbounded = rowOf('Body/body.voltage');
      expect(aoUnbounded.querySelector(tid('dense-level-bar'))).toBeNull();
      expect(part(aoUnbounded, 'dense-value')).toBe('12.40');
      expect(part(aoUnbounded, 'dense-unit')).toBe('V');
    });

    it('supports All / Input / Output / Pinned / Changed filter chips alongside ECU pills and search', async () => {
      workbench();
      await mountPeers(samplePeers());
      await pushValues(100, idleValues);

      // Total non-connection variables = 7 (3 inputs, 4 outputs)
      expect(denseKeys()).toHaveLength(7);
      click(tid('workbench-filter-input'));
      expect(denseKeys()).toHaveLength(3);
      click(tid('workbench-filter-output'));
      expect(denseKeys()).toHaveLength(4);

      // Pin Body/body.voltage and switch to Pinned filter
      click(`[data-variable="Body/body.voltage"] ${tid('dense-pin')}`);
      expect(JSON.parse(localStorage.getItem(PINS_STORAGE_KEY) ?? '[]')).toEqual([
        'Body/body.voltage',
      ]);
      click(tid('workbench-filter-pinned'));
      expect(denseKeys()).toEqual(['Body/body.voltage']);

      // Back to All, then mutate Engine/engine.speed from 1000 -> 2500
      click(tid('workbench-filter-all'));
      await flush(0); // Let the re-created rows register their watches before replying.
      await pushValues(200, {
        ...idleValues,
        Engine: { ...idleValues.Engine, 'engine.speed': 2500 },
      });
      click(tid('workbench-filter-changed'));
      expect(denseKeys()).toEqual(['Engine/engine.speed']);

      // Combine with ECU pill: selecting Body yields empty state under Changed filter
      click(`${tid('ecu-pill')}[data-ecu="Body"]`);
      expect(denseKeys()).toHaveLength(0);
      expect(q(tid('workbench-empty'))).not.toBeNull();
    });

    it('renders 400 variables smoothly without inner scrollbars or ellipsis truncation', async () => {
      workbench();
      const kinds: ((n: string) => VariableInfo)[] = [
        (n) => input(`very_long_digital_input_channel_identifier_${n}`),
        (n) => output(`digital_output_lamp_status_${n}`, { type: 'bool' }),
        (n) => input(`analog_input_setpoint_${n}`, { type: 'real', min: 0, max: 100, unit: '%' }),
        (n) => output(`analog_output_sensor_${n}`, { min: 0, max: 5000, unit: 'mV' }),
      ];
      const make = (prefix: string) =>
        Array.from({ length: 200 }, (_, i) => {
          const v = kinds[i % 4](String(i + 1).padStart(3, '0'));
          return { ...v, name: `${prefix}.${v.name}` };
        });
      await mountPeers([peerOf('Powertrain', ...make('pt')), peerOf('Chassis', ...make('ch'))]);

      const rows = qAll<HTMLElement>('app-dense-variable-row');
      expect(rows).toHaveLength(400);

      // No inner scrollbar on workbench view or grids
      for (const box of [
        q<HTMLElement>(tid('dense-workbench-view'))!,
        ...qAll<HTMLElement>(tid('workbench-grid')),
      ]) {
        expect(['auto', 'scroll']).not.toContain(getComputedStyle(box).overflowY);
      }

      // Signal name wraps naturally without ellipsis truncation
      const nameStyle = getComputedStyle(rows[0].querySelector<HTMLElement>(tid('dense-name'))!);
      expect(nameStyle.overflowWrap).toBe('anywhere');
      expect(nameStyle.textOverflow).not.toBe('ellipsis');

      // ECU pill isolates 200 variables cleanly
      click(`${tid('ecu-pill')}[data-ecu="Chassis"]`);
      expect(qAll('app-dense-variable-row')).toHaveLength(200);
    });

    it('inserts <wbr> break opportunities after dots and underscores in long signal names', async () => {
      await mountPeers([
        peerOf(
          'node0',
          output('j1939.J1939_CAN.transport_aborts_received', { type: 'int' }),
          output('node0.address_state', { type: 'string' }),
        ),
      ]);
      click(tid('view-mode-workbench'));

      const nameEls = qAll<HTMLElement>(tid('dense-name'));
      expect(nameEls.map((e) => e.textContent)).toEqual([
        'j1939.J1939_CAN.transport_aborts_received',
        'node0.address_state',
      ]);
      expect(nameEls.map((e) => e.querySelectorAll('wbr').length)).toEqual([5, 2]);
      expect(getComputedStyle(nameEls[0]).overflowWrap).toBe('anywhere');
    });

    it('clears changed-from-initial state on server restart with same run_id but preserves it across same-instance reconnect (B1)', async () => {
      workbench();
      const peers = samplePeers();
      await mountPeers(peers);
      const speedChanged = () =>
        q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed');
      const reconnect = async (message: Rec) => {
        fake.last().close(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        fake.last().open();
        send(message);
        send(synced());
        await flush();
      };

      await pushValues(100, idleValues);
      await pushValues(200, { Engine: { 'engine.speed': 2500 } });
      expect(speedChanged()).toBe('true');

      // Same-instance WebSocket reconnect with run_id '1': changed state must survive
      await reconnect(hello({ peers, session: { last_t_ms: 200 } }));
      expect(speedChanged()).toBe('true');

      // New server instance ('inst-2') restarting with the same run_id '1': must reset baseline & changed state
      streamSeq = 1;
      await reconnect(
        hello({
          instance: 'inst-2',
          peers,
          session: { launcher: { ...RUNNING_LAUNCHER, pid: 2 } },
        }),
      );
      expect(speedChanged()).toBeNull();

      // First reading on inst-2 becomes the fresh baseline (not flagged changed)
      await pushValues(100, { Engine: { 'engine.speed': 2500 } });
      expect(speedChanged()).toBeNull();
    });

    it('keeps pre-baseline written variables marked changed when first reading arrives with written value (B2)', async () => {
      workbench();
      await mountPeers(samplePeers());

      // No initial reading has arrived yet; user writes engine.enabled = true
      const diRow = rowOf('Engine/engine.enabled');
      diRow.querySelector<HTMLButtonElement>(tid('dense-switch'))!.click();
      TestBed.tick();
      http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
      TestBed.tick();
      expect(diRow.getAttribute('data-changed')).toBe('true');

      // Operation settles as applied, and first watch reading arrives with the written value `true`
      send({
        type: 'operation',
        run_id: '1',
        operation: {
          seq: 1,
          kind: 'write',
          status: 'applied',
          applied_at_ms: 0,
          message: null,
          peers: [{ name: 'Engine', status: 'applied', code: null, message: null }],
        },
      });
      await pushValues(0, { Engine: { 'engine.enabled': true, 'engine.speed': 0 } });

      // Must remain marked changed rather than storing the written value as baseline
      expect(diRow.getAttribute('data-changed')).toBe('true');
      expect(rowOf('Engine/engine.speed').getAttribute('data-changed')).toBeNull();
    });

    it('resets stale numeric draft when blocked or run ends, ignores IME Enter, and clears local error on Escape (B3, B4, B5)', async () => {
      workbench();
      await mountPeers(samplePeers());
      await pushValues(100, { Engine: { 'engine.demand': 25.5 } });

      const aiRow = rowOf('Engine/engine.demand');
      const aiInput = denseInput(aiRow);
      const errorText = () => aiRow.querySelector(tid('dense-error'))?.textContent;
      expect(aiInput.value).toBe('25.5');

      // B4: IME composing Enter must NOT submit a write
      typeInto(aiInput, '50');
      const composingEnter = pressKey(aiInput, 'Enter', { isComposing: true });
      expect(composingEnter.defaultPrevented).toBe(false);
      http.expectNone('api/write');

      // B5: Out-of-range entry sets local error; Escape reverts draft AND clears error + data-error
      enterDense(aiRow, '999');
      expect(aiRow.getAttribute('data-error')).toBe('true');
      expect(errorText()).toContain('100');
      http.expectNone('api/write');

      pressKey(aiInput, 'Escape');
      expect(aiInput.value).toBe('25.5');
      expect(aiRow.getAttribute('data-error')).toBeNull();
      expect(errorText()).toBeUndefined();

      // B3 + B5: Uncommitted draft and validation error both clear when row becomes blocked
      enterDense(aiRow, '999');
      expect(aiRow.getAttribute('data-error')).toBe('true');
      expect(aiInput.value).toBe('999');

      send(stateEvent(2, { pacing: 'not-paced', scenario: true, allowed: scenarioRunning }, 200));
      await flush();
      expect(aiInput.disabled).toBe(true);
      expect(aiInput.value).toBe('25.5');
      expect(aiRow.getAttribute('data-error')).toBeNull();
      expect(errorText()).toBeUndefined();
    });

    it('keeps connection-only participant ECUs visible in Workbench mode with their bus toggle (B6)', async () => {
      workbench();
      await mountPeers([
        peerOf('Gateway', input('ecu.connected')),
        peerOf('Body', output('body.headlamp', { type: 'bool' })),
      ]);

      expect(wbSections()).toEqual(['Gateway', 'Body']);
      expect(q(`${tid('bus-connection')}[data-variable="Gateway/ecu.connected"]`)).not.toBeNull();

      // Input keeps Gateway visible with its bus toggle; Output hides Gateway and shows Body
      click(tid('workbench-filter-input'));
      expect(wbSections()).toEqual(['Gateway']);
      click(tid('workbench-filter-output'));
      expect(wbSections()).toEqual(['Body']);
    });

    it('does not mark a variable changed when a pre-baseline write is refused (B8)', async () => {
      workbench();
      await mountPeers([peerOf('Engine', input('engine.demand', { type: 'real' }))]);

      const demandRow = rowOf('Engine/engine.demand');
      enterDense(demandRow, '50');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'not-writable', message: 'refused' } },
          { status: 409, statusText: 'Conflict' },
        );
      await flush(0);

      await pushValues(0, { Engine: { 'engine.demand': 0 } });
      expect(demandRow.getAttribute('data-changed')).toBeNull();
      expect(q(tid('workbench-filter-changed'))!.textContent).toContain('0');
    });

    it('propagates DenseVariableRow validation errors through shared VariableBinder, rejects unsafe integers, and avoids zombie errors after block', async () => {
      workbench();
      await mountPeers(samplePeers());
      await pushValues(100, { Engine: { 'engine.demand': 25.5, 'engine.offset': 10 } });

      const offset = () => rowOf('Engine/engine.offset');
      const offsetError = () => offset().getAttribute('data-error');
      const widgetError = () => offset().querySelector(tid('widget-error'))?.textContent?.trim();
      const reshuffle = () => {
        click(tid('workbench-filter-output'));
        click(tid('workbench-filter-all'));
      };

      // Unsafe integer on integer variable is rejected locally and propagates via VariableBinder
      enterDense(offset(), '1e20');
      expect(offsetError()).toBe('true');
      expect(offset().querySelector(tid('dense-error'))?.textContent).toContain(
        '整数を入れてください',
      );
      http.expectNone('api/write');

      // Switching to Standard view exposes the exact same shared VariableBinder invalid status
      await switchView('standard');
      expect(offset().getAttribute('data-write')).toBe('invalid');
      expect(widgetError()).toContain('整数を入れてください');

      // Back in Workbench: Escape clears the shared invalid status so neither remount nor Standard view resurrects it
      await switchView('workbench');
      expect(offsetError()).toBe('true');
      pressKey(denseInput(offset()), 'Escape');
      expect(offsetError()).toBeNull();
      expect(offset().querySelector(tid('dense-error'))).toBeNull();

      // Unmount and remount via Workbench filter toggle (Output -> All) must not resurrect dismissed error
      reshuffle();
      expect(offsetError()).toBeNull();

      // Switching to Standard view after Escape also sees cleared shared VariableBinder status
      await switchView('standard');
      expect(offset().getAttribute('data-write')).toBe('idle');
      expect(widgetError()).toBe('');

      // Return to Workbench and re-submit invalid unsafe integer
      await switchView('workbench');
      const invalidRow = offset();
      enterDense(invalidRow, '9007199254740992');
      expect(invalidRow.getAttribute('data-error')).toBe('true');

      // Blocking clears shared invalid error uniformly via bindVariable(); unblocking + filter remount must not resurrect it
      send(stateEvent(2, { pacing: 'not-paced', scenario: true, allowed: scenarioRunning }, 200));
      await flush();
      expect(invalidRow.getAttribute('data-error')).toBeNull();
      send(
        stateEvent(3, {
          paused: true,
          paused_at_ms: 300,
          paused_at_ns: 300_000_000,
          time_epoch: 1,
          speed: 1,
          scenario: true,
          handed_over: true,
          scenario_over_at_ms: 300,
        }),
      );
      await flush();
      expect(invalidRow.getAttribute('data-error')).toBeNull();

      reshuffle();
      const unblocked = offset();
      expect(unblocked.getAttribute('data-error')).toBeNull();

      // Uncommitted draft survives an unrelated same-run variables broadcast
      typeInto(denseInput(unblocked), '－５');
      TestBed.tick();
      send(variablesMessage(samplePeers().map((p) => ({ ...p, connected: p.name !== 'Body' }))));
      await flush();
      expect(denseInput(unblocked).value).toBe('－５');

      // Full-width signed integer is normalized and retained at the handover pause.
      pressKey(denseInput(unblocked), 'Enter');
      TestBed.tick();
      http.expectNone('api/write');
      expect(denseInput(unblocked).value).toBe('-5');
      expect(unblocked.querySelector(tid('dense-unsent'))?.textContent).toContain('未送信');
    });

    it('clears stale invalid errors while unmounted via ECU pill switch or Workbench filter across schema changes and block/unblock (Z1a/Z1b/Z1c)', async () => {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'standard');
      await mountPeers(samplePeers());
      await renderDefers();

      const offset = () => rowOf('Engine/engine.offset');
      const widgetError = () => offset().querySelector(tid('widget-error'))?.textContent?.trim();
      const submitStandard = (value: string) => {
        const control = offset().querySelector<HTMLInputElement>(tid('widget-control'))!;
        typeInto(control, value);
        control.form!.requestSubmit();
        TestBed.tick();
      };
      const pill = async (ecu: string) => {
        click(`${tid('ecu-pill')}[data-ecu="${ecu}"]`);
        await renderDefers();
      };
      const blockThenUnblock = async (seq: number) => {
        send(stateEvent(seq, { speed: 1, allowed: scenarioRunning }));
        await flush();
        send(stateEvent(seq + 1, { speed: 1 }));
        await flush();
      };

      // Z1a: Standard NumberWidget unmounted via ECU pill (Engine -> Body -> Engine) across mid-run max change
      submitStandard('1e20');
      expect(widgetError()).toContain('整数を入れてください');
      await pill('Body');
      expect(q('[data-variable="Engine/engine.offset"]')).toBeNull();

      // Update Engine/engine.offset editable schema (max: null -> 500) while unmounted
      send(
        variablesMessage(
          samplePeers().map((p) => ({
            ...p,
            variables: p.variables.map((v) =>
              v.name === 'engine.offset' ? { ...v, max: 500 } : v,
            ),
          })),
        ),
      );
      await flush();
      await pill('Engine');
      expect(offset().getAttribute('data-write')).toBe('idle');
      expect(widgetError()).toBe('');

      // Z1b: Standard NumberWidget unmounted via ECU pill across launcher block -> unblock
      submitStandard('999');
      expect(widgetError()).toContain('500 以下にしてください');
      await pill('Body');
      await blockThenUnblock(2);
      await pill('Engine');
      expect(offset().getAttribute('data-write')).toBe('idle');

      // Z1c: DenseVariableRow unmounted via Workbench filter (All -> Output -> All) across launcher block -> unblock
      click(tid('view-mode-workbench'));
      enterDense(offset(), '999');
      expect(offset().getAttribute('data-error')).toBe('true');
      click(tid('workbench-filter-output'));
      expect(q('[data-variable="Engine/engine.offset"]')).toBeNull();
      await blockThenUnblock(4);
      click(tid('workbench-filter-all'));
      expect(offset().getAttribute('data-error')).toBeNull();
    });

    it('orders ECU pills and sections by session.check.participants in both Standard and Workbench views with connection-order fallback', async () => {
      // Connect in scrambled order relative to simulation.yaml declaration order
      await mountPeers(
        [
          peerOf('ExternalProbe', output('probe.v')),
          peerOf('Transmission', output('trans.gear', { type: 'integer' })),
          peerOf('Dashboard', output('dash.rpm')),
          peerOf('Engine', output('engine.speed')),
        ],
        { checkParticipants: ['Engine', 'Transmission', 'Dashboard'] },
      );

      const expectedOrder = ['Engine', 'Transmission', 'Dashboard', 'ExternalProbe'];
      expect(textOf(tid('ecu-pill'))).toEqual(expectedOrder);
      expect(sectionTitles()).toEqual(expectedOrder);
      click(tid('view-mode-workbench'));
      expect(wbSections()).toEqual(expectedOrder);
    });

    it('shows matching total and filtered counts between Standard and Workbench including ecu.bus search', async () => {
      const busVars = (net: string) =>
        ['connected', 'tx', 'rx'].map((leaf) => input(`ecu.bus.${net}.${leaf}`, { builtin: true }));
      const connected = () => input('ecu.connected', { builtin: true });
      await mountPeers([
        peerOf('Engine', connected(), ...busVars('PowertrainCAN'), output('engine.speed')),
        peerOf(
          'Transmission',
          connected(),
          ...busVars('PowertrainCAN'),
          ...busVars('BodyCAN'),
          output('trans.gear', { type: 'integer' }),
        ),
      ]);
      const count = () => q(tid('variables-count'))!.textContent?.trim();

      // 2 regular + 2 ecu.connected + 3 busGates = 7 in Standard
      expect(count()).toBe('7 個の変数');

      const filterInput = q<HTMLInputElement>(tid('variables-filter'))!;
      typeInto(filterInput, 'ecu.bus');
      TestBed.tick();
      expect(count()).toBe('7 個中 3 個');

      // Switch to Workbench: exact same filtered count and non-zero ECU badges
      click(tid('view-mode-workbench'));
      expect(count()).toBe('7 個中 3 個');
      expect(textOf('.ecu-count')).toEqual(['1', '2']);
      expect(qAll('app-bus-gates')).toHaveLength(2);

      // Clear search: exact same total count as Standard
      typeInto(filterInput, '');
      TestBed.tick();
      expect(count()).toBe('7 個の変数');
    });

    it('toggles built-in monitoring variables in Workbench via the Monitoring variables chip', async () => {
      await mountPeers([
        peerOf(
          'Engine',
          output('engine.speed'),
          builtin('peer.steps'),
          builtin('can.CAN1.frames_sent'),
          builtin('lin.LIN1.frames_sent'),
          builtin('eth.ETH0.frames_received'),
        ),
      ]);
      click(tid('view-mode-workbench'));

      const toggle = q<HTMLButtonElement>(tid('workbench-toggle-monitoring'))!;
      const count = () => q(tid('variables-count'))!.textContent?.trim();
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(toggle.textContent).toContain('4');
      expect(denseKeys()).toEqual(['Engine/engine.speed']);
      expect(count()).toBe('5 個中 1 個');

      toggle.click();
      TestBed.tick();
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(denseKeys()).toHaveLength(5);
      expect(count()).toBe('5 個の変数');

      toggle.click();
      TestBed.tick();
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(denseKeys()).toHaveLength(1);
    });

    it('keeps post-start variables view active even when initial.state reports a stale failed status', async () => {
      await mountPeers([peerOf('Engine', input('engine.enabled'), output('engine.speed'))]);
      send({
        type: 'variables',
        run_id: '1',
        variables: {
          state: 'ready',
          reason: null,
          initial: {
            state: 'failed',
            code: 'connection-changed',
            peer: 'Engine',
            reason: 'Engine reconnected after startup',
          },
          peers: [
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              incarnation: 'inc-Engine',
              connection_id: 1,
              variables: [
                { ...input('engine.enabled'), availability: 'active' },
                { ...output('engine.speed'), availability: 'active' },
              ],
            },
          ],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
      });
      await flush();
      expect(q(tid('variables-count'))!.textContent?.trim()).toBe('2 個の変数');
    });

    it('preserves focused DenseVariableRow input across live value updates while guarding bare-focus blur, Enter, Escape, and IME composition', async () => {
      workbench();
      await mount(
        hello({
          peers: [
            peerOf(
              'Engine',
              input('engine.demand', { type: 'real', min: 0, max: 100, step: 0.5, unit: '%' }),
            ),
          ],
          state: handedOver(),
        }),
      );
      await pushValues(500, { Engine: { 'engine.demand': 20 } });

      const row = rowOf('Engine/engine.demand');
      const field = denseInput(row);
      expect(field.value).toBe('20.0');

      // Bare focus latches displayed text so incoming live updates do not overwrite DOM value.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      TestBed.tick();
      await pushValues(500, { Engine: { 'engine.demand': 70 } });
      expect(field.value).toBe('20.0');

      // Bare-focus blur sends zero writes and refreshes to the live value.
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(field.value).toBe('70.0');
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();
      http.expectNone('api/write');

      // Bare-focus Enter while paused sends zero writes and refreshes to the live value.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      TestBed.tick();
      await pushValues(500, { Engine: { 'engine.demand': 80 } });
      expect(field.value).toBe('70.0');
      pressKey(field, 'Enter');
      expect(field.value).toBe('80.0');
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();
      http.expectNone('api/write');

      // IME composition protects the field from live updates and ignores composing Enter/Escape.
      field.dispatchEvent(new Event('compositionstart'));
      typeInto(field, '50');
      TestBed.tick();
      await pushValues(500, { Engine: { 'engine.demand': 30 } });
      expect(field.value).toBe('50');
      const compEnter = pressKey(field, 'Enter', { isComposing: true });
      expect(compEnter.defaultPrevented).toBe(false);
      expect(field.value).toBe('50');
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();
      pressKey(field, 'Escape', { isComposing: true });
      expect(field.value).toBe('50');

      // Non-composing Escape cancels draft, clears errors, refreshes to live value, and keeps focus protected.
      enterDense(row, '999');
      expect(row.getAttribute('data-error')).toBe('true');
      await pushValues(500, { Engine: { 'engine.demand': 35 } });
      pressKey(field, 'Escape');
      expect(field.value).toBe('35.0');
      expect(row.getAttribute('data-error')).toBeNull();
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();
      await pushValues(500, { Engine: { 'engine.demand': 45 } });
      expect(field.value).toBe('35.0');

      // Editing and blurring commits cleanly while paused (staging the edited value).
      typeInto(field, '62.5');
      TestBed.tick();
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(field.value).toBe('62.5');
      expect(row.querySelector(tid('dense-unsent'))?.textContent).toContain(
        '未送信（受信値 45.0）',
      );
      http.expectNone('api/write');

      // Running: bare-focus Enter sends zero writes and refreshes; edit + blur sends exact write.
      send(stateEvent(2, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 2 }));
      await flush();
      await pushValues(600, { Engine: { 'engine.demand': 15 } });
      expect(field.value).toBe('15.0');

      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      TestBed.tick();
      await pushValues(610, { Engine: { 'engine.demand': 25 } });
      expect(field.value).toBe('15.0');
      pressKey(field, 'Enter');
      expect(field.value).toBe('25.0');
      http.expectNone('api/write');

      typeInto(field, '40');
      TestBed.tick();
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      const req = http.expectOne('api/write');
      expect(req.request.body).toEqual(writeBody({ Engine: { 'engine.demand': 40 } }));
      req.flush({ run_id: '1', operation: 1, all_queued: true });
    });

    it('discards stale DenseVariableRow draft and focus latch across step, peer restart, reconnect, run switch, and block', async () => {
      workbench();
      const demand = input('engine.demand', { type: 'real', min: 0, max: 100, unit: '%' });
      await mount(
        hello({
          peers: [peerOf('Engine', demand)],
          state: handedOver(),
        }),
      );
      await pushValues(500, { Engine: { 'engine.demand': 20 } });

      const row = rowOf('Engine/engine.demand');
      const field = denseInput(row);

      // Step (time_epoch / paused_at_ns change) discards uncommitted draft and focus latch.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '55');
      TestBed.tick();
      send(
        stateEvent(
          2,
          handedOver({ paused_at_ms: 510, paused_at_ns: 510_000_000, time_epoch: 2 }),
          510,
        ),
      );
      await flush();
      await pushValues(510, { Engine: { 'engine.demand': 70 } });
      expect(field.value).toBe('70.00');
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();
      http.expectNone('api/write');

      // Resume to running so writes would fire immediately if a stale draft leaked.
      send(stateEvent(3, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 3 }));
      await flush();

      // Peer restart discards stale draft.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '33');
      TestBed.tick();
      send(
        variablesMessage([
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine-2',
            connection_id: 2,
            variables: [demand],
          },
        ]),
      );
      await flush();
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      http.expectNone('api/write');

      // WebSocket reconnect discards stale draft.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '44');
      TestBed.tick();
      fake.last().close(1006);
      await flush(1_000);
      fake.last().open();
      streamSeq = 1;
      send(
        hello({
          peers: [
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              incarnation: 'inc-Engine-2',
              connection_id: 2,
              variables: [demand],
            },
          ],
        }),
      );
      send(synced('1'));
      await flush();
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      http.expectNone('api/write');

      // Run switch discards stale draft.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '66');
      TestBed.tick();
      send(hello({ peers: [peerOf('Engine', demand)], session: { id: '2' } }));
      send(synced('2'));
      await flush();
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      http.expectNone('api/write');

      // Blocked transition discards stale draft.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '77');
      TestBed.tick();
      send({
        type: 'event',
        run_id: '2',
        event: {
          event: 'state',
          seq: 2,
          t_ms: 200,
          rev: 2,
          ...launcherBody({ allowed: scenarioRunning }),
        },
      });
      await flush();
      expect(field.disabled).toBe(true);
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      http.expectNone('api/write');
    });

    it('keeps focusValue latched across async running write settlement while refreshing on paused discardPending and Step-0 unstage', async () => {
      workbench();
      const demand = input('engine.demand', { type: 'real', min: 0, max: 100, step: 1, unit: '%' });
      await mount(hello({ peers: [peerOf('Engine', demand)] }));
      await pushValues(100, { Engine: { 'engine.demand': 7 } });

      const row = rowOf('Engine/engine.demand');
      const field = denseInput(row);
      expect(field.value).toBe('7');

      // RUNNING: Enter 40 while focused -> async operation:applied settles before new values arrive ->
      // focusValue stays latched at '40' across both stale pre-sample and live ticks.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '40');
      pressKey(field, 'Enter');
      const firstWrite = http.expectOne('api/write');
      expect(firstWrite.request.body).toEqual(writeBody({ Engine: { 'engine.demand': 40 } }));
      firstWrite.flush({ run_id: '1', operation: 1, all_queued: true });
      await flush(0);
      expect(field.value).toBe('40');

      send({
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 110,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      await flush();
      expect(field.value).toBe('40');

      // Subsequent live ticks also keep focusValue latched until edit, blur, Escape, or bare Enter.
      await pushValues(120, { Engine: { 'engine.demand': 41 } });
      expect(field.value).toBe('40');

      // Bare blur after write settlement sends zero writes and refreshes to live value '41'.
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(field.value).toBe('41');
      http.expectNone('api/write');

      // RUNNING write refusal while focused keeps focusValue until blur/Escape, then refreshes cleanly.
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '55');
      pressKey(field, 'Enter');
      const refusedWrite = http.expectOne('api/write');
      refusedWrite.flush(
        { error: { code: 'not-writable', message: 'server refused', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
      await flush(0);
      expect(field.value).toBe('55');
      expect(row.getAttribute('data-error')).toBe('true');
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(field.value).toBe('41');
      http.expectNone('api/write');

      // PAUSED: external ManualInputs.discardPending() resets focusValue and refreshes to live value.
      send(stateEvent(2, handedOver(), 200));
      await flush();
      await pushValues(200, { Engine: { 'engine.demand': 20 } });
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '75');
      pressKey(field, 'Enter');
      expect(field.value).toBe('75');
      expect(row.querySelector(tid('dense-unsent'))?.textContent).toContain('未送信（受信値 20）');

      const manualScreen = TestBed.inject(ManualInputScreen);
      expect(manualScreen.inputs.discardPending()).toBe(true);
      TestBed.tick();
      expect(field.value).toBe('20');
      expect(row.querySelector(tid('dense-unsent'))).toBeNull();

      // Continuous focus after discardPending() (no blur/re-focus): keydown re-latches focusValue
      // so subsequent live updates do not overwrite the active selection.
      expect(document.activeElement).toBe(field);
      pressKey(field, 'a', { ctrlKey: true });
      await pushValues(200, { Engine: { 'engine.demand': 90 } });
      expect(field.value).toBe('20');
      field.blur();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      expect(field.value).toBe('90');

      // Window/tab blur during active edit (blur dispatched while document.activeElement === field)
      // commits without re-latching focusValue, so live updates and 409 fallback values refresh cleanly.
      send(stateEvent(3, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 3 }));
      await flush();
      await pushValues(250, { Engine: { 'engine.demand': 25 } });
      field.focus();
      field.dispatchEvent(new FocusEvent('focus'));
      typeInto(field, '55');
      TestBed.tick();
      expect(document.activeElement).toBe(field);
      // Simulate window/tab blur: blur fires while activeElement remains the input.
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      const tabBlurWrite = http.expectOne('api/write');
      expect(tabBlurWrite.request.body).toEqual(writeBody({ Engine: { 'engine.demand': 55 } }));
      tabBlurWrite.flush({ run_id: '1', operation: 2, all_queued: true });
      await flush(0);
      send({
        type: 'operation',
        run_id: '1',
        seq: 2,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 260,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      await flush();
      await pushValues(270, { Engine: { 'engine.demand': 80 } });
      expect(field.value).toBe('80');

      // Same window/tab blur path when server refuses with 409: refreshes back to live reading.
      typeInto(field, '55');
      TestBed.tick();
      field.dispatchEvent(new FocusEvent('blur'));
      TestBed.tick();
      const tabBlurRefused = http.expectOne('api/write');
      tabBlurRefused.flush(
        { error: { code: 'not-writable', message: 'server refused', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
      await flush(0);
      await pushValues(280, { Engine: { 'engine.demand': 25 } });
      expect(field.value).toBe('25');

      // Collapsed select event (0..0 on empty field after run switch) must never latch focusValue.
      typeInto(field, '66');
      TestBed.tick();
      send(hello({ peers: [peerOf('Engine', demand)], session: { id: '2' } }));
      send(synced('2'));
      await flush();
      expect(field.value).toBe('');
      expect(document.activeElement).toBe(field);
      field.setSelectionRange(0, 0);
      field.dispatchEvent(new Event('select'));
      TestBed.tick();
      for (const watchId of activeWatches()) {
        send({
          type: 'values',
          watch_id: watchId,
          run_id: '2',
          sim_ms: 100,
          paused: false,
          peers: { Engine: { sample_ms: 100, values: { 'engine.demand': 15 } } },
        });
      }
      await flush();
      expect(field.value).toBe('15');

      // Step-0 staging mode: clearing staged parameter while focused resets focusValue and refreshes.
      TestBed.resetTestingModule();
      await mount(idleHello());
      const runCommands = TestBed.inject(RunCommands);
      for (const req of http.match('api/configs')) {
        req.flush({
          root: '/root',
          files: [{ path: 'simulation.yaml', simulation: true, modified: '', size: 10 }],
          truncated: false,
        });
      }
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'simulation.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      runCommands.draft.setFile('simulation.yaml');
      const checked = runCommands.draft.check();
      http.expectOne('api/check').flush(
        checkBody([
          checkParticipant('Engine', [
            {
              name: 'engine.gain',
              type: 'real',
              causality: 'parameter',
              min: 0,
              max: 100,
              step: 1,
            },
          ]),
        ]),
      );
      await checked;
      await flush(0);
      await answerDashboards();
      const paramRow = rowOf('Engine/engine.gain');
      const paramField = denseInput(paramRow);
      paramField.focus();
      paramField.dispatchEvent(new FocusEvent('focus'));
      typeInto(paramField, '42');
      pressKey(paramField, 'Enter');
      expect(paramField.value).toBe('42');
      expect(paramRow.querySelector(tid('dense-staged'))).not.toBeNull();

      TestBed.inject(EcuVariables).clearStagedParameters(['Engine.engine.gain']);
      TestBed.tick();
      expect(paramField.value).toBe('');
      expect(paramRow.querySelector(tid('dense-staged'))).toBeNull();
    });
  });

  describe('waveform history retention toolbar and guards', () => {
    it('displays toolbar count N/32 with LRU tooltip, renders zero per-card pin toggles, clears without re-add loop, and survives Standard <-> Workbench toggle', async () => {
      await mountPeers([
        peerOf(
          'Engine',
          output('engine.speed', { min: 0, max: 6000, unit: 'rpm' }),
          output('engine.temp', { min: -40, max: 150, unit: 'C' }),
        ),
      ]);

      const retention = TestBed.inject(WaveformHistoryRetention);
      expect(retention.retainedCount()).toBe(2);
      expect(qAll(tid('graph-retain-toggle'))).toHaveLength(0);

      const bar = q<HTMLElement>(tid('retained-waveforms-bar'));
      expect(bar).not.toBeNull();
      expect(bar!.title).toContain('32');
      expect(text('retained-waveforms-count')).toBe('保持中: 2/32');

      await pushValues(100, { Engine: { 'engine.speed': 1200, 'engine.temp': 80 } });
      await pushValues(200, { Engine: { 'engine.speed': 1300, 'engine.temp': 81 } });

      // Switching to Workbench mode keeps background retention active and receives new samples.
      click(tid('view-mode-workbench'));
      expect(q(tid('retained-waveforms-bar'))).not.toBeNull();
      expect(text('retained-waveforms-count')).toBe('保持中: 2/32');
      await pushValues(300, { Engine: { 'engine.speed': 1400, 'engine.temp': 82 } });

      // Returning to Standard view restores all 3 points including the off-screen Workbench sample.
      click(tid('view-mode-standard'));
      await renderDefers();
      const speedSvg = rowOf('Engine/engine.speed').querySelector('svg')!;
      expect(speedSvg.getAttribute('data-points')).toBe('3');

      // Clicking Clear drops retainedCount to 0 and hides the bar without re-adding mounted graphs.
      click(tid('retained-waveforms-clear'));
      await flush();
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();
      await pushValues(400, { Engine: { 'engine.speed': 1500, 'engine.temp': 83 } });
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();
    });

    it('hides the retention bar and never registers signals while idle (pre-run check screen)', async () => {
      await mount(idleHello());

      const runCommands = TestBed.inject(RunCommands);
      for (const req of http.match('api/configs')) {
        req.flush({
          root: '/root',
          files: [{ path: 'simulation.yaml', simulation: true, modified: '', size: 10 }],
          truncated: false,
        });
      }
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'simulation.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      runCommands.draft.setFile('simulation.yaml');
      const checked = runCommands.draft.check();
      http
        .expectOne('api/check')
        .flush(
          checkBody([
            checkParticipant('Engine', [
              { name: 'engine.speed', type: 'real', causality: 'output', min: 0, max: 6000 },
            ]),
          ]),
        );
      await checked;
      await flush(0);
      await answerDashboards();

      const retention = TestBed.inject(WaveformHistoryRetention);
      expect(rowOf('Engine/engine.speed').querySelector('svg')).not.toBeNull();
      expect(retention.hasRun()).toBe(false);
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();
      expect(qAll(tid('graph-retain-toggle'))).toHaveLength(0);
    });

    it('preserves the toolbar on an ended Run for the same config, and hides it + blocks cross-config registration when isShowingOtherConfig() is true', async () => {
      const speedVar = output('engine.speed', { min: 0, max: 6000, unit: 'rpm' });
      await mount(
        hello({
          state: {
            phase: 'ended',
            speed: 1,
            stop: { requests: 1, by: 'stop' },
            allowed: { write: refusal('ended', 'run ended') },
          },
          session: {
            file: 'configA.yaml',
            state: 'ended',
            phase: 'ended',
            allowed: {
              start: ok,
              stop: refusal('not-running', 'not running'),
              force: refusal('not-running', 'not running'),
              save: ok,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              findings: [],
              participants: [],
            },
            launcher: { ...RUNNING_LAUNCHER, running: false, process_alive: false, exit_code: 0 },
            variables: variablesMessage(
              [{ ...peerOf('Engine', speedVar), connected: false }],
              'ended',
            ).variables,
          },
        }),
      );

      const retention = TestBed.inject(WaveformHistoryRetention);
      expect(retention.hasRun()).toBe(true);
      expect(retention.retainedCount()).toBe(1);
      expect(text('retained-waveforms-count')).toBe('保持中: 1/32');

      // Switch to Config B while ended Run on Config A remains active in session.
      const runCommands = TestBed.inject(RunCommands);
      for (const req of http.match('api/configs')) {
        req.flush({
          root: '/root',
          files: [
            { path: 'configA.yaml', simulation: true, modified: '', size: 10 },
            { path: 'configB.yaml', simulation: true, modified: '', size: 10 },
          ],
          truncated: false,
        });
      }
      await flush(0);
      runCommands.draft.setFile('configB.yaml');
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'configB.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      const checked = runCommands.draft.check();
      const configBCheck = checkBody([
        checkParticipant('Engine', [
          { name: 'engine.speed', type: 'real', causality: 'output', min: 0, max: 6000 },
        ]),
        checkParticipant('Motor', [
          { name: 'motor.rpm', type: 'real', causality: 'output', min: 0, max: 8000 },
        ]),
      ]);
      http.expectOne('api/check').flush({
        check: { ...configBCheck.check, file: 'configB.yaml' },
      });
      await checked;
      await flush(0);
      await answerDashboards();

      expect(TestBed.inject(EcuVariables).isShowingOtherConfig()).toBe(true);
      expect(rowOf('Motor/motor.rpm').querySelector('svg')).not.toBeNull();
      // Toolbar must be hidden and Motor/motor.rpm must NOT be registered into ended Config A's Run.
      expect(q(tid('retained-waveforms-bar'))).toBeNull();
      expect(retention.retainedCount()).toBe(1);
      expect(retention.isRetained({ peer: 'Motor', name: 'motor.rpm' })).toBe(false);

      // Switching back to Config A restores Config A's retention bar.
      runCommands.draft.setFile('configA.yaml');
      await flush(0);
      for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
        if (!req.cancelled) {
          req.flush({
            file: 'configA.yaml',
            directory: 'scenarios',
            found: true,
            scenarios: [],
            truncated: false,
          });
        }
      }
      await answerDashboards();
      expect(TestBed.inject(EcuVariables).isShowingOtherConfig()).toBe(false);
      expect(q(tid('retained-waveforms-bar'))).not.toBeNull();
      expect(text('retained-waveforms-count')).toBe('保持中: 1/32');
    });

    it('keeps retainedCount at 0 after clear across variables updates, search filtering, ECU pill selection, and Run ending', async () => {
      const peers = [
        peerOf(
          'Engine',
          output('engine.speed', { min: 0, max: 6000, unit: 'rpm' }),
          output('engine.temp', { min: -40, max: 150, unit: 'C' }),
        ),
        peerOf('Body', input('body.headlamp')),
      ];
      await mountPeers(peers);

      const retention = TestBed.inject(WaveformHistoryRetention);
      expect(retention.retainedCount()).toBe(2);

      // Click toolbar Clear.
      click(tid('retained-waveforms-clear'));
      await flush();
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();

      // Routine variables WS update must not re-retain mounted graphs.
      send(variablesMessage(peers));
      await flush();
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();

      // Typing a search filter that keeps both Engine graphs mounted must not re-retain them.
      const filterInput = q<HTMLInputElement>(tid('variables-filter'))!;
      typeInto(filterInput, 'engine.');
      TestBed.tick();
      expect(rowOf('Engine/engine.speed').querySelector('svg')).not.toBeNull();
      expect(rowOf('Engine/engine.temp').querySelector('svg')).not.toBeNull();
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();

      // Clicking the Engine ECU pill while keeping both Engine graphs mounted must not re-retain them.
      click('[data-testid="ecu-pill"][data-ecu="Engine"]');
      expect(rowOf('Engine/engine.speed').querySelector('svg')).not.toBeNull();
      expect(rowOf('Engine/engine.temp').querySelector('svg')).not.toBeNull();
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();

      // Transitioning Run to ended must keep retainedCount at 0.
      const endedPeers = peers.map((p) => ({ ...p, connected: false }));
      send({
        type: 'session',
        session: {
          ...hello({ peers: endedPeers }).session,
          state: 'ended',
          phase: 'ended',
          launcher_state: null,
          result: {
            result: 'stopped',
            end: 'stopped',
            ok: true,
            message: 'stopped',
            findings: [],
            participants: [],
          },
          launcher: { ...RUNNING_LAUNCHER, running: false, process_alive: false, exit_code: 0 },
          variables: variablesMessage(endedPeers, 'ended').variables,
        },
      });
      send(variablesMessage(endedPeers, 'ended'));
      await flush();
      expect(retention.hasRun()).toBe(true);
      expect(retention.retainedCount()).toBe(0);
      expect(q(tid('retained-waveforms-bar'))).toBeNull();
    });

    it('gates retention on raw viewport visibility in 33..64 eager-watch catalogs without evicting top graphs or breaking eager watch', async () => {
      const observers = new Map<Element, (visible: boolean) => void>();
      const viewport: Pick<Visibility, 'observe'> = {
        observe(element: Element, listener: (visible: boolean) => void) {
          observers.set(element, listener);
          return () => {
            observers.delete(element);
          };
        },
      };
      const setViewportVisible = (variableKey: string, shown: boolean) => {
        for (const [hostEl, listener] of observers) {
          if (hostEl.querySelector(`[data-variable="${variableKey}"]`)) {
            listener(shown);
            return;
          }
        }
        throw new Error(`No observed graph widget for ${variableKey}`);
      };

      const fortyOutputs = Array.from({ length: 40 }, (_, i) =>
        output(`sig.val_${String(i).padStart(2, '0')}`, { min: 0, max: 5000, unit: 'rpm' }),
      );
      await mount(hello({ peers: [peerOf('Engine', ...fortyOutputs)] }), noDashboard, viewport);

      const retention = TestBed.inject(WaveformHistoryRetention);
      expect(fixture.componentInstance.watchAll()).toBe(true);

      // Report only 00..07 in viewport and 08..39 below the fold.
      for (let i = 0; i < 40; i++) {
        setViewportVisible(`Engine/sig.val_${String(i).padStart(2, '0')}`, i < 8);
      }
      TestBed.tick();

      expect(retention.retainedCount()).toBe(8);
      for (let i = 0; i < 8; i++) {
        expect(
          retention.isRetained({ peer: 'Engine', name: `sig.val_${String(i).padStart(2, '0')}` }),
        ).toBe(true);
      }
      for (let i = 8; i < 40; i++) {
        expect(
          retention.isRetained({ peer: 'Engine', name: `sig.val_${String(i).padStart(2, '0')}` }),
        ).toBe(false);
      }

      // Eager watch remains active for below-the-fold graphs (sig.val_39 still receives live readings).
      await pushValues(100, { Engine: { 'sig.val_39': 1234 } });
      expect(rowOf('Engine/sig.val_39').querySelector(tid('widget-value'))?.textContent).toContain(
        '1234',
      );
      expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_39' })).toBe(false);
      expect(retention.retainedCount()).toBe(8);

      // Scroll 00..07 out and 08..39 in (evicting 00 past the 32 cap), then scroll 00 back in: 00 is re-retained.
      for (let i = 0; i < 8; i++) {
        setViewportVisible(`Engine/sig.val_${String(i).padStart(2, '0')}`, false);
      }
      for (let i = 8; i < 40; i++) {
        setViewportVisible(`Engine/sig.val_${String(i).padStart(2, '0')}`, true);
      }
      TestBed.tick();
      expect(retention.retainedCount()).toBe(32);
      expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_00' })).toBe(false);

      setViewportVisible('Engine/sig.val_00', true);
      TestBed.tick();
      expect(retention.retainedCount()).toBe(32);
      expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_00' })).toBe(true);
    });

    describe('saved dashboard loading and retention preservation', () => {
      const totalVars = 72;
      const savedStart = 40;
      const savedCount = 32;
      const nameOf = (i: number) => `sig.val_${String(i).padStart(2, '0')}`;
      const makeAllVars = () =>
        Array.from({ length: totalVars }, (_, i) =>
          output(nameOf(i), { min: 0, max: 5000, unit: 'rpm' }),
        );
      const savedRefs = Array.from({ length: savedCount }, (_, k) => ({
        peer: 'Engine',
        name: nameOf(savedStart + k),
      }));
      const provisionalRefs = Array.from({ length: savedCount }, (_, k) => ({
        peer: 'Engine',
        name: nameOf(k),
      }));
      const makeSavedDashboard = (file = 'simulation.yaml', title = 'Saved 32 Waveforms') => ({
        file,
        path: `${file.replace(/\.yaml$/, '')}.dashboard.yaml`,
        found: true,
        errors: [],
        dashboard: {
          title,
          panels: [],
          sections: [
            {
              title: 'Saved Waveforms',
              collapsed: false,
              items: savedRefs.map((variable) => ({
                variable,
                widget: 'graph',
                label: null,
                options: {},
              })),
            },
            {
              title: 'Remaining Engine',
              collapsed: true,
              items: [{ auto: 'Engine' }],
            },
          ],
        },
      });
      const buildValues = (offset: number, zeroFirst: boolean) => {
        const values: Record<string, number> = {};
        for (let i = 0; i < totalVars; i++) {
          values[nameOf(i)] = i === savedStart && zeroFirst ? 0 : (i - savedStart) * 10 + offset;
        }
        return values;
      };
      const pushProvenanceSample = async (
        sampleMs: number,
        values: Record<string, number>,
        opts: { connectionId?: number; runId?: string; paused?: boolean } = {},
      ) => {
        const connectionId = opts.connectionId ?? 1;
        const runId = opts.runId ?? '1';
        const paused = opts.paused ?? false;
        for (const watchId of activeWatches()) {
          send({
            type: 'values',
            watch_id: watchId,
            run_id: runId,
            sim_ms: sampleMs,
            sim_ns: sampleMs * 1_000_000,
            paused,
            peers: {
              Engine: {
                sample_ms: sampleMs,
                sample_ns: sampleMs * 1_000_000,
                sample_connection_id: connectionId,
                values,
              },
            },
          });
        }
        await flush();
      };
      const sendPeerState = async (
        allVars: VariableInfo[],
        opts: {
          connected: boolean;
          connectionId: number;
          incarnation: string;
          availability: 'active' | 'inactive';
          state?: string;
          runId?: string;
        },
      ) => {
        send({
          type: 'variables',
          run_id: opts.runId ?? '1',
          variables: {
            state: opts.state ?? 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: opts.connected,
                step0_eligible: true,
                incarnation: opts.incarnation,
                connection_id: opts.connectionId,
                variables: allVars.map((v) => ({ ...v, availability: opts.availability })),
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
          },
        });
        await flush();
      };
      const createTopViewport = (limit = 32) => {
        let count = 0;
        const observers = new Map<Element, (visible: boolean) => void>();
        return {
          reset: () => {
            count = 0;
            observers.clear();
          },
          setVisible: (variableKey: string, shown: boolean) => {
            for (const [hostEl, listener] of observers) {
              if (hostEl.querySelector(`[data-variable="${variableKey}"]`)) {
                listener(shown);
                return;
              }
            }
            throw new Error(`No observed graph widget for ${variableKey}`);
          },
          visibility: {
            observe(element: Element, listener: (visible: boolean) => void) {
              if (!element.matches('app-graph-widget')) {
                listener(true);
                return () => undefined;
              }
              observers.set(element, listener);
              const isVisible = count < limit;
              count += 1;
              listener(isVisible);
              return () => {
                observers.delete(element);
              };
            },
          } satisfies Pick<Visibility, 'observe'>,
        };
      };
      /** Records exact history snapshots via a short-lived watch opened only after settle. */
      const readAllSavedHistories = () => {
        const client = TestBed.inject(GUI_CLIENT);
        const inspect = client.variables.watch(savedRefs, { history: 600 });
        try {
          return Object.fromEntries(savedRefs.map((ref) => [ref.name, inspect.history(ref)]));
        } finally {
          inspect.close();
        }
      };
      const sentWatchMessagesSince = (index: number) =>
        (fake.last().sent as Rec[])
          .slice(index)
          .filter((m) => m['type'] === 'watch' || m['type'] === 'unwatch');

      it('preserves all 32 retained series and gap boundaries across Running, Paused, and Ended remounts while GET api/dashboard is delayed >=300ms', async () => {
        const allVars = makeAllVars();
        const savedDashboard = makeSavedDashboard();
        const viewport = createTopViewport(32);

        await mount(
          hello({ peers: [peerOf('Engine', ...allVars)] }),
          savedDashboard,
          viewport.visibility,
        );

        const retention = TestBed.inject(WaveformHistoryRetention);
        const client = TestBed.inject(GUI_CLIENT);
        expect(fixture.componentInstance.watchAll()).toBe(false);
        expect(retention.retainedCount()).toBe(32);
        for (const ref of savedRefs) {
          expect(retention.isRetained(ref)).toBe(true);
        }

        // Deterministic samples: exact 0, equal-value restart after peer disconnect, and unavailable gap.
        const v100 = buildValues(0, true);
        const v200 = buildValues(5, true);
        const v400 = buildValues(5, true);
        const v600 = buildValues(15, false);
        const v700 = buildValues(25, false);

        await pushProvenanceSample(100, v100, { connectionId: 1 });
        await pushProvenanceSample(200, v200, { connectionId: 1 });
        await sendPeerState(allVars, {
          connected: false,
          connectionId: 0,
          incarnation: 'inc-Engine',
          availability: 'active',
        });
        await sendPeerState(allVars, {
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
          availability: 'active',
        });
        await pushProvenanceSample(400, v400, { connectionId: 2 });
        await sendPeerState(allVars, {
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
          availability: 'inactive',
        });
        await sendPeerState(allVars, {
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
          availability: 'active',
        });
        await pushProvenanceSample(600, v600, { connectionId: 2 });

        // 1. RUNNING round-trip (Variables -> Run -> Variables) with >=300ms delayed dashboard fetch.
        fixture.destroy();
        TestBed.tick();
        await pushProvenanceSample(700, v700, { connectionId: 2 });

        const sentBeforePending = fake.last().sent.length;
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const runningReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));

        await flush(350);
        await renderDefers();

        // Pending state: Standard dashboard is gated, zero provisional keys enter retention,
        // zero original positive history demands drop, toolbar & filters remain usable, and
        // misleading "no matches" text is suppressed.
        expect(q('app-dashboard-view')).toBeNull();
        expect(q(tid('retained-waveforms-bar'))).not.toBeNull();
        expect(text('retained-waveforms-count')).toBe('保持中: 32/32');
        const filterInput = q<HTMLInputElement>(tid('variables-filter'))!;
        typeInto(filterInput, 'no-such-variable-name');
        TestBed.tick();
        expect(q(tid('variables-none-match'))).toBeNull();
        typeInto(filterInput, '');
        TestBed.tick();

        // Workbench mode remains operable while dashboard fetch is pending.
        click(tid('view-mode-workbench'));
        expect(q(tid('dense-workbench-view'))).not.toBeNull();
        click(tid('view-mode-standard'));
        expect(q('app-dashboard-view')).toBeNull();

        expect(sentWatchMessagesSince(sentBeforePending)).toEqual([]);
        expect(retention.retainedCount()).toBe(32);
        for (const ref of provisionalRefs) {
          expect(
            retention.isRetained(ref),
            `provisional ${ref.name} must not enter retention`,
          ).toBe(false);
        }
        for (const ref of savedRefs) {
          expect(retention.isRetained(ref), `original ${ref.name} must remain retained`).toBe(true);
        }

        // Complete delayed dashboard fetch.
        runningReq.flush(savedDashboard);
        await flush(0);
        await renderDefers();

        const runningHistories = readAllSavedHistories();
        for (const ref of savedRefs) {
          expect(retention.isRetained(ref)).toBe(true);
          expect(runningHistories[ref.name]).toEqual([
            { sampleMs: 100, value: v100[ref.name] },
            { sampleMs: 200, value: v200[ref.name] },
            {
              sampleMs: 400,
              value: v400[ref.name],
              gapBefore: true,
              gapKind: 'peer-change',
            },
            {
              sampleMs: 600,
              value: v600[ref.name],
              gapBefore: true,
              gapKind: 'unavailable',
            },
            { sampleMs: 700, value: v700[ref.name] },
          ]);
          const svg = rowOf(`Engine/${ref.name}`).querySelector('svg')!;
          expect(svg.getAttribute('data-points')).toBe('5');
          expect(svg.getAttribute('data-segments')).toBe('3');
          expect(svg.getAttribute('data-gaps')).toBe('2');
        }
        for (const ref of provisionalRefs) {
          expect(retention.isRetained(ref)).toBe(false);
        }

        // 2. PAUSED round-trip: paused_at_ns + time_epoch unchanged, exact 32-series equality.
        send(
          stateEvent(
            2,
            {
              paused: true,
              paused_at_ms: 700,
              paused_at_ns: 700_000_000,
              time_epoch: 7,
              pacing: 'not-paced',
              allowed: pausedAllowed(),
            },
            700,
          ),
        );
        await flush();
        expect(client.session.session.get()?.launcherState?.paused_at_ns).toBe(700_000_000n);
        expect(client.session.session.get()?.launcherState?.time_epoch).toBe(7);

        fixture.destroy();
        TestBed.tick();
        const sentBeforePaused = fake.last().sent.length;
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const pausedReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        await flush(350);
        await renderDefers();
        expect(q('app-dashboard-view')).toBeNull();
        expect(sentWatchMessagesSince(sentBeforePaused)).toEqual([]);

        pausedReq.flush(savedDashboard);
        await flush(0);
        await renderDefers();

        expect(client.session.session.get()?.launcherState?.paused_at_ns).toBe(700_000_000n);
        expect(client.session.session.get()?.launcherState?.time_epoch).toBe(7);
        expect(readAllSavedHistories()).toEqual(runningHistories);
        for (const ref of savedRefs) {
          const svg = rowOf(`Engine/${ref.name}`).querySelector('svg')!;
          expect(svg.getAttribute('data-points')).toBe('5');
          expect(svg.getAttribute('data-segments')).toBe('3');
          expect(svg.getAttribute('data-gaps')).toBe('2');
        }

        // 3. ENDED round-trip: same Run identity stays ended with exact 32-series equality.
        const endedPeers = [{ ...peerOf('Engine', ...allVars), connected: false }];
        send({
          type: 'session',
          session: {
            ...hello({ peers: endedPeers }).session,
            state: 'ended',
            phase: 'ended',
            launcher_state: null,
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              findings: [],
              participants: [],
            },
            launcher: { ...RUNNING_LAUNCHER, running: false, process_alive: false, exit_code: 0 },
            variables: variablesMessage(endedPeers, 'ended').variables,
          },
        });
        await sendPeerState(allVars, {
          connected: false,
          connectionId: 0,
          incarnation: 'inc-Engine-2',
          availability: 'active',
          state: 'ended',
        });
        expect(client.session.session.get()?.state).toBe('ended');
        expect(client.session.currentTarget()).toEqual({ instance: 'inst-1', run_id: '1' });

        fixture.destroy();
        TestBed.tick();
        const sentBeforeEnded = fake.last().sent.length;
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const endedReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        await flush(350);
        await renderDefers();
        expect(q('app-dashboard-view')).toBeNull();
        expect(sentWatchMessagesSince(sentBeforeEnded)).toEqual([]);

        endedReq.flush(savedDashboard);
        await flush(0);
        await renderDefers();

        expect(client.session.session.get()?.state).toBe('ended');
        expect(client.session.currentTarget()).toEqual({ instance: 'inst-1', run_id: '1' });
        expect(retention.retainedCount()).toBe(32);
        expect(readAllSavedHistories()).toEqual(runningHistories);
        for (const ref of savedRefs) {
          const svg = rowOf(`Engine/${ref.name}`).querySelector('svg')!;
          expect(svg.getAttribute('data-points')).toBe('5');
          expect(svg.getAttribute('data-segments')).toBe('3');
          expect(svg.getAttribute('data-gaps')).toBe('2');
        }
      });

      it('activates autoDashboard retention once found:false settles, guards fallback graphs on transport error until retry succeeds, preserves invalid-file diagnostics, and keeps widgets mounted during same-file reload', async () => {
        const allVars = makeAllVars();
        const savedDashboard = makeSavedDashboard();
        const viewport = createTopViewport(32);

        // 1. Unsaved dashboard (found: false): gated while pending, then normal autoDashboard retention.
        vi.useFakeTimers();
        streamSeq = 1;
        sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
        fake = new FakeWebSockets();
        await TestBed.configureTestingModule({
          imports: [VariablesPage],
          deferBlockBehavior: DeferBlockBehavior.Manual,
          providers: [
            provideRouter([]),
            provideHttpClient(withInterceptors([authInterceptor])),
            provideHttpClientTesting(),
            { provide: SOCKET_FACTORY, useValue: fake.factory },
            { provide: Visibility, useValue: viewport.visibility },
          ],
        }).compileComponents();
        http = TestBed.inject(HttpTestingController);
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        http.expectOne('api/app').flush(app);
        fake.last().open();
        send(hello({ peers: [peerOf('Engine', ...allVars)] }));
        send(synced('1'));
        await flush();

        const retention = TestBed.inject(WaveformHistoryRetention);
        const initialReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        await flush(350);
        await renderDefers();
        expect(q('app-dashboard-view')).toBeNull();
        expect(retention.retainedCount()).toBe(0);

        initialReq.flush(noDashboard);
        await flush(0);
        await renderDefers();
        expect(q('app-dashboard-view')).not.toBeNull();
        expect(text('dashboard-file')).toContain('simulation.dashboard.yaml');
        expect(retention.retainedCount()).toBe(32);
        for (const ref of provisionalRefs) {
          expect(retention.isRetained(ref)).toBe(true);
        }

        // Reset module for saved-dashboard error/retry + invalid-file + reload stability checks.
        TestBed.resetTestingModule();
        viewport.reset();
        await mount(
          hello({ peers: [peerOf('Engine', ...allVars)] }),
          savedDashboard,
          viewport.visibility,
        );
        const retention2 = TestBed.inject(WaveformHistoryRetention);
        const v100 = buildValues(0, true);
        const v200 = buildValues(10, false);
        await pushProvenanceSample(100, v100);
        await pushProvenanceSample(200, v200);
        const expectedBeforeFailure = readAllSavedHistories();

        // Same-file reload keeps existing DashboardView mounted while reloading.
        const viewElBeforeReload = q('app-dashboard-view')!;
        click(tid('dashboard-reload'));
        const sameFileReloadReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        await flush(300);
        expect(q('app-dashboard-view')).toBe(viewElBeforeReload);
        expect(retention2.retainedCount()).toBe(32);
        sameFileReloadReq.flush(savedDashboard);
        await flush(0);
        expect(q('app-dashboard-view')).toBe(viewElBeforeReload);

        // 2. Remount with transport failure (HTTP 500): shows failed diagnostic and autoDashboard fallback,
        //    but blocks fallback graphs from registering retention until retry succeeds.
        fixture.destroy();
        TestBed.tick();
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const failedReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        failedReq.flush(
          { error: { code: 'internal', message: 'disk timeout', detail: null } },
          { status: 500, statusText: 'Internal Server Error' },
        );
        await flush(0);
        await renderDefers();

        expect(text('dashboard-file')).toContain('ダッシュボードのファイルを読めないので');
        expect(q('app-dashboard-view')).not.toBeNull();
        expect(q('[data-variable="Engine/sig.val_00"]')).not.toBeNull();
        expect(fixture.componentInstance.retentionAllowed()).toBe(false);
        for (const ref of provisionalRefs) {
          expect(retention2.isRetained(ref)).toBe(false);
        }
        for (const ref of savedRefs) {
          expect(retention2.isRetained(ref)).toBe(true);
        }

        // Click Reload: stays retentionAllowed === false while reloading, then recovers saved dashboard.
        click(tid('dashboard-reload'));
        const retryReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        await flush(300);
        expect(fixture.componentInstance.retentionAllowed()).toBe(false);
        retryReq.flush(savedDashboard);
        await flush(0);
        await renderDefers();

        expect(fixture.componentInstance.retentionAllowed()).toBe(true);
        expect(readAllSavedHistories()).toEqual(expectedBeforeFailure);

        // 3. Transport failure followed by retry returning found:false activates retention on mounted autoDashboard.
        retention2.clearAll();
        TestBed.tick();
        fixture.destroy();
        TestBed.tick();
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        http
          .expectOne((r) => r.url.startsWith('api/dashboard'))
          .flush(
            { error: { code: 'internal', message: 'temporary error', detail: null } },
            { status: 503, statusText: 'Service Unavailable' },
          );
        await flush(0);
        await renderDefers();
        expect(retention2.retainedCount()).toBe(0);
        expect(fixture.componentInstance.retentionAllowed()).toBe(false);

        click(tid('dashboard-reload'));
        http.expectOne((r) => r.url.startsWith('api/dashboard')).flush(noDashboard);
        await flush(0);
        await renderDefers();
        expect(fixture.componentInstance.retentionAllowed()).toBe(true);
        expect(retention2.retainedCount()).toBe(32);
        for (const ref of provisionalRefs) {
          expect(retention2.isRetained(ref)).toBe(true);
        }

        // 4. Invalid dashboard file preserves error diagnostics and autoDashboard display fallback.
        click(tid('dashboard-reload'));
        http
          .expectOne((r) => r.url.startsWith('api/dashboard'))
          .flush({
            file: 'simulation.yaml',
            path: 'simulation.dashboard.yaml',
            found: true,
            errors: [{ line: 3, column: 5, at: 'sections[0]', message: 'unknown widget' }],
            dashboard: null,
          });
        await flush(0);
        await renderDefers();
        expect(text('dashboard-file')).toContain('に誤りがあるので');
        expect(text('dashboard-errors')).toContain('unknown widget');
        expect(q('[data-variable="Engine/sig.val_00"]')).not.toBeNull();
      });

      it('ignores late dashboard responses after destroy and preserves all 32 histories across rapid out-of-order remounts', async () => {
        const allVars = makeAllVars();
        const savedDashboard = makeSavedDashboard();
        const viewport = createTopViewport(32);

        // 1. Destroy during pending fetch: late response must not register or leak watches.
        vi.useFakeTimers();
        streamSeq = 1;
        sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
        fake = new FakeWebSockets();
        await TestBed.configureTestingModule({
          imports: [VariablesPage],
          deferBlockBehavior: DeferBlockBehavior.Manual,
          providers: [
            provideRouter([]),
            provideHttpClient(withInterceptors([authInterceptor])),
            provideHttpClientTesting(),
            { provide: SOCKET_FACTORY, useValue: fake.factory },
            { provide: Visibility, useValue: viewport.visibility },
          ],
        }).compileComponents();
        http = TestBed.inject(HttpTestingController);
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        http.expectOne('api/app').flush(app);
        fake.last().open();
        send(hello({ peers: [peerOf('Engine', ...allVars)] }));
        send(synced('1'));
        await flush();

        const retention = TestBed.inject(WaveformHistoryRetention);
        const pendingReq = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        fixture.destroy();
        TestBed.tick();
        // Flush late response after component destruction (if not cancelled by HttpClient).
        if (!pendingReq.cancelled) pendingReq.flush(savedDashboard);
        await flush(0);
        expect(retention.retainedCount()).toBe(0);
        expect(activeWatches().size).toBe(0);

        // 2. Rapid consecutive Variables -> Run -> Variables switches with out-of-order HTTP completions.
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        await answerDashboards(savedDashboard);
        expect(retention.retainedCount()).toBe(32);

        await pushProvenanceSample(100, buildValues(0, true));
        await pushProvenanceSample(200, buildValues(7, false));
        const expectedHistories = readAllSavedHistories();

        // Mount #1 -> destroy #1 while req #1 is still in flight.
        fixture.destroy();
        TestBed.tick();
        viewport.reset();
        const mount1 = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const req1 = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        mount1.destroy();
        TestBed.tick();

        // Mount #2 -> destroy #2 while req #2 is still in flight.
        viewport.reset();
        const mount2 = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const req2 = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        mount2.destroy();
        TestBed.tick();

        // Mount #3 stays active while req #3 is in flight.
        viewport.reset();
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        const req3 = http.expectOne((r) => r.url.startsWith('api/dashboard'));

        // Complete out of order: req1 (stale), then req3 (active), then req2 (stale).
        if (!req1.cancelled) req1.flush(noDashboard);
        await flush(150);
        expect(q('app-dashboard-view')).toBeNull();
        expect(retention.retainedCount()).toBe(32);

        req3.flush(savedDashboard);
        await flush(0);
        await renderDefers();

        if (!req2.cancelled) req2.flush(noDashboard);
        await flush(0);
        await renderDefers();

        expect(retention.retainedCount()).toBe(32);
        expect(readAllSavedHistories()).toEqual(expectedHistories);
        for (const ref of provisionalRefs) {
          expect(retention.isRetained(ref)).toBe(false);
        }
      });

      it('handles new Run, new instance with reused Run ID, Reset, different-config return delay, Clear, and legitimate 33rd signal LRU eviction', async () => {
        const allVars = makeAllVars();
        const savedConfigA = makeSavedDashboard('configA.yaml', 'Config A Saved');
        const viewport = createTopViewport(32);

        await mount(
          hello({
            peers: [peerOf('Engine', ...allVars)],
            session: { id: '1', file: 'configA.yaml' },
          }),
          savedConfigA,
          viewport.visibility,
        );

        const retention = TestBed.inject(WaveformHistoryRetention);
        await pushProvenanceSample(100, buildValues(0, true));
        await pushProvenanceSample(200, buildValues(5, true));
        await sendPeerState(allVars, {
          connected: false,
          connectionId: 0,
          incarnation: 'inc-Engine',
          availability: 'active',
        });
        await sendPeerState(allVars, {
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
          availability: 'active',
        });
        await pushProvenanceSample(400, buildValues(5, true), { connectionId: 2 });
        const configAHistories = readAllSavedHistories();

        // 1. Different-config preview isolation on ended Run + delayed return to Config A.
        const endedPeers = [{ ...peerOf('Engine', ...allVars), connected: false }];
        send({
          type: 'session',
          session: {
            ...hello({ peers: endedPeers, session: { id: '1', file: 'configA.yaml' } }).session,
            state: 'ended',
            phase: 'ended',
            launcher_state: null,
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              findings: [],
              participants: [],
            },
            launcher: { ...RUNNING_LAUNCHER, running: false, process_alive: false, exit_code: 0 },
            variables: variablesMessage(endedPeers, 'ended').variables,
          },
        });
        await sendPeerState(allVars, {
          connected: false,
          connectionId: 0,
          incarnation: 'inc-Engine-2',
          availability: 'active',
          state: 'ended',
        });

        const runCommands = TestBed.inject(RunCommands);
        for (const req of http.match('api/configs')) {
          req.flush({
            root: '/root',
            files: [
              { path: 'configA.yaml', simulation: true, modified: '', size: 10 },
              { path: 'configB.yaml', simulation: true, modified: '', size: 10 },
            ],
            truncated: false,
          });
        }
        await flush(0);
        runCommands.draft.setFile('configB.yaml');
        await flush(0);
        for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
          if (!req.cancelled) {
            req.flush({
              file: 'configB.yaml',
              directory: 'scenarios',
              found: true,
              scenarios: [],
              truncated: false,
            });
          }
        }
        const checkedB = runCommands.draft.check();
        const configBCheck = checkBody([
          checkParticipant('Motor', [
            { name: 'motor.rpm', type: 'real', causality: 'output', min: 0, max: 8000 },
          ]),
        ]);
        http.expectOne('api/check').flush({
          check: { ...configBCheck.check, file: 'configB.yaml' },
        });
        await checkedB;
        await flush(0);
        // While Config B's dashboard is pending, Config A's dashboard must NOT be inherited.
        const reqB = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        expect(q('app-dashboard-view')).toBeNull();
        expect(q(tid('dashboard-title'))).toBeNull();
        viewport.reset();
        reqB.flush({ ...noDashboard, file: 'configB.yaml', path: 'configB.dashboard.yaml' });
        await flush(0);
        await renderDefers();

        expect(TestBed.inject(EcuVariables).isShowingOtherConfig()).toBe(true);
        expect(q(tid('retained-waveforms-bar'))).toBeNull();
        expect(retention.isRetained({ peer: 'Motor', name: 'motor.rpm' })).toBe(false);

        // Switch back to Config A with >=300ms delayed dashboard fetch: zero provisional graphs mount.
        runCommands.draft.setFile('configA.yaml');
        await flush(0);
        for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
          if (!req.cancelled) {
            req.flush({
              file: 'configA.yaml',
              directory: 'scenarios',
              found: true,
              scenarios: [],
              truncated: false,
            });
          }
        }
        const reqBackA = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        viewport.reset();
        await flush(350);
        await renderDefers();
        expect(q('app-dashboard-view')).toBeNull();
        reqBackA.flush(savedConfigA);
        await flush(0);
        await renderDefers();

        expect(retention.retainedCount()).toBe(32);
        expect(readAllSavedHistories()).toEqual(configAHistories);

        // 2. Legitimate 33rd distinct signal LRU eviction: expand Remaining Engine and view sig.val_00.
        click(tid('dashboard-toggle'));
        await renderDefers();
        viewport.setVisible('Engine/sig.val_00', true);
        TestBed.tick();
        expect(retention.retainedCount()).toBe(32);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_00' })).toBe(true);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_40' })).toBe(false);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_41' })).toBe(true);

        // 3. Explicit Clear drops retention to 0 and same-file reload does not re-register.
        click(tid('retained-waveforms-clear'));
        await flush();
        expect(retention.retainedCount()).toBe(0);
        click(tid('dashboard-reload'));
        http.expectOne((r) => r.url.startsWith('api/dashboard')).flush(savedConfigA);
        await flush(0);
        expect(retention.retainedCount()).toBe(0);

        // 4. New Run (id: '2') clears retention and never inherits Run 1's dashboard while loading.
        send(
          hello({
            peers: [peerOf('Engine', ...allVars)],
            session: { id: '2', file: 'configA.yaml' },
          }),
        );
        send(synced('2'));
        await flush();
        const reqRun2 = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        expect(q('app-dashboard-view')).toBeNull();
        expect(q(tid('dashboard-title'))).toBeNull();
        viewport.reset();
        reqRun2.flush(savedConfigA);
        await flush(0);
        await renderDefers();
        expect(retention.retainedCount()).toBe(32);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_40' })).toBe(true);

        // 5. New instance ('inst-2') with reused Run ID '2' clears retention and refetches cleanly.
        send(
          hello({
            instance: 'inst-2',
            peers: [peerOf('Engine', ...allVars)],
            session: { id: '2', file: 'configA.yaml' },
          }),
        );
        send(synced('2'));
        await flush();
        expect(retention.retainedCount()).toBe(0);
        const reqInst2 = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        expect(q('app-dashboard-view')).toBeNull();
        viewport.reset();
        reqInst2.flush(savedConfigA);
        await flush(0);
        await renderDefers();
        expect(retention.retainedCount()).toBe(32);

        // 6. Genuine Reset (same-batch hello(session: null) + session(id: '2')) clears retention and refetches.
        const freshSession = hello({
          instance: 'inst-2',
          peers: [peerOf('Engine', ...allVars)],
          session: { id: '2', file: 'configA.yaml' },
        }).session;
        send({ ...idleHello(), instance: 'inst-2' });
        send({ type: 'session', session: freshSession });
        send({ ...variablesMessage([peerOf('Engine', ...allVars)]), run_id: '2' });
        send(synced('2'));
        await flush();
        expect(retention.retainedCount()).toBe(0);
        const reqReset = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        expect(q('app-dashboard-view')).toBeNull();
        viewport.reset();
        reqReset.flush(savedConfigA);
        await flush(0);
        await renderDefers();
        expect(retention.retainedCount()).toBe(32);
      });

      it('renders autoDashboard and enables retention immediately when an active session omits file and initial_file is null', async () => {
        const viewport = createTopViewport(4);
        vi.useFakeTimers();
        streamSeq = 1;
        sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
        fake = new FakeWebSockets();
        await TestBed.configureTestingModule({
          imports: [VariablesPage],
          deferBlockBehavior: DeferBlockBehavior.Manual,
          providers: [
            provideRouter([]),
            provideHttpClient(withInterceptors([authInterceptor])),
            provideHttpClientTesting(),
            { provide: SOCKET_FACTORY, useValue: fake.factory },
            { provide: Visibility, useValue: viewport.visibility },
          ],
        }).compileComponents();
        http = TestBed.inject(HttpTestingController);
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        http.expectOne('api/app').flush({ ...app, initial_file: null });
        fake.last().open();

        // Session summary without `file` is normalized to `""` by readSessionSummary.
        const msg = hello({
          peers: [
            peerOf(
              'Engine',
              output('sig.val_00', { min: 0, max: 5000, unit: 'rpm' }),
              output('sig.val_01', { min: 0, max: 5000, unit: 'rpm' }),
            ),
          ],
        });
        const sessionWithoutFile = { ...msg.session };
        delete (sessionWithoutFile as Record<string, unknown>)['file'];
        send({ ...msg, session: sessionWithoutFile });
        send(synced('1'));
        await flush(0);
        await renderDefers();

        const ecuVariables = TestBed.inject(EcuVariables);
        const retention = TestBed.inject(WaveformHistoryRetention);
        expect(ecuVariables.activeConfigFile()).toBeNull();
        http.expectNone((r) => r.url.startsWith('api/dashboard'));
        expect(q(tid('dashboard-file'))).toBeNull();
        expect(q('app-dashboard-view')).not.toBeNull();
        expect(q('[data-variable="Engine/sig.val_00"]')).not.toBeNull();
        expect(fixture.componentInstance.retentionAllowed()).toBe(true);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_00' })).toBe(true);
        expect(retention.isRetained({ peer: 'Engine', name: 'sig.val_01' })).toBe(true);

        // When initial_file is set and an active session omits `file`, fall back to initial_file
        // and settle cleanly instead of staying pending.
        TestBed.resetTestingModule();
        viewport.reset();
        streamSeq = 1;
        fake = new FakeWebSockets();
        await TestBed.configureTestingModule({
          imports: [VariablesPage],
          deferBlockBehavior: DeferBlockBehavior.Manual,
          providers: [
            provideRouter([]),
            provideHttpClient(withInterceptors([authInterceptor])),
            provideHttpClientTesting(),
            { provide: SOCKET_FACTORY, useValue: fake.factory },
            { provide: Visibility, useValue: viewport.visibility },
          ],
        }).compileComponents();
        http = TestBed.inject(HttpTestingController);
        fixture = TestBed.createComponent(VariablesPage);
        TestBed.tick();
        http.expectOne('api/app').flush({ ...app, initial_file: 'simulation.yaml' });
        fake.last().open();
        send({ ...msg, session: sessionWithoutFile });
        send(synced('1'));
        await flush(0);

        const req = http.expectOne((r) => r.url.startsWith('api/dashboard'));
        expect(req.request.url).toBe('api/dashboard?file=simulation.yaml');
        expect(q('app-dashboard-view')).toBeNull();
        req.flush(noDashboard);
        await flush(0);
        await renderDefers();
        expect(q('app-dashboard-view')).not.toBeNull();
        expect(fixture.componentInstance.retentionAllowed()).toBe(true);
      });
    });
  });
});
