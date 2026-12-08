// CAN / J1939 シグナル定義（/api/can-codecs）管理パネルおよびインスペクターデコードの E2E 試験。
import type { Route } from '@playwright/test';
import { Page, WebSocketRoute, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import { RUN_TIMEOUT, languageOf, openRun, stopIfRunning, stopOnServer } from './support/run-page';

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

interface MockCodecSyncWarning {
  network: string;
  file: string;
  code: string;
  message: string;
}

interface MockDecodedSignal {
  name: string;
  state: 'valid' | 'out_of_range' | 'error' | 'not_available' | 'special' | 'undefined';
  raw: string;
  raw_hex: string;
  physical: number | null;
  unit: string;
  enum_name: string | null;
  special_name: string | null;
  spn: number | null;
  start_bit: number;
  length: number;
  byte_order: 'little' | 'big';
  signed: boolean;
  scale: number;
  offset: number;
  raw_min: string;
  raw_max: string;
  comment: string;
}

interface MockDecodeResponse {
  kind: 'raw' | 'j1939';
  network: string;
  matched: boolean;
  status: 'decoded' | 'unmatched' | 'transfer_incomplete' | 'payload_too_short' | 'rtr_frame';
  transfer_status:
    | 'complete'
    | 'in_progress'
    | 'incomplete'
    | 'aborted_by_sender'
    | 'aborted_by_receiver'
    | 'timed_out'
    | 'evicted'
    | null;
  source_id: string | null;
  filename: string | null;
  definition: {
    name: string;
    comment: string;
    match_kind: 'raw' | 'j1939';
    pgn: number | null;
    pgn_hex: string | null;
    can_id: number | null;
    can_id_hex: string | null;
    extended: boolean | null;
    sa: number | null;
    da: number | null;
    length: number;
  } | null;
  payload_length: number;
  expected_length: number | null;
  reason: string | null;
  signals: MockDecodedSignal[];
}

interface CodecMockOptions {
  initialCodecs?: MockCodecInfo[];
  syncWarnings?: MockCodecSyncWarning[];
  available?: boolean;
  unavailableReason?: string | null;
  unavailableHttp503?: boolean;
  onRegister?: (
    body: Record<string, unknown>,
    route: Route,
    state: CodecMockState,
  ) => Promise<boolean> | boolean;
  onDecode?: (
    body: Record<string, unknown>,
    route: Route,
    state: CodecMockState,
  ) => Promise<void> | void;
  onDecodeBatch?: (
    body: Record<string, unknown>,
    route: Route,
    state: CodecMockState,
  ) => Promise<void> | void;
}

interface CodecMockState {
  codecs: MockCodecInfo[];
  codecRevision: number;
  registerRequests: Record<string, unknown>[];
  unregisterRequests: Record<string, unknown>[];
  decodeRequests: Record<string, unknown>[];
  decodeBatchRequests: Record<string, unknown>[];
}

function makeSignal(overrides: Partial<MockDecodedSignal> & { name: string }): MockDecodedSignal {
  return {
    state: 'valid',
    raw: '0',
    raw_hex: '0x0',
    physical: 0,
    unit: '',
    enum_name: null,
    special_name: null,
    spn: null,
    start_bit: 0,
    length: 8,
    byte_order: 'little',
    signed: false,
    scale: 1,
    offset: 0,
    raw_min: '0',
    raw_max: '255',
    comment: '',
    ...overrides,
  };
}

function makeDecodeResponse(
  overrides: Partial<MockDecodeResponse> & Pick<MockDecodeResponse, 'kind' | 'network'>,
): MockDecodeResponse {
  return {
    matched: true,
    status: 'decoded',
    transfer_status: null,
    source_id: 'codec-1',
    filename: 'engine.yaml',
    definition: null,
    payload_length: 8,
    expected_length: null,
    reason: null,
    signals: [],
    ...overrides,
  };
}

function inferFormat(filename: string): 'yaml' | 'dbc' | 'json' {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.dbc')) return 'dbc';
  if (lower.endsWith('.json')) return 'json';
  return 'yaml';
}

function groupByNetwork(items: readonly MockCodecInfo[]): Record<string, MockCodecInfo[]> {
  const networks: Record<string, MockCodecInfo[]> = {};
  for (const item of items) {
    (networks[item.network] ??= []).push(item);
  }
  return networks;
}

async function installCodecMock(
  page: Page,
  options: CodecMockOptions = {},
): Promise<CodecMockState> {
  const state: CodecMockState = {
    codecs: [...(options.initialCodecs ?? [])],
    codecRevision: (options.initialCodecs ?? []).length > 0 ? 1 : 0,
    registerRequests: [],
    unregisterRequests: [],
    decodeRequests: [],
    decodeBatchRequests: [],
  };
  const syncWarnings = [...(options.syncWarnings ?? [])];
  let nextId = state.codecs.length + 1;
  const available = options.available ?? true;
  const unavailableReason = options.unavailableReason ?? null;

  await page.route('**/api/can-codecs', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    if (options.unavailableHttp503) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'codec-unavailable',
            message: unavailableReason ?? 'CAN codec native library is unavailable',
            detail: null,
          },
        }),
      });
      return;
    }
    const url = new URL(route.request().url());
    const netFilter = url.searchParams.get('network');
    const items = netFilter
      ? state.codecs.filter((item) => item.network === netFilter)
      : [...state.codecs];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'e2e-codec-mock',
        available,
        reason: available ? null : (unavailableReason ?? 'C ABI v5 library is unavailable'),
        codec_revision: state.codecRevision,
        networks: groupByNetwork(items),
        items,
        sync_warnings: syncWarnings,
      }),
    });
  });

  await page.route('**/api/can-codecs/register', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    state.registerRequests.push(body);
    if (options.unavailableHttp503 || !available) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'codec-unavailable',
            message: unavailableReason ?? 'CAN codec native library is unavailable',
            detail: null,
          },
        }),
      });
      return;
    }
    if (options.onRegister) {
      const handled = await options.onRegister(body, route, state);
      if (handled) return;
    }
    const network = String(body['network'] ?? '');
    const isFile = typeof body['file'] === 'string' && body['file'].length > 0;
    const filename = isFile ? String(body['file']) : String(body['filename'] ?? 'uploaded.yaml');
    const format = inferFormat(filename);
    const codec: MockCodecInfo = {
      id: `codec-${nextId++}`,
      network,
      filename,
      format,
      source_kind: isFile ? 'file' : 'text',
      origin: 'user',
      file: isFile ? filename : null,
      message_count: 2,
      raw_count: 1,
      j1939_count: 1,
    };
    state.codecs.push(codec);
    state.codecRevision += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'e2e-codec-mock',
        codec_revision: state.codecRevision,
        codec,
        warnings: [],
      }),
    });
  });

  await page.route('**/api/can-codecs/unregister', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    state.unregisterRequests.push(body);
    const removedIds: string[] = [];
    if (body['all'] === true) {
      for (const item of state.codecs) removedIds.push(item.id);
      state.codecs = [];
    } else if (typeof body['network'] === 'string') {
      const net = body['network'];
      state.codecs = state.codecs.filter((item) => {
        if (item.network === net) {
          removedIds.push(item.id);
          return false;
        }
        return true;
      });
    } else if (typeof body['id'] === 'string') {
      const id = body['id'];
      state.codecs = state.codecs.filter((item) => {
        if (item.id === id) {
          removedIds.push(item.id);
          return false;
        }
        return true;
      });
    }
    if (removedIds.length > 0) {
      state.codecRevision += 1;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'e2e-codec-mock',
        codec_revision: state.codecRevision,
        removed_ids: removedIds,
      }),
    });
  });

  await page.route('**/api/can-codecs/decode-batch', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    state.decodeBatchRequests.push(body);
    if (options.onDecodeBatch) {
      await options.onDecodeBatch(body, route, state);
      return;
    }
    const items = Array.isArray(body['items']) ? body['items'] : [];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        codec_revision: state.codecRevision,
        items: items.map(() => null),
      }),
    });
  });

  await page.route('**/api/can-codecs/decode', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    state.decodeRequests.push(body);
    if (options.onDecode) {
      await options.onDecode(body, route, state);
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        makeDecodeResponse({
          kind: body['kind'] === 'j1939' ? 'j1939' : 'raw',
          network: String(body['network'] ?? 'CAN1'),
          matched: false,
          status: 'unmatched',
          source_id: null,
          filename: null,
          signals: [],
        }),
      ),
    });
  });

  return state;
}

