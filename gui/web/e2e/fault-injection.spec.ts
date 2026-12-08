// Fault-injection GUI E2E tests:
// 1. Per-bus gate controls (RX-only safe write, Both cut, ecu.connected=false override, Workbench, run-switch reset)
// 2. Timeline fault bands + clicking a fault bar to jump to /can?timeline=<url>&at=<ms>
// 3. /can Tap placement asymmetry banner inside/outside [effective_start_ms, effective_end_ms) in JA and EN locales
import { join } from 'node:path';
import { Page, WebSocketRoute, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';

const SHOTS_DIR = process.env['VEHICLE_SIL_FAULT_SHOTS']?.trim() || '';

const TAKES = { ok: true, reason: null, message: null, caution: null };
const ALLOWED = { start: TAKES, stop: TAKES, force: TAKES, save: { ...TAKES, caution: null } };
const RUNTIME = { mode: 'cold', state: 'idle', config: null, reason: null, message: null };

function makeVariable(name: string, fields: Record<string, unknown> = {}) {
  return {
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    availability: 'active',
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...fields,
  };
}

function makeBusGateHello(runId: string, streamSeq = 1) {
  return {
    type: 'hello',
    stream_seq: streamSeq,
    vehicle_sil_gui: 5,
    version: '0.1.0',
    instance: 'fault-e2e',
    runtime: RUNTIME,
    allowed: ALLOWED,
    session: {
      id: runId,
      state: 'running',
      launcher: {
        mode: 'cold',
        pid: 1,
        running: true,
        process_alive: true,
        exit_code: null,
        signal: null,
        silent_s: null,
      },
      stop: 'none',
      allowed: ALLOWED,
      timeline_url: null,
      intent: {},
      variables: {
        state: 'ready',
        reason: null,
        peers: [
          {
            name: 'Engine',
            connected: true,
            variables: [
              makeVariable('ecu.connected'),
              makeVariable('ecu.bus.CAN1.connected'),
              makeVariable('ecu.bus.CAN1.tx'),
              makeVariable('ecu.bus.CAN1.rx'),
              makeVariable('ecu.bus.LIN1.connected'),
              makeVariable('ecu.bus.LIN1.tx'),
              makeVariable('ecu.bus.LIN1.rx'),
              makeVariable('engine.speed', {
                type: 'integer',
                role: 'output',
                writable: false,
                builtin: false,
                unit: 'rpm',
              }),
              makeVariable('peer.steps', {
                type: 'integer',
                role: 'output',
                writable: false,
                builtin: true,
              }),
            ],
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
      launcher_state: {
        seq: 5,
        rev: 5,
        phase: 'running',
        paused: false,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: false,
        allowed: { write: TAKES },
        outside: [],
      },
    },
    replay: null,
  };
}

function makeFaultTimelineDoc() {
  return {
    vehicle_sil_timeline: 2,
    vehicle_sil: '0.1.0',
    file: 'simulation.yaml',
    recorded_to_ms: 400,
    scenario: {
      file: 'scenarios/rx_timeout.yaml',
      name: 'CAN1 RX timeout under selective fault',
      status: 'failed',
      over_at_ms: 260,
    },
    variables: [
      {
        name: 'Engine.engine.speed',
        participant: 'Engine',
        type: 'integer',
        causality: 'output',
        unit: 'rpm',
        recorded: true,
      },
      {
        name: 'Brake.brake.rx_ok',
        participant: 'Brake',
        type: 'bool',
        causality: 'output',
        watched: true,
        recorded: true,
      },
    ],
    steps: [
      {
        index: 1,
        kind: 'set',
        status: 'passed',
        start_ms: 0,
        at_ms: 0,
        text: 'set Engine.throttle to 40',
      },
      {
        index: 2,
        kind: 'expect',
        status: 'failed',
        name: 'brake receives engine frame',
        text: 'expect Brake.brake.rx_ok eq true',
        start_ms: 100,
        at_ms: 260,
        end_ms: 260,
        failed: {
          at_ms: 260,
          conditions: [{ condition: 0, value: false, sample_ms: 260 }],
        },
      },
    ],
    series: [
      {
        variable: 'Engine.engine.speed',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        points: [
          [0, 1200],
          [100, 1800],
          [200, 1850],
          [300, 1900],
          [400, 1900],
        ],
      },
      {
        variable: 'Brake.brake.rx_ok',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        points: [
          [0, true],
          [100, true],
          [150, false],
          [260, false],
          [320, true],
        ],
      },
    ],
    can_frames: [
      { at_ms: 50, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '11223344' },
      { at_ms: 120, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '55667788' },
      { at_ms: 160, network: 'CAN1', id: 0x18ef2100, extended: true, dlc: 4, data: 'AABBCCDD' },
      { at_ms: 200, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '99AABBCC' },
      { at_ms: 260, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: 'DDEEFF00' },
      { at_ms: 340, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '12345678' },
    ],
    faults: [
      {
        index: 0,
        placement: 'can_bus_simulator',
        network: 'CAN1',
        participant: 'Brake',
        controller: 'CanCtrl0',
        direction: 'rx',
        requested_start_ms: 100,
        requested_end_ms: 200,
        effective_start_ms: 100,
        effective_end_ms: 200,
        end_reason: 'requested_end',
        drop_counts: { tx_canceled: 0, rx_suppressed: 4 },
        matched_controllers: 1,
      },
      {
        index: 1,
        placement: 'can_bus_simulator',
        network: 'CAN1',
        participant: 'Engine',
        controller: null,
        direction: 'tx',
        requested_start_ms: 220,
        requested_end_ms: 280,
        effective_start_ms: 220,
        effective_end_ms: 280,
        end_reason: 'requested_end',
        drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
        matched_controllers: 1,
      },
      {
        index: 2,
        placement: 'ecu_gate',
        network: 'CAN2',
        participant: 'Gateway',
        controller: null,
        direction: 'both',
        requested_start_ms: 150,
        requested_end_ms: 240,
        effective_start_ms: 150,
        effective_end_ms: 240,
        end_reason: 'requested_end',
        drop_counts: { tx_canceled: 1, rx_suppressed: 3 },
        matched_controllers: 1,
      },
    ],
    limits: { dropped: [], can_dropped: [] },
  };
}

async function setupMockBusGateSession(page: Page) {
  let wsRoute: WebSocketRoute | null = null;
  let watchId = 1;
  let seq = 1;
  const writeBodies: Record<string, unknown>[] = [];
  const stateValues: Record<string, boolean | number> = {
    'ecu.connected': true,
    'ecu.bus.CAN1.connected': true,
    'ecu.bus.CAN1.tx': true,
    'ecu.bus.CAN1.rx': true,
    'ecu.bus.LIN1.connected': true,
    'ecu.bus.LIN1.tx': true,
    'ecu.bus.LIN1.rx': true,
    'engine.speed': 1500,
    'peer.steps': 42,
  };
  let holdNextWrite = false;
  let releaseHeldWriteGate: (() => void) | null = null;
  let currentRunId = 'run-1';
  let opSeq = 10;

  const sendValues = (sampleMs: number) => {
    wsRoute?.send(
      JSON.stringify({
        type: 'values',
        watch_id: watchId,
        run_id: currentRunId,
        sim_ms: sampleMs,
        paused: false,
        peers: { Engine: { sample_ms: sampleMs, values: { ...stateValues } } },
      }),
    );
  };

  await page.route('**/api/dashboard**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        found: false,
        path: 'simulation.dashboard.yaml',
        dashboard: null,
        errors: [],
      }),
    });
  });

  await page.route('**/api/write', async (route) => {
    const body = route.request().postDataJSON() as {
      run_id: string;
      writes: Record<string, Record<string, boolean>>;
    };
    writeBodies.push(body);
    if (holdNextWrite) {
      // Leave pending deterministically until released after run-switch reset
      holdNextWrite = false;
      await new Promise<void>((resolve) => {
        releaseHeldWriteGate = resolve;
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ run_id: body.run_id, operation: ++opSeq }),
      });
      return;
    }
    const thisOp = ++opSeq;
    const engineWrites = body.writes['Engine'] ?? {};
    for (const [k, v] of Object.entries(engineWrites)) {
      stateValues[k] = v;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ run_id: body.run_id, operation: thisOp }),
    });
    wsRoute?.send(
      JSON.stringify({
        type: 'operation',
        stream_seq: ++seq,
        run_id: currentRunId,
        seq: thisOp,
        state: 'applied',
        done: true,
        peers: {
          Engine: { state: 'applied', applied_at_ms: 120, late: false, reason: null },
        },
      }),
    );
    sendValues(120);
  });

  await page.routeWebSocket(/\/ws$/, (ws) => {
    wsRoute = ws;
    ws.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { type?: string; id?: number };
      if (parsed.type === 'auth') {
        ws.send(JSON.stringify(makeBusGateHello(currentRunId, ++seq)));
        ws.send(
          JSON.stringify({
            type: 'synced',
            stream_seq: ++seq,
            run_id: currentRunId,
            last_seq: null,
          }),
        );
      } else if (parsed.type === 'watch' && typeof parsed.id === 'number') {
        watchId = parsed.id;
        sendValues(100);
      }
    });
  });

  return {
    writeBodies,
    setValues(patch: Record<string, boolean | number>, sampleMs = 140) {
      Object.assign(stateValues, patch);
      sendValues(sampleMs);
    },
    setHoldNextWrite(hold: boolean) {
      holdNextWrite = hold;
    },
    isHeldWritePending() {
      return releaseHeldWriteGate !== null;
    },
    releaseHeldWrite() {
      holdNextWrite = false;
      const release = releaseHeldWriteGate;
      if (!release) {
        throw new Error('releaseHeldWrite called when no /api/write request was held');
      }
      releaseHeldWriteGate = null;
      release();
    },
    switchRun(nextRunId: string) {
      currentRunId = nextRunId;
      wsRoute?.send(JSON.stringify(makeBusGateHello(nextRunId, ++seq)));
      wsRoute?.send(
        JSON.stringify({ type: 'synced', stream_seq: ++seq, run_id: nextRunId, last_seq: null }),
      );
    },
  };
}

