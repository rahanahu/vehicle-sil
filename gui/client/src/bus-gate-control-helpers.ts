// Pure types, snapshot comparison, error normalization, and write-block evaluation helpers
// shared by `createBusGates()` (`bus-gate-control.ts`).
import type { AbortSignalLike } from './abort-signal';
import { ECU_CONNECTED_VARIABLE } from './bus-gates';
import type { BusGateMode, BusGateNetwork, BusGateState, BusGateTargetMode } from './bus-gates';
import {
  ActionError,
  type Front,
  type FrontQueuedOperation,
  type FrontStatus,
  type FrontWriteOptions,
  type Link,
  type Reason,
  type RunState,
} from './front-types';
import type { RunTarget } from './run-target';
import { sameRunTarget } from './session';
import { launcherAnswer, type SessionView } from './session-state';
import type { Readable } from './values';
import { FRONT_ELEMENT_WRITE_SYMBOL, QUEUED_ON_SETTLED_SYMBOL } from './variable-binding-types';
import type { WriteBlock, WriteOutcomePhase, WriteStatus, WriteValue } from './variable-state';
import {
  WriteError,
  type OperationView,
  type QueuedOperation,
  type VariableRef,
  type VariablesState,
  type VariablesStatus,
  type WatchValues,
  type WriteTargetRef,
} from './variables-types';
import { failedOutcome, normalizeOperationDetail } from './write-outcome';

export const RUN_STOP_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
export const OFFLINE_LINKS = new Set<Link>(['offline', 'rejected', 'incompatible']);
export const ACTIVE_VAR_STATUSES = new Set<VariablesStatus>(['connecting', 'ready']);
export const SCHEMA_VAR_STATUSES = new Set<VariablesStatus>(['connecting', 'ready', 'ended']);

export const EMPTY_VARIABLES_STATE: VariablesState = {
  run_id: null,
  status: 'unknown',
  reason: null,
  initial: { state: 'pending' },
  peers: [],
  availability: new Map(),
  peers_omitted: 0,
  variables_omitted: 0,
};

export interface FrontElementWriteBridge {
  readonly enqueueGrouped: (
    grouped: Record<string, Record<string, WriteValue>>,
    options?: FrontWriteOptions,
  ) => Promise<FrontQueuedOperation>;
  readonly isCompoundStepActive: () => boolean;
  readonly onCompoundChange: (listener: () => void) => () => void;
}

export type QueuedSettledSubscribe = (
  listener: (outcome: OperationView | ActionError | WriteError) => void,
) => () => void;

/** Press-time or invocation-time target snapshot pinning run, connection, and ECU generation. */
export interface BusGateTargetPin {
  readonly peer: string;
  readonly target: RunTarget | null;
  readonly peerTarget: WriteTargetRef | null;
}

/** Queued batch write notification emitted once `POST api/write` is accepted by the server. */
export interface BusGateWriteQueued {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly network: string;
  /** Canonical virtual target name (`ecu.bus.<network>`). */
  readonly name: string;
  readonly mode: BusGateTargetMode;
}

/** Terminal batch write outcome emitted when a bus-gate write applies or fails. */
export type BusGateWriteOutcome =
  | {
      readonly ok: true;
      readonly run_id: string;
      readonly seq: number;
      readonly peer: string;
      readonly network: string;
      readonly name: string;
      readonly mode: BusGateTargetMode;
      readonly applied_at_ms: number | null;
      readonly late: boolean;
    }
  | {
      readonly ok: false;
      readonly peer: string;
      readonly network: string;
      readonly name: string;
      readonly mode: BusGateTargetMode;
      readonly error: ActionError;
      readonly phase: Extract<WriteOutcomePhase, 'not-applied' | 'unknown'>;
      readonly seq?: number;
    };

