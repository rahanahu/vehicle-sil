// The base of the parts: a light-DOM element that binds to its explicit `.client`, an ancestor `<vsil-session>`, or
// (only for parts that need no launch settings) the page's shared connection.
import { connect, watch } from '../index';
import type { Front, FrontControls, LaunchDraft, OperationName, SpeedPreference } from '../index';
import { onReasonTextChange, reasonText } from './reasons';

const LAUNCH_DRAFT_SYNC_SYMBOL = Symbol.for('vehicle-sil.launch-draft.sync');

/** @internal Synchronizes any pending `server-default` effective-file shift on `draft` before reading its snapshot. */
export function syncDraftServerDefault(draft: LaunchDraft): void {
  const sync: unknown = Reflect.get(draft as object, LAUNCH_DRAFT_SYNC_SYMBOL);
  if (typeof sync === 'function') (sync as () => void)();
}

type LaunchHandle = LaunchDraft | SpeedPreference;
function binding<T extends LaunchHandle>(value: T) {
  const read: unknown = Reflect.get(value, Symbol.for('vehicle-sil.launch-owner'));
  return typeof read === 'function' ? (read as () => { handle: T; front: Front })() : null;
}

// Preserve unverified inputs for the normal client-mismatch UI. Never treat a
// missing binding as null injection (which would select a different draft).
export function canonicalHandle<T extends LaunchHandle>(value: T | null): T | null {
  if (value == null) return null;
  const original = binding(value)?.handle;
  if (!original || original === value) return value;
  return Object.keys(original).every(
    (key) => Object.getOwnPropertyDescriptor(value, key)?.value === Reflect.get(original, key),
  )
    ? original
    : value;
}

export function launchOwner(handle: LaunchHandle): Front | null {
  const bound = binding(handle);
  return bound?.handle === handle ? bound.front : null;
}

let ids = 0;

/** Scope of a `<vsil-session>` resource change used to target borrower rebinding without tearing down unaffected parts. */
export type SessionInvalidationScope = 'all' | 'draft' | 'speed';

/** Internal host interface implemented by `<vsil-session>` to supply a `Front`, `LaunchDraft`, and `SpeedPreference` to descendants. */
export interface SessionHost extends HTMLElement {
  readonly front: Front;
  readonly draft: LaunchDraft;
  readonly speedPreference: SpeedPreference;
  _peekFront(): Front | null;
  _peekDraft(): LaunchDraft | null;
  _peekSpeedPreference(): SpeedPreference | null;
  _enableSelectorMode(): void;
  _borrowFixedDraft(file: string): {
    readonly draft: LaunchDraft;
    readonly release: () => void;
  };
  _registerBorrower(part: VsilPartElement): () => void;
}

/** Resolved `LaunchDraft` handle for a part's current binding. */
export interface ResolvedDraft {
  readonly draft: LaunchDraft;
  /** True when an externally injected `LaunchDraft` belongs to a different `Front` than this element's active `client`. */
  readonly frontMismatch: boolean;
}

/** Resolved `SpeedPreference` handle for a part's current binding. */
export interface ResolvedSpeedPreference {
  readonly speedPreference: SpeedPreference;
  /** True when an externally injected `SpeedPreference` belongs to a different `Front` than this element's active `client`. */
  readonly frontMismatch: boolean;
}

/** Finds the nearest enclosing `<vsil-session>`, traversing across Shadow DOM boundaries if present. */
export function findSessionHost(element: HTMLElement): SessionHost | null {
  let node: Node | null = element.parentNode;
  while (node) {
    if (
      node instanceof HTMLElement &&
      node.localName === 'vsil-session' &&
      typeof (node as Partial<SessionHost>)._registerBorrower === 'function'
    ) {
      return node as SessionHost;
    }
    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }
  return null;
}

/** Parts whose bind failed on the page's connection and that are still in a document: one of them tells it. */
const failed = new Map<VsilPartElement, (speaking: boolean) => void>();
let reconciling = false;