async function startRunWithCan(page: Page, file: string, recordCan: boolean): Promise<string> {
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const response = await page.request.post('/api/run', {
    headers,
    data: { file, disable: [], ...(recordCan ? { record_can: true } : {}) },
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { run_id: string };
  return body.run_id;
}

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test.beforeEach(async ({ page, locale }) => {
  await openRun(page, languageOf(locale));
  await stopIfRunning(page, languageOf(locale));
});

test.afterEach(async ({ page }) => {
  await stopOnServer(page).catch(() => undefined);
});

test('codec panel: register (file upload, workspace path, DBC mode), unregister, clear network, Q8 409 conflict & Q4 422 multiplex error', async ({
  page,
}) => {
  const codecState = await installCodecMock(page, {
    onRegister: async (body, route) => {
      const filename = String(body['filename'] ?? body['file'] ?? '');
      const text = String(body['text'] ?? '');
      if (filename === 'overlap.yaml') {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'codec-conflict',
              message: 'CAN1: overlap between engine.yaml (PropATp) and overlap.yaml (WildPropA)',
              detail: {
                conflicts: [
                  {
                    network: 'J1939_CAN',
                    existing_id: 'codec-1',
                    existing_file: 'engine.yaml',
                    existing_definition: 'PropATp',
                    incoming_file: 'overlap.yaml',
                    incoming_definition: 'WildPropA',
                    reason: 'overlapping PGN 0xEF00 match',
                  },
                ],
              },
            },
          }),
        });
        return true;
      }
      if (filename.endsWith('.dbc') && text.includes(' M :')) {
        await route.fulfill({
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'invalid-codec',
              message: 'DBC multiplexing is not supported (MuxFrame / MuxSel)',
              detail: {
                reason: 'multiplexing-unsupported',
                filename,
                message_name: 'MuxFrame',
                signal_name: 'MuxSel',
                line: 2,
              },
            },
          }),
        });
        return true;
      }
      return false;
    },
  });

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-codec-toggle')).toBeVisible();
  await expect(page.getByTestId('can-codec-panel')).toHaveCount(0);

  // Open codec management panel
  await page.getByTestId('can-codec-toggle').click();
  await expect(page.getByTestId('can-codec-panel')).toBeVisible();
  await expect(page.getByTestId('can-codec-list')).toContainText(
    '登録済みのシグナル定義はありません',
  );
  await expect(page.getByTestId('can-codec-dbc-mode')).toHaveCount(0);

  // 1. Upload YAML definition on J1939_CAN (DBC mode stays hidden for non-.dbc)
  await page.getByTestId('can-codec-network').fill('J1939_CAN');
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'engine.yaml',
    mimeType: 'text/yaml',
    buffer: Buffer.from(
      'messages:\n  - name: PropATp\n    proprietary_a: {}\n    length: 12\n',
      'utf-8',
    ),
  });
  await expect(page.getByTestId('can-codec-dbc-mode')).toHaveCount(0);
  await page.getByTestId('can-codec-register-btn').click();

  await expect(page.getByTestId('can-codec-item')).toHaveCount(1);
  await expect(page.getByTestId('can-codec-item').first()).toContainText('engine.yaml');
  await expect(page.getByTestId('can-codec-item').first()).toContainText('YAML');
  await expect(page.getByTestId('can-codec-toggle')).toContainText('1');
  expect(codecState.registerRequests[0]).toMatchObject({
    network: 'J1939_CAN',
    filename: 'engine.yaml',
  });
  expect(codecState.registerRequests[0]).not.toHaveProperty('mode');

  // 2. Upload DBC definition -> DBC mode selector appears and submits selected mode
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'cabin.dbc',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      'BO_ 2566844926 CabinTemp: 8 Cabin\n SG_ Temp : 0|8@1+ (1,-40) [-40|215] "C" Display\n',
      'utf-8',
    ),
  });
  await expect(page.getByTestId('can-codec-dbc-mode')).toBeVisible();
  await page.getByTestId('can-codec-dbc-mode').selectOption('j1939');
  await page.getByTestId('can-codec-register-btn').click();

  await expect(page.getByTestId('can-codec-item')).toHaveCount(2);
  await expect(page.getByTestId('can-codec-list')).toContainText('cabin.dbc');
  await expect(page.getByTestId('can-codec-list')).toContainText('DBC');
  expect(codecState.registerRequests[1]).toMatchObject({
    network: 'J1939_CAN',
    filename: 'cabin.dbc',
    mode: 'j1939',
  });

  // 3. Register workspace-relative path on CAN2
  await page.getByTestId('can-codec-network').fill('CAN2');
  await page.getByTestId('can-codec-path-input').fill('codecs/brake.yaml');
  await expect(page.getByTestId('can-codec-dbc-mode')).toHaveCount(0);
  await page.getByTestId('can-codec-register-btn').click();

  await expect(page.getByTestId('can-codec-item')).toHaveCount(3);
  await expect(page.getByTestId('can-codec-list')).toContainText('codecs/brake.yaml');
  expect(codecState.registerRequests[2]).toEqual({
    network: 'CAN2',
    file: 'codecs/brake.yaml',
  });

  // 4. Q8 conflict error (409 codec-conflict): shows BOTH filenames and BOTH definition names
  await page.getByTestId('can-codec-network').fill('J1939_CAN');
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'overlap.yaml',
    mimeType: 'text/yaml',
    buffer: Buffer.from(
      'messages:\n  - name: WildPropA\n    proprietary_a: {}\n    length: 12\n',
      'utf-8',
    ),
  });
  await page.getByTestId('can-codec-register-btn').click();

  const conflictBanner = page.getByTestId('can-codec-conflict-list');
  await expect(conflictBanner).toBeVisible();
  await expect(page.getByTestId('can-codec-conflict-item')).toHaveCount(1);
  await expect(page.getByTestId('can-codec-conflict-item').first()).toContainText('engine.yaml');
  await expect(page.getByTestId('can-codec-conflict-item').first()).toContainText('PropATp');
  await expect(page.getByTestId('can-codec-conflict-item').first()).toContainText('overlap.yaml');
  await expect(page.getByTestId('can-codec-conflict-item').first()).toContainText('WildPropA');
  await expect(page.getByTestId('can-codec-item')).toHaveCount(3);

  // 5. Q4 DBC multiplexing unsupported (422 invalid-codec)
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'mux.dbc',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      'BO_ 768 MuxFrame: 8 ECU\n' +
        ' SG_ MuxSel M : 0|8@1+ (1,0) [0|0] "" ECU\n' +
        ' SG_ Sig0 m0 : 8|8@1+ (1,0) [0|0] "" ECU\n',
      'utf-8',
    ),
  });
  await page.getByTestId('can-codec-register-btn').click();

  const muxBanner = page.getByTestId('can-codec-multiplex-error');
  await expect(muxBanner).toBeVisible();
  await expect(muxBanner).toContainText('多重化シグナル');
  await expect(muxBanner).toContainText('mux.dbc');
  await expect(muxBanner).toContainText(':2');
  await expect(muxBanner).toContainText('MuxFrame');
  await expect(muxBanner).toContainText('MuxSel');
  await expect(conflictBanner).toHaveCount(0);

  // 6. Unregister individual codec & clear per network
  const cabinItem = page.getByTestId('can-codec-item').filter({ hasText: 'cabin.dbc' });
  await cabinItem.getByTestId('can-codec-unregister').click();
  await expect(page.getByTestId('can-codec-item')).toHaveCount(2);
  await expect(page.getByTestId('can-codec-list')).not.toContainText('cabin.dbc');

  await page.locator('[data-testid="can-codec-clear-network"][data-network="J1939_CAN"]').click();
  await expect(page.getByTestId('can-codec-item')).toHaveCount(1);
  await expect(page.getByTestId('can-codec-list')).toContainText('codecs/brake.yaml');
  await expect(page.getByTestId('can-codec-list')).not.toContainText('engine.yaml');

  await page.getByTestId('can-codec-unregister').first().click();
  await expect(page.getByTestId('can-codec-item')).toHaveCount(0);
  await expect(page.getByTestId('can-codec-list')).toContainText(
    '登録済みのシグナル定義はありません',
  );
});

