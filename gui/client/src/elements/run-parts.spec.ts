import { createFrontWithTransport } from '../front';
import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  serverAllowed,
  stateEvent,
  summary,
} from '../testing/front-harness';
import { buildProtocolExample } from '../testing/protocol-fixtures';
import { userEvent } from 'vitest/browser';
import { ActionError } from '../index';
import { fakeFront, ok, refused } from './fake-front';
import type { FakeFront } from './fake-front';
import { setReasonText } from './index';

const TARGET_A = { instance: 'inst-1', run_id: 'run-A' } as const;
const TARGET_B = { instance: 'inst-1', run_id: 'run-B' } as const;
const TARGET_A_OTHER_INST = { instance: 'inst-2', run_id: 'run-A' } as const;

async function mount<K extends 'vsil-status' | 'vsil-run-controls' | 'vsil-time-controls'>(
  tag: K,
  front: FakeFront,
  attributes: Record<string, string> = {},
): Promise<HTMLElementTagNameMap[K]> {
  const part = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  if ('draft' in part || 'speedPreference' in part) scope(front).append(part);
  else {
    part.client = front;
    document.body.append(part);
  }
  await settle();
  return part;
}

const buttons = (part: HTMLElement) => [...part.querySelectorAll('button')];
const button = (part: HTMLElement, name: string) =>
  buttons(part).find((b) => b.textContent === name)!;
const described = (b: HTMLElement) => document.getElementById(b.getAttribute('aria-describedby')!)!;
const mousePointer = (element: EventTarget, type: string) =>
  element.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId: 1,
      pointerType: 'mouse',
      detail: type === 'click' ? 1 : 0,
    }),
  );

afterEach(() => {
  document.body.replaceChildren();
  setReasonText(null);
});

describe('<vsil-status>', () => {
  it('shows the link, the run, the time, a late mark and the problem, and puts them in data-*', async () => {
    const front = fakeFront();
    const part = await mount('vsil-status', front);
    expect(part.textContent).toContain('ready');
    front.cells.status.patch({ run: 'running' });
    front.cells.clock.patch({ sim_ms: 120, pacing: 'late' });
    front.cells.status.patch({ problem: { code: 'x', message: 'It broke.' } });
    expect(part.dataset).toMatchObject({
      link: 'online',
      run: 'running',
      pacing: 'late',
      problem: 'x',
    });
    expect(part.dataset['result']).toBeUndefined();
    expect(part.textContent).toContain('120 ms (behind real time)');
    expect(part.querySelector('[role=alert]')?.textContent).toBe('It broke.');
    front.cells.status.patch({
      problem: null,
      run: 'ended',
      result: { end: 'completed', scenario: null, ok: true, message: 'Finished.' },
    });
    expect(part.dataset['result']).toBe('ok');
    expect(part.dataset['problem']).toBeUndefined();
    expect(part.textContent).toContain('Finished.');
    front.cells.status.patch({
      problem: { code: 'run-failed', message: 'Failed.' },
      run: 'ended',
      result: { end: 'failed', scenario: 'failed', ok: false, message: 'Failed.' },
    });
    expect(part.dataset['result']).toBe('failed');
    expect(part.dataset['problem']).toBe('run-failed');
    front.cells.status.patch({ link: 'offline', result: null, problem: null });
    expect(part.dataset['result']).toBeUndefined();
    expect(part.dataset['problem']).toBeUndefined();
    expect(part.textContent).toContain('offline');
    part.remove();
    expect(part.dataset['link']).toBeUndefined();
    expect(part.dataset['run']).toBeUndefined();
    expect(part.dataset['pacing']).toBeUndefined();
    expect(part.dataset['result']).toBeUndefined();
    expect(part.dataset['problem']).toBeUndefined();
  });

  it('writes the problem with setReasonText, and the owner sentence when it returns null', async () => {
    const front = fakeFront();
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait.' } });
    setReasonText((reason) => (reason.code === 'busy' ? 'Warten.' : null));
    const part = await mount('vsil-status', front);
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Warten.');
    // Reactive update without requiring another status change:
    setReasonText(() => undefined);
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Wait.');
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait!' } });
    expect(part.querySelector('[role=alert]')?.textContent).toBe('Wait!');
  });
});

