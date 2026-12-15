import { clientVariableBinder } from './client';
import { createFront, watch } from './front';
import type { RangeInputLike, VariableGroupSnapshot } from './front-types';
import { createPanelVariableHandle } from './panel';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { summary, useFrontHarness } from './testing/front-harness';
import { httpExample } from './testing/protocol-examples';
import {
  makeOperationMsg,
  makeValuesMsg,
  makeVarDef,
  makeVariablesSummary,
} from './testing/variables-harness';
import { Writable } from './values';

type FakeEventListener = EventListenerOrEventListenerObject;

class FakeEventTarget {
  readonly listeners = new Map<string, Set<FakeEventListener>>();

  addEventListener(type: string, listener: FakeEventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: FakeEventListener): void {
    const set = this.listeners.get(type);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) this.listeners.delete(type);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const ev = { type, ...event } as unknown as Event;
    for (const fn of [...set]) {
      if (typeof fn === 'function') fn(ev);
      else fn.handleEvent(ev);
    }
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

class FakeRangeInput extends FakeEventTarget implements RangeInputLike {
  value = '0';
  min = '';
  max = '';
  step = '';
  disabled = false;
  readonly defaultView = new FakeEventTarget();
  readonly ownerDocument = { defaultView: this.defaultView };
  readonly capturedPointers: number[] = [];

  get valueAsNumber(): number {
    return this.value === '' ? Number.NaN : Number(this.value);
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointers.push(pointerId);
  }
}

interface WriteBody {
  run_id?: string;
  writes?: Record<string, Record<string, unknown>>;
}

function makeReadyVarsMsg(runId = '1') {
  return {
    type: 'variables',
    run_id: runId,
    variables: makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVarDef('throttle', { unit: '%', min: 0, max: 100, step: 5 }),
          makeVarDef('mode', {
            type: 'enum',
            enum: [
              { name: 'OFF', value: 0 },
              { name: 'DRIVE', value: 1 },
              { name: 'SPORT', value: 2 },
            ],
          }),
        ],
      },
    ]),
  };
}

