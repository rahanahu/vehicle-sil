import { effectiveDomain } from './context.ts';
import type { TimelineContext } from './context.ts';
import { renderAll, renderChart, setView, stepOf } from './controls.ts';
import { h } from './dom.ts';
import { initialView, stepViewFor } from './layout.ts';
import { buildModel, modelMetadata } from './model.ts';
import { readTimeline } from './reader.ts';
import { isNum, isObject } from './types.ts';

/** The key under which the GUI's screens keep the server's token in sessionStorage (takeToken of the client). */
const TOKEN_KEY = 'vehicle-sil-gui-token';

/** The token that the GUI's screens keep in this tab, or null. */
export function storedToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null; // the browser blocks site data
  }
}

/** The message of a GUI server's error ({"error": {"message"}}; in English, as the server writes it), or ''. */
export function serverMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    const message = parsed?.error?.message;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

/** The file name of a Content-Disposition header (filename="..."), or null. */
export function fileName(header: string | null | undefined): string | null {
  const match = /filename="([^"\\]+)"/.exec(header ?? '');
  return match ? match[1] : null;
}

/**
 * Says why a file cannot be shown. The element then shows no file, so that nothing in it is taken for this one.
 */
export function showError(
  c: TimelineContext,
  say: string | (() => string),
  status?: number | null,
  keep?: boolean,
  again?: boolean,
): void {
  const message = typeof say === 'function' ? say() : say;
  c.error = keep ? null : { say, status };
  if (!keep) {
    c.input = null;
    c.inputName = null;
  }
  const box = c.$('error');
  if (box) {
    box.replaceChildren(h('strong', { text: c.t('page.cannotShow') }), message);
    box.hidden = false;
  }
  c.state.model = null;
  c.state.file = null;
  c.state.readouts = [];
  const viewEl = c.$('view');
  if (viewEl) viewEl.hidden = true;
  const titleEl = c.$('title');
  if (titleEl) titleEl.textContent = c.t('page.title');
  c.$('facts')?.replaceChildren();
  if (!again) c.emit('error', { message, status: status ?? null }, true);
}

/** Keeps `aria-busy` on the host true while either primary or baseline fetch is in flight. */
export function syncAriaBusy(c: TimelineContext): void {
  if (c.abort || c.compareAbort) c.host.setAttribute('aria-busy', 'true');
  else c.host.removeAttribute('aria-busy');
}

/** Reports why the baseline comparison file cannot be shown, without clearing the primary timeline. */
export function showCompareError(
  c: TimelineContext,
  say: string | (() => string),
  status?: number | null,
  keep?: boolean,
  again?: boolean,
): void {
  const message = typeof say === 'function' ? say() : say;
  c.compareError = keep ? null : { say, status };
  if (!keep) {
    c.compareInput = null;
    c.compareInputName = null;
  }
  const hadCompare = c.state.compareModel !== null;
  c.state.compareModel = null;
  c.state.compareDoc = null;
  c.state.compareFile = null;
  const box = c.$('compare-error');
  if (box) {
    box.replaceChildren(h('strong', { text: c.t('compare.cannotShow') }), message);
    box.hidden = false;
  }
  if (hadCompare && c.state.model) {
    if (c.state.view) {
      const [d0, d1] = effectiveDomain(c);
      const t0 = Math.max(d0, Math.min(c.state.view[0], d1));
      const t1 = Math.min(d1, Math.max(c.state.view[1], d0));
      c.state.view = t1 > t0 ? [t0, t1] : [d0, d1];
    }
    renderChart(c);
  }
  if (!again) c.emit('compareerror', { message, status: status ?? null }, true);
}

export function clearCompareError(c: TimelineContext): void {
  c.compareError = null;
  const box = c.$('compare-error');
  if (box) {
    box.hidden = true;
    box.replaceChildren();
  }
}

export function clearError(c: TimelineContext): void {
  c.error = null;
  const box = c.$('error');
  if (box) box.hidden = true;
}

/**
 * Shows a file (its text or its parsed JSON). again: the same file in another language or with other texts, which
 * keeps what the user chose (the view, the cursor, the step, the lanes); a new file starts from the properties.
 */
