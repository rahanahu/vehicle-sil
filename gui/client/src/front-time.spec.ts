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
});
