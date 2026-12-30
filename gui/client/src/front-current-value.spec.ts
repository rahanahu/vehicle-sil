import {
  PROTOCOL_VERSION,
  SAMPLE_PROVENANCE_FEATURE,
  readAppInfo,
  readServerMessage,
} from './protocol-public';
import { ActionError } from './front-types';
import { connectWithTransport, createFrontWithTransport, getLowClient, watch } from './front';
import { createVariableEditor } from './variable-editor';
import { createPanelVariableHandle } from './panel';
import { buildProtocolExample } from './testing/protocol-fixtures';
import type { HttpRequest, HttpTransport } from './http';
import type { SocketHandlers } from './connection';

type HttpDone = Parameters<HttpTransport>[1];

interface HarnessOptions {
  readonly features?: readonly string[] | null;
  readonly wireConnId?: boolean;
  readonly httpHandler?: (req: HttpRequest, done: HttpDone) => void;
}

const APP_ANSWER_DEFAULT = (buildProtocolExample('app') as { response: Record<string, unknown> })
  .response;

function makeHarness(options: HarnessOptions = {}) {
  const features = options.features === undefined ? [SAMPLE_PROVENANCE_FEATURE] : options.features;
  const wireConnId = options.wireConnId ?? true;
  let socket: SocketHandlers | null = null;
  let watchId = 0;
  const allWatchIds = new Set<number>();
  let seq = 0;
  let rev = 0;
  let currentRunId = '1';
  let socketCreateCount = 0;
  let socketCloseCount = 0;

  const front = createFrontWithTransport({
    baseUrl: 'http://example.invalid/',
    token: 'fixture',
    autoConnect: false,
    batchMs: 0,
    socket: (_url, h) => {
      socketCreateCount += 1;
      socket = h;
      return {
        close() {
          socketCloseCount += 1;
        },
        send(text) {
          const m = JSON.parse(text) as { type?: string; id?: number };
          if (m.type === 'watch' && typeof m.id === 'number') {
            watchId = m.id;
            allWatchIds.add(m.id);
          } else if (m.type === 'unwatch' && typeof m.id === 'number') {
            allWatchIds.delete(m.id);
          }
        },
      };
    },
    http: (req, done) => {
      if (options.httpHandler) {
        options.httpHandler(req, done);
        return;
      }
      queueMicrotask(() =>
        done({
          ok: true,
          body: { run_id: currentRunId, operation: 101, all_queued: true },
        }),
      );
    },
  });
  const low = getLowClient(front);
  const ok = { ok: true, reason: null, message: null, caution: null };

  const mkState = ({
    paused = false,
    epoch = 1,
    ms = 100,
    holding = false,
    phase = 'running',
    stopRequests = 0,
    writeAllowed = ok,
  }: {
    paused?: boolean;
    epoch?: number;
    ms?: number;
    holding?: boolean;
    phase?: string;
    stopRequests?: number;
    writeAllowed?: { ok: boolean; reason: string | null; message: string | null; caution: null };
  } = {}) => ({
    event: 'state',
    rev: ++rev,
    seq: rev,
    t_ms: rev,
    phase,
    paused,
    paused_at_ms: paused ? ms : null,
    paused_at_ns: paused ? ms * 1e6 : null,
    time_epoch: epoch,
    holding,
    speed: 1,
    pacing: 'on-time',
    stop: { requests: stopRequests, by: stopRequests > 0 ? 'gui' : null },
    scenario: writeAllowed !== ok,
    outside: [],
    allowed: {
      pause: ok,
      resume: ok,
      step: { ...ok, min_ms: 10, max_ms: 5000 },
      write: writeAllowed,
      stop: ok,
      run_until: ok,
      speed: { ...ok, min: 0.5, max: 100 },
    },
  });

  const mkVar = (name: string, type = 'real', extra: Record<string, unknown> = {}) => ({
    name,
    type,
    role: 'input',
    writable: true,
    builtin: false,
    availability: 'active',
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...extra,
  });

  const mkCatalog = ({
    state = 'ready',
    reason = null as string | null,
    aConn = 1,
    aInc = 'a',
    aConnected = true,
    aAvail = 'active',
    bConn = 2,
    bInc = 'b',
    bConnected = true,
    bAvail = 'active',
  } = {}) => ({
    state,
    reason,
    initial: { state: state === 'ready' ? 'ready' : 'pending' },
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
    operations_open_omitted: 0,
    peers: [
      {
        name: 'A',
        incarnation: aInc,
        connection_id: aConn,
        connected: aConnected,
        step0_eligible: true,
        variables: [
          mkVar('x', 'real', { availability: aAvail }),
          mkVar('mode', 'enum', {
            availability: 'active',
            enum: [
              { name: 'OFF', value: 0 },
              { name: 'ON', value: 1 },
            ],
          }),
        ],
      },
      {
        name: 'B',
        incarnation: bInc,
        connection_id: bConn,
        connected: bConnected,
        step0_eligible: true,
        variables: [mkVar('z', 'bool', { availability: bAvail })],
      },
    ],
  });

  const mkSession = ({
    id = '1',
    state = 'running',
    phase = 'running',
    stop = 'none',
    launcherState,
    variables,
    result = null as Record<string, unknown> | null,
    launcher = null as Record<string, unknown> | null,
  }: {
    id?: string;
    state?: string;
    phase?: string;
    stop?: string;
    launcherState: Record<string, unknown>;
    variables: Record<string, unknown>;
    result?: Record<string, unknown> | null;
    launcher?: Record<string, unknown> | null;
  }) => ({
    id,
    state,
    phase,
    file: 'sim.yaml',
    stop,
    launcher: launcher ?? {
      mode: 'cold',
      pid: 1,
      running: result === null && state !== 'ended',
      process_alive: result === null && state !== 'ended',
      exit_code: result === null ? null : result['ok'] ? 0 : 1,
      signal: null,
      silent_s: null,
    },
    allowed: { start: ok, stop: ok, force: ok, save: ok },
    timeline_url: null,
    intent: {},
    launcher_state: launcherState,
    variables,
    ...(result !== null ? { result } : {}),
  });

  const flushTick = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };

  const sendRaw = async (msg: Record<string, unknown>) => {
    socket!.message(JSON.stringify(msg));
    await flushTick();
  };

  const sendBatchRaw = async (msgs: readonly Record<string, unknown>[]) => {
    for (const m of msgs) socket!.message(JSON.stringify(m));
    await flushTick();
  };

  const send = async (
    type: string,
    data: Record<string, unknown>,
    runId: string | null = currentRunId,
  ) => {
    await sendRaw({
      type,
      ...(type === 'values' ? {} : { stream_seq: ++seq }),
      ...(type === 'hello' || type === 'resync' ? {} : { run_id: runId }),
      ...data,
    });
  };

  const helloPayload = ({
    instance = 'srv-1',
    runId = '1',
    launcherState,
    catalog,
    sessionState = 'running',
    sessionPhase = 'running',
    replay = null as Record<string, unknown> | null,
    overrideFeatures = features,
  }: {
    instance?: string;
    runId?: string;
    launcherState: Record<string, unknown> | null;
    catalog: Record<string, unknown>;
    sessionState?: string;
    sessionPhase?: string;
    replay?: Record<string, unknown> | null;
    overrideFeatures?: readonly string[] | null;
  }) => ({
    vehicle_sil_gui: PROTOCOL_VERSION,
    version: '0.15.0',
    instance,
    ...(overrideFeatures !== null ? { features: [...overrideFeatures] } : {}),
    allowed: { start: ok, stop: ok, force: ok, save: ok },
    runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
    session:
      launcherState === null
        ? null
        : mkSession({
            id: runId,
            state: sessionState,
            phase: sessionPhase,
            launcherState,
            variables: catalog,
          }),
    replay,
  });

  const openAndHello = async (opts: {
    instance?: string;
    runId?: string;
    launcherState: Record<string, unknown> | null;
    catalog: Record<string, unknown>;
    sessionState?: string;
    sessionPhase?: string;
    replay?: Record<string, unknown> | null;
    overrideFeatures?: readonly string[] | null;
  }) => {
    currentRunId = opts.runId ?? '1';
    socket!.open();
    await send('hello', helloPayload(opts));
    if (opts.overrideFeatures !== null && features !== null) {
      await send('synced', { last_seq: null }, opts.launcherState === null ? null : currentRunId);
    }
  };

  const sendValues = async ({
    aVal,
    aMode,
    bVal,
    includeA = true,
    includeB = true,
    paused = false,
    timeEpoch = 1 as number | null,
    simMs = 100 as number | null,
    simNs = (simMs === null ? null : simMs * 1e6) as number | null,
    holding = false,
    aSampleMs = simMs ?? 100,
    aSampleSeq = 1,
    aConnId = undefined as number | undefined,
    bSampleMs = simMs ?? 100,
    bSampleSeq = 1,
    bConnId = undefined as number | undefined,
    runId = currentRunId,
  }: {
    aVal?: number | boolean | null;
    aMode?: number | boolean | null;
    bVal?: number | boolean | null;
    includeA?: boolean;
    includeB?: boolean;
    paused?: boolean;
    timeEpoch?: number | null;
    simMs?: number | null;
    simNs?: number | null;
    holding?: boolean;
    aSampleMs?: number;
    aSampleSeq?: number;
    aConnId?: number | undefined;
    bSampleMs?: number;
    bSampleSeq?: number;
    bConnId?: number | undefined;
    runId?: string;
  }) => {
    const ids = [...allWatchIds];
    if (ids.length === 0) ids.push(watchId);
    for (const wid of ids) {
      const peers: Record<string, unknown> = {};
      if (includeA) {
        const values: Record<string, unknown> = {};
        if (aVal !== undefined) values['x'] = aVal;
        if (aMode !== undefined) values['mode'] = aMode;
        peers['A'] = {
          sample_ms: aSampleMs,
          sample_ns: aSampleMs * 1e6,
          sample_seq: aSampleSeq,
          ...(wireConnId && aConnId !== undefined ? { sample_connection_id: aConnId } : {}),
          values,
        };
      }
      if (includeB) {
        peers['B'] = {
          sample_ms: bSampleMs,
          sample_ns: bSampleMs * 1e6,
          sample_seq: bSampleSeq,
          ...(wireConnId && bConnId !== undefined ? { sample_connection_id: bConnId } : {}),
          values: { z: bVal ?? false },
        };
      }
      socket!.message(
        JSON.stringify({
          type: 'values',
          watch_id: wid,
          run_id: runId,
          paused,
          time_epoch: timeEpoch,
          holding,
          sim_ms: simMs,
          sim_ns: simNs,
          peers,
        }),
      );
    }
    await flushTick();
  };

  return {
    front,
    low,
    ok,
    getSocket: () => socket,
    getSocketCounts: () => ({ created: socketCreateCount, closed: socketCloseCount }),
    mkState,
    mkCatalog,
    mkSession,
    helloPayload,
    openAndHello,
    send,
    sendRaw,
    sendBatchRaw,
    sendEvent: (st: Record<string, unknown>, runId = currentRunId) =>
      send('event', { event: st }, runId),
    sendVars: (cat: Record<string, unknown>, runId = currentRunId) =>
      send('variables', { variables: cat }, runId),
    sendAvail: (peers: Record<string, Record<string, string>>, runId = currentRunId) =>
      send('availability', { peers }, runId),
    sendValues,
    flushTick,
    setRunId: (id: string) => {
      currentRunId = id;
    },
    nextStreamSeq: () => ++seq,
  };
}

