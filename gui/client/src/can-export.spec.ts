import { exportCan } from './can-actions';
import { createClient } from './client';
import { createFrontWithTransport } from './front';
import { ActionError } from './front-types';
import { HttpError } from './http';
import type { CanExportCreateResponse } from './can-public';
import {
  ProtocolError,
  buildCanExportDownloadPath,
  buildCanExportsPath,
  readCanExportCreateResponse,
} from './protocol-public';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';

function makeExportResponse(
  overrides: Partial<CanExportCreateResponse> = {},
): CanExportCreateResponse {
  return {
    instance: 'inst-1',
    run_id: 'inst-1-1',
    export_id: 'exp-abc123',
    filename: 'brake_test-inst-1-1.asc',
    size_bytes: 512,
    api_download_path: 'api/runs/inst-1-1/can/exports/exp-abc123',
    download_url: 'can-exports/ticket123/brake_test-inst-1-1.asc',
    scope: {
      format: 'asc',
      networks: ['CAN_A'],
      can_ids: null,
      extended: null,
      rtr: null,
      fd: null,
      pgns: null,
      sas: null,
      das: null,
      da_kind: null,
      from_ns: 1_000_000n,
      to_ns: 5_000_000n,
      on_unsupported: 'error',
    },
    report: {
      format: 'asc',
      execution: {
        complete: true,
        matched_frames: 4,
        written_frames: 4,
        skipped_frames: 0,
        first_seq: 1,
        last_seq: 4,
        first_at_ns: 1_000_000n,
        last_at_ns: 4_000_000n,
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
        omitted_source_fields: ['seq', 'network_name_per_frame'],
        assumed_target_defaults: ['header_epoch_date', 'direction_rx'],
        format_metadata: { channel_map: { '1': 'CAN_A' } },
      },
    },
    ...overrides,
  };
}

