import { TestBed } from '@angular/core/testing';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { toWaveformSegments } from '@vehicle-sil/gui-client/ui';
import { GraphWidget, plot } from './graph-widget';
import { EAGER_VARIABLE_WATCH, Visibility } from './visibility';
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
  buildWaveTracks,
  computeWaveDomain,
  emptyInheritedWaves,
  mergeInheritedHistories,
  mergeScopedInheritedWaves,
  mergeWaveHistories,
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

describe('plot() with upstream toWaveformSegments', () => {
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
    expect(bools!.segments).toEqual([
      { kind: 'line', points: '0.0,100.0 150.0,0.0 300.0,100.0', count: 3 },
    ]);
  });

  it('renders an isolated single point as a zero-length round-cap path segment', () => {
    const single = plot([{ sampleMs: 100, value: 42 }], undefined);
    expect(single).not.toBeNull();
    expect(single!.gapCount).toBe(0);
    expect(single!.segments).toEqual([
      { kind: 'point', x: '300.0', y: '50.0', d: 'M 300.0 50.0 h 0', count: 1 },
    ]);
  });

  it('splits segments across upstream gapBefore, null, non-finite values, and non-monotonic sampleMs', () => {
    const withUpstreamGap = plot(
      [
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
        { sampleMs: 600, value: 1200 },
      ],
      undefined,
    );
    expect(withUpstreamGap).not.toBeNull();
    expect(withUpstreamGap!.gapCount).toBe(1);
    expect(withUpstreamGap!.segments).toHaveLength(2);
    expect(withUpstreamGap!.segments.map((s) => s.kind)).toEqual(['line', 'line']);

    const withNullAndInf = plot(
      [
        { sampleMs: 50, value: null },
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 20 },
        { sampleMs: 300, value: Number.POSITIVE_INFINITY },
        { sampleMs: 400, value: 15 },
        { sampleMs: 400, value: 25 },
        { sampleMs: 500, value: Number.NaN },
      ],
      undefined,
    );
    expect(withNullAndInf).not.toBeNull();
    expect(withNullAndInf!.gapCount).toBe(2);
    expect(withNullAndInf!.segments.map((s) => s.kind)).toEqual(['line', 'point', 'point']);
  });
});

