import { deferred, settle } from '../testing/elements-harness';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import { buildProtocolExample } from '../testing/protocol-fixtures';
import {
  RUNNING_STATE,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from '../testing/variables-harness';
import { userEvent } from 'vitest/browser';
import { ActionError, createFront } from '../index';
import type { QueuedWrite, ValueCondition, VariableInfo, WriteResult } from '../index';
import { fakeFront, viewOf } from './fake-front';
import type { FakeFront } from './fake-front';
import { setReasonText } from './index';
import type { WriteOutcome, WriteQueuedInfo } from './index';

function infoOf(fields: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name: 'v',
    type: 'real',
    role: 'input',
    writable: true,
    builtin: false,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...fields,
  };
}

async function mount<
  K extends
    | 'vsil-value'
    | 'vsil-meter'
    | 'vsil-slider'
    | 'vsil-number'
    | 'vsil-select'
    | 'vsil-switch'
    | 'vsil-write',
>(tag: K, front: FakeFront, attributes: Record<string, string>): Promise<HTMLElementTagNameMap[K]> {
  const part = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  part.client = front;
  document.body.append(part);
  await settle();
  return part;
}

const noteEl = (part: HTMLElement) => part.querySelector<HTMLElement>('.vsil-note')!;
const note = (part: HTMLElement) => noteEl(part).textContent;

afterEach(() => {
  document.body.replaceChildren();
  setReasonText(null);
});

describe('data-availability', () => {
  it('is on every part, follows the variable, and does not disable anything', async () => {
    const front = fakeFront();
    const parts = [
      await mount('vsil-value', front, { variable: 'E.e.a' }),
      await mount('vsil-slider', front, { variable: 'E.e.a' }),
      await mount('vsil-number', front, { variable: 'E.e.a' }),
      await mount('vsil-select', front, { variable: 'E.e.a' }),
      await mount('vsil-switch', front, { variable: 'E.e.a' }),
      await mount('vsil-write', front, { variable: 'E.e.a', value: '1' }),
    ];
    const cell = front.variableMap.get('E.e.a')!.cell;
    expect(parts.map((p) => p.dataset['availability'])).toEqual([
      'active',
      'active',
      'active',
      'active',
      'active',
      'active',
    ]);
    cell.set(
      viewOf({
        availability: 'inactive',
        min: 0,
        max: 10,
        value: 5,
        info: infoOf({ enum: [{ name: 'FIVE', value: 5 }] }),
      }),
    );
    expect(parts.map((p) => p.dataset['availability'])).toEqual([
      'inactive',
      'inactive',
      'inactive',
      'inactive',
      'inactive',
      'inactive',
    ]);
    expect(parts.map((p) => p.dataset['canWrite'])).toEqual([
      'true',
      'true',
      'true',
      'true',
      'true',
      'true',
    ]);
    expect(parts[1]!.querySelector('input')!.disabled).toBe(false);
    expect(parts[2]!.querySelector('input')!.disabled).toBe(false);
    expect(parts[3]!.querySelector('select')!.disabled).toBe(false);
    expect(parts[5]!.querySelector('button')!.getAttribute('aria-disabled')).toBe('false');
    expect(parts.some((p) => p.hasAttribute('aria-disabled'))).toBe(false);
    cell.set(viewOf({ availability: 'unknown', min: 0, max: 10, value: 5 }));
    expect(parts.map((p) => p.dataset['availability'])).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
  });
});

describe('period-ms attribute', () => {
  it('forwards valid period-ms to variable.subscribe and re-subscribes when changed', async () => {
    const front = fakeFront();
    const part = await mount('vsil-value', front, { variable: 'E.e.speed', 'period-ms': '50' });
    const variable = front.variableMap.get('E.e.speed')!;
    expect(variable.subscribeOptions).toEqual([{ periodMs: 50 }]);

    part.periodMs = 200;
    await settle();
    expect(variable.subscribeOptions).toEqual([{ periodMs: 50 }, { periodMs: 200 }]);

    part.periodMs = null;
    await settle();
    expect(variable.subscribeOptions).toEqual([{ periodMs: 50 }, { periodMs: 200 }, undefined]);
  });

  it('surfaces invalid-argument via data-error and alert for out-of-range or non-numeric period-ms', async () => {
    for (const bad of ['10', '60001', 'abc', 'Infinity']) {
      const front = fakeFront();
      const part = await mount('vsil-value', front, { variable: 'E.e.speed', 'period-ms': bad });
      expect(part.dataset['error']).toBe('invalid-argument');
      expect(part.querySelector('[role=alert]')?.textContent).toContain('period-ms');
      expect(front.variableMap.has('E.e.speed')).toBe(false);
    }
  });
});

describe('<vsil-value>', () => {
  it('shows the text and the unit, and the stale mark in data-stale', async () => {
    const front = fakeFront();
    const part = await mount('vsil-value', front, { variable: 'Dash.d.speed' });
    const cell = front.variableMap.get('Dash.d.speed')!.cell;
    expect(noteEl(part).hidden).toBe(true); // empty note stays hidden to avoid layout jitter
    cell.set(viewOf({ value: 42, text: '42', unit: 'km/h', stale: true, note: 'Paused.' }));
    expect(part.querySelector('output')!.textContent).toBe('42 km/h');
    expect(part.dataset['stale']).toBe('true');
    expect(note(part)).toBe('Paused.');
    expect(noteEl(part).hidden).toBe(false);
    part.toggleAttribute('no-unit', true);
    await settle();
    expect(part.querySelector('output')!.textContent).toBe('42');
    cell.set(viewOf({ value: 42, text: '42', unit: 'km/h', stale: false, note: null }));
    expect(note(part)).toBe('');
    expect(noteEl(part).hidden).toBe(true);
  });

  it('shows a bool as the on and off text and in data-on', async () => {
    const front = fakeFront();
    const part = await mount('vsil-value', front, { variable: 'E.e.lost', on: 'LOST', off: 'ok' });
    const cell = front.variableMap.get('E.e.lost')!.cell;
    cell.set(viewOf({ value: true }));
    expect(part.querySelector('output')!.textContent).toBe('LOST');
    expect(part.dataset['on']).toBe('true');
    cell.set(viewOf({ value: false }));
    expect(part.querySelector('output')!.textContent).toBe('ok');
    expect(part.dataset['on']).toBe('false');
  });

  it('says what is missing when the variable attribute is not there', async () => {
    const part = await mount('vsil-value', fakeFront(), {});
    expect(part.querySelector('[role=alert]')?.textContent).toContain('variable="ECU.variable"');
  });

  it('sets data-condition, routes non-live notes through setReasonText, preserves ended visibility, and re-renders reactively', async () => {
    const front = fakeFront();
    const part = await mount('vsil-value', front, { variable: 'Dash.d.speed' });
    const cell = front.variableMap.get('Dash.d.speed')!.cell;
    const reading = { value: 42, sampleMs: 10, simMs: 10, paused: false };

    expect(part.dataset['condition']).toBe('live');
    expect(note(part)).toBe('');
    expect(noteEl(part).hidden).toBe(true);

    const cases: {
      condition: ValueCondition;
      expectedKind: string;
      expectedCode: string;
      expectedEnglish: string;
    }[] = [
      {
        condition: { kind: 'paused', reading: { ...reading, paused: true } },
        expectedKind: 'paused',
        expectedCode: 'paused',
        expectedEnglish: 'the value at the paused time',
      },
      {
        condition: { kind: 'waiting' },
        expectedKind: 'waiting',
        expectedCode: 'waiting',
        expectedEnglish: 'no value has arrived yet',
      },
      {
        condition: { kind: 'missing' },
        expectedKind: 'missing',
        expectedCode: 'missing',
        expectedEnglish:
          'this variable is not in the current run: check the names (ECU and variable)',
      },
      {
        condition: { kind: 'ended', reading },
        expectedKind: 'ended',
        expectedCode: 'ended',
        expectedEnglish: 'the last value of the run that has ended',
      },
      {
        condition: { kind: 'unavailable', status: 'off' },
        expectedKind: 'unavailable',
        expectedCode: 'unavailable',
        expectedEnglish:
          'the variables are not available now (no run, or the run has no Control Server)',
      },
      {
        condition: { kind: 'stale', reading, why: 'connection' },
        expectedKind: 'stale',
        expectedCode: 'stale-connection',
        expectedEnglish: 'the connection to the GUI server is down: the value may be out of date',
      },
      {
        condition: { kind: 'stale', reading, why: 'reconnecting' },
        expectedKind: 'stale',
        expectedCode: 'stale-reconnecting',
        expectedEnglish:
          'the server is connecting to the launcher again: the value may be out of date',
      },
      {
        condition: { kind: 'stale', reading, why: 'peer' },
        expectedKind: 'stale',
        expectedCode: 'stale-peer',
        expectedEnglish:
          'the ECU is not connected to the Control Server: the value may be out of date',
      },
      {
        condition: { kind: 'stale', reading, why: 'reading' },
        expectedKind: 'stale',
        expectedCode: 'stale-reading',
        expectedEnglish: 'reading the values keeps failing: the value may be out of date',
      },
    ];

    for (const c of cases) {
      cell.set(viewOf({ value: 42, text: '42', condition: c.condition, note: c.expectedEnglish }));
      expect(part.dataset['condition']).toBe(c.expectedKind);
      expect(note(part)).toBe(c.expectedEnglish);
      expect(noteEl(part).hidden).toBe(false);

      // Reactive setReasonText updates immediately after mount with the stable reason code.
      setReasonText((reason) => `ja:${reason.code}`);
      expect(note(part)).toBe(`ja:${c.expectedCode}`);
      expect(noteEl(part).hidden).toBe(false);

      setReasonText(null);
      expect(note(part)).toBe(c.expectedEnglish);
      expect(noteEl(part).hidden).toBe(false);
    }

    // Synthetic note override in test fixture is still routed through setReasonText.
    cell.set(viewOf({ value: 42, text: '42', note: 'Synthetic paused note' }));
    expect(note(part)).toBe('Synthetic paused note');
    setReasonText((r) => `wrapped:${r.code}:${r.message}`);
    expect(note(part)).toBe('wrapped:live:Synthetic paused note');

    part.remove();
    expect(part.dataset['condition']).toBeUndefined();
  });
});

