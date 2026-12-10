// 実ランチャー（vehicle_sil_launch）+ 実 ECU / SIL Kit による代表的な /can E2E 試験。
// デュアルバス、外部モニター、5,000 フレーム ring/eviction、J1939 TP live-vs-replay パリティの
// バックエンド検証は gui/server/tests/test_real_can.py、UI 詳細網羅は gui/web/src/app/can/*.spec.ts で担保する。
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { guiToken } from '../support/gui-server';
import {
  RUN_TIMEOUT,
  choose,
  openAdvancedOptions,
  openRun,
  press,
  result,
  selectRunTab,
  start,
  stopButton,
  stopIfRunning,
  stopOnServer,
} from '../support/run-page';

test.beforeEach(async ({ page }) => {
  await openRun(page);
  await stopIfRunning(page);
});

test('streams real J1939 CAN frames live on /can, supports pause-follow, J1939 filter, and live Latest view', async ({
  page,
}) => {
  await choose(page, 'forever.yaml');
  await openAdvancedOptions(page);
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

  // ライブ中の Latest Values 表示が実ランチャーの /can/latest から行を描画すること
  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-table')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect
    .poll(async () => await page.getByTestId('can-latest-row').count(), { timeout: RUN_TIMEOUT })
    .toBeGreaterThanOrEqual(1);

  // Run 画面へ戻って停止すると終了状態になること
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await press(stopButton(page));
  await expect(result(page, runId)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-visibility-badge')).toContainText('終了');
});

test('Acceptance 2: failing scenario opens CAN replay focused at 50 ms failure with before/at/after frames and jumps back to pinned Run Timeline', async ({
  page,
}) => {
  await choose(page, 'simulation.yaml');
  await page.getByRole('combobox', { name: 'シナリオ' }).click();
  await page.getByRole('option', { name: 'fails.yaml', exact: true }).click();
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-scenario')).toContainText('scenarios/fails.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('record-after-fail-ms').fill('50');
  await page.getByTestId('record-can').getByRole('checkbox').check();

  const runId = await start(page);
  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('timeline-failure-strip')).toContainText('50 ms', {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('timeline-open-can-failure')).toBeVisible({ timeout: RUN_TIMEOUT });

  // Jump from failure strip to /can replay focused at 50 ms
  await card.getByTestId('timeline-open-can-failure').click();
  await expect(page).toHaveURL(new RegExp(`/can\\?timeline=.*${runId}.*&at=50$`));
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-focus-badge')).toContainText('50.000');

  // Verify ECU CAN frames on J1939_CAN exist before (< 50 ms) and at/after (>= 50 ms) failure
  const traceRows = page.getByTestId('can-row');
  await expect
    .poll(async () => await traceRows.count(), { timeout: RUN_TIMEOUT })
    .toBeGreaterThanOrEqual(3);
  const timestamps = await traceRows.evaluateAll((els) =>
    els.map((tr) => Number(tr.querySelector('td')?.textContent?.trim() ?? 'NaN')),
  );
  expect(timestamps.some((t) => t < 50)).toBe(true);
  expect(timestamps.some((t) => t >= 50)).toBe(true);
  await expect(page.getByTestId('can-buses')).toContainText('J1939_CAN');

  // Nearest focus highlight and auto-opened Inspector
  const nearestRows = page.locator('[data-testid="can-row"][data-focus-nearest="true"]');
  await expect(nearestRows.first()).toBeVisible();
  await expect(page.getByTestId('can-inspector')).toBeVisible();

  const shotsDir = process.env['VEHICLE_SIL_GUI_SHOTS'];
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({
      path: join(shotsDir, 'acceptance2-failure-can-replay.png'),
      fullPage: true,
    });
  }

  // Select a frame at a timestamp distinct from 50 ms (e.g. 100 ms post-failure) and jump back to Run Timeline
  const chosenIndex = timestamps.findIndex((t) => t > 50);
  const idx = chosenIndex >= 0 ? chosenIndex : timestamps.length - 1;
  const chosenMs = timestamps[idx];
  await traceRows.nth(idx).click();
  await expect(page.getByTestId('inspector-time')).toHaveText(chosenMs.toFixed(3));
  await page.getByTestId('can-open-timeline-at').click();

  await expect(page).toHaveURL(new RegExp(`/\\?at=${chosenMs}$`));
  await expect(page.getByTestId('scenario-card').getByTestId('timeline-readout')).toContainText(
    `カーソル: ${chosenMs.toFixed(1)} ms`,
    { timeout: RUN_TIMEOUT },
  );
});

