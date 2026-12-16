// Real-Front + real Chromium browser verification of PR 5b U1 (6 write elements + <vsil-bus-gates>)
// and U2 (<vsil-momentary> release guarantee & release_unconfirmed).
// Zero fakeFront() mocks for write lifecycle: all write state derives from real createFront + VariableBinder + bindRange + createMomentary.
import { settle } from '../testing/elements-harness';
import { ActionError, createFront } from '../index';
import type { Front } from '../index';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import {
  RUNNING_STATE,
  createStreamDeliver,
  makeOperationMsg,
  makeStateEventMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from '../testing/variables-harness';
import './index';
import type { WriteOutcome, WriteQueuedInfo } from './index';

const PAUSED_STATE = {
  ...RUNNING_STATE,
  seq: 6,
  rev: 6,
  paused: true,
  paused_at_ms: 100,
  allowed: {
    ...RUNNING_STATE.allowed,
    pause: { ok: true, reason: null, message: null, caution: null },
    resume: { ok: true, reason: null, message: null, caution: null },
    step: { ok: true, reason: null, message: null, caution: null, min_ms: 10, max_ms: 5000 },
  },
};

const openFronts: Front[] = [];

interface LiveRig {
  front: Front;
  http: FakeHttp;
  sockets: FakeWebSockets;
  deliver: (...messages: Record<string, unknown>[]) => Promise<void>;
  pushValues: (
    values: Record<string, Record<string, number | boolean | string>>,
    simMs?: number,
    runId?: string | number,
    paused?: boolean,
  ) => Promise<void>;
  switchRun: (nextRunId: number, nextInstance?: string, launcherState?: object) => Promise<void>;
}

const DEFAULT_PEERS = [
  {
    name: 'Engine',
    connected: true,
    variables: [
      makeVarDef('e.throttle', { type: 'real', min: 0, max: 100, step: 1, unit: '%' }),
      makeVarDef('e.rpm', { type: 'real', min: 0, max: 6000, step: 10, unit: 'rpm' }),
      makeVarDef('e.mode', {
        type: 'enum',
        enum: [
          { name: 'Off', value: 0 },
          { name: 'Eco', value: 1 },
          { name: 'Sport', value: 2 },
        ],
      }),
      makeVarDef('e.enable', { type: 'bool' }),
      makeVarDef('e.horn', { type: 'bool' }),
      makeVarDef('ecu.connected', { type: 'bool', builtin: true }),
      makeVarDef('ecu.bus.CAN1.connected', { type: 'bool', builtin: true }),
      makeVarDef('ecu.bus.CAN1.tx', { type: 'bool', builtin: true }),
      makeVarDef('ecu.bus.CAN1.rx', { type: 'bool', builtin: true }),
    ],
  },
];

async function openRig(
  opts: {
    runId?: number;
    instance?: string;
    launcherState?: object;
    peers?: typeof DEFAULT_PEERS;
  } = {},
): Promise<LiveRig> {
  let activeRunId = opts.runId ?? 1;
  let activeInstance = opts.instance ?? 'inst-a';
  const peers = opts.peers ?? DEFAULT_PEERS;
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  const front = createFront({
    baseUrl: 'http://127.0.0.1:8080',
    http: http.transport,
    socket: sockets.factory,
    onError: (error) => {
      throw error;
    },
  });
  openFronts.push(front);
  front.low.connect();
  sockets.last().open();
  const deliver = createStreamDeliver(() => sockets.last());

  const deliverHello = async (runId: number, instance: string, launcherState: object) => {
    await deliver(
      makeVarHello(
        makeVarSession(runId, {
          launcher_state: launcherState,
          result: null,
          variables: makeVariablesSummary(peers),
        }),
        { instance },
      ),
      makeSynced(runId),
    );
  };

  await deliverHello(activeRunId, activeInstance, opts.launcherState ?? RUNNING_STATE);

  const pushValues = async (
    values: Record<string, Record<string, number | boolean | string>>,
    simMs = 100,
    runId: string | number = activeRunId,
    paused = false,
  ) => {
    const watchIds = new Set<number>();
    for (const raw of sockets.last().sent) {
      const msg = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
        type?: string;
        id?: number;
      };
      if (msg.type === 'watch' && typeof msg.id === 'number') watchIds.add(msg.id);
      if (msg.type === 'unwatch' && typeof msg.id === 'number') watchIds.delete(msg.id);
    }
    if (watchIds.size === 0) watchIds.add(1);
    const wrapped: Record<
      string,
      { sample_ms: number; values: Record<string, number | boolean | string> }
    > = {};
    for (const [peer, vars] of Object.entries(values)) {
      wrapped[peer] = { sample_ms: simMs, values: vars };
    }
    await deliver(...[...watchIds].map((id) => makeValuesMsg(id, simMs, paused, wrapped, runId)));
  };

  const switchRun = async (
    nextRunId: number,
    nextInstance = activeInstance,
    launcherState: object = RUNNING_STATE,
  ) => {
    activeRunId = nextRunId;
    activeInstance = nextInstance;
    await deliverHello(nextRunId, nextInstance, launcherState);
  };

  return { front, http, sockets, deliver, pushValues, switchRun };
}

