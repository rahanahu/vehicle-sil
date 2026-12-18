import { describe, expect, it, vi } from 'vitest';
import type { CanJ1939MessageItem, CanRowDecodeSummary } from '@vehicle-sil/gui-client';
import {
  CAN_FLAG_EXTENDED,
  createLazyCanFrame,
  type CanCodecDecodeBatchRequest,
  type CanCodecDecodeBatchResponse,
  type CanCodecInfo,
  type CanQueryController,
  type CanRowDecodeBatchClient,
} from '@vehicle-sil/gui-client/can';
import { CanRowDecodeController, MAX_VISIBLE_BATCH_SLICE } from './can-row-decode';

function makeCodecInfo(overrides: Partial<CanCodecInfo> = {}): CanCodecInfo {
  return {
    id: 'c1',
    network: 'CAN1',
    filename: 'a.yaml',
    format: 'yaml',
    source_kind: 'file',
    origin: 'user',
    file: 'a.yaml',
    message_count: 1,
    raw_count: 0,
    j1939_count: 1,
    ...overrides,
  };
}

function makeJ1939Message(overrides: Partial<CanJ1939MessageItem> = {}): CanJ1939MessageItem {
  return {
    seq: 1,
    first_seq: 1,
    last_seq: 1,
    at_ns: 10_000_000n,
    at_ms: 10,
    started_at_ns: 10_000_000n,
    started_at_ms: 10,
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
    data: '0000000000000000',
    ...overrides,
  };
}

