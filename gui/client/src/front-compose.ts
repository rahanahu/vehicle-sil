// Pure functions that build the front door's values (front.ts) from a snapshot of the client's state. The owners of
// the facts are the launcher (`state`: what the run accepts, whether it is paused), the GUI server (`allowed`: start,
// stop, force) and the connection. Nothing here is a new rule: a reason the launcher or the server wrote is passed on
// as it is, and the client writes a reason only for what it owns (the connection, a request of its own that has not
// been answered, an operation the run cannot take because there is no run).
import type { ConnectionState } from './connection';
import type {
  AppInfo,
  LauncherAllowedItem,
  RunResult,
  ServerAllowed,
  ServerAllowedItem,
} from './protocol';
import type { RunTarget } from './session';
import { SessionView, isRunActive, launcherAnswer, runOutcome } from './session-state';
import type {
  Control,
  FrontClock,
  FrontControls,
  FrontResult,
  FrontStatus,
  Link,
  OperationName,
  Pacing,
  Reason,
  RunState,
} from './front-types';

/** Everything the composition reads. */
export interface Snapshot {
  connection: ConnectionState;
  /** How many times the socket closed before it opened. */
  failures: number;
  /** The socket was closed at least once since it last received a notification. */
  closedBefore: boolean;
  rejected: boolean;
  /** Why the versions differ (null if they match). */
  incompatible: string | null;
  /** The session copy matches the server. */
  ready: boolean;
  /** The last authenticated server instance (null until known). */
  instance?: string | null;
  session: SessionView | null;
  /** What the GUI server accepts (null until it says). */
  allowed: ServerAllowed | null;
  limits: AppInfo['limits'];
  /** Operations of this page whose request has not been answered yet. */
  busy: ReadonlySet<OperationName>;
  /** A stop of this page for the current run was confirmed by `POST api/stop-session`. */
  stopConfirmed?: boolean;
  /** Latest virtual time reported by a `values` frame of the active run. */
  valuesSimMs?: number | null;
  /** Run id that `valuesSimMs` belongs to. */
  valuesSession?: string | null;
}

// --- link, run, result ----------------------------------------------------------------------------

export function linkOf(s: Snapshot): Link {
  if (s.rejected) return 'rejected';
  if (s.incompatible !== null) return 'incompatible';
  if (s.connection === 'open') return s.ready ? 'online' : 'connecting';
  return s.connection === 'closed' || s.failures > 0 || s.closedBefore ? 'offline' : 'connecting';
}

const NOT_PACED: Pacing = 'not-paced';

/** Whether a start is on its way: this page's request, or another page's (the server says `starting`). */
function startOnItsWay(s: Snapshot): boolean {
  return s.busy.has('start') || s.allowed?.start.reason === 'starting';
}

export function runOf(s: Snapshot): RunState {
  const session = s.session;
  const starting = startOnItsWay(s);
  if (!session) return starting ? 'starting' : 'none';
  const outcome = runOutcome(session);
  if (outcome === 'crashed') return starting ? 'starting' : 'crashed';
  if (outcome === 'ended' || outcome === 'finishing') return starting ? 'starting' : 'ended';
  const state = session.launcherState;
  if (
    outcome === 'stopping' ||
    outcome === 'forcing' ||
    s.stopConfirmed ||
    (state?.stop?.requests ?? 0) > 0
  )
    return 'stopping';
  const phase = state?.phase || session.phase;
  const paused = state?.paused ?? null;
  switch (phase) {
    case null:
    case 'checking':
    case 'starting':
      return 'starting';
    case 'waiting':
      return state?.holding === true ? 'paused' : 'waiting';
    case 'stopping':
      return 'stopping';
    case 'ended':
      // The launcher writes the ended phase before the result: until the result is in, the run is ending
      return 'stopping';
    default:
      return paused === true ? 'paused' : 'running';
  }
}

/**
 * The launcher's result as the screens get it: why the run ended, the scenario's verdict, whether it is a success and
 * the sentence to show, all as the launcher wrote them (no rule of its own here).
 */
function resultOf(result: RunResult): FrontResult {
  return {
    end: result.end,
    scenario: result.scenario?.status ?? null,
    ok: result.ok,
    // A result whose sentence could not be read (or that the server shrank) still says something
    message: result.message || `the run ended with the result ${result.result || 'unknown'}`,
  };
}

export function resultFor(s: Snapshot, run: RunState): FrontResult | null {
  const session = s.session;
  if (!session) return null;
  if (run === 'crashed') {
    const how = session.launcher.signal
      ? `signal ${session.launcher.signal}`
      : session.launcher.exitCode !== null
        ? `exit code ${session.launcher.exitCode}`
        : 'no exit code';
    return {
      end: 'crashed',
      scenario: null,
      ok: false,
      message: `the launcher ended without a result (${how}): start again`,
    };
  }
  return run === 'ended' && session.result ? resultOf(session.result) : null;
}

