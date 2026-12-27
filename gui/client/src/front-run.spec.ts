import type { AbortSignalLike } from './abort-signal';
import { getLowClient } from './front-low';
import { connectWithTransport } from './front';
import { ActionError } from './front-types';
import { HttpError, HttpTransport, fetchTransport } from './http';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  notRunning,
  ok,
  pausedState,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';

describe('the front door: run, scenarios, runtime, and handover', () => {
  const harness = useFrontHarness();
  const { event, open, running } = harness;

  describe('the run operations', () => {
    it('sends a stop whatever the connection says, and a second stop is the same request', async () => {
      const rig = await running();
      rig.socket.fail();
      await rig.turn();
      expect(rig.front.status.get().link).toBe('offline');
      const first = rig.front.run.stop();
      const second = rig.front.run.stop();
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '1' });
      await Promise.all([first, second]);
      rig.http.expectNone('api/stop-session');
    });

    it('keeps the stop target when clearing a problem synchronously changes the session', async () => {
      const rig = await running();
      const invalid = { scenaro: 'x' } as unknown as Parameters<typeof rig.front.run.start>[0];
      await expect(rig.front.run.start(invalid, { file: 'sim.yaml' })).rejects.toThrow();
      let switched = false;
      const unsubscribe = rig.front.status.subscribe((status) => {
        if (status.problem || switched) return;
        switched = true;
        void rig.deliver({ type: 'session', session: summary({}, 2) });
      });
      const stop = rig.front.run.stop();
      const request = rig.http.expectOne('api/stop-session');
      expect(request.request.body).toMatchObject({ run_id: '1', instance: 'x' });
      request.flush({ instance: 'x', run_id: '1' });
      await stop;
      unsubscribe();
    });

    it('refuses untargeted stop during unobserved start (no reservation) and keeps stops of consecutive runs separate', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      // PR4a replaces queued-stop-on-pending-start: untargeted stop while start is unobserved rejects starting/refused with 0 HTTP.
      const start1 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      await expect(rig.front.run.stop()).rejects.toMatchObject({
        code: 'starting',
        outcome: 'refused',
      });
      rig.http.expectNone('api/stop-session');
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({}, '2') });
      const run2 = await start1;
      expect(run2.run_id).toBe('2');

      const stop2 = run2.stop();
      const request2 = rig.http.expectOne('api/stop-session');
      expect(request2.request.body).toMatchObject({ run_id: '2', instance: 'x' });
      request2.flush({ instance: 'x', run_id: '2' });
      await stop2;

      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              end: 'stopped',
              result: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
            allowed: serverAllowed(4, startOk, notRunning),
          },
          '2',
        ),
      });

      const start3 = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const run3Req = rig.http.expectOne('api/run');
      expect(run3Req.request.body).toMatchObject({ if_current: { instance: 'x', run_id: '2' } });
      run3Req.flush({ instance: 'x', run_id: '3' });
      await rig.deliver({ type: 'session', session: summary({}, '3') });
      const run3 = await start3;
      const stop3 = run3.stop();
      const request3 = rig.http.expectOne('api/stop-session');
      expect(request3.request.body).toMatchObject({ run_id: '3', instance: 'x' });
      request3.flush({ instance: 'x', run_id: '3' });
      await stop3;
    });

    it('refuses start immediately with 0 HTTP while stopping, keeps forceStop({ target }) usable, and rejects bare RunTarget', async () => {
      const rig = await running();
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }) });
      // PR4a: start during stopping is 0-HTTP refused (never waits for stopping to finish).
      expect(rig.front.controls.get().start.ok).toBe(false);
      await expect(rig.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'stopping',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
      // Bare positional RunTarget is rejected at runtime (must pass { target }).
      await expect(
        rig.front.run.forceStop({ run_id: '1', instance: 'x' } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');
      // Explicit { target } forceStop succeeds while stopping, while mismatched target is refused.
      await expect(
        rig.front.run.forceStop({ target: { run_id: '99', instance: 'x' } }),
      ).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
      const forceP = rig.front.run.forceStop({ target: { run_id: '1', instance: 'x' } });
      const forceReq = rig.http.expectOne('api/stop-session');
      expect(forceReq.request.body).toEqual({ force: true, instance: 'x', run_id: '1' });
      forceReq.flush({ instance: 'x', run_id: '1' });
      await forceP;
    });

    it('classifies pre-dispatch 503 control-credentials as refused with no retry and allows a subsequent start', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const failedStart = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'accepted' })
        .catch((e: unknown) => e as ActionError);
      const req1 = rig.http.expectOne('api/run');
      req1.flush(
        {
          error: {
            code: 'control-credentials',
            message: 'credentials file could not be created; no run was started',
            detail: { reason: 'credentials-file', mutated: false },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );

      const err = await failedStart;
      expect(err).toBeInstanceOf(ActionError);
      expect(err).toMatchObject({
        code: 'control-credentials',
        outcome: 'refused',
        detail: { reason: 'credentials-file', mutated: false },
      });
      rig.http.expectNone('api/run');
      expect(rig.front.controls.get().start.ok).toBe(true);

      // Next valid operation: once TMPDIR/space is fixed, a new start succeeds cleanly.
      const retryStart = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req2 = rig.http.expectOne('api/run');
      req2.flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      const handle = await retryStart;
      expect(handle.target).toEqual({ instance: 'x', run_id: '1' });
    });

    it('turns force_stop on after a stop has been asked for', async () => {
      const rig = await running();
      const stop = rig.front.run.stop();
      expect(rig.front.controls.get().stop.reason?.code).toBe('busy');
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '1' });
      await stop;
      expect(rig.front.status.get().run).toBe('stopping');
      expect(rig.front.controls.get().force_stop.ok).toBe(true);
      expect(rig.front.controls.get().stop.reason?.code).toBe('already-stopping');
    });

    it('does not treat the previous run stop as a stop of the new run', async () => {
      const rig = await running();
      const firstStop = rig.front.run.stop();
      const firstRequest = rig.http.expectOne('api/stop-session');
      await rig.deliver({ type: 'session', session: summary({}, 2) });
      expect(rig.front.controls.get().force_stop.reason?.code).toBe('not-stopping');
      expect(rig.front.controls.get().stop.ok).toBe(true);
      const secondStop = rig.front.run.stop();
      const secondRequest = rig.http.expectOne('api/stop-session');
      expect(secondRequest.request.body).toMatchObject({ run_id: '2', instance: 'x' });
      firstRequest.flush({ instance: 'x', run_id: '1' });
      await firstStop;
      expect(rig.front.controls.get().stop.reason?.code).toBe('busy');
      secondRequest.flush({ instance: 'x', run_id: '2' });
      await secondStop;
    });

    it('starts the run with what it was given (plus if_current), says starting meanwhile, and resolves RunHandle', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const start = rig.front.run.start(
        { speed: 'max', start_paused: true, disable: ['Logger'] },
        { file: 'sim.yaml', waitUntil: 'accepted' },
      );
      expect(rig.front.status.get().run).toBe('starting');
      expect(rig.front.controls.get().start.reason?.code).toBe('busy');
      const request = rig.http.expectOne('api/run');
      expect(request.request.body).toMatchObject({
        file: 'sim.yaml',
        speed: 'max',
        start_paused: true,
        disable: ['Logger'],
        if_current: { instance: 'x', run_id: null },
      });
      request.flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      const handle = await start;
      expect(handle.run_id).toBe('1');
      expect(rig.front.status.get().run).not.toBe('none');
    });

    it('has left the ended state of the run before it when start resolves', async () => {
      const rig = await open();
      const ended = summary({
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
        allowed: serverAllowed(2, startOk, notRunning),
      });
      await rig.deliver(
        helloMsg({ session: ended, allowed: serverAllowed(2, startOk, notRunning) }),
        { type: 'synced', run_id: '1', last_seq: 0 },
      );
      // A run that is over (without the launcher's end event it reads as crashed): both are what a wait for the end tests
      expect(['ended', 'crashed']).toContain(rig.front.status.get().run);
      const start = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      const req = rig.http.expectOne('api/run');
      expect(req.request.body).toMatchObject({ if_current: { instance: 'x', run_id: '1' } });
      req.flush({ instance: 'x', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({}, '2') });
      const handle = await start;
      expect(handle.run_id).toBe('2');
      expect(['ended', 'crashed']).not.toContain(rig.front.status.get().run);
      expect(rig.front.status.get().result).toBeNull();
    });

    it('sends the intent as the request file has it: every key it was given, if_current, and no null', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const start = rig.front.run.start(
        {
          variant: 'small',
          params: { gain: 0.5, on: true },
          scenario: 'scenarios/s.yaml',
          disable: ['Logger'],
          enable: ['Spare'],
          manual: ['Dashboard'],
          strict: true,
          connect: { ETH_EXT: 'eth0' },
          time_policy: 'free',
        },
        { file: 'sim.yaml', waitUntil: 'accepted' },
      );
      const request = rig.http.expectOne('api/run');
      expect(request.request.body).toEqual({
        file: 'sim.yaml',
        variant: 'small',
        params: { gain: 0.5, on: true },
        scenario: 'scenarios/s.yaml',
        disable: ['Logger'],
        enable: ['Spare'],
        manual: ['Dashboard'],
        strict: true,
        connect: { ETH_EXT: 'eth0' },
        time_policy: 'free',
        if_current: { instance: 'x', run_id: null },
      });
      request.flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      await start;
    });

    it('rejects a start that got no answer as unknown', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const start = rig.front.run
        .start(undefined, { file: 'sim.yaml' })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').fail(HttpError.noAnswer('POST', 'api/run', 240_000));
      expect(await start).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
    });
  });

  describe('listing the scenarios', () => {
    const answer = (file: string) => ({
      file,
      directory: 'scenarios',
      found: true,
      scenarios: [{ path: 'scenarios/a.yaml', name: 'a.yaml', title: null }],
      truncated: false,
    });

    it('lists the scenarios of the file that is given, as the entries of the list', async () => {
      const rig = await open();
      const list = rig.front.scenarios({ file: 'sim.yaml' });
      const request = rig.http.expectOne('api/scenarios?file=sim.yaml');
      expect(request.request.method).toBe('GET');
      request.flush(answer('sim.yaml'));
      expect(await list).toEqual([{ path: 'scenarios/a.yaml', name: 'a.yaml', title: null }]);
    });

    it('asks for the start-up file when none is given (as run.start does), and rejects without one', async () => {
      const rig = await open({ ...(harness.app() as object), initial_file: 'start.yaml' });
      const list = rig.front.scenarios();
      rig.http.expectOne('api/scenarios?file=start.yaml').flush(answer('start.yaml'));
      expect(await list).toHaveLength(1);
      // The app example has no start-up file
      const bare = await open();
      await expect(bare.front.scenarios()).rejects.toMatchObject({
        code: 'no-file',
        outcome: 'refused',
      });
      bare.http.expectNone('api/scenarios');
    });

    it("rejects with the server's code as an ActionError", async () => {
      const rig = await open();
      const list = rig.front
        .scenarios({ file: 'gone.yaml' })
        .catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/scenarios?file=gone.yaml')
        .flush(
          { error: { code: 'unknown-file', message: 'no such file.', detail: null } },
          { status: 404, statusText: 'Not Found' },
        );
      expect(await list).toBeInstanceOf(ActionError);
      expect(await list).toMatchObject({ code: 'unknown-file' });
    });
  });

  describe('runtime & prepare', () => {
    it('tracks hello runtime, runtime WS notifications, and front.prepare()', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          instance: 'i1',
          allowed: serverAllowed(1, startOk, notRunning),
          runtime: { mode: 'hot', state: 'idle', config: null, reason: null, message: null },
        }),
      );
      expect(rig.front.runtime.get()).toMatchObject({ mode: 'hot', state: 'idle' });

      const prepPromise = rig.front.prepare({ file: 'b.yaml' });
      const prepReq = rig.http.expectOne('api/prepare');
      expect(prepReq.request.body).toEqual({ file: 'b.yaml' });
      prepReq.flush({ instance: 'i1' });
      await rig.deliver({
        type: 'runtime',
        runtime: { mode: 'hot', state: 'ready', config: 'b.yaml', reason: null, message: null },
      });
      const rt = await prepPromise;
      expect(rt).toMatchObject({ mode: 'hot', state: 'idle' });
      expect(rig.front.runtime.get()).toMatchObject({ state: 'ready', config: 'b.yaml' });

      await rig.deliver({
        type: 'runtime',
        runtime: {
          mode: 'cold',
          state: 'cold',
          config: 'fixed.yaml',
          reason: 'fixed-registry',
          message: 'fixed registry_uri',
        },
      });
      expect(rig.front.runtime.get()).toMatchObject({
        mode: 'cold',
        reason: 'fixed-registry',
      });
    });

    it('exposes configs(), recording(), returns RunHandle from run.start(), and rejects removed onStarted', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({ instance: 'i1', allowed: serverAllowed(1, startOk, notRunning) }),
        {
          type: 'synced',
          run_id: null,
          last_seq: null,
        },
      );
      const cfgPromise = rig.front.configs();
      rig.http.expectOne('api/configs').flush({
        files: [
          {
            path: 'simulation.yaml',
            modified: '2026-01-01T00:00:00Z',
            size: 12,
            simulation: true,
          },
        ],
        truncated: false,
      });
      const listed = await cfgPromise;
      expect(listed.files.map((f) => f.path)).toEqual(['simulation.yaml']);

      const recPromise = rig.front.recording();
      rig.http.expectOne('api/recording').flush({ recording: null });
      expect(await recPromise).toBeNull();

      // Removed onStarted option must be rejected with 0 HTTP.
      await expect(
        rig.front.run.start(
          { stop_at_ms: 100 },
          // @ts-expect-error No callback option on the current start API.
          { file: 'simulation.yaml', onStarted: () => undefined },
        ),
      ).rejects.toMatchObject({ outcome: 'refused', code: 'unknown-field' });
      rig.http.expectNone('api/run');

      const startPromise = rig.front.run.start(
        { stop_at_ms: 100 },
        { file: 'simulation.yaml', waitUntil: 'accepted' },
      );
      const runReq = rig.http.expectOne('api/run');
      runReq.flush({
        instance: 'i1',
        run_id: '42',
      });
      await rig.deliver({ type: 'session', session: summary({ file: 'simulation.yaml' }, '42') });
      const run = await startPromise;
      expect(run.run_id).toBe('42');
      expect(run.instance).toBe('i1');
    });
  });

  describe('scenario handover', () => {
    it('forwards after_scenario on run.start and check, unlocks writes on handover state, and keeps non-handover false', async () => {
      const rig = await open();
      const scenarioSummary = {
        file: 'scenarios/a.yaml',
        name: 'a',
        step_count: 1,
        steps: [],
        steps_omitted: 0,
        status: null,
        over_at_ms: null,
      };
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const checkPromise = rig.front.check(
        {
          scenario: 'scenarios/a.yaml',
          after_scenario: 'pause',
          record: ['Dashboard.dashboard.engine_speed'],
          record_after_fail_ms: 300,
          record_events: true,
          record_can: true,
        },
        { file: 'sim.yaml' },
      );
      const checkReq = rig.http.expectOne('api/check');
      expect(checkReq.request.body).toEqual({
        file: 'sim.yaml',
        disable: [],
        scenario: 'scenarios/a.yaml',
        after_scenario: 'pause',
        record: ['Dashboard.dashboard.engine_speed'],
        record_after_fail_ms: 300,
        record_events: true,
        record_can: true,
      });
      checkReq.flush({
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
          scenario: { file: 'scenarios/a.yaml', name: 'a', steps: 1, end_ms: 500 },
        },
      });
      await checkPromise;

      const startPromise = rig.front.run.start(
        {
          scenario: 'scenarios/a.yaml',
          after_scenario: 'pause',
          record: ['Dashboard.dashboard.engine_speed'],
          record_after_fail_ms: 300,
          record_events: true,
          record_can: true,
          speed: 'max',
        },
        { file: 'sim.yaml', waitUntil: 'accepted' },
      );
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toEqual({
        file: 'sim.yaml',
        disable: [],
        scenario: 'scenarios/a.yaml',
        after_scenario: 'pause',
        record: ['Dashboard.dashboard.engine_speed'],
        record_after_fail_ms: 300,
        record_events: true,
        record_can: true,
        speed: 'max',
        if_current: { instance: 'x', run_id: null },
      });
      runReq.flush({ instance: 'x', run_id: '1' });

      // Deliver session running with scenario-running write refusal
      await rig.deliver(
        {
          type: 'session',
          session: summary({
            speed: 'max',
            last_seq: 0,
            last_t_ms: 10,
            sim_ms: 100,
            launcher_state: stateEvent(
              1,
              { seq: 0, scenario: true, handed_over: false, scenario_over_at_ms: null },
              { write: refusal('scenario-running', 'scenario is running') },
            ),
            scenario: scenarioSummary,
          }),
        },
        { type: 'synced', run_id: '1', last_seq: 0 },
        {
          type: 'variables',
          run_id: '1',
          variables: {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Engine',
                connection_id: 1,
                variables: [
                  {
                    name: 'engine.offset',
                    type: 'real',
                    role: 'input',
                    writable: true,
                    builtin: false,
                    availability: 'active',
                    unit: 'rpm',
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
          },
        },
      );
      const startedRun = await startPromise;
      expect(startedRun.run_id).toBe('1');

      const variable = rig.front.variable({ peer: 'Engine', name: 'engine.offset' });
      expect(variable.get()).toMatchObject({
        can_write: false,
        why: { code: 'scenario-running' },
      });
      expect(rig.front.scenario.get()?.handed_over).toBe(false);

      // Handover state arrives
      await rig.deliver(
        event(
          stateEvent(
            2,
            {
              paused: true,
              paused_at_ms: 500,
              paused_at_ns: 500_000_000,
              time_epoch: 1,
              pacing: 'not-paced',
              scenario: true,
              handed_over: true,
              scenario_over_at_ms: 500,
            },
            {
              pause: refusal('paused', 'already paused'),
              resume: ok,
              step: { ...ok, min_ms: 10, max_ms: 5000 },
              run_until: ok,
              speed: { ...ok, min: 0.5, max: 100, fastest: true },
              stop: ok,
              write: ok,
            },
          ),
        ),
      );

      expect(rig.front.status.get()).toMatchObject({ run: 'paused', result: null });
      expect(rig.front.clock.get().sim_ms).toBe(500);
      expect(rig.front.scenario.get()).toMatchObject({
        status: 'passed',
        handed_over: true,
        over_at_ms: 500,
      });
      expect(rig.front.controls.get().pause.reason?.code).toBe('paused');
      expect(rig.front.controls.get().resume.ok).toBe(true);
      expect(rig.front.controls.get().step.ok).toBe(true);
      expect(rig.front.controls.get().run_until.ok).toBe(true);
      expect(rig.front.controls.get().speed.ok).toBe(true);
      expect(rig.front.controls.get().stop.ok).toBe(true);
      expect(variable.get()).toMatchObject({ can_write: true, why: null, block: null });

      // Manual write (with allowPausedWait while handed over paused) + step succeed on the same run
      const writePromise = variable.write(25, { allowPausedWait: true });
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 25 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      });
      writeReq.flush({ run_id: '1', operation: 1 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 500, late: false, reason: null } },
      });
      await writePromise;

      const stepPromise = rig.front.time.step(100);
      const stepReq = rig.http.expectOne('api/time');
      expect(stepReq.request.body).toMatchObject({
        run_id: '1',
        command: 'step',
        ms: 100,
        if_time_epoch: 1,
        wait: true,
      });
      stepReq.flush({
        run_id: '1',
        command: { command: 'step', ms: 100 },
        decision: {
          accepted: true,
          command: 'step',
          id: 1,
          seq: 20,
          reason: null,
          message: null,
          ms: 100,
          at_ms: 600,
          time_epoch: 2,
        },
      });
      await rig.deliver(
        event(
          stateEvent(
            3,
            {
              paused: true,
              paused_at_ms: 600,
              paused_at_ns: 600_000_000,
              time_epoch: 2,
              pacing: 'not-paced',
              scenario: true,
              handed_over: true,
              scenario_over_at_ms: 500,
            },
            {
              pause: refusal('paused', 'already paused'),
              resume: ok,
              step: { ...ok, min_ms: 10, max_ms: 5000 },
              write: ok,
            },
          ),
        ),
      );
      await expect(stepPromise).resolves.toEqual({
        from_ms: 500,
        to_ms: 600,
        delta_ms: 100,
        from_ns: 500_000_000n,
        to_ns: 600_000_000n,
        initial_hold: false,
      });
      expect(rig.front.clock.get().sim_ms).toBe(600);

      // Stale session summary after live handover must not clear front.scenario.handed_over
      await rig.deliver({
        type: 'session',
        session: summary({
          speed: 'max',
          last_seq: 21,
          last_t_ms: 20,
          sim_ms: 600,
          launcher_state: stateEvent(
            1,
            { seq: 0, scenario: true, handed_over: false, scenario_over_at_ms: null },
            { write: refusal('scenario-running', 'scenario is running') },
          ),
          scenario: { ...scenarioSummary, handed_over: false },
        }),
      });
      expect(rig.front.scenario.get()).toMatchObject({
        status: 'passed',
        handed_over: true,
        over_at_ms: 500,
      });
      expect(variable.get()).toMatchObject({ can_write: true, why: null, block: null });
    });
  });

  describe('front.timeline() and front.dashboard()', () => {
    it('fetches timeline by default timelineUrl, runId, or relative url, and does not write status.problem', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({ version: '0.7.0', allowed: serverAllowed(1, startOk, notRunning) }),
        { type: 'synced', run_id: null, last_seq: null },
      );

      // No timeline yet -> no-timeline
      await expect(rig.front.timeline()).rejects.toMatchObject({
        code: 'no-timeline',
        outcome: 'refused',
      });
      expect(rig.front.status.get().problem).toBeNull();

      // Deliver ended session with timeline_url (with leading /)
      await rig.deliver({
        type: 'session',
        session: summary({ timeline_url: '/api/timeline/42' }, '42'),
      });
      const defaultTl = rig.front.timeline();
      const defaultReq = rig.http.expectOne('api/timeline/42');
      expect(defaultReq.request.method).toBe('GET');
      defaultReq.flush({ version: 1, run_id: '42' });
      await expect(defaultTl).resolves.toEqual({ version: 1, run_id: '42' });

      // Explicit runId encodes special characters
      const byId = rig.front.timeline({ runId: 'run/7?x=1' });
      const byIdReq = rig.http.expectOne('api/timeline/run%2F7%3Fx%3D1');
      byIdReq.flush({ version: 1, run_id: 'run/7?x=1' });
      await expect(byId).resolves.toEqual({ version: 1, run_id: 'run/7?x=1' });

      // Explicit relative url (with and without leading /)
      const byUrl1 = rig.front.timeline({ url: '/api/timeline/custom' });
      rig.http.expectOne('api/timeline/custom').flush({ ok: 1 });
      await expect(byUrl1).resolves.toEqual({ ok: 1 });

      const byUrl2 = rig.front.timeline({ url: 'api/timeline/custom2' });
      rig.http.expectOne('api/timeline/custom2').flush({ ok: 2 });
      await expect(byUrl2).resolves.toEqual({ ok: 2 });

      // HTTP failure maps via actionError and does NOT touch status.problem
      const missing = rig.front.timeline({ runId: '999' }).catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/timeline/999')
        .flush(
          { error: { code: 'not-found', message: 'timeline missing', detail: null } },
          { status: 404, statusText: 'Not Found' },
        );
      expect(await missing).toMatchObject({ code: 'not-found', outcome: 'refused' });
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('rejects cross-origin/invalid timeline urls, conflicting options, and handles AbortSignal', async () => {
      const rig = await open();

      // Cross-origin, scheme, protocol-relative, backslash, control-char, and empty urls refused with 0 HTTP requests
      for (const badUrl of [
        'http://evil.test/api/timeline/1',
        'https://evil.test/api/timeline/1',
        '/https://evil.test/api/timeline/1',
        '/http://evil.test/api/timeline/1',
        '/http:evil.test/api/timeline/1',
        '/ http:evil.test',
        '/  http:evil.test/api/timeline/1',
        '/https:evil.test',
        '/ /evil.test',
        ' http://evil.test/api/timeline/1',
        '//evil.test/api/timeline/1',
        '///evil.test/api/timeline/1',
        '/\\evil.test/api/timeline/1',
        '\\evil.test/api/timeline/1',
        'ht\ttp://evil.test/api/timeline/1',
        'ht\ntps://evil.test/api/timeline/1',
        'ht\rtps://evil.test/api/timeline/1',
        '/\t//evil.test/api/timeline/1',
        '/\n//evil.test/api/timeline/1',
        '\u0001//evil.test/api/timeline/1',
        '\u0000https://evil.test/api/timeline/1',
        'javascript:alert(1)',
        'data:text/plain,1',
        '',
        '   ',
        '/',
      ]) {
        await expect(rig.front.timeline({ url: badUrl })).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
      }

      await expect(
        rig.front.timeline({ runId: '1', url: 'api/timeline/1' } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(rig.front.timeline({ run_id: '1' } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      await expect(rig.front.timeline(null as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.timeline({ runId: '' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.timeline({ signal: {} as never })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      rig.http.verify();

      // Pre-aborted signal
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        rig.front.timeline({ runId: '1', signal: preAborted.signal }),
      ).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      rig.http.verify();

      // In-flight abort with FakeHttp
      const ac = new AbortController();
      const inFlight = rig.front.timeline({ runId: '1', signal: ac.signal });
      rig.http.expectOne('api/timeline/1');
      ac.abort();
      await expect(inFlight).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });

      // In-flight abort through real fetchTransport (status 0, !timedOut, signal.aborted)
      const fakeWs = new FakeWebSockets();
      const httpsRequests: string[] = [];
      const transport = fetchTransport({
        baseUrl: 'https://127.0.0.1:8765/',
        token: 'tok',
        fetch: ((url: string, init?: RequestInit) => {
          httpsRequests.push(url);
          if (url.endsWith('/api/app')) {
            return Promise.resolve(
              new Response(JSON.stringify(harness.app()), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }) as typeof globalThis.fetch,
      });
      const frontWithFetch = await connectWithTransport({
        baseUrl: 'https://127.0.0.1:8765/',
        token: 'tok',
        waitForSync: false,
        http: transport,
        socket: fakeWs.factory,
      });
      try {
        for (const badHttpsUrl of [
          '/ http:evil.test',
          '/  http:evil.test/api/timeline/1',
          '/ /evil.test',
        ]) {
          await expect(frontWithFetch.timeline({ url: badHttpsUrl })).rejects.toMatchObject({
            code: 'invalid-argument',
            outcome: 'refused',
          });
        }
        expect(httpsRequests).toEqual(['https://127.0.0.1:8765/api/app']);

        const acFetch = new AbortController();
        const fetchTl = frontWithFetch.timeline({ runId: '5', signal: acFetch.signal });
        acFetch.abort();
        await expect(fetchTl).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });
      } finally {
        frontWithFetch.close();
      }
    });

    it('reads dashboard for explicit file or initial_file, validates options, and does not write status.problem', async () => {
      const answer = {
        file: 'start.yaml',
        path: 'start.dashboard.yaml',
        found: true,
        dashboard: { title: 'Bench', sections: [], panels: [] },
        errors: [],
      };
      const rig = await open({ ...(harness.app() as object), initial_file: 'start.yaml' });
      const dashDefault = rig.front.dashboard();
      const reqDefault = rig.http.expectOne('api/dashboard?file=start.yaml');
      expect(reqDefault.request.method).toBe('GET');
      reqDefault.flush(answer);
      await expect(dashDefault).resolves.toMatchObject({ file: 'start.yaml', found: true });

      const dashExplicit = rig.front.dashboard({ file: 'other.yaml' });
      rig.http
        .expectOne('api/dashboard?file=other.yaml')
        .flush({ ...answer, file: 'other.yaml', found: false, dashboard: null });
      await expect(dashExplicit).resolves.toMatchObject({ file: 'other.yaml', found: false });

      // Without initial_file -> no-file
      const bare = await open();
      await expect(bare.front.dashboard()).rejects.toMatchObject({
        code: 'no-file',
        outcome: 'refused',
      });

      // Invalid options
      await expect(bare.front.dashboard({ path: 'a.yaml' } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      await expect(bare.front.dashboard(null as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(bare.front.dashboard({ file: '' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });

      // Server error maps via actionError and does not write status.problem
      const errDash = rig.front
        .dashboard({ file: 'bad.yaml' })
        .catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/dashboard?file=bad.yaml')
        .flush(
          { error: { code: 'unknown-file', message: 'not found', detail: null } },
          { status: 404, statusText: 'Not Found' },
        );
      expect(await errDash).toMatchObject({ code: 'unknown-file', outcome: 'refused' });
      expect(rig.front.status.get().problem).toBeNull();
    });
  });

  describe('RunHandle.ready() and RunHandle.done() (moved from FrontRun)', () => {
    const endedSummary = (
      okResult: boolean,
      message: string,
      end: 'stopped' | 'error' = 'stopped',
    ) =>
      summary({
        state: 'ended',
        phase: 'ended',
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
          end,
          result: okResult ? 'ok' : 'error',
          ok: okResult,
          message,
          scenario: null,
        },
        allowed: serverAllowed(5, startOk, notRunning),
      });

    const crashedSummary = () =>
      summary({
        state: 'ended',
        phase: 'running',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 139,
          signal: null,
          silent_s: null,
        },
        result: null,
        allowed: serverAllowed(5, startOk, notRunning),
      });

    it('RunHandle.ready() resolves on running or paused (after starting/waiting) and rejects on crash, end, stopping, link failure, or close', async () => {
      // 1. starting -> waiting -> running (waitForVariables: false checks run state only; default checks catalog ready/off too)
      const rig = await open();
      await rig.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const run1 = rig.front.run.current()!;
      expect(run1).not.toBeNull();
      expect(rig.front.status.get().run).toBe('starting');
      const readyP = run1.ready({ waitForVariables: false });
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting' }),
      });
      expect(rig.front.status.get().run).toBe('waiting');
      await rig.deliver(event(stateEvent(1)));
      await expect(readyP).resolves.toMatchObject({ run: 'running', run_id: '1' });

      // 2. Already paused resolves immediately (with waitForVariables: false)
      await rig.deliver(event(pausedState(2, 100)));
      await expect(run1.ready({ waitForVariables: false })).resolves.toMatchObject({
        run: 'paused',
      });

      // 3. Crashed during startup rejects immediately with launcher-crashed
      const rigCrash = await open();
      await rigCrash.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const crashP = rigCrash.front.run
        .current()!
        .ready()
        .catch((e: unknown) => e as ActionError);
      await rigCrash.deliver({ type: 'session', session: crashedSummary() });
      const crashErr = await crashP;
      expect(crashErr).toBeInstanceOf(ActionError);
      expect(crashErr).toMatchObject({ code: 'launcher-crashed', outcome: 'refused' });
      expect((crashErr as ActionError).message).toContain('exit code 139');

      // 4. Ended with ok:false -> run-failed; ended with ok:true -> ended
      const rigFail = await open();
      await rigFail.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const failP = rigFail.front.run
        .current()!
        .ready()
        .catch((e: unknown) => e as ActionError);
      await rigFail.deliver({
        type: 'session',
        session: endedSummary(false, 'participant exited early', 'error'),
      });
      expect(await failP).toMatchObject({
        code: 'run-failed',
        message: 'participant exited early',
        outcome: 'refused',
      });

      const rigOkEnd = await open();
      await rigOkEnd.deliver(
        helloMsg({
          version: '0.7.0',
          session: endedSummary(true, 'finished cleanly', 'stopped'),
          allowed: serverAllowed(1, startOk, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const endedHandle = rigOkEnd.front.run.attach({ instance: 'x', run_id: '1' });
      await expect(endedHandle.ready()).rejects.toMatchObject({
        code: 'ended',
        message: 'finished cleanly',
        outcome: 'refused',
      });

      // 5. stopping -> stopping (current() is null while stopping; attach(target) rejects 'stopping')
      const rigStop = await running();
      const stopHandle = rigStop.front.run.current()!;
      await rigStop.deliver({ type: 'session', session: summary({ stop: 'requested' }) });
      expect(rigStop.front.run.current()).toBeNull();
      await expect(stopHandle.ready()).rejects.toMatchObject({
        code: 'stopping',
        outcome: 'refused',
      });

      // 6. Link offline rejects immediately with 'offline'
      const rigOff = await open();
      await rigOff.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const offP = rigOff.front.run
        .current()!
        .ready()
        .catch((e: unknown) => e as ActionError);
      rigOff.socket.fail();
      expect(await offP).toMatchObject({ code: 'offline', outcome: 'refused' });

      // 7. close() while waiting and after close rejects with 'closed' (refused), NEVER 'offline'
      const rigClose = await open();
      await rigClose.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const closeHandle = rigClose.front.run.current()!;
      const closeP = closeHandle.ready().catch((e: unknown) => e as ActionError);
      rigClose.front.close();
      expect(await closeP).toMatchObject({ code: 'closed', outcome: 'refused' });
      await expect(closeHandle.ready()).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });

      // 8. Composes caller failIf and validates options
      const rigCallerFail = await open();
      await rigCallerFail.deliver(
        helloMsg({
          version: '0.7.0',
          session: summary({ phase: 'starting' }),
          allowed: serverAllowed(1, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );
      const callerHandle = rigCallerFail.front.run.current()!;
      const callerFailP = callerHandle
        .ready({ failIf: (s) => (s.run === 'waiting' ? 'stopped on waiting' : null) })
        .catch((e: unknown) => e as ActionError);
      await rigCallerFail.deliver({ type: 'session', session: summary({ phase: 'waiting' }) });
      expect(await callerFailP).toMatchObject({
        code: 'failed',
        message: 'stopped on waiting',
        outcome: 'refused',
      });
      await expect(callerHandle.ready({ bogus: 1 } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
    });

    it('RunHandle.done() resolves with FrontResult on ended/crashed and rejects on link failure, close (unknown), abort, or timeout', async () => {
      // 1. Resolves on ended (ok: true)
      const rig = await running();
      const doneP = rig.front.run.current()!.done();
      await rig.deliver({
        type: 'session',
        session: endedSummary(true, 'scenario passed', 'stopped'),
      });
      await expect(doneP).resolves.toEqual({
        end: 'stopped',
        scenario: null,
        ok: true,
        message: 'scenario passed',
      });

      // 2. Resolves on crashed with FrontResult (ok: false, end: 'crashed')
      const rigCrash = await running();
      const crashDoneP = rigCrash.front.run.current()!.done();
      await rigCrash.deliver({ type: 'session', session: crashedSummary() });
      const crashResult = await crashDoneP;
      expect(crashResult).toMatchObject({ end: 'crashed', ok: false, scenario: null });
      expect(crashResult.message).toContain('exit code 139');

      // 3. Rejects immediately on offline
      const rigOff = await running();
      const offDoneP = rigOff.front.run
        .current()!
        .done()
        .catch((e: unknown) => e as ActionError);
      rigOff.socket.fail();
      expect(await offDoneP).toMatchObject({ code: 'offline', outcome: 'refused' });

      // 4. Rejects on close() before or during wait with code 'closed' and outcome 'unknown' (NEVER 'offline')
      const rigClose = await running();
      const closeHandle = rigClose.front.run.current()!;
      const closeDoneP = closeHandle.done().catch((e: unknown) => e as ActionError);
      rigClose.front.close();
      expect(await closeDoneP).toMatchObject({ code: 'closed', outcome: 'unknown' });
      await expect(closeHandle.done()).rejects.toMatchObject({
        code: 'closed',
        outcome: 'unknown',
      });

      // 5. Composes caller failIf, supports timeoutMs & signal, validates options
      const rigOpts = await running();
      const optsHandle = rigOpts.front.run.current()!;
      const ac = new AbortController();
      const abortP = optsHandle.done({ signal: ac.signal }).catch((e: unknown) => e as ActionError);
      ac.abort();
      expect(await abortP).toMatchObject({ code: 'aborted', outcome: 'unknown' });

      const timeoutP = optsHandle.done({ timeoutMs: 250 }).catch((e: unknown) => e as ActionError);
      await vi.advanceTimersByTimeAsync(250);
      expect(await timeoutP).toMatchObject({ code: 'timeout', outcome: 'unknown' });

      const failIfP = optsHandle
        .done({
          failIf: (s) =>
            s.run === 'paused' ? { code: 'unexpected-pause', message: 'paused' } : null,
        })
        .catch((e: unknown) => e as ActionError);
      await rigOpts.deliver(event(pausedState(2, 500)));
      expect(await failIfP).toMatchObject({
        code: 'unexpected-pause',
        message: 'paused',
        outcome: 'refused',
      });

      await expect(optsHandle.done({ failIf: 123 as never })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
    });

    it('start() sync close() inside low.run.starting, front.status, and front.controls subscribers leaks 0 sends, rejects closed/refused, and emits 0 unhandled rejections', async () => {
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
      const syncIdle = async () => {
        const rig = await open();
        await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
          type: 'synced',
          run_id: null,
          last_seq: null,
        });
        return rig;
      };
      try {
        // 1. Sync close inside low.run.starting subscriber
        const rig1 = await syncIdle();
        const unsub1 = getLowClient(rig1.front).run.starting.subscribe((starting) => {
          if (starting) rig1.front.close();
        });
        await expect(rig1.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        unsub1();
        expect(getLowClient(rig1.front).run.starting.get()).toBe(false);
        rig1.http.expectNone('api/run');

        // 2. Sync close inside front.status subscriber (triggered by problem === null / busy change)
        const rig2 = await syncIdle();
        const badIntent = { scenaro: 'x' } as unknown as Parameters<typeof rig2.front.run.start>[0];
        await expect(rig2.front.run.start(badIntent, { file: 'sim.yaml' })).rejects.toThrow();
        expect(rig2.front.status.get().problem).not.toBeNull();
        const unsub2 = rig2.front.status.subscribe((status) => {
          if (status.problem === null) rig2.front.close();
        });
        await expect(rig2.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        unsub2();
        expect(getLowClient(rig2.front).run.starting.get()).toBe(false);
        rig2.http.expectNone('api/run');

        // 3. Sync close inside front.controls subscriber (triggered by busy('start'))
        const rig3 = await syncIdle();
        const unsub3 = rig3.front.controls.subscribe((controls) => {
          if (controls.start.reason?.code === 'busy') rig3.front.close();
        });
        await expect(rig3.front.run.start({}, { file: 'sim.yaml' })).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        unsub3();
        expect(getLowClient(rig3.front).run.starting.get()).toBe(false);
        rig3.http.expectNone('api/run');

        // 4. Re-entrant start() inside front.controls subscriber rejects 'busy' with only 1 send
        const rig4 = await syncIdle();
        let reentrant: Promise<unknown> | null = null;
        const unsub4 = rig4.front.controls.subscribe((controls) => {
          if (controls.start.reason?.code === 'busy' && reentrant === null) {
            reentrant = rig4.front.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
          }
        });
        const outer = rig4.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
        unsub4();
        expect(reentrant).not.toBeNull();
        expect(await reentrant).toMatchObject({ code: 'busy', outcome: 'refused' });
        rig4.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
        rig4.http.expectNone('api/run');
        await rig4.deliver({ type: 'session', session: summary({}, '1') });
        await outer;

        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        nodeProc?.off?.('unhandledRejection', onUnhandled);
      }
    });

    it('B1.4a (updated PR4a): idle sync front.run.stop() inside front.controls subscriber during unobserved start() refuses starting/refused with 0 stops', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      let syncStop: Promise<unknown> | null = null;
      const unsub = rig.front.controls.subscribe((controls) => {
        if (controls.start.reason?.code === 'busy' && syncStop === null) {
          syncStop = rig.front.run.stop().catch((e: unknown) => e);
        }
      });

      const start = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      unsub();
      expect(syncStop).not.toBeNull();
      expect(await syncStop).toMatchObject({ code: 'starting', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({}, '1') });
      const run = await start;
      expect(run.run_id).toBe('1');
      rig.http.expectNone('api/stop-session');
    });

    it('B1.4b (updated PR4a): after ended run 1, sync front.run.stop() inside front.controls subscriber during start() refuses starting/refused with 0 stops', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: endedSummary(true, 'done', 'stopped'),
          allowed: serverAllowed(2, startOk, notRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );

      let syncStop: Promise<unknown> | null = null;
      const unsub = rig.front.controls.subscribe((controls) => {
        if (controls.start.reason?.code === 'busy' && syncStop === null) {
          syncStop = rig.front.run.stop().catch((e: unknown) => e);
        }
      });

      const start = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
      unsub();
      expect(syncStop).not.toBeNull();
      expect(await syncStop).toMatchObject({ code: 'starting', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({}, '2') });
      const run = await start;
      expect(run.run_id).toBe('2');
      rig.http.expectNone('api/stop-session');
    });

    it('B1.3/B1.3c: start() and stop() settle immediately as closed/unknown on front.close() after handoff to unresponsive transports, reset low.run state, and ignore late errors', async () => {
      // Case 1: unresponsive api/run transport
      const fake1 = new FakeWebSockets();
      let startSignal: AbortSignalLike | undefined;
      let startDone: Parameters<HttpTransport>[1] | undefined;
      let startSent = 0;
      const front1 = await (async () => {
        const p = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 't',
          waitForSync: false,
          socket: fake1.factory,
          http: (req, done) => {
            if (req.path === 'api/app') {
              done({ ok: true, body: harness.app() });
              return;
            }
            if (req.path === 'api/run') {
              startSent += 1;
              startSignal = req.signal;
              startDone = done;
              // Unresponsive transport: intentionally ignores req.signal abort.
              return;
            }
            done({ ok: false, error: new HttpError(404, 'Not Found', null) });
          },
        });
        const f = await p;
        fake1.last().open();
        fake1
          .last()
          .send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
        fake1.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(100);
        return f;
      })();

      const starting = front1.run.start({}, { file: 'sim.yaml' });
      expect(startSent).toBe(1);
      expect(startSignal?.aborted).toBe(false);
      expect(getLowClient(front1).run.starting.get()).toBe(true);

      front1.close();
      expect(startSignal?.aborted).toBe(true);
      await expect(starting).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
      expect(getLowClient(front1).run.starting.get()).toBe(false);
      expect(getLowClient(front1).run.error.get()).toBeNull();

      // Late transport error callback after close MUST NOT mutate low.run.error.
      startDone?.({ ok: false, error: new HttpError(500, 'late error', null) });
      expect(getLowClient(front1).run.error.get()).toBeNull();
      expect(getLowClient(front1).run.starting.get()).toBe(false);

      // Case 2: unresponsive api/stop-session transport
      const fake2 = new FakeWebSockets();
      let stopSignal: AbortSignalLike | undefined;
      let stopDone: Parameters<HttpTransport>[1] | undefined;
      let stopSent = 0;
      const front2 = await connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 't',
        waitForSync: false,
        socket: fake2.factory,
        http: (req, done) => {
          if (req.path === 'api/app') {
            done({ ok: true, body: harness.app() });
            return;
          }
          if (req.path === 'api/stop-session') {
            stopSent += 1;
            stopSignal = req.signal;
            stopDone = done;
            // Unresponsive transport: intentionally ignores req.signal abort.
            return;
          }
          done({ ok: false, error: new HttpError(404, 'Not Found', null) });
        },
      });
      fake2.last().open();
      fake2.last().send(
        helloMsg({
          stream_seq: 1,
          session: summary({}),
          allowed: serverAllowed(1, startOk, ok),
        }),
      );
      fake2.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(100);

      const stopping = front2.run.stop();
      expect(stopSent).toBe(1);
      expect(stopSignal?.aborted).toBe(false);
      expect(getLowClient(front2).run.stopping.get()).toBe('stop');

      front2.close();
      expect(stopSignal?.aborted).toBe(true);
      await expect(stopping).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
      expect(getLowClient(front2).run.stopping.get()).toBeNull();
      expect(getLowClient(front2).run.error.get()).toBeNull();

      // Late transport error callback after close MUST NOT mutate low.run.error.
      stopDone?.({ ok: false, error: new HttpError(500, 'late stop error', null) });
      expect(getLowClient(front2).run.error.get()).toBeNull();
      expect(getLowClient(front2).run.stopping.get()).toBeNull();
    });

    describe('external review Finding 1: fix stop/forceStop target before waitForSync on reconnect', () => {
      async function setupReconnectingRun(options: { stopRequested?: boolean } = {}) {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        let stopSends = 0;
        const transport: HttpTransport = (req, done) => {
          if (req.path === 'api/stop-session') stopSends += 1;
          http.transport(req, done);
        };
        const connectP = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: transport,
          socket: fake.factory,
          answerTimeoutMs: 1000,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(harness.app());
        const front = await connectP;
        const oldSocket = fake.last();
        oldSocket.open();
        oldSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary(options.stopRequested ? { stop: 'requested' } : {}, '1'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        oldSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);
        expect(front.status.get().link).toBe('online');
        expect(getLowClient(front).session.currentTarget()).toEqual({ instance: 'x', run_id: '1' });

        // Drop WS #1 and open reconnect WS #2 (before hello + synced -> link === 'connecting')
        oldSocket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(500);
        const newSocket = fake.last();
        expect(newSocket).not.toBe(oldSocket);
        newSocket.open();
        expect(front.status.get().link).toBe('connecting');
        expect(getLowClient(front).session.currentTarget()).toEqual({ instance: 'x', run_id: '1' });

        return {
          front,
          http,
          newSocket,
          getStopSends: () => stopSends,
        };
      }

      it('refuses untargeted stop() and forceStop() queued during reconnect connecting when server switches to Run B (x-2) with 0 sends', async () => {
        const ctx = await setupReconnectingRun();
        const stopP = ctx.front.run.stop().catch((e: unknown) => e);
        const forceP = ctx.front.run.forceStop().catch((e: unknown) => e);
        expect(ctx.getStopSends()).toBe(0);

        ctx.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({}, '2'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        ctx.newSocket.send({ type: 'synced', stream_seq: 2, run_id: '2', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await stopP).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(await forceP).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getStopSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.front.close();
      });

      it('refuses untargeted forceStop() queued during reconnect connecting while Run A was stopping when server switches to Run B (x-2) with 0 sends', async () => {
        const ctx = await setupReconnectingRun({ stopRequested: true });
        expect(ctx.front.status.get().run).toBe('stopping');
        const forceP = ctx.front.run.forceStop().catch((e: unknown) => e);
        expect(ctx.getStopSends()).toBe(0);

        ctx.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({ stop: 'requested' }, '2'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        ctx.newSocket.send({ type: 'synced', stream_seq: 2, run_id: '2', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await forceP).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getStopSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.front.close();
      });

      it('still sends 1 stop/forceStop targeting Run A when reconnect returns to the same Run A (x-1)', async () => {
        const ctx1 = await setupReconnectingRun();
        const stopP = ctx1.front.run.stop();
        expect(ctx1.getStopSends()).toBe(0);

        ctx1.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({}, '1'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        ctx1.newSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(ctx1.getStopSends()).toBe(1);
        const req1 = ctx1.http.expectOne('api/stop-session');
        expect(req1.request.body).toEqual({ force: false, instance: 'x', run_id: '1' });
        req1.flush({ instance: 'x', run_id: '1' });
        await expect(stopP).resolves.toBeUndefined();
        ctx1.front.close();

        const ctx2 = await setupReconnectingRun({ stopRequested: true });
        const forceP = ctx2.front.run.forceStop();
        expect(ctx2.getStopSends()).toBe(0);

        ctx2.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({ stop: 'requested' }, '1'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        ctx2.newSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(ctx2.getStopSends()).toBe(1);
        const req2 = ctx2.http.expectOne('api/stop-session');
        expect(req2.request.body).toEqual({ force: true, instance: 'x', run_id: '1' });
        req2.flush({ instance: 'x', run_id: '1' });
        await expect(forceP).resolves.toBeUndefined();
        ctx2.front.close();
      });

      it('refuses untargeted stop() and forceStop() with 0 sends when reconnect delivers hello(null)', async () => {
        const ctx = await setupReconnectingRun();
        const stopP = ctx.front.run.stop().catch((e: unknown) => e);
        const forceP = ctx.front.run.forceStop().catch((e: unknown) => e);
        expect(ctx.getStopSends()).toBe(0);

        ctx.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: null,
            allowed: serverAllowed(1, startOk, notRunning),
          }),
        );
        ctx.newSocket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(100);

        expect(await stopP).toMatchObject({ outcome: 'refused' });
        expect(await forceP).toMatchObject({ outcome: 'refused' });
        expect(ctx.getStopSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.front.close();
      });

      it('dedup safety: stop() #1 on Run A and stop() #2 after hello(Run B) before synced do not share promises (#1 refused, #2 stops Run B)', async () => {
        const ctx = await setupReconnectingRun();
        const stop1 = ctx.front.run.stop().catch((e: unknown) => e);
        const force1 = ctx.front.run.forceStop().catch((e: unknown) => e);
        expect(ctx.getStopSends()).toBe(0);

        // Reconnect delivers hello(Run B) BEFORE synced -> link is still 'connecting', target is now Run B
        ctx.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({}, '2'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        await vi.advanceTimersByTimeAsync(100);
        expect(ctx.front.status.get().link).toBe('connecting');
        expect(getLowClient(ctx.front).session.currentTarget()).toEqual({
          instance: 'x',
          run_id: '2',
        });

        // Caller now clicks stop() / forceStop() for Run B before synced completes
        const stop2 = ctx.front.run.stop();
        const force2 = ctx.front.run.forceStop();
        expect(ctx.getStopSends()).toBe(0);

        // Now synced arrives
        ctx.newSocket.send({ type: 'synced', stream_seq: 2, run_id: '2', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await stop1).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(await force1).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getStopSends()).toBe(2);
        const reqs = ctx.http.requests.filter((r) => r.request.path === 'api/stop-session');
        expect(reqs).toHaveLength(2);
        expect(reqs[0].request.body).toEqual({ force: false, instance: 'x', run_id: '2' });
        expect(reqs[1].request.body).toEqual({ force: true, instance: 'x', run_id: '2' });
        reqs[0].flush({ instance: 'x', run_id: '2' });
        reqs[1].flush({ instance: 'x', run_id: '2' });
        await expect(stop2).resolves.toBeUndefined();
        await expect(force2).resolves.toBeUndefined();
        ctx.front.close();
      });

      it('1E-3: stop() and forceStop() during reconnect connecting reject rejected/refused (not session-changed) when hello(Run B) is followed by error: unauthorized', async () => {
        const ctx = await setupReconnectingRun();
        const stopP = ctx.front.run.stop().catch((e: unknown) => e);
        const forceP = ctx.front.run.forceStop().catch((e: unknown) => e);
        expect(ctx.getStopSends()).toBe(0);

        // Reconnect delivers hello(Run B) before synced, then auth rejection error.
        ctx.newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: summary({}, '2'),
            allowed: serverAllowed(1, startOk, ok),
          }),
        );
        ctx.newSocket.send({
          type: 'error',
          run_id: null,
          code: 'unauthorized',
          message: 'bad token',
          detail: null,
        });
        await vi.advanceTimersByTimeAsync(100);

        expect(await stopP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(await forceP).toMatchObject({ code: 'rejected', outcome: 'refused' });
        expect(ctx.getStopSends()).toBe(0);
        ctx.http.expectNone('api/stop-session');
        ctx.front.close();
      });

      it('PR3a Order 2: argless stop() and forceStop() emit 0 POSTs to Run B when status(online) injects session(B) on synced(A)', async () => {
        for (const method of ['stop', 'forceStop'] as const) {
          const fake = new FakeWebSockets();
          const http = new FakeHttp();
          const sentBodies: Record<string, unknown>[] = [];
          const transport: HttpTransport = (req, done) => {
            if (req.path === 'api/stop-session') {
              sentBodies.push(structuredClone(req.body as Record<string, unknown>));
            }
            http.transport(req, done);
          };
          const connectP = connectWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            waitForSync: false,
            batchMs: 0,
            http: transport,
            socket: fake.factory,
            answerTimeoutMs: 1000,
            onError: (e) => {
              throw e;
            },
          });
          http.expectOne('api/app').flush(harness.app());
          const front = await connectP;
          const ws1 = fake.last();
          ws1.open();
          ws1.send(
            helloMsg({
              stream_seq: 1,
              instance: 'x',
              session: summary({}, 'x-1'),
              allowed: serverAllowed(1, startOk, ok),
            }),
          );
          ws1.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
          await vi.advanceTimersByTimeAsync(0);

          // Disconnect and reconnect unsynced on Run A
          ws1.close(1006, 'drop');
          await vi.advanceTimersByTimeAsync(500);
          const ws2 = fake.last();
          ws2.open();
          ws2.send(
            helloMsg({
              stream_seq: 1,
              instance: 'x',
              session: summary({}, 'x-1'),
              allowed: serverAllowed(1, startOk, ok),
            }),
          );
          await vi.advanceTimersByTimeAsync(0);

          let injected = false;
          const unsub = front.status.subscribe((s) => {
            if (!injected && s.link === 'online') {
              injected = true;
              ws2.send({ type: 'session', stream_seq: 3, session: summary({}, 'x-2') });
            }
          });

          const p = front.run[method]().catch((e: unknown) => e);
          ws2.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
          await vi.advanceTimersByTimeAsync(0);

          expect(injected).toBe(true);
          expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
          expect(sentBodies).toHaveLength(0);
          http.expectNone('api/stop-session');

          // Legitimate stop on Run B still succeeds
          const legitP = front.run[method]();
          const req = http.expectOne('api/stop-session');
          expect(req.request.body).toEqual({
            force: method === 'forceStop',
            instance: 'x',
            run_id: 'x-2',
          });
          req.flush({ instance: 'x', run_id: 'x-2' });
          await expect(legitP).resolves.toBeUndefined();
          unsub();
          front.close();
        }
      });

      it('PR3a Setup A: argless stop() and forceStop() emit 0 POSTs to Run B on queueMicrotask session(B)+close(1006) after synced(A)', async () => {
        for (const method of ['stop', 'forceStop'] as const) {
          const fake = new FakeWebSockets();
          const http = new FakeHttp();
          const sentBodies: Record<string, unknown>[] = [];
          const transport: HttpTransport = (req, done) => {
            if (req.path === 'api/stop-session') {
              sentBodies.push(structuredClone(req.body as Record<string, unknown>));
            }
            http.transport(req, done);
          };
          const connectP = connectWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            waitForSync: false,
            batchMs: 0,
            http: transport,
            socket: fake.factory,
            answerTimeoutMs: 1000,
            onError: (e) => {
              throw e;
            },
          });
          http.expectOne('api/app').flush(harness.app());
          const front = await connectP;
          const ws1 = fake.last();
          ws1.open();
          ws1.send(
            helloMsg({
              stream_seq: 1,
              instance: 'x',
              session: summary({}, 'x-1'),
              allowed: serverAllowed(1, startOk, ok),
            }),
          );
          ws1.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
          await vi.advanceTimersByTimeAsync(0);

          ws1.close(1006, 'drop');
          await vi.advanceTimersByTimeAsync(500);
          const ws2 = fake.last();
          ws2.open();
          ws2.send(
            helloMsg({
              stream_seq: 1,
              instance: 'x',
              session: summary({}, 'x-1'),
              allowed: serverAllowed(1, startOk, ok),
            }),
          );
          await vi.advanceTimersByTimeAsync(0);

          const p = front.run[method]().catch((e: unknown) => e);
          ws2.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
          queueMicrotask(() => {
            ws2.send({ type: 'session', stream_seq: 3, session: summary({}, 'x-2') });
            ws2.close(1006, 'drop');
          });
          await vi.advanceTimersByTimeAsync(0);

          expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
          expect(sentBodies).toHaveLength(0);
          http.expectNone('api/stop-session');
          front.close();
        }
      });

      it('PR3a explicit stop(T) and forceStop(T) retain offline last-authenticated stop and stopping forceStop(T) contracts', async () => {
        const rig = await running();
        const T = { instance: 'x', run_id: '1' };
        rig.socket.fail();
        await rig.turn();
        expect(rig.front.status.get().link).toBe('offline');

        // Bare RunTarget positional arg -> 0 POSTs, invalid-argument/refused
        await expect(rig.front.run.stop(T as never)).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
        await expect(rig.front.run.forceStop(T as never)).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
        // Mismatched explicit target while offline -> 0 POSTs, session-changed/refused
        await expect(
          rig.front.run.stop({ target: { instance: 'x', run_id: '999' } }),
        ).rejects.toMatchObject({
          code: 'session-changed',
          outcome: 'refused',
        });
        await expect(
          rig.front.run.forceStop({ target: { instance: 'x', run_id: '999' } }),
        ).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
        rig.http.expectNone('api/stop-session');

        // Exact matching explicit target while offline -> sends 1 POST each
        const stopP = rig.front.run.stop({ target: T });
        const stopReq = rig.http.expectOne('api/stop-session');
        expect(stopReq.request.body).toEqual({ force: false, instance: 'x', run_id: '1' });
        stopReq.flush({ instance: 'x', run_id: '1' });
        await expect(stopP).resolves.toBeUndefined();

        const forceP = rig.front.run.forceStop({ target: T });
        const forceReq = rig.http.expectOne('api/stop-session');
        expect(forceReq.request.body).toEqual({ force: true, instance: 'x', run_id: '1' });
        forceReq.flush({ instance: 'x', run_id: '1' });
        await expect(forceP).resolves.toBeUndefined();
      });

      it('C3A-B1: initial connecting synced(A) -> session(B) (earlier subscriber and same-batch) rejects argless stop/forceStop with 0 HTTP POSTs', async () => {
        for (const mode of ['subscriber', 'same-batch'] as const) {
          for (const method of ['stop', 'forceStop'] as const) {
            const http = new FakeHttp();
            const fake = new FakeWebSockets();
            const sentBodies: unknown[] = [];
            const transport: HttpTransport = (req, done) => {
              if (req.path === 'api/stop-session') sentBodies.push(req.body);
              http.transport(req, done);
            };
            const connectP = connectWithTransport({
              baseUrl: 'http://127.0.0.1:1/',
              token: 'secret',
              waitForSync: false,
              batchMs: 0,
              http: transport,
              socket: fake.factory,
              answerTimeoutMs: 1000,
              onError: (error) => {
                throw error;
              },
            });
            http.expectOne('api/app').flush(harness.app());
            const front = await connectP;
            const socket = fake.last();
            socket.open();
            expect(front.status.get().link).toBe('connecting');
            expect(getLowClient(front).session.currentTarget()).toBeNull();

            let stopStatus: (() => void) | undefined;
            if (mode === 'subscriber') {
              let switched = false;
              stopStatus = front.status.subscribe((s) => {
                if (!switched && s.link === 'online' && s.run_id === 'x-1') {
                  switched = true;
                  socket.send({
                    type: 'session',
                    stream_seq: 3,
                    session: summary({}, 'x-2'),
                  });
                }
              });
            }

            const p = front.run[method]().catch((e: unknown) => e);
            socket.send(
              helloMsg({
                stream_seq: 1,
                instance: 'x',
                session: summary({}, 'x-1'),
                allowed: serverAllowed(1, startOk, ok),
              }),
            );
            socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
            if (mode === 'same-batch') {
              socket.send({
                type: 'session',
                stream_seq: 3,
                session: summary({}, 'x-2'),
              });
            }
            await vi.advanceTimersByTimeAsync(0);

            expect(sentBodies).toHaveLength(0);
            http.expectNone('api/stop-session');
            expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
            stopStatus?.();
            front.close();
          }
        }
      });

      it('C3A-OCD1: argless stop/forceStop retain offline stop for last authenticated matching run and refuse unauthenticated offline', async () => {
        // 1) Authenticated then offline: argless stop/forceStop target the last authenticated matching run
        const rig = await running();
        rig.socket.fail();
        await rig.turn();
        expect(rig.front.status.get().link).toBe('offline');
        const stopP = rig.front.run.stop();
        const stopReq = rig.http.expectOne('api/stop-session');
        expect(stopReq.request.body).toEqual({ force: false, instance: 'x', run_id: '1' });
        stopReq.flush({ instance: 'x', run_id: '1' });
        await expect(stopP).resolves.toBeUndefined();

        const forceP = rig.front.run.forceStop();
        const forceReq = rig.http.expectOne('api/stop-session');
        expect(forceReq.request.body).toEqual({ force: true, instance: 'x', run_id: '1' });
        forceReq.flush({ instance: 'x', run_id: '1' });
        await expect(forceP).resolves.toBeUndefined();

        // 2) Never authenticated (currentInstance === null) and offline -> 0 HTTP, offline/refused
        const unauth = await open();
        unauth.socket.fail();
        await unauth.turn();
        expect(unauth.front.status.get().link).toBe('offline');
        await expect(unauth.front.run.stop()).rejects.toMatchObject({
          code: 'offline',
          outcome: 'refused',
        });
        await expect(unauth.front.run.forceStop()).rejects.toMatchObject({
          code: 'offline',
          outcome: 'refused',
        });
        unauth.http.expectNone('api/stop-session');
        unauth.front.close();
      });

      it('C3A-R2-2: initial connecting synced(null) -> earlier status subscriber session(A) rejects argless stop, forceStop, and time.pause with session-changed and 0 HTTP POSTs', async () => {
        for (const op of ['stop', 'forceStop', 'pause'] as const) {
          const http = new FakeHttp();
          const fake = new FakeWebSockets();
          const sentPaths: string[] = [];
          const transport: HttpTransport = (req, done) => {
            if (req.path !== 'api/app') sentPaths.push(req.path);
            http.transport(req, done);
          };
          const connectP = connectWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            waitForSync: false,
            http: transport,
            socket: fake.factory,
            answerTimeoutMs: 1000,
            onError: (error) => {
              throw error;
            },
          });
          http.expectOne('api/app').flush(harness.app());
          const front = await connectP;
          const socket = fake.last();
          socket.open();

          let injected = false;
          const stopStatus = front.status.subscribe((s) => {
            if (!injected && s.link === 'online' && s.run_id === null) {
              injected = true;
              socket.send({
                type: 'session',
                stream_seq: 3,
                session: summary({}, 'x-1'),
              });
            }
          });

          const p = (op === 'pause' ? front.time.pause() : front.run[op]()).catch(
            (e: unknown) => e,
          );

          socket.send(
            helloMsg({
              stream_seq: 1,
              instance: 'x',
              session: null,
              allowed: serverAllowed(1, startOk, notRunning),
            }),
          );
          socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
          await vi.advanceTimersByTimeAsync(150);

          expect(injected).toBe(true);
          expect(sentPaths).toEqual([]);
          expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
          stopStatus();
          front.close();
        }

        // Positive control: [hello(null), synced(null)] without session(A) still rejects not-running
        const http = new FakeHttp();
        const fake = new FakeWebSockets();
        const connectP = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          batchMs: 0,
          http: http.transport,
          socket: fake.factory,
          answerTimeoutMs: 1000,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(harness.app());
        const front = await connectP;
        const socket = fake.last();
        socket.open();

        const stopP = front.run.stop().catch((e: unknown) => e);
        const forceP = front.run.forceStop().catch((e: unknown) => e);
        const pauseP = front.time.pause().catch((e: unknown) => e);

        socket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: null,
            allowed: serverAllowed(1, startOk, notRunning),
          }),
        );
        socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(0);

        expect(await stopP).toMatchObject({ code: 'not-running', outcome: 'refused' });
        expect(await forceP).toMatchObject({ code: 'not-running', outcome: 'refused' });
        expect(await pauseP).toMatchObject({ code: 'not-running', outcome: 'refused' });
        http.expectNone('api/stop-session');
        http.expectNone('api/time');
        front.close();
      });
    });
  });
});
