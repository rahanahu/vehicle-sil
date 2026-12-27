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
  selectOption,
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
  'control-server,initial-control-v1,scenario-control,scenario-end-ms,scenario-handover,scenario-cases,scenario-templates';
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
  writeFileSync(
    join(root, 'scenarios', 'u07_params.yaml'),
    [
      'vehicle_sil_scenario: 2',
      'name: u07 params',
      'parameters:',
      '  count:',
      '    default: 1',
      '  scale:',
      '    type: number',
      '    default: 1.5',
      '  tag:',
      '    type: string',
      '    default: "0"',
      '  pick:',
      '    type: integer',
      '    values: ["1", "9007199254740993"]',
      '    default: 1',
      '  free_param:',
      '    description: untyped without default',
      'cases:',
      '  base:',
      '    params: {}',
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
    env: { REPLAY_TICK_MS: '10', REPLAY_FEATURES: FEATURES },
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
  await selectOption(page, config, 'simulation.yaml', { exact: true });
  const checked = page.waitForResponse(
    (r) => r.url().endsWith('/api/check') && r.request().postDataJSON().scenario === scenario,
  );
  await selectOption(
    page,
    page.getByRole('combobox', { name: 'シナリオ' }),
    scenario.split('/').pop()!,
    { exact: true },
  );
  await checked;
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-scenario')).toContainText(scenario);
  await selectRunTab(page, 'overview');
  await openAdvancedOptions(page);
  await expect(page.getByTestId('start-paused').locator('input[type="checkbox"]')).toBeEnabled();
}

async function startOnPage(page: Page) {
  const start = page.getByTestId('start');
  await expect(start).toHaveAttribute('data-armed', 'true');
  const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  await start.click();
  expect((await response).status()).toBe(200);
}

test('runs passing scenario with default no-handover', async ({ page }) => {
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
});

test('runs failing scenario with step breakdown', async ({ page }) => {
  await chooseScenario(page, 'scenarios/fails.yaml');
  await startOnPage(page);
  const card = page.getByTestId('scenario-card');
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
  ).json()) as {
    instance: string;
    session: {
      id: string;
      variables: { peers: { name: string; incarnation: string; connection_id: number }[] };
    };
  };
  const enginePeer = sessionResp0.session.variables.peers.find((p) => p.name === 'Engine')!;
  const write = await page.request.post(new URL('api/write', target.base).href, {
    headers: { Authorization: `Bearer ${target.token}`, Origin: new URL(target.base).origin },
    data: {
      instance: sessionResp0.instance,
      run_id: sessionResp0.session.id,
      writes: { Engine: { 'engine.demand': 30 } },
      targets: {
        Engine: { incarnation: enginePeer.incarnation, connection_id: enginePeer.connection_id },
      },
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

test('handover disables stop_at_ms, pauses at end at speed=max, and unlocks manual write + step', async ({
  page,
}) => {
  await page.goto(`${target.base}#token=${target.token}`);
  await inSync(page);
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');

  await selectOption(
    page,
    page.getByRole('combobox', { name: '構成ファイル' }),
    'simulation.yaml',
    {
      exact: true,
    },
  );
  await selectOption(page, page.getByRole('combobox', { name: 'シナリオ' }), 'throttle.yaml', {
    exact: true,
  });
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
  await expect(demand.getByTestId('widget-unsent')).toBeVisible();

  // Step on the same screen admits the edited value before advancing.
  await page.getByTestId('header-step-ms').fill('100');
  await page.getByTestId('header-step').click();
  await expect(page.getByTestId('sim-time')).toHaveText('1.100 s', { timeout: RUN_TIMEOUT });
  await page.getByTestId('nav').getByRole('link', { name: '実行' }).click();
  await selectRunTab(page, 'diagnostics');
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
});

test('selects variant, case (with only disabled), typed parameters, and resets with the registered session intent', async ({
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

  const resetReq = page.waitForRequest(
    (r) => r.url().endsWith('/api/run') && r.method() === 'POST',
  );
  const resetRes = page.waitForResponse(
    (r) => r.url().endsWith('/api/run') && r.request().method() === 'POST',
  );
  await page.getByTestId('reset-run').click();
  expect((await resetReq).postDataJSON()).toMatchObject({
    file: 'variants.yaml',
    variant: 'small',
    scenario: 'scenarios/cases_typed.yaml',
    case: 'normal',
    params: { code: '0123', flag: false, throttle: 75 },
    if_current: { run_id: firstId },
  });
  const secondId = ((await (await resetRes).json()) as { run_id: string }).run_id;
  expect(secondId).not.toBe(firstId);
  await expect(page.getByTestId('result-card')).toHaveAttribute('data-session', secondId, {
    timeout: RUN_TIMEOUT,
  });
});

test('シナリオパラメーターの安全整数外入力を静かに丸めず拒否し、復旧後に正確な値を送る (U07)', async ({
  page,
}) => {
  await page.goto(`${target.base}#token=${target.token}`);
  await inSync(page);
  await page.getByRole('combobox', { name: '構成ファイル' }).click();
  await page.getByRole('option', { name: 'forever.yaml', exact: true }).click();
  await selectRunTab(page, 'overview');

  await page.getByTestId('scenario-select').click();
  await page.getByRole('option', { name: 'u07_params.yaml', exact: true }).click();
  await page.getByTestId('case-select').click();
  const initialCheck = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/check') &&
      r.request().method() === 'POST' &&
      (r.request().postDataJSON() as Record<string, unknown>)['scenario'] ===
        'scenarios/u07_params.yaml' &&
      (r.request().postDataJSON() as Record<string, unknown>)['case'] === 'base',
  );
  await page.getByRole('option', { name: 'base', exact: true }).click();
  await initialCheck;
  await expect(page.getByTestId('scenario-params-panel')).toBeVisible();

  const checkBodies: Record<string, unknown>[] = [];
  const runBodies: Record<string, unknown>[] = [];
  page.on('request', (req) => {
    if (req.method() !== 'POST') return;
    if (req.url().endsWith('/api/check')) {
      checkBodies.push(req.postDataJSON() as Record<string, unknown>);
    } else if (req.url().endsWith('/api/run')) {
      runBodies.push(req.postDataJSON() as Record<string, unknown>);
    }
  });

  // 1. Untyped param with numeric default: entering 9007199254740993 marks invalid and blocks check/run
  const countInput = page.getByTestId('param-input-count');
  await countInput.fill('9007199254740993');
  await expect(countInput).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('param-error-count')).toContainText('9007199254740991');
  await expect(page.getByTestId('start')).toHaveAttribute('aria-disabled', 'true');

  // Explicit string keeps 9007199254740993 as a string without error
  const tagInput = page.getByTestId('param-input-tag');
  await tagInput.fill('9007199254740993');
  await expect(tagInput).toHaveAttribute('aria-invalid', 'false');

  // Untyped param with NO default rejects unsafe integer instead of falling back to string
  const freeInput = page.getByTestId('param-input-free_param');
  await freeInput.fill('-9007199254740993');
  await expect(freeInput).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('param-error-free_param')).toContainText('9007199254740991');

  // Recheck button on Diagnostics tab is disabled while param is invalid; Start sends 0 requests
  await selectRunTab(page, 'diagnostics');
  await expect(
    page.getByTestId('check-card').locator('button', { hasText: '照合し直す' }),
  ).toBeDisabled();
  await selectRunTab(page, 'overview');
  await page.getByTestId('start').click({ force: true });
  expect(checkBodies).toHaveLength(0);
  expect(runBodies).toHaveLength(0);

  // 2. Select option with unsafe integer marks invalid and keeps check/run blocked
  await countInput.fill('9007199254740991');
  await freeInput.fill('0123');
  await page.getByTestId('param-input-pick').click();
  await page.getByRole('option', { name: '9007199254740993', exact: true }).click();
  await expect(page.getByTestId('param-error-pick')).toContainText('9007199254740991');
  await expect(page.getByTestId('start')).toHaveAttribute('aria-disabled', 'true');

  // 3. Recover select back to valid "1" and set scientific float -> single check & run send exact payload
  const recoveredCheck = page.waitForResponse(
    (r) => r.url().endsWith('/api/check') && r.request().method() === 'POST',
  );
  await page.getByTestId('param-input-scale').fill('1.5e-5');
  await page.getByTestId('param-input-pick').click();
  await page.getByRole('option', { name: '1', exact: true }).click();
  await recoveredCheck;
  await expect(page.getByTestId('start')).not.toHaveAttribute('aria-disabled', 'true');

  const runReq = page.waitForRequest((r) => r.url().endsWith('/api/run') && r.method() === 'POST');
  await startOnPage(page);
  const sent = (await runReq).postDataJSON() as Record<string, unknown>;
  expect(sent['params']).toEqual({
    count: 9007199254740991,
    scale: 1.5e-5,
    tag: '9007199254740993',
    pick: 1,
    free_param: '0123',
  });
  expect(typeof (sent['params'] as Record<string, unknown>)['tag']).toBe('string');
  expect(typeof (sent['params'] as Record<string, unknown>)['free_param']).toBe('string');
});
