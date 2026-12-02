import { userEvent } from 'vitest/browser';
import { ActionError } from '../index';
import { fakeFront, ok, refused } from './fake-front';
import type { FakeFront } from './fake-front';
import { pageIntent, setReasonText } from './index';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount<K extends 'vsil-status' | 'vsil-run-controls' | 'vsil-time-controls'>(
  tag: K,
  front: FakeFront,
  attributes: Record<string, string> = {},
): Promise<HTMLElementTagNameMap[K]> {
  const part = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  part.client = front;
  document.body.append(part);
  await settle();
  return part;
}

const buttons = (part: HTMLElement) => [...part.querySelectorAll('button')];
const button = (part: HTMLElement, name: string) =>
  buttons(part).find((b) => b.textContent === name)!;
const described = (b: HTMLElement) => document.getElementById(b.getAttribute('aria-describedby')!)!;

afterEach(() => {
  document.body.replaceChildren();
  setReasonText(null);
  pageIntent.reset();
});

describe('pageIntent.reset', () => {
  it('replaces intent wholesale, strips empty/undefined fields while preserving falsy values, and notifies listeners', () => {
    pageIntent.update({ scenario: 'scenarios/a.yaml', variant: 'v1', speed: 'max' });
    const seen: unknown[] = [];
    const off = pageIntent.subscribe((next) => seen.push(next));

    pageIntent.reset({
      strict: false,
      stop_at_ms: 0,
      scenario: '',
      variant: undefined,
    } as never);
    expect(pageIntent.get()).toEqual({ strict: false, stop_at_ms: 0 });
    expect(seen).toEqual([{ strict: false, stop_at_ms: 0 }]);

    pageIntent.reset();
    expect(pageIntent.get()).toEqual({});
    expect(seen).toEqual([{ strict: false, stop_at_ms: 0 }, {}]);
    off();
  });
});

describe('<vsil-status>', () => {
  it('shows the link, the run, the time, a late mark and the problem, and puts them in data-*', async () => {
    const front = fakeFront();
    const part = await mount('vsil-status', front);
    expect(part.textContent).toContain('ready');
    front.cells.status.patch({ run: 'running' });
    front.cells.clock.patch({ sim_ms: 120, pacing: 'late' });
    front.cells.status.patch({ problem: { code: 'x', message: 'It broke.' } });
    expect(part.dataset).toMatchObject({ link: 'online', run: 'running', pacing: 'late' });
    expect(part.textContent).toContain('120 ms (behind real time)');
    expect(part.querySelector('[role=alert]')?.textContent).toBe('It broke.');
    front.cells.status.patch({
      problem: null,
      run: 'ended',
      result: { end: 'completed', scenario: null, ok: true, message: 'Finished.' },
    });
    expect(part.textContent).toContain('Finished.');
    front.cells.status.patch({ link: 'offline' });
    expect(part.textContent).toContain('offline');
  });

  it('writes the problem with setReasonText, and the owner sentence when it returns null', async () => {
    const front = fakeFront();
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait.' } });
    setReasonText((reason) => (reason.code === 'busy' ? 'Warten.' : null));
    const part = await mount('vsil-status', front);
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Warten.');
    setReasonText(() => undefined);
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait.' } });
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait!' } });
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Wait!');
  });
});

