/**
 * Session summary and session/run HTTP envelope shapes and readers.
 */

import {
  Fields,
  Open,
  ProtocolError,
  Reader,
  Unreadable,
  boolean,
  field,
  integer,
  items,
  lenient,
  nullable,
  number,
  object,
  optional,
  record,
  soft,
  string,
} from './read';
import {
  CONTROL_SUMMARY_KEY,
  CheckResult,
  CheckScenarioParam,
  ControlLink,
  Finding,
  ParticipantState,
  Phase,
  RunResult,
  ScenarioParamValue,
  ScenarioStatus,
  ScenarioStep,
  Speed,
  SummaryCommand,
  SummaryState,
  TimeReport,
  readCheckResult,
  readCheckScenarioParam,
  readCommandFields,
  readControlLink,
  readFinding,
  readParamScalar,
  readRunResult,
  readScenarioStep,
  readSpeed,
  readStateFields,
  readTimeFields,
} from './launcher';
import {
  AfterScenario,
  RuntimeStatus,
  ServerAllowed,
  ServerProblem,
  nonEmptyString,
  nonNegativeInteger,
  partlyRecord,
  readRuntimeStatus,
  readServerAllowed,
  readServerProblem,
} from './server-common';
import { readConnectSelection, type ConnectSelection } from './connect';

/**
 * A participant in the session summary (the participant events laid over each other per name; fields not received yet
 * are null).
 */
export interface SummaryParticipant {
  name: string;
  state: ParticipantState | null;
  pid: number | null;
  exit_code: number | null;
  signal: string | null;
  /** reason of the failed event (why it was counted as failed; kept even if ended arrives later). */
  reason: string | null;
  /** The reason of not_started, or the text of the failed finding. */
  message: string | null;
  /** Names of fields too large to put in the summary (cleared once a later event delivers the field). */
  omitted_fields: string[];
  /** The launcher asked it to stop (a stop_requested event arrived; kept in later states). */
  stop_requested: boolean;
  /** command_line of the manual event (the command that starts it, as one line). null if none. */
  command_line: string | null;
  /** working_directory of the manual event. null if none. */
  working_directory: string | null;
  /** environment of the manual event (environment variables to set when starting it). null if none. */
  environment: Record<string, string> | null;
  /** State of the connection to the ECU's variables (the launcher's control_link event). null until it arrives. */
  control_link: ControlLink | null;
}

const readSummaryParticipant = (
  value: unknown,
  path: string,
  u: Unreadable,
): SummaryParticipant => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', string),
    state: field(f, path, 'state', soft(nullable(string), null, u)),
    pid: field(f, path, 'pid', soft(nullable(integer), null, u)),
    exit_code: field(f, path, 'exit_code', soft(nullable(integer), null, u)),
    signal: field(f, path, 'signal', soft(nullable(string), null, u)),
    reason: field(f, path, 'reason', soft(nullable(string), null, u)),
    message: field(f, path, 'message', soft(nullable(string), null, u)),
    omitted_fields: field(f, path, 'omitted_fields', soft(items(string, u), [], u)),
    stop_requested: field(f, path, 'stop_requested', soft(boolean, false, u)),
    command_line: field(f, path, 'command_line', soft(nullable(string), null, u)),
    working_directory: field(f, path, 'working_directory', soft(nullable(string), null, u)),
    environment: field(f, path, 'environment', soft(nullable(record(string)), null, u)),
    control_link: field(
      f,
      path,
      CONTROL_SUMMARY_KEY,
      soft(
        nullable((v, p) => readControlLink(v, p, u)),
        null,
        u,
      ),
    ),
  };
};

export type LauncherMode = Open<'cold' | 'hot'>;

