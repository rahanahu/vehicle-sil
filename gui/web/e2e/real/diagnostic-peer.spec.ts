import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  choose,
  openRun,
  RUN_TIMEOUT,
  selectRunTab,
  serverSession,
  start,
  stopIfRunning,
  stopOnServer,
} from '../support/run-page';

test('choose, cancel, attach and rejoin a diagnostic without restarting the vehicle', async ({
  page,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  if (!launcher || !root) throw new Error('Expected the real launcher and GUI root');
  const ecu = resolve(
    dirname(launcher),
    '../../tests/launch/vehicle_sil_launch_test_ecu' + (process.platform === 'win32' ? '.exe' : ''),
  );
  test.skip(!existsSync(ecu), 'requires the autonomous CAN test ECU');
  const dir = mkdtempSync(join(root, 'diagnostic-'));
  const peer = join(dir, 'peer.yaml');
  const command = JSON.stringify([ecu]);
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/peers/attach')) requests.push(req.url());
  });
  try {
    writeFileSync(
      join(dir, 'vehicle.yaml'),
      'vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN0\n    kind: can\nparticipants:\n  - name: B\n    command: ' +
        command +
        '\n',
    );
    writeFileSync(peer, 'vehicle_sil_peer: 1\nname: Diag\ncommand: ' + command + '\n');
    writeFileSync(join(dir, 'B.behaviour'), 'pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n');
    writeFileSync(join(dir, 'Diag.behaviour'), 'pid\ntalk Port\nhear-count Port\nstep-variables\n');
    await openRun(page);
    await stopIfRunning(page);
    await choose(page, basename(dir) + '/vehicle.yaml');
    const id = await start(page);
    await selectRunTab(page, 'diagnostics');
    await expect
      .poll(async () => ((await serverSession(page))?.['variables'] as { state?: string })?.state, {
        timeout: RUN_TIMEOUT,
      })
      .toBe('ready');
    await expect.poll(() => existsSync(join(dir, 'B.pid')), { timeout: RUN_TIMEOUT }).toBe(true);
    const pid = readFileSync(join(dir, 'B.pid'), 'utf8');
    expect(Number(pid)).toBeGreaterThan(0);
    const panel = page.locator('app-diagnostic-peer');
    const list = panel.getByRole('button', { name: '診断器の追加可否を確認' });
    const file = panel.getByLabel('診断器の定義');
    const add = panel.getByRole('button', { name: '診断器を追加', exact: true });
    const stop = panel.getByRole('button', { name: 'この診断器を停止' });
    const bus = panel.getByLabel('Port');
    for (const attempt of ['cancel', 'join', 'rejoin']) {
      await list.click();
      await expect(file).toBeVisible({ timeout: RUN_TIMEOUT });
      if (attempt === 'rejoin') await expect(file).toContainText('保存版');
      await file.selectOption({ index: 1 });
      await panel.getByRole('button', { name: /定義を確認/ }).click();
      await expect(bus).toBeVisible({ timeout: RUN_TIMEOUT });
      await expect(add).toBeDisabled();
      await bus.selectOption('CAN0');
      if (attempt === 'cancel') {
        await panel.getByRole('button', { name: '選択を解除' }).click();
        await expect(add).toHaveCount(0);
        expect(requests).toHaveLength(0);
        continue;
      }
      await add.click();
      await expect(stop).toBeVisible({ timeout: RUN_TIMEOUT });
      await stop.click();
      await expect(panel.getByRole('status')).toHaveText('診断器を停止しました。', {
        timeout: RUN_TIMEOUT,
      });
      await expect(stop).toHaveCount(0);
      expect((await serverSession(page))?.id).toBe(id);
      expect(readFileSync(join(dir, 'B.pid'), 'utf8')).toBe(pid);
      if (attempt === 'join') unlinkSync(peer);
    }
    expect(requests).toHaveLength(2);
  } finally {
    await stopOnServer(page);
    rmSync(dir, { recursive: true, force: true });
  }
});
