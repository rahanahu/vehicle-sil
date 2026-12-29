import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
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

test('same display name diagnostics across two screens preserve both saved definitions, reject stale actions, and continue vehicle and sibling traffic', async ({
  page,
  context,
}) => {
  const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
  if (!launcher || !root) throw new Error('Expected the real launcher and GUI root');
  const ecu = resolve(
    dirname(launcher),
    '../../tests/launch/vehicle_sil_launch_test_ecu' + (process.platform === 'win32' ? '.exe' : ''),
  );
  test.skip(!existsSync(ecu), 'requires the autonomous CAN test ECU');

  const dir = mkdtempSync(join(root, 'diag-two-screen-'));
  const dirName = basename(dir);
  const originA = join(dir, 'origin-a');
  const originB = join(dir, 'origin-b');
  mkdirSync(originA, { recursive: true });
  mkdirSync(originB, { recursive: true });
  const fileA = join(originA, 'peer.yaml');
  const fileB = join(originB, 'peer.yaml');
  const alias = join(dir, 'current.yaml');
  const aliasRel = `${dirName}/current.yaml`;
  const command = JSON.stringify([ecu]);

  const pointAlias = (targetFile: string) => {
    if (existsSync(alias)) unlinkSync(alias);
    try {
      symlinkSync(targetFile, alias);
    } catch (err) {
      test.skip(true, `symlinks unavailable: ${String(err)}`);
    }
  };

  interface SessionPeer {
    name: string;
    connected: boolean;
    connection_id?: number;
    incarnation?: string;
    variables?: { name: string; value?: unknown }[];
  }

  const sessionPeers = async (p: Page): Promise<SessionPeer[]> => {
    const sess = await serverSession(p);
    return ((sess?.['variables'] as { peers?: SessionPeer[] } | undefined)?.peers ?? []).filter(
      (entry) => entry.connected,
    );
  };

  const peerByName = async (p: Page, name: string): Promise<SessionPeer | undefined> =>
    (await sessionPeers(p)).find((entry) => entry.name === name);

  const heardFrames = (logFile: string): number => {
    if (!existsSync(logFile)) return 0;
    return readFileSync(logFile, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
  };

  const panelOf = (p: Page) => p.locator('app-diagnostic-peer');
  const listDefinitions = async (p: Page) => {
    const panel = panelOf(p);
    const resp = p.waitForResponse((r) => r.url().endsWith('/peers/definitions'));
    await panel.getByRole('button', { name: '診断器の追加可否を確認' }).click();
    expect((await resp).status()).toBe(200);
    await expect(panel.getByLabel('診断器の定義')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(panel.getByLabel('診断器の定義')).toBeEnabled({ timeout: RUN_TIMEOUT });
  };

  const optionTexts = async (select: Locator): Promise<string[]> =>
    select
      .locator('option')
      .evaluateAll((opts) =>
        opts.slice(1).map((o) => (o.textContent ?? '').replace(/\s+/g, ' ').trim()),
      );

  const selectDefinitionMatching = async (p: Page, match: (text: string) => boolean) => {
    const select = panelOf(p).getByLabel('診断器の定義');
    const options = await select.locator('option').evaluateAll((opts) =>
      opts.slice(1).map((o) => ({
        value: (o as HTMLOptionElement).value,
        text: (o.textContent ?? '').replace(/\s+/g, ' ').trim(),
      })),
    );
    const found = options.find((o) => match(o.text));
    expect(
      found,
      `expected definition matching predicate in ${JSON.stringify(options)}`,
    ).toBeDefined();
    await select.selectOption(found!.value);
  };

  const prepareAndSelectBus = async (p: Page, busName: string) => {
    const panel = panelOf(p);
    await panel.getByRole('button', { name: /定義を確認/ }).click();
    const bus = panel.getByLabel('Port');
    await expect(bus).toBeVisible({ timeout: RUN_TIMEOUT });
    const add = panel.getByRole('button', { name: '診断器を追加', exact: true });
    await expect(add).toBeDisabled();
    await bus.selectOption(busName);
    await expect(add).toBeEnabled();
    return add;
  };

  const stopRowButton = (p: Page, peerName: string, connId?: number) =>
    panelOf(p)
      .locator('.choices', {
        has: p.locator('code', {
          hasText: connId !== undefined ? `${peerName} #${connId}` : new RegExp(`^${peerName} #`),
        }),
      })
      .getByRole('button', { name: 'この診断器を停止' });

  let second: Page | null = null;
  try {
    writeFileSync(
      join(dir, 'vehicle.yaml'),
      'vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN0\n    kind: can\nparticipants:\n  - name: Vehicle\n    command: ' +
        command +
        '\n',
    );
    writeFileSync(fileA, 'vehicle_sil_peer: 1\nname: DiagA\ncommand: ' + command + '\n');
    writeFileSync(fileB, 'vehicle_sil_peer: 1\nname: DiagB\ncommand: ' + command + '\n');
    writeFileSync(
      join(dir, 'Vehicle.behaviour'),
      'pid\ntalk CAN0\nhear-log CAN0 Vehicle.heard.log\nstep-variables\n',
    );
    writeFileSync(
      join(originA, 'DiagA.behaviour'),
      'pid\ntalk Port\nhear-log Port DiagA.heard.log\nstep-variables\n',
    );
    writeFileSync(
      join(originB, 'DiagB.behaviour'),
      'pid\ntalk Port\nhear-log Port DiagB.heard.log\nstep-variables\n',
    );
    pointAlias(fileA);

    await openRun(page);
    await stopIfRunning(page);
    await choose(page, `${dirName}/vehicle.yaml`);
    const id = await start(page);
    await selectRunTab(page, 'diagnostics');
    await expect
      .poll(async () => ((await serverSession(page))?.['variables'] as { state?: string })?.state, {
        timeout: RUN_TIMEOUT,
      })
      .toBe('ready');
    await expect
      .poll(() => existsSync(join(dir, 'Vehicle.pid')), { timeout: RUN_TIMEOUT })
      .toBe(true);
    const vehiclePid = readFileSync(join(dir, 'Vehicle.pid'), 'utf8');
    expect(Number(vehiclePid)).toBeGreaterThan(0);

    // Open second screen on the same running simulation.
    second = await context.newPage();
    await openRun(second);
    await selectRunTab(second, 'diagnostics');

    // 1. Screen 1 attaches DiagA through current.yaml -> origin-a/peer.yaml.
    await listDefinitions(page);
    await selectDefinitionMatching(page, (t) => t === aliasRel);
    const addA1 = await prepareAndSelectBus(page, 'CAN0');
    await addA1.click();
    await expect(stopRowButton(page, 'DiagA')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect
      .poll(() => existsSync(join(originA, 'DiagA.pid')), { timeout: RUN_TIMEOUT })
      .toBe(true);
    const diagA1 = await peerByName(page, 'DiagA');
    expect(diagA1?.connection_id).toBeGreaterThan(0);

    // 2. Retarget current.yaml -> origin-b/peer.yaml; Screen 2 attaches DiagB via the same path.
    pointAlias(fileB);
    await listDefinitions(second);
    await selectDefinitionMatching(second, (t) => t === aliasRel);
    const addB1 = await prepareAndSelectBus(second, 'CAN0');
    await addB1.click();
    await expect(stopRowButton(second, 'DiagB')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect
      .poll(() => existsSync(join(originB, 'DiagB.pid')), { timeout: RUN_TIMEOUT })
      .toBe(true);
    const diagB1 = await peerByName(page, 'DiagB');
    expect(diagB1?.connection_id).toBeGreaterThan(0);
    const diagBPid = readFileSync(join(originB, 'DiagB.pid'), 'utf8');
    expect(Number(diagBPid)).toBeGreaterThan(0);

    // Both screens list both saved definitions sharing `current.yaml`, distinguished by peer name,
    // and both active stop buttons.
    for (const screen of [page, second]) {
      await listDefinitions(screen);
      const opts = await optionTexts(panelOf(screen).getByLabel('診断器の定義'));
      expect(opts).toHaveLength(2);
      expect(opts.some((t) => t.includes(`${aliasRel} — DiagA`) && t.includes('保存版'))).toBe(
        true,
      );
      expect(opts.some((t) => t.includes(`${aliasRel} — DiagB`) && t.includes('保存版'))).toBe(
        true,
      );
      await expect(stopRowButton(screen, 'DiagA', diagA1!.connection_id)).toBeVisible();
      await expect(stopRowButton(screen, 'DiagB', diagB1!.connection_id)).toBeVisible();
    }

    // 3. Edit origin-a/peer.yaml and delete origin-b/peer.yaml and current.yaml.
    writeFileSync(fileA, 'vehicle_sil_peer: 1\nname: EditedDiagA\ncommand: ' + command + '\n');
    unlinkSync(fileB);
    unlinkSync(alias);

    const vehHeardLog = join(dir, 'Vehicle.heard.log');
    const diagBHeardLog = join(originB, 'DiagB.heard.log');
    await expect
      .poll(() => heardFrames(vehHeardLog), { timeout: RUN_TIMEOUT })
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() => heardFrames(diagBHeardLog), { timeout: RUN_TIMEOUT })
      .toBeGreaterThanOrEqual(2);
    const vehHeardBeforeStop = heardFrames(vehHeardLog);
    const diagBHeardBeforeStop = heardFrames(diagBHeardLog);

    // 4. Stop ONLY DiagA on Screen 1; DiagB and Vehicle stay running and ParticipantStatus hides Start for DiagA.
    await stopRowButton(page, 'DiagA', diagA1!.connection_id).click();
    await expect(panelOf(page).getByRole('status')).toHaveText('診断器を停止しました。', {
      timeout: RUN_TIMEOUT,
    });
    await expect.poll(() => peerByName(page, 'DiagA'), { timeout: RUN_TIMEOUT }).toBeUndefined();
    await expect(page.getByTestId('peer-toggle-DiagA')).toHaveCount(0);
    await expect(page.getByTestId('peer-toggle-DiagB')).toHaveAttribute('data-action', 'stop');
    expect(readFileSync(join(dir, 'Vehicle.pid'), 'utf8')).toBe(vehiclePid);
    expect(readFileSync(join(originB, 'DiagB.pid'), 'utf8')).toBe(diagBPid);
    await expect
      .poll(() => heardFrames(vehHeardLog), { timeout: RUN_TIMEOUT })
      .toBeGreaterThan(vehHeardBeforeStop);
    await expect
      .poll(() => heardFrames(diagBHeardLog), { timeout: RUN_TIMEOUT })
      .toBeGreaterThan(diagBHeardBeforeStop);

    // 5. After source edit/deletion, both screens still see both saved definitions; stale attach on Screen 2
    //    is rejected (409) after Screen 1 supersedes preparation and rejoins DiagA.
    for (const screen of [second, page]) {
      await listDefinitions(screen);
      const opts = await optionTexts(panelOf(screen).getByLabel('診断器の定義'));
      expect(opts).toHaveLength(2);
      expect(opts.some((t) => t.includes(`${aliasRel} — DiagA`) && t.includes('保存版'))).toBe(
        true,
      );
      expect(opts.some((t) => t.includes(`${aliasRel} — DiagB`) && t.includes('保存版'))).toBe(
        true,
      );
      await expect(stopRowButton(screen, 'DiagA')).toHaveCount(0);
      await expect(stopRowButton(screen, 'DiagB', diagB1!.connection_id)).toBeVisible();
    }

    await selectDefinitionMatching(second, (t) => t.includes(`${aliasRel} — DiagA`));
    const staleAttachBtn = await prepareAndSelectBus(second, 'CAN0');

    await selectDefinitionMatching(page, (t) => t.includes(`${aliasRel} — DiagA`));
    const freshAttachBtn = await prepareAndSelectBus(page, 'CAN0');
    await freshAttachBtn.click();
    await expect
      .poll(async () => (await peerByName(page, 'DiagA'))?.connection_id ?? 0, {
        timeout: RUN_TIMEOUT,
      })
      .toBeGreaterThan(diagA1!.connection_id!);
    const diagA2 = (await peerByName(page, 'DiagA'))!;
    expect(diagA2.incarnation).not.toBe(diagA1!.incarnation);

    const staleAttachResp = second.waitForResponse((r) => r.url().endsWith('/peers/attach'));
    await staleAttachBtn.click();
    expect((await staleAttachResp).status()).toBe(409);
    await expect(panelOf(second).getByRole('status')).not.toHaveText('');
    expect((await peerByName(page, 'DiagA'))?.connection_id).toBe(diagA2.connection_id);

    // 6. Held press on Screen 2's Stop button for DiagA #2 while Screen 1 stops & rejoins DiagA #3
    //    must send 0 stale stop requests; the next fresh click on Screen 2 stops DiagA #3 cleanly.
    await listDefinitions(second);
    const heldStopBtn = stopRowButton(second, 'DiagA', diagA2.connection_id);
    await expect(heldStopBtn).toBeVisible({ timeout: RUN_TIMEOUT });
    const box = await heldStopBtn.boundingBox();
    expect(box).not.toBeNull();
    await second.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await second.mouse.down();

    await stopRowButton(page, 'DiagA', diagA2.connection_id).click();
    await expect(panelOf(page).getByRole('status')).toHaveText('診断器を停止しました。', {
      timeout: RUN_TIMEOUT,
    });
    await expect.poll(() => peerByName(page, 'DiagA'), { timeout: RUN_TIMEOUT }).toBeUndefined();

    await listDefinitions(page);
    await selectDefinitionMatching(page, (t) => t.includes(`${aliasRel} — DiagA`));
    const rejoinA3 = await prepareAndSelectBus(page, 'CAN0');
    await rejoinA3.click();
    await expect
      .poll(async () => (await peerByName(page, 'DiagA'))?.connection_id ?? 0, {
        timeout: RUN_TIMEOUT,
      })
      .toBeGreaterThan(diagA2.connection_id!);
    const diagA3 = (await peerByName(page, 'DiagA'))!;
    expect(diagA3.incarnation).not.toBe(diagA2.incarnation);

    const replacementStopBtn = stopRowButton(second, 'DiagA', diagA3.connection_id);
    await expect(replacementStopBtn).toBeVisible({ timeout: RUN_TIMEOUT });

    let staleStopsSent = 0;
    const countStops = (req: { url(): string }) => {
      if (req.url().endsWith('/peers/stop')) staleStopsSent++;
    };
    second.on('request', countStops);
    await second.mouse.up();
    second.off('request', countStops);
    expect(staleStopsSent).toBe(0);
    expect((await peerByName(page, 'DiagA'))?.connection_id).toBe(diagA3.connection_id);

    // Fresh valid click on Screen 2 stops DiagA #3 cleanly while DiagB and Vehicle continue.
    const validStopResp = second.waitForResponse((r) => r.url().endsWith('/peers/stop'));
    await replacementStopBtn.click();
    expect((await validStopResp).status()).toBe(200);
    await expect(panelOf(second).getByRole('status')).toHaveText('診断器を停止しました。', {
      timeout: RUN_TIMEOUT,
    });
    await expect.poll(() => peerByName(page, 'DiagA'), { timeout: RUN_TIMEOUT }).toBeUndefined();

    const diagBFinal = await peerByName(page, 'DiagB');
    expect(diagBFinal?.connection_id).toBe(diagB1!.connection_id);
    expect(diagBFinal?.incarnation).toBe(diagB1!.incarnation);
    expect(readFileSync(join(originB, 'DiagB.pid'), 'utf8')).toBe(diagBPid);
    expect(readFileSync(join(dir, 'Vehicle.pid'), 'utf8')).toBe(vehiclePid);
    expect((await serverSession(page))?.id).toBe(id);
  } finally {
    if (second) await second.close();
    await stopOnServer(page);
    rmSync(dir, { recursive: true, force: true });
  }
});
