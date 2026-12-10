// シナリオの実行・記録の YAML 保存・ハンドオーバー・バリアント/ケース/型付きパラメーター再実行を、
// 単一の共有 GUI サーバー（Control Server + scenario-* 機能つき stub_launcher.py）で通す。
import { expect, test, type Page } from '@playwright/test';
import { rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPLAY_LAUNCHER, GuiServer, copyConfigsRoot, launchGuiServer } from './support/gui-server';
import { waitForLayoutSettled } from './support/layout';
import {
  RUN_TIMEOUT,
  expectHandoverPausedSession,
  inSync,
  openAdvancedOptions,
  press,
  selectRunTab,
  stopButton,
} from './support/run-page';
import {
  Target,
  openVariables,
  startRun,
  stopRun,
  waitForVariables,
  widget,
} from './support/variables-page';

const FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,time-commands,control-links,scenario,' +
  'control-server,scenario-control,scenario-end-ms,scenario-handover,scenario-cases,scenario-templates';
const shots = process.env['VEHICLE_SIL_GUI_SHOTS'];

let root: string;
let server: GuiServer;
let target: Target;

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'only with the built screen');
  root = copyConfigsRoot('vehicle-sil-stub-scenario-');
  writeFileSync(
    join(root, 'scenarios', 'cases_typed.yaml'),
    [
      'vehicle_sil_scenario: 2',
      'name: typed cases',
      'parameters:',
      '  code:',
      '    type: string',
      '    description: leading zero tag',
      '  throttle:',
      '    type: integer',
      '    default: 40',
      '  mode:',
      '    type: string',
      '    values: [eco, sport]',
      '    default: eco',
      '  flag:',
      '    type: boolean',
      '    default: true',
      'cases:',
      '  normal:',
      '    params:',
      '      throttle: 50',
      '      code: "0001"',
      '  big_only:',
      '    only: [big]',
      '    params:',
      '      throttle: 90',
      '      code: "0900"',
      'steps:',
      '  - at_ms: 0',
      '    set: { Engine.engine.demand: 50 }',
      '',
    ].join('\n'),
    'utf8',
  );
  server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root,
    env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: FEATURES },
    port: 0,
  });
  target = { base: new URL('/', server.url).href, token: server.token };
});

test.afterEach(async ({ page }) => {
  if (target) await stopRun(page, target).catch(() => undefined);
});

test.afterAll(async () => {
  await server?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function chooseScenario(page: Page, scenario: string) {
  await page.goto(`${target.base}#token=${target.token}`);
  await inSync(page);
  const config = page.getByRole('combobox', { name: '構成ファイル' });
  await expect(config).toBeEnabled();
  await config.click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  const checked = page.waitForResponse(
    (r) => r.url().endsWith('/api/check') && r.request().postDataJSON().scenario === scenario,
  );
  await page.getByRole('combobox', { name: 'シナリオ' }).click();
  await page.getByRole('option', { name: scenario.split('/').pop(), exact: true }).click();
  await checked;
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-scenario')).toContainText(scenario);
  await selectRunTab(page, 'overview');
  await openAdvancedOptions(page);
  await expect(page.getByTestId('start-paused')).toHaveClass(/mat-mdc-checkbox-disabled/);
}

async function startOnPage(page: Page) {
  const start = page.getByTestId('start');
  await expect(start).toHaveAttribute('data-armed', 'true');
  const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  await start.click();
  expect((await response).status()).toBe(200);
}

test('runs passing scenario (default no-handover) and failing scenario with step breakdown', async ({
  page,
}) => {
  await chooseScenario(page, 'scenarios/throttle.yaml');
  await expect(page.getByTestId('after-scenario-stop')).toHaveClass(/mat-mdc-radio-checked/);
  const runReq = page.waitForRequest((r) => r.url().endsWith('/api/run') && r.method() === 'POST');
  await startOnPage(page);
  expect(
    ((await runReq).postDataJSON() as Record<string, unknown>)['after_scenario'],
  ).toBeUndefined();

  const card = page.getByTestId('scenario-card');
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは通りました/, {
    timeout: RUN_TIMEOUT,
  });
  await expect(card.getByTestId('scenario-step')).toHaveCount(3);
  await expect(page.getByTestId('result-card')).toContainText('シナリオが終わった');
  await expect(page.getByTestId('scenario-handover')).toHaveCount(0);

  await chooseScenario(page, 'scenarios/fails.yaml');
  await startOnPage(page);
  await expect(card.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
    timeout: RUN_TIMEOUT,
  });
  const steps = card.getByTestId('scenario-step');
  await expect(steps.nth(1)).toContainText('scenario-failed');
  await expect(steps.nth(2)).toContainText('動かなかった');
  await expect(page.getByTestId('result-card')).toContainText('scenarios/fails.yaml:7');
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('mat-sidenav-content').evaluate((element) => element.scrollTo(0, 0));
    await waitForLayoutSettled(page);
    await page.screenshot({ path: `${shots}/run-scenario-1280.png` });
  }
});

