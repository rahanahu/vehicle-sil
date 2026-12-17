// The parts of the run: status, the run buttons and the time controls.
import {
  ActionError,
  buildCanonicalLaunchRequest,
  isSpeedWithinLimits,
  onUiTextChange,
  reduceLaunchDraft,
  uiText,
  watch,
} from '../index';
import type {
  CanonicalStartRequest,
  DraftSpeed,
  Front,
  FrontStatus,
  Intent,
  LaunchDraft,
  Reason,
  RunTarget,
  SpeedPreference,
} from '../index';
import { intentPatchToLaunchDraftPatch } from './page-intent';
import { Part, h, isQuietReason, setData, syncDraftServerDefault } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import {
  bindPinnedRunButton,
  bindPinnedSpeedSelect,
  bindPinnedStartButton,
  createStatusPinTracker,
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
    const renderStatus = (s: FrontStatus) => {
      state.textContent =
        s.link !== 'online'
          ? s.link
          : s.run === 'none'
            ? uiText('ready')
            : (s.run === 'ended' || s.run === 'crashed') && s.result && !s.problem
              ? s.result.message // with a problem, the problem has the sentence
              : s.run;
      problem.textContent = s.problem ? reasonText(s.problem) : '';
    };
    const renderClock = () => {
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
        setData(this, 'link', s.link);
        setData(this, 'run', s.run);
        setData(this, 'result', s.result ? (s.result.ok ? 'ok' : 'failed') : null);
        setData(this, 'problem', s.problem ? s.problem.code : null);
      }),
    );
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
 * Evaluates an explicit `.intent` override on `<vsil-run-controls>` strictly through `reduceLaunchDraft` and
 * `buildCanonicalLaunchRequest` so it NEVER bypasses file/scenario confirmation, free-run stripping, or mutual
 * exclusion rules.
 */
function evaluateStartWithIntentOverride(
  client: Front,
  draft: LaunchDraft,
  overrideIntent: Intent,
): { readonly startRequest: CanonicalStartRequest | null; readonly refusal: Reason | null } {
  syncDraftServerDefault(draft);
  const snap = draft.get();
  if (snap.disposed) {
    return {
      startRequest: null,
      refusal: { code: 'closed', message: 'the launch draft was disposed' },
    };
  }
  const rawStatusFile = client.status.get().file ?? client.low.app.get()?.initial_file ?? null;
  const liveStatusFile =
    typeof rawStatusFile === 'string' && rawStatusFile.length > 0 ? rawStatusFile : null;
  if (
    snap.mode === 'server-default' &&
    snap.selection.file.kind === 'unset' &&
    snap.file !== liveStatusFile
  ) {
    return {
      startRequest: null,
      refusal: { code: 'file-unselected', message: 'configuration file is still updating' },
    };
  }
  const { draftPatch, hasSpeed, speed } = intentPatchToLaunchDraftPatch(overrideIntent);
  if (!hasSpeed) {
    const invalidSpeed = snap.blockingReasons.find((r) => r.code === 'invalid-speed');
    if (invalidSpeed) {
      return { startRequest: null, refusal: invalidSpeed };
    }
  }
  const baseState = { selection: snap.selection, validation: snap.validation };
  const merged = reduceLaunchDraft(baseState, { type: 'update', patch: draftPatch }).state;

  const lowLimits = client.low.limits.get();
  const statusFile = snap.mode === 'server-default' ? snap.file : liveStatusFile;
  const preferredSpeed: DraftSpeed | null = hasSpeed
    ? speed
    : (snap.checkRequest?.intent.speed ?? snap.startRequest?.intent.speed ?? null);

  const built = buildCanonicalLaunchRequest(merged, {
    mode: snap.mode,
    fixedFile: snap.mode === 'fixed' ? snap.file : null,
    configs: snap.configs,
    scenarios: snap.scenarios,
    statusFile,
    preferredSpeed,
    speedLimits: {
      min: lowLimits.speed_min,
      max: lowLimits.speed_max,
      defaultSpeed: lowLimits.speed_default,
      fastest: lowLimits.speed_min !== lowLimits.speed_max,
    },
    checkResult: snap.check.result,
    checkResultScenario: snap.scenario,
    lastCheckedConnect: snap.selection.connect,
  });
  return { startRequest: built.startRequest, refusal: built.startRefusal };
}

/**
 * `<vsil-run-controls>`: Start (via `LaunchDraft.start()`, refusing unconfirmed drafts with 0 `POST /api/run`),
 * Free-Run toggle (preserving scenario in `LaunchDraft` while stripping `SCENARIO_SCOPED_FIELDS`), Stop, and
 * Force stop (all with `RunTarget` gesture pinning).
 */
