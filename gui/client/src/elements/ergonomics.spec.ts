import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import { definePanel } from '../panel';
import { setUiText as setUiTextFromMain } from './ui-text';
import type { DashboardPanelProps } from '../panel';
import type { Outside } from '../index';
import { fakeFront, refused, viewOf } from './fake-front';
import { setReasonText, setUiText } from './index';

async function mount<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  front: ReturnType<typeof fakeFront>,
  attrs: Record<string, string> = {},
): Promise<HTMLElementTagNameMap[K]> {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if ('draft' in el || 'speedPreference' in el) scope(front).append(el);
  else {
    (el as HTMLElement & { client: unknown }).client = front;
    document.body.append(el);
  }
  await settle();
  return el;
}

afterEach(() => {
  document.body.replaceChildren();
  setReasonText(null);
  setUiText(null);
});

describe('<vsil-momentary>', () => {
  const setupRunning = (type: 'bool' | 'integer' | 'real' = 'bool') => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: '1',
      target: { instance: 'test', run_id: '1' },
    });
    front.variable('Engine.e.horn');
    const v = front.variableMap.get('Engine.e.horn')!;
    v.cell.set(
      viewOf({
        value: type === 'bool' ? false : 0,
        text: type === 'bool' ? 'false' : '0',
        can_write: true,
        info: {
          name: 'e.horn',
          type,
          role: 'input',
          writable: true,
          builtin: false,
          unit: '',
          min: null,
          max: null,
          step: null,
          description: '',
          enum: null,
        },
      }),
    );
    return front;
  };

  it('writes on/off on pointer press/release with pointer capture, ignoring secondary button', async () => {
    const front = setupRunning('bool');
    const el = await mount('vsil-momentary', front, { variable: 'Engine.e.horn', label: 'Horn' });
    const btn = el.querySelector('button')!;
    expect(btn.textContent).toBe('Horn');
    const setCap = vi.spyOn(btn, 'setPointerCapture').mockImplementation(() => undefined);

    // Secondary button ignored
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 2, pointerId: 1 }),
    );
    await settle();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    // Primary button presses -> writes true
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 7 }),
    );
    await settle();
    expect(setCap).toHaveBeenCalledWith(7);
    expect(el.dataset['pressed']).toBe('true');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': true } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // Pointerup releases -> writes false
    btn.dispatchEvent(
      new PointerEvent('pointerup', { pointerType: 'mouse', button: 0, pointerId: 7 }),
    );
    await settle();
    expect(el.dataset['pressed']).toBe('false');
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': false } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );
    setCap.mockRestore();
  });

  it('coerces default on/off to 1/0 for numeric variables and handles Space/Enter (no repeat) + blur', async () => {
    const front = setupRunning('integer');
    const el = await mount('vsil-momentary', front, { variable: 'Engine.e.horn', label: 'Pulse' });
    const btn = el.querySelector('button')!;

    // Repeat keydown is ignored
    btn.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', repeat: true, bubbles: true }));
    await settle();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    // Non-repeat Space writes 1
    btn.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'Space', repeat: false, bubbles: true }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': 1 } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // Button blur releases and writes 0
    btn.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': 0 } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // Enter + keyup
    btn.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'Enter', repeat: false, bubbles: true }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': 1 } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );
    btn.dispatchEvent(new KeyboardEvent('keyup', { code: 'Enter', bubbles: true }));
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': 0 } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );
  });

  it('releases with keepalive on pagehide, releases on disconnect while pressed, and respects allow-while-paused', async () => {
    const front = setupRunning('bool');
    const el = await mount('vsil-momentary', front, { variable: 'Engine.e.horn' });
    const btn = el.querySelector('button')!;

    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1 }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': true } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // pagehide triggers keepalive: true off write
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': false } },
      {
        keepalive: true,
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // Disconnect while pressed sends off write
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 2 }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': true } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );
    el.remove();
    await settle();
    expect(front.enqueueBatch).toHaveBeenLastCalledWith(
      { Engine: { 'e.horn': false } },
      {
        instance: 'test',
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    );

    // Paused without allow-while-paused disables control; with allow-while-paused enables it
    front.cells.status.patch({ run: 'paused' });
    const blocked = await mount('vsil-momentary', front, { variable: 'Engine.e.horn' });
    expect(blocked.querySelector('button')!.getAttribute('aria-disabled')).toBe('true');
    expect(blocked.dataset['reason']).toBe('paused');

    const allowed = await mount('vsil-momentary', front, {
      variable: 'Engine.e.horn',
      'allow-while-paused': '',
    });
    expect(allowed.querySelector('button')!.getAttribute('aria-disabled')).toBe('false');
  });

  it('shows data-release-unconfirmed and explicit note when release cannot be confirmed while offline', async () => {
    const front = setupRunning('bool');
    const el = await mount('vsil-momentary', front, { variable: 'Engine.e.horn', label: 'Horn' });
    const btn = el.querySelector('button')!;
    const noteEl = el.querySelector<HTMLElement>('.vsil-note')!;

    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1 }),
    );
    await settle();
    expect(el.dataset['releaseUnconfirmed']).toBeUndefined();

    // Go offline while pressed -> release cannot be confirmed, zero automatic compensating off on reconnect
    front.cells.status.patch({ link: 'offline' });
    await settle();
    expect(el.dataset['releaseUnconfirmed']).toBe('true');
    expect(noteEl.hidden).toBe(false);
    expect(noteEl.textContent).toContain('release was not confirmed');

    const callsBeforeReconnect = front.enqueueBatch.mock.calls.length;
    front.cells.status.patch({ link: 'online' });
    await settle();
    expect(front.enqueueBatch.mock.calls.length).toBe(callsBeforeReconnect);
    expect(el.dataset['releaseUnconfirmed']).toBe('true');

    // Run end clears release-unconfirmed
    front.cells.status.patch({ run: 'ended' });
    await settle();
    expect(el.dataset['releaseUnconfirmed']).toBeUndefined();
  });
});

