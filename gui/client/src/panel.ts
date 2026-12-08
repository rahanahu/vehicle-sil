import type { GuiClient } from './client';
import type {
  Front,
  FrontVariable,
  FrontWriteOptions,
  Reason,
  VariableScalar,
  VariableView,
  WriteResult,
} from './front-types';
import { errorMessage } from './http';
import type { Readable } from './values';
import type { VariableInfo, VariableRef, VariableValue } from './variables';

/** Properties assigned by `PanelHost` to a custom dashboard panel element before insertion into the DOM. */
export interface DashboardPanelProps<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  client: GuiClient;
  front: Front;
  options: Options;
  variables: VariableRef[];
}

/** One declared choice of an enum variable exposed on `PanelVariableHandle.items`. */
export interface PanelEnumItem {
  readonly name: string;
  readonly value: number;
}

/** Immutable snapshot of one variable bound to a custom dashboard panel. */
export interface PanelVariableSnapshot {
  readonly ref: VariableRef;
  readonly view: VariableView;
  readonly info: VariableInfo | null;
  readonly value: VariableValue;
  readonly text: string;
  readonly unit: string;
  /** Declared enum label for the current value, or `null` when not an enum or unmatched. */
  readonly enumLabel: string | null;
  /** Declared enum choices for enum variables (empty array otherwise). */
  readonly items: readonly PanelEnumItem[];
  /** Most recent write failure (`Reason`), or `null` when no write problem is active. */
  readonly lastWriteProblem: Reason | null;
  readonly canWrite: boolean;
  readonly why: Reason | null;
  readonly writing: boolean;
}

/** Ergonomic variable handle for custom panels: enum labels/items, write problem tracking, and Promise `write()`. */
export interface PanelVariableHandle extends Readable<PanelVariableSnapshot> {
  readonly ref: VariableRef;
  readonly variable: FrontVariable;
  readonly info: VariableInfo | null;
  readonly value: VariableValue;
  readonly text: string;
  readonly unit: string;
  readonly enumLabel: string | null;
  readonly items: readonly PanelEnumItem[];
  readonly lastWriteProblem: Reason | null;
  readonly canWrite: boolean;
  readonly why: Reason | null;
  readonly writing: boolean;
  subscribe(
    listener: (snapshot: PanelVariableSnapshot) => void,
    options?: { periodMs?: number },
  ): () => void;
  write(value: VariableScalar, options?: FrontWriteOptions): Promise<WriteResult>;
  clearWriteProblem(): void;
}

/** Cleanup callback registered by a mounted custom panel. */
export type PanelCleanup = () => void;

/** Optional lifecycle hooks returned by a custom panel mount function. */
export interface PanelMounted<Options extends Record<string, unknown> = Record<string, unknown>> {
  update?: (context: PanelContext<Options>) => void;
  dispose?: () => void;
}

/** Return value of a custom panel mount function. */
export type PanelMountResult<Options extends Record<string, unknown> = Record<string, unknown>> =
  void | PanelCleanup | PanelMounted<Options>;

/** Context passed to a custom panel mount function by `definePanel()` or `mountPanel()`. */
export interface PanelContext<
  Options extends Record<string, unknown> = Record<string, unknown>,
> extends DashboardPanelProps<Options> {
  readonly host: HTMLElement;
  /** Variable handles corresponding 1:1 with `variables` (subscriptions auto-cleaned on unmount/reload). */
  readonly handles: readonly PanelVariableHandle[];
  /** Aborted automatically when the panel disconnects or hot-reloads. */
  readonly signal: AbortSignal;
  /** Looks up a bound variable handle by index, `"Peer.name"`, or `{ peer, name }`. */
  variable(refOrIndex: VariableRef | string | number): PanelVariableHandle | null;
  /** Registers a cleanup function invoked when the panel disconnects or hot-reloads. */
  onCleanup(fn: PanelCleanup): void;
}

/** Function-style custom panel implementation. */
export type PanelMountFn<Options extends Record<string, unknown> = Record<string, unknown>> = (
  context: PanelContext<Options>,
) => PanelMountResult<Options>;

/** Object-style custom panel implementation with optional scoped CSS text. */
export interface PanelDefinition<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  mount: PanelMountFn<Options>;
  styles?: string;
}

