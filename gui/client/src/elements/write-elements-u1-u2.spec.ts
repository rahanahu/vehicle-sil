import { createFrontWithTransport } from '../front';
import { getLowClient } from '../front-low';
import { scope } from './test-scope';
// Real-Front + real Chromium browser verification of PR 5b U1 (6 write elements + <vsil-bus-gates>)
// and U2 (<vsil-momentary> release guarantee & release_unconfirmed).
// Zero fakeFront() mocks for write lifecycle: all write state derives from real createFront + VariableBinder + bindRange + createMomentary.
import { userEvent } from 'vitest/browser';
import { settle } from '../testing/elements-harness';
import { ActionError } from '../index';
import type { Front } from '../index';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import {
  RUNNING_STATE,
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

const mouseClick = (control: HTMLButtonElement, pointerId: number) =>
  control.dispatchEvent(new PointerEvent('click', { pointerId, pointerType: 'mouse', detail: 1 }));

const openFronts: Front[] = [];

interface LiveRig {
  front: Front;
  http: FakeHttp;
  sockets: FakeWebSockets;
  deliver: (...messages: Record<string, unknown>[]) => Promise<void>;
  /** Sends WS messages with proper stream_seq and flushes microtasks only (zero timer advance). */
  deliverMicrotask: (...messages: Record<string, unknown>[]) => Promise<void>;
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
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8080',
    http: http.transport,
    socket: sockets.factory,
    onError: (error) => {
      throw error;
    },
  });
  openFronts.push(front);
  getLowClient(front).connect();
  sockets.last().open();
  let nextMicroSeq = 1;
  const rawDeliver = async (...messages: Record<string, unknown>[]) => {
    const sequencedTypes = new Set([
      'hello',
      'runtime',
      'allowed',
      'event',
      'synced',
      'session',
      'variables',
      'operation',
      'availability',
    ]);
    for (const message of messages) {
      if (
        !('stream_seq' in message) &&
        typeof message['type'] === 'string' &&
        sequencedTypes.has(message['type'])
      ) {
        sockets.last().send({ ...message, stream_seq: nextMicroSeq++ });
      } else {
        sockets.last().send(message);
      }
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  const deliverWithTimers = async (...messages: Record<string, unknown>[]) => {
    await rawDeliver(...messages);
    await vi.advanceTimersByTimeAsync(100);
  };

  const deliverHello = async (runId: number, instance: string, launcherState: object) => {
    await deliverWithTimers(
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
    await deliverWithTimers(
      ...[...watchIds].map((id) => makeValuesMsg(id, simMs, paused, wrapped, runId)),
    );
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

  return {
    front,
    http,
    sockets,
    deliver: deliverWithTimers,
    deliverMicrotask: rawDeliver,
    pushValues,
    switchRun,
  };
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

  it.each([true, false])(
    'discards a slider drag on replacement (sample received: %s)',
    async (sampled) => {
      vi.useFakeTimers();
      const rig = await openRig();
      const slider = await mountPart('vsil-slider', rig.front, { variable: 'Engine.e.throttle' });
      if (sampled) await rig.pushValues({ Engine: { 'e.throttle': 81 } });
      const input = slider.querySelector('input')!;
      if (sampled) expect(input.value).toBe('81');
      input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }));
      input.value = '68';
      input.dispatchEvent(new Event('input'));
      expect(input.hidden).toBe(false);
      expect(input.disabled).toBe(false);
      const next = { incarnation: 'inc-2', connection_id: 4 };
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeVariablesSummary([{ ...DEFAULT_PEERS[0], ...next }]),
      });
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
      input.dispatchEvent(new Event('change'));
      expect(input.hidden).toBe(true);
      expect(input.disabled).toBe(true);
      input.dispatchEvent(new Event('change'));
      rig.http.expectNone('api/write');

      await rig.pushValues({ Engine: { 'e.throttle': 12 } }, 200);
      expect(input.hidden).toBe(false);
      expect(input.disabled).toBe(false);
      expect(input.value).toBe('12');
      input.value = '13';
      input.dispatchEvent(new Event('change'));
      const req = rig.http.expectOne('api/write');
      expect(req.request.body).toMatchObject({
        writes: { Engine: { 'e.throttle': 13 } },
        targets: { Engine: next },
      });
      req.flush({ run_id: '1', operation: 1 });
      await settle();
    },
  );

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

  it('write button pins mouse press and blocks the trailing mouse click of a pointer+key chord', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const wr = await mountPart('vsil-write', rig.front, {
      variable: 'Engine.e.enable',
      value: 'true',
    });
    await rig.pushValues({ Engine: { 'e.enable': false } });
    const btn = wr.querySelector('button')!;

    // A direct mouse gesture begun on Run 1 must not write to Run 2.
    btn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, pointerType: 'mouse' }));
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 10, 2);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4, pointerType: 'mouse' }));
    mouseClick(btn, 4);
    rig.http.expectNone('api/write');

    btn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, pointerType: 'mouse' }));
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 4, pointerType: 'mouse' }));
    mouseClick(btn, 4);
    rig.http.expectNone('api/write');

    // The keyboard activation consumes the chord before the trailing mouse click.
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
    mouseClick(btn, 4);
    rig.http.expectNone('api/write');

    // A fresh standalone click succeeds on Run 3.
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
    const values = {
      Engine: {
        'e.enable': false,
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
    };
    await rig.pushValues(values);

    const swBtn = sw.querySelector('button')!;
    const wrBtn = wr.querySelector('button')!;
    const bgBtn = bg.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;

    // Start the Switch mouse press and the Write Space press on Run 1 inst-a.
    swBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse' }));
    wrBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));

    // Switch to same run_id=1 on DIFFERENT instance 'inst-b' before click fires -> 0 HTTP!
    await rig.switchRun(1, 'inst-b');
    await rig.pushValues(values);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    mouseClick(swBtn, 1);
    wrBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));
    wrBtn.click();
    rig.http.expectNone('api/write');

    // Exercise the gate in a separate mouse gesture across another instance change.
    bgBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse' }));
    await rig.switchRun(1, 'inst-a');
    await rig.pushValues(values);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, pointerType: 'mouse' }));
    mouseClick(bgBtn, 2);
    rig.http.expectNone('api/write');
    await rig.switchRun(1, 'inst-b');
    await rig.pushValues(values);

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
    liveBgBtn.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 3, pointerType: 'mouse' }),
    );
    liveBgBtn.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, pointerType: 'mouse' }));
    mouseClick(liveBgBtn, 3);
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

  it('releases write IDs before unmount and emits one result on reentrant retry', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const attrs = { variable: 'Engine.e.enable' };
    // B renders its enabled state before A's result handler re-enters it.
    const b = await mountPart('vsil-switch', rig.front, attrs);
    const a = await mountPart('vsil-switch', rig.front, attrs);
    await rig.pushValues({ Engine: { 'e.enable': false } });
    const events: string[] = [];
    for (const [part, id] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      part.addEventListener('vsil-write-queued', () => events.push(id + ' queued'));
      part.addEventListener('vsil-write-result', (e) => {
        events.push(id + (e.detail.ok ? ' applied' : ' refused'));
        if (!e.detail.ok && part === a) b.querySelector('button')!.click();
      });
    }
    // Observe the real per-binding sets without exposing any production diagnostics.
    const registries = new Set<Set<unknown>>();
    const original = Set.prototype.add;
    const spy = vi.spyOn(Set.prototype, 'add').mockImplementation(function (
      this: Set<unknown>,
      id: unknown,
    ) {
      if (typeof id === 'symbol' && id.description === 'write-call')
        original.call(registries, this);
      return original.call(this, id);
    });
    try {
      a.querySelector('button')!.click();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
      await settle();
      await rig.deliver(
        makeOperationMsg(1, 'applied', true, { applied_at_ms: 140, late: false }, '1', 'Engine'),
      );
      a.querySelector('button')!.click();
      rig.http
        .expectOne('api/write')
        .flush({ error: 'refused' }, { status: 409, statusText: 'Conflict' });
      await settle();
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
      await settle();
      await rig.deliver(
        makeOperationMsg(2, 'applied', true, { applied_at_ms: 180, late: false }, '1', 'Engine'),
      );
      expect(events).toEqual(['a queued', 'a applied', 'a refused', 'b queued', 'b applied']);
      expect([...registries].map((set) => set.size)).toEqual([0, 0]);
      a.querySelector('button')!.click();
      const held = rig.http.expectOne('api/write');
      expect([...registries].map((set) => set.size)).toEqual([1, 0]);
      a.remove();
      await settle();
      expect([...registries].map((set) => set.size)).toEqual([0, 0]);
      held.flush({ error: 'refused' }, { status: 409, statusText: 'Conflict' });
      await settle();
      expect(events).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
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

  it('front-range: preserves pendingCommitPin across pointerup->microtask Run A->B (can_write false->true)->change, blocks standalone repeat key, and enforces linkGen across same-run reconnect', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const changeSlider = await mountPart('vsil-slider', rig.front, {
      variable: 'Engine.e.throttle',
      'commit-on': 'change',
    });
    await rig.pushValues({ Engine: { 'e.throttle': 10 } });
    const input = changeSlider.querySelector('input')!;

    // 1. pointerup -> microtask Run A->B (transient can_write=false -> Run B can_write=true) -> trailing change sends 0 HTTP!
    input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    input.value = '60';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    // Deliver Run 1 ended (can_write=false) then Run 2 ready (can_write=true) via microtasks BEFORE setTimeout(0) fires!
    await rig.deliverMicrotask(
      makeVarHello(
        makeVarSession(1, {
          state: 'ended',
          launcher_state: {
            ...RUNNING_STATE,
            seq: 10,
            rev: 10,
            allowed: {
              ...RUNNING_STATE.allowed,
              write: { ok: false, reason: 'ended', message: 'ended', caution: null },
            },
          },
          result: { kind: 'stopped' },
          variables: makeVariablesSummary(DEFAULT_PEERS, 'ended'),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(1),
    );
    expect(rig.front.variable('Engine.e.throttle').get().can_write).toBe(false);
    await rig.deliverMicrotask(
      makeVarHello(
        makeVarSession(2, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(2),
    );
    expect(rig.front.variable('Engine.e.throttle').get().can_write).toBe(true);
    expect(rig.front.status.get().target).toEqual({ instance: 'inst-a', run_id: '2' });
    // Trailing change from Run 1 drag must NOT fall back to snapshotTarget() = Run 2!
    input.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    await vi.runAllTimersAsync();
    await rig.pushValues({ Engine: { 'e.throttle': 15 } }, 10, 2);
    expect(input.value).toBe('15');

    // 2. Standalone ev.repeat === true slider key (without prior non-repeat keydown) must NOT fall back to Run 2!
    const inputSlider = await mountPart('vsil-slider', rig.front, {
      variable: 'Engine.e.throttle',
      'commit-on': 'input',
    });
    const inEl = inputSlider.querySelector('input')!;
    expect(inEl.value).toBe('15');
    inEl.focus();
    inEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: true }));
    inEl.value = '16';
    inEl.dispatchEvent(new Event('input'));
    inEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));
    inEl.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(inEl.value).toBe('15');
    expect(document.activeElement).toBe(inEl);
    // Fresh non-repeat ArrowRight after release succeeds!
    inEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: false }));
    inEl.value = '16';
    inEl.dispatchEvent(new Event('input'));
    const reqKey = rig.http.expectOne('api/write');
    expect((reqKey.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.throttle': 16 },
    });
    reqKey.flush({ run_id: '2', operation: 1 });
    await settle();
    inEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));
    inEl.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    inputSlider.remove();

    // 3. WS disconnect -> reconnect to SAME (inst-a, run_id='2') invalidates trailing change via linkGen!
    input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 0 }));
    input.value = '70';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }));
    // Drop WS & reconnect synchronously to the exact same (inst-a, run_id='2') before setTimeout(0) clears pendingCommitPin
    rig.sockets.last().close();
    const prevSocketCount = rig.sockets.sockets.length;
    await Promise.resolve();
    // Advance reconnect backoff cleanly while keeping drag gesture across disconnect->reconnect tested via active pointer
    await vi.runAllTimersAsync();
    if (rig.sockets.sockets.length === prevSocketCount) {
      await vi.advanceTimersByTimeAsync(2000);
    }
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(2, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(2),
    );
    await rig.pushValues({ Engine: { 'e.throttle': 22 } }, 20, 2);

    // Hold pointer across WS disconnect->reconnect to SAME (inst-a, run_id='2'): input & trailing change send 0 HTTP!
    input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 0 }));
    input.value = '80';
    input.dispatchEvent(new Event('input'));
    rig.sockets.last().close();
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(2, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(2),
    );
    await rig.pushValues({ Engine: { 'e.throttle': 22 } }, 30, 2);
    input.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3 }));
    input.dispatchEvent(new Event('change'));
    rig.http.expectNone('api/write');
    expect(input.value).toBe('22');

    // Fresh drag after reconnect succeeds cleanly.
    input.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, button: 0 }));
    input.value = '44';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4 }));
    input.dispatchEvent(new Event('change'));
    const reqFresh = rig.http.expectOne('api/write');
    expect((reqFresh.request.body as { writes: unknown }).writes).toEqual({
      Engine: { 'e.throttle': 44 },
    });
    reqFresh.flush({ run_id: '2', operation: 2 });
    await settle();
  });

  it('<vsil-bus-gates> stays queued indefinitely while paused (no 10s timeout), terminates unknown on WS drop, and routes dotted peer through VariableBinder (run_id pin + stepAndRead exclusion)', async () => {
    vi.useFakeTimers();
    const DOTTED_PEERS = [
      {
        name: 'ECU.1',
        connected: true,
        variables: [
          makeVarDef('ecu.connected', { type: 'bool', builtin: true }),
          makeVarDef('ecu.bus.CAN1.connected', { type: 'bool', builtin: true }),
          makeVarDef('ecu.bus.CAN1.tx', { type: 'bool', builtin: true }),
          makeVarDef('ecu.bus.CAN1.rx', { type: 'bool', builtin: true }),
        ],
      },
    ];
    const rig = await openRig({ launcherState: PAUSED_STATE, peers: DOTTED_PEERS });
    const bg = await mountPart('vsil-bus-gates', rig.front, {});
    await rig.pushValues(
      {
        'ECU.1': {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': true,
        },
      },
      100,
      1,
      true,
    );

    const queuedEvents: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    bg.addEventListener('vsil-write-queued', (e) => queuedEvents.push(e.detail));
    bg.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    const li = bg.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const rxCutBtn = li.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;

    // 1. Paused write on dotted peer 'ECU.1': stays 'queued' past 30s (well beyond 10s WRITE_TIMEOUT_MS), then applies on WS operation!
    rxCutBtn.click();
    const req1 = rig.http.expectOne('api/write');
    expect(req1.request.body as { writes: unknown; instance?: string }).toMatchObject({
      instance: 'inst-a',
      writes: {
        'ECU.1': {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
      },
    });
    req1.flush({ run_id: '1', operation: 21 });
    await settle();
    expect(bg.dataset['writeStatus']).toBe('queued');
    expect(li.dataset['writeStatus']).toBe('queued');
    expect(queuedEvents).toHaveLength(1);
    expect(results).toHaveLength(0);

    // Advance 30s while paused -> MUST NOT false-timeout!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(bg.dataset['writeStatus']).toBe('queued');
    expect(li.dataset['writeStatus']).toBe('queued');
    expect(results).toHaveLength(0);

    // Simulation advances and delivers WS operation applied -> transitions to 'applied'!
    await rig.deliver(
      makeOperationMsg(21, 'applied', true, { applied_at_ms: 150, late: false }, '1', 'ECU.1'),
    );
    expect(bg.dataset['writeStatus']).toBe('applied');
    expect(li.dataset['writeStatus']).toBe('applied');
    expect(results).toEqual([
      {
        ok: true,
        run_id: '1',
        seq: 21,
        peer: 'ECU.1',
        name: 'ecu.bus.CAN1',
        value: 'rx-cut',
        applied_at_ms: 150,
        late: false,
      },
    ]);

    // 2. Compound stepAndRead active -> dotted peer row shows step-in-progress & blocks click with 0 HTTP!
    const run = rig.front.run.current()!;
    const stepPromise = run.stepAndRead({ stepMs: 20 });
    expect(li.dataset['canWrite']).toBe('false');
    expect(li.dataset['reason']).toBe('step-in-progress');
    const txCutBtn = li.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!;
    expect(txCutBtn.getAttribute('aria-disabled')).toBe('true');
    txCutBtn.click();
    rig.http.expectNone('api/write');

    await settle();
    rig.http.expectOne('api/runs/1/step-and-read').flush({
      status: 'ok',
      instance: 'inst-a',
      run_id: '1',
      time_epoch: 2,
      all_writes_applied: true,
      time: {
        from_ms: 100,
        to_ms: 120,
        delta_ms: 20,
        from_ns: 100_000_000,
        to_ns: 120_000_000,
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
    expect(li.dataset['canWrite']).toBe('true');

    // 3. Queued write + WS disconnect -> terminates 'unknown', reconnect + resync does NOT revert to 'applied'!
    txCutBtn.click();
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 22 });
    await settle();
    expect(li.dataset['writeStatus']).toBe('queued');
    rig.sockets.last().close();
    await settle();
    expect(bg.dataset['writeStatus']).toBe('unknown');
    expect(li.dataset['writeStatus']).toBe('unknown');
    expect(results).toHaveLength(2);
    expect(results[1]!.ok).toBe(false);
    if (!results[1]!.ok) {
      expect(results[1]!.phase).toBe('unknown');
      expect(results[1]!.seq).toBe(22);
    }
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(1, {
          launcher_state: PAUSED_STATE,
          result: null,
          variables: makeVariablesSummary(DOTTED_PEERS),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(1),
    );
    await rig.deliver(
      makeOperationMsg(22, 'applied', true, { applied_at_ms: 200, late: false }, '1', 'ECU.1'),
    );
    expect(li.dataset['writeStatus']).toBe('unknown');
    expect(results).toHaveLength(2);

    // 4. Dotted peer run_id mismatch: press started on Run 1 -> switch to Run 2 -> 0 HTTP!
    const discBtn = li.querySelector<HTMLButtonElement>('button[data-mode="disconnected"]')!;
    discBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse' }));
    await rig.switchRun(2, 'inst-a', PAUSED_STATE);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    mouseClick(discBtn, 1);
    rig.http.expectNone('api/write');
  });

  it('<vsil-select> releases boundary ArrowDown/ArrowUp and same-option click pins before Run B first keyboard choice while blocking open popup across A->B', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-select', rig.front, { variable: 'Engine.e.mode' });
    await rig.pushValues({ Engine: { 'e.mode': 2 } });
    const select = part.querySelector('select')!;

    // 1. Boundary ArrowDown at last option ('2', no change fires) -> keyup -> Run 1->2 -> Run 2 first ArrowUp succeeds!
    select.focus();
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown' }));
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 2 } }, 10, 2);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp' }));
    const req1 = rig.http.expectOne('api/write');
    expect(req1.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.mode': 1 } },
    });
    req1.flush({ run_id: '2', operation: 1 });
    await settle();

    // 2. Same-option mouse click (pointerdown, no change/blur) -> Run 2->3 -> Run 3 first ArrowDown succeeds!
    select.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    await rig.switchRun(3, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 20, 3);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown' }));
    const req2 = rig.http.expectOne('api/write');
    expect(req2.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.mode': 1 } },
    });
    req2.flush({ run_id: '3', operation: 1 });
    await settle();

    // 3. Open popup (F4 / Space) across Run 3->4 -> Enter confirmation still blocked (0 HTTP) and restores!
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'F4' }));
    await rig.switchRun(4, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 30, 4);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    rig.http.expectNone('api/write');
    expect(select.value).toBe('0');
  });

  it('<vsil-number> blocks held Enter repeat across Run A->B after invalidation or validation error', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-number', rig.front, { variable: 'Engine.e.rpm' });
    await rig.pushValues({ Engine: { 'e.rpm': 1000 } });
    const form = part.querySelector('form')!;
    const input = part.querySelector('input')!;

    // 1. Repro 1A: Edit on Run 1 -> switch to Run 2 -> held Enter (keydown + submit + repeat keydown) -> 0 HTTP!
    input.focus();
    input.value = '3500';
    input.dispatchEvent(new Event('input'));
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.rpm': 1800 } }, 10, 2);
    const kd1 = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, repeat: false });
    input.dispatchEvent(kd1);
    expect(kd1.defaultPrevented).toBe(false);
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    const kdRepeat = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, repeat: true });
    input.dispatchEvent(kdRepeat);
    expect(kdRepeat.defaultPrevented).toBe(true);
    // Even if a synthetic submit fires while Enter is still held, editPin remains invalidated -> 0 HTTP!
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    rig.http.expectNone('api/write');

    // 2. Repro 1B: Validation failure on Run 2 preserves editPin -> Run 2->3 invalidates it -> held Enter repeat -> 0 HTTP!
    input.value = '9999';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(part.dataset['writeStatus']).toBe('not-applied');
    await rig.switchRun(3, 'inst-a');
    await rig.pushValues({ Engine: { 'e.rpm': 2100 } }, 20, 3);
    const kdRepeat2 = new KeyboardEvent('keydown', {
      key: 'Enter',
      cancelable: true,
      repeat: true,
    });
    input.dispatchEvent(kdRepeat2);
    expect(kdRepeat2.defaultPrevented).toBe(true);
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    rig.http.expectNone('api/write');

    // 3. Fresh edit after Enter release succeeds on Run 3!
    input.value = '2500';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    const req = rig.http.expectOne('api/write');
    expect(req.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.rpm': 2500 } },
    });
    req.flush({ run_id: '3', operation: 1 });
    await settle();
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

  it('<vsil-slider> releases held ArrowRight via window keyup after input.disabled Focus Fixup (no blur)', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-slider', rig.front, {
      variable: 'Engine.e.throttle',
      'commit-on': 'change',
    });
    await rig.pushValues({ Engine: { 'e.throttle': 25 } });
    const input = part.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(input.value).toBe('25');

    // User presses and holds ArrowRight on Run 1.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: false }));
    input.value = '30';
    input.dispatchEvent(new Event('input'));

    // Run 1 ends while key is held -> input.disabled = true (HTML Focus Fixup moves focus to body without blur).
    await rig.deliver(
      makeVarHello(
        makeVarSession(1, {
          state: 'ended',
          launcher_state: {
            ...RUNNING_STATE,
            seq: 10,
            rev: 10,
            allowed: {
              ...RUNNING_STATE.allowed,
              write: { ok: false, reason: 'ended', message: 'ended', caution: null },
            },
          },
          result: { kind: 'stopped' },
          variables: makeVariablesSummary(DEFAULT_PEERS, 'ended'),
        }),
        { instance: 'inst-a' },
      ),
      makeSynced(1),
    );
    expect(input.disabled).toBe(true);

    // Key release lands on window (never reaches disabled input).
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));

    // Run 2 starts with value 60 -> DOM must NOT remain stuck at 30, and next Run 2 gesture writes cleanly.
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.throttle': 60 } }, 20, 2);
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('60');

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: false }));
    input.value = '61';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));
    const req = rig.http.expectOne('api/write');
    expect(req.request.body as { writes: unknown }).toMatchObject({
      writes: { Engine: { 'e.throttle': 61 } },
    });
    req.flush({ run_id: '2', operation: 1 });
    await settle();
  });

  it('<vsil-select> pins Enter-to-open popups across run swap, instance change, and reconnect while keeping Escape and fresh operations working', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-select', rig.front, { variable: 'Engine.e.mode' });
    await rig.pushValues({ Engine: { 'e.mode': 0 } });
    const select = part.querySelector('select')!;

    // 1. Run swap (Run 1 -> Run 2): Enter opens native popup on Run 1 -> swap -> ArrowDown + Enter sends 0 writes and restores.
    select.focus();
    await userEvent.keyboard('{Enter}');
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 20, 2);
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    rig.http.expectNone('api/write');
    expect(select.value).toBe('0');

    // 2. Fresh Enter -> ArrowDown -> Enter on Run 2 sends 1 write to Run 2.
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    const freshReq = rig.http.expectOne('api/write');
    expect(freshReq.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-a',
      writes: { Engine: { 'e.mode': 1 } },
    });
    freshReq.flush({ run_id: '2', operation: 1 });
    await rig.pushValues({ Engine: { 'e.mode': 1 } }, 30, 2);

    // 3. Same run_id, different instance (inst-a -> inst-b): Enter popup blocked (0 writes).
    await userEvent.keyboard('{Enter}');
    await rig.switchRun(2, 'inst-b');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 40, 2);
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    rig.http.expectNone('api/write');
    expect(select.value).toBe('0');

    // 4. Disconnect + reconnect (link generation change): Enter popup blocked (0 writes).
    await userEvent.keyboard('{Enter}');
    rig.sockets.last().close();
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(2, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-c' },
      ),
      makeSynced(2),
    );
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 50, 2);
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    rig.http.expectNone('api/write');
    expect(select.value).toBe('0');

    // 5. Adjacent path: Enter -> Escape -> Run swap -> fresh Enter -> ArrowDown -> Enter writes cleanly.
    // Chromium can move focus to the body when the select is disabled during reconnect.
    select.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Escape}');
    await rig.switchRun(3, 'inst-c');
    await rig.pushValues({ Engine: { 'e.mode': 0 } }, 60, 3);
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await settle();
    const afterEscapeReq = rig.http.expectOne('api/write');
    expect(afterEscapeReq.request.body).toMatchObject({
      run_id: '3',
      instance: 'inst-c',
      writes: { Engine: { 'e.mode': 1 } },
    });
    afterEscapeReq.flush({ run_id: '3', operation: 1 });
    await settle();
  });

  it('pins label-associated <vsil-switch> and <vsil-write> presses across run swap, instance change, and reconnect while keeping standalone AT and keyboard clicks working', async () => {
    vi.useFakeTimers();
    const rig = await openRig();

    // 1. Wrapping <label> around <vsil-switch>: label-text press across Run 1 -> Run 2 sends 0 writes.
    const wrapLabel = document.createElement('label');
    wrapLabel.append('Enable switch ');
    document.body.append(wrapLabel);
    const sw = await mountPart(
      'vsil-switch',
      rig.front,
      { variable: 'Engine.e.enable' },
      wrapLabel,
    );
    await rig.pushValues({ Engine: { 'e.enable': false } });
    const swBtn = sw.querySelector('button')!;

    const labelBox = wrapLabel.getBoundingClientRect();
    const labelPoint = { x: labelBox.left + 5, y: labelBox.top + labelBox.height / 2 };
    await userEvent.pointer([{ coords: labelPoint, keys: '[MouseLeft>]' }]);
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 20, 2);
    await userEvent.pointer([{ coords: labelPoint, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/write');

    // Fresh label click on Run 2 succeeds (1 write).
    await userEvent.pointer([{ coords: labelPoint, keys: '[MouseLeft]' }]);
    const freshLabelReq = rig.http.expectOne('api/write');
    expect(freshLabelReq.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-a',
      writes: { Engine: { 'e.enable': true } },
    });
    freshLabelReq.flush({ run_id: '2', operation: 1 });
    await rig.deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 30 }, '2', 'Engine'));
    await rig.pushValues({ Engine: { 'e.enable': false } }, 30, 2);

    // Same run_id, different instance (inst-a -> inst-b) during label press sends 0 writes.
    await userEvent.pointer([{ coords: labelPoint, keys: '[MouseLeft>]' }]);
    await rig.switchRun(2, 'inst-b');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 40, 2);
    await userEvent.pointer([{ coords: labelPoint, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/write');

    // Standalone assistive-technology click (no prior pointerdown/keydown) succeeds (1 write).
    swBtn.click();
    const atReq = rig.http.expectOne('api/write');
    expect(atReq.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-b',
      writes: { Engine: { 'e.enable': true } },
    });
    atReq.flush({ run_id: '2', operation: 2 });
    await rig.deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 50 }, '2', 'Engine'));
    await rig.pushValues({ Engine: { 'e.enable': false } }, 50, 2);

    // Keyboard activation (Space) on the switch button still works (1 write).
    swBtn.focus();
    await userEvent.keyboard('{Space}');
    const keyReq = rig.http.expectOne('api/write');
    expect(keyReq.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-b',
      writes: { Engine: { 'e.enable': true } },
    });
    keyReq.flush({ run_id: '2', operation: 3 });
    await rig.deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 60 }, '2', 'Engine'));
    await rig.pushValues({ Engine: { 'e.enable': false } }, 60, 2);

    // 2. Explicit <label for="..."> associated with <vsil-write>'s button across reconnect sends 0 writes, then direct click writes.
    const forLabel = document.createElement('label');
    forLabel.htmlFor = 'write-enable-btn';
    forLabel.textContent = 'Force enable';
    document.body.append(forLabel);
    const wr = await mountPart('vsil-write', rig.front, {
      variable: 'Engine.e.enable',
      value: 'true',
    });
    const wrBtn = wr.querySelector('button')!;
    wrBtn.id = 'write-enable-btn';

    const forBox = forLabel.getBoundingClientRect();
    const forPoint = { x: forBox.left + 5, y: forBox.top + forBox.height / 2 };
    await userEvent.pointer([{ coords: forPoint, keys: '[MouseLeft>]' }]);
    rig.sockets.last().close();
    await vi.advanceTimersByTimeAsync(1500);
    rig.sockets.last().open();
    await rig.deliver(
      makeVarHello(
        makeVarSession(2, {
          launcher_state: RUNNING_STATE,
          result: null,
          variables: makeVariablesSummary(DEFAULT_PEERS),
        }),
        { instance: 'inst-c' },
      ),
      makeSynced(2),
    );
    await rig.pushValues({ Engine: { 'e.enable': false } }, 70, 2);
    await userEvent.pointer([{ coords: forPoint, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/write');

    // Fresh direct button click on new instance succeeds (1 write).
    await userEvent.click(wrBtn);
    const directReq = rig.http.expectOne('api/write');
    expect(directReq.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-c',
      writes: { Engine: { 'e.enable': true } },
    });
    directReq.flush({ run_id: '2', operation: 1 });
    await settle();
  });

  it('<vsil-momentary> does not let a stale pagehide keepalive OFF clear a newer same-run release_unconfirmed warning', async () => {
    vi.useFakeTimers();
    const rig = await openRig();
    const part = await mountPart('vsil-momentary', rig.front, { variable: 'Engine.e.horn' });
    await rig.pushValues({ Engine: { 'e.horn': false } });
    const btn = part.querySelector('button')!;
    const ptr = (type: string, pointerId: number) =>
      btn.dispatchEvent(new PointerEvent(type, { pointerId, pointerType: 'mouse', button: 0 }));

    // Press #1 ON succeeds, then pagehide fires a keepalive OFF that stays pending.
    ptr('pointerdown', 1);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await settle();
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    const oldOff = rig.http.expectOne('api/write');
    expect(oldOff.request.keepalive).toBe(true);
    expect(part.dataset['releaseUnconfirmed']).toBe('true');

    // Same Run resumes (pageshow): Press #2 ON succeeds, Release #2 OFF fails 409.
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    ptr('pointerdown', 2);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await settle();
    ptr('pointerup', 2);
    rig.http
      .expectOne('api/write')
      .flush({ error: 'rejected' }, { status: 409, statusText: 'Conflict' });
    await settle();
    expect(part.dataset['releaseUnconfirmed']).toBe('true');

    // Stale keepalive OFF #1 finally resolves 200: must NOT clear Press #2's release_unconfirmed.
    oldOff.flush({ run_id: '1', operation: 2 });
    await settle();
    expect(part.dataset['releaseUnconfirmed']).toBe('true');

    // Next valid operation: Press #3 ON + Release #3 OFF 200 recovers cleanly.
    ptr('pointerdown', 3);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await settle();
    ptr('pointerup', 3);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await settle();
    expect(part.dataset['releaseUnconfirmed']).toBeUndefined();
  });

  it('pins label presses inside a closed ShadowRoot for <vsil-write>, <vsil-run-controls> stop, and <vsil-time-controls> pause across run swap', async () => {
    vi.useFakeTimers();
    const rig = await openRig();

    const host = document.createElement('div');
    document.body.append(host);
    const closedShadow = host.attachShadow({ mode: 'closed' });

    // 1. Wrapping <label> around <vsil-write> inside closed ShadowRoot -> Run 1 -> Run 2 sends 0 writes.
    const writeLabel = document.createElement('label');
    writeLabel.append('Shadow enable ');
    const wr = document.createElement('vsil-write');
    wr.setAttribute('variable', 'Engine.e.enable');
    wr.setAttribute('value', 'true');
    wr.client = rig.front;
    writeLabel.append(wr);
    closedShadow.append(writeLabel);

    // 2. <label for="..."> targeting <vsil-run-controls> Stop inside closed ShadowRoot -> Run 1 -> Run 2 sends 0 stops.
    const stopLabel = document.createElement('label');
    stopLabel.htmlFor = 'shadow-stop-btn';
    stopLabel.textContent = 'Shadow stop';
    const rc = document.createElement('vsil-run-controls');
    rc.client = rig.front;
    rc.draft = scope(rig.front).draft;
    closedShadow.append(stopLabel, rc);

    // 3. Adjacent path: <label for="..."> targeting <vsil-time-controls> Pause inside closed ShadowRoot -> 0 time calls.
    const pauseLabel = document.createElement('label');
    pauseLabel.htmlFor = 'shadow-pause-btn';
    pauseLabel.textContent = 'Shadow pause';
    const tc = document.createElement('vsil-time-controls');
    tc.client = rig.front;
    tc.speedPreference = scope(rig.front).speedPreference;
    closedShadow.append(pauseLabel, tc);

    await settle();
    await rig.pushValues({ Engine: { 'e.enable': false } });

    const stopBtn = rc.querySelector<HTMLButtonElement>('button[data-action="stop"]')!;
    stopBtn.id = 'shadow-stop-btn';
    const pauseBtn = tc.querySelector<HTMLButtonElement>('button')!;
    expect(pauseBtn.textContent).toBe('Pause');
    pauseBtn.id = 'shadow-pause-btn';

    // Press wrapping <label> for <vsil-write> on Run 1 -> swap to Run 2 -> release -> 0 writes!
    const writeBox = writeLabel.getBoundingClientRect();
    const writePt = { x: writeBox.left + 5, y: writeBox.top + writeBox.height / 2 };
    await userEvent.pointer([{ coords: writePt, keys: '[MouseLeft>]' }]);
    await rig.switchRun(2, 'inst-a');
    await rig.pushValues({ Engine: { 'e.enable': false } }, 20, 2);
    await userEvent.pointer([{ coords: writePt, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/write');

    // Fresh label click on Run 2 succeeds (1 write).
    await userEvent.pointer([{ coords: writePt, keys: '[MouseLeft]' }]);
    const freshWrite = rig.http.expectOne('api/write');
    expect(freshWrite.request.body).toMatchObject({
      run_id: '2',
      instance: 'inst-a',
      writes: { Engine: { 'e.enable': true } },
    });
    freshWrite.flush({ run_id: '2', operation: 1 });
    await settle();

    // Press <label for="..."> for Stop on Run 2 -> swap to Run 3 -> release -> 0 stops!
    const stopBox = stopLabel.getBoundingClientRect();
    const stopPt = { x: stopBox.left + 5, y: stopBox.top + stopBox.height / 2 };
    await userEvent.pointer([{ coords: stopPt, keys: '[MouseLeft>]' }]);
    await rig.switchRun(3, 'inst-a');
    await userEvent.pointer([{ coords: stopPt, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/stop-session');

    // Fresh click on Stop label on Run 3 succeeds (1 stop to Run 3).
    await userEvent.pointer([{ coords: stopPt, keys: '[MouseLeft]' }]);
    const freshStop = rig.http.expectOne('api/stop-session');
    expect(freshStop.request.body).toMatchObject({ run_id: '3', instance: 'inst-a' });
    freshStop.flush({ ok: true });
    await settle();

    // Press <label for="..."> for Pause on Run 3 -> swap to Run 4 -> release -> 0 time calls!
    const pauseBox = pauseLabel.getBoundingClientRect();
    const pausePt = { x: pauseBox.left + 5, y: pauseBox.top + pauseBox.height / 2 };
    await userEvent.pointer([{ coords: pausePt, keys: '[MouseLeft>]' }]);
    await rig.switchRun(4, 'inst-a');
    await userEvent.pointer([{ coords: pausePt, keys: '[/MouseLeft]' }]);
    rig.http.expectNone('api/time');

    // Fresh click on Pause label on Run 4 succeeds (1 pause to Run 4).
    await userEvent.pointer([{ coords: pausePt, keys: '[MouseLeft]' }]);
    const freshPause = rig.http.expectOne('api/time');
    expect(freshPause.request.body).toMatchObject({
      run_id: '4',
      instance: 'inst-a',
      command: 'pause',
    });
    freshPause.flush({ ok: true });
    await settle();
  });

  it.each([
    ['vsil-write', 'rebind'] as const,
    ['vsil-write', 'move'] as const,
    ['vsil-switch', 'rebind'] as const,
    ['vsil-switch', 'move'] as const,
  ])(
    'drops forwarded <label> click across Run 1 -> Run 2 when %s rebuilds mid-press (%s), then allows fresh click',
    async (tag, mutation) => {
      vi.useFakeTimers();
      const rig = await openRig();

      const label = document.createElement('label');
      label.append('Enable ');
      const part = document.createElement(tag);
      part.setAttribute('variable', 'Engine.e.enable');
      if (tag === 'vsil-write') part.setAttribute('value', 'true');
      part.client = rig.front;
      label.append(part);
      document.body.append(label);
      await settle();
      await rig.pushValues({ Engine: { 'e.enable': false } });

      const firstBtn = part.querySelector<HTMLButtonElement>('button')!;
      expect(label.control).toBe(firstBtn);

      const box = label.getBoundingClientRect();
      const pt = { x: box.left + 5, y: box.top + box.height / 2 };
      await userEvent.pointer([{ coords: pt, keys: '[MouseLeft>]' }]);

      if (mutation === 'rebind') {
        part.setAttribute(tag === 'vsil-write' ? 'label' : 'on', 'Enabled');
      } else {
        label.append(part);
      }

      await rig.switchRun(2, 'inst-a');
      await rig.pushValues({ Engine: { 'e.enable': false } }, 20, 2);

      const nextBtn = part.querySelector<HTMLButtonElement>('button')!;
      expect(nextBtn).not.toBe(firstBtn);
      expect(label.control).toBe(nextBtn);

      await userEvent.pointer([{ coords: pt, keys: '[/MouseLeft]' }]);
      await settle();
      rig.http.expectNone('api/write');

      // Next valid operation: fresh click on recreated button writes once to Run 2.
      await userEvent.click(nextBtn);
      const freshWrite = rig.http.expectOne('api/write');
      expect(freshWrite.request.body).toMatchObject({
        run_id: '2',
        instance: 'inst-a',
        writes: { Engine: { 'e.enable': true } },
      });
      freshWrite.flush({ run_id: '2', operation: 1 });
      await settle();
    },
  );

  it.each([
    ['vsil-write', 'open-shadow-icon'] as const,
    ['vsil-write', 'contenteditable'] as const,
    ['vsil-switch', 'open-shadow-icon'] as const,
    ['vsil-switch', 'contenteditable'] as const,
  ])(
    'pins <label> press starting inside %s (%s) across Run 1 -> Run 2, then allows fresh click',
    async (tag, descendant) => {
      vi.useFakeTimers();
      const rig = await openRig();

      const label = document.createElement('label');
      const inner = document.createElement('span');
      if (descendant === 'open-shadow-icon') {
        inner.attachShadow({ mode: 'open' }).innerHTML = '<span>Icon</span>';
      } else {
        inner.contentEditable = 'true';
        inner.textContent = 'Editable';
      }
      label.append(inner, ' ');

      const part = document.createElement(tag);
      part.setAttribute('variable', 'Engine.e.enable');
      if (tag === 'vsil-write') part.setAttribute('value', 'true');
      part.client = rig.front;
      label.append(part);
      document.body.append(label);
      await settle();
      await rig.pushValues({ Engine: { 'e.enable': false } });

      const btn = part.querySelector<HTMLButtonElement>('button')!;
      expect(label.control).toBe(btn);

      const box = inner.getBoundingClientRect();
      const pt = { x: box.left + 5, y: box.top + box.height / 2 };
      await userEvent.pointer([{ coords: pt, keys: '[MouseLeft>]' }]);
      await rig.switchRun(2, 'inst-a');
      await rig.pushValues({ Engine: { 'e.enable': false } }, 20, 2);
      await userEvent.pointer([{ coords: pt, keys: '[/MouseLeft]' }]);
      await settle();
      rig.http.expectNone('api/write');

      // Next valid operation: fresh click dispatches once to Run 2.
      await userEvent.click(btn);
      const freshWrite = rig.http.expectOne('api/write');
      expect(freshWrite.request.body).toMatchObject({
        run_id: '2',
        instance: 'inst-a',
        writes: { Engine: { 'e.enable': true } },
      });
      freshWrite.flush({ run_id: '2', operation: 1 });
      await settle();
    },
  );
});
