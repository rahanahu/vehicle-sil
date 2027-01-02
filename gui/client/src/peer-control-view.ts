// Read-only reactive view of per-peer Start/Stop operability plus press-time target pinning.
// Reuses an existing `PeerOpTracker` without duplicating HTTP exclusion or introducing a shadow
// state machine, and exposes the three operability inputs unavailable on root `Front` alone:
// `variables.state`, launcher `session.participants` launching state, and `session.check`/`controlLink`
// controllability (including defined `enabled: false` standby ECUs).
import type { AbortSignalLike } from './abort-signal';
import { clientErrorSink } from './client';
import {
  assertAllowedOptionKeys,
  assertButtonArg,
  assertOptionalFunction,
  assertOptionalRoot,
  assertOptionalSignal,
  bindControllerButton,
  isButtonDisabled,
  isPlainOptionObject,
  reportToErrorSink,
  resolveFrontErrorSink,
} from './control-button-bind';
import { isFrontClosed, tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type PeerStartOptions,
  type PeerStartResult,
  type PeerStopResult,
  type Reason,
  type RunInputPin,
} from './front-types';
import {
  createPeerOpTracker,
  type PeerOpProblem,
  type PeerOpState,
  type PeerOpTracker,
} from './peer-control-state';
import type { CheckParticipant } from './protocol-public';
import type { RunTarget } from './run-target';
import { sameRunTarget, sessionHelloResyncSeq } from './session';
import { runOutcome, type ParticipantView, type SessionView } from './session-state';
import { Writable, validateSubscribeOptions, type Readable } from './values';
import type { VariablePeer, WriteTargetRef } from './variable-data-types';

/** High-level display state of one peer in `PeerControlView`. */
export type PeerControlStatusKind =
  'connected' | 'launching' | 'stopped' | 'uncontrollable' | 'offline';

/** Read-only operability snapshot for one peer. */
export interface PeerControlRow {
  readonly name: string;
  readonly controllable: boolean;
  readonly connected: boolean;
  readonly launching: boolean;
  readonly state: PeerControlStatusKind;
  readonly action: 'start' | 'stop' | null;
  readonly canAct: boolean;
  readonly stopTarget: WriteTargetRef | null;
  readonly reason: Reason | null;
  readonly op: PeerOpState;
  /**
   * Monotonic per-peer counter incremented whenever a launcher `participant` `started` event
   * (or `joined` while disconnected) is observed in the active run—including same-batch transient
   * `started -> ended` or `started -> joined` sequences that leave the settled display state
   * unchanged. Callers pinning gestures directly against `view.state` (as well as
   * `captureAction()` / `isActionCurrent()`) can use this counter to invalidate held presses.
   */
  readonly launchEpoch: number;
}

/**
 * Read-only point-in-time snapshot of per-peer Start/Stop operability.
 *
 * Client-side operability guards reflect known preconditions only: link status, active run,
 * variable readiness, un-handed-over scenario lock, peer controllability (`session.check` and
 * `controlLink`), observed launcher launching transitions, valid stop targets, and local
 * `PeerOpTracker` busy state.
 *
 * Server-only dynamic refusals are outside client-side prediction and always surface through
 * `PeerOpTracker` / `row.op.problem`:
 * - Fixed-scenario handover (`after_scenario: "pause"`): C++ rejects Start with `409 run-not-eligible`
 *   and Stop with `409 unsupported-run` (individual control recovers only after dynamic scenarios).
 * - Initial `t=0` hold (`start_paused: true`) or before initial ECUs finish joining: C++ rejects with
 *   `409 not-running` even when `variables.state === 'ready'`.
 * - Pre-spawn / runtime validation: `409 ineligible-peer` (`manual: true` / `describe: false`),
 *   `409 address-conflict` (J1939 address collision on standby ECU start), `409 unsupported-target`,
 *   `409 unknown-participant` (post-reap double Stop or unregistered peer), `409 target-not-running`
 *   (exit-before-reap race window), `409 step-in-progress`, `409 launcher-unsupported`,
 *   `409`/`503 peer-op-busy` (pre-event cross-client race or waiting-call limit), `403 admin-required`
 *   (stopping the last virtual ECU under a time-locked external link), and ambiguous `unknown`
 *   outcomes (`504 peer-start-timeout`, etc.).
 */
export interface PeerControlSnapshot {
  readonly blocked: Reason | null;
  readonly peers: readonly PeerControlRow[];
  peer(name: string): PeerControlRow;
}

/**
 * Execution-time target captured at gesture start via `PeerControlView.captureAction()`.
 * Separates displayed operability (`view.state`) from execution-time target verification
 * (`view.isActionCurrent()`), preventing accidental Start/Stop after a peer generation swap,
 * run switch, reconnect, or intervening same-batch transient launch (`started`/`joined` -> `ended`).
 */
