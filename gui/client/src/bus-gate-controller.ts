// Headless live controller for per-bus ECU connection gates (`ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}`).
// Owns watch lifecycle, boundary resets, no-op click suppression, concurrent batch-write queue tracking,
// optimistic `pendingMode`/`pressedMode`, and unified write-block priority evaluation with zero DOM or framework deps.
import {
  BUS_GATE_MODES,
  ECU_CONNECTED_VARIABLE,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
} from './bus-gates';
import type { BusGateMode, BusGateNetwork, BusGateState, BusGateTargetMode } from './bus-gates';
import { clientErrorSink, type GuiClient } from './client';
import { ActionError, type Front, type FrontStatus, type Link, type RunState } from './front-types';
import { type Reason, type SessionView, launcherAnswer, runOutcome } from './session-state';
import { Writable, type ErrorSink, type Readable } from './values';
import { type WriteStatus, isWriteError } from './variable-state';
import {
  WATCH_PERIODS_MS,
  WriteError,
  type ClientVariables,
  type OperationView,
  type QueuedOperation,
  type VariableRef,
  type VariableWatch,
  type VariablesState,
  type VariablesStatus,
  type WatchValues,
} from './variables';

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

const RUN_STOP_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
const OFFLINE_LINKS = new Set<Link>(['offline', 'rejected', 'incompatible']);
const INACTIVE_VAR_STATUSES = new Set<VariablesStatus>(['unknown', 'off', 'failed', 'ended']);

const IDLE_WRITE: WriteStatus = { kind: 'idle' };

const EMPTY_VARIABLES_STATE: VariablesState = {
  session: null,
  status: 'off',
  reason: null,
  peers: [],
  availability: new Map(),
  peersOmitted: 0,
  variablesOmitted: 0,
};

/** Machine-readable reason why a bus gate row cannot currently be written. */
export type BusGateBlockKind =
  | 'rejected'
  | 'incompatible'
  | 'disconnected'
  | 'connecting'
  | 'ended'
  | 'not-ready'
  | 'read-only'
  | 'peer-disconnected'
  | 'launcher';

/** Simplified lifecycle status of a bus gate write (`data-write-status`). */
export type BusGateWriteStatusKind = 'idle' | 'sending' | 'queued' | 'applied' | 'failed';

/** Queued batch write notification emitted once `POST /api/write` is accepted by the server. */
export interface BusGateWriteQueued {
  readonly session: string;
  readonly seq: number;
  readonly peer: string;
  readonly network: string;
  /** Canonical virtual event target name (`ecu.bus.<network>`). */
  readonly name: string;
  readonly mode: BusGateTargetMode;
}

/** Terminal batch write outcome emitted when a bus gate write applies or fails. */
export type BusGateWriteOutcome =
  | {
      readonly ok: true;
      readonly session: string;
      readonly seq: number;
      readonly peer: string;
      readonly network: string;
      readonly name: string;
      readonly mode: BusGateTargetMode;
      readonly appliedAtMs: number | null;
      readonly late: boolean;
    }
  | {
      readonly ok: false;
      readonly peer: string;
      readonly network: string;
      readonly name: string;
      readonly mode: BusGateTargetMode;
      readonly error: ActionError;
      readonly seq?: number;
    };

/** Live state of one `(peer, network)` bus gate row. */
export interface BusGateRowState {
  /** Stable composite key (`${peer}\0${network}`). */
  readonly key: string;
  readonly gate: BusGateNetwork;
  /** Observed effective TX/RX, parent ECU override, and per-bus gate mode. */
  readonly state: BusGateState;
  /** Mode currently being sent or queued (`null` when no write is in flight or queued). */
  readonly pendingMode: BusGateTargetMode | null;
  /** Mode that should appear pressed (`pendingMode ?? state.mode`). */
  readonly pressedMode: BusGateMode;
  /** Why writes are currently blocked (`null` when writable). */
  readonly block: BusGateBlockKind | null;
  /** Machine code and English sentence for `block` (`null` when writable). */
  readonly blockReason: Reason | null;
  /** True when `block === null`. */
  readonly canWrite: boolean;
  /** True while `POST /api/write` is in flight before server acceptance. */
  readonly busy: boolean;
  /** True when mode buttons should be disabled (`!canWrite || busy`). */
  readonly disabled: boolean;
  /** Number of accepted batch writes currently queued waiting for an ECU step. */
  readonly queuedCount: number;
  /** Rich write status for the latest user-initiated write on this row. */
  readonly writeStatus: WriteStatus;
  /** Simplified write status (`idle | sending | queued | applied | failed`). */
  readonly writeStatusKind: BusGateWriteStatusKind;
  /** Failure reason when `writeStatus` is an error (`null` otherwise). */
  readonly writeProblem: Reason | null;
}

