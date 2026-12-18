import type { J1939Decoded } from './can-j1939';
import type { CanLatestEntry } from './can-latest';
import type {
  CanDropCounts,
  CanMonitorMeta,
  CanMonitorState,
  CanMonitorSummary,
  CanNetworkDrops,
  CanState,
  CanSummary,
} from './protocol-public';

export type {
  CanDropCounts,
  CanMonitorMeta,
  CanMonitorState,
  CanMonitorSummary,
  CanNetworkDrops,
  CanState,
  CanSummary,
};

/** Compact raw CAN frame record stored in the sliding window without eager string/J1939 allocation. */
export interface CanRawFrame {
  readonly seq: number;
  readonly atMs: number | null;
  readonly deltaMs: number | null;
  readonly netIdx: number;
  readonly id: number;
  readonly flags: number;
  readonly dlc: number;
  readonly dataHex: string;
}

/** Live or replayed CAN frame held in `CanSnapshot.frames` (computed display fields are lazy). */
export interface CanFrame {
  seq: number;
  atMs: number | null;
  deltaMs: number | null;
  network: string;
  id: number;
  idHex: string;
  extended: boolean;
  rtr: boolean;
  fd: boolean;
  dlc: number;
  dataHex: string;
  dataSpaced: string;
  j1939: J1939Decoded | null;
}

/** Options passed to `ClientCan.watch()` / `front.can.watch()`. */
export interface CanWatchOptions {
  /** Requested server batching interval in milliseconds (clamped to server `limits.can.ws_period_ms_min..max`). */
  periodMs?: number;
  /** Optional starting sequence cursor (`>= 0`); defaults to the client's current `latestSeq`. */
  afterSeq?: number;
}

/** High-level UI visibility state derived from connection state and server `CanSummary`. */
export type CanVisibilityState = 'unattached' | 'not-recording' | 'waiting' | 'recording' | 'ended';

/** Immutable snapshot published by `front.can` and `client.can`. */
export interface CanSnapshot {
  runId: string | null;
  visibility: CanVisibilityState;
  summary: CanSummary | null;
  monitor: CanMonitorMeta | null;
  ringLogBacked: boolean;
  serverTailEvicted: number;
  droppedTotal: number;
  frames: readonly CanFrame[];
  latest: readonly CanLatestEntry[];
  latestOverflow: number;
  maxAtMs: number | null;
  clientDropped: number;
  clientEvicted: number;
  watching: boolean;
  latestSeq: number;
}
