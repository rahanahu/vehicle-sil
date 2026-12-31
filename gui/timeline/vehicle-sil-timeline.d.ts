// Types of vehicle-sil-timeline.js and @vehicle-sil/gui-client/timeline: the custom element
// <vehicle-sil-timeline> and headless timeline analysis helpers. Importing defines the custom element
// when a DOM is present and exports pure analysis functions that also run in DOM-less Node environments:
//
//   import { readTimeline, buildModel, valueAt } from '@vehicle-sil/gui-client/timeline';
//   const timeline = document.createElement('vehicle-sil-timeline');
//
// docs/gui.md ("Putting a timeline on your own screen") says what each attribute, property and event does.

/** Words of the element that a page adds or changes: { <language>: { <key of src/messages.ts>: text } }. */
export type VehicleSilTimelineMessages = Record<
  string,
  Record<
    string,
    string | Array<string | [string, string]> | ((args: Record<string, unknown>) => string)
  >
>;

/** The parts of the element that `hide` can leave out. */
export type VehicleSilTimelinePart =
  | 'header'
  | 'summary'
  | 'toolbar'
  | 'help'
  | 'steps'
  | 'events'
  | 'can'
  | 'faults'
  | 'readout'
  | 'legend'
  | 'tables';

/** One comparison in a step's watch condition (constant value or right-hand variable). */
export interface VehicleSilTimelineComparison {
  op: string;
  /** Constant value compared against; null when `variable` names a right-hand variable. */
  value: boolean | number | null;
  /** Right-hand variable (`<participant>.<name>`) when comparing two variables; omitted for constants. */
  variable?: string;
  /** Tolerance for `near`; null for other operators. */
  tolerance: number | null;
}

/** One variable condition watched by a step. */
export interface VehicleSilTimelineWatchCondition {
  variable: string;
  compare: VehicleSilTimelineComparison[];
}

/** A right-hand variable's value and sample time recorded on a failed condition. */
export interface VehicleSilTimelineFailedCompared {
  variable: string;
  value: boolean | number | null;
  sample_ms: number | null;
}

/** One unmet condition recorded in a failed step. */
export interface VehicleSilTimelineFailedCondition {
  condition: number;
  value: boolean | number | null;
  sample_ms: number | null;
  /** Right-hand variables of failed comparisons on this condition; omitted when none failed. */
  compared?: VehicleSilTimelineFailedCompared[];
}

/** Metadata about one variable in a loaded timeline, emitted in `load` event detail. */
export interface VehicleSilTimelineLoadVariable {
  name: string;
  participant: string;
  type: string;
  causality: string | null;
  unit: string;
  written: boolean;
  watched: boolean;
  recorded: boolean;
  failing: boolean;
  relatedToFailure: boolean;
  changedNearFailure: boolean;
}

/** One unmet condition summary in `load` event detail. */
export interface VehicleSilTimelineLoadFailureCondition {
  variable: string | null;
  compare: string | null;
  valueText: string | null;
  sampleMs: number | null;
  compared: Array<{
    variable: string | null;
    valueText: string | null;
    sampleMs: number | null;
  }>;
}

/** One write summary in `load` event detail for a failed step. */
export interface VehicleSilTimelineLoadFailureWrite {
  variable: string;
  at: number | null;
  valueText: string;
  applied: boolean | null;
  cause: boolean;
}

/** Failure summary emitted in `load` event detail when the scenario failed. */
export interface VehicleSilTimelineLoadFailure {
  step: number | null;
  at: number | null;
  name: string | null;
  text: string;
  message: string | null;
  conditions: VehicleSilTimelineLoadFailureCondition[];
  writes: VehicleSilTimelineLoadFailureWrite[];
}

/** Options for zoom-preserving navigation methods on `<vehicle-sil-timeline>`. */
export interface VehicleSilTimelineFocusOptions {
  /** Keep the current zoom width when already zoomed in (defaults to true). */
  preserveZoom?: boolean;
  /**
   * Explicit pre-failure lead window in virtual ms (for `jumpToFailure()`).
   * Frames `[failure.at - leadMs, failure.at + (trailMs ?? leadMs * 0.25)]` clamped to the run domain without writing sticky `from`/`to`.
   */
  leadMs?: number;
  /**
   * Explicit post-failure trail window in virtual ms (for `jumpToFailure()`).
   * When finite and >= 0, sets the right edge to `min(domain[1], failure.at + trailMs)`.
   */
  trailMs?: number;
}

/** Bus kind of a faulted network. */
export type TimelineNetworkKind = 'can' | 'lin' | 'ethernet';

/** ECU event recording state determined from timeline metadata (`unknown` for legacy timelines without recording metadata). */
export type TimelineEventsRecording = 'enabled' | 'disabled' | 'unknown';

/** Metadata for a declared external binary `.canlog` sidecar in `timeline.can_log`. */
export interface VehicleSilTimelineCanLogMeta {
  format: number;
  maxBytes: number;
  totalFrames: number;
  retainedFrames: number;
  droppedFrames: number;
  untimedDropped: number;
  oldestSeq: number;
  latestSeq: number;
  oldestMs: number | null;
  latestMs: number | null;
  bytes: number | null;
  sha256: string | null;
}

/** Drop counts reported for a selective communication fault (`null` when unmeasured, e.g., `ecu_gate`). */
export interface VehicleSilTimelineFaultDropCounts {
  txCanceled: number | null;
  rxSuppressed: number | null;
}

/** Parsed selective communication fault telemetry entry in `TimelineModel`, `load`, and `opencan` events. */
export interface VehicleSilTimelineFault {
  index: number;
  placement: string;
  network: string;
  /** Bus kind (`'can' | 'lin' | 'ethernet'`), or `null` for legacy format-2 non-simulator faults. */
  networkKind: TimelineNetworkKind | null;
  participant: string;
  controller: string | null;
  direction: string;
  requestedStartMs: number;
  requestedEndMs: number | null;
  effectiveStartMs: number | null;
  effectiveEndMs: number | null;
  endReason: string;
  dropCounts: VehicleSilTimelineFaultDropCounts;
  matchedControllers: number;
  /** True when both `effectiveStartMs` and `effectiveEndMs` are finite numbers with `effectiveEndMs >= effectiveStartMs`. */
  applied: boolean;
}