test('live view decodes Raw frames (with 64-bit string fidelity), J1939 single-frame & 9-1785B TP complete with all states, and suppresses TP incomplete/in_progress/aborted', async ({
  page,
}) => {
  const retention = {
    available: true,
    recording: true,
    closed: false,
    clean_close: false,
    max_bytes: 67_108_864,
    retained_bytes: 8_192,
    chunk_count: 1,
    total_frames: 12,
    retained_frames: 12,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 12,
    oldest_at_ns: 1_000_000,
    latest_at_ns: 60_000_000,
    oldest_ms: 1.0,
    latest_ms: 60.0,
  };

  const singleMsg = {
    seq: 10,
    first_seq: 10,
    last_seq: 10,
    at_ns: 10_000_000,
    at_ms: 10.0,
    started_at_ns: 10_000_000,
    started_at_ms: 10.0,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    priority: 3,
    pgn: 0xf004,
    pgn_hex: '0xF004',
    pdu1: false,
    sa: 0x00,
    sa_hex: '0x00',
    da: null,
    da_hex: null,
    da_kind: 'none',
    length: 8,
    expected_length: 8,
    packets_expected: 0,
    packets_received: 0,
    frame_count: 1,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '0000001027000000',
  };

  const tpCompleteMsg = {
    seq: 20,
    first_seq: 20,
    last_seq: 23,
    at_ns: 25_000_000,
    at_ms: 25.0,
    started_at_ns: 20_000_000,
    started_at_ms: 20.0,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    transport: 'bam',
    status: 'complete',
    abort_reason: 0,
    priority: 6,
    pgn: 0xfeca,
    pgn_hex: '0xFECA',
    pdu1: false,
    sa: 0x21,
    sa_hex: '0x21',
    da: 0xff,
    da_hex: '0xFF',
    da_kind: 'global',
    length: 20,
    expected_length: 20,
    packets_expected: 3,
    packets_received: 3,
    frame_count: 4,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '10111213141516171819E803FFFFFFFFFFFFFFFF',
  };

  const tpInProgressMsg = {
    ...tpCompleteMsg,
    seq: 30,
    first_seq: 30,
    last_seq: 31,
    at_ns: 35_000_000,
    at_ms: 35.0,
    started_at_ns: 34_000_000,
    started_at_ms: 34.0,
    pgn: 0xfecb,
    pgn_hex: '0xFECB',
    status: 'in_progress',
    length: 0,
    expected_length: 20,
    packets_received: 1,
    frame_count: 2,
    data: '',
  };

  const tpIncompleteMsg = {
    ...tpInProgressMsg,
    seq: 40,
    first_seq: 40,
    last_seq: 41,
    at_ns: 45_000_000,
    at_ms: 45.0,
    pgn: 0xfecc,
    pgn_hex: '0xFECC',
    status: 'incomplete',
  };

  const tpAbortedMsg = {
    ...tpInProgressMsg,
    seq: 50,
    first_seq: 50,
    last_seq: 51,
    at_ns: 55_000_000,
    at_ms: 55.0,
    pgn: 0xfecd,
    pgn_hex: '0xFECD',
    transport: 'rts_cts',
    da: 0x10,
    da_hex: '0x10',
    da_kind: 'specific',
    status: 'aborted_by_receiver',
    abort_reason: 2,
  };

  const codecState = await installCodecMock(page, {
    initialCodecs: [
      {
        id: 'codec-live-1',
        network: 'CAN1',
        filename: 'j1939_suite.yaml',
        format: 'yaml',
        source_kind: 'text',
        file: null,
        message_count: 3,
        raw_count: 1,
        j1939_count: 2,
      },
    ],
    onDecode: async (body, route) => {
      if (body['kind'] === 'raw' && body['can_id'] === 0x123) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'CAN1',
              source_id: 'codec-live-1',
              filename: 'j1939_suite.yaml',
              definition: {
                name: 'WideRaw64',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x123,
                can_id_hex: '0x123',
                extended: false,
                sa: null,
                da: null,
                length: 8,
              },
              payload_length: 8,
              signals: [
                makeSignal({
                  name: 'Counter64',
                  state: 'valid',
                  raw: '18446744073709551615',
                  raw_hex: '0xFFFFFFFFFFFFFFFF',
                  physical: null,
                  unit: '',
                  start_bit: 0,
                  length: 64,
                  raw_min: '0',
                  raw_max: '18446744073709551615',
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'j1939' && body['pgn'] === 0xf004) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'j1939',
              network: 'CAN1',
              source_id: 'codec-live-1',
              filename: 'j1939_suite.yaml',
              definition: {
                name: 'EEC1',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xf004,
                pgn_hex: '0xF004',
                can_id: null,
                can_id_hex: null,
                extended: null,
                sa: 0x00,
                da: null,
                length: 8,
              },
              payload_length: 8,
              signals: [
                makeSignal({
                  name: 'EngineSpeed',
                  spn: 190,
                  raw: '10000',
                  raw_hex: '0x2710',
                  physical: 1250,
                  unit: 'rpm',
                  start_bit: 24,
                  length: 16,
                  scale: 0.125,
                }),
                makeSignal({
                  name: 'StarterMode',
                  spn: 1675,
                  raw: '3',
                  raw_hex: '0x3',
                  physical: null,
                  enum_name: 'StartFinished',
                  start_bit: 48,
                  length: 4,
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'j1939' && body['pgn'] === 0xfeca) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'j1939',
              network: 'CAN1',
              source_id: 'codec-live-1',
              filename: 'j1939_suite.yaml',
              definition: {
                name: 'DM1ExtendedTP',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfeca,
                pgn_hex: '0xFECA',
                can_id: null,
                can_id_hex: null,
                extended: null,
                sa: 0x21,
                da: 0xff,
                length: 20,
              },
              payload_length: 20,
              expected_length: 20,
              signals: [
                makeSignal({
                  name: 'TailSpeedPastByte8',
                  spn: 520192,
                  raw: '1000',
                  raw_hex: '0x3E8',
                  physical: 125,
                  unit: 'rpm',
                  start_bit: 80,
                  length: 16,
                  scale: 0.125,
                }),
                makeSignal({
                  name: 'GearState',
                  spn: 523,
                  raw: '2',
                  raw_hex: '0x2',
                  physical: null,
                  enum_name: 'Drive',
                  start_bit: 0,
                  length: 4,
                }),
                makeSignal({
                  name: 'CoolantTempNA',
                  spn: 110,
                  state: 'not_available',
                  raw: '255',
                  raw_hex: '0xFF',
                  physical: null,
                  unit: 'C',
                  start_bit: 8,
                  length: 8,
                }),
                makeSignal({
                  name: 'OilPressureErr',
                  spn: 100,
                  state: 'error',
                  raw: '254',
                  raw_hex: '0xFE',
                  physical: null,
                  unit: 'kPa',
                  start_bit: 16,
                  length: 8,
                }),
                makeSignal({
                  name: 'BoostPressureOOR',
                  spn: 102,
                  state: 'out_of_range',
                  raw: '251',
                  raw_hex: '0xFB',
                  physical: 502,
                  unit: 'kPa',
                  start_bit: 24,
                  length: 8,
                }),
                makeSignal({
                  name: 'CalibrationMode',
                  spn: 520193,
                  state: 'special',
                  special_name: 'Calibrating',
                  raw: '252',
                  raw_hex: '0xFC',
                  physical: null,
                  start_bit: 32,
                  length: 8,
                }),
                makeSignal({
                  name: 'TailCounter64',
                  spn: 520194,
                  state: 'valid',
                  raw: '18446744073709551615',
                  raw_hex: '0xFFFFFFFFFFFFFFFF',
                  physical: null,
                  start_bit: 96,
                  length: 64,
                  raw_min: '0',
                  raw_max: '18446744073709551615',
                }),
              ],
            }),
          ),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          makeDecodeResponse({
            kind: body['kind'] === 'j1939' ? 'j1939' : 'raw',
            network: String(body['network'] ?? 'CAN1'),
            matched: false,
            status: 'unmatched',
            source_id: null,
            filename: null,
            signals: [],
          }),
        ),
      });
    },
  });

  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'auth') {
        const ok = { ok: true, reason: null, message: null, caution: null };
        ws.send(
          JSON.stringify({
            type: 'hello',
            vehicle_sil_gui: 5,
            version: '0.10.0',
            instance: 'e2e-codec-live',
            stream_seq: 1,
            runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
            allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
            replay: null,
            session: {
              id: 'run-live-codec',
              run_t0_ms: 0,
              file: 'simulation.yaml',
              speed: 'max',
              state: 'running',
              phase: 'running',
              stop: 'none',
              last_seq: 1,
              last_t_ms: 60,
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
                total_frames: 12,
                kept_frames: 12,
                oldest_seq: 1,
                latest_seq: 12,
                ring_log_backed: true,
                dropped: {
                  total: 0,
                  queue: 0,
                  stream: 0,
                  untimed: 0,
                  buffer: 0,
                  by_network: {},
                },
              },
            },
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'synced',
            stream_seq: 2,
            run_id: 'run-live-codec',
            last_seq: 1,
          }),
        );
      } else if (msg.type === 'watch_can') {
        ws.send(
          JSON.stringify({
            type: 'can_frames',
            run_id: 'run-live-codec',
            networks: ['CAN1'],
            frames: [[1, 5.0, 0, 0x123, 0, 8, 'FFFFFFFFFFFFFFFF']],
            dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
            client_dropped: 0,
            kept_frames: 12,
            oldest_seq: 1,
            latest_seq: 12,
            has_more: false,
          }),
        );
      }
    });
  });

  await page.route('**/api/runs/run-live-codec/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ format: 1, retention, networks: [] }),
    }),
  );
  await page.route('**/api/runs/run-live-codec/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        from_ns: 1_000_000,
        to_ns: 60_000_000,
        from_ms: 1.0,
        to_ms: 60.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-live-codec/can/j1939/messages?*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1'],
        items: [singleMsg, tpCompleteMsg, tpInProgressMsg, tpIncompleteMsg, tpAbortedMsg],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 1,
      }),
    }),
  );
  for (const m of [singleMsg, tpCompleteMsg, tpInProgressMsg, tpIncompleteMsg, tpAbortedMsg]) {
    await page.route(`**/api/runs/run-live-codec/can/j1939/messages/${m.seq}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          found: true,
          evicted: false,
          partial_frames_evicted: false,
          message: m,
          frames: [],
        }),
      }),
    );
  }

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-row')).toHaveCount(1, { timeout: RUN_TIMEOUT });

  // 1. Live Raw frame decode with 64-bit integer string fidelity
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText(
    'WideRaw64 (j1939_suite.yaml)',
  );
  await expect(page.getByTestId('inspector-signals-table')).toBeVisible();
  const raw64Row = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="Counter64"]',
  );
  await expect(raw64Row.getByTestId('inspector-signal-raw')).toContainText('18446744073709551615');
  await expect(raw64Row.getByTestId('inspector-signal-raw')).toContainText('0xFFFFFFFFFFFFFFFF');

  // 2. Switch to reconstructed J1939 mode
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute(
    'data-j1939-reconstructed',
    'true',
  );
  await expect(page.getByTestId('can-row')).toHaveCount(5);

  // 2a. J1939 single-frame decode
  await page.locator('[data-testid="can-row"][data-pgn="0xF004"]').click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('EEC1');
  const speedRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="EngineSpeed"]',
  );
  await expect(speedRow).toContainText('SPN 190');
  await expect(speedRow.getByTestId('inspector-signal-physical')).toContainText('1250 rpm');
  const starterRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="StarterMode"]',
  );
  await expect(starterRow.getByTestId('inspector-signal-physical')).toContainText('StartFinished');

  // 2b. J1939 TP 20B complete message decode: past byte 8, enum, NotAvailable, Error, out_of_range, special & 64-bit fidelity
  await page.locator('[data-testid="can-row"][data-pgn="0xFECA"]').click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('DM1ExtendedTP');
  await expect(page.getByTestId('inspector-signal-row')).toHaveCount(7);

  const tailSpeed = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="TailSpeedPastByte8"]',
  );
  await expect(tailSpeed).toContainText('SPN 520192');
  await expect(tailSpeed.getByTestId('inspector-signal-physical')).toContainText('125 rpm');

  await expect(
    page
      .locator('[data-testid="inspector-signal-row"][data-signal-name="GearState"]')
      .getByTestId('inspector-signal-physical'),
  ).toContainText('Drive');

  const naRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="CoolantTempNA"]',
  );
  await expect(naRow.getByTestId('inspector-signal-state')).toHaveAttribute(
    'data-state',
    'not_available',
  );
  await expect(naRow.getByTestId('inspector-signal-state')).toHaveText('NotAvailable');

  const errRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="OilPressureErr"]',
  );
  await expect(errRow.getByTestId('inspector-signal-state')).toHaveAttribute('data-state', 'error');
  await expect(errRow.getByTestId('inspector-signal-state')).toHaveText('Error');

  const oorRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="BoostPressureOOR"]',
  );
  await expect(oorRow.getByTestId('inspector-signal-state')).toHaveAttribute(
    'data-state',
    'out_of_range',
  );
  await expect(oorRow.getByTestId('inspector-signal-physical')).toContainText('502 kPa');

  const specialRow = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="CalibrationMode"]',
  );
  await expect(specialRow.getByTestId('inspector-signal-state')).toHaveAttribute(
    'data-state',
    'special',
  );
  await expect(specialRow.getByTestId('inspector-signal-state')).toHaveText('Calibrating');

  const tpCounter64 = page.locator(
    '[data-testid="inspector-signal-row"][data-signal-name="TailCounter64"]',
  );
  await expect(tpCounter64.getByTestId('inspector-signal-raw')).toContainText(
    '18446744073709551615',
  );

  // 2c. Q3 guard: J1939 TP in_progress, incomplete, and aborted NEVER render signal table or call decode
  const decodeCountBeforeIncomplete = codecState.decodeRequests.length;
  for (const pgn of ['0xFECB', '0xFECC', '0xFECD']) {
    await page.locator(`[data-testid="can-row"][data-pgn="${pgn}"]`).click();
    await expect(page.getByTestId('inspector-signals-transfer-incomplete')).toBeVisible();
    await expect(page.getByTestId('inspector-signals-table')).toHaveCount(0);
    await expect(page.getByTestId('inspector-signal-row')).toHaveCount(0);
  }
  expect(codecState.decodeRequests.length).toBe(decodeCountBeforeIncomplete);
});

test('decodes consistently across server .canlog Replay, local .timeline.json degraded view, and External passive monitor degraded view', async ({
  page,
}) => {
  const retention = {
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 4_096,
    chunk_count: 1,
    total_frames: 4,
    retained_frames: 4,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 4,
    oldest_at_ns: 10_000_000,
    latest_at_ns: 30_000_000,
    oldest_ms: 10.0,
    latest_ms: 30.0,
  };

  const replayRawFrame = {
    seq: 1,
    at_ns: 10_000_000,
    at_ms: 10.0,
    network: 'CAN1',
    id: 0x100,
    id_hex: '0x100',
    extended: false,
    dlc: 8,
    data: '4006000000000000',
    rtr: false,
    fd: false,
    j1939: null,
  };

  const replayTpMsg = {
    seq: 20,
    first_seq: 20,
    last_seq: 23,
    at_ns: 22_000_000,
    at_ms: 22.0,
    started_at_ns: 20_000_000,
    started_at_ms: 20.0,
    ack_at_ns: 30_000_000,
    ack_at_ms: 30.0,
    network: 'CAN1',
    transport: 'rts_cts',
    status: 'complete',
    abort_reason: 0,
    priority: 7,
    pgn: 0xfece,
    pgn_hex: '0xFECE',
    pdu1: false,
    sa: 0x10,
    sa_hex: '0x10',
    da: 0x21,
    da_hex: '0x21',
    da_kind: 'specific',
    length: 14,
    expected_length: 14,
    packets_expected: 2,
    packets_received: 2,
    frame_count: 6,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '0102030405060708090AE8030D0E',
  };

  await installCodecMock(page, {
    initialCodecs: [
      {
        id: 'codec-can1',
        network: 'CAN1',
        filename: 'replay_and_ext.yaml',
        format: 'yaml',
        source_kind: 'text',
        file: null,
        message_count: 3,
        raw_count: 2,
        j1939_count: 1,
      },
      {
        id: 'codec-j1939',
        network: 'J1939_CAN',
        filename: 'local_degraded.yaml',
        format: 'yaml',
        source_kind: 'text',
        file: null,
        message_count: 2,
        raw_count: 2,
        j1939_count: 0,
      },
    ],
    onDecode: async (body, route) => {
      if (body['kind'] === 'raw' && body['network'] === 'CAN1' && body['can_id'] === 0x100) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'CAN1',
              source_id: 'codec-can1',
              filename: 'replay_and_ext.yaml',
              definition: {
                name: 'ReplayRawSpeed',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x100,
                can_id_hex: '0x100',
                extended: false,
                sa: null,
                da: null,
                length: 8,
              },
              signals: [
                makeSignal({
                  name: 'ReplaySpeed',
                  raw: '1600',
                  raw_hex: '0x640',
                  physical: 200,
                  unit: 'rpm',
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'j1939' && body['network'] === 'CAN1' && body['pgn'] === 0xfece) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'j1939',
              network: 'CAN1',
              source_id: 'codec-can1',
              filename: 'replay_and_ext.yaml',
              definition: {
                name: 'ReplayTpDiag',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfece,
                pgn_hex: '0xFECE',
                can_id: null,
                can_id_hex: null,
                extended: null,
                sa: 0x10,
                da: 0x21,
                length: 14,
              },
              payload_length: 14,
              expected_length: 14,
              signals: [
                makeSignal({
                  name: 'ReplayTailTorque',
                  spn: 513,
                  raw: '1000',
                  raw_hex: '0x3E8',
                  physical: 85,
                  unit: '%',
                  start_bit: 80,
                  length: 16,
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'raw' && body['network'] === 'J1939_CAN' && body['can_id'] === 0x123) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'J1939_CAN',
              source_id: 'codec-j1939',
              filename: 'local_degraded.yaml',
              definition: {
                name: 'LocalTimelineRaw',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x123,
                can_id_hex: '0x123',
                extended: false,
                sa: null,
                da: null,
                length: 4,
              },
              payload_length: 4,
              signals: [
                makeSignal({
                  name: 'LocalBrakeKpa',
                  raw: '42',
                  raw_hex: '0x2A',
                  physical: 420,
                  unit: 'kPa',
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'raw' && body['network'] === 'CAN1' && body['can_id'] === 0x123) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'CAN1',
              source_id: 'codec-can1',
              filename: 'replay_and_ext.yaml',
              definition: {
                name: 'ExternalMonitorRaw',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x123,
                can_id_hex: '0x123',
                extended: false,
                sa: null,
                da: null,
                length: 8,
              },
              signals: [
                makeSignal({
                  name: 'ExternalBatteryV',
                  raw: '240',
                  raw_hex: '0xF0',
                  physical: 24.0,
                  unit: 'V',
                }),
              ],
            }),
          ),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          makeDecodeResponse({
            kind: body['kind'] === 'j1939' ? 'j1939' : 'raw',
            network: String(body['network'] ?? 'CAN1'),
            matched: false,
            status: 'unmatched',
            source_id: null,
            filename: null,
            signals: [],
          }),
        ),
      });
    },
  });

  // Server .canlog replay routes
  await page.route('**/api/timeline/run-codec-replay', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 2,
        run_id: 'run-codec-replay',
        scenario: { name: 'Codec Replay', status: 'passed' },
        recorded_to_ms: 30.0,
        can_networks: ['CAN1'],
        can_frames: [],
        can_log: { format: 1, ...retention },
      }),
    }),
  );
  await page.route('**/api/runs/run-codec-replay/can/summary', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ format: 1, retention, networks: [] }),
    }),
  );
  await page.route('**/api/runs/run-codec-replay/can/buckets**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        from_ns: 10_000_000,
        to_ns: 30_000_000,
        from_ms: 10.0,
        to_ms: 30.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    }),
  );
  await page.route('**/api/runs/run-codec-replay/can/frames?*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1'],
        items: [replayRawFrame],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      }),
    }),
  );
  await page.route('**/api/runs/run-codec-replay/can/j1939/messages?*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1'],
        items: [replayTpMsg],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 1,
      }),
    }),
  );
  await page.route('**/api/runs/run-codec-replay/can/j1939/messages/20', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        retention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: replayTpMsg,
        frames: [],
      }),
    }),
  );

  // External monitor mocks (used after returning to live)
  let wsRoute: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.connectToServer();
    wsRoute = ws;
  });
  await page.route('**/api/app', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      launcher?: { version?: { features?: string[] } | null };
    };
    const features = body.launcher?.version?.features;
    if (Array.isArray(features) && !features.includes('can-monitor')) {
      features.push('can-monitor');
    }
    await route.fulfill({ response, json: body });
  });
  const monitorMeta = {
    id: 'can-monitor-codec',
    registry_uri: 'silkit://127.0.0.1:8500',
    networks: ['CAN1'],
    participant_name: null,
    state: 'recording',
    error: null,
  };
  const recordingCan = {
    state: 'recording',
    reason: null,
    networks: ['CAN1'],
    total_frames: 1,
    kept_frames: 1,
    oldest_seq: 1,
    latest_seq: 1,
    dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
  };
  await page.route('**/api/can-monitor', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        instance: 'mock-ext-codec',
        monitor: { ...monitorMeta, can: recordingCan },
      }),
    });
    wsRoute?.send(
      JSON.stringify({
        type: 'can_status',
        stream_seq: 91001,
        run_id: 'can-monitor-codec',
        can: recordingCan,
        monitor: monitorMeta,
      }),
    );
    wsRoute?.send(
      JSON.stringify({
        type: 'can_frames',
        run_id: 'can-monitor-codec',
        networks: ['CAN1'],
        frames: [[1, null, 0, 0x123, 4, 8, 'F000000000000000']],
        dropped: recordingCan.dropped,
        client_dropped: 0,
        latest_seq: 1,
        has_more: false,
      }),
    );
  });

  // 1. Server .canlog Replay: Raw decode & J1939 TP complete decode
  await page.goto(`/can?timeline=api/timeline/run-codec-replay#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('ReplayRawSpeed');
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('200 rpm');

  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('can-trace-table')).toHaveAttribute(
    'data-j1939-reconstructed',
    'true',
  );
  await page.locator('[data-testid="can-row"][data-pgn="0xFECE"]').click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('ReplayTpDiag');
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('85 %');

  // 2. Local .timeline.json degraded view (no reconstructed J1939) -> Raw can_id decode works
  await page.getByTestId('mode-raw').click();
  const localTimeline = {
    vehicle_sil_timeline: 2,
    file: 'simulation.yaml',
    recorded_to_ms: 20,
    scenario: { file: 'scenarios/local.yaml', name: 'Local Degraded', status: 'passed' },
    variables: [],
    steps: [],
    series: [],
    can_frames: [
      { at_ms: 5, network: 'J1939_CAN', id: 0x123, extended: false, dlc: 4, data: '2A000000' },
    ],
    limits: { dropped: [], can_dropped: [] },
  };
  await page.getByTestId('can-file-input').setInputFiles({
    name: 'local-degraded.timeline.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(localTimeline)),
  });
  await expect(page.getByTestId('can-replay-banner')).toContainText('Local Degraded');
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('LocalTimelineRaw');
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('420 kPa');

  // 3. External passive monitor degraded view -> Raw can_id decode works on untimed frame
  await page.getByTestId('can-back-live').click();
  await expect(page.getByTestId('can-external-toggle')).toBeVisible();
  await page.getByTestId('can-external-toggle').click();
  await page.getByTestId('can-external-uri').fill('silkit://127.0.0.1:8500');
  await page.getByTestId('can-external-networks').fill('CAN1');
  await page.getByTestId('can-external-connect').click();

  await expect(page.getByTestId('can-external-provenance')).toContainText(
    'silkit://127.0.0.1:8500',
  );
  await expect(page.getByTestId('can-row')).toHaveCount(1);
  await page.getByTestId('can-row').first().click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText(
    'ExternalMonitorRaw',
  );
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('24 V');
});

