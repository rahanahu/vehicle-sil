import type { ConnectSelection } from './connect';
/**
 * HTTP API (`api/*`) request/response shapes and readers decided by the GUI server.
 */

import type { AbortSignalLike } from '../abort-signal';
import {
  Open,
  ProtocolError,
  Reader,
  array,
  bigIntField,
  boolean,
  field,
  integer,
  nullable,
  nullableBigIntField,
  number,
  object,
  optional,
  record,
  string,
  uint53,
  version,
} from './read';
import { CheckResult, readCheckResult } from './launcher';
import {
  AfterScenario,
  PROTOCOL_VERSION,
  ServerProblem,
  nonEmptyString,
  nonNegativeInteger,
  positiveInteger as readPositiveInteger,
  readServerProblem,
  safeInteger,
} from './server-common';
import { CanMonitorSummary, readCanMonitorSummary } from './server-session';
import {
  OperationReport,
  VariableAvailability,
  readAvailability,
  readOperationReport,
} from './server-ws';

/** Bounded server CAN trace buffer and WebSocket streaming limits (`limits.can` of `GET api/app`). */
export interface CanServerLimits {
  max_frames: number;
  max_frames_per_network: number;
  max_bytes: number;
  ws_batch_frames: number;
  ws_period_ms_min: number;
  ws_period_ms_default: number;
  ws_period_ms_max: number;
}

const DEFAULT_CAN_SERVER_LIMITS: CanServerLimits = {
  max_frames: 4_000,
  max_frames_per_network: 4_000,
  max_bytes: 2 * 1024 * 1024,
  ws_batch_frames: 512,
  ws_period_ms_min: 50,
  ws_period_ms_default: 100,
  ws_period_ms_max: 5000,
};

const readCanServerLimits = (value: unknown, path: string): CanServerLimits => {
  const f = object(value, path);
  return {
    max_frames: field(f, path, 'max_frames', nonNegativeInteger),
    max_frames_per_network: field(f, path, 'max_frames_per_network', nonNegativeInteger),
    max_bytes: field(f, path, 'max_bytes', nonNegativeInteger),
    ws_batch_frames: field(f, path, 'ws_batch_frames', nonNegativeInteger),
    ws_period_ms_min: field(f, path, 'ws_period_ms_min', nonNegativeInteger),
    ws_period_ms_default: field(f, path, 'ws_period_ms_default', nonNegativeInteger),
    ws_period_ms_max: field(f, path, 'ws_period_ms_max', nonNegativeInteger),
  };
};

/** GET api/app: versions of the server and the launcher, whether they are usable, and limits. */
export interface AppInfo {
  version: string;
  /** An identifier that changes every time the server starts. If it changed, the server restarted. */
  instance: string;
  /** Where configuration files can be chosen from (for display). */
  root: string;
  /** The configuration file given at start-up (relative to root). null if none. */
  initial_file: string | null;
  /** Optional GUI server capability features advertised by `GET api/app`. */
  features: string[];
  launcher: {
    path: string | null;
    /** Whether the launcher has the features the screen needs. */
    usable: boolean;
    /** Why it is unusable (shown in English, unchanged). */
    problems: ServerProblem[];
    features: string[];
  };
  limits: {
    speed_min: number;
    speed_max: number;
    speed_default: number;
    /** Upper limit of the ms of a step. */
    step_ms_max: number;
    /** Time limit of a check (s; `--check-timeout`). */
    check_timeout_s: number;
    /**
     * Variable watches: lower and upper limit of the interval (ms), number per connection, variables that can be named
     * in one.
     */
    watch_period_ms_min: number;
    watch_period_ms_max: number;
    watches: number;
    watch_variables: number;
    /** Limit on the variables in one write, and limit on the virtual time (ms) a write can name. */
    writes_per_request: number;
    write_at_ms_max: number;
    /** Live CAN trace buffer and WebSocket streaming limits. */
    can: CanServerLimits;
  };
}

export const readAppInfo = (value: unknown): AppInfo => {
  const path = 'app';
  const f = object(value, path);
  version(f, path, 'vehicle_sil_gui', PROTOCOL_VERSION);
  const lp = `${path}.launcher`;
  const launcher = field(f, path, 'launcher', object);
  const launcherVersion = field(launcher, lp, 'version', nullable(object));
  const limits = field(f, path, 'limits', object);
  const lim = `${path}.limits`;
  return {
    version: field(f, path, 'version', string),
    instance: field(f, path, 'instance', string),
    root: field(f, path, 'root', string),
    initial_file: field(f, path, 'initial_file', nullable(string)),
    features: f['features'] === undefined ? [] : field(f, path, 'features', array(nonEmptyString)),
    launcher: {
      path: field(launcher, lp, 'path', nullable(string)),
      usable: field(launcher, lp, 'usable', boolean),
      problems: field(launcher, lp, 'problems', array(readServerProblem)),
      features: launcherVersion
        ? field(launcherVersion, `${lp}.version`, 'features', array(string))
        : [],
    },
    limits: {
      speed_min: field(limits, lim, 'speed_min', number),
      speed_max: field(limits, lim, 'speed_max', number),
      speed_default: field(limits, lim, 'speed_default', number),
      step_ms_max: field(limits, lim, 'step_ms_max', number),
      check_timeout_s: field(limits, lim, 'check_timeout_s', number),
      watch_period_ms_min: field(limits, lim, 'watch_period_ms_min', number),
      watch_period_ms_max: field(limits, lim, 'watch_period_ms_max', number),
      write_at_ms_max: field(limits, lim, 'write_at_ms_max', number),
      watches: field(limits, lim, 'watches', number),
      watch_variables: field(limits, lim, 'watch_variables', number),
      writes_per_request: field(limits, lim, 'writes_per_request', number),
      can: field(
        limits,
        lim,
        'can',
        optional(readCanServerLimits, { ...DEFAULT_CAN_SERVER_LIMITS }),
      ),
    },
  };
};

/** One entry of GET api/configs. */
export interface ConfigFile {
  /** Path relative to root (separator /). */
  path: string;
  /** Whether the server recognized a simulation configuration. */
  simulation: boolean;
}

/** GET api/configs: the configuration files under root. */
export interface ConfigList {
  files: ConfigFile[];
  /** Whether the list was cut off at the limit. */
  truncated: boolean;
}

export const readConfigList = (value: unknown): ConfigList => {
  const path = 'configs';
  const f = object(value, path);
  return {
    files: field(
      f,
      path,
      'files',
      array((item, p) => {
        const entry = object(item, p);
        return {
          path: field(entry, p, 'path', string),
          simulation: field(entry, p, 'simulation', boolean),
        };
      }),
    ),
    truncated: field(f, path, 'truncated', boolean),
  };
};

/**
 * Body of POST api/check: `file` (this server's field) and the keys of the request file that the launcher reads
 * (`schema/run-request.schema.json`), with the same names and value forms. A key that is not wanted is left out: there
 * is no null.
 */
export interface CheckRequest {
  /** Path relative to root. */
  file: string;
  /** The format of the request file: 1, or left out. */
  vehicle_sil_run_request?: 1;
  /** Names of the participants to leave out (only names in the check result). */
  disable: string[];
  /** Names of the participants to take in although the configuration file disables them. */
  enable?: string[];
  /** Names of the participants the user starts (only names in the check result). */
  manual?: string[];
  /** The scenario (`path` from `GET api/scenarios`; only one in the list for that configuration file). */
  scenario?: string;
  /** The named case of the scenario (`cases:`). Requires `scenario`. */
  case?: string;
  /** What to do after the scenario passes (`stop`, or `pause` to hand over to manual control). */
  after_scenario?: AfterScenario;
  /** Extra signals (`<participant>.<variable>`) to record on the timeline independent of scenario assertions. */
  record?: string[];
  /** Virtual milliseconds to keep recording sampled signals after a scenario assertion/timeout failure (1..600000). */
  record_after_fail_ms?: number;
  /** true: record virtual-timestamped structured ECU events (`Ecu::log` / `Agent::log`) on the timeline. */
  record_events?: boolean;
  /** true: record virtual-timestamped CAN frames passively observed on configured CAN networks on the timeline. */
  record_can?: boolean;
  /** Maximum byte budget for the C++ CAN ring buffer / `.canlog` file (`65_536 .. 4_294_967_296`). */
  can_max_bytes?: number;
  /** The variant of the configuration file. */
  variant?: string;
  /** Values of the scenario's parameters (name to value); used only when a scenario runs. */
  params?: Record<string, string | number | boolean>;
  /** true: fail on warnings too. */
  strict?: boolean;
  /** Exact virtual time at which to stop. Omit for no automatic stop. */
  stop_at_ms?: number;
  /** Wall-clock milliseconds of lateness before a paced step counts as late. */
  late_tolerance_ms?: number;
  /**
   * Where networks are connected outside the simulation: network name to target. For a network of the file, a target
   * other than `none` must be a `value` that the last `POST api/connections` of that network gave with `usable: true`
   * (else 400 target-not-listed); a network that the file lacks is left out by the launcher, with a note.
   */
  connect?: Record<string, ConnectSelection>;
  /** The time policy of a run connected outside (a name that the launcher takes, e.g. `free`; it decides what it allows). */
  time_policy?: string;
}

/**
 * Body of POST api/check with `text`: the text of `file` that is not saved yet. The check takes only the
 * configuration (`variant`, `strict`), not the choices of a run, so there is no `disable` or `scenario` here.
 */
export interface CheckTextRequest {
  /** Path relative to root: the file whose content `text` is (it must exist; its directory is where paths start). */
  file: string;
  /** The format of the request file: 1, or left out. */
  vehicle_sil_run_request?: 1;
  /** The content of the file as the screen has it (at most 1 MiB as UTF-8). */
  text: string;
  /** The variant of the configuration file. */
  variant?: string;
  /** true: fail on warnings too. */
  strict?: boolean;
}

/** Body of POST api/describe: the saved file and the variant whose participants are described again. */
export interface DescribeRequest {
  /** Path relative to root. */
  file: string;
  /** The variant of the configuration file (left out: none). */
  variant?: string;
}

/** Body of POST api/connections: the configuration file and one of its networks (one the user opened). */
export interface ConnectionsRequest {
  /** Path relative to root. */
  file: string;
  /** A name in `networks[].name` of the last check of `file`. */
  network: string;
}

/** Answer of POST api/connections: where that network can be connected on this computer. */
export interface Connections {
  file: string;
  network: string;
  /** The exit code of the launcher's `connections` (0: listed, 1: a list failed or the file has errors, 4: usage). */
  exit_code: number;
  /**
   * The launcher's `connections --json` as it wrote it (`networks[].list.targets[]`: `value`, `label`, `detail`,
   * `usable`, `reason`). A `value` with `usable: true` is what `connect` of api/check and api/run may give the network.
   */
  connections: Record<string, unknown>;
}