/** Immutable snapshot of all managed bus gate rows and aggregate write status. */
export interface BusGatesSnapshot {
  /** True when connected and the variable API is actively streaming live values. */
  readonly live: boolean;
  readonly rows: readonly BusGateRowState[];
  /** True when at least one row is currently writable (`block === null`). */
  readonly canWrite: boolean;
  /** Simplified write status of the most recently initiated write across all rows. */
  readonly writeStatus: BusGateWriteStatusKind;
}

/** Options for `createBusGates`. */
export interface BusGatesOptions {
  /** Optional exact peer filter for schema discovery mode (ignored when `gates` is provided). */
  readonly peer?: string | null;
  /** Optional exact network filter for schema discovery mode (ignored when `gates` is provided). */
  readonly network?: string | null;
  /** Explicit gate rows to manage instead of discovering from `variables.state.peers`. */
  readonly gates?: readonly BusGateNetwork[] | null;
  /** Optional watch polling period in ms (`WATCH_PERIODS_MS` range). */
  readonly periodMs?: number;
  /** Whether to watch live values initially (default `true`). */
  readonly visible?: boolean;
  /** Called when an atomic mode-switch batch write is queued by the server. */
  readonly onWriteQueued?: (info: BusGateWriteQueued) => void;
  /** Called when an atomic mode-switch batch write settles (applied or failed). */
  readonly onWriteResult?: (outcome: BusGateWriteOutcome) => void;
}

/** Headless controller managing live watch lifecycle, boundary resets, and atomic batch writes for per-bus gates. */
export interface BusGateController {
  readonly state: Readable<BusGatesSnapshot>;
  /** Switches `(peer, network)` to `targetMode` using one atomic multi-variable write batch. */
  selectMode(peer: string, network: string, targetMode: BusGateTargetMode): void;
  /** Supplies an explicit list of gate rows (or `null` to return to automatic schema discovery). */
  setGates(gates: readonly BusGateNetwork[] | null): void;
  /** Pauses or resumes live value watching (for example, tied to viewport visibility). */
  setVisible(visible: boolean): void;
  /** Closes active watches and unsubscribes from client state. Further calls are no-ops. */
  close(): void;
}

interface PendingToken {
  readonly token: number;
  readonly mode: BusGateTargetMode;
}

interface MutableRowWrite {
  sending: PendingToken | null;
  queued: PendingToken[];
  shownToken: number;
  status: WriteStatus;
  problem: Reason | null;
}

interface ResolvedSources {
  readonly frontStatus: Readable<FrontStatus> | null;
  readonly client: GuiClient | null;
  readonly varsApi: ClientVariables | null;
  readonly sessionReadable: Readable<SessionView | null> | null;
  readonly lastCloseReadable: Readable<unknown> | null;
  readonly getInstance: () => string;
  readonly onError: ErrorSink | undefined;
}

interface ConnectionSnapshot {
  readonly link: Link;
  readonly run: RunState;
  readonly linkProblem: Reason | null;
}

function isFrontLike(value: GuiClient | Front): value is Front {
  return 'low' in value && 'status' in value;
}

function resolveSources(clientOrFront: GuiClient | Front): ResolvedSources {
  if (typeof clientOrFront !== 'object' || clientOrFront === null) {
    throw new ActionError(
      'invalid-argument',
      'createBusGates requires a GuiClient or Front instance',
      'refused',
    );
  }
  if (isFrontLike(clientOrFront)) {
    const low = clientOrFront.low as Partial<GuiClient> | null | undefined;
    const session = low?.session as Partial<GuiClient['session']> | undefined;
    return {
      frontStatus: clientOrFront.status,
      client: null,
      varsApi: (low?.variables as ClientVariables | undefined) ?? null,
      sessionReadable: session?.session ?? null,
      lastCloseReadable: low?.connection?.lastClose ?? null,
      getInstance: () => session?.currentInstance?.() ?? session?.currentTarget?.()?.instance ?? '',
      onError: low ? clientErrorSink(low as GuiClient) : undefined,
    };
  }
  const client = clientOrFront;
  if (!client.variables || !client.session || !client.connection) {
    throw new ActionError(
      'invalid-argument',
      'createBusGates requires a GuiClient or Front instance',
      'refused',
    );
  }
  return {
    frontStatus: null,
    client,
    varsApi: client.variables,
    sessionReadable: client.session.session,
    lastCloseReadable: client.connection.lastClose,
    getInstance: () =>
      client.session.currentInstance() ?? client.session.currentTarget()?.instance ?? '',
    onError: clientErrorSink(client),
  };
}

function rowKeyOf(peer: string, network: string): string {
  return `${peer}\u0000${network}`;
}

