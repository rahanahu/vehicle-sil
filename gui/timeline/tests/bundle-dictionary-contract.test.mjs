import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OUT, STYLES_OUT, buildStylesSource, buildTimelineEsm, bundle } from '../build.mjs';
import { OPTIONS, PARTS, PROPERTIES } from '../src/element.ts';
import { compareText } from '../src/format.ts';
import { chooseLanguage, pickLanguage, setLanguage, statusWord, text } from '../src/i18n.ts';
import { readoutText, writeWords } from '../src/layout.ts';
import { MESSAGES } from '../src/messages.ts';
import { readTimeline } from '../src/reader.ts';
import { REPO_ROOT, TIMELINE_DIR } from './support.mjs';

/**
 * Runs a plain script of gui/timeline (no DOM) as a page would load it, with a global of its own (in this realm,
 * so that the tests compare their arrays and objects): that global.
 */
function run(code) {
  const global = {};
  new Function('globalThis', code)(global);
  return global;
}

function listSrcFiles() {
  const dir = path.join(TIMELINE_DIR, 'src');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && f !== 'styles.ts')
    .sort()
    .map((f) => path.join(dir, f));
}

test('the one file is what the sources make, gives the same functions and CSS, and ESM has no module.exports', async () => {
  const iife = await bundle();
  assert.equal(fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n'), iife);
  assert.equal(fs.readFileSync(STYLES_OUT, 'utf8').replace(/\r\n/g, '\n'), buildStylesSource());
  const one = run(iife);
  assert.equal(typeof one.VehicleSilTimeline?.readTimeline, 'function');
  assert.equal(typeof one.VehicleSilTimeline?.readFaults, 'function');
  assert.equal(typeof one.VehicleSilTimeline?.buildModel, 'function');
  assert.equal(typeof one.VehicleSilTimeline?.isFaultActiveAt, 'function');
  assert.equal(typeof one.VehicleSilTimeline?.decodeJ1939Id, 'function');
  assert.deepEqual(Object.keys(one.VehicleSilTimelineMessages).sort(), ['en', 'ja']);
  assert.equal(one.VehicleSilTimelineStyles, undefined);
  // IIFE bundle has no module system: safe for <script src> and inline script tags.
  assert.doesNotMatch(iife, /\brequire\(|module\.exports|\bexport\s|^import\s/m);
  // Pure ESM bundle for @vehicle-sil/gui-client/timeline exports the named analysis APIs with no CommonJS branching.
  const esm = await buildTimelineEsm();
  assert.doesNotMatch(esm, /\brequire\(|module\.exports/);
  assert.match(esm, /\bexport\s*\{/);
  for (const name of [
    'readTimeline',
    'readFaults',
    'buildModel',
    'modelMetadata',
    'valueAt',
    'isFaultActiveAt',
    'decodeJ1939Id',
    'filterCanFrames',
    'filterEcuEvents',
    'diffTimelines',
    'earliestDivergenceMs',
    'TIMELINE_MESSAGES',
  ]) {
    assert.match(esm, new RegExp(`\\b${name}\\b`), `ESM bundle exports ${name}`);
  }
});

test('the scripts can be put inline in a page: no closing script tag, no comment opener', () => {
  const files = [...listSrcFiles(), path.join(TIMELINE_DIR, 'page.js'), OUT];
  for (const file of files) {
    const name = path.relative(REPO_ROOT, file);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /<\/script/i, name);
    assert.doesNotMatch(source, /<!--/, name);
  }
});

test('the colours: public --vst- properties read once with a default, never set, and the docs name them all', () => {
  const css = fs.readFileSync(path.join(TIMELINE_DIR, 'timeline.css'), 'utf8');
  // Each colour is read into its private name; the public name is never set, so that an ancestor can set it
  const read = [...css.matchAll(/^ {2}--_([\w-]+): var\(\s*--vst-([\w-]+),\s*light-dark\(/gm)];
  assert.ok(read.length >= 20, 'the colours are read');
  for (const [, own, pub] of read) assert.equal(own, pub);
  const names = read.map((m) => m[2]);
  assert.equal(
    [...css.matchAll(/--vst-[\w-]+/g)].length,
    names.length,
    'a --vst- name used elsewhere',
  );
  assert.doesNotMatch(css, /--vst-[\w-]+\s*:/, 'a --vst- property is set');
  // Every private colour used is one of them, and every one is used
  const used = new Set([...css.matchAll(/var\(--_([\w-]+)\)/g)].map((m) => m[1]));
  assert.deepEqual([...used].sort(), [...names].sort());
  // The tables of the docs name exactly these
  for (const docs of ['gui-custom-screen.md', path.join('ja', 'gui-custom-screen.md')]) {
    const docText = fs.readFileSync(path.join(REPO_ROOT, 'docs', docs), 'utf8');
    const rows = docText.split('\n').filter((line) => line.startsWith('| `--vst-'));
    const listed = rows.flatMap((row) => [...row.matchAll(/`--vst-([\w-]+)`/g)].map((m) => m[1]));
    assert.deepEqual(listed.sort(), [...names].sort(), docs);
  }
});

// --- the words of the page (src/messages.ts)

const M = MESSAGES;
const PAGE = fs.readFileSync(path.join(TIMELINE_DIR, 'timeline.html'), 'utf8');
const VIEWER_SOURCES = [
  ...listSrcFiles().filter((f) => path.basename(f) !== 'messages.ts'),
  path.join(TIMELINE_DIR, 'page.js'),
]
  .map((file) => fs.readFileSync(file, 'utf8'))
  .join('\n');
/**
 * Keys that the viewer makes from a prefix and a value of the file (t(`status.${...}`) and the like), and that
 * page.js makes from the keys of the element it says in its own words (pageLoad.).
 */
const MADE = ['status.', 'type.', 'word.', 'col.', 'pageLoad.'];

/** Arguments that answer every name with a marker, so that a text that forgets one shows "undefined". */
const ANY_ARGS = new Proxy({}, { get: (_, name) => (name === 'count' ? 2 : `<${String(name)}>`) });

test('the dictionary has the same keys in English and Japanese, each of the same kind', () => {
  assert.deepEqual(Object.keys(M).sort(), ['en', 'ja']);
  assert.deepEqual(Object.keys(M.ja).sort(), Object.keys(M.en).sort());
  for (const key of Object.keys(M.en)) {
    for (const lang of ['en', 'ja']) {
      const value = M[lang][key];
      assert.equal(typeof value, typeof M.en[key], `${lang} ${key}`);
      assert.equal(Array.isArray(value), Array.isArray(M.en[key]), `${lang} ${key}`);
      if (typeof value === 'function') {
        const rendered = value(ANY_ARGS);
        assert.equal(typeof rendered, 'string', `${lang} ${key}`);
        assert.doesNotMatch(rendered, /undefined|\[object/, `${lang} ${key}: ${rendered}`);
      } else if (Array.isArray(value)) {
        for (const part of value) {
          if (Array.isArray(part))
            assert.ok(['strong', 'em', 'code'].includes(part[0]), `${lang} ${key}`);
          else assert.equal(typeof part, 'string', `${lang} ${key}`);
        }
      } else {
        assert.equal(typeof value, 'string', `${lang} ${key}`);
      }
    }
    // A Japanese text that is the English one is a key not translated (a few words are the same in both).
    if (typeof M.en[key] === 'string' && /[a-z]{4,} [a-z]{2,}/i.test(M.en[key]))
      assert.notEqual(M.ja[key], M.en[key], `ja ${key} is the English text`);
  }
});

test('every key the page names is in the dictionary, and every key of the dictionary is used', () => {
  const named = new Set();
  for (const match of VIEWER_SOURCES.matchAll(/'([a-z][A-Za-z]*\.[A-Za-z_]+)'/g))
    named.add(match[1]);
  for (const match of PAGE.matchAll(/data-(?:text|label)="([^"]+)"/g)) named.add(match[1]);
  const keys = new Set(Object.keys(M.en));
  const missing = [...named].filter(
    (k) => !keys.has(k) && k.split('.')[0] !== 'node' && k.split('.')[0] !== 'peer',
  );
  assert.deepEqual(
    missing,
    [],
    'keys that src/, page.js or timeline.html name and src/messages.ts lacks',
  );
  for (const prefix of MADE) {
    assert.ok(
      VIEWER_SOURCES.includes(`\`${prefix}\${`),
      `src/ or page.js makes the keys ${prefix}...`,
    );
  }
  const unused = [...keys].filter((k) => !named.has(k) && !MADE.some((p) => k.startsWith(p)));
  assert.deepEqual(unused, [], 'keys of src/messages.ts that nothing uses');
});

test('timeline.html has no text of its own: all of it comes from the dictionary', () => {
  const body = PAGE.slice(PAGE.indexOf('<body'))
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<noscript>[\s\S]*?<\/noscript>/g, '') // shown without JavaScript, so in both languages
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '');
  assert.equal(body.trim(), '');
  assert.doesNotMatch(
    PAGE,
    /\s(?:title|aria-label|placeholder|alt)="/,
    'attributes with text: use data-label',
  );
});

test('the language is ?lang= when the page has it, else the browser one, else English', () => {
  assert.equal(pickLanguage('?lang=ja', ['en-US']), 'ja');
  assert.equal(pickLanguage('?src=x&lang=en', ['ja']), 'en');
  assert.equal(pickLanguage('?lang=fr', ['ja-JP', 'en']), 'ja');
  assert.equal(pickLanguage('', ['fr-FR', 'EN-gb']), 'en');
  assert.equal(pickLanguage('', ['fr']), 'en');
  assert.equal(pickLanguage(undefined, undefined), 'en');
});

test("a page's own texts come first, and a language it adds is one the element can be in", () => {
  const more = {
    en: { 'page.open': 'Load', 'page.titleOf': ({ name }) => `${name}!` },
    de: { 'page.open': 'Öffnen' },
  };
  assert.equal(text('en', 'page.open', {}, more), 'Load');
  assert.equal(text('en', 'page.titleOf', { name: 'a' }, more), 'a!');
  assert.equal(text('de', 'page.open', {}, more), 'Öffnen');
  // A key the added language lacks: the page's English, then the dictionary's English
  assert.equal(text('de', 'page.titleOf', { name: 'a' }, more), 'a!');
  assert.equal(text('de', 'page.whole', {}, more), 'Whole run');
  assert.equal(text('ja', 'page.open', {}, more), 'ファイルを開く');
  assert.equal(text('ja', 'no.such', {}, null), 'no.such');
  assert.equal(chooseLanguage(['de-AT', 'ja'], ['en', 'ja', 'de']), 'de');
  assert.equal(chooseLanguage(['pt-BR'], ['en', 'pt-BR']), 'pt-BR');
  assert.equal(chooseLanguage([null, '', 'fr'], ['en', 'ja']), 'en');
});

test('in Japanese, the words of a refused file, a failed write and the read-out are Japanese', () => {
  setLanguage('ja');
  try {
    assert.match(readTimeline('{', 'a.json').error, /^「a\.json」は JSON ではありません/);
    assert.match(readTimeline({}, null).error, /時間の軸のファイルではありません/);
    const at = { value: 3, state: 'not-applied', kept: { value: 1 } };
    assert.equal(
      readoutText('sent', at, { type: 'integer' }),
      '送った値 3（入らなかった。ECU の値は 1）',
    );
    const f = {
      at: 40,
      writes: [{ at: 40, applied: false, point: null, cause: true, pointDropped: false }],
    };
    const words = writeWords(f);
    assert.equal(words.heading, '40 ms の書き込み');
    assert.equal(words.cause(f.writes[0]), '送っていない: 失敗の原因');
    assert.equal(statusWord('passed'), '通った');
    assert.equal(statusWord('later'), 'later'); // a status the page does not know stays as the file writes it
    assert.equal(
      compareText([
        { op: 'ge', value: 1 },
        { op: 'le', value: 2 },
      ]),
      'ge 1 かつ le 2',
    );
  } finally {
    setLanguage('en');
  }
  assert.equal(writeWords({ at: 5, writes: [] }).heading, 'Writes for 5 ms');
});

test('the types (vehicle-sil-timeline.d.ts) name every option of the element, and nothing else', () => {
  const options = Object.values(OPTIONS).map(([prop]) => prop);
  const properties = Object.keys(PROPERTIES);
  assert.ok(options.length >= 10 && properties.length >= 5, 'OPTIONS and PROPERTIES are read');
  const types = fs.readFileSync(path.join(TIMELINE_DIR, 'vehicle-sil-timeline.d.ts'), 'utf8');
  const element = types.slice(
    types.indexOf('export interface VehicleSilTimelineElement'),
    types.indexOf('  addEventListener<'),
  );
  const typed = [...element.matchAll(/^ {2}(?:readonly |get )?(\w+)(?:\(\))?: /gm)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    typed.sort(),
    [
      ...options,
      ...properties,
      'loadedTimeline',
      'loadedCompareTimeline',
      'reload',
      'resetView',
      'zoomOut',
      'unpinCursor',
      'download',
    ].sort(),
  );
  assert.match(element, /^ {2}set compareSrc\(value: string \| null \| undefined\);/m);
  assert.match(element, /^ {2}set compareFileName\(value: string \| null \| undefined\);/m);
  // Additive methods and events are declared on VehicleSilTimelineElement / VehicleSilTimelineEventMap
  assert.match(types, /^ {2}jumpToFailure\(options\?: VehicleSilTimelineFocusOptions\): boolean;/m);
  assert.match(
    types,
    /^ {2}focusStep\(index: number, options\?: VehicleSilTimelineFocusOptions\): boolean;/m,
  );
  assert.match(types, /^ {2}pan\(fraction: number\): void;/m);
  assert.match(types, /^ {2}pinCursor\(atMs: number\): boolean;/m);
  assert.match(types, /^ {2}compareload: CustomEvent<VehicleSilTimelineCompareLoadDetail>;/m);
  assert.match(types, /^ {2}compareerror: CustomEvent<VehicleSilTimelineErrorDetail>;/m);
  assert.match(types, /^ {2}variablehide: CustomEvent<\{ variable: string \}>;/m);
  assert.match(types, /^ {2}opencan: CustomEvent<VehicleSilTimelineOpenCanDetail>;/m);
  // HTML attributes and JS properties declare boolean-attr compact and lang.
  const attrsBlock = types.slice(
    types.indexOf('export interface VehicleSilTimelineAttributes'),
    types.indexOf('export interface VehicleSilTimelineProperties'),
  );
  assert.match(attrsBlock, /^ {2}compact\?: true \| '';/m);
  assert.match(attrsBlock, /^ {2}lang\?: 'en' \| 'ja' \| \(string & \{\}\);/m);
  const propsBlock = types.slice(
    types.indexOf('export interface VehicleSilTimelineProperties'),
    types.indexOf('export interface VehicleSilTimelineContract'),
  );
  assert.match(propsBlock, /^ {2}compact\?: boolean;/m);
  assert.match(propsBlock, /^ {2}lang\?: 'en' \| 'ja' \| \(string & \{\}\);/m);
  // The parts of hide: the type, the element's check and the CSS name the same words
  const union = /export type VehicleSilTimelinePart =([^;]+);/.exec(types)[1];
  const parts = [...union.matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const css = fs.readFileSync(path.join(TIMELINE_DIR, 'timeline.css'), 'utf8');
  assert.deepEqual(
    [...css.matchAll(/\[hide~='(\w+)'\]/g)].map((m) => m[1]).sort(),
    [...parts].sort(),
  );
  assert.deepEqual([...PARTS], parts);
});

test(':host([hidden]) forces display: none !important in CSS and built bundles', async () => {
  const css = fs.readFileSync(path.join(TIMELINE_DIR, 'timeline.css'), 'utf8');
  assert.match(
    css,
    /:host\s*\{[\s\S]*?\}\s*:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/,
  );
  assert.doesNotMatch(css, /:host\(\[hidden\]\)\s*\{\s*display:\s*none;\s*\}/);
  const styles = fs.readFileSync(STYLES_OUT, 'utf8');
  assert.match(styles, /:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/);
  const iife = await bundle();
  assert.match(iife, /:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/);
  const esm = await buildTimelineEsm();
  assert.match(esm, /:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/);
});