describe('CanRowDecodeController', () => {
  it('B-B1: clears stale wire msg.decode on codec unregister even when another bus keeps codecs active', () => {
    const batchCalls: CanCodecDecodeBatchRequest[] = [];
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        batchCalls.push(req);
        return { codec_revision: 2, items: [null] };
      },
    };

    const ctrl = new CanRowDecodeController(client);
    const rev1Summary: CanRowDecodeSummary = {
      status: 'decoded',
      transfer_status: null,
      source_id: 'c1',
      message_name: 'StaleJ1939_Rev1',
      total_signals: 1,
      error_count: 0,
      signals: [{ name: 'Spd', state: 'valid', physical: 100, unit: 'rpm', label: null }],
    };
    const msg = makeJ1939Message({ decode: rev1Summary });

    ctrl.syncCodecsList({
      codec_revision: 1,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN1: [makeCodecInfo()], CAN2: [makeCodecInfo({ id: 'c2', network: 'CAN2' })] },
      items: [makeCodecInfo(), makeCodecInfo({ id: 'c2', network: 'CAN2' })],
    });
    ctrl.cache.ingestJ1939Response({ codec_revision: 1, items: [msg] });
    expect(ctrl.summaryForJ1939(msg)?.message_name).toBe('StaleJ1939_Rev1');

    // Unregister CAN1 codec while CAN2 stays active -> rev=2 clears stale CAN1 summary immediately
    ctrl.syncCodecsList({
      codec_revision: 2,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN2: [makeCodecInfo({ id: 'c2', network: 'CAN2' })] },
      items: [makeCodecInfo({ id: 'c2', network: 'CAN2' })],
    });
    expect(ctrl.hasCodecs()).toBe(true);
    expect(ctrl.summaryForJ1939(msg)).toBeNull();

    ctrl.ensureVisibleJ1939([msg]);
    expect(batchCalls.length).toBe(0); // CAN1 no longer active -> zero decode-batch RPCs

    ctrl.dispose();
  });

  it('B-B1: syncRevision(rev + 1) on codec replace clears wire msg.decode and re-fetches via ensureVisibleJ1939', async () => {
    const rev2Summary: CanRowDecodeSummary = {
      status: 'decoded',
      transfer_status: null,
      source_id: 'c1-v2',
      message_name: 'ReplacedJ1939_Rev2',
      total_signals: 1,
      error_count: 0,
      signals: [{ name: 'Spd', state: 'valid', physical: 2500, unit: 'rpm', label: null }],
    };
    const batchCalls: CanCodecDecodeBatchRequest[] = [];
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req): Promise<CanCodecDecodeBatchResponse> => {
        batchCalls.push(req);
        return { codec_revision: 2, items: [rev2Summary] };
      },
    };

    const ctrl = new CanRowDecodeController(client);
    const rev1Summary: CanRowDecodeSummary = {
      status: 'decoded',
      transfer_status: null,
      source_id: 'c1-v1',
      message_name: 'OldJ1939_Rev1',
      total_signals: 1,
      error_count: 0,
      signals: [{ name: 'Spd', state: 'valid', physical: 100, unit: 'rpm', label: null }],
    };
    const msg = makeJ1939Message({ decode: rev1Summary });

    ctrl.syncCodecsList({
      codec_revision: 1,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN1: [makeCodecInfo()] },
      items: [makeCodecInfo()],
    });
    ctrl.cache.ingestJ1939Response({ codec_revision: 1, items: [msg] });
    expect(ctrl.summaryForJ1939(msg)?.message_name).toBe('OldJ1939_Rev1');

    // Replace codec on CAN1: revision advances 1 -> 2; must never fall back to stale wire msg.decode
    expect(ctrl.syncRevision(2)).toBe(true);
    expect(ctrl.summaryForJ1939(msg)).toBeNull();

    // Trigger visible J1939 re-fetch -> populates rev=2 summary
    ctrl.ensureVisibleJ1939([msg]);
    await vi.waitFor(() => {
      expect(ctrl.summaryForJ1939(msg)?.message_name).toBe('ReplacedJ1939_Rev2');
    });
    expect(batchCalls.length).toBe(1);
    expect(batchCalls[0].items[0]).toMatchObject({ kind: 'j1939', network: 'CAN1', pgn: 0xf004 });

    ctrl.dispose();
  });

  it('caps visible batch requests to MAX_VISIBLE_BATCH_SLICE and forwards inline decode toggle to CanQueryController', async () => {
    const batchSizes: number[] = [];
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        batchSizes.push(req.items.length);
        return { codec_revision: 1, items: req.items.map(() => null) };
      },
    };
    const inlineHistory: boolean[] = [];
    const mockQuery = {
      setInlineDecode: (enabled: boolean) => inlineHistory.push(enabled),
    } as unknown as CanQueryController;

    const ctrl = new CanRowDecodeController(client);
    ctrl.attachQueryController(mockQuery);
    expect(inlineHistory).toEqual([false]);

    ctrl.syncCodecsList({
      codec_revision: 1,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN1: [makeCodecInfo({ raw_count: 1 })] },
      items: [makeCodecInfo({ raw_count: 1 })],
    });
    expect(inlineHistory).toEqual([false, true]);

    const frames = Array.from({ length: 200 }, (_, i) =>
      createLazyCanFrame(
        {
          seq: i + 1,
          atMs: i,
          deltaMs: 1,
          netIdx: 0,
          id: 0x100 + i,
          flags: 0,
          dlc: 8,
          dataHex: '0102030405060708',
        },
        ['CAN1'],
      ),
    );
    ctrl.ensureVisibleFrames(frames, 'raw', { start: 0, end: 200 });
    await vi.waitFor(() => expect(batchSizes.length).toBe(1));
    expect(batchSizes[0]).toBe(MAX_VISIBLE_BATCH_SLICE);

    // TP CM (0xEC00) in degraded J1939 frame mode stays raw candidate rather than j1939
    const tpCm = createLazyCanFrame(
      {
        seq: 999,
        atMs: 500,
        deltaMs: 1,
        netIdx: 0,
        id: 0x1cecff00,
        flags: CAN_FLAG_EXTENDED,
        dlc: 8,
        dataHex: '20090002FFCAFE00',
      },
      ['CAN1'],
    );
    const seenKinds: string[] = [];
    const kindClient: CanRowDecodeBatchClient = {
      decodeCanBatch: async (req) => {
        seenKinds.push(...req.items.map((item) => item.kind));
        return { codec_revision: 1, items: req.items.map(() => null) };
      },
    };
    const ctrl2 = new CanRowDecodeController(kindClient);
    ctrl2.syncCodecsList({
      codec_revision: 1,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN1: [makeCodecInfo()] },
      items: [makeCodecInfo()],
    });
    ctrl2.ensureVisibleFrames([tpCm], 'j1939', { start: 0, end: 1 });
    await vi.waitFor(() => expect(seenKinds).toEqual(['raw']));

    ctrl.dispose();
    ctrl2.dispose();
  });

  it('ignores out-of-order stale syncCodecsList responses with older codec_revision', () => {
    const client: CanRowDecodeBatchClient = {
      decodeCanBatch: async () => ({ codec_revision: 2, items: [] }),
    };
    const inlineHistory: boolean[] = [];
    const mockQuery = {
      setInlineDecode: (enabled: boolean) => inlineHistory.push(enabled),
    } as unknown as CanQueryController;

    const ctrl = new CanRowDecodeController(client);
    ctrl.attachQueryController(mockQuery);
    expect(inlineHistory).toEqual([false]);

    ctrl.syncCodecsList({
      codec_revision: 2,
      instance: 'inst',
      available: true,
      reason: null,
      networks: { CAN1: [makeCodecInfo()] },
      items: [makeCodecInfo()],
    });
    expect(ctrl.hasCodecs()).toBe(true);
    expect(inlineHistory).toEqual([false, true]);
    expect(ctrl.cache.state().revision).toBe(2);

    // Late rev=1 empty response must not flip hasCodecs or disable inline decode
    ctrl.syncCodecsList({
      codec_revision: 1,
      instance: 'inst',
      available: true,
      reason: null,
      networks: {},
      items: [],
    });
    expect(ctrl.hasCodecs()).toBe(true);
    expect(inlineHistory).toEqual([false, true]);
    expect(ctrl.cache.state().revision).toBe(2);
    expect(ctrl.cache.shouldDecodeNetwork('CAN1')).toBe(true);

    ctrl.dispose();
  });
});