/** Reads the answer of POST api/connections. */
export const readConnections = (value: unknown): Connections => {
  const path = 'connections';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    network: field(f, path, 'network', string),
    exit_code: field(f, path, 'exit_code', integer),
    connections: field(f, path, 'connections', object),
  };
};

/** One entry of GET api/scenarios. */
export interface ScenarioFile {
  /** Path relative to root (send it as is in `scenario` of api/check and api/run). */
  path: string;
  /** File name. */
  name: string;
  /** The `name:` the scenario file gives itself, or null when it has none. */
  title: string | null;
}

/** GET api/scenarios: the .yaml and .yml files in `scenarios` next to the configuration file. */
export interface ScenarioList {
  /** The configuration file (relative to root). */
  file: string;
  /** The scenario directory (relative to root). */
  directory: string;
  /** Whether the directory exists (a symbolic link to a directory counts as absent). */
  found: boolean;
  scenarios: ScenarioFile[];
  truncated: boolean;
}

export const readScenarioList = (value: unknown): ScenarioList => {
  const path = 'scenarios';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    directory: field(f, path, 'directory', string),
    found: field(f, path, 'found', boolean),
    scenarios: field(
      f,
      path,
      'scenarios',
      array((item, p) => {
        const g = object(item, p);
        return {
          path: field(g, p, 'path', string),
          name: field(g, p, 'name', string),
          title: field(g, p, 'title', nullable(string)),
        };
      }),
    ),
    truncated: field(f, path, 'truncated', boolean),
  };
};

/** Latest GUI-admitted retained input for one peer variable (`Recording.kept_inputs`). */
export interface KeptInputEntry {
  value: WriteScalarValue;
  seq: number;
  incarnation: string;
  connection_id: number;
}

/** Launch generation metadata for one peer participating in a `RecordingSegment`. */
export interface RecordingPeerGeneration {
  generation: number;
  incarnation: string;
}

/** One launch-generation applied scenario recording segment (`Recording.segments`). */
export interface RecordingSegment {
  index: number;
  peers: Record<string, RecordingPeerGeneration>;
  writes: number;
  omitted: number;
  steps: number;
  end_ms: number | null;
  yaml: string | null;
}

/**
 * GET api/recording: the values written through the GUI server and applied in the current (or last) run, as scenario
 * YAML. The server writes no file (the screen hands it over as a browser download).
 */
export interface Recording {
  run_id: string;
  /** The run's configuration file (relative to root). */
  file: string;
  state: Open<'running' | 'ended'>;
  /** Whether this run is being recorded (false for a run without variables and for a scenario run). */
  available: boolean;
  /** Why there is no yaml (shown in English, unchanged). */
  reason: string | null;
  /** Number of values put in the YAML. */
  writes: number;
  /** Number of values beyond the limit that were left out. */
  omitted: number;
  /** Number of writes that failed with an unknown outcome before a sequence number was received (omitted when 0). */
  unrecorded_unknown?: number;
  /** Number of steps (`set`) in the YAML. */
  steps: number;
  /** Finalized end virtual time (ms) of the run once ended, or null while running / unavailable. */
  end_ms: number | null;
  /** Scenario YAML. null while no write has been applied yet, or when applied writes span multiple generations. */
  yaml: string | null;
  /** Last GUI-accepted input per peer and variable (omitted when empty; independent of `available` and limits). */
  kept_inputs?: Record<string, Record<string, KeptInputEntry>>;
  /** Per-launch-generation applied scenario recordings (omitted for legacy untagged writes). */
  segments?: RecordingSegment[];
}

const readKeptInputEntry: Reader<KeptInputEntry> = (value, path) => {
  const f = object(value, path);
  return {
    value: field(f, path, 'value', readWriteScalarValue),
    seq: field(f, path, 'seq', readPositiveInteger),
    incarnation: field(f, path, 'incarnation', string),
    connection_id: field(f, path, 'connection_id', nonNegativeInteger),
  };
};

const readRecordingPeerGeneration: Reader<RecordingPeerGeneration> = (value, path) => {
  const f = object(value, path);
  return {
    generation: field(f, path, 'generation', readPositiveInteger),
    incarnation: field(f, path, 'incarnation', string),
  };
};

const readRecordingSegment: Reader<RecordingSegment> = (value, path) => {
  const f = object(value, path);
  return {
    index: field(f, path, 'index', nonNegativeInteger),
    peers: field(f, path, 'peers', record(readRecordingPeerGeneration)),
    writes: field(f, path, 'writes', nonNegativeInteger),
    omitted: field(f, path, 'omitted', nonNegativeInteger),
    steps: field(f, path, 'steps', nonNegativeInteger),
    end_ms: field(f, path, 'end_ms', nullable(nonNegativeInteger)),
    yaml: field(f, path, 'yaml', nullable(string)),
  };
};

/** Answer of GET api/recording (null if there has been no run yet). */
export const readRecording = (value: unknown): Recording | null => {
  const r = field(object(value, 'response'), 'response', 'recording', nullable(object));
  if (r === null) return null;
  const path = 'response.recording';
  return {
    run_id: field(r, path, 'run_id', nonEmptyString),
    file: field(r, path, 'file', string),
    state: field(r, path, 'state', string),
    available: field(r, path, 'available', boolean),
    reason: field(r, path, 'reason', nullable(string)),
    writes: field(r, path, 'writes', nonNegativeInteger),
    omitted: field(r, path, 'omitted', nonNegativeInteger),
    ...(r['unrecorded_unknown'] === undefined
      ? {}
      : { unrecorded_unknown: field(r, path, 'unrecorded_unknown', nonNegativeInteger) }),
    steps: field(r, path, 'steps', nonNegativeInteger),
    end_ms: field(r, path, 'end_ms', optional(nullable(nonNegativeInteger), null)),
    yaml: field(r, path, 'yaml', nullable(string)),
    ...(r['kept_inputs'] === undefined
      ? {}
      : {
          kept_inputs: field(r, path, 'kept_inputs', record(record(readKeptInputEntry))),
        }),
    ...(r['segments'] === undefined
      ? {}
      : { segments: field(r, path, 'segments', array(readRecordingSegment)) }),
  };
};

/** Answer of GET api/config: the text of a configuration file as it is saved. */
export interface ConfigText {
  /** Path relative to root. */
  file: string;
  /** The file's bytes read as UTF-8, as they are (a BOM and the line ends too). */
  text: string;
  /** SHA-256 of the file's bytes (64 lowercase hexadecimal digits). */
  stamp: string;
}

/** Reads the answer of GET api/config. */
export const readConfigText = (value: unknown): ConfigText => {
  const path = 'config';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    text: field(f, path, 'text', string),
    stamp: field(f, path, 'stamp', string),
  };
};

/**
 * Body of POST api/config: saves `text` as `file`. By default the server saves only an edit whose commands that run
 * stay the same (the launcher's `check --compare-commands` says `"same"`); `allowed.save` says what applies.
 */
export interface SaveConfigRequest {
  /** Path relative to root. */
  file: string;
  /** The whole content of the file (at most 1 MiB as UTF-8). Written as it is: a BOM and the line ends stay. */
  text: string;
  /** The `stamp` of GET api/config for the file as it was read, or null for a new file. */
  stamp: string | null;
}

/** Answer of POST api/config: the file that was saved and the stamp of its new content. */
export interface SavedConfig {
  /** Path relative to root. */
  file: string;
  /** SHA-256 of the bytes that were saved (the stamp to send with the next save). */
  stamp: string;
}

/** Reads the answer of POST api/config. */
export const readSavedConfig = (value: unknown): SavedConfig => {
  const path = 'saved';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', string),
    stamp: field(f, path, 'stamp', string),
  };
};

/** Body of `POST api/scenario`: validates and atomically writes `scenarios/<relative>.yaml`. */
export interface ScenarioSaveRequest {
  /** Path relative to root under `scenarios/` (e.g. `scenarios/recorded.yaml`). */
  file: string;
  /** Format-2 scenario YAML text (at most 1 MiB as UTF-8). */
  text: string;
  /** true: replace an existing scenario file; false/omitted: fail with `409 already-exists`. */
  overwrite?: boolean;
}

/** Answer of `POST api/scenario`. */
export interface ScenarioSaveResponse {
  /** Canonical root-relative scenario path saved under `scenarios/`. */
  file: string;
  /** SHA-256 of the bytes that were saved. */
  stamp: string;
}

/** Reads the answer of `POST api/scenario`. */
export const readScenarioSaveResponse = (value: unknown): ScenarioSaveResponse => {
  const path = 'saved_scenario';
  const f = object(value, path);
  return {
    file: field(f, path, 'file', nonEmptyString),
    stamp: field(f, path, 'stamp', nonEmptyString),
  };
};

/** Takes the launcher's check result out of the answer to POST api/check (and POST api/describe). */
export const readCheckResponse = (value: unknown): CheckResult =>
  field(object(value, 'response'), 'response', 'check', readCheckResult);

/** Conditional start precondition (`if_current`) for `POST api/run` (GUI-only; never in `CheckRequest` or `Intent`). */
export interface RunStartCondition {
  /** Expected server instance. */
  instance: string;
  /** Expected current/most-recent registered run_id (`null` only before any run has been registered). */
  run_id: string | null;
}

/** Body of POST api/run. */
/** Explicit Vector XL channel identity pin `[hw_type, hw_index, serial, hw_channel]` (all uint32). */
export type XlExpectation = readonly [number, number, number, number];

export interface RunRequest extends CheckRequest {
  /** Simulation seconds per wall-clock second, or `max`; left out: as the configuration file says. */
  speed?: number | 'max';
  /** true: stand still at 0 until a resume or step; left out: no. */
  start_paused?: boolean;
  /** Optional GUI-only conditional start precondition checked atomically against current registration. */
  if_current?: RunStartCondition;
  /** Replaying a pinned registration requires reproducible initial parameters. */
  reset_from_current?: boolean;
  /** Initial parameters will be supplied separately before the first step. */
  requires_step0?: boolean;
  /** Optional single participant to start initially on a persistent serve resident. */
  peer?: string;
  /** Optional initial inputs for `peer` (requires `peer`). */
  initial_inputs?: Record<string, boolean | number>;
  /** Explicit Vector XL `[hw_type, hw_index, serial, hw_channel]` pins keyed by network name (Run-only). */
  expect_xl?: Record<string, XlExpectation>;
}

export interface PrepareRequest {
  file: string;
  variant?: string;
  disable?: string[];
  enable?: string[];
  manual?: string[];
}

export interface PrepareResponse {
  instance: string;
}

export const readPrepareResponse = (value: unknown): PrepareResponse => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
  };
};

/**
 * POST api/stop-session: the server stops only this session. force: false stops in order (asking again has no further
 * effect); true stops without waiting.
 */
export interface StopSessionRequestBody {
  force: boolean;
  run_id: string;
  instance: string;
}

/** Names of the time commands (the launcher's stdin commands other than stop). */
export type TimeCommandName = 'pause' | 'resume' | 'step' | 'run_until' | 'speed';

