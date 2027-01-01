// Operational resilience E2E tests:
// 1. Global crash alert strip + inline stderr tail persisting across routes
// 2. Direct Force stop (強制停止) from /variables without navigating back to /run
// 3. 1-click "Disconnect external monitor & Start" chaining /api/can-monitor/stop -> /api/run
// 4. Pre-run Step-0 role: parameter staging on /variables & app-control-bar -> auto-apply on Start & scenario conflict refusal
// (external time-policy badge is verified alongside external connection in e2e/connect.spec.ts.)
import { WebSocketRoute, expect, test } from './support/gui-test';
import { CONFIGS, REPLAY_LAUNCHER, GuiServer, launchGuiServer } from './support/gui-server';
import {
  RUN_TIMEOUT,
  WORDS,
  choose,
  inSync,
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

    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();

    const alert = page.getByTestId('global-crash-alert');
    await expect(alert).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('crash-alert-summary')).toContainText('異常終了');
    await expect(alert).not.toContainText('the lines [');
    await expect(page.getByTestId('crash-alert-preview')).toContainText('dying on purpose');

    await page.getByTestId('crash-alert-toggle').click();
    await expect(page.getByTestId('crash-alert-tail')).toContainText('dying on purpose');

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

    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();

    await press(stopButton(page));
    const force = page.getByTestId('force-stop');
    await expect(force).toContainText('強制停止');

    await press(force);
    await expect(page.getByRole('dialog')).toContainText('強制停止しますか');
    const forcedReq = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
    await page.getByTestId('force-stop-confirm').click();
    expect((await forcedReq).postDataJSON()).toMatchObject({ force: true });

    await expect(force).toHaveCount(0);
    await expect(page.getByTestId('outcome')).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  });
});

test.describe('operational resilience with WS route before initial load', () => {
  test.afterEach(async ({ page }) => {
    await stopOnServer(page).catch(() => undefined);
  });

  test('chains 1-click Disconnect external monitor & Start cleanly without double-starting', async ({
    page,
  }) => {
    let wsRoute: WebSocketRoute | undefined;
    let serverInstance = 'test-instance';
    let lastStreamSeq = 1;
    let injectedFrames = 0;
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
              const shifted = parsed['stream_seq'] + injectedFrames;
              parsed['stream_seq'] = shifted;
              lastStreamSeq = Math.max(lastStreamSeq, shifted);
            }
            if (parsed['type'] === 'hello') {
              if (typeof parsed['instance'] === 'string') serverInstance = parsed['instance'];
              if (stopMonitorCalls === 0) {
                const allowed = (parsed['allowed'] ?? {}) as Record<string, unknown>;
                const blockedAllowed = {
                  ...allowed,
                  start: {
                    ok: false,
                    reason: 'can-monitor-active',
                    message:
                      'an external CAN monitor is active: disconnect it before starting a simulation',
                  },
                };
                const session =
                  parsed['session'] && typeof parsed['session'] === 'object'
                    ? { ...(parsed['session'] as Record<string, unknown>), allowed: blockedAllowed }
                    : parsed['session'];
                ws.send(JSON.stringify({ ...parsed, allowed: blockedAllowed, session }));
                return;
              }
            }
            if (injectedFrames > 0) {
              ws.send(JSON.stringify(parsed));
              return;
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
      injectedFrames++;
      lastStreamSeq++;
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
      if (route.request().method() === 'POST') startRunCalls++;
      await route.continue();
    });

    await openRun(page, 'ja');
    await inSync(page, 'ja');
    await choose(page, 'simulation.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('100');

    const headerBtn = page.getByTestId('disconnect-monitor-and-start');
    await expect(headerBtn).toContainText('外部モニターを切断して開始');
    await expect(page.getByTestId('run-disconnect-monitor-and-start')).toBeVisible();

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

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,scenario,time-commands,control-links,control-server,initial-control-v1';

test.describe('Step-0 parameter staging (shared control server)', () => {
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
      },
      port: 0,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target).catch(() => undefined);
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('refuses scenario + staged Step-0 parameter locally off /run with visible alert and 1-click clear', async ({
    page,
  }) => {
    // Runs first on the fresh server so /variables populates role: parameter metadata from pre-run /api/check.
    let runPostCalls = 0;
    await page.route('**/api/run', async (route) => {
      if (route.request().method() === 'POST') runPostCalls++;
      await route.continue();
    });

    await page.goto(server.url);
    await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
    await choose(page, 'forever.yaml');
    await page.getByTestId('scenario-select').click();
    await page.getByRole('option', { name: /throttle/ }).click();
    await expect(page.getByTestId('check-scenario')).toContainText('throttle.yaml', {
      timeout: RUN_TIMEOUT,
    });

    await page.getByTestId('nav').getByRole('link', { name: '変数' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();
    const mode = widget(page, 'Engine', 'engine.mode');
    await expect(mode).toBeVisible({ timeout: RUN_TIMEOUT });
    await mode.getByTestId('widget-control').click();
    await page.getByRole('option', { name: 'on' }).click();
    await expect(page.getByTestId('header-staged-count')).toContainText('Step-0: 1 件');

    runPostCalls = 0;
    await press(page.getByTestId('start'));

    const actionErr = page.getByTestId('header-action-error');
    await expect(actionErr).toContainText('Step-0 予約済みパラメーターを併用できません');
    expect(runPostCalls).toBe(0);

    await page.getByTestId('header-action-error-clear-staged').click();
    await expect(page.getByTestId('header-staged-params')).toHaveCount(0);
    await expect(actionErr).toHaveCount(0);
  });

  test('stages Step-0 role: parameter on /variables and applies it automatically when starting from app-control-bar', async ({
    page,
  }) => {
    await startRun(page, target, 'forever.yaml');
    await page.goto(`${target.base}variables#token=${target.token}`);
    await expect(widget(page, 'Engine', 'engine.mode')).toBeVisible({ timeout: RUN_TIMEOUT });
    await stopRun(page, target);
    await expect(page.getByTestId('variables-notice')).toContainText('実行は終わりました', {
      timeout: RUN_TIMEOUT,
    });

    await expect(widget(page, 'Engine', 'engine.enabled').getByRole('switch')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    const mode = widget(page, 'Engine', 'engine.mode');
    await mode.getByTestId('widget-control').click();
    await page.getByRole('option', { name: 'on' }).click();

    await expect(mode.getByTestId('widget-staged')).toBeVisible();
    await expect(page.getByTestId('variables-staged-count')).toContainText('Step-0 予約済み: 1 件');
    await expect(page.getByTestId('header-staged-count')).toContainText('Step-0: 1 件');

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
    await page.getByTestId('variables-staged-clear').click();
    await expect(page.getByTestId('variables-staged-count')).toHaveCount(0);
    await expect(page.getByTestId('header-staged-params')).toHaveCount(0);
  });
});
