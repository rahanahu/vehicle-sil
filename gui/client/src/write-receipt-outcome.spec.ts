import { ActionError } from './front-types';
import { HttpError } from './http';
import {
  helloMsg,
  ok,
  refusal,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import { makeSynced, makeVarDef, makeVariablesSummary } from './testing/variables-harness';

const pauses = { resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } };
const pausedAt = (
  rev: number,
  timeEpoch: number,
  ms = 500,
  allowedOverrides: Record<string, object> = {},
) =>
  stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: ms,
      paused_at_ns: ms * 1_000_000,
      time_epoch: timeEpoch,
      holding: false,
    },
    { ...pauses, ...allowedOverrides },
  );

function makeTwoPeerVars(
  opts: {
    engineInc?: string;
    engineConn?: number;
    engineConnected?: boolean;
    brakeInc?: string;
    brakeConn?: number;
    brakeConnected?: boolean;
    extra?: Record<string, unknown>;
  } = {},
) {
  return makeVariablesSummary(
    [
      {
        name: 'Engine',
        connected: opts.engineConnected ?? true,
        incarnation: opts.engineInc ?? 'inc-Engine-1',
        connection_id: opts.engineConn ?? 1,
        variables: [
          makeVarDef('engine.throttle', { min: 0, max: 100, unit: '%' }),
          makeVarDef('engine.mode', { type: 'integer', min: 0, max: 3 }),
        ],
      },
      {
        name: 'Brake',
        connected: opts.brakeConnected ?? true,
        incarnation: opts.brakeInc ?? 'inc-Brake-1',
        connection_id: opts.brakeConn ?? 2,
        variables: [makeVarDef('brake.pressure', { min: 0, max: 100, unit: 'bar' })],
      },
    ],
    'ready',
    opts.extra,
  );
}

const throttle = 'Engine.engine.throttle';
const mode = 'Engine.engine.mode';
const pressure = 'Brake.brake.pressure';

function opPeer(
  state: string,
  more: {
    applied_at_ms?: number | null;
    late?: boolean;
    reason?: string | null;
    applied_writes?: number | null;
    failed_write?: number | null;
  } = {},
) {
  return {
    state,
    applied_at_ms: more.applied_at_ms ?? null,
    late: more.late ?? false,
    reason: more.reason ?? null,
    applied_writes: more.applied_writes ?? null,
    failed_write: more.failed_write ?? null,
  };
}

function decision(command: 'step' | 'resume', epoch: number, atMs?: number) {
  return {
    run_id: '1',
    command: { command },
    decision: {
      accepted: true,
      command,
      id: 1,
      seq: 60,
      reason: null,
      message: null,
      time_epoch: epoch,
      ...(atMs === undefined ? {} : { at_ms: atMs }),
    },
  };
}

