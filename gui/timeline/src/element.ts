import { createContext, effectiveDomain } from './context.ts';
import type { TimelineContext, TimelineHost } from './context.ts';
import {
  attachControls,
  downloadJsonImpl,
  focusStepImpl,
  hideFaultTooltip,
  hideStepTooltip,
  jumpToFailureImpl,
  pinCursorImpl,
  renderChart,
  setView,
  showStep,
  stepOf,
  updateCursor,
} from './controls.ts';
import { fill, h } from './dom.ts';
import { chooseLanguage, text } from './i18n.ts';
import { panView } from './layout.ts';
import {
  clear,
  clearCompare,
  fromCompareSrc,
  fromSrc,
  load,
  loadCompare,
  showCompareError,
  showError,
  stopCompareLoad,
  stopLoad,
} from './loader.ts';
import { LANGUAGES } from './messages.ts';
import { TIMELINE_STYLES } from './styles.ts';
import { renderHeader } from './summary-tables.ts';
import { isNum, isObject, parseList, parseNumber, parseVarList } from './types.ts';
import type {
  TimelineDocument,
  VehicleSilTimelineElement as VehicleSilTimelineElementContract,
  VehicleSilTimelineFocusOptions,
  VehicleSilTimelineMessages,
  VehicleSilTimelinePart,
} from '../vehicle-sil-timeline.d.ts';

/**
 * The simple options: attribute -> [property, kind, what a change redraws]. A string or boolean option is kept
 * in its attribute (the property sets it); a number or a list is kept as the property (the attribute sets it).
 */
export const OPTIONS: Record<
  string,
  readonly [string, 'string' | 'number' | 'list' | 'boolean', string]
> = {
  src: ['src', 'string', 'source'],
  'file-name': ['fileName', 'string', 'name'],
  'compare-src': ['compareSrc', 'string', 'compare-source'],
  'compare-file-name': ['compareFileName', 'string', 'compare-name'],
  cursor: ['cursor', 'number', 'cursor'],
  step: ['step', 'number', 'step'],
  from: ['from', 'number', 'from'],
  to: ['to', 'number', 'to'],
  'divergence-at': ['divergenceAt', 'number', 'divergence'],
  variables: ['variables', 'list', 'chart'],
  hide: ['hide', 'string', 'none'],
  compact: ['compact', 'boolean', 'chart'],
  theme: ['theme', 'string', 'none'],
};

/** The words of hide and the values of theme that timeline.css reads. */
export const PARTS: readonly VehicleSilTimelinePart[] = [
  'header',
  'summary',
  'toolbar',
  'help',
  'steps',
  'events',
  'can',
  'faults',
  'readout',
  'legend',
  'tables',
];

export const THEMES = ['light', 'dark', 'auto'] as const;

/** The options that are properties only (objects, and the token, which has no place in the page's markup). */
export const PROPERTIES: Record<string, string> = {
  data: 'source',
  compareData: 'compare-source',
  token: 'source',
  headers: 'source',
  labels: 'chart',
  messages: 'language',
};