describe('<vsil-slider>', () => {
  it('is named by the label of the page alone, and the value and the note are not in the name', async () => {
    const front = fakeFront();
    const label = document.createElement('label');
    label.append('Throttle ');
    document.body.append(label);
    const part = document.createElement('vsil-slider');
    part.setAttribute('variable', 'Engine.e.throttle');
    part.client = front;
    label.append(part);
    await settle();
    front.variableMap.get('Engine.e.throttle')!.cell.set(
      viewOf({
        value: 30,
        text: '30',
        unit: '%',
        min: 0,
        max: 100,
        step: 5,
        can_write: false,
        why: { code: 'x', message: 'Not now.' },
      }),
    );
    await expect.element(part.querySelector('input')!).toHaveAccessibleName('Throttle');
    await expect.element(part.querySelector('input')!).toHaveAccessibleDescription('Not now.');
    // the value with its unit reaches a screen reader through the knob itself (the output is hidden from it)
    expect(part.querySelector('input')!.getAttribute('aria-valuetext')).toBe('30 %');
  });

  it('takes range and value from the variable and writes the number when the knob is released', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 30, text: '30', unit: '%', min: 0, max: 100, step: 5 }));
    const input = part.querySelector('input')!;
    expect([input.min, input.max, input.step, input.value]).toEqual(['0', '100', '5', '30']);
    input.value = '60';
    input.dispatchEvent(new Event('input'));
    variable.cell.set(viewOf({ value: 35, text: '35', unit: '%', min: 0, max: 100, step: 5 }));
    expect(input.value).toBe('60'); // the knob in hand does not jump
    input.dispatchEvent(new Event('change'));
    expect(variable.enqueue).toHaveBeenCalledWith(60);
  });

  it('lets go of a knob that was held when the variable becomes unwritable', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const cell = front.variableMap.get('Engine.e.throttle')!.cell;
    const range = { min: 0, max: 100, step: 1 };
    cell.set(viewOf({ value: 30, text: '30', ...range }));
    const input = part.querySelector('input')!;
    input.value = '60';
    input.dispatchEvent(new Event('input'));
    cell.set(viewOf({ value: 30, text: '30', can_write: false, ...range })); // the run ended under the hand
    cell.set(viewOf({ value: 10, text: '10', ...range }));
    expect(input.value).toBe('10');
  });

  it('is disabled with the reason when it cannot write, hides quiet/empty notes, and shows failures', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const cell = front.variableMap.get('Engine.e.throttle')!.cell;
    const range = { min: 0, max: 100 };
    cell.set(
      viewOf({ ...range, can_write: false, why: { code: 'ended', message: 'The run has ended.' } }),
    );
    const input = part.querySelector('input')!;
    expect(input.disabled).toBe(true);
    expect(note(part)).toBe('The run has ended.');
    expect(noteEl(part).hidden).toBe(false);
    expect(part.dataset['reason']).toBe('ended');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)).toBe(noteEl(part));
    setReasonText(() => 'Beendet.');
    // Reactive update happens immediately without needing another cell.set().
    expect(note(part)).toBe('Beendet.');
    setReasonText(null);
    expect(note(part)).toBe('The run has ended.');
    // Reactive re-render does not clobber user draft input, drag state, write events, or subclass-owned notes.
    const num = await mount('vsil-number', front, { variable: 'Engine.e.rpm' });
    const numCell = front.variableMap.get('Engine.e.rpm')!.cell;
    numCell.set(viewOf({ value: 1000, text: '1000', min: 0, max: 5000 }));
    const numInput = num.querySelector<HTMLInputElement>('input')!;
    numInput.value = '2500';
    numInput.dispatchEvent(new Event('input'));
    const writeEvents: string[] = [];
    num.addEventListener('vsil-write-queued', () => writeEvents.push('queued'));
    num.addEventListener('vsil-write-result', () => writeEvents.push('result'));
    numCell.set(
      viewOf({
        value: 1000,
        text: '1000',
        min: 0,
        max: 5000,
        problem: { code: 'busy', message: 'Busy.' },
      }),
    );
    setReasonText((r) => (r.code === 'busy' ? 'ビジー' : null));
    expect(note(num)).toBe('ビジー');
    expect(numInput.value).toBe('2500');
    expect(writeEvents).toEqual([]);
    // Subclass-owned note (e.g. slider no-range) is preserved when setReasonText updates while can_write && !problem.
    const noRangeSlider = await mount('vsil-slider', front, { variable: 'Engine.e.norang' });
    front.variableMap.get('Engine.e.norang')!.cell.set(viewOf({ value: 1, min: null, max: null }));
    expect(note(noRangeSlider)).toBe('this variable has no range to set');
    setReasonText((r) => `ja:${r.code}`);
    expect(note(noRangeSlider)).toBe('this variable has no range to set');
    expect(noRangeSlider.dataset['reason']).toBe('no-range');
    setReasonText(null);
    // Quiet reason stays hidden visually while remaining accessible and exposing data-reason.
    cell.set(
      viewOf({
        ...range,
        can_write: false,
        why: { code: 'not-running', message: 'No run is going.' },
      }),
    );
    expect(part.dataset['reason']).toBe('not-running');
    expect(note(part)).toBe('No run is going.');
    expect(noteEl(part).hidden).toBe(true);
    await expect.element(input).toHaveAccessibleDescription('No run is going.');
    // Problem overrides quiet/writable state and becomes visible.
    cell.set(viewOf({ ...range, problem: { code: 'no-answer', message: 'Nobody answered.' } }));
    expect(note(part)).toBe('Nobody answered.');
    expect(noteEl(part).hidden).toBe(false);
    expect(part.dataset['canWrite']).toBe('true');
    expect(part.dataset['reason']).toBeUndefined();
    // Writing shows note, then idle hides the empty note cleanly.
    cell.set(viewOf({ ...range, writing: true }));
    expect(note(part)).toBe('writing…');
    expect(noteEl(part).hidden).toBe(false);
    cell.set(viewOf({ ...range, writing: false }));
    expect(note(part)).toBe('');
    expect(noteEl(part).hidden).toBe(true);
    expect(document.getElementById(input.getAttribute('aria-describedby')!)).toBe(noteEl(part));
  });

  it('keeps the knob where it was put while the write is on its way', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    const range = { min: 0, max: 100, step: 1 };
    variable.cell.set(viewOf({ value: 30, text: '30', ...range }));
    const input = part.querySelector('input')!;
    input.value = '60';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
    variable.cell.set(viewOf({ value: 30, text: '30', writing: true, ...range }));
    expect(input.value).toBe('60');
    variable.cell.set(viewOf({ value: 60, text: '60', ...range }));
    expect(input.value).toBe('60');
  });

  it('follows the variable when the real pointer takes the knob and puts it back', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    const range = { min: 0, max: 100, step: 1 };
    variable.cell.set(viewOf({ value: 50, text: '50', ...range }));
    const input = part.querySelector('input')!;
    input.style.width = '400px';
    const box = input.getBoundingClientRect();
    const knob = { x: box.left + box.width / 2, y: box.top + box.height / 2 }; // the knob of a middle value is in the middle
    await userEvent.pointer([
      { coords: knob, keys: '[MouseLeft>]' },
      { coords: { x: knob.x + 100, y: knob.y } },
    ]);
    expect(Number(input.value)).toBeGreaterThan(50);
    variable.cell.set(viewOf({ value: 40, text: '40', ...range }));
    expect(Number(input.value)).toBeGreaterThan(50); // the knob in hand does not jump
    await userEvent.pointer([{ coords: knob }, { keys: '[/MouseLeft]' }]);
    expect(input.value).toBe('50');
    expect(variable.enqueue).not.toHaveBeenCalled(); // back where it was: the browser gives no `change`
    variable.cell.set(viewOf({ value: 70, text: '70', ...range }));
    expect(input.value).toBe('70');
  });

  it('writes the value that the real pointer leaves the knob at', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 50, text: '50', min: 0, max: 100, step: 1 }));
    const input = part.querySelector('input')!;
    input.style.width = '400px';
    const box = input.getBoundingClientRect();
    const knob = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    await userEvent.pointer([
      { coords: knob, keys: '[MouseLeft>]' },
      { coords: { x: knob.x + 100, y: knob.y } },
      { keys: '[/MouseLeft]' },
    ]);
    expect(variable.enqueue).toHaveBeenCalledOnce();
    expect(variable.enqueue.mock.calls[0]![0]).toBeGreaterThan(50);
  });

  it('is not usable for a variable without a range, and says so', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.flag' });
    expect(part.querySelector('input')!.disabled).toBe(true);
    expect(part.querySelector('.vsil-note')!.textContent).toContain('no range');
    expect(noteEl(part).hidden).toBe(false);
    expect(part.dataset['reason']).toBe('no-range');
  });

  it('does not leave an unhandled rejection when the write fails and emits vsil-write-result without vsil-write-queued', async () => {
    // Vitest fails the run on an unhandled rejection.
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));
    const err = new ActionError('no-answer', 'x', 'unknown');
    variable.enqueue.mockRejectedValue(err);
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));
    const input = part.querySelector('input')!;
    input.value = '40';
    input.dispatchEvent(new Event('change'));
    await settle();
    await settle();
    expect(queued).toEqual([]);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      ok: false,
      peer: 'Engine',
      name: 'e.throttle',
      value: 40,
      error: err,
    });
    expect(results[0]!.ok === false && results[0]!.error).toBe(err);
    expect(part.dataset['writeStatus']).toBe('failed');
    // Knob snaps back to the variable's actual value once the failed enqueue settles.
    expect(input.value).toBe('10');
  });

  it('coalesces rapid slider changes while enqueue is in flight without emitting vsil-write-queued for dropped values', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));

    const enq1 = deferred<QueuedWrite>();
    const app1 = deferred<WriteResult>();
    const enq2 = deferred<QueuedWrite>();
    const app2 = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq1.promise).mockReturnValueOnce(enq2.promise);

    const log: string[] = [];
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => {
      expect(e.bubbles).toBe(true);
      expect(e.composed).toBe(true);
      queued.push(e.detail);
      log.push(`queued:${e.detail.seq}:${String(e.detail.value)}:${part.dataset['writeStatus']}`);
    });
    part.addEventListener('vsil-write-result', (e) => {
      expect(e.bubbles).toBe(true);
      expect(e.composed).toBe(true);
      results.push(e.detail);
      log.push(
        `result:${e.detail.seq ?? 'none'}:${String(e.detail.value)}:${e.detail.ok ? 'ok' : 'err'}:${part.dataset['writeStatus']}`,
      );
    });

    const input = part.querySelector('input')!;
    expect(part.dataset['writeStatus']).toBe('idle');

    // First commit enters enqueue(); subsequent commits coalesce into the single pending slot.
    for (const v of ['20', '40', '60', '80']) {
      input.value = v;
      input.dispatchEvent(new Event('change'));
    }
    expect(part.dataset['writeStatus']).toBe('sending');
    expect(variable.enqueue).toHaveBeenCalledTimes(1);
    expect(variable.enqueue).toHaveBeenCalledWith(20);
    expect(queued).toEqual([]);
    expect(results).toEqual([]);

    // First enqueue resolves -> emits vsil-write-queued(seq=1, 20) and immediately flushes coalesced 80 (never 40 or 60).
    enq1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied: () => app1.promise,
    });
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(2);
    expect(variable.enqueue).toHaveBeenNthCalledWith(2, 80);
    expect(queued).toEqual([
      { run_id: 's1', seq: 1, peer: 'Engine', name: 'e.throttle', value: 20 },
    ]);
    expect(part.dataset['writeStatus']).toBe('sending');

    // Second enqueue resolves -> emits vsil-write-queued(seq=2, 80).
    enq2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'Engine',
      name: 'e.throttle',
      value: 80,
      applied: () => app2.promise,
    });
    await settle();
    expect(queued).toEqual([
      { run_id: 's1', seq: 1, peer: 'Engine', name: 'e.throttle', value: 20 },
      { run_id: 's1', seq: 2, peer: 'Engine', name: 'e.throttle', value: 80 },
    ]);
    expect(part.dataset['writeStatus']).toBe('queued');

    // Resolve applied() for seq 1 then seq 2.
    app1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied_at_ms: 120,
      late: false,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued'); // seq 2 is still awaiting applied()

    app2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'Engine',
      name: 'e.throttle',
      value: 80,
      applied_at_ms: 140,
      late: true,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    expect(results).toEqual([
      {
        ok: true,
        run_id: 's1',
        seq: 1,
        peer: 'Engine',
        name: 'e.throttle',
        value: 20,
        applied_at_ms: 120,
        late: false,
      },
      {
        ok: true,
        run_id: 's1',
        seq: 2,
        peer: 'Engine',
        name: 'e.throttle',
        value: 80,
        applied_at_ms: 140,
        late: true,
      },
    ]);
    expect(log).toEqual([
      'queued:1:20:queued',
      'queued:2:80:queued',
      'result:1:20:ok:queued',
      'result:2:80:ok:applied',
    ]);
  });

  it('discards coalesced slider value when the in-flight enqueue fails and never emits vsil-write-queued', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));

    const enq1 = deferred<QueuedWrite>();
    variable.enqueue.mockReturnValueOnce(enq1.promise);

    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    const input = part.querySelector('input')!;
    input.value = '20';
    input.dispatchEvent(new Event('change'));
    input.value = '80';
    input.dispatchEvent(new Event('change'));

    const err = new ActionError('write-busy', 'server busy', 'refused');
    enq1.reject(err);
    await settle();

    expect(variable.enqueue).toHaveBeenCalledTimes(1);
    expect(queued).toEqual([]);
    expect(results).toEqual([
      { ok: false, peer: 'Engine', name: 'e.throttle', value: 20, error: err },
    ]);
  });

  it('emits dropped failure without vsil-write-queued if the variable becomes unwritable before flushing a coalesced slider value', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));

    const enq1 = deferred<QueuedWrite>();
    const app1 = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq1.promise);

    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    const input = part.querySelector('input')!;
    input.value = '20';
    input.dispatchEvent(new Event('change'));
    input.value = '80';
    input.dispatchEvent(new Event('change'));

    variable.cell.set(
      viewOf({
        value: 10,
        text: '10',
        min: 0,
        max: 100,
        step: 1,
        can_write: false,
        why: { code: 'ended', message: 'The run has ended.' },
      }),
    );

    enq1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied: () => app1.promise,
    });
    await settle();

    expect(variable.enqueue).toHaveBeenCalledTimes(1);
    expect(queued).toEqual([
      { run_id: 's1', seq: 1, peer: 'Engine', name: 'e.throttle', value: 20 },
    ]);
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    if (!results[0]!.ok) {
      expect(results[0]!.value).toBe(80);
      expect(results[0]!.seq).toBeUndefined();
      expect(results[0]!.error).toBeInstanceOf(ActionError);
      expect(results[0]!.error.code).toBe('ended');
    }

    app1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied_at_ms: 50,
      late: false,
    });
    await settle();
    expect(results).toHaveLength(2);
    expect(results[1]!.ok).toBe(true);
    // Latest write (dropped coalesced 80) stays reflected in data-write-status even after older seq 1 applies.
    expect(part.dataset['writeStatus']).toBe('failed');
  });

  it('keeps the slider knob at the queued value while stage 3+4 is pending and preserves latest status on out-of-order settlement', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));

    const enq1 = deferred<QueuedWrite>();
    const app1 = deferred<WriteResult>();
    const enq2 = deferred<QueuedWrite>();
    const app2 = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq1.promise).mockReturnValueOnce(enq2.promise);

    const input = part.querySelector('input')!;
    input.value = '20';
    input.dispatchEvent(new Event('change'));
    input.value = '80';
    input.dispatchEvent(new Event('change'));

    enq1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied: () => app1.promise,
    });
    await settle();
    enq2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'Engine',
      name: 'e.throttle',
      value: 80,
      applied: () => app2.promise,
    });
    await settle();

    // Even when Front does not set v.writing=true, knob holds at 80 while queued.
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(input.value).toBe('80');

    // Newer seq 2 applies first, then older seq 1 fails -> data-write-status stays 'applied'.
    app2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'Engine',
      name: 'e.throttle',
      value: 80,
      applied_at_ms: 140,
      late: false,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');

    app1.reject(new ActionError('late', 'too late', 'refused'));
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    // Once all queued writes settle, knob resyncs to v.value.
    expect(input.value).toBe('10');
  });

  it('invalidates old slider binding immediately on re-entrant or same-tick rebind so no stale events or old-variable sends occur', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const v1 = front.variableMap.get('Engine.e.throttle')!;
    v1.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));

    // 1. Re-entrant rebind inside vsil-write-queued listener with coalesced pending value.
    const enq1 = deferred<QueuedWrite>();
    const app1 = deferred<WriteResult>();
    v1.enqueue.mockReturnValueOnce(enq1.promise);
    const leaked: Event[] = [];
    document.body.addEventListener('vsil-write-result', (e) => leaked.push(e));
    part.addEventListener(
      'vsil-write-queued',
      () => {
        part.variable = 'Engine.e.other';
      },
      { once: true },
    );

    const input = part.querySelector('input')!;
    input.value = '20';
    input.dispatchEvent(new Event('change'));
    input.value = '80';
    input.dispatchEvent(new Event('change'));

    enq1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied: () => app1.promise,
    });
    await settle();
    app1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 20,
      applied_at_ms: 50,
      late: false,
    });
    await settle();

    expect(v1.enqueue).toHaveBeenCalledTimes(1); // coalesced 80 was NOT sent to old variable
    expect(leaked).toEqual([]);
    expect(part.dataset['writeStatus']).toBe('idle');

    // 2. Same-tick enqueue resolution followed synchronously by variable rebind.
    const v2 = front.variableMap.get('Engine.e.other')!;
    v2.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));
    const enq2 = deferred<QueuedWrite>();
    v2.enqueue.mockReturnValueOnce(enq2.promise);
    const queuedAfter: Event[] = [];
    document.body.addEventListener('vsil-write-queued', (e) => queuedAfter.push(e));

    const input2 = part.querySelector('input')!;
    input2.value = '30';
    input2.dispatchEvent(new Event('change'));
    input2.value = '90';
    input2.dispatchEvent(new Event('change'));
    enq2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'Engine',
      name: 'e.other',
      value: 30,
      applied: async () => {
        throw new Error('must not be awaited');
      },
    });
    part.variable = 'Engine.e.third';
    // Synchronous change on old input right after variable change must also be ignored.
    input2.value = '95';
    input2.dispatchEvent(new Event('change'));
    await settle();

    expect(v2.enqueue).toHaveBeenCalledTimes(1);
    expect(queuedAfter).toEqual([]);
    expect(leaked).toEqual([]);
    expect(part.dataset['writeStatus']).toBe('idle');
  });

  it('emits zero events for locally disabled slider changes or after disconnect', async () => {
    const front = fakeFront();
    const part = await mount('vsil-slider', front, { variable: 'Engine.e.throttle' });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    const events: Event[] = [];
    document.body.addEventListener('vsil-write-queued', (e) => events.push(e));
    document.body.addEventListener('vsil-write-result', (e) => events.push(e));

    // Locally disabled (no range): no enqueue, no events.
    const input = part.querySelector('input')!;
    input.dispatchEvent(new Event('change'));
    await settle();
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    // Disconnect while enqueue() is in flight with a coalesced value: zero events leaked.
    variable.cell.set(viewOf({ value: 10, text: '10', min: 0, max: 100, step: 1 }));
    const enq = deferred<QueuedWrite>();
    variable.enqueue.mockReturnValueOnce(enq.promise);
    input.value = '30';
    input.dispatchEvent(new Event('change'));
    input.value = '70';
    input.dispatchEvent(new Event('change'));
    part.remove();
    expect(part.dataset['writeStatus']).toBeUndefined();
    enq.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 30,
      applied: async () => {
        throw new Error('must not be awaited after disconnect');
      },
    });
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('supports min, max, and step attributes including attribute-only range, step="any", invalid fallbacks, and coalescing', async () => {
    const front = fakeFront();
    // Attribute-only range when v.min/v.max are null
    const part = await mount('vsil-slider', front, {
      variable: 'Engine.e.throttle',
      min: '0',
      max: '50',
      step: '0.5',
    });
    const variable = front.variableMap.get('Engine.e.throttle')!;
    variable.cell.set(viewOf({ value: 25, text: '25', min: null, max: null, step: null }));
    const input = part.querySelector('input')!;
    expect(input.disabled).toBe(false);
    expect([input.min, input.max, input.step, input.value]).toEqual(['0', '50', '0.5', '25']);

    // Coalesced pending flush works when range comes only from attributes
    const enq1 = deferred<QueuedWrite>();
    const enq2 = deferred<QueuedWrite>();
    variable.enqueue.mockReturnValueOnce(enq1.promise).mockReturnValueOnce(enq2.promise);
    input.value = '10';
    input.dispatchEvent(new Event('change'));
    input.value = '40';
    input.dispatchEvent(new Event('change'));
    enq1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'Engine',
      name: 'e.throttle',
      value: 10,
      applied: async () => ({
        run_id: 's1',
        seq: 1,
        peer: 'Engine',
        name: 'e.throttle',
        value: 10,
        applied_at_ms: 10,
        late: false,
      }),
    });
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(2);
    expect(variable.enqueue).toHaveBeenNthCalledWith(2, 40);

    // step="any" overrides numeric v.step
    part.step = 'any';
    await settle();
    variable.cell.set(viewOf({ value: 25, text: '25', min: 0, max: 100, step: 5 }));
    expect(part.querySelector('input')!.step).toBe('any');

    // Invalid min/max/step attributes fall back cleanly to variable metadata
    part.setAttribute('min', 'bad');
    part.setAttribute('max', 'NaN');
    part.setAttribute('step', '-2');
    await settle();
    const input2 = part.querySelector('input')!;
    expect(input2.disabled).toBe(false);
    expect([input2.min, input2.max, input2.step]).toEqual(['0', '100', '5']);

    // Inverted range disables slider cleanly
    part.min = 100;
    part.max = 10;
    await settle();
    expect(part.querySelector('input')!.disabled).toBe(true);
    expect(part.dataset['reason']).toBe('no-range');

    // Degenerate range (min === max) disables slider consistently with hasRange()
    part.min = 5;
    part.max = 5;
    await settle();
    expect(part.querySelector('input')!.disabled).toBe(true);
    expect(part.dataset['reason']).toBe('no-range');
    expect(note(part)).toBe('this variable has no range to set');

    part.min = null;
    part.max = null;
    await settle();
    variable.cell.set(viewOf({ value: 5, text: '5', min: 5, max: 5, step: 1 }));
    expect(part.querySelector('input')!.disabled).toBe(true);
    expect(part.dataset['reason']).toBe('no-range');

    // Full-width min/max/step attributes are normalized consistently
    part.setAttribute('min', '０');
    part.setAttribute('max', '１００');
    part.setAttribute('step', '５');
    await settle();
    const inputFw = part.querySelector('input')!;
    expect(inputFw.disabled).toBe(false);
    expect([inputFw.min, inputFw.max, inputFw.step]).toEqual(['0', '100', '5']);
  });
});