/** Live state of one `(peer, network)` bus-gate row. */
export interface BusGateRowState {
  /** Composite key (`${peer}\0${network}`). */
  readonly key: string;
  readonly gate: BusGateNetwork;
  readonly state: BusGateState;
  /**
   * Stable target identity while `(instance, run_id, incarnation, connection_id)` remains
   * uninterrupted for this peer. Pass to `selectMode(..., { pin })` or `isTargetCurrent(pin)`.
   */
  readonly target: BusGateTargetPin | null;
  /** Mode currently being sent or queued (`null` when no write is in flight or queued). */
  readonly pendingMode: BusGateTargetMode | null;
  /** Mode that should appear pressed (`pendingMode ?? state.mode`). */
  readonly pressedMode: BusGateMode;
  /** Existing `WriteBlock` category when writes are blocked (`null` when writable). */
  readonly block: WriteBlock | null;
  /** Detailed block reason (including link codes `rejected`, `incompatible`, `connecting`). */
  readonly blockReason: Reason | null;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly queuedCount: number;
  readonly writePhase: WriteOutcomePhase;
  readonly writeStatus: WriteStatus;
  readonly problem: Reason | null;
}

/** Reactive snapshot emitted by `BusGatesController.state`. */
export interface BusGatesSnapshot {
  readonly live: boolean;
  readonly rows: readonly BusGateRowState[];
  readonly canWrite: boolean;
  readonly writePhase: WriteOutcomePhase;
}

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

/** Options accepted by `BusGatesController.bindButton()`. */
export interface BusGateBindButtonOptions {
  readonly peer: string;
  readonly network: string;
  readonly mode: BusGateTargetMode;
  readonly isValid?: ((pin: BusGateTargetPin) => boolean) | undefined;
  readonly onCommit?: ((pin: BusGateTargetPin) => void | Promise<unknown>) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly signal?: AbortSignalLike | undefined;
  readonly root?: Node | undefined;
}

/** Headless controller managing bus-gate watches, target pinning, atomic 3-variable writes, and button binding. */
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
  /**
   * Binds a bus-gate mode `<button>` using the shared `action-button.ts` gesture-pinning engine:
   * captures `BusGateTargetPin` on press start, auto-invalidates on run/link/resync/peer changes,
   * calls `selectMode(peer, network, mode, { pin })` on commit, and unbinds automatically on
   * returned cleanup, `AbortSignal`, or `controller.close()`.
   */
  bindButton(button: HTMLButtonElement, options: BusGateBindButtonOptions): () => void;
  /** Unsubscribes all listeners, unbinds buttons, closes active watches, and invalidates captured pins. */
  close(): void;
}

export function sameOptionalRunTarget(a: RunTarget | null, b: RunTarget | null): boolean {
  return (a === null && b === null) || sameRunTarget(a, b);
}

export interface PendingWrite {
  readonly token: number;
  readonly mode: BusGateTargetMode;
}