describe('VariableView.current_value provenance and guarantees', () => {
  it('handles waiting, 0, false, null, inactive, unknown, and read-failing with past value/time retained', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const vb = h.front.variable('B.z');
    let notifA = 0;
    const offA = va.subscribe(() => {
      notifA += 1;
    });
    const offB = vb.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
      });

      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBeNull();
      expect(va.get().sample_ms).toBeNull();

      // 0 and false are valid current values.
      await h.sendValues({
        aVal: 0,
        bVal: false,
        simMs: 10,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(0);
      expect(vb.get().current_value).toBe(false);

      // Missing (null) reading clears current_value while retaining sample_ms.
      await h.sendValues({
        aVal: null,
        bVal: false,
        simMs: 20,
        aSampleSeq: 2,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBeNull();
      expect(va.get().sample_ms).toBe(20);

      await h.sendValues({
        aVal: 15,
        bVal: false,
        simMs: 30,
        aSampleSeq: 3,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(15);

      // inactive clears current_value while preserving past value/time and notifying subscribers.
      const beforeInact = notifA;
      await h.sendAvail({ A: { x: 'inactive', mode: 'active' } });
      expect(notifA).toBeGreaterThan(beforeInact);
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(15);
      expect(va.get().sample_ms).toBe(30);

      // unknown is NOT conflated with inactive: preserves measured value and exposes availability='unknown'.
      const beforeUnk = notifA;
      await h.sendAvail({ A: { x: 'unknown', mode: 'active' } });
      expect(notifA).toBeGreaterThan(beforeUnk);
      expect(va.get().current_value).toBe(15);
      expect(va.get().availability).toBe('unknown');

      const beforeAct = notifA;
      await h.sendAvail({ A: { x: 'active', mode: 'active' } });
      expect(notifA).toBeGreaterThan(beforeAct);
      expect(va.get().current_value).toBe(15);
      expect(va.get().availability).toBe('active');

      // Read failure clears current_value while keeping value/sample_ms and notifying.
      const beforeRf = notifA;
      await h.sendVars(h.mkCatalog({ reason: 'read timeout', aConn: 1, bConn: 2 }));
      expect(notifA).toBeGreaterThan(beforeRf);
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(15);
      expect(va.get().sample_ms).toBe(30);
      expect(va.get().condition.kind).toBe('stale');

      // Recovery on the same connection restores current_value.
      await h.sendVars(h.mkCatalog({ reason: null, aConn: 1, bConn: 2 }));
      expect(va.get().current_value).toBe(15);
    } finally {
      offA();
      offB();
      h.front.close();
    }
  });

  it('enforces 0 ms hold, Pause stop-point confirmation, Resume boundary, normal stop vs fault/crash, and new-run reset', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const vb = h.front.variable('B.z');
    const offA = va.subscribe(() => undefined);
    const offB = vb.subscribe(() => undefined);
    try {
      expect(va.get().current_value).toBeNull();

      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({
          paused: true,
          epoch: 1,
          ms: 0,
          holding: true,
          phase: 'waiting',
        }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
        sessionPhase: 'waiting',
      });
      expect(h.front.status.get().run).toBe('paused');
      expect(va.get().current_value).toBeNull();

      // Holding frame is unconfirmed -> null.
      await h.sendValues({
        aVal: 88,
        bVal: true,
        paused: true,
        timeEpoch: 1,
        simMs: 0,
        holding: true,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();

      // Normal Pause at 100 ms, epoch 2: wrong epoch and wrong simMs stay null.
      await h.sendEvent(h.mkState({ paused: true, epoch: 2, ms: 100, holding: false }));
      await h.sendValues({
        aVal: 11,
        bVal: false,
        paused: true,
        timeEpoch: 1,
        simMs: 100,
        aSampleSeq: 2,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();

      await h.sendValues({
        aVal: 12,
        bVal: false,
        paused: true,
        timeEpoch: 2,
        simMs: 90,
        aSampleSeq: 3,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();

      // Exact stop-point confirmation with 0 and false.
      await h.sendValues({
        aVal: 0,
        bVal: false,
        paused: true,
        timeEpoch: 2,
        simMs: 100,
        aSampleSeq: 4,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(0);
      expect(vb.get().current_value).toBe(false);
      expect(va.get().condition.kind).toBe('paused');

      // Resume before a running sample arrives: old paused sample MUST NOT appear as running current_value.
      await h.sendEvent(h.mkState({ paused: false, epoch: 3, ms: 100 }));
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(0);

      // Running sample arrives.
      await h.sendValues({
        aVal: 21,
        bVal: true,
        paused: false,
        timeEpoch: 3,
        simMs: 110,
        aSampleSeq: 5,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(21);

      // Pause unconfirmed -> same-connection Resume permits latest running sample.
      await h.sendEvent(h.mkState({ paused: true, epoch: 4, ms: 120 }));
      expect(va.get().current_value).toBeNull();
      await h.sendEvent(h.mkState({ paused: false, epoch: 5, ms: 120 }));
      expect(va.get().current_value).toBe(21);

      // Stopping drops current_value immediately even while variables.status is still ready.
      await h.sendEvent(
        h.mkState({ paused: false, epoch: 5, ms: 120, phase: 'stopping', stopRequests: 1 }),
      );
      expect(h.front.status.get().run).toBe('stopping');
      expect(va.get().current_value).toBeNull();

      // Normal stop retains past value/time and is non-fault.
      const endVars = h.mkCatalog({ state: 'ended', aConn: 1, bConn: 2 });
      await h.send('session', {
        session: h.mkSession({
          id: '1',
          state: 'ended',
          phase: 'ended',
          launcherState: h.mkState({
            paused: false,
            epoch: 5,
            ms: 120,
            phase: 'ended',
            stopRequests: 1,
          }),
          variables: endVars,
          result: {
            end: 'stopped',
            result: 'stopped',
            ok: true,
            message: 'stopped',
            scenario: null,
          },
        }),
      });
      await h.sendVars(endVars);
      expect(h.front.status.get().problem).toBeNull();
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(21);
      expect(va.get().sample_ms).toBe(110);

      // New Run 2 immediately clears Run 1 value and current_value.
      h.setRunId('2');
      await h.send(
        'session',
        {
          session: h.mkSession({
            id: '2',
            state: 'running',
            phase: 'running',
            launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
            variables: h.mkCatalog({
              state: 'unknown',
              aConn: 0,
              aInc: '',
              aConnected: false,
              bConn: 0,
              bInc: '',
              bConnected: false,
            }),
          }),
        },
        '2',
      );
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBeNull();
      expect(va.get().sample_ms).toBeNull();

      // Crashed launcher (even while variables stay ready) clears current_value.
      await h.sendVars(h.mkCatalog({ aConn: 10, aInc: 'a2', bConn: 11, bInc: 'b2' }), '2');
      await h.sendValues({
        aVal: 44,
        bVal: true,
        paused: false,
        timeEpoch: 1,
        simMs: 60,
        aSampleSeq: 1,
        aConnId: 10,
        bConnId: 11,
        runId: '2',
      });
      expect(va.get().current_value).toBe(44);
      await h.send(
        'session',
        {
          session: h.mkSession({
            id: '2',
            state: 'running',
            phase: 'running',
            launcherState: h.mkState({ paused: false, epoch: 1, ms: 60 }),
            variables: h.mkCatalog({ aConn: 10, aInc: 'a2', bConn: 11, bInc: 'b2' }),
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 137,
              signal: null,
              silent_s: null,
            },
          }),
        },
        '2',
      );
      expect(h.front.status.get().run).toBe('crashed');
      expect(va.get().current_value).toBeNull();
    } finally {
      offA();
      offB();
      h.front.close();
    }
  });

  it('rejects old/zero connection origins, isolates healthy peer B during peer A reconnect/replacement, and handles early new-gen sample', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const vb = h.front.variable('B.z');
    let notifA = 0;
    const offA = va.subscribe(() => {
      notifA += 1;
    });
    const offB = vb.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 5, ms: 130 }),
        catalog: h.mkCatalog({ aConn: 1, aInc: 'a', bConn: 2, bInc: 'b' }),
      });
      await h.sendValues({
        aVal: 26,
        bVal: false,
        timeEpoch: 5,
        simMs: 130,
        aSampleSeq: 10,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(26);
      expect(vb.get().current_value).toBe(false);

      // Explicit disconnect -> same-incarnation reconnect conn 1 -> 2.
      await h.sendVars(h.mkCatalog({ aConn: 0, aInc: '', aConnected: false, bConn: 2, bInc: 'b' }));
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(26);
      expect(vb.get().current_value).toBe(false);

      await h.sendVars(h.mkCatalog({ aConn: 2, aInc: 'a', aConnected: true, bConn: 2, bInc: 'b' }));
      expect(va.get().current_value).toBeNull();
      expect(vb.get().current_value).toBe(false);

      // Re-emitted cached sample with old origin conn=1 must stay null.
      await h.sendValues({
        aVal: 26,
        bVal: false,
        timeEpoch: 5,
        simMs: 140,
        aSampleMs: 130,
        aSampleSeq: 10,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();
      expect(vb.get().current_value).toBe(false);

      // Fresh sample from conn=2 with identical value/time restores current_value.
      await h.sendValues({
        aVal: 26,
        bVal: false,
        timeEpoch: 5,
        simMs: 145,
        aSampleMs: 130,
        aSampleSeq: 11,
        aConnId: 2,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(26);

      // Late conn=1 and conn=0 frames MUST NOT overwrite valid conn=2 reading.
      await h.sendValues({
        aVal: 19,
        bVal: false,
        timeEpoch: 5,
        simMs: 146,
        aSampleMs: 115,
        aSampleSeq: 9,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(26);
      expect(va.get().value).toBe(26);
      await h.sendValues({
        aVal: 18,
        bVal: false,
        timeEpoch: 5,
        simMs: 147,
        aSampleMs: 116,
        aSampleSeq: 9,
        aConnId: 0,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(26);
      expect(va.get().value).toBe(26);

      // Direct conn_id 2 -> 3 without disconnect frame MUST drop current_value to null AND notify.
      const beforeDirect = notifA;
      await h.sendVars(h.mkCatalog({ aConn: 3, aInc: 'a', aConnected: true, bConn: 2, bInc: 'b' }));
      expect(notifA).toBeGreaterThan(beforeDirect);
      expect(va.get().current_value).toBeNull();
      expect(vb.get().current_value).toBe(false);

      await h.sendValues({
        aVal: 31,
        bVal: false,
        timeEpoch: 5,
        simMs: 150,
        aSampleSeq: 12,
        aConnId: 3,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(31);

      // Early new-generation sample (conn=5, val=88) arriving BEFORE roster (inc='a2', conn=5):
      // stays null against old roster, then immediately displays 88 when roster arrives.
      await h.sendValues({
        aVal: 88,
        bVal: false,
        timeEpoch: 5,
        simMs: 155,
        aSampleSeq: 1,
        aConnId: 5,
        bConnId: 2,
      });
      expect(va.get().current_value).toBeNull();
      expect(vb.get().current_value).toBe(false);
      await h.sendVars(
        h.mkCatalog({ aConn: 5, aInc: 'a2', aConnected: true, bConn: 2, bInc: 'b' }),
      );
      expect(va.get().current_value).toBe(88);
      expect(vb.get().current_value).toBe(false);

      // Normal same-name replacement (inc a2 -> a3) clears A while leaving B untouched.
      await h.sendVars(
        h.mkCatalog({ aConn: 6, aInc: 'a3', aConnected: true, bConn: 2, bInc: 'b' }),
      );
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBeNull();
      expect(va.get().condition.kind).toBe('waiting');
      expect(vb.get().current_value).toBe(false);
    } finally {
      offA();
      offB();
      h.front.close();
    }
  });

  it('clears current_value across WS resync/reconnect and restores after post-resync refresh (including identical value)', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    let notif = 0;
    const off = va.subscribe(() => {
      notif += 1;
    });
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 5, ms: 160 }),
        catalog: h.mkCatalog({ aConn: 4, aInc: 'a2', bConn: 2, bInc: 'b' }),
      });
      await h.sendValues({
        aVal: 42,
        bVal: true,
        timeEpoch: 5,
        simMs: 160,
        aSampleSeq: 12,
        aConnId: 4,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(42);

      // Same-socket resync requires fresh values frame before restoring current_value.
      await h.send('resync', {});
      await h.send(
        'hello',
        h.helloPayload({
          launcherState: h.mkState({ paused: false, epoch: 5, ms: 160 }),
          catalog: h.mkCatalog({ aConn: 4, aInc: 'a2', bConn: 2, bInc: 'b' }),
        }),
      );
      await h.send('synced', { last_seq: null });
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(42);

      // Identical value/time/seq after resync clears awaitingRefresh and notifies.
      const beforeSame = notif;
      await h.sendValues({
        aVal: 42,
        bVal: true,
        timeEpoch: 5,
        simMs: 160,
        aSampleSeq: 12,
        aConnId: 4,
        bConnId: 2,
      });
      expect(notif).toBeGreaterThan(beforeSame);
      expect(va.get().current_value).toBe(42);

      // Full socket drop + reconnect to different server instance/run clears old value immediately.
      const oldSock = h.getSocket()!;
      oldSock.close(1006, 'drop');
      await h.flushTick();
      expect(h.front.status.get().link).toBe('offline');
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBe(42);

      for (let i = 0; i < 60 && h.getSocket() === oldSock; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await h.openAndHello({
        instance: 'srv-2',
        runId: '99',
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
        catalog: h.mkCatalog({ aConn: 1, aInc: 'a-new', bConn: 2, bInc: 'b-new' }),
      });
      expect(va.get().current_value).toBeNull();
      expect(va.get().value).toBeNull();
    } finally {
      off();
      h.front.close();
    }
  });

  it('stays consistent across variable, variables group, run.variable (including replaced), editor, panel, peek, and cleanup', async () => {
    let resolveWrite: (() => void) | undefined;
    const h = makeHarness({
      httpHandler: (_req, done) => {
        resolveWrite = () =>
          done({ ok: true, body: { run_id: '1', operation: 77, all_queued: true } });
      },
    });
    const va = h.front.variable('A.mode');
    const group = h.front.variables({ mode: 'A.mode', b: 'B.z' });
    const editor = createVariableEditor(h.front, 'A.mode', { visible: true });
    const panelHandle = createPanelVariableHandle(h.front, 'A.mode');

    let varCalls = 0;
    let groupCalls = 0;
    let editorCalls = 0;
    const offVar = va.subscribe(() => {
      varCalls += 1;
    });
    const offGroup = group.subscribe(() => {
      groupCalls += 1;
    });
    const offEditor = editor.state.subscribe(() => {
      editorCalls += 1;
    });
    const offPanel = panelHandle.subscribe(() => undefined);

    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 50 }),
        catalog: h.mkCatalog({ aConn: 1, aInc: 'a', bConn: 2, bInc: 'b' }),
      });
      const run1 = h.front.run.current()!;
      const rv = run1.variable('A.mode');
      const offRv = rv.subscribe(() => undefined);

      await h.sendValues({
        aMode: 0,
        bVal: false,
        simMs: 50,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });

      // While sending enum write 'ON': display_value becomes 1, measured current_value stays 0 everywhere.
      va.writeLatest('ON');
      await h.flushTick();
      expect(va.get().display_value).toBe(1);
      expect(va.get().value).toBe(0);
      expect(va.get().current_value).toBe(0);
      expect(group.get().views.mode.current_value).toBe(0);
      expect(rv.get().current_value).toBe(0);
      expect(editor.state.get().view.current_value).toBe(0);
      expect(panelHandle.get().view.current_value).toBe(0);

      resolveWrite?.();
      await h.flushTick();

      // Editor notifies and clears current_value on direct connection_id change (1 -> 2) with connected=true.
      const beforeEdConn = editorCalls;
      await h.sendVars(h.mkCatalog({ aConn: 2, aInc: 'a', aConnected: true, bConn: 2, bInc: 'b' }));
      expect(editorCalls).toBeGreaterThan(beforeEdConn);
      expect(editor.state.get().view.current_value).toBeNull();
      expect(group.get().views.mode.current_value).toBeNull();

      // Unsubscribed peek() returns current_value === null and is reference-stable.
      const unwatched = h.front.variable('A.x');
      const p1 = unwatched.get();
      const p2 = unwatched.get();
      expect(p1.current_value).toBeNull();
      expect(Object.is(p1, p2)).toBe(true);

      // Run replacement freezes run1.variable() with current_value === null.
      h.setRunId('2');
      await h.send(
        'session',
        {
          session: h.mkSession({
            id: '2',
            state: 'running',
            phase: 'running',
            launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
            variables: h.mkCatalog({ aConn: 10, aInc: 'a-r2', bConn: 11, bInc: 'b-r2' }),
          }),
        },
        '2',
      );
      expect(rv.get().current_value).toBeNull();
      expect(rv.get().condition.kind).toBe('unavailable');
      offRv();

      // Unsubscribe / close stops all further notifications.
      offVar();
      offGroup();
      offEditor();
      offPanel();
      editor.close();
      const vAfter = varCalls;
      const gAfter = groupCalls;
      const eAfter = editorCalls;
      await h.sendValues({
        aMode: 1,
        bVal: true,
        simMs: 70,
        aSampleSeq: 2,
        aConnId: 10,
        bConnId: 11,
        runId: '2',
      });
      expect(varCalls).toBe(vAfter);
      expect(groupCalls).toBe(gAfter);
      expect(editorCalls).toBe(eAfter);
    } finally {
      offVar();
      offGroup();
      offEditor();
      offPanel();
      editor.close();
      h.front.close();
    }
  });
});

describe('Server/SDK compatibility matrix for sample provenance', () => {
  it('New SDK + Old Server (WS hello advertising features without sample-provenance-v1): enters link=incompatible immediately, stops reconnecting, never falls back', async () => {
    const h = makeHarness({ features: [] });
    const va = h.front.variable('A.x');
    const off = va.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
        overrideFeatures: [],
      });

      const status = h.front.status.get();
      expect(status.link).toBe('incompatible');
      expect(status.problem?.code).toBe('incompatible');
      expect(status.problem?.message).toContain(SAMPLE_PROVENANCE_FEATURE);
      expect(h.low.session.incompatible.get()).toContain(SAMPLE_PROVENANCE_FEATURE);
      expect(va.get().current_value).toBeNull();
      expect(h.getSocketCounts().closed).toBe(1);
    } finally {
      off();
      h.front.close();
    }
  });

  it('New SDK + Old Server (legacy WS hello omitting features + values omitting sample_connection_id): enters link=incompatible, stops reconnecting, never falls back', async () => {
    const h = makeHarness({ features: null, wireConnId: false });
    const va = h.front.variable('A.x');
    const off = va.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
        overrideFeatures: null,
      });
      await h.sendValues({
        aVal: 42,
        bVal: true,
        simMs: 10,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });

      const status = h.front.status.get();
      expect(status.link).toBe('incompatible');
      expect(status.problem?.code).toBe('incompatible');
      expect(status.problem?.message).toContain(SAMPLE_PROVENANCE_FEATURE);
      expect(h.low.session.incompatible.get()).toContain(SAMPLE_PROVENANCE_FEATURE);
      expect(va.get().current_value).toBeNull();
      expect(h.getSocketCounts().closed).toBe(1);
    } finally {
      off();
      h.front.close();
    }
  });

  it('New SDK + Old Server (createFrontWithTransport autoConnect HTTP /api/app lacking sample-provenance-v1): enters link=incompatible and closes WS', async () => {
    const oldApp = { ...APP_ANSWER_DEFAULT };
    delete (oldApp as Record<string, unknown>)['features'];
    let closedSockets = 0;

    const front = createFrontWithTransport({
      baseUrl: 'http://example.invalid/',
      token: 'fixture',
      autoConnect: true,
      batchMs: 0,
      socket: (_url, handlers) => {
        queueMicrotask(() => handlers.open());
        return {
          close() {
            closedSockets += 1;
          },
          send() {
            return undefined;
          },
        };
      },
      http: (_req, done) => {
        queueMicrotask(() => done({ ok: true, body: oldApp }));
      },
    });
    const va = front.variable('A.x');
    const off = va.subscribe(() => undefined);
    try {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));

      const status = front.status.get();
      expect(status.link).toBe('incompatible');
      expect(status.problem?.code).toBe('incompatible');
      expect(status.problem?.message).toContain(SAMPLE_PROVENANCE_FEATURE);
      expect(va.get().current_value).toBeNull();
      expect(closedSockets).toBeGreaterThanOrEqual(1);
    } finally {
      off();
      front.close();
    }
  });

  it('New SDK + Old Server (connect() HTTP /api/app lacking sample-provenance-v1): rejects with ActionError(incompatible) even with waitForSync: false', async () => {
    const oldApp = { ...APP_ANSWER_DEFAULT };
    delete (oldApp as Record<string, unknown>)['features'];

    for (const waitForSync of [false, true]) {
      const err = await connectWithTransport({
        baseUrl: 'http://example.invalid/',
        token: 'fixture',
        waitForSync,
        socket: () => ({
          close() {
            return undefined;
          },
          send() {
            return undefined;
          },
        }),
        http: (_req, done) => {
          queueMicrotask(() => done({ ok: true, body: oldApp }));
        },
      }).then(
        (front) => {
          front.close();
          return null;
        },
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ActionError);
      expect((err as ActionError).code).toBe('incompatible');
      expect((err as ActionError).outcome).toBe('refused');
      expect((err as ActionError).message).toContain(SAMPLE_PROVENANCE_FEATURE);
    }
  });

  it('New SDK + New Server (same version): connect() succeeds and exposes provenance-verified current_value', async () => {
    let socket: SocketHandlers | null = null;
    let watchId = 0;
    const ok = { ok: true, reason: null, message: null, caution: null };
    const newApp = { ...APP_ANSWER_DEFAULT, features: [SAMPLE_PROVENANCE_FEATURE] };

    const frontPromise = connectWithTransport({
      baseUrl: 'http://example.invalid/',
      token: 'fixture',
      waitForSync: true,
      batchMs: 0,
      socket: (_url, h) => {
        socket = h;
        queueMicrotask(() => {
          h.open();
          h.message(
            JSON.stringify({
              type: 'hello',
              vehicle_sil_gui: PROTOCOL_VERSION,
              version: '0.15.0',
              instance: 'srv-new',
              stream_seq: 1,
              features: [SAMPLE_PROVENANCE_FEATURE],
              allowed: { start: ok, stop: ok, force: ok, save: ok },
              runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
              replay: null,
              session: {
                id: '1',
                state: 'running',
                phase: 'running',
                file: 'sim.yaml',
                stop: 'none',
                launcher: {
                  mode: 'cold',
                  pid: 1,
                  running: true,
                  process_alive: true,
                  exit_code: null,
                  signal: null,
                  silent_s: null,
                },
                allowed: { start: ok, stop: ok, force: ok, save: ok },
                timeline_url: null,
                intent: {},
                launcher_state: {
                  event: 'state',
                  rev: 1,
                  seq: 1,
                  t_ms: 1,
                  phase: 'running',
                  paused: false,
                  paused_at_ms: null,
                  paused_at_ns: null,
                  time_epoch: 1,
                  holding: false,
                  speed: 1,
                  pacing: 'on-time',
                  stop: { requests: 0, by: null },
                  scenario: false,
                  outside: [],
                  allowed: {
                    pause: ok,
                    resume: ok,
                    step: { ...ok, min_ms: 10, max_ms: 5000 },
                    write: ok,
                    stop: ok,
                    run_until: ok,
                    speed: { ...ok, min: 0.5, max: 100 },
                  },
                },
                variables: {
                  state: 'ready',
                  reason: null,
                  initial: { state: 'ready' },
                  peers_omitted: 0,
                  variables_omitted: 0,
                  operations: [],
                  operations_from_seq: 0,
                  operations_open_omitted: 0,
                  peers: [
                    {
                      name: 'A',
                      incarnation: 'a',
                      connection_id: 7,
                      connected: true,
                      step0_eligible: true,
                      variables: [
                        {
                          name: 'x',
                          type: 'real',
                          role: 'output',
                          writable: false,
                          builtin: false,
                          availability: 'active',
                          unit: '',
                          min: null,
                          max: null,
                          step: null,
                          description: '',
                          enum: null,
                        },
                      ],
                    },
                  ],
                },
              },
            }),
          );
          h.message(JSON.stringify({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: null }));
        });
        return {
          close() {
            return undefined;
          },
          send(text) {
            const m = JSON.parse(text) as { type?: string; id?: number };
            if (m.type === 'watch' && typeof m.id === 'number') watchId = m.id;
          },
        };
      },
      http: (_req, done) => {
        queueMicrotask(() => done({ ok: true, body: newApp }));
      },
    });

    const front = await frontPromise;
    const meters = front.variables({ rpm: 'A.x' });
    const off = watch(meters, () => undefined);
    try {
      await new Promise((r) => setTimeout(r, 0));
      expect(front.status.get().link).toBe('online');
      expect(getLowClient(front).app.get()?.features).toContain(SAMPLE_PROVENANCE_FEATURE);
      socket!.message(
        JSON.stringify({
          type: 'values',
          watch_id: watchId,
          run_id: '1',
          paused: false,
          time_epoch: 1,
          holding: false,
          sim_ms: 25,
          sim_ns: 25_000_000,
          peers: {
            A: {
              sample_ms: 25,
              sample_ns: 25_000_000,
              sample_seq: 1,
              sample_connection_id: 7,
              values: { x: 1200 },
            },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(meters.get().views.rpm.current_value).toBe(1200);
    } finally {
      off();
      front.close();
    }
  });

  it('additive v7 wire contract (Old SDK + New Server compatibility) and defense-in-depth when sample_connection_id is missing', async () => {
    // Wire readers preserve protocol version 7 while parsing additive features & sample_connection_id.
    const app = readAppInfo({ ...APP_ANSWER_DEFAULT, features: [SAMPLE_PROVENANCE_FEATURE] });
    expect(app.features).toEqual([SAMPLE_PROVENANCE_FEATURE]);
    const oldApp = { ...APP_ANSWER_DEFAULT };
    delete oldApp['features'];
    const oldAppParsed = readAppInfo(oldApp);
    expect(oldAppParsed.features).toEqual([]);

    const valMsg = readServerMessage({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 10,
      sim_ns: 10_000_000,
      time_epoch: 1,
      paused: false,
      peers: {
        A: {
          sample_ms: 10,
          sample_ns: 10_000_000,
          sample_seq: 1,
          sample_connection_id: 3,
          values: { x: 42 },
        },
      },
    });
    expect(valMsg?.type === 'values' ? valMsg.peers['A']?.sample_connection_id : null).toBe(3);

    // Defense-in-depth: even if hello advertises the feature, omitting sample_connection_id never falls back to value.
    const h = makeHarness({ wireConnId: false });
    const va = h.front.variable('A.x');
    const off = va.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 10 }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
      });
      await h.sendValues({
        aVal: 99,
        bVal: true,
        simMs: 10,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().value).toBe(99);
      expect(va.get().current_value).toBeNull();
    } finally {
      off();
      h.front.close();
    }
  });
});

