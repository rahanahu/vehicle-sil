// Client for the vehicle-sil GUI server (`@vehicle-sil/gui-client`). Only what this file exports is public.
// Anything else (functions and types inside the other files, `internal.ts`) may change without notice. No dependency
// on a framework (Angular, RxJS and so on). Adding is easy, removing is hard: add an export once someone needs it.

// Client: connection, session copy, run and time control, server information
export { DEFAULT_LIMITS, createClient } from './client';
export type { ClientOptions, GuiClient } from './client';
export type { ClientConnection, CloseInfo, ConnectionState } from './connection';
export type { ClientSession, Notice, RunTarget } from './session';
export type { ClientRun, StopAction } from './run';
export type {
  ClientTime,
  Lateness,
  NotSentReason,
  SendResult,
  TimeFailure,
  TimeState,
} from './time';
export { ANSWER_TIMEOUT_MS } from './time';

// Front door: `connect()` returns it. Built on the client above (`front.low`); the client keeps its names and shapes.
export { connect, createFront, until, watch } from './front';
export type { ConnectOptions, UntilOptions } from './front';
export { watchVariables } from './watch-variables';
export type {
  VariableGroupSnapshot,
  VariableRefMap,
  WatchVariablesOptions,
} from './watch-variables';
export { ActionError } from './front-types';
export type {
  ConnectEntry,
  ConnectListError,
  ConnectTarget,
  Control,
  EndKind,
  Front,
  FrontClock,
  FrontControls,
  FrontResult,
  FrontRun,
  FrontScenario,
  FrontStatus,
  FrontTime,
  FrontVariable,
  FrontWriteOptions,
  Intent,
  Link,
  OperationName,
  Outside,
  Pacing,
  QueuedWrite,
  Reason,
  RunState,
  VariableView,
  WriteResult,
} from './front-types';

// Token (the #token= of the URL the server printed)
export { TOKEN_STORAGE_KEY, parseServerUrl, takeToken } from './token';
export type { TokenPlace } from './token';

// ECU variables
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
  WriteOptions,
  WriteWaitOptions,
} from './variables';

// Binding one variable to one widget (client.variables.bind): value state, whether it can be written, write status
export { DROPPED_MESSAGE } from './variable-binding';
export type { BindOptions, BoundVariable, VariableBinding } from './variable-binding';
export {
  hasRange,
  isWriteError,
  normalizeNumberText,
  parseVariableNumber,
  sameEditableSchema,
  validateVariableNumber,
  valueCondition,
  writeBlock,
} from './variable-state';
export type {
  ConditionInput,
  NumberValidationProblem,
  NumberValidationResult,
  ValueCondition,
  WriteBlock,
  WriteBlockInput,
  WriteStatus,
  WriteValue,
} from './variable-state';

// Live CAN trace and J1939 helpers
export {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  CAN_WATCH_PERIOD_MS,
  MAX_CLIENT_CAN_FRAMES,
  MAX_WINDOW_ROWS,
  createLazyCanFrame,
  decodeCanRawFrameJ1939,
  formatCanRawFrameData,
  formatCanRawFrameId,
  isCanFrameExtended,
  isCanFrameFd,
  isCanFrameRtr,
} from './can';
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
export {
  J1939_DECODE_CACHE_CAPACITY,
  decodeJ1939Cached,
  decodeJ1939Id,
  formatCanDataHex,
  formatCanIdHex,
  formatCanIdHexCached,
  parseCanHexId,
} from './can-j1939';
export type { J1939DaKind, J1939Decoded } from './can-j1939';
export {
  CanLatestAccumulator,
  MAX_CAN_LATEST_KEYS,
  aggregateCanLatest,
  buildCanLatestEntry,
  diffCanPayloadHex,
  isCanLatestStale,
} from './can-latest';
export type { CanLatestEntry, CanPayloadDiff } from './can-latest';
export {
  DEFAULT_CAN_BUCKET_COUNT,
  DEFAULT_CAN_MAX_PREDICATE_PAGES,
  DEFAULT_CAN_MAX_SCAN_HOPS,
  DEFAULT_CAN_QUERY_PAGE_SIZE,
  DEFAULT_CAN_SCAN_LIMIT_CHUNKS,
  createCanQueryController,
  queryItemToCanFrame,
} from './can-query';
export type {
  CanBucketsLoadOptions,
  CanFramePredicate,
  CanJ1939MessagePredicate,
  CanJ1939QueryFetchOptions,
  CanLatestLoadOptions,
  CanQueryClient,
  CanQueryController,
  CanQueryControllerOptions,
  CanQueryFetchOptions,
  CanQueryMode,
  CanQueryProgress,
  CanQueryState,
} from './can-query';

// Read-only values
export type { Readable } from './values';

// Substitutable transports (WebSocket, HTTP)
export { BATCH_MS, TRY_AGAIN_LATER, webSocketFactory } from './connection';
export type { SocketFactory, SocketHandlers, SocketLike } from './connection';
export { DEFAULT_TIMEOUT_MS, HttpError, errorMessage, fetchTransport } from './http';
export type { FetchTransportOptions, HttpOutcome, HttpRequest, HttpTransport } from './http';

// Shape of the session copy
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
  RunOutcome,
  ScenarioView,
  SessionView,
  TimeView,
} from './session-state';

