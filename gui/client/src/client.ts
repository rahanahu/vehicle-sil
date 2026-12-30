import type { AbortSignalLike } from './abort-signal';
import { CanFeed, ClientCan } from './can';
import { createCanConcurrencyGate } from './can-concurrency';
import {
  BATCH_MS_MAX,
  BATCH_MS_MIN,
  ClientConnection,
  Connection,
  SocketFactory,
  webSocketFactory,
} from './connection';
import {
  ActionError,
  type CanMonitorReadyOptions,
  type CanMonitorStartOptions,
  type PublicConnectionOptions,
} from './front-types';
import {
  DEFAULT_TIMEOUT_MS,
  HttpError,
  HttpRequest,
  HttpTransport,
  cancelRequestHooks,
  checkRequestBeforeDispatch,
  commitRequestDispatch,
  createFetchTransport,
  markPreSendError,
  preSendErrorOf,
} from './http';
import {
  AppInfo,
  AuthMessage,
  CanBucketsQueryParams,
  CanBucketsResponse,
  CanCodecDecodeBatchRequest,
  CanCodecDecodeBatchResponse,
  CanCodecDecodeRequest,
  CanCodecDecodeResponse,
  CanCodecRegisterRequest,
  CanCodecRegisterResponse,
  CanCodecUnregisterRequest,
  CanCodecUnregisterResponse,
  CanCodecsListResponse,
  CanExportCreateRequest,
  CanExportCreateResponse,
  CanFramesQueryParams,
  CanFramesQueryResponse,
  CanJ1939MessageDetailResponse,
  CanJ1939MessagesQueryParams,
  CanJ1939MessagesResponse,
  CanLatestQueryParams,
  CanLatestResponse,
  CanMonitorResponse,
  CanMonitorStartRequest,
  CanRequestOptions,
  CanRunSummaryResponse,
  CheckRequest,
  CheckTextRequest,
  ConfigText,
  DescribeRequest,
  CheckResult,
  ConfigList,
  Connections,
  ConnectionsRequest,
  DashboardResponse,
  DirectList,
  DirectPreparation,
  DirectRequestOptions,
  DirectSelection,
  DirectStarted,
  DirectStatus,
  DirectStopRequest,
  DirectStopResponse,
  PrepareRequest,
  PrepareResponse,
  Recording,
  SaveConfigRequest,
  SavedConfig,
  ScenarioList,
  ScenarioSaveRequest,
  ScenarioSaveResponse,
  buildCanBucketsQueryPath,
  buildCanCodecsListPath,
  buildCanExportsPath,
  buildCanFramesQueryPath,
  buildCanJ1939MessageDetailPath,
  buildCanJ1939MessagesPath,
  buildCanLatestPath,
  buildCanSummaryPath,
  normalizeCanMonitorRegistryUri,
  readAppInfo,
  readCanBuckets,
  readCanCodecDecodeBatchResponse,
  readCanCodecDecodeResponse,
  readCanCodecRegisterResponse,
  readCanCodecUnregisterResponse,
  readCanCodecsListResponse,
  readCanExportCreateResponse,
  readCanFramesQuery,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
  readCanLatest,
  readCanMonitorResponse,
  readCanRunSummary,
  readCheckResponse,
  readConfigList,
  readConfigText,
  readConnections,
  readDashboardResponse,
  readDirectList,
  readDirectPreparation,
  readDirectStarted,
  readDirectStatus,
  readDirectStopResponse,
  readPrepareResponse,
  readRecording,
  readScenarioList,
  readScenarioSaveResponse,
  readSavedConfig,
} from './protocol';
import { ClientRun, RunControl } from './run';
import { ClientSession, SessionFeed, registerSessionSyncedTarget } from './session';
import { ANSWER_TIMEOUT_MS, ClientTime, TimeControl } from './time';
import { parseServerUrl } from './token';
import { webSocketUrl } from './urls';
import { VariableBinder } from './variable-binding';
import {
  ClientVariables,
  InternalClientVariables,
  RUN_EPOCH,
  VariableRef,
  WATCH_PERIOD_MS,
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  VariablesFeed,
  WriteError,
  registerVariablesState,
} from './variables';
import type { BoundVariable, VariableBinding } from './variable-binding';
import { IDLE_WRITE_STATUS } from './variable-state';
import { ErrorSink, Readable, Writable, rethrowLater } from './values';

/**
 * Limits used while they are unknown (before the api/app answer). The same as the launcher's and server's defaults.
 * During a run, the ranges of step and speed are the launcher's (`allowed.step`, `allowed.speed` of its state;
 * `controls` of connect() carries them); the ones here are for choosing the speed of a run that has not started.
 */
export const DEFAULT_LIMITS: AppInfo['limits'] = {
  speed_min: 0.000001,
  speed_max: 1000000,
  speed_default: 1,
  step_ms_max: 1e12,
  check_timeout_s: 120,
  watch_period_ms_min: 20,
  watch_period_ms_max: 60_000,
  watches: 16,
  watch_variables: 2000,
  writes_per_request: 256,
  write_at_ms_max: 1e12,
  can: {
    max_frames: 4_000,
    max_frames_per_network: 4_000,
    max_bytes: 2 * 1024 * 1024,
    ws_batch_frames: 512,
    ws_period_ms_min: 50,
    ws_period_ms_default: 100,
    ws_period_ms_max: 5000,
  },
};

/** Default onError: prints to stderr (only what subscribers threw; never the token). */
const reportToConsole: ErrorSink = (error) =>
  console.error('vehicle-sil gui-client: a subscriber threw (the client goes on):', error);

export type { CanMonitorReadyOptions, CanMonitorStartOptions };

/** Options of createClient (extends transport-free `PublicConnectionOptions` with `http` and `socket` injection). */
export interface ClientOptions extends PublicConnectionOptions {
  /**
   * URL of the GUI server (`http://127.0.0.1:<port>/`: the URL the server printed, without `#token=...`).
   * HTTP paths and the WebSocket (`ws`) are relative to it.
   */
  baseUrl: string;
  /** HTTP transport (default fetchTransport). */
  http?: HttpTransport | undefined;
  /** Function that opens the WebSocket (default webSocketFactory). */
  socket?: SocketFactory | undefined;
}

/**
 * Client for the GUI server. Holds the connection (WebSocket), the session copy, run and time control, and the server
 * information. All state comes as readable values (Readable: get and subscribe). No framework needed; runs in browsers
 * and in Node.
 *
 * Lifetime: connect() connects (calling it again while connected does nothing). close() disconnects, stops pending
 * timers, stops waiting for answers to time commands and fails writes still waiting for their result (variable
 * watches stay and resume on reconnect). connect() after close() connects again (the session copy is kept and
 * resumes from what it already has). HTTP requests work without a WebSocket. Before sending a run or check over
 * HTTP alone, call loadApp() to verify the server protocol. After the server
 * refused the token (session.rejected) or the versions differ (session.incompatible), connect() does nothing (create a
 * new client).
 */