export type PeerActionPin =
  | {
      readonly peer: string;
      readonly action: 'start';
      readonly target: RunTarget;
      readonly stopTarget: null;
    }
  | {
      readonly peer: string;
      readonly action: 'stop';
      readonly target: RunTarget;
      readonly stopTarget: WriteTargetRef;
    };

/** Terminal outcome emitted by `PeerControlView.bindButton()`. */
export type PeerActionOutcome =
  | {
      readonly ok: true;
      readonly op: 'start';
      readonly peer: string;
      readonly result: PeerStartResult;
    }
  | {
      readonly ok: true;
      readonly op: 'stop';
      readonly peer: string;
      readonly result: PeerStopResult;
    }
  | {
      readonly ok: false;
      readonly op: 'start' | 'stop';
      readonly peer: string;
      readonly error: ActionError;
    };

/** Options accepted by `PeerControlView.bindButton()`. */
export interface PeerControlBindButtonOptions {
  /** Participant name whose Start/Stop toggle this button drives. */
  readonly peer: string;
  /**
   * Optional Start options (or lazy callback evaluated at commit time).
   * Returning `null` cancels the Start before any HTTP request is sent.
   */
  readonly startOptions?:
    PeerStartOptions | (() => PeerStartOptions | null | undefined) | undefined;
  /** Optional extra validity predicate checked at press start, on updates, and at commit. */
  readonly isValid?: ((pin: PeerActionPin) => boolean) | undefined;
  /** Optional custom commit handler (overrides default `executeAction()`). */
  readonly onCommit?: ((pin: PeerActionPin) => void | Promise<unknown>) | undefined;
  /** Optional callback receiving Start/Stop outcomes while still bound and open. */
  readonly onResult?: ((outcome: PeerActionOutcome) => void) | undefined;
  /** Optional callback invoked if `onCommit`, `startOptions`, or execution errors while still bound and open. */
  readonly onError?: ((error: unknown) => void) | undefined;
  /** Optional `AbortSignal` removing listeners and subscriptions on abort. */
  readonly signal?: AbortSignalLike | undefined;
  /** Optional container/shadow root for pointer/keyboard delegation. */
  readonly root?: Node | undefined;
}

/** Options accepted by `createPeerControlView()`. */
export interface PeerControlViewOptions {
  /**
   * Optional shared `PeerOpTracker`. When omitted, `createPeerControlView()` creates an internal
   * tracker and disposes it on `view.close()`. When supplied, ownership stays with the caller and
   * `view.close()` never closes it.
   */
  readonly tracker?: PeerOpTracker | undefined;
  /** Optional single peer name to focus `snapshot.peers` on. */
  readonly filterPeer?: string | null | undefined;
}

/**
 * Reactive view of per-peer Start/Stop operability plus execution-time target pinning,
 * unified Start/Stop execution, and gesture-pinned `<button>` binding.
 *
 * Server-only dynamic refusals (`run-not-eligible`, `unsupported-run`, `not-running` during `t=0`
 * hold or initial join, `address-conflict`, `ineligible-peer`, `unknown-participant`,
 * `target-not-running`, `step-in-progress`, `launcher-unsupported`, `peer-op-busy`,
 * `admin-required`, and `unknown` outcomes) are outside client-side prediction and remain reported
 * through `PeerOpTracker` / `row.op.problem`.
 */
export interface PeerControlView {
  /** Structurally deduplicated reactive operability snapshot (`Readable<PeerControlSnapshot>`). */
  readonly state: Readable<PeerControlSnapshot>;
  /**
   * Captures the currently authorized Start/Stop target and per-peer transition epoch at gesture
   * start. Returns `null` when closed or when `peer` cannot currently act.
   */
  captureAction(peer: string): PeerActionPin | null;
  /**
   * Verifies at commit/click time that `pin` belongs to this view and that the run, link, resync,
   * peer generation, operability, and intervening transient launch state have not changed since capture.
   */
  isActionCurrent(pin: PeerActionPin | null | undefined): boolean;
  /**
   * Re-checks `isActionCurrent(pin)` immediately before dispatch and executes Start or Stop
   * through the view's active `PeerOpTracker` (internal owned or caller-shared). Returns `null`
   * with 0 HTTP requests if closed, stale, or already busy.
   */
  executeAction(
    pin: PeerActionPin | null | undefined,
    startOptions?: PeerStartOptions,
  ): Promise<PeerStartResult | PeerStopResult | null>;
  /** Clears recorded `row.op.problem` on the active `PeerOpTracker` for one peer or all peers. */
  clearProblem(peer?: string): void;
  /**
   * Binds a `<button>` using the shared `action-button.ts` gesture-pinning engine: captures
   * `PeerActionPin` on press start, invalidates automatically on state/run/link/resync/peer/launchEpoch
   * changes, executes through `executeAction()` (or `onCommit`), and unbinds cleanly on returned
   * cleanup, `AbortSignal`, or `view.close()`.
   */
  bindButton(button: HTMLButtonElement, options: PeerControlBindButtonOptions): () => void;
  /** Disposes subscriptions, unbinds buttons, invalidates pins, and closes any internally owned tracker. */
  close(): void;
}

