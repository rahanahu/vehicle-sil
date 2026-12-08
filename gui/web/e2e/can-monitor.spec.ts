// ライブ CAN トレース画面（/can）の E2E 試験。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Page, WebSocketRoute, expect, test } from './support/gui-test';
import { CONFIGS, REPLAY_LAUNCHER, guiToken, launchGuiServer } from './support/gui-server';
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

  // Dest = 0xFF (PDU1) -> PDU1 Global のみ（PDU2 は含まれない）
  await page.getByTestId('filter-j1939-dest-mode').selectOption('global');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0xEA00');

  // Dest = None (PDU2) -> PDU2 のみ
  await page.getByTestId('filter-j1939-dest-mode').selectOption('none');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0xF004');

  // 同一 PGN (0xEF00) で個別 Dest = 0x33 に絞り込み -> 0x18EF3300 のみ一致
  await page.getByTestId('filter-j1939-pgn').fill('0xEF00');
  await page.getByTestId('filter-j1939-dest-mode').selectOption('specific');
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

test('supports Latest Values view with dual-bus byte highlights, intervals, stale detection without false stale on pause, and J1939 fixed rows', async ({
  page,
}) => {
  let wsRoute: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message === 'string') {
        const parsed = JSON.parse(message) as {
          type?: string;
          event?: { event?: string };
          session?: { time?: unknown; launcher_state?: unknown } | null;
        };
        if (
          parsed.type === 'event' &&
          (parsed.event?.event === 'time' || parsed.event?.event === 'state')
        ) {
          return;
        }
        if ((parsed.type === 'hello' || parsed.type === 'session') && parsed.session) {
          parsed.session.time = null;
          parsed.session.launcher_state = null;
          ws.send(JSON.stringify(parsed));
          return;
        }
      }
      ws.send(message);
    });
    wsRoute = ws;
  });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-visibility-badge')).toBeVisible();
  await expect(page.getByTestId('can-banner-connecting')).toHaveCount(0);
  await expect(page.getByTestId('can-banner-disconnected')).toHaveCount(0);
  const runId = await startRunWithCan(page, 'forever.yaml', true);
  await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });

  // 同一 CAN ID (0x123) を 2 つのバスに流し、CAN_A のみペイロードを変更 + 同一 PGN の異なる Dest を追加
  wsRoute?.send(
    JSON.stringify({
      type: 'can_frames',
      run_id: runId,
      networks: ['CAN_A', 'CAN_B'],
      frames: [
        [4, 20.0, 0, 0x123, 0, 4, '11223344'],
        [5, 22.0, 1, 0x123, 0, 4, '11223344'],
        [6, 40.0, 0, 0x123, 0, 4, '11FF33EE'], // CAN_A bytes 1 & 3 changed; interval 20ms
        [7, 42.0, 1, 0x123, 0, 4, '11223344'], // CAN_B unchanged; interval 20ms
        [8, 45.0, 0, 0x18ef2100, 1, 4, 'AA010203'], // J1939 PDU1 Specific DA 0x21
        [9, 48.0, 0, 0x18ef3300, 1, 4, 'BB010203'], // J1939 PDU1 Specific DA 0x33
        [10, 55.0, 0, 0x18ef2100, 1, 4, 'AA990203'], // J1939 DA 0x21 byte 1 changed; interval 10ms
      ],
      latest_seq: 10,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    }),
  );

  // ID 別最新値ビューへ切替
  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-table')).toHaveAttribute('data-view', 'latest');
  await expect(page.getByTestId('can-latest-table')).toHaveAttribute('data-mode', 'raw');

  // 同一 CAN ID 0x123 でも CAN_A と CAN_B は別々の固定行として表示される
  const canARow = page
    .getByTestId('can-latest-row')
    .filter({ hasText: 'CAN_A' })
    .filter({ hasText: '0x123' });
  const canBRow = page
    .getByTestId('can-latest-row')
    .filter({ hasText: 'CAN_B' })
    .filter({ hasText: '0x123' });
  await expect(canARow).toHaveCount(1);
  await expect(canBRow).toHaveCount(1);

  // CAN_A のみ変化バイト (FF, EE) が強調され、回数・間隔・状態が表示される
  await expect(canARow.locator('.byte-changed')).toHaveText(['FF', 'EE']);
  await expect(canARow.getByTestId('latest-count')).toHaveText('2');
  await expect(canARow.getByTestId('latest-interval')).toHaveText('20.000');
  await expect(canARow.getByTestId('latest-status')).toHaveAttribute('data-status', 'changed');

  // CAN_B は変化バイトなし・更新中
  await expect(canBRow.locator('.byte-changed')).toHaveCount(0);
  await expect(canBRow.getByTestId('latest-count')).toHaveText('2');
  await expect(canBRow.getByTestId('latest-interval')).toHaveText('20.000');
  await expect(canBRow.getByTestId('latest-status')).toHaveAttribute('data-status', 'active');

  // 行クリックでインスペクターに最新値サマリー（前回データ・変化バイト数・受信回数・間隔）が表示される
  await canARow.click();
  await expect(page.getByTestId('inspector-latest-meta')).toBeVisible();
  await expect(page.getByTestId('inspector-prev-data')).toHaveText('11 22 33 44');
  await expect(page.getByTestId('inspector-changed-bytes')).toContainText('2');
  await expect(page.getByTestId('inspector-count')).toHaveText('2');
  await expect(page.getByTestId('inspector-interval')).toHaveText('20.000');

  // CAN_B だけ t=780ms まで更新し、仮想時刻を 800ms に進めると CAN_A のみ Stale になる
  wsRoute?.send(
    JSON.stringify({
      type: 'can_frames',
      run_id: runId,
      networks: ['CAN_A', 'CAN_B'],
      frames: [[11, 780.0, 1, 0x123, 0, 4, '11223344']],
      latest_seq: 11,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    }),
  );
  wsRoute?.send(
    JSON.stringify({
      type: 'event',
      stream_seq: 9001,
      run_id: runId,
      event: {
        event: 'state',
        seq: 9001,
        t_ms: 800,
        rev: 9001,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 'max',
        allowed: {},
      },
    }),
  );
  wsRoute?.send(
    JSON.stringify({
      type: 'event',
      stream_seq: 9002,
      run_id: runId,
      event: {
        event: 'time',
        seq: 9002,
        t_ms: 800,
        sim_ms: 800,
        actual_speed: 1,
        late_steps: 0,
        max_late_ms: 0,
        slipped_ms: 0,
        late_ms: 0,
      },
    }),
  );
  await expect(canARow.getByTestId('latest-status')).toHaveAttribute('data-status', 'stale');
  await expect(canBRow.getByTestId('latest-status')).toHaveAttribute('data-status', 'active');

  // シミュレーション一時停止中は仮想時刻が止まるため、健全な ID は誤停滞にならず、すでに途絶えた ID は停滞を維持する
  wsRoute?.send(
    JSON.stringify({
      type: 'event',
      stream_seq: 9003,
      run_id: runId,
      event: {
        event: 'state',
        seq: 9003,
        t_ms: 800,
        rev: 9003,
        phase: 'running',
        paused: true,
        paused_at_ms: 800,
        holding: false,
        speed: 'max',
        allowed: {},
      },
    }),
  );
  await expect(canARow.getByTestId('latest-status')).toHaveAttribute('data-status', 'stale');
  await expect(canBRow.getByTestId('latest-status')).toHaveAttribute('data-status', 'active');

  // J1939 モードの固定行: 同一 PGN (0xEF00) の異なる Dest (0x21 / 0x33) と PDU1 Global / PDU2 が別行に分かれる
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-latest-table')).toHaveAttribute('data-mode', 'j1939');
  await expect(page.getByTestId('can-latest-row')).toHaveCount(4);
  const da21Row = page.getByTestId('can-latest-row').filter({ hasText: '0x21' });
  await expect(da21Row.locator('.byte-changed')).toHaveText(['99']);
  await expect(da21Row.getByTestId('latest-count')).toHaveText('2');
  await expect(da21Row.getByTestId('latest-interval')).toHaveText('10.000');

  // 狭い幅から広い幅まで崩れない
  for (const viewport of VIEWPORTS.filter((v) => [360, 1024, 1920].includes(v.width))) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  }
});

