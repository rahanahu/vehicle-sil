// 実行の画面を、本物の GUI サーバーと流し直すランチャー（gui/server/tests/replay_launcher.py）で通す。
// 構成ファイルは gui/server/tests/configs/ で、ファイルごとに本物のランチャーの出力を録ったもの（recordings/）がある。
// サーバーは 1 つのセッションしか動かさないので、試験は順に動き、動かしたものは止めてから終わる。
import { Locator, Page, WebSocketRoute, expect, test } from './support/gui-test';
import { VIEWPORTS, findLayoutProblems, runViewportProblems } from './support/layout';
import {
  RUN_TIMEOUT,
  ServerSession,
  WORDS,
  choose,
  chosenFile,
  openAdvancedOptions,
  openRun,
  press,
  protocolExample,
  languageOf,
  result,
  selectRunTab,
  serverSession,
  start,
  startButton,
  stopButton,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';
import { scaled } from './support/timeouts';
import { guiToken } from './support/gui-server';

test.describe.configure({ mode: 'parallel' });

test.beforeEach(async ({ page, locale }) => {
  await openRun(page, languageOf(locale));
  await stopIfRunning(page, languageOf(locale));
});

test('a run that passes: phases, participants, logs and the result', async ({ page }) => {
  await choose(page, 'simulation.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-outcome')).toContainText('通った');
  for (const name of ['Engine', 'Dashboard', 'Logger']) {
    await expect(page.getByTestId(`check-participant-${name}`)).toBeVisible();
  }
  const session = await start(page);
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(result(page, session).getByTestId('result')).toContainText('成功');
  await expect(page.getByTestId('outcome')).toContainText('成功');
  await expect(
    page.getByRole('list', { name: '段階' }).locator('[aria-current="step"]'),
  ).toHaveText(/終了/);
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Engine')).toContainText('終了した');
  await expect(page.getByTestId('sim-time')).toHaveText(/^\d+\.\d{3} s$/);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible();
  await expect(startButton(page)).toHaveText(/開始/);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
});

/** 状態の帯の一時停止と再開のボタン（別々のボタンで、いつも開始と停止の後にある）。 */
const pauseButton = (page: Page) => page.getByTestId('pause');
const resumeButton = (page: Page) => page.getByTestId('resume');

test('the stop time keeps its instructions and describes an error until corrected', async ({
  page,
}) => {
  await choose(page, 'forever.yaml');
  await openAdvancedOptions(page);
  const input = page.getByTestId('stop-at-ms');
  const hint = /空欄なら自動停止しません/;
  const error = /停止時刻は 1 から/;
  await expect(input).toHaveAccessibleDescription(hint);
  await input.fill('0');
  await input.blur();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAccessibleDescription(hint);
  await expect(input).toHaveAccessibleDescription(error);
  await input.fill('1000');
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(input).toHaveAccessibleDescription(hint);
  await expect(input).not.toHaveAccessibleDescription(error);
});

/** 時刻の命令を送り、サーバーの応答を待つ（ランチャーが受けたかは、画面に command と time の事象で届く）。 */
async function command(page: Page, button: Locator, body: object): Promise<void> {
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/time'));
  await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  await button.click();
  // 画面は、操作先の実行と答えを結ぶための id を付けて送る
  expect((await sent).postDataJSON()).toEqual({
    ...body,
    id: expect.any(Number),
    run_id: expect.any(String),
    instance: expect.any(String),
  });
}

