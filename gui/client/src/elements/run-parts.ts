// The parts of the run: status, the run buttons and the time controls.
import { onUiTextChange, uiText, watch } from '../index';
import type { Front, FrontControls, FrontStatus, Intent, Reason, RunTarget } from '../index';
import type { IntentStore } from './page-intent';
import { Part, h, isQuietReason, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';
import {
  bindPinnedRunButton,
  bindPinnedSpeedSelect,
  bindPinnedStartButton,
  createStatusPinTracker,
} from './target-pin';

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

type RunOptionAttr = 'start-paused' | 'record-can' | 'record-events';
type RunOptionKey = 'start_paused' | 'record_can' | 'record_events';

const RUN_OPTION_ATTRS = new Set<string>(['start-paused', 'record-can', 'record-events']);
const RUN_OPTION_KEY: Record<RunOptionAttr, RunOptionKey> = {
  'start-paused': 'start_paused',
  'record-can': 'record_can',
  'record-events': 'record_events',
};

/** `<vsil-run-controls>`: Start (with the page's selection and the `intent` property), Stop and, after a first stop, force stop. */
export class VsilRunControlsElement extends Part {
  static override observedAttributes = [
    'label-start',
    'label-stop',
    'label-force-stop',
    'file',
    'start-paused',
    'record-can',
    'record-events',
  ];

  /** What to start with, over what the choosing parts of the page selected. */
  get intent(): Intent | null {
    return this.#intent;
  }
  set intent(value: Intent | null) {
    this.#intent = value ?? null;
  }
  #intent: Intent | null = null;
  #syncingAttr = false;
  readonly #authoredOptions = new Set<RunOptionAttr>();
  readonly #seededIntents = new WeakSet<IntentStore>();
  readonly #pendingOptionUpdates = new Map<RunOptionAttr, boolean>();
  #applyOptionAttr: ((attr: RunOptionAttr, enabled: boolean) => boolean) | null = null;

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

  constructor() {
    super();
    this.upgrade(
      'intent',
      'labelStart',
      'labelStop',
      'labelForceStop',
      'file',
      'startPaused',
      'recordCan',
      'recordEvents',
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
    const intentStore = this.intentStore();
    const tracker = createStatusPinTracker(client);
    this.own(tracker.stop);

    const startLabel = () => this.getAttribute('label-start') ?? uiText('start');
    const stopLabel = () => this.getAttribute('label-stop') ?? uiText('stop');
    const forceLabel = () => this.getAttribute('label-force-stop') ?? uiText('force-stop');

    const startBtn = h('button', { type: 'button' }, startLabel());
    const startWhy = this.describe(client, 'start', startBtn);
    setData(startBtn, 'action', 'start');
    this.own(
      bindPinnedStartButton({
        client,
        button: startBtn,
        tracker,
        alive,
        action: () => {
          // Explicit `file` attribute wins over session `intentStore.getFile()`, then `status.file`.
          const chosenFile =
            (this.getAttribute('file') || null) ??
            intentStore.getFile() ??
            client.status.get().file;
          return client.run
            .start(
              { ...intentStore.get(), ...this.intent },
              chosenFile === null ? undefined : { file: chosenFile },
            )
            .then(() => undefined);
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
        tracker,
        alive,
        requireSameLink: false,
        action: (target: RunTarget | null) =>
          target !== null ? client.run.forceStop({ target }) : client.run.forceStop(),
      }),
    );
    const force = h('span', { class: 'vsil-force' }, forceBtn, forceWhy);

    // Seed authored host run-option attributes once per IntentStore so runtime-reflected checkbox state
    // on an earlier Front never contaminates a newly bound Front's IntentStore, then flush any
    // same-turn option changes made while a rebind was pending.
    const pendingOptions = [...this.#pendingOptionUpdates.entries()];
    this.#pendingOptionUpdates.clear();
    const initialPatch: Partial<Intent> = {};
    if (!this.#seededIntents.has(intentStore)) {
      this.#seededIntents.add(intentStore);
      if (this.#authoredOptions.has('start-paused')) initialPatch.start_paused = true;
      if (this.#authoredOptions.has('record-can')) initialPatch.record_can = true;
      if (this.#authoredOptions.has('record-events')) initialPatch.record_events = true;
    }
    for (const [attr, enabled] of pendingOptions) {
      initialPatch[RUN_OPTION_KEY[attr]] = enabled ? true : undefined;
    }
    if (Object.keys(initialPatch).length > 0) {
      intentStore.update(initialPatch);
      if (!alive()) return;
    }

    const makeOption = (
      attr: 'start-paused' | 'record-can' | 'record-events',
      intentKey: 'start_paused' | 'record_can' | 'record_events',
    ) => {
      const input = h('input', { type: 'checkbox', 'data-option': attr });
      const text = document.createTextNode(uiText(attr));
      const label = h('label', { class: 'vsil-run-option' }, input, text);
      input.addEventListener('change', () => {
        if (!alive()) return;
        const checked = input.checked;
        this.#syncingAttr = true;
        try {
          this.toggleAttribute(attr, checked);
        } finally {
          this.#syncingAttr = false;
        }
        intentStore.update({ [intentKey]: checked ? true : undefined });
      });
      return { attr, intentKey, input, text, label };
    };

    const optPaused = makeOption('start-paused', 'start_paused');
    const optCan = makeOption('record-can', 'record_can');
    const optEvents = makeOption('record-events', 'record_events');
    const allOptions = [optPaused, optCan, optEvents];
    const optionsGroup = h(
      'span',
      { class: 'vsil-run-options' },
      ...allOptions.map((o) => o.label),
    );

    const syncOptionsFromIntent = () => {
      if (!alive()) return;
      const current = intentStore.get();
      this.#syncingAttr = true;
      try {
        for (const opt of allOptions) {
          const on = current[opt.intentKey] === true;
          opt.input.checked = on;
          if (this.hasAttribute(opt.attr) !== on) {
            this.toggleAttribute(opt.attr, on);
          }
        }
      } finally {
        this.#syncingAttr = false;
      }
    };
    this.#applyOptionAttr = (attr, enabled) => {
      if (!alive()) return false;
      intentStore.update({ [RUN_OPTION_KEY[attr]]: enabled ? true : undefined });
      if (!alive()) return true;
      syncOptionsFromIntent();
      return true;
    };
    syncOptionsFromIntent();

    const syncLabels = () => {
      if (!alive()) return;
      startBtn.textContent = startLabel();
      stopBtn.textContent = stopLabel();
      forceBtn.textContent = forceLabel();
      for (const opt of allOptions) opt.text.textContent = uiText(opt.attr);
    };

    root.append(startBtn, startWhy, stopBtn, stopWhy, force, optionsGroup);
    // Offered exactly when the control says it can be used.
    this.own(watch(client.controls, (controls) => (force.hidden = !controls.force_stop.ok)));
    this.own(intentStore.subscribe(syncOptionsFromIntent));
    this.own(onUiTextChange(syncLabels));
    this.own(() => {
      this.#applyOptionAttr = null;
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

const speedValue = (text: string): number | 'max' | null => {
  if (text === 'max') return 'max';
  const number = Number(text);
  return text !== '' && Number.isFinite(number) && number > 0 ? number : null;
};

/** Whether the run takes the speed of an option now (`controls.speed`: its range, and `fastest` for `max`). */
const takes = (
  text: string,
  range: Pick<FrontControls['speed'], 'min' | 'max' | 'fastest'>,
): boolean => {
  const value = speedValue(text);
  return value === 'max'
    ? range.fastest
    : value !== null && value >= range.min && value <= range.max;
};

/** `<vsil-time-controls speeds="0.5 1 5 max" step-ms="10">`: pause, resume, step, run until and speed. */
export class VsilTimeControlsElement extends Part {
  static override observedAttributes = [
    'speeds',
    'step-ms',
    'label-pause',
    'label-resume',
    'label-step',
    'label-run-until',
  ];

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
    this.upgrade('speeds', 'stepMs', 'labelPause', 'labelResume', 'labelStep', 'labelRunUntil');
  }

  protected draw(client: Front, root: HTMLElement, alive: () => boolean): void {
    const intentStore = this.intentStore();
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
    // Before a run (and after one): the speed of the next run is the session's choice, else the server's default.
    const idle = () => ['none', 'ended', 'crashed'].includes(client.status.get().run);
    const speedRange = (): Pick<FrontControls['speed'], 'min' | 'max' | 'fastest'> => {
      if (!idle()) return client.controls.get().speed;
      const limits = client.low.limits.get();
      return {
        min: limits.speed_min,
        max: limits.speed_max,
        fastest: limits.speed_min !== limits.speed_max,
      };
    };
    // A speed that the run does not take cannot be chosen; the fastest is not offered at all then.
    const markSpeeds = () => {
      const range = speedRange();
      for (const option of speed.options) {
        if (option.value === '') continue;
        option.disabled = !takes(option.value, range);
        option.hidden = option.value === 'max' && !range.fastest;
      }
    };
    // The select shows the speed that the clock says; after a refused change or an ignored choice it goes back to it.
    const showSpeed = () => {
      const now = idle()
        ? (intentStore.get().speed ?? client.low.limits.get().speed_default)
        : client.clock.get().speed;
      const text = now === null ? '' : String(now);
      if (text !== '' && !speeds.includes(text)) {
        addSpeed(text);
        markSpeeds();
      }
      speed.value = text;
    };
    this.own(
      bindPinnedSpeedSelect({
        client,
        select: speed,
        tracker,
        alive,
        isIdle: idle,
        onIdleChoice: () => {
          const value = speedValue(speed.value);
          if (value !== null && takes(speed.value, speedRange())) {
            intentStore.update({ speed: value });
          }
          showSpeed();
        },
        onRunChoice: (target) => {
          const value = speedValue(speed.value);
          if (
            value === null ||
            speed.getAttribute('aria-disabled') === 'true' ||
            !takes(speed.value, client.controls.get().speed)
          ) {
            showSpeed();
            return;
          }
          void (async () => {
            try {
              await (target !== null
                ? client.time.setSpeed(value, { target })
                : client.time.setSpeed(value));
            } catch {
              // shown by status.problem
            }
            if (alive()) showSpeed();
          })();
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
      const controls = client.controls.get();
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

      // Idle: the choice is for the next run, so the "no run is going" refusal of the speed control does not apply.
      // Leaving idle (e.g. 'starting' before controls.speed changes) restores the control's own refusal state.
      if (isIdle) {
        speed.setAttribute('aria-disabled', 'false');
        setData(speed, 'reason', null);
        setData(speed, 'caution', null);
        speedWhy.textContent = '';
        speedWhy.hidden = true;
        speed.setAttribute('aria-describedby', speedWhy.id);
      } else {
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
        markSpeeds();
        syncControls();
      }),
    );
    this.own(watch(client.clock, showSpeed));
    this.own(
      watch(client.low.limits, () => {
        markSpeeds();
        showSpeed();
      }),
    );
    this.own(
      watch(client.status, () => {
        markSpeeds();
        showSpeed();
        syncControls();
      }),
    );
    this.own(intentStore.subscribe(showSpeed));
    this.own(onReasonTextChange(syncControls));
    this.own(onUiTextChange(syncLabels));
    this.own(() => setData(this, 'caution', null));
  }
}
