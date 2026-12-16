// Session provider (`<vsil-session>`) and simulation configuration selector (`<vsil-config-select>`).
// Runtime imports come strictly from `../index` (externalized by `build-elements.mjs`).
import { createFront, onUiTextChange, uiText, watch } from '../index';
import type { CreateFrontOptions, Front, FrontStatus } from '../index';
import type { VsilConfigSelectEventMap, VsilSessionEventMap } from './contracts';
import { intentFileEpoch, intentFor } from './page-intent';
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
  #frontGen = 0;
  #clientGen = 0;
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
    const clientGen = ++this.#clientGen;
    if (next !== null) {
      this.#closeGen++;
      this.#frontGen++;
      this.#stopOwnedAutoConnect();
      this.#injectedClient = next;
      const oldOwned = this.#ownedFront;
      this.#ownedFront = null;
      this.#ownedStarted = false;
      this.#switchActiveFront(next);
      if (oldOwned !== null && oldOwned !== next) oldOwned.close();
    } else if (this.isConnected) {
      const created = this.#createOwnedFront(true);
      if (this.#clientGen !== clientGen) {
        created.close();
        return;
      }
      if (!this.isConnected) {
        this.#closeGen++;
        this.#frontGen++;
        this.#stopOwnedAutoConnect();
        this.#injectedClient = null;
        this.#switchActiveFront(null);
        created.close();
        return;
      }
      this.#closeGen++;
      this.#frontGen++;
      this.#stopOwnedAutoConnect();
      this.#injectedClient = null;
      this.#ownedFront = created;
      this.#ownedStarted = true;
      this.#switchActiveFront(created);
    } else {
      this.#closeGen++;
      this.#frontGen++;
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

  /** @internal Returns this session's `IntentStore` without lazily creating a `Front`. */
  _peekIntent(): IntentStore | null {
    const existing = this.#injectedClient ?? this.#ownedFront;
    return existing !== null ? intentFor(existing) : null;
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
    const gen = ++this.#frontGen;
    let target: Front;
    if (this.#injectedClient !== null) {
      target = this.#injectedClient;
    } else if (this.#ownedFront !== null) {
      target = this.#ownedFront;
      if (!this.#ownedStarted) {
        this.#startOwnedFront(target);
        if (
          this.#frontGen !== gen ||
          !this.isConnected ||
          this.#injectedClient !== null ||
          this.#ownedFront !== target
        ) {
          return;
        }
      }
    } else {
      target = this.#createOwnedFront(true);
      if (this.#frontGen !== gen || !this.isConnected || this.#injectedClient !== null) {
        target.close();
        return;
      }
      this.#ownedFront = target;
      this.#ownedStarted = true;
    }
    const changed = target !== this.#activeFront;
    this.#activeFront = target;
    this.#bindStatus(target);
    if (changed && this.#frontGen === gen && this.isConnected && this.#activeFront === target) {
      this.#invalidateBorrowers();
    }
  }

  disconnectedCallback(): void {
    this.#frontGen++;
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
      this.#frontGen++;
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
    const gen = ++this.#frontGen;
    const nextOwned = this.#createOwnedFront(true);
    if (this.#frontGen !== gen || !this.isConnected || this.#injectedClient !== null) {
      nextOwned.close();
      return;
    }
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
      if (
        stopped ||
        appLoading ||
        !this.isConnected ||
        this.#ownedFront !== front ||
        low.app?.get() !== null
      ) {
        return;
      }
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
    const gen = this.#frontGen;
    this.#stopStatus();
    this.#activeFront = next;
    // Synchronously invalidate all borrowing children before exposing the new Front or closing the old one.
    this.#invalidateBorrowers();
    if (this.#frontGen === gen && this.isConnected && next !== null && this.#activeFront === next) {
      this.#bindStatus(next);
    }
  }
}

interface ConfigPickerHandle {
  readonly applyOptions: (paths: readonly string[]) => void;
  readonly syncDisplay: () => void;
}