export interface GuiClient {
  /** The WebSocket connection (state, number of failed handshakes, close reason, notifications received). */
  readonly connection: ClientConnection;
  /** The session copy (current session, whether it is complete, notices). */
  readonly session: ClientSession;
  /** Run control (start, stop). */
  readonly run: ClientRun;
  /** Time state and commands. */
  readonly time: ClientTime;
  /** ECU variables: list and state, value watches, writes and their results. */
  readonly variables: ClientVariables;
  /** Live CAN trace stream (opt-in `watch_can` / `unwatch_can`, bounded client ring buffer). */
  readonly can: ClientCan;
  /** Server and launcher information (`GET api/app`, after loadApp()). null until then. */
  readonly app: Readable<AppInfo | null>;
  /** Speed range and the limits of stepping and checks (the limits of app; DEFAULT_LIMITS until then). */
  readonly limits: Readable<AppInfo['limits']>;
  /** Connects through WebSocket (does nothing after a refusal or after a version mismatch). */
  connect(): void;
  /** Disconnects and stops pending timers. */
  close(): void;
  /** Reads `GET api/app` into app. */
  loadApp(): Promise<AppInfo>;
  /** `GET api/configs`: the configuration files to choose from. */
  configs(options?: { readonly signal?: AbortSignalLike | undefined }): Promise<ConfigList>;
  /**
   * `POST api/check`: checks a configuration file (a failed check still gets a successful answer; its result is then
   * not passed). Waits twice the server's check limit (limits.check_timeout_s; waiting its turn, then checking) plus
   * the default HTTP timeout. A check of a `text` may first describe the saved file in the same turn (the server does
   * it when it has no saved descriptions); the second limit covers that.
   */
  check(
    request: CheckRequest | CheckTextRequest,
    options?: { signal?: AbortSignalLike | undefined },
  ): Promise<CheckResult>;
  /**
   * `GET api/config`: the text of a configuration file as it is saved, with the SHA-256 of its bytes (`stamp`).
   * Rejects with an HttpError (`not-a-configuration`, `config-too-large`, `config-unreadable`, ...).
   */
  config(file: string): Promise<ConfigText>;
  /**
   * `POST api/describe`: checks the saved file and saves its participants' descriptions again (after an executable
   * was built again), and returns that check. Waits in the queue of the checks, as long as `check`.
   */
  describe(
    request: DescribeRequest,
    options?: { signal?: AbortSignalLike | undefined },
  ): Promise<CheckResult>;
  /**
   * `POST api/config`: saves a text as a configuration file, with the `stamp` it was read with (null: a new file).
   * Rejects with an HttpError (`save-disabled`, `commands-changed` (also a new file to a server started without
   * `--allow-command-changes`), `config-changed`, `config-busy`,
   * `config-unreadable`, `text-too-large`, ...). Waits in the queue of the checks, as long as `check`.
   */
  saveConfig(request: SaveConfigRequest): Promise<SavedConfig>;
  /**
   * `POST api/connections`: where one network of a configuration file can be connected on the computer of the GUI
   * server. It starts that network's bridge to list (on Windows, Npcap may ask to raise the rights), so ask only when
   * the user opens the choice. Waits in the queue of the checks, as long as `check`.
   */
  connections(
    request: ConnectionsRequest,
    options?: { readonly signal?: AbortSignalLike | undefined },
  ): Promise<Connections>;
  /** `POST api/prepare`: prepares a persistent launcher when eligible. */
  prepare(request: PrepareRequest): Promise<PrepareResponse>;
  /**
   * `GET api/dashboard`: reads the dashboard file next to the configuration file (relative to root) in the form the
   * server checked (found is false if there is none; problems are in errors).
   */
  dashboard(file: string): Promise<DashboardResponse>;
  /** `GET api/scenarios`: the scenario files in `scenarios` next to the configuration file (relative to root). */
  scenarios(
    file: string,
    options?: { readonly signal?: AbortSignalLike | undefined },
  ): Promise<ScenarioList>;
  /** `POST api/scenario`: validate and atomically save a format-2 scenario YAML file under `scenarios/<relative>.yaml`. */
  saveScenario(request: ScenarioSaveRequest): Promise<ScenarioSaveResponse>;
  /**
   * `GET api/recording`: the values written through this server and applied in the current (or last) run, as scenario
   * YAML (null if there has been no run yet). Not written to a file.
   */
  recording(): Promise<Recording | null>;
  /** `GET api/can-monitor`: current or last standalone external CAN monitor summary. */
  canMonitor(): Promise<CanMonitorResponse>;
  /**
   * `POST api/can-monitor`: attach a passive standalone CAN monitor to a local external SIL Kit registry.
   * Normalizes loopback shorthands (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, `:<port>`)
   * and optionally waits for `monitor.state === 'recording'` when `options.waitReady` is `true`.
   */
  startCanMonitor(
    request: CanMonitorStartRequest,
    options?: CanMonitorStartOptions,
  ): Promise<CanMonitorResponse>;
  /** Waits until the active standalone external CAN monitor reaches `state === 'recording'`, rejecting on `'failed'` or `'ended'`. */
  waitCanMonitorReady(options?: CanMonitorReadyOptions): Promise<CanMonitorResponse>;
  /** `POST api/can-monitor/stop`: disconnect the active standalone external CAN monitor (idempotent). */
  stopCanMonitor(): Promise<CanMonitorResponse>;
  /** `GET api/direct/candidates`: lists approved direct Vector XL diagnostic candidates without launching any process. */
  directCandidates(options?: DirectRequestOptions): Promise<DirectList>;
  /** `GET api/direct`: returns all outstanding direct diagnostic targets (`DirectXlOwner` authority). */
  directStatus(options?: DirectRequestOptions): Promise<DirectStatus>;
  /** `POST api/direct/prepare`: describes one approved candidate and enumerates Vector XL channels under a one-shot version. */
  prepareDirect(
    selection: DirectSelection,
    options?: DirectRequestOptions,
  ): Promise<DirectPreparation>;
  /**
   * `POST api/direct/start`: consumes one prepared channel selection once, reserves the row and channel,
   * re-verifies files and hardware identity, and starts the direct diagnostic executable. Never auto-retries.
   */
  startDirect(selection: DirectSelection, options?: DirectRequestOptions): Promise<DirectStarted>;
  /**
   * `POST api/direct/stop-all`: stops the exact displayed set of direct diagnostic targets on `instance`,
   * validating that the reply confirms the same `instance` and every requested target once. Never auto-retries.
   */
  stopAllDirect(
    request: DirectStopRequest,
    options?: DirectRequestOptions,
  ): Promise<DirectStopResponse>;
  /** `GET api/runs/{run_id}/can/summary`: retention stats and per-network drop summary for a run's CAN log. */
  getCanSummary(runId: string, options?: CanRequestOptions): Promise<CanRunSummaryResponse>;
  /** `GET api/runs/{run_id}/can/frames`: cursor-paged, server-filtered CAN frames for live or finished runs. */
  queryCanFrames(
    runId: string,
    params?: CanFramesQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanFramesQueryResponse>;
  /** `GET api/runs/{run_id}/can/buckets`: time-bucketed CAN frame density overview for navigation. */
  getCanBuckets(
    runId: string,
    params?: CanBucketsQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanBucketsResponse>;
  /** `GET api/runs/{run_id}/can/latest`: per-`(network, extended, id)` latest CAN frame summary across the run. */
  getCanLatest(
    runId: string,
    paramsOrOptions?: CanLatestQueryParams & CanRequestOptions,
    options?: CanRequestOptions,
  ): Promise<CanLatestResponse>;
  /** `GET api/runs/{run_id}/can/j1939/messages`: cursor-paged reconstructed 1-message=1-row J1939 messages. */
  queryCanJ1939Messages(
    runId: string,
    params?: CanJ1939MessagesQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanJ1939MessagesResponse>;
  /** `GET api/runs/{run_id}/can/j1939/messages/{seq}`: full reconstructed J1939 message + constituent raw frames. */
  getCanJ1939MessageDetail(
    runId: string,
    seq: number,
    options?: CanRequestOptions,
  ): Promise<CanJ1939MessageDetailResponse>;
  /** `GET api/can-codecs` (optionally filtered to `network`): registered CAN/J1939 runtime signal codecs. */
  listCanCodecs(network?: string, options?: CanRequestOptions): Promise<CanCodecsListResponse>;
  /** `POST api/can-codecs/register`: register a workspace file or uploaded YAML/DBC/JSON signal codec on a network. */
  registerCanCodec(
    request: CanCodecRegisterRequest,
    options?: CanRequestOptions,
  ): Promise<CanCodecRegisterResponse>;
  /** `POST api/can-codecs/unregister`: remove one codec by `id`, clear one `network`, or clear all (`all: true`). */
  unregisterCanCodec(
    request: CanCodecUnregisterRequest,
    options?: CanRequestOptions,
  ): Promise<CanCodecUnregisterResponse>;
  /** `POST api/can-codecs/decode`: statelessly decode a Raw CAN frame or reconstructed J1939 message row. */
  decodeCanRow(
    request: CanCodecDecodeRequest,
    options?: CanRequestOptions,
  ): Promise<CanCodecDecodeResponse>;
  /** `POST api/can-codecs/decode-batch`: statelessly decode a batch of Raw CAN frames and/or J1939 message rows in input order. */
  decodeCanBatch(
    request: CanCodecDecodeBatchRequest,
    options?: CanRequestOptions,
  ): Promise<CanCodecDecodeBatchResponse>;
  /** `POST api/runs/{run_id}/can/exports`: export a completed run's saved `.canlog` to a staged Vector ASC file with report. */
  createCanExport(
    runId: string,
    request?: CanExportCreateRequest,
    options?: CanRequestOptions,
  ): Promise<CanExportCreateResponse>;
}

/**
 * How long to wait for the answer to a start (`api/run`) and a check (`api/check`) (ms). The server runs one check at
 * a time and spends up to check_timeout_s waiting and up to check_timeout_s checking (a start checks a changed
 * configuration file again). Twice that, plus the launcher's start-up and an HTTP margin (DEFAULT_TIMEOUT_MS).
 */
export function longRequestMs(limits: AppInfo['limits']): number {
  return 2 * limits.check_timeout_s * 1000 + DEFAULT_TIMEOUT_MS;
}

/** Whether this runs on Node (only Node's WebSocket can add handshake headers). */
export function isNode(runtime: object = globalThis): boolean {
  const process = (runtime as { process?: { versions?: { node?: unknown } } }).process;
  return typeof process?.versions?.node === 'string';
}

/** Default Origin outside the browser: the server's own origin on Node, none elsewhere. */
export function defaultOrigin(baseUrl: string, runtime: object = globalThis): string | undefined {
  return isNode(runtime) ? new URL(baseUrl).origin : undefined;
}

/** Creates a client for the GUI server. Creating it does not connect (call connect()). */
export function createClient(options: ClientOptions): GuiClient {
  return buildClient(options).client;
}

/** Single-slot mutual exclusion gate per underlying `GuiClient` for high-level `start`. */
export interface RunLifecycleGate {
  isActive(): boolean;
  tryAcquire(): symbol | null;
  release(token: symbol): boolean;
}

function createRunLifecycleGate(): RunLifecycleGate {
  let owner: symbol | null = null;
  return {
    isActive: () => owner !== null,
    tryAcquire(): symbol | null {
      if (owner !== null) return null;
      const token = Symbol('run-lifecycle');
      owner = token;
      return token;
    },
    release(token: symbol): boolean {
      if (owner !== token) return false;
      owner = null;
      return true;
    },
  };
}

/** What the front (front.ts) needs besides the client: the transport and the error sink. */
export interface ClientParts {
  client: GuiClient;
  baseUrl: string;
  answerTimeoutMs: number;
  http: HttpTransport;
  onError: ErrorSink;
  runControl: RunControl;
  sessionFeed: SessionFeed;
  binder: VariableBinder;
  lifecycleGate: RunLifecycleGate;
  connectionEpoch: Readable<number>;
  valuesSimMs: Readable<number | null>;
  /**
   * Permanently seals this owned client on `Front.close()`, blocking all subsequent sends, new subscriptions,
   * and late state mutations before teardown notifications run. Call `client.close()` separately for physical teardown.
   */
  seal(): void;
  /** Returns true once permanently sealed by its owning `Front`. */
  isSealed(): boolean;
}

export interface BatchCoordinator {
  run<T>(fn: () => T): T;
  runCoalesced<T>(fn: () => T): T;
  runWithImmediateStatus<T>(fn: () => T): T;
  isBatching(): boolean;
  isDeferring(): boolean;
  isDeferringStatus(): boolean;
  isPublishing(): boolean;
  scheduleVariable(update: () => void): void;
  markFlush(): void;
  onFlush(listener: () => void): () => void;
  scheduleStatus(publish: () => void): void;
  scheduleCompound(dispatch: () => void): void;
  trackSubscriber(): () => void;
}

function createBatchCoordinator(onError: ErrorSink): BatchCoordinator {
  let depth = 0;
  let forceDeferDepth = 0;
  let immediateStatusDepth = 0;
  let subscriberCount = 0;
  let publishing = false;
  let flushNeeded = false;
  const variableUpdates = new Set<() => void>();
  const flushListeners = new Set<() => void>();
  const statusUpdates = new Set<() => void>();
  const compoundUpdates = new Set<() => void>();

  const runSafe = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      try {
        onError(error);
      } catch (sinkError) {
        rethrowLater(sinkError);
      }
    }
  };

  const drainSet = (set: Set<() => void>): void => {
    if (set.size === 0) return;
    const snapshot = [...set];
    set.clear();
    for (const fn of snapshot) {
      runSafe(fn);
    }
  };

  const hasPending = (): boolean =>
    variableUpdates.size > 0 || flushNeeded || statusUpdates.size > 0 || compoundUpdates.size > 0;

  const drain = (): void => {
    if (publishing) return;
    publishing = true;
    try {
      const MAX_PASSES = 64;
      for (let pass = 0; pass < MAX_PASSES && hasPending(); pass++) {
        drainSet(variableUpdates);
        if (flushNeeded) {
          flushNeeded = false;
          for (const listener of [...flushListeners]) {
            if (!flushListeners.has(listener)) continue;
            runSafe(listener);
          }
        }
        if (variableUpdates.size > 0 || flushNeeded) continue;
        drainSet(statusUpdates);
        if (variableUpdates.size > 0 || flushNeeded || statusUpdates.size > 0) continue;
        drainSet(compoundUpdates);
      }
    } finally {
      variableUpdates.clear();
      flushNeeded = false;
      statusUpdates.clear();
      compoundUpdates.clear();
      publishing = false;
    }
  };

  return {
    run<T>(fn: () => T): T {
      depth += 1;
      try {
        return fn();
      } finally {
        depth -= 1;
        if (depth === 0) drain();
      }
    },
    runCoalesced<T>(fn: () => T): T {
      depth += 1;
      forceDeferDepth += 1;
      try {
        return fn();
      } finally {
        forceDeferDepth -= 1;
        depth -= 1;
        if (depth === 0) drain();
      }
    },
    runWithImmediateStatus<T>(fn: () => T): T {
      immediateStatusDepth += 1;
      try {
        return fn();
      } finally {
        immediateStatusDepth -= 1;
      }
    },
    isBatching: () => depth > 0,
    isDeferring: () => depth > 0 && (forceDeferDepth > 0 || subscriberCount > 0),
    isDeferringStatus: () =>
      depth > 0 && immediateStatusDepth === 0 && (forceDeferDepth > 0 || subscriberCount > 0),
    isPublishing: () => publishing,
    scheduleVariable(update: () => void): void {
      variableUpdates.add(update);
    },
    markFlush(): void {
      flushNeeded = true;
    },
    onFlush(listener: () => void): () => void {
      flushListeners.add(listener);
      return () => {
        flushListeners.delete(listener);
      };
    },
    scheduleStatus(publish: () => void): void {
      statusUpdates.add(publish);
    },
    scheduleCompound(dispatch: () => void): void {
      compoundUpdates.add(dispatch);
    },
    trackSubscriber(): () => void {
      subscriberCount += 1;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        subscriberCount = Math.max(0, subscriberCount - 1);
      };
    },
  };
}

