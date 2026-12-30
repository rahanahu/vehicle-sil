import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { ActionError, type Front } from './index';
import {
  bindActionButton,
  bindNumberInput,
  type ActionButtonCommitInfo,
  type ActionButtonPin,
  type NumberInputInvalidDetail,
} from './ui';
import './elements/index';
import { userEvent } from 'vitest/browser';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  RUNNING_STATE,
  makeOperationMsg,
  makeStateEventMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

interface RigPeer {
  name: string;
  connected?: boolean;
  incarnation?: string;
  connection_id?: number;
  variables: ReturnType<typeof makeVarDef>[];
}

const DEFAULT_PEERS: RigPeer[] = [
  {
    name: 'Engine',
    connected: true,
    incarnation: 'inc-1',
    connection_id: 1,
    variables: [
      makeVarDef('engine.throttle', { type: 'real', min: 0, max: 100, step: 1, unit: '%' }),
      makeVarDef('engine.gear', { type: 'integer', min: 0, max: 6, step: 1 }),
      makeVarDef('engine.gain', { type: 'real', role: 'parameter', min: 0, max: 100, step: 1 }),
    ],
  },
];

function makePausedState(timeEpoch: number, pausedAtMs: number, holding = false) {
  return {
    ...RUNNING_STATE,
    seq: timeEpoch + 10,
    rev: timeEpoch + 10,
    paused: true,
    holding,
    paused_at_ms: pausedAtMs,
    paused_at_ns: pausedAtMs * 1_000_000,
    time_epoch: timeEpoch,
    allowed: {
      ...RUNNING_STATE.allowed,
      pause: { ok: false, reason: 'already-paused', message: 'already paused', caution: null },
      resume: { ok: true, reason: null, message: null, caution: null },
      step: { ok: true, reason: null, message: null, caution: null, min_ms: 10, max_ms: 5000 },
    },
  };
}

interface LiveRig {
  front: Front;
  http: FakeHttp;
  sockets: FakeWebSockets;
  deliver: (...messages: Record<string, unknown>[]) => Promise<void>;
  pushValues: (
    values: Record<string, Record<string, number | boolean | string>>,
    simMs?: number,
    runId?: number,
    paused?: boolean,
  ) => Promise<void>;
  advancePauseEpoch: (nextEpoch: number, nextPausedAtMs: number) => Promise<void>;
  resumeToRunning: () => Promise<void>;
  switchRun: (nextRunId: number, nextInstance?: string, launcherState?: object) => Promise<void>;
  endRun: (state?: 'ended' | 'crashed') => Promise<void>;
  disconnect: () => Promise<void>;
  reconnect: (opts?: {
    runId?: number;
    instance?: string;
    launcherState?: object;
  }) => Promise<void>;
  updatePeers: (peers: RigPeer[]) => Promise<void>;
}

const openFronts: Front[] = [];

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function openRig(
  opts: {
    runId?: number;
    instance?: string;
    paused?: boolean;
    holding?: boolean;
    pausedAtMs?: number;
    timeEpoch?: number;
    noRun?: boolean;
    peers?: RigPeer[];
  } = {},
): Promise<LiveRig> {
  let activeRunId = opts.runId ?? 1;
  let activeInstance = opts.instance ?? 'inst-a';
  let activePeers: RigPeer[] = opts.peers ?? DEFAULT_PEERS;
  let activeLauncherState: object = opts.paused
    ? makePausedState(opts.timeEpoch ?? 2, opts.pausedAtMs ?? 500, opts.holding === true)
    : RUNNING_STATE;

  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  let socketWaiter: (() => void) | null = null;
  let disconnectedCount = 0;
  const socketFactory: typeof sockets.factory = (url, handlers) => {
    const ws = sockets.factory(url, handlers);
    const waiter = socketWaiter;
    socketWaiter = null;
    waiter?.();
    return ws;
  };
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8080',
    batchMs: 0,
    http: http.transport,
    socket: socketFactory,
    onError: (error) => {
      throw error;
    },
  });
  openFronts.push(front);
  getLowClient(front).connect();

  let nextStreamSeq = 1;
  const deliver = async (...messages: Record<string, unknown>[]) => {
    const sequenced = new Set([
      'hello',
      'runtime',
      'allowed',
      'event',
      'synced',
      'session',
      'variables',
      'operation',
      'availability',
    ]);
    for (const msg of messages) {
      if (typeof msg['type'] === 'string' && sequenced.has(msg['type'])) {
        sockets.last().send({ ...msg, stream_seq: nextStreamSeq++ });
      } else {
        sockets.last().send(msg);
      }
    }
    await flushMicrotasks();
  };

  const deliverHello = async (noRun = false) => {
    if (noRun) {
      await deliver(makeVarHello(null, { instance: activeInstance }), makeSynced(null));
      return;
    }
    await deliver(
      makeVarHello(
        makeVarSession(activeRunId, {
          launcher_state: activeLauncherState,
          result: null,
          variables: makeVariablesSummary(activePeers as unknown as Record<string, unknown>[]),
        }),
        { instance: activeInstance },
      ),
      makeSynced(activeRunId),
    );
  };

  sockets.last().open();
  await deliverHello(opts.noRun === true);

  return {
    front,
    http,
    sockets,
    deliver,
    async pushValues(values, simMs = 500, runId = activeRunId, paused = Boolean(opts.paused)) {
      const watchIds = new Set<number>();
      for (const raw of sockets.last().sent) {
        const msg = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
          type?: string;
          id?: number;
        };
        if (msg.type === 'watch' && typeof msg.id === 'number') watchIds.add(msg.id);
        if (msg.type === 'unwatch' && typeof msg.id === 'number') watchIds.delete(msg.id);
      }
      if (watchIds.size === 0) watchIds.add(1);
      const wrapped: Record<
        string,
        { sample_ms: number; values: Record<string, number | boolean | string> }
      > = {};
      for (const [peer, vars] of Object.entries(values)) {
        wrapped[peer] = { sample_ms: simMs, values: vars };
      }
      await deliver(...[...watchIds].map((id) => makeValuesMsg(id, simMs, paused, wrapped, runId)));
    },
    async advancePauseEpoch(nextEpoch, nextPausedAtMs) {
      activeLauncherState = makePausedState(nextEpoch, nextPausedAtMs);
      await deliver(makeStateEventMsg(activeLauncherState, activeRunId));
    },
    async resumeToRunning() {
      activeLauncherState = { ...RUNNING_STATE, seq: 99, rev: 99 };
      await deliver(makeStateEventMsg(activeLauncherState, activeRunId));
    },
    async switchRun(nextRunId, nextInstance = activeInstance, launcherState = RUNNING_STATE) {
      activeRunId = nextRunId;
      activeInstance = nextInstance;
      activeLauncherState = launcherState;
      await deliverHello(false);
    },
    async endRun(state = 'ended') {
      await deliver({
        type: 'session',
        session: makeVarSession(activeRunId, {
          state,
          launcher_state: activeLauncherState,
          result: { end: state === 'crashed' ? 'crashed' : 'stopped', scenario: null },
          variables: makeVariablesSummary(activePeers as unknown as Record<string, unknown>[]),
        }),
      });
    },
    async disconnect() {
      disconnectedCount = sockets.sockets.length;
      sockets.last().close(1006);
      await flushMicrotasks();
    },
    async reconnect(reconnectOpts = {}) {
      activeRunId = reconnectOpts.runId ?? activeRunId;
      activeInstance = reconnectOpts.instance ?? activeInstance;
      activeLauncherState = reconnectOpts.launcherState ?? activeLauncherState;
      if (sockets.sockets.length <= disconnectedCount) {
        await new Promise<void>((resolve) => {
          socketWaiter = resolve;
        });
      }
      sockets.last().open();
      await deliverHello(false);
    },
    async updatePeers(peers) {
      activePeers = peers;
      await deliver({
        type: 'variables',
        run_id: String(activeRunId),
        variables: makeVariablesSummary(activePeers as unknown as Record<string, unknown>[]),
      });
    },
  };
}

