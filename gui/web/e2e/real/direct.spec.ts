import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchGuiServer } from '../support/gui-server';
import { choose, press, result, start, stopButton } from '../support/run-page';
import { scaled } from '../support/timeouts';

const channel = (page: Page) => page.getByTestId('direct-channel').filter({ hasText: 'virtual:1' });
const panel = (page: Page) => page.locator('app-direct-panel');

test('vehicle-free direct selection, two screens, Run stop and exact stop-all', async ({
  page,
  context,
}) => {
  test.setTimeout(scaled(150000));
  const launcher = resolve(process.env['VEHICLE_SIL_GUI_LAUNCHER']!);
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT']!;
  const build = resolve(launcher, '../../..');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const sil = join(build, 'examples/diagnostic/vehicle_sil_diagnostic' + suffix);
  const direct = join(build, 'tests/vector_xl/vehicle_sil_diagnostic_xl_on_fake' + suffix);
  const bridge = join(build, 'tests/vector_xl/vehicle_sil_vector_xl_bridge_on_fake' + suffix);
  test.skip(
    ![sil, direct, bridge].every((p) => existsSync(p)),
    'needs the built diagnostic and Fake XL pair',
  );
  const file = 'direct-' + randomUUID() + '.yaml';
  writeFileSync(
    join(root, file),
    'vehicle_sil_peer: 1\nname: Diag\ncommand: [' + JSON.stringify(sil) + ']\n',
  );
  const server = await launchGuiServer({
    root,
    launcher,
    port: 0,
    args: ['--direct-xl', file, sil, direct, bridge],
    env: { VEHICLE_SIL_FAKE_DEVICE_SCOPE: randomUUID() },
  });
  const second = await context.newPage();
  const prepare = async (p: Page) => {
    await p.getByTestId('direct-prepare').click();
    await expect(channel(p)).toBeEnabled({ timeout: scaled(25000) });
  };
  const connect = async (p: Page) => {
    const response = p.waitForResponse((r) => r.url().endsWith('/api/direct/start'));
    await channel(p).click();
    return (await response).status();
  };
  try {
    for (const p of [page, second]) {
      await p.goto(server.url);
      await p.getByTestId('direct-panel').click();
    }
    await prepare(page);
    await panel(page).getByRole('button', { name: '取消', exact: true }).click();
    await expect(channel(page)).toHaveCount(0);
    await prepare(page);
    await prepare(second);
    expect(await connect(page)).toBe(200);
    expect(await connect(second)).toBe(409);
    await expect(panel(second)).toContainText('D1 · Diag');
    await choose(page, 'forever.yaml');
    const id = await start(page);
    await press(stopButton(page));
    await expect(result(page, id)).toContainText('操作で停止');
    await expect(panel(page)).toContainText('D1 · Diag');
    const next = await start(page);
    await expect(panel(page)).toContainText('Run ' + next);
    const both = page.getByTestId('direct-stop-all');
    const batch = page.waitForRequest((r) => r.url().endsWith('/api/direct/stop-all'));
    await both.click();
    expect((await batch).postDataJSON().targets).toEqual(['D1']);
    await expect(result(page, next)).toContainText('操作で停止');
    await expect(panel(page)).toContainText('回収済み');
    await prepare(page);
    expect(await connect(page)).toBe(200);
    await expect(panel(page)).toContainText('D2 · Diag');
    // Hold the other screen's stale stop across a replacement. A 409 must not retry.
    await expect(panel(second)).toContainText('D2 · Diag');
    const old = await second.request.get(new URL('api/direct', server.url).href, {
      headers: { Authorization: 'Bearer ' + server.token },
    });
    expect((await old.json()).targets[0].target).toBe('D2');
    await second.route('**/api/direct', (route) => route.fulfill({ response: old }));
    await both.click();
    await expect(panel(page)).not.toContainText('D2 · Diag');
    await prepare(page);
    expect(await connect(page)).toBe(200);
    await expect(panel(page)).toContainText('D3 · Diag');
    const rejected = second.waitForResponse((r) => r.url().endsWith('/api/direct/stop-all'));
    await second.getByTestId('direct-stop-all').click();
    expect((await rejected).status()).toBe(409);
    await expect(panel(second)).toContainText('HTTP 409');
    await second.unroute('**/api/direct');
    await expect(panel(second)).toContainText('D3 · Diag');
    // A lost reply must not be retried. Run stop proceeds independently.
    let requests = 0;
    await page.route('**/api/direct/stop-all', (route) => {
      requests++;
      return route.abort();
    });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    await page.route('**/api/stop-session', async (route) => {
      await held;
      await route.continue();
    });
    const last = await start(page);
    await expect(panel(page)).toContainText('Run ' + last);
    await both.click();
    try {
      await expect(panel(page)).toContainText('送達不明');
      await expect(page.getByTestId('direct-prepare')).toBeDisabled();
      await expect(both).toBeDisabled();
    } finally {
      resume();
    }
    await expect(result(page, last)).toContainText('操作で停止');
    expect(requests).toBe(1);
    await page.unroute('**/api/stop-session');
    await page.unroute('**/api/direct/stop-all');
    // Conversely, a refused Run stop cannot block the direct child from being reaped.
    const alive = await start(page);
    await expect(panel(page)).toContainText('Run ' + alive);
    await page.route('**/api/stop-session', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: { code: 'session-changed', message: 'changed', detail: { mutated: false } },
        },
      }),
    );
    await both.click();
    await expect(panel(page)).toContainText('拒否');
    await expect(panel(page)).toContainText('D3 · sent · 回収済み');
    await expect(panel(second)).not.toContainText('D3 · Diag');
    await page.unroute('**/api/stop-session');
    await press(stopButton(page));
    await expect(result(page, alive)).toContainText('操作で停止');
  } finally {
    await second.close();
    await server.stop();
    unlinkSync(join(root, file));
  }
});
