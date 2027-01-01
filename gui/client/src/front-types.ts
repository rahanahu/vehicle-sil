import { copyConnectMap, type ConnectSelection } from './protocol/connect';
import type { AbortSignalLike } from './abort-signal';
import type { ManualInputs } from './manual-inputs';
import type { LaunchDraft, LaunchDraftOptions } from './launch-draft';
import type { SpeedPreference, SpeedPreferenceOptions } from './speed-preference';
// Shapes of the front door (`connect()` in front.ts). Data fields use the wire's names (snake_case: the same words as
// the launcher's `state` event and the GUI server's `allowed`); functions use JavaScript's (`forceStop`, `runUntil`).
import type { CanSnapshot, CanWatchOptions } from './can-types';
import type { J1939DaKind } from './can-j1939';
import type { RunTarget } from './run-target';
import type {
  AfterScenario,
  CanJ1939MessageItem,
  CanJ1939MessageStatus,
  CanJ1939Transport,
  CanMonitorResponse,
  CanMonitorStartRequest,
  CanQueryFrameItem,
  CanRequestOptions,
  CanRetention,
  CheckResult,
  CheckScenarioParam,
  ConfigList,
  ConfigText,
  DashboardResponse,
  DirectList,
  DirectPreparation,
  DirectRequestOptions,
  DirectSelection,
  DirectStarted,
  DirectStatus,
  DirectStopRequest,
  DirectStopResponse,
  SavedConfig,
  Finding,
  Open,
  OutsideState,
  Recording,
  RetainedTimelineSummary,
  RunEnd,
  RuntimeStatus,
  ScenarioFile,
  ScenarioSaveRequest,
  ScenarioSaveResponse,
  ScenarioStatus,
  ScenarioStep,
  VariableAvailability,
  XlExpectation,
} from './protocol-public';
import type {
  ValueCondition,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
} from './variable-state';
import type {
  OperationView,
  VariableInfo,
  VariablePeer,
  VariableRef,
  VariableValue,
  WriteAppliedWaitOptions,
  WriteTargetRef,
} from './variable-data-types';
import type { Readable, SubscribeOptions } from './values';

import type { Reason } from './session-state';

/** A reason: a code that stays the same and one English sentence (defined with the session copy, which reads them too). */
export type { Reason };

/** How the page stands with the GUI server. */
export type Link = 'connecting' | 'online' | 'offline' | 'rejected' | 'incompatible';

/**
 * Where the run stands. `starting`: a start is on its way (this page's or another page's) or the launcher has not
 * begun; `waiting`: the launcher waits for the participants to join (phase `waiting`; a run held before the first step with start_paused is `paused`); `ended`: the
 * run has a result; `crashed`: the launcher ended without one.
 */
export type RunState =
  'none' | 'starting' | 'waiting' | 'running' | 'paused' | 'stopping' | 'ended' | 'crashed';

/**
 * How a run ended, as the launcher's result says (`end`). `crashed` is the client's own: the launcher ended without
 * writing a result. A launcher newer than this library may write a value that is not listed.
 */
export type EndKind = RunEnd | 'crashed';

/** The result of the last run. */
export interface FrontResult {
  /** null when nothing was started: the check failed, or the file or the command line could not be used. */
  end: EndKind | null;
  /** The scenario's verdict (null for a run without a scenario). */
  scenario: ScenarioStatus | null;
  /**
   * Whether the run succeeded, as the launcher's result says (`ok`: its exit code is 0). A stop by the operator is a
   * success, unless it cut a scenario short (the scenario has no verdict then).
   */
  ok: boolean;
  /** One English sentence for a person, as the launcher wrote it. */
  message: string;
}

/** Structural AbortSignal contract usable in both DOM and headless Node TypeScript environments. */
export type { AbortSignalLike };

/** Options for `front.canMonitor.ready()` and `GuiClient.waitCanMonitorReady()`. */
export interface CanMonitorReadyOptions {
  /** Maximum time to wait for `monitor.state === 'recording'` (ms; default `DEFAULT_TIMEOUT_MS` = 30_000). */
  timeoutMs?: number | undefined;
  /** Optional abort signal cancelling the readiness wait immediately. */
  signal?: AbortSignalLike | undefined;
}

/** Options for `front.canMonitor.start()` and `GuiClient.startCanMonitor()`. */
export interface CanMonitorStartOptions extends CanRequestOptions {
  /** When `true`, waits until the started CAN monitor reaches `state === 'recording'` (rejecting on `'failed'` or `'ended'`). */
  waitReady?: boolean | undefined;
  /** Timeout for the readiness wait when `waitReady: true` (ms; default `DEFAULT_TIMEOUT_MS`). */
  readyTimeoutMs?: number | undefined;
}

/** Options accepted by `watch()`. */
export interface WatchCallOptions {
  /** Automatically stops watching when aborted. */
  readonly signal?: AbortSignalLike | undefined;
}

/** Common transport-free connection options shared across `connect()`, `createFront()`, `createFrontWithTransport()`, and `createClient()`. */
export interface PublicConnectionOptions {
  /**
   * URL of the GUI server (`http://127.0.0.1:<port>/`: the URL the server printed, without `#token=...`).
   * Optional in browser pages served by the GUI server; required in Node.
   */
  baseUrl?: string | undefined;
  /**
   * The token (what follows `#token=` in the URL the server printed), if required. A function is called each time the
   * token is used. Omit or return null when connecting to a server started with `--no-auth`.
   */
  token?: string | null | (() => string | null) | undefined;
  /**
   * Origin to send with POST and the WebSocket handshake. Not needed in browsers, which add it themselves. In Node,
   * the origin of baseUrl is sent if omitted.
   */
  origin?: string | undefined;
  /** How long to wait for the answer to a time command (ms; default ANSWER_TIMEOUT_MS). */
  answerTimeoutMs?: number | undefined;
  /**
   * Interval for batching incoming WebSocket notifications (ms; finite number `0..1000`, default `BATCH_MS` = 100).
   * `0` flushes each turn's messages on a microtask.
   */
  batchMs?: number | undefined;
  /**
   * Default interval for variable watches created through this connection (ms; finite number `20..60_000`, default
   * `WATCH_PERIOD_MS` = 100).
   */
  watchPeriodMs?: number | undefined;
  /** Receives errors thrown by subscribers. The default prints to `console.error`. */
  onError?: ((error: unknown) => void) | undefined;
  /** Compile-time guard: rejects `URL` instances and `{ href }` objects; pass a URL string (`url.href`) or `{ baseUrl: url.href }`. */
  readonly href?: never;
}

/** Options accepted by `createFront()`. */
export interface CreateFrontOptions extends PublicConnectionOptions {
  /**
   * Automatically open the WebSocket and load `/api/app` (retrying `/api/app` on reconnect).
   * Defaults to `true`. Pass `false` only when deferring connection.
   */
  readonly autoConnect?: boolean | undefined;
  /** Closes the created `Front` automatically when aborted. */
  readonly signal?: AbortSignalLike | undefined;
  /** Compile-time guard: `createFront()` is synchronous; use `await connect()` to wait for initial sync. */
  readonly waitForSync?: never;
  /** Compile-time guard: custom HTTP transport requires `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`. */
  readonly http?: never;
  /** Compile-time guard: custom WebSocket transport requires `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`. */
  readonly socket?: never;
}

/** Snapshot taken when a user begins an input. Keep it through confirmation or release. */
export interface RunInputPin {
  readonly target: Readonly<RunTarget> | null;
  readonly ready: boolean;
}

/** DOM-independent input lifetime tracker tied to one `Front`. */
export interface RunInputLifetime {
  capture(): RunInputPin;
  /** Checks the original run or idle baseline and connection. Use 'point' for edits tied to a pause. */
  isCurrent(pin: RunInputPin | null, scope?: 'run' | 'point'): pin is RunInputPin;
  /** Checks run identity across reconnects, for operations whose contract permits it. */
  isSameRun(pin: RunInputPin | null): pin is RunInputPin;
}

/** Options of `connect()`: transport-free `PublicConnectionOptions` plus `waitForSync`, `timeoutMs`, and `signal`. */
export interface ConnectOptions extends PublicConnectionOptions {
  /** URL of the GUI server (`http://127.0.0.1:<port>/`). Required in Node; optional in GUI-server-hosted browser pages. */
  baseUrl: string;
  /** When true (default), `connect()` waits for initial WebSocket sync (`status.link === 'online'`) before resolving. */
  waitForSync?: boolean | undefined;
  /** Total deadline (ms) covering `/api/app` and initial sync wait (default: `answerTimeoutMs` or 15 s). */
  timeoutMs?: number | undefined;
  /** Cancels `connect()` and closes the temporary `Front` before rejecting with `ActionError('aborted', ...)`. */
  signal?: AbortSignalLike | undefined;
  /** Compile-time guard: custom HTTP transport requires `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`. */
  readonly http?: never;
  /** Compile-time guard: custom WebSocket transport requires `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`. */
  readonly socket?: never;
}

/** Alias for `CreateFrontOptions` aligned with the v0.13 connection options contract. */
export type FrontConnectionOptions = CreateFrontOptions;