test('registers a real YAML codec via /can UI and decodes real 20B J1939 BAM signals past byte 8, suppresses aborted transfers, and jumps RTS/CTS frame to Raw', async ({
  page,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  const e2eRoot = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  test.skip(
    !launcher || !e2eRoot,
    'requires VEHICLE_SIL_GUI_LAUNCHER and VEHICLE_SIL_GUI_E2E_ROOT',
  );
  const buildRoot = resolve(dirname(launcher!), '../..');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const peerExe = join(buildRoot, 'tests', 'launch', `silkit_can_demo_peer${exe}`);
  test.skip(!existsSync(peerExe), 'silkit_can_demo_peer not built next to launcher');

  const tpDemoFile = join(e2eRoot!, 'j1939_tp_codec_e2e.yaml');
  const peerPosix = peerExe!.replace(/\\/g, '/');
  writeFileSync(
    tpDemoFile,
    `vehicle_sil_simulation: 3\ntime_step_ms: 5\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n  - name: J1939TpCodecDemo\n    describe: false\n    command: ['${peerPosix}', '--role', 'writer', '--mode', 'coordinated-sync', '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1', '--step-ms', '5', '--j1939-tp-demo']\n`,
    'utf-8',
  );

  const origin = new URL(page.url()).origin;
  const headers = {
    Authorization: `Bearer ${guiToken()}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  try {
    // Ensure clean codec registry before test
    await page.request
      .post(`${origin}/api/can-codecs/unregister`, { headers, data: { all: true } })
      .catch(() => undefined);

    const startRes = await page.request.post(`${origin}/api/run`, {
      headers,
      data: {
        file: 'j1939_tp_codec_e2e.yaml',
        start_paused: true,
        stop_at_ms: 75,
        speed: 'max',
        record_can: true,
      },
    });
    expect(startRes.ok()).toBe(true);
    const { run_id: runId, instance } = (await startRes.json()) as {
      run_id: string;
      instance: string;
    };

    await expect
      .poll(
        async () => {
          const s = await page.request.get(`${origin}/api/session`, { headers });
          const body = (await s.json()) as {
            session?: {
              id?: string;
              variables?: { state?: string };
              launcher_state?: { allowed?: { step?: { ok?: boolean } } } | null;
            };
          };
          return (
            body.session?.id === runId &&
            body.session?.variables?.state === 'ready' &&
            body.session?.launcher_state?.allowed?.step?.ok === true
          );
        },
        { timeout: RUN_TIMEOUT },
      )
      .toBe(true);

    const stepRes = await page.request.post(`${origin}/api/time`, {
      headers,
      data: { command: 'step', ms: 70, id: 1, run_id: runId, instance },
    });
    expect(stepRes.ok()).toBe(true);

    await page.goto(`/can#token=${guiToken()}`);
    await page.getByTestId('mode-j1939').click();
    await expect(page.getByTestId('can-trace-table')).toHaveAttribute(
      'data-j1939-reconstructed',
      'true',
      { timeout: RUN_TIMEOUT },
    );
    await expect(page.getByTestId('can-row')).toHaveCount(5, { timeout: RUN_TIMEOUT });

    // Register a real YAML codec definition on CAN1 via the /can codec panel
    await page.getByTestId('can-codec-toggle').click();
    await expect(page.getByTestId('can-codec-panel')).toBeVisible();
    await page.getByTestId('can-codec-network').fill('CAN1');
    await page.getByTestId('can-codec-file-input').setInputFiles({
      name: 'j1939_tp_demo.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from(
        [
          'vehicle_sil_codec: 1',
          'messages:',
          '  - name: DM1Demo20B',
          '    pgn: 0xFECA',
          '    length: 20',
          '    signals:',
          '      - {name: head_byte, start_bit: 0, length: 8, indicators: none}',
          '      - {name: tail_speed, spn: 520192, start_bit: 80, length: 16, scale: 0.5, unit: rpm, indicators: none}',
          '',
        ].join('\n'),
        'utf-8',
      ),
    });
    await page.getByTestId('can-codec-register-btn').click();
    await expect(page.getByTestId('can-codec-item')).toHaveCount(1);
    await expect(page.getByTestId('can-codec-item').first()).toContainText('j1939_tp_demo.yaml');

    // Select real 20B BAM message (PGN 0xFECA) -> decoded signals past byte 8 render from real C++ registry
    await page.locator('[data-testid="can-row"][data-pgn="0xFECA"]').click();
    await expect(page.getByTestId('inspector-signals-definition')).toContainText('DM1Demo20B');
    const headRow = page.locator(
      '[data-testid="inspector-signal-row"][data-signal-name="head_byte"]',
    );
    await expect(headRow.getByTestId('inspector-signal-raw')).toContainText('16');
    const tailRow = page.locator(
      '[data-testid="inspector-signal-row"][data-signal-name="tail_speed"]',
    );
    await expect(tailRow).toContainText('SPN 520192');
    await expect(tailRow.getByTestId('inspector-signal-physical')).toContainText('3469 rpm');
    await expect(tailRow.getByTestId('inspector-signal-raw')).toContainText('6938');

    // Select real aborted TP message (PGN 0xFEEB) -> transfer-incomplete guard suppresses physical values
    await page.locator('[data-testid="can-row"][data-pgn="0xFEEB"]').click();
    await expect(page.getByTestId('inspector-signals-transfer-incomplete')).toBeVisible();
    await expect(page.getByTestId('inspector-signals-table')).toHaveCount(0);

    // Select real 20B RTS/CTS message (PGN 0xFECE) -> distinct ACK time and constituent CTS jump to Raw CAN
    await page.locator('[data-testid="can-row"][data-pgn="0xFECE"]').click();
    await expect(page.getByTestId('inspector-j1939-time')).toHaveText('45.000');
    await expect(page.getByTestId('inspector-j1939-ack-time')).toHaveText('55.000');
    await expect(page.getByTestId('inspector-j1939-frame-row')).toHaveCount(6);
    await page.locator('[data-testid="inspector-j1939-frame-row"][data-role="cts"]').click();
    await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
    await expect(page.getByTestId('inspector-raw-id')).toContainText('0x1CEC1021');
  } finally {
    await page.request
      .post(`${origin}/api/can-codecs/unregister`, { headers, data: { all: true } })
      .catch(() => undefined);
    await stopOnServer(page).catch(() => undefined);
    rmSync(tpDemoFile, { force: true });
  }
});