describe('CAN ASC export protocol readers & path builders', () => {
  it('builds URL-encoded export creation and download paths', () => {
    expect(buildCanExportsPath('inst-1-2')).toBe('api/runs/inst-1-2/can/exports');
    expect(buildCanExportsPath('run/a b')).toBe('api/runs/run%2Fa%20b/can/exports');
    expect(buildCanExportDownloadPath('inst-1-2', 'exp/1')).toBe(
      'api/runs/inst-1-2/can/exports/exp%2F1',
    );
  });

  it('strictly validates CanExportCreateResponse and rejects malformed wire shapes', () => {
    const sample = makeExportResponse();
    expect(readCanExportCreateResponse(sample)).toEqual(sample);

    // Populated gaps and conversion loss
    const lossy = makeExportResponse({
      report: {
        ...sample.report,
        source_gaps: {
          may_have_gaps: true,
          clean_close: false,
          requested_evicted: true,
          matching_networks_have_untimed_drops: true,
          matching_networks_untimed_dropped: 2,
          recording_dropped_frames: 10,
          recording_untimed_dropped: 2,
          affected_networks: [
            {
              network: 'CAN_A',
              dropped_frames: 10,
              dropped_from_ns: 0n,
              dropped_before_ns: 500_000n,
              untimed_dropped: 2,
              evicted_in_scope: true,
            },
          ],
        },
        conversion: {
          has_value_or_frame_loss: true,
          value_losses: { timestamp_sub_us_rounded: 2 },
          skipped_frames: 1,
          skipped_reasons: { negative_timestamp: 1 },
          omitted_source_fields: ['seq'],
          assumed_target_defaults: ['header_epoch_date'],
          format_metadata: { channel_map: { '1': 'CAN_A' } },
        },
      },
    });
    expect(readCanExportCreateResponse(lossy)).toEqual(lossy);

    // Reject bad fields
    expect(() => readCanExportCreateResponse({ ...sample, size_bytes: -1 })).toThrow(ProtocolError);
    expect(() =>
      readCanExportCreateResponse({
        ...sample,
        scope: { ...sample.scope, format: 'blf' },
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      readCanExportCreateResponse({
        ...sample,
        scope: { ...sample.scope, on_unsupported: 'ignore' },
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      readCanExportCreateResponse({
        ...sample,
        report: {
          ...sample.report,
          execution: { ...sample.report.execution, first_seq: 0 },
        },
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      readCanExportCreateResponse({
        ...sample,
        report: {
          ...sample.report,
          conversion: { ...sample.report.conversion, value_losses: { bad: -1 } },
        },
      }),
    ).toThrow(ProtocolError);
  });
});

describe('GuiClient.createCanExport & Front.exportCan', () => {
  it('sends POST api/runs/{run_id}/can/exports with body, signal, and timeoutMs', async () => {
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
    });

    const ac = new AbortController();
    const pending = client.createCanExport(
      'inst-1-1',
      { networks: ['CAN_A'], from_ms: 1, to_ms: 5, on_unsupported: 'skip' },
      { signal: ac.signal, timeoutMs: 45_000 },
    );
    const req = http.expectOne('api/runs/inst-1-1/can/exports');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      networks: ['CAN_A'],
      from_ms: 1,
      to_ms: 5,
      on_unsupported: 'skip',
    });
    expect(req.request.signal).toBe(ac.signal);
    expect(req.request.timeoutMs).toBe(45_000);

    const sample = makeExportResponse();
    req.flush(sample);
    await expect(pending).resolves.toEqual(sample);

    // Default empty body when request omitted
    const pDefault = client.createCanExport('inst-1-2');
    const req2 = http.expectOne('api/runs/inst-1-2/can/exports');
    expect(req2.request.body).toEqual({});
    req2.flush(makeExportResponse({ run_id: 'inst-1-2' }));
    await expect(pDefault).resolves.toMatchObject({ run_id: 'inst-1-2' });

    client.close();
  });

  it('Front.exportCan maps success, server refusal ActionError, and AbortSignal cancellation', async () => {
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'tok',
      autoConnect: false,
      http: http.transport,
      socket: sockets.factory,
    });

    // 1. Success
    const pOk = exportCan(front, 'inst-1-1', { format: 'asc' });
    const reqOk = http.expectOne('api/runs/inst-1-1/can/exports');
    const sample = makeExportResponse();
    reqOk.flush(sample);
    await expect(pOk).resolves.toEqual(sample);

    // 2. Server refusal (422 export-format-error) -> ActionError with code & detail
    const pErr = exportCan(front, 'inst-1-1', { on_unsupported: 'error' });
    http.expectOne('api/runs/inst-1-1/can/exports').fail(
      HttpError.from(422, 'Unprocessable Entity', {
        error: {
          code: 'export-format-error',
          message: 'negative timestamp cannot be written to ASC',
          detail: { run_id: 'inst-1-1', format: 'asc' },
        },
      }),
    );
    await expect(pErr).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === 'export-format-error' &&
        err.outcome === 'refused' &&
        (err.detail as { format?: string } | undefined)?.format === 'asc',
    );

    // 3. Pre-aborted signal -> rejects immediately without HTTP call
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(exportCan(front, 'inst-1-1', {}, { signal: preAborted.signal })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionError && err.code === 'aborted' && err.outcome === 'refused',
    );
    expect(http.requests).toHaveLength(0);

    // 4. In-flight abort -> maps HttpError aborted to ActionError('aborted')
    const ac = new AbortController();
    const pAbort = exportCan(front, 'inst-1-1', {}, { signal: ac.signal });
    const reqAbort = http.expectOne('api/runs/inst-1-1/can/exports');
    ac.abort();
    reqAbort.fail(new HttpError(0, 'aborted', null, false));
    await expect(pAbort).rejects.toSatisfy(
      (err: unknown) => err instanceof ActionError && err.code === 'aborted',
    );

    front.close();
  });
});
