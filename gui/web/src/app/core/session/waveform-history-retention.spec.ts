import { Component, inject, signal } from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { VariableRef } from '@vehicle-sil/gui-client';
import { BATCH_MS, HISTORY_MAX, type VariableWatch } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../auth/auth-interceptor';
import { provideVisibleNow, type VisibleNow } from '../../testing/visible-now';
import { filterDashboard } from '../../widgets/dashboard-spec';
import { DashboardView } from '../../widgets/dashboard-view';
import { GraphWidget } from '../../widgets/graph-widget';
import {
  EAGER_VARIABLE_WATCH,
  Visibility,
  WAVEFORM_RETENTION_ALLOWED,
} from '../../widgets/visibility';
import { GUI_CLIENT, SOCKET_FACTORY } from './gui-client';
import { ServerConnection } from './server-connection';
import { WaveformHistoryRetention } from './waveform-history-retention';

type Rec = Record<string, unknown>;

const TAKES = { ok: true, reason: null, message: null, caution: null };
const ALLOWED = { start: TAKES, stop: TAKES, force: TAKES, save: { ...TAKES, caution: null } };
const RUNTIME = { mode: 'cold', state: 'idle', config: null, reason: null, message: null };

function makeSchema(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `sig.val_${i}`,
    type: 'real',
    role: 'output',
    writable: false,
    builtin: false,
    availability: 'active',
    unit: 'rpm',
    min: 0,
    max: 5000,
    step: null,
    description: '',
    enum: null,
  }));
}

function makeHello(
  opts: {
    runId?: string | null;
    instance?: string;
    state?: 'running' | 'ended';
    varCount?: number;
    connected?: boolean;
  } = {},
) {
  const {
    runId = '1',
    instance = 'inst-1',
    state = 'running',
    varCount = 40,
    connected = true,
  } = opts;
  return {
    type: 'hello',
    vehicle_sil_gui: 7,
    features: ['sample-provenance-v1'],
    version: '0.1.0',
    instance,
    runtime: RUNTIME,
    allowed: ALLOWED,
    session:
      runId === null
        ? null
        : {
            id: runId,
            state,
            file: 'simulation.yaml',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: state === 'running',
              process_alive: state === 'running',
              exit_code: state === 'ended' ? 0 : null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: ALLOWED,
            timeline_url: null,
            intent: {},
            variables: {
              state: state === 'ended' ? 'ended' : 'ready',
              reason: null,
              initial: { state: 'ready' },
              peers: [
                {
                  name: 'Engine',
                  connected,
                  step0_eligible: true,
                  incarnation: `inc-Engine-${runId}`,
                  connection_id: connected ? 1 : 0,
                  variables: makeSchema(varCount),
                },
              ],
              peers_omitted: 0,
              variables_omitted: 0,
              operations: [],
              operations_from_seq: 0,
            },
            launcher_state: {
              seq: 1,
              rev: 1,
              phase: state,
              paused: false,
              holding: false,
              speed: 1,
              pacing: 'on-time',
              stop: { requests: 0, by: null },
              scenario: false,
              allowed: { write: TAKES },
              outside: [],
            },
          },
    replay: null,
  };
}

function sigRef(index: number): VariableRef {
  return { peer: 'Engine', name: `sig.val_${index}` };
}

@Component({
  selector: 'app-test-retention-gated-graph',
  imports: [GraphWidget],
  providers: [
    {
      provide: WAVEFORM_RETENTION_ALLOWED,
      useFactory: () => inject(RetentionGatedGraphHost).allowed,
    },
  ],
  template: `<app-graph-widget [ref]="ref()" [options]="options()" />`,
})
class RetentionGatedGraphHost {
  readonly ref = signal<VariableRef>(sigRef(0));
  readonly options = signal<Readonly<Record<string, unknown>> | null>(null);
  readonly allowed = signal(true);
}

function trackRetentionWatches() {
  const client = TestBed.inject(GUI_CLIENT);
  const active = new Map<VariableWatch, { refs: readonly VariableRef[]; points: number }>();
  const events: string[] = [];
  const valuesSubscribed = vi.fn();
  const watch = client.variables.watch.bind(client.variables);
  const open: typeof watch = (refs, options) => {
    if (refs === 'all') throw new Error('Expected a named retention watch');
    const real = watch(refs, options);
    const points = options?.history ?? 0;
    const memberList = `${points}:${refs.map(({ name }) => name).join(',')}`;
    const handle: VariableWatch = {
      ...real,
      values: {
        get: () => real.values.get(),
        subscribe: (...args) => {
          valuesSubscribed();
          return real.values.subscribe(...args);
        },
      },
      close: () => {
        active.delete(handle);
        events.push(`close:${memberList}`);
        real.close();
      },
    };
    events.push(`open:${memberList}`);
    active.set(handle, { refs, points });
    return handle;
  };
  const spy = vi.spyOn(client.variables, 'watch').mockImplementation(open);
  return { active, events, open, spy, valuesSubscribed };
}