describe('<vsil-time-controls> deduplication and caution separation', () => {
  it('deduplicates identical disabled reasons across Pause, Step, and Run until into one shared .vsil-why', async () => {
    const front = fakeFront();
    const lockReason = refused('outside-real-time', 'Real-time lock active.');
    front.cells.status.patch({ run: 'running' });
    front.cells.controls.patch({
      pause: lockReason,
      step: { ...lockReason, min_ms: 1, max_ms: 1000 },
      run_until: lockReason,
    });
    const el = await mount('vsil-time-controls', front);
    const visibleWhys = [...el.querySelectorAll<HTMLElement>('.vsil-why')].filter((w) => !w.hidden);
    expect(visibleWhys).toHaveLength(1);
    expect(visibleWhys[0]!.textContent).toBe('Real-time lock active.');

    // All three buttons still have the shared accessible description
    for (const label of ['Pause', 'Step', 'Run until']) {
      const btn = [...el.querySelectorAll('button')].find((b) => b.textContent === label)!;
      const desc = document.getElementById(btn.getAttribute('aria-describedby')!)!;
      expect(desc).toBe(visibleWhys[0]);
    }
  });

  it('renders data-caution and .vsil-caution notice instead of disabled error styling when enabled with a caution', async () => {
    const front = fakeFront();
    const cautionCtrl = {
      ok: true,
      reason: null,
      caution: {
        code: 'outside-not-real-time',
        message: 'Connected outside with free time policy.',
      },
    };
    front.cells.status.patch({ run: 'running' });
    front.cells.controls.patch({
      pause: cautionCtrl,
      step: { ...cautionCtrl, min_ms: 1, max_ms: 1000 },
      run_until: cautionCtrl,
      speed: { ...cautionCtrl, min: 0.1, max: 100, fastest: true },
    });
    const el = await mount('vsil-time-controls', front);
    expect(el.dataset['caution']).toBe('outside-not-real-time');
    const cautionEl = el.querySelector<HTMLElement>('.vsil-caution')!;
    expect(cautionEl.hidden).toBe(false);
    expect(cautionEl.textContent).toBe('Connected outside with free time policy.');

    const visibleWhys = [...el.querySelectorAll<HTMLElement>('.vsil-why')].filter((w) => !w.hidden);
    expect(visibleWhys).toHaveLength(0);
    const pauseBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Pause')!;
    expect(pauseBtn.getAttribute('aria-disabled')).toBe('false');
    expect(pauseBtn.dataset['caution']).toBe('outside-not-real-time');
    expect(pauseBtn.dataset['reason']).toBeUndefined();
  });
});