const clientErrorSinks = new WeakMap<GuiClient, ErrorSink>();
const clientStaleChecks = new WeakMap<GuiClient, (ref: VariableRef) => boolean>();
const clientBatches = new WeakMap<GuiClient, BatchCoordinator>();
const observableBatches = new WeakMap<object, BatchCoordinator>();
// A host and its elements can load separate copies of the package. Both
// must enqueue through the coordinator that owns the client's write slots.
const binderKey = Symbol.for('vehicle-sil.variable-binder');
const clientPartsMap = new WeakMap<GuiClient, ClientParts>();

/** Internal lookup of the `ClientParts` backing a `GuiClient` (for sharing one underlying client across `Front`s). */
export function clientPartsOf(client: GuiClient): ClientParts | undefined {
  return clientPartsMap.get(client);
}

/** Use the client's error sink for readables built on top of it. */
export function clientErrorSink(client: GuiClient): ErrorSink | undefined {
  return clientErrorSinks.get(client);
}

/** Check whether a variable reading is awaiting post-reconnect refresh without widening ClientVariables. */
export function isClientVariableStale(client: GuiClient, ref: VariableRef): boolean {
  return clientStaleChecks.get(client)?.(ref) ?? false;
}

/** Internal helper for front-layer helpers to coalesce notifications across a single SessionFeed batch. */
export function clientBatchCoordinator(client: GuiClient): BatchCoordinator | undefined {
  return clientBatches.get(client);
}