/**
 * The command sent in POST api/time. The GUI Client adds the run's run_id and server instance to the request.
 * The server passes the command to the launcher as one line. The answer arrives as a command event.
 */
export type TimeCommand = (
  | { command: 'pause' }
  | { command: 'resume' }
  /** Only while paused. Advances by ms and pauses again (the launcher rounds up to a multiple of the time step). */
  | { command: 'step'; ms: number; if_time_epoch?: number }
  /** Runs on and pauses at at_ms (0 to limits.step_ms_max; the launcher rounds up to a multiple of the time step). */
  | { command: 'run_until'; at_ms: number; if_time_epoch?: number }
  | { command: 'speed'; value: number | 'max' }
) & {
  /**
   * A whole number from 0 to 2^53 of the sender's choice. The launcher returns it as `id` of the command event that
   * answers this command, so the sender tells that answer from the answers to other commands. Needs a launcher with
   * the feature `state`.
   */
  id?: number;
  /** When true, the server waits for the launcher's `command` verdict and attaches `decision`. */
  wait?: boolean;
  /** Optional server wait timeout in ms (`1..60000`) when `wait: true`. */
  wait_timeout_ms?: number;
};

/** Targeted `POST api/time` request body. */
export type TimeCommandRequest = TimeCommand & {
  run_id: string;
  instance: string;
};

/** Server-correlated Launcher verdict returned in `TimeAnswer.decision` when `wait: true`. */
export interface TimeCommandDecision {
  accepted: boolean;
  command: string;
  id: number | null;
  seq: number | null;
  reason: string | null;
  message: string | null;
  ms?: number;
  at_ms?: number;
  time_epoch?: number;
}

/** Answer of POST api/time: the run_id of the run it was sent to, and the command passed to the launcher. */
export interface TimeAnswer {
  run_id: string;
  command: TimeCommandName;
  /** The `id` the request had (null if none). */
  id: number | null;
  /** Server-correlated Launcher verdict when `wait: true` was requested (omitted otherwise). */
  decision?: TimeCommandDecision;
}

/** Alias matching OpenAPI `TimeCommandAck`. */
export type TimeCommandAck = TimeAnswer;

const readTimeCommandDecision: Reader<TimeCommandDecision> = (value, path) => {
  const f = object(value, path);
  return {
    accepted: field(f, path, 'accepted', boolean),
    command: field(f, path, 'command', string),
    id: field(f, path, 'id', nullable(safeInteger)),
    seq: field(f, path, 'seq', nullable(nonNegativeInteger)),
    reason: field(f, path, 'reason', nullable(string)),
    message: field(f, path, 'message', nullable(string)),
    ...(f['ms'] === undefined ? {} : { ms: field(f, path, 'ms', nonNegativeInteger) }),
    ...(f['at_ms'] === undefined ? {} : { at_ms: field(f, path, 'at_ms', number) }),
    ...(f['time_epoch'] === undefined ? {} : { time_epoch: field(f, path, 'time_epoch', uint53) }),
  };
};

export const readTimeResponse = (value: unknown): TimeAnswer => {
  const path = 'response';
  const f = object(value, path);
  const command = field(f, path, 'command', object);
  const decision =
    f['decision'] === undefined
      ? undefined
      : readTimeCommandDecision(f['decision'], `${path}.decision`);
  return {
    run_id: field(f, path, 'run_id', nonEmptyString),
    command: field(command, `${path}.command`, 'command', string) as TimeCommandName,
    id: field(command, `${path}.command`, 'id', optional(nullable(integer), null)),
    ...(decision === undefined ? {} : { decision }),
  };
};

/** Answer of `api/write`. */
export interface WriteAnswer {
  run_id: string;
  /** Operation number. The result arrives in `operation` notifications. */
  operation: number;
  /** True when the server confirmed that each target was queued or applied. */
  all_queued?: boolean;
  /** Operation record snapshot at reply time when still tracked by the server. */
  operation_record?: OperationReport;
}

export const readWriteResponse = (value: unknown): WriteAnswer => {
  const f = object(value, 'response');
  return {
    run_id: field(f, 'response', 'run_id', nonEmptyString),
    operation: field(f, 'response', 'operation', integer),
    ...(f['all_queued'] === undefined
      ? {}
      : { all_queued: field(f, 'response', 'all_queued', boolean) }),
    ...(f['operation_record'] === undefined
      ? {}
      : {
          operation_record: readOperationReport(f['operation_record'], 'response.operation_record'),
        }),
  };
};

// --- Long-duration CAN query REST API (`GET api/runs/{run_id}/can/{summary,frames,buckets}`) ----

/** Scan direction for cursor-paged CAN frame queries. */
export type CanScanDirection = 'forward' | 'backward';

/** Optional inline row decode mode for `/can/{frames,latest,j1939/messages}`. */
export type CanDecodeMode = 'none' | 'summary';

/** Compact row decode summary status returned by `?decode=summary` and `POST api/can-codecs/decode-batch`. */
export type CanRowDecodeSummaryStatus =
  'decoded' | 'transfer_incomplete' | 'payload_too_short' | 'rtr_frame';

/** Compact signal state carried on `CanRowDecodedSignalSummary`. */
export type CanRowSignalState =
  'valid' | 'out_of_range' | 'error' | 'not_available' | 'special' | 'undefined';

/** Lightweight signal summary attached to a CAN/J1939 list row. */
export interface CanRowDecodedSignalSummary {
  name: string;
  state: CanRowSignalState;
  physical: number | null;
  unit: string;
  label: string | null;
  exact?: string;
}

/** Lightweight row decode summary attached to a CAN frame or J1939 message row. */
export interface CanRowDecodeSummary {
  status: CanRowDecodeSummaryStatus;
  transfer_status: CanJ1939MessageStatus | null;
  source_id: string | null;
  message_name: string | null;
  total_signals: number;
  error_count: number;
  signals: CanRowDecodedSignalSummary[];
}

/** Common filter parameters accepted by `GET api/runs/{run_id}/can/{frames,buckets}`. */
export interface CanFilterParams {
  networks?: readonly string[];
  can_ids?: readonly number[];
  can_id_prefix?: string;
  extended?: boolean;
  rtr?: boolean;
  fd?: boolean;
  pgns?: readonly number[];
  sas?: readonly number[];
  das?: readonly number[];
  da_kind?: 'specific' | 'global' | 'none';
  from_ns?: bigint | number;
  to_ns?: bigint | number;
  from_ms?: number;
  to_ms?: number;
}

/** Query parameters for `GET api/runs/{run_id}/can/frames`. */
export interface CanFramesQueryParams extends CanFilterParams {
  direction?: CanScanDirection;
  after_seq?: number;
  before_seq?: number;
  limit?: number;
  scan_limit_chunks?: number;
  decode?: CanDecodeMode;
}

/** Query parameters for `GET api/runs/{run_id}/can/buckets`. */
export interface CanBucketsQueryParams extends CanFilterParams {
  bucket_count?: number;
  scan_limit_chunks?: number;
  after_seq?: number;
}

/** Query parameters for `GET api/runs/{run_id}/can/latest`. */
export interface CanLatestQueryParams {
  max_keys?: number;
  decode?: CanDecodeMode;
}

/** Per-request HTTP options for CAN query endpoints (`AbortSignal` cancellation + timeout). */
export interface CanRequestOptions {
  signal?: AbortSignalLike | undefined;
  timeoutMs?: number | undefined;
}

/** Retention & eviction metadata returned by CAN summary, frame query, and bucket endpoints. */
export interface CanRetention {
  available: boolean;
  recording: boolean;
  closed: boolean;
  clean_close: boolean;
  max_bytes: number;
  retained_bytes: number;
  chunk_count: number;
  total_frames: number;
  retained_frames: number;
  dropped_frames: number;
  untimed_dropped: number;
  oldest_seq: number;
  latest_seq: number;
  oldest_at_ns: bigint | null;
  latest_at_ns: bigint | null;
  oldest_ms: number | null;
  latest_ms: number | null;
}

/** Per-network frame & eviction summary item in `CanRunSummaryResponse`. */
export interface CanNetworkSummary {
  name: string;
  total_frames: number;
  dropped_frames: number;
  untimed_dropped: number;
  dropped_from_ns: bigint | null;
  dropped_before_ns: bigint | null;
  dropped_from_ms: number | null;
  dropped_before_ms: number | null;
}

/** Answer of `GET api/runs/{run_id}/can/summary`. */
export interface CanRunSummaryResponse {
  format: number | null;
  retention: CanRetention;
  networks: CanNetworkSummary[];
}

/** Server-decoded 29-bit SAE J1939 fields carried on `CanQueryFrameItem`. */
export interface CanQueryJ1939 {
  priority: number;
  pgn: number;
  pgn_hex: string;
  sa: number;
  sa_hex: string;
  da: number | null;
  da_hex: string | null;
  da_kind: 'specific' | 'global' | 'none';
  pdu1: boolean;
}

/** One CAN frame record returned by `GET api/runs/{run_id}/can/frames`. */
export interface CanQueryFrameItem {
  seq: number;
  at_ns: bigint | null;
  at_ms: number | null;
  network: string;
  id: number;
  id_hex: string;
  extended: boolean;
  dlc: number;
  data: string;
  rtr: boolean;
  fd: boolean;
  j1939: CanQueryJ1939 | null;
  decode?: CanRowDecodeSummary | null;
}

/** Answer of `GET api/runs/{run_id}/can/frames`. */
export interface CanFramesQueryResponse {
  retention: CanRetention;
  networks: string[];
  items: CanQueryFrameItem[];
  has_more: boolean;
  scan_limited: boolean;
  cursor_seq: number | null;
  scanned_chunks: number;
  skipped_chunks: number;
  total_chunks_in_range: number;
  requested_evicted: boolean;
  codec_revision?: number;
}

/** One time-bucket density item returned by `GET api/runs/{run_id}/can/buckets`. */
export interface CanBucketItem {
  from_ns: bigint;
  to_ns: bigint;
  from_ms: number;
  to_ms: number;
  count: number;
  first_seq: number;
  last_seq: number;
}

/** Answer of `GET api/runs/{run_id}/can/buckets`. */
export interface CanBucketsResponse {
  retention: CanRetention;
  from_ns: bigint;
  to_ns: bigint;
  from_ms: number;
  to_ms: number;
  buckets: CanBucketItem[];
  approximate: boolean;
  complete: boolean;
  cursor_seq: number | null;
}

const positiveInteger: Reader<number> = (value, path) => {
  const n = nonNegativeInteger(value, path);
  if (n < 1) throw new ProtocolError(path, 'a positive integer');
  return n;
};

const readDaKind: Reader<'specific' | 'global' | 'none'> = (value, path) => {
  if (value === 'specific' || value === 'global' || value === 'none') return value;
  throw new ProtocolError(path, '"specific", "global", or "none"');
};

