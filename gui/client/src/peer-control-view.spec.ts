// Unit tests for `createPeerControlView` (`@vehicle-sil/gui-client/ui`):
// per-peer operability projection, structural deduplication, Readable<T> subscription contract,
// execution-time target pinning (`captureAction` / `isActionCurrent`), and PeerOpTracker integration.
import { BATCH_MS } from './connection';
import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { ActionError, type Front } from './index';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets, type FakeSocket } from './testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
} from './testing/front-harness';
import { createPeerControlView, createPeerOpTracker, type PeerActionPin } from './ui';

interface TestRig {
  readonly front: Front;
  readonly http: FakeHttp;
  readonly socket: FakeSocket;
  streamSeq: number;
  eventSeq: number;
  stateRev: number;
  runId: string;
}

function defaultCheckParticipants() {
  return [
    {
      name: 'SimulationController',
      role: 'controller',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: false,
      command: [],
    },
    {
      name: 'Engine',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['engine'],
    },
    {
      name: 'Dashboard',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['dashboard'],
    },
    {
      name: 'StandbyEcu',
      role: 'ecu',
      enabled: false,
      status: 'disabled',
      manual: false,
      describe: true,
      command: ['standby'],
    },
    {
      name: 'DisabledNoEvidence',
      role: 'ecu',
      enabled: false,
      status: 'disabled',
      manual: false,
      describe: false,
      command: ['disabled'],
    },
    {
      name: 'ManualEcu',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: true,
      describe: true,
      command: ['manual'],
    },
    {
      name: 'BridgePeer',
      role: 'bridge',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['bridge'],
    },
    {
      name: 'NoControlEcu',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['nocontrol'],
    },
  ];
}

function varsMsg(
  runId: string,
  peers: {
    name: string;
    connected: boolean;
    incarnation?: string;
    connection_id?: number;
  }[],
  state: 'ready' | 'connecting' | 'failed' = 'ready',
) {
  return {
    type: 'variables',
    run_id: runId,
    variables: {
      state,
      reason: state === 'ready' ? null : `variables ${state}`,
      initial: { state: state === 'ready' ? 'ready' : 'pending' },
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
      peers: peers.map((p) => ({
        name: p.name,
        connected: p.connected,
        step0_eligible: true,
        ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
        ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
        variables: [],
      })),
    },
  };
}

function partEvent(rig: TestRig, runId: string, name: string, state: string) {
  const seq = ++rig.eventSeq;
  return {
    type: 'event',
    run_id: runId,
    seq,
    event: {
      event: 'participant',
      seq,
      t_ms: seq * 10,
      name,
      state,
      pid: state === 'ended' ? null : seq,
      ...(state === 'ended' ? { exit_code: 0, signal: null } : {}),
    },
  };
}

async function deliver(rig: TestRig, ...msgs: Record<string, unknown>[]): Promise<void> {
  for (const msg of msgs) {
    rig.socket.send(
      msg['stream_seq'] === undefined ? { ...msg, stream_seq: ++rig.streamSeq } : msg,
    );
  }
  await vi.advanceTimersByTimeAsync(BATCH_MS);
}