describe('setReasonText', () => {
  it('reactively updates already-mounted status, run-controls, and time-controls (including speed reason and dictionary switch)', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      run: 'running',
      problem: { code: 'busy', message: 'Wait.' },
    });
    front.cells.controls.patch({
      start: refused('already-running', 'A run is going.'),
      stop: refused('scenario-running', 'A scenario is running.'),
      speed: {
        ...refused('scenario-running', 'Speed locked during scenario.'),
        min: 0.1,
        max: 100,
        fastest: true,
      },
    });
    const status = await mount('vsil-status', front);
    const runControls = await mount('vsil-run-controls', front);
    const timeControls = await mount('vsil-time-controls', front);

    const stopBtn = button(runControls, 'Stop');
    const speedSel = timeControls.querySelector('select')!;

    expect(status.querySelector('[role=alert]')?.textContent).toBe('Wait.');
    expect(described(stopBtn).textContent).toBe('A scenario is running.');
    expect(described(speedSel).textContent).toBe('Speed locked during scenario.');

    // Calling setReasonText AFTER mount immediately updates all mounted parts (ESM import-order fix).
    setReasonText((r) =>
      r.code === 'busy'
        ? 'お待ちください。'
        : r.code === 'scenario-running'
          ? 'シナリオ実行中。'
          : null,
    );
    expect(status.querySelector('[role=alert]')?.textContent).toBe('お待ちください。');
    expect(described(stopBtn).textContent).toBe('シナリオ実行中。');
    expect(described(speedSel).textContent).toBe('シナリオ実行中。');

    // Dynamic dictionary switch updates mounted parts again.
    setReasonText((r) => (r.code === 'scenario-running' ? 'Szenario läuft.' : null));
    expect(status.querySelector('[role=alert]')?.textContent).toBe('Wait.');
    expect(described(stopBtn).textContent).toBe('Szenario läuft.');
    expect(described(speedSel).textContent).toBe('Szenario läuft.');

    // Idle speed control stays enabled with empty hidden description across setReasonText updates.
    front.cells.status.patch({ run: 'none' });
    front.cells.controls.patch({
      speed: { ...refused('not-running', 'No run is going.'), min: 0.1, max: 100, fastest: true },
    });
    setReasonText((r) => (r.code === 'not-running' ? '停止中' : null));
    expect(speedSel.getAttribute('aria-disabled')).toBe('false');
    expect(described(speedSel).textContent).toBe('');
    expect(described(speedSel).hidden).toBe(true);

    // Resetting to null restores English sentences and unmounted parts are no longer touched.
    status.remove();
    setReasonText(null);
    expect(described(stopBtn).textContent).toBe('A scenario is running.');
  });

  it('falls back to the owner sentence when the function throws, says so once, and recovers on a subsequent valid function', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const front = fakeFront();
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait.' } });
    front.cells.controls.patch({ stop: refused('scenario-running', 'A scenario is running.') });
    const status = await mount('vsil-status', front);
    const runControls = await mount('vsil-run-controls', front);
    const stopBtn = button(runControls, 'Stop');

    setReasonText(() => {
      throw new Error('boom');
    });
    expect(status.querySelector('[role=alert]')?.textContent).toBe('Wait.');
    expect(described(stopBtn).textContent).toBe('A scenario is running.');
    front.cells.status.patch({ problem: { code: 'busy', message: 'Wait!' } });
    expect(status.querySelector('[role=alert]')?.textContent).toBe('Wait!');
    expect(error).toHaveBeenCalledTimes(1);

    // Subsequent valid setReasonText resets reported and updates all mounted parts.
    setReasonText((r) => `ja:${r.code}`);
    expect(status.querySelector('[role=alert]')?.textContent).toBe('ja:busy');
    expect(described(stopBtn).textContent).toBe('ja:scenario-running');

    // A new throwing function logs once again.
    setReasonText(() => {
      throw new Error('boom2');
    });
    expect(status.querySelector('[role=alert]')?.textContent).toBe('Wait!');
    expect(described(stopBtn).textContent).toBe('A scenario is running.');
    expect(error).toHaveBeenCalledTimes(2);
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
    front.cells.status.patch({ run: 'stopping', run_id: TARGET_A.run_id, target: TARGET_A });
    const part = await mount('vsil-run-controls', front);
    const force = part.querySelector<HTMLElement>('.vsil-force')!;
    expect(force.hidden).toBe(true);
    front.cells.controls.patch({ force_stop: ok() });
    expect(force.hidden).toBe(false);
    force.querySelector('button')!.click();
    expect(front.spies.forceStop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
  });

  it('names the buttons by attributes and exposes stable data-action hooks', async () => {
    const part = await mount('vsil-run-controls', front, {
      'label-start': 'Los',
      'label-stop': 'Halt',
    });
    expect(buttons(part).map((b) => b.textContent)).toEqual(['Los', 'Halt', 'Force stop', 'Reset']);
    expect(buttons(part).map((b) => b.dataset['action'])).toEqual([
      'start',
      'stop',
      'force-stop',
      'reset',
    ]);
  });

  it('serializes normal and overridden starts on one draft and applies the next intent', async () => {
    front.spies.scenarios.mockResolvedValue([
      { path: 'scenarios/a.yaml', name: 'a.yaml', title: null },
      { path: 'scenarios/b.yaml', name: 'b.yaml', title: null },
    ]);
    const part = await mount('vsil-run-controls', front);
    scope(front).draft.update({ scenario: 'scenarios/a.yaml', variant: 'v1' });
    await settle();
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/a.yaml', variant: 'v1' },
      { file: 'simulation.yaml' },
    );
    part.intent = { scenario: 'scenarios/b.yaml' };
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    await settle();
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    expect(scope(front).draft.get().selection.scenario).toBe('scenarios/a.yaml');
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/b.yaml', variant: 'v1' },
      { file: 'simulation.yaml' },
    );
    // Unlisted scenario in .intent is refused by canonical rules (0 POST /api/run).
    const beforeRefused = front.spies.start.mock.calls.length;
    part.intent = { scenario: 'scenarios/unlisted.yaml' };
    expect(button(part, 'Start').getAttribute('aria-disabled')).toBe('true');
    expect(button(part, 'Start').dataset['reason']).toBe('scenario-not-listed');
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenCalledTimes(beforeRefused);
  });

  it('agrees with direct starts for cleared keys, invalid speeds and temporary unlocks', async () => {
    const part = await mount('vsil-run-controls', front);
    const { draft, speedPreference } = scope(front);
    const start = button(part, 'Start');
    draft.setConnect('CAN1', 'tap');
    draft.update({ record_can: true });
    speedPreference.setPreferred(1e20);
    const locked = draft.get();
    // JavaScript callers can explicitly clear a field using undefined.
    part.intent = { record_can: undefined, connect: undefined } as unknown as typeof part.intent;
    expect(start.dataset['reason']).toBe('invalid-speed');
    speedPreference.setPreferred(2);
    expect(draft.get().revision).toBeGreaterThan(locked.revision);
    expect(start.getAttribute('aria-disabled')).toBe('false');
    expect(draft.previewStart(part.intent).startRequest?.intent).toEqual({ speed: 2 });
    start.click();
    await settle();
    await draft.start({ override: part.intent! });
    expect(front.spies.start.mock.calls).toEqual([
      [{ speed: 2 }, { file: 'simulation.yaml' }],
      [{ speed: 2 }, { file: 'simulation.yaml' }],
    ]);
    for (const speed of [0, -1, NaN, Infinity]) {
      part.intent = { connect: {}, speed };
      expect(start.dataset['reason']).toBe('invalid-speed');
      start.click();
      await expect(draft.start({ override: part.intent })).rejects.toMatchObject({
        code: 'invalid-speed',
      });
    }
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    part.intent = null;
    start.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { record_can: true, connect: { CAN1: 'tap' }, speed: 2 },
      { file: 'simulation.yaml' },
    );
  });

  it('uses the assigned intent for both the locked checkbox and Start until reassigned', async () => {
    const part = await mount('vsil-run-controls', front);
    const paused = part.querySelector<HTMLInputElement>('[data-option="start-paused"]')!;
    const start = button(part, 'Start');
    // Frameworks can supply accessors on the prototype. Read once on assignment.
    let pausedOption = true;
    class Options {
      get start_paused() {
        return pausedOption;
      }
      record = ['ECU.speed'];
      connect = { CAN: 'vcan0' };
    }
    const options = new Options();
    part.intent = options;
    const copy = part.intent!;
    pausedOption = false;
    options.record.push('ECU.mode');
    options.connect.CAN = 'vcan1';
    copy.start_paused = false;
    copy.record!.push('ECU.rpm');
    copy.connect!['CAN'] = 'vcan2';

    expect(paused.checked).toBe(true);
    expect(paused.disabled).toBe(true);
    await userEvent.click(start);
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenCalledWith(
      { start_paused: true, record: ['ECU.speed'], connect: { CAN: 'vcan0' } },
      { file: 'simulation.yaml' },
    );

    part.intent = options;
    expect(paused.checked).toBe(false);
    expect(paused.disabled).toBe(true);
    await userEvent.click(start);
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { record: ['ECU.speed', 'ECU.mode'], connect: { CAN: 'vcan1' } },
      { file: 'simulation.yaml' },
    );
  });

  it('deep-snapshots nested Ethernet connect overrides on assignment and read', async () => {
    const part = await mount('vsil-run-controls', front);
    const start = button(part, 'Start');
    const eth = { physical: 'eth0', virtual: 'tap:old' };
    const virtualOnly = { virtual: 'tap:v1' };
    const emptyEth: { physical?: string; virtual?: string } = {};
    const protoEth = { physical: 'eth2', virtual: 'tap:proto0' };
    const protoKey = '__proto__';
    let inheritedPhys = 'eth3';
    class InheritedEth {
      get physical() {
        return inheritedPhys;
      }
    }
    const connect = Object.fromEntries([
      ['CAN', 'vcan0'],
      ['ETH', eth],
      ['ETH_VIRT', virtualOnly],
      ['ETH_EMPTY', emptyEth],
      ['ETH_INH', new InheritedEth()],
      [protoKey, protoEth],
    ]) as Record<string, string | { physical?: string; virtual?: string }>;

    part.intent = { connect };

    // Mutate original nested objects and outer dictionary after assignment.
    eth.physical = 'eth1';
    virtualOnly.virtual = 'tap:v2';
    emptyEth.physical = 'eth9';
    inheritedPhys = 'eth4';
    protoEth.physical = 'eth8';
    connect['CAN'] = 'vcan1';
    connect['ETH_LATE'] = { virtual: 'tap:late' };

    // Mutate nested objects returned by the getter.
    const readBack = part.intent!;
    (readBack.connect!['ETH'] as { virtual?: string }).virtual = 'tap:new';
    (readBack.connect!['ETH_VIRT'] as { physical?: string }).physical = 'ethX';
    (readBack.connect![protoKey] as { virtual?: string }).virtual = 'tap:proto1';

    await userEvent.click(start);
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    const [sentIntent, sentOptions] = front.spies.start.mock.calls[0]!;
    expect(sentOptions).toEqual({ file: 'simulation.yaml' });
    const sentConnect = (sentIntent as { connect: Record<string, unknown> }).connect;
    expect(Object.entries(sentConnect)).toEqual([
      ['CAN', 'vcan0'],
      ['ETH', { physical: 'eth0', virtual: 'tap:old' }],
      ['ETH_EMPTY', {}],
      ['ETH_INH', { physical: 'eth3' }],
      ['ETH_VIRT', { virtual: 'tap:v1' }],
      [protoKey, { physical: 'eth2', virtual: 'tap:proto0' }],
    ]);
    expect('physical' in (sentConnect['ETH_VIRT'] as object)).toBe(false);
    expect(Object.getPrototypeOf(sentConnect)).toBe(Object.prototype);
  });

  it('starts the file that the status names, and refuses when no file is confirmed', async () => {
    front.cells.status.patch({ file: 'other/b.yaml' });
    const part = await mount('vsil-run-controls', front);
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'other/b.yaml' });
    front.cells.status.patch({ file: null });
    expect(button(part, 'Start').getAttribute('aria-disabled')).toBe('true');
    expect(button(part, 'Start').dataset['reason']).toBe('file-unselected');
    const callsBefore = front.spies.start.mock.calls.length;
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenCalledTimes(callsBefore);
  });

  it('prefers the explicit file attribute over status.file when starting, and refuses after removal when status.file is null', async () => {
    front.cells.status.patch({ file: 'status.yaml' });
    const part = await mount('vsil-run-controls', front, { file: 'explicit.yaml' });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'explicit.yaml' });

    front.cells.status.patch({ file: null });
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'explicit.yaml' });

    part.file = null;
    await settle();
    expect(button(part, 'Start').getAttribute('aria-disabled')).toBe('true');
    expect(button(part, 'Start').dataset['reason']).toBe('file-unselected');
    const callsBefore = front.spies.start.mock.calls.length;
    button(part, 'Start').click();
    expect(front.spies.start).toHaveBeenCalledTimes(callsBefore);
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
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    front.spies.stop.mockRejectedValue(
      new ActionError('busy', 'Another action is on its way.', 'refused'),
    );
    const part = await mount('vsil-run-controls', front);
    button(part, 'Stop').click();
    await settle();
    await settle();
    expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
  });
});

