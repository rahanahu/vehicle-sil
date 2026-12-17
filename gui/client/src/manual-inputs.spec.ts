import { createManualInputs } from './index';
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

  it.each(['direct', 'range'])('cancels deferred %s writes on screen close', async (mode) => {
    const rig = await start(stateEvent(1, { time_epoch: 1 }));
    const manual = createManualInputs(rig.front);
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
      const manual = createManualInputs(rig.front);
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
    const edits = createManualInputs(rig.front);
    const other = createManualInputs(rig.front);
    expect(edits.write(throttle, 80)).toBe(true);
    const advance = other.step(10);
    rig.http.expectOne('api/time').flush(decision('step', 2, 110));
    rig.http.verify();
    expect(edits.pending(throttle)).toBe(80);
    await rig.deliver(event(pausedAt(2, 2, 110)));
    await advance;
    expect(edits.pending(throttle)).toBeNull();
    edits.close();
    other.close();
  });

  it.each([false, undefined])(
    'blocks advancement and consumes the batch when all_queued is %s',
    async (allQueued) => {
      const rig = await start();
      const manual = createManualInputs(rig.front);
      manual.write(throttle, 80);
      manual.write(brake, true);
      const advance = manual.step(10);
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4, all_queued: allQueued });
      await expect(advance).rejects.toMatchObject({ code: 'write-not-queued', outcome: 'unknown' });
      expect(manual.pending(brake)).toBeNull();
      rig.http.verify();

      const deliberateRetry = manual.step(10);
      rig.http.expectOne('api/time').flush(decision('step', 2, 110));
      await rig.deliver(event(pausedAt(2, 2, 110)));
      await deliberateRetry;
      rig.http.verify();
      manual.close();
    },
  );

  it('keeps the write receipt when a different screen advances before Step admission', async () => {
    const rig = await start();
    const manual = createManualInputs(rig.front);
    manual.write(throttle, 80);
    const advance = manual.step(10);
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
    rig.http.verify();
    manual.close();
  });

  it('refuses an invalid Step before consuming or sending edits', async () => {
    const rig = await start();
    const manual = createManualInputs(rig.front);
    manual.write(throttle, 80);
    await expect(manual.step(10.5)).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(manual.step(5001)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(manual.pending(throttle)).toBe(80);
    rig.http.verify();
    manual.close();
  });

  it('does not send time after a newer pause or after the screen closes during write admission', async () => {
    const rig = await start();
    const manual = createManualInputs(rig.front);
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
    const manual = createManualInputs(rig.front);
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
    const manual = createManualInputs(rig.front);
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
    const manual = createManualInputs(rig.front);
    const pin = manual.capture();
    manual.write(throttle, 80);
    await rig.deliver({ type: 'session', session: summary({ variables }, '2') });
    await rig.deliver(event(pausedAt(2, 1), '2'), { type: 'variables', run_id: '2', variables });
    expect(manual.pending(throttle)).toBeNull();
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
    const manual = createManualInputs(rig.front);
    expect(manual.write(throttle, 60)).toBe(true);
    rig.socket.close();
    expect(manual.pending(throttle)).toBeNull();
    rig.http.verify();
    manual.close();
  });

  it('keeps running writes and explicit paused enqueue on their original paths', async () => {
    const rig = await start(stateEvent(1, { time_epoch: 1 }));
    const manual = createManualInputs(rig.front);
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
    const manual = createManualInputs(rig.front);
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
});
