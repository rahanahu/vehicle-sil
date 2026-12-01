// ライブ CAN トレース画面（/can）の E2E 試験。
import { Page, WebSocketRoute, expect, test } from './support/gui-test';
import { CONFIGS, REPLAY_LAUNCHER, guiToken, launchGuiServer } from './support/gui-server';
import { VIEWPORTS, findLayoutProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  choose,
  languageOf,
  openRun,
  start,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';

async function startRunWithCan(page: Page, file: string, recordCan: boolean): Promise<string> {
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const response = await page.request.post('/api/run', {
    headers,
    data: { file, disable: [], ...(recordCan ? { record_can: true } : {}) },
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { run_id: string };
  return body.run_id;
}

test.beforeEach(async ({ page, locale }) => {
  await openRun(page, languageOf(locale));
  await stopIfRunning(page, languageOf(locale));
});

test.afterEach(async ({ page }) => {
  await stopOnServer(page).catch(() => undefined);
});

test('shows unattached and not-recording banners, Run-page CAN chip, and live Raw CAN trace', async ({
  page,
}) => {
  // 1. 実行なし（unattached）は「トラフィックなし」ではなく未接続バナーを出す
  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByRole('heading', { level: 1, name: 'CAN モニター' })).toBeVisible();
  await expect(page).toHaveTitle('CAN モニター - vehicle-sil');
  await expect(page.getByTestId('can-banner-unattached')).toBeVisible();

  // 2. CAN 記録オフの実行は not-recording (not-requested) バナーを出す
  await startRunWithCan(page, 'forever.yaml', false);
  await expect(page.getByTestId('can-banner-not-recording')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-banner-not-recording')).toHaveAttribute(
    'data-reason',
    'not-requested',
  );
  await stopOnServer(page);

  // 3. 実行の画面で CAN 記録を有効にするとチップが出て、開始後にフレーム数と /can へのリンクが出る
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await choose(page, 'forever.yaml');
  await page.getByTestId('record-can').getByRole('checkbox').check();
  await expect(page.getByTestId('run-can-chip')).toBeVisible();
  await start(page);
  await expect(page.getByTestId('run-can-count')).toContainText('CAN 記録中', {
    timeout: RUN_TIMEOUT,
  });

  await page.getByTestId('open-can-monitor').click();
  await expect(page).toHaveURL(/\/can$/);
  await expect(page.getByTestId('can-observation-note')).toBeVisible();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  await expect(page.getByTestId('can-row').nth(0)).toContainText('0x123');
  await expect(page.getByTestId('can-row').nth(1)).toContainText('0x0CF00400');
  await expect(page.getByTestId('can-row').nth(2)).toContainText('0x18EAFF17');

  // 実行画面に戻ると取得済みのフレーム数がチップに表示される
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await expect(page.getByTestId('run-can-count')).toContainText('CAN: 3 フレーム');
  await page.getByTestId('open-can-monitor').click();
  await expect(page.getByTestId('can-row')).toHaveCount(3);

  // 狭い幅から広い幅まで崩れない
  for (const viewport of VIEWPORTS.filter((v) => [360, 1024, 1920].includes(v.width))) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  }
});

test('supports explicit J1939 mode, excluded STD count, Dest filters (Specific vs Global vs PDU2), and Inspector', async ({
  page,
}) => {
  let wsRoute: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    wsRoute = ws;
  });

  await page.goto(`/can#token=${guiToken()}`);
  const runId = await startRunWithCan(page, 'forever.yaml', true);
  await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });

  // 同一 PGN (0xEF00) で宛先 (Dest) が異なる 2 つの PDU1 Specific フレームを注入
  wsRoute?.send(
    JSON.stringify({
      type: 'can_frames',
      run_id: runId,
      networks: ['J1939_CAN'],
      frames: [
        [4, 15.0, 0, 0x18ef2100, 1, 4, 'AA112233'],
        [5, 20.0, 0, 0x18ef3300, 1, 4, 'BB445566'],
      ],
      latest_seq: 5,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    }),
  );
  await expect(page.getByTestId('can-row')).toHaveCount(5);

  // Raw CAN の絞り込み 0 件状態 + クリア
  await page.getByTestId('filter-can-id').fill('0x7FF');
  await expect(page.getByTestId('can-filtered-empty')).toContainText('5 件中 0 件');
  await page.getByTestId('can-filtered-clear').click();
  await expect(page.getByTestId('can-row')).toHaveCount(5);

  // 明示的に J1939 モードへ切替
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'j1939');
  await expect(page.getByTestId('can-j1939-excluded')).toContainText('11-bit 標準フレーム 1 件');
  await expect(page.getByTestId('can-row')).toHaveCount(4);

  // Dest = Global (0xFF / PDU1) -> PDU1 Global のみ（PDU2 は含まれない）
  await page.getByTestId('filter-j1939-dest-mode').click();
  await page.getByRole('option', { name: 'グローバル (0xFF / PDU1)' }).click();
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0xEA00');

  // Dest = None (PDU2) -> PDU2 のみ
  await page.getByTestId('filter-j1939-dest-mode').click();
  await page.getByRole('option', { name: 'なし (PDU2)' }).click();
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0xF004');

  // 同一 PGN (0xEF00) で個別 Dest = 0x33 に絞り込み -> 0x18EF3300 のみ一致
  await page.getByTestId('filter-j1939-pgn').fill('0xEF00');
  await page.getByTestId('filter-j1939-dest-mode').click();
  await page.getByRole('option', { name: '個別 (0x00..0xFE)' }).click();
  await page.getByTestId('filter-j1939-dest-addr').fill('0x33');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0x18EF3300');

  // 行クリックでインスペクター表示
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await expect(page.getByTestId('inspector-raw-id')).toContainText('0x18EF3300');
  await expect(page.getByTestId('inspector-pgn')).toContainText('0xEF00');
  await expect(page.getByTestId('inspector-da')).toContainText('0x33');
});

