// Browser unit tests for `<vsil-peer-controls>` and press-time peer identity pinning across
// same-name peer restarts on `<vsil-peer-controls>`, `<vsil-write>`, `<vsil-switch>`, `<vsil-select>`, and `<vsil-number>`.
import {
  ActionError,
  type PeerStartResult,
  type PeerStopResult,
  type VariableInfo,
  type VariablePeer,
} from '../index';
import type { SessionView } from '../low';
import { fakeFront, ok, refused, viewOf, type FakeFront } from './fake-front';
import { snapshotPeerTarget } from './target-pin';
import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import './index';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setRunningSession(front: FakeFront, run_id = '1'): void {
  front.cells.status.patch({
    link: 'online',
    run: 'running',
    run_id,
    target: { instance: 'inst-1', run_id },
  });
  front.cells.session.set({
    id: run_id,
    state: 'running',
    launcher: {
      running: true,
      mode: 'cold',
      processAlive: true,
      exitCode: null,
      signal: null,
      silentSeconds: null,
    },
    participants: [],
    check: null,
    stopRequests: 0,
    result: null,
    lastCommand: null,
    launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
  } as unknown as SessionView);
}

function setLivePeers(front: FakeFront, peers: readonly VariablePeer[], run_id = '1'): void {
  const copy = [...peers];
  front.cells.peers.set(copy);
  front.cells.variablesState.set({
    run_id,
    status: 'ready',
    reason: null,
    initial: { state: 'ready' },
    peers: copy,
    availability: new Map(),
    peers_omitted: 0,
    variables_omitted: 0,
  });
}

