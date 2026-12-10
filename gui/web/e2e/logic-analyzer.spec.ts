// Browser-unique E2E tests for the Standard GUI Logic Analyzer:
// 1. Real pointer brush-drag zoom, Shift+drag pan, keyboard cluster activation, and light/dark layout.
// 2. Real Run setup -> record signals + record_after_fail_ms + record_events + record_can -> embedded logic analyzer correlation.
// 3. Real manual run with Recorded signals -> auto-opened manual timeline card.
// Eventless, run-switch reset, and short-run preset logic are covered by gui/timeline/tests/navigation-manual.test.mjs & gui/web/src/app/run/timeline-view.spec.ts.
import { Page, expect, test } from '@playwright/test';
import { CONFIGS, GuiServer, REPLAY_LAUNCHER, launchGuiServer } from './support/gui-server';
import { findLayoutProblems } from './support/layout';
import { RUN_TIMEOUT, inSync, openAdvancedOptions, selectRunTab, start } from './support/run-page';

const FAILS = 'scenarios/fails.yaml';

let server: GuiServer;
let base: string;

function makeRepresentativeTimeline() {
  return {
    vehicle_sil_timeline: 2,
    vehicle_sil: '0.7.0',
    file: 'simulation.yaml',
    variant: 'wet_road',
    params: [],
    time_step_ms: 10,
    scenario: {
      file: 'scenarios/aeb_emergency_braking.yaml',
      name: 'AEB emergency braking',
      status: 'failed',
      over_at_ms: 650,
      end_ms: null,
    },
    recorded_to_ms: 640,
    variables: [
      {
        name: 'ADAS.aeb.active',
        participant: 'ADAS',
        type: 'bool',
        causality: 'input',
        unit: '',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: true,
      },
      {
        name: 'ADAS.aeb.state',
        participant: 'ADAS',
        type: 'enum',
        causality: 'output',
        unit: '',
        min: null,
        max: null,
        items: [
          { name: 'standby', value: 0 },
          { name: 'braking', value: 2 },
        ],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
      {
        name: 'Brake.hyd.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        min: 0,
        max: 120,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
      {
        name: 'Brake.hyd.override',
        participant: 'Brake',
        type: 'bool',
        causality: 'input',
        unit: '',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        line: 5,
        kind: 'set',
        name: 'init',
        text: 'set ADAS.aeb.active = true',
        status: 'passed',
        start_ms: 0,
        at_ms: 0,
        end_ms: 0,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 2,
        line: 8,
        kind: 'set',
        name: 'coast',
        text: 'set Brake.hyd.override = false',
        status: 'passed',
        start_ms: 100,
        at_ms: 100,
        end_ms: 100,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 8,
        line: 20,
        kind: 'set',
        name: 'aeb trigger',
        text: 'set ADAS.aeb.active = true',
        status: 'passed',
        start_ms: 540,
        at_ms: 540,
        end_ms: 540,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 9,
        line: 21,
        kind: 'set',
        name: 'disturbance',
        text: 'set Brake.hyd.override = false',
        status: 'passed',
        start_ms: 540,
        at_ms: 540,
        end_ms: 540,
        code: null,
        message: null,
        lines: [],
        watch: null,
        failed: null,
      },
      {
        index: 10,
        line: 22,
        kind: 'expect',
        name: 'braking pressure tracking',
        text: 'expect Brake.hyd.pressure >= 80 bar',
        status: 'failed',
        start_ms: 540,
        at_ms: 640,
        end_ms: 940,
        code: 'expect-failed',
        message: 'Brake.hyd.pressure was 42 bar at 640 ms (expected >= 80 bar)',
        lines: [],
        watch: {
          mode: 'always',
          from_ms: 540,
          to_ms: 940,
          conditions: [{ variable: 'Brake.hyd.pressure', compare: [{ op: 'ge', value: 80 }] }],
        },
        failed: {
          at_ms: 640,
          conditions: [{ condition: 0, value: 42, sample_ms: 640 }],
        },
      },
    ],
    series: [
      {
        variable: 'ADAS.aeb.active',
        source: 'written',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 2,
        first_ms: 0,
        last_ms: 640,
        not_applied_from: null,
        points: [
          [0, false],
          [540, true],
        ],
      },
      {
        variable: 'ADAS.aeb.state',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 2,
        first_ms: 0,
        last_ms: 640,
        not_applied_from: null,
        points: [
          [0, 0],
          [550, 2],
        ],
      },
      {
        variable: 'Brake.hyd.pressure',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 3,
        first_ms: 0,
        last_ms: 640,
        not_applied_from: null,
        points: [
          [0, 0],
          [540, 20],
          [640, 42],
        ],
      },
      {
        variable: 'Brake.hyd.override',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 2,
        first_ms: 0,
        last_ms: 640,
        not_applied_from: null,
        points: [
          [0, false],
          [640, true],
        ],
      },
    ],
    lines: [],
    findings: [],
    limits: { points_per_series: 10000, points_total: 100000, dropped: [] },
  };
}

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'only with the built screen');
  server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: { REPLAY_TICK_MS: '10' },
    port: 0,
  });
  base = new URL('/', server.url).href;
});

