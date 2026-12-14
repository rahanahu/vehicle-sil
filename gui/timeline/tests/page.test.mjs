// page.js (timeline.html glue) run against one shared fake page: ?src= / ?at= / ?compare= handling,
// the same-origin auth-token channel, and the opencan -> ../can navigation guard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { URLSearchParams } from 'node:url';
import { diffTimelines, earliestDivergenceMs } from '../src/diff.ts';
import { pickLanguage, text } from '../src/i18n.ts';
import { LANGUAGES, MESSAGES } from '../src/messages.ts';
import { TIMELINE_DIR, makeBaseDoc, makeSeries } from './support.mjs';

const PAGE_CODE = fs.readFileSync(path.join(TIMELINE_DIR, 'page.js'), 'utf8');
const ORIGIN = 'http://127.0.0.1:8765';
const tick = () => new Promise((r) => globalThis.setTimeout(r, 0));
const TOKEN_KEY = 'vehicle-sil-gui-token';
const enc = encodeURIComponent;
const apiSrc = (id) => `?src=${enc(`/api/timeline/${id}`)}`;

/** A BroadcastChannel stand-in; `state` records constructions, posts and close(). */
function mockChannel({ token = null } = {}) {
  const state = { constructed: 0, posted: [], closed: false };
  class Channel {
    constructor(name) {
      assert.equal(name, 'vehicle-sil-gui-auth');
      state.constructed += 1;
      this.handlers = [];
    }
    addEventListener(type, fn) {
      if (type === 'message') this.handlers.push(fn);
    }
    postMessage(msg) {
      state.posted.push(msg);
      if (!token || msg.type !== 'need-token') return;
      globalThis.queueMicrotask(() => {
        // A reply for another nonce is ignored; the matching one is taken.
        for (const nonce of ['wrong-nonce', msg.nonce]) {
          for (const fn of this.handlers) fn({ data: { type: 'token', nonce, token } });
        }
      });
    }
    close() {
      state.closed = true;
    }
  }
  return { Channel, state };
}

