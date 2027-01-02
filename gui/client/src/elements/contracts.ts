// Single source of truth for the attributes, JS properties and custom events of all 22 `vsil-*` custom elements.
// Framework adapters (`@vehicle-sil/gui-client/react`, `/vue`, `/svelte`) derive their types from this map and
// `VehicleSilTimelineContract` without duplicating element tables or pulling framework packages into core types.
import type {
  ActionError,
  Front,
  FrontStatus,
  Intent,
  LaunchDraft,
  PeerStartResult,
  PeerStopResult,
  SpeedPreference,
  WriteOutcomePhase,
  WriteResult,
  WriteValue,
} from '../index';
import type { VsilBusGatesElement } from './bus-parts';
import type { VsilConnectElement, VsilOutsideElement } from './outside-parts';
import type { VsilPeerControlsElement } from './peer-parts';
import type {
  VsilRunControlsElement,
  VsilStatusElement,
  VsilTimeControlsElement,
} from './run-parts';
import type {
  VsilCaseSelectElement,
  VsilScenarioResultElement,
  VsilScenarioSelectElement,
  VsilTimelineElement,
  VsilVariantSelectElement,
} from './scenario-parts';
import type { VsilConfigSelectElement, VsilSessionElement } from './session-part';
import type {
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilSelectElement,
  VsilSliderElement,
  VsilSwitchElement,
  VsilValueElement,
  VsilWriteElement,
} from './variable-parts';

/** Declarative contract of one custom element: its DOM class, HTML attributes, JS properties and custom events. */
export interface ElementContract<
  El extends HTMLElement = HTMLElement,
  Attrs extends object = Record<never, never>,
  Props extends object = Record<never, never>,
  Events extends object = Record<never, never>,
> {
  readonly element: El;
  readonly attrs: Attrs;
  readonly props: Props;
  readonly events: Events;
}

/** HTML boolean attribute value accepted in markup (`<el attr>`, `attr=""`, `attr={true}`). Use the camelCase JS property for dynamic boolean `false` bindings. */
export type BooleanAttr = true | '';

/** Commit trigger mode for `<vsil-slider commit-on="change" | "input">`. */
export type SliderCommitMode = 'change' | 'input';

/** Properties common to every `VsilPartElement` custom element (`exactOptionalPropertyTypes`-safe). */
export interface VsilPartProps {
  client?: Front | null | undefined;
}

/** Detail of the `vsil-write-queued` event: the write reached the ECU queue (`seq` assigned). */
export interface WriteQueuedInfo {
  readonly run_id: string;
  readonly seq: number;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
}

/** Detail of the `vsil-write-result` event when the ECU applied the write. */
export interface WriteSuccess extends WriteResult {
  readonly ok: true;
}

/** Detail of the `vsil-write-result` event when the write did not apply. */
export interface WriteFailure {
  readonly ok: false;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
  readonly error: ActionError;
  readonly phase: Extract<WriteOutcomePhase, 'not-applied' | 'unknown'>;
  readonly seq?: number | undefined;
}

/** Detail of the `vsil-write-result` event: either applied (`ok: true`) or failed (`ok: false`). */
export type WriteOutcome = WriteSuccess | WriteFailure;

/** Custom DOM events dispatched by `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-write>`, and `<vsil-bus-gates>`. */
export interface VsilWriteEventMap {
  'vsil-write-queued': CustomEvent<WriteQueuedInfo>;
  'vsil-write-result': CustomEvent<WriteOutcome>;
}

/** Custom DOM events dispatched by `<vsil-session>`. */
export interface VsilSessionEventMap {
  'vsil-status': CustomEvent<FrontStatus>;
}

/** Custom DOM events dispatched by `<vsil-config-select>`. */
export interface VsilConfigSelectEventMap {
  'vsil-config-change': CustomEvent<{ readonly file: string | null }>;
}

