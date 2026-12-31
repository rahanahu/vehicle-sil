import { expect, test, type Locator } from '@playwright/test';
import { openMockAngular } from './support/mock-angular';
import { MockGuiServer } from './support/mock-gui-server';
import { widget } from './support/variables-page';

async function polylineXBounds(graph: Locator): Promise<[number, number][]> {
  return graph.locator('polyline.line').evaluateAll((elements) =>
    elements.map((el) => {
      const xs = (el.getAttribute('points') ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((pair) => Number(pair.split(',')[0]));
      return [xs[0] ?? Number.NaN, xs[xs.length - 1] ?? Number.NaN] as [number, number];
    }),
  );
}

async function expectRoundNonScalingDot(dot: Locator, expectedStroke?: string): Promise<void> {
  await expect(dot).toHaveCount(1);
  await expect(dot).toHaveAttribute('d', /^M\s+[\d.]+\s+[\d.]+\s+h\s+0$/);
  await expect(dot).toHaveAttribute('vector-effect', 'non-scaling-stroke');
  const style = await dot.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      fill: cs.fill,
      stroke: cs.stroke,
      strokeLinecap: cs.strokeLinecap,
      strokeWidth: Number.parseFloat(cs.strokeWidth),
      vectorEffect: cs.vectorEffect,
    };
  });
  expect(style.fill).toBe('none');
  expect(style.strokeLinecap).toBe('round');
  expect(style.vectorEffect).toBe('non-scaling-stroke');
  expect(style.strokeWidth).toBeGreaterThanOrEqual(4);
  expect(style.stroke).not.toBe('none');
  expect(style.stroke).not.toBe('rgb(0, 0, 0)');
  if (expectedStroke !== undefined) {
    expect(style.stroke).toBe(expectedStroke);
  }
}