describe('<vsil-run-controls> declarative boolean attributes', () => {
  it('initializes and syncs start-paused, record-can, and record-events two-way with the session draft and checkboxes', async () => {
    const front = fakeFront();
    const el = await mount('vsil-run-controls', front, {
      'start-paused': '',
      'record-can': '',
    });
    expect(scope(front).draft.get().selection).toMatchObject({
      start_paused: true,
      record_can: true,
    });
    expect(scope(front).draft.get().selection.record_events).toBe(false);

    const cbPaused = el.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    const cbCan = el.querySelector<HTMLInputElement>('input[data-option="record-can"]')!;
    const cbEvents = el.querySelector<HTMLInputElement>('input[data-option="record-events"]')!;
    expect([cbPaused.checked, cbCan.checked, cbEvents.checked]).toEqual([true, true, false]);

    // Toggling checkbox updates scope(front).draft and reflects attribute
    cbEvents.checked = true;
    cbEvents.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.record_events).toBe(true);
    expect(el.hasAttribute('record-events')).toBe(true);

    // Property setter updates scope(front).draft and checkbox
    el.startPaused = false;
    expect(scope(front).draft.get().selection.start_paused).toBe(false);
    expect(cbPaused.checked).toBe(false);

    // External scope(front).draft update reflects back into checkbox and attribute
    scope(front).draft.update({ start_paused: true, record_can: false });
    expect(cbPaused.checked).toBe(true);
    expect(el.startPaused).toBe(true);
    expect(cbCan.checked).toBe(false);
    expect(el.recordCan).toBe(false);

    // Start button sends current flags
    el.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { start_paused: true, record_events: true },
      { file: 'simulation.yaml' },
    );
  });
});

