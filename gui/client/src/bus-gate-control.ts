// Shared headless bus-gate state and write controller (`@vehicle-sil/gui-client/ui`).
// Reuses `bus-gates.ts`, `Front`, `WriteBlock`, `WriteStatus`, and `WriteOutcomePhase` to unify
// watch lifecycle, boundary resets, per-peer target pinning, no-op suppression, atomic 3-variable
// batch writes, and passive settlement across Angular, Web Components, and custom screens.
import {
  ECU_CONNECTED_VARIABLE,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
} from './bus-gates';
import type { BusGateMode, BusGateNetwork, BusGateTargetMode } from './bus-gates';
import {
  ACTIVE_VAR_STATUSES,
  EMPTY_VARIABLES_STATE,
  OFFLINE_LINKS,
  RUN_STOP_STATES,
  SCHEMA_VAR_STATUSES,
  evaluateBlock,
  failurePhaseOf,
  isDisplayLive,
  isSessionStopped,
  isUnknownPhase,
  peerConnTargetSig,
  peerTargetOf,
  rawRecordOf,
  readBoolValue,
  readQueuedOnSettled,
  readWriteBridge,
  rowKeyOf,
  sameSnapshot,
  toActionError,
  watchKeyOf,
  watchRefsFor,
  writeStatusFromError,
  type BusGateRowState,
  type BusGateTargetPin,
  type BusGateWriteOutcome,
  type BusGateWriteQueued,
  type BusGatesSnapshot,
} from './bus-gate-control-helpers';
import { clientErrorSink } from './client';
import { isFrontClosed, tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type FrontQueuedOperation,
  type FrontWriteOptions,
  type Link,
  type Reason,
  type RunState,
} from './front-types';
import type { RunTarget } from './run-target';
import { sameRunTarget } from './session';
import { Writable, validateSubscribeOptions, type Readable } from './values';
import { IDLE_WRITE_STATUS, type WriteOutcomePhase, type WriteStatus } from './variable-state';
import {
  WATCH_PERIODS_MS,
  type OperationView,
  type QueuedOperation,
  type VariableWatch,
  type VariablesState,
  type VariablesStatus,
  type WatchValues,
  type WriteTargetRef,
} from './variables-types';
import { failedOutcome, formatFailedOperationMessage } from './write-outcome';

export type {
  BusGateRowState,
  BusGateTargetPin,
  BusGateWriteOutcome,
  BusGateWriteQueued,
  BusGatesSnapshot,
};

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

/** Options accepted by `createBusGates()`. */
export interface BusGatesOptions {
  readonly peer?: string | null | undefined;
  readonly network?: string | null | undefined;
  readonly gates?: readonly BusGateNetwork[] | null | undefined;
  readonly periodMs?: number | undefined;
  /** Whether the view is currently visible and allowed to hold a live variable watch (default `true`). */
  readonly visible?: boolean | undefined;
  readonly onWriteQueued?: ((detail: BusGateWriteQueued) => void) | undefined;
  readonly onWriteResult?: ((detail: BusGateWriteOutcome) => void) | undefined;
}

/** Execution-time target pinning options for `BusGatesController.selectMode()`. */
export interface BusGateSelectOptions {
  /** Target pin captured earlier (for example on `pointerdown` / `keydown` via `captureTarget()`). */
  readonly pin?: BusGateTargetPin | null | undefined;
  /** Explicit `RunTarget` pin when callers manage run pinning externally. */
  readonly target?: RunTarget | null | undefined;
}

/** Headless controller managing bus-gate watches, target pinning, and atomic 3-variable writes. */
export interface BusGatesController {
  readonly state: Readable<BusGatesSnapshot>;
  /** Controls whether the controller holds a live watch while online and running. */
  setVisible(visible: boolean): void;
  /** Replaces an explicit gate list (`null` returns to automatic discovery from `peers`). */
  setGates(gates: readonly BusGateNetwork[] | null): void;
  /** Captures the current run and peer generation target at gesture start. */
  captureTarget(peer: string): BusGateTargetPin | null;
  /** Returns `true` only while `pin` still belongs to the uninterrupted target of this controller. */
  isTargetCurrent(pin: BusGateTargetPin | null | undefined): boolean;
  /**
   * Switches `(peer, network)` to `targetMode` with one atomic 3-variable `POST api/write` batch.
   * Returns `true` if a write was started, or `false` if blocked, busy, stale, or already matching.
   */
  selectMode(
    peer: string,
    network: string,
    targetMode: BusGateTargetMode,
    options?: BusGateSelectOptions,
  ): boolean;
  /** Unsubscribes all listeners, closes active watches, and invalidates captured pins. */
  close(): void;
}

