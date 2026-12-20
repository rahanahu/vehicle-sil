// 変数の画面（自動ダッシュボード・ワークベンチ・利用状態・最初のステップ前の一時停止と再開）を、
// 単一の共有 GUI サーバー（Control Server つき stub_launcher.py）で通す。
import { expect, test } from '@playwright/test';
import { CONFIGS, REPLAY_LAUNCHER, GuiServer, launchGuiServer } from './support/gui-server';
import { VIEWPORTS, findLayoutProblems } from './support/layout';
import { RUN_TIMEOUT, WORDS, choose, openAdvancedOptions, result, start } from './support/run-page';
import {
  Target,
  numberOf,
  openVariables,
  startRun,
  stopRun,
  timeCommand,
  widget,
  widgetValue,
} from './support/variables-page';

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,run-stop-at,manual-participants,scenario,time-commands,control-links,control-server,initial-control-v1';

test.describe.configure({ mode: 'serial' });

let server: GuiServer;
let target: Target;

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'only with the built screen');
  server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: {
      REPLAY_TICK_MS: '10',
      REPLAY_FEATURES: CONTROL_FEATURES,
      REPLAY_VARIABLES: 'more',
      REPLAY_AVAILABILITY: '1',
    },
    port: 0,
  });
  target = { base: new URL('/', server.url).href, token: server.token };
});

test.afterAll(async () => {
  await server?.stop();
});

test.afterEach(async ({ page }) => {
  if (target) await stopRun(page, target);
});

