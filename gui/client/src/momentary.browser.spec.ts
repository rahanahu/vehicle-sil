import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { bindMomentary, createMomentary } from './ui';
import type { Front } from './index';
import { fakeFront } from './elements/fake-front';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  RUNNING_STATE,
  createStreamDeliver,
  makeStateEventMsg,
  makeSynced,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

const SCHEMA = [makeVarDef('cab.horn', { type: 'bool' })];
const runningState = RUNNING_STATE;
const pausedState = { ...runningState, seq: 6, rev: 6, paused: true, paused_at_ms: 100 };
const hello = (runId = 1, launcherState: object = runningState) =>
  makeVarHello(
    makeVarSession(runId, {
      launcher_state: launcherState,
      result: null,
      variables: makeVariablesSummary([{ name: 'Cab', connected: true, variables: SCHEMA }]),
    }),
    { instance: 'browser-test' },
  );
const synced = (runId = 1) => makeSynced(runId);
const stateEvent = (launcherState: object, runId = 1) => makeStateEventMsg(launcherState, runId);

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('bindMomentary (Chromium real DOM)', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let deliver: (...messages: Record<string, unknown>[]) => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://localhost:8080',
      http: http.transport,
      socket: sockets.factory,
      onError: (error) => {
        throw error;
      },
    });
    getLowClient(front).connect();
    sockets.last().open();
    deliver = createStreamDeliver(() => sockets.last());
  });

  afterEach(() => {
    front.close();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('handles PointerEvent left vs right/middle click, pointer capture, lostpointercapture, pointercancel, and contextmenu', async () => {
    await deliver(hello(1), synced(1));
    const button = document.createElement('button');
    document.body.append(button);

    const setCap = vi.spyOn(button, 'setPointerCapture').mockImplementation(() => undefined);
    const hasCap = vi.spyOn(button, 'hasPointerCapture').mockReturnValue(true);
    const relCap = vi.spyOn(button, 'releasePointerCapture').mockImplementation(() => undefined);

    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const unbind = bindMomentary(ctrl, button);

    // Right and middle mouse clicks are ignored
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 2 }),
    );
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 1 }),
    );
    http.expectNone('api/write');
    expect(button.classList.contains('active')).toBe(false);
    expect(setCap).not.toHaveBeenCalled();

    // Left click presses and captures pointer
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 3, pointerType: 'mouse', button: 0 }),
    );
    expect(setCap).toHaveBeenCalledWith(3);
    expect(button.classList.contains('active')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();

    // lostpointercapture releases safely without calling releasePointerCapture
    button.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 3 }));
    expect(button.classList.contains('active')).toBe(false);
    expect(relCap).not.toHaveBeenCalled();
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await flushMicrotasks();

    // Primary mouse press + pointercancel releases and calls releasePointerCapture
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 4, pointerType: 'mouse', button: 0 }),
    );
    expect(button.classList.contains('active')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await flushMicrotasks();

    button.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 4, pointerType: 'mouse' }));
    expect(hasCap).toHaveBeenCalledWith(4);
    expect(relCap).toHaveBeenCalledWith(4);
    expect(button.classList.contains('active')).toBe(false);
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await flushMicrotasks();

    // contextmenu releases tracked pointer
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 5, pointerType: 'mouse', button: 0 }),
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await flushMicrotasks();

    button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(button.classList.contains('active')).toBe(false);
    http.expectOne('api/write').flush({ run_id: '1', operation: 6 });
    await flushMicrotasks();

    unbind();
    ctrl.close();
  });

  it('handles KeyboardEvent repeat, input focus guard, and multi-key + pointer refcount', async () => {
    await deliver(hello(1), synced(1));
    const button = document.createElement('button');
    const input = document.createElement('input');
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    document.body.append(button, input, editable);

    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const unbind = bindMomentary(ctrl, button, { keys: ['KeyA', 'ArrowLeft'] });

    // Input / contentEditable / modifier / repeat / unbound key are ignored
    input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', bubbles: true }));
    editable.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', repeat: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB' }));
    http.expectNone('api/write');
    expect(button.classList.contains('active')).toBe(false);

    // KeyA + ArrowLeft + pointer simultaneous hold
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();
    expect(button.classList.contains('active')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowLeft' }));
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 10, pointerType: 'mouse', button: 0 }),
    );
    http.expectNone('api/write');

    // Release KeyA -> still held
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA' }));
    http.expectNone('api/write');
    expect(button.classList.contains('active')).toBe(true);

    // Release ArrowLeft -> still held by pointer
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowLeft' }));
    http.expectNone('api/write');
    expect(button.classList.contains('active')).toBe(true);

    // Release pointer -> sends 'off'
    button.dispatchEvent(new PointerEvent('pointerup', { pointerId: 10, pointerType: 'mouse' }));
    expect(button.classList.contains('active')).toBe(false);
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await flushMicrotasks();

    unbind();
    ctrl.close();
  });

  it('releases on window.blur, visibilitychange hidden, and pagehide with keepalive:true', async () => {
    await deliver(hello(1), synced(1));
    const button = document.createElement('button');
    document.body.append(button);

    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const unbind = bindMomentary(ctrl, button, { keys: ['Space'] });

    // 1. window.blur
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();
    expect(button.classList.contains('active')).toBe(true);

    window.dispatchEvent(new Event('blur'));
    expect(button.classList.contains('active')).toBe(false);
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await flushMicrotasks();

    // 2. document visibilitychange (hidden)
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await flushMicrotasks();

    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(button.classList.contains('active')).toBe(false);
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await flushMicrotasks();
    visSpy.mockRestore();

    // 3. window pagehide (keepalive: true bypasses in-flight 'on')
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0 }),
    );
    const onReq = http.expectOne('api/write');
    window.dispatchEvent(new Event('pagehide'));
    const keepaliveOff = http.expectOne('api/write');
    expect(keepaliveOff.request.keepalive).toBe(true);
    expect(keepaliveOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    onReq.flush({ run_id: '1', operation: 5 });
    keepaliveOff.flush({ run_id: '1', operation: 6 });
    await flushMicrotasks();

    unbind();
    ctrl.close();
  });

  it('syncs disabled and activeClass across running <-> paused and removes all listeners on unbind', async () => {
    await deliver(hello(1, pausedState), synced(1));
    const button = document.createElement('button');
    document.body.append(button);

    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const unbind = bindMomentary(ctrl, button, {
      activeClass: 'is-held',
      keys: ['KeyH'],
    });

    // Initially paused -> disabled
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('is-held')).toBe(false);

    // Resume -> enabled
    await deliver(stateEvent({ ...runningState, seq: 7, rev: 7 }, 1));
    expect(button.disabled).toBe(false);

    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'mouse', button: 0 }),
    );
    expect(button.classList.contains('is-held')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();

    // Pause while held -> disabled, activeClass removed, safe enqueue off
    await deliver(stateEvent({ ...pausedState, seq: 8, rev: 8 }, 1));
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('is-held')).toBe(false);
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await flushMicrotasks();

    // Resume again -> press -> unbind removes class, releases held pointer, and stops reacting
    await deliver(stateEvent({ ...runningState, seq: 9, rev: 9 }, 1));
    expect(button.disabled).toBe(false);
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 8, pointerType: 'mouse', button: 0 }),
    );
    expect(button.classList.contains('is-held')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await flushMicrotasks();

    unbind();
    expect(button.classList.contains('is-held')).toBe(false);
    const unbindOff = http.expectOne('api/write');
    expect(unbindOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    unbindOff.flush({ run_id: '1', operation: 4 });
    await flushMicrotasks();

    // No listener leaks after unbind
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 0 }),
    );
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH' }));
    http.expectNone('api/write');
    expect(button.classList.contains('is-held')).toBe(false);

    // Control itself was NOT closed by unbind
    expect(ctrl.state.get().enabled).toBe(true);
    ctrl.close();
  });

  it('respects activeClass:null, syncDisabled:false, pointerCapture:false, releaseOnPageExit:false, and custom shouldHandleKey', async () => {
    await deliver(hello(1, pausedState), synced(1));
    const button = document.createElement('button');
    document.body.append(button);

    const setCap = vi.spyOn(button, 'setPointerCapture').mockImplementation(() => undefined);
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const unbind = bindMomentary(ctrl, button, {
      activeClass: null,
      syncDisabled: false,
      pointerCapture: false,
      releaseOnPageExit: false,
      keys: ['KeyX'],
      shouldHandleKey: (event) => event.shiftKey,
    });

    // syncDisabled: false leaves button.disabled untouched while paused
    expect(button.disabled).toBe(false);

    await deliver(stateEvent({ ...runningState, seq: 7, rev: 7 }, 1));

    // pointerCapture: false does not call setPointerCapture; activeClass: null toggles no class
    button.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0 }),
    );
    expect(setCap).not.toHaveBeenCalled();
    expect(button.className).toBe('');
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await flushMicrotasks();

    // releaseOnPageExit: false ignores window blur
    window.dispatchEvent(new Event('blur'));
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    button.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'mouse' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await flushMicrotasks();

    // custom shouldHandleKey requires shiftKey
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyX', shiftKey: false }));
    http.expectNone('api/write');
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyX', shiftKey: true }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await flushMicrotasks();
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyX', shiftKey: true }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await flushMicrotasks();

    unbind();
    ctrl.close();
  });

  it('works cleanly with FakeFront for both string and VariableRef refs', async () => {
    const fake = fakeFront();
    fake.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: '1',
      target: { instance: 'test', run_id: '1' },
    });

    const fromString = createMomentary(fake, 'Cab.cab.horn');
    const fromObject = createMomentary(fake, { peer: 'Cab', name: 'cab.horn' });

    expect(fromString.state.get().enabled).toBe(true);
    expect(fromObject.state.get().enabled).toBe(true);

    fromString.press();
    await flushMicrotasks();
    expect(fake.enqueueBatch).toHaveBeenCalledWith(
      { Cab: { 'cab.horn': true } },
      { instance: 'test', targets: { Cab: { incarnation: 'inc-Cab', connection_id: 1 } } },
    );

    fromString.release();
    await flushMicrotasks();
    expect(fake.enqueueBatch).toHaveBeenCalledWith(
      { Cab: { 'cab.horn': false } },
      { instance: 'test', targets: { Cab: { incarnation: 'inc-Cab', connection_id: 1 } } },
    );

    fromObject.press();
    await flushMicrotasks();
    fromObject.close();
    await flushMicrotasks();
    fromString.close();
    expect(fake.subscriptions()).toBe(0);
  });
});