test('per-bus gates: RX-only atomic write, Both cut, ecu.connected override, Workbench search, and run-switch reset', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const mock = await setupMockBusGateSession(page);

  await page.goto(`/variables#token=${guiToken()}`);
  const canRow = page.locator('[data-testid="bus-gate-row"][data-network="CAN1"]');
  const linRow = page.locator('[data-testid="bus-gate-row"][data-network="LIN1"]');

  await expect(canRow).toBeVisible();
  await expect(linRow).toBeVisible();
  await expect(page.getByTestId('bus-gates-rx-hint')).toContainText('TxConfirmation');
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('接続中');

  // Switch CAN1 to RX-only cut -> verifies ONE atomic batch write for {connected, tx, rx}
  await canRow.getByTestId('bus-gate-mode-rx-cut').click();
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('RX遮断 (TX維持)');
  await expect(canRow.getByTestId('bus-gate-effective-tx')).toContainText('TX: 接続');
  await expect(canRow.getByTestId('bus-gate-effective-rx')).toContainText('RX: 遮断');
  expect(mock.writeBodies).toHaveLength(1);
  expect(mock.writeBodies[0]).toMatchObject({
    run_id: 'run-1',
    writes: {
      Engine: {
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': false,
      },
    },
  });

  // Switch LIN1 to Disconnect both -> verifies atomic batch write
  await linRow.getByTestId('bus-gate-mode-disconnected').click();
  await expect(linRow.getByTestId('bus-gate-status')).toContainText('送受信遮断');
  expect(mock.writeBodies).toHaveLength(2);
  expect(mock.writeBodies[1]).toMatchObject({
    writes: {
      Engine: {
        'ecu.bus.LIN1.connected': false,
        'ecu.bus.LIN1.tx': true,
        'ecu.bus.LIN1.rx': true,
      },
    },
  });

  if (SHOTS_DIR) {
    await page.screenshot({ path: join(SHOTS_DIR, 'bus-gates-panel.png'), fullPage: false });
  }

  // Parent ecu.connected = false overrides all per-bus gates (no misleading Connected badge)
  mock.setValues({ 'ecu.connected': false, 'ecu.bus.LIN1.connected': true }, 160);
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('ECU全体断中');
  await expect(linRow.getByTestId('bus-gate-status')).toContainText('ECU全体断中');
  await expect(linRow.getByTestId('bus-gate-status')).not.toContainText('接続中');
  await expect(canRow.getByTestId('bus-gate-ecu-override')).toBeVisible();
  await expect(canRow.getByTestId('bus-gate-effective-tx')).toContainText('TX: 遮断');
  await expect(canRow.getByTestId('bus-gate-effective-rx')).toContainText('RX: 遮断');

  // Workbench view renders per-bus gates and supports search queries (`ecu.bus`, `LIN1`, `rx`)
  await page.getByTestId('view-mode-workbench').click();
  await expect(page.getByTestId('dense-workbench-view').getByTestId('bus-gates')).toBeVisible();
  await page.getByTestId('variables-filter').fill('LIN1 rx');
  await expect(page.locator('[data-testid="bus-gate-row"][data-network="LIN1"]')).toBeVisible();
  await expect(page.locator('[data-testid="bus-gate-row"][data-network="CAN1"]')).toHaveCount(0);
  await page.getByTestId('variables-filter').fill('');

  // Run switch resets pending/displayed state cleanly
  mock.setHoldNextWrite(true);
  const heldWriteRes = page.waitForResponse((r) => r.url().endsWith('/api/write'));
  await canRow.getByTestId('bus-gate-mode-connected').click();
  await expect(canRow.getByTestId('bus-gate-write')).toContainText('送っています');
  await expect.poll(() => mock.isHeldWritePending()).toBe(true);
  mock.switchRun('run-2');
  await expect(canRow.getByTestId('bus-gate-write')).toHaveCount(0);
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('状態未取得');
  await expect(canRow.getByTestId('bus-gate-ecu-override')).toHaveCount(0);
  mock.releaseHeldWrite();
  await heldWriteRes;
  await expect(canRow.getByTestId('bus-gate-write')).toHaveCount(0);
});

