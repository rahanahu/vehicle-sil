// Browser unit tests for `<vsil-peer-controls>` and press-time peer identity pinning across
// same-name peer restarts on `<vsil-peer-controls>`, `<vsil-write>`, `<vsil-switch>`, `<vsil-select>`, and `<vsil-number>`.
import { createFrontWithTransport } from '../front';
import {
  ActionError,
  type PeerStartResult,
  type PeerStopResult,
  type VariableInfo,
  type VariablePeer,
} from '../index';
import { BATCH_MS, getLowClient, type SessionView } from '../low';
import { createPeerControlView, createPeerOpTracker, type PeerActionPin } from '../ui';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  serverAllowed,
  stateEvent,
  summary,
} from '../testing/front-harness';
import { buildProtocolExample } from '../testing/protocol-fixtures';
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

  it('reports a late Stop failure to the caller without showing it on the replacement', async () => {
    const front = fakeFront();
    setRunningSession(front);
    const brake = { name: 'Brake', connected: true, step0_eligible: true, variables: [] };
    const original = { incarnation: 'inc-1', connection_id: 2 };
    const next = { incarnation: 'inc-2', connection_id: 5 };
    setLivePeers(front, [{ ...brake, ...original }]);
    const pending = deferred<PeerStopResult>();
    front.spies.stopPeer.mockImplementationOnce(() => pending.promise);
    const el = document.createElement('vsil-peer-controls');
    el.peer = 'Brake';
    const result = vi.fn();
    el.addEventListener('vsil-peer-result', result);
    scope(front).append(el);
    await settle();

    const button = () => el.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    button().click();
    setLivePeers(front, [{ ...brake, ...next }]);
    await settle();
    expect(button().disabled).toBe(true);
    const error = new ActionError('connection-mismatch', 'old-stop', 'refused');
    pending.reject(error);
    await settle();
    expect(result).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ detail: { ok: false, op: 'stop', peer: 'Brake', error } }),
    );
    expect(el.querySelector('.vsil-note')!.textContent).toBe('');
    expect(button().disabled).toBe(false);
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
    button().click();
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(2);
    expect(front.spies.stopPeer).toHaveBeenLastCalledWith('Brake', {
      target: { instance: 'inst-1', run_id: '1' },
      peerTarget: next,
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

    // Presentation changes must not recreate the tracker or drop the original event.
    const onResult = vi.fn();
    el.addEventListener('vsil-peer-result', onResult);
    el.labelStart = 'Launch';
    await settle();
    expect(el.querySelector('button.vsil-peer-toggle')).toBe(btn);
    expect(btn.textContent).toBe('Launch');
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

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
    expect(onResult).toHaveBeenCalledTimes(1);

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
    el.labelStop = 'Halt';
    el.quiet = 'connection-mismatch';
    await settle();
    expect(el.querySelector('button.vsil-peer-toggle')).toBe(btn);
    expect(btn.textContent).toBe('Halt');
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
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

  it('auto-enumerates defined enabled:false standby ECUs without reviving ineligible entries across sources, and guards launching-before-live', async () => {
    const front = fakeFront();
    const checkParticipant = (name: string, extra: Record<string, unknown> = {}) => {
      const raw = {
        name,
        enabled: true,
        manual: false,
        role: 'ecu',
        status: 'ok',
        describe: true,
        command: [`/ecu/${name.toLowerCase()}`],
        control: null,
        ...extra,
      };
      return {
        name,
        line: 1,
        required: true,
        enabled: raw.enabled,
        manual: raw.manual,
        step_ms: 10,
        status: raw.status,
        variables: [],
        control: null,
        role: raw.role,
        raw,
      };
    };
    const partView = (name: string, extra: Record<string, unknown> = {}) => ({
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
    });

    const check = {
      file: 'sim.yaml',
      result: 'passed',
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants: [
        checkParticipant('Engine'),
        checkParticipant('Standby', { enabled: false, status: 'disabled' }),
        checkParticipant('DisabledNoEvidence', {
          enabled: false,
          status: 'disabled',
          describe: false,
        }),
        checkParticipant('ManualEcu', { manual: true }),
        checkParticipant('BridgePeer', { role: 'bridge' }),
        checkParticipant('TestPeer', { role: 'test' }),
        checkParticipant('NoDescEcu', { describe: false }),
        checkParticipant('EmptyCmdEcu', { command: [] }),
        checkParticipant('FailedEcu', { status: 'failed' }),
        checkParticipant('SkippedEcu', { status: 'skipped' }),
      ],
      networks: [],
      findings: [],
      scenario: null,
      raw: {},
    };

    const setSessionParticipants = (participants: readonly Record<string, unknown>[]) => {
      front.cells.status.patch({
        link: 'online',
        run: 'running',
        run_id: '1',
        target: { instance: 'inst-1', run_id: '1' },
      });
      front.cells.session.set({
        id: '1',
        state: 'running',
        launcher: {
          running: true,
          mode: 'cold',
          processAlive: true,
          exitCode: null,
          signal: null,
          silentSeconds: null,
        },
        participants,
        check,
        stopRequests: 0,
        result: null,
        lastCommand: null,
        launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
      } as unknown as SessionView);
    };

    const initialParticipants = [
      partView('Engine'),
      partView('Standby', { state: 'disabled', pid: null }),
      partView('DisabledNoCheck', { state: 'disabled', pid: null }),
      partView('DisabledNoEvidence', { state: 'disabled', pid: null }),
      partView('ManualEcu', { state: 'manual', pid: null, manual: true }),
      partView('BridgePeer'),
      partView('TestPeer'),
      partView('NoDescEcu'),
      partView('EmptyCmdEcu', { state: 'ended' }),
      partView('FailedEcu', { state: 'failed' }),
      partView('SkippedEcu', { state: 'not_started' }),
      partView('NoAgent', {
        controlLink: { state: 'not_offered', variables: null, version: null, late_messages: null },
      }),
    ];
    setSessionParticipants(initialParticipants);
    // Deliberately include SimulationController and BridgePeer in live peers too:
    // neither may be revived by the variables.peers loop.
    setLivePeers(front, [
      {
        name: 'SimulationController',
        connected: true,
        step0_eligible: true,
        incarnation: 'sim-1',
        connection_id: 1,
        variables: [],
      },
      {
        name: 'BridgePeer',
        connected: true,
        step0_eligible: true,
        incarnation: 'br-1',
        connection_id: 2,
        variables: [],
      },
      {
        name: 'Engine',
        connected: true,
        step0_eligible: true,
        incarnation: 'eng-1',
        connection_id: 3,
        variables: [],
      },
    ]);

    const el = document.createElement('vsil-peer-controls');
    scope(front).append(el);
    await settle();

    const rowPeers = [...el.querySelectorAll<HTMLLIElement>('li.vsil-peer-row')].map(
      (li) => li.dataset['peer'],
    );
    expect(rowPeers).toEqual(['Engine', 'Standby']);

    const standbyRow = el.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Standby"]')!;
    const standbyBtn = standbyRow.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    expect(standbyBtn.textContent).toBe('Start');
    expect(standbyBtn.disabled).toBe(false);

    // Another screen starts Standby (HTTP tracker on this element is idle):
    // real launcher state `started` before live variables must block Start (0 POSTs).
    setSessionParticipants(
      initialParticipants.map((p) => (p.name === 'Standby' ? { ...p, state: 'started' } : p)),
    );
    await settle();
    expect(standbyBtn.isConnected).toBe(true);
    expect(standbyBtn.disabled).toBe(true);
    expect(standbyBtn.dataset['action']).toBe('none');
    expect(standbyRow.querySelector('.vsil-peer-state')!.textContent).toBe('Starting…');
    standbyBtn.click();
    await settle();
    expect(front.spies.startPeer).not.toHaveBeenCalled();

    // Return to standby disabled -> Start re-enables; trigger Start on Standby,
    // participant transitions to real `started` before live variables arrive,
    // and POST fails with 504 (unknown) -> diagnostic stays visible and new Start stays disabled.
    setSessionParticipants(initialParticipants);
    await settle();
    expect(standbyBtn.disabled).toBe(false);
    expect(standbyBtn.dataset['action']).toBe('start');

    const startDef = deferred<PeerStartResult>();
    front.spies.startPeer.mockImplementationOnce(() => startDef.promise);
    standbyBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.startPeer).toHaveBeenCalledWith('Standby', {
      target: { instance: 'inst-1', run_id: '1' },
    });

    setSessionParticipants(
      initialParticipants.map((p) => (p.name === 'Standby' ? { ...p, state: 'started' } : p)),
    );
    startDef.reject(new ActionError('peer-start-timeout', 'peer start timed out', 'unknown'));
    await settle();
    expect(standbyRow.querySelector('.vsil-note')!.textContent).toContain('Outcome unknown:');
    expect(standbyRow.querySelector('.vsil-note')!.textContent).toContain('peer start timed out');
    expect(standbyBtn.disabled).toBe(true);
    expect(standbyBtn.dataset['action']).toBe('none');
    standbyBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

    // Live variables arrive for Standby -> flips to pinned Stop and succeeds.
    setLivePeers(front, [
      {
        name: 'Engine',
        connected: true,
        step0_eligible: true,
        incarnation: 'eng-1',
        connection_id: 3,
        variables: [],
      },
      {
        name: 'Standby',
        connected: true,
        step0_eligible: true,
        incarnation: 'sb-1',
        connection_id: 4,
        variables: [],
      },
    ]);
    await settle();
    expect(standbyBtn.disabled).toBe(false);
    expect(standbyBtn.textContent).toBe('Stop');
    standbyBtn.click();
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.stopPeer).toHaveBeenCalledWith('Standby', {
      target: { instance: 'inst-1', run_id: '1' },
      peerTarget: { incarnation: 'sb-1', connection_id: 4 },
    });
  });

  it('invalidates pointer and Space presses held across intervening scenario-running, participant started->ended, and same-peer opTracker transitions while preserving presses across unrelated peer updates', async () => {
    const front = fakeFront();
    const partView = (name: string, state: string) => ({
      name,
      state,
      required: true,
      pid: state === 'joined' ? 1 : null,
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
    });
    const setParticipants = (participants: readonly Record<string, unknown>[]) => {
      front.cells.status.patch({
        link: 'online',
        run: 'running',
        run_id: '1',
        target: { instance: 'inst-1', run_id: '1' },
      });
      front.cells.session.set({
        id: '1',
        state: 'running',
        launcher: {
          running: true,
          mode: 'cold',
          processAlive: true,
          exitCode: null,
          signal: null,
          silentSeconds: null,
        },
        participants,
        check: null,
        stopRequests: 0,
        result: null,
        lastCommand: null,
        launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
      } as unknown as SessionView);
    };

    setParticipants([partView('Brake', 'joined'), partView('Engine', 'ended')]);
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        step0_eligible: true,
        incarnation: 'inc-1',
        connection_id: 2,
        variables: [],
      },
      {
        name: 'Engine',
        connected: false,
        step0_eligible: true,
        variables: [],
      },
    ]);

    const el = document.createElement('vsil-peer-controls');
    scope(front).append(el);
    await settle();

    const brakeBtn = el.querySelector<HTMLButtonElement>(
      'li.vsil-peer-row[data-peer="Brake"] button.vsil-peer-toggle',
    )!;
    const engineBtn = el.querySelector<HTMLButtonElement>(
      'li.vsil-peer-row[data-peer="Engine"] button.vsil-peer-toggle',
    )!;
    expect(brakeBtn.textContent).toBe('Stop');
    expect(engineBtn.textContent).toBe('Start');

    // 1. Pointer held on Stop across scenario-running -> back to same Stop -> 0 POSTs.
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    front.cells.controls.patch({ write: refused('scenario-running', 'scenario is running') });
    expect(brakeBtn.disabled).toBe(true);
    front.cells.controls.patch({ write: ok() });
    expect(brakeBtn.disabled).toBe(false);
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    await settle();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();

    // 2. Space held on Stop across scenario-running -> back to same Stop -> 0 POSTs.
    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    front.cells.scenario.set({
      file: 's.yaml',
      name: 's',
      status: 'running',
      handed_over: false,
      over_at_ms: null,
      steps: [],
    });
    expect(brakeBtn.disabled).toBe(true);
    front.cells.scenario.set(null);
    expect(brakeBtn.disabled).toBe(false);
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();

    // 3. Unrelated peer (Engine) transitions while holding pointer/Space on Brake Stop -> Brake press stays valid (1 POST each).
    brakeBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
    );
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'started')]);
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'ended')]);
    brakeBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);

    brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    const engineStartDef = deferred<PeerStartResult>();
    front.spies.startPeer.mockImplementationOnce(() => engineStartDef.promise);
    engineBtn.click();
    engineStartDef.resolve({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Engine',
      connection_id: 3,
      incarnation: 'eng-1',
    });
    await settle();
    brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(2);
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

    // 4. Start held via pointer and Space across real participant started -> ended -> same Start -> 0 POSTs; fresh -> 1 POST.
    engineBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 3, bubbles: true }),
    );
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'started')]);
    expect(engineBtn.isConnected).toBe(true);
    expect(engineBtn.disabled).toBe(true);
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'ended')]);
    expect(engineBtn.isConnected).toBe(true);
    expect(engineBtn.disabled).toBe(false);
    engineBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
    );
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

    engineBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'started')]);
    setParticipants([partView('Brake', 'joined'), partView('Engine', 'ended')]);
    expect(engineBtn.isConnected).toBe(true);
    engineBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    engineBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);

    // Fresh Start press succeeds (1 POST).
    engineBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 4, bubbles: true }),
    );
    engineBtn.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 4, bubbles: true }),
    );
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);

    // 5. Same-peer opTracker busy round-trip while Space is held invalidates release -> 0 extra POSTs; fresh -> 1 POST.
    const inFlight = deferred<PeerStartResult>();
    front.spies.startPeer.mockImplementationOnce(() => inFlight.promise);
    engineBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    engineBtn.click();
    expect(engineBtn.disabled).toBe(true);
    inFlight.resolve({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Engine',
      connection_id: 4,
      incarnation: 'eng-2',
    });
    await settle();
    expect(engineBtn.disabled).toBe(false);
    engineBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    engineBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(3);

    engineBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    engineBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    engineBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(4);
  });

  it('clears restart mode, explicit inputs, and local errors across Run 1 -> Run 2 boundaries (both auto direct switch and explicit peer across ended) while preserving them on same-run notifications', async () => {
    const front = fakeFront();
    setRunningSession(front, '1');
    setLivePeers(
      front,
      [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }],
      '1',
    );

    const autoEl = document.createElement('vsil-peer-controls');
    const pinnedEl = document.createElement('vsil-peer-controls');
    pinnedEl.peer = 'Brake';
    scope(front).append(autoEl, pinnedEl);
    await settle();

    const autoMode = autoEl.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
    const autoInput = autoEl.querySelector<HTMLInputElement>('input.vsil-peer-inputs')!;
    const autoBtn = autoEl.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;

    const pinnedMode = pinnedEl.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
    const pinnedInput = pinnedEl.querySelector<HTMLInputElement>('input.vsil-peer-inputs')!;
    const pinnedBtn = pinnedEl.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;

    // Enter explicit inputs in Run 1 on both elements, plus trigger a local parse error on pinnedEl.
    autoMode.value = 'explicit';
    autoMode.dispatchEvent(new Event('change', { bubbles: true }));
    autoInput.value = 'voltage=22';
    autoInput.dispatchEvent(new Event('input', { bubbles: true }));

    pinnedMode.value = 'explicit';
    pinnedMode.dispatchEvent(new Event('change', { bubbles: true }));
    pinnedInput.value = 'bad_entry';
    pinnedInput.dispatchEvent(new Event('input', { bubbles: true }));
    pinnedBtn.click();
    await settle();
    expect(pinnedEl.querySelector('.vsil-note')!.textContent).toContain('variable=value');

    // Same-run notifications (pause/resume, reconnect, controls, peer update) must NOT lose inputs or local error.
    front.cells.status.patch({ run: 'paused' });
    front.cells.status.patch({ link: 'offline' });
    front.cells.status.patch({ link: 'connecting', target: null });
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      target: { instance: 'inst-1', run_id: '1' },
    });
    front.cells.controls.patch({ write: refused('scenario-running', 'scenario is running') });
    front.cells.controls.patch({ write: ok() });
    setLivePeers(
      front,
      [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }],
      '1',
    );
    await settle();

    expect(autoMode.value).toBe('explicit');
    expect(autoInput.value).toBe('voltage=22');
    expect(autoInput.hidden).toBe(false);
    expect(pinnedMode.value).toBe('explicit');
    expect(pinnedInput.value).toBe('bad_entry');
    expect(pinnedEl.querySelector('.vsil-note')!.textContent).toContain('variable=value');

    // Direct Run 1 -> Run 2 switch (auto mode keeps same-name Brake row across runs): clears inputs & localError.
    setRunningSession(front, '2');
    setLivePeers(
      front,
      [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }],
      '2',
    );
    await settle();

    expect(autoMode.value).toBe('reset');
    expect(autoInput.value).toBe('');
    expect(autoInput.hidden).toBe(true);
    expect(pinnedMode.value).toBe('reset');
    expect(pinnedInput.value).toBe('');
    expect(pinnedInput.hidden).toBe(true);
    expect(pinnedEl.querySelector('.vsil-note')!.textContent).toBe('');

    autoBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.startPeer).toHaveBeenLastCalledWith('Brake', {
      target: { instance: 'inst-1', run_id: '2' },
    });

    // Explicit peer="Brake" with Run 2 -> ended -> Run 3: voltage=99 must be discarded at Run end.
    pinnedMode.value = 'explicit';
    pinnedMode.dispatchEvent(new Event('change', { bubbles: true }));
    pinnedInput.value = 'voltage=99';
    pinnedInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    front.cells.status.patch({ run: 'ended', run_id: '2', target: null });
    front.cells.session.set({
      id: '2',
      state: 'ended',
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 0,
        signal: null,
        silentSeconds: null,
      },
      participants: [],
      check: null,
      stopRequests: 0,
      result: { end: 'completed', ok: true, result: 'passed', message: 'ok', scenario: null },
      lastCommand: null,
      launcherState: null,
    } as unknown as SessionView);
    await settle();

    expect(pinnedMode.value).toBe('reset');
    expect(pinnedInput.value).toBe('');
    expect(pinnedInput.hidden).toBe(true);

    setRunningSession(front, '3');
    setLivePeers(
      front,
      [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }],
      '3',
    );
    await settle();

    pinnedBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);
    expect(front.spies.startPeer).toHaveBeenLastCalledWith('Brake', {
      target: { instance: 'inst-1', run_id: '3' },
    });
  });

  it('blocks explicit peer buttons for known ineligible peers while keeping standby ECUs operable, and retains auto 504/409 diagnostics as non-operable when control_link becomes not_offered', async () => {
    const front = fakeFront();
    const checkParticipant = (name: string, extra: Record<string, unknown> = {}) => {
      const raw = {
        name,
        enabled: true,
        manual: false,
        role: 'ecu',
        status: 'ok',
        describe: true,
        command: [`/ecu/${name.toLowerCase()}`],
        control: null,
        ...extra,
      };
      return {
        name,
        line: 1,
        required: true,
        enabled: raw.enabled,
        manual: raw.manual,
        step_ms: 10,
        status: raw.status,
        variables: [],
        control: null,
        role: raw.role,
        raw,
      };
    };
    const partView = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      state: 'ended',
      required: true,
      pid: null,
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
    });

    const check = {
      file: 'sim.yaml',
      result: 'passed',
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants: [
        checkParticipant('Standby', { enabled: false, status: 'disabled' }),
        checkParticipant('RetryEcu'),
        checkParticipant('Peer504'),
        checkParticipant('Peer409'),
        checkParticipant('ManualEcu', { manual: true }),
        checkParticipant('BridgePeer', { role: 'bridge' }),
      ],
      networks: [],
      findings: [],
      scenario: null,
      raw: {},
    };

    const setSessionParticipants = (participants: readonly Record<string, unknown>[]) => {
      front.cells.status.patch({
        link: 'online',
        run: 'running',
        run_id: '1',
        target: { instance: 'inst-1', run_id: '1' },
      });
      front.cells.session.set({
        id: '1',
        state: 'running',
        launcher: {
          running: true,
          mode: 'cold',
          processAlive: true,
          exitCode: null,
          signal: null,
          silentSeconds: null,
        },
        participants,
        check,
        stopRequests: 0,
        result: null,
        lastCommand: null,
        launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
      } as unknown as SessionView);
    };

    const baseParticipants = [
      partView('Standby', { state: 'disabled' }),
      partView('RetryEcu', { state: 'ended' }),
      partView('Peer504', { state: 'ended' }),
      partView('Peer409', { state: 'ended' }),
      partView('ManualEcu', { state: 'manual', manual: true }),
      partView('BridgePeer', { state: 'joined', pid: 2 }),
    ];
    setSessionParticipants(baseParticipants);
    setLivePeers(front, [
      {
        name: 'SimulationController',
        connected: true,
        step0_eligible: true,
        incarnation: 'sim-1',
        connection_id: 1,
        variables: [],
      },
      {
        name: 'BridgePeer',
        connected: true,
        step0_eligible: true,
        incarnation: 'br-1',
        connection_id: 2,
        variables: [],
      },
      {
        name: 'Peer409',
        connected: false,
        step0_eligible: true,
        variables: [],
      },
    ]);

    const manualEl = document.createElement('vsil-peer-controls');
    manualEl.peer = 'ManualEcu';
    const bridgeEl = document.createElement('vsil-peer-controls');
    bridgeEl.peer = 'BridgePeer';
    const simCtrlEl = document.createElement('vsil-peer-controls');
    simCtrlEl.peer = 'SimulationController';
    const standbyEl = document.createElement('vsil-peer-controls');
    standbyEl.peer = 'Standby';
    const autoEl = document.createElement('vsil-peer-controls');
    scope(front).append(manualEl, bridgeEl, simCtrlEl, standbyEl, autoEl);
    await settle();

    // Known ineligible explicit peers must be disabled and send 0 POSTs.
    for (const ineligible of [manualEl, bridgeEl, simCtrlEl]) {
      const btn = ineligible.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
      const mode = ineligible.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
      expect(btn.disabled).toBe(true);
      expect(btn.getAttribute('aria-disabled')).toBe('true');
      expect(btn.dataset['action']).toBe('none');
      expect(mode.disabled).toBe(true);
      btn.click();
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 9, bubbles: true }),
      );
      btn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 9, bubbles: true }),
      );
    }
    await settle();
    expect(front.spies.startPeer).not.toHaveBeenCalled();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();

    // Standby ECU explicit peer remains operable.
    const standbyBtn = standbyEl.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    expect(standbyBtn.disabled).toBe(false);
    expect(standbyBtn.dataset['action']).toBe('start');
    standbyBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(1);
    expect(front.spies.startPeer).toHaveBeenLastCalledWith('Standby', {
      target: { instance: 'inst-1', run_id: '1' },
    });

    // Auto mode: 504 (unknown) then control_link becomes not_offered -> diagnostic stays visible, button disabled (0 POSTs).
    const row504 = autoEl.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Peer504"]')!;
    const btn504 = row504.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    front.spies.startPeer.mockRejectedValueOnce(
      new ActionError('peer-start-timeout', 'peer start timed out', 'unknown'),
    );
    btn504.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);

    setSessionParticipants(
      baseParticipants.map((p) =>
        p.name === 'Peer504'
          ? {
              ...p,
              controlLink: {
                state: 'not_offered',
                variables: null,
                version: null,
                late_messages: null,
              },
            }
          : p,
      ),
    );
    await settle();
    const keptRow504 = autoEl.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Peer504"]');
    expect(keptRow504).not.toBeNull();
    const note504 = keptRow504!.querySelector<HTMLElement>('.vsil-note')!;
    expect(note504.hidden).toBe(false);
    expect(note504.textContent).toContain('Outcome unknown:');
    expect(note504.textContent).toContain('peer start timed out');
    expect(btn504.disabled).toBe(true);
    expect(btn504.dataset['action']).toBe('none');
    btn504.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(2);

    // Auto mode: 409 (refused) then control_link becomes not_offered (even with disconnected entry in variables.peers)
    // -> diagnostic stays visible, button disabled (0 POSTs).
    const row409 = autoEl.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Peer409"]')!;
    const btn409 = row409.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    front.spies.startPeer.mockRejectedValueOnce(
      new ActionError('already-active', 'peer already active', 'refused'),
    );
    btn409.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(3);

    setSessionParticipants(
      baseParticipants.map((p) =>
        p.name === 'Peer409'
          ? {
              ...p,
              controlLink: {
                state: 'not_offered',
                variables: null,
                version: null,
                late_messages: null,
              },
            }
          : p,
      ),
    );
    await settle();
    const keptRow409 = autoEl.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Peer409"]');
    expect(keptRow409).not.toBeNull();
    const note409 = keptRow409!.querySelector<HTMLElement>('.vsil-note')!;
    expect(note409.hidden).toBe(false);
    expect(note409.textContent).toContain('peer already active');
    expect(note409.textContent).not.toContain('Outcome unknown:');
    expect(btn409.disabled).toBe(true);
    expect(btn409.dataset['action']).toBe('none');
    btn409.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(3);

    // Controllable peer retains HTTP-only spam suppression and immediate post-response manual retry (0 auto-retries).
    const retryRow = autoEl.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="RetryEcu"]')!;
    const retryBtn = retryRow.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    const retryDef = deferred<PeerStartResult>();
    front.spies.startPeer.mockImplementationOnce(() => retryDef.promise);
    retryBtn.click();
    retryBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(4);
    expect(retryBtn.disabled).toBe(true);

    retryDef.reject(new ActionError('already-active', 'temporary conflict', 'refused'));
    await settle();
    expect(retryBtn.disabled).toBe(false);
    expect(retryRow.querySelector('.vsil-note')!.textContent).toContain('temporary conflict');
    expect(front.spies.startPeer).toHaveBeenCalledTimes(4);

    retryBtn.click();
    await settle();
    expect(front.spies.startPeer).toHaveBeenCalledTimes(5);
  });

  it('invalidates held pointer and Space Start/Stop presses on real SessionFeed same-batch participant transitions without over-invalidating standalone joined or unrelated peers/runs, contrasted with separate batches and detached DOM', async () => {
    vi.useFakeTimers();
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: BATCH_MS,
    });
    try {
      const el = document.createElement('vsil-peer-controls');
      scope(front).append(el);
      await vi.advanceTimersByTimeAsync(0);

      http
        .expectOne('api/app')
        .flush((buildProtocolExample('app') as { response: unknown }).response);
      const ws = sockets.last();
      ws.open();
      let streamSeq = 0;
      let evSeq = 11;
      const sendBatch = async (...msgs: Record<string, unknown>[]) => {
        for (const msg of msgs) {
          ws.send(msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++streamSeq } : msg);
        }
        await vi.advanceTimersByTimeAsync(BATCH_MS);
      };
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
      const varsPayload = (noAgentConnected: boolean) => ({
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
        peers: [
          { name: 'Brake', connected: false, step0_eligible: true, variables: [] },
          { name: 'Engine', connected: false, step0_eligible: true, variables: [] },
          noAgentConnected
            ? {
                name: 'NoAgent',
                connected: true,
                step0_eligible: true,
                incarnation: 'na-1',
                connection_id: 2,
                variables: [],
              }
            : { name: 'NoAgent', connected: false, step0_eligible: true, variables: [] },
        ],
      });
      await sendBatch(
        helloMsg({
          instance: 'inst-1',
          allowed: serverAllowed(1, alreadyRunning),
          session: summary(
            {
              launcher_state: stateEvent(1),
              participants: [
                { name: 'Brake', state: 'ended', pid: null, exit_code: 0, stop_requested: true },
                { name: 'Engine', state: 'ended', pid: null, exit_code: 0, stop_requested: true },
                {
                  name: 'NoAgent',
                  state: 'ended',
                  pid: null,
                  exit_code: 0,
                  control_link: { state: 'not_offered', variables: null, version: null },
                },
              ],
              variables: varsPayload(true),
            },
            1,
          ),
        }),
        { type: 'synced', run_id: '1', last_seq: 11 },
      );

      expect(getLowClient(front).session.ready.get()).toBe(true);
      expect(front.status.get().link).toBe('online');
      expect(front.status.get().run).toBe('running');
      expect(front.status.get().target).toEqual({ instance: 'inst-1', run_id: '1' });

      const brakeBtn = el.querySelector<HTMLButtonElement>(
        'li.vsil-peer-row[data-peer="Brake"] button.vsil-peer-toggle',
      )!;
      expect(brakeBtn).not.toBeNull();
      expect(brakeBtn.textContent).toBe('Start');
      expect(brakeBtn.disabled).toBe(false);

      // 1. Same-batch started->ended and joined->ended invalidate held pointer and Space on the same connected DOM node.
      for (const firstState of ['started', 'joined'] as const) {
        brakeBtn.dispatchEvent(
          new PointerEvent('pointerdown', { button: 0, pointerId: 40, bubbles: true }),
        );
        await sendBatch(partEv('1', 'Brake', firstState), partEv('1', 'Brake', 'ended'));
        expect(brakeBtn.isConnected).toBe(true);
        brakeBtn.dispatchEvent(
          new PointerEvent('click', { button: 0, detail: 1, pointerId: 40, bubbles: true }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(http.requests).toHaveLength(0);

        brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        await sendBatch(partEv('1', 'Brake', firstState), partEv('1', 'Brake', 'ended'));
        expect(brakeBtn.isConnected).toBe(true);
        brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
        brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
        expect(http.requests).toHaveLength(0);
      }

      // 2. Separate-batch started -> ended also invalidates held pointer on the same connected DOM node.
      brakeBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 41, bubbles: true }),
      );
      await sendBatch(partEv('1', 'Brake', 'started'));
      expect(brakeBtn.disabled).toBe(true);
      await sendBatch(partEv('1', 'Brake', 'ended'));
      expect(brakeBtn.isConnected).toBe(true);
      expect(brakeBtn.disabled).toBe(false);
      brakeBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 41, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);

      // 3. Contrast: row teardown detaches old DOM button (`NoAgent` not_offered disconnect); reconnect mounts new DOM.
      const oldNoAgentBtn = el.querySelector<HTMLButtonElement>(
        'li.vsil-peer-row[data-peer="NoAgent"] button.vsil-peer-toggle',
      )!;
      oldNoAgentBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 43, bubbles: true }),
      );
      await sendBatch({ type: 'variables', run_id: '1', variables: varsPayload(false) });
      expect(oldNoAgentBtn.isConnected).toBe(false);
      oldNoAgentBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 43, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);

      await sendBatch({ type: 'variables', run_id: '1', variables: varsPayload(true) });
      const newNoAgentBtn = el.querySelector<HTMLButtonElement>(
        'li.vsil-peer-row[data-peer="NoAgent"] button.vsil-peer-toggle',
      )!;
      expect(newNoAgentBtn).not.toBe(oldNoAgentBtn);
      expect(newNoAgentBtn.isConnected).toBe(true);

      // 4. Unrelated peer (Engine), other Run (999), and log event in the same batch do NOT invalidate Brake.
      brakeBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 42, bubbles: true }),
      );
      await sendBatch(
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
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 42, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const startReq1 = http.expectOne('api/runs/1/peers/start');
      startReq1.flush({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 4,
        incarnation: 'inc-real-1',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(brakeBtn.disabled).toBe(false);

      // 5. Held Space on Brake survives Engine joined->ended in the same batch and succeeds (manual re-click before WS allowed).
      brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await sendBatch(partEv('1', 'Engine', 'joined'), partEv('1', 'Engine', 'ended'));
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      const startReq2 = http.expectOne('api/runs/1/peers/start');
      startReq2.flush({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 5,
        incarnation: 'inc-real-2',
      });
      await vi.advanceTimersByTimeAsync(0);
      // 6. Held pointer and Space Stop presses on connected Brake are invalidated by same-batch
      //    started->joined while old variables.peers still reports connected, without over-invalidating
      //    standalone joined, other peers, or other runs, and keeping the next normal Stop operable.
      await sendBatch({
        type: 'variables',
        run_id: '1',
        variables: {
          ...varsPayload(true),
          peers: [
            {
              name: 'Brake',
              connected: true,
              step0_eligible: true,
              incarnation: 'inc-real-2',
              connection_id: 5,
              variables: [],
            },
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              incarnation: 'eng-1',
              connection_id: 3,
              variables: [],
            },
            {
              name: 'NoAgent',
              connected: true,
              step0_eligible: true,
              incarnation: 'na-1',
              connection_id: 2,
              variables: [],
            },
          ],
        },
      });
      expect(brakeBtn.textContent).toBe('Stop');
      expect(brakeBtn.disabled).toBe(false);

      // Same-batch same-Run same-peer started->joined invalidates held pointer Stop (0 POSTs).
      brakeBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 50, bubbles: true }),
      );
      await sendBatch(partEv('1', 'Brake', 'started'), partEv('1', 'Brake', 'joined'));
      expect(brakeBtn.isConnected).toBe(true);
      expect(brakeBtn.disabled).toBe(false);
      brakeBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 50, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);

      // Same-batch same-Run same-peer started->joined invalidates held Space Stop (0 POSTs).
      brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await sendBatch(partEv('1', 'Brake', 'started'), partEv('1', 'Brake', 'joined'));
      expect(brakeBtn.isConnected).toBe(true);
      expect(brakeBtn.disabled).toBe(false);
      brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);

      // Standalone joined on Brake + started->joined on Engine / other Run '999' do NOT invalidate held pointer Stop.
      brakeBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 51, bubbles: true }),
      );
      await sendBatch(
        partEv('1', 'Brake', 'joined'),
        partEv('1', 'Engine', 'started'),
        partEv('1', 'Engine', 'joined'),
        partEv('999', 'Brake', 'started'),
        partEv('999', 'Brake', 'joined'),
      );
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 51, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const stopReq1 = http.expectOne('api/runs/1/peers/stop');
      expect(stopReq1.request.body).toEqual({
        instance: 'inst-1',
        target: { peer: 'Brake', incarnation: 'inc-real-2', connection_id: 5 },
      });
      stopReq1.flush({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 5,
        incarnation: 'inc-real-2',
        forced: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(brakeBtn.disabled).toBe(false);

      // Standalone joined on Brake does NOT invalidate held Space Stop, and next normal Stop works.
      brakeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await sendBatch(partEv('1', 'Brake', 'joined'));
      expect(brakeBtn.isConnected).toBe(true);
      brakeBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      brakeBtn.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      const stopReq2 = http.expectOne('api/runs/1/peers/stop');
      expect(stopReq2.request.body).toEqual({
        instance: 'inst-1',
        target: { peer: 'Brake', incarnation: 'inc-real-2', connection_id: 5 },
      });
      stopReq2.flush({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 5,
        incarnation: 'inc-real-2',
        forced: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      http.verify();
    } finally {
      front.close();
      vi.useRealTimers();
    }
  });

  it('allows Stop for a connected dynamically attached diagnostic and hides registered Start once stopped', async () => {
    const front = fakeFront();
    const controls = document.createElement('vsil-peer-controls');
    const host = scope(front);
    host.append(controls);
    await settle();

    const check = {
      file: 'sim.yaml',
      result: 'passed',
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants: [
        {
          name: 'Vehicle',
          status: 'ok',
          enabled: true,
          manual: false,
          role: 'ecu',
          variables: [],
          control: null,
          raw: { name: 'Vehicle', role: 'ecu', describe: true, command: ['/ecu/vehicle'] },
        },
      ],
      networks: [],
      findings: [],
      scenario: null,
      raw: {},
    };

    const setSession = (participants: readonly Record<string, unknown>[]) => {
      front.cells.status.patch({
        link: 'online',
        run: 'running',
        run_id: '1',
        target: { instance: 'inst-1', run_id: '1' },
      });
      front.cells.session.set({
        id: '1',
        state: 'running',
        launcher: {
          running: true,
          mode: 'cold',
          processAlive: true,
          exitCode: null,
          signal: null,
          silentSeconds: null,
        },
        participants,
        check,
        stopRequests: 0,
        result: null,
        lastCommand: null,
        launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
      } as unknown as SessionView);
    };

    setSession([
      {
        name: 'Vehicle',
        state: 'joined',
        pid: 1,
        manual: false,
        required: true,
        exitCode: null,
        signal: null,
        stopRequested: false,
        failure: null,
        message: null,
        controlLink: { state: 'connected', variables: 1 },
        omittedFields: [],
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
      {
        name: 'DiagA',
        state: 'joined',
        pid: 2,
        manual: false,
        required: true,
        exitCode: null,
        signal: null,
        stopRequested: false,
        failure: null,
        message: null,
        controlLink: { state: 'connected', variables: 1 },
        omittedFields: [],
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
    ]);
    setLivePeers(front, [
      {
        name: 'Vehicle',
        connected: true,
        incarnation: 'veh-1',
        connection_id: 1,
        step0_eligible: false,
        variables: [],
      },
      {
        name: 'DiagA',
        connected: true,
        incarnation: 'diag-1',
        connection_id: 2,
        step0_eligible: false,
        variables: [],
      },
    ]);

    await settle();
    const stopBtn = controls.querySelector<HTMLButtonElement>('li[data-peer="DiagA"] button');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.dataset['action']).toBe('stop');
    expect(stopBtn?.disabled).toBe(false);

    // Once DiagA disconnects, <vsil-peer-controls> must not offer registered Start for it.
    setSession([
      {
        name: 'Vehicle',
        state: 'joined',
        pid: 1,
        manual: false,
        required: true,
        exitCode: null,
        signal: null,
        stopRequested: false,
        failure: null,
        message: null,
        controlLink: { state: 'connected', variables: 1 },
        omittedFields: [],
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
      {
        name: 'DiagA',
        state: 'ended',
        pid: 2,
        manual: false,
        required: true,
        exitCode: 0,
        signal: null,
        stopRequested: true,
        failure: null,
        message: null,
        controlLink: { state: 'disconnected', variables: 1 },
        omittedFields: [],
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
    ]);
    setLivePeers(front, [
      {
        name: 'Vehicle',
        connected: true,
        incarnation: 'veh-1',
        connection_id: 1,
        step0_eligible: false,
        variables: [],
      },
      { name: 'DiagA', connected: false, step0_eligible: false, variables: [] },
    ]);

    await settle();
    expect(
      controls.querySelector('li[data-peer="Vehicle"] button')?.getAttribute('data-action'),
    ).toBe('stop');
    expect(controls.querySelector('li[data-peer="DiagA"]')).toBeNull();

    // Even when pinned via peer="DiagA", Start remains disabled while disconnected.
    const pinned = document.createElement('vsil-peer-controls');
    pinned.setAttribute('peer', 'DiagA');
    host.append(pinned);
    await settle();
    const pinnedBtn = pinned.querySelector<HTMLButtonElement>('li[data-peer="DiagA"] button');
    expect(pinnedBtn).not.toBeNull();
    expect(pinnedBtn?.dataset['action']).toBe('none');
    expect(pinnedBtn?.disabled).toBe(true);
    expect(pinned.querySelector<HTMLSelectElement>('li[data-peer="DiagA"] select')?.disabled).toBe(
      true,
    );
  });

  it('clears stale Connected state and disables actions while WebSocket link is offline, then restores on reconnect', async () => {
    const front = fakeFront();
    setRunningSession(front, '1');
    setLivePeers(
      front,
      [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          incarnation: 'eng-1',
          connection_id: 1,
          variables: [],
        },
      ],
      '1',
    );

    const el = document.createElement('vsil-peer-controls');
    scope(front).append(el);
    await settle();

    const row = el.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Engine"]')!;
    const stateEl = row.querySelector<HTMLElement>('.vsil-peer-state')!;
    const btn = row.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    expect(row.dataset['state']).toBe('connected');
    expect(stateEl.textContent).toBe('Connected');
    expect(btn.dataset['action']).toBe('stop');
    expect(btn.disabled).toBe(false);

    // WS disconnects: row must not leave stale Connected text or data-state="connected".
    front.cells.status.patch({ link: 'offline' });
    await settle();
    expect(el.dataset['reason']).toBe('offline');
    expect(row.dataset['state']).toBe('offline');
    expect(stateEl.textContent).toBe('Offline');
    expect(btn.dataset['action']).toBe('none');
    expect(btn.disabled).toBe(true);
    btn.click();
    await settle();
    expect(front.spies.stopPeer).not.toHaveBeenCalled();
    expect(front.spies.startPeer).not.toHaveBeenCalled();

    // WS reconnects on the same run: connected state and Stop action restore cleanly.
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      target: { instance: 'inst-1', run_id: '1' },
    });
    await settle();
    expect(el.dataset['reason']).toBeUndefined();
    expect(row.dataset['state']).toBe('connected');
    expect(stateEl.textContent).toBe('Connected');
    expect(btn.dataset['action']).toBe('stop');
    expect(btn.disabled).toBe(false);
  });

  it('prevents accidental sends on standalone custom DOM buttons during press-time peer swaps and same-batch transient started->ended without custom elements or gesture wrappers', async () => {
    vi.useFakeTimers();
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: BATCH_MS,
    });
    const tracker = createPeerOpTracker(front);
    const view = createPeerControlView(front, { tracker });
    const host = document.createElement('div');
    document.body.append(host);
    try {
      await vi.advanceTimersByTimeAsync(0);
      http
        .expectOne('api/app')
        .flush((buildProtocolExample('app') as { response: unknown }).response);
      const ws = sockets.last();
      ws.open();
      let streamSeq = 0;
      let evSeq = 11;
      const sendBatch = async (...msgs: Record<string, unknown>[]) => {
        for (const msg of msgs) {
          ws.send(msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++streamSeq } : msg);
        }
        await vi.advanceTimersByTimeAsync(BATCH_MS);
      };
      const partEv = (name: string, state: string) => ({
        type: 'event',
        run_id: '1',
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
      await sendBatch(
        helloMsg({
          instance: 'inst-1',
          allowed: serverAllowed(1, alreadyRunning),
          session: summary(
            {
              launcher_state: stateEvent(1),
              participants: [
                { name: 'Engine', state: 'joined', pid: 10 },
                { name: 'Dashboard', state: 'ended', pid: null, exit_code: 0 },
              ],
              variables: {
                state: 'ready',
                reason: null,
                initial: { state: 'ready' },
                peers_omitted: 0,
                variables_omitted: 0,
                operations: [],
                operations_from_seq: 0,
                peers: [
                  {
                    name: 'Engine',
                    connected: true,
                    step0_eligible: true,
                    incarnation: 'eng-1',
                    connection_id: 1,
                    variables: [],
                  },
                  { name: 'Dashboard', connected: false, step0_eligible: true, variables: [] },
                ],
              },
            },
            1,
          ),
        }),
        { type: 'synced', run_id: '1', last_seq: 11 },
      );

      const makeButton = (peer: string) => {
        const button = document.createElement('button');
        button.type = 'button';
        let pressedPin: PeerActionPin | null = null;
        button.addEventListener('pointerdown', () => {
          pressedPin = view.captureAction(peer);
        });
        button.addEventListener('click', () => {
          const pin = pressedPin;
          pressedPin = null;
          if (!pin || !view.isActionCurrent(pin)) return;
          if (pin.action === 'start') void tracker.start(pin.peer, pin.target);
          else void tracker.stop(pin.peer, pin.target, pin.stopTarget);
        });
        host.append(button);
        return button;
      };

      const dashBtn = makeButton('Dashboard');
      const engBtn = makeButton('Engine');

      // 1. Same-batch transient started -> ended during Start press sends 0 HTTP requests.
      dashBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
      );
      await sendBatch(partEv('Dashboard', 'started'), partEv('Dashboard', 'ended'));
      dashBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);

      // 2. Subsequent fresh Start press on Dashboard succeeds with 1 HTTP request.
      dashBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
      );
      dashBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne('api/runs/1/peers/start').flush({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Dashboard',
        connection_id: 2,
        incarnation: 'dash-2',
      });
      await vi.advanceTimersByTimeAsync(0);

      // 3. Same-name ECU generation swap during Stop press sends 0 HTTP requests.
      engBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 3, bubbles: true }),
      );
      await sendBatch({
        type: 'variables',
        run_id: '1',
        variables: {
          state: 'ready',
          reason: null,
          initial: { state: 'ready' },
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
          peers: [
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              incarnation: 'eng-2',
              connection_id: 2,
              variables: [],
            },
            { name: 'Dashboard', connected: false, step0_eligible: true, variables: [] },
          ],
        },
      });
      engBtn.dispatchEvent(
        new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(http.requests).toHaveLength(0);
    } finally {
      host.remove();
      view.close();
      tracker.close();
      front.close();
      vi.useRealTimers();
    }
  });

  it('disables <vsil-peer-controls> immediately when front.run.stop() HTTP 200 confirms stopping before any WS event arrives', async () => {
    vi.useFakeTimers();
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: BATCH_MS,
    });
    const el = document.createElement('vsil-peer-controls');
    scope(front).append(el);
    try {
      await vi.advanceTimersByTimeAsync(0);
      http
        .expectOne('api/app')
        .flush((buildProtocolExample('app') as { response: unknown }).response);
      const ws = sockets.last();
      ws.open();
      let streamSeq = 0;
      const sendBatch = async (...msgs: Record<string, unknown>[]) => {
        for (const msg of msgs) {
          ws.send(msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++streamSeq } : msg);
        }
        await vi.advanceTimersByTimeAsync(BATCH_MS);
      };
      await sendBatch(
        helloMsg({
          instance: 'inst-1',
          allowed: serverAllowed(1, alreadyRunning),
          session: summary(
            {
              launcher_state: stateEvent(1),
              participants: [{ name: 'Engine', state: 'joined', pid: 10 }],
              variables: {
                state: 'ready',
                reason: null,
                initial: { state: 'ready' },
                peers_omitted: 0,
                variables_omitted: 0,
                operations: [],
                operations_from_seq: 0,
                peers: [
                  {
                    name: 'Engine',
                    connected: true,
                    step0_eligible: true,
                    incarnation: 'eng-1',
                    connection_id: 1,
                    variables: [],
                  },
                ],
              },
            },
            1,
          ),
        }),
        { type: 'synced', run_id: '1', last_seq: 11 },
      );

      const btn = el.querySelector<HTMLButtonElement>(
        'li.vsil-peer-row[data-peer="Engine"] button.vsil-peer-toggle',
      )!;
      expect(btn.dataset['action']).toBe('stop');
      expect(btn.disabled).toBe(false);

      const stopPromise = front.run.stop();
      http.expectOne('api/stop-session').flush({ ok: true, instance: 'inst-1', run_id: '1' });
      await stopPromise;

      expect(front.status.get().run).toBe('stopping');
      expect(el.dataset['reason']).toBe('not-running');
      expect(btn.dataset['action']).toBe('none');
      expect(btn.disabled).toBe(true);
    } finally {
      front.close();
      vi.useRealTimers();
    }
  });

  it('clears stale explicit-input localError immediately when a peer connects and before a stop HTTP response settles', async () => {
    const front = fakeFront();
    setRunningSession(front);
    setLivePeers(front, [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }]);
    const el = document.createElement('vsil-peer-controls');
    scope(front).append(el);
    await settle();

    const btn = el.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    const modeSelect = el.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
    const explicitInput = el.querySelector<HTMLInputElement>('input.vsil-peer-inputs')!;
    const note = el.querySelector<HTMLElement>('.vsil-note')!;

    // Trigger a local parse error while stopped.
    modeSelect.value = 'explicit';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    explicitInput.value = 'invalid_entry';
    explicitInput.dispatchEvent(new Event('input', { bubbles: true }));
    btn.click();
    await settle();
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('variable=value');

    // Peer becomes connected externally: stale explicit-input localError clears immediately.
    setLivePeers(front, [
      {
        name: 'Brake',
        connected: true,
        incarnation: 'inc-brake-1',
        connection_id: 7,
        step0_eligible: true,
        variables: [],
      },
    ]);
    await settle();
    expect(btn.dataset['action']).toBe('stop');
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');

    // Hold the Stop HTTP request open and confirm note stays clear while in flight.
    let resolveStop!: (v: {
      instance: string;
      run_id: string;
      peer: string;
      connection_id: number;
      incarnation: string;
      forced: boolean;
    }) => void;
    front.spies.stopPeer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStop = resolve;
        }),
    );
    btn.click();
    await settle();
    expect(front.spies.stopPeer).toHaveBeenCalledTimes(1);
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');

    resolveStop({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 7,
      incarnation: 'inc-brake-1',
      forced: false,
    });
    await settle();
    expect(note.hidden).toBe(true);
  });

  it('clears stale explicit-input localError immediately when transitioning to external launching state', async () => {
    const front = fakeFront();
    const setParticipants = (state: string) => {
      front.cells.status.patch({
        link: 'online',
        run: 'running',
        run_id: '1',
        target: { instance: 'inst-1', run_id: '1' },
      });
      front.cells.session.set({
        id: '1',
        state: 'running',
        launcher: {
          running: true,
          mode: 'cold',
          processAlive: true,
          exitCode: null,
          signal: null,
          silentSeconds: null,
        },
        participants: [
          {
            name: 'Brake',
            state,
            required: true,
            pid: state === 'started' ? 42 : null,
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
          },
        ],
        check: null,
        stopRequests: 0,
        result: null,
        lastCommand: null,
        launcherState: { paused: false, paused_at_ns: null, time_epoch: 1, holding: false },
      } as unknown as SessionView);
    };

    setParticipants('ended');
    setLivePeers(front, [{ name: 'Brake', connected: false, step0_eligible: true, variables: [] }]);
    const el = document.createElement('vsil-peer-controls');
    el.peer = 'Brake';
    scope(front).append(el);
    await settle();

    const row = el.querySelector<HTMLLIElement>('li.vsil-peer-row[data-peer="Brake"]')!;
    const btn = row.querySelector<HTMLButtonElement>('button.vsil-peer-toggle')!;
    const modeSelect = row.querySelector<HTMLSelectElement>('select.vsil-peer-mode')!;
    const explicitInput = row.querySelector<HTMLInputElement>('input.vsil-peer-inputs')!;
    const note = row.querySelector<HTMLElement>('.vsil-note')!;

    // Trigger explicit-input localError while stopped.
    modeSelect.value = 'explicit';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    explicitInput.value = 'invalid_entry';
    explicitInput.dispatchEvent(new Event('input', { bubbles: true }));
    btn.click();
    await settle();
    expect(front.spies.startPeer).not.toHaveBeenCalled();
    expect(row.dataset['state']).toBe('stopped');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('variable=value');

    // External launcher starts Brake -> row transitions to launching (data-state="starting").
    // Stale explicit-input localError must clear immediately.
    setParticipants('started');
    await settle();
    expect(row.dataset['state']).toBe('starting');
    expect(btn.disabled).toBe(true);
    expect(explicitInput.disabled).toBe(true);
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');

    // Returning to stopped keeps the cleared localError absent until the user retries invalid input.
    setParticipants('ended');
    await settle();
    expect(row.dataset['state']).toBe('stopped');
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');
  });
});
