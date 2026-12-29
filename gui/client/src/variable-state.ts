import type { CheckParticipant } from './protocol-public';
import { isRunActive } from './session-state';
import type { ParticipantView, SessionView } from './session-state';
import type {
  VariableInfo,
  VariableReading,
  VariableRef,
  VariablesState,
  VariablesStatus,
} from './variable-data-types';

// Pure functions that decide the current state of one variable, and their shapes. A screen widget (slider, lamp and
// so on) reads these shapes to know how to show the value, whether it can write, and what became of a write.
// client.variables.bind (variable-binding.ts) puts them together.

/**
 * State of the value (decided by valueCondition).
 * - unavailable: the variable API is unavailable (not running, this run has no variables, connecting, cannot connect).
 * - missing: the variable is not in the current run.
 * - waiting: in the current run, but no value has arrived yet.
 * - live: the last value while running.
 * - paused: the value at the paused time (includes the values of steps that began before that time).
 * - stale: a value that may be out of date (why: the screen lost its connection to the server, the server is
 *   reconnecting to the launcher, the ECU disconnected, reads keep failing, or the latest frame
 *   does not confirm the current stop point).
 * - ended: the last value read in a run that has ended.
 */
export type ValueCondition =
  | { kind: 'unavailable'; status: VariablesStatus }
  | { kind: 'missing' }
  | { kind: 'waiting' }
  | { kind: 'live'; reading: VariableReading }
  | { kind: 'paused'; reading: VariableReading }
  | {
      kind: 'stale';
      reading: VariableReading;
      why: 'connection' | 'reconnecting' | 'peer' | 'reading';
      /** A frame has not yet confirmed the stop point. No read failure was reported. */
      awaitingStopPoint?: true;
    }
  | { kind: 'ended'; reading: VariableReading };

/**
 * Authoritative paused stop point from `session.launcherState`.
 * Never constructed from display `sim_ms` / `paused_at_ms`.
 */
export interface PauseStopPoint {
  readonly paused: boolean;
  readonly pausedAtNs: bigint | null;
  readonly timeEpoch: number | null;
  readonly holding: boolean;
}

/** Extracts the authoritative stop point from `session.launcherState` (never from display `sim_ms`). */
export function pauseStopPointOf(
  session: Pick<SessionView, 'launcherState'> | null | undefined,
): PauseStopPoint | null {
  const launcherState = session?.launcherState;
  if (!launcherState) return null;
  return {
    paused: launcherState.paused === true,
    pausedAtNs: launcherState.paused_at_ns ?? null,
    timeEpoch: launcherState.time_epoch ?? null,
    holding: launcherState.holding === true,
  };
}

/** Input of valueCondition. */
export interface ConditionInput {
  /** State of the variable API (the status of client.variables.state). */
  status: VariablesStatus;
  /** Whether the variable is in the list of the current run. */
  known: boolean;
  /** The last value (undefined if none). */
  reading: VariableReading | undefined;
  /** Whether the connection between the client and the GUI server is open. */
  connected: boolean;
  /** Whether that ECU is connected to the Control Server. */
  peerConnected: boolean;
  /**
   * Reading values keeps failing (the status stays ready; the summary's reason says why). The values received are the
   * last ones read.
   */
  readFailing?: boolean;
  /**
   * The cached value was kept across a reconnect to the same run and has not yet been refreshed by a post-reconnect
   * `values` sample.
   */
  awaitingRefresh?: boolean;
  /**
   * Authoritative paused stop point `(paused_at_ns, time_epoch, holding)` from `session.launcherState`.
   * When present and paused with stop-point provenance, a reading is `'paused'` only if its frame's
   * `(simNs, timeEpoch, holding)` matches the stop point; older readings report `'stale'`.
   */
  pauseStopPoint?: PauseStopPoint | null;
}