export const readCanRetention: Reader<CanRetention> = (value, path) => {
  const f = object(value, path);
  return {
    available: field(f, path, 'available', boolean),
    recording: field(f, path, 'recording', boolean),
    closed: field(f, path, 'closed', boolean),
    clean_close: field(f, path, 'clean_close', optional(boolean, true)),
    max_bytes: field(f, path, 'max_bytes', nonNegativeInteger),
    retained_bytes: field(f, path, 'retained_bytes', nonNegativeInteger),
    chunk_count: field(f, path, 'chunk_count', nonNegativeInteger),
    total_frames: field(f, path, 'total_frames', nonNegativeInteger),
    retained_frames: field(f, path, 'retained_frames', nonNegativeInteger),
    dropped_frames: field(f, path, 'dropped_frames', nonNegativeInteger),
    untimed_dropped: field(f, path, 'untimed_dropped', nonNegativeInteger),
    oldest_seq: field(f, path, 'oldest_seq', nonNegativeInteger),
    latest_seq: field(f, path, 'latest_seq', nonNegativeInteger),
    oldest_at_ns: nullableBigIntField(f, 'oldest_at_ns', `${path}.oldest_at_ns`),
    latest_at_ns: nullableBigIntField(f, 'latest_at_ns', `${path}.latest_at_ns`),
    oldest_ms: field(f, path, 'oldest_ms', nullable(number)),
    latest_ms: field(f, path, 'latest_ms', nullable(number)),
  };
};

const readCanNetworkSummary: Reader<CanNetworkSummary> = (value, path) => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', string),
    total_frames: field(f, path, 'total_frames', nonNegativeInteger),
    dropped_frames: field(f, path, 'dropped_frames', nonNegativeInteger),
    untimed_dropped: field(f, path, 'untimed_dropped', nonNegativeInteger),
    dropped_from_ns: nullableBigIntField(f, 'dropped_from_ns', `${path}.dropped_from_ns`),
    dropped_before_ns: nullableBigIntField(f, 'dropped_before_ns', `${path}.dropped_before_ns`),
    dropped_from_ms: field(f, path, 'dropped_from_ms', nullable(number)),
    dropped_before_ms: field(f, path, 'dropped_before_ms', nullable(number)),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/summary`. */
export const readCanRunSummary = (value: unknown): CanRunSummaryResponse => {
  const path = 'can_summary';
  const f = object(value, path);
  return {
    format: field(f, path, 'format', nullable(positiveInteger)),
    retention: field(f, path, 'retention', readCanRetention),
    networks: field(f, path, 'networks', array(readCanNetworkSummary)),
  };
};

const readCanQueryJ1939: Reader<CanQueryJ1939> = (value, path) => {
  const f = object(value, path);
  return {
    priority: field(f, path, 'priority', nonNegativeInteger),
    pgn: field(f, path, 'pgn', nonNegativeInteger),
    pgn_hex: field(f, path, 'pgn_hex', nonEmptyString),
    sa: field(f, path, 'sa', nonNegativeInteger),
    sa_hex: field(f, path, 'sa_hex', nonEmptyString),
    da: field(f, path, 'da', nullable(nonNegativeInteger)),
    da_hex: field(f, path, 'da_hex', nullable(nonEmptyString)),
    da_kind: field(f, path, 'da_kind', readDaKind),
    pdu1: field(f, path, 'pdu1', boolean),
  };
};

const VALID_ROW_SUMMARY_STATUSES = new Set<string>([
  'decoded',
  'transfer_incomplete',
  'payload_too_short',
  'rtr_frame',
]);
const VALID_ROW_SIGNAL_STATES = new Set<string>([
  'valid',
  'out_of_range',
  'error',
  'not_available',
  'special',
  'undefined',
]);

const readCanRowDecodeSummaryStatus: Reader<CanRowDecodeSummaryStatus> = (value, path) => {
  if (typeof value === 'string' && VALID_ROW_SUMMARY_STATUSES.has(value)) {
    return value as CanRowDecodeSummaryStatus;
  }
  throw new ProtocolError(path, 'a valid CAN row decode summary status');
};

const readCanRowSignalState: Reader<CanRowSignalState> = (value, path) => {
  if (typeof value === 'string' && VALID_ROW_SIGNAL_STATES.has(value)) {
    return value as CanRowSignalState;
  }
  throw new ProtocolError(path, 'a valid CAN row signal state');
};

const readCanRowDecodedSignalSummary: Reader<CanRowDecodedSignalSummary> = (value, path) => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', nonEmptyString),
    state: field(f, path, 'state', readCanRowSignalState),
    physical: field(f, path, 'physical', nullable(number)),
    unit: field(f, path, 'unit', string),
    label: field(f, path, 'label', nullable(string)),
    ...(f['exact'] !== undefined ? { exact: field(f, path, 'exact', nonEmptyString) } : {}),
  };
};

export const readCanRowDecodeSummary = (
  value: unknown,
  path = 'can_row_decode_summary',
): CanRowDecodeSummary => {
  const f = object(value, path);
  return {
    status: field(f, path, 'status', readCanRowDecodeSummaryStatus),
    transfer_status: field(f, path, 'transfer_status', nullable(readJ1939Status)),
    source_id: field(f, path, 'source_id', nullable(nonEmptyString)),
    message_name: field(f, path, 'message_name', nullable(nonEmptyString)),
    total_signals: field(f, path, 'total_signals', nonNegativeInteger),
    error_count: field(f, path, 'error_count', nonNegativeInteger),
    signals: field(f, path, 'signals', array(readCanRowDecodedSignalSummary)),
  };
};

const readCanQueryFrameItem: Reader<CanQueryFrameItem> = (value, path) => {
  const f = object(value, path);
  return {
    seq: field(f, path, 'seq', positiveInteger),
    at_ns: nullableBigIntField(f, 'at_ns', `${path}.at_ns`),
    at_ms: field(f, path, 'at_ms', nullable(number)),
    network: field(f, path, 'network', string),
    id: field(f, path, 'id', nonNegativeInteger),
    id_hex: field(f, path, 'id_hex', nonEmptyString),
    extended: field(f, path, 'extended', boolean),
    dlc: field(f, path, 'dlc', nonNegativeInteger),
    data: field(f, path, 'data', string),
    rtr: field(f, path, 'rtr', boolean),
    fd: field(f, path, 'fd', boolean),
    j1939: field(f, path, 'j1939', nullable(readCanQueryJ1939)),
    ...(f['decode'] !== undefined
      ? { decode: field(f, path, 'decode', nullable(readCanRowDecodeSummary)) }
      : {}),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/frames`. */
export const readCanFramesQuery = (value: unknown): CanFramesQueryResponse => {
  const path = 'can_frames_query';
  const f = object(value, path);
  return {
    retention: field(f, path, 'retention', readCanRetention),
    networks: field(f, path, 'networks', array(string)),
    items: field(f, path, 'items', array(readCanQueryFrameItem)),
    has_more: field(f, path, 'has_more', boolean),
    scan_limited: field(f, path, 'scan_limited', boolean),
    cursor_seq: field(f, path, 'cursor_seq', nullable(nonNegativeInteger)),
    scanned_chunks: field(f, path, 'scanned_chunks', nonNegativeInteger),
    skipped_chunks: field(f, path, 'skipped_chunks', nonNegativeInteger),
    total_chunks_in_range: field(f, path, 'total_chunks_in_range', nonNegativeInteger),
    requested_evicted: field(f, path, 'requested_evicted', boolean),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
  };
};