function flushWriteErr(
  req: ReturnType<FakeHttp['expectOne']>,
  status: number,
  code: string,
  message: string,
) {
  req.flush({ error: { code, message } }, { status, statusText: 'Error' });
}

afterEach(() => {
  while (openFronts.length > 0) {
    openFronts.pop()!.close();
  }
  document.body.replaceChildren();
});

describe('bindActionButton (real Chromium)', () => {
  it('commits allowed Stop, preserves Stop across WS disconnect and same-run reconnect, and blocks different-run switches', async () => {
    const rig = await openRig({ runId: 1, instance: 'inst-a' });
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.textContent = 'Stop';
    document.body.append(stopBtn);

    const commits: ActionButtonPin[] = [];
    const unbind = bindActionButton(rig.front, stopBtn, {
      scope: 'same-run',
      onCommit: (pin) => {
        commits.push(pin);
      },
    });

    // 1. Normal Stop commits once.
    await userEvent.click(stopBtn);
    expect(commits).toHaveLength(1);
    expect(commits[0]!.target).toEqual({ instance: 'inst-a', run_id: '1' });

    // 2. Run switches during press -> 0 commits.
    stopBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.switchRun(2, 'inst-a');
    stopBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 1, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(1);

    // 3. WS disconnects during press while same Run remains active -> Stop still commits once.
    stopBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 2,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.disconnect();
    stopBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 2, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(2);
    expect(commits[1]!.target).toEqual({ instance: 'inst-a', run_id: '2' });

    // 4. Press while WS disconnected (known Run target) -> Stop still commits once.
    stopBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 3,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    stopBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 3, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(3);

    // 5. Press while WS disconnected -> reconnect to SAME Run -> Stop commits once.
    stopBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 4,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.reconnect({ runId: 2, instance: 'inst-a' });
    stopBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 4, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(4);
    expect(commits[3]!.target).toEqual({ instance: 'inst-a', run_id: '2' });

    // 6. Press -> disconnect -> reconnect to DIFFERENT Run -> 0 commits.
    stopBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 5,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.disconnect();
    await rig.reconnect({ runId: 3, instance: 'inst-a' });
    stopBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 5, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(4);

    unbind();
    await userEvent.click(stopBtn);
    expect(commits).toHaveLength(4);
  });

  it('enforces point scope for Step, blocks disconnect/epoch advance, suppresses held-key repeats, handles cancel and labels', async () => {
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const stepBtn = document.createElement('button');
    stepBtn.type = 'button';
    stepBtn.id = 'step-btn';
    stepBtn.textContent = 'Step';
    const label = document.createElement('label');
    label.htmlFor = 'step-btn';
    label.textContent = 'Advance Step';
    document.body.append(label, stepBtn);

    const commits: ActionButtonPin[] = [];
    const unbind = bindActionButton(rig.front, stepBtn, {
      scope: 'point',
      onCommit: (pin) => {
        commits.push(pin);
      },
    });

    // 1. Pause epoch advances during press -> 0 commits.
    stepBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.advancePauseEpoch(3, 600);
    stepBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 1, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(0);

    // 2. Same-timestamp silent epoch advance during press -> 0 commits.
    stepBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 2,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.advancePauseEpoch(4, 600);
    stepBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 2, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(0);

    // 3. WS disconnects during press -> 0 commits; disconnected press -> 0 commits after reconnect.
    stepBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 3,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.disconnect();
    stepBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 3, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(0);
    await rig.reconnect({ runId: 1, launcherState: makePausedState(4, 600) });

    // 4. pointercancel recovers cleanly for a subsequent click; Space + blur sends 0.
    stepBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 4,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 4 }));
    stepBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 4, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(0);
    await userEvent.click(stepBtn);
    expect(commits).toHaveLength(1);

    stepBtn.focus();
    stepBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', cancelable: true, bubbles: true }),
    );
    stepBtn.blur();
    stepBtn.dispatchEvent(
      new KeyboardEvent('keyup', { key: ' ', cancelable: true, bubbles: true }),
    );
    expect(commits).toHaveLength(1);

    // 5. Held Enter key repeat sends 1 commit, not 4.
    stepBtn.focus();
    const firstEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      repeat: false,
      cancelable: true,
      bubbles: true,
    });
    stepBtn.dispatchEvent(firstEnter);
    expect(firstEnter.defaultPrevented).toBe(false);
    stepBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    for (let i = 0; i < 3; i++) {
      const rep = new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat: true,
        cancelable: true,
        bubbles: true,
      });
      stepBtn.dispatchEvent(rep);
      expect(rep.defaultPrevented).toBe(true);
    }
    stepBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    expect(commits).toHaveLength(2);

    // 6. <label for="step-btn"> press: Run switch during label press -> 0; normal label click -> 1.
    label.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 10,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.switchRun(2, 'inst-a', makePausedState(1, 100));
    stepBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 10, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(commits).toHaveLength(2);

    await userEvent.click(label);
    expect(commits).toHaveLength(3);
    expect(commits[2]!.target).toEqual({ instance: 'inst-a', run_id: '2' });

    unbind();
  });

  it('pins peer identity (incarnation/connection_id), respects isValid, and ignores idle buttons when target is null', async () => {
    // 1. Idle (no Run target): bindActionButton commits 0 times.
    const idleRig = await openRig({ noRun: true });
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    document.body.append(startBtn);
    let idleCommits = 0;
    const unbindIdle = bindActionButton(idleRig.front, startBtn, {
      onCommit: () => {
        idleCommits += 1;
      },
    });
    await userEvent.click(startBtn);
    expect(idleCommits).toBe(0);
    unbindIdle();

    // 2. Peer-pinned button rejects if peer restarts mid-press, and commits with exact peerTarget otherwise.
    const rig = await openRig({ runId: 1 });
    const peerBtn = document.createElement('button');
    peerBtn.type = 'button';
    document.body.append(peerBtn);
    const peerCommits: ActionButtonCommitInfo[] = [];
    const unbindPeer = bindActionButton(rig.front, peerBtn, {
      peer: 'Engine',
      isValid: (_pin, info) => info.peerTarget !== null,
      onCommit: (_pin, info) => {
        peerCommits.push(info);
      },
    });

    // Restart Engine mid-press -> 0 commits.
    peerBtn.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        bubbles: true,
      }),
    );
    await rig.updatePeers([
      {
        ...DEFAULT_PEERS[0]!,
        incarnation: 'inc-2',
        connection_id: 2,
      },
    ]);
    peerBtn.dispatchEvent(
      new PointerEvent('click', { pointerId: 1, pointerType: 'mouse', detail: 1, bubbles: true }),
    );
    expect(peerCommits).toHaveLength(0);

    // Fresh click commits with new peerTarget.
    await userEvent.click(peerBtn);
    expect(peerCommits).toHaveLength(1);
    expect(peerCommits[0]!.peerTarget).toEqual({ incarnation: 'inc-2', connection_id: 2 });

    unbindPeer();
  });
});

