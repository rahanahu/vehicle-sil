// Importing @vehicle-sil/gui-client/elements registers the 22 custom elements.
// Launch and time controls require a session or explicit handles. Standalone
// displays and writes may share connect(). The main entry stays DOM-free.
import { DEFAULT_UI_TEXT, setUiText } from './ui-text';
import type { UiTextDictionary, UiTextInput, UiTextKey, UiTextResolver } from './ui-text';
import { VsilPartElement } from './part';
import { setReasonText } from './reasons';
import type { ReasonText } from './reasons';
import type {
  BooleanAttr,
  ElementContract,
  PeerControlOutcome,
  SliderCommitMode,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilPartProps,
  VsilPeerEventMap,
  VsilSessionEventMap,
  VsilWriteEventMap,
  WriteFailure,
  WriteOutcome,
  WriteQueuedInfo,
  WriteSuccess,
} from './contracts';
import { VsilBusGatesElement } from './bus-parts';
import { VsilConnectElement, VsilOutsideElement } from './outside-parts';
import { VsilPeerControlsElement } from './peer-parts';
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

export { DEFAULT_UI_TEXT, setReasonText, setUiText };
export type {
  BooleanAttr,
  ElementContract,
  PeerControlOutcome,
  ReasonText,
  SliderCommitMode,
  UiTextDictionary,
  UiTextInput,
  UiTextKey,
  UiTextResolver,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilPartProps,
  VsilPeerEventMap,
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
  VsilPeerControlsElement,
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
    'vsil-peer-controls': VsilPeerControlsElement;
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
  ['vsil-peer-controls', VsilPeerControlsElement],
];

// A name that is defined already (another copy of this module) is left alone.
for (const [name, part] of PARTS) if (!customElements.get(name)) customElements.define(name, part);