test.afterAll(async () => {
  await server?.stop();
});

async function startFailingRun(page: Page): Promise<string> {
  const response = await page.request.post(new URL('api/run', base).href, {
    headers: { Authorization: `Bearer ${server.token}`, Origin: new URL(base).origin },
    data: { file: 'simulation.yaml', scenario: FAILS },
  });
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { run_id: string }).run_id;
}

test('logic analyzer: pointer brush-drag zoom, Shift+drag pan, zoom-preserving failure jump, simultaneous cluster, and light/dark layout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixtureJson = JSON.stringify(makeRepresentativeTimeline());
  await page.route('**/api/timeline/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: fixtureJson }),
  );

  const runId = await startFailingRun(page);
  await page.goto(`${base}#token=${server.token}`);
  await inSync(page);

  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-timeline')).toHaveAttribute(
    'href',
    new RegExp(`%2Fapi%2Ftimeline%2F${runId}&`),
    { timeout: RUN_TIMEOUT },
  );
  expect((await card.boundingBox())!.width).toBeGreaterThan(900);
  await expect(card.getByTestId('timeline-failure-strip')).toContainText(
    '640 ms (#10 braking pressure tracking)',
  );

  const timeline = card.getByTestId('timeline-element');
  await expect(timeline.locator('.state-edge-label')).toHaveCount(1);

  // Brush-drag zoom -> Shift+drag pan -> "失敗時刻へ移動" preserves zoomed span
  await card.getByTestId('timeline-whole-run').click();
  await expect(card.getByTestId('timeline-range')).toContainText('0–977.6 ms');
  const plotBox = (await timeline.locator('.lane-plot').nth(1).boundingBox())!;
  const midY = plotBox.y + plotBox.height * 0.5;
  await page.mouse.move(plotBox.x + plotBox.width * 0.15, midY);
  await page.mouse.down();
  await page.mouse.move(plotBox.x + plotBox.width * 0.3, midY, { steps: 5 });
  await page.mouse.up();

  const afterZoom = await timeline.evaluate((el) => {
    const t = el as HTMLElement & { from: number; to: number };
    return { from: t.from, to: t.to };
  });
  const zoomedSpan = afterZoom.to - afterZoom.from;
  expect(zoomedSpan).toBeGreaterThan(100);
  expect(zoomedSpan).toBeLessThan(200);

  const startX = plotBox.x + plotBox.width * 0.6;
  await page.keyboard.down('Shift');
  await page.mouse.move(startX, midY);
  await page.mouse.down();
  await page.mouse.move(startX - 120, midY, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const afterPan = await timeline.evaluate((el) => {
    const t = el as HTMLElement & { from: number; to: number };
    return { from: t.from, to: t.to };
  });
  expect(afterPan.from).toBeGreaterThan(afterZoom.from + 15);
  expect(afterPan.to - afterPan.from).toBeCloseTo(zoomedSpan, 1);

  await card.getByTestId('timeline-jump-failure').click();
  const afterJump = await timeline.evaluate((el) => {
    const t = el as HTMLElement & {
      from: number;
      to: number;
      cursor: number | null;
      step: number | null;
    };
    return { from: t.from, to: t.to, cursor: t.cursor, step: t.step };
  });
  expect(afterJump.to - afterJump.from).toBeCloseTo(zoomedSpan, 1);
  expect(afterJump.cursor).toBe(640);
  expect(afterJump.step).toBe(10);

  // Hovering filter bar keeps pinned cursor intact
  await card.getByTestId('timeline-signal-search').hover();
  expect(
    await timeline.evaluate((el) => (el as HTMLElement & { cursor: number | null }).cursor),
  ).toBe(640);

  // Simultaneous events cluster at 540 ms (×3): keyboard Enter pins 540.0 ms
  const cluster = timeline.locator('.sim-cluster');
  await expect(cluster).toContainText('×3');
  await cluster.focus();
  await page.keyboard.press('Enter');
  await expect(card.getByTestId('timeline-readout')).toContainText('カーソル: 540.0 ms');
  await expect(timeline.locator('#step-details [data-sim-step]')).toHaveCount(3);

  expect(await findLayoutProblems(page)).toEqual([]);
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await findLayoutProblems(page)).toEqual([]);
});

