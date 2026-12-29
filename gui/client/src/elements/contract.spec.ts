import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import type { VehicleSilTimelineContract } from '../../../timeline/vehicle-sil-timeline';
import { fakeFront, viewOf } from './fake-front';
import './index';
import type {
  PeerControlOutcome,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilPeerEventMap,
  VsilSessionEventMap,
  VsilWriteEventMap,
  WriteOutcome,
  WriteQueuedInfo,
} from './index';

const toCamel = (attr: string): string =>
  attr.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

function hasAccessor(target: object, prop: string): boolean {
  let proto: object | null = target;
  while (proto && proto !== HTMLElement.prototype) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (desc) return typeof desc.get === 'function' && typeof desc.set === 'function';
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return false;
}

// Compile-time checks: VsilElementContracts matches HTMLElementTagNameMap and every contracted prop is writable.
type VsilDomTags = Extract<keyof HTMLElementTagNameMap, `vsil-${string}`>;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _tagsMatch: AssertExact<keyof VsilElementContracts, VsilDomTags> = true;

type ContractElementMatch = {
  [K in keyof VsilElementContracts]: AssertExact<
    VsilElementContracts[K]['element'],
    HTMLElementTagNameMap[K]
  >;
};
const _elementsMatch: Record<keyof VsilElementContracts, true> = {} as ContractElementMatch;

// Compile-time setter compatibility check for every element contract (including divergent getter/setter types).
type CheckWritable = {
  [K in keyof VsilElementContracts]: (
    el: VsilElementContracts[K]['element'],
    props: Required<VsilElementContracts[K]['props']>,
  ) => void;
};
const _writableVsil: CheckWritable = {
  'vsil-session': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.speedPreference = p.speedPreference;
    el.url = p.url;
    el.token = p.token;
    el.watchPeriodMs = p.watchPeriodMs;
    el.file = p.file;
    el.fileMode = p.fileMode;
  },
  'vsil-config-select': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.value = p.value;
  },
  'vsil-status': (el, p) => {
    el.client = p.client;
  },
  'vsil-run-controls': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.intent = p.intent;
    el.labelStart = p.labelStart;
    el.labelStop = p.labelStop;
    el.labelForceStop = p.labelForceStop;
    el.file = p.file;
    el.startPaused = p.startPaused;
    el.recordCan = p.recordCan;
    el.recordEvents = p.recordEvents;
    el.freeRun = p.freeRun;
  },
  'vsil-time-controls': (el, p) => {
    el.client = p.client;
    el.speedPreference = p.speedPreference;
    el.speeds = p.speeds;
    el.stepMs = p.stepMs;
    el.labelPause = p.labelPause;
    el.labelResume = p.labelResume;
    el.labelStep = p.labelStep;
    el.labelRunUntil = p.labelRunUntil;
  },
  'vsil-value': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.on = p.on;
    el.off = p.off;
    el.noUnit = p.noUnit;
    el.quiet = p.quiet;
  },
  'vsil-meter': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.min = p.min;
    el.max = p.max;
    el.low = p.low;
    el.high = p.high;
    el.optimum = p.optimum;
    el.noUnit = p.noUnit;
    el.quiet = p.quiet;
  },
  'vsil-slider': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.step = p.step;
    el.min = p.min;
    el.max = p.max;
    el.commitOn = p.commitOn;
    el.quiet = p.quiet;
  },
  'vsil-number': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.step = p.step;
    el.min = p.min;
    el.max = p.max;
    el.label = p.label;
    el.quiet = p.quiet;
  },
  'vsil-select': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.quiet = p.quiet;
  },
  'vsil-switch': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.on = p.on;
    el.off = p.off;
    el.quiet = p.quiet;
  },
  'vsil-momentary': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.on = p.on;
    el.off = p.off;
    el.allowWhilePaused = p.allowWhilePaused;
    el.label = p.label;
    el.quiet = p.quiet;
  },
  'vsil-write': (el, p) => {
    el.client = p.client;
    el.variable = p.variable;
    el.periodMs = p.periodMs;
    el.value = p.value;
    el.label = p.label;
    el.quiet = p.quiet;
  },
  'vsil-scenario-select': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.file = p.file;
  },
  'vsil-variant-select': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.file = p.file;
  },
  'vsil-case-select': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.file = p.file;
  },
  'vsil-scenario-result': (el, p) => {
    el.client = p.client;
  },
  'vsil-timeline': (el, p) => {
    el.client = p.client;
  },
  'vsil-connect': (el, p) => {
    el.client = p.client;
    el.draft = p.draft;
    el.network = p.network;
    el.file = p.file;
  },
  'vsil-outside': (el, p) => {
    el.client = p.client;
  },
  'vsil-bus-gates': (el, p) => {
    el.client = p.client;
    el.peer = p.peer;
    el.network = p.network;
    el.periodMs = p.periodMs;
  },
  'vsil-peer-controls': (el, p) => {
    el.client = p.client;
    el.peer = p.peer;
    el.labelStart = p.labelStart;
    el.labelStop = p.labelStop;
    el.quiet = p.quiet;
  },
};

