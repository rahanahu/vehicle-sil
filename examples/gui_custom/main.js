// Entrypoint for the custom HTML/CSS example screen served by `vehicle-sil-gui --web`.
// Imports `/vsil/` public modules so no build step is needed. When using npm or a bundler,
// import the same symbols from `@vehicle-sil/gui-client` and `@vehicle-sil/gui-client/ui`.
// Uses createFront() so this page renders immediately while connecting or offline, and owns
// the dedicated Front handle (closing it on pagehide). Never call front.close() on a shared
// or borrowed Front (such as `session.front` or no-arg `connect()`).
import { ActionError, createFront, watch } from '/vsil/vehicle-sil-gui-client.mjs';
import {
  bindActionButton,
  bindMomentary,
  bindNumberInput,
  createMomentary,
  createWaveforms,
  toWaveformSegments,
} from '/vsil/vehicle-sil-gui-ui.mjs';
import { mountCustomScreen } from './screen.js';

const front = createFront();
const dispose = mountCustomScreen(front, document, {
  ownsFront: true,
  watch,
  ActionError,
  createWaveforms,
  toWaveformSegments,
  createMomentary,
  bindMomentary,
  bindActionButton,
  bindNumberInput,
});

window.addEventListener('pagehide', dispose, { once: true });