test('logic analyzer: Run setup with extra recorded signal, post-failure tail, ECU events, and CAN frames wires through to embedded tables and Around failure framing', async ({
  page,
}) => {
  await page.goto(`${base}#token=${server.token}`);
  await inSync(page);

  await page.getByTestId('config-select').click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  await expect(page.getByTestId('check-outcome')).toBeAttached({ timeout: RUN_TIMEOUT });

  await page.getByTestId('scenario-select').click();
  await page.getByRole('option', { name: 'fails.yaml', exact: true }).click();
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-scenario')).toContainText('fails.yaml', {
    timeout: RUN_TIMEOUT,
  });

  // Configure record_after_fail_ms=300, extra recorded signal, record_events=true, record_can=true
  await openAdvancedOptions(page);
  await page.getByTestId('record-after-fail-ms').fill('300');
  const disclosure = page.getByTestId('record-signals');
  await disclosure.locator('summary').click();
  const dashSpeedBox = page
    .getByTestId('record-signal-option-Dashboard.dashboard.speed')
    .getByRole('checkbox');
  if (!(await dashSpeedBox.isChecked())) await dashSpeedBox.check();

  const recordEventsCb = page.getByTestId('record-events').getByRole('checkbox');
  if (!(await recordEventsCb.isChecked())) await recordEventsCb.check();
  const recordCanCb = page.getByTestId('record-can').getByRole('checkbox');
  const canCheck = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/check') &&
      (r.request().postDataJSON() as Record<string, unknown>)['record_can'] === true,
  );
  if (!(await recordCanCb.isChecked())) {
    await recordCanCb.check();
    await canCheck;
  }

  const runReqPromise = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const runId = await start(page);
  const runBody = (await runReqPromise).postDataJSON() as Record<string, unknown>;
  expect(runBody['record_after_fail_ms']).toBe(300);
  expect(runBody['record']).toEqual(['Dashboard.dashboard.speed']);
  expect(runBody['record_events']).toBe(true);
  expect(runBody['record_can']).toBe(true);

  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-timeline')).toHaveAttribute(
    'href',
    new RegExp(`%2Fapi%2Ftimeline%2F${runId}&`),
    { timeout: RUN_TIMEOUT },
  );
  const timeline = card.getByTestId('timeline-element');
  await expect(timeline).toBeVisible();

  // Around failure framing extends past failure timestamp
  const aroundBtn = card.getByTestId('timeline-window-around-failure');
  await expect(aroundBtn).toBeVisible();
  await aroundBtn.click();
  const aroundView = await timeline.evaluate((el) => {
    const t = el as HTMLElement & { from: number; to: number; cursor: number | null };
    return { from: t.from, to: t.to, cursor: t.cursor };
  });
  expect(aroundView.from).toBe(0);
  expect(aroundView.to).toBeGreaterThanOrEqual(400);
  expect(aroundView.cursor).toBe(100);

  // Search, hide, and restore the extra recorded signal
  await card.getByTestId('timeline-signal-search').fill('dashboard.speed');
  await expect(timeline.locator('button.lane-hide')).toHaveCount(1);
  await timeline.locator('button.lane-hide').first().click();
  await card
    .locator('[data-testid="timeline-restore-var"][data-variable="Dashboard.dashboard.speed"]')
    .click();
  await card.getByTestId('timeline-signal-search-clear').click();

  // Synchronized ECU Events table: click pins cursor at 50.0 ms
  await card.getByTestId('timeline-whole-run').click();
  const evRows = timeline.locator('[data-testid="ecu-event-row"]');
  await expect(evRows).toHaveCount(5, { timeout: RUN_TIMEOUT });
  await evRows.nth(2).click();
  await expect(card.getByTestId('timeline-readout')).toContainText('50.0 ms');
  await expect(evRows.nth(2).locator('.ev-delta')).toHaveText('0 ms');

  // Synchronized CAN Frames table: Raw default -> explicit J1939 mode + click-to-pin cursor
  const canRows = timeline.locator('[data-testid="can-frame-row"]');
  await expect(timeline.locator('[data-testid="can-frames-table"]')).toHaveAttribute(
    'data-mode',
    'raw',
  );
  await expect(canRows).toHaveCount(5, { timeout: RUN_TIMEOUT });
  await timeline.locator('[data-testid="can-frames-mode-j1939"]').click();
  await expect(canRows.nth(1).locator('[data-da-kind="specific"]')).toHaveText('0x17');
  await expect(canRows.nth(2).locator('[data-da-kind="none"]')).toHaveText('—');
  await canRows.nth(2).click();
  await expect(card.getByTestId('timeline-readout')).toContainText('50.0 ms');
});