async function mountPart<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  front: Front,
  attrs: Record<string, string>,
  parent: HTMLElement = document.body,
): Promise<HTMLElementTagNameMap[K]> {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  (el as HTMLElement & { client: Front | null }).client = front;
  parent.append(el);
  await settle();
  return el;
}

afterEach(() => {
  while (openFronts.length > 0) {
    openFronts.pop()!.close();
  }
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('PR 5b U1 write elements', () => {
  it('<vsil-slider> commit-on input/change, pointerup->change pin, and same-run_id instance switch', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const inputSlider = await mountPart('vsil-slider', rig.front, {
      variable: 'Engine.e.throttle',
      'commit-on': 'input',
    });
    await rig.pushValues({ Engine: { 'e.throttle': 10 } });
    const input = inputSlider.querySelector('input')!;

    // Continuous drag with commit-on="input" sends first immediately, coalesces 35/50/75 into 75.
    input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    for (const v of ['25', '35', '50', '75']) {
      input.value = v;
      input.dispatchEvent(new Event('input'));
    }
    const req1 = rig.http.expectOne('api/write');
    expect((req1.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.throttle': 25 },
    });
    expect(inputSlider.dataset['writeStatus']).toBe('sending');
    req1.flush({ run_id: '1', operation: 1 });
    await settle();
    const req2 = rig.http.expectOne('api/write');
    expect((req2.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.throttle': 75 },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await settle();
    // Out-of-bounds pointerup on window ends gesture; trailing change for same value 75 does not duplicate HTTP.
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    input.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    inputSlider.remove();

    // Default commit-on="change": pointerdown+input on Run 1 -> switch to Run 2 -> pointerup+change sends 0 HTTP to Run 2!
    const changeSlider = await mountPart('vsil-slider', rig.front, {
      variable: 'Engine.e.throttle',
    });
    expect(changeSlider.commitOn).toBe('change');
    const cInput = changeSlider.querySelector('input')!;
    cInput.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 0 }));
    cInput.value = '60';
    cInput.dispatchEvent(new Event('input'));
    rig.http.expectNone('api/write');
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.throttle': 15 } }, 10, 2);
    cInput.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }));
    cInput.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(cInput.value).toBe('15');

    // Microtask window between pointerup and trailing change (before setTimeout(0) expires):
    // pin stays on Run 2 inst-a even if target flips synchronously before change fires.
    cInput.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 20, button: 0 }));
    cInput.value = '65';
    cInput.dispatchEvent(new Event('input'));
    cInput.dispatchEvent(new PointerEvent('pointerup', { pointerId: 20 }));
    await Promise.resolve(); // microtask between pointerup and change
    cInput.dispatchEvent(new Event('change'));
    const reqPin = rig.http.expectOne('api/write');
    expect(reqPin.request.body as { writes: unknown; instance?: string }).toMatchObject({
      writes: { Engine: { 'e.throttle': 65 } },
      instance: 'inst-a',
    });
    reqPin.flush({ run_id: '2', operation: 99 });
    await settle();

    // Same run_id=2 but DIFFERENT instance ('inst-a' -> 'inst-b') mid-drag -> 0 HTTP to inst-b!
    cInput.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 0 }));
    cInput.value = '85';
    cInput.dispatchEvent(new Event('input'));
    await rig.switchRun(2, 'inst-b');
    await rig.pushValues({ Engine: { 'e.throttle': 20 } }, 20, 2);
    cInput.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3 }));
    cInput.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(cInput.value).toBe('20');

    // New drag on inst-b succeeds cleanly!
    cInput.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, button: 0 }));
    cInput.value = '45';
    cInput.dispatchEvent(new Event('input'));
    cInput.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4 }));
    cInput.dispatchEvent(new Event('change'));
    const req3 = rig.http.expectOne('api/write');
    expect((req3.request.body as { writes: unknown; instance?: string }).writes).toEqual({
      Engine: { 'e.throttle': 45 },
    });
    expect((req3.request.body as { instance?: string }).instance).toBe('inst-b');
    req3.flush({ run_id: '2', operation: 1 });
    await settle();
  });

  it('<vsil-number> discards draft on run/instance switch and preserves pin across submit blur', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-number', rig.front, { variable: 'Engine.e.rpm' });
    await rig.pushValues({ Engine: { 'e.rpm': 1000 } });
    const form = part.querySelector('form')!;
    const input = part.querySelector('input')!;
    const submit = part.querySelector('button')!;

    // 1. Draft edited on Run 1, user presses submit button (blur -> submit), run switches to Run 2 before submit fires -> 0 HTTP.
    input.focus();
    input.value = '3500';
    input.dispatchEvent(new Event('input'));
    submit.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    input.dispatchEvent(new FocusEvent('blur', { relatedTarget: submit }));
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.rpm': 1200 } }, 10, 2);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    rig.http.expectNone('api/write');
    expect(input.value).toBe('1200');

    // 2. Draft cleared to empty string on inst-a -> same run_id different instance 'inst-b' -> submit sends 0 HTTP (never '' or 0).
    input.focus();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await rig.switchRun(2, 'inst-b');
    await rig.pushValues({ Engine: { 'e.rpm': 1500 } }, 20, 2);
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    rig.http.expectNone('api/write');
    expect(input.value).toBe('1500');

    // 3. Fresh edit on inst-b succeeds.
    input.value = '2200';
    input.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    const req = rig.http.expectOne('api/write');
    expect(req.request.body as { writes: unknown; instance?: string }).toMatchObject({
      writes: { Engine: { 'e.rpm': 2200 } },
      instance: 'inst-b',
    });
    req.flush({ run_id: '2', operation: 1 });
    await settle();

    // 4. Draft blurred on inst-b -> run switches to Run 3 -> after tick expires invalidation, direct submit on Run 3 succeeds.
    input.focus();
    input.value = '3100';
    input.dispatchEvent(new Event('input'));
    input.blur();
    await rig.switchRun(3, 'inst-b');
    await rig.pushValues({ Engine: { 'e.rpm': 1800 } }, 30, 3);
    expect(input.value).toBe('1800');
    await vi.runAllTimersAsync();
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    const reqRun3 = rig.http.expectOne('api/write');
    expect(reqRun3.request.body as { writes: unknown; instance?: string }).toMatchObject({
      writes: { Engine: { 'e.rpm': 1800 } },
      instance: 'inst-b',
    });
    reqRun3.flush({ run_id: '3', operation: 1 });
    await settle();
  });

  it('<vsil-select> pins native popup without pointerup and allows idle change', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-select', rig.front, { variable: 'Engine.e.mode' });
    await rig.pushValues({ Engine: { 'e.mode': 0 } });
    const select = part.querySelector('select')!;

    // Native popup opened via pointerdown (no pointerup arrives when user picks option in OS popup) -> run switches A->B -> change sends 0 HTTP!
    select.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 1 } }, 10, 2);
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(select.value).toBe('1');

    // Idle assistive change (no prior pointerdown/focus) succeeds on Run 2.
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    const req = rig.http.expectOne('api/write');
    expect(req.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.mode': 2 } },
    });
    req.flush({ run_id: '2', operation: 1 });
    await settle();

    // Escape dismiss clears an open popup pin so a subsequent idle change on Run 3 succeeds.
    select.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 0 }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }));
    await rig.switchRun(3, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 20, 3);
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    const reqEsc = rig.http.expectOne('api/write');
    expect(reqEsc.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.mode': 1 } },
    });
    reqEsc.flush({ run_id: '3', operation: 1 });
    await settle();

    // Held ArrowDown auto-repeat stays pinned to Run 3; once Run 4 arrives mid-hold, repeat changes send 0 HTTP until keyup.
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    rig.http.expectOne('api/write').flush({ run_id: '3', operation: 2 });
    await settle();
    await rig.switchRun(4, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 30, 4);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: true }));
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(select.value).toBe('0');
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown' }));
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    const reqAfterRelease = rig.http.expectOne('api/write');
    expect(reqAfterRelease.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.mode': 2 } },
    });
    reqAfterRelease.flush({ run_id: '4', operation: 1 });
    await settle();
  });

  it('write button pinning resists secondary pointerup, active pointercancel, and pointer+key chord release', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const wr = await mountPart('vsil-write', rig.front, {
      variable: 'Engine.e.enable',
      value: 'true',
    });
    await rig.pushValues({ Engine: { 'e.enable': false } });
    const btn = wr.querySelector('button')!;

    // 1. Secondary pointer up/cancel does not clear primary pointer pin across Run 1 -> Run 2.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', button: 0 }),
    );
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'touch', button: 0 }),
    );
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, pointerType: 'touch' }));
    await vi.runAllTimersAsync();
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 10, 2);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch' }));
    btn.click();
    rig.http.expectNone('api/write');
    await vi.runAllTimersAsync();

    // 2. Active pointercancel invalidates the press so a trailing click sends 0 HTTP.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 3, pointerType: 'touch', button: 0 }),
    );
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 3, pointerType: 'touch' }));
    btn.click();
    rig.http.expectNone('api/write');
    await vi.runAllTimersAsync();

    // 3. Chord press (pointer held + Enter click) keeps pin invalidated while pointer remains held,
    //    then expires cleanly once pointer is released so the next press succeeds on Run 2.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 4, pointerType: 'mouse', button: 0 }),
    );
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    btn.click();
    const req1 = rig.http.expectOne('api/write');
    req1.flush({ run_id: '2', operation: 1 });
    await settle();
    btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    await rig.switchRun(3, 'inst-a');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 20, 3);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4, pointerType: 'mouse' }));
    btn.click();
    rig.http.expectNone('api/write');
    await vi.runAllTimersAsync();

    // Fresh click after chord expiration succeeds on Run 3.
    btn.click();
    const req2 = rig.http.expectOne('api/write');
    expect(req2.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.enable': true } },
    });
    req2.flush({ run_id: '3', operation: 1 });
    await settle();
  });

  it('<vsil-switch>, <vsil-write quiet>, and <vsil-bus-gates> pin press->click across instance switch', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const sw = await mountPart('vsil-switch', rig.front, { variable: 'Engine.e.enable' });
    const wr = await mountPart('vsil-write', rig.front, {
      variable: 'Engine.e.enable',
      value: 'true',
      quiet: 'scenario-running',
    });
    const bg = await mountPart('vsil-bus-gates', rig.front, {});
    await rig.pushValues({
      Engine: {
        'e.enable': false,
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
    });

    const swBtn = sw.querySelector('button')!;
    const wrBtn = wr.querySelector('button')!;
    const bgBtn = bg.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;

    // Start press on Run 1 inst-a for all three controls.
    swBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    wrBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    bgBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 0 }));

    // Switch to same run_id=1 on DIFFERENT instance 'inst-b' before click fires -> 0 HTTP!
    await rig.switchRun(1, 'inst-b');
    await rig.pushValues({
      Engine: {
        'e.enable': false,
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
    });
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    swBtn.click();
    wrBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));
    wrBtn.click();
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }));
    bgBtn.click();
    rig.http.expectNone('api/write');

    // Legitimate idle click on <vsil-write> succeeds on inst-b.
    wrBtn.click();
    const req1 = rig.http.expectOne('api/write');
    expect(req1.request.body as { instance?: string; writes: unknown }).toMatchObject({
      instance: 'inst-b',
      writes: { Engine: { 'e.enable': true } },
    });
    req1.flush({ run_id: '1', operation: 1 });
    await settle();
    await rig.deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 150 }, '1', 'Engine'));
    // quiet="scenario-running" hides matching non-quiet reason visually while keeping accessible text.
    await rig.deliver(
      makeStateEventMsg(
        {
          ...RUNNING_STATE,
          seq: 15,
          rev: 15,
          scenario: true,
          allowed: {
            ...RUNNING_STATE.allowed,
            write: {
              ok: false,
              reason: 'scenario-running',
              message: 'A scenario is running.',
              caution: null,
            },
          },
        },
        1,
      ),
    );
    const wrNote = wr.querySelector<HTMLElement>('.vsil-note')!;
    expect(wr.dataset['reason']).toBe('scenario-running');
    expect(wrNote.hidden).toBe(true);
    expect(wrNote.textContent).toBe('A scenario is running.');
    await rig.deliver(makeStateEventMsg({ ...RUNNING_STATE, seq: 16, rev: 16 }, 1));

    // Legitimate press+click on <vsil-bus-gates> succeeds on inst-b.
    const li = bg.querySelector('li')!;
    const liveBgBtn = bg.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    expect([
      li.dataset['canWrite'],
      li.dataset['reason'],
      liveBgBtn.getAttribute('aria-disabled'),
    ]).toEqual(['true', undefined, 'false']);
    liveBgBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 0 }));
    liveBgBtn.click();
    await settle();
    expect([li.dataset['writeStatus'], li.querySelector('.vsil-note')?.textContent]).toEqual([
      'sending',
      'writing…',
    ]);
    const req2 = rig.http.expectOne('api/write');
    expect(req2.request.body as { instance?: string; writes: unknown }).toMatchObject({
      instance: 'inst-b',
      writes: {
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
      },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await settle();
  });

  it('paused queued, WS disconnect unknown + no-revert resync, and compound stepAndRead exclusion', async () => {
    vi.useFakeTimers();
    const rig = await openRig({ launcherState: PAUSED_STATE });
    const part = await mountPart('vsil-write', rig.front, {
      variable: 'Engine.e.throttle',
      value: '55',
    });
    await rig.pushValues({ Engine: { 'e.throttle': 10 } }, 100, 1, true);

    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    // 1. Paused write -> queued (NOT run-paused error!), then applies once simulation advances.
    part.querySelector('button')!.click();
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 10 });
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(queued).toEqual([
      { run_id: '1', seq: 10, peer: 'Engine', name: 'e.throttle', value: 55 },
    ]);
    expect(results).toEqual([]);

    await rig.deliver(
      makeOperationMsg(10, 'applied', true, { applied_at_ms: 150, late: false }, '1', 'Engine'),
    );
    expect(part.dataset['writeStatus']).toBe('applied');
    expect(results).toEqual([
      {
        ok: true,
        run_id: '1',
        seq: 10,
        peer: 'Engine',
        name: 'e.throttle',
        value: 55,
        applied_at_ms: 150,
        late: false,
      },
    ]);

    // 2. Queued write + WS disconnect -> unknown (preserving ActionError.operation), reconnect value resync does NOT revert unknown -> applied!
    part.querySelector('button')!.click();
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 11 });
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued');

    rig.sockets.last().close();
    await settle();
    expect(part.dataset['writeStatus']).toBe('unknown');
    expect(results).toHaveLength(2);
    expect(results[1]!.ok).toBe(false);
    if (!results[1]!.ok) {
      expect(results[1]!.phase).toBe('unknown');
      expect(results[1]!.error).toBeInstanceOf(ActionError);
      expect(results[1]!.error.outcome).toBe('unknown');
      expect(results[1]!.error.operation).toMatchObject({ run_id: '1', seq: 11 });
    }

    // Reconnect on same run and deliver new observed value 55 -> value resyncs, but writeStatus MUST NOT flip to 'applied'!
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(1, {
          launcher_state: PAUSED_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(1),
    );
    await rig.pushValues({ Engine: { 'e.throttle': 55 } }, 200, 1, true);
    expect(part.dataset['writeStatus']).not.toBe('applied');

    // 3. Compound stepAndRead active -> slider write is refused with 0 HTTP and NOT auto-pumped after step finishes.
    const slider = await mountPart('vsil-slider', rig.front, { variable: 'Engine.e.throttle' });
    const run = rig.front.run.current()!;
    const stepPromise = run.stepAndRead({ stepMs: 20 });
    const sInput = slider.querySelector('input')!;
    sInput.value = '88';
    sInput.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');

    // Complete stepAndRead -> still zero auto-pumped api/write!
    await settle();
    const stepReq = rig.http.expectOne('api/runs/1/step-and-read');
    stepReq.flush({
      status: 'ok',
      instance: 'inst-a',
      run_id: '1',
      time_epoch: 2,
      all_writes_applied: true,
      time: {
        from_ms: 200,
        to_ms: 220,
        delta_ms: 20,
        from_ns: 200_000_000,
        to_ns: 220_000_000,
        initial_hold: false,
      },
      writes: {},
      readings: {},
      staged_writes: null,
      operation: null,
      error: null,
    });
    await stepPromise;
    await settle();
    rig.http.expectNone('api/write');
  });

  it('syncs data-write-status on same key while emitting events only on initiator', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const box = document.createElement('div');
    document.body.append(box);
    const slider = await mountPart(
      'vsil-slider',
      rig.front,
      { variable: 'Engine.e.throttle' },
      box,
    );
    const number = await mountPart(
      'vsil-number',
      rig.front,
      { variable: 'Engine.e.throttle' },
      box,
    );
    await rig.pushValues({ Engine: { 'e.throttle': 20 } });

    const sliderEvents: string[] = [];
    const numberEvents: string[] = [];
    const boxEvents: string[] = [];
    slider.addEventListener('vsil-write-queued', () => sliderEvents.push('queued'));
    slider.addEventListener('vsil-write-result', (e) =>
      sliderEvents.push(`result:${e.detail.ok ? 'ok' : e.detail.phase}`),
    );
    number.addEventListener('vsil-write-queued', () => numberEvents.push('queued'));
    number.addEventListener('vsil-write-result', (e) =>
      numberEvents.push(`result:${e.detail.ok ? 'ok' : e.detail.phase}`),
    );
    box.addEventListener('vsil-write-queued', (e) =>
      boxEvents.push(`queued:${(e.target as HTMLElement).localName}`),
    );
    box.addEventListener('vsil-write-result', (e) =>
      boxEvents.push(`result:${(e.target as HTMLElement).localName}`),
    );

    // Initiate write from <vsil-slider>
    const sInput = slider.querySelector('input')!;
    sInput.value = '65';
    sInput.dispatchEvent(new Event('change'));
    expect(slider.dataset['writeStatus']).toBe('sending');
    expect(number.dataset['writeStatus']).toBe('sending');

    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await settle();
    expect(slider.dataset['writeStatus']).toBe('queued');
    expect(number.dataset['writeStatus']).toBe('queued');
    expect(sliderEvents).toEqual(['queued']);
    expect(numberEvents).toEqual([]);
    expect(boxEvents).toEqual(['queued:vsil-slider']);

    await rig.deliver(
      makeOperationMsg(1, 'applied', true, { applied_at_ms: 140, late: false }, '1', 'Engine'),
    );
    expect(slider.dataset['writeStatus']).toBe('applied');
    expect(number.dataset['writeStatus']).toBe('applied');
    expect(sliderEvents).toEqual(['queued', 'result:ok']);
    expect(numberEvents).toEqual([]);
    expect(boxEvents).toEqual(['queued:vsil-slider', 'result:vsil-slider']);

    // Now initiate write from <vsil-number> -> only <vsil-number> emits, both sync data-write-status!
    const nInput = number.querySelector('input')!;
    nInput.value = '40';
    nInput.dispatchEvent(new Event('input'));
    number.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(slider.dataset['writeStatus']).toBe('sending');
    expect(number.dataset['writeStatus']).toBe('sending');

    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await settle();
    await rig.deliver(
      makeOperationMsg(2, 'applied', true, { applied_at_ms: 180, late: false }, '1', 'Engine'),
    );
    expect(slider.dataset['writeStatus']).toBe('applied');
    expect(number.dataset['writeStatus']).toBe('applied');
    expect(sliderEvents).toEqual(['queued', 'result:ok']);
    expect(numberEvents).toEqual(['queued', 'result:ok']);
    expect(boxEvents).toEqual([
      'queued:vsil-slider',
      'result:vsil-slider',
      'queued:vsil-number',
      'result:vsil-number',
    ]);
  });
});