interface InternalPinMeta {
  readonly runPin: RunInputPin | null;
  readonly epoch: number;
  readonly globalEpoch: number;
  readonly helloSeq: number;
}

const PEER_BIND_BUTTON_OPTION_FIELDS = new Set([
  'peer',
  'startOptions',
  'isValid',
  'onCommit',
  'onResult',
  'onError',
  'signal',
  'root',
]);

const IDLE_OP: PeerOpState = Object.freeze({ phase: 'idle', busy: false, problem: null });

const UNCONTROLLABLE_LINK_STATES: ReadonlySet<string> = new Set([
  'not_offered',
  'none',
  'version_mismatch',
]);

function isRunActive(run: string): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

function rawRecordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isIneligibleCheckParticipant(cp: CheckParticipant): boolean {
  if (cp.name === 'SimulationController') return true;
  if (cp.manual) return true;
  if (cp.role === 'bridge' || cp.role === 'test') return true;
  if (cp.status === 'failed' || cp.status === 'skipped') return true;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] === false) return true;
  if (Array.isArray(raw?.['command']) && raw['command'].length === 0) return true;
  return false;
}

function isPositiveStandbyCheckParticipant(cp: CheckParticipant): boolean {
  if (!cp.name || cp.name === 'SimulationController') return false;
  if (cp.enabled !== false || cp.status !== 'disabled') return false;
  if (cp.manual || cp.role !== 'ecu') return false;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] !== true) return false;
  const cmd = raw['command'];
  return (
    Array.isArray(cmd) &&
    cmd.length > 0 &&
    cmd.every((word) => typeof word === 'string' && word.length > 0)
  );
}

function sessionMaps(session: SessionView | null | undefined): {
  readonly hasCheck: boolean;
  readonly checkByName: ReadonlyMap<string, CheckParticipant>;
  readonly participantByName: ReadonlyMap<string, ParticipantView>;
} {
  const hasCheck = session?.check != null;
  const checkByName = new Map<string, CheckParticipant>();
  for (const cp of session?.check?.participants ?? []) {
    if (cp.name) checkByName.set(cp.name, cp);
  }
  const participantByName = new Map<string, ParticipantView>();
  for (const p of session?.participants ?? []) {
    participantByName.set(p.name, p);
  }
  return { hasCheck, checkByName, participantByName };
}

function isPeerControllable(
  name: string,
  peers: ReadonlyMap<string, VariablePeer>,
  checkByName: ReadonlyMap<string, CheckParticipant>,
  participantByName: ReadonlyMap<string, ParticipantView>,
  hasCheck: boolean,
): boolean {
  if (name === 'SimulationController') return false;
  const part = participantByName.get(name);
  if (part?.manual || part?.state === 'manual') return false;
  const cp = checkByName.get(name);
  if (cp && isIneligibleCheckParticipant(cp)) return false;
  if (part?.state === 'disabled' || (cp && (cp.enabled === false || cp.status === 'disabled'))) {
    if (!cp || !isPositiveStandbyCheckParticipant(cp)) return false;
  }
  if (peers.get(name)?.connected === true) return true;
  if (hasCheck && !cp) return false;
  if (part?.controlLink && UNCONTROLLABLE_LINK_STATES.has(part.controlLink.state)) {
    return false;
  }
  return true;
}

function stopTargetOf(entry: VariablePeer | undefined): WriteTargetRef | null {
  if (
    entry?.connected === true &&
    typeof entry.incarnation === 'string' &&
    entry.incarnation.length > 0 &&
    typeof entry.connection_id === 'number' &&
    Number.isSafeInteger(entry.connection_id) &&
    entry.connection_id >= 1
  ) {
    return Object.freeze({ incarnation: entry.incarnation, connection_id: entry.connection_id });
  }
  return null;
}

function freezePeerOpState(op: PeerOpState): PeerOpState {
  if (op.phase === 'idle' && !op.busy && op.problem === null) return IDLE_OP;
  return Object.freeze({
    phase: op.phase,
    busy: op.busy,
    problem: op.problem
      ? Object.freeze({
          code: op.problem.code,
          message: op.problem.message,
          outcome: op.problem.outcome,
        })
      : null,
  });
}

function sameReason(a: Reason | null, b: Reason | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.code === b.code && a.message === b.message;
}

function sameStopTarget(a: WriteTargetRef | null, b: WriteTargetRef | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.incarnation === b.incarnation && a.connection_id === b.connection_id;
}

function samePeerOpProblem(a: PeerOpProblem | null, b: PeerOpProblem | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.code === b.code && a.message === b.message && a.outcome === b.outcome;
}

function samePeerOpState(a: PeerOpState, b: PeerOpState): boolean {
  return a.phase === b.phase && a.busy === b.busy && samePeerOpProblem(a.problem, b.problem);
}

