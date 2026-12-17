// Session provider (`<vsil-session>`) and simulation configuration selector (`<vsil-config-select>`).
// Runtime imports come strictly from `../index` (externalized by `build-elements.mjs`).
import {
  createFront,
  createLaunchDraft,
  createSpeedPreference,
  onUiTextChange,
  uiText,
  watch,
} from '../index';
import type {
  CreateFrontOptions,
  DraftSpeed,
  Front,
  FrontStatus,
  LaunchDraft,
  LaunchDraftSnapshot,
  Readable,
  SpeedPreference,
  SubscribeOptions,
} from '../index';
import type { VsilConfigSelectEventMap, VsilSessionEventMap } from './contracts';
import { Part, canonicalHandle, launchOwner, findSessionHost, h, setData } from './part';
import type { SessionHost, SessionInvalidationScope, VsilPartElement } from './part';

interface ClosingSession {
  draft: LaunchDraft | null;
  speed: SpeedPreference | null;
}

interface FixedDraftEntry {
  readonly draft: LaunchDraft;
  refs: number;
}

/**
 * Forwarding `Readable<DraftSpeed | null>` backed by whichever `SpeedPreference` is currently active on
 * `<vsil-session>`. Releases its upstream subscription whenever it has zero subscribers, preventing leaks.
 */
class PreferredSpeedProxy implements Readable<DraftSpeed | null> {
  #source: SpeedPreference | null = null;
  #upstreamStop: (() => void) | null = null;
  readonly #listeners = new Set<(value: DraftSpeed | null) => void>();
  #emitGen = 0;

