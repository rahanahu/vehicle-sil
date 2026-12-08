// Wave 4 (PR 10) operational resilience E2E tests:
// 1. Global crash alert strip + inline stderr tail persisting across routes
// 2. Direct Force stop (強制停止) from /variables without navigating back to /run
// 3. Explicit 1x real-time lock badge in app-control-bar
// 4. 1-click "Disconnect external monitor & Start" chaining /api/can-monitor/stop -> /api/run
// 5. Pre-run Step-0 role: parameter staging on /variables & app-control-bar -> automatic Step-0 application on Start
import { WebSocketRoute, expect, test } from './support/gui-test';
import { CONFIGS, REPLAY_LAUNCHER, GuiServer, launchGuiServer } from './support/gui-server';
import { findLayoutProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  WORDS,
  choose,
  openAdvancedOptions,
  openRun,
  press,
  result,
  selectRunTab,
  start,
  stopButton,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';
import { startRun, stopRun, Target, widget } from './support/variables-page';

test.describe('operational resilience on shared GUI server', () => {
  test.beforeEach(async ({ page }) => {
    await openRun(page, 'ja');
    await stopIfRunning(page, 'ja');
  });

  test.afterEach(async ({ page }) => {
    await stopOnServer(page).catch(() => undefined);
  });

  test('shows global crash alert strip with inline stderr tail across routes without CLI wording', async ({
    page,
  }) => {
    await choose(page, 'launcher-crash.yaml');
    await start(page);

    // Navigate away from /run to /variables: alert strip must persist in app-control-bar
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();

    const alert = page.getByTestId('global-crash-alert');
    await expect(alert).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('crash-alert-summary')).toContainText('異常終了');
    await expect(alert).not.toContainText('the lines [');

    // Expand inline stderr tail directly from /variables
    const toggle = page.getByTestId('crash-alert-toggle');
    await expect(toggle).toBeVisible();
    await toggle.click();
    const tail = page.getByTestId('crash-alert-tail');
    await expect(tail).toBeVisible();
    await expect(tail).toContainText('dying on purpose');

    // Persist across /can as well, then dismiss cleanly
    await page.getByTestId('nav').getByRole('link', { name: 'CAN' }).click();
    await expect(alert).toBeVisible();
    await page.getByTestId('crash-alert-dismiss').click();
    await expect(alert).toHaveCount(0);
  });

  test('exposes direct Force stop (強制停止) in app-control-bar on /variables without navigating back to /run', async ({
    page,
  }) => {
    await choose(page, 'ignore-stop.yaml');
    await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });

    // Switch to /variables before stopping
    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();

    await press(stopButton(page));
    const force = page.getByTestId('force-stop');
    await expect(force).toBeVisible();
    await expect(force).toContainText('強制停止');

    await press(force);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('強制停止しますか');
    const forcedReq = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
    await page.getByTestId('force-stop-confirm').click();
    expect((await forcedReq).postDataJSON()).toMatchObject({ force: true });

    await expect(force).toHaveCount(0);
    await expect(page.getByTestId('outcome')).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  });

  test('chains 1-click Disconnect external monitor & Start cleanly without double-starting', async ({
    page,
  }) => {
    let wsRoute: WebSocketRoute | undefined;
    let serverInstance = 'test-instance';
    let lastStreamSeq = 1;
    let stopMonitorCalls = 0;
    let startRunCalls = 0;

    await page.routeWebSocket(/\/ws$/, (ws) => {
      wsRoute = ws;
      const server = ws.connectToServer();
      server.onMessage((msg) => {
        if (typeof msg === 'string') {
          try {
            const parsed = JSON.parse(msg) as Record<string, unknown>;
            if (typeof parsed['stream_seq'] === 'number') {
              lastStreamSeq = Math.max(lastStreamSeq, parsed['stream_seq']);
            }
            if (parsed['type'] === 'hello') {
              if (typeof parsed['instance'] === 'string') {
                serverInstance = parsed['instance'];
              }
              if (stopMonitorCalls === 0) {
                const allowed = (parsed['allowed'] ?? {}) as Record<string, unknown>;
                const blockedAllowed = {
                  ...allowed,
                  start: {
                    ok: false,
                    reason: 'already-running',
                    message:
                      'an external CAN monitor is active: disconnect it before starting a simulation',
                  },
                };
                const session =
                  parsed['session'] && typeof parsed['session'] === 'object'
                    ? { ...(parsed['session'] as Record<string, unknown>), allowed: blockedAllowed }
                    : parsed['session'];
                ws.send(
                  JSON.stringify({
                    ...parsed,
                    allowed: blockedAllowed,
                    session,
                  }),
                );
                return;
              }
            }
          } catch {
            // pass through non-JSON frames
          }
        }
        ws.send(msg);
      });
      ws.onMessage((msg) => server.send(msg));
    });

    await page.route('**/api/can-monitor/stop', async (route) => {
      stopMonitorCalls++;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ instance: serverInstance, monitor: null }),
      });
      wsRoute?.send(
        JSON.stringify({
          type: 'allowed',
          stream_seq: lastStreamSeq,
          run_id: null,
          allowed: {
            start: { ok: true, reason: null, message: null },
            stop: { ok: false, reason: 'not-running', message: 'not running' },
            force: { ok: false, reason: 'not-running', message: 'not running' },
            save: { ok: true, reason: null, message: null, caution: null },
          },
        }),
      );
    });

    await page.route('**/api/run', async (route) => {
      if (route.request().method() === 'POST') {
        startRunCalls++;
      }
      await route.continue();
    });

    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
    await choose(page, 'simulation.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('1000');

    const headerBtn = page.getByTestId('disconnect-monitor-and-start');
    const runBtn = page.getByTestId('run-disconnect-monitor-and-start');
    await expect(headerBtn).toBeVisible();
    await expect(headerBtn).toContainText('外部モニターを切断して開始');
    await expect(runBtn).toBeVisible();

    const runStarted = page.waitForResponse(
      (res) => res.url().endsWith('/api/run') && res.request().method() === 'POST',
    );
    await headerBtn.click();
    const res = await runStarted;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { run_id: string };
    expect(stopMonitorCalls).toBe(1);
    expect(startRunCalls).toBe(1);
    await expect(result(page, body.run_id)).toBeVisible({ timeout: RUN_TIMEOUT });
  });
});