const _writableTimeline = (
  el: VehicleSilTimelineContract['vehicle-sil-timeline']['element'],
  p: Required<VehicleSilTimelineContract['vehicle-sil-timeline']['props']>,
) => {
  el.src = p.src;
  el.fileName = p.fileName;
  el.compareSrc = p.compareSrc;
  el.compareFileName = p.compareFileName;
  el.data = p.data;
  el.compareData = p.compareData;
  el.token = p.token;
  el.headers = p.headers;
  el.cursor = p.cursor;
  el.step = p.step;
  el.from = p.from;
  el.to = p.to;
  el.divergenceAt = p.divergenceAt;
  el.variables = p.variables;
  el.labels = p.labels;
  el.hide = p.hide;
  el.compact = p.compact;
  el.theme = p.theme;
  el.lang = p.lang;
  el.messages = p.messages;
  const _loaded = el.loadedTimeline;
  const _loadedCompare = el.loadedCompareTimeline;
  void [_loaded, _loadedCompare];
};

const _sessionEventsMatch: AssertExact<
  VsilElementContracts['vsil-session']['events'],
  VsilSessionEventMap
> = true;
const _configSelectEventsMatch: AssertExact<
  VsilElementContracts['vsil-config-select']['events'],
  VsilConfigSelectEventMap
> = true;
const _sliderEventsMatch: AssertExact<
  VsilElementContracts['vsil-slider']['events'],
  VsilWriteEventMap
> = true;
const _numberEventsMatch: AssertExact<
  VsilElementContracts['vsil-number']['events'],
  VsilWriteEventMap
> = true;
const _selectEventsMatch: AssertExact<
  VsilElementContracts['vsil-select']['events'],
  VsilWriteEventMap
> = true;
const _switchEventsMatch: AssertExact<
  VsilElementContracts['vsil-switch']['events'],
  VsilWriteEventMap
> = true;
const _writeEventsMatch: AssertExact<
  VsilElementContracts['vsil-write']['events'],
  VsilWriteEventMap
> = true;
const _busGatesEventsMatch: AssertExact<
  VsilElementContracts['vsil-bus-gates']['events'],
  VsilWriteEventMap
> = true;
const _peerControlsEventsMatch: AssertExact<
  VsilElementContracts['vsil-peer-controls']['events'],
  VsilPeerEventMap
> = true;
const _typedWriteListeners = (
  slider: VsilElementContracts['vsil-slider']['element'],
  numberEl: VsilElementContracts['vsil-number']['element'],
  selectEl: VsilElementContracts['vsil-select']['element'],
  switchEl: VsilElementContracts['vsil-switch']['element'],
  write: VsilElementContracts['vsil-write']['element'],
  busGates: VsilElementContracts['vsil-bus-gates']['element'],
) => {
  const onQueued = (e: CustomEvent<WriteQueuedInfo>) => {
    const seq: number = e.detail.seq;
    void seq;
  };
  const onResult = (e: CustomEvent<WriteOutcome>) => {
    if (e.detail.ok) {
      const at: number | null = e.detail.applied_at_ms;
      void at;
    } else {
      const code: string = e.detail.error.code;
      const phase: 'not-applied' | 'unknown' = e.detail.phase;
      void [code, phase];
    }
  };
  slider.addEventListener('vsil-write-queued', onQueued);
  slider.removeEventListener('vsil-write-queued', onQueued);
  slider.addEventListener('vsil-write-result', onResult);
  slider.removeEventListener('vsil-write-result', onResult);
  numberEl.addEventListener('vsil-write-queued', onQueued);
  numberEl.removeEventListener('vsil-write-queued', onQueued);
  numberEl.addEventListener('vsil-write-result', onResult);
  numberEl.removeEventListener('vsil-write-result', onResult);
  selectEl.addEventListener('vsil-write-queued', onQueued);
  selectEl.removeEventListener('vsil-write-queued', onQueued);
  selectEl.addEventListener('vsil-write-result', onResult);
  selectEl.removeEventListener('vsil-write-result', onResult);
  switchEl.addEventListener('vsil-write-queued', onQueued);
  switchEl.removeEventListener('vsil-write-queued', onQueued);
  switchEl.addEventListener('vsil-write-result', onResult);
  switchEl.removeEventListener('vsil-write-result', onResult);
  write.addEventListener('vsil-write-queued', onQueued);
  write.removeEventListener('vsil-write-queued', onQueued);
  write.addEventListener('vsil-write-result', onResult);
  write.removeEventListener('vsil-write-result', onResult);
  busGates.addEventListener('vsil-write-queued', onQueued);
  busGates.removeEventListener('vsil-write-queued', onQueued);
  busGates.addEventListener('vsil-write-result', onResult);
  busGates.removeEventListener('vsil-write-result', onResult);
};