export interface RowWriteEntry {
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

export interface PinMeta {
  readonly boundaryGen: number;
  readonly peerEpoch: number;
  readonly targetSig: string;
}

export function readWriteBridge(front: Front): FrontElementWriteBridge | null {
  const raw = (front as unknown as Record<symbol, unknown>)[FRONT_ELEMENT_WRITE_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as FrontElementWriteBridge) : null;
}

export function readQueuedOnSettled(
  queued: FrontQueuedOperation | QueuedOperation,
): QueuedSettledSubscribe | null {
  const raw = (queued as unknown as Record<symbol, unknown>)[QUEUED_ON_SETTLED_SYMBOL];
  return typeof raw === 'function' ? (raw as QueuedSettledSubscribe) : null;
}

export function rowKeyOf(peer: string, network: string): string {
  return `${peer}\u0000${network}`;
}

export function readBoolValue(
  values: WatchValues | null,
  peer: string,
  name: string | null,
): boolean | null {
  if (!values || name === null) return null;
  const peerValues = Object.hasOwn(values, peer) ? values[peer] : undefined;
  const raw = peerValues && Object.hasOwn(peerValues, name) ? peerValues[name]?.value : undefined;
  return typeof raw === 'boolean' ? raw : null;
}

export function watchRefsFor(rows: readonly BusGateNetwork[]): VariableRef[] {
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

export function watchKeyOf(refs: readonly VariableRef[]): string {
  return refs.map((r) => `${r.peer}\u0000${r.name}`).join('\u0001');
}

export function isSessionStopped(sessionView: SessionView | null): boolean {
  return sessionView?.state === 'ended' || sessionView?.state === 'crashed';
}

export function isDisplayLive(
  status: FrontStatus,
  varsState: VariablesState,
  sessionView: SessionView | null,
): boolean {
  if (status.link !== 'online') return false;
  if (RUN_STOP_STATES.has(status.run)) return false;
  if (isSessionStopped(sessionView)) return false;
  return varsState.status === 'ready';
}

export function peerTargetOf(
  peer:
    | {
        readonly connected?: boolean;
        readonly incarnation?: string | null;
        readonly connection_id?: number | null;
      }
    | undefined,
): WriteTargetRef | null {
  if (
    peer &&
    typeof peer.incarnation === 'string' &&
    peer.incarnation.length > 0 &&
    typeof peer.connection_id === 'number' &&
    Number.isSafeInteger(peer.connection_id) &&
    peer.connection_id >= 1
  ) {
    return Object.freeze({ incarnation: peer.incarnation, connection_id: peer.connection_id });
  }
  return null;
}

export function peerConnTargetSig(
  peer:
    | {
        readonly connected?: boolean;
        readonly incarnation?: string | null;
        readonly connection_id?: number | null;
      }
    | undefined,
): string {
  if (!peer) return '';
  const target = peerTargetOf(peer);
  const conn = peer.connected ? '1' : '0';
  return target === null ? conn : `${conn}:${target.incarnation}\u0000${target.connection_id}`;
}

export function rawRecordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function failurePhaseOf(
  error: ActionError,
): Extract<WriteOutcomePhase, 'not-applied' | 'unknown'> {
  return error.outcome === 'unknown' ? 'unknown' : 'not-applied';
}

export function toActionError(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (error instanceof WriteError) {
    const outcome =
      error.kind === 'no-answer' || error.kind === 'closed'
        ? 'unknown'
        : error.kind === 'failed'
          ? failedOutcome(error.operation)
          : 'refused';
    return new ActionError(
      error.code ?? error.kind,
      error.message,
      outcome,
      [],
      undefined,
      error.operation,
    );
  }
  const obj = error !== null && typeof error === 'object' ? error : null;
  const rawMessage: unknown = obj ? Reflect.get(obj, 'message') : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof rawMessage === 'string' && rawMessage !== ''
        ? rawMessage
        : String(error);
  const code: unknown = obj ? Reflect.get(obj, 'code') : undefined;
  const kind: unknown = obj ? Reflect.get(obj, 'kind') : undefined;
  const outcome: unknown = obj ? Reflect.get(obj, 'outcome') : undefined;
  const operation = normalizeOperationDetail(obj ? Reflect.get(obj, 'operation') : undefined);
  const resolvedCode =
    typeof code === 'string' && code !== ''
      ? code
      : typeof kind === 'string' && kind !== ''
        ? kind
        : 'error';
  const resolvedOutcome =
    outcome === 'unknown' || kind === 'no-answer' || kind === 'closed'
      ? 'unknown'
      : kind === 'failed'
        ? failedOutcome(operation)
        : 'refused';
  return new ActionError(resolvedCode, message, resolvedOutcome, [], undefined, operation);
}

export function writeStatusFromError(error: unknown, actionErr: ActionError): WriteStatus {
  if (error instanceof WriteError) {
    if (error.kind === 'failed') {
      return { kind: 'failed', message: error.message, code: error.code, phase: error.phase };
    }
    return { kind: error.kind, message: error.message, code: error.code };
  }
  if (actionErr.operation !== null) {
    return {
      kind: 'failed',
      message: actionErr.message,
      code: actionErr.code,
      phase: failurePhaseOf(actionErr),
    };
  }
  if (actionErr.outcome === 'unknown') {
    return { kind: 'no-answer', message: actionErr.message, code: actionErr.code };
  }
  return { kind: 'refused', message: actionErr.message, code: actionErr.code };
}

export function isUnknownPhase(phase: WriteOutcomePhase): boolean {
  return phase === 'unknown';
}

function sameReason(a: Reason | null, b: Reason | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.code === b.code && a.message === b.message;
}

function sameWriteStatus(a: WriteStatus, b: WriteStatus): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'idle':
      return true;
    case 'sending':
      return b.kind === 'sending' && a.value === b.value;
    case 'queued':
      return b.kind === 'queued' && a.seq === b.seq && a.value === b.value;
    case 'applied':
      return b.kind === 'applied' && a.at_ms === b.at_ms;
    case 'failed':
      return (
        b.kind === 'failed' && a.message === b.message && a.code === b.code && a.phase === b.phase
      );
    case 'invalid':
    case 'dropped':
      return 'message' in b && a.message === b.message;
    case 'refused':
    case 'no-answer':
    case 'closed':
      return 'message' in b && 'code' in b && a.message === b.message && a.code === b.code;
  }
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
    a.target === b.target &&
    a.pendingMode === b.pendingMode &&
    a.pressedMode === b.pressedMode &&
    a.block === b.block &&
    sameReason(a.blockReason, b.blockReason) &&
    a.canWrite === b.canWrite &&
    a.busy === b.busy &&
    a.disabled === b.disabled &&
    a.queuedCount === b.queuedCount &&
    a.writePhase === b.writePhase &&
    sameWriteStatus(a.writeStatus, b.writeStatus) &&
    sameReason(a.problem, b.problem)
  );
}

