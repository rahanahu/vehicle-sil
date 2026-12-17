// Client for the vehicle-sil GUI server (`@vehicle-sil/gui-client`). Only what this file exports is public.
// Anything else (functions and types inside the other files, `internal.ts`) may change without notice. No dependency
// on a framework (Angular, RxJS and so on). Adding is easy, removing is hard: add an export once someone needs it.

// Client: connection, session copy, run and time control, server information
export { DEFAULT_LIMITS, createClient } from './client';
export type {
  CanMonitorReadyOptions,
  CanMonitorStartOptions,
  ClientOptions,
  GuiClient,
} from './client';
export type { ClientConnection, CloseInfo, ConnectionState } from './connection';
export type { ClientSession, Notice, RunTarget } from './session';
export {
  createRunInputLifetime,
  type RunInputLifetime,
  type RunInputPin,
} from './run-input-lifetime';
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
export { noteReasonOf } from './front-variable';
export { ActionError } from './front-types';
export type {
  AbortSignalLike,
  BindRangeOptions,
  CanFramesWindowFilter,
  CanJ1939WindowFilter,
  CanWindowComplete,
  CanWindowFilter,
  CanWindowIncomplete,
  CanWindowItemOf,
  CanWindowNotRecorded,
  CanWindowObserved,
  CanWindowObservedBase,
  CanWindowRange,
  CanWindowResult,
  CanWindowUnavailable,
  ComputedSnapshotReadings,
  ComputedStepWrites,
  ConnectEntry,
  ConnectListError,
  ConnectTarget,
  Control,
  CreateFrontOptions,
  EndKind,
  FlatVariableWrites,
  Front,
  FrontClock,
  FrontConnectionOptions,
  FrontControls,
  FrontQueuedOperation,
  FrontResult,
  FrontRun,
  FrontScenario,
  FrontStatus,
  FrontTime,
  FrontVariable,
  FrontWriteAppliedOptions,
  FrontWriteOptions,
  Intent,
  Link,
  OperationName,
  Outside,
  Pacing,
  PeerTimingMetadata,
  PropOf,
  QueryWindowOptions,
  QueuedWrite,
  RangeInputLike,
  ReadSnapshotResult,
  Reason,
  RunActionOptions,
  RunHandle,
  RunHandleState,
  RunHandleStatus,
  RunReadyOptions,
  RunStartOptions,
  RunState,
  RunVariable,
  RunVariableWriteLatestOptions,
  RunWriteAppliedOptions,
  RunWriteOptions,
  SnapshotReading,
  StagedParameterInput,
  StepAndReadInput,
  StepAndReadOptions,
  StepAndReadResult,
  StepTargetChoice,
  StepWindow,
  StepWriteOutcome,
  SweepCase,
  SweepCaseResult,
  SweepOptions,
  TimeActionOptions,
  VariableGroupSnapshot,
  VariableRefMap,
  VariableScalar,
  VariableSubscribeOptions,
  VariableView,
  VariableWrite,
  VariableWriteLatestOptions,
  WatchCallOptions,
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
  WriteAppliedWaitOptions,
  WriteOptions,
  WriteWaitOptions,
} from './variables';

// Binding one variable to one widget (client.variables.bind): value state, whether it can be written, write status
export { DROPPED_MESSAGE } from './variable-binding';
export type { BindOptions, BoundVariable, VariableBinding } from './variable-binding';
export {
  IDLE_WRITE_STATUS,
  hasRange,
  isWriteError,
  missingVariables,
  normalizeNumberText,
  parseVariableNumber,
  pendingVariablePeers,
  sameEditableSchema,
  validateVariableNumber,
  valueCondition,
  writeBlock,
} from './variable-state';
export type {
  ConditionInput,
  MissingVariablesOptions,
  NumberValidationProblem,
  NumberValidationResult,
  ValueCondition,
  WriteBlock,
  WriteBlockInput,
  WriteOutcomePhase,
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
  matchesJ1939Pgn,
  matchesRawCanId,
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
  DEFAULT_DECODE_CACHE_MAX_ENTRIES,
  MAX_DECODE_BATCH_ITEMS,
  canFrameRowDecodeKey,
  createCanRowDecodeCache,
  j1939ItemRowDecodeKey,
  j1939RowDecodeKey,
  rawCanRowDecodeKey,
} from './can-decode-cache';
export type {
  CanDecodeBatchCandidate,
  CanFrameKeyInput,
  CanJ1939MessagesResponseLike,
  CanRowDecodeBatchClient,
  CanRowDecodeCache,
  CanRowDecodeCacheSink,
  CanRowDecodeCacheSnapshot,
} from './can-decode-cache';
export {
  DEFAULT_CAN_BUCKET_COUNT,
  DEFAULT_CAN_MAX_PREDICATE_PAGES,
  DEFAULT_CAN_MAX_SCAN_HOPS,
  DEFAULT_CAN_QUERY_PAGE_SIZE,
  DEFAULT_CAN_SCAN_LIMIT_CHUNKS,
  DEFAULT_J1939_LIVE_REFRESH_MS,
  createCanQueryController,
  queryItemToCanFrame,
} from './can-query';
export type {
  CanBucketsLoadOptions,
  CanFramePredicate,
  CanJ1939LiveFollowConfig,
  CanJ1939MessagePredicate,
  CanJ1939QueryFetchOptions,
  CanLatestLoadOptions,
  CanLiveFeedSource,
  CanQueryClient,
  CanQueryController,
  CanQueryControllerOptions,
  CanQueryFetchOptions,
  CanQueryMode,
  CanQueryProgress,
  CanQueryState,
} from './can-query';