test('while a scenario runs, variables are read-only and writes are blocked', async ({ page }) => {
  await openVariables(page, target);
  const response = await page.request.post(new URL('api/run', target.base).href, {
    headers: { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin },
    data: { file: 'forever.yaml', disable: [], scenario: 'scenarios/throttle.yaml', speed: 0.001 },
  });
  expect(response.status()).toBe(200);
  await expect(page.getByTestId('variables-notice')).toContainText('シナリオの実行中は書けません', {
    timeout: RUN_TIMEOUT,
  });
  const demand = widget(page, 'Engine', 'engine.demand');
  await expect(demand.getByRole('slider', { name: 'engine.demand' })).toBeDisabled();
});

test('saves the writes of a run as a scenario YAML (mid-run without end_ms and post-stop with finalized end_ms)', async ({
  page,
}) => {
  await startRun(page, target, 'forever.yaml');
  await page.goto(`${target.base}#token=${target.token}`);
  const card = page.getByTestId('recording-card');
  await expect(card.getByTestId('recording-empty')).toBeVisible();
  await waitForVariables(page, target, 'Engine', RUN_TIMEOUT);
  const sessionResp0 = (await (
    await page.request.get(new URL('api/session', target.base).href, {
      headers: { Authorization: `Bearer ${target.token}` },
    })
  ).json()) as { instance: string; session: { id: string } };
  const write = await page.request.post(new URL('api/write', target.base).href, {
    headers: { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin },
    data: {
      instance: sessionResp0.instance,
      run_id: sessionResp0.session.id,
      writes: { Engine: { 'engine.demand': 30 } },
    },
  });
  expect(write.status(), await write.text()).toBe(200);
  await expect(card.getByTestId('recording-count')).toContainText('1 件', { timeout: RUN_TIMEOUT });
  await expect(card.getByTestId('recording-end-ms')).toHaveCount(0);

  const downloadMid = page.waitForEvent('download');
  await card.getByTestId('recording-save').click();
  const fileMid = await downloadMid;
  expect(fileMid.suggestedFilename()).toMatch(/^forever-run.+\.yaml$/);
  const midText = await readFile(await fileMid.path(), 'utf8');
  expect(midText).toContain('vehicle_sil_scenario: 2');
  expect(midText).toContain('Engine.engine.demand: 30.0');
  expect(midText).not.toMatch(/^end_ms:/m);

  await press(stopButton(page));
  await expect(page.getByTestId('result-card')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(card.getByTestId('recording-end-ms')).toBeVisible({ timeout: RUN_TIMEOUT });

  const sessionResp = (await (
    await page.request.get(new URL('api/session', target.base).href, {
      headers: { Authorization: `Bearer ${target.token}` },
    })
  ).json()) as { session: { result: { timing: { sim_ms: number } } } };
  const endedSimMs = sessionResp.session.result.timing.sim_ms;

  const downloadEnd = page.waitForEvent('download');
  await card.getByTestId('recording-save').click();
  const endText = await readFile(await (await downloadEnd).path(), 'utf8');
  expect(endText).toContain(`end_ms: ${endedSimMs}`);
  expect(endText).toContain('Engine.engine.demand: 30.0');
  expect(endText).not.toContain('hold_for_ms:');
});

test('handover disables stop_at_ms, pauses at end at speed=max, unlocks manual write + step, and skips handover on failed/interrupted runs', async ({
  page,
}) => {
  await page.goto(`${target.base}#token=${target.token}`);
  await inSync(page);
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');

  await page.getByRole('combobox', { name: '構成ファイル' }).click();
  await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
  await page.getByRole('combobox', { name: 'シナリオ' }).click();
  await page.getByRole('option', { name: 'throttle.yaml', exact: true }).click();
  await expect(page.getByTestId('after-scenario')).toBeVisible();

  const pauseCheck = page.waitForRequest(
    (r) =>
      r.url().endsWith('/api/check') &&
      (r.postDataJSON() as Record<string, unknown>)['after_scenario'] === 'pause',
  );
  await page.getByTestId('after-scenario-pause').click();
  await expect(page.getByTestId('stop-at-ms')).toBeDisabled();
  await expect(page.getByTestId('stop-at-ms')).toHaveValue('');
  expect(
    ((await pauseCheck).postDataJSON() as Record<string, unknown>)['stop_at_ms'],
  ).toBeUndefined();

  await page.getByTestId('header-speed-max').click();
  const runReqPromise = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const runResPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/run') && r.request().method() === 'POST',
  );
  await startOnPage(page);
  expect((await runReqPromise).postDataJSON()).toMatchObject({
    after_scenario: 'pause',
    speed: 'max',
  });
  const { run_id: runId } = (await (await runResPromise).json()) as { run_id: string };

  await expect(page.getByTestId('scenario-handover')).toContainText('1000 ms', {
    timeout: RUN_TIMEOUT,
  });
  await expectHandoverPausedSession(page, target.base, target.token);
  await expect(page.getByTestId('sim-time')).toHaveText('1.000 s');

  // Variables write unlocked on handed-over run
  await openVariables(page, target);
  const demand = widget(page, 'Engine', 'engine.demand');
  const demandSlider = demand.getByRole('slider', { name: 'engine.demand' });
  await expect(demandSlider).toBeEnabled();
  await demandSlider.focus();
  await page.keyboard.press('End');
  await expect(demand).toContainText('受け付けました', { timeout: RUN_TIMEOUT });

  // Return to Run page on same run_id, step +100 ms, then stop
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await selectRunTab(page, 'diagnostics');
  await page.getByTestId('step-ms').fill('100');
  await page.getByTestId('step').click();
  await expect(page.getByTestId('sim-time')).toHaveText('1.100 s', { timeout: RUN_TIMEOUT });
  const sessionResp = (await (
    await page.request.get(new URL('api/session', target.base).href, {
      headers: { Authorization: `Bearer ${target.token}` },
    })
  ).json()) as { session: { id: string; result: unknown; scenario: { handed_over: boolean } } };
  expect(sessionResp.session.id).toBe(runId);
  expect(sessionResp.session.scenario.handed_over).toBe(true);

  await press(stopButton(page));
  await selectRunTab(page, 'overview');
  await expect(page.getByTestId('result-card')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('scenario-handover')).toHaveCount(0);

  // Failed scenario with after_scenario=pause never shows handover
  await chooseScenario(page, 'scenarios/fails.yaml');
  await page.getByTestId('after-scenario-pause').click();
  await startOnPage(page);
  await expect(page.getByTestId('scenario-outcome')).toHaveText(/シナリオは失敗しました/, {
    timeout: RUN_TIMEOUT,
  });
  await expect(page.getByTestId('scenario-handover')).toHaveCount(0);
});

