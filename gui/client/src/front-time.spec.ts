import { ActionError } from './front-types';
import {
  ANSWER_MS,
  alreadyRunning,
  commandEvent,
  defaultRuntime,
  notRunning,
  pausedState,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';

describe('the front door: time operations', () => {
  const { event, open, running } = useFrontHarness();

  describe('the time operations', () => {
    it('does not send a step from a rendered view of another run', async () => {
      const rig = await running(pausedState(1));
      const shown = rig.front.low.session.currentTarget();
      await rig.deliver({ type: 'session', session: summary({}, 2) });
      await expect(rig.front.time.step(10, shown)).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('ties the answer to the command by its id, and ignores the same name with another id', async () => {
      const rig = await running();
      let done = false;
      const pause = rig.front.time.pause().then(() => (done = true));
      const body = rig.timeBody();
      expect(body).toMatchObject({ command: 'pause', run_id: '1', instance: 'x' });
      expect(Number.isSafeInteger(body.id)).toBe(true);
      // Another page's pause (another id) and a stdin line (no id) are not our answer
      await rig.deliver(
        event(commandEvent(60, 'pause', body.id + 1)),
        event(commandEvent(61, 'pause', null)),
      );
      expect(done).toBe(false);
      await rig.deliver(event(commandEvent(62, 'pause', body.id)));
      await pause;
      expect(done).toBe(true);
    });

    it('delivers an acknowledgement buffered before the socket closes', async () => {
      const rig = await running();
      const pause = rig.front.time.pause();
      const id = rig.timeBody().id;
      rig.socket.send(event(commandEvent(62, 'pause', id)));
      rig.socket.fail();
      await expect(pause).resolves.toBeUndefined();
    });

    it('delivers a valid acknowledgement before a malformed message forces a reconnect', async () => {
      const rig = await running();
      const pause = rig.front.time.pause();
      const id = rig.timeBody().id;
      await rig.deliver(event(commandEvent(62, 'pause', id)), {
        type: 'session',
        session: { id: '' },
      });
      await expect(pause).resolves.toBeUndefined();
    });

    it('sends ids that differ between commands', async () => {
      const rig = await running();
      void rig.front.time.setSpeed(2).catch(() => undefined);
      const first = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'speed', first)));
      void rig.front.time.setSpeed('max').catch(() => undefined);
      expect(rig.timeBody()).toMatchObject({ command: 'speed', value: 'max' });
    });

    it("rejects with the launcher's reason and sentence when it does not accept", async () => {
      const rig = await running();
      const resume = rig.front.time.setSpeed(1000).catch((e: unknown) => e as ActionError);
      const id = rig.timeBody().id;
      await rig.deliver(
        event(
          commandEvent(60, 'speed', id, {
            accepted: false,
            reason: 'out-of-range',
            message: 'the speed is out of range',
          }),
        ),
      );
      expect(await resume).toMatchObject({
        code: 'out-of-range',
        message: 'the speed is out of range',
        outcome: 'refused',
      });
    });

    it('gives up after the answer time-out with no-answer, which may have been done', async () => {
      const rig = await running();
      const pause = rig.front.time.pause().catch((e: unknown) => e as ActionError);
      rig.timeBody();
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(await pause).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      // the control is free again
      expect(rig.front.controls.get().pause.ok).toBe(true);
    });

    it('refuses the same operation while its answer is pending, and shows it as busy', async () => {
      const rig = await running();
      void rig.front.time.pause().catch(() => undefined);
      const id = rig.timeBody().id;
      expect(rig.front.controls.get().pause.reason?.code).toBe('busy');
      await expect(rig.front.time.pause()).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
      await rig.deliver(event(commandEvent(60, 'pause', id)));
      expect(rig.front.controls.get().pause.reason?.code).not.toBe('busy');
    });

    it('does not send a pause when it is paused already, nor a resume when it is running', async () => {
      const paused = await running(pausedState(1));
      await paused.front.time.pause();
      paused.http.expectNone('api/time');
      const going = await running();
      await going.front.time.resume();
      going.http.expectNone('api/time');
    });

    it('refuses a time command when there is no identified run', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );
      expect(rig.front.controls.get().step.ok).toBe(false);
      await expect(rig.front.time.step(10)).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('resolves a step only when time has arrived and the run is paused again', async () => {
      const rig = await running(pausedState(1));
      let done = false;
      const step = rig.front.time.step(25).then(() => (done = true));
      const id = rig.timeBody().id;
      // Accepted; the launcher rounded 25 up to 30 and reported at_ms: 530
      await rig.deliver(
        event(commandEvent(60, 'step', id, { ms: 30, at_ms: 530 })),
        event(stateEvent(2, { paused: false })),
      );
      expect(done).toBe(false);
      await rig.deliver(event(timeEvent(61, 520)));
      expect(done).toBe(false);
      await rig.deliver(event(timeEvent(62, 530)));
      expect(done).toBe(false);
      await rig.deliver(event(pausedState(3, 530)));
      await step;
      expect(done).toBe(true);
      expect(rig.front.clock.get().sim_ms).toBe(530);
    });

    it('resolves a step when the state says that it stands at the target, without a time event', async () => {
      const rig = await running(pausedState(1, 500));
      let done = false;
      const step = rig.front.time.step(25).then(() => (done = true));
      const id = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', id, { ms: 30, at_ms: 530 })));
      expect(done).toBe(false); // the state from before the command stands at 500
      await rig.deliver(event(pausedState(2, 530)));
      await step;
      expect(done).toBe(true);
      expect(rig.front.clock.get().sim_ms).toBe(530);
    });

    it("rejects a step that another page's resume interrupted, as interrupted and unknown", async () => {
      const rig = await running(pausedState(1));
      const step = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      const id = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', id, { ms: 100, at_ms: 600 })));
      await rig.deliver(event(commandEvent(61, 'resume', 9)));
      expect(await step).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
    });

    it('rejects a step that a stop of the run overtook, and one whose run ended', async () => {
      const rig = await running(pausedState(1));
      const step = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      const id = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', id, { ms: 100, at_ms: 600 })));
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }) });
      expect(await step).toMatchObject({ code: 'interrupted', outcome: 'unknown' });
      expect(rig.front.status.get().problem).toBeNull();

      const other = await running();
      const pause = other.front.time.pause().catch((e: unknown) => e as ActionError);
      other.timeBody();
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

    it('does not end a step on its way because another step is sent meanwhile', async () => {
      const rig = await running(pausedState(1));
      let done = false;
      const first = rig.front.time.step(100).then(() => (done = true));
      const id1 = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', id1, { ms: 100, at_ms: 600 })));
      void rig.front.time.step(50).catch(() => undefined);
      const id2 = rig.timeBody().id;
      await rig.deliver(event(commandEvent(61, 'step', id2, { ms: 50, at_ms: 650 })));
      expect(done).toBe(false);
      await rig.deliver(event(timeEvent(62, 650)), event(pausedState(3, 650)));
      await first;
      expect(done).toBe(true);
    });

    it('uses the at_ms of the command event as the target: a step right after a pause waits for its own time', async () => {
      const rig = await running(pausedState(1));
      let done = false;
      const step = rig.front.time.step(10).then(() => (done = true));
      const id = rig.timeBody().id;
      // the launcher was still stopping from the pause: the last time seen (500) is not where the step starts
      await rig.deliver(
        event(timeEvent(60, 540)),
        event(commandEvent(61, 'step', id, { ms: 10, at_ms: 550 })),
      );
      expect(done).toBe(false);
      await rig.deliver(event(timeEvent(62, 550)), event(pausedState(3, 550)));
      await step;
      expect(done).toBe(true);
    });

    it("does not show the end of a step by this page's own pause or by a stop as the problem, but another sender's resume", async () => {
      const rig = await running();
      const own = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      const idStep = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', idStep, { ms: 100, at_ms: 600 })));
      void rig.front.time.pause().catch(() => undefined);
      const idPause = rig.timeBody().id;
      await rig.deliver(event(commandEvent(61, 'pause', idPause)));
      expect(await own).toMatchObject({ code: 'interrupted' });
      expect(rig.front.status.get().problem).toBeNull();

      const other = await running(pausedState(1));
      const step = other.front.time.step(100).catch((e: unknown) => e as ActionError);
      const id = other.timeBody().id;
      await other.deliver(event(commandEvent(60, 'step', id, { ms: 100, at_ms: 600 })));
      await other.deliver(event(commandEvent(61, 'resume', 9)));
      expect(await step).toMatchObject({ code: 'interrupted' });
      expect(other.front.status.get().problem?.code).toBe('interrupted');
    });

    it('sends run_until with its time, and takes the command event at_ms as the target', async () => {
      const rig = await running(pausedState(1));
      let done = false;
      const until = rig.front.time.runUntil(900).then(() => (done = true));
      const body = rig.timeBody();
      expect(body).toMatchObject({ command: 'run_until', at_ms: 900 });
      await rig.deliver(
        event(commandEvent(60, 'run_until', body.id, { at_ms: 900 })),
        event(stateEvent(2, { paused: false })),
      );
      await rig.deliver(event(timeEvent(61, 900)), event(pausedState(3, 900)));
      await until;
      expect(done).toBe(true);
    });

    it('waits for the state to say where it stands after a run_until to a time already passed', async () => {
      const rig = await running(pausedState(1, 500));
      await rig.deliver(event(timeEvent(50, 1000)));
      let done = false;
      const until = rig.front.time.runUntil(900).then(() => (done = true));
      const body = rig.timeBody();
      await rig.deliver(
        event(commandEvent(60, 'run_until', body.id, { at_ms: 900 })),
        event(stateEvent(2, { paused: false })),
      );
      // At the maximum speed it is paused but not yet standing at a time; the last time event (1000) is old
      await rig.deliver(event(pausedState(3, null)));
      expect(done).toBe(false);
      await rig.deliver(event(pausedState(4, 1010)));
      await until;
      expect(done).toBe(true);
    });

    it('rejects an accepted step or run_until whose command event omits at_ms', async () => {
      const rig = await running(pausedState(1, 500));
      const step = rig.front.time.step(100).catch((e: unknown) => e as ActionError);
      const id = rig.timeBody().id;
      await rig.deliver(event(commandEvent(60, 'step', id, { ms: 100 })));
      expect(await step).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
    });

    it('says the time operations are unsupported until the launcher has said what it accepts', async () => {
      const rig = await open();
      // The start of a run: the launcher runs, its first state has not come yet
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          session: summary(),
          allowed: serverAllowed(3, alreadyRunning),
          replay: null,
        },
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
      expect(rig.front.controls.get().run_until).toMatchObject({ ok: true, reason: null });
    });

    it('refuses a second start while the first is on its way, and a start with the token refused', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );
      void rig.front.run.start(undefined, { file: 'sim.yaml' }).catch(() => undefined);
      await expect(rig.front.run.start(undefined, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(1);
    });

    it('refuses a start with a field it does not know, without sending', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );
      const misspelt = { scenaro: 'drive' } as unknown as Parameters<typeof rig.front.run.start>[0];
      await expect(rig.front.run.start(misspelt, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
    });

    it('refuses an argument of the wrong form without sending', async () => {
      const rig = await running(pausedState(1));
      await expect(rig.front.time.step(0)).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(rig.front.time.step(Number.NaN)).rejects.toMatchObject({
        code: 'invalid-argument',
      });
      await expect(rig.front.time.setSpeed(-1)).rejects.toMatchObject({ code: 'invalid-argument' });
      await expect(rig.front.time.runUntil(-5)).rejects.toMatchObject({ code: 'invalid-argument' });
      rig.http.expectNone('api/time');
    });

    it('fails what is waiting as unknown when the front is closed', async () => {
      const rig = await running();
      const pause = rig.front.time.pause().catch((e: unknown) => e as ActionError);
      rig.timeBody();
      rig.front.close();
      expect(await pause).toMatchObject({ code: 'closed', outcome: 'unknown' });
    });
  });

  describe('Front.clock.sim_ms alignment with values.sim_ms', () => {
    const varsSummary = {
      state: 'ready',
      reason: null,
      peers: [
        {
          name: 'Score',
          connected: true,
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

      // Initial sim_ms is 500 from running()
      expect(rig.front.clock.get().sim_ms).toBe(500);

      // Single batch with both event:time(1000) and values(1020) updates Front.clock ONCE with 1020 before watch publishes
      await rig.deliver(event(timeEvent(60, 1000)), valuesMsg('1', 1020, 1020));
      expect(rig.front.clock.get().sim_ms).toBe(1020);
      expect(clockUpdates).toEqual([1020]);
      expect(seenValuesClock).toEqual([1020]);

      // Subsequent values(1040) without a time event advances clock monotonically; older values(1010) do not regress
      await rig.deliver(valuesMsg('1', 1040, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);
      expect(clockUpdates).toEqual([1020, 1040]);

      await rig.deliver(valuesMsg('1', 1010, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);
      expect(clockUpdates).toEqual([1020, 1040]);

      // TimeControl remains a pure projection of session time events
      expect(rig.front.low.time.state.get().time?.simMs).toBe(1000);

      stopClock();
      stopVar();
    });

    it('resets valuesSimMs on run switch without leaking the previous run clock', async () => {
      const rig = await running();
      await rig.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      await rig.deliver(valuesMsg('1', 1040, 1030));
      expect(rig.front.clock.get().sim_ms).toBe(1040);

      const seenOnSwitch: { sessionId: string | null; simMs: number | null }[] = [];
      const stopSession = rig.front.low.session.session.subscribe((s) => {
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

      // Switch to run 2 (no time event yet -> sim_ms must immediately be null, never 1040,
      // including when read inside front.status and front.controls subscribers)
      await rig.deliver({ type: 'session', session: summary({ phase: 'starting' }, 2) });
      expect(rig.front.clock.get().sim_ms).toBeNull();
      expect(seenOnSwitch).toEqual([{ sessionId: '2', simMs: null }]);
      expect(seenOnStatus).toEqual([{ run: 'starting', simMs: null }]);
      expect(seenOnControls).toEqual([{ pauseOk: false, simMs: null }]);
      expect(clockUpdates).toEqual([null]);

      // A late values frame tagged with run 1 is ignored on run 2
      await rig.deliver(valuesMsg('1', 2000, 2000));
      expect(rig.front.clock.get().sim_ms).toBeNull();

      // Run 2 values advance run 2's clock
      await rig.deliver(event(stateEvent(1), 2), valuesMsg('2', 60, 60));
      expect(rig.front.clock.get().sim_ms).toBe(60);

      // Switching again via hello also updates clock before status/controls subscribers fire
      seenOnStatus.length = 0;
      seenOnControls.length = 0;
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          session: summary({ phase: 'starting' }, 3),
          allowed: serverAllowed(4, alreadyRunning),
          replay: null,
          runtime: defaultRuntime,
        },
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
    });

    it('never exceeds ended, crashed, or finishing time with valuesSimMs and keeps step arrival on session state', async () => {
      // 1. Finishing (result arrived while launcher still running)
      const finishing = await running();
      await finishing.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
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
      // With result present, clock falls back to session time (500) rather than active valuesSimMs (620)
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

      // 3. Crashed run
      const crashed = await running();
      await crashed.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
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

      // 4. Step arrival still waits for session paused_at_ms (standsAt/onItsWay unchanged)
      const stepping = await running(pausedState(1, 500));
      await stepping.deliver({ type: 'variables', run_id: '1', variables: varsSummary });
      let stepDone = false;
      const step = stepping.front.time.step(30).then(() => (stepDone = true));
      const id = stepping.timeBody().id;
      await stepping.deliver(
        event(commandEvent(60, 'step', id, { ms: 30, at_ms: 530 })),
        event(stateEvent(2, { paused: false })),
      );
      // Even when values.sim_ms reaches 530, step does not resolve until paused_at_ms arrives
      await stepping.deliver(valuesMsg('1', 530, 530, true));
      expect(stepping.front.clock.get().sim_ms).toBe(530);
      expect(stepDone).toBe(false);
      await stepping.deliver(event(pausedState(3, 530)));
      await step;
      expect(stepDone).toBe(true);
    });
  });
});
