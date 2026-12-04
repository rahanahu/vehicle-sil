import type { CanFrame } from './can';
import { decodeJ1939Id, formatCanDataHex, formatCanIdHex } from './can-j1939';
import {
  CanLatestAccumulator,
  aggregateCanLatest,
  buildCanLatestEntry,
  isCanLatestStale,
} from './can-latest';

function makeFrame(
  overrides: Partial<CanFrame> & Pick<CanFrame, 'seq' | 'network' | 'id'>,
): CanFrame {
  const extended = overrides.extended ?? false;
  const dataHex = overrides.dataHex ?? '';
  const dlc = overrides.dlc ?? Math.ceil(dataHex.replace(/\s+/g, '').length / 2);
  return {
    seq: overrides.seq,
    atMs: overrides.atMs === undefined ? overrides.seq * 10 : overrides.atMs,
    deltaMs: overrides.deltaMs ?? null,
    network: overrides.network,
    id: overrides.id,
    idHex: overrides.idHex ?? formatCanIdHex(overrides.id, extended),
    extended,
    rtr: overrides.rtr ?? false,
    fd: overrides.fd ?? false,
    dlc,
    dataHex,
    dataSpaced: overrides.dataSpaced ?? formatCanDataHex(dataHex),
    j1939: extended ? decodeJ1939Id(overrides.id) : null,
  };
}

