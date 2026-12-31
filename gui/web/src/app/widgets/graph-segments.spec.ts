import { TestBed } from '@angular/core/testing';
import type { VariablePeer } from '@vehicle-sil/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { GraphWidget, plot } from './graph-widget';
import { splitHistorySegments } from './graph-segments';
import { Visibility } from './visibility';
import { GUI_CLIENT } from '../core/session/gui-client';
import {
  TAKES,
  engineProtocol,
  launcherState,
  ref,
  synced,
  useWidgetRig,
  values,
  variable,
} from '../testing/widget-test-harness';
import {
  WorkbenchWaveGapTracker,
  buildWaveTracks,
  computeWaveDomain,
  emptyInheritedWaves,
  mergeInheritedBreaks,
  mergeScopedInheritedWaves,
  readScopedInheritedWaves,
  refKey,
  type WavePoint,
  type WaveSelection,
} from '../../../workbench/src/workbench-waves';

const GRAPH_SCHEMA = [
  variable('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
  variable('engine.demand', { type: 'real', unit: '%', min: 0, max: 100 }),
];

const { hello, variables } = engineProtocol(GRAPH_SCHEMA);

function peerMsg(
  connected: boolean,
  connectionId: number,
  incarnation: string,
  runId = '1',
  state = 'ready',
) {
  return {
    type: 'variables',
    run_id: runId,
    variables: {
      ...variables(state, connected),
      peers: [
        {
          name: 'Engine',
          connected,
          step0_eligible: true,
          incarnation,
          connection_id: connectionId,
          variables: GRAPH_SCHEMA,
        },
      ],
    },
  };
}

function valuesMsg(
  sampleMs: number,
  peerValues: Record<string, unknown>,
  opts: {
    runId?: string;
    paused?: boolean;
    holding?: boolean;
    timeEpoch?: number;
    connectionId?: number;
    watchId?: number;
  } = {},
) {
  const {
    runId = '1',
    paused = false,
    holding = false,
    timeEpoch,
    connectionId,
    watchId = 1,
  } = opts;
  return {
    type: 'values',
    watch_id: watchId,
    run_id: runId,
    sim_ms: sampleMs,
    sim_ns: sampleMs * 1_000_000,
    paused,
    holding,
    ...(timeEpoch !== undefined ? { time_epoch: timeEpoch } : {}),
    peers: {
      Engine: {
        sample_ms: sampleMs,
        sample_ns: sampleMs * 1_000_000,
        ...(connectionId !== undefined ? { sample_connection_id: connectionId } : {}),
        values: peerValues,
      },
    },
  };
}

function parsePolylineXs(el: Element): number[] {
  const raw = el.getAttribute('points') ?? '';
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => Number(pair.split(',')[0]));
}

