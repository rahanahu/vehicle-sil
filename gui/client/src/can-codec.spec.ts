import { decodeCanBatch } from './can-actions';
import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { createClient } from './client';
import { actionError } from './front-actions';
import { ActionError } from './front-types';
import { HttpError, fetchTransport } from './http';
import type {
  CanCodecDecodeBatchResponse,
  CanCodecDecodeResponse,
  CanCodecDecodeStatus,
  CanCodecDecodedSignal,
  CanCodecInfo,
  CanCodecRegisterResponse,
  CanCodecSignalState,
  CanCodecUnregisterResponse,
  CanCodecsListResponse,
} from './can-public';
import type { CanRowDecodeSummary } from './index';
import {
  MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
  extractCanCodecConflictDetail,
  extractCanCodecInvalidDetail,
  isCanCodecUnavailableError,
} from './can-public';
import {
  ProtocolError,
  buildCanCodecsListPath,
  readCanCodecConflictDetail,
  readCanCodecDecodeBatchResponse,
  readCanCodecDecodeResponse,
  readCanCodecInvalidDetail,
  readCanCodecRegisterResponse,
  readCanCodecSyncWarning,
  readCanCodecUnregisterResponse,
  readCanCodecsListResponse,
  readCanRowDecodeSummary,
} from './protocol-public';
import { FakeHttp } from './testing/fake-http';

const SAMPLE_CODEC_FILE: CanCodecInfo = {
  id: 'codec-1',
  network: 'CAN1',
  filename: 'codecs/engine.yaml',
  format: 'yaml',
  source_kind: 'file',
  file: 'codecs/engine.yaml',
  message_count: 2,
  raw_count: 1,
  j1939_count: 1,
};

const SAMPLE_CODEC_TEXT: CanCodecInfo = {
  id: 'codec-2',
  network: 'CAN2',
  filename: 'uploaded.dbc',
  format: 'dbc',
  source_kind: 'text',
  file: null,
  message_count: 1,
  raw_count: 1,
  j1939_count: 0,
};

function makeSignal(overrides: Partial<CanCodecDecodedSignal> = {}): CanCodecDecodedSignal {
  return {
    name: 'engine_speed',
    state: 'valid',
    raw: '1600',
    raw_hex: '0x640',
    physical: 200,
    unit: 'rpm',
    enum_name: null,
    special_name: null,
    spn: 190,
    start_bit: 0,
    length: 16,
    byte_order: 'little',
    signed: false,
    scale: 0.125,
    offset: 0,
    raw_min: '0',
    raw_max: '64255',
    comment: 'Engine speed',
    ...overrides,
  };
}

