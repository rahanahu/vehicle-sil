// Real SIL verification of live waveform continuity segmentation across standard Angular GUI
// (GraphWidget), Workbench (detached BroadcastChannel tab), and examples/gui_custom using the
// real vehicle_sil_launch binary and Engine/Dashboard ECUs.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GUI_PORT, GuiServer, REPOSITORY, guiToken, launchGuiServer } from '../support/gui-server';
import { RUN_TIMEOUT, selectRunTab } from '../support/run-page';
import {
  Target,
  currentTarget,
  numberOf,
  openVariables,
  scrollWidgetIntoView,
  startRun,
  stopRun,
  waitForVariables,
  widget,
} from '../support/variables-page';

interface SessionPeer {
  name: string;
  connected: boolean;
  connection_id?: number;
  incarnation?: string;
}

function authHeaders(target: Target) {
  return {
    Authorization: `Bearer ${target.token}`,
    Origin: new URL(target.base).origin,
  };
}

async function getSessionPeers(
  page: Page,
  target: Target,
): Promise<{ instance: string; runId: string; peers: SessionPeer[] }> {
  const res = await page.request.get(new URL('api/session', target.base).href, {
    headers: { Authorization: `Bearer ${target.token}` },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    instance: string;
    session: { id: string; variables?: { peers?: SessionPeer[] } } | null;
  };
  expect(body.session).not.toBeNull();
  return {
    instance: body.instance,
    runId: body.session!.id,
    peers: body.session!.variables?.peers ?? [],
  };
}

async function stopAndRestartPeer(page: Page, target: Target, peerName: string): Promise<void> {
  const { instance, runId, peers } = await getSessionPeers(page, target);
  const peer = peers.find((p) => p.name === peerName && p.connected);
  expect(peer, `${peerName} must be connected before stopping`).toBeDefined();
  expect(peer!.incarnation).toBeTruthy();
  expect(peer!.connection_id).toBeGreaterThan(0);

  const stopRes = await page.request.post(
    new URL(`api/runs/${encodeURIComponent(runId)}/peers/stop`, target.base).href,
    {
      headers: authHeaders(target),
      data: {
        instance,
        target: {
          peer: peerName,
          incarnation: peer!.incarnation,
          connection_id: peer!.connection_id,
        },
      },
    },
  );
  expect(stopRes.status(), await stopRes.text()).toBe(200);

  await expect
    .poll(
      async () => {
        const snap = await getSessionPeers(page, target);
        return snap.peers.find((p) => p.name === peerName)?.connected ?? false;
      },
      { timeout: RUN_TIMEOUT },
    )
    .toBe(false);

  const startRes = await page.request.post(
    new URL(`api/runs/${encodeURIComponent(runId)}/peers/start`, target.base).href,
    {
      headers: authHeaders(target),
      data: { instance, peer: peerName },
    },
  );
  expect(startRes.status(), await startRes.text()).toBe(200);

  await expect
    .poll(
      async () => {
        const snap = await getSessionPeers(page, target);
        return snap.peers.find((p) => p.name === peerName)?.connected ?? false;
      },
      { timeout: RUN_TIMEOUT },
    )
    .toBe(true);
}

async function sendTime(
  page: Page,
  target: Target,
  payload: Record<string, unknown>,
): Promise<void> {
  const runTarget = await currentTarget(page, target);
  const res = await page.request.post(new URL('api/time', target.base).href, {
    headers: authHeaders(target),
    data: { ...runTarget, ...payload },
  });
  expect(res.status(), await res.text()).toBe(200);
}

async function expectRoundNonBlackDot(dot: Locator, expectedStroke?: string): Promise<string> {
  await expect(dot).toHaveCount(1, { timeout: RUN_TIMEOUT });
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
  return style.stroke;
}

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

test('standard GUI GraphWidget: single-point dot, Pause/Step/Resume continuity, same-value ECU restart split, sibling continuity, and Run switch reset', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  await stopRun(page, target, RUN_TIMEOUT);
  await startRun(page, target, 'forever.yaml', true);

  try {
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    await waitForVariables(page, target, 'Dashboard', RUN_TIMEOUT);
    // Advance one step while paused BEFORE opening /variables so GraphWidget subscribes at a
    // stationary paused point and deterministically receives exactly 1 sample (isolated dot).
    await sendTime(page, target, { command: 'step', ms: 10 });
    await expect
      .poll(
        async () => {
          const res = await page.request.get(new URL('api/session', target.base).href, {
            headers: { Authorization: `Bearer ${target.token}` },
          });
          const body = (await res.json()) as {
            session: {
              launcher_state?: { paused?: boolean; paused_at_ms?: number | null };
            } | null;
          };
          const ls = body.session?.launcher_state;
          return ls?.paused === true ? ls.paused_at_ms : null;
        },
        { timeout: RUN_TIMEOUT },
      )
      .toBe(10);
    await openVariables(page, target);

    await scrollWidgetIntoView(page, 'Engine', 'engine.speed');
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    const speedGraph = widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph');
    const dashGraph = widget(page, 'Dashboard', 'dashboard.engine_speed').getByTestId(
      'widget-graph',
    );
    await expect(speedGraph).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(dashGraph).toBeVisible({ timeout: RUN_TIMEOUT });

    // 1. Single-point rendering at stationary paused step: round non-black dot.
    await expect(speedGraph).toHaveAttribute('data-points', '1', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-segments', '1');
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    const dotStroke = await expectRoundNonBlackDot(speedGraph.locator('path.dot'));

    // 2. Pause -> Step -> Resume remains a single continuous polyline (0 gaps).
    await sendTime(page, target, { command: 'step', ms: 100 });
    await expect(speedGraph).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    await expect(speedGraph.locator('polyline.line')).toHaveCount(1, { timeout: RUN_TIMEOUT });
    const lineStroke = await speedGraph
      .locator('polyline.line')
      .evaluate((el) => getComputedStyle(el).stroke);
    expect(dotStroke).toBe(lineStroke);

    await sendTime(page, target, { command: 'resume' });
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await expect
      .poll(() => numberOf(page, 'Dashboard', 'dashboard.engine_speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);

    // Pause -> Step -> Resume while already running stays continuous with 0 gaps.
    await sendTime(page, target, { command: 'pause' });
    await sendTime(page, target, { command: 'step', ms: 50 });
    await sendTime(page, target, { command: 'resume' });
    await expect(speedGraph).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    await expect(dashGraph).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(dashGraph).toHaveAttribute('data-gaps', '0');

    // 3. Stop Engine and restart Engine (exact same 1200 rpm): Engine splits into 2 polylines
    //    with a blank gap, while healthy Dashboard stays continuous (1 segment, 0 gaps).
    await stopAndRestartPeer(page, target, 'Engine');

    await expect(speedGraph).toHaveAttribute('data-segments', '2', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-gaps', '1');
    await expect(speedGraph.locator('polyline.line')).toHaveCount(2, { timeout: RUN_TIMEOUT });
    const bounds = await polylineXBounds(speedGraph);
    expect(bounds).toHaveLength(2);
    expect(bounds[0]![1]).toBeLessThan(bounds[1]![0]);

    await expect(dashGraph).toHaveAttribute('data-segments', '1');
    await expect(dashGraph).toHaveAttribute('data-gaps', '0');
    await expect(dashGraph.locator('polyline.line')).toHaveCount(1);

    // 4. Run switch clears Run 1's gap cleanly in Run 2.
    await stopRun(page, target, RUN_TIMEOUT);
    await startRun(page, target, 'forever.yaml', false);
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await expect(speedGraph).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    await expect(speedGraph.locator('polyline.line')).toHaveCount(1, { timeout: RUN_TIMEOUT });

    expect(errors).toEqual([]);
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});

test('standard GUI waveform history retention: /variables -> / (ParticipantStatus ECU Stop & same-value Start) -> /variables restores 2 segments with zero false continuous lines', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  await stopRun(page, target, RUN_TIMEOUT);
  await startRun(page, target, 'forever.yaml', false);

  try {
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    await waitForVariables(page, target, 'Dashboard', RUN_TIMEOUT);
    await openVariables(page, target);

    await scrollWidgetIntoView(page, 'Engine', 'engine.speed');
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    const speedGraph = widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph');
    const dashGraph = widget(page, 'Dashboard', 'dashboard.engine_speed').getByTestId(
      'widget-graph',
    );
    await expect(speedGraph).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(dashGraph).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('graph-retain-toggle')).toHaveCount(0);

    // Wait for >= 2 pre-stop samples so pre-stop polyline is established and retained in toolbar.
    await expect
      .poll(async () => Number((await speedGraph.getAttribute('data-points')) ?? '0'), {
        timeout: RUN_TIMEOUT,
      })
      .toBeGreaterThanOrEqual(2);
    await expect(speedGraph).toHaveAttribute('data-segments', '1');
    await expect(speedGraph).toHaveAttribute('data-gaps', '0');
    await expect(page.getByTestId('retained-waveforms-bar')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('retained-waveforms-count')).toContainText(/\/32/);

    // Navigate to Run screen (/) and stop/restart Engine via ParticipantStatus controls.
    await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
    await expect(page).toHaveURL(/\/$/);
    await selectRunTab(page, 'diagnostics');

    const engineToggle = page.getByTestId('peer-toggle-Engine');
    await expect(engineToggle).toHaveAttribute('data-action', 'stop', { timeout: RUN_TIMEOUT });
    await expect(engineToggle).toBeEnabled({ timeout: RUN_TIMEOUT });
    await engineToggle.click();

    await expect(engineToggle).toHaveAttribute('data-action', 'start', { timeout: RUN_TIMEOUT });
    await expect(engineToggle).toBeEnabled({ timeout: RUN_TIMEOUT });
    await engineToggle.click();

    await expect(engineToggle).toHaveAttribute('data-action', 'stop', { timeout: RUN_TIMEOUT });
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);

    // Return to /variables: Engine/engine.speed must restore 2 distinct polylines separated by 1 gap
    // (same 1200 rpm before and after restart, zero false continuous line), while Dashboard stays continuous.
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page).toHaveURL(/\/variables$/);

    await scrollWidgetIntoView(page, 'Engine', 'engine.speed');
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    await expect(speedGraph).toHaveAttribute('data-segments', '2', { timeout: RUN_TIMEOUT });
    await expect(speedGraph).toHaveAttribute('data-gaps', '1');
    await expect(speedGraph.locator('polyline.line')).toHaveCount(2, { timeout: RUN_TIMEOUT });
    const bounds = await polylineXBounds(speedGraph);
    expect(bounds).toHaveLength(2);
    expect(bounds[0]![1]).toBeLessThan(bounds[1]![0]);

    await expect(dashGraph).toHaveAttribute('data-segments', '1');
    await expect(dashGraph).toHaveAttribute('data-gaps', '0');
    await expect(dashGraph.locator('polyline.line')).toHaveCount(1);

    // Toolbar Clear hides the retention bar cleanly without re-adding mounted widgets.
    await page.getByTestId('retained-waveforms-clear').click();
    await expect(page.getByTestId('retained-waveforms-bar')).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});

test('Workbench real SIL: single-point colors, same-value ECU restart split, detached BroadcastChannel tab inheritance, and Run switch reset', async ({
  page,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  const workbenchWeb = join(REPOSITORY, 'build', 'gui-workbench', 'browser');
  test.skip(
    !launcher || !root || !existsSync(join(workbenchWeb, 'index.html')),
    'requires built gui-workbench/browser and real launcher',
  );
  test.setTimeout(150_000);

  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const server: GuiServer = await launchGuiServer({
    launcher: resolve(launcher!),
    root: root!,
    config: join(root!, 'forever.yaml'),
    port: 0,
    web: workbenchWeb,
  });
  const target: Target = { base: new URL('/', server.url).href, token: server.token };
  let waveTab: Page | null = null;
  try {
    await page.goto(server.url);
    await page.getByLabel('Start paused').check();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    await waitForVariables(page, target, 'Dashboard', RUN_TIMEOUT);
    // Advance one step while paused BEFORE adding traces so Workbench subscribes at a stationary
    // paused point and deterministically receives exactly 1 sample per ECU (isolated round dots).
    await sendTime(page, target, { command: 'step', ms: 10 });
    await expect(page.locator('#clock')).toContainText('0.010 s', { timeout: RUN_TIMEOUT });

    // Add both Engine.engine.speed and Dashboard.dashboard.engine_speed to Waveforms.
    const peerSelect = page.getByRole('combobox', { name: 'ECU', exact: true });
    await peerSelect.selectOption('Engine');
    const speedRow = page.locator('app-io-row').filter({ hasText: 'engine.speed' });
    await expect(speedRow).toBeVisible({ timeout: RUN_TIMEOUT });
    await speedRow.hover();
    await page.getByRole('button', { name: 'Add engine.speed to waveforms' }).click();

    await peerSelect.selectOption('Dashboard');
    const dashRow = page.locator('app-io-row').filter({ hasText: 'dashboard.engine_speed' });
    await expect(dashRow).toBeVisible({ timeout: RUN_TIMEOUT });
    await dashRow.hover();
    await page.getByRole('button', { name: 'Add dashboard.engine_speed to waveforms' }).click();

    await page.getByRole('button', { name: 'Waveforms', exact: true }).click();
    const tab1SpeedSvg = page.getByRole('img', { name: 'engine.speed waveform' });
    const tab1DashSvg = page.getByRole('img', { name: 'dashboard.engine_speed waveform' });
    await expect(tab1SpeedSvg).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(tab1DashSvg).toBeVisible({ timeout: RUN_TIMEOUT });

    // Stationary paused single sample: Dashboard (index 0, --blue) and Engine (index 1, .trace-alt #12806d).
    await expectRoundNonBlackDot(tab1DashSvg.locator('path.trace-dot'), 'rgb(59, 88, 182)');
    await expectRoundNonBlackDot(tab1SpeedSvg.locator('path.trace-dot'), 'rgb(18, 128, 109)');

    // Resume -> continuous 1 segment on both ECUs.
    await sendTime(page, target, { command: 'resume' });
    await expect(tab1SpeedSvg.locator('path.trace-dot')).toHaveCount(0, { timeout: RUN_TIMEOUT });
    await expect(tab1SpeedSvg).toHaveAttribute('data-segments', '1');
    await expect(tab1SpeedSvg).toHaveAttribute('data-gaps', '0');
    await expect(tab1DashSvg).toHaveAttribute('data-segments', '1');
    await expect(tab1DashSvg).toHaveAttribute('data-gaps', '0');

    // Stop & restart Engine: Engine splits to 2 segments / 1 gap; Dashboard stays continuous.
    await stopAndRestartPeer(page, target, 'Engine');
    await expect(tab1SpeedSvg).toHaveAttribute('data-segments', '2', { timeout: RUN_TIMEOUT });
    await expect(tab1SpeedSvg).toHaveAttribute('data-gaps', '1');
    await expect(tab1DashSvg).toHaveAttribute('data-segments', '1');
    await expect(tab1DashSvg).toHaveAttribute('data-gaps', '0');

    // Open detached Waveforms Tab 2: inherits Run 1 gap boundary over BroadcastChannel.
    [waveTab] = await Promise.all([
      page.context().waitForEvent('page'),
      page.getByRole('button', { name: 'Open waveforms in new tab' }).click(),
    ]);
    waveTab.on('pageerror', (err) => errors.push(err.message));
    await waveTab.bringToFront();
    const tab2SpeedSvg = waveTab.getByRole('img', { name: 'engine.speed waveform' });
    const tab2DashSvg = waveTab.getByRole('img', { name: 'dashboard.engine_speed waveform' });
    await expect(tab2SpeedSvg).toHaveAttribute('data-segments', '2', { timeout: RUN_TIMEOUT });
    await expect(tab2SpeedSvg).toHaveAttribute('data-gaps', '1');
    await expect(tab2DashSvg).toHaveAttribute('data-segments', '1');
    await expect(tab2DashSvg).toHaveAttribute('data-gaps', '0');

    // Switch to Run 2: neither Tab 1 nor Tab 2 retains Run 1's gap.
    await stopRun(page, target, RUN_TIMEOUT);
    await startRun(page, target, 'forever.yaml', false);
    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    await expect(tab2SpeedSvg).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(tab2SpeedSvg).toHaveAttribute('data-gaps', '0');
    await page.bringToFront();
    await expect(tab1SpeedSvg).toHaveAttribute('data-segments', '1', { timeout: RUN_TIMEOUT });
    await expect(tab1SpeedSvg).toHaveAttribute('data-gaps', '0');

    expect(errors).toEqual([]);
  } finally {
    await waveTab?.close().catch(() => undefined);
    await stopRun(page, target, RUN_TIMEOUT).catch(() => undefined);
    await server.stop();
  }
});

test('examples/gui_custom real SIL: toWaveformSegments splits across Engine stop/restart and tears down cleanly on pagehide', async ({
  page,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  if (!launcher || !root) {
    throw new Error('VEHICLE_SIL_GUI_LAUNCHER and VEHICLE_SIL_GUI_E2E_ROOT are required');
  }
  test.setTimeout(120_000);

  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  const server = await launchGuiServer({
    launcher: resolve(launcher),
    root,
    config: join(root, 'forever.yaml'),
    port: 0,
    web: join(REPOSITORY, 'examples', 'gui_custom'),
  });
  const target: Target = { base: new URL('/', server.url).href, token: server.token };
  try {
    await page.goto(server.url);
    await expect(page.locator('#link-state')).toHaveText('online', { timeout: RUN_TIMEOUT });
    await page.locator('#btn-start').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText('1200 rpm', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#wave-meta')).toContainText(/^(?:[2-9]|[1-9]\d+) pts · 1 segs/, {
      timeout: RUN_TIMEOUT,
    });

    // Stop & restart Engine with same 1200 rpm: toWaveformSegments splits into 2 segments.
    await stopAndRestartPeer(page, target, 'Engine');
    await expect(page.locator('#rpm-value')).toHaveText('1200 rpm', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#wave-meta')).toContainText(/pts · 2 segs/, {
      timeout: RUN_TIMEOUT,
    });

    // Navigate away to trigger pagehide teardown cleanly with zero console/page errors.
    await page.goto('about:blank');
    expect(errors).toEqual([]);
  } finally {
    await stopRun(page, target, RUN_TIMEOUT).catch(() => undefined);
    await server.stop();
  }
});