/** The shadow root's contents. Texts come from messages.ts (data-text, data-label) whenever the language changes. */
export function skeleton(): HTMLElement[] {
  return [
    h(
      'header',
      { id: 'head' },
      h(
        'div',
        {},
        h('h2', { id: 'title', 'data-text': 'page.title' }),
        h('div', { id: 'facts', class: 'small' }),
      ),
      h('slot', { name: 'actions' }),
    ),
    h('div', { id: 'error', role: 'alert', hidden: true }),
    h(
      'section',
      { id: 'view', hidden: true },
      h('div', { id: 'summary' }),
      h(
        'div',
        { id: 'toolbar', class: 'toolbar small' },
        h('span', { id: 'range', class: 'muted' }),
        h('button', { id: 'show-failure', type: 'button', 'data-text': 'page.showFailure' }),
        h('button', {
          id: 'show-divergence',
          type: 'button',
          'data-text': 'page.showDivergence',
          hidden: true,
        }),
        h('button', { id: 'show-all', type: 'button', 'data-text': 'page.whole' }),
        h('button', { id: 'zoom-out', type: 'button', 'data-text': 'page.zoomOut' }),
        h('button', {
          id: 'pan-left',
          type: 'button',
          'data-label': 'page.panLeft',
          text: '◀',
        }),
        h('button', {
          id: 'pan-right',
          type: 'button',
          'data-label': 'page.panRight',
          text: '▶',
        }),
        h('button', {
          id: 'unpin-cursor',
          type: 'button',
          'data-text': 'page.unpinCursor',
          hidden: true,
        }),
        h('button', {
          id: 'clear-ref',
          type: 'button',
          'data-text': 'page.clearRef',
          hidden: true,
        }),
        h('button', {
          id: 'download-json',
          type: 'button',
          'data-text': 'page.download',
        }),
        h('span', { id: 'participants', class: 'toolbar' }),
      ),
      h('p', { id: 'help', class: 'muted small', 'data-text': 'page.help' }),
      h('div', { id: 'hidden-vars', hidden: true }),
      h('div', { id: 'compare-error', class: 'compare-error small', role: 'alert', hidden: true }),
      h('p', { id: 'chart-note', class: 'note small', role: 'status', hidden: true }),
      h('p', { id: 'compare-note', class: 'note small', role: 'status', hidden: true }),
      h('div', { id: 'chart', tabindex: '0', 'data-label': 'page.chartLabel' }),
      h('section', {
        id: 'step-details',
        class: 'small',
        'data-label': 'step.details',
        tabindex: '0',
        hidden: true,
      }),
      h('p', { id: 'chart-hint', 'data-text': 'page.hint' }),
      h('section', { id: 'faults-drawer', hidden: true }),
      h('section', { id: 'ecu-events', hidden: true }),
      h('section', { id: 'can-frames', hidden: true }),
      h('div', { id: 'tables' }),
    ),
  ];
}

export function translate(c: TimelineContext): void {
  for (const el of c.root.querySelectorAll('[data-text]')) {
    const key = (el as HTMLElement).dataset['text'];
    if (key) fill(el, c.tRaw(key));
  }
  for (const el of c.root.querySelectorAll('[data-label]')) {
    const key = (el as HTMLElement).dataset['label'];
    if (key) el.setAttribute('aria-label', c.t(key));
  }
  if (!c.state.model) {
    const titleEl = c.$('title');
    if (titleEl) titleEl.textContent = c.t('page.title');
  }
}

/** The style sheet of every element (timeline.css), made once. */
let sheet: CSSStyleSheet | null = null;

export function adoptStyles(shadow: ShadowRoot): void {
  if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function') {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(TIMELINE_STYLES);
    }
    shadow.adoptedStyleSheets = [sheet];
  } else {
    shadow.append(h('style', { text: TIMELINE_STYLES }));
  }
}

/**
 * Says once in the browser's console, for each element and value, that a value of an option cannot be used: it
 * is not an error of the file (the event error), but a mistake that the screen's author should see.
 */
export function warn(c: TimelineContext, key: string, args: Record<string, unknown>): void {
  const said = `${key} ${JSON.stringify(args)}`;
  if (c.warned.has(said)) return;
  c.warned.add(said);
  console.warn(text(c.language, key, args, c.options.messages));
}

/** Checks a value given to an option (an attribute or a property), and warns about one it cannot use. */
export function check(c: TimelineContext, property: string, value: unknown): void {
  if (['cursor', 'step', 'from', 'to', 'divergenceAt'].includes(property)) {
    if (value !== null && value !== undefined && value !== '' && parseNumber(value) === null)
      warn(c, 'warn.number', { name: property, value: String(value) });
    const { from, to } = c.options;
    if ((property === 'from' || property === 'to') && isNum(from) && isNum(to) && from >= to)
      warn(c, 'warn.range', { from, to });
  } else if (property === 'hide') {
    for (const word of parseList(value) ?? [])
      if (!(PARTS as readonly string[]).includes(word))
        warn(c, 'warn.hide', { value: word, known: PARTS.join(', ') });
  } else if (property === 'theme') {
    if (
      value !== null &&
      value !== undefined &&
      !(THEMES as readonly string[]).includes(String(value))
    )
      warn(c, 'warn.theme', { value: String(value) });
  }
}

export type TimelineElementContract = Omit<
  VehicleSilTimelineElementContract,
  'addEventListener' | 'removeEventListener'
>;

export type TimelineElementConstructor = {
  new (): VehicleSilTimelineElementContract;
  readonly observedAttributes: string[];
};