// Read-only values
export type { Readable, SubscribeOptions } from './values';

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
  MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
  PHASES,
  PROTOCOL_VERSION,
  ProtocolError,
  buildCanBucketsQueryPath,
  buildCanCodecsListPath,
  buildCanExportDownloadPath,
  buildCanExportsPath,
  buildCanFramesQueryPath,
  buildCanJ1939MessageDetailPath,
  buildCanJ1939MessagesPath,
  buildCanLatestPath,
  buildCanSummaryPath,
  buildRunSnapshotPath,
  buildStepAndReadPath,
  normalizeCanMonitorRegistryUri,
  extractCanCodecConflictDetail,
  extractCanCodecInvalidDetail,
  isCanCodecUnavailableError,
  readAppInfo,
  readCanBuckets,
  readCanCodecConflictDetail,
  readCanCodecDecodeBatchResponse,
  readCanCodecDecodeResponse,
  readCanCodecInvalidDetail,
  readCanCodecRegisterResponse,
  readCanCodecSyncWarning,
  readCanCodecUnregisterResponse,
  readCanCodecsListResponse,
  readCanDropCounts,
  readCanExportCreateResponse,
  readCanFramesQuery,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
  readCanLatest,
  readCanMonitorMeta,
  readCanMonitorResponse,
  readCanMonitorSummary,
  readCanRetention,
  readCanRowDecodeSummary,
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
  readRetainedTimelineSummary,
  readRunResponse,
  readRunSnapshotResponse,
  readRuntimeStatus,
  readScenarioList,
  readScenarioSaveResponse,
  readServerMessage,
  readSessionAllowed,
  readSessionResponse,
  readSessionRuntime,
  readSessionTimelines,
  readSnapshotReadingWire,
  readStepAndReadErrorDetail,
  readStepAndReadResponse,
  readStepWindowWire,
  readStepWriteOutcomeWire,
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
  CanCodecByteOrder,
  CanCodecConflictDetail,
  CanCodecConflictItem,
  CanCodecDbcMode,
  CanCodecDecodeBatchRequest,
  CanCodecDecodeBatchResponse,
  CanCodecDecodeJ1939Request,
  CanCodecDecodeRawRequest,
  CanCodecDecodeRequest,
  CanCodecDecodeResponse,
  CanCodecDecodeStatus,
  CanCodecDecodedDefinition,
  CanCodecDecodedSignal,
  CanCodecErrorCode,
  CanCodecFormat,
  CanCodecInfo,
  CanCodecInvalidDetail,
  CanCodecMatchKind,
  CanCodecOrigin,
  CanCodecRegisterFileRequest,
  CanCodecRegisterRequest,
  CanCodecRegisterResponse,
  CanCodecRegisterTextRequest,
  CanCodecSignalState,
  CanCodecSourceKind,
  CanCodecSyncWarning,
  CanCodecUnregisterRequest,
  CanCodecUnregisterResponse,
  CanCodecsListResponse,
  CanExportConversionSummary,
  CanExportCreateRequest,
  CanExportCreateResponse,
  CanExportDaKind,
  CanExportExecutionSummary,
  CanExportFormat,
  CanExportNetworkGapInfo,
  CanExportOnUnsupported,
  CanExportReport,
  CanExportScope,
  CanExportSourceGapSummary,
  CanDecodeMode,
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
  CanRowDecodedSignalSummary,
  CanRowDecodeSummary,
  CanRowDecodeSummaryStatus,
  CanRowSignalState,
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
  DashboardSpan,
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
  ReadingScalarValue,
  Recording,
  Replay,
  RetainedTimelineStatus,
  RetainedTimelineSummary,
  RunAck,
  RunCheck,
  RunParticipant,
  RunRequest,
  RunResult,
  RunEnd,
  RunResultName,
  RunSnapshotPeer,
  RunSnapshotPeerStatus,
  RunSnapshotQueryParams,
  RunSnapshotResponse,
  RunStartCondition,
  RunTiming,
  RunTraffic,
  RuntimeMode,
  RuntimeState,
  RuntimeStatus,
  ScenarioCallFrame,
  ScenarioFile,
  ScenarioList,
  ScenarioSaveRequest,
  ScenarioSaveResponse,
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
  SnapshotReadingWire,
  Speed,
  StateReport,
  StepAndReadErrorDetail,
  StepAndReadInlineError,
  StepAndReadRequest,
  StepAndReadResponse,
  StepCoordinatorPhase,
  StepWindowWire,
  StepWriteOutcomeWire,
  StepWriteStatus,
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
  TimeCommandAck,
  TimeCommandDecision,
  TimeCommandName,
  TimeCommandRequest,
  TimeReport,
  TrafficNetwork,
  TrafficParticipant,
  TrafficUnplaced,
  ValuesMessage,
  Variable,
  VariableRefInput,
  VariableSummary,
  VariablesSummary,
  OperationReport,
  VariableAvailability,
  WatchCanMessage,
  WatchMessage,
  WriteAnswer,
  WriteScalarValue,
} from './protocol';

