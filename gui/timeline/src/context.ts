import type { CanTraceMode, J1939DestFilterMode } from './events-can.ts';
import { statusWord as statusWordImpl, text as textImpl } from './i18n.ts';
import type { MessageArgs, MessagePart } from './messages.ts';
import type {
  RawTimeline,
  TimelineModel,
  TimelineView,
  VariableModel,
  VehicleSilTimelineMessages,
} from './types.ts';

export interface ReadoutBinding {
  el: HTMLElement;
  hoverValue: HTMLElement;
  hoverExpect: HTMLElement;
  v: VariableModel;
}

export interface EcuEventFilterState {
  participant: string;
  level: string;
  query: string;
  visibleOnly: boolean;
  showAll: boolean;
}

export interface CanFilterState {
  mode?: CanTraceMode;
  network: string;
  query: string;
  src?: string;
  destMode?: J1939DestFilterMode;
  destAddr?: string;
  pgn?: string;
  visibleOnly: boolean;
  showAll: boolean;
}

export interface TimelineState {
  model: TimelineModel | null;
  compareModel: TimelineModel | null;
  compareDoc: RawTimeline | null;
  view: TimelineView | null;
  fit: Set<string>;
  hidden: Set<string>;
  hiddenVars: Set<string>;
  cursor: number | null;
  pinned: boolean;
  pinnedCursor: number | null;
  refCursor: number | null;
  /** The index of the chosen step, or null. */
  step: number | null;
  /** Active ECU event filter state (preserved across zoom/cursor/language redraws; reset on new file). */
  eventFilter: EcuEventFilterState;
  /** Index of the explicitly selected ECU event row, or null. */
  selectedEventIndex: number | null;
  /** Active CAN frame filter state (preserved across zoom/cursor/language redraws; reset on new file). */
  canFilter: CanFilterState;
  /** Index of the explicitly selected CAN frame row, or null. */
  selectedCanIndex: number | null;
  /** Index of the explicitly selected fault entry, or null. */
  selectedFaultIndex: number | null;
  readouts: ReadoutBinding[];
  width: number;
  /** User-resized left rail width in px, or null to follow CSS responsive defaults. */
  laneHeadWidth: number | null;
  /** The name of the file shown (null for data without a name, or none). */
  file: string | null;
  /** The name of the baseline compare file shown (null for data without a name, or none). */
  compareFile: string | null;
}

export interface TimelineOptions {
  cursor: number | null;
  step: number | null;
  from: number | null;
  to: number | null;
  divergenceAt: number | null;
  variables: string[] | null;
  compact: boolean;
  data: string | object | null;
  compareData: string | object | null;
  token: string | null;
  headers: Record<string, string> | null;
  labels: Record<string, string> | null;
  messages: VehicleSilTimelineMessages | null;
}

export interface TimelineHost extends HTMLElement {
  fileName: string;
  src: string;
  compareFileName: string;
  compareSrc: string;
}

export interface TimelineErrorRecord {
  say: string | (() => string);
  status: number | null | undefined;
}

/** Explicit per-instance state for one `<vehicle-sil-timeline>` element. */
export interface TimelineContext {
  host: TimelineHost;
  root: ShadowRoot;
  state: TimelineState;
  options: TimelineOptions;
  language: string;
  /** Whether a change comes from outside (a property or an attribute): it is not told back with an event. */
  quiet: boolean;
  /** The number of the latest load, and how to stop it: an older answer is dropped. */
  loads: number;
  abort: AbortController | null;
  /** What is shown (the text or the object, and its name), to draw it again in another language. */
  input: string | object | null;
  inputName: string | null;
  /** The name the server gave the file of src. */
  srcName: string | null;
  /** The refusal shown ({ say, status }), said again in another language. */
  error: TimelineErrorRecord | null;
  /** Baseline compare load sequence, abort controller, cached input, and error record. */
  compareLoadSeq: number;
  compareAbort: AbortController | null;
  compareInput: string | object | null;
  compareInputName: string | null;
  compareSrcName: string | null;
  compareError: TimelineErrorRecord | null;
  /** The values already warned about. */
  warned: Set<string>;
  changes: Set<string>;
  scheduled: boolean;
  $: <T extends HTMLElement = HTMLElement>(id: string) => T | null;
  t: (key: string, args?: MessageArgs) => string;
  tRaw: (key: string, args?: MessageArgs) => string | MessagePart[];
  statusWord: (status: unknown) => string;
  emit: (type: string, detail: unknown, always?: boolean) => void;
}

/** What one element shows; the view, the cursor and the step are what its properties of the same names say. */
export function newState(): TimelineState {
  return {
    model: null,
    compareModel: null,
    compareDoc: null,
    view: null,
    fit: new Set(),
    hidden: new Set(),
    hiddenVars: new Set(),
    cursor: null,
    pinned: false,
    pinnedCursor: null,
    refCursor: null,
    step: null,
    eventFilter: { participant: '', level: '', query: '', visibleOnly: false, showAll: false },
    selectedEventIndex: null,
    canFilter: {
      mode: 'raw',
      network: '',
      query: '',
      src: '',
      destMode: 'all',
      destAddr: '',
      pgn: '',
      visibleOnly: false,
      showAll: false,
    },
    selectedCanIndex: null,
    selectedFaultIndex: null,
    readouts: [],
    width: 0,
    laneHeadWidth: null,
    file: null,
    compareFile: null,
  };
}

/** Combined horizontal time domain across primary model and active compare baseline. */
export function effectiveDomain(c: TimelineContext): TimelineView {
  const m = c.state.model;
  if (!m) return [0, 0];
  const cm = c.state.compareModel;
  return [
    Math.min(m.domain[0], cm?.domain[0] ?? m.domain[0]),
    Math.max(m.domain[1], cm?.domain[1] ?? m.domain[1]),
  ];
}

export function createContext(host: TimelineHost, root: ShadowRoot): TimelineContext {
  const c: TimelineContext = {
    host,
    root,
    state: newState(),
    options: {
      cursor: null,
      step: null,
      from: null,
      to: null,
      divergenceAt: null,
      variables: null,
      compact: false,
      data: null,
      compareData: null,
      token: null,
      headers: null,
      labels: null,
      messages: null,
    },
    language: 'en',
    quiet: false,
    loads: 0,
    abort: null,
    input: null,
    inputName: null,
    srcName: null,
    error: null,
    compareLoadSeq: 0,
    compareAbort: null,
    compareInput: null,
    compareInputName: null,
    compareSrcName: null,
    compareError: null,
    warned: new Set(),
    changes: new Set(['source', 'compare-source', 'language']),
    scheduled: false,
    $: <T extends HTMLElement = HTMLElement>(id: string) => root.getElementById(id) as T | null,
    t: (key: string, args?: MessageArgs) =>
      textImpl(c.language, key, args, c.options.messages) as string,
    tRaw: (key: string, args?: MessageArgs) => textImpl(c.language, key, args, c.options.messages),
    statusWord: (status: unknown) => statusWordImpl(status, c.t),
    emit: (type: string, detail: unknown, always?: boolean) => {
      if (c.quiet && !always) return;
      c.host.dispatchEvent(
        new CustomEvent(type, {
          detail,
          bubbles:
            type !== 'load' &&
            type !== 'error' &&
            type !== 'compareload' &&
            type !== 'compareerror',
        }),
      );
    },
  };
  return c;
}