describe('graph-segments pure helpers and plot()', () => {
  it('keeps normal continuous numeric and boolean samples in a single segment and preserves 0/false/true', () => {
    const num = plot(
      [
        { sampleMs: 100, value: 800 },
        { sampleMs: 200, value: 900 },
        { sampleMs: 300, value: 1000 },
      ],
      undefined,
    );
    expect(num).not.toBeNull();
    expect(num!.gapCount).toBe(0);
    expect(num!.segments).toEqual([
      { kind: 'line', points: '0.0,100.0 150.0,50.0 300.0,0.0', count: 3 },
    ]);

    const bools = plot(
      [
        { sampleMs: 10, value: false },
        { sampleMs: 20, value: true },
        { sampleMs: 30, value: 0 },
      ],
      undefined,
    );
    expect(bools).not.toBeNull();
    expect(bools!.gapCount).toBe(0);
    expect(bools!.segments).toHaveLength(1);
    expect(bools!.segments[0]).toEqual({
      kind: 'line',
      points: '0.0,100.0 150.0,0.0 300.0,100.0',
      count: 3,
    });
  });

  it('renders an isolated single point as a point segment instead of an invisible polyline', () => {
    const single = plot([{ sampleMs: 100, value: 42 }], undefined);
    expect(single).not.toBeNull();
    expect(single!.gapCount).toBe(0);
    expect(single!.segments).toEqual([{ kind: 'point', cx: '300.0', cy: '50.0', count: 1 }]);
  });

  it('splits segments across null, NaN, Infinity, and non-monotonic sampleMs without phantom edge gaps', () => {
    const withNull = plot(
      [
        { sampleMs: 50, value: null },
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 10 },
        { sampleMs: 300, value: null },
        { sampleMs: 400, value: 10 },
        { sampleMs: 500, value: 10 },
        { sampleMs: 600, value: Number.NaN },
      ],
      undefined,
    );
    expect(withNull).not.toBeNull();
    expect(withNull!.gapCount).toBe(1);
    expect(withNull!.segments).toHaveLength(2);
    expect(withNull!.segments[0].kind).toBe('line');
    expect(withNull!.segments[1].kind).toBe('line');

    const withInfAndIsolated = plot(
      [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 20 },
        { sampleMs: 300, value: Number.POSITIVE_INFINITY },
        { sampleMs: 400, value: 15 },
      ],
      undefined,
    );
    expect(withInfAndIsolated!.gapCount).toBe(1);
    expect(withInfAndIsolated!.segments.map((s) => s.kind)).toEqual(['line', 'point']);

    const nonMonotonic = splitHistorySegments([
      { sampleMs: 100, value: 1 },
      { sampleMs: 200, value: 2 },
      { sampleMs: 200, value: 3 },
      { sampleMs: 300, value: 4 },
      { sampleMs: 150, value: 5 },
      { sampleMs: 250, value: 6 },
    ]);
    expect(nonMonotonic).toEqual([
      [
        { sampleMs: 100, value: 1 },
        { sampleMs: 200, value: 2 },
      ],
      [
        { sampleMs: 200, value: 3 },
        { sampleMs: 300, value: 4 },
      ],
      [
        { sampleMs: 150, value: 5 },
        { sampleMs: 250, value: 6 },
      ],
    ]);
  });

  it('splits strictly at breakAfterMs boundaries (prev.sampleMs <= b && b < next.sampleMs)', () => {
    const segs = splitHistorySegments(
      [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 10 },
        { sampleMs: 500, value: 10 },
        { sampleMs: 600, value: 10 },
      ],
      new Set([200]),
    );
    expect(segs).toHaveLength(2);
    expect(segs[0].map((p) => p.sampleMs)).toEqual([100, 200]);
    expect(segs[1].map((p) => p.sampleMs)).toEqual([500, 600]);
  });
});

