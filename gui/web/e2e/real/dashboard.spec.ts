// ダッシュボードのファイルと持ち込みのパネルを、本物のランチャー（Control Server つき）と例の ECU で通す。構成
// ファイル example.yaml の隣に、examples/ecu_main の simulation.dashboard.yaml と panels/rpm-bar.js の写しがある
// （gui/server/tests/real_configs.py）。環境変数 VEHICLE_SIL_GUI_SHOTS にディレクトリを書くと、幅 1280 で撮る。
import { expect, test } from '@playwright/test';
import { GUI_PORT, guiToken } from '../support/gui-server';
import { waitForLayoutSettled } from '../support/layout';
import { RUN_TIMEOUT } from '../support/run-page';
import {
  Target,
  numberOf,
  openVariables,
  startRun,
  stopRun,
  timeCommand,
  widget,
} from '../support/variables-page';

test('the example dashboard file: its layout, and its panel shows the engine speed', async ({
  page,
}) => {
  const target: Target = { base: `http://127.0.0.1:${GUI_PORT}/`, token: guiToken() };

  await stopRun(page, target, RUN_TIMEOUT);
  await startRun(page, target, 'example.yaml');
  try {
    await openVariables(page, target);
    await expect(page.getByTestId('dashboard-file')).toContainText(
      'example.dashboard.yaml のとおりに並べています',
      { timeout: RUN_TIMEOUT },
    );
    await expect(page.getByTestId('dashboard-title')).toHaveText('Engine and dashboard');
    // 読み込んだパネルのモジュールの名前が見える（パネルは画面の中でトークンを持って動くため）
    await expect(page.getByTestId('dashboard-modules')).toContainText('panels/rpm-bar.js');
    // まとまりは、ファイルの順に、auto が足した監視のまとまり（畳んである）を挟んで並ぶ
    await expect(page.getByTestId('dashboard-section')).toHaveText(
      [/^\s*Engine\s*$/, /Engine の監視/, /^\s*Dashboard\s*$/, /Dashboard の監視/],
      { timeout: RUN_TIMEOUT },
    );
    // auto: Engine のまとまりの見出しに「バスにつなぐ」（照合の結果の builtin の ecu.connected）。つながっている
    await expect(
      page.locator('[data-testid="bus-connection"][data-variable="Engine/ecu.connected"]'),
    ).toHaveAttribute('data-connected', 'true', { timeout: RUN_TIMEOUT });
    // ファイルが決めた部品と見出し
    const throttle = widget(page, 'Engine', 'engine.throttle');
    await expect(throttle.getByRole('slider', { name: 'Throttle' })).toBeAttached();
    await expect(throttle).toContainText('Throttle');
    await expect(widget(page, 'Engine', 'engine.speed')).toContainText('Engine speed');
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('widget-graph')).toBeAttached();
    // Widgets outside the viewport are deferred until the user scrolls near them.
    await page.getByText('Speed on the dashboard', { exact: true }).scrollIntoViewIfNeeded();
    await expect(widget(page, 'Dashboard', 'dashboard.engine_speed')).toContainText(
      'Speed on the dashboard',
    );
    // 持ち込みのパネル: definePanel 経由で回転数を購読して出す（スロットル 20 % で 1200 rpm）
    const panel = page.locator('[data-panel="rpm-bar"]');
    await expect(panel).toContainText('Engine speed (panel)');
    await expect(panel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(panel.getByTestId('rpm-bar-value')).toHaveText('1200 / 4000', {
      timeout: RUN_TIMEOUT,
    });
    await expect(panel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    // Run 中に ↻ で再読み込みしてもエラー・DOM 重複なく表示が継続する
    await panel.getByTestId('panel-reload').click();
    await expect(panel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
    await expect(panel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(panel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(panel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(panel.locator('rpm-bar output')).toHaveCount(1);
    await expect(panel.getByTestId('rpm-bar-value')).toHaveText('1200 / 4000', {
      timeout: RUN_TIMEOUT,
    });
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);

    // スロットルを 20 % から 60 % へ動かし（step 5 を 8 回）、パネルが回転数の変化に追従することを確かめる
    await throttle.getByRole('slider', { name: 'Throttle' }).scrollIntoViewIfNeeded();
    await throttle.getByRole('slider', { name: 'Throttle' }).focus();
    for (let i = 0; i < 8; i += 1) await page.keyboard.press('ArrowRight');
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.speed'), { timeout: RUN_TIMEOUT })
      .toBe(2000);
    await expect(panel.getByTestId('rpm-bar-value')).toHaveText('2000 / 4000', {
      timeout: RUN_TIMEOUT,
    });

    const directory = process.env['VEHICLE_SIL_GUI_SHOTS'];
    if (directory) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.locator('mat-sidenav-content').evaluate((element) => element.scrollTo(0, 0));
      await waitForLayoutSettled(page);
      await page.screenshot({ path: `${directory}/dashboard-1280.png` });
    }

    // Pause を確立して表示値を記録し、Step / Resume なしで ↻ を押しても新しい要素に同じ値が戻ることを確かめる
    await timeCommand(page, target, 'pause');
    let pausedAtNs: string | number | null = null;
    await expect
      .poll(
        async () => {
          const resp = await page.request.get(new URL('api/session', target.base).href, {
            headers: { Authorization: `Bearer ${target.token}` },
          });
          const body = (await resp.json()) as {
            session: {
              launcher_state?: { paused?: boolean; paused_at_ns?: string | number | null } | null;
            } | null;
          };
          const ls = body.session?.launcher_state;
          pausedAtNs = ls?.paused_at_ns ?? null;
          return ls?.paused === true && pausedAtNs !== null;
        },
        { timeout: RUN_TIMEOUT },
      )
      .toBe(true);
    await expect(widget(page, 'Engine', 'engine.speed')).toContainText('止まっている時刻', {
      timeout: RUN_TIMEOUT,
    });
    const pausedRpmText = ((await panel.getByTestId('rpm-bar-value').textContent()) ?? '').trim();
    expect(pausedRpmText).toBe('2000 / 4000');

    const oldPanelHandle = await panel.locator('rpm-bar').elementHandle();
    expect(oldPanelHandle).not.toBeNull();
    await panel.locator('rpm-bar').evaluate((el) => {
      el.setAttribute('data-test-instance', 'before-pause-reload');
    });
    await panel.getByTestId('panel-reload').click();
    await expect(panel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
    await expect(panel.getByTestId('panel-problem')).toHaveCount(0);
    await expect
      .poll(() => oldPanelHandle!.evaluate((el) => el.isConnected), { timeout: RUN_TIMEOUT })
      .toBe(false);
    await oldPanelHandle!.dispose();
    await expect(panel.locator('rpm-bar')).not.toHaveAttribute(
      'data-test-instance',
      'before-pause-reload',
    );
    await expect(panel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(panel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(panel.locator('rpm-bar output')).toHaveCount(1);
    await expect(panel.getByTestId('rpm-bar-value')).toHaveText(pausedRpmText, {
      timeout: RUN_TIMEOUT,
    });

    const afterSession = (await (
      await page.request.get(new URL('api/session', target.base).href, {
        headers: { Authorization: `Bearer ${target.token}` },
      })
    ).json()) as {
      session: {
        launcher_state?: { paused?: boolean; paused_at_ns?: string | number | null } | null;
      } | null;
    };
    expect(afterSession.session?.launcher_state?.paused).toBe(true);
    expect(afterSession.session?.launcher_state?.paused_at_ns).toBe(pausedAtNs);
  } finally {
    await stopRun(page, target, RUN_TIMEOUT);
  }
});
