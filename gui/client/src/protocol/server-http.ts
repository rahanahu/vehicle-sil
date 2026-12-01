/**
 * HTTP API (`api/*`) request/response shapes and readers decided by the GUI server.
 */

import {
  Open,
  array,
  boolean,
  field,
  integer,
  nullable,
  number,
  object,
  optional,
  string,
  version,
} from './read';
import { CheckResult, readCheckResult } from './launcher';
import {
  AfterScenario,
  PROTOCOL_VERSION,
  ServerProblem,
  nonEmptyString,
  nonNegativeInteger,
  readServerProblem,
} from './server-common';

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
  max_frames: 20_000,
  max_frames_per_network: 10_000,
  max_bytes: 8 * 1024 * 1024,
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
  /**
   * Whether variables could be read and written if a run started now (the launcher has a Control Server and the GUI
   * server has gRPC), and why not (shown in English, unchanged).
   */
  variables: { available: boolean; reason: string | null };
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
  const variables = field(f, path, 'variables', object);
  return {
    version: field(f, path, 'version', string),
    instance: field(f, path, 'instance', string),
    root: field(f, path, 'root', string),
    initial_file: field(f, path, 'initial_file', nullable(string)),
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
    variables: {
      available: field(variables, `${path}.variables`, 'available', boolean),
      reason: field(variables, `${path}.variables`, 'reason', nullable(string)),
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
  connect?: Record<string, string>;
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
  /** Number of steps (`set`) in the YAML. */
  steps: number;
  /** Finalized end virtual time (ms) of the run once ended, or null while running / unavailable. */
  end_ms: number | null;
  /** Scenario YAML. null while no write has been applied yet. */
  yaml: string | null;
}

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
    steps: field(r, path, 'steps', nonNegativeInteger),
    end_ms: field(r, path, 'end_ms', optional(nullable(nonNegativeInteger), null)),
    yaml: field(r, path, 'yaml', nullable(string)),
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

/** Takes the launcher's check result out of the answer to POST api/check (and POST api/describe). */
export const readCheckResponse = (value: unknown): CheckResult =>
  field(object(value, 'response'), 'response', 'check', readCheckResult);

/** Body of POST api/run. */
export interface RunRequest extends CheckRequest {
  /** Simulation seconds per wall-clock second, or `max`; left out: as the configuration file says. */
  speed?: number | 'max';
  /** true: stand still at 0 until a resume or step; left out: no. */
  start_paused?: boolean;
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
  | { command: 'step'; ms: number }
  /** Runs on and pauses at at_ms (0 to limits.step_ms_max; the launcher rounds up to a multiple of the time step). */
  | { command: 'run_until'; at_ms: number }
  | { command: 'speed'; value: number | 'max' }
) & {
  /**
   * A whole number from 0 to 2^53 of the sender's choice. The launcher returns it as `id` of the command event that
   * answers this command, so the sender tells that answer from the answers to other commands. Needs a launcher with
   * the feature `state`.
   */
  id?: number;
};

/** Answer of POST api/time: the run_id of the run it was sent to, and the command passed to the launcher. */
export interface TimeAnswer {
  run_id: string;
  command: TimeCommandName;
  /** The `id` the request had (null if none). */
  id: number | null;
}

export const readTimeResponse = (value: unknown): TimeAnswer => {
  const path = 'response';
  const f = object(value, path);
  const command = field(f, path, 'command', object);
  return {
    run_id: field(f, path, 'run_id', nonEmptyString),
    command: field(command, `${path}.command`, 'command', string) as TimeCommandName,
    id: field(command, `${path}.command`, 'id', optional(nullable(integer), null)),
  };
};

/** Answer of `api/write`. */
export interface WriteAnswer {
  run_id: string;
  /** Operation number. The result arrives in `operation` notifications. */
  operation: number;
}

export const readWriteResponse = (value: unknown): WriteAnswer => {
  const f = object(value, 'response');
  return {
    run_id: field(f, 'response', 'run_id', nonEmptyString),
    operation: field(f, 'response', 'operation', integer),
  };
};