/** The part that shows the sentence of a failed connection in `document`: the first `<vsil-status>`, else the first part. */
function speaker(document: Document): VsilPartElement | null {
  let chosen: VsilPartElement | null = null;
  const rank = (part: VsilPartElement) => (part.localName === 'vsil-status' ? 0 : 1);
  for (const part of failed.keys()) {
    if (part.ownerDocument !== document) continue;
    if (
      chosen === null ||
      rank(part) < rank(chosen) ||
      (rank(part) === rank(chosen) &&
        !!(part.compareDocumentPosition(chosen) & Node.DOCUMENT_POSITION_FOLLOWING))
    ) {
      chosen = part;
    }
  }
  return chosen;
}

/** Decides again, after the parts that fail together have all failed, which failed part shows the sentence. */
function reconcile(): void {
  if (reconciling) return;
  reconciling = true;
  queueMicrotask(() => {
    reconciling = false;
    const speakers = new Set<VsilPartElement>();
    for (const part of failed.keys()) {
      const chosen = speaker(part.ownerDocument);
      if (chosen) speakers.add(chosen);
    }
    for (const [part, speak] of failed) speak(speakers.has(part));
  });
}

/** Creates an element with text and attributes. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

/** Sets or removes a data attribute. */
export function setData(element: HTMLElement, name: string, value: string | null): void {
  if (value === null) delete element.dataset[name];
  else element.dataset[name] = value;
}

/** Runs an operation and drops its failure: `status.problem` (or the variable's `problem`) shows it. */
export async function quietly(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    // shown by the part that watches status or the variable
  }
}

/**
 * Reasons that only say there is nothing to do yet or a state is already self-evident: their sentence is in the
 * description, hidden. Intentionally excludes `can-monitor-active` so external CAN monitor blocking remains visible.
 */
const QUIET = new Set([
  'not-running',
  'offline',
  'connecting',
  'already-running',
  'paused',
  'not-paused',
  'not-stopping',
  'already-stopping',
  'starting',
]);

/** Whether `code` is a self-evident state whose description stays hidden visually while remaining accessible. */
export function isQuietReason(code: string): boolean {
  return QUIET.has(code);
}

/**
 * Parses an opt-in `quiet="<code1>,<code2>|all"` attribute into a matcher.
 * Returns `null` when the attribute is omitted or empty (leaving the default `QUIET` set unchanged).
 */
export function parseQuietAttr(raw: string | null): ((code: string) => boolean) | null {
  if (raw === null) return null;
  const tokens = raw
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  if (tokens.some((t) => t.toLowerCase() === 'all' || t === '*')) {
    return () => true;
  }
  const set = new Set(tokens);
  return (code: string) => set.has(code);
}

/**
 * Shared base class of `<vsil-*>` custom elements. Subclasses draw into `root` in `draw()` and register cleanup
 * callbacks with `own()`.
 *
 * - Draws into one `<span class="vsil">` that it appends; children the page put in the element stay.
 * - Resolves its `Front` in strict priority order: explicit `.client`, nearest ancestor `<vsil-session>`, then shared
 *   `connect()` only for parts that need no session. Never calls `close()` on a borrowed or injected `Front`.
 * - Binds when entering the document, unbinds when leaving, and rebinds when an observed attribute, `.client`, or
 *   ancestor `<vsil-session>` changes.
 */
export abstract class VsilPartElement extends HTMLElement {
  static observedAttributes: string[] = [];
  protected readonly needsSession: boolean = false;

  #stops: (() => void)[] = [];
  #client: Front | null = null;
  #session: SessionHost | null = null;
  #borrowedSessionDraft: LaunchDraft | null = null;
  #borrowedSessionSpeed: SpeedPreference | null = null;
  #bindings = 0;
  #boundGen: number | null = null;
  #bindScheduled = false;
  #root: HTMLElement | null = null;
  #sentence: string | null = null;