export function load(
  c: TimelineContext,
  input: unknown,
  name: string | null,
  again?: boolean,
): void {
  const read = readTimeline(input, name, c.t);
  if (read.error !== undefined) {
    showError(c, read.error, null, true, again);
    return;
  }
  clearError(c);
  const model = buildModel(read.timeline, c.t);
  const before = again && c.state.model ? c.state : null;
  c.state.model = model;
  c.state.file = name || null;
  if (before && c.state.view) {
    setView(c, c.state.view, true);
    c.state.step = model.steps.some((st) => st.index === c.state.step) ? c.state.step : null;
  } else {
    c.state.fit.clear();
    c.state.hidden.clear();
    c.state.hiddenVars.clear();
    c.state.pinned = false;
    c.state.pinnedCursor = null;
    c.state.refCursor = null;
    c.state.eventFilter = {
      participant: '',
      level: '',
      query: '',
      visibleOnly: false,
      showAll: false,
    };
    c.state.selectedEventIndex = null;
    c.state.canFilter = {
      network: '',
      query: '',
      visibleOnly: false,
      showAll: false,
    };
    c.state.selectedCanIndex = null;
    c.state.selectedFaultIndex = null;
    const o = c.options;
    const dom = effectiveDomain(c);
    c.state.view = initialView(model, dom);
    c.state.cursor = isNum(o.cursor) ? o.cursor : null;
    c.state.step = model.steps.some((st) => st.index === o.step) ? o.step : null;
    const chosenStep = c.state.step !== null ? stepOf(c, c.state.step) : undefined;
    if (chosenStep && isNum(chosenStep.start_ms))
      c.state.view = stepViewFor(model, chosenStep, dom);
    if (isNum(o.from) || isNum(o.to)) setView(c, [o.from ?? dom[0], o.to ?? dom[1]], true);
  }
  const viewEl = c.$('view');
  if (viewEl) viewEl.hidden = false;
  renderAll(c);
  if (!before) {
    c.emit('load', modelMetadata(model, c.state.file), true);
  }
}

/** Parses and attaches a baseline comparison timeline without disturbing the primary timeline on error. */
export function loadCompare(
  c: TimelineContext,
  input: unknown,
  name: string | null,
  again?: boolean,
): void {
  const read = readTimeline(input, name, c.t);
  if (read.error !== undefined) {
    showCompareError(c, read.error, null, true, again);
    return;
  }
  clearCompareError(c);
  const compareModel = buildModel(read.timeline, c.t);
  const prevDomain = c.state.model ? effectiveDomain(c) : null;
  const wasFull = Boolean(
    prevDomain &&
    c.state.view &&
    c.state.view[0] <= prevDomain[0] + 1e-6 &&
    c.state.view[1] >= prevDomain[1] - 1e-6,
  );
  c.state.compareModel = compareModel;
  c.state.compareDoc = read.timeline;
  c.state.compareFile = name || null;
  if (c.state.model) {
    if (!again && wasFull && !isNum(c.options.from) && !isNum(c.options.to)) {
      c.state.view = effectiveDomain(c);
    }
    renderChart(c);
  }
  if (!again) {
    c.emit('compareload', { file: c.state.compareFile }, true);
  }
}

interface FetchSayError extends Error {
  say?: () => string;
  status?: number;
}

function resolveSameOriginSrc(
  c: TimelineContext,
  src: string,
  report: (say: () => string) => void,
): URL | null {
  if (location.protocol === 'file:') {
    report(() => c.t('load.fileProtocol'));
    return null;
  }
  let url: URL;
  try {
    url = new URL(src, document.baseURI);
  } catch {
    report(() => c.t('load.notAddress', { src }));
    return null;
  }
  if (url.origin !== location.origin) {
    report(() => c.t('load.otherOrigin', { origin: location.origin, other: url.origin }));
    return null;
  }
  return url;
}

function requestHeaders(c: TimelineContext): Record<string, string> {
  const o = c.options;
  const token = o.token ?? storedToken();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(isObject(o.headers) ? o.headers : {}))
    if (typeof v === 'string') headers[k] = v;
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

/** Loads the file at src (an address on the page's own server) and shows it; an older load still under way is dropped. */
export function fromSrc(c: TimelineContext, src: string): void {
  const seq = ++c.loads;
  if (c.abort) c.abort.abort();
  c.abort = null;
  syncAriaBusy(c);
  const url = resolveSameOriginSrc(c, src, (say) => showError(c, say));
  if (!url) return;
  const headers = requestHeaders(c);
  let name = url.pathname.split('/').pop() || url.pathname;
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  c.abort = abort;
  syncAriaBusy(c);
  const fresh = () => {
    if (c.abort === abort) c.abort = null; // this load is over
    syncAriaBusy(c);
    if (seq !== c.loads) return false;
    return true;
  };
  // A redirect could lead to another origin with the token and the headers: the file must come from this address
  // itself. 'manual' does not follow it, and says that it was one (an opaque answer).
  fetch(url, {
    credentials: 'same-origin',
    redirect: 'manual',
    headers,
    signal: abort ? abort.signal : undefined,
  })
    .then((r) => {
      if (r.type === 'opaqueredirect') {
        throw Object.assign(new Error() as FetchSayError, {
          say: () => c.t('load.redirected', { url: url.href }),
        });
      }
      if (r.status === 401) {
        // Said alone: the address is right, and the token is what to change.
        throw Object.assign(new Error() as FetchSayError, {
          say: () => c.t('load.unauthorized'),
          status: 401,
        });
      }
      if (!r.ok) {
        return r.text().then((body) => {
          const said = serverMessage(body);
          const say = () => c.t('load.http', { status: r.status, message: said });
          throw Object.assign(new Error() as FetchSayError, { say, status: r.status });
        });
      }
      name = fileName(r.headers.get('Content-Disposition')) || name;
      return r.text();
    })
    .then(
      (text) => {
        if (!fresh()) return;
        c.input = text;
        c.srcName = name;
        c.inputName = c.host.fileName || name;
        load(c, text, c.inputName);
      },
      (e: FetchSayError) => {
        if (!fresh() || (e && e.name === 'AbortError')) return;
        // 401 and a redirect are said alone (the address is right); other HTTP errors and a failed request
        // within load.failed (the address may be wrong).
        const alone = Boolean(e.say && (e.status === 401 || !e.status));
        const say = alone
          ? (e.say as () => string)
          : () => c.t('load.failed', { url: url.href, error: e.say ? e.say() : e.message });
        showError(c, say, e.status);
      },
    );
}