/** Detail of `vsil-peer-result` dispatched by `<vsil-peer-controls>`. */
export type PeerControlOutcome =
  | {
      readonly ok: true;
      readonly op: 'start';
      readonly peer: string;
      readonly result: PeerStartResult;
    }
  | {
      readonly ok: true;
      readonly op: 'stop';
      readonly peer: string;
      readonly result: PeerStopResult;
    }
  | {
      readonly ok: false;
      readonly op: 'start' | 'stop';
      readonly peer: string;
      readonly error: ActionError;
    };

/** Custom DOM events dispatched by `<vsil-peer-controls>`. */
export interface VsilPeerEventMap {
  'vsil-peer-result': CustomEvent<PeerControlOutcome>;
}

/** Contracts of all 22 `vsil-*` custom elements defined by `@vehicle-sil/gui-client/elements` (`exactOptionalPropertyTypes`-safe). */
export interface VsilElementContracts {
  'vsil-session': ElementContract<
    VsilSessionElement,
    {
      url?: string | undefined;
      token?: string | undefined;
      'watch-period-ms'?: string | number | undefined;
      file?: string | undefined;
      'file-mode'?: string | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      speedPreference?: SpeedPreference | null | undefined;
      url?: string | null | undefined;
      token?: string | null | undefined;
      watchPeriodMs?: number | string | null | undefined;
      file?: string | null | undefined;
      fileMode?: string | null | undefined;
    },
    VsilSessionEventMap
  >;
  'vsil-config-select': ElementContract<
    VsilConfigSelectElement,
    {
      value?: string | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      value?: string | null | undefined;
    },
    VsilConfigSelectEventMap
  >;
  'vsil-status': ElementContract<VsilStatusElement, Record<never, never>, VsilPartProps>;
  'vsil-run-controls': ElementContract<
    VsilRunControlsElement,
    {
      'label-start'?: string | undefined;
      'label-stop'?: string | undefined;
      'label-force-stop'?: string | undefined;
      file?: string | undefined;
      'start-paused'?: BooleanAttr | undefined;
      'record-can'?: BooleanAttr | undefined;
      'record-events'?: BooleanAttr | undefined;
      'free-run'?: BooleanAttr | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      intent?: Intent | null | undefined;
      labelStart?: string | null | undefined;
      labelStop?: string | null | undefined;
      labelForceStop?: string | null | undefined;
      file?: string | null | undefined;
      startPaused?: boolean | undefined;
      recordCan?: boolean | undefined;
      recordEvents?: boolean | undefined;
      freeRun?: boolean | undefined;
    }
  >;
  'vsil-time-controls': ElementContract<
    VsilTimeControlsElement,
    {
      speeds?: string | undefined;
      'step-ms'?: string | number | undefined;
      'label-pause'?: string | undefined;
      'label-resume'?: string | undefined;
      'label-step'?: string | undefined;
      'label-run-until'?: string | undefined;
    },
    VsilPartProps & {
      speedPreference?: SpeedPreference | null | undefined;
      speeds?: string | null | undefined;
      stepMs?: number | string | null | undefined;
      labelPause?: string | null | undefined;
      labelResume?: string | null | undefined;
      labelStep?: string | null | undefined;
      labelRunUntil?: string | null | undefined;
    }
  >;
  'vsil-value': ElementContract<
    VsilValueElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      on?: string | undefined;
      off?: string | undefined;
      'no-unit'?: BooleanAttr | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      on?: string | null | undefined;
      off?: string | null | undefined;
      noUnit?: boolean | undefined;
      quiet?: string | null | undefined;
    }
  >;
  'vsil-meter': ElementContract<
    VsilMeterElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      min?: string | number | undefined;
      max?: string | number | undefined;
      low?: string | number | undefined;
      high?: string | number | undefined;
      optimum?: string | number | undefined;
      'no-unit'?: BooleanAttr | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      min?: number | string | null | undefined;
      max?: number | string | null | undefined;
      low?: number | string | null | undefined;
      high?: number | string | null | undefined;
      optimum?: number | string | null | undefined;
      noUnit?: boolean | undefined;
      quiet?: string | null | undefined;
    }
  >;
  'vsil-slider': ElementContract<
    VsilSliderElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      step?: string | number | undefined;
      min?: string | number | undefined;
      max?: string | number | undefined;
      'commit-on'?: SliderCommitMode | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      step?: number | string | null | undefined;
      min?: number | string | null | undefined;
      max?: number | string | null | undefined;
      commitOn?: SliderCommitMode | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-number': ElementContract<
    VsilNumberElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      step?: string | number | undefined;
      min?: string | number | undefined;
      max?: string | number | undefined;
      label?: string | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      step?: number | string | null | undefined;
      min?: number | string | null | undefined;
      max?: number | string | null | undefined;
      label?: string | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-select': ElementContract<
    VsilSelectElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-switch': ElementContract<
    VsilSwitchElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      on?: string | undefined;
      off?: string | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      on?: string | null | undefined;
      off?: string | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-momentary': ElementContract<
    VsilMomentaryElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      on?: string | number | boolean | undefined;
      off?: string | number | boolean | undefined;
      'allow-while-paused'?: BooleanAttr | undefined;
      label?: string | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      on?: string | number | boolean | null | undefined;
      off?: string | number | boolean | null | undefined;
      allowWhilePaused?: boolean | undefined;
      label?: string | null | undefined;
      quiet?: string | null | undefined;
    }
  >;
  'vsil-write': ElementContract<
    VsilWriteElement,
    {
      variable?: string | undefined;
      'period-ms'?: string | number | undefined;
      value?: string | undefined;
      label?: string | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      variable?: string | null | undefined;
      periodMs?: number | string | null | undefined;
      value?: string | number | boolean | null | undefined;
      label?: string | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-scenario-select': ElementContract<
    VsilScenarioSelectElement,
    {
      file?: string | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      file?: string | null | undefined;
    }
  >;
  'vsil-variant-select': ElementContract<
    VsilVariantSelectElement,
    {
      file?: string | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      file?: string | null | undefined;
    }
  >;
  'vsil-case-select': ElementContract<
    VsilCaseSelectElement,
    {
      file?: string | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      file?: string | null | undefined;
    }
  >;
  'vsil-scenario-result': ElementContract<
    VsilScenarioResultElement,
    Record<never, never>,
    VsilPartProps
  >;
  'vsil-timeline': ElementContract<VsilTimelineElement, Record<never, never>, VsilPartProps>;
  'vsil-connect': ElementContract<
    VsilConnectElement,
    {
      network?: string | undefined;
      file?: string | undefined;
      'network-kind'?: 'can' | 'ethernet' | undefined;
    },
    VsilPartProps & {
      draft?: LaunchDraft | null | undefined;
      network?: string | null | undefined;
      file?: string | null | undefined;
      networkKind?: 'can' | 'ethernet' | null | undefined;
    }
  >;
  'vsil-outside': ElementContract<VsilOutsideElement, Record<never, never>, VsilPartProps>;
  'vsil-bus-gates': ElementContract<
    VsilBusGatesElement,
    {
      peer?: string | undefined;
      network?: string | undefined;
      'period-ms'?: string | number | undefined;
    },
    VsilPartProps & {
      peer?: string | null | undefined;
      network?: string | null | undefined;
      periodMs?: number | string | null | undefined;
    },
    VsilWriteEventMap
  >;
  'vsil-peer-controls': ElementContract<
    VsilPeerControlsElement,
    {
      peer?: string | undefined;
      'label-start'?: string | undefined;
      'label-stop'?: string | undefined;
      quiet?: string | undefined;
    },
    VsilPartProps & {
      peer?: string | null | undefined;
      labelStart?: string | null | undefined;
      labelStop?: string | null | undefined;
      quiet?: string | null | undefined;
    },
    VsilPeerEventMap
  >;
}