describe('setReasonText', () => {
  it('falls back to the owner sentence when the function throws, and says so once on the console', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const front = fakeFront();
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait.' } });
    setReasonText(() => {
      throw new Error('boom');
    });
    const part = await mount('vsil-status', front);
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait!' } });
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Wait!');
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});

describe('the buttons', () => {
  let front: FakeFront;
  beforeEach(() => (front = fakeFront()));

  it('does not call the operation when the control is not ok, and says why next to the button', async () => {
    front.cells.controls.patch({ start: refused('running', 'A run is going.') });
    const part = await mount('vsil-run-controls', front);
    const start = button(part, 'Start');
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.dataset['reason']).toBe('running');
    expect(described(start).textContent).toBe('A run is going.');
    start.click();
    await settle();
    expect(front.spies.start).not.toHaveBeenCalled();
    front.cells.controls.patch({ start: ok() });
    expect(start.getAttribute('aria-disabled')).toBe('false');
    expect(described(start).textContent).toBe('');
    start.click();
    expect(front.spies.start).toHaveBeenCalledOnce();
  });

  it('shows the text from setReasonText, and the original when it returns null', async () => {
    front.cells.controls.patch({ start: refused('running', 'A run is going.') });
    setReasonText((reason) => (reason.code === 'running' ? 'Läuft schon.' : null));
    const part = await mount('vsil-run-controls', front);
    expect(described(button(part, 'Start')).textContent).toBe('Läuft schon.');
    setReasonText((reason) => (reason.code === 'other' ? 'x' : null));
    front.cells.controls.patch({ start: refused('running', 'A run is going!') });
    expect(described(button(part, 'Start')).textContent).toBe('A run is going!');
  });

  it('shows the force stop only while it is ok', async () => {
    const part = await mount('vsil-run-controls', front);
    const force = part.querySelector<HTMLElement>('.vsil-force')!;
    expect(force.hidden).toBe(true);
    front.cells.controls.patch({ force_stop: ok() });
    expect(force.hidden).toBe(false);
    force.querySelector('button')!.click();
    expect(front.spies.forceStop).toHaveBeenCalledOnce();
  });

  it('names the buttons by attributes', async () => {
    const part = await mount('vsil-run-controls', front, {
      'label-start': 'Los',
      'label-stop': 'Halt',
    });
    expect(buttons(part).map((b) => b.textContent)).toEqual([
      'Los',
      'Halt',
      'Stop without waiting',
    ]);
  });

  it('starts with the page selection, and the intent property wins', async () => {
    const part = await mount('vsil-run-controls', front);
    pageIntent.update({ scenario: 'scenarios/a.yaml', variant: 'v1' });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/a.yaml', variant: 'v1' },
      { file: 'simulation.yaml' },
    );
    part.intent = { scenario: 'scenarios/b.yaml' };
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/b.yaml', variant: 'v1' },
      { file: 'simulation.yaml' },
    );
  });

  it('starts the file that the status names, and no file when there is none', async () => {
    front.cells.status.patch({ file: 'other/b.yaml' });
    const part = await mount('vsil-run-controls', front);
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'other/b.yaml' });
    front.cells.status.patch({ file: null });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, undefined);
  });

  it('prefers the explicit file attribute over status.file when starting', async () => {
    front.cells.status.patch({ file: 'status.yaml' });
    const part = await mount('vsil-run-controls', front, { file: 'explicit.yaml' });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'explicit.yaml' });

    front.cells.status.patch({ file: null });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'explicit.yaml' });

    part.file = null;
    await settle();
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, undefined);
  });

  it('puts a reason that only says there is nothing to do in the description, hidden', async () => {
    front.cells.controls.patch({ stop: refused('not-running', 'No run is going.') });
    const part = await mount('vsil-run-controls', front);
    const stop = button(part, 'Stop');
    const why = described(stop);
    expect(why.textContent).toBe('No run is going.');
    expect(why.hidden).toBe(true);
    front.cells.controls.patch({ stop: refused('busy', 'Another action is on its way.') });
    expect(why.hidden).toBe(false);
    // When ok with no caution, the empty description element stays hidden so it never causes layout jitter.
    front.cells.controls.patch({ stop: ok() });
    expect(why.textContent).toBe('');
    expect(why.hidden).toBe(true);
    expect(stop.dataset['reason']).toBeUndefined();
    expect(document.getElementById(stop.getAttribute('aria-describedby')!)).toBe(why);
  });

  it('hides all self-evident QUIET reason codes visually while keeping data-reason and accessible descriptions', async () => {
    const quietCodes = [
      'not-running',
      'offline',
      'connecting',
      'already-running',
      'paused',
      'not-paused',
      'not-stopping',
      'already-stopping',
      'starting',
    ];
    const part = await mount('vsil-run-controls', front);
    const start = button(part, 'Start');
    const why = described(start);
    for (const code of quietCodes) {
      front.cells.controls.patch({ start: refused(code, `Reason: ${code}.`) });
      expect(start.dataset['reason']).toBe(code);
      expect(why.textContent).toBe(`Reason: ${code}.`);
      expect(why.hidden).toBe(true);
      await expect.element(start).toHaveAccessibleDescription(`Reason: ${code}.`);
    }
    // Non-quiet reasons remain visible.
    front.cells.controls.patch({ start: refused('scenario-running', 'A scenario is running.') });
    expect(start.dataset['reason']).toBe('scenario-running');
    expect(why.hidden).toBe(false);
    await expect.element(start).toHaveAccessibleDescription('A scenario is running.');
  });

  it('keeps a refused button focusable, and its reason is its accessible description even when hidden', async () => {
    front.cells.controls.patch({ stop: refused('not-running', 'No run is going.') });
    const part = await mount('vsil-run-controls', front);
    const stop = button(part, 'Stop');
    for (let i = 0; i < 5 && document.activeElement !== stop; i++) await userEvent.tab(); // a disabled button would be skipped
    expect(document.activeElement).toBe(stop);
    expect(stop.getAttribute('aria-disabled')).toBe('true');
    await expect.element(stop).toHaveAccessibleDescription('No run is going.');
    await userEvent.keyboard('{Enter}');
    expect(front.spies.stop).not.toHaveBeenCalled();
  });

  it('does not leave an unhandled rejection when an operation fails', async () => {
    // Vitest fails the run on an unhandled rejection.
    front.spies.stop.mockRejectedValue(
      new ActionError('busy', 'Another action is on its way.', 'refused'),
    );
    const part = await mount('vsil-run-controls', front);
    button(part, 'Stop').click();
    await settle();
    await settle();
    expect(front.spies.stop).toHaveBeenCalledOnce();
  });
});