describe('GraphWidget gap segmentation (cases 1-7 and wire races)', () => {
  const rig = useWidgetRig();

  async function mountGraph(name = 'engine.speed') {
    const fixture = TestBed.createComponent(GraphWidget);
    fixture.componentRef.setInput('ref', ref(name));
    fixture.detectChanges();
    rig.fake.last().open();
    await rig.deliver(fixture, hello('ready'), synced());
    return fixture;
  }

  it('(1) renders normal continuous samples as a single polyline with zero gaps', async () => {
    const fixture = await mountGraph();
    for (const [ms, rpm] of [
      [100, 800],
      [200, 900],
      [300, 1000],
    ]) {
      await rig.deliver(fixture, valuesMsg(ms, { 'engine.speed': rpm }, { connectionId: 1 }));
    }
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(svg.getAttribute('aria-label')).toBe('グラフ: 最後の値 1000 rpm、3 点、0.1 から 0.3 秒');
    expect(svg.querySelector('polyline.line')?.getAttribute('points')).toBe(
      '0.0,100.0 150.0,50.0 300.0,0.0',
    );
  });

  it('(2) stays a single continuous polyline across initial 0 ms holding, Pause (awaitingStopPoint -> paused), Step, and Resume', async () => {
    const fixture = await mountGraph();
    // Initial 0 ms holding before first samples arrive must not arm a gap.
    await rig.deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        ...launcherState(TAKES, 5),
        paused: true,
        paused_at_ms: 0,
        paused_at_ns: 0,
        time_epoch: 1,
        holding: true,
      },
    });
    await rig.deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        ...launcherState(TAKES, 5),
        paused: false,
        paused_at_ms: null,
        paused_at_ns: null,
        time_epoch: 1,
        holding: false,
      },
    });
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 1200 }, { connectionId: 1 }));

    // Pause requested: awaitingStopPoint briefly before paused frame arrives.
    await rig.deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        ...launcherState(TAKES, 6),
        paused: true,
        paused_at_ms: 250,
        paused_at_ns: 250_000_000,
        time_epoch: 2,
        holding: false,
      },
    });
    await rig.deliver(
      fixture,
      valuesMsg(250, { 'engine.speed': 1200 }, { paused: true, timeEpoch: 2, connectionId: 1 }),
    );

    // Step while paused.
    await rig.deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        ...launcherState(TAKES, 7),
        paused: true,
        paused_at_ms: 300,
        paused_at_ns: 300_000_000,
        time_epoch: 3,
        holding: false,
      },
    });
    await rig.deliver(
      fixture,
      valuesMsg(300, { 'engine.speed': 1250 }, { paused: true, timeEpoch: 3, connectionId: 1 }),
    );

    // Resume transition and running sample.
    await rig.deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        ...launcherState(TAKES, 8),
        paused: false,
        paused_at_ms: null,
        paused_at_ns: null,
        time_epoch: 4,
        holding: false,
      },
    });
    await rig.deliver(
      fixture,
      valuesMsg(350, { 'engine.speed': 1300 }, { paused: false, timeEpoch: 4, connectionId: 1 }),
    );

    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(parsePolylineXs(svg.querySelector('polyline.line')!)).toHaveLength(5);
  });

  it('(3) splits across ECU stop and same-value restart, rendering isolated first point as circle then two polylines', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(fixture, peerMsg(false, 0, 'inc-Engine'));
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));

    // First post-restart sample (exact same value 1200 rpm): renders as visible dot without bridging.
    await rig.deliver(fixture, valuesMsg(500, { 'engine.speed': 1200 }, { connectionId: 2 }));
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(1);
    expect(svg.querySelector('circle.dot')?.getAttribute('r')).toBe('2.5');
    expect(svg.getAttribute('aria-label')).toContain('欠測 1 区間');

    // Second post-restart sample: becomes a 2nd polyline, strictly to the right of the 1st.
    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 1200 }, { connectionId: 2 }));
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    const leftXs = parsePolylineXs(lines[0]);
    const rightXs = parsePolylineXs(lines[1]);
    expect(leftXs).toHaveLength(2);
    expect(rightXs).toHaveLength(2);
    expect(leftXs.at(-1)!).toBeLessThan(rightXs[0]);
  });

  it('(3b-trailing) extends pre-stop segment with trailing old-cid sample without spurious split or gap bridge', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(2450, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(2500, { 'engine.speed': 800 }, { connectionId: 1 }));

    // Same batch delivers variables(connected=false) AND trailing pre-stop sample from cid=1.
    await rig.deliver(
      fixture,
      peerMsg(false, 0, 'inc-Engine'),
      valuesMsg(2550, { 'engine.speed': 800 }, { connectionId: 1 }),
    );
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(parsePolylineXs(svg.querySelector('polyline.line')!)).toHaveLength(3);
    expect(svg.dataset['gaps']).toBe('0');

    // Restart with cid=2 and same value 800 rpm.
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(4105, { 'engine.speed': 800 }, { connectionId: 2 }));
    await rig.deliver(fixture, valuesMsg(4155, { 'engine.speed': 800 }, { connectionId: 2 }));

    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(3);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
  });

  it('(3b-early-values) splits cleanly when post-restart values(cid: 3) arrive before variables(connected: true, cid: 3)', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(650, { 'engine.speed': 800 }, { connectionId: 2 }));
    await rig.deliver(fixture, valuesMsg(700, { 'engine.speed': 800 }, { connectionId: 2 }));

    // Stop keeps connection_id: 2 while connected: false.
    await rig.deliver(fixture, peerMsg(false, 2, 'inc-Engine-2'));

    // Early post-restart values(cid: 3) arrives BEFORE variables(connected: true, cid: 3).
    await rig.deliver(fixture, valuesMsg(2105, { 'engine.speed': 800 }, { connectionId: 3 }));
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(1);

    // Delayed variables(connected: true, cid: 3) arrives, followed by values(2125, cid: 3):
    // must NOT introduce a spurious split at 2105.
    await rig.deliver(fixture, peerMsg(true, 3, 'inc-Engine-3'));
    await rig.deliver(fixture, valuesMsg(2125, { 'engine.speed': 800 }, { connectionId: 3 }));

    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(parsePolylineXs(lines[0])).toHaveLength(2);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
  });

  it('(4) splits on immediate connection_id / generation change without an observed stop', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }, { connectionId: 1 }));

    // Single WS batch switches directly from cid=1 to cid=2 with no intermediate connected=false.
    await rig.deliver(
      fixture,
      peerMsg(true, 2, 'inc-Engine-2'),
      valuesMsg(500, { 'engine.speed': 800 }, { connectionId: 2 }),
    );
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(1);

    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 800 }, { connectionId: 2 }));
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(2);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
  });

  it('(4-fallback) splits on immediate generation change even when values omit sample_connection_id', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }));

    // Immediate generation swap without connected=false and without sample_connection_id.
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(500, { 'engine.speed': 800 }));
    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 800 }));

    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(2);
  });

  it('(5-buffered-close) avoids phantom gap when pre-close values frame is buffered in Connection.pending before socket.close()', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }, { connectionId: 1 }));

    // Queue a pre-close values(300) frame without letting BATCH_MS expire, then close the socket.
    const sock1 = rig.fake.last();
    sock1.send(valuesMsg(300, { 'engine.speed': 800 }, { connectionId: 1 }));
    sock1.close();
    await vi.advanceTimersByTimeAsync(100);
    fixture.detectChanges();

    // Reconnect and deliver post-reconnect samples [600, 700].
    await vi.advanceTimersByTimeAsync(1500);
    const sock2 = rig.fake.last();
    expect(sock2).not.toBe(sock1);
    rig.resetStreamSeq();
    sock2.open();
    await rig.deliver(fixture, hello('ready', '1'), synced('1'));
    const watchMsg = [...sock2.sent]
      .reverse()
      .find(
        (m): m is { type: 'watch'; id: number } =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'watch',
      );
    expect(watchMsg).toBeDefined();

    await rig.deliver(
      fixture,
      valuesMsg(600, { 'engine.speed': 800 }, { connectionId: 1, watchId: watchMsg!.id }),
      valuesMsg(700, { 'engine.speed': 800 }, { connectionId: 1, watchId: watchMsg!.id }),
    );

    const svg = rig.element<SVGElement>(fixture, 'svg');
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(3);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
  });

  it('(4-same-batch) keeps pre-swap sample in pre-gap segment when values(300) and variables(swap) arrive in one batch', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }, { connectionId: 1 }));

    await rig.deliver(
      fixture,
      valuesMsg(300, { 'engine.speed': 800 }, { connectionId: 1 }),
      peerMsg(true, 2, 'inc-Engine-2'),
      valuesMsg(600, { 'engine.speed': 800 }, { connectionId: 2 }),
      valuesMsg(700, { 'engine.speed': 800 }, { connectionId: 2 }),
    );

    const svg = rig.element<SVGElement>(fixture, 'svg');
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(3);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
  });

  it('(3-same-batch-fallback) keeps pre-stop sample in pre-gap segment when values(300) and variables(connected=false) arrive in one batch without sample_connection_id', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }));

    await rig.deliver(
      fixture,
      valuesMsg(300, { 'engine.speed': 800 }),
      peerMsg(false, 0, 'inc-Engine'),
    );
    await rig.deliver(
      fixture,
      peerMsg(true, 2, 'inc-Engine-2'),
      valuesMsg(600, { 'engine.speed': 800 }),
      valuesMsg(700, { 'engine.speed': 800 }),
    );

    const svg = rig.element<SVGElement>(fixture, 'svg');
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(3);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
  });

  it('(5) splits at pre-disconnect boundary across WS disconnect and multi-frame same-value resync burst', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(1150, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(1200, { 'engine.speed': 800 }, { connectionId: 1 }));

    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);

    // WebSocket drops after 1200 ms.
    rig.fake.last().close();
    await vi.advanceTimersByTimeAsync(100);
    fixture.detectChanges();

    // Advance reconnect backoff so socket 2 opens, then deliver hello + synced + 2 frames in one burst.
    await vi.advanceTimersByTimeAsync(1500);
    const sock2 = rig.fake.last();
    expect(sock2).not.toBe(rig.fake.sockets[0]);
    rig.resetStreamSeq();
    sock2.open();

    // Find the watch_id registered on the reconnected socket after hello + synced.
    await rig.deliver(fixture, hello('ready', '1'), synced('1'));
    const watchMsg = [...sock2.sent]
      .reverse()
      .find(
        (m): m is { type: 'watch'; id: number } =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'watch',
      );
    expect(watchMsg).toBeDefined();

    await rig.deliver(
      fixture,
      valuesMsg(2520, { 'engine.speed': 800 }, { connectionId: 1, watchId: watchMsg!.id }),
      valuesMsg(2570, { 'engine.speed': 800 }, { connectionId: 1, watchId: watchMsg!.id }),
    );

    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(svg.querySelectorAll('circle.dot')).toHaveLength(0);
    expect(parsePolylineXs(lines[0])).toHaveLength(2);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
  });

  it('(6) preserves gaps on Run end and resets cleanly on Run switch and variable switch', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, peerMsg(false, 0, 'inc-Engine'));
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(500, { 'engine.speed': 1000 }, { connectionId: 2 }));
    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 1000 }, { connectionId: 2 }));

    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');

    // Run 1 ends: recorded segments and gaps stay intact.
    await rig.deliver(
      fixture,
      {
        type: 'session',
        session: {
          ...hello('ended', '1').session,
          state: 'ended',
          phase: 'ended',
          launcher_state: null,
          result: { ok: true, passed: true, summary: 'ended', exit_code: 0 },
          variables: variables('ended', true),
        },
      },
      peerMsg(true, 2, 'inc-Engine-2', '1', 'ended'),
    );
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(2);

    // Run 2 starts: all previous boundaries (including b=200) must be cleared.
    await rig.deliver(fixture, hello('ready', '2'), synced('2'));
    const sock = rig.fake.last();
    const watch2 = [...sock.sent]
      .reverse()
      .find(
        (m): m is { type: 'watch'; id: number } =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'watch',
      );
    expect(watch2).toBeDefined();
    for (const [ms, rpm] of [
      [100, 900],
      [200, 950],
      [300, 1000],
      [400, 1050],
    ]) {
      await rig.deliver(
        fixture,
        valuesMsg(
          ms,
          { 'engine.speed': rpm },
          { runId: '2', connectionId: 1, watchId: watch2!.id },
        ),
      );
    }
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);

    // Introduce a gap on engine.speed, then switch widget ref to engine.demand: tracker resets.
    await rig.deliver(fixture, peerMsg(false, 0, 'inc-Engine', '2'));
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2', '2'));
    await rig.deliver(
      fixture,
      valuesMsg(
        700,
        { 'engine.speed': 1050 },
        { runId: '2', connectionId: 2, watchId: watch2!.id },
      ),
    );
    expect(svg.dataset['gaps']).toBe('1');

    fixture.componentRef.setInput('ref', ref('engine.demand'));
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    const watchDemand = [...sock.sent]
      .reverse()
      .find(
        (m): m is { type: 'watch'; id: number } =>
          typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'watch',
      );
    await rig.deliver(
      fixture,
      valuesMsg(
        100,
        { 'engine.demand': 20 },
        { runId: '2', connectionId: 2, watchId: watchDemand!.id },
      ),
      valuesMsg(
        500,
        { 'engine.demand': 25 },
        { runId: '2', connectionId: 2, watchId: watchDemand!.id },
      ),
    );
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
  });

  it('(7) splits across null samples and does not false-split on off-screen visibility toggle', async () => {
    const fixture = await mountGraph();
    for (const [ms, val] of [
      [100, 10],
      [200, 10],
      [300, null],
      [400, 10],
      [500, 10],
    ] as const) {
      await rig.deliver(fixture, values(ms, false, { 'engine.speed': val }));
    }
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(2);
  });

  it('(7-visibility) does not false-split when toggled off-screen and back while history stays uninterrupted', async () => {
    let listener: ((shown: boolean) => void) | null = null;
    vi.spyOn(TestBed.inject(Visibility), 'observe').mockImplementation(
      (_el: Element, cb: (shown: boolean) => void) => {
        listener = cb;
        cb(true);
        return () => {
          listener = null;
        };
      },
    );
    const fixture = await mountGraph();
    // Keep another active watch on engine.speed so history remains uninterrupted while off-screen.
    const keepWatch = TestBed.inject(GUI_CLIENT).variables.watch([ref('engine.speed')], {
      periodMs: 100,
      history: 600,
    });
    try {
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      const sock = rig.fake.last();
      const watchIds = sock.sent
        .filter(
          (m): m is { type: 'watch'; id: number } =>
            typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'watch',
        )
        .map((m) => m.id);
      const sendToAll = async (ms: number, rpm: number) => {
        await rig.deliver(
          fixture,
          ...watchIds.map((id) =>
            valuesMsg(ms, { 'engine.speed': rpm }, { connectionId: 1, watchId: id }),
          ),
        );
      };

      await sendToAll(100, 1000);
      await sendToAll(200, 1050);

      // Scroll off-screen, keep receiving uninterrupted samples, then scroll back on-screen.
      listener!(false);
      fixture.detectChanges();
      await sendToAll(300, 1100);
      listener!(true);
      fixture.detectChanges();
      await sendToAll(400, 1150);

      const svg = rig.element<SVGElement>(fixture, 'svg');
      expect(svg.dataset['segments']).toBe('1');
      expect(svg.dataset['gaps']).toBe('0');
      expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
      expect(parsePolylineXs(svg.querySelector('polyline.line')!)).toHaveLength(4);
    } finally {
      keepWatch.close();
    }
  });
});

