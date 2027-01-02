import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import type { Front } from './index';
import type { GuiClient, HistoryPoint } from './low';
import { createWaveforms, toWaveformSegments } from './ui';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  createStreamDeliver,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
  type StreamDeliver,
} from './testing/variables-harness';
import type { History, HistoryStore } from './variables-history';
import { VariablesFeed } from './variables';

interface InternalHistoryStoreView {
  histories: Map<string, History>;
  lastConnectionIds: Map<string, number>;
  pendingBreaks: Map<string, number>;
  unavailableKeys: Set<string>;
  resyncPendingKeys: Set<string>;
  historyReserved: number;
}

const inspectFeedHistoryStore = (feed: VariablesFeed): InternalHistoryStoreView => {
  const internal = feed as unknown as {
    watches: { histories: HistoryStore };
  };
  return internal.watches.histories as unknown as InternalHistoryStoreView;
};

interface TestPeerSpec {
  name: string;
  connected?: boolean;
  incarnation?: string;
  connection_id?: number;
  variables?: Record<string, unknown>[];
}

const ENGINE_VARS = [
  makeVarDef('engine.speed', { type: 'real', role: 'output', writable: false, unit: 'rpm' }),
  makeVarDef('engine.temp', { type: 'real', role: 'output', writable: false, unit: 'C' }),
];

const DASH_VARS = [
  makeVarDef('dash.lamp', { type: 'bool', role: 'output', writable: false }),
  makeVarDef('dash.speed', { type: 'real', role: 'output', writable: false, unit: 'km/h' }),
];

function makePeersSummary(peers: TestPeerSpec[], state = 'ready') {
  return makeVariablesSummary(
    peers.map((peer) => ({
      name: peer.name,
      connected: peer.connected ?? true,
      incarnation: peer.incarnation ?? `inc-${peer.name}`,
      connection_id: peer.connection_id ?? ((peer.connected ?? true) ? 1 : 0),
      variables: peer.variables ?? (peer.name === 'Engine' ? ENGINE_VARS : DASH_VARS),
    })),
    state,
    { operations_from_seq: 1, operations_open_omitted: 0 },
  );
}

function makeRig() {
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  const front: Front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8080/',
    http: http.transport,
    socket: sockets.factory,
    onError: (error) => {
      throw error;
    },
  });
  const client: GuiClient = getLowClient(front);
  client.connect();
  sockets.last().open();
  const deliver: StreamDeliver = createStreamDeliver(() => sockets.last());

  const activeWatchId = (sock = sockets.last()): number => {
    const watches = sock.sent.filter(
      (m): m is { type: 'watch'; id: number } =>
        typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    );
    const last = watches[watches.length - 1];
    if (!last) throw new Error('expected at least one watch message');
    return last.id;
  };

  return { http, sockets, front, client, deliver, activeWatchId };
}