function samePeerControlRow(a: PeerControlRow, b: PeerControlRow): boolean {
  return (
    a.name === b.name &&
    a.controllable === b.controllable &&
    a.connected === b.connected &&
    a.launching === b.launching &&
    a.state === b.state &&
    a.action === b.action &&
    a.canAct === b.canAct &&
    a.launchEpoch === b.launchEpoch &&
    sameStopTarget(a.stopTarget, b.stopTarget) &&
    sameReason(a.reason, b.reason) &&
    samePeerOpState(a.op, b.op)
  );
}

function samePeerControlSnapshot(a: PeerControlSnapshot, b: PeerControlSnapshot): boolean {
  if (a === b) return true;
  if (!sameReason(a.blocked, b.blocked)) return false;
  if (a.peers.length !== b.peers.length) return false;
  for (let i = 0; i < a.peers.length; i++) {
    if (!samePeerControlRow(a.peers[i]!, b.peers[i]!)) return false;
  }
  return true;
}

function actionSignature(row: PeerControlRow): string {
  if (row.action === 'start') return 'start';
  if (row.action === 'stop' && row.stopTarget !== null) {
    return `stop:${row.stopTarget.incarnation}:${row.stopTarget.connection_id}`;
  }
  return 'none';
}

function varPeerConnSig(peer: {
  readonly connected?: boolean;
  readonly incarnation?: string | null;
  readonly connection_id?: number | null;
}): string {
  return peer.connected ? `1:${peer.incarnation ?? ''}:${peer.connection_id ?? 0}` : '0';
}

/**
 * Creates a read-only reactive view of per-peer Start/Stop operability on `front`, reusing an
 * optional `PeerOpTracker` for in-flight exclusion and diagnostics.
 *
 * Exposes `row.launchEpoch`, `captureAction(peer)`, and `isActionCurrent(pin)` to separate
 * rendered operability from execution-time target verification across press-to-release gestures
 * without depending on any DOM helper.
 */