/** Decides the state of the value. */
export function valueCondition(input: ConditionInput): ValueCondition {
  const { status, known, reading } = input;
  // Unless there is a list (ready, ended, or connecting while reconnecting), even the variable's name is not certain
  if (!known) {
    return status === 'ready' || status === 'ended'
      ? { kind: 'missing' }
      : { kind: 'unavailable', status };
  }
  if (reading === undefined) {
    return status === 'ready' || status === 'ended'
      ? { kind: 'waiting' }
      : { kind: 'unavailable', status };
  }
  if (!input.connected) return { kind: 'stale', reading, why: 'connection' };
  if (status === 'ended') return { kind: 'ended', reading };
  if (status !== 'ready') return { kind: 'stale', reading, why: 'reconnecting' };
  if (!input.peerConnected) return { kind: 'stale', reading, why: 'peer' };
  if (input.readFailing) return { kind: 'stale', reading, why: 'reading' };
  if (input.awaitingRefresh) return { kind: 'stale', reading, why: 'connection' };
  const stopPoint = input.pauseStopPoint;
  if (stopPoint?.paused) {
    if (stopPoint.holding || reading.holding === true) {
      return { kind: 'stale', reading, why: 'reading', awaitingStopPoint: true };
    }
    const hasStopPointMeta = stopPoint.pausedAtNs !== null || stopPoint.timeEpoch !== null;
    if (hasStopPointMeta) {
      const simMatches =
        stopPoint.pausedAtNs !== null &&
        reading.simNs !== undefined &&
        reading.simNs !== null &&
        reading.simNs === stopPoint.pausedAtNs;
      const epochMatches =
        stopPoint.timeEpoch === null ||
        (reading.timeEpoch !== undefined &&
          reading.timeEpoch !== null &&
          reading.timeEpoch === stopPoint.timeEpoch);
      if (reading.paused && simMatches && epochMatches) {
        return { kind: 'paused', reading };
      }
      return { kind: 'stale', reading, why: 'reading', awaitingStopPoint: true };
    }
    return reading.paused ? { kind: 'paused', reading } : { kind: 'live', reading };
  }
  if (reading.holding === true) {
    return { kind: 'stale', reading, why: 'reading', awaitingStopPoint: true };
  }
  if (
    stopPoint &&
    !stopPoint.paused &&
    stopPoint.timeEpoch !== null &&
    reading.timeEpoch !== undefined &&
    reading.timeEpoch !== null &&
    reading.timeEpoch < stopPoint.timeEpoch
  ) {
    return { kind: 'live', reading };
  }
  return reading.paused ? { kind: 'paused', reading } : { kind: 'live', reading };
}

/** Whether two value states are the same (kind, value, reason). */
export function sameCondition(a: ValueCondition, b: ValueCondition): boolean {
  if (a.kind !== b.kind) return false;
  const reading = (c: ValueCondition) => ('reading' in c ? c.reading : undefined);
  const status = (c: ValueCondition) => (c.kind === 'unavailable' ? c.status : undefined);
  if (a.kind === 'stale' && b.kind === 'stale' && a.awaitingStopPoint !== b.awaitingStopPoint)
    return false;
  const why = (c: ValueCondition) => (c.kind === 'stale' ? c.why : undefined);
  return reading(a) === reading(b) && status(a) === status(b) && why(a) === why(b);
}

/**
 * Why the variable cannot be written now (null if it can). In this order: the facts of the variable and the run first,
 * then the launcher's answer, then the client's prediction (parameter), then what the widget needs.
 * - read-only: a read-only variable (role output).
 * - disconnected: the connection between the client and the GUI server is down.
 * - not-ready: the variable API is unavailable (not running, connecting, cannot connect).
 * - ended: the run has ended.
 * - missing: the variable is not in the current run.
 * - peer-disconnected: that ECU is not connected to the Control Server.
 * - step-in-progress: a compound step-and-read operation owns the write exclusion gate on this client.
 * - launcher: the launcher does not take a write now (`allowed.write` of its `state`, for example `scenario-running`
 *   while a scenario plays), or has not said yet that it does (no `state` yet: `unsupported`). Its reason, code and
 *   sentence, is BoundVariable.launcherReason (launcherAnswer of session-state.ts).
 * - parameter: a parameter can only be written before the first step (the client's prediction of the ECU's rule: the
 *   launcher does not say it for each variable).
 * - no-range: a widget that needs a range (slider) is bound to a variable without one (min and max)
 *   (BindOptions.needsRange).
 * - no-value: there is no value yet, so a widget that moves from the value (slider) cannot move
 *   (BindOptions.needsValue).
 */
