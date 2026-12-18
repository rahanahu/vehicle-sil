import type { CanJ1939MessageItem } from '@vehicle-sil/gui-client';
import { CAN_FLAG_EXTENDED, createLazyCanFrame, decodeJ1939Id } from '@vehicle-sil/gui-client/can';
import {
  CanSearchCriteria,
  buildCanFrameMatcher,
  buildCanJ1939QueryPlan,
  buildCanServerQueryPlan,
  buildSearchCriteriaKey,
  filterReconstructedJ1939Messages,
  findJ1939MessageIndexForSwitch,
  findNearestJ1939MessageMatch,
  hasActiveCanFilters,
  matchesDataOrText,
  matchesJ1939MessageDataOrText,
  matchesJ1939Pgn,
  matchesRawCanId,
  resolveJ1939MessageForSwitch,
} from './can-search';

function baseCriteria(overrides: Partial<CanSearchCriteria> = {}): CanSearchCriteria {
  return {
    mode: 'raw',
    bus: '',
    format: 'all',
    canId: '',
    j1939Src: '',
    j1939DestMode: 'all',
    j1939DestAddr: '',
    j1939Pgn: '',
    data: '',
    ...overrides,
  };
}

function makeFrame(
  id: number,
  extended: boolean,
  options: { network?: string; dataHex?: string; seq?: number } = {},
) {
  return createLazyCanFrame(
    {
      seq: options.seq ?? 1,
      atMs: 10,
      deltaMs: null,
      netIdx: 0,
      id,
      flags: extended ? CAN_FLAG_EXTENDED : 0,
      dlc: Math.floor((options.dataHex ?? '1122').length / 2),
      dataHex: options.dataHex ?? '1122',
    },
    [options.network ?? 'CAN0'],
  );
}

function makeJ1939Message(overrides: Partial<CanJ1939MessageItem> = {}): CanJ1939MessageItem {
  return {
    seq: 1,
    at_ns: 10_000_000n,
    at_ms: 10,
    started_at_ns: 10_000_000n,
    started_at_ms: 10,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'CAN1',
    pgn: 0xf004,
    pgn_hex: '0xF004',
    sa: 0x00,
    sa_hex: '0x00',
    da: null,
    da_hex: null,
    da_kind: 'none',
    priority: 3,
    pdu1: false,
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    length: 8,
    expected_length: 8,
    data: '1122334455667788',
    first_seq: 1,
    last_seq: 1,
    frame_count: 1,
    packets_expected: 0,
    packets_received: 0,
    retransmit_count: 0,
    conflicting_packets: 0,
    ...overrides,
  };
}

