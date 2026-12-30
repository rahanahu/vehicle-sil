export type {
  VehicleSilTimelineAttributes,
  VehicleSilTimelineCompareLoadDetail,
  VehicleSilTimelineComparison,
  VehicleSilTimelineContract,
  VehicleSilTimelineElement,
  VehicleSilTimelineErrorDetail,
  VehicleSilTimelineEventMap,
  VehicleSilTimelineFailedCompared,
  VehicleSilTimelineFailedCondition,
  VehicleSilTimelineFault,
  VehicleSilTimelineFaultDropCounts,
  VehicleSilTimelineFocusOptions,
  VehicleSilTimelineLoadDetail,
  VehicleSilTimelineLoadFailure,
  VehicleSilTimelineLoadFailureCondition,
  VehicleSilTimelineLoadFailureWrite,
  VehicleSilTimelineLoadVariable,
  VehicleSilTimelineMessages,
  VehicleSilTimelineOpenCanDetail,
  VehicleSilTimelinePart,
  VehicleSilTimelineCanLogMeta,
  VehicleSilTimelineProperties,
  VehicleSilTimelineWatchCondition,
  TimelineAvailabilityReason,
  TimelineAvailabilityState,
  TimelineTransition,
  TimelineTransitionReason,
  TimelineEventsRecording,
  TimelineNetworkKind,
} from '../vehicle-sil-timeline.d.ts';

import type {
  TimelineAvailabilityReason,
  TimelineAvailabilityState,
  TimelineTransition,
  TimelineTransitionReason,
  TimelineEventsRecording,
  TimelineNetworkKind,
  VehicleSilTimelineCanLogMeta,
  VehicleSilTimelineFault,
} from '../vehicle-sil-timeline.d.ts';

export const FORMAT = 4;
export const SUPPORTED_FORMATS = [2, 3, 4] as const;

/** Returns the step failure object normalized on v3 (`failure`) with fallback for legacy v2 objects (`failed`). */
export function stepFailureOf(step: RawStep | null | undefined): RawFailed | null {
  if (!isObject(step)) return null;
  if ('failure' in step) {
    return isObject(step.failure) ? step.failure : null;
  }
  if (isObject(step.failed)) return step.failed;
  return null;
}

/** Returns true when a fault is eligible to open the CAN inspector / emit `opencan` (CAN or unknown legacy v2). */
export function isCanOpenableFault(fault: VehicleSilTimelineFault): boolean {
  return fault.networkKind === 'can' || fault.networkKind === null;
}

/** Returns short uppercase bus-kind badge text (`CAN`, `LIN`, `ETH`) when known, or `null` when unknown. */
export function faultNetworkKindBadge(kind: TimelineNetworkKind | null): string | null {
  switch (kind) {
    case 'can':
      return 'CAN';
    case 'lin':
      return 'LIN';
    case 'ethernet':
      return 'ETH';
    default:
      return null;
  }
}

/** The values this page knows. Anything else is shown by name and text, and not drawn (the format only adds). */
export const KNOWN = {
  stepKind: ['set', 'ramp', 'wave', 'dither', 'expect', 'wait_until', 'start', 'stop'],
  stepStatus: ['passed', 'failed', 'unfinished', 'not_run', 'skipped'],
  mode: ['at', 'always', 'once', 'during'],
  combinator: ['all', 'any'],
  op: ['eq', 'ne', 'ge', 'le', 'gt', 'lt', 'near'],
  lineKind: ['set', 'ramp', 'wave', 'dither'],
  type: ['real', 'integer', 'bool', 'enum'],
  faultPlacement: ['can_bus_simulator', 'ecu_gate'],
  faultDirection: ['tx', 'rx', 'both'],
  faultEndReason: ['scheduled_end', 'cleared', 'run_ended', 'aborted'],
  /** The encoding that goes with each source of a series. */
  encoding: { written: 'all', sampled: 'changes' } as Record<string, string>,
};

export const SVG = 'http://www.w3.org/2000/svg';
export const LANE_NUMBER_HEIGHT = 76;
export const COMPACT_NUMBER_HEIGHT = 44;
export const BAND_HEIGHT = 24;
export const COMPARE_BAND_EXTRA = 6;
export const STRIP_HEIGHT = 16;
export const STEP_ROW = 22;
export const FAULT_ROW = 20;