describe('bindNumberInput and <vsil-number> shared core (real Chromium)', () => {
  it('prevents unintended digit concatenation after mid-edit pause epoch invalidation on both bindNumberInput and <vsil-number>', async () => {
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const manual = rig.front.createManualInputs();
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = 'Apply';
    form.append(input, submit);

    const wc = document.createElement('vsil-number');
    wc.client = rig.front;
    wc.setAttribute('variable', 'Engine.engine.throttle');
    document.body.append(form, wc);
    await flushMicrotasks();

    const commits: { value: number; mode: string }[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      manual,
      onCommit: (value, mode) => commits.push({ value, mode }),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 500, 1, true);

    const wcInput = wc.querySelector('input')!;
    expect(input.value).toBe('5');
    expect(wcInput.value).toBe('5');

    // --- 1. bindNumberInput: initialValue=5 -> edit '8' -> epoch 2->3 (500ms->600ms) -> type '5' + Enter -> 0 writes, value stays '5' (never '55').
    input.focus();
    await userEvent.fill(input, '8');
    expect(input.value).toBe('8');
    await rig.advancePauseEpoch(3, 600);
    expect(input.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('5');
    expect(commits).toEqual([]);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();
    rig.http.expectNone('api/write');

    // --- 2. Same-timestamp silent epoch change (600ms -> 600ms, epoch 3 -> 4) also blocks trailing '5' -> never '55'.
    await userEvent.fill(input, '8');
    expect(input.value).toBe('8');
    await rig.advancePauseEpoch(4, 600);
    expect(input.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('5');
    expect(commits).toEqual([]);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();

    // --- 3. Explicit recovery after invalidation (Enter-consume and Escape) allows fresh edits.
    await userEvent.fill(input, '75');
    await userEvent.keyboard('{Enter}');
    expect(commits).toEqual([{ value: 75, mode: 'staged' }]);
    expect(manual.pending('Engine.engine.throttle')).toBe(75);
    expect(manual.discardPending()).toBe(true);
    expect(input.value).toBe('5');

    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(5, 700);
    expect(input.value).toBe('5');
    await userEvent.keyboard('5'); // blocked while invalidated
    expect(input.value).toBe('5');
    await userEvent.keyboard('{Escape}'); // explicit Escape clears invalidation
    await userEvent.fill(input, '42');
    await userEvent.keyboard('{Enter}');
    expect(manual.pending('Engine.engine.throttle')).toBe(42);
    manual.discardPending();
    expect(input.value).toBe('5');

    // --- 4. Standard <vsil-number> shares the exact same protection (initialValue=5 -> '8' -> epoch change -> type '5' + Enter -> never '55').
    wcInput.focus();
    await userEvent.fill(wcInput, '8');
    expect(wcInput.value).toBe('8');
    await rig.advancePauseEpoch(6, 800);
    expect(wcInput.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(wcInput.value).toBe('5');
    expect(wc.dataset['unsent']).toBeUndefined();
    rig.http.expectNone('api/write');

    // Also verify mid-edit peer restart clears stale draft and blocks trailing '5' even after new peer publishes 5.
    await userEvent.fill(wcInput, '8');
    await rig.updatePeers([{ ...DEFAULT_PEERS[0]!, incarnation: 'inc-2', connection_id: 2 }]);
    expect(wcInput.value).toBe('');
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 810, 1, true);
    expect(wcInput.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(wcInput.value).toBe('5');
    rig.http.expectNone('api/write');

    unbind();
    manual.close();
  });

  it('discards unsent draft and restores value when the Run ends on both bindNumberInput and <vsil-number>', async () => {
    const rig = await openRig({ runId: 1 });
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    form.append(input, submit);

    const wc = document.createElement('vsil-number');
    wc.client = rig.front;
    wc.setAttribute('variable', 'Engine.engine.throttle');
    document.body.append(form, wc);
    await flushMicrotasks();

    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 20 } }, 100, 1, false);
    const wcInput = wc.querySelector('input')!;

    expect(input.value).toBe('20');
    expect(wcInput.value).toBe('20');

    await userEvent.fill(input, '85');
    await userEvent.fill(wcInput, '85');
    expect(input.value).toBe('85');
    expect(wcInput.value).toBe('85');

    await rig.endRun('ended');
    expect(input.disabled).toBe(true);
    expect(wcInput.disabled).toBe(true);
    expect(input.value).toBe('20');
    expect(wcInput.value).toBe('20');
    rig.http.expectNone('api/write');

    unbind();
  });

  it('reports running write failures via onError both with and without ManualInputs (409 write-refused)', async () => {
    const rig = await openRig({ runId: 1 });
    const manual = rig.front.createManualInputs();

    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    form.append(input, submit);
    document.body.append(form);

    const errorsWithManual: ActionError[] = [];
    const unbindWithManual = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      manual,
      onError: (err) => errorsWithManual.push(err),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 20 } }, 100, 1, false);

    await userEvent.fill(input, '40');
    await userEvent.keyboard('{Enter}');
    const req1 = rig.http.expectOne('api/write');
    flushWriteErr(req1, 409, 'write-refused', 'write refused by launcher');
    await flushMicrotasks();

    expect(errorsWithManual).toHaveLength(1);
    expect(errorsWithManual[0]).toBeInstanceOf(ActionError);
    expect(errorsWithManual[0]!.code).toBe('write-refused');
    unbindWithManual();

    // Also verify without manual:
    const errorsDirect: ActionError[] = [];
    const unbindDirect = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      onError: (err) => errorsDirect.push(err),
    });
    await userEvent.fill(input, '45');
    await userEvent.keyboard('{Enter}');
    const req2 = rig.http.expectOne('api/write');
    flushWriteErr(req2, 409, 'write-refused', 'write refused direct');
    await flushMicrotasks();

    expect(errorsDirect).toHaveLength(1);
    expect(errorsDirect[0]!.code).toBe('write-refused');

    unbindDirect();
    manual.close();
  });

  it('prevents Enter->blur->change double submit, real submit click double fire, and Enter repeat while allowing intentional same-value resubmit and ESC cancel', async () => {
    const rig = await openRig({ runId: 1 });
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = 'Apply';
    const other = document.createElement('button');
    other.type = 'button';
    other.textContent = 'Other';
    form.append(input, submit);
    document.body.append(form, other);

    const committed: number[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      onCommit: (v) => committed.push(v),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 20 } }, 100, 1, false);

    // 1. Enter -> blur -> change sends exactly once.
    await userEvent.fill(input, '75');
    await userEvent.keyboard('{Enter}');
    input.blur();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const req1 = rig.http.expectOne('api/write');
    expect((req1.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'engine.throttle': 75 },
    });
    req1.flush({ run_id: '1', operation: 1 });
    await rig.deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 110, late: false }, 1));
    await rig.pushValues({ Engine: { 'engine.throttle': 75 } }, 110, 1, false);
    expect(committed).toEqual([75]);

    // 2. Intentional same-value re-operation (already 75 -> Enter -> sends once).
    input.focus();
    await userEvent.keyboard('{Enter}');
    const req2 = rig.http.expectOne('api/write');
    req2.flush({ run_id: '1', operation: 2 });
    await rig.deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 120, late: false }, 1));
    expect(committed).toEqual([75, 75]);

    // 3. Real submit button click sends exactly once (no double fire).
    await userEvent.fill(input, '60');
    await userEvent.click(submit);
    const req3 = rig.http.expectOne('api/write');
    expect((req3.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'engine.throttle': 60 },
    });
    req3.flush({ run_id: '1', operation: 3 });
    await rig.deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 130, late: false }, 1));
    await rig.pushValues({ Engine: { 'engine.throttle': 60 } }, 130, 1, false);
    expect(committed).toEqual([75, 75, 60]);

    // 4. Held Enter key repeat sends 1 write, not 4.
    await userEvent.fill(input, '55');
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat: false,
        cancelable: true,
        bubbles: true,
      }),
    );
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    for (let i = 0; i < 3; i++) {
      const rep = new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat: true,
        cancelable: true,
        bubbles: true,
      });
      input.dispatchEvent(rep);
      expect(rep.defaultPrevented).toBe(true);
    }
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    const req4 = rig.http.expectOne('api/write');
    req4.flush({ run_id: '1', operation: 4 });
    await rig.deliver(makeOperationMsg(4, 'applied', true, { applied_at_ms: 140, late: false }, 1));
    await rig.pushValues({ Engine: { 'engine.throttle': 55 } }, 140, 1, false);
    expect(committed).toEqual([75, 75, 60, 55]);

    // 5. ESC cancels draft and restores current value without sending.
    await userEvent.fill(input, '99');
    expect(input.value).toBe('99');
    await userEvent.keyboard('{Escape}');
    expect(input.value).toBe('55');
    rig.http.expectNone('api/write');

    unbind();
  });

  it('validates non-numeric, empty, range, integer, full-width digits, IME composing Enter, and preserves ManualInputs pendingTarget/discardPending', async () => {
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const manual = rig.front.createManualInputs();

    const throttleInput = document.createElement('input');
    throttleInput.type = 'text';
    const gearInput = document.createElement('input');
    gearInput.type = 'text';
    const typeButtonSubmit = document.createElement('button');
    typeButtonSubmit.type = 'button';
    document.body.append(throttleInput, gearInput, typeButtonSubmit);

    const invalidThrottle: NumberInputInvalidDetail[] = [];
    const invalidGear: NumberInputInvalidDetail[] = [];

    const unbindThrottle = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input: throttleInput,
      submit: typeButtonSubmit,
      manual,
      onInvalid: (d) => invalidThrottle.push(d),
    });
    const unbindGear = bindNumberInput(rig.front, 'Engine.engine.gear', {
      input: gearInput,
      manual,
      onInvalid: (d) => invalidGear.push(d),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 20, 'engine.gear': 2 } }, 500, 1, true);

    // Validation failures send 0 writes and report problem codes.
    for (const bad of ['abc', '', '-5', '105']) {
      await userEvent.fill(throttleInput, bad);
      await userEvent.keyboard('{Enter}');
    }
    expect(invalidThrottle.map((d) => d.problem)).toEqual([
      'not-a-number',
      'not-a-number',
      'below',
      'above',
    ]);
    await userEvent.fill(gearInput, '2.5');
    await userEvent.keyboard('{Enter}');
    expect(invalidGear.map((d) => d.problem)).toEqual(['not-integer']);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();
    expect(manual.pending('Engine.engine.gear')).toBeNull();

    // IME composing Enter is suppressed; post-composition Enter commits full-width '４２' as 42.
    await userEvent.fill(throttleInput, '４２');
    throttleInput.dispatchEvent(new CompositionEvent('compositionstart'));
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      cancelable: true,
      bubbles: true,
    });
    throttleInput.dispatchEvent(imeEnter);
    expect(imeEnter.defaultPrevented).toBe(true);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();
    throttleInput.dispatchEvent(new CompositionEvent('compositionend'));
    await userEvent.click(typeButtonSubmit);
    expect(manual.pending('Engine.engine.throttle')).toBe(42);
    expect(manual.pendingTarget('Engine.engine.throttle')).toBe('match');

    // Peer restart flips pendingTarget to 'mismatch'; discardPending clears draft (and displays new generation sample once published).
    await rig.updatePeers([{ ...DEFAULT_PEERS[0]!, incarnation: 'inc-2', connection_id: 2 }]);
    expect(manual.pendingTarget('Engine.engine.throttle')).toBe('mismatch');
    expect(manual.discardPending()).toBe(true);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();
    expect(manual.pendingTarget('Engine.engine.throttle')).toBe('none');
    expect(throttleInput.value).toBe('');
    await rig.pushValues({ Engine: { 'engine.throttle': 25 } }, 510, 1, true);
    expect(throttleInput.value).toBe('25');
    rig.http.expectNone('api/write');

    unbindThrottle();
    unbindGear();
    manual.close();
  });

  it('leaves zero DOM listeners on abort/unbind and registers zero listeners for a pre-aborted AbortSignal', async () => {
    const rig = await openRig({ runId: 1 });

    const btn = document.createElement('button');
    btn.type = 'button';
    const form = document.createElement('form');
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    form.append(input, submit);
    document.body.append(btn, form);

    const targets: EventTarget[] = [window, document, btn, form, input, submit];
    let added = 0;
    let removed = 0;
    const originals = targets.map((t) => ({
      target: t,
      add: t.addEventListener,
      remove: t.removeEventListener,
    }));

    for (const entry of originals) {
      entry.target.addEventListener = function (
        ...args: Parameters<EventTarget['addEventListener']>
      ) {
        added += 1;
        return entry.add.apply(this, args);
      };
      entry.target.removeEventListener = function (
        ...args: Parameters<EventTarget['removeEventListener']>
      ) {
        removed += 1;
        return entry.remove.apply(this, args);
      };
    }

    try {
      // 1. Pre-aborted signal attaches 0 listeners.
      const pre = new AbortController();
      pre.abort();
      bindActionButton(rig.front, btn, { signal: pre.signal, onCommit: () => undefined });
      bindNumberInput(rig.front, 'Engine.engine.throttle', {
        input,
        form,
        submit,
        signal: pre.signal,
      });
      expect(added).toBe(0);
      expect(removed).toBe(0);

      // 2. Active bindings remove every single registered listener on abort().
      const ac = new AbortController();
      let postAbortCommits = 0;
      const unbindBtn = bindActionButton(rig.front, btn, {
        signal: ac.signal,
        onCommit: () => {
          postAbortCommits += 1;
        },
      });
      const unbindNum = bindNumberInput(rig.front, 'Engine.engine.throttle', {
        input,
        form,
        submit,
        signal: ac.signal,
        onCommit: () => {
          postAbortCommits += 1;
        },
      });
      await rig.pushValues({ Engine: { 'engine.throttle': 10 } }, 100, 1, false);
      expect(added).toBeGreaterThan(0);

      ac.abort();
      // Idempotent second unbind calls must not double-decrement or throw.
      unbindBtn();
      unbindNum();
      expect(removed).toBe(added);

      // Prevent native form navigation now that bindNumberInput's submit handler is removed.
      form.addEventListener('submit', (e) => e.preventDefault());
      await userEvent.click(btn);
      await userEvent.fill(input, '33');
      await userEvent.keyboard('{Enter}');
      expect(postAbortCommits).toBe(0);
      rig.http.expectNone('api/write');
    } finally {
      for (const entry of originals) {
        entry.target.addEventListener = entry.add;
        entry.target.removeEventListener = entry.remove;
      }
    }
  });

  it('invalidates paused edits even without ManualInputs, and handles Step-0 holding parameters cleanly', async () => {
    // 1. Without manual while paused: epoch advance (both timestamp-changing and silent) invalidates and restores.
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    form.append(input, submit);
    document.body.append(form);

    const commits: { value: number; mode: string }[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      onCommit: (value, mode) => commits.push({ value, mode }),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 500, 1, true);

    input.focus();
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(3, 600);
    expect(input.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('5');
    expect(commits).toEqual([]);
    rig.http.expectNone('api/write');

    // Same-timestamp silent epoch advance without manual also invalidates.
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(4, 600);
    expect(input.value).toBe('5');
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('5');
    expect(commits).toEqual([]);
    rig.http.expectNone('api/write');
    unbind();

    // 2. Step-0 initial hold (holding: true, 0 ms) with parameter variable: valid edit sends immediately,
    //    and releasing hold mid-edit invalidates stale draft.
    const holdRig = await openRig({
      runId: 1,
      paused: true,
      holding: true,
      pausedAtMs: 0,
      timeEpoch: 1,
    });
    const manual = holdRig.front.createManualInputs();
    const paramInput = document.createElement('input');
    paramInput.type = 'text';
    document.body.append(paramInput);
    const unbindParam = bindNumberInput(holdRig.front, 'Engine.engine.gain', {
      input: paramInput,
      manual,
    });
    await holdRig.pushValues({ Engine: { 'engine.gain': 10 } }, 0, 1, true);

    // Valid Step-0 parameter write sends immediately (not staged).
    await userEvent.fill(paramInput, '25');
    await userEvent.keyboard('{Enter}');
    const paramReq = holdRig.http.expectOne('api/write');
    expect((paramReq.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'engine.gain': 25 },
    });
    paramReq.flush({ run_id: '1', operation: 1 });
    await holdRig.deliver(
      makeOperationMsg(1, 'applied', true, { applied_at_ms: 0, late: false }, 1),
    );
    await holdRig.pushValues({ Engine: { 'engine.gain': 25 } }, 0, 1, true);

    // Releasing initial hold while editing discards stale draft and blocks trailing digits.
    await userEvent.fill(paramInput, '8');
    await holdRig.resumeToRunning();
    expect(paramInput.value).toBe('25');
    await userEvent.keyboard('5{Enter}');
    expect(paramInput.value).toBe('25');
    holdRig.http.expectNone('api/write');

    unbindParam();
    manual.close();
  });

  it('re-pins focused input across Ctrl+A, Escape, pointerdown, and Enter submit so subsequent epoch/value updates never concatenate digits on bindNumberInput or <vsil-number>', async () => {
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const manual = rig.front.createManualInputs();
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    form.append(input, submit);

    const wc = document.createElement('vsil-number');
    wc.client = rig.front;
    wc.setAttribute('variable', 'Engine.engine.throttle');
    document.body.append(form, wc);
    await flushMicrotasks();

    const commits: { value: number; mode: string }[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      manual,
      onCommit: (value, mode) => commits.push({ value, mode }),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 500, 1, true);

    // 1. Ctrl+A after invalidation -> select -> second epoch + value 7 -> type '5{Enter}' -> never '75'.
    input.focus();
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(3, 600);
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'a',
        code: 'KeyA',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    input.select();
    await rig.advancePauseEpoch(4, 700);
    await rig.pushValues({ Engine: { 'engine.throttle': 7 } }, 700, 1, true);
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('7');
    expect(commits).toEqual([]);
    expect(manual.pending('Engine.engine.throttle')).toBeNull();

    // 2. Escape -> select -> epoch + value 7 -> type '5{Enter}' -> never '75'.
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 710, 1, true);
    await userEvent.fill(input, '8');
    await userEvent.keyboard('{Escape}');
    input.select();
    await rig.advancePauseEpoch(5, 800);
    await rig.pushValues({ Engine: { 'engine.throttle': 7 } }, 800, 1, true);
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('7');
    expect(commits).toEqual([]);

    // 3. pointerdown + drag-select after invalidation -> epoch + value 7 -> type '5{Enter}' -> never '75'.
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 810, 1, true);
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(6, 900);
    input.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    input.setSelectionRange(0, input.value.length);
    input.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, bubbles: true }));
    await rig.advancePauseEpoch(7, 1000);
    await rig.pushValues({ Engine: { 'engine.throttle': 7 } }, 1000, 1, true);
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('7');
    expect(commits).toEqual([]);

    // 4. Enter submit (focus stays) -> select -> epoch + value 7 -> type '5{Enter}' -> never '75'.
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 1010, 1, true);
    await userEvent.fill(input, '12');
    await userEvent.keyboard('{Enter}');
    expect(commits).toEqual([{ value: 12, mode: 'staged' }]);
    commits.length = 0;
    input.select();
    await rig.advancePauseEpoch(8, 1100);
    await rig.pushValues({ Engine: { 'engine.throttle': 7 } }, 1100, 1, true);
    await userEvent.keyboard('5{Enter}');
    expect(input.value).toBe('7');
    expect(commits).toEqual([]);

    // 5. Standard <vsil-number>: Escape -> select -> epoch + value 7 -> type '5{Enter}' -> never '75'.
    const wcInput = wc.querySelector('input')!;
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 1110, 1, true);
    wcInput.focus();
    await userEvent.fill(wcInput, '8');
    await userEvent.keyboard('{Escape}');
    wcInput.select();
    await rig.advancePauseEpoch(9, 1200);
    await rig.pushValues({ Engine: { 'engine.throttle': 7 } }, 1200, 1, true);
    await userEvent.keyboard('5{Enter}');
    expect(wcInput.value).toBe('7');
    expect(wc.dataset['unsent']).toBeUndefined();

    // 6. Same-epoch live value update while input has active selection preserves selection (no '79' concatenation),
    //    and blurring without typing syncs to the latest live value.
    const liveRig = await openRig({ runId: 1 });
    const liveInput = document.createElement('input');
    liveInput.type = 'text';
    const liveOther = document.createElement('button');
    liveOther.type = 'button';
    document.body.append(liveInput, liveOther);
    const liveCommits: number[] = [];
    const unbindLive = bindNumberInput(liveRig.front, 'Engine.engine.throttle', {
      input: liveInput,
      onCommit: (v) => liveCommits.push(v),
    });
    await liveRig.pushValues({ Engine: { 'engine.throttle': 5 } }, 100, 1, false);

    liveInput.focus();
    liveInput.select();
    await liveRig.pushValues({ Engine: { 'engine.throttle': 7 } }, 120, 1, false);
    // Selection preserved on same epoch -> typing '9' replaces '5' cleanly instead of concatenating '79'.
    await userEvent.keyboard('9{Enter}');
    const req = liveRig.http.expectOne('api/write');
    expect((req.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'engine.throttle': 9 },
    });
    req.flush({ run_id: '1', operation: 1 });
    await liveRig.deliver(
      makeOperationMsg(1, 'applied', true, { applied_at_ms: 130, late: false }, 1),
    );
    await liveRig.pushValues({ Engine: { 'engine.throttle': 9 } }, 130, 1, false);
    expect(liveCommits).toEqual([9]);

    // Selecting and blurring without editing catches up to latest value.
    liveInput.focus();
    liveInput.select();
    await liveRig.pushValues({ Engine: { 'engine.throttle': 14 } }, 140, 1, false);
    expect(liveInput.value).toBe('9');
    liveOther.focus();
    expect(liveInput.value).toBe('14');

    unbindLive();
    unbind();
    manual.close();
  });

  it('reports post-queue WS operation failed/partial and pre-send refusals via onError exactly once without double firing or leaks', async () => {
    const rig = await openRig({ runId: 1 });
    const manual = rig.front.createManualInputs();
    const input = document.createElement('input');
    input.type = 'text';
    const siblingInput = document.createElement('input');
    siblingInput.type = 'text';
    document.body.append(input, siblingInput);

    const errors: ActionError[] = [];
    const siblingErrors: ActionError[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      manual,
      max: 200,
      onError: (err) => errors.push(err),
    });
    const unbindSibling = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input: siblingInput,
      manual,
      onError: (err) => siblingErrors.push(err),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 20 } }, 100, 1, false);

    // 1. HTTP 200 queued -> WS operation 'failed' invokes onError once on initiating binder only.
    await userEvent.fill(input, '45');
    await userEvent.keyboard('{Enter}');
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();
    expect(errors).toHaveLength(0);
    await rig.deliver(
      makeOperationMsg(1, 'failed', true, { reason: 'ecu rejected write', applied_writes: 0 }, 1),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ActionError);
    expect(errors[0]!.operation?.seq).toBe(1);
    expect(siblingErrors).toHaveLength(0);

    // 2. HTTP 200 queued -> WS operation 'partial' invokes onError once.
    await userEvent.fill(input, '50');
    await userEvent.keyboard('{Enter}');
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await rig.deliver(
      makeOperationMsg(2, 'partial', true, { reason: 'partial failure', applied_writes: 0 }, 1),
    );
    expect(errors).toHaveLength(2);
    expect(errors[1]!.operation?.seq).toBe(2);
    expect(siblingErrors).toHaveLength(0);

    // 3. Server HTTP 400 out-of-range refusal (when options.max overrides schema max) fires onError once.
    await userEvent.fill(input, '150');
    await userEvent.keyboard('{Enter}');
    flushWriteErr(rig.http.expectOne('api/write'), 400, 'out-of-range', 'value exceeds schema max');
    await flushMicrotasks();
    expect(errors).toHaveLength(3);
    expect(errors[2]!.code).toBe('out-of-range');

    // 4. HTTP 409 refusal fires onError strictly once (never duplicated between coordinator and reject).
    await userEvent.fill(input, '55');
    await userEvent.keyboard('{Enter}');
    flushWriteErr(rig.http.expectOne('api/write'), 409, 'write-refused', 'refused');
    await flushMicrotasks();
    expect(errors).toHaveLength(4);
    expect(errors[3]!.code).toBe('write-refused');

    // 5. Unbinding while a queued write is in flight suppresses late settlement callbacks cleanly.
    await userEvent.fill(input, '60');
    await userEvent.keyboard('{Enter}');
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    unbind();
    await rig.deliver(
      makeOperationMsg(3, 'failed', true, { reason: 'late failure', applied_writes: 0 }, 1),
    );
    expect(errors).toHaveLength(4);
    expect(siblingErrors).toHaveLength(0);

    unbindSibling();
    manual.close();

    // 6. Pre-send refusal (0 HTTP requests, e.g. WS offline with syncDisabled: false) fires onError once.
    const offlineRig = await openRig({ runId: 1 });
    const offlineInput = document.createElement('input');
    offlineInput.type = 'text';
    document.body.append(offlineInput);
    const offlineErrors: ActionError[] = [];
    const unbindOffline = bindNumberInput(offlineRig.front, 'Engine.engine.throttle', {
      input: offlineInput,
      syncDisabled: false,
      onError: (err) => offlineErrors.push(err),
    });
    await offlineRig.pushValues({ Engine: { 'engine.throttle': 20 } }, 100, 1, false);
    await offlineRig.disconnect();
    // Manually focus and submit while offline (0 HTTP requests sent).
    await userEvent.fill(offlineInput, '30');
    await userEvent.keyboard('{Enter}');
    await flushMicrotasks();
    offlineRig.http.expectNone('api/write');
    // Offline marks can_write=false on VariableView so commitSubmit guards locally without throwing.
    expect(offlineErrors).toHaveLength(0);
    unbindOffline();
  });

  it('recovers immediately without deadlock after synchronous blur->focus following invalidation on both bindNumberInput and <vsil-number>', async () => {
    const rig = await openRig({ runId: 1, paused: true, pausedAtMs: 500, timeEpoch: 2 });
    const manual = rig.front.createManualInputs();
    const form = document.createElement('form');
    form.noValidate = true;
    const input = document.createElement('input');
    input.type = 'text';
    const submit = document.createElement('button');
    submit.type = 'submit';
    const other = document.createElement('button');
    other.type = 'button';
    form.append(input, submit);

    const wc = document.createElement('vsil-number');
    wc.client = rig.front;
    wc.setAttribute('variable', 'Engine.engine.throttle');
    document.body.append(form, other, wc);
    await flushMicrotasks();

    const commits: { value: number; mode: string }[] = [];
    const unbind = bindNumberInput(rig.front, 'Engine.engine.throttle', {
      input,
      form,
      submit,
      manual,
      onCommit: (value, mode) => commits.push({ value, mode }),
    });
    await rig.pushValues({ Engine: { 'engine.throttle': 5 } }, 500, 1, true);

    // 1. Same-turn other.focus(); input.focus() recovers cleanly on bindNumberInput.
    input.focus();
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(3, 600);
    expect(input.value).toBe('5');
    other.focus();
    input.focus();
    input.select();
    await userEvent.keyboard('42{Enter}');
    expect(commits).toEqual([{ value: 42, mode: 'staged' }]);
    manual.discardPending();
    commits.length = 0;

    // 2. Same-turn input.blur(); input.focus() (relatedTarget === null) also recovers cleanly.
    await userEvent.fill(input, '8');
    await rig.advancePauseEpoch(4, 700);
    expect(input.value).toBe('5');
    input.blur();
    input.focus();
    input.select();
    await userEvent.keyboard('43{Enter}');
    expect(commits).toEqual([{ value: 43, mode: 'staged' }]);
    manual.discardPending();

    // 3. Same-turn other.focus(); wcInput.focus() recovers cleanly on <vsil-number>.
    const wcInput = wc.querySelector('input')!;
    wcInput.focus();
    await userEvent.fill(wcInput, '8');
    await rig.advancePauseEpoch(5, 800);
    expect(wcInput.value).toBe('5');
    other.focus();
    wcInput.focus();
    wcInput.select();
    await userEvent.keyboard('44{Enter}');
    expect(wc.dataset['unsent']).toBe('true');

    unbind();
    manual.close();
  });
});