export function runIdFor(s: Snapshot): string | null {
  const session = s.session;
  if (!session) return null;
  const outcome = runOutcome(session);
  if (
    (outcome === 'crashed' || outcome === 'ended' || outcome === 'finishing') &&
    startOnItsWay(s)
  ) {
    return null;
  }
  return session.id;
}

export function targetFor(s: Snapshot): RunTarget | null {
  const session = s.session;
  const instance = s.instance ?? null;
  if (!session || !instance) return null;
  const outcome = runOutcome(session);
  if (
    (outcome === 'crashed' || outcome === 'ended' || outcome === 'finishing') &&
    startOnItsWay(s)
  ) {
    return null;
  }
  return { instance, run_id: session.id };
}

export function statusOf(s: Snapshot, initialFile: string | null): Omit<FrontStatus, 'problem'> {
  const run = runOf(s);
  return {
    link: linkOf(s),
    run,
    run_id: runIdFor(s),
    target: targetFor(s),
    file: s.session?.file ?? initialFile,
    result: resultFor(s, run),
  };
}

/**
 * Where virtual time is, as far as the session copy knows: the last time event, or the time the launcher's state says
 * it stands still at (`paused_at_ms`), whichever is later. The state can be ahead of the time events: the launcher
 * writes the time event of a standstill at its next look.
 */
export function simMsOf(session: SessionView | null): number | null {
  if (!session) return null;
  const sim = session.time?.simMs ?? null;
  const state = session.launcherState;
  const stands = state?.paused === true ? state.paused_at_ms : null;
  if (stands === null || stands === undefined) return sim;
  return sim === null ? stands : Math.max(sim, stands);
}

/**
 * Where the launcher's latest state says the run stands still (`paused_at_ms`), or null: not paused, or paused but not
 * yet standing at a time (a run_until to a time already passed, at the maximum speed, until the next step). A time event
 * is not used: the last one can be from before the run stood still.
 */
export function standsAt(session: SessionView | null): number | null {
  const state = session?.launcherState;
  return state?.paused === true ? (state.paused_at_ms ?? null) : null;
}

/**
 * Whether a step or a run_until that the launcher accepted has not been seen to arrive. It has arrived when the latest
 * state says the run stands still at or after the `at_ms` of its command event (standsAt). Another command after it (a
 * pause, a resume) ends the question (it is then the last command), and so does the end of the run.
 */
export function onItsWay(session: SessionView | null): boolean {
  const last = session?.lastCommand;
  if (!isRunActive(session) || !last || !last.accepted || last.atMs === null) return false;
  if (last.name !== 'step' && last.name !== 'run_until') return false;
  const state = session?.launcherState;
  if (!state || state.paused !== true) return true;
  if (state.holding === true) return true;
  if (last.timeEpoch !== undefined && state.time_epoch !== undefined) {
    if (state.time_epoch < last.timeEpoch) return true;
    if (state.time_epoch > last.timeEpoch) return false;
  }
  if (state.paused_at_ns !== undefined && state.paused_at_ns !== null) {
    const scaled = Math.round(last.atMs * 1_000_000);
    if (!Number.isFinite(scaled)) {
      return scaled > 0;
    }
    return state.paused_at_ns < BigInt(scaled);
  }
  const stands = standsAt(session);
  return !(stands !== null && stands >= last.atMs);
}

// --- clock ----------------------------------------------------------------------------------------

export function clockOf(s: Snapshot): FrontClock {
  const session = s.session;
  const state = session?.launcherState ?? null;
  const time = session?.time ?? null;
  const live = isRunActive(session);
  const observing = live && session?.result === null && linkOf(s) === 'online';
  const pacing = state?.pacing;
  let simMs = simMsOf(session ?? null);
  if (
    session !== null &&
    live &&
    session.result === null &&
    s.valuesSession === session.id &&
    s.valuesSimMs != null
  ) {
    simMs = simMs === null ? s.valuesSimMs : Math.max(simMs, s.valuesSimMs);
  }
  const speed = observing ? (state?.speed ?? null) : null;
  return {
    sim_ms: simMs,
    speed,
    // The last time event may be from before the pause: nothing moves while it stands still
    actual_speed:
      speed !== null && state?.phase === 'running' && state.paused === false
        ? (time?.actualSpeed ?? null)
        : null,
    pacing: !live
      ? NOT_PACED
      : pacing === 'late'
        ? 'late'
        : pacing === 'on-time'
          ? 'on-time'
          : NOT_PACED,
  };
}

// --- controls -------------------------------------------------------------------------------------

const reason = (code: string, message: string): Reason => ({ code, message });

