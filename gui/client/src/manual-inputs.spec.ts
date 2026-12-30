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
const pausedAt = (rev: number, timeEpoch: number, ms = 100, holding = false) =>
  stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: ms,
      paused_at_ns: ms * 1_000_000,
      time_epoch: timeEpoch,
      holding,
    },
    pauses,
  );
const variables = makeVariablesSummary([
  {
    name: 'Engine',
    connected: true,
    variables: [
      makeVarDef('input.throttle', { min: 0, max: 100 }),
      makeVarDef('parameter.bias', { role: 'parameter' }),
    ],
  },
  { name: 'Brake', connected: true, variables: [makeVarDef('input.on', { type: 'bool' })] },
]);
const ended = {
  type: 'session',
  session: summary({
    state: 'ended',
    phase: 'ended',
    launcher: { ...summary().launcher, running: false, process_alive: false, exit_code: 0 },
  }),
};
const throttle = 'Engine.input.throttle';
const brake = 'Brake.input.on';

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

describe('screen manual inputs', () => {
  const { open, event } = useFrontHarness();

  async function start(state: unknown = pausedAt(1, 1)) {
    const rig = await open();
    await rig.deliver(helloMsg({ session: summary({ variables }) }), event(state), makeSynced());
    return rig;
  }

  it('refuses an ordinary edit until variables sync even when already paused at zero', async () => {
    const rig = await open();
    await rig.deliver(
      helloMsg({ session: summary({ variables: makeVariablesSummary([], 'connecting') }) }),
      event(pausedAt(1, 1, 0, true)),
      makeSynced(),
    );
    const manual = rig.front.createManualInputs();
    expect(rig.front.status.get().run).toBe('paused');
    expect(rig.front.variable(throttle).get()).toMatchObject({
      can_write: false,
      why: { code: 'not-ready' },
    });
    expect(manual.write(throttle, 45)).toBe(false);
    await rig.deliver({ type: 'variables', run_id: '1', variables });
    expect(manual.pending(throttle)).toBeNull();
    expect(manual.write(throttle, 65)).toBe(true);
    expect(manual.pending(throttle)).toBe(65);
    rig.http.verify();
    manual.close();
  });

  it.each(['direct', 'range'])('cancels deferred %s writes on screen close', async (mode) => {
    const rig = await start(stateEvent(1, { time_epoch: 1 }));
    const manual = rig.front.createManualInputs();
    const input = Object.assign(new EventTarget(), {
      valueAsNumber: 20,
      value: '20',
      min: '0',
      max: '100',
      step: '1',
      disabled: false,
    });
    const unbind = rig.front.variable(throttle).bindRange(input, { manual });
    function send(value: number) {
      if (mode === 'direct') return manual.write(throttle, value);
      input.valueAsNumber = value;
      return input.dispatchEvent(new Event('input'));
    }
    send(20);
    const first = rig.http.expectOne('api/write');
    send(80);
    rig.http.verify();
    unbind();
    manual.close();
    first.flush({ run_id: '1', operation: 1, all_queued: true });
    await rig.turn();
    rig.http.verify();
  });

  it.each(['step', 'resume'] as const)(
    'sends only final edits as one batch before %s',
    async (op) => {
      const rig = await start();
      const manual = rig.front.createManualInputs();
      expect(manual.write(throttle, 20)).toBe(true);
      expect(manual.write(throttle, 50)).toBe(true);
      expect(manual.write(throttle, 80)).toBe(true);
      expect(manual.write(brake, true)).toBe(true);
      expect(manual.pending(throttle)).toBe(80);
      expect(rig.front.variable(throttle).get().value).toBeNull();
      rig.http.verify();

      const advance = op === 'step' ? manual.step(10) : manual.resume();
      const write = rig.http.expectOne('api/write');
      expect(write.request.body).toMatchObject({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'input.throttle': 80 }, Brake: { 'input.on': true } },
      });
      expect(manual.pending(throttle)).toBeNull();
      expect(manual.busy).toBe(true);
      expect(manual.write(throttle, 100)).toBe(false);
      await expect(manual.resume()).rejects.toMatchObject({ code: 'busy' });
      rig.http.verify();
      write.flush({ run_id: '1', operation: 4, all_queued: true });
      await rig.turn();
      const time = rig.http.expectOne('api/time');
      expect(time.request.body).toMatchObject({ command: op, run_id: '1', instance: 'x' });
      time.flush(decision(op, 2, op === 'step' ? 110 : undefined));
      await rig.deliver(
        event(op === 'step' ? pausedAt(2, 2, 110) : stateEvent(2, { time_epoch: 2 })),
      );
      await advance;
      expect(manual.busy).toBe(false);
      rig.http.verify();
      manual.close();
    },
  );

  it('keeps another screen’s Step independent and discards edits when that Step advances the epoch', async () => {
    const rig = await start();
    const edits = rig.front.createManualInputs();
    const other = rig.front.createManualInputs();
    expect(edits.write(throttle, 80)).toBe(true);
    const advance = other.step(10);
    rig.http.expectOne('api/time').flush(decision('step', 2, 110));
    rig.http.verify();
    expect(edits.pending(throttle)).toBe(80);
    await rig.deliver(event(pausedAt(2, 2, 110)));
    await advance;
    expect(edits.pending(throttle)).toBeNull();
    expect(edits.discarded).toBe(true);
    expect(other.discarded).toBe(false);
    expect(edits.write(throttle, 60)).toBe(true);
    expect(edits.discarded).toBe(false);
    await rig.deliver(event(stateEvent(3, { time_epoch: 3 })));
    expect(edits.discarded).toBe(true);
    rig.socket.close();
    expect(edits.discarded).toBe(false);
    edits.close();
    other.close();
  });

  it('clears a discard notice when the same Run ends', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 60)).toBe(true);
    await rig.deliver(event(pausedAt(2, 2, 110)));
    expect(manual.discarded).toBe(true);
    await rig.deliver(ended);
    expect(rig.front.status.get().run_id).toBe('1');
    expect(manual.discarded).toBe(false);
    manual.close();
  });

  it('never reports a changed pause point when stopping with an unsent draft', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 60)).toBe(true);
    const notices: boolean[] = [];
    const unsubscribe = manual.changes.subscribe(() => notices.push(manual.discarded));
    await rig.deliver(
      event(stateEvent(2, { phase: 'stopping', stop: { requests: 1, by: 'control_server' } })),
    );
    expect(rig.front.status.get().run).toBe('stopping');
    expect(manual.pending(throttle)).toBeNull();
    expect(manual.discarded).toBe(false);
    await rig.deliver(ended);
    expect(manual.discarded).toBe(false);
    expect(notices).not.toContain(true);
    rig.http.verify();
    unsubscribe();
    manual.close();
  });

  it.each([false, undefined])(
    'blocks advancement and consumes the batch when all_queued is %s',
    async (allQueued) => {
      const rig = await start();
      const manual = rig.front.createManualInputs();
      manual.write(throttle, 80);
      manual.write(brake, true);
      const advance = manual.step(10);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4, all_queued: allQueued });
      await expect(advance).rejects.toMatchObject({ code: 'write-not-queued', outcome: 'unknown' });
      expect(manual.pending(brake)).toBeNull();
      rig.http.verify();

      expect(manual.queuedFailure).toBeNull();
      expect(manual.discarded).toBe(false);
      const deliberateRetry = manual.step(10);
      rig.http.expectOne('api/time').flush(decision('step', 2, 110));
      await rig.deliver(event(pausedAt(2, 2, 110)));
      await deliberateRetry;
      rig.http.verify();
      manual.close();
    },
  );

  it.each(['step', 'resume'] as const)(
    'keeps the write receipt when another screen wins before %s',
    async (op) => {
      const rig = await start();
      const manual = rig.front.createManualInputs();
      manual.write(throttle, 80);
      const advance = op === 'step' ? manual.step(10) : manual.resume();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 10, all_queued: true });
      await rig.turn();
      rig.http
        .expectOne('api/time')
        .flush(
          { error: { code: 'epoch-mismatch', message: 'another step won' } },
          { status: 409, statusText: 'Conflict' },
        );
      await expect(advance).rejects.toMatchObject({
        code: 'epoch-mismatch',
        outcome: 'unknown',
        operation: { run_id: '1', seq: 10 },
      });
      expect(manual.pending(throttle)).toBeNull();
      expect(manual.discarded).toBe(false);
      expect(manual.queuedFailure).toMatchObject({
        op,
        error: { outcome: 'unknown', operation: { seq: 10 } },
      });
      await rig.deliver(
        op === 'step' ? ended : { type: 'session', session: summary({ variables }, '2') },
      );
      expect(manual.queuedFailure).toBeNull();
      rig.http.verify();
      manual.close();
    },
  );

  it('refuses an invalid Step before consuming or sending edits', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    manual.write(throttle, 80);
    await expect(manual.step(10.5)).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(manual.step(5001)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(manual.pending(throttle)).toBe(80);
    rig.http.verify();
    manual.close();
  });

  it('does not send time after a newer pause or after the screen closes during write admission', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    manual.write(throttle, 80);
    const advance = manual.step(10);
    const write = rig.http.expectOne('api/write');
    await rig.deliver(event(pausedAt(2, 2, 110)));
    write.flush({ run_id: '1', operation: 4, all_queued: true });
    await expect(advance).rejects.toMatchObject({
      code: 'epoch-mismatch',
      outcome: 'unknown',
      operation: { run_id: '1', seq: 4 },
    });
    rig.http.verify();

    manual.write(throttle, 40);
    const next = manual.resume();
    const nextWrite = rig.http.expectOne('api/write');
    manual.close();
    nextWrite.flush({ run_id: '1', operation: 5, all_queued: true });
    await expect(next).rejects.toMatchObject({ code: 'closed' });
    rig.http.verify();
  });

  it('rechecks the paused stop point when a buffered batch reaches the front of the write queue', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    const existing = rig.front.variable(throttle).enqueue(20);
    const firstWrite = rig.http.expectOne('api/write');
    expect(manual.write(throttle, 80)).toBe(true);
    const advance = manual.step(10);
    rig.http.verify();
    await rig.deliver(event(pausedAt(2, 2, 110)));
    firstWrite.flush({ run_id: '1', operation: 4 });
    await existing;
    await expect(advance).rejects.toMatchObject({ code: 'epoch-mismatch' });
    rig.http.verify();
    manual.close();
  });

  it('rechecks screen lifetime immediately before sending time despite a reentrant controls update', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 80)).toBe(true);
    const advance = manual.resume();
    const stop = rig.front.controls.subscribe((controls) => {
      if (controls.resume.reason?.code === 'busy') manual.close();
    });
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4, all_queued: true });
    await expect(advance).rejects.toMatchObject({ code: 'closed' });
    rig.http.verify();
    stop();
  });

  it('discards a draft on Run replacement and refuses an old gesture', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    const pin = manual.capture();
    manual.write(throttle, 80);
    await rig.deliver({ type: 'session', session: summary({ variables }, '2') });
    await rig.deliver(event(pausedAt(2, 1), '2'), { type: 'variables', run_id: '2', variables });
    expect(manual.pending(throttle)).toBeNull();
    expect(manual.discarded).toBe(false);
    expect(manual.write(throttle, 60, pin)).toBe(false);
    expect(rig.front.status.get()).toMatchObject({ link: 'online', run: 'paused', run_id: '2' });
    expect(rig.front.variable(throttle).get()).toMatchObject({ can_write: true, why: null });
    expect(manual.write(throttle, 60)).toBe(true);
    expect(manual.pending(throttle)).toBe(60);
    rig.http.verify();
    manual.close();
  });

  it('discards a draft when the connection is lost', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 60)).toBe(true);
    rig.socket.close();
    expect(manual.pending(throttle)).toBeNull();
    rig.http.verify();
    manual.close();
  });

  it('keeps running writes and explicit paused enqueue on their original paths', async () => {
    const rig = await start(stateEvent(1, { time_epoch: 1 }));
    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 20)).toBe(true);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    expect(manual.pending(throttle)).toBeNull();
    await rig.deliver(event(pausedAt(2, 2)));
    const explicit = rig.front.variable(throttle).enqueue(50);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await expect(explicit).resolves.toMatchObject({ seq: 5 });
    expect(manual.pending(throttle)).toBeNull();
    manual.close();
  });

  it('buffers ordinary edits during the initial hold and rejects writes while a scenario owns input', async () => {
    const rig = await start(pausedAt(1, 1, 0, true));
    const manual = rig.front.createManualInputs();
    expect(manual.stage(throttle, 80)).toBe('staged');
    expect(manual.pending(throttle)).toBe(80);
    expect(manual.write('Engine.parameter.bias', 3)).toBe(true);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    rig.http.verify();
    await rig.deliver(
      event(
        stateEvent(
          2,
          {
            paused: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 2,
            scenario: true,
          },
          { ...pauses, write: refusal('scenario-running', 'scenario controls inputs') },
        ),
      ),
    );
    expect(manual.pending(throttle)).toBeNull();
    expect(manual.stage(throttle, 100)).toBe('refused');
    rig.http.verify();
    manual.close();
  });

  it.each(['step', 'resume'] as const)(
    'pins peer target identity at stage time and never rebinds if a peer restarts before %s',
    async (op) => {
      const rig = await start();
      const manual = rig.front.createManualInputs();
      expect(manual.stage(throttle, 80)).toBe('staged');
      expect(manual.stage(brake, true)).toBe('staged');

      // Brake restarts (new incarnation + connection_id) while paused; Engine stays on its original target.
      const restartedVariables = makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine',
          connection_id: 1,
          variables: [
            makeVarDef('input.throttle', { min: 0, max: 100 }),
            makeVarDef('parameter.bias', { role: 'parameter' }),
          ],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-restarted',
          connection_id: 2,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]);
      await rig.deliver({ type: 'variables', run_id: '1', variables: restartedVariables });

      // Flush MUST send Brake's original stage-time target (inc-Brake, connection_id: 1), NEVER connection_id: 2!
      const advance = op === 'step' ? manual.step(10) : manual.resume();
      const write = rig.http.expectOne('api/write');
      expect(write.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'input.throttle': 80 }, Brake: { 'input.on': true } },
        targets: {
          Engine: { incarnation: 'inc-Engine', connection_id: 1 },
          Brake: { incarnation: 'inc-Brake', connection_id: 1 },
        },
      });

      // Server reports Engine queued and stale Brake invalid (applied_writes: 0), all_queued: false.
      write.flush({
        run_id: '1',
        operation: 12,
        all_queued: false,
        operation_record: {
          seq: 12,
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
              reason: 'stale target',
              applied_writes: 0,
              failed_write: null,
            },
          },
        },
      });
      await expect(advance).rejects.toMatchObject({
        code: 'write-not-queued',
        outcome: 'unknown',
        operation: {
          run_id: '1',
          seq: 12,
          peers: {
            Engine: { state: 'queued' },
            Brake: { state: 'invalid', applied_writes: 0 },
          },
        },
      });
      // Zero time command and zero auto-resend.
      rig.http.verify();

      // Next valid operation: freshly staged edit after restart captures the new target and succeeds.
      expect(manual.stage(brake, false)).toBe('staged');
      const nextAdvance = op === 'step' ? manual.step(10) : manual.resume();
      const nextWrite = rig.http.expectOne('api/write');
      expect(nextWrite.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { 'input.on': false } },
        targets: { Brake: { incarnation: 'inc-Brake-restarted', connection_id: 2 } },
      });
      nextWrite.flush({ run_id: '1', operation: 13, all_queued: true });
      await rig.turn();
      rig.http.expectOne('api/time').flush(decision(op, 2, op === 'step' ? 110 : undefined));
      await rig.deliver(
        event(op === 'step' ? pausedAt(2, 2, 110) : stateEvent(2, { time_epoch: 2 })),
      );
      await nextAdvance;
      rig.http.verify();
      manual.close();
    },
  );

  it('refuses staging when peer target identity is missing or conflicts with an earlier staged edit on the same peer', async () => {
    const rig = await open();
    const missingTargetVars = {
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          variables: [
            makeVarDef('input.throttle', { min: 0, max: 100 }),
            makeVarDef('input.aux', { min: 0, max: 100 }),
          ],
        },
      ],
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
      operations_open_omitted: 0,
    };
    await rig.deliver(
      helloMsg({ session: summary({ variables: missingTargetVars }) }),
      event(pausedAt(1, 1)),
      makeSynced(),
    );
    const manual = rig.front.createManualInputs();
    expect(manual.stage(throttle, 40)).toBe('refused');
    expect(manual.write(throttle, 40)).toBe(false);
    rig.http.verify();

    // Once valid target identity arrives, stage input.throttle under connection_id 1.
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine-1',
          connection_id: 1,
          variables: [
            makeVarDef('input.throttle', { min: 0, max: 100 }),
            makeVarDef('input.aux', { min: 0, max: 100 }),
          ],
        },
      ]),
    });
    expect(manual.stage(throttle, 40)).toBe('staged');

    // Engine reconnects with connection_id 2: staging a DIFFERENT variable on Engine is refused
    // so it never silently upgrades input.throttle's pinned connection_id 1.
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine-1',
          connection_id: 2,
          variables: [
            makeVarDef('input.throttle', { min: 0, max: 100 }),
            makeVarDef('input.aux', { min: 0, max: 100 }),
          ],
        },
      ]),
    });
    expect(manual.stage('Engine.input.aux', 5)).toBe('refused');
    expect(manual.pending(throttle)).toBe(40);
    rig.http.verify();
    manual.close();
  });

  it('tracks pendingTarget across match, disconnect/unknown, incarnation or connection mismatch, and single-var re-edit', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    let changeEvents = 0;
    const stopChanges = manual.changes.subscribe(() => {
      changeEvents += 1;
    });

    expect(manual.pendingTarget(throttle)).toBe('none');
    expect(manual.pendingTarget({ peer: 'Engine', name: 'input.throttle' })).toBe('none');

    // Idle peer updates must not trigger manual.changes.
    const idleChangesBefore = changeEvents;
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine',
          connection_id: 1,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake',
          connection_id: 1,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });
    expect(changeEvents).toBe(idleChangesBefore);

    // Stage throttle under (inc-Engine, 1).
    expect(manual.write(throttle, 40)).toBe(true);
    expect(manual.pendingTarget(throttle)).toBe('match');
    expect(manual.pendingTarget({ peer: 'Engine', name: 'input.throttle' })).toBe('match');
    expect(manual.pendingTarget(brake)).toBe('none');

    // Unrelated peer (Brake) changing while only Engine is staged must not fire manual.changes.
    const beforeUnrelated = changeEvents;
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine',
          connection_id: 1,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-2',
          connection_id: 2,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });
    expect(changeEvents).toBe(beforeUnrelated);
    expect(manual.pendingTarget(throttle)).toBe('match');

    // Engine disconnects -> unknown (notifies changes).
    const beforeDisconnect = changeEvents;
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: false,
          incarnation: 'inc-Engine',
          connection_id: 1,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-2',
          connection_id: 2,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });
    expect(manual.pendingTarget(throttle)).toBe('unknown');
    expect(changeEvents).toBe(beforeDisconnect + 1);

    // Engine reconnects with same incarnation but new connection_id (2) -> mismatch (notifies changes).
    const beforeConnChange = changeEvents;
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine',
          connection_id: 2,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-2',
          connection_id: 2,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });
    expect(manual.pendingTarget(throttle)).toBe('mismatch');
    expect(changeEvents).toBe(beforeConnChange + 1);

    // Single staged variable on Engine: explicit same-value re-edit re-pins to (inc-Engine, 2) -> match.
    expect(manual.write(throttle, 40)).toBe(true);
    expect(manual.pendingTarget(throttle)).toBe('match');

    // Direct connection_id jump (2 -> 3) without disconnect -> mismatch.
    const beforeDirectJump = changeEvents;
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine',
          connection_id: 3,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
      ]),
    });
    expect(manual.pendingTarget(throttle)).toBe('mismatch');
    expect(changeEvents).toBe(beforeDirectJump + 1);

    // Same connection_id (2) after re-edit, but incarnation changes -> mismatch.
    expect(manual.write(throttle, 45)).toBe(true);
    expect(manual.pendingTarget(throttle)).toBe('match');
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine-2',
          connection_id: 3,
          variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
        },
      ]),
    });
    expect(manual.pendingTarget(throttle)).toBe('mismatch');

    // Peer absent from roster -> unknown.
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-2',
          connection_id: 2,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });
    expect(manual.pendingTarget(throttle)).toBe('unknown');

    // Non-ready catalog -> unknown.
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary(
        [
          {
            name: 'Engine',
            connected: true,
            incarnation: 'inc-Engine',
            connection_id: 3,
            variables: [makeVarDef('input.throttle', { min: 0, max: 100 })],
          },
        ],
        'connecting',
      ),
    });
    expect(manual.pendingTarget(throttle)).toBe('unknown');

    // Leaving the pause clears staged edits -> none.
    await rig.deliver(event(pausedAt(2, 2, 110)));
    expect(manual.pendingTarget(throttle)).toBe('none');
    stopChanges();
    manual.close();
    expect(manual.pendingTarget(throttle)).toBe('none');
    rig.http.verify();
  });

  it('identifies stale targets across 2 vars on one ECU + 1 var on another, discards all unsent without sending, re-edits at the same pause, applies once, and keeps another screen independent', async () => {
    const aux = 'Engine.input.aux';
    const initialVars = makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        incarnation: 'inc-Engine-1',
        connection_id: 1,
        variables: [
          makeVarDef('input.throttle', { min: 0, max: 100 }),
          makeVarDef('input.aux', { min: 0, max: 100 }),
        ],
      },
      {
        name: 'Brake',
        connected: true,
        incarnation: 'inc-Brake-1',
        connection_id: 1,
        variables: [makeVarDef('input.on', { type: 'bool' })],
      },
    ]);
    const rig = await open();
    await rig.deliver(
      helloMsg({ session: summary({ variables: initialVars }) }),
      event(pausedAt(1, 1, 100)),
      makeSynced(),
    );

    const screenA = rig.front.createManualInputs();
    const screenB = rig.front.createManualInputs();
    const slider = Object.assign(new EventTarget(), {
      valueAsNumber: 0,
      value: '0',
      min: '0',
      max: '100',
      step: '1',
      disabled: false,
    });
    const unbindSlider = rig.front.variable(throttle).bindRange(slider, { manual: screenA });

    // Stage 2 variables on Engine + 1 variable on Brake in screenA, and 1 variable in screenB.
    expect(screenA.write(throttle, 80)).toBe(true);
    expect(screenA.write(aux, 25)).toBe(true);
    expect(screenA.write(brake, true)).toBe(true);
    expect(screenB.write(brake, false)).toBe(true);
    expect(slider.value).toBe('80');
    expect(screenA.pendingTarget(throttle)).toBe('match');
    expect(screenA.pendingTarget(aux)).toBe('match');
    expect(screenA.pendingTarget(brake)).toBe('match');
    expect(screenB.pendingTarget(brake)).toBe('match');

    // Restart ONLY Engine (new incarnation + connection_id); Brake keeps its original target.
    const restartedEngineVars = makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        incarnation: 'inc-Engine-2',
        connection_id: 2,
        variables: [
          makeVarDef('input.throttle', { min: 0, max: 100 }),
          makeVarDef('input.aux', { min: 0, max: 100 }),
        ],
      },
      {
        name: 'Brake',
        connected: true,
        incarnation: 'inc-Brake-1',
        connection_id: 1,
        variables: [makeVarDef('input.on', { type: 'bool' })],
      },
    ]);
    await rig.deliver({ type: 'variables', run_id: '1', variables: restartedEngineVars });

    // Old targets on Engine are identified as mismatch; Brake remains match.
    expect(screenA.pendingTarget(throttle)).toBe('mismatch');
    expect(screenA.pendingTarget(aux)).toBe('mismatch');
    expect(screenA.pendingTarget(brake)).toBe('match');
    expect(screenB.pendingTarget(brake)).toBe('match');

    // Neither Engine variable can be silently rebound or partially deleted while the other old Engine edit remains.
    expect(screenA.write(throttle, 75)).toBe(false);
    expect(screenA.write(aux, 30)).toBe(false);
    expect(screenA.pending(throttle)).toBe(80);
    expect(screenA.pending(aux)).toBe(25);
    rig.http.verify();

    // Explicit batch discard clears all unsent edits in screenA (including Brake in the same scope)
    // with zero network requests, no time advance, no signal abort, and no effect on screenB.
    expect(screenA.discardPending()).toBe(true);
    expect(screenA.discardPending()).toBe(false);
    expect(screenA.discarded).toBe(false);
    expect(screenA.signal.aborted).toBe(false);
    expect(screenA.pending(throttle)).toBeNull();
    expect(screenA.pending(aux)).toBeNull();
    expect(screenA.pending(brake)).toBeNull();
    expect(screenA.pendingTarget(throttle)).toBe('none');
    expect(screenA.pendingTarget(aux)).toBe('none');
    expect(screenA.pendingTarget(brake)).toBe('none');
    expect(screenB.pending(brake)).toBe(false);
    expect(screenB.pendingTarget(brake)).toBe('match');
    expect(rig.front.clock.get().sim_ms).toBe(100);
    rig.http.verify();

    // Re-edit at the exact same pause point (including through the still-bound range slider, with no re-bind).
    slider.valueAsNumber = 75;
    slider.value = '75';
    slider.dispatchEvent(new Event('input'));
    expect(screenA.pending(throttle)).toBe(75);
    expect(screenA.write(aux, 30)).toBe(true);
    expect(screenA.write(brake, true)).toBe(true);
    expect(screenA.pendingTarget(throttle)).toBe('match');
    expect(screenA.pendingTarget(aux)).toBe('match');
    expect(screenA.pendingTarget(brake)).toBe('match');

    // Step sends ONE write batch targeting Engine's new incarnation/connection and Brake's original target, then ONE step.
    const advance = screenA.step(10);
    const write = rig.http.expectOne('api/write');
    expect(write.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: {
        Engine: { 'input.throttle': 75, 'input.aux': 30 },
        Brake: { 'input.on': true },
      },
      targets: {
        Engine: { incarnation: 'inc-Engine-2', connection_id: 2 },
        Brake: { incarnation: 'inc-Brake-1', connection_id: 1 },
      },
    });
    expect(screenA.pendingTarget(throttle)).toBe('none');
    write.flush({ run_id: '1', operation: 21, all_queued: true });
    await rig.turn();

    const time = rig.http.expectOne('api/time');
    expect(time.request.body).toMatchObject({ command: 'step', run_id: '1', instance: 'x' });
    time.flush(decision('step', 2, 110));
    await rig.deliver(event(pausedAt(2, 2, 110)));
    await advance;
    rig.http.verify();

    // screenB's independent reservation was only discarded when virtual time actually advanced.
    expect(screenB.pending(brake)).toBeNull();
    expect(screenB.discarded).toBe(true);

    unbindSlider();
    screenA.close();
    screenB.close();
  });

  it('does not disrupt in-flight advance, queued writes, applied values, queuedFailure, or running writeLatest when discardPending is called', async () => {
    const rig = await start();
    const manual = rig.front.createManualInputs();
    let changes = 0;
    const stopChanges = manual.changes.subscribe(() => {
      changes += 1;
    });

    // Idle no-op does not fire changes.
    expect(manual.discardPending()).toBe(false);
    expect(changes).toBe(0);

    // An explicit already-queued write stays intact when local staged edits are discarded.
    const explicitQueued = rig.front.variable(brake).enqueue(true);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 31, all_queued: true });
    await expect(explicitQueued).resolves.toMatchObject({ seq: 31 });

    expect(manual.write(throttle, 60)).toBe(true);
    expect(manual.discardPending()).toBe(true);
    expect(rig.front.variable(brake).get().write_status).toMatchObject({
      kind: 'queued',
      seq: 31,
      value: true,
    });
    rig.http.verify();

    // Calling discardPending() while advance() is in flight is a no-op and does NOT abort or fail step().
    expect(manual.write(throttle, 70)).toBe(true);
    const advance = manual.step(10);
    const write = rig.http.expectOne('api/write');
    expect(manual.busy).toBe(true);
    expect(manual.discardPending()).toBe(false);
    expect(manual.signal.aborted).toBe(false);
    write.flush({ run_id: '1', operation: 32, all_queued: true });
    await rig.turn();

    const time = rig.http.expectOne('api/time');
    expect(manual.discardPending()).toBe(false);
    time.flush(
      { error: { code: 'epoch-mismatch', message: 'another step won' } },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(advance).rejects.toMatchObject({
      code: 'epoch-mismatch',
      outcome: 'unknown',
      operation: { run_id: '1', seq: 32 },
    });

    // Explicit discardPending() preserves an existing queuedFailure diagnostic for an already-queued op.
    expect(manual.queuedFailure).not.toBeNull();
    expect(manual.write(throttle, 50)).toBe(true);
    expect(manual.discardPending()).toBe(true);
    expect(manual.queuedFailure).not.toBeNull();
    rig.http.verify();

    // While running, discardPending() does NOT abort deferred immediate writeLatest writes on manual.signal.
    await rig.deliver(event(stateEvent(2, { time_epoch: 2 })));
    expect(manual.write(throttle, 20)).toBe(true);
    const firstRunningWrite = rig.http.expectOne('api/write');
    expect(manual.write(throttle, 80)).toBe(true);
    expect(manual.discardPending()).toBe(false);
    expect(manual.signal.aborted).toBe(false);
    firstRunningWrite.flush({ run_id: '1', operation: 33, all_queued: true });
    await rig.turn();
    const secondRunningWrite = rig.http.expectOne('api/write');
    expect(secondRunningWrite.request.body).toMatchObject({
      writes: { Engine: { 'input.throttle': 80 } },
    });
    secondRunningWrite.flush({ run_id: '1', operation: 34, all_queued: true });
    await rig.turn();
    rig.http.verify();

    stopChanges();
    manual.close();
    expect(manual.discardPending()).toBe(false);
  });

  it('never advances time on partial receipt when 2 vars on a restarted ECU and 1 var on a healthy ECU are submitted without discardPending', async () => {
    const aux = 'Engine.input.aux';
    const initialVars = makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        incarnation: 'inc-Engine-1',
        connection_id: 1,
        variables: [
          makeVarDef('input.throttle', { min: 0, max: 100 }),
          makeVarDef('input.aux', { min: 0, max: 100 }),
        ],
      },
      {
        name: 'Brake',
        connected: true,
        incarnation: 'inc-Brake-1',
        connection_id: 1,
        variables: [makeVarDef('input.on', { type: 'bool' })],
      },
    ]);
    const rig = await open();
    await rig.deliver(
      helloMsg({ session: summary({ variables: initialVars }) }),
      event(pausedAt(1, 1, 100)),
      makeSynced(),
    );

    const manual = rig.front.createManualInputs();
    expect(manual.write(throttle, 80)).toBe(true);
    expect(manual.write(aux, 25)).toBe(true);
    expect(manual.write(brake, true)).toBe(true);

    // Engine restarts while Brake stays on its original target.
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          incarnation: 'inc-Engine-2',
          connection_id: 2,
          variables: [
            makeVarDef('input.throttle', { min: 0, max: 100 }),
            makeVarDef('input.aux', { min: 0, max: 100 }),
          ],
        },
        {
          name: 'Brake',
          connected: true,
          incarnation: 'inc-Brake-1',
          connection_id: 1,
          variables: [makeVarDef('input.on', { type: 'bool' })],
        },
      ]),
    });

    const advance = manual.step(10);
    const write = rig.http.expectOne('api/write');
    expect(write.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: {
        Engine: { 'input.throttle': 80, 'input.aux': 25 },
        Brake: { 'input.on': true },
      },
      targets: {
        Engine: { incarnation: 'inc-Engine-1', connection_id: 1 },
        Brake: { incarnation: 'inc-Brake-1', connection_id: 1 },
      },
    });
    write.flush({
      run_id: '1',
      operation: 41,
      all_queued: false,
      operation_record: {
        seq: 41,
        state: 'queued',
        done: false,
        peers: {
          Engine: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target',
            applied_writes: 0,
            failed_write: null,
          },
          Brake: {
            state: 'queued',
            applied_at_ms: null,
            late: false,
            reason: null,
            applied_writes: null,
            failed_write: null,
          },
        },
      },
    });
    await expect(advance).rejects.toMatchObject({
      code: 'write-not-queued',
      outcome: 'unknown',
      operation: {
        run_id: '1',
        seq: 41,
        peers: {
          Engine: { state: 'invalid', applied_writes: 0 },
          Brake: { state: 'queued' },
        },
      },
    });
    // Zero /api/time call and zero automatic resend.
    rig.http.verify();
    manual.close();
  });
});