/** Registers a Front-owned observable with its owning client's `BatchCoordinator`. */
export function registerObservableBatch(observable: object, batch: BatchCoordinator): void {
  observableBatches.set(observable, batch);
}

/** Looks up the owning `BatchCoordinator` for a registered Front observable, if any. */
export function observableBatchOf(observable: object): BatchCoordinator | undefined {
  return observableBatches.get(observable);
}

/** Internal accessor for the single GuiClient-owned VariableBinder coordinator. */
export function clientVariableBinder(client: GuiClient): VariableBinder | undefined {
  return Object.getOwnPropertyDescriptor(client, binderKey)?.value as VariableBinder | undefined;
}

export const PUBLIC_CLIENT_OPTION_FIELDS = new Set([
  'baseUrl',
  'token',
  'origin',
  'answerTimeoutMs',
  'batchMs',
  'watchPeriodMs',
  'onError',
]);

export const CLIENT_OPTION_FIELDS = new Set([...PUBLIC_CLIENT_OPTION_FIELDS, 'http', 'socket']);

const TOKEN_CONFLICT_MESSAGE = 'options.baseUrl contains a #token= that differs from options.token';

function resolveTokenValue(
  provided: string | null | undefined,
  urlToken: string | null,
): string | null {
  if (urlToken === null) return provided ?? null;
  if (provided === undefined || provided === null) return urlToken;
  if (provided !== urlToken) {
    throw new ActionError('invalid-argument', TOKEN_CONFLICT_MESSAGE, 'refused');
  }
  return provided;
}

/** Rejects URL instances (same- or cross-realm) and `{ href }` objects before own-key copying drops non-enumerable `href`. */
export function rejectHrefOption(record: Record<string, unknown>): void {
  if ('href' in record) {
    throw new ActionError(
      'invalid-argument',
      'options must be a config object, not a URL instance or { href } object; pass a URL string (url.href) or { baseUrl: url.href }',
      'refused',
    );
  }
}

/** Copies only own enumerable properties so inherited config getters/fields are never read or honored. */
export function copyOwnOptions(
  record: Record<string, unknown>,
  keys: readonly string[] = Object.keys(record),
): Record<string, unknown> {
  const own = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    own[key] = record[key];
  }
  return own;
}

function validateAndCopyClientOptions(options: unknown): ClientOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError('invalid-argument', 'options must be an object with baseUrl', 'refused');
  }
  const record = options as Record<string, unknown>;
  rejectHrefOption(record);
  const keys = Object.keys(record);
  const unknown = keys.filter((k) => !CLIENT_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `options has ${unknown.join(', ')}, which connect, createFront and createClient do not know: the fields are ${[...CLIENT_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const candidate = copyOwnOptions(record, keys);
  const baseUrl = candidate['baseUrl'];
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new ActionError(
      'invalid-argument',
      'options.baseUrl must be a non-empty URL string',
      'refused',
    );
  }
  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    throw new ActionError(
      'invalid-argument',
      'options.baseUrl is not a valid absolute URL',
      'refused',
    );
  }
  if (parsedBaseUrl.protocol !== 'http:' && parsedBaseUrl.protocol !== 'https:') {
    throw new ActionError(
      'invalid-argument',
      'options.baseUrl must use http:// or https://',
      'refused',
    );
  }
  const urlToken =
    parsedBaseUrl.hash || baseUrl.includes('#') ? parseServerUrl(baseUrl).token : null;
  const rawToken = candidate['token'] as ClientOptions['token'];
  if (urlToken !== null) {
    if (typeof rawToken === 'function') {
      resolveTokenValue(rawToken(), urlToken);
    } else if (rawToken !== undefined && rawToken !== null) {
      resolveTokenValue(rawToken as string, urlToken);
    }
  }
  const answerTimeoutMs = candidate['answerTimeoutMs'];
  if (
    answerTimeoutMs !== undefined &&
    (typeof answerTimeoutMs !== 'number' ||
      !Number.isFinite(answerTimeoutMs) ||
      answerTimeoutMs <= 0)
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.answerTimeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  const batchMs = candidate['batchMs'];
  if (
    batchMs !== undefined &&
    (typeof batchMs !== 'number' ||
      !Number.isFinite(batchMs) ||
      batchMs < BATCH_MS_MIN ||
      batchMs > BATCH_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.batchMs must be a finite number of milliseconds between ${BATCH_MS_MIN} and ${BATCH_MS_MAX}`,
      'refused',
    );
  }
  const watchPeriodMs = candidate['watchPeriodMs'];
  if (
    watchPeriodMs !== undefined &&
    (typeof watchPeriodMs !== 'number' ||
      !Number.isFinite(watchPeriodMs) ||
      watchPeriodMs < WATCH_PERIOD_MS_MIN ||
      watchPeriodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.watchPeriodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }
  return candidate as unknown as ClientOptions;
}

/** Validates ClientOptions / ConnectOptions at runtime, rejecting unknown (e.g. legacy snake_case) fields. */
export function validateClientOptions(options: unknown): asserts options is ClientOptions {
  validateAndCopyClientOptions(options);
}

function validateDirectRequestOptions(
  options: DirectRequestOptions | undefined,
): ActionError | null {
  if (options === undefined) return null;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return new ActionError('invalid-argument', 'options must be an object', 'refused');
  }
  if (options.timeoutMs !== undefined) {
    if (
      typeof options.timeoutMs !== 'number' ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= 0
    ) {
      return new ActionError(
        'invalid-argument',
        'options.timeoutMs must be a finite number of milliseconds greater than 0',
        'refused',
      );
    }
  }
  if (options.signal?.aborted) {
    return new ActionError(
      'aborted',
      'the direct request was aborted before it was sent',
      'refused',
    );
  }
  return null;
}

function isNonEmptyDirectField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateDirectSelection(selection: DirectSelection): DirectSelection | ActionError {
  if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) {
    return new ActionError(
      'invalid-argument',
      'selection must be an object with non-empty instance, id, and version',
      'refused',
    );
  }
  const { instance, id, version } = selection;
  if (
    !isNonEmptyDirectField(instance) ||
    !isNonEmptyDirectField(id) ||
    !isNonEmptyDirectField(version)
  ) {
    return new ActionError(
      'invalid-argument',
      'selection requires non-empty instance, id, and version strings',
      'refused',
    );
  }
  return { instance, id, version };
}

function validateDirectStopRequest(request: DirectStopRequest): DirectStopRequest | ActionError {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return new ActionError(
      'invalid-argument',
      'stop request must be an object with instance and targets',
      'refused',
    );
  }
  const { instance, targets } = request;
  if (!isNonEmptyDirectField(instance) || !Array.isArray(targets)) {
    return new ActionError(
      'invalid-argument',
      'stop request requires non-empty instance and a targets array',
      'refused',
    );
  }
  const seen = new Set<string>();
  const copy: string[] = [];
  for (const id of targets) {
    if (!isNonEmptyDirectField(id)) {
      return new ActionError(
        'invalid-argument',
        'each target in stop request must be a non-empty string',
        'refused',
      );
    }
    if (seen.has(id)) {
      return new ActionError(
        'invalid-argument',
        `duplicate target ${JSON.stringify(id)} in direct stop request`,
        'refused',
      );
    }
    seen.add(id);
    copy.push(id);
  }
  return { instance, targets: copy };
}