const readCanBucketItem: Reader<CanBucketItem> = (value, path) => {
  const f = object(value, path);
  return {
    from_ns: bigIntField(f, 'from_ns', `${path}.from_ns`),
    to_ns: bigIntField(f, 'to_ns', `${path}.to_ns`),
    from_ms: field(f, path, 'from_ms', number),
    to_ms: field(f, path, 'to_ms', number),
    count: field(f, path, 'count', nonNegativeInteger),
    first_seq: field(f, path, 'first_seq', nonNegativeInteger),
    last_seq: field(f, path, 'last_seq', nonNegativeInteger),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/buckets`. */
export const readCanBuckets = (value: unknown): CanBucketsResponse => {
  const path = 'can_buckets';
  const f = object(value, path);
  return {
    retention: field(f, path, 'retention', readCanRetention),
    from_ns: bigIntField(f, 'from_ns', `${path}.from_ns`),
    to_ns: bigIntField(f, 'to_ns', `${path}.to_ns`),
    from_ms: field(f, path, 'from_ms', number),
    to_ms: field(f, path, 'to_ms', number),
    buckets: field(f, path, 'buckets', array(readCanBucketItem)),
    approximate: field(f, path, 'approximate', boolean),
    complete: field(f, path, 'complete', boolean),
    cursor_seq: field(f, path, 'cursor_seq', nullable(nonNegativeInteger)),
  };
};

/** One per-`(network, extended, id)` latest entry returned by `GET api/runs/{run_id}/can/latest`. */
export interface CanLatestApiEntry {
  latest: CanQueryFrameItem;
  prev_data: string | null;
  prev_dlc?: number | null;
  count: number;
  last_interval_ms: number | null;
  last_at_ms: number | null;
}

/** Answer of `GET api/runs/{run_id}/can/latest`. */
export interface CanLatestResponse {
  retention: CanRetention;
  entries: CanLatestApiEntry[];
  overflow: number;
  codec_revision?: number;
}

const readCanLatestApiEntry = (value: unknown, path: string): CanLatestApiEntry => {
  const f = object(value, path);
  return {
    latest: field(f, path, 'latest', readCanQueryFrameItem),
    prev_data: field(f, path, 'prev_data', nullable(string)),
    prev_dlc: field(f, path, 'prev_dlc', optional(nullable(nonNegativeInteger), null)),
    count: field(f, path, 'count', positiveInteger),
    last_interval_ms: field(f, path, 'last_interval_ms', nullable(number)),
    last_at_ms: field(f, path, 'last_at_ms', nullable(number)),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/latest`. */
export const readCanLatest = (value: unknown): CanLatestResponse => {
  const path = 'can_latest';
  const f = object(value, path);
  return {
    retention: field(f, path, 'retention', readCanRetention),
    entries: field(f, path, 'entries', array(readCanLatestApiEntry)),
    overflow: field(f, path, 'overflow', nonNegativeInteger),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
  };
};

/** Transport kind of a reconstructed J1939 message. */
export type CanJ1939Transport = 'single' | 'bam' | 'rts_cts';

/** Lossless reconstruction status of a J1939 message or TP transfer. */
export type CanJ1939MessageStatus =
  | 'complete'
  | 'in_progress'
  | 'incomplete'
  | 'aborted_by_sender'
  | 'aborted_by_receiver'
  | 'timed_out'
  | 'replaced'
  | 'lost'
  | 'refused'
  | 'evicted'
  | 'orphan';

/** Role of a constituent raw CAN frame in a reconstructed J1939 message. */
export type CanJ1939FrameRole =
  | 'single'
  | 'bam'
  | 'rts'
  | 'cts'
  | 'dt'
  | 'eom_ack'
  | 'abort'
  | 'orphan_data'
  | 'orphan_control'
  | 'malformed_announcement'
  | 'no_session';

/** Direction of a constituent raw CAN frame relative to the transfer initiator. */
export type CanJ1939FrameDirection = 'initiator' | 'responder';

/** Filter parameters accepted by `GET api/runs/{run_id}/can/j1939/messages`. */
export interface CanJ1939MessageFilterParams {
  networks?: readonly string[];
  pgns?: readonly number[];
  pgn_prefix?: string;
  sas?: readonly number[];
  das?: readonly number[];
  da_kind?: 'specific' | 'global' | 'none';
  transports?: readonly CanJ1939Transport[];
  statuses?: readonly CanJ1939MessageStatus[];
  from_ns?: bigint | number;
  to_ns?: bigint | number;
  from_ms?: number;
  to_ms?: number;
}

/** Query parameters for `GET api/runs/{run_id}/can/j1939/messages`. */
export interface CanJ1939MessagesQueryParams extends CanJ1939MessageFilterParams {
  direction?: CanScanDirection;
  after_at_ns?: bigint | number;
  after_seq?: number;
  before_at_ns?: bigint | number;
  before_seq?: number;
  limit?: number;
  scan_limit_chunks?: number;
  decode?: CanDecodeMode;
}

/** One reconstructed 1-message=1-row J1939 entry returned by `GET api/runs/{run_id}/can/j1939/messages`. */
export interface CanJ1939MessageItem {
  seq: number;
  first_seq: number;
  last_seq: number;
  at_ns: bigint;
  at_ms: number;
  started_at_ns: bigint;
  started_at_ms: number;
  ack_at_ns: bigint | null;
  ack_at_ms: number | null;
  network: string;
  transport: CanJ1939Transport;
  status: CanJ1939MessageStatus;
  abort_reason: number;
  priority: number;
  pgn: number | null;
  pgn_hex: string | null;
  pdu1: boolean;
  sa: number;
  sa_hex: string;
  da: number | null;
  da_hex: string | null;
  da_kind: 'specific' | 'global' | 'none';
  length: number;
  expected_length: number;
  packets_expected: number;
  packets_received: number;
  frame_count: number;
  retransmit_count: number;
  conflicting_packets: number;
  data: string;
  decode?: CanRowDecodeSummary | null;
}

/** Answer of `GET api/runs/{run_id}/can/j1939/messages`. */
export interface CanJ1939MessagesResponse {
  retention: CanRetention;
  networks: string[];
  items: CanJ1939MessageItem[];
  has_more: boolean;
  scan_limited: boolean;
  cursor_at_ns: bigint | null;
  cursor_seq: number | null;
  scanned_chunks: number;
  skipped_chunks: number;
  total_chunks_in_range: number;
  requested_evicted: boolean;
  skipped_non_j1939_frames: number;
  codec_revision?: number;
}

/** One chronological constituent raw CAN frame of a reconstructed J1939 message. */
export interface CanJ1939ConstituentFrame {
  frame: CanQueryFrameItem;
  role: CanJ1939FrameRole;
  tp_seq: number | null;
  retransmit: boolean;
  conflicting: boolean;
  bad_packet: boolean;
  from_responder: boolean;
  direction: CanJ1939FrameDirection;
}

/** Answer of `GET api/runs/{run_id}/can/j1939/messages/{seq}`. */
export interface CanJ1939MessageDetailResponse {
  retention: CanRetention;
  networks: string[];
  found: boolean;
  evicted: boolean;
  partial_frames_evicted: boolean;
  message: CanJ1939MessageItem | null;
  frames: CanJ1939ConstituentFrame[];
}

const VALID_J1939_TRANSPORTS = new Set<string>(['single', 'bam', 'rts_cts']);
const VALID_J1939_STATUSES = new Set<string>([
  'complete',
  'in_progress',
  'incomplete',
  'aborted_by_sender',
  'aborted_by_receiver',
  'timed_out',
  'replaced',
  'lost',
  'refused',
  'evicted',
  'orphan',
]);
const VALID_J1939_ROLES = new Set<string>([
  'single',
  'bam',
  'rts',
  'cts',
  'dt',
  'eom_ack',
  'abort',
  'orphan_data',
  'orphan_control',
  'malformed_announcement',
  'no_session',
]);

const readJ1939Transport: Reader<CanJ1939Transport> = (value, path) => {
  if (typeof value === 'string' && VALID_J1939_TRANSPORTS.has(value)) {
    return value as CanJ1939Transport;
  }
  throw new ProtocolError(path, '"single", "bam", or "rts_cts"');
};

export const readJ1939Status: Reader<CanJ1939MessageStatus> = (value, path) => {
  if (typeof value === 'string' && VALID_J1939_STATUSES.has(value)) {
    return value as CanJ1939MessageStatus;
  }
  throw new ProtocolError(path, 'a valid J1939 reconstruction status');
};

const readJ1939Role: Reader<CanJ1939FrameRole> = (value, path) => {
  if (typeof value === 'string' && VALID_J1939_ROLES.has(value)) {
    return value as CanJ1939FrameRole;
  }
  throw new ProtocolError(path, 'a valid J1939 constituent frame role');
};

const readJ1939Direction: Reader<CanJ1939FrameDirection> = (value, path) => {
  if (value === 'initiator' || value === 'responder') return value;
  throw new ProtocolError(path, '"initiator" or "responder"');
};

const readCanJ1939MessageItem: Reader<CanJ1939MessageItem> = (value, path) => {
  const f = object(value, path);
  return {
    seq: field(f, path, 'seq', positiveInteger),
    first_seq: field(f, path, 'first_seq', positiveInteger),
    last_seq: field(f, path, 'last_seq', positiveInteger),
    at_ns: bigIntField(f, 'at_ns', `${path}.at_ns`),
    at_ms: field(f, path, 'at_ms', number),
    started_at_ns: bigIntField(f, 'started_at_ns', `${path}.started_at_ns`),
    started_at_ms: field(f, path, 'started_at_ms', number),
    ack_at_ns: nullableBigIntField(f, 'ack_at_ns', `${path}.ack_at_ns`),
    ack_at_ms: field(f, path, 'ack_at_ms', nullable(number)),
    network: field(f, path, 'network', string),
    transport: field(f, path, 'transport', readJ1939Transport),
    status: field(f, path, 'status', readJ1939Status),
    abort_reason: field(f, path, 'abort_reason', nonNegativeInteger),
    priority: field(f, path, 'priority', nonNegativeInteger),
    pgn: field(f, path, 'pgn', nullable(nonNegativeInteger)),
    pgn_hex: field(f, path, 'pgn_hex', nullable(nonEmptyString)),
    pdu1: field(f, path, 'pdu1', boolean),
    sa: field(f, path, 'sa', nonNegativeInteger),
    sa_hex: field(f, path, 'sa_hex', nonEmptyString),
    da: field(f, path, 'da', nullable(nonNegativeInteger)),
    da_hex: field(f, path, 'da_hex', nullable(nonEmptyString)),
    da_kind: field(f, path, 'da_kind', readDaKind),
    length: field(f, path, 'length', nonNegativeInteger),
    expected_length: field(f, path, 'expected_length', nonNegativeInteger),
    packets_expected: field(f, path, 'packets_expected', nonNegativeInteger),
    packets_received: field(f, path, 'packets_received', nonNegativeInteger),
    frame_count: field(f, path, 'frame_count', nonNegativeInteger),
    retransmit_count: field(f, path, 'retransmit_count', nonNegativeInteger),
    conflicting_packets: field(f, path, 'conflicting_packets', nonNegativeInteger),
    data: field(f, path, 'data', string),
    ...(f['decode'] !== undefined
      ? { decode: field(f, path, 'decode', nullable(readCanRowDecodeSummary)) }
      : {}),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/j1939/messages`. */
export const readCanJ1939Messages = (value: unknown): CanJ1939MessagesResponse => {
  const path = 'can_j1939_messages';
  const f = object(value, path);
  return {
    retention: field(f, path, 'retention', readCanRetention),
    networks: field(f, path, 'networks', array(string)),
    items: field(f, path, 'items', array(readCanJ1939MessageItem)),
    has_more: field(f, path, 'has_more', boolean),
    scan_limited: field(f, path, 'scan_limited', boolean),
    cursor_at_ns: nullableBigIntField(f, 'cursor_at_ns', `${path}.cursor_at_ns`),
    cursor_seq: field(f, path, 'cursor_seq', nullable(nonNegativeInteger)),
    scanned_chunks: field(f, path, 'scanned_chunks', nonNegativeInteger),
    skipped_chunks: field(f, path, 'skipped_chunks', nonNegativeInteger),
    total_chunks_in_range: field(f, path, 'total_chunks_in_range', nonNegativeInteger),
    requested_evicted: field(f, path, 'requested_evicted', boolean),
    skipped_non_j1939_frames: field(f, path, 'skipped_non_j1939_frames', nonNegativeInteger),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
  };
};

const readCanJ1939ConstituentFrame: Reader<CanJ1939ConstituentFrame> = (value, path) => {
  const f = object(value, path);
  return {
    frame: field(f, path, 'frame', readCanQueryFrameItem),
    role: field(f, path, 'role', readJ1939Role),
    tp_seq: field(f, path, 'tp_seq', nullable(nonNegativeInteger)),
    retransmit: field(f, path, 'retransmit', boolean),
    conflicting: field(f, path, 'conflicting', boolean),
    bad_packet: field(f, path, 'bad_packet', boolean),
    from_responder: field(f, path, 'from_responder', boolean),
    direction: field(f, path, 'direction', readJ1939Direction),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/can/j1939/messages/{seq}`. */
export const readCanJ1939MessageDetail = (value: unknown): CanJ1939MessageDetailResponse => {
  const path = 'can_j1939_message_detail';
  const f = object(value, path);
  return {
    retention: field(f, path, 'retention', readCanRetention),
    networks: field(f, path, 'networks', array(string)),
    found: field(f, path, 'found', boolean),
    evicted: field(f, path, 'evicted', boolean),
    partial_frames_evicted: field(f, path, 'partial_frames_evicted', boolean),
    message: field(f, path, 'message', nullable(readCanJ1939MessageItem)),
    frames: field(f, path, 'frames', array(readCanJ1939ConstituentFrame)),
  };
};

function formatNsParam(v: bigint | number): string {
  return typeof v === 'bigint' ? v.toString() : String(Math.trunc(v));
}

/** Builds the relative path + query string for `GET api/runs/{run_id}/can/j1939/messages`. */
export function buildCanJ1939MessagesPath(
  runId: string,
  params: CanJ1939MessagesQueryParams = {},
): string {
  const query = new URLSearchParams();
  if (params.networks) {
    for (const net of params.networks) {
      if (net) query.append('network', net);
    }
  }
  if (params.pgns) {
    for (const pgn of params.pgns) {
      query.append('pgn', String(pgn));
    }
  }
  if (params.pgn_prefix !== undefined && params.pgn_prefix.trim().length > 0) {
    query.set('pgn_prefix', params.pgn_prefix.trim());
  }
  if (params.sas) {
    for (const sa of params.sas) {
      query.append('sa', String(sa));
    }
  }
  if (params.das) {
    for (const da of params.das) {
      query.append('da', String(da));
    }
  }
  if (params.da_kind !== undefined) query.set('da_kind', params.da_kind);
  if (params.transports) {
    for (const tr of params.transports) {
      query.append('transport', tr);
    }
  }
  if (params.statuses) {
    for (const st of params.statuses) {
      query.append('status', st);
    }
  }
  if (params.from_ns !== undefined) {
    query.set('from_ns', formatNsParam(params.from_ns));
  } else if (params.from_ms !== undefined) {
    query.set('from_ms', String(params.from_ms));
  }
  if (params.to_ns !== undefined) {
    query.set('to_ns', formatNsParam(params.to_ns));
  } else if (params.to_ms !== undefined) {
    query.set('to_ms', String(params.to_ms));
  }
  if (params.direction !== undefined) query.set('direction', params.direction);
  if (params.after_at_ns !== undefined) {
    query.set('after_at_ns', formatNsParam(params.after_at_ns));
  }
  if (params.after_seq !== undefined) {
    query.set('after_seq', String(Math.trunc(params.after_seq)));
  }
  if (params.before_at_ns !== undefined) {
    query.set('before_at_ns', formatNsParam(params.before_at_ns));
  }
  if (params.before_seq !== undefined) {
    query.set('before_seq', String(Math.trunc(params.before_seq)));
  }
  if (params.limit !== undefined) query.set('limit', String(Math.trunc(params.limit)));
  if (params.scan_limit_chunks !== undefined) {
    query.set('scan_limit_chunks', String(Math.trunc(params.scan_limit_chunks)));
  }
  if (params.decode !== undefined) {
    query.set('decode', params.decode);
  }
  const qs = query.toString();
  const base = `api/runs/${encodeURIComponent(runId)}/can/j1939/messages`;
  return qs ? `${base}?${qs}` : base;
}

/** Builds the relative path for `GET api/runs/{run_id}/can/j1939/messages/{seq}`. */
export function buildCanJ1939MessageDetailPath(runId: string, seq: number): string {
  return `api/runs/${encodeURIComponent(runId)}/can/j1939/messages/${Math.trunc(seq)}`;
}

function appendCanFilterParams(query: URLSearchParams, params: CanFilterParams): void {
  if (params.networks) {
    for (const net of params.networks) {
      if (net) query.append('network', net);
    }
  }
  if (params.can_ids) {
    for (const id of params.can_ids) {
      query.append('can_id', String(id));
    }
  }
  if (params.can_id_prefix !== undefined && params.can_id_prefix.trim().length > 0) {
    query.set('can_id_prefix', params.can_id_prefix.trim());
  }
  if (params.extended !== undefined) query.set('extended', params.extended ? 'true' : 'false');
  if (params.rtr !== undefined) query.set('rtr', params.rtr ? 'true' : 'false');
  if (params.fd !== undefined) query.set('fd', params.fd ? 'true' : 'false');
  if (params.pgns) {
    for (const pgn of params.pgns) {
      query.append('pgn', String(pgn));
    }
  }
  if (params.sas) {
    for (const sa of params.sas) {
      query.append('sa', String(sa));
    }
  }
  if (params.das) {
    for (const da of params.das) {
      query.append('da', String(da));
    }
  }
  if (params.da_kind !== undefined) query.set('da_kind', params.da_kind);
  if (params.from_ns !== undefined) {
    query.set('from_ns', formatNsParam(params.from_ns));
  } else if (params.from_ms !== undefined) {
    query.set('from_ms', String(params.from_ms));
  }
  if (params.to_ns !== undefined) {
    query.set('to_ns', formatNsParam(params.to_ns));
  } else if (params.to_ms !== undefined) {
    query.set('to_ms', String(params.to_ms));
  }
}

/** Builds the relative path for `GET api/runs/{run_id}/can/summary`. */
export function buildCanSummaryPath(runId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/can/summary`;
}

/** Builds the relative path (+ optional query string) for `GET api/runs/{run_id}/can/latest`. */
export function buildCanLatestPath(runId: string, params: CanLatestQueryParams = {}): string {
  const base = `api/runs/${encodeURIComponent(runId)}/can/latest`;
  const query = new URLSearchParams();
  if (params.max_keys !== undefined) {
    query.set('max_keys', String(Math.trunc(params.max_keys)));
  }
  if (params.decode !== undefined) {
    query.set('decode', params.decode);
  }
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Builds the relative path + query string for `GET api/runs/{run_id}/can/frames`. */
export function buildCanFramesQueryPath(runId: string, params: CanFramesQueryParams = {}): string {
  const query = new URLSearchParams();
  appendCanFilterParams(query, params);
  if (params.direction !== undefined) query.set('direction', params.direction);
  if (params.after_seq !== undefined) query.set('after_seq', String(Math.trunc(params.after_seq)));
  if (params.before_seq !== undefined)
    query.set('before_seq', String(Math.trunc(params.before_seq)));
  if (params.limit !== undefined) query.set('limit', String(Math.trunc(params.limit)));
  if (params.scan_limit_chunks !== undefined) {
    query.set('scan_limit_chunks', String(Math.trunc(params.scan_limit_chunks)));
  }
  if (params.decode !== undefined) {
    query.set('decode', params.decode);
  }
  const qs = query.toString();
  const base = `api/runs/${encodeURIComponent(runId)}/can/frames`;
  return qs ? `${base}?${qs}` : base;
}

/** Builds the relative path + query string for `GET api/runs/{run_id}/can/buckets`. */
export function buildCanBucketsQueryPath(
  runId: string,
  params: CanBucketsQueryParams = {},
): string {
  const query = new URLSearchParams();
  appendCanFilterParams(query, params);
  if (params.bucket_count !== undefined) {
    query.set('bucket_count', String(Math.trunc(params.bucket_count)));
  }
  if (params.scan_limit_chunks !== undefined) {
    query.set('scan_limit_chunks', String(Math.trunc(params.scan_limit_chunks)));
  }
  if (params.after_seq !== undefined) query.set('after_seq', String(Math.trunc(params.after_seq)));
  const qs = query.toString();
  const base = `api/runs/${encodeURIComponent(runId)}/can/buckets`;
  return qs ? `${base}?${qs}` : base;
}

/** Body of `POST api/can-monitor`: attach a standalone passive CAN monitor to a local external SIL Kit registry. */
function isCanonicalIpv4Loopback(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!part || part.length > 3 || !/^[0-9]+$/.test(part)) return false;
    if (part.length > 1 && part[0] === '0') return false;
    const val = Number(part);
    if (val > 255) return false;
    octets.push(val);
  }
  return octets[0] === 127;
}

function isIpv6Loopback(host: string): boolean {
  if (!host || host.includes('%')) return false;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`http://[${host}]:80/`);
  } catch {
    return false;
  }
  const canonical = parsedUrl.hostname.toLowerCase();
  return canonical === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(canonical);
}

function isValidLoopbackSilkitUri(uri: string): boolean {
  if (!uri.startsWith('silkit://')) return false;
  const rest = uri.slice('silkit://'.length);
  if (!rest) return false;
  for (let i = 0; i < rest.length; i++) {
    const code = rest.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || '/?#@%'.includes(rest[i])) return false;
  }
  let portPart: string;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close <= 1 || close + 2 > rest.length || rest[close + 1] !== ':') return false;
    const host = rest.slice(1, close);
    if (!isIpv6Loopback(host)) return false;
    portPart = rest.slice(close + 2);
  } else {
    const colon = rest.indexOf(':');
    if (colon <= 0 || rest.indexOf(':', colon + 1) !== -1) return false;
    const host = rest.slice(0, colon);
    if (host.includes('[') || host.includes(']')) return false;
    const trimmed = host.endsWith('.') ? host.slice(0, -1) : host;
    if (trimmed.toLowerCase() !== 'localhost' && !isCanonicalIpv4Loopback(host)) return false;
    portPart = rest.slice(colon + 1);
  }
  if (!portPart || portPart[0] === '0' || !/^[0-9]+$/.test(portPart)) return false;
  const port = Number(portPart);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Normalizes loopback shorthands (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, `:<port>`)
 * to `silkit://<loopback>:<port>`. Non-loopback hosts, explicit non-`silkit://` schemes, paths/queries/
 * fragments/userinfo, and invalid ports are returned unchanged so server validation rejects them.
 */
export function normalizeCanMonitorRegistryUri(uri: string): string {
  if (!uri || uri.includes('://')) return uri;
  for (let i = 0; i < uri.length; i++) {
    const code = uri.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || '/?#@%'.includes(uri[i])) return uri;
  }
  let candidate: string;
  if (uri.startsWith(':')) {
    if (uri.slice(1).includes(':')) return uri;
    candidate = `silkit://127.0.0.1${uri}`;
  } else {
    candidate = `silkit://${uri}`;
  }
  return isValidLoopbackSilkitUri(candidate) ? candidate : uri;
}

