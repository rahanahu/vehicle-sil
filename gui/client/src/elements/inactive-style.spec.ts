// The baseline stylesheet (elements.css) dims inactive variables. These tests load the real stylesheet into Chromium
// and read the computed style, so they fail without its rule: the attribute alone is covered in variable-parts.spec.ts.
import { cdp, userEvent } from 'vitest/browser';
import { settle } from '../testing/elements-harness';
import type { Front, VariableInfo, VariableView } from '../index';
import { fakeFront, viewOf, type FakeFront } from './fake-front';
import './index';

const DIM = '0.65';
const TAGS = [
  'vsil-value',
  'vsil-meter',
  'vsil-slider',
  'vsil-number',
  'vsil-select',
  'vsil-switch',
  'vsil-write',
] as const;
type Tag = (typeof TAGS)[number];
// The value and controls of a part: what the rule dims.
const LEAVES = '.vsil :is(output, meter, input, select, button, .vsil-unit)';

function infoOf(fields: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name: 'v',
    type: 'real',
    role: 'input',
    writable: true,
    builtin: false,
    unit: 'rpm',
    min: 0,
    max: 10,
    step: 1,
    description: '',
    enum: [{ name: 'FIVE', value: 5 }],
    ...fields,
  };
}

function view(fields: Partial<VariableView> = {}): VariableView {
  return viewOf({ min: 0, max: 10, step: 1, value: 5, text: '5', info: infoOf(), ...fields });
}

async function addStylesheet(href: string): Promise<HTMLLinkElement> {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  const loaded = new Promise<void>((resolve, reject) => {
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => reject(new Error(`could not load ${href}`)), {
      once: true,
    });
  });
  document.head.append(link);
  await loaded;
  return link;
}

function addStyle(text: string): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent = text;
  document.head.append(style);
  return style;
}

async function mount(tag: Tag, front: Front, name: string): Promise<HTMLElement> {
  const part = document.createElement(tag);
  part.setAttribute('variable', name);
  if (tag === 'vsil-write') part.setAttribute('value', '1');
  part.client = front;
  document.body.append(part);
  await settle();
  return part;
}

async function mountAll(front: FakeFront): Promise<Record<Tag, HTMLElement>> {
  const parts = {} as Record<Tag, HTMLElement>;
  for (const tag of TAGS) {
    parts[tag] = await mount(tag, front, `E.e.${tag.slice(5)}`);
    setView(front, tag, {});
  }
  await settle();
  return parts;
}

function setView(front: FakeFront, tag: Tag, fields: Partial<VariableView>): void {
  const info = infoOf(tag === 'vsil-switch' ? { type: 'bool', enum: null } : {});
  const value = tag === 'vsil-switch' ? false : 5;
  front.variableMap.get(`E.e.${tag.slice(5)}`)!.cell.set(view({ info, value, ...fields }));
}

// The provider's typing of cdp() is not in this tsconfig: the Chromium session takes raw protocol commands
const emulateMedia = (features: { name: string; value: string }[]) =>
  (cdp() as unknown as { send(method: string, params: object): Promise<unknown> }).send(
    'Emulation.setEmulatedMedia',
    { features },
  );

const opacity = (element: Element) => getComputedStyle(element).opacity;
const leaves = (part: HTMLElement) => [...part.querySelectorAll<HTMLElement>(LEAVES)];

let baseline: HTMLLinkElement;
const extraStyles: HTMLStyleElement[] = [];

beforeEach(async () => {
  baseline = await addStylesheet(new URL('./elements.css', import.meta.url).href);
});

afterEach(async () => {
  document.body.replaceChildren();
  baseline.remove();
  while (extraStyles.length > 0) extraStyles.pop()!.remove();
  await emulateMedia([]);
});

