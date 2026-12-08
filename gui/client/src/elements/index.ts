// The parts (custom elements) of a page that uses the front door: `import '@vehicle-sil/gui-client/elements'` defines
// them. They draw what `connect()` returns, use the page's connection (the same one as the page's own script), and have
// no styles of their own. This entry needs a browser (DOM); the main entry does not import it.
import { DEFAULT_UI_TEXT, setUiText } from '../index';
import type { UiTextDictionary, UiTextInput, UiTextKey, UiTextResolver } from '../index';
import { pageIntent } from './page-intent';
import { setReasonText } from './reasons';
import type { ReasonText } from './reasons';
import type {
  BooleanAttr,
  ElementContract,
  VsilElementContracts,
  VsilPartProps,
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
import {
  VsilMomentaryElement,
  VsilNumberElement,
  VsilSelectElement,
  VsilSliderElement,
  VsilSwitchElement,
  VsilValueElement,
  VsilWriteElement,
} from './variable-parts';

export { DEFAULT_UI_TEXT, pageIntent, setReasonText, setUiText };
export type {
  BooleanAttr,
  ElementContract,
  ReasonText,
  UiTextDictionary,
  UiTextInput,
  UiTextKey,
  UiTextResolver,
  VsilElementContracts,
  VsilPartProps,
  VsilWriteEventMap,
  WriteFailure,
  WriteOutcome,
  WriteQueuedInfo,
  WriteSuccess,
};
export {
  VsilBusGatesElement,
  VsilCaseSelectElement,
  VsilConnectElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilOutsideElement,
  VsilRunControlsElement,
  VsilScenarioResultElement,
  VsilScenarioSelectElement,
  VsilSelectElement,
  VsilSliderElement,
  VsilStatusElement,
  VsilSwitchElement,
  VsilTimeControlsElement,
  VsilTimelineElement,
  VsilValueElement,
  VsilVariantSelectElement,
  VsilWriteElement,
};

declare global {
  interface HTMLElementTagNameMap {
    'vsil-status': VsilStatusElement;
    'vsil-run-controls': VsilRunControlsElement;
    'vsil-time-controls': VsilTimeControlsElement;
    'vsil-value': VsilValueElement;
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
  ['vsil-status', VsilStatusElement],
  ['vsil-run-controls', VsilRunControlsElement],
  ['vsil-time-controls', VsilTimeControlsElement],
  ['vsil-value', VsilValueElement],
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
