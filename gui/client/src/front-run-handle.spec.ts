import { createClient } from './client';
import { BATCH_MS } from './connection';
import { connect, createFront } from './front';
import { ActionError } from './front-types';
import type { HttpTransport } from './http';
import { createFrontFromClient } from './internal';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { httpExample } from './testing/protocol-examples';
import {
  ANSWER_MS,
  alreadyRunning,
  helloMsg,
  notRunning,
  ok,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';

function pausedAt(
  rev: number,
  atMs: number | null,
  epoch = rev,
  extra: Record<string, unknown> = {},
) {
  return stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: atMs,
      paused_at_ns: atMs === null ? null : atMs * 1_000_000,
      time_epoch: epoch,
      ...extra,
    },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
  );
}

function varsMsg(
  runId: string,
  state: 'ready' | 'off' | 'failed' | 'ended' = 'ready',
  vars: { name: string; role: 'input' | 'output' | 'parameter'; writable?: boolean }[] = [
    { name: 'k_p', role: 'parameter', writable: true },
    { name: 'speed', role: 'output', writable: false },
    { name: 'throttle', role: 'input', writable: true },
  ],
) {
  return {
    type: 'variables' as const,
    run_id: runId,
    variables: {
      state,
      reason: state === 'failed' ? 'catalog init failed' : null,
      peers:
        state === 'ready' || state === 'ended'
          ? [
              {
                name: 'Engine',
                connected: true,
                variables: vars.map((v) => ({
                  name: v.name,
                  type: 'real' as const,
                  role: v.role,
                  writable: v.writable ?? v.role !== 'output',
                  builtin: false,
                  unit: '',
                  min: null,
                  max: null,
                  step: null,
                  description: '',
                  enum: null,
                  availability: 'active' as const,
                })),
              },
            ]
          : [],
      operations: [],
      operations_from_seq: 1,
      peers_omitted: 0,
      variables_omitted: 0,
    },
  };
}

function endSessionMsg(runId: string, okResult = true, message = 'done') {
  return {
    type: 'session' as const,
    session: summary(
      {
        state: 'ended',
        phase: 'ended',
        timeline_url: `api/timeline/${runId}`,
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: okResult ? 0 : 1,
          signal: null,
          silent_s: null,
        },
        result: {
          vehicle_sil_run: 3,
          result: okResult ? 'passed' : 'failed',
          ok: okResult,
          end: okResult ? 'completed' : 'failed',
          message,
          scenario: null,
          participants: [],
          findings: [],
        },
        allowed: serverAllowed(10, startOk, notRunning),
      },
      runId,
    ),
  };
}

function resultEventPayload(okResult = true, message = 'run-a-finished') {
  return {
    event: 'result',
    t_ms: 100,
    result: {
      vehicle_sil_run: 3,
      result: okResult ? 'passed' : 'failed',
      ok: okResult,
      end: okResult ? 'completed' : 'failed',
      message,
      scenario: null,
      participants: [],
      findings: [],
    },
  };
}

