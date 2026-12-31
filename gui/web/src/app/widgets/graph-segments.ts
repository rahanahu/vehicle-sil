import type { ValueCondition, VariableReading } from '@vehicle-sil/gui-client';
import type { HistoryPoint } from '@vehicle-sil/gui-client/ui';

/** One finite numeric sample in virtual time. */
export interface NumericHistoryPoint {
  readonly sampleMs: number;
  readonly value: number;
}

/** Peer connection snapshot used to detect ECU outages and generation transitions. */
export interface GapPeerSnapshot {
  readonly connected: boolean;
  readonly connectionId?: number | null;
  readonly incarnation?: string | null;
}

/** State snapshot fed into `WaveformGapTracker.observe()`. */
export interface GapTrackerObservation {
  readonly resetKey: string;
  readonly oldestHistoryMs: number | null;
  readonly latestHistoryMs: number | null;
  readonly online: boolean;
  readonly runState: string;
  readonly connectionEpoch: number | null;
  readonly peer: GapPeerSnapshot | null;
  readonly condition: ValueCondition;
  readonly reading: VariableReading | undefined;
}

/**
 * Splits a virtual-time history into contiguous numeric segments.
 *
 * Flushes the active segment on any `null` / non-finite value, non-finite or non-monotonic
 * `sampleMs`, or recorded gap boundary `b` in `breakAfterMs` (`prev.sampleMs <= b && b < next.sampleMs`).
 * Preserves `0`, `false` (`0`), and `true` (`1`) as valid samples.
 */
export function splitHistorySegments(
  points: readonly HistoryPoint[],
  breakAfterMs?: ReadonlySet<number>,
): NumericHistoryPoint[][] {
  if (points.length === 0) return [];

  const breaks: number[] = [];
  if (breakAfterMs && breakAfterMs.size > 0) {
    for (const b of breakAfterMs) {
      if (typeof b === 'number' && Number.isFinite(b)) {
        breaks.push(b);
      }
    }
  }
  const hasBreakBetween = (prevMs: number, nextMs: number): boolean => {
    for (const b of breaks) {
      if (prevMs <= b && b < nextMs) return true;
    }
    return false;
  };

  const segments: NumericHistoryPoint[][] = [];
  let current: NumericHistoryPoint[] = [];
  const flush = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (const point of points) {
    const raw = point?.value;
    const y = typeof raw === 'boolean' ? Number(raw) : raw;
    if (
      !point ||
      typeof point.sampleMs !== 'number' ||
      !Number.isFinite(point.sampleMs) ||
      typeof y !== 'number' ||
      !Number.isFinite(y)
    ) {
      flush();
      continue;
    }
    if (current.length > 0) {
      const prev = current[current.length - 1];
      if (point.sampleMs <= prev.sampleMs || hasBreakBetween(prev.sampleMs, point.sampleMs)) {
        flush();
      }
    }
    current.push({ sampleMs: point.sampleMs, value: y });
  }
  flush();
  return segments;
}

/** Extracts the oldest (minimum) and latest (last) finite `sampleMs` from a history buffer. */
export function historyTimeBounds(points: readonly HistoryPoint[]): {
  readonly oldestMs: number | null;
  readonly latestMs: number | null;
} {
  let oldestMs: number | null = null;
  let latestMs: number | null = null;
  for (const point of points) {
    if (point && typeof point.sampleMs === 'number' && Number.isFinite(point.sampleMs)) {
      if (oldestMs === null || point.sampleMs < oldestMs) {
        oldestMs = point.sampleMs;
      }
      latestMs = point.sampleMs;
    }
  }
  return { oldestMs, latestMs };
}

/**
 * Tracks virtual-time gap boundaries for a single live variable waveform across:
 * - ECU stop/start (including same-value return, trailing pre-stop samples, and early post-restart
 *   `values` arriving ahead of `variables`)
 * - immediate ECU generation/connection_id transitions without an observed stop
 * - WebSocket disconnects and multi-frame resync bursts
 * - Run end (preserving existing boundaries) and Run/variable/config switches (full reset)
 *
 * Never arms gaps on Pause (`awaitingStopPoint` / `holding` / `paused`), Step, or Resume.
 */
export class WaveformGapTracker {
  private resetKey = '';
  private readonly breakAfterMs = new Set<number>();
  private lastSampleMs: number | null = null;
  private lastLiveConn: number | null = null;
  private stoppedPeerConn: number | null = null;
  private lastPeerKey = '';
  private lastLinkEpoch: number | null = null;
  private gapPending = false;
  private connAheadUnconfirmed = false;

