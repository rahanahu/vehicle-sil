import { CAN_FLAG_EXTENDED, CanFrame, createLazyCanFrame } from './can';
import {
  CanFramesQueryResponse,
  CanJ1939MessageItem,
  CanJ1939MessagesResponse,
  CanQueryFrameItem,
  CanRetention,
} from './protocol';

export function makeRetention(overrides: Partial<CanRetention> = {}): CanRetention {
  return {
    available: true,
    recording: true,
    closed: false,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 131_072,
    chunk_count: 2,
    total_frames: 1_000,
    retained_frames: 1_000,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 1_000,
    oldest_at_ns: 0n,
    latest_at_ns: 1_000_000_000n,
    oldest_ms: 0,
    latest_ms: 1_000,
    ...overrides,
  };
}

export function makeQueryItem(seq: number, atMs = seq * 1.0): CanQueryFrameItem {
  return {
    seq,
    at_ns: BigInt(Math.round(atMs * 1_000_000)),
    at_ms: atMs,
    network: 'J1939_CAN',
    id: 0x0cf00400,
    id_hex: '0x0CF00400',
    extended: true,
    dlc: 8,
    data: '0102030405060708',
    rtr: false,
    fd: false,
    j1939: {
      priority: 3,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      pdu1: false,
    },
  };
}

export function makeSeedFrame(seq: number, atMs = seq * 1.0): CanFrame {
  return createLazyCanFrame(
    {
      seq,
      atMs,
      deltaMs: null,
      netIdx: 0,
      id: 0x0cf00400,
      flags: CAN_FLAG_EXTENDED,
      dlc: 8,
      dataHex: '0102030405060708',
    },
    ['J1939_CAN'],
  );
}

/** Builds a `CanFramesQueryResponse` with standard defaults for `can-query*.spec.ts`. */
export function makeFramesResp(
  items: CanQueryFrameItem[],
  overrides: Partial<CanFramesQueryResponse> = {},
): CanFramesQueryResponse {
  return {
    retention: makeRetention(),
    networks: ['J1939_CAN'],
    items,
    has_more: false,
    scan_limited: false,
    cursor_seq: null,
    scanned_chunks: 1,
    skipped_chunks: 0,
    total_chunks_in_range: 1,
    requested_evicted: false,
    ...overrides,
  };
}

/** Builds a `CanJ1939MessageItem` with single-frame defaults. */
export function makeJ1939Item(
  seq: number,
  atMs = seq * 1.0,
  overrides: Partial<CanJ1939MessageItem> = {},
): CanJ1939MessageItem {
  const atNs = BigInt(Math.round(atMs * 1_000_000));
  return {
    seq,
    first_seq: seq,
    last_seq: seq,
    at_ns: atNs,
    at_ms: atMs,
    started_at_ns: atNs,
    started_at_ms: atMs,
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
    data: '0102030405060708',
    ...overrides,
  };
}

/** Builds a `CanJ1939MessagesResponse` with standard defaults for `can-query*.spec.ts`. */
export function makeJ1939MessagesResp(
  items: CanJ1939MessageItem[],
  overrides: Partial<CanJ1939MessagesResponse> = {},
): CanJ1939MessagesResponse {
  return {
    retention: makeRetention(),
    networks: ['CAN1'],
    items,
    has_more: false,
    scan_limited: false,
    cursor_at_ns: null,
    cursor_seq: null,
    scanned_chunks: 1,
    skipped_chunks: 0,
    total_chunks_in_range: 1,
    requested_evicted: false,
    skipped_non_j1939_frames: 0,
    ...overrides,
  };
}

/** Flushes queued microtask continuations without scheduling a macrotask timer. */
export async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}
