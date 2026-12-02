// The timeline of a scenario run from the GUI: the GUI server gives the launcher --timeline (the replaying
// launcher has the feature timeline, and its recording of the failing scenario has the file), the scenario card
// links the timeline page, and the page opens in a new tab in the GUI's language with the run's file, which it
// reads with the token of the GUI's tab. VEHICLE_SIL_GUI_SHOTS=<directory> also saves screenshots of the link
// and of the page in Japanese.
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

/**
 * Chooses simulation.yaml with the failing scenario on the run page (in Japanese), starts it and returns the run's
 * session. The server keeps the previous test's run: the page draws its result card and chooses its file and scenario
 * when it is in sync, so the choices wait for that (an open list moves away with the card), and the wait is for the
 * check shown on the page, which the page may have sent itself.
 */
async function runFailingScenario(page: Page): Promise<string> {
  await page.goto(`${base}#token=${server.token}`);
  await inSync(page);
  await page.getByRole('combobox', { name: '構成ファイル' }).click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  await page.getByRole('combobox', { name: 'シナリオ', exact: true }).click();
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

test('timeline: a failed scenario run links its timeline, which opens in the GUI language', async ({
  page,
  browser,
}) => {
  await runFailingScenario(page);
  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
    timeout: RUN_TIMEOUT,
  });
  const link = card.getByTestId('scenario-timeline');
  await expect(link).toHaveText('時間の軸');
  const href = (await link.getAttribute('href')) ?? '';
  expect(href).toMatch(/^timeline\/\?src=%2Fapi%2Ftimeline%2F[^&]+&lang=ja$/);
  expect(href).not.toContain(server.token);
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await link.scrollIntoViewIfNeeded();
    await card.screenshot({ path: `${shots}/t2b-link-ja.png` });
  }

  const opened = page.context().waitForEvent('page');
  await link.click();
  const timeline = await opened;
  const problems: string[] = [];
  timeline.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
  });
  await expect(timeline.locator('html')).toHaveAttribute('lang', 'ja');
  const failure = timeline.getByTestId('failure');
  await expect(failure.getByRole('heading', { level: 3 })).toHaveText(
    /^手順 2 が [\d.]+ ms で失敗しました$/,
    { timeout: RUN_TIMEOUT },
  );
  await expect(timeline.locator('#facts')).toContainText('fails.timeline.json');
  await expect(timeline.getByRole('button', { name: 'ファイルを開く' })).toBeVisible();
  if (shots) {
    await timeline.setViewportSize({ width: 1280, height: 900 });
    await timeline.screenshot({ path: `${shots}/t2b-page-ja.png`, fullPage: true });
  }
  expect(problems).toEqual([]);

  // Opening the timeline URL in a new tab of the same BrowserContext WITHOUT opener (simulating middle-click,
  // Ctrl+click, or an opener-stripping WebView) obtains the token from the open GUI tab via BroadcastChannel.
  const noOpener = await page.context().newPage();
  try {
    await noOpener.goto(new URL(href, base).href);
    await expect(noOpener.locator('html')).toHaveAttribute('lang', 'ja');
    await expect(noOpener.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
      /^手順 2 が [\d.]+ ms で失敗しました$/,
      { timeout: RUN_TIMEOUT },
    );
  } finally {
    await noOpener.close();
  }

  // Without the GUI's tab (no token in this browser), the server refuses the file, and the page says what to do.
  const stranger = await browser.newContext({ locale: 'ja-JP' });
  try {
    const alone = await stranger.newPage();
    await alone.goto(new URL(href, base).href);
    const alert = alone.getByRole('alert');
    await expect(alert).toContainText('HTTP 401');
    await expect(alert).toContainText('「時間の軸」のリンクを左クリックで開いてください');
    await expect(alert).not.toContainText('落として');
    // The second way it names: "#token=" added to the page's address (only the hash changes) loads the file.
    await alone.goto(`${new URL(href, base).href}#token=${server.token}`);
    await expect(alone.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
      /^手順 2 が [\d.]+ ms で失敗しました$/,
    );
    await expect(alone).not.toHaveURL(/token=/);
  } finally {
    await stranger.close();
  }
});

