/**
 * The shapes the GUI server decides: the HTTP API (`api/*`), the WebSocket messages and the dashboard files. Parts that
 * come from the launcher (check, result, events) have the shapes of launcher.ts. Rules of the parsers: read.ts.
 */

export {
  PROTOCOL_VERSION,
  readRuntimeStatus,
  readServerAllowed,
  readServerProblem,
} from './server-common';
export type {
  AfterScenario,
  RuntimeMode,
  RuntimeState,
  RuntimeStatus,
  ServerAllowed,
  ServerAllowedItem,
  ServerProblem,
  ServerSaveItem,
} from './server-common';

export {
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanSummaryPath,
  readAppInfo,
  readCanBuckets,
  readCanFramesQuery,
  readCanRetention,
  readCanRunSummary,
  readCheckResponse,
  readConfigList,
  readConfigText,
  readConnections,
  readPrepareResponse,
  readRecording,
  readSavedConfig,
  readScenarioList,
  readTimeResponse,
  readWriteResponse,
} from './server-http';
export type {
  AppInfo,
  CanBucketItem,
  CanBucketsQueryParams,
  CanBucketsResponse,
  CanFilterParams,
  CanFramesQueryParams,
  CanFramesQueryResponse,
  CanNetworkSummary,
  CanQueryFrameItem,
  CanQueryJ1939,
  CanRequestOptions,
  CanRetention,
  CanRunSummaryResponse,
  CanScanDirection,
  CanServerLimits,
  CheckRequest,
  CheckTextRequest,
  ConfigFile,
  ConfigList,
  ConfigText,
  Connections,
  ConnectionsRequest,
  DescribeRequest,
  PrepareRequest,
  PrepareResponse,
  Recording,
  RunRequest,
  SaveConfigRequest,
  SavedConfig,
  ScenarioFile,
  ScenarioList,
  StopSessionRequestBody,
  TimeAnswer,
  TimeCommand,
  TimeCommandName,
  WriteAnswer,
} from './server-http';

export { readDashboardResponse } from './server-dashboard';
export type {
  DashboardFile,
  DashboardFileError,
  DashboardFileItem,
  DashboardFileSection,
  DashboardPanelModule,
  DashboardResponse,
  DashboardVariable,
} from './server-dashboard';

export {
  readCanDropCounts,
  readCanSummary,
  readRunResponse,
  readSessionAllowed,
  readSessionInstance,
  readSessionResponse,
  readSessionRuntime,
  readSessionSummary,
} from './server-session';
export type {
  CanDropCounts,
  CanNetworkDrops,
  CanState,
  CanSummary,
  LauncherMode,
  LogCounts,
  RunAck,
  SessionIntent,
  SessionSummary,
  StopRequest,
  SummaryLauncher,
  SummaryParticipant,
  SummaryScenario,
  SummaryTime,
} from './server-session';

export {
  readAvailability,
  readOperationReport,
  readServerMessage,
  readVariablesReport,
  readVariablesSummary,
} from './server-ws';
export type {
  AuthMessage,
  CanFrameTuple,
  CanFramesMessage,
  CanStatusMessage,
  Dropped,
  OperationReport,
  Replay,
  ServerMessage,
  ValuesMessage,
  VariableAvailability,
  VariableSummary,
  VariablesSummary,
  WatchCanMessage,
  WatchMessage,
} from './server-ws';
