import { expect, test, type Locator, type Page } from '@playwright/test';
import { openMockAngular } from './support/mock-angular';
import { MockGuiServer } from './support/mock-gui-server';
import { choose, inSync } from './support/run-page';
import { scrollWidgetIntoView, widget } from './support/variables-page';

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

function attachNoDashboardRoute(server: MockGuiServer): void {
  server.routes.set('/api/dashboard', {
    contentType: 'application/json',
    body: JSON.stringify({
      file: server.runFile,
      path: 'simulation.dashboard.yaml',
      found: false,
      errors: [],
      dashboard: null,
    }),
  });
}

/** Emits a `time` event at `server.simMs` and waits for the header clock to confirm batch delivery. */
async function waitClockDelivered(page: Page, server: MockGuiServer): Promise<void> {
  server.broadcastSeq({
    type: 'event',
    run_id: server.runId,
    event: {
      event: 'time',
      seq: ++server.eventSeq,
      t_ms: server.simMs,
      sim_ms: server.simMs,
      actual_speed: server.speed,
    },
  });
  await expect(page.getByTestId('sim-time')).toContainText(`${(server.simMs / 1000).toFixed(3)} s`);
}

test.describe('standard GUI automatic LRU waveform history retention', () => {
  let server: MockGuiServer;

  test.beforeEach(() => {
    test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  test('retains multi-segment history across route switch, search filter, ECU pill filter, and toolbar clear without per-card pin buttons', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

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
    attachNoDashboardRoute(server);
    await server.start();

    await openMockAngular(page, server, '/variables');

    const speedGraph = widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph');
    const dashGraph = widget(page, 'Dashboard', 'dashboard.engine_speed').getByTestId(
      'widget-graph',
    );
    await expect(speedGraph).toBeVisible();
    await expect(dashGraph).toBeVisible();

    // Minimal UI: toolbar shows count + clear; zero per-card pin buttons exist.
    // Only the in-viewport Engine graph is retained initially; Dashboard is below the fold.
    const bar = page.getByTestId('retained-waveforms-bar');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('title', /32/);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('1/32');
    await expect(page.getByTestId('graph-retain-toggle')).toHaveCount(0);

    // Scrolling Dashboard/dashboard.engine_speed into view retains it as well (2/32).
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('2/32');
    await scrollWidgetIntoView(page, 'Engine', 'engine.speed');

    // Collect 2 initial samples (100 ms, 200 ms).
    await expect(speedGraph).toHaveAttribute('data-points', '1');
    server.simMs = 200;
    server.broadcastValues();
    await expect(speedGraph).toHaveAttribute('data-points', '2');
    await expect(speedGraph).toHaveAttribute('data-segments', '1');

    // 1. Navigate away to Run screen (/), stop & restart Engine at exact same 1200 rpm, then return.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);

    server.setPeerConnected('Engine', false);
    server.peers[0]!.connectionId = 2;
    server.peers[0]!.incarnation = 'inc-Engine-2';
    server.simMs = 500;
    server.setPeerConnected('Engine', true);
    await waitClockDelivered(page, server);

    server.simMs = 600;
    server.broadcastValues();
    await waitClockDelivered(page, server);

    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await expect(speedGraph).toHaveAttribute('data-points', '4');
    await expect(speedGraph).toHaveAttribute('data-segments', '2');
    await expect(speedGraph).toHaveAttribute('data-gaps', '1');
    await expect(speedGraph.locator('polyline.line')).toHaveCount(2);
    const bounds = await polylineXBounds(speedGraph);
    expect(bounds).toHaveLength(2);
    expect(bounds[0]![1]).toBeLessThan(bounds[1]![0]);
    await expect(dashGraph).toHaveAttribute('data-segments', '1');
    await expect(dashGraph).toHaveAttribute('data-gaps', '0');

    // 2. Search filter hides Engine/engine.speed while samples keep arriving.
    const filter = page.getByTestId('variables-filter');
    await filter.fill('dashboard');
    await expect(speedGraph).toHaveCount(0);
    server.simMs = 700;
    server.broadcastValues();
    await waitClockDelivered(page, server);
    await filter.fill('');
    await expect(speedGraph).toHaveAttribute('data-points', '5');
    await expect(speedGraph).toHaveAttribute('data-segments', '2');
    await expect(speedGraph).toHaveAttribute('data-gaps', '1');

    // 3. ECU pill filter hides Engine while samples keep arriving.
    await page.locator('[data-testid="ecu-pill"][data-ecu="Dashboard"]').click();
    await expect(speedGraph).toHaveCount(0);
    server.simMs = 800;
    server.broadcastValues();
    await waitClockDelivered(page, server);
    await page.getByTestId('ecu-pill-all').click();
    await expect(speedGraph).toHaveAttribute('data-points', '6');
    await expect(speedGraph).toHaveAttribute('data-segments', '2');
    await expect(speedGraph).toHaveAttribute('data-gaps', '1');

    // 4. Toolbar Clear releases retention immediately without a reactive re-add loop.
    await page.getByTestId('retained-waveforms-clear').click();
    await expect(bar).toHaveCount(0);
    server.simMs = 900;
    server.broadcastValues();
    await expect(speedGraph).toHaveAttribute('data-points', '7');
    await expect(bar).toHaveCount(0);

    // After leaving and returning post-clear, cleared signal starts fresh instead of keeping old history.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    server.simMs = 1000;
    server.broadcastValues();
    await waitClockDelivered(page, server);
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await expect(speedGraph).toHaveAttribute('data-points', '1');
    server.simMs = 1100;
    server.broadcastValues();
    await expect(speedGraph).toHaveAttribute('data-points', '2');
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    await expect(speedGraph).toHaveAttribute('aria-label', /1\.0 から 1\.1 秒/);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('1/32');
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('2/32');

    expect(errors).toEqual([]);
  });

  test('applies automatic LRU 32 eviction across a >64-variable catalog scroll without first-32 lockout', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    const varCount = 72;
    const vars = Array.from({ length: varCount }, (_, i) => ({
      name: `sig.val_${String(i).padStart(2, '0')}`,
      type: 'real' as const,
      role: 'output' as const,
      writable: false,
      min: 0,
      max: 1000,
      unit: 'rpm',
    }));
    const initialEngineValues: Record<string, number> = {};
    for (let i = 0; i < varCount; i++) {
      initialEngineValues[`sig.val_${String(i).padStart(2, '0')}`] = 100 + i;
    }

    server = new MockGuiServer({
      initialRun: { runId: '1', simMs: 100 },
      peers: [{ name: 'Engine', connected: true, connectionId: 1, variables: vars }],
      initialValues: { Engine: initialEngineValues },
    });
    attachNoDashboardRoute(server);
    await server.start();

    await page.setViewportSize({ width: 1280, height: 720 });
    await openMockAngular(page, server, '/variables');

    const firstGraph = widget(page, 'Engine', 'sig.val_00').getByTestId('widget-graph');
    await expect(firstGraph).toBeVisible();
    await expect(firstGraph).toHaveAttribute('data-points', '1');
    await expect(page.getByTestId('graph-retain-toggle')).toHaveCount(0);

    // Scroll step by step through all 72 variables so >32 distinct graphs become visible.
    for (const idx of [8, 16, 24, 32, 40, 48, 56, 64, 71]) {
      const name = `sig.val_${String(idx).padStart(2, '0')}`;
      await scrollWidgetIntoView(page, 'Engine', name);
      await expect(widget(page, 'Engine', name).getByTestId('widget-graph')).toBeVisible();
      server.simMs += 100;
      server.broadcastValues();
      await waitClockDelivered(page, server);
    }

    // Cap stays at exactly 32/32 and bottom graph sig.val_71 is retained (no first-32 lockout).
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');
    const lastGraph = widget(page, 'Engine', 'sig.val_71').getByTestId('widget-graph');
    await expect
      .poll(async () => Number((await lastGraph.getAttribute('data-points')) ?? '0'))
      .toBeGreaterThanOrEqual(1);
    const pointsBeforeLeave = Number((await lastGraph.getAttribute('data-points')) ?? '0');

    // Leave to / and stream one more sample while off-screen: sig.val_71 must retain it.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    server.simMs += 100;
    server.broadcastValues();
    await waitClockDelivered(page, server);
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);

    // sig.val_00 was evicted while scrolling down to 71, so returning to the top starts fresh.
    await expect(firstGraph).toBeVisible();
    await expect(firstGraph).toHaveAttribute('data-points', '1');

    // sig.val_71 remained in the retained 32 set (top view only touched <32 entries) and recorded the off-screen point.
    await scrollWidgetIntoView(page, 'Engine', 'sig.val_71');
    await expect(lastGraph).toBeVisible();
    await expect
      .poll(async () => Number((await lastGraph.getAttribute('data-points')) ?? '0'))
      .toBeGreaterThanOrEqual(pointsBeforeLeave + 1);

    expect(errors).toEqual([]);
  });

  test('guards toolbar and registration while idle and when viewing another config after an ended run', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    server = new MockGuiServer({
      configs: ['engine_dashboard.yaml', 'bench_alt.yaml'],
      initialFile: 'engine_dashboard.yaml',
      initialRun: null,
    });
    attachNoDashboardRoute(server);
    await server.start();

    await page.route('**/api/check', async (route) => {
      const reqBody = JSON.parse(route.request().postData() ?? '{}') as { file?: string };
      const file = reqBody.file ?? 'engine_dashboard.yaml';
      const participants =
        file === 'bench_alt.yaml'
          ? [
              {
                name: 'Motor',
                line: 1,
                required: true,
                enabled: true,
                manual: false,
                step_ms: 10,
                status: 'described',
                control: null,
                variables: [
                  {
                    name: 'motor.rpm',
                    type: 'real',
                    causality: 'output',
                    unit: 'rpm',
                    min: 0,
                    max: 8000,
                    step: null,
                    description: '',
                    items: null,
                    builtin: false,
                  },
                ],
              },
            ]
          : [
              {
                name: 'Engine',
                line: 1,
                required: true,
                enabled: true,
                manual: false,
                step_ms: 10,
                status: 'described',
                control: null,
                variables: [
                  {
                    name: 'engine.speed',
                    type: 'real',
                    causality: 'output',
                    unit: 'rpm',
                    min: 0,
                    max: 4000,
                    step: null,
                    description: '',
                    items: null,
                    builtin: false,
                  },
                ],
              },
            ];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          check: {
            vehicle_sil_check: 2,
            result: 'passed',
            file,
            errors: 0,
            warnings: 0,
            notes: 0,
            findings: [],
            networks: [],
            variants: [],
            variant: null,
            scenario: null,
            participants,
          },
        }),
      });
    });

    // 1. Idle (session === null): pre-run check graph renders, retention bar stays hidden.
    await openMockAngular(page, server, '/');
    await inSync(page);
    await expect(page.getByTestId('check-outcome')).toBeAttached();
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph')).toBeVisible();
    await expect(page.getByTestId('retained-waveforms-bar')).toHaveCount(0);
    await expect(page.getByTestId('graph-retain-toggle')).toHaveCount(0);

    // 2. Start Run 1 on engine_dashboard.yaml: only the in-viewport Engine graph is retained
    // initially; scrolling Dashboard/dashboard.engine_speed into view brings retention to 2/32.
    server.switchTarget({ runId: '1', simMs: 100 });
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('1/32');
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('2/32');
    await scrollWidgetIntoView(page, 'Engine', 'engine.speed');
    server.simMs = 200;
    server.broadcastValues();
    await expect(
      widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph'),
    ).toHaveAttribute('data-points', '2');

    // Transition Run 1 to ended: toolbar stays visible for the same config.
    const stopRes = await page.request.post(new URL('api/stop-session', server.baseUrl).href, {
      headers: { Authorization: `Bearer ${server.token}`, Origin: server.baseUrl },
      data: { run_id: '1', instance: server.instance, force: true },
    });
    expect(stopRes.status()).toBe(200);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('2/32');

    // 3. Switch to bench_alt.yaml while ended Run 1 remains in session (isShowingOtherConfig === true).
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    await choose(page, 'bench_alt.yaml');
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(widget(page, 'Motor', 'motor.rpm').getByTestId('widget-graph')).toBeVisible();
    await expect(page.getByTestId('retained-waveforms-bar')).toHaveCount(0);

    // 4. Switch back to engine_dashboard.yaml: retained count is still 2/32 (Motor/motor.rpm was never added).
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    await choose(page, 'engine_dashboard.yaml');
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('2/32');

    expect(errors).toEqual([]);
  });

  test('preserves all 32 saved-dashboard waveforms and gap boundaries across Running, Paused, Ended round-trips and load failure retry while GET api/dashboard is delayed >=300ms', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    const totalVars = 72;
    const savedStart = 40;
    const savedCount = 32;
    const nameOf = (i: number) => `sig.val_${String(i).padStart(2, '0')}`;
    const vars = Array.from({ length: totalVars }, (_, i) => ({
      name: nameOf(i),
      type: 'real' as const,
      role: 'output' as const,
      writable: false,
      min: 0,
      max: 1000,
      unit: 'rpm',
    }));
    const savedNames = Array.from({ length: savedCount }, (_, k) => nameOf(savedStart + k));
    const provisionalNameSet = new Set(Array.from({ length: savedCount }, (_, k) => nameOf(k)));

    const buildEngineValues = (offset: number, zeroFirst: boolean) => {
      const values: Record<string, number> = {};
      for (let i = 0; i < totalVars; i++) {
        values[nameOf(i)] = i === savedStart && zeroFirst ? 0 : (i - savedStart) * 10 + offset;
      }
      return values;
    };

    const savedDashboardBody = JSON.stringify({
      file: 'engine_dashboard.yaml',
      path: 'engine_dashboard.dashboard.yaml',
      found: true,
      errors: [],
      dashboard: {
        title: 'Saved 32 Waveforms',
        panels: [],
        sections: [
          {
            title: 'Saved Waveforms',
            collapsed: false,
            items: savedNames.map((name) => ({
              variable: { peer: 'Engine', name },
              widget: 'graph',
              label: null,
              options: {},
            })),
          },
          {
            title: 'Remaining Engine',
            collapsed: true,
            items: [{ auto: 'Engine' }],
          },
        ],
      },
    });

    server = new MockGuiServer({
      initialRun: { runId: '1', file: 'engine_dashboard.yaml', simMs: 100 },
      peers: [
        {
          name: 'Engine',
          connected: true,
          connectionId: 1,
          incarnation: 'inc-Engine-1',
          variables: vars,
        },
      ],
      initialValues: { Engine: buildEngineValues(0, true) },
    });
    await server.start();

    const sentWsMessages: Record<string, unknown>[] = [];
    page.on('websocket', (ws) => {
      ws.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string') return;
        try {
          sentWsMessages.push(JSON.parse(payload) as Record<string, unknown>);
        } catch {
          // ignore non-JSON frames
        }
      });
    });

    let dashboardMode: 'immediate' | 'hold' | 'fail' = 'immediate';
    let heldCount = 0;
    let releaseHeld: (() => void) | null = null;
    let heldArrived: (() => void) | null = null;

    const armHold = () => {
      dashboardMode = 'hold';
      const arrived = new Promise<void>((resolve) => {
        heldArrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      return {
        arrived,
        release: () => {
          releaseHeld?.();
          releaseHeld = null;
        },
        gate,
      };
    };
    let activeGate: Promise<void> = Promise.resolve();

    await page.route('**/api/dashboard*', async (route) => {
      if (dashboardMode === 'fail') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'internal', message: 'simulated dashboard failure', detail: null },
          }),
        });
        return;
      }
      if (dashboardMode === 'hold') {
        heldCount += 1;
        const startedAt = Date.now();
        heldArrived?.();
        heldArrived = null;
        await activeGate;
        const remainingMs = 320 - (Date.now() - startedAt);
        if (remainingMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, remainingMs));
        }
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: savedDashboardBody,
      });
    });

    const captureAllSavedSnapshots = async () => {
      const snapshots: Record<
        string,
        { points: string; segments: string; gaps: string; ariaLabel: string; polylines: string[] }
      > = {};
      for (const name of savedNames) {
        await scrollWidgetIntoView(page, 'Engine', name);
        const graph = widget(page, 'Engine', name).getByTestId('widget-graph');
        await expect(graph).toBeVisible();
        await expect(graph).not.toHaveAttribute('data-points', '0');
        snapshots[name] = await graph.evaluate((svg) => ({
          points: svg.getAttribute('data-points') ?? '',
          segments: svg.getAttribute('data-segments') ?? '',
          gaps: svg.getAttribute('data-gaps') ?? '',
          ariaLabel: svg.getAttribute('aria-label') ?? '',
          polylines: [...svg.querySelectorAll('polyline.line')].map(
            (el) => el.getAttribute('points') ?? '',
          ),
        }));
      }
      return snapshots;
    };

    const assertZeroProvisionalWatchesSince = (startIndex: number) => {
      const recent = sentWsMessages.slice(startIndex);
      for (const msg of recent) {
        if (msg['type'] === 'watch' && Array.isArray(msg['variables'])) {
          for (const ref of msg['variables'] as { name?: string }[]) {
            expect(
              provisionalNameSet.has(ref.name ?? ''),
              `provisional signal ${ref.name} must not be watched`,
            ).toBe(false);
          }
        }
      }
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await openMockAngular(page, server, '/variables');

    // Scroll through all 32 saved graphs so every one of sig.val_40..71 is retained (32/32).
    for (const name of savedNames) {
      await scrollWidgetIntoView(page, 'Engine', name);
      await expect(widget(page, 'Engine', name).getByTestId('widget-graph')).toBeVisible();
    }
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');
    await expect(
      widget(page, 'Engine', savedNames[savedNames.length - 1]!).getByTestId('widget-graph'),
    ).toHaveAttribute('data-points', '1');

    // Collect deterministic samples: 100ms (0 on sig.val_40), 200ms, equal-value peer restart at 400ms, 500ms.
    server.simMs = 200;
    server.values['Engine'] = buildEngineValues(5, true);
    server.broadcastValues();
    await waitClockDelivered(page, server);

    server.setPeerConnected('Engine', false);
    server.peers[0]!.connectionId = 2;
    server.peers[0]!.incarnation = 'inc-Engine-2';
    server.simMs = 400;
    server.values['Engine'] = buildEngineValues(5, true);
    server.setPeerConnected('Engine', true);
    await waitClockDelivered(page, server);

    server.simMs = 500;
    server.values['Engine'] = buildEngineValues(15, false);
    server.broadcastValues();
    await waitClockDelivered(page, server);

    // 1. RUNNING round-trip (Variables -> Run -> Variables) with >=300ms held GET api/dashboard.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);

    server.simMs = 600;
    server.values['Engine'] = buildEngineValues(25, false);
    server.broadcastValues();
    await waitClockDelivered(page, server);

    const runningHold = armHold();
    activeGate = runningHold.gate;
    const wsBeforeRunningReturn = sentWsMessages.length;
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await runningHold.arrived;

    // Pending state checks: Standard dashboard gated, toolbar & Workbench operable, zero "no matches",
    // retained count stays 32/32, and zero provisional watch frames sent.
    await expect(page.locator('app-dashboard-view')).toHaveCount(0);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');
    assertZeroProvisionalWatchesSince(wsBeforeRunningReturn);
    const filter = page.getByTestId('variables-filter');
    await filter.fill('no-such-signal-xyz');
    await expect(page.getByTestId('variables-none-match')).toHaveCount(0);
    await filter.fill('');
    await page.getByTestId('view-mode-workbench').click();
    await expect(page.getByTestId('dense-workbench-view')).toBeVisible();
    await page.getByTestId('view-mode-standard').click();
    await expect(page.locator('app-dashboard-view')).toHaveCount(0);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');

    runningHold.release();
    await expect(page.locator('app-dashboard-view')).toHaveCount(1);
    const runningSnapshots = await captureAllSavedSnapshots();
    for (const name of savedNames) {
      expect(runningSnapshots[name]!.points, `${name} points`).toBe('5');
      expect(runningSnapshots[name]!.segments, `${name} segments`).toBe('2');
      expect(runningSnapshots[name]!.gaps, `${name} gaps`).toBe('1');
      expect(runningSnapshots[name]!.polylines).toHaveLength(2);
    }

    // 2. PAUSED round-trip: exact snapshot equality for all 32 signals across >=300ms held fetch.
    const pauseRes = await page.request.post(new URL('api/time', server.baseUrl).href, {
      headers: { Authorization: `Bearer ${server.token}`, Origin: server.baseUrl },
      data: { command: 'pause', id: 1, run_id: '1', instance: server.instance },
    });
    expect(pauseRes.status()).toBe(200);
    await expect(page.getByTestId('variables-notice')).toContainText('一時停止しています');

    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    const pausedHold = armHold();
    activeGate = pausedHold.gate;
    const wsBeforePausedReturn = sentWsMessages.length;
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await pausedHold.arrived;
    await expect(page.locator('app-dashboard-view')).toHaveCount(0);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');
    assertZeroProvisionalWatchesSince(wsBeforePausedReturn);

    pausedHold.release();
    await expect(page.locator('app-dashboard-view')).toHaveCount(1);
    expect(await captureAllSavedSnapshots()).toEqual(runningSnapshots);

    // 3. ENDED round-trip: exact snapshot equality for all 32 signals across >=300ms held fetch.
    const stopRes = await page.request.post(new URL('api/stop-session', server.baseUrl).href, {
      headers: { Authorization: `Bearer ${server.token}`, Origin: server.baseUrl },
      data: { run_id: '1', instance: server.instance, force: true },
    });
    expect(stopRes.status()).toBe(200);
    await expect(page.getByTestId('variables-notice')).toContainText('実行は終わりました');

    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    const endedHold = armHold();
    activeGate = endedHold.gate;
    const wsBeforeEndedReturn = sentWsMessages.length;
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await endedHold.arrived;
    await expect(page.locator('app-dashboard-view')).toHaveCount(0);
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');
    assertZeroProvisionalWatchesSince(wsBeforeEndedReturn);

    endedHold.release();
    await expect(page.locator('app-dashboard-view')).toHaveCount(1);
    expect(await captureAllSavedSnapshots()).toEqual(runningSnapshots);
    expect(heldCount).toBe(3);

    // 4. Transport failure on remount keeps retained 32 signals intact; reload recovers saved dashboard.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    dashboardMode = 'fail';
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);
    await expect(page.getByTestId('dashboard-file')).toContainText(
      'ダッシュボードのファイルを読めないので',
    );
    await expect(widget(page, 'Engine', 'sig.val_00').getByTestId('widget-graph')).toBeVisible();
    await expect(page.getByTestId('retained-waveforms-count')).toContainText('32/32');

    dashboardMode = 'immediate';
    await page.getByTestId('dashboard-reload').click();
    await expect(page.getByTestId('dashboard-title')).toContainText('Saved 32 Waveforms');
    expect(await captureAllSavedSnapshots()).toEqual(runningSnapshots);

    expect(errors).toEqual([]);
  });
});
