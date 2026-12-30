// CAN / J1939 シグナル定義（/api/can-codecs）管理パネルとコンパクトレイアウトのブラウザ固有 E2E 試験。
// Q3/Q4/Q8/503/64-bit 文字列・再デコード競合・劣化モードの網羅は gui/web/src/app/can/can-{codec-panel,page-codecs-export,inspector,decode-cell}.spec.ts と e2e/real/can-monitor.spec.ts で担保する。
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import { stopOnServer } from './support/run-page';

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
            vehicle_sil_gui: 7,
            features: ['sample-provenance-v1'],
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

  test('guides unmatched Raw CAN 29-bit frame to J1939 tab without overclaiming and decodes as 40°C after switching', async ({
    page,
  }) => {
    const j1939Codec: MockCodecInfo = {
      id: 'cfg-et1',
      network: 'J1939_CAN',
      filename: 'codecs/et1.yaml',
      format: 'yaml',
      source_kind: 'file',
      origin: 'config',
      file: 'codecs/et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    await page.route('**/api/can-codecs**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname.endsWith('/api/can-codecs') && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            instance: 'e2e-j1939-guidance',
            available: true,
            reason: null,
            codec_revision: 1,
            items: [j1939Codec],
            networks: { J1939_CAN: [j1939Codec] },
            sync_warnings: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode') && req.method() === 'POST') {
        const body = req.postDataJSON() as { kind: string; network: string };
        if (body.kind === 'j1939') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'j1939',
              network: body.network,
              matched: true,
              status: 'decoded',
              transfer_status: null,
              source_id: 'cfg-et1',
              filename: 'codecs/et1.yaml',
              definition: {
                name: 'ET1',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfeee,
                pgn_hex: '0xFEEE',
                can_id: null,
                can_id_hex: null,
                extended: true,
                sa: null,
                da: null,
                length: 8,
              },
              payload_length: 8,
              expected_length: 8,
              reason: null,
              signals: [
                {
                  name: 'coolant_temp',
                  state: 'valid',
                  raw: '80',
                  raw_hex: '0x50',
                  physical: 40,
                  unit: '°C',
                  enum_name: null,
                  special_name: null,
                  spn: 110,
                  start_bit: 0,
                  length: 8,
                  byte_order: 'little',
                  signed: false,
                  scale: 1,
                  offset: -40,
                  raw_min: '0',
                  raw_max: '250',
                  comment: '',
                },
              ],
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            kind: 'raw',
            network: body.network,
            matched: false,
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            filename: null,
            definition: null,
            payload_length: 8,
            expected_length: null,
            reason: null,
            signals: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode-batch') && req.method() === 'POST') {
        const body = req.postDataJSON() as { items: { kind: string }[] };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            codec_revision: 1,
            items: body.items.map((item) =>
              item.kind === 'j1939'
                ? {
                    status: 'decoded',
                    transfer_status: null,
                    source_id: 'cfg-et1',
                    message_name: 'ET1',
                    total_signals: 1,
                    error_count: 0,
                    signals: [
                      {
                        name: 'coolant_temp',
                        state: 'valid',
                        physical: 40,
                        unit: '°C',
                        label: null,
                      },
                    ],
                  }
                : {
                    status: 'unmatched',
                    transfer_status: null,
                    source_id: null,
                    message_name: null,
                    total_signals: 0,
                    error_count: 0,
                    signals: [],
                  },
            ),
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`/can#token=${guiToken()}`);
    await page.getByTestId('can-file-input').setInputFiles({
      name: 'j1939-fail.timeline.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          vehicle_sil_timeline: 3,
          recorded_to_ms: 810,
          file: 'simulation.yaml',
          can_frames: [
            {
              at_ms: 800,
              network: 'J1939_CAN',
              id: 0x18feee00,
              extended: true,
              dlc: 8,
              data: '5000000000000000',
            },
          ],
        }),
        'utf-8',
      ),
    });

    // Click the 800 ms frame in Raw CAN tab -> shows unmatched + J1939 tab guidance without claiming a match
    const row = page.getByTestId('can-row').first();
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByTestId('inspector-signals-empty')).toContainText(
      'No registered definition matched this message.',
    );
    const guidance = page.getByTestId('inspector-j1939-decode-guidance');
    await expect(guidance).toBeVisible();
    await expect(guidance).toContainText('J1939_CAN');
    await expect(guidance).toContainText('J1939 tab');
    await expect(guidance).toContainText('PGN matching');
    await expect(guidance).toContainText('TP reassembly');
    expect(await page.locator('app-can-page').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);

    const guideShot = process.env['VEHICLE_SIL_J1939_GUIDANCE_SHOT'];
    if (guideShot) {
      await page.screenshot({ path: guideShot, fullPage: false });
    }

    // Click Switch to J1939 tab -> decodes the record as 40 °C
    await page.getByTestId('inspector-switch-j1939').click();
    await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('inspector-j1939-decode-guidance')).toHaveCount(0);
    await expect(page.getByTestId('inspector-signals-table')).toContainText('40');
    await expect(page.getByTestId('inspector-signals-table')).toContainText('°C');

    const decodedShot = process.env['VEHICLE_SIL_J1939_DECODED_SHOT'];
    if (decodedShot) {
      await page.screenshot({ path: decodedShot, fullPage: false });
    }
  });

  test('switches to J1939 tab from Raw CAN in ended ring_log_backed live /can, jumps to 800 ms, and decodes signals', async ({
    page,
  }) => {
    const j1939Codec: MockCodecInfo = {
      id: 'cfg-et1-ring',
      network: 'J1939_CAN',
      filename: 'codecs/et1.yaml',
      format: 'yaml',
      source_kind: 'file',
      origin: 'config',
      file: 'codecs/et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_ms: 800,
      latest_ms: 1500,
      oldest_at_ns: 800_000_000,
      latest_at_ns: 1_500_000_000,
    };
    const et1Msg = {
      seq: 1,
      first_seq: 1,
      last_seq: 1,
      at_ns: 800_000_000,
      at_ms: 800,
      started_at_ns: 800_000_000,
      started_at_ms: 800,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'J1939_CAN',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xfeee,
      pgn_hex: '0xFEEE',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '5000000000000000',
    };
    const j1939Queries: string[] = [];

    await page.route('**/api/can-codecs**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname.endsWith('/api/can-codecs') && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            instance: 'e2e-ring-j1939',
            available: true,
            reason: null,
            codec_revision: 1,
            items: [j1939Codec],
            networks: { J1939_CAN: [j1939Codec] },
            sync_warnings: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode') && req.method() === 'POST') {
        const body = req.postDataJSON() as { kind: string; network: string };
        if (body.kind === 'j1939' && body.network === 'J1939_CAN') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'j1939',
              network: body.network,
              matched: true,
              status: 'decoded',
              transfer_status: null,
              source_id: 'cfg-et1-ring',
              filename: 'codecs/et1.yaml',
              definition: {
                name: 'ET1',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfeee,
                pgn_hex: '0xFEEE',
                can_id: null,
                can_id_hex: null,
                extended: true,
                sa: null,
                da: null,
                length: 8,
              },
              payload_length: 8,
              expected_length: 8,
              reason: null,
              signals: [
                {
                  name: 'coolant_temp',
                  state: 'valid',
                  raw: '80',
                  raw_hex: '0x50',
                  physical: 40,
                  unit: '°C',
                  enum_name: null,
                  special_name: null,
                  spn: 110,
                  start_bit: 0,
                  length: 8,
                  byte_order: 'little',
                  signed: false,
                  scale: 1,
                  offset: -40,
                  raw_min: '0',
                  raw_max: '250',
                  comment: '',
                },
              ],
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            kind: body.kind,
            network: body.network,
            matched: false,
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            filename: null,
            definition: null,
            payload_length: 8,
            expected_length: null,
            reason: null,
            signals: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode-batch') && req.method() === 'POST') {
        const body = req.postDataJSON() as { items: { kind: string }[] };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            codec_revision: 1,
            items: body.items.map(() => ({
              status: 'unmatched',
              transfer_status: null,
              source_id: null,
              message_name: null,
              total_signals: 0,
              error_count: 0,
              signals: [],
            })),
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/runs/run-ring-ended/can/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/can/summary')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            format: 1,
            retention,
            networks: [
              {
                name: 'J1939_CAN',
                total_frames: 2,
                dropped_frames: 0,
                untimed_dropped: 0,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
              },
            ],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/buckets')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            from_ns: 800_000_000,
            to_ns: 1_500_000_000,
            from_ms: 800,
            to_ms: 1500,
            buckets: [],
            approximate: false,
            complete: true,
            cursor_seq: null,
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/j1939/messages/1')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            message: et1Msg,
            frames: [],
            evicted: false,
            partial_frames_evicted: false,
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/j1939/messages')) {
        j1939Queries.push(url.search);
        const dir = url.searchParams.get('direction');
        const fromMs = url.searchParams.get('from_ms');
        const items = dir === 'forward' && fromMs === '800' ? [et1Msg] : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            networks: ['J1939_CAN'],
            items,
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            cursor_at_ns: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.routeWebSocket(/\/ws\b/, (ws) => {
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'auth') {
          const ok = { ok: true, reason: null, message: null, caution: null };
          ws.send(
            JSON.stringify({
              type: 'hello',
              vehicle_sil_gui: 7,
              features: ['sample-provenance-v1'],
              version: '0.11.0',
              instance: 'e2e-ring-j1939',
              stream_seq: 1,
              runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
              allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
              replay: null,
              session: {
                id: 'run-ring-ended',
                run_t0_ms: 0,
                file: 'simulation.yaml',
                speed: 'max',
                state: 'ended',
                phase: 'ended',
                stop: 'none',
                last_seq: 1,
                last_t_ms: 1500,
                time: null,
                last_command: null,
                launcher_state: null,
                allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
                timeline_url: 'api/timeline/run-ring-ended',
                intent: { record_can: true },
                check: null,
                participants: [],
                findings: [],
                result: null,
                launcher: {
                  mode: 'cold',
                  pid: 1,
                  running: false,
                  process_alive: false,
                  exit_code: 0,
                  signal: null,
                  silent_s: null,
                },
                log: {},
                problems: [],
                problems_omitted: 0,
                scenario: null,
                can: {
                  state: 'ended',
                  reason: null,
                  networks: ['J1939_CAN'],
                  total_frames: 2,
                  kept_frames: 2,
                  oldest_seq: 1,
                  latest_seq: 2,
                  ring_log_backed: true,
                  dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
                },
              },
            }),
          );
          ws.send(
            JSON.stringify({
              type: 'synced',
              stream_seq: 2,
              run_id: 'run-ring-ended',
              last_seq: 1,
            }),
          );
        } else if (msg.type === 'watch_can') {
          ws.send(
            JSON.stringify({
              type: 'can_frames',
              run_id: 'run-ring-ended',
              networks: ['J1939_CAN'],
              frames: [
                [1, 800, 0, 0x18feee00, 1, 8, '5000000000000000'],
                [2, 1500, 0, 0x18f00400, 1, 8, '0102030405060708'],
              ],
              dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
              client_dropped: 0,
              kept_frames: 2,
              oldest_seq: 1,
              latest_seq: 2,
              has_more: false,
              can: {
                state: 'ended',
                reason: null,
                networks: ['J1939_CAN'],
                total_frames: 2,
                kept_frames: 2,
                oldest_seq: 1,
                latest_seq: 2,
                ring_log_backed: true,
                dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
              },
            }),
          );
        }
      });
    });

    await page.goto(`/can#token=${guiToken()}`);
    const row800 = page.locator('[data-testid="can-row"][data-seq="1"]');
    await expect(row800).toBeVisible();
    await row800.click();
    await expect(page.getByTestId('inspector-j1939-decode-guidance')).toBeVisible();

    await page.getByTestId('inspector-switch-j1939').click();
    await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('can-inspector')).toBeVisible();
    await expect(page.getByTestId('inspector-j1939-time')).toHaveText('800.000');
    await expect(page.getByTestId('inspector-signals-table')).toContainText('40');
    await expect(page.getByTestId('inspector-signals-table')).toContainText('°C');
    expect(
      j1939Queries.some((q) => q.includes('direction=forward') && q.includes('from_ms=800')),
    ).toBe(true);
  });

  test('preserves selected bus when switching to J1939 tab in multi-bus server replay at at=800', async ({
    page,
  }) => {
    const j1939Codec: MockCodecInfo = {
      id: 'cfg-et1-mb',
      network: 'J1939_CAN',
      filename: 'codecs/et1.yaml',
      format: 'yaml',
      source_kind: 'file',
      origin: 'config',
      file: 'codecs/et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_ms: 800,
      latest_ms: 800,
      oldest_at_ns: 800_000_000,
      latest_at_ns: 800_000_000,
    };
    const otherMsg = {
      seq: 1,
      first_seq: 1,
      last_seq: 1,
      at_ns: 800_000_000,
      at_ms: 800,
      started_at_ns: 800_000_000,
      started_at_ms: 800,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN_OTHER',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '1122334455667788',
    };
    const targetMsg = {
      ...otherMsg,
      seq: 2,
      first_seq: 2,
      last_seq: 2,
      network: 'J1939_CAN',
      pgn: 0xfeee,
      pgn_hex: '0xFEEE',
      data: '5000000000000000',
    };

    await page.route('**/api/can-codecs**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname.endsWith('/api/can-codecs') && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            instance: 'e2e-mb-j1939',
            available: true,
            reason: null,
            codec_revision: 1,
            items: [j1939Codec],
            networks: { J1939_CAN: [j1939Codec] },
            sync_warnings: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode') && req.method() === 'POST') {
        const body = req.postDataJSON() as { kind: string; network: string };
        if (body.kind === 'j1939' && body.network === 'J1939_CAN') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              kind: 'j1939',
              network: body.network,
              matched: true,
              status: 'decoded',
              transfer_status: null,
              source_id: 'cfg-et1-mb',
              filename: 'codecs/et1.yaml',
              definition: {
                name: 'ET1',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfeee,
                pgn_hex: '0xFEEE',
                can_id: null,
                can_id_hex: null,
                extended: true,
                sa: null,
                da: null,
                length: 8,
              },
              payload_length: 8,
              expected_length: 8,
              reason: null,
              signals: [
                {
                  name: 'coolant_temp',
                  state: 'valid',
                  raw: '80',
                  raw_hex: '0x50',
                  physical: 40,
                  unit: '°C',
                  enum_name: null,
                  special_name: null,
                  spn: 110,
                  start_bit: 0,
                  length: 8,
                  byte_order: 'little',
                  signed: false,
                  scale: 1,
                  offset: -40,
                  raw_min: '0',
                  raw_max: '250',
                  comment: '',
                },
              ],
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            kind: body.kind,
            network: body.network,
            matched: false,
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            filename: null,
            definition: null,
            payload_length: 8,
            expected_length: null,
            reason: null,
            signals: [],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/api/can-codecs/decode-batch') && req.method() === 'POST') {
        const body = req.postDataJSON() as { items: { kind: string }[] };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            codec_revision: 1,
            items: body.items.map(() => ({
              status: 'unmatched',
              transfer_status: null,
              source_id: null,
              message_name: null,
              total_signals: 0,
              error_count: 0,
              signals: [],
            })),
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/timeline/run-mb-e2e', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          vehicle_sil_timeline: 3,
          recorded_to_ms: 810,
          file: 'simulation.yaml',
          variables: [],
          steps: [],
          series: [],
          events: [],
          can_log: { format: 1, ...retention },
          can_frames: [],
          faults: [],
        }),
      });
    });

    await page.route('**/api/runs/run-mb-e2e/can/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/can/summary')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            format: 1,
            retention,
            networks: [
              {
                name: 'CAN_OTHER',
                total_frames: 1,
                dropped_frames: 0,
                untimed_dropped: 0,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
              },
              {
                name: 'J1939_CAN',
                total_frames: 1,
                dropped_frames: 0,
                untimed_dropped: 0,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
              },
            ],
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/buckets')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            from_ns: 800_000_000,
            to_ns: 800_000_000,
            from_ms: 800,
            to_ms: 800,
            buckets: [],
            approximate: false,
            complete: true,
            cursor_seq: null,
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/frames')) {
        const dir = url.searchParams.get('direction');
        const items =
          dir === 'forward'
            ? [
                {
                  seq: 1,
                  at_ns: 800_000_000,
                  at_ms: 800,
                  network: 'CAN_OTHER',
                  id: 0x18f00400,
                  id_hex: '0x18F00400',
                  extended: true,
                  dlc: 8,
                  data: '1122334455667788',
                  rtr: false,
                  fd: false,
                  j1939: null,
                },
                {
                  seq: 2,
                  at_ns: 800_000_000,
                  at_ms: 800,
                  network: 'J1939_CAN',
                  id: 0x18feee00,
                  id_hex: '0x18FEEE00',
                  extended: true,
                  dlc: 8,
                  data: '5000000000000000',
                  rtr: false,
                  fd: false,
                  j1939: null,
                },
              ]
            : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            networks: ['CAN_OTHER', 'J1939_CAN'],
            items,
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          }),
        });
        return;
      }
      const detailMatch = /\/can\/j1939\/messages\/(\d+)$/.exec(url.pathname);
      if (detailMatch) {
        const msg = detailMatch[1] === '2' ? targetMsg : otherMsg;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            message: msg,
            frames: [],
            evicted: false,
            partial_frames_evicted: false,
          }),
        });
        return;
      }
      if (url.pathname.endsWith('/can/j1939/messages')) {
        const dir = url.searchParams.get('direction');
        const items = dir === 'forward' ? [otherMsg, targetMsg] : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            networks: ['CAN_OTHER', 'J1939_CAN'],
            items,
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            cursor_at_ns: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`/can?timeline=api/timeline/run-mb-e2e&at=800#token=${guiToken()}`);
    const j1939Row = page.locator('[data-testid="can-row"][data-seq="2"]');
    await expect(j1939Row).toBeVisible();
    await j1939Row.click();
    await expect(page.getByTestId('inspector-j1939-decode-guidance')).toBeVisible();

    await page.getByTestId('inspector-switch-j1939').click();
    await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
    const inspector = page.getByTestId('can-inspector');
    await expect(inspector).toContainText('J1939_CAN');
    await expect(inspector).not.toContainText('CAN_OTHER');
    await expect(page.getByTestId('inspector-signals-table')).toContainText('40');
    await expect(page.getByTestId('inspector-signals-table')).toContainText('°C');
  });
});