test('started paused: a step, resume, pause, a new speed, stop', async ({ page }) => {
  await choose(page, 'forever.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('start-paused').getByRole('checkbox').check();
  const session = await start(page);
  // 仮想時間 0 で止まっている: 再開とステップ送りだけが押せる。一時停止と再開は別のボタンで、場所は変わらない
  await expect(page.getByTestId('outcome')).toContainText('一時停止中', { timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('time-state')).toHaveText('一時停止中');
  await expect(page.getByTestId('time-sim')).toHaveText('0.000 s');
  await expect(pauseButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(resumeButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  const place = await resumeButton(page).boundingBox();

  // ステップ送り: ランチャーが自動で選んだ刻み（5 ms）で、実際に進む量を出す
  // ダブルクリックしても 1 回だけ進む（ランチャーの答えが届くまで、次を送らない）
  const steps: unknown[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/time')) steps.push(r.postDataJSON());
  });
  // A wrong amount: no error while it is typed; Enter (the field's form) says why and sends nothing
  await page.getByTestId('step-ms').fill('0');
  await expect(page.getByTestId('step-ms-error')).toHaveText('');
  await page.getByTestId('step-ms').press('Enter');
  await expect(page.getByTestId('step-ms-error')).toContainText('1 から');
  await expect(page.getByTestId('step-ms')).toHaveAttribute('aria-invalid', 'true');
  await page.getByTestId('step-ms').fill('２５');
  await expect(page.getByTestId('step-ms-error')).toHaveText('');
  await expect(page.getByTestId('step')).not.toHaveAttribute('aria-disabled', 'true');
  await page.getByTestId('step').dblclick();
  await expect(page.getByTestId('step-hint')).toContainText('25 ms');
  await expect(page.getByTestId('time-sim')).toHaveText('0.025 s');
  await expect(page.getByTestId('time-state')).toHaveText('一時停止中');
  expect(steps).toEqual([
    {
      command: 'step',
      ms: 25,
      id: expect.any(Number),
      run_id: session,
      instance: expect.any(String),
    },
  ]);

  await command(page, resumeButton(page), { command: 'resume' });
  await expect(page.getByTestId('outcome')).toContainText('実行中');
  await expect(resumeButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(pauseButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  // 動いている間は、ステップ送りはできない（理由を出す）
  await expect(page.getByTestId('step')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('step-hint')).toContainText('一時停止している間だけ');
  await expect
    .poll(async () =>
      Number((await page.getByTestId('time-sim').textContent())?.match(/[\d.]+/)?.[0]),
    )
    .toBeGreaterThan(0.1);

  await command(page, pauseButton(page), { command: 'pause' });
  await expect(page.getByTestId('outcome')).toContainText('一時停止中');
  expect(await resumeButton(page).boundingBox()).toEqual(place);

  // 速度を変える（一時停止はそのまま）
  const card = page.getByTestId('time-card');
  await card.getByRole('radio', { name: '倍率' }).click();
  await card.getByTestId('speed-factor').fill('2');
  await command(page, page.getByTestId('set-speed'), { command: 'speed', value: 2 });
  await expect(page.getByTestId('time-speed')).toHaveText('2 倍');
  await expect(page.getByTestId('header-speed-2')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('time-state')).toHaveText('一時停止中');

  await press(stopButton(page));
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  // 終わった後: 時間の進み方の要約。停止ボタンの表記は常に「停止」のまま
  await expect(result(page, session).getByTestId('timing')).toContainText('2 倍');
  await expect(result(page, session).getByTestId('timing')).toContainText('一時停止していた時間');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('time-card')).toHaveCount(0);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(stopButton(page)).toHaveText(/停止/);
  await expect(stopButton(page)).not.toHaveText(/止めています/);
  // 実行が終わったら、一時停止と再開は押せないまま残る
  await expect(pauseButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(resumeButton(page)).toHaveAttribute('aria-disabled', 'true');
});

test('a command the launcher refuses shows its reason', async ({ page }) => {
  await choose(page, 'forever.yaml');
  await start(page);
  await expect(pauseButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
    timeout: RUN_TIMEOUT,
  });
  await selectRunTab(page, 'diagnostics');
  // 画面はステップ送りを押させない（動いている）。ほかの道具から送られた命令の結果も、同じ所に出る
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const current = (await (await page.request.get('api/session', { headers })).json()) as {
    instance: string;
    session: { id: string };
  };
  await page.request.post('api/time', {
    headers,
    data: { instance: current.instance, run_id: current.session.id, command: 'step', ms: 10 },
  });
  await expect(page.getByTestId('time-refused')).toContainText('受け付けられませんでした');
  await expect(page.getByTestId('time-refused')).toContainText(
    'step works while the simulation is paused',
  );
  await stopOnServer(page);
});

test('a run behind real time says so in words, also after it ended', async ({ page }) => {
  // 構成ファイルの replay-fault: late: 速度 1 の録りで、時刻の事象の 1 つが 200 ms 遅れる
  await choose(page, 'late.yaml');
  const session = await start(page);
  await expect(page.getByTestId('late')).toContainText('実時間に遅れました', {
    timeout: RUN_TIMEOUT,
  });
  await expect(page.getByTestId('late')).toContainText('200 ms');
  // 読み上げるのは状態の帯の決まった文だけ（数は読み上げない）
  await expect(page.getByTestId('late-announce')).toHaveText('実時間に遅れました。');
  await expect(page.getByRole('status').filter({ hasText: '実時間に遅れ' })).toHaveCount(1);
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('time-late')).toContainText('実時間に遅れました');
  await expect(page.getByTestId('time-lateness')).toContainText('200 ms');
  await press(stopButton(page));
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  await expect(result(page, session).getByTestId('timing-late')).toContainText(
    '実時間に遅れました',
  );
  await expect(result(page, session).getByTestId('finding').first()).toContainText(
    'behind-real-time',
  );
  await expect(page.getByTestId('late')).toHaveText('');
});

test('a small lateness within the tolerance is not called late', async ({ page }) => {
  // 構成ファイルの replay-fault: jitter: 速度 1 の録りで、時刻の事象の 1 つおきが 3 ms 遅れる（許容の 10 ms の内）
  await choose(page, 'jitter.yaml');
  await start(page);
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('time-lateness')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect
    .poll(async () =>
      Number((await page.getByTestId('time-sim').textContent())?.match(/[\d.]+/)?.[0]),
    )
    .toBeGreaterThan(1);
  await expect(page.getByTestId('late')).toHaveText('');
  await expect(page.getByTestId('late-announce')).toHaveText('');
  await expect(page.getByTestId('time-late')).toHaveText('');
  await stopOnServer(page);
});

test('how each participant is linked to its variables, a trouble in words', async ({ page }) => {
  // 構成ファイルの replay-fault: control-trouble: Engine は hello が来ず、Dashboard は形式の版が違い、Gauge は口を出さない
  await choose(page, 'control-trouble.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  const session = await start(page);
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(result(page, session).getByTestId('finding').first()).toContainText(
    'control-link-no-hello',
  );
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('control-Engine')).toContainText('hello が来なかった');
  await expect(page.getByTestId('control-Dashboard')).toContainText('形式の版 1 が違う');
  await expect(page.getByTestId('control-Gauge')).toContainText('読み書きの口を出していない');
  await expect(page.getByTestId('control-Logger')).toContainText('変数: なし');
});

test('a check with an error: the findings, and no start', async ({ page }) => {
  await choose(page, 'check-error.yaml');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-outcome')).toContainText('誤りがある');
  await expect(page.getByTestId('check-card').getByTestId('finding').first()).toContainText(
    'step-mismatch',
  );
  await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('blocked')).toContainText('直してから始めてください');
});

test('a participant switched off is checked again and left out of the run', async ({ page }) => {
  await choose(page, 'simulation.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  await selectRunTab(page, 'diagnostics');
  const recheck = page.waitForRequest(
    (r) => r.url().endsWith('/api/check') && r.postDataJSON().disable.includes('Dashboard'),
  );
  await page.getByRole('switch', { name: 'Dashboard を使う' }).click();
  await recheck;
  await expect(page.getByTestId('check-participant-Dashboard')).toContainText('外した');
  await expect(page.getByRole('switch', { name: 'Dashboard を使う' })).not.toBeChecked();

  const run = page.waitForRequest((r) => r.url().endsWith('/api/run'));
  const session = await start(page);
  expect((await run).postDataJSON()).toMatchObject({
    file: 'simulation.yaml',
    disable: ['Dashboard'],
  });
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('成功', { timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Dashboard')).toContainText('外した');
});

test('quick switches are checked once, without a busy check', async ({ page }) => {
  // 前の実行で外した participant を引き継がないファイル
  await choose(page, 'forever.yaml');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByRole('switch', { name: 'Dashboard を使う' })).toBeChecked();
  const checks: unknown[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/check')) checks.push(r.postDataJSON());
  });
  const failures: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/check') && r.status() !== 200) failures.push(r.status());
  });
  await page.getByRole('switch', { name: 'Dashboard を使う' }).click();
  await page.getByRole('switch', { name: 'Logger を使う' }).click();
  await page.getByRole('switch', { name: 'Logger を使う' }).click();
  await expect(page.getByTestId('check-participant-Dashboard')).toContainText('外した');
  await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  expect(checks).toEqual([{ file: 'forever.yaml', disable: ['Dashboard'], manual: [], speed: 1 }]);
  expect(failures).toEqual([]);
});

/** The instance returned by this server scopes every session-specific stop. */
async function serverInstance(page: Page): Promise<string> {
  const response = await page.request.get('api/app', {
    headers: { Authorization: `Bearer ${guiToken()}` },
  });
  expect(response.status()).toBe(200);
  const { instance } = (await response.json()) as { instance: string };
  expect(instance).toBeTruthy();
  return instance;
}

test('stopping a run that does not end by itself', async ({ page }) => {
  await choose(page, 'forever.yaml');
  const session = await start(page);
  const instance = await serverInstance(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  const stop = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
  await press(stopButton(page));
  expect((await stop).postDataJSON()).toEqual({ force: false, run_id: session, instance });
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  // 利用者が止めた実行は失敗の色と ✕ にしない
  await expect(result(page, session).getByTestId('result')).toHaveAttribute('data-tone', 'neutral');
  await expect(page.getByTestId('outcome')).toHaveAttribute('data-tone', 'neutral');
  await expect(page.getByTestId('outcome')).not.toContainText('✕');
});

test('a double click on stop does not stop without waiting', async ({ page }) => {
  await choose(page, 'ignore-stop.yaml');
  const session = await start(page);
  const instance = await serverInstance(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  const stops = recordStops(page);
  await expect(stopButton(page)).toHaveAttribute('data-armed', 'true');
  await stopButton(page).dblclick();
  // 2 回目のクリックより後に、サーバーが停止を受けた知らせが届いた
  await expect(page.getByTestId('outcome')).toContainText('participant が終わるのを待っています');
  await expect(stopButton(page)).toHaveText(/停止/);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
  // 待たずに止めてはいない（サーバーの要約でも）
  expect(stops).toEqual([
    { endpoint: 'stop-session', body: { force: false, run_id: session, instance } },
  ]);
  expect((await serverSession(page))?.stop).toBe('requested');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Engine')).not.toContainText('強制終了');

  // 待たずに止める: 確かめの「やめる」では止めない
  const force = page.getByTestId('force-stop');
  await press(force);
  await expect(page.getByRole('dialog')).toContainText('待たずに止めますか');
  await expect(page.getByRole('button', { name: 'やめる' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(force).toBeFocused();
  expect(stops).toEqual([
    { endpoint: 'stop-session', body: { force: false, run_id: session, instance } },
  ]);

  await force.click();
  const forced = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
  await page.getByTestId('force-stop-confirm').click();
  expect((await forced).postDataJSON()).toEqual({ force: true, run_id: session, instance });
  expect(stops).toEqual([
    { endpoint: 'stop-session', body: { force: false, run_id: session, instance } },
    { endpoint: 'stop-session', body: { force: true, run_id: session, instance } },
  ]);
  // 待たずに止めるボタンは消える: フォーカスは、いまの状態を言う帯の文へ移る（body に落ちない）
  await expect(force).toHaveCount(0);
  await expect(page.getByTestId('outcome')).toBeFocused();
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  // Engine と Dashboard は頼まれて終わり、止まらない Logger（SIGTERM を無視する）は強制終了される
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Logger')).toContainText('強制終了した');
  await expect(page.getByTestId('status-Engine')).not.toContainText('強制終了');
});

test('the dialog to stop without waiting closes when the run ends meanwhile', async ({ page }) => {
  await choose(page, 'ignore-stop.yaml');
  const session = await start(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  await press(stopButton(page));
  await press(page.getByTestId('force-stop'));
  await expect(page.getByRole('dialog')).toContainText('待たずに止めますか');
  // 別のところ（ここでは API）で止めた
  await stopOnServer(page);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByTestId('outcome')).toBeFocused();
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
});

/** 開始と停止の要求を、送った順に記録する。 */
function recordActions(page: Page): string[] {
  const actions: string[] = [];
  page.on('request', (r) => {
    const match = /\/api\/(run|stop|stop-session)$/.exec(r.url());
    if (match) actions.push(match[1]);
  });
  return actions;
}

/** Record both stop APIs, so an unsafe unscoped request cannot go unnoticed. */
function recordStops(page: Page): { endpoint: string; body: unknown }[] {
  const stops: { endpoint: string; body: unknown }[] = [];
  page.on('request', (r) => {
    const match = /\/api\/(stop|stop-session)$/.exec(r.url());
    if (match) stops.push({ endpoint: match[1], body: r.postDataJSON() });
  });
  return stops;
}

/** 要素の真ん中（マウスで押す位置）。 */
async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('the element is not visible');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** 次の POST /api/run を応答前に止め、送信中と応答直後の操作を順に試せるようにする。 */
async function holdNextRun(page: Page) {
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/run',
    async (route) => {
      markSent();
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  return { sent, release };
}

test('a double click on start starts one run and does not stop it', async ({ page }) => {
  await choose(page, 'forever.yaml');
  await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
  const actions = recordActions(page);
  // 利用者の速い続けての押し（ダブルクリックの 2 回目、3 回目）: 応答の前後にまたがる
  const at = await centre(startButton(page));
  const { sent, release } = await holdNextRun(page);
  const reply = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  try {
    await page.mouse.click(at.x, at.y);
    await sent;
    // 応答待ちの間の 2 回目
    await page.mouse.click(at.x, at.y);
  } finally {
    release();
  }
  const session = ((await (await reply).json()) as { run_id: string }).run_id;
  await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
  // 応答直後（保護期間中）の 3 回目
  await page.mouse.click(at.x, at.y);
  // 実行時刻が進み、停止せず同じセッションが続く
  await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
    timeout: RUN_TIMEOUT,
  });
  expect(actions).toEqual(['run']);
  expect(await serverSession(page)).toMatchObject({ id: session, stop: 'none' });
});

test('repeated Enter on start starts one run and does not stop it', async ({ page }) => {
  await choose(page, 'forever.yaml');
  await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
  const actions = recordActions(page);
  await startButton(page).focus();
  const { sent, release } = await holdNextRun(page);
  const reply = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  try {
    await page.keyboard.press('Enter');
    await sent;
    // 応答待ちの間の 2 回目
    await page.keyboard.press('Enter');
  } finally {
    release();
  }
  const session = ((await (await reply).json()) as { run_id: string }).run_id;
  await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
  // 応答直後（保護期間中）の 3 回目
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
    timeout: RUN_TIMEOUT,
  });
  expect(actions).toEqual(['run']);
  expect(await serverSession(page)).toMatchObject({ id: session, stop: 'none' });
});

test('a click meant for stop as the run ends does not start a new run', async ({ page }) => {
  // 実行が終わった知らせを、利用者が停止を押す直前に差し込むために、WebSocket を間に入れる
  let route: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    route = ws;
  });
  await page.reload();
  await choose(page, 'forever.yaml');
  const session = await start(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'overview');
  await expect(stopButton(page)).toHaveText(/停止/);
  const at = await centre(stopButton(page));
  const actions = recordActions(page);

  // 実行が終わった（結果は成功）。サーバーの要約を写して、終わった形にする
  const now = await serverSession(page);
  const ended = (protocolExample('session-ended') as { response: { session: ServerSession } })
    .response.session;
  route?.send(
    JSON.stringify({
      type: 'session',
      stream_seq: 1_000_001,
      session: {
        ...now,
        state: 'ended',
        launcher: { ...(now?.launcher ?? {}), running: false, process_alive: false, exit_code: 0 },
        phase: 'ended',
        result: ended['result'],
      },
    }),
  );
  // 本物のサーバーはまだ動いているので、「開始できる」という知らせも差し込む（開始の可否はサーバーが言う）
  route?.send(
    JSON.stringify({
      type: 'allowed',
      stream_seq: 1_000_002,
      run_id: null,
      allowed: {
        start: { ok: true, reason: null, message: null },
        stop: { ok: false, reason: 'not-running', message: 'no simulation is running' },
        force: { ok: false, reason: 'not-running', message: 'no simulation is running' },
        save: { ok: true, reason: null, message: null, caution: null },
      },
    }),
  );
  await expect(page.getByTestId('outcome')).toContainText('成功');
  // 利用者は、止めようとして同じ位置を押す（開始が保護中の間と、押せるようになった後の両方）
  await page.mouse.click(at.x, at.y);
  await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  await expect(startButton(page)).toHaveAttribute('data-armed', 'true');
  for (let i = 0; i < 4; i++) await page.mouse.click(at.x, at.y);
  // A server round trip after the clicks: a request a click had sent would be recorded by now
  expect((await serverSession(page))?.id).toBe(session);
  expect(actions).not.toContain('run');
  expect(actions).not.toContain('stop');
  await stopOnServer(page);
});

test('a participant that fails: the result, the reason and its exit code', async ({ page }) => {
  await choose(page, 'participant-crash.yaml');
  const session = await start(page);
  await expect(result(page, session)).toContainText('失敗', { timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('outcome')).toContainText('失敗');
  await expect(page.getByTestId('first-error')).toContainText('participant-failed');
  await expect(result(page, session).getByTestId('finding')).toContainText('participant-failed');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Dashboard')).toContainText('終了コード 3');
  await expect(page.getByTestId('status-Dashboard')).toContainText('失敗');
  await expect(page.getByTestId('status-Dashboard')).toContainText('プロセスが失敗で終わった');
});

test('a launcher that dies without a result: an abnormal end, and where to look', async ({
  page,
}) => {
  await choose(page, 'launcher-crash.yaml');
  await start(page);
  await expect(page.getByTestId('outcome')).toContainText('異常終了（終了コード 70）', {
    timeout: RUN_TIMEOUT,
  });
  await expect(page.getByTestId('crash')).toContainText('終了コード 70');
  await expect(
    page.getByRole('list', { name: '段階' }).locator('[aria-current="step"]'),
  ).toHaveText(/終了/);
  await expect(page.getByRole('list', { name: '段階' })).toContainText('（中断）');
  // no-result は異常終了のカードが日本語で説明しているので、「詳細」の中にたたむ
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('problems-explained')).toContainText('no-result');
  await expect(page.getByTestId('problems-explained')).not.toHaveAttribute('open');
  // ランチャーの標準エラーは、サーバーの知らせとは別のまとまりに
  await expect(page.getByTestId('stderr-last')).toContainText('dying on purpose');
  await expect(page.getByTestId('problems-card')).not.toContainText('launcher-stderr');
  // 終わりを知らせてこなかった participant は「参加した」のままにしない
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('participants-unknown')).toBeVisible();
  for (const name of ['Engine', 'Dashboard']) {
    await expect(page.getByTestId(`status-${name}`)).toContainText('不明');
  }
  // 次に見るところ: 概要タブのボタンからランチャーのログへ自動切替＋見出しへフォーカス
  await selectRunTab(page, 'overview');
  await page.getByRole('button', { name: 'ランチャーのログを見る' }).click();
  await expect(page.getByTestId('run-subtab-logs')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'ログ' })).toBeFocused();
  await expect(page.getByTestId('log-source')).toContainText('vehicle_sil_launch');
  await expect(startButton(page)).toHaveText(/開始/);
});