/** launcher of the summary: whether the launcher process is running and, if it ended, how. */
export interface SummaryLauncher {
  /**
   * Whether the run is still active on its launcher (false once ended, even when a persistent launcher stays alive).
   */
  running: boolean;
  /** Persistent `'hot'` or per-run `'cold'`. */
  mode: LauncherMode;
  /** Whether the underlying launcher process itself is still alive. */
  process_alive: boolean;
  exit_code: number | null;
  /** Number of the signal that ended it (POSIX only). */
  signal: number | null;
  /**
   * Running but has written nothing for longer than this many seconds (no heartbeat either; it may be stuck). null if
   * not.
   */
  silent_s: number | null;
}

const readSummaryLauncher: Reader<SummaryLauncher> = (value, path) => {
  const f = object(value, path);
  return {
    running: field(f, path, 'running', boolean),
    mode: field(f, path, 'mode', string),
    process_alive: field(f, path, 'process_alive', boolean),
    exit_code: field(f, path, 'exit_code', nullable(integer)),
    signal: field(f, path, 'signal', nullable(integer)),
    silent_s: field(f, path, 'silent_s', nullable(integer)),
  };
};

/**
 * The stop the server requested from the launcher. none: not requested; requested: stop in order; forced: stop without
 * waiting.
 */
export type StopRequest = Open<'none' | 'requested' | 'forced'>;

/** Per source, the number of lines the server holds and has dropped. */
export interface LogCounts {
  kept: number;
  dropped: number;
}

const readLogCounts: Reader<LogCounts> = (value, path) => {
  const f = object(value, path);
  return { kept: field(f, path, 'kept', integer), dropped: field(f, path, 'dropped', integer) };
};

/** Live CAN capture state reported in the session summary and `can_status` notifications. */
export type CanState = Open<'off' | 'waiting' | 'recording' | 'ended'>;

/** Dropped CAN frame counts for one network. */
export interface CanNetworkDrops {
  total: number;
  queue: number;
  stream: number;
  untimed: number;
  buffer: number;
}

/** Aggregated dropped CAN frame counts across all networks. */
export interface CanDropCounts {
  total: number;
  queue: number;
  stream: number;
  untimed: number;
  buffer: number;
  by_network: Record<string, CanNetworkDrops>;
}

/** Summary of live CAN trace capture for a session (`session.can` and `can_status`). */
export interface CanSummary {
  state: CanState;
  reason: string | null;
  networks: string[];
  total_frames: number;
  kept_frames: number;
  oldest_seq: number | null;
  latest_seq: number;
  /** True when the launcher reported a C++ `CanRingLog` budget on `can_status` (WS tail drops are not history loss). */
  ring_log_backed?: boolean;
  dropped: CanDropCounts;
}

const readCanNetworkDrops = (value: unknown, path: string, u?: Unreadable): CanNetworkDrops => {
  const f = object(value, path);
  return {
    total: field(f, path, 'total', soft(nonNegativeInteger, 0, u)),
    queue: field(f, path, 'queue', soft(nonNegativeInteger, 0, u)),
    stream: field(f, path, 'stream', soft(nonNegativeInteger, 0, u)),
    untimed: field(f, path, 'untimed', soft(nonNegativeInteger, 0, u)),
    buffer: field(f, path, 'buffer', soft(nonNegativeInteger, 0, u)),
  };
};

export const readCanDropCounts = (value: unknown, path: string, u?: Unreadable): CanDropCounts => {
  const f = object(value, path);
  return {
    total: field(f, path, 'total', soft(nonNegativeInteger, 0, u)),
    queue: field(f, path, 'queue', soft(nonNegativeInteger, 0, u)),
    stream: field(f, path, 'stream', soft(nonNegativeInteger, 0, u)),
    untimed: field(f, path, 'untimed', soft(nonNegativeInteger, 0, u)),
    buffer: field(f, path, 'buffer', soft(nonNegativeInteger, 0, u)),
    by_network: field(
      f,
      path,
      'by_network',
      soft(
        partlyRecord((v, p) => readCanNetworkDrops(v, p, u), u),
        {},
        u,
      ),
    ),
  };
};