interface PendingWrite {
  readonly token: number;
  readonly mode: BusGateTargetMode;
}

interface RowWriteEntry {
  peer: string;
  targetSig: string;
  generation: number;
  sending: PendingWrite | null;
  queued: PendingWrite[];
  shownToken: number;
  writePhase: WriteOutcomePhase;
  writeStatus: WriteStatus;
  problem: Reason | null;
}

interface PinMeta {
  readonly boundaryGen: number;
  readonly peerEpoch: number;
  readonly targetSig: string;
}

/**
 * Creates a DOM-free reactive controller for per-bus directional gates (`ecu.connected` and
 * `ecu.bus.<net>.{connected,tx,rx}`) backed by an existing `Front`.
 */
export function createBusGates(front: Front, options?: BusGatesOptions): BusGatesController {
  const periodMs = options?.periodMs;
  if (
    periodMs !== undefined &&
    (typeof periodMs !== 'number' ||
      !Number.isFinite(periodMs) ||
      periodMs < WATCH_PERIOD_MS_MIN ||
      periodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }

  const peerFilter = options?.peer && options.peer.length > 0 ? options.peer : null;
  const networkFilter = options?.network && options.network.length > 0 ? options.network : null;
  const onWriteQueued = options?.onWriteQueued;
  const onWriteResult = options?.onWriteResult;

  const low = tryGetLowClient(front);
  const varsApi = low?.variables;
  const sessionApi = low?.session;
  const sessionReadable = sessionApi?.session;
  const writeBridge = readWriteBridge(front);
  const errorSink = low ? clientErrorSink(low) : undefined;

  const callUserHook = <T>(fn: ((detail: T) => void) | undefined, detail: T): void => {
    if (!fn) return;
    try {
      fn(detail);
    } catch (error) {
      errorSink?.(error);
    }
  };

  let explicitGates: readonly BusGateNetwork[] | null =
    options?.gates !== undefined ? (options.gates ? [...options.gates] : null) : null;
  let visible = options?.visible ?? true;
  let closed = false;

  let activeWatch: VariableWatch | null = null;
  let stopWatchValues: (() => void) | null = null;
  let activeWatchKey = '';
  let watchNeedsSeed = false;
  let staleWatchValues: WatchValues | null = null;
  let latestValues: WatchValues | null = null;

  let boundaryGen = 0;
  let peerEpochSeq = 0;
  let nextToken = 0;
  let hostShownToken = 0;
  let hostWritePhase: WriteOutcomePhase = 'idle';

  const rowWrites = new Map<string, RowWriteEntry>();
  const pendingSettledUnsubs = new Set<() => void>();
  const peerEpochs = new Map<string, number>();
  const peerTargetSigs = new Map<string, string>();
  const peerPins = new Map<string, BusGateTargetPin>();
  const pinMeta = new WeakMap<BusGateTargetPin, PinMeta>();
  const activeSubscribers = new Set<() => void>();

  let currentRows: BusGateNetwork[] = [];
  let refreshing = false;
  let dirty = false;

  const readVariablesState = (): VariablesState => {
    if (varsApi) return varsApi.state.get();
    const peers = front.peers?.get() ?? [];
    const status = front.status.get();
    const derivedStatus: VariablesStatus =
      status.run === 'ended' || status.run === 'crashed'
        ? 'ended'
        : status.run === 'none'
          ? 'unknown'
          : peers.length > 0
            ? 'ready'
            : 'connecting';
    return {
      ...EMPTY_VARIABLES_STATE,
      run_id: status.run_id,
      status: derivedStatus,
      peers: [...peers],
    };
  };

  const currentRunTarget = (): RunTarget | null => {
    const statusTarget = front.status.get().target;
    if (statusTarget) return statusTarget;
    if (sessionApi && typeof sessionApi.currentTarget === 'function') {
      return sessionApi.currentTarget();
    }
    return null;
  };

  const currentInstance = (): string | null => currentRunTarget()?.instance ?? null;

  let lastInstance: string | null = currentInstance();
  let lastSession: string | null = readVariablesState().run_id;
  let lastRun: RunState = front.status.get().run;
  let lastSessionStopped = isSessionStopped(sessionReadable?.get() ?? null);
  let lastLink: Link = front.status.get().link;
  let lastVarsStatus: VariablesStatus = readVariablesState().status;

  const resetRowEntry = (entry: RowWriteEntry): void => {
    if (entry.shownToken === hostShownToken && hostShownToken > 0) {
      hostShownToken = 0;
      hostWritePhase = 'idle';
    }
    entry.generation += 1;
    entry.sending = null;
    entry.queued.length = 0;
    entry.shownToken = 0;
    entry.writePhase = 'idle';
    entry.writeStatus = IDLE_WRITE_STATUS;
    entry.problem = null;
  };

  const bumpPeerEpoch = (peer: string, nextSig: string): void => {
    peerEpochs.set(peer, ++peerEpochSeq);
    peerTargetSigs.set(peer, nextSig);
    peerPins.delete(peer);
    for (const entry of rowWrites.values()) {
      if (entry.peer === peer) {
        resetRowEntry(entry);
        entry.targetSig = nextSig;
      }
    }
  };

  const syncPeerTargets = (varsState: VariablesState): void => {
    const byName = new Map(varsState.peers.map((p) => [p.name, p]));
    for (const peer of varsState.peers) {
      const nextSig = peerConnTargetSig(peer);
      const prevSig = peerTargetSigs.get(peer.name);
      if (prevSig === undefined) {
        peerTargetSigs.set(peer.name, nextSig);
      } else if (prevSig !== nextSig) {
        bumpPeerEpoch(peer.name, nextSig);
      }
    }
    for (const [name, prevSig] of [...peerTargetSigs]) {
      if (!byName.has(name) && prevSig !== '') {
        bumpPeerEpoch(name, '');
      }
    }
  };

  const inspectVariablesMessage = (vars: unknown): void => {
    const rec = rawRecordOf(vars);
    if (!rec) return;
    if (typeof rec['state'] === 'string' && rec['state'] !== 'ready') {
      boundaryGen += 1;
      peerPins.clear();
    }
    const peers = rec['peers'];
    if (!Array.isArray(peers)) return;
    const seen = new Set<string>();
    for (const item of peers) {
      const peerRec = rawRecordOf(item);
      if (!peerRec || typeof peerRec['name'] !== 'string') continue;
      const name = peerRec['name'];
      seen.add(name);
      const nextSig = peerConnTargetSig({
        connected: peerRec['connected'] === true,
        incarnation: typeof peerRec['incarnation'] === 'string' ? peerRec['incarnation'] : null,
        connection_id:
          typeof peerRec['connection_id'] === 'number' ? peerRec['connection_id'] : null,
      });
      const prevSig = peerTargetSigs.get(name);
      if (prevSig === undefined) {
        peerTargetSigs.set(name, nextSig);
      } else if (prevSig !== nextSig) {
        bumpPeerEpoch(name, nextSig);
      }
    }
    for (const [name, prevSig] of [...peerTargetSigs]) {
      if (!seen.has(name) && prevSig !== '') {
        bumpPeerEpoch(name, '');
      }
    }
  };

  const closeWatch = (): void => {
    stopWatchValues?.();
    stopWatchValues = null;
    activeWatch?.close();
    activeWatch = null;
    activeWatchKey = '';
    watchNeedsSeed = false;
    staleWatchValues = null;
    latestValues = null;
  };

  const resetPendingAndDisplayed = (): void => {
    if (latestValues !== null) staleWatchValues = latestValues;
    boundaryGen += 1;
    hostShownToken = 0;
    hostWritePhase = 'idle';
    watchNeedsSeed = true;
    latestValues = null;
    peerPins.clear();
    for (const entry of rowWrites.values()) resetRowEntry(entry);
    rowWrites.clear();
  };

  const markDisconnectedUnknown = (): void => {
    if (latestValues !== null) staleWatchValues = latestValues;
    boundaryGen += 1;
    watchNeedsSeed = true;
    latestValues = null;
    peerPins.clear();
    let anyUnknown = false;
    for (const entry of rowWrites.values()) {
      const hadInFlight = entry.sending !== null || entry.queued.length > 0;
      entry.generation += 1;
      entry.sending = null;
      entry.queued.length = 0;
      if (hadInFlight || entry.writePhase === 'sending' || entry.writePhase === 'queued') {
        entry.writePhase = 'unknown';
        entry.writeStatus = {
          kind: 'closed',
          message: 'the connection to the GUI server closed before application was confirmed',
          code: 'disconnected',
        };
        anyUnknown = true;
      }
    }
    if (anyUnknown || hostWritePhase === 'sending' || hostWritePhase === 'queued') {
      hostWritePhase = 'unknown';
    }
  };

  const syncWatch = (rows: readonly BusGateNetwork[], shouldWatch: boolean): void => {
    if (!varsApi || !shouldWatch || rows.length === 0) {
      closeWatch();
      return;
    }
    const refs = watchRefsFor(rows);
    const nextKey = watchKeyOf(refs);
    if (nextKey === activeWatchKey && activeWatch !== null) {
      if (watchNeedsSeed) {
        watchNeedsSeed = false;
        const current = activeWatch.values.get();
        if (current !== staleWatchValues) {
          staleWatchValues = null;
          latestValues = current;
        }
      }
      return;
    }
    closeWatch();
    activeWatchKey = nextKey;
    activeWatch = varsApi.watch(refs, periodMs !== undefined ? { periodMs } : undefined);
    latestValues = activeWatch.values.get();
    stopWatchValues = activeWatch.values.subscribe((vals) => {
      if (closed) return;
      watchNeedsSeed = false;
      staleWatchValues = null;
      latestValues = vals;
      refresh();
    });
  };

  const stablePinFor = (
    peer: string,
    varsState: VariablesState,
    live: boolean,
  ): BusGateTargetPin | null => {
    if (!live || closed || isFrontClosed(front)) return null;
    const runTarget = currentRunTarget();
    const peerEntry = varsState.peers.find((p) => p.name === peer);
    if (peerEntry && !peerEntry.connected) return null;
    const pTarget = peerTargetOf(peerEntry);
    const sig = peerConnTargetSig(peerEntry);
    const epoch = peerEpochs.get(peer) ?? 0;
    const existing = peerPins.get(peer);
    if (existing) {
      const meta = pinMeta.get(existing);
      if (
        meta &&
        meta.boundaryGen === boundaryGen &&
        meta.peerEpoch === epoch &&
        meta.targetSig === sig &&
        sameRunTarget(existing.target, runTarget)
      ) {
        return existing;
      }
    }
    const frozenRunTarget: RunTarget | null = runTarget
      ? Object.freeze({ instance: runTarget.instance, run_id: runTarget.run_id })
      : null;
    const pin: BusGateTargetPin = Object.freeze({
      peer,
      target: frozenRunTarget,
      peerTarget: pTarget,
    });
    pinMeta.set(pin, { boundaryGen, peerEpoch: epoch, targetSig: sig });
    peerPins.set(peer, pin);
    return pin;
  };

  const buildSnapshot = (): BusGatesSnapshot => {
    const varsState = readVariablesState();
    const status = front.status.get();
    const sessionView = sessionReadable?.get() ?? null;

    const instance = currentInstance();
    const sessionStopped = isSessionStopped(sessionView);
    const instanceChanged = instance !== lastInstance;
    const sessionChanged = varsState.run_id !== lastSession;
    const runBoundary =
      status.run !== lastRun && (RUN_STOP_STATES.has(status.run) || RUN_STOP_STATES.has(lastRun));
    const sessionBoundary = sessionStopped !== lastSessionStopped;
    const disconnected = status.link !== lastLink && OFFLINE_LINKS.has(status.link);
    const varsInactive =
      varsState.status !== lastVarsStatus && !ACTIVE_VAR_STATUSES.has(varsState.status);

    if (instanceChanged || sessionChanged || runBoundary || sessionBoundary || varsInactive) {
      resetPendingAndDisplayed();
    } else if (disconnected) {
      markDisconnectedUnknown();
    }
    lastInstance = instance;
    lastSession = varsState.run_id;
    lastRun = status.run;
    lastSessionStopped = sessionStopped;
    lastLink = status.link;
    lastVarsStatus = varsState.status;

    syncPeerTargets(varsState);

    let gates: BusGateNetwork[];
    if (explicitGates !== null) {
      gates = [...explicitGates];
    } else {
      const showSchema = status.run !== 'none' && SCHEMA_VAR_STATUSES.has(varsState.status);
      gates = showSchema
        ? discoverBusGateNetworks(varsState.peers, { peer: peerFilter, network: networkFilter })
        : [];
    }
    currentRows = gates;

    const live = isDisplayLive(status, varsState, sessionView);
    syncWatch(gates, visible && live);

    const peerConnectedByName = new Map<string, boolean>();
    for (const p of varsState.peers) peerConnectedByName.set(p.name, p.connected);

    const values = live ? latestValues : null;
    let anyWritable = false;

    const rows: BusGateRowState[] = gates.map((gate) => {
      const key = rowKeyOf(gate.peer, gate.network);
      const livePeerConnected = peerConnectedByName.get(gate.peer) ?? gate.peerConnected;
      const ecuConnected = gate.hasEcuConnected
        ? readBoolValue(values, gate.peer, ECU_CONNECTED_VARIABLE)
        : true;
      const busConnected = readBoolValue(values, gate.peer, gate.connected);
      const busTx = readBoolValue(values, gate.peer, gate.tx);
      const busRx = readBoolValue(values, gate.peer, gate.rx);
      const state = computeBusGateState(ecuConnected, busConnected, busTx, busRx);

      const evaluated = evaluateBlock(
        gate,
        livePeerConnected,
        status,
        varsState,
        sessionView,
        front,
        writeBridge,
      );
      const block = evaluated?.block ?? null;
      const blockReason = evaluated?.reason ?? null;
      const canWrite = block === null;
      if (canWrite) anyWritable = true;

      const write = rowWrites.get(key);
      const busy = (write?.sending ?? null) !== null;
      const queuedCount = write?.queued.length ?? 0;
      const pendingMode: BusGateTargetMode | null =
        write?.sending?.mode ?? (queuedCount > 0 ? write!.queued[queuedCount - 1]!.mode : null);
      const pressedMode: BusGateMode = pendingMode ?? state.mode;
      const writePhase: WriteOutcomePhase =
        (write?.shownToken ?? 0) > 0 ? write!.writePhase : 'idle';
      const writeStatus: WriteStatus =
        (write?.shownToken ?? 0) > 0 ? write!.writeStatus : IDLE_WRITE_STATUS;
      const problem = write?.problem ?? null;
      const target = stablePinFor(gate.peer, varsState, live);

      return Object.freeze({
        key,
        gate,
        state,
        target,
        pendingMode,
        pressedMode,
        block,
        blockReason,
        canWrite,
        busy,
        disabled: !canWrite || busy,
        queuedCount,
        writePhase,
        writeStatus,
        problem,
      });
    });

    return Object.freeze({
      live,
      rows: Object.freeze(rows),
      canWrite: anyWritable,
      writePhase: hostShownToken > 0 ? hostWritePhase : 'idle',
    });
  };

  syncPeerTargets(readVariablesState());
  const cell = new Writable<BusGatesSnapshot>(buildSnapshot(), sameSnapshot, errorSink);

  const refresh = (): void => {
    if (closed) return;
    if (refreshing) {
      dirty = true;
      return;
    }
    refreshing = true;
    try {
      do {
        dirty = false;
        cell.set(buildSnapshot());
      } while (dirty && !closed);
    } finally {
      refreshing = false;
    }
  };

  const ensureRowWrite = (key: string, peer: string): RowWriteEntry => {
    let entry = rowWrites.get(key);
    if (!entry) {
      entry = {
        peer,
        targetSig: peerTargetSigs.get(peer) ?? '',
        generation: 0,
        sending: null,
        queued: [],
        shownToken: 0,
        writePhase: 'idle',
        writeStatus: IDLE_WRITE_STATUS,
        problem: null,
      };
      rowWrites.set(key, entry);
    }
    return entry;
  };

  const removeQueued = (entry: RowWriteEntry, token: number): void => {
    const idx = entry.queued.findIndex((item) => item.token === token);
    if (idx >= 0) entry.queued.splice(idx, 1);
  };

  const isTargetCurrent = (pin: BusGateTargetPin | null | undefined): boolean => {
    if (!pin || closed || isFrontClosed(front)) return false;
    const meta = pinMeta.get(pin);
    if (!meta) return false;
    const varsState = readVariablesState();
    const status = front.status.get();
    const sessionView = sessionReadable?.get() ?? null;
    if (!isDisplayLive(status, varsState, sessionView)) return false;
    if (meta.boundaryGen !== boundaryGen) return false;
    if (meta.peerEpoch !== (peerEpochs.get(pin.peer) ?? 0)) return false;
    if (!sameRunTarget(pin.target, currentRunTarget())) return false;
    const peerEntry = varsState.peers.find((p) => p.name === pin.peer);
    if (peerEntry && !peerEntry.connected) return false;
    if (peerConnTargetSig(peerEntry) !== meta.targetSig) return false;
    return true;
  };

  const unsubs: (() => void)[] = [];
  if (typeof sessionApi?.onMessages === 'function') {
    unsubs.push(
      sessionApi.onMessages((batch) => {
        if (closed) return;
        const activeRunId = sessionApi.session.get()?.id ?? null;
        for (const msg of batch) {
          if (msg.type === 'variables' && (activeRunId === null || msg.run_id === activeRunId)) {
            inspectVariablesMessage(msg.variables);
          }
        }
      }),
    );
  }
  if (varsApi) {
    unsubs.push(varsApi.state.subscribe(refresh));
  } else if (front.peers) {
    unsubs.push(front.peers.subscribe(refresh));
  }
  unsubs.push(front.status.subscribe(refresh));
  unsubs.push(front.controls.subscribe(refresh));
  if (writeBridge) unsubs.push(writeBridge.onCompoundChange(refresh));
  if (sessionReadable) unsubs.push(sessionReadable.subscribe(refresh));

  return {
    state: {
      get: () => cell.get(),
      subscribe: (listener, subOptions) => {
        if (closed) {
          validateSubscribeOptions(subOptions, 'state.subscribe');
          return () => undefined;
        }
        const off = cell.subscribe(listener, subOptions);
        if (subOptions?.signal?.aborted) return off;
        const onAbort = () => activeSubscribers.delete(tracked);
        const tracked = () => {
          activeSubscribers.delete(tracked);
          if (subOptions?.signal) {
            try {
              subOptions.signal.removeEventListener('abort', onAbort);
            } catch {
              // Ignore cleanup errors on custom AbortSignalLike implementations.
            }
          }
          off();
        };
        activeSubscribers.add(tracked);
        subOptions?.signal?.addEventListener('abort', onAbort, { once: true });
        return tracked;
      },
    },

    setVisible(nextVisible: boolean): void {
      if (closed || visible === nextVisible) return;
      visible = nextVisible;
      refresh();
    },

    setGates(gates: readonly BusGateNetwork[] | null): void {
      if (closed) return;
      explicitGates = gates === null ? null : [...gates];
      refresh();
    },

    captureTarget(peer: string): BusGateTargetPin | null {
      if (closed || isFrontClosed(front)) return null;
      refresh();
      const varsState = readVariablesState();
      const status = front.status.get();
      const sessionView = sessionReadable?.get() ?? null;
      return stablePinFor(peer, varsState, isDisplayLive(status, varsState, sessionView));
    },

    isTargetCurrent,

    selectMode(
      peer: string,
      network: string,
      targetMode: BusGateTargetMode,
      selectOptions?: BusGateSelectOptions,
    ): boolean {
      if (closed || isFrontClosed(front)) return false;
      refresh();
      if (closed) return false;

      if (selectOptions && 'pin' in selectOptions) {
        const pin = selectOptions.pin;
        if (!pin || pin.peer !== peer || !isTargetCurrent(pin)) return false;
      }

      const key = rowKeyOf(peer, network);
      const net = currentRows.find((r) => rowKeyOf(r.peer, r.network) === key);
      if (!net) return false;

      const status = front.status.get();
      const varsState = readVariablesState();
      const sessionView = sessionReadable?.get() ?? null;
      const peerEntry = varsState.peers.find((p) => p.name === peer);
      const livePeerConnected = peerEntry ? peerEntry.connected : net.peerConnected;
      if (
        evaluateBlock(
          net,
          livePeerConnected,
          status,
          varsState,
          sessionView,
          front,
          writeBridge,
        ) !== null
      ) {
        return false;
      }

      const entry = ensureRowWrite(key, peer);
      if (entry.sending !== null) return false;

      const writes = busGateWritesForMode(net.network, targetMode);
      const pendingMode =
        entry.queued.length > 0 ? entry.queued[entry.queued.length - 1]!.mode : null;
      if (pendingMode !== null) {
        if (pendingMode === targetMode) return false;
      } else {
        const values = isDisplayLive(status, varsState, sessionView) ? latestValues : null;
        const curConnected = readBoolValue(values, net.peer, net.connected);
        const curTx = readBoolValue(values, net.peer, net.tx);
        const curRx = readBoolValue(values, net.peer, net.rx);
        if (
          net.connected !== null &&
          net.tx !== null &&
          net.rx !== null &&
          curConnected === writes[net.connected] &&
          curTx === writes[net.tx] &&
          curRx === writes[net.rx]
        ) {
          return false;
        }
      }

      const activePin = selectOptions?.pin ?? stablePinFor(peer, varsState, true);
      const pinnedRunTarget: RunTarget | null =
        selectOptions?.target !== undefined ? selectOptions.target : (activePin?.target ?? null);
      const pinnedPeerTarget: WriteTargetRef | null =
        activePin?.peerTarget ?? peerTargetOf(peerEntry);

      const token = ++nextToken;
      const gen = entry.generation;
      const bGen = boundaryGen;
      hostShownToken = token;
      hostWritePhase = 'sending';
      entry.sending = { token, mode: targetMode };
      entry.shownToken = token;
      entry.writePhase = 'sending';
      entry.writeStatus = { kind: 'sending', value: targetMode };
      entry.problem = null;
      refresh();
      if (closed || gen !== entry.generation || bGen !== boundaryGen) return false;

      const eventName = `ecu.bus.${net.network}`;

      const handleApplied = (operation: OperationView): void => {
        if (closed) return;
        const peerResult = Object.hasOwn(operation.peers, net.peer)
          ? operation.peers[net.peer]
          : undefined;
        if (gen === entry.generation && bGen === boundaryGen) {
          removeQueued(entry, token);
          if (entry.shownToken === token && !isUnknownPhase(entry.writePhase)) {
            entry.writePhase = 'applied';
            entry.writeStatus = { kind: 'applied', at_ms: peerResult?.applied_at_ms ?? null };
            entry.problem = null;
          }
          if (hostShownToken === token && !isUnknownPhase(hostWritePhase)) {
            hostWritePhase = 'applied';
          }
          refresh();
        }
        callUserHook(onWriteResult, {
          ok: true,
          run_id: operation.run_id,
          seq: operation.seq,
          peer: net.peer,
          network: net.network,
          name: eventName,
          mode: targetMode,
          applied_at_ms: peerResult?.applied_at_ms ?? null,
          late: peerResult?.late ?? false,
        });
      };

      const handleFailed = (error: unknown, seq?: number): void => {
        if (closed) return;
        const actionErr = toActionError(error);
        const phase = failurePhaseOf(actionErr);
        if (gen === entry.generation && bGen === boundaryGen) {
          removeQueued(entry, token);
          if (entry.shownToken === token) {
            entry.writePhase = phase;
            entry.writeStatus = writeStatusFromError(error, actionErr);
            entry.problem = { code: actionErr.code, message: actionErr.message };
          }
          if (hostShownToken === token) hostWritePhase = phase;
          refresh();
        }
        const resolvedSeq = seq ?? actionErr.operation?.seq;
        callUserHook(onWriteResult, {
          ok: false,
          peer: net.peer,
          network: net.network,
          name: eventName,
          mode: targetMode,
          error: actionErr,
          phase,
          ...(resolvedSeq !== undefined ? { seq: resolvedSeq } : {}),
        });
      };

      const dispatchWriteOptions = (): FrontWriteOptions | undefined => {
        if (pinnedRunTarget === null && pinnedPeerTarget === null) return undefined;
        return {
          ...(pinnedRunTarget !== null ? { target: pinnedRunTarget } : {}),
          ...(pinnedPeerTarget !== null ? { targets: { [net.peer]: pinnedPeerTarget } } : {}),
        };
      };

      void (async () => {
        let queued: FrontQueuedOperation | QueuedOperation;
        try {
          const writeOpts = dispatchWriteOptions();
          if (writeBridge) {
            queued =
              writeOpts !== undefined
                ? await writeBridge.enqueueGrouped({ [net.peer]: writes }, writeOpts)
                : await writeBridge.enqueueGrouped({ [net.peer]: writes });
          } else if (typeof front.enqueueVariables === 'function' && !net.peer.includes('.')) {
            const flat: Record<string, boolean> = {};
            for (const [varName, val] of Object.entries(writes)) {
              flat[`${net.peer}.${varName}`] = val;
            }
            queued =
              writeOpts !== undefined
                ? await front.enqueueVariables(flat, writeOpts)
                : await front.enqueueVariables(flat);
          } else if (varsApi) {
            const lowOpts =
              pinnedRunTarget !== null || pinnedPeerTarget !== null
                ? {
                    ...(pinnedRunTarget !== null ? { instance: pinnedRunTarget.instance } : {}),
                    ...(pinnedPeerTarget !== null
                      ? { targets: { [net.peer]: pinnedPeerTarget } }
                      : {}),
                  }
                : undefined;
            queued =
              lowOpts !== undefined
                ? await varsApi.enqueue({ [net.peer]: writes }, lowOpts)
                : await varsApi.enqueue({ [net.peer]: writes });
          } else {
            throw new ActionError(
              'not-ready',
              'bus gate write transport is unavailable',
              'refused',
            );
          }
        } catch (error: unknown) {
          if (entry.sending?.token === token) entry.sending = null;
          handleFailed(error);
          return;
        }
        if (entry.sending?.token === token) entry.sending = null;
        if (closed) return;
        if (gen === entry.generation && bGen === boundaryGen) {
          entry.queued.push({ token, mode: targetMode });
          if (entry.shownToken === token && !isUnknownPhase(entry.writePhase)) {
            entry.writePhase = 'queued';
            entry.writeStatus = { kind: 'queued', seq: queued.seq, value: targetMode };
          }
          if (hostShownToken === token && !isUnknownPhase(hostWritePhase)) {
            hostWritePhase = 'queued';
          }
          refresh();
        }

        callUserHook(onWriteQueued, {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: net.peer,
          network: net.network,
          name: eventName,
          mode: targetMode,
        });
        if (closed) return;

        // Subscribe passively to WS operations / disconnect / run-boundary settlement (no wall-clock
        // `applied()` timeout) so paused writes remain `queued` until progress or connection loss.
        const onSettled = readQueuedOnSettled(queued);
        if (onSettled) {
          let unsub: (() => void) | null = null;
          let settled = false;
          const cleanupSub = () => {
            settled = true;
            if (unsub) {
              pendingSettledUnsubs.delete(unsub);
              unsub();
              unsub = null;
            }
          };
          unsub = onSettled((outcome) => {
            cleanupSub();
            if (outcome instanceof Error) {
              handleFailed(outcome, queued.seq);
            } else if (outcome.state === 'applied') {
              handleApplied(outcome);
            } else {
              handleFailed(
                new ActionError(
                  outcome.state,
                  formatFailedOperationMessage(outcome),
                  failedOutcome(outcome),
                  [],
                  undefined,
                  outcome,
                ),
                queued.seq,
              );
            }
          });
          if (settled) {
            unsub();
            unsub = null;
          } else {
            pendingSettledUnsubs.add(unsub);
          }
          return;
        }

        try {
          const operation = await queued.applied();
          handleApplied(operation);
        } catch (error: unknown) {
          handleFailed(error, queued.seq);
        }
      })();

      return true;
    },

    close(): void {
      if (closed) return;
      closed = true;
      closeWatch();
      for (const unsub of [...pendingSettledUnsubs]) unsub();
      pendingSettledUnsubs.clear();
      for (const unsub of unsubs) unsub();
      unsubs.length = 0;
      for (const unsub of [...activeSubscribers]) unsub();
      activeSubscribers.clear();
      peerPins.clear();
      rowWrites.clear();
    },
  };
}