describe('<vsil-number>', () => {
  it('preserves user draft while editing, restores on Escape, and ignores IME composing Enter', async () => {
    const front = fakeFront();
    const part = await mount('vsil-number', front, { variable: 'Engine.e.rpm', label: 'Set' });
    const variable = front.variableMap.get('Engine.e.rpm')!;
    variable.cell.set(viewOf({ value: 1200, text: '1200', unit: 'rpm', min: 0, max: 6000 }));

    const input = part.querySelector('input')!;
    const unit = part.querySelector('.vsil-unit')!;
    const button = part.querySelector('button')!;
    expect(input.value).toBe('1200');
    expect(unit.textContent).toBe('rpm');
    expect(button.textContent).toBe('Set');

    // Editing preserves draft across incoming variable updates
    input.value = '2500';
    input.dispatchEvent(new Event('input'));
    variable.cell.set(viewOf({ value: 1300, text: '1300', unit: 'rpm', min: 0, max: 6000 }));
    expect(input.value).toBe('2500');

    // IME composing Enter does not submit
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    const enterDuringIme = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    input.dispatchEvent(enterDuringIme);
    expect(enterDuringIme.defaultPrevented).toBe(true);
    part.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(variable.enqueue).not.toHaveBeenCalled();
    input.dispatchEvent(new CompositionEvent('compositionend'));

    // Escape discards draft and restores current value
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(input.value).toBe('1300');
  });

  it('validates finite number, integer type, and effective min/max range before enqueuing', async () => {
    const front = fakeFront();
    const part = await mount('vsil-number', front, {
      variable: 'Engine.e.gear',
      min: '1',
      max: '6',
    });
    const variable = front.variableMap.get('Engine.e.gear')!;
    variable.cell.set(
      viewOf({
        value: 2,
        text: '2',
        min: 0,
        max: 10,
        info: infoOf({ type: 'integer' }),
      }),
    );

    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));
    const form = part.querySelector('form')!;
    const input = part.querySelector('input')!;

    // 1. Empty / non-finite
    input.value = '';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(part.dataset['writeStatus']).toBe('failed');
    expect(note(part)).toContain('finite number');
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    if (!results[0]!.ok) expect(results[0]!.error.code).toBe('invalid-argument');

    // 2. Non-integer for integer variable
    input.value = '2.5';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(note(part)).toContain('whole number');

    // 3. Below effective min (attr min=1 overrides view min=0)
    input.value = '0';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(note(part)).toContain('at least 1');

    // 4. Above effective max (attr max=6 overrides view max=10)
    input.value = '8';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(note(part)).toContain('at most 6');
    expect(results).toHaveLength(4);
  });

  it('rejects unsafe integers and inverted ranges, and normalizes full-width digits and signs', async () => {
    const front = fakeFront();
    const intPart = await mount('vsil-number', front, { variable: 'Engine.e.count' });
    const intVar = front.variableMap.get('Engine.e.count')!;
    intVar.cell.set(
      viewOf({
        value: 0,
        text: '0',
        min: null,
        max: null,
        info: infoOf({ type: 'integer', min: null, max: null }),
      }),
    );

    const intResults: WriteOutcome[] = [];
    intPart.addEventListener('vsil-write-result', (e) => intResults.push(e.detail));
    const intForm = intPart.querySelector('form')!;
    const intInput = intPart.querySelector('input')!;
    expect(intInput.type).toBe('text');
    expect(intInput.getAttribute('inputmode')).toBe('decimal');

    for (const unsafe of ['1e20', String(Number.MAX_SAFE_INTEGER + 1), '-9007199254740992']) {
      intInput.value = unsafe;
      intForm.dispatchEvent(new Event('submit', { cancelable: true }));
      expect(intVar.enqueue).not.toHaveBeenCalled();
      expect(note(intPart)).toContain('whole number');
    }
    expect(intResults).toHaveLength(3);

    // Full-width signed integer with surrounding full-width spaces is accepted
    intInput.value = '　－４２　';
    intInput.dispatchEvent(new Event('input'));
    intForm.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(intVar.enqueue).toHaveBeenLastCalledWith(-42);

    // Full-width decimal on real variable is normalized and enqueued
    const realPart = await mount('vsil-number', front, { variable: 'Engine.e.demand' });
    const realVar = front.variableMap.get('Engine.e.demand')!;
    realVar.cell.set(
      viewOf({
        value: 10,
        text: '10',
        min: 0,
        max: 100,
        info: infoOf({ type: 'real', min: 0, max: 100 }),
      }),
    );
    const realForm = realPart.querySelector('form')!;
    const realInput = realPart.querySelector('input')!;
    realInput.value = '１２．５';
    realInput.dispatchEvent(new Event('input'));
    realForm.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(realVar.enqueue).toHaveBeenLastCalledWith(12.5);

    // Inverted range reports invalid range directly
    const badPart = await mount('vsil-number', front, {
      variable: 'Engine.e.bad',
      min: '10',
      max: '5',
    });
    const badVar = front.variableMap.get('Engine.e.bad')!;
    badVar.cell.set(
      viewOf({
        value: 7,
        text: '7',
        min: 10,
        max: 5,
        info: infoOf({ type: 'real', min: 10, max: 5 }),
      }),
    );
    const badForm = badPart.querySelector('form')!;
    const badInput = badPart.querySelector('input')!;
    badInput.value = '7';
    badForm.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(badVar.enqueue).not.toHaveBeenCalled();
    expect(note(badPart)).toContain('invalid range');
  });

  it('enqueues valid submit, disables controls while sending, emits lifecycle events, and handles failures', async () => {
    const front = fakeFront();
    const part = await mount('vsil-number', front, { variable: 'Engine.e.rpm' });
    const variable = front.variableMap.get('Engine.e.rpm')!;
    variable.cell.set(viewOf({ value: 1000, text: '1000', min: 0, max: 6000 }));

    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    const enq = deferred<QueuedWrite>();
    const app = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq.promise);

    const form = part.querySelector('form')!;
    const input = part.querySelector('input')!;
    const button = part.querySelector('button')!;
    expect(button.textContent).toBe('Apply');

    input.value = '3000';
    input.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));

    expect(variable.enqueue).toHaveBeenCalledWith(3000);
    expect(input.disabled).toBe(true);
    expect(button.disabled).toBe(true);
    expect(part.dataset['writeStatus']).toBe('sending');

    enq.resolve({
      run_id: 's1',
      seq: 3,
      peer: 'Engine',
      name: 'e.rpm',
      value: 3000,
      applied: () => app.promise,
    });
    await settle();
    expect(input.disabled).toBe(false);
    expect(button.disabled).toBe(false);
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(queued).toEqual([{ run_id: 's1', seq: 3, peer: 'Engine', name: 'e.rpm', value: 3000 }]);

    app.resolve({
      run_id: 's1',
      seq: 3,
      peer: 'Engine',
      name: 'e.rpm',
      value: 3000,
      applied_at_ms: 55,
      late: false,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);

    // Pre-queue failure re-enables controls and emits failure outcome
    const err = new ActionError('write-busy', 'busy', 'refused');
    variable.enqueue.mockRejectedValueOnce(err);
    input.value = '4000';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(input.disabled).toBe(false);
    expect(part.dataset['writeStatus']).toBe('failed');
    expect(results).toHaveLength(2);
    expect(results[1]).toEqual({
      ok: false,
      peer: 'Engine',
      name: 'e.rpm',
      value: 4000,
      error: err,
    });
  });
});

