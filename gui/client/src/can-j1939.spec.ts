import {
  J1939_DECODE_CACHE_CAPACITY,
  clearJ1939DecodeCache,
  decodeJ1939Cached,
  decodeJ1939Id,
  formatCanDataHex,
  formatCanIdHex,
  formatCanIdHexCached,
  getJ1939DecodeCacheSize,
  parseCanHexId,
} from './can-j1939';

describe('can-j1939', () => {
  it('decodes PDU2 identifiers with no destination address (da=null, daKind=none)', () => {
    // EEC1: priority 3, PF 0xF0, PS 0x04, SA 0x00 -> PGN 0xF004
    const decoded = decodeJ1939Id(0x0cf00400);
    expect(decoded).toEqual({
      priority: 3,
      pgn: 0xf004,
      pgnHex: '0xF004',
      sa: 0x00,
      saHex: '0x00',
      da: null,
      daHex: null,
      daKind: 'none',
      pdu1: false,
    });

    // Boundary PF == 240 (0xF0), PS == 0xFF must still be PDU2 (da=null, daKind='none')
    const boundary = decodeJ1939Id(0x18f0ff21);
    expect(boundary).toEqual({
      priority: 6,
      pgn: 0xf0ff,
      pgnHex: '0xF0FF',
      sa: 0x21,
      saHex: '0x21',
      da: null,
      daHex: null,
      daKind: 'none',
      pdu1: false,
    });
  });

  it('decodes PDU1 specific-destination identifiers (da=PS, daKind=specific)', () => {
    // Request PGN 0xEA00 to DA 0x17 from SA 0x00, priority 6
    const decoded = decodeJ1939Id(0x18ea1700);
    expect(decoded).toEqual({
      priority: 6,
      pgn: 0xea00,
      pgnHex: '0xEA00',
      sa: 0x00,
      saHex: '0x00',
      da: 0x17,
      daHex: '0x17',
      daKind: 'specific',
      pdu1: true,
    });

    // Boundary PF == 239 (0xEF) is PDU1
    const boundary = decodeJ1939Id(0x1cef05fe);
    expect(boundary).toEqual({
      priority: 7,
      pgn: 0xef00,
      pgnHex: '0xEF00',
      sa: 0xfe,
      saHex: '0xFE',
      da: 0x05,
      daHex: '0x05',
      daKind: 'specific',
      pdu1: true,
    });
  });

  it('decodes PDU1 global-destination identifiers (da=0xFF, daKind=global)', () => {
    // Request PGN 0xEA00 to global 0xFF from SA 0x17, priority 6
    const decoded = decodeJ1939Id(0x18eaff17);
    expect(decoded).toEqual({
      priority: 6,
      pgn: 0xea00,
      pgnHex: '0xEA00',
      sa: 0x17,
      saHex: '0x17',
      da: 0xff,
      daHex: '0xFF',
      daKind: 'global',
      pdu1: true,
    });
  });

  it('preserves EDP and DP bits in the 18-bit PGN and masks upper bits above 29 bits', () => {
    // EDP=1 (bit 25), DP=1 (bit 24), PF=0xF1, PS=0x23, SA=0x45, priority=2
    const id = (2 << 26) | (1 << 25) | (1 << 24) | (0xf1 << 16) | (0x23 << 8) | 0x45;
    const decoded = decodeJ1939Id(id | 0xe0000000);
    expect(decoded).toEqual({
      priority: 2,
      pgn: 0x3f123,
      pgnHex: '0x3F123',
      sa: 0x45,
      saHex: '0x45',
      da: null,
      daHex: null,
      daKind: 'none',
      pdu1: false,
    });
  });

  it('formats standard 11-bit and extended 29-bit CAN IDs as uppercase hex', () => {
    expect(formatCanIdHex(0x0, false)).toBe('0x000');
    expect(formatCanIdHex(0x123, false)).toBe('0x123');
    expect(formatCanIdHex(0x7ff, false)).toBe('0x7FF');
    expect(formatCanIdHex(0x0cf00400, true)).toBe('0x0CF00400');
    expect(formatCanIdHex(0x18eaff17, true)).toBe('0x18EAFF17');
    expect(formatCanIdHex(0x1fffffff, true)).toBe('0x1FFFFFFF');
  });

  it('formats CAN payload hex strings with uppercase spaced byte pairs', () => {
    expect(formatCanDataHex('')).toBe('');
    expect(formatCanDataHex('   ')).toBe('');
    expect(formatCanDataHex('deadbeef')).toBe('DE AD BE EF');
    expect(formatCanDataHex('00 ff 1a 2b')).toBe('00 FF 1A 2B');
    expect(formatCanDataHex('0102030405060708')).toBe('01 02 03 04 05 06 07 08');
  });

  it('parses hexadecimal CAN IDs and rejects invalid or out-of-range inputs', () => {
    expect(parseCanHexId('0x123')).toBe(0x123);
    expect(parseCanHexId('0X18FEF100')).toBe(0x18fef100);
    expect(parseCanHexId('  0cf00400  ')).toBe(0x0cf00400);
    expect(parseCanHexId('0')).toBe(0);
    expect(parseCanHexId('1FFFFFFF')).toBe(0x1fffffff);

    expect(parseCanHexId('')).toBeNull();
    expect(parseCanHexId('   ')).toBeNull();
    expect(parseCanHexId('-0x1')).toBeNull();
    expect(parseCanHexId('0x20000000')).toBeNull();
    expect(parseCanHexId('100000000')).toBeNull();
    expect(parseCanHexId('0xGHI')).toBeNull();
    expect(parseCanHexId('0x12 34')).toBeNull();
  });

  it('memoizes decodeJ1939Cached with bounded LRU capacity (2,048) and frozen results', () => {
    clearJ1939DecodeCache();
    expect(getJ1939DecodeCacheSize()).toBe(0);
    expect(J1939_DECODE_CACHE_CAPACITY).toBe(2_048);

    const first = decodeJ1939Cached(0x0cf00400);
    const second = decodeJ1939Cached(0x0cf00400 | 0xe0000000);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).toEqual(decodeJ1939Id(0x0cf00400));
    expect(getJ1939DecodeCacheSize()).toBe(1);

    // Fill cache to capacity, refresh 0x0CF00400, then insert one more ID to force LRU eviction
    const oldestUntouched = 0x18000000;
    const oldestRef = decodeJ1939Cached(oldestUntouched);
    for (let i = 1; i < J1939_DECODE_CACHE_CAPACITY - 1; i++) {
      decodeJ1939Cached(0x18000000 + i);
    }
    expect(getJ1939DecodeCacheSize()).toBe(J1939_DECODE_CACHE_CAPACITY);

    // Touch 0x0CF00400 so it becomes most recently used and oldestUntouched is evicted next
    expect(decodeJ1939Cached(0x0cf00400)).toBe(first);
    decodeJ1939Cached(0x18fffffe);
    expect(getJ1939DecodeCacheSize()).toBe(J1939_DECODE_CACHE_CAPACITY);

    // Refreshed entry stays cached; oldest untouched entry was evicted and re-decoded
    expect(decodeJ1939Cached(0x0cf00400)).toBe(first);
    const redecoded = decodeJ1939Cached(oldestUntouched);
    expect(redecoded).not.toBe(oldestRef);
    expect(redecoded).toEqual(oldestRef);
  });

  it('caches standard and extended CAN ID hex formatting distinctly', () => {
    expect(formatCanIdHexCached(0x123, false)).toBe('0x123');
    expect(formatCanIdHexCached(0x123, true)).toBe('0x00000123');
    expect(formatCanIdHexCached(0x0cf00400, true)).toBe('0x0CF00400');
  });
});