  setSource(next: SpeedPreference | null): void {
    if (next === this.#source) return;
    const prevVal = this.get();
    this.#stopUpstream();
    this.#source = next;
    if (this.#listeners.size > 0) this.#startUpstream();
    const nextVal = this.get();
    if (!Object.is(prevVal, nextVal)) this.#emit(nextVal);
  }

  get = (): DraftSpeed | null => this.#source?.preferred.get() ?? null;

  subscribe = (
    listener: (value: DraftSpeed | null) => void,
    options?: SubscribeOptions,
  ): (() => void) => {
    const signal = options?.signal;
    if (signal?.aborted) return () => undefined;
    let active = true;
    const onAbort = () => unsub();
    const fn = (value: DraftSpeed | null) => {
      if (active) listener(value);
    };
    const unsub = (): void => {
      if (!active) return;
      active = false;
      this.#listeners.delete(fn);
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
      if (this.#listeners.size === 0) this.#stopUpstream();
    };
    this.#listeners.add(fn);
    if (this.#listeners.size === 1) this.#startUpstream();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (options?.immediate) {
      try {
        if (active) listener(this.get());
      } catch (error) {
        unsub();
        throw error;
      }
    }
    return unsub;
  };

  #startUpstream(): void {
    this.#stopUpstream();
    if (this.#source === null) return;
    this.#upstreamStop = this.#source.preferred.subscribe((value) => this.#emit(value));
  }

  #stopUpstream(): void {
    const stop = this.#upstreamStop;
    this.#upstreamStop = null;
    stop?.();
  }

  #emit(value: DraftSpeed | null): void {
    const gen = ++this.#emitGen;
    for (const listener of [...this.#listeners]) {
      if (this.#emitGen !== gen) return;
      if (this.#listeners.has(listener)) listener(value);
    }
  }
}

/**
 * `<vsil-session [url="..."] [token="..."] [watch-period-ms="100"] [file="..."] [file-mode="selector"]>`:
 * Scopes a `Front` connection, one default element-owned `LaunchDraft`, and one default `SpeedPreference` to all
 * descendant `<vsil-*>` elements. An externally injected `.client`, `.draft`, or `.speedPreference` takes priority
 * and is never closed/disposed by this element; otherwise owned resources are created lazily and disposed after a
 * microtask re-check on disconnect (protecting same-turn DOM moves and React StrictMode remounts).
 */
export class VsilSessionElement extends HTMLElement implements SessionHost {
  static observedAttributes = ['url', 'token', 'watch-period-ms', 'file', 'file-mode'];

  #injectedClient: Front | null = null;
  #ownedFront: Front | null = null;
  #ownedStarted = false;
  #ownedAutoConnectStop: (() => void) | null = null;
  #activeFront: Front | null = null;
  #statusStop: (() => void) | null = null;
  #statusGen = 0;
  #frontGen = 0;
  #clientGen = 0;
  // Disposal listeners may inspect retiring values without creating a replacement.
  #closing: ClosingSession | null = null;

  #injectedDraft: LaunchDraft | null = null;
  #ownedDraft: LaunchDraft | null = null;
  #ownedDraftFront: Front | null = null;
  #draftGen = 0;

  #injectedSpeedPref: SpeedPreference | null = null;
  #ownedSpeedPref: SpeedPreference | null = null;
  #ownedSpeedPrefFront: Front | null = null;
  #speedPrefGen = 0;
  #idleCheckUnbind: (() => void) | null = null;

  /** Persists across `.client` swaps and attribute updates once enabled by `<vsil-config-select>` or `file-mode="selector"`. */
  #selectorModeEnabled = false;

  #preferredSpeedProxy = new PreferredSpeedProxy();
  readonly #fixedDrafts = new Map<string, FixedDraftEntry>();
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

  /**
   * Active `LaunchDraft` for this session: returns an explicitly injected `.draft`, or lazily creates one owned
   * `LaunchDraft` per `<vsil-session>` instance. Setting `.draft` to a shared `LaunchDraft` lets multiple
   * `<vsil-session>` hosts share one draft explicitly (non-owned `.draft` is never disposed).
   */
  get draft(): LaunchDraft {
    if (this.#injectedDraft !== null) return this.#injectedDraft;
    return this.#closing?.draft ?? this.#ensureOwnedDraft(this.front);
  }
  set draft(value: LaunchDraft | null) {
    const next = canonicalHandle(value);
    if (next === this.#injectedDraft || (next !== null && next === this.#ownedDraft)) return;
    const gen = ++this.#draftGen;
    this.#injectedDraft = next;
    this.#disposeOwnedDraft();
    if (this.#draftGen !== gen) return;
    this.#syncIdleCheckBinding();
    if (this.#draftGen !== gen) return;
    this.#invalidateBorrowers('draft');
  }

  /**
   * Active `SpeedPreference` for this session: returns an explicitly injected `.speedPreference`, or lazily creates
   * one owned `SpeedPreference` per `<vsil-session>` instance.
   */
  get speedPreference(): SpeedPreference {
    if (this.#injectedSpeedPref !== null) return this.#injectedSpeedPref;
    return this.#closing?.speed ?? this.#ensureOwnedSpeedPref(this.front);
  }
  set speedPreference(value: SpeedPreference | null) {
    const next = canonicalHandle(value);
    if (next === this.#injectedSpeedPref || (next !== null && next === this.#ownedSpeedPref))
      return;
    const gen = ++this.#speedPrefGen;
    this.#injectedSpeedPref = next;
    this.#disposeOwnedSpeedPref();
    if (this.#speedPrefGen !== gen) return;
    this.#syncIdleCheckBinding();
    if (this.#speedPrefGen !== gen) return;
    this.#invalidateBorrowers('speed');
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
        this.#frontGen++;
        this.#stopOwnedAutoConnect();
        this.#injectedClient = null;
        this.#switchActiveFront(null);
        created.close();
        return;
      }
      this.#frontGen++;
      this.#stopOwnedAutoConnect();
      this.#injectedClient = null;
      this.#ownedFront = created;
      this.#ownedStarted = true;
      this.#switchActiveFront(created);
    } else {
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

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('file');
    else this.setAttribute('file', String(value));
  }

  get fileMode(): string {
    return this.getAttribute('file-mode') ?? '';
  }
  set fileMode(value: string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('file-mode');
    else this.setAttribute('file-mode', String(value));
  }

  constructor() {
    super();
    this.#upgrade(
      'client',
      'draft',
      'speedPreference',
      'url',
      'token',
      'watchPeriodMs',
      'file',
      'fileMode',
    );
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

  /** @internal Returns the active `LaunchDraft` without lazily creating an owned `Front`. */
  _peekDraft(): LaunchDraft | null {
    if (this.#injectedDraft !== null) return this.#injectedDraft;
    if (this.#ownedDraft !== null && !this.#ownedDraft.get().disposed) return this.#ownedDraft;
    return null;
  }

  /** @internal Inspect the binding without creating a replacement during disposal. */
  _peekSpeedPreference(): SpeedPreference | null {
    return this.#injectedSpeedPref ?? this.#ownedSpeedPref;
  }

  /** @internal Returns the currently bound `Front` without lazily creating an owned `Front`. */
  _peekFront(): Front | null {
    return this.#injectedClient ?? this.#activeFront ?? this.#ownedFront;
  }

  /** @internal Persistently promotes this session's default draft to `'selector'` mode synchronously. */
  _enableSelectorMode(): void {
    this.#selectorModeEnabled = true;
    if (this.#injectedDraft !== null) {
      const currentFront = this._peekFront();
      const draftOwner = launchOwner(this.#injectedDraft);
      if (currentFront === null || draftOwner !== currentFront) {
        return;
      }
      this.#injectedDraft.enableSelectorMode({ initialFilePolicy: 'default' });
      return;
    }
    if (this.#ownedDraft !== null && !this.#ownedDraft.get().disposed) {
      this.#ownedDraft.enableSelectorMode({ initialFilePolicy: 'default' });
    }
  }

  /**
   * @internal Borrows a ref-counted session-scoped fixed-file `LaunchDraft` for a child element with an explicit
   * `file` attribute differing from the session's draft. Disposed when borrowers reach 0, on `.client` swap, or on
   * session disconnect.
   */
  _borrowFixedDraft(file: string): { readonly draft: LaunchDraft; readonly release: () => void } {
    const front = this.front;
    // Ensure SpeedPreference exists so fixed-file drafts respect the session's preferred speed.
    this.#ensureOwnedSpeedPref(front);
    let entry = this.#fixedDrafts.get(file);
    if (!entry) {
      const draft = createLaunchDraft(front, {
        mode: 'fixed',
        file,
        loadScenarios: 'on-demand',
        preferredSpeed: this.#preferredSpeedProxy,
      });
      entry = { draft, refs: 0 };
      this.#fixedDrafts.set(file, entry);
    }
    entry.refs += 1;
    let released = false;
    return {
      draft: entry.draft,
      release: () => {
        if (released) return;
        released = true;
        entry!.refs -= 1;
        if (entry!.refs <= 0 && this.#fixedDrafts.get(file) === entry) {
          this.#fixedDrafts.delete(file);
          entry!.draft.dispose();
        }
      },
    };
  }

  /** @internal Registers a descendant `VsilPartElement` borrowing this session's `Front`. */
  _registerBorrower(part: VsilPartElement): () => void {
    this.#borrowers.add(part);
    return () => {
      this.#borrowers.delete(part);
    };
  }

  connectedCallback(): void {
    this.#closing = null;
    if (this.getAttribute('file-mode') === 'selector' || this.#hasDirectConfigSelect()) {
      this.#selectorModeEnabled = true;
    }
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
    if (
      this.#selectorModeEnabled &&
      this.#ownedDraft !== null &&
      !this.#ownedDraft.get().disposed
    ) {
      this.#ownedDraft.enableSelectorMode({ initialFilePolicy: 'default' });
    }
    if (changed && this.#frontGen === gen && this.isConnected && this.#activeFront === target) {
      this.#invalidateBorrowers();
    }
  }

  disconnectedCallback(): void {
    this.#frontGen++;
    this.#stopStatus();
    this.#invalidateBorrowers();
    const closing: ClosingSession = { draft: null, speed: null };
    this.#closing = closing;
    const detached = () => this.#closing === closing && !this.isConnected;
    queueMicrotask(() => {
      if (!detached()) return;
      try {
        this.#disposeAllFixedDrafts();
        // Reads during disposal see the retiring value. A listener can also
        // request the other resource for the first time. Retire that one too.
        while (detached() && (this.#ownedDraft || this.#ownedSpeedPref || this.#ownedFront)) {
          if (this.#ownedDraft) {
            closing.draft = this.#ownedDraft;
            this.#disposeOwnedDraft();
          }
          if (detached() && this.#ownedSpeedPref) {
            closing.speed = this.#ownedSpeedPref;
            this.#disposeOwnedSpeedPref();
          }
          if (detached() && this.#ownedFront) {
            const front = this.#ownedFront;
            closing.draft = null;
            closing.speed = null;
            this.#stopOwnedAutoConnect();
            this.#ownedFront = null;
            this.#ownedStarted = false;
            if (this.#activeFront === front) this.#activeFront = null;
            front.close();
          }
        }
        if (!detached()) return;
        this.#unbindIdleCheck();
      } finally {
        if (this.#closing === closing) this.#closing = null;
      }
    });
  }

  attributeChangedCallback(name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (name === 'file-mode') {
      if (after === 'selector') this._enableSelectorMode();
      return;
    }
    if (name === 'file') {
      if (this.#injectedDraft === null) {
        this.#disposeOwnedDraft();
        this.#syncIdleCheckBinding();
        this.#invalidateBorrowers('draft');
      }
      return;
    }
    if (this.#injectedClient !== null) return;
    if (!this.isConnected) {
      if (this.#ownedFront === null) return;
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
    this.#stopOwnedAutoConnect();
    const oldOwned = this.#ownedFront;
    this.#ownedFront = nextOwned;
    this.#ownedStarted = true;
    this.#switchActiveFront(nextOwned);
    oldOwned?.close();
  }

  #hasDirectConfigSelect(): boolean {
    for (const el of this.querySelectorAll('vsil-config-select')) {
      const part = el as HTMLElement & { client?: Front | null; draft?: LaunchDraft | null };
      if (part.client != null || part.draft != null) continue;
      if (findSessionHost(el as HTMLElement) === this) return true;
    }
    return false;
  }

  #syncPreferredSpeedProxy(front: Front | null = this._peekFront()): void {
    const injected = this.#injectedSpeedPref;
    if (injected !== null) {
      const owner = launchOwner(injected);
      const compatible = front !== null && owner === front;
      this.#preferredSpeedProxy.setSource(compatible ? injected : null);
      return;
    }
    this.#preferredSpeedProxy.setSource(this.#ownedSpeedPref);
  }

  #ensureOwnedSpeedPref(front: Front): SpeedPreference {
    if (this.#injectedSpeedPref !== null) {
      this.#syncPreferredSpeedProxy(front);
      return this.#injectedSpeedPref;
    }
    if (
      this.#ownedSpeedPref !== null &&
      this.#ownedSpeedPrefFront === front &&
      !this.#ownedSpeedPref.get().disposed
    ) {
      return this.#ownedSpeedPref;
    }
    this.#disposeOwnedSpeedPref();
    if (this.#injectedSpeedPref !== null) {
      this.#syncPreferredSpeedProxy(front);
      return this.#injectedSpeedPref;
    }
    const created = createSpeedPreference(front);
    this.#ownedSpeedPref = created;
    this.#ownedSpeedPrefFront = front;
    this.#syncPreferredSpeedProxy(front);
    this.#syncIdleCheckBinding();
    return created;
  }

  #ensureOwnedDraft(front: Front): LaunchDraft {
    if (this.#injectedDraft !== null) return this.#injectedDraft;
    if (
      this.#ownedDraft !== null &&
      this.#ownedDraftFront === front &&
      !this.#ownedDraft.get().disposed
    ) {
      if (this.#selectorModeEnabled || this.getAttribute('file-mode') === 'selector') {
        this.#selectorModeEnabled = true;
        this.#ownedDraft.enableSelectorMode({ initialFilePolicy: 'default' });
      }
      return this.#ownedDraft;
    }
    this.#disposeOwnedDraft();
    if (!this.#closing?.speed) this.#ensureOwnedSpeedPref(front);
    const fixedFile = this.getAttribute('file') || null;
    const wantsSelector =
      this.#selectorModeEnabled ||
      this.getAttribute('file-mode') === 'selector' ||
      this.#hasDirectConfigSelect();
    if (wantsSelector) this.#selectorModeEnabled = true;
    const mode = fixedFile !== null ? 'fixed' : wantsSelector ? 'selector' : 'server-default';
    const created = createLaunchDraft(front, {
      mode,
      ...(fixedFile !== null ? { file: fixedFile } : {}),
      ...(mode === 'selector' ? { initialFilePolicy: 'default' } : {}),
      loadScenarios: 'on-demand',
      preferredSpeed: this.#preferredSpeedProxy,
    });
    this.#ownedDraft = created;
    this.#ownedDraftFront = front;
    this.#syncIdleCheckBinding();
    return created;
  }

  #unbindIdleCheck(): void {
    const unbind = this.#idleCheckUnbind;
    this.#idleCheckUnbind = null;
    unbind?.();
  }

  #syncIdleCheckBinding(): void {
    this.#unbindIdleCheck();
    // Never overwrite or unbind caller-owned idleCheck wiring on an externally injected SpeedPreference.
    if (this.#injectedSpeedPref !== null) return;
    const ownedPref = this.#ownedSpeedPref;
    const activeDraft = this.#injectedDraft ?? this.#ownedDraft;
    if (
      ownedPref &&
      !ownedPref.get().disposed &&
      activeDraft &&
      this.#ownedSpeedPrefFront !== null &&
      launchOwner(activeDraft) === this.#ownedSpeedPrefFront &&
      !activeDraft.get().disposed
    ) {
      this.#idleCheckUnbind = ownedPref.bindIdleCheck(activeDraft);
    }
  }

  #disposeOwnedDraft(): void {
    this.#unbindIdleCheck();
    const prev = this.#ownedDraft;
    this.#ownedDraft = null;
    this.#ownedDraftFront = null;
    prev?.dispose();
  }

  #disposeOwnedSpeedPref(): void {
    this.#unbindIdleCheck();
    const prev = this.#ownedSpeedPref;
    this.#ownedSpeedPref = null;
    this.#ownedSpeedPrefFront = null;
    this.#syncPreferredSpeedProxy();
    prev?.dispose();
  }

  #disposeAllFixedDrafts(): void {
    if (this.#fixedDrafts.size === 0) return;
    const entries = [...this.#fixedDrafts.values()];
    this.#fixedDrafts.clear();
    for (const entry of entries) entry.draft.dispose();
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

  #invalidateBorrowers(scope: SessionInvalidationScope = 'all'): void {
    for (const borrower of [...this.#borrowers]) {
      borrower._invalidateSession(this, scope);
    }
  }

  #switchActiveFront(next: Front | null): void {
    if (next === this.#activeFront) return;
    // Keep a pending disconnect retirement, but never expose its old values
    // to a listener that changes the connection during disposal.
    if (this.#closing) {
      this.#closing.draft = null;
      this.#closing.speed = null;
    }
    const gen = this.#frontGen;
    this.#stopStatus();
    this.#activeFront = next;
    // Detach the whole previous scope before disposal can synchronously move
    // the host or create a replacement. No old callback owns the new scope.
    const draft = this.#ownedDraft;
    const speed = this.#ownedSpeedPref;
    const fixed = [...this.#fixedDrafts.values()];
    this.#ownedDraft = null;
    this.#ownedDraftFront = null;
    this.#ownedSpeedPref = null;
    this.#ownedSpeedPrefFront = null;
    this.#fixedDrafts.clear();
    this.#preferredSpeedProxy = new PreferredSpeedProxy();
    this.#unbindIdleCheck();
    this.#invalidateBorrowers();
    draft?.dispose();
    speed?.dispose();
    for (const entry of fixed) entry.draft.dispose();
    if (this.#frontGen === gen && this.isConnected && next !== null && this.#activeFront === next) {
      this.#bindStatus(next);
    }
  }
}

/**
 * `<vsil-config-select [value="..."]>`:
 * Binds to a `LaunchDraft` (`configs`, `file`, `fileStatus`), renders the server's simulation configuration files
 * without any extra placeholder option (using `select.selectedIndex = -1` when `file === null`), and dispatches
 * `vsil-config-change` (`{ file }`) on user selection. Never falls back silently to `status.file` or `files[0]`.
 */
export class VsilConfigSelectElement extends Part {
  static override observedAttributes = ['value'];

  #draft: LaunchDraft | null = null;
  #syncingValue = false;
  #authoredValue: string | null = null;
  #pendingValueUpdate: string | null | undefined = undefined;
  #pendingTargetDraft: LaunchDraft | null = null;
  #pendingTargetRevision = 0;
  readonly #seededDrafts = new WeakSet<LaunchDraft>();
  #applyValueAttr: ((file: string | null) => boolean) | null = null;

  #peekTargetDraft(): LaunchDraft | null {
    const host = this.client === null ? findSessionHost(this) : null;
    const front = this.client ?? host?._peekFront();
    const draft = this.#draft ?? host?._peekDraft();
    return front && draft && launchOwner(draft) === front ? draft : null;
  }

  #recordPendingValue(next: string | null): void {
    this.#pendingValueUpdate = next;
    if (this.isConnected) {
      const target = this.#peekTargetDraft();
      this.#pendingTargetDraft = target;
      this.#pendingTargetRevision = target !== null ? target.get().revision : 0;
    } else {
      this.#pendingTargetDraft = null;
      this.#pendingTargetRevision = 0;
    }
  }

  /** Explicit `LaunchDraft` overriding parent `<vsil-session>` lookup (never disposed by this element). */
  get draft(): LaunchDraft | null {
    return this.#draft;
  }
  set draft(value: LaunchDraft | null) {
    const next = canonicalHandle(value);
    if (next === this.#draft) return;
    this.#draft = next;
    this.requestRebind();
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
    this.upgrade('draft', 'value');
  }

  #notifySelectorModeSync(): void {
    if (this.#draft !== null) {
      this.#peekTargetDraft()?.enableSelectorMode({ initialFilePolicy: 'default' });
      return;
    }
    if (this.client !== null) return;
    findSessionHost(this)?._enableSelectorMode();
  }

  protected override onScheduleBind(): void {
    this.#notifySelectorModeSync();
    if (this.#pendingValueUpdate !== undefined) {
      const target = this.#peekTargetDraft();
      if (this.#pendingTargetDraft !== target) {
        this.#pendingTargetDraft = target;
        this.#pendingTargetRevision = target !== null ? target.get().revision : 0;
      }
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
    const { draft, frontMismatch } = this.resolveDraft(client, this.#draft, { selectorMode: true });

    if (frontMismatch) {
      const select = h('select', { disabled: '' }, new Option(uiText('no-configs'), ''));
      root.append(select);
      setData(this, 'configs', 'none');
      setData(this, 'reason', 'client-mismatch');
      this.own(() => {
        setData(this, 'configs', null);
        setData(this, 'fileStatus', null);
        setData(this, 'truncated', null);
        setData(this, 'reason', null);
      });
      return;
    }

    const rawPending = this.#pendingValueUpdate;
    const pendingDraft = this.#pendingTargetDraft;
    const pendingRevision = this.#pendingTargetRevision;
    this.#pendingValueUpdate = undefined;
    this.#pendingTargetDraft = null;
    this.#pendingTargetRevision = 0;
    const pendingSuperseded =
      rawPending !== undefined &&
      (pendingDraft === draft
        ? pendingRevision !== draft.get().revision
        : pendingDraft === null && draft.get().selection.file.kind !== 'unset');
    const pending = pendingSuperseded ? undefined : rawPending;
    const isFirstBindForDraft = !this.#seededDrafts.has(draft);
    this.#seededDrafts.add(draft);

    if (pending !== undefined) {
      if (pending === null) draft.clearFile();
      else draft.setFile(pending);
      if (!alive()) return;
    } else if (
      !pendingSuperseded &&
      isFirstBindForDraft &&
      this.#authoredValue !== null &&
      draft.get().selection.file.kind === 'unset'
    ) {
      draft.setFile(this.#authoredValue);
      if (!alive()) return;
    }

    const select = h('select', { disabled: '' }, new Option(uiText('no-configs'), ''));
    root.append(select);
    setData(this, 'configs', 'none');

    let renderedFiles: readonly string[] = [];

    const syncValueAttr = (file: string | null) => {
      this.#syncingValue = true;
      try {
        this.reflectNonEmpty('value', file);
      } finally {
        this.#syncingValue = false;
      }
    };

    const sameFiles = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);

    const render = (snap: LaunchDraftSnapshot) => {
      if (!alive()) return;
      const files = snap.configs.files;
      setData(this, 'fileStatus', snap.fileStatus);
      setData(this, 'truncated', snap.configs.truncated ? 'true' : null);

      if (files.length === 0) {
        if (renderedFiles.length > 0 || select.options.length === 0 || !select.disabled) {
          renderedFiles = [];
          select.replaceChildren(new Option(uiText('no-configs'), ''));
          select.disabled = true;
        }
        setData(this, 'configs', 'none');
        if (this.hasAttribute('value')) syncValueAttr(null);
        return;
      }

      if (!sameFiles(renderedFiles, files) || select.options.length !== files.length) {
        renderedFiles = files;
        // Render strictly the listed simulation configs (no extra placeholder <option>).
        select.replaceChildren(...files.map((path) => new Option(path, path)));
      }
      select.disabled = snap.configs.status === 'loading';
      setData(this, 'configs', 'available');

      if (snap.file !== null && files.includes(snap.file)) {
        if (select.value !== snap.file) select.value = snap.file;
        if (this.getAttribute('value') !== snap.file) syncValueAttr(snap.file);
      } else {
        // Unconfirmed / unselected / cleared / out-of-list / loading / error: never fall back silently.
        select.selectedIndex = -1;
        if (this.hasAttribute('value')) syncValueAttr(null);
      }
    };

    select.addEventListener('change', () => {
      if (!alive()) return;
      const file = select.selectedIndex >= 0 && select.value !== '' ? select.value : null;
      if (file !== null) draft.setFile(file);
      else draft.clearFile();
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
      if (nextFile !== null) draft.setFile(nextFile);
      else draft.clearFile();
      return true;
    };

    this.own(draft.subscribe(render, { immediate: true }));

    let prevLink = client.status.get().link;
    this.own(
      watch(client.status, (status) => {
        const cameOnline = prevLink !== 'online' && status.link === 'online';
        prevLink = status.link;
        if (
          cameOnline &&
          draft.get().mode === 'selector' &&
          draft.get().configs.status === 'error'
        ) {
          void draft.reloadConfigs().catch(() => undefined);
        }
      }),
    );

    this.own(
      onUiTextChange(() => {
        const first = select.options[0];
        if (renderedFiles.length === 0 && first && first.value === '') {
          first.textContent = uiText('no-configs');
        }
      }),
    );

    this.own(() => {
      this.#applyValueAttr = null;
      syncValueAttr(this.#authoredValue);
      setData(this, 'configs', null);
      setData(this, 'fileStatus', null);
      setData(this, 'truncated', null);
    });
  }
}
