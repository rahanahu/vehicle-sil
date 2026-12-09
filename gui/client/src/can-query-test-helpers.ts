import { CAN_FLAG_EXTENDED, CanFrame, createLazyCanFrame } from './can';
import { CanQueryFrameItem, CanRetention } from './protocol';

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
    oldest_at_ns: 0,
    latest_at_ns: 1_000_000_000,
    oldest_ms: 0,
    latest_ms: 1_000,
    ...overrides,
  };
}

export function makeQueryItem(seq: number, atMs = seq * 1.0): CanQueryFrameItem {
  return {
    seq,
    at_ns: Math.round(atMs * 1_000_000),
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