export type WriteBlock =
  | 'read-only'
  | 'disconnected'
  | 'not-ready'
  | 'ended'
  | 'missing'
  | 'peer-disconnected'
  | 'step-in-progress'
  | 'launcher'
  | 'parameter'
  | 'no-range'
  | 'no-value';

/** Input of writeBlock. */
export interface WriteBlockInput {
  info: VariableInfo | undefined;
  status: VariablesStatus;
  connected: boolean;
  /** Whether a run started paused is waiting before the first step (isHolding() of the session: `holding` of the launcher's state). */
  beforeStart: boolean;
  /** Whether that ECU is connected to the Control Server. */
  peerConnected: boolean;
  /** Whether the launcher does not take a write now, or has not said that it does (launcherAnswer(state, 'write')). */
  launcherRefuses: boolean;
  /** Whether a compound step-and-read operation currently holds the client write exclusion gate. */
  compoundStepActive?: boolean;
}

/**
 * Decides why the variable cannot be written now (null if it can). Only the reasons that do not depend on the widget:
 * client.variables.bind adds no-range and no-value.
 */
export function writeBlock(input: WriteBlockInput): WriteBlock | null {
  const { info, status } = input;
  if (info !== undefined && !info.writable) return 'read-only';
  if (!input.connected) return 'disconnected';
  if (status === 'ended') return 'ended';
  if (status !== 'ready') return 'not-ready';
  if (info === undefined) return 'missing';
  if (!input.peerConnected) return 'peer-disconnected';
  if (input.compoundStepActive) return 'step-in-progress';
  if (input.launcherRefuses) return 'launcher';
  if (info.role === 'parameter' && !input.beforeStart) return 'parameter';
  return null;
}

/** Value to write: a boolean for bool, a number for numbers, an item's value (number) or name for enums. */
export type WriteValue = number | boolean | string;

/** Lossless per-variable write lifecycle phase (`idle`, `sending`, `queued`, `applied`, `not-applied`, `unknown`). */
export type WriteOutcomePhase =
  'idle' | 'sending' | 'queued' | 'applied' | 'not-applied' | 'unknown';

/**
 * Write status (per variable and per run; that of the last write sent).
 * - idle: nothing written.
 * - sending: sent; waiting for the server's answer.
 * - queued: the server accepted it (operation number seq, with the queued value). Waiting to be applied in an ECU step.
 * - applied: applied (atMs: virtual time of the step that applied it).
 * - invalid: the widget refused it before sending (wrong shape or out of range; the text passed to
 *   VariableBinding.reject). Not sent.
 * - dropped: a value held while waiting for the previous write was not sent, because writing became impossible (the
 *   run ended, the ECU disconnected and so on).
 * - refused, failed, no-answer, closed: the kind of the WriteError (the server refused, it was not applied, no answer
 *   came, closed). message is the English text from the server or the library.
 */
export const IDLE_WRITE_STATUS: WriteStatus = Object.freeze({ kind: 'idle' });

export type WriteStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending'; readonly value: WriteValue }
  | { readonly kind: 'queued'; readonly seq: number; readonly value: WriteValue | null }
  | {
      readonly kind: 'applied';
      readonly at_ms: number | null;
      readonly seq?: number | undefined;
      readonly value?: WriteValue | null | undefined;
    }
  | { readonly kind: 'invalid'; readonly message: string }
  | {
      readonly kind: 'dropped';
      readonly message: string;
      readonly value?: WriteValue | null | undefined;
    }
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly code: string | null;
      readonly seq?: number | null | undefined;
      readonly value?: WriteValue | null | undefined;
    }
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly code: string | null;
      readonly seq?: number | null | undefined;
      readonly value?: WriteValue | null | undefined;
      readonly phase?: Extract<WriteOutcomePhase, 'not-applied' | 'unknown'> | undefined;
    }
  | {
      readonly kind: 'no-answer';
      readonly message: string;
      readonly code: string | null;
      readonly accepted?: boolean | undefined;
      readonly seq?: number | null | undefined;
      readonly value?: WriteValue | null | undefined;
    }
  | {
      readonly kind: 'closed';
      readonly message: string;
      readonly code: string | null;
      readonly accepted?: boolean | undefined;
      readonly seq?: number | null | undefined;
      readonly value?: WriteValue | null | undefined;
    };