export interface CanMonitorStartRequest {
  /** Loopback SIL Kit registry URI (`silkit://<loopback-host>:<port>` or loopback shorthand). */
  registry_uri: string;
  /** 1..32 unique non-empty CAN network names to observe passively. */
  networks: string[];
  /** Optional SIL Kit participant name for the passive monitor. */
  participant_name?: string;
}

/** Answer of `GET api/can-monitor`, `POST api/can-monitor`, and `POST api/can-monitor/stop`. */
export interface CanMonitorResponse {
  instance: string;
  monitor: CanMonitorSummary | null;
}

export const readCanMonitorResponse = (value: unknown): CanMonitorResponse => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    monitor: field(
      f,
      path,
      'monitor',
      nullable((v, p) => readCanMonitorSummary(v, p)),
    ),
  };
};

// --- Run Snapshot & Coordinated Step-and-Read (`GET api/runs/{run_id}/snapshot`, `POST api/runs/{run_id}/step-and-read`) ---

/** Status of one participant inside `RunSnapshotResponse.peers`. */
export type RunSnapshotPeerStatus =
  'observed' | 'waiting' | 'not-settled' | 'disconnected' | 'missing';

/** Scalar value read from an ECU variable on the wire. */
export type ReadingScalarValue = boolean | number | null;

/** Scalar value written to an ECU variable on the wire. */
export type WriteScalarValue = boolean | number | string;

/** One participant snapshot entry returned by `GET api/runs/{run_id}/snapshot`. */
export interface RunSnapshotPeer {
  status: RunSnapshotPeerStatus;
  connected: boolean;
  virtual_time: boolean | null;
  step_ns: bigint | null;
  sample_period_ns: bigint | null;
  sample_ms: number | null;
  sample_ns: bigint | null;
  sample_seq: bigint | null;
  values: Record<string, ReadingScalarValue>;
  availability: Record<string, VariableAvailability>;
}