describe('VariablesFeed and WatchRegistry upstream waveform continuity', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('preserves stored and pending peer-change gaps when replacing a history demand', async () => {
    const { client, front, sockets, deliver, activeWatchId } = makeRig();
    const speed = { peer: 'Engine', name: 'engine.speed' };
    const temp = { peer: 'Engine', name: 'engine.temp' };
    try {
      const variables = (connection: number) =>
        makePeersSummary([
          { name: 'Engine', incarnation: `inc-${connection}`, connection_id: connection },
        ]);
      await deliver(makeVarHello(makeVarSession(1, { variables: variables(1) })), makeSynced(1));
      const large = client.variables.watch([speed], { history: 2000 });
      const other = client.variables.watch([temp], { history: 600 });
      await vi.advanceTimersByTimeAsync(0);
      const id = activeWatchId();
      const sample = (at: number, connection: number) =>
        makeValuesMsg(id, at, false, {
          Engine: {
            sample_ms: at,
            sample_connection_id: connection,
            values: { 'engine.speed': 1000, 'engine.temp': 20 },
          },
        });
      await deliver(sample(100, 1), sample(200, 2));
      await deliver({ type: 'variables', run_id: '1', variables: variables(3) });

      const sent = sockets.last().sent.length;
      const reduced = client.variables.watch([speed], { history: 50 });
      large.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets.last().sent).toHaveLength(sent);
      await deliver(sample(300, 2), sample(400, 3));
      expect(reduced.history(speed)).toEqual([
        { sampleMs: 100, value: 1000 },
        { sampleMs: 200, value: 1000, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 300, value: 1000 },
        { sampleMs: 400, value: 1000, gapBefore: true, gapKind: 'peer-change' },
      ]);
      expect(other.history(temp)).toHaveLength(4);
      reduced.close();
      const reopened = client.variables.watch([speed], { history: 2000 });
      expect(reopened.history(speed)).toEqual([]);
      expect(other.history(temp)).toHaveLength(4);
      reopened.close();
      other.close();
    } finally {
      front.close();
    }
  });

  it('preserves newest samples and peer-change gaps when shrinking an already-populated history buffer', async () => {
    const { client, front, deliver, activeWatchId } = makeRig();
    const speed = { peer: 'Engine', name: 'engine.speed' };
    try {
      const variables = (connection: number) =>
        makePeersSummary([
          { name: 'Engine', incarnation: `inc-${connection}`, connection_id: connection },
        ]);
      await deliver(makeVarHello(makeVarSession(1, { variables: variables(1) })), makeSynced(1));
      const large = client.variables.watch([speed], { history: 200 });
      await vi.advanceTimersByTimeAsync(0);
      const id = activeWatchId();

      // Populate 80 samples (> 50) with a peer-change gap at sample 60 and a pending peer-change break after 80.
      for (let i = 1; i <= 80; i++) {
        await deliver(
          makeValuesMsg(id, i * 10, false, {
            Engine: {
              sample_ms: i * 10,
              sample_connection_id: i < 60 ? 1 : 2,
              values: { 'engine.speed': i },
            },
          }),
        );
      }
      await deliver({ type: 'variables', run_id: '1', variables: variables(3) });

      // Shrink active demand from 200 -> 50: keeps newest 50 points (31..80) with sample 60's gap intact.
      const reduced = client.variables.watch([speed], { history: 50 });
      large.close();
      const afterShrink = reduced.history(speed);
      expect(afterShrink).toHaveLength(50);
      expect(afterShrink[0]).toEqual({ sampleMs: 310, value: 31 });
      expect(afterShrink[29]).toEqual({
        sampleMs: 600,
        value: 60,
        gapBefore: true,
        gapKind: 'peer-change',
      });
      expect(afterShrink[49]).toEqual({ sampleMs: 800, value: 80 });

      // Pending peer-change break recorded before the shrink still attaches to the next new-connection sample.
      await deliver(
        makeValuesMsg(id, 810, false, {
          Engine: { sample_ms: 810, sample_connection_id: 3, values: { 'engine.speed': 81 } },
        }),
      );
      const afterNext = reduced.history(speed);
      expect(afterNext).toHaveLength(50);
      expect(afterNext[0]).toEqual({ sampleMs: 320, value: 32 });
      expect(afterNext[49]).toEqual({
        sampleMs: 810,
        value: 81,
        gapBefore: true,
        gapKind: 'peer-change',
      });
      reduced.close();
    } finally {
      front.close();
    }
  });

  it('breaks on same-value ECU restart even when values with new connection_id arrive before variables', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
        makeValuesMsg(wid, 200, false, {
          Engine: { sample_ms: 200, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );

      // New incarnation's values (conn=3, identical value 1200) arrive BEFORE debounced variables update.
      await deliver(
        makeValuesMsg(wid, 300, false, {
          Engine: { sample_ms: 300, sample_connection_id: 3, values: { 'engine.speed': 1200 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([{ name: 'Engine', incarnation: 'inc-2', connection_id: 3 }]),
      });
      await deliver(
        makeValuesMsg(wid, 400, false, {
          Engine: { sample_ms: 400, sample_connection_id: 3, values: { 'engine.speed': 1200 } },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 300, value: 1200, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 400, value: 1200 },
      ]);
      const segs = toWaveformSegments(pts);
      expect(segs.map((s) => s.points.map((p) => p.sampleMs))).toEqual([
        [100, 200],
        [300, 400],
      ]);
      expect(segs[1]?.gapBefore).toBe('peer-change');
      waves.close();
    } finally {
      front.close();
    }
  });

  it('breaks on same-incarnation disconnect and reconnect, and when a peer disappears', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1000 } },
        }),
      );
      // Same incarnation temporarily disconnects (connected: false), then reconnects with connection_id: 3.
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-1', connection_id: 0 },
        ]),
      });
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: true, incarnation: 'inc-1', connection_id: 3 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 300, false, {
          Engine: { sample_ms: 300, sample_connection_id: 3, values: { 'engine.speed': 1000 } },
        }),
      );
      // Peer disappears from variables.peers completely, then returns.
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([]),
      });
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: true, incarnation: 'inc-1', connection_id: 4 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 500, false, {
          Engine: { sample_ms: 500, sample_connection_id: 4, values: { 'engine.speed': 1000 } },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 1000 },
        { sampleMs: 300, value: 1000, gapBefore: true, gapKind: 'peer-disconnected' },
        { sampleMs: 500, value: 1000, gapBefore: true, gapKind: 'peer-disconnected' },
      ]);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('isolates a stopped/restarted ECU from another healthy ECU', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-e1', connection_id: 1 },
              { name: 'Dashboard', incarnation: 'inc-d1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed', 'Dashboard.dash.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1500 } },
          Dashboard: { sample_ms: 100, sample_connection_id: 1, values: { 'dash.speed': 40 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-e1', connection_id: 0 },
          { name: 'Dashboard', connected: true, incarnation: 'inc-d1', connection_id: 1 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 200, false, {
          Dashboard: { sample_ms: 200, sample_connection_id: 1, values: { 'dash.speed': 42 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: true, incarnation: 'inc-e2', connection_id: 2 },
          { name: 'Dashboard', connected: true, incarnation: 'inc-d1', connection_id: 1 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 300, false, {
          Engine: { sample_ms: 300, sample_connection_id: 2, values: { 'engine.speed': 1500 } },
          Dashboard: { sample_ms: 300, sample_connection_id: 1, values: { 'dash.speed': 45 } },
        }),
      );

      const [engineSeries, dashSeries] = waves.series.get();
      expect(toWaveformSegments(engineSeries!.points)).toHaveLength(2);
      expect(toWaveformSegments(dashSeries!.points)).toHaveLength(1);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('breaks on WS reconnect while running, but avoids a false gap on WS reconnect while paused', async () => {
    const { front, sockets, deliver, activeWatchId } = makeRig();
    try {
      const readyVars = makePeersSummary([
        { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
      ]);
      await deliver(makeVarHello(makeVarSession(1, { variables: readyVars })), makeSynced(1));
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      let wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
        makeValuesMsg(wid, 200, false, {
          Engine: { sample_ms: 200, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );

      // 1. WS drops while running; simulation advances from 200 -> 2200 ms with same conn & value.
      sockets.last().fail();
      await vi.advanceTimersByTimeAsync(500);
      sockets.last().open();
      deliver.reset();
      await deliver(makeVarHello(makeVarSession(1, { variables: readyVars })), makeSynced(1));
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 2200, false, {
          Engine: { sample_ms: 2200, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
        makeValuesMsg(wid, 2500, true, {
          Engine: { sample_ms: 2500, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );

      // 2. WS drops while paused at t=2500; reconnect resends exact same paused sample t=2500.
      sockets.last().fail();
      await vi.advanceTimersByTimeAsync(500);
      sockets.last().open();
      deliver.reset();
      await deliver(makeVarHello(makeVarSession(1, { variables: readyVars })), makeSynced(1));
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 2500, true, {
          Engine: { sample_ms: 2500, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );
      // Simulation resumes after reconnect -> t=2550 must stay continuous with t=2500.
      await deliver(
        makeValuesMsg(wid, 2550, false, {
          Engine: { sample_ms: 2550, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );

      // 3. Server-initiated resync while paused with same step updated value -> also no false gap.
      await deliver({ type: 'resync', message: 'slow-client' });
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 2550, true, {
          Engine: { sample_ms: 2550, sample_connection_id: 1, values: { 'engine.speed': 1210 } },
        }),
        makeValuesMsg(wid, 2600, false, {
          Engine: { sample_ms: 2600, sample_connection_id: 1, values: { 'engine.speed': 1220 } },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 2200, value: 1200, gapBefore: true, gapKind: 'resync' },
        { sampleMs: 2500, value: 1200 },
        { sampleMs: 2550, value: 1210 },
        { sampleMs: 2600, value: 1220 },
      ]);
      expect(toWaveformSegments(pts).map((s) => s.points.map((p) => p.sampleMs))).toEqual([
        [100, 200],
        [2200, 2500, 2550, 2600],
      ]);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('keeps pause -> step -> resume and periodMs decimation with sampleSeq jumps continuous', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { periodMs: 100, history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: {
            sample_ms: 100,
            sample_seq: 1,
            sample_connection_id: 1,
            values: { 'engine.speed': 1000 },
          },
        }),
        makeValuesMsg(wid, 200, true, {
          Engine: {
            sample_ms: 200,
            sample_seq: 11,
            sample_connection_id: 1,
            values: { 'engine.speed': 1050 },
          },
        }),
        makeValuesMsg(wid, 250, true, {
          Engine: {
            sample_ms: 250,
            sample_seq: 16,
            sample_connection_id: 1,
            values: { 'engine.speed': 1100 },
          },
        }),
        makeValuesMsg(wid, 350, false, {
          Engine: {
            sample_ms: 350,
            sample_seq: 26,
            sample_connection_id: 1,
            values: { 'engine.speed': 1200 },
          },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 1000 },
        { sampleMs: 200, value: 1050 },
        { sampleMs: 250, value: 1100 },
        { sampleMs: 350, value: 1200 },
      ]);
      expect(toWaveformSegments(pts)).toHaveLength(1);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('clears synchronous series on run switch and never carries pendingBreak into the next run', async () => {
    const { front, client, deliver, activeWatchId } = makeRig();
    try {
      const readyVars = makePeersSummary([
        { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
      ]);
      await deliver(makeVarHello(makeVarSession(1, { variables: readyVars })), makeSynced(1));
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        }),
      );
      // Arm pendingBreak in Run 1 by disconnecting Engine.
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-1', connection_id: 0 },
        ]),
      });

      let syncPointsDuringRunSwitch: readonly HistoryPoint[] | null = null;
      const stopSession = client.session.session.subscribe((sess) => {
        if (sess?.id === '2') {
          syncPointsDuringRunSwitch = waves.series.get()[0]?.points ?? null;
        }
      });

      await deliver(
        { type: 'session', session: makeVarSession(2) },
        { type: 'variables', run_id: '2', variables: readyVars },
      );
      stopSession();

      expect(syncPointsDuringRunSwitch).toEqual([]);

      // First sample of Run 2 must NOT carry over gapBefore from Run 1.
      await deliver(
        makeValuesMsg(
          wid,
          0,
          false,
          {
            Engine: { sample_ms: 0, sample_connection_id: 1, values: { 'engine.speed': 900 } },
          },
          2,
        ),
      );
      const run2Points = waves.series.get()[0]!.points;
      expect(run2Points).toEqual([{ sampleMs: 0, value: 900 }]);
      expect('gapBefore' in run2Points[0]!).toBe(false);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('suppresses inactive values (including pre-existing inactive with watch("all")), marks recovery, and ignores unknown', async () => {
    const { front, client, deliver, activeWatchId } = makeRig();
    try {
      // Engine.engine.speed starts already 'inactive' in hello before any values arrive.
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              {
                name: 'Engine',
                incarnation: 'inc-1',
                connection_id: 1,
                variables: [
                  makeVarDef('engine.speed', { availability: 'inactive' }),
                  makeVarDef('engine.temp', { availability: 'active' }),
                ],
              },
            ]),
          }),
        ),
        makeSynced(1),
      );

      const allWatch = client.variables.watch('all', { history: 600 });
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      // Values delivered while still 'inactive' must NOT enter history.
      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: {
            sample_ms: 100,
            sample_connection_id: 1,
            values: { 'engine.speed': 999, 'engine.temp': 80 },
          },
        }),
      );
      expect(allWatch.history({ peer: 'Engine', name: 'engine.speed' })).toEqual([]);
      expect(allWatch.history({ peer: 'Engine', name: 'engine.temp' })).toEqual([
        { sampleMs: 100, value: 80 },
      ]);

      // Recover engine.speed to 'active': first sample has no prior point, so no gapBefore.
      await deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.speed': 'active', 'engine.temp': 'unknown' } },
      });
      await deliver(
        makeValuesMsg(wid, 200, false, {
          Engine: {
            sample_ms: 200,
            sample_connection_id: 1,
            values: { 'engine.speed': 1200, 'engine.temp': 82 },
          },
        }),
      );
      expect(allWatch.history({ peer: 'Engine', name: 'engine.speed' })).toEqual([
        { sampleMs: 200, value: 1200 },
      ]);
      // 'unknown' availability must NEVER suppress or split engine.temp.
      expect(allWatch.history({ peer: 'Engine', name: 'engine.temp' })).toEqual([
        { sampleMs: 100, value: 80 },
        { sampleMs: 200, value: 82 },
      ]);

      // Transition engine.speed to 'inactive' after a recorded point -> bogus 999 suppressed, recovery gets gapKind 'unavailable'.
      await deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.speed': 'inactive', 'engine.temp': 'unknown' } },
      });
      await deliver(
        makeValuesMsg(wid, 300, false, {
          Engine: {
            sample_ms: 300,
            sample_connection_id: 1,
            values: { 'engine.speed': 999, 'engine.temp': 84 },
          },
        }),
      );
      await deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.speed': 'active', 'engine.temp': 'active' } },
      });
      await deliver(
        makeValuesMsg(wid, 400, false, {
          Engine: {
            sample_ms: 400,
            sample_connection_id: 1,
            values: { 'engine.speed': 1200, 'engine.temp': 86 },
          },
        }),
      );

      // Transient active -> inactive -> active via variables schema update with no values in between.
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          {
            name: 'Engine',
            incarnation: 'inc-1',
            connection_id: 1,
            variables: [
              makeVarDef('engine.speed', { availability: 'inactive' }),
              makeVarDef('engine.temp', { availability: 'active' }),
            ],
          },
        ]),
      });
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          {
            name: 'Engine',
            incarnation: 'inc-1',
            connection_id: 1,
            variables: [
              makeVarDef('engine.speed', { availability: 'active' }),
              makeVarDef('engine.temp', { availability: 'active' }),
            ],
          },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 500, false, {
          Engine: {
            sample_ms: 500,
            sample_connection_id: 1,
            values: { 'engine.speed': 1200, 'engine.temp': 88 },
          },
        }),
      );

      expect(allWatch.history({ peer: 'Engine', name: 'engine.speed' })).toEqual([
        { sampleMs: 200, value: 1200 },
        { sampleMs: 400, value: 1200, gapBefore: true, gapKind: 'unavailable' },
        { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'unavailable' },
      ]);
      expect(allWatch.history({ peer: 'Engine', name: 'engine.temp' })).toEqual([
        { sampleMs: 100, value: 80 },
        { sampleMs: 200, value: 82 },
        { sampleMs: 300, value: 84 },
        { sampleMs: 400, value: 86 },
        { sampleMs: 500, value: 88 },
      ]);

      allWatch.close();
    } finally {
      front.close();
    }
  });

  it('syncs history on identical paused values redelivery after inactive recovery or peer reconnect', async () => {
    // Pattern (a): pre-existing inactive -> paused values cached in readings -> active -> identical values redelivered.
    {
      const { front, deliver, activeWatchId } = makeRig();
      try {
        await deliver(
          makeVarHello(
            makeVarSession(1, {
              variables: makePeersSummary([
                {
                  name: 'Engine',
                  incarnation: 'inc-1',
                  connection_id: 1,
                  variables: [makeVarDef('engine.speed', { availability: 'inactive' })],
                },
              ]),
            }),
          ),
          makeSynced(1),
        );
        const waves = createWaveforms(front, { history: 100 });
        waves.setSignals(['Engine.engine.speed']);
        await vi.advanceTimersByTimeAsync(0);
        const wid = activeWatchId();

        const pausedSample = makeValuesMsg(wid, 100, true, {
          Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
        });
        await deliver(pausedSample);
        expect(waves.series.get()[0]!.points).toEqual([]);

        await deliver({
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'active' } },
        });
        await deliver(pausedSample);

        expect(waves.series.get()[0]!.points).toEqual([{ sampleMs: 100, value: 1200 }]);
        waves.close();
      } finally {
        front.close();
      }
    }

    // Pattern (b): recorded point -> inactive -> paused sample at t=200 cached in readings -> WS reconnect -> active -> identical t=200 redelivered.
    {
      const { front, sockets, deliver, activeWatchId } = makeRig();
      try {
        const activeVars = makePeersSummary([
          {
            name: 'Engine',
            incarnation: 'inc-1',
            connection_id: 1,
            variables: [makeVarDef('engine.speed', { availability: 'active' })],
          },
        ]);
        const inactiveVars = makePeersSummary([
          {
            name: 'Engine',
            incarnation: 'inc-1',
            connection_id: 1,
            variables: [makeVarDef('engine.speed', { availability: 'inactive' })],
          },
        ]);
        await deliver(makeVarHello(makeVarSession(1, { variables: activeVars })), makeSynced(1));
        const waves = createWaveforms(front, { history: 100 });
        waves.setSignals(['Engine.engine.speed']);
        await vi.advanceTimersByTimeAsync(0);
        let wid = activeWatchId();

        await deliver(
          makeValuesMsg(wid, 100, false, {
            Engine: { sample_ms: 100, sample_connection_id: 1, values: { 'engine.speed': 1000 } },
          }),
        );
        await deliver({
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'inactive' } },
        });
        await deliver(
          makeValuesMsg(wid, 200, true, {
            Engine: { sample_ms: 200, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
          }),
        );
        expect(waves.series.get()[0]!.points).toEqual([{ sampleMs: 100, value: 1000 }]);

        // WS reconnects while still inactive, then availability becomes active and identical t=200 arrives.
        sockets.last().fail();
        await vi.advanceTimersByTimeAsync(500);
        sockets.last().open();
        deliver.reset();
        await deliver(makeVarHello(makeVarSession(1, { variables: inactiveVars })), makeSynced(1));
        wid = activeWatchId();
        await deliver({
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'active' } },
        });
        await deliver(
          makeValuesMsg(wid, 200, true, {
            Engine: { sample_ms: 200, sample_connection_id: 1, values: { 'engine.speed': 1200 } },
          }),
        );
        // Subsequent sample t=300 must stay continuous (no leaked pendingBreak or resyncPending).
        await deliver(
          makeValuesMsg(wid, 300, false, {
            Engine: { sample_ms: 300, sample_connection_id: 1, values: { 'engine.speed': 1300 } },
          }),
        );

        expect(waves.series.get()[0]!.points).toEqual([
          { sampleMs: 100, value: 1000 },
          { sampleMs: 200, value: 1200, gapBefore: true, gapKind: 'unavailable' },
          { sampleMs: 300, value: 1300 },
        ]);
        waves.close();
      } finally {
        front.close();
      }
    }

    // Pattern (c): recorded [100, 200 (paused)] -> inactive->active AND peer.connected false->true (no sample_connection_id) -> identical t=200 redelivered.
    {
      const { front, deliver, activeWatchId } = makeRig();
      try {
        await deliver(
          makeVarHello(
            makeVarSession(1, {
              variables: makePeersSummary([
                { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
                { name: 'Dashboard', incarnation: 'inc-d1', connection_id: 1 },
              ]),
            }),
          ),
          makeSynced(1),
        );
        const waves = createWaveforms(front, { history: 100 });
        waves.setSignals(['Engine.engine.speed', 'Dashboard.dash.speed']);
        await vi.advanceTimersByTimeAsync(0);
        const wid = activeWatchId();

        await deliver(
          makeValuesMsg(wid, 100, false, {
            Engine: { sample_ms: 100, values: { 'engine.speed': 1000 } },
            Dashboard: { sample_ms: 100, values: { 'dash.speed': 40 } },
          }),
          makeValuesMsg(wid, 200, true, {
            Engine: { sample_ms: 200, values: { 'engine.speed': 1200 } },
            Dashboard: { sample_ms: 200, values: { 'dash.speed': 50 } },
          }),
        );

        // Engine goes inactive -> active; Dashboard disconnects -> reconnects (no sample_connection_id).
        await deliver({
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'inactive' } },
        });
        await deliver({
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'active' } },
        });
        await deliver({
          type: 'variables',
          run_id: '1',
          variables: makePeersSummary([
            { name: 'Engine', connected: true, incarnation: 'inc-1', connection_id: 1 },
            { name: 'Dashboard', connected: false, incarnation: 'inc-d1', connection_id: 0 },
          ]),
        });
        await deliver({
          type: 'variables',
          run_id: '1',
          variables: makePeersSummary([
            { name: 'Engine', connected: true, incarnation: 'inc-1', connection_id: 1 },
            { name: 'Dashboard', connected: true, incarnation: 'inc-d1', connection_id: 1 },
          ]),
        });

        // Identical paused t=200 frame arrives, followed by t=300.
        let seriesNotifications = 0;
        const stopSeries = waves.series.subscribe(() => {
          seriesNotifications += 1;
        });
        await deliver(
          makeValuesMsg(wid, 200, true, {
            Engine: { sample_ms: 200, values: { 'engine.speed': 1200 } },
            Dashboard: { sample_ms: 200, values: { 'dash.speed': 50 } },
          }),
        );
        expect(seriesNotifications).toBe(1);

        // Another identical paused t=200 frame with no new break must NOT trigger extra notifications.
        await deliver(
          makeValuesMsg(wid, 200, true, {
            Engine: { sample_ms: 200, values: { 'engine.speed': 1200 } },
            Dashboard: { sample_ms: 200, values: { 'dash.speed': 50 } },
          }),
        );
        expect(seriesNotifications).toBe(1);
        stopSeries();

        await deliver(
          makeValuesMsg(wid, 300, false, {
            Engine: { sample_ms: 300, values: { 'engine.speed': 1300 } },
            Dashboard: { sample_ms: 300, values: { 'dash.speed': 60 } },
          }),
        );

        const [engineSeries, dashSeries] = waves.series.get();
        expect(engineSeries!.points).toEqual([
          { sampleMs: 100, value: 1000 },
          { sampleMs: 200, value: 1200, gapBefore: true, gapKind: 'unavailable' },
          { sampleMs: 300, value: 1300 },
        ]);
        expect(dashSeries!.points).toEqual([
          { sampleMs: 100, value: 40 },
          { sampleMs: 200, value: 50, gapBefore: true, gapKind: 'peer-disconnected' },
          { sampleMs: 300, value: 60 },
        ]);
        waves.close();
      } finally {
        front.close();
      }
    }
  });

  it('handles waves.setSignals swaps, Binding.setVisible re-subscription during inactive, and multi-watch sharing', async () => {
    const { front, client, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );

      // 1. setSignals retains common signal history (including gapBefore) and drops removed signal.
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed', 'Engine.engine.temp']);
      await vi.advanceTimersByTimeAsync(0);
      let wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: {
            sample_ms: 100,
            sample_connection_id: 1,
            values: { 'engine.speed': 1000, 'engine.temp': 70 },
          },
        }),
        makeValuesMsg(wid, 200, false, {
          Engine: {
            sample_ms: 200,
            sample_connection_id: 2,
            values: { 'engine.speed': 1100, 'engine.temp': 72 },
          },
        }),
      );

      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      expect(waves.series.get()).toEqual([
        {
          ref: { peer: 'Engine', name: 'engine.speed' },
          points: [
            { sampleMs: 100, value: 1000 },
            { sampleMs: 200, value: 1100, gapBefore: true, gapKind: 'peer-change' },
          ],
        },
      ]);
      // Re-adding engine.temp starts clean because its history was dropped.
      waves.setSignals(['Engine.engine.speed', 'Engine.engine.temp']);
      await vi.advanceTimersByTimeAsync(0);
      expect(waves.series.get()[1]!.points).toEqual([]);
      waves.close();
      await vi.advanceTimersByTimeAsync(0);

      // 2. Binding.setVisible(false -> true) across an inactive transition suppresses inactive values.
      const binding = client.variables.bind(
        { peer: 'Engine', name: 'engine.speed' },
        { history: 50, visible: true },
      );
      await vi.advanceTimersByTimeAsync(0);
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 300, false, {
          Engine: { sample_ms: 300, sample_connection_id: 2, values: { 'engine.speed': 1200 } },
        }),
      );
      expect(binding.history()).toEqual([{ sampleMs: 300, value: 1200 }]);

      binding.setVisible(false);
      await vi.advanceTimersByTimeAsync(0);
      await deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.speed': 'inactive' } },
      });
      binding.setVisible(true);
      await vi.advanceTimersByTimeAsync(0);
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 400, false, {
          Engine: { sample_ms: 400, sample_connection_id: 2, values: { 'engine.speed': 999 } },
        }),
      );
      expect(binding.history()).toEqual([]);

      await deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.speed': 'active' } },
      });
      await deliver(
        makeValuesMsg(wid, 500, false, {
          Engine: { sample_ms: 500, sample_connection_id: 2, values: { 'engine.speed': 1300 } },
        }),
      );
      expect(binding.history()).toEqual([{ sampleMs: 500, value: 1300 }]);
      binding.close();

      // 3. Shared multi-watch history preserves continuity across watchers and frees only when last closes.
      const ref = { peer: 'Engine', name: 'engine.speed' };
      const wLarge = client.variables.watch([ref], { history: 50 });
      const wSmall = client.variables.watch([ref], { history: 2 });
      await vi.advanceTimersByTimeAsync(0);
      wid = activeWatchId();
      await deliver(
        makeValuesMsg(wid, 600, false, {
          Engine: { sample_ms: 600, sample_connection_id: 2, values: { 'engine.speed': 1400 } },
        }),
        makeValuesMsg(wid, 700, false, {
          Engine: { sample_ms: 700, sample_connection_id: 3, values: { 'engine.speed': 1400 } },
        }),
        makeValuesMsg(wid, 800, false, {
          Engine: { sample_ms: 800, sample_connection_id: 3, values: { 'engine.speed': 1500 } },
        }),
      );
      expect(wLarge.history(ref)).toHaveLength(3);
      expect(wSmall.history(ref)).toEqual([
        { sampleMs: 700, value: 1400, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 800, value: 1500 },
      ]);
      wLarge.close();
      expect(wSmall.history(ref)).toHaveLength(2);
      wSmall.close();
      await vi.advanceTimersByTimeAsync(0);

      const fresh = client.variables.watch([ref], { history: 50 });
      expect(fresh.history(ref)).toEqual([]);
      fresh.close();
    } finally {
      front.close();
    }
  });

  it('releases all history memory cleanly across 20 mount/unmount cycles', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );

      for (let cycle = 0; cycle < 20; cycle++) {
        const waves = createWaveforms(front, { history: 64 });
        waves.setSignals(['Engine.engine.speed', 'Engine.engine.temp']);
        await vi.advanceTimersByTimeAsync(0);
        const wid = activeWatchId();
        await deliver(
          makeValuesMsg(wid, cycle * 100 + 10, false, {
            Engine: {
              sample_ms: cycle * 100 + 10,
              sample_connection_id: cycle + 1,
              values: { 'engine.speed': 1000 + cycle, 'engine.temp': 60 + cycle },
            },
          }),
          makeValuesMsg(wid, cycle * 100 + 20, false, {
            Engine: {
              sample_ms: cycle * 100 + 20,
              sample_connection_id: cycle + 2,
              values: { 'engine.speed': 1010 + cycle, 'engine.temp': 61 + cycle },
            },
          }),
        );
        expect(waves.series.get()[0]?.points).toHaveLength(2);
        waves.close();
        await vi.advanceTimersByTimeAsync(0);
      }
    } finally {
      front.close();
    }

    // Directly verify HistoryStore internal Map/Set and historyReserved teardown on VariablesFeed.
    const sent: unknown[] = [];
    let deliverBatch: ((batch: readonly unknown[]) => void) | null = null;
    const feed = new VariablesFeed(
      {
        send: (m) => sent.push(m),
        onBatch: (listener) => {
          deliverBatch = (batch) => listener(batch, () => true);
          return () => undefined;
        },
      },
      new FakeHttp().transport,
    );
    deliverBatch!([
      makeVarHello(
        makeVarSession(1, {
          variables: makePeersSummary([{ name: 'Engine', incarnation: 'inc-1', connection_id: 1 }]),
        }),
      ),
      makeSynced(1),
    ]);

    for (let cycle = 0; cycle < 20; cycle++) {
      const w = feed.watch(
        [
          { peer: 'Engine', name: 'engine.speed' },
          { peer: 'Engine', name: 'engine.temp' },
        ],
        { history: 64 },
      );
      await vi.advanceTimersByTimeAsync(0);
      const watches = sent.filter(
        (m): m is { type: 'watch'; id: number } =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
      );
      const wid = watches[watches.length - 1]!.id;
      deliverBatch!([
        makeValuesMsg(wid, cycle * 100 + 10, false, {
          Engine: {
            sample_ms: cycle * 100 + 10,
            sample_connection_id: cycle + 1,
            values: { 'engine.speed': 1000 + cycle, 'engine.temp': 60 + cycle },
          },
        }),
        {
          type: 'availability',
          run_id: '1',
          peers: { Engine: { 'engine.speed': 'inactive' } },
        },
        { type: 'resync', message: 'slow-client' },
      ]);
      w.close();
      await vi.advanceTimersByTimeAsync(0);
    }

    const store = inspectFeedHistoryStore(feed);
    expect(store.historyReserved).toBe(0);
    expect(store.histories.size).toBe(0);
    expect(store.lastConnectionIds.size).toBe(0);
    expect(store.pendingBreaks.size).toBe(0);
    expect(store.unavailableKeys.size).toBe(0);
    expect(store.resyncPendingKeys.size).toBe(0);
    feed.dispose();
  });

  it('does not consume peer-disconnected break on cached same-connection re-deliveries or trailing pre-stop samples', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-e1', connection_id: 2 },
              { name: 'Dashboard', incarnation: 'inc-d1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed', 'Dashboard.dash.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      // Pre-stop samples on Engine (cid=2) and Dashboard (cid=1).
      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, sample_connection_id: 2, values: { 'engine.speed': 550 } },
          Dashboard: { sample_ms: 100, sample_connection_id: 1, values: { 'dash.speed': 550 } },
        }),
        makeValuesMsg(wid, 120, false, {
          Engine: { sample_ms: 120, sample_connection_id: 2, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 120, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
      );

      // Engine disconnects while Dashboard keeps advancing and server re-sends Engine's cached
      // pre-stop sample (sample_ms=120, cid=2) as well as a trailing pre-stop sample (130, cid=2).
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-e1', connection_id: 2 },
          { name: 'Dashboard', connected: true, incarnation: 'inc-d1', connection_id: 1 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 130, false, {
          Engine: { sample_ms: 120, sample_connection_id: 2, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 130, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
      );
      await deliver(
        makeValuesMsg(wid, 150, false, {
          Engine: { sample_ms: 120, sample_connection_id: 2, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 150, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
      );
      await deliver(
        makeValuesMsg(wid, 155, false, {
          Engine: { sample_ms: 130, sample_connection_id: 2, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 155, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
      );

      // Engine restarts on cid=3 and emits new samples.
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: true, incarnation: 'inc-e2', connection_id: 3 },
          { name: 'Dashboard', connected: true, incarnation: 'inc-d1', connection_id: 1 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 170, false, {
          Engine: { sample_ms: 165, sample_connection_id: 3, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 170, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
        makeValuesMsg(wid, 190, false, {
          Engine: { sample_ms: 185, sample_connection_id: 3, values: { 'engine.speed': 650 } },
          Dashboard: { sample_ms: 190, sample_connection_id: 1, values: { 'dash.speed': 650 } },
        }),
      );

      const [engineSeries, dashSeries] = waves.series.get();
      expect(engineSeries!.points).toEqual([
        { sampleMs: 100, value: 550 },
        { sampleMs: 120, value: 650 },
        { sampleMs: 130, value: 650 },
        { sampleMs: 165, value: 650, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 185, value: 650 },
      ]);
      const engineSegs = toWaveformSegments(engineSeries!.points);
      expect(engineSegs).toHaveLength(2);
      expect(engineSegs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 120, 130]);
      expect(engineSegs[1]?.points.map((p) => p.sampleMs)).toEqual([165, 185]);
      expect(engineSegs[1]?.gapBefore).toBe('peer-change');
      expect(toWaveformSegments(dashSeries!.points)).toHaveLength(1);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('does not consume peer-disconnected break on cached same-step re-deliveries while disconnected on legacy servers without sample_connection_id', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-e1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, values: { 'engine.speed': 1200 } },
        }),
        makeValuesMsg(wid, 200, false, {
          Engine: { sample_ms: 200, values: { 'engine.speed': 1200 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-e1', connection_id: 0 },
        ]),
      });
      // Cached same-step re-delivery while still disconnected (no sample_connection_id).
      await deliver(
        makeValuesMsg(wid, 250, false, {
          Engine: { sample_ms: 200, values: { 'engine.speed': 1200 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: true, incarnation: 'inc-e2', connection_id: 2 },
        ]),
      });
      await deliver(
        makeValuesMsg(wid, 500, false, {
          Engine: { sample_ms: 500, values: { 'engine.speed': 1200 } },
        }),
        makeValuesMsg(wid, 600, false, {
          Engine: { sample_ms: 600, values: { 'engine.speed': 1200 } },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 600, value: 1200 },
      ]);
      const segs = toWaveformSegments(pts);
      expect(segs).toHaveLength(2);
      expect(segs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200]);
      expect(segs[1]?.points.map((p) => p.sampleMs)).toEqual([500, 600]);
      waves.close();
    } finally {
      front.close();
    }
  });

  it('does not retroactively split the final sample when a delayed cached values frame arrives after variables(state=ended) on legacy servers', async () => {
    const { front, deliver, activeWatchId } = makeRig();
    try {
      await deliver(
        makeVarHello(
          makeVarSession(1, {
            variables: makePeersSummary([
              { name: 'Engine', incarnation: 'inc-e1', connection_id: 1 },
            ]),
          }),
        ),
        makeSynced(1),
      );
      const waves = createWaveforms(front, { history: 100 });
      waves.setSignals(['Engine.engine.speed']);
      await vi.advanceTimersByTimeAsync(0);
      const wid = activeWatchId();

      await deliver(
        makeValuesMsg(wid, 100, false, {
          Engine: { sample_ms: 100, values: { 'engine.speed': 550 } },
        }),
        makeValuesMsg(wid, 120, false, {
          Engine: { sample_ms: 120, values: { 'engine.speed': 650 } },
        }),
      );
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: makePeersSummary([
          { name: 'Engine', connected: false, incarnation: 'inc-e1', connection_id: 0 },
        ]),
      });
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: {
          ...makePeersSummary([
            { name: 'Engine', connected: false, incarnation: 'inc-e1', connection_id: 0 },
          ]),
          state: 'ended',
        },
      });
      // Delayed cached values frame for the last pre-stop sample arrives after variables(state=ended).
      await deliver(
        makeValuesMsg(wid, 120, false, {
          Engine: { sample_ms: 120, values: { 'engine.speed': 650 } },
        }),
      );

      const pts = waves.series.get()[0]!.points;
      expect(pts).toEqual([
        { sampleMs: 100, value: 550 },
        { sampleMs: 120, value: 650 },
      ]);
      expect(toWaveformSegments(pts)).toHaveLength(1);
      waves.close();
    } finally {
      front.close();
    }
  });
});
