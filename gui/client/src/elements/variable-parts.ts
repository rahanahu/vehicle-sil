// The parts of one variable: show it, set it with a slider, number input, enum select, switch, or write button.
import { tryGetLowClient } from '../front-low';
import { ActionError, watch } from '../index';
import { WATCH_PERIODS_MS } from '../low';
import {
  appliedRangeValue,
  bindMomentary,
  createMomentary,
  hasRange,
  normalizeNumberText,
  parseVariableNumber,
} from '../ui';
import { REJECTED_VARIABLE_NOTE, noteReasonOf } from '../front-variable';
import { onUiTextChange, uiText } from './ui-text';
import {
  BIND_RANGE_INTERNAL_SYMBOL,
  attachWriteInitiator,
  failurePhaseOf,
  readElementViewMeta,
  toActionError,
} from './write-errors';
import type {
  BindRangeOptions,
  Front,
  FrontVariable,
  FrontWriteOptions,
  ManualInputs,
  Reason,
  RunInputPin,
  RunState,
  RunTarget,
  VariableRef,
  VariableView,
  WriteOutcomePhase,
  WriteTargetRef,
  WriteValue,
} from '../index';
import type { MomentaryControl } from '../ui';
import type {
  SliderCommitMode,
  VsilWriteEventMap,
  WriteOutcome,
  WriteQueuedInfo,
} from './contracts';
import { Part, h, isQuietReason, parseQuietAttr, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import { borrowManualInputs } from './manual-scope';
import {
  bindPinnedWriteButton,
  bindPinnedWriteSelect,
  createStatusPinTracker,
  sameOptionalPeerTarget,
  sameRunTarget,
  snapshotPeerTarget,
  snapshotRunTarget,
} from './target-pin';
import type { StatusPinTracker } from './target-pin';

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
  if (v.condition.kind !== 'live') {
    if (v.why?.code === 'rejected') {
      return { code: 'rejected', message: v.note ?? v.why.message };
    }
    if (v.note === REJECTED_VARIABLE_NOTE) {
      return { code: 'rejected', message: v.note };
    }
  }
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

function ordinaryBusy(ctx: VariableDrawContext, view: VariableView): boolean {
  return ctx.manual?.busy === true && view.info?.role !== 'parameter';
}

/** Per-binding context passed from `VariablePart.draw()` to subclasses. */
interface VariableDrawContext {
  readonly client: Front;
  readonly variable: FrontVariable;
  readonly root: HTMLElement;
  readonly note: HTMLElement;
  readonly alive: () => boolean;
  readonly periodMs: number | undefined;
  readonly fallbackRef: VariableRef;
  readonly initiator: symbol;
  readonly tracker: StatusPinTracker | null;
  readonly onRunBoundary: (listener: () => void) => void;
  readonly manual?: ManualInputs;
  readonly manualPending: () => WriteValue | null;
  readonly initiateEnqueue: (
    value: WriteValue,
    pinnedTarget: RunTarget | null,
    pin?: RunInputPin,
    pinnedPeerTarget?: WriteTargetRef | null,
  ) => void;
  readonly rejectInput: (message: string, value: WriteValue) => void;
  readonly clearInvalidInput: () => void;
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
    const fallbackRef = parseFallbackRef(name);
    const normalInput = ['vsil-slider', 'vsil-number', 'vsil-select', 'vsil-switch'].includes(
      this.localName,
    );
    const borrowed = normalInput ? borrowManualInputs(this, client) : null;
    if (borrowed) this.own(borrowed.release);
    const initiator = Symbol(this.localName);
    const tracker = this.writes ? createStatusPinTracker(client) : null;
    if (tracker) this.own(tracker.stop);

    let lastView: VariableView | null = null;
    let lastSeenTransitionSeq = readElementViewMeta(variable.get())?.transitionSeq ?? 0;
    // Only an unresolved enqueue without a coordinator event can need a fallback.
    const pendingFallbacks = new Set<symbol>();

    const dispatchWriteEvent = <K extends keyof VsilWriteEventMap>(
      type: K,
      detail: VsilWriteEventMap[K]['detail'],
    ): void => {
      if (!alive() || !this.isConnected) return;
      this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
    };

    const syncWriteStatus = (v: VariableView): void => {
      if (!this.writes || !alive()) return;
      setData(this, 'writeStatus', v.write_phase);
    };

    const emitCoordinatorTransitions = (v: VariableView): void => {
      if (!this.writes) return;
      const meta = readElementViewMeta(v);
      if (!meta || meta.transitionSeq <= lastSeenTransitionSeq) return;
      for (const t of [...meta.transitions]) {
        if (t.transitionSeq <= lastSeenTransitionSeq) continue;
        lastSeenTransitionSeq = t.transitionSeq;
        if (t.initiator !== initiator) continue;
        if (t.callId !== null) pendingFallbacks.delete(t.callId);
        if (!alive() || !this.isConnected) return;
        if (t.kind === 'queued') {
          if (t.seq === null) continue;
          const info: WriteQueuedInfo = {
            run_id: t.run_id,
            seq: t.seq,
            peer: t.peer,
            name: t.name,
            value: t.value,
          };
          dispatchWriteEvent('vsil-write-queued', info);
        } else if (t.kind === 'applied') {
          if (t.seq === null) continue;
          const detail: WriteOutcome = {
            ok: true,
            run_id: t.run_id,
            seq: t.seq,
            peer: t.peer,
            name: t.name,
            value: t.value,
            applied_at_ms: t.at_ms,
            late: t.late,
          };
          dispatchWriteEvent('vsil-write-result', detail);
        } else {
          const error =
            t.error ??
            new ActionError(
              t.code ?? t.kind,
              t.message ?? t.kind,
              t.kind === 'unknown' ? 'unknown' : 'refused',
              [],
              undefined,
              t.operation,
            );
          const detail: WriteOutcome = {
            ok: false,
            peer: t.peer,
            name: t.name,
            value: t.value,
            error,
            phase: t.kind,
            ...(t.seq !== null ? { seq: t.seq } : {}),
          };
          dispatchWriteEvent('vsil-write-result', detail);
        }
      }
    };

    const boundaryListeners: (() => void)[] = [];
    const notifyBoundary = (): void => {
      for (const listener of boundaryListeners) listener();
    };

    const initiateEnqueue = (
      value: WriteValue,
      pinnedTarget: RunTarget | null,
      pin?: RunInputPin,
      pinnedPeerTarget?: WriteTargetRef | null,
    ): void => {
      if (!alive()) return;
      if (borrowed && variable.get().info?.role !== 'parameter') {
        if (!pinnedTarget || !sameRunTarget(pinnedTarget, snapshotRunTarget(client))) return;
        const result = borrowed.manual.stage(fallbackRef, value, pin);
        if (result === 'refused') show(variable.get());
        if (result !== 'running') return;
      }
      const callId = Symbol('write-call');
      const opts: FrontWriteOptions = {
        ...(pinnedTarget !== null ? { target: pinnedTarget } : {}),
        ...(pinnedPeerTarget != null ? { targets: { [fallbackRef.peer]: pinnedPeerTarget } } : {}),
        ...(borrowed && variable.get().info?.role !== 'parameter'
          ? { signal: borrowed.manual.signal }
          : {}),
      };
      attachWriteInitiator(opts, initiator, callId);
      // A refusal can be published synchronously inside enqueue, before it returns.
      pendingFallbacks.add(callId);
      const submit = async () => {
        try {
          await variable.enqueue(value, opts);
          pendingFallbacks.delete(callId);
        } catch (error) {
          if (!pendingFallbacks.delete(callId) || !alive() || !this.isConnected) return;
          const actionErr = toActionError(error);
          if (
            actionErr.code === 'closed' ||
            actionErr.code === 'session-changed' ||
            actionErr.code === 'not-running'
          ) {
            return;
          }
          if (!sameRunTarget(pinnedTarget, snapshotRunTarget(client))) return;
          const phase = failurePhaseOf(actionErr);
          const detail: WriteOutcome = {
            ok: false,
            peer: fallbackRef.peer,
            name: fallbackRef.name,
            value,
            error: actionErr,
            phase,
            ...(actionErr.operation ? { seq: actionErr.operation.seq } : {}),
          };
          dispatchWriteEvent('vsil-write-result', detail);
        }
      };
      void submit();
    };

    const rejectInput = (message: string, value: WriteValue): void => {
      if (!alive()) return;
      const meta = readElementViewMeta(variable.get());
      if (meta?.reject) {
        meta.reject(message, initiator, value);
        return;
      }
      setData(this, 'writeStatus', 'not-applied');
      const detail: WriteOutcome = {
        ok: false,
        peer: fallbackRef.peer,
        name: fallbackRef.name,
        value,
        error: new ActionError('invalid-argument', message, 'refused'),
        phase: 'not-applied',
      };
      dispatchWriteEvent('vsil-write-result', detail);
    };

    const clearInvalidInput = (): void => {
      readElementViewMeta(variable.get())?.clearInvalid?.();
    };

    const show = this.build({
      client,
      variable,
      root,
      note,
      alive,
      periodMs,
      fallbackRef,
      initiator,
      tracker,
      onRunBoundary: (listener) => boundaryListeners.push(listener),
      initiateEnqueue,
      ...(borrowed ? { manual: borrowed.manual } : {}),
      manualPending: () => borrowed?.manual.pending(fallbackRef) ?? null,
      rejectInput,
      clearInvalidInput,
    });
    const draft = borrowed ? h('small', { class: 'vsil-unsent' }) : null;
    if (draft) root.append(' ', draft);
    root.append(' ', note);
    this.own(() => {
      setData(this, 'unsent', null);
      pendingFallbacks.clear();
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
      let prevTarget: RunTarget | null | undefined;
      this.own(
        watch(client.status, (s) => {
          const nextTarget = s.target
            ? { instance: s.target.instance, run_id: s.target.run_id }
            : null;
          if (prevRun !== null) {
            const runChanged =
              s.run !== prevRun &&
              (RUN_BOUNDARY_STATES.has(s.run) || RUN_BOUNDARY_STATES.has(prevRun));
            const fileChanged = s.file !== prevFile;
            const targetChanged =
              prevTarget !== undefined && !sameRunTarget(prevTarget, nextTarget);
            if (runChanged || fileChanged || targetChanged) {
              notifyBoundary();
              if (lastView) show(lastView);
            }
          }
          prevRun = s.run;
          prevFile = s.file;
          prevTarget = nextTarget;
        }),
      );
    }
    let prevConditionKind: string | null = null;
    let prevWhyCode: string | null = null;
    let prevCanWrite: boolean | null = null;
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
        if (enteredBoundary || leftBoundary || reopenedFromEnded) {
          notifyBoundary();
        }
      }
      lastView = v;
      prevConditionKind = condKind;
      prevWhyCode = whyCode;
      prevCanWrite = v.can_write;
      setData(this, 'stale', String(v.stale));
      setData(this, 'condition', v.condition.kind);
      setData(this, 'canWrite', String(v.can_write));
      setData(this, 'availability', v.availability);
      if (this.writes) {
        renderWriteNote(v);
        syncWriteStatus(v);
      }
      if (draft && borrowed) {
        const pending = borrowed.manual.pending(fallbackRef);
        setData(this, 'unsent', pending === null ? null : 'true');
        draft.hidden = pending === null;
        draft.textContent = pending === null ? '' : `Unsent: ${pending} (measured: ${v.text})`;
      }
      show(v);
      if (this.writes) {
        emitCoordinatorTransitions(v);
      }
    };
    if (borrowed) this.own(borrowed.manual.changes.subscribe(() => onView(variable.get())));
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

/** `<vsil-slider variable="ECU.variable" [commit-on="change"|"input"]>`: a number in the variable's range delegated to `FrontVariable.bindRange()`. */
export class VsilSliderElement extends VsilWritingVariablePartElement {
  static override observedAttributes = [
    'variable',
    'period-ms',
    'step',
    'min',
    'max',
    'commit-on',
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

  get commitOn(): SliderCommitMode {
    return this.getAttribute('commit-on') === 'input' ? 'input' : 'change';
  }
  set commitOn(value: SliderCommitMode | null) {
    if (value === null || value === undefined || String(value) === '') {
      this.removeAttribute('commit-on');
    } else {
      this.setAttribute('commit-on', value === 'input' ? 'input' : 'change');
    }
  }

  constructor() {
    super();
    this.upgrade('step', 'min', 'max', 'commitOn');
  }

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, periodMs, initiator } = ctx;
    const attrMin = parseFiniteAttr(this.getAttribute('min'));
    const attrMax = parseFiniteAttr(this.getAttribute('max'));
    const attrStep = parseStepAttr(this.getAttribute('step'));
    const commitOn = this.commitOn;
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
    root.append(input, ' ', output);

    let knobLocked = false;
    let hadPosition = false;
    const syncDisplay = (v: VariableView, locked: boolean, ranged: boolean): void => {
      knobLocked = locked;
      // A native range has no empty value. While waiting for the new ECU, its
      // last thumb position must not be read aloud or used by the arrow keys.
      const hasValue = typeof (ctx.manualPending() ?? v.display_value) === 'number';
      if (hasValue) hadPosition = true;
      if (hadPosition && !hasValue && v.condition.kind === 'waiting') input.hidden = true;
      else if (hasValue && !locked) input.hidden = false;
      if (input.hidden) input.disabled = true;
      if (!ranged && v.can_write && !v.problem) {
        note.textContent = 'this variable has no range to set';
        note.hidden = this.isReasonSuppressed('no-range', false);
        setData(this, 'reason', 'no-range');
      }
      output.textContent = v.value === null ? '-' : `${v.text}${v.unit ? ` ${v.unit}` : ''}`;
      if (
        v.value === null ||
        locked ||
        v.writing ||
        (appliedRangeValue(v.condition, v.write_status) !== null && input.valueAsNumber !== v.value)
      )
        input.removeAttribute('aria-valuetext');
      else input.setAttribute('aria-valuetext', output.textContent ?? '');
    };

    const bindOpts: BindRangeOptions = {
      commitOn,
      ...(ctx.manual ? { manual: ctx.manual } : {}),
      ...(periodMs !== undefined ? { periodMs } : {}),
    };
    Object.defineProperty(bindOpts, BIND_RANGE_INTERNAL_SYMBOL, {
      value: {
        initiator,
        alive: () => alive() && !input.hidden,
        attrMin,
        attrMax,
        attrStep,
        requireRange: true,
        onStaleInput: () => {
          input.hidden = true;
          input.disabled = true;
        },
        onSync: syncDisplay,
      },
      enumerable: false,
      configurable: true,
      writable: false,
    });
    this.own(variable.bindRange(input, bindOpts));

    return (v: VariableView) => {
      const { ranged } = effectiveRange(v);
      syncDisplay(v, knobLocked, ranged);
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

/** `<vsil-write variable="ECU.variable" value="false" label="Cut" [quiet="..."]>`: writes one value when pressed (not when it already is that value). */
export class VsilWriteElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'value', 'label', 'quiet'];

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
    const { root, note, alive, tracker, initiateEnqueue } = ctx;
    const value = target(this.getAttribute('value'));
    const button = h(
      'button',
      { type: 'button', 'aria-describedby': note.id },
      this.text('label', `${this.getAttribute('variable')} = ${String(value)}`),
    );
    root.append(button);
    this.own(
      bindPinnedWriteButton({
        button,
        root,
        tracker: tracker!,
        alive,
        peer: ctx.fallbackRef.peer,
        onInvoke: (pinnedTarget, pin, pinnedPeerTarget) => {
          initiateEnqueue(value, pinnedTarget, pin, pinnedPeerTarget);
        },
      }),
    );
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
    const {
      variable,
      root,
      note,
      alive,
      tracker,
      initiateEnqueue,
      rejectInput,
      clearInvalidInput,
    } = ctx;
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

    interface NumberPin {
      readonly kind: 'pinned';
      readonly pin: RunInputPin;
      readonly peerTarget: WriteTargetRef | null;
    }

    let editing = false;
    let composing = false;
    let validationError: string | null = null;
    let editPin: NumberPin | { readonly kind: 'invalidated' } | undefined;
    let submitPin:
      { readonly pin: RunInputPin; readonly peerTarget: WriteTargetRef | null } | undefined;
    let inputEnterHeld = false;
    let blurExpireTimer: ReturnType<typeof setTimeout> | undefined;
    const pinTracker = tracker!;
    const currentPeerTarget = () => snapshotPeerTarget(ctx.client, ctx.fallbackRef.peer);
    // An Apply gesture can't move an older edit into the next pause or next peer generation.
    const currentEdit = (pin: RunInputPin, peerTarget: WriteTargetRef | null) =>
      pinTracker.isCurrent(pin, ctx.manual ? 'point' : 'run') &&
      sameOptionalPeerTarget(peerTarget, currentPeerTarget());
    const clearBlurExpire = (): void => {
      clearTimeout(blurExpireTimer);
      blurExpireTimer = undefined;
    };

    const schedulePinExpire = (): void => {
      clearBlurExpire();
      blurExpireTimer = setTimeout(() => {
        blurExpireTimer = undefined;
        const active = submit.ownerDocument.activeElement;
        if (active === input || active === submit || inputEnterHeld) return;
        if (!editing || editPin?.kind === 'invalidated') editPin = undefined;
      }, 0);
    };

    const restoreInputValue = (v: VariableView): void => {
      const shown = ctx.manualPending() ?? v.display_value;
      input.value = typeof shown === 'number' && Number.isFinite(shown) ? String(shown) : '';
    };

    const invalidateActiveEdit = (): void => {
      clearBlurExpire();
      const hadEdit = editing || editPin !== undefined;
      editing = false;
      composing = false;
      validationError = null;
      if (hadEdit) {
        editPin = { kind: 'invalidated' };
        restoreInputValue(variable.get());
        if (!inputEnterHeld) schedulePinExpire();
      }
    };

    const checkEdit = () => {
      if (editPin?.kind === 'pinned' && !currentEdit(editPin.pin, editPin.peerTarget)) {
        invalidateActiveEdit();
      }
    };
    this.own(pinTracker.onChange(checkEdit));
    // An epoch can change without a status change. Drop stale text before the next digit.
    const lowSession = tryGetLowClient(ctx.client)?.session.session;
    if (lowSession) this.own(lowSession.subscribe(checkEdit));
    ctx.onRunBoundary(invalidateActiveEdit);
    this.own(clearBlurExpire);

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
      const sending = v.write_phase === 'sending';
      const disabled = !v.can_write || sending || ordinaryBusy(ctx, v);
      input.disabled = disabled;
      submit.disabled = disabled;
      if (!editing) {
        restoreInputValue(v);
      }
    };

    const captureEditPin = (): void => {
      clearBlurExpire();
      editPin = { kind: 'pinned', pin: pinTracker.capture(), peerTarget: currentPeerTarget() };
    };

    input.addEventListener('focus', () => {
      clearBlurExpire();
      if (editPin === undefined) captureEditPin();
    });
    input.addEventListener('blur', (event) => {
      inputEnterHeld = false;
      if (event.relatedTarget !== submit) schedulePinExpire();
    });
    // Every native click, including label forwarding and implicit Enter,
    // submits only through the gesture binder.
    submit.addEventListener('click', (event) => event.preventDefault());
    this.own(
      bindPinnedWriteButton({
        button: submit,
        root,
        tracker: pinTracker,
        alive,
        peer: ctx.fallbackRef.peer,
        onInvoke: (_target, pin, peerTarget) => {
          submitPin = { pin, peerTarget };
          try {
            form.requestSubmit(submit);
          } finally {
            submitPin = undefined;
          }
        },
      }),
    );
    submit.addEventListener('click', () => {
      // A discarded Apply consumes the stale edit, even without a submit event.
      if (!inputEnterHeld && editPin?.kind === 'invalidated') editPin = undefined;
    });
    submit.addEventListener('blur', schedulePinExpire);
    input.addEventListener('compositionstart', () => (composing = true));
    input.addEventListener('compositionend', () => (composing = false));
    // A held digit or deletion key must not start a new draft after invalidation.
    let held: { code: string; pin: RunInputPin; peerTarget: WriteTargetRef | null } | undefined;
    input.addEventListener('keydown', (event) => {
      if (!event.repeat) {
        held = { code: event.code, pin: pinTracker.capture(), peerTarget: currentPeerTarget() };
      } else if (held?.code !== event.code || !currentEdit(held.pin, held.peerTarget)) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Enter') {
        if (event.isComposing || composing) {
          event.preventDefault();
          return;
        }
        inputEnterHeld = true;
        if (event.repeat) {
          event.preventDefault();
          if (editPin === undefined) {
            clearBlurExpire();
            editPin = { kind: 'invalidated' };
          }
          return;
        }
        return;
      }
      if (event.key === 'Escape') {
        editing = false;
        editPin = undefined;
        validationError = null;
        clearInvalidInput();
        const current = variable.get();
        restoreInputValue(current);
        syncNote(current);
      }
    });
    input.addEventListener('keyup', (event) => {
      if (event.key !== 'Enter' || !inputEnterHeld) return;
      inputEnterHeld = false;
      if (editPin?.kind === 'invalidated') editPin = undefined;
    });
    input.addEventListener('input', () => {
      editing = true;
      validationError = null;
      clearInvalidInput();
      if (editPin?.kind !== 'pinned' || !currentEdit(editPin.pin, editPin.peerTarget)) {
        captureEditPin();
      }
      syncNote(variable.get());
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      clearBlurExpire();
      const pin = editPin;
      if (!alive() || composing || input.disabled) return;
      const current = variable.get();
      if (!current.can_write || current.write_phase === 'sending') return;

      if (
        pin?.kind === 'invalidated' ||
        (pin && !currentEdit(pin.pin, pin.peerTarget)) ||
        (submitPin && !currentEdit(submitPin.pin, submitPin.peerTarget))
      ) {
        editing = false;
        validationError = null;
        editPin = inputEnterHeld ? { kind: 'invalidated' } : undefined;
        restoreInputValue(current);
        syncNote(current);
        return;
      }
      const commitPin = submitPin?.pin ?? pin?.pin ?? pinTracker.capture();
      const commitPeerTarget =
        submitPin !== undefined
          ? submitPin.peerTarget
          : pin !== undefined
            ? pin.peerTarget
            : currentPeerTarget();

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
        rejectInput(message, Number.isFinite(parsedNum) ? parsedNum : normalized);
        return;
      }

      const parsed = result.value;
      editing = false;
      validationError = null;
      editPin = inputEnterHeld ? { kind: 'invalidated' } : undefined;
      initiateEnqueue(parsed, commitPin.target, commitPin, commitPeerTarget);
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
      if (!v.can_write || (v.problem && v.write_status.kind !== 'invalid')) validationError = null;
      syncNote(v);
      syncControls(v);
    };
  }
}

