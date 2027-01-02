import { HISTORY_TOTAL_MAX, HistoryPoint, VariableValue, WaveformGapKind } from './variables-types';

/** Memory a history takes at first (in points). */
export const HISTORY_FIRST = 16;

export const GAP_NONE = 0;
export const GAP_PEER_CHANGE = 1;
export const GAP_PEER_DISCONNECTED = 2;
export const GAP_RESYNC = 3;
export const GAP_UNAVAILABLE = 4;

const GAP_CODE_TO_KIND: readonly (WaveformGapKind | undefined)[] = [
  undefined,
  'peer-change',
  'peer-disconnected',
  'resync',
  'unavailable',
];

/** History of one variable: a fixed-size ring buffer. */
export class History {
  private times: Float64Array;
  private values: Float64Array;
  /** Packed byte: bits 0..1 = value kind (0 number, 1 bool, 2 null); bits 2..4 = gap code (0..4). */
  private kinds: Uint8Array;
  private capacity: number;
  private start = 0;
  private length = 0;

  /** limit: the most points to keep. Memory doubles as points arrive (it is not all taken up front). */
  constructor(private max: number) {
    this.capacity = Math.min(max, HISTORY_FIRST);
    this.times = new Float64Array(this.capacity);
    this.values = new Float64Array(this.capacity);
    this.kinds = new Uint8Array(this.capacity);
  }

  get size(): number {
    return this.length;
  }

  /** Memory taken (in points). */
  get reserved(): number {
    return this.capacity;
  }

  get limit(): number {
    return this.max;
  }

  get lastTime(): number | null {
    return this.length === 0
      ? null
      : (this.times[(this.start + this.length - 1) % this.capacity] ?? null);
  }

  /**
   * Adds a point. If the buffer is full and below the limit, doubles it as far as mayGrow(number of points to add)
   * allows. If that is not allowed, keeps the current size and drops the oldest point.
   */
  push(
    sampleMs: number,
    value: VariableValue,
    mayGrow: (more: number) => boolean,
    gapCode = GAP_NONE,
  ): void {
    if (this.max === 0) return;
    if (this.length === this.capacity && this.capacity < this.max) {
      const next = Math.min(this.max, this.capacity * 2);
      if (mayGrow(next - this.capacity)) this.resize(next);
    }
    const at = (this.start + this.length) % this.capacity;
    this.set(at, sampleMs, value, gapCode);
    if (this.length < this.capacity) this.length += 1;
    else this.start = (this.start + 1) % this.capacity;
  }

  /**
   * Replaces the value of the last point (when a value of the same step arrives again).
   * Preserves any existing non-zero gap code; applies `gapCode` if the slot currently has none.
   * Returns `true` iff the stored value, value kind, or gap code changed.
   */
  replaceLast(value: VariableValue, gapCode = GAP_NONE): boolean {
    if (this.length === 0) return false;
    const at = (this.start + this.length - 1) % this.capacity;
    const rawKind = this.kinds[at] ?? 0;
    const prevValueKind = rawKind & 0x03;
    const prevGap = (rawKind >>> 2) & 0x07;
    const nextValueKind = value === null ? 2 : typeof value === 'boolean' ? 1 : 0;
    const nextNumeric = value === null ? 0 : Number(value);
    const nextGap = prevGap !== GAP_NONE ? prevGap : gapCode & 0x07;
    if (
      prevValueKind === nextValueKind &&
      prevGap === nextGap &&
      Object.is(this.values[at] ?? 0, nextNumeric)
    ) {
      return false;
    }
    this.set(at, this.times[at] ?? 0, value, nextGap);
    return true;
  }

  private set(at: number, sampleMs: number, value: VariableValue, gapCode: number): void {
    this.times[at] = sampleMs;
    this.values[at] = value === null ? 0 : Number(value);
    const valueKind = value === null ? 2 : typeof value === 'boolean' ? 1 : 0;
    this.kinds[at] = valueKind | ((gapCode & 0x07) << 2);
  }

  /** Up to n of the newest points, oldest first. */
  last(n: number): HistoryPoint[] {
    const take = Math.min(n, this.length);
    const out: HistoryPoint[] = [];
    for (let i = this.length - take; i < this.length; i++) {
      const at = (this.start + i) % this.capacity;
      const rawKind = this.kinds[at] ?? 0;
      const valueKind = rawKind & 0x03;
      const gapCode = (rawKind >>> 2) & 0x07;
      const rawValue = this.values[at] ?? 0;
      const value: VariableValue =
        valueKind === 2 ? null : valueKind === 1 ? rawValue !== 0 : rawValue;
      const gapKind = gapCode !== GAP_NONE ? GAP_CODE_TO_KIND[gapCode] : undefined;
      if (gapKind !== undefined) {
        out.push({ sampleMs: this.times[at] ?? 0, value, gapBefore: true, gapKind });
      } else {
        out.push({ sampleMs: this.times[at] ?? 0, value });
      }
    }
    return out;
  }