test('race-condition & lifecycle safety: live re-decode on register/unregister and in-flight decode stale response discard on row switch & run switch', async ({
  page,
}) => {
  let delayRowA = false;
  let rowADecodeStarted = makeDeferred<void>();
  let rowAGate = makeDeferred<void>();

  await installCodecMock(page, {
    onDecode: async (body, route) => {
      if (body['kind'] === 'raw' && body['can_id'] === 0x123) {
        if (delayRowA) {
          const gate = rowAGate.promise;
          rowADecodeStarted.resolve();
          await gate;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'J1939_CAN',
              definition: {
                name: 'FrameA',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x123,
                can_id_hex: '0x123',
                extended: false,
                sa: null,
                da: null,
                length: 4,
              },
              payload_length: 4,
              signals: [
                makeSignal({
                  name: 'SignalA',
                  raw: '11',
                  raw_hex: '0xB',
                  physical: 111,
                  unit: 'kPa',
                }),
              ],
            }),
          ),
        });
        return;
      }
      if (body['kind'] === 'raw' && body['can_id'] === 0x0cf00400) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'raw',
              network: 'J1939_CAN',
              definition: {
                name: 'FrameB',
                comment: '',
                match_kind: 'raw',
                pgn: null,
                pgn_hex: null,
                can_id: 0x0cf00400,
                can_id_hex: '0x0CF00400',
                extended: true,
                sa: null,
                da: null,
                length: 8,
              },
              signals: [
                makeSignal({
                  name: 'SignalB',
                  raw: '222',
                  raw_hex: '0xDE',
                  physical: 2220,
                  unit: 'rpm',
                }),
              ],
            }),
          ),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          makeDecodeResponse({
            kind: 'raw',
            network: String(body['network'] ?? 'J1939_CAN'),
            matched: false,
            status: 'unmatched',
            source_id: null,
            filename: null,
            signals: [],
          }),
        ),
      });
    },
  });

  await page.goto(`/can#token=${guiToken()}`);
  await startRunWithCan(page, 'forever.yaml', true);
  await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });

  // 1. Live re-decode on register / unregister while inspector stays open
  await page.getByTestId('can-row').nth(0).click();
  await expect(page.getByTestId('can-inspector')).toBeVisible();
  await expect(page.getByTestId('inspector-signals-empty')).toContainText(
    'シグナル定義が登録されていません',
  );
  await expect(page.getByTestId('inspector-signals-table')).toHaveCount(0);

  await page.getByTestId('can-codec-toggle').click();
  await page.getByTestId('can-codec-network').fill('J1939_CAN');
  await page.getByTestId('can-codec-file-input').setInputFiles({
    name: 'live_redecode.yaml',
    mimeType: 'text/yaml',
    buffer: Buffer.from('messages: []\n', 'utf-8'),
  });
  await page.getByTestId('can-codec-register-btn').click();

  // Signals appear automatically on the already-open inspector
  await expect(page.getByTestId('inspector-signals-table')).toBeVisible();
  await expect(page.getByTestId('inspector-signal-row')).toContainText('SignalA');
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('111 kPa');

  // Unregister -> signals clear automatically
  await page.getByTestId('can-codec-unregister').first().click();
  await expect(page.getByTestId('inspector-signals-table')).toHaveCount(0);
  await expect(page.getByTestId('inspector-signals-empty')).toContainText(
    'シグナル定義が登録されていません',
  );

  // Re-register for in-flight abort / stale response tests
  await page.getByTestId('can-codec-register-btn').click();
  await expect(page.getByTestId('inspector-signals-table')).toBeVisible();
  await page.getByTestId('can-codec-toggle').click();
  await page.getByTestId('inspector-close').click();

  // 2. Rapid row switch while row A decode is in-flight -> stale row A response discarded
  delayRowA = true;
  rowADecodeStarted = makeDeferred<void>();
  rowAGate = makeDeferred<void>();

  await page.getByTestId('can-row').nth(0).click();
  await rowADecodeStarted.promise;
  await expect(page.getByTestId('inspector-signals-loading')).toBeVisible();

  // Quickly select row B (0x0CF00400) before row A resolves
  await page.getByTestId('can-row').nth(1).click();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('FrameB');
  await expect(page.getByTestId('inspector-signal-row')).toContainText('SignalB');
  await expect(page.getByTestId('inspector-signal-physical')).toContainText('2220 rpm');

  // Release row A AFTER row B settled -> inspector must keep ONLY row B's signals
  rowAGate.resolve();
  await expect(page.getByTestId('inspector-signals-definition')).toContainText('FrameB');
  await expect(page.getByTestId('inspector-signal-row')).toHaveCount(1);
  await expect(page.getByTestId('inspector-signal-row')).toContainText('SignalB');
  await expect(page.getByTestId('inspector-signals')).not.toContainText('SignalA');

  // 3. Run switch while row A decode is in-flight -> inspector resets and stale response stays discarded
  rowADecodeStarted = makeDeferred<void>();
  rowAGate = makeDeferred<void>();
  await page.getByTestId('can-row').nth(0).click();
  await rowADecodeStarted.promise;
  await expect(page.getByTestId('inspector-signals-loading')).toBeVisible();

  await stopOnServer(page);
  await startRunWithCan(page, 'forever.yaml', true);
  await expect(page.getByTestId('can-inspector')).toHaveCount(0, { timeout: RUN_TIMEOUT });

  rowAGate.resolve();
  await expect(page.getByTestId('can-row')).toHaveCount(3, { timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-inspector')).toHaveCount(0);
});

