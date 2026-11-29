// Entry point of <vehicle-sil-timeline> (IIFE script vehicle-sil-timeline.js and ESM @vehicle-sil/gui-client/timeline).
// Importing or loading this module publishes globalThis.VehicleSilTimeline and, when a DOM is present, defines the
// <vehicle-sil-timeline> custom element. It exports nothing at runtime (only public types for TypeScript consumers).
import { createTimelineElementClass } from './element.ts';
import type { TimelineElementConstructor } from './element.ts';
import {
  decodeJ1939Id,
  filterCanFrames,
  filterEcuEvents,
  formatCanDataHex,
  formatCanIdHex,
  groupEventsByTime,
} from './events-can.ts';
import {
  callStackFrames,
  compareText,
  fmtMs,
  fmtValue,
  lineFile,
  lineTitle,
  stepFile,
  stepTitle,
} from './format.ts';
import { chooseLanguage, pickLanguage, setLanguage, statusWord, t, text } from './i18n.ts';
import {
  decimate,
  defaultFit,
  estimateTextWidth,
  failureJumpView,
  holdSegments,
  initialView,
  laneKind,
  laneRange,
  layoutStepItems,
  makeScale,
  mergeEqual,
  niceTicks,
  packRows,
  panView,
  pointState,
  readoutText,
  sameStartGroups,
  stateBandLayout,
  stepFocusView,
  stepViewFor,
  truncateLabel,
  valueAt,
  writeWords,
} from './layout.ts';
import { LANGUAGES, MESSAGES } from './messages.ts';
import { buildModel, modelMetadata, variableChangedNear } from './model.ts';
import { readTimeline } from './reader.ts';
import { TIMELINE_STYLES } from './styles.ts';
import { FORMAT, KNOWN } from './types.ts';

export type {
  VehicleSilTimelineAttributes,
  VehicleSilTimelineComparison,
  VehicleSilTimelineContract,
  VehicleSilTimelineElement,
  VehicleSilTimelineErrorDetail,
  VehicleSilTimelineEventMap,
  VehicleSilTimelineFailedCompared,
  VehicleSilTimelineFailedCondition,
  VehicleSilTimelineFocusOptions,
  VehicleSilTimelineLoadDetail,
  VehicleSilTimelineLoadFailure,
  VehicleSilTimelineLoadFailureCondition,
  VehicleSilTimelineLoadFailureWrite,
  VehicleSilTimelineLoadVariable,
  VehicleSilTimelineMessages,
  VehicleSilTimelinePart,
  VehicleSilTimelineProperties,
  VehicleSilTimelineWatchCondition,
} from '../vehicle-sil-timeline.d.ts';

const api: Record<string, unknown> & { Element?: TimelineElementConstructor } = {
  FORMAT,
  KNOWN,
  MESSAGES,
  LANGUAGES,
  pickLanguage,
  chooseLanguage,
  setLanguage,
  t,
  text,
  statusWord,
  readTimeline,
  buildModel,
  makeScale,
  initialView,
  panView,
  stepViewFor,
  failureJumpView,
  stepFocusView,
  estimateTextWidth,
  truncateLabel,
  sameStartGroups,
  layoutStepItems,
  variableChangedNear,
  modelMetadata,
  niceTicks,
  packRows,
  pointState,
  holdSegments,
  stateBandLayout,
  decimate,
  valueAt,
  readoutText,
  writeWords,
  laneRange,
  defaultFit,
  mergeEqual,
  laneKind,
  fmtValue,
  fmtMs,
  compareText,
  stepFile,
  lineFile,
  stepTitle,
  lineTitle,
  callStackFrames,
  groupEventsByTime,
  filterEcuEvents,
  decodeJ1939Id,
  formatCanIdHex,
  formatCanDataHex,
  filterCanFrames,
};

const globalScope = globalThis as Record<string, unknown>;
globalScope['VehicleSilTimelineMessages'] = MESSAGES;
globalScope['VehicleSilTimelineStyles'] = TIMELINE_STYLES;
globalScope['VehicleSilTimeline'] = api;

if (typeof document !== 'undefined' && typeof customElements !== 'undefined') {
  const VehicleSilTimelineElement = createTimelineElementClass();
  api.Element = VehicleSilTimelineElement;
  if (!customElements.get('vehicle-sil-timeline')) {
    customElements.define(
      'vehicle-sil-timeline',
      VehicleSilTimelineElement as unknown as CustomElementConstructor,
    );
  }
}

export {};
