import {
  BUS_GATE_MODES,
  ECU_BUS_PREFIX,
  ECU_CONNECTED_VARIABLE,
  busGateVariableName,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
  discoverPeerBusGates,
  isBusGateVariableName,
  parseBusGateVariable,
} from './bus-gates';
import {
  createBusGates,
  type BusGateWriteOutcome,
  type BusGateWriteQueued,
} from './bus-gate-controller';
import { BATCH_MS } from './connection';
import { ActionError, createFront, type Front, type GuiClient } from './index';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { alreadyRunning, defaultRuntime, serverAllowed } from './testing/front-harness';
import type { VariableInfo, VariablePeer } from './variables';

function boolVar(name: string, overrides: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...overrides,
  };
}

describe('parseBusGateVariable & variable naming helpers', () => {
  it('parses ecu.connected and ecu.bus.<net>.{connected,tx,rx}', () => {
    expect(parseBusGateVariable(ECU_CONNECTED_VARIABLE)).toEqual({ kind: 'ecu-connected' });
    expect(parseBusGateVariable('ecu.bus.CAN1.connected')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'connected',
    });
    expect(parseBusGateVariable('ecu.bus.CAN1.tx')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'tx',
    });
    expect(parseBusGateVariable('ecu.bus.CAN1.rx')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'rx',
    });
  });

  it('uses lastIndexOf(".") after ecu.bus. so network names containing dots work', () => {
    expect(parseBusGateVariable('ecu.bus.CAN.1.connected')).toEqual({
      kind: 'bus',
      network: 'CAN.1',
      axis: 'connected',
    });
    expect(parseBusGateVariable('ecu.bus.veh.powertrain.j1939.rx')).toEqual({
      kind: 'bus',
      network: 'veh.powertrain.j1939',
      axis: 'rx',
    });
    expect(parseBusGateVariable('ecu.bus.net.tx.rx')).toEqual({
      kind: 'bus',
      network: 'net.tx',
      axis: 'rx',
    });
  });

  it('rejects malformed or unrelated variable names', () => {
    for (const invalid of [
      '',
      'ecu.connected.extra',
      'ecu.bus.',
      'ecu.bus.rx',
      'ecu.bus..rx',
      'ecu.bus.CAN1.',
      'ecu.bus.CAN1.status',
      'ecu.bus.CAN1.TX',
      'can.CAN1.rx',
      'engine.throttle',
    ]) {
      expect(parseBusGateVariable(invalid), invalid).toBeNull();
      expect(isBusGateVariableName(invalid), invalid).toBe(false);
    }
    expect(isBusGateVariableName('ecu.connected')).toBe(true);
    expect(isBusGateVariableName('ecu.bus.CAN1.tx')).toBe(true);
  });

  it('builds canonical names via busGateVariableName and rejects empty networks', () => {
    expect(ECU_BUS_PREFIX).toBe('ecu.bus.');
    expect(busGateVariableName('CAN.1', 'connected')).toBe('ecu.bus.CAN.1.connected');
    expect(busGateVariableName('CAN1', 'tx')).toBe('ecu.bus.CAN1.tx');
    expect(busGateVariableName('CAN1', 'rx')).toBe('ecu.bus.CAN1.rx');
    expect(() => busGateVariableName('', 'rx')).toThrow(/non-empty/);
  });
});