describe('GraphWidget upstream waveform segmentation', () => {
  const rig = useWidgetRig();

  async function mountGraph(name = 'engine.speed') {
    const fixture = TestBed.createComponent(GraphWidget);
    fixture.componentRef.setInput('ref', ref(name));
    fixture.detectChanges();
    rig.fake.last().open();
    await rig.deliver(fixture, hello('ready'), synced());
    return fixture;
  }

  it('renders normal continuous samples as a single polyline with zero gaps', async () => {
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
    expect(svg.querySelectorAll('path.dot')).toHaveLength(0);
    expect(svg.getAttribute('aria-label')).toBe('グラフ: 最後の値 1000 rpm、3 点、0.1 から 0.3 秒');
    expect(svg.querySelector('polyline.line')?.getAttribute('points')).toBe(
      '0.0,100.0 150.0,50.0 300.0,0.0',
    );
  });

  it('stays a single continuous polyline across initial 0 ms holding, Pause, Step, and Resume', async () => {
    const fixture = await mountGraph();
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
    expect(svg.querySelectorAll('path.dot')).toHaveLength(0);
    expect(parsePolylineXs(svg.querySelector('polyline.line')!)).toHaveLength(5);
  });

  it('splits across ECU stop and same-value restart, rendering isolated first point as non-scaling round-cap path then two polylines', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(fixture, peerMsg(false, 0, 'inc-Engine'));
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));

    await rig.deliver(fixture, valuesMsg(500, { 'engine.speed': 1200 }, { connectionId: 2 }));
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    const dot = svg.querySelector('path.dot');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('d')).toMatch(/^M [\d.]+ [\d.]+ h 0$/);
    expect(dot?.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    const dotStyle = getComputedStyle(dot!);
    expect(dotStyle.fill).toBe('none');
    expect(dotStyle.strokeLinecap).toBe('round');
    expect(dotStyle.stroke).not.toBe('none');
    expect(dotStyle.stroke).not.toBe('rgb(0, 0, 0)');
    expect(svg.getAttribute('aria-label')).toContain('欠測 1 区間');

    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 1200 }, { connectionId: 2 }));
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(svg.querySelectorAll('path.dot')).toHaveLength(0);
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    const leftXs = parsePolylineXs(lines[0]);
    const rightXs = parsePolylineXs(lines[1]);
    expect(leftXs).toHaveLength(2);
    expect(rightXs).toHaveLength(2);
    expect(leftXs.at(-1)!).toBeLessThan(rightXs[0]);
  });

  it('splits cleanly when post-restart values arrive before variables and across immediate same-batch swaps', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(650, { 'engine.speed': 800 }, { connectionId: 2 }));
    await rig.deliver(fixture, valuesMsg(700, { 'engine.speed': 800 }, { connectionId: 2 }));

    await rig.deliver(fixture, peerMsg(false, 2, 'inc-Engine-2'));
    await rig.deliver(fixture, valuesMsg(2105, { 'engine.speed': 800 }, { connectionId: 3 }));
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);
    expect(svg.querySelectorAll('path.dot')).toHaveLength(1);

    await rig.deliver(fixture, peerMsg(true, 3, 'inc-Engine-3'));
    await rig.deliver(fixture, valuesMsg(2125, { 'engine.speed': 800 }, { connectionId: 3 }));

    let lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(2);
    expect(svg.querySelectorAll('path.dot')).toHaveLength(0);
    expect(parsePolylineXs(lines[0])).toHaveLength(2);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);

    // Same-batch pre-swap sample + generation swap + post-swap samples.
    await rig.deliver(
      fixture,
      valuesMsg(2150, { 'engine.speed': 800 }, { connectionId: 3 }),
      peerMsg(true, 4, 'inc-Engine-4'),
      valuesMsg(2600, { 'engine.speed': 800 }, { connectionId: 4 }),
      valuesMsg(2700, { 'engine.speed': 800 }, { connectionId: 4 }),
    );
    lines = [...svg.querySelectorAll('polyline.line')];
    expect(lines).toHaveLength(3);
    expect(svg.dataset['segments']).toBe('3');
    expect(svg.dataset['gaps']).toBe('2');
    expect(parsePolylineXs(lines[1])).toHaveLength(3);
    expect(parsePolylineXs(lines[2])).toHaveLength(2);
  });

  it('splits across variable availability inactive -> active transitions without bridging same-value readings', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, {
      type: 'availability',
      run_id: '1',
      peers: { Engine: { 'engine.speed': 'inactive' } },
    });
    await rig.deliver(fixture, valuesMsg(300, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, {
      type: 'availability',
      run_id: '1',
      peers: { Engine: { 'engine.speed': 'active' } },
    });
    await rig.deliver(fixture, valuesMsg(500, { 'engine.speed': 1000 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(600, { 'engine.speed': 1000 }, { connectionId: 1 }));

    const svg = rig.element<SVGElement>(fixture, 'svg');
    const lines = [...svg.querySelectorAll('polyline.line')];
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(2);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
  });

  it('splits at pre-disconnect boundary across WS disconnect with buffered pre-close frame and multi-frame reconnect', async () => {
    const fixture = await mountGraph();
    await rig.deliver(fixture, valuesMsg(100, { 'engine.speed': 800 }, { connectionId: 1 }));
    await rig.deliver(fixture, valuesMsg(200, { 'engine.speed': 800 }, { connectionId: 1 }));

    const sock1 = rig.fake.last();
    sock1.send(valuesMsg(300, { 'engine.speed': 800 }, { connectionId: 1 }));
    sock1.close();
    await vi.advanceTimersByTimeAsync(100);
    fixture.detectChanges();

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
    expect(svg.querySelectorAll('path.dot')).toHaveLength(0);
    expect(lines).toHaveLength(2);
    expect(parsePolylineXs(lines[0])).toHaveLength(3);
    expect(parsePolylineXs(lines[1])).toHaveLength(2);
  });

  it('preserves gaps on Run end and resets cleanly on Run switch and variable switch', async () => {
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

    // Run 2 starts: all previous history and boundaries are cleared.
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

    // Switch widget ref to engine.demand: draws only engine.demand history.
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
        { runId: '2', connectionId: 1, watchId: watchDemand!.id },
      ),
      valuesMsg(
        500,
        { 'engine.demand': 25 },
        { runId: '2', connectionId: 1, watchId: watchDemand!.id },
      ),
    );
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.dataset['gaps']).toBe('0');
  });

  it('splits across null samples and does not false-split on off-screen visibility toggle', async () => {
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

  it('does not false-split when toggled off-screen and back while another watch keeps history uninterrupted', async () => {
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

  it('retains multi-segment history across unmount/remount and ECU stop/same-value restart without any per-card pin toggle', async () => {
    const first = await mountGraph();
    expect(first.nativeElement.querySelector('[data-testid="graph-retain-toggle"]')).toBeNull();

    await rig.deliver(first, valuesMsg(100, { 'engine.speed': 1200 }, { connectionId: 1 }));
    await rig.deliver(first, valuesMsg(200, { 'engine.speed': 1200 }, { connectionId: 1 }));
    expect(rig.element<SVGElement>(first, 'svg').dataset['points']).toBe('2');

    // Simulate leaving /variables (component destroyed) while Engine stops and restarts at same value.
    first.destroy();
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    const sock = rig.fake.last();
    const activeWatchIds = () => {
      const ids = new Set<number>();
      for (const msg of sock.sent as Record<string, unknown>[]) {
        if (typeof msg['id'] !== 'number') continue;
        if (msg['type'] === 'watch') ids.add(msg['id']);
        if (msg['type'] === 'unwatch') ids.delete(msg['id']);
      }
      return [...ids];
    };
    const sendRaw = async (msg: Record<string, unknown>) => {
      sock.send(msg);
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      TestBed.tick();
    };

    await sendRaw({ ...peerMsg(false, 0, 'inc-Engine'), stream_seq: 100 });
    await sendRaw({ ...peerMsg(true, 2, 'inc-Engine-2'), stream_seq: 101 });
    for (const id of activeWatchIds()) {
      await sendRaw(valuesMsg(500, { 'engine.speed': 1200 }, { connectionId: 2, watchId: id }));
      await sendRaw(valuesMsg(600, { 'engine.speed': 1200 }, { connectionId: 2, watchId: id }));
    }

    // Simulate returning to /variables (new GraphWidget instance).
    const second = TestBed.createComponent(GraphWidget);
    second.componentRef.setInput('ref', ref('engine.speed'));
    second.detectChanges();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    second.detectChanges();

    const svg = rig.element<SVGElement>(second, 'svg');
    expect(svg.dataset['points']).toBe('4');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(2);
    expect(second.nativeElement.querySelector('[data-testid="graph-retain-toggle"]')).toBeNull();
  });

  it('immediately renders retained pre-stop points when scrolling back in non-eager (>64) mode after a peer restart before any post-restart sample', async () => {
    expect(TestBed.inject(EAGER_VARIABLE_WATCH)()).toBe(false);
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
    const sock = rig.fake.last();
    const activeWatchIds = () => {
      const ids = new Set<number>();
      for (const msg of sock.sent as Record<string, unknown>[]) {
        if (typeof msg['id'] !== 'number') continue;
        if (msg['type'] === 'watch') ids.add(msg['id']);
        if (msg['type'] === 'unwatch') ids.delete(msg['id']);
      }
      return [...ids];
    };
    const sendToActive = async (ms: number, rpm: number, connectionId: number) => {
      await rig.deliver(
        fixture,
        ...activeWatchIds().map((id) =>
          valuesMsg(ms, { 'engine.speed': rpm }, { connectionId, watchId: id }),
        ),
      );
    };

    await sendToActive(100, 1200, 1);
    await sendToActive(200, 1200, 1);
    const svg = rig.element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['points']).toBe('2');

    // Scroll out of view: widget closes its watch while retention keeps HistoryStore active.
    listener!(false);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(svg.dataset['points']).toBe('0');

    // Peer stops and restarts with a new incarnation while scrolled out (no post-restart sample yet).
    await rig.deliver(fixture, peerMsg(false, 0, 'inc-Engine'));
    await rig.deliver(fixture, peerMsg(true, 2, 'inc-Engine-2'));

    // Scroll back into view before any post-restart sample: retained pre-stop points render immediately.
    listener!(true);
    fixture.detectChanges();
    expect(svg.dataset['points']).toBe('2');
    expect(svg.dataset['segments']).toBe('1');
    expect(svg.querySelectorAll('polyline.line')).toHaveLength(1);

    // Subsequent post-restart sample splits cleanly with a gap.
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await sendToActive(500, 1200, 2);
    expect(svg.dataset['points']).toBe('3');
    expect(svg.dataset['segments']).toBe('2');
    expect(svg.dataset['gaps']).toBe('1');
  });
});

describe('workbench-waves upstream segmentation and history inheritance', () => {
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

  it('splits buildWaveTracks paths on M across null, non-finite, non-monotonic sampleMs, and upstream gapBefore', () => {
    const histories: WavePoint[][] = [
      [
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1200 },
        { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
        { sampleMs: 600, value: 1200 },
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

    // Bool trace: 2-point segment + isolated 1-point segment rendered via zero-length round-cap dot path.
    expect(flagTrack.segments).toBe(2);
    expect(flagTrack.gaps).toBe(1);
    expect(flagTrack.dots).toHaveLength(1);
    expect(flagTrack.dots[0]?.d).toBe(`M ${flagTrack.dots[0]!.x} ${flagTrack.dots[0]!.y} h 0`);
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
  });

  it('preserves inherited gapBefore/gapKind boundary in mergeWaveHistories when newest[0] overlaps post-gap sample', () => {
    const key = refKey(speedTrace);
    const inherited = new Map<string, readonly WavePoint[]>([
      [
        key,
        [
          { sampleMs: 100, value: 1200 },
          { sampleMs: 200, value: 1200 },
          { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
        ],
      ],
    ]);
    const live = new Map<string, readonly WavePoint[]>([
      [
        key,
        [
          { sampleMs: 500, value: 1200 },
          { sampleMs: 600, value: 1200 },
        ],
      ],
    ]);
    const [merged] = mergeWaveHistories([speedTrace], live, inherited);
    expect(merged).toEqual([
      { sampleMs: 100, value: 1200 },
      { sampleMs: 200, value: 1200 },
      { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
      { sampleMs: 600, value: 1200 },
    ]);
    const segments = toWaveformSegments(merged);
    expect(segments).toHaveLength(2);
    expect(segments[1]?.gapBefore).toBe('peer-disconnected');

    const [track] = buildWaveTracks([speedTrace], [merged], computeWaveDomain([merged]));
    expect(track.segments).toBe(2);
    expect(track.gaps).toBe(1);
  });

  it('inherits gapBefore across polling-phase offset without leaking unrelated later gaps', () => {
    const key = refKey(speedTrace);

    // Tab 2 opened right after the gap and received t=500 before Tab 1's first post-gap point t=520.
    const [phaseOffset] = mergeWaveHistories(
      [speedTrace],
      new Map([
        [
          key,
          [
            { sampleMs: 500, value: 1200 },
            { sampleMs: 520, value: 1200 },
          ],
        ],
      ]),
      new Map([
        [
          key,
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'peer-change' },
          ],
        ],
      ]),
    );
    const offsetSegments = toWaveformSegments(phaseOffset);
    expect(offsetSegments).toHaveLength(2);
    expect(offsetSegments[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200]);
    expect(offsetSegments[1]?.points.map((p) => p.sampleMs)).toEqual([500, 520]);
    expect(offsetSegments[1]?.gapBefore).toBe('peer-change');

    // Exact match at t=500 without gapBefore must NOT pull a later gap from t=520 onto t=500.
    const [noFalseLeak] = mergeWaveHistories(
      [speedTrace],
      new Map([
        [
          key,
          [
            { sampleMs: 500, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'resync' },
          ],
        ],
      ]),
      new Map([
        [
          key,
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 500, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'resync' },
          ],
        ],
      ]),
    );
    const noFalseLeakSegs = toWaveformSegments(noFalseLeak);
    expect(noFalseLeakSegs).toHaveLength(2);
    expect(noFalseLeakSegs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200, 500]);
    expect(noFalseLeakSegs[1]?.points.map((p) => p.sampleMs)).toEqual([520]);
    expect(noFalseLeakSegs[1]?.gapBefore).toBe('resync');

    // If newest already carries its own gapBefore at <= 520, do not add a duplicate gap at 500.
    const [alreadyMarked] = mergeWaveHistories(
      [speedTrace],
      new Map([
        [
          key,
          [
            { sampleMs: 500, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
          ],
        ],
      ]),
      new Map([
        [
          key,
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
          ],
        ],
      ]),
    );
    const alreadyMarkedSegs = toWaveformSegments(alreadyMarked);
    expect(alreadyMarkedSegs).toHaveLength(2);
    expect(alreadyMarkedSegs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200, 500]);
    expect(alreadyMarkedSegs[1]?.points.map((p) => p.sampleMs)).toEqual([520]);

    // Phase-offset single restart where Tab 2 observes the post-gap point slightly later (530 > 520)
    // must NOT duplicate the gap onto 500.
    const [phaseOffsetSingleRestart] = mergeWaveHistories(
      [speedTrace],
      new Map([
        [
          key,
          [
            { sampleMs: 500, value: 1200 },
            { sampleMs: 530, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
            { sampleMs: 550, value: 1200 },
          ],
        ],
      ]),
      new Map([
        [
          key,
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 480, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
          ],
        ],
      ]),
    );
    const singleRestartSegs = toWaveformSegments(phaseOffsetSingleRestart);
    expect(singleRestartSegs).toHaveLength(2);
    expect(singleRestartSegs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200, 480, 500]);
    expect(singleRestartSegs[1]?.points.map((p) => p.sampleMs)).toEqual([530, 550]);
    expect(singleRestartSegs[1]?.gapBefore).toBe('peer-disconnected');

    // Two genuinely independent gaps (inherited gap before 520 AND a later live gap at 800 after 600)
    // must both be preserved (3 segments, 2 gaps).
    const [twoIndependentGaps] = mergeWaveHistories(
      [speedTrace],
      new Map([
        [
          key,
          [
            { sampleMs: 500, value: 1200 },
            { sampleMs: 600, value: 1200 },
            { sampleMs: 800, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
            { sampleMs: 900, value: 1200 },
          ],
        ],
      ]),
      new Map([
        [
          key,
          [
            { sampleMs: 100, value: 1200 },
            { sampleMs: 200, value: 1200 },
            { sampleMs: 520, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
          ],
        ],
      ]),
    );
    const twoGapSegs = toWaveformSegments(twoIndependentGaps);
    expect(twoGapSegs).toHaveLength(3);
    expect(twoGapSegs[0]?.points.map((p) => p.sampleMs)).toEqual([100, 200]);
    expect(twoGapSegs[1]?.points.map((p) => p.sampleMs)).toEqual([500, 600]);
    expect(twoGapSegs[1]?.gapBefore).toBe('peer-disconnected');
    expect(twoGapSegs[2]?.points.map((p) => p.sampleMs)).toEqual([800, 900]);
    expect(twoGapSegs[2]?.gapBefore).toBe('peer-disconnected');
  });

  it('sanitizes malformed BroadcastChannel histories and scopes inherited waves by run key', () => {
    const key = refKey(speedTrace);
    const existing = new Map<string, WavePoint[]>([[key, [{ sampleMs: 100, value: 1200 }]]]);

    for (const malformed of [
      null,
      undefined,
      {},
      'not-an-array',
      42,
      [null, 123, ['only-key'], [123, []], [key, 'not-array']],
    ]) {
      expect(() => mergeInheritedHistories(existing, malformed)).not.toThrow();
    }

    const sanitized = mergeInheritedHistories(existing, [
      [
        key,
        [
          { sampleMs: Number.NaN, value: 1 },
          { sampleMs: 100, value: 1200 },
          { sampleMs: 200, value: 1200, gapBefore: true, gapKind: 'unknown-kind' },
          { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
        ],
      ],
    ]);
    expect(sanitized.get(key)).toEqual([
      { sampleMs: 100, value: 1200 },
      { sampleMs: 200, value: 1200, gapBefore: true },
      { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
    ]);
    expect('gapBefore' in sanitized.get(key)![0]!).toBe(false);
    expect('gapKind' in sanitized.get(key)![1]!).toBe(false);

    // Scoped inherited waves never leak Run 1 history into Run 2.
    const run1Key = '1:inst:1';
    const run2Key = '2:inst:2';
    const inheritedRun1 = mergeScopedInheritedWaves(emptyInheritedWaves(), run1Key, [
      [
        key,
        [
          { sampleMs: 100, value: 1200 },
          { sampleMs: 200, value: 1200 },
          { sampleMs: 500, value: 1200, gapBefore: true, gapKind: 'peer-disconnected' },
        ],
      ],
    ]);
    expect(readScopedInheritedWaves(inheritedRun1, run1Key).get(key)).toHaveLength(3);
    expect(readScopedInheritedWaves(inheritedRun1, run2Key).size).toBe(0);
  });
});