  /** Explicit connection overriding any ancestor `<vsil-session>` or shared `connect()`. Setting while connected rebinds. */
  get client(): Front | null {
    return this.#client;
  }
  set client(value: Front | null) {
    const next = value ?? null;
    if (next === this.#client) return;
    this.#client = next;
    if (this.isConnected) this.#scheduleBind();
  }

  constructor() {
    super();
    this.upgrade('client');
  }

  /**
   * A property that the page set before this class was defined sits on the object itself and hides the accessor:
   * take it off and set it again.
   */
  protected upgrade(...names: string[]): void {
    for (const name of names) {
      if (!Object.hasOwn(this, name)) continue;
      const value: unknown = Reflect.get(this, name);
      Reflect.deleteProperty(this, name);
      Reflect.set(this, name, value);
    }
  }

  /** Reflects a string attribute; `null` or `undefined` removes it while empty string is kept. */
  protected reflectString(name: string, value: string | null | undefined): void {
    if (value === null || value === undefined) this.removeAttribute(name);
    else this.setAttribute(name, String(value));
  }

  /** Reflects a non-empty string attribute; `null`, `undefined` or `""` removes it. */
  protected reflectNonEmpty(name: string, value: string | null | undefined): void {
    if (value === null || value === undefined || value === '') this.removeAttribute(name);
    else this.setAttribute(name, String(value));
  }

  /** Requests a coalesced rebind on the next microtask while connected. */
  protected requestRebind(): void {
    if (this.isConnected) this.#scheduleBind();
  }

  /** Active enclosing `<vsil-session>` for the current binding (`null` when parentless or using explicit `.client`). */
  protected boundSession(): SessionHost | null {
    return this.#session;
  }

  /**
   * Resolves the `LaunchDraft` for this part in strict priority order:
   * 1. Explicit `.draft` property on the element (never disposed by this element).
   * 2. Enclosing `<vsil-session>`'s draft (or a ref-counted session-scoped fixed-file `LaunchDraft` when this element
   *    declares an explicit `file` attribute that differs from the parent session's fixed file).
   */
  protected resolveDraft(
    client: Front,
    explicitDraft: LaunchDraft | null,
    options?: { readonly explicitFile?: string | null; readonly selectorMode?: boolean },
  ): ResolvedDraft {
    if (explicitDraft !== null) {
      const frontMismatch = launchOwner(explicitDraft) !== client;
      if (!frontMismatch && options?.selectorMode) {
        explicitDraft.enableSelectorMode({ initialFilePolicy: 'default' });
      }
      return { draft: explicitDraft, frontMismatch };
    }

    const explicitFile = options?.explicitFile || null;
    const session = this.#session;
    if (session !== null) {
      const parentDraft = session.draft;
      this.#borrowedSessionDraft = parentDraft;
      if (launchOwner(parentDraft) !== client) return { draft: parentDraft, frontMismatch: true };
      if (explicitFile !== null) {
        const snap = parentDraft.get();
        if (snap.mode === 'fixed' && snap.file === explicitFile) {
          return { draft: parentDraft, frontMismatch: false };
        }
        const borrowed = session._borrowFixedDraft(explicitFile);
        this.own(borrowed.release);
        return { draft: borrowed.draft, frontMismatch: false };
      }
      if (options?.selectorMode) {
        session._enableSelectorMode();
      }
      return { draft: parentDraft, frontMismatch: false };
    }

    throw new Error('Provide a vsil-session or an explicit draft');
  }

  protected resolveSpeedPreference(
    client: Front,
    explicitPref: SpeedPreference | null,
  ): ResolvedSpeedPreference {
    const speedPreference = explicitPref ?? this.#session?.speedPreference;
    if (!speedPreference) throw new Error('Provide a vsil-session or an explicit speedPreference');
    if (!explicitPref) this.#borrowedSessionSpeed = speedPreference;
    return { speedPreference, frontMismatch: launchOwner(speedPreference) !== client };
  }

  /** Draws and subscribes. `alive()` turns false when the part has left the document or was bound again. */
  protected abstract draw(
    client: Front,
    root: HTMLElement,
    alive: () => boolean,
  ): void | Promise<void>;

  /** Stops `stop` when the part is unbound, or immediately if the current binding was already invalidated. */
  protected own(stop: () => void): void {
    if (this.#boundGen !== this.#bindings || this.#bindScheduled || !this.isConnected) {
      stop();
      return;
    }
    this.#stops.push(stop);
  }

  /** The attribute `name`, or `fallback` when it is not there. */
  protected text(name: string, fallback: string): string {
    return this.getAttribute(name) ?? fallback;
  }

  /**
   * @internal Called synchronously by an ancestor `<vsil-session>` when its provided `Front`, `LaunchDraft`, or
   * `SpeedPreference` is replaced, recreated, or disconnected. Tears down only parts currently borrowing the
   * affected resource from `session`; `Front`-only parts are unaffected by `'draft'` or `'speed'` invalidations,
   * and parts with an explicit `.client` or borrowing from a different session are unaffected.
   */
  _invalidateSession(session: SessionHost, scope: SessionInvalidationScope = 'all'): void {
    if (this.#session !== session) return;
    if (scope === 'draft' && !this.#borrowedSessionDraft) return;
    if (scope === 'speed' && !this.#borrowedSessionSpeed) return;
    this.#bindings++;
    this.#bindScheduled = false;
    this.#clear();
    if (this.isConnected) this.#scheduleBind();
  }

  connectedCallback(): void {
    this.#scheduleBind();
  }

  disconnectedCallback(): void {
    this.#bindings++;
    this.#bindScheduled = false;
    this.#clear();
  }

  attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
    if (before !== after && this.isConnected) this.#scheduleBind();
  }

  /** Hook invoked synchronously whenever a connect or rebind is scheduled on a connected element. */
  protected onScheduleBind(): void {
    // Subclasses may perform synchronous pre-bind hooks (e.g. enabling selector mode on an enclosing session).
  }

  #scheduleBind(): void {
    if (!this.isConnected) return;
    const alreadyScheduled = this.#bindScheduled;
    this.#bindScheduled = true;
    this.onScheduleBind();
    if (alreadyScheduled) return;
    const generation = this.#bindings;
    queueMicrotask(() => {
      if (this.#bindings !== generation) return;
      this.#bindScheduled = false;
      if (!this.isConnected) return;
      void this.#bind();
    });
  }

  /** Shows the sentence of the failed connection (`speaking`) or not; the mark `data-error` stays either way. */
  #speak = (speaking: boolean): void => {
    if (this.#sentence === null) return;
    const shown = this.#root?.querySelector(':scope > [role=alert]') ?? null;
    if (speaking && !shown) {
      this.#root ??= this.appendChild(h('span', { class: 'vsil' }));
      this.#root.append(h('small', { role: 'alert' }, this.#sentence));
    } else if (!speaking && shown) {
      this.#root?.remove();
      this.#root = null;
    }
  };

  #fail(error: unknown, shared: boolean): void {
    const message = error instanceof Error ? error.message : String(error);
    const code: unknown = Reflect.get(Object(error), 'code');
    setData(this, 'error', typeof code === 'string' && code !== '' ? code : 'error');
    if (shared) {
      this.#sentence = message;
      failed.set(this, this.#speak);
      reconcile();
      return;
    }
    this.#root ??= this.appendChild(h('span', { class: 'vsil' }));
    this.#root.append(h('small', { role: 'alert' }, message));
  }

  #clear(): void {
    this.#boundGen = null;
    this.#sentence = null;
    this.#session = null;
    this.#borrowedSessionDraft = null;
    this.#borrowedSessionSpeed = null;
    setData(this, 'error', null);
    if (failed.delete(this)) reconcile();
    for (const stop of this.#stops.splice(0)) stop();
    this.#root?.remove();
    this.#root = null;
  }

  async #bind(): Promise<void> {
    this.#clear();
    const binding = ++this.#bindings;
    this.#boundGen = binding;
    let client = this.#client;
    const alive = () =>
      binding === this.#bindings &&
      !this.#bindScheduled &&
      this.isConnected &&
      // Disposal can notify synchronously, before invalidation reaches this borrower.
      (this.#session === null ||
        (this.#session._peekFront() === client &&
          (!this.#borrowedSessionDraft ||
            this.#session._peekDraft() === this.#borrowedSessionDraft) &&
          (!this.#borrowedSessionSpeed ||
            this.#session._peekSpeedPreference() === this.#borrowedSessionSpeed)));
    let shared = false;
    try {
      if (!client) {
        const session = findSessionHost(this);
        if (session) {
          this.#session = session;
          this.own(session._registerBorrower(this));
          client = session.front;
        } else {
          if (this.needsSession)
            throw new Error('Provide a vsil-session or inject client and its launch settings');
          shared = true;
          client = await connect();
          shared = false;
        }
      }
      if (!alive()) return;
      this.#root = this.appendChild(h('span', { class: 'vsil' }));
      await this.draw(client, this.#root, alive);
    } catch (error) {
      if (!alive()) return;
      this.#fail(error, shared);
    }
  }

  /**
   * Binds `element` to one control of `client.controls`: `aria-disabled` (the caller ignores input while it is true),
   * `data-reason` and `data-caution` (the codes), and a sentence in an element that describes it (`aria-describedby`;
   * returned, to be put next to `element`). Empty descriptions and self-evident `QUIET` reasons (`not-running`,
   * `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting`)
   * stay hidden visually while remaining accessible to screen readers.
   */
  protected describe(client: Front, control: OperationName, element: HTMLElement): HTMLElement {
    const why = h('small', { id: `vsil-why-${++ids}`, class: 'vsil-why' });
    element.setAttribute('aria-describedby', why.id);
    const renderWhy = (controls: FrontControls) => {
      const { reason, caution } = controls[control];
      const shown = reason ?? caution;
      const text = shown ? reasonText(shown) : '';
      why.textContent = text;
      why.hidden = text === '' || (shown !== null && QUIET.has(shown.code));
    };
    this.own(
      watch(client.controls, (controls) => {
        const { ok, reason, caution } = controls[control];
        element.setAttribute('aria-disabled', String(!ok));
        setData(element, 'reason', reason?.code ?? null);
        setData(element, 'caution', caution?.code ?? null);
        renderWhy(controls);
      }),
    );
    this.own(onReasonTextChange(() => renderWhy(client.controls.get())));
    return why;
  }

  /**
   * A button bound to one control of `client.controls`. When it cannot be used it stays focusable (`aria-disabled`),
   * the reason is in an element that describes it (`aria-describedby`) and its code is in `data-reason`.
   */
  protected button(
    client: Front,
    label: string,
    control: OperationName,
    action: () => Promise<void>,
  ): [HTMLButtonElement, HTMLElement] {
    const button = h('button', { type: 'button' }, label);
    const why = this.describe(client, control, button);
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') !== 'true') void quietly(action);
    });
    return [button, why];
  }
}

export { VsilPartElement as Part };

// A draft is always borrowed. Session and explicit injection use the same binding rules.
export abstract class DraftPart extends VsilPartElement {
  protected override readonly needsSession = true;
  #draft: LaunchDraft | null = null;
  get draft(): LaunchDraft | null {
    return this.#draft;
  }
  set draft(value: LaunchDraft | null) {
    const next = canonicalHandle(value);
    if (next === this.#draft) return;
    this.#draft = next;
    this.requestRebind();
  }
}