function control(ok: boolean, why: Reason | null = null, caution: Reason | null = null): Control {
  return { ok, reason: ok ? null : why, caution };
}

/** Why the connection stops an operation (null if it does not). Owned by the client. */
function linkReason(link: Link, s: Snapshot): Reason | null {
  switch (link) {
    case 'online':
      return null;
    case 'rejected':
      return reason(
        'rejected',
        'the server refused the token: open the new URL printed by the server (ending with #token=...) in a new tab, or paste it into the address bar and reload',
      );
    case 'incompatible':
      return reason(
        'incompatible',
        s.incompatible ?? 'the server speaks another version of the GUI protocol',
      );
    case 'offline':
      return reason(
        'offline',
        'the connection to the GUI server is down: the client connects again by itself, then try again',
      );
    default:
      return reason(
        'connecting',
        'the client is still connecting to the GUI server: try again in a moment',
      );
  }
}

const busyReason = (name: string) =>
  reason('busy', `the previous ${name} has not been answered yet: wait for it`);

/** An entry of the GUI server's `allowed`, passed on (with its caution, if it has one). */
function fromServer(
  item: ServerAllowedItem,
  fallback: string,
  caution: Reason | null = null,
): Control {
  return item.ok
    ? control(true, null, caution)
    : control(false, reason(item.reason ?? 'refused', item.message ?? fallback));
}