export function createPeerControlView(
  front: Front,
  options?: PeerControlViewOptions,
): PeerControlView {
  const low = tryGetLowClient(front);
  const ownsTracker = options?.tracker === undefined;
  const tracker = options?.tracker ?? createPeerOpTracker(front);
  const filterPeer = options?.filterPeer?.trim() || null;
  const runLifetime =
    !isFrontClosed(front) && typeof front.createRunInputLifetime === 'function'
      ? front.createRunInputLifetime()
      : null;

  let closed = false;
  let epochSeq = 0;
  let launchSeq = 0;
  let globalInvalidationEpoch = 0;
  const startEpochs = new Map<string, number>();
  const stopEpochs = new Map<string, number>();
  const launchEpochs = new Map<string, number>();
  const peerSignatures = new Map<string, string>();
  const lastVarConnByPeer = new Map<string, string>();
  const pinMeta = new WeakMap<PeerActionPin, InternalPinMeta>();
  const activeSubscribers = new Set<() => void>();
  const boundButtons = new Set<() => void>();
  const readHelloSeq = (): number => (low ? sessionHelloResyncSeq(low.session) : 0);

  for (const p of low?.variables.state.get().peers ?? front.peers?.get() ?? []) {
    lastVarConnByPeer.set(p.name, varPeerConnSig(p));
  }

  const bumpStartEpoch = (peer: string): void => {
    startEpochs.set(peer, ++epochSeq);
  };
  const bumpBothEpochs = (peer: string): void => {
    const next = ++epochSeq;
    startEpochs.set(peer, next);
    stopEpochs.set(peer, next);
  };

  const currentRunTarget = (): RunTarget | null =>
    low?.session.currentTarget() ?? front.status.get().target;

  const compute = (): PeerControlSnapshot => {
    const status = front.status.get();
    const session = low?.session.session.get() ?? null;
    const lowVars = low?.variables.state.get();
    const peerList = lowVars?.peers ?? front.peers?.get() ?? [];
    const peerMap = new Map(peerList.map((p) => [p.name, p]));
    const { hasCheck, checkByName, participantByName } = sessionMaps(session);

    const activeRun =
      (session === null || runOutcome(session) === 'running') && isRunActive(status.run);
    const target = currentRunTarget();

    let blocked: Reason | null = null;
    if (status.link !== 'online') {
      blocked =
        status.link === 'connecting'
          ? {
              code: 'connecting',
              message: status.problem?.message ?? 'connecting to the GUI server',
            }
          : status.link === 'offline'
            ? {
                code: 'offline',
                message: status.problem?.message ?? 'not connected to the GUI server',
              }
            : (status.problem ?? {
                code: status.link,
                message: 'not connected to the GUI server',
              });
    } else if (!activeRun || !target) {
      blocked = { code: 'not-running', message: 'no active run' };
    } else if (lowVars && lowVars.status !== 'ready') {
      blocked = { code: 'not-ready', message: lowVars.reason ?? 'variables are not ready yet' };
    } else {
      const controls = front.controls.get();
      const scenario = front.scenario.get();
      const scenarioActive =
        scenario !== null &&
        !scenario.handed_over &&
        (scenario.status === null || scenario.status === 'running');
      if (scenarioActive || controls.write.reason?.code === 'scenario-running') {
        blocked = controls.write.reason ?? {
          code: 'scenario-running',
          message: 'individual peer controls are disabled while a scenario is running',
        };
      }
    }

    // Freeze per-peer mutable state into snapshot-local maps so oldSnap.peer(...) is immutable.
    const snapLaunchEpochs = new Map(launchEpochs);
    const snapOps = new Map<string, PeerOpState>();
    const captureOp = (name: string | null | undefined): void => {
      if (!name || !tracker || snapOps.has(name)) return;
      snapOps.set(name, freezePeerOpState(tracker.get(name)));
    };
    if (tracker) {
      if (filterPeer) captureOp(filterPeer);
      for (const p of peerMap.values()) captureOp(p.name);
      for (const p of participantByName.values()) captureOp(p.name);
      for (const cp of checkByName.values()) captureOp(cp.name);
      for (const name of peerSignatures.keys()) captureOp(name);
      for (const name of snapLaunchEpochs.keys()) captureOp(name);
    }

    const linkOnline = status.link === 'online';
    const buildRow = (name: string): PeerControlRow => {
      const entry = peerMap.get(name);
      const connected = linkOnline && entry?.connected === true;
      const part = participantByName.get(name);
      const launching =
        linkOnline &&
        !connected &&
        part !== undefined &&
        (part.state === 'started' || part.state === 'joined');
      const controllable = isPeerControllable(
        name,
        peerMap,
        checkByName,
        participantByName,
        hasCheck,
      );
      const op = snapOps.get(name) ?? IDLE_OP;
      const stopTarget = connected ? stopTargetOf(entry) : null;

      let state: PeerControlStatusKind;
      if (!linkOnline) state = 'offline';
      else if (!controllable) state = 'uncontrollable';
      else if (connected) state = 'connected';
      else if (launching) state = 'launching';
      else state = 'stopped';

      let action: 'start' | 'stop' | null = null;
      let reason: Reason | null = null;
      if (blocked !== null) {
        reason = blocked;
      } else if (op.busy) {
        reason = { code: 'busy', message: `peer '${name}' operation is already in progress` };
      } else if (!controllable) {
        reason = {
          code: 'not-controllable',
          message: `peer '${name}' is not individually controllable`,
        };
      } else if (connected) {
        if (stopTarget !== null) {
          action = 'stop';
        } else {
          reason = { code: 'missing-target', message: `peer '${name}' has no active stop target` };
        }
      } else if (launching) {
        reason = { code: 'peer-launching', message: `peer '${name}' is already starting` };
      } else {
        action = 'start';
      }

      return Object.freeze({
        name,
        controllable,
        connected,
        launching,
        state,
        action,
        canAct: action !== null,
        stopTarget,
        reason,
        op,
        launchEpoch: snapLaunchEpochs.get(name) ?? 0,
      });
    };

    const names: string[] = [];
    const seen = new Set<string>();
    if (filterPeer) {
      names.push(filterPeer);
    } else {
      const add = (name: string | null | undefined) => {
        if (!name || seen.has(name)) return;
        const op = snapOps.get(name) ?? IDLE_OP;
        const controllable = isPeerControllable(
          name,
          peerMap,
          checkByName,
          participantByName,
          hasCheck,
        );
        if (!controllable && !op.busy && op.problem === null) return;
        seen.add(name);
        names.push(name);
      };
      for (const p of peerMap.values()) add(p.name);
      if (session) {
        for (const p of session.participants) add(p.name);
        for (const cp of session.check?.participants ?? []) add(cp.name);
      }
    }

    const rows = names.map(buildRow);
    const byName = new Map(rows.map((r) => [r.name, r]));
    return Object.freeze({
      blocked,
      peers: Object.freeze(rows),
      peer: (name: string) => byName.get(name) ?? buildRow(name),
    });
  };

  const syncEpochs = (snap: PeerControlSnapshot): void => {
    const visited = new Set<string>();
    for (const row of snap.peers) {
      visited.add(row.name);
      const sig = actionSignature(row);
      const prev = peerSignatures.get(row.name);
      if (prev !== undefined && prev !== sig) {
        bumpBothEpochs(row.name);
      }
      peerSignatures.set(row.name, sig);
    }
    for (const name of [...peerSignatures.keys()]) {
      if (visited.has(name)) continue;
      const sig = actionSignature(snap.peer(name));
      const prev = peerSignatures.get(name);
      if (prev !== sig) {
        bumpBothEpochs(name);
        peerSignatures.set(name, sig);
      }
    }
  };

  const initial = compute();
  syncEpochs(initial);

  const cell = new Writable<PeerControlSnapshot>(
    initial,
    samePeerControlSnapshot,
    low ? clientErrorSink(low) : undefined,
  );

  const refresh = (): void => {
    if (closed) return;
    const next = compute();
    syncEpochs(next);
    cell.set(next);
  };

  const inspectVariablesPayload = (vars: unknown): void => {
    const rec = rawRecordOf(vars);
    if (!rec) return;
    if (typeof rec['state'] === 'string' && rec['state'] !== 'ready') {
      globalInvalidationEpoch += 1;
    }
    const peers = rec['peers'];
    if (!Array.isArray(peers)) return;
    const seen = new Set<string>();
    for (const item of peers) {
      const peerRec = rawRecordOf(item);
      if (!peerRec || typeof peerRec['name'] !== 'string') continue;
      const name = peerRec['name'];
      seen.add(name);
      const sig = varPeerConnSig({
        connected: peerRec['connected'] === true,
        incarnation: typeof peerRec['incarnation'] === 'string' ? peerRec['incarnation'] : null,
        connection_id:
          typeof peerRec['connection_id'] === 'number' ? peerRec['connection_id'] : null,
      });
      const prev = lastVarConnByPeer.get(name);
      if (prev !== undefined && prev !== sig) {
        bumpBothEpochs(name);
      }
      lastVarConnByPeer.set(name, sig);
    }
    // A connected peer omitted from `variables.peers` is no longer live; bump its epoch so a
    // same-batch omit -> reappear with identical incarnation/connection_id invalidates held pins.
    for (const [name, prev] of [...lastVarConnByPeer]) {
      if (seen.has(name)) continue;
      if (prev !== '0') {
        bumpBothEpochs(name);
      }
      lastVarConnByPeer.set(name, '0');
    }
  };

  const hasBatchFeed =
    typeof low?.session.onMessages === 'function' && typeof low?.connection.onBatch === 'function';

  const unsubs: (() => void)[] = [];
  if (hasBatchFeed && low) {
    // Coalesce each WebSocket batch into a single notification after SessionFeed, VariablesFeed,
    // and message-level transient inspection have settled, while still refreshing immediately on
    // non-WS state transitions (HTTP stop/forceStop confirmation, run starting, connection/app
    // updates, and PeerOpTracker changes).
    let settledSession = low.session.session.get();
    let settledAllowed = low.session.allowed.get();
    let settledReady = low.session.ready.get();
    let settledRejected = low.session.rejected?.get() ?? false;
    let settledIncompatible = low.session.incompatible?.get() ?? null;
    const markBatchSettled = (): void => {
      settledSession = low.session.session.get();
      settledAllowed = low.session.allowed.get();
      settledReady = low.session.ready.get();
      settledRejected = low.session.rejected?.get() ?? false;
      settledIncompatible = low.session.incompatible?.get() ?? null;
    };
    const syncVarConnBaseline = (): void => {
      const vars = low.variables.state.get();
      lastVarConnByPeer.clear();
      if (vars.status !== 'ready') return;
      for (const p of vars.peers) {
        lastVarConnByPeer.set(p.name, varPeerConnSig(p));
      }
    };
    const settleAndRefresh = (): void => {
      markBatchSettled();
      syncVarConnBaseline();
      refresh();
    };
    const refreshIfNotMidBatch = (): void => {
      if (closed) return;
      if (
        low.session.session.get() !== settledSession ||
        low.session.allowed.get() !== settledAllowed ||
        low.session.ready.get() !== settledReady ||
        (low.session.rejected?.get() ?? false) !== settledRejected ||
        (low.session.incompatible?.get() ?? null) !== settledIncompatible
      ) {
        return;
      }
      refresh();
    };

    unsubs.push(
      low.session.onMessages((batch) => {
        if (closed) return;
        const activeRunId = low.session.session.get()?.id ?? null;
        let transient: Map<string, 'started' | 'joined'> | null = null;
        for (const msg of batch) {
          if (msg.type === 'variables') {
            if (activeRunId === null || msg.run_id === activeRunId) {
              inspectVariablesPayload(msg.variables);
            }
            continue;
          }
          if (msg.type === 'hello' || msg.type === 'session') {
            const sessRec = rawRecordOf(msg.session);
            if (sessRec) {
              const sc = rawRecordOf(sessRec['scenario']);
              if (
                sc &&
                sc['handed_over'] !== true &&
                (sc['status'] === null || sc['status'] === 'running')
              ) {
                globalInvalidationEpoch += 1;
              }
            }
            continue;
          }
          if (msg.type !== 'event' || (activeRunId !== null && msg.run_id !== activeRunId)) {
            continue;
          }
          if (msg.event.event === 'state') {
            const writeAllowed = rawRecordOf(rawRecordOf(msg.event.allowed)?.['write']);
            if (msg.event.scenario === true || writeAllowed?.['reason'] === 'scenario-running') {
              globalInvalidationEpoch += 1;
            }
            continue;
          }
          if (msg.event.event !== 'participant') continue;
          const state =
            msg.event.state === 'started'
              ? 'started'
              : msg.event.state === 'joined'
                ? 'joined'
                : null;
          if (state === null) continue;
          transient ??= new Map();
          if (state === 'started' || transient.get(msg.event.name) !== 'started') {
            transient.set(msg.event.name, state);
          }
        }
        if (transient) {
          const peers = low.variables.state.get().peers;
          for (const [peerName, state] of transient) {
            if (state === 'started') {
              bumpBothEpochs(peerName);
              launchEpochs.set(peerName, ++launchSeq);
            } else {
              // Standalone `joined` invalidates held Start presses without over-invalidating Stop.
              const connected = peers.some((p) => p.name === peerName && p.connected);
              bumpStartEpoch(peerName);
              if (!connected) {
                launchEpochs.set(peerName, ++launchSeq);
              }
            }
          }
        }
        settleAndRefresh();
      }),
    );
    unsubs.push(low.connection.onBatch(settleAndRefresh));
    unsubs.push(low.connection.state.subscribe(settleAndRefresh));
    unsubs.push(front.status.subscribe(refreshIfNotMidBatch));
    unsubs.push(front.controls.subscribe(refreshIfNotMidBatch));
    if (low.run?.starting) unsubs.push(low.run.starting.subscribe(refreshIfNotMidBatch));
    if (low.session.rejected) unsubs.push(low.session.rejected.subscribe(refreshIfNotMidBatch));
    if (low.session.incompatible) {
      unsubs.push(low.session.incompatible.subscribe(refreshIfNotMidBatch));
    }
    if (tracker) unsubs.push(tracker.subscribe(refresh));
  } else {
    unsubs.push(
      front.status.subscribe(refresh),
      front.controls.subscribe(refresh),
      front.scenario.subscribe(refresh),
    );
    if (low?.variables.state) {
      unsubs.push(low.variables.state.subscribe(refresh));
    } else if (front.peers) {
      unsubs.push(front.peers.subscribe(refresh));
    }
    if (low?.session.session) unsubs.push(low.session.session.subscribe(refresh));
    if (tracker) unsubs.push(tracker.subscribe(refresh));
  }

  const view: PeerControlView = {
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
    captureAction(peer: string): PeerActionPin | null {
      if (closed || isFrontClosed(front)) return null;
      const snap = compute();
      syncEpochs(snap);
      const row = snap.peer(peer);
      if (row.action === null) return null;
      const target = currentRunTarget();
      if (!target) return null;
      const runPin = runLifetime ? runLifetime.capture() : null;
      if (runPin !== null && !runPin.target) return null;
      const targetCopy: RunTarget = Object.freeze({
        instance: target.instance,
        run_id: target.run_id,
      });
      peerSignatures.set(peer, actionSignature(row));
      if (row.action === 'stop') {
        if (row.stopTarget === null) return null;
        const pin: PeerActionPin = Object.freeze({
          peer,
          action: 'stop',
          target: targetCopy,
          stopTarget: Object.freeze({
            incarnation: row.stopTarget.incarnation,
            connection_id: row.stopTarget.connection_id,
          }),
        });
        pinMeta.set(pin, {
          runPin,
          epoch: stopEpochs.get(peer) ?? 0,
          globalEpoch: globalInvalidationEpoch,
          helloSeq: readHelloSeq(),
        });
        return pin;
      }
      const pin: PeerActionPin = Object.freeze({
        peer,
        action: 'start',
        target: targetCopy,
        stopTarget: null,
      });
      pinMeta.set(pin, {
        runPin,
        epoch: startEpochs.get(peer) ?? 0,
        globalEpoch: globalInvalidationEpoch,
        helloSeq: readHelloSeq(),
      });
      return pin;
    },
    isActionCurrent(pin: PeerActionPin | null | undefined): boolean {
      if (!pin || closed || isFrontClosed(front)) return false;
      const meta = pinMeta.get(pin);
      if (!meta) return false;
      if (meta.globalEpoch !== globalInvalidationEpoch) return false;
      if (meta.helloSeq !== readHelloSeq()) return false;
      if (runLifetime && meta.runPin && !runLifetime.isCurrent(meta.runPin)) return false;
      const target = currentRunTarget();
      if (!target || !sameRunTarget(target, pin.target)) return false;
      const snap = compute();
      syncEpochs(snap);
      const currentEpoch =
        pin.action === 'start' ? (startEpochs.get(pin.peer) ?? 0) : (stopEpochs.get(pin.peer) ?? 0);
      if (currentEpoch !== meta.epoch) return false;
      const row = snap.peer(pin.peer);
      if (row.action !== pin.action) return false;
      if (pin.action === 'stop' && !sameStopTarget(row.stopTarget, pin.stopTarget)) return false;
      return true;
    },
    async executeAction(
      pin: PeerActionPin | null | undefined,
      startOptions?: PeerStartOptions,
    ): Promise<PeerStartResult | PeerStopResult | null> {
      if (!pin || !view.isActionCurrent(pin)) return null;
      if (pin.action === 'stop') {
        return tracker.stop(pin.peer, pin.target, pin.stopTarget);
      }
      return tracker.start(pin.peer, pin.target, startOptions);
    },
    clearProblem(peer?: string): void {
      if (closed) return;
      tracker.clearProblem(peer);
    },
    bindButton(button: HTMLButtonElement, bindOptions: PeerControlBindButtonOptions): () => void {
      assertButtonArg(button, 'PeerControlView.bindButton');
      if (!isPlainOptionObject(bindOptions)) {
        throw new ActionError(
          'invalid-argument',
          'the options of PeerControlView.bindButton must be a plain object',
          'refused',
        );
      }
      assertAllowedOptionKeys(
        bindOptions,
        PEER_BIND_BUTTON_OPTION_FIELDS,
        'PeerControlView.bindButton',
      );
      const peer = bindOptions['peer'];
      if (typeof peer !== 'string' || peer.length === 0) {
        throw new ActionError(
          'invalid-argument',
          'options.peer must be a non-empty string',
          'refused',
        );
      }
      const rawStartOptions = bindOptions['startOptions'];
      if (
        rawStartOptions !== undefined &&
        typeof rawStartOptions !== 'function' &&
        !isPlainOptionObject(rawStartOptions)
      ) {
        throw new ActionError(
          'invalid-argument',
          'options.startOptions must be a plain object or function',
          'refused',
        );
      }
      const startOptions = rawStartOptions as PeerControlBindButtonOptions['startOptions'];
      const extraIsValid = assertOptionalFunction<
        NonNullable<PeerControlBindButtonOptions['isValid']>
      >(bindOptions['isValid'], 'isValid');
      const onCommit = assertOptionalFunction<
        NonNullable<PeerControlBindButtonOptions['onCommit']>
      >(bindOptions['onCommit'], 'onCommit');
      const onResult = assertOptionalFunction<
        NonNullable<PeerControlBindButtonOptions['onResult']>
      >(bindOptions['onResult'], 'onResult');
      const onError = assertOptionalFunction<NonNullable<PeerControlBindButtonOptions['onError']>>(
        bindOptions['onError'],
        'onError',
      );
      const signal = assertOptionalSignal(bindOptions['signal']);
      const root = assertOptionalRoot(bindOptions['root']);
      const errorSink = resolveFrontErrorSink(front);

      const toActionError = (err: unknown): ActionError =>
        err instanceof ActionError
          ? err
          : new ActionError('failed', err instanceof Error ? err.message : String(err), 'unknown');

      const emitResult = (outcome: PeerActionOutcome): void => {
        if (!onResult) return;
        try {
          onResult(outcome);
        } catch (callbackError) {
          reportToErrorSink(errorSink, callbackError);
        }
      };

      const emitError = (error: unknown): void => {
        if (onError) {
          try {
            onError(error);
          } catch (callbackError) {
            reportToErrorSink(errorSink, callbackError);
          }
          return;
        }
        if (!onResult && !(error instanceof ActionError)) {
          reportToErrorSink(errorSink, error);
        }
      };

      return bindControllerButton<PeerActionPin>({
        front,
        state: view.state,
        button,
        registry: boundButtons,
        isClosed: () => closed,
        capture: () => view.captureAction(peer),
        isValid: (pin) =>
          view.isActionCurrent(pin) && (extraIsValid === undefined || extraIsValid(pin)),
        onCommit: (pin, isAlive, isCurrentValid) => {
          if (onCommit) return onCommit(pin);
          let resolvedStart: PeerStartOptions | undefined;
          if (pin.action === 'start') {
            if (typeof startOptions === 'function') {
              const computed = startOptions();
              if (computed === null) return;
              resolvedStart = computed;
              if (
                !isAlive() ||
                isButtonDisabled(button) ||
                !isCurrentValid(pin) ||
                isButtonDisabled(button)
              ) {
                return;
              }
            } else {
              resolvedStart = startOptions;
            }
          }
          void view.executeAction(pin, resolvedStart).then(
            (result) => {
              if (!isAlive() || result === null) return;
              if (pin.action === 'stop') {
                emitResult({
                  ok: true,
                  op: 'stop',
                  peer: pin.peer,
                  result: result as PeerStopResult,
                });
              } else {
                emitResult({
                  ok: true,
                  op: 'start',
                  peer: pin.peer,
                  result: result as PeerStartResult,
                });
              }
            },
            (error: unknown) => {
              if (!isAlive()) return;
              emitResult({
                ok: false,
                op: pin.action,
                peer: pin.peer,
                error: toActionError(error),
              });
              if (!isAlive()) return;
              emitError(error);
            },
          );
        },
        onError,
        signal,
        root,
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      for (const unbind of [...boundButtons]) unbind();
      boundButtons.clear();
      for (const unsub of [...activeSubscribers]) unsub();
      activeSubscribers.clear();
      peerSignatures.clear();
      startEpochs.clear();
      stopEpochs.clear();
      launchEpochs.clear();
      lastVarConnByPeer.clear();
      for (const off of unsubs.splice(0, unsubs.length)) off();
      if (ownsTracker) tracker.close();
    },
  };
  return view;
}