describe('opt-in quiet attribute on variable parts', () => {
  it('leaves default QUIET unchanged when omitted and suppresses specified codes or all when opt-in', async () => {
    const front = fakeFront();
    const waitingView = viewOf({
      value: null,
      text: '',
      note: 'no value has arrived yet',
      condition: { kind: 'waiting' },
      can_write: false,
      why: { code: 'read-only', message: 'read only variable' },
    });
    front.variable('Engine.e.x');
    front.variableMap.get('Engine.e.x')!.cell.set(waitingView);

    const defaultVal = await mount('vsil-value', front, { variable: 'Engine.e.x' });
    expect(defaultVal.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(false);

    const quietVal = await mount('vsil-value', front, {
      variable: 'Engine.e.x',
      quiet: 'waiting,ended',
    });
    expect(quietVal.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(true);
    expect(quietVal.querySelector<HTMLElement>('.vsil-note')!.textContent).toBe(
      'no value has arrived yet',
    );

    const defaultNum = await mount('vsil-number', front, { variable: 'Engine.e.x' });
    expect(defaultNum.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(false);

    const quietNum = await mount('vsil-number', front, {
      variable: 'Engine.e.x',
      quiet: 'read-only',
    });
    expect(quietNum.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(true);
    expect(quietNum.dataset['reason']).toBe('read-only');

    const quietAllSw = await mount('vsil-switch', front, {
      variable: 'Engine.e.x',
      quiet: 'all',
    });
    expect(quietAllSw.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(true);
  });
});

describe('<vsil-outside> bridge rows and reactive setUiText', () => {
  it('renders role: bridge rows clearly alongside external attaches and updates labels via setUiText', async () => {
    const front = fakeFront();
    const rows: Outside[] = [
      {
        network: 'ETH_EXT',
        target: 'eth0',
        participant: 'bridge.ETH_EXT',
        link: 'up',
        bus: null,
        condition: 'ok',
        reasons: [],
        nothing_received: false,
        to_outside: 10,
        from_outside: 2,
      },
      {
        network: 'CAN_EXT',
        target: 'role: bridge',
        participant: 'CanBridge',
        link: null,
        bus: null,
        condition: 'ok',
        reasons: ['time-locked'],
        nothing_received: false,
        to_outside: null,
        from_outside: null,
        role: 'bridge',
        time_locked: true,
      },
    ];
    front.cells.outside.set(rows);
    const outsideEl = await mount('vsil-outside', front);
    const items = [...outsideEl.querySelectorAll<HTMLElement>('li')];
    expect(items).toHaveLength(2);
    expect(items[1]!.dataset['role']).toBe('bridge');
    expect(items[1]!.dataset['participant']).toBe('CanBridge');
    expect(items[1]!.dataset['timeLocked']).toBe('true');
    expect(items[1]!.textContent).toBe(
      'CanBridge (role: bridge) → CAN_EXT: pause and step unavailable',
    );

    // Mount run, time, status, number elements BEFORE calling setUiText (tests ESM import/mount order independence)
    const statusEl = await mount('vsil-status', front);
    const runEl = await mount('vsil-run-controls', front);
    const timeEl = await mount('vsil-time-controls', front);
    const numEl = await mount('vsil-number', front, { variable: 'Engine.e.rpm' });

    // Call setUiText from the main entry (`../index`) to prove shared registry with elements
    setUiTextFromMain({
      ready: '待機中',
      start: '開始',
      stop: '停止',
      pause: '一時停止',
      apply: '適用',
      'bridge-role': 'ブリッジ',
      'real-time-locked': '実時間ロック',
    });

    expect(statusEl.querySelector('.vsil-state')!.textContent).toBe('待機中');
    expect(runEl.querySelector('button[data-action="start"]')!.textContent).toBe('開始');
    expect(runEl.querySelector('button[data-action="stop"]')!.textContent).toBe('停止');
    expect([...timeEl.querySelectorAll('button')].map((b) => b.textContent)).toContain('一時停止');
    expect(numEl.querySelector('button[type="submit"]')!.textContent).toBe('適用');
    expect(outsideEl.querySelectorAll('li')[1]!.textContent).toBe(
      'CanBridge (ブリッジ) → CAN_EXT: 実時間ロック',
    );

    // Resetting to null restores English defaults immediately
    setUiText(null);
    expect(statusEl.querySelector('.vsil-state')!.textContent).toBe('ready');
    expect(runEl.querySelector('button[data-action="start"]')!.textContent).toBe('Start');
    expect(numEl.querySelector('button[type="submit"]')!.textContent).toBe('Apply');
  });
});

describe('definePanel in real Chromium CustomElementRegistry', () => {
  it('hot-reloads function-based panels cleanly without NotSupportedError and cleans up subscriptions', () => {
    const front = fakeFront();
    front.variable('Engine.e.mode');
    const v = front.variableMap.get('Engine.e.mode')!;
    v.cell.set(
      viewOf({
        value: 1,
        text: 'RUN',
        info: {
          name: 'e.mode',
          type: 'enum',
          role: 'input',
          writable: true,
          builtin: false,
          unit: '',
          min: null,
          max: null,
          step: null,
          description: '',
          enum: [
            { name: 'STOP', value: 0 },
            { name: 'RUN', value: 1 },
          ],
        },
      }),
    );

    const tag = 'vsil-test-fn-hot-panel';
    const cleanups: string[] = [];

    const first = definePanel(tag, (ctx) => {
      const h = ctx.variable(0)!;
      const span = document.createElement('span');
      const render = () => {
        span.textContent = `v1:${h.get().enum_label}`;
      };
      render();
      h.subscribe(render);
      ctx.host.append(span);
      return () => cleanups.push('v1');
    });
    expect(first).toEqual({ tag, hotReloaded: false, external: false });

    type MutablePanelProps = {
      -readonly [K in keyof DashboardPanelProps]?: DashboardPanelProps[K];
    };
    const el = document.createElement(tag) as HTMLElement & MutablePanelProps;
    el.front = front;
    el.options = {};
    el.variables = [{ peer: 'Engine', name: 'e.mode' }];
    document.body.append(el);
    expect(el.textContent).toBe('v1:RUN');
    expect(v.cell.listeners.size).toBe(1);

    // Hot-reload the same tag with a new function implementation: no NotSupportedError, live instance re-mounts!
    const second = definePanel(tag, (ctx) => {
      const h = ctx.variable(0)!;
      const span = document.createElement('span');
      span.textContent = `v2:${h.get().enum_label}:${h.get().items.length}`;
      ctx.host.append(span);
      return () => cleanups.push('v2');
    });
    expect(second).toEqual({ tag, hotReloaded: true, external: false });
    expect(cleanups).toEqual(['v1']);
    expect(v.cell.listeners.size).toBe(0);
    expect(el.textContent).toBe('v2:RUN:2');

    el.remove();
    expect(cleanups).toEqual(['v1', 'v2']);
  });

  it('hot-reloads class-based HTMLElement panels in Chromium without Illegal constructor or NotSupportedError', () => {
    const front = fakeFront();
    const tag = 'vsil-test-cls-hot-panel';
    const lifecycle: string[] = [];

    class PanelV1 extends HTMLElement {
      options?: Record<string, unknown>;
      connectedCallback(): void {
        lifecycle.push('v1:connect');
        this.textContent = `cls-v1:${String(this.options?.['label'] ?? '')}`;
      }
      disconnectedCallback(): void {
        lifecycle.push('v1:disconnect');
      }
    }
    class PanelV2 extends HTMLElement {
      options?: Record<string, unknown>;
      connectedCallback(): void {
        lifecycle.push('v2:connect');
        this.textContent = `cls-v2:${String(this.options?.['label'] ?? '')}`;
      }
      disconnectedCallback(): void {
        lifecycle.push('v2:disconnect');
      }
    }

    expect(definePanel(tag, PanelV1)).toEqual({ tag, hotReloaded: false, external: false });
    type MutablePanelProps = {
      -readonly [K in keyof DashboardPanelProps]?: DashboardPanelProps[K];
    };
    const el = document.createElement(tag) as HTMLElement & MutablePanelProps;
    el.front = front;
    el.options = { label: 'RPM' };
    el.variables = [];
    document.body.append(el);
    expect(el.textContent).toBe('cls-v1:RPM');

    expect(definePanel(tag, PanelV2)).toEqual({ tag, hotReloaded: true, external: false });
    expect(el.textContent).toBe('cls-v2:RPM');
    expect(lifecycle).toEqual(['v1:connect', 'v1:disconnect', 'v2:connect']);

    el.remove();
    expect(lifecycle).toEqual(['v1:connect', 'v1:disconnect', 'v2:connect', 'v2:disconnect']);
  });

  it('upgrades pre-existing properties set before definePanel() registers the tag in Chromium (B-4c / B7)', () => {
    const front = fakeFront();
    const tag = 'vsil-test-preupgrade-panel';

    // Create and populate the element BEFORE definePanel() defines the custom element.
    type MutablePanelProps = {
      -readonly [K in keyof DashboardPanelProps]?: DashboardPanelProps[K];
    };
    const el = document.createElement(tag) as HTMLElement & MutablePanelProps;
    el.front = front;
    el.options = { title: 'BeforeDefine' };
    el.variables = [{ peer: 'Engine', name: 'e.rpm' }];
    document.body.append(el);

    const seenTitles: unknown[] = [];
    let seenVarsLen = -1;
    let seenHasFront = false;

    definePanel<{ title?: string }>(tag, (ctx) => {
      seenTitles.push(ctx.options.title);
      seenVarsLen = ctx.variables.length;
      seenHasFront = ctx.front === front;
      return {
        update(next) {
          seenTitles.push(next.options.title);
        },
      };
    });

    expect(seenHasFront).toBe(true);
    expect(seenVarsLen).toBe(1);
    expect(seenTitles).toEqual(['BeforeDefine']);

    // Subsequent property writes invoke setters rather than being shadowed.
    el.options = { title: 'AfterDefine' };
    expect(seenTitles).toEqual(['BeforeDefine', 'AfterDefine']);

    el.remove();
  });
});
