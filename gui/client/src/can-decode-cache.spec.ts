import {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  DEFAULT_DECODE_CACHE_MAX_ENTRIES,
  MAX_DECODE_BATCH_ITEMS,
  createCanRowDecodeCache,
  j1939RowDecodeKey,
  rawCanRowDecodeKey,
} from './can-public';
import type {
  CanCodecDecodeBatchRequest,
  CanCodecDecodeBatchResponse,
  CanRowDecodeBatchClient,
} from './can-public';
import type { CanRowDecodeSummary } from './index';

function makeSummary(name: string, val = 10): CanRowDecodeSummary {
  return {
    status: 'decoded',
    transfer_status: null,
    source_id: 'codec-1',
    message_name: name,
    total_signals: 1,
    error_count: 0,
    signals: [{ name: 'sig', state: 'valid', physical: val, unit: 'rpm', label: null }],
  };
}

describe('CanRowDecodeCache', () => {
  it('exports documented bounded constants and generates collision-free NUL-delimited keys', () => {
    expect(DEFAULT_DECODE_CACHE_MAX_ENTRIES).toBe(8192);
    expect(MAX_DECODE_BATCH_ITEMS).toBe(500);

    const kStd = rawCanRowDecodeKey('CAN1', 0x100, 0, '01 02');
    expect(kStd).toContain('\0');
    expect(kStd).not.toBe(rawCanRowDecodeKey('CAN1', 0x100, CAN_FLAG_EXTENDED, '0102'));
    expect(kStd).toBe(rawCanRowDecodeKey('CAN1', 0x100, 0, '0102'));
    expect(rawCanRowDecodeKey('CAN1', 0x100, CAN_FLAG_RTR, '')).not.toBe(
      rawCanRowDecodeKey('CAN1', 0x100, 0, ''),
    );
    expect(rawCanRowDecodeKey('CAN1', 0x100, CAN_FLAG_FD, 'AA')).not.toBe(
      rawCanRowDecodeKey('CAN1', 0x100, 0, 'AA'),
    );
    // Even adversarial network names containing colons or NUL bytes cannot collide
    expect(rawCanRowDecodeKey('A:B', 0x100, 0, 'AA')).not.toBe(
      rawCanRowDecodeKey('A', 0x100, 0, 'AA'),
    );
    expect(rawCanRowDecodeKey('CAN1\x00256', 0, 0, 'AA')).not.toBe(
      rawCanRowDecodeKey('CAN1', 256, 0, 'AA'),
    );

    // J1939 distinguishes SA, DA, PGN presence, and transfer status on the same payload
    expect(j1939RowDecodeKey('CAN1', true, 0xf004, 0x00, null, 'complete', 'AABB')).not.toBe(
      j1939RowDecodeKey('CAN1', true, 0xf004, 0x01, null, 'complete', 'AABB'),
    );
    expect(j1939RowDecodeKey('CAN1', true, 0xf004, 0x00, 0x20, 'complete', 'AABB')).not.toBe(
      j1939RowDecodeKey('CAN1', true, 0xf004, 0x00, 0x21, 'complete', 'AABB'),
    );
    expect(j1939RowDecodeKey('CAN1', true, 0xf004, 0x00, null, 'incomplete', 'AABB')).not.toBe(
      j1939RowDecodeKey('CAN1', true, 0xf004, 0x00, null, 'complete', 'AABB'),
    );
    expect(j1939RowDecodeKey('CAN1', false, null, 0x00, null, 'orphan', 'AABB')).not.toBe(
      j1939RowDecodeKey('CAN1', true, 0, 0x00, null, 'orphan', 'AABB'),
    );
  });

  it('rejects stale codec_revision and pre-clear responses across concurrent races', async () => {
    const cache = createCanRowDecodeCache();
    cache.syncCodecs({
      codec_revision: 1,
      available: true,
      items: [
        {
          id: 'c1',
          network: 'CAN1',
          filename: 'a.yaml',
          format: 'yaml',
          source_kind: 'file',
          origin: 'user',
          file: 'a.yaml',
          message_count: 1,
          raw_count: 1,
          j1939_count: 0,
        },
      ],
    });

    let resolveInFlight!: (val: CanCodecDecodeBatchResponse) => void;
    const sentRequests: CanCodecDecodeBatchRequest[] = [];
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: (req) => {
        sentRequests.push(req);
        return new Promise<CanCodecDecodeBatchResponse>((resolve) => {
          resolveInFlight = resolve;
        });
      },
    };

    const frame = {
      network: 'CAN1',
      id: 0x100,
      extended: false,
      rtr: false,
      fd: false,
      dataHex: '0102030405060708',
    };
    const p = cache.ensureBatch([{ kind: 'raw', frame }], client);
    expect(sentRequests).toHaveLength(1);

    // Concurrent unregister -> register advances revision to 2 via another path before p settles
    expect(cache.observeRevision(2)).toBe(true);
    expect(cache.observeRevision(1)).toBe(false);

    // Delayed batch response at rev=1 must NOT poison rev=2 cache
    resolveInFlight({ codec_revision: 1, items: [makeSummary('OldMsg', 999)] });
    await p;
    expect(cache.state().revision).toBe(2);
    expect(cache.getFrame(frame)).toBeUndefined();

    // Fresh response at rev=3 clears rev=2 and stores the new summary
    const p2 = cache.ensureBatch([{ kind: 'raw', frame }], client, { maxSignals: 4 });
    expect(sentRequests[1].max_signals).toBe(4);
    resolveInFlight({ codec_revision: 3, items: [makeSummary('NewMsg', 42)] });
    await p2;
    expect(cache.state().revision).toBe(3);
    expect(cache.getFrame(frame)?.message_name).toBe('NewMsg');

    // Explicit clear() advances generation epoch and discards any response from before clear()
    const frame2 = { ...frame, id: 0x101 };
    const p3 = cache.ensureBatch([{ kind: 'raw', frame: frame2 }], client);
    cache.clear();
    expect(cache.state().size).toBe(0);
    resolveInFlight({ codec_revision: 3, items: [makeSummary('StaleBeforeClear', 7)] });
    await p3;
    expect(cache.getFrame(frame2)).toBeUndefined();
  });

  it('skips batch RPC on networks with 0 codecs and deduplicates REST+WS entries with LRU cap', async () => {
    const cache = createCanRowDecodeCache({ maxEntries: 3 });
    cache.syncCodecs({
      codec_revision: 1,
      available: true,
      items: [
        {
          id: 'c1',
          network: 'CAN1',
          filename: 'a.yaml',
          format: 'yaml',
          source_kind: 'file',
          origin: 'config',
          file: 'a.yaml',
          message_count: 1,
          raw_count: 1,
          j1939_count: 0,
        },
      ],
    });

    const summary = makeSummary('Eng', 1500);
    cache.ingestFramesResponse({
      codec_revision: 1,
      retention: {
        available: true,
        recording: true,
        closed: false,
        clean_close: false,
        max_bytes: 1024,
        retained_bytes: 64,
        chunk_count: 1,
        total_frames: 1,
        retained_frames: 1,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 1,
        oldest_at_ns: 0n,
        latest_at_ns: 0n,
        oldest_ms: 0,
        latest_ms: 0,
      },
      networks: ['CAN1'],
      items: [
        {
          seq: 1,
          at_ns: 0n,
          at_ms: 0,
          network: 'CAN1',
          id: 0x100,
          id_hex: '0x100',
          extended: false,
          dlc: 8,
          data: 'AABBCCDDEEFF0011',
          rtr: false,
          fd: false,
          j1939: null,
          decode: summary,
        },
      ],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });

    let calls = 0;
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        calls += 1;
        return { codec_revision: 1, items: req.items.map(() => null) };
      },
    };

    // Row from REST hit + row from uncodec'd CAN2 -> zero RPCs
    await cache.ensureBatch(
      [
        {
          kind: 'raw',
          frame: {
            network: 'CAN1',
            id: 0x100,
            extended: false,
            rtr: false,
            fd: false,
            dataHex: 'AABBCCDDEEFF0011',
          },
        },
        {
          kind: 'raw',
          frame: {
            network: 'CAN2',
            id: 0x200,
            extended: false,
            rtr: false,
            fd: false,
            dataHex: '00',
          },
        },
      ],
      client,
    );
    expect(calls).toBe(0);

    // LRU cap enforcement (maxEntries = 3)
    await cache.ensureBatch(
      [
        {
          kind: 'raw',
          frame: { network: 'CAN1', id: 1, extended: false, rtr: false, fd: false, dataHex: '01' },
        },
        {
          kind: 'raw',
          frame: { network: 'CAN1', id: 2, extended: false, rtr: false, fd: false, dataHex: '02' },
        },
        {
          kind: 'raw',
          frame: { network: 'CAN1', id: 3, extended: false, rtr: false, fd: false, dataHex: '03' },
        },
      ],
      client,
    );
    expect(calls).toBe(1);
    expect(cache.state().size).toBe(3);
  });

  it('does not leak inFlightKeys across multi-slice revision bumps and preserves concurrent sibling batches (B-B3)', async () => {
    const codecInfo = {
      id: 'c1',
      network: 'CAN1',
      filename: 'a.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'user' as const,
      file: 'a.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    const cache = createCanRowDecodeCache();
    cache.syncCodecs({ codec_revision: 1, available: true, items: [codecInfo] });

    const candidates = Array.from({ length: 505 }, (_, i) => ({
      kind: 'raw' as const,
      frame: {
        network: 'CAN1',
        id: 0x100 + i,
        extended: false,
        rtr: false,
        fd: false,
        dataHex: '01020304',
      },
    }));

    let sliceIdx = 0;
    const retryCounts: number[] = [];
    const multiSliceClient: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        sliceIdx += 1;
        if (sliceIdx === 1) {
          // Revision bumps between slice 1 and slice 2
          return { codec_revision: 2, items: req.items.map(() => null) };
        }
        if (sliceIdx === 2) {
          // Slice 2 fails transiently; keys under rev=2 must not get stuck in inFlightKeys
          throw new Error('transient error');
        }
        retryCounts.push(req.items.length);
        return { codec_revision: 2, items: req.items.map(() => null) };
      },
    };

    await cache.ensureBatch(candidates, multiSliceClient);
    await cache.ensureBatch([candidates[504]], multiSliceClient);
    expect(retryCounts).toEqual([1]);

    // Concurrent rev=2 batches after starting at rev=1 must NOT abort each other
    const siblingCache = createCanRowDecodeCache();
    siblingCache.syncCodecs({ codec_revision: 1, available: true, items: [codecInfo] });
    let resolveA!: (v: CanCodecDecodeBatchResponse) => void;
    let resolveB!: (v: CanCodecDecodeBatchResponse) => void;
    let aborts = 0;
    const siblingClient: CanRowDecodeBatchClient = {
      decodeCanBatch: (req, opts) => {
        opts?.signal?.addEventListener('abort', () => {
          aborts += 1;
        });
        return new Promise((resolve) => {
          if (req.items[0].kind === 'raw' && req.items[0].can_id === 0x501) resolveA = resolve;
          else resolveB = resolve;
        });
      },
    };
    const pA = siblingCache.ensureBatch(
      [
        {
          kind: 'raw',
          frame: {
            network: 'CAN1',
            id: 0x501,
            extended: false,
            rtr: false,
            fd: false,
            dataHex: '01',
          },
        },
      ],
      siblingClient,
    );
    const pB = siblingCache.ensureBatch(
      [
        {
          kind: 'raw',
          frame: {
            network: 'CAN1',
            id: 0x502,
            extended: false,
            rtr: false,
            fd: false,
            dataHex: '02',
          },
        },
      ],
      siblingClient,
    );
    resolveA({
      codec_revision: 2,
      items: [
        {
          status: 'decoded',
          transfer_status: null,
          source_id: 's',
          message_name: 'A_v2',
          total_signals: 1,
          error_count: 0,
          signals: [],
        },
      ],
    });
    await pA;
    resolveB({
      codec_revision: 2,
      items: [
        {
          status: 'decoded',
          transfer_status: null,
          source_id: 's',
          message_name: 'B_v2',
          total_signals: 1,
          error_count: 0,
          signals: [],
        },
      ],
    });
    await pB;
    expect(aborts).toBe(0);
    expect(
      siblingCache.getFrame({
        network: 'CAN1',
        id: 0x501,
        extended: false,
        rtr: false,
        fd: false,
        dataHex: '01',
      })?.message_name,
    ).toBe('A_v2');
    expect(
      siblingCache.getFrame({
        network: 'CAN1',
        id: 0x502,
        extended: false,
        rtr: false,
        fd: false,
        dataHex: '02',
      })?.message_name,
    ).toBe('B_v2');
  });

  it('stops remaining >500-item slices on clear() or codec removal and prunes removed bus entries (Finding B1)', async () => {
    const codecA = {
      id: 'cA',
      network: 'busA',
      filename: 'a.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'user' as const,
      file: 'a.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    const codecB = { ...codecA, id: 'cB', network: 'busB', filename: 'b.yaml', file: 'b.yaml' };

    const makeCandidates = (network: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        kind: 'raw' as const,
        frame: {
          network,
          id: 0x100 + i,
          extended: false,
          rtr: false,
          fd: false,
          dataHex: '01020304',
        },
      }));

    // 1. clear() during slice 1 aborts slice 1 and does NOT fire slices 2..3 or repopulate the cache
    const cache1 = createCanRowDecodeCache();
    cache1.syncCodecs({ codec_revision: 1, available: true, items: [codecA] });
    let calls1 = 0;
    const abortAwareClient1: CanRowDecodeBatchClient = {
      decodeCanBatch: (_req, opts) => {
        calls1 += 1;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
          if (calls1 === 1) {
            queueMicrotask(() => cache1.clear());
          }
        });
      },
    };
    await cache1.ensureBatch(makeCandidates('busA', 1250), abortAwareClient1);
    expect(calls1).toBe(1);
    expect(cache1.state().size).toBe(0);

    // 2. syncCodecs removing all codecs during slice 1 aborts slice 1 and stops slices 2..3
    const cache2 = createCanRowDecodeCache();
    cache2.syncCodecs({ codec_revision: 1, available: true, items: [codecA] });
    let calls2 = 0;
    const abortAwareClient2: CanRowDecodeBatchClient = {
      decodeCanBatch: (_req, opts) => {
        calls2 += 1;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
          if (calls2 === 1) {
            queueMicrotask(() =>
              cache2.syncCodecs({ codec_revision: 2, available: true, items: [] }),
            );
          }
        });
      },
    };
    await cache2.ensureBatch(makeCandidates('busA', 1250), abortAwareClient2);
    expect(calls2).toBe(1);
    expect(cache2.state().size).toBe(0);

    // 3. syncCodecs removing busA while busB stays active at rev 2 skips busA in slices 2..3
    const cache3 = createCanRowDecodeCache();
    cache3.syncCodecs({ codec_revision: 1, available: true, items: [codecA, codecB] });
    let calls3 = 0;
    const client3: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        calls3 += 1;
        if (calls3 === 1) {
          cache3.syncCodecs({ codec_revision: 2, available: true, items: [codecB] });
        }
        return { codec_revision: 2, items: req.items.map(() => null) };
      },
    };
    await cache3.ensureBatch(makeCandidates('busA', 1250), client3);
    expect(calls3).toBe(1);
    expect(cache3.state().size).toBe(0);

    // 4. syncCodecs removing busA without revision change still prunes cached busA entries while keeping busB
    cache3.syncCodecs({ codec_revision: 3, available: true, items: [codecA, codecB] });
    await cache3.ensureBatch([...makeCandidates('busA', 1), ...makeCandidates('busB', 1)], {
      decodeCanBatch: async (req) => ({
        codec_revision: 3,
        items: req.items.map((it) => ({
          status: 'decoded' as const,
          transfer_status: null,
          source_id: 's',
          message_name: `MSG_${it.network}`,
          total_signals: 1,
          error_count: 0,
          signals: [],
        })),
      }),
    });
    expect(cache3.getFrame(makeCandidates('busA', 1)[0].frame)?.message_name).toBe('MSG_busA');
    expect(cache3.getFrame(makeCandidates('busB', 1)[0].frame)?.message_name).toBe('MSG_busB');
    cache3.syncCodecs({ codec_revision: 3, available: true, items: [codecB] });
    expect(cache3.getFrame(makeCandidates('busA', 1)[0].frame)).toBeUndefined();
    expect(cache3.getFrame(makeCandidates('busB', 1)[0].frame)?.message_name).toBe('MSG_busB');
  });
});
