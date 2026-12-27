// シナリオ・手動タイムライン・イベント/CAN 相関の代表的な実ランチャー E2E 試験。
// 記録 end_ms / ハンドオーバー / マルチケース・型付きパラメーター再実行の実ランチャー検証は
// gui/server/tests/test_real_variables.py・test_real_launcher.py、UI 検証は gui/web/e2e/scenario.spec.ts で担保する。
import { expect, test } from '@playwright/test';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GUI_PORT, guiToken } from '../support/gui-server';
import { scaled } from '../support/timeouts';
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
import {
  Target,
  numberOf,
  openVariables,
  stopRun,
  waitForVariables,
  widget,
} from '../support/variables-page';

test('a real scenario run: the variables are read but not written, the time and the stop button work', async ({
  page,
}) => {
  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  const headers = { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin };
  await stopRun(page, target, RUN_TIMEOUT);
  // 速さ 0.01: 例のシナリオ（仮想時間で 1 秒足らず）が 1 分以上かかり、確かめ終わるまで終わらない
  const response = await page.request.post(new URL('api/run', target.base).href, {
    headers,
    data: {
      file: 'forever.yaml',
      disable: [],
      scenario: 'scenarios/throttle_step.yaml',
      speed: 0.01,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  try {
    await openVariables(page, target);
    await expect(page.getByTestId('variables-notice')).toContainText(
      'シナリオの実行中は書けません',
      {
        timeout: RUN_TIMEOUT,
      },
    );
    // シナリオが時刻 0 に書いたスロットル（50 %）が見える
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.throttle'), { timeout: RUN_TIMEOUT })
      .toBe(50);
    const throttle = widget(page, 'Engine', 'engine.throttle');
    const slider = throttle.getByRole('slider', { name: 'engine.throttle' });
    await expect(slider).toBeDisabled();
    await expect(throttle).toContainText('シナリオの実行中は書けません');
    // 押しても書かない（誤りも出ない）
    await slider.focus();
    await page.keyboard.press('End');
    await expect(throttle).toHaveAttribute('data-write', 'idle');
    await expect(throttle.getByTestId('widget-error')).toHaveText('');
    expect(await numberOf(page, 'Engine', 'engine.throttle')).toBe(50);

    // 時刻の操作と停止は、実行の画面から
    await openRun(page);
    const pause = page.getByTestId('pause');
    await expect(pause).not.toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });
    await pause.click();
    const resume = page.getByTestId('resume');
    await expect(resume).not.toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });
    await resume.click();
    await expect(pause).not.toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });
    await press(stopButton(page));
    await expect(page.getByTestId('scenario-card').getByTestId('scenario-outcome')).toContainText(
      'シナリオは終わる前に止まりました',
      { timeout: RUN_TIMEOUT },
    );
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});

