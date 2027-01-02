import { ActionError } from './front-types';
import {
  alreadyRunning,
  commandEvent,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';
import type { CheckResult } from './protocol';

function pausedAt(rev: number, atMs: number, epoch = rev, extra: Record<string, unknown> = {}) {
  return stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: atMs,
      paused_at_ns: atMs * 1_000_000,
      time_epoch: epoch,
      ...extra,
    },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
  );
}

function timeDecisionAck(
  runId: string | number,
  command: 'pause' | 'resume' | 'step' | 'run_until' | 'speed',
  extra: Record<string, unknown> = {},
) {
  return {
    run_id: String(runId),
    command: { command, ...(extra['at_ms'] !== undefined ? { at_ms: extra['at_ms'] } : {}) },
    decision: {
      accepted: true,
      command,
      id: 1,
      seq: 60,
      reason: null,
      message: null,
      ...extra,
    },
  };
}

function readyVariablesMsg(
  runId: string,
  variables: {
    name: string;
    type?: 'real' | 'integer' | 'bool' | 'enum';
    role: 'input' | 'output' | 'parameter';
    writable?: boolean;
  }[],
) {
  return {
    type: 'variables' as const,
    run_id: runId,
    variables: {
      state: 'ready' as const,
      reason: null,
      initial: { state: 'ready' as const },
      peers: [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          incarnation: 'inc-Engine',
          connection_id: 1,
          variables: variables.map((v) => ({
            name: v.name,
            type: v.type ?? 'real',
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
      ],
      operations: [],
      operations_from_seq: 1,
      peers_omitted: 0,
      variables_omitted: 0,
    },
  };
}

describe('front ergonomics: waitCanMonitorReady, saveScenario, stageParameters, sweep, bridge outside', () => {
  const { event, open, running } = useFrontHarness();

  describe('waitCanMonitorReady and saveScenario', () => {
    it('delegates saveScenario to POST api/scenario and leaves status.problem clean on failure', async () => {
      const rig = await open();
      const pending = rig.front.saveScenario({
        file: 'scenarios/brake.yaml',
        text: 'vehicle_sil_scenario: 2\nname: Brake\nsteps: []\n',
        overwrite: true,
      });
      const req = rig.http.expectOne('api/scenario');
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toEqual({
        file: 'scenarios/brake.yaml',
        text: 'vehicle_sil_scenario: 2\nname: Brake\nsteps: []\n',
        overwrite: true,
      });
      req.flush({ file: 'scenarios/brake.yaml', stamp: 'a'.repeat(64) });
      await expect(pending).resolves.toEqual({
        file: 'scenarios/brake.yaml',
        stamp: 'a'.repeat(64),
      });

      const failing = rig.front.saveScenario({
        file: 'scenarios/brake.yaml',
        text: 'bad',
      });
      rig.http
        .expectOne('api/scenario')
        .flush(
          { error: { code: 'already-exists', message: 'exists', detail: null } },
          { status: 409, statusText: 'Conflict' },
        );
      await expect(failing).rejects.toMatchObject({ code: 'already-exists', outcome: 'refused' });
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('delegates waitCanMonitorReady to GuiClient.waitCanMonitorReady and resolves on recording', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const wait = rig.front.canMonitor.ready({ timeoutMs: 2000 });
      await rig.deliver({
        type: 'can_status',
        stream_seq: 10,
        run_id: 'mon-1',
        monitor: {
          id: 'mon-1',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: 'Monitor',
          state: 'recording',
          error: null,
        },
        can: {
          state: 'recording',
          reason: null,
          networks: ['CAN1'],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
      });
      const res = await wait;
      expect(res.monitor?.state).toBe('recording');
      expect(res.monitor?.id).toBe('mon-1');
    });
  });

  describe('Step-0 parameter staging', () => {
    const syncIdle = async (rig: Awaited<ReturnType<typeof open>>) => {
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
    };

    it('refuses malformed keys but checks roles against the new run', async () => {
      const rig = await open();
      await syncIdle(rig);
      // Global stageParameters / clearStagedParameters / stagedParameters are removed in PR4a.
      expect('stageParameters' in rig.front).toBe(false);
      expect('clearStagedParameters' in rig.front).toBe(false);
      expect('stagedParameters' in rig.front).toBe(false);

      // Invalid parameter refs or duplicate keys are refused with 0 HTTP before POST api/run.
      await expect(
        rig.front.run.start({}, { file: 'sim.yaml', parameters: { BadKey: 1 } }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      rig.http.expectNone('api/run');

      // The file changed after check. Only the current catalog knows this role.
      const checkP = rig.front.check({}, { file: 'sim.yaml' });
      rig.http.expectOne('api/check').flush({
        check: {
          vehicle_sil_check: 2,
          file: 'sim.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [
            {
              name: 'Engine',
              required: true,
              enabled: true,
              step_ms: 10,
              status: 'ok',
              variables: [
                { name: 'k_p', type: 'real', causality: 'parameter', builtin: false },
                { name: 'throttle', type: 'real', causality: 'input', builtin: false },
                { name: 'speed', type: 'real', causality: 'output', builtin: false },
              ],
            },
          ],
          networks: [],
          findings: [],
        },
      });
      await checkP;

      const p = rig.front.run.start(
        { start_paused: true },
        { file: 'sim.yaml', parameters: [{ peer: 'Engine', name: 'throttle', value: 50 }] },
      );
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true })),
        readyVariablesMsg('1', [{ name: 'throttle', role: 'parameter' }]),
      );
      await rig.turn();
      const w = rig.http.expectOne('api/write');
      expect(w.request.body).toMatchObject({ writes: { Engine: { throttle: 50 } } });
      w.flush({ run_id: '1', operation: 1, all_queued: true });
      expect((await p).status.get().state).toBe('paused');
      rig.http.verify();
    });

    it('starts paused, writes scoped parameters at t=0, auto-resumes, exposes run.staged_operation, and awaits applied()', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run.start(
        { speed: 'max' },
        { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } },
      );
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({
        file: 'sim.yaml',
        speed: 'max',
        start_paused: true,
        if_current: { instance: 'x', run_id: null },
      });
      runReq.flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      // Deliver holding at t=0 + variables ready
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({
        writes: { Engine: { k_p: 2.5 } },
      });
      writeReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();

      // Auto-resume is sent after write is queued
      const resumeReq = rig.http.expectOne('api/time');
      expect(resumeReq.request.body).toMatchObject({ command: 'resume', run_id: '1' });
      resumeReq.flush(timeDecisionAck(1, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );

      const handle = await startPromise;
      expect(handle.run_id).toBe('1');
      expect(handle.staged_operation?.seq).toBe(1);
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('applies scoped parameters at t=0 after a previous run ended with sim_ms > 0', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          allowed: serverAllowed(1, startOk, notRunning),
          session: summary(
            {
              state: 'ended',
              phase: 'ended',
              launcher: {
                mode: 'hot',
                pid: 1,
                running: false,
                process_alive: true,
                exit_code: null,
                signal: null,
                silent_s: null,
              },
              time: {
                event: 'time',
                seq: 10,
                t_ms: 500,
                sim_ms: 1000,
                actual_speed: 1,
                late_steps: 0,
                max_late_ms: 0,
                slipped_ms: 0,
              },
              result: {
                vehicle_sil_run: 3,
                result: 'stopped',
                end: 'stopped',
                ok: true,
                message: 'stopped',
                interrupted_by: 'stop command',
                errors: 0,
                warnings: 0,
                notes: 0,
                participants: [],
                findings: [],
              },
              allowed: serverAllowed(1, startOk, notRunning),
            },
            1,
          ),
        }),
        { type: 'synced', run_id: '1', last_seq: 10 },
      );
      expect(rig.front.clock.get().sim_ms).toBe(1000);

      const startPromise = rig.front.run.start(
        {},
        { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } },
      );
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({
        file: 'sim.yaml',
        start_paused: true,
        if_current: { instance: 'x', run_id: '1' },
      });
      runReq.flush({ instance: 'x', run_id: '2' });
      await rig.turn();

      // Deliver run 2 session + holding state at t=0 + ready variables in one batch:
      // must not read stale run-1 sim_ms=1000.
      await rig.deliver(
        {
          type: 'session',
          stream_seq: 10,
          session: summary({ phase: null, allowed: serverAllowed(2, alreadyRunning) }, 2),
        },
        {
          ...event(
            stateEvent(
              1,
              {
                phase: 'waiting',
                paused: true,
                holding: true,
                paused_at_ms: 0,
                paused_at_ns: 0,
                time_epoch: 1,
              },
              {
                pause: ok,
                resume: ok,
                step: { ...ok, min_ms: 1, max_ms: 1000 },
                speed: { ...ok, min: 0.1, max: 100 },
                run_until: ok,
                write: ok,
              },
            ),
            2,
          ),
          stream_seq: 11,
        },
        {
          ...readyVariablesMsg('2', [{ name: 'k_p', role: 'parameter' }]),
          stream_seq: 12,
        },
      );
      await rig.turn();

      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({
        run_id: '2',
        writes: { Engine: { k_p: 2.5 } },
      });
      writeReq.flush({ run_id: '2', operation: 1, all_queued: true });
      await rig.turn();

      const resumeReq = rig.http.expectOne('api/time');
      expect(resumeReq.request.body).toMatchObject({ command: 'resume', run_id: '2' });
      resumeReq.flush(timeDecisionAck(2, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        {
          ...event(
            stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            2,
          ),
          stream_seq: 13,
        },
        {
          type: 'operation',
          stream_seq: 14,
          run_id: '2',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );

      const handle = await startPromise;
      expect(handle.run_id).toBe('2');
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('keeps paused without calling resume() when caller explicitly passed start_paused: true, exposing staged_operation', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run.start(
        { start_paused: true },
        { file: 'sim.yaml', parameters: { 'Engine.k_p': 3.0 } },
      );
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      const handle = await startPromise;
      expect(handle.staged_operation?.seq).toBe(1);
      rig.http.expectNone('api/time');
      expect(rig.front.status.get().run).toBe('paused');
    });

    it('PR4a (no auto-stop): refuses non-parameter at t=0 without calling resume() or auto-stop, returning unknown with target/stage for explicit stop (P4)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.throttle': 40 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(1, {
            phase: 'waiting',
            paused: true,
            holding: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
          }),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'throttle', role: 'input' }]),
      );
      await rig.turn();

      const err = await startPromise;
      expect(err).toMatchObject({
        code: 'not-parameter',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' }, stage: 'stage' },
      });
      rig.http.expectNone('api/write');
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().problem?.code).toBe('not-parameter');

      // Caller retains explicit stop control on the started run.
      const stopP = rig.front.run.stop({ target: { instance: 'x', run_id: '1' } });
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '1' });
      await stopP;
    });

    it('PR4a (no auto-stop): surfaces unknown + target/seq/stage if applied() fails after resume without implicit stop (P1)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 999 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();

      const resumeReq = rig.http.expectOne('api/time');
      resumeReq.flush(timeDecisionAck(1, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'failed',
          done: true,
          peers: {
            Engine: {
              state: 'failed',
              applied_at_ms: null,
              late: false,
              reason: 'out-of-range',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        },
      );
      await rig.turn();

      expect(await startPromise).toMatchObject({
        code: 'failed',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' }, seq: 1, stage: 'apply' },
      });
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().problem?.code).toBe('failed');
    });

    it('PR4a (no auto-stop): rejects unknown if run advances past t=0 before staged parameters can be applied (P2)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.0 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 1));
      await rig.turn();

      expect(await startPromise).toMatchObject({
        code: 'parameter',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' }, stage: 'wait-holding' },
      });
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().problem?.code).toBe('parameter');
    });

    it('PR4a (no auto-stop): rejects aborted/unknown with target/stage when signal aborts while waiting for t=0 (P3)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const ac = new AbortController();
      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.0 }, signal: ac.signal })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(1, {
            phase: 'waiting',
            paused: true,
            holding: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 1,
          }),
          1,
        ),
      );
      await rig.turn();

      ac.abort();
      expect(await startPromise).toMatchObject({
        code: 'aborted',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' } },
      });
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('honors pre-aborted RunStartOptions.signal without staged parameters before sending POST api/run (P5)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const ac = new AbortController();
      ac.abort();
      await expect(
        rig.front.run.start({}, { file: 'sim.yaml', signal: ac.signal }),
      ).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      rig.http.expectNone('api/run');
    });

    it('does not stop a replacing active run when session-changed occurs before t=0 (EDGE-1)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.0 } })
        .catch((e: unknown) => e);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      // Another client replaces run 1 with active run 2 before run 1 reaches paused t=0.
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(2, alreadyRunning) }, 2),
      });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 2));
      await rig.turn();

      await expect(startPromise).resolves.toMatchObject({
        code: 'session-changed',
        outcome: 'unknown',
      });
      rig.http.expectNone('api/stop-session');
      rig.http.expectNone('api/write');
      rig.http.expectNone('api/time');
      expect(rig.front.status.get().run).toBe('running');
      expect(rig.front.status.get().run_id).toBe('2');
    });

    it('surfaces unknown-variable with target/stage and 0 auto-stop when parameter is missing from catalog (EDGE-2)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const startPromise = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.missing': 1.0 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(
          stateEvent(1, {
            phase: 'waiting',
            paused: true,
            holding: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 1,
          }),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      expect(await startPromise).toMatchObject({
        code: 'unknown-variable',
        outcome: 'unknown',
        detail: { target: { instance: 'x', run_id: '1' }, stage: 'stage' },
      });
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().problem?.code).toBe('unknown-variable');
    });
  });

  describe('front.sweep()', () => {
    const syncIdle = async (rig: Awaited<ReturnType<typeof open>>) => {
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
    };

    const endSession = (runId: number, okResult = true) => ({
      type: 'session' as const,
      session: summary(
        {
          state: 'ended',
          timeline_url: `api/timeline/${runId}`,
          result: {
            vehicle_sil_run: 1,
            result: okResult ? 'passed' : 'failed',
            ok: okResult,
            end: okResult ? 'completed' : 'failed',
            message: okResult ? 'Completed.' : 'Failed.',
            scenario: null,
            timing: null,
            traffic: null,
            check: null,
          },
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: okResult ? 0 : 1,
            signal: null,
            silent_s: null,
          },
          allowed: serverAllowed(runId * 10, startOk, notRunning),
        },
        runId,
      ),
    });

    it('runs sequential cases, applies per-case parameters, collects values, and passes RunHandle to measure()', async () => {
      const rig = await open();
      await syncIdle(rig);

      let measuredRunIdFromHandle: string | null = null;
      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'low-gain',
            intent: { speed: 'max' },
            parameters: { 'Engine.k_p': 1.0 },
            measure: (_front, ctx) => {
              measuredRunIdFromHandle = ctx.run.run_id;
              return `measured-${ctx.name}-${ctx.run_id}`;
            },
          },
          {
            name: 'high-gain',
            intent: { speed: 'max' },
            runUntilMs: 50,
            collect: ['Engine.speed'],
          },
        ],
        { file: 'sim.yaml' },
      );

      // Case 0: starts paused due to staged parameter, writes k_p=1, auto-resumes, ends
      const run0 = rig.http.expectOne('api/run');
      expect(run0.request.body).toMatchObject({ file: 'sim.yaml', start_paused: true });
      run0.flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      const res0 = rig.http.expectOne('api/time');
      res0.flush(timeDecisionAck(1, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );
      await rig.turn();
      await rig.deliver(endSession(1, true));
      await rig.turn();

      // Case 1: runUntilMs=50 with collect=['Engine.speed']
      const run1 = await vi.waitFor(() => rig.http.expectOne('api/run'));
      expect(run1.request.body).toMatchObject({ file: 'sim.yaml', start_paused: true });
      run1.flush({ instance: 'x', run_id: '2' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 2) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 2),
        readyVariablesMsg('2', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({ command: 'run_until', at_ms: 50 });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 2),
        {
          type: 'values',
          watch_id: 1,
          run_id: '2',
          sim_ms: 50,
          paused: true,
          peers: { Engine: { sample_ms: 50, values: { speed: 1234 } } },
        },
        event(pausedAt(2, 50, 2), 2),
      );
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '2' });
      await rig.deliver(endSession(2, true));

      const results = await sweepPromise;
      expect(results).toHaveLength(2);
      expect(measuredRunIdFromHandle).toBe('1');
      expect(results[0]).toMatchObject({
        index: 0,
        name: 'low-gain',
        run_id: '1',
        ok: true,
        output: 'measured-low-gain-1',
        timeline_url: 'api/timeline/1',
        error: null,
      });
      expect(results[1]).toMatchObject({
        index: 1,
        name: 'high-gain',
        run_id: '2',
        ok: true,
        values: { 'Engine.speed': 1234 },
        error: null,
      });
    });

    it('aborts cleanly via AbortSignal and stops owned active run without leaking subscriptions', async () => {
      const rig = await open();
      await syncIdle(rig);

      const ac = new AbortController();
      const sweepPromise = rig.front.sweep(
        [{ name: 'c0', collect: ['Engine.speed'] }, { name: 'c1' }],
        { file: 'sim.yaml', signal: ac.signal },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 1) });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 1));
      await rig.turn();

      ac.abort();
      await expect(sweepPromise).rejects.toMatchObject({ code: 'aborted' });
      // Best-effort stop issued for owned active run
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '1' });
    });

    it('detects Step-0 parameter write rejection during runUntilMs sweep case and stops the run (P6)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front
        .sweep(
          [
            {
              name: 'bad-param-case',
              parameters: { 'Engine.k_p': 999 },
              runUntilMs: 50,
            },
          ],
          { file: 'sim.yaml' },
        )
        .catch((e: unknown) => e);

      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({ file: 'sim.yaml', start_paused: true });
      runReq.flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({ command: 'run_until', at_ms: 50 });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'failed',
          done: true,
          peers: {
            Engine: {
              state: 'failed',
              applied_at_ms: null,
              late: false,
              reason: 'out-of-range',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        },
        event(pausedAt(3, 50, 2), 1),
      );
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });

      await expect(sweepPromise).resolves.toMatchObject({
        code: 'failed',
      });
    });

    it('with continueOnError waits for stopped case 0 to end before starting case 1 after owned run failure', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [
          { name: 'bad-param', parameters: { 'Engine.k_p': 999 }, runUntilMs: 50 },
          { name: 'good-case' },
        ],
        { file: 'sim.yaml', continueOnError: true },
      );

      // Case 0: acquires RunHandle, queues Step-0 write, then applied() fails during runUntilMs -> sweep stops owned run & waits run.done()
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      untilReq.flush(timeDecisionAck('1', 'run_until', { at_ms: 50, time_epoch: 2 }));
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'failed',
          done: true,
          peers: {
            Engine: {
              state: 'failed',
              applied_at_ms: null,
              late: false,
              reason: 'out-of-range',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        },
        event(pausedAt(3, 50, 2), 1),
      );
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      // Case 1 must not start until case 0 has ended.
      rig.http.expectNone('api/run');
      await rig.deliver(endSession(1, false));
      await rig.turn();

      // Case 1 starts cleanly and completes.
      const run1 = await vi.waitFor(() => rig.http.expectOne('api/run'));
      run1.flush({ instance: 'x', run_id: '2' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 2) });
      await rig.deliver(endSession(2, true));

      const results = await sweepPromise;
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ index: 0, name: 'bad-param', run_id: '1', ok: false });
      expect(results[0]!.error?.code).toBe('failed');
      expect(results[1]).toMatchObject({
        index: 1,
        name: 'good-case',
        run_id: '2',
        ok: true,
        error: null,
      });
    });

    it('does not stop a replacing run when another client takes over mid-runUntil (EDGE-4)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front
        .sweep([{ name: 'c0', runUntilMs: 50 }], { file: 'sim.yaml' })
        .catch((e: unknown) => e);

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({
        command: 'run_until',
        at_ms: 50,
        run_id: '1',
      });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1));
      await rig.turn();

      // Another client replaces run 1 with active run 2 while run_until is in flight.
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(3, alreadyRunning) }, 2),
      });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 2));
      await rig.turn();

      await expect(sweepPromise).resolves.toMatchObject({
        code: 'not-running',
        outcome: 'unknown',
      });
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().run).toBe('running');
      expect(rig.front.status.get().run_id).toBe('2');
    });

    it('with continueOnError does not stop or hang waiting for a replacing run after mid-runUntil takeover (EDGE-4)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep([{ name: 'c0', runUntilMs: 50 }], {
        file: 'sim.yaml',
        continueOnError: true,
        timeoutMs: 5000,
      });

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1));
      await rig.turn();

      // Another client replaces run 1 with active run 2 (which stays running and never ends).
      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(3, alreadyRunning) }, 2),
      });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 2));
      await rig.turn();

      const results = await sweepPromise;
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        index: 0,
        name: 'c0',
        run_id: '1',
        ok: false,
        result: null,
      });
      expect(results[0]!.error?.code).toBe('not-running');
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().run).toBe('running');
      expect(rig.front.status.get().run_id).toBe('2');
    });

    it('with continueOnError does not stop or hang waiting on a replacing run after staged-start session-changed', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [{ name: 'staged-case', parameters: { 'Engine.k_p': 1.5 } }],
        { file: 'sim.yaml', continueOnError: true, timeoutMs: 5000 },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(2, alreadyRunning) }, 2),
      });
      await rig.deliver(event(stateEvent(1, { phase: 'running', paused: false }), 2));
      await rig.turn();

      const results = await sweepPromise;
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        index: 0,
        name: 'staged-case',
        run_id: '1',
        ok: false,
        result: null,
      });
      expect(results[0]!.error?.code).toBe('session-changed');
      rig.http.expectNone('api/stop-session');
      expect(rig.front.status.get().run).toBe('running');
      expect(rig.front.status.get().run_id).toBe('2');
    });

    it('waits for paused values at targetMs when pausedState(50) arrives before values(paused:true, sim_ms:50)', async () => {
      const rig = await open();
      await syncIdle(rig);

      let measuredValue: unknown = null;
      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'settle-after-pause',
            intent: { speed: 'max' },
            runUntilMs: 50,
            collect: ['Engine.speed'],
            measure: (front) => {
              measuredValue = front.variable('Engine.speed').get().value;
              return measuredValue;
            },
          },
        ],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 0,
          paused: true,
          peers: { Engine: { sample_ms: 0, values: { speed: 200 } } },
        },
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );

      // Deliver pausedState(50) BEFORE values(paused:true, sim_ms:50) — real-world order.
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      // Must NOT have called stop-session or measure yet (stale value 200 must not be collected).
      rig.http.expectNone('api/stop-session');
      expect(measuredValue).toBeNull();

      // Live (paused:false) intermediate frame at 50 ms must not satisfy paused settlement either.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 50,
        paused: false,
        peers: { Engine: { sample_ms: 40, values: { speed: 900 } } },
      });
      await rig.turn();
      rig.http.expectNone('api/stop-session');

      // Settled paused frame arrives -> collects 1300, measures 1300, then stops.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 50,
        paused: true,
        peers: { Engine: { sample_ms: 50, values: { speed: 1300 } } },
      });
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.speed': 1300 },
        output: 1300,
        error: null,
      });
    });

    it('runUntilMs: 0 from pre-start hold waits for holding=false and post-step-0 values frame', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'step-zero',
            intent: { speed: 'max' },
            runUntilMs: 0,
            collect: ['Engine.speed'],
          },
        ],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
        // Stale holding frame at sim_ms=0 with empty peers (legacy server without holding flag
        // before runUntil(0) is still filtered via minFrameGen).
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 0,
          paused: true,
          peers: {},
        },
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({ command: 'run_until', at_ms: 0 });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );

      // In-flight holding values arriving before command(run_until) carry holding: true and are ignored.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        holding: true,
        peers: {},
      });
      await rig.turn();

      // command(run_until, at_ms: 0) arrives while STILL holding -> must NOT resolve runUntil(0) prematurely!
      await rig.deliver(event(commandEvent(2, 'run_until', 1, { at_ms: 0 }), 1));
      await rig.turn();
      rig.http.expectNone('api/stop-session');

      // Launcher leaves holding after executing step 0 (holding: false, paused_at_ms: 0) -> still waits for post-step-0 values!
      await rig.deliver(
        event(
          stateEvent(
            3,
            {
              phase: 'running',
              paused: true,
              holding: false,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 2,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
      );
      await rig.turn();
      rig.http.expectNone('api/stop-session');

      // Post-step-0 values frame arrives -> resolves with step-0 value!
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        peers: { Engine: { sample_ms: 0, values: { speed: 777 } } },
      });
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.speed': 777 },
        error: null,
      });
    });

    it('runUntilMs: 0 resolves without timeout when post-step-0 values arrive before event(command) and event(state)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'step-zero-values-first',
            intent: { speed: 'max' },
            runUntilMs: 0,
            collect: ['Engine.speed'],
          },
        ],
        { file: 'sim.yaml', timeoutMs: 2000 },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 0,
          paused: true,
          holding: true,
          peers: {},
        },
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({ command: 'run_until', at_ms: 0 });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );

      // Cross-channel race: post-step-0 values (holding omitted) arrive BEFORE
      // event(command: run_until) and event(state: holding=false). Must NOT be discarded!
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        peers: { Engine: { sample_ms: 0, values: { speed: 800 } } },
      });
      await rig.turn();

      // Launcher events arrive afterwards -> must settle immediately with 800 without waiting for another values frame.
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 0 }), 1),
        event(
          stateEvent(
            3,
            {
              phase: 'running',
              paused: true,
              holding: false,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 2,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
      );
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.speed': 800 },
        error: null,
      });
    });

    it('runUntilMs: 0 ignores holding values arriving after event(command) and before state(holding=false)', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'step-zero-late-holding-frame',
            intent: { speed: 'max' },
            runUntilMs: 0,
            collect: ['Engine.speed'],
          },
        ],
        { file: 'sim.yaml', timeoutMs: 2000 },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      expect(untilReq.request.body).toMatchObject({ command: 'run_until', at_ms: 0 });
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );

      // Cross-channel race: event(command: run_until) arrives first, THEN a stale
      // holding values(holding: true, peers: {}) frame arrives, THEN event(state: holding=false).
      await rig.deliver(event(commandEvent(2, 'run_until', 1, { at_ms: 0 }), 1));
      await rig.turn();
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        holding: true,
        peers: {},
      });
      await rig.turn();
      await rig.deliver(
        event(
          stateEvent(
            3,
            {
              phase: 'running',
              paused: true,
              holding: false,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 2,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
      );
      await rig.turn();
      // Must NOT have settled prematurely with null!
      rig.http.expectNone('api/stop-session');

      // Now real post-step-0 values frame arrives -> resolves with 800.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        peers: { Engine: { sample_ms: 0, values: { speed: 800 } } },
      });
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.speed': 800 },
        error: null,
      });
    });

    it('resolves unsampled peer (peers: {}) with null without hanging, while ignoring stale rotated watch_id frames', async () => {
      const rig = await open();
      await syncIdle(rig);

      // Pre-existing watch at default period (id=1) so sweep's collect rotates bucket to id=2!
      const stopExisting = rig.front.variable('Engine.other').subscribe(() => undefined);
      await rig.turn();

      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'unsampled-peer',
            runUntilMs: 50,
            collect: ['Engine.speed'],
          },
        ],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();

      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [
          { name: 'other', role: 'output' },
          { name: 'speed', role: 'output' },
        ]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      // In-flight frame carrying the OLD rotated watch_id=1 must NOT falsely settle Engine.speed!
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 50,
        paused: true,
        peers: {},
      });
      await rig.turn();
      rig.http.expectNone('api/stop-session');

      // Frame carrying the NEW rotated watch_id=2 with peers: {} settles the unsampled peer cleanly.
      await rig.deliver({
        type: 'values',
        watch_id: 2,
        run_id: '1',
        sim_ms: 50,
        paused: true,
        peers: {},
      });
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.speed': null },
        error: null,
      });
      stopExisting();
    });

    it('resolves missing variable without hanging', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [{ name: 'missing-var', runUntilMs: 50, collect: ['Engine.nonexistent'] }],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));

      const results = await sweepPromise;
      expect(results[0]).toMatchObject({
        ok: true,
        values: { 'Engine.nonexistent': null },
        error: null,
      });
    });

    it('handles run ending or crashing during waitCollectedSettled without hanging or calling stop', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [{ name: 'ends-while-settling', runUntilMs: 50, collect: ['Engine.speed'] }],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      // Run crashes before paused values arrive -> resolves without hanging or sending stop-session.
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            result: null,
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 139,
              signal: 11,
              silent_s: null,
            },
            allowed: serverAllowed(10, startOk, notRunning),
          },
          1,
        ),
      });

      const results = await sweepPromise;
      rig.http.expectNone('api/stop-session');
      expect(results[0]).toMatchObject({
        ok: false,
        values: { 'Engine.speed': null },
        error: null,
      });
      expect(results[0]!.result?.end).toBe('crashed');
    });

    it('rejects with ActionError(not-paused) if externally resumed during waitCollectedSettled', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front
        .sweep([{ name: 'resumed-mid-settle', runUntilMs: 50, collect: ['Engine.speed'] }], {
          file: 'sim.yaml',
        })
        .catch((e: unknown) => e);

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      // Another client resumes the simulation while waitCollectedSettled is waiting.
      await rig.deliver(event(stateEvent(3, { phase: 'running', paused: false }), 1));
      await rig.turn();

      const stopReq = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stopReq.flush({ instance: 'x', run_id: '1' });

      await expect(sweepPromise).resolves.toMatchObject({
        code: 'not-paused',
        outcome: 'unknown',
      });
    });

    it('rejects with ActionError(session-changed) if replaced by another run during waitCollectedSettled', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front
        .sweep([{ name: 'replaced-mid-settle', runUntilMs: 50, collect: ['Engine.speed'] }], {
          file: 'sim.yaml',
        })
        .catch((e: unknown) => e);

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const untilReq = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const untilBody = untilReq.request.body as { run_id: string; at_ms: number };
      untilReq.flush(
        timeDecisionAck(untilBody.run_id, 'run_until', { at_ms: untilBody.at_ms, time_epoch: 2 }),
      );
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      await rig.deliver({
        type: 'session',
        session: summary({ phase: 'running', allowed: serverAllowed(5, alreadyRunning) }, 2),
      });
      await rig.turn();

      await expect(sweepPromise).resolves.toMatchObject({
        code: 'session-changed',
        outcome: 'unknown',
      });
      rig.http.expectNone('api/stop-session');
    });

    it('rejects on AbortSignal and timeoutMs during waitCollectedSettled with zero subscription leaks', async () => {
      const rig = await open();
      await syncIdle(rig);

      // 1) AbortSignal during waitCollectedSettled
      const ac = new AbortController();
      const abortedPromise = rig.front
        .sweep([{ name: 'abort-settle', runUntilMs: 50, collect: ['Engine.speed'] }], {
          file: 'sim.yaml',
          signal: ac.signal,
        })
        .catch((e: unknown) => e);

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 1) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 1),
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const u1 = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const u1Body = u1.request.body as { run_id: string; at_ms: number };
      u1.flush(timeDecisionAck(u1Body.run_id, 'run_until', { at_ms: u1Body.at_ms, time_epoch: 2 }));
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 1),
        event(pausedAt(2, 50, 2), 1),
      );
      await rig.turn();

      ac.abort();
      await expect(abortedPromise).resolves.toMatchObject({ code: 'aborted' });
      const stop1 = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stop1.flush({ instance: 'x', run_id: '1' });
      await rig.deliver(endSession(1, true));
      await rig.turn();
      // Watch must have been unwatched (zero leaked subscriptions).
      const sentAfterAbort = rig.socket.sent.filter(
        (m) =>
          (m as { type?: string }).type === 'watch' || (m as { type?: string }).type === 'unwatch',
      );
      expect(sentAfterAbort.at(-1)).toMatchObject({ type: 'unwatch' });

      // 2) timeoutMs during waitCollectedSettled
      const timeoutPromise = rig.front
        .sweep([{ name: 'timeout-settle', runUntilMs: 50, collect: ['Engine.speed'] }], {
          file: 'sim.yaml',
          timeoutMs: 1000,
        })
        .catch((e: unknown) => e);

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 2) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 2),
        readyVariablesMsg('2', [{ name: 'speed', role: 'output' }]),
      );
      await rig.turn();

      const u2 = await vi.waitFor(() => rig.http.expectOne('api/time'));
      const u2Body = u2.request.body as { run_id: string; at_ms: number };
      u2.flush(timeDecisionAck(u2Body.run_id, 'run_until', { at_ms: u2Body.at_ms, time_epoch: 2 }));
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 50 }), 2),
        event(pausedAt(2, 50, 2), 2),
      );
      await vi.advanceTimersByTimeAsync(1100);

      const stop2 = await vi.waitFor(() => rig.http.expectOne('api/stop-session'));
      stop2.flush({ instance: 'x', run_id: '2' });

      await expect(timeoutPromise).resolves.toMatchObject({ code: 'timeout', outcome: 'unknown' });
      await rig.turn();
      const sentAfterTimeout = rig.socket.sent.filter(
        (m) =>
          (m as { type?: string }).type === 'watch' || (m as { type?: string }).type === 'unwatch',
      );
      expect(sentAfterTimeout.at(-1)).toMatchObject({ type: 'unwatch' });
    });

    it('else branch waits for session(state=ended) after event(result) so flushed values and timelineUrl are observed', async () => {
      const rig = await open();
      await syncIdle(rig);

      let measuredValue: unknown = null;
      let measuredTimeline: string | null = null;
      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'run-to-end-flush',
            intent: { speed: 'max' },
            collect: ['Engine.speed'],
            measure: (front, ctx) => {
              measuredValue = ctx.run.variable('Engine.speed').get().value;
              measuredTimeline = front.timeline_url.get();
              return measuredValue;
            },
          },
        ],
        { file: 'sim.yaml' },
      );

      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'running' }, 1) },
        readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 10,
          paused: false,
          peers: { Engine: { sample_ms: 10, values: { speed: 100 } } },
        },
      );
      await rig.turn();

      // 1. Server delivers event(result) FIRST (session.state is still 'running', status.run becomes 'ended').
      await rig.deliver(
        event(
          {
            event: 'result',
            seq: 2,
            t_ms: 100,
            result: {
              vehicle_sil_run: 3,
              result: 'passed',
              ok: true,
              end: 'completed',
              message: 'Completed.',
              scenario: null,
              timing: null,
              traffic: null,
              check: null,
              participants: [],
              findings: [],
            },
          },
          1,
        ),
      );
      await rig.turn();

      // Must NOT have read collected values or run measure yet!
      expect(measuredValue).toBeNull();

      // 2. Server flushes final values + variables(state='ended'), then sends session(state='ended', timeline_url).
      await rig.deliver(
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 100,
          paused: false,
          peers: { Engine: { sample_ms: 100, values: { speed: 2450 } } },
        },
        {
          ...readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]),
          variables: {
            ...readyVariablesMsg('1', [{ name: 'speed', role: 'output' }]).variables,
            state: 'ended' as const,
          },
        },
        endSession(1, true),
      );

      const results = await sweepPromise;
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        ok: true,
        timeline_url: 'api/timeline/1',
        values: { 'Engine.speed': 2450 },
        output: 2450,
        error: null,
      });
      expect(measuredValue).toBe(2450);
      expect(measuredTimeline).toBe('api/timeline/1');
    });

    it('rejects scoped parameters combined with intent.scenario in front.run.start() and all sweep() combinations before POST api/run', async () => {
      const rig = await open();
      await syncIdle(rig);

      await expect(
        rig.front.run.start(
          { scenario: 'scenarios/brake.yaml' },
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 2.5 } },
        ),
      ).rejects.toMatchObject({
        name: 'ActionError',
        code: 'staged-parameters-with-scenario',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
      expect(rig.front.status.get().problem?.code).toBe('staged-parameters-with-scenario');
      const errMsg = rig.front.status.get().problem?.message ?? '';
      expect(errMsg).toMatch(/intent\.params/);
      expect(errMsg).toMatch(/runUntilMs/);

      // 1) sweepOptions.intent.scenario + item.parameters
      await expect(
        rig.front.sweep([{ name: 'c1', parameters: { 'Engine.k_p': 1 } }], {
          file: 'sim.yaml',
          intent: { scenario: 'scenarios/brake.yaml' },
        }),
      ).rejects.toMatchObject({
        code: 'staged-parameters-with-scenario',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');

      // 2) sweepOptions.parameters + item.intent.scenario
      await expect(
        rig.front.sweep([{ name: 'c2', intent: { scenario: 'scenarios/brake.yaml' } }], {
          file: 'sim.yaml',
          parameters: { 'Engine.k_p': 1 },
        }),
      ).rejects.toMatchObject({
        code: 'staged-parameters-with-scenario',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');

      // 3) item.intent.scenario + item.parameters
      await expect(
        rig.front.sweep(
          [
            {
              name: 'c3',
              intent: { scenario: 'scenarios/brake.yaml' },
              parameters: { 'Engine.k_p': 1 },
            },
          ],
          { file: 'sim.yaml' },
        ),
      ).rejects.toMatchObject({
        code: 'staged-parameters-with-scenario',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
    });

    it('allows empty parameters: {} with scenario, { scenario: undefined } / whitespace overrides, and continueOnError', async () => {
      const rig = await open();
      await syncIdle(rig);

      const sweepPromise = rig.front.sweep(
        [
          {
            name: 'empty-params-with-scenario',
            parameters: {},
            intent: { scenario: 'scenarios/brake.yaml' },
          },
          {
            name: 'scenario-undefined-override',
            parameters: { 'Engine.k_p': 1.5 },
            intent: { scenario: undefined },
          },
          {
            name: 'refused-with-scenario',
            parameters: { 'Engine.k_p': 2.0 },
            intent: { scenario: 'scenarios/brake.yaml' },
          },
          {
            name: 'whitespace-scenario-override',
            parameters: { 'Engine.k_p': 3.0 },
            intent: { scenario: '   ' },
          },
        ],
        {
          file: 'sim.yaml',
          intent: { scenario: 'scenarios/default.yaml' },
          continueOnError: true,
        },
      );

      // Case 0: sweepOptions.intent.scenario + parameters: {} + item.intent.scenario -> allowed (no staged params)
      const run0 = rig.http.expectOne('api/run');
      expect(run0.request.body).toMatchObject({
        file: 'sim.yaml',
        scenario: 'scenarios/brake.yaml',
      });
      expect(run0.request.body).not.toHaveProperty('start_paused', true);
      run0.flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      await rig.deliver(endSession(1, true));
      await rig.turn();

      // Case 1: item.intent { scenario: undefined } overrides sweepOptions.intent.scenario -> allowed with staged params
      const run1 = await vi.waitFor(() => rig.http.expectOne('api/run'));
      expect(run1.request.body).toMatchObject({ file: 'sim.yaml', start_paused: true });
      run1.flush({ instance: 'x', run_id: '2' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 2) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          2,
        ),
        readyVariablesMsg('2', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({ run_id: '2', operation: 1, all_queued: true });
      await rig.turn();
      const res1 = rig.http.expectOne('api/time');
      res1.flush(timeDecisionAck(2, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 2),
        {
          type: 'operation',
          run_id: '2',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );
      await rig.turn();
      await rig.deliver(endSession(2, true));
      await rig.turn();

      // Case 2: refused pre-flight without POST api/run; Case 3 runs immediately after
      const run3 = await vi.waitFor(() => rig.http.expectOne('api/run'));
      expect(run3.request.body).toMatchObject({
        file: 'sim.yaml',
        scenario: '   ',
        start_paused: true,
      });
      run3.flush({ instance: 'x', run_id: '3' });
      await rig.turn();
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 3) });
      await rig.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          3,
        ),
        readyVariablesMsg('3', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({ run_id: '3', operation: 1, all_queued: true });
      await rig.turn();
      const res3 = rig.http.expectOne('api/time');
      res3.flush(timeDecisionAck(3, 'resume', { time_epoch: 2 }));
      await rig.deliver(
        event(stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 3),
        {
          type: 'operation',
          run_id: '3',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );
      await rig.turn();
      await rig.deliver(endSession(3, true));

      const results = await sweepPromise;
      expect(results).toHaveLength(4);
      expect(results[0]).toMatchObject({
        index: 0,
        name: 'empty-params-with-scenario',
        ok: true,
        error: null,
      });
      expect(results[1]).toMatchObject({
        index: 1,
        name: 'scenario-undefined-override',
        ok: true,
        error: null,
      });
      expect(results[2]).toMatchObject({
        index: 2,
        name: 'refused-with-scenario',
        run_id: null,
        ok: false,
        result: null,
      });
      expect(results[2]!.error).toMatchObject({
        name: 'ActionError',
        code: 'staged-parameters-with-scenario',
        outcome: 'refused',
      });
      expect(results[3]).toMatchObject({
        index: 3,
        name: 'whitespace-scenario-override',
        ok: true,
        error: null,
      });
    });

    it('cancels Step-0 staged wait and sweep measure cleanly on front.close()', async () => {
      // 1. close() while waiting for t=0 rejects staged run.start() with code 'closed' (outcome 'unknown')
      const rigStaged = await open();
      await syncIdle(rigStaged);
      const startPromise = rigStaged.front.run.start(
        {},
        { file: 'sim.yaml', parameters: { 'Engine.p_gain': 2.5 } },
      );
      const runReq = rigStaged.http.expectOne('api/run');
      runReq.flush({ instance: 'x', run_id: '1' });
      await rigStaged.turn();
      rigStaged.front.close();
      await expect(startPromise).rejects.toMatchObject({
        code: 'closed',
        outcome: 'unknown',
      });

      // 2. close() during an async sweep measure() cancels via shared CloseWaitHook
      const rigSweep = await open();
      await syncIdle(rigSweep);
      let measureStarted!: () => void;
      const onMeasureStarted = new Promise<void>((resolve) => {
        measureStarted = resolve;
      });
      const sweepPromise = rigSweep.front.sweep(
        [
          {
            name: 'hang-measure',
            parameters: { 'Engine.p_gain': 3 },
            measure: () => {
              measureStarted();
              return new Promise<void>(() => undefined);
            },
          },
        ],
        { file: 'sim.yaml' },
      );
      const sweepRunReq = rigSweep.http.expectOne('api/run');
      sweepRunReq.flush({ instance: 'x', run_id: '1' });
      await rigSweep.turn();
      await rigSweep.deliver({
        type: 'session',
        session: summary({ phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) }, 1),
      });
      await rigSweep.deliver(
        event(
          stateEvent(
            1,
            {
              phase: 'waiting',
              paused: true,
              holding: true,
              paused_at_ms: 0,
              paused_at_ns: 0,
              time_epoch: 1,
            },
            {
              pause: ok,
              resume: ok,
              step: { ...ok, min_ms: 1, max_ms: 1000 },
              speed: { ...ok, min: 0.1, max: 100 },
              run_until: ok,
              write: ok,
            },
          ),
          1,
        ),
        readyVariablesMsg('1', [{ name: 'p_gain', role: 'parameter' }]),
      );
      await rigSweep.turn();
      const writeReq = rigSweep.http.expectOne('api/write');
      writeReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await rigSweep.turn();
      const resumeReq = rigSweep.http.expectOne('api/time');
      resumeReq.flush(timeDecisionAck(1, 'resume', { time_epoch: 2 }));
      await rigSweep.deliver(
        event(stateEvent(2, { phase: 'running', paused: false, holding: false, time_epoch: 2 }), 1),
        {
          type: 'operation',
          run_id: '1',
          seq: 1,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );
      await rigSweep.deliver(endSession(1, true));
      await onMeasureStarted;
      rigSweep.front.close();
      await expect(sweepPromise).rejects.toMatchObject({
        code: 'closed',
        outcome: 'unknown',
      });
    });

    it('propagates synchronous onCaseDone throws unchanged without double notification or starting the next case (U06)', async () => {
      for (const continueOnError of [false, true]) {
        const rig = await open();
        await syncIdle(rig);
        const sentinel = { tag: `sync-throw-${continueOnError}` };
        const seen: { index: number; ok: boolean; err: string | null }[] = [];
        const sweepResult = rig.front
          .sweep([{ name: 'c0', collect: ['Engine.speed'] }, { name: 'c1' }], {
            file: 'sim.yaml',
            continueOnError,
            onCaseDone: (res) => {
              seen.push({ index: res.index, ok: res.ok, err: res.error?.code ?? null });
              if (seen.length === 1) throw sentinel;
            },
          })
          .then(
            () => ({ threw: false as const, err: null }),
            (err: unknown) => ({ threw: true as const, err }),
          );
        await rig.turn();
        rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
        await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 1) });
        await rig.deliver(endSession(1, true));
        const outcome = await sweepResult;
        expect(outcome.threw).toBe(true);
        expect(outcome.err).toBe(sentinel);
        expect(seen).toEqual([{ index: 0, ok: true, err: null }]);
        rig.http.expectNone('api/run');
        // Watch subscriptions were released in finally before onCaseDone threw.
        const watches = rig.socket.sent.filter((m) => (m as { type?: string }).type === 'watch');
        const unwatches = rig.socket.sent.filter(
          (m) => (m as { type?: string }).type === 'unwatch',
        );
        expect(unwatches.length).toBe(watches.length);

        // Next normal start still succeeds cleanly after callback throw.
        const nextP = rig.front.run.start({}, { file: 'sim.yaml' });
        rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
        await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 2) });
        await expect(nextP).resolves.toMatchObject({ run_id: '2' });
      }
    });

    it('handles failure-notification throw, operational continuation, and void async Promise rejection in onCaseDone (U06)', async () => {
      // 1. Operational failure (pre-start refusal) stops on continueOnError=false, continues on true,
      //    and sync throw from failure notification aborts immediately with exact sentinel.
      {
        const rig = await open();
        await syncIdle(rig);
        const failSentinel = new Error('fail-callback-boom');
        const seen: { index: number; ok: boolean; err: string | null }[] = [];
        await expect(
          rig.front.sweep(
            [
              { name: 'bad', intent: { start_paused: 'false' as unknown as boolean } },
              { name: 'never' },
            ],
            {
              file: 'sim.yaml',
              continueOnError: false,
              onCaseDone: (res) => {
                seen.push({ index: res.index, ok: res.ok, err: res.error?.code ?? null });
              },
            },
          ),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        expect(seen).toEqual([]);
        rig.http.expectNone('api/run');

        const thrown = await rig.front
          .sweep(
            [
              { name: 'bad', intent: { start_paused: 'false' as unknown as boolean } },
              { name: 'never' },
            ],
            {
              file: 'sim.yaml',
              continueOnError: true,
              onCaseDone: (res) => {
                seen.push({ index: res.index, ok: res.ok, err: res.error?.code ?? null });
                throw failSentinel;
              },
            },
          )
          .catch((e: unknown) => e);
        expect(thrown).toBe(failSentinel);
        expect(seen).toEqual([{ index: 0, ok: false, err: 'invalid-argument' }]);
        rig.http.expectNone('api/run');
      }

      // 2. Async Promise returned by onCaseDone is not awaited (void contract) and rejection is observed by caller.
      {
        const rig = await open();
        await syncIdle(rig);
        const observedRejections: string[] = [];
        const sweepP = rig.front.sweep([{ name: 'c0' }, { name: 'c1' }], {
          file: 'sim.yaml',
          onCaseDone: ((res: { name: string }) => {
            const p = Promise.reject(new Error(`async-${res.name}`));
            void p.catch((e: Error) => {
              observedRejections.push(e.message);
            });
            return p;
          }) as (res: { name: string }) => void,
        });
        await rig.turn();
        rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '10' });
        await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 10) });
        await rig.deliver(endSession(10, true));
        await rig.turn();
        rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '11' });
        await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 11) });
        await rig.deliver(endSession(11, true));
        const res = await sweepP;
        expect(res.map((r) => r.name)).toEqual(['c0', 'c1']);
        expect(observedRejections).toEqual(['async-c0', 'async-c1']);
      }
    });

    it('merges sweep/case start_paused with case priority, fills true only when merged is undefined for runUntilMs, and rejects invalid/accessor values (U09)', async () => {
      const rig = await open();
      await syncIdle(rig);

      // Invalid start_paused via inherited, non-enumerable, and self-deleting getter (read once) -> 0 POST api/run.
      const inheritedBad = Object.create({ start_paused: 'false' }) as Record<string, unknown>;
      await expect(
        rig.front.sweep([{ name: 'c0', runUntilMs: 10 }], {
          file: 'sim.yaml',
          intent: inheritedBad,
        }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      const nonEnumBad: Record<string, unknown> = {};
      Object.defineProperty(nonEnumBad, 'start_paused', { value: null, enumerable: false });
      await expect(
        rig.front.sweep([{ name: 'c0', intent: nonEnumBad }], { file: 'sim.yaml' }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      let reads = 0;
      const selfDel: Record<string, unknown> = {};
      Object.defineProperty(selfDel, 'start_paused', {
        configurable: true,
        enumerable: true,
        get() {
          reads += 1;
          delete selfDel['start_paused'];
          return 'false';
        },
      });
      await expect(
        rig.front.sweep([{ name: 'c0', intent: selfDel, runUntilMs: 10 }], { file: 'sim.yaml' }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect(reads).toBe(1);
      rig.http.expectNone('api/run');

      // Explicit false on case overrides sweep start_paused: true and is NOT overwritten by runUntilMs.
      const swExplicitFalse = rig.front
        .sweep([{ name: 'explicit-false', intent: { start_paused: false }, runUntilMs: 10 }], {
          file: 'sim.yaml',
          intent: { start_paused: true },
        })
        .catch((e: unknown) => e);
      await rig.turn();
      const runFalse = rig.http.expectOne('api/run');
      expect(Object.hasOwn(runFalse.request.body as object, 'start_paused')).toBe(false);
      runFalse.flush({ instance: 'x', run_id: '20' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 20) });
      await rig.deliver(
        event(stateEvent(1, { phase: 'running', paused: false, time_epoch: 1 }), 20),
        readyVariablesMsg('20', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      // Running run refuses runUntil -> sweep stops run and rejects not-paused.
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '20' });
      await expect(swExplicitFalse).resolves.toMatchObject({
        code: 'not-paused',
        outcome: 'refused',
      });
      await rig.deliver(endSession(20, true));

      // Explicit undefined on case clears sweep start_paused: false so runUntilMs fills start_paused: true.
      const swFillTrue = rig.front.sweep(
        [{ name: 'fill-true', intent: { start_paused: undefined }, runUntilMs: 10 }],
        { file: 'sim.yaml', intent: { start_paused: false } },
      );
      await rig.turn();
      const runTrue = rig.http.expectOne('api/run');
      expect((runTrue.request.body as Record<string, unknown>)['start_paused']).toBe(true);
      runTrue.flush({ instance: 'x', run_id: '21' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 21) });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { phase: 'waiting', holding: true }), 21),
        readyVariablesMsg('21', [{ name: 'k_p', role: 'parameter' }]),
      );
      await rig.turn();
      const uReq = rig.http.expectOne('api/time');
      expect(uReq.request.body).toMatchObject({ command: 'run_until', at_ms: 10 });
      uReq.flush(timeDecisionAck('21', 'run_until', { at_ms: 10, time_epoch: 2 }));
      await rig.deliver(
        event(commandEvent(2, 'run_until', 1, { at_ms: 10 }), 21),
        event(pausedAt(3, 10, 2, { holding: false }), 21),
      );
      await rig.turn();
      rig.http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '21' });
      await rig.deliver(endSession(21, true));
      const filled = await swFillTrue;
      expect(filled).toHaveLength(1);
      expect(filled[0]?.ok).toBe(true);
      rig.http.verify();
    });

    it('reads sweepOptions.intent.start_paused once across multiple cases and rejects invalid base start_paused even with case override or empty cases (U09)', async () => {
      const rig = await open();
      await syncIdle(rig);

      // 1a. Self-deleting / invocation-counted getter on sweepOptions.intent.start_paused across 2 cases:
      //     read exactly once at sweep() entry, and both cases receive start_paused: true.
      let baseReads = 0;
      const baseSelfDel: Record<string, unknown> = {};
      Object.defineProperty(baseSelfDel, 'start_paused', {
        configurable: true,
        enumerable: true,
        get() {
          baseReads += 1;
          delete baseSelfDel['start_paused'];
          return true;
        },
      });
      const multiP = rig.front.sweep([{ name: 'c1' }, { name: 'c2' }], {
        file: 'sim.yaml',
        intent: baseSelfDel,
      });
      await rig.turn();
      const req1 = rig.http.expectOne('api/run');
      expect((req1.request.body as Record<string, unknown>)['start_paused']).toBe(true);
      req1.flush({ instance: 'x', run_id: '31' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 31) });
      await rig.deliver(endSession(31, true));

      await rig.turn();
      const req2 = rig.http.expectOne('api/run');
      expect((req2.request.body as Record<string, unknown>)['start_paused']).toBe(true);
      req2.flush({ instance: 'x', run_id: '32' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 32) });
      await rig.deliver(endSession(32, true));

      const multiRes = await multiP;
      expect(baseReads).toBe(1);
      expect(multiRes.map((r) => ({ name: r.name, ok: r.ok }))).toEqual([
        { name: 'c1', ok: true },
        { name: 'c2', ok: true },
      ]);

      // 1b. Nested Ethernet connect object in sweepOptions.intent is deep-snapshotted at sweep() entry,
      //     so mutating it while case 1 runs does not leak into case 2.
      const baseEth = { physical: 'eth0', virtual: 'tap:vsil0' };
      const connectSweepP = rig.front.sweep([{ name: 'eth1' }, { name: 'eth2' }], {
        file: 'sim.yaml',
        intent: { connect: { ETH: baseEth } },
      });
      await rig.turn();
      const ethReq1 = rig.http.expectOne('api/run');
      expect((ethReq1.request.body as Record<string, unknown>)['connect']).toEqual({
        ETH: { physical: 'eth0', virtual: 'tap:vsil0' },
      });
      baseEth.physical = 'eth1';
      baseEth.virtual = 'tap:vsil1';
      ethReq1.flush({ instance: 'x', run_id: '33' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 33) });
      await rig.deliver(endSession(33, true));

      await rig.turn();
      const ethReq2 = rig.http.expectOne('api/run');
      expect((ethReq2.request.body as Record<string, unknown>)['connect']).toEqual({
        ETH: { physical: 'eth0', virtual: 'tap:vsil0' },
      });
      ethReq2.flush({ instance: 'x', run_id: '34' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 34) });
      await rig.deliver(endSession(34, true));
      const connectSweepRes = await connectSweepP;
      expect(connectSweepRes.map((r) => ({ name: r.name, ok: r.ok }))).toEqual([
        { name: 'eth1', ok: true },
        { name: 'eth2', ok: true },
      ]);

      // 1c. Per-case nested Ethernet connect object in cases[1].intent is also deep-snapshotted at sweep() entry,
      //     so mutating it while case 0 runs does not leak into case 1's POST.
      const caseEth = { physical: 'eth0', virtual: 'tap:vsil0' };
      const caseSweepP = rig.front.sweep(
        [{ name: 'case0' }, { name: 'case1', intent: { connect: { ETH: caseEth } } }],
        { file: 'sim.yaml' },
      );
      await rig.turn();
      const caseReq0 = rig.http.expectOne('api/run');
      caseEth.physical = 'eth1';
      caseEth.virtual = 'tap:vsil1';
      caseReq0.flush({ instance: 'x', run_id: '35' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 35) });
      await rig.deliver(endSession(35, true));

      await rig.turn();
      const caseReq1 = rig.http.expectOne('api/run');
      expect((caseReq1.request.body as Record<string, unknown>)['connect']).toEqual({
        ETH: { physical: 'eth0', virtual: 'tap:vsil0' },
      });
      caseReq1.flush({ instance: 'x', run_id: '36' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 36) });
      await rig.deliver(endSession(36, true));
      const caseSweepRes = await caseSweepP;
      expect(caseSweepRes.map((r) => ({ name: r.name, ok: r.ok }))).toEqual([
        { name: 'case0', ok: true },
        { name: 'case1', ok: true },
      ]);

      // 1d. Reordering or mutating the caller's cases array inside onCaseDone cannot mismatch
      //     each case's file/name with its snapshotted Ethernet connect selection.
      const mutableCases = [
        { name: 'a', file: 'a.yaml', intent: { connect: { ETH: { virtual: 'tap:a' } } } },
        { name: 'b', file: 'b.yaml', intent: { connect: { ETH: { virtual: 'tap:b' } } } },
        { name: 'c', file: 'c.yaml', intent: { connect: { ETH: { virtual: 'tap:c' } } } },
      ];
      const reorderSweepP = rig.front.sweep(mutableCases, {
        onCaseDone: (res) => {
          if (res.index === 0) {
            [mutableCases[1], mutableCases[2]] = [mutableCases[2]!, mutableCases[1]!];
            mutableCases.push({
              name: 'd',
              file: 'd.yaml',
              intent: { connect: { ETH: { virtual: 'tap:d' } } },
            });
          }
        },
      });
      const expectedRuns = [
        { id: 37, file: 'a.yaml', virtual: 'tap:a' },
        { id: 38, file: 'b.yaml', virtual: 'tap:b' },
        { id: 39, file: 'c.yaml', virtual: 'tap:c' },
      ];
      for (const exp of expectedRuns) {
        await rig.turn();
        const req = rig.http.expectOne('api/run');
        expect(req.request.body).toMatchObject({
          file: exp.file,
          disable: [],
          connect: { ETH: { virtual: exp.virtual } },
        });
        req.flush({ instance: 'x', run_id: String(exp.id) });
        await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, exp.id) });
        await rig.deliver(endSession(exp.id, true));
      }
      const reorderRes = await reorderSweepP;
      expect(reorderRes.map((r) => ({ name: r.name, ok: r.ok }))).toEqual([
        { name: 'a', ok: true },
        { name: 'b', ok: true },
        { name: 'c', ok: true },
      ]);
      rig.http.expectNone('api/run');

      // 1b. Invalid sweepOptions.intent.start_paused with valid case override rejects up front (0 POST api/run).
      await expect(
        rig.front.sweep([{ name: 'override-ok', intent: { start_paused: true } }], {
          file: 'sim.yaml',
          intent: { start_paused: 'false' as unknown as boolean },
        }),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        message: 'start_paused must be a boolean',
        outcome: 'refused',
      });
      await expect(
        rig.front.sweep([{ name: 'override-ok', intent: { start_paused: true } }], {
          file: 'sim.yaml',
          continueOnError: true,
          intent: { start_paused: null as unknown as boolean },
        }),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        message: 'start_paused must be a boolean',
        outcome: 'refused',
      });

      // 1c. Invalid sweepOptions.intent.start_paused with empty cases: [] still rejects up front.
      await expect(
        rig.front.sweep([], {
          file: 'sim.yaml',
          intent: { start_paused: 'false' as unknown as boolean },
        }),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        message: 'start_paused must be a boolean',
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
      rig.http.verify();
    });
  });

  describe('role: bridge outside surfacing', () => {
    it('surfaces role: bridge participants from check.raw.time_lock.because alongside external attaches', async () => {
      const checkWithBridge = {
        file: 'sim.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        participants: [
          {
            name: 'CanBridge',
            line: 10,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described',
            variables: [],
            control: null,
            role: 'bridge',
          },
        ],
        networks: [{ name: 'CAN_EXT', kind: 'can', participants: ['Engine', 'CanBridge'] }],
        findings: [],
        scenario: null,
      } as unknown as CheckResult;
      Object.defineProperty(checkWithBridge, 'raw', {
        value: { time_lock: { locked: true, because: ['ETH_EXT', 'CanBridge'] } },
      });

      const rig = await running(
        stateEvent(1, {
          outside: [
            {
              network: 'ETH_EXT',
              target: 'eth0',
              participant: 'bridge.ETH_EXT',
              link: 'up',
              bus: null,
              nothing_received: false,
              condition: 'ok',
              reasons: [],
            },
          ],
        }),
      );
      await rig.deliver(
        event({
          event: 'check',
          t_ms: 0,
          check: {
            vehicle_sil_check: 2,
            file: 'sim.yaml',
            result: 'passed',
            errors: 0,
            warnings: 0,
            notes: 0,
            stop_at_ms: null,
            participants: [
              {
                name: 'CanBridge',
                line: 10,
                required: true,
                enabled: true,
                manual: false,
                step_ms: 10,
                status: 'described',
                variables: [],
                control: null,
                role: 'bridge',
              },
            ],
            networks: [{ name: 'CAN_EXT', kind: 'can', participants: ['Engine', 'CanBridge'] }],
            time_lock: { locked: true, because: ['ETH_EXT', 'CanBridge'] },
            findings: [],
            scenario: null,
          },
        }),
      );

      const rows = rig.front.outside.get();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ network: 'ETH_EXT', target: 'eth0' });
      expect(rows[1]).toMatchObject({
        network: 'CAN_EXT',
        participant: 'CanBridge',
        target: 'role: bridge',
        role: 'bridge',
        time_locked: true,
      });
    });

    it('rejects fractional, negative, and above-limit runUntilMs locally with 0 POST /api/run (U03)', async () => {
      const rig = await open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      for (const bad of [-1, 1.5, 1_000_000_000_001, Number.NaN]) {
        await expect(
          rig.front.sweep([{ name: 'bad-until', runUntilMs: bad }], { file: 'sim.yaml' }),
        ).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
      }
      rig.http.expectNone('api/run');
      rig.http.expectNone('api/time');
    });
  });
});
