// 実ランチャー（vehicle_sil_launch）+ 実 ECU / 標準 SIL Kit Participant によるライブ CAN トレース E2E 試験。
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
} from '../support/run-page';

test.beforeEach(async ({ page }) => {
  await openRun(page);
  await stopIfRunning(page);
});

test('streams real J1939 CAN frames live on /can, supports pause-follow and J1939 filter', async ({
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

  // Run 画面へ戻って停止すると終了状態になること
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await press(stopButton(page));
  await expect(result(page, runId)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-visibility-badge')).toContainText('終了');
});

test('Acceptance 1: dual-bus standard SIL Kit peer shows bus-specific byte changes, period shift, and stale ID on Latest Values without scenario', async ({
  page,
}) => {
  await choose(page, 'dual_bus_can.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('800');
  await page.getByTestId('record-can').getByRole('checkbox').check();
  await expect(page.getByTestId('run-can-chip')).toBeVisible();

  await start(page);
  await page.getByTestId('open-can-monitor').click();
  await expect(page).toHaveURL(/\/can$/);

  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-visibility-badge')).toContainText('終了', {
    timeout: RUN_TIMEOUT,
  });
  await expect(page.getByTestId('can-latest-table')).toBeVisible({ timeout: RUN_TIMEOUT });

  const rows = page.getByTestId('can-latest-row');
  await expect(rows).toHaveCount(3);

  const rowA200 = rows.filter({ hasText: 'CAN_A' }).filter({ hasText: /0x0*200\b/i });
  const rowB200 = rows.filter({ hasText: 'CAN_B' }).filter({ hasText: /0x0*200\b/i });
  const rowB201 = rows.filter({ hasText: 'CAN_B' }).filter({ hasText: /0x0*201\b/i });

  await expect(rowA200).toHaveCount(1);
  await expect(rowB200).toHaveCount(1);
  await expect(rowB201).toHaveCount(1);

  // CAN_A 0x200: 変化なし・50 ms 周期・稼働中
  await expect(rowA200.getByTestId('latest-data').locator('.byte-changed')).toHaveCount(0);
  await expect(rowA200.getByTestId('latest-data').locator('.byte')).toHaveText([
    '10',
    '20',
    '30',
    '40',
  ]);
  await expect(rowA200.getByTestId('latest-interval')).toHaveText('50.000');
  await expect(rowA200.getByTestId('latest-status')).toHaveAttribute('data-status', 'active');

  // CAN_B 0x200: byte 2 のみ変化・20 ms 周期・値変化あり
  const bytesB = rowB200.getByTestId('latest-data').locator('.byte');
  await expect(bytesB).toHaveCount(4);
  await expect(bytesB.nth(0)).toHaveText('10');
  await expect(bytesB.nth(1)).toHaveText('20');
  await expect(bytesB.nth(3)).toHaveText('40');
  const changedBytesB = rowB200.getByTestId('latest-data').locator('.byte-changed');
  await expect(changedBytesB).toHaveCount(1);
  await expect(bytesB.nth(2)).toHaveAttribute('data-changed', 'true');
  await expect(rowB200.getByTestId('latest-interval')).toHaveText('20.000');
  await expect(rowB200.getByTestId('latest-status')).toHaveAttribute('data-status', 'changed');

  // CAN_B 0x201: 100 ms 以降停止 -> 更新途絶（stale）
  await expect(rowB201.getByTestId('latest-count')).toHaveText('3');
  await expect(rowB201.getByTestId('latest-status')).toHaveAttribute('data-status', 'stale');

  const shotsDir = process.env['VEHICLE_SIL_GUI_SHOTS'];
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({
      path: join(shotsDir, 'acceptance1-dualbus-real.png'),
      fullPage: true,
    });
  }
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

async function killChild(proc: ChildProcessWithoutNullStreams | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((r) => proc.once('exit', () => r())),
    new Promise<void>((r) => setTimeout(r, 3000)),
  ]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

test('attaches to a standalone external SIL Kit simulation via /can without a Run, displays untimed frames, and detaches cleanly', async ({
  page,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  test.skip(!launcher, 'requires VEHICLE_SIL_GUI_LAUNCHER');
  const buildRoot = resolve(dirname(launcher!), '../..');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const registryExe =
    ['Debug', 'Release', 'RelWithDebInfo']
      .map((cfg) => join(buildRoot, cfg, `sil-kit-registry${exe}`))
      .find((candidate) => existsSync(candidate)) ??
    join(buildRoot, 'Debug', `sil-kit-registry${exe}`);
  const peerExe = join(buildRoot, 'tests', 'launch', `silkit_can_demo_peer${exe}`);
  test.skip(
    !existsSync(registryExe) || !existsSync(peerExe),
    'requires built sil-kit-registry and silkit_can_demo_peer',
  );

  const workDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-e2e-ext-can-'));
  const silkitCfg = join(workDir, 'loopback_silkit.json');
  writeFileSync(
    silkitCfg,
    '{"Middleware":{"AcceptorUris":["tcp://127.0.0.1:0"],"EnableDomainSockets":false}}\n',
    'utf-8',
  );

  let regProc: ChildProcessWithoutNullStreams | null = null;
  let writerProc: ChildProcessWithoutNullStreams | null = null;
  try {
    regProc = spawn(registryExe, ['--listen-uri', 'silkit://127.0.0.1:0'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let regOut = '';
    regProc.stdout.on('data', (chunk: Buffer) => {
      regOut += chunk.toString('utf-8');
    });
    regProc.stderr.on('data', (chunk: Buffer) => {
      regOut += chunk.toString('utf-8');
    });

    let extUri = '';
    await expect
      .poll(
        () => {
          const line = regOut
            .split(/\r?\n/)
            .find((l) => l.includes('SIL Kit Registry listening on '));
          if (line) {
            extUri = line.split('SIL Kit Registry listening on ')[1]?.trim() ?? '';
          }
          return extUri;
        },
        { timeout: RUN_TIMEOUT },
      )
      .toMatch(/^silkit:\/\/127\.0\.0\.1:\d+$/);

    writerProc = spawn(
      peerExe,
      [
        '--role',
        'writer',
        '--mode',
        'autonomous-async',
        '--name',
        'CanWriter',
        '--registry-uri',
        extUri,
        '--network',
        'CAN1',
        '--period-ms',
        '5',
        '--silkit-config',
        silkitCfg,
        '--stdin-control',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let writerOut = '';
    writerProc.stdout.on('data', (chunk: Buffer) => {
      writerOut += chunk.toString('utf-8');
    });
    await expect.poll(() => writerOut, { timeout: RUN_TIMEOUT }).toContain('READY');

    // Run page navigation -> /can without starting any managed Run
    await page.locator('a[href="/can"]').first().click();
    await expect(page).toHaveURL(/\/can$/);
    await page.getByTestId('can-external-toggle').click();
    await expect(page.getByTestId('can-external-panel')).toBeVisible();
    await page.getByTestId('can-external-uri').fill(extUri);
    await page.getByTestId('can-external-networks').fill('CAN1');
    await page.getByTestId('can-external-connect').click();

    await expect(page.getByTestId('can-external-provenance')).toContainText(extUri, {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.getByTestId('can-visibility-badge')).toHaveAttribute(
      'data-visibility',
      'recording',
      { timeout: RUN_TIMEOUT },
    );

    // Send 8 autonomous untimed CAN FD frames and verify GUI displays explicit untimed provenance (—)
    writerProc.stdin.write('send 8\n');
    await expect
      .poll(async () => await page.getByTestId('can-row').count(), { timeout: RUN_TIMEOUT })
      .toBeGreaterThanOrEqual(8);
    await expect(page.getByTestId('can-untimed-note')).toBeVisible();
    await expect(page.getByTestId('can-row').first().locator('td').nth(0)).toHaveText('—');
    await expect(page.getByTestId('can-row').first().locator('td').nth(2)).toHaveText('CAN1');
    await expect(page.getByTestId('can-row').first().locator('td').nth(3)).toHaveText('0x003');

    await page.getByTestId('can-external-disconnect').click();
    await expect(page.getByTestId('can-visibility-badge')).toHaveAttribute(
      'data-visibility',
      'ended',
      { timeout: RUN_TIMEOUT },
    );
    expect(writerProc.exitCode).toBeNull();
  } finally {
    if (writerProc && writerProc.exitCode === null) {
      writerProc.stdin.write('stop\n');
      writerProc.stdin.end();
      await killChild(writerProc);
    }
    await killChild(regProc);
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('real 5,000-frame live Latest view (1x 0x123 + 4,999x 0x456) and small-ring recording eviction vs 4k display window', async ({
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
  test.skip(!existsSync(peerExe), 'requires built silkit_can_demo_peer');

  const burst5kFile = join(e2eRoot!, 'burst_5000_e2e.yaml');
  const burstEvictFile = join(e2eRoot!, 'burst_evict_e2e.yaml');
  const peerPosix = peerExe.replace(/\\/g, '/');
  writeFileSync(
    burst5kFile,
    `vehicle_sil_simulation: 3\ntime_step_ms: 5\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n  - name: BurstWriter\n    describe: false\n    command: ['${peerPosix}', '--role', 'writer', '--mode', 'coordinated-sync', '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1', '--step-ms', '10', '--burst-at-step-ms', '10', '--burst-seq', '0x123:1,0x456:4999']\n`,
    'utf-8',
  );
  writeFileSync(
    burstEvictFile,
    `vehicle_sil_simulation: 3\ntime_step_ms: 5\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n  - name: EvictWriter\n    describe: false\n    command: ['${peerPosix}', '--role', 'writer', '--mode', 'coordinated-sync', '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1', '--step-ms', '10', '--burst-at-step-ms', '10', '--burst-seq', '0x123:1,0x456:2000', '--burst-fd-64']\n`,
    'utf-8',
  );

  const origin = new URL(page.url()).origin;
  const headers = {
    Authorization: `Bearer ${guiToken()}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Start 5,000-frame full-retention run paused, step 20 ms so 1x 0x123 + 4,999x 0x456 sit in live C++ ring
    const startRes = await page.request.post(`${origin}/api/run`, {
      headers,
      data: {
        file: 'burst_5000_e2e.yaml',
        start_paused: true,
        stop_at_ms: 50,
        speed: 'max',
        record_can: true,
        can_max_bytes: 16 * 1024 * 1024,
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
      data: { command: 'step', ms: 20, id: 1, run_id: runId, instance },
    });
    expect(stepRes.ok()).toBe(true);

    await page.goto(`/can#token=${guiToken()}`);
    await expect(page.getByTestId('can-total-frames')).toContainText('5000', {
      timeout: RUN_TIMEOUT,
    });
    // Full retention: NO recording ring eviction, while 4,000-frame live display window notice is shown
    await expect(page.getByTestId('can-retention-evicted')).toHaveCount(0);
    await expect(page.getByTestId('can-client-evicted')).toHaveAttribute(
      'data-eviction-kind',
      'display-window',
    );

    // Switch to Latest view while LIVE -> renders 0x123 (count=1) and 0x456 (count=4999) from live GetCanLatest!
    await page.getByTestId('view-latest').click();
    await expect(page.getByTestId('can-latest-scope')).toHaveAttribute('data-scope', 'ring-full');
    const rows = page.getByTestId('can-latest-row');
    await expect(rows).toHaveCount(2, { timeout: RUN_TIMEOUT });
    await expect(rows.nth(0)).toContainText('0x123');
    await expect(rows.nth(0).getByTestId('latest-count')).toHaveText('1');
    await expect(rows.nth(0).getByTestId('latest-data').locator('.byte')).toHaveText([
      '12',
      '30',
      '00',
      '01',
    ]);
    await expect(rows.nth(1)).toContainText('0x456');
    await expect(rows.nth(1).getByTestId('latest-count')).toHaveText('4999');
    await expect(rows.nth(1).getByTestId('latest-data').locator('.byte')).toHaveText([
      '45',
      '60',
      '13',
      '87',
    ]);

    // Finish the 5,000-frame run
    await page.request.post(`${origin}/api/time`, {
      headers,
      data: { command: 'resume', id: 2, run_id: runId, instance },
    });
    await expect(page.getByTestId('can-visibility-badge')).toContainText('終了', {
      timeout: RUN_TIMEOUT,
    });

    // 2. Small-ring eviction run (can_max_bytes = 65,536) -> shows recording-ring eviction banner + ring-evicted scope
    const evRes = await page.request.post(`${origin}/api/run`, {
      headers,
      data: {
        file: 'burst_evict_e2e.yaml',
        stop_at_ms: 40,
        speed: 'max',
        record_can: true,
        can_max_bytes: 65_536,
      },
    });
    expect(evRes.ok()).toBe(true);
    await expect(page.getByTestId('can-retention-evicted')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('can-retention-evicted')).toHaveAttribute(
      'data-eviction-kind',
      'recording-ring',
    );
    await expect(page.getByTestId('can-latest-scope')).toHaveAttribute(
      'data-scope',
      'ring-evicted',
    );
    await expect(rows).toHaveCount(1, { timeout: RUN_TIMEOUT });
    await expect(rows.nth(0)).toContainText('0x456');
  } finally {
    await stopIfRunning(page).catch(() => undefined);
    rmSync(burst5kFile, { force: true });
    rmSync(burstEvictFile, { force: true });
  }
});

test('J1939 TP live -> saved .canlog replay parity (20B BAM, RTS/CTS distinct ACK time, aborted status, constituent frames & jump-to-Raw)', async ({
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

  const tpDemoFile = join(e2eRoot!, 'j1939_tp_demo_e2e.yaml');
  const peerPosix = peerExe!.replace(/\\/g, '/');
  writeFileSync(
    tpDemoFile,
    `vehicle_sil_simulation: 3\ntime_step_ms: 5\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n  - name: J1939TpDemo\n    describe: false\n    command: ['${peerPosix}', '--role', 'writer', '--mode', 'coordinated-sync', '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1', '--step-ms', '5', '--j1939-tp-demo']\n`,
    'utf-8',
  );

  const origin = new URL(page.url()).origin;
  const headers = {
    Authorization: `Bearer ${guiToken()}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };

  const captureRowSummary = async () => {
    const rowEls = page.getByTestId('can-row');
    const n = await rowEls.count();
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const r = rowEls.nth(i);
      out.push(
        [
          await r.getAttribute('data-seq'),
          await r.getAttribute('data-transport'),
          await r.getAttribute('data-status'),
          await r.getAttribute('data-pgn'),
          await r.getAttribute('data-length'),
        ].join('|'),
      );
    }
    return out;
  };

  try {
    const startRes = await page.request.post(`${origin}/api/run`, {
      headers,
      data: {
        file: 'j1939_tp_demo_e2e.yaml',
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

    // 1. Live reconstructed J1939 view
    await page.goto(`/can#token=${guiToken()}`);
    await page.getByTestId('mode-j1939').click();
    await expect(page.getByTestId('can-trace-table')).toHaveAttribute(
      'data-j1939-reconstructed',
      'true',
      { timeout: RUN_TIMEOUT },
    );
    await expect(page.getByTestId('can-row')).toHaveCount(5, { timeout: RUN_TIMEOUT });
    const liveSummary = await captureRowSummary();

    const liveBamRow = page.locator('[data-testid="can-row"][data-pgn="0xFECA"]');
    await liveBamRow.click();
    await expect(page.getByTestId('inspector-j1939-payload')).toHaveText(
      '10 11 12 13 14 15 16 17 18 19 1A 1B 1C 1D 1E 1F 20 21 22 23',
      { timeout: RUN_TIMEOUT },
    );
    await expect(page.getByTestId('inspector-j1939-frame-row')).toHaveCount(4);

    const shotsDir = process.env['VEHICLE_SIL_GUI_SHOTS'];
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: join(shotsDir, 'j1939-tp-live-bam.png'), fullPage: true });
    }

    // Resume to end run so .canlog is saved to disk
    await page.request.post(`${origin}/api/time`, {
      headers,
      data: { command: 'resume', id: 2, run_id: runId, instance },
    });
    await expect(page.getByTestId('can-visibility-badge')).toContainText('終了', {
      timeout: RUN_TIMEOUT,
    });

    // 2. Saved .canlog replay view -> exact parity with live!
    await page.goto(`/can?timeline=api/timeline/${runId}&mode=j1939#token=${guiToken()}`);
    await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('can-row')).toHaveCount(5, { timeout: RUN_TIMEOUT });
    expect(await captureRowSummary()).toEqual(liveSummary);

    // Check RTS/CTS distinct Message time (45.000) vs ACK time (55.000) and reverse CTS/EOMA
    await page.locator('[data-testid="can-row"][data-pgn="0xFECE"]').click();
    await expect(page.getByTestId('inspector-j1939-time')).toHaveText('45.000');
    await expect(page.getByTestId('inspector-j1939-ack-time')).toHaveText('55.000');
    await expect(page.getByTestId('inspector-j1939-frame-row')).toHaveCount(6);
    if (shotsDir) {
      await page.screenshot({ path: join(shotsDir, 'j1939-tp-replay-rts.png'), fullPage: true });
    }

    // Click constituent CTS frame -> jumps to Raw CAN with individual TP frames intact
    await page.locator('[data-testid="inspector-j1939-frame-row"][data-role="cts"]').click();
    await expect(page.getByTestId('can-trace-table')).toHaveAttribute('data-mode', 'raw');
    await expect(page.getByTestId('inspector-raw-id')).toContainText('0x1CEC1021');
  } finally {
    await stopIfRunning(page).catch(() => undefined);
    rmSync(tpDemoFile, { force: true });
  }
});

test('registers a real YAML codec via /can UI and decodes real 20B J1939 BAM signals past byte 8 while suppressing aborted transfers', async ({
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
  } finally {
    await page.request
      .post(`${origin}/api/can-codecs/unregister`, { headers, data: { all: true } })
      .catch(() => undefined);
    await stopIfRunning(page).catch(() => undefined);
    rmSync(tpDemoFile, { force: true });
  }
});
