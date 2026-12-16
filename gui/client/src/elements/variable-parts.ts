// The parts of one variable: show it, set it with a slider, number input, enum select, switch, or write button.
import {
  ActionError,
  DROPPED_MESSAGE,
  WATCH_PERIODS_MS,
  bindMomentary,
  createMomentary,
  hasRange,
  normalizeNumberText,
  noteReasonOf,
  onUiTextChange,
  parseVariableNumber,
  uiText,
  watch,
} from '../index';
import { toActionError } from './write-errors';
import type {
  Front,
  FrontVariable,
  MomentaryControl,
  QueuedWrite,
  Reason,
  RunState,
  VariableRef,
  VariableView,
  WriteValue,
} from '../index';
import type { VsilWriteEventMap, WriteOutcome, WriteQueuedInfo } from './contracts';
import { Part, h, isQuietReason, parseQuietAttr, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';

const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

let noteIds = 0;

function parseFiniteAttr(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = normalizeNumberText(raw);
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : null;
}

function parseStepAttr(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = normalizeNumberText(raw);
  if (trimmed === '') return null;
  if (trimmed === 'any') return 'any';
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? String(n) : null;
}

function enumKey(items: readonly { name: string; value: number }[] | null | undefined): string {
  if (!items || items.length === 0) return '';
  return JSON.stringify(items.map((item) => [item.value, item.name]));
}

/** The line under a variable part: why it cannot be written, or why the last write failed. */
const writeNote = (v: VariableView): string => {
  if (v.problem) return reasonText(v.problem);
  if (!v.can_write && v.why) return reasonText(v.why);
  return v.writing ? uiText('writing') : '';
};

/** Resolves the `Reason` for `<vsil-value>`'s non-live note, preserving synthetic `v.note` overrides. */
const valueNoteReason = (v: VariableView): Reason | null => {
  const canonical = noteReasonOf(v.condition);
  if (canonical) {
    return v.note !== null && v.note !== canonical.message
      ? { code: canonical.code, message: v.note }
      : canonical;
  }
  return v.note ? { code: v.condition.kind, message: v.note } : null;
};

/** Splits `"Peer.variable"` at the first dot, matching `refOf` for failure metadata when `enqueue` fails before queuing. */
function parseFallbackRef(raw: string): VariableRef {
  const dot = raw.indexOf('.');
  return dot > 0 ? { peer: raw.slice(0, dot), name: raw.slice(dot + 1) } : { peer: raw, name: raw };
}

const RUN_BOUNDARY_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
const RUN_BOUNDARY_CONDITIONS = new Set(['unavailable', 'missing', 'waiting', 'ended']);
const RUN_BOUNDARY_REASONS = new Set(['ended', 'not-ready', 'not-running']);

type LocalWriteStatus = 'idle' | 'sending' | 'queued' | 'applied' | 'failed';

/** Per-binding write lifecycle tracker following the latest initiated write (matching `VariableBinder.shown`). */
interface WriteLifecycleTracker {
  enqueueStarted: () => number;
  enqueueQueued: (token: number) => void;
  enqueueFailed: (token: number) => void;
  appliedSucceeded: (token: number) => void;
  appliedFailed: (token: number) => void;
  dropped: () => void;
  hasQueued: () => boolean;
}

/** Per-binding context passed from `VariablePart.draw()` to subclasses. */
interface VariableDrawContext {
  readonly variable: FrontVariable;
  readonly root: HTMLElement;
  readonly note: HTMLElement;
  readonly alive: () => boolean;
  readonly fallbackRef: VariableRef;
  readonly trackLifecycle: WriteLifecycleTracker;
  readonly onRunBoundary: (listener: () => void) => void;
}

/** A part that shows or sets the variable of its `variable` attribute (`"ECU.variable"`). */
export abstract class VsilVariablePartElement extends Part {
  static override observedAttributes = ['variable', 'period-ms', 'quiet'];

  /** Whether the part writes (so that it says why it cannot and tracks `data-write-status`). */
  protected readonly writes: boolean = false;

  get variable(): string {
    return this.getAttribute('variable') ?? '';
  }
  set variable(value: string | null) {
    this.reflectNonEmpty('variable', value);
  }

  get periodMs(): string {
    return this.getAttribute('period-ms') ?? '';
  }
  set periodMs(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('period-ms');
    else this.setAttribute('period-ms', String(value));
  }

  get quiet(): string {
    return this.getAttribute('quiet') ?? '';
  }
  set quiet(value: string | null) {
    this.reflectNonEmpty('quiet', value);
  }

  constructor() {
    super();
    this.upgrade('variable', 'periodMs', 'quiet');
  }

  /** Whether `code` is suppressed visually by the opt-in `quiet` attribute (or default `QUIET` when `includeDefault`). */
  protected isReasonSuppressed(code: string, includeDefault: boolean): boolean {
    if (includeDefault && isQuietReason(code)) return true;
    const matcher = parseQuietAttr(this.getAttribute('quiet'));
    return matcher !== null && matcher(code);
  }

  /** Builds the controls once; returns what to do with each new view. */
  protected abstract build(ctx: VariableDrawContext): (view: VariableView) => void;

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const name = this.getAttribute('variable');
    if (!name) {
      throw new Error(
        `<${this.localName}> needs the attribute variable="ECU.variable" (the ECU's name, a dot and the variable's name)`,
      );
    }
    const rawPeriod = this.getAttribute('period-ms');
    let periodMs: number | undefined;
    if (rawPeriod !== null && rawPeriod !== '') {
      const parsed = Number(rawPeriod);
      if (
        !Number.isFinite(parsed) ||
        parsed < WATCH_PERIOD_MS_MIN ||
        parsed > WATCH_PERIOD_MS_MAX
      ) {
        throw new ActionError(
          'invalid-argument',
          `period-ms must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
          'refused',
        );
      }
      periodMs = parsed;
    }
    const variable = client.variable(name);
    const note = h('small', { id: `vsil-note-${++noteIds}`, class: 'vsil-note' });
    let lastView: VariableView | null = null;
    let nextToken = 0;
    let shownToken = 0;
    let shownStatus: LocalWriteStatus = 'idle';
    let queuedCount = 0;

    const syncWriteStatus = (): void => {
      if (!this.writes || !alive()) return;
      let status: string;
      if (shownToken > 0) {
        status = shownStatus;
      } else {
        const viewKind = lastView ? lastView.write_status.kind : 'idle';
        if (viewKind !== 'idle') status = viewKind;
        else if (lastView?.writing) status = 'sending';
        else if (lastView?.problem) status = 'failed';
        else status = 'idle';
      }
      setData(this, 'writeStatus', status);
    };

    const resetLocalStatus = (): void => {
      shownToken = 0;
      shownStatus = 'idle';
      queuedCount = 0;
      syncWriteStatus();
    };
    const boundaryListeners: (() => void)[] = [];
    const notifyBoundary = (): void => {
      for (const listener of boundaryListeners) listener();
    };

    const show = this.build({
      variable,
      root,
      note,
      alive,
      fallbackRef: parseFallbackRef(name),
      onRunBoundary: (listener) => boundaryListeners.push(listener),
      trackLifecycle: {
        enqueueStarted: () => {
          const token = ++nextToken;
          shownToken = token;
          shownStatus = 'sending';
          syncWriteStatus();
          return token;
        },
        enqueueQueued: (token: number) => {
          queuedCount++;
          if (token === shownToken) shownStatus = 'queued';
          syncWriteStatus();
        },
        enqueueFailed: (token: number) => {
          if (token === shownToken) shownStatus = 'failed';
          syncWriteStatus();
        },
        appliedSucceeded: (token: number) => {
          queuedCount = Math.max(0, queuedCount - 1);
          if (token === shownToken) shownStatus = 'applied';
          syncWriteStatus();
        },
        appliedFailed: (token: number) => {
          queuedCount = Math.max(0, queuedCount - 1);
          if (token === shownToken) shownStatus = 'failed';
          syncWriteStatus();
        },
        dropped: () => {
          shownToken = ++nextToken;
          shownStatus = 'failed';
          syncWriteStatus();
        },
        hasQueued: () => queuedCount > 0,
      },
    });
    root.append(' ', note);
    this.own(() => {
      setData(this, 'stale', null);
      setData(this, 'condition', null);
      setData(this, 'canWrite', null);
      setData(this, 'availability', null);
      setData(this, 'reason', null);
      setData(this, 'writeStatus', null);
    });
    const renderWriteNote = (v: VariableView): void => {
      const text = writeNote(v);
      note.textContent = text;
      setData(this, 'reason', !v.can_write && v.why ? v.why.code : null);
      if (text === '') {
        note.hidden = true;
      } else if (v.problem) {
        note.hidden = this.isReasonSuppressed(v.problem.code, false);
      } else if (!v.can_write && v.why !== null) {
        note.hidden = this.isReasonSuppressed(v.why.code, true);
      } else {
        note.hidden = false;
      }
    };
    if (this.writes) {
      this.own(
        onReasonTextChange(() => {
          if (
            lastView &&
            (lastView.problem !== null || (!lastView.can_write && lastView.why !== null))
          ) {
            renderWriteNote(lastView);
          }
        }),
      );
      this.own(
        onUiTextChange(() => {
          if (lastView && lastView.writing && lastView.problem === null && lastView.can_write) {
            renderWriteNote(lastView);
          }
        }),
      );
    }
    if (this.writes && client.status) {
      let prevRun: RunState | null = null;
      let prevFile: string | null | undefined;
      this.own(
        watch(client.status, (s) => {
          if (prevRun !== null) {
            const runChanged =
              s.run !== prevRun &&
              (RUN_BOUNDARY_STATES.has(s.run) || RUN_BOUNDARY_STATES.has(prevRun));
            const fileChanged = s.file !== prevFile;
            if (runChanged || fileChanged) {
              resetLocalStatus();
              notifyBoundary();
              if (lastView) show(lastView);
            }
          }
          prevRun = s.run;
          prevFile = s.file;
        }),
      );
    }
    let prevConditionKind: string | null = null;
    let prevWhyCode: string | null = null;
    let prevCanWrite: boolean | null = null;
    let prevHasProblem = false;
    const onView = (v: VariableView): void => {
      const condKind = v.condition.kind;
      const whyCode = v.why?.code ?? null;
      if (this.writes && lastView !== null) {
        const enteredBoundary =
          condKind !== prevConditionKind && RUN_BOUNDARY_CONDITIONS.has(condKind);
        const leftBoundary =
          prevConditionKind !== null &&
          RUN_BOUNDARY_CONDITIONS.has(prevConditionKind) &&
          !RUN_BOUNDARY_CONDITIONS.has(condKind);
        const reopenedFromEnded =
          prevCanWrite === false &&
          v.can_write &&
          prevWhyCode !== null &&
          RUN_BOUNDARY_REASONS.has(prevWhyCode);
        const problemClearedExternally =
          prevHasProblem && v.problem === null && shownStatus === 'failed';
        if (enteredBoundary || leftBoundary || reopenedFromEnded || problemClearedExternally) {
          shownToken = 0;
          shownStatus = 'idle';
          if (enteredBoundary || leftBoundary || reopenedFromEnded) {
            queuedCount = 0;
            notifyBoundary();
          }
        }
      }
      lastView = v;
      prevConditionKind = condKind;
      prevWhyCode = whyCode;
      prevCanWrite = v.can_write;
      prevHasProblem = v.problem !== null;
      setData(this, 'stale', String(v.stale));
      setData(this, 'condition', v.condition.kind);
      setData(this, 'canWrite', String(v.can_write));
      setData(this, 'availability', v.availability);
      if (this.writes) {
        renderWriteNote(v);
        syncWriteStatus();
      }
      show(v);
    };
    const stop = variable.subscribe(onView, periodMs !== undefined ? { periodMs } : undefined);
    this.own(stop);
    onView(variable.get());
  }
}

/** Shared base for variable parts that write and emit write lifecycle DOM events. */
export abstract class VsilWritingVariablePartElement extends VsilVariablePartElement {
  protected override readonly writes = true;

  override addEventListener<K extends keyof VsilWriteEventMap>(
    type: K,
    listener: (this: this, ev: VsilWriteEventMap[K]) => unknown,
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

  override removeEventListener<K extends keyof VsilWriteEventMap>(
    type: K,
    listener: (this: this, ev: VsilWriteEventMap[K]) => unknown,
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

  /** Dispatches a bubbling, composed write lifecycle event only while this binding is still alive and connected. */
  protected emitWriteEvent<K extends keyof VsilWriteEventMap>(
    type: K,
    detail: VsilWriteEventMap[K]['detail'],
    alive: () => boolean,
  ): void {
    if (!alive() || !this.isConnected) return;
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  /** Awaits stage 3+4 (`queued.applied()`) and emits `vsil-write-result` without ever leaking unhandled rejections. */
  protected async awaitApplied(
    queued: QueuedWrite,
    token: number,
    ctx: Pick<VariableDrawContext, 'alive' | 'trackLifecycle'>,
    onSettled?: () => void,
  ): Promise<void> {
    try {
      const result = await queued.applied({ allowPausedWait: true });
      if (!ctx.alive()) return;
      ctx.trackLifecycle.appliedSucceeded(token);
      onSettled?.();
      const detail: WriteOutcome = { ok: true, ...result };
      this.emitWriteEvent('vsil-write-result', detail, ctx.alive);
    } catch (error: unknown) {
      if (!ctx.alive()) return;
      ctx.trackLifecycle.appliedFailed(token);
      onSettled?.();
      const detail: WriteOutcome = {
        ok: false,
        peer: queued.peer,
        name: queued.name,
        value: queued.value,
        error: toActionError(error),
        seq: queued.seq,
      };
      this.emitWriteEvent('vsil-write-result', detail, ctx.alive);
    }
  }
}

/** `<vsil-value variable="ECU.variable" [on="LOST" off="ok"] [no-unit] [quiet="..."]>`: the value and its unit; a bool shows as the `on` and `off` text. */
export class VsilValueElement extends VsilVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'on', 'off', 'no-unit', 'quiet'];

  get on(): string {
    return this.getAttribute('on') ?? '';
  }
  set on(value: string | null) {
    this.reflectString('on', value);
  }

  get off(): string {
    return this.getAttribute('off') ?? '';
  }
  set off(value: string | null) {
    this.reflectString('off', value);
  }

  get noUnit(): boolean {
    const raw = this.getAttribute('no-unit');
    return raw !== null && raw.toLowerCase() !== 'false';
  }
  set noUnit(value: boolean) {
    this.toggleAttribute('no-unit', Boolean(value));
  }

  constructor() {
    super();
    this.upgrade('on', 'off', 'noUnit');
  }

  protected build({ root, note }: VariableDrawContext) {
    const output = root.appendChild(h('output'));
    let lastView: VariableView | null = null;
    const renderNote = (v: VariableView): void => {
      const reason = valueNoteReason(v);
      const text = reason ? reasonText(reason) : '';
      note.textContent = text;
      note.hidden = text === '' || (reason !== null && this.isReasonSuppressed(reason.code, false));
    };
    const renderValue = (v: VariableView): void => {
      if (typeof v.value === 'boolean') {
        setData(this, 'on', String(v.value));
        output.textContent = v.value
          ? (this.getAttribute('on') ?? uiText('on'))
          : (this.getAttribute('off') ?? uiText('off'));
      } else {
        setData(this, 'on', null);
        const unit = this.noUnit || !v.unit ? '' : ` ${v.unit}`;
        output.textContent = v.value === null ? '-' : `${v.text}${unit}`;
      }
    };
    this.own(
      onReasonTextChange(() => {
        if (lastView) renderNote(lastView);
      }),
    );
    this.own(
      onUiTextChange(() => {
        if (lastView) renderValue(lastView);
      }),
    );
    return (v: VariableView) => {
      lastView = v;
      renderValue(v);
      renderNote(v);
    };
  }
}

/** `<vsil-meter variable="ECU.variable" [min="0"] [max="4000"] [low] [high] [optimum] [no-unit] [quiet="..."]>`: accessible `<meter>` + `<output>` reflecting explicit attributes and catalog range/unit. */
export class VsilMeterElement extends VsilVariablePartElement {
  static override observedAttributes = [
    'variable',
    'period-ms',
    'min',
    'max',
    'low',
    'high',
    'optimum',
    'no-unit',
    'quiet',
  ];

  get min(): string {
    return this.getAttribute('min') ?? '';
  }
  set min(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('min');
    else this.setAttribute('min', String(value));
  }

  get max(): string {
    return this.getAttribute('max') ?? '';
  }
  set max(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('max');
    else this.setAttribute('max', String(value));
  }

  get low(): string {
    return this.getAttribute('low') ?? '';
  }
  set low(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('low');
    else this.setAttribute('low', String(value));
  }

  get high(): string {
    return this.getAttribute('high') ?? '';
  }
  set high(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('high');
    else this.setAttribute('high', String(value));
  }

  get optimum(): string {
    return this.getAttribute('optimum') ?? '';
  }
  set optimum(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('optimum');
    else this.setAttribute('optimum', String(value));
  }

  get noUnit(): boolean {
    const raw = this.getAttribute('no-unit');
    return raw !== null && raw.toLowerCase() !== 'false';
  }
  set noUnit(value: boolean) {
    this.toggleAttribute('no-unit', Boolean(value));
  }

  constructor() {
    super();
    this.upgrade('min', 'max', 'low', 'high', 'optimum', 'noUnit');
  }

  protected build({ root, note }: VariableDrawContext) {
    const attrMin = parseFiniteAttr(this.getAttribute('min'));
    const attrMax = parseFiniteAttr(this.getAttribute('max'));
    const attrLow = parseFiniteAttr(this.getAttribute('low'));
    const attrHigh = parseFiniteAttr(this.getAttribute('high'));
    const attrOptimum = parseFiniteAttr(this.getAttribute('optimum'));

    const meter = root.appendChild(h('meter', { 'aria-describedby': note.id }));
    const output = root.appendChild(h('output'));
    let lastView: VariableView | null = null;

    const syncNumericAttr = (name: string, val: number | null) => {
      if (val === null) meter.removeAttribute(name);
      else meter.setAttribute(name, String(val));
    };

    syncNumericAttr('low', attrLow);
    syncNumericAttr('high', attrHigh);
    syncNumericAttr('optimum', attrOptimum);

    const renderNote = (v: VariableView): void => {
      let reason = valueNoteReason(v);
      if (reason === null && v.peer_connected === false) {
        reason = { code: 'stale-peer', message: 'ECU disconnected' };
      }
      const text = reason ? reasonText(reason) : '';
      note.textContent = text;
      note.hidden = text === '' || (reason !== null && this.isReasonSuppressed(reason.code, false));
    };

    const renderValue = (v: VariableView): void => {
      const min = attrMin ?? v.min;
      const max = attrMax ?? v.max;
      syncNumericAttr('min', min);
      syncNumericAttr('max', max);
      setData(this, 'stale', String(v.stale || v.peer_connected === false));
      if (typeof v.value === 'number' && Number.isFinite(v.value)) {
        meter.setAttribute('value', String(v.value));
        meter.value = v.value;
        const unit = this.noUnit || !v.unit ? '' : ` ${v.unit}`;
        output.textContent = `${v.text}${unit}`;
      } else if (typeof v.value === 'boolean') {
        meter.setAttribute('value', v.value ? '1' : '0');
        meter.value = v.value ? 1 : 0;
        output.textContent = v.value ? uiText('on') : uiText('off');
      } else {
        meter.removeAttribute('value');
        output.textContent = '-';
      }
    };

    this.own(
      onReasonTextChange(() => {
        if (lastView) renderNote(lastView);
      }),
    );
    this.own(
      onUiTextChange(() => {
        if (lastView) renderValue(lastView);
      }),
    );
    return (v: VariableView) => {
      lastView = v;
      renderValue(v);
      renderNote(v);
    };
  }
}

/** `<vsil-slider variable="ECU.variable">`: a number in the variable's range; it is written when the knob is released. */
export class VsilSliderElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'step', 'min', 'max', 'quiet'];

  get step(): string {
    return this.getAttribute('step') ?? '';
  }
  set step(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('step');
    else this.setAttribute('step', String(value));
  }

  get min(): string {
    return this.getAttribute('min') ?? '';
  }
  set min(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('min');
    else this.setAttribute('min', String(value));
  }

  get max(): string {
    return this.getAttribute('max') ?? '';
  }
  set max(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('max');
    else this.setAttribute('max', String(value));
  }

  constructor() {
    super();
    this.upgrade('step', 'min', 'max');
  }

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, fallbackRef, trackLifecycle } = ctx;
    const attrMin = parseFiniteAttr(this.getAttribute('min'));
    const attrMax = parseFiniteAttr(this.getAttribute('max'));
    const attrStep = parseStepAttr(this.getAttribute('step'));
    const effectiveRange = (v: VariableView) => {
      const min = attrMin ?? v.min;
      const max = attrMax ?? v.max;
      return { min, max, ranged: hasRange({ min, max }) };
    };
    const input = h('input', { type: 'range', 'aria-describedby': note.id });
    // Inside a page's <label> the name is the label's text: the range input already says its value, and the note
    // reaches it as its description (aria-describedby works on a hidden element), so neither goes into the name.
    const output = h('output', { 'aria-hidden': 'true' });
    note.setAttribute('aria-hidden', 'true');
    let dragging = false;
    // Single-slot coalescing (matching VariableBinder): while an enqueue() is in flight, newer slider commits overwrite
    // `pending` so superseded intermediate values never reach the ECU and never emit `vsil-write-queued`.
    let sending = false;
    let pending: { value: number } | null = null;
    const syncKnob = (v: VariableView): void => {
      const busy = v.writing || sending || pending !== null || trackLifecycle.hasQueued();
      // while a write is on its way the knob stays where it was put (the view still has the value that was read)
      if (!dragging && !busy && typeof v.value === 'number') input.value = String(v.value);
      // the output is hidden from a screen reader (it would become part of a label's name): the knob says the value itself
      if (v.value === null || dragging || busy) input.removeAttribute('aria-valuetext');
      else input.setAttribute('aria-valuetext', output.textContent ?? '');
    };

    const send = (value: number): void => {
      if (!alive()) return;
      sending = true;
      const token = trackLifecycle.enqueueStarted();
      void (async () => {
        let queued: QueuedWrite;
        try {
          queued = await variable.enqueue(value);
        } catch (error: unknown) {
          sending = false;
          pending = null;
          if (!alive()) return;
          trackLifecycle.enqueueFailed(token);
          syncKnob(variable.get());
          this.emitWriteEvent(
            'vsil-write-result',
            {
              ok: false,
              peer: fallbackRef.peer,
              name: fallbackRef.name,
              value,
              error: toActionError(error),
            },
            alive,
          );
          return;
        }
        if (!alive()) {
          sending = false;
          pending = null;
          return;
        }
        trackLifecycle.enqueueQueued(token);
        const info: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: queued.peer,
          name: queued.name,
          value: queued.value,
        };
        // Keep `sending` true while dispatching `vsil-write-queued` so re-entrant changes coalesce into `pending`.
        this.emitWriteEvent('vsil-write-queued', info, alive);
        if (!alive()) {
          sending = false;
          pending = null;
          return;
        }
        // Start waiting for stage 3+4 independently so the coalesced next value can enqueue immediately.
        void this.awaitApplied(queued, token, ctx, () => syncKnob(variable.get()));
        sending = false;
        const next = pending;
        pending = null;
        if (next !== null) {
          const current = variable.get();
          const { ranged: currentRanged } = effectiveRange(current);
          if (!input.disabled && current.can_write && currentRanged) {
            send(next.value);
          } else {
            trackLifecycle.dropped();
            syncKnob(current);
            const why = current.why;
            this.emitWriteEvent(
              'vsil-write-result',
              {
                ok: false,
                peer: fallbackRef.peer,
                name: fallbackRef.name,
                value: next.value,
                error: new ActionError(
                  why?.code ?? 'dropped',
                  why?.message ?? DROPPED_MESSAGE,
                  'refused',
                ),
              },
              alive,
            );
          }
        } else {
          syncKnob(variable.get());
        }
      })();
    };

    input.addEventListener('input', () => {
      dragging = true;
      input.removeAttribute('aria-valuetext'); // while the knob moves it says its own position, not the value read
    });
    input.addEventListener('change', () => {
      dragging = false;
      if (!alive() || input.disabled || !variable.get().can_write) return;
      const nextValue = Number(input.value);
      if (!Number.isFinite(nextValue)) return;
      if (sending) {
        pending = { value: nextValue };
        return;
      }
      send(nextValue);
    });
    // A knob let go of where it was picked up gives no `change`: it follows the variable again.
    for (const name of ['pointerup', 'pointercancel', 'keyup', 'blur'])
      input.addEventListener(name, () => (dragging = false));
    root.append(input, ' ', output);
    return (v: VariableView) => {
      const { min, max, ranged } = effectiveRange(v);
      input.disabled = !v.can_write || !ranged;
      if (!v.can_write) dragging = false; // a knob that cannot be released must not stay held
      if (ranged) {
        input.min = String(min);
        input.max = String(max);
        input.step = attrStep ?? (v.step === null ? 'any' : String(v.step));
      } else if (v.can_write && !v.problem) {
        note.textContent = 'this variable has no range to set';
        note.hidden = this.isReasonSuppressed('no-range', false);
        setData(this, 'reason', 'no-range');
      }
      output.textContent = v.value === null ? '-' : `${v.text}${v.unit ? ` ${v.unit}` : ''}`;
      syncKnob(v);
    };
  }
}

/** The value of a `value` attribute: JSON (a number, true, false), else the text as it is. */
const target = (text: string | null): number | boolean | string => {
  if (text === null) return true;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
  } catch {
    // not JSON: it is a text
  }
  return text;
};

/** `<vsil-write variable="ECU.variable" value="false" label="Cut">`: writes one value when pressed (not when it already is that value). */
export class VsilWriteElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'value', 'label'];

  get value(): string | number | boolean | null {
    const raw = this.getAttribute('value');
    return raw === null ? null : target(raw);
  }
  set value(value: string | number | boolean | null) {
    if (value === null || value === undefined) this.removeAttribute('value');
    else this.setAttribute('value', String(value));
  }

  get label(): string {
    return this.getAttribute('label') ?? '';
  }
  set label(value: string | null) {
    this.reflectString('label', value);
  }

  constructor() {
    super();
    this.upgrade('value', 'label');
  }

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, fallbackRef, trackLifecycle } = ctx;
    const value = target(this.getAttribute('value'));
    const button = h(
      'button',
      { type: 'button', 'aria-describedby': note.id },
      this.text('label', `${this.getAttribute('variable')} = ${String(value)}`),
    );
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') === 'true' || !alive()) return;
      const token = trackLifecycle.enqueueStarted();
      void (async () => {
        let queued: QueuedWrite;
        try {
          queued = await variable.enqueue(value);
        } catch (error: unknown) {
          if (!alive()) return;
          trackLifecycle.enqueueFailed(token);
          this.emitWriteEvent(
            'vsil-write-result',
            {
              ok: false,
              peer: fallbackRef.peer,
              name: fallbackRef.name,
              value,
              error: toActionError(error),
            },
            alive,
          );
          return;
        }
        if (!alive()) return;
        trackLifecycle.enqueueQueued(token);
        const info: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: queued.peer,
          name: queued.name,
          value: queued.value,
        };
        this.emitWriteEvent('vsil-write-queued', info, alive);
        if (!alive()) return;
        await this.awaitApplied(queued, token, ctx);
      })();
    });
    root.append(button);
    return (v: VariableView) => {
      const already = v.can_write && v.value === value;
      button.setAttribute('aria-disabled', String(!v.can_write || already));
      if (already && !v.problem) {
        // said to a screen reader (aria-describedby), not shown: the page shows the value itself
        note.textContent = `already ${String(value)}`;
        note.hidden = true;
        setData(this, 'reason', 'already');
      }
    };
  }
}

/** `<vsil-number variable="ECU.variable" [step="1"] [min="0"] [max="100"] [label="Apply"] [quiet="..."]>`: numeric input with draft preservation and explicit submit. */
export class VsilNumberElement extends VsilWritingVariablePartElement {
  static override observedAttributes = [
    'variable',
    'period-ms',
    'step',
    'min',
    'max',
    'label',
    'quiet',
  ];

  get step(): string {
    return this.getAttribute('step') ?? '';
  }
  set step(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('step');
    else this.setAttribute('step', String(value));
  }

  get min(): string {
    return this.getAttribute('min') ?? '';
  }
  set min(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('min');
    else this.setAttribute('min', String(value));
  }

  get max(): string {
    return this.getAttribute('max') ?? '';
  }
  set max(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('max');
    else this.setAttribute('max', String(value));
  }

  get label(): string {
    return this.getAttribute('label') ?? '';
  }
  set label(value: string | null) {
    this.reflectString('label', value);
  }

  constructor() {
    super();
    this.upgrade('step', 'min', 'max', 'label');
  }

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, fallbackRef, trackLifecycle } = ctx;
    const attrMin = parseFiniteAttr(this.getAttribute('min'));
    const attrMax = parseFiniteAttr(this.getAttribute('max'));
    const attrStep = parseStepAttr(this.getAttribute('step'));
    const form = h('form', { novalidate: '' });
    const input = h('input', {
      type: 'text',
      inputmode: 'decimal',
      autocomplete: 'off',
      'aria-describedby': note.id,
    });
    const unit = h('span', { class: 'vsil-unit', 'aria-hidden': 'true' });
    const submitLabel = () => this.getAttribute('label') ?? uiText('apply');
    const submit = h('button', { type: 'submit' }, submitLabel());
    form.append(input, ' ', unit, ' ', submit);
    root.append(form);
    this.own(onUiTextChange(() => (submit.textContent = submitLabel())));

    let editing = false;
    let sending = false;
    let composing = false;
    let validationError: string | null = null;
    ctx.onRunBoundary(() => {
      editing = false;
      validationError = null;
    });

    const syncNote = (v: VariableView): void => {
      if (validationError !== null && v.can_write && !v.problem) {
        note.textContent = validationError;
        note.hidden = false;
        return;
      }
      const text = writeNote(v);
      note.textContent = text;
      if (text === '') {
        note.hidden = true;
      } else if (v.problem) {
        note.hidden = this.isReasonSuppressed(v.problem.code, false);
      } else if (!v.can_write && v.why !== null) {
        note.hidden = this.isReasonSuppressed(v.why.code, true);
      } else {
        note.hidden = false;
      }
    };

    const syncControls = (v: VariableView): void => {
      const disabled = !v.can_write || sending;
      input.disabled = disabled;
      submit.disabled = disabled;
      const busy = v.writing || sending || trackLifecycle.hasQueued();
      if (!editing && !busy) {
        input.value = typeof v.value === 'number' ? String(v.value) : '';
      }
    };

    input.addEventListener('compositionstart', () => (composing = true));
    input.addEventListener('compositionend', () => (composing = false));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.isComposing || composing)) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        editing = false;
        validationError = null;
        const current = variable.get();
        input.value = typeof current.value === 'number' ? String(current.value) : '';
        syncNote(current);
      }
    });
    input.addEventListener('input', () => {
      editing = true;
      validationError = null;
      syncNote(variable.get());
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!alive() || composing || sending || input.disabled) return;
      const current = variable.get();
      if (!current.can_write) return;

      const effectiveMin = attrMin ?? current.min;
      const effectiveMax = attrMax ?? current.max;
      const normalized = normalizeNumberText(input.value);
      const result = parseVariableNumber(
        { type: current.info?.type ?? 'real', min: effectiveMin, max: effectiveMax },
        input.value,
      );

      if ('problem' in result) {
        let message: string;
        switch (result.problem) {
          case 'not-a-number':
            message = 'enter a finite number';
            break;
          case 'not-integer':
            message = 'enter a whole number';
            break;
          case 'invalid-range':
            message = 'invalid range (min is greater than max)';
            break;
          case 'below':
            message = `value must be at least ${effectiveMin}`;
            break;
          case 'above':
            message = `value must be at most ${effectiveMax}`;
            break;
        }
        const parsedNum = normalized === '' ? Number.NaN : Number(normalized);
        validationError = message;
        note.textContent = message;
        note.hidden = false;
        trackLifecycle.dropped();
        this.emitWriteEvent(
          'vsil-write-result',
          {
            ok: false,
            peer: fallbackRef.peer,
            name: fallbackRef.name,
            value: Number.isFinite(parsedNum) ? parsedNum : normalized,
            error: new ActionError('invalid-argument', message, 'refused'),
          },
          alive,
        );
        return;
      }

      const parsed = result.value;

      editing = false;
      validationError = null;
      sending = true;
      syncControls(current);
      const token = trackLifecycle.enqueueStarted();
      void (async () => {
        let queued: QueuedWrite;
        try {
          queued = await variable.enqueue(parsed);
        } catch (error: unknown) {
          sending = false;
          if (!alive()) return;
          trackLifecycle.enqueueFailed(token);
          syncControls(variable.get());
          this.emitWriteEvent(
            'vsil-write-result',
            {
              ok: false,
              peer: fallbackRef.peer,
              name: fallbackRef.name,
              value: parsed,
              error: toActionError(error),
            },
            alive,
          );
          return;
        }
        sending = false;
        if (!alive()) return;
        trackLifecycle.enqueueQueued(token);
        syncControls(variable.get());
        const info: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: queued.peer,
          name: queued.name,
          value: queued.value,
        };
        this.emitWriteEvent('vsil-write-queued', info, alive);
        if (!alive()) return;
        await this.awaitApplied(queued, token, ctx, () => syncControls(variable.get()));
      })();
    });

    return (v: VariableView) => {
      const effectiveMin = attrMin ?? v.min;
      const effectiveMax = attrMax ?? v.max;
      if (effectiveMin !== null && Number.isFinite(effectiveMin)) input.min = String(effectiveMin);
      else input.removeAttribute('min');
      if (effectiveMax !== null && Number.isFinite(effectiveMax)) input.max = String(effectiveMax);
      else input.removeAttribute('max');
      input.step =
        attrStep ?? (v.step !== null ? String(v.step) : v.info?.type === 'integer' ? '1' : 'any');
      unit.textContent = v.unit;
      unit.hidden = !v.unit;
      if (!v.can_write || v.problem) validationError = null;
      syncNote(v);
      syncControls(v);
    };
  }
}

/** `<vsil-select variable="ECU.variable" [quiet="..."]>`: chooses an enum variable's value from its declared enum options. */
export class VsilSelectElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'quiet'];

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, fallbackRef, trackLifecycle } = ctx;
    const select = h('select', { 'aria-describedby': note.id });
    root.append(select);

    let lastKey: string | null = null;
    let hasEnum = false;
    let sendingCount = 0;

    const syncSelection = (v: VariableView): void => {
      if (!hasEnum) return;
      const busy = v.writing || sendingCount > 0 || trackLifecycle.hasQueued();
      if (!busy) select.value = typeof v.value === 'number' ? String(v.value) : '';
    };

    select.addEventListener('change', () => {
      if (!alive() || select.disabled || !hasEnum) return;
      const current = variable.get();
      if (!current.can_write || select.value === '') return;
      const nextValue = Number(select.value);
      if (!Number.isFinite(nextValue)) return;

      sendingCount++;
      const token = trackLifecycle.enqueueStarted();
      void (async () => {
        let queued: QueuedWrite;
        try {
          queued = await variable.enqueue(nextValue);
        } catch (error: unknown) {
          sendingCount = Math.max(0, sendingCount - 1);
          if (!alive()) return;
          trackLifecycle.enqueueFailed(token);
          syncSelection(variable.get());
          this.emitWriteEvent(
            'vsil-write-result',
            {
              ok: false,
              peer: fallbackRef.peer,
              name: fallbackRef.name,
              value: nextValue,
              error: toActionError(error),
            },
            alive,
          );
          return;
        }
        sendingCount = Math.max(0, sendingCount - 1);
        if (!alive()) return;
        trackLifecycle.enqueueQueued(token);
        const info: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: queued.peer,
          name: queued.name,
          value: queued.value,
        };
        this.emitWriteEvent('vsil-write-queued', info, alive);
        if (!alive()) return;
        await this.awaitApplied(queued, token, ctx, () => syncSelection(variable.get()));
      })();
    });

    this.own(
      onUiTextChange(() => {
        if (!hasEnum && select.options.length === 1) {
          select.options[0]!.textContent = uiText('no-options');
        }
      }),
    );

    return (v: VariableView) => {
      const items = v.info?.enum ?? null;
      const nextKey = enumKey(items);
      if (nextKey !== lastKey) {
        lastKey = nextKey;
        hasEnum = nextKey !== '';
        if (!hasEnum) {
          const empty = new Option(uiText('no-options'), '');
          empty.disabled = true;
          select.replaceChildren(empty);
          select.value = '';
        } else {
          select.replaceChildren(
            ...items!.map((item) => new Option(item.name, String(item.value))),
          );
        }
      }
      if (!hasEnum) {
        select.disabled = true;
        if (v.can_write && !v.problem) {
          note.textContent = 'this variable has no enum options';
          note.hidden = this.isReasonSuppressed('no-enum', false);
          setData(this, 'reason', 'no-enum');
        }
      } else {
        select.disabled = !v.can_write;
        syncSelection(v);
      }
    };
  }
}

/** `<vsil-switch variable="ECU.variable" [on="ON" off="OFF"] [quiet="..."]>`: toggles a boolean variable. */
export class VsilSwitchElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'on', 'off', 'quiet'];

  get on(): string {
    return this.getAttribute('on') ?? '';
  }
  set on(value: string | null) {
    this.reflectString('on', value);
  }

  get off(): string {
    return this.getAttribute('off') ?? '';
  }
  set off(value: string | null) {
    this.reflectString('off', value);
  }

  constructor() {
    super();
    this.upgrade('on', 'off');
  }

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, fallbackRef, trackLifecycle } = ctx;
    const button = h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': 'false',
      'aria-describedby': note.id,
    });
    root.append(button);
    this.own(() => setData(this, 'on', null));

    let sending = false;

    const canToggle = (v: VariableView): boolean =>
      v.can_write &&
      (typeof v.value === 'boolean' ||
        (v.value === null && (v.info === null || v.info.type === 'bool')));

    const syncButton = (v: VariableView): void => {
      const isBool = typeof v.value === 'boolean';
      setData(this, 'on', isBool ? String(v.value) : null);
      button.textContent =
        v.value === true
          ? (this.getAttribute('on') ?? uiText('on'))
          : v.value === false
            ? (this.getAttribute('off') ?? uiText('off'))
            : '-';
      button.setAttribute('aria-checked', String(v.value === true));
      button.setAttribute(
        'aria-disabled',
        String(!canToggle(v) || v.writing || sending || trackLifecycle.hasQueued()),
      );
    };
    this.own(onUiTextChange(() => syncButton(variable.get())));

    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') === 'true' || !alive()) return;
      const current = variable.get();
      if (!canToggle(current)) return;
      const nextValue = !(current.value === true);
      sending = true;
      syncButton(current);
      const token = trackLifecycle.enqueueStarted();
      void (async () => {
        let queued: QueuedWrite;
        try {
          queued = await variable.enqueue(nextValue);
        } catch (error: unknown) {
          sending = false;
          if (!alive()) return;
          trackLifecycle.enqueueFailed(token);
          syncButton(variable.get());
          this.emitWriteEvent(
            'vsil-write-result',
            {
              ok: false,
              peer: fallbackRef.peer,
              name: fallbackRef.name,
              value: nextValue,
              error: toActionError(error),
            },
            alive,
          );
          return;
        }
        sending = false;
        if (!alive()) return;
        trackLifecycle.enqueueQueued(token);
        syncButton(variable.get());
        const info: WriteQueuedInfo = {
          run_id: queued.run_id,
          seq: queued.seq,
          peer: queued.peer,
          name: queued.name,
          value: queued.value,
        };
        this.emitWriteEvent('vsil-write-queued', info, alive);
        if (!alive()) return;
        await this.awaitApplied(queued, token, ctx, () => syncButton(variable.get()));
      })();
    });

    return syncButton;
  }
}

function coerceMomentaryValue(
  raw: string | null,
  isOn: boolean,
  varType: string | null | undefined,
): WriteValue {
  const numeric = varType === 'integer' || varType === 'real' || varType === 'enum';
  if (raw === null) {
    return numeric ? (isOn ? 1 : 0) : isOn;
  }
  const parsed = target(raw);
  if (varType === 'bool') {
    if (parsed === 1) return true;
    if (parsed === 0) return false;
  } else if (numeric) {
    if (parsed === true) return 1;
    if (parsed === false) return 0;
  }
  return parsed;
}

/**
 * `<vsil-momentary variable="ECU.variable" [on="1"] [off="0"] [allow-while-paused] [label="Horn"] [quiet="..."]>`:
 * press-and-hold momentary control wrapping `createMomentary` and `bindMomentary`.
 * Writes `on` on primary pointer press or Space/Enter (non-repeat) and reliably writes `off` on release,
 * pointer cancel / lost capture, blur, visibility hidden, pagehide (`keepalive: true`), or disconnect.
 */
export class VsilMomentaryElement extends Part {
  static override observedAttributes = [
    'variable',
    'period-ms',
    'on',
    'off',
    'allow-while-paused',
    'label',
    'quiet',
  ];

  get variable(): string {
    return this.getAttribute('variable') ?? '';
  }
  set variable(value: string | null) {
    this.reflectNonEmpty('variable', value);
  }

  get periodMs(): string {
    return this.getAttribute('period-ms') ?? '';
  }
  set periodMs(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('period-ms');
    else this.setAttribute('period-ms', String(value));
  }

  get on(): string {
    return this.getAttribute('on') ?? '';
  }
  set on(value: string | number | boolean | null) {
    if (value === null || value === undefined) this.removeAttribute('on');
    else this.setAttribute('on', String(value));
  }

  get off(): string {
    return this.getAttribute('off') ?? '';
  }
  set off(value: string | number | boolean | null) {
    if (value === null || value === undefined) this.removeAttribute('off');
    else this.setAttribute('off', String(value));
  }

  get allowWhilePaused(): boolean {
    const raw = this.getAttribute('allow-while-paused');
    return raw !== null && raw.toLowerCase() !== 'false';
  }
  set allowWhilePaused(value: boolean) {
    this.toggleAttribute('allow-while-paused', Boolean(value));
  }

  get label(): string {
    return this.getAttribute('label') ?? '';
  }
  set label(value: string | null) {
    this.reflectString('label', value);
  }

  get quiet(): string {
    return this.getAttribute('quiet') ?? '';
  }
  set quiet(value: string | null) {
    this.reflectNonEmpty('quiet', value);
  }

  constructor() {
    super();
    this.upgrade('variable', 'periodMs', 'on', 'off', 'allowWhilePaused', 'label', 'quiet');
  }

  #isSuppressed(code: string, includeDefault: boolean): boolean {
    if (includeDefault && isQuietReason(code)) return true;
    const matcher = parseQuietAttr(this.getAttribute('quiet'));
    return matcher !== null && matcher(code);
  }

  protected draw(client: Front, root: HTMLElement): void {
    const name = this.getAttribute('variable');
    if (!name) {
      throw new Error(
        `<${this.localName}> needs the attribute variable="ECU.variable" (the ECU's name, a dot and the variable's name)`,
      );
    }
    const rawPeriod = this.getAttribute('period-ms');
    let periodMs: number | undefined;
    if (rawPeriod !== null && rawPeriod !== '') {
      const parsed = Number(rawPeriod);
      if (
        !Number.isFinite(parsed) ||
        parsed < WATCH_PERIOD_MS_MIN ||
        parsed > WATCH_PERIOD_MS_MAX
      ) {
        throw new ActionError(
          'invalid-argument',
          `period-ms must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
          'refused',
        );
      }
      periodMs = parsed;
    }

    const note = h('small', { id: `vsil-note-${++noteIds}`, class: 'vsil-note' });
    const button = h(
      'button',
      {
        type: 'button',
        'aria-pressed': 'false',
        'aria-describedby': note.id,
      },
      this.text('label', name),
    );
    root.append(button, ' ', note);

    const onAttr = this.getAttribute('on');
    const offAttr = this.getAttribute('off');
    const allowWhilePaused = this.allowWhilePaused;

    const initialType = client.variable(name).get().info?.type;
    let currentOn = coerceMomentaryValue(onAttr, true, initialType);
    let currentOff = coerceMomentaryValue(offAttr, false, initialType);
    let control: MomentaryControl | null = null;
    let unbind: (() => void) | null = null;
    let stopState: (() => void) | null = null;

    const onKeyDownPreventScroll = (event: KeyboardEvent) => {
      if (
        (event.code === 'Space' || event.code === 'Enter') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
      }
    };
    const onButtonBlur = () => {
      control?.releaseAll();
    };
    button.addEventListener('keydown', onKeyDownPreventScroll);
    button.addEventListener('blur', onButtonBlur);

    const renderState = () => {
      if (!control) return;
      const s = control.state.get();
      button.setAttribute('aria-pressed', String(s.pressed));
      button.setAttribute('aria-disabled', String(!s.enabled));
      setData(this, 'pressed', String(s.pressed));
      setData(this, 'canWrite', String(s.enabled));
      setData(this, 'reason', !s.enabled && s.reason ? s.reason.code : null);
      setData(this, 'releaseUnconfirmed', s.release_unconfirmed ? 'true' : null);
      setData(this, 'writeStatus', s.writing ? 'sending' : s.problem !== null ? 'failed' : 'idle');
      let text = '';
      if (s.release_unconfirmed) {
        const unconfirmedText = reasonText({
          code: 'release-unconfirmed',
          message: 'release was not confirmed: check the ECU value',
        });
        text = s.problem ? `${unconfirmedText} (${reasonText(s.problem)})` : unconfirmedText;
        note.hidden = text === '' || this.#isSuppressed('release-unconfirmed', false);
      } else if (s.problem) {
        text = reasonText(s.problem);
        note.hidden = text === '' || this.#isSuppressed(s.problem.code, false);
      } else if (!s.enabled && s.reason) {
        text = reasonText(s.reason);
        note.hidden = text === '' || this.#isSuppressed(s.reason.code, true);
      } else if (s.writing) {
        text = uiText('writing');
        note.hidden = false;
      } else {
        note.hidden = true;
      }
      note.textContent = text;
    };

    const mountControl = (onVal: WriteValue, offVal: WriteValue) => {
      stopState?.();
      unbind?.();
      control?.close();
      currentOn = onVal;
      currentOff = offVal;
      control = createMomentary(client, name, {
        on: onVal,
        off: offVal,
        allowWhilePaused,
        ...(periodMs !== undefined ? { periodMs } : {}),
      });
      unbind = bindMomentary(control, button, {
        activeClass: 'active',
        syncDisabled: false,
        pointerCapture: true,
        releaseOnPageExit: true,
        keys: ['Space', 'Enter'],
        keyTarget: button,
        shouldHandleKey: (event) => !event.ctrlKey && !event.metaKey && !event.altKey,
      });
      stopState = control.state.subscribe((s) => {
        const varType = s.view.info?.type;
        if (!s.pressed && !s.writing && varType !== undefined) {
          const nextOn = coerceMomentaryValue(onAttr, true, varType);
          const nextOff = coerceMomentaryValue(offAttr, false, varType);
          if (!Object.is(nextOn, currentOn) || !Object.is(nextOff, currentOff)) {
            mountControl(nextOn, nextOff);
            return;
          }
        }
        renderState();
      });
      renderState();
    };

    mountControl(currentOn, currentOff);

    this.own(onReasonTextChange(renderState));
    this.own(onUiTextChange(renderState));
    this.own(() => {
      button.removeEventListener('keydown', onKeyDownPreventScroll);
      button.removeEventListener('blur', onButtonBlur);
      stopState?.();
      stopState = null;
      unbind?.();
      unbind = null;
      control?.close();
      control = null;
      setData(this, 'pressed', null);
      setData(this, 'canWrite', null);
      setData(this, 'reason', null);
      setData(this, 'releaseUnconfirmed', null);
      setData(this, 'writeStatus', null);
    });
  }
}