/** Answer of `GET api/runs/{run_id}/snapshot`. */
export interface RunSnapshotResponse {
  instance: string;
  run_id: string;
  run_state: 'paused' | 'ended';
  sim_ms: number | null;
  sim_ns: bigint | null;
  time_epoch: number | null;
  holding: boolean;
  reason: string | null;
  peers: Record<string, RunSnapshotPeer>;
}

/** Strict 6-key virtual-time interval wire shape (`StepWindowWire`). */
export interface StepWindowWire {
  readonly from_ms: number;
  readonly to_ms: number;
  readonly delta_ms: number;
  readonly from_ns: bigint;
  readonly to_ns: bigint;
  readonly initial_hold: boolean;
}

/** Per-peer target identity captured at operation-creation time and bound to a write. */
export interface WriteTargetRef {
  readonly incarnation: string;
  readonly connection_id: number;
}

/** Structured `{ peer, name }` variable reference accepted by `StepAndReadRequest.read`. */
export interface VariableRefInput {
  readonly peer: string;
  readonly name: string;
}

/** Request body of `POST api/runs/{run_id}/step-and-read`. */
export interface StepAndReadRequest {
  instance: string;
  step_ms?: number | null;
  run_until_ms?: number | null;
  writes?: Record<string, Record<string, WriteScalarValue>> | null;
  targets?: Record<string, WriteTargetRef> | null;
  at_ms?: number | null;
  late?: 'reject' | 'apply';
  read?: Record<string, string | VariableRefInput> | null;
  staged_operation_seq?: number | null;
  timeout_ms?: number;
}

/** Per-variable write settlement status inside `StepAndReadResponse.{writes, staged_writes}`. */
export type StepWriteStatus = 'applied' | 'queued' | 'not-applied' | 'unknown';

/** Per-variable write outcome wire entry inside `StepAndReadResponse.{writes, staged_writes}`. */
export interface StepWriteOutcomeWire {
  status: StepWriteStatus;
  peer: string;
  name: string;
  value: WriteScalarValue | null;
  seq: number;
  applied_at_ms: number | null;
  late: boolean;
  reason: string | null;
  peer_state: string | null;
}

/** Wire-level 5-variant variable reading inside `StepAndReadResponse.readings`. */
export type SnapshotReadingWire =
  | {
      status: 'observed';
      peer: string;
      name: string;
      value: ReadingScalarValue;
      changed: boolean | null;
      availability: VariableAvailability;
      sample_ms: number;
      sample_ns: bigint;
      sample_seq: bigint | null;
      sample_updated: boolean | null;
      virtual_time: boolean | null;
      step_ns: bigint | null;
      step_ms: number | null;
      sample_period_ns: bigint | null;
      sample_period_ms: number | null;
    }
  | {
      status: 'waiting';
      peer: string;
      name: string;
      availability: VariableAvailability;
      virtual_time: boolean | null;
      step_ns: bigint | null;
      step_ms: number | null;
      sample_period_ns: bigint | null;
      sample_period_ms: number | null;
    }
  | {
      status: 'ecu-disconnected';
      peer: string;
      name: string;
      availability: VariableAvailability;
      last_value: ReadingScalarValue;
      last_sample_ms: number | null;
      last_sample_ns: bigint | null;
      last_sample_seq: bigint | null;
      virtual_time: boolean | null;
      step_ns: bigint | null;
      step_ms: number | null;
      sample_period_ns: bigint | null;
      sample_period_ms: number | null;
    }
  | {
      status: 'not-settled';
      peer: string;
      name: string;
      availability: VariableAvailability;
      last_value: ReadingScalarValue;
      last_sample_ms: number | null;
      last_sample_ns: bigint | null;
      last_sample_seq: bigint | null;
      virtual_time: boolean | null;
      step_ns: bigint | null;
      step_ms: number | null;
      sample_period_ns: bigint | null;
      sample_period_ms: number | null;
    }
  | {
      status: 'missing';
      peer: string;
      name: string;
      reason: string | null;
    };

/** Inline post-step write error carried on `StepAndReadResponse.error` when `status === 'partial'`. */
export interface StepAndReadInlineError {
  code: string;
  message: string;
  outcome: 'unknown';
}

/** Coordinator stage identifier reported in `StepAndReadErrorDetail.phase`. */
export type StepCoordinatorPhase =
  'validate' | 'write' | 'step' | 'wait-command' | 'wait-pause' | 'snapshot' | 'operation';

/** Structured `error.detail` payload returned by `POST api/runs/{run_id}/step-and-read` 4xx/5xx responses. */
export interface StepAndReadErrorDetail {
  mutated: boolean;
  reason: string | null;
  operation: OperationReport | null;
  phase: StepCoordinatorPhase | null;
  stage?: string | null;
  instance?: string | null;
  run_id?: string | null;
  time_epoch?: number | null;
  time?: StepWindowWire | null;
}

/** Answer of `POST api/runs/{run_id}/step-and-read`. */
export interface StepAndReadResponse {
  status: 'ok' | 'partial';
  instance: string;
  run_id: string;
  time_epoch: number;
  all_writes_applied: boolean;
  time: StepWindowWire;
  writes: Record<string, Record<string, StepWriteOutcomeWire>>;
  readings: Record<string, SnapshotReadingWire>;
  staged_writes: Record<string, Record<string, StepWriteOutcomeWire>> | null;
  operation: OperationReport | null;
  error: StepAndReadInlineError | null;
}

/** Query parameters for `buildRunSnapshotPath`. */
export interface RunSnapshotQueryParams {
  instance?: string;
  peers?: readonly string[];
}

/** Builds the relative path for `GET api/runs/{run_id}/snapshot` with repeated `?peer=` params. */
export function buildRunSnapshotPath(runId: string, params: RunSnapshotQueryParams = {}): string {
  const base = `api/runs/${encodeURIComponent(runId)}/snapshot`;
  const query = new URLSearchParams();
  if (params.instance !== undefined) {
    query.set('instance', params.instance);
  }
  if (params.peers) {
    for (const peer of params.peers) {
      query.append('peer', peer);
    }
  }
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Builds the relative path for `POST api/runs/{run_id}/step-and-read`. */
export function buildStepAndReadPath(runId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/step-and-read`;
}

/** Input scalar accepted by `POST api/runs/{run_id}/peers/start` (`initial_inputs`), including enum names. */
export type PeerStartInputValue = WriteScalarValue | string;

/** Body of `POST api/runs/{run_id}/peers/start`. */
export interface PeerStartRequest {
  instance: string;
  peer: string;
  keep_inputs?: 'all' | string[];
  reset_inputs?: string[];
  initial_inputs?: Record<string, PeerStartInputValue>;
  timeout_ms?: number;
}

/** Answer of `POST api/runs/{run_id}/peers/start`. */
export interface PeerStartResponse {
  instance: string;
  run_id: string;
  peer: string;
  connection_id: number;
  incarnation: string;
}

/** Pinned peer target for `POST api/runs/{run_id}/peers/stop`. */
export interface PeerStopTarget {
  peer: string;
  incarnation: string;
  connection_id: number;
}

/** Body of `POST api/runs/{run_id}/peers/stop`. */
export interface PeerStopRequest {
  instance: string;
  target: PeerStopTarget;
  timeout_ms?: number;
}

/** Answer of `POST api/runs/{run_id}/peers/stop`. */
export interface PeerStopResponse {
  instance: string;
  run_id: string;
  peer: string;
  connection_id: number;
  incarnation: string;
  forced: boolean;
}

/** Builds the relative path for `POST api/runs/{run_id}/peers/start`. */
export function buildPeerStartPath(runId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/peers/start`;
}

/** Builds the relative path for `POST api/runs/{run_id}/peers/stop`. */
export function buildPeerStopPath(runId: string): string {
  return `api/runs/${encodeURIComponent(runId)}/peers/stop`;
}

/** Reads the answer of `POST api/runs/{run_id}/peers/start`. */
export const readPeerStartResponse = (value: unknown, path = 'peer_start'): PeerStartResponse => {
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    run_id: field(f, path, 'run_id', nonEmptyString),
    peer: field(f, path, 'peer', nonEmptyString),
    connection_id: field(f, path, 'connection_id', readPositiveInteger),
    incarnation: field(f, path, 'incarnation', nonEmptyString),
  };
};

/** Reads the answer of `POST api/runs/{run_id}/peers/stop`. */
export const readPeerStopResponse = (value: unknown, path = 'peer_stop'): PeerStopResponse => {
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    run_id: field(f, path, 'run_id', nonEmptyString),
    peer: field(f, path, 'peer', nonEmptyString),
    connection_id: field(f, path, 'connection_id', readPositiveInteger),
    incarnation: field(f, path, 'incarnation', nonEmptyString),
    forced: field(f, path, 'forced', boolean),
  };
};

const VALID_RUN_SNAPSHOT_PEER_STATUSES = new Set<string>([
  'observed',
  'waiting',
  'not-settled',
  'disconnected',
  'missing',
]);

const VALID_STEP_WRITE_STATUSES = new Set<string>(['applied', 'queued', 'not-applied', 'unknown']);

const VALID_STEP_COORDINATOR_PHASES = new Set<string>([
  'validate',
  'write',
  'step',
  'wait-command',
  'wait-pause',
  'snapshot',
  'operation',
]);

const readReadingScalarValue: Reader<ReadingScalarValue> = (value, path) => {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new ProtocolError(path, 'a boolean, finite number, or null');
};

const readWriteScalarValue: Reader<WriteScalarValue> = (value, path) => {
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new ProtocolError(path, 'a boolean, finite number, or string');
};

const nonNegNumber: Reader<number> = (value, path) => {
  const n = number(value, path);
  if (n < 0) throw new ProtocolError(path, 'a non-negative finite number');
  return n;
};

function readNullableNonNegBigInt(
  f: Record<string, unknown>,
  key: string,
  path: string,
  optionalAbsent = false,
): bigint | null {
  if (optionalAbsent && (!Object.hasOwn(f, key) || f[key] === undefined)) {
    return null;
  }
  const val = nullableBigIntField(f, key, path);
  if (val !== null && val < 0n) {
    throw new ProtocolError(path, 'a non-negative integer');
  }
  return val;
}

function readNullablePosBigInt(
  f: Record<string, unknown>,
  key: string,
  path: string,
  optionalAbsent = false,
): bigint | null {
  if (optionalAbsent && (!Object.hasOwn(f, key) || f[key] === undefined)) {
    return null;
  }
  const val = nullableBigIntField(f, key, path);
  if (val !== null && val < 1n) {
    throw new ProtocolError(path, 'a positive integer');
  }
  return val;
}

function readOptionalNullableBigInt(
  f: Record<string, unknown>,
  key: string,
  path: string,
): bigint | null {
  if (!Object.hasOwn(f, key) || f[key] === undefined) return null;
  return nullableBigIntField(f, key, path);
}