  /**
   * Updates the maximum points kept. When lowering below the current allocated capacity,
   * shrinks the ring buffer immediately to keep the newest points and returns the freed capacity.
   */
  setLimit(max: number): number {
    const next = Math.max(0, Math.floor(max));
    this.max = next;
    if (this.capacity <= next) return 0;
    const freed = this.capacity - next;
    this.resize(next);
    return freed;
  }

  private resize(capacity: number): void {
    const oldTimes = this.times;
    const oldValues = this.values;
    const oldKinds = this.kinds;
    const oldCapacity = this.capacity;
    const keep = Math.min(this.length, capacity);
    const drop = this.length - keep;
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
    this.values = new Float64Array(capacity);
    this.kinds = new Uint8Array(capacity);
    for (let i = 0; i < keep; i++) {
      const src = (this.start + drop + i) % oldCapacity;
      this.times[i] = oldTimes[src] ?? 0;
      this.values[i] = oldValues[src] ?? 0;
      this.kinds[i] = oldKinds[src] ?? 0;
    }
    this.start = 0;
    this.length = keep;
  }
}

/** Manages per-variable History ring buffers and continuity breaks under the shared HISTORY_TOTAL_MAX budget. */
export class HistoryStore {
  private readonly histories = new Map<string, History>();
  private readonly lastConnectionIds = new Map<string, number>();
  private readonly pendingBreaks = new Map<string, number>();
  private readonly unavailableKeys = new Set<string>();
  private readonly resyncPendingKeys = new Set<string>();
  /** History points requested by watches of all variables (the largest request). */
  private allHistory = 0;
  /** History points requested by name (per variable, the largest among the watches that asked). */
  private namedHistory = new Map<string, number>();
  /** Total memory taken for histories (in points). */
  private historyReserved = 0;

  constructor(
    private readonly isUnavailable?: (key: string) => boolean,
    private readonly isPeerDisconnected?: (key: string) => boolean,
  ) {}

  clear(): void {
    this.histories.clear();
    this.lastConnectionIds.clear();
    this.pendingBreaks.clear();
    this.unavailableKeys.clear();
    this.resyncPendingKeys.clear();
    this.historyReserved = 0;
  }

  private hasDemand(key: string): boolean {
    return this.allHistory > 0 || (this.namedHistory.get(key) ?? 0) > 0;
  }

  markResyncPending(): void {
    for (const [key, history] of this.histories) {
      if (history.lastTime !== null) this.resyncPendingKeys.add(key);
    }
  }

  clearResyncPending(): void {
    this.resyncPendingKeys.clear();
  }

  /** Clears a pending resync flag when a same-step sample confirms continuity (e.g. reconnect while paused). */
  acknowledgeResync(key: string, sampleMs: number): void {
    if (!this.resyncPendingKeys.has(key)) return;
    const last = this.histories.get(key)?.lastTime;
    if (last !== null && last !== undefined && sampleMs <= last) {
      this.resyncPendingKeys.delete(key);
    }
  }

  markPeerBreak(peer: string, gapCode: number, keepConnectionId?: number): void {
    const prefix = `${peer}\u0000`;
    const keep =
      typeof keepConnectionId === 'number' && keepConnectionId > 0 ? keepConnectionId : 0;
    for (const [key, history] of this.histories) {
      if (!key.startsWith(prefix) || history.lastTime === null) continue;
      if (keep > 0 && this.lastConnectionIds.get(key) === keep) continue;
      this.pendingBreaks.set(key, gapCode);
    }
  }

  setAvailability(key: string, available: boolean): void {
    if (!available) {
      if (this.hasDemand(key)) {
        this.unavailableKeys.add(key);
        if (this.histories.get(key)?.lastTime != null) {
          this.pendingBreaks.set(key, GAP_UNAVAILABLE);
        }
      }
      return;
    }
    this.unavailableKeys.delete(key);
  }