describe('baseline dimming of inactive variables (elements.css)', () => {
  it('dims only the value and controls of every variable part while inactive, and removes it on active or unknown', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    for (const tag of TAGS) expect(leaves(parts[tag]).length, tag).toBeGreaterThan(0);

    for (const availability of [
      'unknown',
      'active',
      'inactive',
      'active',
      'inactive',
      'unknown',
    ] as const) {
      for (const tag of TAGS) setView(front, tag, { availability });
      for (const tag of TAGS) {
        const part = parts[tag];
        expect(part.dataset['availability'], tag).toBe(availability);
        const want = availability === 'inactive' ? DIM : '1';
        expect(leaves(part).map(opacity), `${tag} ${availability}`).toEqual(
          leaves(part).map(() => want),
        );
        // One layer only: the part and its box are not dimmed, so nothing compounds
        expect(opacity(part), tag).toBe('1');
        expect(opacity(part.querySelector('.vsil')!), tag).toBe('1');
        expect(opacity(part.querySelector('.vsil-note')!), tag).toBe('1');
      }
    }
  });

  it('keeps the white ON label opaque and grays only the inactive switch', async () => {
    const front = fakeFront();
    const part = await mount('vsil-switch', front, 'E.e.switch');
    const button = part.querySelector('button')!;
    setView(front, 'vsil-switch', { availability: 'inactive', value: true });
    expect(button.getAttribute('aria-checked')).toBe('true');
    expect(opacity(button)).toBe('1');
    expect(getComputedStyle(button).filter).toBe('grayscale(1)');

    setView(front, 'vsil-switch', { availability: 'active', value: true });
    expect(getComputedStyle(button).filter).toBe('none');
    setView(front, 'vsil-switch', { availability: 'inactive', value: false });
    expect(getComputedStyle(button).filter).toBe('none');
    expect(opacity(button)).toBe(DIM);
  });

  it('keeps inactive controls operable by pointer and keyboard', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    for (const tag of TAGS) setView(front, tag, { availability: 'inactive' });
    const enqueue = (tag: Tag) => front.variableMap.get(`E.e.${tag.slice(5)}`)!.enqueue;
    const hit = (el: HTMLElement) => {
      const box = el.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    };

    // Hit testing reaches every dimmed control itself, and a physical click arrives
    for (const tag of TAGS) {
      for (const control of parts[tag].querySelectorAll<HTMLElement>('input, select, button')) {
        expect(opacity(control), tag).toBe(DIM);
        expect(hit(control), tag).toBe(control);
      }
    }
    const switchButton = parts['vsil-switch'].querySelector('button')!;
    const clicks: Event[] = [];
    switchButton.addEventListener('click', (e) => clicks.push(e));
    await userEvent.click(switchButton);
    expect(clicks).toHaveLength(1);

    // A write button writes
    await userEvent.click(parts['vsil-write'].querySelector('button')!);
    await settle();
    expect(enqueue('vsil-write')).toHaveBeenCalledTimes(1);

    // A slider takes the keyboard and writes
    const range = parts['vsil-slider'].querySelector('input')!;
    range.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(range.value).toBe('6');
    range.dispatchEvent(new Event('change'));
    await settle();
    expect(enqueue('vsil-slider')).toHaveBeenCalled();

    // A select and a number field take input
    const select = parts['vsil-select'].querySelector('select')!;
    expect(select.disabled).toBe(false);
    const number = parts['vsil-number'].querySelector('input')!;
    await userEvent.fill(number, '7');
    expect(number.value).toBe('7');
  });

  it('shows the focus ring of an inactive control at full strength', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    for (const tag of TAGS) setView(front, tag, { availability: 'inactive' });
    const range = parts['vsil-slider'].querySelector('input')!;
    expect(opacity(range)).toBe(DIM);
    for (let i = 0; i < 20 && document.activeElement !== range; i++) await userEvent.tab();
    expect(document.activeElement).toBe(range);
    expect(range.matches(':focus-visible')).toBe(true);
    expect(opacity(range)).toBe('1');
    expect(getComputedStyle(range).outlineStyle).toBe('solid');
    expect(getComputedStyle(range).outlineWidth).toBe('2px');
    range.blur();
    expect(opacity(range)).toBe(DIM);
  });

  it('does not compound with stale, a pending write or a disabled control', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    const slider = parts['vsil-slider'];
    const range = slider.querySelector('input')!;

    setView(front, 'vsil-slider', { availability: 'inactive', stale: true });
    expect(slider.dataset['stale']).toBe('true');
    expect(opacity(slider.querySelector('.vsil')!)).toBe('0.6');
    expect(opacity(range)).toBe('1');

    for (const phase of ['sending', 'queued'] as const) {
      setView(front, 'vsil-slider', {
        availability: 'inactive',
        write_phase: phase,
        writing: true,
      });
      expect(slider.dataset['writeStatus']).toBe(phase);
      expect(opacity(slider)).toBe('0.78');
      expect(opacity(range)).toBe('1');
    }

    for (const tag of ['vsil-slider', 'vsil-write'] as const) {
      setView(front, tag, {
        availability: 'inactive',
        can_write: false,
        why: { code: 'not-running', message: 'not running' },
      });
    }
    expect(range.disabled).toBe(true);
    expect(opacity(range)).toBe('0.55');
    const write = parts['vsil-write'].querySelector('button')!;
    expect(write.getAttribute('aria-disabled')).toBe('true');
    expect(opacity(write)).toBe('0.55');

    setView(front, 'vsil-slider', { availability: 'inactive' });
    expect(opacity(range)).toBe(DIM);
  });

  it('leaves notes and alerts at full strength', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    setView(front, 'vsil-number', {
      availability: 'inactive',
      can_write: false,
      why: { code: 'locked', message: 'locked for this test' },
    });
    const note = parts['vsil-number'].querySelector<HTMLElement>('.vsil-note')!;
    expect(note.hidden).toBe(false);
    expect(opacity(note)).toBe('1');
    setView(front, 'vsil-value', { availability: 'inactive' });
    expect(opacity(parts['vsil-value'].querySelector('output')!)).toBe(DIM);

    // An attribute error shows an alert: the inactive rule must not reach it even when both attributes are present
    const broken = document.createElement('vsil-value');
    broken.setAttribute('variable', 'E.e.broken');
    broken.setAttribute('period-ms', '1');
    broken.client = front;
    document.body.append(broken);
    await settle();
    const alert = broken.querySelector<HTMLElement>('[role="alert"]')!;
    const before = { opacity: opacity(alert), color: getComputedStyle(alert).color };
    broken.dataset['availability'] = 'inactive';
    expect(broken.dataset['error']).toBe('invalid-argument');
    expect({ opacity: opacity(alert), color: getComputedStyle(alert).color }).toEqual(before);
    expect(before.opacity).toBe('1');
  });

  it('does not match elements of the host page that are not vsil parts', async () => {
    const host = document.createElement('div');
    host.dataset['availability'] = 'inactive';
    host.innerHTML =
      '<span class="vsil"><output>1</output><input type="range"><button>b</button></span>';
    document.body.append(host);
    const front = fakeFront();
    const part = await mount('vsil-value', front, 'E.e.value');
    setView(front, 'vsil-value', { availability: 'inactive' });
    expect(opacity(part.querySelector('output')!)).toBe(DIM);
    for (const el of host.querySelectorAll(':is(output, input, button)')) {
      expect(opacity(el)).toBe('1');
    }
  });

  it('turns off under forced colors so system colors keep their contrast', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    for (const tag of TAGS) setView(front, tag, { availability: 'inactive' });
    expect(opacity(parts['vsil-value'].querySelector('output')!)).toBe(DIM);
    setView(front, 'vsil-switch', { availability: 'inactive', value: true });
    await emulateMedia([{ name: 'forced-colors', value: 'active' }]);
    expect(matchMedia('(forced-colors: active)').matches).toBe(true);
    expect(getComputedStyle(parts['vsil-switch'].querySelector('button')!).filter).toBe('none');
    for (const tag of TAGS) {
      expect(leaves(parts[tag]).map(opacity), tag).toEqual(leaves(parts[tag]).map(() => '1'));
    }
  });

  it('yields to an ordinary author rule while a disabled control keeps its dimming', async () => {
    const front = fakeFront();
    const parts = await mountAll(front);
    for (const tag of TAGS) setView(front, tag, { availability: 'inactive' });
    setView(front, 'vsil-slider', {
      availability: 'inactive',
      can_write: false,
      why: { code: 'not-running', message: 'not running' },
    });
    expect(opacity(parts['vsil-value'].querySelector('output')!)).toBe(DIM);
    setView(front, 'vsil-switch', { availability: 'inactive', value: true });
    // The snippet given to page authors (keep in sync with the user guide)
    extraStyles.push(
      addStyle(`
:is(vsil-value, vsil-meter, vsil-slider, vsil-number, vsil-select, vsil-switch, vsil-write)
  :is(output, meter, input, select, button, .vsil-unit) {
  opacity: 1;
}
vsil-switch button {
  filter: none;
}`),
    );
    for (const tag of TAGS) {
      const want = leaves(parts[tag]).map((el) =>
        el.matches(':disabled, [aria-disabled="true"]') ? '0.55' : '1',
      );
      expect(leaves(parts[tag]).map(opacity), tag).toEqual(want);
    }
    expect(opacity(parts['vsil-slider'].querySelector('input')!)).toBe('0.55');

    expect(getComputedStyle(parts['vsil-switch'].querySelector('button')!).filter).toBe('none');

    // A rule of the page with a single type selector also wins, in either order
    extraStyles.pop()!.remove();
    const own = addStyle('vsil-value output { opacity: 0.4; }');
    extraStyles.push(own);
    document.head.prepend(own);
    expect(opacity(parts['vsil-value'].querySelector('output')!)).toBe('0.4');
  });
});