export function sameSnapshot(a: BusGatesSnapshot, b: BusGatesSnapshot): boolean {
  if (a === b) return true;
  if (a.live !== b.live || a.canWrite !== b.canWrite || a.writePhase !== b.writePhase) {
    return false;
  }
  if (a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    if (!sameRow(a.rows[i]!, b.rows[i]!)) return false;
  }
  return true;
}

export function evaluateBlock(
  gate: BusGateNetwork,
  livePeerConnected: boolean,
  status: FrontStatus,
  varsState: VariablesState,
  sessionView: SessionView | null,
  front: Front,
  writeBridge: FrontElementWriteBridge | null,
): { readonly block: WriteBlock; readonly reason: Reason } | null {
  if (status.link === 'rejected' || status.link === 'incompatible') {
    return {
      block: 'disconnected',
      reason: { code: status.link, message: status.problem?.message ?? status.link },
    };
  }
  if (status.link === 'offline') {
    return {
      block: 'disconnected',
      reason: {
        code: 'disconnected',
        message: 'the connection to the GUI server is down: wait until it is back',
      },
    };
  }
  if (status.link === 'connecting') {
    return {
      block: 'disconnected',
      reason: { code: 'connecting', message: 'connecting to the GUI server' },
    };
  }
  if (
    varsState.status === 'ended' ||
    status.run === 'ended' ||
    status.run === 'crashed' ||
    isSessionStopped(sessionView)
  ) {
    return {
      block: 'ended',
      reason: { code: 'ended', message: 'the run has ended: start a new one to write again' },
    };
  }
  if (varsState.status !== 'ready' || status.run === 'none' || status.run === 'starting') {
    return {
      block: 'not-ready',
      reason: {
        code: 'not-ready',
        message:
          'the variables are not available now (no run, or the variables of the run are not ready)',
      },
    };
  }
  if (!gate.writable) {
    return {
      block: 'read-only',
      reason: { code: 'read-only', message: 'this bus gate cannot be written' },
    };
  }
  if (!livePeerConnected) {
    return {
      block: 'peer-disconnected',
      reason: {
        code: 'peer-disconnected',
        message: 'the ECU is not connected to the Control Server now',
      },
    };
  }
  if (writeBridge?.isCompoundStepActive()) {
    return {
      block: 'step-in-progress',
      reason: {
        code: 'step-in-progress',
        message: 'a step-and-read operation is in progress: wait until it finishes before writing',
      },
    };
  }
  const controlWrite = front.controls.get().write;
  if (!controlWrite.ok && controlWrite.reason) {
    return { block: 'launcher', reason: controlWrite.reason };
  }
  if (sessionView !== null) {
    const answer = launcherAnswer(sessionView.launcherState ?? null, 'write');
    if (answer.reason) return { block: 'launcher', reason: answer.reason };
  }
  return null;
}