/** Whether the write status is one that went wrong. */
export function isWriteError(
  status: WriteStatus,
): status is Extract<WriteStatus, { message: string }> {
  return 'message' in status;
}

/** Whether the range is set (both ends finite, the lower below the upper). */
export function hasRange(info: Pick<VariableInfo, 'min' | 'max'>): boolean {
  return (
    info.min !== null &&
    info.max !== null &&
    Number.isFinite(info.min) &&
    Number.isFinite(info.max) &&
    info.min < info.max
  );
}

/** Reason a numeric input or value cannot be written to a variable. */
export type NumberValidationProblem =
  'not-a-number' | 'not-integer' | 'invalid-range' | 'below' | 'above';

/** Result of parsing or validating a numeric write candidate against a variable's type and bounds. */
export type NumberValidationResult =
  { readonly value: number } | { readonly problem: NumberValidationProblem };

/**
 * Normalizes numeric text before parsing: full-width digits and signs (such as Japanese IME input)
 * become ASCII via NFKC, and leading/trailing whitespace is removed.
 */
export function normalizeNumberText(text: string): string {
  return text.normalize('NFKC').trim();
}

/**
 * Validates a numeric value against a variable's type and min/max bounds.
 * Integer variables require a JSON-exact safe integer (`Number.isSafeInteger`), matching the GUI server.
 */
export function validateVariableNumber(
  info: Pick<VariableInfo, 'type' | 'min' | 'max'>,
  value: number,
): NumberValidationResult {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { problem: 'not-a-number' };
  }
  if (info.type === 'integer' && !Number.isSafeInteger(value)) {
    return { problem: 'not-integer' };
  }
  if (
    (info.min !== null && !Number.isFinite(info.min)) ||
    (info.max !== null && !Number.isFinite(info.max))
  ) {
    return { problem: 'invalid-range' };
  }
  if (info.min !== null && info.max !== null && info.min > info.max) {
    return { problem: 'invalid-range' };
  }
  if (info.min !== null && value < info.min) {
    return { problem: 'below' };
  }
  if (info.max !== null && value > info.max) {
    return { problem: 'above' };
  }
  return { value: value === 0 ? 0 : value };
}

/**
 * Parses numeric text (including full-width digits and signs) and validates it against a variable's
 * type and min/max bounds.
 */
export function parseVariableNumber(
  info: Pick<VariableInfo, 'type' | 'min' | 'max'>,
  text: string,
): NumberValidationResult {
  const trimmed = normalizeNumberText(text);
  const value = trimmed === '' ? Number.NaN : Number(trimmed);
  return validateVariableNumber(info, value);
}

/** Options for {@link missingVariables}. */
export interface MissingVariablesOptions {
  /**
   * Configured participants of an active run that may still connect and report their variable
   * catalog. References to these peers are not flagged while `state.status === 'ready'` and the
   * peer has not yet appeared in `state.peers`.
   */
  readonly pendingPeers?: ReadonlySet<string> | readonly string[];
}

const TERMINAL_PARTICIPANT_STATES = new Set<string>([
  'disabled',
  'ended',
  'killed',
  'failed',
  'not_started',
]);

/**
 * Returns configured participant names of an active run that may still connect to the Control
 * Server and publish their variable catalog.
 *
 * Excludes disabled, skipped, already-terminated participants, participants whose `control_link`
 * has definitively failed/refused (`none`, `not_offered`, `version_mismatch`, `no_hello`), and
 * described participants that declared zero variables and no control offer. Returns an empty set
 * once the run is no longer active or has a final result.
 */