function makeDecodeResponse(
  overrides: Partial<CanCodecDecodeResponse> = {},
): CanCodecDecodeResponse {
  return {
    kind: 'raw',
    network: 'CAN1',
    matched: true,
    status: 'decoded',
    transfer_status: null,
    source_id: 'codec-1',
    filename: 'codecs/engine.yaml',
    definition: {
      name: 'EngineRaw',
      comment: 'Engine frame',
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
    payload_length: 8,
    expected_length: 8,
    reason: null,
    signals: [makeSignal()],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('CAN/J1939 runtime signal codec protocol & client APIs', () => {
  describe('buildCanCodecsListPath', () => {
    it('builds unfiltered and URL-encoded network-filtered paths', () => {
      expect(buildCanCodecsListPath()).toBe('api/can-codecs');
      expect(buildCanCodecsListPath(undefined)).toBe('api/can-codecs');
      expect(buildCanCodecsListPath('')).toBe('api/can-codecs');
      expect(buildCanCodecsListPath('CAN1')).toBe('api/can-codecs?network=CAN1');
      expect(buildCanCodecsListPath('CAN 1/A&B=C#1')).toBe(
        'api/can-codecs?network=CAN%201%2FA%26B%3DC%231',
      );
    });
  });

  describe('GuiClient codec endpoints', () => {
    it('supports listCanCodecs (all, filtered, and available: false)', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const allPayload: CanCodecsListResponse = {
        instance: 'inst-1',
        available: true,
        reason: null,
        networks: { CAN1: [SAMPLE_CODEC_FILE], CAN2: [SAMPLE_CODEC_TEXT] },
        items: [SAMPLE_CODEC_FILE, SAMPLE_CODEC_TEXT],
      };
      const allPromise = client.listCanCodecs();
      const allReq = http.expectOne('api/can-codecs');
      expect(allReq.request.method).toBe('GET');
      allReq.flush(allPayload);
      expect(await allPromise).toEqual(allPayload);

      const filteredPayload: CanCodecsListResponse = {
        instance: 'inst-1',
        available: true,
        reason: null,
        networks: { 'CAN 1&2': [SAMPLE_CODEC_FILE] },
        items: [SAMPLE_CODEC_FILE],
      };
      const ac = new AbortController();
      const filteredPromise = client.listCanCodecs('CAN 1&2', {
        signal: ac.signal,
        timeoutMs: 4500,
      });
      const filteredReq = http.expectOne('api/can-codecs?network=CAN%201%262');
      expect(filteredReq.request.method).toBe('GET');
      expect(filteredReq.request.signal).toBe(ac.signal);
      expect(filteredReq.request.timeoutMs).toBe(4500);
      filteredReq.flush(filteredPayload);
      expect(await filteredPromise).toEqual(filteredPayload);

      const unavailablePayload: CanCodecsListResponse = {
        instance: 'inst-1',
        available: false,
        reason: 'native vehicle_sil_can_log_c ABI v5+ library is unavailable',
        networks: {},
        items: [],
      };
      const unavailablePromise = client.listCanCodecs();
      http.expectOne('api/can-codecs').flush(unavailablePayload);
      const unavailable = await unavailablePromise;
      expect(unavailable.available).toBe(false);
      expect(unavailable.reason).toBe(
        'native vehicle_sil_can_log_c ABI v5+ library is unavailable',
      );
      expect(unavailable.items).toEqual([]);
      expect(unavailable.networks).toEqual({});

      http.verify();
    });

    it('supports registerCanCodec for workspace file and uploaded text', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const fileRes: CanCodecRegisterResponse = {
        instance: 'inst-1',
        codec: SAMPLE_CODEC_FILE,
        warnings: [],
      };
      const filePromise = client.registerCanCodec({
        network: 'CAN1',
        file: 'codecs/engine.yaml',
        format: 'yaml',
      });
      const fileReq = http.expectOne('api/can-codecs/register');
      expect(fileReq.request.method).toBe('POST');
      expect(fileReq.request.body).toEqual({
        network: 'CAN1',
        file: 'codecs/engine.yaml',
        format: 'yaml',
      });
      fileReq.flush(fileRes);
      expect(await filePromise).toEqual(fileRes);

      const textRes: CanCodecRegisterResponse = {
        instance: 'inst-1',
        codec: SAMPLE_CODEC_TEXT,
        warnings: ['ignored trailing attribute'],
      };
      const ac = new AbortController();
      const textPromise = client.registerCanCodec(
        {
          network: 'CAN2',
          filename: 'uploaded.dbc',
          text: 'BO_ 256 UploadedRaw: 8 ECU\n',
          format: 'dbc',
          mode: 'raw',
        },
        { signal: ac.signal, timeoutMs: 8000 },
      );
      const textReq = http.expectOne('api/can-codecs/register');
      expect(textReq.request.method).toBe('POST');
      expect(textReq.request.signal).toBe(ac.signal);
      expect(textReq.request.timeoutMs).toBe(8000);
      expect(textReq.request.body).toEqual({
        network: 'CAN2',
        filename: 'uploaded.dbc',
        text: 'BO_ 256 UploadedRaw: 8 ECU\n',
        format: 'dbc',
        mode: 'raw',
      });
      textReq.flush(textRes);
      expect(await textPromise).toEqual(textRes);

      http.verify();
    });

    it('supports unregisterCanCodec by id, by network, and all: true', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const resById: CanCodecUnregisterResponse = {
        instance: 'inst-1',
        removed_ids: ['codec-1'],
      };
      const p1 = client.unregisterCanCodec({ id: 'codec-1' });
      const r1 = http.expectOne('api/can-codecs/unregister');
      expect(r1.request.method).toBe('POST');
      expect(r1.request.body).toEqual({ id: 'codec-1' });
      r1.flush(resById);
      expect(await p1).toEqual(resById);

      const resByNet: CanCodecUnregisterResponse = {
        instance: 'inst-1',
        removed_ids: ['codec-2'],
      };
      const p2 = client.unregisterCanCodec({ network: 'CAN2' });
      const r2 = http.expectOne('api/can-codecs/unregister');
      expect(r2.request.body).toEqual({ network: 'CAN2' });
      r2.flush(resByNet);
      expect(await p2).toEqual(resByNet);

      const resAll: CanCodecUnregisterResponse = {
        instance: 'inst-1',
        removed_ids: [],
      };
      const ac = new AbortController();
      const p3 = client.unregisterCanCodec({ all: true }, { signal: ac.signal });
      const r3 = http.expectOne('api/can-codecs/unregister');
      expect(r3.request.body).toEqual({ all: true });
      expect(r3.request.signal).toBe(ac.signal);
      r3.flush(resAll);
      expect(await p3).toEqual(resAll);

      http.verify();
    });

    it('supports decodeCanRow for Raw CAN and J1939 requests', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const rawResponse = makeDecodeResponse();
      const pRaw = client.decodeCanRow({
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x100,
        extended: false,
        rtr: false,
        data: '4006000000000000',
      });
      const rRaw = http.expectOne('api/can-codecs/decode');
      expect(rRaw.request.method).toBe('POST');
      expect(rRaw.request.body).toEqual({
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x100,
        extended: false,
        rtr: false,
        data: '4006000000000000',
      });
      rRaw.flush(rawResponse);
      expect(await pRaw).toEqual(rawResponse);

      const j1939Response = makeDecodeResponse({
        kind: 'j1939',
        transfer_status: 'complete',
        definition: {
          name: 'PropATp',
          comment: 'Proprietary A TP',
          match_kind: 'j1939',
          pgn: 0xef00,
          pgn_hex: '0x0EF00',
          can_id: null,
          can_id_hex: null,
          extended: null,
          sa: 0x80,
          da: 0x21,
          length: 12,
        },
        payload_length: 12,
        expected_length: 12,
      });
      const ac = new AbortController();
      const pJ1939 = client.decodeCanRow(
        {
          kind: 'j1939',
          network: 'CAN1',
          pgn: 0xef00,
          sa: 0x80,
          da: 0x21,
          transport: 'rts_cts',
          status: 'complete',
          expected_length: 12,
          data: '2A000000000000000000E803',
        },
        { signal: ac.signal, timeoutMs: 3000 },
      );
      const rJ1939 = http.expectOne('api/can-codecs/decode');
      expect(rJ1939.request.signal).toBe(ac.signal);
      expect(rJ1939.request.timeoutMs).toBe(3000);
      rJ1939.flush(j1939Response);
      expect(await pJ1939).toEqual(j1939Response);

      http.verify();
    });

    it('supports decodeCanBatch on GuiClient and Front with compact CanRowDecodeSummary, codec_revision, max_signals, AbortSignal, and ActionError mapping', async () => {
      expect(MAX_CAN_CODEC_DECODE_BATCH_ITEMS).toBe(2000);
      const http = new FakeHttp();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:8765/',
        autoConnect: false,
        http: http.transport,
      });
      const rowSummary: CanRowDecodeSummary = {
        status: 'decoded',
        transfer_status: null,
        source_id: 'codec-1',
        message_name: 'Wide64',
        total_signals: 1,
        error_count: 0,
        signals: [
          {
            name: 'u64',
            state: 'valid',
            physical: 1.8446744073709552e19,
            unit: '',
            label: null,
            exact: '18446744073709551615',
          },
        ],
      };
      expect(readCanRowDecodeSummary(rowSummary)).toEqual(rowSummary);
      const batchPayload: CanCodecDecodeBatchResponse = {
        codec_revision: 3,
        items: [rowSummary, null],
      };
      expect(readCanCodecDecodeBatchResponse(batchPayload)).toEqual(batchPayload);
      expect(() => readCanCodecDecodeBatchResponse({ codec_revision: 0, items: 'bad' })).toThrow(
        ProtocolError,
      );
      expect(() => readCanCodecDecodeBatchResponse({ items: [] })).toThrow(ProtocolError);
      expect(() => readCanCodecDecodeBatchResponse({ codec_revision: -1, items: [] })).toThrow(
        ProtocolError,
      );

      const pLow = getLowClient(front).decodeCanBatch({
        max_signals: 4,
        items: [
          {
            kind: 'raw',
            network: 'CAN1',
            can_id: 0x100,
            extended: false,
            data: 'FFFFFFFFFFFFFFFF',
          },
          { kind: 'j1939', network: 'CAN1', pgn: 0xfef1, sa: 0x00, data: '0000000000000000' },
        ],
      });
      const rLow = http.expectOne('api/can-codecs/decode-batch');
      expect(rLow.request.method).toBe('POST');
      expect((rLow.request.body as { max_signals?: number }).max_signals).toBe(4);
      rLow.flush(batchPayload);
      const lowAns = await pLow;
      expect(lowAns.codec_revision).toBe(3);
      expect(lowAns.items[0]?.signals[0].exact).toBe('18446744073709551615');
      expect(lowAns.items[1]).toBeNull();

      const pFront = decodeCanBatch(front, { items: [] }, { timeoutMs: 2500 });
      const rFront = http.expectOne('api/can-codecs/decode-batch');
      expect(rFront.request.timeoutMs).toBe(2500);
      rFront.flush({ codec_revision: 3, items: [] });
      expect(await pFront).toEqual({ codec_revision: 3, items: [] });

      // Server refusal maps to ActionError without polluting front.status.problem.
      const pErr = decodeCanBatch(front, { items: [] });
      http.expectOne('api/can-codecs/decode-batch').flush(
        {
          error: {
            code: 'codec-unavailable',
            message: 'native codec library unavailable',
            detail: null,
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      await expect(pErr).rejects.toMatchObject({
        name: 'ActionError',
        code: 'codec-unavailable',
        outcome: 'refused',
      });
      expect(front.status.get().problem?.code).not.toBe('codec-unavailable');

      // Pre-aborted (nothing sent: refused) and in-flight (sent: unknown) AbortSignal map to ActionError('aborted').
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        decodeCanBatch(front, { items: [] }, { signal: preAborted.signal }),
      ).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'refused',
      });
      http.expectNone('api/can-codecs/decode-batch');
      const inFlight = new AbortController();
      const pAbort = decodeCanBatch(front, { items: [] }, { signal: inFlight.signal });
      const rAbort = http.expectOne('api/can-codecs/decode-batch');
      inFlight.abort();
      rAbort.flush(null, { status: 0, statusText: 'aborted' });
      await expect(pAbort).rejects.toMatchObject({
        name: 'ActionError',
        code: 'aborted',
        outcome: 'unknown',
      });
      front.close();
      http.verify();
    });

    it('cancels in-flight codec requests via AbortSignal through fetchTransport', async () => {
      const fetchMock = ((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof globalThis.fetch;

      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok',
        http: fetchTransport({
          baseUrl: 'http://127.0.0.1:8765/',
          token: 'tok',
          origin: 'http://127.0.0.1:8765',
          fetch: fetchMock,
        }),
      });

      const ac = new AbortController();
      const pending = client.decodeCanRow(
        { kind: 'raw', network: 'CAN1', can_id: 0x100, extended: false, data: '00' },
        { signal: ac.signal },
      );
      ac.abort();
      const err = await pending.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(0);
      expect((err as HttpError).statusText).toBe('aborted');
      expect((err as HttpError).timedOut).toBe(false);

      // Already-aborted signal fails immediately without invoking fetch
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const immediateErr = await client
        .listCanCodecs('CAN1', { signal: alreadyAborted.signal })
        .catch((e: unknown) => e);
      expect(immediateErr).toBeInstanceOf(HttpError);
      expect((immediateErr as HttpError).status).toBe(0);
      expect((immediateErr as HttpError).statusText).toBe('aborted');
    });
  });

  describe('64-bit integer string preservation', () => {
    it('preserves >53-bit unsigned and signed 64-bit decimal strings without Number precision loss', () => {
      const unsigned64 = makeSignal({
        name: 'u64_counter',
        raw: '18446744073709551615',
        raw_hex: '0xFFFFFFFFFFFFFFFF',
        physical: 1.8446744073709552e19,
        length: 64,
        signed: false,
        scale: 1,
        offset: 0,
        raw_min: '0',
        raw_max: '18446744073709551615',
      });
      const signed64 = makeSignal({
        name: 'i64_offset',
        raw: '-9223372036854775808',
        raw_hex: '0x8000000000000000',
        physical: -9.223372036854776e18,
        length: 64,
        signed: true,
        scale: 1,
        offset: 0,
        raw_min: '-9223372036854775808',
        raw_max: '9223372036854775807',
      });
      const parsed = readCanCodecDecodeResponse(
        makeDecodeResponse({ signals: [unsigned64, signed64] }),
      );

      expect(typeof parsed.signals[0].raw).toBe('string');
      expect(parsed.signals[0].raw).toBe('18446744073709551615');
      expect(parsed.signals[0].raw_min).toBe('0');
      expect(parsed.signals[0].raw_max).toBe('18446744073709551615');

      expect(typeof parsed.signals[1].raw).toBe('string');
      expect(parsed.signals[1].raw).toBe('-9223372036854775808');
      expect(parsed.signals[1].raw_min).toBe('-9223372036854775808');
      expect(parsed.signals[1].raw_max).toBe('9223372036854775807');
    });

    it('rejects numeric raw, raw_min, or raw_max values on the wire', () => {
      for (const key of ['raw', 'raw_min', 'raw_max'] as const) {
        const badSignal = { ...makeSignal(), [key]: 1600 };
        expect(() =>
          readCanCodecDecodeResponse(
            makeDecodeResponse({ signals: [badSignal as unknown as CanCodecDecodedSignal] }),
          ),
        ).toThrowError(ProtocolError);
      }
    });
  });

  describe('all decode statuses and signal states', () => {
    it('parses every valid CanCodecDecodeStatus', () => {
      const statuses: CanCodecDecodeStatus[] = [
        'decoded',
        'unmatched',
        'transfer_incomplete',
        'payload_too_short',
        'rtr_frame',
      ];
      for (const status of statuses) {
        const payload = makeDecodeResponse({
          kind: status === 'transfer_incomplete' ? 'j1939' : 'raw',
          matched: status !== 'unmatched',
          status,
          transfer_status: status === 'transfer_incomplete' ? 'aborted_by_sender' : null,
          source_id: status === 'unmatched' ? null : 'codec-1',
          filename: status === 'unmatched' ? null : 'codecs/engine.yaml',
          definition: status === 'unmatched' ? null : makeDecodeResponse().definition,
          reason: status === 'decoded' ? null : `status is ${status}`,
          signals: status === 'decoded' ? [makeSignal()] : [],
        });
        expect(readCanCodecDecodeResponse(payload)).toEqual(payload);
      }
    });

    it('parses every valid CanCodecSignalState', () => {
      const states: CanCodecSignalState[] = [
        'valid',
        'out_of_range',
        'error',
        'not_available',
        'special',
        'undefined',
      ];
      const signals = states.map((state, idx) =>
        makeSignal({
          name: `sig_${state}`,
          state,
          start_bit: idx * 8,
          length: 8,
          byte_order: idx % 2 === 0 ? 'little' : 'big',
          physical: state === 'valid' || state === 'out_of_range' ? idx * 1.5 : null,
          enum_name: state === 'valid' ? 'ON' : null,
          special_name: state === 'special' ? 'PARKED' : null,
          spn: state === 'undefined' ? null : 100 + idx,
        }),
      );
      const parsed = readCanCodecDecodeResponse(makeDecodeResponse({ signals }));
      expect(parsed.signals.map((s) => s.state)).toEqual(states);
    });
  });

  describe('structured error propagation (409, 422, 503)', () => {
    it('preserves code, message, and Q8 conflicts detail on 409 codec-conflict through fetchTransport and ActionError', async () => {
      const conflictDetail = {
        conflicts: [
          {
            network: 'CAN1',
            existing_id: 'codec-1',
            existing_file: 'codecs/engine.yaml',
            existing_definition: 'PropATp',
            incoming_file: 'overlap.yaml',
            incoming_definition: 'WildPropA',
            reason: "overlapping J1939 PGN 0xEF00 match on bus 'CAN1'",
          },
        ],
      };
      const body = {
        error: {
          code: 'codec-conflict',
          message:
            "CAN codec conflict on network 'CAN1': overlap.yaml/WildPropA overlaps codecs/engine.yaml/PropATp",
          detail: conflictDetail,
        },
      };

      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret',
        http: fetchTransport({
          baseUrl: 'http://127.0.0.1:8765/',
          token: 'secret',
          origin: 'http://127.0.0.1:8765',
          fetch: (() => Promise.resolve(jsonResponse(body, 409, 'Conflict'))) as typeof fetch,
        }),
      });

      const caught = await client
        .registerCanCodec({ network: 'CAN1', filename: 'overlap.yaml', text: 'messages: []' })
        .catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.status).toBe(409);
      expect(httpErr.message).toBe(body.error.message);
      expect(httpErr.problem?.code).toBe('codec-conflict');
      expect(httpErr.problem?.message).toBe(body.error.message);
      expect(httpErr.problem?.detail).toEqual(conflictDetail);

      // Extractor works directly on HttpError, ActionError, ServerProblem, raw envelope, and bare detail
      expect(extractCanCodecConflictDetail(httpErr)).toEqual(conflictDetail);
      const actErr = actionError(httpErr);
      expect(actErr).toBeInstanceOf(ActionError);
      expect(actErr.code).toBe('codec-conflict');
      expect(actErr.message).toBe(body.error.message);
      expect(actErr.outcome).toBe('refused');
      expect(actErr.detail).toEqual(conflictDetail);
      expect(extractCanCodecConflictDetail(actErr)).toEqual(conflictDetail);
      expect(extractCanCodecConflictDetail(httpErr.problem)).toEqual(conflictDetail);
      expect(extractCanCodecConflictDetail(body)).toEqual(conflictDetail);
      expect(extractCanCodecConflictDetail(conflictDetail)).toEqual(conflictDetail);

      // Non-matching error helpers return null / false
      expect(extractCanCodecInvalidDetail(httpErr)).toBeNull();
      expect(isCanCodecUnavailableError(httpErr)).toBe(false);
    });

    it('preserves Q4 DBC multiplexing-unsupported and generic invalid-codec details on 422', async () => {
      const muxDetail = {
        reason: 'multiplexing-unsupported',
        filename: 'mux.dbc',
        message_name: 'MuxFrame',
        signal_name: 'MuxSel',
        line: 2,
      };
      const muxBody = {
        error: {
          code: 'invalid-codec',
          message: 'mux.dbc:2: DBC signal multiplexing is not supported in v0.10.0',
          detail: muxDetail,
        },
      };

      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const pendingMux = client.registerCanCodec({
        network: 'CAN1',
        filename: 'mux.dbc',
        text: 'BO_ 768 MuxFrame: 8 ECU\n SG_ MuxSel M : 0|8@1+ (1,0) [0|0] "" ECU\n',
      });
      http
        .expectOne('api/can-codecs/register')
        .flush(muxBody, { status: 422, statusText: 'Unprocessable Entity' });

      const muxErr = (await pendingMux.catch((e: unknown) => e)) as HttpError;
      expect(muxErr).toBeInstanceOf(HttpError);
      expect(muxErr.status).toBe(422);
      expect(muxErr.problem?.code).toBe('invalid-codec');
      expect(muxErr.problem?.reason).toBe('multiplexing-unsupported');
      expect(muxErr.problem?.detail).toEqual(muxDetail);

      expect(extractCanCodecInvalidDetail(muxErr)).toEqual(muxDetail);
      const muxAct = actionError(muxErr);
      expect(muxAct.code).toBe('invalid-codec');
      expect(muxAct.detail).toEqual(muxDetail);
      expect(extractCanCodecInvalidDetail(muxAct)).toEqual(muxDetail);
      expect(extractCanCodecConflictDetail(muxErr)).toBeNull();
      expect(isCanCodecUnavailableError(muxErr)).toBe(false);

      // YAML/JSON invalid-codec detail omits message_name/signal_name/line -> normalized to null
      const yamlBody = {
        error: {
          code: 'invalid-codec',
          message: 'bad.yaml: invalid YAML syntax',
          detail: { reason: 'invalid-yaml', filename: 'bad.yaml' },
        },
      };
      const pendingYaml = client.registerCanCodec({
        network: 'CAN1',
        filename: 'bad.yaml',
        text: 'messages: [',
      });
      http
        .expectOne('api/can-codecs/register')
        .flush(yamlBody, { status: 422, statusText: 'Unprocessable Entity' });
      const yamlErr = (await pendingYaml.catch((e: unknown) => e)) as HttpError;
      expect(extractCanCodecInvalidDetail(yamlErr)).toEqual({
        reason: 'invalid-yaml',
        filename: 'bad.yaml',
        message_name: null,
        signal_name: null,
        line: null,
      });

      // Fallback when only ServerProblem.reason is populated without detail object
      expect(
        extractCanCodecInvalidDetail({
          code: 'invalid-codec',
          message: 'bad codec',
          reason: 'invalid-schema',
        }),
      ).toEqual({
        reason: 'invalid-schema',
        filename: null,
        message_name: null,
        signal_name: null,
        line: null,
      });

      http.verify();
    });

    it('preserves 503 codec-unavailable code, message, and optional detail across endpoints', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const unavailBody = {
        error: {
          code: 'codec-unavailable',
          message: 'CAN signal codec native library is unavailable',
          detail: { reason: 'abi-too-old' },
        },
      };
      const pDecode = client.decodeCanRow({
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x100,
        extended: false,
        data: '',
      });
      http
        .expectOne('api/can-codecs/decode')
        .flush(unavailBody, { status: 503, statusText: 'Service Unavailable' });

      const err = (await pDecode.catch((e: unknown) => e)) as HttpError;
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(503);
      expect(err.message).toBe('CAN signal codec native library is unavailable');
      expect(err.problem?.code).toBe('codec-unavailable');
      expect(err.problem?.message).toBe('CAN signal codec native library is unavailable');
      expect(err.problem?.detail).toEqual({ reason: 'abi-too-old' });
      expect(isCanCodecUnavailableError(err)).toBe(true);

      const actErr = actionError(err);
      expect(actErr.code).toBe('codec-unavailable');
      expect(actErr.message).toBe('CAN signal codec native library is unavailable');
      expect(actErr.detail).toEqual({ reason: 'abi-too-old' });
      expect(isCanCodecUnavailableError(actErr)).toBe(true);
      expect(isCanCodecUnavailableError(unavailBody)).toBe(true);
      expect(isCanCodecUnavailableError(new Error('network'))).toBe(false);

      // Also verify 503 with detail: null (server's default)
      const nullDetailBody = {
        error: {
          code: 'codec-unavailable',
          message: 'native library missing',
          detail: null,
        },
      };
      const pUnreg = client.unregisterCanCodec({ all: true });
      http
        .expectOne('api/can-codecs/unregister')
        .flush(nullDetailBody, { status: 503, statusText: 'Service Unavailable' });
      const errNull = (await pUnreg.catch((e: unknown) => e)) as HttpError;
      expect(errNull.status).toBe(503);
      expect(errNull.problem?.code).toBe('codec-unavailable');
      expect(errNull.problem?.message).toBe('native library missing');
      expect(errNull.problem?.detail).toBeUndefined();
      expect(isCanCodecUnavailableError(errNull)).toBe(true);

      http.verify();
    });

    it('rejects malformed conflict and invalid-codec details in strict readers and returns null in extractors', () => {
      expect(() => readCanCodecConflictDetail({ conflicts: 'not-array' })).toThrowError(
        ProtocolError,
      );
      expect(() =>
        readCanCodecConflictDetail({ conflicts: [{ network: 'CAN1', existing_file: 42 }] }),
      ).toThrowError(ProtocolError);
      expect(() => readCanCodecInvalidDetail({ reason: '' })).toThrowError(ProtocolError);
      expect(() => readCanCodecInvalidDetail({ reason: 'invalid-dbc', line: -1 })).toThrowError(
        ProtocolError,
      );

      expect(extractCanCodecConflictDetail(null)).toBeNull();
      expect(
        extractCanCodecConflictDetail({ code: 'other', detail: { conflicts: [] } }),
      ).toBeNull();
      expect(
        extractCanCodecConflictDetail({ code: 'codec-conflict', detail: { conflicts: 'bad' } }),
      ).toBeNull();
      expect(
        extractCanCodecInvalidDetail({ code: 'invalid-codec', detail: { reason: '' } }),
      ).toBeNull();
    });
  });

  describe('malformed wire response rejection', () => {
    it('rejects malformed list, register, unregister, and decode responses with ProtocolError', () => {
      // List response
      expect(() => readCanCodecsListResponse(null)).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecsListResponse({
          instance: '',
          available: true,
          reason: null,
          networks: {},
          items: [],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecsListResponse({
          instance: 'i1',
          available: true,
          reason: null,
          networks: {},
          items: [{ ...SAMPLE_CODEC_FILE, format: 'xml' }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecsListResponse({
          instance: 'i1',
          available: true,
          reason: null,
          networks: {},
          items: [{ ...SAMPLE_CODEC_FILE, source_kind: 'url' }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecsListResponse({
          instance: 'i1',
          available: true,
          reason: null,
          networks: {},
          items: [{ ...SAMPLE_CODEC_FILE, message_count: -1 }],
        }),
      ).toThrowError(ProtocolError);

      // Register response
      expect(() =>
        readCanCodecRegisterResponse({
          instance: 'i1',
          codec: SAMPLE_CODEC_FILE,
          warnings: [123],
        }),
      ).toThrowError(ProtocolError);

      // Unregister response
      expect(() =>
        readCanCodecUnregisterResponse({
          instance: 'i1',
          removed_ids: [''],
        }),
      ).toThrowError(ProtocolError);

      // Decode response
      expect(() =>
        readCanCodecDecodeResponse({ ...makeDecodeResponse(), kind: 'canfd' }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({ ...makeDecodeResponse(), status: 'mystery' }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({ ...makeDecodeResponse(), transfer_status: 'bad_status' }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          signals: [{ ...makeSignal(), state: 'bogus' }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          signals: [{ ...makeSignal(), byte_order: 'middle' }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          signals: [{ ...makeSignal(), length: 0 }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          signals: [{ ...makeSignal(), length: 65 }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          signals: [{ ...makeSignal(), physical: Number.NaN }],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          definition: { ...makeDecodeResponse().definition!, pgn: 0x40000 },
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          definition: { ...makeDecodeResponse().definition!, can_id: 0x20000000 },
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecDecodeResponse({
          ...makeDecodeResponse(),
          definition: { ...makeDecodeResponse().definition!, sa: 256 },
        }),
      ).toThrowError(ProtocolError);
    });

    it('rejects malformed wire responses when returned via GuiClient methods', async () => {
      const http = new FakeHttp();
      const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', http: http.transport });

      const p = client.decodeCanRow({
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x100,
        extended: false,
        data: '00',
      });
      http.expectOne('api/can-codecs/decode').flush({ broken: true });
      await expect(p).rejects.toThrowError(ProtocolError);
      http.verify();
    });

    it('validates codec_revision, origin, and sync_warnings across codec readers', () => {
      const configCodec: CanCodecInfo = {
        ...SAMPLE_CODEC_FILE,
        origin: 'config',
      };
      const warning = readCanCodecSyncWarning({
        network: 'CAN1',
        file: 'codecs/bad.dbc',
        code: 'invalid-codec',
        message: 'syntax error',
      });
      expect(warning.code).toBe('invalid-codec');

      const listResp = readCanCodecsListResponse({
        instance: 'i1',
        available: true,
        reason: null,
        codec_revision: 5,
        networks: { CAN1: [configCodec] },
        items: [configCodec],
        sync_warnings: [warning],
      });
      expect(listResp.codec_revision).toBe(5);
      expect(listResp.items[0].origin).toBe('config');
      expect(listResp.sync_warnings).toEqual([warning]);

      expect(() =>
        readCanCodecsListResponse({
          instance: 'i1',
          available: true,
          reason: null,
          codec_revision: -1,
          networks: {},
          items: [],
        }),
      ).toThrowError(ProtocolError);
      expect(() =>
        readCanCodecsListResponse({
          instance: 'i1',
          available: true,
          reason: null,
          networks: {},
          items: [{ ...SAMPLE_CODEC_FILE, origin: 'remote' }],
        }),
      ).toThrowError(ProtocolError);
    });
  });
});
