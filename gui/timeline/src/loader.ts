import type { TimelineContext } from './context.ts';
import { renderAll, setView, stepOf } from './controls.ts';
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
    c.state.view = initialView(model);
    c.state.cursor = isNum(o.cursor) ? o.cursor : null;
    c.state.step = model.steps.some((st) => st.index === o.step) ? o.step : null;
    const chosenStep = c.state.step !== null ? stepOf(c, c.state.step) : undefined;
    if (chosenStep && isNum(chosenStep.start_ms)) c.state.view = stepViewFor(model, chosenStep);
    if (isNum(o.from) || isNum(o.to))
      setView(c, [o.from ?? model.domain[0], o.to ?? model.domain[1]], true);
  }
  const viewEl = c.$('view');
  if (viewEl) viewEl.hidden = false;
  renderAll(c);
  if (!before) {
    c.emit('load', modelMetadata(model, c.state.file), true);
  }
}

interface FetchSayError extends Error {
  say?: () => string;
  status?: number;
}

/** Loads the file at src (an address on the page's own server) and shows it; an older load still under way is dropped. */
export function fromSrc(c: TimelineContext, src: string): void {
  const seq = ++c.loads;
  if (c.abort) c.abort.abort();
  c.abort = null;
  if (location.protocol === 'file:') {
    showError(c, () => c.t('load.fileProtocol'));
    return;
  }
  let url: URL;
  try {
    url = new URL(src, document.baseURI);
  } catch {
    showError(c, () => c.t('load.notAddress', { src }));
    return;
  }
  if (url.origin !== location.origin) {
    showError(c, () => c.t('load.otherOrigin', { origin: location.origin, other: url.origin }));
    return;
  }
  const o = c.options;
  const token = o.token ?? storedToken();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(isObject(o.headers) ? o.headers : {}))
    if (typeof v === 'string') headers[k] = v;
  if (token) headers['Authorization'] = `Bearer ${token}`;
  let name = url.pathname.split('/').pop() || url.pathname;
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  c.abort = abort;
  c.host.setAttribute('aria-busy', 'true');
  const fresh = () => {
    if (c.abort === abort) c.abort = null; // this load is over
    if (seq !== c.loads) return false;
    c.host.removeAttribute('aria-busy');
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

/** Stops a load under way: its answer is dropped. */
export function stopLoad(c: TimelineContext): void {
  c.loads++;
  if (c.abort) c.abort.abort();
  c.abort = null;
  c.host.removeAttribute('aria-busy');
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