export const readCanSummary = (value: unknown, path: string, u?: Unreadable): CanSummary => {
  const f = object(value, path);
  return {
    state: field(f, path, 'state', lenient(string, 'off', u)),
    reason: field(f, path, 'reason', soft(nullable(string), null, u)),
    networks: field(f, path, 'networks', soft(items(string, u), [], u)),
    total_frames: field(f, path, 'total_frames', soft(nonNegativeInteger, 0, u)),
    kept_frames: field(f, path, 'kept_frames', soft(nonNegativeInteger, 0, u)),
    oldest_seq: field(f, path, 'oldest_seq', soft(nullable(nonNegativeInteger), null, u)),
    latest_seq: field(f, path, 'latest_seq', soft(nonNegativeInteger, 0, u)),
    ring_log_backed: field(f, path, 'ring_log_backed', soft(boolean, false, u)),
    dropped: field(f, path, 'dropped', (v, p) => readCanDropCounts(v, p, u)),
  };
};

/** Standalone external CAN monitor lifecycle state. */
export type CanMonitorState = Open<'connecting' | 'recording' | 'ended' | 'failed'>;

/** Metadata for one standalone external CAN monitor attachment (`hello.can_monitor` / `can_status.monitor`). */
export interface CanMonitorMeta {
  id: string;
  registry_uri: string;
  networks: string[];
  participant_name: string | null;
  state: CanMonitorState;
  error: string | null;
}

/** Full summary of a standalone external CAN monitor (metadata + bounded `CanSummary`). */
export interface CanMonitorSummary extends CanMonitorMeta {
  can: CanSummary;
}

export const readCanMonitorMeta = (
  value: unknown,
  path: string,
  u?: Unreadable,
): CanMonitorMeta => {
  const f = object(value, path);
  return {
    id: field(f, path, 'id', nonEmptyString),
    registry_uri: field(f, path, 'registry_uri', nonEmptyString),
    networks: field(f, path, 'networks', soft(items(string, u), [], u)),
    participant_name: field(f, path, 'participant_name', soft(nullable(string), null, u)),
    state: field(f, path, 'state', lenient(string, 'ended', u)),
    error: field(f, path, 'error', soft(nullable(string), null, u)),
  };
};

export const readCanMonitorSummary = (
  value: unknown,
  path: string,
  u?: Unreadable,
): CanMonitorSummary => {
  const f = object(value, path);
  return {
    ...readCanMonitorMeta(f, path, u),
    can: field(f, path, 'can', (v, p) => readCanSummary(v, p, u)),
  };
};

/**
 * Root-relative intent of a started run (`session.intent`). Suitable for passing directly to
 * `front.run.start(session.intent, { file: session.file })` to re-run with the same choices.
 */
export interface SessionIntent {
  disable?: string[];
  enable?: string[];
  manual?: string[];
  scenario?: string;
  case?: string;
  after_scenario?: AfterScenario;
  record?: string[];
  record_after_fail_ms?: number;
  record_events?: boolean;
  record_can?: boolean;
  can_max_bytes?: number;
  variant?: string;
  params?: Record<string, ScenarioParamValue>;
  speed?: number | 'max';
  start_paused?: boolean;
  stop_at_ms?: number;
  late_tolerance_ms?: number;
  strict?: boolean;
  connect?: Record<string, ConnectSelection>;
  time_policy?: Open<'realtime' | 'free'>;
}

const readAfterScenario: Reader<AfterScenario> = (value, path) => {
  if (value === 'stop' || value === 'pause') return value;
  throw new ProtocolError(path, '"stop" or "pause"');
};

const readIntentSpeed: Reader<number | 'max'> = (value, path) => {
  if (value === 'max') return 'max';
  return number(value, path);
};

