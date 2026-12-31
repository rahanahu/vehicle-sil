// 画面の言語: ブラウザ言語の自動検出、メニュー切替と localStorage 記憶、実行中切替での状態保持、訳欠損/404 時のフォールバック。
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import {
  RUN_TIMEOUT,
  WORDS,
  choose,
  chosenFile,
  openAdvancedOptions,
  openRun,
  press,
  result,
  selectRunTab,
  serverSession,
  start,
  startButton,
  stopButton,
  stopIfRunning,
} from './support/run-page';

test.use({ locale: 'en-US' });

async function switchTo(page: Page, name: '日本語' | 'English'): Promise<void> {
  await page.getByTestId('language-menu').click();
  const loaded = page.waitForEvent('load');
  await page.getByRole('menuitemradio', { name }).click();
  await loaded;
  const language = name === 'English' ? 'en' : 'ja';
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.getByRole('heading', { level: 1, name: WORDS[language].run })).toBeVisible();
}

test.describe('from /run', () => {
  test.beforeEach(async ({ page }) => {
    await openRun(page, 'en');
    await stopIfRunning(page, 'en');
  });

  test('the run screen and outside-connect UI render in English without Japanese leftovers', async ({
    page,
  }) => {
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByTestId('language-menu')).toHaveAccessibleName('Language: English');

    // Check error findings stay in launcher English
    await choose(page, 'check-error.yaml', 'en');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toHaveText(
      /Check: Failed \(errors: \d+, warnings: \d+, notes: \d+\)/,
    );
    await expect(page.getByTestId('blocked')).toContainText('Fix them before you start.');

    // Outside-connect card keeps English wording
    await choose(page, 'connect.yaml', 'en');
    await openAdvancedOptions(page);
    const card = page.getByTestId('config-card');
    await expect(card.getByRole('heading', { name: 'Connect outside' })).toBeVisible();
    const ethernet = page.getByTestId('connect-ETH_EXT');
    await expect(ethernet.getByRole('combobox', { name: 'Physical NIC' })).toHaveValue('none');
    await expect(ethernet.getByRole('combobox', { name: 'Virtual NIC' })).toHaveValue('none');
    expect(await card.innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    // Full run in English: status band, phase, result, log count
    await choose(page, 'simulation.yaml', 'en');
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('100');
    const session = await start(page);
    await selectRunTab(page, 'overview');
    await expect(result(page, session).getByTestId('result')).toContainText('Passed', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.getByTestId('outcome')).toContainText('Passed');
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-count')).toHaveText(/^\s*\d+ lines?\b/);
    expect(await page.locator('app-run-status').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
  });

  test('mid-run language switch persists in localStorage and keeps the active run alive across reload', async ({
    page,
  }) => {
    await choose(page, 'forever.yaml', 'en');
    const session = await start(page);
    await selectRunTab(page, 'logs');
    await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });

    await switchTo(page, '日本語');
    await expect(page.getByTestId('language-menu')).toBeFocused();
    expect(await page.evaluate(() => localStorage.getItem('vehicle-sil-gui-language'))).toBe('ja');
    const after = await serverSession(page);
    expect(after?.id).toBe(session);
    expect(after?.state).toBe('running');
    await expect(page.getByTestId('outcome')).toContainText('実行中');

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
    await expect(page.getByTestId('session-file')).toHaveText('forever.yaml');

    await press(stopButton(page));
    await selectRunTab(page, 'overview');
    await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  });

  test('unsent config and participant choices survive a language switch reload', async ({
    page,
  }) => {
    await switchTo(page, '日本語');
    await choose(page, 'simulation.yaml', 'ja');
    await selectRunTab(page, 'diagnostics');
    const logger = page.getByTestId('check-participant-Logger').getByRole('switch').first();
    await logger.click();
    await expect(logger).not.toBeChecked();
    await switchTo(page, 'English');
    expect(await page.evaluate(() => localStorage.getItem('vehicle-sil-gui-language'))).toBe('en');
    await selectRunTab(page, 'overview');
    await expect(chosenFile(page, 'en')).toHaveText('simulation.yaml');
    await selectRunTab(page, 'diagnostics');
    await expect(
      page.getByTestId('check-participant-Logger').getByRole('switch').first(),
    ).not.toBeChecked();
  });
});

test.describe('with translation route before initial load', () => {
  test('missing translations fall back per-entry to Japanese', async ({ page }) => {
    await page.route('**/locale/messages.en.json', async (route) => {
      const response = await route.fetch();
      const file = (await response.json()) as {
        translations: Record<string, { source: string; target: string | null }>;
      };
      for (const entry of Object.values(file.translations)) {
        if (entry.source === '開始') entry.target = null;
        if (entry.source === '構成ファイル') entry.target = '';
      }
      await route.fulfill({ response, json: file });
    });
    await page.goto(`/#token=${guiToken()}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Run' })).toBeVisible();
    await expect(startButton(page)).toHaveText(/開始/);
    await expect(page.getByRole('heading', { level: 2, name: '構成ファイル' })).toBeVisible();
  });

  test('404 translation bundle falls back cleanly to Japanese', async ({ page }) => {
    await page.route('**/locale/messages.en.json', (route) => route.fulfill({ status: 404 }));
    await page.goto(`/#token=${guiToken()}`);
    await expect(page.getByRole('heading', { level: 1, name: '実行' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  });
});
