// CAN 保存済み `.canlog` からの Vector ASC (`.asc`) エクスポート UI・J1939 フィルター保護・実サーバーダウンロード検証の E2E 試験。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './support/gui-test';
import {
  CONFIGS,
  GuiServer,
  REPLAY_LAUNCHER,
  guiToken,
  launchGuiServer,
} from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';

test.describe('GUI ASC export from saved .canlog recordings', () => {
  test('exports full and bus/time-filtered ASC from a real saved .canlog replay with J1939 carryover guard and real browser download', async ({
    page,
  }) => {
    test.skip(test.info().project.name !== 'static', 'runs against built static server');
    const server: GuiServer = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: CONFIGS,
      config: join(CONFIGS, 'simulation.yaml'),
      env: { REPLAY_TICK_MS: '10', REPLAY_WRITE_CANLOG: '1' },
      port: 0,
    });
    try {
      const origin = new URL(server.url).origin;
      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: origin,
        'Content-Type': 'application/json',
      };

      // Run a scenario with record_can=true so the real GUI server persists a verified .canlog sidecar
      const startRes = await page.request.post(`${origin}/api/run`, {
        headers: authHeaders,
        data: {
          file: 'simulation.yaml',
          scenario: 'scenarios/throttle.yaml',
          record_can: true,
        },
      });
      expect(startRes.status(), await startRes.text()).toBe(200);
      const started = (await startRes.json()) as { run_id: string };
      const runId = started.run_id;

      // Poll /api/session until the run ends and timeline_url is published
      let timelineUrl: string | null = null;
      await expect
        .poll(
          async () => {
            const sRes = await page.request.get(`${origin}/api/session`, {
              headers: { Authorization: `Bearer ${server.token}` },
            });
            const sJson = (await sRes.json()) as {
              session?: { id?: string; state?: string; timeline_url?: string | null } | null;
            };
            if (sJson.session?.id === runId && sJson.session.state === 'ended') {
              timelineUrl = sJson.session.timeline_url ?? null;
              return timelineUrl;
            }
            return null;
          },
          { timeout: RUN_TIMEOUT },
        )
        .toBe(`api/timeline/${runId}`);

      // Open /can in J1939 mode on the real saved .canlog replay
      await page.goto(`${origin}/can?timeline=${timelineUrl}&mode=j1939#token=${server.token}`);
      await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
      await expect(page.getByTestId('can-export-toggle')).toBeEnabled({ timeout: RUN_TIMEOUT });

      // Activate a J1939 PGN filter, then open Export ASC panel
      await page.getByTestId('filter-j1939-pgn').fill('0xFECE');
      await page.getByTestId('can-export-toggle').click();
      await expect(page.getByTestId('can-export-panel')).toBeVisible();

      const j1939Note = page.getByTestId('can-export-j1939-note');
      await expect(j1939Note).toBeVisible();
      await expect(j1939Note).toHaveAttribute('data-j1939-filters-active', 'true');
      await expect(page.getByTestId('can-export-scope-run')).toContainText(runId);

      // 1. Full ASC export -> REAL server streams REAL .asc file to Chromium download
      const [fullDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('can-export-submit').click(),
      ]);
      expect(fullDownload.suggestedFilename()).toMatch(/\.asc$/);
      const fullPath = await fullDownload.path();
      expect(fullPath).not.toBeNull();
      const fullAsc = readFileSync(fullPath!, 'utf8');
      expect(fullAsc).toContain('date Thu Jan 01 12:00:00.000 am 1970');
      expect(fullAsc).toContain('// channel-map: 1=J1939_CAN, 2=AUX_CAN');
      // BAM TP.CM + TP.DT frames remain intact despite active J1939 PGN filter
      expect(fullAsc).toContain('18ECFF00x');
      expect(fullAsc).toContain('18EBFF00x');
      expect(fullAsc).toContain('DE AD BE EF');
      expect(fullAsc).toContain('End TriggerBlock');

      await expect(page.getByTestId('can-export-written')).toHaveText('4');
      await expect(page.getByTestId('can-export-matched')).toHaveText('4');
      await expect(page.getByTestId('can-export-skipped')).toHaveText('0');
      await expect(page.getByTestId('can-export-source-gaps-ok')).toBeVisible();
      await expect(page.getByTestId('can-export-conversion-ok')).toBeVisible();
      await expect(page.getByTestId('can-export-channel-map')).toContainText('1=J1939_CAN');

      // 2. Bus + time-filtered ASC export -> REAL server filters to J1939_CAN [1, 3] ms (3 BAM frames)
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
      await expect(page.getByTestId('can-export-source-gaps-ok')).toBeVisible();
      await expect(page.getByTestId('can-export-conversion-ok')).toBeVisible();
    } finally {
      await server.stop();
    }
  });

  test('exports ASC directly on /can (without ?timeline=) after a run with saved .canlog ends', async ({
    page,
  }) => {
    test.skip(test.info().project.name !== 'static', 'runs against built static server');
    const server: GuiServer = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: CONFIGS,
      config: join(CONFIGS, 'simulation.yaml'),
      env: { REPLAY_TICK_MS: '10', REPLAY_WRITE_CANLOG: '1' },
      port: 0,
    });
    try {
      const origin = new URL(server.url).origin;
      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: origin,
        'Content-Type': 'application/json',
      };

      // Open /can directly (live mode, no ?timeline= query param)
      await page.goto(`${origin}/can#token=${server.token}`);
      await expect(page.getByTestId('can-export-toggle')).toBeDisabled({ timeout: RUN_TIMEOUT });

      // Start a scenario with record_can=true and wait for it to finish cleanly while staying on /can
      const startRes = await page.request.post(`${origin}/api/run`, {
        headers: authHeaders,
        data: {
          file: 'simulation.yaml',
          scenario: 'scenarios/throttle.yaml',
          record_can: true,
        },
      });
      expect(startRes.status(), await startRes.text()).toBe(200);
      const started = (await startRes.json()) as { run_id: string };
      const runId = started.run_id;

      // Once ended with a verified .canlog sidecar, /can enables ASC export directly without navigating to ?timeline=
      await expect(page.getByTestId('can-export-toggle')).toBeEnabled({ timeout: RUN_TIMEOUT });
      expect(page.url()).not.toContain('timeline=');

      await page.getByTestId('can-export-toggle').click();
      await expect(page.getByTestId('can-export-panel')).toBeVisible();
      await expect(page.getByTestId('can-export-scope-run')).toContainText(runId);

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('can-export-submit').click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/\.asc$/);
      const ascText = readFileSync((await download.path())!, 'utf8');
      expect(ascText).toContain('// channel-map: 1=J1939_CAN, 2=AUX_CAN');
      expect(ascText).toContain('18ECFF00x');
      expect(ascText).toContain('DE AD BE EF');
      await expect(page.getByTestId('can-export-written')).toHaveText('4');
      await expect(page.getByTestId('can-export-source-gaps-ok')).toBeVisible();
      await expect(page.getByTestId('can-export-conversion-ok')).toBeVisible();
    } finally {
      await server.stop();
    }
  });

  test('displays source-gap and conversion-loss warnings, handles 422 format error without download, and disables export for local inline timelines', async ({
    page,
  }) => {
    const runId = 'run-e2e-warn';
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: false,
      max_bytes: 67_108_864,
      retained_bytes: 4096,
      chunk_count: 1,
      total_frames: 10,
      retained_frames: 4,
      dropped_frames: 6,
      untimed_dropped: 1,
      oldest_seq: 7,
      latest_seq: 10,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 8_000_000,
      oldest_ms: 1,
      latest_ms: 8,
    };

    const postedBodies: Record<string, unknown>[] = [];
    let callCount = 0;

    await page.route(`**/api/timeline/${runId}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          vehicle_sil_timeline: 2,
          run_id: runId,
          file: 'simulation.yaml',
          recorded_to_ms: 8,
          scenario: { file: 'scenarios/warn.yaml', name: 'Lossy Replay', status: 'passed' },
          can_networks: ['CAN1'],
          can_frames: [],
          can_log: { format: 1, ...retention },
        }),
      });
    });

    await page.route(`**/api/runs/${runId}/can/summary`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          format: 1,
          retention,
          networks: [
            {
              name: 'CAN1',
              total_frames: 10,
              dropped_frames: 6,
              untimed_dropped: 1,
              dropped_from_ns: 0,
              dropped_before_ns: 1_000_000,
              dropped_from_ms: 0,
              dropped_before_ms: 1,
            },
          ],
        }),
      });
    });

    await page.route(`**/api/runs/${runId}/can/buckets*`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          from_ns: 1_000_000,
          to_ns: 8_000_000,
          from_ms: 1,
          to_ms: 8,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        }),
      });
    });

    await page.route(`**/api/runs/${runId}/can/frames*`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: true,
        }),
      });
    });

    await page.route(`**/api/runs/${runId}/can/exports`, async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
      postedBodies.push(body);
      callCount += 1;

      if (callCount === 1) {
        await route.fulfill({
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'export-format-error',
              message: 'negative timestamp cannot be represented in ASC',
              detail: { run_id: runId, format: 'asc' },
            },
          }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instance: 'inst-warn',
          run_id: runId,
          export_id: 'exp-warn-2',
          filename: `warn-${runId}.asc`,
          size_bytes: 256,
          api_download_path: `api/runs/${runId}/can/exports/exp-warn-2`,
          download_url: `can-exports/tkt-warn/warn-${runId}.asc`,
          scope: {
            format: 'asc',
            networks: ['CAN1'],
            can_ids: null,
            extended: null,
            rtr: null,
            fd: null,
            pgns: null,
            sas: null,
            das: null,
            da_kind: null,
            from_ns: null,
            to_ns: null,
            on_unsupported: 'skip',
          },
          report: {
            format: 'asc',
            execution: {
              complete: true,
              matched_frames: 4,
              written_frames: 3,
              skipped_frames: 1,
              first_seq: 7,
              last_seq: 10,
              first_at_ns: 1_000_000,
              last_at_ns: 8_000_000,
            },
            source_gaps: {
              may_have_gaps: true,
              clean_close: false,
              requested_evicted: true,
              matching_networks_have_untimed_drops: true,
              matching_networks_untimed_dropped: 1,
              recording_dropped_frames: 6,
              recording_untimed_dropped: 1,
              affected_networks: [
                {
                  network: 'CAN1',
                  dropped_frames: 6,
                  dropped_from_ns: 0,
                  dropped_before_ns: 1_000_000,
                  untimed_dropped: 1,
                  evicted_in_scope: true,
                },
              ],
            },
            conversion: {
              has_value_or_frame_loss: true,
              value_losses: { timestamp_sub_us_rounded: 2 },
              skipped_frames: 1,
              skipped_reasons: { negative_timestamp: 1 },
              omitted_source_fields: ['seq', 'network_name_per_frame'],
              assumed_target_defaults: ['header_epoch_date', 'direction_rx'],
              format_metadata: { channel_map: { '1': 'CAN1' } },
            },
          },
        }),
      });
    });

    await page.goto(`/can?timeline=api/timeline/${runId}#token=${guiToken()}`);
    await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
    await page.getByTestId('can-export-toggle').click();
    await expect(page.getByTestId('can-export-panel')).toBeVisible();

    // 1. 422 export-format-error renders cleanly in-panel without triggering download
    let downloadTriggered = false;
    page.once('download', () => {
      downloadTriggered = true;
    });
    await page.getByTestId('can-export-submit').click();
    await expect(page.getByTestId('can-export-error')).toContainText('negative timestamp');
    await expect(page.getByTestId('can-export-report')).toHaveCount(0);
    expect(downloadTriggered).toBe(false);

    // 2. Switch to on_unsupported=skip -> displays source-gap & conversion-loss warnings + download link
    await page.getByTestId('can-export-bus').selectOption('CAN1');
    await page.getByTestId('can-export-on-unsupported').selectOption('skip');
    await page.getByTestId('can-export-submit').click();

    await expect(page.getByTestId('can-export-written')).toHaveText('3');
    await expect(page.getByTestId('can-export-skipped')).toHaveText('1');
    await expect(page.getByTestId('can-export-source-gaps-warn')).toBeVisible();
    await expect(page.getByTestId('can-export-source-gaps-details')).toContainText('CAN1');
    await expect(page.getByTestId('can-export-conversion-warn')).toBeVisible();
    await expect(page.getByTestId('can-export-conversion-losses')).toContainText(
      'timestamp_sub_us_rounded',
    );
    await expect(page.getByTestId('can-export-conversion-losses')).toContainText(
      'negative_timestamp',
    );
    await expect(page.getByTestId('can-export-download-link')).toHaveAttribute(
      'href',
      `/can-exports/tkt-warn/warn-${runId}.asc`,
    );
    expect(postedBodies[1]).toEqual({
      format: 'asc',
      on_unsupported: 'skip',
      networks: ['CAN1'],
    });

    // 3. Loading a local inline .timeline.json disables ASC export button & closes panel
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