test('selects variant, case (with only disabled), typed parameters, and reruns with identical session intent', async ({
  page,
}) => {
  await page.goto(`${target.base}#token=${target.token}`);
  await inSync(page);
  await page.getByRole('combobox', { name: '構成ファイル' }).click();
  await page.getByRole('option', { name: 'variants.yaml', exact: true }).click();

  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-outcome')).toContainText('バリアントを選んでください。');
  await expect(page.getByTestId('check-outcome')).not.toHaveClass(/failed/);

  await selectRunTab(page, 'overview');
  await page.getByTestId('variant-select').click();
  await page.getByRole('option', { name: 'small', exact: true }).click();
  await page.getByTestId('scenario-select').click();
  await page.getByRole('option', { name: 'cases_typed.yaml', exact: true }).click();

  await page.getByTestId('case-select').click();
  const bigOption = page.getByRole('option', { name: /big_only/ });
  await expect(bigOption).toHaveAttribute('aria-disabled', 'true');
  await expect(bigOption).toContainText('バリアント big のみ対象');
  await page.getByRole('option', { name: 'normal', exact: true }).click();

  await page.getByTestId('param-input-code').fill('0123');
  await page.getByTestId('param-input-throttle').fill('75');
  await page.getByTestId('param-input-flag').click();
  await page.getByRole('option', { name: 'false', exact: true }).click();
  await expect(page.getByTestId('param-badge-throttle')).toHaveText('上書き');

  const firstReq = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const firstRes = page.waitForResponse(
    (r) => r.url().endsWith('/api/run') && r.request().method() === 'POST',
  );
  await startOnPage(page);
  const body = (await firstReq).postDataJSON() as Record<string, unknown>;
  expect(body).toMatchObject({
    variant: 'small',
    scenario: 'scenarios/cases_typed.yaml',
    case: 'normal',
    params: { code: '0123', flag: false, throttle: 75 },
  });
  const firstId = ((await (await firstRes).json()) as { run_id: string }).run_id;
  await expect(page.getByTestId('scenario-card').getByTestId('scenario-outcome')).toHaveText(
    /シナリオは通りました/,
    { timeout: RUN_TIMEOUT },
  );
  await expect(page.getByTestId('result-scenario-case')).toHaveText('normal');

  const rerunReq = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const rerunRes = page.waitForResponse(
    (r) => r.url().endsWith('/api/run') && r.request().method() === 'POST',
  );
  await page.getByTestId('scenario-rerun').click();
  expect((await rerunReq).postDataJSON()).toMatchObject({
    file: 'variants.yaml',
    variant: 'small',
    scenario: 'scenarios/cases_typed.yaml',
    case: 'normal',
    params: { code: '0123', flag: false, throttle: 75 },
  });
  const secondId = ((await (await rerunRes).json()) as { run_id: string }).run_id;
  expect(secondId).not.toBe(firstId);
  await expect(page.getByTestId('result-card')).toHaveAttribute('data-session', secondId, {
    timeout: RUN_TIMEOUT,
  });
});