const readRunSnapshotPeerStatus: Reader<RunSnapshotPeerStatus> = (value, path) => {
  if (typeof value === 'string' && VALID_RUN_SNAPSHOT_PEER_STATUSES.has(value)) {
    return value as RunSnapshotPeerStatus;
  }
  throw new ProtocolError(
    path,
    '"observed", "waiting", "not-settled", "disconnected", or "missing"',
  );
};

const readRunSnapshotPeer: Reader<RunSnapshotPeer> = (value, path) => {
  const f = object(value, path);
  return {
    status: field(f, path, 'status', readRunSnapshotPeerStatus),
    connected: field(f, path, 'connected', boolean),
    virtual_time: field(f, path, 'virtual_time', nullable(boolean)),
    step_ns: readNullableNonNegBigInt(f, 'step_ns', `${path}.step_ns`),
    sample_period_ns: readNullableNonNegBigInt(f, 'sample_period_ns', `${path}.sample_period_ns`),
    sample_ms: field(f, path, 'sample_ms', nullable(safeInteger)),
    sample_ns: nullableBigIntField(f, 'sample_ns', `${path}.sample_ns`),
    sample_seq: readNullablePosBigInt(f, 'sample_seq', `${path}.sample_seq`),
    values: field(f, path, 'values', record(readReadingScalarValue)),
    availability: field(f, path, 'availability', record(readAvailability)),
  };
};

/** Reads the answer of `GET api/runs/{run_id}/snapshot` preserving 64-bit `bigint` ns/seq fields. */
export const readRunSnapshotResponse = (
  value: unknown,
  path = 'run_snapshot',
): RunSnapshotResponse => {
  const f = object(value, path);
  const runState = field(f, path, 'run_state', string);
  if (runState !== 'paused' && runState !== 'ended') {
    throw new ProtocolError(`${path}.run_state`, '"paused" or "ended"');
  }
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    run_id: field(f, path, 'run_id', nonEmptyString),
    run_state: runState,
    sim_ms: field(f, path, 'sim_ms', nullable(safeInteger)),
    sim_ns: nullableBigIntField(f, 'sim_ns', `${path}.sim_ns`),
    time_epoch: field(f, path, 'time_epoch', nullable(uint53)),
    holding: field(f, path, 'holding', boolean),
    reason: field(f, path, 'reason', nullable(string)),
    peers: field(f, path, 'peers', record(readRunSnapshotPeer)),
  };
};

/** Reads a strict 6-key `StepWindowWire` preserving exact 64-bit `bigint` `from_ns`/`to_ns`. */
export const readStepWindowWire = (value: unknown, path = 'step_window'): StepWindowWire => {
  const f = object(value, path);
  return {
    from_ms: field(f, path, 'from_ms', safeInteger),
    to_ms: field(f, path, 'to_ms', safeInteger),
    delta_ms: field(f, path, 'delta_ms', nonNegativeInteger),
    from_ns: bigIntField(f, 'from_ns', `${path}.from_ns`),
    to_ns: bigIntField(f, 'to_ns', `${path}.to_ns`),
    initial_hold: field(f, path, 'initial_hold', boolean),
  };
};

const readStepWriteStatus: Reader<StepWriteStatus> = (value, path) => {
  if (typeof value === 'string' && VALID_STEP_WRITE_STATUSES.has(value)) {
    return value as StepWriteStatus;
  }
  throw new ProtocolError(path, '"applied", "queued", "not-applied", or "unknown"');
};

/** Reads one `StepWriteOutcomeWire` entry inside `StepAndReadResponse.{writes, staged_writes}`. */
export const readStepWriteOutcomeWire: Reader<StepWriteOutcomeWire> = (value, path) => {
  const f = object(value, path);
  return {
    status: field(f, path, 'status', readStepWriteStatus),
    peer: field(f, path, 'peer', nonEmptyString),
    name: field(f, path, 'name', string),
    value: field(f, path, 'value', optional(nullable(readWriteScalarValue), null)),
    seq: field(f, path, 'seq', nonNegativeInteger),
    applied_at_ms: field(f, path, 'applied_at_ms', optional(nullable(safeInteger), null)),
    late: field(f, path, 'late', optional(boolean, false)),
    reason: field(f, path, 'reason', optional(nullable(string), null)),
    peer_state: field(f, path, 'peer_state', optional(nullable(string), null)),
  };
};

function readPeerTimingMeta(
  f: Record<string, unknown>,
  path: string,
  optionalAbsent: boolean,
): {
  virtual_time: boolean | null;
  step_ns: bigint | null;
  step_ms: number | null;
  sample_period_ns: bigint | null;
  sample_period_ms: number | null;
} {
  return {
    virtual_time: field(
      f,
      path,
      'virtual_time',
      optionalAbsent ? optional(nullable(boolean), null) : nullable(boolean),
    ),
    step_ns: readNullableNonNegBigInt(f, 'step_ns', `${path}.step_ns`, optionalAbsent),
    step_ms: field(
      f,
      path,
      'step_ms',
      optionalAbsent ? optional(nullable(nonNegNumber), null) : nullable(nonNegNumber),
    ),
    sample_period_ns: readNullableNonNegBigInt(
      f,
      'sample_period_ns',
      `${path}.sample_period_ns`,
      optionalAbsent,
    ),
    sample_period_ms: field(
      f,
      path,
      'sample_period_ms',
      optionalAbsent ? optional(nullable(nonNegNumber), null) : nullable(nonNegNumber),
    ),
  };
}

/** Reads one discriminated `SnapshotReadingWire` entry preserving 64-bit `bigint` timestamps/sequences. */
export const readSnapshotReadingWire: Reader<SnapshotReadingWire> = (value, path) => {
  const f = object(value, path);
  const status = field(f, path, 'status', string);
  const peer = field(f, path, 'peer', nonEmptyString);
  const name = field(f, path, 'name', nonEmptyString);
  if (status === 'observed') {
    return {
      status: 'observed',
      peer,
      name,
      value: field(f, path, 'value', readReadingScalarValue),
      changed: field(f, path, 'changed', nullable(boolean)),
      availability: field(f, path, 'availability', readAvailability),
      sample_ms: field(f, path, 'sample_ms', safeInteger),
      sample_ns: bigIntField(f, 'sample_ns', `${path}.sample_ns`),
      sample_seq: readNullablePosBigInt(f, 'sample_seq', `${path}.sample_seq`),
      sample_updated: field(f, path, 'sample_updated', nullable(boolean)),
      ...readPeerTimingMeta(f, path, false),
    };
  }
  if (status === 'waiting') {
    return {
      status: 'waiting',
      peer,
      name,
      availability: field(f, path, 'availability', readAvailability),
      ...readPeerTimingMeta(f, path, true),
    };
  }
  if (status === 'ecu-disconnected' || status === 'not-settled') {
    return {
      status,
      peer,
      name,
      availability: field(f, path, 'availability', readAvailability),
      last_value: field(f, path, 'last_value', optional(readReadingScalarValue, null)),
      last_sample_ms: field(f, path, 'last_sample_ms', optional(nullable(safeInteger), null)),
      last_sample_ns: readOptionalNullableBigInt(f, 'last_sample_ns', `${path}.last_sample_ns`),
      last_sample_seq: readNullablePosBigInt(f, 'last_sample_seq', `${path}.last_sample_seq`, true),
      ...readPeerTimingMeta(f, path, true),
    };
  }
  if (status === 'missing') {
    return {
      status: 'missing',
      peer,
      name,
      reason: field(f, path, 'reason', optional(nullable(string), null)),
    };
  }
  throw new ProtocolError(
    `${path}.status`,
    '"observed", "waiting", "ecu-disconnected", "not-settled", or "missing"',
  );
};

const readStepAndReadInlineError: Reader<StepAndReadInlineError> = (value, path) => {
  const f = object(value, path);
  const outcome = field(f, path, 'outcome', string);
  if (outcome !== 'unknown') {
    throw new ProtocolError(`${path}.outcome`, '"unknown"');
  }
  return {
    code: field(f, path, 'code', nonEmptyString),
    message: field(f, path, 'message', nonEmptyString),
    outcome: 'unknown',
  };
};

const readStepCoordinatorPhase: Reader<StepCoordinatorPhase> = (value, path) => {
  if (typeof value === 'string' && VALID_STEP_COORDINATOR_PHASES.has(value)) {
    return value as StepCoordinatorPhase;
  }
  throw new ProtocolError(path, 'a valid StepCoordinatorPhase');
};

/** Reads structured `StepAndReadErrorDetail` restoring `time.{from_ns, to_ns}` as `bigint`. */
export const readStepAndReadErrorDetail = (
  value: unknown,
  path = 'error.detail',
): StepAndReadErrorDetail => {
  const f = object(value, path);
  const detail: StepAndReadErrorDetail = {
    mutated: field(f, path, 'mutated', boolean),
    reason: field(f, path, 'reason', optional(nullable(string), null)),
    operation: field(
      f,
      path,
      'operation',
      optional(
        nullable((v, p) => readOperationReport(v, p)),
        null,
      ),
    ),
    phase: field(f, path, 'phase', optional(nullable(readStepCoordinatorPhase), null)),
  };
  if (f['stage'] !== undefined) {
    detail.stage = field(f, path, 'stage', nullable(string));
  }
  if (f['instance'] !== undefined) {
    detail.instance = field(f, path, 'instance', nullable(nonEmptyString));
  }
  if (f['run_id'] !== undefined) {
    detail.run_id = field(f, path, 'run_id', nullable(nonEmptyString));
  }
  if (f['time_epoch'] !== undefined) {
    detail.time_epoch = field(f, path, 'time_epoch', nullable(uint53));
  }
  if (f['time'] !== undefined) {
    detail.time = field(f, path, 'time', nullable(readStepWindowWire));
  }
  return detail;
};

/** Reads the answer of `POST api/runs/{run_id}/step-and-read` preserving 64-bit `bigint` fields. */
export const readStepAndReadResponse = (
  value: unknown,
  path = 'step_and_read',
): StepAndReadResponse => {
  const f = object(value, path);
  const status = field(f, path, 'status', string);
  if (status !== 'ok' && status !== 'partial') {
    throw new ProtocolError(`${path}.status`, '"ok" or "partial"');
  }
  const nestedWrites = record(record(readStepWriteOutcomeWire));
  return {
    status,
    instance: field(f, path, 'instance', nonEmptyString),
    run_id: field(f, path, 'run_id', nonEmptyString),
    time_epoch: field(f, path, 'time_epoch', uint53),
    all_writes_applied: field(f, path, 'all_writes_applied', boolean),
    time: field(f, path, 'time', readStepWindowWire),
    writes: field(f, path, 'writes', nestedWrites),
    readings: field(f, path, 'readings', record(readSnapshotReadingWire)),
    staged_writes: field(f, path, 'staged_writes', nullable(nestedWrites)),
    operation: field(
      f,
      path,
      'operation',
      nullable((v, p) => readOperationReport(v, p)),
    ),
    error: field(f, path, 'error', nullable(readStepAndReadInlineError)),
  };
};