/** Class-style custom element constructor accepted by `definePanel()`. */
export type PanelElementConstructor<
  Options extends Record<string, unknown> = Record<string, unknown>,
> = new () => HTMLElement & Partial<DashboardPanelProps<Options>>;

/** Panel implementation accepted by `definePanel()`. */
export type PanelImplementation<Options extends Record<string, unknown> = Record<string, unknown>> =
  PanelMountFn<Options> | PanelDefinition<Options> | PanelElementConstructor<Options>;

/** Handle returned by `mountPanel()` for manual updates and disposal. */
export interface PanelMountHandle<
  Options extends Record<string, unknown> = Record<string, unknown>,
> {
  update(nextProps?: Partial<DashboardPanelProps<Options>>): void;
  dispose(): void;
}

/** Optional environment overrides for `definePanel()` (primarily for tests or isolated realms). */
export interface DefinePanelOptions {
  customElements?: Pick<CustomElementRegistry, 'define' | 'get'>;
  HTMLElement?: typeof HTMLElement;
}

/** Result returned by `definePanel()`. */
export interface DefinePanelResult {
  readonly tag: string;
  /** True when `tag` was already registered and updated in place for hot-reload without throwing. */
  readonly hotReloaded: boolean;
  /** True when `tag` was previously registered outside `definePanel()` (left untouched to avoid `NotSupportedError`). */
  readonly external: boolean;
}

const PANEL_REGISTRY_KEY = Symbol.for('vehicle-sil.panel-registry.v1');
const VALID_CUSTOM_ELEMENT_TAG = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;

interface PanelShellInstance {
  remountFromRegistry(): void;
}

interface PanelRegistryEntry {
  impl: PanelImplementation<Record<string, unknown>>;
  implTag: string | null;
  instances: Set<PanelShellInstance>;
}

interface GlobalPanelRegistry {
  entriesByRegistry: WeakMap<object, Map<string, PanelRegistryEntry>>;
  ctorTagsByRegistry: WeakMap<object, WeakMap<object, string>>;
  nextImplId: number;
}

type GlobalWithPanelSupport = typeof globalThis & {
  [PANEL_REGISTRY_KEY]?: GlobalPanelRegistry;
  customElements?: CustomElementRegistry;
  HTMLElement?: typeof HTMLElement;
};

function getGlobalPanelRegistry(): GlobalPanelRegistry {
  const g = globalThis as GlobalWithPanelSupport;
  if (!g[PANEL_REGISTRY_KEY]) {
    g[PANEL_REGISTRY_KEY] = {
      entriesByRegistry: new WeakMap(),
      ctorTagsByRegistry: new WeakMap(),
      nextImplId: 1,
    };
  }
  return g[PANEL_REGISTRY_KEY];
}

function getRegistryEntries(
  globalReg: GlobalPanelRegistry,
  registry: object,
): Map<string, PanelRegistryEntry> {
  let map = globalReg.entriesByRegistry.get(registry);
  if (!map) {
    map = new Map();
    globalReg.entriesByRegistry.set(registry, map);
  }
  return map;
}

function getRegistryCtorTags(
  globalReg: GlobalPanelRegistry,
  registry: object,
): WeakMap<object, string> {
  let map = globalReg.ctorTagsByRegistry.get(registry);
  if (!map) {
    map = new WeakMap();
    globalReg.ctorTagsByRegistry.set(registry, map);
  }
  return map;
}

function normalizeRef(ref: VariableRef | string): VariableRef {
  if (typeof ref !== 'string') return { peer: ref.peer, name: ref.name };
  const dot = ref.indexOf('.');
  if (dot <= 0 || dot === ref.length - 1) {
    throw new Error(`'${ref}' is not "ECU.variable": expected "<peer>.<variable>"`);
  }
  return { peer: ref.slice(0, dot), name: ref.slice(dot + 1) };
}

function reasonFromError(error: unknown): Reason {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown; reason?: unknown };
    if (
      typeof candidate.reason === 'object' &&
      candidate.reason !== null &&
      typeof (candidate.reason as { code?: unknown }).code === 'string' &&
      typeof (candidate.reason as { message?: unknown }).message === 'string'
    ) {
      const r = candidate.reason as { code: string; message: string };
      return { code: r.code, message: r.message };
    }
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return { code: candidate.code, message: candidate.message };
    }
    const kind = (candidate as { kind?: unknown }).kind;
    if (typeof kind === 'string' && typeof candidate.message === 'string') {
      return { code: kind, message: candidate.message };
    }
  }
  return { code: 'write-failed', message: errorMessage(error) };
}