test('supports post-run Replay from /api/timeline and local .timeline.json, Acceptance 3 J1939 Dest without DBC, and bidirectional Timeline <-> /can roundtrip', async ({
  page,
}) => {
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
    // 1. Run failing scenario with record_can enabled -> bidirectional Timeline -> /can -> Timeline roundtrip
    await page.goto(`${base}#token=${freshServer.token}`);
    await expect(page.getByRole('heading', { level: 1, name: '実行' })).toBeVisible();
    const runRes = await page.request.post(new URL('api/run', base).href, {
      headers,
      data: { file: 'simulation.yaml', scenario: 'scenarios/fails.yaml', record_can: true },
    });
    expect(runRes.status(), await runRes.text()).toBe(200);
    const { run_id: runId } = (await runRes.json()) as { run_id: string };

    const card = page.getByTestId('scenario-card');
    await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(card.getByTestId('timeline-open-can-failure')).toBeVisible({
      timeout: RUN_TIMEOUT,
    });
    await expect(card.getByTestId('timeline-open-can')).toBeVisible();

    // Click failure CAN jump -> navigates to /can?timeline=api/timeline/<runId>&at=<failMs>
    await card.getByTestId('timeline-open-can-failure').click();
    await expect(page).toHaveURL(new RegExp(`/can\\?timeline=.*${runId}.*&at=`));
    await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('can-focus-badge')).toBeVisible();
    await expect(page.getByTestId('can-row').first()).toBeVisible();
    await expect(page.locator('[data-testid="can-row"][data-focus-nearest="true"]')).toHaveCount(1);
    await expect(page.getByTestId('can-inspector')).toBeVisible();

    // Select frame at 20 ms (2nd row in stub scenario timeline) and jump back to Run Timeline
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

    // Return to /can from nav-controls "この時刻の CAN を開く" -> focuses 20 ms
    await expect(page.getByTestId('timeline-open-can')).toContainText('この時刻の CAN を開く');
    await page.getByTestId('timeline-open-can').click();
    await expect(page).toHaveURL(/\/can\?timeline=.*&at=20$/);
    await expect(page.getByTestId('can-focus-badge')).toContainText('20.000');

    // 2. Reject external/traversal ?timeline= with explicit error banner
    await page.goto(
      `${base}can?timeline=${encodeURIComponent('https://evil.example/api/timeline/1')}`,
    );
    await expect(page.getByTestId('can-replay-error')).toBeVisible();
    await expect(page.getByTestId('can-replay-banner')).toHaveCount(0);

    // 3. Acceptance 3: Load local .timeline.json with same-PGN Specific 0x21 / 0x33 vs Global 0xFF vs PDU2 — without DBC
    const acceptance3Timeline = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 100,
      scenario: { file: 'scenarios/j1939.yaml', name: 'J1939 Acceptance 3', status: 'passed' },
      variables: [],
      steps: [],
      series: [],
      can_frames: [
        { at_ms: 0, network: 'J1939_CAN', id: 0x123, extended: false, dlc: 2, data: '0102' },
        {
          at_ms: 10,
          network: 'J1939_CAN',
          id: 0x18ef2100,
          extended: true,
          dlc: 4,
          data: 'AA112233',
        },
        {
          at_ms: 20,
          network: 'J1939_CAN',
          id: 0x18ef3300,
          extended: true,
          dlc: 4,
          data: 'BB445566',
        },
        {
          at_ms: 30,
          network: 'J1939_CAN',
          id: 0x18efff00,
          extended: true,
          dlc: 4,
          data: 'CC778899',
        },
        {
          at_ms: 40,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '0000001027000000',
        },
        {
          at_ms: 50,
          network: 'J1939_CAN',
          id: 0x18ef2100,
          extended: true,
          dlc: 4,
          data: 'AA992233',
        },
      ],
      limits: { dropped: [], can_dropped: [] },
    };
    await page.getByTestId('can-file-input').setInputFiles({
      name: 'acceptance3.timeline.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(acceptance3Timeline)),
    });
    await expect(page.getByTestId('can-replay-banner')).toContainText('J1939 Acceptance 3');
    await expect(page.getByTestId('can-row')).toHaveCount(6);

    // Switch to explicit J1939 mode
    await page.getByTestId('mode-j1939').click();
    await expect(page.getByTestId('can-j1939-excluded')).toContainText('11-bit 標準フレーム 1 件');
    await expect(page.getByTestId('can-row')).toHaveCount(5);

    // Verify exact Dest rendering: 0x21, 0x33, 0xFF (never "(Global)"), and — (PDU2)
    await expect(
      page.getByTestId('can-row').nth(0).locator('[data-da-kind="specific"]'),
    ).toHaveText('0x21');
    await expect(
      page.getByTestId('can-row').nth(1).locator('[data-da-kind="specific"]'),
    ).toHaveText('0x33');
    await expect(page.getByTestId('can-row').nth(2).locator('[data-da-kind="global"]')).toHaveText(
      '0xFF',
    );
    await expect(page.getByTestId('can-row').nth(3).locator('[data-da-kind="none"]')).toHaveText(
      '—',
    );

    // Same PGN 0xEF00: Global (0xFF) excludes PDU2 and Specific
    await page.getByTestId('filter-j1939-pgn').fill('0xEF00');
    await page.getByTestId('filter-j1939-dest-mode').selectOption('global');
    await expect(page.getByTestId('can-row')).toHaveCount(1);
    await expect(page.getByTestId('can-row').first()).toContainText('0x18EFFF00');

    // Same PGN 0xEF00: Specific 0x33 matches only 0x18EF3300
    await page.getByTestId('filter-j1939-dest-mode').selectOption('specific');
    await page.getByTestId('filter-j1939-dest-addr').fill('0x33');
    await expect(page.getByTestId('can-row')).toHaveCount(1);
    await expect(page.getByTestId('can-row').first()).toContainText('0x18EF3300');

    // Clear filters and verify Latest Values in replay keeps 0x21/0x33/0xFF/PDU2 in separate fixed rows
    await page.getByTestId('clear-filters').click();
    await page.getByTestId('view-latest').click();
    await expect(page.getByTestId('can-latest-row')).toHaveCount(4);

    // Return to live mode cleanly
    await page.getByTestId('can-back-live').click();
    await expect(page).toHaveURL(/\/can$/);
    await expect(page.getByTestId('can-replay-banner')).toHaveCount(0);
  } finally {
    await freshServer.stop();
  }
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

      await page.getByTestId('view-latest').click();
      await expect(page.getByTestId('can-latest-table')).toBeVisible();
      await page.getByTestId('can-latest-row').first().click();
      await expect(page.getByTestId('inspector-latest-meta')).toBeVisible();
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

      await page.getByTestId('mode-raw').click();
      await expect(page.getByTestId('can-latest-table')).toHaveAttribute('data-mode', 'raw');
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

      // Replay mode & invalid URL banner in English must also contain no Japanese text
      await page.goto(
        `${base}can?timeline=${encodeURIComponent('https://evil.example/api/timeline/1')}`,
      );
      await expect(page.getByTestId('can-replay-error')).toBeVisible();
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

      // Stop forever.yaml on freshServer before starting the failing scenario run
      const sessResp = await page.request.get(new URL('api/session', base).href, { headers });
      expect(sessResp.status()).toBe(200);
      const sessJson = (await sessResp.json()) as {
        instance: string;
        session: { id: string; state: string } | null;
      };
      if (sessJson.session && sessJson.session.state === 'running') {
        await page.request.post(new URL('api/stop-session', base).href, {
          headers,
          data: { run_id: sessJson.session.id, instance: sessJson.instance, force: true },
        });
        await expect
          .poll(async () => {
            const r = await page.request.get(new URL('api/session', base).href, { headers });
            const j = (await r.json()) as { session: { state: string } | null };
            return j.session?.state;
          })
          .not.toBe('running');
      }

      const failRun = await page.request.post(new URL('api/run', base).href, {
        headers,
        data: { file: 'simulation.yaml', scenario: 'scenarios/fails.yaml', record_can: true },
      });
      expect(failRun.status(), await failRun.text()).toBe(200);
      const { run_id: failId } = (await failRun.json()) as { run_id: string };
      await page.goto(`${base}`);
      const card = page.getByTestId('scenario-card');
      await expect(card.getByTestId('timeline-open-can-failure')).toBeVisible({
        timeout: RUN_TIMEOUT,
      });
      expect(await card.innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
      await card.getByTestId('timeline-open-can-failure').click();
      await expect(page).toHaveURL(new RegExp(`/can\\?timeline=.*${failId}`));
      await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
      await expect(page.getByTestId('can-inspector')).toBeVisible();
      expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
    } finally {
      await freshServer.stop();
    }
  });
});

test('attaches to external SIL Kit registry via mocked /api/can-monitor, shows untimed frames, disconnects, and displays 409 error banner', async ({
  page,
}) => {
  let wsRoute: WebSocketRoute | undefined;
  let attachCalls = 0;

  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    wsRoute = ws;
  });

  await page.route('**/api/app', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      launcher?: { version?: { features?: string[] } | null };
    };
    const features = body.launcher?.version?.features;
    if (Array.isArray(features) && !features.includes('can-monitor')) {
      features.push('can-monitor');
    }
    await route.fulfill({ response, json: body });
  });

  const spuriousMonitorRunQueries: string[] = [];
  await page.route('**/api/runs/can-monitor-1/can/**', async (route) => {
    spuriousMonitorRunQueries.push(route.request().url());
    await route.continue();
  });

  const monitorMeta = {
    id: 'can-monitor-1',
    registry_uri: 'silkit://127.0.0.1:8500',
    networks: ['CAN1'],
    participant_name: null,
    state: 'recording',
    error: null,
  };
  const recordingCan = {
    state: 'recording',
    reason: null,
    networks: ['CAN1'],
    total_frames: 1,
    kept_frames: 1,
    oldest_seq: 1,
    latest_seq: 1,
    dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
  };

  await page.route('**/api/can-monitor', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    attachCalls += 1;
    if (attachCalls === 1) {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'already-running',
            message:
              'a simulation run is active: stop the run before attaching an external CAN monitor',
            detail: null,
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'mock-inst',
        monitor: { ...monitorMeta, can: recordingCan },
      }),
    });
    wsRoute?.send(
      JSON.stringify({
        type: 'can_status',
        stream_seq: 90001,
        run_id: 'can-monitor-1',
        can: recordingCan,
        monitor: monitorMeta,
      }),
    );
    wsRoute?.send(
      JSON.stringify({
        type: 'can_frames',
        run_id: 'can-monitor-1',
        networks: ['CAN1'],
        frames: [[1, null, 0, 0x123, 4, 8, '0102030405060708']],
        dropped: recordingCan.dropped,
        client_dropped: 0,
        latest_seq: 1,
        has_more: false,
      }),
    );
  });

  await page.route('**/api/can-monitor/stop', async (route) => {
    const endedCan = { ...recordingCan, state: 'ended' };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'mock-inst',
        monitor: { ...monitorMeta, state: 'ended', can: endedCan },
      }),
    });
    wsRoute?.send(
      JSON.stringify({
        type: 'can_status',
        stream_seq: 90002,
        run_id: 'can-monitor-1',
        can: endedCan,
        monitor: { ...monitorMeta, state: 'ended' },
      }),
    );
  });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-external-toggle')).toBeVisible();
  await page.getByTestId('can-external-toggle').click();
  await expect(page.getByTestId('can-external-panel')).toBeVisible();

  await page.getByTestId('can-external-uri').fill('silkit://127.0.0.1:8500');
  await page.getByTestId('can-external-networks').fill('CAN1');

  // 1. Mutually-exclusive 409 surfaces explicit error banner
  await page.getByTestId('can-external-connect').click();
  await expect(page.getByTestId('can-external-error')).toBeVisible();
  await expect(page.getByTestId('can-external-error')).toContainText('a simulation run is active');

  // 2. Successful attach shows external provenance, untimed frame '—', untimed info note, and hides CanDensityBar
  await page.getByTestId('can-external-connect').click();
  await expect(page.getByTestId('can-external-error')).toBeHidden();
  await expect(page.locator('app-can-density-bar')).toBeHidden();
  await expect(page.getByTestId('can-external-provenance')).toContainText(
    'silkit://127.0.0.1:8500',
  );
  await expect(page.getByTestId('can-untimed-note')).toBeVisible();
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toContainText('0x123');
  await expect(page.getByTestId('can-row').first()).toContainText('—');

  // 3. Disconnect transitions cleanly to ended state without issuing /api/runs/can-monitor-1/can/* queries
  await page.getByTestId('can-external-disconnect').click();
  await expect(page.getByTestId('can-external-connect')).toBeVisible();
  await expect(page.getByTestId('can-banner-ended')).toBeVisible();
  expect(spuriousMonitorRunQueries).toEqual([]);
});