describe('<vsil-select>', () => {
  it('shows disabled (no options) with data-reason="no-enum" when enum metadata is absent or empty', async () => {
    const front = fakeFront();
    const part = await mount('vsil-select', front, { variable: 'Engine.e.mode' });
    const select = part.querySelector('select')!;
    expect(select.disabled).toBe(true);
    expect(select.options).toHaveLength(1);
    expect(select.options[0]!.textContent).toBe('(no options)');
    expect(select.options[0]!.disabled).toBe(true);
    expect(part.dataset['reason']).toBe('no-enum');
    expect(noteEl(part).hidden).toBe(false);
  });

  it('populates options once without rebuilding DOM nodes on unchanged enum updates, and writes on change', async () => {
    const front = fakeFront();
    const part = await mount('vsil-select', front, { variable: 'Engine.e.mode' });
    const variable = front.variableMap.get('Engine.e.mode')!;
    const enumItems = [
      { name: 'Off', value: 0 },
      { name: 'Eco', value: 1 },
      { name: 'Sport', value: 2 },
    ];
    variable.cell.set(
      viewOf({ value: 1, text: 'Eco', info: infoOf({ type: 'enum', enum: enumItems }) }),
    );

    const select = part.querySelector('select')!;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe('1');
    expect([...select.options].map((o) => [o.textContent, o.value])).toEqual([
      ['Off', '0'],
      ['Eco', '1'],
      ['Sport', '2'],
    ]);

    // Capture exact option DOM node identity; subsequent ticks with identical enum must NOT rebuild them.
    const firstOption = select.options[0];
    variable.cell.set(
      viewOf({
        value: 2,
        text: 'Sport',
        info: infoOf({
          type: 'enum',
          enum: [
            { name: 'Off', value: 0 },
            { name: 'Eco', value: 1 },
            { name: 'Sport', value: 2 },
          ],
        }),
      }),
    );
    expect(select.options[0]).toBe(firstOption);
    expect(select.value).toBe('2');

    // User change enqueues numeric value and emits lifecycle events
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    select.value = '0';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(variable.enqueue).toHaveBeenCalledWith(0);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.value).toBe(0);
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(part.dataset['writeStatus']).toBe('applied');

    // Enum change rebuilds options cleanly
    variable.cell.set(
      viewOf({
        value: 10,
        text: 'Track',
        info: infoOf({ type: 'enum', enum: [{ name: 'Track', value: 10 }] }),
      }),
    );
    expect(select.options[0]).not.toBe(firstOption);
    expect([...select.options].map((o) => [o.textContent, o.value])).toEqual([['Track', '10']]);
    expect(select.value).toBe('10');

    // Unwritable disables select
    variable.cell.set(
      viewOf({
        value: 10,
        can_write: false,
        why: { code: 'ended', message: 'Ended.' },
        info: infoOf({ type: 'enum', enum: [{ name: 'Track', value: 10 }] }),
      }),
    );
    expect(select.disabled).toBe(true);
    expect(part.dataset['reason']).toBe('ended');
  });
});