test('shows explicit 1x real-time lock badge in app-control-bar when external connection locks real time', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
  const server: GuiServer = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: { REPLAY_TICK_MS: '250' },
    port: 0,
  });
  try {
    await page.goto(server.url);
    await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
    await choose(page, 'connect.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('1000');

    const select = page.getByTestId('connect-ETH_EXT').locator('select');
    await select.focus();
    await select.press('ArrowDown');
    await expect(select.locator('option[value="fake0"]')).toHaveCount(1);
    await select.selectOption('fake0');

    const lockBadge = page.getByTestId('header-realtime-lock');
    await expect(lockBadge).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(lockBadge).toContainText('1x 実時間固定');
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);

    await start(page);
    await expect(lockBadge).toBeVisible();
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  } finally {
    await stopRun(page, { base: new URL('/', server.url).href, token: server.token });
    await page.close();
    await server.stop();
  }
});

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,scenario,time-commands,control-links,control-server';

test('stages Step-0 role: parameter on /variables and applies it automatically when starting from app-control-bar', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
  const server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: {
      REPLAY_TICK_MS: '20',
      REPLAY_FEATURES: CONTROL_FEATURES,
      REPLAY_VARIABLES: 'more',
    },
    port: 0,
  });
  const target: Target = { base: new URL('/', server.url).href, token: server.token };
  try {
    // Run briefly and stop so /variables has ended-run metadata including role: parameter (engine.mode)
    await startRun(page, target, 'forever.yaml');
    await page.goto(`${target.base}variables#token=${target.token}`);
    await expect(widget(page, 'Engine', 'engine.mode')).toBeVisible({ timeout: RUN_TIMEOUT });
    await stopRun(page, target);
    await expect(page.getByTestId('variables-notice')).toContainText('実行は終わりました', {
      timeout: RUN_TIMEOUT,
    });

    // Non-parameter input is disabled when ended; role: parameter is editable for Step-0 staging
    await expect(widget(page, 'Engine', 'engine.enabled').getByRole('switch')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    const mode = widget(page, 'Engine', 'engine.mode');
    const modeSelect = mode.getByTestId('widget-control');
    await expect(modeSelect).not.toHaveAttribute('aria-disabled', 'true');

    await modeSelect.click();
    await page.getByRole('option', { name: 'on' }).click();

    await expect(mode.getByTestId('widget-staged')).toBeVisible();
    await expect(page.getByTestId('variables-staged-count')).toContainText('Step-0 予約済み: 1 件');
    await expect(page.getByTestId('header-staged-count')).toContainText('Step-0: 1 件');

    // Start directly from app-control-bar on /variables: Front.run.start() auto-pauses, writes engine.mode=1, and resumes
    const runReqPromise = page.waitForRequest(
      (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
    );
    const writeReqPromise = page.waitForRequest(
      (r) => r.url().endsWith('/api/write') && r.method() === 'POST',
    );
    const resumeReqPromise = page.waitForRequest(
      (r) =>
        r.url().endsWith('/api/time') &&
        r.method() === 'POST' &&
        (r.postDataJSON() as { command?: string } | null)?.command === 'resume',
    );

    await press(page.getByTestId('start'));

    expect((await runReqPromise).postDataJSON()).toMatchObject({
      file: 'forever.yaml',
      start_paused: true,
    });
    expect((await writeReqPromise).postDataJSON()).toMatchObject({
      writes: { Engine: { 'engine.mode': 1 } },
    });
    await resumeReqPromise;

    await stopRun(page, target);
    await expect(page.getByTestId('variables-staged-clear')).toBeVisible({ timeout: RUN_TIMEOUT });
    await page.getByTestId('variables-staged-clear').click();
    await expect(page.getByTestId('variables-staged-count')).toHaveCount(0);
    await expect(page.getByTestId('header-staged-params')).toHaveCount(0);
  } finally {
    await stopRun(page, target).catch(() => undefined);
    await page.close();
    await server.stop();
  }
});