export class VsilRunControlsElement extends Part {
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

  #draft: LaunchDraft | null = null;
  #intent: Intent | null = null;
  #syncingAttr = false;
  readonly #authoredOptions = new Set<RunOptionAttr>();
  readonly #seededDrafts = new WeakSet<LaunchDraft>();
  readonly #pendingOptionUpdates = new Map<RunOptionAttr, boolean>();
  #applyOptionAttr: ((attr: RunOptionAttr, enabled: boolean) => boolean) | null = null;
  #syncStartControl: (() => void) | null = null;
  #syncOptionsControl: (() => void) | null = null;

  /** Explicit `LaunchDraft` overriding parent `<vsil-session>` lookup (never disposed by this element). */
  get draft(): LaunchDraft | null {
    return this.#draft;
  }
  set draft(value: LaunchDraft | null) {
    const next = value ?? null;
    if (next === this.#draft) return;
    this.#draft = next;
    this.requestRebind();
  }

  /** Optional canonical override intent routed through `LaunchDraft` rules (never bypasses file/scenario confirmation). */
  get intent(): Intent | null {
    return this.#intent;
  }
  set intent(value: Intent | null) {
    this.#intent = value ?? null;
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
    const on = Boolean(value);
    if (on) this.#authoredOptions.add('start-paused');
    else this.#authoredOptions.delete('start-paused');
    this.toggleAttribute('start-paused', on);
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
    const { draft, frontMismatch } = this.resolveDraft(client, this.#draft, {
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

    let intentStartInFlight = false;
    const syncStart = () => {
      if (!alive()) return;
      if (!frontMismatch) {
        syncDraftServerDefault(draft);
        if (!alive()) return;
      }
      const snap = draft.get();
      if (
        !frontMismatch &&
        !snap.disposed &&
        snap.file !== null &&
        snap.scenarios.status === 'idle' &&
        !snap.selection.freeRun &&
        (snap.selection.scenario !== null || Boolean(this.#intent?.scenario))
      ) {
        void draft.reloadScenarios().catch(() => undefined);
        // reloadScenarios() synchronously commits 'loading' and re-enters syncStart(); bail out if superseded.
        if (!alive() || draft.get() !== snap) return;
      }
      const ctrl = client.controls.get().start;
      let draftRefusal: Reason | null = frontMismatch
        ? mismatchReason
        : snap.disposed
          ? { code: 'closed', message: 'the launch draft was disposed' }
          : snap.startRefusal;
      let effectiveRequest: CanonicalStartRequest | null = frontMismatch ? null : snap.startRequest;
      if (!frontMismatch && this.#intent !== null) {
        const evaluated = evaluateStartWithIntentOverride(client, draft, this.#intent);
        draftRefusal = evaluated.refusal;
        effectiveRequest = evaluated.startRequest;
      }
      const busyReason: Reason | null = intentStartInFlight
        ? { code: 'busy', message: 'a launch start is already in progress on this draft' }
        : null;
      const effectiveReason = !ctrl.ok ? ctrl.reason : (draftRefusal ?? busyReason);
      const ok =
        ctrl.ok &&
        !frontMismatch &&
        draftRefusal === null &&
        effectiveRequest !== null &&
        !snap.disposed &&
        !snap.disconnectingMonitor &&
        !intentStartInFlight &&
        (this.#intent !== null || snap.canStart);
      const caution = ok ? ctrl.caution : null;

      startBtn.setAttribute('aria-disabled', String(!ok));
      setData(startBtn, 'reason', effectiveReason?.code ?? null);
      setData(startBtn, 'caution', caution?.code ?? null);
      const shown = effectiveReason ?? caution;
      const text = shown ? reasonText(shown) : '';
      startWhy.textContent = text;
      startWhy.hidden = text === '' || (shown !== null && isQuietReason(shown.code));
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
        action: () => {
          if (frontMismatch) {
            return Promise.reject(
              new ActionError(mismatchReason.code, mismatchReason.message, 'refused'),
            );
          }
          if (this.#intent === null) {
            return draft.start().then(() => undefined);
          }
          if (intentStartInFlight) {
            return Promise.reject(
              new ActionError(
                'busy',
                'a launch start is already in progress on this draft',
                'refused',
              ),
            );
          }
          const evaluated = evaluateStartWithIntentOverride(client, draft, this.#intent);
          if (evaluated.refusal !== null || evaluated.startRequest === null) {
            const refusal = evaluated.refusal ?? {
              code: 'file-unselected',
              message: 'select a configuration file before starting',
            };
            return Promise.reject(new ActionError(refusal.code, refusal.message, 'refused'));
          }
          const startCtrl = client.controls.get().start;
          if (!startCtrl.ok) {
            return Promise.reject(
              new ActionError(
                startCtrl.reason?.code ?? 'refused',
                startCtrl.reason?.message ?? 'start is not available right now',
                'refused',
              ),
            );
          }
          const req = evaluated.startRequest;
          intentStartInFlight = true;
          syncStart();
          let startPromise: Promise<unknown>;
          try {
            startPromise = client.run.start(req.intent, {
              file: req.file,
              ...(req.parameters && req.parameters.length > 0
                ? { parameters: req.parameters }
                : {}),
            });
          } catch (error) {
            intentStartInFlight = false;
            syncStart();
            return Promise.reject(error);
          }
          return startPromise
            .then(
              () => undefined,
              (error) => {
                throw error;
              },
            )
            .finally(() => {
              intentStartInFlight = false;
              syncStart();
            });
        },
      }),
    );

    const stopBtn = h('button', { type: 'button' }, stopLabel());
    const stopWhy = this.describe(client, 'stop', stopBtn);
    setData(stopBtn, 'action', 'stop');
    this.own(
      bindPinnedRunButton({
        client,
        button: stopBtn,
        root,
        tracker,
        alive,
        requireSameLink: false,
        action: (target: RunTarget | null) =>
          target !== null ? client.run.stop({ target }) : client.run.stop(),
      }),
    );

    const forceBtn = h('button', { type: 'button' }, forceLabel());
    const forceWhy = this.describe(client, 'force_stop', forceBtn);
    setData(forceBtn, 'action', 'force-stop');
    this.own(
      bindPinnedRunButton({
        client,
        button: forceBtn,
        root,
        tracker,
        alive,
        requireSameLink: false,
        action: (target: RunTarget | null) =>
          target !== null ? client.run.forceStop({ target }) : client.run.forceStop(),
      }),
    );
    const force = h('span', { class: 'vsil-force' }, forceBtn, forceWhy);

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

    const intentOptionOverride = (key: RunOptionKey): boolean | undefined => {
      if (this.#intent === null || key === 'freeRun') return undefined;
      const { draftPatch } = intentPatchToLaunchDraftPatch(this.#intent);
      if (key in draftPatch && draftPatch[key] !== undefined) {
        return draftPatch[key] === true;
      }
      return undefined;
    };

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
        if (intentOptionOverride(key) !== undefined) {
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
      const sel = draft.get().selection;
      const overridePatch =
        this.#intent !== null ? intentPatchToLaunchDraftPatch(this.#intent).draftPatch : null;
      this.#syncingAttr = true;
      try {
        for (const opt of allOptions) {
          const locked =
            overridePatch !== null &&
            opt.key !== 'freeRun' &&
            opt.key in overridePatch &&
            overridePatch[opt.key] !== undefined;
          const on = locked ? overridePatch[opt.key] === true : sel[opt.key] === true;
          opt.input.checked = on;
          opt.input.disabled = locked;
          setData(opt.input, 'reason', locked ? 'intent-override' : null);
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
      for (const opt of allOptions) opt.text.textContent = uiText(opt.attr);
    };

    root.append(startBtn, startWhy, stopBtn, stopWhy, force, optionsGroup);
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
    const next = value ?? null;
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

    const stepMs = h('input', { type: 'number', min: '1', value: this.text('step-ms', '10') });
    const untilMs = h('input', { type: 'number', min: '0', value: '1000' });
    const speed = h('select');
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
      const lowLimits = client.low.limits.get();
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
        const ownSpeed = idle() ? client.low.limits.get().speed_default : client.clock.get().speed;
        const text = ownSpeed === null ? '' : String(ownSpeed);
        if (text !== '' && !speeds.includes(text)) {
          addSpeed(text);
          markSpeeds();
        }
        speed.value = text;
        setData(speed, 'preferred', null);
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
    };

    this.own(
      bindPinnedSpeedSelect({
        client,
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
          speedPref.setPreferred(value);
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
          void speedPref
            .set(value, target !== null ? { target } : undefined)
            .catch(() => undefined)
            .finally(() => {
              if (alive()) showSpeed();
            });
        },
        onRestore: showSpeed,
      }),
    );

    const pauseLabel = () => this.getAttribute('label-pause') ?? uiText('pause');
    const resumeLabel = () => this.getAttribute('label-resume') ?? uiText('resume');
    const stepLabel = () => this.getAttribute('label-step') ?? uiText('step');
    const untilLabel = () => this.getAttribute('label-run-until') ?? uiText('run-until');

    const makeTimeButton = (
      label: string,
      action: (target: RunTarget | null) => Promise<unknown>,
    ) => {
      const btn = h('button', { type: 'button' }, label);
      const why = h('small', { id: `vsil-time-why-${++timeIds}`, class: 'vsil-why' });
      why.hidden = true;
      btn.setAttribute('aria-describedby', why.id);
      this.own(
        bindPinnedRunButton({
          client,
          button: btn,
          root,
          tracker,
          alive,
          requireSameLink: true,
          action,
        }),
      );
      return { btn, why };
    };

    const pause = makeTimeButton(pauseLabel(), (target) =>
      target !== null ? client.time.pause({ target }) : client.time.pause(),
    );
    const resume = makeTimeButton(resumeLabel(), (target) =>
      target !== null ? client.time.resume({ target }) : client.time.resume(),
    );
    const step = makeTimeButton(stepLabel(), (target) =>
      target !== null
        ? client.time.step(Number(stepMs.value), { target })
        : client.time.step(Number(stepMs.value)),
    );
    const runUntil = makeTimeButton(untilLabel(), (target) =>
      target !== null
        ? client.time.runUntil(Number(untilMs.value), { target })
        : client.time.runUntil(Number(untilMs.value)),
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
      h('label', {}, speedText, speed),
      speedWhy,
      sharedWhy,
      sharedCaution,
    );

    const syncControls = () => {
      if (!alive()) return;
      const controls = client.controls.get();
      const speedView = speedFrontMismatch ? null : speedPref.get();
      const isIdle = idle();

      // Deduplicate identical blocking reasons across Pause, Step, and Run until into one shared `.vsil-why`.
      const grouped = [
        { key: 'pause' as const, item: pause, ctrl: controls.pause },
        { key: 'step' as const, item: step, ctrl: controls.step },
        { key: 'run_until' as const, item: runUntil, ctrl: controls.run_until },
      ];
      const reasonCounts = new Map<string, { reason: Reason; count: number }>();
      for (const entry of grouped) {
        const r = entry.ctrl.reason;
        if (r) {
          const prev = reasonCounts.get(r.code);
          if (prev) prev.count += 1;
          else reasonCounts.set(r.code, { reason: r, count: 1 });
        }
      }
      let sharedReason: Reason | null = null;
      for (const { reason, count } of reasonCounts.values()) {
        if (count >= 2) {
          sharedReason = reason;
          break;
        }
      }

      if (sharedReason) {
        const text = reasonText(sharedReason);
        sharedWhy.textContent = text;
        sharedWhy.hidden = text === '' || isQuietReason(sharedReason.code);
      } else {
        sharedWhy.textContent = '';
        sharedWhy.hidden = true;
      }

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
      addCaution(controls.run_until);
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
          if (useSharedWhy && sharedReason && ctrl.reason.code === sharedReason.code) {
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

      for (const entry of grouped) {
        applyControl(entry.item.btn, entry.item.why, entry.ctrl, true);
      }
      applyControl(resume.btn, resume.why, controls.resume, false);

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
        applyControl(speed, speedWhy, controls.speed, false);
      }
    };

    const syncLabels = () => {
      pause.btn.textContent = pauseLabel();
      resume.btn.textContent = resumeLabel();
      step.btn.textContent = stepLabel();
      runUntil.btn.textContent = untilLabel();
      stepMsText.textContent = `${uiText('step-ms')} `;
      untilMsText.textContent = `${uiText('until-ms')} `;
      speedText.textContent = `${uiText('speed')} `;
      for (const option of speed.options) {
        if (option.value === 'max') option.textContent = uiText('fastest');
      }
    };

    this.own(
      watch(client.controls, (controls) => {
        stepMs.min = String(controls.step.min_ms);
        stepMs.max = String(controls.step.max_ms);
        syncControls();
      }),
    );
    if (speedFrontMismatch) {
      const syncMismatchSpeed = () => {
        if (!alive()) return;
        markSpeeds();
        showSpeed();
        syncControls();
      };
      syncMismatchSpeed();
      this.own(watch(client.clock, syncMismatchSpeed));
      this.own(watch(client.low.limits, syncMismatchSpeed));
      this.own(watch(client.status, syncMismatchSpeed));
    } else {
      this.own(
        speedPref.subscribe(
          () => {
            markSpeeds();
            showSpeed();
            syncControls();
          },
          { immediate: true },
        ),
      );
      this.own(watch(client.status, syncControls));
    }
    this.own(onReasonTextChange(syncControls));
    this.own(onUiTextChange(syncLabels));
    this.own(() => setData(this, 'caution', null));
  }
}