describe('<vsil-switch>', () => {
  it('renders switch role, aria-checked, data-on, custom on/off labels, and disables on non-boolean or unwritable', async () => {
    const front = fakeFront();
    const part = await mount('vsil-switch', front, {
      variable: 'E.e.enable',
      on: 'ENABLED',
      off: 'DISABLED',
    });
    const variable = front.variableMap.get('E.e.enable')!;
    const button = part.querySelector('button')!;

    expect(button.getAttribute('role')).toBe('switch');
    // Default viewOf value is number 1 (non-boolean) -> disabled, '-', no data-on
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(button.textContent).toBe('-');
    expect(part.dataset['on']).toBeUndefined();

    // Null value on non-boolean variable -> disabled, '-', no data-on
    variable.cell.set(viewOf({ value: null, info: infoOf({ type: 'real' }) }));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.textContent).toBe('-');
    expect(part.dataset['on']).toBeUndefined();

    // Boolean false
    variable.cell.set(viewOf({ value: false }));
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(button.textContent).toBe('DISABLED');
    expect(part.dataset['on']).toBe('false');

    // Click toggles false -> true and disables while sending
    const enq = deferred<QueuedWrite>();
    const app = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq.promise);
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    button.click();
    expect(variable.enqueue).toHaveBeenCalledWith(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(part.dataset['writeStatus']).toBe('sending');
    // Second click while sending is ignored
    button.click();
    expect(variable.enqueue).toHaveBeenCalledTimes(1);

    enq.resolve({
      run_id: 's1',
      seq: 7,
      peer: 'E',
      name: 'e.enable',
      value: true,
      applied: () => app.promise,
    });
    await settle();
    expect(queued).toEqual([{ run_id: 's1', seq: 7, peer: 'E', name: 'e.enable', value: true }]);
    expect(part.dataset['writeStatus']).toBe('queued');

    variable.cell.set(viewOf({ value: true }));
    expect(button.getAttribute('aria-checked')).toBe('true');
    expect(button.textContent).toBe('ENABLED');
    expect(part.dataset['on']).toBe('true');

    app.resolve({
      run_id: 's1',
      seq: 7,
      peer: 'E',
      name: 'e.enable',
      value: true,
      applied_at_ms: 70,
      late: false,
    });
    await settle();
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(part.dataset['writeStatus']).toBe('applied');

    // Click toggles true -> false; pre-queue failure sets failed and emits error
    const err = new ActionError('rejected', 'no', 'refused');
    variable.enqueue.mockRejectedValueOnce(err);
    button.click();
    await settle();
    expect(variable.enqueue).toHaveBeenLastCalledWith(false);
    expect(part.dataset['writeStatus']).toBe('failed');
    expect(results[1]).toEqual({
      ok: false,
      peer: 'E',
      name: 'e.enable',
      value: false,
      error: err,
    });

    // Disconnect clears data-on
    part.remove();
    expect(part.dataset['on']).toBeUndefined();
  });

  it('writes true before Step 0 when a writable bool parameter has value null, and disables on non-bool info or parameter-locked', async () => {
    const front = fakeFront();
    const part = await mount('vsil-switch', front, {
      variable: 'E.param.enable',
      on: 'ON',
      off: 'OFF',
    });
    const variable = front.variableMap.get('E.param.enable')!;
    const button = part.querySelector('button')!;

    // Writable bool parameter before Step 0 (value === null): shows '-', aria-checked="false", no data-on, enabled
    const boolParamInfo = infoOf({ name: 'param.enable', type: 'bool', role: 'parameter' });
    variable.cell.set(viewOf({ value: null, can_write: true, info: boolParamInfo }));
    expect(button.textContent).toBe('-');
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(part.dataset['on']).toBeUndefined();
    expect(button.getAttribute('aria-disabled')).toBe('false');

    // Click while value === null enqueues true
    button.click();
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(1);
    expect(variable.enqueue).toHaveBeenLastCalledWith(true);

    // Writable variable with value === null and info === null (unknown metadata) also allows writing true
    variable.cell.set(viewOf({ value: null, can_write: true, info: null }));
    expect(button.textContent).toBe('-');
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(part.dataset['on']).toBeUndefined();
    expect(button.getAttribute('aria-disabled')).toBe('false');

    button.click();
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(2);
    expect(variable.enqueue).toHaveBeenLastCalledWith(true);

    // Non-boolean info types stay disabled when value === null
    for (const type of ['real', 'int', 'string'] as const) {
      variable.cell.set(viewOf({ value: null, can_write: true, info: infoOf({ type }) }));
      expect(button.getAttribute('aria-disabled')).toBe('true');
      button.click();
      await settle();
    }
    expect(variable.enqueue).toHaveBeenCalledTimes(2);

    // After parameter-locked (can_write: false), switch is disabled and ignores clicks
    variable.cell.set(
      viewOf({
        value: null,
        can_write: false,
        info: boolParamInfo,
        why: { code: 'parameter-locked', message: 'Locked after step 0.' },
      }),
    );
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(part.dataset['reason']).toBe('parameter-locked');
    button.click();
    await settle();
    expect(variable.enqueue).toHaveBeenCalledTimes(2);
  });
});

