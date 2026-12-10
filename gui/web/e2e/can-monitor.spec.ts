// ライブ CAN トレース画面（/can）のブラウザ固有 E2E 試験。
// 詳細なフィルター・リングログ・J1939 再構成・検索パリティの単体網羅は gui/web/src/app/can/*.spec.ts と e2e/real/can-monitor.spec.ts で担保する。
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import { VIEWPORTS, findLayoutProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  choose,
  languageOf,
  openAdvancedOptions,
  openRun,
  start,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';

async function startRunWithCan(
  page: Page,
  file: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const response = await page.request.post('/api/run', {
    headers,
    data: { file, disable: [], ...extra },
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

test('live /can flow: idle CTA enables CAN recording on /run, streams Raw/J1939/Latest trace, and stays layout-clean', async ({
  page,
}) => {
  // 1. 実行なし（unattached）バナーからワンクリックで /run の CAN 記録を有効化
  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByRole('heading', { level: 1, name: 'CAN モニター' })).toBeVisible();
  await expect(page).toHaveTitle('CAN モニター - vehicle-sil');
  await expect(page.getByTestId('can-banner-unattached')).toBeVisible();
  await page.getByTestId('can-enable-recording-cta').click();
  await expect(page).toHaveURL(/\/(?:#.*)?$/);
  await expect(page.getByTestId('advanced-options')).toHaveJSProperty('open', true);
  await expect(page.getByTestId('record-can').locator('input[type="checkbox"]')).toBeChecked();
  expect(new URL(page.url()).searchParams.has('recordCan')).toBe(false);

  // 2. 記録オフの実行は not-recording バナーを表示
  await startRunWithCan(page, 'forever.yaml');
  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-banner-not-recording')).toHaveAttribute(
    'data-reason',
    'not-requested',
    { timeout: RUN_TIMEOUT },
  );
  await stopOnServer(page);

  // 3. /run で CAN 記録を有効にして開始 -> チップと /can のライブトレース・J1939・Latest を確認
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await choose(page, 'forever.yaml');
  await openAdvancedOptions(page);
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
  await expect(page.getByTestId('can-row').nth(1)).toContainText('0x0CF00400');

  // 実行画面に戻ると取得済みフレーム数がチップに反映
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await expect(page.getByTestId('run-can-count')).toContainText('CAN: 3 フレーム');
  await page.getByTestId('open-can-monitor').click();

  // J1939 モード切替 + Inspector + 追従一時停止 + Latest ビュー
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'j1939');
  await expect(page.getByTestId('can-j1939-excluded')).toContainText('11-bit 標準フレーム 1 件');
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await page.getByTestId('can-pause-follow').click();
  await expect(page.getByTestId('can-paused-banner')).toBeVisible();
  await page.getByTestId('can-resume-follow').click();
  await expect(page.getByTestId('can-paused-banner')).toHaveCount(0);
  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-table')).toBeVisible();

  for (const viewport of VIEWPORTS.filter((v) => [360, 1200].includes(v.width))) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  }
});

test('post-run Replay, local .timeline.json file upload, invalid ?timeline= rejection, and bidirectional Timeline <-> /can roundtrip', async ({
  page,
}) => {
  const runId = await startRunWithCan(page, 'simulation.yaml', {
    scenario: 'scenarios/fails.yaml',
    record_can: true,
  });

  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('timeline-open-can-failure')).toBeVisible({ timeout: RUN_TIMEOUT });

  // Failure strip -> /can?timeline=...&at=<failMs>
  await card.getByTestId('timeline-open-can-failure').click();
  await expect(page).toHaveURL(new RegExp(`/can\\?timeline=.*${runId}.*&at=`));
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.locator('[data-testid="can-row"][data-focus-nearest="true"]')).toHaveCount(1);
  await expect(page.getByTestId('can-inspector')).toBeVisible();

  // Select 20 ms frame -> jump back to Run Timeline -> return to /can at 20 ms
  await page.getByTestId('can-row').nth(1).click();
  await expect(page.getByTestId('inspector-time')).toHaveText('20.000');
  await expect(page.getByTestId('can-open-timeline-tab')).toHaveAttribute(
    'href',
    new RegExp(`^timeline/\\?src=%2Fapi%2Ftimeline%2F${runId}&at=20&lang=ja$`),
  );
  await page.getByTestId('can-open-timeline-at').click();
  await expect(page).toHaveURL(/\/\?at=20$/);
  await expect(page.getByTestId('scenario-card').getByTestId('timeline-readout')).toContainText(
    'カーソル: 20.0 ms',
    { timeout: RUN_TIMEOUT },
  );
  await page.getByTestId('timeline-open-can').click();
  await expect(page).toHaveURL(/\/can\?timeline=.*&at=20$/);
  await expect(page.getByTestId('can-focus-badge')).toContainText('20.000');

  // External/cross-origin ?timeline= rejected safely
  await page.goto(`/can?timeline=${encodeURIComponent('https://evil.example/api/timeline/1')}`);
  await expect(page.getByTestId('can-replay-error')).toBeVisible();
  await expect(page.getByTestId('can-replay-banner')).toHaveCount(0);

  // Local .timeline.json file upload via real <input type="file">
  const localTimeline = {
    vehicle_sil_timeline: 2,
    file: 'simulation.yaml',
    recorded_to_ms: 100,
    scenario: { file: 'scenarios/j1939.yaml', name: 'J1939 Local Upload', status: 'passed' },
    variables: [],
    steps: [],
    series: [],
    can_frames: [
      { at_ms: 0, network: 'J1939_CAN', id: 0x123, extended: false, dlc: 2, data: '0102' },
      { at_ms: 10, network: 'J1939_CAN', id: 0x18ef2100, extended: true, dlc: 4, data: 'AA112233' },
      { at_ms: 20, network: 'J1939_CAN', id: 0x18efff00, extended: true, dlc: 4, data: 'CC778899' },
      {
        at_ms: 30,
        network: 'J1939_CAN',
        id: 0x0cf00400,
        extended: true,
        dlc: 8,
        data: '0000001027000000',
      },
    ],
    limits: { dropped: [], can_dropped: [] },
  };
  await page.getByTestId('can-file-input').setInputFiles({
    name: 'local-upload.timeline.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(localTimeline)),
  });
  await expect(page.getByTestId('can-replay-banner')).toContainText('J1939 Local Upload');
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  await expect(page.getByTestId('can-row').nth(0).locator('[data-da-kind="specific"]')).toHaveText(
    '0x21',
  );
  await expect(page.getByTestId('can-row').nth(1).locator('[data-da-kind="global"]')).toHaveText(
    '0xFF',
  );
  await expect(page.getByTestId('can-row').nth(2).locator('[data-da-kind="none"]')).toHaveText('—');

  await page.getByTestId('can-back-live').click();
  await expect(page).toHaveURL(/\/can$/);
  await expect(page.getByTestId('can-replay-banner')).toHaveCount(0);
});