function sameReason(a: Reason | null, b: Reason | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.code === b.code && a.message === b.message;
}

/**
 * Wraps a `FrontVariable` in a `PanelVariableHandle` with `enumLabel`, `items`, `lastWriteProblem`, and a
 * Promise-returning `write()` helper.
 */
export function createPanelVariableHandle(
  front: Front,
  ref: VariableRef | string,
  registerCleanup?: (fn: PanelCleanup) => void,
): PanelVariableHandle {
  const normalized = normalizeRef(ref);
  const variable = front.variable(normalized);

  // `undefined`: follow `view.problem`; `null`: explicitly cleared; `Reason`: recorded by handle.write().
  let localWriteProblem: Reason | null | undefined = undefined;
  let lastSeenViewProblem: Reason | null = variable.get().problem;
  let cachedEnumSource: readonly { name: string; value: number }[] | null | undefined = undefined;
  let cachedItems: readonly PanelEnumItem[] = [];
  const localListeners = new Set<() => void>();

  const itemsFor = (view: VariableView): readonly PanelEnumItem[] => {
    const raw = view.info?.enum ?? null;
    if (raw === cachedEnumSource) return cachedItems;
    cachedEnumSource = raw;
    cachedItems = raw ? raw.map((item) => ({ name: item.name, value: item.value })) : [];
    return cachedItems;
  };

  const resolveProblem = (view: VariableView): Reason | null => {
    if (!sameReason(view.problem, lastSeenViewProblem)) {
      lastSeenViewProblem = view.problem;
      localWriteProblem = undefined;
    }
    if (localWriteProblem !== undefined) return localWriteProblem;
    return view.problem;
  };

  const buildSnapshot = (view: VariableView): PanelVariableSnapshot => {
    const items = itemsFor(view);
    const enumLabel =
      typeof view.value === 'number'
        ? (items.find((item) => item.value === view.value)?.name ?? null)
        : null;
    return {
      ref: normalized,
      view,
      info: view.info,
      value: view.value,
      text: view.text,
      unit: view.unit,
      enumLabel,
      items,
      lastWriteProblem: resolveProblem(view),
      canWrite: view.can_write,
      why: view.why,
      writing: view.writing,
    };
  };

  const emitLocal = (): void => {
    for (const listener of [...localListeners]) listener();
  };

  const get = (): PanelVariableSnapshot => buildSnapshot(variable.get());

  const subscribe = (
    listener: (snapshot: PanelVariableSnapshot) => void,
    options?: { periodMs?: number },
  ): (() => void) => {
    let active = true;
    const notify = (view: VariableView): void => {
      if (!active) return;
      listener(buildSnapshot(view));
    };
    const onLocal = (): void => notify(variable.get());
    localListeners.add(onLocal);
    const unsubVar = variable.subscribe((view) => notify(view), options);
    const unsub = (): void => {
      if (!active) return;
      active = false;
      localListeners.delete(onLocal);
      unsubVar();
    };
    registerCleanup?.(unsub);
    return unsub;
  };

  const write = async (
    value: VariableScalar,
    options?: FrontWriteOptions,
  ): Promise<WriteResult> => {
    try {
      const result = await variable.write(value, options);
      const prev = get().lastWriteProblem;
      const currentViewProblem = variable.get().problem;
      lastSeenViewProblem = currentViewProblem;
      localWriteProblem = currentViewProblem === null ? undefined : null;
      if (prev !== null) emitLocal();
      return result;
    } catch (error) {
      const reason = reasonFromError(error);
      const prev = get().lastWriteProblem;
      localWriteProblem = reason;
      lastSeenViewProblem = variable.get().problem;
      if (!sameReason(prev, reason)) emitLocal();
      throw error;
    }
  };

  const clearWriteProblem = (): void => {
    const prev = get().lastWriteProblem;
    localWriteProblem = null;
    lastSeenViewProblem = variable.get().problem;
    if (prev !== null) emitLocal();
  };

  return {
    ref: normalized,
    variable,
    get,
    subscribe,
    write,
    clearWriteProblem,
    get info() {
      return get().info;
    },
    get value() {
      return get().value;
    },
    get text() {
      return get().text;
    },
    get unit() {
      return get().unit;
    },
    get enumLabel() {
      return get().enumLabel;
    },
    get items() {
      return get().items;
    },
    get lastWriteProblem() {
      return get().lastWriteProblem;
    },
    get canWrite() {
      return get().canWrite;
    },
    get why() {
      return get().why;
    },
    get writing() {
      return get().writing;
    },
  };
}

