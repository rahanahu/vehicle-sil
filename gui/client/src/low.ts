// Low-level client, transport injection, session copy, and direct request APIs (`@vehicle-sil/gui-client/low`).
// DOM-free public types. `ActionError` is the exact same class exported by the root `@vehicle-sil/gui-client` entry.

export { DEFAULT_LIMITS, createClient } from './client';
export type {
  CanMonitorReadyOptions,
  CanMonitorStartOptions,
  ClientOptions,
  GuiClient,
} from './client';

export { createFrontWithTransport, getLowClient } from './front';
export type { CreateFrontWithTransportOptions } from './front';

export { ActionError } from './front-types';
export type { AbortSignalLike, Front, PublicConnectionOptions } from './front-types';

export { BATCH_MS, TRY_AGAIN_LATER, webSocketFactory } from './connection';
export type {
  ClientConnection,
  CloseInfo,
  ConnectionState,
  SocketFactory,
  SocketHandlers,
  SocketLike,
} from './connection';

export { DEFAULT_TIMEOUT_MS, HttpError, errorMessage, fetchTransport } from './http';
export type {
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  FetchTransportOptions,
  HttpOutcome,
  HttpRequest,
  HttpTransport,
} from './http';

export { TOKEN_STORAGE_KEY, parseServerUrl, takeToken } from './token';
export type { TokenPlace } from './token';

export type { ClientSession, Notice, RunTarget } from './session';
export {
  isHolding,
  isLauncherAlive,
  isLauncherFinishing,
  isRunActive,
  isScenarioHandedOver,
  isScenarioRunning,
  isSessionRunning,
  launcherAnswer,
  phaseIndex,
  runOutcome,
} from './session-state';
export type {
  CommandView,
  LauncherAnswer,
  LauncherView,
  LogLine,
  LogSource,
  ParticipantView,
  Reason,
  RunOutcome,
  ScenarioView,
  SessionView,
  TimeView,
} from './session-state';

export type { ClientRun, StopAction } from './run';
export { ANSWER_TIMEOUT_MS } from './time';
export type {
  ClientTime,
  Lateness,
  NotSentReason,
  SendResult,
  TimeFailure,
  TimeState,
} from './time';

export {
  HISTORY_MAX,
  HISTORY_TOTAL_MAX,
  OPERATIONS_KEPT,
  WATCH_PERIODS_MS,
  WATCH_PERIOD_MS,
  WRITE_TIMEOUT_MS,
  WriteError,
} from './variables';
export type {
  ClientVariables,
  HistoryPoint,
  InitialCatalogCode,
  InitialCatalogStatus,
  OperationPeer,
  OperationView,
  QueuedOperation,
  VariableInfo,
  VariablePeer,
  VariableReading,
  VariableRef,
  VariableValue,
  VariableWatch,
  VariablesState,
  VariablesStatus,
  WatchOptions,
  WatchProblem,
  WatchValues,
  WaveformGapKind,
  WriteAppliedWaitOptions,
  WriteOptions,
  WriteTargetRef,
  WriteWaitOptions,
} from './variables';

export { DROPPED_MESSAGE } from './variable-binding';
export type { BindOptions, BoundVariable, VariableBinding } from './variable-binding';
export { isWriteError } from './variable-state';
export type {
  ValueCondition,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
} from './variable-state';

export type {
  CanDropCounts,
  CanFrame,
  CanMonitorMeta,
  CanMonitorState,
  CanMonitorSummary,
  CanNetworkDrops,
  CanRawFrame,
  CanSnapshot,
  CanState,
  CanSummary,
  CanVisibilityState,
  CanWatchOptions,
  ClientCan,
} from './can';

export type { Readable, SubscribeOptions } from './values';

export { diagnosticPeers } from './diagnostic-peers';
export type {
  DiagnosticDefinition,
  DiagnosticPreparation,
  DiagnosticTarget,
} from './diagnostic-peers';