  /**
   * Records a sample into the variable's history ring buffer.
   * Returns `true` iff a point was pushed or the latest point's stored value/gap metadata changed.
   */
  record(
    key: string,
    sampleMs: number,
    value: VariableValue,
    sampleConnection: number | null = null,
  ): boolean {
    const wanted = Math.max(this.namedHistory.get(key) ?? 0, this.allHistory);
    if (wanted === 0) return false;
    const unavailable = this.isUnavailable
      ? this.isUnavailable(key)
      : this.unavailableKeys.has(key);
    if (unavailable) {
      if (this.histories.get(key)?.lastTime != null) {
        this.pendingBreaks.set(key, GAP_UNAVAILABLE);
      }
      return false;
    }
    const mayGrow = (more: number) => {
      if (this.historyReserved + more > HISTORY_TOTAL_MAX) return false;
      this.historyReserved += more;
      return true;
    };
    let history = this.histories.get(key);
    if (!history) {
      if (!mayGrow(Math.min(wanted, HISTORY_FIRST))) return false;
      history = new History(wanted);
      this.histories.set(key, history);
    } else if (wanted !== history.limit) {
      this.historyReserved -= history.setLimit(wanted);
    }
    const last = history.lastTime;
    const validConn =
      sampleConnection !== null && Number.isSafeInteger(sampleConnection) && sampleConnection > 0
        ? sampleConnection
        : null;
    if (last === null) {
      this.pendingBreaks.delete(key);
      this.resyncPendingKeys.delete(key);
      history.push(sampleMs, value, mayGrow, GAP_NONE);
      if (validConn !== null) this.lastConnectionIds.set(key, validConn);
      return true;
    }
    const prevConn = this.lastConnectionIds.get(key);
    const pending = this.pendingBreaks.get(key) ?? GAP_NONE;
    const connChanged = validConn !== null && prevConn !== undefined && validConn !== prevConn;
    const sameOldConn = validConn !== null && prevConn !== undefined && validConn === prevConn;
    const isPeerPending = pending === GAP_PEER_DISCONNECTED || pending === GAP_PEER_CHANGE;
    if (sampleMs > last) {
      // Under sample-provenance-v1, positive connection_id increases monotonically across restarts:
      // a trailing sample from the same old connection must not consume a pending peer break.
      const deferPeerBreak = isPeerPending && sameOldConn;
      let gapCode = deferPeerBreak ? GAP_NONE : pending;
      if (gapCode === GAP_NONE && connChanged) gapCode = GAP_PEER_CHANGE;
      if (gapCode === GAP_NONE && this.resyncPendingKeys.has(key)) gapCode = GAP_RESYNC;
      if (!deferPeerBreak) this.pendingBreaks.delete(key);
      this.resyncPendingKeys.delete(key);
      history.push(sampleMs, value, mayGrow, gapCode);
      if (validConn !== null) this.lastConnectionIds.set(key, validConn);
      return true;
    }
    if (sampleMs === last) {
      // Cached re-deliveries of the pre-stop sample (same old connection, or same step while
      // disconnected on legacy servers without sample_connection_id) must not retroactively mark
      // the pre-stop point with gapBefore.
      const deferPeerBreak =
        isPeerPending &&
        (sameOldConn || (validConn === null && this.isPeerDisconnected?.(key) === true));
      let gapCode = deferPeerBreak ? GAP_NONE : pending;
      if (gapCode === GAP_NONE && connChanged) gapCode = GAP_PEER_CHANGE;
      if (!deferPeerBreak) this.resyncPendingKeys.delete(key);
      let changed: boolean;
      if (gapCode !== GAP_NONE) {
        this.pendingBreaks.delete(key);
        changed = history.replaceLast(value, history.size > 1 ? gapCode : GAP_NONE);
      } else {
        changed = history.replaceLast(value);
      }
      if (validConn !== null) this.lastConnectionIds.set(key, validConn);
      return changed;
    }
    return false;
  }

  last(key: string, count: number): HistoryPoint[] {
    return this.histories.get(key)?.last(count) ?? [];
  }

  /** Updates active history demands from watches and drops histories nobody requests. */
  syncDemands(allHistory: number, namedHistory: Map<string, number>): void {
    this.allHistory = allHistory;
    this.namedHistory = namedHistory;
    for (const [key, history] of this.histories) {
      const wanted = Math.max(namedHistory.get(key) ?? 0, allHistory);
      if (wanted === 0) {
        this.historyReserved -= history.reserved;
        this.histories.delete(key);
        this.lastConnectionIds.delete(key);
        this.pendingBreaks.delete(key);
        this.unavailableKeys.delete(key);
        this.resyncPendingKeys.delete(key);
        continue;
      }
      if (wanted !== history.limit) {
        this.historyReserved -= history.setLimit(wanted);
      }
    }
    if (allHistory === 0) {
      for (const key of [...this.unavailableKeys]) {
        if (!namedHistory.has(key)) this.unavailableKeys.delete(key);
      }
      for (const key of [...this.pendingBreaks.keys()]) {
        if (!namedHistory.has(key)) this.pendingBreaks.delete(key);
      }
      for (const key of [...this.resyncPendingKeys]) {
        if (!namedHistory.has(key)) this.resyncPendingKeys.delete(key);
      }
      for (const key of [...this.lastConnectionIds.keys()]) {
        if (!namedHistory.has(key)) this.lastConnectionIds.delete(key);
      }
    }
  }
}
