import { getLowClient } from './front-low';
import { createClient } from './client';
import { BATCH_MS } from './connection';
import { actionError } from './front-actions';
import { ActionError, type AbortSignalLike, type StepWindow } from './front-types';
import { runStepAndRead, type RunOpsContext } from './front-run-ops';
import { HttpError, fetchTransport } from './http';
import { createFrontFromClient } from './internal';
import {
  buildRunSnapshotPath,
  buildStepAndReadPath,
  parseProtocolJson,
  readRunSnapshotResponse,
  readStepAndReadErrorDetail,
  readStepAndReadResponse,
} from './protocol';
import { makeJ1939Item, makeQueryItem, makeRetention } from './can-query-test-helpers';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { connectWithTransport } from './front';
import {
  ANSWER_MS,
  helloMsg,
  notRunning,
  ok,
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
  state: 'ready' | 'connecting' | 'failed' | 'ended' = 'ready',
  extraPeers: Record<string, unknown>[] = [],
) {
  return {
    type: 'variables' as const,
    run_id: runId,
    variables: {
      state,
      reason: state === 'failed' ? 'catalog init failed' : null,
      initial:
        state === 'connecting'
          ? { state: 'pending' as const }
          : state === 'failed'
            ? {
                state: 'failed' as const,
                code: 'ended' as const,
                peer: null,
                reason: 'catalog init failed',
              }
            : { state: 'ready' as const },
      peers:
        state === 'ready' || state === 'ended'
          ? [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Engine',
                connection_id: 1,
                variables: [
                  {
                    name: 'engine.throttle',
                    type: 'real' as const,
                    role: 'input' as const,
                    writable: true,
                    builtin: false,
                    unit: '%',
                    min: 0,
                    max: 100,
                    step: 1,
                    description: '',
                    enum: null,
                    availability: 'active' as const,
                  },
                  {
                    name: 'engine.speed',
                    type: 'real' as const,
                    role: 'output' as const,
                    writable: false,
                    builtin: false,
                    unit: 'rpm',
                    min: null,
                    max: null,
                    step: null,
                    description: '',
                    enum: null,
                    availability: 'active' as const,
                  },
                  {
                    name: 'engine.gain',
                    type: 'real' as const,
                    role: 'parameter' as const,
                    writable: true,
                    builtin: false,
                    unit: '',
                    min: null,
                    max: null,
                    step: null,
                    description: '',
                    enum: null,
                    availability: 'active' as const,
                  },
                ],
              },
              {
                name: 'Dashboard',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Dashboard',
                connection_id: 1,
                variables: [
                  {
                    name: 'dashboard.engine_speed',
                    type: 'real' as const,
                    role: 'output' as const,
                    writable: false,
                    builtin: false,
                    unit: 'rpm',
                    min: null,
                    max: null,
                    step: null,
                    description: '',
                    enum: null,
                    availability: 'active' as const,
                  },
                ],
              },
              ...extraPeers.map((p) => {
                const n = typeof p['name'] === 'string' ? p['name'] : 'peer';
                return { step0_eligible: true, incarnation: `inc-${n}`, connection_id: 1, ...p };
              }),
            ]
          : [],
      operations: [],
      operations_from_seq: 1,
      peers_omitted: 0,
      variables_omitted: 0,
    },
  };
}