function isConfirmedDirectStopBatch(
  request: DirectStopRequest,
  reply: DirectStopResponse,
): boolean {
  if (reply.instance !== request.instance) return false;
  if (reply.results.length !== request.targets.length) return false;
  const returned = new Set<string>();
  for (const entry of reply.results) {
    if (returned.has(entry.target)) return false;
    returned.add(entry.target);
  }
  return request.targets.every((id) => returned.has(id));
}

/** createClient, and the parts the front door is built from. */
export function buildClient(options: ClientOptions): ClientParts {
  const opts = validateAndCopyClientOptions(options);
  const parsed = new URL(opts.baseUrl);
  const { baseUrl, token: urlToken } =
    parsed.hash || opts.baseUrl.includes('#')
      ? parseServerUrl(opts.baseUrl)
      : { baseUrl: opts.baseUrl, token: null };
  const rawToken = opts.token;
  const token: () => string | null =
    typeof rawToken === 'function'
      ? () => resolveTokenValue(rawToken(), urlToken)
      : () => resolveTokenValue(rawToken, urlToken);
  const onError = opts.onError ?? reportToConsole;
  const origin = opts.origin ?? defaultOrigin(baseUrl);
  let sealed = false;
  const closedClientError = () => new ActionError('closed', 'the client was closed', 'refused');
  const closedBeforeSendHttpError = () =>
    markPreSendError(new HttpError(0, 'the client was closed', null), {
      error: closedClientError(),
    });
  const customHttp = opts.http;
  const rawHttp: HttpTransport = customHttp
    ? (request, done) => {
        const refusal = checkRequestBeforeDispatch(request);
        if (sealed || refusal) {
          cancelRequestHooks(request);
          done({ ok: false, error: sealed ? closedBeforeSendHttpError() : refusal! });
          return;
        }
        commitRequestDispatch(request);
        customHttp(request, done);
      }
    : createFetchTransport(
        { baseUrl, token, origin },
        {
          canSend: () => !sealed,
          refusalError: closedBeforeSendHttpError,
        },
      );
  const http: HttpTransport = (request, done) => {
    if (sealed) {
      cancelRequestHooks(request);
      done({ ok: false, error: closedBeforeSendHttpError() });
      return;
    }
    rawHttp(request, done);
  };
  const sealableReadable = <T>(source: Readable<T>): Readable<T> => ({
    get: () => source.get(),
    subscribe: (listener, subOptions) => {
      if (sealed) return () => undefined;
      return source.subscribe(listener, subOptions);
    },
  });
  const app = new Writable<AppInfo | null>(null, Object.is, onError);
  const limits = new Writable<AppInfo['limits']>(DEFAULT_LIMITS, Object.is, onError);
  app.subscribe((info) => limits.set(info?.limits ?? DEFAULT_LIMITS));

  // Add each feature's fields to the authentication message (for the session copy: where to resend from)
  let feed: SessionFeed | null = null;
  let variablesFeed: VariablesFeed | null = null;
  let canFeed: CanFeed | null = null;
  const connection = new Connection({
    url: webSocketUrl(baseUrl, 'ws'),
    socket: opts.socket ?? webSocketFactory({ origin }),
    greeting: (): AuthMessage[] => [
      {
        type: 'auth',
        token: token() ?? '',
        ...feed?.resumeFields(),
      },
    ],
    afterGreeting: () => [...(variablesFeed?.resume() ?? [])],
    ...(opts.batchMs !== undefined ? { batchMs: opts.batchMs } : {}),
    onError,
  });
  const batch = createBatchCoordinator(onError);
  feed = new SessionFeed(connection, onError, undefined, {
    beforeRunSwitch: (beforeBatch, skippedBatch, current) => {
      variablesFeed?.beforeRunSwitch(beforeBatch, skippedBatch, current);
      if (current()) canFeed?.beforeRunSwitch(beforeBatch, skippedBatch, current);
    },
    stageRunSwitch: (instance, sessionId, instanceChanged) => {
      const notifyVars =
        variablesFeed?.stageRunSwitch(instance, sessionId, instanceChanged) ?? (() => undefined);
      const notifyCan =
        canFeed?.stageRunSwitch(instance, sessionId, instanceChanged) ?? (() => undefined);
      return () => {
        notifyVars();
        notifyCan();
      };
    },
    stageBatch: (rawToDeliver, sessionId) =>
      variablesFeed?.stageValuesSimMs(rawToDeliver, sessionId) ?? (() => undefined),
    runInBatch: (fn) => batch.run(fn),
    runWithImmediateStatus: (fn) => batch.runWithImmediateStatus(fn),
  });
  const session = feed;
  variablesFeed = new VariablesFeed(
    {
      send: (message) => (sealed ? false : connection.send(message)),
      onBatch: (listener) => session.onRawMessages(listener),
    },
    http,
    onError,
    () => limits.get(),
    {
      connection: connection.state,
      epoch: connection.epoch,
      ready: session.ready,
      rejected: session.rejected,
      incompatible: session.incompatible,
      session: session.session,
    },
    opts.watchPeriodMs ?? WATCH_PERIOD_MS,
    opts.batchMs === undefined ? (minMs) => connection.setAutoBatchMs(minMs) : undefined,
  );
  const variables = variablesFeed;
  canFeed = new CanFeed(
    {
      send: (message) => (sealed ? false : connection.send(message)),
      onBatch: (listener) => session.onRawMessages(listener),
    },
    onError,
    () => limits.get().can,
    connection.state,
  );
  const can = canFeed;
  const run = new RunControl(
    session,
    http,
    onError,
    () => longRequestMs(limits.get()),
    (fn) => batch.runCoalesced(fn),
  );
  const time = new TimeControl(
    session.session,
    http,
    () => session.currentTarget(),
    opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS,
    onError,
    (listener) => session.onMessages(listener),
  );

  const binder = new VariableBinder({
    variables,
    connectionState: connection.state,
    ready: session.ready,
    rejected: session.rejected,
    incompatible: session.incompatible,
    connectionEpoch: () => connection.epoch.get(),
    subscribeConnectionEpoch: (listener) => connection.epoch.subscribe(listener),
    session: session.session,
    currentTarget: () => session.currentTarget(),
    onError,
  });

  const pendingMonitorWaits = new Set<() => void>();
  const canConcurrencyGate = createCanConcurrencyGate();
  const lifecycleGate = createRunLifecycleGate();

  /** Sends and parses. after reflects state into the client before resolving, skipped if the client was sealed in flight. */
  const call = <T>(req: HttpRequest, read: (body: unknown) => T, after?: (value: T) => void) => {
    if (sealed) return Promise.reject(closedClientError());
    return new Promise<T>((resolve, reject) =>
      http(req, (outcome) => {
        if (!outcome.ok) {
          const preSend = preSendErrorOf(outcome.error);
          reject(preSend?.error !== undefined ? preSend.error : outcome.error);
          return;
        }
        try {
          const value = read(outcome.body);
          if (!sealed) {
            after?.(value);
          }
          resolve(value);
        } catch (error) {
          reject(error);
        }
      }),
    );
  };

  const closedWatch = (): ReturnType<ClientVariables['watch']> => ({
    values: { get: () => ({}), subscribe: () => () => undefined },
    value: () => undefined,
    history: () => [],
    close: () => undefined,
  });

  const closedBinding = (ref: VariableRef): VariableBinding => {
    const snap: BoundVariable = {
      ref,
      info: undefined,
      reading: undefined,
      availability: 'unknown',
      condition: { kind: 'unavailable', status: 'unknown' },
      block: 'disconnected',
      launcherReason: null,
      pending: null,
      writeStatus: IDLE_WRITE_STATUS,
    };
    return {
      ref,
      state: { get: () => snap, subscribe: () => () => undefined },
      history: () => [],
      setVisible: () => undefined,
      write: () => undefined,
      reject: () => undefined,
      clearInvalid: () => undefined,
      close: () => undefined,
    };
  };

  // Expose only the read side and the safe operations (not the methods of the internal parts)
  const client: ClientParts['client'] = {
    connection: {
      state: sealableReadable(connection.state),
      epoch: sealableReadable(connection.epoch),
      failures: sealableReadable(connection.failures),
      lastClose: sealableReadable(connection.lastClose),
      tryAgainReason: sealableReadable(connection.tryAgainReason),
      onBatch: (listener) => (sealed ? () => undefined : connection.onBatch(listener)),
      onUnreadable: (listener) => (sealed ? () => undefined : connection.onUnreadable(listener)),
    },
    session: {
      session: sealableReadable(session.session),
      currentTarget: () => session.currentTarget(),
      currentInstance: () => session.currentInstance(),
      runSwitchSeq: () => session.runSwitchSeq(),
      ready: sealableReadable(session.ready),
      allowed: sealableReadable(session.allowed),
      runtime: sealableReadable(session.runtime),
      timelines: sealableReadable(session.timelines),
      lastEventAt: sealableReadable(session.lastEventAt),
      notices: sealableReadable(session.notices),
      rejected: sealableReadable(session.rejected),
      incompatible: sealableReadable(session.incompatible),
      onMessages: (listener) => (sealed ? () => undefined : session.onMessages(listener)),
      report: (message, count) => {
        if (!sealed) session.report(message, count);
      },
      dismissNotice: (id) => {
        if (!sealed) session.dismissNotice(id);
      },
    },
    run: {
      starting: sealableReadable(run.starting),
      stopping: sealableReadable(run.stopping),
      currentStopping: sealableReadable(run.currentStopping),
      stopWhileStarting: sealableReadable(run.stopWhileStarting),
      error: sealableReadable(run.error),
      start: (request) => (sealed ? Promise.reject(closedClientError()) : run.start(request)),
      stop: () => (sealed ? Promise.reject(closedClientError()) : run.stop()),
      forceStop: () => (sealed ? Promise.reject(closedClientError()) : run.forceStop()),
    },
    time: {
      state: sealableReadable(time.state),
      answerTimeoutMs: time.answerTimeoutMs,
      pause: () => (sealed ? { sent: false, reason: 'no-session' } : time.pause()),
      resume: () => (sealed ? { sent: false, reason: 'no-session' } : time.resume()),
      step: (ms) => (sealed ? { sent: false, reason: 'no-session' } : time.step(ms)),
      runUntil: (atMs) => (sealed ? { sent: false, reason: 'no-session' } : time.runUntil(atMs)),
      setSpeed: (value) => (sealed ? { sent: false, reason: 'no-session' } : time.setSpeed(value)),
      send: (command) => (sealed ? { sent: false, reason: 'no-session' } : time.send(command)),
    },
    variables: {
      state: sealableReadable(variables.state),
      operations: sealableReadable(variables.operations),
      watchProblem: sealableReadable(variables.watchProblem),
      watch: (wanted, watchOptions) =>
        sealed ? closedWatch() : variables.watch(wanted, watchOptions),
      enqueue: (writes, writeOptions) =>
        sealed
          ? Promise.reject(new WriteError('closed', 'the client was closed', 'closed'))
          : variables.enqueue(writes, writeOptions),
      write: (writes, writeOptions) =>
        sealed
          ? Promise.reject(new WriteError('closed', 'the client was closed', 'closed'))
          : variables.write(writes, writeOptions),
      bind: (ref, bindOptions) => (sealed ? closedBinding(ref) : binder.bind(ref, bindOptions)),
      [RUN_EPOCH]: () => variables.runEpoch(),
    } as InternalClientVariables,
    can: {
      state: () => can.state(),
      subscribe: (listener) => (sealed ? () => undefined : can.subscribe(listener)),
      watch: (watchOptions) => (sealed ? () => undefined : can.watch(watchOptions)),
      clear: () => {
        if (!sealed) can.clear();
      },
    },
    app: sealableReadable(app.readonly()),
    limits: sealableReadable(limits.readonly()),
    connect: () => {
      if (!sealed && !session.stopped) connection.connect();
    },
    close: () => {
      for (const abortWait of [...pendingMonitorWaits]) {
        abortWait();
      }
      pendingMonitorWaits.clear();
      canConcurrencyGate.abortAll(new ActionError('closed', 'the client was closed', 'unknown'));
      binder.dispose();
      variables.dispose();
      connection.close();
      run.dispose();
      time.dispose();
      can.dispose();
    },
    loadApp: () => call({ method: 'GET', path: 'api/app' }, readAppInfo, (info) => app.set(info)),
    configs: (reqOptions) =>
      call(
        {
          method: 'GET',
          path: 'api/configs',
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readConfigList,
      ),
    config: (file) =>
      call({ method: 'GET', path: `api/config?file=${encodeURIComponent(file)}` }, readConfigText),
    describe: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/describe',
          body,
          timeoutMs: longRequestMs(limits.get()),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readCheckResponse,
      ),
    saveConfig: (body) =>
      call(
        { method: 'POST', path: 'api/config', body, timeoutMs: longRequestMs(limits.get()) },
        readSavedConfig,
      ),
    dashboard: (file) =>
      call(
        { method: 'GET', path: `api/dashboard?file=${encodeURIComponent(file)}` },
        readDashboardResponse,
      ),
    scenarios: (file, reqOptions) =>
      call(
        {
          method: 'GET',
          path: `api/scenarios?file=${encodeURIComponent(file)}`,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readScenarioList,
      ),
    saveScenario: (body) =>
      call(
        { method: 'POST', path: 'api/scenario', body, timeoutMs: longRequestMs(limits.get()) },
        readScenarioSaveResponse,
      ),
    recording: () => call({ method: 'GET', path: 'api/recording' }, readRecording),
    canMonitor: () => call({ method: 'GET', path: 'api/can-monitor' }, readCanMonitorResponse),
    startCanMonitor: async (body, startOptions) => {
      if (sealed) throw closedClientError();
      if (startOptions?.waitReady) {
        if (startOptions.readyTimeoutMs !== undefined) {
          validateMonitorReadyTimeout(startOptions.readyTimeoutMs, 'readyTimeoutMs');
        } else if (startOptions.timeoutMs !== undefined) {
          validateMonitorReadyTimeout(startOptions.timeoutMs, 'timeoutMs');
        }
        if (startOptions.signal?.aborted) {
          throw new ActionError(
            'aborted',
            'aborted while waiting for CAN monitor readiness',
            'unknown',
          );
        }
      }
      const normalizedBody: CanMonitorStartRequest = {
        ...body,
        registry_uri: normalizeCanMonitorRegistryUri(body.registry_uri),
      };
      const resp = await call(
        {
          method: 'POST',
          path: 'api/can-monitor',
          body: normalizedBody,
          ...(startOptions?.signal ? { signal: startOptions.signal } : {}),
          ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
        },
        readCanMonitorResponse,
      );
      if (!startOptions?.waitReady) {
        return resp;
      }
      if (sealed) {
        throw new ActionError(
          'closed',
          'client closed while waiting for CAN monitor readiness',
          'unknown',
        );
      }
      return waitCanMonitorReadyInternal(
        {
          ...(startOptions.readyTimeoutMs !== undefined
            ? { timeoutMs: startOptions.readyTimeoutMs }
            : startOptions.timeoutMs !== undefined
              ? { timeoutMs: startOptions.timeoutMs }
              : {}),
          ...(startOptions.signal ? { signal: startOptions.signal } : {}),
        },
        resp,
      );
    },
    waitCanMonitorReady: (readyOptions) =>
      sealed ? Promise.reject(closedClientError()) : waitCanMonitorReadyInternal(readyOptions),
    stopCanMonitor: () =>
      call({ method: 'POST', path: 'api/can-monitor/stop', body: {} }, readCanMonitorResponse),
    directCandidates: (reqOptions) => {
      if (sealed) return Promise.reject(closedClientError());
      const bad = validateDirectRequestOptions(reqOptions);
      if (bad) return Promise.reject(bad);
      return call(
        {
          method: 'GET',
          path: 'api/direct/candidates',
          timeoutMs: reqOptions?.timeoutMs ?? 10_000,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readDirectList,
      );
    },
    directStatus: (reqOptions) => {
      if (sealed) return Promise.reject(closedClientError());
      const bad = validateDirectRequestOptions(reqOptions);
      if (bad) return Promise.reject(bad);
      return call(
        {
          method: 'GET',
          path: 'api/direct',
          timeoutMs: reqOptions?.timeoutMs ?? 10_000,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readDirectStatus,
      );
    },
    prepareDirect: (selection, reqOptions) => {
      if (sealed) return Promise.reject(closedClientError());
      const body = validateDirectSelection(selection);
      if (body instanceof ActionError) return Promise.reject(body);
      const bad = validateDirectRequestOptions(reqOptions);
      if (bad) return Promise.reject(bad);
      return call(
        {
          method: 'POST',
          path: 'api/direct/prepare',
          body,
          timeoutMs: reqOptions?.timeoutMs ?? 25_000,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readDirectPreparation,
      );
    },
    startDirect: (selection, reqOptions) => {
      if (sealed) return Promise.reject(closedClientError());
      const body = validateDirectSelection(selection);
      if (body instanceof ActionError) return Promise.reject(body);
      const bad = validateDirectRequestOptions(reqOptions);
      if (bad) return Promise.reject(bad);
      return call(
        {
          method: 'POST',
          path: 'api/direct/start',
          body,
          timeoutMs: reqOptions?.timeoutMs ?? 35_000,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readDirectStarted,
      );
    },
    stopAllDirect: async (request, reqOptions) => {
      if (sealed) throw closedClientError();
      const body = validateDirectStopRequest(request);
      if (body instanceof ActionError) throw body;
      const bad = validateDirectRequestOptions(reqOptions);
      if (bad) throw bad;
      const reply = await call(
        {
          method: 'POST',
          path: 'api/direct/stop-all',
          body,
          timeoutMs: reqOptions?.timeoutMs ?? 20_000,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readDirectStopResponse,
      );
      if (!isConfirmedDirectStopBatch(body, reply)) {
        throw new ActionError(
          'unconfirmed-batch',
          'direct stop response did not confirm every requested target on the same instance',
          'unknown',
        );
      }
      return reply;
    },
    getCanSummary: (runId, reqOptions) =>
      sealed
        ? Promise.reject(closedClientError())
        : canConcurrencyGate.run(
            (signal) =>
              call(
                {
                  method: 'GET',
                  path: buildCanSummaryPath(runId),
                  signal,
                  ...(reqOptions?.timeoutMs !== undefined
                    ? { timeoutMs: reqOptions.timeoutMs }
                    : {}),
                },
                readCanRunSummary,
              ),
            reqOptions?.signal,
          ),
    queryCanFrames: (runId, params, reqOptions) =>
      sealed
        ? Promise.reject(closedClientError())
        : canConcurrencyGate.run(
            (signal) =>
              call(
                {
                  method: 'GET',
                  path: buildCanFramesQueryPath(runId, params),
                  signal,
                  ...(reqOptions?.timeoutMs !== undefined
                    ? { timeoutMs: reqOptions.timeoutMs }
                    : {}),
                },
                readCanFramesQuery,
              ),
            reqOptions?.signal,
          ),
    getCanBuckets: (runId, params, reqOptions) =>
      sealed
        ? Promise.reject(closedClientError())
        : canConcurrencyGate.run(
            (signal) =>
              call(
                {
                  method: 'GET',
                  path: buildCanBucketsQueryPath(runId, params),
                  signal,
                  ...(reqOptions?.timeoutMs !== undefined
                    ? { timeoutMs: reqOptions.timeoutMs }
                    : {}),
                },
                readCanBuckets,
              ),
            reqOptions?.signal,
          ),
    getCanLatest: (runId, paramsOrOptions, reqOptions) => {
      if (sealed) return Promise.reject(closedClientError());
      const callerSignal = reqOptions?.signal ?? paramsOrOptions?.signal;
      const timeoutMs = reqOptions?.timeoutMs ?? paramsOrOptions?.timeoutMs;
      return canConcurrencyGate.run(
        (signal) =>
          call(
            {
              method: 'GET',
              path: buildCanLatestPath(runId, paramsOrOptions),
              signal,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            },
            readCanLatest,
          ),
        callerSignal,
      );
    },
    queryCanJ1939Messages: (runId, params, reqOptions) =>
      sealed
        ? Promise.reject(closedClientError())
        : canConcurrencyGate.run(
            (signal) =>
              call(
                {
                  method: 'GET',
                  path: buildCanJ1939MessagesPath(runId, params),
                  signal,
                  ...(reqOptions?.timeoutMs !== undefined
                    ? { timeoutMs: reqOptions.timeoutMs }
                    : {}),
                },
                readCanJ1939Messages,
              ),
            reqOptions?.signal,
          ),
    getCanJ1939MessageDetail: (runId, seq, reqOptions) =>
      sealed
        ? Promise.reject(closedClientError())
        : canConcurrencyGate.run(
            (signal) =>
              call(
                {
                  method: 'GET',
                  path: buildCanJ1939MessageDetailPath(runId, seq),
                  signal,
                  ...(reqOptions?.timeoutMs !== undefined
                    ? { timeoutMs: reqOptions.timeoutMs }
                    : {}),
                },
                readCanJ1939MessageDetail,
              ),
            reqOptions?.signal,
          ),
    listCanCodecs: (network, reqOptions) =>
      call(
        {
          method: 'GET',
          path: buildCanCodecsListPath(network),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        },
        readCanCodecsListResponse,
      ),
    registerCanCodec: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/can-codecs/register',
          body,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        },
        readCanCodecRegisterResponse,
      ),
    unregisterCanCodec: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/can-codecs/unregister',
          body,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        },
        readCanCodecUnregisterResponse,
      ),
    decodeCanRow: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/can-codecs/decode',
          body,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        },
        readCanCodecDecodeResponse,
      ),
    decodeCanBatch: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/can-codecs/decode-batch',
          body,
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        },
        readCanCodecDecodeBatchResponse,
      ),
    createCanExport: (runId, body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: buildCanExportsPath(runId),
          body: body ?? {},
          timeoutMs: reqOptions?.timeoutMs ?? longRequestMs(limits.get()),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readCanExportCreateResponse,
      ),
    check: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/check',
          body,
          timeoutMs: longRequestMs(limits.get()),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readCheckResponse,
      ),
    connections: (body, reqOptions) =>
      call(
        {
          method: 'POST',
          path: 'api/connections',
          body,
          timeoutMs: longRequestMs(limits.get()),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
        readConnections,
      ),
    prepare: (body) =>
      call(
        {
          method: 'POST',
          path: 'api/prepare',
          body,
          timeoutMs: longRequestMs(limits.get()),
        },
        readPrepareResponse,
      ),
  };
  function monitorTerminalError(mon: CanMonitorResponse['monitor']): ActionError {
    if (mon === null) {
      return new ActionError('can-monitor-stopped', 'no external CAN monitor is active', 'refused');
    }
    if (mon.state === 'failed') {
      return new ActionError(
        'can-monitor-failed',
        mon.error ?? 'external CAN monitor failed to start',
        'refused',
      );
    }
    return new ActionError(
      'can-monitor-ended',
      mon.error ?? 'external CAN monitor ended before recording started',
      'refused',
    );
  }

  function validateMonitorReadyTimeout(
    rawTimeout: number | undefined,
    fieldName: 'timeoutMs' | 'readyTimeoutMs',
  ): number {
    if (
      rawTimeout !== undefined &&
      (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)
    ) {
      throw new ActionError(
        'invalid-argument',
        `options.${fieldName} must be a finite number of milliseconds greater than 0`,
        'refused',
      );
    }
    return rawTimeout ?? DEFAULT_TIMEOUT_MS;
  }

  function waitCanMonitorReadyInternal(
    readyOptions?: CanMonitorReadyOptions,
    initialResponse?: CanMonitorResponse,
  ): Promise<CanMonitorResponse> {
    if (sealed) {
      return Promise.reject(
        initialResponse !== undefined
          ? new ActionError(
              'closed',
              'client closed while waiting for CAN monitor readiness',
              'unknown',
            )
          : closedClientError(),
      );
    }
    let timeoutMs: number;
    try {
      timeoutMs = validateMonitorReadyTimeout(readyOptions?.timeoutMs, 'timeoutMs');
    } catch (err) {
      return Promise.reject(err);
    }
    const signal = readyOptions?.signal;
    if (signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'aborted while waiting for CAN monitor readiness', 'unknown'),
      );
    }

    if (initialResponse !== undefined) {
      const mon = initialResponse.monitor;
      if (mon === null || mon.state === 'failed' || mon.state === 'ended') {
        return Promise.reject(monitorTerminalError(mon));
      }
      if (mon.state === 'recording') {
        return Promise.resolve(initialResponse);
      }
    }

    const expectedId = initialResponse?.monitor?.id;
    let fallbackInstance = initialResponse?.instance ?? session.currentInstance() ?? '';
    let seenExpectedOnWs = false;

    const evaluateSnapshot = (): CanMonitorResponse | ActionError | null => {
      const snap = can.state();
      const wsMon = snap.monitor;
      if (wsMon === null) {
        return null;
      }
      if (expectedId !== undefined) {
        if (wsMon.id !== expectedId) {
          return seenExpectedOnWs
            ? new ActionError(
                'can-monitor-replaced',
                `external CAN monitor '${expectedId}' was replaced by '${wsMon.id}'`,
                'refused',
              )
            : null;
        }
        seenExpectedOnWs = true;
      }
      const inst = session.currentInstance() || fallbackInstance;
      if (wsMon.state === 'recording' && snap.summary !== null && inst.length > 0) {
        return {
          instance: inst,
          monitor: {
            id: wsMon.id,
            registry_uri: wsMon.registry_uri || initialResponse?.monitor?.registry_uri || '',
            networks:
              wsMon.networks.length > 0
                ? [...wsMon.networks]
                : [...(initialResponse?.monitor?.networks ?? snap.summary.networks)],
            participant_name:
              wsMon.participant_name ?? initialResponse?.monitor?.participant_name ?? null,
            state: 'recording',
            error: wsMon.error,
            can: snap.summary,
          },
        };
      }
      if (wsMon.state === 'failed' || wsMon.state === 'ended') {
        return new ActionError(
          wsMon.state === 'failed' ? 'can-monitor-failed' : 'can-monitor-ended',
          wsMon.error ??
            (wsMon.state === 'failed'
              ? 'external CAN monitor failed to start'
              : 'external CAN monitor ended before recording started'),
          'refused',
        );
      }
      return null;
    };

    const immediateWs = evaluateSnapshot();
    if (immediateWs !== null) {
      return immediateWs instanceof ActionError
        ? Promise.reject(immediateWs)
        : Promise.resolve(immediateWs);
    }

    return new Promise<CanMonitorResponse>((resolve, reject) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let pollAc: AbortController | null = null;
      let unsubCan: (() => void) | null = null;
      let unsubConn: (() => void) | null = null;
      let unsubReady: (() => void) | null = null;

      const isWsSynced = () => connection.state.get() === 'open' && session.ready.get();

      const clearPollTimer = () => {
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
      };

      const cleanup = () => {
        pendingMonitorWaits.delete(onClosed);
        clearTimeout(timeoutTimer);
        clearPollTimer();
        if (pollAc !== null) {
          pollAc.abort();
          pollAc = null;
        }
        unsubCan?.();
        unsubCan = null;
        unsubConn?.();
        unsubConn = null;
        unsubReady?.();
        unsubReady = null;
        signal?.removeEventListener('abort', onAbort);
      };

      const finishOk = (resp: CanMonitorResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(resp);
      };

      const finishErr = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        finishErr(
          new ActionError('aborted', 'aborted while waiting for CAN monitor readiness', 'unknown'),
        );
      };

      const onClosed = () => {
        finishErr(
          new ActionError(
            'closed',
            'client closed while waiting for CAN monitor readiness',
            'unknown',
          ),
        );
      };

      const timeoutTimer = setTimeout(() => {
        finishErr(
          new ActionError(
            'timeout',
            `timed out after ${timeoutMs} ms waiting for external CAN monitor to reach 'recording'`,
            'unknown',
          ),
        );
      }, timeoutMs);

      pendingMonitorWaits.add(onClosed);
      signal?.addEventListener('abort', onAbort, { once: true });

      const checkWsSnapshot = () => {
        const res = evaluateSnapshot();
        if (res === null) return;
        if (res instanceof ActionError) finishErr(res);
        else finishOk(res);
      };

      unsubCan = can.subscribe(checkWsSnapshot);

      const schedulePoll = (delayMs: number) => {
        if (settled || pollTimer !== null || pollAc !== null) return;
        pollTimer = setTimeout(async () => {
          pollTimer = null;
          if (settled || isWsSynced()) return;
          const ac = new AbortController();
          pollAc = ac;
          try {
            const resp = await call(
              {
                method: 'GET',
                path: 'api/can-monitor',
                signal: ac.signal,
                timeoutMs: Math.min(timeoutMs, DEFAULT_TIMEOUT_MS),
              },
              readCanMonitorResponse,
            );
            if (settled) return;
            fallbackInstance = resp.instance;
            const mon = resp.monitor;
            if (mon === null) {
              finishErr(monitorTerminalError(null));
              return;
            }
            if (expectedId !== undefined && mon.id !== expectedId) {
              finishErr(
                new ActionError(
                  'can-monitor-replaced',
                  `external CAN monitor '${expectedId}' was replaced by '${mon.id}'`,
                  'refused',
                ),
              );
              return;
            }
            if (mon.state === 'recording') {
              finishOk(resp);
              return;
            }
            if (mon.state === 'failed' || mon.state === 'ended') {
              finishErr(monitorTerminalError(mon));
              return;
            }
          } catch (err) {
            if (settled || ac.signal.aborted) return;
            finishErr(err);
          } finally {
            if (pollAc === ac) pollAc = null;
            if (!settled && !isWsSynced() && pollTimer === null) {
              schedulePoll(50);
            }
          }
        }, delayMs);
      };

      const syncTransportFallback = () => {
        if (settled) return;
        if (isWsSynced()) {
          clearPollTimer();
          checkWsSnapshot();
        } else if (pollTimer === null && pollAc === null) {
          schedulePoll(0);
        }
      };

      unsubConn = connection.state.subscribe(syncTransportFallback);
      unsubReady = session.ready.subscribe(syncTransportFallback);

      if (!isWsSynced()) {
        schedulePoll(initialResponse === undefined ? 0 : 50);
      }
    });
  }

  clientErrorSinks.set(client, onError);
  clientStaleChecks.set(client, (ref) => variables.isStale(ref));
  clientBatches.set(client, batch);
  registerVariablesState(client.variables.state, variables);
  Object.defineProperty(client, binderKey, { value: binder });
  registerSessionSyncedTarget(
    client.session,
    () => session.syncedTarget(),
    () => session.hasSynced(),
    () => session.syncedInstance(),
    () => session.helloResyncSeq(),
  );
  const parts: ClientParts = {
    client,
    baseUrl,
    answerTimeoutMs: opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS,
    http,
    onError,
    runControl: run,
    sessionFeed: session,
    binder,
    lifecycleGate,
    connectionEpoch: connection.epoch,
    valuesSimMs: variables.valuesSimMs,
    seal: () => {
      sealed = true;
    },
    isSealed: () => sealed,
  };
  clientPartsMap.set(client, parts);
  return parts;
}