async function createRig(onError?: (error: unknown) => void): Promise<TestRig> {
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:18765/',
    token: 'tok',
    batchMs: BATCH_MS,
    onError,
    http: http.transport,
    socket: sockets.factory,
  });
  await vi.advanceTimersByTimeAsync(0);
  http.expectOne('api/app').flush({
    vehicle_sil_gui: 7,
    version: '0.15.0',
    instance: 'inst-1',
    file: 'sim.yaml',
    limits: { step_ms_max: 10000, speed_min: 0.1, speed_max: 100, speed_default: 1 },
  });
  const socket = sockets.last();
  socket.open();

  const rig: TestRig = {
    front,
    http,
    socket,
    streamSeq: 0,
    eventSeq: 10,
    stateRev: 1,
    runId: 'run-1',
  };

  const ls = stateEvent(1);
  const sess = summary(
    {
      launcher_state: ls,
      allowed: serverAllowed(1, alreadyRunning),
      check: { ok: true, participants: defaultCheckParticipants() },
      participants: [
        { name: 'Engine', state: 'joined', manual: false },
        { name: 'Dashboard', state: 'ended', manual: false },
        { name: 'StandbyEcu', state: 'disabled', manual: false },
        { name: 'DisabledNoEvidence', state: 'disabled', manual: false },
        { name: 'ManualEcu', state: 'manual', manual: true },
        { name: 'BridgePeer', state: 'joined', manual: false },
        {
          name: 'NoControlEcu',
          state: 'ended',
          manual: false,
          control_link: { state: 'not_offered' },
        },
      ],
    },
    rig.runId,
  );
  await deliver(
    rig,
    helloMsg({ instance: 'inst-1', session: sess, allowed: serverAllowed(1, alreadyRunning) }),
    { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: ls },
    { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
    varsMsg(rig.runId, [
      { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
      { name: 'Dashboard', connected: false },
    ]),
  );
  return rig;
}

describe('createPeerControlView', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('projects operability across running, scenario, handover, launching, ineligible, standby, dynamic diagnostic, not-ready, offline, and missing stop target states', async () => {
    const rig = await createRig();
    const tracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker });
    try {
      // 1. Running: connected Engine -> stop with stopTarget; stopped Dashboard & standby StandbyEcu -> start.
      // Ineligible SimulationController / ManualEcu / BridgePeer / DisabledNoEvidence / NoControlEcu excluded.
      let snap = view.state.get();
      expect(snap.blocked).toBeNull();
      expect(snap.peers.map((r) => r.name)).toEqual(['Engine', 'Dashboard', 'StandbyEcu']);

      const engine = snap.peer('Engine');
      expect(engine.state).toBe('connected');
      expect(engine.connected).toBe(true);
      expect(engine.action).toBe('stop');
      expect(engine.canAct).toBe(true);
      expect(engine.stopTarget).toEqual({ incarnation: 'eng-1', connection_id: 1 });
      expect(engine.reason).toBeNull();

      const dash = snap.peer('Dashboard');
      expect(dash.state).toBe('stopped');
      expect(dash.action).toBe('start');
      expect(dash.canAct).toBe(true);
      expect(dash.stopTarget).toBeNull();

      const standby = snap.peer('StandbyEcu');
      expect(standby.state).toBe('stopped');
      expect(standby.controllable).toBe(true);
      expect(standby.action).toBe('start');

      for (const ineligible of [
        'SimulationController',
        'ManualEcu',
        'BridgePeer',
        'DisabledNoEvidence',
        'NoControlEcu',
      ]) {
        const row = snap.peer(ineligible);
        expect(row.controllable, `${ineligible} controllable`).toBe(false);
        expect(row.state, `${ineligible} state`).toBe('uncontrollable');
        expect(row.action, `${ineligible} action`).toBeNull();
        expect(row.reason?.code, `${ineligible} reason`).toBe('not-controllable');
      }

      // 2. Scenario running blocks peer actions while global Stop remains available.
      rig.stateRev += 1;
      const scenarioLs = stateEvent(
        rig.stateRev,
        { scenario: true },
        { write: refusal('scenario-running', 'scenario is running') },
      );
      const scenarioSess = summary(
        {
          launcher_state: scenarioLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          scenario: {
            file: 's.yaml',
            name: 's',
            status: 'running',
            handed_over: false,
            over_at_ms: null,
            steps: [],
          },
          participants: [
            { name: 'Engine', state: 'joined', manual: false },
            { name: 'Dashboard', state: 'ended', manual: false },
          ],
        },
        rig.runId,
      );
      await deliver(
        rig,
        {
          type: 'session',
          session: scenarioSess,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
        },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: scenarioLs },
      );
      snap = view.state.get();
      expect(snap.blocked?.code).toBe('scenario-running');
      expect(snap.peer('Engine').action).toBeNull();
      expect(snap.peer('Dashboard').action).toBeNull();
      expect(rig.front.controls.get().stop.ok).toBe(true);

      // 3. Scenario handover re-enables individual peer actions.
      rig.stateRev += 1;
      const handoverLs = stateEvent(rig.stateRev, { scenario: false });
      const handoverSess = summary(
        {
          launcher_state: handoverLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          scenario: {
            file: 's.yaml',
            name: 's',
            status: 'passed',
            handed_over: true,
            over_at_ms: 500,
            steps: [],
          },
          participants: [
            { name: 'Engine', state: 'joined', manual: false },
            { name: 'Dashboard', state: 'ended', manual: false },
          ],
        },
        rig.runId,
      );
      await deliver(
        rig,
        {
          type: 'session',
          session: handoverSess,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
        },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: handoverLs },
      );
      snap = view.state.get();
      expect(snap.blocked).toBeNull();
      expect(snap.peer('Engine').action).toBe('stop');
      expect(snap.peer('Dashboard').action).toBe('start');

      // 4. Another client launching Dashboard (started before variables connect) blocks Start.
      await deliver(rig, partEvent(rig, rig.runId, 'Dashboard', 'started'));
      snap = view.state.get();
      expect(snap.peer('Dashboard').state).toBe('launching');
      expect(snap.peer('Dashboard').launching).toBe(true);
      expect(snap.peer('Dashboard').action).toBeNull();
      expect(snap.peer('Dashboard').reason?.code).toBe('peer-launching');

      await deliver(rig, partEvent(rig, rig.runId, 'Dashboard', 'ended'));
      expect(view.state.get().peer('Dashboard').action).toBe('start');

      // 5. Dynamic diagnostic peer (absent from session.check): Stop while connected, excluded once stopped.
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          { name: 'Dashboard', connected: false },
          { name: 'DiagA', connected: true, incarnation: 'diag-1', connection_id: 7 },
        ]),
      );
      snap = view.state.get();
      expect(snap.peers.map((r) => r.name)).toContain('DiagA');
      expect(snap.peer('DiagA').controllable).toBe(true);
      expect(snap.peer('DiagA').action).toBe('stop');
      expect(snap.peer('DiagA').stopTarget).toEqual({ incarnation: 'diag-1', connection_id: 7 });

      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          { name: 'Dashboard', connected: false },
          { name: 'DiagA', connected: false },
        ]),
      );
      snap = view.state.get();
      expect(snap.peers.map((r) => r.name)).not.toContain('DiagA');
      expect(snap.peer('DiagA').controllable).toBe(false);
      expect(snap.peer('DiagA').action).toBeNull();

      // 6. Connected peer missing valid incarnation / connection_id cannot Stop.
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: '', connection_id: 0 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      snap = view.state.get();
      expect(snap.peer('Engine').state).toBe('connected');
      expect(snap.peer('Engine').stopTarget).toBeNull();
      expect(snap.peer('Engine').action).toBeNull();
      expect(snap.peer('Engine').reason?.code).toBe('missing-target');

      // Restore valid Engine target, then test variables.state !== 'ready'.
      await deliver(
        rig,
        varsMsg(
          rig.runId,
          [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
            { name: 'Dashboard', connected: false },
          ],
          'connecting',
        ),
      );
      snap = view.state.get();
      expect(snap.blocked?.code).toBe('not-ready');
      expect(snap.peer('Engine').action).toBeNull();
      expect(snap.peer('Dashboard').action).toBeNull();

      await deliver(
        rig,
        varsMsg(
          rig.runId,
          [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
            { name: 'Dashboard', connected: false },
          ],
          'ready',
        ),
      );
      expect(view.state.get().blocked).toBeNull();
      expect(view.state.get().peer('Engine').action).toBe('stop');

      // 7. WebSocket disconnect marks every peer offline with connected: false and action: null.
      rig.socket.close();
      await vi.advanceTimersByTimeAsync(0);
      snap = view.state.get();
      expect(snap.blocked?.code).not.toBeNull();
      expect(snap.peer('Engine').state).toBe('offline');
      expect(snap.peer('Engine').connected).toBe(false);
      expect(snap.peer('Engine').action).toBeNull();
      expect(snap.peer('Dashboard').state).toBe('offline');
      expect(snap.peer('Dashboard').action).toBeNull();
    } finally {
      view.close();
      tracker.close();
      rig.front.close();
    }
  });

  it('eliminates spurious notifications on time ticks, values frames, identical variables payloads, single peer changes, and scenario transitions', async () => {
    const rig = await createRig();
    const tracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker });
    try {
      let notifications = 0;
      const off = view.state.subscribe(() => {
        notifications += 1;
      });

      // 10 time ticks with zero peer or control changes -> 0 notifications.
      for (let i = 1; i <= 10; i++) {
        const seq = ++rig.eventSeq;
        await deliver(rig, {
          type: 'event',
          run_id: rig.runId,
          seq,
          event: { event: 'time', seq, t_ms: i * 100, sim_ms: i * 100, actual_speed: 1.0 },
        });
      }
      expect(notifications).toBe(0);

      // 10 values frames -> 0 notifications.
      for (let i = 1; i <= 10; i++) {
        await deliver(rig, {
          type: 'values',
          run_id: rig.runId,
          watch_id: 1,
          sim_ms: 1000 + i * 10,
          paused: false,
          time_epoch: 1,
          peers: { Engine: { sample_ms: 1000 + i * 10, values: {} } },
        });
      }
      expect(notifications).toBe(0);

      // Single peer generation change -> strictly 1 notification (no duplicate front.peers + variables.state).
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(notifications).toBe(1);
      expect(view.state.get().peer('Engine').stopTarget).toEqual({
        incarnation: 'eng-2',
        connection_id: 2,
      });

      // Re-sending identical variables payload -> 0 notifications.
      notifications = 0;
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(notifications).toBe(0);

      // Single scenario-running batch -> strictly 1 notification.
      rig.stateRev += 1;
      const scenarioLs = stateEvent(
        rig.stateRev,
        { scenario: true },
        { write: refusal('scenario-running', 'scenario is running') },
      );
      const scenarioSess = summary(
        {
          launcher_state: scenarioLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          scenario: {
            file: 's.yaml',
            name: 's',
            status: 'running',
            handed_over: false,
            over_at_ms: null,
            steps: [],
          },
          participants: [
            { name: 'Engine', state: 'joined', manual: false },
            { name: 'Dashboard', state: 'ended', manual: false },
          ],
        },
        rig.runId,
      );
      await deliver(
        rig,
        {
          type: 'session',
          session: scenarioSess,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
        },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: scenarioLs },
      );
      expect(notifications).toBe(1);

      // Restore normal state before testing single participant(started) and composite batches.
      rig.stateRev += 1;
      const clearLs = stateEvent(rig.stateRev, { scenario: false });
      const clearSess = summary(
        {
          launcher_state: clearLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          participants: [
            { name: 'Engine', state: 'joined', manual: false },
            { name: 'Dashboard', state: 'ended', manual: false },
          ],
        },
        rig.runId,
      );
      await deliver(
        rig,
        {
          type: 'session',
          session: clearSess,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
        },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: clearLs },
      );

      // Single participant(Dashboard, started) -> strictly 1 notification with updated launchEpoch.
      const seenStarted: { state: string; launchEpoch: number }[] = [];
      const offStarted = view.state.subscribe((s) => {
        const row = s.peer('Dashboard');
        seenStarted.push({ state: row.state, launchEpoch: row.launchEpoch });
      });
      await deliver(rig, partEvent(rig, rig.runId, 'Dashboard', 'started'));
      expect(seenStarted).toEqual([{ state: 'launching', launchEpoch: 1 }]);

      // Composite batch [participant(started), variables(connected=true)] -> strictly 1 notification.
      seenStarted.length = 0;
      await deliver(
        rig,
        partEvent(rig, rig.runId, 'Dashboard', 'started'),
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: true, incarnation: 'dash-1', connection_id: 3 },
        ]),
      );
      expect(seenStarted).toEqual([{ state: 'connected', launchEpoch: 2 }]);
      offStarted();
      off();
    } finally {
      view.close();
      tracker.close();
      rig.front.close();
    }
  });

  it('honors Readable<T> contract: AbortSignal cleanup, SubscribeOptions validation, immediate throw cleanup, update onError routing, and post-close no-op', async () => {
    const errors: unknown[] = [];
    const rig = await createRig((err) => errors.push(err));
    const tracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker });
    try {
      // Pre-aborted signal never fires or registers.
      const pre = new AbortController();
      pre.abort();
      let preCalls = 0;
      view.state.subscribe(
        () => {
          preCalls += 1;
        },
        { signal: pre.signal, immediate: true },
      );
      expect(preCalls).toBe(0);

      // Active AbortSignal stops receiving updates after abort (0 leaks).
      const ac = new AbortController();
      let activeCalls = 0;
      view.state.subscribe(
        () => {
          activeCalls += 1;
        },
        { signal: ac.signal, immediate: true },
      );
      expect(activeCalls).toBe(1);
      ac.abort();

      // Invalid options rejected with ActionError.
      expect(() =>
        view.state.subscribe(() => undefined, { nope: true } as unknown as { immediate: boolean }),
      ).toThrow(ActionError);

      // Throwing immediate listener cleans up before rethrowing (never leaks into future updates).
      let immediateCalls = 0;
      expect(() =>
        view.state.subscribe(
          () => {
            immediateCalls += 1;
            throw new Error('immediate-boom');
          },
          { immediate: true },
        ),
      ).toThrow('immediate-boom');
      expect(immediateCalls).toBe(1);

      // Throwing update listener routes to client onError without blocking healthy subscribers.
      let healthyCalls = 0;
      view.state.subscribe(() => {
        throw new Error('update-boom');
      });
      view.state.subscribe(() => {
        healthyCalls += 1;
      });

      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(activeCalls).toBe(1);
      expect(immediateCalls).toBe(1);
      expect(healthyCalls).toBe(1);
      expect(errors.map(String)).toEqual(['Error: update-boom']);

      // After view.close(), invalid SubscribeOptions still throw ActionError, valid subscribe is
      // a no-op (even immediate: true), and existing subscribers are released and never fire.
      view.close();
      expect(() =>
        view.state.subscribe(() => undefined, { bogus: true } as unknown as { immediate: boolean }),
      ).toThrow(ActionError);
      let afterCloseCalls = 0;
      view.state.subscribe(
        () => {
          afterCloseCalls += 1;
        },
        { immediate: true },
      );
      expect(afterCloseCalls).toBe(0);
      expect(view.captureAction('Engine')).toBeNull();

      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-3', connection_id: 3 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(healthyCalls).toBe(1);
      expect(afterCloseCalls).toBe(0);
    } finally {
      view.close();
      tracker.close();
      rig.front.close();
    }
  });

  it('separates display from execution-time target pinning across ECU swaps, same-batch transient launches, round-trips, and run/link changes', async () => {
    const rig = await createRig();
    const tracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker });
    const otherView = createPeerControlView(rig.front, { tracker });
    try {
      // 1. ECU generation swap during held Stop press invalidates pin (0 HTTP sent).
      const stopPin = view.captureAction('Engine');
      expect(stopPin).toEqual({
        peer: 'Engine',
        action: 'stop',
        target: { instance: 'inst-1', run_id: 'run-1' },
        stopTarget: { incarnation: 'eng-1', connection_id: 1 },
      });
      expect(view.isActionCurrent(stopPin)).toBe(true);
      // Pin from another view instance or plain forged object is always rejected.
      expect(otherView.isActionCurrent(stopPin)).toBe(false);
      expect(view.isActionCurrent({ ...stopPin! } as PeerActionPin)).toBe(false);

      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(view.isActionCurrent(stopPin)).toBe(false);

      // 2. Same-batch disconnect -> reconnect to identical incarnation/connection_id invalidates Stop pin.
      const sameIdPin = view.captureAction('Engine');
      expect(sameIdPin?.action).toBe('stop');
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: false },
          { name: 'Dashboard', connected: false },
        ]),
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(view.isActionCurrent(sameIdPin)).toBe(false);

      // 2b. Same-batch peer omission from variables.peers -> reappearance with identical
      //     incarnation/connection_id also invalidates held Stop pin.
      const omitPin = view.captureAction('Engine');
      expect(omitPin?.action).toBe('stop');
      await deliver(
        rig,
        varsMsg(rig.runId, [{ name: 'Dashboard', connected: false }]),
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      expect(view.isActionCurrent(omitPin)).toBe(false);

      // 3. Same-batch transient started->ended and joined->ended advance launchEpoch and
      //    invalidate held Start presses (0 HTTP sent), whether checked via isActionCurrent()
      //    or row.launchEpoch directly, without requiring any external gesture helper.
      for (const transientState of ['started', 'joined'] as const) {
        const startPin = view.captureAction('Dashboard');
        expect(startPin?.action).toBe('start');
        const beforeLaunchEpoch = view.state.get().peer('Dashboard').launchEpoch;
        let notifyCount = 0;
        const off = view.state.subscribe(() => {
          notifyCount += 1;
        });
        await deliver(
          rig,
          partEvent(rig, rig.runId, 'Dashboard', transientState),
          partEvent(rig, rig.runId, 'Dashboard', 'ended'),
        );
        off();
        expect(notifyCount).toBe(1);
        expect(view.state.get().peer('Dashboard').launchEpoch).toBeGreaterThan(beforeLaunchEpoch);
        expect(view.isActionCurrent(startPin)).toBe(false);
        // Simulate click commit: guarded by isActionCurrent -> 0 HTTP requests.
        if (startPin && view.isActionCurrent(startPin)) {
          void tracker.start(startPin.peer, startPin.target);
        }
        rig.http.verify();
      }

      // 4. Same-batch started->joined advances launchEpoch and invalidates held Stop on connected
      //    Engine, while standalone joined on connected Engine neither bumps launchEpoch nor
      //    over-invalidates Stop (0 spurious notifications).
      const stopBeforeStandaloneJoined = view.captureAction('Engine');
      const engEpochBeforeJoined = view.state.get().peer('Engine').launchEpoch;
      let joinedNotifyCount = 0;
      const offJoined = view.state.subscribe(() => {
        joinedNotifyCount += 1;
      });
      await deliver(rig, partEvent(rig, rig.runId, 'Engine', 'joined'));
      offJoined();
      expect(joinedNotifyCount).toBe(0);
      expect(view.state.get().peer('Engine').launchEpoch).toBe(engEpochBeforeJoined);
      expect(view.isActionCurrent(stopBeforeStandaloneJoined)).toBe(true);

      const stopBeforeRestartBatch = view.captureAction('Engine');
      await deliver(
        rig,
        partEvent(rig, rig.runId, 'Engine', 'started'),
        partEvent(rig, rig.runId, 'Engine', 'joined'),
      );
      expect(view.state.get().peer('Engine').launchEpoch).toBeGreaterThan(engEpochBeforeJoined);
      expect(view.isActionCurrent(stopBeforeRestartBatch)).toBe(false);

      // 5. Unrelated peer events, other-run events, and time ticks preserve held Start press.
      const preservedStart = view.captureAction('Dashboard');
      await deliver(
        rig,
        partEvent(rig, rig.runId, 'Engine', 'started'),
        partEvent(rig, rig.runId, 'Engine', 'ended'),
        partEvent(rig, 'run-999', 'Dashboard', 'started'),
        partEvent(rig, 'run-999', 'Dashboard', 'ended'),
      );
      expect(view.isActionCurrent(preservedStart)).toBe(true);

      // 6. Intervening scenario-running -> handover round-trip invalidates held Start press.
      rig.stateRev += 1;
      const scLs = stateEvent(
        rig.stateRev,
        { scenario: true },
        { write: refusal('scenario-running', 'scenario is running') },
      );
      const scSess = summary(
        {
          launcher_state: scLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          scenario: {
            file: 's.yaml',
            name: 's',
            status: 'running',
            handed_over: false,
            over_at_ms: null,
            steps: [],
          },
          participants: [{ name: 'Dashboard', state: 'ended', manual: false }],
        },
        rig.runId,
      );
      await deliver(
        rig,
        { type: 'session', session: scSess, allowed: serverAllowed(rig.stateRev, alreadyRunning) },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: scLs },
      );
      rig.stateRev += 1;
      const clearLs = stateEvent(rig.stateRev, { scenario: false });
      const clearSess = summary(
        {
          launcher_state: clearLs,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          scenario: {
            file: 's.yaml',
            name: 's',
            status: 'passed',
            handed_over: true,
            over_at_ms: 500,
            steps: [],
          },
          participants: [{ name: 'Dashboard', state: 'ended', manual: false }],
        },
        rig.runId,
      );
      await deliver(
        rig,
        {
          type: 'session',
          session: clearSess,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
        },
        { type: 'event', run_id: rig.runId, seq: ++rig.eventSeq, event: clearLs },
      );
      expect(view.state.get().peer('Dashboard').action).toBe('start');
      expect(view.isActionCurrent(preservedStart)).toBe(false);

      // 6b. Same-batch state(scenario: true -> false) round-trip also invalidates held Start press.
      const beforeSameBatchScenario = view.captureAction('Dashboard');
      expect(view.isActionCurrent(beforeSameBatchScenario)).toBe(true);
      const revTrue = ++rig.stateRev;
      const revFalse = ++rig.stateRev;
      await deliver(
        rig,
        {
          type: 'event',
          run_id: rig.runId,
          seq: ++rig.eventSeq,
          event: stateEvent(
            revTrue,
            { scenario: true },
            { write: refusal('scenario-running', 'scenario is running') },
          ),
        },
        {
          type: 'event',
          run_id: rig.runId,
          seq: ++rig.eventSeq,
          event: stateEvent(revFalse, { scenario: false }),
        },
      );
      expect(view.state.get().peer('Dashboard').action).toBe('start');
      expect(view.isActionCurrent(beforeSameBatchScenario)).toBe(false);

      // 6c. Previously captured snapshot remains immutable even when queried for unlisted peers later.
      const oldSnap = view.state.get();
      expect(oldSnap.peer('ManualEcu').launchEpoch).toBe(0);
      let unlistedNotifies = 0;
      const offUnlisted = view.state.subscribe(() => {
        unlistedNotifies += 1;
      });
      await deliver(rig, partEvent(rig, rig.runId, 'ManualEcu', 'started'));
      offUnlisted();
      expect(unlistedNotifies).toBe(0);
      expect(oldSnap.peer('ManualEcu').launchEpoch).toBe(0);
      await deliver(rig, partEvent(rig, rig.runId, 'Dashboard', 'started'));
      expect(oldSnap.peer('ManualEcu').launchEpoch).toBe(0);
      expect(view.state.get().peer('ManualEcu').launchEpoch).toBeGreaterThan(0);
      await deliver(rig, partEvent(rig, rig.runId, 'Dashboard', 'ended'));

      // 7. Closing view invalidates active pins.
      const freshPin = view.captureAction('Dashboard');
      expect(view.isActionCurrent(freshPin)).toBe(true);
      view.close();
      expect(view.isActionCurrent(freshPin)).toBe(false);
    } finally {
      otherView.close();
      view.close();
      tracker.close();
      rig.front.close();
    }
  });

  it('reuses PeerOpTracker exclusion, late 409 replacement retirement, run-switch isolation, filterPeer, and no-tracker mode', async () => {
    const rig = await createRig();
    const tracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker });
    const noTrackerView = createPeerControlView(rig.front);
    const manualFilterView = createPeerControlView(rig.front, {
      tracker,
      filterPeer: 'ManualEcu',
    });
    try {
      // 1. Rapid double Start suppressed while HTTP is in flight.
      const startPin = view.captureAction('Dashboard')!;
      expect(startPin.action).toBe('start');
      const startPromise = tracker.start(startPin.peer, startPin.target);
      expect(view.state.get().peer('Dashboard').op.phase).toBe('starting');
      expect(view.state.get().peer('Dashboard').action).toBeNull();
      expect(view.state.get().peer('Dashboard').reason?.code).toBe('busy');
      expect(await tracker.start(startPin.peer, startPin.target)).toBeNull();
      const startReq = rig.http.expectOne('api/runs/run-1/peers/start');
      startReq.flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 9,
        incarnation: 'dash-9',
      });
      await startPromise;
      expect(view.state.get().peer('Dashboard').op.phase).toBe('idle');

      // 2. Late 409 Stop failure after same-name replacement is retired by tracker and never shown on replacement.
      const engPin = view.captureAction('Engine')!;
      expect(engPin.action).toBe('stop');
      const stopPromise = tracker
        .stop(engPin.peer, engPin.target, engPin.stopTarget!)
        .catch(() => 'rejected');
      const stopReq = rig.http.expectOne('api/runs/run-1/peers/stop');
      await deliver(
        rig,
        varsMsg(rig.runId, [
          { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 2 },
          { name: 'Dashboard', connected: false },
        ]),
      );
      stopReq.flush(
        {
          error: {
            code: 'connection-mismatch',
            message: 'stale incarnation',
            detail: { mutated: false },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      expect(await stopPromise).toBe('rejected');
      expect(view.state.get().peer('Engine').op.problem).toBeNull();
      expect(view.state.get().peer('Engine').action).toBe('stop');
      expect(view.state.get().peer('Engine').stopTarget).toEqual({
        incarnation: 'eng-2',
        connection_id: 2,
      });

      // 3. Run switch mid-flight clears tracker slot; late failure never leaks into Run 2.
      const engPin2 = view.captureAction('Engine')!;
      const run1Stop = tracker
        .stop(engPin2.peer, engPin2.target, engPin2.stopTarget!)
        .catch(() => 'rejected');
      const run1StopReq = rig.http.expectOne('api/runs/run-1/peers/stop');

      rig.runId = 'run-2';
      rig.stateRev += 1;
      const ls2 = stateEvent(rig.stateRev);
      const sess2 = summary(
        {
          launcher_state: ls2,
          allowed: serverAllowed(rig.stateRev, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          participants: [{ name: 'Engine', state: 'joined', manual: false }],
        },
        'run-2',
      );
      await deliver(
        rig,
        { type: 'session', session: sess2, allowed: serverAllowed(rig.stateRev, alreadyRunning) },
        { type: 'event', run_id: 'run-2', seq: ++rig.eventSeq, event: ls2 },
        { type: 'synced', run_id: 'run-2', last_seq: rig.eventSeq },
        varsMsg('run-2', [
          { name: 'Engine', connected: true, incarnation: 'eng-r2', connection_id: 1 },
        ]),
      );
      run1StopReq.flush(
        {
          error: { code: 'session-changed', message: 'stale run', detail: { mutated: false } },
        },
        { status: 409, statusText: 'Conflict' },
      );
      expect(await run1Stop).toBe('rejected');
      expect(view.state.get().peer('Engine').op.problem).toBeNull();
      expect(view.state.get().peer('Engine').action).toBe('stop');
      expect(view.state.get().peer('Engine').stopTarget).toEqual({
        incarnation: 'eng-r2',
        connection_id: 1,
      });

      // 4. No-tracker mode, filterPeer, unknown peer, and closing tracker before view.
      expect(noTrackerView.state.get().peer('Engine').action).toBe('stop');
      expect(manualFilterView.state.get().peers).toHaveLength(1);
      expect(manualFilterView.state.get().peers[0]).toMatchObject({
        name: 'ManualEcu',
        controllable: false,
        state: 'uncontrollable',
        action: null,
      });
      expect(view.state.get().peer('DoesNotExist')).toMatchObject({
        name: 'DoesNotExist',
        controllable: false,
        state: 'uncontrollable',
        action: null,
      });

      tracker.close();
      await deliver(
        rig,
        partEvent(rig, 'run-2', 'Engine', 'ended'),
        varsMsg('run-2', [{ name: 'Engine', connected: false }]),
      );
      expect(view.state.get().peer('Engine').action).toBe('start');
    } finally {
      manualFilterView.close();
      noTrackerView.close();
      view.close();
      tracker.close();
      rig.front.close();
    }
  });

  it('updates view.state immediately on non-WS stop confirmations (front.run.stop, front.run.forceStop, low.run.stop) and low.run.starting transitions', async () => {
    for (const mode of ['front-stop', 'front-force-stop', 'low-stop'] as const) {
      const rig = await createRig();
      const tracker = createPeerOpTracker(rig.front);
      const view = createPeerControlView(rig.front, { tracker });
      try {
        let pendingFirstStop: Promise<unknown> | null = null;
        if (mode === 'front-force-stop') {
          // Keep an initial stop() in flight (not yet confirmed) so forceStop() is enabled while
          // the run is still active (`front.status.run === 'running'`).
          pendingFirstStop = rig.front.run.stop().catch(() => undefined);
          expect(rig.front.status.get().run).toBe('running');
          expect(rig.front.controls.get().force_stop.ok).toBe(true);
        }

        const pin = view.captureAction('Engine');
        expect(pin?.action).toBe('stop');
        expect(view.state.get().blocked).toBeNull();
        expect(view.state.get().peer('Engine').canAct).toBe(true);

        let notifyCount = 0;
        const off = view.state.subscribe(() => {
          notifyCount += 1;
        });

        let stopPromise: Promise<unknown>;
        if (mode === 'front-stop') {
          stopPromise = rig.front.run.stop();
          rig.http
            .expectOne('api/stop-session')
            .flush({ ok: true, instance: 'inst-1', run_id: rig.runId });
        } else if (mode === 'front-force-stop') {
          stopPromise = rig.front.run.forceStop();
          const stopReqs = rig.http.requests.filter((r) => r.request.path === 'api/stop-session');
          expect(stopReqs).toHaveLength(2);
          const forceReq = stopReqs[1]!;
          rig.http.requests.splice(rig.http.requests.indexOf(forceReq), 1);
          forceReq.flush({ ok: true, instance: 'inst-1', run_id: rig.runId });
        } else {
          stopPromise = getLowClient(rig.front).run.stop();
          rig.http
            .expectOne('api/stop-session')
            .flush({ ok: true, instance: 'inst-1', run_id: rig.runId });
        }

        await stopPromise;

        // No WS event arrived yet: view.state must already reflect stopping / not-running.
        expect(rig.front.status.get().run).toBe('stopping');
        expect(notifyCount).toBe(1);
        expect(view.state.get().blocked?.code).toBe('not-running');
        expect(view.state.get().peer('Engine').action).toBeNull();
        expect(view.state.get().peer('Engine').canAct).toBe(false);
        expect(view.captureAction('Engine')).toBeNull();
        expect(view.isActionCurrent(pin)).toBe(false);
        off();
        if (pendingFirstStop) {
          rig.http
            .expectOne('api/stop-session')
            .flush({ ok: true, instance: 'inst-1', run_id: rig.runId });
          await pendingFirstStop;
        }
      } finally {
        view.close();
        tracker.close();
        rig.front.close();
      }
    }

    // Verify low.run.starting transitions from idle -> starting stay consistent with view.state.
    const rig = await createRig();
    const view = createPeerControlView(rig.front);
    try {
      rig.stateRev += 1;
      const endedSess = summary(
        {
          state: 'ended',
          launcher: {
            pid: 1,
            running: false,
            mode: 'cold',
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          participants: [{ name: 'Engine', state: 'ended', manual: false }],
        },
        rig.runId,
      );
      await deliver(rig, {
        type: 'session',
        session: endedSess,
        allowed: serverAllowed(rig.stateRev, startOk),
      });
      expect(view.state.get().blocked?.code).toBe('not-running');
      const startPromise = getLowClient(rig.front).run.start({ file: 'sim.yaml', disable: [] });
      expect(getLowClient(rig.front).run.starting.get()).toBe(true);
      expect(view.state.get().blocked?.code).toBe('not-running');
      rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'run-2' });
      await startPromise;
    } finally {
      view.close();
      rig.front.close();
    }
  });

  it('defers synced-batch notifications until onMessages completes so in-subscriber pins stay valid and replay batches notify once', async () => {
    const startFresh = async () => {
      const http = new FakeHttp();
      const sockets = new FakeWebSockets();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:18765/',
        token: 'tok',
        batchMs: BATCH_MS,
        http: http.transport,
        socket: sockets.factory,
      });
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne('api/app').flush({
        vehicle_sil_gui: 7,
        version: '0.15.0',
        instance: 'inst-1',
        file: 'sim.yaml',
        limits: { step_ms_max: 10000, speed_min: 0.1, speed_max: 100, speed_default: 1 },
      });
      const socket = sockets.last();
      socket.open();
      const rig: TestRig = {
        front,
        http,
        socket,
        streamSeq: 0,
        eventSeq: 10,
        stateRev: 1,
        runId: 'run-1',
      };
      return rig;
    };

    // 1. Two-batch startup: [hello] -> [variables(disconnected)] -> [variables(connected), synced].
    //    Pin captured synchronously inside view.state subscriber must remain valid after the batch.
    {
      const rig = await startFresh();
      const view = createPeerControlView(rig.front);
      try {
        const ls = stateEvent(1);
        const sess = summary(
          {
            launcher_state: ls,
            allowed: serverAllowed(1, alreadyRunning),
            check: { ok: true, participants: defaultCheckParticipants() },
            participants: [{ name: 'Engine', state: 'joined', manual: false }],
          },
          rig.runId,
        );
        await deliver(
          rig,
          helloMsg({
            instance: 'inst-1',
            session: sess,
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );
        await deliver(rig, varsMsg(rig.runId, [{ name: 'Engine', connected: false }]));

        let capturedPin: PeerActionPin | null = null;
        let notifications = 0;
        const off = view.state.subscribe((snap) => {
          notifications += 1;
          if (snap.blocked === null && snap.peer('Engine').canAct) {
            capturedPin = view.captureAction('Engine');
          }
        });
        await deliver(
          rig,
          varsMsg(rig.runId, [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          ]),
          { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
        );
        off();
        expect(notifications).toBe(1);
        expect(capturedPin).not.toBeNull();
        expect(view.isActionCurrent(capturedPin)).toBe(true);
      } finally {
        view.close();
        rig.front.close();
      }
    }

    // 2. Two-batch startup with [variables(connecting), variables(ready), synced]:
    //    pin captured inside the subscriber notification must remain valid after the batch.
    {
      const rig = await startFresh();
      const view = createPeerControlView(rig.front);
      try {
        const ls = stateEvent(1);
        const sess = summary(
          {
            launcher_state: ls,
            allowed: serverAllowed(1, alreadyRunning),
            check: { ok: true, participants: defaultCheckParticipants() },
            participants: [{ name: 'Engine', state: 'joined', manual: false }],
            variables: varsMsg(rig.runId, [
              { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
            ]).variables,
          },
          rig.runId,
        );
        await deliver(
          rig,
          helloMsg({
            instance: 'inst-1',
            session: sess,
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );

        let capturedPin: PeerActionPin | null = null;
        let notifications = 0;
        const off = view.state.subscribe((snap) => {
          notifications += 1;
          if (snap.blocked === null && snap.peer('Engine').canAct) {
            capturedPin = view.captureAction('Engine');
          }
        });
        await deliver(
          rig,
          varsMsg(
            rig.runId,
            [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }],
            'connecting',
          ),
          varsMsg(
            rig.runId,
            [{ name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 }],
            'ready',
          ),
          { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
        );
        off();
        expect(notifications).toBe(1);
        expect(capturedPin).not.toBeNull();
        expect(view.isActionCurrent(capturedPin)).toBe(true);
      } finally {
        view.close();
        rig.front.close();
      }
    }

    // 3. Replay batch [stale participant(started, seq <= lastSeq), synced] must notify strictly once.
    {
      const rig = await startFresh();
      const view = createPeerControlView(rig.front);
      try {
        const ls = stateEvent(1);
        const sess = summary(
          {
            launcher_state: ls,
            allowed: serverAllowed(1, alreadyRunning),
            check: { ok: true, participants: defaultCheckParticipants() },
            participants: [
              { name: 'Engine', state: 'joined', manual: false },
              { name: 'Dashboard', state: 'ended', manual: false },
            ],
            variables: varsMsg(rig.runId, [
              { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
              { name: 'Dashboard', connected: false },
            ]).variables,
          },
          rig.runId,
        );
        await deliver(
          rig,
          helloMsg({
            instance: 'inst-1',
            session: sess,
            allowed: serverAllowed(1, alreadyRunning),
          }),
          { type: 'event', run_id: rig.runId, seq: 11, event: ls },
        );

        const trace: { blocked: string | null; dashEpoch: number }[] = [];
        const off = view.state.subscribe((snap) => {
          trace.push({
            blocked: snap.blocked?.code ?? null,
            dashEpoch: snap.peer('Dashboard').launchEpoch,
          });
        });
        await deliver(
          rig,
          {
            type: 'event',
            run_id: rig.runId,
            seq: 5,
            event: {
              event: 'participant',
              seq: 5,
              t_ms: 50,
              name: 'Dashboard',
              state: 'started',
              pid: 5,
            },
          },
          { type: 'synced', run_id: rig.runId, last_seq: 11 },
        );
        off();
        expect(trace).toEqual([{ blocked: null, dashEpoch: 1 }]);
      } finally {
        view.close();
        rig.front.close();
      }
    }

    // 4. Pre-hello view (standard UI mount order) syncs baseline connected peers from hello
    //    session.variables so a subsequent same-batch omit -> reappear invalidates held Stop pin,
    //    while normal unchanged variables keeps a held Stop pin valid.
    {
      const rig = await startFresh();
      const view = createPeerControlView(rig.front);
      try {
        const ls = stateEvent(1);
        const sess = summary(
          {
            launcher_state: ls,
            allowed: serverAllowed(1, alreadyRunning),
            check: { ok: true, participants: defaultCheckParticipants() },
            participants: [{ name: 'Engine', state: 'joined', manual: false }],
            variables: varsMsg(rig.runId, [
              { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
            ]).variables,
          },
          rig.runId,
        );
        await deliver(
          rig,
          helloMsg({
            instance: 'inst-1',
            session: sess,
            allowed: serverAllowed(1, alreadyRunning),
          }),
          { type: 'synced', run_id: rig.runId, last_seq: 11 },
        );

        // Normal control: unchanged variables preserves held Stop pin.
        const normalPin = view.captureAction('Engine');
        expect(normalPin?.action).toBe('stop');
        await deliver(
          rig,
          varsMsg(rig.runId, [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          ]),
        );
        expect(view.isActionCurrent(normalPin)).toBe(true);

        // Same-batch omit -> reappear with identical incarnation/connection_id invalidates Stop pin.
        const omitPin = view.captureAction('Engine');
        expect(omitPin?.action).toBe('stop');
        await deliver(
          rig,
          varsMsg(rig.runId, []),
          varsMsg(rig.runId, [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          ]),
        );
        expect(view.isActionCurrent(omitPin)).toBe(false);
      } finally {
        view.close();
        rig.front.close();
      }
    }
  });

  it('invalidates captured pins on a same-WebSocket 1-tick hello+synced resync even with zero state emits', async () => {
    const rig = await createRig();
    const view = createPeerControlView(rig.front);
    try {
      const stopPin = view.captureAction('Engine');
      const startPin = view.captureAction('Dashboard');
      expect(stopPin?.action).toBe('stop');
      expect(startPin?.action).toBe('start');
      expect(view.isActionCurrent(stopPin)).toBe(true);
      expect(view.isActionCurrent(startPin)).toBe(true);

      let stateEmits = 0;
      const off = view.state.subscribe(() => {
        stateEmits += 1;
      });

      const ls = stateEvent(1);
      const identicalSess = summary(
        {
          launcher_state: ls,
          allowed: serverAllowed(1, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          participants: [
            { name: 'Engine', state: 'joined', manual: false },
            { name: 'Dashboard', state: 'ended', manual: false },
            { name: 'StandbyEcu', state: 'disabled', manual: false },
            { name: 'DisabledNoEvidence', state: 'disabled', manual: false },
            { name: 'ManualEcu', state: 'manual', manual: true },
            { name: 'BridgePeer', state: 'joined', manual: false },
            {
              name: 'NoControlEcu',
              state: 'ended',
              manual: false,
              control_link: { state: 'not_offered' },
            },
          ],
          variables: varsMsg(rig.runId, [
            { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
            { name: 'Dashboard', connected: false },
          ]).variables,
        },
        rig.runId,
      );

      // Deliver hello + synced in one batch on the same WebSocket with identical state.
      await deliver(
        rig,
        helloMsg({
          instance: 'inst-1',
          session: identicalSess,
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
      );
      off();

      expect(stateEmits).toBe(0);
      expect(view.isActionCurrent(stopPin)).toBe(false);
      expect(view.isActionCurrent(startPin)).toBe(false);

      // Fresh pins captured after the resync remain valid.
      const freshStop = view.captureAction('Engine');
      const freshStart = view.captureAction('Dashboard');
      expect(freshStop?.action).toBe('stop');
      expect(freshStart?.action).toBe('start');
      expect(view.isActionCurrent(freshStop)).toBe(true);
      expect(view.isActionCurrent(freshStart)).toBe(true);
    } finally {
      view.close();
      rig.front.close();
    }
  });

  it('supports internal-owned vs shared PeerOpTracker lifecycle, executeAction, and clearProblem across in-flight 200/409/504 and view.close()', async () => {
    // 1. Internal-owned tracker: executeAction, clearProblem, stale pin returns null, close() closes tracker cleanly.
    {
      const rig = await createRig();
      const view = createPeerControlView(rig.front);
      try {
        expect(await view.executeAction(null)).toBeNull();
        expect(await view.executeAction(undefined)).toBeNull();

        const startPin = view.captureAction('Dashboard')!;
        expect(startPin.action).toBe('start');
        const p409 = view.executeAction(startPin, { keepInputs: 'all' }).catch((e: unknown) => e);
        expect(view.state.get().peer('Dashboard').op.phase).toBe('starting');
        // Second executeAction while busy sends 0 HTTP and returns null.
        expect(await view.executeAction(startPin)).toBeNull();

        const req = rig.http.expectOne('api/runs/run-1/peers/start');
        expect(req.request.body).toEqual({
          instance: 'inst-1',
          peer: 'Dashboard',
          keep_inputs: 'all',
        });
        req.flush(
          {
            error: {
              code: 'already-active',
              message: 'peer already active',
              detail: { mutated: false },
            },
          },
          { status: 409, statusText: 'Conflict' },
        );
        const err = await p409;
        expect(err).toBeInstanceOf(ActionError);
        expect((err as ActionError).code).toBe('already-active');
        expect(view.state.get().peer('Dashboard').op.problem?.code).toBe('already-active');

        view.clearProblem('Dashboard');
        expect(view.state.get().peer('Dashboard').op.problem).toBeNull();

        // In-flight 504 when view.close() is called twice: closes internal tracker with no unhandled rejection.
        const pin2 = view.captureAction('Dashboard')!;
        const p504 = view.executeAction(pin2).catch((e: unknown) => e);
        const req2 = rig.http.expectOne('api/runs/run-1/peers/start');
        view.close();
        view.close();
        view.clearProblem();
        expect(await view.executeAction(pin2)).toBeNull();
        req2.flush(
          { error: { code: 'peer-start-timeout', message: 'timed out' } },
          { status: 504, statusText: 'Gateway Timeout' },
        );
        const err2 = await p504;
        expect(err2).toBeInstanceOf(ActionError);
        expect((err2 as ActionError).outcome).toBe('unknown');
        rig.http.verify();
      } finally {
        view.close();
        rig.front.close();
      }
    }

    // 2. Shared external tracker: closing view1 mid-flight preserves tracker and updates view2 for 200, 409, and 504.
    for (const outcomeKind of ['ok', '409', '504'] as const) {
      const rig = await createRig();
      const sharedTracker = createPeerOpTracker(rig.front);
      const view1 = createPeerControlView(rig.front, { tracker: sharedTracker });
      const view2 = createPeerControlView(rig.front, { tracker: sharedTracker });
      try {
        const pin = view1.captureAction('Dashboard')!;
        const opPromise = view1.executeAction(pin).catch((e: unknown) => e);
        const req = rig.http.expectOne('api/runs/run-1/peers/start');
        expect(sharedTracker.isBusy('Dashboard')).toBe(true);
        expect(view2.state.get().peer('Dashboard').op.phase).toBe('starting');

        // Closing view1 must NOT close the caller-owned sharedTracker.
        view1.close();
        expect(sharedTracker.isBusy('Dashboard')).toBe(true);

        if (outcomeKind === 'ok') {
          req.flush({
            instance: 'inst-1',
            run_id: 'run-1',
            peer: 'Dashboard',
            connection_id: 11,
            incarnation: 'dash-11',
          });
          await opPromise;
          expect(view2.state.get().peer('Dashboard').op.problem).toBeNull();
        } else if (outcomeKind === '409') {
          req.flush(
            {
              error: {
                code: 'already-active',
                message: 'already active',
                detail: { mutated: false },
              },
            },
            { status: 409, statusText: 'Conflict' },
          );
          await opPromise;
          expect(view2.state.get().peer('Dashboard').op.problem).toMatchObject({
            code: 'already-active',
            outcome: 'refused',
          });
        } else {
          req.flush(
            { error: { code: 'peer-start-timeout', message: 'timed out' } },
            { status: 504, statusText: 'Gateway Timeout' },
          );
          await opPromise;
          expect(view2.state.get().peer('Dashboard').op.problem).toMatchObject({
            code: 'peer-start-timeout',
            outcome: 'unknown',
          });
        }

        expect(sharedTracker.isBusy('Dashboard')).toBe(false);
        // Subsequent operation through view2 succeeds cleanly on the surviving shared tracker.
        const nextPin = view2.captureAction('Dashboard')!;
        const nextPromise = view2.executeAction(nextPin);
        rig.http.expectOne('api/runs/run-1/peers/start').flush({
          instance: 'inst-1',
          run_id: 'run-1',
          peer: 'Dashboard',
          connection_id: 12,
          incarnation: 'dash-12',
        });
        await nextPromise;
        expect(view2.state.get().peer('Dashboard').op.problem).toBeNull();
        rig.http.verify();
      } finally {
        view1.close();
        view2.close();
        sharedTracker.close();
        rig.front.close();
      }
    }
  });
});
