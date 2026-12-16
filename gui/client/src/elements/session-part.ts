// Session provider (`<vsil-session>`) and simulation configuration selector (`<vsil-config-select>`).
// Runtime imports come strictly from `../index` (externalized by `build-elements.mjs`).
import { createFront, onUiTextChange, uiText, watch } from '../index';
import type { CreateFrontOptions, Front, FrontStatus } from '../index';
import type { VsilConfigSelectEventMap, VsilSessionEventMap } from './contracts';
import { intentFor } from './page-intent';
import type { IntentStore } from './page-intent';
import { Part, h, setData } from './part';
import type { SessionHost, VsilPartElement } from './part';

/**
 * `<vsil-session [url="..."] [token="..."] [watch-period-ms="100"]>`:
 * Scopes a `Front` connection and an isolated `IntentStore` (`intentFor(front)`) to all descendant `<vsil-*>`
 * elements. An externally injected `.client` takes priority and is never closed by this element; otherwise an owned
 * `Front` is created with `{ autoConnect: true }` on connect and closed after a microtask re-check on disconnect
 * (protecting same-turn DOM moves and React StrictMode remounts).
 */
export class VsilSessionElement extends HTMLElement implements SessionHost {
  static observedAttributes = ['url', 'token', 'watch-period-ms'];

  #injectedClient: Front | null = null;
  #ownedFront: Front | null = null;
  #ownedStarted = false;
  #ownedAutoConnectStop: (() => void) | null = null;
  #activeFront: Front | null = null;
  #statusStop: (() => void) | null = null;
  #statusGen = 0;
  #closeGen = 0;
  readonly #borrowers = new Set<VsilPartElement>();

