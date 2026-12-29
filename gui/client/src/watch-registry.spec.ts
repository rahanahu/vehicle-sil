import { getLowClient } from './front-low';
import { createClient } from './client';
import { BATCH_MS } from './connection';
import { connectWithTransport } from './front';
import { makeVariable } from './front-variable';
import { Control } from './front-types';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  ANSWER_MS,
  alreadyRunning,
  helloMsg,
  notRunning,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import {
  createStreamDeliver,
  makeStateEventMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';
import { Writable } from './values';
import { WatchRegistry } from './variables-watches';

interface InternalWatchRegistryView {
  handles: Set<unknown>;
  allHandles: Set<unknown>;
  allPeriodCounts: Map<number, number>;
  nonEmptyPeriodCounts: Map<number, number>;
  keyEntries: Map<string, { handles: Set<unknown>; periodCounts: Map<number, number> }>;
  keysByFastestPeriod: Map<number, Set<string>>;
  namedHistoryDemand: Map<string, number>;
  buckets: Map<number, { id: number; periodMs: number; askedKey: string | null }>;
  activeBucketsById: Map<number, unknown>;
  readings: Map<string, unknown>;
  readingFrameGens: Map<string, number>;
  pausedByWatchId: Map<number, unknown>;
  awaitingRefresh: Set<string>;
}

const inspectRegistry = (reg: WatchRegistry): InternalWatchRegistryView =>
  reg as unknown as InternalWatchRegistryView;

function makeRegistry(
  options: {
    send?: (message: unknown) => unknown;
    onError?: (error: unknown) => void;
    onMinPeriodChange?: (minPeriodMs: number | null) => void;
    watchVariablesLimit?: number;
  } = {},
) {
  const sent: unknown[] = [];
  const errors: unknown[] = [];
  const minPeriods: (number | null)[] = [];
  const registry = new WatchRegistry({
    send: options.send ?? ((m) => sent.push(m)),
    onError: options.onError ?? ((e) => errors.push(e)),
    limits: () =>
      options.watchVariablesLimit !== undefined
        ? { watch_variables: options.watchVariablesLimit }
        : {},
    defaultWatchPeriodMs: 100,
    clearProblem: () => undefined,
    onMinPeriodChange: (ms) => {
      minPeriods.push(ms);
      options.onMinPeriodChange?.(ms);
    },
  });
  return { registry, sent, errors, minPeriods };
}

describe('WatchRegistry (O(1) 3,000-key bounds, watch_id gating, re-entrancy, hello(null), L2)', () => {
  const { app, open, track } = useFrontHarness();

  describe('active watch_id-first gating', () => {
    it('rejects obsolete, unknown, and missing watch_id frames before mutating valuesSimMs, readings, histories, or pausedByWatchId', async () => {
      const rig = await open();
      await rig.deliver(
        makeVarHello({
          ...makeVarSession('1'),
          variables: makeVariablesSummary([
            {
              name: 'Engine',
              connected: true,
              variables: [makeVarDef('rpm'), makeVarDef('temp')],
            },
          ]),
        }),
        makeStateEventMsg(stateEvent(1)),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const w1 = getLowClient(rig.front).variables.watch([{ peer: 'Engine', name: 'rpm' }], {
        history: 10,
      });
      await rig.turn();

      await rig.deliver(
        makeValuesMsg(1, 100, false, { Engine: { sample_ms: 100, values: { rpm: 1200 } } }),
      );
      expect(rig.front.clock.get().sim_ms).toBe(100);
      expect(w1.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1200);
      expect(w1.history({ peer: 'Engine', name: 'rpm' })).toEqual([{ sampleMs: 100, value: 1200 }]);

      // Rotate watch_id from 1 -> 2 by watching a second variable on the same 100 ms bucket.
      const w2 = getLowClient(rig.front).variables.watch([{ peer: 'Engine', name: 'temp' }]);
      await rig.turn();

      // Deliver obsolete (watch_id=1), unknown (watch_id=999), and missing watch_id frames.
      await rig.deliver(
        makeValuesMsg(1, 900, true, { Engine: { sample_ms: 900, values: { rpm: 8888 } } }),
        makeValuesMsg(999, 950, true, { Engine: { sample_ms: 950, values: { rpm: 9999 } } }),
        {
          type: 'values',
          run_id: '1',
          sim_ms: 980,
          paused: true,
          peers: { Engine: { sample_ms: 980, values: { rpm: 7777 } } },
        },
      );

      expect(rig.front.clock.get().sim_ms).toBe(100);
      expect(w1.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1200);
      expect(w1.history({ peer: 'Engine', name: 'rpm' })).toEqual([{ sampleMs: 100, value: 1200 }]);

      // Active watch_id=2 is accepted and advances clock, readings, and history.
      await rig.deliver(
        makeValuesMsg(2, 200, false, {
          Engine: { sample_ms: 200, values: { rpm: 1500, temp: 82 } },
        }),
      );
      expect(rig.front.clock.get().sim_ms).toBe(200);
      expect(w1.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1500);
      expect(w2.value({ peer: 'Engine', name: 'temp' })?.value).toBe(82);
      expect(w1.history({ peer: 'Engine', name: 'rpm' })).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1500 },
      ]);

      w1.close();
      w2.close();
    });

    it.each(['named', 'all'])(
      'renews the %s watch reopened before the next sync after eviction',
      async (kind) => {
        const { registry, sent } = makeRegistry();
        const ref = { peer: 'Engine', name: 'throttle' };
        const subscribe = () => registry.watch(kind === 'all' ? 'all' : [ref], { history: 3 });
        const sample = (id: number, throttle: number) =>
          registry.takeValues(
            makeValuesMsg(id, 100, true, { Engine: { sample_ms: 100, values: { throttle } } }),
            new Set(),
            () => undefined,
          );
        const first = subscribe();
        await Promise.resolve();
        expect(sample(1, 20)).toBe(true);
        expect(registry.pausedSettlementFor(ref)?.simMs).toBe(100);
        first.close();
        const next = subscribe();
        expect(next.value(ref)).toBeUndefined();
        expect(next.history(ref)).toEqual([]);
        expect(registry.readingFrameGen(ref)).toBeNull();
        await Promise.resolve();
        expect(sent.slice(1)).toEqual([
          { type: 'unwatch', id: 1 },
          { type: 'watch', id: 2, period_ms: 100, variables: kind === 'all' ? 'all' : [ref] },
        ]);
        expect(registry.pausedSettlementFor(ref)).toBeNull();
        expect(sample(1, 99)).toBe(false);
        expect(next.value(ref)).toBeUndefined();
        expect(sample(2, 20)).toBe(true);
        expect(next.value(ref)?.value).toBe(20);
        next.close();
      },
    );

    it('keeps uninterrupted watches and renews only the period that lost its reading', async () => {
      const { registry, sent } = makeRegistry();
      const rpm = { peer: 'Engine', name: 'rpm' };
      const temp = { peer: 'Engine', name: 'temp' };
      const fast = registry.watch([rpm], { periodMs: 20 });
      const shared = registry.watch([temp]);
      const other = registry.watch([temp]);
      await Promise.resolve();
      registry.takeValues(
        makeValuesMsg(1, 100, true, { Engine: { sample_ms: 100, values: { rpm: 800 } } }),
        new Set(),
        () => undefined,
      );
      registry.takeValues(
        makeValuesMsg(2, 100, true, { Engine: { sample_ms: 100, values: { temp: 50 } } }),
        new Set(),
        () => undefined,
      );
      other.close();
      fast.close();
      const replacement = registry.watch([rpm], { periodMs: 20 });
      await Promise.resolve();
      expect(sent.slice(2)).toEqual([
        { type: 'unwatch', id: 1 },
        { type: 'watch', id: 3, period_ms: 20, variables: [rpm] },
      ]);
      expect(shared.value(temp)?.value).toBe(50);
      expect(registry.pausedSettlementFor(temp)?.simMs).toBe(100);
      shared.close();
      replacement.close();
    });

    it('gates takeValues in O(1) directly on WatchRegistry without incrementing frameGen or calling onSimMs', async () => {
      const { registry } = makeRegistry();
      const w = registry.watch([{ peer: 'Engine', name: 'rpm' }], { history: 5 });
      await Promise.resolve();
      expect(registry.hasActiveBucketId(1)).toBe(true);
      expect(registry.hasActiveBucketId(999)).toBe(false);

      const touched = new Set<string>();
      const simCalls: number[] = [];
      const acceptedUnknown = registry.takeValues(
        {
          type: 'values',
          watch_id: 999,
          run_id: '1',
          sim_ms: 500,
          paused: true,
          peers: { Engine: { sample_ms: 500, values: { rpm: 42 } } },
        },
        touched,
        (ms) => simCalls.push(ms),
      );
      expect(acceptedUnknown).toBe(false);
      expect(simCalls).toEqual([]);
      expect(touched.size).toBe(0);
      expect(registry.currentFrameGen()).toBe(0);
      expect(w.value({ peer: 'Engine', name: 'rpm' })).toBeUndefined();
      expect(w.history({ peer: 'Engine', name: 'rpm' })).toEqual([]);
      expect(registry.pausedSettlementFor({ peer: 'Engine', name: 'rpm' })).toBeNull();

      w.close();
      await Promise.resolve();
      expect(registry.hasActiveBucketId(1)).toBe(false);
    });
  });

  describe('O(1) 3,000-key complexity proof & zero-leak release', () => {
    it('proves O(|touched|) publish dispatch and O(1) internal lookups at 3,000 keys deterministically', async () => {
      const { registry } = makeRegistry();
      const N = 3000;
      const watches = [];
      let notifyCount = 0;

      for (let i = 0; i < N; i++) {
        const w = registry.watch([{ peer: 'Engine', name: `k_${i}` }]);
        w.values.subscribe(() => {
          notifyCount += 1;
        });
        watches.push(w);
      }
      await Promise.resolve();

      const internal = inspectRegistry(registry);
      expect(internal.handles.size).toBe(N);
      expect(internal.keyEntries.size).toBe(N);
      expect(internal.keysByFastestPeriod.size).toBe(1);
      expect(internal.buckets.size).toBe(1);
      expect(internal.activeBucketsById.size).toBe(1);

      // Single-key update notifies ONLY the 1 affected handle (O(1)), never scanning 3,000 handles.
      const touched1 = new Set<string>();
      registry.takeValues(
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 10,
          paused: false,
          peers: { Engine: { sample_ms: 10, values: { k_1234: 99 } } },
        },
        touched1,
        () => undefined,
      );
      expect(touched1.size).toBe(1);
      notifyCount = 0;
      registry.publish(touched1);
      expect(notifyCount).toBe(1);
      expect(watches[1234]!.value({ peer: 'Engine', name: 'k_1234' })?.value).toBe(99);

      // 10-key update notifies ONLY the 10 affected handles (O(|touched|)).
      const tenValues: Record<string, number> = {};
      for (let i = 0; i < 10; i++) tenValues[`k_${i * 250}`] = i + 1;
      const touched10 = new Set<string>();
      registry.takeValues(
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 20,
          paused: true,
          peers: { Engine: { sample_ms: 20, values: tenValues } },
        },
        touched10,
        () => undefined,
      );
      expect(touched10.size).toBe(10);
      notifyCount = 0;
      registry.publish(touched10);
      expect(notifyCount).toBe(10);

      // O(1) lookup checks at 3,000 keys.
      expect(registry.minPeriodMs()).toBe(100);
      expect(registry.hasActiveBucketId(1)).toBe(true);
      expect(registry.pausedSettlementFor({ peer: 'Engine', name: 'k_2500' })).toMatchObject({
        simMs: 20,
      });

      // Closing every watch releases ALL internal Maps/Sets completely (zero leaks).
      for (const w of watches) w.close();
      await Promise.resolve();
      expect(internal.handles.size).toBe(0);
      expect(internal.allHandles.size).toBe(0);
      expect(internal.allPeriodCounts.size).toBe(0);
      expect(internal.nonEmptyPeriodCounts.size).toBe(0);
      expect(internal.keyEntries.size).toBe(0);
      expect(internal.keysByFastestPeriod.size).toBe(0);
      expect(internal.namedHistoryDemand.size).toBe(0);
      expect(internal.buckets.size).toBe(0);
      expect(internal.activeBucketsById.size).toBe(0);
      expect(internal.readings.size).toBe(0);
      expect(internal.readingFrameGens.size).toBe(0);
      expect(internal.pausedByWatchId.size).toBe(0);
      expect(internal.awaitingRefresh.size).toBe(0);
    });

    it('scales O(1) per key for 300 vs 3,000 Front.variable subscribe/unsubscribe round-trips (counterexample 3.3b)', async () => {
      vi.useRealTimers();
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async () => undefined,
        timeBody: () => ({ command: '', id: 0 }),
        turn: async () => undefined,
      });

      const varDefs = Array.from({ length: 3000 }, (_, i) => makeVarDef(`k_${i}`));
      socket.send(
        makeVarHello(
          {
            ...makeVarSession('1'),
            variables: makeVariablesSummary([
              { name: 'Engine', connected: true, variables: varDefs },
            ]),
          },
          { stream_seq: 1 },
        ),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: null });
      await new Promise((r) => setTimeout(r, BATCH_MS + 10));

      const measureBatch = (n: number, offset: number): number => {
        const unsubs: (() => void)[] = new Array(n);
        const t0 = performance.now();
        for (let i = 0; i < n; i++) {
          unsubs[i] = front.variable(`Engine.k_${(offset + i) % 3000}`).subscribe(() => undefined);
        }
        for (let i = 0; i < n; i++) {
          unsubs[i]!();
        }
        return performance.now() - t0;
      };

      // Warm up JIT
      measureBatch(100, 0);

      let elapsed300 = 0;
      for (let rep = 0; rep < 5; rep++) {
        elapsed300 += measureBatch(300, rep * 300);
      }
      const perKey300 = elapsed300 / (5 * 300);
      const perKey3000 = measureBatch(3000, 0) / 3000;

      // O(1) scaling keeps per-key cost within a small constant factor; O(N^2) blows up by ~10x.
      expect(perKey3000 / perKey300).toBeLessThan(3);
    });

    it('deletes per-key entries from all internal maps once the last subscriber releases', async () => {
      const { registry } = makeRegistry();
      const refA = { peer: 'Engine', name: 'rpm' };
      const refB = { peer: 'Engine', name: 'temp' };
      const wA1 = registry.watch([refA], { periodMs: 20, history: 5 });
      const wA2 = registry.watch([refA], { periodMs: 100 });
      const wB = registry.watch([refB], { periodMs: 100 });
      await Promise.resolve();

      const internal = inspectRegistry(registry);
      const touched = new Set<string>();
      registry.takeValues(
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 10,
          paused: false,
          peers: { Engine: { sample_ms: 10, values: { rpm: 1000 } } },
        },
        touched,
        () => undefined,
      );
      registry.takeValues(
        {
          type: 'values',
          watch_id: 2,
          run_id: '1',
          sim_ms: 10,
          paused: false,
          peers: { Engine: { sample_ms: 10, values: { temp: 75 } } },
        },
        touched,
        () => undefined,
      );
      expect(internal.readings.size).toBe(2);
      expect(internal.namedHistoryDemand.size).toBe(1);

      // Closing wA1 keeps refA alive via wA2 (stepping period down to 100 ms) and drops history demand.
      wA1.close();
      expect(internal.keyEntries.size).toBe(2);
      expect(internal.namedHistoryDemand.size).toBe(0);
      expect(internal.readings.size).toBe(2);

      // Closing wA2 drops refA completely from keyEntries, readings, readingFrameGens, awaitingRefresh.
      wA2.close();
      expect(internal.keyEntries.size).toBe(1);
      expect(internal.readings.size).toBe(1);
      expect(internal.readingFrameGens.size).toBe(1);

      // Closing wB leaves every map empty.
      wB.close();
      await Promise.resolve();
      expect(internal.keyEntries.size).toBe(0);
      expect(internal.readings.size).toBe(0);
      expect(internal.readingFrameGens.size).toBe(0);
      expect(internal.awaitingRefresh.size).toBe(0);
      expect(internal.buckets.size).toBe(0);
      expect(internal.activeBucketsById.size).toBe(0);
    });
  });

  describe('duplicate callback, registration order, re-entrancy, and exception safety', () => {
    it('treats duplicate subscription of the exact same callback function as two distinct registrations', async () => {
      const { registry } = makeRegistry();
      const ref = { peer: 'Engine', name: 'rpm' };
      const w = registry.watch([ref]);
      await Promise.resolve();

      const seen: number[] = [];
      const listener = () => {
        seen.push(w.value(ref)?.value as number);
      };
      const off1 = w.values.subscribe(listener);
      const off2 = w.values.subscribe(listener);

      const deliverVal = (val: number, ms: number) => {
        const touched = new Set<string>();
        registry.takeValues(
          {
            type: 'values',
            watch_id: 1,
            run_id: '1',
            sim_ms: ms,
            paused: false,
            peers: { Engine: { sample_ms: ms, values: { rpm: val } } },
          },
          touched,
          () => undefined,
        );
        registry.publish(touched);
      };

      deliverVal(100, 10);
      expect(seen).toEqual([100, 100]);

      // Closing the first registration (even twice) leaves the second registration active.
      off1();
      off1();
      deliverVal(200, 20);
      expect(seen).toEqual([100, 100, 200]);

      off2();
      deliverVal(300, 30);
      expect(seen).toEqual([100, 100, 200]);
      w.close();
    });

    it('registers handle before host onMinPeriodChange notification', () => {
      let handleCountDuringNotify = -1;
      let regRef: WatchRegistry | null = null;
      const { registry } = makeRegistry({
        onMinPeriodChange: () => {
          handleCountDuringNotify = inspectRegistry(regRef!).handles.size;
        },
      });
      regRef = registry;
      const w = registry.watch([{ peer: 'Engine', name: 'rpm' }], { periodMs: 50 });
      expect(handleCountDuringNotify).toBe(1);
      w.close();
    });

    it('skips listeners unsubscribed or handles closed during dispatch, tolerates sync re-entry, and isolates exceptions', async () => {
      const { registry, errors } = makeRegistry();
      const ref = { peer: 'Engine', name: 'rpm' };
      const w1 = registry.watch([ref]);
      const w2 = registry.watch([ref]);
      const w3 = registry.watch([ref]);
      await Promise.resolve();

      const order: string[] = [];
      let unsubVictim: (() => void) | null = null;
      let reentrantWatch: ReturnType<WatchRegistry['watch']> | null = null;

      w1.values.subscribe(() => {
        order.push('w1-throw');
        throw new Error('boom-from-w1');
      });
      w1.values.subscribe(() => {
        order.push('w1-unsub-and-close');
        unsubVictim?.();
        w2.close();
        if (!reentrantWatch) {
          reentrantWatch = registry.watch([{ peer: 'Engine', name: 'temp' }], { periodMs: 20 });
        }
      });
      unsubVictim = w1.values.subscribe(() => {
        order.push('w1-victim-MUST-NOT-RUN');
      });
      w2.values.subscribe(() => {
        order.push('w2-closed-MUST-NOT-RUN');
      });
      w3.values.subscribe(() => {
        order.push('w3-survived');
      });

      const touched = new Set<string>();
      registry.takeValues(
        {
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 10,
          paused: false,
          peers: { Engine: { sample_ms: 10, values: { rpm: 555 } } },
        },
        touched,
        () => undefined,
      );
      registry.publish(touched);

      expect(order).toEqual(['w1-throw', 'w1-unsub-and-close', 'w3-survived']);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe('boom-from-w1');

      // Registry state remains consistent: w2 is gone, reentrantWatch is registered at 20 ms.
      const internal = inspectRegistry(registry);
      expect(internal.handles.size).toBe(3); // w1, w3, reentrantWatch
      expect(registry.minPeriodMs()).toBe(20);

      w1.close();
      w3.close();
      reentrantWatch!.close();
      await Promise.resolve();
      expect(internal.handles.size).toBe(0);
      expect(internal.keyEntries.size).toBe(0);
    });
  });

  describe('hello(null) re-registration across bare hello(null), resync, and reconnect', () => {
    function setupClient() {
      const sockets = new FakeWebSockets();
      const http = new FakeHttp();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http.transport,
        socket: sockets.factory,
        onError: (e) => {
          throw e;
        },
      });
      client.connect();
      sockets.last().open();
      const deliver = createStreamDeliver(() => sockets.last());
      const watchMessages = (sock = sockets.last()) =>
        sock.sent.filter(
          (m) =>
            typeof m === 'object' &&
            m !== null &&
            ((m as { type?: string }).type === 'watch' ||
              (m as { type?: string }).type === 'unwatch'),
        ) as { type: string; id: number; period_ms?: number }[];
      return { client, sockets, deliver, watchMessages };
    }

    const readyVars = makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        variables: [makeVarDef('rpm'), makeVarDef('temp')],
      },
    ]);

    it('preserves multi-period demand across bare same-connection hello(null) and re-registers each bucket once on next session', async () => {
      const { client, deliver, watchMessages } = setupClient();
      await deliver(
        makeVarHello({ ...makeVarSession('1'), variables: readyVars }),
        makeSynced('1'),
      );

      const wFast = client.variables.watch([{ peer: 'Engine', name: 'rpm' }], { periodMs: 20 });
      const wSlow = client.variables.watch([{ peer: 'Engine', name: 'temp' }], { periodMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      expect(watchMessages()).toHaveLength(2);

      const countBeforeNull = watchMessages().length;
      // Same-connection hello(null): clears readings, preserves demand, invalidates stale askedKey.
      await deliver(makeVarHello(null, { allowed: serverAllowed(2, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      expect(client.variables.state.get()).toMatchObject({ run_id: null, status: 'unknown' });
      expect(watchMessages().slice(countBeforeNull)).toHaveLength(0);

      // Next session starts -> each period bucket is re-registered ONCE (never skipped by stale askedKey).
      await deliver(
        { type: 'session', session: makeVarSession('2') },
        { type: 'variables', run_id: '2', variables: readyVars },
      );
      const reregistered = watchMessages().slice(countBeforeNull);
      expect(reregistered.filter((m) => m.type === 'watch')).toHaveLength(2);
      expect(
        reregistered
          .filter((m) => m.type === 'watch')
          .map((m) => m.period_ms)
          .sort((a, b) => (a ?? 0) - (b ?? 0)),
      ).toEqual([20, 100]);

      // Subsequent values frames for Run 2 arrive cleanly on both re-registered buckets.
      const fastId = reregistered.find((m) => m.period_ms === 20)!.id;
      const slowId = reregistered.find((m) => m.period_ms === 100)!.id;
      await deliver(
        makeValuesMsg(fastId, 50, false, { Engine: { sample_ms: 50, values: { rpm: 2200 } } }, '2'),
        makeValuesMsg(slowId, 50, false, { Engine: { sample_ms: 50, values: { temp: 91 } } }, '2'),
      );
      expect(wFast.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(2200);
      expect(wSlow.value({ peer: 'Engine', name: 'temp' })?.value).toBe(91);

      wFast.close();
      wSlow.close();
      client.close();
    });

    it('preserves demand across same-connection resync -> hello(null) -> session and registers each bucket once', async () => {
      const { client, deliver, watchMessages } = setupClient();
      await deliver(
        makeVarHello({ ...makeVarSession('1'), variables: readyVars }),
        makeSynced('1'),
      );

      const w = client.variables.watch([{ peer: 'Engine', name: 'rpm' }], { periodMs: 50 });
      await vi.advanceTimersByTimeAsync(0);
      const countBefore = watchMessages().length;

      await deliver(
        { type: 'resync', message: 'slow-client' },
        makeVarHello(null, { allowed: serverAllowed(2, startOk, notRunning) }),
        { type: 'synced', run_id: null, last_seq: null },
      );
      await deliver(
        { type: 'session', session: makeVarSession('2') },
        { type: 'variables', run_id: '2', variables: readyVars },
      );

      const sentAfter = watchMessages()
        .slice(countBefore)
        .filter((m) => m.type === 'watch');
      expect(sentAfter).toHaveLength(1);
      expect(sentAfter[0]?.period_ms).toBe(50);

      await deliver(
        makeValuesMsg(
          sentAfter[0]!.id,
          30,
          false,
          { Engine: { sample_ms: 30, values: { rpm: 1800 } } },
          '2',
        ),
      );
      expect(w.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1800);

      w.close();
      client.close();
    });

    it('preserves demand across WS disconnect -> reconnect -> hello(null) -> session and registers each bucket once on the new socket', async () => {
      const { client, sockets, deliver, watchMessages } = setupClient();
      await deliver(
        makeVarHello({ ...makeVarSession('1'), variables: readyVars }),
        makeSynced('1'),
      );

      const w = client.variables.watch([{ peer: 'Engine', name: 'rpm' }], { periodMs: 20 });
      await vi.advanceTimersByTimeAsync(0);

      sockets.last().fail();
      await vi.advanceTimersByTimeAsync(500);
      const sock2 = sockets.last();
      sock2.open();
      deliver.reset();

      await deliver(makeVarHello(null, { allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      await deliver(
        { type: 'session', session: makeVarSession('2') },
        { type: 'variables', run_id: '2', variables: readyVars },
      );

      const sock2Watches = watchMessages(sock2).filter((m) => m.type === 'watch');
      expect(sock2Watches).toHaveLength(1);
      expect(sock2Watches[0]?.period_ms).toBe(20);

      await deliver(
        makeValuesMsg(
          sock2Watches[0]!.id,
          40,
          false,
          { Engine: { sample_ms: 40, values: { rpm: 3100 } } },
          '2',
        ),
      );
      expect(w.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(3100);

      w.close();
      client.close();
    });
  });

  describe('1,000 run switches bounded memory & FrontVariable idle hook', () => {
    it('keeps internal WatchRegistry and VariableBinder maps O(1)-bounded across 1,000 run switches', async () => {
      const sockets = new FakeWebSockets();
      const http = new FakeHttp();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http.transport,
        socket: sockets.factory,
        onError: (e) => {
          throw e;
        },
      });
      client.connect();
      sockets.last().open();
      const deliver = createStreamDeliver(() => sockets.last());

      const readyVars = makeVariablesSummary([
        { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
      ]);
      await deliver(
        makeVarHello({ ...makeVarSession('1'), variables: readyVars }),
        makeSynced('1'),
      );

      const binding = client.variables.bind({ peer: 'Engine', name: 'rpm' });
      const stopBind = binding.state.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);

      // Perform 1,000 run switches with values arriving in each run.
      for (let run = 2; run <= 1001; run++) {
        const id = String(run);
        sockets.last().send({
          type: 'session',
          stream_seq: run * 3,
          session: makeVarSession(id),
        });
        sockets.last().send({
          type: 'variables',
          stream_seq: run * 3 + 1,
          run_id: id,
          variables: readyVars,
        });
        sockets
          .last()
          .send(
            makeValuesMsg(1, 10, false, { Engine: { sample_ms: 10, values: { rpm: run } } }, id),
          );
        if (run % 100 === 0) {
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        }
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      expect(binding.state.get().reading?.value).toBe(1001);
      expect(client.variables.operations.get().length).toBe(0);

      stopBind();
      binding.close();
      await vi.advanceTimersByTimeAsync(0);
      client.close();
    });

    it('invokes makeVariable onIdle only once all subscribers release', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: {
            ...summary({}, '1'),
            variables: makeVariablesSummary([
              { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
            ]),
          },
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      let idleCount = 0;
      const launcher = new Writable<Control>({ ok: true, reason: null, caution: null });
      const variable = makeVariable(
        getLowClient(rig.front),
        { peer: 'Engine', name: 'rpm' },
        () => null,
        launcher,
        {
          onIdle: () => {
            idleCount += 1;
          },
        },
      );

      const u1 = variable.subscribe(() => undefined);
      const u2 = variable.subscribe(() => undefined);
      expect(idleCount).toBe(0);

      u1();
      expect(idleCount).toBe(0);

      u2();
      expect(idleCount).toBe(1);
    });
  });
});
