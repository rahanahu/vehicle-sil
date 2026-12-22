// 実行の画面でネットワークを外につなぐ（<vsil-connect> / <vsil-outside> + 1x 実時間固定バッジ）の E2E 試験。
import { expect, test } from './support/gui-test';
import { VIEWPORTS, findLayoutProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  WORDS,
  choose,
  openAdvancedOptions,
  openRun,
  press,
  selectRunTab,
  start,
  startButton,
  stopButton,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';

const SHOTS_DIR = process.env['VEHICLE_SIL_GUI_SHOTS'];

test('outside network connection: lazy list on open, 1x real-time lock badge, active row while running, persistence after end, and reset on language switch', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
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
    await openRun(page, 'ja');
    await stopIfRunning(page, 'ja');
    await choose(page, 'connect.yaml');
    await openAdvancedOptions(page);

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

    // Start run: verifies connect payload, active outside row, real-time lock badge, and next-run draft stays visible (D7)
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
    for (const control of [
      'header-speed-max',
      'header-speed-2',
      'header-custom-speed',
      'header-custom-speed-apply',
    ])
      await expect(page.getByTestId(control)).toBeDisabled();
    await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');
    await selectRunTab(page, 'overview');
    // The selected connection remains visible and reflects the active configuration.
    await expect(page.getByTestId('connect-ETH_EXT')).toBeVisible();
    await expect(select).toHaveValue('fake0');
    await shoot('running');

    // Stop run deterministically: outside row clears, selection remains without re-listing, single shared WebSocket
    await press(stopButton(page));
    await expect(page.getByTestId('outcome')).not.toHaveAttribute('data-tone', 'active', {
      timeout: RUN_TIMEOUT,
    });
    await expect(startButton(page)).toHaveText(new RegExp(WORDS.ja.start));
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
    await stopOnServer(page).catch(() => undefined);
  }
});

test('outside network connection: single list per open without duplicate POST on close click or closed-select arrows, and fresh fetch on reopen', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
  const listed: { network: string; file: string }[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/connections') {
      const body = request.postDataJSON() as { network: string; file: string };
      listed.push(body);
    }
  });
  const countFor = (network: string) => listed.filter((r) => r.network === network).length;
  const waitListResponse = (network: string) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/connections' &&
        (response.request().postDataJSON() as { network?: string } | null)?.network === network,
    );

  try {
    await openRun(page, 'ja');
    await stopIfRunning(page, 'ja');
    await choose(page, 'connect.yaml');
    await openAdvancedOptions(page);

    const ethSelect = page.getByTestId('connect-ETH_EXT').locator('select');
    const canSelect = page.getByTestId('connect-J1939_CAN').locator('select');
    await expect(ethSelect).toHaveValue('none');
    await expect(canSelect).toHaveValue('none');
    expect(listed).toEqual([]);

    // Path A (Ethernet): click to open (1 POST), click <select> again to close (still 1 POST), click again to reopen (2 POSTs).
    const firstEth = waitListResponse('ETH_EXT');
    await ethSelect.click();
    await firstEth;
    await expect(ethSelect.locator('option[value="fake0"]')).toHaveCount(1);
    await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(true);
    expect(countFor('ETH_EXT')).toBe(1);

    await ethSelect.click();
    await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    expect(countFor('ETH_EXT')).toBe(1);

    const secondEth = waitListResponse('ETH_EXT');
    await ethSelect.click();
    await secondEth;
    await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(true);
    expect(countFor('ETH_EXT')).toBe(2);

    await page.keyboard.press('Escape');
    await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    expect(countFor('ETH_EXT')).toBe(2);

    // Path B (Ethernet): closed-select ArrowDown stepping fetches once across multiple keys and Enter, then Escape resets for reopen.
    const thirdEth = waitListResponse('ETH_EXT');
    await ethSelect.focus();
    await page.keyboard.press('ArrowDown');
    await thirdEth;
    expect(countFor('ETH_EXT')).toBe(3);

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    expect(countFor('ETH_EXT')).toBe(3);
    if (await ethSelect.evaluate((s) => s.matches(':open'))) {
      await page.keyboard.press('Escape');
      await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    } else {
      await page.keyboard.press('Escape');
    }

    const fourthEth = waitListResponse('ETH_EXT');
    await page.keyboard.press('ArrowDown');
    await fourthEth;
    expect(countFor('ETH_EXT')).toBe(4);
    if (await ethSelect.evaluate((s) => s.matches(':open'))) {
      await page.keyboard.press('Escape');
      await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    } else {
      await page.keyboard.press('Escape');
    }

    // Path A (CAN): click to open (1 POST), click <select> to close (still 1 POST), click again to reopen (2 POSTs).
    const firstCan = waitListResponse('J1939_CAN');
    await canSelect.click();
    await firstCan;
    await expect.poll(() => canSelect.evaluate((s) => s.matches(':open'))).toBe(true);
    expect(countFor('J1939_CAN')).toBe(1);

    await canSelect.click();
    await expect.poll(() => canSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    expect(countFor('J1939_CAN')).toBe(1);

    const secondCan = waitListResponse('J1939_CAN');
    await canSelect.click();
    await secondCan;
    await expect.poll(() => canSelect.evaluate((s) => s.matches(':open'))).toBe(true);
    expect(countFor('J1939_CAN')).toBe(2);
    await page.keyboard.press('Escape');
  } finally {
    await stopOnServer(page).catch(() => undefined);
  }
});
