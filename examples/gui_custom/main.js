// Entrypoint for the custom HTML/CSS example screen served by `vehicle-sil-gui --web`.
// Uses createFront() so this page renders immediately while connecting or offline, and owns
// the dedicated Front handle (closing it on pagehide). Never call front.close() on a shared
// or borrowed Front (such as `session.front` or no-arg `connect()`).
import { ActionError, createFront, watch } from '/vsil/vehicle-sil-gui-client.mjs';
import { bindMomentary, createMomentary, createWaveforms } from '/vsil/vehicle-sil-gui-ui.mjs';
import { mountCustomScreen } from './screen.js';

const front = createFront();
const dispose = mountCustomScreen(front, document, {
  ownsFront: true,
  watch,
  ActionError,
  createWaveforms,
  createMomentary,
  bindMomentary,
});

window.addEventListener('pagehide', dispose, { once: true });
