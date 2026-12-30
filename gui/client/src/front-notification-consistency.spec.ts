import { createFrontWithTransport, getLowClient, watch } from './front';
import { createVariableEditor } from './variable-editor';
import { until } from './front-wait';
import type { HttpRequest, HttpTransport } from './http';
import type { SocketHandlers } from './connection';

type HttpDone = Parameters<HttpTransport>[1];

function makeHarness(
  options: {
    readonly httpHandler?: (req: HttpRequest, done: HttpDone) => void;
    readonly onError?: (err: unknown) => void;
  } = {},
) {
  let socket: SocketHandlers | null = null;
  let watchId = 0;
  const allWatchIds = new Set<number>();
  let seq = 0;
  let rev = 0;
  let currentRunId = '1';

  const front = createFrontWithTransport({
    baseUrl: 'http://example.invalid/',
    token: 'fixture',
    autoConnect: false,
    batchMs: 0,
    ...(options.onError ? { onError: options.onError } : {}),
    socket: (_url, h) => {
      socket = h;
      return {
        close() {
          return undefined;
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
          body: { instance: 'srv-1', run_id: currentRunId, stopping: true, stop_requests: 1 },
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
      pause: paused ? { ok: false, reason: 'paused', message: 'paused', caution: null } : ok,
      resume: paused ? ok : { ok: false, reason: 'not-paused', message: 'running', caution: null },
      step: { ...ok, min_ms: 10, max_ms: 5000 },
      write: writeAllowed,
      stop: ok,
      run_until: ok,
      speed: { ...ok, min: 0.5, max: 100 },
    },
  });

  const mkVar = (name: string, type = 'real', availability = 'active') => ({
    name,
    type,
    role: 'input',
    writable: true,
    builtin: false,
    availability,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
  });

  const mkCatalog = ({
    state = 'ready',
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
    reason: null,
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
        variables: [mkVar('x', 'real', aAvail)],
      },
      {
        name: 'B',
        incarnation: bInc,
        connection_id: bConn,
        connected: bConnected,
        step0_eligible: true,
        variables: [mkVar('z', 'bool', bAvail)],
      },
    ],
  });

  const mkSession = ({
    id = '1',
    state = 'running',
    phase = 'running',
    launcherState,
    variables,
  }: {
    id?: string;
    state?: string;
    phase?: string;
    launcherState: Record<string, unknown>;
    variables: Record<string, unknown>;
  }) => ({
    id,
    state,
    phase,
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
    launcher_state: launcherState,
    variables,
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

  const send = async (type: string, data: Record<string, unknown>, runId = currentRunId) => {
    await sendRaw({
      type,
      ...(type === 'values' ? {} : { stream_seq: ++seq }),
      ...(type === 'hello' || type === 'resync' ? {} : { run_id: runId }),
      ...data,
    });
  };

  const openAndHello = async ({
    instance = 'srv-1',
    runId = '1',
    launcherState,
    catalog,
  }: {
    instance?: string;
    runId?: string;
    launcherState: Record<string, unknown>;
    catalog: Record<string, unknown>;
  }) => {
    currentRunId = runId;
    socket!.open();
    await send('hello', {
      vehicle_sil_gui: 7,
      features: ['sample-provenance-v1'],
      version: '0.15.0',
      instance,
      allowed: { start: ok, stop: ok, force: ok, save: ok },
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: mkSession({ id: runId, launcherState, variables: catalog }),
      replay: null,
    });
    await send('synced', { last_seq: null }, runId);
  };

  const sendValues = async ({
    aVal = 21 as number | null,
    bVal = true as boolean | null,
    paused = false,
    timeEpoch = 1,
    simMs = 100,
    aSampleSeq = 1,
    bSampleSeq = 1,
  } = {}) => {
    const ids = [...allWatchIds];
    if (ids.length === 0) ids.push(watchId);
    for (const wid of ids) {
      socket!.message(
        JSON.stringify({
          type: 'values',
          watch_id: wid,
          run_id: currentRunId,
          paused,
          time_epoch: timeEpoch,
          holding: false,
          sim_ms: simMs,
          sim_ns: simMs * 1e6,
          peers: {
            A: {
              sample_ms: simMs,
              sample_ns: simMs * 1e6,
              sample_seq: aSampleSeq,
              values: { x: aVal },
            },
            B: {
              sample_ms: simMs,
              sample_ns: simMs * 1e6,
              sample_seq: bSampleSeq,
              values: { z: bVal },
            },
          },
        }),
      );
    }
    await flushTick();
  };

  return {
    front,
    low,
    ok,
    mkState,
    mkCatalog,
    mkSession,
    openAndHello,
    send,
    sendBatchRaw,
    sendValues,
    flushTick,
    nextStreamSeq: () => ++seq,
  };
}

describe('Front notification consistency across batches and re-entrancy', () => {
  it('drains synchronous re-entrant stop confirmation inside status, single variable, and group callbacks without drops or status drift', async () => {
    for (const triggerIn of ['status', 'single', 'group'] as const) {
      let fireStopOnNext = false;
      const h = makeHarness({
        httpHandler: (_req, done) => {
          // Synchronous HTTP completion during subscriber execution!
          done({
            ok: true,
            body: { instance: 'srv-1', run_id: '1', stopping: true, stop_requests: 1 },
          });
        },
      });
      const va = h.front.variable('A.x');
      const meters = h.front.variables({ rpm: 'A.x', flag: 'B.z' });
      const statusRuns: string[] = [];
      const singleRuns: string[] = [];
      const groupRuns: string[] = [];
      const compoundRuns: string[] = [];

      const triggerStop = () => {
        if (!fireStopOnNext) return;
        fireStopOnNext = false;
        void h.front.run.stop({ target: h.front.status.get().target! });
      };

      const offS = h.front.status.subscribe((s) => {
        statusRuns.push(s.run);
        if (triggerIn === 'status') triggerStop();
      });
      const offV = va.subscribe(() => {
        singleRuns.push(h.front.status.get().run);
        if (triggerIn === 'single') triggerStop();
      });
      const offG = meters.subscribe((g) => {
        groupRuns.push(g.run);
        if (triggerIn === 'group') triggerStop();
      });
      const offW = watch([h.front.status, meters], (s, g) => {
        compoundRuns.push(`${s.run}:${g.run}`);
      });

      try {
        h.low.connect();
        await h.openAndHello({
          launcherState: h.mkState({ paused: true, epoch: 1, ms: 50 }),
          catalog: h.mkCatalog(),
        });
        await h.sendValues({
          aVal: 21,
          bVal: true,
          paused: true,
          timeEpoch: 1,
          simMs: 50,
          aSampleSeq: 1,
        });
        statusRuns.length = 0;
        singleRuns.length = 0;
        groupRuns.length = 0;
        compoundRuns.length = 0;

        fireStopOnNext = true;
        await h.send('event', { event: h.mkState({ paused: false, epoch: 2, ms: 50 }) });

        expect(h.front.status.get().run).toBe('stopping');
        expect(statusRuns.at(-1)).toBe('stopping');
        expect(groupRuns.at(-1)).toBe('stopping');
        expect(compoundRuns.at(-1)).toBe('stopping:stopping');
        expect(singleRuns.length).toBeGreaterThan(0);

        // Published immediate status matches status.get() with zero permanent drift.
        const imm: string[] = [];
        const offImm = h.front.status.subscribe((s) => imm.push(s.run), { immediate: true });
        offImm();
        expect(imm).toEqual(['stopping']);

        // Subsequent unrelated B.z sample must not trigger stale status/stopping replay.
        const statusCountBefore = statusRuns.length;
        await h.sendValues({
          aVal: 21,
          bVal: false,
          paused: false,
          timeEpoch: 2,
          simMs: 60,
          aSampleSeq: 1,
          bSampleSeq: 2,
        });
        expect(statusRuns.length).toBe(statusCountBefore);
      } finally {
        offW();
        offG();
        offV();
        offS();
        h.front.close();
      }
    }
  });

  it('calls newly constructed watch() synchronously during notification and cleans up on synchronous throw', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const meters = h.front.variables({ rpm: 'A.x' });
    let createdInside = false;
    let syncInitialCalled = false;
    let threwSync = false;
    let leakedCalls = 0;
    let normalWatchOff: (() => void) | undefined;

    const offV = va.subscribe(() => {
      if (createdInside) return;
      if (h.front.status.get().run !== 'running') return;
      createdInside = true;

      normalWatchOff = watch([h.front.status, meters], () => {
        syncInitialCalled = true;
      });

      try {
        watch([h.front.status, meters], () => {
          leakedCalls += 1;
          throw new Error('boom on initial watch');
        });
      } catch (err) {
        threwSync = err instanceof Error && err.message === 'boom on initial watch';
      }
    });
    const offG = meters.subscribe(() => undefined);

    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: true, epoch: 1, ms: 50 }),
        catalog: h.mkCatalog(),
      });
      await h.sendValues({ aVal: 10, paused: true, timeEpoch: 1, simMs: 50, aSampleSeq: 1 });

      await h.send('event', { event: h.mkState({ paused: false, epoch: 2, ms: 50 }) });
      expect(createdInside).toBe(true);
      expect(syncInitialCalled).toBe(true);
      expect(threwSync).toBe(true);
      expect(leakedCalls).toBe(1);

      // Next batch must NOT invoke the failed watch callback (zero leaked subscriptions).
      await h.sendValues({ aVal: 30, paused: false, timeEpoch: 2, simMs: 60, aSampleSeq: 2 });
      expect(leakedCalls).toBe(1);
    } finally {
      normalWatchOff?.();
      offG();
      offV();
      h.front.close();
    }
  });

  it('delivers latest status once on front.status.subscribe({ immediate: true }) inside variable callback and cleans up on front.close()', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const seenImmediate: string[] = [];
    let statusGetInside = '';
    let offInner: (() => void) | undefined;

    const offV = va.subscribe(() => {
      if (offInner || h.front.status.get().run !== 'running') return;
      statusGetInside = h.front.status.get().run;
      offInner = h.front.status.subscribe((s) => seenImmediate.push(s.run), { immediate: true });
    });

    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: true, epoch: 1, ms: 50 }),
        catalog: h.mkCatalog(),
      });
      await h.sendValues({ aVal: 12, paused: true, timeEpoch: 1, simMs: 50, aSampleSeq: 1 });

      await h.send('event', { event: h.mkState({ paused: false, epoch: 2, ms: 50 }) });
      expect(statusGetInside).toBe('running');
      // Receives latest 'running' immediately (never stale 'paused') and is not duplicated in Phase 3.
      expect(seenImmediate).toEqual(['running']);

      // Closing front stops all subsequent status emissions cleanly.
      h.front.close();
      const countAtClose = seenImmediate.length;
      const offLate = h.front.status.subscribe((s) => seenImmediate.push(s.run), {
        immediate: true,
      });
      offLate();
      expect(seenImmediate.length).toBe(countAtClose);
    } finally {
      offInner?.();
      offV();
      h.front.close();
    }
  });

  it('coalesces compound watch across status+controls/clock/peers, run.variable, editor, clock+var, and multiple Fronts', async () => {
    const h = makeHarness();
    const h2 = makeHarness();
    const va = h.front.variable('A.x');
    const meters = h.front.variables({ rpm: 'A.x' });
    const editor = createVariableEditor(h.front, 'A.x', { visible: true });

    const controlsLog: string[] = [];
    const clockLog: string[] = [];
    const peersLog: string[] = [];
    const runVarLog: string[] = [];
    const editorSingleLog: (number | boolean | null)[] = [];
    const editorCompoundLog: string[] = [];
    const varClockLog: string[] = [];
    const multiFrontLog: string[] = [];

    const offControls = watch([h.front.status, h.front.controls], (s, c) =>
      controlsLog.push(`${s.run}:${c.pause.ok}`),
    );
    const offClock = watch([h.front.status, h.front.clock], (s, cl) =>
      clockLog.push(`${s.run}:${cl.sim_ms}`),
    );
    const offPeers = watch([h.front.status, h.front.peers], (s, p) =>
      peersLog.push(`${s.run}:${p.find((x) => x.name === 'A')?.incarnation ?? ''}`),
    );
    const offEdSingle = editor.state.subscribe((st) => editorSingleLog.push(st.view.value));
    const offEdCompound = watch([h.front.status, editor.state], (s, st) =>
      editorCompoundLog.push(`${s.run}:${st.view.value}`),
    );
    const offVarClock = watch([va, h.front.clock], (v, cl) =>
      varClockLog.push(`${cl.sim_ms}:${v.value}`),
    );
    const offMulti = watch([h2.front.variable('A.x'), h.front.status, meters], (_v2, s, g) =>
      multiFrontLog.push(`${s.run}:${g.views.rpm.value}`),
    );

    let offRunVar: (() => void) | undefined;
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: true, epoch: 2, ms: 100 }),
        catalog: h.mkCatalog({ aConn: 1, aInc: 'a', bConn: 2, bInc: 'b' }),
      });
      const run1 = h.front.run.current()!;
      const rv = run1.variable('A.x');
      offRunVar = watch([h.front.status, rv], (s, v) =>
        runVarLog.push(`${s.run}:${v.availability}:${v.value}`),
      );
      await h.sendValues({ aVal: 21, paused: false, timeEpoch: 1, simMs: 90, aSampleSeq: 9 });

      controlsLog.length = 0;
      clockLog.length = 0;
      peersLog.length = 0;
      runVarLog.length = 0;
      editorSingleLog.length = 0;
      editorCompoundLog.length = 0;
      varClockLog.length = 0;
      multiFrontLog.length = 0;

      // Same WS batch: Resume + incarnation replacement a -> a2 (clears A.x reading).
      const seq1 = h.nextStreamSeq();
      const seq2 = h.nextStreamSeq();
      await h.sendBatchRaw([
        {
          type: 'event',
          stream_seq: seq1,
          run_id: '1',
          event: h.mkState({ paused: false, epoch: 3, ms: 100 }),
        },
        {
          type: 'variables',
          stream_seq: seq2,
          run_id: '1',
          variables: h.mkCatalog({ aConn: 3, aInc: 'a2' }),
        },
      ]);

      expect(controlsLog).toEqual(['running:true']);
      expect(clockLog).toEqual(['running:90']);
      expect(peersLog).toEqual(['running:a2']);
      expect(runVarLog).toEqual(['running:active:null']);
      expect(editorSingleLog).toEqual([null]);
      expect(editorCompoundLog).toEqual(['running:null']);
      expect(varClockLog).toEqual(['90:null']);
      expect(multiFrontLog).toEqual(['running:null']);
    } finally {
      offRunVar?.();
      offMulti();
      offVarClock();
      offEdCompound();
      offEdSingle();
      offPeers();
      offClock();
      offControls();
      editor.close();
      h.front.close();
      h2.front.close();
    }
  });

  it('fires notifications in single -> meters -> status -> compound order across WS batches and Stop HTTP ack, and isolates subscriber exceptions', async () => {
    const errors: unknown[] = [];
    const h = makeHarness({ onError: (e) => errors.push(e) });
    const va = h.front.variable('A.x');
    const meters = h.front.variables({ rpm: 'A.x' });
    const order: string[] = [];
    let throwOnNextSingle = false;

    // Register status BEFORE meters and single to verify phase order is independent of registration order.
    const offS = h.front.status.subscribe(() => {
      order.push('status');
    });
    const offThrow = va.subscribe(() => {
      if (throwOnNextSingle) {
        throwOnNextSingle = false;
        throw new Error('subscriber fault');
      }
    });
    const offV = va.subscribe(() => {
      order.push('single');
    });
    const offG = meters.subscribe(() => {
      order.push('meters');
    });
    const offW = watch([h.front.status, meters], () => {
      order.push('compound');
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
        launcherState: h.mkState({ paused: true, epoch: 1, ms: 50, writeAllowed: scenDenied }),
        catalog: h.mkCatalog(),
      });
      await h.sendValues({ aVal: 40, paused: true, timeEpoch: 1, simMs: 50, aSampleSeq: 1 });

      // 1. Same-batch Resume + inactive: verifies exact single -> meters -> status -> compound order + error isolation.
      order.length = 0;
      throwOnNextSingle = true;
      const s1 = h.nextStreamSeq();
      const s2 = h.nextStreamSeq();
      await h.sendBatchRaw([
        {
          type: 'event',
          stream_seq: s1,
          run_id: '1',
          event: h.mkState({ paused: false, epoch: 2, ms: 50, writeAllowed: scenDenied }),
        },
        {
          type: 'availability',
          stream_seq: s2,
          run_id: '1',
          peers: { A: { x: 'inactive' } },
        },
      ]);
      expect(order).toEqual(['single', 'meters', 'status', 'compound']);
      expect(errors).toHaveLength(1);

      // 2. Stop HTTP ack during scenario-running: meters fires strictly BEFORE status, compound fires once.
      order.length = 0;
      await h.front.run.stop({ target: h.front.status.get().target! });
      await h.flushTick();
      expect(order).toEqual(['meters', 'status', 'compound']);

      // Coordinator remains healthy after subscriber error: subsequent updates still deliver cleanly.
      await h.sendValues({ aVal: 45, paused: false, timeEpoch: 2, simMs: 60, aSampleSeq: 2 });
      expect(va.get().value).toBe(45);
    } finally {
      offW();
      offG();
      offV();
      offThrow();
      offS();
      h.front.close();
    }
  });

  it('preserves resync can_write=false safety transition and cleans up 250 single subscriptions with zero post-unsubscribe delivery', async () => {
    const h = makeHarness();
    const va = h.front.variable('A.x');
    const off = va.subscribe(() => undefined);
    try {
      h.low.connect();
      await h.openAndHello({
        launcherState: h.mkState({ paused: false, epoch: 1, ms: 10 }),
        catalog: h.mkCatalog(),
      });
      expect(va.get().can_write).toBe(true);

      // Resync + hello + synced in one batch still surfaces transient can_write=false to until().
      const waitBlocked = until(va, (v) => !v.can_write);
      const s1 = h.nextStreamSeq();
      const s2 = h.nextStreamSeq();
      const s3 = h.nextStreamSeq();
      await h.sendBatchRaw([
        { type: 'resync', message: 'slow' },
        {
          type: 'hello',
          stream_seq: s1,
          vehicle_sil_gui: 7,
          features: ['sample-provenance-v1'],
          version: '0.15.0',
          instance: 'srv-1',
          allowed: { start: h.ok, stop: h.ok, force: h.ok, save: h.ok },
          runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
          session: h.mkSession({
            id: '2',
            launcherState: h.mkState({ paused: false, epoch: 1, ms: 0 }),
            variables: h.mkCatalog(),
          }),
          replay: null,
        },
        { type: 'synced', stream_seq: s2, run_id: '2', last_seq: null },
        {
          type: 'event',
          stream_seq: s3,
          run_id: '2',
          event: h.mkState({ paused: false, epoch: 1, ms: 10 }),
        },
      ]);
      expect((await waitBlocked).can_write).toBe(false);
      expect(va.get().can_write).toBe(true);

      // 250 single-variable subscriptions: unsubscribe all and confirm 0 notifications afterwards.
      let calls = 0;
      const unsubs: (() => void)[] = [];
      for (let e = 0; e < 5; e++) {
        for (let i = 0; i < 50; i++) {
          unsubs.push(
            h.front.variable(`E${e}.v${i}`).subscribe(() => {
              calls += 1;
            }),
          );
        }
      }
      for (const u of unsubs) u();
      const callsAfterUnsub = calls;
      await h.sendValues({ aVal: 99, paused: false, timeEpoch: 1, simMs: 20, aSampleSeq: 2 });
      expect(calls).toBe(callsAfterUnsub);
    } finally {
      off();
      h.front.close();
    }
  });
});