void [
  _tagsMatch,
  _elementsMatch,
  _writableVsil,
  _writableTimeline,
  _sessionEventsMatch,
  _configSelectEventsMatch,
  _sliderEventsMatch,
  _numberEventsMatch,
  _selectEventsMatch,
  _switchEventsMatch,
  _writeEventsMatch,
  _busGatesEventsMatch,
  _peerControlsEventsMatch,
  _typedWriteListeners,
];

const ALL_VSIL_TAGS: (keyof VsilElementContracts)[] = [
  'vsil-session',
  'vsil-config-select',
  'vsil-status',
  'vsil-run-controls',
  'vsil-time-controls',
  'vsil-value',
  'vsil-meter',
  'vsil-slider',
  'vsil-number',
  'vsil-select',
  'vsil-switch',
  'vsil-momentary',
  'vsil-write',
  'vsil-scenario-select',
  'vsil-variant-select',
  'vsil-case-select',
  'vsil-scenario-result',
  'vsil-timeline',
  'vsil-connect',
  'vsil-outside',
  'vsil-bus-gates',
  'vsil-peer-controls',
];

afterEach(() => {
  document.body.replaceChildren();
});

describe('vsil-* element contracts and property reflection', () => {
  it('exposes a camelCase getter/setter pair for all observedAttributes across all parts', () => {
    let totalObserved = 0;
    for (const tag of ALL_VSIL_TAGS) {
      const ctor = customElements.get(tag) as
        (CustomElementConstructor & { observedAttributes?: string[] }) | undefined;
      expect(ctor, `${tag} must be registered`).toBeDefined();
      const observed = ctor!.observedAttributes ?? [];
      totalObserved += observed.length;
      const el = document.createElement(tag);
      expect(hasAccessor(el, 'client'), `${tag}.client`).toBe(true);
      for (const attr of observed) {
        const prop = toCamel(attr);
        expect(hasAccessor(el, prop), `${tag}.${prop} (from ${attr})`).toBe(true);
      }
    }
    expect(totalObserved).toBe(81);
  });

  it('reflects vsil-session, vsil-config-select, and vsil-meter properties to attributes', async () => {
    const front = fakeFront();

    const session = document.createElement('vsil-session');
    session.client = front;
    session.url = 'http://127.0.0.1:8765/';
    session.token = 'secret';
    session.watchPeriodMs = 50;
    expect([session.url, session.token, session.watchPeriodMs]).toEqual([
      'http://127.0.0.1:8765/',
      'secret',
      '50',
    ]);
    expect([
      session.getAttribute('url'),
      session.getAttribute('token'),
      session.getAttribute('watch-period-ms'),
    ]).toEqual(['http://127.0.0.1:8765/', 'secret', '50']);
    session.url = null;
    session.token = '';
    session.watchPeriodMs = null;
    expect(session.hasAttribute('url')).toBe(false);
    expect(session.hasAttribute('token')).toBe(false);
    expect(session.hasAttribute('watch-period-ms')).toBe(false);

    const configSel = document.createElement('vsil-config-select');
    configSel.client = front;
    configSel.value = 'simulation.yaml';
    expect(configSel.value).toBe('simulation.yaml');
    expect(configSel.getAttribute('value')).toBe('simulation.yaml');
    configSel.value = null;
    expect(configSel.hasAttribute('value')).toBe(false);

    const meter = document.createElement('vsil-meter');
    meter.client = front;
    meter.variable = 'Engine.engine.speed';
    meter.min = 0;
    meter.max = 4000;
    meter.low = 500;
    meter.high = 3500;
    meter.optimum = 2000;
    meter.noUnit = true;
    meter.quiet = 'waiting';
    document.body.append(meter);
    await settle();
    expect([
      meter.min,
      meter.max,
      meter.low,
      meter.high,
      meter.optimum,
      meter.noUnit,
      meter.quiet,
    ]).toEqual(['0', '4000', '500', '3500', '2000', true, 'waiting']);
    meter.min = null;
    meter.max = '';
    meter.low = null;
    meter.high = null;
    meter.optimum = null;
    meter.noUnit = false;
    expect(meter.hasAttribute('min')).toBe(false);
    expect(meter.hasAttribute('max')).toBe(false);
    expect(meter.hasAttribute('no-unit')).toBe(false);
  });

  it('reflects vsil-run-controls label properties to attributes and rendered buttons', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-run-controls');
    el.labelStart = 'Begin';
    el.labelStop = 'End';
    el.labelForceStop = 'Abort';
    scope(front).append(el);
    await settle();

    expect(el.getAttribute('label-start')).toBe('Begin');
    expect(el.getAttribute('label-stop')).toBe('End');
    expect(el.getAttribute('label-force-stop')).toBe('Abort');
    expect([el.labelStart, el.labelStop, el.labelForceStop]).toEqual(['Begin', 'End', 'Abort']);
    expect([...el.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      'Begin',
      'End',
      'Abort',
      'Reset',
    ]);

    el.labelStart = null;
    await settle();
    expect(el.hasAttribute('label-start')).toBe(false);
    expect(el.labelStart).toBe('');
    expect(el.querySelector('button')!.textContent).toBe('Start');

    el.intent = { speed: 'max' };
    expect(el.intent).toEqual({ speed: 'max' });
    (el as unknown as { intent: unknown }).intent = undefined;
    expect(el.intent).toBeNull();
  });

  it('reflects vsil-time-controls properties including numeric and string stepMs', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-time-controls');
    el.speeds = '0.25 1 4';
    el.stepMs = 25;
    el.labelPause = 'P';
    el.labelResume = 'R';
    el.labelStep = 'S';
    el.labelRunUntil = 'U';
    scope(front).append(el);
    await settle();

    expect(el.getAttribute('speeds')).toBe('0.25 1 4');
    expect(el.getAttribute('step-ms')).toBe('25');
    expect(el.stepMs).toBe('25');
    expect(el.querySelector('input')!.value).toBe('25');
    expect([...el.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      'P',
      'R',
      'S',
      'U',
    ]);

    el.stepMs = '50';
    await settle();
    expect(el.getAttribute('step-ms')).toBe('50');
    expect(el.querySelector('input')!.value).toBe('50');

    el.stepMs = 0;
    await settle();
    expect(el.getAttribute('step-ms')).toBe('0');
    expect(el.querySelector('input')!.value).toBe('0');

    el.stepMs = null;
    await settle();
    expect(el.hasAttribute('step-ms')).toBe(false);
    expect(el.stepMs).toBe('');
    expect(el.querySelector('input')!.value).toBe('10');
  });

  it('reflects vsil-value boolean noUnit, variable, on and off properties', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-value');
    el.client = front;
    el.variable = 'Dash.d.speed';
    el.noUnit = true;
    document.body.append(el);
    await settle();

    const cell = front.variableMap.get('Dash.d.speed')!.cell;
    cell.set(viewOf({ value: 80, text: '80', unit: 'km/h' }));
    expect(el.noUnit).toBe(true);
    expect(el.hasAttribute('no-unit')).toBe(true);
    expect(el.querySelector('output')!.textContent).toBe('80');

    el.noUnit = false;
    await settle();
    expect(el.noUnit).toBe(false);
    expect(el.hasAttribute('no-unit')).toBe(false);
    expect(el.querySelector('output')!.textContent).toBe('80 km/h');

    // Kebab-case attribute set to literal "false" (e.g. Vue `:no-unit="false"`) must not invert to true.
    el.setAttribute('no-unit', 'true');
    await settle();
    expect(el.noUnit).toBe(true);
    expect(el.querySelector('output')!.textContent).toBe('80');

    el.setAttribute('no-unit', 'false');
    await settle();
    expect(el.noUnit).toBe(false);
    expect(el.querySelector('output')!.textContent).toBe('80 km/h');

    el.setAttribute('no-unit', 'FALSE');
    await settle();
    expect(el.noUnit).toBe(false);
    expect(el.querySelector('output')!.textContent).toBe('80 km/h');

    el.removeAttribute('no-unit');
    await settle();

    el.on = 'YES';
    el.off = 'no';
    await settle();
    cell.set(viewOf({ value: true }));
    expect(el.querySelector('output')!.textContent).toBe('YES');
    cell.set(viewOf({ value: false }));
    expect(el.querySelector('output')!.textContent).toBe('no');
  });

  it('reflects vsil-slider variable property', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-slider');
    el.client = front;
    el.variable = 'Engine.e.throttle';
    document.body.append(el);
    await settle();

    expect(el.variable).toBe('Engine.e.throttle');
    expect(el.getAttribute('variable')).toBe('Engine.e.throttle');
    expect(front.variableMap.has('Engine.e.throttle')).toBe(true);
  });

  it('keeps falsy values (false, 0, "") on vsil-write.value without dropping them', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-write');
    el.client = front;
    el.variable = 'Engine.e.flag';
    el.value = false;
    el.label = 'Off';
    document.body.append(el);
    await settle();

    expect(el.getAttribute('value')).toBe('false');
    expect(el.value).toBe(false);
    expect(el.label).toBe('Off');
    front.variableMap.get('Engine.e.flag')!.cell.set(viewOf({ value: true }));
    el.querySelector('button')!.click();
    expect(front.variableMap.get('Engine.e.flag')!.enqueue.mock.calls.at(-1)?.[0]).toBe(false);

    el.value = 0;
    el.label = null;
    await settle();
    expect(el.getAttribute('value')).toBe('0');
    expect(el.value).toBe(0);
    expect(el.querySelector('button')!.textContent).toBe('Engine.e.flag = 0');
    el.querySelector('button')!.click();
    expect(front.variableMap.get('Engine.e.flag')!.enqueue.mock.calls.at(-1)?.[0]).toBe(0);

    el.value = '';
    await settle();
    expect(el.getAttribute('value')).toBe('');
    expect(el.value).toBe('');
    el.querySelector('button')!.click();
    expect(front.variableMap.get('Engine.e.flag')!.enqueue.mock.calls.at(-1)?.[0]).toBe('');

    el.value = null;
    await settle();
    expect(el.hasAttribute('value')).toBe(false);
    expect(el.value).toBeNull();
    front.variableMap.get('Engine.e.flag')!.cell.set(viewOf({ value: false }));
    el.querySelector('button')!.click();
    expect(front.variableMap.get('Engine.e.flag')!.enqueue.mock.calls.at(-1)?.[0]).toBe(true);

    el.quiet = 'read-only';
    expect(el.quiet).toBe('read-only');
    expect(el.getAttribute('quiet')).toBe('read-only');
    el.quiet = null;
    expect(el.hasAttribute('quiet')).toBe(false);
  });

  it('reflects vsil-connect network and file properties', async () => {
    const front = fakeFront();
    const el = document.createElement('vsil-connect');
    el.network = 'ETH0';
    el.file = 'custom.yaml';
    scope(front).append(el);
    await settle();

    expect(el.network).toBe('ETH0');
    expect(el.file).toBe('custom.yaml');
    expect(el.getAttribute('network')).toBe('ETH0');
    expect(el.getAttribute('file')).toBe('custom.yaml');
    expect(el.dataset['network']).toBe('ETH0');

    el.file = '';
    await settle();
    expect(el.hasAttribute('file')).toBe(false);
    expect(el.file).toBe('');
  });

  it('reflects periodMs, step, min, max, label, on, off, and file properties on new and updated elements', async () => {
    const front = fakeFront();

    const slider = document.createElement('vsil-slider');
    slider.client = front;
    slider.variable = 'Engine.e.throttle';
    slider.periodMs = 50;
    slider.min = 0;
    slider.max = 100;
    slider.step = 0.5;
    slider.commitOn = 'input';
    document.body.append(slider);
    await settle();
    expect(slider.periodMs).toBe('50');
    expect(slider.min).toBe('0');
    expect(slider.max).toBe('100');
    expect(slider.step).toBe('0.5');
    expect(slider.commitOn).toBe('input');
    expect(slider.getAttribute('commit-on')).toBe('input');
    slider.periodMs = null;
    slider.step = 'any';
    slider.commitOn = null;
    expect(slider.hasAttribute('period-ms')).toBe(false);
    expect(slider.step).toBe('any');
    expect(slider.hasAttribute('commit-on')).toBe(false);
    expect(slider.commitOn).toBe('change');

    const num = document.createElement('vsil-number');
    num.client = front;
    num.variable = 'Engine.e.rpm';
    num.periodMs = 100;
    num.min = 0;
    num.max = 6000;
    num.step = 10;
    num.label = 'Set';
    document.body.append(num);
    await settle();
    expect([num.variable, num.periodMs, num.min, num.max, num.step, num.label]).toEqual([
      'Engine.e.rpm',
      '100',
      '0',
      '6000',
      '10',
      'Set',
    ]);
    expect(num.querySelector('button')!.textContent).toBe('Set');

    const sel = document.createElement('vsil-select');
    sel.client = front;
    sel.variable = 'Engine.e.mode';
    sel.periodMs = 200;
    document.body.append(sel);
    await settle();
    expect([sel.variable, sel.periodMs]).toEqual(['Engine.e.mode', '200']);

    const sw = document.createElement('vsil-switch');
    sw.client = front;
    sw.variable = 'Engine.e.enabled';
    sw.periodMs = 50;
    sw.on = 'ACTIVE';
    sw.off = 'IDLE';
    document.body.append(sw);
    await settle();
    expect([sw.variable, sw.periodMs, sw.on, sw.off]).toEqual([
      'Engine.e.enabled',
      '50',
      'ACTIVE',
      'IDLE',
    ]);

    const runControls = document.createElement('vsil-run-controls');
    runControls.file = 'alt.yaml';
    expect(runControls.file).toBe('alt.yaml');
    expect(runControls.getAttribute('file')).toBe('alt.yaml');
    runControls.file = null;
    expect(runControls.hasAttribute('file')).toBe(false);

    const variantSel = document.createElement('vsil-variant-select');
    variantSel.file = 'alt.yaml';
    expect(variantSel.file).toBe('alt.yaml');
    variantSel.file = '';
    expect(variantSel.hasAttribute('file')).toBe(false);

    const scenarioSel = document.createElement('vsil-scenario-select');
    scenarioSel.file = 'alt.yaml';
    expect(scenarioSel.file).toBe('alt.yaml');

    const caseSel = document.createElement('vsil-case-select');
    caseSel.file = 'alt.yaml';
    expect(caseSel.file).toBe('alt.yaml');

    const busGates = document.createElement('vsil-bus-gates');
    busGates.client = front;
    busGates.peer = 'Engine';
    busGates.network = 'CAN1';
    busGates.periodMs = 50;
    document.body.append(busGates);
    await settle();
    expect([busGates.peer, busGates.network, busGates.periodMs]).toEqual(['Engine', 'CAN1', '50']);
    expect([
      busGates.getAttribute('peer'),
      busGates.getAttribute('network'),
      busGates.getAttribute('period-ms'),
    ]).toEqual(['Engine', 'CAN1', '50']);
    busGates.peer = '';
    busGates.network = null;
    busGates.periodMs = null;
    expect(busGates.hasAttribute('peer')).toBe(false);
    expect(busGates.hasAttribute('network')).toBe(false);
    expect(busGates.hasAttribute('period-ms')).toBe(false);

    const peerControls = document.createElement('vsil-peer-controls');
    peerControls.client = front;
    peerControls.peer = 'Engine';
    peerControls.labelStart = 'Boot';
    peerControls.labelStop = 'Halt';
    peerControls.quiet = 'not-running';
    document.body.append(peerControls);
    await settle();
    expect([
      peerControls.peer,
      peerControls.labelStart,
      peerControls.labelStop,
      peerControls.quiet,
    ]).toEqual(['Engine', 'Boot', 'Halt', 'not-running']);
    const onPeerResult = (e: CustomEvent<PeerControlOutcome>) => {
      void e.detail.peer;
    };
    peerControls.addEventListener('vsil-peer-result', onPeerResult);
    peerControls.removeEventListener('vsil-peer-result', onPeerResult);
    peerControls.peer = '';
    peerControls.labelStart = null;
    peerControls.labelStop = null;
    peerControls.quiet = null;
    expect(peerControls.hasAttribute('peer')).toBe(false);
    expect(peerControls.hasAttribute('label-start')).toBe(false);
    expect(peerControls.hasAttribute('label-stop')).toBe(false);
    expect(peerControls.hasAttribute('quiet')).toBe(false);
  });
});