describe('workbench-waves gap segmentation and tracker', () => {
  const speedTrace: WaveSelection = {
    peer: 'Engine',
    name: 'engine.speed',
    type: 'real',
    unit: 'rpm',
  };
  const flagTrace: WaveSelection = {
    peer: 'Engine',
    name: 'engine.enabled',
    type: 'bool',
    unit: '',
  };

  it('splits buildWaveTracks paths on M across null, non-finite, non-monotonic sampleMs, and breakAfterByKey', () => {
    const histories: WavePoint[][] = [
      [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 10 },
        { sampleMs: 300, value: null },
        { sampleMs: 400, value: 10 },
        { sampleMs: 500, value: 10 },
      ],
      [
        { sampleMs: 100, value: false },
        { sampleMs: 200, value: true },
        { sampleMs: 300, value: null },
        { sampleMs: 400, value: true },
      ],
    ];
    const domain = computeWaveDomain(histories);
    const [speedTrack, flagTrack] = buildWaveTracks([speedTrace, flagTrace], histories, domain);

    expect(speedTrack.segments).toBe(2);
    expect(speedTrack.gaps).toBe(1);
    expect(speedTrack.dots).toEqual([]);
    expect(speedTrack.path.match(/\bM /g)).toHaveLength(2);
    expect(speedTrack.path.match(/\bL /g)).toHaveLength(2);

    // Bool trace: 2-point segment + isolated 1-point segment after null (no H/V bridging!).
    expect(flagTrack.segments).toBe(2);
    expect(flagTrack.gaps).toBe(1);
    expect(flagTrack.dots).toHaveLength(1);
    expect(flagTrack.path.match(/\bM /g)).toHaveLength(2);
    expect(flagTrack.path.match(/\bH /g)).toHaveLength(1);

    // Non-monotonic sampleMs splits into separate M subpaths.
    const nonMonoHist: WavePoint[][] = [
      [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 20 },
        { sampleMs: 150, value: 15 },
        { sampleMs: 250, value: 25 },
      ],
    ];
    const [nonMonoTrack] = buildWaveTracks(
      [speedTrace],
      nonMonoHist,
      computeWaveDomain(nonMonoHist),
    );
    expect(nonMonoTrack.segments).toBe(2);
    expect(nonMonoTrack.gaps).toBe(1);
    expect(nonMonoTrack.path.match(/\bM /g)).toHaveLength(2);

    // Explicit breakAfterByKey splits same-value samples.
    const sameValHist: WavePoint[][] = [
      [
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 500, value: 1200 },
        { sampleMs: 600, value: 1200 },
      ],
    ];
    const breaks = new Map<string, ReadonlySet<number>>([[refKey(speedTrace), new Set([200])]]);
    const [splitTrack] = buildWaveTracks(
      [speedTrace],
      sameValHist,
      computeWaveDomain(sameValHist),
      breaks,
    );
    expect(splitTrack.segments).toBe(2);
    expect(splitTrack.gaps).toBe(1);
    expect(splitTrack.path.match(/\bM /g)).toHaveLength(2);
  });

  it('tracks ECU stop/restart (same value), generation change, WS disconnect, Run switch, and continuous Pause/Resume', () => {
    const tracker = new WorkbenchWaveGapTracker();
    const traces = [speedTrace];
    const mkPeer = (
      connected: boolean,
      connectionId: number,
      incarnation: string,
    ): VariablePeer => ({
      name: 'Engine',
      connected,
      step0_eligible: true,
      connection_id: connectionId,
      incarnation,
      variables: [],
    });
    const mkReading = (sampleMs: number, value: number, paused: boolean, connectionId: number) => ({
      Engine: {
        'engine.speed': {
          value,
          sampleMs,
          simMs: sampleMs,
          paused,
          sampleConnection: connectionId,
        },
      },
    });

    const hist: WavePoint[] = [
      { sampleMs: 100, value: 1200 },
      { sampleMs: 200, value: 1200 },
    ];
    let breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-1')],
      readings: mkReading(200, 1200, false, 1),
      traces,
      histories: [hist],
    });
    expect(breaks.size).toBe(0);

    // Pause -> Resume: must stay continuous (0 breaks).
    hist.push({ sampleMs: 250, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'paused',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-1')],
      readings: mkReading(250, 1200, true, 1),
      traces,
      histories: [hist],
    });
    expect(breaks.size).toBe(0);

    hist.push({ sampleMs: 300, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-1')],
      readings: mkReading(300, 1200, false, 1),
      traces,
      histories: [hist],
    });
    expect(breaks.size).toBe(0);

    // ECU stop -> same-value restart (300 -> 600).
    tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(false, 0, 'inc-1')],
      readings: mkReading(300, 1200, false, 1),
      traces,
      histories: [hist],
    });
    hist.push({ sampleMs: 600, value: 1200 }, { sampleMs: 700, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 2, 'inc-2')],
      readings: mkReading(700, 1200, false, 2),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300]);

    // Immediate generation swap (cid 2 -> 3 without observed stop).
    hist.push({ sampleMs: 900, value: 1200 }, { sampleMs: 1000, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 3, 'inc-3')],
      readings: mkReading(1000, 1200, false, 3),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300, 700]);

    // WS disconnect & resync burst (epoch 1 -> 3).
    tracker.observe({
      runKey: '1:inst:run1',
      online: false,
      runState: 'running',
      connectionEpoch: 2,
      variablesStatus: 'connecting',
      peers: [mkPeer(true, 3, 'inc-3')],
      readings: mkReading(1000, 1200, false, 3),
      traces,
      histories: [hist],
    });
    hist.push({ sampleMs: 1400, value: 1200 }, { sampleMs: 1500, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 3,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 3, 'inc-3')],
      readings: mkReading(1500, 1200, false, 3),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300, 700, 1000]);

    // Build tracks: 4 segments, 3 gaps, 4 M subpaths.
    const [track] = buildWaveTracks(traces, [hist], computeWaveDomain([hist]), breaks);
    expect(track.segments).toBe(4);
    expect(track.gaps).toBe(3);
    expect(track.path.match(/\bM /g)).toHaveLength(4);

    // Export & inherit breaks cleanly for detached tabs.
    const exported = tracker.exportBreaks(traces);
    const merged = mergeInheritedBreaks(new Map(), exported);
    expect(merged.get(refKey(speedTrace))).toEqual([300, 700, 1000]);

    // Early post-restart values(cid: 4) before variables(connected: true, cid: 4) splits once at 1500.
    tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 3,
      variablesStatus: 'ready',
      peers: [mkPeer(false, 3, 'inc-3')],
      readings: mkReading(1500, 1200, false, 3),
      traces,
      histories: [hist],
    });
    hist.push({ sampleMs: 1800, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 3,
      variablesStatus: 'ready',
      peers: [mkPeer(false, 3, 'inc-3')],
      readings: mkReading(1800, 1200, false, 4),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300, 700, 1000, 1500]);
    hist.push({ sampleMs: 1850, value: 1200 });
    breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 3,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 4, 'inc-4')],
      readings: mkReading(1850, 1200, false, 4),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300, 700, 1000, 1500]);

    // Run end preserves breaks; Run switch resets cleanly.
    const endedBreaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'ended',
      connectionEpoch: 3,
      variablesStatus: 'ended',
      peers: [mkPeer(true, 4, 'inc-4')],
      readings: mkReading(1850, 1200, false, 4),
      traces,
      histories: [hist],
    });
    expect([...(endedBreaks.get(refKey(speedTrace)) ?? [])]).toEqual([300, 700, 1000, 1500]);

    const run2Hist: WavePoint[] = [
      { sampleMs: 100, value: 1200 },
      { sampleMs: 500, value: 1200 },
    ];
    const run2Breaks = tracker.observe({
      runKey: '2:inst:run2',
      online: true,
      runState: 'running',
      connectionEpoch: 3,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-run2')],
      readings: mkReading(500, 1200, false, 1),
      traces,
      histories: [run2Hist],
    });
    expect(run2Breaks.size).toBe(0);
    const [run2Track] = buildWaveTracks(
      traces,
      [run2Hist],
      computeWaveDomain([run2Hist]),
      run2Breaks,
    );
    expect(run2Track.segments).toBe(1);
    expect(run2Track.gaps).toBe(0);
  });

  it('handles same-batch mid-flush swap without bridging pre-swap sample, validates malformed inherited breaks, and relays inherited breaks', () => {
    const tracker = new WorkbenchWaveGapTracker();
    const traces = [speedTrace];
    const mkPeer = (
      connected: boolean,
      connectionId: number,
      incarnation: string,
    ): VariablePeer => ({
      name: 'Engine',
      connected,
      step0_eligible: true,
      connection_id: connectionId,
      incarnation,
      variables: [],
    });
    const mkReading = (sampleMs: number, value: number, connectionId: number) => ({
      Engine: {
        'engine.speed': {
          value,
          sampleMs,
          simMs: sampleMs,
          paused: false,
          sampleConnection: connectionId,
        },
      },
    });

    // Initial [100, 200] on cid=1.
    const hist: WavePoint[] = [
      { sampleMs: 100, value: 800 },
      { sampleMs: 200, value: 800 },
    ];
    tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-1')],
      readings: mkReading(200, 800, 1),
      traces,
      histories: [hist],
    });

    // Mid-batch: values(300, cid=1) updated live history, then variables(cid=2) fires before publish.
    hist.push({ sampleMs: 300, value: 800 });
    tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 2, 'inc-2')],
      readings: mkReading(200, 800, 1),
      traces,
      histories: [hist],
    });

    // End of batch: post-swap values(600, 700, cid=2) published.
    hist.push({ sampleMs: 600, value: 800 }, { sampleMs: 700, value: 800 });
    const breaks = tracker.observe({
      runKey: '1:inst:run1',
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 2, 'inc-2')],
      readings: mkReading(700, 800, 2),
      traces,
      histories: [hist],
    });
    expect([...(breaks.get(refKey(speedTrace)) ?? [])]).toEqual([300]);
    const [track] = buildWaveTracks(traces, [hist], computeWaveDomain([hist]), breaks);
    expect(track.segments).toBe(2);
    expect(track.gaps).toBe(1);
    expect(track.dots).toEqual([]);

    // Malformed BroadcastChannel break payloads must never throw.
    const existing = new Map<string, number[]>([[refKey(speedTrace), [100]]]);
    for (const malformed of [
      null,
      undefined,
      {},
      'not-an-array',
      42,
      [null, 123, ['only-key'], [123, [200]], [refKey(speedTrace), 'not-array']],
    ]) {
      expect(() =>
        mergeInheritedBreaks(existing, malformed as unknown as [string, number[]][]),
      ).not.toThrow();
    }
    const sanitized = mergeInheritedBreaks(existing, [
      null,
      [123, [50]],
      [refKey(speedTrace), [Number.NaN, Number.POSITIVE_INFINITY, 'bad', 300]],
    ] as unknown as [string, number[]][]);
    expect(sanitized.get(refKey(speedTrace))).toEqual([100, 300]);

    // A fresh tab that has inherited breaks but hasn't observed locally still relays them.
    const freshTab = new WorkbenchWaveGapTracker();
    expect(freshTab.exportBreaks(traces, sanitized)).toEqual([[refKey(speedTrace), [100, 300]]]);

    // Scoped inherited waves and expectedRunKey prevent Run 1 breaks/histories from leaking into Run 2.
    const run1Key = '1:inst:1';
    const run2Key = '2:inst:2';
    const inheritedRun1 = mergeScopedInheritedWaves(
      emptyInheritedWaves(),
      run1Key,
      [
        [
          refKey(speedTrace),
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 500, value: 1200 },
          ],
        ],
      ],
      [[refKey(speedTrace), [200]]],
    );
    expect(readScopedInheritedWaves(inheritedRun1, run1Key).breaks.get(refKey(speedTrace))).toEqual(
      [200],
    );
    const scopedForRun2 = readScopedInheritedWaves(inheritedRun1, run2Key);
    expect(scopedForRun2.histories.size).toBe(0);
    expect(scopedForRun2.breaks.size).toBe(0);

    // Tab 2 tracker observed Run 1 with a break at 200 ms; when Run 2 starts, exportBreaks
    // scoped to run2Key must export zero breaks even before observe() runs on Run 2.
    const tab2Tracker = new WorkbenchWaveGapTracker();
    tab2Tracker.observe({
      runKey: run1Key,
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-1')],
      readings: mkReading(500, 1200, 1),
      traces,
      histories: [
        [
          { sampleMs: 100, value: 1200 },
          { sampleMs: 200, value: 1200 },
          { sampleMs: 500, value: 1200 },
        ],
      ],
      inheritedBreaks: readScopedInheritedWaves(inheritedRun1, run1Key).breaks,
    });
    expect(
      tab2Tracker.exportBreaks(
        traces,
        readScopedInheritedWaves(inheritedRun1, run1Key).breaks,
        run1Key,
      ),
    ).toEqual([[refKey(speedTrace), [200]]]);
    expect(tab2Tracker.exportBreaks(traces, scopedForRun2.breaks, run2Key)).toEqual([]);

    // Synchronous session-switch observe (before variables/readings switch) with scoped empty inputs
    // resets tracker cleanly for Run 2 without leaking Run 1's 200 ms break.
    tab2Tracker.observe({
      runKey: run2Key,
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'unknown',
      peers: [],
      readings: {},
      traces,
      histories: [[]],
      inheritedBreaks: scopedForRun2.breaks,
    });
    const run2Hist: WavePoint[] = [
      { sampleMs: 100, value: 1200 },
      { sampleMs: 200, value: 1200 },
      { sampleMs: 300, value: 1200 },
      { sampleMs: 400, value: 1200 },
    ];
    const run2Breaks = tab2Tracker.observe({
      runKey: run2Key,
      online: true,
      runState: 'running',
      connectionEpoch: 1,
      variablesStatus: 'ready',
      peers: [mkPeer(true, 1, 'inc-run2')],
      readings: mkReading(400, 1200, 1),
      traces,
      histories: [run2Hist],
      inheritedBreaks: scopedForRun2.breaks,
    });
    expect(run2Breaks.size).toBe(0);
    expect(tab2Tracker.exportBreaks(traces, scopedForRun2.breaks, run2Key)).toEqual([]);
  });
});
