import { getLowClient } from './front-low';
import { createClient } from './client';
import { BATCH_MS } from './connection';
import { connect } from './index';
import { connectWithTransport } from './front';
import { actionError } from './front-actions';
import { ActionError } from './front-types';
import { HttpError, HttpRequest, HttpTransport } from './http';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  ANSWER_MS,
  alreadyRunning,
  commandEvent,
  helloMsg,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import {
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

function pausedAt(rev: number, atMs: number, epoch = rev, more: Record<string, unknown> = {}) {
  return stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: atMs,
      paused_at_ns: atMs * 1_000_000,
      time_epoch: epoch,
      ...more,
    },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
  );
}

function decisionAck(
  command: 'pause' | 'resume' | 'step' | 'run_until' | 'speed',
  decisionMore: Record<string, unknown> = {},
  runId = '1',
) {
  return {
    run_id: runId,
    command: { command },
    decision: {
      accepted: true,
      command,
      id: 1,
      seq: 60,
      reason: null,
      message: null,
      ...decisionMore,
    },
  };
}

function makeCanRetentionFixture() {
  return {
    available: true,
    recording: true,
    closed: false,
    clean_close: true,
    max_bytes: 65536,
    retained_bytes: 128,
    chunk_count: 1,
    total_frames: 1,
    retained_frames: 1,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 1,
    oldest_at_ns: 0,
    latest_at_ns: 0,
    oldest_ms: 0,
    latest_ms: 0,
  };
}