/** Loads the baseline compare file at src (same-origin only); an older compare load still under way is dropped. */
export function fromCompareSrc(c: TimelineContext, src: string): void {
  const seq = ++c.compareLoadSeq;
  if (c.compareAbort) c.compareAbort.abort();
  c.compareAbort = null;
  syncAriaBusy(c);
  const url = resolveSameOriginSrc(c, src, (say) => showCompareError(c, say));
  if (!url) return;
  const headers = requestHeaders(c);
  let name = url.pathname.split('/').pop() || url.pathname;
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  c.compareAbort = abort;
  syncAriaBusy(c);
  const fresh = () => {
    if (c.compareAbort === abort) c.compareAbort = null;
    syncAriaBusy(c);
    if (seq !== c.compareLoadSeq) return false;
    return true;
  };
  fetch(url, {
    credentials: 'same-origin',
    redirect: 'manual',
    headers,
    signal: abort ? abort.signal : undefined,
  })
    .then((r) => {
      if (r.type === 'opaqueredirect') {
        throw Object.assign(new Error() as FetchSayError, {
          say: () => c.t('load.redirected', { url: url.href }),
        });
      }
      if (r.status === 401) {
        throw Object.assign(new Error() as FetchSayError, {
          say: () => c.t('load.unauthorized'),
          status: 401,
        });
      }
      if (!r.ok) {
        return r.text().then((body) => {
          const said = serverMessage(body);
          const say = () => c.t('load.http', { status: r.status, message: said });
          throw Object.assign(new Error() as FetchSayError, { say, status: r.status });
        });
      }
      name = fileName(r.headers.get('Content-Disposition')) || name;
      return r.text();
    })
    .then(
      (text) => {
        if (!fresh()) return;
        c.compareInput = text;
        c.compareSrcName = name;
        c.compareInputName = c.host.compareFileName || name;
        loadCompare(c, text, c.compareInputName);
      },
      (e: FetchSayError) => {
        if (!fresh() || (e && e.name === 'AbortError')) return;
        const alone = Boolean(e.say && (e.status === 401 || !e.status));
        const say = alone
          ? (e.say as () => string)
          : () => c.t('load.failed', { url: url.href, error: e.say ? e.say() : e.message });
        showCompareError(c, say, e.status);
      },
    );
}

/** Stops a load under way: its answer is dropped. */
export function stopLoad(c: TimelineContext): void {
  c.loads++;
  if (c.abort) c.abort.abort();
  c.abort = null;
  syncAriaBusy(c);
}

/** Stops a baseline compare load under way: its answer is dropped. */
export function stopCompareLoad(c: TimelineContext): void {
  c.compareLoadSeq++;
  if (c.compareAbort) c.compareAbort.abort();
  c.compareAbort = null;
  syncAriaBusy(c);
}

/** Clears the baseline comparison timeline without clearing the primary timeline. */
export function clearCompare(c: TimelineContext): void {
  stopCompareLoad(c);
  const hadCompare = Boolean(
    c.state.compareModel ||
    c.compareError ||
    c.compareInput !== null ||
    c.state.compareFile !== null,
  );
  c.compareInput = null;
  c.compareInputName = null;
  c.compareSrcName = null;
  c.state.compareModel = null;
  c.state.compareDoc = null;
  c.state.compareFile = null;
  clearCompareError(c);
  if (c.state.model) {
    if (c.state.view) {
      const [d0, d1] = effectiveDomain(c);
      const t0 = Math.max(d0, Math.min(c.state.view[0], d1));
      const t1 = Math.min(d1, Math.max(c.state.view[1], d0));
      c.state.view = t1 > t0 ? [t0, t1] : [d0, d1];
    }
    if (hadCompare) renderChart(c);
  }
}

/** Shows nothing: no file is given. */
export function clear(c: TimelineContext): void {
  stopLoad(c);
  c.input = null;
  c.inputName = null;
  c.state.model = null;
  c.state.file = null;
  c.state.readouts = [];
  clearError(c);
  const viewEl = c.$('view');
  if (viewEl) viewEl.hidden = true;
  const titleEl = c.$('title');
  if (titleEl) titleEl.textContent = c.t('page.title');
  c.$('facts')?.replaceChildren();
}