function readHostProps<Options extends Record<string, unknown>>(
  host: HTMLElement,
  override?: Partial<DashboardPanelProps<Options>>,
): DashboardPanelProps<Options> {
  const source = host as HTMLElement & Partial<DashboardPanelProps<Options>>;
  const rawVars = override?.variables ?? source.variables ?? [];
  return {
    client: (override?.client ?? source.client) as GuiClient,
    front: (override?.front ?? source.front) as Front,
    options: { ...((override?.options ?? source.options ?? {}) as Options) },
    variables: rawVars.map((v) => ({ peer: v.peer, name: v.name })),
  };
}

function isElementClass<Options extends Record<string, unknown>>(
  impl: PanelImplementation<Options>,
  BaseHTMLElement: typeof HTMLElement | undefined,
): impl is PanelElementConstructor<Options> {
  if (typeof impl !== 'function') return false;
  const proto = impl.prototype as Record<string, unknown> | undefined;
  if (!proto) return false;
  if (BaseHTMLElement && proto instanceof BaseHTMLElement) return true;
  // Support class-based mocks in DOM-less environments (e.g. Node unit tests).
  return (
    typeof proto['connectedCallback'] === 'function' ||
    typeof proto['disconnectedCallback'] === 'function'
  );
}

/**
 * Mounts a function- or object-style custom panel onto `host`, binding `handles`, `variable()`, `signal`, and
 * `onCleanup()`. Returns `{ update, dispose }` with idempotent cleanup.
 */
export function mountPanel<Options extends Record<string, unknown> = Record<string, unknown>>(
  host: HTMLElement,
  impl: PanelMountFn<Options> | PanelDefinition<Options>,
  props?: Partial<DashboardPanelProps<Options>>,
): PanelMountHandle<Options> {
  const mountFn = typeof impl === 'function' ? impl : impl.mount;
  const styles = typeof impl === 'function' ? undefined : impl.styles;

  let disposed = false;
  let controller = new AbortController();
  const cleanups: PanelCleanup[] = [];
  const handleCache = new Map<string, PanelVariableHandle>();
  let styleEl: HTMLStyleElement | null = null;
  let mountedHooks: PanelMounted<Options> | null = null;
  let currentProps = readHostProps<Options>(host, props);

  const onCleanup = (fn: PanelCleanup): void => {
    if (disposed) {
      fn();
      return;
    }
    cleanups.push(fn);
  };

  const keyOf = (ref: VariableRef): string => `${ref.peer}\0${ref.name}`;

  const getOrCreateHandle = (front: Front | undefined, ref: VariableRef): PanelVariableHandle => {
    const key = keyOf(ref);
    const existing = handleCache.get(key);
    if (existing) return existing;
    if (!front) {
      throw new Error('Cannot bind panel variable before `front` is assigned to the panel host');
    }
    const created = createPanelVariableHandle(front, ref, onCleanup);
    handleCache.set(key, created);
    return created;
  };

  const buildContext = (nextProps: DashboardPanelProps<Options>): PanelContext<Options> => {
    const handles = nextProps.front
      ? nextProps.variables.map((ref) => getOrCreateHandle(nextProps.front, ref))
      : [];
    return {
      host,
      client: nextProps.client,
      front: nextProps.front,
      options: nextProps.options,
      variables: nextProps.variables,
      handles,
      signal: controller.signal,
      variable: (refOrIndex: VariableRef | string | number): PanelVariableHandle | null => {
        if (typeof refOrIndex === 'number') return handles[refOrIndex] ?? null;
        if (!nextProps.front) return null;
        return getOrCreateHandle(nextProps.front, normalizeRef(refOrIndex));
      },
      onCleanup,
    };
  };

  const runCleanups = (): void => {
    controller.abort();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        fn();
      } catch (error) {
        console.error('vehicle-sil panel cleanup threw:', error);
      }
    }
    if (styleEl) {
      styleEl.remove();
      styleEl = null;
    }
    handleCache.clear();
  };

  const runMount = (nextProps: DashboardPanelProps<Options>): void => {
    currentProps = nextProps;
    if (styles && host.ownerDocument) {
      styleEl = host.ownerDocument.createElement('style');
      styleEl.setAttribute('data-vsil-panel-style', '');
      styleEl.textContent = styles;
      host.prepend(styleEl);
    }
    try {
      const ctx = buildContext(nextProps);
      const res = mountFn(ctx);
      if (typeof res === 'function') {
        onCleanup(res);
        mountedHooks = null;
      } else if (res && typeof res === 'object') {
        mountedHooks = res;
        if (typeof res.dispose === 'function') {
          const disposeHook = res.dispose;
          onCleanup(() => disposeHook());
        }
      } else {
        mountedHooks = null;
      }
    } catch (error) {
      mountedHooks = null;
      runCleanups();
      throw error;
    }
  };

  runMount(currentProps);

  return {
    update(nextProps?: Partial<DashboardPanelProps<Options>>): void {
      if (disposed) return;
      const merged = readHostProps<Options>(host, { ...currentProps, ...nextProps });
      const frontChanged = merged.front !== currentProps.front;
      if (mountedHooks?.update && !frontChanged) {
        currentProps = merged;
        mountedHooks.update(buildContext(merged));
        return;
      }
      runCleanups();
      controller = new AbortController();
      if (typeof host.replaceChildren === 'function') host.replaceChildren();
      runMount(merged);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      mountedHooks = null;
      runCleanups();
    },
  };
}