// Reusable view state for custom monitoring screens.
export {
  DEFAULT_LAUNCH_DRAFT_SELECTION,
  DEFAULT_LAUNCH_DRAFT_VALIDATION,
  FILE_SCOPED_FIELDS,
  SCENARIO_SCOPED_FIELDS,
  buildCanonicalLaunchRequest,
  createInitialLaunchDraftState,
  evaluateFileStatus,
  evaluateScenarioStatus,
  extractTimeLock,
  isSpeedWithinLimits,
  reduceLaunchDraft,
  resolveDefaultFileSelection,
  resolveEffectiveTimeLock,
} from './launch-draft-rules';
export type {
  CanonicalCheckRequest,
  CanonicalLaunchBuildContext,
  CanonicalLaunchBuildResult,
  CanonicalStartRequest,
  ConfigsListState,
  DraftCheckStatus,
  DraftFileStatus,
  DraftScenarioStatus,
  DraftSpeed,
  FileSelection,
  LaunchCheckMode,
  LaunchDraftAction,
  LaunchDraftCoreState,
  LaunchDraftPatch,
  LaunchDraftReduceContext,
  LaunchDraftReduceResult,
  LaunchDraftSelection,
  LaunchDraftValidation,
  LaunchFileMode,
  RealTimeLockInfo,
  ScenarioSelection,
  ScenariosListState,
  SpeedLimitsInfo,
  StagedParameterEntry,
} from './launch-draft-rules';
export { createLaunchDraft } from './launch-draft';
export type {
  LaunchDraft,
  LaunchDraftCheckSnapshot,
  LaunchDraftDisconnectStartOptions,
  LaunchDraftOptions,
  LaunchDraftResetOptions,
  LaunchDraftSnapshot,
  LaunchDraftStartOptions,
} from './launch-draft';
export { createSpeedPreference } from './speed-preference';
export type {
  IdleTimeLockSource,
  SpeedPreference,
  SpeedPreferenceOptions,
  SpeedPreferenceRealTimeLock,
  SpeedPreferenceView,
} from './speed-preference';
export { createWaveforms } from './waveforms';
export type { Waveforms, WaveformSeries } from './waveforms';
export { createVariableEditor } from './variable-editor';
export { createManualInputs } from './manual-inputs';
export type { ManualInputs } from './manual-inputs';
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
export { createPanelVariableHandle, definePanel, mountPanel } from './panel';
export type {
  DashboardPanelProps,
  DefinePanelOptions,
  DefinePanelResult,
  PanelCleanup,
  PanelContext,
  PanelDefinition,
  PanelElementConstructor,
  PanelEnumItem,
  PanelImplementation,
  PanelMountFn,
  PanelMountHandle,
  PanelMountResult,
  PanelMounted,
  PanelVariableHandle,
  PanelVariableSnapshot,
} from './panel';