test('timeline: the Scenario card shows the timeline on the screen itself, with the element', async ({
  page,
}) => {
  const session = await runFailingScenario(page);
  const card = page.getByTestId('scenario-card');
  // The card shows the previous test's run until this run's answer is drawn: wait for this run's link
  await expect(card.getByTestId('scenario-timeline')).toHaveAttribute(
    'href',
    new RegExp(`%2Fapi%2Ftimeline%2F${session}&`),
    { timeout: RUN_TIMEOUT },
  );
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/);
  // The link stays; on a failed scenario the element <vehicle-sil-timeline> auto-expands focused on the failed step
  await expect(card.getByTestId('scenario-timeline')).toBeVisible();
  const toggle = card.getByTestId('timeline-toggle');
  await expect(toggle).toHaveText('時間の軸を閉じる');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const timeline = card.getByTestId('timeline-element');
  // Above-the-fold failure summary strip replaces redundant element chrome (#head, #summary, #help, #tables)
  await expect(card.getByTestId('timeline-failure-strip')).toContainText('#2', {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 2');
  await expect(timeline).toHaveAttribute('lang', 'ja');
  await expect(timeline).toHaveAttribute('compact', '');
  await expect(timeline.locator('#head')).toBeHidden();
  await expect(timeline.locator('#summary')).toBeHidden();
  await expect(timeline.locator('#help')).toBeHidden();
  await expect(timeline.locator('#tables')).toBeHidden();
  await expect(timeline.locator('#toolbar')).toBeHidden();
  // (cursorchange) and (stepselect) come back to the screen's signals
  await timeline.locator('#chart').focus();
  await page.keyboard.press('ArrowRight');
  await expect(card.getByTestId('timeline-readout')).toContainText(/カーソル: [\d.]+ ms/);
  await card.getByTestId('scenario-step-jump-1').click();
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 1');
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 1100 });
    await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: `${shots}/element-in-sample-ja.png` });
  }
  // Same-tab expanded overlay sits in the Top Layer above the shell header: "元に戻す" is unoccluded & clickable,
  // and Escape unpins a pinned chart cursor before closing the dialog on the next Escape.
  const expand = card.getByTestId('timeline-expand');
  const shell = card.getByTestId('timeline-shell');
  await expect(expand).toHaveText('大きく表示');
  await expand.click();
  await expect(shell).toHaveAttribute('role', 'dialog');
  await expect(expand).toHaveText('元に戻す');
  await expand.click();
  await expect(shell).not.toHaveAttribute('role', 'dialog');
  await expect(expand).toHaveText('大きく表示');

  await expand.click();
  await expect(shell).toHaveAttribute('role', 'dialog');
  await timeline.locator('#chart').focus();
  await page.keyboard.press('ArrowRight');
  await expect(card.getByTestId('timeline-readout')).toContainText(/カーソル: [\d.]+ ms/);
  await page.keyboard.press('Escape');
  await expect(shell).toHaveAttribute('role', 'dialog');
  await page.keyboard.press('Escape');
  await expect(shell).not.toHaveAttribute('role', 'dialog');
  await expect(expand).toHaveText('大きく表示');

  await toggle.click();
  await expect(timeline).toBeHidden();
  // Clicking "タイムラインで表示" on step 2 re-opens the timeline and focuses step 2
  await card.getByTestId('scenario-step-jump-2').click();
  await expect(timeline).toBeVisible();
  await expect(card.getByTestId('timeline-readout')).toContainText('選んだ手順: 2');
});

test('timeline: in an English GUI the link says Timeline and the page is in English', async ({
  page,
}) => {
  // The GUI's choice beats the browser's language (ja-JP here): the link passes it on with lang=.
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