test('a launcher that runs on after its result can still be stopped', async ({ page }) => {
  // 構成ファイルの replay-fault: result-then-wait: 結果を書いた後も、止めるよう頼まれるまで終わらない
  await choose(page, 'result-then-wait.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('300');
  const session = await start(page);
  const instance = await serverInstance(page);
  await expect(result(page, session)).toContainText('成功', { timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('outcome')).toContainText('ランチャーが終わるのを待っています');
  await expect(page.getByTestId('finishing')).toBeVisible();
  await expect(stopButton(page)).toHaveText(/停止/);
  await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  // 結果から 1 秒以上たっても（画面の経過が進んだ）、ランチャーは終わらず、停止を出したまま
  const elapsed = async () =>
    Number((await page.getByTestId('elapsed').textContent())?.match(/[\d.]+/)?.[0]);
  const atResult = await elapsed();
  await expect.poll(elapsed, { timeout: scaled(10_000) }).toBeGreaterThan(atResult + 1);
  expect((await serverSession(page))?.launcher.running).toBe(true);
  await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
  const stop = page.waitForRequest((r) => r.url().endsWith('/api/stop-session'));
  await press(stopButton(page));
  expect((await stop).postDataJSON()).toEqual({ force: false, run_id: session, instance });
  await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
    timeout: RUN_TIMEOUT,
  });
  await expect(startButton(page)).toHaveText(/開始/);
  await expect(page.getByTestId('outcome')).toContainText('成功');
  await expect(page.getByTestId('finishing')).toHaveCount(0);
});