interface FrontConfigListState {
  readonly client: Front;
  readonly pickers: Set<ConfigPickerHandle>;
  requestSeq: number;
  appliedSeq: number;
  loaded: boolean;
  availablePaths: readonly string[];
  lastValidFile: string | null;
}

/**
 * Single authoritative owner of simulation config lists and unlisted-file reconciliation per `IntentStore`.
 * Individual `<vsil-config-select>` instances render from this owner and never write back to `IntentStore`
 * inside display-sync subscribers, preventing mutual oscillation when multiple pickers share a session.
 */
class ConfigListOwner {
  readonly #store: IntentStore;
  readonly #fronts = new Map<Front, FrontConfigListState>();
  #activeFront: FrontConfigListState | null = null;
  #unsub: (() => void) | null = null;

  constructor(store: IntentStore) {
    this.#store = store;
    this.#unsub = store.subscribe(() => this.#reconcileIntent());
  }

  register(client: Front, picker: ConfigPickerHandle): FrontConfigListState {
    let state = this.#fronts.get(client);
    if (!state) {
      state = {
        client,
        pickers: new Set(),
        requestSeq: 0,
        appliedSeq: 0,
        loaded: false,
        availablePaths: [],
        lastValidFile: null,
      };
      this.#fronts.set(client, state);
    }
    state.pickers.add(picker);
    return state;
  }

  unregister(client: Front, picker: ConfigPickerHandle): void {
    const state = this.#fronts.get(client);
    if (!state) return;
    state.pickers.delete(picker);
    let activeChanged = false;
    if (state.pickers.size === 0) {
      this.#fronts.delete(client);
      if (this.#activeFront === state) {
        this.#activeFront = null;
        for (const candidate of this.#fronts.values()) {
          if (candidate.loaded) {
            this.#activeFront = candidate;
            activeChanged = true;
            break;
          }
        }
      }
    }
    if (this.#fronts.size === 0) {
      this.#unsub?.();
      this.#unsub = null;
      configOwnersByStore.delete(this.#store);
      return;
    }
    if (activeChanged) {
      this.#reconcileIntent();
    }
  }

  applyResponse(
    state: FrontConfigListState,
    seq: number,
    availablePaths: readonly string[],
    explicitAttr: string | null,
  ): void {
    if (this.#fronts.get(state.client) !== state) return;
    if (seq < state.appliedSeq) return;
    state.appliedSeq = seq;
    state.loaded = true;
    state.availablePaths = availablePaths;
    this.#activeFront = state;

    for (const picker of [...state.pickers]) {
      picker.applyOptions(availablePaths);
    }

    if (availablePaths.length === 0) {
      state.lastValidFile = null;
      if (this.#store.getFile() !== null) {
        this.#store.setFile(null);
      }
      for (const picker of [...state.pickers]) {
        picker.syncDisplay();
      }
      return;
    }

    const intentFile = this.#store.getFile();
    const statusFile = state.client.status.get().file;
    const chosen =
      (explicitAttr !== null && availablePaths.includes(explicitAttr) ? explicitAttr : null) ??
      (intentFile !== null && availablePaths.includes(intentFile) ? intentFile : null) ??
      (statusFile !== null && availablePaths.includes(statusFile) ? statusFile : null) ??
      availablePaths[0]!;
    state.lastValidFile = chosen;
    if (this.#store.getFile() !== chosen) {
      this.#store.setFile(chosen);
    }
    for (const picker of [...state.pickers]) {
      picker.syncDisplay();
    }
  }

  #reconcileIntent(): void {
    const state = this.#activeFront;
    if (!state || !state.loaded) return;
    const currentFile = this.#store.getFile();
    if (currentFile === null) return;
    if (state.availablePaths.length === 0) {
      state.lastValidFile = null;
      this.#store.setFile(null);
      return;
    }
    if (state.availablePaths.includes(currentFile)) {
      state.lastValidFile = currentFile;
      return;
    }
    const statusFile = state.client.status.get().file;
    const reconciled =
      (state.lastValidFile !== null && state.availablePaths.includes(state.lastValidFile)
        ? state.lastValidFile
        : null) ??
      (statusFile !== null && state.availablePaths.includes(statusFile) ? statusFile : null) ??
      state.availablePaths[0]!;
    state.lastValidFile = reconciled;
    this.#store.setFile(reconciled);
  }
}

const configOwnersByStore = new WeakMap<IntentStore, ConfigListOwner>();

function configOwnerFor(store: IntentStore): ConfigListOwner {
  let owner = configOwnersByStore.get(store);
  if (!owner) {
    owner = new ConfigListOwner(store);
    configOwnersByStore.set(store, owner);
  }
  return owner;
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
  #pendingTargetStore: IntentStore | null = null;
  #pendingTargetEpoch = 0;
  #connectStore: IntentStore | null = null;
  #connectEpoch = 0;
  readonly #seededIntents = new WeakSet<IntentStore>();
  #applyValueAttr: ((file: string | null) => boolean) | null = null;

  #recordPendingValue(next: string | null): void {
    this.#pendingValueUpdate = next;
    if (this.isConnected) {
      const store = this.peekIntentStore();
      this.#pendingTargetStore = store;
      this.#pendingTargetEpoch = store !== null ? intentFileEpoch(store) : 0;
    } else {
      this.#pendingTargetStore = null;
      this.#pendingTargetEpoch = 0;
    }
  }