describe('<vsil-write>', () => {
  it('writes its value, and is not usable when the variable already has it or cannot be written', async () => {
    const front = fakeFront();
    const part = await mount('vsil-write', front, {
      variable: 'E.e.connected',
      value: 'false',
      label: 'Cut',
    });
    const variable = front.variableMap.get('E.e.connected')!;
    const button = part.querySelector('button')!;
    expect(button.textContent).toBe('Cut');
    variable.cell.set(viewOf({ value: true }));
    button.click();
    expect(variable.enqueue).toHaveBeenCalledWith(false);
    variable.cell.set(viewOf({ value: false }));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.click();
    expect(variable.enqueue).toHaveBeenCalledOnce();
    variable.cell.set(
      viewOf({ value: true, can_write: false, why: { code: 'paused', message: 'Paused.' } }),
    );
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(note(part)).toBe('Paused.');
    expect(noteEl(part).hidden).toBe(true); // paused is a QUIET self-evident state
    expect(part.dataset['reason']).toBe('paused');
    await expect.element(button).toHaveAccessibleDescription('Paused.');
  });

  it('describes why it cannot be pressed when the variable already has the value, hidden, and hides empty notes', async () => {
    const front = fakeFront();
    const part = await mount('vsil-write', front, { variable: 'E.e.connected', value: 'false' });
    const cell = front.variableMap.get('E.e.connected')!.cell;
    cell.set(viewOf({ value: false }));
    const button = part.querySelector('button')!;
    const why = document.getElementById(button.getAttribute('aria-describedby')!)!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(part.dataset['reason']).toBe('already');
    expect(why.textContent).toBe('already false');
    expect(why.hidden).toBe(true);
    await expect.element(button).toHaveAccessibleDescription('already false');
    // Writable and idle: empty note stays hidden to avoid empty layout boxes, while aria-describedby stays valid.
    cell.set(viewOf({ value: true }));
    expect(why.textContent).toBe('');
    expect(why.hidden).toBe(true);
    expect(part.dataset['reason']).toBeUndefined();
    expect(document.getElementById(button.getAttribute('aria-describedby')!)).toBe(why);
    // Non-quiet reason or problem becomes visible.
    cell.set(
      viewOf({
        value: true,
        can_write: false,
        why: { code: 'scenario-running', message: 'A scenario is running.' },
      }),
    );
    expect(why.textContent).toBe('A scenario is running.');
    expect(why.hidden).toBe(false);
    expect(part.dataset['reason']).toBe('scenario-running');
  });

  it('reads numbers and texts from the value attribute and names itself without a label', async () => {
    const front = fakeFront();
    const number = await mount('vsil-write', front, { variable: 'E.e.gear', value: '3' });
    expect(number.querySelector('button')!.textContent).toBe('E.e.gear = 3');
    front.variableMap.get('E.e.gear')!.cell.set(viewOf({ value: 1 }));
    number.querySelector('button')!.click();
    expect(front.variableMap.get('E.e.gear')!.enqueue).toHaveBeenCalledWith(3);
    const text = await mount('vsil-write', front, { variable: 'E.e.mode', value: 'eco' });
    text.querySelector('button')!.click();
    expect(front.variableMap.get('E.e.mode')!.enqueue).toHaveBeenCalledWith('eco');
  });

  it('emits bubbling vsil-write-queued before vsil-write-result for success and post-queue failure', async () => {
    const front = fakeFront();
    const container = document.createElement('div');
    document.body.append(container);
    const part = document.createElement('vsil-write');
    part.setAttribute('variable', 'E.e.connected');
    part.setAttribute('value', 'false');
    part.client = front;
    container.append(part);
    await settle();

    const variable = front.variableMap.get('E.e.connected')!;
    variable.cell.set(viewOf({ value: true }));

    const log: string[] = [];
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    container.addEventListener('vsil-write-queued', (e) => {
      const ce = e as CustomEvent<WriteQueuedInfo>;
      expect(ce.bubbles).toBe(true);
      expect(ce.composed).toBe(true);
      queued.push(ce.detail);
      log.push(`queued:${ce.detail.seq}:${part.dataset['writeStatus']}`);
    });
    container.addEventListener('vsil-write-result', (e) => {
      const ce = e as CustomEvent<WriteOutcome>;
      expect(ce.bubbles).toBe(true);
      expect(ce.composed).toBe(true);
      results.push(ce.detail);
      log.push(
        `result:${ce.detail.seq ?? 'none'}:${ce.detail.ok ? 'ok' : 'err'}:${part.dataset['writeStatus']}`,
      );
    });

    // 1. Success flow with deferred applied().
    const enq1 = deferred<QueuedWrite>();
    const app1 = deferred<WriteResult>();
    variable.enqueue.mockReturnValueOnce(enq1.promise);
    part.querySelector('button')!.click();
    expect(part.dataset['writeStatus']).toBe('sending');

    enq1.resolve({
      run_id: 'run-7',
      seq: 11,
      peer: 'E',
      name: 'e.connected',
      value: false,
      applied: () => app1.promise,
    });
    await settle();
    expect(queued).toEqual([
      { run_id: 'run-7', seq: 11, peer: 'E', name: 'e.connected', value: false },
    ]);
    expect(results).toEqual([]);
    expect(part.dataset['writeStatus']).toBe('queued');

    app1.resolve({
      run_id: 'run-7',
      seq: 11,
      peer: 'E',
      name: 'e.connected',
      value: false,
      applied_at_ms: 250,
      late: false,
    });
    await settle();
    expect(results).toEqual([
      {
        ok: true,
        run_id: 'run-7',
        seq: 11,
        peer: 'E',
        name: 'e.connected',
        value: false,
        applied_at_ms: 250,
        late: false,
      },
    ]);
    expect(part.dataset['writeStatus']).toBe('applied');

    // 2. Post-queue failure: vsil-write-queued fires, then vsil-write-result fires with ok:false, seq, and concrete ActionError.
    const appErr = new ActionError('rejected', 'ecu rejected write', 'refused');
    variable.enqueue.mockResolvedValueOnce({
      run_id: 'run-7',
      seq: 12,
      peer: 'E',
      name: 'e.connected',
      value: false,
      applied: async () => {
        throw appErr;
      },
    });
    part.querySelector('button')!.click();
    await settle();
    expect(queued).toHaveLength(2);
    expect(results).toHaveLength(2);
    expect(results[1]).toEqual({
      ok: false,
      peer: 'E',
      name: 'e.connected',
      value: false,
      error: appErr,
      seq: 12,
    });
    expect(results[1]!.ok === false && results[1]!.error).toBe(appErr);
    expect(log).toEqual([
      'queued:11:queued',
      'result:11:ok:applied',
      'queued:12:queued',
      'result:12:err:failed',
    ]);
  });

  it('never emits vsil-write-queued on pre-queue failure or disabled clicks, and leaks zero events after disconnect or rebind', async () => {
    const front = fakeFront();
    const part = await mount('vsil-write', front, { variable: 'E.e.connected', value: 'false' });
    const variable = front.variableMap.get('E.e.connected')!;
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    document.body.addEventListener('vsil-write-queued', (e) =>
      queued.push((e as CustomEvent<WriteQueuedInfo>).detail),
    );
    document.body.addEventListener('vsil-write-result', (e) =>
      results.push((e as CustomEvent<WriteOutcome>).detail),
    );

    // 1. Locally disabled click -> zero events.
    variable.cell.set(viewOf({ value: false }));
    part.querySelector('button')!.click();
    await settle();
    expect(variable.enqueue).not.toHaveBeenCalled();
    expect(queued).toEqual([]);
    expect(results).toEqual([]);

    // 2. Pre-queue failure -> zero vsil-write-queued, one vsil-write-result(ok:false, no seq).
    variable.cell.set(viewOf({ value: true }));
    const preErr = new ActionError('write-busy', 'busy', 'refused');
    variable.enqueue.mockRejectedValueOnce(preErr);
    part.querySelector('button')!.click();
    await settle();
    expect(queued).toEqual([]);
    expect(results).toEqual([
      { ok: false, peer: 'E', name: 'e.connected', value: false, error: preErr },
    ]);

    // 3. Re-bind while applied() is in flight -> zero events from old binding.
    const appOld = deferred<WriteResult>();
    variable.enqueue.mockResolvedValueOnce({
      run_id: 's1',
      seq: 20,
      peer: 'E',
      name: 'e.connected',
      value: false,
      applied: () => appOld.promise,
    });
    part.querySelector('button')!.click();
    await settle();
    expect(queued).toHaveLength(1);
    part.variable = 'E.e.other';
    await settle();
    appOld.reject(new ActionError('cancelled', 'cancelled', 'refused'));
    await settle();
    expect(results).toHaveLength(1); // old rejection did not leak after rebind

    // 4. Synchronous disconnect inside vsil-write-queued listener -> zero vsil-write-result leaked.
    const otherVar = front.variableMap.get('E.e.other')!;
    otherVar.cell.set(viewOf({ value: true }));
    const appAfterDisconnect = deferred<WriteResult>();
    otherVar.enqueue.mockResolvedValueOnce({
      run_id: 's1',
      seq: 21,
      peer: 'E',
      name: 'e.other',
      value: false,
      applied: () => appAfterDisconnect.promise,
    });
    part.addEventListener('vsil-write-queued', () => part.remove(), { once: true });
    part.querySelector('button')!.click();
    await settle();
    expect(queued).toHaveLength(2);
    expect(part.isConnected).toBe(false);
    appAfterDisconnect.resolve({
      run_id: 's1',
      seq: 21,
      peer: 'E',
      name: 'e.other',
      value: false,
      applied_at_ms: 99,
      late: false,
    });
    await settle();
    expect(results).toHaveLength(1);
  });

  it('tracks latest-write data-write-status across out-of-order settlements, slow pre-queue failures, and run resets', async () => {
    const front = fakeFront();
    front.cells.status.patch({ run: 'running' });
    const part = await mount('vsil-write', front, { variable: 'E.e.cmd', value: '1' });
    const variable = front.variableMap.get('E.e.cmd')!;
    variable.cell.set(viewOf({ value: 0 }));

    // 1. Out-of-order applied(): seq 2 applied then seq 1 failed -> stays 'applied'.
    const app1 = deferred<WriteResult>();
    const app2 = deferred<WriteResult>();
    variable.enqueue
      .mockResolvedValueOnce({
        run_id: 's1',
        seq: 1,
        peer: 'E',
        name: 'e.cmd',
        value: 1,
        applied: () => app1.promise,
      })
      .mockResolvedValueOnce({
        run_id: 's1',
        seq: 2,
        peer: 'E',
        name: 'e.cmd',
        value: 1,
        applied: () => app2.promise,
      });
    const button = part.querySelector('button')!;
    button.click();
    button.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued');
    app2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'E',
      name: 'e.cmd',
      value: 1,
      applied_at_ms: 20,
      late: false,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    app1.reject(new ActionError('late', 'old failed', 'refused'));
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');

    // 2. Reverse out-of-order: seq 4 fails then seq 3 applies -> stays 'failed'.
    const app3 = deferred<WriteResult>();
    const app4 = deferred<WriteResult>();
    variable.enqueue
      .mockResolvedValueOnce({
        run_id: 's1',
        seq: 3,
        peer: 'E',
        name: 'e.cmd',
        value: 1,
        applied: () => app3.promise,
      })
      .mockResolvedValueOnce({
        run_id: 's1',
        seq: 4,
        peer: 'E',
        name: 'e.cmd',
        value: 1,
        applied: () => app4.promise,
      });
    button.click();
    button.click();
    await settle();
    app4.reject(new ActionError('rejected', 'newer failed', 'refused'));
    await settle();
    expect(part.dataset['writeStatus']).toBe('failed');
    app3.resolve({
      run_id: 's1',
      seq: 3,
      peer: 'E',
      name: 'e.cmd',
      value: 1,
      applied_at_ms: 30,
      late: false,
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('failed');

    // 3. Slow pre-queue failure after a newer write already applied -> stays 'applied'.
    const slowEnq = deferred<QueuedWrite>();
    variable.enqueue.mockReturnValueOnce(slowEnq.promise).mockResolvedValueOnce({
      run_id: 's1',
      seq: 5,
      peer: 'E',
      name: 'e.cmd',
      value: 1,
      applied: async () => ({
        run_id: 's1',
        seq: 5,
        peer: 'E',
        name: 'e.cmd',
        value: 1,
        applied_at_ms: 50,
        late: false,
      }),
    });
    button.click();
    button.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    slowEnq.reject(new ActionError('write-timeout', 'slow failed', 'unknown'));
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');

    // 4. Cross-run reset via client.status run transition.
    variable.enqueue.mockRejectedValueOnce(new ActionError('write-busy', 'busy', 'refused'));
    button.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('failed');
    front.cells.status.patch({ run: 'ended' });
    expect(part.dataset['writeStatus']).toBe('idle');
    front.cells.status.patch({ run: 'running' });
    expect(part.dataset['writeStatus']).toBe('idle');

    // 5. Cross-run reset via VariableView condition transition (even without client.status change).
    variable.enqueue.mockRejectedValueOnce(new ActionError('write-busy', 'busy', 'refused'));
    button.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('failed');
    variable.cell.set(viewOf({ value: 0, condition: { kind: 'unavailable', status: 'off' } }));
    expect(part.dataset['writeStatus']).toBe('idle');
    variable.cell.set(viewOf({ value: 0 }));
    expect(part.dataset['writeStatus']).toBe('idle');

    // 6. External problem clear resets stale local 'failed' status.
    variable.cell.set(viewOf({ value: 0, problem: { code: 'no-answer', message: 'timeout' } }));
    variable.enqueue.mockRejectedValueOnce(new ActionError('no-answer', 'timeout', 'unknown'));
    button.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('failed');
    variable.cell.set(viewOf({ value: 0, problem: null }));
    expect(part.dataset['writeStatus']).toBe('idle');
  });

  it('drops same-tick settlements and clicks immediately when variable or client is rebound', async () => {
    const front1 = fakeFront();
    const front2 = fakeFront();
    const part = await mount('vsil-write', front1, { variable: 'E.e.cmd', value: '1' });
    const v1 = front1.variableMap.get('E.e.cmd')!;
    v1.cell.set(viewOf({ value: 0 }));

    const leaked: Event[] = [];
    document.body.addEventListener('vsil-write-result', (e) => leaked.push(e));

    // Same-tick applied() resolution right before variable rebind + synchronous old button click.
    const app1 = deferred<WriteResult>();
    v1.enqueue.mockResolvedValueOnce({
      run_id: 's1',
      seq: 1,
      peer: 'E',
      name: 'e.cmd',
      value: 1,
      applied: () => app1.promise,
    });
    const oldButton = part.querySelector('button')!;
    oldButton.click();
    await settle();
    app1.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'E',
      name: 'e.cmd',
      value: 1,
      applied_at_ms: 11,
      late: false,
    });
    part.variable = 'E.e.other';
    oldButton.click();
    await settle();
    expect(v1.enqueue).toHaveBeenCalledTimes(1);
    expect(leaked).toEqual([]);
    expect(part.dataset['writeStatus']).toBe('idle');

    // Same-tick applied() resolution right before client swap.
    const vOther = front1.variableMap.get('E.e.other')!;
    vOther.cell.set(viewOf({ value: 0 }));
    const app2 = deferred<WriteResult>();
    vOther.enqueue.mockResolvedValueOnce({
      run_id: 's1',
      seq: 2,
      peer: 'E',
      name: 'e.other',
      value: 1,
      applied: () => app2.promise,
    });
    part.querySelector('button')!.click();
    await settle();
    app2.resolve({
      run_id: 's1',
      seq: 2,
      peer: 'E',
      name: 'e.other',
      value: 1,
      applied_at_ms: 22,
      late: false,
    });
    part.client = front2;
    await settle();
    expect(leaked).toEqual([]);
    expect(part.dataset['writeStatus']).toBe('idle');
  });

  it('resets unsubmitted <vsil-number> draft across run boundaries', async () => {
    const front = fakeFront();
    const part = await mount('vsil-number', front, { variable: 'E.e.offset' });
    const cell = front.variableMap.get('E.e.offset')!.cell;
    cell.set(viewOf({ value: 25, text: '25', info: { ...viewOf().info!, type: 'real' } as never }));
    const input = part.querySelector('input')!;
    input.value = '49';
    input.dispatchEvent(new Event('input'));
    expect(input.value).toBe('49');

    front.cells.status.patch({ run: 'ended' });
    cell.set(viewOf({ value: null, can_write: false, condition: { kind: 'ended' } as never }));
    front.cells.status.patch({ run: 'running' });
    cell.set(viewOf({ value: 12, text: '12', can_write: true }));
    expect(input.value).toBe('12');
  });

  it('keeps <vsil-switch> aria-disabled while queued even if v.writing is false', async () => {
    const front = fakeFront();
    const part = await mount('vsil-switch', front, { variable: 'E.e.flag' });
    const v = front.variableMap.get('E.e.flag')!;
    v.cell.set(viewOf({ value: false, text: 'false' }));
    const app = deferred<WriteResult>();
    v.enqueue.mockResolvedValueOnce({
      run_id: 's1',
      seq: 1,
      peer: 'E',
      name: 'e.flag',
      value: true,
      applied: () => app.promise,
    });
    const btn = part.querySelector('button')!;
    btn.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    btn.click();
    await settle();
    expect(v.enqueue).toHaveBeenCalledTimes(1);

    app.resolve({
      run_id: 's1',
      seq: 1,
      peer: 'E',
      name: 'e.flag',
      value: true,
      applied_at_ms: 10,
      late: false,
    });
    await settle();
    expect(btn.getAttribute('aria-disabled')).toBe('false');
  });

  it('C3B-N: preserves operation and delegates kind=failed on plain-object rejection in variable-parts toActionError', async () => {
    const front = fakeFront();
    const part = await mount('vsil-switch', front, { variable: 'E.e.flag' });
    const v = front.variableMap.get('E.e.flag')!;
    v.cell.set(viewOf({ value: false, text: 'false' }));
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => {
      results.push((e as CustomEvent<WriteOutcome>).detail);
    });
    const app = deferred<WriteResult>();
    v.enqueue.mockResolvedValueOnce({
      run_id: 'r1',
      seq: 55,
      peer: 'E',
      name: 'e.flag',
      value: true,
      applied: () => app.promise,
    });
    part.querySelector('button')!.click();
    await settle();
    app.reject({
      kind: 'failed',
      code: 'rejected',
      message: 'rejected',
      operation: {
        run_id: 'r1',
        seq: 55,
        state: 'rejected',
        done: true,
        peers: {
          E: {
            state: 'rejected',
            applied_writes: null,
            failed_write: 1,
          },
        },
      },
    });
    await settle();

    expect(results).toHaveLength(1);
    const r = results[0]!;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(ActionError);
      expect(r.error.outcome).toBe('unknown');
      expect(r.error.operation).toMatchObject({ run_id: 'r1', seq: 55 });
    }
  });
});