export function pendingVariablePeers(
  session:
    | Pick<SessionView, 'state' | 'launcher' | 'result' | 'check' | 'participants'>
    | null
    | undefined,
): ReadonlySet<string> {
  if (!session || !isRunActive(session as SessionView) || session.result !== null) {
    return new Set();
  }
  const checkByName = new Map<string, CheckParticipant>();
  for (const participant of session.check?.participants ?? []) {
    if (participant.name) {
      checkByName.set(participant.name, participant);
    }
  }
  const partByName = new Map<string, ParticipantView>();
  for (const participant of session.participants) {
    if (participant.name) {
      partByName.set(participant.name, participant);
    }
  }
  const names = new Set<string>([...checkByName.keys(), ...partByName.keys()]);
  const pending = new Set<string>();
  for (const name of names) {
    const cp = checkByName.get(name);
    if (cp) {
      if (cp.enabled === false || cp.status === 'disabled' || cp.status === 'skipped') {
        continue;
      }
      if (
        cp.status === 'described' &&
        cp.variables !== null &&
        cp.variables.length === 0 &&
        cp.control === null
      ) {
        continue;
      }
    }
    const pv = partByName.get(name);
    if (pv) {
      if (pv.state !== null && TERMINAL_PARTICIPANT_STATES.has(pv.state)) {
        continue;
      }
      if (pv.controlLink !== null && pv.controlLink.state !== 'connected') {
        continue;
      }
    }
    pending.add(name);
  }
  return pending;
}

/**
 * Returns deduplicated `"Peer.name"` identifiers for any `refs` absent from an authoritative,
 * non-truncated run variable catalog (`status` is `'ready'` or `'ended'`).
 *
 * Returns `[]` while connecting, idle/off, failed, switching runs, or when the server omitted
 * peers/variables, and never treats a known variable with `availability === 'unknown'` as missing.
 * When `options.pendingPeers` is provided while `state.status === 'ready'`, configured peers that
 * have not yet appeared in `state.peers` are not flagged until they connect or leave the pending
 * set (while typos on already-connected peers and unconfigured peer names are still flagged).
 */
export function missingVariables(
  refs: readonly VariableRef[],
  state: Pick<VariablesState, 'status' | 'peers' | 'peers_omitted' | 'variables_omitted'>,
  options?: MissingVariablesOptions,
): string[] {
  if (refs.length === 0) return [];
  if (state.status !== 'ready' && state.status !== 'ended') return [];
  if (state.peers_omitted > 0 || state.variables_omitted > 0) return [];
  const byPeer = new Map<string, Set<string>>();
  for (const peer of state.peers) {
    let names = byPeer.get(peer.name);
    if (!names) {
      names = new Set<string>();
      byPeer.set(peer.name, names);
    }
    for (const variable of peer.variables) {
      names.add(variable.name);
    }
  }
  const pending =
    state.status === 'ready' && options?.pendingPeers
      ? options.pendingPeers instanceof Set
        ? options.pendingPeers
        : new Set(options.pendingPeers)
      : null;
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const knownPeer = byPeer.get(ref.peer);
    if (knownPeer) {
      if (knownPeer.has(ref.name)) continue;
    } else if (pending?.has(ref.peer)) {
      continue;
    }
    const full = `${ref.peer}.${ref.name}`;
    if (!seen.has(full)) {
      seen.add(full);
      missing.push(full);
    }
  }
  return missing;
}

/**
 * Compares editing-relevant schema fields (`type`, `min`, `max`, `step`, `writable`, `role`)
 * structurally so unrelated same-run `variables` broadcasts allocating fresh `VariableInfo` objects
 * are recognized as unchanged.
 */
export function sameEditableSchema(
  a: Pick<VariableInfo, 'type' | 'min' | 'max' | 'step' | 'writable' | 'role'> | undefined,
  b: Pick<VariableInfo, 'type' | 'min' | 'max' | 'step' | 'writable' | 'role'> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.type === b.type &&
    Object.is(a.min, b.min) &&
    Object.is(a.max, b.max) &&
    Object.is(a.step, b.step) &&
    a.writable === b.writable &&
    a.role === b.role
  );
}

/** Thumb fallback only while the live ECU sample predates the applied numeric write. */
export function appliedRangeValue(condition: ValueCondition, status: WriteStatus): number | null {
  return condition.kind === 'live' &&
    status.kind === 'applied' &&
    status.at_ms !== null &&
    Number.isFinite(status.at_ms) &&
    Number.isFinite(condition.reading.sampleMs) &&
    condition.reading.sampleMs < status.at_ms &&
    typeof status.value === 'number' &&
    Number.isFinite(status.value)
    ? status.value
    : null;
}
