// Failed scenario timeline: inline Scenario-card element (Top-Layer dialog + Escape layering) and
// new-tab timeline link (opener token, BroadcastChannel without opener, stranger 401 + #token= recovery, and EN language handoff).
import { Page, expect, test } from '@playwright/test';
import { CONFIGS, REPLAY_LAUNCHER, GuiServer, launchGuiServer } from './support/gui-server';
import { RUN_TIMEOUT, inSync, selectRunTab } from './support/run-page';

const shots = process.env['VEHICLE_SIL_GUI_SHOTS'];
const FAILS = 'scenarios/fails.yaml';

let server: GuiServer;
let base: string;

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

async function runFailingScenario(page: Page): Promise<string> {
  await page.goto(`${base}#token=${server.token}`);
  await inSync(page);
  await page.getByRole('combobox', { name: '構成ファイル' }).click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  await page.getByRole('combobox', { name: 'シナリオ' }).click();
  await page.getByRole('option', { name: 'fails.yaml', exact: true }).click();
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-scenario')).toContainText(FAILS);
  await selectRunTab(page, 'overview');
  const start = page.getByTestId('start');
  await expect(start).toHaveAttribute('data-armed', 'true');
  const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  await start.click();
  const answer = await response;
  expect(answer.status()).toBe(200);
  return ((await answer.json()) as { run_id: string }).run_id;
}

test('timeline: failed scenario auto-expands inline element with keyboard cursor, dialog, and 2-stage Escape', async ({
  page,
}) => {
  const session = await runFailingScenario(page);
  const card = page.getByTestId('scenario-card');
  const link = card.getByTestId('scenario-timeline');
  await expect(link).toHaveAttribute('href', new RegExp(`%2Fapi%2Ftimeline%2F${session}&`), {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/);

  const toggle = card.getByTestId('timeline-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const timeline = card.getByTestId('timeline-element');
  await expect(card.getByTestId('timeline-failure-strip')).toContainText('#2', {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 2');
  await expect(timeline).toHaveAttribute('compact', '');
  await expect(timeline.locator('#toolbar')).toBeHidden();

  await timeline.locator('#chart').focus();
  await page.keyboard.press('ArrowRight');
  await expect(card.getByTestId('timeline-readout')).toContainText(/カーソル: [\d.]+ ms/);
  await card.getByTestId('scenario-step-jump-1').click();
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 1');

  const expand = card.getByTestId('timeline-expand');
  const shell = card.getByTestId('timeline-shell');
  await expand.click();
  await expect(shell).toHaveAttribute('role', 'dialog');
  await timeline.locator('#chart').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await expect(shell).toHaveAttribute('role', 'dialog');
  await page.keyboard.press('Escape');
  await expect(shell).not.toHaveAttribute('role', 'dialog');

  await toggle.click();
  await expect(timeline).toBeHidden();
  await card.getByTestId('scenario-step-jump-2').click();
  await expect(timeline).toBeVisible();
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 2');
});

test('timeline: standalone tab link passes token via opener, BroadcastChannel, and 401/#token= recovery', async ({
  page,
  browser,
}) => {
  const session = await runFailingScenario(page);
  const card = page.getByTestId('scenario-card');
  const link = card.getByTestId('scenario-timeline');
  await expect(link).toHaveAttribute('href', new RegExp(`%2Fapi%2Ftimeline%2F${session}&`), {
    timeout: RUN_TIMEOUT,
  });
  await expect(link).toHaveText('時間の軸');
  const href = (await link.getAttribute('href')) ?? '';
  expect(href).toMatch(/^timeline\/\?src=%2Fapi%2Ftimeline%2F[^&]+&lang=ja$/);
  expect(href).not.toContain(server.token);

  // Standalone tab opened via link (with opener)
  const opened = page.context().waitForEvent('page');
  await link.click();
  const tab = await opened;
  const problems: string[] = [];
  tab.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
  });
  await expect(tab.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(tab.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
    /^手順 2 が [\d.]+ ms で失敗しました$/,
    { timeout: RUN_TIMEOUT },
  );
  if (shots) {
    await tab.setViewportSize({ width: 1280, height: 900 });
    await tab.screenshot({ path: `${shots}/t2b-page-ja.png`, fullPage: true });
  }
  expect(problems).toEqual([]);
  await tab.close();

  // New tab in same BrowserContext WITHOUT opener obtains token via BroadcastChannel
  const noOpener = await page.context().newPage();
  try {
    await noOpener.goto(new URL(href, base).href);
    await expect(noOpener.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
      /^手順 2 が [\d.]+ ms で失敗しました$/,
      { timeout: RUN_TIMEOUT },
    );
  } finally {
    await noOpener.close();
  }

  // Separate BrowserContext (no token) gets HTTP 401 guidance, then recovers on #token= hash
  const stranger = await browser.newContext({ locale: 'ja-JP' });
  try {
    const alone = await stranger.newPage();
    await alone.goto(new URL(href, base).href);
    const alert = alone.getByRole('alert');
    await expect(alert).toContainText('HTTP 401');
    await expect(alert).toContainText('「時間の軸」のリンクを左クリックで開いてください');
    await alone.goto(`${new URL(href, base).href}#token=${server.token}`);
    await expect(alone.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
      /^手順 2 が [\d.]+ ms で失敗しました$/,
    );
    await expect(alone).not.toHaveURL(/token=/);
  } finally {
    await stranger.close();
  }
});

test('timeline: in an English GUI the link says Timeline and opens in English', async ({
  page,
}) => {
  await page.addInitScript(() => window.localStorage.setItem('vehicle-sil-gui-language', 'en'));
  const run = await page.request.post(new URL('api/run', base).href, {
    headers: { Authorization: `Bearer ${server.token}`, Origin: new URL(base).origin },
    data: { file: 'simulation.yaml', scenario: FAILS },
  });
  expect(run.status(), await run.text()).toBe(200);
  await page.goto(`${base}#token=${server.token}`);
  const link = page.getByTestId('scenario-card').getByTestId('scenario-timeline');
  await expect(link).toHaveText('Timeline', { timeout: RUN_TIMEOUT });
  const opened = page.context().waitForEvent('page');
  await link.click();
  const timeline = await opened;
  await expect(timeline.locator('html')).toHaveAttribute('lang', 'en');
  await expect(timeline.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
    /^Step 2 failed at [\d.]+ ms$/,
    { timeout: RUN_TIMEOUT },
  );
});