describe('<vsil-meter>', () => {
  it('renders <meter> and <output>, prefers explicit min/max/low/high/optimum over catalog range, and supports no-unit', async () => {
    const front = fakeFront();
    const part = await mount('vsil-meter', front, { variable: 'Engine.engine.speed' });
    const cell = front.variableMap.get('Engine.engine.speed')!.cell;
    cell.set(
      viewOf({
        value: 1500,
        text: '1500',
        unit: 'rpm',
        min: 0,
        max: 6000,
        stale: false,
        peer_connected: true,
      }),
    );

    const meter = part.querySelector('meter')!;
    const output = part.querySelector('output')!;
    expect(meter.min).toBe(0);
    expect(meter.max).toBe(6000);
    expect(meter.value).toBe(1500);
    expect(output.textContent).toBe('1500 rpm');
    expect(part.dataset['stale']).toBe('false');

    // Explicit attributes override catalog min/max and pass low/high/optimum through.
    const explicit = await mount('vsil-meter', front, {
      variable: 'Engine.engine.speed',
      min: '100',
      max: '4000',
      low: '500',
      high: '3500',
      optimum: '2000',
      'no-unit': '',
    });
    const m2 = explicit.querySelector('meter')!;
    const o2 = explicit.querySelector('output')!;
    expect([m2.min, m2.max, m2.low, m2.high, m2.optimum, m2.value]).toEqual([
      100, 4000, 500, 3500, 2000, 1500,
    ]);
    expect(o2.textContent).toBe('1500');
  });

  it('shows data-stale="true" and reason on stale view or peer_connected === false, respects quiet, and clears value when run resets to waiting', async () => {
    const front = fakeFront();
    const part = await mount('vsil-meter', front, {
      variable: 'Dashboard.dashboard.engine_speed',
      min: '0',
      max: '4000',
    });
    const cell = front.variableMap.get('Dashboard.dashboard.engine_speed')!.cell;
    const note = part.querySelector<HTMLElement>('.vsil-note')!;

    // Peer disconnected with stale reading.
    cell.set(
      viewOf({
        value: 1200,
        text: '1200',
        unit: 'rpm',
        stale: true,
        peer_connected: false,
        condition: {
          kind: 'stale',
          reading: { value: 1200, sampleMs: 100, simMs: 100, paused: false },
          why: 'peer',
        },
        note: 'Dashboard is disconnected',
      }),
    );
    expect(part.dataset['stale']).toBe('true');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('Dashboard is disconnected');

    // Peer disconnected even if stale flag was not separately raised.
    cell.set(
      viewOf({
        value: 1200,
        text: '1200',
        unit: 'rpm',
        stale: false,
        peer_connected: false,
        condition: {
          kind: 'live',
          reading: { value: 1200, sampleMs: 100, simMs: 100, paused: false },
        },
        note: null,
      }),
    );
    expect(part.dataset['stale']).toBe('true');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('ECU disconnected');

    // Quiet suppresses matching reason code visually while keeping accessible text.
    const quietPart = await mount('vsil-meter', front, {
      variable: 'Dashboard.dashboard.engine_speed',
      quiet: 'stale-peer',
    });
    const quietNote = quietPart.querySelector<HTMLElement>('.vsil-note')!;
    expect(quietNote.hidden).toBe(true);
    expect(quietNote.textContent).toBe('ECU disconnected');

    // Switching to a new run resets view to waiting (null): meter must not display previous run's value.
    cell.set(
      viewOf({
        value: null,
        text: '',
        unit: 'rpm',
        stale: false,
        peer_connected: true,
        condition: { kind: 'waiting' },
        note: 'Waiting for first sample.',
      }),
    );
    expect(part.dataset['stale']).toBe('false');
    expect(part.querySelector('output')!.textContent).toBe('-');
    expect(part.querySelector('meter')!.hasAttribute('value')).toBe(false);
  });

  it('ignores late retired Run A watch_id values frames on both <vsil-value> and <vsil-meter> via real createFront + FakeWebSockets', async () => {
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFront({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: 0,
    });

    const sessionEl = document.createElement('vsil-session');
    sessionEl.client = front;
    const valEl = document.createElement('vsil-value');
    valEl.setAttribute('variable', 'Engine.engine.speed');
    const meterEl = document.createElement('vsil-meter');
    meterEl.setAttribute('variable', 'Engine.engine.speed');
    sessionEl.append(valEl, meterEl);
    document.body.append(sessionEl);
    await settle();

    http
      .expectOne('api/app')
      .flush((buildProtocolExample('app') as { response: unknown }).response);
    const ws = sockets.last();
    ws.open();
    let streamSeq = 0;
    const sendSequenced = (...msgs: Record<string, unknown>[]) => {
      for (const msg of msgs) {
        ws.send(msg['type'] === 'values' ? msg : { ...msg, stream_seq: ++streamSeq });
      }
    };
    const varsSummary = makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVarDef('engine.speed', {
            role: 'output',
            writable: false,
            unit: 'rpm',
            min: 0,
            max: 6000,
          }),
        ],
      },
    ]);
    sendSequenced(
      makeVarHello(makeVarSession('1', { launcher_state: RUNNING_STATE, variables: varsSummary })),
      makeSynced('1'),
    );
    await settle();

    const watchCmds = () =>
      ws.sent.map((raw) => raw as { type?: string; id?: number }).filter((m) => m.type === 'watch');
    const runAWatchId = watchCmds().at(-1)!.id!;

    // Deliver Run A reading (1500 rpm).
    sendSequenced(
      makeValuesMsg(
        runAWatchId,
        100,
        false,
        { Engine: { sample_ms: 100, values: { 'engine.speed': 1500 } } },
        '1',
      ),
    );
    await settle();
    expect(valEl.querySelector('output')!.textContent).toBe('1500 rpm');
    expect(meterEl.querySelector('output')!.textContent).toBe('1500 rpm');
    expect(meterEl.querySelector('meter')!.value).toBe(1500);

    // Switch to Run B ('2') with fresh catalog.
    sendSequenced(
      {
        type: 'session',
        session: makeVarSession('2', { launcher_state: RUNNING_STATE }),
      },
      { type: 'variables', run_id: '2', variables: varsSummary },
      makeSynced('2'),
    );
    await settle();

    expect(valEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('meter')!.hasAttribute('value')).toBe(false);

    // Late Run A values frame (run_id '1') MUST be ignored by both <vsil-value> and <vsil-meter>.
    sendSequenced(
      makeValuesMsg(
        runAWatchId,
        999,
        false,
        { Engine: { sample_ms: 999, values: { 'engine.speed': 9999 } } },
        '1',
      ),
    );
    await settle();
    expect(valEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('meter')!.hasAttribute('value')).toBe(false);

    // Rotate watch_id on Run B by adding a second variable watch, then deliver a late frame with the retired watch_id.
    const extraEl = document.createElement('vsil-value');
    extraEl.setAttribute('variable', 'Engine.engine.temp');
    sessionEl.append(extraEl);
    await settle();
    const runBWatchId = watchCmds().at(-1)!.id!;
    expect(runBWatchId).not.toBe(runAWatchId);

    sendSequenced(
      makeValuesMsg(
        runAWatchId,
        1000,
        false,
        { Engine: { sample_ms: 1000, values: { 'engine.speed': 8888 } } },
        '2',
      ),
    );
    await settle();
    expect(valEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('output')!.textContent).toBe('-');
    expect(meterEl.querySelector('meter')!.hasAttribute('value')).toBe(false);

    // Active Run B watch_id values frame updates both display elements cleanly.
    sendSequenced(
      makeValuesMsg(
        runBWatchId,
        200,
        false,
        { Engine: { sample_ms: 200, values: { 'engine.speed': 2200 } } },
        '2',
      ),
    );
    await settle();
    expect(valEl.querySelector('output')!.textContent).toBe('2200 rpm');
    expect(meterEl.querySelector('output')!.textContent).toBe('2200 rpm');
    expect(meterEl.querySelector('meter')!.value).toBe(2200);

    front.close();
  });
});
