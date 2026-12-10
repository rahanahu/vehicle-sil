// CAN 保存済み `.canlog` からの Vector ASC (`.asc`) 実サーバーダウンロード・J1939 フィルター保護・ローカルタイムライン無効化の E2E 試験。
// 422 エラー・欠落/変換損失警告の表示分岐は gui/web/src/app/can/can-{export-panel,page-codecs-export}.spec.ts で担保する。
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIGS, GuiServer, REPLAY_LAUNCHER, launchGuiServer } from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import { scaled } from './support/timeouts';

test.describe('GUI ASC export from saved .canlog recordings (shared server)', () => {
  test.describe.configure({ mode: 'serial' });

  let server: GuiServer;
  let origin: string;

  const authHeaders = () => ({
    Authorization: `Bearer ${server.token}`,
    Origin: origin,
    'Content-Type': 'application/json',
  });

  test.beforeAll(async () => {
    test.skip(test.info().project.name !== 'static', 'runs against built static server');
    server = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: CONFIGS,
      config: join(CONFIGS, 'simulation.yaml'),
      env: { REPLAY_TICK_MS: '10', REPLAY_WRITE_CANLOG: '1' },
      port: 0,
    });
    origin = new URL(server.url).origin;
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('exports real .canlog as ASC directly on /can after a recorded run ends', async ({
    page,
  }) => {
    await page.goto(`${origin}/can#token=${server.token}`);
    await expect(page.getByTestId('can-banner-unattached')).toBeVisible({
      timeout: scaled(10_000),
    });
    await expect(page.getByTestId('can-export-toggle')).toBeDisabled({ timeout: RUN_TIMEOUT });

    const startRes = await page.request.post(`${origin}/api/run`, {
      headers: authHeaders(),
      data: {
        file: 'simulation.yaml',
        scenario: 'scenarios/throttle.yaml',
        record_can: true,
      },
    });
    expect(startRes.status(), await startRes.text()).toBe(200);
    const { run_id: runId } = (await startRes.json()) as { run_id: string };

    await expect(page.getByTestId('can-export-toggle')).toBeEnabled({ timeout: RUN_TIMEOUT });
    expect(page.url()).not.toContain('timeline=');

    await page.getByTestId('can-export-toggle').click();
    await expect(page.getByTestId('can-export-panel')).toBeVisible();
    await expect(page.getByTestId('can-export-scope-run')).toContainText(runId);

    const [fullDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('can-export-submit').click(),
    ]);
    expect(fullDownload.suggestedFilename()).toMatch(/\.asc$/);
    const fullAsc = readFileSync((await fullDownload.path())!, 'utf8');
    expect(fullAsc).toContain('date Thu Jan 01 12:00:00.000 am 1970');
    expect(fullAsc).toContain('// channel-map: 1=J1939_CAN, 2=AUX_CAN');
    expect(fullAsc).toContain('18ECFF00x');
    expect(fullAsc).toContain('18EBFF00x');
    expect(fullAsc).toContain('DE AD BE EF');
    expect(fullAsc).toContain('End TriggerBlock');
    await expect(page.getByTestId('can-export-written')).toHaveText('4');
    await expect(page.getByTestId('can-export-source-gaps-ok')).toBeVisible();
    await expect(page.getByTestId('can-export-conversion-ok')).toBeVisible();
  });

  test('filters saved .canlog ASC export by bus/time with J1939 carryover guard on ?timeline=', async ({
    page,
  }) => {
    const startRes = await page.request.post(`${origin}/api/run`, {
      headers: authHeaders(),
      data: {
        file: 'simulation.yaml',
        scenario: 'scenarios/throttle.yaml',
        record_can: true,
      },
    });
    expect(startRes.status(), await startRes.text()).toBe(200);
    const { run_id: runId } = (await startRes.json()) as { run_id: string };

    await expect
      .poll(
        async () => {
          const sRes = await page.request.get(`${origin}/api/session`, {
            headers: { Authorization: `Bearer ${server.token}` },
          });
          const sJson = (await sRes.json()) as {
            session?: { id?: string; state?: string; timeline_url?: string | null } | null;
          };
          return sJson.session?.id === runId && sJson.session.state === 'ended'
            ? (sJson.session.timeline_url ?? null)
            : null;
        },
        { timeout: RUN_TIMEOUT },
      )
      .toBe(`api/timeline/${runId}`);

    await page.goto(
      `${origin}/can?timeline=api/timeline/${runId}&mode=j1939#token=${server.token}`,
    );
    await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('can-export-toggle')).toBeEnabled({ timeout: RUN_TIMEOUT });

    await page.getByTestId('filter-j1939-pgn').fill('0xFECE');
    await page.getByTestId('can-export-toggle').click();
    const j1939Note = page.getByTestId('can-export-j1939-note');
    await expect(j1939Note).toHaveAttribute('data-j1939-filters-active', 'true');

    await page.getByTestId('can-export-bus').selectOption('J1939_CAN');
    await page.getByTestId('can-export-from-ms').fill('1');
    await page.getByTestId('can-export-to-ms').fill('3');

    const [filtDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('can-export-submit').click(),
    ]);
    const filtAsc = readFileSync((await filtDownload.path())!, 'utf8');
    expect(filtAsc).toContain('18ECFF00x');
    expect(filtAsc).toContain('18EBFF00x');
    expect(filtAsc).not.toContain('DE AD BE EF');
    await expect(page.getByTestId('can-export-written')).toHaveText('3');
  });

  test('disables ASC export when loading a local inline .timeline.json', async ({ page }) => {
    await page.goto(`${origin}/can#token=${server.token}`);
    await expect(page.getByRole('heading', { level: 1, name: 'CAN モニター' })).toBeVisible();

    const localTimeline = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 10,
      scenario: { file: 'scenarios/local.yaml', name: 'Local Inline', status: 'passed' },
      variables: [],
      steps: [],
      series: [],
      can_frames: [{ at_ms: 1, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: 'AABB' }],
      limits: { dropped: [], can_dropped: [] },
    };
    await page.getByTestId('can-file-input').setInputFiles({
      name: 'local-inline.timeline.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(localTimeline)),
    });
    await expect(page.getByTestId('can-replay-banner')).toContainText('Local Inline');
    await expect(page.getByTestId('can-export-toggle')).toBeDisabled();
    await expect(page.getByTestId('can-export-panel')).toHaveCount(0);
  });
});