/** `<vsil-select variable="ECU.variable" [quiet="..."]>`: chooses an enum variable's value from its declared enum options. */
export class VsilSelectElement extends VsilWritingVariablePartElement {
  static override observedAttributes = ['variable', 'period-ms', 'quiet'];

  protected build(ctx: VariableDrawContext) {
    const { variable, root, note, alive, tracker, initiateEnqueue } = ctx;
    const select = h('select', { 'aria-describedby': note.id });
    root.append(select);

    let lastKey: string | null = null;
    let hasEnum = false;

    const syncSelection = (v: VariableView): void => {
      if (!hasEnum) return;
      const shown = ctx.manualPending() ?? v.display_value;
      select.value = typeof shown === 'number' ? String(shown) : '';
    };

    this.own(
      bindPinnedWriteSelect({
        select,
        tracker: tracker!,
        alive,
        peer: ctx.fallbackRef.peer,
        onRestore: () => syncSelection(variable.get()),
        onSelect: (pinnedTarget, pin, pinnedPeerTarget) => {
          if (!alive() || select.disabled || !hasEnum) return;
          const current = variable.get();
          if (!current.can_write || select.value === '') {
            syncSelection(current);
            return;
          }
          const nextValue = Number(select.value);
          if (!Number.isFinite(nextValue)) {
            syncSelection(current);
            return;
          }
          initiateEnqueue(nextValue, pinnedTarget, pin, pinnedPeerTarget);
        },
      }),
    );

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
        select.disabled = !v.can_write || ordinaryBusy(ctx, v);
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
    const { variable, root, note, alive, tracker, initiateEnqueue } = ctx;
    const button = h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': 'false',
      'aria-describedby': note.id,
    });
    root.append(button);
    this.own(() => setData(this, 'on', null));

    const canToggle = (v: VariableView): boolean =>
      v.can_write &&
      (typeof v.value === 'boolean' ||
        (v.value === null && (v.info === null || v.info.type === 'bool')));

    const isBusy = (v: VariableView): boolean =>
      ordinaryBusy(ctx, v) ||
      v.writing ||
      v.write_phase === 'sending' ||
      v.write_phase === 'queued';

    const syncButton = (v: VariableView): void => {
      const shown =
        ctx.manualPending() ?? (typeof v.display_value === 'boolean' ? v.display_value : v.value);
      const isBool = typeof shown === 'boolean';
      setData(this, 'on', isBool ? String(shown) : null);
      button.textContent =
        shown === true
          ? (this.getAttribute('on') ?? uiText('on'))
          : shown === false
            ? (this.getAttribute('off') ?? uiText('off'))
            : '-';
      button.setAttribute('aria-checked', String(shown === true));
      button.setAttribute('aria-disabled', String(!canToggle(v) || isBusy(v)));
    };
    this.own(onUiTextChange(() => syncButton(variable.get())));

    this.own(
      bindPinnedWriteButton({
        button,
        root,
        tracker: tracker!,
        alive,
        peer: ctx.fallbackRef.peer,
        onInvoke: (pinnedTarget, pin, pinnedPeerTarget) => {
          const current = variable.get();
          if (!canToggle(current) || isBusy(current)) return;
          const nextValue = !((ctx.manualPending() ?? current.value) === true);
          initiateEnqueue(nextValue, pinnedTarget, pin, pinnedPeerTarget);
        },
      }),
    );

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
    let lastErrorOutcome: 'refused' | 'unknown' | null = null;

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
      if (!alive() || !control) return;
      const s = control.state.get();
      if (s.problem === null && !s.release_unconfirmed) {
        lastErrorOutcome = null;
      }
      button.setAttribute('aria-pressed', String(s.pressed));
      button.setAttribute('aria-disabled', String(!s.enabled));
      setData(this, 'pressed', String(s.pressed));
      setData(this, 'canWrite', String(s.enabled));
      setData(this, 'reason', !s.enabled && s.reason ? s.reason.code : null);
      setData(this, 'releaseUnconfirmed', s.release_unconfirmed ? 'true' : null);
      const writeStatus: WriteOutcomePhase = s.release_unconfirmed
        ? 'unknown'
        : s.writing
          ? 'sending'
          : s.problem !== null
            ? lastErrorOutcome === 'unknown'
              ? 'unknown'
              : 'not-applied'
            : s.view.write_phase;
      setData(this, 'writeStatus', writeStatus);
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
      lastErrorOutcome = null;
      const mounted = createMomentary(client, name, {
        on: onVal,
        off: offVal,
        allowWhilePaused,
        onError: (err) => {
          if (!alive() || control !== mounted) return;
          lastErrorOutcome = err.outcome;
          renderState();
        },
        ...(periodMs !== undefined ? { periodMs } : {}),
      });
      control = mounted;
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
        // U2: never remount and destroy `release_unconfirmed` when variable metadata arrives or updates.
        if (!s.pressed && !s.writing && !s.release_unconfirmed && varType !== undefined) {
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
