import { getLowClient } from './front-low';
import { ActionError, type StepWindow } from './front-types';
import {
  ANSWER_MS,
  alreadyRunning,
  commandEvent,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';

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
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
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

describe('the front door: time operations (Candidate 1)', () => {
  const { event, open, running } = useFrontHarness();

  describe('the time operations', () => {
    it('does not send a step from a rendered view of another run', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      const shown = getLowClient(rig.front).session.currentTarget();
      await rig.deliver({ type: 'session', session: summary({}, 2) });
      await expect(rig.front.time.step(10, { target: shown })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('rejects legacy bare { instance, run_id } target argument at runtime as refused', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      const bare = getLowClient(rig.front).session.currentTarget() as unknown as Parameters<
        typeof rig.front.time.pause
      >[0];
      await expect(rig.front.time.pause(bare)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.time.step(10, bare)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('sends Candidate 1 wait: true on pause() and resolves once WS state confirms pause', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
      );
      let done = false;
      const pause = rig.front.time.pause().then(() => (done = true));
      const req = rig.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({
        command: 'pause',
        run_id: '1',
        instance: 'x',
        wait: true,
      });
      req.flush(decisionAck('pause', { time_epoch: 2 }));
      await Promise.resolve();
      // Decision alone does NOT resolve pause(); WS state must confirm paused === true.
      expect(done).toBe(false);
      await rig.deliver(event(pausedAt(2, 500, 2)));
      await pause;
      expect(done).toBe(true);
    });

    it('always sends POST api/time for explicit pause() even when client already sees paused === true', async () => {
      const rig = await running(pausedAt(1, 0, 1));
      const pause = rig.front.time.pause();
      const req = rig.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({
        command: 'pause',
        run_id: '1',
        instance: 'x',
        wait: true,
      });
      req.flush(decisionAck('pause', { time_epoch: 2 }));
      await rig.deliver(event(pausedAt(2, 0, 2)));
      await expect(pause).resolves.toBeUndefined();
    });

    it('allows pause() to resolve on pre-step phase (checking/starting/waiting) with paused_at_ns: null', async () => {
      const rig = await running(
        stateEvent(1, { phase: 'waiting', paused: false, paused_at_ns: null, time_epoch: 1 }),
      );
      const pause = rig.front.time.pause();
      rig.http.expectOne('api/time').flush(decisionAck('pause', { time_epoch: 2 }));
      await rig.deliver(
        event(
          stateEvent(2, {
            phase: 'waiting',
            paused: true,
            paused_at_ms: null,
            paused_at_ns: null,
            time_epoch: 2,
          }),
        ),
      );
      await expect(pause).resolves.toBeUndefined();
    });

    it('delivers a proving state frame buffered before the socket closes', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
      );
      const pause = rig.front.time.pause();
      rig.http.expectOne('api/time').flush(decisionAck('pause', { time_epoch: 2 }));
      rig.socket.send(event(pausedAt(2, 500, 2)));
      rig.socket.fail();
      await expect(pause).resolves.toBeUndefined();
    });

    it('resolves setSpeed() on decision.accepted === true and rejects refused decision', async () => {
      const rig = await running();
      const s1 = rig.front.time.setSpeed(2);
      const req1 = rig.http.expectOne('api/time');
      expect(req1.request.body).toMatchObject({ command: 'speed', value: 2, wait: true });
      req1.flush(decisionAck('speed'));
      await expect(s1).resolves.toBeUndefined();

      const s2 = rig.front.time.setSpeed(1000).catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/time').flush(
        decisionAck('speed', {
          accepted: false,
          reason: 'out-of-range',
          message: 'the speed is out of range',
        }),
      );
      expect(await s2).toMatchObject({
        code: 'out-of-range',
        message: 'the speed is out of range',
        outcome: 'refused',
      });
    });

    it('gives up after the answer time-out with no-answer, which may have been done', async () => {
      const rig = await running();
      const pause = rig.front.time.pause().catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/time');
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(await pause).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      expect(rig.front.controls.get().pause.ok).toBe(true);
    });

    it('refuses the same operation while its answer is pending, and shows it as busy', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
      );
      const p1 = rig.front.time.pause();
      const req = rig.http.expectOne('api/time');
      expect(rig.front.controls.get().pause.reason?.code).toBe('busy');
      await expect(rig.front.time.pause()).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
      req.flush(decisionAck('pause', { time_epoch: 2 }));
      await rig.deliver(event(pausedAt(2, 500, 2)));
      await p1;
      expect(rig.front.controls.get().pause.reason?.code).not.toBe('busy');
    });

    it('no-ops resume() when already running (not stopping), and otherwise waits for WS state.paused === false', async () => {
      const going = await running(
        stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
      );
      await going.front.time.resume();
      going.http.expectNone('api/time');

      const paused = await running(pausedAt(1, 100, 1));
      let done = false;
      const resume = paused.front.time.resume().then(() => (done = true));
      const req = paused.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({ command: 'resume', wait: true });
      req.flush(decisionAck('resume', { time_epoch: 2 }));
      await Promise.resolve();
      expect(done).toBe(false);
      await paused.deliver(
        event(
          stateEvent(2, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 2 }),
        ),
      );
      await resume;
      expect(done).toBe(true);
    });

    it('rejects resume() as interrupted/unknown when state.time_epoch > E_cmd supersedes it', async () => {
      const rig = await running(pausedAt(1, 100, 1));
      const resume = rig.front.time.resume().catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/time').flush(decisionAck('resume', { time_epoch: 2 }));
      await rig.deliver(event(pausedAt(2, 120, 3)));
      expect(await resume).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
    });

    it('refuses a time command when there is no identified run', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      expect(rig.front.controls.get().step.ok).toBe(false);
      await expect(rig.front.time.step(10)).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('resolves step() with strict 6-key StepWindow only on exact stop proof (paused_at_ns === targetNs, epoch === E+1, holding === false)', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      let resolved: StepWindow | null = null;
      const step = rig.front.time.step(25).then((win) => (resolved = win));
      const req = rig.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({
        command: 'step',
        ms: 25,
        if_time_epoch: 1,
        wait: true,
      });
      // Accepted: launcher rounded 25 up to 30 and reported at_ms: 530, time_epoch: 2
      req.flush(decisionAck('step', { ms: 30, at_ms: 530, time_epoch: 2 }));
      await Promise.resolve();
      // busy('step') remains active throughout the move!
      expect(rig.front.controls.get().step.reason?.code).toBe('busy');
      // Moving state (paused: false, paused_at_ns: null) keeps waiting
      await rig.deliver(
        event(
          stateEvent(2, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 2 }),
        ),
      );
      expect(resolved).toBeNull();
      // Stale old epoch (time_epoch: 1) is ignored even if paused_at_ns matches
      await rig.deliver(event(pausedAt(3, 530, 1)));
      expect(resolved).toBeNull();
      // Time events alone do not resolve
      await rig.deliver(event(timeEvent(62, 530)));
      expect(resolved).toBeNull();
      // Exact stop state at epoch 2 resolves with strict 6-key StepWindow
      await rig.deliver(event(pausedAt(4, 530, 2)));
      const win = await step;
      expect(win).toEqual({
        from_ms: 500,
        to_ms: 530,
        delta_ms: 30,
        from_ns: 500_000_000n,
        to_ns: 530_000_000n,
        initial_hold: false,
      });
      expect(Object.keys(win)).toEqual([
        'from_ms',
        'to_ms',
        'delta_ms',
        'from_ns',
        'to_ns',
        'initial_hold',
      ]);
      expect(rig.front.controls.get().step.reason?.code).not.toBe('busy');
    });

    it('rejects step() immediately on overshoot or early pause (no stands >= target) and on newer time_epoch', async () => {
      // 1) Overshoot paused_at_ns = 20_000_000 instead of 10_000_000
      const rig1 = await running(pausedAt(1, 0, 1));
      const s1 = rig1.front.time.step(10).catch((e: unknown) => e as ActionError);
      rig1.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await rig1.deliver(event(pausedAt(2, 20, 2)));
      expect(await s1).toMatchObject({ code: 'interrupted', outcome: 'unknown' });

      // 2) Newer time_epoch = 3 even at matching paused_at_ns = 10_000_000
      const rig2 = await running(pausedAt(1, 0, 1));
      const s2 = rig2.front.time.step(10).catch((e: unknown) => e as ActionError);
      rig2.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await rig2.deliver(event(pausedAt(2, 10, 3)));
      expect(await s2).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
    });

    it('refuses step() / runUntil() locally with 0 sends when paused_at_ns is null or time_epoch is missing', async () => {
      const rigNull = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: null, paused_at_ns: null, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );
      await expect(rigNull.front.time.step(10)).rejects.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });
      await expect(rigNull.front.time.runUntil(100)).rejects.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });
      rigNull.http.expectNone('api/time');

      const rigNoEpoch = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 500, paused_at_ns: 500_000_000 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );
      await expect(rigNoEpoch.front.time.step(10)).rejects.toMatchObject({
        code: 'unsupported',
        outcome: 'refused',
      });
      rigNoEpoch.http.expectNone('api/time');
    });

    it('rejects a step that a stop of the run overtook, and one whose run ended', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      const step = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 2 }));
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }) });
      expect(await step).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      expect(rig.front.status.get().problem).toBeNull();

      const other = await running();
      const pause = other.front.time.pause().catch((e: unknown) => e as ActionError);
      other.http.expectOne('api/time');
      await other.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
        }),
      });
      expect(await pause).toMatchObject({ code: 'not-running', outcome: 'unknown' });
    });

    it('does not show the end of a step by this page own pause as the problem, but another actor epoch jump does', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      const own = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 2 }));
      const pause = rig.front.time.pause();
      rig.http.expectOne('api/time').flush(decisionAck('pause', { time_epoch: 3 }));
      await rig.deliver(event(pausedAt(2, 550, 3)));
      await pause;
      expect(await own).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      expect(rig.front.status.get().problem).toBeNull();

      const other = await running(pausedAt(1, 500, 1));
      const step = other.front.time.step(100).catch((e: unknown) => e as ActionError);
      other.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 2 }));
      await other.deliver(
        event(stateEvent(2, { paused: false, paused_at_ns: null, time_epoch: 3 })),
      );
      expect(await step).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      expect(other.front.status.get().problem?.code).toBe('interrupted');
    });

    it('supports standalone long runUntil() beyond 60s without artificial cap, returning StepWindow', async () => {
      const rig = await running(pausedAt(1, 0, 1, { holding: true }));
      const untilPromise = rig.front.time.runUntil(90_000);
      const req = rig.http.expectOne('api/time');
      expect(req.request.body).toMatchObject({
        command: 'run_until',
        at_ms: 90_000,
        if_time_epoch: 1,
        wait: true,
      });
      req.flush(decisionAck('run_until', { at_ms: 90_000, time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(2, { paused: false, paused_at_ns: null, holding: false, time_epoch: 2 })),
      );
      // Advance 120 seconds of wall-clock time while moving: standalone runUntil MUST NOT apply composite 60s cap!
      await vi.advanceTimersByTimeAsync(120_000);
      await rig.deliver(event(pausedAt(3, 90_000, 2, { holding: false })));
      await expect(untilPromise).resolves.toEqual({
        from_ms: 0,
        to_ms: 90_000,
        delta_ms: 90_000,
        from_ns: 0n,
        to_ns: 90_000_000_000n,
        initial_hold: true,
      });
    });

    it('buffers early WS state arriving before HTTP decision and replays it after acceptance', async () => {
      const rig = await running(pausedAt(1, 0, 1));
      let settled = false;
      const step = rig.front.time.step(10).then((win) => {
        settled = true;
        return win;
      });
      const req = rig.http.expectOne('api/time');
      // WS state at target arrives BEFORE HTTP 200 decision
      await rig.deliver(event(pausedAt(2, 10, 2)));
      // MUST NOT bypass acceptance proof!
      expect(settled).toBe(false);
      // Now HTTP 200 decision arrives -> replays buffered state and resolves immediately!
      req.flush(decisionAck('step', { ms: 10, at_ms: 10, time_epoch: 2 }));
      await expect(step).resolves.toEqual({
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0n,
        to_ns: 10_000_000n,
        initial_hold: false,
      });
    });

    it('rejects an accepted step or run_until whose decision omits at_ms or has wrong time_epoch', async () => {
      const rig1 = await running(pausedAt(1, 500, 1));
      const s1 = rig1.front.time.step(100).catch((e: unknown) => e as ActionError);
      rig1.http.expectOne('api/time').flush(decisionAck('step', { ms: 100, time_epoch: 2 }));
      expect(await s1).toMatchObject({ code: 'no-answer', outcome: 'unknown' });

      const rig2 = await running(pausedAt(1, 500, 1));
      const s2 = rig2.front.time.step(100).catch((e: unknown) => e as ActionError);
      rig2.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 5 }));
      expect(await s2).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
    });

    it('says the time operations are unsupported until the launcher has said what it accepts', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({ session: summary(), allowed: serverAllowed(3, alreadyRunning) }),
        { type: 'synced', run_id: '1', last_seq: 40 },
      );
      const notYet = {
        ok: false,
        reason: { code: 'unsupported', message: 'the launcher has not said yet what it accepts' },
      };
      expect(rig.front.controls.get().pause).toMatchObject(notYet);
      expect(rig.front.controls.get().run_until).toMatchObject(notYet);
      await rig.deliver(event(stateEvent(1)));
      expect(rig.front.controls.get().pause).toMatchObject({ ok: true, reason: null });
      expect(rig.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: { code: 'not-paused' },
      });
    });

    it('refuses a second start while the first is on its way, and a start with unknown fields', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      void rig.front.run.start(undefined, { file: 'sim.yaml' }).catch(() => undefined);
      await expect(rig.front.run.start(undefined, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(1);

      const rig2 = await open();
      await rig2.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const misspelt = { scenaro: 'drive' } as unknown as Parameters<
        typeof rig2.front.run.start
      >[0];
      await expect(rig2.front.run.start(misspelt, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      expect(rig2.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
    });

    it('refuses an argument of the wrong form without sending', async () => {
      const rig = await running(pausedAt(1, 500, 1));
      await expect(rig.front.time.step(0)).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(rig.front.time.step(Number.NaN)).rejects.toMatchObject({
        code: 'invalid-argument',
      });
      await expect(rig.front.time.setSpeed(-1)).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(rig.front.time.runUntil(-5)).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(rig.front.time.runUntil(Number.NaN)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.time.runUntil(1.5)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.time.runUntil(1_000_000_000_001)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.time.runUntil(Number.POSITIVE_INFINITY)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('fails what is waiting as unknown when the front is closed', async () => {
      const rig = await running();
      const pause = rig.front.time.pause().catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/time');
      rig.front.close();
      expect(await pause).toMatchObject({ code: 'closed', outcome: 'unknown' });
    });

    describe('external review Finding 2: causal/epoch guard in interruptMoving()', () => {
      it('delayed older pause HTTP (epoch 2) does not interrupt a newer moving step (epoch 3); both succeed', async () => {
        const rig = await running(
          stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
        );
        const pauseP = rig.front.time.pause();
        const pauseReq = rig.http.expectOne('api/time');

        // WS delivers paused=true at 500ms, epoch 2 BEFORE pause HTTP returns
        await rig.deliver(event(pausedAt(2, 500, 2)));

        // Caller starts step(10) at epoch 2 -> HTTP returns first (epoch 3, at_ms 510)
        const stepP = rig.front.time.step(10);
        const stepReq = rig.http.expectOne('api/time');
        expect(stepReq.request.body).toMatchObject({ command: 'step', ms: 10, if_time_epoch: 2 });
        stepReq.flush(decisionAck('step', { ms: 10, at_ms: 510, time_epoch: 3 }));
        await rig.turn();

        // WS moving frame at epoch 3
        await rig.deliver(
          event(stateEvent(3, { paused: false, paused_at_ns: null, time_epoch: 3 })),
        );

        // Now older pause HTTP arrives (accepted, epoch 2) -> must NOT interrupt moving step (epoch 3)!
        pauseReq.flush(decisionAck('pause', { time_epoch: 2 }));
        await expect(pauseP).resolves.toBeUndefined();

        // WS settled stop at 510ms, holding=false, epoch 3 -> step resolves with StepWindow 500 -> 510
        await rig.deliver(event(pausedAt(4, 510, 3, { holding: false })));
        await expect(stepP).resolves.toEqual({
          from_ms: 500,
          to_ms: 510,
          delta_ms: 10,
          from_ns: 500_000_000n,
          to_ns: 510_000_000n,
          initial_hold: false,
        });
      });

      it('delayed older pause HTTP (epoch 2) does not interrupt a newer moving runUntil (epoch 3); both succeed', async () => {
        const rig = await running(
          stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
        );
        const pauseP = rig.front.time.pause();
        const pauseReq = rig.http.expectOne('api/time');

        await rig.deliver(event(pausedAt(2, 500, 2)));

        const runUntilP = rig.front.time.runUntil(600);
        const runUntilReq = rig.http.expectOne('api/time');
        runUntilReq.flush(decisionAck('run_until', { at_ms: 600, time_epoch: 3 }));
        await rig.turn();

        await rig.deliver(
          event(stateEvent(3, { paused: false, paused_at_ns: null, time_epoch: 3 })),
        );

        pauseReq.flush(decisionAck('pause', { time_epoch: 2 }));
        await expect(pauseP).resolves.toBeUndefined();

        await rig.deliver(event(pausedAt(4, 600, 3, { holding: false })));
        await expect(runUntilP).resolves.toEqual({
          from_ms: 500,
          to_ms: 600,
          delta_ms: 100,
          from_ns: 500_000_000n,
          to_ns: 600_000_000n,
          initial_hold: false,
        });
      });

      it('delayed older resume HTTP (epoch 2) does not interrupt a newer moving step (epoch 4); both succeed', async () => {
        const rig = await running(pausedAt(1, 500, 1));
        const resumeP = rig.front.time.resume();
        const resumeReq = rig.http.expectOne('api/time');

        // WS delivers resumed (epoch 2), then later paused again at 500ms (epoch 3)
        await rig.deliver(
          event(stateEvent(2, { paused: false, paused_at_ns: null, time_epoch: 2 })),
        );
        await rig.deliver(event(pausedAt(3, 500, 3)));

        // Caller starts step(10) from epoch 3 -> accepted at epoch 4
        const stepP = rig.front.time.step(10);
        const stepReq = rig.http.expectOne('api/time');
        stepReq.flush(decisionAck('step', { ms: 10, at_ms: 510, time_epoch: 4 }));
        await rig.turn();

        await rig.deliver(
          event(stateEvent(4, { paused: false, paused_at_ns: null, time_epoch: 4 })),
        );

        // Old resume HTTP arrives (epoch 2 <= 4) -> must NOT interrupt moving step (epoch 4)!
        resumeReq.flush(decisionAck('resume', { time_epoch: 2 }));
        await expect(resumeP).resolves.toBeUndefined();

        await rig.deliver(event(pausedAt(5, 510, 4, { holding: false })));
        await expect(stepP).resolves.toEqual({
          from_ms: 500,
          to_ms: 510,
          delta_ms: 10,
          from_ns: 500_000_000n,
          to_ns: 510_000_000n,
          initial_hold: false,
        });
      });

      it('delayed older pause HTTP with omitted time_epoch does not interrupt a newer step created after it', async () => {
        const rig = await running(
          stateEvent(1, { paused: false, paused_at_ns: null, time_epoch: 1 }),
        );
        const pauseP = rig.front.time.pause();
        const pauseReq = rig.http.expectOne('api/time');

        await rig.deliver(event(pausedAt(2, 500, 2)));

        const stepP = rig.front.time.step(10);
        const stepReq = rig.http.expectOne('api/time');
        stepReq.flush(decisionAck('step', { ms: 10, at_ms: 510, time_epoch: 3 }));
        await rig.turn();

        await rig.deliver(
          event(stateEvent(3, { paused: false, paused_at_ns: null, time_epoch: 3 })),
        );

        // Old pause decision omits time_epoch -> insertion order ensures it never interrupts newer step
        pauseReq.flush(decisionAck('pause'));
        await expect(pauseP).resolves.toBeUndefined();

        await rig.deliver(event(pausedAt(4, 510, 3, { holding: false })));
        await expect(stepP).resolves.toEqual({
          from_ms: 500,
          to_ms: 510,
          delta_ms: 10,
          from_ns: 500_000_000n,
          to_ns: 510_000_000n,
          initial_hold: false,
        });
      });

      it('genuine later pause (epoch 4 > 3) still interrupts moving step (HTTP-first with status.problem === null, and WS-first)', async () => {
        // 1) HTTP-first: pause(epoch 4) interrupts moving step(epoch 3) without flashing status.problem
        const rig1 = await running(pausedAt(2, 500, 2));
        const step1 = rig1.front.time.step(100).catch((e: unknown) => e);
        rig1.http
          .expectOne('api/time')
          .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 3 }));
        await rig1.deliver(
          event(stateEvent(3, { paused: false, paused_at_ns: null, time_epoch: 3 })),
        );

        const pause1 = rig1.front.time.pause();
        rig1.http.expectOne('api/time').flush(decisionAck('pause', { time_epoch: 4 }));
        expect(await step1).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
        expect(rig1.front.status.get().problem).toBeNull();
        await rig1.deliver(event(pausedAt(4, 550, 4)));
        await expect(pause1).resolves.toBeUndefined();
        expect(rig1.front.status.get().problem).toBeNull();

        // 2) WS-first: WS epoch 4 arrives before pause HTTP -> step interrupted, then pause resolves
        const rig2 = await running(pausedAt(2, 500, 2));
        const step2 = rig2.front.time.step(100).catch((e: unknown) => e);
        rig2.http
          .expectOne('api/time')
          .flush(decisionAck('step', { ms: 100, at_ms: 600, time_epoch: 3 }));
        await rig2.deliver(
          event(stateEvent(3, { paused: false, paused_at_ns: null, time_epoch: 3 })),
        );

        const pause2 = rig2.front.time.pause();
        const pause2Req = rig2.http.expectOne('api/time');
        await rig2.deliver(event(pausedAt(4, 550, 4)));
        expect(await step2).toMatchObject({ code: 'interrupted', outcome: 'unknown' });

        pause2Req.flush(decisionAck('pause', { time_epoch: 4 }));
        await expect(pause2).resolves.toBeUndefined();
      });
    });
  });

  describe('Front.clock.sim_ms alignment with values.sim_ms', () => {
    const varsSummary = {
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [
        {
          name: 'Score',
          connected: true,
          step0_eligible: true,
          variables: [
            {
              name: 'score.last_hit_time_ms',
              type: 'integer',
              role: 'output',
              writable: false,
              builtin: false,
              availability: 'active',
              unit: 'ms',
              min: null,
              max: null,
              step: null,
              description: '',
              enum: null,
            },
          ],
        },
      ],
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
    };

    const valuesMsg = (runId: string, simMs: number, val: number, paused = false) => ({
      type: 'values',
      watch_id: 1,
      run_id: runId,
      sim_ms: simMs,
      paused,
      peers: {
        Score: {
          sample_ms: simMs,
          values: { 'score.last_hit_time_ms': val },
        },
      },
    });

    it('advances Front.clock.sim_ms with values.sim_ms while active and notifies once on a time+values batch', async () => {
      const rig = await running();
      await rig.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      const seenValuesClock: (number | null)[] = [];
      const stopVar = rig.front.variable('Score.score.last_hit_time_ms').subscribe((view) => {
        if (view.value !== null) seenValuesClock.push(rig.front.clock.get().sim_ms);
      });
      const clockUpdates: (number | null)[] = [];
      const stopClock = rig.front.clock.subscribe((c) => clockUpdates.push(c.sim_ms));

      expect(rig.front.clock.get().sim_ms).toBe(500);

      await rig.deliver(event(timeEvent(60, 1000)), valuesMsg('1', 1020, 1020));
      expect(rig.front.clock.get().sim_ms).toBe(1020);
      expect(clockUpdates).toEqual([1020]);
      expect(seenValuesClock).toEqual([1020]);

      await rig.deliver(valuesMsg('1', 1040, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);
      expect(clockUpdates).toEqual([1020, 1040]);

      await rig.deliver(valuesMsg('1', 1010, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);
      expect(clockUpdates).toEqual([1020, 1040]);

      expect(getLowClient(rig.front).time.state.get().time?.simMs).toBe(1000);

      stopClock();
      stopVar();
    });

    it('resets valuesSimMs on run switch without leaking the previous run clock', async () => {
      const rig = await running();
      await rig.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      const stopVar = rig.front.variable('Score.score.last_hit_time_ms').subscribe(() => undefined);
      await rig.turn();
      await rig.deliver(valuesMsg('1', 1040, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);

      const seenOnSwitch: { sessionId: string | null; simMs: number | null }[] = [];
      const stopSession = getLowClient(rig.front).session.session.subscribe((s) => {
        seenOnSwitch.push({ sessionId: s?.id ?? null, simMs: rig.front.clock.get().sim_ms });
      });
      const seenOnStatus: { run: string; simMs: number | null }[] = [];
      const stopStatus = rig.front.status.subscribe((s) => {
        seenOnStatus.push({ run: s.run, simMs: rig.front.clock.get().sim_ms });
      });
      const seenOnControls: { pauseOk: boolean; simMs: number | null }[] = [];
      const stopControls = rig.front.controls.subscribe((c) => {
        seenOnControls.push({ pauseOk: c.pause.ok, simMs: rig.front.clock.get().sim_ms });
      });
      const clockUpdates: (number | null)[] = [];
      const stopClock = rig.front.clock.subscribe((c) => clockUpdates.push(c.sim_ms));

      await rig.deliver({ type: 'session', session: summary({ phase: 'starting' }, 2) });
      expect(rig.front.clock.get().sim_ms).toBeNull();
      expect(seenOnSwitch).toEqual([{ sessionId: '2', simMs: null }]);
      expect(seenOnStatus).toEqual([{ run: 'starting', simMs: null }]);
      expect(seenOnControls).toEqual([{ pauseOk: false, simMs: null }]);
      expect(clockUpdates).toEqual([null]);

      await rig.deliver(valuesMsg('1', 2000, 2000));
      expect(rig.front.clock.get().sim_ms).toBeNull();

      await rig.deliver(event(stateEvent(1), 2), valuesMsg('2', 60, 60));
      expect(rig.front.clock.get().sim_ms).toBe(60);

      seenOnStatus.length = 0;
      seenOnControls.length = 0;
      await rig.deliver(
        helloMsg({
          session: summary({ phase: 'starting' }, 3),
          allowed: serverAllowed(4, alreadyRunning),
        }),
        { type: 'synced', run_id: '3', last_seq: null },
      );
      expect(rig.front.clock.get().sim_ms).toBeNull();
      expect(seenOnStatus.length).toBeGreaterThan(0);
      expect(seenOnStatus.every((entry) => entry.simMs === null)).toBe(true);
      expect(seenOnControls.length).toBeGreaterThan(0);
      expect(seenOnControls.every((entry) => entry.simMs === null)).toBe(true);

      stopClock();
      stopControls();
      stopStatus();
      stopSession();
      stopVar();
    });

    it('never exceeds ended, crashed, or finishing time with valuesSimMs and keeps step arrival on session state', async () => {
      // 1. Finishing
      const finishing = await running();
      await finishing.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      const stopFinVar = finishing.front
        .variable('Score.score.last_hit_time_ms')
        .subscribe(() => undefined);
      await finishing.turn();
      await finishing.deliver(valuesMsg('1', 620, 620));
      expect(finishing.front.clock.get().sim_ms).toBe(620);
      await finishing.deliver(
        event({
          event: 'result',
          t_ms: 600,
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'completed',
            interrupted_by: null,
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
      );
      expect(finishing.front.clock.get().sim_ms).toBe(500);

      // 2. Ended run
      await finishing.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
        }),
      });
      await finishing.deliver(valuesMsg('1', 900, 900));
      expect(finishing.front.clock.get().sim_ms).toBe(500);
      stopFinVar();

      // 3. Crashed run
      const crashed = await running();
      await crashed.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      const stopCrashVar = crashed.front
        .variable('Score.score.last_hit_time_ms')
        .subscribe(() => undefined);
      await crashed.turn();
      await crashed.deliver(valuesMsg('1', 640, 640));
      expect(crashed.front.clock.get().sim_ms).toBe(640);
      await crashed.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 1,
            signal: null,
            silent_s: null,
          },
        }),
      });
      expect(crashed.front.clock.get().sim_ms).toBe(500);
      stopCrashVar();

      // 4. Step arrival waits for exact session state, never Watch values frames
      const stepping = await running(pausedAt(1, 500, 1));
      await stepping.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      const stopStepVar = stepping.front
        .variable('Score.score.last_hit_time_ms')
        .subscribe(() => undefined);
      await stepping.turn();
      let stepDone = false;
      const step = stepping.front.time.step(30).then(() => (stepDone = true));
      stepping.http
        .expectOne('api/time')
        .flush(decisionAck('step', { ms: 30, at_ms: 530, time_epoch: 2 }));
      await stepping.deliver(
        event(stateEvent(2, { paused: false, paused_at_ns: null, time_epoch: 2 })),
      );
      await stepping.deliver(valuesMsg('1', 530, 530, true));
      expect(stepping.front.clock.get().sim_ms).toBe(530);
      expect(stepDone).toBe(false);
      await stepping.deliver(event(pausedAt(3, 530, 2)));
      await step;
      expect(stepDone).toBe(true);
      stopStepVar();
    });

    it('aligns controls.run_until with stopPoint execution rules, precedence, initial holding 0n, and stale-after-display recheck (U05)', async () => {
      // 1. Running state: controls.run_until is not-paused even when launcher allowed.run_until is ok; 0 api/time sent.
      const moving = await running(stateEvent(1, { paused: false, time_epoch: 1 }));
      expect(moving.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: {
          code: 'not-paused',
          message: 'run_until requires the simulation to be paused at a confirmed stop point',
        },
      });
      await expect(moving.front.time.runUntil(100)).rejects.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });
      moving.http.expectNone('api/time');

      // 2. Paused without paused_at_ns -> not-paused; invalid time_epoch -> unsupported.
      await moving.deliver(
        event(stateEvent(2, { paused: true, paused_at_ns: null, time_epoch: 2 })),
      );
      expect(moving.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: { code: 'not-paused' },
      });
      await expect(moving.front.time.runUntil(100)).rejects.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });

      await moving.deliver(
        event(stateEvent(3, { paused: true, paused_at_ns: 100_000_000, time_epoch: null })),
      );
      expect(moving.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: { code: 'unsupported' },
      });
      await expect(moving.front.time.runUntil(200)).rejects.toMatchObject({
        code: 'unsupported',
        outcome: 'refused',
      });
      moving.http.expectNone('api/time');

      // 3. Launcher refusal (e.g. outside-real-time) takes precedence over stopPoint not-paused.
      const locked = await running(
        stateEvent(
          1,
          { paused: false, time_epoch: 1 },
          {
            run_until: {
              ok: false,
              reason: 'outside-real-time',
              message: 'real-time lock active',
              caution: null,
            },
          },
        ),
      );
      expect(locked.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: { code: 'outside-real-time', message: 'real-time lock active' },
      });

      // 4. Initial holding at 0n allows run_until(0), and stale-after-display transition to running refuses before send.
      const held = await running(
        stateEvent(1, {
          phase: 'waiting',
          paused: true,
          holding: true,
          paused_at_ms: 0,
          paused_at_ns: 0,
          time_epoch: 1,
        }),
      );
      expect(held.front.controls.get().run_until).toMatchObject({ ok: true, reason: null });
      const u0 = held.front.time.runUntil(0);
      const req0 = held.http.expectOne('api/time');
      expect(req0.request.body).toMatchObject({ command: 'run_until', at_ms: 0 });
      req0.flush(decisionAck('run_until', { at_ms: 0, time_epoch: 2 }));
      await held.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 0, time_epoch: 2 })),
        event(pausedAt(3, 0, 2, { holding: false })),
      );
      await u0;

      // Transition to running after display -> pre-send refusal with 0 api/time.
      await held.deliver(
        event(stateEvent(4, { paused: false, paused_at_ns: null, time_epoch: 3 })),
      );
      expect(held.front.controls.get().run_until).toMatchObject({
        ok: false,
        reason: { code: 'not-paused' },
      });
      await expect(held.front.time.runUntil(50)).rejects.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });
      held.http.expectNone('api/time');
    });
  });
});