test('pauses follow without stopping capture, preserves inspector snapshot, and displays drop breakdown', async ({
  page,
}) => {
  let wsRoute: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    wsRoute = ws;
  });

  await page.goto(`/can#token=${guiToken()}`);
  const runId = await startRunWithCan(page, 'forever.yaml', true);
  await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });

  // 2 行目を選択してインスペクターを開く
  await page.getByTestId('can-row').nth(1).click();
  await expect(page.getByTestId('inspector-raw-id')).toContainText('0x0CF00400');

  // UI 追従を一時停止
  await page.getByTestId('can-pause-follow').click();
  await expect(page.getByTestId('can-paused-banner')).toBeVisible();

  // 一時停止中に新着フレームと欠落カウントが届く
  wsRoute?.send(
    JSON.stringify({
      type: 'can_frames',
      run_id: runId,
      networks: ['J1939_CAN'],
      frames: [
        [4, 15.0, 0, 0x201, 0, 2, '0102'],
        [5, 20.0, 0, 0x202, 0, 2, '0304'],
      ],
      latest_seq: 5,
      client_dropped: 2,
      has_more: false,
      dropped: {
        total: 10,
        queue: 3,
        stream: 2,
        untimed: 1,
        buffer: 4,
        by_network: {},
      },
    }),
  );

  // 表は 3 行のまま固定され、新着 +2 と欠落内訳が表示される
  await expect(page.getByTestId('can-paused-badge')).toContainText('+2');
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  await expect(page.getByTestId('can-dropped-banner')).toBeVisible();
  await expect(page.getByTestId('can-dropped-breakdown')).toContainText('3');
  await expect(page.getByTestId('can-dropped-breakdown')).toContainText('2');

  // 追従を再開すると 5 行すべて表示される
  await page.getByTestId('can-resume-follow').click();
  await expect(page.getByTestId('can-paused-banner')).toHaveCount(0);
  await expect(page.getByTestId('can-row')).toHaveCount(5);

  // バッファをクリアしても選択中のフレーム詳細は保持される
  await page.getByTestId('can-clear').click();
  await expect(page.getByTestId('can-row')).toHaveCount(0);
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await expect(page.getByTestId('inspector-raw-id')).toContainText('0x0CF00400');
});

test.describe('in English', () => {
  test.use({ locale: 'en-US' });

  test('renders the CAN monitor page with no Japanese text left', async ({ page }) => {
    const freshServer = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: CONFIGS,
      env: { REPLAY_TICK_MS: '20' },
      port: 0,
    });
    const base = new URL('/', freshServer.url).href;
    const headers = {
      Authorization: `Bearer ${freshServer.token}`,
      Origin: new URL(base).origin,
    };
    try {
      await page.goto(`${base}can#token=${freshServer.token}`);
      await expect(page.getByRole('heading', { level: 1, name: 'CAN monitor' })).toBeVisible();
      await expect(page).toHaveTitle('CAN monitor - vehicle-sil');
      await expect(page.getByTestId('can-banner-unattached')).toBeVisible();
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

      const response = await page.request.post(new URL('api/run', base).href, {
        headers,
        data: { file: 'forever.yaml', disable: [], record_can: true },
      });
      expect(response.status(), await response.text()).toBe(200);
      await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

      await page.getByTestId('mode-j1939').click();
      await expect(page.getByTestId('can-j1939-excluded')).toBeVisible();
      await page.getByTestId('can-row').first().click();
      await expect(page.getByTestId('can-inspector')).toBeVisible();
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
    } finally {
      await freshServer.stop();
    }
  });
});
