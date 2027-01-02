import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { VariableRef } from '@vehicle-sil/gui-client';
import { BATCH_MS, type VariableWatch } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../auth/auth-interceptor';
import { provideVisibleNow } from '../../testing/visible-now';
import { GraphWidget } from '../../widgets/graph-widget';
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

  it('uses direct client.variables.watch with zero values subscriptions, creates replacement before closing old watch, and avoids redundant watch churn', async () => {
    const client = TestBed.inject(GUI_CLIENT);
    const retention = TestBed.inject(WaveformHistoryRetention);
    await deliver(makeHello({ varCount: 4 }), { type: 'synced', run_id: '1', last_seq: 1 });

    const events: string[] = [];
    let valuesSubscribeCalls = 0;
    const origWatch = client.variables.watch.bind(client.variables);
    const watchSpy = vi
      .spyOn(client.variables, 'watch')
      .mockImplementation((vars, opts): VariableWatch => {
        const index = events.filter((e) => e.startsWith('open:')).length + 1;
        events.push(`open:${index}:history=${opts?.history ?? 0}`);
        const real = origWatch(vars, opts);
        return {
          values: {
            get: () => real.values.get(),
            subscribe: (...args) => {
              valuesSubscribeCalls += 1;
              return real.values.subscribe(...args);
            },
          },
          value: (r) => real.value(r),
          history: (r) => real.history(r),
          close: () => {
            events.push(`close:${index}`);
            real.close();
          },
        };
      });

    // Small custom points (50) should not inflate watch history to 600.
    expect(retention.retain(sigRef(0), 50)).toBe(true);
    await sendSample(100, { 'sig.val_0': 100 });
    await sendSample(200, { 'sig.val_0': 200 });

    // Re-touching sig 0 with <= points must NOT open a replacement watch.
    expect(retention.retain(sigRef(0), 50)).toBe(true);
    expect(events).toEqual(['open:1:history=50']);

    // Adding sig 1 with 1200 points must open watch #2 BEFORE closing watch #1.
    expect(retention.retain(sigRef(1), 1200)).toBe(true);
    expect(events).toEqual(['open:1:history=50', 'open:2:history=1200', 'close:1']);
    expect(valuesSubscribeCalls).toBe(0);

    // Verify sig 0's history survived the watch swap untouched.
    watchSpy.mockRestore();
    const probe = client.variables.watch([sigRef(0)], { history: 600 });
    expect(probe.history(sigRef(0))).toHaveLength(2);
    probe.close();
  });

  it('preserves history on ended Run, clears on Run switch/server restart/Reset without watch leaks, and blocks retention while idle', async () => {
    const retention = TestBed.inject(WaveformHistoryRetention);
    const client = TestBed.inject(GUI_CLIENT);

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
    await sendSample(100, { 'sig.val_0': 500 });
    await sendSample(200, { 'sig.val_0': 600 });

    // Transition Run 1 to ended (same instance + run_id): retained entry & history must survive.
    await deliver(makeHello({ runId: '1', instance: 'inst-1', state: 'ended', connected: false }), {
      type: 'synced',
      run_id: '1',
      last_seq: 2,
    });
    expect(retention.hasRun()).toBe(true);
    expect(retention.retainedCount()).toBe(1);
    expect(retention.isRetained(sigRef(0))).toBe(true);
    const probeEnded = client.variables.watch([sigRef(0)], { history: 600 });
    expect(probeEnded.history(sigRef(0))).toHaveLength(2);
    probeEnded.close();

    // Run switch to Run 2: clears retained map, closes watch, increments runRevision.
    const revBeforeRun2 = retention.runRevision();
    await deliver(makeHello({ runId: '2', instance: 'inst-1' }), {
      type: 'synced',
      run_id: '2',
      last_seq: 1,
    });
    expect(retention.retainedCount()).toBe(0);
    expect(retention.runRevision()).toBe(revBeforeRun2 + 1);
    expect(activeWatchIds()).toHaveLength(0);

    // Server restart with new instance but same run_id '2': clears retained map.
    expect(retention.retain(sigRef(0))).toBe(true);
    expect(retention.retainedCount()).toBe(1);
    await deliver(makeHello({ runId: '2', instance: 'inst-2' }), {
      type: 'synced',
      run_id: '2',
      last_seq: 1,
    });
    expect(retention.retainedCount()).toBe(0);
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
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(activeWatchIds().length).toBeGreaterThan(0);

      await deliver(makeHello({ runId: null, instance: 'inst-2' }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      expect(retention.hasRun()).toBe(false);
      expect(retention.retainedCount()).toBe(0);
      expect(activeWatchIds()).toHaveLength(0);
    }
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
