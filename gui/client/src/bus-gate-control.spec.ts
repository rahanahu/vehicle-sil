import { ActionError, watch } from './index';
import { BATCH_MS, WRITE_TIMEOUT_MS, createFrontWithTransport } from './low';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets, type FakeSocket } from './testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  pausedState,
  serverAllowed,
  stateEvent,
  summary,
} from './testing/front-harness';
import { buildProtocolExample } from './testing/protocol-fixtures';
import { createBusGates, type BusGateTargetMode, type BusGateWriteOutcome } from './ui';

function peerSchema(
  name: string,
  opts: {
    incarnation?: string;
    connection_id?: number;
    connected?: boolean;
    networks?: readonly string[];
    writable?: boolean;
  } = {},
) {
  const networks = opts.networks ?? ['CAN1'];
  const writable = opts.writable ?? true;
  const vars = [
    {
      name: 'ecu.connected',
      type: 'bool',
      role: 'input',
      writable,
      builtin: true,
      unit: '',
      min: null,
      max: null,
      step: null,
      description: '',
      enum: null,
      availability: 'active',
    },
  ];
  for (const net of networks) {
    for (const axis of ['connected', 'tx', 'rx']) {
      vars.push({
        name: `ecu.bus.${net}.${axis}`,
        type: 'bool',
        role: 'input',
        writable,
        builtin: true,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        enum: null,
        availability: 'active',
      });
    }
  }
  return {
    name,
    connected: opts.connected ?? true,
    step0_eligible: true,
    incarnation: opts.incarnation ?? `inc-${name}-1`,
    connection_id: opts.connection_id ?? 1,
    variables: vars,
  };
}

function makeRig() {
  const sockets = new FakeWebSockets();
  const http = new FakeHttp();
  let streamSeq = 0;

  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    http: http.transport,
    socket: sockets.factory,
    batchMs: 0,
  });

  // Answer initial /api/app request from createFrontWithTransport.
  http.expectOne('api/app').flush(buildProtocolExample('app'));

  const nextSeq = () => ++streamSeq;
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
  };

  const makeVars = (peers: ReturnType<typeof peerSchema>[]) => ({
    state: 'ready',
    reason: null,
    initial: { state: 'ready' },
    peers,
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
  });

  const startOnline = async (
    socket: FakeSocket,
    opts: {
      instance?: string;
      runId?: string;
      paused?: boolean;
      peers?: ReturnType<typeof peerSchema>[];
    } = {},
  ) => {
    const instance = opts.instance ?? 'inst-1';
    const runId = opts.runId ?? 'r1';
    const peers = opts.peers ?? [peerSchema('Engine')];
    const launcher_state = opts.paused ? pausedState(1, 100) : stateEvent(1);
    socket.send({
      ...helloMsg({
        instance,
        allowed: serverAllowed(1, alreadyRunning),
        session: summary({ launcher_state, variables: makeVars(peers) }, runId),
      }),
      stream_seq: nextSeq(),
    });
    socket.send({ type: 'synced', run_id: runId, last_seq: null, stream_seq: nextSeq() });
    await flush();
  };

  const sendValues = async (
    socket: FakeSocket,
    watchId: number,
    runId: string,
    peer: string,
    map: Record<string, boolean>,
    paused = false,
  ) => {
    socket.send({
      type: 'values',
      run_id: runId,
      watch_id: watchId,
      sim_ms: 100,
      paused,
      peers: { [peer]: { sample_ms: 100, values: map } },
    });
    await flush();
  };

  const sendOperation = async (
    socket: FakeSocket,
    runId: string,
    opSeq: number,
    state: string,
    peers: Record<string, unknown>,
  ) => {
    socket.send({
      type: 'operation',
      run_id: runId,
      stream_seq: nextSeq(),
      seq: opSeq,
      state,
      done: state !== 'sent' && state !== 'queued',
      peers,
    });
    await flush();
  };

  const watchMessages = (socket: FakeSocket) =>
    socket.sent.filter(
      (m): m is { type: 'watch'; id: number } =>
        typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    );

  const unwatchMessages = (socket: FakeSocket) =>
    socket.sent.filter(
      (m): m is { type: 'unwatch'; id: number } =>
        typeof m === 'object' && m !== null && (m as { type?: string }).type === 'unwatch',
    );

  return {
    sockets,
    http,
    front,
    nextSeq,
    flush,
    makeVars,
    startOnline,
    sendValues,
    sendOperation,
    watchMessages,
    unwatchMessages,
  };
}

