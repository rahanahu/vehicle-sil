// Fault-injection browser E2E tests:
// 1. Per-bus gate atomic batch write, ecu.connected override, Workbench search, and run-switch reset.
// 2. Timeline fault bar click -> Angular Router jump to /can?timeline=...&at=... -> Tap asymmetry banner inside/outside fault window (JA + EN).
// Detailed bus-gate controller & fault-interval boundary unit tests live in gui/client/src/bus-gates.spec.ts,
// gui/web/src/app/variables/variables-page.spec.ts, gui/web/src/app/can/can-page-replay.spec.ts, and gui/timeline/tests/faults.test.mjs.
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
    vehicle_sil_gui: 7,
    features: ['sample-provenance-v1'],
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
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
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
        kind: 'expect',
        status: 'failed',
        name: 'brake receives engine frame',
        text: 'expect Brake.brake.rx_ok eq true',
        start_ms: 100,
        at_ms: 260,
        end_ms: 260,
        failed: { at_ms: 260, conditions: [{ condition: 0, value: false, sample_ms: 260 }] },
      },
    ],
    series: [
      {
        variable: 'Brake.brake.rx_ok',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        points: [
          [0, true],
          [150, false],
          [260, false],
        ],
      },
    ],
    can_frames: [
      { at_ms: 50, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '11223344' },
      { at_ms: 120, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: '55667788' },
      { at_ms: 260, network: 'CAN1', id: 0x100, extended: false, dlc: 4, data: 'DDEEFF00' },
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
        peers: {
          Engine: { sample_ms: sampleMs, sample_connection_id: 1, values: { ...stateValues } },
        },
      }),
    );
  };

  await page.route('**/api/dashboard**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        found: false,
        path: 'simulation.dashboard.yaml',
        dashboard: null,
        errors: [],
      }),
    }),
  );

  await page.route('**/api/write', async (route) => {
    const body = route.request().postDataJSON() as {
      run_id: string;
      writes: Record<string, Record<string, boolean>>;
    };
    writeBodies.push(body);
    if (holdNextWrite) {
      holdNextWrite = false;
      await new Promise<void>((resolve) => (releaseHeldWriteGate = resolve));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ run_id: body.run_id, operation: ++opSeq }),
      });
      return;
    }
    const thisOp = ++opSeq;
    Object.assign(stateValues, body.writes['Engine'] ?? {});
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
        peers: { Engine: { state: 'applied', applied_at_ms: 120, late: false, reason: null } },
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
    isHeldWritePending: () => releaseHeldWriteGate !== null,
    releaseHeldWrite() {
      const release = releaseHeldWriteGate;
      releaseHeldWriteGate = null;
      release?.();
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

test('per-bus gates: RX-only atomic write, ecu.connected override, Workbench search, and run-switch reset', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const mock = await setupMockBusGateSession(page);

  await page.goto(`/variables#token=${guiToken()}`);
  const canRow = page.locator('[data-testid="bus-gate-row"][data-network="CAN1"]');
  const linRow = page.locator('[data-testid="bus-gate-row"][data-network="LIN1"]');

  await expect(canRow.getByTestId('bus-gate-status')).toContainText('接続中');
  await canRow.getByTestId('bus-gate-mode-rx-cut').click();
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('RX遮断 (TX維持)');
  expect(mock.writeBodies[0]).toMatchObject({
    run_id: 'run-1',
    writes: {
      Engine: { 'ecu.bus.CAN1.connected': true, 'ecu.bus.CAN1.tx': true, 'ecu.bus.CAN1.rx': false },
    },
  });

  if (SHOTS_DIR) {
    await page.screenshot({ path: join(SHOTS_DIR, 'bus-gates-panel.png'), fullPage: false });
  }

  mock.setValues({ 'ecu.connected': false, 'ecu.bus.LIN1.connected': true }, 160);
  await expect(canRow.getByTestId('bus-gate-status')).toContainText('ECU全体断中');
  await expect(linRow.getByTestId('bus-gate-status')).toContainText('ECU全体断中');

  await page.getByTestId('view-mode-workbench').click();
  await page.getByTestId('variables-filter').fill('LIN1 rx');
  await expect(linRow).toBeVisible();
  await expect(canRow).toHaveCount(0);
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
  mock.releaseHeldWrite();
  await heldWriteRes;
});

test('timeline fault bar navigates to /can with Tap asymmetry banner inside/outside fault window', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const doc = makeFaultTimelineDoc();

  await page.route('**/api/timeline/fault-tl', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(doc) }),
  );
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((msg) => {
      if ((JSON.parse(String(msg)) as { type?: string }).type === 'auth') {
        ws.send(
          JSON.stringify({
            type: 'hello',
            stream_seq: 1,
            vehicle_sil_gui: 7,
            features: ['sample-provenance-v1'],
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
                failed_step: 1,
                steps: [
                  {
                    index: 1,
                    kind: 'expect',
                    status: 'failed',
                    text: 'expect Brake.brake.rx_ok eq true',
                  },
                ],
              },
              variables: {
                state: 'ended',
                reason: null,
                initial: { state: 'ready' },
                peers: [],
                peers_omitted: 0,
                variables_omitted: 0,
                operations: [],
                operations_from_seq: 0,
                operations_open_omitted: 0,
              },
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
  const faultBars = timeline.locator('.fault-bar');
  await expect(faultBars).toHaveCount(2);

  // Clicking first fault bar jumps to /can?timeline=api/timeline/fault-tl&at=100 with Tap asymmetry banner
  await faultBars.first().click();
  await expect(page).toHaveURL(/\/can\?timeline=api%2Ftimeline%2Ffault-tl&at=100/);
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'true');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toContainText('Bus Observer View');

  // Frame at 50 ms (outside all fault windows) hides banner; 260 ms (tx fault) shows banner without Tap asymmetry; chip restores it
  await page.getByTestId('can-row').nth(0).click();
  await expect(page.getByTestId('can-fault-banner')).toHaveCount(0);
  await page.getByTestId('can-row').nth(2).click();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'false');
  await expect(page.getByTestId('can-tap-asymmetry-warning')).toHaveCount(0);
  await page.getByTestId('can-fault-chip').first().click();
  await expect(page.getByTestId('can-fault-banner')).toHaveAttribute('data-tap-asymmetry', 'true');
});