const readSessionIntent = (value: unknown, path: string, u: Unreadable): SessionIntent => {
  const f = object(value, path);
  const out: SessionIntent = {};
  const listField = (key: 'disable' | 'enable' | 'manual' | 'record') => {
    if (f[key] !== undefined) {
      const read = field(f, path, key, soft(items(string, u), undefined, u));
      if (read !== undefined) out[key] = read;
    }
  };
  listField('disable');
  listField('enable');
  listField('manual');
  listField('record');
  const strField = (key: 'scenario' | 'case' | 'variant' | 'time_policy') => {
    if (f[key] !== undefined) {
      const read = field(f, path, key, soft(nonEmptyString, undefined, u));
      if (read !== undefined) out[key] = read;
    }
  };
  strField('scenario');
  strField('case');
  strField('variant');
  strField('time_policy');
  if (f['after_scenario'] !== undefined) {
    const read = field(f, path, 'after_scenario', soft(readAfterScenario, undefined, u));
    if (read !== undefined) out.after_scenario = read;
  }
  if (f['params'] !== undefined) {
    const read = field(f, path, 'params', soft(partlyRecord(readParamScalar, u), undefined, u));
    if (read !== undefined) out.params = read;
  }
  if (f['connect'] !== undefined) {
    const read = field(f, path, 'connect', soft(partlyRecord(readConnectSelection, u), undefined, u));
    if (read !== undefined) out.connect = read;
  }
  if (f['speed'] !== undefined) {
    const read = field(f, path, 'speed', soft(readIntentSpeed, undefined, u));
    if (read !== undefined) out.speed = read;
  }
  if (f['start_paused'] !== undefined) {
    const read = field(f, path, 'start_paused', soft(boolean, undefined, u));
    if (read !== undefined) out.start_paused = read;
  }
  if (f['strict'] !== undefined) {
    const read = field(f, path, 'strict', soft(boolean, undefined, u));
    if (read !== undefined) out.strict = read;
  }
  if (f['stop_at_ms'] !== undefined) {
    const read = field(f, path, 'stop_at_ms', soft(integer, undefined, u));
    if (read !== undefined) out.stop_at_ms = read;
  }
  if (f['late_tolerance_ms'] !== undefined) {
    const read = field(f, path, 'late_tolerance_ms', soft(integer, undefined, u));
    if (read !== undefined) out.late_tolerance_ms = read;
  }
  if (f['record_after_fail_ms'] !== undefined) {
    const read = field(f, path, 'record_after_fail_ms', soft(integer, undefined, u));
    if (read !== undefined) out.record_after_fail_ms = read;
  }
  if (f['record_events'] !== undefined) {
    const read = field(f, path, 'record_events', soft(boolean, undefined, u));
    if (read !== undefined) out.record_events = read;
  }
  if (f['record_can'] !== undefined) {
    const read = field(f, path, 'record_can', soft(boolean, undefined, u));
    if (read !== undefined) out.record_can = read;
  }
  if (f['can_max_bytes'] !== undefined) {
    const read = field(f, path, 'can_max_bytes', soft(integer, undefined, u));
    if (read !== undefined) out.can_max_bytes = read;
  }
  return out;
};

/** The last time event as kept in the session summary, including any fields omitted for size. */
export type SummaryTime = TimeReport & { omitted_fields: string[] };

/**
 * Summary of a server session (one run of the launcher). The screen rebuilds its state from it (the summary is
 * authoritative).
 */
