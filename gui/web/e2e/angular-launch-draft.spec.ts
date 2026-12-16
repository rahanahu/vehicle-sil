// Real Chromium + built Angular GUI + Python GUI Server + stub_launcher.py E2E regressions
// for PR 5c (LaunchDraft & SpeedPreference migration in the Angular GUI: D4, D6, D7).
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPLAY_LAUNCHER, GuiServer, copyConfigsRoot, launchGuiServer } from './support/gui-server';
import {
  RUN_TIMEOUT,
  inSync,
  openAdvancedOptions,
  press,
  result,
  selectOption,
  startButton,
  stopButton,
} from './support/run-page';
import { scaled } from './support/timeouts';
import { Target, stopRun } from './support/variables-page';

const FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,time-commands,control-links,scenario,' +
  'control-server,scenario-control,scenario-end-ms,scenario-handover,scenario-cases,scenario-templates,record-after-fail';

const TYPED_SCENARIO_YAML = [
  'vehicle_sil_scenario: 2',
  'name: launch draft e2e',
  'parameters:',
  '  throttle:',
  '    type: integer',
  '    default: 40',
  'cases:',
  '  normal:',
  '    params:',
  '      throttle: 55',
  '  fast:',
  '    params:',
  '      throttle: 85',
  'steps:',
  '  - at_ms: 0',
  '    set: { Engine.engine.demand: 50 }',
  '',
].join('\n');