describe('PR 5b U2 momentary', () => {
  it('shares pinned T across multi-source refcount, sends single OFF, blocks re-press, deduplicates unmount', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-momentary', rig.front, {
      variable: 'Engine.e.horn',
      label: 'Horn',
    });
    await rig.pushValues({ Engine: { 'e.horn': false } });
    const btn = part.querySelector('button')!;

    // 1. Multi-source press (pointer + Space): releasing pointer while Space is held sends 0 OFF.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    const onReq1 = rig.http.expectOne('api/write');
    expect((onReq1.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.horn': true },
    });
    onReq1.flush({ run_id: '1', operation: 1 });
    await settle();

    btn.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
    rig.http.expectNone('api/write');
    btn.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    rig.http.expectNone('api/write'); // Space is still holding it!

    // Final release via Space keyup + overlapping blur sends exactly ONE OFF.
    btn.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }));
    btn.dispatchEvent(new FocusEvent('blur'));
    const offReq1 = rig.http.expectOne('api/write');
    expect((offReq1.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.horn': false },
    });

    // Re-press before OFF ack is refused (0 HTTP).
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0 }),
    );
    rig.http.expectNone('api/write');
    offReq1.flush({ run_id: '1', operation: 2 });
    await settle();

    // 2. Release BEFORE ON HTTP ack -> after ON ack succeeds, sends OFF once; overlapping unmount does not double-send.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 3, pointerType: 'mouse', button: 0 }),
    );
    const onReq2 = rig.http.expectOne('api/write');
    btn.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 3, pointerType: 'mouse', button: 0 }),
    );
    btn.dispatchEvent(new FocusEvent('blur'));
    rig.http.expectNone('api/write'); // waits for ON ack first
    onReq2.flush({ run_id: '1', operation: 3 });
    await settle();
    const offReq2 = rig.http.expectOne('api/write');
    expect((offReq2.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.horn': false },
    });
    part.remove();
    rig.http.expectNone('api/write'); // unmount does not double-send OFF
    offReq2.flush({ run_id: '1', operation: 4 });
    await settle();
  });

  it('sets release_unconfirmed on disconnect/keepalive, preserves across varType, 0 OFF to new target', async () => {
    vi.useFakeTimers();
    // Start with unknown varType (variable absent from initial schema? No, start with bool then update metadata, or disconnect while pressed)
    const rig = await openRig({
      peers: [
        {
          name: 'Engine',
          connected: true,
          variables: [makeVarDef('e.horn', { type: 'bool' })],
        },
      ],
    });
    const part = await mountPart('vsil-momentary', rig.front, {
      variable: 'Engine.e.horn',
      label: 'Horn',
    });
    const btn = part.querySelector('button')!;

    // Press and confirm ON, then drop WebSocket while held -> release cannot be guaranteed!
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await settle();
    expect(part.dataset['pressed']).toBe('true');

    rig.sockets.last().close();
    await settle();
    expect(part.dataset['releaseUnconfirmed']).toBe('true');
    expect(part.dataset['writeStatus']).toBe('unknown');
    expect(part.querySelector<HTMLElement>('.vsil-note')!.hidden).toBe(false);
    expect(part.querySelector<HTMLElement>('.vsil-note')!.textContent).toContain(
      'release was not confirmed',
    );

    // Reconnecting on SAME run/instance must NOT send compensating OFF and must NOT wipe release_unconfirmed even if variable metadata type changes!
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(1, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary([
            {
              name: 'Engine',
              connected: true,
              variables: [makeVarDef('e.horn', { type: 'integer', min: 0, max: 1 })],
            },
          ]),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(1),
    );
    rig.http.expectNone('api/write');
    expect(part.dataset['releaseUnconfirmed']).toBe('true');

    // Switching to a NEW run must send ZERO OFF to the new target (and clears old run's unconfirmed flag).
    await rig.switchRun(2, 'inst-a');
    rig.http.expectNone('api/write');

    // pagehide best-effort keepalive does NOT claim confirmed delivery while keepalive HTTP is unanswered.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0 }),
    );
    rig.http.expectOne('api/write').flush({ run_id: '2', operation: 1 });
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    const keepaliveReq = rig.http.expectOne('api/write');
    expect(keepaliveReq.request.keepalive).toBe(true);
    expect(part.dataset['releaseUnconfirmed']).toBe('true');
  });
});