describe('same-batch and stop notification consistency for current_value', () => {
  it('prevents stale current_value exposure on same-batch Resume + [incarnation change | inactive] across watch(meters), watch([status, meters]), watch([meters, status]), single variable, and editor', async () => {
    type BatchKind = 'incarnation' | 'inactive';
    type WatchKind =
      'meters-only' | 'status-then-meters' | 'meters-then-status' | 'single' | 'editor';

    const runCase = async (batchKind: BatchKind, watchKind: WatchKind) => {
      const h = makeHarness();
      const va = h.front.variable('A.x');
      const meters = h.front.variables({ rpm: 'A.x' });
      const editor =
        watchKind === 'editor' ? createVariableEditor(h.front, 'A.x', { visible: true }) : null;
      const log: { cur: number | boolean | null; run: string; avail: string }[] = [];
      let off: () => void;
      try {
        h.low.connect();
        await h.openAndHello({
          launcherState: h.mkState({ paused: true, epoch: 2, ms: 100 }),
          catalog: h.mkCatalog({ aConn: 1, aInc: 'a', bConn: 2, bInc: 'b' }),
        });
        // Subscribe once online so the watch is open and receive pre-pause running sample (90 ms, epoch 1, seq 9, val 21).
        const preOff = meters.subscribe(() => undefined);
        await h.flushTick();
        await h.sendValues({
          aVal: 21,
          bVal: true,
          paused: false,
          timeEpoch: 1,
          simMs: 90,
          aSampleMs: 90,
          aSampleSeq: 9,
          aConnId: 1,
          bConnId: 2,
        });
        expect(meters.get().views.rpm.current_value).toBeNull();

        if (watchKind === 'meters-only') {
          off = watch(meters, (g) => {
            log.push({
              cur: g.views.rpm.current_value,
              run: g.run,
              avail: g.views.rpm.availability,
            });
          });
        } else if (watchKind === 'status-then-meters') {
          off = watch([h.front.status, meters], (s, g) => {
            log.push({
              cur: g.views.rpm.current_value,
              run: s.run,
              avail: g.views.rpm.availability,
            });
          });
        } else if (watchKind === 'meters-then-status') {
          off = watch([meters, h.front.status], (g, s) => {
            log.push({
              cur: g.views.rpm.current_value,
              run: s.run,
              avail: g.views.rpm.availability,
            });
          });
        } else if (watchKind === 'single') {
          off = va.subscribe((v) => {
            log.push({
              cur: v.current_value,
              run: h.front.status.get().run,
              avail: v.availability,
            });
          });
        } else {
          off = editor!.state.subscribe((st) => {
            log.push({
              cur: st.view.current_value,
              run: h.front.status.get().run,
              avail: st.view.availability,
            });
          });
        }
        preOff();
        log.length = 0;

        const eventSeq = h.nextStreamSeq();
        const secondSeq = h.nextStreamSeq();
        const secondMsg =
          batchKind === 'incarnation'
            ? {
                type: 'variables',
                stream_seq: secondSeq,
                run_id: '1',
                variables: h.mkCatalog({ aConn: 3, aInc: 'a2', bConn: 2, bInc: 'b' }),
              }
            : {
                type: 'availability',
                stream_seq: secondSeq,
                run_id: '1',
                peers: { A: { x: 'inactive', mode: 'active' } },
              };

        await h.sendBatchRaw([
          {
            type: 'event',
            stream_seq: eventSeq,
            run_id: '1',
            event: h.mkState({ paused: false, epoch: 3, ms: 100 }),
          },
          secondMsg,
        ]);
        const batchLog = [...log];

        // Positive control: a valid new sample with the exact same value 21 restores current_value.
        if (batchKind === 'incarnation') {
          await h.sendValues({
            aVal: 21,
            bVal: true,
            paused: false,
            timeEpoch: 3,
            simMs: 110,
            aSampleSeq: 1,
            aConnId: 3,
            bConnId: 2,
          });
        } else {
          await h.sendAvail({ A: { x: 'active', mode: 'active' } });
          await h.sendValues({
            aVal: 21,
            bVal: true,
            paused: false,
            timeEpoch: 3,
            simMs: 110,
            aSampleSeq: 10,
            aConnId: 1,
            bConnId: 2,
          });
        }
        const restored =
          watchKind === 'single'
            ? va.get().current_value
            : watchKind === 'editor'
              ? editor!.state.get().view.current_value
              : meters.get().views.rpm.current_value;
        off();
        return { batchLog, restored };
      } finally {
        editor?.close();
        h.front.close();
      }
    };

    for (const kind of ['incarnation', 'inactive'] as const) {
      for (const shape of [
        'meters-only',
        'status-then-meters',
        'meters-then-status',
        'single',
        'editor',
      ] as const) {
        const res = await runCase(kind, shape);
        expect(res.batchLog.every((e) => e.cur === null)).toBe(true);
        expect(res.batchLog.some((e) => e.cur === 21)).toBe(false);
        if (
          shape === 'meters-only' ||
          shape === 'status-then-meters' ||
          shape === 'meters-then-status'
        ) {
          expect(res.batchLog.map((e) => e.cur)).toEqual([null]);
        }
        expect(res.restored).toBe(21);
      }
    }
  });

  it('notifies single variable, group, editor, status, and compound watch coherently in order on stopConfirmed HTTP ack during scenario-running', async () => {
    const h = makeHarness({
      httpHandler: (_req, done) => {
        queueMicrotask(() =>
          done({
            ok: true,
            body: { instance: 'srv-1', run_id: '1', stopping: true, stop_requests: 1 },
          }),
        );
      },
    });
    const va = h.front.variable('A.x');
    const group = h.front.variables({ rpm: 'A.x' });
    const editor = createVariableEditor(h.front, 'A.x', { visible: true });
    const order: string[] = [];
    const seen: { src: string; cur: number | boolean | null; run: string }[] = [];
    let compoundCount = 0;

    const offSingle = va.subscribe((v) => {
      order.push('single');
      seen.push({ src: 'single', cur: v.current_value, run: h.front.status.get().run });
    });
    const offGroup = group.subscribe((g) => {
      order.push('meters');
      seen.push({ src: 'meters', cur: g.views.rpm.current_value, run: g.run });
    });
    const offEditor = editor.state.subscribe((st) => {
      seen.push({ src: 'editor', cur: st.view.current_value, run: h.front.status.get().run });
    });
    const offStatus = h.front.status.subscribe((s) => {
      order.push('status');
      seen.push({ src: 'status', cur: va.get().current_value, run: s.run });
    });
    const offCompound = watch([h.front.status, group], (s, g) => {
      compoundCount += 1;
      order.push('compound');
      seen.push({ src: 'compound', cur: g.views.rpm.current_value, run: s.run });
    });
    try {
      h.low.connect();
      const scenDenied = {
        ok: false,
        reason: 'scenario-running',
        message: 'scenario',
        caution: null,
      };
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 50, writeAllowed: scenDenied }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
      });
      await h.sendValues({
        aVal: 21,
        bVal: true,
        simMs: 50,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });
      expect(va.get().current_value).toBe(21);
      expect(group.get().views.rpm.current_value).toBe(21);
      expect(editor.state.get().view.current_value).toBe(21);

      order.length = 0;
      seen.length = 0;
      compoundCount = 0;
      await h.front.run.stop({ target: h.front.status.get().target! });
      await h.flushTick();

      expect(h.front.status.get().run).toBe('stopping');
      expect(va.get().current_value).toBeNull();
      expect(group.get().views.rpm.current_value).toBeNull();
      expect(editor.state.get().view.current_value).toBeNull();
      expect(order).toEqual(['single', 'meters', 'status', 'compound']);
      expect(compoundCount).toBe(1);
      expect(seen.every((entry) => entry.cur === null && entry.run === 'stopping')).toBe(true);
    } finally {
      offCompound();
      offStatus();
      offEditor();
      offGroup();
      offSingle();
      editor.close();
      h.front.close();
    }
  });

  it('clears separate variable listener before status listener fires on running -> paused', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    let sepRun = h.front.status.get().run;
    let sepCur = va.get().current_value;
    const snapshots: { src: string; run: string; cur: number | boolean | null }[] = [];

    const offS = h.front.status.subscribe((s) => {
      sepRun = s.run;
      snapshots.push({ src: 'status', run: sepRun, cur: sepCur });
    });
    const offV = va.subscribe((v) => {
      sepCur = v.current_value;
      snapshots.push({ src: 'var', run: sepRun, cur: sepCur });
    });

    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 50 }),
        catalog: h.mkCatalog({ aConn: 1, bConn: 2 }),
      });
      await h.sendValues({
        aVal: 55,
        bVal: true,
        simMs: 50,
        aSampleSeq: 1,
        aConnId: 1,
        bConnId: 2,
      });
      snapshots.length = 0;

      await h.sendEvent(h.mkState({ paused: true, epoch: 2, ms: 60 }));
      // Variable listener runs in Phase 1 (clearing sepCur to null) before status listener runs in Phase 3.
      expect(snapshots).toEqual([
        { src: 'var', run: 'running', cur: null },
        { src: 'status', run: 'paused', cur: null },
      ]);
      expect(snapshots.some((s) => s.cur === 55)).toBe(false);
    } finally {
      offS();
      offV();
      h.front.close();
    }
  });
});
