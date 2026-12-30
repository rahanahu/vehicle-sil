// Your own script, for what the parts of index.html do not have. The parts need no script: this one adds a display of
// your own and an in-run direct-write button of your own. README.md explains the steps.
import { ActionError, watch } from '/vsil/vehicle-sil-gui-client.mjs';
import '/vsil/vehicle-sil-gui-elements.mjs';

const client = document.querySelector('vsil-session').front;

// A value shown your own way. watch() calls the function now and on every change.
// Drive live/current displays directly from `view.current_value`: it preserves `0` and `false` as valid
// current readings (including during confirmed normal Pause, where `view.note` explains the paused time)
// and returns `null` whenever no fresh reading from the current run and ECU connection exists (idle,
// disconnected, 0 ms initial hold, resuming, ended, inactive, or awaiting a post-reconnect/restart sample).
// Keep `view.value` strictly for last-observed history (if shown) and `view.display_value` for input sync.
const RPM_MIN = 0;
const RPM_MAX = 6000;
const gauge = document.getElementById('rpm');
const fill = document.getElementById('rpm-fill');
const needle = document.getElementById('rpm-needle');
const text = document.getElementById('rpm-text');
const note = document.getElementById('rpm-note');
watch(client.variable('Engine.engine.speed'), (view) => {
  const current = view.current_value;
  const hasCurrent = current !== null;
  gauge.dataset.current = String(hasCurrent);
  gauge.dataset.stale = String(!hasCurrent);
  note.textContent = view.note ?? '';
  note.hidden = note.textContent === '';

  if (typeof current === 'number' && Number.isFinite(current)) {
    const min = typeof view.min === 'number' ? view.min : RPM_MIN;
    const max = typeof view.max === 'number' && view.max > min ? view.max : RPM_MAX;
    const pct = Math.max(0, Math.min(100, ((current - min) / (max - min)) * 100));
    const formatted = Number.isInteger(current) ? String(current) : current.toFixed(1);
    const label = view.unit ? `${formatted} ${view.unit}` : formatted;

    gauge.setAttribute('aria-valuemin', String(min));
    gauge.setAttribute('aria-valuemax', String(max));
    gauge.setAttribute('aria-valuenow', String(current));
    gauge.setAttribute('aria-valuetext', label);
    fill.style.width = `${pct}%`;
    fill.hidden = false;
    needle.style.left = `${pct}%`;
    needle.hidden = false;
    text.textContent = label;
  } else if (typeof current === 'boolean') {
    const label = String(current);
    gauge.removeAttribute('aria-valuenow');
    gauge.setAttribute('aria-valuetext', label);
    fill.style.width = current ? '100%' : '0%';
    fill.hidden = false;
    needle.style.left = current ? '100%' : '0%';
    needle.hidden = false;
    text.textContent = label;
  } else {
    // Missing/unconfirmed reading: clear numeric value, unit, gauge fill, needle, and ARIA value
    // so `0` is never confused with missing.
    gauge.removeAttribute('aria-valuenow');
    gauge.setAttribute('aria-valuetext', 'No current reading');
    fill.style.width = '0%';
    fill.hidden = true;
    needle.hidden = true;
    text.textContent = '—';
  }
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
