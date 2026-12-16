// The parts (custom elements) of a page that uses the front door: `import '@vehicle-sil/gui-client/elements'` defines
// all 21 `<vsil-*>` elements. They draw what `Front` returns, use an enclosing `<vsil-session>` (or explicit `.client`,
// else the page's shared `connect()`), and have no styles of their own. This entry needs a browser (DOM); the main entry
// does not import it.
import { DEFAULT_UI_TEXT, setUiText } from '../index';
import type { UiTextDictionary, UiTextInput, UiTextKey, UiTextResolver } from '../index';
import { intentFor, pageIntent } from './page-intent';
import type { IntentPatch, IntentStore } from './page-intent';
import { VsilPartElement } from './part';
import { setReasonText } from './reasons';
import type { ReasonText } from './reasons';
import type {
  BooleanAttr,
  ElementContract,
  SliderCommitMode,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilPartProps,
  VsilSessionEventMap,
  VsilWriteEventMap,
  WriteFailure,
  WriteOutcome,
  WriteQueuedInfo,
  WriteSuccess,
} from './contracts';
import { VsilBusGatesElement } from './bus-parts';
import { VsilConnectElement, VsilOutsideElement } from './outside-parts';
import { VsilRunControlsElement, VsilStatusElement, VsilTimeControlsElement } from './run-parts';
import {
  VsilCaseSelectElement,
  VsilScenarioResultElement,
  VsilScenarioSelectElement,
  VsilTimelineElement,
  VsilVariantSelectElement,
} from './scenario-parts';
import { VsilConfigSelectElement, VsilSessionElement } from './session-part';
import {
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilSelectElement,
  VsilSliderElement,
  VsilSwitchElement,
  VsilValueElement,
  VsilVariablePartElement,
  VsilWriteElement,
  VsilWritingVariablePartElement,
} from './variable-parts';

export { DEFAULT_UI_TEXT, intentFor, pageIntent, setReasonText, setUiText };
export type {
  BooleanAttr,
  ElementContract,
  IntentPatch,
  IntentStore,
  ReasonText,
  SliderCommitMode,
  UiTextDictionary,
  UiTextInput,
  UiTextKey,
  UiTextResolver,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilPartProps,
  VsilSessionEventMap,
  VsilWriteEventMap,
  WriteFailure,
  WriteOutcome,
  WriteQueuedInfo,
  WriteSuccess,
};
export {
  VsilBusGatesElement,
  VsilCaseSelectElement,
  VsilConfigSelectElement,
  VsilConnectElement,
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilOutsideElement,
  VsilPartElement,
  VsilRunControlsElement,
  VsilScenarioResultElement,
  VsilScenarioSelectElement,
  VsilSelectElement,
  VsilSessionElement,
  VsilSliderElement,
  VsilStatusElement,
  VsilSwitchElement,
  VsilTimeControlsElement,
  VsilTimelineElement,
  VsilValueElement,
  VsilVariablePartElement,
  VsilVariantSelectElement,
  VsilWriteElement,
  VsilWritingVariablePartElement,
};

declare global {
  interface HTMLElementTagNameMap {
    'vsil-session': VsilSessionElement;
    'vsil-config-select': VsilConfigSelectElement;
    'vsil-status': VsilStatusElement;
    'vsil-run-controls': VsilRunControlsElement;
    'vsil-time-controls': VsilTimeControlsElement;
    'vsil-value': VsilValueElement;
    'vsil-meter': VsilMeterElement;
    'vsil-slider': VsilSliderElement;
    'vsil-number': VsilNumberElement;
    'vsil-select': VsilSelectElement;
    'vsil-switch': VsilSwitchElement;
    'vsil-momentary': VsilMomentaryElement;
    'vsil-write': VsilWriteElement;
    'vsil-scenario-select': VsilScenarioSelectElement;
    'vsil-variant-select': VsilVariantSelectElement;
    'vsil-case-select': VsilCaseSelectElement;
    'vsil-scenario-result': VsilScenarioResultElement;
    'vsil-timeline': VsilTimelineElement;
    'vsil-connect': VsilConnectElement;
    'vsil-outside': VsilOutsideElement;
    'vsil-bus-gates': VsilBusGatesElement;
  }
}

const PARTS: [string, CustomElementConstructor][] = [
  ['vsil-session', VsilSessionElement],
  ['vsil-config-select', VsilConfigSelectElement],
  ['vsil-status', VsilStatusElement],
  ['vsil-run-controls', VsilRunControlsElement],
  ['vsil-time-controls', VsilTimeControlsElement],
  ['vsil-value', VsilValueElement],
  ['vsil-meter', VsilMeterElement],
  ['vsil-slider', VsilSliderElement],
  ['vsil-number', VsilNumberElement],
  ['vsil-select', VsilSelectElement],
  ['vsil-switch', VsilSwitchElement],
  ['vsil-momentary', VsilMomentaryElement],
  ['vsil-write', VsilWriteElement],
  ['vsil-scenario-select', VsilScenarioSelectElement],
  ['vsil-variant-select', VsilVariantSelectElement],
  ['vsil-case-select', VsilCaseSelectElement],
  ['vsil-scenario-result', VsilScenarioResultElement],
  ['vsil-timeline', VsilTimelineElement],
  ['vsil-connect', VsilConnectElement],
  ['vsil-outside', VsilOutsideElement],
  ['vsil-bus-gates', VsilBusGatesElement],
];

// A name that is defined already (another copy of this module) is left alone.
for (const [name, part] of PARTS) if (!customElements.get(name)) customElements.define(name, part);
