import { createFrontFromClient, createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { clientBatchCoordinator, clientVariableBinder } from './client';
import { BATCH_MS, backoffMs } from './connection';
import { ActionError } from './index';
import { WATCH_PERIOD_MS } from './low';
import type { Front, VariableGroupSnapshot } from './index';
import type { VariableWatch } from './low';
import { createVariableGroup } from './watch-variables';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  alreadyRunning,
  defaultRuntime,
  pausedState,
  serverAllowed,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';
import { WATCH_PERIOD_MS_MAX, WATCH_PERIOD_MS_MIN } from './variables';
import { makeVarDef, makeVariablesSummary } from './testing/variables-harness';

const varDecl = (name: string, fields: object = {}) => ({
  name,
  type: 'real',
  role: 'output',
  writable: false,
  builtin: false,
  availability: 'active',
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const TEN_VARS_SUMMARY = (
  state = 'ready',
  scoreConnected = true,
  reason: string | null = null,
) => ({
  state,
  reason,
  initial:
    state === 'connecting'
      ? { state: 'pending' }
      : state === 'failed'
        ? { state: 'failed', code: 'ended', peer: null, reason }
        : { state: 'ready' },
  peers: [
    {
      name: 'Table',
      connected: true,
      step0_eligible: true,
      incarnation: 'inc-Table',
      connection_id: 1,
      variables: [
        varDecl('table.ball_x', { unit: 'mm' }),
        varDecl('table.ball_y', { unit: 'mm' }),
        varDecl('table.ball_active', { type: 'bool' }),
        varDecl('table.hit_count', { type: 'integer' }),
        varDecl('table.last_hit_target', { type: 'integer' }),
        varDecl('table.flipper_left', { type: 'bool', role: 'input', writable: true }),
      ],
    },
    {
      name: 'Score',
      connected: scoreConnected,
      step0_eligible: true,
      incarnation: 'inc-Score',
      connection_id: scoreConnected ? 1 : 0,
      variables: [
        varDecl('score.points', { type: 'integer' }),
        varDecl('score.combo', { type: 'integer' }),
        varDecl('score.combo_remaining_ms', { type: 'integer', unit: 'ms' }),
        varDecl('score.hits_processed', { type: 'integer' }),
        varDecl('score.last_hit_time_ms', { type: 'integer', unit: 'ms' }),
      ],
    },
  ],
  peers_omitted: 0,
  variables_omitted: 0,
  operations: [],
  operations_from_seq: 0,
});

const TEN_REFS = {
  ballX: 'Table.table.ball_x',
  ballY: 'Table.table.ball_y',
  ballActive: 'Table.table.ball_active',
  hitCount: 'Table.table.hit_count',
  lastTarget: 'Table.table.last_hit_target',
  points: 'Score.score.points',
  combo: 'Score.score.combo',
  comboRemaining: 'Score.score.combo_remaining_ms',
  hitsProcessed: 'Score.score.hits_processed',
  lastHitTime: 'Score.score.last_hit_time_ms',
} as const;

describe('watchVariables', () => {
  const { event, running } = useFrontHarness();

  it('delivers 1 aligned callback per values frame across 10 variables and 1 callback on a time+values batch', async () => {
    const rig = await running();
    await rig.deliver({ type: 'variables', run_id: '1', variables: TEN_VARS_SUMMARY() });

    const watchSpy = vi.spyOn(getLowClient(rig.front).variables, 'watch');
    const snaps: VariableGroupSnapshot<typeof TEN_REFS>[] = [];
    const stop = rig.front
      .variables(TEN_REFS, { periodMs: 20 })
      .subscribe((snap) => snaps.push(snap), { immediate: true });

    // Called low.variables.watch exactly once with all 10 refs and periodMs: 20
    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect(watchSpy.mock.calls[0]?.[0]).toHaveLength(10);
    expect(watchSpy.mock.calls[0]?.[1]).toEqual({ periodMs: 20 });

    // Immediate call delivered waiting snapshot
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.sim_ms).toBe(500);
    expect(snaps[0]?.paused).toBe(false);
    expect(snaps[0]?.values.ballX).toBeNull();
    expect(snaps[0]?.views.ballX.condition.kind).toBe('waiting');

    // Microtask sends one watch message with period_ms: 20
    await Promise.resolve();
    const watchMsgs = rig.socket.sent
      .map((m) => m as Record<string, unknown>)
      .filter((m) => m['type'] === 'watch');
    expect(watchMsgs).toHaveLength(1);
    expect(watchMsgs[0]?.['period_ms']).toBe(20);
    expect(watchMsgs[0]?.['variables']).toHaveLength(10);

    // Single values frame across both peers fires listener EXACTLY ONCE (no tearing)
    rig.socket.send({
      type: 'values',
      watch_id: watchMsgs[0]?.['id'],
      run_id: '1',
      sim_ms: 1020,
      paused: false,
      peers: {
        Table: {
          sample_ms: 1020,
          values: {
            'table.ball_x': 12.5,
            'table.ball_y': 34.0,
            'table.ball_active': true,
            'table.hit_count': 1,
            'table.last_hit_target': 3,
          },
        },
        Score: {
          sample_ms: 1020,
          values: {
            'score.points': 250,
            'score.combo': 2,
            'score.combo_remaining_ms': 1500,
            'score.hits_processed': 1,
            'score.last_hit_time_ms': 1020,
          },
        },
      },
    });
    // Because periodMs: 20 shrank implicit batchMs to 20 ms, advancing 20 ms flushes immediately!
    await vi.advanceTimersByTimeAsync(20);
    expect(snaps).toHaveLength(2);
    expect(snaps[1]?.sim_ms).toBe(1020);
    expect(snaps[1]?.paused).toBe(false);
    expect(snaps[1]?.values).toEqual({
      ballX: 12.5,
      ballY: 34,
      ballActive: true,
      hitCount: 1,
      lastTarget: 3,
      points: 250,
      combo: 2,
      comboRemaining: 1500,
      hitsProcessed: 1,
      lastHitTime: 1020,
    });
    expect(snaps[1]?.views.ballX.unit).toBe('mm');
    expect(snaps[1]?.views.ballX.sample_ms).toBe(1020);
    expect(snaps[1]?.views.ballX.stale).toBe(false);

    // Batch containing BOTH event:time(1050) AND values(1080) fires listener EXACTLY ONCE (never with old readings!)
    rig.socket.send(event(timeEvent(60, 1050)));
    rig.socket.send({
      type: 'values',
      watch_id: watchMsgs[0]?.['id'],
      run_id: '1',
      sim_ms: 1080,
      paused: false,
      peers: {
        Table: {
          sample_ms: 1080,
          values: {
            'table.ball_x': 15.0,
            'table.ball_y': 40.0,
            'table.ball_active': true,
            'table.hit_count': 2,
            'table.last_hit_target': 5,
          },
        },
        Score: {
          sample_ms: 1080,
          values: {
            'score.points': 500,
            'score.combo': 3,
            'score.combo_remaining_ms': 2000,
            'score.hits_processed': 2,
            'score.last_hit_time_ms': 1070,
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(snaps).toHaveLength(3);
    expect(snaps[2]?.sim_ms).toBe(1080);
    expect(rig.front.clock.get().sim_ms).toBe(1080);
    expect(snaps[2]?.values.hitCount).toBe(2);
    expect(snaps[2]?.values.lastTarget).toBe(5);
    expect(snaps[2]?.values.lastHitTime).toBe(1070);

    // Stopping unsubscribes and restores implicit batchMs to 100 ms
    stop();
    stop(); // idempotent
    rig.socket.send({
      type: 'values',
      watch_id: watchMsgs[0]?.['id'],
      run_id: '1',
      sim_ms: 1200,
      paused: false,
      peers: { Table: { sample_ms: 1200, values: { 'table.ball_x': 99 } } },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(snaps).toHaveLength(3);
  });

  it('deduplicates duplicate refs, supports immediate: false, and cleans up if an immediate listener throws', async () => {
    const rig = await running();
    await rig.deliver({ type: 'variables', run_id: '1', variables: TEN_VARS_SUMMARY() });

    const watchSpy = vi.spyOn(getLowClient(rig.front).variables, 'watch');
    const seen: { a: unknown; b: unknown }[] = [];
    const stop = rig.front
      .variables({
        a: 'Table.table.ball_x',
        b: { peer: 'Table', name: 'table.ball_x' },
      })
      .subscribe((snap) => seen.push({ a: snap.values.a, b: snap.values.b }), {
        immediate: false,
      });

    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect(watchSpy.mock.calls[0]?.[0]).toEqual([{ peer: 'Table', name: 'table.ball_x' }]);
    expect(seen).toEqual([]); // immediate: false skips initial sync call

    await rig.deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 600,
      paused: false,
      peers: { Table: { sample_ms: 600, values: { 'table.ball_x': 42 } } },
    });
    expect(seen).toEqual([{ a: 42, b: 42 }]);
    stop();

    // Throwing listener on immediate: true cleans up its watch and listeners before rethrowing
    watchSpy.mockRestore();
    let closeCount = 0;
    const realWatch = getLowClient(rig.front).variables.watch.bind(
      getLowClient(rig.front).variables,
    );
    vi.spyOn(getLowClient(rig.front).variables, 'watch').mockImplementation((refs, opts) => {
      const w = realWatch(refs, opts);
      return {
        ...w,
        close: () => {
          closeCount += 1;
          w.close();
        },
      };
    });
    expect(() =>
      rig.front.variables({ x: 'Table.table.ball_x' }).subscribe(
        () => {
          throw new Error('boom');
        },
        { immediate: true },
      ),
    ).toThrow('boom');
    expect(closeCount).toBe(1);
  });

  it('tracks missing, peer-disconnected, reconnect-stale, run-switch, paused, ended, and write metadata', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const errors: unknown[] = [];
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
      onError: (e) => errors.push(e),
    });
    getLowClient(front).connect();
    fake.last().open();

    const deliver = async (...messages: unknown[]) => {
      for (const m of messages) fake.last().send(m);
      await vi.advanceTimersByTimeAsync(BATCH_MS);
    };

    let seq = 1;
    let streamSeq = 1;
    await deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        features: ['sample-provenance-v1'],
        version: '0.1.0',
        instance: 'x',
        stream_seq: streamSeq++,
        session: summary({ variables: TEN_VARS_SUMMARY() }, 1),
        allowed: serverAllowed(1, alreadyRunning),
        replay: null,
        runtime: defaultRuntime,
      },
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...stateEvent(1), seq: seq++ },
      },
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...timeEvent(seq++, 500), seq: seq++ },
      },
      { type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: seq },
    );

    const refs = {
      flipper: 'Table.table.flipper_left',
      points: 'Score.score.points',
      missing: 'Table.table.does_not_exist',
    } as const;
    const snaps: VariableGroupSnapshot<typeof refs>[] = [];
    const stop = front.variables(refs).subscribe((s) => snaps.push(s), { immediate: true });

    const latest = () => snaps[snaps.length - 1]!;
    expect(latest().views.missing.condition.kind).toBe('missing');
    expect(latest().views.missing.block).toBe('missing');
    expect(latest().views.flipper.can_write).toBe(true);
    expect(latest().views.points.can_write).toBe(false);
    expect(latest().views.points.block).toBe('read-only');

    // Deliver live values
    await deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 560,
      paused: false,
      peers: {
        Table: { sample_ms: 560, values: { 'table.flipper_left': false } },
        Score: { sample_ms: 560, values: { 'score.points': 100 } },
      },
    });
    expect(latest().values).toEqual({ flipper: false, points: 100, missing: null });
    expect(latest().sim_ms).toBe(560);
    expect(latest().paused).toBe(false);
    expect(latest().views.points.stale).toBe(false);

    // Value-first paused readings BEFORE launcher state paused event must keep paused: false (04-unified-design §1.2 #11)
    await deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 580,
      paused: true,
      peers: {
        Table: { sample_ms: 580, values: { 'table.flipper_left': false } },
        Score: { sample_ms: 580, values: { 'score.points': 100 } },
      },
    });
    expect(latest().paused).toBe(false);

    // State paused confirms stop point -> paused flips true
    await deliver({
      type: 'event',
      stream_seq: streamSeq++,
      run_id: '1',
      event: { ...pausedState(2, 580), seq: seq++ },
    });
    expect(latest().paused).toBe(true);

    // Resume and verify write metadata (writing: true) reflects through bridge
    await deliver(
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...stateEvent(3), seq: seq++ },
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 600,
        paused: false,
        peers: {
          Table: { sample_ms: 600, values: { 'table.flipper_left': false } },
          Score: { sample_ms: 600, values: { 'score.points': 100 } },
        },
      },
    );
    expect(latest().paused).toBe(false);

    const writePromise = front.variable('Table.table.flipper_left').enqueue(true);
    expect(latest().views.flipper.writing).toBe(true);
    http.expectOne('api/write').flush({
      run_id: '1',
      operation: 1,
      state: 'applied',
      done: true,
      peers: { Table: { state: 'applied', applied_at_ms: 610, late: false } },
    });
    const queued = await writePromise;
    await deliver({
      type: 'operation',
      stream_seq: streamSeq++,
      run_id: '1',
      seq: 1,
      state: 'applied',
      done: true,
      peers: { Table: { state: 'applied', applied_at_ms: 610, late: false } },
    });
    await queued.applied();
    expect(latest().views.flipper.writing).toBe(false);

    // Peer disconnected -> stale(why: 'peer')
    await deliver({
      type: 'variables',
      stream_seq: streamSeq++,
      run_id: '1',
      variables: TEN_VARS_SUMMARY('ready', false),
    });
    expect(latest().views.points.stale).toBe(true);
    expect(latest().views.points.condition).toMatchObject({ kind: 'stale', why: 'peer' });
    await deliver({
      type: 'variables',
      stream_seq: streamSeq++,
      run_id: '1',
      variables: TEN_VARS_SUMMARY('ready', true),
    });
    expect(latest().views.points.stale).toBe(false);

    // Reconnect: stays stale(why: 'connection') across hello+synced until post-reconnect values arrive
    fake.last().close(1006, 'drop');
    expect(latest().views.points.stale).toBe(true);
    expect(latest().views.points.condition).toMatchObject({ kind: 'stale', why: 'connection' });

    await vi.advanceTimersByTimeAsync(backoffMs(1));
    fake.last().open();
    await deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        features: ['sample-provenance-v1'],
        version: '0.1.0',
        instance: 'x',
        stream_seq: streamSeq++,
        session: summary({ variables: TEN_VARS_SUMMARY('ready', true) }, 1),
        allowed: serverAllowed(1, alreadyRunning),
        replay: null,
        runtime: defaultRuntime,
      },
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...stateEvent(4), seq: seq++ },
      },
      { type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: seq },
    );
    expect(front.status.get().link).toBe('online');
    expect(latest().views.points.stale).toBe(true);
    expect(latest().views.points.condition).toMatchObject({ kind: 'stale', why: 'connection' });

    // Post-reconnect values refresh clears stale even if value is unchanged
    await deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 600,
      paused: false,
      peers: {
        Table: { sample_ms: 600, values: { 'table.flipper_left': false } },
        Score: { sample_ms: 600, values: { 'score.points': 100 } },
      },
    });
    expect(latest().views.points.stale).toBe(false);
    expect(latest().views.points.condition.kind).toBe('live');

    // Run ended: paused becomes false, sim_ms matches front.clock (capped), condition becomes ended
    await deliver(
      {
        type: 'variables',
        stream_seq: streamSeq++,
        run_id: '1',
        variables: TEN_VARS_SUMMARY('ended', true),
      },
      {
        type: 'session',
        stream_seq: streamSeq++,
        session: summary(
          {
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
          },
          1,
        ),
      },
    );
    expect(latest().paused).toBe(false);
    expect(latest().sim_ms).toBe(front.clock.get().sim_ms);
    expect(latest().views.points.condition.kind).toBe('ended');

    // Run switch clears values and resets sim_ms
    await deliver({
      type: 'session',
      stream_seq: streamSeq,
      session: summary({}, 2),
    });
    expect(latest().values).toEqual({ flipper: null, points: null, missing: null });
    expect(latest().sim_ms).toBeNull();

    stop();
    front.close();
    expect(errors).toEqual([]);
  });

  it('validates arguments synchronously with ActionError', async () => {
    const rig = await running();
    const noop = () => undefined;

    const binder = clientVariableBinder(getLowClient(rig.front))!;
    expect(() => createVariableGroup(null as unknown as Front, { a: 'E.x' }, binder)).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables(null as unknown as Record<string, string>)).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables(['E.x'] as unknown as Record<string, string>)).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables(new Map() as unknown as Record<string, string>)).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables({ a: 'NoDot' })).toThrow(ActionError);
    expect(() => rig.front.variables({ a: '.x' })).toThrow(ActionError);
    expect(() => rig.front.variables({ a: 'E.' })).toThrow(ActionError);
    expect(() => rig.front.variables({ a: { peer: '', name: 'x' } })).toThrow(ActionError);
    expect(() => rig.front.variables({ a: { peer: 'E', name: '' } })).toThrow(ActionError);
    expect(() => rig.front.variables({ a: 123 as unknown as string })).toThrow(ActionError);
    expect(() =>
      rig.front.variables({ a: 'E.x' }).subscribe('not-fn' as unknown as () => void),
    ).toThrow(ActionError);

    try {
      rig.front.variables({ a: 'E.x' }, {
        period_ms: 20,
      } as unknown as { periodMs?: number });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ActionError);
      expect((error as ActionError).code).toBe('unknown-field');
    }

    expect(() => rig.front.variables({ a: 'E.x' }, { periodMs: WATCH_PERIOD_MS_MIN - 1 })).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables({ a: 'E.x' }, { periodMs: WATCH_PERIOD_MS_MAX + 1 })).toThrow(
      ActionError,
    );
    expect(() => rig.front.variables({ a: 'E.x' }, { periodMs: Number.NaN })).toThrow(ActionError);
    expect(() =>
      rig.front.variables({ a: 'E.x' }).subscribe(noop, {
        immediate: 'yes' as unknown as boolean,
      }),
    ).toThrow(ActionError);
    expect(() =>
      rig.front.variables({ a: 'E.x' }).subscribe(noop, null as unknown as { immediate?: boolean }),
    ).toThrow(ActionError);
  });

  it('projects readings and metadata through one shared watch without subscribing to individual variables', async () => {
    const rig = await running();
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('rpm', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
            makeVarDef('throttle', { unit: '%', min: 0, max: 100, step: 1 }),
          ],
        },
      ]),
    });

    const watch = vi.spyOn(getLowClient(rig.front).variables, 'watch');
    const variable = vi.spyOn(rig.front, 'variable');
    const refs = { rpm: 'Engine.rpm', throttle: { peer: 'Engine', name: 'throttle' } } as const;
    const group = rig.front.variables(refs, { periodMs: WATCH_PERIOD_MS });
    const snaps: VariableGroupSnapshot<typeof refs>[] = [];
    const stop = group.subscribe((snap) => snaps.push(snap), { immediate: true });
    const stopSecond = group.subscribe(() => undefined);

    expect(watch).toHaveBeenCalledExactlyOnceWith(
      [
        { peer: 'Engine', name: 'rpm' },
        { peer: 'Engine', name: 'throttle' },
      ],
      { periodMs: WATCH_PERIOD_MS },
    );
    const close = vi.spyOn(watch.mock.results[0]!.value as VariableWatch, 'close');
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.sim_ms).toBe(500);
    expect(snaps[0]?.views.throttle).toMatchObject({
      can_write: true,
      info: { writable: true },
      unit: '%',
      min: 0,
      max: 100,
      step: 1,
    });
    expect(snaps[0]?.views.rpm).toMatchObject({
      can_write: false,
      info: { writable: false },
      unit: 'rpm',
    });

    await rig.turn();
    expect(rig.socket.sent).toContainEqual(
      expect.objectContaining({ type: 'watch', id: 1, period_ms: WATCH_PERIOD_MS }),
    );
    await rig.deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 620,
      paused: false,
      peers: { Engine: { sample_ms: 610, values: { rpm: 2400, throttle: 35 } } },
    });
    expect(snaps).toHaveLength(2);
    expect(snaps[1]?.sim_ms).toBe(620);
    expect(snaps[1]?.values).toEqual({ rpm: 2400, throttle: 35 });
    expect(snaps[1]?.views.rpm.sample_ms).toBe(610);
    expect(snaps[1]?.views.throttle.sample_ms).toBe(610);
    expect(variable).not.toHaveBeenCalled();

    stopSecond();
    expect(close).not.toHaveBeenCalled();
    stop();
    expect(close).toHaveBeenCalledTimes(1);
    await rig.turn();
    expect(rig.socket.sent).toContainEqual({ type: 'unwatch', id: 1 });
  });

  it('keeps the owner group active after a borrower of the same low client closes', async () => {
    const rig = await running();
    const low = getLowClient(rig.front);
    const borrower = createFrontFromClient(low);
    try {
      expect(getLowClient(borrower)).toBe(low);
      const watch = vi.spyOn(low.variables, 'watch');
      const ownerGroup = rig.front.variables({ rpm: 'Engine.rpm' });
      const borrowerGroup = borrower.variables({ rpm: 'Engine.rpm' });
      const ownerListener = vi.fn();
      const borrowerListener = vi.fn();
      const stopOwner = ownerGroup.subscribe(ownerListener, { immediate: true });
      const stopBorrower = borrowerGroup.subscribe(borrowerListener, { immediate: true });
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeVariablesSummary([
          { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
        ]),
      });
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 600,
        paused: false,
        peers: { Engine: { sample_ms: 600, values: { rpm: 2400 } } },
      });
      expect(borrowerListener).toHaveBeenLastCalledWith(ownerGroup.get());
      expect(ownerGroup.get().values.rpm).toBe(2400);

      stopBorrower();
      borrower.close();
      borrowerListener.mockClear();
      borrowerGroup.subscribe(borrowerListener, { immediate: true });
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 620,
        paused: false,
        peers: { Engine: { sample_ms: 620, values: { rpm: 2500 } } },
      });
      expect(watch).toHaveBeenCalledTimes(2);
      expect(borrowerListener).not.toHaveBeenCalled();
      expect(ownerListener).toHaveBeenLastCalledWith(
        expect.objectContaining({ values: { rpm: 2500 } }),
      );
      stopOwner();
    } finally {
      borrower.close();
    }
  });

  it('finds the same Binder from a second module graph', async () => {
    const rig = await running();
    const low = getLowClient(rig.front);
    const binder = clientVariableBinder(low);
    vi.resetModules();
    // eslint-disable-next-line no-restricted-syntax
    const otherBuild = await import('./client');

    expect(otherBuild.clientVariableBinder).not.toBe(clientVariableBinder);
    expect(otherBuild.clientPartsOf(low)).toBeUndefined();
    expect(binder).toBeDefined();
    expect(otherBuild.clientVariableBinder(low)).toBe(binder);
  });

  it('tracks implicit batchMs across multiple watch handles and leaves explicit batchMs untouched', async () => {
    const fakeImplicit = new FakeWebSockets();
    const httpImplicit = new FakeHttp();
    const implicit = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: httpImplicit.transport,
      socket: fakeImplicit.factory,
    });
    getLowClient(implicit).connect();
    fakeImplicit.last().open();
    const implicitBatches: unknown[][] = [];
    getLowClient(implicit).connection.onBatch((b) => implicitBatches.push([...b]));

    const w50 = implicit
      .variables({ a: 'Table.table.ball_x' }, { periodMs: 50 })
      .subscribe(() => undefined, { immediate: true });
    const w20 = implicit
      .variables({ b: 'Table.table.ball_y' }, { periodMs: 20 })
      .subscribe(() => undefined, { immediate: true });

    // Fastest watch is 20 ms
    fakeImplicit.last().send({ type: 'values', run_id: '1', sim_ms: 10, peers: {} });
    await vi.advanceTimersByTimeAsync(19);
    expect(implicitBatches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(implicitBatches).toHaveLength(1);

    // Closing 20 ms watch steps up to 50 ms
    w20();
    fakeImplicit.last().send({ type: 'values', run_id: '1', sim_ms: 20, peers: {} });
    await vi.advanceTimersByTimeAsync(49);
    expect(implicitBatches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(implicitBatches).toHaveLength(2);

    // Closing last watch restores BATCH_MS (100 ms)
    w50();
    fakeImplicit.last().send({ type: 'values', run_id: '1', sim_ms: 30, peers: {} });
    await vi.advanceTimersByTimeAsync(BATCH_MS - 1);
    expect(implicitBatches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(implicitBatches).toHaveLength(3);
    implicit.close();

    // Explicit batchMs: 250 is never shrunk even with a 20 ms watch
    const fakeExplicit = new FakeWebSockets();
    const httpExplicit = new FakeHttp();
    const explicit = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: httpExplicit.transport,
      socket: fakeExplicit.factory,
      batchMs: 250,
    });
    getLowClient(explicit).connect();
    fakeExplicit.last().open();
    const explicitBatches: unknown[][] = [];
    getLowClient(explicit).connection.onBatch((b) => explicitBatches.push([...b]));

    const stopExplicit = explicit
      .variables({ a: 'Table.table.ball_x' }, { periodMs: 20 })
      .subscribe(() => undefined, { immediate: true });
    fakeExplicit.last().send({ type: 'values', run_id: '1', sim_ms: 10, peers: {} });
    await vi.advanceTimersByTimeAsync(249);
    expect(explicitBatches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(explicitBatches).toHaveLength(1);
    stopExplicit();
    explicit.close();
  });

  it('coalesces single WebSocket batches across state+values, variables+values, availability+values, session+variables+values, and hello+variables+values+synced', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
    });
    getLowClient(front).connect();
    fake.last().open();

    const deliver = async (...messages: unknown[]) => {
      for (const m of messages) fake.last().send(m);
      await vi.advanceTimersByTimeAsync(BATCH_MS);
    };

    const refs = { x: 'Table.table.ball_x', points: 'Score.score.points' } as const;
    const snaps: VariableGroupSnapshot<typeof refs>[] = [];
    const stop = front.variables(refs).subscribe((s) => snaps.push(s), { immediate: false });

    let seq = 1;
    let streamSeq = 1;

    // 1. Single batch: hello + variables + values + synced -> 1 callback, live, never transient stale
    await deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        features: ['sample-provenance-v1'],
        version: '0.1.0',
        instance: 'x',
        stream_seq: streamSeq++,
        session: summary({ variables: TEN_VARS_SUMMARY() }, 1),
        allowed: serverAllowed(1, alreadyRunning),
        replay: null,
        runtime: defaultRuntime,
      },
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...stateEvent(1), seq: seq++ },
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 100,
        paused: false,
        peers: {
          Table: { sample_ms: 100, values: { 'table.ball_x': 1 } },
          Score: { sample_ms: 100, values: { 'score.points': 10 } },
        },
      },
      { type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: seq },
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.sim_ms).toBe(100);
    expect(snaps[0]?.values).toEqual({ x: 1, points: 10 });
    expect(snaps[0]?.views.x.stale).toBe(false);
    expect(snaps[0]?.views.x.condition.kind).toBe('live');

    // 2. Single batch: event:state (paused) + values (paused, new values) -> 1 callback, no torn old-value paused frame
    snaps.length = 0;
    await deliver(
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '1',
        event: { ...pausedState(2, 120), seq: seq++ },
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 120,
        paused: true,
        peers: {
          Table: { sample_ms: 120, values: { 'table.ball_x': 2 } },
          Score: { sample_ms: 120, values: { 'score.points': 20 } },
        },
      },
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.paused).toBe(true);
    expect(snaps[0]?.sim_ms).toBe(120);
    expect(snaps[0]?.values).toEqual({ x: 2, points: 20 });

    // 3. Single batch: availability + values -> 1 callback with both updated
    snaps.length = 0;
    await deliver(
      {
        type: 'availability',
        stream_seq: streamSeq++,
        run_id: '1',
        peers: { Table: { 'table.ball_x': 'inactive' } },
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 140,
        paused: false,
        peers: {
          Table: { sample_ms: 140, values: { 'table.ball_x': 3 } },
          Score: { sample_ms: 140, values: { 'score.points': 30 } },
        },
      },
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.views.x.availability).toBe('inactive');
    expect(snaps[0]?.values).toEqual({ x: 3, points: 30 });

    // 4. Single batch: variables + values -> 1 callback with updated peer connection and fresh values
    snaps.length = 0;
    await deliver(
      {
        type: 'variables',
        stream_seq: streamSeq++,
        run_id: '1',
        variables: TEN_VARS_SUMMARY('ready', false),
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 160,
        paused: false,
        peers: {
          Table: { sample_ms: 160, values: { 'table.ball_x': 4 } },
          Score: { sample_ms: 160, values: { 'score.points': 40 } },
        },
      },
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.views.points.stale).toBe(true);
    expect(snaps[0]?.values).toEqual({ x: 4, points: 40 });

    // 5. Single batch: session (run 2) + variables + values -> 1 callback directly on run 2 without null/waiting flash
    snaps.length = 0;
    await deliver(
      {
        type: 'session',
        stream_seq: streamSeq++,
        session: summary({}, 2),
      },
      {
        type: 'event',
        stream_seq: streamSeq++,
        run_id: '2',
        event: { ...stateEvent(1), seq },
      },
      {
        type: 'variables',
        stream_seq: streamSeq,
        run_id: '2',
        variables: TEN_VARS_SUMMARY('ready', true),
      },
      {
        type: 'values',
        watch_id: 1,
        run_id: '2',
        sim_ms: 20,
        paused: false,
        peers: {
          Table: { sample_ms: 20, values: { 'table.ball_x': 5 } },
          Score: { sample_ms: 20, values: { 'score.points': 50 } },
        },
      },
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.sim_ms).toBe(20);
    expect(snaps[0]?.paused).toBe(false);
    expect(snaps[0]?.values).toEqual({ x: 5, points: 50 });
    expect(snaps[0]?.views.x.condition.kind).toBe('live');

    stop();
    front.close();
  });

  it('does not resurrect ended reading simMs or paused during ended -> starting before the new session arrives', async () => {
    const rig = await running();
    await rig.deliver({ type: 'variables', run_id: '1', variables: TEN_VARS_SUMMARY() });

    const refs = { x: 'Table.table.ball_x' } as const;
    const snaps: VariableGroupSnapshot<typeof refs>[] = [];
    const stop = rig.front.variables(refs).subscribe((s) => snaps.push(s), { immediate: true });

    // Active run pauses and receives paused values at sim_ms 620 (ahead of session time 500)
    await rig.deliver(event(pausedState(2, 500)), {
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 620,
      paused: true,
      peers: { Table: { sample_ms: 620, values: { 'table.ball_x': 7 } } },
    });
    expect(snaps.at(-1)?.sim_ms).toBe(620);
    expect(snaps.at(-1)?.paused).toBe(true);

    // Run 1 ends (result + ended session); clock caps at session time 500 and paused becomes false
    await rig.deliver(
      event({
        event: 'result',
        t_ms: 500,
        result: {
          vehicle_sil_run: 3,
          result: 'passed',
          end: 'completed',
          ok: true,
          message: 'completed',
          interrupted_by: null,
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [],
          findings: [],
        },
      }),
      {
        type: 'variables',
        run_id: '1',
        variables: TEN_VARS_SUMMARY('ended', true),
      },
      {
        type: 'session',
        session: summary(
          {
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
            allowed: serverAllowed(5, { ok: true, reason: null, message: null }),
          },
          1,
        ),
      },
    );
    expect(rig.front.status.get().run).toBe('ended');
    expect(rig.front.clock.get().sim_ms).toBe(500);
    expect(snaps.at(-1)?.sim_ms).toBe(500);
    expect(snaps.at(-1)?.paused).toBe(false);

    // Starting a new run flips status.run to 'starting' before the new session arrives:
    // watchVariables must NOT resurrect run 1's reading.simMs (620) or reading.paused (true)
    const startPromise = rig.front.run.start(undefined, {
      file: 'sim.yaml',
      waitUntil: 'accepted',
    });
    expect(rig.front.status.get().run).toBe('starting');
    expect(rig.front.clock.get().sim_ms).toBe(500);
    expect(snaps.at(-1)?.sim_ms).toBe(500);
    expect(snaps.at(-1)?.paused).toBe(false);

    rig.http.expectOne('api/run').flush({ run_id: '2', instance: 'x' });
    await rig.turn();
    // Before WS session arrives, status stays 'starting' and does NOT resurrect ended simMs (620) or paused (true)
    expect(rig.front.status.get().run).toBe('starting');
    expect(snaps.at(-1)?.sim_ms).toBe(500);
    expect(snaps.at(-1)?.paused).toBe(false);

    await rig.deliver({ type: 'session', session: summary({ phase: 'starting' }, '2') });
    await startPromise;
    expect(rig.front.status.get().run).toBe('starting');
    expect(snaps.at(-1)?.sim_ms).toBeNull();
    expect(snaps.at(-1)?.paused).toBe(false);

    stop();
  });

  it('does not shrink implicit batchMs for an empty refs map', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
    });
    getLowClient(front).connect();
    fake.last().open();
    const batches: unknown[][] = [];
    getLowClient(front).connection.onBatch((b) => batches.push([...b]));

    // Empty refs map sends no WS watch frame and must NOT shrink autoBatchMs to 20 ms
    const stopEmpty = front
      .variables({}, { periodMs: 20 })
      .subscribe(() => undefined, { immediate: true });
    await Promise.resolve();
    expect(
      fake
        .last()
        .sent.map((m) => m as Record<string, unknown>)
        .filter((m) => m['type'] === 'watch'),
    ).toEqual([]);
    fake.last().send({ type: 'values', run_id: '1', sim_ms: 10, peers: {} });
    await vi.advanceTimersByTimeAsync(BATCH_MS - 1);
    expect(batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(batches).toHaveLength(1);
    stopEmpty();
    front.close();
  });

  it.each(['subscription acquisition', 'initial projection'] as const)(
    'closes the real watch and releases subscriptions after a failure during %s',
    async (stage) => {
      const rig = await running();
      const low = getLowClient(rig.front);
      const binder = clientVariableBinder(low)!;
      const batch = clientBatchCoordinator(low)!;
      const cleanups: ReturnType<typeof vi.fn<() => void>>[] = [];
      const track =
        <Args extends unknown[]>(subscribe: (...args: Args) => () => void) =>
        (...args: Args) => {
          const stop = vi.fn(subscribe(...args));
          cleanups.push(stop);
          return stop;
        };

      const openWatch = low.variables.watch.bind(low.variables);
      const watchSpy = vi.spyOn(low.variables, 'watch').mockImplementation((refs, options) => {
        const watch = openWatch(refs, options);
        vi.spyOn(watch, 'close');
        const subscribeValues = track(watch.values.subscribe);
        vi.spyOn(watch.values, 'subscribe').mockImplementation(subscribeValues);
        return watch;
      });
      const trackState = track(low.variables.state.subscribe);
      const trackCompound = track(binder.onCompoundChange.bind(binder));
      const trackKey = track(binder.onChange.bind(binder));
      const subscribeState = vi
        .spyOn(low.variables.state, 'subscribe')
        .mockImplementation(trackState);
      vi.spyOn(binder, 'onCompoundChange').mockImplementation(trackCompound);
      vi.spyOn(binder, 'onChange').mockImplementation(trackKey);

      const error = new Error(stage);
      const fail = () => {
        throw error;
      };
      if (stage === 'subscription acquisition') {
        subscribeState.mockImplementationOnce(fail);
      } else {
        vi.spyOn(binder, 'snapshotFor').mockImplementationOnce(fail);
      }

      const group = rig.front.variables({ rpm: 'Engine.rpm' });
      const listener = vi.fn();
      const subscribe = vi.fn(() => group.subscribe(listener, { immediate: true }));
      expect(subscribe).toThrow(error);
      expect(subscribe.mock.results[0]?.value).toBe(error);
      expect(listener).not.toHaveBeenCalled();
      const failedWatch = watchSpy.mock.results[0]!.value as VariableWatch;
      expect(failedWatch.close).toHaveBeenCalledTimes(1);
      expect(cleanups).toHaveLength(stage === 'subscription acquisition' ? 1 : 4);
      for (const stop of cleanups) expect(stop).toHaveBeenCalledTimes(1);
      expect(batch.run(batch.isDeferring)).toBe(false);

      const stop = subscribe();
      expect(listener).toHaveBeenCalledExactlyOnceWith(group.get());
      expect(batch.run(batch.isDeferring)).toBe(true);
      stop();
      expect(batch.run(batch.isDeferring)).toBe(false);
      const recoveredWatch = watchSpy.mock.results[1]!.value as VariableWatch;
      expect(failedWatch.close).toHaveBeenCalledTimes(1);
      expect(recoveredWatch.close).toHaveBeenCalledTimes(1);
      for (const cleanup of cleanups) expect(cleanup).toHaveBeenCalledTimes(1);
    },
  );

  it('aggregates live display values across heterogeneous timestamps and derives paused strictly from valid stop-point matching', async () => {
    const rig = await running();
    await rig.deliver(
      {
        type: 'variables',
        run_id: '1',
        variables: makeVariablesSummary([
          {
            name: 'Table',
            connected: true,
            variables: [makeVarDef('ball_x')],
          },
          {
            name: 'Score',
            connected: true,
            variables: [makeVarDef('points', { role: 'output', writable: false })],
          },
        ]),
      },
      event(
        stateEvent(2, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 1 }),
      ),
    );

    const snaps: VariableGroupSnapshot<{ x: string; pts: string }>[] = [];
    const stop = rig.front
      .variables({ x: 'Table.ball_x', pts: 'Score.points' })
      .subscribe((s) => snaps.push(s), { immediate: true });
    await Promise.resolve();

    const latest = () => snaps[snaps.length - 1]!;

    // 1. Live display aggregates each key's latest value with NO same-timestamp guarantee across keys.
    await rig.deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 100,
      sim_ns: 100_000_000,
      time_epoch: 1,
      paused: false,
      holding: false,
      peers: {
        Table: { sample_ms: 100, sample_ns: 100_000_000, values: { ball_x: 12 } },
      },
    });
    await rig.deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 140,
      sim_ns: 140_000_000,
      time_epoch: 1,
      paused: false,
      holding: false,
      peers: {
        Score: { sample_ms: 60, sample_ns: 60_000_000, values: { points: 50 } },
      },
    });
    expect(latest().values).toEqual({ x: 12, pts: 50 });
    expect(latest().paused).toBe(false);
    expect(latest().views.x.condition.kind).toBe('live');
    expect(latest().views.pts.condition.kind).toBe('live');

    // 2. Launcher pauses at P1=(200ms, epoch 2): cached live readings become stale -> group paused is FALSE!
    await rig.deliver(
      event(
        stateEvent(3, {
          paused: true,
          paused_at_ms: 200,
          paused_at_ns: 200_000_000,
          time_epoch: 2,
          holding: false,
        }),
      ),
    );
    expect(rig.front.status.get().run).toBe('paused');
    expect(latest().views.x.condition.kind).toBe('stale');
    expect(latest().views.pts.condition.kind).toBe('stale');
    expect(latest().paused).toBe(false);

    // 3. Only Table arrives at P1 while Score is still stale -> group paused remains FALSE.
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
        Table: { sample_ms: 200, sample_ns: 200_000_000, values: { ball_x: 25 } },
      },
    });
    expect(latest().views.x.condition.kind).toBe('paused');
    expect(latest().views.pts.condition.kind).toBe('stale');
    expect(latest().paused).toBe(false);

    // 4. Low-rate Score arrives at P1 with older sample_ns (100ms < 200ms) -> BOTH views paused -> group paused is TRUE!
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
        Score: { sample_ms: 100, sample_ns: 100_000_000, values: { points: 75 } },
      },
    });
    expect(latest().views.x.condition.kind).toBe('paused');
    expect(latest().views.pts.condition.kind).toBe('paused');
    expect(latest().paused).toBe(true);
    expect(latest().values).toEqual({ x: 25, pts: 75 });

    // 5. Stop point advances P1 -> P2 (300ms, epoch 3) while status.run stays 'paused':
    // watchVariables subscribes to session and immediately transitions both views to stale and paused to FALSE.
    await rig.deliver(
      event(
        stateEvent(4, {
          paused: true,
          paused_at_ms: 300,
          paused_at_ns: 300_000_000,
          time_epoch: 3,
          holding: false,
        }),
      ),
    );
    expect(latest().views.x.condition.kind).toBe('stale');
    expect(latest().views.pts.condition.kind).toBe('stale');
    expect(latest().paused).toBe(false);

    // 6. Paused at epoch 4 -> resumes to running at epoch 5 (without a new values frame):
    // valueCondition downgrades to 'live' and group.paused becomes false immediately.
    await rig.deliver(
      event(
        stateEvent(5, {
          paused: true,
          paused_at_ms: 400,
          paused_at_ns: 400_000_000,
          time_epoch: 4,
          holding: false,
        }),
      ),
      {
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 400,
        sim_ns: 400_000_000,
        time_epoch: 4,
        paused: true,
        holding: false,
        peers: {
          Table: { sample_ms: 400, sample_ns: 400_000_000, values: { ball_x: 30 } },
          Score: { sample_ms: 400, sample_ns: 400_000_000, values: { points: 80 } },
        },
      },
    );
    expect(latest().views.x.condition.kind).toBe('paused');
    expect(latest().views.pts.condition.kind).toBe('paused');
    expect(latest().paused).toBe(true);

    await rig.deliver(
      event(
        stateEvent(6, {
          paused: false,
          paused_at_ms: null,
          paused_at_ns: null,
          time_epoch: 5,
          holding: false,
        }),
      ),
    );
    expect(latest().views.x.condition.kind).toBe('live');
    expect(latest().views.pts.condition.kind).toBe('live');
    expect(latest().paused).toBe(false);

    stop();
  });
});
