// The parts of the run: status, the run buttons and the time controls.
import { getLowClient, readStartPaused, tryGetLowClient } from '../front-low';
import { ActionError, watch } from '../index';
import { isSpeedWithinLimits, parseRunUntilMsText } from '../ui';
import { onUiTextChange, uiText } from './ui-text';
import type {
  DraftSpeed,
  Front,
  FrontStatus,
  Intent,
  LaunchDraft,
  Reason,
  RunInputPin,
  RunTarget,
  SpeedPreference,
} from '../index';
import { copyIntent } from './intent-override';
import { Part, DraftPart, canonicalHandle, h, isQuietReason, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import { borrowManualInputs } from './manual-scope';
import {
  bindPinnedRunButton,
  bindPinnedSpeedSelect,
  bindPinnedStartButton,
  createStatusPinTracker,
  sameRunTarget,
  snapshotRunTarget,
} from './target-pin';

let runIds = 0;
let timeIds = 0;

function readBoolAttr(el: HTMLElement, name: string): boolean {
  const raw = el.getAttribute(name);
  return raw !== null && raw.toLowerCase() !== 'false';
}

/** `<vsil-status>`: the connection, the run, the virtual time (marked when it falls behind real time) and the one problem. */
export class VsilStatusElement extends Part {
  protected draw(client: Front, root: HTMLElement): void {
    const state = h('span', { class: 'vsil-state' });
    const time = h('span', { class: 'vsil-time' });
    const problem = h('span', { class: 'vsil-problem', role: 'alert' });
    root.append(state, ' ', time, ' ', problem);
    const variables = tryGetLowClient(client)?.variables.state;
    const renderStatus = (s: FrontStatus) => {
      state.textContent =
        s.link !== 'online'
          ? s.link
          : s.run === 'none'
            ? uiText('ready')
            : (s.run === 'ended' || s.run === 'crashed') && s.result && !s.problem
              ? s.result.message // with a problem, the problem has the sentence
              : s.run;
      // The launcher can already be holding at zero while variable synchronization is pending.
      if (s.link === 'online' && s.run === 'paused' && variables) {
        const snapshot = variables.get();
        const status = snapshot.run_id === s.run_id ? snapshot.status : 'unknown';
        if (status !== 'ready') {
          const unavailable = status === 'off' || status === 'failed' || status === 'ended';
          state.textContent += ` (${uiText(unavailable ? 'variables-unavailable' : 'preparing-variables')})`;
        }
      }
      problem.textContent = s.problem ? reasonText(s.problem) : '';
    };
    const renderClock = () => {
      if (client.status.get().link === 'rejected') {
        time.textContent = '';
        setData(this, 'pacing', null);
        return;
      }
      const c = client.clock.get();
      time.textContent =
        c.sim_ms === null
          ? ''
          : `${c.sim_ms} ms${c.pacing === 'late' ? ` (${uiText('behind-real-time')})` : ''}`;
      setData(this, 'pacing', c.pacing);
    };
    this.own(
      watch(client.status, (s) => {
        renderStatus(s);
        renderClock();
        setData(this, 'link', s.link);
        setData(this, 'run', s.run);
        setData(this, 'result', s.result ? (s.result.ok ? 'ok' : 'failed') : null);
        setData(this, 'problem', s.problem ? s.problem.code : null);
      }),
    );
    if (variables) this.own(variables.subscribe(() => renderStatus(client.status.get())));
    this.own(onReasonTextChange(() => renderStatus(client.status.get())));
    this.own(
      onUiTextChange(() => {
        renderStatus(client.status.get());
        renderClock();
      }),
    );
    this.own(watch(client.clock, renderClock));
    this.own(() => {
      setData(this, 'link', null);
      setData(this, 'run', null);
      setData(this, 'pacing', null);
      setData(this, 'result', null);
      setData(this, 'problem', null);
    });
  }
}

type RunOptionAttr = 'start-paused' | 'record-can' | 'record-events' | 'free-run';
type RunOptionKey = 'start_paused' | 'record_can' | 'record_events' | 'freeRun';

const RUN_OPTION_ATTRS = new Set<string>([
  'start-paused',
  'record-can',
  'record-events',
  'free-run',
]);
const RUN_OPTION_KEY: Record<RunOptionAttr, RunOptionKey> = {
  'start-paused': 'start_paused',
  'record-can': 'record_can',
  'record-events': 'record_events',
  'free-run': 'freeRun',
};

/**
 * `<vsil-run-controls>`: Start (via `LaunchDraft.start()`, refusing unconfirmed drafts with 0 `POST /api/run`),
 * Free-Run toggle (preserving scenario in `LaunchDraft` while stripping `SCENARIO_SCOPED_FIELDS`), Stop, and
 * Force stop (all with `RunTarget` gesture pinning).
 */
export class VsilRunControlsElement extends DraftPart {
  static override observedAttributes = [
    'label-start',
    'label-stop',
    'label-force-stop',
    'file',
    'start-paused',
    'record-can',
    'record-events',
    'free-run',
  ];

  #intent: Intent | null = null;
  #intentRevision = 0;
  #syncingAttr = false;
  readonly #authoredOptions = new Set<RunOptionAttr>();
  readonly #seededDrafts = new WeakSet<LaunchDraft>();
  readonly #pendingOptionUpdates = new Map<RunOptionAttr, boolean>();
  #applyOptionAttr: ((attr: RunOptionAttr, enabled: boolean) => boolean) | null = null;
  #syncStartControl: (() => void) | null = null;
  #syncOptionsControl: (() => void) | null = null;

  /** Override snapshot subject to LaunchDraft rules. Reassign to update, or set null to clear. */
  get intent(): Intent | null {
    return copyIntent(this.#intent);
  }
  set intent(value: Intent | null) {
    const next = copyIntent(value);
    if (next !== this.#intent) this.#intentRevision += 1;
    this.#intent = next;
    this.#syncOptionsControl?.();
    this.#syncStartControl?.();
  }

  get labelStart(): string {
    return this.getAttribute('label-start') ?? '';
  }
  set labelStart(value: string | null) {
    this.reflectString('label-start', value);
  }

  get labelStop(): string {
    return this.getAttribute('label-stop') ?? '';
  }
  set labelStop(value: string | null) {
    this.reflectString('label-stop', value);
  }

  get labelForceStop(): string {
    return this.getAttribute('label-force-stop') ?? '';
  }
  set labelForceStop(value: string | null) {
    this.reflectString('label-force-stop', value);
  }

  get file(): string {
    return this.getAttribute('file') ?? '';
  }
  set file(value: string | null) {
    this.reflectNonEmpty('file', value);
  }

  get startPaused(): boolean {
    return readBoolAttr(this, 'start-paused');
  }
  set startPaused(value: boolean) {
    const on = readStartPaused(value, false);
    if (on) this.setAttribute('start-paused', '');
    else this.removeAttribute('start-paused');
  }

  get recordCan(): boolean {
    return readBoolAttr(this, 'record-can');
  }
  set recordCan(value: boolean) {
    const on = Boolean(value);
    if (on) this.#authoredOptions.add('record-can');
    else this.#authoredOptions.delete('record-can');
    this.toggleAttribute('record-can', on);
  }

  get recordEvents(): boolean {
    return readBoolAttr(this, 'record-events');
  }
  set recordEvents(value: boolean) {
    const on = Boolean(value);
    if (on) this.#authoredOptions.add('record-events');
    else this.#authoredOptions.delete('record-events');
    this.toggleAttribute('record-events', on);
  }

  get freeRun(): boolean {
    return readBoolAttr(this, 'free-run');
  }
  set freeRun(value: boolean) {
    const on = Boolean(value);
    if (on) this.#authoredOptions.add('free-run');
    else this.#authoredOptions.delete('free-run');
    this.toggleAttribute('free-run', on);
  }

  constructor() {
    super();
    this.upgrade(
      'draft',
      'intent',
      'labelStart',
      'labelStop',
      'labelForceStop',
      'file',
      'startPaused',
      'recordCan',
      'recordEvents',
      'freeRun',
    );
  }

  override removeAttribute(qualifiedName: string): void {
    if (!this.#syncingAttr) {
      const lower = qualifiedName.toLowerCase();
      if (RUN_OPTION_ATTRS.has(lower)) {
        this.#authoredOptions.delete(lower as RunOptionAttr);
      }
    }
    super.removeAttribute(qualifiedName);
  }

  override toggleAttribute(qualifiedName: string, force?: boolean): boolean {
    const result = super.toggleAttribute(qualifiedName, force);
    if (!this.#syncingAttr) {
      const lower = qualifiedName.toLowerCase();
      if (RUN_OPTION_ATTRS.has(lower)) {
        if (result) this.#authoredOptions.add(lower as RunOptionAttr);
        else this.#authoredOptions.delete(lower as RunOptionAttr);
      }
    }
    return result;
  }

  override attributeChangedCallback(
    name: string,
    before: string | null,
    after: string | null,
  ): void {
    if (RUN_OPTION_ATTRS.has(name)) {
      if (this.#syncingAttr) return;
      const attr = name as RunOptionAttr;
      const enabled = after !== null && after.toLowerCase() !== 'false';
      if (enabled) this.#authoredOptions.add(attr);
      else this.#authoredOptions.delete(attr);
      if (before === after || !this.isConnected) return;
      const applied = this.#applyOptionAttr?.(attr, enabled) ?? false;
      if (!applied) this.#pendingOptionUpdates.set(attr, enabled);
      return;
    }
    super.attributeChangedCallback(name, before, after);
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const { draft, frontMismatch } = this.resolveDraft(client, this.draft, {
      explicitFile: this.getAttribute('file') || null,
    });
    const mismatchReason: Reason = {
      code: 'client-mismatch',
      message: 'launch draft belongs to a different client',
    };
    const tracker = createStatusPinTracker(client);
    this.own(tracker.stop);

    const startLabel = () => this.getAttribute('label-start') ?? uiText('start');
    const stopLabel = () => this.getAttribute('label-stop') ?? uiText('stop');
    const forceLabel = () => this.getAttribute('label-force-stop') ?? uiText('force-stop');

    const startBtn = h('button', { type: 'button' }, startLabel());
    const startWhy = h('small', { id: `vsil-run-why-${++runIds}`, class: 'vsil-why' });
    startBtn.setAttribute('aria-describedby', startWhy.id);
    setData(startBtn, 'action', 'start');

    const stopBtn = h('button', { type: 'button' }, stopLabel());
    const stopWhy = h('small', { id: `vsil-run-why-${++runIds}`, class: 'vsil-why' });
    stopBtn.setAttribute('aria-describedby', stopWhy.id);
    setData(stopBtn, 'action', 'stop');

    const sameReason = (a: Reason | null, b: Reason | null) =>
      a !== null && b !== null && a.code === b.code && a.message === b.message;

    const syncStop = (startReason: Reason | null) => {
      const { ok, reason, caution } = client.controls.get().stop;
      stopBtn.setAttribute('aria-disabled', String(!ok));
      setData(stopBtn, 'reason', reason?.code ?? null);
      setData(stopBtn, 'caution', caution?.code ?? null);
      if (reason && sameReason(startReason, reason)) {
        stopWhy.textContent = '';
        stopWhy.hidden = true;
        stopBtn.setAttribute('aria-describedby', startWhy.id);
        return;
      }
      const shown = reason ?? caution;
      const text = shown ? reasonText(shown) : '';
      stopWhy.textContent = text;
      stopWhy.hidden = text === '' || (shown !== null && isQuietReason(shown.code));
      stopBtn.setAttribute('aria-describedby', stopWhy.id);
    };

    const syncStart = () => {
      if (!alive()) return;
      if (frontMismatch) {
        startBtn.setAttribute('aria-disabled', 'true');
        setData(startBtn, 'reason', mismatchReason.code);
        startWhy.textContent = reasonText(mismatchReason);
        startWhy.hidden = false;
        syncStop(mismatchReason);
        return;
      }
      // Updating the server-default file can synchronously replace the
      // override and repaint this button from its setter.
      const intent = this.#intent;
      const snap = intent === null ? draft.get() : draft.previewStart(intent);
      if (!alive() || this.#intent !== intent) return;
      if (
        !snap.disposed &&
        snap.file !== null &&
        snap.scenarios.status === 'idle' &&
        !snap.selection.freeRun &&
        snap.selection.scenario !== null
      ) {
        void draft.reloadScenarios().catch(() => undefined);
        // reloadScenarios() synchronously commits 'loading' and re-enters syncStart(); bail out if superseded.
        return;
      }
      const ctrl = client.controls.get().start;
      const ok = snap.canStart && ctrl.ok;
      const effectiveReason: Reason | null = !ctrl.ok
        ? ctrl.reason
        : snap.disposed
          ? { code: 'closed', message: 'the launch draft was disposed' }
          : (snap.startRefusal ??
            (ok
              ? null
              : { code: 'busy', message: 'a launch start is already in progress on this draft' }));
      const caution = ok ? ctrl.caution : null;

      startBtn.setAttribute('aria-disabled', String(!ok));
      setData(startBtn, 'reason', effectiveReason?.code ?? null);
      setData(startBtn, 'caution', caution?.code ?? null);
      const shown = effectiveReason ?? caution;
      const text = shown ? reasonText(shown) : '';
      startWhy.textContent = text;
      startWhy.hidden = text === '' || (shown !== null && isQuietReason(shown.code));
      syncStop(effectiveReason);
    };
    this.#syncStartControl = syncStart;
    // Refresh aria-disabled/data-reason before bindPinnedStartButton runs so synchronous Start clicks
    // from earlier LaunchDraft observers always observe the committed draft state.
    startBtn.addEventListener('click', syncStart, { capture: true });
    this.own(() => startBtn.removeEventListener('click', syncStart, { capture: true }));

    this.own(
      bindPinnedStartButton({
        client,
        button: startBtn,
        root,
        tracker,
        alive,
        // Both revisions are monotonic for this binding.
        launchRevision: () => draft.get().revision + this.#intentRevision,
        action: () => {
          if (frontMismatch) {
            return Promise.reject(
              new ActionError(mismatchReason.code, mismatchReason.message, 'refused'),
            );
          }
          return draft.start({ override: this.#intent ?? undefined }).then(() => undefined);
        },
      }),
    );

    this.own(
      bindPinnedRunButton({
        button: stopBtn,
        root,
        tracker,
        alive,
        requireSameLink: false,
        action: (target) => client.run.stop({ target }),
      }),
    );

    const forceBtn = h('button', { type: 'button' }, forceLabel());
    const forceWhy = this.describe(client, 'force_stop', forceBtn);
    setData(forceBtn, 'action', 'force-stop');
    this.own(
      bindPinnedRunButton({
        button: forceBtn,
        root,
        tracker,
        alive,
        requireSameLink: false,
        action: (target) => client.run.forceStop({ target }),
      }),
    );
    const force = h('span', { class: 'vsil-force' }, forceBtn, forceWhy);

    const resetBtn = h('button', { type: 'button' }, uiText('reset'));
    const resetWhy = h('small', {
      id: `vsil-run-why-${++runIds}`,
      class: 'vsil-why',
      role: 'status',
    });
    resetBtn.setAttribute('aria-describedby', resetWhy.id);
    setData(resetBtn, 'action', 'reset');
    let resetAbort: AbortController | null = null;
    this.own(() => resetAbort?.abort());
    const syncReset = () => {
      if (!alive()) return;
      const status = client.status.get();
      resetBtn.hidden = frontMismatch || status.target === null;
      resetBtn.disabled =
        resetBtn.hidden ||
        resetAbort !== null ||
        status.link !== 'online' ||
        status.run === 'starting';
    };
    this.own(
      bindPinnedRunButton({
        button: resetBtn,
        root,
        tracker,
        alive,
        requireSameLink: true,
        action: async (target) => {
          const ac = (resetAbort = new AbortController());
          resetWhy.textContent = '';
          syncReset();
          try {
            await draft.resetRun(target, {
              signal: ac.signal,
              start_paused:
                this.#intent &&
                'start_paused' in this.#intent &&
                this.#intent.start_paused === undefined
                  ? false
                  : this.#intent?.start_paused,
            });
          } catch (error) {
            if (alive() && error instanceof Error) {
              resetWhy.textContent =
                error instanceof ActionError ? reasonText(error) : error.message;
            }
          } finally {
            resetAbort = null;
            syncReset();
          }
        },
      }),
    );

    if (!frontMismatch) {
      // Seed authored host run-option attributes once per LaunchDraft so runtime-reflected checkbox state
      // on an earlier Front never contaminates a newly bound Front's draft, then flush any same-turn updates.
      const pendingOptions = [...this.#pendingOptionUpdates.entries()];
      this.#pendingOptionUpdates.clear();
      const initialPatch: Partial<Record<RunOptionKey, boolean>> = {};
      if (!this.#seededDrafts.has(draft)) {
        this.#seededDrafts.add(draft);
        if (this.#authoredOptions.has('start-paused')) initialPatch.start_paused = true;
        if (this.#authoredOptions.has('record-can')) initialPatch.record_can = true;
        if (this.#authoredOptions.has('record-events')) initialPatch.record_events = true;
        if (this.#authoredOptions.has('free-run')) initialPatch.freeRun = true;
      }
      for (const [attr, enabled] of pendingOptions) {
        initialPatch[RUN_OPTION_KEY[attr]] = enabled;
      }
      if (Object.keys(initialPatch).length > 0) {
        draft.update(initialPatch);
        if (!alive()) return;
      }
    }

    const overridden = (key: RunOptionKey) =>
      key !== 'freeRun' && this.#intent && key in this.#intent
        ? this.#intent[key] === true
        : undefined;

    const makeOption = (attr: RunOptionAttr, key: RunOptionKey) => {
      const input = h('input', { type: 'checkbox', 'data-option': attr });
      if (frontMismatch) {
        input.disabled = true;
        setData(input, 'reason', mismatchReason.code);
      }
      const text = document.createTextNode(uiText(attr));
      const label = h('label', { class: 'vsil-run-option' }, input, text);
      input.addEventListener('change', () => {
        if (!alive() || frontMismatch) return;
        if (overridden(key) !== undefined || (key !== 'start_paused' && !draft.get().canEdit)) {
          syncOptionsFromDraft();
          return;
        }
        const checked = input.checked;
        this.#syncingAttr = true;
        try {
          this.toggleAttribute(attr, checked);
        } finally {
          this.#syncingAttr = false;
        }
        if (key === 'freeRun') draft.setFreeRun(checked);
        else draft.update({ [key]: checked });
      });
      return { attr, key, input, text, label };
    };

    const optPaused = makeOption('start-paused', 'start_paused');
    const optCan = makeOption('record-can', 'record_can');
    const optEvents = makeOption('record-events', 'record_events');
    const optFreeRun = makeOption('free-run', 'freeRun');
    const allOptions = [optPaused, optCan, optEvents, optFreeRun];
    const optionsGroup = h(
      'span',
      { class: 'vsil-run-options' },
      ...allOptions.map((o) => o.label),
    );

    const syncOptionsFromDraft = () => {
      if (!alive() || frontMismatch) return;
      const { selection, canEdit } = draft.get();
      this.#syncingAttr = true;
      try {
        for (const opt of allOptions) {
          const override = overridden(opt.key);
          const locked = override !== undefined || (opt.key !== 'start_paused' && !canEdit);
          const on = override ?? selection[opt.key];
          opt.input.checked = on;
          opt.input.disabled = locked;
          setData(
            opt.input,
            'reason',
            override !== undefined ? 'intent-override' : locked ? 'already-running' : null,
          );
          if (this.hasAttribute(opt.attr) !== on) {
            this.toggleAttribute(opt.attr, on);
          }
        }
      } finally {
        this.#syncingAttr = false;
      }
    };
    this.#syncOptionsControl = syncOptionsFromDraft;

    this.#applyOptionAttr = (attr, enabled) => {
      if (!alive()) return false;
      if (frontMismatch) return true;
      const key = RUN_OPTION_KEY[attr];
      if (key === 'freeRun') draft.setFreeRun(enabled);
      else draft.update({ [key]: enabled });
      if (!alive()) return true;
      syncOptionsFromDraft();
      return true;
    };

    const syncLabels = () => {
      if (!alive()) return;
      startBtn.textContent = startLabel();
      stopBtn.textContent = stopLabel();
      forceBtn.textContent = forceLabel();
      resetBtn.textContent = uiText('reset');
      for (const opt of allOptions) opt.text.textContent = uiText(opt.attr);
    };

    root.append(startBtn, startWhy, stopBtn, stopWhy, force, resetBtn, resetWhy, optionsGroup);
    this.own(watch(client.status, syncReset));
    if (frontMismatch) {
      syncStart();
    } else {
      this.own(
        draft.subscribe(
          () => {
            syncStart();
            syncOptionsFromDraft();
          },
          { immediate: true },
        ),
      );
    }
    this.own(
      watch(client.controls, (controls) => {
        force.hidden = !controls.force_stop.ok;
        syncStart();
      }),
    );
    this.own(onReasonTextChange(syncStart));
    this.own(onUiTextChange(syncLabels));
    this.own(() => {
      this.#applyOptionAttr = null;
      this.#syncStartControl = null;
      this.#syncOptionsControl = null;
      this.#syncingAttr = true;
      try {
        for (const opt of allOptions) {
          const authored = this.#authoredOptions.has(opt.attr);
          if (this.hasAttribute(opt.attr) !== authored) {
            this.toggleAttribute(opt.attr, authored);
          }
        }
      } finally {
        this.#syncingAttr = false;
      }
    });
  }
}

const speedValue = (text: string): DraftSpeed | null => {
  if (text === 'max') return 'max';
  const number = Number(text);
  return text !== '' && Number.isFinite(number) && number > 0 ? number : null;
};

/** `<vsil-time-controls speeds="0.5 1 5 max" step-ms="10">`: pause, resume, step, run until and speed (bound to `SpeedPreference`). */
export class VsilTimeControlsElement extends Part {
  protected override readonly needsSession = true;
  static override observedAttributes = [
    'speeds',
    'step-ms',
    'label-pause',
    'label-resume',
    'label-step',
    'label-run-until',
  ];

  #speedPreference: SpeedPreference | null = null;

  /** Explicit `SpeedPreference` overriding parent `<vsil-session>` lookup (never disposed by this element). */
  get speedPreference(): SpeedPreference | null {
    return this.#speedPreference;
  }
  set speedPreference(value: SpeedPreference | null) {
    const next = canonicalHandle(value);
    if (next === this.#speedPreference) return;
    this.#speedPreference = next;
    this.requestRebind();
  }

  get speeds(): string {
    return this.getAttribute('speeds') ?? '';
  }
  set speeds(value: string | null) {
    this.reflectNonEmpty('speeds', value);
  }

  get stepMs(): string {
    return this.getAttribute('step-ms') ?? '';
  }
  set stepMs(value: number | string | null) {
    if (value === null || value === undefined || value === '') this.removeAttribute('step-ms');
    else this.setAttribute('step-ms', String(value));
  }

  get labelPause(): string {
    return this.getAttribute('label-pause') ?? '';
  }
  set labelPause(value: string | null) {
    this.reflectString('label-pause', value);
  }

  get labelResume(): string {
    return this.getAttribute('label-resume') ?? '';
  }
  set labelResume(value: string | null) {
    this.reflectString('label-resume', value);
  }

  get labelStep(): string {
    return this.getAttribute('label-step') ?? '';
  }
  set labelStep(value: string | null) {
    this.reflectString('label-step', value);
  }

  get labelRunUntil(): string {
    return this.getAttribute('label-run-until') ?? '';
  }
  set labelRunUntil(value: string | null) {
    this.reflectString('label-run-until', value);
  }

  constructor() {
    super();
    this.upgrade(
      'speedPreference',
      'speeds',
      'stepMs',
      'labelPause',
      'labelResume',
      'labelStep',
      'labelRunUntil',
    );
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const { speedPreference: speedPref, frontMismatch: speedFrontMismatch } =
      this.resolveSpeedPreference(client, this.#speedPreference);
    const speedMismatchReason: Reason = {
      code: 'client-mismatch',
      message: 'speed preference belongs to a different client',
    };
    const tracker = createStatusPinTracker(client);
    this.own(tracker.stop);

    const untilMaxMs = () => getLowClient(client).limits.get().step_ms_max;
    const stepMs = h('input', { type: 'number', min: '1', value: this.text('step-ms', '10') });
    const untilMs = h('input', {
      type: 'number',
      min: '0',
      step: '1',
      max: String(untilMaxMs()),
      value: '1000',
    });
    const untilError = h('small', {
      id: `vsil-time-until-err-${++timeIds}`,
      class: 'vsil-why',
      role: 'status',
    });
    untilError.hidden = true;
    const parseUntilInput = () =>
      parseRunUntilMsText(untilMs.value, untilMaxMs(), untilMs.validity?.badInput === true);
    let syncControls: (() => void) | null = null;
    const refreshUntilState = () => {
      syncControls?.();
    };
    untilMs.addEventListener('input', refreshUntilState);
    untilMs.addEventListener('change', refreshUntilState);
    this.own(() => {
      untilMs.removeEventListener('input', refreshUntilState);
      untilMs.removeEventListener('change', refreshUntilState);
    });
    const speed = h('select');
    const customSpeed = h('input', { type: 'number', step: 'any', inputmode: 'decimal' });
    const customSpeedText = document.createTextNode(`${uiText('custom-speed')} `);
    const actualSpeed = h('output', { class: 'vsil-actual-speed' });
    const speedForm = h('form', {}, h('label', {}, customSpeedText, customSpeed));
    const speeds: string[] = [];
    speed.add(new Option('-', '')); // no speed known yet
    const addSpeed = (text: string) => {
      speed.add(new Option(text === 'max' ? uiText('fastest') : `${text}×`, text));
      speeds.push(text);
    };
    for (const text of this.text('speeds', '0.5 1 5 max').split(/\s+/))
      if (speedValue(text) !== null) addSpeed(text);

    const idle = () => ['none', 'ended', 'crashed'].includes(client.status.get().run);

    const ownSpeedLimits = () => {
      const lowLimits = getLowClient(client).limits.get();
      if (!idle()) {
        const speedCtrl = client.controls.get().speed;
        return {
          min: speedCtrl.min,
          max: speedCtrl.max,
          defaultSpeed: lowLimits.speed_default,
          fastest: speedCtrl.fastest,
        };
      }
      return {
        min: lowLimits.speed_min,
        max: lowLimits.speed_max,
        defaultSpeed: lowLimits.speed_default,
        fastest: lowLimits.speed_min !== lowLimits.speed_max,
      };
    };

    // Option availability is governed strictly by `SpeedPreferenceView.limits` + `isSpeedWithinLimits()`.
    const markSpeeds = () => {
      const limits = speedFrontMismatch ? ownSpeedLimits() : speedPref.get().limits;
      customSpeed.min = String(limits.min);
      customSpeed.max = String(limits.max);
      for (const option of speed.options) {
        if (option.value === '') continue;
        const parsed = speedValue(option.value);
        option.disabled = parsed === null || !isSpeedWithinLimits(parsed, limits);
        option.hidden = option.value === 'max' && !limits.fastest;
      }
    };

    // Displays authoritative `effective` speed and exposes `data-preferred` for operator preference visibility.
    const showSpeed = () => {
      if (speedFrontMismatch) {
        const ownSpeed = idle()
          ? getLowClient(client).limits.get().speed_default
          : client.clock.get().speed;
        const text = ownSpeed === null ? '' : String(ownSpeed);
        if (text !== '' && !speeds.includes(text)) {
          addSpeed(text);
          markSpeeds();
        }
        speed.value = text;
        setData(speed, 'preferred', null);
        const actual = client.clock.get().actual_speed;
        actualSpeed.textContent = actual === null ? '—' : `${actual.toFixed(2)}×`;
        return;
      }
      const view = speedPref.get();
      const text = view.effective === null ? '' : String(view.effective);
      if (text !== '' && !speeds.includes(text)) {
        addSpeed(text);
        markSpeeds();
      }
      speed.value = text;
      setData(speed, 'preferred', view.preferred !== null ? String(view.preferred) : null);
      customSpeed.placeholder = view.effective === 'max' ? uiText('fastest') : text;
      actualSpeed.textContent = view.actual === null ? '—' : `${view.actual.toFixed(2)}×`;
    };

    this.own(
      bindPinnedSpeedSelect({
        select: speed,
        tracker,
        alive,
        isIdle: idle,
        onIdleChoice: () => {
          if (speedFrontMismatch) {
            showSpeed();
            return;
          }
          const value = speedValue(speed.value);
          if (value === null || !isSpeedWithinLimits(value, speedPref.get().limits)) {
            showSpeed();
            return;
          }
          void speedPref.set(value).catch(() => undefined);
          if (alive()) showSpeed();
        },
        onRunChoice: (target) => {
          if (speedFrontMismatch) {
            showSpeed();
            return;
          }
          const value = speedValue(speed.value);
          if (
            value === null ||
            speed.disabled ||
            speed.getAttribute('aria-disabled') === 'true' ||
            !isSpeedWithinLimits(value, speedPref.get().limits)
          ) {
            showSpeed();
            return;
          }
          const request = speedPref.set(value, { target });
          if (alive()) showSpeed();
          void request.catch(() => undefined);
        },
        onRestore: showSpeed,
      }),
    );

    let customPin: { pin: RunInputPin; idle: boolean } | null = null;
    customSpeed.addEventListener('keydown', (event) => {
      if (
        event.repeat &&
        (!customPin || !tracker.isCurrent(customPin.pin) || idle() !== customPin.idle)
      )
        event.preventDefault();
    });
    customSpeed.addEventListener('input', () => {
      customPin ??= { pin: tracker.capture(), idle: idle() };
    });
    customSpeed.addEventListener('blur', () => {
      customPin = null;
      customSpeed.value = '';
    });
    speedForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = speedValue(customSpeed.value);
      const edit = customPin;
      customSpeed.value = '';
      customPin = null;
      if (
        !alive() ||
        customSpeed.disabled ||
        value === null ||
        !edit ||
        edit.idle !== idle() ||
        !tracker.isCurrent(edit.pin)
      )
        return;
      const request = edit.idle
        ? speedPref.set(value)
        : speedPref.set(value, { target: edit.pin.target });
      void request.catch(() => undefined);
    });

    const pauseLabel = () => this.getAttribute('label-pause') ?? uiText('pause');
    const resumeLabel = () => this.getAttribute('label-resume') ?? uiText('resume');
    const stepLabel = () => this.getAttribute('label-step') ?? uiText('step');
    const untilLabel = () => this.getAttribute('label-run-until') ?? uiText('run-until');

    const makeTimeButton = (
      label: string,
      action: (target: RunTarget, pin: RunInputPin) => Promise<unknown>,
      beforeCapture?: () => void,
    ) => {
      const btn = h('button', { type: 'button' }, label);
      const why = h('small', { id: `vsil-time-why-${++timeIds}`, class: 'vsil-why' });
      why.hidden = true;
      btn.setAttribute('aria-describedby', why.id);
      this.own(
        bindPinnedRunButton({
          button: btn,
          root,
          tracker,
          alive,
          requireSameLink: true,
          beforeCapture,
          action,
        }),
      );
      return { btn, why };
    };

    const borrowed = borrowManualInputs(this, client);
    this.own(borrowed.release);
    const pause = makeTimeButton(pauseLabel(), (target) => client.time.pause({ target }));
    const resume = makeTimeButton(resumeLabel(), (target, pin) => {
      if (!sameRunTarget(target, snapshotRunTarget(client))) return Promise.resolve();
      return borrowed.manual.resume(pin);
    });
    const step = makeTimeButton(stepLabel(), (target, pin) =>
      sameRunTarget(target, snapshotRunTarget(client))
        ? borrowed.manual.step(Number(stepMs.value), pin)
        : Promise.resolve(),
    );
    const runUntil = makeTimeButton(
      untilLabel(),
      (target) => {
        const parsed = parseUntilInput();
        if (!parsed.ok) {
          syncControls?.();
          return Promise.resolve();
        }
        return client.time.runUntil(parsed.value, { target });
      },
      // Re-validate before target-pin capture on pointerdown/mousedown/keydown/label/click
      // even when untilMs.value was mutated programmatically without an input event.
      refreshUntilState,
    );
    const speedWhy = h('small', { id: `vsil-time-why-${++timeIds}`, class: 'vsil-why' });
    speedWhy.hidden = true;
    speed.setAttribute('aria-describedby', speedWhy.id);

    const sharedWhy = h('small', { id: `vsil-time-shared-${++timeIds}`, class: 'vsil-why' });
    sharedWhy.hidden = true;
    const sharedCaution = h('small', {
      id: `vsil-time-caution-${++timeIds}`,
      class: 'vsil-caution',
    });
    sharedCaution.hidden = true;

    const stepMsText = document.createTextNode(`${uiText('step-ms')} `);
    const untilMsText = document.createTextNode(`${uiText('until-ms')} `);
    const speedText = document.createTextNode(`${uiText('speed')} `);
    const actualSpeedText = document.createTextNode(`${uiText('actual-speed')} `);

    root.append(
      pause.btn,
      pause.why,
      resume.btn,
      resume.why,
      h('label', {}, stepMsText, stepMs),
      step.btn,
      step.why,
      h('label', {}, untilMsText, untilMs),
      runUntil.btn,
      runUntil.why,
      untilError,
      h('label', {}, speedText, speed),
      speedForm,
      h('span', {}, actualSpeedText, actualSpeed),
      speedWhy,
      sharedWhy,
      sharedCaution,
    );

    const runSyncControls = () => {
      if (!alive()) return;
      untilMs.max = String(untilMaxMs());
      const rejected = client.status.get().link === 'rejected';
      stepMs.disabled = rejected;
      untilMs.disabled = rejected;
      const controls = client.controls.get();
      const speedView = speedFrontMismatch ? null : speedPref.get();
      const isIdle = idle();
      if (customPin && (customPin.idle !== isIdle || !tracker.isCurrent(customPin.pin))) {
        customPin = null;
        customSpeed.value = '';
      }
      customSpeed.disabled = speedFrontMismatch || (!isIdle && !controls.speed.ok);

      // Deduplicate identical blocking reasons across time controls into one shared `.vsil-why`.
      const grouped = [
        { key: 'pause' as const, item: pause, ctrl: controls.pause },
        { key: 'step' as const, item: step, ctrl: controls.step },
        { key: 'run_until' as const, item: runUntil, ctrl: controls.run_until },
      ];
      const sameReason = (a: Reason | null, b: Reason | null) =>
        a !== null && b !== null && a.code === b.code && a.message === b.message;
      const reasonCandidates: (Reason | null)[] = [
        controls.pause.reason,
        controls.resume.reason,
        controls.step.reason,
        controls.run_until.reason,
        ...(!speedFrontMismatch && !isIdle ? [controls.speed.reason] : []),
      ];
      const sharedReason =
        reasonCandidates.find((r, i) =>
          reasonCandidates.some((other, j) => j > i && sameReason(r, other)),
        ) ?? null;

      if (sharedReason) {
        const text = reasonText(sharedReason);
        sharedWhy.textContent = text;
        sharedWhy.hidden = text === '' || isQuietReason(sharedReason.code);
      } else {
        sharedWhy.textContent = '';
        sharedWhy.hidden = true;
      }

      const untilParsed = parseUntilInput();

      // Collect any active caution across enabled controls so cautions render in `.vsil-caution` instead of error/disabled styling.
      const cautions: Reason[] = [];
      const addCaution = (ctrl: { ok: boolean; caution: Reason | null }) => {
        if (ctrl.ok && ctrl.caution && !cautions.some((c) => c.code === ctrl.caution!.code)) {
          cautions.push(ctrl.caution);
        }
      };
      addCaution(controls.pause);
      addCaution(controls.resume);
      addCaution(controls.step);
      if (untilParsed.ok) addCaution(controls.run_until);
      if (!isIdle) addCaution(controls.speed);

      if (cautions.length > 0) {
        const firstCaution = cautions[0]!;
        const text = cautions.map((c) => reasonText(c)).join(' ');
        sharedCaution.textContent = text;
        sharedCaution.hidden = text === '';
        setData(this, 'caution', firstCaution.code);
      } else {
        sharedCaution.textContent = '';
        sharedCaution.hidden = true;
        setData(this, 'caution', null);
      }

      const applyControl = (
        el: HTMLElement,
        whyEl: HTMLElement,
        ctrl: { ok: boolean; reason: Reason | null; caution: Reason | null },
        useSharedWhy: boolean,
      ) => {
        el.setAttribute('aria-disabled', String(!ctrl.ok));
        setData(el, 'reason', ctrl.reason?.code ?? null);
        setData(el, 'caution', ctrl.caution?.code ?? null);
        const describedBy: string[] = [];
        if (ctrl.reason) {
          if (useSharedWhy && sharedReason && sameReason(ctrl.reason, sharedReason)) {
            whyEl.textContent = '';
            whyEl.hidden = true;
            describedBy.push(sharedWhy.id);
          } else {
            const text = reasonText(ctrl.reason);
            whyEl.textContent = text;
            whyEl.hidden = text === '' || isQuietReason(ctrl.reason.code);
            describedBy.push(whyEl.id);
          }
        } else {
          whyEl.textContent = '';
          whyEl.hidden = true;
          if (ctrl.caution) {
            describedBy.push(sharedCaution.id);
          } else {
            describedBy.push(whyEl.id);
          }
        }
        el.setAttribute('aria-describedby', describedBy.join(' '));
      };

      untilMs.setAttribute('aria-invalid', String(!untilParsed.ok));
      for (const entry of grouped) {
        if (entry.key === 'run_until' && entry.ctrl.ok && !untilParsed.ok) {
          const invalidReason: Reason = {
            code: 'invalid-run-until',
            message: untilParsed.message,
          };
          applyControl(
            entry.item.btn,
            entry.item.why,
            { ok: false, reason: invalidReason, caution: null },
            false,
          );
          untilMs.setAttribute('aria-describedby', entry.item.why.id);
          untilError.textContent = '';
          untilError.hidden = true;
        } else {
          applyControl(entry.item.btn, entry.item.why, entry.ctrl, true);
          if (entry.key === 'run_until') {
            if (!untilParsed.ok) {
              const invalidReason: Reason = {
                code: 'invalid-run-until',
                message: untilParsed.message,
              };
              const text = reasonText(invalidReason);
              untilError.textContent = text;
              untilError.hidden = text === '';
              untilMs.setAttribute('aria-describedby', untilError.id);
            } else {
              untilError.textContent = '';
              untilError.hidden = true;
              untilMs.removeAttribute('aria-describedby');
            }
          }
        }
      }
      applyControl(resume.btn, resume.why, controls.resume, true);
      if (borrowed.manual.busy) {
        step.btn.setAttribute('aria-disabled', 'true');
        resume.btn.setAttribute('aria-disabled', 'true');
      }

      // Idle: the choice sets operator preferred speed for the next run, so "no run is going" does not apply.
      // When idle real-time lock is active (e.g. outside bridge in draft), surface `realTimeLock.reason` visibly.
      if (speedFrontMismatch) {
        speed.disabled = true;
        speed.setAttribute('aria-disabled', 'true');
        setData(speed, 'reason', speedMismatchReason.code);
        setData(speed, 'caution', null);
        const text = reasonText(speedMismatchReason);
        speedWhy.textContent = text;
        speedWhy.hidden = text === '';
        speed.setAttribute('aria-describedby', speedWhy.id);
      } else if (isIdle) {
        speed.disabled = false;
        speed.setAttribute('aria-disabled', 'false');
        setData(speed, 'caution', null);
        const lockReason = speedView?.realTimeLock?.locked ? speedView.realTimeLock.reason : null;
        if (lockReason) {
          const text = reasonText(lockReason);
          setData(speed, 'reason', lockReason.code);
          speedWhy.textContent = text;
          speedWhy.hidden = text === '' || isQuietReason(lockReason.code);
        } else {
          setData(speed, 'reason', null);
          speedWhy.textContent = '';
          speedWhy.hidden = true;
        }
        speed.setAttribute('aria-describedby', speedWhy.id);
      } else {
        speed.disabled = false;
        applyControl(speed, speedWhy, controls.speed, true);
      }
    };
    syncControls = runSyncControls;

    const syncLabels = () => {
      pause.btn.textContent = pauseLabel();
      resume.btn.textContent = resumeLabel();
      step.btn.textContent = stepLabel();
      runUntil.btn.textContent = untilLabel();
      stepMsText.textContent = `${uiText('step-ms')} `;
      untilMsText.textContent = `${uiText('until-ms')} `;
      speedText.textContent = `${uiText('speed')} `;
      actualSpeedText.textContent = `${uiText('actual-speed')} `;
      customSpeedText.textContent = `${uiText('custom-speed')} `;
      for (const option of speed.options) {
        if (option.value === 'max') option.textContent = uiText('fastest');
      }
    };

    this.own(borrowed.manual.changes.subscribe(runSyncControls));
    this.own(
      watch(client.controls, (controls) => {
        stepMs.min = String(controls.step.min_ms);
        stepMs.max = String(controls.step.max_ms);
        runSyncControls();
      }),
    );
    if (speedFrontMismatch) {
      const syncMismatchSpeed = () => {
        if (!alive()) return;
        markSpeeds();
        showSpeed();
        runSyncControls();
      };
      syncMismatchSpeed();
      this.own(watch(client.clock, syncMismatchSpeed));
      this.own(watch(getLowClient(client).limits, syncMismatchSpeed));
      this.own(watch(client.status, syncMismatchSpeed));
    } else {
      this.own(
        speedPref.subscribe(
          () => {
            markSpeeds();
            showSpeed();
            runSyncControls();
          },
          { immediate: true },
        ),
      );
      this.own(watch(client.status, runSyncControls));
      this.own(watch(getLowClient(client).limits, runSyncControls));
    }
    this.own(onReasonTextChange(runSyncControls));
    this.own(onUiTextChange(syncLabels));
    this.own(() => setData(this, 'caution', null));
  }
}
