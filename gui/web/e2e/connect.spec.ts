// 実行の画面でネットワークを外につなぐ（<vsil-connect> / <vsil-outside> + 1x 実時間固定バッジ）の E2E 試験。
import { expect, test } from '@playwright/test';
import { CONFIGS, REPLAY_LAUNCHER, GuiServer, launchGuiServer } from './support/gui-server';
import { VIEWPORTS, findLayoutProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  WORDS,
  choose,
  openAdvancedOptions,
  selectRunTab,
  start,
  startButton,
  stopButton,
} from './support/run-page';
import { stopRun } from './support/variables-page';

const SHOTS_DIR = process.env['VEHICLE_SIL_GUI_SHOTS'];

test('outside network connection: lazy list on open, 1x real-time lock badge, active row while running, persistence after end, and reset on language switch', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
  const server: GuiServer = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: { REPLAY_TICK_MS: '150' },
    port: 0,
  });
  const posted: { path: string; body: unknown }[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST')
      posted.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
  });
  const listed = () => posted.filter((p) => p.path === '/api/connections');
  let sockets = 0;
  page.on('websocket', () => sockets++);

  const shoot = async (state: string) => {
    if (!SHOTS_DIR) return;
    await page.locator('mat-sidenav-content').evaluate((element) => element.scrollTo(0, 0));
    const width = page.viewportSize()?.width ?? 0;
    await page.screenshot({ path: `${SHOTS_DIR}/connect-${state}-${width}.png` });
  };

  try {
    await page.goto(server.url);
    await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
    await choose(page, 'connect.yaml');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('1000');

    const eth = page.getByTestId('connect-ETH_EXT');
    const select = eth.locator('select');
    await expect(select).toHaveValue('none');
    await expect(select.locator('option[value="none"]')).toHaveText('SIL Kit only (not connected)');
    await expect(page.getByTestId('connect-summary')).toHaveCount(0);
    expect(listed()).toEqual([]);

    // Passing by with Tab does not fetch; opening with ArrowDown fetches once
    await select.focus();
    await select.press('Tab');
    expect(listed()).toEqual([]);
    await select.focus();
    await select.press('ArrowDown');
    await expect(select.locator('option[value="fake0"]')).toHaveCount(1);
    expect(listed()).toEqual([
      { path: '/api/connections', body: { file: 'connect.yaml', network: 'ETH_EXT' } },
    ]);
    await expect(select.locator('option[value="tap:lo"]')).toBeDisabled();

    await select.selectOption('fake0');
    await expect(page.getByTestId('connect-summary')).toContainText('ETH_EXT → fake0');
    const lockBadge = page.getByTestId('header-realtime-lock');
    await expect(lockBadge).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(lockBadge).toContainText('1x 実時間固定');

    const narrow = VIEWPORTS[0];
    await shoot('chosen');
    await page.setViewportSize({ width: narrow.width, height: narrow.height });
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
    await page.setViewportSize({ width: 1200, height: 800 });

    // Start run: verifies connect payload, active outside row, real-time lock badge, and hidden selector
    await start(page);
    expect(posted.filter((p) => p.path === '/api/run')).toEqual([
      { path: '/api/run', body: expect.objectContaining({ connect: { ETH_EXT: 'fake0' } }) },
    ]);
    await expect(lockBadge).toBeVisible();
    await selectRunTab(page, 'diagnostics');
    const row = page.getByTestId('outside').locator('li');
    await expect(row).toHaveAttribute('data-network', 'ETH_EXT', { timeout: RUN_TIMEOUT });
    await expect(row).toContainText('fake0');
    await expect(page.getByTestId('pause')).toHaveAttribute('aria-disabled', 'true');
    const card = page.getByTestId('time-card');
    for (const name of ['最速', '倍率'])
      await expect(card.getByRole('radio', { name })).toHaveAttribute('aria-disabled', 'true');
    await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');
    await selectRunTab(page, 'overview');
    await expect(page.getByTestId('connect-ETH_EXT')).toBeHidden();
    await shoot('running');

    // Run ends: outside row clears, selection remains without re-listing, single shared WebSocket
    await expect(page.getByTestId('outcome')).not.toHaveAttribute('data-tone', 'active', {
      timeout: 3 * RUN_TIMEOUT,
    });
    await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: 3 * RUN_TIMEOUT,
    });
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('outside-card')).toHaveCount(0, { timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'overview');
    await expect(select).toBeVisible();
    await expect(select).toHaveValue('fake0');
    await expect(page.getByTestId('connect-summary')).toContainText('ETH_EXT → fake0');
    expect(listed()).toHaveLength(1);
    expect(sockets).toBe(1);

    // Language switch reload resets outside connection choice back to 'none'
    await page.getByTestId('language-menu').click();
    const loaded = page.waitForEvent('load');
    await page.getByRole('menuitemradio', { name: 'English' }).click();
    await loaded;
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toBeVisible({ timeout: RUN_TIMEOUT });
    await openAdvancedOptions(page);
    await expect(select).toHaveValue('none');
    await expect(page.getByTestId('connect-summary')).toHaveCount(0);
  } finally {
    await stopRun(page, { base: new URL('/', server.url).href, token: server.token });
    await page.close();
    await server.stop();
  }
});