describe('<vsil-time-controls>', () => {
  it('calls the time operations with the inputs, and the speed with the chosen value', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running' });
    const part = await mount('vsil-time-controls', front, { speeds: '1 max', 'step-ms': '25' });
    const [step, until] = [...part.querySelectorAll('input')];
    expect(step!.value).toBe('25');
    expect(step!.min).toBe('1'); // from controls.step.min_ms
    front.cells.controls.patch({ step: { ...ok(), min_ms: 5, max_ms: 1000 } });
    expect(step!.min).toBe('5');
    button(part, 'Pause').click();
    button(part, 'Resume').click();
    button(part, 'Step').click();
    until!.value = '900';
    button(part, 'Run until').click();
    expect(front.spies.pause).toHaveBeenCalledOnce();
    expect(front.spies.resume).toHaveBeenCalledOnce();
    expect(front.spies.step).toHaveBeenCalledWith(25);
    expect(front.spies.runUntil).toHaveBeenCalledWith(900);
    const speed = part.querySelector('select')!;
    expect([...speed.options].map((o) => o.value)).toEqual(['', '1', 'max']);
    speed.value = 'max';
    speed.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledWith('max');
    front.cells.clock.patch({ speed: 3 });
    expect(speed.value).toBe('3');
  });

  it('marks a button that cannot be used and does not call it', async () => {
    const front = fakeFront();
    front.cells.controls.patch({ pause: refused('paused', 'Already paused.') });
    const part = await mount('vsil-time-controls', front);
    button(part, 'Pause').click();
    expect(front.spies.pause).not.toHaveBeenCalled();
    expect(described(button(part, 'Pause')).textContent).toBe('Already paused.');
  });

  it('before a run shows the speed of the next run (the page choice, else the server default) and lets it be chosen', async () => {
    const front = fakeFront();
    front.cells.controls.patch({
      speed: { ...refused('not-running', 'No run is going.'), min: 0.1, max: 100, fastest: true },
    });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 max' });
    const speed = part.querySelector('select')!;
    expect(speed.value).toBe('1'); // limits.speed_default
    expect(speed.getAttribute('aria-disabled')).toBe('false');
    expect(described(speed).textContent).toBe('');
    // Server limits arriving after mount update the shown default when pageIntent has no speed
    front.cells.limits.patch({ speed_default: 0.5 });
    expect(speed.value).toBe('0.5');
    front.cells.limits.patch({ speed_default: 1 });
    expect(speed.value).toBe('1');
    speed.value = 'max';
    speed.dispatchEvent(new Event('change'));
    expect(pageIntent.get().speed).toBe('max');
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    expect(speed.value).toBe('max');
    pageIntent.update({ speed: undefined });
    expect(speed.value).toBe('1');
    // Leaving idle for 'starting' restores the refusal state even when controls.speed itself did not change
    front.cells.status.patch({ run: 'starting' });
    expect(speed.getAttribute('aria-disabled')).toBe('true');
    expect(speed.dataset['reason']).toBe('not-running');
    expect(described(speed).textContent).toBe('No run is going.');
    speed.value = 'max';
    speed.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    // Ending a run that was locked to real time re-opens all speeds in server limits for the next run
    front.cells.controls.patch({
      speed: { ...refused('not-running', 'No run is going.'), min: 1, max: 1, fastest: false },
    });
    front.cells.status.patch({ run: 'ended' });
    expect(speed.getAttribute('aria-disabled')).toBe('false');
    expect([...speed.options].filter((o) => o.disabled)).toEqual([]);
    expect([...speed.options].find((o) => o.value === 'max')!.hidden).toBe(false);
    expect(speed.value).toBe('1');
  });

  it('describes the speed like a button, and goes back to the clock when it is refused', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running' });
    front.cells.controls.patch({
      speed: { ...refused('not-running', 'No run is going.'), min: 0.1, max: 100, fastest: true },
    });
    const part = await mount('vsil-time-controls', front, { speeds: '1 max' });
    const speed = part.querySelector('select')!;
    expect(speed.getAttribute('aria-disabled')).toBe('true');
    expect(speed.dataset['reason']).toBe('not-running');
    expect(described(speed).textContent).toBe('No run is going.');
    expect(speed.value).toBe(''); // no speed known yet
    speed.value = '1';
    speed.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    expect(speed.value).toBe('');
    front.cells.controls.patch({ speed: { ...ok(), min: 0.1, max: 100, fastest: true } });
    front.cells.clock.patch({ speed: 'max' });
    front.spies.setSpeed.mockRejectedValue(new Error('refused'));
    speed.value = '1';
    speed.dispatchEvent(new Event('change'));
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledWith(1);
    expect(speed.value).toBe('max');
  });

  it('does not let a speed be chosen that the run does not take, nor offer the fastest when it does not take it', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running' });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speed = part.querySelector('select')!;
    const option = (value: string) => [...speed.options].find((o) => o.value === value)!;
    expect([...speed.options].filter((o) => o.disabled)).toEqual([]);
    // A run connected outside that keeps real time: only the speed 1
    front.cells.controls.patch({ speed: { ...ok(), min: 1, max: 1, fastest: false } });
    expect(['0.5', '1', '5', 'max'].map((v) => option(v).disabled)).toEqual([
      true,
      false,
      true,
      true,
    ]);
    expect(option('max').hidden).toBe(true);
    front.cells.clock.patch({ speed: 1 });
    speed.value = '5';
    speed.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    expect(speed.value).toBe('1');
    // A speed that the clock reports and the list did not have is marked as well
    front.cells.controls.patch({ speed: { ...ok(), min: 0.1, max: 2, fastest: true } });
    front.cells.clock.patch({ speed: 3 });
    expect(option('3').disabled).toBe(true);
    expect(option('max').hidden).toBe(false);
    expect(option('max').disabled).toBe(false);
  });

  it('has the labels of the buttons as attributes', async () => {
    const part = await mount('vsil-time-controls', fakeFront(), {
      'label-pause': 'P',
      'label-resume': 'R',
      'label-step': 'S',
      'label-run-until': 'U',
    });
    expect(buttons(part).map((b) => b.textContent)).toEqual(['P', 'R', 'S', 'U']);
  });
});