test('a reload and a second tab show the same run', async ({ page, context }) => {
  await choose(page, 'forever.yaml');
  await start(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible({ timeout: RUN_TIMEOUT });

  // 再読み込み: トークンは sessionStorage に残り、URL には残らない
  await page.reload();
  expect(page.url()).not.toContain('token');
  await expect(page.getByTestId('session-file')).toHaveText('forever.yaml');
  await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Engine')).toContainText('参加した');
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').first()).toBeVisible();

  // 別のタブ（サーバーの URL から開く）
  const other = await context.newPage();
  await openRun(other);
  await expect(other.getByTestId('session-file')).toHaveText('forever.yaml');
  await selectRunTab(other, 'logs');
  await expect(other.getByTestId('log-line').first()).toBeVisible();
  // 別のタブで止めても、こちらに届く
  await press(stopButton(other));
  await selectRunTab(page, 'overview');
  await expect(page.getByTestId('result')).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  await other.close();
});

test('a dropped connection is shown, joined again, and the log goes on without a gap', async ({
  page,
}) => {
  // WebSocket を間に入れて、切る。切った後しばらくは、つなぎ直しも断る
  let refuse = false;
  let drop: (() => Promise<void>) | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    if (refuse) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    drop = () => ws.close();
  });
  // 前の試験で開いた接続は間を通らないので、開き直す（トークンは sessionStorage にある）
  await page.reload();
  await expect(page.getByTestId('connection')).toHaveText('');
  await choose(page, 'forever.yaml');
  const session = await start(page);
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-line').nth(3)).toBeVisible({ timeout: RUN_TIMEOUT });
  expect(drop).toBeDefined();
  refuse = true;
  await drop?.();
  await expect(page.getByTestId('connection')).toContainText(/接続が切れました|つないでいます/);
  // 切れている間も、HTTP で止めるよう頼める（何度頼んでも同じ）。見えていないことは帯が言う
  await expect(page.getByTestId('blocked')).toContainText('最新の状態は見えていません');
  const instance = await serverInstance(page);
  const stop = page.waitForResponse((r) => r.url().endsWith('/api/stop-session'));
  await press(stopButton(page));
  expect((await stop).request().postDataJSON()).toEqual({
    force: false,
    run_id: session,
    instance,
  });
  // 応答の要約から、止めるよう頼んだことがわかり、停止ボタン表記は「停止」のまま押せない
  await expect(stopButton(page)).toHaveText(/停止/);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');
  refuse = false;
  await expect(page.getByTestId('connection')).toHaveText('', { timeout: scaled(10_000) });
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });

  // Dashboard の行は仮想時刻 500 ms ごとに「t=0 ms」「t=500 ms」…と 1 行ずつ。重ならず抜けずに並ぶ
  await selectRunTab(page, 'logs');
  await page.getByTestId('log-source').click();
  await page.getByRole('option', { name: 'Dashboard', exact: true }).click();
  await expect(page.getByTestId('log-count')).toContainText('全');
  // 絞った行の数と、最後の行の時刻から数えた行の数が同じ（重なりも抜けもない）
  await expect
    .poll(async () => {
      const count = Number((await page.getByTestId('log-count').textContent())?.match(/\d+/)?.[0]);
      const last = await page.getByTestId('log-line').last().textContent();
      return Number(last?.match(/t=(\d+) ms/)?.[1]) / 500 + 1 - count;
    })
    .toBe(0);
  await expect(page.getByTestId('log-gap')).toHaveCount(0);
});