describe('WaveformHistoryRetention', () => {
  let fake: FakeWebSockets;
  let streamSeq = 1;

  beforeEach(() => {
    vi.useFakeTimers();
    streamSeq = 1;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        provideVisibleNow(),
      ],
    });
    // Ensure connection starts.
    TestBed.inject(ServerConnection);
    fake.last().open();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const deliver = async (...messages: Rec[]) => {
    for (const msg of messages) {
      const payload = msg['type'] === 'values' ? msg : { ...msg, stream_seq: streamSeq++ };
      fake.last().send(payload);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
  };

  const activeWatchIds = () => {
    const ids = new Set<number>();
    for (const msg of fake.last().sent as Rec[]) {
      if (typeof msg['id'] !== 'number') continue;
      if (msg['type'] === 'watch') ids.add(msg['id']);
      if (msg['type'] === 'unwatch') ids.delete(msg['id']);
    }
    return [...ids];
  };

  const sendSample = async (
    sampleMs: number,
    values: Record<string, number>,
    runId = '1',
    connectionId = 1,
  ) => {
    await Promise.resolve();
    const ids = activeWatchIds();
    expect(ids.length).toBeGreaterThan(0);
    await deliver(
      ...ids.map((id) => ({
        type: 'values',
        watch_id: id,
        run_id: runId,
        sim_ms: sampleMs,
        sim_ns: sampleMs * 1_000_000,
        paused: false,
        peers: {
          Engine: {
            sample_ms: sampleMs,
            sample_ns: sampleMs * 1_000_000,
            sample_connection_id: connectionId,
            values,
          },
        },
      })),
    );
  };

  it('retains 100,000 points for one signal and 600 for each of 31 other signals', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const client = TestBed.inject(GUI_CLIENT);
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });

    const watch = client.variables.watch.bind(client.variables);
    const { active, valuesSubscribed } = trackRetentionWatches();

    const refs = Array.from({ length: 32 }, (_, i) => sigRef(i));
    refs.forEach((ref, i) => retention.retain(ref, i === 0 ? 100_000 : 600));
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(activeWatchIds()).toHaveLength(1);
    const [id] = activeWatchIds();
    const socket = fake.last();
    const allValues = Object.fromEntries(refs.map(({ name }) => [name, 1]));
    for (let i = 1; i <= 100_000; i++) {
      socket.send({
        type: 'values',
        watch_id: id,
        run_id: '1',
        sim_ms: i,
        sim_ns: i * 1_000_000,
        paused: false,
        peers: {
          Engine: {
            sample_ms: i,
            sample_ns: i * 1_000_000,
            sample_connection_id: 1,
            values: i <= 65_537 ? allValues : { [refs[0].name]: 1 },
          },
        },
      });
      if (i % 1000 === 0) await vi.advanceTimersByTimeAsync(BATCH_MS);
    }

    let requested = 0;
    const lengths = new Map<string, number>();
    for (const [handle, { refs, points }] of active) {
      requested += refs.length * points;
      for (const ref of refs) lengths.set(ref.name, handle.history(ref).length);
    }
    expect.soft(requested, 'total requested history points').toBe(118_600);
    expect.soft(lengths.get(refs[0].name), 'large signal history').toBe(100_000);
    expect.soft([...lengths.values()].reduce((sum, count) => sum + count, 0)).toBe(118_600);
    expect(Math.max(...refs.slice(1).map(({ name }) => lengths.get(name) ?? Infinity))).toBe(600);
    expect(valuesSubscribed).not.toHaveBeenCalled();

    // Evict the oldest signal. Reopening it must allocate a fresh history.
    retention.retain(sigRef(32));
    expect(retention.isRetained(refs[0])).toBe(false);
    expect(active.size).toBe(1);
    const [[small, bucket]] = active;
    expect(bucket.points).toBe(600);
    expect(refs.slice(1).map((ref) => small.history(ref).length)).toEqual(Array(31).fill(600));
    const evicted = watch([refs[0]], { history: HISTORY_MAX });
    expect(evicted.history(refs[0])).toEqual([]);
    evicted.close();
  }, 30_000);

  it('automatically retains up to 32 signals in LRU order, evicts the least-recently used on the 33rd, and avoids lockout across 72 signals', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const client = TestBed.inject(GUI_CLIENT);
    await deliver(makeHello({ varCount: 75 }), { type: 'synced', run_id: '1', last_seq: 1 });

    // Retain signals 0..31 (cap 32).
    for (let i = 0; i < 32; i++) {
      expect(retention.retain(sigRef(i))).toBe(true);
    }
    expect(retention.retainedCount()).toBe(32);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    expect(retention.isRetained(sigRef(1))).toBe(true);

    // Stream samples into signals 0 and 1.
    await sendSample(100, { 'sig.val_0': 10, 'sig.val_1': 20 });
    await sendSample(200, { 'sig.val_0': 11, 'sig.val_1': 21 });

    // Touch signal 0 so signal 1 becomes the least-recently used entry.
    expect(retention.retain(sigRef(0))).toBe(true);

    // Adding the 33rd signal (32) must evict signal 1 (oldest untouched), NOT signal 0.
    expect(retention.retain(sigRef(32))).toBe(true);
    expect(retention.retainedCount()).toBe(32);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    expect(retention.isRetained(sigRef(1))).toBe(false);
    expect(retention.isRetained(sigRef(32))).toBe(true);

    // Verify signal 1's off-screen HistoryStore buffer was released immediately (no fake continuous line on return),
    // while signal 0 retained its 2 points.
    const probe0 = client.variables.watch([sigRef(0)], { history: 600 });
    const probe1 = client.variables.watch([sigRef(1)], { history: 600 });
    expect(probe0.history(sigRef(0))).toHaveLength(2);
    expect(probe1.history(sigRef(1))).toHaveLength(0);
    probe0.close();
    probe1.close();

    // Continuing through 72 total signals keeps the most recent 32 (40..71) with zero first-32 lockout.
    for (let i = 33; i < 72; i++) {
      expect(retention.retain(sigRef(i))).toBe(true);
    }
    expect(retention.retainedCount()).toBe(32);
    for (let i = 0; i < 40; i++) {
      expect(retention.isRetained(sigRef(i))).toBe(false);
    }
    for (let i = 40; i < 72; i++) {
      expect(retention.isRetained(sigRef(i))).toBe(true);
    }
  });

  it('preserves custom options.points = 2000 when leaving before the first sample arrives and respects Math.max across widgets', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });

    // Mount GraphWidget with options.points = 2000 and unmount BEFORE any sample arrives.
    const first = TestBed.createComponent(GraphWidget);
    first.componentRef.setInput('ref', sigRef(0));
    first.componentRef.setInput('options', { points: 2000 });
    first.detectChanges();
    expect(first.nativeElement.querySelector('[data-testid="graph-retain-toggle"]')).toBeNull();
    expect(retention.isRetained(sigRef(0))).toBe(true);

    // A second widget observing the same signal with default 600 points must NOT shrink its retention capacity.
    expect(retention.retain(sigRef(0), 600)).toBe(true);

    first.destroy();
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    // Stream 1,000 samples while off-screen (exceeding default 600).
    const ids = activeWatchIds();
    expect(ids.length).toBeGreaterThan(0);
    for (let i = 1; i <= 1000; i++) {
      for (const id of ids) {
        fake.last().send({
          type: 'values',
          watch_id: id,
          run_id: '1',
          sim_ms: i * 10,
          sim_ns: i * 10_000_000,
          paused: false,
          peers: {
            Engine: {
              sample_ms: i * 10,
              sample_ns: i * 10_000_000,
              sample_connection_id: 1,
              values: { 'sig.val_0': i },
            },
          },
        });
      }
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // Remount GraphWidget with options.points = 2000: all 1,000 points must be intact (never truncated to 600).
    const second = TestBed.createComponent(GraphWidget);
    second.componentRef.setInput('ref', sigRef(0));
    second.componentRef.setInput('options', { points: 2000 });
    second.detectChanges();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    second.detectChanges();

    const svg = second.nativeElement.querySelector('svg') as SVGElement;
    expect(svg.dataset['points']).toBe('1000');
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
  });

  it('opens both changed buckets before closing either, preserving points, gaps and the wire watch', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active, events, valuesSubscribed } = trackRetentionWatches();

    retention.retain(sigRef(0), 50);
    retention.retain(sigRef(1), 50);
    retention.retain(sigRef(2), 1200);
    retention.retain(sigRef(3));
    await sendSample(100, { 'sig.val_0': 100 });
    await sendSample(200, { 'sig.val_0': 200 }, '1', 2);
    const before = fake.last().sent.length;
    events.length = 0;

    retention.retain(sigRef(0), 50);
    retention.retain(sigRef(1), 20);
    expect(events).toEqual([]);

    retention.retain(sigRef(0), 1200);
    expect(events).toEqual([
      'open:1200:sig.val_2,sig.val_0',
      'open:50:sig.val_1',
      'close:50:sig.val_0,sig.val_1',
      'close:1200:sig.val_2',
    ]);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(fake.last().sent).toHaveLength(before);
    expect(activeWatchIds()).toHaveLength(1);
    const migrated = [...active].find(([, { points }]) => points === 1200)?.[0];
    expect(migrated?.history(sigRef(0))).toEqual([
      { sampleMs: 100, value: 100 },
      { sampleMs: 200, value: 200, gapBefore: true, gapKind: 'peer-change' },
    ]);
    expect(valuesSubscribed).not.toHaveBeenCalled();
  });

  it('closes only newly opened handles when building a replacement bucket fails', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active, events, open, spy } = trackRetentionWatches();

    retention.retain(sigRef(0), 50);
    retention.retain(sigRef(1), 50);
    retention.retain(sigRef(2), 1200);
    const previous = [...active.keys()];
    events.length = 0;
    spy.mockImplementation((refs, options) => {
      if (options?.history === 1200) throw new Error('watch creation failed');
      return open(refs, options);
    });

    expect(() => retention.retain(sigRef(1), 1200)).toThrow('watch creation failed');
    expect(events).toEqual(['open:50:sig.val_0', 'close:50:sig.val_0']);
    expect([...active.keys()]).toEqual(previous);
    expect(retention.retainedCount()).toBe(3);

    spy.mockImplementation(open);
    expect(retention.retain(sigRef(1), 1200)).toBe(true);
    expect(
      [...active.values()].map(({ refs, points }) => [points, refs.map(({ name }) => name)]),
    ).toEqual([
      [50, ['sig.val_0']],
      [1200, ['sig.val_1', 'sig.val_2']],
    ]);
  });

  it('uses the largest visible card demand and retains the last effective length off-screen', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const visibility = TestBed.inject(Visibility) as unknown as VisibleNow;
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active } = trackRetentionWatches();
    const length = () => [...active.values()].map(({ points }) => points);
    const mount = (points: number) => {
      const fixture = TestBed.createComponent(GraphWidget);
      fixture.componentRef.setInput('ref', sigRef(0));
      fixture.componentRef.setInput('options', { points });
      TestBed.tick();
      return fixture;
    };

    const small = mount(50);
    expect(length()).toEqual([50]);
    const medium = mount(600);
    expect(length()).toEqual([600]);
    const large = mount(2000);
    const max = mount(100_000);
    expect(length()).toEqual([100_000]);

    max.destroy();
    await Promise.resolve();
    expect(length()).toEqual([2000]);
    medium.destroy();
    await Promise.resolve();
    expect(length()).toEqual([2000]);
    large.destroy();
    await Promise.resolve();
    expect(length()).toEqual([50]);
    visibility.tell(false);
    TestBed.tick();
    await Promise.resolve();
    expect(length()).toEqual([50]);

    small.componentRef.setInput('options', { points: 600 });
    TestBed.tick();
    expect(length()).toEqual([50]);
    visibility.tell(true);
    TestBed.tick();
    expect(length()).toEqual([600]);
    retention.clearAll();
    small.destroy();
    expect(length()).toEqual([]);
    expect(retention.retainedCount()).toBe(0);
  });

  it('respects WAVEFORM_RETENTION_ALLOWED without evicting retained history and releases active demand on true -> false -> true transitions', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 35 }), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active } = trackRetentionWatches();
    const lengths = () => [...active.values()].map(({ points }) => points);
    const mountGated = (ref: VariableRef, points: number, allowed: boolean) => {
      const fixture = TestBed.createComponent(RetentionGatedGraphHost);
      fixture.componentInstance.ref.set(ref);
      fixture.componentInstance.options.set({ points });
      fixture.componentInstance.allowed.set(allowed);
      TestBed.tick();
      return fixture;
    };

    // Fallback graph with WAVEFORM_RETENTION_ALLOWED = false must not register or evict retained signals.
    for (let i = 0; i < 32; i++) retention.retain(sigRef(i));
    const blocked = mountGated(sigRef(32), 2000, false);
    expect(retention.retainedCount()).toBe(32);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    expect(retention.isRetained(sigRef(32))).toBe(false);
    expect(lengths()).toEqual([600]);
    blocked.destroy();

    // Multi-card demand with independent WAVEFORM_RETENTION_ALLOWED transitions preserves shared history.
    retention.clearAll();
    const small = mountGated(sigRef(0), 600, true);
    const large = mountGated(sigRef(0), 100_000, false);
    expect(lengths()).toEqual([600]);

    large.componentInstance.allowed.set(true);
    TestBed.tick();
    expect(lengths()).toEqual([100_000]);

    await sendSample(100, { 'sig.val_0': 10 }, '1', 1);
    await sendSample(200, { 'sig.val_0': 20 }, '1', 2);
    const sentBeforeToggle = fake.last().sent.length;

    // Toggling the larger card's gate false releases its demand via onCleanup and shrinks to remaining max (600).
    large.componentInstance.allowed.set(false);
    TestBed.tick();
    await Promise.resolve();
    expect(lengths()).toEqual([600]);

    // Toggling the last allowed card false releases all active demands while preserving background retention.
    small.componentInstance.allowed.set(false);
    TestBed.tick();
    await Promise.resolve();
    expect(lengths()).toEqual([600]);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(fake.last().sent).toHaveLength(sentBeforeToggle);

    // Samples arriving while gated off continue accumulating; options changes stay inactive until re-allowed.
    await sendSample(300, { 'sig.val_0': 30 }, '1', 2);
    large.componentInstance.options.set({ points: 2000 });
    TestBed.tick();
    expect(lengths()).toEqual([600]);

    large.componentInstance.allowed.set(true);
    TestBed.tick();
    expect(lengths()).toEqual([2000]);
    const [[watch]] = active;
    expect(watch.history(sigRef(0))).toEqual([
      { sampleMs: 100, value: 10 },
      { sampleMs: 200, value: 20, gapBefore: true, gapKind: 'peer-change' },
      { sampleMs: 300, value: 30 },
    ]);

    large.destroy();
    small.destroy();
  });

  it('releases history budget when 20 high-point demands shrink to 600 so later large signals are never starved', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const client = TestBed.inject(GUI_CLIENT);
    await deliver(makeHello({ varCount: 35 }), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active } = trackRetentionWatches();

    const refs = Array.from({ length: 32 }, (_, i) => sigRef(i));
    const high = refs.slice(0, 20).map((ref) => retention.registerDemand(ref, HISTORY_MAX)!);
    const low = refs.slice(0, 20).map((ref) => retention.registerDemand(ref, 600)!);
    const early = Object.fromEntries(refs.slice(0, 20).map(({ name }) => [name, 1]));
    await sendSample(1, early);

    // Release all 20 high demands while the 600-point demands remain active.
    for (const release of high) release();
    await Promise.resolve();
    expect([...active.values()].map(({ points }) => points)).toEqual([600]);

    // Stream 65,537 samples into the 20 lowered signals.
    const [id] = activeWatchIds();
    const socket = fake.last();
    for (let i = 2; i <= 65_537; i++) {
      socket.send({
        type: 'values',
        watch_id: id,
        run_id: '1',
        sim_ms: i,
        sim_ns: i * 1_000_000,
        paused: false,
        peers: {
          Engine: {
            sample_ms: i,
            sample_ns: i * 1_000_000,
            sample_connection_id: 1,
            values: early,
          },
        },
      });
      if (i % 1000 === 0) await vi.advanceTimersByTimeAsync(BATCH_MS);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    // Add 11 small signals (600) and 1 large signal (100,000); global budget must allow full recording.
    const rest = [
      ...refs.slice(20, 31).map((ref) => retention.registerDemand(ref, 600)!),
      retention.registerDemand(refs[31], HISTORY_MAX)!,
    ];
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await sendSample(65_538, Object.fromEntries(refs.map(({ name }) => [name, 2])));

    const totalRequested = [...active.values()].reduce(
      (sum, bucket) => sum + bucket.refs.length * bucket.points,
      0,
    );
    expect(totalRequested).toBe(118_600);
    const largeWatch = [...active].find(([, { points }]) => points === HISTORY_MAX)?.[0];
    const smallWatch = [...active].find(([, { points }]) => points === 600)?.[0];
    expect(largeWatch?.value(refs[31])?.value).toBe(2);
    expect(largeWatch?.history(refs[31])).toHaveLength(1);
    expect(smallWatch?.history(refs[20])).toHaveLength(1);

    const probe = client.variables.watch(refs, { history: HISTORY_MAX });
    expect(probe.history(refs[0])).toHaveLength(600);
    probe.close();

    for (const release of [...low, ...rest]) release();
    retention.clearAll();
  }, 30_000);

  it('drops a destroyed widget demand even if watch replacement throws during cleanup, reconciling on subsequent update or last unmount', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active, open, spy } = trackRetentionWatches();
    const lengths = () => [...active.values()].map(({ points }) => points);
    const mountGated = (points: number) => {
      const fixture = TestBed.createComponent(RetentionGatedGraphHost);
      fixture.componentInstance.ref.set(sigRef(0));
      fixture.componentInstance.options.set({ points });
      TestBed.tick();
      return fixture;
    };

    // Case 1: Surviving card updates options after failed watch replacement during high-card destroy.
    const tiny = mountGated(50);
    const small = mountGated(600);
    const large = mountGated(HISTORY_MAX);
    expect(lengths()).toEqual([HISTORY_MAX]);

    spy.mockImplementationOnce(() => {
      throw new Error('injected watch open failure');
    });
    large.destroy();
    await Promise.resolve();
    spy.mockImplementation(open);
    // Atomic rollback keeps the existing 100,000 watch active while recording settledPoints = 600.
    expect(lengths()).toEqual([HISTORY_MAX]);

    // Updating a surviving card reconciles to true active demand (2,000) instead of leaking 100,000.
    small.componentInstance.options.set({ points: 2000 });
    TestBed.tick();
    await Promise.resolve();
    expect(lengths()).toEqual([2000]);
    expect(active.size).toBe(1);

    tiny.destroy();
    await Promise.resolve();
    expect(lengths()).toEqual([2000]);
    small.destroy();
    await Promise.resolve();
    retention.clearAll();
    expect(active.size).toBe(0);

    // Case 2: Last surviving card destroys after failed watch replacement during high-card destroy.
    const survivingSmall = mountGated(600);
    const failingLarge = mountGated(HISTORY_MAX);
    await sendSample(1, { 'sig.val_0': 1 });

    spy.mockImplementationOnce(() => {
      throw new Error('injected watch open failure');
    });
    failingLarge.destroy();
    await Promise.resolve();
    spy.mockImplementation(open);
    expect(lengths()).toEqual([HISTORY_MAX]);

    // Destroying the last surviving card reconciles the off-screen watch down to 600 (not 100,000).
    survivingSmall.destroy();
    await Promise.resolve();
    expect(lengths()).toEqual([600]);

    const [id] = activeWatchIds();
    const socket = fake.last();
    for (let i = 2; i <= 1000; i++) {
      socket.send({
        type: 'values',
        watch_id: id,
        run_id: '1',
        sim_ms: i,
        sim_ns: i * 1_000_000,
        paused: false,
        peers: {
          Engine: {
            sample_ms: i,
            sample_ns: i * 1_000_000,
            sample_connection_id: 1,
            values: { 'sig.val_0': i },
          },
        },
      });
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    const [[watch]] = active;
    expect(watch.history(sigRef(0))).toHaveLength(600);
    retention.clearAll();
    expect(active.size).toBe(0);
  });

  it.each([
    [2, 20],
    [20, 2],
    [20, 20],
  ])(
    'preserves full history and gaps across DashboardView filter-out and remount for shared graphs (%d, %d)',
    async (firstPoints, secondPoints) => {
      TestBed.resetTestingModule();
      fake = new FakeWebSockets();
      TestBed.configureTestingModule({
        providers: [
          provideHttpClient(withInterceptors([authInterceptor])),
          provideHttpClientTesting(),
          { provide: SOCKET_FACTORY, useValue: fake.factory },
          provideVisibleNow(),
          { provide: EAGER_VARIABLE_WATCH, useValue: signal(true) },
        ],
      });
      TestBed.inject(ServerConnection);
      fake.last().open();

      const retention = TestBed.inject(WaveformHistoryRetention);
      await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });
      const fixture = TestBed.createComponent(DashboardView);
      const items = [firstPoints, secondPoints].map((points) => ({
        ...sigRef(0),
        widget: 'graph' as const,
        options: { points },
      }));
      const applyFilter = (query: string) => {
        fixture.componentRef.setInput(
          'spec',
          filterDashboard({ sections: [{ title: 'shared', items }] }, query),
        );
        fixture.componentRef.setInput('expandAll', query !== '');
        TestBed.tick();
      };
      const largeIndex = firstPoints === 20 ? 0 : 1;
      const readPlot = () => {
        const svgs = fixture.nativeElement.querySelectorAll('svg[data-points]');
        const svg = svgs[largeIndex] as SVGElement;
        return [Number(svg.dataset['points']), Number(svg.dataset['gaps'])];
      };

      applyFilter('');
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelectorAll('app-graph-widget')).toHaveLength(2);
      });

      for (let i = 1; i <= 10; i++) {
        await sendSample(i, { 'sig.val_0': i }, '1', i < 5 ? 1 : 2);
      }
      expect(readPlot()).toEqual([10, 1]);

      // Filter both shared graphs out in the same pass, deliver sample 11 while off-screen, then clear filter.
      applyFilter('nonmatching');
      await Promise.resolve();
      expect(retention.retainedCount()).toBe(1);

      await sendSample(11, { 'sig.val_0': 11 }, '1', 2);

      applyFilter('');
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      TestBed.tick();
      await Promise.resolve();
      expect(readPlot()).toEqual([11, 1]);

      fixture.destroy();
      retention.clearAll();
    },
  );

  it('does not truncate shared history when growing the larger of two mounted cards or remounting smaller-first', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active } = trackRetentionWatches();
    const watchOf = () => [...active.keys()][0];
    const lengths = () => [...active.values()].map(({ points }) => points);

    const mountGated = (points: number) => {
      const fixture = TestBed.createComponent(RetentionGatedGraphHost);
      fixture.componentInstance.ref.set(sigRef(0));
      fixture.componentInstance.options.set({ points });
      TestBed.tick();
      return fixture;
    };

    const small = mountGated(2);
    const large = mountGated(20);
    for (let i = 1; i <= 10; i++) {
      await sendSample(i, { 'sig.val_0': i }, '1', i < 5 ? 1 : 2);
    }
    expect(watchOf().history(sigRef(0))).toHaveLength(10);

    // Growing the larger card while the smaller card stays mounted must not truncate on onCleanup.
    large.componentInstance.options.set({ points: 50 });
    TestBed.tick();
    await Promise.resolve();
    expect(lengths()).toEqual([50]);
    expect(watchOf().history(sigRef(0))).toHaveLength(10);

    // Simultaneous unmount (large first, then small) keeps off-screen history at 50.
    large.destroy();
    small.destroy();
    await Promise.resolve();
    expect(lengths()).toEqual([50]);

    await sendSample(11, { 'sig.val_0': 11 }, '1', 2);
    expect(watchOf().history(sigRef(0))).toHaveLength(11);

    // Simultaneous remount with smaller card created before larger card must not truncate history.
    const remountSmall = TestBed.createComponent(RetentionGatedGraphHost);
    const remountLarge = TestBed.createComponent(RetentionGatedGraphHost);
    remountSmall.componentInstance.ref.set(sigRef(0));
    remountSmall.componentInstance.options.set({ points: 2 });
    remountLarge.componentInstance.ref.set(sigRef(0));
    remountLarge.componentInstance.options.set({ points: 50 });
    TestBed.tick();
    await Promise.resolve();

    expect(lengths()).toEqual([50]);
    const retained = watchOf().history(sigRef(0));
    expect(retained).toHaveLength(11);
    expect(retained.find((pt) => pt.gapBefore)?.sampleMs).toBe(5);
    const largeSvg = remountLarge.nativeElement.querySelector('svg[data-points]') as SVGElement;
    expect(largeSvg.dataset['points']).toBe('11');
    expect(largeSvg.dataset['gaps']).toBe('1');

    remountSmall.destroy();
    remountLarge.destroy();
    retention.clearAll();
  });

  it('coalesces 32 distinct point counts and ignores cleanup from an evicted entry', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });
    const { active, events, valuesSubscribed } = trackRetentionWatches();

    const evicted = retention.registerDemand(sigRef(0), HISTORY_MAX * 2)!;
    expect([...active.values()].map(({ points }) => points)).toEqual([HISTORY_MAX]);
    for (let i = 1; i < 32; i++) retention.retain(sigRef(i), 600 + i);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(active.size).toBe(32);
    expect(activeWatchIds()).toHaveLength(1);
    expect(valuesSubscribed).not.toHaveBeenCalled();

    retention.retain(sigRef(32), 632);
    expect(retention.isRetained(sigRef(0))).toBe(false);
    const eventCount = events.length;
    evicted();
    expect(events).toHaveLength(eventCount);
    expect(retention.isRetained(sigRef(0))).toBe(false);

    const low = retention.registerDemand(sigRef(0), 50)!;
    const high = retention.registerDemand(sigRef(0), 2000)!;
    evicted();
    expect([...active.values()].find(({ refs }) => refs[0].name === sigRef(0).name)?.points).toBe(
      2000,
    );
    retention.clearAll();
    low();
    high();
    expect(active.size).toBe(0);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(activeWatchIds()).toHaveLength(0);
  });

  it('preserves history on ended Run, clears on Run switch/server restart/Reset without watch leaks, and blocks retention while idle', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const { active } = trackRetentionWatches();

    // Idle (session === null): hasRun is false and retain() is a no-op.
    await deliver(makeHello({ runId: null }), { type: 'synced', run_id: null, last_seq: 0 });
    expect(retention.hasRun()).toBe(false);
    expect(retention.retain(sigRef(0))).toBe(false);
    expect(retention.retainedCount()).toBe(0);
    expect(activeWatchIds()).toHaveLength(0);

    // Start Run 1, retain sig 0, record 2 samples.
    await deliver(makeHello({ runId: '1', instance: 'inst-1' }), {
      type: 'synced',
      run_id: '1',
      last_seq: 1,
    });
    expect(retention.hasRun()).toBe(true);
    expect(retention.retain(sigRef(0))).toBe(true);
    expect(retention.retain(sigRef(1), 1200)).toBe(true);
    await sendSample(100, { 'sig.val_0': 500 });
    await sendSample(200, { 'sig.val_0': 600 });

    // Resync in the same Run keeps both background handles.
    const handles = [...active.keys()];
    const revBeforeResync = retention.runRevision();
    await deliver({ type: 'resync', message: 'slow-client' });
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 2 });
    expect([...active.keys()]).toEqual(handles);
    expect(retention.runRevision()).toBe(revBeforeResync);
    expect(activeWatchIds()).toHaveLength(1);

    // Transition Run 1 to ended (same instance + run_id): retained entry & history must survive.
    await deliver(makeHello({ runId: '1', instance: 'inst-1', state: 'ended', connected: false }), {
      type: 'synced',
      run_id: '1',
      last_seq: 2,
    });
    expect(retention.hasRun()).toBe(true);
    expect(retention.retainedCount()).toBe(2);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    expect([...active.keys()]).toEqual(handles);
    expect(handles[0].history(sigRef(0))).toHaveLength(2);

    // Run switch to Run 2: clears retained map, closes watch, increments runRevision.
    const revBeforeRun2 = retention.runRevision();
    await deliver(makeHello({ runId: '2', instance: 'inst-1' }), {
      type: 'synced',
      run_id: '2',
      last_seq: 1,
    });
    expect(retention.retainedCount()).toBe(0);
    expect(retention.runRevision()).toBe(revBeforeRun2 + 1);
    expect(active.size).toBe(0);
    expect(activeWatchIds()).toHaveLength(0);

    // Server restart with new instance but same run_id '2': clears retained map.
    expect(retention.retain(sigRef(0))).toBe(true);
    expect(retention.retain(sigRef(1), 1200)).toBe(true);
    expect(retention.retainedCount()).toBe(2);
    await deliver(makeHello({ runId: '2', instance: 'inst-2' }), {
      type: 'synced',
      run_id: '2',
      last_seq: 1,
    });
    expect(retention.retainedCount()).toBe(0);
    expect(active.size).toBe(0);
    expect(activeWatchIds()).toHaveLength(0);

    // 17 repeated Run -> Reset (hello(session: null)) cycles must leak 0 server watches.
    for (let cycle = 1; cycle <= 17; cycle++) {
      const id = String(10 + cycle);
      await deliver(makeHello({ runId: id, instance: 'inst-2' }), {
        type: 'synced',
        run_id: id,
        last_seq: 1,
      });
      expect(retention.retain(sigRef(0))).toBe(true);
      expect(retention.retain(sigRef(1), 1200)).toBe(true);
      expect(active.size).toBe(2);
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(activeWatchIds().length).toBeGreaterThan(0);

      await deliver(makeHello({ runId: null, instance: 'inst-2' }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      expect(retention.hasRun()).toBe(false);
      expect(retention.retainedCount()).toBe(0);
      expect(active.size).toBe(0);
      expect(activeWatchIds()).toHaveLength(0);
    }
  });

  it('closes every retention bucket when the service is destroyed', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const { active } = trackRetentionWatches();
    await deliver(makeHello(), { type: 'synced', run_id: '1', last_seq: 1 });
    const cleanup = retention.registerDemand(sigRef(0), 50)!;
    retention.retain(sigRef(1));
    expect(active.size).toBe(2);
    TestBed.resetTestingModule();
    cleanup();
    expect(active.size).toBe(0);
    expect(retention.retain(sigRef(0))).toBe(false);
  });

  it('clearAll() releases retained entries without triggering a reactive re-add loop on mounted GraphWidgets', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });

    const fixture = TestBed.createComponent(GraphWidget);
    fixture.componentRef.setInput('ref', sigRef(0));
    fixture.detectChanges();
    expect(retention.retainedCount()).toBe(1);

    const revBeforeClear = retention.runRevision();
    retention.clearAll();
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();

    expect(retention.retainedCount()).toBe(0);
    expect(retention.runRevision()).toBe(revBeforeClear);
    expect(retention.isRetained(sigRef(0))).toBe(false);

    // Subsequent values and variables updates for the same run must not re-add it silently.
    await sendSample(100, { 'sig.val_0': 123 });
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: makeHello({ varCount: 4 }).session!.variables,
    });
    fixture.detectChanges();
    expect(retention.retainedCount()).toBe(0);
  });

  it('clears retained entries and increments runRevision on a same-batch [hello(session: null), session(id: 1), synced] with identical instance and run_id', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ runId: '1', instance: 'inst-1', varCount: 4 }), {
      type: 'synced',
      run_id: '1',
      last_seq: 1,
    });
    expect(retention.retain(sigRef(0))).toBe(true);
    await sendSample(100, { 'sig.val_0': 500 });
    expect(retention.retainedCount()).toBe(1);
    expect(activeWatchIds().length).toBeGreaterThan(0);

    const revBefore = retention.runRevision();
    await deliver(
      makeHello({ runId: null, instance: 'inst-1', varCount: 4 }),
      {
        type: 'session',
        session: makeHello({ runId: '1', instance: 'inst-1', varCount: 4 }).session,
      },
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    expect(retention.hasRun()).toBe(true);
    expect(retention.runRevision()).toBe(revBefore + 1);
    expect(retention.retainedCount()).toBe(0);
    expect(retention.isRetained(sigRef(0))).toBe(false);
    expect(activeWatchIds()).toHaveLength(0);
  });
});