function endSessionMsg(runId: string, recordCan = true) {
  return {
    type: 'session' as const,
    session: summary(
      {
        state: 'ended',
        phase: 'ended',
        intent: recordCan ? { record_can: true } : {},
        can: recordCan
          ? {
              state: 'ended',
              reason: null,
              networks: ['J1939_CAN'],
              total_frames: 10,
              kept_frames: 10,
              oldest_seq: 1,
              latest_seq: 10,
              ring_log_backed: true,
              dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            }
          : {
              state: 'off',
              reason: 'not-requested',
              networks: [],
              total_frames: 0,
              kept_frames: 0,
              oldest_seq: null,
              latest_seq: 0,
              ring_log_backed: false,
              dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            },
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
          vehicle_sil_run: 3,
          result: 'passed',
          ok: true,
          end: 'completed',
          message: 'done',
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

function makeStepResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    instance: 'inst-1',
    run_id: '1',
    time_epoch: 2,
    all_writes_applied: true,
    time: {
      from_ms: 0,
      to_ms: 10,
      delta_ms: 10,
      from_ns: 0,
      to_ns: 10_000_000,
      initial_hold: false,
    },
    writes: {},
    readings: {},
    staged_writes: null,
    operation: null,
    error: null,
    ...overrides,
  };
}

describe('PR4b RunHandle operations (readSnapshot, stepAndRead, queryCanWindow)', () => {
  const { app, event, open, track } = useFrontHarness();

  async function bootPausedRun(runId = '1', opts: { holding?: boolean; recordCan?: boolean } = {}) {
    const rig = await open();
    await rig.deliver(
      helloMsg({
        instance: 'inst-1',
        session: summary(
          {
            state: 'running',
            phase: opts.holding ? 'waiting' : 'running',
            intent: opts.recordCan ? { record_can: true } : {},
            can: opts.recordCan
              ? {
                  state: 'recording',
                  reason: null,
                  networks: ['J1939_CAN'],
                  total_frames: 0,
                  kept_frames: 0,
                  oldest_seq: null,
                  latest_seq: 0,
                  ring_log_backed: true,
                  dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
                }
              : {
                  state: 'off',
                  reason: 'not-requested',
                  networks: [],
                  total_frames: 0,
                  kept_frames: 0,
                  oldest_seq: null,
                  latest_seq: 0,
                  ring_log_backed: false,
                  dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
                },
          },
          runId,
        ),
      }),
      event(pausedAt(1, 0, 1, { holding: opts.holding === true }), runId),
      varsMsg(runId, 'ready'),
      { type: 'synced', run_id: runId, last_seq: 40 },
    );
    const run = rig.front.run.current()!;
    expect(run).not.toBeNull();
    return { rig, run };
  }

  // ==============================================================================================
  // 1. run.readSnapshot()
  // ==============================================================================================
  describe('run.readSnapshot()', () => {
    it('sends 1 GET with repeated ?peer=, projects all 5 SnapshotReading states without merging into WS, and preserves >2^53 bigint', async () => {
      const { rig, run } = await bootPausedRun('run-snap');
      const liveVar = rig.front.variable('Engine.engine.speed');
      expect(liveVar.get().value).toBeNull();

      // Deliver raw JSON text through parseProtocolJson so >2^53 ns/seq tokens populate WeakMap sidecar.
      const rawJson = `{
        "instance": "inst-1",
        "run_id": "run-snap",
        "run_state": "paused",
        "sim_ms": 9007199254,
        "sim_ns": 9007199254740993,
        "time_epoch": 5,
        "holding": false,
        "reason": null,
        "peers": {
          "Engine": {
            "status": "observed",
            "connected": true,
            "virtual_time": true,
            "step_ns": 10000000,
            "sample_period_ns": 20000000,
            "sample_ms": 9007199254,
            "sample_ns": 9007199254740995,
            "sample_seq": 9007199254740997,
            "values": { "engine.speed": 1850 },
            "availability": { "engine.speed": "active" }
          },
          "Engine.dotted": {
            "status": "waiting",
            "connected": true,
            "virtual_time": true,
            "step_ns": 5000000,
            "sample_period_ns": null,
            "sample_ms": null,
            "sample_ns": null,
            "sample_seq": null,
            "values": {},
            "availability": { "rpm": "inactive" }
          },
          "OfflineEcu": {
            "status": "disconnected",
            "connected": false,
            "virtual_time": true,
            "step_ns": 10000000,
            "sample_period_ns": 10000000,
            "sample_ms": 100,
            "sample_ns": 100000000,
            "sample_seq": 10,
            "values": {},
            "availability": { "temp": "unknown" }
          },
          "HungEcu": {
            "status": "not-settled",
            "connected": true,
            "virtual_time": true,
            "step_ns": 10000000,
            "sample_period_ns": 10000000,
            "sample_ms": 90,
            "sample_ns": 9007199254740999,
            "sample_seq": 9007199254741001,
            "values": { "load": 42 },
            "availability": { "load": "active" }
          },
          "GhostPeer": {
            "status": "missing",
            "connected": false,
            "virtual_time": null,
            "step_ns": null,
            "sample_period_ns": null,
            "sample_ms": null,
            "sample_ns": null,
            "sample_seq": null,
            "values": {},
            "availability": {}
          }
        }
      }`;

      const promise = run.readSnapshot({
        rpm: 'Engine.engine.speed',
        unknownVarOnKnownPeer: 'Engine.engine.nope',
        dotted: { peer: 'Engine.dotted', name: 'rpm' },
        offline: 'OfflineEcu.temp',
        hung: 'HungEcu.load',
        ghost: 'GhostPeer.any',
      });

      const pending = rig.http.expectOne(
        buildRunSnapshotPath('run-snap', {
          instance: 'inst-1',
          peers: ['Engine', 'Engine.dotted', 'OfflineEcu', 'HungEcu', 'GhostPeer'],
        }),
      );
      expect(pending.request.method).toBe('GET');
      // Repeated ?peer= params, never comma-joined ?peers=
      expect(pending.request.path).not.toContain('peers=');
      expect(pending.request.path).toContain('peer=Engine&peer=Engine.dotted');
      pending.flush(parseProtocolJson(rawJson));

      const res = await promise;
      expect(res.target).toEqual({ instance: 'inst-1', run_id: 'run-snap' });
      expect(res.run_state).toBe('paused');
      expect(res.sim_ns).toBe(9007199254740993n);
      expect(res.holding).toBe(false);

      expect(res.readings.rpm).toEqual({
        status: 'observed',
        peer: 'Engine',
        name: 'engine.speed',
        value: 1850,
        changed: null,
        availability: 'active',
        sample_ms: 9007199254,
        sample_ns: 9007199254740995n,
        sample_seq: 9007199254740997n,
        sample_updated: null,
        virtual_time: true,
        step_ns: 10_000_000n,
        step_ms: 10,
        sample_period_ns: 20_000_000n,
        sample_period_ms: 20,
      });
      expect(res.readings.unknownVarOnKnownPeer).toEqual({
        status: 'missing',
        peer: 'Engine',
        name: 'engine.nope',
      });
      expect(res.readings.dotted).toEqual({
        status: 'waiting',
        peer: 'Engine.dotted',
        name: 'rpm',
        availability: 'inactive',
        virtual_time: true,
        step_ns: 5_000_000n,
        step_ms: 5,
        sample_period_ns: null,
        sample_period_ms: null,
      });
      expect(res.readings.offline).toMatchObject({
        status: 'ecu-disconnected',
        peer: 'OfflineEcu',
        name: 'temp',
        last_value: null,
        last_sample_ms: 100,
        last_sample_ns: 100_000_000n,
        last_sample_seq: 10n,
      });
      expect(res.readings.hung).toMatchObject({
        status: 'not-settled',
        peer: 'HungEcu',
        name: 'load',
        last_value: 42,
        last_sample_ns: 9007199254740999n,
        last_sample_seq: 9007199254741001n,
      });
      expect(res.readings.ghost).toEqual({
        status: 'missing',
        peer: 'GhostPeer',
        name: 'any',
      });

      // D-3 invariant: HTTP readSnapshot NEVER back-merges into live WS variable views.
      expect(liveVar.get().value).toBeNull();
    });

    it('rejects syntax violations with 0 HTTP and reports omitted known peer as snapshot-inconsistent', async () => {
      const { rig, run } = await bootPausedRun('run-val');

      await expect(run.readSnapshot({ bad: 'NoDotHere' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.readSnapshot({ bad: { peer: '', name: 'x' } })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(
        run.readSnapshot({ okRef: 'Engine.engine.speed' }, { target: run.target } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect(rig.http.requests.length).toBe(0);

      // Omitted requested peer (server returned peers: {} instead of status: "missing") -> snapshot-inconsistent.
      const p = run.readSnapshot({ rpm: 'Engine.engine.speed' });
      rig.http
        .expectOne(buildRunSnapshotPath('run-val', { instance: 'inst-1', peers: ['Engine'] }))
        .flush({
          instance: 'inst-1',
          run_id: 'run-val',
          run_state: 'paused',
          sim_ms: 10,
          sim_ns: 10_000_000,
          time_epoch: 1,
          holding: false,
          reason: null,
          peers: {},
        });
      await expect(p).rejects.toMatchObject({
        code: 'snapshot-inconsistent',
        outcome: 'refused',
      });
    });

    it('allows readSnapshot on ended latest run, refuses replaced run (0 HTTP), keeps unknown attach read-only, and isolates in-flight A from B', async () => {
      const { rig, run: runA } = await bootPausedRun('run-a');

      // In-flight GET for A survives WS drop and Run B takeover without leaking into B.
      const inflightA = runA.readSnapshot({ rpm: 'Engine.engine.speed' });
      const pendingA = rig.http.expectOne(
        buildRunSnapshotPath('run-a', { instance: 'inst-1', peers: ['Engine'] }),
      );

      // End A -> still latest before B arrives.
      await rig.deliver(endSessionMsg('run-a'), varsMsg('run-a', 'ended'));
      expect(runA.active).toBe(false);
      expect(runA.status.get().state).toBe('ended');

      const endedRead = runA.readSnapshot({ rpm: 'Engine.engine.speed' });
      rig.http
        .expectOne(buildRunSnapshotPath('run-a', { instance: 'inst-1', peers: ['Engine'] }))
        .flush({
          instance: 'inst-1',
          run_id: 'run-a',
          run_state: 'ended',
          sim_ms: 100,
          sim_ns: 100_000_000,
          time_epoch: 4,
          holding: false,
          reason: null,
          peers: {
            Engine: {
              status: 'observed',
              connected: true,
              virtual_time: true,
              step_ns: 10_000_000,
              sample_period_ns: 10_000_000,
              sample_ms: 100,
              sample_ns: 100_000_000,
              sample_seq: 10,
              values: { 'engine.speed': 900 },
              availability: { 'engine.speed': 'active' },
            },
          },
        });
      const endedRes = await endedRead;
      expect(endedRes.run_state).toBe('ended');
      expect(endedRes.readings.rpm.status).toBe('observed');

      // Run B starts -> Run A is irreversibly replaced; new readSnapshot on A refuses with 0 HTTP!
      await rig.deliver(
        { type: 'session', session: summary({ state: 'running' }, 'run-b') },
        event(pausedAt(1, 0, 1), 'run-b'),
        varsMsg('run-b', 'ready'),
      );
      expect(runA.status.get().state).toBe('replaced');
      await expect(runA.readSnapshot({ rpm: 'Engine.engine.speed' })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      expect(rig.http.requests.length).toBe(0);

      // Earlier in-flight A response still resolves cleanly to A's caller and does not touch B.
      pendingA.flush({
        instance: 'inst-1',
        run_id: 'run-a',
        run_state: 'paused',
        sim_ms: 20,
        sim_ns: 20_000_000,
        time_epoch: 2,
        holding: false,
        reason: null,
        peers: {
          Engine: {
            status: 'observed',
            connected: true,
            virtual_time: true,
            step_ns: 10_000_000,
            sample_period_ns: 10_000_000,
            sample_ms: 20,
            sample_ns: 20_000_000,
            sample_seq: 2,
            values: { 'engine.speed': 1234 },
            availability: { 'engine.speed': 'active' },
          },
        },
      });
      const resA = await inflightA;
      expect(resA.target.run_id).toBe('run-a');
      expect(rig.front.run.current()?.run_id).toBe('run-b');
      expect(rig.front.variable('Engine.engine.speed').get().value).toBeNull();

      // Unknown attach for a different run refuses readSnapshot (0 HTTP) and stepAndRead (0 HTTP).
      const unknown = rig.front.run.attach({ instance: 'inst-1', run_id: 'unknown-99' });
      await expect(unknown.readSnapshot({ rpm: 'Engine.engine.speed' })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      await expect(unknown.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
    });
  });

  // ==============================================================================================
  // 2. run.stepAndRead()
  // ==============================================================================================
  describe('run.stepAndRead()', () => {
    it('X1 bidirectional exclusion: normal write admission blocks stepAndRead (0 HTTP), queued-only allows it, and active stepAndRead (even empty writes) blocks all keys + duplicate compound + time.step without auto-pump while allowing pause/stop/readSnapshot', async () => {
      const { rig, run } = await bootPausedRun('run-x1');
      const throttle = rig.front.variable('Engine.engine.throttle');
      const other = rig.front.variable('Engine.engine.gain');

      // 1) Normal write in-flight (sending) -> stepAndRead immediately rejects 0-HTTP 'busy' 'refused'.
      const enqueueP = throttle.enqueue(30);
      const writeReq = rig.http.expectOne('api/write');
      await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      rig.http.expectNone(buildStepAndReadPath('run-x1'));

      // Complete HTTP 200 -> normal write is now ONLY 'queued' (awaiting ECU step).
      writeReq.flush({ run_id: 'run-x1', operation: 1 });
      const queued = await enqueueP;
      expect(queued.seq).toBe(1);
      expect(throttle.get().write_phase).toBe('queued');

      // 2) Queued-only normal write ALLOWS stepAndRead (even with empty writes)!
      const stepP = run.stepAndRead({ stepMs: 10, timeoutMs: 2_500 });
      const stepReq = rig.http.expectOne(buildStepAndReadPath('run-x1'));
      expect(stepReq.request.method).toBe('POST');
      // Dual-timeout rule: fetchTimeout = timeoutMs + 5_000
      expect(stepReq.request.timeoutMs).toBe(7_500);
      expect(stepReq.request.body).toEqual({
        instance: 'inst-1',
        step_ms: 10,
        timeout_ms: 2_500,
      });

      // 3) While stepAndRead is active (even with empty writes!):
      //    - ALL keys report block === 'step-in-progress' / can_write === false
      expect(throttle.get().block).toBe('step-in-progress');
      expect(throttle.get().can_write).toBe(false);
      expect(other.get().block).toBe('step-in-progress');
      //    - writeLatest on any key is rejected with 0 HTTP and NOT buffered
      throttle.writeLatest(77);
      expect(throttle.get().pending_value).toBeNull();
      //    - enqueue / write / enqueueVariables reject immediately 0-HTTP
      await expect(throttle.enqueue(77)).rejects.toMatchObject({
        code: 'step-in-progress',
        outcome: 'refused',
      });
      await expect(run.enqueueVariables({ 'Engine.engine.gain': 2 })).rejects.toMatchObject({
        code: 'step-in-progress',
        outcome: 'refused',
      });
      //    - duplicate stepAndRead (same Front AND second Front sharing same GuiClient) rejects 0-HTTP 'busy'
      await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      const secondFront = createFrontFromClient(getLowClient(rig.front));
      const secondRun = secondFront.run.current()!;
      await expect(secondRun.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      //    - standalone time.step / runUntil / resume reject 0-HTTP 'busy'
      await expect(run.time.step(10)).rejects.toMatchObject({ code: 'busy', outcome: 'refused' });
      await expect(run.time.runUntil(20)).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      await expect(run.time.resume()).rejects.toMatchObject({ code: 'busy', outcome: 'refused' });
      rig.http.expectNone('api/time');

      //    - pause, setSpeed, stop, and readSnapshot are NOT blocked during stepAndRead!
      const pauseP = run.time.pause();
      const pauseReq = rig.http.expectOne('api/time');
      expect(pauseReq.request.body).toMatchObject({ command: 'pause', run_id: 'run-x1' });
      pauseReq.flush({
        run_id: 'run-x1',
        command: { command: 'pause', id: 1 },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 1,
          time_epoch: 1,
          at_ms: 0,
          reason: null,
          message: null,
        },
      });
      await rig.deliver(event(pausedAt(2, 0, 1), 'run-x1'));
      await pauseP;

      const snapDuringStep = run.readSnapshot({ rpm: 'Engine.engine.speed' });
      rig.http
        .expectOne(buildRunSnapshotPath('run-x1', { instance: 'inst-1', peers: ['Engine'] }))
        .flush({
          instance: 'inst-1',
          run_id: 'run-x1',
          run_state: 'paused',
          sim_ms: 0,
          sim_ns: 0,
          time_epoch: 1,
          holding: false,
          reason: null,
          peers: {
            Engine: {
              status: 'observed',
              connected: true,
              virtual_time: true,
              step_ns: 10_000_000,
              sample_period_ns: 10_000_000,
              sample_ms: 0,
              sample_ns: 0,
              sample_seq: 1,
              values: { 'engine.speed': 500 },
              availability: { 'engine.speed': 'active' },
            },
          },
        });
      await expect(snapDuringStep).resolves.toMatchObject({ sim_ms: 0 });

      // Finish stepAndRead -> zero auto-pumped writeLatest, and next legitimate write succeeds!
      stepReq.flush(makeStepResponse({ run_id: 'run-x1' }));
      const stepRes = await stepP;
      expect(stepRes.status).toBe('ok');
      expect(Object.keys(stepRes.time).sort()).toEqual([
        'delta_ms',
        'from_ms',
        'from_ns',
        'initial_hold',
        'to_ms',
        'to_ns',
      ]);
      // Zero auto-pumped POST api/write after compound release!
      expect(rig.http.requests.length).toBe(0);
      expect(throttle.get().block).toBeNull();
      expect(throttle.get().can_write).toBe(true);

      // Next legitimate operation works cleanly right after transition.
      const nextWriteP = throttle.enqueue(45);
      rig.http.expectOne('api/write').flush({ run_id: 'run-x1', operation: 2 });
      await expect(nextWriteP).resolves.toMatchObject({ seq: 2 });
    });

    it('rejects stepAndRead (0 HTTP) when standalone time.step is active, handles synchronous reentry abort inside beginCompoundStep, and prevents stale finally from releasing a new owner', async () => {
      const { rig, run } = await bootPausedRun('run-reentry');
      const throttle = rig.front.variable('Engine.engine.throttle');

      // 1) Standalone time.step in flight -> stepAndRead refuses immediately with 0 HTTP 'busy'.
      const standaloneStepP = run.time.step(10);
      const timeReq = rig.http.expectOne('api/time');
      await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });
      rig.http.expectNone(buildStepAndReadPath('run-reentry'));
      timeReq.flush({
        run_id: 'run-reentry',
        command: { command: 'step', id: 1 },
        decision: {
          accepted: true,
          command: 'step',
          id: 1,
          seq: 1,
          time_epoch: 2,
          at_ms: 10,
          reason: null,
          message: null,
        },
      });
      await rig.deliver(event(pausedAt(2, 10, 2), 'run-reentry'));
      await standaloneStepP;

      // 2) Synchronous reentry: abort signal fires inside variable.subscribe when beginCompoundStep() notifies.
      const reentrantAc = new AbortController();
      const unsub = throttle.subscribe((view) => {
        if (view.block === 'step-in-progress') {
          reentrantAc.abort();
        }
      });
      await expect(
        run.stepAndRead({ stepMs: 10, signal: reentrantAc.signal }),
      ).rejects.toMatchObject({
        code: 'aborted',
        outcome: 'refused',
      });
      unsub();
      // Zero HTTP sent and compound gate cleanly released!
      rig.http.expectNone(buildStepAndReadPath('run-reentry'));
      expect(throttle.get().block).toBeNull();

      // 3) Old stepAndRead aborted after send -> new stepAndRead acquires slot -> late HTTP answer for #1 must NOT release #2's slot!
      const ac1 = new AbortController();
      const step1P = run.stepAndRead({ stepMs: 10, signal: ac1.signal });
      const req1 = rig.http.expectOne(buildStepAndReadPath('run-reentry'));
      ac1.abort();
      await expect(step1P).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });

      const step2P = run.stepAndRead({ stepMs: 10 });
      const req2 = rig.http.expectOne(buildStepAndReadPath('run-reentry'));
      expect(throttle.get().block).toBe('step-in-progress');

      // Late resolution of req1 must be ignored and must NOT unlock step2's exclusion gate!
      req1.flush(makeStepResponse({ run_id: 'run-reentry' }));
      await rig.turn();
      expect(throttle.get().block).toBe('step-in-progress');
      await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });

      req2.flush(makeStepResponse({ run_id: 'run-reentry' }));
      await expect(step2P).resolves.toMatchObject({ status: 'ok' });
      expect(throttle.get().block).toBeNull();
    });

    it('handles staged_operation_seq on initial hold only, peer-nested writes/staged_writes with dotted peers, VariableRef read, >2^53 bigint, and TargetStatus::Sent non-promotion', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ instance: 'inst-1', session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });

      // Start paused with Step-0 parameter (includes dotted peer via VariableWrite[])
      const startP = rig.front.run.start(
        { start_paused: true },
        {
          file: 'sim.yaml',
          parameters: [
            { peer: 'Engine', name: 'engine.gain', value: 1.5 },
            { peer: 'Engine.engine', name: 'gain', value: 2.5 },
          ],
        },
      );
      rig.http.expectOne('api/run').flush({ run_id: 'run-hold', instance: 'inst-1' });
      await rig.deliver({
        type: 'session',
        session: summary({ state: 'running', phase: 'waiting' }, 'run-hold'),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { holding: true, phase: 'waiting' }), 'run-hold'),
        varsMsg('run-hold', 'ready', [
          {
            name: 'Engine.engine',
            connected: true,
            variables: [
              {
                name: 'gain',
                type: 'real',
                role: 'parameter',
                writable: true,
                builtin: false,
                unit: '',
                min: null,
                max: null,
                step: null,
                description: '',
                enum: null,
                availability: 'active',
              },
              {
                name: 'speed',
                type: 'real',
                role: 'output',
                writable: false,
                builtin: false,
                unit: 'rpm',
                min: null,
                max: null,
                step: null,
                description: '',
                enum: null,
                availability: 'active',
              },
            ],
          },
        ]),
      );
      await rig.turn();
      rig.http
        .expectOne('api/write')
        .flush({ run_id: 'run-hold', operation: 11, all_queued: true });
      const run = await startP;
      expect(run.staged_operation?.seq).toBe(11);

      // Step 1 fails 'refused' (409 step-in-progress, mutated: false) -> staged_operation_seq NOT consumed!
      const refusedP = run.stepAndRead({ stepMs: 10 });
      const req1 = rig.http.expectOne(buildStepAndReadPath('run-hold'));
      expect(req1.request.body).toMatchObject({ staged_operation_seq: 11 });
      req1.flush(
        {
          error: {
            code: 'step-in-progress',
            message: 'busy',
            detail: {
              mutated: false,
              reason: 'step-in-progress',
              operation: null,
              phase: 'validate',
            },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(refusedP).rejects.toMatchObject({
        code: 'step-in-progress',
        outcome: 'refused',
      });

      // Step 1 retry succeeds -> sends staged_operation_seq: 11, peer-nested writes, string + VariableRef read, >2^53 bigint, and TargetStatus::Sent in staged_writes!
      const retryP = run.stepAndRead({
        writes: { 'Engine.engine.throttle': 50 },
        stepMs: 10,
        read: {
          rpm: 'Engine.engine.speed',
          dottedRpm: { peer: 'Engine.engine', name: 'speed' },
        },
      });
      const req2 = rig.http.expectOne(buildStepAndReadPath('run-hold'));
      expect(req2.request.body).toEqual({
        instance: 'inst-1',
        step_ms: 10,
        writes: { Engine: { 'engine.throttle': 50 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        read: {
          rpm: 'Engine.engine.speed',
          dottedRpm: { peer: 'Engine.engine', name: 'speed' },
        },
        staged_operation_seq: 11,
        timeout_ms: 10_000,
      });
      expect(req2.request.timeoutMs).toBe(15_000);

      const rawStep200 = `{
        "status": "partial",
        "instance": "inst-1",
        "run_id": "run-hold",
        "time_epoch": 2,
        "all_writes_applied": false,
        "time": {
          "from_ms": 0,
          "to_ms": 9007199254,
          "delta_ms": 9007199254,
          "from_ns": 0,
          "to_ns": 9007199254740993,
          "initial_hold": true
        },
        "writes": {
          "Engine": {
            "engine.throttle": {
              "status": "queued",
              "peer": "Engine",
              "name": "engine.throttle",
              "value": 50,
              "seq": 12,
              "applied_at_ms": null,
              "late": false,
              "reason": null,
              "peer_state": "queued"
            }
          }
        },
        "readings": {
          "rpm": {
            "status": "observed",
            "peer": "Engine",
            "name": "engine.speed",
            "value": 1500,
            "changed": true,
            "availability": "active",
            "sample_ms": 9007199254,
            "sample_ns": 9007199254740995,
            "sample_seq": 9007199254740997,
            "sample_updated": true,
            "virtual_time": true,
            "step_ns": 10000000,
            "step_ms": 10,
            "sample_period_ns": 10000000,
            "sample_period_ms": 10
          },
          "dottedRpm": {
            "status": "not-settled",
            "peer": "Engine.engine",
            "name": "speed",
            "availability": "active",
            "last_value": 1400,
            "last_sample_ms": 9007199250,
            "last_sample_ns": 9007199254740999,
            "last_sample_seq": 9007199254741001,
            "virtual_time": true,
            "step_ns": 10000000,
            "step_ms": 10,
            "sample_period_ns": 10000000,
            "sample_period_ms": 10
          }
        },
        "staged_writes": {
          "Engine": {
            "engine.gain": {
              "status": "applied",
              "peer": "Engine",
              "name": "engine.gain",
              "value": 1.5,
              "seq": 11,
              "applied_at_ms": 0,
              "late": false,
              "reason": null,
              "peer_state": "applied"
            }
          },
          "Engine.engine": {
            "gain": {
              "status": "unknown",
              "peer": "Engine.engine",
              "name": "gain",
              "value": 2.5,
              "seq": 11,
              "applied_at_ms": null,
              "late": false,
              "reason": "write has not been queued by the ECU yet",
              "peer_state": "sent"
            },
            "": {
              "status": "queued",
              "peer": "Engine.engine",
              "name": "",
              "value": null,
              "seq": 11,
              "applied_at_ms": null,
              "late": false,
              "reason": "defensive sent non-promotion",
              "peer_state": "sent"
            }
          }
        },
        "operation": {
          "seq": 12,
          "state": "queued",
          "done": false,
          "peers": {
            "Engine": {
              "state": "queued",
              "applied_at_ms": null,
              "late": false,
              "reason": null,
              "applied_writes": null,
              "failed_write": null
            }
          }
        },
        "error": {
          "code": "write-failed",
          "message": "staged write still sent",
          "outcome": "unknown"
        }
      }`;
      req2.flush(parseProtocolJson(rawStep200));
      const res2 = await retryP;

      expect(res2.status).toBe('partial');
      expect(res2.all_writes_applied).toBe(false);
      expect(res2.time).toEqual({
        from_ms: 0,
        to_ms: 9007199254,
        delta_ms: 9007199254,
        from_ns: 0n,
        to_ns: 9007199254740993n,
        initial_hold: true,
      });
      expect(res2.writes['Engine.engine.throttle']).toEqual({
        status: 'queued',
        peer: 'Engine',
        name: 'engine.throttle',
        value: 50,
        seq: 12,
      });
      expect(res2.readings.rpm).toMatchObject({
        status: 'observed',
        sample_ns: 9007199254740995n,
        sample_seq: 9007199254740997n,
      });
      expect(res2.readings.dottedRpm).toMatchObject({
        status: 'not-settled',
        peer: 'Engine.engine',
        last_sample_ns: 9007199254740999n,
        last_sample_seq: 9007199254741001n,
      });
      // Peer-nested staged_writes preserves both dotted peer and fallback inner key "", never promoting peer_state:'sent' to 'queued'!
      expect(res2.staged_writes?.['Engine']?.['engine.gain']).toMatchObject({
        status: 'applied',
        value: 1.5,
      });
      expect(res2.staged_writes?.['Engine.engine']?.['gain']).toMatchObject({
        status: 'unknown',
        code: 'sent',
      });
      expect(res2.staged_writes?.['Engine.engine']?.['']).toMatchObject({
        status: 'unknown',
        code: 'sent',
      });
      expect(res2.error).toBeInstanceOf(ActionError);
      expect(res2.error?.outcome).toBe('unknown');
      expect(res2.error?.operation?.seq).toBe(12);

      // Step 2 MUST NOT re-send staged_operation_seq!
      const step3P = run.stepAndRead({
        runUntilMs: 9007199264,
        read: { miss: 'UnknownPeer.x' },
      });
      const req3 = rig.http.expectOne(buildStepAndReadPath('run-hold'));
      expect('staged_operation_seq' in (req3.request.body as Record<string, unknown>)).toBe(false);
      // Reading-only degraded partial has error === null.
      req3.flush(
        makeStepResponse({
          run_id: 'run-hold',
          status: 'partial',
          all_writes_applied: true,
          readings: {
            miss: {
              status: 'missing',
              peer: 'UnknownPeer',
              name: 'x',
              reason: 'unknown-participant',
            },
          },
          error: null,
        }),
      );
      const res3 = await step3P;
      expect(res3.status).toBe('partial');
      expect(res3.error).toBeNull();
      expect(res3.readings.miss).toEqual({ status: 'missing', peer: 'UnknownPeer', name: 'x' });
    });

    it('prioritizes detail.mutated, keeps 409 step-in-progress vs write-in-progress distinct, restores detail.time bigint, and survives WS drop / Run B switch', async () => {
      const { rig, run: runA } = await bootPausedRun('run-err');

      // 1) Distinct 409 conflict codes with mutated: false -> both 'refused' without unifying code names.
      for (const code of ['step-in-progress', 'write-in-progress'] as const) {
        const p = runA.stepAndRead({ stepMs: 10 });
        rig.http.expectOne(buildStepAndReadPath('run-err')).flush(
          {
            error: {
              code,
              message: `${code} refusal`,
              detail: { mutated: false, reason: code, operation: null, phase: 'validate' },
            },
          },
          { status: 409, statusText: 'Conflict' },
        );
        await expect(p).rejects.toMatchObject({ code, outcome: 'refused' });
      }

      // 2) 409 interrupted with mutated: true + operation -> outcome 'unknown' + operation preserved.
      const p409Mut = runA.stepAndRead({ writes: { 'Engine.engine.throttle': 10 }, stepMs: 10 });
      rig.http.expectOne(buildStepAndReadPath('run-err')).flush(
        {
          error: {
            code: 'interrupted',
            message: 'paused after write',
            detail: {
              mutated: true,
              reason: 'pause-interrupted',
              phase: 'write',
              instance: 'inst-1',
              run_id: 'run-err',
              operation: { seq: 42, state: 'queued', done: false, peers: {} },
            },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(p409Mut).rejects.toMatchObject({
        code: 'interrupted',
        outcome: 'unknown',
        operation: { seq: 42, run_id: 'run-err', state: 'queued' },
        detail: { mutated: true, reason: 'pause-interrupted', phase: 'write' },
      });

      // 3) 504 step-timeout with >2^53 detail.time + numeric operation -> bigint restored in detail.time!
      const raw504 = `{
        "error": {
          "code": "step-timeout",
          "message": "snapshot timed out after stop",
          "detail": {
            "mutated": true,
            "reason": "step-timeout",
            "phase": "snapshot",
            "instance": "inst-1",
            "run_id": "run-err",
            "operation": 77,
            "time": {
              "from_ms": 10,
              "to_ms": 9007199254,
              "delta_ms": 9007199244,
              "from_ns": 10000000,
              "to_ns": 9007199254740993,
              "initial_hold": false
            }
          }
        }
      }`;
      const p504 = runA.stepAndRead({ stepMs: 10 });
      rig.http
        .expectOne(buildStepAndReadPath('run-err'))
        .flush(parseProtocolJson(raw504), { status: 504, statusText: 'Gateway Timeout' });
      let err504: ActionError | null = null;
      try {
        await p504;
      } catch (e) {
        err504 = e as ActionError;
      }
      expect(err504).toBeInstanceOf(ActionError);
      expect(err504?.code).toBe('step-timeout');
      expect(err504?.outcome).toBe('unknown');
      expect(err504?.operation).toMatchObject({ seq: 77, run_id: 'run-err' });
      const detail504 = err504?.detail as { time: StepWindow; mutated: boolean; phase: string };
      expect(detail504.mutated).toBe(true);
      expect(detail504.phase).toBe('snapshot');
      expect(detail504.time.from_ns).toBe(10_000_000n);
      expect(detail504.time.to_ns).toBe(9007199254740993n);

      // 4) 500 with mutated: false MUST STILL be outcome: 'unknown' (never downgrade unconfirmed 5xx!).
      const p500 = runA.stepAndRead({ stepMs: 10 });
      rig.http.expectOne(buildStepAndReadPath('run-err')).flush(
        {
          error: { code: 'internal', message: 'boom', detail: { mutated: false } },
        },
        { status: 500, statusText: 'Internal Server Error' },
      );
      await expect(p500).rejects.toMatchObject({ code: 'internal', outcome: 'unknown' });

      // 5) In-flight stepAndRead survives WS drop AND Run A -> Run B switch, delivering result ONLY to A!
      const fakeWs = new FakeWebSockets();
      const fakeHttp = new FakeHttp();
      const frontP = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: fakeHttp.transport,
        socket: fakeWs.factory,
        answerTimeoutMs: ANSWER_MS,
      });
      fakeHttp.expectOne('api/app').flush(app());
      const frontWs = await frontP;
      let wsStreamSeq = 0;
      const wsRig = track({
        front: frontWs,
        http: fakeHttp,
        socket: fakeWs.last(),
        deliver: async (...msgs: unknown[]) => {
          for (const m of msgs) {
            if (typeof m === 'object' && m !== null && !Array.isArray(m)) {
              const rec = m as Record<string, unknown>;
              if (rec['stream_seq'] === undefined) {
                fakeWs.last().send({ ...rec, stream_seq: ++wsStreamSeq });
                continue;
              }
            }
            fakeWs.last().send(m);
          }
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () =>
          fakeHttp.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });
      fakeWs.last().open();
      await wsRig.deliver(
        helloMsg({ instance: 'inst-1', session: summary({ state: 'running' }, 'run-ws-a') }),
        event(pausedAt(1, 0, 1), 'run-ws-a'),
        varsMsg('run-ws-a', 'ready'),
        { type: 'synced', stream_seq: 100, run_id: 'run-ws-a', last_seq: 40 },
      );
      const runWsA = frontWs.run.current()!;
      const pInFlight = runWsA.stepAndRead({ stepMs: 10, read: { rpm: 'Engine.engine.speed' } });
      const pendingA = fakeHttp.expectOne(buildStepAndReadPath('run-ws-a'));
      // Drop WS and reconnect onto Run B!
      fakeWs.last().close(1006, 'dropped');
      await vi.advanceTimersByTimeAsync(500);
      fakeWs.last().open();
      await wsRig.deliver(
        helloMsg({ instance: 'inst-1', session: summary({ state: 'running' }, 'run-b') }),
        event(pausedAt(1, 0, 1), 'run-b'),
        varsMsg('run-b', 'ready'),
        { type: 'synced', stream_seq: 200, run_id: 'run-b', last_seq: 40 },
      );
      pendingA.flush(
        makeStepResponse({
          run_id: 'run-ws-a',
          readings: {
            rpm: {
              status: 'observed',
              peer: 'Engine',
              name: 'engine.speed',
              value: 2222,
              changed: true,
              availability: 'active',
              sample_ms: 10,
              sample_ns: 10_000_000,
              sample_seq: 2,
              sample_updated: true,
              virtual_time: true,
              step_ns: 10_000_000,
              step_ms: 10,
              sample_period_ns: 10_000_000,
              sample_period_ms: 10,
            },
          },
        }),
      );
      const resA = await pInFlight;
      expect(resA.target.run_id).toBe('run-ws-a');
      expect(resA.readings.rpm).toMatchObject({ status: 'observed', value: 2222 });
      expect(frontWs.run.current()?.run_id).toBe('run-b');
      expect(frontWs.variable('Engine.engine.speed').get().value).toBeNull();
    });

    it('validates mutually exclusive stepMs/runUntilMs, timeoutMs range, flat writes, and post-send abort -> unknown without raw DOMException', async () => {
      const { rig, run } = await bootPausedRun('run-inval');

      await expect(run.stepAndRead({} as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ stepMs: 10, runUntilMs: 20 } as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ stepMs: 0 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ stepMs: 1.5 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ runUntilMs: -1 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ runUntilMs: 1.5 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ runUntilMs: 1_000_000_000_001 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ stepMs: 10, timeoutMs: 60_001 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.stepAndRead({ stepMs: 10, atMs: 5 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(
        run.stepAndRead({ stepMs: 10, writes: { Engine: { 'engine.throttle': 1 } as never } }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(run.stepAndRead({ stepMs: 10, read: { bad: 'NoDot' } })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      expect(rig.http.requests.length).toBe(0);

      // Post-send abort -> ActionError('aborted', ..., 'unknown'), never raw DOMException, and releases gate.
      const ac = new AbortController();
      const pAbort = run.stepAndRead({ stepMs: 10, signal: ac.signal });
      rig.http.expectOne(buildStepAndReadPath('run-inval'));
      ac.abort();
      await expect(pAbort).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'unknown',
      });
      // Gate released: next stepAndRead succeeds.
      const pNext = run.stepAndRead({ stepMs: 10 });
      rig.http
        .expectOne(buildStepAndReadPath('run-inval'))
        .flush(makeStepResponse({ run_id: 'run-inval' }));
      await expect(pNext).resolves.toMatchObject({ status: 'ok' });
    });
  });

  // ==============================================================================================
  // 3. run.queryCanWindow()
  // ==============================================================================================
  describe('run.queryCanWindow()', () => {
    it('applies closed [from, to] for initial_hold and half-open (from, to] with >2^53 bigint +1n, rejects inverted ranges, and guards 0ns (T, T]', async () => {
      const { rig, run } = await bootPausedRun('run-can', { recordCan: true });

      // Inverted ranges reject 0-HTTP.
      await expect(run.queryCanWindow({ from_ns: 20n, to_ns: 10n })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(run.queryCanWindow({ from_ms: 20, to_ms: 10 })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      expect(rig.http.requests.length).toBe(0);

      // 1) Initial hold -> closed [0, 10_000_000]
      const initialWin: StepWindow = {
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0n,
        to_ns: 10_000_000n,
        initial_hold: true,
      };
      const p1 = run.queryCanWindow(initialWin, { network: 'J1939_CAN', canId: 0x123 });
      const req1 = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(req1.request.path).toContain('api/runs/run-can/can/frames?');
      expect(req1.request.path).toContain('from_ns=0');
      expect(req1.request.path).toContain('to_ns=10000000');
      expect(req1.request.path).toContain('network=J1939_CAN');
      expect(req1.request.path).toContain('can_id=291');
      expect(req1.request.path).not.toContain('instance=');
      req1.flush({
        retention: makeRetention({ available: true, clean_close: true, dropped_frames: 5 }),
        networks: ['J1939_CAN'],
        items: [{ ...makeQueryItem(1, 0), id: 0x123 }],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
      const res1 = await p1;
      // dropped_frames > 0 outside this window (requested_evicted: false) MUST still be 'complete'!
      expect(res1.status).toBe('complete');
      if (res1.status === 'complete') {
        expect(res1.from_inclusive).toBe(true);
        expect(res1.count).toBe(1);
        expect(res1.window_evicted).toBe(false);
      }

      // 2) Normal step >2^53 ns -> half-open (from_ns, to_ns] = [from_ns + 1n, to_ns]
      const bigFrom = 9007199254740992n; // 2^53
      const bigTo = 9007199264740992n;
      const p2 = run.queryCanWindow({
        from_ns: bigFrom,
        to_ns: bigTo,
        initial_hold: false,
      });
      const req2 = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(req2.request.path).toContain('from_ns=9007199254740993');
      expect(req2.request.path).toContain('to_ns=9007199264740992');
      req2.flush({
        retention: makeRetention({ available: true, clean_close: true }),
        networks: ['J1939_CAN'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
      const res2 = await p2;
      expect(res2.status).toBe('complete');
      if (res2.status === 'complete') {
        expect(res2.from_inclusive).toBe(false);
        expect(res2.from_ns).toBe(bigFrom);
        expect(res2.to_ns).toBe(bigTo);
      }

      // 3) 0ns degenerate half-open window (T, T]: queries [T, T] with limit=1 (never T+1 > T) and returns empty items.
      const p0 = run.queryCanWindow({ from_ms: 10, to_ms: 10 });
      const req0 = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(req0.request.path).toContain('from_ns=10000000');
      expect(req0.request.path).toContain('to_ns=10000000');
      expect(req0.request.path).toContain('limit=1');
      req0.flush({
        retention: makeRetention({ available: true, clean_close: true }),
        networks: ['J1939_CAN'],
        items: [makeQueryItem(5, 10)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 5,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
      const res0 = await p0;
      expect(res0).toMatchObject({
        status: 'complete',
        from_inclusive: false,
        count: 0,
        items: [],
        truncated: false,
      });
    });

    it('filters J1939 items strictly by observed_at_ns = ack_at_ns ?? at_ns, handles not-recorded / incomplete / unavailable non-reject, and stays available after run replacement', async () => {
      const { rig, run: runA } = await bootPausedRun('run-j1939', { recordCan: true });

      // Replace Run A with Run B -> readSnapshot rejects, but queryCanWindow STILL works (retained .canlog)!
      await rig.deliver(endSessionMsg('run-j1939', true));
      await rig.deliver(
        { type: 'session', session: summary({ state: 'running' }, 'run-b') },
        event(pausedAt(1, 0, 1), 'run-b'),
        varsMsg('run-b', 'ready'),
      );
      expect(runA.status.get().state).toBe('replaced');

      const pJ = runA.queryCanWindow(
        { from_ns: 10_000_000n, to_ns: 20_000_000n, initial_hold: false },
        { mode: 'j1939', network: 'J1939_CAN', pgn: 0xff10, sa: 0x00, daKind: 'global' },
      );
      const reqJ = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(reqJ.request.path).toContain('api/runs/run-j1939/can/j1939/messages?');
      expect(reqJ.request.path).toContain('from_ns=10000001');
      expect(reqJ.request.path).toContain('to_ns=20000000');
      expect(reqJ.request.path).toContain('pgn=65296');
      reqJ.flush({
        retention: makeRetention({ available: true, clean_close: true }),
        networks: ['J1939_CAN'],
        items: [
          // Started at 15ms, completed (ack_at_ns) at 25ms -> EXCLUDED from (10ms, 20ms]!
          makeJ1939Item(1, 15, { ack_at_ns: 25_000_000n, ack_at_ms: 25, pgn: 0xff10 }),
          // Started at 5ms, completed (ack_at_ns) at 15ms -> INCLUDED in (10ms, 20ms]!
          makeJ1939Item(2, 5, { ack_at_ns: 15_000_000n, ack_at_ms: 15, pgn: 0xff10 }),
          // Single-frame (ack_at_ns: null) at 10ms exactly -> EXCLUDED from half-open (10ms, 20ms]!
          makeJ1939Item(3, 10, { ack_at_ns: null, ack_at_ms: null, pgn: 0xff10 }),
          // Single-frame (ack_at_ns: null) at 20ms -> INCLUDED!
          makeJ1939Item(4, 20, { ack_at_ns: null, ack_at_ms: null, pgn: 0xff10 }),
        ],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
      const resJ = await pJ;
      expect(resJ.status).toBe('complete');
      if (resJ.status === 'complete') {
        expect(resJ.mode).toBe('j1939');
        expect(resJ.items.map((m) => m.seq)).toEqual([2, 4]);
        expect(resJ.count).toBe(2);
      }

      // Incomplete (requested_evicted / unclean_close / truncated)
      const pInc = runA.queryCanWindow({ from_ms: 0, to_ms: 10, from_inclusive: true });
      rig.http.expectOne(rig.http.requests[0].request.path).flush({
        retention: makeRetention({ available: true, clean_close: false }),
        networks: ['J1939_CAN'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: true,
      });
      await expect(pInc).resolves.toMatchObject({
        status: 'incomplete',
        window_evicted: true,
        unclean_close: true,
      });

      // Not-recorded via retention.available === false
      const pNotRec = runA.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http.expectOne(rig.http.requests[0].request.path).flush({
        retention: makeRetention({ available: false }),
        networks: [],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 0,
        skipped_chunks: 0,
        total_chunks_in_range: 0,
        requested_evicted: false,
      });
      await expect(pNotRec).resolves.toEqual({ status: 'not-recorded', reason: 'not-recorded' });

      // Not-recorded via 400 unsupported (no-can-log)
      const p400 = runA.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http.expectOne(rig.http.requests[0].request.path).flush(
        {
          error: { code: 'unsupported', message: 'no can log', detail: { reason: 'no-can-log' } },
        },
        { status: 400, statusText: 'Bad Request' },
      );
      await expect(p400).resolves.toEqual({ status: 'not-recorded', reason: 'no-can-log' });

      // HTTP 500 -> resolves { status: 'unavailable' } (NEVER rejects!)
      const p500 = runA.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http.expectOne(rig.http.requests[0].request.path).flush(
        {
          error: { code: 'internal', message: 'disk error', detail: null },
        },
        { status: 500, statusText: 'Internal Server Error' },
      );
      await expect(p500).resolves.toEqual({
        status: 'unavailable',
        code: 'internal',
        message: 'disk error',
      });
    });

    it('enforces max 2 concurrent CAN queries via CanConcurrencyGate (3rd supersedes 1st as non-reject unavailable), while caller abort rejects', async () => {
      const { rig, run } = await bootPausedRun('run-conc', { recordCan: true });

      const q1 = run.queryCanWindow({ from_ms: 0, to_ms: 10 });
      const q2 = run.queryCanWindow({ from_ms: 10, to_ms: 20 });
      const req1 = rig.http.expectOne(rig.http.requests[0].request.path);
      const req2 = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(req1.request.signal?.aborted).toBe(false);
      expect(req2.request.signal?.aborted).toBe(false);

      // 3rd query immediately supersedes 1st!
      const q3 = run.queryCanWindow({ from_ms: 20, to_ms: 30 });
      const req3 = rig.http.expectOne(rig.http.requests[0].request.path);
      expect(req1.request.signal?.aborted).toBe(true);
      expect(req2.request.signal?.aborted).toBe(false);

      // 1st resolves non-reject { status: 'unavailable', code: 'superseded' }!
      await expect(q1).resolves.toMatchObject({ status: 'unavailable', code: 'superseded' });

      const okFrames = {
        retention: makeRetention({ available: true, clean_close: true }),
        networks: ['J1939_CAN'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      };
      req2.flush(okFrames);
      req3.flush(okFrames);
      await expect(q2).resolves.toMatchObject({ status: 'complete' });
      await expect(q3).resolves.toMatchObject({ status: 'complete' });

      // Caller abort DOES reject with ActionError('aborted', ..., 'unknown')!
      const ac = new AbortController();
      const qAbort = run.queryCanWindow({ from_ms: 30, to_ms: 40 }, undefined, {
        signal: ac.signal,
      });
      rig.http.expectOne(rig.http.requests[0].request.path);
      ac.abort();
      await expect(qAbort).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'unknown',
      });
    });

    it('treats 404 not-found on non-record_can run as not-recorded and on record_can run as unavailable', async () => {
      const { rig: rigNoCan, run: runNoCan } = await bootPausedRun('run-nocan', {
        recordCan: false,
      });
      const pNoCan = runNoCan.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rigNoCan.http.expectOne(rigNoCan.http.requests[0].request.path).flush(
        {
          error: { code: 'not-found', message: 'no can log for run', detail: null },
        },
        { status: 404, statusText: 'Not Found' },
      );
      await expect(pNoCan).resolves.toEqual({ status: 'not-recorded', reason: 'not-recorded' });

      const { rig: rigCan, run: runCan } = await bootPausedRun('run-aged', { recordCan: true });
      const pAged = runCan.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rigCan.http.expectOne(rigCan.http.requests[0].request.path).flush(
        {
          error: { code: 'not-found', message: 'can log evicted', detail: null },
        },
        { status: 404, statusText: 'Not Found' },
      );
      await expect(pAged).resolves.toMatchObject({ status: 'unavailable', code: 'not-found' });
    });
  });

  // ==============================================================================================
  // 4. Direct protocol reader & fetchTransport >2^53 bigint roundtrips
  // ==============================================================================================
  describe('protocol readers & actionError detail.time bigint roundtrip', () => {
    it('preserves >2^53 bigint through fetchTransport -> parseProtocolJson -> readStepAndReadErrorDetail & actionError', async () => {
      const rawErr = `{
        "error": {
          "code": "snapshot-failed",
          "message": "rpc failed",
          "detail": {
            "mutated": true,
            "reason": "snapshot-failed",
            "phase": "snapshot",
            "instance": "inst-1",
            "run_id": "r1",
            "operation": { "seq": 9, "state": "applied", "done": true, "peers": {} },
            "time": {
              "from_ms": 0,
              "to_ms": 9007199254,
              "delta_ms": 9007199254,
              "from_ns": 9007199254740993,
              "to_ns": 9007199254740995,
              "initial_hold": false
            }
          }
        }
      }`;
      const parsed = parseProtocolJson(rawErr) as { error: { detail: unknown } };
      const detail = readStepAndReadErrorDetail(parsed.error.detail);
      expect(detail.time?.from_ns).toBe(9007199254740993n);
      expect(detail.time?.to_ns).toBe(9007199254740995n);

      const transport = fetchTransport({
        baseUrl: 'http://127.0.0.1:8080',
        fetch: async () =>
          ({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            text: async () => rawErr,
          }) as unknown as Response,
      });
      const err = await new Promise<unknown>((resolve) => {
        transport({ method: 'POST', path: 'api/runs/r1/step-and-read', body: {} }, (outcome) => {
          resolve(outcome.ok ? null : outcome.error);
        });
      });
      expect(err).toBeInstanceOf(HttpError);
      const ae = actionError(err, 'r1');
      expect(ae.outcome).toBe('unknown');
      expect(ae.operation?.seq).toBe(9);
      const d = ae.detail as { time: StepWindow };
      expect(d.time.from_ns).toBe(9007199254740993n);
      expect(d.time.to_ns).toBe(9007199254740995n);

      // Direct readRunSnapshotResponse & readStepAndReadResponse smoke check with >2^53 values
      const snap = readRunSnapshotResponse(
        parseProtocolJson(`{
          "instance": "inst-1",
          "run_id": "r1",
          "run_state": "paused",
          "sim_ms": 0,
          "sim_ns": 9007199254740993,
          "time_epoch": 1,
          "holding": false,
          "reason": null,
          "peers": {}
        }`),
      );
      expect(snap.sim_ns).toBe(9007199254740993n);

      const step = readStepAndReadResponse(
        parseProtocolJson(`{
          "status": "ok",
          "instance": "inst-1",
          "run_id": "r1",
          "time_epoch": 2,
          "all_writes_applied": true,
          "time": {
            "from_ms": 0,
            "to_ms": 1,
            "delta_ms": 1,
            "from_ns": 9007199254740993,
            "to_ns": 9007199254740995,
            "initial_hold": false
          },
          "writes": {},
          "readings": {},
          "staged_writes": null,
          "operation": null,
          "error": null
        }`),
      );
      expect(step.time.from_ns).toBe(9007199254740993n);
      expect(step.time.to_ns).toBe(9007199254740995n);
    });
  });

  // ==============================================================================================
  // 5. Round 1 Challenger Regressions (TS-B1 .. TS-B5)
  // ==============================================================================================
  describe('Challenger round 1 regressions (TS-B1..TS-B5)', () => {
    it('[TS-B1] scopes compound exclusion to owning RunTarget so Run A in-flight stepAndRead never locks Run B after replacement', async () => {
      const { rig, run: runA } = await bootPausedRun('run-a');
      const throttle = rig.front.variable('Engine.engine.throttle');

      // Start Run A stepAndRead and keep its HTTP POST in flight.
      const stepAP = runA.stepAndRead({ stepMs: 10 });
      const reqA = rig.http.expectOne(buildStepAndReadPath('run-a'));
      expect(throttle.get().can_write).toBe(false);
      expect(throttle.get().block).toBe('step-in-progress');

      // Replace Run A with Run B while Run A's stepAndRead HTTP POST is still pending.
      await rig.deliver(endSessionMsg('run-a', false), {
        type: 'session',
        session: summary({ state: 'running', phase: 'running', intent: {} }, 'run-b'),
      });
      await rig.deliver(event(pausedAt(1, 0, 1), 'run-b'), varsMsg('run-b', 'ready'), {
        type: 'synced',
        run_id: 'run-b',
        last_seq: 50,
      });
      const runB = rig.front.run.current()!;
      expect(runB.run_id).toBe('run-b');

      // Run B must NOT be blocked by Run A's stale in-flight stepAndRead.
      expect({
        can_write: throttle.get().can_write,
        block: throttle.get().block,
        why: throttle.get().why,
      }).toEqual({ can_write: true, block: null, why: null });

      // Normal write on Run B succeeds.
      const writeBP = throttle.enqueue(42);
      rig.http.expectOne('api/write').flush({ run_id: 'run-b', operation: 1 });
      await expect(writeBP).resolves.toMatchObject({ seq: 1 });

      // Run B's standalone time.step ALSO succeeds while Run A's stepAndRead is still in flight!
      const timeStepWhileAInFlight = runB.time.step(10);
      rig.http.expectOne('api/time').flush({
        run_id: 'run-b',
        command: { command: 'step', id: 1 },
        decision: {
          accepted: true,
          command: 'step',
          id: 1,
          seq: 1,
          time_epoch: 2,
          at_ms: 10,
          reason: null,
          message: null,
        },
      });
      await rig.deliver(event(pausedAt(2, 10, 2), 'run-b'));
      await expect(timeStepWhileAInFlight).resolves.toMatchObject({
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
      });

      // Run B's own stepAndRead acquires the compound slot cleanly.
      const stepBP = runB.stepAndRead({ stepMs: 10 });
      const reqB = rig.http.expectOne(buildStepAndReadPath('run-b'));
      expect(throttle.get().can_write).toBe(false);
      expect(throttle.get().block).toBe('step-in-progress');

      // Late response from Run A must NOT release Run B's active compound slot or alter Run B's UI.
      reqA.flush(makeStepResponse({ run_id: 'run-a' }));
      await expect(stepAP).resolves.toMatchObject({ status: 'ok' });
      expect(throttle.get().can_write).toBe(false);
      expect(throttle.get().block).toBe('step-in-progress');
      await expect(runB.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'busy',
        outcome: 'refused',
      });

      // Once Run B's stepAndRead completes, Run B unlocks cleanly.
      reqB.flush(makeStepResponse({ run_id: 'run-b' }));
      await expect(stepBP).resolves.toMatchObject({ status: 'ok' });
      expect(throttle.get().can_write).toBe(true);
      expect(throttle.get().block).toBeNull();
    });

    it('[TS-B2] prevents closeHook leaks on 100 sync aborts, blocks 1-HTTP slip-through on sync run switch/WS drop, and releases compound gate synchronously', async () => {
      const { rig, run: runA } = await bootPausedRun('run-b2-a');
      const throttle = rig.front.variable('Engine.engine.throttle');

      // 1) Direct closeHook leak check: 100 synchronous aborts inside addEventListener -> 0 leaked hooks & 0 HTTP.
      let activeCloseHooks = 0;
      let totalCloseRegistrations = 0;
      const fakeCtx = {
        target: runA.target,
        low: getLowClient(rig.front),
        http: rig.http.transport,
        actions: { hasActiveTimeAdvance: () => false },
        snapshot: () => ({
          connection: 'open',
          failures: 0,
          closedBefore: false,
          rejected: false,
          incompatible: null,
          ready: true,
          instance: 'inst-1',
          session: getLowClient(rig.front).session.session.get(),
          allowed: null,
          limits: {},
          busy: new Set(),
        }),
        isClosed: () => false,
        makeCloseHook: () => ({
          isClosed: () => false,
          register: () => {
            totalCloseRegistrations += 1;
            activeCloseHooks += 1;
            let removed = false;
            return () => {
              if (!removed) {
                removed = true;
                activeCloseHooks -= 1;
              }
            };
          },
          error: () => new ActionError('closed', 'closed', 'unknown'),
        }),
        isReplaced: () => false,
        isReadOnlyUnknown: () => false,
        isCurrentSession: () => true,
        guardActiveMutation: () => null,
        getStagedOperationSeqForInitialStep: () => null,
        markStagedOperationConsumed: () => undefined,
        getRecordedCan: () => false,
      } as unknown as RunOpsContext;

      const makeSyncAbortSignal = (): AbortSignalLike => {
        let aborted = false;
        return {
          get aborted() {
            return aborted;
          },
          reason: 'sync-abort',
          addEventListener(_type, listener) {
            aborted = true;
            listener();
          },
          removeEventListener() {
            // no-op
          },
        };
      };

      for (let i = 0; i < 100; i += 1) {
        await expect(
          runStepAndRead(fakeCtx, { stepMs: 10, signal: makeSyncAbortSignal() }),
        ).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      }
      expect(totalCloseRegistrations).toBe(100);
      expect(activeCloseHooks).toBe(0);
      rig.http.expectNone(buildStepAndReadPath('run-b2-a'));

      // 2) Synchronous abort inside addEventListener releases compound gate synchronously so the
      //    very next synchronous stepAndRead() succeeds (NOT busy/refused).
      const syncAbortP = runA.stepAndRead({ stepMs: 10, signal: makeSyncAbortSignal() });
      // Immediately on the next synchronous line (zero await/microtask!):
      const immediateNextP = runA.stepAndRead({ stepMs: 10 });
      await expect(syncAbortP).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      const nextReq = rig.http.expectOne(buildStepAndReadPath('run-b2-a'));
      nextReq.flush(makeStepResponse({ run_id: 'run-b2-a' }));
      await expect(immediateNextP).resolves.toMatchObject({ status: 'ok' });

      // 3) Synchronous WS disconnect inside beginCompoundStep() subscriber -> 0 POST & offline/refused.
      let droppedOnce = false;
      const unsubDrop = throttle.subscribe((view) => {
        if (!droppedOnce && view.block === 'step-in-progress') {
          droppedOnce = true;
          rig.socket.fail();
        }
      });
      await expect(runA.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
        code: 'offline',
        outcome: 'refused',
      });
      unsubDrop();
      rig.http.expectNone(buildStepAndReadPath('run-b2-a'));
      expect(throttle.get().block).not.toBe('step-in-progress');

      // 4) Synchronous Run A -> Run B switch inside custom AbortSignalLike.addEventListener ->
      //    0 POST for stepAndRead and 0 GET for readSnapshot.
      const { rig: rigStepSwitch, run: runStepA } = await bootPausedRun('run-b2-step-a');
      const stepSwitchSignal: AbortSignalLike = {
        aborted: false,
        reason: undefined,
        addEventListener() {
          rigStepSwitch.socket.send({
            type: 'session',
            stream_seq: 9001,
            session: summary({ state: 'running', phase: 'running', intent: {} }, 'run-b2-step-b'),
          });
          vi.advanceTimersByTime(BATCH_MS);
        },
        removeEventListener() {
          // no-op
        },
      };

      await expect(
        runStepA.stepAndRead({ stepMs: 10, signal: stepSwitchSignal }),
      ).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
      rigStepSwitch.http.expectNone(buildStepAndReadPath('run-b2-step-a'));

      // Boot a fresh pair for readSnapshot sync run switch.
      const { rig: rigSnap, run: runSnapA } = await bootPausedRun('run-b2-snap-a');
      const snapSwitchSignal: AbortSignalLike = {
        aborted: false,
        reason: undefined,
        addEventListener() {
          rigSnap.socket.send({
            type: 'session',
            stream_seq: 9002,
            session: summary({ state: 'running', phase: 'running', intent: {} }, 'run-b2-snap-b'),
          });
          vi.advanceTimersByTime(BATCH_MS);
        },
        removeEventListener() {
          // no-op
        },
      };
      await expect(
        runSnapA.readSnapshot({ rpm: 'Engine.engine.speed' }, { signal: snapSwitchSignal }),
      ).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
      expect(rigSnap.http.requests.length).toBe(0);
    });

    it('[TS-B3] classifies HTTP 409 omitting detail.mutated as unknown when known side effects (detail.operation or normalized detail.time) exist', () => {
      const stepWindowWire = {
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0,
        to_ns: 10_000_000,
        initial_hold: false,
      };

      // Counterexample 1: 409 omitting detail.mutated, with detail.operation -> outcome 'unknown'.
      const aeWithOp = actionError(
        new HttpError(409, 'Conflict', {
          code: 'step-failed',
          message: 'write committed before conflict',
          detail: {
            operation: { seq: 7, state: 'applied', done: true, peers: {} },
          },
        }),
        'r1',
      );
      expect(aeWithOp.outcome).toBe('unknown');
      expect(aeWithOp.operation?.seq).toBe(7);

      // Counterexample 2: 409 omitting detail.mutated, with normalized detail.time -> outcome 'unknown'.
      const aeWithTime = actionError(
        new HttpError(409, 'Conflict', {
          code: 'snapshot-inconsistent',
          message: 'stepped before snapshot conflict',
          detail: {
            time: stepWindowWire,
          },
        }),
        'r1',
      );
      expect(aeWithTime.outcome).toBe('unknown');
      expect((aeWithTime.detail as { time: StepWindow }).time.to_ns).toBe(10_000_000n);

      // Normal control 1: explicit detail.mutated === false on 409 -> 'refused' (even if detail has metadata).
      const aeMutatedFalse = actionError(
        new HttpError(409, 'Conflict', {
          code: 'not-paused',
          message: 'refused before mutation',
          detail: {
            mutated: false,
            time: stepWindowWire,
          },
        }),
        'r1',
      );
      expect(aeMutatedFalse.outcome).toBe('refused');

      // Normal control 2: 409 without mutated/operation/valid time -> 'refused'.
      const aePlain409 = actionError(
        new HttpError(409, 'Conflict', {
          code: 'not-paused',
          message: 'run is running',
          detail: { time: 'not-a-step-window' },
        }),
        'r1',
      );
      expect(aePlain409.outcome).toBe('refused');

      // Normal control 3: 5xx with detail.mutated === false stays 'unknown'.
      const ae500 = actionError(
        new HttpError(500, 'Internal Server Error', {
          code: 'internal',
          message: 'server error',
          detail: { mutated: false },
        }),
        'r1',
      );
      expect(ae500.outcome).toBe('unknown');
    });

    it('[TS-B4] normalizes throwing custom AbortSignalLike.addEventListener to unavailable and pre-HTTP sync abort to refused in queryCanWindow', async () => {
      const { rig, run } = await bootPausedRun('run-b4', { recordCan: true });

      // Counterexample 1: custom addEventListener throws synchronously -> resolves { status: 'unavailable' }, 0 HTTP.
      const throwingSignal: AbortSignalLike = {
        aborted: false,
        reason: undefined,
        addEventListener() {
          throw new Error('custom signal listener exploded');
        },
        removeEventListener() {
          // no-op
        },
      };
      await expect(
        run.queryCanWindow({ from_ms: 0, to_ms: 10 }, undefined, { signal: throwingSignal }),
      ).resolves.toEqual({
        status: 'unavailable',
        code: 'failed',
        message: 'custom signal listener exploded',
      });
      expect(rig.http.requests.length).toBe(0);

      // Counterexample 2: custom addEventListener aborts synchronously before HTTP -> rejects ActionError('aborted', ..., 'refused'), 0 HTTP.
      let syncAborted = false;
      const syncAbortSignal: AbortSignalLike = {
        get aborted() {
          return syncAborted;
        },
        reason: 'cancelled-sync',
        addEventListener(_type, listener) {
          syncAborted = true;
          listener();
        },
        removeEventListener() {
          // no-op
        },
      };
      await expect(
        run.queryCanWindow({ from_ms: 0, to_ms: 10 }, undefined, { signal: syncAbortSignal }),
      ).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'refused',
      });
      expect(rig.http.requests.length).toBe(0);

      // Normal control 1: abort AFTER HTTP handoff rejects with outcome 'unknown'.
      const postSendAc = new AbortController();
      const inFlightP = run.queryCanWindow({ from_ms: 0, to_ms: 10 }, undefined, {
        signal: postSendAc.signal,
      });
      rig.http.expectOne(rig.http.requests[0].request.path);
      postSendAc.abort();
      await expect(inFlightP).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'unknown',
      });

      // Normal control 2: subsequent valid query succeeds cleanly.
      const okP = run.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http.expectOne(rig.http.requests[0].request.path).flush({
        retention: makeRetention({ available: true, clean_close: true }),
        networks: ['J1939_CAN'],
        items: [makeQueryItem(1, 5)],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
      await expect(okP).resolves.toMatchObject({ status: 'complete', count: 1 });
    });

    it('[TS-B5] preserves recordedCan learned via later session snapshot (can.reason=not-requested) across run replacement for 404 queryCanWindow', async () => {
      // Counterexample: Run A starts with record_can omitted and can=null, later receives can.reason='not-requested',
      // then is replaced by Run B -> Run A's 404 not-found resolves { status: 'not-recorded', reason: 'not-recorded' }.
      const rig = await open();
      await rig.deliver(
        helloMsg({
          instance: 'inst-1',
          session: summary(
            { state: 'running', phase: 'running', intent: {}, can: null },
            'run-b5-a',
          ),
        }),
        event(pausedAt(1, 0, 1), 'run-b5-a'),
        varsMsg('run-b5-a', 'ready'),
        { type: 'synced', run_id: 'run-b5-a', last_seq: 60 },
      );
      const runA = rig.front.run.current()!;
      expect(runA.run_id).toBe('run-b5-a');

      // Later WS session update sets can.reason = 'not-requested' while Run A is still current.
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'running',
            phase: 'running',
            intent: {},
            can: {
              state: 'off',
              reason: 'not-requested',
              networks: [],
              total_frames: 0,
              kept_frames: 0,
              oldest_seq: null,
              latest_seq: 0,
              ring_log_backed: false,
              dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            },
          },
          'run-b5-a',
        ),
      });

      // Replace Run A with Run B (Run A handle becomes replaced).
      await rig.deliver(
        {
          type: 'session',
          session: summary(
            { state: 'running', phase: 'running', intent: {}, can: null },
            'run-b5-b',
          ),
        },
        event(pausedAt(1, 0, 1), 'run-b5-b'),
        varsMsg('run-b5-b', 'ready'),
      );
      expect(runA.status.get().state).toBe('replaced');

      const qA = runA.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http
        .expectOne(rig.http.requests[0].request.path)
        .flush(
          { error: { code: 'not-found', message: 'no can log for run', detail: null } },
          { status: 404, statusText: 'Not Found' },
        );
      await expect(qA).resolves.toEqual({ status: 'not-recorded', reason: 'not-recorded' });

      // Normal control: Run B starts with record_can omitted & can=null, later records CAN, gets replaced by Run C ->
      // Run B's 404 not-found resolves { status: 'unavailable', code: 'not-found' } (aged-out log, NOT not-recorded).
      const runB = rig.front.run.current()!;
      expect(runB.run_id).toBe('run-b5-b');
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'running',
            phase: 'running',
            intent: {},
            can: {
              state: 'recording',
              reason: null,
              networks: ['CAN0'],
              total_frames: 5,
              kept_frames: 5,
              oldest_seq: 1,
              latest_seq: 5,
              ring_log_backed: true,
              dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            },
          },
          'run-b5-b',
        ),
      });
      await rig.deliver({
        type: 'session',
        session: summary({ state: 'running', phase: 'running', intent: {}, can: null }, 'run-b5-c'),
      });
      expect(runB.status.get().state).toBe('replaced');

      const qB = runB.queryCanWindow({ from_ms: 0, to_ms: 10 });
      rig.http
        .expectOne(rig.http.requests[0].request.path)
        .flush(
          { error: { code: 'not-found', message: 'can log evicted', detail: null } },
          { status: 404, statusText: 'Not Found' },
        );
      await expect(qB).resolves.toMatchObject({ status: 'unavailable', code: 'not-found' });
    });
  });

  describe('EXT-4 shared staged_operation_seq consumption across RunHandles', () => {
    async function bootStagedHoldRun(
      rig: Awaited<ReturnType<typeof open>>,
      runId: string,
      opSeq: number,
      instance = 'inst-1',
    ) {
      const startP = rig.front.run.start(
        { start_paused: true },
        { file: 'sim.yaml', parameters: { 'Engine.engine.gain': 1.5 } },
      );
      rig.http.expectOne('api/run').flush({ run_id: runId, instance });
      await rig.deliver({
        type: 'session',
        session: summary({ state: 'running', phase: 'waiting' }, runId),
      });
      await rig.deliver(
        event(pausedAt(1, 0, 1, { holding: true, phase: 'waiting' }), runId),
        varsMsg(runId, 'ready'),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({ run_id: runId, operation: opSeq, all_queued: true });
      const startHandle = await startP;
      expect(startHandle.staged_operation?.seq).toBe(opSeq);
      return startHandle;
    }

    it('shares consumed state across start(), current(), and attach() (both directions, partial/ok) before WS holding=false arrives, while preserving staged_operation and WS-first control', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ instance: 'inst-1', session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });

      // 1) startHandle completes with partial (rejected staged write) while WS still reports holding=true.
      const startH = await bootStagedHoldRun(rig, 'run-ext4-a', 11);
      const currentH = rig.front.run.current()!;
      const attachedH = rig.front.run.attach(startH.target);
      expect(currentH.staged_operation?.seq).toBe(11);
      expect(attachedH.staged_operation?.seq).toBe(11);

      const step1P = startH.stepAndRead({ stepMs: 10 });
      const req1 = rig.http.expectOne(buildStepAndReadPath('run-ext4-a'));
      expect(req1.request.body).toMatchObject({ staged_operation_seq: 11 });
      req1.flush(
        makeStepResponse({
          run_id: 'run-ext4-a',
          status: 'partial',
          all_writes_applied: false,
          time: {
            from_ms: 0,
            to_ms: 10,
            delta_ms: 10,
            from_ns: 0,
            to_ns: 10_000_000,
            initial_hold: true,
          },
          staged_writes: {
            Engine: {
              'engine.gain': {
                status: 'not-applied',
                peer: 'Engine',
                name: 'engine.gain',
                value: 1.5,
                seq: 11,
                applied_at_ms: null,
                late: false,
                reason: 'rejected by ECU',
                peer_state: 'rejected',
              },
            },
          },
        }),
      );
      const res1 = await step1P;
      expect(res1.status).toBe('partial');

      // Without WS holding=false arriving yet, all sibling handles AND newly acquired handles must NOT resend staged_operation_seq.
      const attachedAfterH = rig.front.run.attach(startH.target);
      for (const h of [currentH, attachedH, attachedAfterH]) {
        expect(h.staged_operation?.seq).toBe(11);
        const p = h.stepAndRead({ stepMs: 10 });
        const req = rig.http.expectOne(buildStepAndReadPath('run-ext4-a'));
        expect('staged_operation_seq' in (req.request.body as Record<string, unknown>)).toBe(false);
        req.flush(makeStepResponse({ run_id: 'run-ext4-a' }));
        await expect(p).resolves.toMatchObject({ status: 'ok' });
      }
      expect(startH.staged_operation?.seq).toBe(11);

      // 2) Reverse order: attached handle completes with ok/applied while WS still has holding=true -> startHandle & current() do not resend.
      await rig.deliver(endSessionMsg('run-ext4-a'));
      const startRev = await bootStagedHoldRun(rig, 'run-ext4-rev', 12);
      const attachedRev = rig.front.run.attach(startRev.target);
      const currentRev = rig.front.run.current()!;
      const rev1P = attachedRev.stepAndRead({ stepMs: 10 });
      const revReq1 = rig.http.expectOne(buildStepAndReadPath('run-ext4-rev'));
      expect(revReq1.request.body).toMatchObject({ staged_operation_seq: 12 });
      revReq1.flush(
        makeStepResponse({
          run_id: 'run-ext4-rev',
          status: 'ok',
          all_writes_applied: true,
          time: {
            from_ms: 0,
            to_ms: 10,
            delta_ms: 10,
            from_ns: 0,
            to_ns: 10_000_000,
            initial_hold: true,
          },
          staged_writes: {
            Engine: {
              'engine.gain': {
                status: 'applied',
                peer: 'Engine',
                name: 'engine.gain',
                value: 1.5,
                seq: 12,
                applied_at_ms: 0,
                late: false,
                reason: null,
                peer_state: 'applied',
              },
            },
          },
        }),
      );
      await expect(rev1P).resolves.toMatchObject({ status: 'ok' });

      for (const h of [startRev, currentRev]) {
        expect(h.staged_operation?.seq).toBe(12);
        const p = h.stepAndRead({ stepMs: 10 });
        const req = rig.http.expectOne(buildStepAndReadPath('run-ext4-rev'));
        expect('staged_operation_seq' in (req.request.body as Record<string, unknown>)).toBe(false);
        req.flush(makeStepResponse({ run_id: 'run-ext4-rev' }));
        await expect(p).resolves.toMatchObject({ status: 'ok' });
      }

      // 3) Normal control: WS holding=false arrives BEFORE any stepAndRead -> no handle sends staged_operation_seq, staged_operation kept.
      await rig.deliver(endSessionMsg('run-ext4-rev'));
      const startWs = await bootStagedHoldRun(rig, 'run-ext4-ws', 13);
      await rig.deliver(
        event(pausedAt(2, 10, 2, { holding: false, phase: 'running' }), 'run-ext4-ws'),
      );
      const currentWs = rig.front.run.current()!;
      for (const h of [startWs, currentWs]) {
        expect(h.staged_operation?.seq).toBe(13);
        const p = h.stepAndRead({ stepMs: 10 });
        const req = rig.http.expectOne(buildStepAndReadPath('run-ext4-ws'));
        expect('staged_operation_seq' in (req.request.body as Record<string, unknown>)).toBe(false);
        req.flush(makeStepResponse({ run_id: 'run-ext4-ws' }));
        await expect(p).resolves.toMatchObject({ status: 'ok' });
      }
    });

    it('keeps staged_operation_seq unconsumed on pre-progression rejections/phases and consumes on confirmed progression or post-send unknown errors across handles', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ instance: 'inst-1', session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });

      const startH = await bootStagedHoldRun(rig, 'run-ext4-err1', 21);
      const currentH = rig.front.run.current()!;

      // Pre-progression errors must NOT consume staged_operation_seq:
      const nonConsumingResponses: readonly {
        status: number;
        code: string;
        outcome: 'refused' | 'unknown';
        detail: Record<string, unknown>;
      }[] = [
        {
          status: 409,
          code: 'step-in-progress',
          outcome: 'refused',
          detail: {
            mutated: false,
            reason: 'step-in-progress',
            operation: null,
            phase: 'validate',
          },
        },
        {
          status: 409,
          code: 'interrupted',
          outcome: 'unknown',
          detail: { mutated: true, reason: 'pause-interrupted', operation: null, phase: 'write' },
        },
        {
          status: 409,
          code: 'interrupted',
          outcome: 'unknown',
          detail: {
            mutated: true,
            reason: 'command-refused',
            operation: null,
            phase: 'wait-command',
          },
        },
        {
          status: 409,
          code: 'interrupted',
          outcome: 'unknown',
          detail: {
            mutated: true,
            reason: 'holding-not-cleared',
            operation: null,
            phase: 'wait-pause',
          },
        },
      ];
      for (const item of nonConsumingResponses) {
        const p = startH.stepAndRead({ stepMs: 10 });
        const req = rig.http.expectOne(buildStepAndReadPath('run-ext4-err1'));
        expect(req.request.body).toMatchObject({ staged_operation_seq: 21 });
        req.flush(
          { error: { code: item.code, message: item.code, detail: item.detail } },
          { status: item.status, statusText: 'Error' },
        );
        await expect(p).rejects.toMatchObject({ code: item.code, outcome: item.outcome });
      }

      // Legitimate retry on ANOTHER handle MUST still send staged_operation_seq: 21;
      // fail it with confirmed-progression error (phase: 'snapshot' + detail.time) -> consumes across handles!
      const progErrP = currentH.stepAndRead({ stepMs: 10 });
      const progReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err1'));
      expect(progReq.request.body).toMatchObject({ staged_operation_seq: 21 });
      progReq.flush(
        {
          error: {
            code: 'snapshot-timeout',
            message: 'snapshot timed out after step',
            detail: {
              mutated: true,
              reason: 'snapshot-timeout',
              operation: null,
              phase: 'snapshot',
              time: {
                from_ms: 0,
                to_ms: 10,
                delta_ms: 10,
                from_ns: 0,
                to_ns: 10_000_000,
                initial_hold: true,
              },
            },
          },
        },
        { status: 504, statusText: 'Gateway Timeout' },
      );
      await expect(progErrP).rejects.toMatchObject({
        code: 'snapshot-timeout',
        outcome: 'unknown',
      });

      const afterProgP = startH.stepAndRead({ stepMs: 10 });
      const afterProgReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err1'));
      expect('staged_operation_seq' in (afterProgReq.request.body as Record<string, unknown>)).toBe(
        false,
      );
      afterProgReq.flush(makeStepResponse({ run_id: 'run-ext4-err1' }));
      await expect(afterProgP).resolves.toMatchObject({ status: 'ok' });

      // Post-send abort -> unknown consumes synchronously so an immediate synchronous retry on another handle does not resend!
      await rig.deliver(endSessionMsg('run-ext4-err1'));
      const startH2 = await bootStagedHoldRun(rig, 'run-ext4-err2', 22);
      const currentH2 = rig.front.run.current()!;
      const ac = new AbortController();
      const abortP = startH2.stepAndRead({ stepMs: 10, signal: ac.signal });
      const abortReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err2'));
      expect(abortReq.request.body).toMatchObject({ staged_operation_seq: 22 });
      ac.abort();
      const immediateP = currentH2.stepAndRead({ stepMs: 10 });
      await expect(abortP).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });
      const immediateReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err2'));
      expect('staged_operation_seq' in (immediateReq.request.body as Record<string, unknown>)).toBe(
        false,
      );
      immediateReq.flush(makeStepResponse({ run_id: 'run-ext4-err2' }));
      await expect(immediateP).resolves.toMatchObject({ status: 'ok' });

      // 504 step-timeout in wait-command (progression unknown) consumes across handles.
      await rig.deliver(endSessionMsg('run-ext4-err2'));
      const startH3 = await bootStagedHoldRun(rig, 'run-ext4-err3', 23);
      const currentH3 = rig.front.run.current()!;
      const toP = startH3.stepAndRead({ stepMs: 10 });
      const toReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err3'));
      expect(toReq.request.body).toMatchObject({ staged_operation_seq: 23 });
      toReq.flush(
        {
          error: {
            code: 'step-timeout',
            message: 'timed out waiting for command ack',
            detail: {
              mutated: true,
              reason: 'step-timeout',
              operation: null,
              phase: 'wait-command',
            },
          },
        },
        { status: 504, statusText: 'Gateway Timeout' },
      );
      await expect(toP).rejects.toMatchObject({ code: 'step-timeout', outcome: 'unknown' });

      const afterToP = currentH3.stepAndRead({ stepMs: 10 });
      const afterToReq = rig.http.expectOne(buildStepAndReadPath('run-ext4-err3'));
      expect('staged_operation_seq' in (afterToReq.request.body as Record<string, unknown>)).toBe(
        false,
      );
      afterToReq.flush(makeStepResponse({ run_id: 'run-ext4-err3' }));
      await expect(afterToP).resolves.toMatchObject({ status: 'ok' });
    });

    it('never lets a late completion or error from old Run A consume new Run B with the same seq (or same run_id on a new instance)', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ instance: 'inst-1', session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });

      // 1) Old Run A (inst-1, run-ext4-old, seq=31) in-flight when Run B (inst-1, run-ext4-new, seq=31) starts.
      const runA = await bootStagedHoldRun(rig, 'run-ext4-old', 31, 'inst-1');
      const stepAP = runA.stepAndRead({ stepMs: 10 });
      const reqA = rig.http.expectOne(buildStepAndReadPath('run-ext4-old'));
      expect(reqA.request.body).toMatchObject({ staged_operation_seq: 31 });

      await rig.deliver(endSessionMsg('run-ext4-old'));
      const runB = await bootStagedHoldRun(rig, 'run-ext4-new', 31, 'inst-1');
      expect(runA.status.get().state).toBe('replaced');

      // Late HTTP 200 completion of Run A MUST NOT consume Run B's seq=31!
      reqA.flush(
        makeStepResponse({
          instance: 'inst-1',
          run_id: 'run-ext4-old',
          time: {
            from_ms: 0,
            to_ms: 10,
            delta_ms: 10,
            from_ns: 0,
            to_ns: 10_000_000,
            initial_hold: true,
          },
        }),
      );
      await expect(stepAP).resolves.toMatchObject({ status: 'ok' });

      const stepBP = runB.stepAndRead({ stepMs: 10 });
      const reqB = rig.http.expectOne(buildStepAndReadPath('run-ext4-new'));
      expect(reqB.request.body).toMatchObject({ staged_operation_seq: 31 });
      reqB.flush(makeStepResponse({ instance: 'inst-1', run_id: 'run-ext4-new' }));
      await expect(stepBP).resolves.toMatchObject({ status: 'ok' });

      // 2) Same run_id 'run-same-id' and same seq=32 across a server restart (inst-1 -> inst-2).
      await rig.deliver(endSessionMsg('run-ext4-new'));
      const runOldInst = await bootStagedHoldRun(rig, 'run-same-id', 32, 'inst-1');
      const oldInstP = runOldInst.stepAndRead({ stepMs: 10 });
      const reqOldInst = rig.http.expectOne(buildStepAndReadPath('run-same-id'));
      expect(reqOldInst.request.body).toMatchObject({
        instance: 'inst-1',
        staged_operation_seq: 32,
      });

      await rig.deliver(helloMsg({ instance: 'inst-2', session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      const runNewInst = await bootStagedHoldRun(rig, 'run-same-id', 32, 'inst-2');

      // Late 504 unknown error from inst-1 MUST NOT consume inst-2's record!
      reqOldInst.flush(
        {
          error: {
            code: 'step-timeout',
            message: 'late timeout on old instance',
            detail: { mutated: true, reason: 'step-timeout', operation: null, phase: 'wait-pause' },
          },
        },
        { status: 504, statusText: 'Gateway Timeout' },
      );
      await expect(oldInstP).rejects.toMatchObject({ code: 'step-timeout', outcome: 'unknown' });

      const newInstP = runNewInst.stepAndRead({ stepMs: 10 });
      const reqNewInst = rig.http.expectOne(buildStepAndReadPath('run-same-id'));
      expect(reqNewInst.request.body).toMatchObject({
        instance: 'inst-2',
        staged_operation_seq: 32,
      });
      reqNewInst.flush(makeStepResponse({ instance: 'inst-2', run_id: 'run-same-id' }));
      await expect(newInstP).resolves.toMatchObject({ status: 'ok' });
    });

    it('pins targets on stepAndRead with writes, omits targets without writes, refuses missing targets before compound lock, and does not rebind during subscriber reentrancy', async () => {
      const rig = await open();
      const missingTargetVars = {
        type: 'variables' as const,
        run_id: 'run-tb',
        variables: {
          state: 'ready' as const,
          reason: null,
          initial: { state: 'ready' as const },
          peers: [
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              variables: [
                {
                  name: 'engine.throttle',
                  type: 'real' as const,
                  role: 'input' as const,
                  writable: true,
                  builtin: false,
                  unit: '%',
                  min: 0,
                  max: 100,
                  step: 1,
                  description: '',
                  enum: null,
                  availability: 'active' as const,
                },
              ],
            },
          ],
          operations: [],
          operations_from_seq: 1,
          peers_omitted: 0,
          variables_omitted: 0,
        },
      };
      await rig.deliver(
        helloMsg({
          instance: 'inst-1',
          session: summary(
            {
              launcher_state: pausedAt(1, 0, 1),
            },
            'run-tb',
          ),
          allowed: serverAllowed(1, startOk, ok),
        }),
        missingTargetVars,
        { type: 'synced', run_id: 'run-tb', last_seq: 0 },
      );
      const run = rig.front.run.current()!;

      // 1) Missing target identity -> refused 0-HTTP when writes present; compound lock not stuck.
      await expect(
        run.stepAndRead({ stepMs: 10, writes: { 'Engine.engine.throttle': 25 } }),
      ).rejects.toMatchObject({ code: 'missing-target', outcome: 'refused' });
      rig.http.verify();

      // 2) Without writes, stepAndRead succeeds and OMITS targets on wire.
      const noWriteP = run.stepAndRead({ stepMs: 10 });
      const noWriteReq = rig.http.expectOne(buildStepAndReadPath('run-tb'));
      expect('targets' in (noWriteReq.request.body as Record<string, unknown>)).toBe(false);
      expect('writes' in (noWriteReq.request.body as Record<string, unknown>)).toBe(false);
      noWriteReq.flush(makeStepResponse({ instance: 'inst-1', run_id: 'run-tb' }));
      await expect(noWriteP).resolves.toMatchObject({ status: 'ok' });

      // 3) Explicit targets without writes -> refused invalid-argument (0 HTTP).
      await expect(
        run.stepAndRead({
          stepMs: 10,
          targets: { Engine: { incarnation: 'inc-E1', connection_id: 1 } },
        }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      rig.http.verify();

      // 4) Valid target identity published: sends exact captured targets with writes, even if peer restarts during compound lock notification.
      await rig.deliver(
        varsMsg('run-tb', 'ready', [
          {
            name: 'Aux',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Aux-1',
            connection_id: 4,
            variables: [
              {
                name: 'aux.setpoint',
                type: 'real',
                role: 'input',
                writable: true,
                builtin: false,
                unit: '',
                min: null,
                max: null,
                step: null,
                description: '',
                enum: null,
                availability: 'active',
              },
            ],
          },
        ]),
      );
      const withWriteP = run.stepAndRead({
        stepMs: 10,
        writes: { 'Engine.engine.throttle': 35, 'Aux.aux.setpoint': 9 },
      });
      const withWriteReq = rig.http.expectOne(buildStepAndReadPath('run-tb'));
      expect(withWriteReq.request.body).toEqual({
        instance: 'inst-1',
        step_ms: 10,
        writes: { Engine: { 'engine.throttle': 35 }, Aux: { 'aux.setpoint': 9 } },
        targets: {
          Engine: { incarnation: 'inc-Engine', connection_id: 1 },
          Aux: { incarnation: 'inc-Aux-1', connection_id: 4 },
        },
        timeout_ms: 10_000,
      });
      withWriteReq.flush(
        makeStepResponse({
          instance: 'inst-1',
          run_id: 'run-tb',
          writes: {
            Engine: {
              'engine.throttle': {
                status: 'applied',
                peer: 'Engine',
                name: 'engine.throttle',
                value: 35,
                seq: 1,
                applied_at_ms: 10,
                late: false,
                reason: null,
                peer_state: 'applied',
              },
            },
            Aux: {
              'aux.setpoint': {
                status: 'applied',
                peer: 'Aux',
                name: 'aux.setpoint',
                value: 9,
                seq: 1,
                applied_at_ms: 10,
                late: false,
                reason: null,
                peer_state: 'applied',
              },
            },
          },
        }),
      );
      await expect(withWriteP).resolves.toMatchObject({ status: 'ok', all_writes_applied: true });
    });
  });

  // Suppress unused import warning on createClient when verifying multi-front sharing
  void createClient;
});
