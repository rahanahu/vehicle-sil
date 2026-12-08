// The parts of the run: status, the run buttons and the time controls.
import { watch } from '../index';
import type { Front, FrontControls, FrontStatus, Intent } from '../index';
import { pageIntent } from './page-intent';
import { Part, h, isQuietReason, quietly, setData } from './part';
import { onReasonTextChange, reasonText } from './reasons';

/** `<vsil-status>`: the connection, the run, the virtual time (marked when it falls behind real time) and the one problem. */
export class VsilStatusElement extends Part {
  protected draw(client: Front, root: HTMLElement): void {
    const state = h('span', { class: 'vsil-state' });
    const time = h('span', { class: 'vsil-time' });
    const problem = h('span', { class: 'vsil-problem', role: 'alert' });
    root.append(state, ' ', time, ' ', problem);
    const renderProblem = (s: FrontStatus) => {
      problem.textContent = s.problem ? reasonText(s.problem) : '';
    };
    this.own(
      watch(client.status, (s) => {
        state.textContent =
          s.link !== 'online'
            ? s.link
            : s.run === 'none'
              ? 'ready'
              : (s.run === 'ended' || s.run === 'crashed') && s.result && !s.problem
                ? s.result.message // with a problem, the problem has the sentence
                : s.run;
        renderProblem(s);
        setData(this, 'link', s.link);
        setData(this, 'run', s.run);
        setData(this, 'result', s.result ? (s.result.ok ? 'ok' : 'failed') : null);
        setData(this, 'problem', s.problem ? s.problem.code : null);
      }),
    );
    this.own(onReasonTextChange(() => renderProblem(client.status.get())));
    this.own(
      watch(client.clock, (c) => {
        time.textContent =
          c.sim_ms === null
            ? ''
            : `${c.sim_ms} ms${c.pacing === 'late' ? ' (behind real time)' : ''}`;
        setData(this, 'pacing', c.pacing);
      }),
    );
    this.own(() => {
      setData(this, 'link', null);
      setData(this, 'run', null);
      setData(this, 'pacing', null);
      setData(this, 'result', null);
      setData(this, 'problem', null);
    });
  }
}

/** `<vsil-run-controls>`: Start (with the page's selection and the `intent` property), Stop and, after a first stop, force stop. */
export class VsilRunControlsElement extends Part {
  static override observedAttributes = ['label-start', 'label-stop', 'label-force-stop', 'file'];

  /** What to start with, over what the choosing parts of the page selected. */
  get intent(): Intent | null {
    return this.#intent;
  }
  set intent(value: Intent | null) {
    this.#intent = value ?? null;
  }
  #intent: Intent | null = null;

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

  constructor() {
    super();
    this.upgrade('intent', 'labelStart', 'labelStop', 'labelForceStop', 'file');
  }

  protected draw(client: Front, root: HTMLElement): void {
    const [startBtn, startWhy] = this.button(
      client,
      this.text('label-start', 'Start'),
      'start',
      () => {
        // explicit `file` attribute, else the file that the scenario part lists the scenarios of (null: server start-up file)
        const chosenFile = (this.getAttribute('file') || null) ?? client.status.get().file;
        return client.run.start(
          { ...pageIntent.get(), ...this.intent },
          chosenFile === null ? undefined : { file: chosenFile },
        );
      },
    );
    setData(startBtn, 'action', 'start');
    const [stopBtn, stopWhy] = this.button(client, this.text('label-stop', 'Stop'), 'stop', () =>
      client.run.stop(),
    );
    setData(stopBtn, 'action', 'stop');
    const [forceBtn, forceWhy] = this.button(
      client,
      this.text('label-force-stop', 'Stop without waiting'),
      'force_stop',
      () => client.run.forceStop(),
    );
    setData(forceBtn, 'action', 'force-stop');
    const force = h('span', { class: 'vsil-force' }, forceBtn, forceWhy);
    root.append(startBtn, startWhy, stopBtn, stopWhy, force);
    // Offered exactly when the control says it can be used.
    this.own(watch(client.controls, (controls) => (force.hidden = !controls.force_stop.ok)));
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

  protected draw(client: Front, root: HTMLElement): void {
    const stepMs = h('input', { type: 'number', min: '1', value: this.text('step-ms', '10') });
    const untilMs = h('input', { type: 'number', min: '0', value: '1000' });
    const speed = h('select');
    const speeds: string[] = [];
    speed.add(new Option('-', '')); // no speed known yet
    const addSpeed = (text: string) => {
      speed.add(new Option(text === 'max' ? 'fastest' : `${text}×`, text));
      speeds.push(text);
    };
    for (const text of this.text('speeds', '0.5 1 5 max').split(/\s+/))
      if (speedValue(text) !== null) addSpeed(text);
    // Before a run (and after one): the speed of the next run is the page's choice, else the server's default.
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
        ? (pageIntent.get().speed ?? client.low.limits.get().speed_default)
        : client.clock.get().speed;
      const text = now === null ? '' : String(now);
      if (text !== '' && !speeds.includes(text)) {
        addSpeed(text);
        markSpeeds();
      }
      speed.value = text;
    };
    speed.addEventListener('change', () => {
      const value = speedValue(speed.value);
      if (idle()) {
        if (value !== null && takes(speed.value, speedRange())) pageIntent.update({ speed: value });
        showSpeed();
      } else if (
        value === null ||
        speed.getAttribute('aria-disabled') === 'true' ||
        !takes(speed.value, client.controls.get().speed)
      )
        showSpeed();
      else void quietly(() => client.time.setSpeed(value)).then(showSpeed);
    });
    const speedWhy = this.describe(client, 'speed', speed);
    root.append(
      ...this.button(client, this.text('label-pause', 'Pause'), 'pause', () => client.time.pause()),
      ...this.button(client, this.text('label-resume', 'Resume'), 'resume', () =>
        client.time.resume(),
      ),
      h('label', {}, 'Step (ms) ', stepMs),
      ...this.button(client, this.text('label-step', 'Step'), 'step', () =>
        client.time.step(Number(stepMs.value)),
      ),
      h('label', {}, 'Until (ms) ', untilMs),
      ...this.button(client, this.text('label-run-until', 'Run until'), 'run_until', () =>
        client.time.runUntil(Number(untilMs.value)),
      ),
      h('label', {}, 'Speed ', speed),
      speedWhy,
    );
    // Idle: the choice is for the next run, so the "no run is going" refusal of the speed control does not apply.
    // Leaving idle (e.g. 'starting' before controls.speed changes) restores the control's own refusal state.
    const syncSpeedState = () => {
      if (idle()) {
        speed.setAttribute('aria-disabled', 'false');
        setData(speed, 'reason', null);
        setData(speed, 'caution', null);
        speedWhy.textContent = '';
        speedWhy.hidden = true;
        return;
      }
      const { ok, reason, caution } = client.controls.get().speed;
      speed.setAttribute('aria-disabled', String(!ok));
      setData(speed, 'reason', reason?.code ?? null);
      setData(speed, 'caution', caution?.code ?? null);
      const shown = reason ?? caution;
      const text = shown ? reasonText(shown) : '';
      speedWhy.textContent = text;
      speedWhy.hidden = text === '' || (shown !== null && isQuietReason(shown.code));
    };
    this.own(
      watch(client.controls, (controls) => {
        stepMs.min = String(controls.step.min_ms);
        stepMs.max = String(controls.step.max_ms);
        markSpeeds();
        syncSpeedState();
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
        syncSpeedState();
      }),
    );
    this.own(pageIntent.subscribe(showSpeed));
    this.own(onReasonTextChange(syncSpeedState));
  }
}