export interface SessionSummary {
  id: string;
  /** Baseline launcher t_ms at run start (0 on cold runs). */
  run_t0_ms?: number | null;
  /** Path relative to root. */
  file: string;
  /** Speed requested at the start (null means no speed was requested). The current speed is `speed` of launcher_state. */
  speed: Speed;
  /** State as the server sees it. `ended` means the launcher has exited and its output has been read to the end. */
  state: Open<'running' | 'ended'>;
  launcher: SummaryLauncher;
  stop: StopRequest;
  phase: Phase | null;
  last_seq: number | null;
  /** t_ms of the last event received. */
  last_t_ms: number | null;
  /** The last time event (virtual time, actual speed, lateness figures, and omitted fields; whether it is paused, where, and the speed set are in launcher_state). null until it arrives. */
  time: SummaryTime | null;
  /** The last command event (whether it was accepted, and why not). null until it arrives. */
  last_command: SummaryCommand | null;
  /**
   * The last state event of the launcher (what it accepts now); only the last is kept. null until it arrives. The
   * parsers always set it; it may be absent in a summary built by hand.
   */
  launcher_state?: SummaryState | null;
  /** What this server accepts now (start, stop, force, save). */
  allowed: ServerAllowed;
  /**
   * The check result of this run (the check event). null until it arrives.
   */
  check: CheckResult | null;
  /** The checked stop time when the full check was too large to keep. */
  stop_at_ms?: number | null;
  participants: SummaryParticipant[];
  findings: Finding[];
  result: RunResult | null;
  /** Per source, the number of lines the server holds and has dropped. */
  log: Record<string, LogCounts>;
  problems: ServerProblem[];
  problems_omitted: number;
  /** Progress of the scenario run (`scenario` of `api/run`). null for a run without a scenario. */
  scenario: SummaryScenario | null;
  /**
   * Top-level URL where the server serves the run's timeline file (`api/timeline/<session id>`, relative to the
   * server's URL; needs the token), set for both scenario runs and manual runs with recorded signals once the run ends
   * with one; else null.
   */
  timeline_url: string | null;
  /** Root-relative run intent suitable for re-running this session. */
  intent: SessionIntent;
  /** Live CAN trace capture summary (`can` of the summary). Absent only in hand-built test summaries. */
  can?: CanSummary;
  /**
   * Names of the parts that could not be read (`result.participants`, `findings.code` and so on; set by the screen,
   * not a server field). The missing fields of a result shrunk to fit the limits go here too.
   */
  unreadable: string[];
}

/**
 * `scenario` of the summary: what the server put together from the check, the `scenario_step` events and the result.
 */
export interface SummaryScenario {
  /** The scenario file (relative to root). */
  file: string;
  name: string | null;
  /** Selected case name, or null when none was selected. */
  case?: string | null;
  /** Resolved parameters of the scenario, if any. */
  params?: CheckScenarioParam[];
  /** Number of steps (from the check result; null until then). */
  step_count: number | null;
  /** Steps received (in index order). After the result, every step (not_run included). */
  steps: ScenarioStep[];
  /** Number of steps beyond the limit that were not kept. */
  steps_omitted: number;
  /** status of the result (null until there is a result). */
  status: ScenarioStatus | null;
  over_at_ms: number | null;
  /** Whether the scenario passed and handed over to manual control. */
  handed_over?: boolean;
}