function boolInputInfo(name: string): VariableInfo {
  return {
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: false,
    unit: '',
    description: '',
    min: null,
    max: null,
    step: null,
    enum: null,
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('<vsil-peer-controls>', () => {
  it('discards mouse and Space presses held across a same-name peer restart, and accepts a fresh press on the new generation', async () => {
    const front = fakeFront();
    setRunningSession(front);
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-1',
        connection_id: 2,
        variables: [],
      },
    ]);

    const el = document.createElement('vsil-peer-controls');
    el.peer = 'Brake';
    scope(front).append(el);
    await settle();

    const btn = el.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    expect(btn.textContent).toBe('Stop');
    expect(btn.disabled).toBe(false);
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-1',
      connection_id: 2,
    });

    // 1. Mouse press held across restart (inc-1 -> inc-2) -> release must NOT stop inc-2.
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }));
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-2',
        connection_id: 5,
        variables: [],
      },
    ]);
    await settle();
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-2',
      connection_id: 5,
    });
    btn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    await settle();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();

    // 2. Space key held across restart (inc-2 -> inc-3) -> release must NOT stop inc-3.
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-3',
        connection_id: 7,
        variables: [],
      },
    ]);
    await settle();
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-3',
      connection_id: 7,
    });
    btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    btn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();

    // 3. Fresh press on inc-3 sends Stop pinned to inc-3/7.
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }));
    btn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.stopPeer).toHaveBeenCalledWith('Brake', {
      target: { instance: 'inst-1', run_id: '1' },
      peerTarget: { incarnation: 'inc-3', connection_id: 7 },
    });
  });

  it('suppresses in-flight double-click spam, re-enables immediately after HTTP 200, supports reset/keep/explicit modes and refused/unknown diagnostics, and disables during scenario while keeping global Stop active', async () => {
    const front = fakeFront();
    setRunningSession(front);
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: false,
        step0_eligible: true,
        variables: [],
      },
    ]);

    const startDef = deferred<PeerStartResult>();
    front.spies.startPeer.mockImplementationOnce(() => startDef.promise);

    const el = document.createElement('vsil-peer-controls');
    el.peer = 'Brake';
    const runControls = document.createElement('vsil-run-controls');
    scope(front).append(el, runControls);
    await settle();

    const btn = el.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    const modeSelect = el.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
    const explicitInput = el.querySelector<HTMLInputElement>('input.vsil-peer-inputs')!;
    expect(btn.textContent).toBe('Start');
    expect(btn.disabled).toBe(false);

    // Choose 'keep' mode and click twice rapidly.
    modeSelect.value = 'keep';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    btn.click();
    btn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.startPeer).toHaveBeenCalledWith('Brake', {
      keepInputs: 'all',
      target: { instance: 'inst-1', run_id: '1' },
    });
    expect(btn.disabled).toBe(true);
    expect(el.querySelector('.vsil-peer-state')!.textContent).toBe('Starting…');

    // Early HTTP 200 before WS peer connects re-enables the button immediately (0 auto-retries).
    startDef.resolve({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
    });
    await settle();
    expect(btn.disabled).toBe(false);
    expect(el.querySelector('.vsil-peer-state')!.textContent).toBe('Stopped');
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

    // One manual re-click before WS update is allowed and surfaces server refusal without auto-retry.
    front.spies.startPeer.mockRejectedValueOnce(
      new ActionError('already-active', 'peer Brake is already active', 'refused'),
    );
    btn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);
    expect(btn.disabled).toBe(false);
    expect(el.querySelector('.vsil-note')!.textContent).toContain('peer Brake is already active');

    // WS peer update confirms connection -> button switches to Stop and enables.
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-2',
        connection_id: 4,
        variables: [],
      },
    ]);
    await settle();
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Stop');
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-2',
      connection_id: 4,
    });

    // Symmetric Stop: double-click suppressed while in flight, re-enabled on HTTP 200.
    const stopDef = deferred<PeerStopResult>();
    front.spies.stopPeer.mockImplementationOnce(() => stopDef.promise);
    btn.click();
    btn.click();
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.stopPeer).toHaveBeenCalledWith('Brake', {
      target: { instance: 'inst-1', run_id: '1' },
      peerTarget: { incarnation: 'inc-2', connection_id: 4 },
    });
    expect(btn.disabled).toBe(true);
    expect(el.querySelector('.vsil-peer-state')!.textContent).toBe('Stopping…');
    stopDef.resolve({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
      forced: false,
    });
    await settle();
    expect(btn.disabled).toBe(false);
    expect(el.querySelector('.vsil-peer-state')!.textContent).toBe('Connected');

    // Scenario running disables individual peer toggle while leaving global Stop enabled.
    front.cells.controls.patch({
      write: refused('scenario-running', 'scenario is running'),
      stop: ok(),
    });
    await settle();
    expect(btn.disabled).toBe(true);
    expect(el.querySelector('.vsil-note')!.textContent).toContain('scenario is running');
    const globalStop = [...runControls.querySelectorAll('button')].find(
      (b) => b.textContent === 'Stop',
    )!;
    expect(globalStop.getAttribute('aria-disabled')).toBe('false');

    // Exit scenario, stop peer, verify explicit mode + invalid syntax rejection (0 HTTP).
    front.cells.controls.patch({ write: ok(), stop: ok() });
    setLivePeers(front, [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }]);
    await settle();

    modeSelect.value = 'explicit';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(explicitInput.hidden).toBe(false);

    explicitInput.value = 'bad_entry';
    explicitInput.dispatchEvent(new Event('input', { bubbles: true }));
    btn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);
    expect(el.querySelector('.vsil-note')!.textContent).toContain('variable=value');

    explicitInput.value = 'voltage=22, active=true';
    explicitInput.dispatchEvent(new Event('input', { bubbles: true }));
    front.spies.startPeer.mockRejectedValueOnce(
      new ActionError('launcher-unsupported', 'peer-control-v1 unsupported', 'refused'),
    );
    btn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(3);
    expect(front.spies.startPeer).toHaveBeenLastCalledWith('Brake', {
      initialInputs: { voltage: 22, active: true },
      target: { instance: 'inst-1', run_id: '1' },
    });
    expect(el.querySelector('.vsil-note')!.textContent).toContain('peer-control-v1 unsupported');
    expect(el.querySelector('.vsil-note')!.textContent).not.toContain('Outcome unknown:');
    expect(btn.disabled).toBe(false);

    // Unknown outcome displays distinct "Outcome unknown:" prefix and keeps button operable.
    front.spies.startPeer.mockRejectedValueOnce(
      new ActionError('peer-start-timeout', 'peer start timed out', 'unknown'),
    );
    btn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(4);
    expect(el.querySelector('.vsil-note')!.textContent).toContain('Outcome unknown:');
    expect(el.querySelector('.vsil-note')!.textContent).toContain('peer start timed out');
    expect(btn.disabled).toBe(false);
  });

  it('pins peer incarnation across press->release on <vsil-write> and <vsil-switch> so restarted peer gets 0 stale writes', async () => {
    const front = fakeFront();
    setRunningSession(front);
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-1',
        connection_id: 2,
        variables: [],
      },
    ]);

    const writeEl = document.createElement('vsil-write');
    writeEl.variable = 'Brake.level';
    writeEl.value = 75;
    const switchEl = document.createElement('vsil-switch');
    switchEl.variable = 'Brake.flag';
    scope(front).append(writeEl, switchEl);
    await settle();

    front.variableMap.get('Brake.level')!.cell.set(viewOf({ value: 40, text: '40' }));
    front.variableMap
      .get('Brake.flag')!
      .cell.set(viewOf({ value: false, text: 'false', info: boolInputInfo('flag') }));
    await settle();

    const writeBtn = writeEl.querySelector('button')!;
    const switchBtn = switchEl.querySelector('button')!;
    expect(writeBtn.getAttribute('aria-disabled')).toBe('false');
    expect(switchBtn.getAttribute('aria-disabled')).toBe('false');
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-1',
      connection_id: 2,
    });

    // Hold press on <vsil-write> and <vsil-switch>, restart Brake (inc-1 -> inc-2), release -> 0 writes!
    writeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 10, bubbles: true }),
    );
    switchBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));

    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-2',
        connection_id: 5,
        variables: [],
      },
    ]);
    await settle();
    expect(snapshotPeerTarget(front, 'Brake')).toEqual({
      incarnation: 'inc-2',
      connection_id: 5,
    });

    writeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 10, bubbles: true }),
    );
    switchBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    switchBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();

    expect(front.variableMap.get('Brake.level')!.enqueue).not.toHaveBeenCalled();
    expect(front.variableMap.get('Brake.flag')!.enqueue).not.toHaveBeenCalled();

    // Fresh activations on inc-2 succeed and pass pinned targets: { Brake: { incarnation: 'inc-2', connection_id: 5 } }.
    writeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 11, bubbles: true }),
    );
    writeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 11, bubbles: true }),
    );
    switchBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    switchBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    switchBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();

    expect(front.variableMap.get('Brake.level')!.enqueue).toHaveBeenCalledTimes(1);
    expect(front.variableMap.get('Brake.level')!.enqueue).toHaveBeenCalledWith(
      75,
      expect.objectContaining({
        target: { instance: 'inst-1', run_id: '1' },
        targets: { Brake: { incarnation: 'inc-2', connection_id: 5 } },
      }),
    );
    expect(front.variableMap.get('Brake.flag')!.enqueue).toHaveBeenCalledTimes(1);
    expect(front.variableMap.get('Brake.flag')!.enqueue).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        target: { instance: 'inst-1', run_id: '1' },
        targets: { Brake: { incarnation: 'inc-2', connection_id: 5 } },
      }),
    );
  });
});