test('timeline displays fault bands and clicking a fault bar navigates to /can with Tap asymmetry banner', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const doc = makeFaultTimelineDoc();

  await page.route('**/api/timeline/fault-tl', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(doc),
    });
  });

  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { type?: string };
      if (parsed.type === 'auth') {
        ws.send(
          JSON.stringify({
            type: 'hello',
            stream_seq: 1,
            vehicle_sil_gui: 5,
            version: '0.1.0',
            instance: 'fault-tl-e2e',
            runtime: RUNTIME,
            allowed: ALLOWED,
            session: {
              id: 'fault-tl',
              state: 'ended',
              file: 'simulation.yaml',
              launcher: {
                mode: 'cold',
                pid: 1,
                running: false,
                process_alive: false,
                exit_code: 1,
                signal: null,
                silent_s: null,
              },
              stop: 'none',
              allowed: ALLOWED,
              timeline_url: 'api/timeline/fault-tl',
              intent: { scenario: 'scenarios/rx_timeout.yaml' },
              scenario: {
                file: 'scenarios/rx_timeout.yaml',
                name: 'CAN1 RX timeout under selective fault',
                status: 'failed',
                failed_step: 2,
                steps: [
                  { index: 1, kind: 'set', status: 'passed', text: 'set Engine.throttle to 40' },
                  {
                    index: 2,
                    kind: 'expect',
                    status: 'failed',
                    name: 'brake receives engine frame',
                    text: 'expect Brake.brake.rx_ok eq true',
                  },
                ],
              },
              variables: null,
            },
            replay: null,
          }),
        );
        ws.send(
          JSON.stringify({ type: 'synced', stream_seq: 2, run_id: 'fault-tl', last_seq: null }),
        );
      }
    });
  });

  await page.goto(`/#token=${guiToken()}`);
  const timeline = page.getByTestId('timeline-element');
  await expect(timeline).toBeVisible();
  const faultBars = timeline.locator('.fault-bar');
  await expect(faultBars).toHaveCount(3);
  await expect(timeline.locator('.fault-band').first()).toBeVisible();

  if (SHOTS_DIR) {
    await timeline.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS_DIR, 'timeline-fault-bands.png'), fullPage: false });
  }

  // Clicking the first fault bar jumps to /can?timeline=api/timeline/fault-tl&at=100
  await faultBars.first().click();
  await expect(page).toHaveURL(/\/can\?timeline=api%2Ftimeline%2Ffault-tl&at=100/);
  await expect(page.getByTestId('can-fault-banner')).toBeVisible();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'true');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toContainText('Bus Observer View');
});