describe('createBusGates (@vehicle-sil/gui-client/ui)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends one atomic 3-variable batch, tracks pending/applied/unknown passively while paused, and handles hidden/reconnect/restart/delayed replies', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    const outcomes: BusGateWriteOutcome[] = [];
    const gates = createBusGates(rig.front, {
      visible: false,
      onWriteResult: (d) => outcomes.push(d),
    });

    const sock1 = rig.sockets.sockets[0]!;
    sock1.open();
    await rig.startOnline(sock1, { paused: true });

    // Hidden initially -> 0 WS watches opened.
    expect(rig.watchMessages(sock1)).toHaveLength(0);
    expect(gates.state.get().rows).toHaveLength(1);
    expect(gates.state.get().rows[0]!.state.mode).toBe('unknown');

    // Show -> opens exactly 1 watch.
    gates.setVisible(true);
    await rig.flush();
    const w1 = rig.watchMessages(sock1);
    expect(w1).toHaveLength(1);

    await rig.sendValues(
      sock1,
      w1[0]!.id,
      'r1',
      'Engine',
      {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
      true,
    );
    expect(gates.state.get().rows[0]!.state.mode).toBe('connected');

    // Pin target at press time, switch to rx-cut -> 1 atomic 3-variable batch write with pinned target.
    const pin = gates.captureTarget('Engine');
    expect(pin).not.toBeNull();
    expect(gates.isTargetCurrent(pin)).toBe(true);
    expect(gates.selectMode('Engine', 'CAN1', 'rx-cut', { pin })).toBe(true);
    expect(gates.state.get().rows[0]!.writePhase).toBe('sending');
    expect(gates.state.get().rows[0]!.pressedMode).toBe('rx-cut');

    const req1 = rig.http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: 'r1',
      instance: 'inst-1',
      targets: { Engine: { incarnation: 'inc-Engine-1', connection_id: 1 } },
      writes: {
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
      },
    });
    req1.flush({ run_id: 'r1', operation: 10 });
    await rig.flush();
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');

    // Passive settlement while paused: stays queued past WRITE_TIMEOUT_MS without spurious timeout.
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS * 3);
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');
    expect(outcomes).toHaveLength(0);

    // Hide while queued closes watch (unwatch) without losing queued status; show reopens watch.
    gates.setVisible(false);
    await rig.flush();
    expect(rig.unwatchMessages(sock1)).toContainEqual({ type: 'unwatch', id: w1[0]!.id });
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');
    gates.setVisible(true);
    await rig.flush();
    expect(rig.watchMessages(sock1)).toHaveLength(2);

    // Apply op 10.
    await rig.sendOperation(sock1, 'r1', 10, 'applied', {
      Engine: {
        state: 'applied',
        applied_at_ms: 110,
        late: false,
        reason: null,
        applied_writes: 3,
        failed_write: null,
      },
    });
    expect(gates.state.get().rows[0]!.writePhase).toBe('applied');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ok: true, seq: 10, mode: 'rx-cut', applied_at_ms: 110 });

    // Disconnect while a write is in flight -> marks row and host unknown, closes watch, suppresses pre-sync watch.
    expect(gates.selectMode('Engine', 'CAN1', 'tx-cut')).toBe(true);
    rig.http.expectOne('api/write'); // leave unanswered while socket drops
    sock1.close();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await rig.flush();
    expect(gates.state.get().rows[0]!.writePhase).toBe('unknown');
    expect(gates.state.get().writePhase).toBe('unknown');
    expect(gates.state.get().rows[0]!.block).toBe('disconnected');
    expect(gates.isTargetCurrent(pin)).toBe(false);

    // Reconnect: hello before synced opens 0 watches.
    await vi.advanceTimersByTimeAsync(2000);
    const sock2 = rig.sockets.sockets[rig.sockets.sockets.length - 1]!;
    sock2.open();
    sock2.send({
      ...helloMsg({
        instance: 'inst-1',
        allowed: serverAllowed(2, alreadyRunning),
        session: summary(
          { launcher_state: stateEvent(2), variables: rig.makeVars([peerSchema('Engine')]) },
          'r1',
        ),
      }),
      stream_seq: rig.nextSeq(),
    });
    await rig.flush();
    expect(rig.watchMessages(sock2)).toHaveLength(0);

    // Synced -> reopens watch cleanly.
    sock2.send({ type: 'synced', run_id: 'r1', last_seq: null, stream_seq: rig.nextSeq() });
    await rig.flush();
    expect(rig.watchMessages(sock2)).toHaveLength(1);

    // Same-name ECU restart (including A -> B -> A round trip) invalidates old pin and isolates delayed reply.
    const pinBeforeRestart = gates.captureTarget('Engine');
    expect(pinBeforeRestart).not.toBeNull();
    expect(gates.selectMode('Engine', 'CAN1', 'disconnected', { pin: pinBeforeRestart })).toBe(
      true,
    );
    const delayedReq = rig.http.expectOne('api/write');
    expect(gates.state.get().rows[0]!.writePhase).toBe('sending');

    // A -> B -> A in the same WS batch invalidates pinBeforeRestart and resets row pending state.
    sock2.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 }),
      ]),
    });
    sock2.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-1', connection_id: 1 }),
      ]),
    });
    await rig.flush();
    expect(gates.isTargetCurrent(pinBeforeRestart)).toBe(false);
    expect(gates.state.get().rows[0]!.writePhase).toBe('idle');
    expect(gates.selectMode('Engine', 'CAN1', 'rx-cut', { pin: pinBeforeRestart })).toBe(false);
    rig.http.expectNone('api/write');

    // Delayed reply for the pre-restart request must not overwrite the restarted row's idle state.
    delayedReq.flush({ run_id: 'r1', operation: 12 });
    await rig.flush();
    expect(gates.state.get().rows[0]!.writePhase).toBe('idle');

    gates.close();
    rig.front.close();
  });

  it('guards re-entrant close() inside state subscriber before sending POST api/write and rejects invalid periodMs', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    expect(() => createBusGates(rig.front, { periodMs: 5 })).toThrow(ActionError);

    const gates = createBusGates(rig.front);
    const sock = rig.sockets.sockets[0]!;
    sock.open();
    await rig.startOnline(sock);

    const stopSub = gates.state.subscribe((snap) => {
      if (snap.rows[0]?.writePhase === 'sending') {
        gates.close();
      }
    });
    expect(gates.selectMode('Engine', 'CAN1', 'rx-cut')).toBe(false);
    rig.http.expectNone('api/write');
    stopSub();
    rig.front.close();
  });

  it('minimal custom GUI example uses display + button actions only, matching all invariants', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    const sock = rig.sockets.sockets[0]!;
    sock.open();
    await rig.startOnline(sock);

    // Minimal custom GUI author code: display + press-time pin + mode switch + cleanup.
    const rendered: string[] = [];
    const gates = createBusGates(rig.front);
    let heldPin = gates.captureTarget('Engine');
    const stopRender = watch(gates.state, (snap) => {
      const r = snap.rows[0];
      if (!r) return;
      rendered.push(
        `${r.gate.peer}/${r.gate.network}:mode=${r.state.mode},pressed=${r.pressedMode},phase=${r.writePhase},block=${r.block ?? 'none'}`,
      );
    });
    const onPress = (peer: string) => {
      heldPin = gates.captureTarget(peer);
    };
    const onClick = (peer: string, net: string, mode: BusGateTargetMode) =>
      gates.selectMode(peer, net, mode, { pin: heldPin });

    // Test 3 flush check
    await rig.flush();
    const w1 = rig.watchMessages(sock);
    expect(w1).toHaveLength(1);
    await rig.sendValues(sock, w1[0]!.id, 'r1', 'Engine', {
      'ecu.connected': true,
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });

    // Normal click sends 1 atomic write and reaches applied.
    onPress('Engine');
    expect(onClick('Engine', 'CAN1', 'rx-cut')).toBe(true);
    rig.http.expectOne('api/write').flush({ run_id: 'r1', operation: 50 });
    await rig.flush();
    await rig.sendOperation(sock, 'r1', 50, 'applied', {
      Engine: {
        state: 'applied',
        applied_at_ms: 140,
        late: false,
        reason: null,
        applied_writes: 3,
        failed_write: null,
      },
    });
    expect(rendered[rendered.length - 1]).toContain('phase=applied');

    // Held press across peer restart sends 0 writes.
    onPress('Engine');
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 }),
      ]),
    });
    await rig.flush();
    expect(onClick('Engine', 'CAN1', 'disconnected')).toBe(false);
    rig.http.expectNone('api/write');

    stopRender();
    gates.close();
    await rig.flush();
    expect(rig.unwatchMessages(sock)).toContainEqual({ type: 'unwatch', id: w1[0]!.id });
    rig.front.close();
  });

  it('retains in-flight writes across setGates() filters, surfaces ecu.connected override, and distinguishes not-applied vs unknown cancelled outcomes', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    const gates = createBusGates(rig.front);
    const sock = rig.sockets.sockets[0]!;
    sock.open();
    await rig.startOnline(sock, { paused: true });
    await rig.flush();

    const w1 = rig.watchMessages(sock);
    expect(w1).toHaveLength(1);
    await rig.sendValues(
      sock,
      w1[0]!.id,
      'r1',
      'Engine',
      {
        'ecu.connected': false,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
      true,
    );
    expect(gates.state.get().rows[0]!.state.overriddenByEcu).toBe(true);
    expect(gates.state.get().rows[0]!.state.effectiveTx).toBe(false);
    expect(gates.state.get().rows[0]!.state.effectiveRx).toBe(false);
    expect(gates.state.get().rows[0]!.state.mode).toBe('connected');

    const discovered = gates.state.get().rows[0]!.gate;
    expect(gates.selectMode('Engine', 'CAN1', 'rx-cut')).toBe(true);
    rig.http.expectOne('api/write').flush({ run_id: 'r1', operation: 60 });
    await rig.flush();
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');

    // Narrow filter to [] then restore -> queued write preserved.
    gates.setGates([]);
    expect(gates.state.get().rows).toHaveLength(0);
    gates.setGates([discovered]);
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');
    expect(gates.state.get().rows[0]!.pendingMode).toBe('rx-cut');

    // Cancelled with applied_writes: 0 -> confirmed not-applied.
    await rig.sendOperation(sock, 'r1', 60, 'cancelled', {
      Engine: {
        state: 'cancelled',
        applied_at_ms: null,
        late: false,
        reason: 'the simulation ended',
        applied_writes: 0,
        failed_write: null,
      },
    });
    expect(gates.state.get().rows[0]!.writePhase).toBe('not-applied');

    // Cancelled with applied_writes: null -> unknown.
    expect(gates.selectMode('Engine', 'CAN1', 'tx-cut')).toBe(true);
    rig.http.expectOne('api/write').flush({ run_id: 'r1', operation: 61 });
    await rig.flush();
    await rig.sendOperation(sock, 'r1', 61, 'cancelled', {
      Engine: {
        state: 'cancelled',
        applied_at_ms: null,
        late: false,
        reason: 'the simulation ended',
        applied_writes: null,
        failed_write: null,
      },
    });
    expect(gates.state.get().rows[0]!.writePhase).toBe('unknown');

    gates.close();
    rig.front.close();
  });

  it('republishes valid row.target after same-batch fast ECU restart, resets wedged writes on same-batch connecting->ready, invalidates pins across online->connecting->online resync, rejects stale explicit target, and blocks vanished explicit peer', async () => {
    vi.useFakeTimers();
    const sockets = new FakeWebSockets();
    const http = new FakeHttp();
    let streamSeq = 0;
    const nextSeq = () => ++streamSeq;

    // Use default BATCH_MS so multi-message WS batches exercise real batch coalescing.
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      http: http.transport,
      socket: sockets.factory,
      batchMs: BATCH_MS,
    });
    http.expectOne('api/app').flush(buildProtocolExample('app'));
    const flushBatch = async () => {
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      await Promise.resolve();
      await Promise.resolve();
    };
    const makeVars = (peers: ReturnType<typeof peerSchema>[], state = 'ready') => ({
      state,
      reason: null,
      initial: { state: state === 'ready' ? 'ready' : 'pending' },
      peers,
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
    });

    const gates = createBusGates(front);
    const sock = sockets.sockets[0]!;
    sock.open();
    sock.send({
      ...helloMsg({
        instance: 'inst-1',
        allowed: serverAllowed(1, alreadyRunning),
        session: summary(
          { launcher_state: stateEvent(1), variables: makeVars([peerSchema('Engine')]) },
          'r1',
        ),
      }),
      stream_seq: nextSeq(),
    });
    sock.send({ type: 'synced', run_id: 'r1', last_seq: null, stream_seq: nextSeq() });
    await flushBatch();

    // B1: Ordinary fast ECU restart (connected:false -> connected:true new incarnation) in one BATCH_MS batch.
    const pinBeforeRestart = gates.captureTarget('Engine');
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: nextSeq(),
      variables: makeVars([
        peerSchema('Engine', { connected: false, incarnation: 'inc-Engine-1', connection_id: 1 }),
      ]),
    });
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: nextSeq(),
      variables: makeVars([
        peerSchema('Engine', { connected: true, incarnation: 'inc-Engine-2', connection_id: 2 }),
      ]),
    });
    await flushBatch();
    expect(gates.isTargetCurrent(pinBeforeRestart)).toBe(false);
    const rowAfterRestart = gates.state.get().rows[0]!;
    expect(gates.isTargetCurrent(rowAfterRestart.target)).toBe(true);
    expect(gates.selectMode('Engine', 'CAN1', 'rx-cut', { pin: rowAfterRestart.target })).toBe(
      true,
    );
    const req1 = http.expectOne('api/write');
    expect(req1.request.body).toMatchObject({
      targets: { Engine: { incarnation: 'inc-Engine-2', connection_id: 2 } },
    });

    // B2: Same-batch variables.state ready -> connecting -> ready while sending resets row cleanly (never wedges).
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: nextSeq(),
      variables: makeVars([], 'connecting'),
    });
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: nextSeq(),
      variables: makeVars(
        [peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 })],
        'ready',
      ),
    });
    await flushBatch();
    expect(gates.state.get().rows[0]!.writePhase).toBe('idle');
    expect(gates.state.get().rows[0]!.busy).toBe(false);
    expect(gates.state.get().rows[0]!.disabled).toBe(false);
    expect(gates.isTargetCurrent(gates.state.get().rows[0]!.target)).toBe(true);
    req1.flush({ run_id: 'r1', operation: 30 });
    await flushBatch();
    expect(gates.state.get().rows[0]!.writePhase).toBe('idle');

    // B5: Link resync (online -> connecting -> online via hello + synced without offline) invalidates old pin.
    const pinBeforeResync = gates.captureTarget('Engine');
    sock.send({
      ...helloMsg({
        instance: 'inst-1',
        allowed: serverAllowed(2, alreadyRunning),
        session: summary(
          {
            launcher_state: stateEvent(2),
            variables: makeVars([
              peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 }),
            ]),
          },
          'r1',
        ),
      }),
      stream_seq: nextSeq(),
    });
    await flushBatch();
    expect(front.status.get().link).toBe('connecting');
    sock.send({ type: 'synced', run_id: 'r1', last_seq: null, stream_seq: nextSeq() });
    await flushBatch();
    expect(front.status.get().link).toBe('online');
    expect(gates.isTargetCurrent(pinBeforeResync)).toBe(false);
    expect(gates.isTargetCurrent(gates.state.get().rows[0]!.target)).toBe(true);

    // B4: Stale explicit selectOptions.target is rejected synchronously with 0 writes and 0 state mutation.
    expect(
      gates.selectMode('Engine', 'CAN1', 'tx-cut', {
        target: { instance: 'inst-1', run_id: 'r-old' },
      }),
    ).toBe(false);
    http.expectNone('api/write');
    expect(gates.state.get().rows[0]!.writePhase).toBe('idle');
    expect(gates.state.get().rows[0]!.problem).toBeNull();

    // Note 1: Explicit setGates() whose peer disappeared under ready variables reports peer-disconnected.
    const explicitGate = gates.state.get().rows[0]!.gate;
    gates.setGates([explicitGate]);
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: nextSeq(),
      variables: makeVars([]),
    });
    await flushBatch();
    expect(gates.state.get().rows[0]!.block).toBe('peer-disconnected');
    expect(gates.state.get().rows[0]!.canWrite).toBe(false);
    expect(gates.state.get().rows[0]!.target).toBeNull();
    expect(gates.selectMode('Engine', 'CAN1', 'disconnected')).toBe(false);
    http.expectNone('api/write');

    gates.close();
    front.close();
  });

  it('emits one settled live snapshot on initial connect and never orphans writes initiated from reactive subscribers during multi-message batches', async () => {
    vi.useFakeTimers();
    for (const batchMs of [BATCH_MS, 0]) {
      const sockets = new FakeWebSockets();
      const http = new FakeHttp();
      let streamSeq = 0;
      const nextSeq = () => ++streamSeq;

      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:8765/',
        http: http.transport,
        socket: sockets.factory,
        batchMs,
      });
      http.expectOne('api/app').flush(buildProtocolExample('app'));
      const flushBatch = async () => {
        await vi.advanceTimersByTimeAsync(batchMs);
        await Promise.resolve();
        await Promise.resolve();
      };
      const makeVars = (peers: ReturnType<typeof peerSchema>[], state = 'ready') => ({
        state,
        reason: null,
        initial: { state: state === 'ready' ? 'ready' : 'pending' },
        peers,
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      });

      const gates = createBusGates(front);
      let liveEmits = 0;
      let oneShotPin: ReturnType<typeof gates.captureTarget> = null;
      const stopOneShot = gates.state.subscribe((snap) => {
        if (snap.live && snap.rows[0]?.canWrite) {
          liveEmits += 1;
          if (!oneShotPin) {
            oneShotPin = snap.rows[0].target;
          }
        }
      });

      const sock = sockets.sockets[0]!;
      sock.open();
      sock.send({
        ...helloMsg({
          instance: 'inst-1',
          allowed: serverAllowed(1, alreadyRunning),
          session: summary(
            { launcher_state: stateEvent(1), variables: makeVars([peerSchema('Engine')]) },
            'r1',
          ),
        }),
        stream_seq: nextSeq(),
      });
      sock.send({ type: 'synced', run_id: 'r1', last_seq: null, stream_seq: nextSeq() });
      await flushBatch();
      stopOneShot();

      // D1 / E1: Initial [hello, synced] emits exactly 1 live snapshot with an immediately valid pin.
      expect(liveEmits).toBe(1);
      expect(oneShotPin).not.toBeNull();
      expect(gates.isTargetCurrent(oneShotPin)).toBe(true);
      expect(oneShotPin).toBe(gates.state.get().rows[0]!.target);

      // D2: Reactive subscriber calling selectMode inside same-batch fast ECU restart keeps write tracked & locked.
      let triggeredRestartWrite = false;
      const stopRestartSub = gates.state.subscribe((snap) => {
        const row = snap.rows[0];
        if (!triggeredRestartWrite && row?.target?.peerTarget?.incarnation === 'inc-Engine-2') {
          triggeredRestartWrite = true;
          expect(gates.selectMode('Engine', 'CAN1', 'rx-cut', { pin: row.target })).toBe(true);
        }
      });
      sock.send({
        type: 'variables',
        run_id: 'r1',
        stream_seq: nextSeq(),
        variables: makeVars([
          peerSchema('Engine', { connected: false, incarnation: 'inc-Engine-1', connection_id: 1 }),
        ]),
      });
      sock.send({
        type: 'variables',
        run_id: 'r1',
        stream_seq: nextSeq(),
        variables: makeVars([
          peerSchema('Engine', { connected: true, incarnation: 'inc-Engine-2', connection_id: 2 }),
        ]),
      });
      await flushBatch();
      stopRestartSub();

      expect(triggeredRestartWrite).toBe(true);
      expect(gates.state.get().rows[0]!.writePhase).toBe('sending');
      expect(gates.state.get().rows[0]!.busy).toBe(true);
      expect(gates.selectMode('Engine', 'CAN1', 'tx-cut')).toBe(false);
      const req1 = http.expectOne('api/write');
      req1.flush({ run_id: 'r1', operation: 77 });
      await flushBatch();
      expect(gates.state.get().rows[0]!.writePhase).toBe('queued');

      // D3: Reactive subscriber calling selectMode inside same-batch [connecting, ready] keeps write tracked.
      let triggeredReadyWrite = false;
      const stopReadySub = gates.state.subscribe((snap) => {
        const row = snap.rows[0];
        if (!triggeredReadyWrite && snap.live && row?.canWrite && row.writePhase === 'idle') {
          triggeredReadyWrite = true;
          expect(gates.selectMode('Engine', 'CAN1', 'disconnected', { pin: row.target })).toBe(
            true,
          );
        }
      });
      sock.send({
        type: 'variables',
        run_id: 'r1',
        stream_seq: nextSeq(),
        variables: makeVars([], 'connecting'),
      });
      sock.send({
        type: 'variables',
        run_id: 'r1',
        stream_seq: nextSeq(),
        variables: makeVars(
          [peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 })],
          'ready',
        ),
      });
      await flushBatch();
      stopReadySub();

      expect(triggeredReadyWrite).toBe(true);
      expect(gates.state.get().rows[0]!.writePhase).toBe('sending');
      const req2 = http.expectOne('api/write');
      req2.flush({ run_id: 'r1', operation: 88 });
      await flushBatch();
      expect(gates.state.get().rows[0]!.writePhase).toBe('queued');

      // P5g: Same-batch [hello(variables.state: connecting), variables(ready), synced] resets prior queued write.
      sock.send({
        ...helloMsg({
          instance: 'inst-1',
          allowed: serverAllowed(2, alreadyRunning),
          session: summary(
            {
              launcher_state: stateEvent(2),
              variables: makeVars(
                [peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 })],
                'connecting',
              ),
            },
            'r1',
          ),
        }),
        stream_seq: nextSeq(),
      });
      sock.send({
        type: 'variables',
        run_id: 'r1',
        stream_seq: nextSeq(),
        variables: makeVars(
          [peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2 })],
          'ready',
        ),
      });
      sock.send({ type: 'synced', run_id: 'r1', last_seq: null, stream_seq: nextSeq() });
      await flushBatch();
      expect(gates.state.get().rows[0]!.writePhase).toBe('idle');
      expect(gates.isTargetCurrent(gates.state.get().rows[0]!.target)).toBe(true);

      gates.close();
      front.close();
    }
  });

  it('drops stale bus-gate readings to unknown while a peer is disconnected and recovers after restart', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    const gates = createBusGates(rig.front);

    const sock = rig.sockets.sockets[0]!;
    sock.open();
    await rig.startOnline(sock, {
      peers: [
        peerSchema('Engine', { incarnation: 'inc-Engine-1', connection_id: 1, connected: true }),
        peerSchema('Body', { incarnation: 'inc-Body-1', connection_id: 1, connected: true }),
      ],
    });

    const watchId = rig.watchMessages(sock)[0]!.id;
    await rig.sendValues(sock, watchId, 'r1', 'Engine', {
      'ecu.connected': true,
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    await rig.sendValues(sock, watchId, 'r1', 'Body', {
      'ecu.connected': true,
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });

    expect(gates.state.get().rows[0]!.state).toEqual({
      mode: 'connected',
      effectiveTx: true,
      effectiveRx: true,
      overriddenByEcu: false,
    });
    expect(gates.state.get().rows[0]!.pressedMode).toBe('connected');

    // Engine disconnects while the run continues: stale values must not stay shown as connected.
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-1', connection_id: 1, connected: false }),
        peerSchema('Body', { incarnation: 'inc-Body-1', connection_id: 1, connected: true }),
      ]),
    });
    await rig.flush();

    const engineStopped = gates.state.get().rows[0]!;
    expect(engineStopped.block).toBe('peer-disconnected');
    expect(engineStopped.state).toEqual({
      mode: 'unknown',
      effectiveTx: null,
      effectiveRx: null,
      overriddenByEcu: false,
    });
    expect(engineStopped.pressedMode).toBe('unknown');
    expect(engineStopped.canWrite).toBe(false);
    expect(engineStopped.disabled).toBe(true);

    // Other connected peers stay live and unaffected.
    const bodyWhileEngineStopped = gates.state.get().rows[1]!;
    expect(bodyWhileEngineStopped.block).toBeNull();
    expect(bodyWhileEngineStopped.state).toEqual({
      mode: 'connected',
      effectiveTx: true,
      effectiveRx: true,
      overriddenByEcu: false,
    });

    // Engine restarts with a new generation and reports live values -> recovers cleanly.
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2, connected: true }),
        peerSchema('Body', { incarnation: 'inc-Body-1', connection_id: 1, connected: true }),
      ]),
    });
    await rig.flush();
    expect(gates.state.get().rows[0]!.block).toBeNull();
    expect(gates.state.get().rows[0]!.state.mode).toBe('unknown');

    await rig.sendValues(sock, watchId, 'r1', 'Engine', {
      'ecu.connected': true,
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    const engineRecovered = gates.state.get().rows[0]!;
    expect(engineRecovered.block).toBeNull();
    expect(engineRecovered.state).toEqual({
      mode: 'connected',
      effectiveTx: true,
      effectiveRx: true,
      overriddenByEcu: false,
    });
    expect(engineRecovered.pressedMode).toBe('connected');
    expect(engineRecovered.canWrite).toBe(true);
    expect(engineRecovered.disabled).toBe(false);

    gates.close();
    rig.front.close();
  });

  it('never bounces through stale prior-generation values on ECU restart and allows reactive selectMode for the prior mode', async () => {
    vi.useFakeTimers();
    const rig = makeRig();
    const gates = createBusGates(rig.front);

    const sock = rig.sockets.sockets[0]!;
    sock.open();
    await rig.startOnline(sock, {
      peers: [
        peerSchema('Engine', { incarnation: 'inc-Engine-1', connection_id: 1, connected: true }),
      ],
    });

    const watchId = rig.watchMessages(sock)[0]!.id;
    await rig.sendValues(sock, watchId, 'r1', 'Engine', {
      'ecu.connected': true,
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    expect(gates.state.get().rows[0]!.state.mode).toBe('connected');

    // Engine stops while the run continues.
    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-1', connection_id: 1, connected: false }),
      ]),
    });
    await rig.flush();
    expect(gates.state.get().rows[0]!.state.mode).toBe('unknown');

    // Observe every synchronous emission during restart (before new values arrive) and reactively
    // select the same mode ('connected') that was active in inc-Engine-1.
    const observedModesOnRestart: string[] = [];
    let reactiveSelectResult: boolean | null = null;
    const stopSub = gates.state.subscribe((snap) => {
      const row = snap.rows[0];
      if (!row) return;
      observedModesOnRestart.push(row.state.mode);
      if (reactiveSelectResult === null && row.target?.peerTarget?.incarnation === 'inc-Engine-2') {
        reactiveSelectResult = gates.selectMode('Engine', 'CAN1', 'connected', {
          pin: row.target,
        });
      }
    });

    sock.send({
      type: 'variables',
      run_id: 'r1',
      stream_seq: rig.nextSeq(),
      variables: rig.makeVars([
        peerSchema('Engine', { incarnation: 'inc-Engine-2', connection_id: 2, connected: true }),
      ]),
    });
    await rig.flush();
    stopSub();

    // Must never transiently emit 'connected' from stale inc-Engine-1 cached values.
    expect(observedModesOnRestart.length).toBeGreaterThan(0);
    expect(observedModesOnRestart.every((mode) => mode === 'unknown')).toBe(true);

    // Reactive selectMode for the prior mode must not be falsely suppressed as a no-op.
    expect(reactiveSelectResult).toBe(true);
    expect(gates.state.get().rows[0]!.writePhase).toBe('sending');
    const writeReq = rig.http.expectOne('api/write');
    expect(writeReq.request.body).toEqual({
      run_id: 'r1',
      instance: 'inst-1',
      writes: {
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': true,
        },
      },
      targets: { Engine: { incarnation: 'inc-Engine-2', connection_id: 2 } },
    });
    writeReq.flush({ run_id: 'r1', operation: 91 });
    await rig.flush();
    expect(gates.state.get().rows[0]!.writePhase).toBe('queued');

    gates.close();
    rig.front.close();
  });
});