// Shapes of the server API (gui/protocol/ is the authority), and parsers for those who read the API themselves
export {
  PHASES,
  PROTOCOL_VERSION,
  ProtocolError,
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanJ1939MessageDetailPath,
  buildCanJ1939MessagesPath,
  buildCanLatestPath,
  buildCanSummaryPath,
  readAppInfo,
  readCanBuckets,
  readCanDropCounts,
  readCanFramesQuery,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
  readCanLatest,
  readCanMonitorMeta,
  readCanMonitorResponse,
  readCanMonitorSummary,
  readCanRetention,
  readCanRunSummary,
  readCanSummary,
  readCheckResponse,
  readConfigList,
  readConfigText,
  readSavedConfig,
  readConnections,
  readDashboardResponse,
  readPrepareResponse,
  readRecording,
  readRunResponse,
  readRuntimeStatus,
  readScenarioList,
  readServerMessage,
  readSessionAllowed,
  readSessionResponse,
  readSessionRuntime,
  readTimeResponse,
  readVariablesSummary,
  readWriteResponse,
  severityRank,
} from './protocol';
export type {
  AfterScenario,
  AppInfo,
  AuthMessage,
  CanBucketItem,
  CanBucketsQueryParams,
  CanBucketsResponse,
  CanFilterParams,
  CanFrameTuple,
  CanFramesMessage,
  CanFramesQueryParams,
  CanFramesQueryResponse,
  CanJ1939ConstituentFrame,
  CanJ1939FrameDirection,
  CanJ1939FrameRole,
  CanJ1939MessageDetailResponse,
  CanJ1939MessageFilterParams,
  CanJ1939MessageItem,
  CanJ1939MessagesQueryParams,
  CanJ1939MessagesResponse,
  CanJ1939MessageStatus,
  CanJ1939Transport,
  CanLatestApiEntry,
  CanLatestQueryParams,
  CanLatestResponse,
  CanMonitorResponse,
  CanMonitorStartRequest,
  CanNetworkSummary,
  CanQueryFrameItem,
  CanQueryJ1939,
  CanRequestOptions,
  CanRetention,
  CanRunSummaryResponse,
  CanScanDirection,
  CanServerLimits,
  CanStatusMessage,
  CheckNetwork,
  CheckOutcome,
  CheckParticipant,
  CheckRequest,
  CheckResult,
  CheckScenario,
  CheckScenarioCaseDetail,
  CheckScenarioParam,
  CheckScenarioParamMeta,
  CheckStatus,
  CheckTextRequest,
  Caution,
  CommandReport,
  ConfigFile,
  ConfigList,
  ConfigText,
  SaveConfigRequest,
  SavedConfig,
  Connections,
  ConnectionsRequest,
  ControlLink,
  ControlOffer,
  ControlState,
  DashboardFile,
  DashboardFileError,
  DashboardFileItem,
  DashboardFileSection,
  DashboardPanelModule,
  DashboardResponse,
  DescribeRequest,
  DashboardVariable,
  Dropped,
  Finding,
  FromLauncher,
  LauncherAllowedItem,
  LauncherEvent,
  LauncherFields,
  LauncherMode,
  LogCounts,
  Open,
  OutsideState,
  ParticipantRole,
  ParticipantState,
  Phase,
  PrepareRequest,
  PrepareResponse,
  Recording,
  Replay,
  RunAck,
  RunCheck,
  RunParticipant,
  RunRequest,
  RunResult,
  RunEnd,
  RunResultName,
  RunTiming,
  RunTraffic,
  RuntimeMode,
  RuntimeState,
  RuntimeStatus,
  ScenarioCallFrame,
  ScenarioFile,
  ScenarioList,
  ScenarioParamType,
  ScenarioParamValue,
  ScenarioResult,
  ScenarioStatus,
  ScenarioStep,
  ScenarioStepStatus,
  ServerAllowed,
  ServerAllowedItem,
  ServerSaveItem,
  ServerMessage,
  ServerProblem,
  SessionIntent,
  SessionSummary,
  Severity,
  Speed,
  StateReport,
  StopRequest,
  StopSessionRequestBody,
  SummaryCommand,
  SummaryLauncher,
  SummaryParticipant,
  SummaryScenario,
  SummaryState,
  SummaryTime,
  TimeAnswer,
  TimeCommand,
  TimeCommandName,
  TimeReport,
  TrafficNetwork,
  TrafficParticipant,
  TrafficUnplaced,
  ValuesMessage,
  Variable,
  VariableSummary,
  VariablesSummary,
  OperationReport,
  VariableAvailability,
  WatchCanMessage,
  WatchMessage,
  WriteAnswer,
} from './protocol';

// Reusable view state for custom monitoring screens.
export { createWaveforms } from './waveforms';
export type { Waveforms, WaveformSeries } from './waveforms';
export { createVariableEditor } from './variable-editor';
export type { VariableEditor, VariableEditorOptions, VariableEditorState } from './variable-editor';
export { bindMomentary, createMomentary } from './momentary';
export type {
  BindMomentaryOptions,
  MomentaryControl,
  MomentaryOptions,
  MomentaryReleaseOptions,
  MomentaryState,
} from './momentary';
export {
  buildScenarioParamRows,
  caseOptionsFor,
  checkSelectionGuidance,
  coerceSelectParamValue,
  controlKindFor,
  formatParamValue,
  isParamRecord,
  normalizeProvenance,
  parseScenarioParamText,
} from './scenario-params';
export type {
  CaseOption,
  ParamControlKind,
  ParamProvenance,
  ParamRow,
  SelectionGuidance,
} from './scenario-params';
export {
  BUS_GATE_MODES,
  ECU_BUS_PREFIX,
  ECU_CONNECTED_VARIABLE,
  busGateVariableName,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
  discoverPeerBusGates,
  isBusGateVariableName,
  parseBusGateVariable,
} from './bus-gates';
export type {
  BusGateAxis,
  BusGateFilter,
  BusGateMode,
  BusGateNetwork,
  BusGateState,
  BusGateTargetMode,
  ParsedBusGateVariable,
  PeerBusGates,
} from './bus-gates';
export type { DashboardPanelProps } from './panel';
