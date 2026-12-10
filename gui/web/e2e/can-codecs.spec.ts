// CAN / J1939 シグナル定義（/api/can-codecs）管理パネルとコンパクトレイアウトのブラウザ固有 E2E 試験。
// Q3/Q4/Q8/503/64-bit 文字列・再デコード競合・劣化モードの網羅は gui/web/src/app/can/can-{codec-panel,page-codecs-export,inspector,decode-cell}.spec.ts と e2e/real/can-monitor.spec.ts で担保する。
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import { languageOf, openRun, stopIfRunning, stopOnServer } from './support/run-page';

interface MockCodecInfo {
  id: string;
  network: string;
  filename: string;
  format: 'yaml' | 'dbc' | 'json';
  source_kind: 'file' | 'text';
  origin?: 'config' | 'user';
  file: string | null;
  message_count: number;
  raw_count: number;
  j1939_count: number;
}

async function installCompactCodecMocks(page: Page) {
  const codecs: MockCodecInfo[] = [
    {
      id: 'cfg-1',
      network: 'CAN1',
      filename: 'codecs/powertrain.yaml',
      format: 'yaml',
      source_kind: 'file',
      origin: 'config',
      file: 'codecs/powertrain.yaml',
      message_count: 3,
      raw_count: 1,
      j1939_count: 2,
    },
    {
      id: 'usr-1',
      network: 'CAN1',
      filename: 'extra.dbc',
      format: 'dbc',
      source_kind: 'text',
      origin: 'user',
      file: null,
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    },
  ];
  let codecRevision = 1;
  const syncWarnings = [
    {
      network: 'CAN2',
      file: 'codecs/missing.yaml',
      code: 'file-not-found',
      message: 'codecs/missing.yaml was not found under project root',
    },
  ];
  const groupByNetwork = () => {
    const networks: Record<string, MockCodecInfo[]> = {};
    for (const item of codecs) (networks[item.network] ??= []).push(item);
    return networks;
  };
  const registerBodies: Record<string, unknown>[] = [];

  await page.route('**/api/can-codecs', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'e2e-codec-mock',
        available: true,
        reason: null,
        codec_revision: codecRevision,
        items: codecs,
        networks: groupByNetwork(),
        sync_warnings: syncWarnings,
      }),
    });
  });

  await page.route('**/api/can-codecs/register', async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    registerBodies.push(body);
    const filename = String(body['filename'] ?? body['file'] ?? 'uploaded.yaml');
    const item: MockCodecInfo = {
      id: `usr-${codecs.length + 1}`,
      network: String(body['network'] ?? 'CAN1'),
      filename,
      format: filename.endsWith('.dbc') ? 'dbc' : 'yaml',
      source_kind: 'text',
      origin: 'user',
      file: null,
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    codecs.push(item);
    codecRevision += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'e2e-codec-mock',
        codec_revision: codecRevision,
        codec: item,
        warnings: [],
      }),
    });
  });

  await page.route('**/api/can-codecs/decode-batch', async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as { items?: Record<string, unknown>[] };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        codec_revision: codecRevision,
        items: (body.items ?? []).map((item) =>
          item['can_id'] === 0x0cf00400
            ? {
                status: 'decoded',
                transfer_status: null,
                source_id: 'cfg-1',
                message_name: 'EEC1',
                total_signals: 64,
                error_count: 2,
                signals: [
                  { name: 'EngineSpeed', state: 'valid', physical: 1500, unit: 'rpm', label: null },
                  { name: 'TorqueMode', state: 'error', physical: null, unit: '', label: null },
                  { name: 'CoolantTemp', state: 'valid', physical: 88, unit: 'C', label: null },
                  { name: 'OilPressure', state: 'valid', physical: 420, unit: 'kPa', label: null },
                  { name: 'BoostPress', state: 'valid', physical: 185, unit: 'kPa', label: null },
                  { name: 'FuelRate', state: 'valid', physical: 12.5, unit: 'L/h', label: null },
                ],
              }
            : null,
        ),
      }),
    });
  });

  await page.route('**/api/can-codecs/decode', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'raw',
        network: 'CAN1',
        matched: true,
        status: 'decoded',
        transfer_status: null,
        source_id: 'cfg-1',
        filename: 'codecs/powertrain.yaml',
        definition: {
          name: 'EEC1',
          comment: '',
          match_kind: 'raw',
          pgn: 0xf004,
          pgn_hex: '0xF004',
          can_id: 0x0cf00400,
          can_id_hex: '0x0CF00400',
          extended: true,
          sa: 0,
          da: null,
          length: 8,
        },
        payload_length: 8,
        expected_length: null,
        reason: null,
        signals: [
          {
            name: 'EngineSpeed',
            state: 'valid',
            raw: '12000',
            raw_hex: '0x2EE0',
            physical: 1500,
            unit: 'rpm',
            enum_name: null,
            special_name: null,
            spn: 190,
            start_bit: 24,
            length: 16,
            byte_order: 'little',
            signed: false,
            scale: 0.125,
            offset: 0,
            raw_min: '0',
            raw_max: '65535',
            comment: '',
          },
          {
            name: 'TorqueMode',
            state: 'error',
            raw: '14',
            raw_hex: '0x0E',
            physical: null,
            unit: '',
            enum_name: null,
            special_name: null,
            spn: 899,
            start_bit: 0,
            length: 4,
            byte_order: 'little',
            signed: false,
            scale: 1,
            offset: 0,
            raw_min: '0',
            raw_max: '15',
            comment: '',
          },
        ],
      }),
    });
  });

  await page.routeWebSocket(/\/ws\b/, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'auth') {
        const ok = { ok: true, reason: null, message: null, caution: null };
        ws.send(
          JSON.stringify({
            type: 'hello',
            vehicle_sil_gui: 5,
            version: '0.11.0',
            instance: 'e2e-compact-1440',
            stream_seq: 1,
            runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
            allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
            replay: null,
            session: {
              id: 'run-compact-1440',
              run_t0_ms: 0,
              file: 'simulation.yaml',
              speed: 'max',
              state: 'running',
              phase: 'running',
              stop: 'none',
              last_seq: 1,
              last_t_ms: 20,
              time: null,
              last_command: null,
              launcher_state: null,
              allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
              timeline_url: null,
              intent: { record_can: true },
              check: null,
              participants: [],
              findings: [],
              result: null,
              launcher: {
                mode: 'cold',
                pid: 1,
                running: true,
                process_alive: true,
                exit_code: null,
                signal: null,
                silent_s: null,
              },
              log: {},
              problems: [],
              problems_omitted: 0,
              scenario: null,
              can: {
                state: 'recording',
                reason: null,
                networks: ['CAN1'],
                total_frames: 2,
                kept_frames: 2,
                oldest_seq: 1,
                latest_seq: 2,
                ring_log_backed: false,
                dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
              },
            },
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'synced',
            stream_seq: 2,
            run_id: 'run-compact-1440',
            last_seq: 1,
          }),
        );
      } else if (msg.type === 'watch_can') {
        ws.send(
          JSON.stringify({
            type: 'can_frames',
            run_id: 'run-compact-1440',
            networks: ['CAN1'],
            frames: [
              [1, 10, 0, 0x0cf00400, 1, 8, '0E00AFE02E000000'],
              [2, 20, 0, 0x123, 0, 4, '11223344'],
            ],
            dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            client_dropped: 0,
            kept_frames: 2,
            oldest_seq: 1,
            latest_seq: 2,
            has_more: false,
          }),
        );
      }
    });
  });

  return { registerBodies };
}