/** Live CAN trace stream exposed on `front.can`: `Readable<CanSnapshot>` plus `state()`, `watch()`, and `clear()`. */
export interface FrontCan extends Readable<CanSnapshot> {
  /** Returns the current immutable CAN trace snapshot (same source as `get()`). */
  state(): CanSnapshot;
  /** Subscribes to snapshot changes (supports `immediate` and `signal`). Returns an unsubscribe function. */
  subscribe(listener: (snapshot: CanSnapshot) => void, options?: SubscribeOptions): () => void;
  /** Opts in to live CAN frame streaming over WebSocket. */
  watch(options?: CanWatchOptions): () => void;
  /** Clears the client-side frame buffer without unwatching or rewinding `latestSeq`. */
  clear(): void;
}

/** Standalone external CAN monitor operations exposed on `front.canMonitor`. */
export interface FrontCanMonitor {
  /** Returns current or last standalone external CAN monitor summary (`GET api/can-monitor`). */
  status(): Promise<CanMonitorResponse>;
  /** Attaches a passive standalone CAN monitor to a local external SIL Kit registry (`POST api/can-monitor`). */
  start(
    request: CanMonitorStartRequest,
    options?: CanMonitorStartOptions,
  ): Promise<CanMonitorResponse>;
  /** Waits until the standalone external CAN monitor reaches `state === 'recording'`. */
  ready(options?: CanMonitorReadyOptions): Promise<CanMonitorResponse>;
  /** Disconnects the active standalone external CAN monitor (`POST api/can-monitor/stop`). */
  stop(): Promise<CanMonitorResponse>;
}

/**
 * Standalone Direct Vector XL diagnostics operations exposed on `front.direct`.
 * Server-scoped (`DirectXlOwner` + `DirectCatalog`) and independent of SIL Runs.
 * Never auto-retries mutating calls; failures do not write to `front.status.problem`.
 */
export interface FrontDirect {
  /** Lists administrator-approved direct diagnostic candidates without launching any tool (`GET api/direct/candidates`). */
  candidates(options?: DirectRequestOptions): Promise<DirectList>;
  /** Returns all outstanding direct diagnostic targets including starting, stopping, and unreleased (`GET api/direct`). */
  status(options?: DirectRequestOptions): Promise<DirectStatus>;
  /** Runs live discovery for one approved candidate and returns a one-shot channel list (`POST api/direct/prepare`). */
  prepare(selection: DirectSelection, options?: DirectRequestOptions): Promise<DirectPreparation>;
  /** Consumes a prepared channel selection once and starts the direct diagnostic executable (`POST api/direct/start`). */
  start(selection: DirectSelection, options?: DirectRequestOptions): Promise<DirectStarted>;
  /** Stops the exact displayed direct diagnostic targets on `instance` (`POST api/direct/stop-all`). */
  stopAll(request: DirectStopRequest, options?: DirectRequestOptions): Promise<DirectStopResponse>;
}

/** What a screen shows as the state (discrete values only; the time is in `clock`). */
export interface FrontStatus {
  link: Link;
  run: RunState;
  /** The server's run identifier (`run_id`) of the active, starting (once answered), or last run; null before any run. */
  readonly run_id: string | null;
  /**
   * Pinning target `{ instance, run_id }` of the current or last known session (including while `'stopping'`,
   * when `front.run.current()` is `null`), or `null` before any run/instance is known.
   */
  readonly target: RunTarget | null;
  /** The configuration file of the run (the last one if none is running); the start-up file when there has been no run. */
  file: string | null;
  /** Set while `run` is `ended` or `crashed`. */
  result: FrontResult | null;
  /** The one problem to tell the user now (null if none). The connection comes first; then the newer of the launcher's crash, the last action's failure and a failed run. */
  problem: Reason | null;
}

/** Whether the run keeps to its speed. */
export type Pacing = 'not-paced' | 'on-time' | 'late';

/** Time and speed (changes often, so it is apart from `status`). */
export interface FrontClock {
  /** Virtual time (ms); null until the first time event. */
  sim_ms: number | null;
  /** The speed that was asked for. */
  speed: number | 'max' | null;
  /** The speed over about the last second; null while paused or just started. */
  actual_speed: number | null;
  pacing: Pacing;
}

/** Whether one operation can be used now. `ok` is for a button: it is false also when the operation would change nothing. */
export interface Control {
  ok: boolean;
  /** Why not (null if ok). */
  reason: Reason | null;
  /** The operation is accepted, but something is worth knowing first (null if none). */
  caution: Reason | null;
}

/** What each operation can do now. Built from the launcher's `state` and the GUI server's `allowed`. */
export interface FrontControls {
  start: Control;
  stop: Control;
  force_stop: Control;
  pause: Control;
  resume: Control;
  step: Control & { min_ms: number; max_ms: number };
  run_until: Control;
  /** `fastest`: whether the speed `'max'` is accepted besides the numbers from `min` to `max`. */
  speed: Control & { min: number; max: number; fastest: boolean };
  /** Whether the launcher currently accepts variable writes (`state.allowed.write` with connection and run). */
  write: Control;
  /**
   * `saveConfig()`, from the GUI server's `allowed.save` (`save-disabled`: started with `--no-save`). `caution`
   * `command-changes-allowed`: the server also saves edits that change the commands that run, and new files; show it
   * near the save button. Whether one edit is saved is the server's answer to it, not this.
   */
  save: Control;
}

/** The operations that have a control. */
export type OperationName = keyof FrontControls;

/** The progress of the scenario of the run. */
export interface FrontScenario {
  file: string;
  name: string | null;
  /** Selected case name, if any. */
  case?: string | null;
  /** Resolved parameters of the scenario, if any. */
  params?: readonly CheckScenarioParam[];
  status: ScenarioStatus | null;
  handed_over: boolean;
  over_at_ms: number | null;
  steps: readonly ScenarioStep[];
}

/**
 * An action that did not go through. `refused`: the owner said no (nothing happened). `unknown`: it may have been
 * done (no answer, an answer that cannot be tied to the command, interrupted before it arrived): look at `status` and
 * `clock` before sending it again.
 */
