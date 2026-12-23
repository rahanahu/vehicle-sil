// 実行画面のブラウザ固有 E2E 試験（本物の GUI サーバー + stub_launcher.py）。
// 停止時刻バリデーション・ジッター表示・Control Link 異常文言などの表示分岐は gui/web/src/app/run/*.spec.ts で担保する。
import { Locator, Page, WebSocketRoute, expect, test } from './support/gui-test';
import { VIEWPORTS, runViewportProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  ServerSession,
  WORDS,
  choose,
  chosenFile,
  inSync,
  openAdvancedOptions,
  openRun,
  press,
  protocolExample,
  languageOf,
  result,
  selectOption,
  selectRunTab,
  serverSession,
  start,
  startButton,
  stopButton,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';
import { scaled } from './support/timeouts';
import { guiToken } from './support/gui-server';

test.describe.configure({ mode: 'parallel' });

const pauseButton = (page: Page) => page.getByTestId('pause');
const resumeButton = (page: Page) => page.getByTestId('resume');

async function command(page: Page, button: Locator, body: object): Promise<void> {
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/time'));
  await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  await button.click();
  expect((await sent).postDataJSON()).toEqual({
    ...body,
    wait: true,
    wait_timeout_ms: 5000,
    run_id: expect.any(String),
    instance: expect.any(String),
  });
}

async function serverInstance(page: Page): Promise<string> {
  const response = await page.request.get('api/app', {
    headers: { Authorization: `Bearer ${guiToken()}` },
  });
  expect(response.status()).toBe(200);
  const { instance } = (await response.json()) as { instance: string };
  expect(instance).toBeTruthy();
  return instance;
}

function recordActions(page: Page): string[] {
  const actions: string[] = [];
  page.on('request', (r) => {
    const match = /\/api\/(run|stop|stop-session)$/.exec(r.url());
    if (match) actions.push(match[1]);
  });
  return actions;
}

function recordStops(page: Page): { endpoint: string; body: unknown }[] {
  const stops: { endpoint: string; body: unknown }[] = [];
  page.on('request', (r) => {
    const match = /\/api\/(stop|stop-session)$/.exec(r.url());
    if (match) stops.push({ endpoint: match[1], body: r.postDataJSON() });
  });
  return stops;
}

async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('the element is not visible');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function holdNextTime(page: Page) {
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => (markSent = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    '**/api/time',
    async (route) => {
      markSent();
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  return { sent, release };
}

async function buttonColors(locator: Locator): Promise<{ backgroundColor: string; color: string }> {
  return locator.evaluate(async (el) => {
    // Wait for any 0.01ms reduced-motion CSS transition triggered by hover state changes to settle.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
    const s = getComputedStyle(el);
    return { backgroundColor: s.backgroundColor, color: s.color };
  });
}

async function holdNextRun(page: Page) {
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => (markSent = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    '**/api/run',
    async (route) => {
      markSent();
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  return { sent, release };
}

test.describe('run screen', () => {
  test.beforeEach(async ({ page, locale }) => {
    await openRun(page, languageOf(locale));
    await stopIfRunning(page, languageOf(locale));
  });

  test('a run that passes: phases, participants, logs and the result', async ({ page }) => {
    await choose(page, 'simulation.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('100');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toContainText('通った');
    for (const name of ['Engine', 'Dashboard', 'Logger']) {
      await expect(page.getByTestId(`check-participant-${name}`)).toBeVisible();
    }
    const session = await start(page);
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(result(page, session).getByTestId('result')).toContainText('成功');
    await expect(page.getByTestId('outcome')).toContainText('成功');
    await expect(
      page.getByRole('list', { name: '段階' }).locator('[aria-current="step"]'),
    ).toHaveText(/終了/);
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('status-Engine')).toContainText('終了した');
    await expect(page.getByTestId('sim-time')).toHaveText(/^\d+\.\d{3} s$/);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible();
    await expect(startButton(page)).toHaveText(/開始/);
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
  });

  test('started paused: step (full-width digits & dblclick guard), resume, pause, speed, and neutral stop', async ({
    page,
  }) => {
    await choose(page, 'forever.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('start-paused').getByRole('checkbox').check();
    const session = await start(page);
    const instance = await serverInstance(page);

    await expect(page.getByTestId('outcome')).toContainText('一時停止中', { timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('time-sim')).toHaveText('0.000 s');
    await expect(pauseButton(page)).toHaveAttribute('aria-disabled', 'true');
    const place = await resumeButton(page).boundingBox();

    const steps: unknown[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/api/time')) steps.push(r.postDataJSON());
    });
    await page.getByTestId('step-ms').fill('２５');
    await page.getByTestId('step').dblclick();
    await expect(page.getByTestId('time-sim')).toHaveText('0.025 s');
    expect(steps).toEqual([
      {
        command: 'step',
        ms: 25,
        wait: true,
        wait_timeout_ms: 5000,
        if_time_epoch: expect.any(Number),
        run_id: session,
        instance,
      },
    ]);

    await command(page, resumeButton(page), { command: 'resume' });
    await expect(page.getByTestId('outcome')).toContainText('実行中');
    await expect
      .poll(async () =>
        Number((await page.getByTestId('time-sim').textContent())?.match(/[\d.]+/)?.[0]),
      )
      .toBeGreaterThan(0.1);

    await command(page, pauseButton(page), { command: 'pause' });
    await expect(page.getByTestId('outcome')).toContainText('一時停止中');
    expect(await resumeButton(page).boundingBox()).toEqual(place);

    const speed1 = page.getByTestId('header-speed-1');
    const speed2 = page.getByTestId('header-speed-2');
    const speed5 = page.getByTestId('header-speed-5');
    const speedReason = page.getByTestId('header-speed-reason');

    await command(page, speed2, { command: 'speed', value: 2 });
    await expect(page.getByTestId('time-speed')).toHaveText('2 倍');
    await expect(speed2).toHaveAttribute('aria-pressed', 'true');
    await expect(speed2).toBeEnabled();

    // Keeping real mouse on the confirmed preset preserves selected colors (not muted hover)
    await page.mouse.move(0, 0);
    await expect.poll(() => speed2.evaluate((el) => el.matches(':hover'))).toBe(false);
    const awaySelected = await buttonColors(speed2);
    const unselected = await buttonColors(speed1);
    expect(awaySelected.backgroundColor).not.toBe(unselected.backgroundColor);
    expect(awaySelected.color).not.toBe(unselected.color);

    // Unselected preset still receives hover styling
    await speed1.hover();
    await expect.poll(() => speed1.evaluate((el) => el.matches(':hover'))).toBe(true);
    const hoveredUnselected = await buttonColors(speed1);
    expect(hoveredUnselected.backgroundColor).not.toBe(unselected.backgroundColor);

    await speed2.hover();
    await expect.poll(() => speed2.evaluate((el) => el.matches(':hover'))).toBe(true);
    const hoveredSelected = await buttonColors(speed2);
    await expect(speed2).toHaveAttribute('aria-pressed', 'true');
    expect(hoveredSelected).toEqual(awaySelected);
    expect(hoveredSelected.backgroundColor).not.toBe(hoveredUnselected.backgroundColor);
    await page.mouse.move(0, 0);

    // Deterministic busy hold keeps in-range presets undimmed with sr-only reason & blocks extra sends
    let busyTimeRequests = 0;
    const countBusyTime = (r: { url(): string }) => {
      if (r.url().endsWith('/api/time')) busyTimeRequests += 1;
    };
    page.on('request', countBusyTime);
    try {
      const { sent, release } = await holdNextTime(page);
      try {
        await speed5.click();
        await sent;
        for (const btn of [speed1, speed2, speed5]) {
          await expect(btn).toBeDisabled();
          await expect(btn).toHaveCSS('opacity', '1');
          await expect(btn).toHaveCSS('cursor', 'progress');
        }
        await expect(speedReason).toHaveClass(/\bsr-only\b/);
        await expect(speed2).toHaveAttribute('aria-pressed', 'true');
        await expect(speed5).toHaveAttribute('aria-pressed', 'false');

        const otherPos = await centre(speed1);
        await page.mouse.click(otherPos.x, otherPos.y);
        expect(busyTimeRequests).toBe(1);
      } finally {
        release();
      }
      await expect(page.getByTestId('time-speed')).toHaveText('5 倍');
      await expect(speed5).toHaveAttribute('aria-pressed', 'true');
      await expect(speed5).toBeEnabled();
      await expect(speedReason).not.toHaveClass(/\bsr-only\b/);
      expect(busyTimeRequests).toBe(1);
    } finally {
      page.off('request', countBusyTime);
    }

    const stopReq = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
    await press(stopButton(page));
    expect((await stopReq).postDataJSON()).toEqual({ force: false, run_id: session, instance });
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
    await expect(result(page, session).getByTestId('result')).toHaveAttribute(
      'data-tone',
      'neutral',
    );
    await expect(page.getByTestId('outcome')).toHaveAttribute('data-tone', 'neutral');
    await expect(page.getByTestId('outcome')).not.toContainText('✕');
  });

  test('a run behind real time says so in words, also after it ended', async ({ page }) => {
    await choose(page, 'late.yaml');
    const session = await start(page);
    await expect(page.getByTestId('late')).toContainText('実時間に遅れました', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.getByTestId('late')).toContainText('200 ms');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('time-late')).toContainText('実時間に遅れました');
    await expect(page.getByTestId('time-lateness')).toContainText('200 ms');
    await press(stopButton(page));
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
    await expect(result(page, session).getByTestId('timing-late')).toContainText(
      '実時間に遅れました',
    );
    await expect(result(page, session).getByTestId('finding').first()).toContainText(
      'behind-real-time',
    );
    await expect(page.getByTestId('late')).toHaveText('');
  });

  test('double click on stop does not force-stop; force-stop dialog Cancel and Confirm restore focus', async ({
    page,
  }) => {
    await choose(page, 'ignore-stop.yaml');
    const session = await start(page);
    const instance = await serverInstance(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
    const stops = recordStops(page);
    await expect(stopButton(page)).toHaveAttribute('data-armed', 'true');
    await stopButton(page).dblclick();
    await expect(page.getByTestId('outcome')).toContainText('参加プロセスの終了を待っています');
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
    expect(stops).toEqual([
      { endpoint: 'stop-session', body: { force: false, run_id: session, instance } },
    ]);

    // Force-stop dialog Cancel keeps run alive and returns focus to force-stop button
    const force = page.getByTestId('force-stop');
    await press(force);
    await expect(page.getByRole('dialog')).toContainText('強制停止しますか');
    await expect(page.getByRole('button', { name: 'やめる' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(force).toBeFocused();
    expect(stops).toHaveLength(1);

    // Confirm force-stop sends force: true and moves focus to outcome strip
    await force.click();
    const forced = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
    await page.getByTestId('force-stop-confirm').click();
    expect((await forced).postDataJSON()).toEqual({ force: true, run_id: session, instance });
    await expect(force).toHaveCount(0);
    await expect(page.getByTestId('outcome')).toBeFocused();
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('status-Logger')).toContainText('強制終了した');
  });

  test('external stop closes an open force-stop dialog automatically and restores focus', async ({
    page,
  }) => {
    await choose(page, 'ignore-stop.yaml');
    const session = await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
    await press(stopButton(page));
    await press(page.getByTestId('force-stop'));
    await expect(page.getByRole('dialog')).toContainText('強制停止しますか');
    await stopOnServer(page);
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByTestId('outcome')).toBeFocused();
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  });

  test('a double click on start starts one run across pending and armed window', async ({
    page,
  }) => {
    await choose(page, 'forever.yaml');
    await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
    const actions = recordActions(page);
    const at = await centre(startButton(page));
    const { sent, release } = await holdNextRun(page);
    const reply = page.waitForResponse((r) => r.url().endsWith('/api/run'));
    try {
      await page.mouse.click(at.x, at.y);
      await sent;
      await page.mouse.click(at.x, at.y);
    } finally {
      release();
    }
    const session = ((await (await reply).json()) as { run_id: string }).run_id;
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
    await page.mouse.click(at.x, at.y);
    await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
      timeout: RUN_TIMEOUT,
    });
    expect(actions).toEqual(['run']);
    expect(await serverSession(page)).toMatchObject({ id: session, stop: 'none' });
  });

  test('a reload and a second tab show the same run', async ({ page, context }) => {
    await choose(page, 'forever.yaml');
    await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });

    await page.reload();
    expect(page.url()).not.toContain('token');
    await expect(page.getByTestId('session-file')).toHaveText('forever.yaml');
    await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');

    const other = await context.newPage();
    await openRun(other);
    await expect(other.getByTestId('session-file')).toHaveText('forever.yaml');
    await press(stopButton(other));
    await selectRunTab(page, 'overview');
    await expect(page.getByTestId('result')).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
    await other.close();
  });

  test('log flood keeps quiet participants while reporting drops', async ({ page }) => {
    await choose(page, 'flood.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('100');
    const session = await start(page);
    await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-dropped')).toContainText('Engine');
    await selectOption(page, page.getByTestId('log-source'), 'Dashboard', { exact: true });
    await page.getByTestId('log').evaluate((el) => (el.scrollTop = 0));
    await expect(page.getByTestId('log-line').first()).toContainText('t=0 ms');
    await expect(page.getByTestId('log-dropped')).toBeHidden();
  });

  test('everything can be done with the keyboard; Enter on start does not stop the run', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const select = page.getByRole('combobox', { name: '構成ファイル' });
    await select.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('Home');
    await page.keyboard.type('forever');
    await expect(page.getByRole('option', { name: 'forever.yaml', exact: true })).toHaveClass(
      /mat-mdc-option-active/,
    );
    await expect(async () => {
      if (await page.getByRole('listbox').isVisible()) await page.keyboard.press('Enter');
      await expect(page.getByRole('listbox')).toBeHidden({ timeout: 300 });
    }).toPass({ timeout: 5000 });
    await expect(chosenFile(page)).toHaveText('forever.yaml');
    await selectRunTab(page, 'diagnostics');
    const toggle = page.getByRole('switch', { name: 'Logger を使う' });
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).not.toBeChecked();
    await expect(startButton(page)).toHaveAttribute('data-armed', 'true');

    for (
      let i = 0;
      i < 40 && !(await startButton(page).evaluate((b) => b === document.activeElement));
      i++
    ) {
      await page.keyboard.press('Shift+Tab');
    }
    await expect(startButton(page)).toBeFocused();
    const actions = recordActions(page);
    const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
    await page.keyboard.press('Enter');
    const { run_id: session } = (await (await response).json()) as { run_id: string };
    await expect(page.getByTestId('outcome')).toContainText('実行中');
    await expect(page.getByTestId('status-Logger')).toContainText('外した');
    await expect(startButton(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
      timeout: RUN_TIMEOUT,
    });
    expect(actions).toEqual(['run']);

    await page.keyboard.press('Tab');
    await expect(stopButton(page)).toBeFocused();
    await expect(stopButton(page)).toHaveAttribute('data-armed', 'true');
    await page.keyboard.press('Enter');
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  });

  test('sub-tabs show check-error badge, keyboard tab switching, and sticky scroll-padding', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 600, height: 480 });
    await choose(page, 'check-error.yaml');
    await expect(page.getByTestId('run-subtab-diagnostics-badge')).toHaveAttribute(
      'data-tone',
      'error',
    );
    const content = page.locator('mat-sidenav-content');
    await expect
      .poll(() =>
        content.evaluate((el) => parseFloat(getComputedStyle(el).scrollPaddingTop || '0')),
      )
      .toBeGreaterThan(0);
    await content.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const cfgTarget = page.getByTestId('config-select');
    await cfgTarget.evaluate((el) => {
      el.scrollIntoView({ block: 'start' });
      (el as HTMLElement).focus();
    });
    const [barBox, targetBox] = await Promise.all([
      page.locator('app-run-status').boundingBox(),
      cfgTarget.boundingBox(),
    ]);
    expect(barBox && targetBox && targetBox.y >= barBox.y + barBox.height - 1).toBe(true);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId('run-subtab-overview').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('run-subtab-diagnostics')).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  test('launcher crash shows abnormal end, collapsed problems-explained, unknown participants, and focus jumps', async ({
    page,
  }) => {
    await choose(page, 'launcher-crash.yaml');
    await start(page);
    await expect(page.getByTestId('outcome')).toContainText('異常終了（終了コード 70）', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.getByTestId('run-subtab-logs-badge')).toHaveAttribute('data-tone', 'error');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('status-Engine')).toContainText('不明');
    await selectRunTab(page, 'overview');
    await page.getByRole('button', { name: '標準エラーを見る' }).click();
    await expect(page.getByTestId('run-subtab-logs')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#run-stderr')).toBeFocused();
    await expect(page.getByTestId('stderr-last')).toContainText('dying on purpose');
    await expect(page.getByTestId('problems-explained')).toContainText('no-result');
    await expect(page.getByTestId('problems-explained')).not.toHaveAttribute('open');
    await page.getByRole('button', { name: '詳しく' }).click();
    await expect(page.getByTestId('run-subtab-overview')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#run-result')).toBeFocused();
  });

  test('Run and Design screens share the active config file selection', async ({ page }) => {
    await choose(page, 'forever.yaml');
    await page.locator('a[href="/design"]').first().click();
    await expect(page.getByTestId('design-file')).toContainText('forever.yaml');
    await selectOption(page, page.getByTestId('design-file'), 'simulation.yaml', { exact: true });
    await page.locator('a[href="/"]').first().click();
    await expect(page.getByTestId('config-select')).toContainText('simulation.yaml');
  });
});

test.describe('run screen with custom initial page setup', () => {
  test('a click meant for stop as the run ends does not start a new run', async ({ page }) => {
    let route: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/ws$/, (ws) => {
      ws.connectToServer();
      route = ws;
    });
    await openRun(page);
    await inSync(page);
    await choose(page, 'forever.yaml');
    const session = await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'overview');
    const at = await centre(stopButton(page));
    const actions = recordActions(page);

    const now = await serverSession(page);
    const ended = (protocolExample('session-ended') as { response: { session: ServerSession } })
      .response.session;
    route?.send(
      JSON.stringify({
        type: 'session',
        stream_seq: 1_000_001,
        session: {
          ...now,
          state: 'ended',
          launcher: {
            ...(now?.launcher ?? {}),
            running: false,
            process_alive: false,
            exit_code: 0,
          },
          phase: 'ended',
          result: ended['result'],
        },
      }),
    );
    route?.send(
      JSON.stringify({
        type: 'allowed',
        stream_seq: 1_000_002,
        run_id: null,
        allowed: {
          start: { ok: true, reason: null, message: null },
          stop: { ok: false, reason: 'not-running', message: 'no simulation is running' },
          force: { ok: false, reason: 'not-running', message: 'no simulation is running' },
          save: { ok: true, reason: null, message: null, caution: null },
        },
      }),
    );
    await expect(page.getByTestId('outcome')).toContainText('成功');
    await page.mouse.click(at.x, at.y);
    await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
    for (let i = 0; i < 4; i++) await page.mouse.click(at.x, at.y);
    expect((await serverSession(page))?.id).toBe(session);
    expect(actions).not.toContain('run');
    expect(actions).not.toContain('stop');
    await stopOnServer(page);
  });

  test('a dropped WebSocket reconnects with offline HTTP stop and gapless log replay', async ({
    page,
  }) => {
    let refuse = false;
    let drop: (() => Promise<void>) | undefined;
    await page.routeWebSocket(/\/ws$/, (ws) => {
      if (refuse) {
        void ws.close();
        return;
      }
      ws.connectToServer();
      drop = () => ws.close();
    });
    await openRun(page);
    await inSync(page);
    await choose(page, 'forever.yaml');
    const session = await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').nth(3)).toBeVisible({ timeout: RUN_TIMEOUT });
    refuse = true;
    await drop?.();
    await expect(page.getByTestId('connection')).toContainText(/接続が切れました|つないでいます/);
    await expect(page.getByTestId('blocked')).toContainText('最新の状態は見えていません');

    const instance = await serverInstance(page);
    const stop = page.waitForResponse((r) => r.url().endsWith('/api/stop-session'));
    await press(stopButton(page));
    expect((await stop).request().postDataJSON()).toEqual({
      force: false,
      run_id: session,
      instance,
    });
    refuse = false;
    await expect(page.getByTestId('connection')).toHaveText('', { timeout: scaled(10_000) });
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });

    await selectRunTab(page, 'logs');
    await selectOption(page, page.getByTestId('log-source'), 'Dashboard', { exact: true });
    await expect(page.getByTestId('log-count')).toContainText('全');
    await expect
      .poll(async () => {
        const count = Number(
          (await page.getByTestId('log-count').textContent())?.match(/\d+/)?.[0],
        );
        const last = await page.getByTestId('log-line').last().textContent();
        return Number(last?.match(/t=(\d+) ms/)?.[1]) / 500 + 1 - count;
      })
      .toBe(0);
    await expect(page.getByTestId('log-gap')).toHaveCount(0);
  });

  test('scrolled-back log stays pinned under live WS stream and out-of-order seq surfaces notice', async ({
    page,
  }) => {
    let route: WebSocketRoute | undefined;
    await page.routeWebSocket(/\/ws$/, (ws) => {
      ws.connectToServer();
      route = ws;
    });
    await openRun(page);
    await inSync(page);

    await choose(page, 'participant-crash.yaml');
    const session = await start(page);
    await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'logs');

    let seq = Number((await serverSession(page))?.['last_seq']) + 1;
    let streamSeq = 1_000_000;
    const send = (count: number) => {
      for (let i = 0; i < count; i++, seq++) {
        route?.send(
          JSON.stringify({
            type: 'event',
            stream_seq: ++streamSeq,
            run_id: session,
            event: { event: 'log', seq, t_ms: 1000, source: 'Engine', line: `injected ${seq}` },
          }),
        );
      }
    };
    const log = page.getByTestId('log');
    send(79);
    await expect.poll(() => log.evaluate((el) => el.scrollHeight)).toBeGreaterThanOrEqual(1500);
    send(1);
    await expect(page.getByTestId('log-line').last()).toContainText(`injected ${seq - 1}`);
    await log.evaluate((el) => {
      el.scrollTop = el.scrollHeight / 2;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByTestId('log-follow')).not.toHaveClass(/checked/);
    const firstVisible = () =>
      log.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const lines = [...el.querySelectorAll<HTMLElement>('[data-testid="log-line"]')];
        if (!lines.length || lines[0].getBoundingClientRect().top > top + 1) return null;
        return (
          lines.find((line) => line.getBoundingClientRect().bottom > top + 1)?.textContent ?? null
        );
      });
    let before = '';
    await expect.poll(async () => (before = (await firstVisible()) ?? '')).not.toBe('');
    send(20);
    await expect(page.getByText('読んでいる間に 20 行が届きました')).toBeVisible();
    expect(await firstVisible()).toBe(before);
    await page.getByTestId('log-to-end').click();
    await expect(page.getByTestId('log-follow')).toHaveClass(/checked/);

    route?.send(
      JSON.stringify({
        type: 'event',
        stream_seq: ++streamSeq,
        run_id: session,
        event: { event: 'log', seq: 1, t_ms: 0, source: 'Engine', line: 'late' },
      }),
    );
    await expect(page.getByTestId('notice')).toContainText('seq that is not after the last one');
  });

  test('no-token visit prompts for #token=', async ({ browser, baseURL }) => {
    const unauth = await browser.newPage({ baseURL });
    try {
      await unauth.goto('/');
      await expect(unauth.getByTestId('no-token')).toContainText('#token=');
    } finally {
      await unauth.close();
    }
  });
});