export function isObject<T extends object>(
  v: T | null | undefined,
): v is Exclude<T, readonly unknown[]>;
export function isObject(v: unknown): v is Record<string, unknown>;
export function isObject(v: unknown): boolean {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function knows(list: readonly string[], v: unknown): v is string {
  return typeof v === 'string' && list.includes(v);
}

export function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

export function compareTarget(c: unknown): string | null {
  return isObject(c) ? nonEmptyString(c['variable']) : null;
}

export function parseNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function parseList(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  const items = (Array.isArray(v) ? v.map(String) : String(v).split(/[\s,]+/)).filter(Boolean);
  return items.length ? items : null;
}

export function parseVarList(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  const items = String(v)
    .split(/[\s,]+/)
    .filter(Boolean);
  return items.length ? items : null;
}

export type ScalarValue = number | boolean | null | undefined;
export type TimelineView = [number, number];

export interface RawEnumItem {
  name: string;
  value: number;
}

export interface RawVariable {
  name: string;
  participant?: string;
  type: string;
  causality?: string;
  unit?: string;
  min?: number;
  max?: number;
  ecu_step_ms?: number;
  items?: RawEnumItem[];
  written?: boolean;
  watched?: boolean;
  recorded?: boolean;
  [key: string]: unknown;
}

export interface RawComparison {
  op: string;
  value?: number | boolean | null;
  variable?: string;
  tolerance?: number | null;
  [key: string]: unknown;
}

export interface RawWatchCondition {
  variable: string;
  compare: RawComparison[];
  availability?: TimelineAvailabilityState;
  transition?: TimelineTransition;
  [key: string]: unknown;
}

export interface RawWatch {
  mode: string;
  combinator?: 'all' | 'any' | string;
  from_ms: number;
  to_ms?: number | null;
  conditions: RawWatchCondition[];
  [key: string]: unknown;
}

export interface RawFailedCompared {
  variable?: string;
  value?: number | boolean | null;
  sample_ms?: number | null;
}

export interface RawFailedCondition {
  condition?: number;
  variable?: string;
  expected?: RawComparison[];
  actual?: number | boolean | null;
  value?: number | boolean | null;
  sample_ms?: number | null;
  expected_availability?: TimelineAvailabilityState;
  actual_availability?: TimelineAvailabilityState | null;
  availability_ms?: number | null;
  availability_since_ms?: number | null;
  availability_reason?: TimelineAvailabilityReason | null;
  expected_transition?: TimelineTransition;
  previous?: number | boolean | null;
  previous_sample_ms?: number | null;
  transition_reason?: TimelineTransitionReason | null;
  compared?: RawFailedCompared[];
}

export interface RawFailedWrite {
  variable: string;
  at_ms?: number | null;
  value?: number | boolean | null;
  point?: number | null;
  applied?: boolean | null;
  reason?: string | null;
}

export interface RawFailed {
  at_ms?: number | null;
  code?: string | null;
  write?: number | null;
  conditions?: RawFailedCondition[];
  writes?: RawFailedWrite[];
}

export interface RawCanEvidenceSignal {
  name: string;
  expected: string;
  actual: string;
  state: string;
  matched: boolean;
  [key: string]: unknown;
}

export interface RawCanEvidence {
  network: string;
  kind: string;
  message?: string;
  can_id?: number;
  extended?: boolean;
  pgn?: number;
  sa?: number;
  da?: number;
  at_ms?: number;
  started_at_ms?: number;
  observable_at_ms?: number;
  ack_at_ms?: number;
  seq?: number;
  first_seq?: number;
  last_seq?: number;
  matched_count: number;
  signals: RawCanEvidenceSignal[];
  [key: string]: unknown;
}

export interface RawCallStackFrame {
  file?: string | null;
  line?: number | null;
  name?: string | null;
  params?: Record<string, unknown> | null;
}

export interface RawStep {
  index: number;
  kind: string;
  status: string;
  line?: number | null;
  failed_line?: number | null;
  file?: string | null;
  name?: string | null;
  text?: string | null;
  message?: string | null;
  code?: string | null;
  expect_skipped?: string | null;
  start_ms?: number | null;
  at_ms?: number | null;
  end_ms?: number | null;
  watch?: RawWatch | null;
  failure?: RawFailed | null;
  failed?: RawFailed | null;
  can_evidence?: RawCanEvidence;
  call_stack?: RawCallStackFrame[] | null;
  [key: string]: unknown;
}

export interface RawLine {
  index?: number;
  variable: string;
  kind: string;
  step?: number | null;
  line?: number | null;
  file?: string | null;
  from_ms?: number | null;
  to_ms?: number | null;
  until?: number | null;
  base?: number | boolean | null;
  base_source?: string | null;
  shape?: { type?: string; [key: string]: unknown } | null;
  text?: string | null;
  [key: string]: unknown;
}

export interface IndexedLine extends RawLine {
  index: number;
}

export interface RawAvailabilityEntry {
  at_ms: number;
  state: TimelineAvailabilityState | null;
}

export interface RawPeerGeneration {
  participant: string;
  generation: number;
  first_step_ms: number | null;
  first_step_origin: string;
  reconnects: number;
  [key: string]: unknown;
}

export interface RawSeriesGap {
  after_ms: number;
  before_ms: number | null;
  kind: string;
  from_generation: number;
  to_generation: number | null;
  [key: string]: unknown;
}

export interface RawSeries {
  variable: string;
  source: string;
  encoding?: string;
  columns?: string[];
  points: unknown[];
  not_applied_from?: number | null;
  first_ms?: number | null;
  last_ms?: number | null;
  samples?: number | null;
  availability?: RawAvailabilityEntry[];
  gaps?: RawSeriesGap[];
  [key: string]: unknown;
}

export interface RawDropped {
  variable: string;
  source: string;
  dropped: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
  [key: string]: unknown;
}

export interface RawEventsDropped {
  participant?: string;
  dropped?: number;
  agent_dropped?: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
}

export interface RawCanDropped {
  network?: string;
  dropped?: number;
  untimed_dropped?: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
}

export interface RawAvailabilityDropped {
  variable: string;
  dropped: number;
  dropped_from_ms?: number | null;
  dropped_before_ms?: number | null;
  [key: string]: unknown;
}

export interface RawLimits {
  dropped?: RawDropped[];
  events_dropped?: RawEventsDropped[];
  can_dropped?: RawCanDropped[];
  availability_per_series?: number;
  availability_total?: number;
  availability_dropped?: RawAvailabilityDropped[];
  [key: string]: unknown;
}

export interface RawFinding {
  severity?: string;
  code?: string;
  file?: string | null;
  line?: number | null;
  message?: string | null;
}

export interface RawParam {
  name?: string;
  value?: unknown;
  from?: string;
}

export interface RawEcuEvent {
  at_ms: number;
  participant?: string;
  generation?: number;
  generation_reset?: number;
  level?: string;
  text?: string;
}

export interface RawCanFrame {
  at_ms: number;
  network?: string;
  id: number;
  extended?: boolean;
  dlc?: number;
  data?: string;
  rtr?: boolean;
  fd?: boolean;
}

export interface RawFaultDropCounts {
  tx_canceled?: number;
  rx_suppressed?: number;
  measured?: boolean;
}

export interface RawFault {
  index?: number;
  placement?: string;
  network?: string;
  participant?: string;
  controller?: string | null;
  direction?: string;
  requested_start_ms?: number;
  requested_end_ms?: number | null;
  effective_start_ms?: number | null;
  effective_end_ms?: number | null;
  end_reason?: string;
  drop_counts?: RawFaultDropCounts;
  matched_controllers?: number;
  [key: string]: unknown;
}

export interface RawScenario {
  name?: string | null;
  file?: string | null;
  case?: string | null;
  status: string;
  over_at_ms?: number | null;
  end_ms?: number | null;
  failed_at_ms?: number | null;
  code?: string | null;
  message?: string | null;
  failed_file?: string | null;
  failed_line?: number | null;
  failed_name?: string | null;
  failed_call_stack?: RawCallStackFrame[] | null;
  [key: string]: unknown;
}

export interface RawTimeline {
  vehicle_sil_timeline: number;
  vehicle_sil?: string;
  file?: string | null;
  variant?: string | null;
  time_step_ms?: number | null;
  recorded_to_ms: number | null;
  scenario: RawScenario | null;
  params?: RawParam[];
  variables: RawVariable[];
  steps: RawStep[];
  lines?: RawLine[];
  series: RawSeries[];
  findings?: RawFinding[];
  limits?: RawLimits;
  recording?: { events?: boolean; [key: string]: unknown } | null;
  events?: RawEcuEvent[];
  can_frames?: RawCanFrame[];
  can_log?: Record<string, unknown> | null;
  faults?: RawFault[];
  peer_generations?: RawPeerGeneration[];
  [key: string]: unknown;
}

export interface SeriesGap {
  from: number;
  before: number;
  dropped: number;
}

export interface AvailabilityGap {
  from: number;
  before: number | null;
  dropped: number;
}

export interface SeriesModel {
  source: string;
  t: number[];
  v: ScalarValue[];
  base: ScalarValue[] | null;
  applied: Map<number, boolean | null> | null;
  notAppliedFrom: number | null;
  dithered: boolean;
  beforeApplied: boolean;
  firstMs: number | null;
  lastMs: number | null;
  samples: number | null;
  availability?: RawAvailabilityEntry[] | null;
  gaps?: RawSeriesGap[] | null;
}

export interface ResolvedComparison {
  op: string;
  value: ScalarValue;
  tolerance: number | null;
}

export interface NumericBandSlice {
  from: number;
  to: number;
  atEnd?: boolean;
  discrete: false;
  lo: number;
  loOpen: boolean;
  hi: number;
  hiOpen: boolean;
  hasBound: boolean;
  excluded: number[];
  resolved: ResolvedComparison[];
}

export interface DiscreteBandSlice {
  from: number;
  to: number;
  atEnd?: boolean;
  discrete: true;
  value: number | boolean | null;
  excluded: (number | boolean)[];
  resolved: ResolvedComparison[];
}

export type BandSlice = NumericBandSlice | DiscreteBandSlice;

export interface WatchBand {
  step: number;
  condition: number;
  mode: string;
  combinator: 'all' | 'any';
  from: number;
  to: number;
  until: number;
  limit: number | null;
  limitValue: number | null;
  compare: RawComparison[];
  availability: TimelineAvailabilityState | null;
  transition?: TimelineTransition | null;
  dynamic: boolean;
  slices: BandSlice[];
  status: string;
  failed: boolean;
}

export interface FailureComparedModel {
  variable: string | null;
  value: ScalarValue;
  valueText: string | null;
  sampleMs: number | null;
}

export interface FailureConditionModel {
  variable: string | null;
  compare: string | null;
  value: ScalarValue;
  valueText: string | null;
  sampleMs: number | null;
  mode: string | null;
  expectedAvailability?: TimelineAvailabilityState | null;
  actualAvailability?: TimelineAvailabilityState | null;
  availabilityMs?: number | null;
  availabilitySinceMs?: number | null;
  availabilityReason?: TimelineAvailabilityReason | null;
  expectedTransition?: TimelineTransition | null;
  previous?: ScalarValue;
  previousText?: string | null;
  previousSampleMs?: number | null;
  transitionReason?: TimelineTransitionReason | null;
  compared?: FailureComparedModel[];
}

export interface FailureWriteModel {
  variable: string;
  at: number | null;
  value: ScalarValue;
  valueText: string;
  point: number | null;
  applied: boolean | null;
  pointDropped: boolean;
  cause: boolean;
}

export interface FailureModel {
  step: RawStep | null;
  file: string | null;
  line: number | null;
  name: string | null;
  callStack: RawCallStackFrame[];
  at: number | null;
  code: string | null;
  message: string | null;
  conditions: FailureConditionModel[];
  writes: FailureWriteModel[];
}

export interface ConditionMark {
  kind: 'condition';
  at: number | null;
  value: ScalarValue;
  text: string | null;
}

export interface ComparedMark {
  kind: 'compared';
  at: number | null;
  value: ScalarValue;
  text: string | null;
  against: string;
}

export interface WriteMark {
  kind: 'write';
  at: number | null;
  value: ScalarValue;
  applied: boolean | null;
  sent: boolean;
  cause: boolean;
}

export type VariableMark = ConditionMark | ComparedMark | WriteMark;

export interface VariableModel {
  name: string;
  participant: string;
  info: RawVariable;
  written: SeriesModel | null;
  sampled: SeriesModel | null;
  notes: string[];
  bands: WatchBand[];
  lines: IndexedLine[];
  marks: VariableMark[];
  gaps: { written?: SeriesGap; sampled?: SeriesGap; [key: string]: SeriesGap | undefined };
  availabilityGaps?: AvailabilityGap[];
  failing: boolean;
}

export type EcuEventSeverity = 'info' | 'warning' | 'error';

export interface EcuEventModel {
  index: number;
  atMs: number;
  participant: string;
  generation?: number;
  generationReset?: number;
  level: string;
  text: string;
}

export interface EcuEventGroup {
  atMs: number;
  severity: EcuEventSeverity;
  events: EcuEventModel[];
}

export type J1939DaKind = 'specific' | 'global' | 'none';

export interface J1939Decoded {
  priority: number;
  pgn: number;
  pgnHex: string;
  sa: number;
  saHex: string;
  da: number | null;
  daHex: string | null;
  daKind: J1939DaKind;
  pdu1: boolean;
}

export interface CanFrameModel {
  index: number;
  atMs: number;
  network: string;
  id: number;
  idHex: string;
  extended: boolean;
  dlc: number;
  data: string;
  dataSpaced: string;
  rtr: boolean;
  fd: boolean;
  j1939: J1939Decoded | null;
}

export interface TimelineModel {
  tl: RawTimeline;
  isManual: boolean;
  name: string | null;
  caseName: string | null;
  status: string | null;
  recordedTo: number | null;
  overAt: number | null;
  timeStep: number | null;
  steps: RawStep[];
  simGroups: Map<number, RawStep[]>;
  lines: IndexedLine[];
  vars: VariableModel[];
  byName: Map<string, VariableModel>;
  inputs: VariableModel[];
  others: VariableModel[];
  failure: FailureModel | null;
  findings: RawFinding[];
  dropped: RawDropped[];
  events: EcuEventModel[];
  eventGroups: EcuEventGroup[];
  eventsDropped: RawEventsDropped[];
  eventsRecording: TimelineEventsRecording;
  canFrames: CanFrameModel[];
  canDropped: RawCanDropped[];
  canLog: VehicleSilTimelineCanLogMeta | null;
  faults: VehicleSilTimelineFault[];
  peerGenerations?: RawPeerGeneration[];
  late: boolean;
  domain: TimelineView;
}

export interface Scale {
  t0: number;
  t1: number;
  width: number;
  x: (t: number) => number;
  t: (x: number) => number;
}

export interface StepLayoutItem {
  st: RawStep;
  start: number;
  end: number;
  limit: number | null;
  open: boolean;
  point: boolean;
  label: string;
  displayLabel: string;
  inside: boolean;
  narrow: boolean;
  left: boolean;
  x0: number;
  x1: number;
}

export type PointState = 'seen' | 'sent' | 'not-applied' | 'not-known' | 'held' | 'alone';

export interface HoldSegment {
  from: number;
  to: number;
  v: ScalarValue;
  base: ScalarValue;
  state: PointState;
}

export interface DecimatedSegment extends HoldSegment {
  min: ScalarValue;
  max: ScalarValue;
}

export interface FaultBandGeometry {
  x: number;
  width: number;
  zeroWidth: boolean;
}

export interface FaultLayoutItem {
  fault: VehicleSilTimelineFault;
  x: number;
  width: number;
  x0: number;
  x1: number;
  zeroWidth: boolean;
}

export interface ValueAtResult {
  value?: ScalarValue;
  missing?: true;
  state?: 'not-applied' | 'not-known';
  kept?: { value?: ScalarValue } | { lastSent: ScalarValue } | null;
}