test.describe('Angular GUI LaunchDraft & SpeedPreference (D4/D6/D7)', () => {
  test.describe.configure({ mode: 'serial' });

  let root: string;
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    test.skip(test.info().project.name !== 'static', 'only with the built screen');
    root = copyConfigsRoot('vehicle-sil-angular-draft-');
    writeFileSync(join(root, 'scenarios', 'cases_typed.yaml'), TYPED_SCENARIO_YAML, 'utf8');
    server = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root,
      env: { REPLAY_TICK_MS: '10', REPLAY_FEATURES: FEATURES },
      port: 0,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target).catch(() => undefined);
  });

  test.afterAll(async () => {
    await server?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function openRunOnServer(page: Page): Promise<void> {
    await page.goto(`${target.base}#token=${target.token}`);
    await expect(page.getByRole('heading', { level: 1, name: '実行' })).toBeVisible();
    await inSync(page, 'ja');
  }

  test('D4 selector mode: refuses Start with 0 POST /api/run on truncated unconfirmed and config load error, then recovers on refresh', async ({
    page,
  }) => {
    let runPosts = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/run') && req.method() === 'POST') runPosts++;
    });

    // 1) Truncated api/configs without the default file -> unconfirmed refusal
    let mode: 'truncated' | 'error' | 'real' = 'truncated';
    await page.route('**/api/configs', async (route) => {
      if (mode === 'truncated') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            root,
            files: [
              {
                path: 'other-only.yaml',
                modified: '2026-01-01T00:00:00Z',
                size: 100,
                simulation: true,
              },
            ],
            truncated: true,
          }),
        });
        return;
      }
      if (mode === 'error') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'internal', message: 'disk busy', detail: null },
          }),
        });
        return;
      }
      await route.continue();
    });

    await openRunOnServer(page);
    await expect(page.getByTestId('configs-truncated')).toBeVisible();
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
    await startButton(page).click({ force: true });
    expect(runPosts).toBe(0);

    // 2) api/configs error -> refuses Start with explicit configs-error banner and 0 POST /api/run
    mode = 'error';
    await page.getByTestId('refresh-lists').click();
    await expect(page.getByTestId('configs-error')).toBeVisible();
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
    await startButton(page).click({ force: true });
    expect(runPosts).toBe(0);

    // 3) Recover via explicit refresh-lists + explicit reset-default-config (D4 never silently auto-selects after truncated load)
    mode = 'real';
    await page.getByTestId('refresh-lists').click();
    await expect(page.getByTestId('configs-error')).toBeHidden();
    await expect(page.getByTestId('reset-default-config')).toBeVisible();
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');

    const checkDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await page.getByTestId('reset-default-config').click();
    await checkDone;
    await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: scaled(10_000),
    });
    expect(runPosts).toBe(0);
  });

  test('D6 Free-Run: enables start-paused, strips scenario fields on start, preserves scenario across Free-Run start/stop, and restores on toggle OFF', async ({
    page,
  }) => {
    await openRunOnServer(page);

    // Choose scenario + case
    const scenCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await selectOption(page, page.getByTestId('scenario-select'), /cases_typed\.yaml/);
    await scenCheck;

    const caseCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await selectOption(page, page.getByTestId('case-select'), /normal/);
    await caseCheck;

    // Pre-fix bug (a): start-paused is disabled while scenario is active, MUST enable when Free-Run is ON
    await openAdvancedOptions(page);
    const startPausedCheckbox = page.getByTestId('start-paused').locator('input[type="checkbox"]');
    await expect(startPausedCheckbox).toBeDisabled();

    const freeRunCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await page.getByTestId('header-freerun').click();
    await freeRunCheck;
    await expect(page.getByTestId('header-freerun')).toHaveAttribute('aria-pressed', 'true');
    await expect(startPausedCheckbox).toBeEnabled();

    // Start paused in Free-Run -> verify canonical free-run POST /api/run (no scenario/case/params)
    const pausedCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await page.getByTestId('start-paused').click();
    await pausedCheck;

    const freeRunReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/run') && req.method() === 'POST',
    );
    await press(startButton(page));
    const freeRunBody = (await freeRunReq).postDataJSON() as Record<string, unknown>;
    expect(freeRunBody['scenario']).toBeUndefined();
    expect(freeRunBody['case']).toBeUndefined();
    expect(freeRunBody['params']).toBeUndefined();
    expect(freeRunBody['start_paused']).toBe(true);

    // Wait for run to be active, then stop it
    await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await stopButton(page).click();
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });

    // Pre-fix bug (b): starting & stopping Free-Run MUST NOT wipe the preserved scenario!
    await expect(page.getByTestId('scenario-select')).toContainText('cases_typed.yaml');
    await expect(page.getByTestId('header-freerun')).toHaveAttribute('aria-pressed', 'true');

    // Toggle Free-Run OFF -> restores scenario & case on POST /api/run
    const restoreCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await page.getByTestId('header-freerun').click();
    await restoreCheck;
    await expect(page.getByTestId('header-freerun')).toHaveAttribute('aria-pressed', 'false');
    await expect(startPausedCheckbox).toBeDisabled();

    const scenarioRunReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/run') && req.method() === 'POST',
    );
    const scenarioRunRes = page.waitForResponse(
      (res) => res.url().endsWith('/api/run') && res.request().method() === 'POST',
    );
    await press(startButton(page));
    const scenarioRunBody = (await scenarioRunReq).postDataJSON() as Record<string, unknown>;
    expect(scenarioRunBody['scenario']).toBe('scenarios/cases_typed.yaml');
    expect(scenarioRunBody['case']).toBe('normal');
    expect(scenarioRunBody['start_paused']).toBeUndefined();
    const scenarioStarted = (await (await scenarioRunRes).json()) as { run_id: string };

    // Wait for the specific scenario run result card to appear (not the prior ended Free-Run)
    await expect(result(page, scenarioStarted.run_id)).toBeVisible({ timeout: RUN_TIMEOUT });

    // Regression: invalid record-after-fail-ms text clears cleanly when switching case (no stale 'abc')
    const tailInput = page.getByTestId('record-after-fail-ms');
    await tailInput.fill('abc');
    await tailInput.blur();
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
    const fastCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await selectOption(page, page.getByTestId('case-select'), /fast/);
    await fastCheck;
    await expect(tailInput).toHaveValue('');
    await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: scaled(10_000),
    });
  });

  test('D7 running-edit, deferred check, auto-recheck, preferred speed isolation, and rerun vs start next', async ({
    page,
  }) => {
    await openRunOnServer(page);

    // Start Run A paused so it stays active deterministically while we edit next-run draft
    await openAdvancedOptions(page);
    const pausedCheck = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await page.getByTestId('start-paused').click();
    await pausedCheck;

    await press(startButton(page));
    await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });

    // Track POST /api/check and POST /api/run while Run A is active
    const checkBodiesWhileRunning: unknown[] = [];
    let runPostsWhileRunning = 0;
    const onRequest = (req: { url(): string; method(): string; postDataJSON(): unknown }) => {
      if (req.url().endsWith('/api/check') && req.method() === 'POST') {
        checkBodiesWhileRunning.push(req.postDataJSON());
      }
      if (req.url().endsWith('/api/run') && req.method() === 'POST') {
        runPostsWhileRunning++;
      }
    };
    page.on('request', onRequest);

    // Active speed change goes to POST /api/time and updates SpeedPreference
    const speedCmd = page.waitForRequest(
      (req) => req.url().endsWith('/api/time') && req.method() === 'POST',
    );
    await page.getByTestId('header-speed-2').click();
    expect((await speedCmd).postDataJSON()).toMatchObject({ command: 'speed', value: 2 });

    // Edit next-run draft in RunPage while Run A is active -> shows deferred check notice, 0 /api/run, 0 /api/check
    await selectOption(page, page.getByTestId('scenario-select'), /cases_typed\.yaml/);
    await expect(page.getByTestId('check-deferred-notice')).toBeVisible();
    expect(runPostsWhileRunning).toBe(0);
    expect(checkBodiesWhileRunning).toHaveLength(0);

    // Stop Run A -> LaunchDraft auto-rechecks the latest draft (with 0 auto-start!)
    page.off('request', onRequest);
    let autoRunPosts = 0;
    const onAutoRun = (req: { url(): string; method(): string }) => {
      if (req.url().endsWith('/api/run') && req.method() === 'POST') autoRunPosts++;
    };
    page.on('request', onAutoRun);

    const deferredCheckReq = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/check') &&
        req.method() === 'POST' &&
        (req.postDataJSON() as Record<string, unknown>)?.['scenario'] ===
          'scenarios/cases_typed.yaml',
    );
    const deferredCheckRes = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
    );
    await stopButton(page).click();
    const recheckBody = (await deferredCheckReq).postDataJSON() as Record<string, unknown>;
    await deferredCheckRes;
    expect(recheckBody['scenario']).toBe('scenarios/cases_typed.yaml');
    expect(recheckBody['speed']).toBe(2);
    expect(autoRunPosts).toBe(0);
    await expect(page.getByTestId('check-deferred-notice')).toBeHidden();
    await expect(page.getByTestId('header-speed-2')).toHaveAttribute('aria-pressed', 'true');
    page.off('request', onAutoRun);

    // Simulate another screen starting & ending a scenario run with speed: 'max' -> MUST NOT overwrite SpeedPreference (2)
    const otherStart = await page.request.post(`${target.base}api/run`, {
      headers: {
        Authorization: `Bearer ${target.token}`,
        Origin: new URL(target.base).origin,
      },
      data: {
        file: recheckBody['file'],
        disable: [],
        scenario: 'scenarios/cases_typed.yaml',
        case: 'normal',
        speed: 'max',
      },
    });
    expect(otherStart.status(), await otherStart.text()).toBe(200);
    const otherStarted = (await otherStart.json()) as { run_id: string };
    await expect(result(page, otherStarted.run_id)).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('scenario-rerun')).toBeVisible({ timeout: RUN_TIMEOUT });
    // Preferred speed stays 2 (never overwritten by other screen's 'max')
    await expect(page.getByTestId('header-speed-2')).toHaveAttribute('aria-pressed', 'true');

    // Rerun same sends target run's speed ('max'), NOT preferredSpeed (2), and preserves preferredSpeed (2) after end
    const rerunReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/run') && req.method() === 'POST',
    );
    const rerunRes = page.waitForResponse(
      (res) => res.url().endsWith('/api/run') && res.request().method() === 'POST',
    );
    await page.getByTestId('scenario-rerun').click();
    const rerunBody = (await rerunReq).postDataJSON() as Record<string, unknown>;
    expect(rerunBody['scenario']).toBe('scenarios/cases_typed.yaml');
    expect(rerunBody['speed']).toBe('max');
    expect((rerunBody['if_current'] as { run_id?: string })?.run_id).toBe(otherStarted.run_id);
    const rerunStarted = (await (await rerunRes).json()) as { run_id: string };

    await expect(result(page, rerunStarted.run_id)).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('header-speed-2')).toHaveAttribute('aria-pressed', 'true');
  });

  test('D7 monitor disconnect: mutating draft while awaiting stopCanMonitor aborts with 0 POST /api/run', async ({
    page,
  }) => {
    let wsRoute: WebSocketRoute | null = null;
    let lastStreamSeq = 0;
    let serverInstance = '';
    let stopMonitorCalls = 0;
    let startRunCalls = 0;

    let releaseStopMonitor!: () => void;
    const stopMonitorReached = new Promise<void>((resolve) => {
      const gate = new Promise<void>((release) => {
        releaseStopMonitor = release;
      });
      void page.route('**/api/can-monitor/stop', async (route) => {
        stopMonitorCalls++;
        resolve();
        await gate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ instance: serverInstance, monitor: null }),
        });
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
    });

    await page.routeWebSocket(/\/ws/, (ws) => {
      wsRoute = ws;
      const serverWs = ws.connectToServer();
      serverWs.onMessage((msg) => {
        if (typeof msg === 'string') {
          try {
            const parsed = JSON.parse(msg) as Record<string, unknown>;
            if (typeof parsed['stream_seq'] === 'number') {
              lastStreamSeq = Math.max(lastStreamSeq, parsed['stream_seq']);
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
            if (parsed['type'] === 'allowed' && stopMonitorCalls === 0) {
              const allowed = (parsed['allowed'] ?? {}) as Record<string, unknown>;
              parsed['allowed'] = {
                ...allowed,
                start: {
                  ok: false,
                  reason: 'can-monitor-active',
                  message:
                    'an external CAN monitor is active: disconnect it before starting a simulation',
                },
              };
              ws.send(JSON.stringify(parsed));
              return;
            }
          } catch {
            // pass through non-JSON frames
          }
        }
        ws.send(msg);
      });
      ws.onMessage((msg) => serverWs.send(msg));
    });

    page.on('request', (req) => {
      if (req.url().endsWith('/api/run') && req.method() === 'POST') startRunCalls++;
    });

    await openRunOnServer(page);
    const disconnectBtn = page.getByTestId('disconnect-monitor-and-start');
    await expect(disconnectBtn).toBeVisible();

    // Start disconnect-and-start, wait until /api/can-monitor/stop is in-flight
    await disconnectBtn.click();
    await stopMonitorReached;

    // Mutate draft while awaiting monitor stop -> LaunchDraft MUST abort start with 0 POST /api/run
    await selectOption(page, page.getByTestId('scenario-select'), /cases_typed\.yaml/);
    releaseStopMonitor();

    await expect(page.getByTestId('run-disconnect-monitor-error')).toBeVisible();
    await expect(page.getByTestId('run-disconnect-monitor-error')).toContainText('開始条件が変更');
    expect(stopMonitorCalls).toBe(1);
    expect(startRunCalls).toBe(0);
  });
});