/** Event detail emitted by `opencan` when jumping from a fault to the CAN inspector. */
export interface VehicleSilTimelineOpenCanDetail {
  atMs: number;
  fault: VehicleSilTimelineFault;
}

export interface VehicleSilTimelineLoadDetail {
  /** The file's name (file-name, or the name the server gives), or null. */
  file: string | null;
  /** True when the timeline was recorded from a manual run without a scenario (`scenario === null`). */
  manual: boolean;
  /** The scenario's name, or null. */
  scenario: string | null;
  /** The scenario's result as the file writes it: 'passed', 'failed', 'incomplete', 'not_run', 'manual' (when `manual` is true), or another. */
  status: string;
  /** The whole run that can be shown, in virtual ms. */
  start: number;
  end: number;
  /** The last virtual timestamp recorded in the timeline, or null. */
  recordedTo: number | null;
  /** Number of scenario steps in the loaded timeline. */
  stepCount: number;
  /** Number of recorded virtual-time ECU events in the loaded timeline. */
  eventCount: number;
  /** ECU event recording state (`'enabled' | 'disabled' | 'unknown'`). */
  eventsRecording: TimelineEventsRecording;
  /** Number of recorded virtual-time CAN frames in the loaded timeline. */
  canFrameCount: number;
  /** Declared external `.canlog` sidecar metadata, or `null` when absent. */
  canLog: VehicleSilTimelineCanLogMeta | null;
  /** Failure summary when the scenario failed, else null. */
  failure: VehicleSilTimelineLoadFailure | null;
  /** Variables present in the timeline with failure-relevance and activity flags. */
  variables: VehicleSilTimelineLoadVariable[];
  /** Parsed selective communication fault telemetry entries (empty array when absent). */
  faults?: VehicleSilTimelineFault[];
}

export interface VehicleSilTimelineCompareLoadDetail {
  /** The baseline file's name (compare-file-name, or the name the server gives), or null. */
  file: string | null;
}

export interface VehicleSilTimelineErrorDetail {
  /** Why the file cannot be shown, and what to do (in the element's language). */
  message: string;
  /** The HTTP status when src was answered with an error, else null. */
  status: number | null;
}

export interface VehicleSilTimelineEventMap {
  load: CustomEvent<VehicleSilTimelineLoadDetail>;
  error: CustomEvent<VehicleSilTimelineErrorDetail>;
  compareload: CustomEvent<VehicleSilTimelineCompareLoadDetail>;
  compareerror: CustomEvent<VehicleSilTimelineErrorDetail>;
  cursorchange: CustomEvent<{ cursor: number | null }>;
  stepselect: CustomEvent<{ step: number | null }>;
  viewchange: CustomEvent<{ from: number; to: number }>;
  variablehide: CustomEvent<{ variable: string }>;
  opencan: CustomEvent<VehicleSilTimelineOpenCanDetail>;
}

export interface VehicleSilTimelineElement extends HTMLElement {
  /** The address of a timeline file on the page's own server (attribute src). */
  src: string;
  /** The name shown for the file (attribute file-name). */
  fileName: string;
  /** The address of a baseline timeline file to overlay for comparison (attribute compare-src). */
  get compareSrc(): string;
  set compareSrc(value: string | null | undefined);
  /** The name shown for the baseline comparison file (attribute compare-file-name). */
  get compareFileName(): string;
  set compareFileName(value: string | null | undefined);
  /** The file itself: its text or its parsed JSON. Shown instead of src while it is not null. */
  data: string | TimelineDocument | Record<string, unknown> | null;
  /** The baseline comparison file itself: its text or its parsed JSON. Shown instead of compareSrc while not null. */
  compareData: string | TimelineDocument | Record<string, unknown> | null;
  /** The token sent with src and compareSrc (Authorization: Bearer). Default: the one the GUI's screens keep in the tab. */
  token: string | null;
  /** More headers sent with src and compareSrc. */
  headers: Record<string, string> | null;
  /** The cursor, in virtual ms (attribute cursor), or null. */
  cursor: number | null;
  /** The chosen step, by its index (attribute step), or null. */
  step: number | null;
  /** The part of the run shown, in virtual ms (attributes from and to). */
  from: number | null;
  to: number | null;
  /** Earliest divergence marker timestamp in virtual ms (attribute divergence-at), or null. */
  divergenceAt: number | null;
  /** The parsed primary timeline document currently loaded, or null. */
  readonly loadedTimeline: TimelineDocument | null;
  /** The parsed baseline comparison timeline document currently loaded, or null. */
  readonly loadedCompareTimeline: TimelineDocument | null;
  /** The variables to draw, in this order: names, or prefixes ending in '*' (attribute variables). */
  variables: string[] | null;
  /** A label for a variable, by its name, shown in its lane. */
  labels: Record<string, string> | null;
  /** The parts to leave out: words of VehicleSilTimelinePart separated by spaces (attribute hide). */
  hide: string;
  /** Smaller lanes for a small box (attribute compact). */
  compact: boolean;
  /**
   * 'light', 'dark', or 'auto': the color-scheme of the page around the element (light where the page declares
   * none; attribute theme).
   */
  theme: 'light' | 'dark' | 'auto';
  /** Words that the page adds or changes; a language here can be named in lang. */
  messages: VehicleSilTimelineMessages | null;
  /** Loads src again. */
  reload(): void;
  /** Jumps to the failure timestamp, pinning the cursor and selecting the failed step (preserves zoom by default). */
  jumpToFailure(options?: VehicleSilTimelineFocusOptions): boolean;
  /** Focuses a step by its 1-based index, pinning the cursor to its timestamp (preserves zoom when requested). */
  focusStep(index: number, options?: VehicleSilTimelineFocusOptions): boolean;
  /** Resets the horizontal view to the whole run without modifying sticky `from`/`to` options. */
  resetView(): void;
  /** Pans the current horizontal view by `fraction` of the current span (e.g. -0.25 left, +0.25 right), clamped to the run domain. */
  pan(fraction: number): void;
  /** Widens the current horizontal view around its midpoint, clamped to the run domain. */
  zoomOut(): void;
  /** Clears a pinned cursor and any Δt reference marker without changing zoom or step selection. */
  unpinCursor(): void;
  /** Saves the currently displayed timeline JSON as a downloaded file. */
  download(): boolean;
  /** Clamps and pins the cursor at `atMs` (scrolling into view if outside the zoom window) and emits `cursorchange`. */
  pinCursor(atMs: number): boolean;

