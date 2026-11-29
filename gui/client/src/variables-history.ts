import { HISTORY_TOTAL_MAX, HistoryPoint, VariableValue } from './variables-types';

/** Memory a history takes at first (in points). */
export const HISTORY_FIRST = 16;

/** History of one variable: a fixed-size ring buffer. */
export class History {
  private times: Float64Array;
  private values: Float64Array;
  /** Kind of value: 0 number, 1 bool, 2 null. */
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
  push(sampleMs: number, value: VariableValue, mayGrow: (more: number) => boolean): void {
    if (this.max === 0) return;
    if (this.length === this.capacity && this.capacity < this.max) {
      const next = Math.min(this.max, this.capacity * 2);
      if (mayGrow(next - this.capacity)) this.resize(next);
    }
    const at = (this.start + this.length) % this.capacity;
    this.set(at, sampleMs, value);
    if (this.length < this.capacity) this.length += 1;
    else this.start = (this.start + 1) % this.capacity;
  }

  /** Replaces the value of the last point (when a value of the same step arrives again with a different value). */
  replaceLast(value: VariableValue): void {
    if (this.length === 0) return;
    const at = (this.start + this.length - 1) % this.capacity;
    this.set(at, this.times[at] ?? 0, value);
  }

  private set(at: number, sampleMs: number, value: VariableValue): void {
    this.times[at] = sampleMs;
    this.values[at] = value === null ? 0 : Number(value);
    this.kinds[at] = value === null ? 2 : typeof value === 'boolean' ? 1 : 0;
  }

  /** Up to n of the newest points, oldest first. */
  last(n: number): HistoryPoint[] {
    const take = Math.min(n, this.length);
    const out: HistoryPoint[] = [];
    for (let i = this.length - take; i < this.length; i++) {
      const at = (this.start + i) % this.capacity;
      const kind = this.kinds[at];
      const value = this.values[at] ?? 0;
      out.push({
        sampleMs: this.times[at] ?? 0,
        value: kind === 2 ? null : kind === 1 ? value !== 0 : value,
      });
    }
    return out;
  }

  /** Raises the limit (memory is taken as points arrive). */
  raise(max: number): void {
    if (max > this.max) this.max = max;
  }

  private resize(capacity: number): void {
    const kept = this.last(this.length);
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
    this.values = new Float64Array(capacity);
    this.kinds = new Uint8Array(capacity);
    this.start = 0;
    this.length = kept.length;
    kept.forEach((point, at) => this.set(at, point.sampleMs, point.value));
  }
}

/** Manages per-variable History ring buffers under the shared HISTORY_TOTAL_MAX point budget. */
export class HistoryStore {
  private readonly histories = new Map<string, History>();
  /** History points requested by watches of all variables (the largest request). */
  private allHistory = 0;
  /** History points requested by name (per variable, the largest among the watches that asked). */
  private namedHistory = new Map<string, number>();
  /** Total memory taken for histories (in points). */
  private historyReserved = 0;

  clear(): void {
    this.histories.clear();
    this.historyReserved = 0;
  }

  record(key: string, sampleMs: number, value: VariableValue): void {
    const wanted = Math.max(this.namedHistory.get(key) ?? 0, this.allHistory);
    if (wanted === 0) return;
    const mayGrow = (more: number) => {
      if (this.historyReserved + more > HISTORY_TOTAL_MAX) return false;
      this.historyReserved += more;
      return true;
    };
    let history = this.histories.get(key);
    if (!history) {
      if (!mayGrow(Math.min(wanted, HISTORY_FIRST))) return;
      history = new History(wanted);
      this.histories.set(key, history);
    } else {
      history.raise(wanted);
    }
    const last = history.lastTime;
    if (last === null || sampleMs > last) history.push(sampleMs, value, mayGrow);
    else if (sampleMs === last) history.replaceLast(value); // A value of the same step arrived again, changed
  }

  last(key: string, count: number): HistoryPoint[] {
    return this.histories.get(key)?.last(count) ?? [];
  }

  /** Updates active history demands from watches and drops histories nobody requests. */
  syncDemands(allHistory: number, namedHistory: Map<string, number>): void {
    this.allHistory = allHistory;
    this.namedHistory = namedHistory;
    for (const [key, history] of this.histories) {
      if (allHistory === 0 && !namedHistory.has(key)) {
        this.historyReserved -= history.reserved;
        this.histories.delete(key);
      }
    }
  }
}