test('in English: the variables page has no Japanese left, with and without a run', async ({
  browser,
}) => {
  // Runs first on the fresh server so variables-no-run is verified without launching a second server.
  const ctx = await browser.newContext({ locale: 'en-US' });
  const page = await ctx.newPage();
  try {
    await page.goto(`${target.base}variables#token=${target.token}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Variables' })).toBeVisible();
    await expect(page).toHaveTitle('Variables - vehicle-sil');
    const content = page.locator('app-variables-page');
    await expect(page.getByTestId('variables-no-run')).toBeVisible();
    expect(await content.innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    await startRun(page, target, 'forever.yaml');
    await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine', 'Dashboard']);
    await expect(widgetValue(page, 'Engine', 'engine.speed')).not.toHaveText('');
    expect(await content.innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    await page.getByTestId('view-mode-workbench').click();
    await expect(page.getByTestId('dense-workbench-view')).toBeVisible();
    await expect(page.getByTestId('workbench-toggle-monitoring')).toContainText(
      'Monitoring variables',
    );
    expect(await content.innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
  } finally {
    await stopRun(page, target).catch(() => undefined);
    await ctx.close();
  }
});

test('shows values, switch/slider writes, bus disconnect, filter, and layout across viewports', async ({
  page,
}) => {
  await openVariables(page, target);
  await startRun(page, target, 'forever.yaml');
  await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine', 'Dashboard']);
  await expect(page.getByTestId('variables-count')).toHaveText('14 個の変数');
  const speed = widget(page, 'Engine', 'engine.speed');
  await expect(speed.getByTestId('widget-graph')).toBeVisible();
  await expect(speed.getByTestId('widget-condition')).toHaveText(/s の値\s*$/);
  await expect(widgetValue(page, 'Engine', 'engine.warning')).toHaveText('オフ');

  const enabled = widget(page, 'Engine', 'engine.enabled');
  const toggle = enabled.getByRole('switch', { name: 'engine.enabled' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(enabled.getByTestId('widget-write')).toHaveText(/反映しました/);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  const demand = widget(page, 'Engine', 'engine.demand');
  const before = await numberOf(page, 'Engine', 'engine.speed');
  await demand.getByRole('slider', { name: 'engine.demand' }).focus();
  await page.keyboard.press('End');
  await expect(demand.getByTestId('widget-write')).toHaveText(/反映しました/);
  await expect(widgetValue(page, 'Engine', 'engine.demand')).toHaveText('100.00 %');
  await expect(widgetValue(page, 'Engine', 'engine.warning')).toHaveText('オン');
  await expect.poll(() => numberOf(page, 'Engine', 'engine.speed')).toBeGreaterThan(before + 1000);

  const bus = page.locator('[data-testid="bus-connection"][data-variable="Engine/ecu.connected"]');
  const busToggle = bus.getByRole('switch', { name: 'Engine をバスにつなぐ' });
  await busToggle.click();
  await expect(bus).toHaveAttribute('data-connected', 'false');
  await expect(bus.getByTestId('bus-state')).toContainText('この ECU はバスから外れています');
  await busToggle.click();
  await expect(bus).toHaveAttribute('data-connected', 'true');

  for (const viewport of VIEWPORTS.filter((v) => [360, 1024, 1920].includes(v.width))) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  }

  await page.getByTestId('variables-filter').fill('warning');
  await expect(page.getByTestId('variables-count')).toHaveText('14 個中 2 個');
  await page.getByTestId('variables-filter').fill('dashboard warn');
  await expect(page.locator('[data-variable]')).toHaveCount(1);
});

test('per-ECU selector pills and High-Density Workbench mode work across viewports', async ({
  page,
}) => {
  await openVariables(page, target);
  await startRun(page, target, 'forever.yaml');

  await expect(page.getByTestId('ecu-pill-all')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-testid="ecu-pill"][data-ecu="Engine"]').click();
  await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine']);
  await page.getByTestId('ecu-pill-all').click();
  await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine', 'Dashboard']);

  await page.getByTestId('view-mode-workbench').click();
  const workbench = page.getByTestId('dense-workbench-view');
  await expect(workbench).toHaveAttribute('data-density', 'M');
  await page.getByTestId('density-S').click();
  await expect(workbench).toHaveAttribute('data-density', 'S');
  await page.getByTestId('density-L').click();
  await expect(workbench).toHaveAttribute('data-density', 'L');
  await page.getByTestId('density-M').click();

  const monitoringToggle = page.getByTestId('workbench-toggle-monitoring');
  await expect(monitoringToggle).toHaveAttribute('aria-pressed', 'false');
  await monitoringToggle.click();
  await expect(monitoringToggle).toHaveAttribute('aria-pressed', 'true');
  await monitoringToggle.click();

  const enabledRow = page.locator('app-dense-variable-row[data-variable="Engine/engine.enabled"]');
  await enabledRow.getByTestId('dense-switch').click();
  await expect(enabledRow.getByTestId('dense-switch')).toHaveAttribute('aria-checked', 'true');

  const speedRow = page.locator('app-dense-variable-row[data-variable="Engine/engine.speed"]');
  await speedRow.getByTestId('dense-pin').click();
  await page.getByTestId('workbench-filter-pinned').click();
  await expect(page.locator('app-dense-variable-row')).toHaveCount(1);
  await page.getByTestId('workbench-filter-changed').click();
  await expect(page.locator('app-dense-variable-row').first()).toBeVisible();
  await page.getByTestId('workbench-filter-all').click();

  for (const viewport of VIEWPORTS.filter((v) => [360, 1200].includes(v.width))) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  }
});

test('504 write-timeout shows error once without retrying and restores control state', async ({
  page,
}) => {
  await startRun(page, target, 'forever.yaml');
  await openVariables(page, target);
  await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine', 'Dashboard']);

  let writes = 0;
  await page.route('**/api/write', async (route) => {
    writes += 1;
    await route.fulfill({
      status: 504,
      contentType: 'application/json',
      body: JSON.stringify({
        error: {
          code: 'write-timeout',
          message: 'the control server did not answer the write in time',
          detail: null,
        },
      }),
    });
  });
  const enabled = widget(page, 'Engine', 'engine.enabled');
  await enabled.getByRole('switch', { name: 'engine.enabled' }).click();
  await expect(enabled.getByTestId('widget-error')).toContainText('答えが来ませんでした');
  await expect(enabled.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await page.unroute('**/api/write');
  expect(writes).toBe(1);
});

test('started paused: parameter write before step 0 and inactive availability dimming without blocking writes', async ({
  page,
}) => {
  await startRun(page, target, 'forever.yaml', true);
  await openVariables(page, target);
  await expect(page.getByTestId('variables-notice')).toContainText(
    '最初のステップの前で止まっています',
  );

  // Before first step: availability is unknown for reported vars and active for unreported vars
  const demand = widget(page, 'Engine', 'engine.demand');
  const speed = widget(page, 'Engine', 'engine.speed');
  await expect(demand).toHaveAttribute('data-availability', 'unknown');
  await expect(speed).toHaveAttribute('data-availability', 'unknown');
  await expect(widget(page, 'Engine', 'engine.enabled')).toHaveAttribute(
    'data-availability',
    'active',
  );
  await expect(demand.locator('.unused')).toHaveCount(0);

  // Parameter select: closed ArrowDown does not write; opening and selecting stages write for step 0
  const mode = widget(page, 'Engine', 'engine.mode');
  const written: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/write')) written.push(r.postData() ?? '');
  });
  await mode.getByRole('combobox', { name: 'engine.mode' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(mode.getByTestId('widget-write')).toHaveText('');
  expect(written).toEqual([]);
  await mode.getByRole('combobox', { name: 'engine.mode' }).click();
  await page.getByRole('option', { name: 'on', exact: true }).click();
  await expect(mode.getByTestId('widget-write')).toHaveText(/受け付けました/);

  // Resume: parameter applies at step 0, then locks; inactive demand dims body (opacity 0.6) but stays writable
  await mode.scrollIntoViewIfNeeded();
  await timeCommand(page, target, 'resume');
  await expect(mode.getByTestId('widget-write')).toHaveText(/0\.000 s のステップで反映しました/);
  await expect(mode.getByTestId('widget-why')).toHaveText(
    'パラメーターは、止めて始めた実行の最初のステップの前だけ書けます',
  );

  await expect(demand).toHaveAttribute('data-availability', 'inactive');
  await expect(speed).toHaveAttribute('data-availability', 'active');
  await expect(demand.locator('.unused')).toHaveAttribute('title', 'この ECU はいま使っていません');
  await expect(demand.locator('.body')).toHaveCSS('opacity', '0.6');
  await expect(demand).toHaveCSS('opacity', '1');
  const slider = demand.getByRole('slider', { name: 'engine.demand' });
  await expect(slider).toBeEnabled();
  await slider.focus();
  await page.keyboard.press('End');
  await expect(demand.getByTestId('widget-write')).toHaveText(/反映しました/);
  await expect(widgetValue(page, 'Engine', 'engine.demand')).toHaveText('100.00 %');
});

test('started paused with a control server: Run page waits before step 0 and resumes to completion', async ({
  page,
}) => {
  await page.goto(server.url);
  await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
  await choose(page, 'simulation.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('100');
  await page.getByTestId('start-paused').getByRole('checkbox').check();
  const request = page.waitForRequest((r) => r.url().endsWith('/api/run') && r.method() === 'POST');
  const session = await start(page);
  const runBody = (await request).postDataJSON() as Record<string, unknown>;
  expect(runBody).toMatchObject({
    stop_at_ms: 100,
    start_paused: true,
  });
  expect(runBody['speed']).toBeUndefined();

  await expect
    .poll(
      async () => {
        const response = await page.request.get(new URL('api/session', server.url).href, {
          headers: { Authorization: `Bearer ${server.token}` },
        });
        const summary = (await response.json()) as {
          session: { phase: string; time: unknown; variables: { state: string } };
        };
        return [summary.session.phase, summary.session.time, summary.session.variables.state];
      },
      { timeout: RUN_TIMEOUT },
    )
    .toEqual(['waiting', null, 'ready']);

  await expect(page.getByTestId('resume')).not.toHaveAttribute('aria-disabled', 'true', {
    timeout: RUN_TIMEOUT,
  });
  await expect(page.getByTestId('pause')).toHaveAttribute('aria-disabled', 'true');
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/time'));
  await page.getByTestId('resume').click();
  expect((await sent).postDataJSON()).toEqual({
    command: 'resume',
    wait: true,
    wait_timeout_ms: 5000,
    run_id: session,
    instance: expect.any(String),
  });
  await expect(result(page, session).getByTestId('result')).toContainText('成功', {
    timeout: RUN_TIMEOUT,
  });
});

test('custom panel frame warns on misspelled variables once run catalog is ready and clears after fix + Reload', async ({
  page,
}) => {
  let fixedTypo = false;
  await page.route('**/api/dashboard*', async (route) => {
    const url = new URL(route.request().url());
    const file = url.searchParams.get('file') ?? 'forever.yaml';
    const panelVars = fixedTypo
      ? [{ peer: 'Engine', name: 'engine.speed' }]
      : [
          { peer: 'Engine', name: 'engine.spee' },
          { peer: 'Engine', name: 'engine.speed' },
        ];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        file,
        path: 'forever.dashboard.yaml',
        found: true,
        errors: [],
        dashboard: {
          title: 'Panel Diagnostics',
          panels: [
            {
              module: 'panels/diag-gauge.js',
              url: 'panels/test-key/panels/diag-gauge.js',
            },
          ],
          sections: [
            {
              title: 'Custom Diagnostics',
              collapsed: false,
              items: [
                {
                  panel: 'diag-gauge',
                  label: 'Engine Gauge (panel)',
                  options: { max: 4000 },
                  variables: panelVars,
                },
              ],
            },
          ],
        },
      }),
    });
  });
  await page.route('**/panels/test-key/panels/diag-gauge.js*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        if (!customElements.get('diag-gauge')) {
          customElements.define('diag-gauge', class extends HTMLElement {
            connectedCallback() {
              const names = (this.variables || []).map((v) => v.peer + '.' + v.name).join(', ');
              this.textContent = 'Panel mounted: ' + names;
            }
          });
        }
      `,
    });
  });

  // 1. Before run starts: no false warning on the panel frame
  await openVariables(page, target);
  await startRun(page, target, 'forever.yaml');

  const panel = page.locator('[data-panel="diag-gauge"]');
  await expect(panel).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(panel.getByTestId('panel-problem')).toHaveCount(0);

  // 2. Once run variables are finalized (ready), panel frame shows the full misspelled variable name
  const warning = panel.getByTestId('panel-missing-variables');
  await expect(warning).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(warning).toContainText('Engine.engine.spee');
  await expect(warning).not.toContainText('Engine.engine.speed');

  const shotPath = process.env['VEHICLE_SIL_PANEL_TYPO_SHOT'];
  if (shotPath) {
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  // 3. Fix the typo in the dashboard spec and click Reload -> warning disappears
  fixedTypo = true;
  await page.getByTestId('dashboard-reload').click();
  await expect(warning).toHaveCount(0, { timeout: RUN_TIMEOUT });
  await expect(panel).toContainText('Engine.engine.speed');
});