/** Built-in English UI labels used across `<vsil-*>` custom elements. */
export const DEFAULT_UI_TEXT = {
  start: 'Start',
  reset: 'Reset',
  stop: 'Stop',
  'force-stop': 'Force stop',
  'start-paused': 'Start paused',
  'record-can': 'Record CAN',
  'record-events': 'Record events',
  'free-run': 'Free run',
  pause: 'Pause',
  resume: 'Resume',
  step: 'Step',
  'run-until': 'Run until',
  'step-ms': 'Step (ms)',
  'until-ms': 'Until (ms)',
  speed: 'Speed',
  'actual-speed': 'Actual speed',
  'custom-speed': 'Custom speed',
  fastest: 'fastest',
  ready: 'ready',
  'behind-real-time': 'behind real time',
  apply: 'Apply',
  writing: 'writing…',
  on: 'on',
  off: 'off',
  'no-configs': '(no configurations)',
  'no-options': '(no options)',
  'no-scenario': '(no scenario)',
  'no-variants': '(no variants)',
  'choose-variant': '(choose a variant)',
  'no-cases': '(no cases)',
  'choose-case': '(choose a case)',
  'sil-kit-only': 'SIL Kit only (not connected)',
  'bridge-role': 'role: bridge',
  'real-time-locked': 'real-time locked',
  'free-time-policy': 'free time policy',
  'bus-connected': 'Connected',
  'bus-rx-cut': 'Cut RX (TX safe)',
  'bus-tx-cut': 'Cut TX (RX-only)',
  'bus-disconnected': 'Disconnect',
  'no-bus-gates': 'No matching bus gates',
} as const;

/** Known static UI label keys across `<vsil-*>` custom elements. */
export type UiTextKey = keyof typeof DEFAULT_UI_TEXT;

/** Dictionary overriding a subset of built-in `<vsil-*>` UI labels. */
export type UiTextDictionary = Partial<Record<UiTextKey, string | null | undefined>>;

/** Function resolving a static `<vsil-*>` UI label; returning `null`/`undefined` keeps the English default. */
export type UiTextResolver = (key: UiTextKey, fallback: string) => string | null | undefined;

/** Argument accepted by `setUiText()`. */
export type UiTextInput = UiTextDictionary | UiTextResolver | null;

let customUiText: UiTextResolver | null = null;
let uiTextErrorReported = false;
const uiTextListeners = new Set<() => void>();

/** Internal subscription notified whenever `setUiText` updates the active label overrides. */
export function onUiTextChange(listener: () => void): () => void {
  uiTextListeners.add(listener);
  return () => {
    uiTextListeners.delete(listener);
  };
}

/**
 * Overrides static UI labels rendered by `<vsil-*>` custom elements (`Start`, `Stop`, `Pause`, `Step`, `Run until`,
 * etc.) with either a partial dictionary or a resolver function. Pass `null` to restore English defaults.
 * Already-mounted `<vsil-*>` elements subscribe and re-render immediately regardless of ESM import/mount order.
 */
export function setUiText(dictOrFn: UiTextInput): void {
  if (dictOrFn === null) {
    customUiText = null;
  } else if (typeof dictOrFn === 'function') {
    customUiText = dictOrFn;
  } else {
    const copy: Record<string, string | null | undefined> = { ...dictOrFn };
    customUiText = (key) => (Object.hasOwn(copy, key) ? copy[key] : undefined);
  }
  uiTextErrorReported = false;
  for (const listener of [...uiTextListeners]) listener();
}

/** Resolves the active static UI label for `key`, falling back to `fallback` (or `DEFAULT_UI_TEXT[key]`). */
export function uiText(key: UiTextKey, fallback: string = DEFAULT_UI_TEXT[key]): string {
  if (!customUiText) return fallback;
  try {
    return customUiText(key, fallback) ?? fallback;
  } catch (error) {
    if (!uiTextErrorReported) {
      uiTextErrorReported = true;
      console.error(
        'The function given to setUiText threw, so the parts show the English labels instead. Fix the function; this is said once.',
        error,
      );
    }
    return fallback;
  }
}