test.describe('standard GUI GraphWidget waveform gap segmentation', () => {
  let server: MockGuiServer;

  test.beforeEach(async () => {
    test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
    server = new MockGuiServer({
      initialRun: { runId: '1', simMs: 100 },
      initialValues: {
        Engine: {
          'engine.throttle': 20,
          'engine.speed': 1200,
          'engine.rpm_cmd': 1200,
          'engine.mode': 0,
          'engine.enable': false,
          'engine.horn': false,
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': true,
        },
        Dashboard: {
          'dashboard.engine_speed': 1200,
        },
      },
    });
    server.peers[0]!.connectionId = 1;
    server.peers[0]!.incarnation = 'inc-Engine-1';
    await server.start();
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  test('renders separate segments without bridging across Engine stop/same-value restart and WS reconnect while keeping Pause/Resume continuous', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await openMockAngular(page, server, '/variables');

    const speedWidget = widget(page, 'Engine', 'engine.speed');
    const graph = speedWidget.getByTestId('widget-graph');
    await expect(graph).toBeVisible();
    await expect(graph).toHaveAttribute('data-points', '1');
    await expect(graph).toHaveAttribute('data-segments', '1');
    await expect(graph).toHaveAttribute('data-gaps', '0');
    await expectRoundNonScalingDot(graph.locator('path.dot'));

    // 1. Normal continuous samples form a single polyline.
    for (const ms of [200, 300]) {
      server.simMs = ms;
      server.broadcastValues();
    }
    await expect(graph).toHaveAttribute('data-points', '3');
    await expect(graph).toHaveAttribute('data-segments', '1');
    await expect(graph).toHaveAttribute('data-gaps', '0');
    await expect(graph.locator('polyline.line')).toHaveCount(1);
    await expect(graph.locator('path.dot')).toHaveCount(0);
    const lineStroke = await graph
      .locator('polyline.line')
      .evaluate((el) => getComputedStyle(el).stroke);
    expect(lineStroke).not.toBe('rgb(0, 0, 0)');

    // 2. Pause -> Resume keeps a single continuous polyline without false gaps.
    server.runState = 'paused';
    server.rev += 1;
    server.simMs = 400;
    server.broadcastSeq({
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        seq: ++server.eventSeq,
        t_ms: 400,
        rev: server.rev,
        phase: 'running',
        paused: true,
        paused_at_ms: 400,
        paused_at_ns: 400_000_000,
        time_epoch: server.rev,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: false,
        allowed: {
          pause: { ok: true, reason: null, message: null, caution: null },
          resume: { ok: true, reason: null, message: null, caution: null },
          step: { ok: true, reason: null, message: null, caution: null, min_ms: 1, max_ms: 5000 },
          speed: { ok: true, reason: null, message: null, caution: null, min: 0.1, max: 100 },
          run_until: { ok: true, reason: null, message: null, caution: null },
          stop: { ok: true, reason: null, message: null, caution: null },
          write: { ok: true, reason: null, message: null, caution: null },
        },
        outside: [],
      },
    });
    server.broadcastValues();
    await expect(graph).toHaveAttribute('data-points', '4');

    server.runState = 'running';
    server.rev += 1;
    server.simMs = 500;
    server.broadcastSeq({
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        seq: ++server.eventSeq,
        t_ms: 500,
        rev: server.rev,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        paused_at_ns: null,
        time_epoch: server.rev,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: false,
        allowed: {
          pause: { ok: true, reason: null, message: null, caution: null },
          resume: { ok: false, reason: 'not-paused', message: 'not paused', caution: null },
          step: {
            ok: false,
            reason: 'not-paused',
            message: 'not paused',
            caution: null,
            min_ms: 1,
            max_ms: 5000,
          },
          speed: { ok: true, reason: null, message: null, caution: null, min: 0.1, max: 100 },
          run_until: { ok: true, reason: null, message: null, caution: null },
          stop: { ok: true, reason: null, message: null, caution: null },
          write: { ok: true, reason: null, message: null, caution: null },
        },
        outside: [],
      },
    });
    server.broadcastValues();
    await expect(graph).toHaveAttribute('data-points', '5');
    await expect(graph).toHaveAttribute('data-segments', '1');
    await expect(graph).toHaveAttribute('data-gaps', '0');
    await expect(graph.locator('polyline.line')).toHaveCount(1);

    // 3. Stop Engine, then restart Engine with a new generation and exact same value (1200 rpm).
    server.setPeerConnected('Engine', false);
    await expect(speedWidget.getByTestId('widget-condition')).toContainText('ECU');

    server.peers[0]!.connectionId = 2;
    server.peers[0]!.incarnation = 'inc-Engine-2';
    server.simMs = 2100;
    server.setPeerConnected('Engine', true);

    // First post-restart sample is an isolated round-cap dot matching the trace color; pre-stop polyline stays separate.
    await expect(graph).toHaveAttribute('data-points', '6');
    await expect(graph).toHaveAttribute('data-segments', '2');
    await expect(graph).toHaveAttribute('data-gaps', '1');
    await expect(graph.locator('polyline.line')).toHaveCount(1);
    await expectRoundNonScalingDot(graph.locator('path.dot'), lineStroke);
    await expect(graph).toHaveAttribute('aria-label', /欠測 1 区間/);

    // Second post-restart sample (same value 1200 rpm) forms a second polyline with blank gap.
    server.simMs = 2200;
    server.broadcastValues();
    await expect(graph).toHaveAttribute('data-points', '7');
    await expect(graph).toHaveAttribute('data-segments', '2');
    await expect(graph).toHaveAttribute('data-gaps', '1');
    await expect(graph.locator('polyline.line')).toHaveCount(2);
    await expect(graph.locator('path.dot')).toHaveCount(0);

    const boundsAfterRestart = await polylineXBounds(graph);
    expect(boundsAfterRestart).toHaveLength(2);
    expect(boundsAfterRestart[0]![1]).toBeLessThan(boundsAfterRestart[1]![0]);

    // 4. WebSocket disconnect while virtual time advances -> reconnect at same value (1200 rpm) starts a 3rd segment.
    const prevConnections = server.totalWsConnections;
    server.dropWebSockets();
    server.simMs = 3500;
    await expect
      .poll(() => {
        if (server.totalWsConnections <= prevConnections) return false;
        for (const watches of server.activeWatches.values()) {
          if (watches.size > 0) return true;
        }
        return false;
      })
      .toBe(true);

    server.simMs = 3600;
    server.broadcastValues();

    await expect(graph).toHaveAttribute('data-segments', '3');
    await expect(graph).toHaveAttribute('data-gaps', '2');
    await expect(graph.locator('polyline.line')).toHaveCount(3);
    await expect(graph.locator('path.dot')).toHaveCount(0);

    const boundsAfterReconnect = await polylineXBounds(graph);
    expect(boundsAfterReconnect).toHaveLength(3);
    expect(boundsAfterReconnect[0]![1]).toBeLessThan(boundsAfterReconnect[1]![0]);
    expect(boundsAfterReconnect[1]![1]).toBeLessThan(boundsAfterReconnect[2]![0]);

    expect(errors).toEqual([]);
  });
});
