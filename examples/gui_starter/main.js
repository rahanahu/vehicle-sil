// Your own script, for what the parts of index.html do not have. The parts need no script: this one adds a display of
// your own and an in-run direct-write button of your own. README.md explains the steps.
import { ActionError, watch } from '/vsil/vehicle-sil-gui-client.mjs';
import '/vsil/vehicle-sil-gui-elements.mjs';

const client = document.querySelector('vsil-session').front;

// A value shown your own way. watch() calls the function now and on every change; the view has the value, its text and
// unit, whether it is stale, its condition, and a sentence (`note`) when it is not a live value. While paused, `note`
// is 'the value at the paused time' even though `stale` is false, so check `condition.kind` instead of `note !== null`.
const meter = document.getElementById('rpm');
const text = document.getElementById('rpm-text');
const note = document.getElementById('rpm-note');
watch(client.variable('Engine.engine.speed'), (view) => {
  const current =
    !view.stale &&
    (view.condition.kind === 'live' || view.condition.kind === 'paused') &&
    view.peer_connected !== false &&
    view.availability !== 'inactive';
  meter.value = typeof view.value === 'number' ? view.value : 0;
  text.textContent = view.text === '' ? '-' : `${view.text}${view.unit ? ` ${view.unit}` : ''}`;
  note.textContent = view.note ?? '';
  meter.dataset.stale = String(!current); // style.css dims waiting, stale, disconnected, inactive, and ended values
});

// An in-run direct operation of your own. It writes 100 immediately while the run is running (it does not stage edits
// for Step or Resume: use the <vsil-slider> part for paused edits). Pinning the click to `client.run.current()?.target`
// keeps a slow request from writing to a replacement run, and tracking run state clears stale errors on stop or change.
const throttle = client.variable('Engine.engine.throttle');
const floorButton = document.getElementById('floor');
const floorNote = document.getElementById('floor-note');
const failure = document.getElementById('floor-error');

let activeAttempt = 0;
let pending = false;
let lastRunKey = '';
let lastRunState = '';

function directWriteBlock(status, view) {
  if (status.link !== 'online') {
    return {
      code: status.link,
      message: status.problem?.message ?? 'Waiting for the GUI server connection.',
    };
  }
  if (status.run === 'paused') {
    return {
      code: 'run-paused',
      message:
        'Paused: direct write works only while running. Use the Throttle slider to stage a value for Step or Resume.',
    };
  }
  if (status.run === 'none' || status.run === 'ended' || status.run === 'crashed') {
    return { code: 'not-running', message: 'Start a run to send a direct write.' };
  }
  if (status.run === 'starting' || status.run === 'waiting') {
    return { code: status.run, message: 'Wait until the run is running to send a direct write.' };
  }
  if (status.run === 'stopping') {
    return { code: 'stopping', message: 'The run is stopping: direct write is unavailable.' };
  }
  if (!view.can_write) {
    return {
      code: view.why?.code ?? 'unavailable',
      message: view.why?.message ?? 'Direct write is not available now.',
    };
  }
  if (pending) {
    return { code: 'sending', message: 'Writing 100 %...' };
  }
  return null;
}

function renderFloor(status, view) {
  const runKey = status.target ? `${status.target.instance}:${status.target.run_id}` : '';
  const endedOrStopping =
    status.run === 'none' ||
    status.run === 'stopping' ||
    status.run === 'ended' ||
    status.run === 'crashed';
  if (runKey !== lastRunKey) {
    lastRunKey = runKey;
    activeAttempt += 1;
    pending = false;
    failure.textContent = '';
  }
  if (status.run !== lastRunState) {
    lastRunState = status.run;
    if (endedOrStopping || status.run === 'running') {
      failure.textContent = '';
    }
    if (endedOrStopping) {
      activeAttempt += 1;
      pending = false;
    }
  }

  const blocked = directWriteBlock(status, view);
  floorButton.setAttribute('aria-disabled', String(blocked !== null));
  if (blocked) {
    floorButton.dataset.reason = blocked.code;
    floorNote.textContent = blocked.message;
    floorNote.hidden = false;
  } else {
    delete floorButton.dataset.reason;
    floorNote.textContent = '';
    floorNote.hidden = true;
  }
}

watch([client.status, throttle], renderFloor);

floorButton.addEventListener('click', async () => {
  const status = client.status.get();
  const view = throttle.get();
  if (directWriteBlock(status, view) !== null) {
    renderFloor(status, view);
    return;
  }
  const run = client.run.current();
  if (!run) {
    renderFloor(client.status.get(), throttle.get());
    return;
  }

  const attempt = ++activeAttempt;
  pending = true;
  failure.textContent = '';
  renderFloor(client.status.get(), throttle.get());
  try {
    await throttle.write(100, { target: run.target });
  } catch (error) {
    if (attempt !== activeAttempt) return;
    if (error instanceof ActionError) {
      if (error.code === 'run-paused') {
        failure.textContent =
          error.outcome === 'unknown'
            ? 'The run paused while writing 100 %; check the current Throttle value before retrying.'
            : 'Paused: 100 % was not sent. Use the Throttle slider to stage a value for Step or Resume.';
      } else {
        failure.textContent = error.message;
      }
    } else {
      failure.textContent = String(error);
    }
  } finally {
    if (attempt === activeAttempt) {
      pending = false;
      renderFloor(client.status.get(), throttle.get());
    }
  }
});
