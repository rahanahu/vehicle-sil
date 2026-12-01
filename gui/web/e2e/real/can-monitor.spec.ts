// 実ランチャー（vehicle_sil_launch）+ 実 ECU（Engine / Dashboard）によるライブ CAN トレース E2E 試験。
import { expect, test } from '@playwright/test';
import { guiToken } from '../support/gui-server';
import {
  RUN_TIMEOUT,
  choose,
  openRun,
  press,
  result,
  start,
  stopButton,
  stopIfRunning,
} from '../support/run-page';

test.beforeEach(async ({ page }) => {
  await openRun(page);
  await stopIfRunning(page);
});

test('streams real J1939 CAN frames live on /can, supports pause-follow and J1939 filter', async ({
  page,
}) => {
  await choose(page, 'forever.yaml');
  await page.getByTestId('record-can').getByRole('checkbox').check();
  await expect(page.getByTestId('run-can-chip')).toBeVisible();

  const runId = await start(page);
  await expect(page.getByTestId('run-can-count')).toContainText('CAN 記録中', {
    timeout: RUN_TIMEOUT,
  });

  await page.getByTestId('open-can-monitor').click();
  await expect(page).toHaveURL(/\/can$/);
  await expect(page.getByTestId('can-observation-note')).toBeVisible();

  // 実 ECU (Engine) からの J1939 フレームがライブで届くこと
  await expect
    .poll(async () => await page.getByTestId('can-row').count(), { timeout: RUN_TIMEOUT })
    .toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');

  // 追従停止（Pause follow）してもシミュレーションも記録も止まらず +N 件が増えること
  await page.getByTestId('can-pause-follow').click();
  await expect(page.getByTestId('can-paused-banner')).toBeVisible();
  const pausedLastSeq = Number(
    (await page.getByTestId('can-row').last().getAttribute('data-seq')) ?? '0',
  );
  await expect
    .poll(async () => (await page.getByTestId('can-paused-banner').textContent()) ?? '', {
      timeout: RUN_TIMEOUT,
    })
    .toMatch(/\+\d+/);
  // 追従停止中の末尾フレーム番号は増えない（300 行の描画上限に達していても検証可能）
  expect(Number((await page.getByTestId('can-row').last().getAttribute('data-seq')) ?? '0')).toBe(
    pausedLastSeq,
  );
  await page.getByTestId('can-resume-follow').click();
  await expect
    .poll(
      async () =>
        Number((await page.getByTestId('can-row').last().getAttribute('data-seq')) ?? '0'),
      { timeout: RUN_TIMEOUT },
    )
    .toBeGreaterThan(pausedLastSeq);

  // J1939 モードへ切り替え、PGN 0xFF10（Engine 送信）を表示・絞り込み・Inspector で生 CAN ID を確認できること
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'j1939');
  await page.getByTestId('filter-j1939-pgn').fill('0xFF10');
  await expect
    .poll(async () => await page.getByTestId('can-row').count(), { timeout: RUN_TIMEOUT })
    .toBeGreaterThanOrEqual(1);
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('can-inspector')).toContainText(/0x18FF1000/i);

  // Run 画面へ戻って停止すると終了状態になること
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await press(stopButton(page));
  await expect(result(page, runId)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-visibility-badge')).toContainText('終了');
});