test('representative failing run: extra non-judgment signal plus post-failure tail recording shows failure marker, post-failure waveforms, and search/hide/restore', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  const headers = { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin };
  const app = (await (
    await page.request.get(new URL('api/app', target.base).href, { headers })
  ).json()) as {
    launcher?: { version?: { features?: string[] } };
  };
  const features = app.launcher?.version?.features ?? [];
  test.skip(
    !features.includes('record-signals') ||
      !features.includes('record-after-fail') ||
      !features.includes('timeline'),
    'launcher does not advertise record-signals / record-after-fail / timeline',
  );

  const rootDir = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  if (!rootDir) throw new Error('VEHICLE_SIL_GUI_E2E_ROOT is not set');
  const scenarioPath = join(rootDir, 'scenarios', 'representative_post_fail_e2e.yaml');
  writeFileSync(
    scenarioPath,
    [
      'vehicle_sil_scenario: 2',
      'name: representative post-failure tail recording',
      'steps:',
      '  - name: apply throttle',
      '    at_ms: 0',
      '    set:',
      '      Engine.engine.throttle: 50',
      '  - name: wait for engine speed',
      '    wait_until:',
      '      Engine.engine.speed: { ge: 1700 }',
      '    timeout_ms: 200',
      '',
    ].join('\n'),
    'utf8',
  );

  await openRun(page);
  await stopIfRunning(page);
  try {
    await choose(page, 'simulation.yaml');
    await page.getByTestId('scenario-select').click();
    await page
      .getByRole('option', { name: 'representative_post_fail_e2e.yaml', exact: true })
      .click();
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-scenario')).toContainText(
      'representative_post_fail_e2e.yaml',
      { timeout: RUN_TIMEOUT },
    );

    // Configure 300 ms post-failure tail recording
    await openAdvancedOptions(page);
    const tailInput = page.getByTestId('record-after-fail-ms');
    await expect(tailInput).toBeVisible();
    const tailCheck = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/check') &&
        (r.request().postDataJSON() as Record<string, unknown>)['record_after_fail_ms'] === 300,
    );
    await tailInput.fill('300');
    await tailCheck;

    // Select extra non-judgment signal Dashboard.dashboard.engine_speed
    const disclosure = page.getByTestId('record-signals');
    await expect(disclosure).toBeVisible();
    await disclosure.locator('summary').click();
    const dashSpeedBox = page
      .getByTestId('record-signal-option-Dashboard.dashboard.engine_speed')
      .getByRole('checkbox');
    if (!(await dashSpeedBox.isChecked())) {
      const recordCheck = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/check') &&
          Array.isArray((r.request().postDataJSON() as Record<string, unknown>)['record']) &&
          ((r.request().postDataJSON() as Record<string, unknown>)['record'] as string[]).includes(
            'Dashboard.dashboard.engine_speed',
          ),
      );
      await dashSpeedBox.check();
      await recordCheck;
    }
    await expect(page.getByTestId('record-signals-count')).toContainText('1');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toContainText('通った', {
      timeout: RUN_TIMEOUT,
    });
    await selectRunTab(page, 'overview');

    await page.getByTestId('header-speed-max').click();
    const runReqPromise = page.waitForRequest(
      (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
    );
    const runId = await start(page);
    const runBody = (await runReqPromise).postDataJSON() as Record<string, unknown>;
    expect(runBody['record']).toEqual(['Dashboard.dashboard.engine_speed']);
    expect(runBody['record_after_fail_ms']).toBe(300);

    await expect(result(page, runId)).toContainText('失敗', { timeout: RUN_TIMEOUT });

    // Verify timeline JSON: failure at 200 ms, recorded_to_ms = 500 ms, post-failure waveform changes on BOTH signals
    const tlResp = await page.request.get(new URL(`api/timeline/${runId}`, target.base).href, {
      headers,
    });
    expect(tlResp.status()).toBe(200);
    const tlJson = (await tlResp.json()) as {
      scenario: { status: string; over_at_ms: number; failed_at_ms?: number };
      recorded_to_ms: number;
      steps: {
        index: number;
        status: string;
        at_ms: number | null;
        failure?: { at_ms: number } | null;
      }[];
      variables: { name: string; written: boolean; watched: boolean; recorded?: boolean }[];
      series: {
        variable: string;
        source: string;
        last_ms: number | null;
        points: [number, number][];
      }[];
    };
    expect(tlJson.scenario.status).toBe('failed');
    expect(tlJson.recorded_to_ms).toBe(500);
    const failedStep = tlJson.steps.find((s) => s.status === 'failed');
    expect(failedStep?.failure?.at_ms).toBe(200);

    const extraVar = tlJson.variables.find((v) => v.name === 'Dashboard.dashboard.engine_speed');
    expect(extraVar).toMatchObject({ written: false, watched: false, recorded: true });

    for (const signalName of ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed']) {
      const series = tlJson.series.find((s) => s.variable === signalName && s.source === 'sampled');
      expect(series, `sampled series for ${signalName}`).toBeDefined();
      expect(series!.last_ms).toBeGreaterThan(200);
      const beforeOrAt = series!.points.filter((p) => p[0] <= 200);
      const afterFail = series!.points.filter((p) => p[0] > 200 && p[0] <= 500);
      expect(afterFail.length, `${signalName} should have post-failure changes`).toBeGreaterThan(0);
      const valAtFail = beforeOrAt.at(-1)?.[1] ?? 0;
      const valAtEnd = afterFail.at(-1)![1];
      expect(valAtEnd, `${signalName} should continue rising after failure`).toBeGreaterThan(
        valAtFail,
      );
    }

    // Standard GUI logic analyzer auto-expands on failure with red failure marker and Around failure framing
    const scenarioCard = page.getByTestId('scenario-card');
    await expect(scenarioCard.getByTestId('timeline-toggle')).toHaveAttribute(
      'aria-expanded',
      'true',
      { timeout: RUN_TIMEOUT },
    );
    await expect(scenarioCard.getByTestId('timeline-failure-strip')).toContainText('200 ms', {
      timeout: RUN_TIMEOUT,
    });
    const timeline = scenarioCard.getByTestId('timeline-element');
    await expect(timeline).toBeVisible();
    // SVG vertical .fail-line has 0 bounding-box width; verify it is rendered across all lanes with positive height
    await expect(timeline.locator('.fail-line')).toHaveCount(4);
    const failLineMetrics = await timeline
      .locator('.fail-line')
      .first()
      .evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          x1: Number(el.getAttribute('x1')),
          y1: Number(el.getAttribute('y1')),
          y2: Number(el.getAttribute('y2')),
          display: style.display,
          visibility: style.visibility,
        };
      });
    expect(failLineMetrics.x1).toBeGreaterThan(0);
    expect(failLineMetrics.y2).toBeGreaterThan(failLineMetrics.y1);
    expect(failLineMetrics.display).not.toBe('none');
    expect(failLineMetrics.visibility).not.toBe('hidden');
    await expect(scenarioCard.getByTestId('timeline-visible-count')).toContainText('3 / 3');
    await expect(timeline).toContainText('Dashboard.dashboard.engine_speed');

    const aroundBtn = scenarioCard.getByTestId('timeline-window-around-failure');
    await expect(aroundBtn).toBeVisible();
    await aroundBtn.click();
    const aroundView = await timeline.evaluate((el) => {
      const t = el as HTMLElement & { from: number; to: number; cursor: number | null };
      return { from: t.from, to: t.to, cursor: t.cursor };
    });
    expect(aroundView.from).toBe(0);
    expect(aroundView.to).toBeGreaterThanOrEqual(500);
    expect(aroundView.cursor).toBe(200);

    // Non-judgment signal Dashboard.dashboard.engine_speed is searchable, hideable, and restorable
    await scenarioCard.getByTestId('timeline-signal-search').fill('dashboard.engine_speed');
    await expect(scenarioCard.getByTestId('timeline-visible-count')).toContainText('1 / 3');
    await expect(timeline.locator('button.lane-hide')).toHaveCount(1);
    await timeline.locator('button.lane-hide').first().click();
    await expect(scenarioCard.getByTestId('timeline-visible-count')).toContainText('0 / 3');
    const restoreChip = scenarioCard.locator(
      '[data-testid="timeline-restore-var"][data-variable="Dashboard.dashboard.engine_speed"]',
    );
    await expect(restoreChip).toBeVisible();
    await restoreChip.click();
    await expect(scenarioCard.getByTestId('timeline-visible-count')).toContainText('1 / 3');
  } finally {
    try {
      unlinkSync(scenarioPath);
    } catch {
      // ignore
    }
    await stopRun(page, target, RUN_TIMEOUT);
  }
});