test('a flood of lines keeps the lines of quiet participants, and counts what was dropped', async ({
  page,
}) => {
  await choose(page, 'flood.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  const session = await start(page);
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-dropped')).toContainText('Engine');
  await page.getByTestId('log-source').click();
  await page.getByRole('option', { name: 'Dashboard', exact: true }).click();
  await page.getByTestId('log').evaluate((element) => (element.scrollTop = 0));
  await expect(page.getByTestId('log-line').first()).toContainText('t=0 ms');
  await expect(page.getByTestId('log-dropped')).toBeHidden();
});

test('a log read while lines keep coming does not move', async ({ page }) => {
  // 行を試験から足すために、WebSocket を間に入れる
  let route: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    route = ws;
  });
  await page.reload();
  await choose(page, 'simulation.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  const session = await start(page);
  // 実行が終わってから、その続きの seq で行を足す（ランチャーの事象と seq が重ならない）
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'logs');
  let seq = Number((await serverSession(page))?.['last_seq']) + 1;
  let streamSeq = 1_000_000;
  const send = (count: number) => {
    for (let i = 0; i < count; i++, seq++) {
      route?.send(
        JSON.stringify({
          type: 'event',
          stream_seq: ++streamSeq,
          run_id: session,
          event: { event: 'log', seq, t_ms: 1000, source: 'Engine', line: `injected ${seq}` },
        }),
      );
    }
  };
  send(6000);
  const log = page.getByTestId('log');
  await expect(page.getByTestId('log-dropped')).toBeVisible();
  await expect(page.getByTestId('log-line').last()).toContainText(`injected ${seq - 1}`);
  // 途中まで戻して読む（追従をやめる）
  await log.evaluate((element) => (element.scrollTop = element.scrollHeight / 2));
  await log.evaluate((element) => element.dispatchEvent(new Event('scroll')));
  await expect(page.getByTestId('log-follow')).not.toHaveClass(/checked/);
  const firstVisible = () =>
    log.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      const lines = [...element.querySelectorAll<HTMLElement>('[data-testid="log-line"]')];
      return lines.find((line) => line.getBoundingClientRect().bottom > top + 1)?.textContent;
    });
  const before = await firstVisible();
  send(300);
  // 300 行がすべて届いた後も、読んでいる行は動かない
  await expect(page.getByText('読んでいる間に 300 行が届きました')).toBeVisible();
  expect(await firstVisible()).toBe(before);
  // 末尾へ戻ると、また追従する
  await page.getByTestId('log-to-end').click();
  await expect(page.getByTestId('log-follow')).toHaveClass(/checked/);
  await expect(page.getByTestId('log-line').last()).toContainText(`injected ${seq - 1}`);
  // seq が戻った事象を黙って捨てない
  await expect(page.getByTestId('notice')).toHaveCount(0);
  route?.send(
    JSON.stringify({
      type: 'event',
      stream_seq: ++streamSeq,
      run_id: session,
      event: { event: 'log', seq: 1, t_ms: 0, source: 'Engine', line: 'late' },
    }),
  );
  await expect(page.getByTestId('notice')).toContainText('seq that is not after the last one');
});