test('/can Tap asymmetry banner visibility inside and outside [effective_start_ms, effective_end_ms) in JA locale', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const doc = makeFaultTimelineDoc();

  await page.route('**/api/timeline/fault-can', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(doc),
    });
  });

  await page.goto(`/can?timeline=api/timeline/fault-can&at=120#token=${guiToken()}`);
  await expect(page.getByTestId('can-replay-fault-chips')).toBeVisible();
  await expect(page.getByTestId('can-fault-banner')).toBeVisible();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'true');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toContainText('Bus Observer View');
  await expect(page.getByTestId('can-fault-target')).toContainText('Brake / CanCtrl0');
  await expect(page.getByTestId('can-fault-drops')).toContainText('RX 抑止: 4');

  if (SHOTS_DIR) {
    await page.screenshot({
      path: join(SHOTS_DIR, 'can-tap-asymmetry-banner.png'),
      fullPage: false,
    });
  }

  // Click frame row at 200 ms (half-open end boundary for fault 0 [100, 200), while fault 2 [150, 240) ecu_gate is active)
  // Click frame row at 50 ms (outside all fault windows) -> banner hidden
  await page.getByTestId('can-row').nth(0).click();
  await expect(page.getByTestId('can-fault-banner')).toHaveCount(0);

  // Click frame row at 260 ms (only bus-sim tx fault [220, 280) is active -> NO Tap asymmetry warning)
  await page.getByTestId('can-row').nth(4).click();
  await expect(page.getByTestId('can-fault-banner')).toBeVisible();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'false');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toHaveCount(0);

  // Click frame row at 340 ms (outside all fault windows) -> banner hidden
  await page.getByTestId('can-row').nth(5).click();
  await expect(page.getByTestId('can-fault-banner')).toHaveCount(0);

  // Click fault #1 quick-jump chip -> banner re-appears with Tap asymmetry warning
  await page.getByTestId('can-fault-chip').first().click();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'true');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toBeVisible();
});