function numberOf(item: LauncherAllowedItem | undefined, key: string): number | null {
  const value = item?.raw?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function stopPoint(state: SessionView['launcherState'], op: 'step' | 'run_until') {
  if (!state || state.paused !== true) {
    return {
      reason: reason(
        'not-paused',
        `${op} requires the simulation to be paused at a confirmed stop point`,
      ),
    };
  }
  if (typeof state.paused_at_ns !== 'bigint') {
    return {
      reason: reason(
        'not-paused',
        `cannot ${op}: the paused stop point (paused_at_ns) is undetermined`,
      ),
    };
  }
  if (typeof state.time_epoch !== 'number' || !Number.isSafeInteger(state.time_epoch)) {
    return {
      reason: reason(
        'unsupported',
        `cannot ${op}: launcher state does not report a valid time_epoch`,
      ),
    };
  }
  return {
    reason: null,
    fromNs: state.paused_at_ns,
    epoch: state.time_epoch,
    initial: state.holding === true,
  };
}

export function controlsOf(s: Snapshot, run: RunState): FrontControls {
  return composeControls(s, run).controls;
}

/** Whether the launcher takes a write now (`state.allowed.write` with the connection and the run). */
export function writeOf(s: Snapshot, run: RunState): Control {
  return composeControls(s, run).write;
}

function composeControls(s: Snapshot, run: RunState): { controls: FrontControls; write: Control } {
  const link = linkOf(s);
  const down = linkReason(link, s);
  const session = s.session;
  const live = isRunActive(session) && run !== 'ended' && run !== 'crashed';
  const state = session?.launcherState ?? null;
  const stopsAsked = Math.max(
    session?.stopRequests ?? 0,
    state?.stop?.requests ?? 0,
    s.stopConfirmed ? 1 : 0,
  );

  // start: the GUI server owns it. The client adds the connection and its own request on its way.
  let start: Control;
  if (link === 'rejected' || link === 'incompatible') start = control(false, down);
  else if (s.busy.has('start')) start = control(false, busyReason('start'));
  else if (down) start = control(false, down);
  else if (run === 'stopping')
    start = control(
      false,
      reason('stopping', 'a run is stopping: wait until it finishes before starting another'),
    );
  else if (s.allowed) start = fromServer(s.allowed.start, 'the server does not start a run now');
  else
    start = live
      ? control(
          false,
          reason('already-running', 'a run is going: stop it before you start another'),
        )
      : control(true);

  // stop: whatever the connection says, as long as an observable controllable target is known
  // (never future-reserve a targetless stop while a start has not yet been observed by SessionFeed)
  const serverStop = s.allowed?.stop;
  const serverForce = s.allowed?.force;
  const startingWithoutSession =
    (s.busy.has('start') || s.allowed?.start.reason === 'starting') && !live;
  const stoppable = live || serverStop?.ok === true || serverForce?.ok === true;
  let stop: Control;
  if (link === 'rejected') stop = control(false, down);
  else if (startingWithoutSession)
    stop = control(false, reason('starting', 'wait until the new run can be identified'));
  else if (s.busy.has('stop')) stop = control(false, busyReason('stop'));
  else if (serverStop && !serverStop.ok && serverStop.reason !== 'not-running')
    stop = fromServer(serverStop, 'the server does not stop the run now');
  else if (!stoppable)
    stop = control(false, reason('not-running', 'no run is going: there is nothing to stop'));
  else if (stopsAsked > 0)
    stop = control(
      false,
      reason('already-stopping', 'a stop has been asked for: wait, or force the stop'),
    );
  else stop = control(true);

  // force_stop: also the server's, and only after a first stop (it is the second step)
  let force: Control;
  if (link === 'rejected') force = control(false, down);
  else if (startingWithoutSession)
    force = control(false, reason('starting', 'wait until the new run can be identified'));
  else if (s.busy.has('force_stop')) force = control(false, busyReason('force stop'));
  else if (serverForce && !serverForce.ok && serverForce.reason !== 'not-running')
    force = fromServer(serverForce, 'the server does not force a stop now');
  else if (!stoppable)
    force = control(false, reason('not-running', 'no run is going: there is nothing to stop'));
  else if (stopsAsked === 0 && !s.busy.has('stop'))
    force = control(
      false,
      reason('not-stopping', 'ask for a stop first: force the stop only if it does not end'),
    );
  else force = control(true);

  // Time operations: the launcher owns them (`state.allowed`); the client adds the connection, its own request on its
  // way, and (for pause and resume) whether it would change anything
  const timeControl = (
    name: 'pause' | 'resume' | 'step' | 'speed' | 'run_until' | 'write',
    label: string,
  ): Control => {
    if (link === 'rejected' || link === 'incompatible') return control(false, down);
    if (name !== 'write' && s.busy.has(name)) return control(false, busyReason(label));
    if (down) return control(false, down);
    if (!live) return control(false, reason('not-running', 'no run is going: start one first'));
    const said = launcherAnswer(state, name);
    return control(said.reason === null, said.reason, said.caution);
  };

  const withReason = (base: Control, code: string, message: string): Control =>
    base.ok ? control(false, reason(code, message), base.caution) : base;
  // While a step or a run_until is on its way, neither pause nor resume claims to change nothing: the launcher's state
  // says "not paused" until its next look after the arrival, and the state from before the command may still be the
  // latest. The launcher's own answer (`allowed`) stands meanwhile.
  const paused = state && !onItsWay(session) ? state.paused : null;

  const pauseBase = timeControl('pause', 'pause');
  const pause =
    paused === true
      ? withReason(pauseBase, 'paused', 'the simulation is already paused')
      : pauseBase;
  const resumeBase = timeControl('resume', 'resume');
  const resume =
    paused === false
      ? withReason(resumeBase, 'not-paused', 'the simulation is not paused')
      : resumeBase;

  const stepItem = state?.allowed['step'];
  const speedItem = state?.allowed['speed'];
  const speedMin = numberOf(speedItem, 'min') ?? s.limits.speed_min;
  const speedMax = numberOf(speedItem, 'max') ?? s.limits.speed_max;
  const untilBase = timeControl('run_until', 'run until');
  const why = untilBase.ok ? stopPoint(state, 'run_until').reason : null;
  const runUntil = why ? control(false, why, untilBase.caution) : untilBase;

  // save: the GUI server owns it (`allowed.save`); the client adds the connection. Before the server's first `allowed`:
  // open, as start is (the server refuses what it does not save)
  let save: Control;
  if (down) save = control(false, down);
  else if (s.allowed)
    save = fromServer(s.allowed.save, 'the server does not save now', s.allowed.save.caution);
  else save = control(true);

  const write = timeControl('write', 'write');
  const controls: FrontControls = {
    start,
    stop,
    force_stop: force,
    pause,
    resume,
    step: {
      ...timeControl('step', 'step'),
      min_ms: numberOf(stepItem, 'min_ms') ?? 1,
      max_ms: numberOf(stepItem, 'max_ms') ?? s.limits.step_ms_max,
    },
    run_until: runUntil,
    speed: {
      ...timeControl('speed', 'speed change'),
      min: speedMin,
      max: speedMax,
      // The launcher's promise (docs/simulation-events.md, `allowed`): "max" is accepted unless min equals max
      fastest: speedMin !== speedMax,
    },
    write,
    save,
  };
  return { controls, write };
}

// --- the problem ----------------------------------------------------------------------------------

/** What `status.problem` chooses from besides the connection. */
export interface Candidate {
  /** Later is newer. */
  stamp: number;
  problem: Reason;
}

/** The connection's problem, if it has one (it beats every other). */
export function linkProblem(s: Snapshot): Reason | null {
  const link = linkOf(s);
  return link === 'rejected' || link === 'incompatible' || link === 'offline'
    ? linkReason(link, s)
    : null;
}

/** The newest of the candidates (null if none). */
export function newest(candidates: readonly Candidate[]): Reason | null {
  let best: Candidate | null = null;
  for (const c of candidates) if (!best || c.stamp > best.stamp) best = c;
  return best?.problem ?? null;
}

/** Structural equality of plain data (what the front's values are made of). */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(
    (key) =>
      Object.hasOwn(b, key) &&
      sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}