test('a log paused in one run shows the next run, not the lines of the one before', async ({
  page,
}) => {
  await choose(page, 'participant-crash.yaml');
  const first = await start(page);
  await expect(result(page, first)).toBeVisible({ timeout: RUN_TIMEOUT });
  // 前の実行にだけある行に絞り、追従をやめて読む
  await selectRunTab(page, 'logs');
  await page.getByTestId('log-filter').fill('went wrong');
  await expect(page.getByTestId('log-count')).toContainText(/^\s*1 行/);
  await page.getByTestId('log-follow').click();
  await expect(page.getByTestId('log-follow')).not.toHaveClass(/checked/);
  // 次の実行
  await choose(page, 'simulation.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  const second = await start(page);
  await expect(result(page, second)).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'logs');
  await expect(page.getByTestId('log-follow')).toHaveClass(/checked/);
  await expect(page.getByTestId('log-count')).toContainText(/^\s*0 行/);
});

test('stopping while the start waits for its answer', async ({ page }) => {
  // 開始の応答を遅らせる（サーバーは実行を始めている）
  let started: { instance: string; run_id: string } | undefined;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/run$/, async (route) => {
    const response = await route.fetch();
    started = (await response.json()) as { instance: string; run_id: string };
    await held;
    await route.fulfill({ response });
  });
  const stops = recordStops(page);
  try {
    await choose(page, 'forever.yaml');
    await press(startButton(page));
    await expect(page.getByTestId('outcome')).toContainText('始めています');
    await expect(startButton(page)).toHaveAttribute('aria-disabled', 'true');
    await press(stopButton(page));
    await expect(page.getByTestId('outcome')).toContainText('開始をやめます');
    await expect.poll(() => started).toBeDefined();
    expect(stops).toEqual([]);
    const stop = page.waitForResponse((r) => r.url().endsWith('/api/stop-session'));
    release();
    expect((await stop).request().postDataJSON()).toEqual({
      force: false,
      run_id: started!.run_id,
      instance: started!.instance,
    });
    await expect(page.getByTestId('outcome')).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
    expect(stops).toEqual([
      {
        endpoint: 'stop-session',
        body: {
          force: false,
          run_id: started!.run_id,
          instance: started!.instance,
        },
      },
    ]);
    expect((await serverSession(page))?.stop).toBe('requested');
  } finally {
    release();
    await page.unroute(/\/api\/run$/);
  }
});