/** Runs page.js in a fake window/document/location; `fire` delivers an event to <vehicle-sil-timeline>. */
function runPage({
  search,
  location = {},
  token = null,
  embeddedData = '',
  lang = 'en',
  channel = null,
}) {
  const navigated = [];
  const listeners = new Map();
  const attrs = new Map();
  const stored = new Map(token ? [[TOKEN_KEY, token]] : []);
  const makeEl = (id, { dataset = {}, content = '' } = {}) => {
    const clicks = [];
    return {
      id,
      hidden: id === 'clear-compare',
      textContent: content,
      value: '',
      dataset,
      classList: { add() {}, remove() {} },
      addEventListener: (type, fn) => type === 'click' && clicks.push(fn),
      replaceChildren() {},
      click: () => clicks.forEach((fn) => fn({})),
      setAttribute: (k, v) => attrs.set(`${id}:${k}`, v),
    };
  };
  const openCompareEl = makeEl('open-compare', {
    dataset: { text: 'page.openCompare', label: 'page.openCompareLabel' },
  });
  const byId = new Map(
    ['load', 'page-error', 'open', 'clear-compare', 'file', 'compare-file'].map((id) => [
      id,
      makeEl(id),
    ]),
  );
  byId.set('open-compare', openCompareEl);
  byId.set('timeline-data', makeEl('timeline-data', { content: embeddedData }));
  const timeline = {
    lang: '',
    messages: null,
    token: null,
    src: '',
    compareSrc: '',
    data: null,
    compareData: null,
    fileName: '',
    compareFileName: '',
    divergenceAt: null,
    loadedTimeline: null,
    loadedCompareTimeline: null,
    pinned: [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    pinCursor(atMs) {
      timeline.pinned.push(atMs);
      return true;
    },
  };
  const win = {
    VehicleSilTimeline: {
      MESSAGES,
      LANGUAGES,
      pickLanguage,
      text,
      diffTimelines,
      earliestDivergenceMs,
    },
    sessionStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    crypto: { randomUUID: () => 'nonce-uuid-1' },
    addEventListener() {},
  };
  if (channel) win.BroadcastChannel = channel.Channel;
  const doc = {
    documentElement: { lang: '' },
    title: '',
    body: { textContent: '', classList: { add() {}, remove() {} } },
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (sel) => (sel === 'vehicle-sil-timeline' ? timeline : null),
    querySelectorAll: (sel) => (sel === '[data-label]' ? [openCompareEl] : []),
    createElement: () => ({ textContent: '' }),
    addEventListener() {},
  };
  const loc = {
    href: `${ORIGIN}/timeline/timeline.html${search}`,
    origin: ORIGIN,
    protocol: 'http:',
    search,
    hash: '',
    pathname: '/timeline/timeline.html',
    assign: (url) => navigated.push(url),
    ...location,
  };
  new Function(
    'window',
    'document',
    'location',
    'customElements',
    'history',
    'navigator',
    'URLSearchParams',
    PAGE_CODE,
  )(
    win,
    doc,
    loc,
    { get: () => true },
    { state: null, replaceState() {} },
    { languages: [lang], language: lang },
    URLSearchParams,
  );
  const fire = (type, detail) => {
    for (const fn of listeners.get(type) ?? []) fn({ detail });
  };
  return { timeline, byId, navigated, attrs, stored, fire };
}

test('page.js ?at=<ms> deep link pins cursor once on first load and ignores invalid values', () => {
  const load = { scenario: 'test', manual: false };
  const valid = runPage({ search: `${apiSrc('run1')}&at=125.5` });
  assert.equal(valid.timeline.src, '/api/timeline/run1');
  assert.deepEqual(valid.timeline.pinned, []);
  valid.fire('load', load);
  valid.fire('load', load);
  assert.deepEqual(valid.timeline.pinned, [125.5]);

  const zero = runPage({ search: `${apiSrc('run1')}&at=0` });
  zero.fire('load', load);
  assert.deepEqual(zero.timeline.pinned, [0]);

  for (const at of [undefined, '', '%20%20', '-10', 'NaN', 'Infinity', 'abc']) {
    const run = runPage({ search: apiSrc('run1') + (at === undefined ? '' : `&at=${at}`) });
    run.fire('load', load);
    assert.deepEqual(run.timeline.pinned, [], `expected no pinCursor for at=${at}`);
  }
});

test('page.js requests auth token over same-origin BroadcastChannel when sessionStorage is empty', async () => {
  const channel = mockChannel({ token: 'bc-secret' });
  const run = runPage({ search: apiSrc('run2'), channel });
  await tick();
  assert.deepEqual(channel.state.posted, [{ type: 'need-token', nonce: 'nonce-uuid-1' }]);
  assert.equal(channel.state.closed, true);
  assert.equal(run.stored.get(TOKEN_KEY), 'bc-secret');
  assert.equal(run.timeline.token, 'bc-secret');
  assert.equal(run.timeline.src, '/api/timeline/run2');
});

test('page.js loads static non-/api/ ?src= synchronously without waiting on BroadcastChannel', () => {
  const channel = mockChannel();
  const search = '?src=tests%2Ffixtures%2Fdropped_ramp.timeline.json';
  const run = runPage({ search, channel, location: { pathname: '/timeline.html' } });
  assert.equal(channel.state.constructed, 0);
  assert.equal(run.timeline.src, 'tests/fixtures/dropped_ramp.timeline.json');
  assert.equal(run.timeline.token, null);
});

test('page.js handles opencan: navigates to ../can?timeline=api/timeline/<id>&at=<ms> for safe same-origin src and rejects unsafe URLs', () => {
  const open = (opts, detail = { atMs: 100, fault: { index: 0 } }) => {
    const run = runPage({ token: 'tok', ...opts });
    run.fire('opencan', detail);
    return run.navigated;
  };
  assert.deepEqual(open({ search: apiSrc('run-42_a.1') }, { atMs: 250.5, fault: { index: 0 } }), [
    '../can?timeline=api/timeline/run-42_a.1&at=250.5',
  ]);
  assert.deepEqual(
    open(
      { search: `?src=${enc(`${ORIGIN}/api/timeline/run7`)}` },
      { atMs: 0, fault: { index: 0 } },
    ),
    ['../can?timeline=api/timeline/run7&at=0'],
  );

  // External origins, protocol-relative URLs, traversal, query/hash, non-API paths, other schemes.
  for (const badSrc of [
    'https://evil.example/api/timeline/run1',
    'http://127.0.0.1:9999/api/timeline/run1',
    '//evil.example/api/timeline/run1',
    '../api/timeline/run1',
    '/api/timeline/../session',
    '/api/timeline/foo..bar',
    '/api/timeline/run1/extra',
    '/api/timeline/run1?token=leak',
    '/api/timeline/run1#frag',
    '/static/run1.timeline.json',
    'javascript:alert(1)',
    'data:application/json,{}',
  ]) {
    assert.deepEqual(
      open({ search: `?src=${enc(badSrc)}` }),
      [],
      `must reject unsafe src: ${badSrc}`,
    );
  }
  const search = apiSrc('run1');
  const file = { href: 'file:///tmp/timeline.html', origin: 'null', protocol: 'file:' };
  assert.deepEqual(open({ search, location: file }), []);
  assert.deepEqual(open({ search, embeddedData: '{"vehicle_sil_timeline":2}' }), []);
  for (const atMs of [-1, Number.NaN]) {
    assert.deepEqual(open({ search }, { atMs, fault: { index: 0 } }), []);
  }
});

test('page.js supports ?compare=, BroadcastChannel token for compare, auto divergenceAt, opencan compare propagation, and [data-label]', async () => {
  // 1. Static src + /api/ compare asks the channel for a token and translates [data-label].
  const channel = mockChannel({ token: 'tok-from-channel' });
  const p1 = runPage({
    search: '?src=static.json&compare=%2Fapi%2Ftimeline%2Fbase1&lang=ja',
    lang: 'ja',
    channel,
  });
  await tick();
  assert.equal(channel.state.posted.length, 1);
  assert.equal(p1.timeline.token, 'tok-from-channel');
  assert.equal(p1.timeline.src, 'static.json');
  assert.equal(p1.timeline.compareSrc, '/api/timeline/base1');
  assert.equal(p1.attrs.get('open-compare:aria-label'), MESSAGES.ja['page.openCompareLabel']);
  // Keep #open-compare accessible name disjoint from #open so button name locators stay unambiguous.
  for (const l of LANGUAGES) {
    assert.equal(
      String(MESSAGES[l]['page.openCompareLabel']).includes(String(MESSAGES[l]['page.open'])),
      false,
      `page.openCompareLabel (${l}) must not contain page.open`,
    );
  }

  // 2. Auto-computes divergenceAt once both loadedTimeline and loadedCompareTimeline are ready.
  const beforeDoc = makeBaseDoc();
  const afterDoc = makeBaseDoc({
    series: [
      makeSeries('Engine.throttle', 'written', [
        [0, 10],
        [40, 95],
        [80, 60],
      ]),
      ...beforeDoc.series.slice(1),
    ],
  });
  p1.timeline.loadedTimeline = afterDoc;
  p1.fire('load', { scenario: 'compare check', manual: false });
  assert.equal(p1.timeline.divergenceAt, null);
  p1.timeline.loadedCompareTimeline = beforeDoc;
  p1.fire('compareload', { file: 'base1' });
  assert.equal(p1.timeline.divergenceAt, 40);

  // 3. opencan propagates a safe compare path (/api/timeline/<id> or api/timeline/<id>), drops an unsafe one.
  const after = enc('/api/timeline/after1');
  const p2 = runPage({
    search: `?src=${after}&compare=${enc('/api/timeline/before1')}`,
    token: 'tok',
  });
  p2.fire('opencan', { atMs: 40, fault: { index: 0 } });
  assert.deepEqual(p2.navigated, [
    '../can?timeline=api/timeline/after1&compare=api/timeline/before1&at=40',
  ]);

  // Clicking #clear-compare removes compareSrc so a later opencan does not revive the initial ?compare=.
  p2.fire('compareload', { file: 'before1' });
  const clear = p2.byId.get('clear-compare');
  assert.equal(clear.hidden, false);
  clear.click();
  assert.equal(clear.hidden, true);
  assert.equal(p2.timeline.compareSrc, '');
  p2.fire('opencan', { atMs: 55, fault: { index: 0 } });
  assert.deepEqual(p2.navigated.at(-1), '../can?timeline=api/timeline/after1&at=55');

  const navigate = (compare, atMs) => {
    const run = runPage({ search: `?src=${after}&compare=${enc(compare)}`, token: 'tok' });
    run.fire('opencan', { atMs, fault: { index: 0 } });
    return run.navigated;
  };
  assert.deepEqual(navigate('api/timeline/before2', 12.5), [
    '../can?timeline=api/timeline/after1&compare=api/timeline/before2&at=12.5',
  ]);
  assert.deepEqual(navigate('https://evil.example/api/timeline/b', 12.5), [
    '../can?timeline=api/timeline/after1&at=12.5',
  ]);
});
