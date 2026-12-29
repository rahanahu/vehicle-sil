import { getLowClient } from './front-low';
import { onItsWay } from './front-compose';
import * as publicIndex from './index';
import { actionError } from './front-actions';
import { clientVariableBinder } from './client';
import { connectWithTransport } from './front';
import { ActionError, type Front } from './front-types';
import { noteOf, noteReasonOf, writeFailure } from './front-variable';
import { HttpError, type HttpTransport } from './http';
import { parseProtocolJson, readServerProblem } from './protocol';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { type ValueCondition, valueCondition } from './variable-state';
import { WriteError } from './variables';
import { failedWriteError } from './variables-wire';
import { WatchRegistry } from './variables-watches';
import { settleItemPhase } from './write-outcome';
import {
  Rig,
  alreadyRunning,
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
import { makeVarDef, makeVariablesSummary } from './testing/variables-harness';

describe('the front door: a variable', () => {
  const harness = useFrontHarness();
  const { event, open, running } = harness;

  /** A run with the variable Engine.engine.offset, and the launcher's state `state`. */
  async function withVariable(state: unknown = stateEvent(1)): Promise<Rig> {
    const rig = await open();
    await rig.deliver(
      helloMsg({
        version: '0.7.0',
        session: {
          ...summary(),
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
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
        },
        allowed: serverAllowed(3, alreadyRunning),
      }),
      event(state),
      { type: 'synced', run_id: '1', last_seq: null },
    );
    return rig;
  }

  describe('a variable', () => {
    const named = 'Engine.engine.offset';

    it('writes without a subscription, and resolves when the write is applied', async () => {
      const rig = await withVariable();
      const variable = rig.front.variable(named);
      let writing = false;
      const done = variable.write(50).then(() => (writing = true));
      const request = rig.http.expectOne('api/write');
      expect(request.request.body).toMatchObject({ writes: { Engine: { 'engine.offset': 50 } } });
      expect(variable.get().writing).toBe(true);
      request.flush({ run_id: '1', operation: 4 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 4,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 200, late: false, reason: null } },
      });
      await done;
      expect(writing).toBe(true);
      expect(variable.get()).toMatchObject({
        writing: false,
        problem: null,
        unit: 'rpm',
        can_write: true,
        why: null,
        info: {
          name: 'engine.offset',
          type: 'real',
          role: 'input',
          writable: true,
          builtin: false,
          unit: 'rpm',
        },
      });
    });

    it('exposes VariableInfo on VariableView.info (including enum/description) and null when missing', async () => {
      const rig = await open();
      const missing = rig.front.variable('Gearbox.gear.mode');
      expect(missing.get().info).toBeNull();

      await rig.deliver(
        helloMsg({
          version: '0.7.0',
          session: {
            ...summary(),
            variables: {
              state: 'ready',
              reason: null,
              initial: { state: 'ready' },
              peers: [
                {
                  name: 'Gearbox',
                  connected: true,
                  step0_eligible: true,
                  incarnation: 'inc-Gearbox',
                  connection_id: 1,
                  variables: [
                    {
                      name: 'gear.mode',
                      type: 'enum',
                      role: 'input',
                      writable: true,
                      builtin: false,
                      unit: '',
                      min: null,
                      max: null,
                      step: null,
                      description: 'Selected drive mode',
                      enum: [
                        { name: 'PARK', value: 0 },
                        { name: 'DRIVE', value: 1 },
                      ],
                      availability: 'active',
                    },
                  ],
                },
              ],
              peers_omitted: 0,
              variables_omitted: 0,
              operations: [],
              operations_from_seq: 0,
              operations_open_omitted: 0,
            },
          },
          allowed: serverAllowed(3, alreadyRunning),
        }),
        event(stateEvent(1)),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const view = missing.get();
      expect(view.info).toEqual({
        name: 'gear.mode',
        type: 'enum',
        role: 'input',
        writable: true,
        builtin: false,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: 'Selected drive mode',
        enum: [
          { name: 'PARK', value: 0 },
          { name: 'DRIVE', value: 1 },
        ],
      });
    });

    it('shows the availability beside the other conditions and leaves them alone', async () => {
      const rig = await withVariable();
      const variable = rig.front.variable(named);
      const before = variable.get();
      expect(before.availability).toBe('active');
      await rig.deliver({
        type: 'availability',
        run_id: '1',
        peers: { Engine: { 'engine.offset': 'inactive' } },
      });
      const after = variable.get();
      expect(after.availability).toBe('inactive');
      expect({ ...after, availability: 'active' }).toEqual(before);
    });

    it("says why a variable cannot be written in the launcher's words, and follows the launcher when it changes", async () => {
      const playing =
        'this run plays a scenario, and until it ends only the scenario writes variables';
      const rig = await withVariable(
        stateEvent(1, { scenario: true }, { write: refusal('scenario-running', playing) }),
      );
      const variable = rig.front.variable(named);
      expect(variable.get()).toMatchObject({
        can_write: false,
        why: { code: 'scenario-running', message: playing },
        block: 'launcher',
      });
      // A launcher that takes the write during a scenario: nothing in the client says otherwise
      await rig.deliver(event(stateEvent(2, { scenario: true })));
      expect(variable.get()).toMatchObject({ can_write: true, why: null, block: null });
    });

    it("shows a refused write in the view and rejects with the server's code", async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          version: '0.7.0',
          session: {
            ...summary(),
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
                  variables: [],
                },
              ],
              peers_omitted: 0,
              variables_omitted: 0,
              operations: [],
              operations_from_seq: 0,
              operations_open_omitted: 0,
            },
          },
          allowed: serverAllowed(3, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: null },
      );
      const variable = rig.front.variable({ peer: 'Engine', name: 'engine.offset' });
      const write = variable.write(1).catch((e: unknown) => e as ActionError);
      await rig.turn();
      const requests = rig.http.requests.filter((r) => r.request.path === 'api/write');
      if (requests.length > 0) {
        requests[0].flush(
          {
            error: {
              code: 'not-writable',
              message: 'engine.offset cannot be written',
              detail: null,
            },
          },
          { status: 409, statusText: 'Conflict' },
        );
      }
      const error = await write;
      expect(error).toBeInstanceOf(ActionError);
      expect((error as ActionError).outcome).toBe('refused');
      expect(variable.get().problem?.code).toBe((error as ActionError).code);
    });

    it('cuts the name at the first dot, and refuses a name without one', () => {
      return open().then((rig) => {
        expect(() => rig.front.variable('Engine')).toThrow(/ECU.variable/);
        expect(rig.front.variable(named)).toBe(
          rig.front.variable({ peer: 'Engine', name: 'engine.offset' }),
        );
      });
    });

    it('gives the same view object while nothing changed, with and without a subscription', async () => {
      const rig = await open();
      const variable = rig.front.variable(named);
      expect(variable.get()).toBe(variable.get());
      const stop = variable.subscribe(() => undefined);
      await rig.turn();
      expect(variable.get()).toBe(variable.get());
      stop();
      stop();
      expect(variable.get().value).toBeNull();
    });

    it('forwards optional keepalive on variable.write() without changing the request body', async () => {
      const rig = await running();
      await rig.deliver({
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
      });
      const variable = rig.front.variable(named);
      const release = variable.write(0, { keepalive: true });
      const sent = rig.http.expectOne('api/write');
      expect(sent.request.keepalive).toBe(true);
      expect(sent.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 0 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      });
      sent.flush({ run_id: '1', operation: 7 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 7,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 500, late: false, reason: null } },
      });
      await expect(release).resolves.toEqual({
        run_id: '1',
        seq: 7,
        peer: 'Engine',
        name: 'engine.offset',
        value: 0,
        applied_at_ms: 500,
        late: false,
      });
    });

    it('supports enqueue() -> applied(), competing scheduled writes keeping writing === true, option validation, and AbortSignal', async () => {
      const rig = await withVariable();
      const variable = rig.front.variable(named);

      // Unknown option keys and invalid timeoutMs are refused immediately with ActionError
      await expect(
        variable.enqueue(10, { onAccepted: () => undefined } as never),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      await expect(variable.write(10, { timeoutMs: Infinity })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      rig.http.expectNone('api/write');

      // Competing scheduled writes (atMs: 50 and atMs: 100): HTTP admission is serialized per key,
      // then both remain queued concurrently and writing stays true until BOTH settle!
      const q1Promise = variable.enqueue(25, { atMs: 50 });
      const q2Promise = variable.enqueue(75, { atMs: 100 });
      expect(variable.get().writing).toBe(true);
      const req1 = rig.http.expectOne('api/write');
      expect(req1.request.body).toMatchObject({
        at_ms: 50,
        writes: { Engine: { 'engine.offset': 25 } },
      });
      req1.flush({ run_id: '1', operation: 10 });
      const req2 = rig.http.expectOne('api/write');
      expect(req2.request.body).toMatchObject({
        at_ms: 100,
        writes: { Engine: { 'engine.offset': 75 } },
      });
      req2.flush({ run_id: '1', operation: 11 });
      const [q1, q2] = await Promise.all([q1Promise, q2Promise]);
      expect(q1).toMatchObject({
        run_id: '1',
        seq: 10,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
      });
      expect(q2).toMatchObject({
        run_id: '1',
        seq: 11,
        peer: 'Engine',
        name: 'engine.offset',
        value: 75,
      });

      await expect(q1.applied({ bogus: 1 } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });

      const a1 = q1.applied();
      const a2 = q2.applied();
      expect(variable.get().writing).toBe(true);

      // First write settles at 50 ms: writing MUST remain true because operation 11 is still active!
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 10,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 50, late: false, reason: null } },
      });
      await expect(a1).resolves.toEqual({
        run_id: '1',
        seq: 10,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
        applied_at_ms: 50,
        late: false,
      });
      expect(variable.get().writing).toBe(true);

      // Second write settles at 100 ms: now writing clears to false!
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 11,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 100, late: true, reason: null } },
      });
      await expect(a2).resolves.toEqual({
        run_id: '1',
        seq: 11,
        peer: 'Engine',
        name: 'engine.offset',
        value: 75,
        applied_at_ms: 100,
        late: true,
      });
      expect(variable.get().writing).toBe(false);

      // enqueue() without calling applied() still clears writing once the operation settles
      const q3Promise = variable.enqueue(90, { atMs: 150 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 12 });
      await q3Promise;
      expect(variable.get().writing).toBe(true);
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 12,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 150, late: false, reason: null } },
      });
      expect(variable.get().writing).toBe(false);

      // Immediate terminal failure on enqueue() rejects with specific code & outcome
      const q4Promise = variable.enqueue(99, { atMs: 10 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 13,
        state: 'late',
        done: true,
        peers: {
          Engine: { state: 'late', applied_at_ms: null, late: false, reason: 'past 10 ms' },
        },
      });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 13 });
      await expect(q4Promise).rejects.toMatchObject({ code: 'late', outcome: 'refused' });
      expect(variable.get()).toMatchObject({ writing: false, problem: { code: 'late' } });

      // AbortSignal while link === 'connecting' before sync completes
      const connectingRig = await open();
      const abortSync = new AbortController();
      const pendingSyncWrite = connectingRig.front
        .variable(named)
        .enqueue(15, { signal: abortSync.signal });
      abortSync.abort();
      await expect(pendingSyncWrite).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
      connectingRig.http.expectNone('api/write');
    });

    it('validates FrontWriteOptions strictly, preserves writing across partial applied() aborts, clears problem on applied/slider success, and isolates run switches & server restarts', async () => {
      const rig = await withVariable();
      const variable = rig.front.variable(named);

      // 1) Strict runtime validation of atMs, late, keepalive, and signal (refused with 0 HTTP requests)
      for (const badOpts of [
        { atMs: Number.NaN },
        { atMs: Number.POSITIVE_INFINITY },
        { atMs: -1 },
        { late: 'bad' as unknown as 'reject' },
        { keepalive: 'yes' as unknown as boolean },
        { signal: {} as unknown as AbortSignal },
      ]) {
        await expect(variable.enqueue(99, badOpts)).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
      }
      rig.http.expectNone('api/write');

      // 2) Double applied() with independent AbortSignals: aborting 1st keeps writing=true until ON_SETTLED,
      //    and settling as 'applied' clears problem back to null!
      const qDoubleP = variable.enqueue(42, { atMs: 100 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 20 });
      const qDouble = await qDoubleP;
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = qDouble.applied({ signal: ac1.signal });
      const p2 = qDouble.applied({ signal: ac2.signal });
      ac1.abort();
      await expect(p1).rejects.toMatchObject({ code: 'aborted', outcome: 'unknown' });
      expect(variable.get().writing).toBe(true);
      expect(variable.get().problem?.code).toBe('aborted');

      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 20,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 100, late: false, reason: null } },
      });
      await expect(p2).resolves.toMatchObject({ seq: 20, applied_at_ms: 100 });
      expect(variable.get()).toMatchObject({ writing: false, problem: null });

      // 3) Competing enqueued writes + VariableBinder slider write clear stale problem on subsequent applied
      const wFailP = variable.enqueue(10, { atMs: 50 });
      const wPassP = variable.enqueue(20, { atMs: 150 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 21 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 22 });
      const [wFail, wPass] = await Promise.all([wFailP, wPassP]);
      const failWait = wFail.applied().catch((e: unknown) => e);
      const passWait = wPass.applied();
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 21,
        state: 'late',
        done: true,
        peers: { Engine: { state: 'late', applied_at_ms: null, late: false, reason: 'missed' } },
      });
      expect(await failWait).toMatchObject({ code: 'late', outcome: 'refused' });
      expect(variable.get()).toMatchObject({ writing: true, problem: { code: 'late' } });

      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 22,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 150, late: false, reason: null } },
      });
      await expect(passWait).resolves.toMatchObject({ seq: 22, applied_at_ms: 150 });
      expect(variable.get()).toMatchObject({ writing: false, problem: null });

      // Slider write via VariableBinder after a FrontVariable failure also clears stale problem
      const wFail2P = variable.enqueue(11, { atMs: 10 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 23 });
      const wFail2 = await wFail2P;
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 23,
        state: 'rejected',
        done: true,
        peers: {
          Engine: {
            state: 'rejected',
            applied_at_ms: null,
            late: false,
            reason: 'no',
            applied_writes: 0,
          },
        },
      });
      await expect(wFail2.applied()).rejects.toMatchObject({
        code: 'rejected',
        outcome: 'refused',
      });
      expect(variable.get().problem?.code).toBe('rejected');

      const binder = getLowClient(rig.front).variables.bind({
        peer: 'Engine',
        name: 'engine.offset',
      });
      binder.write(33);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 24 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 24,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 200, late: false, reason: null } },
      });
      expect(variable.get().problem).toBeNull();
      binder.close();

      // 4) Run 1 -> Run 2 switch: in-flight Run 1 write rejection and Run 1 problem never leak into Run 2!
      const wOpenRun1P = variable.enqueue(88, { atMs: 500 });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 25 });
      const wOpenRun1 = await wOpenRun1P;
      const run1Applied = wOpenRun1.applied().catch((e: unknown) => e);

      await rig.deliver(
        { type: 'session', session: summary({}, 2) },
        {
          type: 'variables',
          run_id: '2',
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
        event(stateEvent(1), '2'),
      );
      expect(await run1Applied).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      expect(variable.get()).toMatchObject({ writing: false, problem: null });

      // 5) Server restart 409 session-changed when online, and unconditional 0-HTTP offline refusal after WS drop
      const onlineStaleWrite = variable.write(76);
      const onlineStaleReq = rig.http.expectOne('api/write');
      expect(onlineStaleReq.request.body).toEqual({
        run_id: '2',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 76 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      });
      onlineStaleReq.flush(
        {
          error: {
            code: 'session-changed',
            message: 'the server instance has changed',
            detail: null,
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(onlineStaleWrite).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });

      rig.socket.fail();
      await rig.turn();
      await expect(variable.write(77)).rejects.toMatchObject({
        code: 'offline',
        outcome: 'refused',
      });
      rig.http.expectNone('api/write');
    });

    it('exposes WriteStatus queued.value while paused and supports front.enqueueVariables / front.writeVariables with ActionError', async () => {
      const rig = await running(pausedState(1));
      await rig.deliver({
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
                  availability: 'active',
                  unit: 'rpm',
                  min: null,
                  max: null,
                  step: null,
                  description: '',
                  enum: null,
                },
                {
                  name: 'ecu.bus.CAN1.connected',
                  type: 'bool',
                  role: 'input',
                  writable: true,
                  availability: 'active',
                  unit: '',
                  min: null,
                  max: null,
                  step: null,
                  description: '',
                  enum: null,
                },
                {
                  name: 'ecu.bus.CAN1.tx',
                  type: 'bool',
                  role: 'input',
                  writable: true,
                  availability: 'active',
                  unit: '',
                  min: null,
                  max: null,
                  step: null,
                  description: '',
                  enum: null,
                },
                {
                  name: 'ecu.bus.CAN1.rx',
                  type: 'bool',
                  role: 'input',
                  writable: true,
                  availability: 'active',
                  unit: '',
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
      });

      // 1. Paused single-variable enqueue exposes write_status = { kind: 'queued', seq, value } until stepped
      const offset = rig.front.variable('Engine.engine.offset');
      const seenStatuses: unknown[] = [];
      const unsub = offset.subscribe((v) => seenStatuses.push(v.write_status));
      const qSingleP = offset.enqueue(42.5);
      expect(offset.get().write_status).toMatchObject({ kind: 'sending' });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 31 });
      const qSingle = await qSingleP;
      expect(qSingle.seq).toBe(31);
      expect(offset.get().write_status).toEqual({ kind: 'queued', seq: 31, value: 42.5 });

      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 31,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 510, late: false, reason: null } },
      });
      await expect(qSingle.applied()).resolves.toMatchObject({
        seq: 31,
        applied_at_ms: 510,
        value: 42.5,
      });
      expect(offset.get().write_status).toMatchObject({ kind: 'applied', at_ms: 510 });
      expect(seenStatuses).toContainEqual({ kind: 'queued', seq: 31, value: 42.5 });
      unsub();

      // 2. front.enqueueVariables & front.writeVariables accept flat 'Peer.var' keys and reject nested objects (PR3c)
      const rxVar = rig.front.variable('Engine.ecu.bus.CAN1.rx');
      const batchQPromise = rig.front.enqueueVariables({
        'Engine.ecu.bus.CAN1.connected': true,
        'Engine.ecu.bus.CAN1.tx': true,
        'Engine.ecu.bus.CAN1.rx': false,
        'Engine.engine.offset': 90,
      });
      const batchReq = rig.http.expectOne('api/write');
      expect(batchReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: {
          Engine: {
            'ecu.bus.CAN1.connected': true,
            'ecu.bus.CAN1.tx': true,
            'ecu.bus.CAN1.rx': false,
            'engine.offset': 90,
          },
        },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      });
      batchReq.flush({ run_id: '1', operation: 32 });
      const batchQueued = await batchQPromise;
      expect(batchQueued).toMatchObject({ run_id: '1', seq: 32 });
      expect(rxVar.get().write_status).toEqual({ kind: 'queued', seq: 32, value: false });
      expect(offset.get().write_status).toEqual({ kind: 'queued', seq: 32, value: 90 });

      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 32,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 520, late: false, reason: null } },
      });
      const opView = await batchQueued.applied();
      expect(opView.state).toBe('applied');
      expect(rxVar.get().write_status).toMatchObject({ kind: 'applied', at_ms: 520 });

      // 3. writeVariables resolves once applied (allowPausedWait while paused) and maps validation + server refusals to ActionError without polluting status.problem
      const writeAllP = rig.front.writeVariables(
        { 'Engine.engine.offset': 100 },
        { allowPausedWait: true },
      );
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 33 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 33,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 530, late: false, reason: null } },
      });
      await expect(writeAllP).resolves.toMatchObject({ seq: 33, state: 'applied' });

      await expect(rig.front.enqueueVariables({})).rejects.toEqual(
        expect.objectContaining({
          name: 'ActionError',
          code: 'invalid-argument',
          outcome: 'refused',
        }),
      );
      await expect(
        rig.front.enqueueVariables({ Engine: { 'engine.offset': 1 } } as unknown as Record<
          string,
          number
        >),
      ).rejects.toEqual(
        expect.objectContaining({
          name: 'ActionError',
          code: 'invalid-argument',
          outcome: 'refused',
        }),
      );

      const refusedP = rig.front.writeVariables(
        { 'Engine.engine.offset': 5 },
        { allowPausedWait: true },
      );
      rig.http.expectOne('api/write').flush(
        {
          error: { code: 'scenario-owns-writes', message: 'scenario owns writes', detail: null },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(refusedP).rejects.toEqual(
        expect.objectContaining({
          name: 'ActionError',
          code: 'scenario-owns-writes',
          outcome: 'refused',
        }),
      );
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('never shadows subsequent FrontVariable / enqueueVariables writes behind a settled VariableBinder status, and yields back on a newer binder edit', async () => {
      const rig = await withVariable(pausedState(1));

      const binding = getLowClient(rig.front).variables.bind(
        { peer: 'Engine', name: 'engine.offset' },
        { visible: true },
      );
      const variable = rig.front.variable('Engine.engine.offset');

      // 1. Settle a VariableBinder write first so bound.writeStatus stays { kind: 'applied', at_ms: 200 }
      binding.write(10);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 40 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 40,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 200, late: false, reason: null } },
      });
      expect(binding.state.get().writeStatus).toMatchObject({ kind: 'applied', at_ms: 200 });
      expect(variable.get().write_status).toMatchObject({ kind: 'applied', at_ms: 200 });

      // 2. Subsequent front.variable().enqueue() must override the stale binder status through sending -> queued -> applied
      const q1P = variable.enqueue(25);
      expect(variable.get().write_status).toMatchObject({ kind: 'sending' });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 41 });
      const q1 = await q1P;
      expect(variable.get().write_status).toEqual({ kind: 'queued', seq: 41, value: 25 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 41,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 310, late: false, reason: null } },
      });
      await q1.applied();
      expect(variable.get().write_status).toMatchObject({ kind: 'applied', at_ms: 310 });

      // 3. Subsequent front.enqueueVariables() failure also overrides the stale binder status
      const q2P = rig.front.enqueueVariables({ 'Engine.engine.offset': 50 });
      expect(variable.get().write_status).toMatchObject({ kind: 'sending' });
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 42 });
      const q2 = await q2P;
      expect(variable.get().write_status).toEqual({ kind: 'queued', seq: 42, value: 50 });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 42,
        state: 'late',
        done: true,
        peers: {
          Engine: { state: 'late', applied_at_ms: null, late: true, reason: 'missed step' },
        },
      });
      await expect(q2.applied()).rejects.toMatchObject({ code: 'late', outcome: 'refused' });
      expect(variable.get().write_status).toMatchObject({
        kind: 'failed',
        code: 'late',
        message: 'missed step',
      });
      expect(variable.get().problem).toEqual({ code: 'late', message: 'missed step' });

      // 4. A newer VariableBinder transition clears the FrontVariable override and takes precedence again
      binding.write(75);
      expect(variable.get().write_status).toMatchObject({ kind: 'sending' });
      expect(variable.get().problem).toBeNull();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 43 });
      await rig.turn();
      expect(variable.get().write_status).toEqual({ kind: 'queued', seq: 43, value: 75 });
      binding.close();
    });

    it('resets WriteStatus and problem to idle across server restarts that reuse the same run_id', async () => {
      const rig = await withVariable(pausedState(1));

      const variable = rig.front.variable('Engine.engine.offset');
      const unsub = variable.subscribe(() => undefined);

      // 1. Fail a write with HTTP timeout (`no-answer`) on instance 'x', run_id '1'
      const timedOutWrite = variable.write(15, { allowPausedWait: true }).catch((e: unknown) => e);
      rig.http.expectOne('api/write').fail(HttpError.noAnswer('POST', 'api/write', 10_000));
      await expect(timedOutWrite).resolves.toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      expect(variable.get().write_status.kind).toBe('no-answer');
      expect(variable.get().problem?.code).toBe('no-answer');

      // 2. Also enqueue an in-flight write on instance 'x', run_id '1'
      const interruptedWrite = variable
        .write(25, { allowPausedWait: true })
        .catch((e: unknown) => e);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 50 });
      await rig.turn();
      expect(variable.get().write_status).toEqual({ kind: 'queued', seq: 50, value: 25 });

      // 3. Server restarts as instance 'y' with the SAME run_id '1'
      await rig.deliver(
        helloMsg({
          version: '0.7.0',
          instance: 'y',
          session: {
            ...summary(),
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
              ],
              peers_omitted: 0,
              variables_omitted: 0,
              operations: [],
              operations_from_seq: 0,
              operations_open_omitted: 0,
            },
          },
          allowed: serverAllowed(3, alreadyRunning),
        }),
        event(pausedState(1)),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      await expect(interruptedWrite).resolves.toMatchObject({
        code: 'no-answer',
        outcome: 'unknown',
      });
      expect(variable.get()).toMatchObject({
        writing: false,
        problem: null,
        write_status: { kind: 'idle' },
      });
      unsub();
    });

    it('noteReasonOf maps every ValueCondition to a stable Reason code and matches noteOf()', () => {
      const reading = { value: 1, sampleMs: 10, simMs: 10, paused: false };
      expect(noteReasonOf({ kind: 'live', reading })).toBeNull();
      expect(noteOf({ kind: 'live', reading })).toBeNull();

      const cases: [ValueCondition, string][] = [
        [{ kind: 'paused', reading: { ...reading, paused: true } }, 'paused'],
        [{ kind: 'waiting' }, 'waiting'],
        [{ kind: 'missing' }, 'missing'],
        [{ kind: 'ended', reading }, 'ended'],
        [{ kind: 'unavailable', status: 'unknown' }, 'unavailable'],
        [{ kind: 'stale', reading, why: 'connection' }, 'stale-connection'],
        [{ kind: 'stale', reading, why: 'reconnecting' }, 'stale-reconnecting'],
        [{ kind: 'stale', reading, why: 'peer' }, 'stale-peer'],
        [{ kind: 'stale', reading, why: 'reading' }, 'stale-reading'],
      ];
      for (const [condition, code] of cases) {
        const reason = noteReasonOf(condition);
        expect(reason).not.toBeNull();
        expect(reason!.code).toBe(code);
        expect(reason!.message.length).toBeGreaterThan(0);
        expect(noteOf(condition)).toBe(reason!.message);
      }
    });

    it('matches paused stop point P=(paused_at_ns, time_epoch, holding), preserves low-rate ECU invariance, and handles out-of-order state arrival', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: {
            ...summary({}, '1'),
            variables: makeVariablesSummary([
              {
                name: 'Engine',
                connected: true,
                variables: [makeVarDef('rpm'), makeVarDef('slow_temp')],
              },
            ]),
          },
          allowed: serverAllowed(1, alreadyRunning),
        }),
        event(
          stateEvent(1, {
            paused: true,
            paused_at_ms: 100,
            paused_at_ns: 100_000_000,
            time_epoch: 1,
            holding: false,
          }),
        ),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const rpm = rig.front.variable('Engine.rpm');
      const slowTemp = rig.front.variable('Engine.slow_temp');
      const stopRpm = rpm.subscribe(() => undefined);
      const stopTemp = slowTemp.subscribe(() => undefined);
      await rig.turn();

      // Unread key reports waiting while paused at P1.
      expect(rpm.get().condition.kind).toBe('waiting');
      expect(rpm.get().stale).toBe(false);

      // Frame matching P1 transitions rpm to paused; low-rate ECU slow_temp with older sample_ns
      // (20 ms < 100 ms) is STILL paused (never marked stale solely for older sample_ns).
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 100,
        sim_ns: 100_000_000,
        time_epoch: 1,
        paused: true,
        holding: false,
        peers: {
          Engine: {
            sample_ms: 20,
            sample_ns: 20_000_000,
            sample_seq: 2,
            values: { rpm: 1500, slow_temp: 70 },
          },
        },
      });
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().stale).toBe(false);
      expect(slowTemp.get().condition.kind).toBe('paused');
      expect(slowTemp.get().stale).toBe(false);

      // Advance stop point P1 (100ms, epoch 1) -> P2 (200ms, epoch 2): cached P1 readings become stale.
      await rig.deliver(
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 200,
            paused_at_ns: 200_000_000,
            time_epoch: 2,
            holding: false,
          }),
        ),
      );
      expect(rpm.get().condition.kind).toBe('stale');
      expect(rpm.get().stale).toBe(true);
      expect(slowTemp.get().condition.kind).toBe('stale');
      expect(slowTemp.get().stale).toBe(true);

      // Never construct stop point from display sim_ms: a frame lacking sim_ns cannot satisfy P2.
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 200,
        sim_ns: null,
        time_epoch: 2,
        paused: true,
        holding: false,
        peers: { Engine: { sample_ms: 200, values: { rpm: 1550 } } },
      });
      expect(rpm.get().condition.kind).toBe('stale');
      expect(rpm.get().stale).toBe(true);

      expect(rpm.get().value).toBe(1550);
      expect(rpm.get().problem).toBeNull();
      expect(rpm.get().note).toContain('waiting for a value');
      expect(rpm.get().note).not.toContain('failing');

      // Matching P2 frame clears stale back to paused (even with older low-rate sample_ns).
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 200,
        sim_ns: 200_000_000,
        time_epoch: 2,
        paused: true,
        holding: false,
        peers: {
          Engine: {
            sample_ms: 100,
            sample_ns: 100_000_000,
            sample_seq: 3,
            values: { rpm: 1600, slow_temp: 71 },
          },
        },
      });
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().stale).toBe(false);
      expect(rpm.get().value).toBe(1600);
      expect(slowTemp.get().condition.kind).toBe('paused');
      expect(slowTemp.get().stale).toBe(false);

      // Same paused_at_ns (200ms) with NEW time_epoch=3 marks reading stale until epoch 3 arrives,
      // even when value and sample_ms are identical.
      await rig.deliver(
        event(
          stateEvent(3, {
            paused: true,
            paused_at_ms: 200,
            paused_at_ns: 200_000_000,
            time_epoch: 3,
            holding: false,
          }),
        ),
      );
      expect(rpm.get().condition.kind).toBe('stale');
      expect(rpm.get().stale).toBe(true);

      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 200,
        sim_ns: 200_000_000,
        time_epoch: 3,
        paused: true,
        holding: false,
        peers: { Engine: { sample_ms: 100, sample_ns: 100_000_000, values: { rpm: 1600 } } },
      });
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().stale).toBe(false);

      // Out-of-order: values for P4 (300ms, epoch 4) arrive BEFORE state(P4).
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 300,
        sim_ns: 300_000_000,
        time_epoch: 4,
        paused: true,
        holding: false,
        peers: { Engine: { sample_ms: 300, sample_ns: 300_000_000, values: { rpm: 1700 } } },
      });
      // Still paused at P3 in state -> P4 reading does not match P3 yet.
      expect(rpm.get().condition.kind).toBe('stale');
      expect(rpm.get().stale).toBe(true);

      expect(rpm.get().note).toContain('waiting for a value');

      // State(P4) arrives after values(P4) -> re-evaluates stored (simNs, timeEpoch, holding) -> paused!
      await rig.deliver(
        event(
          stateEvent(4, {
            paused: true,
            paused_at_ms: 300,
            paused_at_ns: 300_000_000,
            time_epoch: 4,
            holding: false,
          }),
        ),
      );
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().stale).toBe(false);
      expect(rpm.get().value).toBe(1700);

      // holding: true frame or state never reports paused.
      await rig.deliver(
        event(
          stateEvent(5, {
            paused: true,
            paused_at_ms: 300,
            paused_at_ns: 300_000_000,
            time_epoch: 5,
            holding: true,
          }),
        ),
      );
      expect(rpm.get().condition.kind).toBe('stale');
      expect(rpm.get().stale).toBe(true);

      expect(rpm.get().note).toContain('waiting for a value');

      // Exact >2^53 bigint comparison via parseProtocolJson sidecar + WatchRegistry + valueCondition:
      // 1ns mismatch (9007199254740992n vs 9007199254740993n) is stale; exact 9007199254740993n is paused.
      const bigReg = new WatchRegistry({
        send: () => true,
        onError: (e) => {
          throw e;
        },
        limits: () => ({}),
        defaultWatchPeriodMs: 100,
        clearProblem: () => undefined,
      });
      const bigWatch = bigReg.watch([{ peer: 'Engine', name: 'rpm' }]);
      await rig.turn();

      const stopPointBig = {
        paused: true,
        pausedAtNs: 9007199254740993n,
        timeEpoch: 6,
        holding: false,
      };
      const touchedBig = new Set<string>();
      const offByOneMsg = parseProtocolJson(
        '{"type":"values","watch_id":1,"run_id":"1","sim_ms":9007199,"sim_ns":9007199254740992,"time_epoch":6,"paused":true,"holding":false,"peers":{"Engine":{"sample_ms":9007199,"sample_ns":9007199254740992,"sample_seq":9007199254740995,"values":{"rpm":1800}}}}',
      ) as Record<string, unknown>;
      bigReg.takeValues(offByOneMsg, touchedBig, () => undefined);
      const offByOneReading = bigWatch.value({ peer: 'Engine', name: 'rpm' });
      expect(offByOneReading?.simNs).toBe(9007199254740992n);
      expect(offByOneReading?.sampleNs).toBe(9007199254740992n);
      expect(offByOneReading?.sampleSeq).toBe(9007199254740995n);
      expect(
        valueCondition({
          status: 'ready',
          known: true,
          reading: offByOneReading,
          connected: true,
          peerConnected: true,
          pauseStopPoint: stopPointBig,
        }).kind,
      ).toBe('stale');

      const exactMsg = parseProtocolJson(
        '{"type":"values","watch_id":1,"run_id":"1","sim_ms":9007199,"sim_ns":9007199254740993,"time_epoch":6,"paused":true,"holding":false,"peers":{"Engine":{"sample_ms":9007199,"sample_ns":9007199254740993,"sample_seq":9007199254740996,"values":{"rpm":1801}}}}',
      ) as Record<string, unknown>;
      bigReg.takeValues(exactMsg, touchedBig, () => undefined);
      const exactReading = bigWatch.value({ peer: 'Engine', name: 'rpm' });
      expect(exactReading).toMatchObject({
        value: 1801,
        simNs: 9007199254740993n,
        timeEpoch: 6,
        holding: false,
        sampleNs: 9007199254740993n,
        sampleSeq: 9007199254740996n,
      });
      expect(
        valueCondition({
          status: 'ready',
          known: true,
          reading: exactReading,
          connected: true,
          peerConnected: true,
          pauseStopPoint: stopPointBig,
        }).kind,
      ).toBe('paused');
      bigWatch.close();

      stopRpm();
      stopTemp();
    });
  });

  describe('reconnect target-T binding, waitWriteSync abort cleanup, and post-tracker close guard', () => {
    type WritePathKind =
      'variable.enqueue' | 'variable.write' | 'enqueueVariables' | 'writeVariables';

    const ALL_WRITE_PATHS: readonly WritePathKind[] = [
      'variable.enqueue',
      'variable.write',
      'enqueueVariables',
      'writeVariables',
    ];

    const rpmVars = () =>
      makeVariablesSummary([
        { name: 'Engine', connected: true, variables: [makeVarDef('rpm', { unit: 'rpm' })] },
      ]);

    function invokeWrite(
      front: Front,
      kind: WritePathKind,
      value: number,
      options?: { signal?: AbortSignal },
    ): Promise<unknown> {
      switch (kind) {
        case 'variable.enqueue':
          return front.variable('Engine.rpm').enqueue(value, options);
        case 'variable.write':
          return front.variable('Engine.rpm').write(value, options);
        case 'enqueueVariables':
          return front.enqueueVariables({ 'Engine.rpm': value }, options);
        case 'writeVariables':
          return front.writeVariables({ 'Engine.rpm': value }, options);
      }
    }

    async function setupSpiedClient(options: { initialSync?: boolean } = {}) {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let writeSends = 0;
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/write') writeSends += 1;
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

      if (options.initialSync !== false) {
        socket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: rpmVars() },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);
        expect(front.status.get().link).toBe('online');
        expect(getLowClient(front).session.currentTarget()).toEqual({
          instance: 'x',
          run_id: 'x-1',
        });
      }

      return {
        front,
        http,
        fake,
        socket,
        getWriteSends: () => writeSends,
      };
    }

    async function reconnectUnsyncedOnRunA() {
      const ctx = await setupSpiedClient({ initialSync: true });
      ctx.socket.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(500);
      const newSocket = ctx.fake.last();
      expect(newSocket).not.toBe(ctx.socket);
      newSocket.open();

      // Reconnect delivers hello(x, x-1) WITHOUT synced yet -> still connecting, target is (x, x-1)
      newSocket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'x',
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: rpmVars() },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(ctx.front.status.get().link).toBe('connecting');
      expect(getLowClient(ctx.front).session.currentTarget()).toEqual({
        instance: 'x',
        run_id: 'x-1',
      });

      return { ...ctx, newSocket };
    }

    it.each(ALL_WRITE_PATHS)(
      'V1 (%s): write queued during unsynced reconnect on Run A rejects session-changed/refused with 0 sends when session switches to Run B',
      async (kind) => {
        const ctx = await reconnectUnsyncedOnRunA();
        const v = ctx.front.variable('Engine.rpm');
        const p = invokeWrite(ctx.front, kind, 500).catch((e: unknown) => e);
        expect(ctx.getWriteSends()).toBe(0);

        // Session switches to Run B (x, x-2) + variables + synced(x-2)
        ctx.newSocket.send({
          type: 'session',
          stream_seq: 2,
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-2'), variables: rpmVars() },
        });
        ctx.newSocket.send({
          type: 'variables',
          stream_seq: 3,
          run_id: 'x-2',
          variables: rpmVars(),
        });
        ctx.newSocket.send({ type: 'synced', stream_seq: 4, run_id: 'x-2', last_seq: 3 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getWriteSends()).toBe(0);
        ctx.http.expectNone('api/write');
        expect(ctx.front.status.get().problem).toBeNull();
        expect(v.get().problem).toBeNull();
        ctx.front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'V2 (%s): stale Run-A write rejects session-changed/refused while legitimate Run-B write invoked after session(x-2) sends 1 POST api/write and resolves',
      async (kind) => {
        const ctx = await reconnectUnsyncedOnRunA();
        const v = ctx.front.variable('Engine.rpm');

        // Stale write targeting Run A while unsynced on hello(x, x-1)
        const staleP = invokeWrite(ctx.front, kind, 500).catch((e: unknown) => e);
        expect(ctx.getWriteSends()).toBe(0);

        // Server delivers session(x-2) BEFORE synced -> still connecting, target is now (x, x-2)
        ctx.newSocket.send({
          type: 'session',
          stream_seq: 2,
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-2'), variables: rpmVars() },
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(ctx.front.status.get().link).toBe('connecting');
        expect(getLowClient(ctx.front).session.currentTarget()).toEqual({
          instance: 'x',
          run_id: 'x-2',
        });

        // Legitimate write targeting Run B invoked after observing session(x-2)
        const freshP = invokeWrite(ctx.front, kind, 600);
        expect(ctx.getWriteSends()).toBe(0);

        // Now variables + synced(x-2) arrive
        ctx.newSocket.send({
          type: 'variables',
          stream_seq: 3,
          run_id: 'x-2',
          variables: rpmVars(),
        });
        ctx.newSocket.send({ type: 'synced', stream_seq: 4, run_id: 'x-2', last_seq: 3 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await staleP).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getWriteSends()).toBe(1);
        const req = ctx.http.expectOne('api/write');
        expect(req.request.body).toEqual({
          run_id: 'x-2',
          instance: 'x',
          writes: { Engine: { rpm: 600 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        });
        req.flush({ run_id: 'x-2', operation: 1 });

        if (kind === 'variable.write' || kind === 'writeVariables') {
          ctx.newSocket.send({
            type: 'operation',
            stream_seq: 5,
            run_id: 'x-2',
            seq: 1,
            state: 'applied',
            done: true,
            peers: { Engine: { state: 'applied', applied_at_ms: 100, late: false, reason: null } },
          });
          await vi.advanceTimersByTimeAsync(100);
        }

        await expect(freshP).resolves.toBeDefined();
        expect(ctx.front.status.get().problem).toBeNull();
        expect(v.get().problem).toBeNull();
        ctx.front.close();
      },
    );

    it('positive controls: same Run A succeeds, different instance or hello(null) refuses session-changed/refused, and initial connect proceeds onto first Run', async () => {
      // 1) Reconnect to SAME Run A ((x, x-1) -> (x, x-1)): 1 POST api/write targeting x-1, resolves
      {
        const ctx = await reconnectUnsyncedOnRunA();
        const p = ctx.front.variable('Engine.rpm').enqueue(510);
        expect(ctx.getWriteSends()).toBe(0);

        ctx.newSocket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(ctx.getWriteSends()).toBe(1);
        const req = ctx.http.expectOne('api/write');
        expect(req.request.body).toEqual({
          run_id: 'x-1',
          instance: 'x',
          writes: { Engine: { rpm: 510 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        });
        req.flush({ run_id: 'x-1', operation: 1 });
        await expect(p).resolves.toMatchObject({ run_id: 'x-1', seq: 1 });
        ctx.front.close();
      }

      // 2) Reconnect to same run_id but different instance ((x, x-1) -> (y, x-1)): 0 sends, session-changed/refused
      {
        const ctx = await setupSpiedClient({ initialSync: true });
        ctx.socket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(500);
        const newSocket = ctx.fake.last();
        newSocket.open();
        expect(ctx.front.status.get().link).toBe('connecting');

        const p = ctx.front
          .variable('Engine.rpm')
          .enqueue(520)
          .catch((e: unknown) => e);
        expect(ctx.getWriteSends()).toBe(0);

        newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'y',
            session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: rpmVars() },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        newSocket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getWriteSends()).toBe(0);
        ctx.http.expectNone('api/write');
        ctx.front.close();
      }

      // 3) Reconnect to hello(null): 0 sends, session-changed/refused
      {
        const ctx = await setupSpiedClient({ initialSync: true });
        ctx.socket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(500);
        const newSocket = ctx.fake.last();
        newSocket.open();
        expect(ctx.front.status.get().link).toBe('connecting');

        const p = ctx.front
          .variable('Engine.rpm')
          .enqueue(530)
          .catch((e: unknown) => e);
        expect(ctx.getWriteSends()).toBe(0);

        newSocket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: null,
            allowed: serverAllowed(1, startOk, notRunning),
          }),
        );
        newSocket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await vi.advanceTimersByTimeAsync(100);

        expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.getWriteSends()).toBe(0);
        ctx.http.expectNone('api/write');
        ctx.front.close();
      }

      // 4) Initial connect (entryTarget === null): write proceeds onto first Run cleanly
      {
        const ctx = await setupSpiedClient({ initialSync: false });
        expect(ctx.front.status.get().link).toBe('connecting');
        expect(getLowClient(ctx.front).session.currentTarget()).toBeNull();

        const p = ctx.front.variable('Engine.rpm').enqueue(540);
        expect(ctx.getWriteSends()).toBe(0);

        ctx.socket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: rpmVars() },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        ctx.socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(100);

        expect(ctx.getWriteSends()).toBe(1);
        const req = ctx.http.expectOne('api/write');
        expect(req.request.body).toEqual({
          run_id: 'x-1',
          instance: 'x',
          writes: { Engine: { rpm: 540 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        });
        req.flush({ run_id: 'x-1', operation: 1 });
        await expect(p).resolves.toMatchObject({ run_id: 'x-1', seq: 1 });
        ctx.front.close();
      }
    });

    it('Finding B: aborting signal while waitWriteSync is waiting in connecting rejects aborted/refused and leaks 0 timers/listeners/subscriptions', async () => {
      const ctx = await setupSpiedClient({ initialSync: false });
      const timersBefore = vi.getTimerCount();

      const ac = new AbortController();
      let activeListeners = 0;
      const listeners = new Set<EventListenerOrEventListenerObject>();
      const trackedSignal = {
        get aborted() {
          return ac.signal.aborted;
        },
        get reason() {
          return ac.signal.reason;
        },
        addEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject,
          opts?: AddEventListenerOptions,
        ) => {
          listeners.add(listener);
          activeListeners += 1;
          ac.signal.addEventListener(type, listener, opts);
        },
        removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
          if (listeners.delete(listener)) activeListeners -= 1;
          ac.signal.removeEventListener(type, listener);
        },
      } as unknown as AbortSignal;

      const p = ctx.front
        .variable('Engine.rpm')
        .enqueue(555, { signal: trackedSignal })
        .catch((e: unknown) => e);
      expect(vi.getTimerCount()).toBe(timersBefore + 1);
      expect(activeListeners).toBe(1);

      ac.abort();
      expect(await p).toMatchObject({ code: 'aborted', outcome: 'refused' });
      expect(vi.getTimerCount()).toBe(timersBefore);
      expect(activeListeners).toBe(0);
      expect(ctx.getWriteSends()).toBe(0);
      expect(ctx.front.status.get().problem).toBeNull();

      // Syncing afterwards must still emit 0 sends.
      ctx.socket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'x',
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: rpmVars() },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      ctx.socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(100);
      expect(ctx.getWriteSends()).toBe(0);
      ctx.front.close();
    });

    it.each(ALL_WRITE_PATHS)(
      'Finding C (%s): synchronous front.close() inside variable.subscribe() fired by beginWriteTracker emits 0 POST api/write sends and rejects closed/refused',
      async (kind) => {
        const ctx = await setupSpiedClient({ initialSync: true });
        const v = ctx.front.variable('Engine.rpm');
        let closedOnWriting = false;
        const unsub = v.subscribe((view) => {
          if (view.writing && !closedOnWriting) {
            closedOnWriting = true;
            ctx.front.close();
          }
        });

        await expect(invokeWrite(ctx.front, kind, 777)).rejects.toMatchObject({
          code: 'closed',
          outcome: 'refused',
        });
        expect(closedOnWriting).toBe(true);
        expect(ctx.getWriteSends()).toBe(0);
        ctx.http.expectNone('api/write');
        expect(v.get().writing).toBe(false);
        unsub();
      },
    );
  });

  describe('PR3a write intake: 4x4 matrix, Setup A, sending reentry, offline 0-HTTP, options.target, X1, and RC-06', () => {
    type WritePathKind =
      'variable.enqueue' | 'variable.write' | 'enqueueVariables' | 'writeVariables';

    const ALL_WRITE_PATHS: readonly WritePathKind[] = [
      'variable.enqueue',
      'variable.write',
      'enqueueVariables',
      'writeVariables',
    ];

    const multiVars = () =>
      makeVariablesSummary([
        { name: 'Engine', connected: true, variables: [makeVarDef('rpm', { unit: 'rpm' })] },
        { name: 'Brake', connected: true, variables: [makeVarDef('pedal', { unit: '%' })] },
      ]);

    function invokeWrite(
      front: Front,
      kind: WritePathKind,
      value: number,
      options?: Record<string, unknown>,
    ): Promise<unknown> {
      const opts = options as Parameters<Front['enqueueVariables']>[1];
      switch (kind) {
        case 'variable.enqueue':
          return front.variable('Engine.rpm').enqueue(value, opts);
        case 'variable.write':
          return front.variable('Engine.rpm').write(value, opts);
        case 'enqueueVariables':
          return front.enqueueVariables({ 'Engine.rpm': value }, opts);
        case 'writeVariables':
          return front.writeVariables({ 'Engine.rpm': value }, opts);
      }
    }

    async function setupBatchZeroClient() {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const sentBodies: Record<string, unknown>[] = [];
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/write') {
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
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(harness.app());
      const front = await connectP;
      const socket = fake.last();
      socket.open();
      socket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'x',
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: multiVars() },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(front.status.get().link).toBe('online');
      return { front, http, fake, socket, sentBodies };
    }

    async function reconnectUnsyncedA() {
      const ctx = await setupBatchZeroClient();
      ctx.socket.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(500);
      const ws2 = ctx.fake.last();
      expect(ws2).not.toBe(ctx.socket);
      ws2.open();
      ws2.send(
        helloMsg({
          stream_seq: 1,
          instance: 'x',
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: multiVars() },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.front.status.get().link).toBe('connecting');
      expect(getLowClient(ctx.front).session.currentTarget()).toEqual({
        instance: 'x',
        run_id: 'x-1',
      });
      return { ...ctx, ws2 };
    }

    it.each(ALL_WRITE_PATHS)(
      'Order 2 (%s): status(online) subscriber injecting session(B) right on synced(A) emits 0 POSTs to Run B and rejects session-changed/refused',
      async (kind) => {
        const ctx = await reconnectUnsyncedA();
        const v = ctx.front.variable('Engine.rpm');
        let injected = false;
        const stopStatus = ctx.front.status.subscribe((s) => {
          if (!injected && s.link === 'online') {
            injected = true;
            ctx.ws2.send({
              type: 'session',
              stream_seq: 3,
              session: {
                ...summary({ launcher_state: stateEvent(1) }, 'x-2'),
                variables: multiVars(),
              },
            });
            ctx.ws2.send({
              type: 'variables',
              stream_seq: 4,
              run_id: 'x-2',
              variables: multiVars(),
            });
          }
        });

        const p = invokeWrite(ctx.front, kind, 500).catch((e: unknown) => e);
        ctx.ws2.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(0);

        expect(injected).toBe(true);
        expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.sentBodies).toHaveLength(0);
        expect(v.get()).toMatchObject({
          writing: false,
          problem: null,
          write_status: { kind: 'idle' },
        });

        // Legitimate write to Run B succeeds cleanly with exact receipt
        const legitP = invokeWrite(ctx.front, kind, 600);
        const req = ctx.http.expectOne('api/write');
        expect(req.request.body).toEqual({
          run_id: 'x-2',
          instance: 'x',
          writes: { Engine: { rpm: 600 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        });
        req.flush({ run_id: 'x-2', operation: 7 });
        if (kind === 'variable.write' || kind === 'writeVariables') {
          ctx.ws2.send({
            type: 'operation',
            stream_seq: 5,
            run_id: 'x-2',
            seq: 7,
            state: 'applied',
            done: true,
            peers: { Engine: { state: 'applied', applied_at_ms: 120, late: false, reason: null } },
          });
          await vi.advanceTimersByTimeAsync(0);
        }
        const receipt = await legitP;
        expect(receipt).toMatchObject({ run_id: 'x-2', seq: 7 });
        stopStatus();
        ctx.front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'Setup A (%s): queueMicrotask delivering session(B)+close(1006) right after synced(A) emits 0 POSTs to Run B and rejects without hang',
      async (kind) => {
        const ctx = await reconnectUnsyncedA();
        const p = invokeWrite(ctx.front, kind, 500).catch((e: unknown) => e);

        ctx.ws2.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        queueMicrotask(() => {
          ctx.ws2.send({
            type: 'session',
            stream_seq: 3,
            session: {
              ...summary({ launcher_state: stateEvent(1) }, 'x-2'),
              variables: multiVars(),
            },
          });
          ctx.ws2.close(1006, 'drop');
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(await p).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.sentBodies).toHaveLength(0);
        ctx.http.expectNone('api/write');
        ctx.front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'sending reentry (%s): synchronous session(B)+ws.close() inside variable.subscribe() on sending transition emits 0 POSTs and rolls back cleanly',
      async (kind) => {
        const ctx = await setupBatchZeroClient();
        const v = ctx.front.variable('Engine.rpm');
        let injected = false;
        const unsub = v.subscribe((view) => {
          if (view.writing && !injected) {
            injected = true;
            ctx.socket.send({
              type: 'session',
              stream_seq: 3,
              session: {
                ...summary({ launcher_state: stateEvent(1) }, 'x-2'),
                variables: multiVars(),
              },
            });
            ctx.socket.close(1006, 'drop');
          }
        });

        const err = await invokeWrite(ctx.front, kind, 500).catch((e: unknown) => e);
        expect(injected).toBe(true);
        expect(err).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        expect(ctx.sentBodies).toHaveLength(0);
        ctx.http.expectNone('api/write');
        expect(v.get().writing).toBe(false);
        unsub();
        ctx.front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'RC-02 (%s): post-connect offline drop refuses unconditionally with 0 HTTP POSTs even when currentInstance() is set',
      async (kind) => {
        const ctx = await setupBatchZeroClient();
        expect(getLowClient(ctx.front).session.currentInstance()).toBe('x');
        ctx.socket.close(1006, 'drop');
        await vi.advanceTimersByTimeAsync(0);
        expect(ctx.front.status.get().link).toBe('offline');
        expect(getLowClient(ctx.front).session.currentInstance()).toBe('x');

        await expect(invokeWrite(ctx.front, kind, 500)).rejects.toMatchObject({
          code: 'offline',
          outcome: 'refused',
        });
        expect(ctx.sentBodies).toHaveLength(0);
        ctx.http.expectNone('api/write');
        ctx.front.close();
      },
    );

    it('options.target validates shape, rejects bare instance/run_id as unknown-field, value-copies target, and pins across writes', async () => {
      const ctx = await setupBatchZeroClient();
      const v = ctx.front.variable('Engine.rpm');

      // Bare instance / run_id -> unknown-field
      await expect(v.enqueue(10, { instance: 'x' } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      await expect(v.enqueue(10, { run_id: 'x-1' } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      // Invalid target shape -> invalid-argument
      await expect(
        v.enqueue(10, { target: { instance: '', run_id: 'x-1' } } as never),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      // Mismatched target -> session-changed/refused with 0 HTTP
      await expect(
        v.enqueue(10, { target: { instance: 'x', run_id: 'x-999' } } as never),
      ).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
      expect(ctx.sentBodies).toHaveLength(0);

      // Value-copy immunity across connecting -> synced
      ctx.socket.close(1006, 'drop');
      await vi.advanceTimersByTimeAsync(500);
      const ws2 = ctx.fake.last();
      ws2.open();
      ws2.send(
        helloMsg({
          stream_seq: 1,
          instance: 'x',
          session: { ...summary({ launcher_state: stateEvent(1) }, 'x-1'), variables: multiVars() },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const mutableTarget = { instance: 'x', run_id: 'x-1' };
      const p = v.enqueue(555, { target: mutableTarget } as never);
      mutableTarget.run_id = 'mutated';
      ws2.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(0);

      const req = ctx.http.expectOne('api/write');
      expect(req.request.body).toEqual({
        run_id: 'x-1',
        instance: 'x',
        writes: { Engine: { rpm: 555 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      });
      req.flush({ run_id: 'x-1', operation: 1 });
      await expect(p).resolves.toMatchObject({ run_id: 'x-1', seq: 1 });
      ctx.front.close();
    });

    it('X1: serializes latest/explicit writes per key in monotonic entrySeq order, supersedes older unsent latest, and allows disjoint-key concurrency', async () => {
      const ctx = await setupBatchZeroClient();
      const binding = getLowClient(ctx.front).variables.bind({ peer: 'Engine', name: 'rpm' });
      const vRpm = ctx.front.variable('Engine.rpm');
      const vPedal = ctx.front.variable('Brake.pedal');

      // 1) latest(10) sending -> enqueue(20) -> latest(30) => strictly serialized [10, 20, 30]
      binding.write(10);
      expect(ctx.http.requests).toHaveLength(1);
      const p20 = vRpm.enqueue(20);
      binding.write(30);
      // Disjoint key runs concurrently!
      const pPedal = vPedal.enqueue(99);
      expect(ctx.http.requests).toHaveLength(2);
      expect(ctx.sentBodies.map((b) => b['writes'])).toEqual([
        { Engine: { rpm: 10 } },
        { Brake: { pedal: 99 } },
      ]);

      // Complete 10 -> sends 20 (NOT 30)
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 1 });
      // Complete pedal 99
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 2 });
      await expect(pPedal).resolves.toMatchObject({ seq: 2 });

      expect(ctx.http.requests).toHaveLength(1);
      expect(ctx.http.requests[0]!.request.body).toMatchObject({ writes: { Engine: { rpm: 20 } } });
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 3 });
      await expect(p20).resolves.toMatchObject({ seq: 3 });

      // After 20 is accepted -> sends 30
      expect(ctx.http.requests).toHaveLength(1);
      expect(ctx.http.requests[0]!.request.body).toMatchObject({ writes: { Engine: { rpm: 30 } } });
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 4 });
      await vi.advanceTimersByTimeAsync(0);

      // 2) latest(100) sending -> latest(150) unsent -> enqueue(200) supersedes 150 => sends [100, 200]
      binding.write(100);
      binding.write(150);
      const p200 = vRpm.enqueue(200);
      expect(ctx.http.requests).toHaveLength(1);
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 5 });
      expect(ctx.http.requests).toHaveLength(1);
      expect(ctx.http.requests[0]!.request.body).toMatchObject({
        writes: { Engine: { rpm: 200 } },
      });
      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 6 });
      await expect(p200).resolves.toMatchObject({ seq: 6 });
      ctx.http.expectNone('api/write');

      binding.close();
      ctx.front.close();
    });

    it('X1: lexicographical multi-key reservation prevents deadlock, releases all keys on abort, and reflects uncached batch writes on variable().get()', async () => {
      const ctx = await setupBatchZeroClient();

      // Uncached batch write immediately reflects on subsequent front.variable(ref).get()
      const uncachedBatchP = ctx.front.enqueueVariables({
        'Brake.pedal': 40,
        'Engine.rpm': 800,
      });
      expect(ctx.front.variable('Engine.rpm').get()).toMatchObject({
        writing: true,
        write_status: { kind: 'sending' },
      });
      expect(ctx.front.variable('Brake.pedal').get()).toMatchObject({
        writing: true,
        write_status: { kind: 'sending' },
      });

      // Queue two reversed-order overlapping batches while first batch is in flight; abort first waiting batch
      const ac = new AbortController();
      const waitingBatch1 = ctx.front.enqueueVariables(
        { 'Engine.rpm': 900, 'Brake.pedal': 50 },
        { signal: ac.signal },
      );
      const waitingBatch2 = ctx.front.enqueueVariables({
        'Brake.pedal': 60,
        'Engine.rpm': 950,
      });
      expect(ctx.http.requests).toHaveLength(1);

      // Abort waitingBatch1 -> releases BOTH keys so waitingBatch2 starts cleanly once uncachedBatchP finishes
      ac.abort();
      await expect(waitingBatch1).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });

      ctx.http.requests.shift()!.flush({ run_id: 'x-1', operation: 10 });
      await expect(uncachedBatchP).resolves.toMatchObject({ seq: 10 });

      const batch2Req = ctx.http.expectOne('api/write');
      expect(batch2Req.request.body).toMatchObject({
        writes: { Brake: { pedal: 60 }, Engine: { rpm: 950 } },
      });
      batch2Req.flush({ run_id: 'x-1', operation: 11 });
      await expect(waitingBatch2).resolves.toMatchObject({ seq: 11 });
      ctx.front.close();
    });

    it('FrontVariable.subscribe opens only 1 upstream VariableWatch and unsubscribed get() is reference-stable without bind()', async () => {
      const ctx = await setupBatchZeroClient();
      const bindSpy = vi.spyOn(getLowClient(ctx.front).variables, 'bind');
      const v = ctx.front.variable('Engine.rpm');

      const g1 = v.get();
      const g2 = v.get();
      expect(Object.is(g1, g2)).toBe(true);
      expect(bindSpy).not.toHaveBeenCalled();

      const sentBefore = ctx.socket.sent.filter(
        (m) => (m as { type: string }).type === 'watch',
      ).length;
      const unsub = v.subscribe(() => undefined, { periodMs: 50 });
      await Promise.resolve();
      const sentAfter = ctx.socket.sent.filter(
        (m) => (m as { type: string }).type === 'watch',
      ).length;
      expect(sentAfter - sentBefore).toBe(1);
      expect(bindSpy).not.toHaveBeenCalled();

      unsub();
      bindSpy.mockRestore();
      ctx.front.close();
    });

    it('RC-06: recognizes both step-in-progress and write-in-progress 409 conflicts as non-mutating refusals', async () => {
      const ctx = await setupBatchZeroClient();
      const v = ctx.front.variable('Engine.rpm');
      for (const code of ['step-in-progress', 'write-in-progress'] as const) {
        const p = v.enqueue(42);
        ctx.http
          .expectOne('api/write')
          .flush(
            { error: { code, message: `${code} active`, detail: { mutated: false } } },
            { status: 409, statusText: 'Conflict' },
          );
        await expect(p).rejects.toMatchObject({ code, outcome: 'refused' });
      }
      ctx.front.close();
    });

    it.each(ALL_WRITE_PATHS)(
      'C3A-B1 (%s): initial connecting synced(A) -> session(B) via earlier status subscriber emits 0 HTTP POSTs',
      async (kind) => {
        const http = new FakeHttp();
        const fake = new FakeWebSockets();
        const sentBodies: unknown[] = [];
        const transport: HttpTransport = (req, done) => {
          if (req.path === 'api/write') sentBodies.push(req.body);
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

        let switched = false;
        const stopStatus = front.status.subscribe((s) => {
          if (!switched && s.link === 'online' && s.run_id === 'x-1') {
            switched = true;
            socket.send({
              type: 'session',
              stream_seq: 3,
              session: {
                ...summary({ launcher_state: stateEvent(1) }, 'x-2'),
                variables: multiVars(),
              },
            });
          }
        });

        const v = front.variable('Engine.rpm');
        const p =
          kind === 'variable.enqueue'
            ? v.enqueue(11)
            : kind === 'variable.write'
              ? v.write(11)
              : kind === 'enqueueVariables'
                ? front.enqueueVariables({ 'Engine.rpm': 11 })
                : front.writeVariables({ 'Engine.rpm': 11 });
        const result = p.catch((e: unknown) => e);

        socket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: {
              ...summary({ launcher_state: stateEvent(1) }, 'x-1'),
              variables: multiVars(),
            },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        await vi.advanceTimersByTimeAsync(0);

        expect(sentBodies).toHaveLength(0);
        http.expectNone('api/write');
        expect(await result).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        stopStatus();
        front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'C3A-B1 (%s): initial connecting same-batch [hello(A), synced(A), session(B)] emits 0 HTTP POSTs',
      async (kind) => {
        const http = new FakeHttp();
        const fake = new FakeWebSockets();
        const sentBodies: unknown[] = [];
        const transport: HttpTransport = (req, done) => {
          if (req.path === 'api/write') sentBodies.push(req.body);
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

        const v = front.variable('Engine.rpm');
        const p =
          kind === 'variable.enqueue'
            ? v.enqueue(22)
            : kind === 'variable.write'
              ? v.write(22)
              : kind === 'enqueueVariables'
                ? front.enqueueVariables({ 'Engine.rpm': 22 })
                : front.writeVariables({ 'Engine.rpm': 22 });
        const result = p.catch((e: unknown) => e);

        socket.send(
          helloMsg({
            stream_seq: 1,
            instance: 'x',
            session: {
              ...summary({ launcher_state: stateEvent(1) }, 'x-1'),
              variables: multiVars(),
            },
            allowed: serverAllowed(1, alreadyRunning, ok),
          }),
        );
        socket.send({ type: 'synced', stream_seq: 2, run_id: 'x-1', last_seq: 1 });
        socket.send({
          type: 'session',
          stream_seq: 3,
          session: {
            ...summary({ launcher_state: stateEvent(1) }, 'x-2'),
            variables: multiVars(),
          },
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(sentBodies).toHaveLength(0);
        http.expectNone('api/write');
        expect(await result).toMatchObject({ code: 'session-changed', outcome: 'refused' });
        front.close();
      },
    );

    it.each(ALL_WRITE_PATHS)(
      'C3A-R2-2 (%s): initial connecting synced(null) -> earlier status subscriber session(A) rejects session-changed with 0 HTTP POSTs while plain synced(null) rejects not-running',
      async (kind) => {
        // 1) [hello(null), synced(null)] -> earlier front.status subscriber injects session(x-1)
        {
          const http = new FakeHttp();
          const fake = new FakeWebSockets();
          const sentBodies: unknown[] = [];
          const transport: HttpTransport = (req, done) => {
            if (req.path === 'api/write') sentBodies.push(req.body);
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
                session: {
                  ...summary({ launcher_state: stateEvent(1) }, 'x-1'),
                  variables: multiVars(),
                },
              });
            }
          });

          const v = front.variable('Engine.rpm');
          const p =
            kind === 'variable.enqueue'
              ? v.enqueue(11)
              : kind === 'variable.write'
                ? v.write(11)
                : kind === 'enqueueVariables'
                  ? front.enqueueVariables({ 'Engine.rpm': 11 })
                  : front.writeVariables({ 'Engine.rpm': 11 });
          const result = p.catch((e: unknown) => e);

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
          expect(sentBodies).toHaveLength(0);
          http.expectNone('api/write');
          expect(await result).toMatchObject({ code: 'session-changed', outcome: 'refused' });
          stopStatus();
          front.close();
        }

        // 2) Positive control: [hello(null), synced(null)] with no run switch rejects not-running (not session-changed)
        {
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

          const v = front.variable('Engine.rpm');
          const p =
            kind === 'variable.enqueue'
              ? v.enqueue(11)
              : kind === 'variable.write'
                ? v.write(11)
                : kind === 'enqueueVariables'
                  ? front.enqueueVariables({ 'Engine.rpm': 11 })
                  : front.writeVariables({ 'Engine.rpm': 11 });
          const result = p.catch((e: unknown) => e);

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

          http.expectNone('api/write');
          expect(await result).toMatchObject({ code: 'not-running', outcome: 'refused' });
          front.close();
        }
      },
    );

    it('C3A-R2-3: live WS resync setting ready=false while open blocks VariableBinder.evaluateFinalGate with 0 HTTP POSTs and offline/refused', async () => {
      const ctx = await setupBatchZeroClient();
      const binder = clientVariableBinder(getLowClient(ctx.front))!;

      // Deliver WS { type: 'resync' }: connection.state stays 'open' and connectionEpoch/target stay unchanged,
      // while session.ready flips to false (status.link === 'connecting').
      ctx.socket.send({ type: 'resync' });
      await vi.advanceTimersByTimeAsync(0);
      expect(getLowClient(ctx.front).connection.state.get()).toBe('open');
      expect(getLowClient(ctx.front).session.ready.get()).toBe(false);
      expect(ctx.front.status.get().link).toBe('connecting');

      const res = await binder
        .enqueueExplicit(
          { Engine: { rpm: 55 } },
          {
            pinnedTarget: { instance: 'x', run_id: 'x-1' },
            checkGate: () => null,
          },
        )
        .catch((e: unknown) => e);

      expect(ctx.sentBodies).toHaveLength(0);
      ctx.http.expectNone('api/write');
      expect(res).toMatchObject({ code: 'offline', outcome: 'refused' });
      ctx.front.close();
    });
  });

  describe('PR3b write correlation, RC-05 error/partial-reject, RC-13 post-send op, and RC-04 stationary-pause', () => {
    const numKeyVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('10', { unit: '' }),
            makeVarDef('2', { unit: '' }),
            makeVarDef('rpm', { unit: 'rpm' }),
          ],
        },
      ]);

    async function setupRun(launcherState: Record<string, unknown>) {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const sentRequests: { path: string; body: Record<string, unknown>; timeoutMs?: number }[] =
        [];
      const transport: HttpTransport = (req, done) => {
        if (req.path === 'api/write') {
          sentRequests.push({
            path: req.path,
            body: structuredClone(req.body as Record<string, unknown>),
            timeoutMs: req.timeoutMs,
          });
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
        onError: (err) => {
          throw err;
        },
      });
      http.expectOne('api/app').flush(harness.app());
      const front = await connectP;
      const socket = fake.last();
      let nextStreamSeq = 1;
      const send = (msg: Record<string, unknown>) => {
        socket.send({ ...msg, stream_seq: nextStreamSeq++ });
      };
      socket.open();
      send(
        helloMsg({
          instance: 'x',
          session: {
            ...summary({ launcher_state: launcherState }, 'x-1'),
            variables: numKeyVars(),
          },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
      );
      send({ type: 'synced', run_id: 'x-1', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(front.status.get().link).toBe('online');
      return { fake, http, front, socket, send, sentRequests };
    }

    it('RC-01: W(done:true) before H on same L skips fake queued state; WS disconnect settles unknown & releases pending', async () => {
      const ctx = await setupRun(stateEvent(1));
      const v = ctx.front.variable('Engine.rpm');
      const seenKinds: string[] = [];
      const unsub = v.subscribe((view) => seenKinds.push(view.write_status.kind));

      // W(done:true) arrives before HTTP 200 on same L -> sending -> applied (NEVER queued)
      const enqP = v.enqueue(50);
      const req1 = ctx.http.expectOne('api/write');
      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 1,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 10, late: false, reason: null } },
      });
      await vi.advanceTimersByTimeAsync(0);
      req1.flush({ run_id: 'x-1', operation: 1 });
      const q1 = await enqP;
      await expect(q1.applied()).resolves.toMatchObject({ seq: 1, applied_at_ms: 10 });
      expect(seenKinds).not.toContain('queued');
      expect(seenKinds.slice(-2)).toEqual(['sending', 'applied']);

      // WS disconnect while queued -> immediately settles disconnected/unknown, releases pending, preserves operation
      const enq2P = v.enqueue(75);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 2 });
      const q2 = await enq2P;
      expect(v.get().write_status).toEqual({ kind: 'queued', seq: 2, value: 75 });
      const app2Result = q2.applied().catch((e: unknown) => e);
      ctx.socket.fail();
      const err2 = (await app2Result) as ActionError;
      expect(err2).toBeInstanceOf(ActionError);
      expect(err2).toMatchObject({
        code: 'disconnected',
        outcome: 'unknown',
        operation: { run_id: 'x-1', seq: 2 },
      });
      expect(v.get().write_status.kind).toBe('no-answer');
      expect(v.get().writing).toBe(false);
      expect(
        clientVariableBinder(getLowClient(ctx.front))!.pending({ peer: 'Engine', name: 'rpm' }),
      ).toBeNull();
      unsub();
      ctx.front.close();
    });

    it('RC-13 post-send: onQueued synchronous close(), abort(), and session(B) all preserve ActionError.operation', async () => {
      // 1. close() inside queued callback
      {
        const ctx = await setupRun(stateEvent(1));
        const v = ctx.front.variable('Engine.rpm');
        const unsub = v.subscribe((view) => {
          if (view.write_status.kind === 'queued') ctx.front.close();
        });
        const writeP = v.write(10).catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 61 });
        const err = (await writeP) as ActionError;
        expect(err).toMatchObject({
          code: 'closed',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 61 },
        });
        unsub();
      }
      // 2. abort() inside queued callback
      {
        const ctx = await setupRun(stateEvent(1));
        const v = ctx.front.variable('Engine.rpm');
        const ac = new AbortController();
        const unsub = v.subscribe((view) => {
          if (view.write_status.kind === 'queued') ac.abort();
        });
        const writeP = v.write(10, { signal: ac.signal }).catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 62 });
        const err = (await writeP) as ActionError;
        expect(err).toMatchObject({
          code: 'aborted',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 62 },
        });
        unsub();
        ctx.front.close();
      }
      // 3. session(B) switch inside queued callback
      {
        const ctx = await setupRun(stateEvent(1));
        const v = ctx.front.variable('Engine.rpm');
        let switched = false;
        const unsub = v.subscribe((view) => {
          if (view.write_status.kind === 'queued' && !switched) {
            switched = true;
            ctx.send({ type: 'session', session: summary({}, 'x-2') });
          }
        });
        const writeP = v.write(10).catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 63 });
        await vi.advanceTimersByTimeAsync(0);
        const err = (await writeP) as ActionError;
        expect(err).toMatchObject({
          code: 'no-answer',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 63 },
        });
        unsub();
        ctx.front.close();
      }
    });

    it('RC-05: actionError & writeFailure normalize numeric/object operation and preserve ActionError.operation', () => {
      const prob504 = readServerProblem(
        {
          code: 'write-timeout',
          message: 'timeout',
          detail: { operation: 42, state: 'sent' },
        },
        'error',
      );
      expect(prob504.operation).toBe(42);
      const err504 = actionError(new HttpError(504, 'Gateway Timeout', prob504));
      expect(err504.outcome).toBe('unknown');
      expect(err504.operation).toMatchObject({ seq: 42, state: 'sent', done: false });

      const prob409Obj = readServerProblem(
        {
          code: 'write-rejected',
          message: 'rejected',
          detail: {
            mutated: true,
            operation: {
              seq: 44,
              state: 'rejected',
              done: true,
              peers: { Engine: { state: 'rejected', applied_writes: 1 } },
            },
          },
        },
        'error',
      );
      expect(prob409Obj.operation).toBe(44);
      const err409 = actionError(new HttpError(409, 'Conflict', prob409Obj));
      expect(err409.outcome).toBe('unknown');
      expect(err409.operation).toMatchObject({ seq: 44, state: 'rejected' });

      const wf = writeFailure(
        new WriteError('no-answer', 'lost', 'disconnected', {
          run_id: 'x-1',
          seq: 99,
          state: 'unknown',
          done: false,
          peers: {},
        }),
      );
      expect(wf).toMatchObject({
        code: 'disconnected',
        outcome: 'unknown',
        operation: { run_id: 'x-1', seq: 99 },
      });
    });

    it('RC-05 wire-order partial rejection: {"Engine.10": 1, "Engine.2": 2} indexes applied_writes=1 by Object.keys(grouped.Engine) (Mutant 3b-2 target)', async () => {
      const ctx = await setupRun(stateEvent(1));
      const binder = clientVariableBinder(getLowClient(ctx.front))!;
      const v10 = ctx.front.variable('Engine.10');
      const v2 = ctx.front.variable('Engine.2');

      const qP = ctx.front.enqueueVariables({ 'Engine.10': 1, 'Engine.2': 2 });
      const req = ctx.http.expectOne('api/write');
      // Verify wire payload order is ["2", "10"]
      expect(
        Object.keys(
          (req.request.body as { writes: { Engine: Record<string, number> } }).writes.Engine,
        ),
      ).toEqual(['2', '10']);
      req.flush({ run_id: 'x-1', operation: 70 });
      const q = await qP;
      const appResult = q.applied().catch((e: unknown) => e);

      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 70,
        state: 'rejected',
        done: true,
        peers: {
          Engine: {
            state: 'rejected',
            applied_at_ms: 20,
            late: false,
            reason: 'var 10 rejected',
            applied_writes: 1,
            failed_write: 1,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      const err = (await appResult) as ActionError;
      expect(err).toMatchObject({
        code: 'rejected',
        outcome: 'unknown',
        operation: { run_id: 'x-1', seq: 70 },
      });
      // Wire index 0 ("2") < applied_writes(1) -> applied; Wire index 1 ("10") >= 1 -> not-applied
      expect(v2.get().write_status).toMatchObject({ kind: 'applied', at_ms: 20 });
      expect(v2.get().problem).toBeNull();
      expect(binder.phase({ peer: 'Engine', name: '2' })).toBe('applied');

      expect(v10.get().write_status.kind).toBe('failed');
      expect(binder.phase({ peer: 'Engine', name: '10' })).toBe('not-applied');
      ctx.front.close();
    });

    it('RC-05 applied_writes edge cases (0, null, -1, >=n, 1.5) and uncertain peer states enforce strict failedOutcome & lossless phase', async () => {
      const ctx = await setupRun(stateEvent(1));
      const binder = clientVariableBinder(getLowClient(ctx.front))!;

      const cases: readonly {
        seq: number;
        peerState: string;
        appliedWrites: number | null;
        expectedOutcome: 'refused' | 'unknown';
        expectedPhase: 'not-applied' | 'unknown';
      }[] = [
        {
          seq: 80,
          peerState: 'rejected',
          appliedWrites: 0,
          expectedOutcome: 'refused',
          expectedPhase: 'not-applied',
        },
        {
          seq: 81,
          peerState: 'rejected',
          appliedWrites: null,
          expectedOutcome: 'unknown',
          expectedPhase: 'unknown',
        },
        {
          seq: 83,
          peerState: 'rejected',
          appliedWrites: 2,
          expectedOutcome: 'unknown',
          expectedPhase: 'unknown',
        },
        {
          seq: 85,
          peerState: 'unknown',
          appliedWrites: null,
          expectedOutcome: 'unknown',
          expectedPhase: 'unknown',
        },
        {
          seq: 86,
          peerState: 'disconnected',
          appliedWrites: null,
          expectedOutcome: 'unknown',
          expectedPhase: 'unknown',
        },
        {
          seq: 87,
          peerState: 'sent',
          appliedWrites: null,
          expectedOutcome: 'unknown',
          expectedPhase: 'unknown',
        },
      ];

      for (const tc of cases) {
        const qP = ctx.front.enqueueVariables({ 'Engine.10': 1, 'Engine.2': 2 });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: tc.seq });
        const q = await qP;
        const appResult = q.applied().catch((e: unknown) => e);
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: tc.seq,
          state: tc.peerState,
          done: true,
          peers: {
            Engine: {
              state: tc.peerState,
              applied_at_ms: null,
              late: false,
              reason: 'err',
              applied_writes: tc.appliedWrites,
              failed_write: null,
            },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        const err = (await appResult) as ActionError;
        expect(err.outcome).toBe(tc.expectedOutcome);
        expect(err.operation?.seq).toBe(tc.seq);
        expect(binder.phase({ peer: 'Engine', name: '2' })).toBe(tc.expectedPhase);
        expect(binder.phase({ peer: 'Engine', name: '10' })).toBe(tc.expectedPhase);
      }

      // Out-of-domain synthetic appliedWrites (-1, 1.5) are also strictly classified as 'unknown'
      const wireKeys = new Map<string, readonly string[]>([['Engine', ['2', '10']]]);
      for (const badK of [-1, 1.5] as const) {
        const op = {
          run_id: 'x-1',
          seq: 88,
          state: 'rejected',
          done: true,
          peers: {
            Engine: {
              state: 'rejected',
              applied_at_ms: null,
              late: false,
              reason: 'bad count',
              applied_writes: badK,
              failed_write: null,
            },
          },
        };
        const err = writeFailure(failedWriteError(op));
        expect(err.outcome).toBe('unknown');
        expect(err.operation).toBe(op);
        expect(settleItemPhase(op, 'Engine', '2', wireKeys)).toBe('unknown');
        expect(settleItemPhase(op, 'Engine', '10', wireKeys)).toBe('unknown');
      }
      ctx.front.close();
    });

    it('X3 cancelled applied_writes tri-state (0 vs positive prefix vs null/missing/invalid) + wording + subsequent write recovery', async () => {
      const ctx = await setupRun(stateEvent(1));
      const binder = clientVariableBinder(getLowClient(ctx.front))!;
      const v2 = ctx.front.variable('Engine.2');
      const v10 = ctx.front.variable('Engine.10');

      // 1. cancelled with applied_writes: 0 -> refused / not-applied for both items.
      {
        const qP = ctx.front.enqueueVariables({ 'Engine.10': 1, 'Engine.2': 2 });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 180 });
        const q = await qP;
        const appResult = q.applied().catch((e: unknown) => e);
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 180,
          state: 'cancelled',
          done: true,
          peers: {
            Engine: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: 0,
              failed_write: null,
            },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        const err = (await appResult) as ActionError;
        expect(err.code).toBe('cancelled');
        expect(err.outcome).toBe('refused');
        expect(err.message).toContain('was not applied');
        expect(err.operation?.peers['Engine']?.applied_writes).toBe(0);
        expect(binder.phase({ peer: 'Engine', name: '10' })).toBe('not-applied');
        expect(binder.phase({ peer: 'Engine', name: '2' })).toBe('not-applied');
        expect(v2.get().write_status).toMatchObject({ kind: 'failed', phase: 'not-applied' });
      }

      // 2. cancelled with applied_writes: null (missing/unknown) -> unknown (NEVER refused / not-applied).
      {
        const qP = ctx.front.enqueueVariables({ 'Engine.10': 3, 'Engine.2': 4 });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 181 });
        const q = await qP;
        const appResult = q.applied().catch((e: unknown) => e);
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 181,
          state: 'cancelled',
          done: true,
          peers: {
            Engine: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: null,
              failed_write: null,
            },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        const err = (await appResult) as ActionError;
        expect(err.code).toBe('cancelled');
        expect(err.outcome).toBe('unknown');
        expect(err.message).toContain('applied count unknown');
        expect(err.message).not.toContain('was not applied');
        expect(err.operation?.peers['Engine']?.applied_writes).toBeNull();
        expect(binder.phase({ peer: 'Engine', name: '10' })).toBe('unknown');
        expect(binder.phase({ peer: 'Engine', name: '2' })).toBe('unknown');
        expect(v2.get().write_status).toMatchObject({ kind: 'failed', phase: 'unknown' });
      }

      // 3. cancelled with known positive prefix applied_writes: 1 of 2 (wire order: '2', then '10'):
      //    operation-level outcome is 'unknown' (not refused!), item[0] ('2') is 'applied', item[1] ('10') is 'not-applied'.
      {
        const qP = ctx.front.enqueueVariables({ 'Engine.10': 5, 'Engine.2': 6 });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 182 });
        const q = await qP;
        const appResult = q.applied().catch((e: unknown) => e);
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 182,
          state: 'cancelled',
          done: true,
          peers: {
            Engine: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: 1,
              failed_write: null,
            },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        const err = (await appResult) as ActionError;
        expect(err.code).toBe('cancelled');
        expect(err.outcome).toBe('unknown');
        expect(err.message).toContain('1 applied');
        expect(err.message).not.toContain('was not applied');
        expect(err.operation?.peers['Engine']?.applied_writes).toBe(1);
        // JS numeric keys sort ascending: '2' is index 0, '10' is index 1
        expect(binder.phase({ peer: 'Engine', name: '2' })).toBe('applied');
        expect(binder.phase({ peer: 'Engine', name: '10' })).toBe('not-applied');
        expect(v2.get().write_phase).toBe('applied');
        expect(v10.get().write_phase).toBe('not-applied');
      }

      // 4. Out-of-domain / empty-peers cancelled -> strictly 'unknown' (never 'refused' / 'not-applied').
      const wireKeys = new Map<string, readonly string[]>([['Engine', ['2', '10']]]);
      for (const badK of [2, 3, -1, 1.5, null] as const) {
        const op = {
          run_id: 'x-1',
          seq: 183,
          state: 'cancelled',
          done: true,
          peers: {
            Engine: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: badK,
              failed_write: null,
            },
          },
        };
        const err = writeFailure(failedWriteError(op));
        expect(err.outcome).toBe('unknown');
        expect(settleItemPhase(op, 'Engine', '2', wireKeys)).toBe('unknown');
        expect(settleItemPhase(op, 'Engine', '10', wireKeys)).toBe('unknown');
      }
      const emptyCancelled = {
        run_id: 'x-1',
        seq: 184,
        state: 'cancelled',
        done: true,
        peers: {},
      };
      expect(writeFailure(failedWriteError(emptyCancelled)).outcome).toBe('unknown');
      expect(failedWriteError(emptyCancelled).message).toContain('applied count unknown');

      // 4b. B1: Mixed multi-ECU and partial/unknown rejected operations NEVER emit "was not applied".
      {
        const mixedAppliedCancelledZero = {
          run_id: 'x-1',
          seq: 1841,
          state: 'mixed',
          done: true,
          peers: {
            ECU1: {
              state: 'applied',
              applied_at_ms: 20,
              late: false,
              reason: null,
              applied_writes: 2,
              failed_write: null,
            },
            ECU2: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: 0,
              failed_write: null,
            },
          },
        };
        const err1 = writeFailure(failedWriteError(mixedAppliedCancelledZero));
        expect(err1.outcome).toBe('unknown');
        expect(err1.message).toContain('partially applied');
        expect(err1.message).toContain('ECU2: cancelled (the simulation ended)');
        expect(err1.message).not.toContain('was not applied');

        const mixedRejectedPartialCancelledZero = {
          run_id: 'x-1',
          seq: 1842,
          state: 'mixed',
          done: true,
          peers: {
            ECU1: {
              state: 'rejected',
              applied_at_ms: null,
              late: false,
              reason: 'setter failed',
              applied_writes: 1,
              failed_write: 1,
            },
            ECU2: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: 0,
              failed_write: null,
            },
          },
        };
        const err2 = writeFailure(failedWriteError(mixedRejectedPartialCancelledZero));
        expect(err2.outcome).toBe('unknown');
        expect(err2.message).toContain('partially applied');
        expect(err2.message).toContain('ECU1: rejected (1 applied; setter failed)');
        expect(err2.message).toContain('ECU2: cancelled (the simulation ended)');
        expect(err2.message).not.toContain('was not applied');

        const mixedUnknownCancelledZero = {
          run_id: 'x-1',
          seq: 1843,
          state: 'mixed',
          done: true,
          peers: {
            ECU1: {
              state: 'unknown',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
            ECU2: {
              state: 'cancelled',
              applied_at_ms: null,
              late: false,
              reason: 'the simulation ended',
              applied_writes: 0,
              failed_write: null,
            },
          },
        };
        const err3 = writeFailure(failedWriteError(mixedUnknownCancelledZero));
        expect(err3.outcome).toBe('unknown');
        expect(err3.message).toContain('applied count unknown');
        expect(err3.message).not.toContain('was not applied');

        const singleRejectedOne = {
          run_id: 'x-1',
          seq: 1844,
          state: 'rejected',
          done: true,
          peers: {
            Engine: {
              state: 'rejected',
              applied_at_ms: null,
              late: false,
              reason: 'setter failed',
              applied_writes: 1,
              failed_write: 1,
            },
          },
        };
        const err4 = writeFailure(failedWriteError(singleRejectedOne));
        expect(err4.outcome).toBe('unknown');
        expect(err4.message).toContain('partially applied');
        expect(err4.message).toContain('1 applied');
        expect(err4.message).not.toContain('was not applied');

        const singleRejectedNull = {
          run_id: 'x-1',
          seq: 1845,
          state: 'rejected',
          done: true,
          peers: {
            Engine: {
              state: 'rejected',
              applied_at_ms: null,
              late: false,
              reason: 'setter failed',
              applied_writes: null,
              failed_write: null,
            },
          },
        };
        const err5 = writeFailure(failedWriteError(singleRejectedNull));
        expect(err5.outcome).toBe('unknown');
        expect(err5.message).toContain('applied count unknown');
        expect(err5.message).not.toContain('was not applied');

        const emptyRejected = {
          run_id: 'x-1',
          seq: 1846,
          state: 'rejected',
          done: true,
          peers: {},
        };
        const err6 = writeFailure(failedWriteError(emptyRejected));
        expect(err6.outcome).toBe('unknown');
        expect(err6.message).toContain('applied count unknown');
        expect(err6.message).not.toContain('was not applied');
      }

      // 5. Adjacent statuses (late, invalid, busy) stay definitively refused/not-applied even with empty peers.
      for (const st of ['late', 'invalid', 'busy'] as const) {
        const op = {
          run_id: 'x-1',
          seq: 185,
          state: st,
          done: true,
          peers: {
            Engine: {
              state: st,
              applied_at_ms: null,
              late: st === 'late',
              reason: st,
              applied_writes: 0,
              failed_write: null,
            },
          },
        };
        expect(writeFailure(failedWriteError(op)).outcome).toBe('refused');
        expect(settleItemPhase(op, 'Engine', '2', wireKeys)).toBe('not-applied');
      }

      // 6. One step beyond the transition: a subsequent legitimate write succeeds cleanly.
      const nextP = v2.write(9);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 186 });
      await vi.advanceTimersByTimeAsync(0);
      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 186,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 40,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      await expect(nextP).resolves.toMatchObject({ seq: 186, value: 9, applied_at_ms: 40 });
      expect(v2.get().write_phase).toBe('applied');
      ctx.front.close();
    });

    it('RC-04: stationary-pause 0-HTTP run-paused on write/writeVariables, standalone applied() refused keeping queued, and binder passive queued', async () => {
      const ctx = await setupRun({
        ...pausedState(1, 0),
        paused_at_ns: 0,
        time_epoch: 1,
        holding: true,
      });
      const v = ctx.front.variable('Engine.rpm');

      // 1. Pre-send variable.write() & front.writeVariables() -> 0 HTTP, run-paused/refused
      await expect(v.write(50)).rejects.toMatchObject({
        code: 'run-paused',
        outcome: 'refused',
      });
      await expect(ctx.front.writeVariables({ 'Engine.rpm': 50 })).rejects.toMatchObject({
        code: 'run-paused',
        outcome: 'refused',
      });
      expect(ctx.sentRequests).toHaveLength(0);

      // 2. Standalone enqueue() succeeds while paused, then q.applied() rejects run-paused/refused with op while view stays queued
      const qP = v.enqueue(55);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 90 });
      const q = await qP;
      expect(v.get().write_status).toEqual({ kind: 'queued', seq: 90, value: 55 });
      const err = (await q.applied().catch((e: unknown) => e)) as ActionError;
      expect(err).toMatchObject({
        code: 'run-paused',
        outcome: 'refused',
        operation: { run_id: 'x-1', seq: 90 },
      });
      expect(v.get().write_status).toEqual({ kind: 'queued', seq: 90, value: 55 });

      // 3. VariableBinder (binding.write / slider) stays passively queued while paused (never fails run-paused)
      const binding = getLowClient(ctx.front).variables.bind({ peer: 'Engine', name: '2' });
      binding.write(33);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 91 });
      await vi.advanceTimersByTimeAsync(0);
      expect(binding.state.get().writeStatus).toEqual({ kind: 'queued', seq: 91, value: 33 });
      binding.close();
      ctx.front.close();
    });

    it('RC-04 2-channel grace: enqueue -> step(10) -> applied() waits under real-time timeout instead of false run-paused (Mutant 3b-3 target)', async () => {
      // Paused at t=10ms (holding: false, time_epoch: 2) so ONLY time_epoch > enqueueTimeEpoch distinguishes stepped from stationary!
      const ctx = await setupRun({
        ...pausedState(2, 10),
        paused_at_ns: 10_000_000,
        time_epoch: 2,
        holding: false,
      });
      const v = ctx.front.variable('Engine.rpm');
      const qP = v.enqueue(60);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 95 });
      const q = await qP;

      // Runner stdout delivers state(paused: true, holding: false, paused_at_ns: 20_000_000, time_epoch: 3) BEFORE gRPC operation arrives
      ctx.send(
        event(
          {
            ...pausedState(3, 20),
            paused_at_ns: 20_000_000,
            time_epoch: 3,
            holding: false,
          },
          'x-1',
        ),
      );
      await vi.advanceTimersByTimeAsync(0);

      let settled: unknown = 'pending';
      const appP = q.applied({ timeoutMs: 2_000 }).then(
        (r) => (settled = r),
        (e: unknown) => (settled = e),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toBe('pending');

      // gRPC operation arrives 50ms later -> resolves cleanly!
      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 95,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 20, late: false, reason: null } },
      });
      await vi.advanceTimersByTimeAsync(0);
      await appP;
      expect(settled).toMatchObject({ seq: 95, applied_at_ms: 20 });
      ctx.front.close();
    });

    it('RC-04: single monotonic deadline budget, post-POST unknown escalation, and allowPausedWait real-time timeout + disconnect', async () => {
      // 1. Single deadline budget shared across HTTP and applied()
      {
        const ctx = await setupRun(stateEvent(1));
        const v = ctx.front.variable('Engine.rpm');
        let settled: unknown = 'pending';
        const wP = v.write(40, { timeoutMs: 1_000 }).then(
          (r) => (settled = r),
          (e: unknown) => (settled = e),
        );
        const req = ctx.http.expectOne('api/write');
        await vi.advanceTimersByTimeAsync(700);
        req.flush({ run_id: 'x-1', operation: 101 });
        await vi.advanceTimersByTimeAsync(299);
        expect(settled).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);
        await wP;
        expect(settled).toMatchObject({
          code: 'timeout',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 101 },
        });
        ctx.front.close();
      }

      // 2. Post-POST pause transition escalates write() & writeVariables() run-paused to outcome: 'unknown' with err.operation
      {
        const ctx = await setupRun(stateEvent(1));
        const v = ctx.front.variable('Engine.rpm');
        const wP = v.write(45).catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 102 });
        await vi.advanceTimersByTimeAsync(0);
        ctx.send(
          event(
            {
              ...pausedState(2, 50),
              paused_at_ns: 50_000_000,
              time_epoch: 2,
              holding: false,
            },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(await wP).toMatchObject({
          code: 'run-paused',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 102 },
        });
        ctx.front.close();
      }

      // 3. allowPausedWait: true enforces real-time timeoutMs AND immediate WS-disconnect unknown
      {
        const ctx = await setupRun({
          ...pausedState(1, 0),
          paused_at_ns: 0,
          time_epoch: 1,
          holding: true,
        });
        const v = ctx.front.variable('Engine.rpm');
        let settled: unknown = 'pending';
        const wP = v.write(60, { allowPausedWait: true, timeoutMs: 500 }).then(
          (r) => (settled = r),
          (e: unknown) => (settled = e),
        );
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 103 });
        await vi.advanceTimersByTimeAsync(499);
        expect(settled).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);
        await wP;
        expect(settled).toMatchObject({
          code: 'timeout',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 103 },
        });

        // Immediate WS disconnect under allowPausedWait: true
        const w2P = v
          .write(61, { allowPausedWait: true, timeoutMs: 10_000 })
          .catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 104 });
        await vi.advanceTimersByTimeAsync(0);
        ctx.socket.fail();
        expect(await w2P).toMatchObject({
          code: 'disconnected',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 104 },
        });
        ctx.front.close();
      }

      // 4. allowPausedWait validation, scheduled atMs pause boundary, writeVariables post-POST escalation vs confirmed late='refused', and onItsWay paused_at_ns/time_epoch
      {
        const ctx = await setupRun({
          ...pausedState(2, 10),
          paused_at_ns: 10_000_000,
          time_epoch: 2,
          holding: false,
        });
        const v = ctx.front.variable('Engine.rpm');
        await expect(
          v.write(1, { allowPausedWait: 'yes' as unknown as boolean }),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

        // Scheduled write atMs: 50 while paused at 10ms -> step to 20ms still rejects run-paused; step to 50ms waits and resolves!
        const qAt50P = v.enqueue(70, { atMs: 50 });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 110 });
        const qAt50 = await qAt50P;
        ctx.send(
          event(
            { ...pausedState(3, 20), paused_at_ns: 20_000_000, time_epoch: 3, holding: false },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        await expect(qAt50.applied()).rejects.toMatchObject({
          code: 'run-paused',
          outcome: 'refused',
          operation: { run_id: 'x-1', seq: 110 },
        });
        ctx.send(
          event(
            { ...pausedState(4, 50), paused_at_ns: 50_000_000, time_epoch: 4, holding: false },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        const wait50 = qAt50.applied({ timeoutMs: 2_000 });
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 110,
          state: 'applied',
          done: true,
          peers: { Engine: { state: 'applied', applied_at_ms: 50, late: false, reason: null } },
        });
        await expect(wait50).resolves.toMatchObject({ seq: 110, applied_at_ms: 50 });

        // onItsWay uses paused_at_ns & time_epoch (sub-ms 9_999_999n < 10_000_000n stays onItsWay=true)
        const session = getLowClient(ctx.front).session.session.get()!;
        expect(
          onItsWay({
            ...session,
            lastCommand: {
              name: 'step',
              accepted: true,
              message: null,
              ms: 10,
              atMs: 10,
              id: 1,
              timeEpoch: 5,
              seq: 99,
            },
            launcherState: {
              ...session.launcherState!,
              paused: true,
              holding: false,
              paused_at_ms: 10,
              paused_at_ns: 9_999_999n,
              time_epoch: 5,
            },
          }),
        ).toBe(true);
        ctx.front.close();
      }

      // 5. writeVariables post-POST pause escalation -> unknown, while confirmed late stays refused with operation
      {
        const ctx = await setupRun(stateEvent(1));
        const wBatch = ctx.front.writeVariables({ 'Engine.rpm': 88 }).catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 120 });
        await vi.advanceTimersByTimeAsync(0);
        ctx.send(
          event(
            { ...pausedState(2, 40), paused_at_ns: 40_000_000, time_epoch: 2, holding: false },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(await wBatch).toMatchObject({
          code: 'run-paused',
          outcome: 'unknown',
          operation: { run_id: 'x-1', seq: 120 },
        });

        // Resume -> confirmed late settlement stays outcome: 'refused' with operation attached
        ctx.send(event({ ...stateEvent(3), time_epoch: 3 }, 'x-1'));
        await vi.advanceTimersByTimeAsync(0);
        const wLate = ctx.front
          .writeVariables({ 'Engine.rpm': 89 }, { atMs: 10, late: 'reject' })
          .catch((e: unknown) => e);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 121 });
        await vi.advanceTimersByTimeAsync(0);
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 121,
          state: 'late',
          done: true,
          peers: {
            Engine: { state: 'late', applied_at_ms: null, late: true, reason: 'missed' },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(await wLate).toMatchObject({
          code: 'late',
          outcome: 'refused',
          operation: { run_id: 'x-1', seq: 121, state: 'late' },
        });
        ctx.front.close();
      }
    });

    it('C3B-B1: public index does not re-export internal write-outcome helpers', () => {
      expect('failedOutcome' in publicIndex).toBe(false);
      expect('normalizeOperationDetail' in publicIndex).toBe(false);
    });

    it('C3B-B2: same-WS-batch [operation(done:true, applied), event(state: paused)] resolves applied on both v.write() and q.applied()', async () => {
      const ctx = await setupRun(stateEvent(1));
      const v = ctx.front.variable('Engine.rpm');

      // 1. v.write() awaiting applied when [operation(applied), event(paused)] arrive in one WS batch
      const writeP = v.write(42);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 201 });
      await vi.advanceTimersByTimeAsync(0);
      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 201,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 15, late: false, reason: null } },
      });
      ctx.send(
        event(
          { ...pausedState(2, 15), paused_at_ns: 15_000_000, time_epoch: 2, holding: false },
          'x-1',
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      await expect(writeP).resolves.toMatchObject({ seq: 201, applied_at_ms: 15 });

      // Resume and test standalone q.applied() with the same single-batch race
      ctx.send(event({ ...stateEvent(3), time_epoch: 3 }, 'x-1'));
      await vi.advanceTimersByTimeAsync(0);
      const enqP = v.enqueue(43);
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 202 });
      const q = await enqP;
      const appP = q.applied();
      ctx.send({
        type: 'operation',
        run_id: 'x-1',
        seq: 202,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 25, late: false, reason: null } },
      });
      ctx.send(
        event(
          { ...pausedState(4, 25), paused_at_ns: 25_000_000, time_epoch: 4, holding: false },
          'x-1',
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      await expect(appP).resolves.toMatchObject({ seq: 202, applied_at_ms: 25 });
      ctx.front.close();
    });

    it('C3B-B4: scheduled atMs <= paused_at with 0 steps rejects run-paused immediately, and pausedAtNs fallback honors advance when time_epoch is absent', async () => {
      // 1. Paused at 100ms, time_epoch: 3; scheduled atMs: 80 with 0 steps -> immediate run-paused/refused
      {
        const ctx = await setupRun({
          ...pausedState(3, 100),
          paused_at_ns: 100_000_000,
          time_epoch: 3,
          holding: false,
        });
        const v = ctx.front.variable('Engine.rpm');
        const enqP = v.enqueue(50, { atMs: 80, late: 'apply' });
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 301 });
        const q = await enqP;

        // Zero steps occurred -> must reject immediately without waiting for timeoutMs
        let settled = false;
        const appP = q.applied({ timeoutMs: 5000 }).catch((e: unknown) => {
          settled = true;
          return e;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(true);
        expect(await appP).toMatchObject({
          code: 'run-paused',
          outcome: 'refused',
          operation: { run_id: 'x-1', seq: 301 },
        });

        // After advancing 1 step (time_epoch 3 -> 4, paused_at 110ms >= 80ms), q.applied() waits and resolves
        ctx.send(
          event(
            { ...pausedState(4, 110), paused_at_ns: 110_000_000, time_epoch: 4, holding: false },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);
        const appAfterStep = q.applied({ timeoutMs: 5000 });
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 301,
          state: 'applied',
          done: true,
          peers: { Engine: { state: 'applied', applied_at_ms: 110, late: true, reason: null } },
        });
        await vi.advanceTimersByTimeAsync(0);
        await expect(appAfterStep).resolves.toMatchObject({ seq: 301, applied_at_ms: 110 });
        ctx.front.close();
      }

      // 2. time_epoch absent, paused_at_ns advances 10ms -> 20ms -> immediate write waits instead of false run-paused
      {
        const initialPaused = {
          running: true,
          paused: true,
          holding: false,
          paused_at_ms: 10,
          paused_at_ns: 10_000_000,
          speed: 1,
          pacing: 'on-time',
        };
        const ctx = await setupRun(initialPaused);
        const v = ctx.front.variable('Engine.rpm');
        const enqP = v.enqueue(55);
        ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 302 });
        const q = await enqP;

        ctx.send(
          event(
            {
              ...initialPaused,
              paused_at_ms: 20,
              paused_at_ns: 20_000_000,
            },
            'x-1',
          ),
        );
        await vi.advanceTimersByTimeAsync(0);

        let rejected: unknown = null;
        const appP = q.applied({ timeoutMs: 5000 }).catch((e: unknown) => {
          rejected = e;
          throw e;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(rejected).toBeNull();
        ctx.send({
          type: 'operation',
          run_id: 'x-1',
          seq: 302,
          state: 'applied',
          done: true,
          peers: { Engine: { state: 'applied', applied_at_ms: 20, late: false, reason: null } },
        });
        await vi.advanceTimersByTimeAsync(0);
        await expect(appP).resolves.toMatchObject({ seq: 302, applied_at_ms: 20 });
        ctx.front.close();
      }
    });

    it('C3B-B5: huge finite atMs (1e305) never throws RangeError in q.applied() or onItsWay() / Front derived stores', async () => {
      const ctx = await setupRun({
        ...pausedState(1, 10),
        paused_at_ns: 10_000_000,
        time_epoch: 1,
        holding: false,
      });
      const v = ctx.front.variable('Engine.rpm');
      const enqP = v.enqueue(50, { atMs: 1e305 });
      ctx.http.expectOne('api/write').flush({ run_id: 'x-1', operation: 305 });
      const q = await enqP;

      let syncError: unknown = null;
      let appPromise: Promise<unknown> | null = null;
      try {
        appPromise = q.applied({ timeoutMs: 100 });
      } catch (err) {
        syncError = err;
      }
      expect(syncError).toBeNull();
      expect(await appPromise!.catch((e: unknown) => e)).toMatchObject({
        code: 'run-paused',
        outcome: 'refused',
        operation: { run_id: 'x-1', seq: 305 },
      });

      // onItsWay() direct check + Front derived stores on run_until(1e305)
      const hugeSession = {
        ...getLowClient(ctx.front).session.session.get()!,
        lastCommand: {
          id: 1,
          name: 'run_until',
          accepted: true,
          message: null,
          ms: null,
          atMs: 1e305,
          seq: 1,
          timeEpoch: 1,
        },
        launcherState: {
          ...getLowClient(ctx.front).session.session.get()!.launcherState!,
          paused: true,
          holding: false,
          paused_at_ms: 10,
          paused_at_ns: 10_000_000n,
          time_epoch: 1,
        },
      };
      expect(() => onItsWay(hugeSession)).not.toThrow();
      expect(onItsWay(hugeSession)).toBe(true);

      // Deliver run_until command with at_ms: 1e305; onError throws if any derived store crashes
      ctx.send({
        type: 'event',
        run_id: 'x-1',
        event: {
          type: 'command',
          id: 9,
          command: 'run_until',
          accepted: true,
          at_ms: 1e305,
          time_epoch: 1,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.front.clock.get().sim_ms).toBe(10);
      ctx.front.close();
    });

    it('C3B-OCD1: POST /api/write 503 shutting-down without detail produces refused on Front writes while mutated:true stays unknown', async () => {
      const ctx = await setupRun(stateEvent(1));
      const v = ctx.front.variable('Engine.rpm');

      const pRefused = v.write(11).catch((e: unknown) => e);
      ctx.http.expectOne('api/write').flush(
        {
          error: {
            code: 'shutting-down',
            message: 'the GUI server is stopping: start it again to go on',
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      expect(await pRefused).toMatchObject({
        code: 'shutting-down',
        outcome: 'refused',
      });

      const pMutated = v.write(12).catch((e: unknown) => e);
      ctx.http.expectOne('api/write').flush(
        {
          error: {
            code: 'shutting-down',
            message: 'the GUI server is stopping',
            detail: { mutated: true },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      expect(await pMutated).toMatchObject({
        code: 'shutting-down',
        outcome: 'unknown',
      });
      ctx.front.close();
    });

    it('pins peer targets at creation time without rebind on restart, handles partial multi-peer rejection, refuses missing targets, and never auto-resends on 504/502/disconnect', async () => {
      const rig = await harness.open();
      const twoPeerVars = (
        engineTarget: { incarnation?: string; connection_id?: number },
        brakeTarget: { incarnation?: string; connection_id?: number },
      ) => ({
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            ...engineTarget,
            variables: [makeVarDef('engine.offset', { min: 0, max: 100 })],
          },
          {
            name: 'Brake',
            connected: true,
            step0_eligible: true,
            ...brakeTarget,
            variables: [makeVarDef('brake.on', { type: 'bool' })],
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
        operations_open_omitted: 0,
      });

      // 1) Missing target identity -> refused BEFORE transport across enqueue, write, enqueueVariables, writeLatest.
      await rig.deliver(
        helloMsg({
          session: {
            ...summary({ launcher_state: stateEvent(1) }),
            variables: twoPeerVars({}, { incarnation: 'inc-B1', connection_id: 1 }),
          },
          allowed: serverAllowed(1, alreadyRunning, ok),
        }),
        { type: 'synced', run_id: '1', last_seq: null },
      );
      const engineVar = rig.front.variable('Engine.engine.offset');
      const brakeVar = rig.front.variable('Brake.brake.on');
      await expect(engineVar.enqueue(10)).rejects.toMatchObject({
        code: 'missing-target',
        outcome: 'refused',
      });
      await expect(engineVar.write(10)).rejects.toMatchObject({
        code: 'missing-target',
        outcome: 'refused',
      });
      await expect(
        rig.front.enqueueVariables({ 'Engine.engine.offset': 10, 'Brake.brake.on': true }),
      ).rejects.toMatchObject({
        code: 'missing-target',
        outcome: 'refused',
      });
      engineVar.writeLatest(10);
      rig.http.expectNone('api/write');

      // 2) Publish valid target identities for Engine (inc-E1, 1) and Brake (inc-B1, 1).
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: twoPeerVars(
          { incarnation: 'inc-E1', connection_id: 1 },
          { incarnation: 'inc-B1', connection_id: 1 },
        ),
      });

      // Queue write #1 (in-flight), then create write #2 while Brake is STILL (inc-B1, 1).
      const blockerP = engineVar.enqueue(1);
      const blockerReq = rig.http.expectOne('api/write');
      const batchP = rig.front.enqueueVariables({
        'Engine.engine.offset': 40,
        'Brake.brake.on': true,
      });
      rig.http.verify();

      // Before blocker finishes, Brake restarts to (inc-B2, 2)!
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: twoPeerVars(
          { incarnation: 'inc-E1', connection_id: 1 },
          { incarnation: 'inc-B2', connection_id: 2 },
        ),
      });

      // Blocker settles HTTP -> batchP dispatches with Brake's ORIGINAL (inc-B1, 1), NOT (inc-B2, 2)!
      blockerReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await blockerP;
      const batchReq = rig.http.expectOne('api/write');
      expect(batchReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 40 }, Brake: { 'brake.on': true } },
        targets: {
          Engine: { incarnation: 'inc-E1', connection_id: 1 },
          Brake: { incarnation: 'inc-B1', connection_id: 1 },
        },
      });

      // 3) Partial multi-peer rejection: Engine queued -> applied, stale Brake invalid (applied_writes: 0).
      batchReq.flush({
        run_id: '1',
        operation: 2,
        all_queued: false,
        operation_record: {
          seq: 2,
          state: 'queued',
          done: false,
          peers: {
            Engine: {
              state: 'queued',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
            Brake: {
              state: 'invalid',
              applied_at_ms: null,
              late: false,
              reason: 'target connection changed',
              applied_writes: 0,
              failed_write: null,
            },
          },
        },
      });
      const queuedBatch = await batchP;
      const appliedWait = queuedBatch.applied().catch((e: unknown) => e);
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 2,
        state: 'mixed',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 20,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      });
      expect(await appliedWait).toMatchObject({
        code: 'mixed',
        operation: {
          seq: 2,
          peers: {
            Engine: { state: 'applied', applied_writes: 1 },
            Brake: { state: 'invalid', applied_writes: 0 },
          },
        },
      });
      expect(engineVar.get()).toMatchObject({
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 2, at_ms: 20 },
        problem: null,
      });
      expect(brakeVar.get()).toMatchObject({
        write_phase: 'not-applied',
        write_status: { kind: 'failed', code: 'invalid', seq: 2, phase: 'not-applied' },
        problem: { code: 'invalid', message: 'target connection changed' },
      });
      rig.http.verify(); // Zero auto-resend!

      // 4) Next valid write to Brake after restart captures (inc-B2, 2) and succeeds.
      const freshBrakeP = brakeVar.write(false);
      const freshBrakeReq = rig.http.expectOne('api/write');
      expect(freshBrakeReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { 'brake.on': false } },
        targets: { Brake: { incarnation: 'inc-B2', connection_id: 2 } },
      });
      freshBrakeReq.flush({ run_id: '1', operation: 3, all_queued: true });
      await rig.deliver({
        type: 'operation',
        run_id: '1',
        seq: 3,
        state: 'applied',
        done: true,
        peers: {
          Brake: {
            state: 'applied',
            applied_at_ms: 30,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      await expect(freshBrakeP).resolves.toMatchObject({ seq: 3, applied_at_ms: 30 });
      expect(brakeVar.get()).toMatchObject({ write_phase: 'applied', problem: null });

      // 5) Unknown HTTP responses (504, 502) and WS disconnect settle outcome: 'unknown' with 0 auto-resend.
      const p504 = engineVar.write(51).catch((e: unknown) => e);
      rig.http
        .expectOne('api/write')
        .flush(
          { error: { code: 'write-timeout', message: 'timed out waiting for ECU' } },
          { status: 504, statusText: 'Gateway Timeout' },
        );
      expect(await p504).toMatchObject({ code: 'write-timeout', outcome: 'unknown' });
      expect(engineVar.get().write_phase).toBe('unknown');
      rig.http.verify();

      const p502 = engineVar.write(52).catch((e: unknown) => e);
      rig.http
        .expectOne('api/write')
        .flush(
          { error: { code: 'write-failed', message: 'control link lost' } },
          { status: 502, statusText: 'Bad Gateway' },
        );
      expect(await p502).toMatchObject({ code: 'write-failed', outcome: 'unknown' });
      expect(engineVar.get().write_phase).toBe('unknown');
      rig.http.verify();

      const pDisconnect = engineVar.write(53).catch((e: unknown) => e);
      rig.http.expectOne('api/write');
      rig.socket.fail();
      expect(await pDisconnect).toMatchObject({ code: 'disconnected', outcome: 'unknown' });
      expect(engineVar.get().write_phase).toBe('unknown');
      rig.http.verify();
    });
  });
});