function registerInternalImplClass(
  registry: Pick<CustomElementRegistry, 'define' | 'get'>,
  globalReg: GlobalPanelRegistry,
  ctor: PanelElementConstructor<Record<string, unknown>>,
): string {
  const ctorTags = getRegistryCtorTags(globalReg, registry);
  const cached = ctorTags.get(ctor);
  if (cached && registry.get(cached)) return cached;
  let internalTag = `vsil-panel-impl-${globalReg.nextImplId++}`;
  while (registry.get(internalTag)) {
    internalTag = `vsil-panel-impl-${globalReg.nextImplId++}`;
  }
  registry.define(internalTag, ctor);
  ctorTags.set(ctor, internalTag);
  return internalTag;
}

/**
 * Registers a custom dashboard panel element `<tag>` in a hot-reload-safe way.
 *
 * When a panel module is re-imported (for example via `/panels/<key>/<path>?v=<n>`), calling `definePanel(tag, impl)`
 * again updates the registered implementation and smoothly re-mounts every live `<tag>` element instead of throwing
 * `DOMException: NotSupportedError`.
 */
export function definePanel<Options extends Record<string, unknown> = Record<string, unknown>>(
  tag: string,
  impl: PanelImplementation<Options>,
  options?: DefinePanelOptions,
): DefinePanelResult {
  if (!VALID_CUSTOM_ELEMENT_TAG.test(tag)) {
    throw new Error(
      `Invalid custom panel tag '${tag}': custom element names must be lowercase and include a hyphen (e.g. 'my-panel')`,
    );
  }
  const g = globalThis as GlobalWithPanelSupport;
  const registry = options?.customElements ?? g.customElements;
  const BaseHTMLElement = options?.HTMLElement ?? g.HTMLElement;
  if (!registry || !BaseHTMLElement) {
    throw new Error(
      `definePanel('${tag}', ...) requires a browser CustomElementRegistry and HTMLElement (or explicit options)`,
    );
  }

  const globalReg = getGlobalPanelRegistry();
  const entries = getRegistryEntries(globalReg, registry);
  const normalizedImpl = impl as PanelImplementation<Record<string, unknown>>;

  const existingEntry = entries.get(tag);
  if (existingEntry) {
    const implTag = isElementClass(normalizedImpl, BaseHTMLElement)
      ? registerInternalImplClass(registry, globalReg, normalizedImpl)
      : null;
    existingEntry.impl = normalizedImpl;
    existingEntry.implTag = implTag;
    for (const instance of [...existingEntry.instances]) {
      instance.remountFromRegistry();
    }
    return { tag, hotReloaded: true, external: false };
  }

  if (registry.get(tag)) {
    return { tag, hotReloaded: false, external: true };
  }

  const implTag = isElementClass(normalizedImpl, BaseHTMLElement)
    ? registerInternalImplClass(registry, globalReg, normalizedImpl)
    : null;

  const entry: PanelRegistryEntry = {
    impl: normalizedImpl,
    implTag,
    instances: new Set(),
  };

  class VsilDefinedPanel extends BaseHTMLElement implements PanelShellInstance {
    private _client: GuiClient | undefined;
    private _front: Front | undefined;
    private _options: Record<string, unknown> = {};
    private _variables: VariableRef[] = [];
    private _connected = false;
    private _mounted: PanelMountHandle<Record<string, unknown>> | null = null;
    private _innerEl: HTMLElement | null = null;

    constructor() {
      super();
      this.upgradeProps('client', 'front', 'options', 'variables');
    }

    private upgradeProps(...names: ('client' | 'front' | 'options' | 'variables')[]): void {
      for (const name of names) {
        if (!Object.hasOwn(this, name)) continue;
        const value: unknown = Reflect.get(this, name);
        Reflect.deleteProperty(this, name);
        Reflect.set(this, name, value);
      }
    }

    get client(): GuiClient | undefined {
      return this._client;
    }
    set client(value: GuiClient | undefined) {
      this._client = value;
      this.syncProps();
    }

    get front(): Front | undefined {
      return this._front;
    }
    set front(value: Front | undefined) {
      this._front = value;
      this.syncProps();
    }

    get options(): Record<string, unknown> {
      return this._options;
    }
    set options(value: Record<string, unknown>) {
      this._options = value ? { ...value } : {};
      this.syncProps();
    }

    get variables(): VariableRef[] {
      return this._variables;
    }
    set variables(value: VariableRef[]) {
      this._variables = Array.isArray(value)
        ? value.map((v) => ({ peer: v.peer, name: v.name }))
        : [];
      this.syncProps();
    }

    connectedCallback(): void {
      this._connected = true;
      entry.instances.add(this);
      this.mountCurrent();
    }

    disconnectedCallback(): void {
      this._connected = false;
      entry.instances.delete(this);
      this.teardownCurrent();
    }

    remountFromRegistry(): void {
      if (!this._connected) return;
      this.teardownCurrent();
      this.mountCurrent();
    }

    private currentProps(): Partial<DashboardPanelProps<Record<string, unknown>>> {
      return {
        client: this._client,
        front: this._front,
        options: { ...this._options },
        variables: this._variables.map((v) => ({ peer: v.peer, name: v.name })),
      };
    }

    private syncProps(): void {
      if (!this._connected) return;
      if (this._mounted) {
        this._mounted.update(this.currentProps());
      } else if (this._innerEl) {
        Object.assign(this._innerEl, this.currentProps());
      }
    }

    private teardownCurrent(): void {
      if (this._mounted) {
        this._mounted.dispose();
        this._mounted = null;
      }
      if (this._innerEl) {
        this._innerEl.remove();
        this._innerEl = null;
      }
      if (typeof this.replaceChildren === 'function') {
        this.replaceChildren();
      }
    }

    private mountCurrent(): void {
      if (entry.implTag) {
        const doc = this.ownerDocument;
        if (!doc) return;
        const inner = doc.createElement(entry.implTag);
        Object.assign(inner, this.currentProps());
        this._innerEl = inner;
        if (typeof this.replaceChildren === 'function') {
          this.replaceChildren(inner);
        } else {
          this.appendChild(inner);
        }
        return;
      }
      const fnOrDef = entry.impl as
        PanelMountFn<Record<string, unknown>> | PanelDefinition<Record<string, unknown>>;
      this._mounted = mountPanel(this, fnOrDef, this.currentProps());
    }
  }

  entries.set(tag, entry);
  try {
    registry.define(tag, VsilDefinedPanel);
  } catch (error) {
    entries.delete(tag);
    throw error;
  }
  return { tag, hotReloaded: false, external: false };
}