function readBoolValue(
  values: WatchValues | null,
  peer: string,
  name: string | null,
): boolean | null {
  if (!values || name === null) return null;
  const peerValues = Object.hasOwn(values, peer) ? values[peer] : undefined;
  const raw = peerValues && Object.hasOwn(peerValues, name) ? peerValues[name]?.value : undefined;
  return typeof raw === 'boolean' ? raw : null;
}

function watchRefsFor(rows: readonly BusGateNetwork[]): VariableRef[] {
  const refs: VariableRef[] = [];
  const seen = new Set<string>();
  const add = (peer: string, name: string | null) => {
    if (name === null) return;
    const key = `${peer}\u0000${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ peer, name });
  };
  for (const row of rows) {
    if (row.hasEcuConnected) add(row.peer, ECU_CONNECTED_VARIABLE);
    add(row.peer, row.connected);
    add(row.peer, row.tx);
    add(row.peer, row.rx);
  }
  return refs;
}

function watchKeyOf(refs: readonly VariableRef[]): string {
  return refs.map((r) => `${r.peer}\u0000${r.name}`).join('\u0001');
}

function failedOutcome(operation: OperationView | null): 'refused' | 'unknown' {
  if (!operation) return 'refused';
  if (operation.state === 'unknown' || operation.state === 'mixed') return 'unknown';
  for (const peer of Object.values(operation.peers)) {
    if (
      peer.state === 'unknown' ||
      peer.state === 'applied' ||
      (peer.appliedWrites !== null && peer.appliedWrites > 0)
    ) {
      return 'unknown';
    }
  }
  return 'refused';
}

function toActionError(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (error instanceof WriteError) {
    const outcome =
      error.kind === 'no-answer' || error.kind === 'closed'
        ? 'unknown'
        : error.kind === 'failed'
          ? failedOutcome(error.operation)
          : 'refused';
    return new ActionError(error.code ?? error.kind, error.message, outcome);
  }
  const message = error instanceof Error ? error.message : String(error);
  const obj = error !== null && typeof error === 'object' ? error : null;
  const code: unknown = obj ? Reflect.get(obj, 'code') : undefined;
  const kind: unknown = obj ? Reflect.get(obj, 'kind') : undefined;
  const outcome: unknown = obj ? Reflect.get(obj, 'outcome') : undefined;
  const resolvedCode =
    typeof code === 'string' && code !== ''
      ? code
      : typeof kind === 'string' && kind !== ''
        ? kind
        : 'error';
  const resolvedOutcome =
    outcome === 'unknown' || kind === 'no-answer' || kind === 'closed' ? 'unknown' : 'refused';
  return new ActionError(resolvedCode, message, resolvedOutcome);
}

function writeStatusFromError(error: unknown): WriteStatus {
  if (error instanceof WriteError) {
    return { kind: error.kind, message: error.message, code: error.code };
  }
  return {
    kind: 'failed',
    message: error instanceof Error ? error.message : String(error),
    code: null,
  };
}

function writeStatusKindOf(status: WriteStatus): BusGateWriteStatusKind {
  switch (status.kind) {
    case 'idle':
    case 'sending':
    case 'queued':
    case 'applied':
      return status.kind;
    default:
      return 'failed';
  }
}

function isStoppedSessionState(state: string | null | undefined): boolean {
  return state === 'ended' || state === 'crashed';
}

function deriveRunFromSession(session: SessionView | null): RunState {
  if (!session) return 'none';
  const outcome = runOutcome(session);
  if (outcome === 'crashed') return 'crashed';
  if (outcome === 'ended' || outcome === 'finishing') return 'ended';
  const state = session.launcherState;
  if (outcome === 'stopping' || outcome === 'forcing' || (state?.stop?.requests ?? 0) > 0) {
    return 'stopping';
  }
  const phase = state?.phase || session.phase;
  switch (phase) {
    case null:
    case undefined:
    case 'checking':
    case 'starting':
      return 'starting';
    case 'waiting':
      return state?.holding === true ? 'paused' : 'waiting';
    case 'stopping':
    case 'ended':
      return 'stopping';
    default:
      return state?.paused === true ? 'paused' : 'running';
  }
}

function evaluateBlock(
  conn: ConnectionSnapshot,
  varsState: VariablesState,
  sessionView: SessionView | null,
  gate: BusGateNetwork,
  peerConnected: boolean,
): { block: BusGateBlockKind; reason: Reason } | null {
  if (conn.link === 'rejected') {
    return {
      block: 'rejected',
      reason: {
        code: 'rejected',
        message:
          conn.linkProblem?.message ??
          'the server refused the token: open the URL that the server printed again (it ends with #token=...)',
      },
    };
  }
  if (conn.link === 'incompatible') {
    return {
      block: 'incompatible',
      reason: {
        code: 'incompatible',
        message:
          conn.linkProblem?.message ?? 'the server speaks another version of the GUI protocol',
      },
    };
  }
  if (conn.link === 'offline') {
    return {
      block: 'disconnected',
      reason: {
        code: 'disconnected',
        message: 'the connection to the GUI server is down: wait until it is back',
      },
    };
  }
  if (conn.link === 'connecting') {
    return {
      block: 'connecting',
      reason: { code: 'connecting', message: 'connecting to the GUI server' },
    };
  }
  if (
    varsState.status === 'ended' ||
    conn.run === 'ended' ||
    conn.run === 'crashed' ||
    (conn.run !== 'starting' && isStoppedSessionState(sessionView?.state))
  ) {
    return {
      block: 'ended',
      reason: { code: 'ended', message: 'the run has ended: start a new one to write again' },
    };
  }
  if (varsState.status !== 'ready' || conn.run === 'none' || conn.run === 'starting') {
    return {
      block: 'not-ready',
      reason: {
        code: 'not-ready',
        message: 'the variables are not available now (no run, or the run has no Control Server)',
      },
    };
  }
  if (!gate.writable) {
    return {
      block: 'read-only',
      reason: { code: 'read-only', message: 'this bus gate cannot be written' },
    };
  }
  if (!peerConnected) {
    return {
      block: 'peer-disconnected',
      reason: {
        code: 'peer-disconnected',
        message: 'the ECU is not connected to the Control Server now',
      },
    };
  }
  if (sessionView !== null) {
    const answer = launcherAnswer(sessionView.launcherState, 'write');
    if (answer.reason) {
      return { block: 'launcher', reason: answer.reason };
    }
  }
  return null;
}

function sameReason(a: Reason | null, b: Reason | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.code === b.code && a.message === b.message;
}

function sameWriteStatus(a: WriteStatus, b: WriteStatus): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'queued' && b.kind === 'queued') return a.seq === b.seq;
  if (a.kind === 'applied' && b.kind === 'applied') return a.atMs === b.atMs;
  if (isWriteError(a) && isWriteError(b)) {
    const aCode = 'code' in a ? a.code : undefined;
    const bCode = 'code' in b ? b.code : undefined;
    return a.message === b.message && aCode === bCode;
  }
  return true;
}

function sameGate(a: BusGateNetwork, b: BusGateNetwork): boolean {
  return (
    a === b ||
    (a.peer === b.peer &&
      a.peerConnected === b.peerConnected &&
      a.network === b.network &&
      a.hasEcuConnected === b.hasEcuConnected &&
      a.ecuConnectedWritable === b.ecuConnectedWritable &&
      a.connected === b.connected &&
      a.tx === b.tx &&
      a.rx === b.rx &&
      a.complete === b.complete &&
      a.writable === b.writable)
  );
}

function sameRow(a: BusGateRowState, b: BusGateRowState): boolean {
  return (
    a.key === b.key &&
    sameGate(a.gate, b.gate) &&
    a.state.effectiveTx === b.state.effectiveTx &&
    a.state.effectiveRx === b.state.effectiveRx &&
    a.state.overriddenByEcu === b.state.overriddenByEcu &&
    a.state.mode === b.state.mode &&
    a.pendingMode === b.pendingMode &&
    a.pressedMode === b.pressedMode &&
    a.block === b.block &&
    sameReason(a.blockReason, b.blockReason) &&
    a.busy === b.busy &&
    a.queuedCount === b.queuedCount &&
    a.writeStatusKind === b.writeStatusKind &&
    sameWriteStatus(a.writeStatus, b.writeStatus) &&
    sameReason(a.writeProblem, b.writeProblem)
  );
}

function sameSnapshot(a: BusGatesSnapshot, b: BusGatesSnapshot): boolean {
  if (
    a.live !== b.live ||
    a.canWrite !== b.canWrite ||
    a.writeStatus !== b.writeStatus ||
    a.rows.length !== b.rows.length
  ) {
    return false;
  }
  for (let i = 0; i < a.rows.length; i += 1) {
    if (!sameRow(a.rows[i]!, b.rows[i]!)) return false;
  }
  return true;
}

class BusGateControllerImpl implements BusGateController {
  readonly state: Readable<BusGatesSnapshot>;
  private readonly snapshot: Writable<BusGatesSnapshot>;
  private readonly sources: ResolvedSources;
  private readonly peerFilter: string | null;
  private readonly networkFilter: string | null;
  private readonly periodMs: number | undefined;
  private readonly onWriteQueued: ((info: BusGateWriteQueued) => void) | undefined;
  private readonly onWriteResult: ((outcome: BusGateWriteOutcome) => void) | undefined;
  private readonly stops: (() => void)[] = [];

  private explicitGates: readonly BusGateNetwork[] | null;
  private visible: boolean;
  private closed = false;
  private hadOnline = false;
  private needsSync = false;
  private refreshing = false;
  private dirty = false;

  private activeWatch: VariableWatch | null = null;
  private stopWatchValues: (() => void) | null = null;
  private activeWatchKey = '';
  private latestValues: WatchValues | null = null;

  private nextToken = 0;
  private boundaryGen = 0;
  private hostShownToken = 0;
  private hostWriteStatus: BusGateWriteStatusKind = 'idle';
  private readonly rowWrites = new Map<string, MutableRowWrite>();

  private lastInstance: string;
  private lastSession: string | null;
  private lastRun: RunState;
  private lastSessionState: string | null;
  private lastLink: Link;
  private lastVarsStatus: VariablesStatus;

  constructor(clientOrFront: GuiClient | Front, options: BusGatesOptions = {}) {
    this.sources = resolveSources(clientOrFront);
    if (options.periodMs !== undefined) {
      if (
        !Number.isFinite(options.periodMs) ||
        options.periodMs < WATCH_PERIOD_MS_MIN ||
        options.periodMs > WATCH_PERIOD_MS_MAX
      ) {
        throw new ActionError(
          'invalid-argument',
          `periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
          'refused',
        );
      }
      this.periodMs = options.periodMs;
    }
    this.peerFilter = options.peer && options.peer.length > 0 ? options.peer : null;
    this.networkFilter = options.network && options.network.length > 0 ? options.network : null;
    this.explicitGates = options.gates ?? null;
    this.visible = options.visible ?? true;
    this.onWriteQueued = options.onWriteQueued;
    this.onWriteResult = options.onWriteResult;

    const initialVars = this.readVariablesState();
    const initialSession = this.sources.sessionReadable?.get() ?? null;
    const initialConn = this.readConnection(initialSession);
    this.lastInstance = this.sources.getInstance();
    this.lastSession = initialVars.session;
    this.lastRun = initialConn.run;
    this.lastSessionState = initialSession?.state ?? null;
    this.lastLink = initialConn.link;
    this.lastVarsStatus = initialVars.status;
    this.hadOnline = initialConn.link === 'online' || this.hasClosedBefore();
    this.needsSync = OFFLINE_LINKS.has(initialConn.link) && this.hadOnline;

    const initialSnap = this.buildSnapshot(initialVars, initialSession, initialConn);
    this.snapshot = new Writable<BusGatesSnapshot>(initialSnap, Object.is, this.sources.onError);

    const onUpstreamChange = () => this.refresh();
    if (this.sources.varsApi) {
      this.stops.push(this.sources.varsApi.state.subscribe(onUpstreamChange));
    }
    if (this.sources.frontStatus) {
      this.stops.push(this.sources.frontStatus.subscribe(onUpstreamChange));
    }
    if (this.sources.client) {
      const c = this.sources.client;
      this.stops.push(
        c.connection.state.subscribe(onUpstreamChange),
        c.connection.failures.subscribe(onUpstreamChange),
        c.connection.lastClose.subscribe(onUpstreamChange),
        c.session.ready.subscribe(onUpstreamChange),
        c.session.rejected.subscribe(onUpstreamChange),
        c.session.incompatible.subscribe(onUpstreamChange),
      );
    }
    if (this.sources.sessionReadable) {
      this.stops.push(this.sources.sessionReadable.subscribe(onUpstreamChange));
    }

    this.state = {
      get: () => {
        if (!this.closed && !this.refreshing) {
          this.refresh();
        }
        return this.snapshot.get();
      },
      subscribe: (listener) => this.snapshot.subscribe(listener),
    };
  }

  setGates(gates: readonly BusGateNetwork[] | null): void {
    if (this.closed) return;
    this.explicitGates = gates;
    this.refresh();
  }

  setVisible(visible: boolean): void {
    if (this.closed || this.visible === visible) return;
    this.visible = visible;
    this.refresh();
  }

  selectMode(peer: string, network: string, targetMode: BusGateTargetMode): void {
    if (this.closed || !this.sources.varsApi) return;
    if (!BUS_GATE_MODES.includes(targetMode)) return;

    // Ensure snapshot and boundary state reflect latest upstream state before deciding.
    this.refresh();
    const key = rowKeyOf(peer, network);
    const currentSnap = this.snapshot.get();
    const row = currentSnap.rows.find((r) => r.key === key);
    if (!row || row.disabled) return;

    const gate = row.gate;
    const writes = busGateWritesForMode(gate.network, targetMode);
    const existing = this.rowWrites.get(key);
    const sending = existing?.sending ?? null;
    const queued = existing?.queued ?? [];
    if (sending !== null) return;

    const pendingMode = queued.length > 0 ? queued[queued.length - 1]!.mode : null;
    if (pendingMode !== null) {
      // Clicking the exact mode already queued at the tail is a clean no-op.
      if (pendingMode === targetMode) return;
    } else {
      // No in-flight or queued writes: suppress no-op clicks when observed axes already match.
      const values = currentSnap.live ? this.latestValues : null;
      const curConnected = readBoolValue(values, gate.peer, gate.connected);
      const curTx = readBoolValue(values, gate.peer, gate.tx);
      const curRx = readBoolValue(values, gate.peer, gate.rx);
      if (
        gate.connected !== null &&
        gate.tx !== null &&
        gate.rx !== null &&
        curConnected === writes[gate.connected] &&
        curTx === writes[gate.tx] &&
        curRx === writes[gate.rx]
      ) {
        return;
      }
    }

    const token = ++this.nextToken;
    const gen = this.boundaryGen;
    const rowWrite: MutableRowWrite = existing ?? {
      sending: null,
      queued: [],
      shownToken: 0,
      status: IDLE_WRITE,
      problem: null,
    };
    rowWrite.sending = { token, mode: targetMode };
    rowWrite.shownToken = token;
    rowWrite.status = { kind: 'sending' };
    rowWrite.problem = null;
    this.rowWrites.set(key, rowWrite);

    this.hostShownToken = token;
    this.hostWriteStatus = 'sending';
    this.refresh();

    if (this.closed || gen !== this.boundaryGen) return;
    void this.dispatchBatchWrite(key, gate.peer, gate.network, writes, targetMode, token, gen);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.stops.splice(0)) stop();
    this.closeWatch();
    this.rowWrites.clear();
  }

  private async dispatchBatchWrite(
    key: string,
    peer: string,
    network: string,
    writes: Record<string, boolean>,
    targetMode: BusGateTargetMode,
    token: number,
    gen: number,
  ): Promise<void> {
    if (this.closed || gen !== this.boundaryGen) return;
    const varsApi = this.sources.varsApi;
    if (!varsApi) return;
    const eventName = `ecu.bus.${network}`;

    let queuedOp: QueuedOperation;
    try {
      queuedOp = await varsApi.enqueue({ [peer]: writes });
    } catch (error: unknown) {
      if (this.closed) return;
      const actionErr = toActionError(error);
      if (gen === this.boundaryGen) {
        const entry = this.rowWrites.get(key);
        if (entry) {
          if (entry.sending?.token === token) entry.sending = null;
          if (entry.shownToken === token) {
            entry.status = writeStatusFromError(error);
            entry.problem = { code: actionErr.code, message: actionErr.message };
          }
        }
        if (this.hostShownToken === token) {
          this.hostWriteStatus = 'failed';
        }
        this.refresh();
      }
      this.emitWriteResult({
        ok: false,
        peer,
        network,
        name: eventName,
        mode: targetMode,
        error: actionErr,
      });
      return;
    }

    if (this.closed) return;
    if (gen === this.boundaryGen) {
      const entry = this.rowWrites.get(key);
      if (entry) {
        if (entry.sending?.token === token) entry.sending = null;
        entry.queued.push({ token, mode: targetMode });
        if (entry.shownToken === token) {
          entry.status = { kind: 'queued', seq: queuedOp.seq };
        }
      }
      if (this.hostShownToken === token) {
        this.hostWriteStatus = 'queued';
      }
      this.refresh();
    }

    this.emitWriteQueued({
      session: queuedOp.session,
      seq: queuedOp.seq,
      peer,
      network,
      name: eventName,
      mode: targetMode,
    });
    if (this.closed) return;

    try {
      const operation = await queuedOp.applied();
      if (this.closed) return;
      const peerResult = Object.hasOwn(operation.peers, peer) ? operation.peers[peer] : undefined;
      if (gen === this.boundaryGen) {
        const entry = this.rowWrites.get(key);
        if (entry) {
          entry.queued = entry.queued.filter((item) => item.token !== token);
          if (entry.shownToken === token) {
            entry.status = { kind: 'applied', atMs: peerResult?.appliedAtMs ?? null };
            entry.problem = null;
          }
        }
        if (this.hostShownToken === token) {
          this.hostWriteStatus = 'applied';
        }
        this.refresh();
      }
      this.emitWriteResult({
        ok: true,
        session: operation.session,
        seq: operation.seq,
        peer,
        network,
        name: eventName,
        mode: targetMode,
        appliedAtMs: peerResult?.appliedAtMs ?? null,
        late: peerResult?.late ?? false,
      });
    } catch (error: unknown) {
      if (this.closed) return;
      const actionErr = toActionError(error);
      if (gen === this.boundaryGen) {
        const entry = this.rowWrites.get(key);
        if (entry) {
          entry.queued = entry.queued.filter((item) => item.token !== token);
          if (entry.shownToken === token) {
            entry.status = writeStatusFromError(error);
            entry.problem = { code: actionErr.code, message: actionErr.message };
          }
        }
        if (this.hostShownToken === token) {
          this.hostWriteStatus = 'failed';
        }
        this.refresh();
      }
      this.emitWriteResult({
        ok: false,
        peer,
        network,
        name: eventName,
        mode: targetMode,
        error: actionErr,
        seq: queuedOp.seq,
      });
    }
  }

  private emitWriteQueued(info: BusGateWriteQueued): void {
    if (!this.onWriteQueued || this.closed) return;
    try {
      this.onWriteQueued(info);
    } catch (error) {
      this.sources.onError?.(error);
    }
  }

  private emitWriteResult(outcome: BusGateWriteOutcome): void {
    if (!this.onWriteResult || this.closed) return;
    try {
      this.onWriteResult(outcome);
    } catch (error) {
      this.sources.onError?.(error);
    }
  }

  private hasClosedBefore(): boolean {
    return (this.sources.lastCloseReadable?.get() ?? null) !== null;
  }

  private readVariablesState(): VariablesState {
    return this.sources.varsApi?.state.get() ?? EMPTY_VARIABLES_STATE;
  }

  private readConnection(sessionView: SessionView | null): ConnectionSnapshot {
    if (this.sources.frontStatus) {
      const s = this.sources.frontStatus.get();
      return { link: s.link, run: s.run, linkProblem: s.problem };
    }
    const client = this.sources.client!;
    const run = deriveRunFromSession(sessionView);
    if (client.session.rejected.get()) {
      return {
        link: 'rejected',
        run,
        linkProblem: {
          code: 'rejected',
          message:
            'the server refused the token: open the URL that the server printed again (it ends with #token=...)',
        },
      };
    }
    const incompatible = client.session.incompatible.get();
    if (incompatible !== null) {
      return {
        link: 'incompatible',
        run,
        linkProblem: {
          code: 'incompatible',
          message: incompatible,
        },
      };
    }
    const conn = client.connection.state.get();
    if (conn === 'open') {
      return {
        link: client.session.ready.get() ? 'online' : 'connecting',
        run,
        linkProblem: null,
      };
    }
    const offline =
      conn === 'closed' ||
      client.connection.failures.get() > 0 ||
      client.connection.lastClose.get() !== null;
    return {
      link: offline ? 'offline' : 'connecting',
      run,
      linkProblem: null,
    };
  }

  private isDisplayLive(
    conn: ConnectionSnapshot,
    varsState: VariablesState,
    sessionView: SessionView | null,
  ): boolean {
    if (conn.link !== 'online') return false;
    if (RUN_STOP_STATES.has(conn.run)) return false;
    if (isStoppedSessionState(sessionView?.state)) return false;
    if (INACTIVE_VAR_STATUSES.has(varsState.status)) return false;
    return varsState.status === 'ready';
  }

  private resetPendingAndDisplayed(): void {
    this.boundaryGen += 1;
    this.hostShownToken = 0;
    this.hostWriteStatus = 'idle';
    this.latestValues = null;
    this.rowWrites.clear();
  }

  private closeWatch(): void {
    this.stopWatchValues?.();
    this.stopWatchValues = null;
    this.activeWatch?.close();
    this.activeWatch = null;
    this.activeWatchKey = '';
    this.latestValues = null;
  }

  private syncWatch(
    gates: readonly BusGateNetwork[],
    shouldWatch: boolean,
    seedFromCache: boolean,
  ): void {
    const varsApi = this.sources.varsApi;
    if (!varsApi || !shouldWatch || gates.length === 0) {
      this.closeWatch();
      return;
    }
    const refs = watchRefsFor(gates);
    if (refs.length === 0) {
      this.closeWatch();
      return;
    }
    const nextKey = watchKeyOf(refs);
    if (nextKey === this.activeWatchKey && this.activeWatch !== null) return;
    this.closeWatch();
    this.activeWatchKey = nextKey;
    const watch = varsApi.watch(
      refs,
      this.periodMs !== undefined ? { periodMs: this.periodMs } : undefined,
    );
    this.activeWatch = watch;
    this.latestValues = seedFromCache ? watch.values.get() : null;
    this.stopWatchValues = watch.values.subscribe((vals) => {
      if (this.closed) return;
      this.latestValues = vals;
      this.refresh();
    });
  }

  private buildSnapshot(
    varsState: VariablesState,
    sessionView: SessionView | null,
    conn: ConnectionSnapshot,
  ): BusGatesSnapshot {
    const instance = this.sources.getInstance();
    const sessionState = sessionView?.state ?? null;

    const instanceChanged = instance !== this.lastInstance;
    const sessionChanged = varsState.session !== this.lastSession;
    const runBoundary =
      conn.run !== this.lastRun &&
      (RUN_STOP_STATES.has(conn.run) || RUN_STOP_STATES.has(this.lastRun));
    const sessionStateBoundary =
      sessionState !== this.lastSessionState &&
      (isStoppedSessionState(sessionState) || isStoppedSessionState(this.lastSessionState));
    const disconnected = conn.link !== this.lastLink && OFFLINE_LINKS.has(conn.link);
    const varsInactive =
      varsState.status !== this.lastVarsStatus && INACTIVE_VAR_STATUSES.has(varsState.status);

    if (
      instanceChanged ||
      sessionChanged ||
      runBoundary ||
      sessionStateBoundary ||
      disconnected ||
      varsInactive
    ) {
      this.resetPendingAndDisplayed();
    }
    this.lastInstance = instance;
    this.lastSession = varsState.session;
    this.lastRun = conn.run;
    this.lastSessionState = sessionState;
    this.lastLink = conn.link;
    this.lastVarsStatus = varsState.status;

    let gates: readonly BusGateNetwork[];
    if (this.explicitGates !== null) {
      gates = this.explicitGates;
    } else {
      const showSchema =
        conn.run !== 'none' &&
        varsState.status !== 'off' &&
        varsState.status !== 'unknown' &&
        varsState.status !== 'failed';
      gates = showSchema
        ? discoverBusGateNetworks(varsState.peers, {
            peer: this.peerFilter,
            network: this.networkFilter,
          })
        : [];
    }
    if (conn.link === 'online') {
      this.hadOnline = true;
      this.needsSync = false;
    } else if (OFFLINE_LINKS.has(conn.link) && (this.hadOnline || this.hasClosedBefore())) {
      this.needsSync = true;
    }

    const live = this.isDisplayLive(conn, varsState, sessionView);
    const canWatch =
      live ||
      (conn.link === 'connecting' &&
        !this.needsSync &&
        !RUN_STOP_STATES.has(conn.run) &&
        !isStoppedSessionState(sessionView?.state) &&
        varsState.status === 'ready');
    this.syncWatch(gates, this.visible && canWatch, live);

    // Build live peerConnected lookup so explicitly supplied gates always see fresh peer status.
    const peerConnectedByName = new Map<string, boolean>();
    for (const p of varsState.peers) {
      peerConnectedByName.set(p.name, p.connected);
    }

    const values = live ? this.latestValues : null;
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

      const evaluated = evaluateBlock(conn, varsState, sessionView, gate, livePeerConnected);
      const block = evaluated?.block ?? null;
      const blockReason = evaluated?.reason ?? null;
      const canWrite = block === null;
      if (canWrite) anyWritable = true;

      const write = this.rowWrites.get(key);
      const busy = (write?.sending ?? null) !== null;
      const queuedCount = write?.queued.length ?? 0;
      const pendingMode: BusGateTargetMode | null =
        write?.sending?.mode ?? (queuedCount > 0 ? write!.queued[queuedCount - 1]!.mode : null);
      const pressedMode: BusGateMode = pendingMode ?? state.mode;
      const writeStatus = write?.status ?? IDLE_WRITE;
      const writeStatusKind =
        (write?.shownToken ?? 0) > 0 ? writeStatusKindOf(writeStatus) : 'idle';
      const writeProblem = write?.problem ?? null;

      return {
        key,
        gate,
        state,
        pendingMode,
        pressedMode,
        block,
        blockReason,
        canWrite,
        busy,
        disabled: !canWrite || busy,
        queuedCount,
        writeStatus,
        writeStatusKind,
        writeProblem,
      };
    });

    return {
      live,
      rows,
      canWrite: anyWritable,
      writeStatus: this.hostShownToken > 0 ? this.hostWriteStatus : 'idle',
    };
  }

  private refresh(): void {
    if (this.closed) return;
    if (this.refreshing) {
      this.dirty = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.dirty = false;
        const varsState = this.readVariablesState();
        const sessionView = this.sources.sessionReadable?.get() ?? null;
        const conn = this.readConnection(sessionView);
        const next = this.buildSnapshot(varsState, sessionView, conn);
        if (!sameSnapshot(this.snapshot.get(), next)) {
          this.snapshot.set(next);
        }
      } while (this.dirty && !this.closed);
    } finally {
      this.refreshing = false;
    }
  }
}

/**
 * Creates a headless per-bus directional gate controller managing live watches, boundary resets,
 * no-op click suppression, concurrent batch writes, optimistic `pendingMode`/`pressedMode`,
 * and unified write-block priority over either a `Front` or a `GuiClient`.
 */
export function createBusGates(
  clientOrFront: GuiClient | Front,
  options?: BusGatesOptions,
): BusGateController {
  return new BusGateControllerImpl(clientOrFront, options);
}