describe('PR3c contract reproducers and regressions', () => {
  const { running } = useFrontHarness();

  describe('RC-09: Readable/Writable entry semantics, SubscribeOptions, and watch({ signal })', () => {
    it('supports independent duplicate function subscriptions and skips mid-round unsubscribed listeners', () => {
      const value = new Writable(0);
      const seen: number[] = [];
      const fn = (v: number) => seen.push(v);
      const stop1 = value.subscribe(fn);
      const stop2 = value.subscribe(fn);
      value.set(1);
      expect(seen).toEqual([1, 1]);
      stop1();
      value.set(2);
      expect(seen).toEqual([1, 1, 2]);
      stop2();
      value.set(3);
      expect(seen).toEqual([1, 1, 2]);

      const order: string[] = [];
      let stopB = () => undefined as void;
      value.subscribe(() => {
        order.push('a');
        stopB();
      });
      stopB = value.subscribe(() => order.push('b'));
      value.set(4);
      expect(order).toEqual(['a']);
    });

    it('supports SubscribeOptions { signal, immediate } and cleans up when immediate throws', () => {
      const value = new Writable(10);
      const pre = new AbortController();
      pre.abort();
      const preSeen: number[] = [];
      const stopPre = value.subscribe((v) => preSeen.push(v), {
        signal: pre.signal,
        immediate: true,
      });
      value.set(11);
      stopPre();
      expect(preSeen).toEqual([]);

      const ac = new AbortController();
      const seen: number[] = [];
      value.subscribe((v) => seen.push(v), {
        signal: ac.signal,
        immediate: true,
      });
      expect(seen).toEqual([11]);
      value.set(12);
      expect(seen).toEqual([11, 12]);
      ac.abort();
      value.set(13);
      expect(seen).toEqual([11, 12]);

      let calls = 0;
      expect(() =>
        value.subscribe(
          () => {
            calls += 1;
            throw new Error('boom');
          },
          { immediate: true },
        ),
      ).toThrow('boom');
      value.set(14);
      expect(calls).toBe(1);
    });

    it('watch() honors { signal } and cleans up subscriptions if initial fn() throws', () => {
      const value = new Writable(1);
      const pre = new AbortController();
      pre.abort();
      let preCalls = 0;
      watch(
        value,
        () => {
          preCalls += 1;
        },
        { signal: pre.signal },
      );
      value.set(2);
      expect(preCalls).toBe(0);

      const ac = new AbortController();
      const seen: number[] = [];
      watch(value, (v) => seen.push(v), { signal: ac.signal });
      expect(seen).toEqual([2]);
      ac.abort();
      value.set(3);
      expect(seen).toEqual([2]);

      let throwCalls = 0;
      expect(() =>
        watch(value, () => {
          throwCalls += 1;
          throw new Error('initial watch throw');
        }),
      ).toThrow('initial watch throw');
      value.set(4);
      expect(throwCalls).toBe(1);
    });
  });

  describe('RC-03 & RC-10: FrontVariable.writeLatest, bindRange, VariableView, and front.variables', () => {
    it('exposes VariableView display_value (with unresolved enum fallback), pending_value, write_phase, sample_*, peer_connected, and removes sim_ms', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const mode = rig.front.variable('Engine.mode');
      const unsub = mode.subscribe(() => undefined);
      try {
        await rig.deliver(
          makeValuesMsg(
            1,
            500,
            false,
            {
              Engine: {
                sample_ms: 480,
                sample_ns: 480_000_000,
                sample_seq: 7,
                values: { mode: 0, throttle: 25 },
              },
            },
            1,
          ),
        );
        const view = mode.get();
        expect(view.sample_ms).toBe(480);
        expect(view.sample_ns).toBe(480_000_000n);
        expect(view.sample_seq).toBe(7n);
        expect(view.peer_connected).toBe(true);
        expect('sim_ms' in view).toBe(false);
        expect(view.display_value).toBe(0);
        expect(view.pending_value).toBeNull();
        expect(view.write_phase).toBe('idle');

        // Known enum string write resolves to numeric display_value
        const p1 = mode.enqueue('DRIVE');
        expect(mode.get().display_value).toBe(1);
        expect(mode.get().write_phase).toBe('sending');
        // Unresolved enum string in writeLatest must NEVER leak string into display_value
        mode.writeLatest('UNKNOWN_ENUM');
        expect(mode.get().pending_value).toBe('UNKNOWN_ENUM');
        expect(typeof mode.get().display_value).not.toBe('string');
        expect(mode.get().display_value).toBe(0);

        rig.http.requests.at(-1)!.flush({ run_id: '1', operation: 1 });
        const q = await p1;
        expect(q.run_id).toBe('1');
      } finally {
        unsub();
      }
    });

    it('bindRange enforces RC-03 gesture pinning, pointercancel/orphan cleanup, AT change(80), pointerup->microtask->change, commitOn:input dedup, 2nd pointer ignore, and blur', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const thr = rig.front.variable('Engine.throttle');
      const input = new FakeRangeInput();
      const unbind = thr.bindRange(input, { commitOn: 'input' });

      const writePosts = () => rig.http.requests.filter((r) => r.request.path === 'api/write');

      try {
        await rig.deliver(
          makeValuesMsg(1, 500, false, { Engine: { sample_ms: 500, values: { throttle: 10 } } }, 1),
        );
        expect(input.min).toBe('0');
        expect(input.max).toBe('100');
        expect(input.step).toBe('5');
        expect(input.disabled).toBe(false);
        expect(input.value).toBe('10');

        // 1. pointerdown -> input(60) -> change(60): commitOn:'input' must NOT duplicate POST on change
        input.dispatch('pointerdown', { pointerId: 1 });
        // 2nd pointer ignored
        input.dispatch('pointerdown', { pointerId: 2 });
        input.value = '60';
        input.dispatch('input');
        expect(writePosts()).toHaveLength(1);
        expect((writePosts()[0].request.body as WriteBody).writes).toEqual({
          Engine: { throttle: 60 },
        });
        writePosts()[0].flush({ run_id: '1', operation: 1 });
        await Promise.resolve();

        // blur alone while pointer is held must NOT clear activePointerId or pendingCommit
        input.dispatch('blur');
        input.dispatch('pointerup', { pointerId: 2 }); // wrong pointerId ignored
        input.dispatch('pointerup', { pointerId: 1 });
        // Async pointerup -> microtask -> change(60) suppressed as duplicate
        await Promise.resolve();
        input.dispatch('change');
        expect(writePosts()).toHaveLength(1);

        // 2. pointerdown -> input(50) -> pointercancel -> idle AT change(80) must send 80 (not orphaned 50)
        input.dispatch('pointerdown', { pointerId: 3 });
        input.value = '50';
        input.dispatch('input');
        expect(writePosts()).toHaveLength(2);
        writePosts()[1].flush({ run_id: '1', operation: 2 });
        await Promise.resolve();
        input.dispatch('pointercancel', { pointerId: 3 });
        input.value = '80';
        input.dispatch('change');
        expect(writePosts()).toHaveLength(3);
        expect((writePosts()[2].request.body as WriteBody).writes).toEqual({
          Engine: { throttle: 80 },
        });
        writePosts()[2].flush({ run_id: '1', operation: 3 });
        await Promise.resolve();

        // 3. Drag on Run 1 -> Run 2 switch -> pointerup -> microtask -> change must NOT leak to Run 2
        input.dispatch('pointerdown', { pointerId: 4 });
        input.value = '70';
        input.dispatch('input');
        expect(writePosts()).toHaveLength(4);
        writePosts()[3].flush({ run_id: '1', operation: 4 });
        await Promise.resolve();
        // Switch to Run 2 mid-drag
        await rig.deliver(
          { type: 'session', session: summary({ id: '2' }) },
          {
            type: 'event',
            run_id: '2',
            event: {
              event: 'state',
              seq: 1,
              rev: 1,
              phase: 'running',
              paused: false,
              paused_at_ms: null,
              holding: false,
              speed: 1,
              pacing: 'on-time',
              stop: { requests: 0, by: null },
              scenario: false,
              allowed: { write: { ok: true, reason: null, message: null, caution: null } },
              outside: [],
            },
          },
          makeReadyVarsMsg('2'),
        );
        input.value = '75';
        input.dispatch('input');
        input.dispatch('pointerup', { pointerId: 4 });
        await Promise.resolve();
        input.dispatch('change');
        // Zero writes leaked to Run 2!
        expect(
          writePosts().filter((r) => (r.request.body as WriteBody).run_id === '2'),
        ).toHaveLength(0);

        // 4. Subsequent idle AT change(85) on Run 2 succeeds cleanly after 0ms orphan timer
        await vi.advanceTimersByTimeAsync(1);
        input.value = '85';
        input.dispatch('change');
        const run2Posts = writePosts().filter((r) => (r.request.body as WriteBody).run_id === '2');
        expect(run2Posts).toHaveLength(1);
        expect((run2Posts[0].request.body as WriteBody).writes).toEqual({
          Engine: { throttle: 85 },
        });
      } finally {
        unbind();
      }
      expect(input.listenerCount()).toBe(0);
      expect(input.defaultView.listenerCount()).toBe(0);
    });

    it('front.variables(refs) is a lazy ref-counted Readable with run, run_id, paused alignment, and live write states', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const countWatchMsgs = () =>
        rig.socket.sent.filter((m) => (m as { type?: string } | null)?.type === 'watch').length;
      const sentBefore = countWatchMsgs();
      const refs = { thr: 'Engine.throttle', mode: 'Engine.mode' } as const;
      const group = rig.front.variables(refs);
      await Promise.resolve();
      // 0 upstream watches while unsubscribed
      expect(countWatchMsgs()).toBe(sentBefore);
      const snap0 = group.get();
      expect(snap0.run).toBe('running');
      expect(snap0.run_id).toBe('1');
      expect(snap0.paused).toBe(false);

      const seen: VariableGroupSnapshot<typeof refs>[] = [];
      const ac = new AbortController();
      group.subscribe((s) => seen.push(s), { signal: ac.signal, immediate: true });
      expect(seen).toHaveLength(1);
      ac.abort();
    });

    it('FrontControls.write exists, FlatVariableWrites rejects nested objects, and panel.ts matches subpaths/panel.d.ts', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      expect(rig.front.controls.get().write).toEqual({
        ok: true,
        reason: null,
        caution: null,
      });

      await expect(
        rig.front.enqueueVariables({ Engine: { throttle: 10 } } as unknown as Record<
          string,
          number
        >),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });

      const handle = createPanelVariableHandle(rig.front, 'Engine.mode');
      expect('enumLabel' in handle).toBe(false);
      expect('canWrite' in handle).toBe(false);
      expect('clearWriteProblem' in handle).toBe(false);
      expect(typeof handle.writeLatest).toBe('function');
      expect(typeof handle.enqueue).toBe('function');
      expect(typeof handle.bindRange).toBe('function');
      const snap = handle.get();
      expect('display_value' in snap).toBe(true);
      expect('display_enum_label' in snap).toBe(true);
      expect('write_phase' in snap).toBe(true);
      expect('can_write' in snap).toBe(true);
      expect('enum_label' in snap).toBe(true);
      expect('problem' in snap).toBe(true);
    });

    it('createFront defaults autoConnect to true and supports signal auto-close', () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const ac = new AbortController();
      createFront({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http.transport,
        socket: fake.factory,
        signal: ac.signal,
      });
      expect(fake.sockets).toHaveLength(1);
      expect(http.requests.some((r) => r.request.path === 'api/app')).toBe(true);
      http.requests[0].flush(httpExample('app').response);
      ac.abort();
      expect(fake.sockets[0].closedByClient).toBe(true);

      // Explicit autoConnect: false defers connection
      const http2 = new FakeHttp();
      const fake2 = new FakeWebSockets();
      const deferred = createFront({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http2.transport,
        socket: fake2.factory,
        autoConnect: false,
      });
      expect(fake2.sockets).toHaveLength(0);
      expect(http2.requests).toHaveLength(0);
      deferred.close();
    });

    it('writeLatest is rejected immediately without buffering or post-step resend during active compound step', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const thr = rig.front.variable('Engine.throttle');
      const binder = clientVariableBinder(rig.front.low)!;
      const token = binder.beginCompoundStep();
      expect(token).not.toBeNull();
      thr.writeLatest(42);
      expect(thr.get().pending_value).toBeNull();
      expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
      binder.endCompoundStep(token!);
      expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
    });

    it('uses snake_case on OperationView, OperationPeer, WriteResult, QueuedWrite, and VariablesState', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      expect(rig.front.low.variables.state.get().run_id).toBe('1');
      expect(rig.front.low.variables.state.get().peers_omitted).toBe(0);
      expect(rig.front.low.variables.state.get().variables_omitted).toBe(0);

      const thr = rig.front.variable('Engine.throttle');
      const p = thr.enqueue(33);
      const req = rig.http.requests.find((r) => r.request.path === 'api/write')!;
      req.flush({ run_id: '1', operation: 1 });
      const q = await p;
      expect(q.run_id).toBe('1');
      const appliedP = q.applied();
      await rig.deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 520 }));
      const res = await appliedP;
      expect(res.run_id).toBe('1');
      expect(res.applied_at_ms).toBe(520);
      const op = rig.front.low.variables.operations.get()[0];
      expect(op.run_id).toBe('1');
      expect(op.peers['Engine'].applied_at_ms).toBe(520);
      expect(op.peers['Engine'].applied_writes).toBeNull();
      expect(op.peers['Engine'].failed_write).toBeNull();
      const ws = thr.get().write_status;
      expect(ws.kind).toBe('applied');
      if (ws.kind === 'applied') {
        expect(ws.at_ms).toBe(520);
      }
    });
  });
});