test('CAN replay auto-scrolls trace viewport on ?at= and fault quick-jump, and keeps 29-bit J1939 Timeline actions visible at 1440x900', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const total = 120;
  const allItems = Array.from({ length: total }, (_, idx) => {
    const seq = idx + 1;
    const atMs = idx * 10;
    return {
      seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      network: 'PowertrainCAN',
      id: 0x0cf00400,
      id_hex: '0x0CF00400',
      extended: true,
      dlc: 8,
      data: '1122334455667788',
      rtr: false,
      fd: false,
      j1939: {
        priority: 3,
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x00,
        sa_hex: '0x00',
        da: null,
        da_hex: null,
        da_kind: 'none',
        pdu1: false,
      },
    };
  });
  const retention = {
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: total * 32,
    chunk_count: 1,
    total_frames: total,
    retained_frames: total,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: total,
    oldest_at_ns: 0,
    latest_at_ns: (total - 1) * 10_000_000,
    oldest_ms: 0,
    latest_ms: (total - 1) * 10,
  };

  await page.route('**/api/timeline/run-scroll-e2e', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 1190,
        scenario: { name: 'CAN Replay Scroll', status: 'failed', failed_at_ms: 1190 },
        variables: [],
        steps: [
          {
            index: 1,
            kind: 'expect',
            status: 'failed',
            start_ms: 1190,
            at_ms: 1190,
            failed: { at_ms: 1190 },
          },
        ],
        series: [],
        faults: [
          {
            index: 0,
            placement: 'can_bus_simulator',
            network: 'PowertrainCAN',
            participant: 'Engine',
            direction: 'tx',
            requested_start_ms: 700,
            requested_end_ms: 900,
            effective_start_ms: 700,
            effective_end_ms: 900,
            end_reason: 'scheduled_end',
            applied: true,
            matched_controllers: 1,
            drop_counts: { tx_canceled: 12, rx_suppressed: 0 },
          },
        ],
        can_log: { format: 1, ...retention },
        can_frames: [],
        limits: { dropped: [] },
      }),
    }),
  );
  await page.route('**/api/runs/run-scroll-e2e/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention,
        networks: [
          {
            name: 'PowertrainCAN',
            total_frames: total,
            dropped_frames: 0,
            untimed_dropped: 0,
            dropped_from_ns: null,
            dropped_before_ns: null,
            dropped_from_ms: null,
            dropped_before_ms: null,
          },
        ],
      }),
    }),
  );
  await page.route('**/api/runs/run-scroll-e2e/can/buckets*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        from_ns: 0,
        to_ns: 1_190_000_000,
        from_ms: 0,
        to_ms: 1190,
        buckets: [{ from_ms: 0, to_ms: 1190, count: total }],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-scroll-e2e/can/frames*', (route) => {
    const url = new URL(route.request().url());
    const direction = url.searchParams.get('direction');
    const fromMs = url.searchParams.get('from_ms');
    const beforeSeq = url.searchParams.get('before_seq');
    let items = allItems;
    if (direction === 'forward' && fromMs !== null) {
      items = allItems.filter((item) => item.at_ms >= Number(fromMs));
    } else if (direction === 'backward' && beforeSeq !== null) {
      items = allItems.filter((item) => item.seq < Number(beforeSeq));
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['PowertrainCAN'],
        items,
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      }),
    });
  });

  await page.goto(`/can?timeline=api/timeline/run-scroll-e2e&at=1000#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();
  await expect(page.getByTestId('inspector-time')).toHaveText('1000.000');

  const expectRowVisibleInsideViewport = async (seq: number) => {
    const row = page.locator(`[data-testid="can-row"][data-seq="${seq}"]`);
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/selected/);
    await expect
      .poll(async () => {
        const vp = page.getByTestId('can-table-wrapper');
        const vpBox = await vp.boundingBox();
        const headerBox = await vp.locator('thead').boundingBox();
        const rowBox = await row.boundingBox();
        if (!vpBox || !rowBox) return false;
        const minY = headerBox ? headerBox.y + headerBox.height - 1 : vpBox.y;
        return rowBox.y >= minY && rowBox.y + rowBox.height <= vpBox.y + vpBox.height + 1;
      })
      .toBe(true);
  };

  await expect
    .poll(() => page.getByTestId('can-table-wrapper').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(200);
  await expectRowVisibleInsideViewport(101);

  const timelineBtn = page.getByTestId('can-open-timeline-tab');
  await expect(timelineBtn).toBeVisible();
  const btnBox = await timelineBtn.boundingBox();
  expect(btnBox).not.toBeNull();
  expect(btnBox!.y).toBeGreaterThanOrEqual(0);
  expect(btnBox!.y + btnBox!.height).toBeLessThanOrEqual(900);

  await page.getByTestId('can-fault-chip').first().click();
  await expect(page.getByTestId('inspector-time')).toHaveText('700.000');
  await expectRowVisibleInsideViewport(71);

  await page.getByTestId('can-replay-failure-btn').click();
  await expect(page.getByTestId('inspector-time')).toHaveText('1190.000');
  await expectRowVisibleInsideViewport(120);
});

test.describe('in English', () => {
  test.use({ locale: 'en-US' });

  test('renders the CAN monitor page with no Japanese text left', async ({ page }) => {
    await page.goto(`/can#token=${guiToken()}`);
    await expect(page.getByRole('heading', { level: 1, name: 'CAN monitor' })).toBeVisible();
    await expect(page).toHaveTitle('CAN monitor - vehicle-sil');
    await expect(page.getByTestId('can-banner-unattached')).toBeVisible();
    expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    await startRunWithCan(page, 'forever.yaml', { record_can: true });
    await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });
    await page.getByTestId('mode-j1939').click();
    await page.getByTestId('can-row').first().click();
    await expect(page.getByTestId('can-inspector')).toBeVisible();
    expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    await page.getByTestId('view-latest').click();
    await expect(page.getByTestId('can-latest-table')).toBeVisible();
    expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
  });
});
