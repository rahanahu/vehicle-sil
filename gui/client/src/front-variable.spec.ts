import { ActionError } from './front-types';
import { noteOf, noteReasonOf } from './front-variable';
import { HttpError } from './http';
import { parseProtocolJson } from './protocol';
import { type ValueCondition, valueCondition } from './variable-state';
import { WatchRegistry } from './variables-watches';
import {
  Rig,
  alreadyRunning,
  pausedState,
  refusal,
  serverAllowed,
  stateEvent,
  summary,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';
import { makeVarDef, makeVariablesSummary } from './testing/variables-harness';

describe('the front door: a variable', () => {
  const { event, open, running } = useFrontHarness();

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
              peers: [
                {
                  name: 'Gearbox',
                  connected: true,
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
          session: summary(),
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
        session: '1',
        seq: 7,
        peer: 'Engine',
        name: 'engine.offset',
        value: 0,
        appliedAtMs: 500,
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

      // Competing scheduled writes (atMs: 50 and atMs: 100): writing stays true until BOTH settle!
      const q1Promise = variable.enqueue(25, { atMs: 50 });
      const q2Promise = variable.enqueue(75, { atMs: 100 });
      expect(variable.get().writing).toBe(true);
      expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(2);
      const [req1, req2] = rig.http.requests.splice(0, 2);
      expect(req1.request.body).toMatchObject({
        at_ms: 50,
        writes: { Engine: { 'engine.offset': 25 } },
      });
      expect(req2.request.body).toMatchObject({
        at_ms: 100,
        writes: { Engine: { 'engine.offset': 75 } },
      });
      req1.flush({ run_id: '1', operation: 10 });
      req2.flush({ run_id: '1', operation: 11 });
      const [q1, q2] = await Promise.all([q1Promise, q2Promise]);
      expect(q1).toMatchObject({
        session: '1',
        seq: 10,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
      });
      expect(q2).toMatchObject({
        session: '1',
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
        session: '1',
        seq: 10,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
        appliedAtMs: 50,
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
        session: '1',
        seq: 11,
        peer: 'Engine',
        name: 'engine.offset',
        value: 75,
        appliedAtMs: 100,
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
      await expect(p2).resolves.toMatchObject({ seq: 20, appliedAtMs: 100 });
      expect(variable.get()).toMatchObject({ writing: false, problem: null });

      // 3) Competing enqueued writes + VariableBinder slider write clear stale problem on subsequent applied
      const wFailP = variable.enqueue(10, { atMs: 50 });
      const wPassP = variable.enqueue(20, { atMs: 150 });
      rig.http.requests[0].flush({ run_id: '1', operation: 21 });
      rig.http.requests[1].flush({ run_id: '1', operation: 22 });
      rig.http.requests.splice(0, 2);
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
      await expect(passWait).resolves.toMatchObject({ seq: 22, appliedAtMs: 150 });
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
        peers: { Engine: { state: 'rejected', applied_at_ms: null, late: false, reason: 'no' } },
      });
      await expect(wFail2.applied()).rejects.toMatchObject({
        code: 'rejected',
        outcome: 'refused',
      });
      expect(variable.get().problem?.code).toBe('rejected');

      const binder = rig.front.low.variables.bind({ peer: 'Engine', name: 'engine.offset' });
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
          },
        },
        event(stateEvent(1), '2'),
      );
      expect(await run1Applied).toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      expect(variable.get()).toMatchObject({ writing: false, problem: null });

      // 5) Server restart during WS reconnect backoff includes stale instance in POST api/write -> 409 session-changed
      rig.socket.fail();
      await rig.turn();
      const staleWrite = variable.write(77);
      const staleReq = rig.http.expectOne('api/write');
      expect(staleReq.request.body).toEqual({
        run_id: '2',
        instance: 'x',
        writes: { Engine: { 'engine.offset': 77 } },
      });
      staleReq.flush(
        {
          error: {
            code: 'session-changed',
            message: 'the server instance has changed',
            detail: null,
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(staleWrite).rejects.toMatchObject({
        code: 'session-changed',
        outcome: 'refused',
      });
    });

    it('exposes WriteStatus queued.value while paused and supports front.enqueueVariables / front.writeVariables with ActionError', async () => {
      const rig = await running(pausedState(1));
      await rig.deliver({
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
        },
      });

      // 1. Paused single-variable enqueue exposes write_status = { kind: 'queued', seq, value } until stepped
      const offset = rig.front.variable('Engine.engine.offset');
      const seenStatuses: unknown[] = [];
      const unsub = offset.subscribe((v) => seenStatuses.push(v.write_status));
      const qSingleP = offset.enqueue(42.5);
      expect(offset.get().write_status).toEqual({ kind: 'sending' });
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
        appliedAtMs: 510,
        value: 42.5,
      });
      expect(offset.get().write_status).toEqual({ kind: 'applied', atMs: 510 });
      expect(seenStatuses).toContainEqual({ kind: 'queued', seq: 31, value: 42.5 });
      unsub();

      // 2. front.enqueueVariables & front.writeVariables accept both peer-grouped (busGateWritesForMode) and flat 'Peer.var'
      const rxVar = rig.front.variable('Engine.ecu.bus.CAN1.rx');
      const batchQPromise = rig.front.enqueueVariables({
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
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
      });
      batchReq.flush({ run_id: '1', operation: 32 });
      const batchQueued = await batchQPromise;
      expect(batchQueued).toMatchObject({ session: '1', seq: 32 });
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
      expect(rxVar.get().write_status).toEqual({ kind: 'applied', atMs: 520 });

      // 3. writeVariables resolves once applied and maps validation + server refusals to ActionError without polluting status.problem
      const writeAllP = rig.front.writeVariables({ 'Engine.engine.offset': 100 });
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
        rig.front.enqueueVariables({ Engine: { 'engine.offset': 1 }, 'Engine.engine.offset': 2 }),
      ).rejects.toEqual(
        expect.objectContaining({
          name: 'ActionError',
          code: 'invalid-argument',
          outcome: 'refused',
        }),
      );

      const refusedP = rig.front.writeVariables({ 'Engine.engine.offset': 5 });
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

      const binding = rig.front.low.variables.bind(
        { peer: 'Engine', name: 'engine.offset' },
        { visible: true },
      );
      const variable = rig.front.variable('Engine.engine.offset');

      // 1. Settle a VariableBinder write first so bound.writeStatus stays { kind: 'applied', atMs: 200 }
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
      expect(binding.state.get().writeStatus).toEqual({ kind: 'applied', atMs: 200 });
      expect(variable.get().write_status).toEqual({ kind: 'applied', atMs: 200 });

      // 2. Subsequent front.variable().enqueue() must override the stale binder status through sending -> queued -> applied
      const q1P = variable.enqueue(25);
      expect(variable.get().write_status).toEqual({ kind: 'sending' });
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
      expect(variable.get().write_status).toEqual({ kind: 'applied', atMs: 310 });

      // 3. Subsequent front.enqueueVariables() failure also overrides the stale binder status
      const q2P = rig.front.enqueueVariables({ 'Engine.engine.offset': 50 });
      expect(variable.get().write_status).toEqual({ kind: 'sending' });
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
      expect(variable.get().write_status).toEqual({
        kind: 'failed',
        code: 'late',
        message: 'missed step',
      });
      expect(variable.get().problem).toEqual({ code: 'late', message: 'missed step' });

      // 4. A newer VariableBinder transition clears the FrontVariable override and takes precedence again
      binding.write(75);
      expect(variable.get().write_status).toEqual({ kind: 'sending' });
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
      const timedOutWrite = variable.write(15).catch((e: unknown) => e);
      rig.http.expectOne('api/write').fail(HttpError.noAnswer('POST', 'api/write', 10_000));
      await expect(timedOutWrite).resolves.toMatchObject({ code: 'no-answer', outcome: 'unknown' });
      expect(variable.get().write_status.kind).toBe('no-answer');
      expect(variable.get().problem?.code).toBe('no-answer');

      // 2. Also enqueue an in-flight write on instance 'x', run_id '1'
      const interruptedWrite = variable.write(25).catch((e: unknown) => e);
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
        [{ kind: 'unavailable', status: 'off' }, 'unavailable'],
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
});