test('the screen asks for the server URL without a token', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ baseURL });
  await page.goto('/');
  await expect(page.getByTestId('no-token')).toContainText('#token=');
  await page.close();
});

test('everything can be done with the keyboard; Enter on start does not stop the run', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const select = page.getByRole('combobox', { name: '構成ファイル' });
  await select.focus();
  // 開いて、名前の先頭を打って選ぶ
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Home');
  await page.keyboard.type('forever');
  await expect(page.getByRole('option', { name: 'forever.yaml', exact: true })).toHaveClass(
    /mat-mdc-option-active/,
  );
  // MatSelect ignores Enter during Typeahead's 200 ms typing debounce; press Enter once typing settles.
  await expect(async () => {
    if (await page.getByRole('listbox').isVisible()) {
      await page.keyboard.press('Enter');
    }
    await expect(page.getByRole('listbox')).toBeHidden({ timeout: 300 });
  }).toPass({ timeout: 5000 });
  await expect(chosenFile(page)).toHaveText('forever.yaml');
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('check-outcome')).toContainText('通った');

  const toggle = page.getByRole('switch', { name: 'Logger を使う' });
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId('check-participant-Logger')).toContainText('外した');
  await expect(startButton(page)).toHaveAttribute('data-armed', 'true');

  // 帯の開始のボタンへ、キーボードだけでたどる（帯はカードより前にある）
  for (
    let i = 0;
    i < 40 && !(await startButton(page).evaluate((b) => b === document.activeElement));
    i++
  ) {
    await page.keyboard.press('Shift+Tab');
  }
  await expect(startButton(page)).toBeFocused();
  const actions = recordActions(page);
  const stops = recordStops(page);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/run'));
  await page.keyboard.press('Enter');
  const { run_id: session, instance } = (await (await response).json()) as {
    run_id: string;
    instance: string;
  };
  await expect(page.getByTestId('outcome')).toContainText('実行中');
  // フォーカスは開始のボタンに残る（押せない）。もう一度 Enter を押しても、止めない
  await expect(startButton(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sim-time')).toHaveText(/^(?!0\.000 s)\d+\.\d{3} s$/, {
    timeout: RUN_TIMEOUT,
  });
  expect(actions).toEqual(['run']);
  expect(stops).toEqual([]);
  expect((await serverSession(page))?.stop).toBe('none');
  // 止めるのは、次の要素の停止のボタン
  await page.keyboard.press('Tab');
  await expect(stopButton(page)).toBeFocused();
  await expect(stopButton(page)).toHaveAttribute('data-armed', 'true');
  await page.keyboard.press('Enter');
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toContainText('操作で停止', { timeout: RUN_TIMEOUT });
  expect(actions).toEqual(['run', 'stop-session']);
  expect(stops).toEqual([
    { endpoint: 'stop-session', body: { force: false, run_id: session, instance } },
  ]);
  await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true');

  // ログタブではログが Tab で届き、矢印で動かせる
  await selectRunTab(page, 'logs');
  const log = page.getByTestId('log');
  await log.focus();
  await expect(log).toBeFocused();
});

// 英語の文は長い。英語でも同じ幅で崩れないことを確かめる
for (const language of ['ja', 'en'] as const) {
  test.describe(
    language === 'ja' ? 'the screen at every width' : 'the screen at every width, in English',
    () => {
      test.use({ locale: language === 'ja' ? 'ja-JP' : 'en-US' });

      /**
       * 状態: ファイルを選んで所見がある、実行中でログが流れる、止めるよう頼んだ（待たずに止めるボタンが出る）、
       * 失敗で終わった、ランチャーが異常終了した。
       */
      const STATES = [
        { name: 'chosen', file: 'check-error.yaml', run: false },
        { name: 'running', file: 'forever.yaml', run: true },
        { name: 'paused', file: 'forever.yaml', run: true },
        { name: 'stopping', file: 'ignore-stop.yaml', run: true },
        { name: 'failed', file: 'participant-crash.yaml', run: true },
        { name: 'crashed', file: 'launcher-crash.yaml', run: true },
      ] as const;

      for (const state of STATES) {
        test(`${state.name}: the status bar stays in view, no overflow or overlap`, async ({
          page,
        }) => {
          await choose(page, state.file, language);
          if (state.name === 'paused') {
            await openAdvancedOptions(page);
            await page.getByTestId('start-paused').getByRole('checkbox').check();
          }
          if (state.name === 'paused') {
            await start(page);
            await expect(page.getByTestId('resume')).not.toHaveAttribute('aria-disabled', 'true', {
              timeout: RUN_TIMEOUT,
            });
            await selectRunTab(page, 'diagnostics');
            await expect(page.getByTestId('time-card')).toBeVisible();
            await selectRunTab(page, 'overview');
          } else if (state.run) {
            const session = await start(page);
            if (state.name === 'running' || state.name === 'stopping') {
              await selectRunTab(page, 'logs');
              await expect(page.getByTestId('log-line').nth(5)).toBeVisible({
                timeout: RUN_TIMEOUT,
              });
              if (state.name === 'stopping') {
                await press(stopButton(page));
                await expect(page.getByTestId('force-stop')).toBeVisible();
                // 一時停止と再開は、押せないまま同じ場所に残る（待たずに止めるはその後）
                await expect(page.getByTestId('pause')).toHaveAttribute('aria-disabled', 'true');
                const pause = await page.getByTestId('pause').boundingBox();
                const force = await page.getByTestId('force-stop').boundingBox();
                expect(pause && force && (force.y > pause.y || force.x > pause.x)).toBe(true);
              }
              await selectRunTab(page, 'overview');
            } else {
              await expect(page.locator(`[data-session="${session}"]`).first()).toBeVisible({
                timeout: RUN_TIMEOUT,
              });
              await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
                timeout: RUN_TIMEOUT,
              });
              await expect(startButton(page)).toHaveText(new RegExp(WORDS[language].start));
            }
          }
          for (const viewport of VIEWPORTS) {
            // 窓は伸ばさない（利用者が見る大きさのまま）
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            await expect(page.getByTestId('nav')).toHaveAttribute(
              'data-nav-mode',
              viewport.navMode,
            );
            await expect
              .poll(() => runViewportProblems(page, viewport), { message: `${viewport.width} px` })
              .toEqual([]);
          }
          await stopIfRunning(page, language);
        });
      }
    },
  );
}