/**
 * Defines `VehicleSilTimelineElement` against a given `HTMLElement` base class.
 * Constructing the class inside a factory keeps this module safe to import in no-DOM Node environments.
 */
export function createTimelineElementClass(
  Base: typeof HTMLElement = globalThis.HTMLElement,
): TimelineElementConstructor {
  class VehicleSilTimelineElement extends Base implements TimelineElementContract {
    static get observedAttributes(): string[] {
      return [...Object.keys(OPTIONS), 'lang'];
    }

    /** Per-instance state for this element; not part of the public API. */
    #c: TimelineContext;

    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      const c = createContext(this as unknown as TimelineHost, root);
      this.#c = c;
      adoptStyles(c.root);
      c.root.append(...skeleton());
      attachControls(c);
    }

    connectedCallback(): void {
      // A property set before this script defined the element hides the class's accessor: set it again.
      const self = this as unknown as Record<string, unknown>;
      for (const name of [...Object.values(OPTIONS).map(([p]) => p), ...Object.keys(PROPERTIES)]) {
        if (Object.prototype.hasOwnProperty.call(this, name)) {
          const value = self[name];
          delete self[name];
          self[name] = value;
        }
      }
      this.#schedule();
    }

    disconnectedCallback(): void {
      // A load under way stops, and starts again when the element is put back (a framework may move it).
      const c = this.#c;
      hideStepTooltip(c);
      hideFaultTooltip(c);
      if (c.abort) {
        stopLoad(c);
        c.changes.add('source');
      }
      if (c.compareAbort) {
        stopCompareLoad(c);
        c.changes.add('compare-source');
      }
    }

    attributeChangedCallback(name: string, before: string | null, after: string | null): void {
      if (name === 'lang') {
        this.#change('language');
        return;
      }
      const spec = OPTIONS[name];
      if (!spec) return;
      const [property, kind, what] = spec;
      const c = this.#c;
      const o = c.options as unknown as Record<string, unknown>;
      if (name === 'hide' && after !== null && after.includes(',')) {
        // timeline.css reads words separated by spaces; commas are taken as for variables
        this.setAttribute('hide', (parseList(after) ?? []).join(' '));
        return;
      }
      if (kind === 'number') o[property] = parseNumber(after);
      else if (kind === 'list') o[property] = parseList(after);
      else if (kind === 'boolean') {
        const enabled = after !== null && after.toLowerCase() !== 'false';
        o[property] = enabled;
        if (after !== null && !enabled) {
          this.removeAttribute(name);
          return;
        }
      }
      check(c, property, after);
      // A number set again applies again: the user may have moved the cursor or the view since.
      this.#change(
        what,
        before !== after || what === 'source' || what === 'compare-source' || kind === 'number',
      );
    }

    /** Redraws what a change needs, once for all the changes made at the same time. */
    #change(what: string, really = true): void {
      if (!really || what === 'none') return;
      this.#c.changes.add(what);
      this.#schedule();
    }

    /** Draws the changes made so far, once, after the code that made them. */
    #schedule(): void {
      const c = this.#c;
      if (c.scheduled || !this.isConnected) return;
      c.scheduled = true;
      queueMicrotask(() => this.#flush());
    }

    #flush(): void {
      const c = this.#c;
      c.scheduled = false;
      if (!this.isConnected) return;
      const what = c.changes;
      c.changes = new Set();
      const o = c.options;
      const known = [...LANGUAGES, ...Object.keys(isObject(o.messages) ? o.messages : {})];
      const navigatorLanguages = navigator.languages ?? [navigator.language];
      c.language = chooseLanguage([this.getAttribute('lang'), ...navigatorLanguages], known);
      c.quiet = true;
      try {
        let chartRendered = false;
        if (what.has('language')) translate(c);
        if (what.has('source')) {
          if (o.data !== null && o.data !== undefined) {
            stopLoad(c);
            c.input = o.data;
            c.inputName = this.fileName || null;
            load(c, o.data, c.inputName);
            chartRendered = true;
          } else if (this.src) {
            fromSrc(c, this.src);
          } else {
            clear(c);
          }
        } else if (what.has('language') && c.input !== null) {
          load(c, c.input, c.inputName, true);
          chartRendered = true;
        } else if (what.has('language') && c.error) {
          showError(c, c.error.say, c.error.status, false, true);
        }
        if (what.has('compare-source')) {
          if (o.compareData !== null && o.compareData !== undefined) {
            stopCompareLoad(c);
            c.compareInput = o.compareData;
            c.compareInputName = this.compareFileName || null;
            loadCompare(c, o.compareData, c.compareInputName);
            chartRendered = true;
          } else if (this.compareSrc) {
            fromCompareSrc(c, this.compareSrc);
          } else {
            clearCompare(c);
            if (c.state.model) chartRendered = true;
          }
        } else if (what.has('language') && c.compareInput !== null) {
          loadCompare(c, c.compareInput, c.compareInputName, true);
          chartRendered = true;
        } else if (what.has('language') && c.compareError) {
          showCompareError(c, c.compareError.say, c.compareError.status, false, true);
        }
        if (what.has('compare-name') && !what.has('compare-source') && c.state.compareModel) {
          c.compareInputName =
            this.compareFileName || (o.compareData === null ? c.compareSrcName : null);
          c.state.compareFile = c.compareInputName;
        }
        if (!chartRendered && (what.has('chart') || what.has('divergence')) && c.state.model) {
          renderChart(c);
        }
        if (what.has('name') && !what.has('source') && c.state.model) {
          // Only the name shown changes: the file is not loaded again.
          c.inputName = this.fileName || (o.data === null ? c.srcName : null);
          c.state.file = c.inputName;
          renderHeader(c, c.state.model);
        }
        if (!c.state.model) return;
        if (what.has('step')) showStep(c, stepOf(c, o.step) ?? null);
        if ((what.has('from') || what.has('to')) && c.state.view) {
          // A side not given now stays where the view is (the user may have moved it).
          const from = what.has('from') && o.from !== null ? o.from : c.state.view[0];
          const to = what.has('to') && o.to !== null ? o.to : c.state.view[1];
          setView(c, [from, to]);
        }
        if (what.has('cursor')) {
          c.state.cursor = o.cursor;
          c.state.selectedEventIndex = null;
          c.state.selectedCanIndex = null;
          c.state.selectedFaultIndex = null;
          c.state.pinned = false;
          c.state.pinnedCursor = null;
          updateCursor(c);
        }
      } finally {
        c.quiet = false;
      }
    }

    /** Loads src (and compareSrc, if set) again (the file may have changed, or the token). */
    reload(): void {
      this.#change('source');
      if (!this.#c.options.compareData && this.compareSrc) {
        this.#change('compare-source');
      }
    }

    /** Runs an imperative navigation method with events enabled regardless of whether called from a data or src load listener. */
    #runImperative(fn: (c: TimelineContext) => boolean): boolean {
      const c = this.#c;
      if (!c.state.model) return false;
      const prevQuiet = c.quiet;
      c.quiet = false;
      try {
        return fn(c);
      } finally {
        c.quiet = prevQuiet;
      }
    }

    /** Jumps to the failure timestamp, pinning the cursor and selecting the failed step. */
    jumpToFailure(options?: VehicleSilTimelineFocusOptions): boolean {
      return this.#runImperative((c) => {
        if ((c.changes.has('from') || c.changes.has('to')) && c.state.view) {
          const from =
            c.changes.has('from') && c.options.from !== null ? c.options.from : c.state.view[0];
          const to = c.changes.has('to') && c.options.to !== null ? c.options.to : c.state.view[1];
          c.changes.delete('from');
          c.changes.delete('to');
          setView(c, [from, to], true);
        }
        return jumpToFailureImpl(c, options);
      });
    }

    /** Focuses a step by its 1-based index, pinning the cursor to its timestamp. */
    focusStep(index: number, options?: VehicleSilTimelineFocusOptions): boolean {
      return this.#runImperative((c) => {
        if ((c.changes.has('from') || c.changes.has('to')) && c.state.view) {
          const from =
            c.changes.has('from') && c.options.from !== null ? c.options.from : c.state.view[0];
          const to = c.changes.has('to') && c.options.to !== null ? c.options.to : c.state.view[1];
          c.changes.delete('from');
          c.changes.delete('to');
          setView(c, [from, to], true);
        }
        return focusStepImpl(c, parseNumber(index), options);
      });
    }

    /** Resets the horizontal view to the whole run without modifying sticky from/to options. */
    resetView(): void {
      this.#runImperative((c) => {
        if (c.state.model) setView(c, effectiveDomain(c));
        return true;
      });
    }

    /** Pans the current horizontal view by fraction of the current span, clamped to the run domain. */
    pan(fraction: number): void {
      const f = parseNumber(fraction);
      if (f === null) return;
      this.#runImperative((c) => {
        if (!c.state.model || !c.state.view) return false;
        const span = c.state.view[1] - c.state.view[0];
        setView(c, panView(effectiveDomain(c), c.state.view, span * f));
        return true;
      });
    }

    /** Widens the current horizontal view around its midpoint, clamped to the run domain. */
    zoomOut(): void {
      this.#runImperative((c) => {
        if (!c.state.view) return false;
        const [t0, t1] = c.state.view;
        const half = t1 - t0;
        setView(c, [t0 - half / 2, t1 + half / 2]);
        return true;
      });
    }

    /** Clears a pinned cursor and any Δt reference marker without changing zoom or step selection. */
    unpinCursor(): void {
      this.#runImperative((c) => {
        c.state.pinned = false;
        c.state.pinnedCursor = null;
        c.state.refCursor = null;
        c.state.selectedEventIndex = null;
        c.state.selectedCanIndex = null;
        c.state.selectedFaultIndex = null;
        updateCursor(c);
        return true;
      });
    }

    /** Saves the currently displayed timeline JSON as a downloaded file. */
    download(): boolean {
      return this.#runImperative((c) => downloadJsonImpl(c));
    }

    /** Clamps and pins the cursor at `atMs` (scrolling into view if outside the zoom window) and emits `cursorchange`. */
    pinCursor(atMs: number): boolean {
      const at = parseNumber(atMs);
      if (at === null) return false;
      return this.#runImperative((c) => {
        let flushedView = false;
        if ((c.changes.has('from') || c.changes.has('to')) && c.state.view) {
          const prev0 = c.state.view[0];
          const prev1 = c.state.view[1];
          const from =
            c.changes.has('from') && c.options.from !== null ? c.options.from : c.state.view[0];
          const to = c.changes.has('to') && c.options.to !== null ? c.options.to : c.state.view[1];
          c.changes.delete('from');
          c.changes.delete('to');
          setView(c, [from, to], true);
          flushedView = c.state.view[0] !== prev0 || c.state.view[1] !== prev1;
        }
        c.changes.delete('cursor');
        return pinCursorImpl(c, at, flushedView ? { flushedView: true } : undefined);
      });
    }

    // --- the simple options

    get src(): string {
      return this.getAttribute('src') ?? '';
    }
    set src(v: string) {
      this.#setOrRemove('src', v === null || v === undefined || v === '' ? null : String(v));
    }
    get fileName(): string {
      return this.getAttribute('file-name') ?? '';
    }
    set fileName(v: string) {
      this.#setOrRemove('file-name', v === null || v === undefined || v === '' ? null : String(v));
    }
    get compareSrc(): string {
      return this.getAttribute('compare-src') ?? '';
    }
    set compareSrc(v: string | null | undefined) {
      this.#setOrRemove(
        'compare-src',
        v === null || v === undefined || v === '' ? null : String(v),
      );
    }
    get compareFileName(): string {
      return this.getAttribute('compare-file-name') ?? '';
    }
    set compareFileName(v: string | null | undefined) {
      this.#setOrRemove(
        'compare-file-name',
        v === null || v === undefined || v === '' ? null : String(v),
      );
    }
    get hide(): string {
      return this.getAttribute('hide') ?? '';
    }
    set hide(v: string) {
      const words = parseList(v);
      this.#setOrRemove('hide', words ? words.join(' ') : null);
    }
    get theme(): 'light' | 'dark' | 'auto' {
      return (this.getAttribute('theme') ?? 'auto') as 'light' | 'dark' | 'auto';
    }
    set theme(v: 'light' | 'dark' | 'auto') {
      this.#setOrRemove(
        'theme',
        v === null || v === undefined || (v as string) === '' ? null : String(v),
      );
    }
    get compact(): boolean {
      const raw = this.getAttribute('compact');
      return raw !== null && raw.toLowerCase() !== 'false';
    }
    set compact(v: boolean) {
      this.toggleAttribute('compact', Boolean(v));
    }
    get variables(): string[] | null {
      return this.#c.options.variables ? [...this.#c.options.variables] : null;
    }
    set variables(v: string[] | null) {
      this.#c.options.variables = parseVarList(v);
      this.#change('chart');
    }
    get cursor(): number | null {
      return this.#c.changes.has('cursor') || !this.#c.state.model
        ? this.#c.options.cursor
        : this.#c.state.cursor;
    }
    set cursor(v: number | null) {
      check(this.#c, 'cursor', v);
      this.#c.options.cursor = parseNumber(v);
      this.#change('cursor');
    }
    get step(): number | null {
      return this.#c.changes.has('step') || !this.#c.state.model
        ? this.#c.options.step
        : this.#c.state.step;
    }
    set step(v: number | null) {
      check(this.#c, 'step', v);
      this.#c.options.step = parseNumber(v);
      this.#change('step');
    }
    get from(): number | null {
      return this.#c.changes.has('from') || !this.#c.state.view
        ? this.#c.options.from
        : this.#c.state.view[0];
    }
    set from(v: number | null) {
      this.#c.options.from = parseNumber(v);
      check(this.#c, 'from', v);
      this.#change('from');
    }
    get to(): number | null {
      return this.#c.changes.has('to') || !this.#c.state.view
        ? this.#c.options.to
        : this.#c.state.view[1];
    }
    set to(v: number | null) {
      this.#c.options.to = parseNumber(v);
      check(this.#c, 'to', v);
      this.#change('to');
    }
    get divergenceAt(): number | null {
      return this.#c.options.divergenceAt;
    }
    set divergenceAt(v: number | null) {
      check(this.#c, 'divergenceAt', v);
      this.#c.options.divergenceAt = parseNumber(v);
      this.#change('divergence');
    }

    // --- read-only parsed timeline documents

    get loadedTimeline(): TimelineDocument | null {
      return (this.#c.state.model?.tl as TimelineDocument | undefined) ?? null;
    }
    get loadedCompareTimeline(): TimelineDocument | null {
      return (this.#c.state.compareDoc as TimelineDocument | null) ?? null;
    }

    // --- the options that are properties only

    get data(): string | TimelineDocument | Record<string, unknown> | null {
      return this.#c.options.data as string | TimelineDocument | Record<string, unknown> | null;
    }
    set data(v: string | TimelineDocument | Record<string, unknown> | null) {
      this.#c.options.data = v === undefined ? null : v;
      this.#change('source');
    }
    get compareData(): string | TimelineDocument | Record<string, unknown> | null {
      return this.#c.options.compareData as
        string | TimelineDocument | Record<string, unknown> | null;
    }
    set compareData(v: string | TimelineDocument | Record<string, unknown> | null) {
      this.#c.options.compareData = v === undefined ? null : v;
      this.#change('compare-source');
    }
    get token(): string | null {
      return this.#c.options.token;
    }
    set token(v: string | null) {
      this.#c.options.token = typeof v === 'string' && v !== '' ? v : null;
      this.#change('source', !this.#c.options.data);
      this.#change('compare-source', !this.#c.options.compareData && Boolean(this.compareSrc));
    }
    get headers(): Record<string, string> | null {
      return this.#c.options.headers;
    }
    set headers(v: Record<string, string> | null) {
      this.#c.options.headers = isObject(v) ? (v as Record<string, string>) : null;
      this.#change('source', !this.#c.options.data);
      this.#change('compare-source', !this.#c.options.compareData && Boolean(this.compareSrc));
    }
    get labels(): Record<string, string> | null {
      return this.#c.options.labels;
    }
    set labels(v: Record<string, string> | null) {
      this.#c.options.labels = isObject(v) ? (v as Record<string, string>) : null;
      this.#change('chart');
    }
    get messages(): VehicleSilTimelineMessages | null {
      return this.#c.options.messages;
    }
    set messages(v: VehicleSilTimelineMessages | null) {
      this.#c.options.messages = isObject(v) ? (v as VehicleSilTimelineMessages) : null;
      this.#change('language');
    }

    #setOrRemove(name: string, value: string | null): void {
      if (value === null) this.removeAttribute(name);
      else this.setAttribute(name, value);
    }
  }

  return VehicleSilTimelineElement as unknown as TimelineElementConstructor;
}