test('shows 503 codec-unavailable banner and disables codec registration controls', async ({
  page,
}) => {
  await installCodecMock(page, {
    available: false,
    unavailableHttp503: true,
    unavailableReason: 'libvehicle_sil_can_log_c is not available on this host',
  });

  await page.goto(`/can#token=${guiToken()}`);
  await page.getByTestId('can-codec-toggle').click();
  await expect(page.getByTestId('can-codec-panel')).toBeVisible();

  const unavailableBanner = page.getByTestId('can-codec-unavailable');
  await expect(unavailableBanner).toBeVisible();
  await expect(unavailableBanner).toContainText(
    'シグナルデコード機能はこのサーバーで利用できません',
  );
  await expect(unavailableBanner).toContainText(
    'libvehicle_sil_can_log_c is not available on this host',
  );

  await expect(page.getByTestId('can-codec-network')).toBeDisabled();
  await expect(page.getByTestId('can-codec-path-input')).toBeDisabled();
  await expect(page.getByTestId('can-codec-file-input')).toBeDisabled();
  await expect(page.getByTestId('can-codec-register-btn')).toBeDisabled();
});

test.describe('English locale (en-US)', () => {
  test.use({ locale: 'en-US' });

  test('renders codec management panel, error banners, and inspector decoded signals in English', async ({
    page,
  }) => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 4_096,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 30_000_000,
      oldest_ms: 10.0,
      latest_ms: 30.0,
    };

    const completeMsg = {
      seq: 20,
      first_seq: 20,
      last_seq: 22,
      at_ns: 20_000_000,
      at_ms: 20.0,
      started_at_ns: 18_000_000,
      started_at_ms: 18.0,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'bam',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      pdu1: false,
      sa: 0x21,
      sa_hex: '0x21',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global',
      length: 14,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 3,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '0102030405060708090AE8030D0E',
    };

    const incompleteMsg = {
      ...completeMsg,
      seq: 30,
      first_seq: 30,
      last_seq: 31,
      at_ns: 30_000_000,
      at_ms: 30.0,
      pgn: 0xfecb,
      pgn_hex: '0xFECB',
      status: 'incomplete',
      length: 0,
      packets_received: 1,
      frame_count: 2,
      data: '',
    };

    await installCodecMock(page, {
      onRegister: async (body, route) => {
        const filename = String(body['filename'] ?? '');
        if (filename === 'mux.dbc') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'invalid-codec',
                message: 'DBC multiplexing unsupported',
                detail: {
                  reason: 'multiplexing-unsupported',
                  filename: 'mux.dbc',
                  message_name: 'MuxFrame',
                  signal_name: 'MuxSel',
                  line: 2,
                },
              },
            }),
          });
          return true;
        }
        return false;
      },
      onDecode: async (_body, route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeDecodeResponse({
              kind: 'j1939',
              network: 'CAN1',
              filename: 'engine.yaml',
              definition: {
                name: 'DM1Diag',
                comment: '',
                match_kind: 'j1939',
                pgn: 0xfeca,
                pgn_hex: '0xFECA',
                can_id: null,
                can_id_hex: null,
                extended: null,
                sa: 0x21,
                da: 0xff,
                length: 14,
              },
              payload_length: 14,
              expected_length: 14,
              signals: [
                makeSignal({
                  name: 'BoostPressure',
                  spn: 102,
                  state: 'out_of_range',
                  raw: '251',
                  raw_hex: '0xFB',
                  physical: 502,
                  unit: 'kPa',
                  start_bit: 80,
                  length: 8,
                }),
              ],
            }),
          ),
        });
      },
    });

    await page.route('**/api/timeline/run-en-codec', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          vehicle_sil_timeline: 2,
          run_id: 'run-en-codec',
          scenario: { name: 'EN Codec Replay', status: 'passed' },
          recorded_to_ms: 30.0,
          can_networks: ['CAN1'],
          can_frames: [],
          can_log: { format: 1, ...retention },
        }),
      }),
    );
    await page.route('**/api/runs/run-en-codec/can/summary', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ format: 1, retention, networks: [] }),
      }),
    );
    await page.route('**/api/runs/run-en-codec/can/buckets**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          from_ns: 10_000_000,
          to_ns: 30_000_000,
          from_ms: 10.0,
          to_ms: 30.0,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        }),
      }),
    );
    await page.route('**/api/runs/run-en-codec/can/j1939/messages?*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention,
          networks: ['CAN1'],
          items: [completeMsg, incompleteMsg],
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        }),
      }),
    );
    for (const m of [completeMsg, incompleteMsg]) {
      await page.route(`**/api/runs/run-en-codec/can/j1939/messages/${m.seq}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            retention,
            networks: ['CAN1'],
            found: true,
            evicted: false,
            partial_frames_evicted: false,
            message: m,
            frames: [],
          }),
        }),
      );
    }

    await page.goto(`/can?timeline=api/timeline/run-en-codec&mode=j1939#token=${guiToken()}`);
    await expect(page.getByTestId('can-codec-toggle')).toContainText('Signal definitions');
    await page.getByTestId('can-codec-toggle').click();

    const panel = page.getByTestId('can-codec-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Bus');
    await expect(panel).toContainText('File path');
    await expect(panel).toContainText('Upload');
    await expect(panel).toContainText('Register definition');
    await expect(panel).toContainText('No signal definitions are registered');

    // Register a codec and verify English list controls
    await page.getByTestId('can-codec-network').fill('CAN1');
    await page.getByTestId('can-codec-file-input').setInputFiles({
      name: 'engine.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from('messages: []\n', 'utf-8'),
    });
    await page.getByTestId('can-codec-register-btn').click();
    await expect(panel).toContainText('Clear bus definitions');
    await expect(panel).toContainText('Unregister');

    // Trigger Q4 multiplex error in English
    await page.getByTestId('can-codec-file-input').setInputFiles({
      name: 'mux.dbc',
      mimeType: 'text/plain',
      buffer: Buffer.from('BO_ 768 MuxFrame: 8 ECU\n SG_ MuxSel M : 0|8@1+ (1,0) [0|0] "" ECU\n'),
    });
    await expect(panel).toContainText('DBC mode');
    await page.getByTestId('can-codec-register-btn').click();
    await expect(page.getByTestId('can-codec-multiplex-error')).toContainText(
      'DBC multiplexed signals (M / m0 / m1) are not supported in v0.10.0.',
    );

    // Verify decoded signals in English
    await page.locator('[data-testid="can-row"][data-pgn="0xFECA"]').click();
    const signalsSection = page.getByTestId('inspector-signals');
    await expect(signalsSection).toContainText('Decoded signals');
    await expect(signalsSection).toContainText('Signal');
    await expect(signalsSection).toContainText('Value');
    await expect(signalsSection).toContainText('Raw');
    await expect(page.getByTestId('inspector-signal-state')).toHaveText('Out of range');

    // Verify transfer-incomplete message in English
    await page.locator('[data-testid="can-row"][data-pgn="0xFECB"]').click();
    await expect(page.getByTestId('inspector-signals-transfer-incomplete')).toContainText(
      'J1939 transfer is not complete',
    );
    await expect(page.getByTestId('inspector-signals-table')).toHaveCount(0);

    // Ensure zero Japanese text in codec panel or inspector signals section
    const panelText = (await panel.textContent()) ?? '';
    const signalsText = (await signalsSection.textContent()) ?? '';
    expect(panelText).not.toMatch(/[\u3040-\u30ff\u4e00-\u9faf]/);
    expect(signalsText).not.toMatch(/[\u3040-\u30ff\u4e00-\u9faf]/);
  });
});