test.describe('the screen at every width', () => {
  test('sub-tabs, alert badges, cross-tab anchor jumps, and collapsible advanced options work cleanly', async ({
    page,
  }) => {
    await choose(page, 'simulation.yaml');
    const details = page.getByTestId('advanced-options');
    await expect.poll(() => details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
    await expect(page.getByTestId('run-subtab-overview')).toHaveAttribute('aria-selected', 'true');

    // Expanding advanced options reveals stop_at_ms; setting a value shows badge count & keeps open
    await openAdvancedOptions(page);
    await page.getByTestId('stop-at-ms').fill('500');
    await expect(page.getByTestId('advanced-options-count')).toContainText('1');

    // Choosing a broken config triggers error badge on Check & Status tab and fragment jump switches tabs
    await choose(page, 'check-error.yaml');
    await expect(page.getByTestId('run-subtab-diagnostics-badge')).toHaveAttribute(
      'data-tone',
      'error',
    );
    await page.getByTestId('run-subtab-overview').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('run-subtab-diagnostics')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('check-card')).toBeVisible();

    // Launcher crash shows Logs badge, cross-tab details jump from Overview switches tab & focuses heading, and all 3 tabs fit without overflow
    await choose(page, 'launcher-crash.yaml');
    await start(page);
    await expect(page.getByTestId('outcome')).toContainText('異常終了', { timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('run-subtab-logs-badge')).toHaveAttribute('data-tone', 'error');

    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await selectRunTab(page, 'logs');
      await expect.poll(() => findLayoutProblems(page), { message: `logs ${width}` }).toEqual([]);
      await selectRunTab(page, 'diagnostics');
      await expect
        .poll(() => findLayoutProblems(page), { message: `diagnostics ${width}` })
        .toEqual([]);
    }

    await selectRunTab(page, 'overview');
    await page.getByRole('button', { name: '標準エラーを見る' }).click();
    await expect(page.getByTestId('run-subtab-logs')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#run-stderr')).toBeFocused();

    await page.getByRole('button', { name: '詳しく' }).click();
    await expect(page.getByTestId('run-subtab-overview')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#run-result')).toBeFocused();
  });

  test('failed, in the dark color scheme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1024, height: 768 });
    await choose(page, 'participant-crash.yaml');
    const session = await start(page);
    await expect(page.locator(`[data-session="${session}"]`).first()).toBeVisible({
      timeout: RUN_TIMEOUT,
    });
    await expect(startButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await expect(startButton(page)).toHaveText(/開始/);
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const [r, g, b] = (background.match(/\d+/g) ?? []).map(Number);
    expect(r + g + b).toBeLessThan(3 * 80);
    await expect.poll(() => findLayoutProblems(page)).toEqual([]);
  });

  test('sticky status bar does not overlap elements scrolled into view or keyboard-focused', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 600, height: 480 });
    await choose(page, 'check-error.yaml');
    const content = page.locator('mat-sidenav-content');
    await expect
      .poll(() =>
        content.evaluate((el) => parseFloat(getComputedStyle(el).scrollPaddingTop || '0')),
      )
      .toBeGreaterThan(0);

    // Scroll to bottom so elements below the sticky bar sit above the visible fold,
    // then scroll the config combobox into view and focus it: it must clear the sticky bar.
    await content.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const target = page.getByTestId('config-select');
    await target.evaluate((el) => {
      el.scrollIntoView({ block: 'start' });
      (el as HTMLElement).focus();
    });
    const [barBox, targetBox] = await Promise.all([
      page.locator('app-run-status').boundingBox(),
      target.boundingBox(),
    ]);
    expect(barBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    expect(targetBox!.y).toBeGreaterThanOrEqual(barBox!.y + barBox!.height - 1);
  });

  test('shares active configuration file selection between Run and Design screens', async ({
    page,
  }) => {
    await choose(page, 'forever.yaml');
    await page.locator('a[href="/design"]').first().click();
    await expect(page.getByTestId('design-file')).toContainText('forever.yaml');

    // Switching the configuration on Design updates the shared selection for Run as well
    await page.getByTestId('design-file').click();
    await page.getByRole('option', { name: 'simulation.yaml', exact: true }).click();
    await expect(page.getByTestId('design-file')).toContainText('simulation.yaml');

    await page.locator('a[href="/"]').first().click();
    await expect(page.getByTestId('config-select')).toContainText('simulation.yaml');
  });
});