test('logic analyzer: manual run with Recorded signals auto-opens clean manual timeline card', async ({
  page,
}) => {
  await page.goto(`${base}#token=${server.token}`);
  await inSync(page);

  await page.getByTestId('config-select').click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  await expect(page.getByTestId('check-outcome')).toBeAttached({ timeout: RUN_TIMEOUT });

  await page.getByTestId('scenario-select').click();
  await page.getByRole('option', { name: 'なし（自分で操作する）', exact: true }).click();
  await openAdvancedOptions(page);
  await expect(page.getByTestId('record-after-fail-ms')).toHaveCount(0);

  const disclosure = page.getByTestId('record-signals');
  await disclosure.locator('summary').click();
  for (const signalName of ['Engine.engine.speed', 'Dashboard.dashboard.speed']) {
    const box = page.getByTestId(`record-signal-option-${signalName}`).getByRole('checkbox');
    if (!(await box.isChecked())) await box.check();
  }
  const stopCheck = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/check') &&
      (r.request().postDataJSON() as Record<string, unknown>)['stop_at_ms'] === 1000,
  );
  await page.getByTestId('stop-at-ms').fill('1000');
  await stopCheck;

  const runReqPromise = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const runId = await start(page);
  const runBody = (await runReqPromise).postDataJSON() as Record<string, unknown>;
  expect(runBody['scenario']).toBeUndefined();
  expect(runBody['record']).toEqual(['Dashboard.dashboard.speed', 'Engine.engine.speed']);

  const card = page.getByTestId('manual-timeline-card');
  await expect(card).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('scenario-card')).toHaveCount(0);
  await expect(card.getByTestId('manual-timeline-link')).toHaveAttribute(
    'href',
    new RegExp(`%2Fapi%2Ftimeline%2F${runId}&`),
  );
  await expect(card.getByTestId('timeline-visible-count')).toContainText('2 / 2', {
    timeout: RUN_TIMEOUT,
  });
});