test('suppresses false drop banner for ring_log_backed live runs (>4k frames) and serves accurate >20k server .canlog replay Latest view', async ({
  page,
}) => {
  const wsSent: string[] = [];
  let wsRoute: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    wsRoute = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type) wsSent.push(msg.type);
      if (msg.type === 'auth') {
        const ok = { ok: true, reason: null, message: null, caution: null };
        ws.send(
          JSON.stringify({
            type: 'hello',
            vehicle_sil_gui: 5,
            version: '0.1.0',
            instance: 'e2e-ssot',
            stream_seq: 1,
            runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
            allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
            replay: null,
            session: {
              id: 'run-ring-e2e',
              run_t0_ms: 0,
              file: 'simulation.yaml',
              speed: 'max',
              state: 'running',
              phase: 'running',
              stop: 'none',
              last_seq: 1,
              last_t_ms: 0,
              time: null,
              last_command: null,
              launcher_state: null,
              allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
              timeline_url: null,
              intent: { record_can: true },
              check: null,
              participants: [],
              findings: [],
              result: null,
              launcher: {
                mode: 'cold',
                pid: 1,
                running: true,
                process_alive: true,
                exit_code: null,
                signal: null,
                silent_s: null,
              },
              log: {},
              problems: [],
              problems_omitted: 0,
              scenario: null,
              can: {
                state: 'recording',
                reason: null,
                networks: ['CAN0'],
                total_frames: 4500,
                kept_frames: 4000,
                oldest_seq: 501,
                latest_seq: 4500,
                ring_log_backed: true,
                dropped: {
                  total: 500,
                  queue: 0,
                  stream: 0,
                  untimed: 0,
                  buffer: 500,
                  by_network: {},
                },
              },
            },
          }),
        );
        ws.send(
          JSON.stringify({ type: 'synced', stream_seq: 2, run_id: 'run-ring-e2e', last_seq: 1 }),
        );
      } else if (msg.type === 'watch_can') {
        ws.send(
          JSON.stringify({
            type: 'can_frames',
            run_id: 'run-ring-e2e',
            networks: ['CAN0'],
            frames: [[4500, 450.0, 0, 0x100, 0, 2, '1122']],
            dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
            client_dropped: 0,
            kept_frames: 4000,
            oldest_seq: 501,
            latest_seq: 4500,
            has_more: false,
          }),
        );
      }
    });
  });

  const retention25k = {
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 1_000_000,
    chunk_count: 10,
    total_frames: 25_000,
    retained_frames: 25_000,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 25_000,
    oldest_at_ns: 100_000,
    latest_at_ns: 2_500_000_000,
    oldest_ms: 0.1,
    latest_ms: 2500.0,
  };
  await page.route('**/api/runs/run-ring-e2e/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention: {
          ...retention25k,
          recording: true,
          closed: false,
          total_frames: 4500,
          retained_frames: 4500,
          latest_seq: 4500,
          latest_ms: 450.0,
        },
        networks: [],
      }),
    }),
  );
  await page.route('**/api/runs/run-ring-e2e/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retention25k,
        from_ns: 0,
        to_ns: 450_000_000,
        from_ms: 0,
        to_ms: 450,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/timeline/run-25k-e2e', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 2500,
        scenario: { file: 'scenarios/long.yaml', name: 'e2e 25k canlog', status: 'passed' },
        variables: [],
        steps: [],
        series: [],
        limits: {
          dropped: [],
          can_dropped: [{ network: 'CAN0', dropped: 5000, untimed_dropped: 0 }],
        },
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 25_000,
          retained_frames: 25_000,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 25_000,
          oldest_ms: 0.1,
          latest_ms: 2500.0,
        },
        can_frames: [
          { at_ms: 1.0, network: 'CAN0', id: 0x100, extended: false, dlc: 1, data: '00' },
        ],
      }),
    }),
  );
  await page.route('**/api/runs/run-25k-e2e/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention: retention25k,
        networks: [
          {
            name: 'CAN0',
            total_frames: 25_000,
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
  await page.route('**/api/runs/run-25k-e2e/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retention25k,
        from_ns: 100_000,
        to_ns: 2_500_000_000,
        from_ms: 0.1,
        to_ms: 2500.0,
        buckets: [
          {
            from_ns: 100_000,
            to_ns: 2_500_000_000,
            from_ms: 0.1,
            to_ms: 2500.0,
            count: 25_000,
            first_seq: 1,
            last_seq: 25_000,
          },
        ],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  let latestRequests = 0;
  await page.route('**/api/runs/run-25k-e2e/can/latest', (route) => {
    latestRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retention25k,
        entries: [
          {
            latest: {
              seq: 500,
              at_ns: 50_000_000,
              at_ms: 50.0,
              network: 'CAN0',
              id: 0x180,
              id_hex: '0x180',
              extended: false,
              dlc: 2,
              data: '18F4',
              rtr: false,
              fd: false,
              j1939: null,
            },
            prev_data: '1800',
            count: 251,
            last_interval_ms: 0.2,
            last_at_ms: 50.0,
          },
          {
            latest: {
              seq: 24_999,
              at_ns: 2_499_900_000,
              at_ms: 2499.9,
              network: 'CAN0',
              id: 0x100,
              id_hex: '0x100',
              extended: false,
              dlc: 1,
              data: 'FF',
              rtr: false,
              fd: false,
              j1939: null,
            },
            prev_data: 'FE',
            count: 24_748,
            last_interval_ms: 0.1,
            last_at_ms: 2499.9,
          },
          {
            latest: {
              seq: 25_000,
              at_ns: 2_500_000_000,
              at_ms: 2500.0,
              network: 'CAN0',
              id: 0x777,
              id_hex: '0x777',
              extended: false,
              dlc: 2,
              data: 'BEEF',
              rtr: false,
              fd: false,
              j1939: null,
            },
            prev_data: null,
            count: 1,
            last_interval_ms: null,
            last_at_ms: 2500.0,
          },
        ],
        overflow: 0,
      }),
    });
  });
  await page.route('**/api/runs/run-25k-e2e/can/frames**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retention25k,
        networks: ['CAN0'],
        items: [
          {
            seq: 24_999,
            at_ns: 2_499_900_000,
            at_ms: 2499.9,
            network: 'CAN0',
            id: 0x100,
            id_hex: '0x100',
            extended: false,
            dlc: 1,
            data: 'FF',
            rtr: false,
            fd: false,
            j1939: null,
          },
          {
            seq: 25_000,
            at_ns: 2_500_000_000,
            at_ms: 2500.0,
            network: 'CAN0',
            id: 0x777,
            id_hex: '0x777',
            extended: false,
            dlc: 2,
            data: 'BEEF',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: true,
        scan_limited: false,
        cursor_seq: 24_999,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      }),
    }),
  );

  // 1. Live ring_log_backed run with 4,500 frames (500 Python WS-tail evictions): 0 false red drop banner!
  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-total-frames')).toContainText('4500');
  await expect(page.getByTestId('can-dropped-banner')).toHaveCount(0);
  expect(wsRoute).toBeDefined();

  // 2. Navigate to >20k server .canlog replay: density bar shown, 0 false drop banner, post-20k Latest accurate, unwatch_can sent
  await page.goto('/can?timeline=api/timeline/run-25k-e2e');
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();
  await expect(page.getByTestId('can-density-bar')).toBeVisible();
  await expect(page.getByTestId('can-dropped-banner')).toHaveCount(0);
  await expect(page.getByTestId('can-total-frames')).toContainText('25000');
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  // Trace-only open must not eagerly fetch /can/latest.
  expect(latestRequests).toBe(0);

  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-row')).toHaveCount(3);
  expect(latestRequests).toBe(1);
  await expect(page.getByTestId('can-latest-row').nth(0)).toHaveAttribute('data-status', 'stale');
  await expect(page.getByTestId('can-latest-row').nth(0)).toContainText('0x180');
  await expect(page.getByTestId('can-latest-row').nth(1)).toContainText('FF');
  await expect(page.getByTestId('can-latest-row').nth(2)).toContainText('0x777');
  await expect(
    page.getByTestId('can-latest-row').nth(2).getByTestId('latest-data').locator('.byte'),
  ).toHaveText(['BE', 'EF']);

  // Switching away to Trace and back to Latest on the same run must not re-fetch /can/latest.
  await page.getByTestId('view-trace').click();
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-row')).toHaveCount(3);
  expect(latestRequests).toBe(1);

  // 3. Return to live -> re-subscribes watch_can and restores live view cleanly without false drop banner
  await page.getByTestId('can-back-live').click();
  await expect(page.getByTestId('can-replay-banner')).toHaveCount(0);
  await expect(page.getByTestId('can-dropped-banner')).toHaveCount(0);
  await expect.poll(() => wsSent.filter((t) => t === 'watch_can').length).toBeGreaterThanOrEqual(2);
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
        scenario: {
          name: 'CAN Replay Scroll & J1939 Inspector',
          status: 'failed',
          failed_at_ms: 1190,
        },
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
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: total,
          retained_frames: total,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: total,
          oldest_ms: 0,
          latest_ms: (total - 1) * 10,
        },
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
      const threshold = Number(fromMs);
      items = allItems.filter((item) => item.at_ms >= threshold);
    } else if (direction === 'backward' && beforeSeq !== null) {
      const limitSeq = Number(beforeSeq);
      items = allItems.filter((item) => item.seq < limitSeq);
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

  // Initial ?at=1000 scrolls the left trace viewport so row #101 is visible inside it.
  await expect
    .poll(() => page.getByTestId('can-table-wrapper').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(200);
  await expectRowVisibleInsideViewport(101);

  // 29-bit J1939 decode is shown AND the Timeline action button stays inside the 1440x900 viewport without page scroll.
  await expect(page.getByTestId('inspector-j1939')).toBeVisible();
  const timelineBtn = page.getByTestId('can-open-timeline-tab');
  await expect(timelineBtn).toBeVisible();
  const btnBox = await timelineBtn.boundingBox();
  expect(btnBox).not.toBeNull();
  expect(btnBox!.y).toBeGreaterThanOrEqual(0);
  expect(btnBox!.y + btnBox!.height).toBeLessThanOrEqual(900);

  // Clicking the Fault quick-jump chip jumps to 700 ms (row #71) and scrolls the trace table to show row #71.
  await page.getByTestId('can-fault-chip').first().click();
  await expect(page.getByTestId('inspector-time')).toHaveText('700.000');
  await expectRowVisibleInsideViewport(71);

  // Clicking the Failure time button jumps to the very last frame (1190 ms, row #120) without clipping below the viewport.
  await page.getByTestId('can-replay-failure-btn').click();
  await expect(page.getByTestId('inspector-time')).toHaveText('1190.000');
  await expectRowVisibleInsideViewport(120);
});