test.describe('English locale', () => {
  test.use({ locale: 'en-US' });

  test('/can Tap asymmetry banner and per-bus gate controls render in English', async ({
    page,
  }) => {
    test.skip(test.info().project.name !== 'static', 'EN locale bundle is served in static mode');
    const doc = makeFaultTimelineDoc();
    await page.route('**/api/timeline/fault-can-en', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(doc),
      });
    });

    await page.goto(`/can?timeline=api/timeline/fault-can-en&at=120#token=${guiToken()}`);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByTestId('can-tap-asymmetry-warning')).toContainText(
      'Tap placement asymmetry (Bus Observer View)',
    );
    await expect(page.getByTestId('can-fault-drops')).toContainText(
      'TX canceled: 0 / RX suppressed: 4',
    );

    const mock = await setupMockBusGateSession(page);
    await page.goto(`/variables#token=${guiToken()}`);
    await expect(page.getByTestId('bus-gates-rx-hint')).toContainText('Cut RX only');
    const canRow = page.locator('[data-testid="bus-gate-row"][data-network="CAN1"]');
    await expect(canRow.getByTestId('bus-gate-status')).toContainText('Connected');
    mock.setValues({ 'ecu.connected': false }, 150);
    await expect(canRow.getByTestId('bus-gate-status')).toContainText('ECU disconnected');
  });
});