test('1440x900 compact inspector keeps Decoded Signals above the fold with Codec drawer open, inline Decode column, sync_warnings, and origin pills', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  await installCodecMock(page, {
    initialCodecs: [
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
    ],
    syncWarnings: [
      {
        network: 'CAN2',
        file: 'codecs/missing.yaml',
        code: 'file-not-found',
        message: 'codecs/missing.yaml was not found under project root',
      },
    ],
    onDecodeBatch: async (body, route, state) => {
      const items = Array.isArray(body['items'])
        ? (body['items'] as Record<string, unknown>[])
        : [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          codec_revision: state.codecRevision,
          items: items.map((item) => {
            if (item['can_id'] === 0x0cf00400) {
              return {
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
              };
            }
            return null;
          }),
        }),
      });
    },
    onDecode: async (_body, route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          makeDecodeResponse({
            kind: 'raw',
            network: 'CAN1',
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
            signals: [
              makeSignal({
                name: 'EngineSpeed',
                spn: 190,
                raw: '12000',
                raw_hex: '0x2EE0',
                physical: 1500,
                unit: 'rpm',
                start_bit: 24,
                length: 16,
                scale: 0.125,
              }),
              makeSignal({
                name: 'ActualTorque',
                spn: 513,
                raw: '175',
                raw_hex: '0xAF',
                physical: 50,
                unit: '%',
                start_bit: 16,
                length: 8,
                offset: -125,
              }),
              makeSignal({
                name: 'TorqueMode',
                spn: 899,
                state: 'error',
                raw: '14',
                raw_hex: '0x0E',
                physical: null,
                start_bit: 0,
                length: 4,
              }),
            ],
          }),
        ),
      });
    },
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
                dropped: {
                  total: 0,
                  queue: 0,
                  stream: 0,
                  untimed: 0,
                  buffer: 0,
                  by_network: {},
                },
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

  await page.goto(`/can#token=${guiToken()}`);
  await expect(page.getByTestId('can-codec-sync-warning-badge')).toHaveText('!1');

  // Open the Codec drawer to verify sync_warnings + origin pills AND keep drawer open for above-the-fold check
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

  // Under realistic max_signals=6 + total_signals=64 overflow, +58 badge must remain unclipped inside 460px cell
  const inlineBox = await firstRow.locator('.decode-inline').boundingBox();
  const moreBox = await firstRow.getByTestId('can-row-decode-more').boundingBox();
  const errBox = await firstRow.getByTestId('can-row-decode-errors').boundingBox();
  expect(inlineBox).not.toBeNull();
  expect(moreBox).not.toBeNull();
  expect(errBox).not.toBeNull();
  expect(moreBox!.width).toBeGreaterThan(0);
  expect(moreBox!.x).toBeGreaterThanOrEqual(inlineBox!.x);
  expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(inlineBox!.x + inlineBox!.width + 0.5);
  expect(errBox!.width).toBeGreaterThan(0);
  expect(errBox!.x + errBox!.width).toBeLessThanOrEqual(inlineBox!.x + inlineBox!.width + 0.5);

  // Select the decoded row -> inspector opens with raw Hex/ASCII collapsed by default
  await firstRow.click();
  const signalsTable = page.getByTestId('inspector-signals-table');
  await expect(signalsTable).toBeVisible();
  const disclosure = page.getByTestId('inspector-payload-disclosure');
  await expect(disclosure).not.toHaveAttribute('open', '');

  // Verify Decoded Signals table sits above the fold (y < 900) inside the 1440x900 viewport
  // even with top status strip AND Codec drawer open
  const box = await signalsTable.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeLessThan(900);
  expect(box!.y + Math.min(box!.height, 80)).toBeLessThanOrEqual(900);

  const shotPath = process.env['VEHICLE_SIL_CAN_COMPACT_SHOT'];
  if (shotPath) {
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  // Expanding the disclosure reveals raw Hex bytes
  await page.getByTestId('inspector-payload-summary').click();
  await expect(disclosure).toHaveAttribute('open', '');
  await expect(page.getByTestId('inspector-data')).toContainText('0E 00 AF E0 2E 00 00 00');
});