test('real manual run with Recorded signals: writes scenario-free timeline and opens cleanly in standard GUI logic analyzer', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  const headers = { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin };
  const app = (await (
    await page.request.get(new URL('api/app', target.base).href, { headers })
  ).json()) as {
    launcher?: { version?: { features?: string[] } };
  };
  const features = app.launcher?.version?.features ?? [];
  test.skip(
    !features.includes('record-signals') ||
      !features.includes('timeline') ||
      !features.includes('manual-timeline'),
    'launcher does not advertise record-signals / timeline / manual-timeline',
  );

  await openRun(page);
  await stopIfRunning(page);
  try {
    await choose(page, 'simulation.yaml');
    // Ensure Scenario = None (manual run)
    await page.getByTestId('scenario-select').click();
    await page.getByRole('option', { name: 'なし（自分で操作する）', exact: true }).click();
    await openAdvancedOptions(page);
    await expect(page.getByTestId('record-after-fail-ms')).toHaveCount(0);

    // Select Engine.engine.speed and Dashboard.dashboard.engine_speed in Recorded signals
    const disclosure = page.getByTestId('record-signals');
    await expect(disclosure).toBeVisible();
    await disclosure.locator('summary').click();
    for (const signalName of ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed']) {
      const box = page.getByTestId(`record-signal-option-${signalName}`).getByRole('checkbox');
      if (!(await box.isChecked())) {
        const recCheck = page.waitForResponse(
          (r) =>
            r.url().endsWith('/api/check') &&
            Array.isArray((r.request().postDataJSON() as Record<string, unknown>)['record']) &&
            (
              (r.request().postDataJSON() as Record<string, unknown>)['record'] as string[]
            ).includes(signalName),
        );
        await box.check();
        await recCheck;
      }
    }
    await expect(page.getByTestId('record-signals-count')).toContainText('2');
    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toContainText('通った', {
      timeout: RUN_TIMEOUT,
    });

    // Start paused at virtual time 0, write throttle changes, step to 600 ms, then stop cleanly
    await openAdvancedOptions(page);
    await page.getByTestId('start-paused').getByRole('checkbox').check();
    await page.getByTestId('header-speed-max').click();
    const runReqPromise = page.waitForRequest(
      (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
    );
    const runId = await start(page);
    const runBody = (await runReqPromise).postDataJSON() as Record<string, unknown>;
    expect(runBody['scenario']).toBeUndefined();
    expect(runBody['record']).toEqual(['Dashboard.dashboard.engine_speed', 'Engine.engine.speed']);

    await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
    const sessionInfo = (await (
      await page.request.get(new URL('api/session', target.base).href, { headers })
    ).json()) as {
      instance: string;
      session: {
        variables: { peers: { name: string; incarnation: string; connection_id: number }[] };
      };
    };
    const enginePeer = sessionInfo.session.variables.peers.find((p) => p.name === 'Engine')!;
    const engineTarget = {
      Engine: { incarnation: enginePeer.incarnation, connection_id: enginePeer.connection_id },
    };
    const w1 = await page.request.post(new URL('api/write', target.base).href, {
      headers,
      data: {
        instance: sessionInfo.instance,
        run_id: runId,
        at_ms: 0,
        writes: { Engine: { 'engine.throttle': 60 } },
        targets: engineTarget,
      },
    });
    expect(w1.status(), await w1.text()).toBe(200);
    const w2 = await page.request.post(new URL('api/write', target.base).href, {
      headers,
      data: {
        instance: sessionInfo.instance,
        run_id: runId,
        at_ms: 350,
        writes: { Engine: { 'engine.throttle': 15 } },
        targets: engineTarget,
      },
    });
    expect(w2.status(), await w2.text()).toBe(200);

    await selectRunTab(page, 'diagnostics');
    await page.getByTestId('step-ms').fill('600');
    await page.getByTestId('step').click();
    await expect(page.getByTestId('sim-time')).toContainText('0.600 s', { timeout: RUN_TIMEOUT });
    await selectRunTab(page, 'overview');

    await press(stopButton(page));
    await expect(result(page, runId)).toBeVisible({ timeout: RUN_TIMEOUT });

    // Verify manual-run timeline JSON has scenario: null, empty steps/lines, and real sampled waveforms
    const tlResp = await page.request.get(new URL(`api/timeline/${runId}`, target.base).href, {
      headers,
    });
    expect(tlResp.status()).toBe(200);
    const tlJson = (await tlResp.json()) as {
      scenario: unknown;
      recorded_to_ms: number | null;
      steps: unknown[];
      lines: unknown[];
      variables: { name: string; written: boolean; watched: boolean; recorded?: boolean }[];
      series: { variable: string; source: string; points: [number, number][] }[];
    };
    expect(tlJson.scenario).toBeNull();
    expect(tlJson.recorded_to_ms).toBeGreaterThanOrEqual(500);
    expect(tlJson.steps).toEqual([]);
    expect(tlJson.lines).toEqual([]);
    for (const signalName of ['Engine.engine.speed', 'Dashboard.dashboard.engine_speed']) {
      const v = tlJson.variables.find((item) => item.name === signalName);
      expect(v).toMatchObject({ written: false, watched: false, recorded: true });
      const s = tlJson.series.find(
        (item) => item.variable === signalName && item.source === 'sampled',
      );
      expect(s, `sampled series for ${signalName}`).toBeDefined();
      expect(s!.points.length).toBeGreaterThan(2);
      expect(Math.max(...s!.points.map((p) => p[1]))).toBeGreaterThan(1000);
    }

    // Standard GUI logic analyzer opens automatically in the manual timeline card with zero scenario chrome or warning
    const card = page.getByTestId('manual-timeline-card');
    await expect(card).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('scenario-card')).toHaveCount(0);
    await expect(card.getByTestId('manual-timeline-link')).toHaveAttribute(
      'href',
      new RegExp(`%2Fapi%2Ftimeline%2F${runId}&`),
    );
    await expect(card.getByTestId('timeline-toggle')).toHaveAttribute('aria-expanded', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await expect(card.getByTestId('timeline-failure-strip')).toHaveCount(0);
    const timeline = card.getByTestId('timeline-element');
    await expect(timeline).toBeVisible();
    await expect(timeline.locator('[data-testid="not-decided"]')).toHaveCount(0);
    await expect(card.getByTestId('timeline-visible-count')).toContainText('2 / 2', {
      timeout: RUN_TIMEOUT,
    });
    await expect(timeline).toContainText('Engine.engine.speed');
    await expect(timeline).toContainText('Dashboard.dashboard.engine_speed');
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});

test('real vehicle_sil_launch: virtual-timestamped ECU events and J1939 CAN frames correlate with waveforms on engine_disconnect', async ({
  page,
}) => {
  test.setTimeout(scaled(90_000));
  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };
  const headers = { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin };
  const appResp = await page.request.get(new URL('api/app', target.base).href, { headers });
  const appJson = (await appResp.json()) as {
    launcher?: { version?: { features?: string[] } };
  };
  const features = appJson.launcher?.version?.features ?? [];
  test.skip(
    !features.includes('record-events') ||
      !features.includes('record-can') ||
      !features.includes('timeline'),
    'launcher does not advertise record-events / record-can / timeline',
  );

  await openRun(page);
  await stopIfRunning(page);
  try {
    await choose(page, 'simulation.yaml');
    const scCheck = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/check') &&
        (r.request().postDataJSON() as Record<string, unknown>)['scenario'] ===
          'scenarios/engine_disconnect.yaml',
    );
    await page.getByRole('combobox', { name: 'シナリオ' }).click();
    await page.getByRole('option', { name: 'engine_disconnect.yaml', exact: true }).click();
    await scCheck;

    // Opt in to recording virtual-timestamped structured ECU events and CAN frames
    await openAdvancedOptions(page);
    const recordEventsCb = page.getByTestId('record-events').getByRole('checkbox');
    await expect(recordEventsCb).toBeVisible();
    await expect(recordEventsCb).not.toBeChecked();
    const evCheck = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/check') &&
        (r.request().postDataJSON() as Record<string, unknown>)['record_events'] === true,
    );
    await recordEventsCb.check();
    await evCheck;

    const recordCanCb = page.getByTestId('record-can').getByRole('checkbox');
    await expect(recordCanCb).toBeVisible();
    await expect(recordCanCb).not.toBeChecked();
    const canCheck = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/check') &&
        (r.request().postDataJSON() as Record<string, unknown>)['record_can'] === true,
    );
    await recordCanCb.check();
    await canCheck;

    await selectRunTab(page, 'diagnostics');
    await expect(page.getByTestId('check-outcome')).toContainText('通った', {
      timeout: RUN_TIMEOUT,
    });
    await selectRunTab(page, 'overview');
    await page.getByTestId('header-speed-max').click();

    const runReqPromise = page.waitForRequest(
      (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
    );
    const runId = await start(page);
    const runBody = (await runReqPromise).postDataJSON() as Record<string, unknown>;
    expect(runBody['record_events']).toBe(true);
    expect(runBody['record_can']).toBe(true);
    await expect(result(page, runId)).toBeVisible({ timeout: RUN_TIMEOUT });

    // Verify timeline JSON contains real virtual-timestamped ECU events (bus disconnect at 300 ms) and J1939 CAN frames
    const tlResp = await page.request.get(new URL(`api/timeline/${runId}`, target.base).href, {
      headers,
    });
    expect(tlResp.status()).toBe(200);
    const tlJson = (await tlResp.json()) as {
      events?: { at_ms: number; participant: string; level: string; text: string }[];
      can_frames?: {
        at_ms: number;
        network: string;
        id: number;
        extended: boolean;
        dlc: number;
        data: string;
      }[];
    };
    expect(Array.isArray(tlJson.events)).toBe(true);
    const events = tlJson.events ?? [];
    expect(events.length).toBeGreaterThanOrEqual(2);
    const disconnectEvent = events.find((e) => e.participant === 'Engine' && e.at_ms === 300);
    expect(
      disconnectEvent,
      `expected Engine event at 300 ms in ${JSON.stringify(events)}`,
    ).toBeDefined();

    expect(Array.isArray(tlJson.can_frames)).toBe(true);
    const frames = tlJson.can_frames ?? [];
    expect(frames.length).toBeGreaterThan(0);
    const engineSpeedFrame = frames.find(
      (f) => f.network === 'J1939_CAN' && f.extended && ((f.id >>> 8) & 0xffff) === 0xff10,
    );
    expect(
      engineSpeedFrame,
      `expected J1939 engine speed (PGN 0xFF10) frame in ${JSON.stringify(frames.slice(0, 5))}`,
    ).toBeDefined();
    const addrClaimFrame = frames.find(
      (f) => f.network === 'J1939_CAN' && f.extended && ((f.id >>> 16) & 0xff) === 0xee,
    );
    expect(
      addrClaimFrame,
      `expected J1939 Address Claimed (PGN 0xEE00) frame in ${JSON.stringify(frames.slice(0, 5))}`,
    ).toBeDefined();

    // Open the inline logic analyzer on the passed Scenario card
    const card = page.getByTestId('scenario-card');
    await expect(card).toBeVisible({ timeout: RUN_TIMEOUT });
    const toggle = card.getByTestId('timeline-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
    }
    const timeline = card.getByTestId('timeline-element');
    await expect(timeline).toBeVisible({ timeout: RUN_TIMEOUT });

    // Severity ticks and synchronized ECU Events table render inside the embedded logic analyzer
    await expect(timeline.locator('[data-testid="ecu-event-tick"]').first()).toBeVisible({
      timeout: RUN_TIMEOUT,
    });
    const evRows = timeline.locator('[data-testid="ecu-event-row"]');
    await expect(evRows.first()).toBeVisible({ timeout: RUN_TIMEOUT });

    // Click the 300 ms Engine disconnect event row and verify waveform cursor pins to 300.0 ms
    const disconnectRow = timeline
      .locator('[data-testid="ecu-event-row"][data-event-at="300"]')
      .first();
    await expect(disconnectRow).toBeVisible();
    await disconnectRow.click();
    await expect(card.getByTestId('timeline-readout')).toContainText('300.0 ms');
    await expect(disconnectRow).toHaveAttribute('aria-selected', 'true');
    await expect(disconnectRow.locator('.ev-delta')).toHaveText('0 ms');

    // Synchronized CAN Frames table renders J1939 decode (PGN 0xFF10) when explicitly switched to J1939 mode
    const canRows = timeline.locator('[data-testid="can-frame-row"]');
    await expect(canRows.first()).toBeVisible({ timeout: RUN_TIMEOUT });
    await timeline.locator('[data-testid="can-frames-mode-j1939"]').click();
    await timeline.locator('[data-testid="can-frames-j1939-pgn"]').fill('0xFF10');
    await expect(canRows.first()).toBeVisible();
    await expect(canRows.first()).toContainText('0xFF10');
    await expect(canRows.first().locator('[data-da-kind="none"]')).toHaveText('—');

    // Click an engine-speed CAN frame row and verify waveform cursor pins to its virtual time with Δt = 0 ms
    const targetCanRow = canRows.nth(1);
    await expect(targetCanRow).toBeVisible();
    await targetCanRow.click();
    await expect(targetCanRow).toHaveAttribute('aria-selected', 'true');
    await expect(targetCanRow.locator('.can-delta')).toHaveText('0 ms');
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});