test('idle /can banner matches Run screen Advanced options wording and one-click enables CAN recording on /run', async ({
  page,
}) => {
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'auth') {
        const ok = { ok: true, reason: null, message: null, caution: null };
        ws.send(
          JSON.stringify({
            type: 'hello',
            vehicle_sil_gui: 5,
            version: '0.1.0',
            instance: 'e2e-idle-cta',
            stream_seq: 1,
            runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
            allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
            replay: null,
            session: null,
          }),
        );
        ws.send(JSON.stringify({ type: 'synced', stream_seq: 2, run_id: null, last_seq: 0 }));
      }
    });
  });

  await page.goto(`/can#token=${guiToken()}`);
  const banner = page.getByTestId('can-banner-unattached');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/詳細オプション|Advanced options/);
  await expect(banner).toContainText(
    /仮想時刻付き CAN フレームを記録|Record virtual-time CAN frames/,
  );

  const cta = page.getByTestId('can-enable-recording-cta');
  await expect(cta).toBeVisible();
  await cta.click();

  await expect(page).toHaveURL(/\/(?:#.*)?$/);
  await expect(page.getByTestId('advanced-options')).toHaveJSProperty('open', true);
  await expect(page.getByTestId('record-can').locator('input[type="checkbox"]')).toBeChecked();
  expect(new URL(page.url()).searchParams.has('recordCan')).toBe(false);
});

test.describe('live 5k latest in English', () => {
  test.use({ locale: 'en-US' });

  test('live ring_log_backed 5,000-frame Latest view shows authoritative /can/latest (1x 0x123 + 4,999x 0x456) and distinguishes 4k live window from ring eviction in EN', async ({
    page,
  }) => {
    const retention5k = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 16_777_216,
      retained_bytes: 120_000,
      chunk_count: 3,
      total_frames: 5_000,
      retained_frames: 5_000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5_000,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 10_000_000,
      oldest_ms: 10.0,
      latest_ms: 10.0,
    };
    let currentRetention = retention5k;

    await page.route('**/api/runs/run-5k-e2e/can/summary', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ format: 1, retention: currentRetention, networks: [] }),
      }),
    );
    await page.route('**/api/runs/run-5k-e2e/can/buckets*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: retention5k,
          from_ns: 10_000_000,
          to_ns: 10_000_000,
          from_ms: 10.0,
          to_ms: 10.0,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        }),
      }),
    );
    await page.route('**/api/runs/run-5k-e2e/can/latest*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: retention5k,
          entries: [
            {
              latest: {
                seq: 1,
                at_ns: 10_000_000,
                at_ms: 10.0,
                network: 'CAN1',
                id: 0x123,
                id_hex: '0x123',
                extended: false,
                dlc: 4,
                data: '12300001',
                rtr: false,
                fd: false,
                j1939: null,
              },
              prev_data: null,
              prev_dlc: null,
              count: 1,
              last_interval_ms: null,
              last_at_ms: 10.0,
            },
            {
              latest: {
                seq: 5_000,
                at_ns: 10_000_000,
                at_ms: 10.0,
                network: 'CAN1',
                id: 0x456,
                id_hex: '0x456',
                extended: false,
                dlc: 8,
                data: '4560138700000000',
                rtr: false,
                fd: false,
                j1939: null,
              },
              prev_data: '45601386',
              prev_dlc: 4,
              count: 4_999,
              last_interval_ms: 0.0,
              last_at_ms: 10.0,
            },
          ],
          overflow: 5,
        }),
      }),
    );

    let serverWs: { send(payload: string): void } | null = null;
    await page.routeWebSocket(/\/ws$/, (ws) => {
      serverWs = ws;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'auth') {
          const ok = { ok: true, reason: null, message: null, caution: null };
          ws.send(
            JSON.stringify({
              type: 'hello',
              vehicle_sil_gui: 5,
              version: '0.1.0',
              instance: 'e2e-5k',
              stream_seq: 1,
              runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
              allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
              replay: null,
              session: {
                id: 'run-5k-e2e',
                run_t0_ms: 0,
                file: 'simulation.yaml',
                speed: 'max',
                state: 'running',
                phase: 'running',
                stop: 'none',
                last_seq: 1,
                last_t_ms: 10,
                time: {
                  sim_ms: 10,
                  paused: true,
                  pause_at_ms: null,
                  speed: 'max',
                  actual_speed: null,
                },
                last_command: null,
                launcher_state: null,
                allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
                timeline_url: null,
                intent: { record_can: true },
                check: null,
                participants: [],
                findings: [],
                result: null,
                launcher: {
                  mode: 'cold',
                  pid: 1,
                  running: true,
                  process_alive: true,
                  exit_code: null,
                  signal: null,
                  silent_s: null,
                },
                log: {},
                problems: [],
                problems_omitted: 0,
                scenario: null,
                can: {
                  state: 'recording',
                  reason: null,
                  networks: ['CAN1'],
                  total_frames: 5_000,
                  kept_frames: 4_000,
                  oldest_seq: 1_001,
                  latest_seq: 5_000,
                  ring_log_backed: true,
                  dropped: {
                    total: 1_000,
                    queue: 0,
                    stream: 0,
                    untimed: 0,
                    buffer: 1_000,
                    by_network: {},
                  },
                },
              },
            }),
          );
          ws.send(
            JSON.stringify({ type: 'synced', stream_seq: 2, run_id: 'run-5k-e2e', last_seq: 1 }),
          );
        } else if (msg.type === 'watch_can') {
          ws.send(
            JSON.stringify({
              type: 'can_frames',
              run_id: 'run-5k-e2e',
              networks: ['CAN1'],
              frames: [[5_000, 10.0, 0, 0x456, 0, 4, '45601387']],
              dropped: {
                total: 1_000,
                queue: 0,
                stream: 0,
                untimed: 0,
                buffer: 1_000,
                by_network: {},
              },
              client_dropped: 0,
              kept_frames: 4_000,
              oldest_seq: 1_001,
              latest_seq: 5_000,
              has_more: false,
            }),
          );
        }
      });
    });

    await page.goto(`/can#token=${guiToken()}`);
    await expect(page.getByTestId('can-retention-evicted')).toHaveCount(0);
    const windowNotice = page.getByTestId('can-client-evicted');
    await expect(windowNotice).toBeVisible();
    await expect(windowNotice).toHaveAttribute('data-eviction-kind', 'display-window');
    await expect(windowNotice).toContainText('1000');
    await expect(windowNotice).toContainText('remain retained in the recording ring', {
      ignoreCase: true,
    });

    await page.getByTestId('view-latest').click();
    await expect(page.getByTestId('can-latest-scope')).toHaveAttribute('data-scope', 'ring-full');
    await expect(page.getByTestId('can-latest-scope')).toContainText('Full retained ring');
    await expect(page.getByTestId('can-latest-overflow')).toContainText(
      'skipped 5 frame(s) from untracked IDs',
    );

    const rows = page.getByTestId('can-latest-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('0x123');
    await expect(rows.nth(0).getByTestId('latest-count')).toHaveText('1');
    await expect(rows.nth(1)).toContainText('0x456');
    await expect(rows.nth(1).getByTestId('latest-count')).toHaveText('4999');
    await expect(rows.nth(1).locator('td').nth(3).locator('.byte')).toHaveClass(/byte-changed/);
    await rows.nth(1).click();
    await expect(page.getByTestId('inspector-changed-bytes')).toContainText('DLC changed');

    // Switch back to Trace view and push a small-ring eviction update -> Trace view refreshes summary & shows recording-ring eviction!
    await page.getByTestId('view-trace').click();
    currentRetention = {
      ...retention5k,
      max_bytes: 65_536,
      total_frames: 6_500,
      retained_frames: 1_500,
      dropped_frames: 5_000,
      oldest_seq: 5_001,
      latest_seq: 6_500,
      oldest_at_ns: 15_000_000,
      latest_at_ns: 20_000_000,
      oldest_ms: 15.0,
      latest_ms: 20.0,
    };
    serverWs!.send(
      JSON.stringify({
        type: 'can_frames',
        run_id: 'run-5k-e2e',
        networks: ['CAN1'],
        frames: [[6_500, 20.0, 0, 0x456, 0, 8, '4560196400000000']],
        dropped: { total: 2_500, queue: 0, stream: 0, untimed: 0, buffer: 2_500, by_network: {} },
        client_dropped: 0,
        kept_frames: 4_000,
        oldest_seq: 2_501,
        latest_seq: 6_500,
        has_more: false,
      }),
    );
    const evictedBanner = page.getByTestId('can-retention-evicted');
    await expect(evictedBanner).toBeVisible();
    await expect(evictedBanner).toHaveAttribute('data-eviction-kind', 'recording-ring');
    await expect(evictedBanner).toContainText('permanently evicted 5000 older frame(s)');
    await expect(windowNotice).toContainText('scrolled past the 4,000-frame live display window');

    // 404 timeline replay does not display a stale inline-timeline scope badge
    await page.route('**/api/timeline/run-missing-404', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'not-found', message: 'not found' } }),
      }),
    );
    await page.goto(`/can?timeline=api/timeline/run-missing-404&view=latest#token=${guiToken()}`);
    await expect(page.getByTestId('can-replay-error')).toBeVisible();
    await expect(page.getByTestId('can-latest-scope')).toHaveCount(0);
  });
});