test.beforeEach(async ({ page, locale }) => {
  await openRun(page, languageOf(locale));
  await stopIfRunning(page, languageOf(locale));
});

test.afterEach(async ({ page }) => {
  await stopOnServer(page).catch(() => undefined);
});

test('1440x900 compact inspector keeps Decoded Signals above the fold with Codec drawer open, file upload, inline Decode badges, and origin pills', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { registerBodies } = await installCompactCodecMocks(page);

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-codec-sync-warning-badge')).toHaveText('!1');

  // Open Codec drawer, verify sync_warnings + origin pills, and register a local YAML file via real <input type="file">
  await page.getByTestId('can-codec-toggle').click();
  await expect(page.getByTestId('can-codec-sync-warnings')).toBeVisible();
  await expect(page.getByTestId('can-codec-sync-warning-item')).toContainText(
    'codecs/missing.yaml',
  );
  await expect(
    page.locator('[data-testid="can-codec-item"][data-codec-origin="config"]'),
  ).toHaveCount(1);
  await expect(
    page.locator('[data-testid="can-codec-item"][data-codec-origin="user"]'),
  ).toHaveCount(1);

  const firstRow = page.locator('[data-testid="can-row"]').first();
  await expect(firstRow.getByTestId('trace-decode')).toContainText('EEC1');
  await expect(firstRow.getByTestId('trace-decode')).toContainText('1500 rpm');
  await expect(firstRow.getByTestId('trace-decode')).toContainText('!2');
  await expect(firstRow.getByTestId('trace-decode')).toContainText('+58');

  // Overflow badges (+58, !2) remain unclipped inside the inline decode cell
  const inlineBox = await firstRow.locator('.decode-inline').boundingBox();
  const moreBox = await firstRow.getByTestId('can-row-decode-more').boundingBox();
  const errBox = await firstRow.getByTestId('can-row-decode-errors').boundingBox();
  expect(inlineBox && moreBox && errBox).not.toBeNull();
  expect(moreBox!.width).toBeGreaterThan(0);
  expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(inlineBox!.x + inlineBox!.width + 0.5);
  expect(errBox!.x + errBox!.width).toBeLessThanOrEqual(inlineBox!.x + inlineBox!.width + 0.5);

  // Decoded Signals table sits above the fold (y < 900) with Codec drawer open and raw Hex collapsed
  await firstRow.click();
  const signalsTable = page.getByTestId('inspector-signals-table');
  await expect(signalsTable).toBeVisible();
  const disclosure = page.getByTestId('inspector-payload-disclosure');
  await expect(disclosure).not.toHaveAttribute('open', '');
  const box = await signalsTable.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeLessThan(900);
  expect(box!.y + Math.min(box!.height, 80)).toBeLessThanOrEqual(900);

  const shotPath = process.env['VEHICLE_SIL_CAN_COMPACT_SHOT'];
  if (shotPath) {
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  await page.getByTestId('inspector-payload-summary').click();
  await expect(disclosure).toHaveAttribute('open', '');
  await expect(page.getByTestId('inspector-data')).toContainText('0E 00 AF E0 2E 00 00 00');

  // File upload registration via <input type="file">
  await page.getByTestId('can-codec-network').fill('CAN1');
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'uploaded.yaml',
    mimeType: 'text/yaml',
    buffer: Buffer.from('vehicle_sil_codec: 1\nmessages: []\n', 'utf-8'),
  });
  await page.getByTestId('can-codec-register-btn').click();
  await expect(page.getByTestId('can-codec-item')).toHaveCount(3);
  expect(registerBodies).toHaveLength(1);
  expect(registerBodies[0]).toMatchObject({ network: 'CAN1', filename: 'uploaded.yaml' });
});

test.describe('English locale (en-US)', () => {
  test.use({ locale: 'en-US' });

  test('renders codec panel and inspector decoded signals in English without Japanese text', async ({
    page,
  }) => {
    await installCompactCodecMocks(page);
    await page.goto(`/can#token=${guiToken()}`);
    await page.getByTestId('can-codec-toggle').click();
    await expect(page.getByTestId('can-codec-panel')).toBeVisible();
    await page.locator('[data-testid="can-row"]').first().click();
    await expect(page.getByTestId('inspector-signals-table')).toBeVisible();
    expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
  });
});