describe('can-latest', () => {
  it('returns empty array for empty input', () => {
    expect(aggregateCanLatest([])).toEqual([]);
  });

  it('keeps identical CAN IDs on separate buses and STD vs EXT separate in first-seen insertion order', () => {
    const frames: CanFrame[] = [
      makeFrame({ seq: 1, atMs: 10, network: 'CAN_A', id: 0x123, dataHex: '11223344' }),
      makeFrame({ seq: 2, atMs: 12, network: 'CAN_B', id: 0x123, dataHex: 'AABBCCDD' }),
      makeFrame({
        seq: 3,
        atMs: 15,
        network: 'CAN_A',
        id: 0x123,
        extended: true,
        dataHex: '01020304',
      }),
      // Update first-seen row (CAN_A STD 0x123): row order must stay fixed at index 0
      makeFrame({ seq: 4, atMs: 25, network: 'CAN_A', id: 0x123, dataHex: '11FF3344' }),
    ];

    const entries = aggregateCanLatest(frames);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.key)).toEqual([
      `CAN_A\0std\0${0x123}`,
      `CAN_B\0std\0${0x123}`,
      `CAN_A\0ext\0${0x123}`,
    ]);

    // CAN_A STD updated with byte 1 changed
    expect(entries[0]).toMatchObject({
      count: 2,
      prevDataHex: '11223344',
      prevDataSpaced: '11 22 33 44',
      changedBytes: [false, true, false, false],
      lengthChanged: false,
      hasChanges: true,
      lastIntervalMs: 15,
      lastAtMs: 25,
    });
    expect(entries[0].latestFrame.seq).toBe(4);

    // CAN_B STD was untouched and remains unchanged (first sight)
    expect(entries[1]).toMatchObject({
      count: 1,
      prevDataHex: null,
      prevDataSpaced: null,
      changedBytes: [false, false, false, false],
      lengthChanged: false,
      hasChanges: false,
      lastIntervalMs: null,
      lastAtMs: 12,
    });

    // CAN_A EXT is separate from CAN_A STD
    expect(entries[2].latestFrame.extended).toBe(true);
    expect(entries[2].count).toBe(1);
  });

  it('tracks unchanged payloads, modified bytes (case-insensitive), DLC growth, and DLC shrink', () => {
    const f1 = makeFrame({ seq: 1, atMs: 0, network: 'CAN_A', id: 0x200, dataHex: '01020304' });
    const f2 = makeFrame({ seq: 2, atMs: 10, network: 'CAN_A', id: 0x200, dataHex: '01020304' });
    const f3 = makeFrame({ seq: 3, atMs: 20, network: 'CAN_A', id: 0x200, dataHex: '01aa03bb' });
    const f4 = makeFrame({
      seq: 4,
      atMs: 30,
      network: 'CAN_A',
      id: 0x200,
      fd: true,
      dataHex: '01AA03BB5566',
    });
    const f5 = makeFrame({
      seq: 5,
      atMs: 40,
      network: 'CAN_A',
      id: 0x200,
      dataHex: '01AA',
    });

    // 1. First frame: no changes
    expect(aggregateCanLatest([f1])[0]).toMatchObject({
      prevDataHex: null,
      changedBytes: [false, false, false, false],
      lengthChanged: false,
      hasChanges: false,
    });

    // 2. Identical frame: prevDataHex populated, still no changes
    expect(aggregateCanLatest([f1, f2])[0]).toMatchObject({
      prevDataHex: '01020304',
      changedBytes: [false, false, false, false],
      lengthChanged: false,
      hasChanges: false,
      count: 2,
    });

    // 3. Modified bytes 1 and 3
    expect(aggregateCanLatest([f1, f2, f3])[0]).toMatchObject({
      prevDataHex: '01020304',
      changedBytes: [false, true, false, true],
      lengthChanged: false,
      hasChanges: true,
      count: 3,
    });

    // 4. DLC / CAN-FD growth: existing bytes match (case-insensitive aa === AA), new bytes marked true
    expect(aggregateCanLatest([f1, f2, f3, f4])[0]).toMatchObject({
      prevDataHex: '01aa03bb',
      changedBytes: [false, false, false, false, true, true],
      lengthChanged: true,
      hasChanges: true,
      count: 4,
    });

    // 5. DLC shrink: remaining bytes unchanged, lengthChanged and hasChanges are true
    expect(aggregateCanLatest([f1, f2, f3, f4, f5])[0]).toMatchObject({
      prevDataHex: '01AA03BB5566',
      changedBytes: [false, false],
      lengthChanged: true,
      hasChanges: true,
      count: 5,
    });
  });

  it('handles empty / RTR payloads cleanly', () => {
    const rtr1 = makeFrame({
      seq: 1,
      atMs: 5,
      network: 'CAN_A',
      id: 0x300,
      rtr: true,
      dlc: 4,
      dataHex: '',
    });
    const rtr2 = makeFrame({
      seq: 2,
      atMs: 15,
      network: 'CAN_A',
      id: 0x300,
      rtr: true,
      dlc: 4,
      dataHex: '',
    });

    const [entry] = aggregateCanLatest([rtr1, rtr2]);
    expect(entry).toMatchObject({
      changedBytes: [],
      lengthChanged: false,
      hasChanges: false,
      count: 2,
      lastIntervalMs: 10,
      lastAtMs: 15,
    });

    const rtrDlcChanged = makeFrame({
      seq: 3,
      atMs: 25,
      network: 'CAN_A',
      id: 0x300,
      rtr: true,
      dlc: 8,
      dataHex: '',
    });
    expect(aggregateCanLatest([rtr1, rtr2, rtrDlcChanged])[0]).toMatchObject({
      changedBytes: [],
      lengthChanged: true,
      hasChanges: true,
      count: 3,
      lastIntervalMs: 10,
      lastAtMs: 25,
    });
  });

  it('ignores non-finite timestamps (NaN / Infinity) without poisoning intervals or lastAtMs', () => {
    const frames: CanFrame[] = [
      makeFrame({ seq: 1, atMs: 100, network: 'CAN_A', id: 0x102, dataHex: '01' }),
      makeFrame({ seq: 2, atMs: Number.NaN, network: 'CAN_A', id: 0x102, dataHex: '02' }),
      makeFrame({
        seq: 3,
        atMs: Number.POSITIVE_INFINITY,
        network: 'CAN_A',
        id: 0x102,
        dataHex: '03',
      }),
      makeFrame({ seq: 4, atMs: 120, network: 'CAN_A', id: 0x102, dataHex: '04' }),
    ];

    expect(aggregateCanLatest(frames)[0]).toMatchObject({
      lastIntervalMs: 20,
      lastAtMs: 120,
      count: 4,
    });
  });

  it('caps distinct keys without evicting existing entries and resets cleanly', () => {
    const acc = new CanLatestAccumulator(2);
    acc.push(makeFrame({ seq: 1, atMs: 10, network: 'CAN_A', id: 0x10, dataHex: '01' }));
    acc.push(makeFrame({ seq: 2, atMs: 20, network: 'CAN_A', id: 0x20, dataHex: '02' }));
    acc.push(makeFrame({ seq: 3, atMs: 30, network: 'CAN_A', id: 0x30, dataHex: '03' })); // ignored (overflow)
    acc.push(makeFrame({ seq: 4, atMs: 40, network: 'CAN_A', id: 0x10, dataHex: '99' })); // updates existing

    expect(acc.overflowCount()).toBe(1);
    expect(acc.entries()).toHaveLength(2);
    expect(acc.entries().map((e) => e.latestFrame.id)).toEqual([0x10, 0x20]);
    expect(acc.entries()[0]).toMatchObject({ count: 2, lastIntervalMs: 30, hasChanges: true });

    acc.reset();
    expect(acc.overflowCount()).toBe(0);
    expect(acc.entries()).toEqual([]);
  });

  it('tracks inter-frame intervals across timed frames and preserves previous interval across untimed frames', () => {
    const frames: CanFrame[] = [
      makeFrame({ seq: 1, atMs: null, network: 'CAN_A', id: 0x101, dataHex: '01' }),
      makeFrame({ seq: 2, atMs: 100, network: 'CAN_A', id: 0x101, dataHex: '02' }),
      makeFrame({ seq: 3, atMs: 125.5, network: 'CAN_A', id: 0x101, dataHex: '03' }),
      makeFrame({ seq: 4, atMs: null, network: 'CAN_A', id: 0x101, dataHex: '04' }),
      makeFrame({ seq: 5, atMs: 165.5, network: 'CAN_A', id: 0x101, dataHex: '05' }),
    ];

    expect(aggregateCanLatest(frames.slice(0, 1))[0]).toMatchObject({
      lastIntervalMs: null,
      lastAtMs: null,
    });
    expect(aggregateCanLatest(frames.slice(0, 2))[0]).toMatchObject({
      lastIntervalMs: null,
      lastAtMs: 100,
    });
    expect(aggregateCanLatest(frames.slice(0, 3))[0]).toMatchObject({
      lastIntervalMs: 25.5,
      lastAtMs: 125.5,
    });
    // Untimed frame preserves last timed interval and lastAtMs
    expect(aggregateCanLatest(frames.slice(0, 4))[0]).toMatchObject({
      lastIntervalMs: 25.5,
      lastAtMs: 125.5,
      count: 4,
    });
    // Next timed frame computes interval relative to previous timed frame (165.5 - 125.5 = 40)
    expect(aggregateCanLatest(frames)[0]).toMatchObject({
      lastIntervalMs: 40,
      lastAtMs: 165.5,
      count: 5,
    });
  });

  it('keeps J1939 frames with same PGN but different DA / global / PDU2 in separate fixed rows', () => {
    const frames: CanFrame[] = [
      // PDU1 PGN 0xEF00 -> Specific DA 0x21
      makeFrame({
        seq: 1,
        atMs: 10,
        network: 'J1939',
        id: 0x18ef2100,
        extended: true,
        dataHex: '0102',
      }),
      // PDU1 PGN 0xEF00 -> Specific DA 0x33
      makeFrame({
        seq: 2,
        atMs: 15,
        network: 'J1939',
        id: 0x18ef3300,
        extended: true,
        dataHex: '0304',
      }),
      // PDU1 PGN 0xEF00 -> Global DA 0xFF
      makeFrame({
        seq: 3,
        atMs: 20,
        network: 'J1939',
        id: 0x18efff00,
        extended: true,
        dataHex: '0506',
      }),
      // PDU2 PGN 0xF004 -> None
      makeFrame({
        seq: 4,
        atMs: 25,
        network: 'J1939',
        id: 0x0cf00400,
        extended: true,
        dataHex: '0708',
      }),
    ];

    const entries = aggregateCanLatest(frames);
    expect(entries).toHaveLength(4);
    expect(entries.map((e) => e.latestFrame.j1939?.daKind)).toEqual([
      'specific',
      'specific',
      'global',
      'none',
    ]);
    expect(entries.map((e) => e.latestFrame.j1939?.daHex)).toEqual(['0x21', '0x33', '0xFF', null]);
  });

  describe('isCanLatestStale', () => {
    it('uses the 500 ms minimum floor when lastIntervalMs is null or small', () => {
      const noInterval = { lastAtMs: 100, lastIntervalMs: null };
      expect(isCanLatestStale(noInterval, 600, false)).toBe(false); // 500 === 500 (not strictly >)
      expect(isCanLatestStale(noInterval, 600.1, false)).toBe(true);

      const fastFrame = { lastAtMs: 100, lastIntervalMs: 50 }; // 50 * 3 = 150 < 500 -> floor 500
      expect(isCanLatestStale(fastFrame, 600, false)).toBe(false);
      expect(isCanLatestStale(fastFrame, 601, false)).toBe(true);
    });

    it('uses 3x lastIntervalMs when larger than 500 ms', () => {
      const slowFrame = { lastAtMs: 1000, lastIntervalMs: 300 }; // 300 * 3 = 900 > 500
      expect(isCanLatestStale(slowFrame, 1900, false)).toBe(false); // 900 === 900
      expect(isCanLatestStale(slowFrame, 1900.5, false)).toBe(true);
    });

    it('never reports stale when paused is true, referenceTimeMs is null, or entry is untimed', () => {
      const staleCandidate = { lastAtMs: 100, lastIntervalMs: 20 };
      expect(isCanLatestStale(staleCandidate, 50_000, true)).toBe(false);
      expect(isCanLatestStale(staleCandidate, null, false)).toBe(false);
      expect(isCanLatestStale({ lastAtMs: null, lastIntervalMs: 20 }, 50_000, false)).toBe(false);
    });
  });

  it('buildCanLatestEntry propagates prevDlc DLC-only changes (such as RTR frames with empty payload) to lengthChanged and hasChanges', () => {
    const rtrLatest = makeFrame({
      seq: 2,
      atMs: 15,
      network: 'CAN0',
      id: 0x321,
      rtr: true,
      dlc: 7,
      dataHex: '',
    });

    const changed = buildCanLatestEntry({
      latestFrame: rtrLatest,
      prevDataHex: '',
      prevDlc: 3,
      count: 2,
      lastIntervalMs: 5,
      lastAtMs: 15,
    });
    expect(changed.lengthChanged).toBe(true);
    expect(changed.hasChanges).toBe(true);
    expect(changed.changedBytes).toEqual([]);

    const unchanged = buildCanLatestEntry({
      latestFrame: rtrLatest,
      prevDataHex: '',
      prevDlc: 7,
      count: 2,
      lastIntervalMs: 5,
      lastAtMs: 15,
    });
    expect(unchanged.lengthChanged).toBe(false);
    expect(unchanged.hasChanges).toBe(false);
  });
});