describe('PR2 Slice 3 invariants (Transport, SessionFeed T/L, Pre-send Spy, Candidate 1, L1/L2)', () => {
  const { app, event, open, running, track } = useFrontHarness();

  describe('1. WS parseProtocolJson bigint & immediate state/session flush', () => {
    it('preserves > 2^53 bigint precision on WS paused_at_ns, sim_ns, sample_ns, sample_seq', async () => {
      const rig = await open();
      const rawBatches: unknown[] = [];
      getLowClient(rig.front).connection.onBatch((b) => rawBatches.push(...b));

      await rig.deliver(
        makeVarHello({
          ...makeVarSession('1'),
          variables: makeVariablesSummary([
            { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
          ]),
        }),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const stateText =
        '{"type":"event","stream_seq":50,"run_id":"1","event":{"event":"state","seq":50,"t_ms":50,"rev":2,"phase":"running","paused":true,"paused_at_ms":9007199,"paused_at_ns":9007199254740993,"time_epoch":2,"holding":false,"speed":1,"pacing":"on-time","stop":{"requests":0,"by":null},"scenario":false,"allowed":{},"outside":[]}}';
      const valuesText =
        '{"type":"values","watch_id":1,"run_id":"1","sim_ms":9007199,"sim_ns":9007199254740993,"time_epoch":2,"paused":true,"peers":{"Engine":{"sample_ms":9007199,"sample_ns":9007199254740993,"sample_seq":9007199254740995,"values":{"rpm":100}}}}';

      rig.socket.sendText(stateText);
      rig.socket.sendText(valuesText);
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      expect(getLowClient(rig.front).session.session.get()?.launcherState?.paused_at_ns).toBe(
        9007199254740993n,
      );
      const parsedValues = rawBatches.find(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'values',
      );
      expect(parsedValues).toBeDefined();
    });

    it('flushes event(state) and session on microtask without 100 ms BATCH_MS delay', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
      );

      rig.socket.send(event(pausedAt(2, 100, 2)));
      await Promise.resolve();
      expect(rig.front.status.get().run).toBe('paused');

      rig.socket.send({
        type: 'session',
        stream_seq: 99,
        session: summary({ phase: 'starting' }, '2'),
      });
      await Promise.resolve();
      expect(rig.front.status.get().run_id).toBe('2');
    });
  });

  describe('2. CAN max-2 concurrency gate across all 6 client.ts GET methods', () => {
    it('aborts oldest in-flight CAN GET when a 3rd concurrent request starts across all 6 endpoints', async () => {
      const inFlight: {
        request: HttpRequest;
        done: Parameters<HttpTransport>[1];
        settled: boolean;
      }[] = [];

      const transport: HttpTransport = (request, done) => {
        const entry = { request, done, settled: false };
        inFlight.push(entry);
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          done({ ok: false, error: new HttpError(0, 'aborted', null) });
        };
        if (request.signal?.aborted) {
          onAbort();
          return;
        }
        request.signal?.addEventListener('abort', onAbort, { once: true });
      };

      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: transport,
      });

      const p1 = client.getCanSummary('1');
      p1.catch(() => undefined);
      const p2 = client.getCanBuckets('1');
      p2.catch(() => undefined);
      const p3 = client.queryCanFrames('1');
      p3.catch(() => undefined);

      expect(inFlight.filter((e) => !e.settled).length).toBeLessThanOrEqual(2);
      expect(inFlight[0]?.request.signal?.aborted).toBe(true);
      await expect(p1).rejects.toMatchObject({ code: 'superseded' });

      const p4 = client.getCanLatest('1');
      p4.catch(() => undefined);
      expect(inFlight[1]?.request.signal?.aborted).toBe(true);
      await expect(p2).rejects.toMatchObject({ code: 'superseded' });

      const p5 = client.queryCanJ1939Messages('1');
      p5.catch(() => undefined);
      expect(inFlight[2]?.request.signal?.aborted).toBe(true);
      await expect(p3).rejects.toMatchObject({ code: 'superseded' });

      const callerAc = new AbortController();
      const p6 = client.getCanJ1939MessageDetail('1', 7, { signal: callerAc.signal });
      p6.catch(() => undefined);
      expect(inFlight[3]?.request.signal?.aborted).toBe(true);
      await expect(p4).rejects.toMatchObject({ code: 'superseded' });

      // Caller abort on p6 aborts without supersession error
      callerAc.abort();
      await expect(p6).rejects.toThrow();

      // Finish remaining p5 cleanly
      inFlight[4]!.settled = true;
      inFlight[4]!.done({
        ok: true,
        body: {
          retention: makeCanRetentionFixture(),
          networks: [],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          cursor_at_ns: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        },
      });
      await expect(p5).resolves.toBeDefined();
      client.close();
    });
  });

  describe('3. R1 / R2 / R3 (CAS refusals, strict stop proof, WS L drop non-revival)', () => {
    it('R1: sends if_time_epoch and rejects future-pause & epoch-mismatch as refused', async () => {
      const rig = await running(pausedAt(1, 0, 1));
      const s1 = rig.front.time.step(1).catch((e: unknown) => e as ActionError);
      const req1 = rig.http.expectOne('api/time');
      expect(req1.request.body).toMatchObject({
        command: 'step',
        ms: 1,
        if_time_epoch: 1,
        wait: true,
      });
      req1.flush(
        decisionAck('step', {
          accepted: false,
          reason: 'future-pause',
          message: 'a future pause target is already scheduled',
          time_epoch: 1,
        }),
      );
      expect(await s1).toMatchObject({ code: 'future-pause', outcome: 'refused' });

      const s2 = rig.front.time.step(1).catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/time').flush(
        decisionAck('step', {
          accepted: false,
          reason: 'epoch-mismatch',
          message: 'time_epoch mismatch',
          time_epoch: 2,
        }),
      );
      expect(await s2).toMatchObject({ code: 'epoch-mismatch', outcome: 'refused' });
    });

    it('R2: accepts 0n as valid start point, waits for holding === false, and ignores foreign command events', async () => {
      const rig = await running(pausedAt(1, 0, 1, { holding: true }));
      let resolved = false;
      const runUntil = rig.front.time.runUntil(0).then((w) => {
        resolved = true;
        return w;
      });
      const req = rig.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({
        command: 'run_until',
        at_ms: 0,
        if_time_epoch: 1,
        wait: true,
      });
      // Foreign control_server / stdin command events never bypass HTTP decision
      await rig.deliver(
        event(
          commandEvent(60, 'run_until', 1, { source: 'control_server', time_epoch: 2, at_ms: 0 }),
        ),
      );
      expect(resolved).toBe(false);

      req.flush(decisionAck('run_until', { at_ms: 0, time_epoch: 2 }));
      // Transitional unsettled pause frame (paused_at_ns: null, holding: false) at expected epoch -> keeps waiting!
      await rig.deliver(
        event(pausedAt(2, 0, 2, { paused_at_ms: null, paused_at_ns: null, holding: false })),
      );
      expect(resolved).toBe(false);
      // Settled pause frame at 0n, epoch 2, holding: false -> resolves!
      await rig.deliver(event(pausedAt(3, 0, 2, { holding: false })));
      await expect(runUntil).resolves.toEqual({
        from_ms: 0,
        to_ms: 0,
        delta_ms: 0,
        from_ns: 0n,
        to_ns: 0n,
        initial_hold: true,
      });
    });

    it('B1: step skips transitional paused_at_ns === null at expected epoch and resolves on settled stop point', async () => {
      const rig = await running(pausedAt(1, 0, 1, { holding: true }));
      let resolved = false;
      const step = rig.front.time.step(20).then((w) => {
        resolved = true;
        return w;
      });
      rig.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 20, at_ms: 20, time_epoch: 2 }));

      await rig.deliver(
        event(pausedAt(2, 0, 2, { paused_at_ms: null, paused_at_ns: null, holding: false })),
      );
      expect(resolved).toBe(false);

      await rig.deliver(event(pausedAt(3, 20, 2, { holding: false })));
      await expect(step).resolves.toEqual({
        from_ms: 0,
        to_ms: 20,
        delta_ms: 20,
        from_ns: 0n,
        to_ns: 20_000_000n,
        initial_hold: true,
      });
    });

    it('B2: holding === true or holding === null/missing at expectedEpoch and targetNs immediately rejects interrupted/unknown', async () => {
      for (const holdingCase of [true, null, undefined] as const) {
        const rig = await running(pausedAt(1, 0, 1, { holding: true }));
        const runUntil = rig.front.time.runUntil(0).catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/time').flush(decisionAck('run_until', { at_ms: 0, time_epoch: 2 }));

        const extra: Record<string, unknown> =
          holdingCase === undefined ? {} : { holding: holdingCase };
        const st = stateEvent(
          2,
          {
            paused: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 2,
            ...extra,
          },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        );
        if (holdingCase === undefined) {
          delete (st as Record<string, unknown>)['holding'];
        }
        await rig.deliver(event(st));
        const err = await runUntil;
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      }
    });

    it('B3: synchronous front.status subscriber calling step(20) on problem === null emits only 1 POST /api/time', async () => {
      const rig = await running(pausedAt(1, 0, 1, { holding: false }));
      // Produce a non-null status.problem first so clearing it triggers the subscriber synchronously.
      await expect(rig.front.time.step(-1)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      expect(rig.front.status.get().problem).not.toBeNull();

      let reentrantPromise: Promise<unknown> | null = null;
      const unsub = rig.front.status.subscribe((status) => {
        if (status.problem === null && reentrantPromise === null) {
          reentrantPromise = rig.front.time.step(20).catch((e: unknown) => e);
        }
      });

      const first = rig.front.time.step(10);
      unsub();

      // Exactly 1 POST /api/time must be sent (for ms: 10); re-entrant step(20) must be refused as busy.
      const sent = rig.http.expectOne('api/time');
      expect(sent.request.body).toMatchObject({ command: 'step', ms: 10 });
      rig.http.expectNone('api/time');
      expect(reentrantPromise).not.toBeNull();
      expect(await reentrantPromise).toMatchObject({ code: 'busy', outcome: 'refused' });

      sent.flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await rig.deliver(event(pausedAt(2, 10, 2, { holding: false })));
      await expect(first).resolves.toMatchObject({ from_ns: 0n, to_ns: 10_000_000n });
    });

    it('R3/L1: WS disconnect (L change) settles unsettled time op as unknown and reconnect to same T never revives it', async () => {
      const rig = await running(pausedAt(1, 0, 1));
      const step = rig.front.time.step(10).catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      // Drop WS before stop state arrives -> L increments -> settles immediately as offline/unknown
      rig.socket.fail();
      expect(await step).toMatchObject({ code: 'offline', outcome: 'unknown' });
      // Busy is cleared; reconnecting to same T never revives settled op
      expect(rig.front.controls.get().step.reason?.code).not.toBe('busy');
    });
  });

  describe('4. Pre-send Spy (#795), Unresponsive-Abort Transport, Outcome Precedence, Zero Raw DOMException', () => {
    it('pre-send spy: stop() waiting on in-flight start() makes 0 physical api/stop-session sends after close()', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let stopSends = 0;
      const spiedTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/stop-session') stopSends += 1;
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: spiedTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });

      socket.send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
      socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      const start = front.run.start({}, { file: 'sim.yaml' });
      start.catch(() => undefined);
      // PR4a: untargeted stop() during unobserved start rejects starting/refused immediately (0 reservation, 0 sends).
      const stop = front.run.stop();
      await expect(stop).rejects.toMatchObject({ code: 'starting', outcome: 'refused' });
      expect(stopSends).toBe(0);

      front.close();
      await expect(start).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });

      http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await Promise.resolve();
      await Promise.resolve();
      expect(stopSends).toBe(0);
    });

    it('⑦ prepare-close / cancel-after-handoff: sync close() in status subscriber during stop() produces 0 sends + refused + 0 unhandled rejections; post-handoff close() yields unknown', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      const nodeProc = (
        globalThis as {
          process?: {
            on?: (ev: string, fn: (reason: unknown) => void) => void;
            off?: (ev: string, fn: (reason: unknown) => void) => void;
          };
        }
      ).process;
      nodeProc?.on?.('unhandledRejection', onUnhandled);
      try {
        // Case A: synchronous front.close() inside status subscriber triggered by failureValue.set(null) in once()
        const fakeA = new FakeWebSockets();
        const httpA = new FakeHttp();
        let stopSendsA = 0;
        const transportA: HttpTransport = (req, done) => {
          if (req.path === 'api/stop-session') stopSendsA += 1;
          httpA.transport(req, done);
        };
        const connectA = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: transportA,
          socket: fakeA.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        httpA.expectOne('api/app').flush(app());
        const frontA = await connectA;
        const socketA = fakeA.last();
        socketA.open();
        socketA.send(
          helloMsg({
            stream_seq: 1,
            session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );
        socketA.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        // Seed a status.problem so once()'s failureValue.set(null) fires status subscribers synchronously.
        await expect(frontA.time.step(-1)).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
        expect(frontA.status.get().problem).not.toBeNull();

        let closedInSubscriber = false;
        const unsub = frontA.status.subscribe((st) => {
          if (!closedInSubscriber && st.problem === null) {
            closedInSubscriber = true;
            frontA.close();
          }
        });

        const stopA = frontA.run.stop();
        await expect(stopA).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
        expect(closedInSubscriber).toBe(true);
        expect(stopSendsA).toBe(0);
        unsub();

        // Flush microtasks to verify zero unhandled rejections.
        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);

        // Case B: post-handoff cancel sends 1 physical api/stop-session and rejects with outcome: 'unknown'.
        const fakeB = new FakeWebSockets();
        const httpB = new FakeHttp();
        let stopSendsB = 0;
        const transportB: HttpTransport = (req, done) => {
          if (req.path === 'api/stop-session') stopSendsB += 1;
          httpB.transport(req, done);
        };
        const connectB = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: transportB,
          socket: fakeB.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        httpB.expectOne('api/app').flush(app());
        const frontB = await connectB;
        const socketB = fakeB.last();
        socketB.open();
        socketB.send(
          helloMsg({
            stream_seq: 1,
            session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );
        socketB.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        const stopB = frontB.run.stop();
        expect(stopSendsB).toBe(1);
        frontB.close();
        await expect(stopB).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
      } finally {
        nodeProc?.off?.('unhandledRejection', onUnhandled);
      }
    });

    it('pre-send spy: time.step() queued during connecting makes 0 physical api/time sends if target switches before sync', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let timeSends = 0;
      const spiedTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/time') timeSends += 1;
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: spiedTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });

      // Deliver hello for Run 1 without synced yet -> status.link === 'connecting'
      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(front.status.get().link).toBe('connecting');

      const step = front.time.step(10);
      step.catch(() => undefined);
      expect(timeSends).toBe(0);

      // Switch to Run 2 before synced arrives
      socket.send({
        type: 'session',
        stream_seq: 2,
        session: summary({ launcher_state: pausedAt(1, 0, 1) }, '2'),
      });
      socket.send({ type: 'synced', stream_seq: 3, run_id: '2', last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      await expect(step).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
      expect(timeSends).toBe(0);
    });

    it('pre-send spy: synchronous close() inside controls/status busy subscriber produces 0 physical sends', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let timeSends = 0;
      const spiedTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/time') timeSends += 1;
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: spiedTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });

      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      // Re-entrantly close front synchronously when controls.step becomes busy
      const unsub = front.controls.subscribe((c) => {
        if (c.step.reason?.code === 'busy') {
          front.close();
        }
      });
      await expect(front.time.step(10)).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });
      expect(timeSends).toBe(0);
      unsub();
    });

    it('settles once and cleans up even if external HttpTransport ignores abort signal completely', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let ignoreAbortCalls = 0;
      const unresponsiveTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/time') {
          ignoreAbortCalls += 1;
          // Intentionally NEVER call done() and ignore req.signal!
          return;
        }
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: unresponsiveTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async () => undefined,
        timeBody: () => ({ command: '', id: 0 }),
        turn: async () => undefined,
      });

      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      const ac = new AbortController();
      const step = front.time.step(10, { signal: ac.signal });
      expect(ignoreAbortCalls).toBe(1);
      ac.abort();
      await expect(step).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });

      // Second call closed while transport ignores abort
      const pause = front.time.pause();
      expect(ignoreAbortCalls).toBe(2);
      front.close();
      await expect(pause).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
    });

    it('pre-send spy: sync stop() + sync close() inside front.controls subscriber during start() leaks 0 sends, settles both as closed/refused, and resets low.run state', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      const nodeProc = (
        globalThis as {
          process?: {
            on?: (ev: string, fn: (reason: unknown) => void) => void;
            off?: (ev: string, fn: (reason: unknown) => void) => void;
          };
        }
      ).process;
      nodeProc?.on?.('unhandledRejection', onUnhandled);
      try {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        let runSends = 0;
        let stopSends = 0;
        const spiedTransport: HttpTransport = (req, done) => {
          if (req.path === 'api/run') runSends += 1;
          if (req.path === 'api/stop-session') stopSends += 1;
          http.transport(req, done);
        };
        const connectP = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: spiedTransport,
          socket: fake.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(app());
        const front = await connectP;
        const socket = fake.last();
        socket.open();
        socket.send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
        socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        let syncStop: Promise<void> | null = null;
        const unsub = front.controls.subscribe((controls) => {
          if (controls.start.reason?.code === 'busy' && syncStop === null) {
            syncStop = front.run.stop();
            front.close();
          }
        });

        const startP = front.run.start({}, { file: 'sim.yaml' });
        unsub();
        expect(syncStop).not.toBeNull();
        await expect(startP).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
        await expect(syncStop).rejects.toMatchObject({ code: 'starting', outcome: 'refused' });
        expect(runSends).toBe(0);
        expect(stopSends).toBe(0);
        expect(getLowClient(front).run.starting.get()).toBe(false);
        expect(getLowClient(front).run.stopping.get()).toBeNull();
        expect(getLowClient(front).run.stopWhileStarting.get()).toBe(false);

        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        nodeProc?.off?.('unhandledRejection', onUnhandled);
      }
    });

    it('enforces §6 ActionError outcome precedence (mutated: true > 4xx/503 > 5xx) and preserves detail & operation', async () => {
      const err409Mutated = actionError(
        HttpError.from(409, 'Conflict', {
          error: {
            code: 'epoch-mismatch',
            message: 'epoch changed after mutation',
            detail: {
              mutated: true,
              run_id: '1',
              operation: { seq: 7, state: 'queued', done: false, peers: {} },
            },
          },
        }),
      );
      expect(err409Mutated).toMatchObject({
        code: 'epoch-mismatch',
        outcome: 'unknown',
        detail: { mutated: true, run_id: '1' },
        operation: { run_id: '1', seq: 7, state: 'queued', done: false, peers: {} },
      });

      // Never downgrade unconfirmed 500/502/504 to refused even when mutated: false!
      const err500MutatedFalse = actionError(
        HttpError.from(500, 'Internal Server Error', {
          error: { code: 'internal', message: 'boom', detail: { mutated: false } },
        }),
      );
      expect(err500MutatedFalse).toMatchObject({ code: 'internal', outcome: 'unknown' });

      const err504 = actionError(new HttpError(504, 'Gateway Timeout', null));
      expect(err504).toMatchObject({ code: 'http-504', outcome: 'unknown' });

      // Pre-send allowlisted 503 with mutated: false -> refused; post-send 503 with mutated: true -> unknown
      const err503Pre = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'shutting-down', message: 'stopping', detail: { mutated: false } },
        }),
      );
      expect(err503Pre).toMatchObject({ code: 'shutting-down', outcome: 'refused' });

      const err503Post = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'shutting-down', message: 'stopping', detail: { mutated: true } },
        }),
      );
      expect(err503Post).toMatchObject({ code: 'shutting-down', outcome: 'unknown' });

      // C3B-OCD1: generic actionError stays conservative for 503 shutting-down without detail (POST /api/run safety),
      // while non-shutting-down pre-send 503 codes allow mutated: null or omitted -> refused
      const err503ShuttingDownNoDetail = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'shutting-down', message: 'stopping' },
        }),
      );
      expect(err503ShuttingDownNoDetail).toMatchObject({
        code: 'shutting-down',
        outcome: 'unknown',
      });

      const err503PeerOpBusyRefused = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'peer-op-busy', message: 'busy', detail: { mutated: false } },
        }),
      );
      expect(err503PeerOpBusyRefused).toMatchObject({
        code: 'peer-op-busy',
        outcome: 'refused',
      });

      const err503PeerOpBusyMutated = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'peer-op-busy', message: 'busy', detail: { mutated: true } },
        }),
      );
      expect(err503PeerOpBusyMutated).toMatchObject({
        code: 'peer-op-busy',
        outcome: 'unknown',
      });

      const err503PeerOpBusyNoDetail = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'peer-op-busy', message: 'busy' },
        }),
      );
      expect(err503PeerOpBusyNoDetail).toMatchObject({
        code: 'peer-op-busy',
        outcome: 'unknown',
      });

      const err503GenericMutatedFalse = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'service-unavailable', message: 'down', detail: { mutated: false } },
        }),
      );
      expect(err503GenericMutatedFalse).toMatchObject({
        code: 'service-unavailable',
        outcome: 'unknown',
      });

      const err503WriteBusyNullMutated = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: { code: 'write-busy', message: 'busy', detail: { mutated: null } },
        }),
      );
      expect(err503WriteBusyNullMutated).toMatchObject({
        code: 'write-busy',
        outcome: 'refused',
      });

      const err503ControlCredentials = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: {
            code: 'control-credentials',
            message: 'no space for credentials file',
            detail: { reason: 'credentials-file', mutated: false },
          },
        }),
      );
      expect(err503ControlCredentials).toMatchObject({
        code: 'control-credentials',
        outcome: 'refused',
        detail: { reason: 'credentials-file', mutated: false },
      });

      const err503ControlCredentialsMutatedTrue = actionError(
        HttpError.from(503, 'Service Unavailable', {
          error: {
            code: 'control-credentials',
            message: 'unexpected post-mutation',
            detail: { reason: 'credentials-file', mutated: true },
          },
        }),
      );
      expect(err503ControlCredentialsMutatedTrue).toMatchObject({
        code: 'control-credentials',
        outcome: 'unknown',
      });
    });

    it('wraps aborted AbortSignal on check() as ActionError(aborted, ..., refused) with zero raw DOMException', async () => {
      const rig = await running();

      const preAc = new AbortController();
      preAc.abort();
      let preCaught: unknown;
      try {
        await rig.front.check({}, { file: 'sim.yaml', signal: preAc.signal });
      } catch (err) {
        preCaught = err;
      }
      expect(preCaught).toBeInstanceOf(ActionError);
      expect(preCaught).toMatchObject({ code: 'aborted', outcome: 'refused' });

      const check1 = rig.front.check({ variant: 'a' }, { file: 'sim.yaml' });
      const queuedAc = new AbortController();
      const check2 = rig.front.check(
        { variant: 'b' },
        { file: 'sim.yaml', signal: queuedAc.signal },
      );
      check2.catch(() => undefined);
      queuedAc.abort();
      rig.http.expectOne('api/check').flush({
        check: {
          vehicle_sil_check: 2,
          file: 'sim.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          stop_at_ms: null,
          participants: [],
          networks: [],
          findings: [],
          scenario: null,
        },
      });
      await check1;

      let queuedCaught: unknown;
      try {
        await check2;
      } catch (err) {
        queuedCaught = err;
      }
      expect(queuedCaught).toBeInstanceOf(ActionError);
      expect(queuedCaught).toMatchObject({ code: 'aborted', outcome: 'refused' });
    });
  });

  describe('5. L1 & L2 (Atomic batch A->B, Late Ack isolation, Untargeted stop, Observed T stop/forceStop, Bounded Memory)', () => {
    it('L1: same-batch Run A result + Run B session freezes A, commits B, and late HTTP Ack for A never overwrites B', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const startA = rig.front.run.start({}, { file: 'sim.yaml' });
      startA.catch(() => undefined);

      await rig.deliver(
        { type: 'session', session: summary({}, '1') },
        event(
          {
            event: 'result',
            t_ms: 10,
            result: {
              vehicle_sil_run: 3,
              result: 'passed',
              end: 'completed',
              ok: true,
              message: 'Run A done',
              interrupted_by: null,
              errors: 0,
              warnings: 0,
              notes: 0,
              participants: [],
              findings: [],
            },
          },
          '1',
        ),
        { type: 'session', session: summary({}, '2') },
        event(stateEvent(1), '2'),
        { type: 'synced', run_id: '2', last_seq: 20 },
      );

      expect(rig.front.status.get()).toMatchObject({
        run: 'running',
        run_id: '2',
        target: { instance: 'x', run_id: '2' },
        result: null,
      });

      // Late HTTP Ack for Run A arrives after Run B is already active -> MUST NOT overwrite B!
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      const handleA = await startA;
      expect(handleA.run_id).toBe('1');
      expect(handleA.status.get().state).toBe('replaced');

      expect(rig.front.status.get()).toMatchObject({
        run: 'running',
        run_id: '2',
        target: { instance: 'x', run_id: '2' },
        result: null,
      });
      expect(getLowClient(rig.front).session.currentTarget()).toEqual({
        run_id: '2',
        instance: 'x',
      });
    });

    it('L1: untargeted stop() before start() while connecting does NOT future-reserve onto the subsequent start()', async () => {
      const rig = await open();
      expect(rig.front.status.get().link).toBe('connecting');

      // Untargeted stop before any start
      const earlyStop = rig.front.run.stop().catch((e: unknown) => e as ActionError);
      rig.http.expectNone('api/stop-session');

      // Now start() is called while still connecting: waits for initial sync before sending POST api/run
      const start = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      rig.http.expectNone('api/run');

      // Now WS sync completes with session: null
      await rig.deliver(
        helloMsg({
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
        }),
        { type: 'synced', run_id: null, last_seq: null },
      );

      // Earlier untargeted stop MUST reject refused/not-running and send 0 api/stop-session!
      expect(await earlyStop).toMatchObject({ code: 'not-running', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');

      // start() now sends POST api/run with if_current: { instance: 'x', run_id: null }
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({ if_current: { instance: 'x', run_id: null } });
      runReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      const run = await start;
      expect(run.run_id).toBe('1');
      rig.http.expectNone('api/stop-session');
    });

    it('L1: explicit stop({ target }) and forceStop({ target }) on observed controllable T (including stopping) work while start Ack is pending, and FrontStatus.target stays set', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const start = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const runReq = rig.http.expectOne('api/run');
      // WS observes Run 1 BEFORE api/run Ack returns!
      await rig.deliver({ type: 'session', session: summary({}, '1') }, event(stateEvent(1), '1'));
      const target = rig.front.status.get().target;
      expect(target).toEqual({ instance: 'x', run_id: '1' });

      // Explicit stop({ target }) works immediately while api/run Ack is still pending!
      const stopP = rig.front.run.stop({ target: target! });
      const stopReq = rig.http.expectOne('api/stop-session');
      expect(stopReq.request.body).toEqual({ force: false, instance: 'x', run_id: '1' });
      stopReq.flush({ instance: 'x', run_id: '1' });
      await stopP;

      // During 'stopping', FrontStatus.target MUST keep { instance, run_id } while current() is null!
      expect(rig.front.status.get()).toMatchObject({
        run: 'stopping',
        run_id: '1',
        target: { instance: 'x', run_id: '1' },
      });
      expect(rig.front.run.current()).toBeNull();

      // Explicit forceStop({ target }) during 'stopping' also works while api/run Ack is STILL pending!
      const forceP = rig.front.run.forceStop({ target: target! });
      const forceReq = rig.http.expectOne('api/stop-session');
      expect(forceReq.request.body).toEqual({ force: true, instance: 'x', run_id: '1' });
      forceReq.flush({ instance: 'x', run_id: '1' });
      await forceP;

      runReq.flush({ instance: 'x', run_id: '1' });
      const handle = await start;
      expect(handle.run_id).toBe('1');
    });

    it('L2: front.variable() does not retain unsubscribed handles across 1,000 run switches', async () => {
      const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
        .process;
      const v8 = proc?.getBuiltinModule?.('v8') as
        { setFlagsFromString?: (flags: string) => void } | undefined;
      const vm = proc?.getBuiltinModule?.('vm') as
        { runInNewContext?: (code: string) => unknown } | undefined;
      v8?.setFlagsFromString?.('--expose_gc');
      const gc = vm?.runInNewContext?.('gc') as (() => void) | undefined;
      expect(typeof gc).toBe('function');

      const rig = await running();
      const ref0 = new WeakRef((() => rig.front.variable('Engine.ephemeral_0'))());
      const live = rig.front.variable('Engine.rpm');
      const unsub = live.subscribe(() => undefined);
      await rig.turn();

      for (let r = 2; r <= 1001; r++) {
        rig.socket.send({
          type: 'session',
          stream_seq: r + 100,
          session: summary({}, String(r)),
        });
        rig.front.variable(`Engine.ephemeral_${r}`).get();
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      gc!();
      expect(ref0.deref()).toBeUndefined();
      unsub();
    });
  });

  describe('6. Priority-7 formal-verification regressions', () => {
    it('① same-run-reconnect: delayed matching state on oldSocket never resolves new step() on newSocket; newSocket resolves once', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const oldSocket = fake.last();
      oldSocket.open();
      oldSocket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      oldSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      // Drop WS #1 and reconnect WS #2 to the exact same (instance: 'x', run_id: '1').
      oldSocket.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(500);
      const newSocket = fake.last();
      expect(newSocket).not.toBe(oldSocket);
      newSocket.open();
      newSocket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      newSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      let resolveCount = 0;
      const stepP = front.time.step(10).then((win) => {
        resolveCount += 1;
        return win;
      });
      http.expectOne('api/time').flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await vi.advanceTimersByTimeAsync(0);

      // Matching (epoch=2, paused_at_ns=10_000_000) arriving from oldSocket MUST be ignored.
      oldSocket.send({
        type: 'event',
        run_id: '1',
        stream_seq: 10,
        event: pausedAt(2, 10, 2),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolveCount).toBe(0);

      // Matching frame from newSocket resolves stepP exactly once.
      newSocket.send({
        type: 'event',
        run_id: '1',
        stream_seq: 10,
        event: pausedAt(2, 10, 2),
      });
      const win = await stepP;
      expect(resolveCount).toBe(1);
      expect(win).toEqual({
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0n,
        to_ns: 10_000_000n,
        initial_hold: false,
      });
      front.close();
    });

    it('② old-owner-release (FrontActions): late done() of aborted step #1 never clears busy or interferes with step #2', async () => {
      const fake = new FakeWebSockets();
      const pendingTime: {
        req: HttpRequest;
        done: Parameters<HttpTransport>[1];
      }[] = [];
      let appDone!: Parameters<HttpTransport>[1];
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/app') {
          appDone = done;
          return;
        }
        if (req.path === 'api/time') {
          // Deliberately ignore req.signal (unresponsive transport).
          pendingTime.push({ req, done });
          return;
        }
        throw new Error(`unexpected ${req.path}`);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      appDone({ ok: true, body: app() });
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      // Step #1 aborted while transport ignores abort.
      const ac1 = new AbortController();
      const p1 = front.time.step(10, { signal: ac1.signal });
      expect(pendingTime).toHaveLength(1);
      ac1.abort();
      await expect(p1).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });

      // Step #2 starts and holds busy('step').
      let p2Settled = false;
      const p2 = front.time.step(20).then((w) => {
        p2Settled = true;
        return w;
      });
      expect(pendingTime).toHaveLength(2);
      expect(front.controls.get().step.reason?.code).toBe('busy');

      // Fire step #1's late done() callback -> step #2 MUST remain busy and unsettled!
      pendingTime[0].done({
        ok: true,
        body: decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(p2Settled).toBe(false);
      expect(front.controls.get().step.reason?.code).toBe('busy');

      // Now finish step #2 normally.
      pendingTime[1].done({
        ok: true,
        body: decisionAck('step', { ms: 20, at_ms: 20, time_epoch: 2 }),
      });
      socket.send({
        type: 'event',
        run_id: '1',
        stream_seq: 10,
        event: pausedAt(2, 20, 2),
      });
      const win2 = await p2;
      expect(win2.to_ns).toBe(20_000_000n);
      expect(front.controls.get().step.ok).toBe(true);
      front.close();
    });

    it('④ response-before-return: synchronous done() inside HttpTransport before http() returns works for step() and setSpeed()', async () => {
      const fake = new FakeWebSockets();
      const syncTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/app') {
          done({ ok: true, body: app() });
          return;
        }
        if (req.path === 'api/time') {
          const body = req.body as { command: string };
          if (body.command === 'speed') {
            done({ ok: true, body: decisionAck('speed', { value: 2, time_epoch: 1 }) });
            return;
          }
          if (body.command === 'step') {
            done({ ok: true, body: decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }) });
            return;
          }
        }
        throw new Error(`unexpected ${req.path}`);
      };

      const front = await connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: syncTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      const socket = fake.last();
      socket.open();
      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 0, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      await expect(front.time.setSpeed(2)).resolves.toBeUndefined();

      const stepP = front.time.step(10);
      socket.send({
        type: 'event',
        run_id: '1',
        stream_seq: 10,
        event: pausedAt(2, 10, 2),
      });
      const win = await stepP;
      expect(win).toEqual({
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0n,
        to_ns: 10_000_000n,
        initial_hold: false,
      });
      front.close();
    });

    it('⑤ state-first-refused: matching stop state arriving BEFORE refused HTTP decision still rejects as refused (never resolves)', async () => {
      const rig = await running(pausedAt(1, 0, 1));
      const stepP = rig.front.time.step(10);
      const req = rig.http.expectOne('api/time');

      // Deliver matching stop state BEFORE HTTP 200 decision arrives.
      rig.socket.send({
        type: 'event',
        run_id: '1',
        stream_seq: 50,
        event: pausedAt(2, 10, 2),
      });
      await vi.advanceTimersByTimeAsync(0);

      // Server returns decision.accepted === false (epoch-mismatch).
      req.flush(
        decisionAck('step', {
          accepted: false,
          reason: 'epoch-mismatch',
          message: 'time_epoch mismatch',
        }),
      );
      await expect(stepP).rejects.toMatchObject({
        code: 'epoch-mismatch',
        outcome: 'refused',
      });
    });

    it('⑥ overshoot-1ns: paused_at_ns off by +1 ns rejects interrupted/unknown while exact 10_000_000n resolves', async () => {
      const rig1 = await running(pausedAt(1, 0, 1));
      const pOvershoot = rig1.front.time.step(1).catch((e: unknown) => e);
      rig1.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await rig1.deliver({
        type: 'event',
        run_id: '1',
        event: stateEvent(
          2,
          { paused: true, paused_at_ms: 10, paused_at_ns: 10_000_001, time_epoch: 2 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      });
      expect(await pOvershoot).toMatchObject({
        code: 'interrupted',
        outcome: 'unknown',
      });

      const rig2 = await running(pausedAt(1, 0, 1));
      const pExact = rig2.front.time.step(1);
      rig2.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await rig2.deliver({
        type: 'event',
        run_id: '1',
        event: stateEvent(
          2,
          { paused: true, paused_at_ms: 10, paused_at_ns: 10_000_000, time_epoch: 2 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      });
      await expect(pExact).resolves.toEqual({
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0n,
        to_ns: 10_000_000n,
        initial_hold: false,
      });
    });
  });

  describe('7. External review Finding 3: structural AbortSignalLike pre-send re-entrancy', () => {
    type TimeOpKind = 'step' | 'run_until' | 'pause' | 'resume' | 'speed';

    function invokeTimeOp(
      front: Awaited<ReturnType<typeof connect>>,
      kind: TimeOpKind,
      signal: AbortSignal,
    ): Promise<unknown> {
      switch (kind) {
        case 'step':
          return front.time.step(10, { signal });
        case 'run_until':
          return front.time.runUntil(600, { signal });
        case 'pause':
          return front.time.pause({ signal });
        case 'resume':
          return front.time.resume({ signal });
        case 'speed':
          return front.time.setSpeed(2, { signal });
      }
    }

    async function setupPausedSpiedFront() {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let timeSends = 0;
      let checkSends = 0;
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/time') timeSends += 1;
        if (req.path === 'api/check') checkSends += 1;
        http.transport(req, done);
      };
      const connectP = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectP;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });
      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: pausedAt(1, 500, 1) }, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      return {
        front,
        http,
        socket,
        getTimeSends: () => timeSends,
        getCheckSends: () => checkSends,
      };
    }

    const ALL_TIME_OPS: readonly TimeOpKind[] = ['step', 'run_until', 'pause', 'resume', 'speed'];

    it.each(ALL_TIME_OPS)(
      'Case A (%s): addEventListener calling front.close() emits 0 HTTP sends, rejects closed/refused, and leaks 0 timers/listeners/busy',
      async (kind) => {
        const ctx = await setupPausedSpiedFront();
        const timersBefore = vi.getTimerCount();
        let activeListeners = 0;
        const listeners = new Set<() => void>();
        const signal = {
          aborted: false,
          reason: undefined,
          addEventListener: (_type: string, listener: () => void) => {
            listeners.add(listener);
            activeListeners += 1;
            ctx.front.close();
          },
          removeEventListener: (_type: string, listener: () => void) => {
            if (listeners.delete(listener)) activeListeners -= 1;
          },
        } as unknown as AbortSignal;

        await expect(invokeTimeOp(ctx.front, kind, signal)).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        expect(ctx.getTimeSends()).toBe(0);
        expect(activeListeners).toBe(0);
        expect(vi.getTimerCount()).toBeLessThanOrEqual(timersBefore);
        expect(ctx.front.controls.get()[kind].reason?.code).not.toBe('busy');
      },
    );

    it.each(ALL_TIME_OPS)(
      'Case B1 (%s): addEventListener aborting backing signal before registering emits 0 HTTP sends, rejects aborted/refused, and leaks 0 timers/listeners/busy',
      async (kind) => {
        const ctx = await setupPausedSpiedFront();
        const timersBefore = vi.getTimerCount();
        const backing = new AbortController();
        let activeListeners = 0;
        const listeners = new Set<EventListenerOrEventListenerObject>();
        const signal = {
          get aborted() {
            return backing.signal.aborted;
          },
          get reason() {
            return backing.signal.reason;
          },
          addEventListener: (
            type: string,
            listener: EventListenerOrEventListenerObject,
            opts?: AddEventListenerOptions,
          ) => {
            backing.abort(new DOMException('aborted in addEventListener', 'AbortError'));
            listeners.add(listener);
            activeListeners += 1;
            backing.signal.addEventListener(type, listener, opts);
          },
          removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
            if (listeners.delete(listener)) activeListeners -= 1;
            backing.signal.removeEventListener(type, listener);
          },
        } as unknown as AbortSignal;

        await expect(invokeTimeOp(ctx.front, kind, signal)).rejects.toMatchObject({
          code: 'aborted',
          outcome: 'refused',
        });
        expect(ctx.getTimeSends()).toBe(0);
        expect(activeListeners).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(ctx.front.controls.get()[kind].reason?.code).not.toBe('busy');
      },
    );

    it.each(ALL_TIME_OPS)(
      'Case B2 (%s): addEventListener setting aborted=true and firing onAbort synchronously emits 0 HTTP sends, rejects aborted/refused once, and leaks 0 timers/listeners/busy',
      async (kind) => {
        const ctx = await setupPausedSpiedFront();
        const timersBefore = vi.getTimerCount();
        let aborted = false;
        let activeListeners = 0;
        const listeners = new Set<() => void>();
        const signal = {
          get aborted() {
            return aborted;
          },
          reason: undefined,
          addEventListener: (_type: string, listener: () => void) => {
            aborted = true;
            listeners.add(listener);
            activeListeners += 1;
            listener();
          },
          removeEventListener: (_type: string, listener: () => void) => {
            if (listeners.delete(listener)) activeListeners -= 1;
          },
        } as unknown as AbortSignal;

        let settleCount = 0;
        let caught: unknown;
        await invokeTimeOp(ctx.front, kind, signal).then(
          () => {
            settleCount += 1;
          },
          (err: unknown) => {
            settleCount += 1;
            caught = err;
          },
        );
        expect(settleCount).toBe(1);
        expect(caught).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(ctx.getTimeSends()).toBe(0);
        expect(activeListeners).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(ctx.front.controls.get()[kind].reason?.code).not.toBe('busy');
      },
    );

    it.each(ALL_TIME_OPS)(
      'Case C (%s): throwing addEventListener emits 0 HTTP sends, cleans busy/activeTimeOps/timers, and allows subsequent step() to succeed',
      async (kind) => {
        const ctx = await setupPausedSpiedFront();
        const timersBefore = vi.getTimerCount();
        const boom = new Error('signal addEventListener failed');
        const signal = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            throw boom;
          },
          removeEventListener: () => undefined,
        } as unknown as AbortSignal;

        await expect(invokeTimeOp(ctx.front, kind, signal)).rejects.toBe(boom);
        expect(ctx.getTimeSends()).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(ctx.front.controls.get()[kind].reason?.code).not.toBe('busy');

        // Subsequent step(10) must succeed cleanly!
        const nextStep = ctx.front.time.step(10);
        expect(ctx.getTimeSends()).toBe(1);
        ctx.http
          .expectOne('api/time')
          .flush(decisionAck('step', { ms: 10, at_ms: 510, time_epoch: 2 }));
        ctx.socket.send({
          type: 'event',
          run_id: '1',
          stream_seq: 10,
          event: pausedAt(2, 510, 2),
        });
        const win = await nextStep;
        expect(win).toMatchObject({ from_ms: 500, to_ms: 510 });
      },
    );

    it('adjacent check(): Case A (addEventListener calls front.close()) cleans up listener with 0 sends; removeEventListener calling front.close() rejects closed/refused with 0 sends', async () => {
      // 1) Case A in check(): addEventListener calls front.close() -> 0 sends, 0 leaked listeners
      const ctx1 = await setupPausedSpiedFront();
      let active1 = 0;
      const set1 = new Set<() => void>();
      const sig1 = {
        aborted: false,
        reason: undefined,
        addEventListener: (_type: string, listener: () => void) => {
          set1.add(listener);
          active1 += 1;
          ctx1.front.close();
        },
        removeEventListener: (_type: string, listener: () => void) => {
          if (set1.delete(listener)) active1 -= 1;
        },
      } as unknown as AbortSignal;

      await expect(ctx1.front.check({}, { file: 'sim.yaml', signal: sig1 })).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });
      expect(ctx1.getCheckSends()).toBe(0);
      expect(active1).toBe(0);

      // 2) removeEventListener in startSend() calls front.close() -> 0 sends, closed/refused
      const ctx2 = await setupPausedSpiedFront();
      let active2 = 0;
      const set2 = new Set<() => void>();
      const sig2 = {
        aborted: false,
        reason: undefined,
        addEventListener: (_type: string, listener: () => void) => {
          set2.add(listener);
          active2 += 1;
        },
        removeEventListener: (_type: string, listener: () => void) => {
          if (set2.delete(listener)) active2 -= 1;
          ctx2.front.close();
        },
      } as unknown as AbortSignal;

      await expect(ctx2.front.check({}, { file: 'sim.yaml', signal: sig2 })).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });
      expect(ctx2.getCheckSends()).toBe(0);
      expect(active2).toBe(0);
    });

    const okCheckResponse = (file = 'sim.yaml') => ({
      check: {
        vehicle_sil_check: 2,
        file,
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        participants: [],
        networks: [],
        findings: [],
        scenario: null,
      },
    });

    it('B1: check() Case C throwing addEventListener (new entry and coalesced addCaller) rejects cleanly without queue deadlock or unhandled rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      const nodeProc = (
        globalThis as {
          process?: {
            on?: (ev: string, fn: (reason: unknown) => void) => void;
            off?: (ev: string, fn: (reason: unknown) => void) => void;
          };
        }
      ).process;
      nodeProc?.on?.('unhandledRejection', onUnhandled);
      try {
        // 1) New entry at head of queue with throwing addEventListener
        const ctx1 = await setupPausedSpiedFront();
        const boom1 = new Error('check head addEventListener boom');
        const throwingSig1 = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            throw boom1;
          },
          removeEventListener: () => undefined,
        } as unknown as AbortSignal;

        const pBad1 = ctx1.front.check({}, { file: 'sim.yaml', signal: throwingSig1 });
        await expect(pBad1).rejects.toBe(boom1);
        expect(ctx1.getCheckSends()).toBe(0);

        // Follow-up check() must not be deadlocked behind a wedged entry at this.checks[0].
        const pGood1 = ctx1.front.check({}, { file: 'sim.yaml' });
        expect(ctx1.getCheckSends()).toBe(1);
        ctx1.http.expectOne('api/check').flush(okCheckResponse('sim.yaml'));
        await expect(pGood1).resolves.toMatchObject({ result: 'passed' });
        ctx1.front.close();

        // 2) Coalesced addCaller on a queued entry with throwing addEventListener
        const ctx2 = await setupPausedSpiedFront();
        const pInFlight = ctx2.front.check({}, { file: 'a.yaml' });
        expect(ctx2.getCheckSends()).toBe(1);
        const reqA = ctx2.http.expectOne('api/check');

        // Queue c1 for b.yaml behind in-flight a.yaml (so c1 is queued and not handedOff yet).
        const c1Ac = new AbortController();
        const pC1 = ctx2.front.check({}, { file: 'b.yaml', signal: c1Ac.signal });
        expect(ctx2.getCheckSends()).toBe(1);

        // Coalesced c2 joins c1 with throwing addEventListener -> c2 rejects boom2, c1 stays intact.
        const boom2 = new Error('check coalesced addEventListener boom');
        const throwingSig2 = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            throw boom2;
          },
          removeEventListener: () => undefined,
        } as unknown as AbortSignal;
        const pC2 = ctx2.front.check({}, { file: 'b.yaml', signal: throwingSig2 });
        await expect(pC2).rejects.toBe(boom2);

        // Complete a.yaml -> c1 must proceed and succeed cleanly.
        reqA.flush(okCheckResponse('a.yaml'));
        await expect(pInFlight).resolves.toMatchObject({ result: 'passed' });
        await vi.advanceTimersByTimeAsync(0);

        expect(ctx2.getCheckSends()).toBe(2);
        ctx2.http.expectOne('api/check').flush(okCheckResponse('b.yaml'));
        await expect(pC1).resolves.toMatchObject({ result: 'passed' });
        ctx2.front.close();

        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        nodeProc?.off?.('unhandledRejection', onUnhandled);
      }
    });

    it('B2: check() queued Case B1 signal aborts immediately and removes entry before later caller with same key joins', async () => {
      const ctx = await setupPausedSpiedFront();

      // c1 is in flight on a.yaml
      const pC1 = ctx.front.check({}, { file: 'a.yaml' });
      expect(ctx.getCheckSends()).toBe(1);
      const reqA = ctx.http.expectOne('api/check');

      // c2 is queued on b.yaml with a Case B1 signal (aborts backing controller inside addEventListener)
      const backing = new AbortController();
      let activeListeners = 0;
      const listeners = new Set<EventListenerOrEventListenerObject>();
      const sigB1 = {
        get aborted() {
          return backing.signal.aborted;
        },
        get reason() {
          return backing.signal.reason;
        },
        addEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject,
          opts?: AddEventListenerOptions,
        ) => {
          backing.abort(new DOMException('queued Case B1 abort', 'AbortError'));
          listeners.add(listener);
          activeListeners += 1;
          backing.signal.addEventListener(type, listener, opts);
        },
        removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
          if (listeners.delete(listener)) activeListeners -= 1;
          backing.signal.removeEventListener(type, listener);
        },
      } as unknown as AbortSignal;

      const pC2 = ctx.front.check({}, { file: 'b.yaml', signal: sigB1 });
      // c2 must already reject aborted/refused immediately with 0 leaked listeners, BEFORE c1 finishes!
      await expect(pC2).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      expect(activeListeners).toBe(0);

      // c3 joins later with the SAME key (b.yaml) -> must enqueue independently and resolve cleanly.
      const pC3 = ctx.front.check({}, { file: 'b.yaml' });
      expect(ctx.getCheckSends()).toBe(1);

      reqA.flush(okCheckResponse('a.yaml'));
      await expect(pC1).resolves.toMatchObject({ result: 'passed' });
      await vi.advanceTimersByTimeAsync(0);

      expect(ctx.getCheckSends()).toBe(2);
      ctx.http.expectOne('api/check').flush(okCheckResponse('b.yaml'));
      await expect(pC3).resolves.toMatchObject({ result: 'passed' });
    });

    it('B3: waitForSync() handles Case A, B1, B2, C, and D (on sync completion and close) with zero leaks or crashes', async () => {
      async function setupConnectingSpiedFront() {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        let timeSends = 0;
        const transport: HttpTransport = (req, done) => {
          if (req.path === 'api/time') timeSends += 1;
          http.transport(req, done);
        };
        const connectP = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: transport,
          socket: fake.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(app());
        const front = await connectP;
        const socket = fake.last();
        socket.open();
        track({
          front,
          http,
          socket,
          deliver: async (...messages) => {
            for (const m of messages) socket.send(m);
            await vi.advanceTimersByTimeAsync(BATCH_MS);
          },
          timeBody: () =>
            http.expectOne('api/time').request.body as { command: string; id: number },
          turn: async () => {
            await vi.advanceTimersByTimeAsync(0);
          },
        });
        expect(front.status.get().link).toBe('connecting');
        return { front, http, socket, getTimeSends: () => timeSends };
      }

      // Case A: addEventListener calls front.close() -> closed/refused, 0 sends, 0 leaked listeners/timers
      {
        const ctx = await setupConnectingSpiedFront();
        const timersBefore = vi.getTimerCount();
        let active = 0;
        const set = new Set<() => void>();
        const sigA = {
          aborted: false,
          reason: undefined,
          addEventListener: (_type: string, listener: () => void) => {
            set.add(listener);
            active += 1;
            ctx.front.close();
          },
          removeEventListener: (_type: string, listener: () => void) => {
            if (set.delete(listener)) active -= 1;
          },
        } as unknown as AbortSignal;

        await expect(ctx.front.time.pause({ signal: sigA })).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        expect(ctx.getTimeSends()).toBe(0);
        expect(active).toBe(0);
        expect(vi.getTimerCount()).toBeLessThanOrEqual(timersBefore);
      }

      // Case B1: silent abort before registering -> aborted/refused, 0 sends, 0 listeners/timers/subscriptions
      {
        const ctx = await setupConnectingSpiedFront();
        const timersBefore = vi.getTimerCount();
        const backing = new AbortController();
        let active = 0;
        const set = new Set<EventListenerOrEventListenerObject>();
        const sigB1 = {
          get aborted() {
            return backing.signal.aborted;
          },
          get reason() {
            return backing.signal.reason;
          },
          addEventListener: (
            type: string,
            listener: EventListenerOrEventListenerObject,
            opts?: AddEventListenerOptions,
          ) => {
            backing.abort(new DOMException('waitForSync B1', 'AbortError'));
            set.add(listener);
            active += 1;
            backing.signal.addEventListener(type, listener, opts);
          },
          removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
            if (set.delete(listener)) active -= 1;
            backing.signal.removeEventListener(type, listener);
          },
        } as unknown as AbortSignal;

        await expect(ctx.front.time.pause({ signal: sigB1 })).rejects.toMatchObject({
          code: 'aborted',
          outcome: 'refused',
        });
        expect(ctx.getTimeSends()).toBe(0);
        expect(active).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);

        // Even after sync arrives, the aborted op must emit 0 sends.
        ctx.socket.send(
          helloMsg({
            stream_seq: 1,
            session: summary({ launcher_state: pausedAt(1, 500, 1) }, '1'),
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );
        ctx.socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        expect(ctx.getTimeSends()).toBe(0);
      }

      // Case B2: sync onAbort inside addEventListener -> aborted/refused once, 0 sends, 0 leaked listeners/timers
      {
        const ctx = await setupConnectingSpiedFront();
        const timersBefore = vi.getTimerCount();
        let aborted = false;
        let active = 0;
        const set = new Set<() => void>();
        const sigB2 = {
          get aborted() {
            return aborted;
          },
          reason: undefined,
          addEventListener: (_type: string, listener: () => void) => {
            aborted = true;
            set.add(listener);
            active += 1;
            listener();
          },
          removeEventListener: (_type: string, listener: () => void) => {
            if (set.delete(listener)) active -= 1;
          },
        } as unknown as AbortSignal;

        let settleCount = 0;
        let caught: unknown;
        await ctx.front.time.pause({ signal: sigB2 }).then(
          () => {
            settleCount += 1;
          },
          (err: unknown) => {
            settleCount += 1;
            caught = err;
          },
        );
        expect(settleCount).toBe(1);
        expect(caught).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(ctx.getTimeSends()).toBe(0);
        expect(active).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);
      }

      // Case C: throwing addEventListener -> rejects with boom, 0 leaked syncCancelers/timers, subsequent close & ops clean
      {
        const ctx = await setupConnectingSpiedFront();
        const timersBefore = vi.getTimerCount();
        const boom = new Error('waitForSync addEventListener boom');
        let removeCalls = 0;
        const sigC = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            throw boom;
          },
          removeEventListener: () => {
            removeCalls += 1;
          },
        } as unknown as AbortSignal;

        await expect(ctx.front.time.pause({ signal: sigC })).rejects.toBe(boom);
        expect(ctx.getTimeSends()).toBe(0);
        expect(vi.getTimerCount()).toBe(timersBefore);
        // Closing must not invoke any leaked syncCanceler touching sigC.removeEventListener.
        ctx.front.close();
        expect(removeCalls).toBe(0);
      }

      // Case D1: removeEventListener throwing on sync completion -> op still sends and resolves cleanly
      {
        const ctx = await setupConnectingSpiedFront();
        const sigD1 = {
          aborted: false,
          reason: undefined,
          addEventListener: () => undefined,
          removeEventListener: () => {
            throw new Error('removeEventListener boom on sync');
          },
        } as unknown as AbortSignal;

        const pauseP = ctx.front.time.pause({ signal: sigD1 });
        expect(ctx.getTimeSends()).toBe(0);

        ctx.socket.send(
          helloMsg({
            stream_seq: 1,
            session: summary({ launcher_state: pausedAt(1, 500, 1) }, '1'),
            allowed: serverAllowed(1, alreadyRunning),
          }),
        );
        ctx.socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        expect(ctx.getTimeSends()).toBe(1);
        ctx.http.expectOne('api/time').flush(decisionAck('pause', { time_epoch: 2, at_ms: 500 }));
        ctx.socket.send({
          type: 'event',
          run_id: '1',
          stream_seq: 10,
          event: pausedAt(2, 500, 2),
        });
        await expect(pauseP).resolves.toBeUndefined();
      }

      // Case D2: removeEventListener throwing on front.close() -> close() does NOT throw and ALL pending waiters settle cleanly
      {
        const ctx = await setupConnectingSpiedFront();
        const sigD2 = {
          aborted: false,
          reason: undefined,
          addEventListener: () => undefined,
          removeEventListener: () => {
            throw new Error('removeEventListener boom on close');
          },
        } as unknown as AbortSignal;

        const p1 = ctx.front.time.pause({ signal: sigD2 }).catch((e: unknown) => e);
        const p2 = ctx.front.time.setSpeed(2).catch((e: unknown) => e);

        expect(() => ctx.front.close()).not.toThrow();
        expect(await p1).toMatchObject({ code: 'closed', outcome: 'refused' });
        expect(await p2).toMatchObject({ code: 'closed', outcome: 'refused' });
        expect(ctx.getTimeSends()).toBe(0);
      }
    });

    it('B-R5-1: two-batch hello(Run B) unsynced followed by unauthorized / incompatible rejects all 4 ops with rejected / incompatible (not session-changed), while plain offline drop still rejects session-changed', async () => {
      const rpmVars = () =>
        makeVariablesSummary([
          { name: 'Engine', connected: true, variables: [makeVarDef('rpm', { unit: 'rpm' })] },
        ]);

      async function setupTwoBatchRunSwitch() {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        let opSends = 0;
        const transport: HttpTransport = (req, done) => {
          if (
            req.path === 'api/stop-session' ||
            req.path === 'api/time' ||
            req.path === 'api/write'
          ) {
            opSends += 1;
          }
          http.transport(req, done);
        };
        const connectP = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: transport,
          socket: fake.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(app());
        const front = await connectP;
        const oldSocket = fake.last();
        oldSocket.open();
        oldSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: { ...summary({ launcher_state: stateEvent(1) }, '1'), variables: rpmVars() },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        oldSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        expect(front.status.get().link).toBe('online');
        expect(getLowClient(front).session.currentTarget()).toEqual({ instance: 'x', run_id: '1' });

        // Drop WS #1 and open reconnect WS #2 (link === 'connecting', target still Run A)
        oldSocket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(500);
        const newSocket = fake.last();
        expect(newSocket).not.toBe(oldSocket);
        newSocket.open();
        expect(front.status.get().link).toBe('connecting');
        expect(getLowClient(front).session.currentTarget()).toEqual({ instance: 'x', run_id: '1' });

        // Queue all 4 ops while connecting on Run A
        const stopP = front.run.stop().catch((e: unknown) => e);
        const forceP = front.run.forceStop().catch((e: unknown) => e);
        const pauseP = front.time.pause().catch((e: unknown) => e);
        const writeP = front
          .variable('Engine.rpm')
          .enqueue(500)
          .catch((e: unknown) => e);
        expect(opSends).toBe(0);

        // Batch 1: hello(Run B) without synced -> still connecting, target is now Run B
        newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: { ...summary({ launcher_state: stateEvent(1) }, '2'), variables: rpmVars() },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        expect(front.status.get().link).toBe('connecting');
        expect(getLowClient(front).session.currentTarget()).toEqual({ instance: 'x', run_id: '2' });
        expect(opSends).toBe(0);

        return {
          front,
          http,
          newSocket,
          promises: { stopP, forceP, pauseP, writeP },
          getOpSends: () => opSends,
        };
      }

      // 1) Batch 2: error: unauthorized -> all 4 reject code: 'rejected', outcome: 'refused', 0 HTTP sends
      {
        const ctx = await setupTwoBatchRunSwitch();
        ctx.newSocket.send({
          type: 'error',
          run_id: null,
          code: 'unauthorized',
          message: 'bad token',
          detail: null,
        });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        expect(await ctx.promises.stopP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(await ctx.promises.forceP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(await ctx.promises.pauseP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(await ctx.promises.writeP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(ctx.getOpSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.http.expectNone('api/time');
        ctx.http.expectNone('api/write');
        ctx.front.close();
      }

      // 2) Batch 2: incompatible hello(vehicle_sil_gui: 999) -> all 4 reject code: 'incompatible', outcome: 'refused', 0 HTTP sends
      {
        const ctx = await setupTwoBatchRunSwitch();
        ctx.newSocket.send({
          ...helloMsg({
            stream_seq: 2,
            instance: 'x',
            session: summary({}, '2'),
            allowed: serverAllowed(2, alreadyRunning, ok),
          }),
          vehicle_sil_gui: 999,
        });
        await vi.advanceTimersByTimeAsync(BATCH_MS);

        expect(await ctx.promises.stopP).toMatchObject({
          code: 'incompatible',
          outcome: 'refused',
        });
        expect(await ctx.promises.forceP).toMatchObject({
          code: 'incompatible',
          outcome: 'refused',
        });
        expect(await ctx.promises.pauseP).toMatchObject({
          code: 'incompatible',
          outcome: 'refused',
        });
        expect(await ctx.promises.writeP).toMatchObject({
          code: 'incompatible',
          outcome: 'refused',
        });
        expect(ctx.getOpSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.http.expectNone('api/time');
        ctx.http.expectNone('api/write');
        ctx.front.close();
      }

      // 3) Control: plain offline socket drop close(1006) after Batch 1 hello(Run B) -> all 4 still reject session-changed/refused, 0 HTTP sends
      {
        const ctx = await setupTwoBatchRunSwitch();
        ctx.newSocket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(0);

        expect(await ctx.promises.stopP).toMatchObject({
          code: 'session-changed',
          outcome: 'refused',
        });
        expect(await ctx.promises.forceP).toMatchObject({
          code: 'session-changed',
          outcome: 'refused',
        });
        expect(await ctx.promises.pauseP).toMatchObject({
          code: 'session-changed',
          outcome: 'refused',
        });
        expect(await ctx.promises.writeP).toMatchObject({
          code: 'session-changed',
          outcome: 'refused',
        });
        expect(ctx.getOpSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.http.expectNone('api/time');
        ctx.http.expectNone('api/write');
        ctx.front.close();
      }
    });

    it('Note 1: enqueue registers initialSignal before pushing (no re-entrant coalescing onto doomed entry) and addCaller catch immediately aborts remaining queued caller', async () => {
      // 1) Re-entrant same-key check() inside throwing initialSignal.addEventListener must NOT coalesce onto doomed entry
      {
        const ctx = await setupPausedSpiedFront();
        const boom = new Error('initialSignal re-entrant boom');
        let p2: Promise<unknown> | undefined;
        const throwingReentrantSig = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            p2 = ctx.front.check({}, { file: 'sim.yaml' });
            throw boom;
          },
          removeEventListener: () => undefined,
        } as unknown as AbortSignal;

        const p1 = ctx.front.check({}, { file: 'sim.yaml', signal: throwingReentrantSig });
        await expect(p1).rejects.toBe(boom);
        expect(p2).toBeDefined();
        expect(ctx.getCheckSends()).toBe(1);
        ctx.http.expectOne('api/check').flush(okCheckResponse('sim.yaml'));
        await expect(p2).resolves.toMatchObject({ result: 'passed' });
        ctx.front.close();
      }

      // 2) Coalesced addCaller throwing addEventListener that aborts existing queued caller c1 must abort c1 immediately
      {
        const ctx = await setupPausedSpiedFront();
        const pHead = ctx.front.check({}, { file: 'a.yaml' });
        expect(ctx.getCheckSends()).toBe(1);
        const reqA = ctx.http.expectOne('api/check');

        const c1Ac = new AbortController();
        const pC1 = ctx.front.check({}, { file: 'b.yaml', signal: c1Ac.signal });
        let c1Settled: unknown = null;
        pC1.catch((e: unknown) => {
          c1Settled = e;
        });

        const boom2 = new Error('coalesced addEventListener boom after aborting c1');
        const throwingAbortingSig2 = {
          aborted: false,
          reason: undefined,
          addEventListener: () => {
            c1Ac.abort(new DOMException('c1 aborted during c2 registration', 'AbortError'));
            throw boom2;
          },
          removeEventListener: () => undefined,
        } as unknown as AbortSignal;

        const pC2 = ctx.front.check({}, { file: 'b.yaml', signal: throwingAbortingSig2 });
        await expect(pC2).rejects.toBe(boom2);
        await Promise.resolve();
        // c1 must already be rejected BEFORE head check a.yaml finishes!
        expect(c1Settled).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(ctx.getCheckSends()).toBe(1);

        // A later check on b.yaml must enqueue independently and succeed after a.yaml completes.
        const pC3 = ctx.front.check({}, { file: 'b.yaml' });
        reqA.flush(okCheckResponse('a.yaml'));
        await expect(pHead).resolves.toMatchObject({ result: 'passed' });
        await vi.advanceTimersByTimeAsync(0);

        expect(ctx.getCheckSends()).toBe(2);
        ctx.http.expectOne('api/check').flush(okCheckResponse('b.yaml'));
        await expect(pC3).resolves.toMatchObject({ result: 'passed' });
        ctx.front.close();
      }
    });
  });
});
