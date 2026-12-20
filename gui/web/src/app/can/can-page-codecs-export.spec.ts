import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { CanPage, LIVE_UPDATE_THROTTLE_MS } from './can-page';
import {
  canBucketsPage,
  canFramesPage,
  canJ1939Message,
  canNetSummary,
  canRetention,
  canSummaryResponse,
  canTimelineDoc,
  createCanPageHarness,
} from './can-page-test-harness';

describe('CanPage CAN/J1939 signal codecs & inspector decode', () => {
  const harness = createCanPageHarness();
  const {
    el,
    byId,
    rows,
    settle,
    makeCanSession: makeSession,
    sendCodecRunHello: sendHello,
    sendCodecRunFrames: sendFrames,
    codecListPayload,
  } = harness;
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let fixture: ComponentFixture<CanPage>;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    await harness.setup();
    ({ fake, httpMock, fixture, queryParams$ } = harness);
  });

  afterEach(() => {
    harness.teardown('full');
  });

  it('fetches codecs on init, skips decode when bus has no codec, and immediately re-decodes after registering', async () => {
    const initList = httpMock.expectOne('api/can-codecs');
    initList.flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x123, 0, 8, 'FFFFFFFFFFFFFFFF'],
      [2, 20, 1, 0x456, 0, 2, '1122'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Selecting a frame on CAN1 with no codec registered must NOT fire POST api/can-codecs/decode
    rows()[0].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN1');

    // Open codec panel and register a YAML codec on CAN1
    byId('can-codec-toggle')!.click();
    await settle();
    expect(byId('can-codec-panel')).not.toBeNull();

    const netInput = byId<HTMLInputElement>('can-codec-network')!;
    netInput.value = 'CAN1';
    netInput.dispatchEvent(new Event('input'));
    const pathInput = byId<HTMLInputElement>('can-codec-path-input')!;
    pathInput.value = 'codecs/powertrain.yaml';
    pathInput.dispatchEvent(new Event('input'));
    await settle();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();

    const regReq = httpMock.expectOne('api/can-codecs/register');
    expect(regReq.request.body).toEqual({ network: 'CAN1', file: 'codecs/powertrain.yaml' });
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'codecs/powertrain.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'codecs/powertrain.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    regReq.flush({ instance: 'inst-1', codec: codec1, warnings: [] });
    await settle();

    const refreshList = httpMock.expectOne('api/can-codecs');
    refreshList.flush(codecListPayload([codec1]));
    await settle();

    // Already-selected CAN1 frame re-decodes immediately after codec registration
    const decodeReq = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeReq.request.body).toEqual({
      kind: 'raw',
      network: 'CAN1',
      can_id: 0x123,
      extended: false,
      rtr: false,
      data: 'FFFFFFFFFFFFFFFF',
    });
    decodeReq.flush({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-1',
      filename: 'codecs/powertrain.yaml',
      definition: {
        name: 'PowertrainFrame',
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
      expected_length: 8,
      reason: null,
      signals: [
        {
          name: 'U64Counter',
          state: 'valid',
          raw: '18446744073709551615',
          raw_hex: '0xFFFFFFFFFFFFFFFF',
          physical: null,
          unit: '',
          enum_name: null,
          special_name: null,
          spn: null,
          start_bit: 0,
          length: 64,
          byte_order: 'little',
          signed: false,
          scale: 1,
          offset: 0,
          raw_min: '0',
          raw_max: '18446744073709551615',
          comment: '',
        },
      ],
    });
    await settle();

    expect(byId('inspector-signals-definition')?.textContent).toContain('PowertrainFrame');
    expect(byId('inspector-signal-raw')?.textContent).toContain('18446744073709551615');
    expect(byId('inspector-signal-raw')?.textContent).toContain('0xFFFFFFFFFFFFFFFF');

    // Selecting CAN2 frame (no codec on CAN2) skips decode
    rows()[1].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN2');

    // Unregistering codec-1 refreshes list
    byId<HTMLButtonElement>('can-codec-unregister')!.click();
    await settle();
    const unregReq = httpMock.expectOne('api/can-codecs/unregister');
    expect(unregReq.request.body).toEqual({ id: 'codec-1' });
    unregReq.flush({ instance: 'inst-1', removed_ids: ['codec-1'] });
    await settle();
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    await settle();
    expect(el().querySelectorAll('[data-testid="can-codec-item"]').length).toBe(0);
  });

  it('surfaces Q8 409 codec-conflict and Q4 422 multiplexing-unsupported details in the codec panel', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-1');
    await settle();

    byId('can-codec-toggle')!.click();
    await settle();

    const netInput = byId<HTMLInputElement>('can-codec-network')!;
    netInput.value = 'CAN1';
    netInput.dispatchEvent(new Event('input'));
    const pathInput = byId<HTMLInputElement>('can-codec-path-input')!;
    pathInput.value = 'codecs/dup.yaml';
    pathInput.dispatchEvent(new Event('input'));
    await settle();

    // 409 codec-conflict
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();
    httpMock.expectOne('api/can-codecs/register').flush(
      {
        error: {
          code: 'codec-conflict',
          message: 'overlapping definitions',
          detail: {
            conflicts: [
              {
                network: 'CAN1',
                existing_id: 'codec-1',
                existing_file: 'a.dbc',
                existing_definition: 'EEC1',
                incoming_file: 'dup.yaml',
                incoming_definition: 'EngineCtrl',
                reason: 'duplicate PGN 0xF004',
              },
            ],
          },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();

    const conflictBox = byId('can-codec-conflict-list');
    expect(conflictBox).not.toBeNull();
    expect(conflictBox?.textContent).toContain('a.dbc');
    expect(conflictBox?.textContent).toContain('EEC1');
    expect(conflictBox?.textContent).toContain('dup.yaml');
    expect(conflictBox?.textContent).toContain('EngineCtrl');

    // 422 invalid-codec (multiplexing-unsupported)
    pathInput.value = 'codecs/mux.dbc';
    pathInput.dispatchEvent(new Event('input'));
    await settle();
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();
    httpMock.expectOne('api/can-codecs/register').flush(
      {
        error: {
          code: 'invalid-codec',
          message: 'DBC multiplexing is unsupported',
          detail: {
            reason: 'multiplexing-unsupported',
            filename: 'mux.dbc',
            message_name: 'MuxMessage',
            signal_name: 'MuxSwitch',
            line: 27,
          },
        },
      },
      { status: 422, statusText: 'Unprocessable Content' },
    );
    await settle();

    const muxBox = byId('can-codec-multiplex-error');
    expect(muxBox).not.toBeNull();
    expect(muxBox?.textContent).toContain('mux.dbc');
    expect(muxBox?.textContent).toContain('MuxMessage');
    expect(muxBox?.textContent).toContain('27');
  });

  it('aborts in-flight decode on selection change and Run switch, discarding stale responses', async () => {
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'veh.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'veh.yaml',
      message_count: 2,
      raw_count: 2,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x100, 0, 2, '0102'],
      [2, 20, 0, 0x200, 0, 2, '0304'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Select first frame -> decode #1 in flight
    rows()[0].click();
    await settle();
    const decode1 = httpMock.expectOne('api/can-codecs/decode');
    expect(decode1.request.body.can_id).toBe(0x100);
    expect(byId('inspector-signals-loading')).not.toBeNull();

    // Switch selection to second frame -> decode #1 aborted, decode #2 started
    rows()[1].click();
    await settle();
    expect(decode1.cancelled).toBe(true);
    const decode2 = httpMock.expectOne('api/can-codecs/decode');
    expect(decode2.request.body.can_id).toBe(0x200);

    // Switch Run (activeSourceKey changes) -> decode #2 aborted and inspector closed
    harness.sendSession(makeSession('run-2'), 3);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();
    expect(decode2.cancelled).toBe(true);
    expect(byId('can-inspector')).toBeNull();
  });

  it('decodes complete reconstructed J1939 messages and suppresses decode for incomplete TP transfers', async () => {
    const codec1 = {
      id: 'codec-j1',
      network: 'CAN1',
      filename: 'j1939.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'j1939.yaml',
      message_count: 2,
      raw_count: 0,
      j1939_count: 2,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-j1939', true);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const retention = canRetention({
      recording: true,
      clean_close: false,
      max_bytes: 1024,
      retained_bytes: 256,
      total_frames: 4,
      latest_ms: 40,
    });
    for (const r of httpMock.match('api/runs/run-j1939/can/summary')) {
      r.flush(canSummaryResponse(retention, [{ name: 'CAN1', frames: 4, unique_ids: 2 }]));
    }
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-j1939/can/buckets'))) {
      r.flush(canBucketsPage(retention, 1, 40));
    }
    await settle();

    // Switch to J1939 mode
    byId('mode-j1939')!.click();
    await settle();

    const completeMsg = canJ1939Message({
      last_seq: 2,
      at_ns: 20_000_000n,
      at_ms: 20,
      transport: 'bam' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      sa: 0x00,
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global' as const,
      length: 10,
      expected_length: 10,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 3,
      data: '0102030405060708090A',
    });
    const incompleteMsg = {
      ...completeMsg,
      seq: 2,
      status: 'in_progress' as const,
      length: 0,
      packets_received: 1,
      data: '',
    };

    const jReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-j1939/can/j1939/messages'),
    );
    jReq.flush(
      canFramesPage(retention, {
        items: [completeMsg, incompleteMsg],
        cursor_at_ns: null,
        skipped_non_j1939_frames: 0,
      }),
    );
    await settle();

    // Click complete J1939 message -> fires decode with kind: 'j1939'
    rows()[0].click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939/can/j1939/messages/1'),
    )) {
      r.flush({
        retention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: completeMsg,
        frames: [],
      });
    }
    const decJ1939 = httpMock.expectOne('api/can-codecs/decode');
    expect(decJ1939.request.body).toEqual({
      kind: 'j1939',
      network: 'CAN1',
      pgn: 0xfeca,
      sa: 0x00,
      da: 0xff,
      transport: 'bam',
      status: 'complete',
      expected_length: 10,
      data: '0102030405060708090A',
    });
    decJ1939.flush({
      kind: 'j1939',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'codec-j1',
      filename: 'j1939.yaml',
      definition: {
        name: 'DM1',
        comment: '',
        match_kind: 'j1939',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        can_id: null,
        can_id_hex: null,
        extended: null,
        sa: 0,
        da: 0xff,
        length: 10,
      },
      payload_length: 10,
      expected_length: 10,
      reason: null,
      signals: [
        {
          name: 'LampStatus',
          state: 'valid',
          raw: '1',
          raw_hex: '0x01',
          physical: 1,
          unit: '',
          enum_name: 'On',
          special_name: null,
          spn: 1213,
          start_bit: 0,
          length: 2,
          byte_order: 'little',
          signed: false,
          scale: 1,
          offset: 0,
          raw_min: '0',
          raw_max: '3',
          comment: '',
        },
      ],
    });
    await settle();
    expect(byId('inspector-signals-definition')?.textContent).toContain('DM1');
    expect(byId('inspector-signal-physical')?.textContent).toContain('On');

    // Click in_progress J1939 message -> MUST NOT fire decode and MUST render transfer-incomplete only
    rows()[1].click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939/can/j1939/messages/2'),
    )) {
      r.flush({
        retention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: incompleteMsg,
        frames: [],
      });
    }
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-transfer-incomplete')).not.toBeNull();
    expect(byId('inspector-signals-table')).toBeNull();
  });

  it('decodes Raw frames in local .timeline.json degraded view', async () => {
    const codec1 = {
      id: 'codec-r1',
      network: 'CAN1',
      filename: 'local.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'local.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    await settle();

    // Load a local .timeline.json file (degraded inline view)
    const timelineJson = JSON.stringify({
      vehicle_sil_timeline: 2,
      file: 'demo.yaml',
      recorded_to_ms: 50,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [], can_dropped: [] },
      can_frames: [
        {
          at_ms: 15,
          network: 'CAN1',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '000000E02E000000',
        },
      ],
    });
    const file = new File([timelineJson], 'demo.timeline.json', { type: 'application/json' });
    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    await comp.onFileSelected({
      target: { files: [file], value: 'demo.timeline.json' } as unknown as HTMLInputElement,
    } as unknown as Event);
    await settle();

    // Codec toggle remains available in replay mode
    expect(byId('can-codec-toggle')).not.toBeNull();

    rows()[0].click();
    await settle();

    const decReq = httpMock.expectOne('api/can-codecs/decode');
    expect(decReq.request.body).toEqual({
      kind: 'raw',
      network: 'CAN1',
      can_id: 0x0cf00400,
      extended: true,
      rtr: false,
      data: '000000E02E000000',
    });
    decReq.flush({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-r1',
      filename: 'local.yaml',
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
      expected_length: 8,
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
      ],
    });
    await settle();

    expect(byId('inspector-signals-definition')?.textContent).toContain('EEC1');
    expect(byId('inspector-signal-physical')?.textContent).toContain('1500 rpm');
  });

  it('preserves inspector decodeError when decodeCanRow returns 503 codec-unavailable', async () => {
    const codec1 = {
      id: 'codec-u1',
      network: 'CAN1',
      filename: 'veh.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'veh.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x100, 0, 2, '0102'],
      [2, 20, 1, 0x200, 0, 2, '0304'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Select CAN1 frame -> decode returns 503 codec-unavailable
    rows()[0].click();
    await settle();
    httpMock.expectOne('api/can-codecs/decode').flush(
      {
        error: {
          code: 'codec-unavailable',
          message: 'CAN signal codec native library is unavailable',
        },
      },
      { status: 503, statusText: 'Service Unavailable' },
    );
    await settle();

    // Even though codecsAvailable flipped to false, decodeError must stay visible in inspector!
    expect(byId('inspector-signals-error')?.textContent).toContain(
      'CAN signal codec native library is unavailable',
    );
    expect(byId('inspector-signals-empty')).toBeNull();

    // Switching to CAN2 (0 codecs registered) clears the CAN1 decode error and shows empty state
    rows()[1].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-error')).toBeNull();
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN2');
  });

  it('gates ASC export across live, ended .canlog, external monitor, inline timeline, and server replay, and enforces J1939 filter carryover guard', async () => {
    const retention = canRetention({ retained_bytes: 2048, total_frames: 4, latest_ms: 10 });

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();

    // 1. Live running run -> ASC export toggle MUST be disabled with clear reason
    sendHello('run-live', true);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-live/can/'))) {
      r.flush(
        canBucketsPage({ ...retention, recording: true, closed: false }, 1, 10, {
          format: 1,
          networks: [],
        }),
      );
    }
    await settle();
    const toggleBtn = byId<HTMLButtonElement>('can-export-toggle')!;
    expect(toggleBtn.disabled).toBe(false);
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(toggleBtn.title.length).toBeGreaterThan(0);
    toggleBtn.click();
    await settle();
    expect(byId('can-export-panel')).toBeNull();

    // 2. Run ends with saved .canlog (timeline_url matches run_id) -> enabled!
    harness.sendSession(
      {
        ...makeSession('run-live', true),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-live',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: { ...makeSession('run-live', true).can, state: 'ended' },
      },
      3,
    );
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-live/can/'))) {
      r.flush(canBucketsPage(retention, 1, 10, { format: 1, networks: [] }));
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // 3. External monitor -> disabled!
    fake.last().send({
      type: 'can_status',
      stream_seq: 4,
      run_id: 'can-monitor-1',
      can: {
        state: 'recording',
        reason: null,
        networks: ['CAN1'],
        total_frames: 1,
        kept_frames: 1,
        oldest_seq: 1,
        latest_seq: 1,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
      monitor: {
        id: 'can-monitor-1',
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
        participant_name: null,
        state: 'recording',
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    // 4. Inline timeline (no can_log) -> disabled!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-inline' }));
    await settle();
    httpMock.expectOne('api/timeline/run-inline').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-inline',
      recorded_to_ms: 10,
      can_networks: ['CAN1'],
      can_frames: [{ at_ms: 1, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: 'AABB' }],
    });
    await settle();
    // Server probe returns format: null (inline only)
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-inline/can/'))) {
      r.flush({ format: null, retention: { ...retention, chunk_count: 0 }, networks: [] });
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    // 5. Server .canlog replay in J1939 mode with active PGN/Src/Dest/Data filters -> enabled,
    //    carries over ONLY Bus filter, displays can-export-j1939-note, and posts clean request!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-exp', mode: 'j1939' }));
    await settle();
    httpMock.expectOne('api/timeline/run-exp').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-exp',
      recorded_to_ms: 10,
      can_networks: ['CAN1', 'CAN2'],
      can_frames: [],
      can_log: { format: 1, ...retention },
    });
    await settle();
    httpMock
      .expectOne('api/runs/run-exp/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('CAN1', 2), canNetSummary('CAN2', 2)]));
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-exp/can/'))) {
      r.flush(
        canFramesPage(retention, {
          networks: ['CAN1', 'CAN2'],
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 10_000_000,
          from_ms: 1,
          to_ms: 10,
          approximate: false,
          complete: true,
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();

    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // Apply Bus + J1939 PGN/Src/Dest/Data filters
    const busSel = byId<HTMLSelectElement>('filter-bus')!;
    busSel.value = 'CAN1';
    busSel.dispatchEvent(new Event('change'));
    const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn')!;
    pgnInput.value = '0xF004';
    pgnInput.dispatchEvent(new Event('input'));
    const srcInput = byId<HTMLInputElement>('filter-j1939-src')!;
    srcInput.value = '0x10';
    srcInput.dispatchEvent(new Event('input'));
    const destSel = byId<HTMLSelectElement>('filter-j1939-dest-mode')!;
    destSel.value = 'specific';
    destSel.dispatchEvent(new Event('change'));
    await settle();
    const destAddr = byId<HTMLInputElement>('filter-j1939-dest-addr')!;
    destAddr.value = '0x21';
    destAddr.dispatchEvent(new Event('input'));
    const dataInput = byId<HTMLInputElement>('filter-data')!;
    dataInput.value = 'AABB';
    dataInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-exp/can/'))) {
      r.flush(
        canFramesPage(retention, {
          networks: ['CAN1', 'CAN2'],
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 10_000_000,
          from_ms: 1,
          to_ms: 10,
          approximate: false,
          complete: true,
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();

    // Open ASC export panel -> J1939 notice visible, bus carried over, submit excludes J1939 filters
    toggleBtn.click();
    await settle();
    expect(byId('can-export-panel')).not.toBeNull();
    expect(byId('can-export-j1939-note')).not.toBeNull();
    expect(byId('can-export-j1939-note')?.getAttribute('data-j1939-filters-active')).toBe('true');

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      byId<HTMLButtonElement>('can-export-submit')!.click();
      await settle();

      const expReq = httpMock.expectOne('api/runs/run-exp/can/exports');
      expect(expReq.request.method).toBe('POST');
      expect(expReq.request.body).toEqual({
        format: 'asc',
        on_unsupported: 'error',
        networks: ['CAN1'],
      });
      expReq.flush({
        instance: 'inst-1',
        run_id: 'run-exp',
        export_id: 'exp-1',
        filename: 'run-exp.asc',
        size_bytes: 128,
        api_download_path: 'api/runs/run-exp/can/exports/exp-1',
        download_url: 'can-exports/tkt-1/run-exp.asc',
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
            matched_frames: 2,
            written_frames: 2,
            skipped_frames: 0,
            first_seq: 1,
            last_seq: 2,
            first_at_ns: 1_000_000,
            last_at_ns: 2_000_000,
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
            omitted_source_fields: ['seq'],
            assumed_target_defaults: ['header_epoch_date'],
            format_metadata: { channel_map: { '1': 'CAN1' } },
          },
        },
      });
      await settle();

      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(byId('can-export-written')?.textContent?.trim()).toBe('2');
      expect(byId('can-export-source-gaps-ok')).not.toBeNull();
      expect(byId('can-export-conversion-ok')).not.toBeNull();
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('uses authoritative /can/summary for ended-run ASC export gating even when can_status omits max_bytes', async () => {
    const retention = canRetention({ retained_bytes: 2048, total_frames: 4, latest_ms: 10 });

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();

    // 1. Ended run where WS can_status omits max_bytes (ringLogBacked=false),
    //    but authoritative GET /can/summary confirms format=1 and retention.available=true -> ENABLED!
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 6,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: 'sim.yaml', reason: null, message: null },
      session: {
        ...makeSession('run-ended-no-max', false),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-ended-no-max',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: {
          ...makeSession('run-ended-no-max', false).can,
          state: 'ended',
          max_bytes: null,
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
      can_monitor: null,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Before /can/summary resolves, toggle must remain disabled
    const toggleBtn = byId<HTMLButtonElement>('can-export-toggle')!;
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-ended-no-max/can/'))) {
      r.flush(canBucketsPage(retention, 1, 10, { format: 1, networks: [] }));
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // 2. Ended run whose WS can_status had max_bytes, but authoritative /can/summary returns format: null
    //    (inline-only timeline, no .canlog) -> stays DISABLED!
    harness.sendSession(
      {
        ...makeSession('run-ended-inline', true),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-ended-inline',
        launcher: {
          mode: 'cold',
          pid: 2,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: { ...makeSession('run-ended-inline', true).can, state: 'ended' },
      },
      2,
    );
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-ended-inline/can/'))) {
      r.flush(
        canBucketsPage({ ...retention, available: false, chunk_count: 0 }, 1, 10, {
          format: null,
          networks: [],
        }),
      );
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
  });

  it('decodes single-frame J1939 rows with kind=j1939 in degraded trace & J1939 Latest while keeping TP/RTR/Raw as kind=raw (F-4)', async () => {
    // Register a J1939 codec on J1939_CAN
    for (const req of httpMock.match('api/can-codecs')) {
      req.flush(
        codecListPayload([
          {
            id: 'src-1',
            network: 'J1939_CAN',
            filename: 'engine_j1939.yaml',
            format: 'yaml',
            source_kind: 'file',
            file: 'engine_j1939.yaml',
            message_count: 1,
            raw_count: 0,
            j1939_count: 1,
          },
        ]),
      );
    }
    await settle();

    // Load a local inline .timeline.json with:
    //  - Single-frame J1939 PGN 0xFF10 (0x18FF1000)
    //  - TP.CM control frame PGN 0xEC00 (0x1CECFF00) -> control: must stay kind='raw'
    //  - RTR J1939 frame (0x18FF1100, rtr=true) -> control: must stay kind='raw'
    const localDoc = canTimelineDoc({
      recorded_to_ms: 30,
      can_frames: [
        { at_ms: 10, network: 'J1939_CAN', id: 0x18ff1000, extended: true, dlc: 2, data: '0807' },
        {
          at_ms: 20,
          network: 'J1939_CAN',
          id: 0x1cecff00,
          extended: true,
          dlc: 8,
          data: '20090002FF10FF00',
        },
        {
          at_ms: 30,
          network: 'J1939_CAN',
          id: 0x18ff1100,
          extended: true,
          rtr: true,
          dlc: 0,
          data: '',
        },
      ],
    });
    const fileInput = byId('can-file-input') as HTMLInputElement;
    const file = new File([JSON.stringify(localDoc)], 'local.timeline.json', {
      type: 'application/json',
    });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    await comp.onFileSelected({ target: fileInput } as unknown as Event);
    await settle();

    // Switch to J1939 mode (degraded inline trace) and click PGN 0xFF10 row -> MUST send kind: 'j1939'
    byId('mode-j1939')!.click();
    await settle();
    rows()[0].click();
    await settle();

    const decodeJ1939Trace = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeJ1939Trace.request.body).toEqual({
      kind: 'j1939',
      network: 'J1939_CAN',
      pgn: 0xff10,
      sa: 0x00,
      da: null,
      transport: 'single',
      status: 'complete',
      expected_length: 2,
      data: '0807',
    });
    decodeJ1939Trace.flush({
      kind: 'j1939',
      network: 'J1939_CAN',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'src-1',
      filename: 'engine_j1939.yaml',
      definition: { name: 'EngineSpeed', pgn: 0xff10, length: 2 },
      payload_length: 2,
      expected_length: 2,
      reason: null,
      signals: [],
    });
    await settle();

    // Control 1: TP.CM (0xEC00) in J1939 mode stays kind: 'raw'
    rows()[1].click();
    await settle();
    const decodeTpCm = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeTpCm.request.body.kind).toBe('raw');
    decodeTpCm.flush({
      kind: 'raw',
      network: 'J1939_CAN',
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
    });
    await settle();

    // Control 2: RTR frame in J1939 mode stays kind: 'raw'
    rows()[2].click();
    await settle();
    const decodeRtr = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeRtr.request.body.kind).toBe('raw');
    decodeRtr.flush({
      kind: 'raw',
      network: 'J1939_CAN',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 0,
      expected_length: null,
      reason: null,
      signals: [],
    });
    await settle();

    // J1939 Latest Values view -> selecting PGN 0xFF10 MUST send kind: 'j1939'
    byId('view-latest')!.click();
    await settle();
    const latestRows = [
      ...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-latest-row"]'),
    ];
    latestRows[0].click();
    await settle();
    const decodeJ1939Latest = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeJ1939Latest.request.body).toMatchObject({
      kind: 'j1939',
      network: 'J1939_CAN',
      pgn: 0xff10,
      transport: 'single',
      status: 'complete',
      expected_length: 2,
    });
    decodeJ1939Latest.flush({
      kind: 'j1939',
      network: 'J1939_CAN',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'src-1',
      filename: 'engine_j1939.yaml',
      definition: { name: 'EngineSpeed', pgn: 0xff10, length: 2 },
      payload_length: 2,
      expected_length: 2,
      reason: null,
      signals: [],
    });
    await settle();

    // Control 3: Switching back to Raw mode re-decodes the selected frame as kind: 'raw'
    byId('mode-raw')!.click();
    await settle();
    const decodeRawMode = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeRawMode.request.body.kind).toBe('raw');
    decodeRawMode.flush({
      kind: 'raw',
      network: 'J1939_CAN',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 2,
      expected_length: null,
      reason: null,
      signals: [],
    });
    await settle();
  });

  it('renders inline Decode column for live WS rows via decode-batch, REST scrollback/latest via ?decode=summary, and surfaces codec sync_warnings & origin', async () => {
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'codecs/engine.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'config' as const,
      file: 'codecs/engine.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(
      codecListPayload([codec1], true, null, [
        {
          network: 'CAN2',
          file: 'codecs/broken.yaml',
          code: 'invalid-codec',
          message: 'syntax error on line 3',
        },
      ]),
    );
    fake.last().open();
    sendHello('run-inline');
    sendFrames(
      [
        [1, 10, 0, 0x123, 0, 8, '4006000000000000'],
        [2, 20, 1, 0x456, 0, 4, '01020304'], // CAN2 has no registered codec -> skipped!
      ],
      'run-inline',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Toggle badge reflects sync_warnings count; opening codec panel shows banner & origin
    expect(byId('can-codec-sync-warning-badge')?.textContent?.trim()).toBe('!1');
    byId('can-codec-toggle')!.click();
    await settle();
    expect(byId('can-codec-sync-warnings')?.textContent).toContain('codecs/broken.yaml');
    expect(byId('can-codec-sync-warnings')?.textContent).toContain('simulation.yaml');
    expect(byId('can-codec-origin')?.getAttribute('data-origin')).toBe('config');
    expect(byId('can-codec-origin')?.getAttribute('title')).toContain('simulation.yaml');

    // Only CAN1 row is batched via POST api/can-codecs/decode-batch (CAN2 has 0 codecs)
    const batchReq = httpMock.expectOne('api/can-codecs/decode-batch');
    expect(batchReq.request.body.items).toEqual([
      {
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x123,
        extended: false,
        rtr: false,
        data: '4006000000000000',
      },
    ]);
    batchReq.flush({
      codec_revision: 1,
      items: [
        {
          status: 'decoded',
          transfer_status: null,
          source_id: 'codec-1',
          message_name: 'Eng',
          total_signals: 8,
          error_count: 1,
          signals: [
            { name: 'Speed', state: 'valid', physical: 200, unit: 'rpm', label: null },
            { name: 'Fault', state: 'error', physical: null, unit: '', label: null },
          ],
        },
      ],
    });
    await settle();

    const traceDecodes = [...el().querySelectorAll('[data-testid="trace-decode"]')];
    expect(traceDecodes.length).toBe(2);
    expect(traceDecodes[0].textContent).toContain('Eng');
    expect(traceDecodes[0].textContent).toContain('200 rpm');
    expect(traceDecodes[0].textContent).toContain('!1');
    expect(traceDecodes[0].textContent).toContain('+6');
    expect(traceDecodes[1].textContent?.trim()).toBe('—');

    // Server replay Trace -> requests ?decode=summary and populates cache without extra decode-batch
    const retention = canRetention({ max_bytes: 1_048_576, oldest_ms: 10 });
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/rep-inline' }));
    await settle();
    httpMock.expectOne('api/timeline/rep-inline').flush(
      JSON.stringify({
        vehicle_sil_timeline: 3,
        file: 'rep-inline.yaml',
        recorded_to_ms: 100,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [],
      }),
    );
    await settle();
    httpMock
      .expectOne('api/runs/rep-inline/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('CAN1', 10)]));
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/rep-inline/can/buckets'))
      .flush(canBucketsPage(retention, 10, 100));
    const framesReq = httpMock.expectOne((r) => r.url.startsWith('api/runs/rep-inline/can/frames'));
    expect(framesReq.request.urlWithParams).toContain('decode=summary');
    framesReq.flush(
      canFramesPage(retention, {
        codec_revision: 1,
        items: [
          {
            seq: 9,
            at_ns: 90_000_000,
            at_ms: 90,
            network: 'CAN1',
            id: 0x123,
            id_hex: '0x123',
            extended: false,
            dlc: 8,
            data: '4006000000000000',
            rtr: false,
            fd: false,
            j1939: null,
            decode: {
              status: 'decoded',
              transfer_status: null,
              source_id: 'codec-1',
              message_name: 'Eng',
              total_signals: 2,
              error_count: 0,
              signals: [{ name: 'Speed', state: 'valid', physical: 205, unit: 'rpm', label: null }],
            },
          },
        ],
      }),
    );
    await settle();
    const restTraceDecodes = [...el().querySelectorAll('[data-testid="trace-decode"]')];
    expect(restTraceDecodes.length).toBe(1);
    expect(restTraceDecodes[0].textContent).toContain('205 rpm');
    httpMock.expectNone('api/can-codecs/decode-batch');

    // Switch to Latest view -> loads GET api/runs/rep-inline/can/latest?decode=summary
    byId('view-latest')!.click();
    await settle();
    const latestReq = httpMock.expectOne(
      (r) => r.urlWithParams === 'api/runs/rep-inline/can/latest?decode=summary',
    );
    latestReq.flush({
      codec_revision: 1,
      retention,
      overflow: 0,
      entries: [
        {
          latest: {
            seq: 1,
            at_ns: 10_000_000,
            at_ms: 10,
            network: 'CAN1',
            id: 0x123,
            id_hex: '0x123',
            extended: false,
            dlc: 8,
            data: '4006000000000000',
            rtr: false,
            fd: false,
            j1939: null,
            decode: {
              status: 'decoded',
              transfer_status: null,
              source_id: 'codec-1',
              message_name: 'Eng',
              total_signals: 8,
              error_count: 1,
              signals: [{ name: 'Speed', state: 'valid', physical: 200, unit: 'rpm', label: null }],
            },
          },
          prev_data: null,
          prev_dlc: null,
          count: 1,
          last_interval_ms: null,
          last_at_ms: 10,
        },
      ],
    });
    await settle();
    const latestDecode = el().querySelector('[data-testid="latest-decode"]');
    expect(latestDecode?.textContent).toContain('Eng');
    expect(latestDecode?.textContent).toContain('200 rpm');
    httpMock.expectNone('api/can-codecs/decode-batch');
  });

  it('guides unmatched Raw CAN 29-bit frames to the J1939 tab when J1939 codecs exist on the bus and decodes after switching', async () => {
    const j1939Codec = {
      id: 'codec-j1939',
      network: 'CAN1',
      filename: 'et1.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'config' as const,
      file: 'et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };

    const initList = httpMock.expectOne('api/can-codecs');
    initList.flush(codecListPayload([j1939Codec]));
    fake.last().open();
    sendHello('run-1');
    // 29-bit extended J1939 ET1 frame (0x18FEEE00, flags=1 -> extended, data 0x50 -> 40°C)
    sendFrames([[1, 800, 0, 0x18feee00, 1, 8, '5000000000000000']]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({
        results: [
          {
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            message_name: null,
            total_signals: 0,
            error_count: 0,
            signals: [],
          },
        ],
      });
    }
    await settle();

    // Select the 800 ms Raw frame -> Raw decode returns unmatched
    rows()[0].click();
    await settle();
    const rawDecode = httpMock.expectOne('api/can-codecs/decode');
    expect(rawDecode.request.body).toMatchObject({ kind: 'raw', network: 'CAN1' });
    rawDecode.flush({
      kind: 'raw',
      network: 'CAN1',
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
    });
    await settle();

    // Guidance appears directing user to J1939 tab without claiming a match
    const guidance = byId('inspector-j1939-decode-guidance');
    expect(guidance).not.toBeNull();
    expect(guidance!.textContent).toContain('CAN1');
    expect(guidance!.textContent).toContain('J1939');

    // Clicking "Switch to J1939 tab" switches mode to j1939 and decodes the record via kind='j1939'
    byId('inspector-switch-j1939')!.click();
    await settle();
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({
        results: [
          {
            status: 'decoded',
            transfer_status: null,
            source_id: 'codec-j1939',
            message_name: 'ET1',
            total_signals: 1,
            error_count: 0,
            signals: [
              { name: 'coolant_temp', state: 'valid', physical: 40, unit: '°C', label: null },
            ],
          },
        ],
      });
    }
    const j1939Decode = httpMock.expectOne('api/can-codecs/decode');
    expect(j1939Decode.request.body).toMatchObject({
      kind: 'j1939',
      network: 'CAN1',
      pgn: 0xfeee,
    });
    j1939Decode.flush({
      kind: 'j1939',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-j1939',
      filename: 'et1.yaml',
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
    });
    await settle();

    expect(byId('inspector-j1939-decode-guidance')).toBeNull();
    expect(byId('inspector-signals-table')?.textContent).toContain('40');
    expect(byId('inspector-signals-table')?.textContent).toContain('°C');
  });

  it('jumps to selected timestamp and decodes when switching to J1939 tab in ended ring_log_backed live /can', async () => {
    const j1939Codec = {
      id: 'codec-j1939-ring',
      network: 'CAN1',
      filename: 'et1.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'config' as const,
      file: 'et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 2,
      oldest_ms: 800,
      latest_ms: 1500,
    });
    const et1Msg = canJ1939Message({
      seq: 1,
      first_seq: 1,
      last_seq: 1,
      at_ns: 800_000_000n,
      at_ms: 800,
      started_at_ns: 800_000_000n,
      started_at_ms: 800,
      network: 'CAN1',
      transport: 'single' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xfeee,
      pgn_hex: '0xFEEE',
      da_kind: 'none' as const,
      length: 8,
      expected_length: 8,
      data: '5000000000000000',
    });

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([j1939Codec]));
    fake.last().open();
    sendHello('run-ring-ended', true);
    sendFrames(
      [
        [1, 800, 0, 0x18feee00, 1, 8, '5000000000000000'],
        [2, 1500, 0, 0x18f00400, 1, 8, '0102030405060708'],
      ],
      'run-ring-ended',
    );
    harness.sendSession(
      {
        ...makeSession('run-ring-ended', true),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-ring-ended',
        can: { ...makeSession('run-ring-ended', true).can, state: 'ended' },
      },
      3,
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-ring-ended/can/'))) {
      if (req.request.url.includes('/summary')) {
        req.flush(canSummaryResponse(retention, [canNetSummary('CAN1', 2)]));
      } else {
        req.flush(canBucketsPage(retention, 800, 1500));
      }
    }
    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({
        results: req.request.body.items.map(() => ({
          status: 'unmatched',
          transfer_status: null,
          source_id: null,
          message_name: null,
          total_signals: 0,
          error_count: 0,
          signals: [],
        })),
      });
    }
    await settle();

    // Select the 800 ms 29-bit frame on Raw tab -> unmatched + J1939 guidance
    const row800 = rows().find((r) => r.getAttribute('data-seq') === '1');
    expect(row800).toBeTruthy();
    row800!.click();
    await settle();
    httpMock.expectOne('api/can-codecs/decode').flush({
      kind: 'raw',
      network: 'CAN1',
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
    });
    await settle();
    expect(byId('inspector-j1939-decode-guidance')).not.toBeNull();

    // Click Switch to J1939 tab -> MUST jump to from_ms=800 (NOT tail queryJ1939Latest), keep inspector open, and decode!
    byId('inspector-switch-j1939')!.click();
    await settle();
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');

    const j1939Reqs = httpMock.match((r) =>
      r.url.startsWith('api/runs/run-ring-ended/can/j1939/messages'),
    );
    expect(j1939Reqs.length).toBeGreaterThan(0);
    expect(
      j1939Reqs.some(
        (r) =>
          r.request.urlWithParams.includes('direction=forward') &&
          r.request.urlWithParams.includes('from_ms=800'),
      ),
    ).toBe(true);
    for (const req of j1939Reqs) {
      req.flush(
        canFramesPage(retention, {
          networks: ['CAN1'],
          items: [et1Msg],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-ring-ended/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 800, 1500));
      } else if (req.request.url.includes('/j1939/messages')) {
        req.flush(
          canFramesPage(retention, {
            networks: ['CAN1'],
            items: [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    // Flush backward contextBefore scan + detail request
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-ring-ended/can/j1939/messages'),
    )) {
      if (req.request.url.endsWith('/1')) {
        req.flush({
          retention,
          message: et1Msg,
          frames: [],
          evicted: false,
          partial_frames_evicted: false,
        });
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['CAN1'],
            items: [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match('api/runs/run-ring-ended/can/j1939/messages/1')) {
      req.flush({
        retention,
        message: et1Msg,
        frames: [],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({ results: [] });
    }
    const j1939Decode = httpMock.expectOne('api/can-codecs/decode');
    expect(j1939Decode.request.body).toMatchObject({
      kind: 'j1939',
      network: 'CAN1',
      pgn: 0xfeee,
    });
    j1939Decode.flush({
      kind: 'j1939',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-j1939-ring',
      filename: 'et1.yaml',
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
    });
    await settle();

    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('800.000');
    expect(byId('inspector-j1939-decode-guidance')).toBeNull();
    expect(byId('inspector-signals-table')?.textContent).toContain('40');
    expect(byId('inspector-signals-table')?.textContent).toContain('°C');
  });

  it('preserves selected bus when switching to J1939 tab in multi-bus server replay at identical timestamp', async () => {
    const j1939Codec = {
      id: 'codec-j1939-mb',
      network: 'J1939_CAN',
      filename: 'et1.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'config' as const,
      file: 'et1.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 2,
      oldest_ms: 800,
      latest_ms: 800,
    });
    const replayDoc = canTimelineDoc({
      recorded_to_ms: 810,
      can_log: { format: 1, ...retention },
      can_frames: [],
    });
    const otherMsg = canJ1939Message({
      seq: 1,
      first_seq: 1,
      last_seq: 1,
      at_ns: 800_000_000n,
      at_ms: 800,
      started_at_ns: 800_000_000n,
      started_at_ms: 800,
      network: 'CAN_OTHER',
      transport: 'single' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      da_kind: 'none' as const,
      length: 8,
      expected_length: 8,
      data: '1122334455667788',
    });
    const targetMsg = canJ1939Message({
      seq: 2,
      first_seq: 2,
      last_seq: 2,
      at_ns: 800_000_000n,
      at_ms: 800,
      started_at_ns: 800_000_000n,
      started_at_ms: 800,
      network: 'J1939_CAN',
      transport: 'single' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xfeee,
      pgn_hex: '0xFEEE',
      da_kind: 'none' as const,
      length: 8,
      expected_length: 8,
      data: '5000000000000000',
    });

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([j1939Codec]));
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-mb',
        at: '800',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-mb').flush(JSON.stringify(replayDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-mb/can/summary')
      .flush(
        canSummaryResponse(retention, [
          canNetSummary('CAN_OTHER', 1),
          canNetSummary('J1939_CAN', 1),
        ]),
      );
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-mb/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 800, 800));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['CAN_OTHER', 'J1939_CAN'],
            items: [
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
            ],
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-mb/can/frames'))) {
      req.flush(canFramesPage(retention, { networks: ['CAN_OTHER', 'J1939_CAN'], items: [] }));
    }
    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({ results: [] });
    }
    await settle();

    // Click the J1939_CAN row (seq=2) at 800 ms
    const j1939Row = rows().find((r) => r.getAttribute('data-seq') === '2');
    expect(j1939Row).toBeTruthy();
    j1939Row!.click();
    await settle();
    const rawDecode = httpMock.expectOne('api/can-codecs/decode');
    expect(rawDecode.request.body).toMatchObject({ kind: 'raw', network: 'J1939_CAN' });
    rawDecode.flush({
      kind: 'raw',
      network: 'J1939_CAN',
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
    });
    await settle();
    expect(byId('inspector-j1939-decode-guidance')).not.toBeNull();

    // Click Switch to J1939 tab -> MUST select J1939_CAN (seq=2) and decode it, NOT CAN_OTHER (seq=1)
    byId('inspector-switch-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-mb/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 800, 800));
      } else if (req.request.url.includes('/j1939/messages')) {
        req.flush(
          canFramesPage(retention, {
            networks: ['CAN_OTHER', 'J1939_CAN'],
            items: [otherMsg, targetMsg],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-mb/can/j1939/messages'),
    )) {
      if (req.request.url.endsWith('/2')) {
        req.flush({
          retention,
          message: targetMsg,
          frames: [],
          evicted: false,
          partial_frames_evicted: false,
        });
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['CAN_OTHER', 'J1939_CAN'],
            items: [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match('api/runs/run-mb/can/j1939/messages/2')) {
      req.flush({
        retention,
        message: targetMsg,
        frames: [],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    httpMock.expectNone('api/runs/run-mb/can/j1939/messages/1');
    for (const req of httpMock.match('api/can-codecs/decode-batch')) {
      req.flush({ results: [] });
    }
    const j1939Decode = httpMock.expectOne('api/can-codecs/decode');
    expect(j1939Decode.request.body).toMatchObject({
      kind: 'j1939',
      network: 'J1939_CAN',
      pgn: 0xfeee,
    });
    j1939Decode.flush({
      kind: 'j1939',
      network: 'J1939_CAN',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-j1939-mb',
      filename: 'et1.yaml',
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
    });
    await settle();

    expect(byId('can-inspector')?.textContent).toContain('J1939_CAN');
    expect(byId('can-inspector')?.textContent).not.toContain('CAN_OTHER');
    expect(byId('inspector-signals-table')?.textContent).toContain('40');
    expect(byId('inspector-signals-table')?.textContent).toContain('°C');
  });
});
