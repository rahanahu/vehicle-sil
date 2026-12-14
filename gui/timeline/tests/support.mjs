import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTimelineElementClass } from '../src/element.ts';
import { buildModel } from '../src/model.ts';
import { readTimeline } from '../src/reader.ts';

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const TIMELINE_DIR = path.resolve(TESTS_DIR, '..');
export const REPO_ROOT = path.resolve(TIMELINE_DIR, '..', '..');
export const REFERENCES = path.join(REPO_ROOT, 'tests', 'launch', 'timeline');
export const FIXTURES = path.join(TESTS_DIR, 'fixtures');

export function reference(name) {
  return JSON.parse(fs.readFileSync(path.join(REFERENCES, `${name}.timeline.json`), 'utf8'));
}

export function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.timeline.json`), 'utf8'));
}

export function model(data) {
  const read = readTimeline(data);
  assert.equal(read.error, undefined, read.error);
  return buildModel(read.timeline);
}

export const series = (t, v, extra) => ({
  source: 'written',
  t,
  v,
  base: null,
  notAppliedFrom: null,
  ...extra,
});

export function findNodes(root, pred, out = []) {
  for (const ch of root.children || []) {
    if (pred(ch)) out.push(ch);
    findNodes(ch, pred, out);
  }
  return out;
}

/** A watched real output variable `<Participant>.<name>`; `extra` overrides or adds fields. */
export const makeVariable = (name, extra) => ({
  name,
  participant: name.split('.')[0],
  type: 'real',
  causality: 'output',
  items: [],
  ecu_step_ms: 10,
  written: false,
  watched: true,
  ...extra,
});

/** Builds a minimal valid format-2 timeline object for dynamic-band and DOM tests. */
export function makeDynamicTimeline(overrides) {
  return {
    vehicle_sil_timeline: 2,
    vehicle_sil: '0.6.0',
    file: 'simulation.yaml',
    variant: null,
    params: [],
    time_step_ms: 10,
    scenario: {
      file: 'scenarios/tracking.yaml',
      name: 'dynamic tracking',
      status: 'passed',
      over_at_ms: 100,
      end_ms: null,
    },
    recorded_to_ms: 100,
    variables: [
      makeVariable('Engine.speed', { unit: 'rpm', min: 0, max: 6000 }),
      makeVariable('Dashboard.speed', { unit: 'rpm', min: 0, max: 6000 }),
    ],
    steps: [],
    series: [],
    lines: [],
    findings: [],
    limits: { points_per_series: 10000, points_total: 100000, dropped: [] },
    ...overrides,
  };
}

/** A scenario step; `extra` sets the fields a test cares about (status, watch, failed, ...). */
export const makeStep = (extra) => ({
  code: null,
  message: null,
  lines: [],
  watch: null,
  failed: null,
  ...extra,
});

export function makeSeries(variable, source, points, extra) {
  return {
    variable,
    source,
    encoding: source === 'sampled' ? 'changes' : 'all',
    samples: source === 'sampled' ? points.length : null,
    first_ms: source === 'sampled' && points.length ? points[0][0] : null,
    last_ms: source === 'sampled' && points.length ? points[points.length - 1][0] : null,
    not_applied_from: null,
    columns: ['at_ms', 'value'],
    points,
    ...extra,
  };
}

/** Resolves after pending microtasks (promise continuations) have run. */
export const flush = () => new Promise((r) => Promise.resolve().then(r));

/** Creates a mock timeline element, gives it `data`, connects it and lets the first render settle. */
export async function mount(Element, data) {
  const el = new Element();
  el.data = data;
  el.connectedCallback();
  await flush();
  return el;
}

/**
 * Makes `setAttribute`/`removeAttribute` on a mock element call `attributeChangedCallback` synchronously for
 * observed attributes, as custom elements do. Returns the recorded callback calls.
 */
export function wireObservedAttributes(el, observed) {
  const observedSet = new Set(observed);
  const calls = [];
  const origSet = el.setAttribute.bind(el);
  const origRemove = el.removeAttribute.bind(el);
  const origCallback = el.attributeChangedCallback.bind(el);
  el.attributeChangedCallback = (name, before, after) => {
    calls.push([name, before, after]);
    assert.ok(calls.length < 50, `attributeChangedCallback loop detected on ${name}`);
    return origCallback(name, before, after);
  };
  el.setAttribute = (name, value) => {
    const before = el.getAttribute(name);
    const next = String(value);
    origSet(name, next);
    if (observedSet.has(name)) el.attributeChangedCallback(name, before, next);
  };
  el.removeAttribute = (name) => {
    const had = el.hasAttribute(name);
    const before = el.getAttribute(name);
    origRemove(name);
    if (had && observedSet.has(name)) el.attributeChangedCallback(name, before, null);
  };
  return calls;
}

export function makeBaseDoc(overrides = {}) {
  return makeDynamicTimeline({
    vehicle_sil_timeline: 3,
    recorded_to_ms: 100,
    scenario: {
      file: 'scenarios/check.yaml',
      name: 'compare check',
      status: 'passed',
      over_at_ms: 100,
      end_ms: 100,
    },
    variables: [
      makeVariable('Engine.throttle', {
        causality: 'input',
        unit: '%',
        min: 0,
        max: 100,
        written: true,
      }),
      makeVariable('Engine.flag', {
        type: 'bool',
        causality: 'input',
        min: null,
        max: null,
        written: true,
      }),
    ],
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 50],
        [80, 60],
      ]),
      makeSeries(
        'Engine.throttle',
        'sampled',
        [
          [0, 10],
          [40, 48],
          [80, 58],
        ],
        { last_ms: 100 },
      ),
      makeSeries('Engine.flag', 'written', [
        [0, false],
        [50, true],
      ]),
      makeSeries(
        'Engine.flag',
        'sampled',
        [
          [0, false],
          [50, true],
        ],
        { last_ms: 100 },
      ),
    ],
    ...overrides,
  });
}

/**
 * Installs a lightweight in-process mock DOM on globalThis, defines `VehicleSilTimelineElement` directly
 * from `../src/element.ts`, runs `fn({ Element })`, and restores all globals in `finally`.
 */
export async function withMockDom(fn) {
  class MockNode {
    constructor(tag, ns = null) {
      this.tagName = tag;
      this.namespaceURI = ns;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this._text = '';
      this.className = '';
      this.clientWidth = 800;
      this.parentElement = null;
      this.style = {
        _props: new Map(),
        setProperty(k, v) {
          this._props.set(k, String(v));
        },
        getPropertyValue(k) {
          return this._props.get(k) ?? '';
        },
        removeProperty(k) {
          const prev = this._props.get(k) ?? '';
          this._props.delete(k);
          return prev;
        },
      };
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set((this.className || '').split(/\s+/).filter(Boolean));
          if (force === undefined) {
            if (set.has(cls)) set.delete(cls);
            else set.add(cls);
          } else if (force) set.add(cls);
          else set.delete(cls);
          this.className = [...set].join(' ');
        },
      };
    }
    get hidden() {
      return this.hasAttribute('hidden');
    }
    set hidden(v) {
      if (v) this.setAttribute('hidden', '');
      else this.removeAttribute('hidden');
    }
    get id() {
      return this.attrs.id || '';
    }
    set id(v) {
      this.attrs.id = v;
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v);
    }
    set innerHTML(_v) {
      throw new Error('innerHTML must never be used');
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v);
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    toggleAttribute(k, force) {
      const has = this.hasAttribute(k);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.setAttribute(k, '');
      else this.removeAttribute(k);
      return next;
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const tnode = new MockNode('#text');
          tnode._text = n;
          this.children.push(tnode);
        } else if (n) {
          n.parentElement = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    addEventListener(type, fnListener) {
      if (!this._listeners) this._listeners = new Map();
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      list.push(fnListener);
    }
    dispatchEvent(ev) {
      const list = this._listeners?.get(ev.type) ?? [];
      for (const fnListener of list) fnListener.call(this, ev);
      return true;
    }
    click() {
      this._clicked = (this._clicked ?? 0) + 1;
      this.dispatchEvent({ type: 'click', target: this });
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    getElementById(id) {
      return findNodes(this, (n) => n.attrs.id === id)[0] || null;
    }
    matches(sel) {
      const tagAttr = /^([a-z0-9-]+)(\[.+\])$/i.exec(sel);
      if (tagAttr) {
        return this.tagName === tagAttr[1] && this.matches(tagAttr[2]);
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        const c = this.className || this.attrs.class || '';
        return c.split(/\s+/).includes(cls);
      }
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const inner = sel.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq >= 0) {
          const attr = inner.slice(0, eq);
          const val = inner.slice(eq + 1).replace(/^['"]|['"]$/g, '');
          return this.attrs[attr] === val;
        }
        return Object.prototype.hasOwnProperty.call(this.attrs, inner);
      }
      return this.tagName === sel;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (typeof cur.matches === 'function' && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getBoundingClientRect() {
      return {
        left: 0,
        top: 0,
        right: this.clientWidth || 800,
        bottom: 200,
        width: this.clientWidth || 800,
        height: 200,
      };
    }
    querySelectorAll(sel) {
      return findNodes(this, (n) => n.matches(sel));
    }
  }
  class MockHTMLElement extends MockNode {
    constructor() {
      super('vehicle-sil-timeline');
      this.isConnected = true;
      this._shadow = new MockNode('#shadow');
    }
    attachShadow() {
      return this._shadow;
    }
  }
  const registry = new Map();
  const mockDocument = {
    body: new MockNode('body'),
    createElement: (tag) => new MockNode(tag),
    createElementNS: (ns, tag) => new MockNode(tag, ns),
    createTextNode: (tVal) => {
      const n = new MockNode('#text');
      n._text = String(tVal);
      return n;
    },
  };
  const overrides = {
    HTMLElement: MockHTMLElement,
    document: mockDocument,
    navigator: { languages: ['en'], language: 'en' },
    customElements: {
      get: (name) => registry.get(name),
      define: (name, cls) => registry.set(name, cls),
    },
    CustomEvent: class MockCustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
        this.bubbles = Boolean(init?.bubbles);
        this.cancelable = Boolean(init?.cancelable);
        this.defaultPrevented = false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
    },
    ResizeObserver: class MockResizeObserver {
      observe() {}
      disconnect() {}
    },
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  try {
    const Element = createTimelineElementClass(MockHTMLElement);
    return await fn({ Element });
  } finally {
    for (const [key, desc] of saved) {
      if (desc === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, desc);
    }
  }
}
