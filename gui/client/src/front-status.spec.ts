import { ActionError } from './front-types';
import {
  alreadyRunning,
  commandEvent,
  defaultRuntime,
  notRunning,
  ok,
  pausedState,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';

describe('the front door: status, clock, controls, and problem', () => {
  const { event, open, running } = useFrontHarness();

  describe('what it shows', () => {
    it('says the run is running, with its clock, and takes each control from the launcher', async () => {
      const { front } = await running();
      expect(front.status.get()).toEqual({
        link: 'online',
        run: 'running',
        run_id: '1',
        file: 'sim.yaml',
        result: null,
        problem: null,
      });
      expect(front.clock.get()).toEqual({
        sim_ms: 500,
        speed: 1,
        actual_speed: 1,
        pacing: 'on-time',
      });
      const c = front.controls.get();
      expect(c.pause).toEqual({ ok: true, reason: null, caution: null });
      expect(c.resume.reason).toEqual({
        code: 'not-paused',
        message: 'resume works while the simulation is paused',
      });
      expect(c.step).toMatchObject({ ok: false, min_ms: 10, max_ms: 5000 });
      expect(c.speed).toMatchObject({ ok: true, min: 0.5, max: 100, fastest: true });
      expect(c.start.reason).toEqual({ code: 'already-running', message: alreadyRunning.message });
      expect(c.stop.ok).toBe(true);
      expect(c.force_stop).toMatchObject({
        ok: false,
        reason: { code: 'not-stopping' },
      });
    });

    it('makes pause not ok while paused, because it would change nothing, and resume ok', async () => {
      const { front } = await running(pausedState(1));
      expect(front.status.get().run).toBe('paused');
      const c = front.controls.get();
      expect(c.pause).toMatchObject({ ok: false, reason: { code: 'paused' } });
      expect(c.resume.ok).toBe(true);
      expect(c.step.ok).toBe(true);
    });

    it('reports a start paused during the waiting phase as paused', async () => {
      const { front } = await running(
        stateEvent(
          1,
          { phase: 'waiting', paused: true, paused_at_ms: 0, holding: true },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
        ),
      );
      expect(front.status.get().run).toBe('paused');
      expect(front.controls.get().resume.ok).toBe(true);
      expect(front.controls.get().step.ok).toBe(true);
    });

    it('keeps waiting while participants have not reached the initial hold', async () => {
      const { front } = await running(
        stateEvent(1, { phase: 'waiting', paused: true, holding: false }, {}),
      );
      expect(front.status.get().run).toBe('waiting');
    });

    it('passes the launcher reason and its caution on as they are', async () => {
      const { front } = await running(
        stateEvent(
          1,
          {},
          {
            speed: {
              ...ok,
              min: 1,
              max: 1,
              caution: { code: 'outside-real-time', message: 'it keeps to real time' },
            },
          },
        ),
      );
      const c = front.controls.get();
      expect(c.speed.caution).toEqual({
        code: 'outside-real-time',
        message: 'it keeps to real time',
      });
      // A range of one speed does not take the fastest (the launcher's promise)
      expect(c.speed).toMatchObject({ min: 1, max: 1, fastest: false });
    });

    it('accepts the fastest speed while the range has more than one speed', async () => {
      const { front } = await running();
      expect(front.controls.get().speed).toMatchObject({ min: 0.5, max: 100, fastest: true });
    });

    it('keeps the same object while nothing changed', async () => {
      const rig = await running();
      const before = [rig.front.status.get(), rig.front.controls.get(), rig.front.clock.get()];
      await rig.deliver(event(timeEvent(31, 500)));
      expect([rig.front.status.get(), rig.front.controls.get(), rig.front.clock.get()]).toEqual(
        before,
      );
      expect(rig.front.status.get()).toBe(before[0]);
      expect(rig.front.controls.get()).toBe(before[1]);
      expect(rig.front.clock.get()).toBe(before[2]);
    });

    it('says there is no run when there is none, and why each time operation is not possible', async () => {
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
      const { front } = rig;
      expect(front.status.get()).toMatchObject({
        link: 'online',
        run: 'none',
        result: null,
        problem: null,
      });
      const c = front.controls.get();
      expect(c.start.ok).toBe(true);
      expect(c.pause.reason?.code).toBe('not-running');
      expect(c.stop.reason?.code).toBe('not-running');
    });

    it("turns start off with the server's own words when another page has started a run (starting)", async () => {
      const rig = await open();
      const starting = {
        ok: false,
        reason: 'starting',
        message:
          'a run is starting: wait until it has started, then stop it before starting another',
      };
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
      expect(rig.front.controls.get().start.ok).toBe(true);
      await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, starting) });
      expect(rig.front.controls.get().start).toEqual({
        ok: false,
        reason: { code: 'starting', message: starting.message },
        caution: null,
      });
      expect(rig.front.status.get().run).toBe('starting');
      // Another page's start has no session identity until its response or notification.
      expect(rig.front.controls.get().stop.reason?.code).toBe('starting');
      expect(rig.front.controls.get().force_stop.reason?.code).toBe('starting');
      await rig.deliver({
        type: 'allowed',
        run_id: null,
        allowed: serverAllowed(3, startOk, notRunning),
      });
      expect(rig.front.controls.get().start.ok).toBe(true);
      expect(rig.front.status.get().run).toBe('none');
    });

    it('does not let an older state of the launcher replace a newer one', async () => {
      const rig = await running(pausedState(5));
      await rig.deliver(event(stateEvent(3)));
      expect(rig.front.status.get().run).toBe('paused');
      expect(rig.front.controls.get().resume.ok).toBe(true);
    });

    it('does not let an older allowed stream_seq replace a newer one after synced', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          stream_seq: 5,
          session: null,
          allowed: serverAllowed(5, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', stream_seq: 5, run_id: null, last_seq: null },
        { type: 'allowed', stream_seq: 4, run_id: null, allowed: serverAllowed(4, alreadyRunning) },
      );
      expect(rig.front.controls.get().start.ok).toBe(true);
    });

    it('calls the run stopping, with no result, while the ended phase is in but the result is not', async () => {
      const rig = await running();
      await rig.deliver(event(stateEvent(2, { phase: 'ended' })));
      expect(rig.front.status.get()).toMatchObject({ run: 'stopping', result: null });
    });

    it('claims neither pause nor resume to change nothing while a step is on its way', async () => {
      const rig = await running(pausedState(1));
      const controls = () => {
        const { pause, resume } = rig.front.controls.get();
        return [pause.reason?.code ?? null, resume.reason?.code ?? null];
      };
      expect(controls()).toEqual(['paused', null]);
      // The step is accepted (to 530 ms). The state from before the command still says paused: not believed
      await rig.deliver(event(commandEvent(60, 'step', null, { ms: 30, at_ms: 530 })));
      expect(controls()).toEqual([null, null]);
      // The command's state says not paused, and the launcher still takes a resume: not called "not paused"
      await rig.deliver(event(stateEvent(2, { paused: false }, { pause: ok, resume: ok })));
      expect(controls()).toEqual([null, null]);
      // Time is there, but the state that says so has not come (the launcher writes it right after)
      await rig.deliver(event(timeEvent(61, 530)));
      expect(controls()).toEqual([null, null]);
      // Arrived: time at the command's at_ms, and the latest state says paused
      await rig.deliver(event(pausedState(3, 530)));
      expect(controls()).toEqual(['paused', null]);
    });

    it('takes the arrival from a state that says where it stands, before the time event of that time', async () => {
      const rig = await running(pausedState(1, 500));
      // The state from before the command stands at 500: not there. Then the simulation was there before the
      // command's own state was put together: that state says paused at 530 already, and no time event has said so
      await rig.deliver(event(commandEvent(60, 'step', null, { ms: 30, at_ms: 530 })));
      expect(rig.front.controls.get().pause.ok).toBe(true);
      await rig.deliver(event(pausedState(2, 530)));
      expect(rig.front.controls.get().pause.reason?.code).toBe('paused');
      // The clock is where the state says it stands, though the last time event is older
      expect(rig.front.clock.get().sim_ms).toBe(530);
      await rig.deliver(event(timeEvent(61, 530)));
      expect(rig.front.clock.get().sim_ms).toBe(530);
    });

    it('does not take a state that says paused without saying where for the arrival', async () => {
      const rig = await running(pausedState(1));
      await rig.deliver(
        event(commandEvent(60, 'step', null, { ms: 30, at_ms: 530 })),
        event(pausedState(2)),
      );
      expect(rig.front.controls.get().pause.ok).toBe(true);
      // A time event at the target is not the arrival either: the state must say where it stands
      await rig.deliver(event(timeEvent(61, 530)));
      expect(rig.front.controls.get().pause.ok).toBe(true);
      await rig.deliver(event(pausedState(3, 530)));
      expect(rig.front.controls.get().pause.reason?.code).toBe('paused');
    });

    it('goes back to the state once another command ends the step on its way', async () => {
      const rig = await running(pausedState(1));
      await rig.deliver(
        event(commandEvent(60, 'step', null, { ms: 1000, at_ms: 1500 })),
        event(stateEvent(2, { paused: false }, { pause: ok, resume: ok })),
        event(commandEvent(62, 'resume', null)),
      );
      expect(rig.front.controls.get().resume.reason?.code).toBe('not-paused');
    });

    it('lets the run be stopped while the launcher runs on after its result, as the server says', async () => {
      const rig = await running();
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'The run reached its end without errors',
            interrupted_by: null,
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
      );
      expect(rig.front.status.get().run).toBe('ended');
      expect(rig.front.controls.get().stop.ok).toBe(true);
    });

    it('keeps force_stop available after a first stop while a cold launcher runs on after its result', async () => {
      const rig = await running();
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'The run reached its end without errors',
            interrupted_by: null,
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
      );
      expect(rig.front.status.get().run).toBe('ended');
      expect(rig.front.controls.get().stop.ok).toBe(true);
      expect(rig.front.controls.get().force_stop).toMatchObject({
        ok: false,
        reason: { code: 'not-stopping' },
      });

      const firstStop = rig.front.run.stop();
      const firstRequest = rig.http.expectOne('api/stop-session');
      expect(firstRequest.request.body).toEqual({ force: false, run_id: '1', instance: 'x' });
      firstRequest.flush({ instance: 'x', run_id: '1' });
      await firstStop;

      const alreadyStopping = refusal(
        'already-stopping',
        'a stop was already asked for: wait for the run to end, or stop it without waiting (force)',
      );
      await rig.deliver({
        type: 'session',
        session: summary({
          state: 'running',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: true,
            process_alive: true,
            exit_code: null,
            signal: null,
            silent_s: null,
          },
          stop: 'requested',
          allowed: serverAllowed(4, alreadyRunning, alreadyStopping, ok),
        }),
      });
      expect(rig.front.status.get().run).toBe('ended');
      expect(rig.front.controls.get().stop).toMatchObject({
        ok: false,
        reason: { code: 'already-stopping' },
      });
      expect(rig.front.controls.get().force_stop).toEqual({
        ok: true,
        reason: null,
        caution: null,
      });

      const force = rig.front.run.forceStop();
      const forceRequest = rig.http.expectOne('api/stop-session');
      expect(forceRequest.request.body).toEqual({ force: true, run_id: '1', instance: 'x' });
      forceRequest.flush({ instance: 'x', run_id: '1' });
      await expect(force).resolves.toBeUndefined();

      await rig.deliver({
        type: 'session',
        session: summary({
          state: 'running',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: true,
            process_alive: true,
            exit_code: null,
            signal: null,
            silent_s: null,
          },
          stop: 'forced',
          allowed: serverAllowed(
            5,
            alreadyRunning,
            alreadyStopping,
            refusal('already-forced', 'the stop was already forced: wait for the run to end'),
          ),
        }),
      });
      expect(rig.front.controls.get().force_stop).toMatchObject({
        ok: false,
        reason: { code: 'already-forced' },
      });

      await rig.deliver({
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
          stop: 'forced',
          allowed: serverAllowed(6, startOk, notRunning, notRunning),
        }),
      });
      expect(rig.front.controls.get().stop.reason?.code).toBe('not-running');
      expect(rig.front.controls.get().force_stop.reason?.code).toBe('not-running');
    });

    it('offers force_stop and reports stopping after an external first stop while live', async () => {
      const rig = await running();
      const alreadyStopping = refusal(
        'already-stopping',
        'a stop was already asked for: wait for the run to end, or stop it without waiting (force)',
      );
      await rig.deliver(event(stateEvent(2, { stop: { requests: 1, by: 'control_server' } })), {
        type: 'allowed',
        run_id: '1',
        allowed: serverAllowed(4, alreadyRunning, alreadyStopping, ok),
      });
      expect(rig.front.status.get().run).toBe('stopping');
      expect(rig.front.controls.get().stop).toMatchObject({
        ok: false,
        reason: { code: 'already-stopping' },
      });
      expect(rig.front.controls.get().force_stop).toEqual({
        ok: true,
        reason: null,
        caution: null,
      });

      const force = rig.front.run.forceStop();
      const forceRequest = rig.http.expectOne('api/stop-session');
      expect(forceRequest.request.body).toEqual({ force: true, run_id: '1', instance: 'x' });
      forceRequest.flush({ instance: 'x', run_id: '1' });
      await expect(force).resolves.toBeUndefined();
    });

    it('offers force_stop after an external first stop on a post-result cold launcher, and keeps hot drain not-running', async () => {
      const rig = await running();
      const alreadyStopping = refusal(
        'already-stopping',
        'a stop was already asked for: wait for the run to end, or stop it without waiting (force)',
      );
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'The run reached its end without errors',
            interrupted_by: null,
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
        event(stateEvent(2, { phase: 'ended', stop: { requests: 1, by: 'control_server' } })),
        {
          type: 'allowed',
          run_id: '1',
          allowed: serverAllowed(4, alreadyRunning, alreadyStopping, ok),
        },
      );
      expect(rig.front.status.get().run).toBe('ended');
      expect(rig.front.controls.get().stop).toMatchObject({
        ok: false,
        reason: { code: 'already-stopping' },
      });
      expect(rig.front.controls.get().force_stop).toEqual({
        ok: true,
        reason: null,
        caution: null,
      });

      const force = rig.front.run.forceStop();
      const forceRequest = rig.http.expectOne('api/stop-session');
      expect(forceRequest.request.body).toEqual({ force: true, run_id: '1', instance: 'x' });
      forceRequest.flush({ instance: 'x', run_id: '1' });
      await expect(force).resolves.toBeUndefined();

      // When the server marks both stop and force as not-running (e.g. hot post-result drain), both stay not-running.
      await rig.deliver({
        type: 'allowed',
        run_id: '1',
        allowed: serverAllowed(5, alreadyRunning, notRunning, notRunning),
      });
      expect(rig.front.controls.get().stop.reason?.code).toBe('not-running');
      expect(rig.front.controls.get().force_stop.reason?.code).toBe('not-running');
    });

    it('passes on what the launcher says of the result, and a stop by the operator is not a failure', async () => {
      const rig = await running();
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'stopped',
            end: 'stopped',
            ok: true,
            message: 'The run was stopped by a stop request without errors',
            interrupted_by: 'control server stop',
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
        {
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
            allowed: serverAllowed(4, startOk, notRunning),
          }),
        },
      );
      const status = rig.front.status.get();
      expect(status.run).toBe('ended');
      expect(status.result).toEqual({
        end: 'stopped',
        ok: true,
        scenario: null,
        message: 'The run was stopped by a stop request without errors',
      });
      expect(status.problem).toBeNull();
      expect(rig.front.controls.get().start.ok).toBe(true);
    });

    it('shows a scenario that a stop cut short as the problem, in the words of the launcher', async () => {
      const rig = await running();
      const message =
        'The run was stopped by a stop request before the scenario reached its end, so the scenario has no verdict';
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'incomplete',
            end: 'stopped',
            ok: false,
            message,
            interrupted_by: 'stop command',
            errors: 0,
            warnings: 0,
            notes: 2,
            participants: [],
            findings: [],
            scenario: {
              file: 's.yaml',
              name: null,
              status: 'incomplete',
              over_at_ms: null,
              steps: [],
            },
          },
        }),
      );
      const status = rig.front.status.get();
      expect(status.result).toEqual({ end: 'stopped', ok: false, scenario: 'incomplete', message });
      expect(status.problem).toEqual({ code: 'run-failed', message });
    });

    it('has no end for a result of a run in which nothing was started', async () => {
      const rig = await running();
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'check_failed',
            end: null,
            ok: false,
            message: 'Nothing was started, because the check failed: no such file',
            interrupted_by: null,
            errors: 1,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
      );
      const status = rig.front.status.get();
      expect(status.run).toBe('ended');
      expect(status.result).toMatchObject({ end: null, ok: false });
      expect(status.problem?.message).toBe(
        'Nothing was started, because the check failed: no such file',
      );
    });

    it('shows a failed run as the problem, and the launcher dying without a result as crashed', async () => {
      const rig = await running();
      await rig.deliver(
        event({
          event: 'result',
          seq: 50,
          t_ms: 50,
          result: {
            vehicle_sil_run: 3,
            result: 'failed',
            end: 'failed',
            ok: false,
            message: 'The run failed: Engine failed',
            interrupted_by: null,
            errors: 1,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [{ severity: 'error', code: 'participant-failed', message: 'Engine failed' }],
          },
        }),
        {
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
        },
      );
      expect(rig.front.status.get().problem).toEqual({
        code: 'run-failed',
        message: 'The run failed: Engine failed',
      });
      const crashed = await running();
      await crashed.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: null,
            signal: 9,
            silent_s: null,
          },
        }),
      });
      expect(crashed.front.status.get()).toMatchObject({
        run: 'crashed',
        result: { end: 'crashed', ok: false },
        problem: { code: 'launcher-crashed' },
      });
    });

    it('puts the connection first in the problem, and offline turns the time controls off but not stop', async () => {
      const rig = await running();
      rig.socket.fail();
      await rig.turn();
      const status = rig.front.status.get();
      expect(status.link).toBe('offline');
      expect(status.problem?.code).toBe('offline');
      const c = rig.front.controls.get();
      expect(c.pause.reason?.code).toBe('offline');
      expect(c.start.reason?.code).toBe('offline');
      expect(c.stop.ok).toBe(true);
    });

    it('turns every operation off with the token refused, with a problem that does not go away', async () => {
      const rig = await open();
      await rig.deliver({
        type: 'error',
        run_id: null,
        code: 'unauthorized',
        message: 'the token is wrong',
        detail: null,
      });
      expect(rig.front.status.get()).toMatchObject({
        link: 'rejected',
        problem: { code: 'rejected' },
      });
      await expect(rig.front.time.pause()).rejects.toMatchObject({
        code: 'rejected',
        outcome: 'refused',
      });
      rig.http.expectNone('api/time');
    });

    it('gives the scenario of the run', async () => {
      const rig = await running();
      expect(rig.front.scenario.get()).toBeNull();
      await rig.deliver({
        type: 'session',
        session: summary({
          scenario: {
            file: 's.yaml',
            name: 'ramp',
            step_count: 1,
            steps: [],
            steps_omitted: 0,
            status: null,
            over_at_ms: null,
          },
        }),
      });
      expect(rig.front.scenario.get()).toMatchObject({
        file: 's.yaml',
        name: 'ramp',
        status: null,
        steps: [],
      });
    });
  });

  describe('the problem', () => {
    it('shows the newer of a crash and the refusal that came after it', async () => {
      const rig = await running();
      await rig.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: null,
            signal: 9,
            silent_s: null,
          },
          allowed: serverAllowed(4, startOk, notRunning),
        }),
      });
      expect(rig.front.status.get().problem?.code).toBe('launcher-crashed');
      const start = rig.front.run.start(undefined, { file: 'sim.yaml' });
      rig.http.expectOne('api/run').flush(
        {
          error: {
            code: 'check-failed',
            message: 'the check of sim.yaml found 1 error',
            detail: { findings: [{ severity: 'error', code: 'x', message: 'bad' }] },
          },
        },
        { status: 422, statusText: 'Unprocessable' },
      );
      const error = await start.catch((e: unknown) => e as ActionError);
      expect(error).toBeInstanceOf(ActionError);
      expect(error).toMatchObject({ code: 'check-failed', outcome: 'refused' });
      expect((error as ActionError).findings).toHaveLength(1);
      expect(rig.front.status.get().problem).toEqual({
        code: 'check-failed',
        message: 'the check of sim.yaml found 1 error',
      });
    });

    it('drops a refusal when the run changes state, and at the next action', async () => {
      const rig = await running();
      const rejected = rig.front.time.step(5).catch((e: unknown) => e as ActionError);
      const id = rig.timeBody().id;
      await rig.deliver(
        event(
          commandEvent(60, 'step', id, {
            accepted: false,
            reason: 'not-paused',
            message: 'step works while the simulation is paused',
          }),
        ),
      );
      expect(await rejected).toMatchObject({ code: 'not-paused', outcome: 'refused' });
      expect(rig.front.status.get().problem).toEqual({
        code: 'not-paused',
        message: 'step works while the simulation is paused',
      });
      await rig.deliver(event(pausedState(2)));
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('tracks status.run_id across idle, start response before WS session, running, ended, and superseding restart', async () => {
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
      expect(rig.front.status.get()).toMatchObject({ run: 'none', run_id: null });

      // 1. In-flight POST api/run has no run_id yet; once HTTP responds, run_id is exposed immediately even before WS session
      let seenOnStartedRunId: string | null = null;
      const start1 = rig.front.run.start(
        {},
        {
          file: 'sim.yaml',
          onStarted: () => {
            seenOnStartedRunId = rig.front.status.get().run_id;
          },
        },
      );
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: null });
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '10' });
      await start1;
      expect(seenOnStartedRunId).toBe('10');
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: '10' });

      // 2. WS session & ended state retain run_id '10'
      await rig.deliver(
        { type: 'session', session: summary({}, '10') },
        event(stateEvent(1), '10'),
      );
      expect(rig.front.status.get()).toMatchObject({ run: 'running', run_id: '10' });
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              version: 1,
              event: 'result',
              result: 'completed',
              end: 'completed',
              ok: true,
              message: 'done',
              scenario: null,
              raw: {},
            },
            allowed: serverAllowed(2, startOk, notRunning),
          },
          '10',
        ),
      });
      expect(rig.front.status.get()).toMatchObject({ run: 'ended', run_id: '10' });

      // 3. Starting Run 11 clears ended Run 10's stale run_id while in-flight, then switches to '11'
      const start2 = rig.front.run.start({}, { file: 'sim.yaml' });
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: null, result: null });
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '11' });
      await start2;
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: '11' });
    });

    it('clears startedRunId when session remains null across reconnect hello, server restart, or allowed.start.ok', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'inst-1',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );

      // 1. Start resolves while session is still null, then server restarts as inst-2 with session: null
      const start1 = rig.front.run.start({}, { file: 'sim.yaml' });
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: '1' });
      await start1;
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: '1' });

      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'inst-2',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(1, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );
      expect(rig.front.status.get()).toMatchObject({
        link: 'online',
        run: 'none',
        run_id: null,
      });
      expect(rig.front.controls.get().start.ok).toBe(true);

      // 2. Start resolves on inst-2, then same-instance reconnect hello arrives with session: null
      const start2 = rig.front.run.start({}, { file: 'sim.yaml' });
      rig.http.expectOne('api/run').flush({ instance: 'inst-2', run_id: '2' });
      await start2;
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: '2' });

      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'inst-2',
          runtime: defaultRuntime,
          session: null,
          allowed: serverAllowed(2, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: null, last_seq: null },
      );
      expect(rig.front.status.get()).toMatchObject({
        link: 'online',
        run: 'none',
        run_id: null,
      });

      // 3. Start resolves on inst-2, then server broadcasts allowed with start.ok === true
      const start3 = rig.front.run.start({}, { file: 'sim.yaml' });
      rig.http.expectOne('api/run').flush({ instance: 'inst-2', run_id: '3' });
      await start3;
      expect(rig.front.status.get()).toMatchObject({ run: 'starting', run_id: '3' });

      await rig.deliver({
        type: 'allowed',
        run_id: null,
        allowed: serverAllowed(3, startOk, notRunning),
      });
      expect(rig.front.status.get()).toMatchObject({
        link: 'online',
        run: 'none',
        run_id: null,
      });
    });
  });
});
