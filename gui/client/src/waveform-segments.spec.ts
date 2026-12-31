import * as rootEntry from './index';
import * as lowEntry from './low';
import * as uiEntry from './ui';
import type { HistoryPoint, WaveformGapKind } from './low';
import {
  toWaveformSegments,
  type WaveformSegment,
  type WaveformSegmentOptions,
  type WaveformSegmentPoint,
} from './ui';
import {
  GAP_NONE,
  GAP_PEER_CHANGE,
  GAP_PEER_DISCONNECTED,
  GAP_RESYNC,
  GAP_UNAVAILABLE,
  History,
  HistoryStore,
} from './variables-history';
import { HISTORY_TOTAL_MAX, keyOf } from './variables-types';

interface InternalHistoryStoreView {
  histories: Map<string, History>;
  lastConnectionIds: Map<string, number>;
  pendingBreaks: Map<string, number>;
  unavailableKeys: Set<string>;
  resyncPendingKeys: Set<string>;
  historyReserved: number;
}

const inspectStore = (store: HistoryStore): InternalHistoryStoreView =>
  store as unknown as InternalHistoryStoreView;

describe('History bit-packing, HistoryStore boundaries, and toWaveformSegments', () => {
  describe('public API surface and entrypoint isolation', () => {
    it('exports toWaveformSegments from ./ui and keeps root index strictly unchanged', () => {
      expect(typeof uiEntry.toWaveformSegments).toBe('function');
      expect(uiEntry.toWaveformSegments).toBe(toWaveformSegments);
      expect('toWaveformSegments' in rootEntry).toBe(false);
      expect('toWaveformSegments' in lowEntry).toBe(false);
      expect(Object.keys(rootEntry).sort()).toEqual([
        'ActionError',
        'connect',
        'createFront',
        'until',
        'watch',
      ]);

      // Compile-time check for exported types from ./ui and ./low.
      const kind: WaveformGapKind = 'peer-disconnected';
      const opts: WaveformSegmentOptions = { fromMs: 0, toMs: 1000, booleanAsNumber: true };
      const pt: HistoryPoint = { sampleMs: 10, value: 42, gapBefore: true, gapKind: kind };
      const segs: readonly WaveformSegment[] = toWaveformSegments([pt], opts);
      const firstPt: WaveformSegmentPoint | undefined = segs[0]?.points[0];
      expect(firstPt).toEqual({ sampleMs: 10, value: 42, raw: 42 });
      expect(segs[0]?.gapBefore).toBe('peer-disconnected');
    });
  });

  describe('History ring buffer bit-packing and resize', () => {
    it('preserves value kinds and all gap codes across doubling resize and 3 full wraparounds', () => {
      const cap = 600;
      const total = cap * 4; // 2,400 points => growth 16 -> 32 -> 64 -> 128 -> 256 -> 512 -> 600 + 3 wraps
      const history = new History(cap);
      let reserved = history.reserved;
      const mayGrow = (more: number) => {
        reserved += more;
        return true;
      };
      const gapCodes = [
        GAP_NONE,
        GAP_PEER_CHANGE,
        GAP_PEER_DISCONNECTED,
        GAP_RESYNC,
        GAP_UNAVAILABLE,
      ] as const;
      const codeToKind: readonly (WaveformGapKind | undefined)[] = [
        undefined,
        'peer-change',
        'peer-disconnected',
        'resync',
        'unavailable',
      ];
      const expected: HistoryPoint[] = [];

      for (let i = 0; i < total; i++) {
        const sampleMs = i * 10;
        const kindMod = i % 3;
        const value = kindMod === 0 ? i * 1.5 : kindMod === 1 ? i % 2 === 0 : null;
        const gapCode = i % 7 === 0 ? gapCodes[(i / 7) % gapCodes.length]! : GAP_NONE;
        history.push(sampleMs, value, mayGrow, gapCode);
        const gapKind = codeToKind[gapCode];
        expected.push(
          gapKind !== undefined
            ? { sampleMs, value, gapBefore: true, gapKind }
            : { sampleMs, value },
        );
      }

      expect(history.size).toBe(cap);
      expect(history.reserved).toBe(cap);
      expect(reserved).toBe(cap);
      const actual = history.last(cap);
      expect(actual).toEqual(expected.slice(-cap));

      // Verify sparse property omission on continuous points.
      const normalPoint = actual.find((p) => p.gapBefore === undefined);
      expect(normalPoint).toBeDefined();
      expect(Object.keys(normalPoint!).sort()).toEqual(['sampleMs', 'value']);
    });

    it('respects HISTORY_TOTAL_MAX cap and preserves gap bits when dropping oldest points', () => {
      const store = new HistoryStore();
      const internal = inspectStore(store);
      const key = keyOf('Engine', 'engine.speed');
      // Saturate budget so the next history is limited to HISTORY_FIRST (16) points.
      internal.historyReserved = HISTORY_TOTAL_MAX - 16;
      store.syncDemands(0, new Map([[key, 100]]));

      for (let i = 0; i < 30; i++) {
        store.record(key, i * 10, i, i >= 20 ? 2 : 1);
      }

      const pts = store.last(key, 100);
      expect(pts).toHaveLength(16);
      expect(pts[0]?.sampleMs).toBe(140);
      expect(pts.find((p) => p.sampleMs === 200)).toEqual({
        sampleMs: 200,
        value: 20,
        gapBefore: true,
        gapKind: 'peer-change',
      });
      expect(internal.historyReserved).toBe(HISTORY_TOTAL_MAX);

      store.syncDemands(0, new Map());
      expect(internal.historyReserved).toBe(HISTORY_TOTAL_MAX - 16);
    });
  });

  describe('HistoryStore replaceLast and bounded continuity tracking', () => {
    it('preserves an existing gapBefore/gapKind when replacing the last sample at the same sampleMs', () => {
      const store = new HistoryStore();
      const key = keyOf('Engine', 'engine.speed');
      store.syncDemands(0, new Map([[key, 10]]));

      store.record(key, 100, 1200, 1);
      store.record(key, 200, 1200, 2);
      // Same step 200 arrives again with a changed value on the same new connection.
      store.record(key, 200, 1250, 2);

      expect(store.last(key, 10)).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1250, gapBefore: true, gapKind: 'peer-change' },
      ]);
    });

    it('detects a sampleConnection change during same-step replaceLast when a prior point exists', () => {
      const store = new HistoryStore();
      const key = keyOf('Engine', 'engine.speed');
      store.syncDemands(0, new Map([[key, 10]]));

      store.record(key, 400, 1200, 1);
      store.record(key, 500, 1200, 1);
      // Peer restarts while paused at sampleMs=500 with new connection_id=3 before connected=false arrives.
      store.record(key, 500, 1250, 3);
      store.record(key, 550, 1250, 3);

      const pts = store.last(key, 10);
      expect(pts).toEqual([
        { sampleMs: 400, value: 1200 },
        { sampleMs: 500, value: 1250, gapBefore: true, gapKind: 'peer-change' },
        { sampleMs: 550, value: 1250 },
      ]);
      expect(toWaveformSegments(pts).map((s) => s.points.map((p) => p.sampleMs))).toEqual([
        [400],
        [500, 550],
      ]);
    });

    it('applies pending break on same-step replaceLast when prior point exists, and omits gapBefore when size is 1', () => {
      const store = new HistoryStore();
      const keySingle = keyOf('Engine', 'single');
      const keyMulti = keyOf('Engine', 'multi');
      store.syncDemands(
        0,
        new Map([
          [keySingle, 10],
          [keyMulti, 10],
        ]),
      );

      store.record(keySingle, 500, 10, 1);
      store.record(keyMulti, 400, 10, 1);
      store.record(keyMulti, 500, 10, 1);

      store.markPeerBreak('Engine', GAP_PEER_DISCONNECTED);
      store.record(keySingle, 500, 15, 2);
      store.record(keyMulti, 500, 15, 2);
      store.record(keySingle, 550, 16, 2);
      store.record(keyMulti, 550, 16, 2);

      // Single-point buffer had no prior point, so it does not emit a leading gapBefore.
      expect(store.last(keySingle, 10)).toEqual([
        { sampleMs: 500, value: 15 },
        { sampleMs: 550, value: 16 },
      ]);
      // Multi-point buffer had a prior point at 400, so 500 records the disconnect break.
      expect(store.last(keyMulti, 10)).toEqual([
        { sampleMs: 400, value: 10 },
        { sampleMs: 500, value: 15, gapBefore: true, gapKind: 'peer-disconnected' },
        { sampleMs: 550, value: 16 },
      ]);
      expect(inspectStore(store).pendingBreaks.size).toBe(0);
    });

    it('overwrites an initial null sample at the same step without introducing a false gap', () => {
      const store = new HistoryStore();
      const key = keyOf('Engine', 'engine.speed');
      store.syncDemands(0, new Map([[key, 10]]));

      store.record(key, 100, null, 1);
      store.record(key, 100, 1200, 1);
      store.record(key, 200, 1300, 1);

      const pts = store.last(key, 10);
      expect(pts).toEqual([
        { sampleMs: 100, value: 1200 },
        { sampleMs: 200, value: 1300 },
      ]);
      expect(toWaveformSegments(pts)).toEqual([
        {
          points: [
            { sampleMs: 100, value: 1200, raw: 1200 },
            { sampleMs: 200, value: 1300, raw: 1300 },
          ],
        },
      ]);
    });

    it('keeps continuity tracking memory O(1)-bounded across 1,000 disconnect/restart iterations', () => {
      const store = new HistoryStore();
      const key = keyOf('Engine', 'engine.speed');
      const cap = 600;
      store.syncDemands(0, new Map([[key, cap]]));

      let t = 0;
      for (let iter = 1; iter <= 1000; iter++) {
        store.record(key, (t += 10), 1200, iter);
        store.markPeerBreak('Engine', GAP_PEER_DISCONNECTED);
        store.record(key, (t += 10), 1200, iter + 1);
      }

      const internal = inspectStore(store);
      expect(internal.historyReserved).toBe(cap);
      expect(internal.histories.size).toBe(1);
      expect(internal.lastConnectionIds.size).toBe(1);
      expect(internal.pendingBreaks.size).toBe(0);
      expect(internal.resyncPendingKeys.size).toBe(0);
      expect(internal.unavailableKeys.size).toBe(0);

      const pts = store.last(key, cap);
      expect(pts).toHaveLength(cap);
      expect(toWaveformSegments(pts).length).toBeGreaterThan(250);
    });
  });

  describe('toWaveformSegments pure helper', () => {
    it('handles empty input, zero values, booleans, non-finite numbers, and non-monotonic timestamps', () => {
      expect(toWaveformSegments([])).toEqual([]);

      const pts: HistoryPoint[] = [
        { sampleMs: 0, value: 0 },
        { sampleMs: 10, value: true },
        { sampleMs: 20, value: false },
        { sampleMs: 20, value: 5 }, // duplicate sampleMs => splits
        { sampleMs: 15, value: 6 }, // decreasing sampleMs => splits
        { sampleMs: 30, value: Number.NaN }, // non-finite value => splits
        { sampleMs: 40, value: 7 },
        { sampleMs: Number.POSITIVE_INFINITY, value: 8 }, // non-finite sampleMs => splits
        { sampleMs: 50, value: 9 },
      ];

      expect(toWaveformSegments(pts)).toEqual([
        {
          points: [
            { sampleMs: 0, value: 0, raw: 0 },
            { sampleMs: 10, value: 1, raw: true },
            { sampleMs: 20, value: 0, raw: false },
          ],
        },
        { points: [{ sampleMs: 20, value: 5, raw: 5 }] },
        { points: [{ sampleMs: 15, value: 6, raw: 6 }] },
        { points: [{ sampleMs: 40, value: 7, raw: 7 }] },
        { points: [{ sampleMs: 50, value: 9, raw: 9 }] },
      ]);

      expect(
        toWaveformSegments(
          [
            { sampleMs: 0, value: 1 },
            { sampleMs: 10, value: true },
            { sampleMs: 20, value: 2 },
          ],
          { booleanAsNumber: false },
        ),
      ).toEqual([
        { points: [{ sampleMs: 0, value: 1, raw: 1 }] },
        { points: [{ sampleMs: 20, value: 2, raw: 2 }] },
      ]);
    });

    it('splits on standalone null without gapBefore, and propagates gapBefore across one or more invalid points', () => {
      // Standalone null splits without attaching gapBefore.
      const standalone = toWaveformSegments([
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: null },
        { sampleMs: 300, value: 10 },
      ]);
      expect(standalone).toEqual([
        { points: [{ sampleMs: 100, value: 10, raw: 10 }] },
        { points: [{ sampleMs: 300, value: 10, raw: 10 }] },
      ]);
      expect('gapBefore' in standalone[1]!).toBe(false);

      // gapBefore on a null point propagates across multiple invalid/excluded points to the next valid point.
      const propagated = toWaveformSegments(
        [
          { sampleMs: 100, value: 10 },
          { sampleMs: 500, value: null, gapBefore: true, gapKind: 'peer-disconnected' },
          { sampleMs: 520, value: Number.NaN },
          { sampleMs: 540, value: true },
          { sampleMs: 600, value: 20 },
          { sampleMs: 700, value: 25 },
        ],
        { booleanAsNumber: false },
      );
      expect(propagated).toEqual([
        { points: [{ sampleMs: 100, value: 10, raw: 10 }] },
        {
          points: [
            { sampleMs: 600, value: 20, raw: 20 },
            { sampleMs: 700, value: 25, raw: 25 },
          ],
          gapBefore: 'peer-disconnected',
        },
      ]);

      // Defensive fallback when gapBefore is true without gapKind.
      const fallback = toWaveformSegments([
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: null, gapBefore: true },
        { sampleMs: 300, value: 20 },
      ]);
      expect(fallback[1]?.gapBefore).toBe('peer-change');
    });

    it('clips cleanly to [fromMs, toMs] while preserving valid leading gapBefore and not leaking earlier breaks', () => {
      const points: HistoryPoint[] = [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: null, gapBefore: true, gapKind: 'peer-disconnected' },
        { sampleMs: 300, value: 20 },
        { sampleMs: 400, value: 30 },
        { sampleMs: 500, value: 40, gapBefore: true, gapKind: 'resync' },
        { sampleMs: 600, value: 50 },
      ];

      // Window starting at 400: 300 already consumed the 200 break, so 400 must NOT inherit 'peer-disconnected'.
      expect(toWaveformSegments(points, { fromMs: 400, toMs: 600 })).toEqual([
        { points: [{ sampleMs: 400, value: 30, raw: 30 }] },
        {
          points: [
            { sampleMs: 500, value: 40, raw: 40 },
            { sampleMs: 600, value: 50, raw: 50 },
          ],
          gapBefore: 'resync',
        },
      ]);

      // Window starting at 500 preserves gapBefore directly on the first in-window point.
      expect(toWaveformSegments(points, { fromMs: 500, toMs: 500 })).toEqual([
        {
          points: [{ sampleMs: 500, value: 40, raw: 40 }],
          gapBefore: 'resync',
        },
      ]);

      // Window starting at 300 inherits gapBefore from the immediately preceding invalid break point at 200.
      expect(toWaveformSegments(points, { fromMs: 300, toMs: 400 })).toEqual([
        {
          points: [
            { sampleMs: 300, value: 20, raw: 20 },
            { sampleMs: 400, value: 30, raw: 30 },
          ],
          gapBefore: 'peer-disconnected',
        },
      ]);

      // Inverted window returns empty.
      expect(toWaveformSegments(points, { fromMs: 600, toMs: 400 })).toEqual([]);
    });

    it('handles +/-Infinity and NaN window bounds and does not leak gapBefore from points past toMs', () => {
      const points: HistoryPoint[] = [
        { sampleMs: 100, value: 10 },
        { sampleMs: 200, value: 20 },
        { sampleMs: 300, value: 30 },
      ];

      // +Infinity lower bound and -Infinity upper bound define empty windows.
      expect(toWaveformSegments(points, { fromMs: Number.POSITIVE_INFINITY })).toEqual([]);
      expect(toWaveformSegments(points, { toMs: Number.NEGATIVE_INFINITY })).toEqual([]);

      // -Infinity lower bound, +Infinity upper bound, and NaN bounds are treated as unbounded.
      const full = toWaveformSegments(points);
      expect(
        toWaveformSegments(points, {
          fromMs: Number.NEGATIVE_INFINITY,
          toMs: Number.POSITIVE_INFINITY,
        }),
      ).toEqual(full);
      expect(toWaveformSegments(points, { fromMs: Number.NaN, toMs: Number.NaN })).toEqual(full);
      expect(toWaveformSegments(points, { fromMs: Number.NaN, toMs: 200 })).toEqual([
        {
          points: [
            { sampleMs: 100, value: 10, raw: 10 },
            { sampleMs: 200, value: 20, raw: 20 },
          ],
        },
      ]);
      expect(toWaveformSegments(points, { fromMs: 200, toMs: Number.NaN })).toEqual([
        {
          points: [
            { sampleMs: 200, value: 20, raw: 20 },
            { sampleMs: 300, value: 30, raw: 30 },
          ],
        },
      ]);

      // Invalid/null point beyond toMs with gapBefore must NOT leak gapBefore onto a later non-monotonic in-window point.
      const nonMonotonicAfterToMs = toWaveformSegments(
        [
          { sampleMs: 100, value: 10 },
          { sampleMs: 500, value: null, gapBefore: true, gapKind: 'peer-disconnected' },
          { sampleMs: 200, value: 20 },
        ],
        { toMs: 300 },
      );
      expect(nonMonotonicAfterToMs).toEqual([
        { points: [{ sampleMs: 100, value: 10, raw: 10 }] },
        { points: [{ sampleMs: 200, value: 20, raw: 20 }] },
      ]);
      expect('gapBefore' in nonMonotonicAfterToMs[1]!).toBe(false);
    });
  });
});