test('keeps local and server CAN replay search results identical across multi-page recordings, leading zeros, scan_limited, unscanned ranges, and stale responses', async ({
  page,
}) => {
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'auth') {
        const ok = { ok: true, reason: null, message: null, caution: null };
        ws.send(
          JSON.stringify({
            type: 'hello',
            vehicle_sil_gui: 5,
            version: '0.1.0',
            instance: 'e2e-search-parity',
            stream_seq: 1,
            runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
            allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
            replay: null,
            session: null,
          }),
        );
      }
    });
  });

  const decodePgn = (id: number) => {
    const u = (id >>> 0) & 0x1fffffff;
    const edp = (u >>> 25) & 1;
    const dp = (u >>> 24) & 1;
    const pf = (u >>> 16) & 0xff;
    const ps = (u >>> 8) & 0xff;
    return (edp << 17) | (dp << 16) | (pf << 8) | (pf < 240 ? 0 : ps);
  };

  interface RecFrame {
    seq: number;
    at_ms: number;
    network: string;
    id: number;
    extended: boolean;
    dlc: number;
    data: string;
  }

  // Build a 1,200-frame multi-page recording (3 pages at pageSize=500):
  // - Page 1 (seq 701..1200): ONLY background frames (0x200 STD, 0x18FEF100 EXT PGN 0xFEF1) -> ZERO matches!
  // - Page 2 (seq 201..700): target frames: STD 0x123, EXT 0x01234567, EXT 0x00123456, STD 0x456,
  //   J1939 PGN 0x1F00 (0x0C1F0000), and J1939 PGN 0x1F004 (0x0DF00400).
  // - Page 3 (seq 1..200): background frames.
  const multiPageFrames: RecFrame[] = [];
  for (let seq = 1; seq <= 1_200; seq++) {
    let id = seq % 2 === 0 ? 0x200 : 0x18fef100;
    let extended = seq % 2 !== 0;
    let data = '1122';
    if (seq === 400) {
      id = 0x123;
      extended = false;
      data = 'AA01';
    } else if (seq === 401) {
      id = 0x01234567;
      extended = true;
      data = 'BB02';
    } else if (seq === 402) {
      id = 0x00123456;
      extended = true;
      data = 'CC03';
    } else if (seq === 403) {
      id = 0x456;
      extended = false;
      data = 'DD04';
    } else if (seq === 404) {
      id = 0x0c1f0000; // PGN 0x1F00 (PDU1)
      extended = true;
      data = 'EE05';
    } else if (seq === 405) {
      id = 0x0df00400; // PGN 0x1F004 (PDU2, DP=1)
      extended = true;
      data = 'FF06';
    }
    multiPageFrames.push({
      seq,
      at_ms: seq,
      network: 'CAN0',
      id,
      extended,
      dlc: 2,
      data,
    });
  }

  const timelineDoc = {
    vehicle_sil_timeline: 2,
    file: 'simulation.yaml',
    recorded_to_ms: 1200,
    scenario: { file: 'scenarios/parity.yaml', name: 'Multi-Page Search Parity', status: 'passed' },
    variables: [],
    steps: [],
    series: [],
    can_frames: multiPageFrames.map((f) => ({
      at_ms: f.at_ms,
      network: f.network,
      id: f.id,
      extended: f.extended,
      dlc: f.dlc,
      data: f.data,
    })),
  };

  const makeRetention = (total: number) => ({
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: total * 32,
    chunk_count: Math.ceil(total / 500),
    total_frames: total,
    retained_frames: total,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: total,
    oldest_at_ns: 1_000_000,
    latest_at_ns: total * 1_000_000,
    oldest_ms: 1.0,
    latest_ms: total,
  });

  const toQueryItem = (f: RecFrame) => ({
    seq: f.seq,
    at_ns: f.at_ms * 1_000_000,
    at_ms: f.at_ms,
    network: f.network,
    id: f.id,
    id_hex: `0x${f.id
      .toString(16)
      .toUpperCase()
      .padStart(f.extended ? 8 : 3, '0')}`,
    extended: f.extended,
    dlc: f.dlc,
    data: f.data,
    rtr: false,
    fd: false,
    j1939: null,
  });

  const retentionMulti = makeRetention(multiPageFrames.length);
  const serverFrameUrls: string[] = [];
  let holdDelayedResponse = false;
  let releaseDelayedResponse: (() => void) | null = null;
  let delayedResponseDone: Promise<void> | null = null;

  await page.route('**/api/timeline/run-parity-multi', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...timelineDoc, can_log: { format: 1, ...retentionMulti } }),
    }),
  );
  await page.route('**/api/runs/run-parity-multi/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention: retentionMulti,
        networks: [
          {
            name: 'CAN0',
            total_frames: multiPageFrames.length,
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
  await page.route('**/api/runs/run-parity-multi/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retentionMulti,
        from_ns: 1_000_000,
        to_ns: 1_200_000_000,
        from_ms: 1.0,
        to_ms: 1200.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-parity-multi/can/frames**', async (route) => {
    const url = new URL(route.request().url());
    serverFrameUrls.push(url.search);
    let markDelayedDone: (() => void) | null = null;
    if (holdDelayedResponse) {
      holdDelayedResponse = false;
      delayedResponseDone = new Promise<void>((resolve) => {
        markDelayedDone = resolve;
      });
      await new Promise<void>((resolve) => {
        releaseDelayedResponse = resolve;
      });
    }
    try {
      const canIds = url.searchParams.getAll('can_id').map((v) => Number.parseInt(v, 0));
      const canIdPrefix = (url.searchParams.get('can_id_prefix') ?? '')
        .trim()
        .replace(/^0[xX]/, '')
        .toUpperCase();
      const pgns = url.searchParams.getAll('pgn').map((v) => Number.parseInt(v, 0));
      const extParam = url.searchParams.get('extended');
      const extended = extParam === 'true' ? true : extParam === 'false' ? false : null;
      const beforeSeqRaw = url.searchParams.get('before_seq');
      const beforeSeq = beforeSeqRaw ? Number(beforeSeqRaw) : undefined;
      const limit = Number(url.searchParams.get('limit') ?? '500');

      const matching = multiPageFrames.filter((f) => {
        if (beforeSeq !== undefined && f.seq >= beforeSeq) return false;
        if (extended !== null && f.extended !== extended) return false;
        if (canIds.length > 0 && !canIds.includes(f.id)) return false;
        if (canIdPrefix) {
          const padded = f.id
            .toString(16)
            .toUpperCase()
            .padStart(f.extended ? 8 : 3, '0');
          const unpadded = f.id.toString(16).toUpperCase();
          const parsed = Number.parseInt(canIdPrefix, 16);
          const matchesPrefix =
            (!Number.isNaN(parsed) && f.id === parsed) ||
            padded.startsWith(canIdPrefix) ||
            unpadded.startsWith(canIdPrefix);
          if (!matchesPrefix) return false;
        }
        if (pgns.length > 0) {
          if (!f.extended) return false;
          if (!pgns.includes(decodePgn(f.id))) return false;
        }
        return true;
      });
      const slice = matching.slice(Math.max(0, matching.length - limit));
      const hasMore = matching.length > slice.length;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: retentionMulti,
          networks: ['CAN0'],
          items: slice.map(toQueryItem),
          has_more: hasMore,
          scan_limited: false,
          cursor_seq: hasMore && slice.length > 0 ? slice[0].seq : null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 3,
          requested_evicted: false,
        }),
      });
    } finally {
      markDelayedDone?.();
    }
  });

  const serverJ1939Urls: string[] = [];
  await page.route('**/api/runs/run-parity-multi/can/j1939/messages**', async (route) => {
    const url = new URL(route.request().url());
    serverJ1939Urls.push(url.search);
    const pgnPrefix = (url.searchParams.get('pgn_prefix') ?? '')
      .trim()
      .replace(/^0[xX]/, '')
      .toUpperCase();
    const matching = multiPageFrames
      .filter((f) => f.extended)
      .map((f) => {
        const pgn = decodePgn(f.id);
        const pgnHex = `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`;
        return { f, pgn, pgnHex };
      })
      .filter(({ pgn, pgnHex }) => {
        if (!pgnPrefix) return true;
        const parsed = Number.parseInt(pgnPrefix, 16);
        if (!Number.isNaN(parsed) && pgn === parsed) return true;
        return (
          pgnHex.slice(2).startsWith(pgnPrefix) ||
          pgn.toString(16).toUpperCase().startsWith(pgnPrefix)
        );
      });
    const items = matching.map(({ f, pgn, pgnHex }) => {
      const pf = (f.id >>> 16) & 0xff;
      const ps = (f.id >>> 8) & 0xff;
      const sa = f.id & 0xff;
      const pdu1 = pf < 240;
      const da = pdu1 ? ps : null;
      return {
        seq: f.seq,
        first_seq: f.seq,
        last_seq: f.seq,
        at_ns: Math.round(f.at_ms * 1_000_000),
        at_ms: f.at_ms,
        started_at_ns: Math.round(f.at_ms * 1_000_000),
        started_at_ms: f.at_ms,
        ack_at_ns: null,
        ack_at_ms: null,
        network: f.network,
        transport: 'single',
        status: 'complete',
        abort_reason: 0,
        priority: (f.id >>> 26) & 0x7,
        pgn,
        pgn_hex: pgnHex,
        pdu1,
        sa,
        sa_hex: `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`,
        da,
        da_hex: da !== null ? `0x${da.toString(16).toUpperCase().padStart(2, '0')}` : null,
        da_kind: !pdu1 ? 'none' : da === 0xff ? 'global' : 'specific',
        length: f.dlc,
        expected_length: f.dlc,
        packets_expected: 1,
        packets_received: 1,
        frame_count: 1,
        retransmit_count: 0,
        conflicting_packets: 0,
        data: f.data,
      };
    });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retentionMulti,
        networks: ['CAN0'],
        items,
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      }),
    });
  });

  const readRowIds = async () => {
    const rowEls = page.getByTestId('can-row');
    const count = await rowEls.count();
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      out.push((await rowEls.nth(i).locator('td.id').innerText()).trim().replace(/\s+/g, ' '));
    }
    return out;
  };

  // --- 1. Local replay (file upload) ---
  await page.goto(`/can#token=${guiToken()}`);
  await page.getByTestId('can-file-input').setInputFiles({
    name: 'parity-multi.timeline.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(timelineDoc), 'utf8'),
  });
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();
  await expect(page.getByTestId('can-row').first()).toBeVisible();

  await page.getByTestId('filter-can-id').fill('123');
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  const localRaw123 = await readRowIds();

  await page.getByTestId('filter-can-id').fill('0123');
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  const localRaw0123 = await readRowIds();

  await page.getByTestId('filter-can-id').fill('00123');
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  const localRaw00123 = await readRowIds();

  await page.getByTestId('clear-filters').click();
  await page.getByTestId('mode-j1939').click();
  await page.getByTestId('filter-j1939-pgn').fill('1F00');
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  const localJ1939_1F00 = await readRowIds();

  await page.getByTestId('filter-j1939-pgn').fill('01F00');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  const localJ1939_01F00 = await readRowIds();

  // --- 2. Server replay on the EXACT SAME multi-page recording (page 1 empty, matches on page 2) ---
  await page.goto(`/can?timeline=api/timeline/run-parity-multi#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();
  await expect(page.getByTestId('can-row').first()).toBeVisible();

  serverFrameUrls.length = 0;
  await page.getByTestId('filter-can-id').fill('123');
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  expect(await readRowIds()).toEqual(localRaw123);
  expect(serverFrameUrls.every((q) => !q.includes('can_id='))).toBe(true);
  expect(serverFrameUrls.some((q) => q.includes('can_id_prefix=123'))).toBe(true);

  serverFrameUrls.length = 0;
  await page.getByTestId('filter-can-id').fill('0123');
  await expect.poll(() => serverFrameUrls.length).toBeGreaterThan(0);
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  expect(await readRowIds()).toEqual(localRaw0123);
  expect(serverFrameUrls.every((q) => !q.includes('can_id='))).toBe(true);
  expect(serverFrameUrls.some((q) => q.includes('can_id_prefix=0123'))).toBe(true);

  serverFrameUrls.length = 0;
  await page.getByTestId('filter-can-id').fill('00123');
  await expect.poll(() => serverFrameUrls.length).toBeGreaterThan(0);
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  expect(await readRowIds()).toEqual(localRaw00123);
  expect(serverFrameUrls.every((q) => !q.includes('can_id='))).toBe(true);
  expect(serverFrameUrls.some((q) => q.includes('can_id_prefix=00123'))).toBe(true);

  // Stale/delayed response test: hold a slow search for "123", switch to "456", then release the stale response.
  const isStaleFramesRequest = (req: { url(): string }) =>
    req.url().includes('/api/runs/run-parity-multi/can/frames') &&
    req.url().includes('can_id_prefix=123');
  const staleSettled = Promise.race([
    page.waitForResponse((r) => isStaleFramesRequest(r)),
    page.waitForEvent('requestfailed', (req) => isStaleFramesRequest(req)),
  ]);
  holdDelayedResponse = true;
  await page.getByTestId('filter-can-id').fill('123');
  await expect.poll(() => releaseDelayedResponse !== null).toBe(true);
  await page.getByTestId('filter-can-id').fill('456');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  expect(await readRowIds()).toEqual(['0x456']);
  releaseDelayedResponse!();
  await Promise.all([delayedResponseDone!, staleSettled]);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  expect(await readRowIds()).toEqual(['0x456']);

  await page.getByTestId('clear-filters').click();
  await page.getByTestId('mode-j1939').click();
  serverJ1939Urls.length = 0;
  await page.getByTestId('filter-j1939-pgn').fill('1F00');
  await expect.poll(() => serverJ1939Urls.some((q) => q.includes('pgn_prefix=1F00'))).toBe(true);
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  expect((await readRowIds()).map((s) => s.split(' ')[0])).toEqual(
    localJ1939_1F00.map((s) => s.split(' ')[0]),
  );

  serverJ1939Urls.length = 0;
  await page.getByTestId('filter-j1939-pgn').fill('01F00');
  await expect.poll(() => serverJ1939Urls.some((q) => q.includes('pgn_prefix=01F00'))).toBe(true);
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  expect((await readRowIds()).map((s) => s.split(' ')[0])).toEqual(
    localJ1939_01F00.map((s) => s.split(' ')[0]),
  );

  // --- 3. Deep recording (>8 pages) + scan_limited continuation cursor: bounded scan & honest unscanned empty state ---
  const retentionDeep = makeRetention(6_000);
  let deepFrameCalls = 0;
  let injectedScanLimited = false;
  await page.route('**/api/timeline/run-parity-deep', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...timelineDoc,
        recorded_to_ms: 6000,
        can_frames: [],
        can_log: { format: 1, ...retentionDeep },
      }),
    }),
  );
  await page.route('**/api/runs/run-parity-deep/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention: retentionDeep,
        networks: [
          {
            name: 'CAN0',
            total_frames: 6_000,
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
  await page.route('**/api/runs/run-parity-deep/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retentionDeep,
        from_ns: 1_000_000,
        to_ns: 6_000_000_000,
        from_ms: 1.0,
        to_ms: 6000.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-parity-deep/can/frames**', (route) => {
    deepFrameCalls += 1;
    const url = new URL(route.request().url());
    const beforeSeqRaw = url.searchParams.get('before_seq');
    const upperExclusive = beforeSeqRaw ? Number(beforeSeqRaw) : 6_001;
    const lowerSeq = Math.max(1, upperExclusive - 500);

    // Inject a scan_limited hop on the resume scan (before_seq=2001) to prove continuation cursor paging.
    if (upperExclusive === 2_001 && !injectedScanLimited) {
      injectedScanLimited = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: retentionDeep,
          networks: ['CAN0'],
          items: [],
          has_more: true,
          scan_limited: true,
          cursor_seq: 1_501,
          scanned_chunks: 1,
          skipped_chunks: 1,
          total_chunks_in_range: 12,
          requested_evicted: false,
        }),
      });
    }

    const items =
      lowerSeq <= 200 && upperExclusive > 200
        ? [
            toQueryItem({
              seq: 199,
              at_ms: 199,
              network: 'CAN0',
              id: 0x123,
              extended: false,
              dlc: 2,
              data: 'AA01',
            }),
            toQueryItem({
              seq: 200,
              at_ms: 200,
              network: 'CAN0',
              id: 0x01234567,
              extended: true,
              dlc: 2,
              data: 'AA02',
            }),
          ]
        : [
            toQueryItem({
              seq: lowerSeq,
              at_ms: lowerSeq,
              network: 'CAN0',
              id: 0x200,
              extended: false,
              dlc: 2,
              data: '0000',
            }),
          ];
    const hasMore = lowerSeq > 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention: retentionDeep,
        networks: ['CAN0'],
        items,
        has_more: hasMore,
        scan_limited: false,
        cursor_seq: hasMore ? lowerSeq : null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 12,
        requested_evicted: false,
      }),
    });
  });

  await page.goto(`/can?timeline=api/timeline/run-parity-deep#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();
  await expect(page.getByTestId('can-row')).toHaveCount(1);

  deepFrameCalls = 0;
  // Payload search stays a client-only filter, exercising bounded scanning & continuation cursor paging.
  await page.getByTestId('filter-data').fill('AA');
  // Initial bounded scan stops after 8 pages (does NOT unconditionally load all 12 pages) and shows unscanned state, NOT can-filtered-empty!
  await expect(page.getByTestId('can-unscanned-empty')).toBeVisible();
  await expect(page.getByTestId('can-filtered-empty')).toHaveCount(0);
  await expect(page.getByTestId('can-match-count')).toContainText('未走査の範囲あり');
  expect(deepFrameCalls).toBe(8);

  // Clicking "さらに古い範囲を検索" resumes via continuation cursor (crossing scan_limited) and displays both matching frames!
  await page.getByTestId('can-search-older').click();
  await expect(page.getByTestId('can-row')).toHaveCount(2);
  await expect(page.getByTestId('can-unscanned-empty')).toHaveCount(0);
  expect(await readRowIds()).toEqual(['0x123', '0x01234567']);
});

