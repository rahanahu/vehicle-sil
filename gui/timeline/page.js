// The timeline page (timeline.html): one <vehicle-sil-timeline> element (vehicle-sil-timeline.js), and what a page
// adds to it. The file comes in one of 3 ways, in this order:
//   1. embedded in the page: the file's JSON as the text of the element with id "timeline-data" (a script element
//      of type application/json, which timeline.html has empty). A tool that makes one HTML file puts it there,
//      with '<', '>' and '&' written as <, > and &;
//   2. ?src=<url> on the page's own origin (a server that serves the page and the file). Served by the GUI server
//      (vehicle-sil-gui), the request carries the server's token: "#token=" in the address (taken out of it at
//      once), else the one this tab keeps, as every screen of the server does;
//   3. a file dropped on the page or chosen with "Open a file" (works when the page is opened as a file).
// The language is ?lang= (en or ja), else the browser's, else English. Every text comes from src/messages.ts.
(function () {
  'use strict';

  const T = window.VehicleSilTimeline;
  const $ = (id) => document.getElementById(id);

  if (!T || !T.MESSAGES || !customElements.get('vehicle-sil-timeline')) {
    // The one text not in src/messages.ts: it says that the element's script is missing (in both languages).
    document.body.textContent =
      // eslint-disable-next-line no-restricted-syntax
      'vehicle-sil-timeline.js is missing: put it next to timeline.html (it comes with the page). / ' +
      'vehicle-sil-timeline.js がありません。timeline.html の隣に置いてください（ページと一緒に配っています）。';
    return;
  }

  const timeline = document.querySelector('vehicle-sil-timeline');
  const lang = T.pickLanguage(location.search, navigator.languages ?? [navigator.language]);
  const t = (key, args) => T.text(lang, key, args);

  /** A text of src/messages.ts into an element: a string, or an array of strings and [tag, text] (never parsed). */
  function fill(el, value) {
    const parts = Array.isArray(value) ? value : [value];
    el.replaceChildren(
      ...parts.map((part) => {
        if (!Array.isArray(part)) return part;
        const e = document.createElement(part[0]);
        e.textContent = part[1];
        return e;
      }),
    );
  }

  function showError(message) {
    const box = $('page-error');
    box.textContent = message;
    box.hidden = false;
    $('load').hidden = false;
  }

  // The token of the GUI server that serves this page: "#token=" in the address, taken out of it at once and kept
  // in this tab under the GUI's key (takeToken of its client library), else the one the tab keeps. A tab that the
  // GUI's "Timeline" link opens starts with a copy of the GUI tab's sessionStorage; if opened without opener (e.g.
  // middle-click or Ctrl+click), request the token from an open same-origin GUI tab via BroadcastChannel.
  const TOKEN_KEY = 'vehicle-sil-gui-token';
  const AUTH_CHANNEL = 'vehicle-sil-gui-auth';

  function storeToken(token) {
    try {
      window.sessionStorage?.setItem(TOKEN_KEY, token);
    } catch {
      // kept in memory only
    }
  }

  function needsApiToken(src) {
    if (typeof src !== 'string' || src === '') return false;
    if (src.startsWith('/api/') || src.startsWith('api/')) return true;
    if (typeof location.href === 'string' && location.href !== '') {
      try {
        const parsed = new URL(src, location.href);
        return parsed.origin === location.origin && parsed.pathname.startsWith('/api/');
      } catch {
        return false;
      }
    }
    return false;
  }

  const API_TIMELINE_PATH_RE = /^\/api\/timeline\/([A-Za-z0-9_.-]+)$/;
  const REL_API_TIMELINE_PATH_RE = /^api\/timeline\/([A-Za-z0-9_.-]+)$/;

  function isSameOriginUrl(parsed, base) {
    try {
      const OriginCtor = globalThis.Origin;
      if (typeof OriginCtor === 'function' && typeof OriginCtor.from === 'function') {
        const a = OriginCtor.from(parsed);
        const b = OriginCtor.from(base);
        return !a.opaque && !b.opaque && a.isSameOrigin(b);
      }
    } catch {
      return false;
    }
    return parsed.origin !== 'null' && base.origin !== 'null' && parsed.origin === base.origin;
  }

  function resolveSafeApiTimelinePath(rawSrc) {
    if (typeof rawSrc !== 'string') return null;
    const trimmed = rawSrc.trim();
    if (trimmed === '' || trimmed.includes('..') || trimmed.includes('\\')) return null;
    const relMatch = REL_API_TIMELINE_PATH_RE.exec(trimmed);
    if (typeof location.href === 'string' && location.href !== '') {
      let base;
      let parsed;
      try {
        base = new URL(location.href);
        if (base.protocol === 'file:' || base.origin === 'null') return null;
        if (relMatch) {
          const runId = relMatch[1];
          if (runId === '.' || runId === '..' || runId.includes('..')) return null;
          return `api/timeline/${runId}`;
        }
        parsed = new URL(trimmed, base);
      } catch {
        return null;
      }
      if (!isSameOriginUrl(parsed, base)) return null;
      if (parsed.search !== '' || parsed.hash !== '') return null;
      const match = API_TIMELINE_PATH_RE.exec(parsed.pathname);
      if (!match) return null;
      const runId = match[1];
      if (runId === '.' || runId === '..' || runId.includes('..')) return null;
      return `api/timeline/${runId}`;
    }
    if (location.protocol === 'file:' || location.origin === 'null') return null;
    const match = relMatch || API_TIMELINE_PATH_RE.exec(trimmed);
    if (!match) return null;
    const runId = match[1];
    if (runId === '.' || runId === '..' || runId.includes('..')) return null;
    return `api/timeline/${runId}`;
  }

  function makeNonce() {
    const c = window.crypto;
    if (c && typeof c.randomUUID === 'function') {
      return c.randomUUID();
    }
    if (c && typeof c.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function requestTokenFromChannel(timeoutMs = 400) {
    const Channel = window.BroadcastChannel;
    if (typeof Channel !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      let channel = null;
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) window.clearTimeout(timer);
        try {
          channel?.close();
        } catch {
          // ignore
        }
        resolve(value);
      };
      try {
        channel = new Channel(AUTH_CHANNEL);
      } catch {
        finish(null);
        return;
      }
      const nonce = makeNonce();
      channel.addEventListener('message', (event) => {
        const data = event.data;
        if (
          data &&
          typeof data === 'object' &&
          data.type === 'token' &&
          data.nonce === nonce &&
          typeof data.token === 'string' &&
          data.token.length > 0
        ) {
          storeToken(data.token);
          finish(data.token);
        }
      });
      timer = window.setTimeout(() => finish(null), timeoutMs);
      try {
        channel.postMessage({ type: 'need-token', nonce });
      } catch {
        finish(null);
      }
    });
  }

  function takeToken() {
    let storage = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // the browser blocks site data: the token is kept in memory only
    }
    const match = /(?:^#|&)token=([^&]*)/.exec(location.hash);
    if (match) {
      history.replaceState(history.state, '', location.pathname + location.search);
      let token;
      try {
        token = decodeURIComponent(match[1]) || null;
      } catch {
        token = null;
      }
      if (token) {
        storeToken(token);
        return token;
      }
    }
    try {
      return storage?.getItem(TOKEN_KEY) ?? null;
    } catch {
      return null;
    }
  }

  function readFile(file) {
    file.text().then(
      (text) => {
        $('page-error').hidden = true;
        timeline.fileName = file.name;
        timeline.data = text;
      },
      (e) => showError(t('pageLoad.cannotRead', { name: file.name, error: e.message })),
    );
  }

  function readCompareFile(file) {
    file.text().then(
      (text) => {
        $('page-error').hidden = true;
        timeline.compareFileName = file.name;
        timeline.compareData = text;
      },
      (e) => showError(t('pageLoad.cannotRead', { name: file.name, error: e.message })),
    );
  }

  function updateDivergence() {
    const afterDoc = timeline.loadedTimeline;
    const beforeDoc = timeline.loadedCompareTimeline;
    if (
      afterDoc &&
      beforeDoc &&
      typeof T.diffTimelines === 'function' &&
      typeof T.earliestDivergenceMs === 'function'
    ) {
      try {
        timeline.divergenceAt = T.earliestDivergenceMs(T.diffTimelines(beforeDoc, afterDoc));
      } catch {
        timeline.divergenceAt = null;
      }
    } else {
      timeline.divergenceAt = null;
    }
  }

  document.documentElement.lang = lang;
  document.title = t('page.title');
  for (const el of document.querySelectorAll('[data-text]')) fill(el, t(el.dataset.text));
  for (const el of document.querySelectorAll('[data-label]')) {
    if (el.dataset && el.dataset.label) el.setAttribute('aria-label', t(el.dataset.label));
  }
  timeline.lang = lang;
  // The element's words for loading, as this page says them: it has ?src= and takes a file dropped on it.
  const words = {};
  for (const language of T.LANGUAGES) {
    words[language] = {};
    for (const key of ['fileProtocol', 'notAddress', 'otherOrigin', 'failed', 'unauthorized'])
      words[language][`load.${key}`] = T.MESSAGES[language][`pageLoad.${key}`];
  }
  timeline.messages = words;

  const params = new URLSearchParams(location.search);
  const rawAt = params.get('at');
  let initialAtMs = null;
  if (rawAt !== null && rawAt.trim() !== '') {
    const parsedAt = Number(rawAt);
    if (Number.isFinite(parsedAt) && parsedAt >= 0) {
      initialAtMs = parsedAt;
    }
  }

  timeline.addEventListener('load', (e) => {
    $('load').hidden = true;
    document.title = t('page.titleOf', {
      name: e.detail.scenario ?? (e.detail.manual ? t('manual.title') : t('page.scenario')),
    });
    updateDivergence();
    if (initialAtMs !== null) {
      const targetAt = initialAtMs;
      initialAtMs = null;
      timeline.pinCursor(targetAt);
    }
  });
  timeline.addEventListener('error', () => {
    $('load').hidden = false;
    document.title = t('page.title');
    timeline.divergenceAt = null;
  });
  timeline.addEventListener('compareload', () => {
    const clearBtn = $('clear-compare');
    if (clearBtn) clearBtn.hidden = false;
    updateDivergence();
  });
  timeline.addEventListener('compareerror', () => {
    const clearBtn = $('clear-compare');
    if (clearBtn) clearBtn.hidden = false;
    timeline.divergenceAt = null;
  });
  timeline.addEventListener('opencan', (e) => {
    if (timeline.data !== null && timeline.data !== undefined) return;
    const detail = e && e.detail;
    const atMs =
      detail && typeof detail.atMs === 'number' && Number.isFinite(detail.atMs) && detail.atMs >= 0
        ? detail.atMs
        : null;
    if (atMs === null) return;
    const apiPath = resolveSafeApiTimelinePath(timeline.src || src);
    if (!apiPath) return;
    const compareApiPath =
      timeline.compareData === null || timeline.compareData === undefined
        ? resolveSafeApiTimelinePath(timeline.compareSrc || compare)
        : null;
    const comparePart = compareApiPath ? `&compare=${compareApiPath}` : '';
    const target = `../can?timeline=${apiPath}${comparePart}&at=${encodeURIComponent(String(atMs))}`;
    if (typeof location.assign === 'function') {
      location.assign(target);
    } else {
      location.href = target;
    }
  });

  $('open').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFile(file);
    e.target.value = '';
  });
  $('open-compare')?.addEventListener('click', () => $('compare-file')?.click());
  $('compare-file')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readCompareFile(file);
    e.target.value = '';
  });
  $('clear-compare')?.addEventListener('click', () => {
    timeline.compareData = null;
    timeline.compareSrc = '';
    timeline.compareFileName = '';
    timeline.divergenceAt = null;
    const clearBtn = $('clear-compare');
    if (clearBtn) clearBtn.hidden = true;
  });
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) readFile(file);
  });

  const embedded = $('timeline-data');
  const src = params.get('src');
  const compare = params.get('compare');
  const attachHashTokenListener = () => {
    // "#token=" added to the address after a 401 changes only the hash: load the file again with it.
    window.addEventListener('hashchange', () => {
      const again = /(?:^#|&)token=/.test(location.hash) ? takeToken() : null;
      if (again) timeline.token = again;
    });
  };
  if (embedded && embedded.textContent.trim() !== '') {
    const token = takeToken();
    if (compare) attachHashTokenListener();
    if (
      !compare ||
      token ||
      !needsApiToken(compare) ||
      typeof window.BroadcastChannel !== 'function'
    ) {
      if (token) timeline.token = token;
      timeline.data = embedded.textContent;
      if (compare) timeline.compareSrc = compare;
    } else {
      timeline.data = embedded.textContent;
      requestTokenFromChannel().then((received) => {
        const active = received || takeToken();
        if (active) timeline.token = active;
        timeline.compareSrc = compare;
      });
    }
  } else if (src || compare) {
    attachHashTokenListener();
    const token = takeToken();
    const needToken = needsApiToken(src) || needsApiToken(compare);
    const applySources = (active) => {
      if (active) timeline.token = active;
      if (src) timeline.src = src;
      if (compare) timeline.compareSrc = compare;
    };
    if (token || !needToken || typeof window.BroadcastChannel !== 'function') {
      applySources(token);
    } else {
      requestTokenFromChannel().then((received) => {
        applySources(received || takeToken());
      });
    }
  } else {
    const token = takeToken();
    if (token) timeline.token = token;
  }
})();