describe('can-search', () => {
  describe('matchesRawCanId', () => {
    it('matches empty/whitespace queries and rejects non-hex queries', () => {
      const frame = makeFrame(0x123, false);
      expect(matchesRawCanId(frame, '')).toBe(true);
      expect(matchesRawCanId(frame, '   ')).toBe(true);
      expect(matchesRawCanId(frame, 'XYZ')).toBe(false);
    });

    it('supports exact numeric, padded prefix, and unpadded prefix matching', () => {
      const std = makeFrame(0x123, false);
      const extWithZero = makeFrame(0x01234567, true);
      const extWithDoubleZero = makeFrame(0x00123456, true);

      expect(matchesRawCanId(std, '0x123')).toBe(true);
      expect(matchesRawCanId(std, '0123')).toBe(true);
      expect(matchesRawCanId(std, '12')).toBe(true);
      expect(matchesRawCanId(extWithZero, '123')).toBe(true);
      expect(matchesRawCanId(extWithZero, '0123')).toBe(true);
      expect(matchesRawCanId(extWithZero, '00123')).toBe(false);
      expect(matchesRawCanId(extWithDoubleZero, '00123')).toBe(true);
      expect(matchesRawCanId(extWithDoubleZero, '0123')).toBe(false);
      expect(matchesRawCanId(extWithDoubleZero, '123456789')).toBe(false);
    });
  });

  describe('matchesJ1939Pgn', () => {
    it('matches exact numeric, padded 4/5-digit prefix, and unpadded prefix', () => {
      const decoded = decodeJ1939Id(0x0df00400); // PGN 0x1F004
      expect(decoded.pgn).toBe(0x1f004);
      expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '')).toBe(true);
      expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '1F00')).toBe(true);
      expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '0x1f004')).toBe(true);
      expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '01F00')).toBe(false);
      expect(matchesJ1939Pgn(0x00ee, '0x00EE', '00EE')).toBe(true);
      expect(matchesJ1939Pgn(0x00ee, '0x00EE', 'EE')).toBe(true);
      expect(matchesJ1939Pgn(0x00ee, '0x00EE', 'ZZ')).toBe(false);
      expect(matchesJ1939Pgn(0x00ee, '0x00EE', '123456789')).toBe(false);
    });
  });

  describe('matchesDataOrText & matchesJ1939MessageDataOrText', () => {
    it('matches raw frame hex, spaced hex, bus, idHex, and J1939 fields when in j1939 mode', () => {
      const frame = makeFrame(0x18ea2110, true, { network: 'CAN1', dataHex: 'AABBCCDD' });
      expect(matchesDataOrText(frame, '', 'raw')).toBe(true);
      expect(matchesDataOrText(frame, 'aabb', 'raw')).toBe(true);
      expect(matchesDataOrText(frame, 'AA BB', 'raw')).toBe(true);
      expect(matchesDataOrText(frame, 'can1', 'raw')).toBe(true);
      expect(matchesDataOrText(frame, '0x18ea', 'raw')).toBe(true);
      expect(matchesDataOrText(frame, '0xEA00', 'raw')).toBe(false);
      expect(matchesDataOrText(frame, '0xEA00', 'j1939')).toBe(true);
      expect(matchesDataOrText(frame, '0x21', 'j1939')).toBe(true);
      expect(matchesDataOrText(frame, '0x10', 'j1939')).toBe(true);
      expect(matchesDataOrText(frame, 'nomatch', 'j1939')).toBe(false);
    });

    it('matches reconstructed J1939 message payload, metadata, transport, and status', () => {
      const msg = makeJ1939Message({
        network: 'CAN2',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x10,
        sa_hex: '0x10',
        da: 0x21,
        da_hex: '0x21',
        da_kind: 'specific',
        transport: 'rts_cts',
        status: 'timed_out',
        data: 'DEADBEEF',
      });
      expect(matchesJ1939MessageDataOrText(msg, '')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'dead')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'DE AD')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'can2')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, '0xfeca')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, '0x10')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, '0x21')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'rts_cts')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'timed_out')).toBe(true);
      expect(matchesJ1939MessageDataOrText(msg, 'bam')).toBe(false);
    });
  });

  describe('buildCanServerQueryPlan', () => {
    it('emits non-excluding server params in Raw mode and flags client-only / unsatisfiable queries', () => {
      expect(
        buildCanServerQueryPlan(baseCriteria({ bus: 'CAN1', format: 'std', canId: '123' })),
      ).toEqual({
        params: { networks: ['CAN1'], extended: false, can_ids: [0x123] },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ format: 'std', canId: '12' }))).toEqual({
        params: { extended: false, can_id_prefix: '12' },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '0123' }))).toEqual({
        params: { can_id_prefix: '0123' },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ format: 'ext', canId: '18FF' }))).toEqual({
        params: { extended: true, can_id_prefix: '18FF' },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '123', data: 'AA' }))).toEqual({
        params: { can_id_prefix: '123' },
        hasClientOnlyFilter: true,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '01234567' }))).toEqual({
        params: { can_ids: [0x01234567] },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '01234567', data: 'AA' }))).toEqual({
        params: { can_ids: [0x01234567] },
        hasClientOnlyFilter: true,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ format: 'std', canId: '800' }))).toEqual({
        params: { extended: false },
        hasClientOnlyFilter: false,
        unsatisfiable: true,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '20000000' })).unsatisfiable).toBe(true);
      expect(buildCanServerQueryPlan(baseCriteria({ canId: '123456789' })).unsatisfiable).toBe(
        true,
      );
      expect(buildCanServerQueryPlan(baseCriteria({ canId: 'XYZ' })).unsatisfiable).toBe(true);

      // Leading-zero & Format=All/EXT push down can_id_prefix, never excluding can_ids
      for (const [format, canId, params] of [
        ['all', '123', { can_id_prefix: '123' }],
        ['all', '00123', { can_id_prefix: '00123' }],
        ['all', '0x0123', { can_id_prefix: '0x0123' }],
        ['ext', '0123', { extended: true, can_id_prefix: '0123' }],
        ['ext', '00123', { extended: true, can_id_prefix: '00123' }],
        ['ext', '0x0123', { extended: true, can_id_prefix: '0x0123' }],
        ['std', '0123', { extended: false, can_ids: [0x123] }],
        ['std', '00123', { extended: false, can_ids: [0x123] }],
        ['all', '00000123', { can_ids: [0x123] }],
      ] as const) {
        expect(buildCanServerQueryPlan(baseCriteria({ format, canId }))).toEqual({
          params,
          hasClientOnlyFilter: false,
          unsatisfiable: false,
        });
      }
    });

    it('emits non-excluding server params in J1939 mode for SA, DA, and PGN', () => {
      expect(
        buildCanServerQueryPlan(
          baseCriteria({
            mode: 'j1939',
            j1939Src: '0x10',
            j1939DestMode: 'specific',
            j1939DestAddr: '0x21',
            j1939Pgn: 'F004',
          }),
        ),
      ).toEqual({
        params: { extended: true, sas: [0x10], da_kind: 'specific', das: [0x21], pgns: [0xf004] },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });

      // Ambiguous 4-digit PGN starting with 1..3 (or 3-digit prefix) stays client-side
      for (const j1939Pgn of ['1F00', '2ABC', '3FFF', 'F00']) {
        expect(buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn }))).toEqual({
          params: { extended: true },
          hasClientOnlyFilter: true,
          unsatisfiable: false,
        });
      }

      // Exact queries push down `pgns`; prove over every 18-bit PGN that no other PGN matches.
      const allPgns = Array.from({ length: 0x40000 }, (_, pgn) => ({
        pgn,
        hex: `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`,
      }));
      for (const [j1939Pgn, pgn] of [
        ['00EE', 0x00ee],
        ['01F0', 0x01f0],
        ['F004', 0xf004],
        ['01F00', 0x1f00],
        ['1F004', 0x1f004],
      ] as const) {
        expect(buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn }))).toEqual({
          params: { extended: true, pgns: [pgn] },
          hasClientOnlyFilter: false,
          unsatisfiable: false,
        });
        expect(
          allPgns.filter((c) => matchesJ1939Pgn(c.pgn, c.hex, j1939Pgn)).map((c) => c.pgn),
        ).toEqual([pgn]);
      }

      // Invalid SA / DA / out-of-range PGN mark unsatisfiable
      expect(
        buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Src: '100' })).unsatisfiable,
      ).toBe(true);
      expect(
        buildCanServerQueryPlan(
          baseCriteria({ mode: 'j1939', j1939DestMode: 'specific', j1939DestAddr: 'FF' }),
        ).unsatisfiable,
      ).toBe(true);
      expect(
        buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: '40000' })).unsatisfiable,
      ).toBe(true);
    });
  });

  describe('buildCanJ1939QueryPlan', () => {
    it('forwards pgn_prefix directly and flags data as client-only', () => {
      expect(
        buildCanJ1939QueryPlan(
          baseCriteria({
            mode: 'j1939',
            bus: 'CAN1',
            j1939Src: '0x21',
            j1939DestMode: 'global',
            j1939Pgn: 'FEC',
          }),
        ),
      ).toEqual({
        params: { networks: ['CAN1'], sas: [0x21], da_kind: 'global', pgn_prefix: 'FEC' },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(
        buildCanJ1939QueryPlan(
          baseCriteria({
            mode: 'j1939',
            bus: 'CAN1',
            j1939Src: '0x21',
            j1939DestMode: 'specific',
            j1939DestAddr: '0x10',
            j1939Pgn: '1F00',
            data: 'AABB',
          }),
        ),
      ).toEqual({
        params: {
          networks: ['CAN1'],
          sas: [0x21],
          da_kind: 'specific',
          das: [0x10],
          pgn_prefix: '1F00',
        },
        hasClientOnlyFilter: true,
        unsatisfiable: false,
      });

      expect(
        buildCanJ1939QueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: '0x1F004' })).params
          .pgn_prefix,
      ).toBe('0x1F004');
      expect(
        buildCanJ1939QueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: '40000' })).unsatisfiable,
      ).toBe(true);
      expect(
        buildCanJ1939QueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: 'GGGG' })).unsatisfiable,
      ).toBe(true);
    });
  });

  describe('buildCanFrameMatcher, hasActiveCanFilters, buildSearchCriteriaKey', () => {
    it('filters Raw and J1939 frames accurately', () => {
      const stdFrame = makeFrame(0x123, false, { network: 'CAN0', dataHex: '1122' });
      const j1939Specific = makeFrame(0x18ea2110, true, { network: 'CAN1', dataHex: 'AABB' });
      const j1939Global = makeFrame(0x18eaff10, true, { network: 'CAN1', dataHex: 'CCDD' });
      const j1939Pdu2 = makeFrame(0x0cf00400, true, { network: 'CAN0', dataHex: 'EEFF' });

      const rawMatcher = buildCanFrameMatcher(
        baseCriteria({ mode: 'raw', bus: 'CAN0', format: 'std', canId: '123', data: '11 22' }),
      );
      expect(rawMatcher(stdFrame)).toBe(true);
      expect(rawMatcher(j1939Pdu2)).toBe(false);

      const j1939SpecificMatcher = buildCanFrameMatcher(
        baseCriteria({
          mode: 'j1939',
          bus: 'CAN1',
          j1939Src: '0x10',
          j1939DestMode: 'specific',
          j1939DestAddr: '0x21',
          j1939Pgn: 'EA',
        }),
      );
      expect(j1939SpecificMatcher(j1939Specific)).toBe(true);
      expect(j1939SpecificMatcher(j1939Global)).toBe(false);
      expect(j1939SpecificMatcher(stdFrame)).toBe(false);

      const j1939GlobalMatcher = buildCanFrameMatcher(
        baseCriteria({ mode: 'j1939', j1939DestMode: 'global' }),
      );
      expect(j1939GlobalMatcher(j1939Global)).toBe(true);
      expect(j1939GlobalMatcher(j1939Specific)).toBe(false);

      const j1939NoneMatcher = buildCanFrameMatcher(
        baseCriteria({ mode: 'j1939', j1939DestMode: 'none', j1939Pgn: 'F004' }),
      );
      expect(j1939NoneMatcher(j1939Pdu2)).toBe(true);
      expect(j1939NoneMatcher(j1939Global)).toBe(false);
    });

    it('detects active filters and normalizes criteria keys per mode', () => {
      expect(hasActiveCanFilters(baseCriteria())).toBe(false);
      expect(hasActiveCanFilters(baseCriteria({ format: 'ext' }))).toBe(true);
      expect(hasActiveCanFilters(baseCriteria({ mode: 'j1939', format: 'ext' }))).toBe(false);
      expect(hasActiveCanFilters(baseCriteria({ mode: 'j1939', j1939Pgn: 'F004' }))).toBe(true);

      expect(buildSearchCriteriaKey(baseCriteria({ mode: 'raw', canId: ' 0x1a ' }))).toBe(
        buildSearchCriteriaKey(baseCriteria({ mode: 'raw', canId: '0X1A', j1939Pgn: 'F004' })),
      );
      expect(
        buildSearchCriteriaKey(
          baseCriteria({ mode: 'j1939', j1939DestMode: 'global', j1939DestAddr: '0x21' }),
        ),
      ).toBe(
        buildSearchCriteriaKey(
          baseCriteria({ mode: 'j1939', j1939DestMode: 'global', j1939DestAddr: '0x99' }),
        ),
      );
    });
  });

  describe('filterReconstructedJ1939Messages & findNearestJ1939MessageMatch', () => {
    it('filters reconstructed messages by params and optional predicate', () => {
      const m1 = makeJ1939Message({
        seq: 1,
        network: 'CAN1',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x00,
      });
      const m2 = makeJ1939Message({
        seq: 2,
        network: 'CAN1',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x10,
        sa_hex: '0x10',
        da: 0x21,
        da_hex: '0x21',
        da_kind: 'specific',
        data: 'CAFE',
      });
      const list = [m1, m2];
      expect(filterReconstructedJ1939Messages(list, {})).toBe(list);
      expect(
        filterReconstructedJ1939Messages(
          list,
          { networks: ['CAN1'], sas: [0x10], da_kind: 'specific', das: [0x21], pgn_prefix: 'FEC' },
          (msg) => matchesJ1939MessageDataOrText(msg, 'CAFE'),
        ),
      ).toEqual([m2]);
    });

    it('finds nearest reconstructed message and includes ties at identical timestamps', () => {
      const messages = [
        makeJ1939Message({ seq: 10, at_ms: 5 }),
        makeJ1939Message({ seq: 11, at_ms: 12 }),
        makeJ1939Message({ seq: 12, at_ms: 12 }),
        makeJ1939Message({ seq: 13, at_ms: 25 }),
      ];
      expect(findNearestJ1939MessageMatch([], 10)).toBeNull();
      expect(findNearestJ1939MessageMatch(messages, null)).toBeNull();
      const match = findNearestJ1939MessageMatch(messages, 11.5);
      expect(match?.primaryIndex).toBe(1);
      expect([...(match?.nearestSeqs ?? [])]).toEqual([11, 12]);

      // Off-window bounds guard (F-3): suppress false nearest highlight when focusAtMs is outside loaded window
      expect(
        findNearestJ1939MessageMatch(messages, 1, { hasOlder: true, hasNewer: false }),
      ).toBeNull();
      expect(
        findNearestJ1939MessageMatch(messages, 50, { hasOlder: false, hasNewer: true }),
      ).toBeNull();
      // Control: when no older/newer page exists beyond that edge, edge row IS genuinely nearest
      expect(
        findNearestJ1939MessageMatch(messages, 1, { hasOlder: false, hasNewer: true })
          ?.primaryIndex,
      ).toBe(0);
      expect(
        findNearestJ1939MessageMatch(messages, 50, { hasOlder: true, hasNewer: false })
          ?.primaryIndex,
      ).toBe(3);
      // Inside window: always matches regardless of hasOlder/hasNewer
      expect(
        findNearestJ1939MessageMatch(messages, 11.5, { hasOlder: true, hasNewer: true })
          ?.primaryIndex,
      ).toBe(1);
      // Proximity guard: distant target beyond maxDistanceMs returns null instead of jumping to start/end
      expect(
        findNearestJ1939MessageMatch(messages, 800, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toBeNull();
      expect(
        findNearestJ1939MessageMatch(messages, 200, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        })?.primaryIndex,
      ).toBe(3);
    });

    it('matches same-bus J1939 message on switch without picking another bus at identical timestamp', () => {
      const otherBus = makeJ1939Message({
        seq: 1,
        first_seq: 1,
        last_seq: 1,
        at_ms: 800,
        network: 'CAN_OTHER',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x00,
      });
      const targetBus = makeJ1939Message({
        seq: 2,
        first_seq: 2,
        last_seq: 2,
        at_ms: 800,
        network: 'J1939_CAN',
        pgn: 0xfeee,
        pgn_hex: '0xFEEE',
        sa: 0x00,
      });
      const sameBusOtherPgn = makeJ1939Message({
        seq: 3,
        first_seq: 3,
        last_seq: 3,
        at_ms: 800,
        network: 'J1939_CAN',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x10,
      });

      // Exact seq + network match beats earlier CAN_OTHER at same timestamp
      expect(
        findJ1939MessageIndexForSwitch([otherBus, targetBus, sameBusOtherPgn], 800, {
          network: 'J1939_CAN',
          seq: 2,
          pgn: 0xfeee,
          sa: 0x00,
        }),
      ).toBe(1);

      // Known seq mismatch on same bus/timestamp/PGN/SA must NOT fall back to a different observation
      expect(
        findJ1939MessageIndexForSwitch([otherBus, sameBusOtherPgn, targetBus], 800, {
          network: 'J1939_CAN',
          seq: 99,
          pgn: 0xfeee,
          sa: 0x00,
        }),
      ).toBeNull();

      // Never falls back to another bus when target bus has no matching J1939 message
      expect(
        findJ1939MessageIndexForSwitch(
          [otherBus],
          800,
          { network: 'J1939_CAN', seq: 2, pgn: 0xfeee, sa: 0x00 },
          { maxDistanceMs: 250 },
        ),
      ).toBeNull();

      // Multi-packet TP constituent frame matches reassembled TP message on same bus
      const tpMsg = makeJ1939Message({
        seq: 14,
        first_seq: 10,
        last_seq: 14,
        started_at_ms: 800,
        at_ms: 825,
        network: 'J1939_CAN',
        transport: 'bam',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x10,
      });
      expect(
        findJ1939MessageIndexForSwitch([otherBus, tpMsg], 800, {
          network: 'J1939_CAN',
          seq: 11,
          pgn: 0xeb00,
          sa: 0x10,
          isTpFrame: true,
        }),
      ).toBe(1);
    });

    it('disambiguates concurrent opposite-direction RTS/CTS transfers by constituent frame seq without SA/DA guessing', () => {
      // Transfer A: 0x10 -> 0x21, PGN 0xFECE, constituent frames [1, 3, 5, 7, 9]
      const transferA = makeJ1939Message({
        seq: 1,
        first_seq: 1,
        last_seq: 9,
        started_at_ns: 10_000_000n,
        started_at_ms: 10,
        at_ns: 16_000_000n,
        at_ms: 16,
        ack_at_ns: 18_000_000n,
        ack_at_ms: 18,
        network: 'CAN1',
        transport: 'rts_cts',
        pgn: 0xfece,
        pgn_hex: '0xFECE',
        sa: 0x10,
        sa_hex: '0x10',
        da: 0x21,
        da_hex: '0x21',
        da_kind: 'specific',
        length: 14,
        expected_length: 14,
        packets_expected: 2,
        packets_received: 2,
        frame_count: 5,
      });
      // Transfer B: 0x21 -> 0x10, PGN 0xFED0, constituent frames [2, 4, 6, 8, 10]
      const transferB = makeJ1939Message({
        seq: 2,
        first_seq: 2,
        last_seq: 10,
        started_at_ns: 11_000_000n,
        started_at_ms: 11,
        at_ns: 17_000_000n,
        at_ms: 17,
        ack_at_ns: 19_000_000n,
        ack_at_ms: 19,
        network: 'CAN1',
        transport: 'rts_cts',
        pgn: 0xfed0,
        pgn_hex: '0xFED0',
        sa: 0x21,
        sa_hex: '0x21',
        da: 0x10,
        da_hex: '0x10',
        da_kind: 'specific',
        length: 14,
        expected_length: 14,
        packets_expected: 2,
        packets_received: 2,
        frame_count: 5,
      });
      const messages = [transferA, transferB];
      const details = new Map<number, ReadonlySet<number>>([
        [1, new Set([1, 3, 5, 7, 9])],
        [2, new Set([2, 4, 6, 8, 10])],
      ]);

      const rawFrames = [
        { seq: 1, atMs: 10, pgn: 0xec00, sa: 0x10, da: 0x21, expected: 0, direct: true },
        { seq: 2, atMs: 11, pgn: 0xec00, sa: 0x21, da: 0x10, expected: 1, direct: true },
        { seq: 3, atMs: 12, pgn: 0xec00, sa: 0x21, da: 0x10, expected: 0, direct: false }, // A CTS (reversed SA/DA)
        { seq: 4, atMs: 13, pgn: 0xec00, sa: 0x10, da: 0x21, expected: 1, direct: false }, // B CTS (reversed SA/DA)
        { seq: 5, atMs: 14, pgn: 0xeb00, sa: 0x10, da: 0x21, expected: 0, direct: false },
        { seq: 6, atMs: 15, pgn: 0xeb00, sa: 0x21, da: 0x10, expected: 1, direct: false },
        { seq: 7, atMs: 16, pgn: 0xeb00, sa: 0x10, da: 0x21, expected: 0, direct: false },
        { seq: 8, atMs: 17, pgn: 0xeb00, sa: 0x21, da: 0x10, expected: 1, direct: false },
        { seq: 9, atMs: 18, pgn: 0xec00, sa: 0x21, da: 0x10, expected: 0, direct: true }, // A EOMA (reversed SA/DA)
        { seq: 10, atMs: 19, pgn: 0xec00, sa: 0x10, da: 0x21, expected: 1, direct: true }, // B EOMA (reversed SA/DA)
      ];

      for (const rf of rawFrames) {
        const pref = {
          network: 'CAN1',
          seq: rf.seq,
          pgn: rf.pgn,
          sa: rf.sa,
          da: rf.da,
          isTpFrame: true,
        };
        const resolution = resolveJ1939MessageForSwitch(messages, rf.atMs, pref, {
          maxDistanceMs: 250,
        });
        if (rf.direct) {
          expect(resolution).toEqual({ kind: 'matched', index: rf.expected });
          expect(findJ1939MessageIndexForSwitch(messages, rf.atMs, pref)).toBe(rf.expected);
        } else {
          expect(resolution).toEqual({ kind: 'ambiguous', candidateIndices: [0, 1] });
          // Without constituent frame details, never guess by SA/DA
          expect(findJ1939MessageIndexForSwitch(messages, rf.atMs, pref)).toBeNull();
        }
        expect(findJ1939MessageIndexForSwitch(messages, rf.atMs, pref, undefined, details)).toBe(
          rf.expected,
        );
      }

      // Unresolvable ownership (evicted/missing constituent frames or conflicting claims) -> null
      const emptyDetails = new Map<number, ReadonlySet<number>>([
        [1, new Set()],
        [2, new Set()],
      ]);
      expect(
        findJ1939MessageIndexForSwitch(
          messages,
          12,
          { network: 'CAN1', seq: 3, pgn: 0xec00, sa: 0x21, da: 0x10, isTpFrame: true },
          undefined,
          emptyDetails,
        ),
      ).toBeNull();

      // Filtered view with only Transfer A present: B's CTS (#4) and B's EOMA (#10) must never select A
      const detailAOnly = new Map<number, ReadonlySet<number>>([[1, new Set([1, 3, 5, 7, 9])]]);
      expect(
        findJ1939MessageIndexForSwitch(
          [transferA],
          13,
          { network: 'CAN1', seq: 4, pgn: 0xec00, sa: 0x10, da: 0x21, isTpFrame: true },
          { maxDistanceMs: 250 },
          detailAOnly,
        ),
      ).toBeNull();
      expect(
        resolveJ1939MessageForSwitch(
          [transferA],
          19,
          { network: 'CAN1', seq: 10, pgn: 0xec00, sa: 0x10, da: 0x21, isTpFrame: true },
          { maxDistanceMs: 250 },
        ),
      ).toEqual({ kind: 'none' });

      // Non-TP single-frame message interleaved inside Transfer A [1..9]
      const interleavedSingle = makeJ1939Message({
        seq: 4,
        first_seq: 4,
        last_seq: 4,
        at_ns: 13_000_000n,
        at_ms: 13,
        started_at_ns: 13_000_000n,
        started_at_ms: 13,
        network: 'CAN1',
        transport: 'single',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        sa: 0x00,
        sa_hex: '0x00',
        da: null,
        da_hex: null,
        da_kind: 'none',
      });
      const nonTpPref = {
        network: 'CAN1',
        seq: 4,
        pgn: 0xf004,
        sa: 0x00,
        da: null,
        isTpFrame: false,
      };
      // Unfiltered: matches the single-frame message directly without needing detail disambiguation
      expect(
        resolveJ1939MessageForSwitch([transferA, interleavedSingle], 13, nonTpPref, {
          maxDistanceMs: 250,
        }),
      ).toEqual({ kind: 'matched', index: 1 });
      // Filtered to Transfer A only: non-TP frame must NEVER match multi-packet Transfer A
      expect(
        resolveJ1939MessageForSwitch([transferA], 13, nonTpPref, { maxDistanceMs: 250 }),
      ).toEqual({ kind: 'none' });
      expect(
        findJ1939MessageIndexForSwitch([transferA], 13, nonTpPref, { maxDistanceMs: 250 }),
      ).toBeNull();
    });

    it('never falls back to #1 when switching from same-timestamp single-frame #301 outside loaded page 1 (#1..#250)', () => {
      const page1: CanJ1939MessageItem[] = Array.from({ length: 250 }, (_, idx) => {
        const seq = idx + 1;
        return makeJ1939Message({
          seq,
          first_seq: seq,
          last_seq: seq,
          at_ns: 100_000_000n,
          at_ms: 100,
          started_at_ns: 100_000_000n,
          started_at_ms: 100,
          network: 'CAN1',
          transport: 'single',
          pgn: 0xfeee,
          pgn_hex: '0xFEEE',
          sa: 0x10,
          sa_hex: '0x10',
        });
      });
      const msg301 = makeJ1939Message({
        seq: 301,
        first_seq: 301,
        last_seq: 301,
        at_ns: 100_000_000n,
        at_ms: 100,
        started_at_ns: 100_000_000n,
        started_at_ms: 100,
        network: 'CAN1',
        transport: 'single',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x21,
        sa_hex: '0x21',
      });
      const pref301 = {
        network: 'CAN1',
        seq: 301,
        pgn: 0xfeca,
        sa: 0x21,
        da: null,
        isTpFrame: false,
      };

      // Page 1 (#1..#250, hasNewer=true) does not contain #301 -> must return none / null (not #1)
      expect(
        resolveJ1939MessageForSwitch(page1, 100, pref301, {
          hasOlder: false,
          hasNewer: true,
          maxDistanceMs: 250,
        }),
      ).toEqual({ kind: 'none' });
      expect(
        findJ1939MessageIndexForSwitch(page1, 100, pref301, {
          hasOlder: false,
          hasNewer: true,
          maxDistanceMs: 250,
        }),
      ).toBeNull();

      // Page containing #301 -> selects #301
      const pageWith301 = [...page1.slice(240), msg301];
      expect(
        resolveJ1939MessageForSwitch(pageWith301, 100, pref301, {
          hasOlder: true,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toEqual({ kind: 'matched', index: pageWith301.length - 1 });
      expect(
        findJ1939MessageIndexForSwitch(pageWith301, 100, pref301, {
          hasOlder: true,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toBe(pageWith301.length - 1);

      // Same bus, timestamp, PGN, and SA as #301 but different seq (#302) -> must NOT match #301
      const msg302SameFields = makeJ1939Message({
        ...msg301,
        seq: 302,
        first_seq: 302,
        last_seq: 302,
      });
      expect(
        resolveJ1939MessageForSwitch([msg302SameFields], 100, pref301, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toEqual({ kind: 'none' });
      expect(
        findJ1939MessageIndexForSwitch([msg302SameFields], 100, pref301, {
          hasOlder: false,
          hasNewer: false,
          maxDistanceMs: 250,
        }),
      ).toBeNull();
    });

    it('preserves time-based nearby matching when seq is omitted, undefined, or null', () => {
      const otherBus = makeJ1939Message({
        seq: 1,
        first_seq: 1,
        last_seq: 1,
        at_ms: 100,
        network: 'CAN_OTHER',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x21,
      });
      const wrongPgn = makeJ1939Message({
        seq: 2,
        first_seq: 2,
        last_seq: 2,
        at_ms: 100,
        network: 'CAN1',
        pgn: 0xfeee,
        pgn_hex: '0xFEEE',
        sa: 0x10,
      });
      const bestPgnSa = makeJ1939Message({
        seq: 3,
        first_seq: 3,
        last_seq: 3,
        at_ms: 100,
        network: 'CAN1',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        sa: 0x21,
      });

      expect(
        resolveJ1939MessageForSwitch([otherBus, wrongPgn, bestPgnSa], 100, {
          network: 'CAN1',
          pgn: 0xfeca,
          sa: 0x21,
          isTpFrame: false,
        }),
      ).toEqual({ kind: 'matched', index: 2 });
      expect(
        findJ1939MessageIndexForSwitch([otherBus, wrongPgn, bestPgnSa], 100, {
          network: 'CAN1',
          seq: undefined,
          pgn: 0xfeca,
          sa: 0x21,
          isTpFrame: false,
        }),
      ).toBe(2);
      expect(
        resolveJ1939MessageForSwitch([otherBus, wrongPgn, bestPgnSa], 100, {
          network: 'CAN1',
          seq: null,
          pgn: 0xfeca,
          sa: 0x21,
          isTpFrame: false,
        }),
      ).toEqual({ kind: 'matched', index: 2 });
      expect(
        findJ1939MessageIndexForSwitch([otherBus, wrongPgn, bestPgnSa], 100, {
          network: 'CAN1',
          seq: null,
          pgn: 0xfeca,
          sa: 0x21,
          isTpFrame: false,
        }),
      ).toBe(2);
    });
  });
});