test('J1939 reconstructed trace: Wave-5 20B BAM cross-bus same-SA, PGN prefix search, BAM vs PDU2 DA filter, constituent frames & jump-to-Raw', async ({
  page,
}) => {
  const retention = {
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 8_192,
    chunk_count: 2,
    total_frames: 8,
    retained_frames: 8,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 8,
    oldest_at_ns: 1_000_000,
    latest_at_ns: 8_000_000,
    oldest_ms: 1.0,
    latest_ms: 8.0,
  };

  const rawFrames = [
    {
      seq: 1,
      at_ns: 1_000_000,
      at_ms: 1.0,
      network: 'CAN1',
      id: 0x1cecff21,
      id_hex: '0x1CECFF21',
      extended: true,
      dlc: 8,
      data: '20140003FFCAFE00',
      rtr: false,
      fd: false,
      j1939: {
        priority: 7,
        pgn: 0xec00,
        pgn_hex: '0xEC00',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0xff,
        da_hex: '0xFF',
        da_kind: 'global',
        pdu1: true,
      },
    },
    {
      seq: 2,
      at_ns: 2_000_000,
      at_ms: 2.0,
      network: 'CAN2',
      id: 0x0cf00421,
      id_hex: '0x0CF00421',
      extended: true,
      dlc: 8,
      data: 'AA01020304050607',
      rtr: false,
      fd: false,
      j1939: {
        priority: 3,
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x21,
        sa_hex: '0x21',
        da: null,
        da_hex: null,
        da_kind: 'none',
        pdu1: false,
      },
    },
    {
      seq: 3,
      at_ns: 3_000_000,
      at_ms: 3.0,
      network: 'CAN1',
      id: 0x18ef3321,
      id_hex: '0x18EF3321',
      extended: true,
      dlc: 8,
      data: '0102030405060708',
      rtr: false,
      fd: false,
      j1939: {
        priority: 6,
        pgn: 0xef00,
        pgn_hex: '0xEF00',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0x33,
        da_hex: '0x33',
        da_kind: 'specific',
        pdu1: true,
      },
    },
    {
      seq: 4,
      at_ns: 4_000_000,
      at_ms: 4.0,
      network: 'CAN1',
      id: 0x1cebff21,
      id_hex: '0x1CEBFF21',
      extended: true,
      dlc: 8,
      data: '0110111213141516',
      rtr: false,
      fd: false,
      j1939: {
        priority: 7,
        pgn: 0xeb00,
        pgn_hex: '0xEB00',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0xff,
        da_hex: '0xFF',
        da_kind: 'global',
        pdu1: true,
      },
    },
    {
      seq: 6,
      at_ns: 6_000_000,
      at_ms: 6.0,
      network: 'CAN1',
      id: 0x1cebff21,
      id_hex: '0x1CEBFF21',
      extended: true,
      dlc: 8,
      data: '021718191A1B1C1D',
      rtr: false,
      fd: false,
      j1939: {
        priority: 7,
        pgn: 0xeb00,
        pgn_hex: '0xEB00',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0xff,
        da_hex: '0xFF',
        da_kind: 'global',
        pdu1: true,
      },
    },
    {
      seq: 8,
      at_ns: 8_000_000,
      at_ms: 8.0,
      network: 'CAN1',
      id: 0x1cebff21,
      id_hex: '0x1CEBFF21',
      extended: true,
      dlc: 8,
      data: '031E1F20212223FF',
      rtr: false,
      fd: false,
      j1939: {
        priority: 7,
        pgn: 0xeb00,
        pgn_hex: '0xEB00',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0xff,
        da_hex: '0xFF',
        da_kind: 'global',
        pdu1: true,
      },
    },
  ];

  const bamMessage = {
    seq: 1,
    first_seq: 1,
    last_seq: 8,
    at_ns: 8_000_000,
    at_ms: 8.0,
    started_at_ns: 1_000_000,
    started_at_ms: 1.0,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    transport: 'bam',
    status: 'complete',
    abort_reason: 0,
    priority: 7,
    pgn: 0xfeca,
    pgn_hex: '0xFECA',
    pdu1: false,
    sa: 0x21,
    sa_hex: '0x21',
    da: 0xff,
    da_hex: '0xFF',
    da_kind: 'global',
    length: 20,
    expected_length: 20,
    packets_expected: 3,
    packets_received: 3,
    frame_count: 4,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '101112131415161718191A1B1C1D1E1F20212223',
  };

  const pdu2Message = {
    seq: 2,
    first_seq: 2,
    last_seq: 2,
    at_ns: 2_000_000,
    at_ms: 2.0,
    started_at_ns: 2_000_000,
    started_at_ms: 2.0,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN2',
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    priority: 3,
    pgn: 0xf004,
    pgn_hex: '0xF004',
    pdu1: false,
    sa: 0x21,
    sa_hex: '0x21',
    da: null,
    da_hex: null,
    da_kind: 'none',
    length: 8,
    expected_length: 8,
    packets_expected: 1,
    packets_received: 1,
    frame_count: 1,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: 'AA01020304050607',
  };

  const pdu1Message = {
    seq: 3,
    first_seq: 3,
    last_seq: 3,
    at_ns: 3_000_000,
    at_ms: 3.0,
    started_at_ns: 3_000_000,
    started_at_ms: 3.0,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    priority: 6,
    pgn: 0xef00,
    pgn_hex: '0xEF00',
    pdu1: true,
    sa: 0x21,
    sa_hex: '0x21',
    da: 0x33,
    da_hex: '0x33',
    da_kind: 'specific',
    length: 8,
    expected_length: 8,
    packets_expected: 1,
    packets_received: 1,
    frame_count: 1,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '0102030405060708',
  };

  const allMessages = [pdu2Message, pdu1Message, bamMessage];
  const requestedJ1939Queries: string[] = [];

  await page.route('**/api/timeline/run-wave5-bam', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 2,
        run_id: 'run-wave5-bam',
        scenario: { name: 'Wave-5 BAM', status: 'passed' },
        recorded_to_ms: 8.0,
        can_networks: ['CAN1', 'CAN2'],
        can_frames: [],
        can_log: { format: 1, ...retention },
      }),
    }),
  );
  await page.route('**/api/runs/run-wave5-bam/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        format: 1,
        retention,
        networks: [
          {
            name: 'CAN1',
            total_frames: 7,
            dropped_frames: 0,
            untimed_dropped: 0,
            dropped_from_ns: null,
            dropped_before_ns: null,
            dropped_from_ms: null,
            dropped_before_ms: null,
          },
          {
            name: 'CAN2',
            total_frames: 1,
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
  await page.route('**/api/runs/run-wave5-bam/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        from_ns: 1_000_000,
        to_ns: 8_000_000,
        from_ms: 1.0,
        to_ms: 8.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-wave5-bam/can/frames**', (route) => {
    const url = new URL(route.request().url());
    const fromMs = url.searchParams.get('from_ms');
    const toMs = url.searchParams.get('to_ms');
    const items = rawFrames.filter((f) => {
      if (fromMs !== null && f.at_ms < Number(fromMs)) return false;
      if (toMs !== null && f.at_ms > Number(toMs)) return false;
      return true;
    });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1', 'CAN2'],
        items,
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 2,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
      }),
    });
  });
  await page.route('**/api/runs/run-wave5-bam/can/j1939/messages/1', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1', 'CAN2'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: bamMessage,
        frames: [
          {
            frame: rawFrames[0],
            role: 'bam',
            tp_seq: null,
            retransmit: false,
            conflicting: false,
            bad_packet: false,
            from_responder: false,
            direction: 'initiator',
          },
          {
            frame: rawFrames[3],
            role: 'dt',
            tp_seq: 1,
            retransmit: false,
            conflicting: false,
            bad_packet: false,
            from_responder: false,
            direction: 'initiator',
          },
          {
            frame: rawFrames[4],
            role: 'dt',
            tp_seq: 2,
            retransmit: false,
            conflicting: false,
            bad_packet: false,
            from_responder: false,
            direction: 'initiator',
          },
          {
            frame: rawFrames[5],
            role: 'dt',
            tp_seq: 3,
            retransmit: false,
            conflicting: false,
            bad_packet: false,
            from_responder: false,
            direction: 'initiator',
          },
        ],
      }),
    }),
  );
  await page.route('**/api/runs/run-wave5-bam/can/j1939/messages?*', (route) => {
    const url = new URL(route.request().url());
    requestedJ1939Queries.push(url.search);
    const pgnPrefix = (url.searchParams.get('pgn_prefix') ?? '')
      .trim()
      .replace(/^0[xX]/, '')
      .toUpperCase();
    const daKind = url.searchParams.get('da_kind');
    const net = url.searchParams.get('network');
    const items = allMessages.filter((m) => {
      if (net && m.network !== net) return false;
      if (daKind && m.da_kind !== daKind) return false;
      if (pgnPrefix && !m.pgn_hex.slice(2).startsWith(pgnPrefix)) return false;
      return true;
    });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1', 'CAN2'],
        items,
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 2,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      }),
    });
  });

  await page.goto(`/can?timeline=api/timeline/run-wave5-bam#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-banner')).toBeVisible();

  // Raw CAN view stays completely unchanged: individual TP.CM & TP.DT frames remain visible
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
  await expect(page.getByTestId('can-row')).toHaveCount(6);
  await expect(page.getByTestId('can-row').nth(0)).toContainText('0x1CECFF21');
  await expect(page.getByTestId('can-row').nth(3)).toContainText('0x1CEBFF21');

  // Switch to J1939 reconstructed mode -> 1 message = 1 row (3 messages, no raw TP.CM/TP.DT rows)
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute(
    'data-j1939-reconstructed',
    'true',
  );
  await expect(page.getByTestId('can-j1939-degraded')).toHaveCount(0);
  await expect(page.getByTestId('can-row')).toHaveCount(3);
  await expect(page.locator('[data-testid="can-row"][data-seq="2"]')).toContainText('— (PDU2)');
  await expect(page.locator('[data-testid="can-row"][data-seq="3"]')).toContainText('0x33');
  await expect(page.locator('[data-testid="can-row"][data-seq="1"]')).toContainText('0xFF (BAM)');
  await expect(page.locator('[data-testid="can-row"][data-seq="1"]')).toContainText('20 B');

  // Filter Dest = global (BAM broadcast) vs none (PDU2 no-DA)
  await page.getByTestId('filter-j1939-dest-mode').selectOption('global');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toHaveAttribute('data-seq', '1');
  await page.getByTestId('filter-j1939-dest-mode').selectOption('none');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toHaveAttribute('data-seq', '2');
  await page.getByTestId('clear-filters').click();
  await expect(page.getByTestId('can-row')).toHaveCount(3);

  // Original PGN prefix search ("FEC") -> returns ONLY 1 exact 20-byte BAM row (cross-bus same-SA isolated)
  await page.getByTestId('filter-j1939-pgn').fill('FEC');
  await expect
    .poll(() => requestedJ1939Queries.some((q) => q.includes('pgn_prefix=FEC')))
    .toBe(true);
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await expect(page.getByTestId('can-row').first()).toHaveAttribute('data-pgn', '0xFECA');
  await expect(page.getByTestId('can-row').first()).toHaveAttribute('data-length', '20');

  // Click BAM row -> Inspector opens with all 20 bytes + 4 chronological constituent frames
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await expect(page.getByTestId('inspector-j1939-payload')).toHaveText(
    '10 11 12 13 14 15 16 17 18 19 1A 1B 1C 1D 1E 1F 20 21 22 23',
  );
  const constituentRows = page.getByTestId('inspector-j1939-frame-row');
  await expect(constituentRows).toHaveCount(4);
  await expect(constituentRows.nth(0)).toHaveAttribute('data-role', 'bam');
  await expect(constituentRows.nth(2)).toHaveAttribute('data-seq', '6');

  const shotsDir = process.env['VEHICLE_SIL_GUI_SHOTS'];
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({ path: join(shotsDir, 'j1939-wave5-bam-detail.png'), fullPage: true });
  }

  // Click DT #2 (#6) -> switches to Raw CAN and selects exact raw seq #6!
  await constituentRows.nth(2).click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
  await expect(page.locator('[data-testid="can-row"][data-seq="6"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId('inspector-raw-id')).toContainText('0x1CEBFF21');
});

test.describe('J1939 reconstructed trace in English', () => {
  test.use({ locale: 'en-US' });

  test('J1939 reconstructed trace: RTS/CTS distinct ACK time, non-complete badges, mid-transfer seek, run switch, degraded modes & EN i18n', async ({
    page,
  }) => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 8_192,
      chunk_count: 1,
      total_frames: 12,
      retained_frames: 12,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 12,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 40_000_000,
      oldest_ms: 10.0,
      latest_ms: 40.0,
    };

    const rtsComplete = {
      seq: 20,
      first_seq: 20,
      last_seq: 25,
      at_ns: 22_000_000,
      at_ms: 22.0,
      started_at_ns: 20_000_000,
      started_at_ms: 20.0,
      ack_at_ns: 30_000_000,
      ack_at_ms: 30.0,
      network: 'CAN1',
      transport: 'rts_cts',
      status: 'complete',
      abort_reason: 0,
      priority: 7,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      pdu1: false,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 14,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 6,
      retransmit_count: 1,
      conflicting_packets: 0,
      data: '0102030405060708090A0B0C0D0E',
    };
    const inProgress = {
      ...rtsComplete,
      seq: 30,
      first_seq: 30,
      last_seq: 31,
      at_ns: 32_000_000,
      at_ms: 32.0,
      started_at_ns: 31_000_000,
      started_at_ms: 31.0,
      ack_at_ns: null,
      ack_at_ms: null,
      status: 'in_progress',
      length: 0,
      expected_length: 20,
      packets_expected: 3,
      packets_received: 1,
      frame_count: 2,
      retransmit_count: 0,
      data: '',
    };
    const aborted = {
      ...inProgress,
      seq: 40,
      first_seq: 40,
      last_seq: 41,
      at_ns: 35_000_000,
      at_ms: 35.0,
      status: 'aborted_by_receiver',
      abort_reason: 2,
    };
    const evicted = {
      ...inProgress,
      seq: 50,
      first_seq: 50,
      last_seq: 51,
      at_ns: 38_000_000,
      at_ms: 38.0,
      status: 'evicted',
      abort_reason: 0,
      pgn: null,
      pgn_hex: null,
      expected_length: 0,
      packets_expected: 0,
    };

    for (const runName of ['run-rts-en', 'run-rts-other']) {
      await page.route(`**/api/timeline/${runName}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            vehicle_sil_timeline: 2,
            run_id: runName,
            scenario: { name: runName, status: 'passed' },
            recorded_to_ms: 40.0,
            can_networks: ['CAN1'],
            can_frames: [],
            can_log: { format: 1, ...retention },
          }),
        }),
      );
      await page.route(`**/api/runs/${runName}/can/summary`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ format: 1, retention, networks: [] }),
        }),
      );
      await page.route(`**/api/runs/${runName}/can/buckets**`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            from_ns: 10_000_000,
            to_ns: 40_000_000,
            from_ms: 10.0,
            to_ms: 40.0,
            buckets: [],
            approximate: false,
            complete: true,
            cursor_seq: null,
          }),
        }),
      );
      await page.route(`**/api/runs/${runName}/can/j1939/messages?*`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            networks: ['CAN1'],
            items:
              runName === 'run-rts-en'
                ? [rtsComplete, inProgress, aborted, evicted]
                : [rtsComplete],
            has_more: false,
            scan_limited: false,
            cursor_at_ns: null,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          }),
        }),
      );
    }
    await page.route('**/api/runs/run-rts-en/can/j1939/messages/20', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          found: true,
          evicted: false,
          partial_frames_evicted: false,
          message: rtsComplete,
          frames: [
            {
              frame: {
                seq: 20,
                at_ns: 20_000_000,
                at_ms: 20.0,
                network: 'CAN1',
                id: 0x1cec2110,
                id_hex: '0x1CEC2110',
                extended: true,
                dlc: 8,
                data: '100E0002FFCEFE00',
                rtr: false,
                fd: false,
                j1939: null,
              },
              role: 'rts',
              tp_seq: null,
              retransmit: false,
              conflicting: false,
              bad_packet: false,
              from_responder: false,
              direction: 'initiator',
            },
            {
              frame: {
                seq: 21,
                at_ns: 21_000_000,
                at_ms: 21.0,
                network: 'CAN1',
                id: 0x1cec1021,
                id_hex: '0x1CEC1021',
                extended: true,
                dlc: 8,
                data: '110201FFFFCEFE00',
                rtr: false,
                fd: false,
                j1939: null,
              },
              role: 'cts',
              tp_seq: null,
              retransmit: false,
              conflicting: false,
              bad_packet: false,
              from_responder: true,
              direction: 'responder',
            },
            {
              frame: {
                seq: 23,
                at_ns: 22_000_000,
                at_ms: 22.0,
                network: 'CAN1',
                id: 0x1ceb2110,
                id_hex: '0x1CEB2110',
                extended: true,
                dlc: 8,
                data: '0101020304050607',
                rtr: false,
                fd: false,
                j1939: null,
              },
              role: 'dt',
              tp_seq: 1,
              retransmit: true,
              conflicting: false,
              bad_packet: false,
              from_responder: false,
              direction: 'initiator',
            },
            {
              frame: {
                seq: 25,
                at_ns: 30_000_000,
                at_ms: 30.0,
                network: 'CAN1',
                id: 0x1cec1021,
                id_hex: '0x1CEC1021',
                extended: true,
                dlc: 8,
                data: '130E0002FFCEFE00',
                rtr: false,
                fd: false,
                j1939: null,
              },
              role: 'eom_ack',
              tp_seq: null,
              retransmit: false,
              conflicting: false,
              bad_packet: false,
              from_responder: true,
              direction: 'responder',
            },
          ],
        }),
      }),
    );
    await page.route('**/api/runs/run-rts-en/can/j1939/messages/40', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          found: true,
          evicted: false,
          partial_frames_evicted: false,
          message: aborted,
          frames: [],
        }),
      }),
    );
    await page.route('**/api/runs/run-rts-en/can/j1939/messages/50', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          found: false,
          evicted: true,
          partial_frames_evicted: true,
          message: null,
          frames: [],
        }),
      }),
    );

    // Open English locale directly with mid-transfer ?at=21&mode=j1939 seek
    await page.goto(`/can?timeline=api/timeline/run-rts-en&at=21&mode=j1939#token=${guiToken()}`);
    await expect(page.getByTestId('can-replay-banner')).toBeVisible();
    await expect(page.getByTestId('can-row')).toHaveCount(4);

    // Mid-transfer seek highlights/selects RTS/CTS #20 and shows distinct Message time vs ACK time in English (0 Japanese!)
    await expect(page.getByTestId('can-inspector')).toBeVisible();
    await expect(page.getByTestId('inspector-da')).toHaveText('0x21 (Specific / RTS/CTS)');
    await expect(page.getByTestId('inspector-j1939-time')).toHaveText('22.000');
    await expect(page.getByTestId('inspector-j1939-ack-time')).toHaveText('30.000');
    await expect(page.getByTestId('inspector-j1939-frame-row').nth(1)).toHaveAttribute(
      'data-direction',
      'responder',
    );
    await expect(page.getByTestId('inspector-j1939-frame-row').nth(2)).toHaveAttribute(
      'data-retransmit',
      'true',
    );
    const enPageText = await page.locator('app-can-page').innerText();
    expect(enPageText).not.toMatch(/[\u3040-\u30FF\u4E00-\u9FFF]/);

    const shotsDir = process.env['VEHICLE_SIL_GUI_SHOTS'];
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: join(shotsDir, 'j1939-rts-ack-en.png'), fullPage: true });
    }

    // Inspect aborted row -> shows incomplete note + abort reason, never fake payload
    await page.locator('[data-testid="can-row"][data-seq="40"]').click();
    await expect(page.getByTestId('inspector-j1939-incomplete-note')).toBeVisible();
    await expect(page.getByTestId('inspector-j1939-abort-reason')).toContainText(
      'Lack of resources',
    );
    await expect(page.getByTestId('inspector-j1939-payload')).toHaveCount(0);

    // Inspect evicted row -> shows evicted notice
    await page.locator('[data-testid="can-row"][data-seq="50"]').click();
    await expect(page.getByTestId('inspector-j1939-evicted')).toBeVisible();

    // Switching run resets inspector selection cleanly
    await page.goto(`/can?timeline=api/timeline/run-rts-other&mode=j1939#token=${guiToken()}`);
    await expect(page.getByTestId('can-row')).toHaveCount(1);
    await expect(page.getByTestId('can-inspector')).toHaveCount(0);

    // Degraded mode: local inline .timeline.json file upload shows clear banner in English + 1-click Raw switch
    await page.getByTestId('can-file-input').setInputFiles({
      name: 'inline-legacy.timeline.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          vehicle_sil_timeline: 2,
          recorded_to_ms: 10,
          can_networks: ['CAN1'],
          can_frames: [
            {
              seq: 1,
              at_ms: 10,
              network: 'CAN1',
              id: 0x0cf00421,
              extended: true,
              dlc: 8,
              data: '0102030405060708',
            },
          ],
        }),
        'utf8',
      ),
    });
    await expect(page.getByTestId('can-j1939-degraded')).toHaveAttribute(
      'data-degraded-reason',
      'inline-timeline',
    );
    const degradedText = await page.getByTestId('can-j1939-degraded').innerText();
    expect(degradedText).not.toMatch(/[\u3040-\u30FF\u4E00-\u9FFF]/);
    await page.getByTestId('can-j1939-degraded-raw-btn').click();
    await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
    await expect(page.getByTestId('can-j1939-degraded')).toHaveCount(0);
  });
});