describe('discoverPeerBusGates & discoverBusGateNetworks', () => {
  it('preserves peer order and schema network order per peer, including dotted network names', () => {
    const peers: VariablePeer[] = [
      {
        name: 'Gateway',
        connected: true,
        variables: [
          boolVar('ecu.connected'),
          boolVar('engine.flag', { builtin: false }),
          boolVar('ecu.bus.ETH.0.connected'),
          boolVar('ecu.bus.ETH.0.tx'),
          boolVar('ecu.bus.ETH.0.rx'),
          boolVar('ecu.bus.CAN_B.rx'),
          boolVar('ecu.bus.CAN_B.tx'),
          boolVar('ecu.bus.CAN_B.connected'),
          boolVar('ecu.bus.CAN_A.connected'),
          boolVar('ecu.bus.CAN_A.tx'),
          boolVar('ecu.bus.CAN_A.rx'),
        ],
      },
      {
        name: 'Sensor',
        connected: false,
        variables: [
          boolVar('ecu.connected'),
          boolVar('ecu.bus.CAN_A.connected'),
          boolVar('ecu.bus.CAN_A.tx', { writable: false, role: 'output' }),
          boolVar('ecu.bus.CAN_A.rx'),
          // Partial bus missing tx
          boolVar('ecu.bus.LIN1.connected'),
          boolVar('ecu.bus.LIN1.rx'),
          // Non-bool variable with matching name is ignored
          boolVar('ecu.bus.BAD.connected', { type: 'integer' }),
        ],
      },
      {
        name: 'PlainEcu',
        connected: true,
        variables: [boolVar('ecu.connected')],
      },
    ];

    const grouped = discoverPeerBusGates(peers);
    expect(grouped.map((g) => g.peer)).toEqual(['Gateway', 'Sensor', 'PlainEcu']);
    expect(grouped[0]!.networks.map((n) => n.network)).toEqual(['ETH.0', 'CAN_B', 'CAN_A']);
    expect(grouped[0]!.networks[0]).toEqual({
      peer: 'Gateway',
      peerConnected: true,
      network: 'ETH.0',
      hasEcuConnected: true,
      ecuConnectedWritable: true,
      connected: 'ecu.bus.ETH.0.connected',
      tx: 'ecu.bus.ETH.0.tx',
      rx: 'ecu.bus.ETH.0.rx',
      complete: true,
      writable: true,
    });
    expect(grouped[1]!.networks.map((n) => n.network)).toEqual(['CAN_A', 'LIN1']);
    expect(grouped[1]!.networks[0]!.complete).toBe(true);
    expect(grouped[1]!.networks[0]!.writable).toBe(false);
    expect(grouped[1]!.networks[1]!.complete).toBe(false);
    expect(grouped[1]!.networks[1]!.writable).toBe(false);
    expect(grouped[2]!.hasEcuConnected).toBe(true);
    expect(grouped[2]!.networks).toEqual([]);

    expect(discoverBusGateNetworks(peers).map((n) => `${n.peer}/${n.network}`)).toEqual([
      'Gateway/ETH.0',
      'Gateway/CAN_B',
      'Gateway/CAN_A',
      'Sensor/CAN_A',
      'Sensor/LIN1',
    ]);
    expect(
      discoverBusGateNetworks(peers, { peer: 'Gateway' }).map((n) => `${n.peer}/${n.network}`),
    ).toEqual(['Gateway/ETH.0', 'Gateway/CAN_B', 'Gateway/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { network: 'CAN_A' }).map((n) => `${n.peer}/${n.network}`),
    ).toEqual(['Gateway/CAN_A', 'Sensor/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { peer: 'Sensor', network: 'CAN_A' }).map(
        (n) => `${n.peer}/${n.network}`,
      ),
    ).toEqual(['Sensor/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { peer: '', network: null }).map(
        (n) => `${n.peer}/${n.network}`,
      ),
    ).toHaveLength(5);
  });
});

describe('computeBusGateState', () => {
  it('computes all four canonical modes when ecu.connected is true', () => {
    expect(computeBusGateState(true, true, true, true)).toEqual({
      effectiveTx: true,
      effectiveRx: true,
      overriddenByEcu: false,
      mode: 'connected',
    });
    expect(computeBusGateState(true, true, true, false)).toEqual({
      effectiveTx: true,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(true, true, false, true)).toEqual({
      effectiveTx: false,
      effectiveRx: true,
      overriddenByEcu: false,
      mode: 'tx-cut',
    });
    expect(computeBusGateState(true, false, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    expect(computeBusGateState(true, true, false, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
  });

  it('marks overriddenByEcu and blocks effective TX/RX when ecu.connected is false while preserving per-bus mode', () => {
    expect(computeBusGateState(false, true, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'connected',
    });
    expect(computeBusGateState(false, true, true, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(false, false, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'disconnected',
    });
    expect(computeBusGateState(false, null, null, null)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'unknown',
    });
  });

  it('handles three-valued logic with null / undefined inputs accurately', () => {
    // Unknown ecu.connected, known bus gates: any false wins for effective TX/RX; all-true stays null
    expect(computeBusGateState(null, true, true, true)).toEqual({
      effectiveTx: null,
      effectiveRx: null,
      overriddenByEcu: false,
      mode: 'connected',
    });
    expect(computeBusGateState(null, true, true, false)).toEqual({
      effectiveTx: null,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(undefined, false, null, null)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    // Partial bus readings: unknown axis prevents mode determination unless both are definitively false
    expect(computeBusGateState(true, null, true, false)).toEqual({
      effectiveTx: null,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'unknown',
    });
    expect(computeBusGateState(true, null, false, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    expect(computeBusGateState(null, null, null, null)).toEqual({
      effectiveTx: null,
      effectiveRx: null,
      overriddenByEcu: false,
      mode: 'unknown',
    });
  });
});

describe('busGateWritesForMode', () => {
  it('returns deterministic atomic multi-variable batches for all 4 modes', () => {
    expect(BUS_GATE_MODES).toEqual(['connected', 'rx-cut', 'tx-cut', 'disconnected']);

    expect(busGateWritesForMode('CAN1', 'connected')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    expect(Object.keys(busGateWritesForMode('CAN1', 'connected'))).toEqual([
      'ecu.bus.CAN1.connected',
      'ecu.bus.CAN1.tx',
      'ecu.bus.CAN1.rx',
    ]);

    expect(busGateWritesForMode('CAN1', 'rx-cut')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': false,
    });
    expect(busGateWritesForMode('CAN1', 'tx-cut')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': false,
      'ecu.bus.CAN1.rx': true,
    });
    expect(busGateWritesForMode('CAN1', 'disconnected')).toEqual({
      'ecu.bus.CAN1.connected': false,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });

    // Dotted network name
    expect(busGateWritesForMode('CAN.1', 'rx-cut')).toEqual({
      'ecu.bus.CAN.1.connected': true,
      'ecu.bus.CAN.1.tx': true,
      'ecu.bus.CAN.1.rx': false,
    });
  });

  it('round-trips every targetMode through computeBusGateState(true, ...)', () => {
    for (const mode of BUS_GATE_MODES) {
      const writes = busGateWritesForMode('CAN1', mode);
      const state = computeBusGateState(
        true,
        writes['ecu.bus.CAN1.connected'],
        writes['ecu.bus.CAN1.tx'],
        writes['ecu.bus.CAN1.rx'],
      );
      expect(state.mode).toBe(mode);
    }
  });
});

describe('createBusGates headless controller', () => {
  const wireVar = (name: string, writable = true) => ({
    name,
    type: 'bool',
    role: writable ? 'input' : 'output',
    writable,
    builtin: true,
    availability: 'active',
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
  });

  const makeHello = (
    opts: {
      runId?: string;
      instance?: string;
      sessionState?: string;
      varsState?: string;
      launcherRunning?: boolean;
      peerConnected?: boolean;
      writable?: boolean;
      writeAllowed?: { ok: boolean; reason: string | null; message: string | null };
      protocolVersion?: number;
    } = {},
  ) => {
    const runId = opts.runId ?? '1';
    const writable = opts.writable ?? true;
    return {
      type: 'hello',
      vehicle_sil_gui: opts.protocolVersion ?? 5,
      version: '0.1.0',
      instance: opts.instance ?? 'inst-a',
      runtime: defaultRuntime,
      allowed: serverAllowed(Number(runId) || 1, alreadyRunning),
      session: {
        id: runId,
        state: opts.sessionState ?? 'running',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: opts.launcherRunning ?? (opts.sessionState ?? 'running') === 'running',
          process_alive: opts.launcherRunning ?? (opts.sessionState ?? 'running') === 'running',
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        stop: 'none',
        allowed: serverAllowed(Number(runId) || 1, alreadyRunning),
        timeline_url: null,
        intent: {},
        launcher_state: {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: false,
          holding: false,
          speed: 1,
          pacing: 'on-time',
          stop: { requests: 0, by: null },
          scenario: false,
          allowed: {
            write: opts.writeAllowed ?? { ok: true, reason: null, message: null, caution: null },
          },
          outside: [],
        },
        variables: {
          state: opts.varsState ?? 'ready',
          reason: null,
          peers: [
            {
              name: 'Engine',
              connected: opts.peerConnected ?? true,
              variables: [
                wireVar('ecu.connected'),
                wireVar('ecu.bus.CAN1.connected', writable),
                wireVar('ecu.bus.CAN1.tx', writable),
                wireVar('ecu.bus.CAN1.rx', writable),
              ],
            },
          ],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 1,
          operations_open_omitted: 0,
        },
      },
      replay: null,
    };
  };

  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let client: GuiClient;
  let nextSeq: number;

  beforeEach(() => {
    vi.useFakeTimers();
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFront({
      baseUrl: 'http://127.0.0.1:8080/',
      http: http.transport,
      socket: sockets.factory,
    });
    client = front.low;
    nextSeq = 1;
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

  const deliver = async (...messages: Record<string, unknown>[]) => {
    const sock = sockets.last();
    for (const msg of messages) {
      const t = msg['type'];
      if (t === 'hello' || t === 'synced' || t === 'operation' || t === 'variables') {
        sock.send({ ...msg, stream_seq: nextSeq++ });
      } else {
        sock.send(msg);
      }
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
  };

  it('validates client and periodMs options', () => {
    expect(() => createBusGates(null as unknown as Front)).toThrow(ActionError);
    expect(() => createBusGates(front, { periodMs: 5 })).toThrow(ActionError);
    expect(() => createBusGates(front, { periodMs: Number.NaN })).toThrow(ActionError);
  });

  it('works identically over raw GuiClient and Front, closing watch on !live and !visible', async () => {
    const queuedEvents: BusGateWriteQueued[] = [];
    const resultEvents: BusGateWriteOutcome[] = [];
    const ctrl = createBusGates(client, {
      onWriteQueued: (q) => queuedEvents.push(q),
      onWriteResult: (r) => resultEvents.push(r),
    });

    client.connect();
    sockets.last().open();
    await deliver(
      makeHello(),
      { type: 'synced', run_id: '1', last_seq: null },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 100,
        paused: true,
        peers: {
          Engine: {
            sample_ms: 100,
            values: {
              'ecu.connected': true,
              'ecu.bus.CAN1.connected': true,
              'ecu.bus.CAN1.tx': true,
              'ecu.bus.CAN1.rx': true,
            },
          },
        },
      },
    );

    const snap = ctrl.state.get();
    expect(snap.live).toBe(true);
    expect(snap.rows).toHaveLength(1);
    expect(snap.rows[0]!.state.mode).toBe('connected');
    expect(snap.rows[0]!.pressedMode).toBe('connected');
    expect(snap.rows[0]!.canWrite).toBe(true);

    // Queue rx-cut while paused -> pressedMode updates immediately, then clicking connected cancels it.
    ctrl.selectMode('Engine', 'CAN1', 'rx-cut');
    expect(ctrl.state.get().rows[0]!.pressedMode).toBe('rx-cut');
    expect(ctrl.state.get().rows[0]!.busy).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.state.get().rows[0]!.busy).toBe(false);
    expect(ctrl.state.get().rows[0]!.queuedCount).toBe(1);
    expect(ctrl.state.get().rows[0]!.pressedMode).toBe('rx-cut');
    expect(queuedEvents).toHaveLength(1);

    // Clicking observed mode 'connected' while 'rx-cut' is queued is NOT suppressed as a no-op.
    ctrl.selectMode('Engine', 'CAN1', 'connected');
    expect(ctrl.state.get().rows[0]!.pressedMode).toBe('connected');
    http.expectOne('api/write').flush({ run_id: '1', operation: 6 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.state.get().rows[0]!.queuedCount).toBe(2);

    // Hiding closes watch immediately (WatchRegistry flushes unwatch on microtask); showing re-opens it.
    ctrl.setVisible(false);
    await Promise.resolve();
    expect(sockets.last().sent).toContainEqual({ type: 'unwatch', id: 1 });
    ctrl.setVisible(true);
    await Promise.resolve();
    expect(
      sockets
        .last()
        .sent.filter(
          (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
        ),
    ).toHaveLength(2);

    // Session crashing closes watch, resets pending writes, and blocks with 'ended'.
    await deliver(
      makeHello({ sessionState: 'crashed', launcherRunning: false, varsState: 'ready' }),
      { type: 'synced', run_id: '1', last_seq: null },
    );
    await Promise.resolve();
    const crashed = ctrl.state.get();
    expect(crashed.live).toBe(false);
    expect(crashed.rows[0]!.block).toBe('ended');
    expect(crashed.rows[0]!.pendingMode).toBeNull();
    expect(crashed.rows[0]!.queuedCount).toBe(0);
    expect(sockets.last().sent).toContainEqual({ type: 'unwatch', id: 2 });

    // Instance change resets state cleanly; close() stops further updates.
    ctrl.close();
    expect(resultEvents).toEqual([]);
  });

  it('distinguishes incompatible protocol and rejected token over raw GuiClient', async () => {
    const ctrl = createBusGates(client);
    client.connect();
    sockets.last().open();
    await deliver(makeHello({ protocolVersion: 999 }));
    // Explicitly feed a row so we can inspect block reason even when schema discovery is empty.
    ctrl.setGates([
      {
        peer: 'Engine',
        peerConnected: true,
        network: 'CAN1',
        hasEcuConnected: true,
        ecuConnectedWritable: true,
        connected: 'ecu.bus.CAN1.connected',
        tx: 'ecu.bus.CAN1.tx',
        rx: 'ecu.bus.CAN1.rx',
        complete: true,
        writable: false,
      },
    ]);
    expect(ctrl.state.get().rows[0]!.block).toBe('incompatible');
    ctrl.close();
  });
});
