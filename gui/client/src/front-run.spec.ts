import { ActionError } from './front-types';
import { HttpError } from './http';
import {
  commandEvent,
  defaultRuntime,
  notRunning,
  ok,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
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

    it('keeps stops of consecutive starts as separate operations', async () => {
      const rig = await running();
      const start1 = rig.front.run.start({}, { file: 'sim.yaml' });
      const stop1 = rig.front.run.stop();
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await start1;
      await rig.turn();
      const request1 = rig.http.expectOne('api/stop-session');
      const start2 = rig.front.run.start({}, { file: 'sim.yaml' });
      const stop2 = rig.front.run.stop();
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '3' });
      await start2;
      await rig.turn();
      const request2 = rig.http.expectOne('api/stop-session');
      expect(request1.request.body).toMatchObject({ run_id: '2', instance: 'x' });
      expect(request2.request.body).toMatchObject({ run_id: '3', instance: 'x' });
      request1.flush({ instance: 'x', run_id: '2' });
      request2.flush({ instance: 'x', run_id: '3' });
      await Promise.all([stop1, stop2]);
    });

    it('does not offer a force stop for the old run while the next run starts', async () => {
      const rig = await running();
      await rig.deliver({ type: 'session', session: summary({ stop: 'requested' }) });
      const start = rig.front.run.start({}, { file: 'sim.yaml' });
      expect(rig.front.controls.get().force_stop.ok).toBe(false);
      await expect(rig.front.run.forceStop({ run_id: '1', instance: 'x' })).rejects.toMatchObject({
        code: 'starting',
      });
      rig.http.expectNone('api/stop-session');
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await start;
      await expect(rig.front.run.forceStop({ run_id: '1', instance: 'x' })).rejects.toMatchObject({
        code: 'session-changed',
      });
      rig.http.expectNone('api/stop-session');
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

    it('starts the run with what it was given, and says starting meanwhile', async () => {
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
      const start = rig.front.run.start(
        { speed: 'max', start_paused: true, disable: ['Logger'] },
        { file: 'sim.yaml' },
      );
      expect(rig.front.status.get().run).toBe('starting');
      expect(rig.front.controls.get().start.reason?.code).toBe('busy');
      const request = rig.http.expectOne('api/run');
      expect(request.request.body).toMatchObject({
        file: 'sim.yaml',
        speed: 'max',
        start_paused: true,
        disable: ['Logger'],
      });
      request.flush({ instance: 'x', run_id: '1' });
      await start;
      expect(rig.front.status.get().run).not.toBe('none');
    });

    it('has left the ended state of the run before it when start resolves (the answer is applied first)', async () => {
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
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          session: ended,
          allowed: serverAllowed(2, startOk, notRunning),
          replay: null,
        },
        { type: 'synced', run_id: '1', last_seq: 0 },
      );
      // A run that is over (without the launcher's end event it reads as crashed): both are what a wait for the end tests
      expect(['ended', 'crashed']).toContain(rig.front.status.get().run);
      const start = rig.front.run.start({}, { file: 'sim.yaml' });
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await start;
      // `until(status, s => s.run === 'ended')` after `await start()` waits for the new run, not for the old one
      expect(['ended', 'crashed']).not.toContain(rig.front.status.get().run);
      expect(rig.front.status.get().result).toBeNull();
    });

    it('sends the intent as the request file has it: every key it was given, and no null', async () => {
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
        { file: 'sim.yaml' },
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
      });
      request.flush({ instance: 'x', run_id: '1' });
      await start;
    });

    it('rejects a start that got no answer as unknown', async () => {
      const rig = await open();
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
      await rig.deliver({
        type: 'hello',
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'i1',
        session: null,
        allowed: serverAllowed(1, startOk, notRunning),
        replay: null,
        runtime: { mode: 'hot', state: 'idle', config: null, reason: null, message: null },
      });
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

    it('exposes configs(), recording(), and run.start(..., { onStarted }) on Front', async () => {
      const rig = await open();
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

      let capturedId: string | null = null;
      const startPromise = rig.front.run.start(
        { stop_at_ms: 100 },
        { file: 'simulation.yaml', onStarted: (s) => (capturedId = s.run_id) },
      );
      const runReq = rig.http.expectOne('api/run');
      runReq.flush({
        instance: 'i1',
        run_id: '42',
      });
      await startPromise;
      expect(capturedId).toBe('42');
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
        { file: 'sim.yaml' },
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
      });
      runReq.flush({ instance: 'x', run_id: '1' });
      await startPromise;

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
            peers: [
              {
                name: 'Engine',
                connected: true,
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

      // Manual write + step succeed on the same run
      const writePromise = variable.write(25);
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 25 } },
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
      const stepBody = stepReq.request.body as { id: number };
      expect(stepBody).toMatchObject({
        run_id: '1',
        command: 'step',
        ms: 100,
      });
      stepReq.flush({ instance: 'x', run_id: '1', id: stepBody.id });
      await rig.deliver(
        event(commandEvent(20, 'step', stepBody.id, { ms: 100, at_ms: 600 })),
        event(
          stateEvent(
            3,
            {
              paused: true,
              paused_at_ms: 600,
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
      await stepPromise;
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
});
