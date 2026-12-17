import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/timeline';
import {
  SAMPLE_TIMELINE,
  createSmokeFront,
  initSmokeState,
  recordQueued,
  recordResult,
} from './runtime-helpers';

const smoke = initSmokeState();
const front = createSmokeFront(smoke);
const owner = document.createElement('vsil-session');
owner.client = front;
document.body.append(owner);
const app = document.getElementById('app')!;

const writeFalse = document.createElement('vsil-write');
writeFalse.id = 'w-false';
writeFalse.client = front;
writeFalse.variable = 'E.e.flag';
writeFalse.value = false;
writeFalse.label = 'Cut';
writeFalse.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'w-false', e.detail));
writeFalse.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'w-false', e.detail));

const writeZero = document.createElement('vsil-write');
writeZero.id = 'w-zero';
writeZero.client = front;
writeZero.variable = 'E.e.throttle';
writeZero.value = 0;
writeZero.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'w-zero', e.detail));
writeZero.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'w-zero', e.detail));

const writeFail = document.createElement('vsil-write');
writeFail.id = 'w-fail';
writeFail.client = front;
writeFail.variable = 'E.e.fault';
writeFail.value = true;
writeFail.label = 'Fault';
writeFail.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'w-fail', e.detail));
writeFail.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'w-fail', e.detail));

const slider = document.createElement('vsil-slider');
slider.id = 'sl';
slider.client = front;
slider.variable = 'E.e.throttle';
slider.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'sl', e.detail));
slider.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'sl', e.detail));

const sw = document.createElement('vsil-switch');
sw.id = 'sw';
sw.client = front;
sw.variable = 'E.e.enabled';
sw.on = 'ON';
sw.off = 'OFF';
sw.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'sw', e.detail));
sw.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'sw', e.detail));

const sel = document.createElement('vsil-select');
sel.id = 'sel';
sel.client = front;
sel.variable = 'E.e.mode';
sel.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'sel', e.detail));
sel.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'sel', e.detail));

const num = document.createElement('vsil-number');
num.id = 'num';
num.client = front;
num.variable = 'E.e.rpm';
num.min = 0;
num.max = 8000;
num.step = 50;
num.label = 'Apply';
num.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'num', e.detail));
num.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'num', e.detail));

const val = document.createElement('vsil-value');
val.id = 'val';
val.client = front;
val.variable = 'E.e.speed';
val.noUnit = true;

const toggle = document.createElement('button');
toggle.id = 'toggle-unit';
toggle.type = 'button';
toggle.textContent = 'Toggle unit';
toggle.addEventListener('click', () => {
  val.noUnit = !val.noUnit;
});

const rc = document.createElement('vsil-run-controls');
rc.id = 'rc';
rc.client = front;
rc.draft = owner.draft;
rc.intent = { speed: 'max' };

const clearClient = document.createElement('button');
clearClient.id = 'clear-client';
clearClient.type = 'button';
clearClient.textContent = 'Clear client';
clearClient.addEventListener('click', () => {
  (rc as unknown as { client: unknown }).client = undefined;
  (rc as unknown as { intent: unknown }).intent = undefined;
});

const tc = document.createElement('vsil-time-controls');
tc.id = 'tc';
tc.client = front;
tc.speedPreference = owner.speedPreference;
tc.stepMs = 25;
tc.speeds = '1 5 max';

const bg = document.createElement('vsil-bus-gates');
bg.id = 'bg';
bg.client = front;
bg.peer = 'E';
bg.network = 'CAN1';
bg.addEventListener('vsil-write-queued', (e) => recordQueued(smoke, 'bg', e.detail));
bg.addEventListener('vsil-write-result', (e) => recordResult(smoke, 'bg', e.detail));

const meter = document.createElement('vsil-meter');
meter.id = 'mtr';
meter.client = front;
meter.variable = 'E.e.speed';
meter.min = 0;
meter.max = 200;

const cfg = document.createElement('vsil-config-select');
cfg.id = 'cfg';
cfg.client = front;
cfg.draft = owner.draft;

const mom = document.createElement('vsil-momentary');
mom.id = 'mom';
mom.client = front;
mom.variable = 'E.e.horn';
mom.label = 'Horn';

const tl = document.createElement('vehicle-sil-timeline');
tl.id = 'tl';
tl.style.display = 'block';
tl.style.width = '700px';
tl.compact = true;
tl.variables = ['Body.level'];
tl.data = SAMPLE_TIMELINE;
tl.addEventListener('load', (e) => {
  smoke.loads.push({ status: e.detail.status, end: e.detail.end, file: e.detail.file });
});
tl.addEventListener('cursorchange', (e) => {
  smoke.cursors.push(e.detail.cursor);
});

app.append(
  writeFalse,
  writeZero,
  writeFail,
  slider,
  sw,
  sel,
  num,
  val,
  toggle,
  rc,
  clearClient,
  tc,
  bg,
  meter,
  cfg,
  mom,
  tl,
);
smoke.ready = true;