describe('write receipt, wait interruption, partial tracking, and ManualInputs timeOutcome', () => {
  const { open, event } = useFrontHarness();

  async function startPaused(vars = makeTwoPeerVars(), state = pausedAt(1, 2, 500)) {
    const rig = await open();
    await rig.deliver(
      helloMsg({ session: summary({ variables: vars }) }),
      event(state),
      makeSynced(),
    );
    return rig;
  }

  async function startRunning(vars = makeTwoPeerVars()) {
    const rig = await open();
    await rig.deliver(
      helloMsg({ session: summary({ variables: vars }) }),
      event(stateEvent(1, { paused: false, time_epoch: 1 })),
      makeSynced(),
    );
    return rig;
  }

  describe('multi-variable wait interruption and stale overwrite protection', () => {
    it('records wait timeout and abort on 2-variable writes while keeping queued phase, seq, and later applied settlement', async () => {
      const rig = await startRunning();
      const unsubT = rig.front.variable(throttle).subscribe(() => undefined);
      const unsubM = rig.front.variable(mode).subscribe(() => undefined);

      // Timeout on front.writeVariables()
      const writeP = rig.front
        .writeVariables({ [throttle]: 75, [mode]: 2 }, { timeoutMs: 200 })
        .catch((e: unknown) => e);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();

      expect(rig.front.variable(throttle).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 75 },
        problem: null,
      });
      expect(rig.front.variable(mode).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 2 },
        problem: null,
      });

      await vi.advanceTimersByTimeAsync(250);
      const timeoutErr = await writeP;
      expect(timeoutErr).toBeInstanceOf(ActionError);
      expect(timeoutErr).toMatchObject({
        code: 'timeout',
        outcome: 'unknown',
        operation: { seq: 1 },
      });

      // Both variables stay queued with seq 1 while recording timeout problem.
      expect(rig.front.variable(throttle).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 75 },
        problem: { code: 'timeout' },
      });
      expect(rig.front.variable(mode).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 2 },
        problem: { code: 'timeout' },
      });

      // Later application clears problem and settles both to applied.
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'applied',
        done: true,
        peers: { Engine: opPeer('applied', { applied_at_ms: 250, applied_writes: 2 }) },
      });
      expect(rig.front.variable(throttle).get()).toMatchObject({
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 1, at_ms: 250 },
        problem: null,
      });
      expect(rig.front.variable(mode).get()).toMatchObject({
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 1, at_ms: 250 },
        problem: null,
      });

      // Abort on enqueueVariables().applied({ signal }) keeps queued phase and records aborted.
      const q2P = rig.front.enqueueVariables({ [throttle]: 50, [mode]: 1 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 2, all_queued: true });
      const q2 = await q2P;
      const ac = new AbortController();
      const waitP = q2.applied({ signal: ac.signal }).catch((e: unknown) => e);
      ac.abort();
      const abortErr = await waitP;
      expect(abortErr).toMatchObject({
        code: 'aborted',
        outcome: 'unknown',
        operation: { seq: 2 },
      });
      expect(rig.front.variable(throttle).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 2, value: 50 },
        problem: { code: 'aborted' },
      });
      expect(rig.front.variable(mode).get()).toMatchObject({
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 2, value: 1 },
        problem: { code: 'aborted' },
      });

      unsubT();
      unsubM();
    });

    it('prevents an older 2-variable wait timeout from overwriting a newer applied, sending, or refused write on one variable', async () => {
      // Subcase A: newer write already applied on throttle
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(mode).subscribe(() => undefined);

        const q1P = rig.front.enqueueVariables({ [throttle]: 75, [mode]: 1 });
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
        const q1 = await q1P;
        const wait1 = q1.applied({ timeoutMs: 100 }).catch((e: unknown) => e);

        const w2P = rig.front.variable(throttle).write(90);
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 2, all_queued: true });
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 2,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 200, applied_writes: 1 }) },
        });
        await w2P;

        await vi.advanceTimersByTimeAsync(150);
        expect(await wait1).toMatchObject({ code: 'timeout', outcome: 'unknown' });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 2, value: 90 },
          problem: null,
        });
        expect(rig.front.variable(mode).get()).toMatchObject({
          write_phase: 'queued',
          write_status: { kind: 'queued', seq: 1, value: 1 },
          problem: { code: 'timeout' },
        });
        u1();
        u2();
      }

      // Subcase B: newer write is currently sending on throttle
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(mode).subscribe(() => undefined);

        const q1P = rig.front.enqueueVariables({ [throttle]: 75, [mode]: 1 });
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
        const q1 = await q1P;
        const wait1 = q1.applied({ timeoutMs: 100 }).catch((e: unknown) => e);

        const w2P = rig.front
          .variable(throttle)
          .write(90)
          .catch(() => undefined);
        const req2 = rig.http.expectOne('api/write');

        await vi.advanceTimersByTimeAsync(150);
        expect(await wait1).toMatchObject({ code: 'timeout' });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'sending',
          problem: null,
        });
        expect(rig.front.variable(mode).get()).toMatchObject({
          write_phase: 'queued',
          problem: { code: 'timeout' },
        });

        req2.flush({ run_id: '1', operation: 2, all_queued: true });
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 2,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 220, applied_writes: 1 }) },
        });
        await w2P;
        u1();
        u2();
      }

      // Subcase C: newer write was refused (HTTP 409) on throttle
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(mode).subscribe(() => undefined);

        const q1P = rig.front.enqueueVariables({ [throttle]: 75, [mode]: 1 });
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
        const q1 = await q1P;
        const wait1 = q1.applied({ timeoutMs: 100 }).catch((e: unknown) => e);

        const w2P = rig.front
          .variable(throttle)
          .write(90)
          .catch(() => undefined);
        rig.http
          .expectOne('api/write')
          .flush(
            { error: { code: 'invalid-argument', message: 'bad' } },
            { status: 409, statusText: 'Conflict' },
          );
        await w2P;

        await vi.advanceTimersByTimeAsync(150);
        expect(await wait1).toMatchObject({ code: 'timeout' });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'not-applied',
          problem: { code: 'invalid-argument' },
        });
        expect(rig.front.variable(mode).get()).toMatchObject({
          write_phase: 'queued',
          problem: { code: 'timeout' },
        });
        u1();
        u2();
      }
    });
  });

  describe('ManualInputs zero-op refusal draft preservation and waitQueue restoration', () => {
    it('keeps draft, queuedFailure, and discarded intact on synchronous pre-send refusal and escapes persistent refusal via discardPending', async () => {
      const rig = await startPaused();
      const manual = rig.front.createManualInputs();

      // Establish a prior queuedFailure first.
      expect(manual.stage(throttle, 40)).toBe('staged');
      const step1 = manual.step(100).catch((e: unknown) => e);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      rig.http
        .expectOne('api/time')
        .flush(
          { error: { code: 'epoch-mismatch', message: 'conflict' } },
          { status: 409, statusText: 'Conflict' },
        );
      await step1;
      expect(manual.queuedFailure).toMatchObject({
        op: 'step',
        timeOutcome: 'refused',
        error: { code: 'epoch-mismatch', outcome: 'unknown' },
      });

      // Stage new draft, then block step via scenario-running -> sync checkBatch refuses without clearing draft or queuedFailure.
      expect(manual.stage(throttle, 75)).toBe('staged');
      await rig.deliver(
        event(
          pausedAt(2, 2, 500, {
            step: {
              ...refusal('scenario-running', 'scenario controls time'),
              min_ms: 10,
              max_ms: 5000,
            },
          }),
        ),
      );
      await expect(manual.step(100)).rejects.toMatchObject({
        code: 'scenario-running',
        outcome: 'refused',
      });
      expect(manual.pending(throttle)).toBe(75);
      expect(manual.queuedFailure).toMatchObject({ op: 'step', timeOutcome: 'refused' });
      rig.http.verify();

      // Persistent ECU disconnect refusal -> draft stays pinned, discardPending() escapes with 0 HTTP.
      await rig.deliver(event(pausedAt(3, 2, 500)));
      expect(manual.stage(pressure, 60)).toBe('staged');
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeTwoPeerVars({ brakeConnected: false }),
      });
      await expect(manual.step(100)).rejects.toMatchObject({
        code: 'peer-disconnected',
        outcome: 'refused',
      });
      expect(manual.pending(pressure)).toBe(60);
      expect(manual.pendingTarget(pressure)).toBe('unknown');
      expect(manual.discardPending()).toBe(true);
      expect(manual.pending(pressure)).toBeNull();
      rig.http.verify();

      const okStep = manual.step(100);
      rig.http.expectOne('api/time').flush(decision('step', 3, 600));
      await rig.deliver(event(pausedAt(4, 3, 600)));
      await expect(okStep).resolves.toMatchObject({ from_ms: 500, to_ms: 600 });
      manual.close();
    });

    it('restores pinned targets without rebinding on pre-dispatch waitQueue refusal, and does not restore or repeat after a dispatched server HTTP 409', async () => {
      const rig = await startPaused();
      const manual = rig.front.createManualInputs();

      // Blocker holds waitQueue on Engine.engine.mode.
      const blockerP = rig.front.variable(mode).enqueue(1);
      const blockerReq = rig.http.expectOne('api/write');

      expect(manual.stage(mode, 2)).toBe('staged');
      expect(manual.stage(throttle, 80)).toBe('staged');
      expect(manual.stage(pressure, 50)).toBe('staged');
      const stepP = manual.step(100).catch((e: unknown) => e);
      rig.http.verify(); // Still held in waitQueue.

      // While in waitQueue: Brake restarts (inc-Brake-2 / conn 3) AND scenario blocks step.
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeTwoPeerVars({ brakeInc: 'inc-Brake-2', brakeConn: 3 }),
      });
      await rig.deliver(
        event(
          pausedAt(2, 2, 500, {
            step: { ...refusal('scenario-running', 'scenario active'), min_ms: 10, max_ms: 5000 },
          }),
        ),
      );

      blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await blockerP;
      const err1 = await stepP;
      expect(err1).toMatchObject({ code: 'scenario-running', outcome: 'refused' });
      expect(manual.pending(throttle)).toBe(80);
      expect(manual.pending(pressure)).toBe(50);
      expect(manual.pendingTarget(throttle)).toBe('match');
      expect(manual.pendingTarget(pressure)).toBe('mismatch');
      rig.http.verify();

      // Clear scenario and retry without discardPending -> MUST send original inc-Brake-1/conn 2.
      await rig.deliver(event(pausedAt(3, 2, 500)));
      const retryP = manual.step(100).catch((e: unknown) => e);
      const retryReq = rig.http.expectOne('api/write');
      expect(retryReq.request.body).toMatchObject({
        targets: {
          Engine: { incarnation: 'inc-Engine-1', connection_id: 1 },
          Brake: { incarnation: 'inc-Brake-1', connection_id: 2 },
        },
      });
      // Once POST /api/write was dispatched and the server returns HTTP 409, the consumed draft is NOT restored
      // and a fresh step advances with 0 repeated writes.
      retryReq.flush(
        { error: { code: 'peer-incarnation-mismatch', message: 'Brake restarted' } },
        { status: 409, statusText: 'Conflict' },
      );
      expect(await retryP).toMatchObject({
        code: 'peer-incarnation-mismatch',
        outcome: 'refused',
        operation: null,
      });
      expect(manual.pending(throttle)).toBeNull();
      expect(manual.pending(pressure)).toBeNull();
      expect(manual.pendingTarget(pressure)).toBe('none');
      rig.http.verify();

      const freshStep = manual.step(100);
      rig.http.expectNone('api/write');
      rig.http.expectOne('api/time').flush(decision('step', 3, 600));
      await rig.deliver(event(pausedAt(4, 3, 600)));
      await expect(freshStep).resolves.toMatchObject({ from_ms: 500, to_ms: 600 });
      rig.http.verify();
      manual.close();
    });

    it('transitions restored draft pendingTarget from unknown to mismatch across disconnect and new-incarnation reconnect', async () => {
      const rig = await startPaused();
      const manual = rig.front.createManualInputs();
      const blockerP = rig.front.variable(mode).enqueue(1);
      const blockerReq = rig.http.expectOne('api/write');

      expect(manual.stage(mode, 2)).toBe('staged');
      expect(manual.stage(pressure, 50)).toBe('staged');
      const stepP = manual.step(100).catch((e: unknown) => e);

      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeTwoPeerVars({ brakeConnected: false }),
      });
      blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await blockerP;
      expect(await stepP).toMatchObject({ code: 'peer-disconnected', outcome: 'refused' });
      expect(manual.pending(pressure)).toBe(50);
      expect(manual.pendingTarget(pressure)).toBe('unknown');

      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeTwoPeerVars({ brakeConnected: true, brakeInc: 'inc-Brake-2', brakeConn: 3 }),
      });
      expect(manual.pending(pressure)).toBe(50);
      expect(manual.pendingTarget(pressure)).toBe('mismatch');
      manual.close();
    });

    it('does not restore waitQueue draft when pause moved, other screen stepped, or subscriber advanced/closed during rollback', async () => {
      // A: other screen resumes (paused: false, epoch 3)
      {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        const blockerP = rig.front.variable(mode).enqueue(1);
        const blockerReq = rig.http.expectOne('api/write');

        manual.stage(mode, 2);
        manual.stage(throttle, 80);
        const p = manual.step(100).catch((e: unknown) => e);

        await rig.deliver(event(stateEvent(2, { paused: false, time_epoch: 3 })));
        blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
        await blockerP;
        expect(await p).toMatchObject({ code: 'epoch-mismatch', outcome: 'refused' });
        expect(manual.pending(throttle)).toBeNull();
        manual.close();
      }

      // B: another ManualInputs on same front has accepted moving step (epoch 3 before WS arrives)
      {
        const rig = await startPaused();
        const manualA = rig.front.createManualInputs();
        const manualB = rig.front.createManualInputs();
        const blockerP = rig.front.variable(mode).enqueue(1);
        const blockerReq = rig.http.expectOne('api/write');

        manualA.stage(mode, 2);
        manualA.stage(throttle, 80);
        const pA = manualA.step(100).catch((e: unknown) => e);

        const pB = manualB.step(100);
        rig.http.expectOne('api/time').flush(decision('step', 3, 600));
        await rig.turn();

        blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
        await blockerP;
        expect(await pA).toMatchObject({ code: 'busy', outcome: 'refused' });
        await expect(manualA.step(100)).rejects.toMatchObject({ code: 'busy', outcome: 'refused' });
        rig.http.verify();

        await rig.deliver(event(pausedAt(2, 3, 600)));
        await pB;
        expect(manualA.pending(throttle)).toBeNull();
        expect(manualA.discarded).toBe(true);
        manualA.close();
        manualB.close();
      }

      // C: synchronous subscriber advances pause during rollback -> must NOT restore draft
      {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        const blockerP = rig.front.variable(mode).enqueue(1);
        const blockerReq = rig.http.expectOne('api/write');

        manual.stage(mode, 2);
        manual.stage(throttle, 80);
        let sawWriting = false;
        let injected = false;
        const unsub = rig.front.variable(throttle).subscribe((v) => {
          if (v.writing) sawWriting = true;
          else if (sawWriting && !injected) {
            injected = true;
            rig.socket.send({ ...event(pausedAt(3, 3, 600)), stream_seq: 99 });
          }
        });

        const p = manual.step(100).catch((e: unknown) => e);
        await rig.deliver(
          event(
            pausedAt(2, 2, 500, {
              step: { ...refusal('scenario-running', 'blocked'), min_ms: 10, max_ms: 5000 },
            }),
          ),
        );
        blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
        await blockerP;
        await p;
        expect(injected).toBe(true);
        expect(manual.pending(throttle)).toBeNull();
        unsub();
        manual.close();
      }

      // D: synchronous subscriber calls manual.close() during rollback
      {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        const blockerP = rig.front.variable(mode).enqueue(1);
        const blockerReq = rig.http.expectOne('api/write');

        manual.stage(mode, 2);
        manual.stage(throttle, 80);
        let sawWriting = false;
        let closedInSub = false;
        const unsub = rig.front.variable(throttle).subscribe((v) => {
          if (v.writing) sawWriting = true;
          else if (sawWriting && !closedInSub) {
            closedInSub = true;
            manual.close();
          }
        });

        const p = manual.step(100).catch((e: unknown) => e);
        await rig.deliver(
          event(
            pausedAt(2, 2, 500, {
              step: { ...refusal('scenario-running', 'blocked'), min_ms: 10, max_ms: 5000 },
            }),
          ),
        );
        blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
        await blockerP;
        await p;
        expect(closedInSub).toBe(true);
        expect(manual.pending(throttle)).toBeNull();
        expect(manual.busy).toBe(false);
        unsub();
      }
    });
  });

  describe('partial receipt tracking, resync eviction, and peer restart', () => {
    it('tracks queued, sent, disconnected, and omitted partial peers to later applied settlement without advancing time', async () => {
      // 1. Engine: queued + Brake: invalid -> later applied
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 11,
          all_queued: false,
          operation_record: {
            seq: 11,
            state: 'queued',
            done: false,
            peers: {
              Engine: opPeer('queued'),
              Brake: opPeer('invalid', { reason: 'stale', applied_writes: 0 }),
            },
          },
        });
        expect(await stepP).toMatchObject({ code: 'write-not-queued', outcome: 'unknown' });
        rig.http.verify(); // Zero api/time calls.

        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'queued',
          writing: true,
          write_status: { kind: 'queued', seq: 11, value: 80 },
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'not-applied',
          writing: false,
          problem: { code: 'invalid' },
        });

        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 11,
          state: 'mixed',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 600, applied_writes: 1 }),
            Brake: opPeer('invalid', { reason: 'stale', applied_writes: 0 }),
          },
        });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          writing: false,
          write_status: { kind: 'applied', seq: 11, at_ms: 600 },
          problem: null,
        });
        manual.close();
        u1();
        u2();
      }

      // 2. Engine: sent / disconnected + Brake: invalid -> stays unknown/writing:false then settles applied (and protects newer seq 13 and close)
      for (const initState of ['sent', 'disconnected'] as const) {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 12,
          all_queued: false,
          operation_record: {
            seq: 12,
            state: initState,
            done: false,
            peers: {
              Engine: opPeer(initState),
              Brake: opPeer('invalid', { reason: 'stale', applied_writes: 0 }),
            },
          },
        });
        await stepP;
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'unknown',
          writing: false,
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'not-applied',
          writing: false,
        });

        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 12,
          state: 'mixed',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 600, applied_writes: 1 }),
            Brake: opPeer('invalid', { reason: 'stale', applied_writes: 0 }),
          },
        });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          writing: false,
          problem: null,
        });
        manual.close();
        u1();
        u2();
      }

      // 3. Omitted operation_record (peers: {}) on all_queued: false -> initially unknown, then settles applied when WS arrives
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 14,
          all_queued: false,
        });
        await stepP;
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'unknown',
          writing: false,
          problem: { code: 'write-not-queued' },
        });
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 14,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 600, applied_writes: 1 }) },
        });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          writing: false,
          write_status: { kind: 'applied', seq: 14, at_ms: 600 },
          problem: null,
        });
        manual.close();
        u1();
      }
    });

    it('settles partial trackers cleanly on close, newer seq protection, same-link resync eviction, and peer restart', async () => {
      // A: front.close() produces write_status.kind === 'closed' on partial sent peer
      {
        const rig = await startPaused();
        let closeKind: string | null = null;
        const u1 = rig.front.variable(throttle).subscribe((v) => {
          if (v.write_status.kind === 'closed') closeKind = v.write_status.kind;
        });
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch(() => undefined);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 12,
          all_queued: false,
          operation_record: {
            seq: 12,
            state: 'sent',
            done: false,
            peers: { Engine: opPeer('sent'), Brake: opPeer('invalid', { applied_writes: 0 }) },
          },
        });
        await stepP;
        rig.front.close();
        expect(closeKind).toBe('closed');
        u1();
        manual.close();
      }

      // B: newer seq 13 queued on Engine is NOT clobbered when partial seq 12 settles
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch(() => undefined);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 12,
          all_queued: false,
          operation_record: {
            seq: 12,
            state: 'sent',
            done: false,
            peers: { Engine: opPeer('sent'), Brake: opPeer('invalid', { applied_writes: 0 }) },
          },
        });
        await stepP;
        const q13 = rig.front.variable(throttle).enqueue(90);
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 13, all_queued: true });
        await q13;
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 12,
          state: 'mixed',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 550, applied_writes: 1 }),
            Brake: opPeer('invalid', { applied_writes: 0 }),
          },
        });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'queued',
          write_status: { kind: 'queued', seq: 13, value: 90 },
        });
        manual.close();
        u1();
      }

      // C: same-link hello resync eviction (both in-flight and after partial receipt) never sticks in queued
      for (const timing of ['in-flight', 'after-partial'] as const) {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch(() => undefined);
        const writeReq = rig.http.expectOne('api/write');
        const resyncHello = helloMsg({
          session: summary({
            variables: makeTwoPeerVars({
              extra: { operations: [], operations_from_seq: 20, operations_open_omitted: 1 },
            }),
          }),
        });
        const flushPartial = () =>
          writeReq.flush({
            run_id: '1',
            operation: 12,
            all_queued: false,
            operation_record: {
              seq: 12,
              state: 'queued',
              done: false,
              peers: {
                Engine: opPeer('queued'),
                Brake: opPeer('invalid', { reason: 'stale', applied_writes: 0 }),
              },
            },
          });

        if (timing === 'in-flight') {
          await rig.deliver(resyncHello);
          flushPartial();
          await stepP;
        } else {
          flushPartial();
          await stepP;
          expect(rig.front.variable(throttle).get()).toMatchObject({
            write_phase: 'queued',
            writing: true,
          });
          await rig.deliver(resyncHello);
        }
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'unknown',
          writing: false,
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'not-applied',
          writing: false,
        });
        manual.close();
        u1();
        u2();
      }

      // D: peer restart before partial settlement resets to idle and ignores stale applied
      for (const initState of ['queued', 'sent'] as const) {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 50);
        const stepP = manual.step(100).catch(() => undefined);
        rig.http.expectOne('api/write').flush({
          run_id: '1',
          operation: 12,
          all_queued: false,
          operation_record: {
            seq: 12,
            state: initState,
            done: false,
            peers: {
              Engine: opPeer(initState),
              Brake: opPeer('invalid', { applied_writes: 0 }),
            },
          },
        });
        await stepP;
        await rig.deliver({
          type: 'variables',
          run_id: '1',
          variables: makeTwoPeerVars({ engineInc: 'inc-Engine-2', engineConn: 10 }),
        });
        expect(rig.front.variable(throttle).get().write_phase).toBe('idle');
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 12,
          state: 'mixed',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 550, applied_writes: 1 }),
            Brake: opPeer('invalid', { applied_writes: 0 }),
          },
        });
        expect(rig.front.variable(throttle).get().write_phase).toBe('idle');
        manual.close();
        u1();
      }
    });
  });

  describe('WS-ahead-of-HTTP settled operation preservation across write paths', () => {
    it('preserves applied on VariableView when WS applied arrives before HTTP 200 all_queued:false (single-peer and two-peer) without advancing time', async () => {
      // Single-peer
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        const stepP = manual.step(100).catch((e: unknown) => e);
        const writeReq = rig.http.expectOne('api/write');

        // WS applied arrives BEFORE HTTP 200 all_queued: false!
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 12,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 550, applied_writes: 1 }) },
        });
        writeReq.flush({
          run_id: '1',
          operation: 12,
          all_queued: false,
          operation_record: {
            seq: 12,
            state: 'sent',
            done: false,
            peers: { Engine: opPeer('sent') },
          },
        });

        const err = await stepP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          outcome: 'unknown',
          operation: { seq: 12, done: true, state: 'applied' },
        });
        rig.http.verify(); // Zero api/time calls.
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          writing: false,
          write_status: { kind: 'applied', seq: 12, at_ms: 550, value: 80 },
          problem: null,
        });
        expect(manual.pending(throttle)).toBeNull();
        expect(manual.queuedFailure).toBeNull();
        manual.close();
        u1();
      }

      // Two-peer: both settled applied in WS ahead of HTTP all_queued: false
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 40);
        const stepP = manual.step(100).catch((e: unknown) => e);
        const writeReq = rig.http.expectOne('api/write');

        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 15,
          state: 'applied',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 560, applied_writes: 1 }),
            Brake: opPeer('applied', { applied_at_ms: 560, applied_writes: 1 }),
          },
        });
        writeReq.flush({
          run_id: '1',
          operation: 15,
          all_queued: false,
          operation_record: {
            seq: 15,
            state: 'sent',
            done: false,
            peers: { Engine: opPeer('sent'), Brake: opPeer('queued') },
          },
        });

        expect(await stepP).toMatchObject({ code: 'write-not-queued', outcome: 'unknown' });
        rig.http.verify();
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 15, at_ms: 560 },
          problem: null,
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 15, at_ms: 560 },
          problem: null,
        });
        manual.close();
        u1();
        u2();
      }

      // Two-peer mixed progress: WS already has Engine: applied while Brake: queued ahead of HTTP all_queued: false
      {
        const rig = await startPaused();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 80);
        manual.stage(pressure, 40);
        const stepP = manual.step(100).catch((e: unknown) => e);
        const writeReq = rig.http.expectOne('api/write');

        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 16,
          state: 'queued',
          done: false,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 570, applied_writes: 1 }),
            Brake: opPeer('queued'),
          },
        });
        writeReq.flush({
          run_id: '1',
          operation: 16,
          all_queued: false,
          operation_record: {
            seq: 16,
            state: 'sent',
            done: false,
            peers: { Engine: opPeer('sent'), Brake: opPeer('queued') },
          },
        });

        expect(await stepP).toMatchObject({ code: 'write-not-queued', outcome: 'unknown' });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          writing: false,
          problem: null,
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'queued',
          writing: true,
        });
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 16,
          state: 'applied',
          done: true,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 570, applied_writes: 1 }),
            Brake: opPeer('applied', { applied_at_ms: 580, applied_writes: 1 }),
          },
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 16, at_ms: 580 },
          problem: null,
        });
        manual.close();
        u1();
        u2();
      }
    });

    it('preserves applied on VariableView when WS applied arrives ahead of HTTP 504 (explicit and writeLatest) and across mid-op disconnect', async () => {
      // Explicit write() + WS applied ahead of HTTP 504 with non-empty stale peers
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const wP = rig.front
          .variable(throttle)
          .write(70)
          .catch((e: unknown) => e);
        const req = rig.http.expectOne('api/write');
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 21,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 300, applied_writes: 1 }) },
        });
        req.flush(
          {
            error: {
              code: 'write-timeout',
              message: 'timed out',
              detail: {
                operation: {
                  run_id: '1',
                  seq: 21,
                  state: 'sent',
                  done: false,
                  peers: { Engine: opPeer('sent') },
                },
              },
            },
          },
          { status: 504, statusText: 'Gateway Timeout' },
        );
        expect(await wP).toMatchObject({
          code: 'write-timeout',
          outcome: 'unknown',
          operation: { seq: 21, done: true, state: 'applied' },
        });
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 21, at_ms: 300, value: 70 },
          problem: null,
        });
        u1();
      }

      // writeLatest() + WS applied ahead of HTTP 504
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        rig.front.variable(throttle).writeLatest(65);
        const req = rig.http.expectOne('api/write');
        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 22,
          state: 'applied',
          done: true,
          peers: { Engine: opPeer('applied', { applied_at_ms: 310, applied_writes: 1 }) },
        });
        req.flush(
          {
            error: {
              code: 'write-timeout',
              message: 'timed out',
              detail: {
                operation: {
                  run_id: '1',
                  seq: 22,
                  state: 'sent',
                  done: false,
                  peers: { Engine: opPeer('sent') },
                },
              },
            },
          },
          { status: 504, statusText: 'Gateway Timeout' },
        );
        await rig.turn();
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 22, at_ms: 310, value: 65 },
          problem: null,
        });
        u1();
      }

      // Multi-peer queued write: Engine settles applied via WS while Brake stays queued, then WS disconnects
      {
        const rig = await startRunning();
        const u1 = rig.front.variable(throttle).subscribe(() => undefined);
        const u2 = rig.front.variable(pressure).subscribe(() => undefined);
        const enqP = rig.front.enqueueVariables({ [throttle]: 55, [pressure]: 35 });
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 23, all_queued: true });
        await enqP;

        await rig.deliver({
          type: 'operation',
          run_id: '1',
          seq: 23,
          state: 'queued',
          done: false,
          peers: {
            Engine: opPeer('applied', { applied_at_ms: 320, applied_writes: 1 }),
            Brake: opPeer('queued'),
          },
        });
        rig.socket.close();
        await rig.turn();
        expect(rig.front.variable(throttle).get()).toMatchObject({
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 23, at_ms: 320 },
          problem: null,
        });
        expect(rig.front.variable(pressure).get()).toMatchObject({
          write_phase: 'unknown',
          problem: { code: 'disconnected' },
        });
        u1();
        u2();
      }
    });
  });

  describe('ManualInputs.queuedFailure.timeOutcome (ActionError.outcome reuse and lifecycle)', () => {
    it.each([
      {
        label: 'HTTP 409 epoch-mismatch -> refused',
        status: 409,
        body: { error: { code: 'epoch-mismatch', message: 'conflict' } },
        expected: 'refused' as const,
      },
      {
        label: 'HTTP 409 problem.mutated:true -> unknown (not status-only)',
        status: 409,
        failError: new HttpError(409, 'Conflict', {
          code: 'epoch-mismatch',
          message: 'conflict',
          mutated: true,
        }),
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 409 detail.mutated:true -> unknown',
        status: 409,
        body: { error: { code: 'epoch-mismatch', message: 'conflict', detail: { mutated: true } } },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 409 detail.time -> unknown',
        status: 409,
        body: {
          error: {
            code: 'epoch-mismatch',
            message: 'conflict',
            detail: {
              time: {
                from_ms: 500,
                to_ms: 600,
                delta_ms: 100,
                from_ns: 500_000_000,
                to_ns: 600_000_000,
                initial_hold: false,
              },
            },
          },
        },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 409 detail.operation without mutated:false -> unknown',
        status: 409,
        body: {
          error: {
            code: 'epoch-mismatch',
            message: 'conflict',
            detail: {
              operation: { run_id: '1', seq: 99, state: 'applied', done: true, peers: {} },
            },
          },
        },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 409 detail.operation with mutated:false -> refused',
        status: 409,
        body: {
          error: {
            code: 'epoch-mismatch',
            message: 'conflict',
            detail: {
              operation: { run_id: '1', seq: 99, state: 'applied', done: true, peers: {} },
              mutated: false,
            },
          },
        },
        expected: 'refused' as const,
      },
      {
        label: 'HTTP 504 command-timeout -> unknown',
        status: 504,
        body: { error: { code: 'command-timeout', message: 'timed out' } },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 500 with detail.mutated:false -> unknown (never downgraded)',
        status: 500,
        body: { error: { code: 'internal', message: 'err', detail: { mutated: false } } },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 503 launcher-unusable -> refused',
        status: 503,
        body: { error: { code: 'launcher-unusable', message: 'unusable' } },
        expected: 'refused' as const,
      },
      {
        label: 'HTTP 503 shutting-down without mutated:false -> unknown',
        status: 503,
        body: { error: { code: 'shutting-down', message: 'closing' } },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 503 shutting-down with mutated:false -> refused',
        status: 503,
        body: { error: { code: 'shutting-down', message: 'closing', detail: { mutated: false } } },
        expected: 'refused' as const,
      },
      {
        label: 'HTTP 503 peer-op-busy without mutated:false -> unknown',
        status: 503,
        body: { error: { code: 'peer-op-busy', message: 'busy' } },
        expected: 'unknown' as const,
      },
      {
        label: 'HTTP 503 peer-op-busy with mutated:false -> refused',
        status: 503,
        body: { error: { code: 'peer-op-busy', message: 'busy', detail: { mutated: false } } },
        expected: 'refused' as const,
      },
      {
        label: 'HTTP 503 non-allowlisted code -> unknown',
        status: 503,
        body: { error: { code: 'service-unavailable', message: 'down' } },
        expected: 'unknown' as const,
      },
    ])(
      'reuses ActionError.outcome precedence: $label',
      async ({ status, body, failError, expected }) => {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 75);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 7, all_queued: true });
        await rig.turn();
        const timeReq = rig.http.expectOne('api/time');
        if (failError) {
          timeReq.fail(failError);
        } else {
          timeReq.flush(body, { status, statusText: 'Err' });
        }
        const err = await stepP;
        expect(err).toMatchObject({ outcome: 'unknown', operation: { seq: 7 } });
        expect(manual.queuedFailure).toMatchObject({
          op: 'step',
          timeOutcome: expected,
          error: { outcome: 'unknown' },
        });
        manual.close();
      },
    );

    it('falls back safely to timeOutcome: unknown for non-ActionError transport and command causes', async () => {
      const nonActionCauses: readonly [string, unknown, string][] = [
        ['network HttpError(0)', new HttpError(0, 'ECONNRESET', null, false), 'network'],
        ['timeout HttpError(0)', new HttpError(0, 'no answer', null, true), 'no-answer'],
        ['aborted HttpError(0)', new HttpError(0, 'aborted', null, false), 'aborted'],
        ['TypeError', new TypeError('Failed to fetch'), 'failed'],
        ['DOMException AbortError', new DOMException('aborted', 'AbortError'), 'aborted'],
        ['plain string', 'raw-string', 'failed'],
        ['null', null, 'failed'],
        ['undefined', undefined, 'failed'],
      ];

      for (const [, thrown, expectedCode] of nonActionCauses) {
        const rig = await startPaused();
        const origStep = rig.front.time.step;
        rig.front.time.step = () => Promise.reject(thrown);
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 75);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 9, all_queued: true });
        const err = await stepP;
        expect(err).toMatchObject({ outcome: 'unknown' });
        expect(manual.queuedFailure).toMatchObject({
          op: 'step',
          timeOutcome: 'unknown',
          error: { code: expectedCode, outcome: 'unknown' },
        });
        rig.front.time.step = origStep;
        manual.close();
      }
    });

    it('bounds timeOutcome: refused to this screen command even when another screen already advanced time, and preserves lifecycle parity', async () => {
      // Other screen advances during api/write -> 0 api/time POSTs, sim_ms = 600, timeOutcome = 'refused'
      {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 75);
        const stepP = manual.step(100).catch((e: unknown) => e);
        const writeReq = rig.http.expectOne('api/write');
        await rig.deliver(event(pausedAt(2, 3, 600)));
        writeReq.flush({ run_id: '1', operation: 10, all_queued: true });
        await stepP;
        rig.http.verify(); // Zero api/time calls.
        expect(rig.front.clock.get().sim_ms).toBe(600);
        expect(manual.queuedFailure).toMatchObject({
          op: 'step',
          timeOutcome: 'refused',
          error: { code: 'epoch-mismatch', outcome: 'unknown' },
        });
        // Lifecycle parity: preserved on stage/discardPending/epoch advance, cleared on WS drop or run end.
        expect(manual.stage(throttle, 50)).toBe('staged');
        expect(manual.queuedFailure?.timeOutcome).toBe('refused');
        expect(manual.discardPending()).toBe(true);
        expect(manual.queuedFailure?.timeOutcome).toBe('refused');
        await rig.deliver(event(pausedAt(3, 4, 700)));
        expect(manual.queuedFailure?.timeOutcome).toBe('refused');
        rig.socket.close();
        await rig.turn();
        expect(manual.queuedFailure).toBeNull();
        manual.close();
      }

      // Other screen advances while api/time is in flight, then server returns 409 -> sim_ms = 600, timeOutcome = 'refused'
      {
        const rig = await startPaused();
        const manual = rig.front.createManualInputs();
        manual.stage(throttle, 75);
        const stepP = manual.step(100).catch((e: unknown) => e);
        rig.http.expectOne('api/write').flush({ run_id: '1', operation: 11, all_queued: true });
        await rig.turn();
        const timeReq = rig.http.expectOne('api/time');
        await rig.deliver(event(pausedAt(2, 3, 600)));
        timeReq.flush(
          { error: { code: 'epoch-mismatch', message: 'another step won' } },
          { status: 409, statusText: 'Conflict' },
        );
        await stepP;
        expect(rig.front.clock.get().sim_ms).toBe(600);
        expect(manual.queuedFailure).toMatchObject({
          op: 'step',
          timeOutcome: 'refused',
          error: { code: 'epoch-mismatch', outcome: 'unknown' },
        });
        manual.close();
        expect(manual.queuedFailure).toBeNull();
      }
    });
  });
});