export class ActionError extends Error {
  constructor(
    /** A code that stays the same: the owner's `reason` (`not-paused`, `check-failed`, ...) or the client's (`busy`, `no-answer`, `interrupted`, `timeout`, ...). */
    readonly code: string,
    message: string,
    readonly outcome: 'refused' | 'unknown',
    /** For `check-failed`: the findings of the check that refused the start. */
    readonly findings: readonly Finding[] = [],
    /** Optional structured `detail` from the server's error response (`codec-conflict`, `invalid-codec`, etc.). */
    readonly detail?: unknown,
    /** Associated write `OperationView` when a write sequence number was assigned (`null` otherwise). */
    readonly operation: OperationView | null = null,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

/**
 * What a start asks for: the keys of the request file (`schema/run-request.schema.json`), with its names and value
 * forms. A choice that is not made is left out of the object: there is no null.
 */
export interface Intent {
  /** The format of the request file: 1, or left out (the client adds none). */
  vehicle_sil_run_request?: 1;
  disable?: string[];
  enable?: string[];
  manual?: string[];
  /**
   * A `path` of `scenarios()` (relative to the root of the GUI server, as the list gives it; the server turns it into
   * the path the request file needs, which is relative to the configuration file's directory). Do not compose it.
   */
  scenario?: string;
  /** The named case of the scenario (`cases:`). Requires `scenario`. */
  case?: string;
  /** What to do once the scenario passes (`stop`, or `pause` to hand over to manual control). */
  after_scenario?: AfterScenario;
  /** Extra signals (`<participant>.<variable>`) to record on the timeline independent of scenario assertions. */
  record?: string[];
  /**
   * Virtual milliseconds to keep recording sampled signals after a scenario assertion/timeout failure (1..600000).
   * Only takes effect when `scenario` is specified (refused on a run without a scenario).
   */
  record_after_fail_ms?: number;
  /** true: record virtual-timestamped structured ECU events (`Ecu::log` / `Agent::log`) on the timeline. */
  record_events?: boolean;
  /** true: record virtual-timestamped CAN frames passively observed on configured CAN networks on the timeline. */
  record_can?: boolean;
  /** Maximum byte budget for the C++ CAN ring buffer / `.canlog` file (`65_536 .. 4_294_967_296`). */
  can_max_bytes?: number;
  variant?: string;
  params?: Record<string, string | number | boolean>;
  speed?: number | 'max';
  start_paused?: boolean;
  /** Exact virtual time at which to stop. Omit for no automatic stop. */
  stop_at_ms?: number;
  /** Wall-clock milliseconds of lateness before a paced step counts as late. */
  late_tolerance_ms?: number;
  strict?: boolean;
  /**
   * Network name to where it is connected outside the simulation. Pass a scalar target `value` that `connections()`
   * gave with `usable` true (or `'none'` for SIL Kit only, the same as leaving the network out), or for Ethernet an
   * `EthernetConnect` object `{ physical?, virtual? }` selecting physical and/or virtual NICs independently (omitted
   * sides stay disconnected). The server refuses any target that its last list of that network did not give
   * (`target-not-listed`).
   */
  connect?: Record<string, ConnectSelection>;
  /**
   * With external connections, `realtime` is the default policy. It uses 1x when speed is omitted and
   * refuses pausing and stepping. Choose `free` to allow those operations.
   */
  time_policy?: Open<'realtime' | 'free'>;
}

/** Vector XL target kind (`virtual` or `physical`). */
export type XlTargetKind = 'virtual' | 'physical';

/** Verified Vector XL channel identity extracted from `POST api/connections`. */
export interface XlChannelIdentity {
  readonly target: XlTargetKind;
  readonly number: number;
  readonly expect_xl: XlExpectation;
}

export type { XlExpectation };

/** A place where a network can be connected, as the bridge of one backend listed it. */
export interface ConnectTarget {
  /** The bridge's backend (`packet`, `tap`, `socketcan`, `npcap`, ...); null if the list did not say. */
  backend: string | null;
  /** What `connect` gives the network. */
  value: string;
  label: string;
  /** One English line from the bridge (state, and a device in use by another bridge). */
  detail: string;
  /** false: it cannot be chosen; `reason` says why. */
  usable: boolean;
  reason: string | null;
  /** Verified Vector XL channel identity (`backend === 'xl'` CAN listings only; omitted if invalid/ambiguous). */
  readonly xl?: XlChannelIdentity | undefined;
}

/** A backend whose bridge could not list (it is missing on this computer, or it failed). */
export interface ConnectListError {
  backend: string | null;
  /** The launcher's English sentence. */
  error: string;
}

/** One entry of `connections()`: a target, or a backend that has no list. */
export type ConnectEntry = ConnectTarget | ConnectListError;

/**
 * A network connected outside the simulation in the run (`outside[]` of the launcher's `state`), with the counts of its
 * `outside` events.
 */
export interface Outside {
  network: string;
  target: string | null;
  /** The explicit host-side Ethernet target, when one was selected. */
  virtual_target?: string;
  /** The bridge (`bridge.<network>`). */
  participant: string | null;
  /** Ethernet: `up`, `down` or `unknown` (null before the bridge has said). */
  link: OutsideState['link'];
  /** CAN: `active`, `passive`, `bus-off` or `unknown` (null for Ethernet, or before the bridge has said). */
  bus: OutsideState['bus'];
  /** `ok`, `interrupted` or `degraded`. */
  condition: OutsideState['condition'];
  /** Codes, in the launcher's order (empty when the condition is ok). */
  reasons: readonly string[];
  /** Frames went to the bus and nothing came back for 10 s (apart from `condition`, which can still be `ok`). */
  nothing_received: boolean;
  /** Frames the bridge sent to the bus so far; null until an `outside` event has arrived on this page. */
  to_outside: number | null;
  /** Frames that came from a device on the bus so far; null until an `outside` event has arrived on this page. */
  from_outside: number | null;
  /** Present and `'bridge'` for a `role: bridge` participant surfaced from `check.raw.time_lock.because`. */
  role?: 'bridge';
  /** Present on `role: 'bridge'` rows: whether the external time policy restricts pausing and stepping. */
  time_locked?: boolean;
}

/** One variable write entry accepted in Step-0 `options.parameters`. */
export type VariableWrite =
  | { readonly peer: string; readonly name: string; readonly value: WriteValue }
  | { readonly variable: string; readonly value: WriteValue };

/** Step-0 parameter values passed to `front.run.start(..., { parameters })`. */
export type StagedParameterInput = FlatVariableWrites | readonly VariableWrite[];

/** Options for `front.run.start(intent, options)`. */
export interface RunStartOptions {
  readonly file?: string | undefined;
  /** Explicit Vector XL channel pins (`network -> [hw_type, hw_index, serial, hw_channel]`, sent only on `POST api/run`). */
  readonly expect_xl?: Readonly<Record<string, XlExpectation>> | undefined;
  /** Step-0 `role: parameter` writes accepted/queued while `holding` at `t = 0` (`run.staged_operation`); application settles on the first virtual-time advance (`t = 0` `on_step_begin`). */
  readonly parameters?: StagedParameterInput | undefined;
  /**
   * `'accepted'` (default): resolves as soon as both `POST api/run` Ack and WebSocket `session` registration match the started `(instance, run_id)`
   * (safe for fast-finishing scenario runs and `manual` participant waits).
   * `'ready'`: waits for the same run and its variable catalog (ready/off). With `start_paused: true`,
   * it also waits for the launcher's actual stop point on the same connection. Otherwise the run must
   * reach `'running'` or `'paused'`.
   */
  readonly waitUntil?: 'accepted' | 'ready' | undefined;
  readonly signal?: AbortSignalLike | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Options for `run.ready(options)`. */
export interface RunReadyOptions extends UntilOptions<FrontStatus> {
  /** When `true` (default), also waits until the run's variable catalog is `'ready'`. */
  readonly waitForVariables?: boolean | undefined;
}

/** Status projection scoped permanently to one `RunHandle` (`'replaced'` once another run takes over). */
export type RunHandleState = RunState | 'replaced';

/** Reactive status snapshot of a specific `RunHandle` (`run.status.get()`). */
export interface RunHandleStatus {
  readonly link: Link;
  readonly state: RunHandleState;
  readonly active: boolean;
  readonly sim_ms: number | null;
  readonly paused: boolean;
  readonly result: FrontResult | null;
  readonly timeline_url: string | null;
  readonly problem: Reason | null;
}

/** Options for time and stop actions on `RunHandle` (target is permanently pinned to `run.target`). */
export interface RunActionOptions {
  readonly signal?: AbortSignalLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly target?: never;
  readonly instance?: never;
  readonly run_id?: never;
}

/** Options for `run.variable(ref).writeLatest()` (`target` is permanently pinned to `run.target`). */
export type RunVariableWriteLatestOptions = Omit<VariableWriteLatestOptions, 'target'> & {
  readonly target?: never;
};

/** Options for `run.enqueueVariables()` (`target` is permanently pinned to `run.target`). */
export type RunWriteOptions = Omit<FrontWriteOptions, 'target'> & {
  readonly target?: never;
};

/** Options for `run.writeVariables()` (`target` is permanently pinned to `run.target`). */
export type RunWriteAppliedOptions = Omit<FrontWriteAppliedOptions, 'target'> & {
  readonly target?: never;
};

/**
 * Reactive variable handle permanently pinned to one `RunHandle` (`run.variable(ref)`).
 * Both reads and writes are permanently pinned to `run.target`: when another run replaces `run.target`,
 * upstream subscriptions are torn down and values from the newer run never leak into this handle.
 */
export interface RunVariable extends Readable<VariableView> {
  readonly target: RunTarget;
  readonly subscribe: (
    listener: (value: VariableView) => void,
    options?: VariableSubscribeOptions,
  ) => () => void;
  writeLatest(value: WriteValue, options?: RunVariableWriteLatestOptions): void;
  enqueue(value: WriteValue, options?: RunWriteOptions): Promise<QueuedWrite>;
  write(value: WriteValue, options?: RunWriteAppliedOptions): Promise<WriteResult>;
  bindRange(input: RangeInputLike, options?: BindRangeOptions): () => void;
}

/**
 * Ref-counted, lazy-subscribing handle permanently pinned to one `(instance, run_id)` simulation run.
 * Mutating operations on an ended or replaced `RunHandle` reject before sending any HTTP request
 * (`'session-changed'` / `'not-running'`); `forceStop()` remains permitted while `'stopping'`.
 */
export interface RunHandle {
  readonly instance: string;
  readonly run_id: string;
  readonly target: RunTarget;
  readonly file: string | null;
  /** True only while this run is `'starting' | 'waiting' | 'running' | 'paused'` (`false` on `'stopping' | 'ended' | 'crashed' | 'replaced'`). */
  readonly active: boolean;
  readonly timeline_url: string | null;
  /** Step-0 parameter write operation queued when started with `{ parameters }`, or `null`. */
  readonly staged_operation: FrontQueuedOperation | null;
  /** Ref-counted lazy `Readable` (zero upstream listeners while unsubscribed). */
  readonly status: Readable<RunHandleStatus>;
  readonly time: {
    pause(options?: RunActionOptions): Promise<void>;
    resume(options?: RunActionOptions): Promise<void>;
    step(ms: number, options?: RunActionOptions): Promise<StepWindow>;
    runUntil(atMs: number, options?: RunActionOptions): Promise<StepWindow>;
    setSpeed(value: number | 'max', options?: RunActionOptions): Promise<void>;
  };
  ready(options?: RunReadyOptions): Promise<FrontStatus>;
  done(options?: UntilOptions<FrontStatus>): Promise<FrontResult>;
  stop(options?: RunActionOptions): Promise<void>;
  /**
   * Forces immediate termination of this pinned `(instance, run_id)` without waiting for participants.
   * Permitted while `status.get().state` is `'starting' | 'waiting' | 'running' | 'paused' | 'stopping'`.
   */
  forceStop(options?: RunActionOptions): Promise<void>;
  /**
   * Starts or restarts one registered participant inside this pinned run (`POST api/runs/{run_id}/peers/start`).
   * Never auto-retries or speculatively mutates local peer state.
   */
  startPeer(peer: string, options?: PeerStartOptions): Promise<PeerStartResult>;
  /**
   * Stops one running participant inside this pinned run (`POST api/runs/{run_id}/peers/stop`), pinned to
   * `{ incarnation, connection_id }` (captured once at call time unless supplied explicitly in `options.peerTarget`).
   * Never rebinds to a newer generation or auto-retries.
   */
  stopPeer(peer: string, options?: PeerStopOptions): Promise<PeerStopResult>;
  /** Returns a reactive `RunVariable` handle whose reads and writes are permanently pinned to `this.target`. */
  variable(ref: string | VariableRef): RunVariable;
  enqueueVariables(
    writes: FlatVariableWrites,
    options?: RunWriteOptions,
  ): Promise<FrontQueuedOperation>;
  writeVariables(
    writes: FlatVariableWrites,
    options?: RunWriteAppliedOptions,
  ): Promise<OperationView>;
  /**
   * Reads an authoritative paused-point (or retained post-end) variable snapshot (`GET api/runs/{run_id}/snapshot`).
   * Variable snapshots are retained only while this run remains the server's current/most-recent session
   * (`status.get().state !== 'replaced'`). Once a subsequent run starts, `readSnapshot()` rejects with
   * `'session-changed'` (0 HTTP), whereas `queryCanWindow()` remains available across up to 4 retained `.canlog` runs.
   */
  readSnapshot<const R extends VariableRefMap>(
    read: R,
    options?: QueryWindowOptions,
  ): Promise<ReadSnapshotResult<R>>;
  /**
   * Coordinates an unsettled pre-read (only when known `read` targets exist), optional `writes`, conditional virtual-time
   * advance (`stepMs` or `runUntilMs`), exact stop confirmation, settled post-read, and write settlement in 1 HTTP call.
   * Uses immediate non-queued bidirectional exclusion against normal writes (already-`queued` writes awaiting ECU step
   * application are allowed; new normal writes during execution are rejected on all keys without auto-resending).
   */
  stepAndRead<const O extends StepAndReadInput>(
    options: O,
  ): Promise<StepAndReadResult<PropOf<O, 'read'>, PropOf<O, 'writes'>>>;
  /** Queries real CAN frames or reconstructed J1939 messages in `window` with nanosecond `bigint` precision. */
  queryCanWindow(
    window: CanWindowRange,
    filter: CanJ1939WindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'j1939'>>;
  queryCanWindow(
    window: CanWindowRange,
    filter?: CanFramesWindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'frames'>>;
  queryCanWindow(
    window: CanWindowRange,
    filter: CanWindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'frames'> | CanWindowResult<'j1939'>>;
  /** Fetches the recorded timeline JSON document of this specific run. */
  timeline(options?: { readonly signal?: AbortSignalLike | undefined }): Promise<unknown>;
}

/** Configured timing metadata of an ECU participant attached to `SnapshotReading`. */
export interface PeerTimingMetadata {
  readonly virtual_time: boolean | null;
  readonly step_ns: bigint | null;
  readonly step_ms: number | null;
  readonly sample_period_ns: bigint | null;
  readonly sample_period_ms: number | null;
}

/** Authoritative paused-point reading of one variable (`readSnapshot()` / `stepAndRead()`). */
export type SnapshotReading =
  | (PeerTimingMetadata & {
      readonly status: 'observed';
      readonly peer: string;
      readonly name: string;
      readonly value: VariableValue;
      /** `boolean` when compared against the unsettled pre-read of this `stepAndRead()` call, otherwise `null` (no cross-step/cross-tab history cache). */
      readonly changed: boolean | null;
      /** Availability state known by the Hub at the time of this read (not a proof of all-task completion). */
      readonly availability: VariableAvailability;
      readonly sample_ms: number;
      readonly sample_ns: bigint | null;
      readonly sample_seq: bigint | null;
      /** `true` if `sample_seq` (or timestamp fallback) from the same source advanced since this `stepAndRead()` pre-read, `false` if unchanged, `null` when uncomparable. */
      readonly sample_updated: boolean | null;
    })
  | (PeerTimingMetadata & {
      readonly status: 'waiting';
      readonly peer: string;
      readonly name: string;
      readonly availability: VariableAvailability;
    })
  | (PeerTimingMetadata & {
      readonly status: 'ecu-disconnected';
      readonly peer: string;
      readonly name: string;
      readonly last_value: VariableValue;
      readonly last_sample_ms: number | null;
      readonly last_sample_ns: bigint | null;
      readonly last_sample_seq: bigint | null;
    })
  | (PeerTimingMetadata & {
      readonly status: 'not-settled';
      readonly peer: string;
      readonly name: string;
      readonly last_value: VariableValue;
      readonly last_sample_ms: number | null;
      readonly last_sample_ns: bigint | null;
      readonly last_sample_seq: bigint | null;
    })
  | {
      readonly status: 'missing';
      readonly peer: string;
      readonly name: string;
    };

/**
 * Per-variable write status inside `StepAndReadResult.writes` and peer-nested `staged_writes`.
 * Only confirmed `WAIT_FOR_QUEUED` (`TargetStatus::Queued`) settles as `'queued'`;
 * unconfirmed `TargetStatus::Sent` (`peer_state: 'sent'`) maps to `'unknown'`.
 */
export type StepWriteOutcome =
  | {
      readonly status: 'applied';
      readonly peer: string;
      readonly name: string;
      readonly value: WriteValue;
      readonly seq: number;
      readonly applied_at_ms: number | null;
      readonly late: boolean;
    }
  | {
      readonly status: 'queued';
      readonly peer: string;
      readonly name: string;
      readonly value: WriteValue;
      readonly seq: number;
    }
  | {
      readonly status: 'not-applied';
      readonly peer: string;
      readonly name: string;
      readonly value: WriteValue;
      readonly seq: number | null;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly status: 'unknown';
      readonly peer: string;
      readonly name: string;
      readonly value: WriteValue;
      readonly seq: number | null;
      readonly code: string;
      readonly message: string;
    };

/** Mutually exclusive relative (`stepMs`) vs absolute (`runUntilMs`) target for `stepAndRead()`. */
export type StepTargetChoice =
  | { readonly stepMs: number; readonly runUntilMs?: never }
  | { readonly runUntilMs: number; readonly stepMs?: never };

/** Input accepted by `run.stepAndRead(options)`. */
export type StepAndReadInput = StepTargetChoice & {
  readonly writes?: FlatVariableWrites | undefined;
  /** Optional explicit per-peer target bindings captured at operation-creation time (keys must match `writes`). */
  readonly targets?: Readonly<Record<string, WriteTargetRef>> | undefined;
  readonly atMs?: number | undefined;
  readonly late?: 'reject' | 'apply' | undefined;
  readonly read?: VariableRefMap | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignalLike | undefined;
};

/** Alias for `StepAndReadInput`. */
export type StepAndReadOptions = StepAndReadInput;

/** Distributive property extractor preserving `| undefined` across conditional spreads (`...(cond ? { writes } : {})`). */
export type PropOf<U, K extends PropertyKey> = U extends unknown
  ? K extends keyof U
    ? U[K]
    : undefined
  : never;

type AllKeysOf<U> = U extends unknown ? keyof U : never;

type ValueForKey<U, K extends PropertyKey, V> = U extends unknown
  ? K extends keyof U
    ? V
    : undefined
  : never;

/** Exact mapped type for `StepAndReadResult.writes` preserving optionality under conditional spreads and dynamic maps. */
export type ComputedStepWrites<W> = [W] extends [undefined]
  ? Readonly<Record<never, StepWriteOutcome>>
  : string extends AllKeysOf<Exclude<W, undefined>>
    ? Readonly<Record<string, StepWriteOutcome | undefined>>
    : undefined extends W
      ? // eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
        { readonly [K in AllKeysOf<Exclude<W, undefined>>]?: StepWriteOutcome | undefined }
      : [AllKeysOf<W>] extends [never]
        ? Readonly<Record<never, StepWriteOutcome>>
        : {
            readonly [K in AllKeysOf<W>]: undefined extends ValueForKey<W, K, StepWriteOutcome>
              ? StepWriteOutcome | undefined
              : StepWriteOutcome;
          };

/** Exact mapped type for `StepAndReadResult.readings` preserving optionality under conditional spreads and dynamic maps. */
export type ComputedSnapshotReadings<R> = [R] extends [undefined]
  ? Readonly<Record<never, SnapshotReading>>
  : string extends AllKeysOf<Exclude<R, undefined>>
    ? Readonly<Record<string, SnapshotReading | undefined>>
    : undefined extends R
      ? // eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
        { readonly [K in AllKeysOf<Exclude<R, undefined>>]?: SnapshotReading | undefined }
      : [AllKeysOf<R>] extends [never]
        ? Readonly<Record<never, SnapshotReading>>
        : {
            readonly [K in AllKeysOf<R>]: undefined extends ValueForKey<R, K, SnapshotReading>
              ? SnapshotReading | undefined
              : SnapshotReading;
          };

/**
 * Resolved result of `run.stepAndRead()` once virtual time reaches `time.to_ms` and pauses.
 * Pre-advance refusals (`outcome: 'refused'`) and unconfirmed disconnects/timeouts (`outcome: 'unknown'`)
 * reject with `ActionError` (`err.operation` attached) under the single SDK error convention.
 */
export interface StepAndReadResult<
  R extends VariableRefMap | undefined = VariableRefMap | undefined,
  W extends FlatVariableWrites | undefined = FlatVariableWrites | undefined,
> {
  /** `'ok'` when all requested readings are `'observed'` and writes are `'applied'`/`'queued'`; `'partial'` if any reading/post-step write degraded. */
  readonly status: 'ok' | 'partial';
  /** True when every entry in `writes` (and `staged_writes` if evaluated) settled as `'applied'` (false if any remained `'queued'` or failed). */
  readonly all_writes_applied: boolean;
  readonly target: RunTarget;
  readonly time: StepWindow;
  readonly writes: ComputedStepWrites<W>;
  readonly readings: ComputedSnapshotReadings<R>;
  /**
   * Peer-nested Step-0 parameter write outcomes (`{ [peer]: { [variable]: StepWriteOutcome } }`) evaluated
   * on the initial `holding` release step (`null` on subsequent steps). Matches wire `staged_writes` so dotted
   * peer names submitted via `VariableWrite[]` and `staged_items=None` fallback (inner key `""`) never collide.
   */
  readonly staged_writes: Readonly<
    Record<string, Readonly<Record<string, StepWriteOutcome>>>
  > | null;
  /**
   * Non-null when `status === 'partial'` due to a post-step write failure or Step-0 parameter failure.
   * Because virtual time has already advanced when `StepAndReadResult` resolves, `error.outcome` is always `'unknown'`
   * (never `'refused'`, preventing unsafe automatic whole-step retries; inspect `writes[k].status` per variable).
   */
  readonly error: ActionError | null;
}

/** Authoritative paused-point or retained post-end variable snapshot returned by `run.readSnapshot(read)`. */
export interface ReadSnapshotResult<R extends VariableRefMap = VariableRefMap> {
  readonly target: RunTarget;
  readonly run_state: 'paused' | 'ended';
  readonly sim_ms: number;
  readonly sim_ns: bigint;
  readonly holding: boolean;
  readonly readings: { readonly [K in keyof R]: SnapshotReading };
}

/** Options for `run.readSnapshot()` and `run.queryCanWindow()`. */
export interface QueryWindowOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignalLike | undefined;
}

/**
 * Time range accepted by `run.queryCanWindow()`.
 * Accepts a `StepWindow` (`res.time`) directly (`initial_hold: true` -> `[from_ns, to_ns]`, else `(from_ns, to_ns]`),
 * or an ad-hoc `{ from_ms, to_ms, from_inclusive? }` range.
 */
export type CanWindowRange =
  | {
      readonly from_ns: bigint;
      readonly to_ns: bigint;
      readonly initial_hold?: boolean | undefined;
      readonly from_inclusive?: boolean | undefined;
      readonly from_ms?: number | undefined;
      readonly to_ms?: number | undefined;
      readonly fromMs?: never;
      readonly toMs?: never;
    }
  | {
      readonly from_ms: number;
      readonly to_ms: number;
      readonly from_inclusive?: boolean | undefined;
      readonly from_ns?: never;
      readonly to_ns?: never;
      readonly fromMs?: never;
      readonly toMs?: never;
    };

/** Filter for raw CAN frame window queries (`mode?: 'frames'`). */
export interface CanFramesWindowFilter {
  readonly mode?: 'frames' | undefined;
  readonly network?: string | undefined;
  readonly networks?: readonly string[] | undefined;
  readonly canId?: number | undefined;
  readonly canIds?: readonly number[] | undefined;
  readonly canIdPrefix?: string | undefined;
  readonly extended?: boolean | undefined;
  readonly rtr?: boolean | undefined;
  readonly fd?: boolean | undefined;
  readonly limit?: number | undefined;
  /** Compile-time guard: `pgn` requires `mode: 'j1939'`. */
  readonly pgn?: never;
  readonly pgns?: never;
}

/** Filter for reconstructed J1939 message window queries (`mode: 'j1939'`). */
export interface CanJ1939WindowFilter {
  readonly mode: 'j1939';
  readonly network?: string | undefined;
  readonly networks?: readonly string[] | undefined;
  readonly pgn?: number | undefined;
  readonly pgns?: readonly number[] | undefined;
  readonly pgnPrefix?: string | undefined;
  readonly sa?: number | undefined;
  readonly sas?: readonly number[] | undefined;
  readonly da?: number | undefined;
  readonly das?: readonly number[] | undefined;
  readonly daKind?: J1939DaKind | undefined;
  readonly transports?: readonly CanJ1939Transport[] | undefined;
  readonly statuses?: readonly CanJ1939MessageStatus[] | undefined;
  readonly limit?: number | undefined;
  /** Compile-time guard: raw `canId` belongs to `mode: 'frames'`. */
  readonly canId?: never;
  readonly canIds?: never;
}

/** Union of raw CAN and J1939 window filters. */
export type CanWindowFilter = CanFramesWindowFilter | CanJ1939WindowFilter;

export type CanWindowItemOf<Mode extends 'frames' | 'j1939'> = Mode extends 'j1939'
  ? CanJ1939MessageItem
  : CanQueryFrameItem;

export interface CanWindowObservedBase<Mode extends 'frames' | 'j1939' = 'frames' | 'j1939'> {
  readonly mode: Mode;
  readonly from_ns: bigint;
  readonly to_ns: bigint;
  readonly from_ms: number;
  readonly to_ms: number;
  readonly from_inclusive: boolean;
  readonly count: number;
  readonly items: readonly CanWindowItemOf<Mode>[];
  /** True iff FIFO ring eviction or a bounded in-run `DropSpan` overlaps this queried window and network. */
  readonly window_evicted: boolean;
  /** True when the page or chunk scan limit truncated results in this window. */
  readonly truncated: boolean;
  /** True when the CAN log did not close cleanly (`!retention.clean_close`). */
  readonly unclean_close: boolean;
  readonly retention: CanRetention;
}

export interface CanWindowComplete<
  Mode extends 'frames' | 'j1939' = 'frames' | 'j1939',
> extends CanWindowObservedBase<Mode> {
  /** Lossless full window observed with zero drops, eviction, or page truncation. */
  readonly status: 'complete';
}

export interface CanWindowIncomplete<
  Mode extends 'frames' | 'j1939' = 'frames' | 'j1939',
> extends CanWindowObservedBase<Mode> {
  /** `items` returned, but eviction, run drops, or page truncation was detected. */
  readonly status: 'incomplete';
}

export type CanWindowObserved<Mode extends 'frames' | 'j1939' = 'frames' | 'j1939'> =
  CanWindowComplete<Mode> | CanWindowIncomplete<Mode>;

export interface CanWindowNotRecorded {
  readonly status: 'not-recorded';
  readonly reason: string;
}

export interface CanWindowUnavailable {
  readonly status: 'unavailable';
  readonly code: string;
  readonly message: string;
}

/** Distributive discriminated union returned by `run.queryCanWindow()`. */
export type CanWindowResult<Mode extends 'frames' | 'j1939' = 'frames' | 'j1939'> =
  Mode extends unknown
    ? CanWindowObserved<Mode> | CanWindowNotRecorded | CanWindowUnavailable
    : never;

/** One case executed by `front.sweep()`. */
export interface SweepCase<T = unknown> {
  /** Optional display name for this case (defaults to `case-<index>`). */
  readonly name?: string | undefined;
  /** Optional configuration file override (defaults to `options.file` or the server's start-up file). */
  readonly file?: string | undefined;
  /** Optional run intent merged over `options.intent` for this case. */
  readonly intent?: Intent | undefined;
  /** Optional Step-0 parameter values staged for this case (merged over `options.parameters`). */
  readonly parameters?: StagedParameterInput | undefined;
  /**
   * Optional virtual time (ms) to advance to via `run.time.runUntil(runUntilMs)` before collecting variables and stopping.
   * When omitted, waits for the run to end naturally (`run.done()`).
   */
  readonly runUntilMs?: number | undefined;
  /** Optional variable refs (`"Peer.var"` or `{ peer, name }`) collected into `result.values`. */
  readonly collect?: readonly (string | VariableRef)[] | undefined;
  /** Optional hook invoked after `runUntilMs` (or after `run.done()` when `runUntilMs` is omitted). */
  readonly measure?:
    | ((
        front: Front,
        context: {
          readonly index: number;
          readonly name: string;
          readonly run_id: string;
          readonly run: RunHandle;
        },
      ) => T | Promise<T>)
    | undefined;
}

/** Options of `front.sweep()`. */
export interface SweepOptions {
  /** Default configuration file for cases that omit `file`. */
  readonly file?: string | undefined;
  /** Base run intent merged under each case's `intent`. */
  readonly intent?: Intent | undefined;
  /** Base Step-0 parameters merged under each case's `parameters`. */
  readonly parameters?: StagedParameterInput | undefined;
  /** Abort signal to stop the sweep cleanly without leaking subscriptions. */
  readonly signal?: AbortSignalLike | undefined;
  /** Per-case timeout (ms) applied to start/ready/done waits. */
  readonly timeoutMs?: number | undefined;
  /** Continue subsequent cases after an operational failure (recording `error` on that case). Default: `false`. */
  readonly continueOnError?: boolean | undefined;
  /** Invoked after each case settles. */
  readonly onCaseDone?: ((result: SweepCaseResult<unknown>) => void) | undefined;
}

/** Structured outcome of one case executed by `front.sweep()`. */
export interface SweepCaseResult<T = unknown> {
  readonly index: number;
  readonly name: string;
  readonly run_id: string | null;
  readonly ok: boolean;
  readonly result: FrontResult | null;
  readonly timeline_url: string | null;
  readonly values: Readonly<Record<string, VariableValue>>;
  readonly output: T | undefined;
  readonly error: ActionError | null;
}

/** Options of `until()`, `front.synced()`, `run.ready()`, and `run.done()`. */
export interface UntilOptions<T = unknown> {
  /** Maximum wait duration in milliseconds before rejecting with `ActionError('timeout', ..., 'unknown')`. */
  readonly timeoutMs?: number | undefined;
  /** Signal to abort the wait with `ActionError('aborted', ..., 'unknown')`. */
  readonly signal?: AbortSignalLike | undefined;
  /**
   * When this returns an `ActionError`, `Reason`, `string`, or `true`, the wait rejects immediately with an
   * `ActionError` instead of waiting for `timeoutMs`.
   */
  readonly failIf?:
    ((value: T) => ActionError | Reason | string | boolean | null | undefined) | undefined;
}

/** Run lifecycle entry point (`front.run`). */
export interface FrontRun {
  /**
   * Starts a new simulation run via conditional start (`if_current: { instance, run_id }`) and resolves with its
   * `RunHandle` once both HTTP Ack and WS `session` registration match (or `'ready'` when requested). Post-start
   * failures reject with `outcome: 'unknown'` and the known target/seq. An active run causes an
   * `already-running` refusal.
   */
  start(intent?: Intent, options?: RunStartOptions): Promise<RunHandle>;
  /** Returns the memoized `RunHandle` of the currently active run (`'starting' | 'waiting' | 'running' | 'paused'`), or `null`. */
  current(): RunHandle | null;
  /** Creates or retrieves a `RunHandle` pinned to an explicit `RunTarget` (an unknown target stays read-only and never auto-promotes). */
  attach(target: RunTarget): RunHandle;
  /** Requests an orderly stop (optionally pinned via `{ target }`, e.g. `front.status.get().target`). */
  stop(options?: TimeActionOptions): Promise<void>;
  /** Forces immediate termination without waiting for participants (optionally pinned via `{ target }`, e.g. `front.status.get().target`). */
  forceStop(options?: TimeActionOptions): Promise<void>;
  /** Starts or restarts one registered participant inside the current or explicitly pinned run. */
  startPeer(peer: string, options?: FrontPeerStartOptions): Promise<PeerStartResult>;
  /** Stops one running participant inside the current or explicitly pinned run, pinned to its peer generation. */
  stopPeer(peer: string, options?: FrontPeerStopOptions): Promise<PeerStopResult>;
}

/** Options for `RunHandle.startPeer(peer, options)`. */
export interface PeerStartOptions {
  readonly keepInputs?: 'all' | readonly string[] | undefined;
  readonly resetInputs?: readonly string[] | undefined;
  readonly initialInputs?: Readonly<Record<string, WriteValue>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignalLike | undefined;
}

/** Options for `front.run.startPeer(peer, options)` (optionally pinned to a specific run target). */
export interface FrontPeerStartOptions extends PeerStartOptions {
  readonly target?: RunTarget | null | undefined;
}

/** Confirmed result of `startPeer()`. */
export interface PeerStartResult {
  readonly instance: string;
  readonly run_id: string;
  readonly peer: string;
  readonly connection_id: number;
  readonly incarnation: string;
}

/** Options for `RunHandle.stopPeer(peer, options)`. */
export interface PeerStopOptions {
  /** Optional peer identity `{ incarnation, connection_id }` pinned earlier (e.g. at button press time). */
  readonly peerTarget?: WriteTargetRef | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignalLike | undefined;
}

/** Options for `front.run.stopPeer(peer, options)` (optionally pinned to a specific run target). */
export interface FrontPeerStopOptions extends PeerStopOptions {
  readonly target?: RunTarget | null | undefined;
}

/** Confirmed result of `stopPeer()`. */
export interface PeerStopResult {
  readonly instance: string;
  readonly run_id: string;
  readonly peer: string;
  readonly connection_id: number;
  readonly incarnation: string;
  readonly forced: boolean;
}

/** Options for time actions on `Front` (`target` pins the operation to a specific run). */
export interface TimeActionOptions {
  readonly target?: RunTarget | null | undefined;
  readonly signal?: AbortSignalLike | undefined;
  readonly timeoutMs?: number | undefined;
  /** Compile-time guard rejecting legacy v0.12 bare `RunTarget` positional arguments. */
  readonly instance?: never;
  readonly run_id?: never;
}

/** Exact virtual-time interval traversed by a completed `step()` or `runUntil()`. */
export interface StepWindow {
  readonly from_ms: number;
  readonly to_ms: number;
  readonly delta_ms: number;
  readonly from_ns: bigint;
  readonly to_ns: bigint;
  /** True when stepping out of the initial `start_paused` `holding` gate at `t = 0`. */
  readonly initial_hold: boolean;
}

/**
 * Time operations. `pause` and `resume` resolve once the WS state transition completes; `setSpeed` resolves once
 * accepted; `step` and `runUntil` resolve with the exact `StepWindow` once this command is accepted and its exact
 * stop point is confirmed (without waiting for live Watch UI frames).
 */
export interface FrontTime {
  pause(options?: TimeActionOptions): Promise<void>;
  resume(options?: TimeActionOptions): Promise<void>;
  step(ms: number, options?: TimeActionOptions): Promise<StepWindow>;
  runUntil(atMs: number, options?: TimeActionOptions): Promise<StepWindow>;
  setSpeed(value: number | 'max', options?: TimeActionOptions): Promise<void>;
}

/** What a screen shows for one variable. */
export interface VariableView {
  /**
   * Most recent valid measured value belonging to the observed current run, current ECU generation,
   * and current ECU connection, or `null` when no valid current measurement applies.
   * Preserves valid `0` and `false`; never reflects pending or in-flight writes.
   */
  readonly current_value: VariableValue;
  /** The variable's metadata from the ECU (`type`, `role`, `writable`, `builtin`, `description`, `enum`, ...), or null if not yet discovered. */
  readonly info: VariableInfo | null;
  readonly value: VariableValue;
  /**
   * Coalesced display value (`pending -> sending -> queued -> value`, resolving known enum names to
   * numeric values; falls back to confirmed `value` when unresolved so strings never leak).
   */
  readonly display_value: VariableValue;
  /** Raw unsent value currently waiting in the single-slot pending buffer, or `null`. */
  readonly pending_value: WriteValue | null;
  /** The value as text (an enum shows its item's name). Empty while there is no value. */
  readonly text: string;
  readonly unit: string;
  readonly min: number | null;
  readonly max: number | null;
  readonly step: number | null;
  /** Virtual time (ms) of the ECU step that produced `value`, or `null` before first sample. */
  readonly sample_ms: number | null;
  /** Exact nanosecond timestamp (`Snapshot.time_ns`) of the ECU sample, or `null`. */
  readonly sample_ns: bigint | null;
  /** Monotonic sample sequence (`Snapshot.sequence`) of the ECU sample, or `null`. */
  readonly sample_seq: bigint | null;
  /** Whether the variable's owning ECU is currently connected to the Control Server (`null` if peer not in run). */
  readonly peer_connected: boolean | null;
  /** The value may be out of date. */
  readonly stale: boolean;
  /** One English sentence when the value is not a live one (waiting, paused, stale, ended, ...); null while live. */
  readonly note: string | null;
  /**
   * Whether the ECU uses the variable now (information only: `can_write`, `why`, `note` and `condition` do not look at
   * it). `active` from a server that does not say; `unknown` while the ECU has not said or the variable is not in the run.
   */
  readonly availability: 'unknown' | 'active' | 'inactive';
  /** Whether it can be written: the variable's own conditions and what the launcher accepts (`state.allowed.write`). */
  readonly can_write: boolean;
  /** Why the variable cannot be written (null if it can). */
  readonly why: Reason | null;
  /** A write is on its way. */
  readonly writing: boolean;
  /** Why the last write of this page did not go through (null if none). */
  readonly problem: Reason | null;
  readonly condition: ValueCondition;
  readonly block: WriteBlock | null;
  /** Lossless per-variable write lifecycle phase. */
  readonly write_phase: WriteOutcomePhase;
  readonly write_status: WriteStatus;
}

/** Options for `variable.subscribe()` and `front.variables()`. */
export interface VariableSubscribeOptions extends SubscribeOptions {
  /** Requested server watch interval in ms (`20..60_000`). */
  readonly periodMs?: number | undefined;
}

/** Options for `variable.writeLatest(value, options)` (fire-and-coalesce for sliders/knobs). */
export interface VariableWriteLatestOptions {
  /** Pins the write to a specific `(instance, run_id)` captured at gesture start (`pointerdown`). */
  readonly target?: RunTarget | undefined;
  readonly atMs?: number | undefined;
  readonly late?: 'reject' | 'apply' | undefined;
  readonly signal?: AbortSignalLike | undefined;
  readonly instance?: never;
  readonly run_id?: never;
}

/** Options of `variable.enqueue(value, options)` and `front.enqueueVariables()`. */
export interface FrontWriteOptions {
  /** Pins the write to a specific `{ instance, run_id }` run target; rejects with `session-changed`/`refused` if the active run differs. */
  readonly target?: RunTarget | undefined;
  /** Optional explicit per-peer target bindings captured at operation-creation time (keys must match written peers). */
  readonly targets?: Readonly<Record<string, WriteTargetRef>> | undefined;
  /** Virtual time at which to apply the write (ms). Omitted: the next step of the ECU. */
  readonly atMs?: number | undefined;
  /** If `atMs` cannot be met: `'reject'` (default; not applied) or `'apply'` (applied in the next step). */
  readonly late?: 'reject' | 'apply' | undefined;
  /** Real-time timeout budget (ms; default `WRITE_TIMEOUT_MS`). Must be a finite number greater than 0. */
  readonly timeoutMs?: number | undefined;
  /** Forwarded to `fetch(..., { keepalive })` so a release write sent on `pagehide` can outlive the page. */
  readonly keepalive?: boolean | undefined;
  /** Aborts the write or wait (`ActionError('aborted', ...)`). */
  readonly signal?: AbortSignalLike | undefined;
  /** Compile-time guard rejecting bare `RunTarget` fields on write options. */
  readonly instance?: never;
  readonly run_id?: never;
}

/** Options for `variable.write()` and `front.writeVariables()`. */
export interface FrontWriteAppliedOptions extends FrontWriteOptions {
  /**
   * When `true`, allows `write()` / `writeVariables()` to wait while the run is stationary paused
   * (still bounded by real-time `timeoutMs` and immediate WS-disconnect `'unknown'`). Default `false`.
   */
  readonly allowPausedWait?: boolean | undefined;
}

/**
 * Structural contract matching standard DOM `HTMLInputElement` (`<input type="range">`)
 * without requiring `lib.dom.d.ts` in headless Node TypeScript configurations.
 */
export interface RangeInputLike {
  value: string;
  readonly valueAsNumber: number;
  min: string;
  max: string;
  step: string;
  disabled: boolean;
  addEventListener(
    type: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any) => void,
    options?:
      boolean | { readonly capture?: boolean; readonly once?: boolean; readonly passive?: boolean },
  ): void;
  removeEventListener(
    type: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any) => void,
    options?: boolean | { readonly capture?: boolean },
  ): void;
  readonly ownerDocument?:
    | {
        readonly defaultView?:
          | {
              addEventListener?(
                type: string,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                listener: (event: any) => void,
                options?:
                  | boolean
                  | {
                      readonly capture?: boolean;
                      readonly once?: boolean;
                      readonly passive?: boolean;
                    },
              ): void;
              removeEventListener?(
                type: string,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                listener: (event: any) => void,
                options?: boolean | { readonly capture?: boolean },
              ): void;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
  setPointerCapture?: ((pointerId: number) => void) | undefined;
}

/** Options for `variable.bindRange(input, options)` (bidirectional range-slider binding with automatic Run-pinning). */
export interface BindRangeOptions {
  /** Screen-local paused edits; share with the controls that advance time. */
  readonly manual?: ManualInputs | undefined;
  /** Automatically unbinds all DOM and variable listeners when aborted. */
  readonly signal?: AbortSignalLike | undefined;
  /** Requested server watch interval in ms (`20..60_000`). */
  readonly periodMs?: number | undefined;
  /**
   * When to commit writes: `'input'` (default, continuous single-slot coalescing via `writeLatest()`)
   * or `'change'` (commit once when the drag/key gesture commits).
   */
  readonly commitOn?: 'input' | 'change' | undefined;
  /** Optional callback invoked with the live numeric slider value during a valid active-run gesture. */
  readonly onInput?: ((value: number) => void) | undefined;
}

/** Confirmed application of a variable write (`queued.applied()` / `variable.write()`). */
export interface WriteResult {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
  readonly applied_at_ms: number | null;
  readonly late: boolean;
}

/** Handle returned once the server accepted a variable write and the ECU queued it (`variable.enqueue()`). */
export interface QueuedWrite {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
  /** Resolves with `WriteResult` once the ECU applies the write in a step; rejects with `ActionError` otherwise. */
  applied(options?: WriteAppliedWaitOptions): Promise<WriteResult>;
}

/**
 * Flat `"Peer.variable"` dictionary for a single-request multi-variable write batch (`{ 'Engine.engine.throttle': 50 }`);
 * tracked under one operation `seq` with per-peer/per-item application settlement (not atomic across ECUs/items).
 */
export type FlatVariableWrites = Readonly<Record<string, WriteValue>>;

/** Handle returned once the server accepted a multi-variable write batch and the target ECUs queued it (`front.enqueueVariables()`). */
export interface FrontQueuedOperation {
  readonly run_id: string;
  readonly seq: number;
  /** Resolves with `OperationView` once all target ECUs apply the batch; rejects with `ActionError` otherwise. */
  applied(options?: WriteAppliedWaitOptions): Promise<OperationView>;
}

/** Mapping of arbitrary logical keys to `"Peer.variable"` strings or `VariableRef` objects. */
export type VariableRefMap = Readonly<Record<string, string | VariableRef>>;

/** Aligned multi-variable snapshot emitted by `front.variables(refs)`. */
export interface VariableGroupSnapshot<M extends VariableRefMap = VariableRefMap> {
  readonly run: RunState;
  readonly run_id: string | null;
  readonly sim_ms: number | null;
  readonly paused: boolean;
  readonly values: { readonly [K in keyof M]: VariableValue };
  readonly views: { readonly [K in keyof M]: VariableView };
}

/**
 * A variable. Values arrive while someone subscribes (the first subscription asks the server for them, the last
 * unsubscribe stops it: there is no close()). `writeLatest`, `enqueue` and `write` need no subscription.
 */
export interface FrontVariable extends Readable<VariableView> {
  /**
   * Subscribes to changes of this variable's view. Supports `periodMs`, `signal`, and `immediate`.
   */
  readonly subscribe: (
    listener: (value: VariableView) => void,
    options?: VariableSubscribeOptions,
  ) => () => void;
  /**
   * Single-slot coalescing write for continuous UI controls (sliders/knobs) during normal operation.
   * Rejects immediately on all keys without buffering or post-step resending while a compound step is active.
   */
  writeLatest(value: WriteValue, options?: VariableWriteLatestOptions): void;
  /**
   * Sends the write and resolves once the server accepted it and the ECU queued it (stages 1+2).
   * Rejects immediately with an `ActionError` if refused or already terminally failed (`invalid`, `busy`, `late`, ...).
   */
  enqueue(value: WriteValue, options?: FrontWriteOptions): Promise<QueuedWrite>;
  /**
   * Resolves with `WriteResult` when the value has been applied in an ECU step (`enqueue(v, opts).then(q => q.applied(...))`).
   * Rejects with an `ActionError` (`no-answer` is `unknown`: it is not sent again).
   */
  write(value: WriteValue, options?: FrontWriteAppliedOptions): Promise<WriteResult>;
  /**
   * Binds a `<input type="range">` element to this variable with 3-state DOM gesture Run-pinning.
   */
  bindRange(input: RangeInputLike, options?: BindRangeOptions): () => void;
}

/** The front door: `connect()` returns it. */
export interface Front {
  readonly status: Readable<FrontStatus>;
  readonly clock: Readable<FrontClock>;
  readonly controls: Readable<FrontControls>;
  readonly scenario: Readable<FrontScenario | null>;
  /** ECU participants and their variable catalogs + timing metadata (`step_ns`, `sample_period_ns`, `virtual_time`). */
  readonly peers: Readable<readonly VariablePeer[]>;
  /** Where the server serves the timeline of the run (`api/timeline/<run_id>`), or null until the run has ended with one. */
  readonly timeline_url: Readable<string | null>;
  /** Retained timelines currently kept by the GUI server (oldest first). */
  readonly timelines: Readable<readonly RetainedTimelineSummary[]>;
  /** Current persistent runtime state (mode, ready/preparing/resetting/cold reason), or null until received. */
  readonly runtime: Readable<RuntimeStatus | null>;
  readonly run: FrontRun;
  readonly time: FrontTime;
  /** Opt-in live CAN trace stream (`get()` / `state()` / `subscribe()` / `watch()` / `clear()`). */
  readonly can: FrontCan;
  /** Standalone external CAN monitor controls (`status()` / `start()` / `ready()` / `stop()`). */
  readonly canMonitor: FrontCanMonitor;
  /** Standalone Direct Vector XL diagnostics (`candidates()` / `status()` / `prepare()` / `start()` / `stopAll()`). */
  readonly direct: FrontDirect;
  /** Creates a screen-scoped manual input coordinator sharing this `Front`. Rejects if this `Front` is closed. */
  createManualInputs(): ManualInputs;
  /** Creates a launch draft coordinator sharing this `Front`. Rejects if this `Front` is closed. */
  createLaunchDraft(options?: LaunchDraftOptions): LaunchDraft;
  /** Creates a speed preference coordinator sharing this `Front`. Rejects if this `Front` is closed. */
  createSpeedPreference(options?: SpeedPreferenceOptions): SpeedPreference;
  /** Creates a DOM-independent run input lifetime tracker bound to this `Front`. Rejects if this `Front` is closed. */
  createRunInputLifetime(): RunInputLifetime;
  /**
   * Runs sequential multi-run sweep cases cleanly with optional per-case Step-0 parameters, `runUntilMs` or
   * completion waits, variable collection, and `AbortSignal` cleanup.
   */
  sweep<T = unknown>(
    cases: readonly SweepCase<T>[],
    options?: SweepOptions,
  ): Promise<SweepCaseResult<T>[]>;
  /**
   * Prepares the persistent launcher for `options.file` (default: the start-up file) when eligible (`POST api/prepare`).
   */
  prepare(options?: {
    file?: string;
    variant?: string;
    disable?: string[];
    enable?: string[];
    manual?: string[];
  }): Promise<RuntimeStatus | null>;
  /** Lists the configuration files under the server root (`GET api/configs`). */
  configs(options?: { readonly signal?: AbortSignalLike | undefined }): Promise<ConfigList>;
  /** Returns applied writes recorded in the current or last run as scenario YAML (`GET api/recording`). */
  recording(): Promise<Recording | null>;
  /** Validates and atomically saves a scenario YAML file under `scenarios/<relative>.yaml` (`POST api/scenario`). */
  saveScenario(request: ScenarioSaveRequest): Promise<ScenarioSaveResponse>;
  /**
   * Waits until `status.link === 'online'`. Rejects immediately on `rejected`, `incompatible`, `offline`, or `close()`.
   * Defaults `timeoutMs` to `answerTimeoutMs` (or `ANSWER_TIMEOUT_MS`). Failures do not write to `status.problem`.
   */
  synced(options?: UntilOptions<FrontStatus>): Promise<FrontStatus>;
  /**
   * Fetches the recorded timeline JSON over the authenticated transport (`GET api/timeline/<run_id>` or `options.url`,
   * defaulting to the current `timelineUrl`). Failures do not write to `status.problem`.
   */
  timeline(
    options?:
      | { runId?: string; url?: never; signal?: AbortSignalLike }
      | { url?: string; runId?: never; signal?: AbortSignalLike },
  ): Promise<unknown>;
  /**
   * Reads the dashboard file next to `options.file` (default: the start-up file) via `GET api/dashboard`.
   * Failures do not write to `status.problem`.
   */
  dashboard(options?: { file?: string }): Promise<DashboardResponse>;
  /**
   * The networks of the run that the start's `connect` connected outside (empty when there are none, when no run is
   * going, and in a run that a `role: bridge` participant of the file connects: do not read "connected or not" from it).
   * Changes as the launcher's `state` and `outside` events arrive.
   */
  readonly outside: Readable<readonly Outside[]>;
  /**
   * Where `network` of `file` (default: the start-up file, as for `run.start`) can be connected on the computer of the
   * GUI server: the entries of every backend, in the launcher's order. It starts that network's bridge to list it (on
   * Windows, Npcap may ask to raise the rights): call it when the user opens the choice, not when the page opens. A
   * backend that cannot list is an entry with `error`, not a failure. Rejects with an ActionError (`check-busy`,
   * `unknown-network`, ...).
   */
  connections(
    request: { network: string },
    options?: { file?: string; readonly signal?: AbortSignalLike | undefined },
  ): Promise<ConnectEntry[]>;
  /**
   * The scenario files next to `file` (default: the start-up file, as for `run.start` and `connections()`; pass the
   * same `file` to this and to `run.start` when a run uses another file), as the list that
   * `scenarios(file)` gives, without its directory. Give `path` of an entry as `intent.scenario`. Rejects
   * with an ActionError (`no-file` when there is no file to ask for, and the server's code otherwise).
   */
  scenarios(options?: {
    file?: string;
    readonly signal?: AbortSignalLike | undefined;
  }): Promise<ScenarioFile[]>;
  /**
   * Checks what `intent` would start, without starting it (`POST api/check`), and returns the launcher's check result
   * (`findings`; `time_lock` and `networks[].outside` are in `raw`). Rejects with an ActionError (`target-not-listed`,
   * `check-busy`, `unknown-field`, ...); a failure is not put into `status.problem`. It sends one check at a time (the
   * next after the answer to the one before), and a check of the same intent and file as one that waits or is on its
   * way shares it (`fresh`: only one that waits, so that the answer reads the file as it is now). A check that waits is
   * not sent when `signal` has aborted for every caller of it (it rejects with the signal's reason), nor after
   * `close()` (`closed`).
   *
   * With `text`, it checks that text as the content of `file` (a text that is not saved yet; no process starts). The
   * intent then takes only `variant`, `strict` and `vehicle_sil_run_request` (another field is `unknown-field`). A check of a text is never
   * shared with another check, and its answer is the caller's alone: the parts of the page do not see it.
   */
  check(
    intent: Pick<Intent, 'vehicle_sil_run_request' | 'variant' | 'strict'>,
    options: { file?: string; text: string; signal?: AbortSignalLike | undefined },
  ): Promise<CheckResult>;
  check(
    intent?: Intent,
    options?: { file?: string; signal?: AbortSignalLike | undefined; fresh?: boolean },
  ): Promise<CheckResult>;
  /**
   * Reads the text of a configuration file as it is saved (`GET api/config`), with the SHA-256 of its bytes (`stamp`).
   * `file` defaults to the start-up file (`no-file` if there is none). Rejects with an ActionError
   * (`not-a-configuration`, `config-too-large`, `config-unreadable`, ...); a failure is not put into `status.problem`.
   */
  readConfig(options?: { file?: string }): Promise<ConfigText>;
  /**
   * Describes the participants of the saved `file` again (`POST api/describe`: after an executable was built again),
   * so that the checks of a text compare them, and returns that check as `check()` does. The answer is the caller's
   * alone: it does not change what the parts of the page show. A describe of the same file and variant that waits or is on its way is shared. Rejects with an ActionError (`check-busy`,
   * `check-timeout`, ...); a failure is not put into `status.problem`.
   */
  describeAgain(options?: { file?: string; variant?: string }): Promise<CheckResult>;
  /**
   * Saves `text` as the content of `file` (`POST api/config`), with the `stamp` that `readConfig()` gave (null: a new
   * file), and resolves with the stamp of the saved content. By default the server saves only an edit that keeps the
   * commands that run, as the launcher's check of the text says (`controls.save` tells what applies). `file` defaults
   * to the start-up file (`no-file` if there is none). Rejects with an ActionError: `save-disabled`,
   * `commands-changed` (`findings` are the launcher's; also a new file, `stamp` null, to a server started without
   * `--allow-command-changes`), `config-changed` (read the file again and make the edit on
   * that text), `config-busy`, `config-unreadable`, `text-too-large`, ...; a failure is not put into `status.problem`.
   */
  saveConfig(options: { file?: string; text: string; stamp: string | null }): Promise<SavedConfig>;
  /** A variable by `"Peer.variable"` (cut at the first dot) or `{peer, name}` (for a peer whose name has a dot). */
  variable(ref: string | VariableRef): FrontVariable;
  /**
   * Returns a lazy ref-counted `Readable` live display group delivering the latest value per key as one batch.
   */
  variables<const M extends VariableRefMap>(
    refs: M,
    options?: Pick<VariableSubscribeOptions, 'periodMs'>,
  ): Readable<VariableGroupSnapshot<M>>;
  /**
   * Sends one single-request multi-variable `POST api/write` batch (`{ 'Peer.name': value }`)
   * and resolves once accepted and queued by the target ECUs. Rejects with `ActionError` and does not write to `status.problem`.
   */
  enqueueVariables(
    writes: FlatVariableWrites,
    options?: FrontWriteOptions,
  ): Promise<FrontQueuedOperation>;
  /**
   * Sends one single-request multi-variable `POST api/write` batch and resolves with `OperationView` once applied in an ECU step.
   * Rejects with `ActionError` and does not write to `status.problem`.
   */
  writeVariables(
    writes: FlatVariableWrites,
    options?: FrontWriteAppliedOptions,
  ): Promise<OperationView>;
  /** Disconnects and fails what is waiting. A connection that `connect()` shares is made again by the next `connect()`. */
  close(): void;
}

export function readStartPaused(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new ActionError('invalid-argument', 'start_paused must be a boolean', 'refused');
  }
  return value;
}

const INTENT_KNOWN_KEYS = [
  'vehicle_sil_run_request',
  'disable',
  'enable',
  'manual',
  'scenario',
  'case',
  'after_scenario',
  'record',
  'record_after_fail_ms',
  'record_events',
  'record_can',
  'can_max_bytes',
  'variant',
  'params',
  'speed',
  'start_paused',
  'stop_at_ms',
  'late_tolerance_ms',
  'strict',
  'connect',
  'time_policy',
] as const;

const INTENT_LIST_KEYS = new Set<string>(['disable', 'enable', 'manual', 'record']);

// Snapshot an Intent once: reads every own enumerable key and every inherited/non-enumerable known Intent key
// at most once, preserves `'key' in intent` presence semantics (e.g. `start_paused: undefined`), and deep-copies
// `connect`, list fields, and `params`.
export function copyLaunchIntent(intent: Intent): Intent {
  const source = Object(intent) as Record<string, unknown>;
  const entries: [string, unknown][] = [];
  const seen = new Set<string>();
  const addKey = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const value = source[key];
    if (key === 'connect' && value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push([key, copyConnectMap(value as Record<string, ConnectSelection>)]);
    } else if (INTENT_LIST_KEYS.has(key) && Array.isArray(value)) {
      entries.push([key, [...value]]);
    } else if (key === 'params' && value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push([key, Object.fromEntries(Object.entries(value))]);
    } else {
      entries.push([key, value]);
    }
  };
  for (const key of Object.keys(source)) {
    addKey(key);
  }
  for (const key of INTENT_KNOWN_KEYS) {
    if (!seen.has(key) && key in source) {
      addKey(key);
    }
  }
  return Object.fromEntries(entries) as Intent;
}