describe('<vsil-time-controls>', () => {
  it('submits a custom speed with Enter and waits for a confirmed run target speed', async () => {
    const front = fakeFront();
    const part = await mount('vsil-time-controls', front);
    const custom = part.querySelector<HTMLInputElement>('form input')!;
    const speed = part.querySelector('select')!;
    const actual = part.querySelector('output')!;
    await userEvent.fill(custom, '2.75');
    await userEvent.keyboard('{Enter}');
    expect(speed.value).toBe('2.75');
    expect(front.spies.setSpeed).not.toHaveBeenCalled();

    front.cells.status.patch({ run: 'paused', run_id: TARGET_A.run_id, target: TARGET_A });
    front.cells.clock.patch({ speed: 2.75, actual_speed: null });
    await userEvent.fill(custom, '3.25');
    await userEvent.keyboard('{Enter}');
    expect(front.spies.setSpeed).toHaveBeenCalledExactlyOnceWith(3.25, { target: TARGET_A });
    expect(speed.value).toBe('2.75');
    expect(actual.textContent).toBe('—');

    front.cells.clock.patch({ speed: 3.25 });
    expect(speed.value).toBe('3.25');
    await userEvent.fill(custom, '4');
    front.cells.status.patch({ run_id: TARGET_B.run_id, target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{Enter}');
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    await userEvent.fill(custom, '4');
    await userEvent.keyboard('{Enter}');
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(4, { target: TARGET_B });
    await userEvent.fill(custom, '5');
    front.cells.status.patch({ run: 'ended' });
    expect(custom.value).toBe('');
    await userEvent.keyboard('{Enter}');
    expect(speed.value).toBe('1');
    await userEvent.fill(custom, '6');
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    await userEvent.fill(custom, '7');
    await userEvent.keyboard('{Enter}');
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(7, { target: TARGET_A });
  });

  it('calls the time operations with the inputs, and the speed with the chosen value', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    const part = await mount('vsil-time-controls', front, { speeds: '1 max', 'step-ms': '25' });
    const [step, until] = [...part.querySelectorAll('input')];
    expect(step!.value).toBe('25');
    expect(step!.min).toBe('1'); // from controls.step.min_ms
    front.cells.controls.patch({ step: { ...ok(), min_ms: 5, max_ms: 1000 } });
    expect(step!.min).toBe('5');
    button(part, 'Pause').click();
    button(part, 'Resume').click();
    await settle();
    button(part, 'Step').click();
    await settle();
    until!.value = '900';
    button(part, 'Run until').click();
    expect(front.spies.pause).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
    expect(front.spies.resume).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
    expect(front.spies.step).toHaveBeenCalledWith(25, { target: TARGET_A });
    expect(front.spies.runUntil).toHaveBeenCalledWith(900, { target: TARGET_A });
    const speed = part.querySelector('select')!;
    expect([...speed.options].map((o) => o.value)).toEqual(['', '1', 'max']);
    speed.value = 'max';
    speed.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledWith('max', { target: TARGET_A });
    front.cells.clock.patch({ speed: 3 });
    expect(speed.value).toBe('3');
  });

  it('keeps distinct aria-describedby reasons for Step and Run until when code matches but message differs, while still sharing identical reasons (U05)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    front.cells.controls.patch({
      step: { ...refused('not-paused', 'Pause before Step.'), min_ms: 1, max_ms: 1000 },
      run_until: refused(
        'not-paused',
        'run_until requires the simulation to be paused at a confirmed stop point',
      ),
    });
    const part = await mount('vsil-time-controls', front);
    const until = button(part, 'Run until');
    const step = button(part, 'Step');
    expect(described(until).textContent).toBe(
      'run_until requires the simulation to be paused at a confirmed stop point',
    );
    expect(described(step).textContent).toBe('Pause before Step.');
    expect(until.getAttribute('aria-describedby')).not.toBe(step.getAttribute('aria-describedby'));
    until.click();
    expect(front.spies.runUntil).not.toHaveBeenCalled();

    // Identical code AND message (e.g. outside-real-time) still share the single sharedWhy element.
    const lock = refused('outside-real-time', 'Time controls locked in real-time mode.');
    front.cells.controls.patch({
      pause: lock,
      step: { ...lock, min_ms: 1, max_ms: 1000 },
      run_until: lock,
    });
    await settle();
    expect(until.getAttribute('aria-describedby')).toBe(step.getAttribute('aria-describedby'));
    expect(described(until).textContent).toBe('Time controls locked in real-time mode.');
  });

  it('rejects empty, whitespace, badInput, negative, fractional, and out-of-range Run until inputs without sending at_ms=0, and allows 0 and in-range integers after recovery (U03)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'paused', run_id: TARGET_A.run_id, target: TARGET_A });
    const part = await mount('vsil-time-controls', front);
    const [, until] = [...part.querySelectorAll('input')];
    const untilBtn = button(part, 'Run until');

    // Empty input must NOT evaluate Number("") === 0 and must send 0 requests
    until!.value = '';
    until!.dispatchEvent(new Event('input'));
    expect(until!.getAttribute('aria-invalid')).toBe('true');
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
    expect(untilBtn.dataset['reason']).toBe('invalid-run-until');
    expect(described(untilBtn).textContent).toBeTruthy();
    untilBtn.click();
    expect(front.spies.runUntil).not.toHaveBeenCalled();

    // Whitespace, negative, fractional, and above-limit values all rejected with 0 calls
    for (const bad of ['   ', '-1', '1.5', '1000000000001']) {
      until!.value = bad;
      until!.dispatchEvent(new Event('input'));
      expect(until!.getAttribute('aria-invalid')).toBe('true');
      expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
      untilBtn.click();
      expect(front.spies.runUntil).not.toHaveBeenCalled();
    }

    // Programmatic value clear WITHOUT firing input event is still verified immediately prior to click
    until!.value = '10';
    until!.dispatchEvent(new Event('input'));
    expect(untilBtn.getAttribute('aria-disabled')).toBe('false');
    until!.value = '';
    untilBtn.click();
    expect(front.spies.runUntil).not.toHaveBeenCalled();
    expect(until!.getAttribute('aria-invalid')).toBe('true');

    // Browser validity.badInput (e.g. typing "--" or "1e" into <input type="number">) rejects with 0 calls
    until!.value = '10';
    until!.dispatchEvent(new Event('input'));
    expect(untilBtn.getAttribute('aria-disabled')).toBe('false');
    await userEvent.clear(until!);
    await userEvent.type(until!, '1e');
    expect(until!.validity.badInput).toBe(true);
    expect(until!.getAttribute('aria-invalid')).toBe('true');
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
    untilBtn.click();
    expect(front.spies.runUntil).not.toHaveBeenCalled();

    // setReasonText reactively localizes invalid-run-until error feedback
    setReasonText((r) => (r.code === 'invalid-run-until' ? '0〜10^12 の整数を入力' : null));
    try {
      expect(described(untilBtn).textContent).toBe('0〜10^12 の整数を入力');
    } finally {
      setReasonText(null);
    }

    // Dynamic server limits.step_ms_max updates max attribute and validation boundary
    await userEvent.clear(until!);
    until!.value = '500';
    until!.dispatchEvent(new Event('input'));
    expect(until!.getAttribute('aria-invalid')).toBe('false');
    front.cells.limits.patch({ step_ms_max: 400 });
    expect(until!.max).toBe('400');
    expect(until!.getAttribute('aria-invalid')).toBe('true');
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
    untilBtn.click();
    expect(front.spies.runUntil).not.toHaveBeenCalled();
    front.cells.limits.patch({ step_ms_max: 1_000_000_000_000 });
    expect(until!.getAttribute('aria-invalid')).toBe('false');

    // When controls.run_until is already blocked (e.g. real-time lock), sharedWhy stays intact while input still flags aria-invalid
    const lockReason = refused('outside-real-time', 'Real-time lock active.');
    front.cells.controls.patch({
      pause: lockReason,
      step: { ...lockReason, min_ms: 1, max_ms: 1000 },
      run_until: lockReason,
    });
    until!.value = '';
    until!.dispatchEvent(new Event('input'));
    expect(until!.getAttribute('aria-invalid')).toBe('true');
    expect(untilBtn.dataset['reason']).toBe('outside-real-time');
    expect(described(untilBtn).textContent).toBe('Real-time lock active.');
    expect(described(until!).textContent).toContain('0');

    // Caution on controls.run_until is suppressed on host when run_until is locally disabled,
    // preserved when another enabled control also carries a caution, and restored cleanly on recovery
    const cautionCtrl = {
      ok: true,
      reason: null,
      caution: { code: 'outside-not-real-time', message: 'Free time policy caution.' },
    };
    front.cells.controls.patch({
      pause: ok(),
      step: { ...ok(), min_ms: 1, max_ms: 1000 },
      run_until: cautionCtrl,
    });
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
    expect(untilBtn.dataset['reason']).toBe('invalid-run-until');
    expect(part.dataset['caution']).toBeUndefined();

    front.cells.controls.patch({
      step: { ...cautionCtrl, min_ms: 1, max_ms: 1000 },
    });
    expect(part.dataset['caution']).toBe('outside-not-real-time');
    front.cells.controls.patch({
      step: { ...ok(), min_ms: 1, max_ms: 1000 },
    });
    expect(part.dataset['caution']).toBeUndefined();

    // Explicit 0, positive integer, and upper limit (10^12) succeed cleanly after recovery
    for (const [text, expected] of [
      ['0', 0],
      ['10', 10],
      ['1000000000000', 1_000_000_000_000],
    ] as const) {
      until!.value = text;
      until!.dispatchEvent(new Event('input'));
      expect(until!.getAttribute('aria-invalid')).toBe('false');
      expect(untilBtn.getAttribute('aria-disabled')).toBe('false');
      expect(untilBtn.dataset['caution']).toBe('outside-not-real-time');
      expect(part.dataset['caution']).toBe('outside-not-real-time');
      untilBtn.click();
      expect(front.spies.runUntil).toHaveBeenLastCalledWith(expected, { target: TARGET_A });
    }
    expect(front.spies.runUntil).toHaveBeenCalledTimes(3);
  });

  it('re-validates programmatic invalid<->valid Run until updates before target-pin capture on physical click and Enter (U03)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'paused', run_id: TARGET_A.run_id, target: TARGET_A });
    const part = await mount('vsil-time-controls', front);
    const [, until] = [...part.querySelectorAll('input')];
    const untilBtn = button(part, 'Run until');

    // Start invalid via input event -> programmatic update to valid '500' WITHOUT input event -> physical pointerdown+click succeeds
    until!.value = '-1';
    until!.dispatchEvent(new Event('input'));
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');

    until!.value = '500';
    mousePointer(untilBtn, 'pointerdown');
    mousePointer(untilBtn, 'pointerup');
    mousePointer(untilBtn, 'click');
    expect(front.spies.runUntil).toHaveBeenCalledTimes(1);
    expect(front.spies.runUntil).toHaveBeenLastCalledWith(500, { target: TARGET_A });
    expect(until!.getAttribute('aria-invalid')).toBe('false');
    expect(untilBtn.getAttribute('aria-disabled')).toBe('false');

    // Invalid -> programmatic update to valid '250' WITHOUT input event -> keyboard Enter+click succeeds
    until!.value = '';
    until!.dispatchEvent(new Event('input'));
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');

    until!.value = '250';
    untilBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }),
    );
    untilBtn.click();
    expect(front.spies.runUntil).toHaveBeenCalledTimes(2);
    expect(front.spies.runUntil).toHaveBeenLastCalledWith(250, { target: TARGET_A });

    // Valid -> programmatic update to invalid '-5' WITHOUT input event -> physical click blocked with 0 calls
    until!.value = '-5';
    mousePointer(untilBtn, 'pointerdown');
    mousePointer(untilBtn, 'pointerup');
    mousePointer(untilBtn, 'click');
    expect(front.spies.runUntil).toHaveBeenCalledTimes(2);
    expect(until!.getAttribute('aria-invalid')).toBe('true');
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');

    // Mid-press valid -> invalid mutation between pointerdown and click -> blocked with 0 calls
    until!.value = '100';
    until!.dispatchEvent(new Event('input'));
    mousePointer(untilBtn, 'pointerdown');
    until!.value = '-2';
    mousePointer(untilBtn, 'pointerup');
    mousePointer(untilBtn, 'click');
    expect(front.spies.runUntil).toHaveBeenCalledTimes(2);
    expect(untilBtn.getAttribute('aria-disabled')).toBe('true');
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
    // Server limits arriving after mount update the shown default when scope(front).draft has no speed
    front.cells.limits.patch({ speed_default: 0.5 });
    expect(speed.value).toBe('0.5');
    front.cells.limits.patch({ speed_default: 1 });
    expect(speed.value).toBe('1');
    speed.value = 'max';
    speed.dispatchEvent(new Event('change'));
    await settle();
    expect(scope(front).speedPreference.preferred.get()).toBe('max');
    expect(speed.dataset['preferred']).toBe('max');
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    expect(speed.value).toBe('max');
    // Clear only the idle preference.
    scope(front).speedPreference.setPreferred(null);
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
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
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
    expect(front.spies.setSpeed).toHaveBeenCalledWith(1, { target: TARGET_A });
    expect(speed.value).toBe('max');
  });

  it('does not let a speed be chosen that the run does not take, nor offer the fastest when it does not take it', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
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

describe('can-monitor-active visibility and U1 RunTarget pinning', () => {
  it('keeps can-monitor-active visible on <vsil-run-controls> when run is none (never in QUIET)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'none', target: null });
    front.cells.controls.patch({
      start: refused(
        'can-monitor-active',
        'External CAN monitor is active; stop it before starting a run.',
      ),
    });
    const part = await mount('vsil-run-controls', front);
    const start = button(part, 'Start');
    const why = described(start);
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.dataset['reason']).toBe('can-monitor-active');
    expect(why.hidden).toBe(false);
    expect(why.textContent).toContain('External CAN monitor is active');
  });

  it('pins stop and forceStop to Run A on pointerdown / Space / Enter and sends 0 calls if Run B replaces A before click, while allowing stopping A forceStop and fresh B actions', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.controls.patch({ stop: ok(), force_stop: ok() });
    const part = await mount('vsil-run-controls', front);
    const stopBtn = button(part, 'Stop');
    const forceBtn = button(part, 'Force stop');

    // 1. Pointerdown on Run A -> switch to Run B -> pointerup + click => 0 calls to B!
    mousePointer(stopBtn, 'pointerdown');
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    mousePointer(stopBtn, 'pointerup');
    mousePointer(stopBtn, 'click');
    await settle();
    expect(front.spies.stop).not.toHaveBeenCalled();

    // 2. Next valid operation: fresh press + click on Run B succeeds with target B!
    mousePointer(stopBtn, 'pointerdown');
    mousePointer(stopBtn, 'pointerup');
    mousePointer(stopBtn, 'click');
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    // 3. Non-repeat Space keydown on Run A -> switch to same run_id on different instance -> keyup + click => 0 calls!
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    stopBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: false, bubbles: true }));
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A_OTHER_INST });
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    stopBtn.click();
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);

    // 4. forceStop during stopping of same Run A succeeds with target A.
    front.cells.status.patch({ run: 'stopping', run_id: 'run-A', target: TARGET_A });
    mousePointer(forceBtn, 'pointerdown');
    mousePointer(forceBtn, 'pointerup');
    mousePointer(forceBtn, 'click');
    await settle();
    expect(front.spies.forceStop).toHaveBeenCalledTimes(1);
    expect(front.spies.forceStop).toHaveBeenLastCalledWith({ target: TARGET_A });

    // 5. forceStop pressed on stopping Run A -> replaced by stopping Run B -> click => 0 calls to B!
    mousePointer(forceBtn, 'pointerdown');
    front.cells.status.patch({ run: 'stopping', run_id: 'run-B', target: TARGET_B });
    mousePointer(forceBtn, 'pointerup');
    mousePointer(forceBtn, 'click');
    await settle();
    expect(front.spies.forceStop).toHaveBeenCalledTimes(1);

    // 6. Pressed when no target exists (target: null) -> Run B starts -> click => NEVER revives!
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    mousePointer(stopBtn, 'pointerdown');
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    mousePointer(stopBtn, 'pointerup');
    mousePointer(stopBtn, 'click');
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);

    // 7. Standalone assistive click while idle on Run B works and passes target B.
    stopBtn.click();
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(2);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });
  });

  it('pins start button against intervening run lifecycle changes while preserving legitimate fresh starts', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    const part = await mount('vsil-run-controls', front);
    const startBtn = button(part, 'Start');

    // Legitimate start from none (target: null).
    mousePointer(startBtn, 'pointerdown');
    mousePointer(startBtn, 'pointerup');
    mousePointer(startBtn, 'click');
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // Press while none -> another tab runs & ends Run A -> click => must NOT accidentally restart!
    mousePointer(startBtn, 'pointerdown');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.status.patch({ run: 'ended', run_id: 'run-A', target: TARGET_A });
    mousePointer(startBtn, 'pointerup');
    mousePointer(startBtn, 'click');
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // Fresh press after Run A ended succeeds.
    mousePointer(startBtn, 'pointerdown');
    mousePointer(startBtn, 'pointerup');
    mousePointer(startBtn, 'click');
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
  });

  it('pins <vsil-time-controls> buttons and speed select to Run A, discarding Run B / reconnect mismatches with 0 calls and restoring speed display', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    const part = await mount('vsil-time-controls', front, {
      speeds: '0.5 1 5 max',
      'step-ms': '20',
    });
    const pauseBtn = button(part, 'Pause');
    const resumeBtn = button(part, 'Resume');
    const stepBtn = button(part, 'Step');
    const untilBtn = button(part, 'Run until');
    const speedSel = part.querySelector('select')!;

    // Pause: pressed on A -> switched to B -> click => 0 calls.
    mousePointer(pauseBtn, 'pointerdown');
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    mousePointer(pauseBtn, 'pointerup');
    mousePointer(pauseBtn, 'click');
    expect(front.spies.pause).not.toHaveBeenCalled();

    // Fresh Pause on B succeeds with target B.
    mousePointer(pauseBtn, 'pointerdown');
    mousePointer(pauseBtn, 'pointerup');
    mousePointer(pauseBtn, 'click');
    expect(front.spies.pause).toHaveBeenCalledTimes(1);
    expect(front.spies.pause).toHaveBeenLastCalledWith({ target: TARGET_B });

    // Step: pressed on B -> reconnect (link offline -> online) -> click => 0 calls!
    stepBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true }),
    );
    front.cells.status.patch({ link: 'offline' });
    front.cells.status.patch({ link: 'online' });
    stepBtn.click();
    stepBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    expect(front.spies.step).not.toHaveBeenCalled();

    // Fresh Step on B succeeds with target B.
    mousePointer(stepBtn, 'pointerdown');
    mousePointer(stepBtn, 'pointerup');
    mousePointer(stepBtn, 'click');
    expect(front.spies.step).toHaveBeenCalledTimes(1);
    expect(front.spies.step).toHaveBeenLastCalledWith(20, { target: TARGET_B });

    // Only one mouse press is active at a time. Exercise Resume and Run until separately.
    for (const [control, spy] of [
      [resumeBtn, front.spies.resume],
      [untilBtn, front.spies.runUntil],
    ] as const) {
      front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
      mousePointer(control, 'pointerdown');
      front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
      mousePointer(control, 'pointerup');
      mousePointer(control, 'click');
      expect(spy).not.toHaveBeenCalled();
    }

    // Speed select: opened on A -> switched to B (clock speed 0.5) -> change to 5 => 0 calls + display restored to 0.5!
    front.cells.clock.patch({ speed: 1 });
    speedSel.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, bubbles: true }),
    );
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 0.5 });
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).not.toHaveBeenCalled();
    expect(speedSel.value).toBe('0.5');

    // Fresh speed selection on B succeeds with target B.
    speedSel.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, bubbles: true }),
    );
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });
  });

  it('replays real Front + fake HTTP/WS transport: A->B switch mid-press sends 0 HTTP requests to B, and fresh press sends 1 HTTP request to B', async () => {
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: 0,
    });
    const sessionEl = document.createElement('vsil-session');
    sessionEl.client = front;
    const runEl = document.createElement('vsil-run-controls');
    const timeEl = document.createElement('vsil-time-controls');
    sessionEl.append(runEl, timeEl);
    document.body.append(sessionEl);
    await settle();

    // Answer initial /api/app and deliver WS hello + Run A (id='1', instance='inst-1').
    http
      .expectOne('api/app')
      .flush((buildProtocolExample('app') as { response: unknown }).response);
    const ws = sockets.last();
    ws.open();
    ws.send({
      ...helloMsg({
        instance: 'inst-1',
        allowed: serverAllowed(1, alreadyRunning),
        session: summary({ launcher_state: stateEvent(1) }, 1),
      }),
      stream_seq: 1,
    });
    ws.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 11 });
    await settle();

    expect(front.status.get().target).toEqual({ instance: 'inst-1', run_id: '1' });

    const stopBtn = button(runEl, 'Stop');
    const pauseBtn = button(timeEl, 'Pause');

    // Press Stop on Run A ('1').
    mousePointer(stopBtn, 'pointerdown');

    // Server switches to Run B ('2') before click!
    ws.send({
      type: 'session',
      stream_seq: 3,
      session: summary({ launcher_state: stateEvent(1) }, 2),
    });
    await settle();
    expect(front.status.get().target).toEqual({ instance: 'inst-1', run_id: '2' });

    // Releasing the Stop press sends no request to Run B.
    mousePointer(stopBtn, 'pointerup');
    mousePointer(stopBtn, 'click');
    await settle();
    http.expectNone('api/stop-session');

    // Next valid operation: fresh press + click on Stop for Run B sends 1 HTTP POST targeting Run B ('2')!
    mousePointer(stopBtn, 'pointerdown');
    mousePointer(stopBtn, 'pointerup');
    mousePointer(stopBtn, 'click');
    await settle();
    const stopReq = http.expectOne('api/stop-session');
    expect(stopReq.request.body).toEqual({ force: false, instance: 'inst-1', run_id: '2' });
    stopReq.flush({ instance: 'inst-1', run_id: '2' });
    await settle();

    mousePointer(pauseBtn, 'pointerdown');
    ws.send({
      type: 'session',
      stream_seq: 4,
      session: summary({ launcher_state: stateEvent(1) }, 3),
    });
    await settle();
    expect(front.status.get().target).toEqual({ instance: 'inst-1', run_id: '3' });
    mousePointer(pauseBtn, 'pointerup');
    mousePointer(pauseBtn, 'click');
    http.expectNone('api/time');

    front.close();
  });

  it('guards held Space and auto-repeat Enter across a run replacement', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.controls.patch({ stop: ok() });
    const part = await mount('vsil-run-controls', front);
    const stopBtn = button(part, 'Stop');

    // Auto-repeating Enter held across Run A -> Run B must NOT fall through to idle standalone click on B.
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    stopBtn.focus();
    stopBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true }),
    );
    stopBtn.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_A });

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    stopBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }),
    );
    stopBtn.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);

    // Release Enter -> next fresh Enter on Run B succeeds!
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    stopBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true }),
    );
    stopBtn.click();
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    expect(front.spies.stop).toHaveBeenCalledTimes(2);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    // Adjacent path: holding Space (with OS repeat: true) on SAME Run B still activates on keyup + click.
    stopBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: false, bubbles: true }));
    stopBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true }));
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    stopBtn.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(3);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    // Held key set: holding Space + Enter simultaneously, releasing Enter while Space stays held keeps pin on A.
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    stopBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: false, bubbles: true }));
    stopBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true }),
    );
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    stopBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    stopBtn.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(3);
  });

  it('invalidates a mouse press for Start through a transient lifecycle change', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    front.cells.controls.patch({ start: ok() });
    const start = button(await mount('vsil-run-controls', front), 'Start');

    mousePointer(start, 'pointerdown');
    front.cells.status.patch({ run: 'starting' });
    front.cells.status.patch({ run: 'none' });
    mousePointer(start, 'pointerup');
    mousePointer(start, 'click');
    expect(front.spies.start).not.toHaveBeenCalled();

    await userEvent.click(start);
    expect(front.spies.start).toHaveBeenCalledTimes(1);
  });

  it('requires a matching mouse press for physical clicks and accepts standalone click()', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    front.cells.controls.patch({ stop: ok() });
    const stop = button(await mount('vsil-run-controls', front), 'Stop');
    const mouse = (type: string) =>
      stop.dispatchEvent(new MouseEvent(type, { bubbles: true, detail: 1 }));

    // A physical-shaped click without a press must not become a standalone action.
    mousePointer(stop, 'click');
    mouse('click');
    expect(front.spies.stop).not.toHaveBeenCalled();

    mouse('mousedown');
    front.cells.status.patch({ run_id: TARGET_B.run_id, target: TARGET_B });
    mouse('mouseup');
    mouse('click');
    expect(front.spies.stop).not.toHaveBeenCalled();

    mouse('mousedown');
    mouse('mouseup');
    mouse('click');
    mouse('click');
    expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_B });

    stop.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(2);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });
  });

  it('rejects a pending key or pointer press when the run generation changes before status publishes', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    const stop = button(await mount('vsil-run-controls', front), 'Stop');

    mousePointer(stop, 'pointerdown');
    front.cells.runSwitchSeq.set(2);
    mousePointer(stop, 'pointerup');
    mousePointer(stop, 'click');
    stop.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    front.cells.runSwitchSeq.set(4);
    stop.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));
    stop.click();
    expect(front.spies.stop).not.toHaveBeenCalled();

    await userEvent.click(stop);
    expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
  });

  it('clears an orphaned Space repeat after keyup without consuming a later click', async () => {
    vi.useFakeTimers();
    try {
      const front = fakeFront();
      front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
      const stop = button(await mount('vsil-run-controls', front), 'Stop');

      stop.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true }));
      stop.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));
      vi.runOnlyPendingTimers();
      stop.click();
      expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses standalone Stop and Pause when the current RunTarget is missing', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: null });
    front.cells.controls.patch({ stop: ok(), pause: ok() });
    const stop = button(await mount('vsil-run-controls', front), 'Stop');
    const pause = button(await mount('vsil-time-controls', front), 'Pause');
    expect(stop.getAttribute('aria-disabled')).toBe('false');
    expect(pause.getAttribute('aria-disabled')).toBe('false');

    stop.click();
    pause.click();
    expect(front.spies.stop).not.toHaveBeenCalled();
    expect(front.spies.pause).not.toHaveBeenCalled();

    front.cells.status.patch({ target: TARGET_A });
    stop.click();
    pause.click();
    expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
    expect(front.spies.pause).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A });
  });

  it('resets speed select pin on Escape (real Chromium keyboard) so next Run B change is not dropped', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speedSel = part.querySelector('select')!;

    // Open speed select via keyboard on Run A, dismiss with Escape (no blur/change), switch to Run B,
    // then change Run B speed with ArrowDown => must succeed with TARGET_B.
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    await userEvent.keyboard('{Escape}');

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();

    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // Adjacent path: open on Run B, switch to Run A (invalidates pin), press Escape to dismiss, then ArrowDown on Run A succeeds.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{ArrowDown}');
    await settle();

    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // Adjacent path: open on Run A, switch to Run B WITHOUT Escape -> ArrowDown is dropped and speed restored.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    await settle();

    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(speedSel.value).toBe('1');
  });

  it('blocks trailing release clicks on pointer+Enter and Space+Enter chords across A->B in real Chromium (Stop, Pause, Start)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.controls.patch({ stop: ok(), pause: ok(), start: ok() });
    const runPart = await mount('vsil-run-controls', front);
    const timePart = await mount('vsil-time-controls', front);
    const stopBtn = button(runPart, 'Stop');
    const startBtn = button(runPart, 'Start');
    const pauseBtn = button(timePart, 'Pause');

    // 1. Real Chromium: hold MouseLeft on Stop (Run A) + press Enter -> switch to Run B -> release MouseLeft => 0 calls to B.
    await userEvent.pointer({ target: stopBtn, keys: '[MouseLeft>]' });
    await userEvent.keyboard('{Enter}');
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_A });

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    await userEvent.pointer({ target: stopBtn, keys: '[/MouseLeft]' });
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);

    // Next valid operation: fresh click on Stop for Run B succeeds!
    await userEvent.click(stopBtn);
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(2);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    // 2. Real Chromium: hold MouseLeft on Pause (Run B) + Enter -> switch to Run A -> release MouseLeft => 0 calls to A.
    await userEvent.pointer({ target: pauseBtn, keys: '[MouseLeft>]' });
    await userEvent.keyboard('{Enter}');
    expect(front.spies.pause).toHaveBeenCalledTimes(1);
    expect(front.spies.pause).toHaveBeenLastCalledWith({ target: TARGET_B });

    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    await userEvent.pointer({ target: pauseBtn, keys: '[/MouseLeft]' });
    await settle();
    expect(front.spies.pause).toHaveBeenCalledTimes(1);

    // 3. Pure keyboard Space + Enter chord on Stop across Run A -> Run B => 0 calls to B.
    stopBtn.focus();
    await userEvent.keyboard('{Space>}');
    await userEvent.keyboard('{Enter}');
    expect(front.spies.stop).toHaveBeenCalledTimes(3);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_A });

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    await userEvent.keyboard('{/Space}');
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(3);

    // Fresh Enter on Run B succeeds!
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(4);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    // 4. Real Chromium Start button: none -> hold MouseLeft + Enter -> running(A) -> ended(A) -> release MouseLeft => 1 start total.
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    await userEvent.pointer({ target: startBtn, keys: '[MouseLeft>]' });
    await userEvent.keyboard('{Enter}');
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.status.patch({ run: 'ended', run_id: 'run-A', target: TARGET_A });
    await userEvent.pointer({ target: startBtn, keys: '[/MouseLeft]' });
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // Fresh Start click in ended(A) succeeds!
    await userEvent.click(startBtn);
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
  });

  it('resets speed select pin on same-option Enter dismiss and blocks auto-repeat ArrowDown across A->B', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speedSel = part.querySelector('select')!;

    // 1. Real Chromium: {Space} -> {Enter} (same option, no change/blur) -> switch to Run A -> {ArrowDown} succeeds on A.
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    await userEvent.keyboard('{Enter}');

    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();

    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 2. Auto-repeat ArrowDown held across Run A -> Run B must NOT leak setSpeed to Run B.
    front.cells.clock.patch({ speed: 0.5 });
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: false, bubbles: true }),
    );
    speedSel.value = '1';
    speedSel.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(1, { target: TARGET_A });

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: true, bubbles: true }),
    );
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(speedSel.value).toBe('1');

    // After releasing ArrowDown, fresh ArrowDown on Run B succeeds!
    speedSel.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: false, bubbles: true }),
    );
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    speedSel.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(3);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });
  });

  it('does not leak subscriptions when initial run-option notification removes or rebinds vsil-run-controls synchronously', async () => {
    // 1. Synchronous remove inside initial intentStore.update().
    const f1 = fakeFront();
    const session = document.createElement('vsil-session');
    session.client = f1;
    const run = document.createElement('vsil-run-controls');
    run.startPaused = true;
    session.append(run);
    const offRemove = session.draft.subscribe(() => run.remove());
    document.body.append(session);
    await settle();
    offRemove();
    expect(run.isConnected).toBe(false);
    session.remove();
    await settle();
    expect(f1.subscriptions()).toBe(0);

    // Next valid operation: remounting run binds cleanly and cleans up to 0 subscriptions.
    document.body.append(session);
    session.append(run);
    await settle();
    expect(f1.subscriptions()).toBeGreaterThan(0);
    session.remove();
    await settle();
    expect(f1.subscriptions()).toBe(0);

    // 2. Adjacent path: synchronous run.client swap inside initial draft.update().
    const fA = fakeFront();
    const fB = fakeFront();
    const session2 = document.createElement('vsil-session');
    session2.client = fA;
    const run2 = document.createElement('vsil-run-controls');
    run2.recordCan = true;
    session2.append(run2);
    const offSwap = session2.draft.subscribe(() => {
      run2.draft = scope(fB).draft;
      run2.client = fB;
    });
    document.body.append(session2);
    await settle();
    offSwap();
    // session2's own status watch + owned draft + owned speedPreference remain on fA until session2 disconnects;
    // run2 itself is bound cleanly to fB.
    expect(fA.subscriptions()).toBeGreaterThan(0);
    expect(fB.subscriptions()).toBeGreaterThan(0);
    expect(run2.querySelector<HTMLInputElement>('input[data-option="record-can"]')!.checked).toBe(
      true,
    );
    session2.remove();
    scope(fB).remove();
    await settle();
    expect(fA.subscriptions()).toBe(0);
    expect(fB.subscriptions()).toBe(0);
  });

  it('releases completed no-op boundary navigation keys on speed select before a run switch while still blocking held auto-repeat across runs', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 'max' });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speedSel = part.querySelector('select')!;

    // 1. Real Chromium: ArrowDown at 'max' (no change), release, switch to Run B (speed 1), first ArrowDown succeeds on B.
    speedSel.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(front.spies.setSpeed).not.toHaveBeenCalled();

    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    expect(speedSel.value).toBe('1');
    await userEvent.keyboard('{ArrowDown}');
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 2. Adjacent path: End at 'max' (no change), release, switch to Run A (speed 1), first ArrowDown succeeds on A.
    front.cells.clock.patch({ speed: 'max' });
    await userEvent.keyboard('{End}');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 3. Adjacent path: holding ArrowDown at 'max' across Run A -> Run B with auto-repeat still blocks Run B until keyup.
    front.cells.clock.patch({ speed: 'max' });
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: false, bubbles: true }),
    );
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: true, bubbles: true }),
    );
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(speedSel.value).toBe('1');

    speedSel.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
    await userEvent.keyboard('{ArrowDown}');
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(3);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });
  });

  it('does not lock out keyboard speed changes after popup dismissal without change/blur (click x2, idle click x2, F4, Alt+Arrow, Space+click)', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speedSel = part.querySelector('select')!;

    // 1. Same-option / double-click close on Run A -> switch to Run B -> first ArrowDown succeeds on B.
    await userEvent.click(speedSel);
    await userEvent.click(speedSel);
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 2. Click x2 close on Run B -> ArrowDown on Run B -> switch to Run A -> first ArrowDown succeeds on A.
    front.cells.clock.patch({ speed: 1 });
    await userEvent.click(speedSel);
    await userEvent.click(speedSel);
    await userEvent.keyboard('{ArrowDown}');
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(3);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 3. Idle click x2 close -> Run B starts externally -> first ArrowDown succeeds on B.
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.click(speedSel);
    await userEvent.click(speedSel);
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(4);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 4. Alt+ArrowDown -> Alt+ArrowUp close on Run B -> switch to Run A -> first ArrowDown succeeds on A.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(5);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 5. Space -> click select close on Run A -> switch to Run B -> first ArrowDown succeeds on B.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    await userEvent.click(speedSel);
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(6);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 6a. Real Chromium F4 opens native popup (2nd F4 does not close on Linux Chromium): keeping it open across
    // Run B -> Run A blocks ArrowDown + Enter, then immediate ArrowDown on A succeeds.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{F4}{F4}');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(6);
    expect(speedSel.value).toBe('1');
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(7);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 6b. Real Chromium F4 open -> Alt+ArrowUp close on Run A -> switch to Run B -> first ArrowDown succeeds on B.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{F4}');
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(8);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 6c. Non-opening / toggle-closing F4 (e.g. macOS Chromium where F4 emits keydown+keyup without opening a popup):
    // Run B -> F4 keydown+keyup -> switch to Run A -> first ArrowDown succeeds on A.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    speedSel.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F4', repeat: false, bubbles: true }),
    );
    speedSel.dispatchEvent(new KeyboardEvent('keyup', { key: 'F4', bubbles: true }));
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(9);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    // 7. Adjacent path: click x2 close on Run A -> switch to Run B -> Space + ArrowDown + Enter on B succeeds.
    front.cells.clock.patch({ speed: 1 });
    await userEvent.click(speedSel);
    await userEvent.click(speedSel);
    front.cells.status.patch({ run: 'running', run_id: 'run-B', target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{Space}');
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(10);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 8. Adjacent path: Space popup kept OPEN across Run B -> Run A still blocks ArrowDown + Enter, then immediate ArrowDown on A succeeds.
    front.cells.clock.patch({ speed: 1 });
    speedSel.focus();
    await userEvent.keyboard('{Space}');
    front.cells.status.patch({ run: 'running', run_id: 'run-A', target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(10);
    expect(speedSel.value).toBe('1');
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(11);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });
  });

  it('pins speed select on Enter-to-open across run swap, instance swap, and reconnect while allowing fresh Enter choices', async () => {
    const front = fakeFront();
    const TARGET_A_INST2 = { instance: 'inst-2', run_id: TARGET_A.run_id };
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.clock.patch({ speed: 1 });
    const part = await mount('vsil-time-controls', front, { speeds: '0.5 1 5 max' });
    const speedSel = part.querySelector('select')!;

    // 1. Enter opens native popup on Run A -> switch to Run B -> ArrowDown + Enter sends 0 setSpeed calls.
    speedSel.focus();
    await userEvent.keyboard('{Enter}');
    front.cells.status.patch({ run: 'running', run_id: TARGET_B.run_id, target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(0);
    expect(speedSel.value).toBe('1');

    // 2. Fresh Enter -> ArrowDown -> Enter on Run B sends 1 setSpeed call to Run B.
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });

    // 3. Enter opens popup on Run A (inst-1) -> same run_id new instance (inst-2) -> ArrowDown + Enter sends 0 calls.
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{Enter}');
    front.cells.status.patch({
      run: 'running',
      run_id: TARGET_A_INST2.run_id,
      target: TARGET_A_INST2,
    });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);

    // 4. Enter opens popup -> reconnect (link transition) -> ArrowDown + Enter sends 0 calls.
    await userEvent.keyboard('{Enter}');
    front.cells.status.patch({ link: 'connecting' });
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A_INST2.run_id,
      target: TARGET_A_INST2,
    });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);

    // 5. Adjacent path: Enter -> Escape -> run swap -> Enter -> ArrowDown -> Enter succeeds on new run.
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Escape}');
    front.cells.status.patch({ run: 'running', run_id: TARGET_B.run_id, target: TARGET_B });
    front.cells.clock.patch({ speed: 1 });
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(2);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_B });
  });

  for (const tag of ['vsil-run-controls', 'vsil-time-controls'] as const) {
    const variants =
      tag === 'vsil-time-controls'
        ? (['plain', 'open-icon', 'closed-icon', 'editable', 'rebind', 'move'] as const)
        : (['plain', 'open-icon', 'closed-icon', 'editable'] as const);
    for (const variant of variants) {
      it(`pins associated <label> press on <${tag}> (${variant}) across Run A -> Run B swap and recovers on next click`, async () => {
        const front = fakeFront();
        front.cells.status.patch({
          link: 'online',
          run: 'running',
          run_id: TARGET_A.run_id,
          target: TARGET_A,
        });
        front.cells.controls.patch({ stop: ok(), pause: ok() });

        const wrapLabel =
          tag === 'vsil-time-controls' &&
          (variant === 'rebind' || variant === 'move' || variant === 'editable');
        const label = document.createElement('label');
        const part = document.createElement(tag);
        part.client = front;
        if ('draft' in part) part.draft = scope(front).draft;
        else part.speedPreference = scope(front).speedPreference;

        const selector = tag === 'vsil-run-controls' ? 'button[data-action="stop"]' : 'button';
        const getBtn = () => part.querySelector<HTMLButtonElement>(selector)!;

        if (wrapLabel) {
          label.append('Action ', part);
          document.body.append(label);
        } else {
          document.body.append(part);
        }
        await settle();

        if (!wrapLabel) {
          const btn = getBtn();
          btn.id = `ext-label-${tag}-${variant}`;
          label.htmlFor = btn.id;
          label.textContent = 'Action';
          document.body.prepend(label);
        }
        expect(label.control).toBe(getBtn());

        if (variant === 'open-icon' || variant === 'closed-icon') {
          const icon = document.createElement('span');
          label.prepend(icon);
          icon.attachShadow({ mode: variant === 'open-icon' ? 'open' : 'closed' }).innerHTML =
            '<span>Sim</span>';
        } else if (variant === 'editable') {
          const editable = document.createElement('span');
          editable.contentEditable = 'true';
          editable.textContent = 'Sim';
          label.prepend(editable);
        }

        const spy = tag === 'vsil-run-controls' ? front.spies.stop : front.spies.pause;
        const box = label.getBoundingClientRect();
        const coords = { x: box.left + 5, y: box.top + box.height / 2 };

        await userEvent.pointer([{ coords, keys: '[MouseLeft>]' }]);
        if (variant === 'rebind') {
          part.setAttribute('label-pause', 'Halt');
          await settle();
        } else if (variant === 'move') {
          label.append(part);
          await settle();
        }
        front.cells.status.patch({
          run: 'running',
          run_id: TARGET_B.run_id,
          target: TARGET_B,
        });
        await userEvent.pointer([{ coords, keys: '[/MouseLeft]' }]);
        await settle();

        // Stale press started on Run A MUST NOT fire on Run B (0 requests).
        expect(spy).not.toHaveBeenCalled();

        // Next fresh pointer click succeeds on Run B (1 request).
        await userEvent.click(getBtn());
        await settle();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenLastCalledWith({ target: TARGET_B });

        // Standalone assistive/programmatic click also remains functional on Run B.
        getBtn().click();
        await settle();
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy).toHaveBeenLastCalledWith({ target: TARGET_B });

        label.remove();
        part.remove();
        await settle();
      });
    }
  }

  it('pins a press starting on a link even when Chromium forwards the click from adjacent label text', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.controls.patch({ stop: ok() });
    const part = await mount('vsil-run-controls', front);
    const stop = button(part, 'Stop');
    stop.id = 'stop-run';
    const label = document.createElement('label');
    label.htmlFor = stop.id;
    const link = document.createElement('a');
    link.href = '#help';
    link.textContent = 'Help';
    label.append(link, 'Stop');
    document.body.prepend(label);
    const box = link.getBoundingClientRect();
    const down = { x: Math.floor(box.right) - 1, y: box.top + box.height / 2 };
    const up = { x: Math.ceil(box.right) + 1, y: down.y };
    const forwarded = vi.fn();
    stop.addEventListener('click', forwarded);

    await userEvent.pointer([{ coords: down, keys: '[MouseLeft>]' }]);
    front.cells.status.patch({ run_id: TARGET_B.run_id, target: TARGET_B });
    await userEvent.pointer([{ coords: up, keys: '[/MouseLeft]' }]);
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).not.toHaveBeenCalled();

    await userEvent.pointer([
      { coords: down, keys: '[MouseLeft>]' },
      { coords: up, keys: '[/MouseLeft]' },
    ]);
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).toHaveBeenCalledWith({ target: TARGET_B });

    // No forwarded click on the link itself. A standalone click is independent
    // even before timers advance, including when only the instance changed.
    vi.useFakeTimers();
    try {
      const next = { ...TARGET_B, instance: 'inst-2' };
      await userEvent.pointer([{ coords: down, keys: '[MouseLeft>]' }]);
      front.cells.status.patch({ target: next });
      link.addEventListener('click', () => label.remove(), { once: true });
      await userEvent.pointer([{ coords: down, keys: '[/MouseLeft]' }]);
      expect(label.isConnected).toBe(false);
      expect(front.spies.stop).toHaveBeenCalledTimes(1);
      stop.click();
      expect(front.spies.stop).toHaveBeenCalledTimes(2);
      expect(front.spies.stop).toHaveBeenLastCalledWith({ target: next });
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes a forwarded pointer click and key repeat from standalone activation', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.controls.patch({ stop: ok() });
    const stop = button(await mount('vsil-run-controls', front), 'Stop');
    stop.id = 'action';
    const label = document.createElement('label');
    label.htmlFor = stop.id;
    const link = document.createElement('a');
    link.href = '#help';
    link.addEventListener('click', (e) => e.preventDefault());
    label.append(link);
    document.body.append(label);
    const pointer = (element: HTMLElement, type: string) =>
      element.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 42,
          pointerType: 'mouse',
          detail: type === 'click' ? 1 : 0,
          cancelable: true,
        }),
      );

    pointer(link, 'pointerdown');
    front.cells.status.patch({ run_id: TARGET_B.run_id, target: TARGET_B });
    pointer(label, 'pointerup');
    pointer(label, 'click');
    expect(front.spies.stop).not.toHaveBeenCalled();

    stop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    stop.click();
    expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_B });
    stop.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    pointer(link, 'pointerdown');
    front.cells.status.patch({ run_id: TARGET_A.run_id, target: TARGET_A });
    pointer(link, 'pointerup');
    pointer(link, 'click');
    stop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
    stop.click();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    stop.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    await userEvent.click(stop);
    expect(front.spies.stop).toHaveBeenCalledTimes(2);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_A });
  });

  it('keeps the original label press when pointerdown rebinds the button before mousedown', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.controls.patch({ pause: ok() });
    const first = button(await mount('vsil-time-controls', front), 'Pause');
    const next = button(await mount('vsil-time-controls', front), 'Pause');
    first.id = 'first-pause';
    next.id = 'next-pause';
    const label = document.createElement('label');
    label.textContent = 'Pause';
    label.htmlFor = first.id;
    document.body.prepend(label);
    label.addEventListener(
      'pointerdown',
      () => {
        front.cells.status.patch({ target: TARGET_A_OTHER_INST });
        label.htmlFor = next.id;
      },
      { once: true },
    );
    const box = label.getBoundingClientRect();
    const coords = { x: box.left + 5, y: box.top + box.height / 2 };
    await userEvent.pointer([{ coords, keys: '[MouseLeft]' }]);
    expect(label.control).toBe(next);
    expect(front.spies.pause).not.toHaveBeenCalled();
    await userEvent.pointer([{ coords, keys: '[MouseLeft]' }]);
    expect(front.spies.pause).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A_OTHER_INST });
  });

  it.each(['open', 'closed'] as const)(
    'observes Space before host shortcuts in nested shadow trees (outer root %s)',
    async (mode) => {
      const front = fakeFront();
      front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
      front.cells.controls.patch({ stop: ok() });
      const outer = document.createElement('div');
      const inner = document.createElement('div');
      outer.attachShadow({ mode }).append(inner);
      const run = document.createElement('vsil-run-controls');
      run.client = front;
      run.draft = scope(front).draft;
      inner.attachShadow({ mode: 'open' }).append(run);
      document.body.append(outer);
      await settle();
      const stop = button(run, 'Stop');
      const key = (type: string) => {
        inner.addEventListener(type, (event) => event.stopPropagation(), {
          capture: true,
          once: true,
        });
        stop.dispatchEvent(new KeyboardEvent(type, { key: ' ', bubbles: true, composed: true }));
      };
      key('keydown');
      front.cells.status.patch({ target: TARGET_A_OTHER_INST });
      key('keyup');
      stop.click(); // Native Space default action has no mouse detail.
      expect(front.spies.stop).not.toHaveBeenCalled();
      stop.click();
      expect(front.spies.stop).toHaveBeenCalledExactlyOnceWith({ target: TARGET_A_OTHER_INST });
    },
  );

  it('pins associated <label> press inside a closed ShadowRoot for Stop and Pause across run swaps', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.controls.patch({ stop: ok(), pause: ok() });

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'closed' });
    const run = document.createElement('vsil-run-controls');
    run.client = front;
    run.draft = scope(front).draft;
    const stopLabel = document.createElement('label');
    stopLabel.textContent = 'Stop Run';
    shadow.append(stopLabel, run);
    document.body.append(host);
    await settle();

    const stopBtn = run.querySelector<HTMLButtonElement>('button[data-action="stop"]')!;
    stopBtn.id = 'closed-shadow-stop';
    stopLabel.htmlFor = stopBtn.id;
    expect(stopLabel.control).toBe(stopBtn);

    const box = stopLabel.getBoundingClientRect();
    const coords = { x: box.left + 5, y: box.top + box.height / 2 };
    await userEvent.pointer([{ coords, keys: '[MouseLeft>]' }]);
    front.cells.status.patch({ run: 'running', run_id: TARGET_B.run_id, target: TARGET_B });
    await userEvent.pointer([{ coords, keys: '[/MouseLeft]' }]);
    await settle();
    expect(front.spies.stop).not.toHaveBeenCalled();

    // Fresh click on Stop inside closed ShadowRoot succeeds on Run B.
    stopBtn.click();
    await settle();
    expect(front.spies.stop).toHaveBeenCalledTimes(1);
    expect(front.spies.stop).toHaveBeenLastCalledWith({ target: TARGET_B });

    host.remove();
    await settle();
  });

  it('enforces strict JS startPaused boolean, recovers from start-paused="false" attribute to JS true, and avoids coercing invalid intent on Reset (U09)', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.controls.patch({ start: ok(), stop: ok() });

    const run = document.createElement('vsil-run-controls');
    // Pre-mount: start-paused="false" is present on the element; JS startPaused = true must overwrite it to "".
    run.setAttribute('start-paused', 'false');
    expect(run.getAttribute('start-paused')).toBe('false');
    expect(run.startPaused).toBe(false);
    run.startPaused = true;
    expect(run.getAttribute('start-paused')).toBe('');
    expect(run.startPaused).toBe(true);

    // Mount with start-paused="false" so initial draft state starts disabled.
    run.setAttribute('start-paused', 'false');
    expect(run.getAttribute('start-paused')).toBe('false');
    run.client = front;
    const draft = scope(front).draft;
    run.draft = draft;
    document.body.append(run);
    await settle();

    // HTML attribute "false" starts disabled, and JS startPaused = true cleanly activates it.
    expect(run.startPaused).toBe(false);
    expect(draft.get().selection.start_paused).toBe(false);
    run.startPaused = true;
    await settle();
    expect(run.startPaused).toBe(true);
    expect(run.getAttribute('start-paused')).toBe('');
    expect(draft.get().selection.start_paused).toBe(true);

    // Connected post-mount with start-paused="false" still present on the element (retained while intent locks the option on):
    // JS startPaused = true must still overwrite "false" -> "" and update draft.selection.start_paused to true.
    run.intent = { start_paused: true };
    await settle();
    run.setAttribute('start-paused', 'false');
    expect(run.isConnected).toBe(true);
    expect(run.getAttribute('start-paused')).toBe('false');
    expect(run.startPaused).toBe(false);
    expect(draft.get().selection.start_paused).toBe(false);
    run.startPaused = true;
    await settle();
    expect(run.getAttribute('start-paused')).toBe('');
    expect(run.startPaused).toBe(true);
    expect(draft.get().selection.start_paused).toBe(true);
    run.intent = null;
    await settle();

    // JS property rejects non-boolean values without mutating attribute or draft.
    for (const bad of ['false', 'true', null, 0, 1, [], {}]) {
      expect(() => {
        run.startPaused = bad as unknown as boolean;
      }).toThrowError(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    }
    expect(run.startPaused).toBe(true);
    expect(draft.get().selection.start_paused).toBe(true);

    // Invalid intent.start_paused blocks Start preview AND is passed raw to draft.resetRun without coercing to false.
    run.intent = { start_paused: 'false' as unknown as boolean };
    await settle();
    const startBtn = run.querySelector<HTMLButtonElement>('button[data-action="start"]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('invalid-argument');

    const resetBtn = run.querySelector<HTMLButtonElement>('button[data-action="reset"]')!;
    expect(resetBtn.hidden).toBe(false);
    resetBtn.click();
    await settle();
    expect(described(resetBtn).textContent).toContain('start_paused must be a boolean');
    expect(front.spies.check).not.toHaveBeenCalled();
    expect(front.spies.stop).not.toHaveBeenCalled();
    expect(front.spies.start).not.toHaveBeenCalled();

    run.remove();
    await settle();
  });

  it('hides stale status time without a clock update, disables Step/Until inputs only while rejected, and deduplicates identical reasons', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
    });
    front.cells.clock.patch({ sim_ms: 1785, pacing: 'late' });
    const statusEl = await mount('vsil-status', front);
    const runEl = await mount('vsil-run-controls', front);
    const timeEl = await mount('vsil-time-controls', front);

    const [stepInput, untilInput] = [...timeEl.querySelectorAll('input')];
    expect(statusEl.querySelector('.vsil-time')?.textContent).toContain('1785 ms');
    expect(stepInput!.disabled).toBe(false);
    expect(untilInput!.disabled).toBe(false);

    // Offline keeps Step/Until editable and status time visible.
    front.cells.status.patch({ link: 'offline' });
    expect(statusEl.querySelector('.vsil-time')?.textContent).toContain('1785 ms');
    expect(stepInput!.disabled).toBe(false);
    expect(untilInput!.disabled).toBe(false);

    // Rejected: status hides time even with no clock update; Step/Until inputs disable; duplicate reasons collapse.
    const rejected = refused('rejected', 'the server refused the token');
    front.cells.status.patch({
      link: 'rejected',
      problem: rejected.reason,
    });
    front.cells.controls.patch({
      start: rejected,
      stop: rejected,
      force_stop: rejected,
      pause: rejected,
      resume: rejected,
      step: { ...rejected, min_ms: 1, max_ms: 1000 },
      run_until: rejected,
      speed: { ...rejected, min: 0.1, max: 100, fastest: true },
    });

    expect(statusEl.querySelector('.vsil-time')?.textContent).toBe('');
    expect(statusEl.dataset['pacing']).toBeUndefined();
    expect(stepInput!.disabled).toBe(true);
    expect(untilInput!.disabled).toBe(true);
    expect(stepInput!.value).toBe('10');
    expect(untilInput!.value).toBe('1000');

    const visibleRunReasons = [...runEl.querySelectorAll<HTMLElement>('.vsil-why')].filter(
      (el) => el.closest('[hidden]') === null && el.textContent !== '',
    );
    expect(visibleRunReasons).toHaveLength(1);
    expect(described(button(runEl, 'Start'))).toBe(described(button(runEl, 'Stop')));
    expect(described(button(runEl, 'Stop')).textContent).toBe('the server refused the token');
    expect(button(runEl, 'Reset').disabled).toBe(true);

    const visibleTimeReasons = [...timeEl.querySelectorAll<HTMLElement>('.vsil-why')].filter(
      (el) => !el.hidden && el.textContent !== '',
    );
    expect(visibleTimeReasons).toHaveLength(1);
    const shared = described(button(timeEl, 'Pause'));
    expect(described(button(timeEl, 'Resume'))).toBe(shared);
    expect(described(button(timeEl, 'Step'))).toBe(shared);
    expect(described(button(timeEl, 'Run until'))).toBe(shared);
    expect(described(timeEl.querySelector('select')!)).toBe(shared);
    expect(shared.textContent).toBe('the server refused the token');
  });
});