  addEventListener<K extends keyof VehicleSilTimelineEventMap>(
    type: K,
    listener: (this: VehicleSilTimelineElement, ev: VehicleSilTimelineEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof VehicleSilTimelineEventMap>(
    type: K,
    listener: (this: VehicleSilTimelineElement, ev: VehicleSilTimelineEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
}

/** HTML attributes accepted by `<vehicle-sil-timeline>`. */
export interface VehicleSilTimelineAttributes {
  src?: string;
  'file-name'?: string;
  'compare-src'?: string;
  'compare-file-name'?: string;
  cursor?: string | number;
  step?: string | number;
  from?: string | number;
  to?: string | number;
  'divergence-at'?: string | number;
  variables?: string;
  hide?: string;
  compact?: true | '';
  theme?: 'light' | 'dark' | 'auto';
  lang?: 'en' | 'ja' | (string & {});
}

/** JS properties accepted by `<vehicle-sil-timeline>`. */
export interface VehicleSilTimelineProperties {
  src?: string;
  fileName?: string;
  compareSrc?: string | null;
  compareFileName?: string | null;
  data?: string | TimelineDocument | Record<string, unknown> | null;
  compareData?: string | TimelineDocument | Record<string, unknown> | null;
  token?: string | null;
  headers?: Record<string, string> | null;
  cursor?: number | null;
  step?: number | null;
  from?: number | null;
  to?: number | null;
  divergenceAt?: number | null;
  variables?: string[] | null;
  labels?: Record<string, string> | null;
  hide?: string;
  compact?: boolean;
  theme?: 'light' | 'dark' | 'auto';
  lang?: 'en' | 'ja' | (string & {});
  messages?: VehicleSilTimelineMessages | null;
}

/** Single-source contract entry of `<vehicle-sil-timeline>` for framework type adapters. */
export interface VehicleSilTimelineContract {
  readonly 'vehicle-sil-timeline': {
    readonly element: VehicleSilTimelineElement;
    readonly attrs: VehicleSilTimelineAttributes;
    readonly props: VehicleSilTimelineProperties;
    readonly events: VehicleSilTimelineEventMap;
  };
}

/** Scalar value held in a timeline series point or comparison. */
export type TimelineScalarValue = number | boolean | null | undefined;

/** Virtual-time interval `[fromMs, toMs]`. */
export type TimelineView = [number, number];

/** Enum item declaration inside a timeline variable entry. */
export interface TimelineEnumItem {
  name: string;
  value: number;
}

/** Variable entry inside a serialized timeline document. */
export interface TimelineDocumentVariable {
  name: string;
  participant?: string;
  type: string;
  causality?: string;
  unit?: string;
  min?: number;
  max?: number;
  ecu_step_ms?: number;
  items?: TimelineEnumItem[];
  written?: boolean;
  watched?: boolean;
  recorded?: boolean;
  [key: string]: unknown;
}

/** Comparison entry inside a serialized step watch condition. */
export interface TimelineDocumentComparison {
  op: string;
  value?: number | boolean | null;
  variable?: string;
  tolerance?: number | null;
  [key: string]: unknown;
}

/** I/O availability state reported by an ECU or expected by a scenario condition. */
export type TimelineAvailabilityState = 'active' | 'inactive' | 'unknown';

/** Structured failure reason for an availability condition in `steps[].failure.conditions[]`. */
export type TimelineAvailabilityReason =
  | 'mismatch'
  | 'not_reported'
  | 'no_sample_yet'
  | 'no_sample_in_window'
  | 'no_value_since_availability'
  | 'disconnected';

/** Single-step consecutive-sample transition expected by a scenario condition. */
export type TimelineTransition = 'changed' | 'rising' | 'falling';

/** Structured failure reason for a transition condition in `steps[].failure.conditions[]`. */
export type TimelineTransitionReason =
  | 'mismatch'
  | 'no_prior_sample'
  | 'no_new_sample_at_time'
  | 'generation_reset'
  | 'sequence_gap'
  | 'disconnected'
  | 'non_finite';

/** Serialized availability transition entry in `series[].availability[]`. */
export interface TimelineDocumentAvailabilityEntry {
  at_ms: number;
  state: TimelineAvailabilityState | null;
}

/** Variable condition inside a serialized step watch block. */
export interface TimelineDocumentWatchCondition {
  variable: string;
  compare: TimelineDocumentComparison[];
  availability?: TimelineAvailabilityState;
  transition?: TimelineTransition;
  [key: string]: unknown;
}

/** Watch block inside a serialized step. */
export interface TimelineDocumentWatch {
  mode: string;
  combinator?: 'all' | 'any' | string;
  from_ms: number;
  to_ms?: number | null;
  conditions: TimelineDocumentWatchCondition[];
  [key: string]: unknown;
}

/** Right-hand compared variable entry inside a serialized failed condition. */
export interface TimelineDocumentFailedCompared {
  variable?: string;
  value?: number | boolean | null;
  sample_ms?: number | null;
}

/** Failed condition entry inside a serialized step failure. */
export interface TimelineDocumentFailedCondition {
  condition?: number;
  variable?: string;
  expected?: TimelineDocumentComparison[];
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
  compared?: TimelineDocumentFailedCompared[];
}

/** Failed write entry inside a serialized step failure. */
export interface TimelineDocumentFailedWrite {
  variable: string;
  at_ms?: number | null;
  value?: number | boolean | null;
  point?: number | null;
  applied?: boolean | null;
  reason?: string | null;
}

/** Failure details inside a serialized step. */
export interface TimelineDocumentFailed {
  at_ms?: number | null;
  code?: string | null;
  write?: number | null;
  conditions?: TimelineDocumentFailedCondition[];
  writes?: TimelineDocumentFailedWrite[];
}

/** Per-signal decode result inside `steps[].can_evidence.signals[]`. */
export interface TimelineDocumentCanEvidenceSignal {
  name: string;
  expected: string;
  actual: string;
  state: string;
  matched: boolean;
  [key: string]: unknown;
}

/** CAN or J1939 assertion evidence recorded on a decided `expect_can` step. */
export interface TimelineDocumentCanEvidence {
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
  signals: TimelineDocumentCanEvidenceSignal[];
  [key: string]: unknown;
}

/** Scenario call-stack frame inside a serialized step. */
export interface TimelineCallStackFrame {
  file?: string | null;
  line?: number | null;
  name?: string | null;
  params?: Record<string, unknown> | null;
}

/** Scenario step entry in a timeline document or model. */
export interface TimelineStep {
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
  watch?: TimelineDocumentWatch | null;
  failure?: TimelineDocumentFailed | null;
  failed?: TimelineDocumentFailed | null;
  can_evidence?: TimelineDocumentCanEvidence;
  call_stack?: TimelineCallStackFrame[] | null;
  [key: string]: unknown;
}

/** Input line entry inside a timeline document. */
export interface TimelineLine {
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

/** Input line entry with a resolved 0-based index in the built model. */
export interface TimelineIndexedLine extends TimelineLine {
  index: number;
}

/** Per-participant generation lifecycle metadata in top-level `peer_generations[]` (format 4). */
export interface TimelineDocumentPeerGeneration {
  participant: string;
  generation: number;
  first_step_ms: number | null;
  first_step_origin: string;
  reconnects: number;
  [key: string]: unknown;
}

/** Unobserved interval on a serialized series in `series[].gaps[]` (format 4). */
export interface TimelineDocumentSeriesGap {
  after_ms: number;
  before_ms: number | null;
  kind: string;
  from_generation: number;
  to_generation: number | null;
  [key: string]: unknown;
}

/** Serialized value series entry in a timeline document. */
export interface TimelineDocumentSeries {
  variable: string;
  source: string;
  encoding?: string;
  columns?: string[];
  points: unknown[];
  not_applied_from?: number | null;
  first_ms?: number | null;
  last_ms?: number | null;
  samples?: number | null;
  availability?: TimelineDocumentAvailabilityEntry[];
  gaps?: TimelineDocumentSeriesGap[];
  [key: string]: unknown;
}

/** Dropped points summary for one series in `limits.dropped`. */
export interface TimelineDroppedSeries {
  variable: string;
  source: string;
  dropped: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
  [key: string]: unknown;
}

/** Dropped ECU events summary in `limits.events_dropped`. */
export interface TimelineDroppedEvents {
  participant?: string;
  dropped?: number;
  agent_dropped?: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
}

/** Dropped CAN frames summary in `limits.can_dropped`. */
export interface TimelineDroppedCan {
  network?: string;
  dropped?: number;
  untimed_dropped?: number;
  dropped_from_ms?: number;
  dropped_before_ms?: number;
}

/** Dropped availability transitions summary in `limits.availability_dropped`. */
export interface TimelineDroppedAvailability {
  variable: string;
  dropped: number;
  dropped_from_ms?: number | null;
  dropped_before_ms?: number | null;
  [key: string]: unknown;
}

/** Recorder limit metadata inside a timeline document. */
export interface TimelineDocumentLimits {
  dropped?: TimelineDroppedSeries[];
  events_dropped?: TimelineDroppedEvents[];
  can_dropped?: TimelineDroppedCan[];
  availability_per_series?: number;
  availability_total?: number;
  availability_dropped?: TimelineDroppedAvailability[];
  [key: string]: unknown;
}

/** Diagnostic finding entry in a timeline document. */
export interface TimelineFinding {
  severity?: string;
  code?: string;
  file?: string | null;
  line?: number | null;
  message?: string | null;
}

/** Parameter binding recorded in a timeline document. */
export interface TimelineParam {
  name?: string;
  value?: unknown;
  from?: string;
}

/** Serialized ECU event entry in a timeline document. */
export interface TimelineDocumentEcuEvent {
  at_ms: number;
  participant?: string;
  generation?: number;
  generation_reset?: number;
  level?: string;
  text?: string;
}

/** Serialized CAN frame entry in a timeline document. */
export interface TimelineDocumentCanFrame {
  at_ms: number;
  network?: string;
  id: number;
  extended?: boolean;
  dlc?: number;
  data?: string;
  rtr?: boolean;
  fd?: boolean;
}

/** Serialized drop counts inside a timeline fault entry (`measured: false` when unmeasured). */
export interface TimelineDocumentFaultDropCounts {
  tx_canceled?: number;
  rx_suppressed?: number;
  measured?: boolean;
}

/** Serialized selective communication fault telemetry entry in a timeline document. */
export interface TimelineDocumentFault {
  index?: number;
  placement?: string;
  network?: string;
  network_kind?: TimelineNetworkKind | string | null;
  participant?: string;
  controller?: string | null;
  direction?: string;
  requested_start_ms?: number;
  requested_end_ms?: number | null;
  effective_start_ms?: number | null;
  effective_end_ms?: number | null;
  end_reason?: string;
  drop_counts?: TimelineDocumentFaultDropCounts;
  matched_controllers?: number;
  [key: string]: unknown;
}

/** Scenario header inside a timeline document (null for manual runs). */
export interface TimelineScenario {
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
  failed_call_stack?: TimelineCallStackFrame[] | null;
  [key: string]: unknown;
}

/** Format-2, format-3, or format-4 timeline JSON document validated by `readTimeline()`. */
export interface TimelineDocument {
  vehicle_sil_timeline: number;
  vehicle_sil?: string;
  file?: string | null;
  variant?: string | null;
  time_step_ms?: number | null;
  recorded_to_ms: number | null;
  scenario: TimelineScenario | null;
  params?: TimelineParam[];
  variables: TimelineDocumentVariable[];
  steps: TimelineStep[];
  lines?: TimelineLine[];
  series: TimelineDocumentSeries[];
  findings?: TimelineFinding[];
  limits?: TimelineDocumentLimits;
  recording?: { events?: boolean; [key: string]: unknown } | null;
  events?: TimelineDocumentEcuEvent[];
  can_frames?: TimelineDocumentCanFrame[];
  can_log?: Record<string, unknown> | null;
  faults?: TimelineDocumentFault[];
  peer_generations?: TimelineDocumentPeerGeneration[];
  [key: string]: unknown;
}

/** Result returned by `readTimeline()`. */
export type ReadTimelineResult =
  { timeline: TimelineDocument; error?: undefined } | { error: string; timeline?: undefined };

/** Interval where a series dropped points due to recorder limits. */
export interface TimelineSeriesGap {
  from: number;
  before: number;
  dropped: number;
}

/** Interval where availability transitions were evicted due to recorder limits (`before: null` = open-ended). */
export interface TimelineAvailabilityGap {
  from: number;
  before: number | null;
  dropped: number;
}

/** Columnar time series built for one variable source (`written` or `sampled`). */
export interface TimelineSeries {
  source: string;
  t: number[];
  v: TimelineScalarValue[];
  base: TimelineScalarValue[] | null;
  applied: Map<number, boolean | null> | null;
  notAppliedFrom: number | null;
  dithered: boolean;
  beforeApplied: boolean;
  firstMs: number | null;
  lastMs: number | null;
  samples: number | null;
  availability?: TimelineDocumentAvailabilityEntry[] | null;
  gaps?: TimelineDocumentSeriesGap[] | null;
}

/** Comparison resolved to a concrete value over one band slice. */
export interface TimelineResolvedComparison {
  op: string;
  value: TimelineScalarValue;
  tolerance: number | null;
}

/** Continuous numeric watch-band slice. */
export interface TimelineNumericBandSlice {
  from: number;
  to: number;
  discrete: false;
  lo: number;
  loOpen: boolean;
  hi: number;
  hiOpen: boolean;
  hasBound: boolean;
  excluded: number[];
  resolved: TimelineResolvedComparison[];
}

/** Discrete (boolean or enum) watch-band slice. */
export interface TimelineDiscreteBandSlice {
  from: number;
  to: number;
  discrete: true;
  value: number | boolean | null;
  excluded: (number | boolean)[];
  resolved: TimelineResolvedComparison[];
}

/** Watch-band slice over a time interval. */
export type TimelineBandSlice = TimelineNumericBandSlice | TimelineDiscreteBandSlice;

/** Condition watch band attached to a variable in `TimelineModel`. */
export interface TimelineWatchBand {
  step: number;
  condition: number;
  mode: string;
  combinator: 'all' | 'any';
  from: number;
  to: number;
  until: number;
  limit: number | null;
  limitValue: number | null;
  compare: TimelineDocumentComparison[];
  availability: TimelineAvailabilityState | null;
  dynamic: boolean;
  slices: TimelineBandSlice[];
  status: string;
  failed: boolean;
}

/** Compared right-hand variable details inside a model failure condition. */
export interface TimelineFailureCompared {
  variable: string | null;
  value: TimelineScalarValue;
  valueText: string | null;
  sampleMs: number | null;
}

/** Unmet condition details inside `TimelineFailure`. */
export interface TimelineFailureCondition {
  variable: string | null;
  compare: string | null;
  value: TimelineScalarValue;
  valueText: string | null;
  sampleMs: number | null;
  mode: string | null;
  expectedAvailability?: TimelineAvailabilityState | null;
  actualAvailability?: TimelineAvailabilityState | null;
  availabilityMs?: number | null;
  availabilitySinceMs?: number | null;
  availabilityReason?: TimelineAvailabilityReason | null;
  compared?: TimelineFailureCompared[];
}

/** Write details inside `TimelineFailure`. */
export interface TimelineFailureWrite {
  variable: string;
  at: number | null;
  value: TimelineScalarValue;
  valueText: string;
  point: number | null;
  applied: boolean | null;
  pointDropped: boolean;
  cause: boolean;
}

/** Parsed failure details inside `TimelineModel`. */
export interface TimelineFailure {
  step: TimelineStep | null;
  file: string | null;
  line: number | null;
  name: string | null;
  callStack: TimelineCallStackFrame[];
  at: number | null;
  code: string | null;
  message: string | null;
  conditions: TimelineFailureCondition[];
  writes: TimelineFailureWrite[];
}

/** Failure condition marker placed on a variable lane. */
export interface TimelineConditionMark {
  kind: 'condition';
  at: number | null;
  value: TimelineScalarValue;
  text: string | null;
}

/** Compared variable marker placed on a variable lane. */
export interface TimelineComparedMark {
  kind: 'compared';
  at: number | null;
  value: TimelineScalarValue;
  text: string | null;
  against: string;
}

/** Failed write marker placed on a variable lane. */
export interface TimelineWriteMark {
  kind: 'write';
  at: number | null;
  value: TimelineScalarValue;
  applied: boolean | null;
  sent: boolean;
  cause: boolean;
}

/** Failure marker attached to a variable in `TimelineModel`. */
export type TimelineVariableMark = TimelineConditionMark | TimelineComparedMark | TimelineWriteMark;

/** Parsed variable model with series, watch bands, lines, marks, and gaps. */
export interface TimelineVariable {
  name: string;
  participant: string;
  info: TimelineDocumentVariable;
  written: TimelineSeries | null;
  sampled: TimelineSeries | null;
  notes: string[];
  bands: TimelineWatchBand[];
  lines: TimelineIndexedLine[];
  marks: TimelineVariableMark[];
  gaps: {
    written?: TimelineSeriesGap;
    sampled?: TimelineSeriesGap;
    [key: string]: TimelineSeriesGap | undefined;
  };
  availabilityGaps?: TimelineAvailabilityGap[];
  failing: boolean;
}

/** Normalized severity class of a virtual-time ECU event. */
export type TimelineEcuEventSeverity = 'info' | 'warning' | 'error';

/** Parsed virtual-time ECU event in `TimelineModel`. */
export interface TimelineEcuEvent {
  index: number;
  atMs: number;
  participant: string;
  generation?: number;
  generationReset?: number;
  level: string;
  text: string;
}

/** ECU events sharing the exact same virtual timestamp. */
export interface TimelineEcuEventGroup {
  atMs: number;
  severity: TimelineEcuEventSeverity;
  events: TimelineEcuEvent[];
}

/** How the destination address field applies to a decoded 29-bit J1939 identifier. */
export type J1939DaKind = 'specific' | 'global' | 'none';

/** Decoded 29-bit J1939 CAN identifier fields. */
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

/** Parsed virtual-time CAN frame in `TimelineModel`. */
export interface TimelineCanFrame {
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

/** Structured analysis and rendering model returned by `buildModel()`. */
export interface TimelineModel {
  tl: TimelineDocument;
  isManual: boolean;
  name: string | null;
  caseName: string | null;
  status: string | null;
  recordedTo: number | null;
  overAt: number | null;
  timeStep: number | null;
  steps: TimelineStep[];
  simGroups: Map<number, TimelineStep[]>;
  lines: TimelineIndexedLine[];
  vars: TimelineVariable[];
  byName: Map<string, TimelineVariable>;
  inputs: TimelineVariable[];
  others: TimelineVariable[];
  failure: TimelineFailure | null;
  findings: TimelineFinding[];
  dropped: TimelineDroppedSeries[];
  events: TimelineEcuEvent[];
  eventGroups: TimelineEcuEventGroup[];
  eventsDropped: TimelineDroppedEvents[];
  eventsRecording: TimelineEventsRecording;
  canFrames: TimelineCanFrame[];
  canDropped: TimelineDroppedCan[];
  canLog: VehicleSilTimelineCanLogMeta | null;
  faults: VehicleSilTimelineFault[];
  peerGenerations?: TimelineDocumentPeerGeneration[];
  late: boolean;
  domain: TimelineView;
}

/** Result of evaluating a series at a virtual timestamp with `valueAt()`. */
export interface TimelineValueAtResult {
  value?: TimelineScalarValue;
  missing?: true;
  state?: 'not-applied' | 'not-known';
  kept?: { value?: TimelineScalarValue } | { lastSent: TimelineScalarValue } | null;
}

/** Filter criteria accepted by `filterEcuEvents()`. */
export interface EcuEventFilterOptions {
  participant?: string;
  level?: string;
  query?: string;
  visibleOnly?: boolean;
  view?: TimelineView | null;
}

/** Trace display/filter mode for CAN frames (`raw` default; explicit `j1939` decode). */
export type CanTraceMode = 'raw' | 'j1939';

/** Destination address filter mode in J1939 CAN trace mode. */
export type J1939DestFilterMode = 'all' | 'specific' | 'global' | 'none';

/** Filter criteria accepted by `filterCanFrames()`. */
export interface CanFrameFilterOptions {
  mode?: CanTraceMode;
  network?: string;
  query?: string;
  src?: string;
  destMode?: J1939DestFilterMode;
  destAddr?: string;
  pgn?: string;
  visibleOnly?: boolean;
  view?: TimelineView | null;
}

/** Options for `diffTimelines()`. */
export interface TimelineDiffOptions {
  /** Absolute numeric tolerance (default `1e-9`). */
  atol?: number;
  /** Relative numeric tolerance (default `0`). */
  rtol?: number;
  /** Restrict comparison to one or more full variable names (`<Participant>.<name>`). */
  variables?: string | readonly string[] | null;
  /** Restrict comparison to one or more participant names. */
  participants?: string | readonly string[] | null;
  /** Exclude wall-clock metrics (`isWallClockVariable`) during comparison (default `true`). */
  excludeWallClock?: boolean;
  /** Maximum diverged variable entries returned (default `50`). */
  maxVariables?: number;
  /** Maximum per-side event diff entries returned (default `20`). */
  maxEvents?: number;
  /** Maximum per-side CAN frame diff entries returned (default `20`). */
  maxCan?: number;
  /** Maximum per-side fault diff entries returned (default `20`). */
  maxFaults?: number;
}

/** Out-of-step scenario failure difference reported by `diffTimelines()`. */
export interface TimelineScenarioFailureDiff {
  readonly beforeFailedAtMs: number | null;
  readonly afterFailedAtMs: number | null;
  readonly beforeCode: string | null;
  readonly afterCode: string | null;
}

/** Per-condition failure evidence difference inside `TimelineStepDiff.conditionDiffs`. */
export interface TimelineStepConditionDiff {
  readonly condition: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeVariable: string | null;
  readonly afterVariable: string | null;
  readonly beforeExpected: TimelineDocumentComparison[] | null;
  readonly afterExpected: TimelineDocumentComparison[] | null;
  readonly beforeActual: TimelineScalarValue;
  readonly afterActual: TimelineScalarValue;
  readonly beforeSampleMs: number | null;
  readonly afterSampleMs: number | null;
  readonly beforeExpectedAvailability: TimelineAvailabilityState | null;
  readonly afterExpectedAvailability: TimelineAvailabilityState | null;
  readonly beforeActualAvailability: TimelineAvailabilityState | null;
  readonly afterActualAvailability: TimelineAvailabilityState | null;
  readonly beforeAvailabilityMs: number | null;
  readonly afterAvailabilityMs: number | null;
  readonly beforeAvailabilitySinceMs: number | null;
  readonly afterAvailabilitySinceMs: number | null;
  readonly beforeAvailabilityReason: TimelineAvailabilityReason | null;
  readonly afterAvailabilityReason: TimelineAvailabilityReason | null;
  readonly beforeExpectedTransition?: TimelineTransition | null;
  readonly afterExpectedTransition?: TimelineTransition | null;
  readonly beforePrevious?: TimelineScalarValue;
  readonly afterPrevious?: TimelineScalarValue;
  readonly beforePreviousSampleMs?: number | null;
  readonly afterPreviousSampleMs?: number | null;
  readonly beforeTransitionReason?: TimelineTransitionReason | null;
  readonly afterTransitionReason?: TimelineTransitionReason | null;
  readonly beforeCompared: TimelineDocumentFailedCompared[] | null;
  readonly afterCompared: TimelineDocumentFailedCompared[] | null;
}

/** Per-write failure evidence difference inside `TimelineStepDiff.writeDiffs`. */
export interface TimelineStepWriteDiff {
  readonly index: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeVariable: string | null;
  readonly afterVariable: string | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeValue: TimelineScalarValue;
  readonly afterValue: TimelineScalarValue;
  readonly beforeApplied: boolean | null;
  readonly afterApplied: boolean | null;
  readonly beforeReason: string | null;
  readonly afterReason: string | null;
}

/** Per-signal CAN/J1939 assertion evidence difference inside `TimelineStepCanEvidenceDiff.signalDiffs`. */
export interface TimelineStepCanSignalDiff {
  readonly name: string;
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeExpected: string | null;
  readonly afterExpected: string | null;
  readonly beforeActual: string | null;
  readonly afterActual: string | null;
  readonly beforeState: string | null;
  readonly afterState: string | null;
  readonly beforeMatched: boolean | null;
  readonly afterMatched: boolean | null;
}

/** CAN/J1939 assertion evidence difference inside `TimelineStepDiff.canEvidenceDiff`. */
export interface TimelineStepCanEvidenceDiff {
  readonly change: 'added' | 'removed' | 'changed';
  readonly beforeNetwork: string | null;
  readonly afterNetwork: string | null;
  readonly beforeKind: string | null;
  readonly afterKind: string | null;
  readonly beforeMessage: string | null;
  readonly afterMessage: string | null;
  readonly beforeCanId: number | null;
  readonly afterCanId: number | null;
  readonly beforeExtended: boolean | null;
  readonly afterExtended: boolean | null;
  readonly beforePgn: number | null;
  readonly afterPgn: number | null;
  readonly beforeSa: number | null;
  readonly afterSa: number | null;
  readonly beforeDa: number | null;
  readonly afterDa: number | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeStartedAtMs: number | null;
  readonly afterStartedAtMs: number | null;
  readonly beforeObservableAtMs: number | null;
  readonly afterObservableAtMs: number | null;
  readonly beforeAckAtMs: number | null;
  readonly afterAckAtMs: number | null;
  readonly beforeMatchedCount: number | null;
  readonly afterMatchedCount: number | null;
  readonly signalDiffs: TimelineStepCanSignalDiff[];
}

/** Step-level difference reported by `diffTimelines()`. */
export interface TimelineStepDiff {
  readonly index: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly kind: string | null;
  readonly beforeKind: string | null;
  readonly text: string | null;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly beforeStatus: string | null;
  readonly afterStatus: string | null;
  readonly beforeAtMs: number | null;
  readonly afterAtMs: number | null;
  readonly beforeCode: string | null;
  readonly afterCode: string | null;
  readonly beforeFailureWrite: number | null;
  readonly afterFailureWrite: number | null;
  readonly beforeFailureWriteVariable: string | null;
  readonly afterFailureWriteVariable: string | null;
  readonly beforeWatchCombinator?: string | null;
  readonly afterWatchCombinator?: string | null;
  readonly conditionDiffs: TimelineStepConditionDiff[];
  readonly writeDiffs: TimelineStepWriteDiff[];
  readonly canEvidenceDiff: TimelineStepCanEvidenceDiff | null;
}

/** Variable series divergence reported by `diffTimelines()`. */
export interface TimelineVariableDiff {
  readonly variable: string;
  readonly source: string;
  readonly firstDivergenceMs: number;
  readonly beforeAtFirst: TimelineScalarValue;
  readonly afterAtFirst: TimelineScalarValue;
  readonly maxAbsDiff: number | null;
  readonly maxDiffMs: number | null;
  readonly finalBefore: TimelineScalarValue;
  readonly finalAfter: TimelineScalarValue;
  readonly lastBefore: TimelineScalarValue;
  readonly lastBeforeMs: number | null;
  readonly lastAfter: TimelineScalarValue;
  readonly lastAfterMs: number | null;
}

/** I/O availability history divergence reported by `diffTimelines()`. */
export interface TimelineAvailabilityDiff {
  readonly variable: string;
  readonly firstDivergenceMs: number;
  readonly beforeAtFirst: TimelineAvailabilityState | null;
  readonly afterAtFirst: TimelineAvailabilityState | null;
  readonly finalBefore: TimelineAvailabilityState | null;
  readonly finalAfter: TimelineAvailabilityState | null;
  readonly transitionsBefore: number;
  readonly transitionsAfter: number;
}

/** Structural unobserved-gap divergence for one `(variable, source)` series in `diffTimelines()`. */
export interface TimelineSeriesGapDiff {
  readonly variable: string;
  readonly source: string;
  readonly beforeGaps: TimelineDocumentSeriesGap[];
  readonly afterGaps: TimelineDocumentSeriesGap[];
}

/** Structural participant generation divergence reported by `diffTimelines()`. */
export interface TimelinePeerGenerationDiff {
  readonly participant: string;
  readonly generation: number;
  readonly change: 'added' | 'removed' | 'changed';
  readonly before: TimelineDocumentPeerGeneration | null;
  readonly after: TimelineDocumentPeerGeneration | null;
}

/** Event entry inside `TimelineDiffResult.events`. */
export interface TimelineEventDiffEntry {
  readonly atMs: number;
  readonly participant: string;
  readonly generation?: number;
  readonly generationReset?: number;
  readonly level: string;
  readonly text: string;
}

/** Inline CAN frame entry inside `TimelineDiffResult.can`. */
export interface TimelineCanDiffEntry {
  readonly atMs: number;
  readonly network: string;
  readonly id: number;
  readonly idHex: string;
  readonly extended: boolean;
  readonly dlc: number;
  readonly data: string;
  readonly rtr: boolean;
  readonly fd: boolean;
}

/** Structured comparison result returned by `diffTimelines()`. */
export interface TimelineDiffResult {
  readonly identical: boolean;
  readonly beforeRecordedToMs: number | null;
  readonly afterRecordedToMs: number | null;
  readonly commonEndMs: number;
  readonly endTimeDiffMs: number;
  readonly beforeStatus: string | null;
  readonly afterStatus: string | null;
  readonly scenarioFailureDiff: TimelineScenarioFailureDiff | null;
  readonly stepDiffs: TimelineStepDiff[];
  readonly addedVariables: string[];
  readonly removedVariables: string[];
  readonly variables: {
    readonly items: TimelineVariableDiff[];
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly availability: {
    readonly items: TimelineAvailabilityDiff[];
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly events: {
    readonly onlyBefore: TimelineEventDiffEntry[];
    readonly onlyAfter: TimelineEventDiffEntry[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly can: {
    readonly sourceBefore: 'inline_preview';
    readonly sourceAfter: 'inline_preview';
    readonly scanLimited: boolean;
    readonly requestedEvictedBefore: boolean;
    readonly requestedEvictedAfter: boolean;
    readonly onlyBefore: TimelineCanDiffEntry[];
    readonly onlyAfter: TimelineCanDiffEntry[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly faults: {
    readonly onlyBefore: VehicleSilTimelineFault[];
    readonly onlyAfter: VehicleSilTimelineFault[];
    readonly totalBefore: number;
    readonly totalAfter: number;
    readonly total: number;
    readonly limit: number;
    readonly truncated: boolean;
  };
  readonly seriesGapDiffs?: TimelineSeriesGapDiff[];
  readonly peerGenerationDiffs?: TimelinePeerGenerationDiff[];
}

/** Built-in per-participant wall-clock metric suffixes excluded during determinism comparisons. */
export declare const WALL_CLOCK_VARIABLES: readonly ['peer.speed', 'peer.app_time_max_us'];

/** Returns `true` if `fullName` is a participant-prefixed wall-clock metric (`<Participant>.peer.{speed,app_time_max_us}`). */
export declare function isWallClockVariable(fullName: string): boolean;

/** Options for `earliestDivergenceMs()`. */
export interface EarliestDivergenceOptions {
  /** Absolute numeric tolerance for comparing timestamp pairs (default `1e-9`). */
  atol?: number;
  /** Relative numeric tolerance for comparing timestamp pairs (default `0`). */
  rtol?: number;
}

/** Compares two timelines (JSON string or parsed document, format 2, 3, or 4) with Python `diff_timelines()` semantics. */
export declare function diffTimelines(
  before: unknown,
  after: unknown,
  options?: TimelineDiffOptions,
): TimelineDiffResult;

/**
 * Returns the earliest finite non-negative virtual timestamp (`ms`) across all diverged categories
 * in a `TimelineDiffResult`, or `null` when `diff.identical` is `true` or no timestamped divergence
 * candidate exists. When `diffTimelines()` was called with `max* = 0`, only retained diff entries
 * are considered.
 */
export declare function earliestDivergenceMs(
  diff: TimelineDiffResult,
  options?: EarliestDivergenceOptions,
): number | null;

/** Built-in English and Japanese message dictionaries used by `<vehicle-sil-timeline>`. */
export declare const TIMELINE_MESSAGES: VehicleSilTimelineMessages;

/** Reads a timeline JSON string or parsed object, returning `{ timeline }` or `{ error }`. */
export declare function readTimeline(input: unknown, name?: string | null): ReadTimelineResult;

/** Parses optional `timeline.faults[]` entries into normalized fault models. */
export declare function readFaults(raw: unknown): VehicleSilTimelineFault[];

/** Builds the structured analysis and rendering model from a validated timeline document. */
export declare function buildModel(timeline: TimelineDocument): TimelineModel;

/** Extracts summary metadata (`load` event detail) from a parsed timeline model. */
export declare function modelMetadata(
  model: TimelineModel,
  file?: string | null,
): VehicleSilTimelineLoadDetail;

/** Evaluates piecewise-constant effective I/O availability state at virtual time `atMs` (independent of `lastMs`). */
export declare function availabilityAt(
  entries: readonly TimelineDocumentAvailabilityEntry[] | null | undefined,
  atMs: number,
  recordedTo: number | null,
  gaps?: readonly TimelineAvailabilityGap[] | null,
): TimelineAvailabilityState | null;

/** Evaluates the held value and application state of a series at virtual time `atMs`. */
export declare function valueAt(
  series: TimelineSeries | null | undefined,
  atMs: number,
  end: number | null,
  gap?: TimelineSeriesGap | null,
): TimelineValueAtResult | null;

/**
 * Whether an applied fault is active at virtual time `atMs` under half-open `[effectiveStartMs, effectiveEndMs)`
 * semantics (or exact `atMs === effectiveStartMs` for a zero-width applied fault).
 */
export declare function isFaultActiveAt(fault: VehicleSilTimelineFault, atMs: number): boolean;

/** Decodes a 29-bit J1939 CAN identifier into priority, PGN, SA, DA, and PDU1 flag. */
export declare function decodeJ1939Id(id: number): J1939Decoded;

/** Filters recorded CAN frames by network, ID/PGN/hex query, and optional visible zoom window. */
export declare function filterCanFrames(
  frames: readonly TimelineCanFrame[],
  options?: CanFrameFilterOptions,
): TimelineCanFrame[];

/** Filters structured ECU events by participant, level, text query, and optional visible zoom window. */
export declare function filterEcuEvents(
  events: readonly TimelineEcuEvent[],
  options?: EcuEventFilterOptions,
): TimelineEcuEvent[];

declare global {
  interface HTMLElementTagNameMap {
    'vehicle-sil-timeline': VehicleSilTimelineElement;
  }
}
