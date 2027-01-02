// 実行の画面でネットワークを外につなぐ（<vsil-connect> / <vsil-outside> + 一時停止・ステップ不可バッジ）の E2E 試験。
import { expect, test } from './support/gui-test';
import { test as browserTest, type Response } from '@playwright/test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyConfigsRoot, launchGuiServer, REPLAY_LAUNCHER } from './support/gui-server';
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

browserTest(
  'Check again replaces the picker after a same-file network kind change',
  async ({ page }, testInfo) => {
    browserTest.skip(testInfo.project.name !== 'static', 'only with the built screen');
    const root = copyConfigsRoot();
    try {
      const server = await launchGuiServer({ launcher: REPLAY_LAUNCHER, root, port: 0 });
      try {
        await page.goto(server.url);
        await expect(page.getByRole('heading', { level: 1, name: WORDS.ja.run })).toBeVisible();
        await choose(page, 'connect.yaml');
        await openAdvancedOptions(page);

        const file = 'connect.yaml';
        const network = page.getByTestId('connect-ETH_EXT');
        const part = network.locator('vsil-connect');
        const physical = network.getByRole('combobox', { name: 'Physical NIC' });
        const virtual = network.getByRole('combobox', { name: 'Virtual NIC' });
        const checkRequest = (response: Response) => {
          const req = response.request();
          if (!response.url().endsWith('/api/check') || req.method() !== 'POST') return null;
          return req.postDataJSON() as { file?: string; connect?: Record<string, unknown> };
        };
        const checkedWithSelection = () =>
          page.waitForResponse((response) => {
            const request = checkRequest(response);
            return (
              response.ok() && request?.file === file && request.connect?.['ETH_EXT'] !== undefined
            );
          });

        const ethernet = 'kind: ethernet\n    external: { all_frames: true }';
        const can = 'kind: can';
        const changeKindAndRecheck = async (from: string, to: string, nextKind: string) => {
          await selectRunTab(page, 'diagnostics');
          const path = join(root, file);
          const original = readFileSync(path, 'utf8');
          const before = `name: ETH_EXT
    ${from}`;
          expect(original).toContain(before);
          writeFileSync(
            path,
            original.replace(
              before,
              `name: ETH_EXT
    ${to}`,
            ),
          );

          const refused = page.waitForResponse(async (response) => {
            const request = checkRequest(response);
            if (
              response.status() !== 400 ||
              request?.file !== file ||
              request.connect?.['ETH_EXT'] === undefined
            ) {
              return false;
            }
            const body = await response.json();
            return (
              body.error?.detail?.check?.networks.some(
                (row: { name: string; kind: string }) =>
                  row.name === 'ETH_EXT' && row.kind === nextKind,
              ) === true
            );
          });
          const repaired = page.waitForResponse((response) => {
            const request = checkRequest(response);
            return (
              response.ok() && request?.file === file && request.connect?.['ETH_EXT'] === undefined
            );
          });
          await page.getByRole('button', { name: WORDS.ja.recheck }).click();
          const refusal = await (await refused).json();
          expect(refusal.error.code).toBe('target-not-listed');
          expect(refusal.error.detail.check.networks).toContainEqual(
            expect.objectContaining({ name: 'ETH_EXT', kind: nextKind }),
          );
          await repaired;
          await selectRunTab(page, 'overview');
          await openAdvancedOptions(page);
          await expect(part).toHaveAttribute('network-kind', nextKind);
          await expect(page.getByTestId('connect-summary')).toHaveCount(0);
        };

        await physical.press('ArrowDown');
        await expect(physical.locator('option[value="fake0"]')).toHaveCount(1);
        await physical.selectOption('fake0');
        const dualChecked = page.waitForResponse((response) => {
          const request = checkRequest(response);
          const selection = request?.connect?.['ETH_EXT'] as { virtual?: string } | undefined;
          return response.ok() && request?.file === file && selection?.virtual === 'tap:fake-tap';
        });
        await virtual.selectOption('tap:fake-tap');
        await dualChecked;
        await changeKindAndRecheck(ethernet, can, 'can');
        const canPicker = network.getByRole('combobox', { name: 'ETH_EXT' });
        await expect(canPicker).toHaveValue('none');

        await canPicker.press('ArrowDown');
        await expect(canPicker.locator('option[value="fake-can0"]')).toHaveCount(1);
        const canChecked = checkedWithSelection();
        await canPicker.selectOption('fake-can0');
        await canChecked;
        await changeKindAndRecheck(can, ethernet, 'ethernet');
        await expect(physical).toHaveValue('none');
        await expect(virtual).toHaveValue('none');
      } finally {
        await server.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('outside network connection: lazy list on open, external time-policy badge with adjustable speed, active row while running, persistence after end, and reset on language switch', async ({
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
    const select = eth.getByRole('combobox', { name: 'Physical NIC' });
    const virtual = eth.getByRole('combobox', { name: 'Virtual NIC' });
    await expect(select).toHaveValue('none');
    await expect(select.locator('option[value="none"]')).toHaveText('None');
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
    await expect(virtual.locator('option[value="tap:lo"]')).toBeDisabled();

    const speed2 = page.getByTestId('header-speed-2');
    await speed2.click();
    await expect(speed2).toHaveAttribute('aria-pressed', 'true');
    await select.selectOption('fake0');
    await expect(speed2).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('connect-summary')).toContainText('ETH_EXT → fake0');
    const lockBadge = page.getByTestId('header-realtime-lock');
    await expect(lockBadge).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(lockBadge).toContainText('一時停止・ステップ不可');

    const narrow = VIEWPORTS[0];
    await shoot('chosen');
    await page.setViewportSize({ width: narrow.width, height: narrow.height });
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
    await page.setViewportSize({ width: 1200, height: 800 });

    await virtual.selectOption('tap:fake-tap');
    await expect(eth.getByRole('status')).toContainText('OS routes');

    // Start run: verifies connect payload, active outside row, real-time lock badge, and next-run draft stays visible (D7)
    await start(page);
    expect(posted.filter((p) => p.path === '/api/run')).toEqual([
      {
        path: '/api/run',
        body: expect.objectContaining({
          speed: 2,
          connect: { ETH_EXT: { physical: 'fake0', virtual: 'tap:fake-tap' } },
        }),
      },
    ]);
    await expect(lockBadge).toBeVisible();
    await selectRunTab(page, 'diagnostics');
    const row = page.getByTestId('outside').locator('li');
    await expect(row).toHaveAttribute('data-network', 'ETH_EXT', { timeout: RUN_TIMEOUT });
    await expect(row).toContainText('fake0');
    await expect(row).toContainText('tap:fake-tap');
    await expect(page.getByTestId('pause')).toHaveAttribute('aria-disabled', 'true');
    for (const control of [
      'header-speed-max',
      'header-speed-2',
      'header-custom-speed',
      'header-custom-speed-apply',
    ])
      await expect(page.getByTestId(control)).toBeEnabled();
    await expect(page.getByTestId('header-confirmed-speed')).toContainText('2x');
    const max = page.getByTestId('header-speed-max');
    await max.click();
    await expect(max).toHaveAttribute('aria-pressed', 'true');
    const realtime = page.getByTestId('header-speed-1');
    await realtime.click();
    await expect(realtime).toHaveAttribute('aria-pressed', 'true');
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
    await expect(virtual).toHaveValue('none');
    await expect(page.getByTestId('connect-summary')).toHaveCount(0);
  } finally {
    await stopOnServer(page).catch(() => undefined);
  }
});

test('outside network connection: single list per open without duplicate POST on close click, arrows, or type-ahead spaces, and fresh fetch on reopen', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'static', 'only with the built screen');
  const listed: { network: string; file: string }[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/connections') {
      listed.push(request.postDataJSON() as { network: string; file: string });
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

    const ethSelect = page
      .getByTestId('connect-ETH_EXT')
      .getByRole('combobox', { name: 'Physical NIC' });
    await expect(ethSelect).toHaveValue('none');
    expect(listed).toEqual([]);

    // Click to open (1 POST), click again to close (still 1 POST), click again to reopen (2 POSTs), Escape to close.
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

    // Closed-select arrow stepping fetches once across multiple keys and Enter; Escape resets for next interaction.
    const thirdEth = waitListResponse('ETH_EXT');
    await ethSelect.focus();
    await page.keyboard.press('ArrowDown');
    await thirdEth;
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    expect(countFor('ETH_EXT')).toBe(3);
    await page.keyboard.press('Escape');
    await expect.poll(() => ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);

    // Closed-select type-ahead containing spaces fetches once and stays closed.
    const fourthEth = waitListResponse('ETH_EXT');
    await page.keyboard.press('s');
    await fourthEth;
    for (const key of ['i', 'l', ' ', 'k', 'i', 't']) await page.keyboard.press(key);
    await ethSelect.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(countFor('ETH_EXT')).toBe(4);
    expect(await ethSelect.evaluate((s) => s.matches(':open'))).toBe(false);
    await page.keyboard.press('Escape');
  } finally {
    await stopOnServer(page).catch(() => undefined);
  }
});
