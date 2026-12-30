// Permanent PR6 public API, ownership, teardown, and cross-entrypoint acceptance tests.
import * as rootEntry from './index';
import * as lowEntry from './low';
import * as uiEntry from './ui';
import * as canEntry from './can-public';
import * as protocolEntry from './protocol-public';
import { createPanelVariableHandle } from './panel';
import { BATCH_MS } from './connection';
import {
  HttpError,
  WriteError,
  createClient,
  createFrontWithTransport,
  fetchTransport,
  getLowClient,
  type HttpOutcome,
} from './low';
import {
  ActionError,
  connect,
  createFront,
  until,
  watch,
  type ConnectOptions,
  type Front,
} from './index';
import { createWaveforms } from './ui';
import { createCanQueryController, decodeCanBatch, exportCan } from './can-public';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { buildProtocolExample } from './testing/protocol-fixtures';
import {
  ANSWER_MS,
  alreadyRunning,
  defaultRuntime,
  helloMsg,
  launcherAllowed,
  notRunning,
  ok,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';

import { makeOperationMsg, makeVarDef, makeVariablesSummary } from './testing/variables-harness';

function makeVariablesPayload(
  runId: string,
  peers: { name: string; connected?: boolean; vars: string[] }[],
) {
  return {
    type: 'variables',
    run_id: runId,
    variables: makeVariablesSummary(
      peers.map((p) => ({
        name: p.name,
        connected: p.connected ?? true,
        variables: p.vars.map((name) => makeVarDef(name, { min: 0, max: 100, step: 1 })),
      })),
    ),
  };
}

function timeDecision(command: 'pause' | 'step' | 'resume', epoch: number, atMs?: number) {
  return {
    run_id: '1',
    command: { command },
    decision: {
      accepted: true,
      command,
      id: 1,
      seq: 60,
      reason: null,
      message: null,
      time_epoch: epoch,
      ...(atMs === undefined ? {} : { at_ms: atMs }),
    },
  };
}

function pausedWithTime(rev: number, ms: number, epoch = rev) {
  return stateEvent(
    rev,
    {
      paused: true,
      paused_at_ms: ms,
      paused_at_ns: ms * 1_000_000,
      time_epoch: epoch,
    },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
  );
}

describe('PR6 public API surface, ownership, and entrypoints', () => {
  const { app, event, open, running } = useFrontHarness();

  it('exposes strictly 5 runtime values on root, removes Front.low, shares ActionError, and hides createFrontFromClient', () => {
    expect(Object.keys(rootEntry).sort()).toEqual([
      'ActionError',
      'connect',
      'createFront',
      'until',
      'watch',
    ]);
    expect(rootEntry.ActionError).toBe(lowEntry.ActionError);
    expect('createFrontFromClient' in rootEntry).toBe(false);
    expect('createFrontFromClient' in lowEntry).toBe(false);
    expect('PROTOCOL_VERSION' in protocolEntry).toBe(true);
    expect('Unreadable' in protocolEntry).toBe(false);
    expect('CONTROL_EVENT' in protocolEntry).toBe(false);
    expect('createWaveforms' in uiEntry).toBe(true);
    expect('createCanQueryController' in canEntry).toBe(true);
    expect('exportCan' in canEntry).toBe(true);
    expect('decodeCanBatch' in canEntry).toBe(true);
  });

  it('rejects http and socket options on all root connect() overloads and createFront() before transport', async () => {
    let httpCalls = 0;
    let socketCalls = 0;
    const spyHttp = () => {
      httpCalls += 1;
    };
    const spySocket = () => {
      socketCalls += 1;
      return { send: () => undefined, close: () => undefined };
    };

    expect(() =>
      createFront({ baseUrl: 'http://127.0.0.1:8765/', http: spyHttp } as unknown as Parameters<
        typeof createFront
      >[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));

    expect(() =>
      createFront({ socket: spySocket } as unknown as Parameters<typeof createFront>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));

    await expect(
      connect({ baseUrl: 'http://127.0.0.1:8765/', http: spyHttp } as unknown as Parameters<
        typeof connect
      >[0]),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

    await expect(
      connect({ baseUrl: 'http://127.0.0.1:8765/', socket: spySocket } as unknown as Parameters<
        typeof connect
      >[0]),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

    await expect(
      connect('http://127.0.0.1:8765/', { http: spyHttp } as unknown as Omit<
        ConnectOptions,
        'baseUrl'
      >),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

    await expect(
      connect('http://127.0.0.1:8765/', { socket: spySocket } as unknown as Omit<
        ConnectOptions,
        'baseUrl'
      >),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

    await expect(
      connect({ waitForSync: true, http: spyHttp } as unknown as Parameters<typeof connect>[0]),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

    expect(httpCalls).toBe(0);
    expect(socketCalls).toBe(0);
  });

  it('getLowClient returns the owned GuiClient synchronously, removes Front.low, and rejects unrelated objects', () => {
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
    });
    try {
      expect('low' in front).toBe(false);
      expect((front as unknown as Record<string, unknown>)['low']).toBeUndefined();

      const low = getLowClient(front);
      expect(low).toBeDefined();
      expect(getLowClient(front)).toBe(low);
      expect(front.can.get()).toBe(front.can.state());
      expect(front.can.get()).toBe(low.can.state());

      for (const bogus of [null, undefined, 42, 'front', {}, { low }]) {
        expect(() => getLowClient(bogus as unknown as Front)).toThrow(ActionError);
        try {
          getLowClient(bogus as unknown as Front);
        } catch (err) {
          expect(err).toBeInstanceOf(ActionError);
          expect(err).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        }
      }
    } finally {
      front.close();
    }
  });

  it('(a) executes full root-only custom screen flow: start -> write -> pause -> double-edit -> ManualInputs.step -> resume -> stop -> ended -> restart with distinct target, stale refusal, partial/unknown suppression, and stepAndRead', async () => {
    const rig = await open();
    const { front, http, deliver } = rig;

    await deliver(
      helloMsg({
        session: null,
        allowed: serverAllowed(1, startOk, notRunning, notRunning),
      }),
      { type: 'synced', run_id: null, last_seq: null },
    );

    // 1. Fresh start
    const startP = front.run.start({}, { file: 'sim.yaml', waitUntil: 'ready' });
    await rig.turn();
    const runReq = http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ if_current: { instance: 'x', run_id: null } });
    runReq.flush({ instance: 'x', run_id: '1' });
    await deliver(
      {
        type: 'session',
        session: summary({ id: '1', file: 'sim.yaml' }, '1'),
      },
      { type: 'allowed', allowed: serverAllowed(2, alreadyRunning, ok, ok) },
      event(stateEvent(1, { time_epoch: 1 }), '1'),
      makeVariablesPayload('1', [{ name: 'Engine', vars: ['throttle', 'rpm'] }]),
    );
    const run1 = await startP;
    expect(run1.target).toEqual({ instance: 'x', run_id: '1' });

    // 2. Ordinary write while running
    const writeP = front.variable('Engine.throttle').write(30);
    await rig.turn();
    const wReq = http.expectOne('api/write');
    expect(wReq.request.body).toMatchObject({
      writes: { Engine: { throttle: 30 } },
    });
    wReq.flush({ run_id: '1', operation: 1, all_queued: true });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 100 }, '1', 'Engine'));
    const written = await writeP;
    expect(written.value).toBe(30);

    // 3. Pause
    const pauseP = front.time.pause();
    await rig.turn();
    const pauseReq = http.expectOne('api/time');
    expect(pauseReq.request.body).toMatchObject({ command: 'pause', run_id: '1', instance: 'x' });
    pauseReq.flush(timeDecision('pause', 2, 100));
    await deliver(event(pausedWithTime(2, 100, 2), '1'));
    await pauseP;
    expect(front.status.get().run).toBe('paused');

    // 4. Edit same variable twice in ManualInputs -> Step sends ONLY final value (80)
    const manual = front.createManualInputs();
    expect(manual.write('Engine.throttle', 55)).toBe(true);
    expect(manual.pending('Engine.throttle')).toBe(55);
    expect(manual.write('Engine.throttle', 80)).toBe(true);
    expect(manual.pending('Engine.throttle')).toBe(80);
    expect(http.requests).toHaveLength(0);

    const stepP = manual.step(50);
    await rig.turn();
    const batchReq = http.expectOne('api/write');
    expect(batchReq.request.body).toMatchObject({
      writes: { Engine: { throttle: 80 } },
    });
    // No time request before write admission returns!
    expect(http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);
    batchReq.flush({ run_id: '1', operation: 2, all_queued: true });
    await rig.turn();
    const stepReq = http.expectOne('api/time');
    expect(stepReq.request.body).toMatchObject({
      command: 'step',
      ms: 50,
      run_id: '1',
      instance: 'x',
    });
    stepReq.flush(timeDecision('step', 3, 150));
    await deliver(event(pausedWithTime(3, 150, 3), '1'));
    const stepWindow = await stepP;
    expect(stepWindow.from_ms).toBe(100);
    expect(stepWindow.to_ms).toBe(150);
    expect(stepWindow.delta_ms).toBe(50);
    expect(manual.pending('Engine.throttle')).toBeNull();

    // 5. Partial / unknown write admission suppresses time advancement while keeping next valid operation working
    expect(manual.write('Engine.throttle', 90)).toBe(true);
    const failedStepP = manual.step(50).catch((e: unknown) => e);
    await rig.turn();
    const failWriteReq = http.expectOne('api/write');
    // Server reports all_queued: false (partial / unconfirmed)
    failWriteReq.flush({ run_id: '1', operation: 3, all_queued: false });
    const failedStepErr = await failedStepP;
    expect(failedStepErr).toBeInstanceOf(ActionError);
    expect(failedStepErr).toMatchObject({ outcome: 'unknown' });
    // Time was NEVER sent!
    expect(http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);
    // Pending edit was consumed (never auto-retried) and next valid operation works cleanly
    expect(manual.pending('Engine.throttle')).toBeNull();

    // 6. Exact interval verification via run.stepAndRead
    const srP = run1.stepAndRead({
      stepMs: 25,
      read: { rpm: 'Engine.rpm' },
    });
    await rig.turn();
    const srReq = http.expectOne('api/runs/1/step-and-read');
    srReq.flush({
      status: 'ok',
      instance: 'x',
      run_id: '1',
      time_epoch: 4,
      all_writes_applied: true,
      time: {
        from_ms: 150,
        to_ms: 175,
        delta_ms: 25,
        from_ns: 150_000_000,
        to_ns: 175_000_000,
        initial_hold: false,
      },
      writes: {},
      staged_writes: null,
      operation: null,
      readings: {
        rpm: {
          status: 'observed',
          peer: 'Engine',
          name: 'rpm',
          value: 2400,
          changed: true,
          availability: 'active',
          sample_ms: 175,
          sample_ns: 175_000_000,
          sample_seq: 10,
          sample_updated: true,
          virtual_time: true,
          step_ns: 10_000_000,
          step_ms: 10,
          sample_period_ns: 10_000_000,
          sample_period_ms: 10,
        },
      },
      error: null,
    });
    const srRes = await srP;
    expect(srRes.status).toBe('ok');
    expect(srRes.time.from_ms).toBe(150);
    expect(srRes.time.to_ms).toBe(175);
    expect(srRes.readings.rpm).toMatchObject({ status: 'observed', value: 2400 });

    // Capture a stale pin from Run 1 before resuming and stopping
    const stalePin = manual.capture();

    // 7. Resume via ManualInputs
    const resumeP = manual.resume();
    await rig.turn();
    const resumeReq = http.expectOne('api/time');
    expect(resumeReq.request.body).toMatchObject({ command: 'resume', run_id: '1', instance: 'x' });
    resumeReq.flush(timeDecision('resume', 4));
    await deliver(event(stateEvent(4, { time_epoch: 4 }), '1'));
    await resumeP;
    expect(front.status.get().run).toBe('running');

    // 8. Stop Run 1 and confirm ended
    const stopP = run1.stop();
    await rig.turn();
    http.expectOne('api/stop-session').flush({ instance: 'x', run_id: '1' });
    await stopP;
    await deliver({
      type: 'session',
      session: summary(
        {
          id: '1',
          state: 'ended',
          phase: 'ended',
          launcher: {
            pid: 1,
            running: false,
            mode: 'cold',
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          result: {
            ok: true,
            end: 'stopped',
            result: 'stopped',
            message: 'stopped by operator',
            scenario: null,
          },
          allowed: serverAllowed(5, startOk, notRunning, notRunning),
        },
        '1',
      ),
    });
    const endedStatus = await until(front.status, (s) => s.run === 'ended');
    expect(endedStatus.result?.ok).toBe(true);

    // 9. Restart new Run 2 with distinct target; old run1 handle and stale pin are refused with 0 HTTP
    const start2P = front.run.start({}, { file: 'sim.yaml', waitUntil: 'accepted' });
    await rig.turn();
    http.expectOne('api/run').flush({ instance: 'x', run_id: '2' });
    await deliver({
      type: 'session',
      session: summary({ id: '2', launcher_state: stateEvent(1) }, '2'),
    });
    const run2 = await start2P;
    expect(run2.target).toEqual({ instance: 'x', run_id: '2' });
    expect(run2.target.run_id).not.toBe(run1.target.run_id);

    const beforeHttpCount = http.requests.length;
    await expect(run1.time.pause()).rejects.toMatchObject({
      code: 'session-changed',
      outcome: 'refused',
    });
    await expect(run1.variable('Engine.throttle').enqueue(10)).rejects.toMatchObject({
      code: 'session-changed',
      outcome: 'refused',
    });
    await expect(manual.step(50, stalePin)).rejects.toMatchObject({
      code: 'session-changed',
      outcome: 'refused',
    });
    expect(http.requests.length).toBe(beforeHttpCount);
    manual.close();
  });

  it('(b) keeps independent ManualInputs scopes isolated on the same Front while shared ManualInputs batch together', async () => {
    const rig = await running(pausedWithTime(2, 200, 2));
    await rig.deliver(
      makeVariablesPayload('1', [
        { name: 'Engine', vars: ['throttle', 'torque'] },
        { name: 'Brake', vars: ['pressure'] },
      ]),
    );

    const screenA = rig.front.createManualInputs();
    const screenB = rig.front.createManualInputs();

    // Shared controls in screenA edit two variables together; independent screenB edits Brake.pressure
    expect(screenA.write('Engine.throttle', 70)).toBe(true);
    expect(screenA.write('Engine.torque', 45)).toBe(true);
    expect(screenB.write('Brake.pressure', 25)).toBe(true);

    // Separate scopes never leak pending edits
    expect(screenA.pending('Brake.pressure')).toBeNull();
    expect(screenB.pending('Engine.throttle')).toBeNull();

    // Disposing screenB leaves screenA working cleanly and never sends Brake.pressure
    screenB.close();
    expect(screenB.pending('Brake.pressure')).toBeNull();

    const stepP = screenA.step(20);
    await rig.turn();
    const wReq = rig.http.expectOne('api/write');
    expect(wReq.request.body).toMatchObject({
      writes: { Engine: { throttle: 70, torque: 45 } },
    });
    expect(
      (wReq.request.body as { writes: Record<string, unknown> }).writes['Brake'],
    ).toBeUndefined();
    wReq.flush({ run_id: '1', operation: 1, all_queued: true });
    await rig.turn();
    const stepReq = rig.http.expectOne('api/time');
    expect(stepReq.request.body).toMatchObject({
      command: 'step',
      ms: 20,
      run_id: '1',
      instance: 'x',
    });
    stepReq.flush(timeDecision('step', 3, 220));
    await rig.deliver(event(pausedWithTime(3, 220, 3), '1'));
    const win = await stepP;
    expect(win.to_ms).toBe(220);
    screenA.close();
  });

  it('(c) shares one Front across /ui and /can, preserves ActionError vs raw HttpError separation, continues after disposing extensions, and enforces total post-close/Abort silence while keeping standalone createClient reconnectable and #822 no-resend', async () => {
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const ownerAc = new AbortController();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      signal: ownerAc.signal,
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: ANSWER_MS,
    });
    http.expectOne('api/app').flush(app());
    await vi.advanceTimersByTimeAsync(0);
    const socket = fake.last();
    socket.open();
    socket.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ id: '1', launcher_state: stateEvent(1) }, '1'),
        allowed: serverAllowed(1, alreadyRunning, ok, ok),
      }),
    );
    socket.send({
      ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
      stream_seq: 2,
    });
    socket.send({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: null });
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    // 1. Attach /ui waveforms and /can query controller + decodeCanBatch + exportCan on the same Front
    const waveforms = createWaveforms(front, { periodMs: 100 });
    waveforms.setSignals(['Engine.rpm']);

    const canCtrl = createCanQueryController(front);
    canCtrl.setRun('1');
    const summaryP = canCtrl.refreshSummary();
    http.expectOne('api/runs/1/can/summary').flush({
      format: 2,
      retention: {
        available: true,
        recording: true,
        closed: false,
        clean_close: false,
        max_bytes: 1024,
        retained_bytes: 128,
        chunk_count: 1,
        total_frames: 5,
        retained_frames: 5,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 5,
        oldest_at_ns: 0n,
        latest_at_ns: 5_000_000n,
        oldest_ms: 0,
        latest_ms: 5,
      },
      networks: [],
    });
    expect((await summaryP)?.retention.total_frames).toBe(5);

    // /can exportCan & decodeCanBatch convert failures to ActionError, while ./low keeps raw HttpError
    const exportErrP = exportCan(front, '1', { format: 'asc' }).catch((e: unknown) => e);
    http
      .expectOne('api/runs/1/can/exports')
      .flush(
        { error: { code: 'not-found', message: 'run not recorded' } },
        { status: 404, statusText: 'Not Found' },
      );
    const exportErr = await exportErrP;
    expect(exportErr).toBeInstanceOf(ActionError);
    expect(exportErr).toMatchObject({ code: 'not-found', outcome: 'refused' });

    const low = getLowClient(front);
    const lowExportErrP = low.createCanExport('1', { format: 'asc' }).catch((e: unknown) => e);
    http
      .expectOne('api/runs/1/can/exports')
      .flush(
        { error: { code: 'not-found', message: 'run not recorded' } },
        { status: 404, statusText: 'Not Found' },
      );
    const lowExportErr = await lowExportErrP;
    expect(lowExportErr).toBeInstanceOf(HttpError);
    expect(lowExportErr).not.toBeInstanceOf(ActionError);

    const decodeErrP = decodeCanBatch(front, { items: [] }).catch((e: unknown) => e);
    http
      .expectOne('api/can-codecs/decode-batch')
      .flush(
        { error: { code: 'unavailable', message: 'codec unavailable' } },
        { status: 503, statusText: 'Unavailable' },
      );
    expect(await decodeErrP).toBeInstanceOf(ActionError);

    // 2. Dispose both /ui and /can extensions -> Front keeps working normally
    waveforms.close();
    canCtrl.dispose();

    const cfgP = front.configs();
    http
      .expectOne('api/configs')
      .flush({ files: [{ path: 'sim.yaml', simulation: true }], truncated: false });
    expect((await cfgP).files).toHaveLength(1);

    // 3. #822: Unknown-outcome start never auto-resends
    const front822 = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:2/',
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: ANSWER_MS,
    });
    http.expectOne('api/app').flush(app());
    await vi.advanceTimersByTimeAsync(0);
    const sock822 = fake.last();
    sock822.open();
    sock822.send(helloMsg({ stream_seq: 1, session: null, allowed: serverAllowed(1, startOk) }));
    sock822.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    const startUnknownP = front822.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const runAttempt = http.expectOne('api/run');
    runAttempt.flush(
      {
        error: {
          code: 'command-timeout',
          message: 'run_start timed out',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    const startUnknownErr = await startUnknownP;
    expect(startUnknownErr).toBeInstanceOf(ActionError);
    expect(startUnknownErr).toMatchObject({ code: 'command-timeout', outcome: 'unknown' });
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    expect(http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
    front822.close();

    // 4. Unified close teardown via owner AbortSignal (plus idempotent front.close()):
    //    ZERO new HTTP requests, ZERO WS reconnects/sends, and ZERO new subscriptions on Front AND borrowed low!
    const socketsBeforeClose = fake.sockets.length;
    const sentBeforeClose = socket.sent.length;
    ownerAc.abort();
    front.close(); // idempotent second call
    expect(socket.closedByClient).toBe(true);

    // Every factory rejects synchronously before transport
    expect(() => front.createManualInputs()).toThrow(
      expect.objectContaining({ code: 'closed', outcome: 'refused' }),
    );
    expect(() => front.createLaunchDraft()).toThrow(
      expect.objectContaining({ code: 'closed', outcome: 'refused' }),
    );
    expect(() => front.createSpeedPreference()).toThrow(
      expect.objectContaining({ code: 'closed', outcome: 'refused' }),
    );
    expect(() => front.createRunInputLifetime()).toThrow(
      expect.objectContaining({ code: 'closed', outcome: 'refused' }),
    );

    // Every Front async path rejects with closed/refused and emits 0 HTTP requests
    await expect(front.saveScenario({ file: 'a.yaml', text: 'x: 1' })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(
      front.saveConfig({ file: 'sim.yaml', text: '', stamp: null }),
    ).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.readConfig({ file: 'sim.yaml' })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(front.configs()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.canMonitor.status()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(
      front.canMonitor.start({ registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] }),
    ).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.canMonitor.ready()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(front.canMonitor.stop()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(exportCan(front, '1', { format: 'asc' })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(decodeCanBatch(front, { items: [] })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(front.run.start()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.run.stop()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.time.pause()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(front.variable('Engine.rpm').enqueue(5)).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(front.enqueueVariables({ 'Engine.rpm': 5 })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });

    // Borrowed getLowClient(front) is ALSO permanently sealed (0 reconnects, 0 HTTP sends, 0 subscriptions)
    const borrowedLow = getLowClient(front);
    expect(borrowedLow).toBe(low);
    borrowedLow.connect();
    expect(fake.sockets.length).toBe(socketsBeforeClose);
    await expect(borrowedLow.saveScenario({ file: 'a.yaml', text: 'x: 1' })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(
      borrowedLow.saveConfig({ file: 'sim.yaml', text: '', stamp: null }),
    ).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(
      borrowedLow.startCanMonitor({ registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] }),
    ).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    await expect(borrowedLow.stopCanMonitor()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(borrowedLow.createCanExport('1', { format: 'asc' })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(borrowedLow.decodeCanBatch({ items: [] })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    await expect(borrowedLow.run.start({ file: 'sim.yaml', disable: [] })).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    expect(borrowedLow.time.pause()).toEqual({ sent: false, reason: 'no-session' });
    await expect(borrowedLow.variables.enqueue({ Engine: { rpm: 5 } })).rejects.toBeInstanceOf(
      WriteError,
    );

    // New subscriptions on Front and borrowed low are no-ops (even with immediate: true) and open 0 watches
    let subCalls = 0;
    const onEmit = () => {
      subCalls += 1;
    };
    watch(front.status, onEmit); // watch invokes listener once with get(), subscribe attaches 0 listeners
    expect(subCalls).toBe(1);
    subCalls = 0;
    front.status.subscribe(onEmit, { immediate: true });
    front.clock.subscribe(onEmit, { immediate: true });
    front.timelines.subscribe(onEmit, { immediate: true });
    front.runtime.subscribe(onEmit, { immediate: true });
    front.can.subscribe(onEmit, { immediate: true });
    front.variable('Engine.rpm').subscribe(onEmit, { immediate: true });
    borrowedLow.connection.state.subscribe(onEmit, { immediate: true });
    borrowedLow.session.session.subscribe(onEmit, { immediate: true });
    borrowedLow.variables.state.subscribe(onEmit, { immediate: true });
    const closedCanWatch = borrowedLow.can.watch();
    const closedVarWatch = borrowedLow.variables.watch([{ peer: 'Engine', name: 'rpm' }]);
    closedCanWatch();
    closedVarWatch.close();
    expect(subCalls).toBe(0);
    expect(http.requests).toHaveLength(0);
    expect(fake.sockets.length).toBe(socketsBeforeClose);
    expect(socket.sent.length).toBe(sentBeforeClose);

    // 5. Standalone createClient() from ./low retains manual connect/close/reconnect contract
    const standalone = createClient({
      baseUrl: 'http://127.0.0.1:3/',
      http: http.transport,
      socket: fake.factory,
    });
    standalone.connect();
    expect(fake.sockets.length).toBe(socketsBeforeClose + 1);
    standalone.close();
    standalone.connect();
    expect(fake.sockets.length).toBe(socketsBeforeClose + 2);
    standalone.close();
  });

  it('panel createPanelVariableHandle works with a cross-build borrowed Front without shared WeakMap or instanceof', () => {
    const view = {
      info: {
        name: 'mode',
        type: 'enum' as const,
        role: 'input' as const,
        writable: true,
        builtin: false,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        enum: [
          { name: 'OFF', value: 0 },
          { name: 'ON', value: 1 },
        ],
      },
      value: 1,
      current_value: 1,
      display_value: 1,
      pending_value: null,
      text: 'ON',
      unit: '',
      min: null,
      max: null,
      step: null,
      sample_ms: 10,
      sample_ns: 10_000_000n,
      sample_seq: 1n,
      peer_connected: true,
      stale: false,
      note: null,
      availability: 'active' as const,
      can_write: true,
      why: null,
      writing: false,
      problem: null,
      condition: {
        kind: 'live' as const,
        reading: { value: 1, sampleMs: 10, simMs: 10, paused: false },
      },
      block: null,
      write_phase: 'idle' as const,
      write_status: { kind: 'idle' as const },
    };
    const writeLatest = vi.fn();
    // Plain duck-typed Front object from another module graph (not registered in frontLowBindings)
    const foreignFront = {
      variable: () => ({
        get: () => view,
        subscribe: () => () => undefined,
        writeLatest,
        enqueue: vi.fn(),
        write: vi.fn(),
        bindRange: vi.fn(() => () => undefined),
      }),
    } as unknown as Front;

    const handle = createPanelVariableHandle(foreignFront, 'Engine.mode');
    const snap = handle.get();
    expect(snap.enum_label).toBe('ON');
    expect(snap.display_enum_label).toBe('ON');
    handle.writeLatest(0);
    expect(writeLatest).toHaveBeenCalledWith(0, undefined);
  });

  it('rejects prototype, non-enumerable, and Proxy http/socket fields on connect(url, extraOptions) with zero transport calls', async () => {
    let fetchCalls = 0;
    let wsCalls = 0;
    let httpCalls = 0;
    let socketCalls = 0;
    const spyHttp = () => {
      httpCalls += 1;
    };
    const spySocket = () => {
      socketCalls += 1;
      return { send: () => undefined, close: () => undefined };
    };

    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.reject(new Error('unexpected global fetch'));
    }) as unknown as typeof globalThis.fetch;
    globalThis.WebSocket = class UnexpectedWebSocket {
      constructor() {
        wsCalls += 1;
        throw new Error('unexpected global WebSocket');
      }
    } as unknown as typeof globalThis.WebSocket;

    try {
      const nonEnumHttp: Record<string, unknown> = {};
      Object.defineProperty(nonEnumHttp, 'http', { value: spyHttp, enumerable: false });
      const nonEnumSocket: Record<string, unknown> = {};
      Object.defineProperty(nonEnumSocket, 'socket', { value: spySocket, enumerable: false });

      const proxyHttp = new Proxy<Record<string, unknown>>(
        {},
        {
          has: (target, prop) => prop === 'http' || prop in target,
          get: (target, prop) => (prop === 'http' ? spyHttp : target[prop as string]),
        },
      );
      const proxySocket = new Proxy<Record<string, unknown>>(
        {},
        {
          has: (target, prop) => prop === 'socket' || prop in target,
          get: (target, prop) => (prop === 'socket' ? spySocket : target[prop as string]),
        },
      );

      const cases: unknown[] = [
        Object.create({ http: spyHttp }),
        Object.create({ socket: spySocket }),
        nonEnumHttp,
        nonEnumSocket,
        proxyHttp,
        proxySocket,
      ];

      for (const extra of cases) {
        const err = await connect(
          'http://127.0.0.1:8765/',
          extra as unknown as Omit<ConnectOptions, 'baseUrl'>,
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      }

      // Adjacent overloads also reject prototype transport fields before any transport starts
      const protoOpts = Object.create({ http: spyHttp, baseUrl: 'http://127.0.0.1:8765/' });
      await expect(
        connect(protoOpts as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      expect(() => createFront(protoOpts as unknown as Parameters<typeof createFront>[0])).toThrow(
        expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }),
      );

      expect(fetchCalls).toBe(0);
      expect(wsCalls).toBe(0);
      expect(httpCalls).toBe(0);
      expect(socketCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('rejects mid-flight canMonitor.start({ waitReady: true }) immediately on close/owner-abort with outcome unknown, zero post-close HTTP, and zero lingering timers', async () => {
    const makeMonitorCan = (state: 'waiting' | 'recording') => ({
      state,
      reason: null,
      networks: ['CAN1'],
      total_frames: 0,
      kept_frames: 0,
      oldest_seq: null,
      latest_seq: 0,
      dropped: {
        total: 0,
        queue: 0,
        stream: 0,
        untimed: 0,
        buffer: 0,
        by_network: {},
      },
    });

    const runMidFlightCase = async (
      mode: 'front-close' | 'owner-abort',
      readyTimeoutMs: number,
    ) => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const ownerAc = new AbortController();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        autoConnect: false,
        signal: ownerAc.signal,
        http: http.transport,
        socket: fake.factory,
      });
      const low = getLowClient(front);

      const startP = front.canMonitor
        .start(
          { registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] },
          { waitReady: true, readyTimeoutMs },
        )
        .catch((e: unknown) => e);
      const postReq = http.expectOne('api/can-monitor');

      // Seal client while POST api/can-monitor is in flight
      if (mode === 'front-close') {
        front.close();
      } else {
        ownerAc.abort();
      }

      // Server responds with 'connecting' after client was already sealed
      postReq.flush({
        instance: 'x',
        monitor: {
          id: 'mon-1',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'connecting',
          error: null,
          can: makeMonitorCan('waiting'),
        },
      });

      // Rejects immediately without advancing timers (no 50ms poll timer, no timeoutTimer race)
      const err = await startP;
      expect(err).toBeInstanceOf(ActionError);
      expect(err).toMatchObject({
        code: 'closed',
        outcome: 'unknown',
        message: 'client closed while waiting for CAN monitor readiness',
      });
      expect(vi.getTimerCount()).toBe(0);

      // Advance well past poll and timeout horizons: 0 post-close HTTP requests, 0 WS opens
      await vi.advanceTimersByTimeAsync(Math.max(readyTimeoutMs, 60_000));
      expect(http.requests).toHaveLength(0);
      expect(fake.sockets).toHaveLength(0);

      // Adjacent pre-send waitCanMonitorReady on sealed client retains outcome: 'refused'
      await expect(low.waitCanMonitorReady({ timeoutMs: 5000 })).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });
      expect(vi.getTimerCount()).toBe(0);
    };

    await runMidFlightCase('front-close', 5000);
    await runMidFlightCase('front-close', 15);
    await runMidFlightCase('owner-abort', 5000);
    await runMidFlightCase('owner-abort', 15);

    // Legitimate non-closed start({ waitReady: true }) still resolves when monitor reaches recording
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
    });
    try {
      const okP = front.canMonitor.start(
        { registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] },
        { waitReady: true, readyTimeoutMs: 5000 },
      );
      http.expectOne('api/can-monitor').flush({
        instance: 'x',
        monitor: {
          id: 'mon-ok',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'recording',
          error: null,
          can: makeMonitorCan('recording'),
        },
      });
      const okResp = await okP;
      expect(okResp.monitor?.id).toBe('mon-ok');
      expect(okResp.monitor?.state).toBe('recording');
    } finally {
      front.close();
    }
  });

  it('seals owned client before teardown notifications so controls subscribers cannot dispatch new POSTs during close or owner abort', async () => {
    for (const via of ['close', 'abort'] as const) {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const ac = new AbortController();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        signal: ac.signal,
        batchMs: 0,
        http: http.transport,
        socket: fake.factory,
      });
      const low = getLowClient(front);
      http.expectOne('api/app').flush(app());
      const ws = fake.last();
      ws.open();
      ws.send(helloMsg({ stream_seq: 1, session: null, allowed: serverAllowed(1, startOk) }));
      ws.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(front.status.get().link).toBe('online');
      expect(front.controls.get().start.ok).toBe(true);

      const startP = front.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
      expect(http.requests.at(-1)?.request.path).toBe('api/run');
      expect(front.controls.get().start.ok).toBe(false);

      const reqCountBeforeClose = http.requests.length;
      const wsCountBeforeClose = fake.sockets.length;
      const reentrantResults: Promise<unknown>[] = [];
      let timePauseResult: ReturnType<typeof low.time.pause> | undefined;
      const stop = front.controls.subscribe((c) => {
        if (!c.start.ok) return;
        reentrantResults.push(
          low
            .saveScenario({
              file: 'scenarios/saved.yaml',
              text: 'vehicle_sil_scenario: 2\nsteps: []\n',
              overwrite: true,
            })
            .catch((e: unknown) => e),
          low.saveConfig({ file: 'sim.yaml', text: '', stamp: null }).catch((e: unknown) => e),
          low
            .startCanMonitor({ registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] })
            .catch((e: unknown) => e),
          low.stopCanMonitor().catch((e: unknown) => e),
          low.createCanExport('1', { format: 'asc' }).catch((e: unknown) => e),
          low.decodeCanBatch({ items: [] }).catch((e: unknown) => e),
          low.run.start({ file: 'sim.yaml', disable: [] }).catch((e: unknown) => e),
          low.variables.enqueue({ Engine: { rpm: 10 } }).catch((e: unknown) => e),
        );
        timePauseResult = low.time.pause();
        low.connect();
      });

      if (via === 'abort') ac.abort();
      else front.close();
      stop();

      const startErr = await startP;
      expect(startErr).toBeInstanceOf(ActionError);
      expect(startErr).toMatchObject({ code: 'closed', outcome: 'unknown' });

      expect(reentrantResults.length).toBeGreaterThan(0);
      const settled = await Promise.all(reentrantResults);
      for (const err of settled.slice(0, -1)) {
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({ code: 'closed', outcome: 'refused' });
      }
      expect(settled.at(-1)).toBeInstanceOf(WriteError);
      expect(timePauseResult).toEqual({ sent: false, reason: 'no-session' });
      expect(http.requests.slice(reqCountBeforeClose)).toEqual([]);
      expect(fake.sockets.length).toBe(wsCountBeforeClose);
    }
  });

  it('re-checks owner seal after token() callback before default fetch, returning closed/refused on unsent and preserving unknown once dispatched', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    try {
      const invokeCases: readonly {
        readonly name: string;
        readonly path: string;
        readonly body: unknown;
        readonly run: (f: Front) => Promise<unknown>;
      }[] = [
        {
          name: 'saveScenario',
          path: '/api/scenario',
          body: { file: 'scenarios/saved.yaml', stamp: 'a'.repeat(64) },
          run: (f) =>
            f.saveScenario({
              file: 'scenarios/saved.yaml',
              text: 'vehicle_sil_scenario: 2\nsteps: []\n',
              overwrite: true,
            }),
        },
        {
          name: 'saveConfig',
          path: '/api/config',
          body: { file: 'sim.yaml', stamp: 'b'.repeat(64) },
          run: (f) => f.saveConfig({ file: 'sim.yaml', text: 'x: 1\n', stamp: null }),
        },
        {
          name: 'canMonitor.start',
          path: '/api/can-monitor',
          body: { instance: 'x', monitor: null },
          run: (f) =>
            f.canMonitor.start({ registry_uri: 'silkit://127.0.0.1:8500', networks: ['CAN1'] }),
        },
        {
          name: 'canMonitor.stop',
          path: '/api/can-monitor/stop',
          body: { instance: 'x', monitor: null },
          run: (f) => f.canMonitor.stop(),
        },
        {
          name: 'exportCan',
          path: '/api/runs/1/can/exports',
          body: {
            instance: 'x',
            run_id: '1',
            export_id: 'exp-1',
            filename: 'run-1.asc',
            size_bytes: 128,
            api_download_path: 'api/runs/1/can/exports/exp-1',
            download_url: 'can-exports/ticket/run-1.asc',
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
              on_unsupported: 'error',
            },
            report: {
              format: 'asc',
              execution: {
                complete: true,
                matched_frames: 0,
                written_frames: 0,
                skipped_frames: 0,
                first_seq: null,
                last_seq: null,
                first_at_ns: null,
                last_at_ns: null,
              },
              source_gaps: {
                may_have_gaps: false,
                clean_close: true,
                requested_evicted: false,
                matching_networks_have_untimed_drops: false,
                matching_networks_untimed_dropped: 0,
                recording_dropped_frames: 0,
                recording_untimed_dropped: 0,
                affected_networks: [],
              },
              conversion: {
                has_value_or_frame_loss: false,
                value_losses: {},
                skipped_frames: 0,
                skipped_reasons: {},
                omitted_source_fields: [],
                assumed_target_defaults: [],
                format_metadata: {},
              },
            },
          },
          run: (f) => exportCan(f, '1', { format: 'asc' }),
        },
        {
          name: 'decodeCanBatch',
          path: '/api/can-codecs/decode-batch',
          body: { codec_revision: 1, items: [] },
          run: (f) => decodeCanBatch(f, { items: [] }),
        },
      ];

      for (const mode of ['close', 'abort', 'normal'] as const) {
        for (const c of invokeCases) {
          const ac = new AbortController();
          const calls: string[] = [];
          globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
            calls.push(`${init?.method ?? 'GET'} ${new URL(String(u)).pathname}`);
            return new Response(JSON.stringify(c.body), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof globalThis.fetch;

          const f: Front = createFront({
            baseUrl,
            autoConnect: false,
            signal: ac.signal,
            token: () => {
              if (mode === 'close') f.close();
              if (mode === 'abort') ac.abort();
              return null;
            },
          });
          try {
            const res = await c.run(f).catch((e: unknown) => e);
            if (mode === 'normal') {
              expect(calls, `${c.name} (${mode})`).toEqual([`POST ${c.path}`]);
              expect(res).not.toBeInstanceOf(Error);
            } else {
              expect(calls, `${c.name} (${mode})`).toEqual([]);
              expect(res, `${c.name} (${mode})`).toBeInstanceOf(ActionError);
              expect(res, `${c.name} (${mode})`).toMatchObject({
                code: 'closed',
                outcome: 'refused',
              });
              expect(vi.getTimerCount()).toBe(0);
            }
          } finally {
            f.close();
          }
        }
      }

      // Already-dispatched fetch that fails after close preserves outcome: 'unknown'
      let rejectFetch!: (err: Error) => void;
      const dispatchedCalls: string[] = [];
      globalThis.fetch = ((u: string | URL | Request, init?: RequestInit) => {
        dispatchedCalls.push(`${init?.method ?? 'GET'} ${new URL(String(u)).pathname}`);
        return new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        });
      }) as typeof globalThis.fetch;
      const inFlightFront = createFront({ baseUrl, autoConnect: false, token: () => 'tok' });
      const inFlightP = inFlightFront
        .saveScenario({
          file: 'scenarios/saved.yaml',
          text: 'vehicle_sil_scenario: 2\nsteps: []\n',
          overwrite: true,
        })
        .catch((e: unknown) => e);
      expect(dispatchedCalls).toEqual(['POST /api/scenario']);
      inFlightFront.close();
      rejectFetch(new Error('socket hang up'));
      const inFlightErr = await inFlightP;
      expect(inFlightErr).toBeInstanceOf(ActionError);
      expect(inFlightErr).toMatchObject({ outcome: 'unknown' });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('rejects connect() extra/second arguments for object, url, undefined, and 3rd arg before any transport starts', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const origWindow = (globalThis as { window?: unknown }).window;
    let sends = 0;
    globalThis.fetch = (async () => {
      sends += 1;
      return new Response(JSON.stringify(app()));
    }) as unknown as typeof globalThis.fetch;
    const noopHttp = () => undefined;
    globalThis.WebSocket = class MockSocket {
      constructor() {
        sends += 1;
      }
      close() {
        return undefined;
      }
    } as unknown as typeof globalThis.WebSocket;

    try {
      const forms: readonly { readonly label: string; readonly args: readonly unknown[] }[] = [
        { label: 'object + 2nd', args: [{ baseUrl, waitForSync: false }, { http: noopHttp }] },
        { label: 'url + 2nd(http)', args: [baseUrl, { http: noopHttp }] },
        { label: 'undefined + 2nd', args: [undefined, { http: noopHttp }] },
        { label: 'null + 2nd', args: [null, { http: noopHttp }] },
        {
          label: 'url + valid 2nd + 3rd',
          args: [baseUrl, { waitForSync: false }, { http: noopHttp }],
        },
      ];
      for (const form of forms) {
        if (form.label === 'undefined + 2nd') {
          (globalThis as { window?: unknown }).window = {
            location: { href: baseUrl, hash: '', pathname: '/', search: '' },
            history: { state: null, replaceState: () => undefined },
            sessionStorage: {
              getItem: () => null,
              removeItem: () => undefined,
            },
          };
        } else if (origWindow === undefined) {
          delete (globalThis as { window?: unknown }).window;
        } else {
          (globalThis as { window?: unknown }).window = origWindow;
        }
        let openedFront: Front | undefined;
        const err = await (connect as (...a: unknown[]) => Promise<Front>)(...form.args).then(
          (f) => {
            openedFront = f;
            return 'resolved';
          },
          (e: unknown) => e,
        );
        openedFront?.close();
        expect(sends, form.label).toBe(0);
        expect(err, form.label).toBeInstanceOf(ActionError);
        expect((err as ActionError).outcome, form.label).toBe('refused');
        expect((err as ActionError).code, form.label).toMatch(/^(invalid-argument|unknown-field)$/);
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  it('drops late api/app state mutations on sealed owned clients while preserving normal and standalone reconnect updates', async () => {
    for (const via of ['close', 'abort'] as const) {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const ac = new AbortController();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        signal: ac.signal,
        batchMs: 0,
        http: http.transport,
        socket: fake.factory,
      });
      const low = getLowClient(front);
      const pendingApp = http.expectOne('api/app');
      let appCallbacks = 0;
      let limitsCallbacks = 0;
      const stopApp = low.app.subscribe((a) => {
        if (a) appCallbacks += 1;
      });
      const stopLimits = low.limits.subscribe(() => {
        limitsCallbacks += 1;
      });
      // Explicit caller still receives the HTTP response without hanging
      const callerAppP = low.loadApp();
      const callerAppReq = http.expectOne('api/app');

      if (via === 'abort') ac.abort();
      else front.close();

      const baseApp = app() as Record<string, unknown> & { limits: Record<string, unknown> };
      const customApp = { ...baseApp, limits: { ...baseApp.limits, check_timeout_s: 999 } };
      pendingApp.flush(customApp);
      callerAppReq.flush(customApp);
      stopApp();
      stopLimits();

      const callerResult = await callerAppP;
      expect(callerResult.limits.check_timeout_s).toBe(999);
      expect(appCallbacks).toBe(0);
      expect(limitsCallbacks).toBe(0);
      expect(low.app.get()).toBeNull();
      expect(low.limits.get().check_timeout_s).not.toBe(999);
    }

    // Adjacent normal (non-closed) Front updates low.app and notifies subscribers
    const normalHttp = new FakeHttp();
    const normalWs = new FakeWebSockets();
    const normalFront = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      batchMs: 0,
      http: normalHttp.transport,
      socket: normalWs.factory,
    });
    try {
      const normalLow = getLowClient(normalFront);
      let normalCallbacks = 0;
      const stopNormal = normalLow.app.subscribe((a) => {
        if (a) normalCallbacks += 1;
      });
      normalHttp.expectOne('api/app').flush(app());
      stopNormal();
      expect(normalCallbacks).toBe(1);
      expect(normalLow.app.get()).not.toBeNull();
    } finally {
      normalFront.close();
    }

    // Adjacent standalone createClient() after close() -> connect() still updates app normally
    const standaloneHttp = new FakeHttp();
    const standaloneWs = new FakeWebSockets();
    const standalone = createClient({
      baseUrl: 'http://127.0.0.1:1/',
      http: standaloneHttp.transport,
      socket: standaloneWs.factory,
    });
    standalone.connect();
    standalone.close();
    standalone.connect();
    let standaloneCallbacks = 0;
    const stopStandalone = standalone.app.subscribe((a) => {
      if (a) standaloneCallbacks += 1;
    });
    const standaloneAppP = standalone.loadApp();
    standaloneHttp.expectOne('api/app').flush(app());
    await standaloneAppP;
    stopStandalone();
    expect(standaloneCallbacks).toBe(1);
    expect(standalone.app.get()).not.toBeNull();
    standalone.close();
  });

  it('handles throwing token() cleanly in default fetchTransport with zero leaked timers, ActionError, and no busy wedge on front.time.pause()', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const sockets: {
      handlers: { open?: () => void; message?: (e: { data: string }) => void; close?: () => void };
      send: (data: string) => void;
      close: () => void;
    }[] = [];
    let shouldThrow = false;
    const fetches: string[] = [];

    globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(u)).pathname;
      fetches.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/api/app') {
        return new Response(JSON.stringify(app()), { status: 200 });
      }
      if (pathname === '/api/time') {
        return new Response(JSON.stringify(timeDecision('pause', 2)), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    globalThis.WebSocket = class FakeGlobalWs {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      readyState = 0;
      constructor() {
        const entry = {
          handlers: {
            open: () => {
              this.readyState = 1;
              this.onopen?.();
            },
            message: (e: { data: string }) => {
              this.onmessage?.(e);
            },
            close: () => {
              this.readyState = 3;
              this.onclose?.({ code: 1000, reason: '' });
            },
          },
          send: () => undefined,
          close: () => undefined,
        };
        sockets.push(entry);
      }
      send() {
        return undefined;
      }
      close() {
        return undefined;
      }
    } as unknown as typeof globalThis.WebSocket;

    const front = createFront({
      baseUrl,
      batchMs: 0,
      token: () => {
        if (shouldThrow) throw new Error('token exploded');
        return 'tok';
      },
    });
    try {
      const ws = sockets[0]!;
      ws.handlers.open?.();
      ws.handlers.message?.({
        data: JSON.stringify(
          helloMsg({
            stream_seq: 1,
            session: summary(
              {
                id: '1',
                launcher_state: stateEvent(1, { time_epoch: 1 }, { pause: ok }),
              },
              '1',
            ),
            allowed: serverAllowed(1, alreadyRunning, ok, ok),
          }),
        ),
      });
      ws.handlers.message?.({
        data: JSON.stringify({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(front.status.get().link).toBe('online');

      fetches.length = 0;
      const timersBefore = vi.getTimerCount();
      shouldThrow = true;

      // 1. front.time.pause() with throwing token(): 0 fetches, ActionError, 0 leaked timers
      const pauseErr = await front.time.pause().catch((e: unknown) => e);
      expect(fetches).toEqual([]);
      expect(pauseErr).toBeInstanceOf(ActionError);
      expect((pauseErr as ActionError).message).toContain('token exploded');
      expect(vi.getTimerCount()).toBe(timersBefore);

      // 2. front.timeline() with throwing token(): 0 fetches, ActionError
      const timelineErr = await front.timeline({ runId: '1' }).catch((e: unknown) => e);
      expect(fetches).toEqual([]);
      expect(timelineErr).toBeInstanceOf(ActionError);
      expect((timelineErr as ActionError).message).toContain('token exploded');

      // 3. Recovery: next front.time.pause() after token() stops throwing succeeds (not wedged in busy)
      shouldThrow = false;
      const pauseOkP = front.time.pause();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetches).toEqual(['POST /api/time']);
      ws.handlers.message?.({
        data: JSON.stringify({
          type: 'event',
          stream_seq: 3,
          run_id: '1',
          event: pausedWithTime(2, 10, 2),
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      await expect(pauseOkP).resolves.toBeUndefined();
    } finally {
      front.close();
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('settles front.run.start/stop, front.time.pause, front.variable().write, run.readSnapshot, and front.check as closed/refused when token() closes/aborts before fetch, while preserving unknown once dispatched', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    interface GlobalWsHarness {
      open: () => void;
      receive: (msg: unknown) => void;
    }

    const makeOnlineFront = async (
      mode: 'idle' | 'running',
      onToken: (f: Front, ac: AbortController) => void,
    ) => {
      const ac = new AbortController();
      const fetches: string[] = [];
      let armed = false;
      const wsList: GlobalWsHarness[] = [];

      globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(u)).pathname;
        fetches.push(`${init?.method ?? 'GET'} ${pathname}`);
        if (pathname === '/api/app') {
          return new Response(JSON.stringify(app()), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof globalThis.fetch;

      globalThis.WebSocket = class FakeGlobalWs {
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: ((e: { code: number; reason: string }) => void) | null = null;
        readyState = 0;
        constructor() {
          wsList.push({
            open: () => {
              this.readyState = 1;
              this.onopen?.();
            },
            receive: (msg: unknown) => {
              this.onmessage?.({ data: JSON.stringify(msg) });
            },
          });
        }
        send() {
          return undefined;
        }
        close() {
          return undefined;
        }
      } as unknown as typeof globalThis.WebSocket;

      const f: Front = createFront({
        baseUrl,
        batchMs: 0,
        signal: ac.signal,
        token: () => {
          if (armed) onToken(f, ac);
          return 'tok';
        },
      });
      const ws = wsList[0]!;
      ws.open();
      if (mode === 'idle') {
        ws.receive(helloMsg({ stream_seq: 1, session: null, allowed: serverAllowed(1, startOk) }));
        ws.receive({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      } else {
        ws.receive(
          helloMsg({
            stream_seq: 1,
            session: summary(
              {
                id: '1',
                launcher_state: stateEvent(1, { time_epoch: 1 }, { pause: ok }),
              },
              '1',
            ),
            allowed: serverAllowed(1, alreadyRunning, ok, ok),
          }),
        );
        ws.receive({
          ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
          stream_seq: 2,
        });
        ws.receive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(f.status.get().link).toBe('online');
      fetches.length = 0;
      const arm = () => {
        armed = true;
      };
      return { f, ac, fetches, arm };
    };

    try {
      for (const via of ['close', 'abort'] as const) {
        const trigger = (f: Front, ac: AbortController) => {
          if (via === 'abort') ac.abort();
          else f.close();
        };

        // 1. front.run.start
        {
          const { f, fetches, arm } = await makeOnlineFront('idle', trigger);
          arm();
          const err = await f.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
          expect(fetches, `run.start (${via})`).toEqual([]);
          expect(err, `run.start (${via})`).toBeInstanceOf(ActionError);
          expect(err, `run.start (${via})`).toMatchObject({ code: 'closed', outcome: 'refused' });
          expect(vi.getTimerCount(), `run.start timers (${via})`).toBe(0);
        }

        // 2. front.run.stop
        {
          const { f, fetches, arm } = await makeOnlineFront('running', trigger);
          arm();
          const err = await f.run.stop().catch((e: unknown) => e);
          expect(fetches, `run.stop (${via})`).toEqual([]);
          expect(err, `run.stop (${via})`).toBeInstanceOf(ActionError);
          expect(err, `run.stop (${via})`).toMatchObject({ code: 'closed', outcome: 'refused' });
          expect(vi.getTimerCount(), `run.stop timers (${via})`).toBe(0);
        }

        // 3. front.time.pause
        {
          const { f, fetches, arm } = await makeOnlineFront('running', trigger);
          arm();
          const err = await f.time.pause().catch((e: unknown) => e);
          expect(fetches, `time.pause (${via})`).toEqual([]);
          expect(err, `time.pause (${via})`).toBeInstanceOf(ActionError);
          expect(err, `time.pause (${via})`).toMatchObject({ code: 'closed', outcome: 'refused' });
          expect(vi.getTimerCount(), `time.pause timers (${via})`).toBe(0);
        }

        // 4. front.variable().write
        {
          const { f, fetches, arm } = await makeOnlineFront('running', trigger);
          arm();
          const err = await f
            .variable('Engine.rpm')
            .write(42)
            .catch((e: unknown) => e);
          expect(fetches, `variable.write (${via})`).toEqual([]);
          expect(err, `variable.write (${via})`).toBeInstanceOf(ActionError);
          expect(err, `variable.write (${via})`).toMatchObject({
            code: 'closed',
            outcome: 'refused',
          });
          expect(vi.getTimerCount(), `variable.write timers (${via})`).toBe(0);
        }

        // 5. run.readSnapshot
        {
          const { f, fetches, arm } = await makeOnlineFront('running', trigger);
          const runHandle = f.run.current()!;
          expect(runHandle).not.toBeNull();
          arm();
          const err = await runHandle.readSnapshot({ rpm: 'Engine.rpm' }).catch((e: unknown) => e);
          expect(fetches, `run.readSnapshot (${via})`).toEqual([]);
          expect(err, `run.readSnapshot (${via})`).toBeInstanceOf(ActionError);
          expect(err, `run.readSnapshot (${via})`).toMatchObject({
            code: 'closed',
            outcome: 'refused',
          });
          expect(vi.getTimerCount(), `run.readSnapshot timers (${via})`).toBe(0);
        }

        // 6. front.check
        {
          const { f, fetches, arm } = await makeOnlineFront('idle', trigger);
          arm();
          const err = await f.check({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
          expect(fetches, `check (${via})`).toEqual([]);
          expect(err, `check (${via})`).toBeInstanceOf(ActionError);
          expect(err, `check (${via})`).toMatchObject({ code: 'closed', outcome: 'refused' });
          expect(vi.getTimerCount(), `check timers (${via})`).toBe(0);
        }
      }

      // Adjacent per-request boundary: Request #1 (api/run) ALREADY handed to fetch() -> 'unknown',
      // while Request #2 (api/check) closes Front inside token() before fetch() -> 'refused' & 0 fetch for api/check
      {
        const { f, fetches, arm } = await makeOnlineFront('idle', (frontRef) => frontRef.close());
        const baseFetch = globalThis.fetch;
        globalThis.fetch = ((u: string | URL | Request, init?: RequestInit) => {
          const pathname = new URL(String(u)).pathname;
          if (pathname === '/api/run') {
            fetches.push(`POST ${pathname}`);
            return new Promise<Response>(() => undefined);
          }
          return baseFetch(u, init);
        }) as typeof globalThis.fetch;

        const startP = f.run.start({}, { file: 'sim.yaml' }).catch((e: unknown) => e);
        expect(fetches).toEqual(['POST /api/run']);
        arm();
        const checkP = f.check({}, { file: 'sim.yaml' }).catch((e: unknown) => e);

        const [startErr, checkErr] = await Promise.all([startP, checkP]);
        expect(fetches).toEqual(['POST /api/run']);
        expect(startErr).toMatchObject({ code: 'closed', outcome: 'unknown' });
        expect(checkErr).toMatchObject({ code: 'closed', outcome: 'refused' });
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('rejects createFront() unexpected extra arguments before any transport starts', () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const noopHttp = () => undefined;
    let sends = 0;
    globalThis.fetch = (async () => {
      sends += 1;
      return new Response(JSON.stringify(app()));
    }) as unknown as typeof globalThis.fetch;
    globalThis.WebSocket = class MockSocket {
      constructor() {
        sends += 1;
      }
      close() {
        return undefined;
      }
    } as unknown as typeof globalThis.WebSocket;

    try {
      const cases: readonly (readonly unknown[])[] = [
        [baseUrl, { http: noopHttp }],
        [{ baseUrl, autoConnect: false }, { http: noopHttp }],
        [undefined, { http: noopHttp }],
      ];
      for (const args of cases) {
        let thrown: unknown;
        try {
          (createFront as (...a: unknown[]) => Front)(...args);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(ActionError);
        expect(thrown).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      }
      expect(sends).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });
  it('keeps check() cancellation and serialization consistent across solo, queued, mid-token join, reverse-order, and post-dispatch paths', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    const makeHarness = (
      tokenFn: () => string | null,
      onPost: (file: string) => Promise<Response>,
    ) => {
      const posts: string[] = [];
      globalThis.WebSocket = class FakeWs {
        send() {
          return undefined;
        }
        close() {
          return undefined;
        }
      } as unknown as typeof globalThis.WebSocket;
      globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(u)).pathname;
        if (pathname === '/api/app') {
          return new Response(JSON.stringify(app()), { status: 200 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { file?: string };
        const file = parsed.file ?? '';
        posts.push(file);
        return onPost(file);
      }) as typeof globalThis.fetch;
      const front = createFront({ baseUrl, autoConnect: false, batchMs: 0, token: tokenFn });
      return { front, posts };
    };

    const okCheckBody = (
      buildProtocolExample('check-passed') as { response: Record<string, unknown> }
    ).response;
    const okCheckResp = () =>
      new Response(JSON.stringify(okCheckBody), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    try {
      // 1. Mid-token shared join: cancel both (forward and reverse order) vs cancel only one
      for (const order of ['both-ab', 'both-ba', 'only-a'] as const) {
        const a = new AbortController();
        const b = new AbortController();
        let armed = true;
        let sharedP: Promise<unknown> | undefined;
        const releases: (() => void)[] = [];
        const { front, posts } = makeHarness(
          () => {
            if (armed) {
              armed = false;
              sharedP = front
                .check({}, { file: 'sim.yaml', signal: b.signal })
                .catch((e: unknown) => e);
              if (order === 'both-ba') {
                b.abort();
                a.abort();
              } else {
                a.abort();
                if (order === 'both-ab') b.abort();
              }
            }
            return null;
          },
          () =>
            new Promise<Response>((resolve) => {
              releases.push(() => resolve(okCheckResp()));
            }),
        );
        try {
          const firstP = front
            .check({}, { file: 'sim.yaml', signal: a.signal })
            .catch((e: unknown) => e);
          const nextP = front.check({}, { file: 'other.yaml' }).catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(0);
          const beforeRelease = [...posts];
          if (order === 'only-a') {
            // Post-dispatch abort of surviving caller b must not overturn the already-sent check
            expect(beforeRelease, order).toEqual(['sim.yaml']);
            b.abort();
            await vi.advanceTimersByTimeAsync(0);
            expect(posts, `${order} after post-dispatch abort`).toEqual(['sim.yaml']);
          } else {
            expect(beforeRelease, order).toEqual(['other.yaml']);
          }
          while (releases.length > 0) {
            releases.shift()?.();
            await vi.advanceTimersByTimeAsync(0);
          }
          const [firstRes, sharedRes, nextRes] = await Promise.all([firstP, sharedP, nextP]);
          if (order === 'only-a') {
            expect(posts, order).toEqual(['sim.yaml', 'other.yaml']);
            expect(firstRes, order).not.toBeInstanceOf(Error);
            expect(sharedRes, order).not.toBeInstanceOf(Error);
            expect(nextRes, order).not.toBeInstanceOf(Error);
          } else {
            expect(posts, order).toEqual(['other.yaml']);
            expect(firstRes, order).toMatchObject({ code: 'aborted', outcome: 'refused' });
            expect(sharedRes, order).toMatchObject({ code: 'aborted', outcome: 'refused' });
            expect(nextRes, order).not.toBeInstanceOf(Error);
          }
          expect(vi.getTimerCount(), `${order} timers`).toBe(0);
        } finally {
          front.close();
        }
      }

      // 2. Solo check aborted in token() sends 0 sim.yaml; queued check cancelled while waiting sends 0; next check proceeds
      {
        const solo = new AbortController();
        let armSolo = true;
        const releases: (() => void)[] = [];
        const { front, posts } = makeHarness(
          () => {
            if (armSolo) {
              armSolo = false;
              solo.abort();
            }
            return null;
          },
          () =>
            new Promise<Response>((resolve) => {
              releases.push(() => resolve(okCheckResp()));
            }),
        );
        try {
          const soloP = front
            .check({}, { file: 'sim.yaml', signal: solo.signal })
            .catch((e: unknown) => e);
          const inflightP = front.check({}, { file: 'first.yaml' });
          const queuedAc = new AbortController();
          const queuedP = front
            .check({}, { file: 'queued.yaml', signal: queuedAc.signal })
            .catch((e: unknown) => e);
          const tailP = front.check({}, { file: 'tail.yaml' });
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toEqual(['first.yaml']);
          queuedAc.abort();
          const [soloErr, queuedErr] = await Promise.all([soloP, queuedP]);
          expect(soloErr).toMatchObject({ code: 'aborted', outcome: 'refused' });
          expect(queuedErr).toMatchObject({ code: 'aborted', outcome: 'refused' });
          expect(posts).toEqual(['first.yaml']);
          releases.shift()?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toEqual(['first.yaml', 'tail.yaml']);
          releases.shift()?.();
          await vi.advanceTimersByTimeAsync(0);
          await expect(inflightP).resolves.toMatchObject({ result: 'passed' });
          await expect(tailP).resolves.toMatchObject({ result: 'passed' });
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          front.close();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('refuses stale or disposed LaunchDraft before POST /api/run inside token(), allows next explicit start, and preserves post-dispatch start', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    const setupDraftFront = async (
      onToken: (ctx: { front: Front; draft: ReturnType<Front['createLaunchDraft']> }) => void,
      onRunPost?: () => Promise<Response>,
    ) => {
      const posts: { path: string; body: Record<string, unknown> }[] = [];
      let armed = false;
      let wsOpen!: () => void;
      let wsReceive!: (msg: unknown) => void;
      const draftHolder: { current?: ReturnType<Front['createLaunchDraft']> } = {};

      globalThis.WebSocket = class FakeWs {
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        readyState = 0;
        constructor() {
          wsOpen = () => {
            this.readyState = 1;
            this.onopen?.();
          };
          wsReceive = (msg: unknown) => {
            this.onmessage?.({ data: JSON.stringify(msg) });
          };
        }
        send() {
          return undefined;
        }
        close() {
          return undefined;
        }
      } as unknown as typeof globalThis.WebSocket;

      globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(u)).pathname;
        if (pathname === '/api/app') {
          return new Response(JSON.stringify(app()), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        posts.push({ path: pathname, body });
        if (pathname === '/api/run' && onRunPost) {
          return onRunPost();
        }
        return new Response(JSON.stringify({ run_id: '1', instance: 'x' }), { status: 200 });
      }) as typeof globalThis.fetch;

      const front = createFront({
        baseUrl,
        batchMs: 0,
        token: () => {
          if (armed) {
            armed = false;
            onToken({ front, draft: draftHolder.current! });
          }
          return 'tok';
        },
      });
      wsOpen();
      wsReceive(helloMsg({ stream_seq: 1, session: null, allowed: serverAllowed(1, startOk) }));
      wsReceive({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(front.status.get().link).toBe('online');

      const draft = front.createLaunchDraft({
        mode: 'fixed',
        file: 'sim.yaml',
        loadScenarios: 'on-demand',
      });
      draftHolder.current = draft;
      return {
        front,
        draft,
        posts,
        wsReceive,
        arm: () => {
          armed = true;
        },
      };
    };

    const emitStartedSession = (wsReceive: (msg: unknown) => void, seq = 3) => {
      wsReceive({
        type: 'session',
        stream_seq: seq,
        session: summary({ id: '1' }, '1'),
      });
    };

    try {
      // 1. Edit in token() -> draft-changed/refused, 0 POST /api/run, no auto-start; next explicit start sends latest selection
      {
        const { front, draft, posts, wsReceive, arm } = await setupDraftFront(({ draft: d }) => {
          d.update({ start_paused: true });
        });
        try {
          arm();
          const err = await draft.start().catch((e: unknown) => e);
          expect(posts).toEqual([]);
          expect(err).toMatchObject({ code: 'draft-changed', outcome: 'refused' });
          expect(draft.get().selection.start_paused).toBe(true);
          expect(draft.get().launchPhase).toBe('idle');

          // Next explicit start sends once with start_paused: true
          const nextStartP = draft.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toHaveLength(1);
          expect(posts[0]?.path).toBe('/api/run');
          expect(posts[0]?.body['start_paused']).toBe(true);
          emitStartedSession(wsReceive);
          await vi.advanceTimersByTimeAsync(0);
          const handle = await nextStartP;
          expect(handle.target).toEqual({ instance: 'x', run_id: '1' });
        } finally {
          draft.dispose();
          front.close();
        }
        expect(vi.getTimerCount()).toBe(0);
      }

      // 2. Dispose in token() -> closed/refused, 0 POST /api/run, gate released for a fresh draft
      {
        const { front, draft, posts, wsReceive, arm } = await setupDraftFront(({ draft: d }) => {
          d.dispose();
        });
        try {
          const timersBefore = vi.getTimerCount();
          arm();
          const err = await draft.start().catch((e: unknown) => e);
          expect(posts).toEqual([]);
          expect(err).toMatchObject({ code: 'closed', outcome: 'refused' });
          expect(vi.getTimerCount()).toBe(timersBefore);

          const freshDraft = front.createLaunchDraft({
            mode: 'fixed',
            file: 'sim.yaml',
            loadScenarios: 'on-demand',
          });
          try {
            const freshStartP = freshDraft.start();
            await vi.advanceTimersByTimeAsync(0);
            expect(posts).toHaveLength(1);
            emitStartedSession(wsReceive);
            await vi.advanceTimersByTimeAsync(0);
            const handle = await freshStartP;
            expect(handle.target).toEqual({ instance: 'x', run_id: '1' });
          } finally {
            freshDraft.dispose();
          }
        } finally {
          draft.dispose();
          front.close();
        }
        expect(vi.getTimerCount()).toBe(0);
      }

      // 3. Post-dispatch edit/dispose does not overturn an already-sent start
      {
        let resolveRun!: (r: Response) => void;
        const { front, draft, posts, wsReceive } = await setupDraftFront(
          () => undefined,
          () =>
            new Promise<Response>((resolve) => {
              resolveRun = resolve;
            }),
        );
        try {
          const startP = draft.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toHaveLength(1);
          draft.update({ start_paused: true });
          draft.dispose();
          resolveRun(new Response(JSON.stringify({ run_id: '1', instance: 'x' }), { status: 200 }));
          await vi.advanceTimersByTimeAsync(0);
          emitStartedSession(wsReceive);
          await vi.advanceTimersByTimeAsync(0);
          const handle = await startP;
          expect(handle.target).toEqual({ instance: 'x', run_id: '1' });
        } finally {
          draft.dispose();
          front.close();
        }
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('refuses saveScenario when body serialization closes, aborts, or throws before fetch, leaving zero timers and allowing subsequent saves', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;

    try {
      for (const useLow of [false, true]) {
        for (const mode of ['normal', 'close', 'abort', 'throw'] as const) {
          const ac = new AbortController();
          const posts: string[] = [];
          globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
            posts.push(`${init?.method ?? 'GET'} ${new URL(String(u)).pathname}`);
            return new Response(
              JSON.stringify({ file: 'scenarios/saved.yaml', stamp: 'a'.repeat(64) }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }) as typeof globalThis.fetch;

          const front = createFront({
            baseUrl,
            autoConnect: false,
            signal: ac.signal,
            token: () => null,
          });
          try {
            const target = useLow ? getLowClient(front) : front;
            const res = await target
              .saveScenario({
                file: 'scenarios/saved.yaml',
                overwrite: true,
                get text() {
                  if (mode === 'close') front.close();
                  if (mode === 'abort') ac.abort();
                  if (mode === 'throw') throw new Error('getter exploded');
                  return 'vehicle_sil_scenario: 2\nsteps: []\n';
                },
              })
              .catch((e: unknown) => e);

            if (mode === 'normal') {
              expect(posts, `${useLow}/${mode}`).toEqual(['POST /api/scenario']);
              expect(res, `${useLow}/${mode}`).toMatchObject({ file: 'scenarios/saved.yaml' });
            } else if (mode === 'throw') {
              expect(posts, `${useLow}/${mode}`).toEqual([]);
              expect(vi.getTimerCount(), `${useLow}/${mode} timers`).toBe(0);
              if (!useLow) {
                expect(res).toBeInstanceOf(ActionError);
                expect(res).toMatchObject({ outcome: 'refused', message: 'getter exploded' });
                expect((res as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
              } else {
                expect(res).toBeInstanceOf(Error);
                expect((res as Error).message).toContain('getter exploded');
              }
              // Subsequent valid save still succeeds cleanly
              const okRes = await target.saveScenario({
                file: 'scenarios/saved.yaml',
                overwrite: true,
                text: 'vehicle_sil_scenario: 2\nsteps: []\n',
              });
              expect(okRes.file).toBe('scenarios/saved.yaml');
              expect(posts).toEqual(['POST /api/scenario']);
            } else {
              expect(posts, `${useLow}/${mode}`).toEqual([]);
              expect(vi.getTimerCount(), `${useLow}/${mode} timers`).toBe(0);
              expect(res, `${useLow}/${mode}`).toBeInstanceOf(ActionError);
              expect(res, `${useLow}/${mode}`).toMatchObject({
                code: 'closed',
                outcome: 'refused',
              });
            }
          } finally {
            front.close();
          }
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('classifies provably unsent write self-abort and plain token() throws as refused while keeping post-dispatch aborts unknown', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    try {
      // 1. Write aborted by its own op.signal inside token() (owner still open) -> aborted/refused, 0 sends;
      //    post-dispatch abort of op.signal -> aborted/unknown
      {
        const opPre = new AbortController();
        const opPost = new AbortController();
        let abortInToken = false;
        const posts: string[] = [];
        let wsOpen!: () => void;
        let wsReceive!: (msg: unknown) => void;

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          readyState = 0;
          constructor() {
            wsOpen = () => {
              this.readyState = 1;
              this.onopen?.();
            };
            wsReceive = (msg: unknown) => {
              this.onmessage?.({ data: JSON.stringify(msg) });
            };
          }
          send() {
            return undefined;
          }
          close() {
            return undefined;
          }
        } as unknown as typeof globalThis.WebSocket;

        globalThis.fetch = (async (u: string | URL | Request) => {
          const pathname = new URL(String(u)).pathname;
          if (pathname === '/api/app') {
            return new Response(JSON.stringify(app()), { status: 200 });
          }
          posts.push(pathname);
          return new Promise<Response>(() => undefined);
        }) as typeof globalThis.fetch;

        const front = createFront({
          baseUrl,
          batchMs: 0,
          token: () => {
            if (abortInToken) {
              abortInToken = false;
              opPre.abort();
            }
            return 'tok';
          },
        });
        try {
          wsOpen();
          wsReceive(
            helloMsg({
              stream_seq: 1,
              session: summary(
                { id: '1', launcher_state: stateEvent(1, { time_epoch: 1 }, { pause: ok }) },
                '1',
              ),
              allowed: serverAllowed(1, alreadyRunning, ok, ok),
            }),
          );
          wsReceive({
            ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
            stream_seq: 2,
          });
          wsReceive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);
          expect(front.status.get().link).toBe('online');

          abortInToken = true;
          const preErr = await front
            .variable('Engine.rpm')
            .write(42, { signal: opPre.signal })
            .catch((e: unknown) => e);
          expect(posts).toEqual([]);
          expect(preErr).toMatchObject({ code: 'aborted', outcome: 'refused' });

          const postP = front
            .variable('Engine.rpm')
            .write(43, { signal: opPost.signal })
            .catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toEqual(['/api/write']);
          opPost.abort();
          const postErr = await postP;
          expect(postErr).toMatchObject({ code: 'aborted', outcome: 'unknown' });
        } finally {
          front.close();
        }
      }

      // 2. Plain Error thrown in token() during saveScenario -> 0 sends, refused with cause preserved; next save succeeds
      {
        const tokenErr = new Error('no token');
        let shouldThrow = true;
        const posts: string[] = [];
        globalThis.fetch = (async (u: string | URL | Request) => {
          posts.push(new URL(String(u)).pathname);
          return new Response(
            JSON.stringify({ file: 'scenarios/saved.yaml', stamp: 'b'.repeat(64) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof globalThis.fetch;

        const front = createFront({
          baseUrl,
          autoConnect: false,
          token: () => {
            if (shouldThrow) throw tokenErr;
            return 'tok';
          },
        });
        try {
          const err = await front
            .saveScenario({
              file: 'scenarios/saved.yaml',
              text: 'vehicle_sil_scenario: 2\nsteps: []\n',
            })
            .catch((e: unknown) => e);
          expect(posts).toEqual([]);
          expect(err).toBeInstanceOf(ActionError);
          expect(err).toMatchObject({ outcome: 'refused', message: 'no token' });
          expect((err as Error & { cause?: unknown }).cause).toBe(tokenErr);

          shouldThrow = false;
          const okRes = await front.saveScenario({
            file: 'scenarios/saved.yaml',
            text: 'vehicle_sil_scenario: 2\nsteps: []\n',
          });
          expect(okRes.file).toBe('scenarios/saved.yaml');
          expect(posts).toEqual(['/api/scenario']);
        } finally {
          front.close();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('guards WriteTracker and TimeControl pre-dispatch against settled flights on standalone close, serialization close, and WS drop in token()', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    const makeRunningHello = (streamSeq = 1) =>
      helloMsg({
        stream_seq: streamSeq,
        session: summary(
          { id: '1', launcher_state: stateEvent(1, { time_epoch: 1 }, { pause: ok }) },
          '1',
        ),
        allowed: serverAllowed(1, alreadyRunning, ok, ok),
      });

    try {
      // 1. Standalone createClient(): client.close() inside token() during variables.write / variables.enqueue
      //    -> 0 POST /api/write, WriteError refused/closed, 0 leaked timers, and reconnect + subsequent write works.
      for (const method of ['write', 'enqueue'] as const) {
        const posts: string[] = [];
        let armed = false;
        const sockets: {
          open: () => void;
          receive: (msg: unknown) => void;
          drop: () => void;
        }[] = [];

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
          readyState = 0;
          constructor() {
            sockets.push({
              open: () => {
                this.readyState = 1;
                this.onopen?.();
              },
              receive: (msg: unknown) => {
                this.onmessage?.({ data: JSON.stringify(msg) });
              },
              drop: () => {
                this.readyState = 3;
                this.onclose?.({ code: 1006, reason: 'dropped', wasClean: false });
              },
            });
          }
          send() {
            return undefined;
          }
          close() {
            this.readyState = 3;
          }
        } as unknown as typeof globalThis.WebSocket;

        globalThis.fetch = (async (u: string | URL | Request) => {
          const pathname = new URL(String(u)).pathname;
          posts.push(pathname);
          return new Response(JSON.stringify({ run_id: '1', operation: 1, all_queued: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof globalThis.fetch;

        const client = createClient({
          baseUrl,
          batchMs: 0,
          token: () => {
            if (armed) {
              armed = false;
              client.close();
            }
            return 'tok';
          },
        });
        try {
          client.connect();
          const ws1 = sockets.at(-1)!;
          ws1.open();
          ws1.receive(makeRunningHello(1));
          ws1.receive({
            stream_seq: 2,
            ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
          });
          ws1.receive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);

          armed = true;
          const err = await client.variables[method]({ Engine: { rpm: 99 } }).catch(
            (e: unknown) => e,
          );
          expect(posts, `standalone ${method} close in token`).toEqual([]);
          expect(err, `standalone ${method} err`).toBeInstanceOf(WriteError);
          expect(err, `standalone ${method} shape`).toMatchObject({
            kind: 'refused',
            code: 'closed',
            message: 'the client was closed before the write was sent',
          });
          expect(vi.getTimerCount(), `standalone ${method} timers`).toBe(0);

          // Standalone client.connect() still works after close()
          client.connect();
          const ws2 = sockets.at(-1)!;
          expect(sockets.length).toBe(2);
          ws2.open();
          ws2.receive(makeRunningHello(1));
          ws2.receive(makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]));
          ws2.receive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);

          const queued = await client.variables.enqueue({ Engine: { rpm: 100 } });
          expect(queued.seq).toBe(1);
          expect(posts, `standalone ${method} after reconnect`).toEqual(['/api/write']);
        } finally {
          client.close();
        }
        expect(vi.getTimerCount(), `standalone ${method} final timers`).toBe(0);
      }

      // 2. Standalone createClient(): client.close() inside toJSON() or getter during variables.write
      //    -> 0 POST /api/write, WriteError refused/closed, 0 leaked timers.
      for (const trigger of ['toJSON', 'getter'] as const) {
        const posts: string[] = [];
        let wsOpen!: () => void;
        let wsReceive!: (msg: unknown) => void;

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          readyState = 0;
          constructor() {
            wsOpen = () => {
              this.readyState = 1;
              this.onopen?.();
            };
            wsReceive = (msg: unknown) => {
              this.onmessage?.({ data: JSON.stringify(msg) });
            };
          }
          send() {
            return undefined;
          }
          close() {
            this.readyState = 3;
          }
        } as unknown as typeof globalThis.WebSocket;

        globalThis.fetch = (async (u: string | URL | Request) => {
          posts.push(new URL(String(u)).pathname);
          return new Response(JSON.stringify({ run_id: '1', operation: 1, all_queued: true }), {
            status: 200,
          });
        }) as typeof globalThis.fetch;

        const client = createClient({ baseUrl, batchMs: 0, token: () => 'tok' });
        try {
          client.connect();
          wsOpen();
          wsReceive(makeRunningHello(1));
          wsReceive({
            ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
            stream_seq: 2,
          });
          wsReceive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);

          const payload =
            trigger === 'toJSON'
              ? {
                  Engine: {
                    rpm: {
                      toJSON() {
                        client.close();
                        return 99;
                      },
                    } as unknown as number,
                  },
                }
              : {
                  Engine: {
                    get rpm() {
                      client.close();
                      return 99;
                    },
                  },
                };

          const err = await client.variables.write(payload).catch((e: unknown) => e);
          expect(posts, `standalone ${trigger} close`).toEqual([]);
          expect(err, `standalone ${trigger} err`).toBeInstanceOf(WriteError);
          expect(err, `standalone ${trigger} shape`).toMatchObject({
            kind: 'refused',
            code: 'closed',
            message: 'the client was closed before the write was sent',
          });
          expect(vi.getTimerCount(), `standalone ${trigger} timers`).toBe(0);
        } finally {
          client.close();
        }
      }

      // 3. createFront(): ws.onclose() synchronously inside token() during front.variable('Engine.rpm').write(77)
      //    -> 0 POST /api/write, disconnected/refused, 0 leaked timers; post-dispatch ws.onclose() -> 1 POST, unknown.
      {
        const posts: string[] = [];
        let dropInToken = false;
        let lastWs!: {
          open: () => void;
          receive: (msg: unknown) => void;
          drop: () => void;
        };

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
          readyState = 0;
          constructor() {
            lastWs = {
              open: () => {
                this.readyState = 1;
                this.onopen?.();
              },
              receive: (msg: unknown) => {
                this.onmessage?.({ data: JSON.stringify(msg) });
              },
              drop: () => {
                this.readyState = 3;
                this.onclose?.({ code: 1006, reason: 'dropped', wasClean: false });
              },
            };
          }
          send() {
            return undefined;
          }
          close() {
            this.readyState = 3;
          }
        } as unknown as typeof globalThis.WebSocket;

        const pendingFetchResolvers: ((r: Response) => void)[] = [];
        globalThis.fetch = (async (u: string | URL | Request) => {
          const pathname = new URL(String(u)).pathname;
          if (pathname === '/api/app') {
            return new Response(JSON.stringify(app()), { status: 200 });
          }
          posts.push(pathname);
          return new Promise<Response>((resolve) => {
            pendingFetchResolvers.push(resolve);
          });
        }) as typeof globalThis.fetch;

        const front = createFront({
          baseUrl,
          batchMs: 0,
          token: () => {
            if (dropInToken) {
              dropInToken = false;
              lastWs.drop();
            }
            return 'tok';
          },
        });
        try {
          lastWs.open();
          lastWs.receive(makeRunningHello(1));
          lastWs.receive({
            ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
            stream_seq: 2,
          });
          lastWs.receive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);
          expect(front.status.get().link).toBe('online');

          dropInToken = true;
          const err = await front
            .variable('Engine.rpm')
            .write(77)
            .catch((e: unknown) => e);
          expect(posts).toEqual([]);
          expect(err).toBeInstanceOf(ActionError);
          expect(err).toMatchObject({ code: 'disconnected', outcome: 'refused' });
          // Only the WebSocket reconnect timer (1) may exist — zero HTTP timeout timers leaked
          expect(vi.getTimerCount()).toBe(1);

          // Reconnect and verify post-dispatch WS drop still reports unknown after 1 POST /api/write
          await vi.advanceTimersByTimeAsync(1_000);
          lastWs.open();
          lastWs.receive(makeRunningHello(1));
          lastWs.receive({
            ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
            stream_seq: 2,
          });
          lastWs.receive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
          await vi.advanceTimersByTimeAsync(0);
          expect(front.status.get().link).toBe('online');

          const postWriteP = front
            .variable('Engine.rpm')
            .write(78)
            .catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(0);
          expect(posts).toEqual(['/api/write']);
          lastWs.drop();
          const postErr = await postWriteP;
          expect(postErr).toBeInstanceOf(ActionError);
          expect(postErr).toMatchObject({ code: 'disconnected', outcome: 'unknown' });
        } finally {
          for (const resolve of pendingFetchResolvers) {
            resolve(new Response(JSON.stringify({ run_id: '1', operation: 1 }), { status: 200 }));
          }
          await vi.advanceTimersByTimeAsync(0);
          front.close();
        }
        expect(vi.getTimerCount()).toBe(0);
      }

      // 4. Adjacent TimeControl.send(): standalone createClient().close() inside token() -> 0 POST /api/time, 0 timers
      {
        const posts: string[] = [];
        let armed = false;
        let wsOpen!: () => void;
        let wsReceive!: (msg: unknown) => void;

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          readyState = 0;
          constructor() {
            wsOpen = () => {
              this.readyState = 1;
              this.onopen?.();
            };
            wsReceive = (msg: unknown) => {
              this.onmessage?.({ data: JSON.stringify(msg) });
            };
          }
          send() {
            return undefined;
          }
          close() {
            this.readyState = 3;
          }
        } as unknown as typeof globalThis.WebSocket;

        globalThis.fetch = (async (u: string | URL | Request) => {
          posts.push(new URL(String(u)).pathname);
          return new Response(JSON.stringify({ run_id: '1', command: { command: 'pause' } }), {
            status: 200,
          });
        }) as typeof globalThis.fetch;

        const client = createClient({
          baseUrl,
          batchMs: 0,
          token: () => {
            if (armed) {
              armed = false;
              client.close();
            }
            return 'tok';
          },
        });
        try {
          client.connect();
          wsOpen();
          wsReceive(makeRunningHello(1));
          wsReceive({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
          await vi.advanceTimersByTimeAsync(0);

          armed = true;
          const res = client.time.pause();
          expect(res).toEqual({ sent: false, reason: 'no-session' });
          expect(posts).toEqual([]);
          expect(client.time.state.get().sending).toBeNull();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          client.close();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('keeps pre-send HttpError classification per-request across shared instances (cross-Front and same-Front) and preserves low-level details', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const input = {
      file: 'scenarios/test.yaml',
      text: 'vehicle_sil_scenario: 2\nsteps: []\n',
      overwrite: true,
    };

    try {
      // 1. Cross-Front: shared and distinct HttpError instances
      for (const shared of [false, true]) {
        const failure = new HttpError(0, 'connection lost', null);
        const aPosts: string[] = [];
        let completeA!: (outcome: HttpOutcome) => void;
        let nextAOk = false;
        const a = createFrontWithTransport({
          baseUrl,
          autoConnect: false,
          http(req, done) {
            aPosts.push(req.path);
            if (nextAOk) {
              done({
                ok: true,
                body: { file: input.file, stamp: 'a'.repeat(64) },
              });
              return;
            }
            completeA = done;
          },
        });

        const bPosts: string[] = [];
        let throwOnToken = true;
        globalThis.WebSocket = class FakeWs {
          send() {
            return undefined;
          }
          close() {
            return undefined;
          }
        } as unknown as typeof globalThis.WebSocket;
        globalThis.fetch = (async (u: string | URL | Request) => {
          const pathname = new URL(String(u)).pathname;
          bPosts.push(pathname);
          return new Response(JSON.stringify({ file: input.file, stamp: 'b'.repeat(64) }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof globalThis.fetch;

        const b = createFront({
          baseUrl,
          batchMs: 0,
          autoConnect: false,
          token: () => {
            if (throwOnToken) {
              throw shared ? failure : new HttpError(0, 'connection lost', null);
            }
            return 'tok';
          },
        });

        try {
          const sentA = a.saveScenario(input).catch((e: unknown) => e);
          expect(aPosts).toEqual(['api/scenario']);

          const bErr = (await b.saveScenario(input).catch((e: unknown) => e)) as ActionError;
          expect(bPosts).toEqual([]);
          expect(bErr).toBeInstanceOf(ActionError);
          expect(bErr.outcome).toBe('refused');
          expect((bErr as Error & { cause?: unknown }).cause).toBeInstanceOf(HttpError);

          completeA({ ok: false, error: failure });
          const aErr = (await sentA) as ActionError;
          expect(aPosts).toEqual(['api/scenario']);
          expect(aErr).toBeInstanceOf(ActionError);
          expect(aErr.outcome).toBe('unknown');

          // Next valid operations succeed on both Fronts
          nextAOk = true;
          const savedA = await a.saveScenario(input);
          expect(savedA.file).toBe(input.file);
          expect(aPosts).toEqual(['api/scenario', 'api/scenario']);

          throwOnToken = false;
          const savedB = await b.saveScenario(input);
          expect(savedB.file).toBe(input.file);
          expect(bPosts).toEqual(['/api/scenario']);
        } finally {
          a.close();
          b.close();
        }
      }

      // 2. Same-Front: sent request A and pre-send failing request B sharing one HttpError
      for (const shared of [false, true]) {
        const failure = new HttpError(0, 'connection lost', null);
        const sentPosts: string[] = [];
        const preSendFetches: string[] = [];
        let completeA!: (outcome: HttpOutcome) => void;
        let callIndex = 0;

        const preSendTransport = fetchTransport({
          baseUrl,
          token: () => {
            throw shared ? failure : new HttpError(0, 'connection lost', null);
          },
          fetch: async (url) => {
            preSendFetches.push(url);
            return new Response(JSON.stringify({}), { status: 200 });
          },
        });

        const front = createFrontWithTransport({
          baseUrl,
          autoConnect: false,
          http(req, done) {
            callIndex += 1;
            if (callIndex === 1) {
              sentPosts.push(req.path);
              completeA = done;
            } else if (callIndex === 2) {
              preSendTransport(req, done);
            } else {
              sentPosts.push(req.path);
              done({ ok: true, body: { file: input.file, stamp: 'c'.repeat(64) } });
            }
          },
        });

        try {
          const sentA = front.saveScenario(input).catch((e: unknown) => e);
          expect(sentPosts).toEqual(['api/scenario']);

          const bErr = (await front.saveScenario(input).catch((e: unknown) => e)) as ActionError;
          expect(preSendFetches).toEqual([]);
          expect(bErr).toBeInstanceOf(ActionError);
          expect(bErr.outcome).toBe('refused');

          completeA({ ok: false, error: failure });
          const aErr = (await sentA) as ActionError;
          expect(aErr).toBeInstanceOf(ActionError);
          expect(aErr.outcome).toBe('unknown');
          expect(sentPosts).toEqual(['api/scenario']);

          // Next valid operation succeeds on the same Front
          const saved = await front.saveScenario(input);
          expect(saved.file).toBe(input.file);
          expect(sentPosts).toEqual(['api/scenario', 'api/scenario']);
        } finally {
          front.close();
        }
      }

      // 3. Low-level HttpError details (status, problem, code, detail, cause) are preserved without tagging original
      const detailed = new HttpError(401, 'Unauthorized', {
        code: 'unauthorized',
        message: 'token rejected',
        detail: { scope: 'session' },
      });
      const lowTransport = fetchTransport({
        baseUrl,
        token: () => {
          throw detailed;
        },
        fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
      });
      const lowOutcome = await new Promise<HttpOutcome>((resolve) => {
        lowTransport({ method: 'POST', path: 'api/scenario', body: {} }, resolve);
      });
      expect(lowOutcome.ok).toBe(false);
      if (!lowOutcome.ok) {
        expect(lowOutcome.error).not.toBe(detailed);
        expect(lowOutcome.error).toBeInstanceOf(HttpError);
        expect(lowOutcome.error.status).toBe(401);
        expect(lowOutcome.error.statusText).toBe('Unauthorized');
        expect(lowOutcome.error.code).toBe('unauthorized');
        expect(lowOutcome.error.detail).toEqual({ scope: 'session' });
        expect(lowOutcome.error.message).toBe('token rejected');
        expect((lowOutcome.error as Error & { cause?: unknown }).cause).toBe(detailed);
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('reports accurate SendResult.sent on borrowed low.time.pause() across pre-send close/abort and post-send close', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const runningHello = helloMsg({
      stream_seq: 1,
      session: summary(
        { id: '1', launcher_state: stateEvent(1, { time_epoch: 1 }, { pause: ok }) },
        '1',
      ),
      allowed: serverAllowed(1, alreadyRunning, ok, ok),
    });

    try {
      for (const mode of [
        'owner-close',
        'owner-abort',
        'observer-close',
        'close-after-send',
        'normal',
      ] as const) {
        const ac = new AbortController();
        const posts: string[] = [];
        let armed = false;
        let wsOpen!: () => void;
        let wsReceive!: (msg: unknown) => void;

        globalThis.WebSocket = class FakeWs {
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          readyState = 0;
          constructor() {
            wsOpen = () => {
              this.readyState = 1;
              this.onopen?.();
            };
            wsReceive = (msg: unknown) => {
              this.onmessage?.({ data: JSON.stringify(msg) });
            };
          }
          send() {
            return undefined;
          }
          close() {
            this.readyState = 3;
          }
        } as unknown as typeof globalThis.WebSocket;

        const holder: { front?: Front } = {};
        globalThis.fetch = (async (u: string | URL | Request) => {
          const pathname = new URL(String(u)).pathname;
          if (pathname === '/api/app') {
            return new Response(JSON.stringify(app()), { status: 200 });
          }
          posts.push(pathname);
          if (mode === 'close-after-send') holder.front?.close();
          return new Response(JSON.stringify({}), { status: 409 });
        }) as typeof globalThis.fetch;

        const front = createFront({
          baseUrl,
          batchMs: 0,
          autoConnect: true,
          signal: ac.signal,
          token: () => {
            if (armed && mode === 'owner-close') holder.front?.close();
            if (armed && mode === 'owner-abort') ac.abort();
            return 'tok';
          },
        });
        holder.front = front;
        try {
          wsOpen();
          wsReceive(runningHello);
          wsReceive({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
          await vi.advanceTimersByTimeAsync(0);
          expect(front.status.get().link).toBe('online');

          const low = getLowClient(front);
          const off =
            mode === 'observer-close'
              ? low.time.state.subscribe((v) => {
                  if (v.sending) front.close();
                })
              : () => undefined;
          try {
            armed = true;
            const result = low.time.pause();
            await vi.advanceTimersByTimeAsync(0);
            const expectedSent = mode === 'normal' || mode === 'close-after-send';
            expect(posts.filter((p) => p === '/api/time').length).toBe(expectedSent ? 1 : 0);
            expect(result).toEqual(
              expectedSent ? { sent: true } : { sent: false, reason: 'no-session' },
            );
            if (mode === 'normal') {
              // Next valid command after settlement still dispatches cleanly
              const next = low.time.pause();
              await vi.advanceTimersByTimeAsync(0);
              expect(next).toEqual({ sent: true });
              expect(posts.filter((p) => p === '/api/time').length).toBe(2);
            }
          } finally {
            off();
          }
        } finally {
          front.close();
        }
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });

  it('distinguishes screen-only manual.close() before /api/write from close after /api/write acceptance while Front stays open', async () => {
    const baseUrl = 'http://127.0.0.1:8000/';
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;
    const pausedVarsPayload = makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]);
    const pausedState = stateEvent(
      1,
      { paused: true, paused_at_ms: 100, paused_at_ns: 100_000_000, time_epoch: 1 },
      { step: { ...ok, min_ms: 10, max_ms: 5000 }, resume: ok, write: ok },
    );
    const pausedHello = helloMsg({
      stream_seq: 1,
      session: summary(
        { id: '1', launcher_state: pausedState, variables: pausedVarsPayload.variables },
        '1',
      ),
      allowed: serverAllowed(1, alreadyRunning, ok, ok),
    });

    try {
      for (const op of ['step', 'resume'] as const) {
        for (const mode of ['screen-before-write', 'screen-after-write'] as const) {
          const posts: string[] = [];
          let manual: ReturnType<Front['createManualInputs']> | undefined;
          let tokenCalls = 0;
          let wsOpen!: () => void;
          let wsReceive!: (msg: unknown) => void;

          globalThis.WebSocket = class FakeWs {
            onopen: (() => void) | null = null;
            onmessage: ((e: { data: string }) => void) | null = null;
            readyState = 0;
            constructor() {
              wsOpen = () => {
                this.readyState = 1;
                this.onopen?.();
              };
              wsReceive = (msg: unknown) => {
                this.onmessage?.({ data: JSON.stringify(msg) });
              };
            }
            send() {
              return undefined;
            }
            close() {
              this.readyState = 3;
            }
          } as unknown as typeof globalThis.WebSocket;

          globalThis.fetch = (async (u: string | URL | Request) => {
            const pathname = new URL(String(u)).pathname;
            if (pathname === '/api/app') {
              return new Response(JSON.stringify(app()), { status: 200 });
            }
            posts.push(pathname);
            if (pathname === '/api/write') {
              return new Response(JSON.stringify({ run_id: '1', operation: 4, all_queued: true }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(
              JSON.stringify(timeDecision(op, 2, op === 'step' ? 110 : undefined)),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }) as typeof globalThis.fetch;

          const front = createFront({
            baseUrl,
            batchMs: 0,
            autoConnect: true,
            token: () => {
              if (manual) {
                tokenCalls += 1;
                if (tokenCalls === 1 && mode === 'screen-before-write') manual.close();
                if (tokenCalls === 2 && mode === 'screen-after-write') manual.close();
              }
              return 'tok';
            },
          });

          try {
            wsOpen();
            wsReceive(pausedHello);
            wsReceive({
              ...makeVariablesPayload('1', [{ name: 'Engine', vars: ['rpm'] }]),
              stream_seq: 2,
            });
            wsReceive({ type: 'synced', stream_seq: 3, run_id: '1', last_seq: 2 });
            await vi.advanceTimersByTimeAsync(0);
            expect(front.status.get().link).toBe('online');

            manual = front.createManualInputs();
            expect(manual.write('Engine.rpm', 40)).toBe(true);
            const err = (await (op === 'step' ? manual.step(10) : manual.resume()).catch(
              (e: unknown) => e,
            )) as ActionError;

            expect(posts).toEqual(mode === 'screen-before-write' ? [] : ['/api/write']);
            expect(err).toBeInstanceOf(ActionError);
            expect(err.code).toBe('closed');
            expect(err.outcome).toBe(mode === 'screen-before-write' ? 'refused' : 'unknown');
            if (mode === 'screen-after-write') {
              expect(err.operation?.seq).toBe(4);
            }

            // Front remains open and a subsequent fresh ManualInputs screen succeeds cleanly
            manual = undefined;
            const nextManual = front.createManualInputs();
            try {
              expect(nextManual.write('Engine.rpm', 55)).toBe(true);
              const nextP = op === 'step' ? nextManual.step(10) : nextManual.resume();
              await vi.advanceTimersByTimeAsync(0);
              wsReceive({
                type: 'event',
                stream_seq: 4,
                run_id: '1',
                event:
                  op === 'step'
                    ? stateEvent(
                        2,
                        {
                          paused: true,
                          paused_at_ms: 110,
                          paused_at_ns: 110_000_000,
                          time_epoch: 2,
                        },
                        { step: { ...ok, min_ms: 10, max_ms: 5000 }, resume: ok, write: ok },
                      )
                    : stateEvent(2, { paused: false, time_epoch: 2 }),
              });
              await vi.advanceTimersByTimeAsync(0);
              await nextP;
              expect(posts.slice(-2)).toEqual(['/api/write', '/api/time']);
            } finally {
              nextManual.close();
            }
          } finally {
            front.close();
          }
          expect(vi.getTimerCount()).toBe(0);
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    }
  });
});

// Unused import suppression check for protocol example builder if needed
void [buildProtocolExample, defaultRuntime, launcherAllowed, refusal];