  get value(): string {
    return this.getAttribute('value') ?? '';
  }
  set value(file: string | null) {
    const next = file || null;
    this.#authoredValue = next;
    this.#syncingValue = true;
    try {
      this.reflectNonEmpty('value', file);
    } finally {
      this.#syncingValue = false;
    }
    if (!this.isConnected) {
      this.#recordPendingValue(next);
    } else {
      const applied = this.#applyValueAttr?.(next) ?? false;
      if (!applied) this.#recordPendingValue(next);
    }
  }

  constructor() {
    super();
    this.upgrade('value');
  }

  protected override onScheduleBind(): void {
    const store = this.peekIntentStore();
    this.#connectStore = store;
    this.#connectEpoch = store !== null ? intentFileEpoch(store) : 0;
    if (this.#pendingValueUpdate !== undefined && this.#pendingTargetStore !== store) {
      this.#pendingTargetStore = store;
      this.#pendingTargetEpoch = this.#connectEpoch;
    }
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
    const isValueAttr = !this.#syncingValue && qualifiedName.toLowerCase() === 'value';
    if (isValueAttr) {
      this.#authoredValue = null;
    }
    const hadAttr = this.hasAttribute(qualifiedName);
    super.removeAttribute(qualifiedName);
    if (isValueAttr && !hadAttr) {
      if (!this.isConnected) {
        this.#recordPendingValue(null);
      } else {
        const applied = this.#applyValueAttr?.(null) ?? false;
        if (!applied) this.#recordPendingValue(null);
      }
    }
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
        this.#recordPendingValue(this.#authoredValue);
        return;
      }
      const applied = this.#applyValueAttr?.(this.#authoredValue) ?? false;
      if (!applied) this.#recordPendingValue(this.#authoredValue);
      return;
    }
    super.attributeChangedCallback(name, before, after);
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
    const rawPending = this.#pendingValueUpdate;
    const pendingStore = this.#pendingTargetStore;
    const pendingSnapEpoch = this.#pendingTargetEpoch;
    this.#pendingValueUpdate = undefined;
    this.#pendingTargetStore = null;
    this.#pendingTargetEpoch = 0;

    const currentEpochNow = intentFileEpoch(intentStore);
    const pendingSuperseded =
      rawPending !== undefined &&
      pendingStore === intentStore &&
      pendingSnapEpoch !== currentEpochNow;
    let pendingValue = pendingSuperseded ? undefined : rawPending;
    let pendingEpoch =
      pendingValue !== undefined
        ? pendingStore === intentStore
          ? pendingSnapEpoch
          : currentEpochNow
        : currentEpochNow;
    const bindEpoch = this.#connectStore === intentStore ? this.#connectEpoch : currentEpochNow;

    if (pendingValue === null) {
      pendingEpoch = intentFileEpoch(intentStore) + 1;
      intentStore.setFile(null);
      if (!alive()) return;
    }

    const select = h('select', { disabled: '' }, new Option(uiText('no-configs'), ''));
    root.append(select);
    setData(this, 'configs', 'none');

    let controller: AbortController | null = null;
    let loaded = false;
    let loading = false;
    let localSeq = 0;
    let availablePaths: readonly string[] = [];

    const abort = () => {
      const prev = controller;
      controller = null;
      prev?.abort();
    };

    const syncValueAttr = (file: string | null) => {
      this.#syncingValue = true;
      try {
        this.reflectNonEmpty('value', file);
      } finally {
        this.#syncingValue = false;
      }
    };

    // Display-only projection: never writes back to `intentStore` so multiple pickers cannot oscillate.
    const syncDisplay = () => {
      if (!alive() || !loaded) return;
      if (availablePaths.length === 0) {
        if (select.value !== '') select.value = '';
        if (this.hasAttribute('value')) syncValueAttr(null);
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
        const displayed =
          (select.value && availablePaths.includes(select.value) ? select.value : null) ??
          (statusFile !== null && availablePaths.includes(statusFile) ? statusFile : null) ??
          availablePaths[0]!;
        if (select.value !== displayed) select.value = displayed;
        if (this.getAttribute('value') !== displayed) syncValueAttr(displayed);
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

    const applyOptions = (paths: readonly string[]) => {
      if (!alive()) return;
      loaded = true;
      availablePaths = paths;
      if (availablePaths.length === 0) {
        pendingValue = undefined;
        select.replaceChildren(new Option(uiText('no-configs'), ''));
        select.disabled = true;
        syncValueAttr(null);
        setData(this, 'configs', 'none');
        return;
      }
      select.replaceChildren(...availablePaths.map((path) => new Option(path, path)));
      select.disabled = false;
      setData(this, 'configs', 'available');
    };

    const owner = configOwnerFor(intentStore);
    const handle: ConfigPickerHandle = { applyOptions, syncDisplay };
    const frontState = owner.register(client, handle);

    const loadConfigs = () => {
      abort();
      const nextController = new AbortController();
      controller = nextController;
      const myLocalSeq = ++localSeq;
      const sharedSeq = ++frontState.requestSeq;
      loading = true;
      client.configs({ signal: nextController.signal }).then(
        (list) => {
          if (!alive() || myLocalSeq !== localSeq || nextController.signal.aborted) return;
          loading = false;
          const simPaths = list.files
            .filter((entry) => entry.simulation)
            .map((entry) => entry.path);
          const isFirstBindForStore = !this.#seededIntents.has(intentStore);
          this.#seededIntents.add(intentStore);
          const currentEpoch = intentFileEpoch(intentStore);
          const explicitAttr =
            pendingValue !== undefined
              ? pendingEpoch === currentEpoch
                ? pendingValue
                : null
              : !pendingSuperseded && isFirstBindForStore && bindEpoch === currentEpoch
                ? this.#authoredValue
                : null;
          pendingValue = undefined;
          owner.applyResponse(frontState, sharedSeq, simPaths, explicitAttr);
        },
        () => {
          if (!alive() || myLocalSeq !== localSeq || nextController.signal.aborted) return;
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
        pendingEpoch = intentFileEpoch(intentStore) + 1;
        intentStore.setFile(nextFile);
        if (!alive()) return true;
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
      localSeq++;
      abort();
      owner.unregister(client, handle);
      this.#applyValueAttr = null;
      syncValueAttr(this.#authoredValue);
      setData(this, 'configs', null);
    });
  }
}