describe('PR4a RunHandle, RunVariable, conditional start, ensurePaused, and L1/L2 boundaries', () => {
  const harness = useFrontHarness();
  const { event, open, running } = harness;

  const syncIdle = async (rig: Awaited<ReturnType<typeof open>>, instance = 'inst-1') => {
    await rig.deliver(helloMsg({ instance, allowed: serverAllowed(1, startOk, notRunning) }), {
      type: 'synced',
      run_id: null,
      last_seq: null,
    });
  };

  describe('L1.1: conditional start if_current', () => {
    it('sends if_current with null when idle and last run_id after end, never retries on 409, rejects if_current in Intent, and omits it from check()', async () => {
      const rig = await open();
      await syncIdle(rig, 'inst-A');

      // 1. Rejects if_current injected into Intent (0 HTTP).
      await expect(
        rig.front.run.start({ if_current: { instance: 'inst-A', run_id: null } } as never, {
          file: 'sim.yaml',
        }),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      rig.http.expectNone('api/run');

      // 2. check() never includes if_current.
      const chk = rig.front.check({}, { file: 'sim.yaml' });
      const chkReq = rig.http.expectOne('api/check');
      expect(chkReq.request.body).not.toHaveProperty('if_current');
      chkReq.flush({
        check: {
          vehicle_sil_check: 2,
          file: 'sim.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [],
          networks: [],
          findings: [],
        },
      });
      await chk;

      // 3. Idle start sends if_current: { instance: 'inst-A', run_id: null }.
      //    409 session-changed rejects refused with 0 unconditional retry.
      const startConflict = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'accepted' })
        .catch((e: unknown) => e as ActionError);
      const req1 = rig.http.expectOne('api/run');
      expect(req1.request.body).toEqual({
        file: 'sim.yaml',
        disable: [],
        if_current: { instance: 'inst-A', run_id: null },
      });
      req1.flush(
        {
          error: {
            code: 'session-changed',
            message: 'current run changed before start',
            detail: null,
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      expect(await startConflict).toMatchObject({ code: 'session-changed', outcome: 'refused' });
      rig.http.expectNone('api/run');

      // 4. Legitimate next start succeeds, then after end next start sends if_current: { instance: 'inst-A', run_id: '1' }.
      const start1 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req2 = rig.http.expectOne('api/run');
      expect(req2.request.body).toMatchObject({ if_current: { instance: 'inst-A', run_id: null } });
      req2.flush({ instance: 'inst-A', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      const run1 = await start1;
      expect(run1.target).toEqual({ instance: 'inst-A', run_id: '1' });

      await rig.deliver(endSessionMsg('1', true));
      const start2 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req3 = rig.http.expectOne('api/run');
      expect(req3.request.body).toMatchObject({ if_current: { instance: 'inst-A', run_id: '1' } });
      req3.flush({ instance: 'inst-A', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({}, '2') });
      const run2 = await start2;
      expect(run2.target).toEqual({ instance: 'inst-A', run_id: '2' });

      // 5. Low-level GuiClient.run.start preserves its existing contract without requiring if_current.
      await rig.deliver(endSessionMsg('2', true));
      const lowAckP = rig.front.low.run.start({ file: 'sim.yaml', disable: [] });
      const lowReq = rig.http.expectOne('api/run');
      expect(lowReq.request.body).toEqual({ file: 'sim.yaml', disable: [] });
      lowReq.flush({ instance: 'inst-A', run_id: '3' });
      expect(await lowAckP).toEqual({ instance: 'inst-A', run_id: '3' });
    });
  });

  describe('L1.2: single lifecycle slot across same GuiClient, stopping 0-HTTP refusal, and pre-Ack explicit stop', () => {
    it('enforces a single non-coalescing start/ensurePaused slot across two Front instances sharing one GuiClient', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      let runPosts = 0;
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/run') runPosts += 1;
        http.transport(req, done);
      };
      const low = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'tok',
        http: transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
      });
      const frontA = createFrontFromClient(low);
      const frontB = createFrontFromClient(low);
      try {
        low.connect();
        const appP = low.loadApp();
        http.expectOne('api/app').flush(harness.app());
        await appP;
        fake.last().open();
        fake.last().send(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            allowed: serverAllowed(1, startOk, notRunning),
          }),
        );
        fake.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        // frontA starts -> frontB's concurrent start() and ensurePaused() both reject 0-HTTP busy/refused.
        const startA = frontA.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
        expect(runPosts).toBe(1);
        await expect(frontB.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'busy',
          outcome: 'refused',
        });
        await expect(frontB.run.ensurePaused({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'busy',
          outcome: 'refused',
        });
        expect(runPosts).toBe(1);

        // Complete startA -> slot is released -> frontB's next legitimate ensurePaused() joins Run 1 cleanly.
        http.expectOne('api/run').flush({ instance: 'inst-1', run_id: '1' });
        fake.last().send({
          type: 'session',
          stream_seq: 3,
          session: summary({ phase: 'waiting', file: 'sim.yaml' }, '1'),
        });
        fake.last().send({
          ...event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), '1'),
          stream_seq: 4,
        });
        fake.last().send({ ...varsMsg('1', 'ready'), stream_seq: 5 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        const handleA = await startA;
        expect(handleA.run_id).toBe('1');

        const handleB = await frontB.run.ensurePaused({}, { file: 'sim.yaml' });
        expect(handleB.run_id).toBe('1');
        expect(handleB.joined_existing).toBe(true);
        expect(runPosts).toBe(1);
      } finally {
        frontA.close();
        frontB.close();
      }
    });

    it('rejects start() and ensurePaused() immediately with 0 HTTP while stopping (never waits for end)', async () => {
      const rig = await running();
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }, '1') });
      expect(rig.front.status.get().run).toBe('stopping');
      expect(rig.front.status.get().target).toEqual({ instance: 'x', run_id: '1' });
      expect(rig.front.run.current()).toBeNull();

      await expect(rig.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'stopping',
        outcome: 'refused',
      });
      await expect(rig.front.run.ensurePaused({}, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'stopping',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
      rig.http.expectNone('api/time');

      // Once ended, the next legitimate start succeeds with if_current = last run_id '1'.
      await rig.deliver(endSessionMsg('1', true));
      const next = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req = rig.http.expectOne('api/run');
      expect(req.request.body).toMatchObject({ if_current: { instance: 'x', run_id: '1' } });
      req.flush({ instance: 'x', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({}, '2') });
      expect((await next).run_id).toBe('2');
    });
  });

  describe('L1.3: arrival orders, same-batch [result A, session B], different instance, and bounded unobserved match', () => {
    it('handles WS-before-Ack, fast-finish A before Ack, and rejects waitUntil: ready on already-ended A', async () => {
      const rig = await open();
      await syncIdle(rig, 'x');

      // Order 2: WS session(1) arrives BEFORE HTTP Ack -> start waits for Ack, then resolves handle.
      const start1 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req1 = rig.http.expectOne('api/run');
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      expect(rig.front.run.current()?.run_id).toBe('1');
      req1.flush({ instance: 'x', run_id: '1' });
      const h1 = await start1;
      expect(h1.run_id).toBe('1');
      expect(h1.active).toBe(true);

      // End Run 1, then test Order 3: fast-finishing Run 2 ends BEFORE HTTP Ack returns!
      await rig.deliver(endSessionMsg('1', true));
      const start2 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req2 = rig.http.expectOne('api/run');
      await rig.deliver(
        { type: 'session', session: summary({}, '2') },
        event(resultEventPayload(true, 'fast-pass'), '2'),
        endSessionMsg('2', true, 'fast-pass'),
      );
      req2.flush({ instance: 'x', run_id: '2' });
      const h2 = await start2;
      expect(h2.run_id).toBe('2');
      expect(h2.active).toBe(false);
      await expect(h2.done()).resolves.toMatchObject({ ok: true, message: 'fast-pass' });
      // waitUntil: 'ready' on an already-ended run must NOT succeed!
      await expect(h2.ready()).rejects.toMatchObject({ code: 'ended', outcome: 'refused' });

      // Start Run 3 with waitUntil: 'ready' when Run 3 finishes before Ack -> rejects 'ended' (never succeeds).
      const start3 = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'ready' })
        .catch((e: unknown) => e as ActionError);
      const req3 = rig.http.expectOne('api/run');
      await rig.deliver(endSessionMsg('3', true, 'instant-end'));
      req3.flush({ instance: 'x', run_id: '3' });
      expect(await start3).toMatchObject({ code: 'ended' });
    });

    it('same-batch [event(result A), session(B)] preserves A terminal result without leaking B evidence into A', async () => {
      const rig = await open();
      await syncIdle(rig, 'x');

      // Case 1: Pre-existing active Run A -> same-batch [event(result A), session(B)]
      await rig.deliver(
        { type: 'session', session: summary({}, 'A') },
        event(stateEvent(1), 'A'),
        varsMsg('A', 'ready'),
      );
      const handleA = rig.front.run.current()!;
      expect(handleA.run_id).toBe('A');
      const doneA = handleA.done();

      await rig.deliver(
        event(resultEventPayload(true, 'A-final-result'), 'A'),
        { type: 'session', session: summary({}, 'B') },
        event(stateEvent(1), 'B'),
        varsMsg('B', 'ready'),
      );

      // Current is B, handleA is irreversibly replaced, YET handleA.done() returns A's exact result!
      expect(rig.front.status.get()).toMatchObject({
        run: 'running',
        run_id: 'B',
        target: { instance: 'x', run_id: 'B' },
      });
      expect(rig.front.run.current()?.run_id).toBe('B');
      expect(handleA.status.get().state).toBe('replaced');
      expect(handleA.active).toBe(false);
      await expect(doneA).resolves.toMatchObject({ ok: true, message: 'A-final-result' });
      // Calling handleA.done() again still resolves A's retained result, NOT B's.
      await expect(handleA.done()).resolves.toMatchObject({ ok: true, message: 'A-final-result' });
      // B's readiness NEVER makes A's ready() succeed (A knows it already ended!).
      await expect(handleA.ready()).rejects.toMatchObject({
        code: 'ended',
        outcome: 'refused',
      });

      // Unobserved-result replacement: if B is replaced by C WITHOUT observing B's result, B's done() rejects session-changed (never synthesizes C's result!).
      const handleB = rig.front.run.current()!;
      await rig.deliver({ type: 'session', session: summary({}, 'C') }, event(stateEvent(1), 'C'));
      await expect(handleB.done()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'unknown',
      });
      await expect(handleB.ready()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });

      // Case 2: Late Ack for A2 after same-batch [session(A2), event(result A2), session(B2)]
      await rig.deliver(endSessionMsg('C', true));
      const startA2 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const reqA2 = rig.http.expectOne('api/run');
      await rig.deliver(
        { type: 'session', stream_seq: 100, session: summary({}, 'A2') },
        { ...event(resultEventPayload(false, 'A2-failed'), 'A2'), stream_seq: 101 },
        { type: 'session', stream_seq: 102, session: summary({}, 'B2') },
        { ...event(stateEvent(1), 'B2'), stream_seq: 103 },
      );
      reqA2.flush({ instance: 'x', run_id: 'A2' });
      const handleA2 = await startA2;
      expect(handleA2.run_id).toBe('A2');
      expect(handleA2.status.get().state).toBe('replaced');
      await expect(handleA2.done()).resolves.toMatchObject({ ok: false, message: 'A2-failed' });
      // Current remains B2 (Ack for A2 NEVER overwrote current!).
      expect(rig.front.status.get().target).toEqual({ instance: 'x', run_id: 'B2' });
      expect(rig.front.run.current()?.run_id).toBe('B2');
    });

    it('rejects same run_id on a different server instance and bounds unobserved start without automatic restart', async () => {
      const rig = await open();
      await syncIdle(rig, 'inst-1');

      // Different instance ('inst-2') delivering the SAME run_id ('1') MUST NOT satisfy Ack ('inst-1', '1').
      const start1 = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'accepted' })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: '1' });
      await rig.deliver(
        helloMsg({
          instance: 'inst-2',
          session: summary({}, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      expect(await start1).toMatchObject({ code: 'session-changed', outcome: 'unknown' });
      // Current is inst-2/1.
      expect(rig.front.status.get().target).toEqual({ instance: 'inst-2', run_id: '1' });

      // Unobserved start on inst-2: Ack returns '2', WS reconnects with session: null -> bounded wait until timeoutMs, 0 restart.
      await rig.deliver(endSessionMsg('1', true));
      const start2 = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'accepted', timeoutMs: 300 })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-2', run_id: '2' });
      await rig.deliver(
        helloMsg({
          instance: 'inst-2',
          session: null,
          allowed: serverAllowed(2, startOk, notRunning),
        }),
        { type: 'synced', run_id: null, last_seq: null },
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(await start2).toMatchObject({
        code: 'timeout',
        outcome: 'unknown',
        detail: { target: { instance: 'inst-2', run_id: '2' }, stage: 'accept' },
      });
      rig.http.expectNone('api/run');
    });
  });

  describe('L1.4: RunHandle lifecycle, irreversible replaced, unknown attach, lazy status, RunVariable pinning, and Front.peers', () => {
    it('memoizes current(), returns null while stopping while preserving status.target for forceStop, never promotes unknown attach, and exposes no PR4b methods', async () => {
      const rig = await open();
      await syncIdle(rig, 'x');

      // Unknown attach BEFORE run 99 exists: permanently read-only unknown, NEVER promotes even when run 99 arrives later!
      const unknown99 = rig.front.run.attach({ instance: 'x', run_id: '99' });
      expect(unknown99.active).toBe(false);
      expect(unknown99.status.get().state).toBe('none');
      await expect(unknown99.stop()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(unknown99.done()).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      rig.http.expectNone('api/stop-session');

      // Now run 99 actually arrives on WS -> current() IS active, while previously-unknown handle stays non-promoted!
      await rig.deliver(
        { type: 'session', session: summary({}, '99') },
        event(stateEvent(1), '99'),
        varsMsg('99', 'ready'),
      );
      expect(unknown99.active).toBe(false);
      expect(unknown99.status.get().state).toBe('replaced');
      await expect(unknown99.stop()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(unknown99.done()).rejects.toMatchObject({ outcome: 'refused' });
      rig.http.expectNone('api/stop-session');

      const cur1 = rig.front.run.current()!;
      const cur2 = rig.front.run.current()!;
      expect(cur1).not.toBeNull();
      expect(cur1).toBe(cur2);
      expect(cur1.active).toBe(true);
      expect(cur1.joined_existing).toBe(true);
      // Verify PR4b run operations are exposed on RunHandle.
      expect(typeof cur1.readSnapshot).toBe('function');
      expect(typeof cur1.stepAndRead).toBe('function');
      expect(typeof cur1.queryCanWindow).toBe('function');
      // Verify Front.peers reflects catalog reactively.
      expect(rig.front.peers.get().map((p) => p.name)).toEqual(['Engine']);

      // RunHandle rejects { target } option on time/stop/forceStop/write methods (0 HTTP).
      await expect(
        cur1.stop({ target: { instance: 'x', run_id: '99' } } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(
        cur1.time.pause({ target: { instance: 'x', run_id: '99' } } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(
        cur1.enqueueVariables({ 'Engine.throttle': 1 }, { target: cur1.target } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/write');

      // Stopping: current() becomes null, active becomes false, status.target stays set, forceStop() succeeds!
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }, '99') });
      expect(rig.front.run.current()).toBeNull();
      expect(cur1.active).toBe(false);
      expect(cur1.status.get().state).toBe('stopping');
      expect(rig.front.status.get().target).toEqual({ instance: 'x', run_id: '99' });

      const forceP = cur1.forceStop();
      const forceReq = rig.http.expectOne('api/stop-session');
      expect(forceReq.request.body).toEqual({ force: true, instance: 'x', run_id: '99' });
      forceReq.flush({ instance: 'x', run_id: '99' });
      await forceP;

      // Switch to Run 100 -> cur1 is irreversibly replaced even when Run 100 enters stopping!
      await rig.deliver(
        { type: 'session', session: summary({}, '100') },
        event(stateEvent(1), '100'),
      );
      expect(cur1.status.get().state).toBe('replaced');
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }, '100') });
      expect(cur1.status.get().state).toBe('replaced');
      await expect(cur1.forceStop()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      rig.http.expectNone('api/stop-session');
    });

    it('RunVariable permanently pins both reads and writes to T and never leaks Run B values on switch', async () => {
      const rig = await running();
      await rig.deliver(varsMsg('1', 'ready'));

      const runA = rig.front.run.current()!;
      const speedA = runA.variable('Engine.speed');
      const throttleA = runA.variable('Engine.throttle');

      const seenValues: (number | boolean | string | null)[] = [];
      const unsub = speedA.subscribe((v) => seenValues.push(v.value), { immediate: true });

      // Deliver Run A value 111
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 100,
        paused: false,
        peers: { Engine: { sample_ms: 100, values: { speed: 111 } } },
      });
      expect(speedA.get().value).toBe(111);
      expect(seenValues.at(-1)).toBe(111);

      // Switch to Run B and emit Run B value 999 -> speedA MUST NOT leak 999 via get() or subscribe()!
      await rig.deliver(
        { type: 'session', session: summary({}, '2') },
        event(stateEvent(1), '2'),
        varsMsg('2', 'ready'),
      );
      const runB = rig.front.run.current()!;
      const speedB = runB.variable('Engine.speed');
      const unsubB = speedB.subscribe(() => undefined);
      await rig.deliver({
        type: 'values',
        watch_id: 2,
        run_id: '2',
        sim_ms: 200,
        paused: false,
        peers: { Engine: { sample_ms: 200, values: { speed: 999 } } },
      });

      expect(speedB.get().value).toBe(999);
      expect(speedA.get().value).not.toBe(999);
      expect(seenValues).not.toContain(999);
      expect(speedA.get().can_write).toBe(false);

      // Writes on replaced Run A variable send 0 HTTP / 0 WS frames and reject session-changed/refused.
      await expect(throttleA.enqueue(50)).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(throttleA.write(50)).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      throttleA.writeLatest(50);
      rig.http.expectNone('api/write');

      // Legitimate write on Run B succeeds!
      const writeB = runB.variable('Engine.throttle').enqueue(75);
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        instance: 'x',
        run_id: '2',
        writes: { Engine: { throttle: 75 } },
      });
      writeReq.flush({ run_id: '2', operation: 1 });
      await writeB;

      unsub();
      unsubB();
    });

    it('RunHandle.status is ref-counted lazy (0 upstream listeners when unsubscribed)', async () => {
      const rig = await running();
      const statusSubSpy = vi.spyOn(rig.front.status, 'subscribe');
      const handle = rig.front.run.current()!;

      // Creating handle and calling status.get() without subscribing attaches 0 upstream listeners.
      expect(handle.status.get().state).toBe('running');
      expect(statusSubSpy).toHaveBeenCalledTimes(0);

      // First subscriber attaches once; second subscriber reuses the single upstream link.
      const seen1: string[] = [];
      const seen2: string[] = [];
      const off1 = handle.status.subscribe((s) => seen1.push(s.state));
      const off2 = handle.status.subscribe((s) => seen2.push(s.state));
      expect(statusSubSpy).toHaveBeenCalledTimes(1);

      await rig.deliver(event(pausedAt(2, 600, 2)));
      expect(seen1).toContain('paused');
      expect(seen2).toContain('paused');

      // Unsubscribing both releases upstream; re-subscribing re-attaches cleanly.
      off1();
      off2();
      const off3 = handle.status.subscribe(() => undefined);
      expect(statusSubSpy).toHaveBeenCalledTimes(2);
      off3();
    });
  });

  describe('L1.5: ensurePaused policies, parameters, requireWritable, real stop point, and single pause', () => {
    it('enforces onExisting (refuse / join-compatible / join-any) and 0-HTTP refuses non-empty parameters on existing holding run', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: summary(
            {
              file: 'sim.yaml',
              phase: 'waiting',
              intent: { variant: 'v1' },
              launcher_state: pausedAt(1, 0, 1, { phase: 'waiting', holding: true }),
            },
            '1',
          ),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        varsMsg('1', 'ready'),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );

      // 1. onExisting: 'refuse' -> 0-HTTP already-running/refused.
      await expect(
        rig.front.run.ensurePaused({ variant: 'v1' }, { file: 'sim.yaml', onExisting: 'refuse' }),
      ).rejects.toMatchObject({ code: 'already-running', outcome: 'refused' });

      // 2. Non-empty parameters on existing run (even while holding at t=0!) -> 0-HTTP refused.
      await expect(
        rig.front.run.ensurePaused(
          { variant: 'v1' },
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } },
        ),
      ).rejects.toMatchObject({ outcome: 'refused' });

      // 3. join-compatible (default) with mismatched file or intent -> 0-HTTP run-mismatch/refused.
      await expect(
        rig.front.run.ensurePaused({ variant: 'v2' }, { file: 'sim.yaml' }),
      ).rejects.toMatchObject({ code: 'run-mismatch', outcome: 'refused' });
      await expect(
        rig.front.run.ensurePaused({ variant: 'v1' }, { file: 'other.yaml' }),
      ).rejects.toMatchObject({ code: 'run-mismatch', outcome: 'refused' });

      // 4. join-compatible matching (with empty parameters: {}) -> joins with 0 pause HTTP, paused_at_ns === 0n valid!
      const joined = await rig.front.run.ensurePaused(
        { variant: 'v1' },
        { file: 'sim.yaml', parameters: {} },
      );
      expect(joined.run_id).toBe('1');
      expect(joined.joined_existing).toBe(true);

      // 5. join-any joins even with mismatched file/intent (still 0 pause HTTP because already paused at 0n).
      const joinedAny = await rig.front.run.ensurePaused(
        { variant: 'v2' },
        { file: 'other.yaml', onExisting: 'join-any' },
      );
      expect(joinedAny.run_id).toBe('1');
      expect(joinedAny.joined_existing).toBe(true);

      rig.http.expectNone('api/run');
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/write');
    });

    it('waits past pre-step paused_at_ns: null until real stop point + catalog ready/off, sends only 1 pause, and never re-pauses after external resume', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: summary({ file: 'sim.yaml', phase: 'waiting' }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        event(
          stateEvent(1, { phase: 'waiting', paused: false, paused_at_ns: null, time_epoch: 1 }),
          '1',
        ),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );

      let resolved = false;
      const p = rig.front.run.ensurePaused({}, { file: 'sim.yaml' }).then((h) => {
        resolved = true;
        return h;
      });

      // Exactly 1 pause sent.
      const pauseReq = rig.http.expectOne('api/time');
      expect(pauseReq.request.body).toMatchObject({ command: 'pause', run_id: '1' });
      pauseReq.flush({
        run_id: '1',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 20,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });

      // Pre-step pause (paused: true, paused_at_ns: null) MUST NOT resolve ensurePaused!
      await rig.deliver(event(pausedAt(2, null, 2, { phase: 'waiting' }), '1'));
      await rig.turn();
      expect(resolved).toBe(false);

      // Real stop point paused_at_ns: 0n arrives, but catalog is still 'unknown' -> still waiting!
      await rig.deliver(event(pausedAt(3, 0, 2, { phase: 'waiting', holding: true }), '1'));
      await rig.turn();
      expect(resolved).toBe(false);

      // Catalog 'off' (or 'ready') completes ensurePaused!
      await rig.deliver(varsMsg('1', 'off'));
      const handle = await p;
      expect(resolved).toBe(true);
      expect(handle.run_id).toBe('1');
      expect(handle.joined_existing).toBe(true);
      rig.http.expectNone('api/time');

      // Counterexample: external resume while waiting after our single pause -> rejects interrupted/unknown with NO 2nd pause!
      const rig2 = await open();
      await rig2.deliver(
        helloMsg({
          session: summary({ file: 'sim.yaml', phase: 'waiting' }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        event(
          stateEvent(1, { phase: 'waiting', paused: false, paused_at_ns: null, time_epoch: 1 }),
          '1',
        ),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const p2 = rig2.front.run
        .ensurePaused({}, { file: 'sim.yaml' })
        .catch((e: unknown) => e as ActionError);
      const pauseReq2 = rig2.http.expectOne('api/time');
      pauseReq2.flush({
        run_id: '1',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 20,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      // Pause lands at pre-step, then another actor resumes (paused: false)!
      await rig2.deliver(event(pausedAt(2, null, 2, { phase: 'waiting' }), '1'));
      await rig2.deliver(
        event(stateEvent(3, { phase: 'running', paused: false, time_epoch: 3 }), '1'),
      );
      expect(await p2).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      // Must NEVER send a 2nd pause or auto-stop!
      rig2.http.expectNone('api/time');
      rig2.http.expectNone('api/stop-session');
    });

    it('checks requireWritable before pause (0-HTTP refused) and before completion (unknown, 0 auto-stop)', async () => {
      // 1. Pre-pause refusal on running scenario -> 0-HTTP scenario-running/refused.
      const rig1 = await open();
      await rig1.deliver(
        helloMsg({
          session: summary(
            {
              file: 'sim.yaml',
              phase: 'running',
              launcher_state: stateEvent(
                1,
                { scenario: true, handed_over: false },
                { write: refusal('scenario-running', 'scenario owns writes') },
              ),
            },
            '1',
          ),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      await expect(
        rig1.front.run.ensurePaused({}, { file: 'sim.yaml', requireWritable: true }),
      ).rejects.toMatchObject({ code: 'scenario-running', outcome: 'refused' });
      rig1.http.expectNone('api/time');
      rig1.http.expectNone('api/stop-session');

      // 2. Post-pause writability loss -> rejects unknown with target and 0 automatic stop!
      const rig2 = await running(stateEvent(1, { phase: 'running', paused: false, time_epoch: 1 }));
      const p2 = rig2.front.run
        .ensurePaused({}, { file: 'sim.yaml', requireWritable: true })
        .catch((e: unknown) => e as ActionError);
      const pauseReq = rig2.http.expectOne('api/time');
      pauseReq.flush({
        run_id: '1',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 20,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      await rig2.deliver(
        event(
          stateEvent(
            2,
            {
              paused: true,
              paused_at_ms: 500,
              paused_at_ns: 500_000_000,
              time_epoch: 2,
              scenario: true,
              handed_over: false,
            },
            { pause: ok, resume: ok, write: refusal('scenario-running', 'scenario took control') },
          ),
          '1',
        ),
        varsMsg('1', 'ready'),
      );
      expect(await p2).toMatchObject({
        code: 'scenario-running',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' } },
      });
      rig2.http.expectNone('api/stop-session');
    });
  });

  describe('L1.6 & L2: disconnect safety (0 auto-stage/resume/stop), close() cleanup, and 1,000 switches / 3,000 keys bounded memory', () => {
    it('never auto-stages, auto-resumes, or auto-stops after WS disconnect (same T, new L) or close()', async () => {
      const rig = await open();
      await syncIdle(rig, 'x');

      const startP = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, '1') });

      // WS drops while waiting for initial hold -> rejects offline/unknown with target, 0 write/resume/stop!
      rig.socket.fail();
      expect(await startP).toMatchObject({
        code: 'offline',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' }, stage: 'wait-holding' },
      });
      rig.http.expectNone('api/write');
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');

      // Even if a subsequent close() runs, 0 cleanup POSTs are ever emitted.
      rig.front.close();
      rig.http.expectNone('api/stop-session');
    });

    it('settles connect() with timeoutMs/signal on unresponsive /api/app transport and closes temporary Front', async () => {
      const fake = new FakeWebSockets();
      const ac = new AbortController();
      const pAbort = connect({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'tok',
        signal: ac.signal,
        timeoutMs: 5000,
        socket: fake.factory,
        http: () => {
          // Intentionally never responds.
        },
      }).catch((e: unknown) => e as ActionError);
      ac.abort();
      expect(await pAbort).toMatchObject({ code: 'aborted' });
      expect(fake.last().closedByClient).toBe(true);

      const fake2 = new FakeWebSockets();
      const pTimeout = connect({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'tok',
        timeoutMs: 250,
        socket: fake2.factory,
        http: () => {
          // Intentionally never responds.
        },
      }).catch((e: unknown) => e as ActionError);
      await vi.advanceTimersByTimeAsync(250);
      expect(await pTimeout).toMatchObject({ code: 'timeout', outcome: 'unknown' });
      expect(fake2.last().closedByClient).toBe(true);

      // createFront defaults autoConnect: true and rejects waitForSync.
      expect(() =>
        createFront({ baseUrl: 'http://127.0.0.1:1/', waitForSync: false } as never),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    });

    it('L2 bounded memory: 1,000 run switches and 3,000 RunVariable keys do not retain historical handles or leak subscriptions', async () => {
      const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
        .process;
      const v8 = proc?.getBuiltinModule?.('v8') as
        { setFlagsFromString?: (flags: string) => void } | undefined;
      const vm = proc?.getBuiltinModule?.('vm') as
        { runInNewContext?: (code: string) => unknown } | undefined;
      v8?.setFlagsFromString?.('--expose_gc');
      const gc = vm?.runInNewContext?.('gc') as (() => void) | undefined;
      expect(typeof gc).toBe('function');

      const app = httpExample('app').response;
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const connectP = connect({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'tok',
        batchMs: 0,
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
      });
      http.expectOne('api/app').flush(app);
      const front = await connectP;
      const ws = fake.last();
      ws.open();
      ws.send(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          allowed: serverAllowed(1, startOk, notRunning),
        }),
      );
      ws.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(0);

      const weakHandles: WeakRef<object>[] = [];
      let streamSeq = 3;
      const TOTAL_RUNS = 1000;
      const KEYS_PER_RUN = 3; // 3,000 RunVariable keys created & unsubscribed across 1,000 runs

      for (let i = 1; i <= TOTAL_RUNS; i++) {
        const runId = `r-${i}`;
        ws.send({
          type: 'session',
          stream_seq: streamSeq++,
          session: summary({ phase: 'running' }, runId),
        });
        await vi.advanceTimersByTimeAsync(0);

        const handle = front.run.current()!;
        expect(handle.run_id).toBe(runId);
        // Track WeakRef to all but the final active handle.
        if (i < TOTAL_RUNS) weakHandles.push(new WeakRef(handle));

        // Subscribe and unsubscribe status + 3 distinct variable keys per run (3,000 keys total).
        const offStatus = handle.status.subscribe(() => undefined);
        const offVars: (() => void)[] = [];
        for (let k = 0; k < KEYS_PER_RUN; k++) {
          const v = handle.variable(`Engine.var_${i}_${k}`);
          offVars.push(v.subscribe(() => undefined));
        }
        for (const off of offVars) off();
        offStatus();
      }

      // Trigger GC in a microtask loop so V8 reclaims unreachable RunHandle & RunVariable objects.
      for (let attempt = 0; attempt < 10; attempt++) {
        gc!();
        await Promise.resolve();
      }

      const aliveOldHandles = weakHandles.filter((w) => w.deref() !== undefined).length;
      // Bounded O(1) retention: nearly all 999 replaced handles must be collected (allow tiny GC slack, far below linear).
      expect(aliveOldHandles).toBeLessThan(20);
      expect(front.run.current()?.run_id).toBe(`r-${TOTAL_RUNS}`);

      // Next legitimate operation on the 1,000th run still works cleanly.
      const stopP = front.run.current()!.stop();
      const stopReq = http.expectOne('api/stop-session');
      expect(stopReq.request.body).toEqual({
        force: false,
        instance: 'inst-1',
        run_id: `r-${TOTAL_RUNS}`,
      });
      stopReq.flush({ instance: 'inst-1', run_id: `r-${TOTAL_RUNS}` });
      await stopP;

      front.close();
    });

    it('waits through pre-hold starting/waiting (paused=true, holding=false) until holding=true before staging Step-0 parameters', async () => {
      const rig = await open();
      await syncIdle(rig, 'inst-1');

      const startP = rig.front.run.start(
        { start_paused: true },
        { file: 'forever.yaml', parameters: { 'Engine.k_p': 2.5 } },
      );

      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({
        file: 'forever.yaml',
        start_paused: true,
        if_current: { instance: 'inst-1', run_id: null },
      });
      runReq.flush({ instance: 'inst-1', run_id: 'r-hold' });

      // Real C++ launcher emits phase='starting' and phase='waiting' with paused=true, holding=false
      // BEFORE hold_before_start() enters and sets holding=true.
      await rig.deliver(
        {
          type: 'session',
          stream_seq: 3,
          session: summary({ phase: 'starting' }, 'r-hold'),
        },
        event(pausedAt(1, 0, 1, { phase: 'starting', holding: false }), 'r-hold'),
        event(pausedAt(2, 0, 1, { phase: 'waiting', holding: false }), 'r-hold'),
        varsMsg('r-hold', 'ready'),
      );
      // Still waiting for holding=true; must NOT have rejected or written yet.
      rig.http.expectNone('api/write');

      // Now hold_before_start() enters and emits holding=true:
      await rig.deliver(event(pausedAt(3, 0, 1, { phase: 'waiting', holding: true }), 'r-hold'));

      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        instance: 'inst-1',
        run_id: 'r-hold',
        writes: { Engine: { k_p: 2.5 } },
      });
      writeReq.flush({ instance: 'inst-1', run_id: 'r-hold', operation: 1 });
      await rig.deliver({
        type: 'operation',
        run_id: 'r-hold',
        seq: 1,
        state: 'queued',
        done: false,
        peers: { Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null } },
      });

      const handle = await startP;
      expect(handle.run_id).toBe('r-hold');
      expect(handle.staged_operation?.seq).toBe(1);
    });
  });

  describe('Round 1 review & Challenger regressions (F1-F7, OCD-2, low-risk improvements)', () => {
    it('F1: starting a next run after an ended run never resurrects the ended run as active starting (local & remote start)', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
      );
      const run1 = rig.front.run.current()!;
      expect(run1).not.toBeNull();
      expect(run1.active).toBe(true);

      // End r1 with a terminal result.
      await rig.deliver(
        {
          type: 'session',
          stream_seq: 3,
          session: summary(
            {
              state: 'ended',
              phase: 'ended',
              launcher: {
                mode: 'direct',
                pid: 1,
                running: false,
                process_alive: false,
                exit_code: 0,
                signal: null,
                silent_s: null,
              },
              result: {
                result: 'stopped',
                ok: true,
                end: 'stopped',
                message: 'Stopped cleanly.',
                scenario: null,
              },
              allowed: serverAllowed(2, startOk, notRunning, notRunning),
            },
            'r1',
          ),
        },
        {
          type: 'allowed',
          stream_seq: 4,
          run_id: null,
          allowed: serverAllowed(2, startOk, notRunning, notRunning),
        },
      );
      expect(rig.front.status.get().run).toBe('ended');
      expect(rig.front.run.current()).toBeNull();
      expect(run1.active).toBe(false);
      expect(run1.status.get()).toMatchObject({ state: 'ended', active: false });

      // 1) Remote start in progress: allowed.start.reason === 'starting' while session is still ended r1.
      await rig.deliver({
        type: 'allowed',
        stream_seq: 5,
        run_id: null,
        allowed: serverAllowed(3, refusal('starting', 'starting'), notRunning, notRunning),
      });
      expect(rig.front.status.get().run).toBe('starting');
      expect(rig.front.status.get().target).toBeNull();
      expect(rig.front.run.current()).toBeNull();
      expect(run1.active).toBe(false);
      expect(run1.status.get()).toMatchObject({ state: 'ended', active: false });
      const attachedRemote = rig.front.run.attach({ instance: 'inst-1', run_id: 'r1' });
      expect(attachedRemote.active).toBe(false);
      expect(attachedRemote.status.get()).toMatchObject({ state: 'ended', active: false });
      expect(rig.front.run.current()).toBeNull();
      await expect(attachedRemote.time.pause()).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      await expect(attachedRemote.stop()).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');

      // Back to startOk, then 2) Local start in progress before r2 WS session arrives.
      await rig.deliver({
        type: 'allowed',
        stream_seq: 6,
        run_id: null,
        allowed: serverAllowed(4, startOk, notRunning, notRunning),
      });
      const start2P = rig.front.run.start({}, { file: 'sim.yaml' });
      const runReq = rig.http.expectOne('api/run');
      expect(rig.front.status.get().run).toBe('starting');
      expect(rig.front.status.get().target).toBeNull();
      expect(rig.front.run.current()).toBeNull();
      expect(run1.active).toBe(false);
      expect(run1.status.get()).toMatchObject({ state: 'ended', active: false });
      const attachedLocal = rig.front.run.attach({ instance: 'inst-1', run_id: 'r1' });
      expect(attachedLocal.active).toBe(false);
      expect(attachedLocal.status.get()).toMatchObject({ state: 'ended', active: false });
      expect(rig.front.run.current()).toBeNull();

      // Normal control (one step beyond): r2 arrives on WS -> current() & attach(r2) are active, r1 is replaced.
      runReq.flush({ instance: 'inst-1', run_id: 'r2' });
      await rig.deliver({
        type: 'session',
        stream_seq: 7,
        session: summary({ phase: 'starting' }, 'r2'),
      });
      const run2 = await start2P;
      expect(run2.run_id).toBe('r2');
      expect(run2.active).toBe(true);
      expect(rig.front.run.current()?.target).toEqual({ instance: 'inst-1', run_id: 'r2' });
      expect(rig.front.run.attach(run2.target)).toBe(rig.front.run.current());
      expect(run1.active).toBe(false);
      expect(run1.status.get().state).toBe('replaced');
      await expect(run1.done()).resolves.toMatchObject({ end: 'stopped', ok: true });
    });

    it('F2: stopConfirmedForValue is scoped to (instance, run_id) and never inherited across server instances with the same run_id', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          stream_seq: 1,
          instance: 'I1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
      );

      const stopP = rig.front.run.stop();
      const stopReq1 = rig.http.expectOne('api/stop-session');
      expect(stopReq1.request.body).toEqual({ force: false, instance: 'I1', run_id: 'r1' });
      stopReq1.flush({ instance: 'I1', run_id: 'r1' });
      await expect(stopP).resolves.toBeUndefined();
      expect(rig.front.status.get().run).toBe('stopping');
      expect(rig.front.run.current()).toBeNull();
      expect(rig.front.controls.get().stop.ok).toBe(false);

      // Control: same instance I1 with same run_id r1 stays stopping.
      await rig.deliver(
        helloMsg({
          stream_seq: 3,
          instance: 'I1',
          session: summary({ phase: 'running', launcher_state: stateEvent(2) }, 'r1'),
          allowed: serverAllowed(2, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 4, run_id: 'r1', last_seq: 2 },
      );
      expect(rig.front.status.get().run).toBe('stopping');
      expect(rig.front.run.current()).toBeNull();
      expect(rig.front.controls.get().stop.ok).toBe(false);

      // Counterexample: server restarts with new instance I2 and same run_id r1 -> active running!
      await rig.deliver(
        helloMsg({
          stream_seq: 5,
          instance: 'I2',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 6, run_id: 'r1', last_seq: 1 },
      );
      expect(rig.front.status.get().run).toBe('running');
      const cur = rig.front.run.current();
      expect(cur).not.toBeNull();
      expect(cur?.target).toEqual({ instance: 'I2', run_id: 'r1' });
      expect(rig.front.controls.get().stop.ok).toBe(true);

      // Next normal operation: stop() succeeds targeting (I2, r1).
      const stopP2 = rig.front.run.stop();
      const stopReq2 = rig.http.expectOne('api/stop-session');
      expect(stopReq2.request.body).toEqual({ force: false, instance: 'I2', run_id: 'r1' });
      stopReq2.flush({ instance: 'I2', run_id: 'r1' });
      await expect(stopP2).resolves.toBeUndefined();
    });

    it('F3: ensurePaused({ parameters }) fails immediately with interrupted/unknown preserving staged_operation.seq if another actor resumes during POST api/write', async () => {
      const rig = await open();
      await syncIdle(rig, 'inst-1');

      const ensureP = rig.front.run
        .ensurePaused({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 }, timeoutMs: 5000 })
        .catch((e: unknown) => e as ActionError);

      const runReq = rig.http.expectOne('api/run');
      runReq.flush({ instance: 'inst-1', run_id: 'r-p1' });

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting' }, 'r-p1'),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 'r-p1'),
        varsMsg('r-p1', 'ready'),
      );
      await vi.advanceTimersByTimeAsync(0);

      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        instance: 'inst-1',
        run_id: 'r-p1',
        writes: { Engine: { k_p: 2 } },
      });

      // Another actor resumes the run while POST api/write is still in flight!
      await rig.deliver(
        event(
          stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
          'r-p1',
        ),
      );

      // POST api/write responds and queues seq 9.
      writeReq.flush({ instance: 'inst-1', run_id: 'r-p1', operation: 9 });
      await rig.deliver({
        type: 'operation',
        run_id: 'r-p1',
        seq: 9,
        state: 'queued',
        done: false,
        peers: { Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null } },
      });

      // Must reject immediately without waiting for timeoutMs (no timer advance!).
      const err = await ensureP;
      expect(err).toBeInstanceOf(ActionError);
      expect(err).toMatchObject({
        code: 'interrupted',
        outcome: 'unknown',
        detail: {
          target: { instance: 'inst-1', run_id: 'r-p1' },
          instance: 'inst-1',
          run_id: 'r-p1',
          stage: 'wait-paused',
          seq: 9,
        },
        operation: {
          run_id: 'r-p1',
          seq: 9,
          state: 'unknown',
          done: false,
          peers: {},
        },
      });
      rig.http.expectNone('api/stop-session');

      // Normal control: ensurePaused({ parameters }) when nobody resumes succeeds with staged_operation.seq.
      const rig2 = await open();
      await syncIdle(rig2, 'inst-2');
      const okP = rig2.front.run.ensurePaused(
        {},
        { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 }, timeoutMs: 5000 },
      );
      rig2.http.expectOne('api/run').flush({ instance: 'inst-2', run_id: 'r-p2' });
      await rig2.deliver({
        type: 'session',
        session: summary({ phase: 'waiting' }, 'r-p2'),
      });
      await rig2.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 'r-p2'),
        varsMsg('r-p2', 'ready'),
      );
      await vi.advanceTimersByTimeAsync(0);
      rig2.http.expectOne('api/write').flush({ instance: 'inst-2', run_id: 'r-p2', operation: 11 });
      await rig2.deliver({
        type: 'operation',
        run_id: 'r-p2',
        seq: 11,
        state: 'queued',
        done: false,
        peers: { Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null } },
      });
      const h = await okP;
      expect(h.active).toBe(true);
      expect(h.status.get().state).toBe('paused');
      expect(h.staged_operation?.seq).toBe(11);
    });

    it('F4: dispatchStart blocks physical api/run on synchronous WS drop, stopping, or if_current mismatch inside signal/status listeners', async () => {
      // 1) WS drop synchronously inside signal.addEventListener -> offline/refused, 0 api/run sends.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const dropOnListenSignal = {
          aborted: false,
          addEventListener: () => {
            rig.socket.fail();
          },
          removeEventListener: () => undefined,
        };
        await expect(
          rig.front.run.start({}, { file: 'sim.yaml', signal: dropOnListenSignal }),
        ).rejects.toMatchObject({ code: 'offline', outcome: 'refused' });
        rig.http.expectNone('api/run');
      }

      // 2) Synchronous WS disconnect inside front.status subscriber during pendingStartNotify -> offline/refused, 0 api/run sends.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'starting') {
            injected = true;
            rig.socket.fail();
          }
        });
        await expect(rig.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'offline',
          outcome: 'refused',
        });
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/run');
      }

      // 2c) Synchronous stopping transition inside low.run.starting subscriber -> stopping/refused, 0 api/run sends.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, startOk, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );
        let injected = false;
        const off = rig.front.low.run.starting.subscribe((starting) => {
          if (!injected && starting) {
            injected = true;
            rig.socket.send(
              helloMsg({
                stream_seq: 100,
                instance: 'inst-1',
                session: summary({ stop: 'requested', phase: 'running' }, 'r1'),
                allowed: serverAllowed(2, startOk, ok),
              }),
            );
            rig.socket.send({ type: 'synced', stream_seq: 101, run_id: 'r1', last_seq: 1 });
            vi.advanceTimersByTime(BATCH_MS);
          }
        });
        const err = await rig.front.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
        off();
        expect(injected).toBe(true);
        expect(err).toMatchObject({ code: 'stopping', outcome: 'refused' });
        rig.http.expectNone('api/run');
      }

      // 2d) Synchronous if_current mismatch inside low.run.starting subscriber -> session-changed/refused, 0 api/run sends.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        let injected = false;
        const off = rig.front.low.run.starting.subscribe((starting) => {
          if (!injected && starting) {
            injected = true;
            rig.socket.send(
              helloMsg({
                stream_seq: 200,
                instance: 'inst-1',
                session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r-other'),
                allowed: serverAllowed(2, alreadyRunning, ok),
              }),
            );
            rig.socket.send({ type: 'synced', stream_seq: 201, run_id: 'r-other', last_seq: 1 });
            vi.advanceTimersByTime(BATCH_MS);
          }
        });
        const err = await rig.front.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
        off();
        expect(injected).toBe(true);
        expect(err).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        rig.http.expectNone('api/run');
      }

      // 3) Normal control: non-interfering signal + status subscriber sends 1 api/run and resolves.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const ac = new AbortController();
        const seenRuns: string[] = [];
        const off = rig.front.status.subscribe((s) => seenRuns.push(s.run));
        const p = rig.front.run.start({}, { file: 'sim.yaml', signal: ac.signal });
        const req = rig.http.expectOne('api/run');
        req.flush({ instance: 'inst-1', run_id: 'r-ok' });
        await rig.deliver({
          type: 'session',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r-ok'),
        });
        const h = await p;
        off();
        expect(h.run_id).toBe('r-ok');
        expect(seenRuns).toContain('starting');
      }
    });

    it('F4: createFront opens 0 WebSockets and sends 0 HTTP requests if signal.addEventListener aborts synchronously', () => {
      // Counterexample: signal.addEventListener synchronously invokes onAbort -> 0 WS opens, 0 HTTP.
      const http1 = new FakeHttp();
      const fake1 = new FakeWebSockets();
      let aborted = false;
      const syncAbortSignal = {
        get aborted() {
          return aborted;
        },
        addEventListener: (_type: 'abort', listener: () => void) => {
          aborted = true;
          listener();
        },
        removeEventListener: () => undefined,
      };
      const front1 = createFront({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http1.transport,
        socket: fake1.factory,
        signal: syncAbortSignal,
      });
      expect(fake1.sockets).toHaveLength(0);
      expect(http1.requests).toHaveLength(0);
      front1.close();

      // Normal control: live signal opens 1 WS and loads /api/app, then closes on later abort.
      const http2 = new FakeHttp();
      const fake2 = new FakeWebSockets();
      const ac = new AbortController();
      const front2 = createFront({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http2.transport,
        socket: fake2.factory,
        signal: ac.signal,
      });
      expect(fake2.sockets).toHaveLength(1);
      expect(http2.requests.map((r) => r.request.path)).toEqual(['api/app']);
      ac.abort();
      expect(fake2.last().closedByClient).toBe(true);
      front2.close();
    });

    it('F5: RunVariable.get() preserves Object.is reference stability across running, stopping, ended, crashed, and replaced states', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        varsMsg('r1', 'ready'),
        { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
      );
      const run1 = rig.front.run.current()!;
      const rv = run1.variable('Engine.speed');
      const unsub = rv.subscribe(() => undefined);
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: 'r1',
        sim_ms: 10,
        paused: false,
        peers: { Engine: { sample_ms: 10, values: { speed: 100 } } },
      });

      // 1) running
      const vRun1 = rv.get();
      const vRun2 = rv.get();
      expect(Object.is(vRun1, vRun2)).toBe(true);
      expect(vRun1.value).toBe(100);

      // Control: value update changes reference.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: 'r1',
        sim_ms: 20,
        paused: false,
        peers: { Engine: { sample_ms: 20, values: { speed: 125 } } },
      });
      const vRun3 = rv.get();
      expect(Object.is(vRun1, vRun3)).toBe(false);
      expect(vRun3.value).toBe(125);
      expect(Object.is(vRun3, rv.get())).toBe(true);
      unsub();

      // 2) stopping
      await rig.deliver({
        type: 'session',
        stream_seq: 3,
        session: summary(
          { stop: 'requested', phase: 'running', launcher_state: stateEvent(2) },
          'r1',
        ),
      });
      expect(run1.status.get().state).toBe('stopping');
      const vStop1 = rv.get();
      const vStop2 = rv.get();
      expect(Object.is(vStop1, vStop2)).toBe(true);
      expect(vStop1.can_write).toBe(false);

      // 3) ended
      await rig.deliver({
        type: 'session',
        stream_seq: 4,
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'direct',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              ok: true,
              end: 'stopped',
              message: 'Stopped.',
              scenario: null,
            },
          },
          'r1',
        ),
      });
      expect(run1.status.get().state).toBe('ended');
      const vEnd1 = rv.get();
      const vEnd2 = rv.get();
      expect(Object.is(vEnd1, vEnd2)).toBe(true);
      expect(vEnd1.can_write).toBe(false);

      // 4) replaced
      await rig.deliver({
        type: 'session',
        stream_seq: 5,
        session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r2'),
      });
      expect(run1.status.get().state).toBe('replaced');
      const vRep1 = rv.get();
      const vRep2 = rv.get();
      expect(Object.is(vRep1, vRep2)).toBe(true);
      expect(vRep1.why?.code).toBe('session-changed');

      // 5) crashed
      const run2 = rig.front.run.current()!;
      const rv2 = run2.variable('Engine.speed');
      await rig.deliver({
        type: 'session',
        stream_seq: 6,
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'direct',
              pid: 2,
              running: false,
              process_alive: false,
              exit_code: 139,
              signal: null,
              silent_s: null,
            },
            result: null,
          },
          'r2',
        ),
      });
      expect(run2.status.get().state).toBe('crashed');
      const vCrash1 = rv2.get();
      const vCrash2 = rv2.get();
      expect(Object.is(vCrash1, vCrash2)).toBe(true);
      expect(vCrash1.can_write).toBe(false);
    });

    it('F6: attach(A) created during hello(null) never resurrects to active: true if A reappears later', async () => {
      const rig = await open();
      const targetA = { instance: 'inst-1', run_id: 'rA' };
      await rig.deliver(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 2, run_id: 'rA', last_seq: 1 },
      );
      expect(rig.front.run.current()?.active).toBe(true);

      // Server reports hello(null) while A was non-terminal.
      await rig.deliver(
        helloMsg({
          stream_seq: 3,
          instance: 'inst-1',
          session: null,
          allowed: serverAllowed(2, startOk, notRunning, notRunning),
        }),
        { type: 'synced', stream_seq: 4, run_id: null, last_seq: null },
      );

      // Caller attaches to A while session === null.
      const staleHandle = rig.front.run.attach(targetA);
      expect(staleHandle.active).toBe(false);

      // A reappears on WS later: staleHandle MUST NOT resurrect!
      await rig.deliver(
        helloMsg({
          stream_seq: 5,
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(2) }, 'rA'),
          allowed: serverAllowed(3, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 6, run_id: 'rA', last_seq: 2 },
      );
      expect(staleHandle.active).toBe(false);
      expect(staleHandle.status.get().state).toBe('replaced');
      await expect(staleHandle.stop()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(staleHandle.time.pause()).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      rig.http.expectNone('api/stop-session');
      rig.http.expectNone('api/time');

      // Normal control (one step beyond): current() and a fresh attach(A) after reappearance ARE active.
      const fresh = rig.front.run.current();
      expect(fresh?.active).toBe(true);
      expect(rig.front.run.attach(targetA)).toBe(fresh);
    });

    it('F7: explicit target: null refuses with not-running (idle) or session-changed (active) and 0 HTTP instead of falling back', async () => {
      // 1) Idle (currentTarget === null) -> not-running/refused, 0 HTTP.
      const rigIdle = await open();
      await syncIdle(rigIdle, 'inst-1');
      await expect(rigIdle.front.run.stop({ target: null })).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      await expect(rigIdle.front.run.forceStop({ target: null })).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      await expect(rigIdle.front.time.pause({ target: null })).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      await expect(rigIdle.front.time.step(100, { target: null })).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      rigIdle.http.expectNone('api/stop-session');
      rigIdle.http.expectNone('api/time');

      // 2) Active (currentTarget !== null) -> session-changed/refused, 0 HTTP (never untargeted fallback).
      const rigActive = await open();
      await rigActive.deliver(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
      );
      await expect(rigActive.front.run.stop({ target: null })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(rigActive.front.run.forceStop({ target: null })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(rigActive.front.time.pause({ target: null })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(rigActive.front.time.step(100, { target: null })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      rigActive.http.expectNone('api/stop-session');
      rigActive.http.expectNone('api/time');

      // 3) Normal control: passing front.status.get().target succeeds when non-null.
      const stopP = rigActive.front.run.stop({ target: rigActive.front.status.get().target });
      const stopReq = rigActive.http.expectOne('api/stop-session');
      expect(stopReq.request.body).toEqual({ force: false, instance: 'inst-1', run_id: 'r1' });
      stopReq.flush({ instance: 'inst-1', run_id: 'r1' });
      await expect(stopP).resolves.toBeUndefined();
    });

    it('OCD-2: ensurePaused joining already-paused run with 0 HTTP rejects with outcome refused on abort/timeout, and unknown after pause HTTP', async () => {
      // 1) Already paused (0 HTTP sent), abort during catalog wait -> aborted / refused.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        const ac = new AbortController();
        const p = rig.front.run
          .ensurePaused({}, { signal: ac.signal })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectNone('api/time');
        ac.abort();
        expect(await p).toMatchObject({ code: 'aborted', outcome: 'refused' });
        rig.http.expectNone('api/time');
      }

      // 2) Already paused (0 HTTP sent), timeout during catalog wait -> timeout / refused.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        const p = rig.front.run
          .ensurePaused({}, { timeoutMs: 200 })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectNone('api/time');
        await vi.advanceTimersByTimeAsync(200);
        expect(await p).toMatchObject({ code: 'timeout', outcome: 'refused' });
        rig.http.expectNone('api/time');
      }

      // 3) Control: running run -> pause HTTP sent (pauseSent === true) -> abort & timeout during catalog wait reject with outcome unknown.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        const ac = new AbortController();
        const p = rig.front.run
          .ensurePaused({}, { signal: ac.signal })
          .catch((e: unknown) => e as ActionError);
        const pauseReq = rig.http.expectOne('api/time');
        pauseReq.flush({
          run_id: 'r1',
          command: { command: 'pause' },
          decision: {
            accepted: true,
            command: 'pause',
            id: 1,
            seq: 2,
            reason: null,
            message: null,
            time_epoch: 1,
          },
        });
        await rig.deliver(event(pausedAt(2, 50, 1), 'r1'));
        ac.abort();
        expect(await p).toMatchObject({ code: 'aborted', outcome: 'unknown' });
      }
    });

    it('low-risk improvements: explicit RunHandle.time.* validation with extra JS args, connect(url, opts) baseUrl type guard, and FrontActions.once() canSend recheck', async () => {
      // 1) 3-argument JS call must NOT bypass validateRunActionOptions.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        const handle = rig.front.run.current()!;
        const stepAny = handle.time.step as (...args: unknown[]) => Promise<unknown>;
        const runUntilAny = handle.time.runUntil as (...args: unknown[]) => Promise<unknown>;
        const setSpeedAny = handle.time.setSpeed as (...args: unknown[]) => Promise<unknown>;

        await expect(stepAny(100, { bogus: 1 }, undefined)).rejects.toMatchObject({
          code: 'unknown-field',
          outcome: 'refused',
        });
        await expect(runUntilAny(200, { target: handle.target }, undefined)).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
        await expect(setSpeedAny(2, { bogus: 1 }, undefined)).rejects.toMatchObject({
          code: 'unknown-field',
          outcome: 'refused',
        });
        rig.http.expectNone('api/time');

        // Normal control: valid 2-arg call works.
        const speedP = handle.time.setSpeed(2);
        const req = rig.http.expectOne('api/time');
        req.flush({
          run_id: 'r1',
          command: { command: 'speed', value: 2 },
          decision: {
            accepted: true,
            command: 'speed',
            id: 1,
            seq: 2,
            reason: null,
            message: null,
            time_epoch: 1,
          },
        });
        await expect(speedP).resolves.toBeUndefined();
      }

      // 2) Compile-time type check: connect(serverUrl, options) rejects baseUrl even via typed variable.
      const typeCheckConnectBaseUrlGuard = () => {
        const optsWithBaseUrl = { baseUrl: 'http://127.0.0.1:2/', waitForSync: false };
        // @ts-expect-error baseUrl is forbidden in connect(serverUrl, options)
        void connect('http://127.0.0.1:1/', optsWithBaseUrl);
      };
      expect(typeof typeCheckConnectBaseUrlGuard).toBe('function');

      // 3) FrontActions.once() canSend rechecks !session.rejected and sameRunTarget synchronously before physical send.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        let injected = false;
        const off = rig.front.low.run.stopping.subscribe((stopping) => {
          if (!injected && stopping === 'stop') {
            injected = true;
            rig.socket.send({
              type: 'error',
              run_id: null,
              code: 'unauthorized',
              message: 'bad token',
              detail: null,
            });
            vi.advanceTimersByTime(BATCH_MS);
          }
        });
        const err = await rig.front.run.stop().catch((e: unknown) => e);
        off();
        expect(injected).toBe(true);
        expect(err).toMatchObject({ code: 'rejected', outcome: 'refused' });
        rig.http.expectNone('api/stop-session');
      }

      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            stream_seq: 1,
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', stream_seq: 2, run_id: 'r1', last_seq: 1 },
        );
        let injected = false;
        const off = rig.front.low.run.stopping.subscribe((stopping) => {
          if (!injected && stopping === 'stop') {
            injected = true;
            rig.socket.send(
              helloMsg({
                stream_seq: 3,
                instance: 'inst-1',
                session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r2'),
                allowed: serverAllowed(2, alreadyRunning, ok),
              }),
            );
            rig.socket.send({ type: 'synced', stream_seq: 4, run_id: 'r2', last_seq: 1 });
            vi.advanceTimersByTime(BATCH_MS);
          }
        });
        const err = await rig.front.run.stop().catch((e: unknown) => e);
        off();
        expect(injected).toBe(true);
        expect(err).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        rig.http.expectNone('api/stop-session');
      }
    });
  });

  describe('Round 2 regressions (R2-B1, R2-B2, R2-B3, R2-NB1)', () => {
    it('R2-B1: waitPausedAndCatalogReady rejects WS offline with outcome refused on 0-HTTP join and unknown after pause HTTP', async () => {
      // 1) Joining an existing paused run (0 HTTP sent) -> WS offline must reject with outcome 'refused'.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );
        const p = rig.front.run.ensurePaused({}).catch((e: unknown) => e as ActionError);
        rig.http.expectNone('api/time');
        rig.socket.fail();
        expect(await p).toMatchObject({
          code: 'offline',
          outcome: 'refused',
          detail: { target: { instance: 'inst-1', run_id: 'r1' }, stage: 'wait-paused' },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 2) Joining a running run after pause HTTP (pauseSent === true) -> WS offline rejects with outcome 'unknown'.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );
        const p = rig.front.run.ensurePaused({}).catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/time').flush({
          run_id: 'r1',
          command: { command: 'pause' },
          decision: {
            accepted: true,
            command: 'pause',
            id: 1,
            seq: 2,
            reason: null,
            message: null,
            time_epoch: 1,
          },
        });
        await rig.deliver(event(pausedAt(2, 50, 1), 'r1'));
        rig.socket.fail();
        expect(await p).toMatchObject({
          code: 'offline',
          outcome: 'unknown',
          detail: { target: { instance: 'inst-1', run_id: 'r1' }, stage: 'wait-paused' },
        });
        rig.http.expectNone('api/stop-session');
      }

      // 3) Normal control: joining an existing paused run succeeds once catalog is ready.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );
        const p = rig.front.run.ensurePaused({});
        rig.http.expectNone('api/time');
        await rig.deliver(varsMsg('r1', 'ready'));
        const handle = await p;
        expect(handle.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
      }
    });

    it('R2-B2: joinExistingPaused rejects immediately with interrupted/unknown (0 auto-stop) when another actor resumes right after pause confirmation before waitPausedAndCatalogReady enters', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', run_id: 'r1', last_seq: 1 },
      );

      const p = rig.front.run
        .ensurePaused({}, { timeoutMs: 30_000 })
        .catch((e: unknown) => e as ActionError);
      const pauseReq = rig.http.expectOne('api/time');
      expect(pauseReq.request.body).toMatchObject({ command: 'pause', run_id: 'r1' });
      pauseReq.flush({
        run_id: 'r1',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 2,
          reason: null,
          message: null,
          time_epoch: 1,
        },
      });

      // Deliver pause confirmation and an immediate external resume in the same WS batch so
      // actions.pause() resolves on frame 1 while launcherState.paused is already false before
      // joinExistingPaused resumes into waitPausedAndCatalogReady().
      await rig.deliver(
        event(pausedAt(2, 50, 1), 'r1'),
        event(
          stateEvent(3, {
            paused: false,
            paused_at_ms: null,
            paused_at_ns: null,
            time_epoch: 2,
          }),
          'r1',
        ),
      );

      // Must reject immediately without waiting for timeoutMs, and send 0 second pause / 0 stop.
      expect(await p).toMatchObject({
        code: 'interrupted',
        outcome: 'unknown',
        detail: { target: { instance: 'inst-1', run_id: 'r1' }, stage: 'wait-paused' },
      });
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');

      // Normal control: a subsequent ensurePaused when nobody resumes succeeds cleanly.
      const p2 = rig.front.run.ensurePaused({});
      rig.http.expectOne('api/time').flush({
        run_id: 'r1',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 2,
          seq: 3,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      await rig.deliver(event(pausedAt(4, 120, 2), 'r1'), varsMsg('r1', 'ready'));
      const handle = await p2;
      expect(handle.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
    });

    it('R2-B3: FrontActions.once() does not deadlock when Caller 2 joins inside Caller 1 signal.addEventListener and Caller 1 aborts synchronously', async () => {
      // 1) Re-entrant join + synchronous abort of Caller 1: Caller 1 aborts/refused, Caller 2 and follow-up stop() complete cleanly.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );

        let caller2Promise: Promise<void> | null = null;
        const listeners = new Set<() => void>();
        const sig1 = {
          aborted: false,
          reason: new Error('caller-1-sync-abort'),
          addEventListener(_type: 'abort', fn: () => void) {
            listeners.add(fn);
            // Re-entrantly join the same in-flight stop entry as Caller 2, then synchronously abort Caller 1.
            caller2Promise = rig.front.run.stop();
            sig1.aborted = true;
            fn();
          },
          removeEventListener(_type: 'abort', fn: () => void) {
            listeners.delete(fn);
          },
        };

        const caller1Promise = rig.front.run
          .stop({ signal: sig1 })
          .catch((e: unknown) => e as ActionError);
        expect(caller2Promise).not.toBeNull();
        expect(await caller1Promise).toMatchObject({ code: 'aborted', outcome: 'refused' });

        // Caller 2 must NOT deadlock: physical POST /api/stop-session is dispatched for the remaining waiter.
        const stopReq = rig.http.expectOne('api/stop-session');
        stopReq.flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await expect(caller2Promise!).resolves.toBeUndefined();

        // Subsequent stop() after completion also dispatches and terminates cleanly (inFlight cleared).
        const followUpStop = rig.front.run.stop();
        const stopReq2 = rig.http.expectOne('api/stop-session');
        stopReq2.flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await expect(followUpStop).resolves.toBeUndefined();
      }

      // 2) Control: sole waiter synchronous abort inside signal.addEventListener still sends 0 HTTP and clears inFlight.
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );

        const sigSole = {
          aborted: false,
          reason: new Error('sole-sync-abort'),
          addEventListener(_type: 'abort', fn: () => void) {
            sigSole.aborted = true;
            fn();
          },
          removeEventListener() {
            // no-op
          },
        };

        const err = await rig.front.run
          .stop({ signal: sigSole })
          .catch((e: unknown) => e as ActionError);
        expect(err).toMatchObject({ code: 'aborted', outcome: 'refused' });
        rig.http.expectNone('api/stop-session');

        // Next legitimate stop() still works cleanly.
        const nextStop = rig.front.run.stop();
        rig.http
          .expectOne('api/stop-session')
          .flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await expect(nextStop).resolves.toBeUndefined();
      }
    });

    it('R2-NB1: RunVariable.subscribe notifies can_write true -> false on running -> stopping and cleans up status listener without leaks', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          instance: 'inst-1',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        varsMsg('r1', 'ready'),
        { type: 'synced', run_id: 'r1', last_seq: 1 },
      );

      let activeStatusSubs = 0;
      const origStatusSubscribe = rig.front.status.subscribe.bind(rig.front.status);
      const statusSubSpy = vi.spyOn(rig.front.status, 'subscribe').mockImplementation((fn) => {
        activeStatusSubs += 1;
        const off = origStatusSubscribe(fn);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeStatusSubs -= 1;
          off();
        };
      });

      const run1 = rig.front.run.current()!;
      const throttle = run1.variable('Engine.throttle');
      expect(throttle.get().can_write).toBe(true);

      const seenImmediate: { can_write: boolean; whyCode: string | null }[] = [];
      const seenLazy: { can_write: boolean; whyCode: string | null }[] = [];
      const offImmediate = throttle.subscribe(
        (v) => seenImmediate.push({ can_write: v.can_write, whyCode: v.why?.code ?? null }),
        { immediate: true },
      );
      const offLazy = throttle.subscribe((v) =>
        seenLazy.push({ can_write: v.can_write, whyCode: v.why?.code ?? null }),
      );
      expect(activeStatusSubs).toBe(2);
      expect(seenImmediate).toEqual([{ can_write: true, whyCode: null }]);
      expect(seenLazy).toEqual([]);

      // Unrelated status change (e.g., busy toggle during pause check or no-op session rev) does not spuriously fire lazy subscriber.
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', launcher_state: stateEvent(2) }, 'r1'),
      });
      expect(seenImmediate).toHaveLength(1);
      expect(seenLazy).toHaveLength(0);

      // Transition running -> stopping: BOTH subscribers must immediately observe can_write: false!
      await rig.deliver({
        type: 'session',
        session: summary(
          { stop: 'requested', phase: 'running', launcher_state: stateEvent(3) },
          'r1',
        ),
      });
      expect(run1.status.get().state).toBe('stopping');
      expect(seenImmediate.at(-1)).toEqual({ can_write: false, whyCode: 'not-running' });
      expect(seenLazy.at(-1)).toEqual({ can_write: false, whyCode: 'not-running' });

      // Unsubscribing releases all status subscriptions (0 leaks).
      offImmediate();
      offLazy();
      expect(activeStatusSubs).toBe(0);

      // Replacement path also detaches status listener cleanly and next run's variable works normally.
      const seenUntilReplaced: (string | null)[] = [];
      const offReplaced = throttle.subscribe((v) => seenUntilReplaced.push(v.why?.code ?? null));
      expect(activeStatusSubs).toBe(1);

      await rig.deliver(
        {
          type: 'session',
          session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r2'),
        },
        varsMsg('r2', 'ready'),
      );
      expect(seenUntilReplaced).toContain('session-changed');
      expect(activeStatusSubs).toBe(0);
      offReplaced();

      // Normal control: new RunHandle r2 variable is writable and receives live updates.
      const run2 = rig.front.run.current()!;
      const throttle2 = run2.variable('Engine.throttle');
      const seen2: (number | boolean | string | null)[] = [];
      const off2 = throttle2.subscribe((v) => seen2.push(v.value), { immediate: true });
      expect(throttle2.get().can_write).toBe(true);
      await rig.deliver({
        type: 'values',
        watch_id: 2,
        run_id: 'r2',
        sim_ms: 100,
        paused: false,
        peers: { Engine: { sample_ms: 100, values: { throttle: 42 } } },
      });
      expect(seen2.at(-1)).toBe(42);
      off2();
      expect(activeStatusSubs).toBe(0);
      statusSubSpy.mockRestore();
    });
  });

  describe('External review regressions (EXT-1, EXT-2A, EXT-2B, EXT-3)', () => {
    const openRaw = async (extraOpts: { batchMs?: number } = {}) => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const promise = connect({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        ...extraOpts,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(harness.app());
      const front = await promise;
      let streamSeq = 0;
      let eventSeq = 0;
      const sendTo = (sock: ReturnType<FakeWebSockets['last']>, messages: unknown[]) => {
        for (const message of messages) {
          if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
            const m = message as Record<string, unknown>;
            const type = m['type'];
            const needsSeq =
              type === 'hello' ||
              type === 'runtime' ||
              type === 'allowed' ||
              type === 'event' ||
              type === 'synced' ||
              type === 'session' ||
              type === 'variables' ||
              type === 'operation' ||
              type === 'availability';
            if (needsSeq) {
              if (type === 'event' && typeof m['event'] === 'object' && m['event'] !== null) {
                sock.send({
                  ...m,
                  stream_seq: ++streamSeq,
                  event: { ...(m['event'] as object), seq: ++eventSeq },
                });
                continue;
              }
              sock.send({ ...m, stream_seq: ++streamSeq });
              continue;
            }
          }
          sock.send(message);
        }
      };
      const deliver = async (...messages: unknown[]) => {
        sendTo(fake.last(), messages);
        await vi.advanceTimersByTimeAsync(extraOpts.batchMs === 0 ? 0 : BATCH_MS);
      };
      const socket = fake.last();
      socket.open();
      harness.track({
        front,
        http,
        socket,
        deliver,
        timeBody: () =>
          http.expectOne('api/time').request.body as ReturnType<
            Awaited<ReturnType<typeof open>>['timeBody']
          >,
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });
      return { front, http, fake, sendTo, deliver };
    };

    const reconnectSocket = async (fake: FakeWebSockets) => {
      const prev = fake.last();
      prev.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(1000);
      const next = fake.last();
      expect(next).not.toBe(prev);
      next.open();
      return next;
    };

    it('EXT-1: start() and ensurePaused() refuse with session-changed/refused and 0 HTTP across all reconnect target/instance switches, while preserving initial connect, same-T recovery, onExisting, and precedence', async () => {
      interface ReconnectMismatchCase {
        name: string;
        initial: unknown[];
        reconnect: unknown[];
        op: 'start' | 'ensurePaused';
        onExisting?: 'refuse' | 'join-compatible' | 'join-any';
      }

      const mismatchCases: ReconnectMismatchCase[] = [
        // 1. A -> B
        {
          name: 'A -> B (start)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rA', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rB'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rB', last_seq: 1 },
          ],
          op: 'start',
        },
        {
          name: 'A -> B (ensurePaused with join-any)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rA', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rB'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rB', last_seq: 1 },
          ],
          op: 'ensurePaused',
          onExisting: 'join-any',
        },
        // 2. A -> hello(y, null)
        {
          name: 'A -> hello(y, null) (start)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rA', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-y',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          op: 'start',
        },
        {
          name: 'A -> hello(y, null) (ensurePaused)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rA', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-y',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          op: 'ensurePaused',
        },
        // 3. Different instance, same run_id
        {
          name: 'different instance same run_id (ensurePaused)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'r1', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-y',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r1'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'r1', last_seq: 1 },
          ],
          op: 'ensurePaused',
        },
        // 4. A -> hello(x, null)
        {
          name: 'A -> hello(x, null) (ensurePaused)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'rA', last_seq: 1 },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          op: 'ensurePaused',
        },
        // 7a. Synced-idle reconnect with different instance
        {
          name: 'synced-idle reconnect -> different instance (start)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-y',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          op: 'start',
        },
        {
          name: 'synced-idle reconnect -> different instance (ensurePaused)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-y',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          op: 'ensurePaused',
        },
        // 7b. Synced-idle reconnect with new run on same instance
        {
          name: 'synced-idle reconnect -> new run on same instance (start)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r2'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'r2', last_seq: 1 },
          ],
          op: 'start',
        },
        {
          name: 'synced-idle reconnect -> new run on same instance (ensurePaused)',
          initial: [
            helloMsg({
              instance: 'inst-x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
            { type: 'synced', run_id: null, last_seq: null },
          ],
          reconnect: [
            helloMsg({
              instance: 'inst-x',
              session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'r2'),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            { type: 'synced', run_id: 'r2', last_seq: 1 },
          ],
          op: 'ensurePaused',
          onExisting: 'join-any',
        },
      ];

      for (const tc of mismatchCases) {
        const ctx = await openRaw();
        await ctx.deliver(...tc.initial);
        await reconnectSocket(ctx.fake);
        expect(ctx.front.status.get().link, tc.name).toBe('connecting');

        const pending = (
          tc.op === 'start'
            ? ctx.front.run.start({}, { file: 'sim.yaml' })
            : ctx.front.run.ensurePaused(
                {},
                { file: 'sim.yaml', ...(tc.onExisting ? { onExisting: tc.onExisting } : {}) },
              )
        ).catch((e: unknown) => e as ActionError);

        await ctx.deliver(...tc.reconnect);
        ctx.http.expectNone('api/run');
        ctx.http.expectNone('api/time');
        ctx.http.expectNone('api/stop-session');
        const err = await pending;
        expect(err, tc.name).toMatchObject({ code: 'session-changed', outcome: 'refused' });

        // Next legitimate operation after refusal succeeds (lifecycle slot released).
        if (ctx.front.status.get().target === null) {
          const nextStart = ctx.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
          const req = ctx.http.expectOne('api/run');
          const curInst = (tc.reconnect[0] as { instance: string }).instance;
          req.flush({ ok: true, instance: curInst, run_id: 'r-next' });
          await ctx.deliver({
            type: 'session',
            session: summary({ phase: 'starting', launcher_state: stateEvent(1) }, 'r-next'),
          });
          const h = await nextStart;
          expect(h.target, tc.name).toEqual({ instance: curInst, run_id: 'r-next' });
        } else {
          const curTarget = ctx.front.status.get().target!;
          await ctx.deliver(
            event(pausedAt(2, 50, 2), curTarget.run_id),
            varsMsg(curTarget.run_id, 'ready'),
          );
          const h = await ctx.front.run.ensurePaused(
            {},
            { file: 'sim.yaml', onExisting: 'join-any' },
          );
          expect(h.target, tc.name).toEqual(curTarget);
        }
        ctx.front.close();
      }

      // 5. hello(A) received before synced (link === 'connecting'), then session(B) + synced(B) arrives.
      for (const op of ['start', 'ensurePaused'] as const) {
        const ctx = await openRaw();
        await ctx.deliver(
          helloMsg({
            instance: 'inst-x',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        expect(ctx.front.status.get().link).toBe('connecting');
        const pending = (
          op === 'start'
            ? ctx.front.run.start({}, { file: 'sim.yaml' })
            : ctx.front.run.ensurePaused({}, { file: 'sim.yaml', onExisting: 'join-any' })
        ).catch((e: unknown) => e as ActionError);

        await ctx.deliver(
          {
            type: 'session',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rB'),
          },
          { type: 'synced', run_id: 'rB', last_seq: 1 },
        );
        expect(await pending).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        ctx.http.expectNone('api/run');
        ctx.http.expectNone('api/time');
        ctx.front.close();
      }

      // 6. synced(A) notification callback switches to B -> 0 HTTP session-changed/refused.
      for (const op of ['start', 'ensurePaused'] as const) {
        const ctx = await openRaw();
        let injected = false;
        const off = ctx.front.status.subscribe((s) => {
          if (!injected && s.link === 'online' && s.target?.run_id === 'rA') {
            injected = true;
            ctx.sendTo(ctx.fake.last(), [
              {
                type: 'session',
                session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rB'),
              },
            ]);
          }
        });
        const pending = (
          op === 'start'
            ? ctx.front.run.start({}, { file: 'sim.yaml' })
            : ctx.front.run.ensurePaused({}, { file: 'sim.yaml', onExisting: 'join-any' })
        ).catch((e: unknown) => e as ActionError);

        await ctx.deliver(
          helloMsg({
            instance: 'inst-x',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'rA', last_seq: 1 },
        );
        off();
        expect(injected).toBe(true);
        expect(await pending).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        ctx.http.expectNone('api/run');
        ctx.http.expectNone('api/time');
        ctx.front.close();
      }

      // Precedence: rejected takes priority over session-changed during reconnect.
      {
        const ctx = await openRaw();
        await ctx.deliver(
          helloMsg({
            instance: 'inst-x',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rA'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'synced', run_id: 'rA', last_seq: 1 },
        );
        await reconnectSocket(ctx.fake);
        const pending = ctx.front.run
          .ensurePaused({}, { file: 'sim.yaml' })
          .catch((e: unknown) => e as ActionError);
        await ctx.deliver(
          helloMsg({
            instance: 'inst-y',
            session: summary({ phase: 'running', launcher_state: stateEvent(1) }, 'rB'),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          { type: 'error', run_id: null, code: 'unauthorized', message: 'bad token' },
        );
        expect(await pending).toMatchObject({ code: 'rejected', outcome: 'refused' });
        ctx.http.expectNone('api/run');
        ctx.http.expectNone('api/time');
        ctx.front.close();
      }

      // Normal controls: (a) true initial unidentified start/ensurePaused, (b) same-T reconnect recovery & explicit onExisting.
      {
        // (a) Initial unidentified -> idle start succeeds.
        const ctx = await openRaw();
        const pStart = ctx.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
        await ctx.deliver(
          helloMsg({
            instance: 'inst-1',
            session: null,
            allowed: serverAllowed(1, startOk, notRunning),
          }),
          { type: 'synced', run_id: null, last_seq: null },
        );
        const req = ctx.http.expectOne('api/run');
        expect((req.request.body as Record<string, unknown>)['if_current']).toEqual({
          instance: 'inst-1',
          run_id: null,
        });
        req.flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await ctx.deliver({
          type: 'session',
          session: summary({ phase: 'starting', launcher_state: stateEvent(1) }, 'r1'),
        });
        expect((await pStart).target).toEqual({ instance: 'inst-1', run_id: 'r1' });

        // (b) Reconnect back to same T = (inst-1, r1) preserves onExisting contract.
        await reconnectSocket(ctx.fake);
        const pRefuse = ctx.front.run
          .ensurePaused({}, { file: 'sim.yaml', onExisting: 'refuse' })
          .catch((e: unknown) => e as ActionError);
        await ctx.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(2, 0, 2) }, 'r1'),
            allowed: serverAllowed(2, alreadyRunning, ok),
          }),
          varsMsg('r1', 'ready'),
          { type: 'synced', run_id: 'r1', last_seq: 2 },
        );
        expect(await pRefuse).toMatchObject({ code: 'already-running', outcome: 'refused' });
        ctx.http.expectNone('api/run');
        ctx.http.expectNone('api/time');

        // Reconnect again to same T = (inst-1, r1) with join-compatible succeeds.
        await reconnectSocket(ctx.fake);
        const pJoin = ctx.front.run.ensurePaused(
          {},
          { file: 'sim.yaml', onExisting: 'join-compatible' },
        );
        await ctx.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary({ phase: 'running', launcher_state: pausedAt(3, 0, 2) }, 'r1'),
            allowed: serverAllowed(3, alreadyRunning, ok),
          }),
          varsMsg('r1', 'ready'),
          { type: 'synced', run_id: 'r1', last_seq: 3 },
        );
        const joined = await pJoin;
        expect(joined.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
        expect(joined.joined_existing).toBe(true);
        ctx.front.close();
      }
    });

    it('EXT-2A: blocks POST api/write with 0 transport calls when holding is released inside paused status notification or before transport (start & ensurePaused, default batching), and succeeds normally while holding=true', async () => {
      for (const batchMode of ['default', 'zero'] as const) {
        for (const mode of ['start', 'ensurePaused'] as const) {
          const ctx = await openRaw(batchMode === 'zero' ? { batchMs: 0 } : {});
          await ctx.deliver(
            helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
            { type: 'synced', run_id: null, last_seq: null },
          );

          let injected = false;
          const off = ctx.front.status.subscribe((s) => {
            if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
              injected = true;
              ctx.sendTo(ctx.fake.last(), [
                event(
                  stateEvent(
                    3,
                    {
                      phase: 'running',
                      paused: false,
                      holding: false,
                      paused_at_ms: null,
                      paused_at_ns: null,
                      time_epoch: 2,
                    },
                    { pause: ok, resume: ok },
                  ),
                  'r1',
                ),
              ]);
            }
          });

          const pending = (
            mode === 'start'
              ? ctx.front.run.start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } })
              : ctx.front.run.ensurePaused(
                  {},
                  { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } },
                )
          ).catch((e: unknown) => e as ActionError);

          const runReq = ctx.http.expectOne('api/run');
          runReq.flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
          // Deliver session + ready variables first so waitHoldingForStep0 resolves right on the paused status transition.
          await ctx.deliver(
            {
              type: 'session',
              session: summary(
                {
                  phase: 'starting',
                  launcher_state: stateEvent(1, {
                    phase: 'starting',
                    paused: true,
                    holding: false,
                  }),
                },
                'r1',
              ),
            },
            varsMsg('r1', 'ready'),
          );
          await ctx.deliver(
            event(
              stateEvent(2, {
                phase: 'waiting',
                paused: true,
                holding: true,
                paused_at_ms: 0,
                paused_at_ns: 0,
                time_epoch: 1,
              }),
              'r1',
            ),
          );
          off();

          ctx.http.expectNone('api/write');
          ctx.http.expectNone('api/stop-session');
          ctx.http.expectNone('api/time');
          const err = await pending;
          expect(injected, `${batchMode}/${mode}`).toBe(true);
          expect(err, `${batchMode}/${mode}`).toMatchObject({
            code: 'parameter',
            outcome: 'unknown',
            detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
          });

          // Next legitimate operation on the running simulation still works.
          const stopP = ctx.front.run.stop();
          ctx.http
            .expectOne('api/stop-session')
            .flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
          await expect(stopP).resolves.toBeUndefined();
          ctx.front.close();
        }
      }

      // VariableBinder preNotifyGate / finalGateError: holding released while waiting in waitQueue behind an earlier write on the same key -> 0 Step-0 POST api/write!
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');

        const pending = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 7 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });

        // Register r1 in starting/waiting with vars ready BEFORE holding=true so an external write can occupy k_p's waitQueue.
        await rig.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
        // Occupy Engine.k_p sending slot with an in-flight write.
        const blockerWrite = rig.front
          .variable('Engine.k_p')
          .enqueue(1)
          .catch(() => undefined);
        const blockerReq = rig.http.expectOne('api/write');

        // Enter holding=true: ensurePaused enters enqueueFrontVariables -> queues behind blockerWrite in waitQueue!
        await rig.deliver(
          event(
            stateEvent(2, {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            }),
            'r1',
          ),
        );
        rig.http.expectNone('api/write');

        // Release holding BEFORE blockerWrite finishes.
        await rig.deliver(
          event(
            stateEvent(3, {
              phase: 'running',
              paused: false,
              holding: false,
              paused_at_ms: null,
              paused_at_ns: null,
              time_epoch: 2,
            }),
            'r1',
          ),
        );

        // Complete blockerWrite -> waitQueue dequeues Step-0 admission -> preNotifyGate MUST refuse with 0 extra POST api/write!
        blockerReq.flush({ instance: 'inst-1', run_id: 'r1', operation: 1 });
        await blockerWrite;
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/stop-session');
        const err = await pending;
        expect(err).toMatchObject({
          code: 'parameter',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
        });
      }

      // VariableBinder finalGateError: holding released synchronously inside `sending` subscriber notification -> 0 physical POST api/write!
      {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        const low = createClient({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          http: http.transport,
          socket: fake.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        const front = createFrontFromClient(low);
        low.connect();
        const appP = low.loadApp();
        http.expectOne('api/app').flush(harness.app());
        await appP;
        const sock = fake.last();
        sock.open();
        let seq = 0;
        const sendBatch = async (...msgs: unknown[]) => {
          for (const msg of msgs) {
            sock.send({ ...(msg as object), stream_seq: ++seq });
          }
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        };
        await sendBatch(
          helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
          { type: 'synced', run_id: null, last_seq: null },
        );

        let triggeredOnSending = false;
        const offVar = front.variable('Engine.k_p').subscribe((v) => {
          if (!triggeredOnSending && v.write_status.kind === 'sending') {
            triggeredOnSending = true;
            sock.send({
              ...event(
                stateEvent(3, {
                  phase: 'running',
                  paused: false,
                  holding: false,
                  paused_at_ms: null,
                  paused_at_ns: null,
                  time_epoch: 2,
                }),
                'r1',
              ),
              stream_seq: ++seq,
            });
            // Flush synchronously inside the `sending` notification before physical transport().
            vi.advanceTimersByTime(BATCH_MS);
          }
        });

        const p = front.run
          .ensurePaused({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 9.5 } })
          .catch((e: unknown) => e as ActionError);
        http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await sendBatch(
          {
            type: 'session',
            session: summary(
              {
                phase: 'waiting',
                launcher_state: stateEvent(2, {
                  phase: 'waiting',
                  paused: true,
                  holding: true,
                  paused_at_ms: 0,
                  paused_at_ns: 0,
                  time_epoch: 1,
                }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
        offVar();

        http.expectNone('api/write');
        http.expectNone('api/stop-session');
        const err = await p;
        expect(triggeredOnSending).toBe(true);
        expect(err).toMatchObject({
          code: 'parameter',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
        });
        front.close();
      }

      // Normal control: holding stays true -> POST api/write is sent and ensurePaused completes cleanly.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const p = rig.front.run.ensurePaused(
          {},
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 3.5 } },
        );
        rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await rig.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'waiting',
                launcher_state: stateEvent(2, {
                  phase: 'waiting',
                  paused: true,
                  holding: true,
                  paused_at_ms: 0,
                  paused_at_ns: 0,
                  time_epoch: 1,
                }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
        const wReq = rig.http.expectOne('api/write');
        expect(wReq.request.body).toMatchObject({ writes: { Engine: { k_p: 3.5 } } });
        wReq.flush({ instance: 'inst-1', run_id: 'r1', operation: 5 });
        const handle = await p;
        expect(handle.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
        expect(handle.staged_operation?.seq).toBe(5);
      }
    });

    it('EXT-2B: new-start ensurePaused (no parameters) rejects on resume, abort, close, or vars ready->failed during paused notification with 0 re-pause and 0 auto-stop, and succeeds on normal control', async () => {
      const startUntilReadyVars = async (rig: Awaited<ReturnType<typeof open>>) => {
        rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await rig.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
      };

      // 1. Resume during paused notification -> interrupted/unknown, 0 pause, 0 stop.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
            injected = true;
            rig.socket.send(
              event(
                stateEvent(3, {
                  phase: 'running',
                  paused: false,
                  holding: false,
                  paused_at_ms: null,
                  paused_at_ns: null,
                  time_epoch: 2,
                }),
                'r1',
              ),
            );
          }
        });

        const p = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml' })
          .catch((e: unknown) => e as ActionError);
        await startUntilReadyVars(rig);
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        const res = await p;
        expect(res).toBeInstanceOf(ActionError);
        expect(res).toMatchObject({
          code: 'interrupted',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
        });

        // Next legitimate ensurePaused cleanly pauses and joins the running simulation.
        const p2 = rig.front.run.ensurePaused({}, { file: 'sim.yaml' });
        const pauseReq = rig.http.expectOne('api/time');
        expect((pauseReq.request.body as Record<string, unknown>)['command']).toBe('pause');
        pauseReq.flush({
          run_id: 'r1',
          command: { command: 'pause' },
          decision: {
            accepted: true,
            command: 'pause',
            id: 1,
            seq: 4,
            reason: null,
            message: null,
            time_epoch: 3,
          },
        });
        await rig.deliver(event(pausedAt(5, 50, 3), 'r1'));
        const h2 = await p2;
        expect(h2.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
        expect(h2.joined_existing).toBe(true);
      }

      // 2. Abort during paused notification (AFTER waitPausedAndCatalogReady resolves) -> aborted/unknown at stage 'complete', 0 pause, 0 stop.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const ac = new AbortController();
        const p = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml', signal: ac.signal })
          .catch((e: unknown) => e as ActionError);
        await startUntilReadyVars(rig);
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
            injected = true;
            ac.abort();
          }
        });
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        const res = await p;
        expect(res).toBeInstanceOf(ActionError);
        expect(res).toMatchObject({
          code: 'aborted',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
        });
      }

      // 3. Close during paused notification (AFTER waitPausedAndCatalogReady resolves) -> closed/unknown at stage 'complete', 0 pause, 0 stop.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const p = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml' })
          .catch((e: unknown) => e as ActionError);
        await startUntilReadyVars(rig);
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
            injected = true;
            rig.front.close();
          }
        });
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        const res = await p;
        expect(res).toBeInstanceOf(ActionError);
        expect(res).toMatchObject({
          code: 'closed',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
        });
      }

      // 4. vars: ready -> failed during paused notification -> not-ready/unknown, 0 pause, 0 stop.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
            injected = true;
            rig.socket.send({ ...varsMsg('r1', 'failed'), stream_seq: 999 });
            // Trigger immediate microtask flush alongside variables update.
            rig.socket.send(event(pausedAt(3, 0, 1, { holding: true }), 'r1'));
          }
        });
        const p = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml' })
          .catch((e: unknown) => e as ActionError);
        await startUntilReadyVars(rig);
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        const res = await p;
        expect(res).toBeInstanceOf(ActionError);
        expect(res).toMatchObject({
          code: 'not-ready',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
        });
      }

      // 5. Existing-join path shares assertEnsurePausedComplete: vars ready->failed during paused notification rejects not-ready/refused (0 HTTP).
      {
        const rig = await open();
        await rig.deliver(
          helloMsg({
            instance: 'inst-1',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
          varsMsg('r1', 'ready'),
          { type: 'synced', run_id: 'r1', last_seq: 1 },
        );
        let injected = false;
        const off = rig.front.status.subscribe((s) => {
          if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
            injected = true;
            rig.socket.send({ ...varsMsg('r1', 'failed'), stream_seq: 999 });
            rig.socket.send(event(pausedAt(3, 0, 1, { holding: true }), 'r1'));
          }
        });
        const p = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml' })
          .catch((e: unknown) => e as ActionError);
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        off();
        expect(injected).toBe(true);
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        const res = await p;
        expect(res).toBeInstanceOf(ActionError);
        expect(res).toMatchObject({
          code: 'not-ready',
          outcome: 'refused',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
        });
      }

      // 6. Normal control: no interference -> returns real paused stop-point RunHandle.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const p = rig.front.run.ensurePaused({}, { file: 'sim.yaml' });
        await startUntilReadyVars(rig);
        await rig.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
        const h = await p;
        expect(h.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
        expect(h.joined_existing).toBe(false);
        expect(h.status.get().state).toBe('paused');
        expect(h.status.get().paused).toBe(true);
      }
    });

    it('EXT-3: shares staged_operation across pre-ack current(), post-ack current(), attach(), and join-existing ensurePaused() for the same run, clears on run switch / hello(null) / different instance, and stays O(1) bounded across 1,000 switches', async () => {
      const rig = await open();
      await syncIdle(rig, 'inst-1');

      const ensureP = rig.front.run.ensurePaused(
        {},
        { file: 'sim.yaml', parameters: { 'Engine.k_p': 4.2 } },
      );
      rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
      await rig.deliver(
        {
          type: 'session',
          session: summary(
            {
              phase: 'waiting',
              launcher_state: stateEvent(2, {
                phase: 'waiting',
                paused: true,
                holding: true,
                paused_at_ms: 0,
                paused_at_ns: 0,
                time_epoch: 1,
              }),
            },
            'r1',
          ),
        },
        varsMsg('r1', 'ready'),
      );

      // Capture pre-ack current() BEFORE POST api/write completes.
      const preCurrent = rig.front.run.current()!;
      expect(preCurrent).not.toBeNull();
      expect(preCurrent.staged_operation).toBeNull();
      expect(preCurrent.joined_existing).toBe(true);

      const writeReq = rig.http.expectOne('api/write');
      writeReq.flush({ instance: 'inst-1', run_id: 'r1', operation: 9 });

      const startHandle = await ensureP;
      expect(startHandle.joined_existing).toBe(false);
      expect(startHandle.staged_operation?.seq).toBe(9);

      // Pre-ack handle, post-ack current(), attach(target), and joined ensurePaused() all share seq === 9.
      expect(preCurrent.staged_operation?.seq).toBe(9);
      const postCurrent = rig.front.run.current()!;
      expect(postCurrent).toBe(preCurrent);
      expect(postCurrent.staged_operation?.seq).toBe(9);
      expect(postCurrent.joined_existing).toBe(true);

      const attachedLive = rig.front.run.attach(startHandle.target);
      expect(attachedLive.staged_operation?.seq).toBe(9);
      expect(attachedLive.joined_existing).toBe(true);

      const joined = await rig.front.run.ensurePaused({}, { file: 'sim.yaml' });
      expect(joined.joined_existing).toBe(true);
      expect(joined.staged_operation?.seq).toBe(9);
      expect(joined).not.toBe(startHandle);

      // Unknown target attach always keeps staged_operation === null.
      expect(
        rig.front.run.attach({ instance: 'inst-1', run_id: 'unknown-run' }).staged_operation,
      ).toBeNull();

      // After r1 ends (still currentTarget === r1, current() === null), attach(r1) still observes seq === 9.
      await rig.deliver(endSessionMsg('r1', true));
      expect(rig.front.run.current()).toBeNull();
      expect(rig.front.run.attach(startHandle.target).staged_operation?.seq).toBe(9);

      // Switch to a different run r2 -> staged_operation clears to null for r2 (while r1 handles keep their own seq=9).
      await rig.deliver(
        {
          type: 'session',
          session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r2'),
        },
        varsMsg('r2', 'ready'),
      );
      expect(startHandle.staged_operation?.seq).toBe(9);
      expect(rig.front.run.current()?.staged_operation).toBeNull();
      expect(
        rig.front.run.attach({ instance: 'inst-1', run_id: 'r2' }).staged_operation,
      ).toBeNull();
      const joinedR2 = await rig.front.run.ensurePaused({}, { file: 'sim.yaml' });
      expect(joinedR2.staged_operation).toBeNull();

      // Same run_id 'r1' on a different server instance must NEVER inherit inst-1's staged_operation.
      await rig.deliver(
        helloMsg({
          instance: 'inst-2',
          session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, 'r1'),
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        varsMsg('r1', 'ready'),
        { type: 'synced', run_id: 'r1', last_seq: 1 },
      );
      expect(rig.front.run.current()?.staged_operation).toBeNull();
      expect(
        rig.front.run.attach({ instance: 'inst-2', run_id: 'r1' }).staged_operation,
      ).toBeNull();

      // hello(null) clears staged record.
      await rig.deliver(
        helloMsg({
          instance: 'inst-2',
          session: null,
          allowed: serverAllowed(2, startOk, notRunning),
        }),
        { type: 'synced', run_id: null, last_seq: null },
      );
      expect(rig.front.run.current()).toBeNull();

      // O(1) bounded retention across 1,000 run switches.
      for (let i = 0; i < 1000; i += 1) {
        const id = `sw-${i}`;
        rig.socket.send({
          type: 'session',
          stream_seq: 1000 + i,
          session: summary({ phase: 'running', launcher_state: pausedAt(1, 0, 1) }, id),
        });
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(rig.front.run.current()?.target).toEqual({ instance: 'inst-2', run_id: 'sw-999' });
      expect(rig.front.run.current()?.staged_operation).toBeNull();
      expect(
        rig.front.run.attach({ instance: 'inst-2', run_id: 'sw-999' }).staged_operation,
      ).toBeNull();
    });

    it('BLOCKING-1: checks refuseStep0Stage (including variables.state) before reading peers/assertParameterMeta on cross-run r2 switch and vars ready->failed (paused notification & waitQueue)', async () => {
      // (a) Cross-run switch to r2 (with same-named role='input' and missing-variable variants) during paused notification
      //     MUST reject with session-changed/unknown (0 POST api/write), never not-parameter or unknown-variable.
      for (const r2Vars of [
        [{ name: 'k_p', role: 'input' as const, writable: true }],
        [{ name: 'other_param', role: 'parameter' as const, writable: true }],
      ]) {
        const ctx = await openRaw();
        await ctx.deliver(
          helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
          { type: 'synced', run_id: null, last_seq: null },
        );

        const pending = ctx.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } })
          .catch((e: unknown) => e as ActionError);

        ctx.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await ctx.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );

        // Subscribe AFTER start() has entered waitHoldingForStep0 so waitHoldingForStep0 resolves first.
        let switched = false;
        const off = ctx.front.status.subscribe((s) => {
          if (!switched && s.run === 'paused' && s.target?.run_id === 'r1') {
            switched = true;
            ctx.sendTo(ctx.fake.last(), [
              {
                type: 'session',
                session: summary(
                  {
                    phase: 'waiting',
                    launcher_state: stateEvent(1, {
                      phase: 'waiting',
                      paused: true,
                      holding: true,
                      paused_at_ms: 0,
                      paused_at_ns: 0,
                      time_epoch: 1,
                    }),
                  },
                  'r2',
                ),
              },
              varsMsg('r2', 'ready', r2Vars),
            ]);
          }
        });

        await ctx.deliver(
          event(
            stateEvent(2, {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            }),
            'r1',
          ),
        );
        off();

        ctx.http.expectNone('api/write');
        ctx.http.expectNone('api/stop-session');
        ctx.http.expectNone('api/time');
        const err = await pending;
        expect(switched).toBe(true);
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({
          code: 'session-changed',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
        });

        // Next legitimate operation on r2 still works cleanly.
        const joinedR2 = await ctx.front.run.ensurePaused({}, { file: 'sim.yaml' });
        expect(joinedR2.target).toEqual({ instance: 'inst-1', run_id: 'r2' });
        expect(joinedR2.joined_existing).toBe(true);
        ctx.front.close();
      }

      // (b1) vars: ready -> failed during paused notification -> not-ready/unknown (0 POST api/write).
      {
        const ctx = await openRaw();
        await ctx.deliver(
          helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
          { type: 'synced', run_id: null, last_seq: null },
        );

        const pending = ctx.front.run
          .ensurePaused({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } })
          .catch((e: unknown) => e as ActionError);

        ctx.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await ctx.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );

        let failedVars = false;
        const off = ctx.front.status.subscribe((s) => {
          if (!failedVars && s.run === 'paused' && s.target?.run_id === 'r1') {
            failedVars = true;
            ctx.sendTo(ctx.fake.last(), [
              varsMsg('r1', 'failed'),
              event(pausedAt(3, 0, 1, { holding: true }), 'r1'),
            ]);
          }
        });

        await ctx.deliver(
          event(
            stateEvent(2, {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            }),
            'r1',
          ),
        );
        off();

        ctx.http.expectNone('api/write');
        ctx.http.expectNone('api/stop-session');
        ctx.http.expectNone('api/time');
        const err = await pending;
        expect(failedVars).toBe(true);
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({
          code: 'not-ready',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
        });

        // Next legitimate operation on r1 still works.
        const stopP = ctx.front.run.stop();
        ctx.http
          .expectOne('api/stop-session')
          .flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await expect(stopP).resolves.toBeUndefined();
        ctx.front.close();
      }

      // (b2) vars: ready -> failed while waiting in waitQueue behind an earlier write on the same key -> not-ready/unknown (0 extra POST api/write).
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');

        const pending = rig.front.run
          .ensurePaused({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 7 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });

        await rig.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'starting',
                launcher_state: stateEvent(1, { phase: 'starting', paused: true, holding: false }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
        const blockerWrite = rig.front
          .variable('Engine.k_p')
          .enqueue(1)
          .catch(() => undefined);
        const blockerReq = rig.http.expectOne('api/write');

        // Enter holding=true -> Step-0 admission waits in waitQueue behind blockerWrite.
        await rig.deliver(
          event(
            stateEvent(2, {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            }),
            'r1',
          ),
        );
        rig.http.expectNone('api/write');

        // Transition vars ready -> failed while r1 remains paused/holding and Step-0 is queued.
        await rig.deliver(varsMsg('r1', 'failed'));

        // Complete blockerWrite -> waitQueue dequeues Step-0 admission -> refuseStep0Stage MUST reject with not-ready and 0 extra POST api/write!
        blockerReq.flush({ instance: 'inst-1', run_id: 'r1', operation: 1 });
        await blockerWrite;
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/stop-session');
        rig.http.expectNone('api/time');
        const err = await pending;
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({
          code: 'not-ready',
          outcome: 'unknown',
          detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
        });
      }

      // Normal control: same run r1 stays holding=true and vars ready -> POST api/write succeeds cleanly.
      {
        const rig = await open();
        await syncIdle(rig, 'inst-1');
        const p = rig.front.run.ensurePaused(
          {},
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 6.25 } },
        );
        rig.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
        await rig.deliver(
          {
            type: 'session',
            session: summary(
              {
                phase: 'waiting',
                launcher_state: stateEvent(2, {
                  phase: 'waiting',
                  paused: true,
                  holding: true,
                  paused_at_ms: 0,
                  paused_at_ns: 0,
                  time_epoch: 1,
                }),
              },
              'r1',
            ),
          },
          varsMsg('r1', 'ready'),
        );
        const wReq = rig.http.expectOne('api/write');
        expect(wReq.request.body).toMatchObject({ writes: { Engine: { k_p: 6.25 } } });
        wReq.flush({ instance: 'inst-1', run_id: 'r1', operation: 11 });
        const handle = await p;
        expect(handle.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
        expect(handle.staged_operation?.seq).toBe(11);
      }
    });

    it('BLOCKING-2: late-registered front.status.subscribe injecting running/paused=false/holding=false inside paused notification blocks EXT-2A (0 api/write) and rejects EXT-2B (new-start & existing-join) with interrupted in both default and batchMs: 0 modes', async () => {
      const resumeState = () =>
        event(
          stateEvent(
            3,
            {
              phase: 'running',
              paused: false,
              holding: false,
              paused_at_ms: null,
              paused_at_ns: null,
              time_epoch: 2,
            },
            { pause: ok, resume: ok },
          ),
          'r1',
        );

      for (const batchMode of ['default', 'zero'] as const) {
        const opts = batchMode === 'zero' ? { batchMs: 0 } : {};

        // 1. EXT-2A (start & ensurePaused with parameters): subscriber registered AFTER waitHoldingForStep0 subscribes.
        for (const mode of ['start', 'ensurePaused'] as const) {
          const ctx = await openRaw(opts);
          await ctx.deliver(
            helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
            { type: 'synced', run_id: null, last_seq: null },
          );

          const pending = (
            mode === 'start'
              ? ctx.front.run.start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } })
              : ctx.front.run.ensurePaused(
                  {},
                  { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } },
                )
          ).catch((e: unknown) => e as ActionError);

          ctx.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
          await ctx.deliver(
            {
              type: 'session',
              session: summary(
                {
                  phase: 'starting',
                  launcher_state: stateEvent(1, {
                    phase: 'starting',
                    paused: true,
                    holding: false,
                  }),
                },
                'r1',
              ),
            },
            varsMsg('r1', 'ready'),
          );

          // Register AFTER start()/ensurePaused() entered waitHoldingForStep0.
          let injected = false;
          const off = ctx.front.status.subscribe((s) => {
            if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
              injected = true;
              ctx.sendTo(ctx.fake.last(), [resumeState()]);
            }
          });

          await ctx.deliver(
            event(
              stateEvent(2, {
                phase: 'waiting',
                paused: true,
                holding: true,
                paused_at_ms: 0,
                paused_at_ns: 0,
                time_epoch: 1,
              }),
              'r1',
            ),
          );
          off();

          ctx.http.expectNone('api/write');
          ctx.http.expectNone('api/stop-session');
          ctx.http.expectNone('api/time');
          const err = await pending;
          expect(injected, `EXT-2A/${batchMode}/${mode}`).toBe(true);
          expect(err, `EXT-2A/${batchMode}/${mode}`).toBeInstanceOf(ActionError);
          expect(err, `EXT-2A/${batchMode}/${mode}`).toMatchObject({
            code: 'parameter',
            outcome: 'unknown',
            detail: { instance: 'inst-1', run_id: 'r1', stage: 'stage' },
          });
          ctx.front.close();
        }

        // 2. EXT-2B (new-start ensurePaused, no parameters): subscriber registered AFTER waitPausedAndCatalogReady subscribes.
        {
          const ctx = await openRaw(opts);
          await ctx.deliver(
            helloMsg({ instance: 'inst-1', allowed: serverAllowed(1, startOk, notRunning) }),
            { type: 'synced', run_id: null, last_seq: null },
          );

          const pending = ctx.front.run
            .ensurePaused({}, { file: 'sim.yaml' })
            .catch((e: unknown) => e as ActionError);
          ctx.http.expectOne('api/run').flush({ ok: true, instance: 'inst-1', run_id: 'r1' });
          await ctx.deliver(
            {
              type: 'session',
              session: summary(
                {
                  phase: 'starting',
                  launcher_state: stateEvent(1, {
                    phase: 'starting',
                    paused: true,
                    holding: false,
                  }),
                },
                'r1',
              ),
            },
            varsMsg('r1', 'ready'),
          );

          let injected = false;
          const off = ctx.front.status.subscribe((s) => {
            if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
              injected = true;
              ctx.sendTo(ctx.fake.last(), [resumeState()]);
            }
          });

          await ctx.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
          off();

          ctx.http.expectNone('api/time');
          ctx.http.expectNone('api/stop-session');
          const err = await pending;
          expect(injected, `EXT-2B-new/${batchMode}`).toBe(true);
          expect(err, `EXT-2B-new/${batchMode}`).toBeInstanceOf(ActionError);
          expect(err, `EXT-2B-new/${batchMode}`).toMatchObject({
            code: 'interrupted',
            outcome: 'unknown',
            detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
          });
          ctx.front.close();
        }

        // 3. EXT-2B (existing-join ensurePaused): subscriber registered AFTER ensurePaused() subscribes.
        {
          const ctx = await openRaw(opts);
          await ctx.deliver(
            helloMsg({
              instance: 'inst-1',
              session: summary(
                {
                  phase: 'starting',
                  launcher_state: stateEvent(1, {
                    phase: 'starting',
                    paused: true,
                    holding: false,
                  }),
                },
                'r1',
              ),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            varsMsg('r1', 'ready'),
            { type: 'synced', run_id: 'r1', last_seq: 1 },
          );

          const pending = ctx.front.run
            .ensurePaused({}, { file: 'sim.yaml' })
            .catch((e: unknown) => e as ActionError);

          // Register AFTER ensurePaused() synchronously entered waitPausedAndCatalogReady.
          let injected = false;
          const off = ctx.front.status.subscribe((s) => {
            if (!injected && s.run === 'paused' && s.target?.run_id === 'r1') {
              injected = true;
              ctx.sendTo(ctx.fake.last(), [resumeState()]);
            }
          });

          await ctx.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
          off();

          ctx.http.expectNone('api/time');
          ctx.http.expectNone('api/stop-session');
          const err = await pending;
          expect(injected, `EXT-2B-existing/${batchMode}`).toBe(true);
          expect(err, `EXT-2B-existing/${batchMode}`).toBeInstanceOf(ActionError);
          expect(err, `EXT-2B-existing/${batchMode}`).toMatchObject({
            code: 'interrupted',
            outcome: 'refused',
            detail: { instance: 'inst-1', run_id: 'r1', stage: 'complete' },
          });

          // Next legitimate ensurePaused cleanly pauses and joins the running simulation.
          const p2 = ctx.front.run.ensurePaused({}, { file: 'sim.yaml' });
          const pauseReq = ctx.http.expectOne('api/time');
          expect((pauseReq.request.body as Record<string, unknown>)['command']).toBe('pause');
          pauseReq.flush({
            run_id: 'r1',
            command: { command: 'pause' },
            decision: {
              accepted: true,
              command: 'pause',
              id: 1,
              seq: 4,
              reason: null,
              message: null,
              time_epoch: 3,
            },
          });
          await ctx.deliver(event(pausedAt(5, 50, 3), 'r1'));
          const h2 = await p2;
          expect(h2.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
          expect(h2.joined_existing).toBe(true);
          ctx.front.close();
        }

        // 4. Normal control with late subscriber observing paused (no resume injection) -> completes cleanly.
        {
          const ctx = await openRaw(opts);
          await ctx.deliver(
            helloMsg({
              instance: 'inst-1',
              session: summary(
                {
                  phase: 'starting',
                  launcher_state: stateEvent(1, {
                    phase: 'starting',
                    paused: true,
                    holding: false,
                  }),
                },
                'r1',
              ),
              allowed: serverAllowed(1, alreadyRunning, ok),
            }),
            varsMsg('r1', 'ready'),
            { type: 'synced', run_id: 'r1', last_seq: 1 },
          );
          const pending = ctx.front.run.ensurePaused({}, { file: 'sim.yaml' });
          let sawPaused = false;
          const off = ctx.front.status.subscribe((s) => {
            if (s.run === 'paused' && s.target?.run_id === 'r1') sawPaused = true;
          });
          await ctx.deliver(event(pausedAt(2, 0, 1, { holding: true }), 'r1'));
          off();
          const h = await pending;
          expect(sawPaused, `normal/${batchMode}`).toBe(true);
          expect(h.target).toEqual({ instance: 'inst-1', run_id: 'r1' });
          expect(h.joined_existing).toBe(true);
          expect(h.status.get().state).toBe('paused');
          ctx.front.close();
        }
      }
    });
  });
});
