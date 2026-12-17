// Your own script, for what the parts of index.html do not have. The parts need no script: this one adds a display of
// your own and a button of your own. README.md explains the steps.
import { ActionError, watch } from '/vsil/vehicle-sil-gui-client.mjs';
import '/vsil/vehicle-sil-gui-elements.mjs';

const client = document.querySelector('vsil-session').front;

// A value shown your own way. watch() calls the function now and on every change; the view has the value, its text and
// unit, whether it is stale, and a sentence (`note`) when it is not a live value.
const meter = document.getElementById('rpm');
const text = document.getElementById('rpm-text');
const note = document.getElementById('rpm-note');
watch(client.variable('Engine.engine.speed'), (view) => {
  meter.value = typeof view.value === 'number' ? view.value : 0;
  text.textContent = view.text === '' ? '-' : `${view.text}${view.unit ? ` ${view.unit}` : ''}`;
  note.textContent = view.note ?? '';
  meter.dataset.stale = String(view.stale || view.note !== null); // style.css dims what is not live
});

// An operation of your own. Every operation is a Promise that rejects with an ActionError when it did not go through;
// `message` is a sentence for the user. `outcome` is 'unknown' when it may have been done: look before you send it again.
const failure = document.getElementById('floor-error');
document.getElementById('floor').addEventListener('click', async () => {
  failure.textContent = '';
  try {
    await client.variable('Engine.engine.throttle').write(100);
  } catch (error) {
    failure.textContent = error instanceof ActionError ? error.message : String(error);
  }
});