  reset(resetKey = ''): void {
    this.resetKey = resetKey;
    this.breakAfterMs.clear();
    this.lastSampleMs = null;
    this.lastLiveConn = null;
    this.stoppedPeerConn = null;
    this.lastPeerKey = '';
    this.lastLinkEpoch = null;
    this.gapPending = false;
    this.connAheadUnconfirmed = false;
  }

  breaks(): ReadonlySet<number> {
    return this.breakAfterMs;
  }

  /** Merges external/inherited gap boundaries (for example, from another tab on the same run). */
  mergeBreaks(external: Iterable<number>, oldestHistoryMs: number | null = null): void {
    for (const b of external) {
      if (typeof b !== 'number' || !Number.isFinite(b)) continue;
      if (oldestHistoryMs !== null && b < oldestHistoryMs) continue;
      this.breakAfterMs.add(b);
    }
  }

  observe(obs: GapTrackerObservation): ReadonlySet<number> {
    if (obs.resetKey !== this.resetKey) {
      this.reset(obs.resetKey);
    }

    if (obs.oldestHistoryMs !== null) {
      for (const b of this.breakAfterMs) {
        if (b < obs.oldestHistoryMs) {
          this.breakAfterMs.delete(b);
        }
      }
    }

    // Once a run ends or crashes, preserve all recorded segments and gap boundaries intact.
    if (obs.runState === 'ended' || obs.runState === 'crashed' || obs.condition.kind === 'ended') {
      return this.breakAfterMs;
    }

    const latestMs = obs.latestHistoryMs;
    const cond = obs.condition;
    const reading = obs.reading ?? ('reading' in cond ? cond.reading : undefined);
    const rawConn = reading?.sampleConnection;
    const readingConn =
      typeof rawConn === 'number' && Number.isSafeInteger(rawConn) && rawConn > 0 ? rawConn : null;

    const peerInfo = obs.peer;
    const peerConnId =
      typeof peerInfo?.connectionId === 'number' &&
      Number.isSafeInteger(peerInfo.connectionId) &&
      peerInfo.connectionId > 0
        ? peerInfo.connectionId
        : null;
    const peerKey = peerInfo
      ? `${peerInfo.connected ? '1' : '0'}:${peerInfo.connectionId ?? ''}:${peerInfo.incarnation ?? ''}`
      : '';
    const peerChanged = this.lastPeerKey !== '' && peerKey !== '' && peerKey !== this.lastPeerKey;

    // Genuine WebSocket outage (never triggered by Pause awaitingStopPoint / holding).
    const wsDown =
      !obs.online ||
      (cond.kind === 'stale' && (cond.why === 'connection' || cond.why === 'reconnecting'));

    if (wsDown) {
      // Freeze lastSampleMs while offline/reconnecting so multi-frame reconnect bursts break
      // strictly at the pre-disconnect boundary.
      if (this.lastSampleMs !== null) {
        this.gapPending = true;
      }
      return this.breakAfterMs;
    }

    // WebSocket connection epoch changed between observations (handles reconnects that completed
    // between renders as well as socket-close epoch bumps fired before state transitions to closed).
    const epochChanged =
      this.lastLinkEpoch !== null &&
      obs.connectionEpoch !== null &&
      obs.connectionEpoch !== this.lastLinkEpoch;
    if (epochChanged) {
      if (this.lastSampleMs !== null) {
        this.gapPending = true;
      }
      // Do not commit a break until a strictly newer post-reconnect sample arrives; on socket
      // close, Connection flushes buffered pre-close values and bumps link epoch before setting
      // link state to 'closed'.
      const hasNewerSample =
        latestMs !== null && this.lastSampleMs !== null && latestMs > this.lastSampleMs;
      if (!hasNewerSample) {
        return this.breakAfterMs;
      }
    }

    // 1. Detect connection-ID change first (handles post-restart `values(cid: new)` arriving
    //    before `variables(connected: true, cid: new)`, and immediate generation swaps).
    const prevLiveConn = this.lastLiveConn;
    const connChanged =
      prevLiveConn !== null && readingConn !== null && readingConn !== prevLiveConn;
    if (connChanged) {
      if (this.lastSampleMs !== null) {
        this.breakAfterMs.add(this.lastSampleMs);
      }
      this.lastLiveConn = readingConn;
      this.gapPending = false;
      this.connAheadUnconfirmed = !(peerInfo?.connected === true && peerConnId === readingConn);
      if (obs.connectionEpoch !== null) {
        this.lastLinkEpoch = obs.connectionEpoch;
      }
      if (latestMs !== null) {
        this.lastSampleMs = latestMs;
      }
    }

    // 2. Detect ECU peer outage (never triggered by Pause awaitingStopPoint / holding).
    // Prefer authoritative peerInfo.connected when present so a lagging `cond.why === 'peer'`
    // notification from before variable-watch flush never re-arms a gap after reconnect.
    const rawPeerDown =
      peerInfo !== null ? !peerInfo.connected : cond.kind === 'stale' && cond.why === 'peer';
    if (!rawPeerDown) {
      this.stoppedPeerConn = null;
    }
    const knownDownConn = peerConnId ?? this.stoppedPeerConn ?? (connChanged ? prevLiveConn : null);
    const aheadOfDownPeer =
      readingConn !== null && knownDownConn !== null && readingConn > knownDownConn;
    const peerDown = rawPeerDown && !aheadOfDownPeer;
    if (peerDown && this.stoppedPeerConn === null) {
      this.stoppedPeerConn = peerConnId ?? this.lastLiveConn;
    }

    // 3. Update gap-pending state and pre-gap sample timestamp anchor.
    if (peerDown) {
      // Allow a same-batch trailing pre-stop sample from the same old connection without
      // bridging post-restart samples.
      if (
        latestMs !== null &&
        (!this.gapPending || (readingConn !== null && readingConn === this.lastLiveConn))
      ) {
        this.lastSampleMs = latestMs;
      }
      if (this.lastSampleMs !== null) {
        this.gapPending = true;
      }
      if (peerKey !== '') {
        this.lastPeerKey = peerKey;
      }
      return this.breakAfterMs;
    }

    if (aheadOfDownPeer) {
      if (latestMs !== null) {
        this.lastSampleMs = latestMs;
      }
      if (obs.connectionEpoch !== null) {
        this.lastLinkEpoch = obs.connectionEpoch;
      }
      if (peerKey !== '') {
        this.lastPeerKey = peerKey;
      }
      return this.breakAfterMs;
    }

    const isDelayedConnConfirm =
      this.connAheadUnconfirmed &&
      peerInfo?.connected === true &&
      peerConnId !== null &&
      peerConnId === this.lastLiveConn;
    if (isDelayedConnConfirm) {
      this.connAheadUnconfirmed = false;
    }

    const hasCurrentSample =
      reading !== undefined &&
      (cond.kind === 'live' ||
        cond.kind === 'paused' ||
        (cond.kind === 'stale' && cond.why === 'reading' && cond.awaitingStopPoint === true));

    const unattributedPeerSwap =
      !connChanged &&
      !isDelayedConnConfirm &&
      peerChanged &&
      (readingConn === null || peerConnId !== this.lastLiveConn);

    if (unattributedPeerSwap) {
      // When variables(swap) fires mid-batch after pre-swap values wrote into HistoryStore but
      // before watches publish the updated reading, anchor lastSampleMs to the pre-swap live
      // history tail and wait for the post-swap sample instead of splitting prematurely.
      const readingLagsHistory =
        reading === undefined ||
        (readingConn !== null &&
          peerConnId !== null &&
          readingConn === this.lastLiveConn &&
          peerConnId !== readingConn) ||
        (latestMs !== null && reading.sampleMs < latestMs);
      if (readingLagsHistory) {
        if (!this.gapPending && latestMs !== null) {
          this.lastSampleMs = latestMs;
        }
        if (this.lastSampleMs !== null) {
          this.gapPending = true;
        }
        if (peerKey !== '') {
          this.lastPeerKey = peerKey;
        }
        return this.breakAfterMs;
      }
      if (this.lastSampleMs !== null) {
        this.gapPending = true;
      }
    }

    if (hasCurrentSample) {
      if (this.gapPending && this.lastSampleMs !== null) {
        this.breakAfterMs.add(this.lastSampleMs);
        this.gapPending = false;
      }
      if (readingConn !== null) {
        this.lastLiveConn = readingConn;
        if (peerInfo?.connected === true && peerConnId === readingConn) {
          this.connAheadUnconfirmed = false;
        }
      }
      if (obs.connectionEpoch !== null) {
        this.lastLinkEpoch = obs.connectionEpoch;
      }
      if (latestMs !== null) {
        this.lastSampleMs = latestMs;
      }
    }

    if (peerKey !== '') {
      this.lastPeerKey = peerKey;
    }
    return this.breakAfterMs;
  }
}