const KEY_VIEWPORTS = VIEWPORTS.filter((v) => [360, 600, 1200].includes(v.width));

for (const language of ['ja', 'en'] as const) {
  test.describe(`responsive layout (${language})`, () => {
    test.use({ locale: language === 'ja' ? 'ja-JP' : 'en-US' });

    test.beforeEach(async ({ page }) => {
      await openRun(page, language);
      await stopIfRunning(page, language);
    });

    test(`status bar stays in view without overflow while stopping (${language})`, async ({
      page,
    }) => {
      await choose(page, 'ignore-stop.yaml', language);
      await start(page);
      await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
        timeout: RUN_TIMEOUT,
      });
      await press(stopButton(page));
      await expect(page.getByTestId('force-stop')).toBeVisible();
      const pause = await page.getByTestId('pause').boundingBox();
      const force = await page.getByTestId('force-stop').boundingBox();
      expect(pause && force && (force.y > pause.y || force.x > pause.x)).toBe(true);

      for (const viewport of KEY_VIEWPORTS) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
        await expect
          .poll(() => runViewportProblems(page, viewport), {
            message: `${language} stopping ${viewport.width}`,
          })
          .toEqual([]);
      }
      await stopIfRunning(page, language);
    });

    test(`status bar stays in view without overflow after failure (${language}${language === 'ja' ? ' + dark' : ''})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      if (language === 'ja') await page.emulateMedia({ colorScheme: 'dark' });
      await choose(page, 'participant-crash.yaml', language);
      const session = await start(page);
      await expect(page.locator(`[data-session="${session}"]`).first()).toBeVisible({
        timeout: RUN_TIMEOUT,
      });
      await expect(startButton(page)).toHaveText(new RegExp(WORDS[language].start));
      if (language === 'ja') {
        await expect(page.getByTestId('first-error')).toContainText('participant-failed');
        const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        const [r, g, b] = (bg.match(/\d+/g) ?? []).map(Number);
        expect(r + g + b).toBeLessThan(3 * 80);
      }
      for (const viewport of KEY_VIEWPORTS) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
        await expect
          .poll(() => runViewportProblems(page, viewport), {
            message: `${language} failed ${viewport.width}`,
          })
          .toEqual([]);
      }
    });
  });
}
