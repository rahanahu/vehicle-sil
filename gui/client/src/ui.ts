// Custom widget helpers (`@vehicle-sil/gui-client/ui`).
// Zero custom-element registration side effects. Components borrow an existing `Front` rather than creating
// connections or duplicating ManualInputs write coordination.

export { createWaveforms } from './waveforms';
export type { WaveformSeries, Waveforms } from './waveforms';
export { toWaveformSegments } from './waveform-segments';
export type {
  WaveformSegment,
  WaveformSegmentOptions,
  WaveformSegmentPoint,
} from './waveform-segments';
export type { HistoryPoint, WatchOptions, WaveformGapKind } from './variables';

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

export { bindActionButton } from './action-button';
export type {
  ActionButtonCommitInfo,
  ActionButtonPin,
  ActionButtonScope,
  BindActionButtonOptions,
} from './action-button';

export { bindNumberInput } from './number-input';
export type { BindNumberInputOptions, NumberInputInvalidDetail } from './number-input';

export { createPeerOpTracker, parseExplicitInitialInputs } from './peer-control-state';
export type { PeerOpPhase, PeerOpProblem, PeerOpState, PeerOpTracker } from './peer-control-state';
export { createPeerControlView } from './peer-control-view';
export type {
  PeerActionOutcome,
  PeerActionPin,
  PeerControlBindButtonOptions,
  PeerControlRow,
  PeerControlSnapshot,
  PeerControlStatusKind,
  PeerControlView,
  PeerControlViewOptions,
} from './peer-control-view';

export {
  appliedRangeValue,
  IDLE_WRITE_STATUS,
  hasRange,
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

export {
  DEFAULT_RUN_UNTIL_MS_MAX,
  parseRunUntilMsText,
  validateRunUntilMs,
} from './time-validation';
export type { RunUntilValidationResult } from './time-validation';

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
  ParamInvalidReason,
  ParamProvenance,
  ParamRow,
  ScenarioParamParseResult,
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
export { createBusGates } from './bus-gate-control';
export type {
  BusGateBindButtonOptions,
  BusGateRowState,
  BusGateSelectOptions,
  BusGateTargetPin,
  BusGateWriteOutcome,
  BusGateWriteQueued,
  BusGatesController,
  BusGatesOptions,
  BusGatesSnapshot,
} from './bus-gate-control';

export { createDirectDiagnostics } from './direct-diagnostics';
export type {
  DirectDiagnosticsController,
  DirectDiagnosticsOptions,
  DirectDiagnosticsSnapshot,
  DirectPreparedChoice,
  DirectRefreshTrigger,
  DirectStartOptions,
  DirectStopAllOptions,
  DirectStopOutcome,
  DirectStopPlan,
} from './direct-diagnostics';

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