const readSummaryScenario = (value: unknown, path: string, u: Unreadable): SummaryScenario => {
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    name: field(f, path, 'name', soft(nullable(string), null, u)),
    ...(f['case'] === undefined
      ? {}
      : { case: field(f, path, 'case', soft(nullable(string), null, u)) }),
    ...(f['params'] === undefined
      ? {}
      : {
          params: field(
            f,
            path,
            'params',
            soft(
              items((v, p) => readCheckScenarioParam(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    step_count: field(f, path, 'step_count', soft(nullable(integer), null, u)),
    steps: field(
      f,
      path,
      'steps',
      items((v, p) => readScenarioStep(v, p, u), u),
    ),
    steps_omitted: field(f, path, 'steps_omitted', soft(integer, 0, u)),
    status: field(f, path, 'status', soft(nullable(string), null, u)),
    over_at_ms: field(f, path, 'over_at_ms', soft(nullable(number), null, u)),
    ...(f['handed_over'] === undefined
      ? {}
      : { handed_over: field(f, path, 'handed_over', soft(boolean, false, u)) }),
  };
};

/**
 * Reads a session summary part by part. Throws if the core (id, state, launcher, stop, allowed, intent, timeline_url)
 * cannot be read. Any other part that cannot be read gets its default value (null, empty) and its name goes into
 * unreadable.
 */
export const readSessionSummary: Reader<SessionSummary> = (value, path) => {
  const f = object(value, path);
  const u = new Unreadable(path);
  const time = field(f, path, 'time', soft(nullable(object), null, u));
  const timePath = `${path}.time`;
  const stopAt = field(f, path, 'stop_at_ms', soft(nullable(integer), undefined, u));
  const summary: Omit<SessionSummary, 'unreadable'> = {
    id: field(f, path, 'id', nonEmptyString),
    ...(f['run_t0_ms'] === undefined
      ? {}
      : { run_t0_ms: field(f, path, 'run_t0_ms', soft(nullable(number), null, u)) }),
    state: field(f, path, 'state', string),
    launcher: field(f, path, 'launcher', readSummaryLauncher),
    stop: field(f, path, 'stop', string),
    file: field(f, path, 'file', lenient(string, '', u)),
    speed: field(f, path, 'speed', lenient(readSpeed, null, u)),
    phase: field(f, path, 'phase', soft(nullable(string), null, u)),
    last_seq: field(f, path, 'last_seq', soft(nullable(integer), null, u)),
    last_t_ms: field(f, path, 'last_t_ms', soft(nullable(number), null, u)),
    time: time
      ? lenient(
          (v, p): SummaryTime => {
            const t = object(v, p);
            return {
              ...readTimeFields(t, p, u),
              omitted_fields: field(t, p, 'omitted_fields', soft(items(string, u), [], u)),
            };
          },
          null,
          u,
        )(time, timePath)
      : null,
    last_command: field(
      f,
      path,
      'last_command',
      soft(
        nullable((v, p): SummaryCommand => {
          const c = object(v, p);
          return {
            ...readCommandFields(c, p, u),
            seq: field(c, p, 'seq', integer),
          };
        }),
        null,
        u,
      ),
    ),
    launcher_state: field(
      f,
      path,
      'launcher_state',
      soft(
        nullable((v, p): SummaryState => {
          const s = object(v, p);
          return {
            ...readStateFields(s, p, u),
            seq: field(s, p, 'seq', soft(nullable(integer), null, u)),
          };
        }),
        null,
        u,
      ),
    ),
    allowed: field(f, path, 'allowed', readServerAllowed),
    ...(stopAt === undefined ? {} : { stop_at_ms: stopAt }),
    check: field(
      f,
      path,
      'check',
      soft(
        nullable((v, p) => readCheckResult(v, p, u)),
        null,
        u,
      ),
    ),
    participants: field(
      f,
      path,
      'participants',
      items((v, p) => readSummaryParticipant(v, p, u), u),
    ),
    findings: field(
      f,
      path,
      'findings',
      items((v, p) => readFinding(v, p, u), u),
    ),
    result: field(
      f,
      path,
      'result',
      soft(
        nullable((v, p) => readRunResult(v, p, u)),
        null,
        u,
      ),
    ),
    log: field(f, path, 'log', soft(partlyRecord(readLogCounts, u), {}, u)),
    problems: field(f, path, 'problems', items(readServerProblem, u)),
    problems_omitted: field(f, path, 'problems_omitted', soft(integer, 0, u)),
    scenario: field(
      f,
      path,
      'scenario',
      soft(
        nullable((v, p) => readSummaryScenario(v, p, u)),
        null,
        u,
      ),
    ),
    timeline_url: field(f, path, 'timeline_url', nullable(string)),
    intent: field(f, path, 'intent', (v, p) => readSessionIntent(v, p, u)),
    ...(f['can'] === undefined
      ? {}
      : {
          can: field(
            f,
            path,
            'can',
            lenient(
              (v, p) => readCanSummary(v, p, u),
              {
                state: 'off',
                reason: null,
                networks: [],
                total_frames: 0,
                kept_frames: 0,
                oldest_seq: null,
                latest_seq: 0,
                ring_log_backed: false,
                dropped: {
                  total: 0,
                  queue: 0,
                  stream: 0,
                  untimed: 0,
                  buffer: 0,
                  by_network: {},
                },
              },
              u,
            ),
          ),
        }),
  };
  return { ...summary, unreadable: u.parts };
};

/** Answer of GET api/session (the current session; null if none). */
export const readSessionResponse = (value: unknown): SessionSummary | null =>
  field(object(value, 'response'), 'response', 'session', nullable(readSessionSummary));

/** GET api/session, POST api/run and POST api/stop-session must identify the GUI server that supplied the run ID. */
export const readSessionInstance = (value: unknown): string =>
  field(object(value, 'response'), 'response', 'instance', (instance, path) => {
    if (typeof instance !== 'string' || !instance)
      throw new ProtocolError(path, 'a server instance ID. Use the GUI server from this release');
    return instance;
  });

/** Answer of POST api/run and POST api/stop-session. */
export interface RunAck {
  instance: string;
  run_id: string;
}

export const readRunResponse = (value: unknown): RunAck => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: readSessionInstance(value),
    run_id: field(f, path, 'run_id', nonEmptyString),
  };
};

/** What the server accepts, from `allowed` of an `api/session` response: also there when there is no run. */
export const readSessionAllowed = (value: unknown): ServerAllowed =>
  field(object(value, 'response'), 'response', 'allowed', readServerAllowed);

/** Status of one retained timeline entry held by the GUI server. */
export type RetainedTimelineStatus = 'passed' | 'failed' | 'ended';

/** Metadata for one retained timeline held by the GUI server (`timelines[]` in `GET api/session`, `hello`, and ended `session`). */
export interface RetainedTimelineSummary {
  run_id: string;
  timeline_url: string;
  file: string;
  variant: string | null;
  scenario: string | null;
  scenario_name: string | null;
  case: string | null;
  params: Record<string, ScenarioParamValue> | null;
  status: Open<RetainedTimelineStatus>;
  started_at: string;
  ended_at: string;
  ended_sim_ms: number | null;
  has_can_log: boolean;
}

export const readRetainedTimelineSummary: Reader<RetainedTimelineSummary> = (value, path) => {
  const f = object(value, path);
  return {
    run_id: field(f, path, 'run_id', nonEmptyString),
    timeline_url: field(f, path, 'timeline_url', nonEmptyString),
    file: field(f, path, 'file', nonEmptyString),
    variant: field(f, path, 'variant', optional(nullable(string), null)),
    scenario: field(f, path, 'scenario', optional(nullable(string), null)),
    scenario_name: field(f, path, 'scenario_name', optional(nullable(string), null)),
    case: field(f, path, 'case', optional(nullable(string), null)),
    params: field(f, path, 'params', optional(nullable(record(readParamScalar)), null)),
    status: field(f, path, 'status', nonEmptyString),
    started_at: field(f, path, 'started_at', nonEmptyString),
    ended_at: field(f, path, 'ended_at', nonEmptyString),
    ended_sim_ms: field(f, path, 'ended_sim_ms', optional(nullable(nonNegativeInteger), null)),
    has_can_log: field(f, path, 'has_can_log', boolean),
  };
};

/** Softly reads a `timelines` array field, skipping unreadable entries without failing the envelope. */
export const readTimelinesField = (f: Fields, path: string): RetainedTimelineSummary[] => {
  const u = new Unreadable(path);
  return field(f, path, 'timelines', soft(items(readRetainedTimelineSummary, u), [], u));
};

/** Persistent runtime status carried alongside `api/session`. */
export const readSessionRuntime = (value: unknown): RuntimeStatus =>
  field(object(value, 'response'), 'response', 'runtime', readRuntimeStatus);

/** Retained timeline summaries carried alongside `GET api/session` (empty array if absent). */
export const readSessionTimelines = (value: unknown): RetainedTimelineSummary[] =>
  readTimelinesField(object(value, 'response'), 'response');