  /** Active `Front` provided by this session (externally injected `.client`, or lazily created owned `Front`). */
  get front(): Front {
    if (this.#injectedClient !== null) return this.#injectedClient;
    if (this.#ownedFront !== null) return this.#ownedFront;
    const autoConnect = this.isConnected;
    const created = this.#createOwnedFront(autoConnect);
    this.#ownedFront = created;
    this.#ownedStarted = autoConnect;
    this.#activeFront = created;
    if (autoConnect) this.#bindStatus(created);
    return created;
  }

  /** Isolated `IntentStore` scoped to this session's `front` (`intentFor(this.front)`). */
  get intent(): IntentStore {
    return intentFor(this.front);
  }

  /** Externally injected non-owned `Front` (takes precedence over `url`/`token`/`watch-period-ms`, never closed). */
  get client(): Front | null {
    return this.#injectedClient;
  }
  set client(value: Front | null) {
    const next = value ?? null;
    if (next === this.#injectedClient) return;
    if (next !== null) {
      this.#closeGen++;
      this.#stopOwnedAutoConnect();
      this.#injectedClient = next;
      const oldOwned = this.#ownedFront;
      this.#ownedFront = null;
      this.#ownedStarted = false;
      this.#switchActiveFront(next);
      if (oldOwned !== null && oldOwned !== next) oldOwned.close();
    } else if (this.isConnected) {
      const created = this.#createOwnedFront(true);
      this.#closeGen++;
      this.#stopOwnedAutoConnect();
      this.#injectedClient = null;
      this.#ownedFront = created;
      this.#ownedStarted = true;
      this.#switchActiveFront(created);
    } else {
      this.#closeGen++;
      this.#injectedClient = null;
      this.#switchActiveFront(null);
    }
  }

  get url(): string {
    return this.getAttribute('url') ?? '';
  }
  set url(value: string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('url');
    else this.setAttribute('url', String(value));
  }

  get token(): string {
    return this.getAttribute('token') ?? '';
  }
  set token(value: string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('token');
    else this.setAttribute('token', String(value));
  }

  get watchPeriodMs(): string {
    return this.getAttribute('watch-period-ms') ?? '';
  }
  set watchPeriodMs(value: number | string | null) {
    if (value === null || value === undefined || value === '') {
      this.removeAttribute('watch-period-ms');
    } else {
      this.setAttribute('watch-period-ms', String(value));
    }
  }

  constructor() {
    super();
    this.#upgrade('client', 'url', 'token', 'watchPeriodMs');
  }

  override addEventListener<K extends keyof VsilSessionEventMap>(
    type: K,
    listener: (this: VsilSessionElement, ev: VsilSessionEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, listener, options);
  }

  override removeEventListener<K extends keyof VsilSessionEventMap>(
    type: K,
    listener: (this: VsilSessionElement, ev: VsilSessionEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(type, listener, options);
  }

  /** @internal Registers a descendant `VsilPartElement` borrowing this session's `Front`. */
  _registerBorrower(part: VsilPartElement): () => void {
    this.#borrowers.add(part);
    return () => {
      this.#borrowers.delete(part);
    };
  }

  connectedCallback(): void {
    this.#closeGen++;
    let target: Front;
    if (this.#injectedClient !== null) {
      target = this.#injectedClient;
    } else if (this.#ownedFront !== null) {
      target = this.#ownedFront;
      if (!this.#ownedStarted) {
        this.#startOwnedFront(target);
      }
    } else {
      target = this.#createOwnedFront(true);
      this.#ownedFront = target;
      this.#ownedStarted = true;
    }
    const changed = target !== this.#activeFront;
    this.#activeFront = target;
    this.#bindStatus(target);
    if (changed) {
      this.#invalidateBorrowers();
    }
  }

  disconnectedCallback(): void {
    this.#stopStatus();
    this.#invalidateBorrowers();
    if (this.#ownedFront !== null) {
      const gen = ++this.#closeGen;
      const candidate = this.#ownedFront;
      queueMicrotask(() => {
        if (this.#closeGen !== gen) return;
        if (this.isConnected) return;
        if (this.#ownedFront !== candidate) return;
        this.#stopOwnedAutoConnect();
        this.#ownedFront = null;
        this.#ownedStarted = false;
        if (this.#activeFront === candidate) this.#activeFront = null;
        candidate.close();
      });
    }
  }

  attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (this.#injectedClient !== null) return;
    if (!this.isConnected) {
      if (this.#ownedFront === null) return;
      this.#closeGen++;
      this.#stopOwnedAutoConnect();
      const oldOwned = this.#ownedFront;
      this.#ownedFront = null;
      this.#ownedStarted = false;
      this.#switchActiveFront(null);
      oldOwned.close();
      return;
    }
    // Validate and construct the replacement before mutating `#ownedFront` so an invalid attribute
    // never orphans the previous owned Front or wedges subsequent valid attribute updates.
    const nextOwned = this.#createOwnedFront(true);
    this.#closeGen++;
    this.#stopOwnedAutoConnect();
    const oldOwned = this.#ownedFront;
    this.#ownedFront = nextOwned;
    this.#ownedStarted = true;
    this.#switchActiveFront(nextOwned);
    oldOwned?.close();
  }

  #upgrade(...names: string[]): void {
    for (const name of names) {
      if (!Object.hasOwn(this, name)) continue;
      const value: unknown = Reflect.get(this, name);
      Reflect.deleteProperty(this, name);
      Reflect.set(this, name, value);
    }
  }

  #buildFrontOptions(autoConnect: boolean): CreateFrontOptions {
    const rawUrl = this.getAttribute('url');
    const rawToken = this.getAttribute('token');
    const rawPeriod = this.getAttribute('watch-period-ms');
    return {
      autoConnect,
      ...(rawUrl !== null && rawUrl !== '' ? { baseUrl: rawUrl } : {}),
      ...(rawToken !== null && rawToken !== '' ? { token: rawToken } : {}),
      ...(rawPeriod !== null && rawPeriod !== '' ? { watchPeriodMs: Number(rawPeriod) } : {}),
    };
  }

  #createOwnedFront(autoConnect: boolean): Front {
    return createFront(this.#buildFrontOptions(autoConnect));
  }

  #stopOwnedAutoConnect(): void {
    const stop = this.#ownedAutoConnectStop;
    this.#ownedAutoConnectStop = null;
    stop?.();
  }

  #startOwnedFront(front: Front): void {
    this.#stopOwnedAutoConnect();
    this.#ownedStarted = true;
    const low = front.low as
      | {
          connect?: () => void;
          loadApp?: () => Promise<unknown>;
          app?: { get: () => unknown };
          connection?: { state: { subscribe: (fn: (s: string) => void) => () => void } };
        }
      | undefined;
    if (typeof low?.connect !== 'function') return;
    let appLoading = false;
    let stopped = false;
    const ensureAppLoaded = () => {
      if (stopped || appLoading || low.app?.get() !== null) return;
      if (typeof low.loadApp !== 'function') return;
      appLoading = true;
      void low.loadApp().then(
        () => {
          appLoading = false;
        },
        () => {
          appLoading = false;
        },
      );
    };
    const unsub =
      typeof low.connection?.state?.subscribe === 'function'
        ? low.connection.state.subscribe((connState) => {
            if (connState === 'open') ensureAppLoaded();
          })
        : undefined;
    this.#ownedAutoConnectStop = () => {
      stopped = true;
      unsub?.();
    };
    low.connect();
    ensureAppLoaded();
  }

  #stopStatus(): void {
    this.#statusGen++;
    const stop = this.#statusStop;
    this.#statusStop = null;
    stop?.();
  }

  #bindStatus(front: Front): void {
    this.#stopStatus();
    if (!this.isConnected) return;
    const gen = this.#statusGen;
    const stop = watch(front.status, (status: FrontStatus) => {
      if (this.#statusGen !== gen || !this.isConnected || this.#activeFront !== front) return;
      this.dispatchEvent(
        new CustomEvent<FrontStatus>('vsil-status', {
          detail: status,
          bubbles: true,
          composed: true,
        }),
      );
    });
    if (this.#statusGen !== gen || !this.isConnected || this.#activeFront !== front) {
      stop();
      return;
    }
    this.#statusStop = stop;
  }

  #invalidateBorrowers(): void {
    for (const borrower of [...this.#borrowers]) {
      borrower._invalidateSession(this);
    }
  }

  #switchActiveFront(next: Front | null): void {
    if (next === this.#activeFront) return;
    this.#stopStatus();
    this.#activeFront = next;
    // Synchronously invalidate all borrowing children before exposing the new Front or closing the old one.
    this.#invalidateBorrowers();
    if (this.isConnected && next !== null) {
      this.#bindStatus(next);
    }
  }
}

/**
 * `<vsil-config-select [value="..."]>`:
 * Lists simulation configuration files from `front.configs()` (`simulation: true`), updates the session's
 * `IntentStore.setFile(file)`, and dispatches `vsil-config-change` (`{ file }`) on user selection.
 * Generation guards and `AbortController` block stale responses from an earlier `Front` or superseded load.
 */
export class VsilConfigSelectElement extends Part {
  static override observedAttributes = ['value'];

  #syncingValue = false;
  #authoredValue: string | null = null;
  #pendingValueUpdate: string | null | undefined = undefined;
  readonly #seededIntents = new WeakSet<IntentStore>();
  #applyValueAttr: ((file: string | null) => boolean) | null = null;

  get value(): string {
    return this.getAttribute('value') ?? '';
  }
  set value(file: string | null) {
    const next = file || null;
    this.#authoredValue = next;
    const prevAttr = this.getAttribute('value');
    this.reflectNonEmpty('value', file);
    if (!this.isConnected) {
      this.#pendingValueUpdate = next;
    } else if (prevAttr === this.getAttribute('value')) {
      const applied = this.#applyValueAttr?.(next) ?? false;
      if (!applied) this.#pendingValueUpdate = next;
    }
  }

  constructor() {
    super();
    this.upgrade('value');
  }

  override addEventListener<K extends keyof VsilConfigSelectEventMap>(
    type: K,
    listener: (this: VsilConfigSelectElement, ev: VsilConfigSelectEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, listener, options);
  }

  override removeEventListener<K extends keyof VsilConfigSelectEventMap>(
    type: K,
    listener: (this: VsilConfigSelectElement, ev: VsilConfigSelectEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(type, listener, options);
  }

  override removeAttribute(qualifiedName: string): void {
    if (!this.#syncingValue && qualifiedName.toLowerCase() === 'value') {
      this.#authoredValue = null;
    }
    super.removeAttribute(qualifiedName);
  }

  override attributeChangedCallback(
    name: string,
    before: string | null,
    after: string | null,
  ): void {
    if (name === 'value') {
      if (this.#syncingValue) return;
      this.#authoredValue = after || null;
      if (before === after) return;
      if (!this.isConnected) {
        this.#pendingValueUpdate = this.#authoredValue;
        return;
      }
      const applied = this.#applyValueAttr?.(this.#authoredValue) ?? false;
      if (!applied) this.#pendingValueUpdate = this.#authoredValue;
      return;
    }
    super.attributeChangedCallback(name, before, after);
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
    let pendingValue = this.#pendingValueUpdate;
    this.#pendingValueUpdate = undefined;
    const select = h('select', { disabled: '' }, new Option(uiText('no-configs'), ''));
    root.append(select);
    setData(this, 'configs', 'none');

    let requestSeq = 0;
    let controller: AbortController | null = null;
    let loaded = false;
    let loading = false;
    let availablePaths: string[] = [];

    const abort = () => {
      controller?.abort();
      controller = null;
    };

    const syncValueAttr = (file: string | null) => {
      this.#syncingValue = true;
      try {
        this.reflectNonEmpty('value', file);
      } finally {
        this.#syncingValue = false;
      }
    };

    const syncDisplay = () => {
      if (!alive() || !loaded) return;
      if (availablePaths.length === 0) {
        if (select.value !== '') select.value = '';
        if (this.hasAttribute('value')) syncValueAttr(null);
        if (intentStore.getFile() !== null) intentStore.setFile(null);
        return;
      }
      const currentFile = intentStore.getFile();
      const statusFile = client.status.get().file;
      if (currentFile !== null) {
        if (availablePaths.includes(currentFile)) {
          if (select.value !== currentFile) select.value = currentFile;
          if (this.getAttribute('value') !== currentFile) syncValueAttr(currentFile);
          return;
        }
        // Reconcile unlisted intentStore files back to the valid displayed/fallback choice so display,
        // value attribute, intentStore.getFile(), and POST api/run never diverge.
        const reconciled =
          (select.value && availablePaths.includes(select.value) ? select.value : null) ??
          (statusFile !== null && availablePaths.includes(statusFile) ? statusFile : null) ??
          availablePaths[0]!;
        if (select.value !== reconciled) select.value = reconciled;
        if (this.getAttribute('value') !== reconciled) syncValueAttr(reconciled);
        intentStore.setFile(reconciled);
        return;
      }
      const fallback =
        statusFile !== null && availablePaths.includes(statusFile) ? statusFile : null;
      if (fallback !== null) {
        if (select.value !== fallback) select.value = fallback;
        if (this.getAttribute('value') !== fallback) syncValueAttr(fallback);
      } else {
        if (select.value !== '') select.value = '';
        if (this.hasAttribute('value')) syncValueAttr(null);
      }
    };

    const loadConfigs = () => {
      abort();
      const nextController = new AbortController();
      controller = nextController;
      const seq = ++requestSeq;
      loading = true;
      client.configs({ signal: nextController.signal }).then(
        (list) => {
          if (!alive() || seq !== requestSeq || nextController.signal.aborted) return;
          loading = false;
          loaded = true;
          const simFiles = list.files.filter((entry) => entry.simulation);
          availablePaths = simFiles.map((entry) => entry.path);
          if (availablePaths.length === 0) {
            pendingValue = undefined;
            select.replaceChildren(new Option(uiText('no-configs'), ''));
            select.disabled = true;
            syncValueAttr(null);
            setData(this, 'configs', 'none');
            intentStore.setFile(null);
            return;
          }
          select.replaceChildren(...availablePaths.map((path) => new Option(path, path)));
          select.disabled = false;
          setData(this, 'configs', 'available');

          const isFirstBindForStore = !this.#seededIntents.has(intentStore);
          this.#seededIntents.add(intentStore);
          const explicitAttr =
            pendingValue !== undefined
              ? pendingValue
              : isFirstBindForStore
                ? this.#authoredValue
                : null;
          pendingValue = undefined;
          const intentFile = intentStore.getFile();
          const statusFile = client.status.get().file;
          const chosen =
            (explicitAttr !== null && availablePaths.includes(explicitAttr)
              ? explicitAttr
              : null) ??
            (intentFile !== null && availablePaths.includes(intentFile) ? intentFile : null) ??
            (statusFile !== null && availablePaths.includes(statusFile) ? statusFile : null) ??
            availablePaths[0]!;
          select.value = chosen;
          syncValueAttr(chosen);
          intentStore.setFile(chosen);
        },
        () => {
          if (!alive() || seq !== requestSeq || nextController.signal.aborted) return;
          loading = false;
        },
      );
    };

    select.addEventListener('change', () => {
      if (!alive()) return;
      const file = select.value || null;
      syncValueAttr(file);
      intentStore.setFile(file);
      if (alive() && this.isConnected) {
        this.dispatchEvent(
          new CustomEvent<{ readonly file: string | null }>('vsil-config-change', {
            detail: { file },
            bubbles: true,
            composed: true,
          }),
        );
      }
    });

    this.#applyValueAttr = (nextFile: string | null): boolean => {
      if (!alive()) return false;
      if (loaded) {
        if (nextFile !== null && availablePaths.includes(nextFile)) {
          select.value = nextFile;
          if (this.getAttribute('value') !== nextFile) syncValueAttr(nextFile);
          intentStore.setFile(nextFile);
        } else if (nextFile === null) {
          intentStore.setFile(null);
          syncDisplay();
        } else {
          syncDisplay();
        }
      } else {
        pendingValue = nextFile;
        intentStore.setFile(nextFile);
      }
      return true;
    };

    loadConfigs();

    this.own(
      watch(client.status, (status) => {
        if (status.link === 'online' && !loaded && !loading) {
          loadConfigs();
        } else {
          syncDisplay();
        }
      }),
    );

    this.own(intentStore.subscribe(syncDisplay));

    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (select.disabled && first && first.value === '') {
          first.textContent = uiText('no-configs');
        }
      }),
    );

    this.own(() => {
      requestSeq++;
      abort();
      this.#applyValueAttr = null;
      syncValueAttr(this.#authoredValue);
      setData(this, 'configs', null);
    });
  }
}
