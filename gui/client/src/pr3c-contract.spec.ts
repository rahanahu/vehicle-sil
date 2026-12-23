import { getLowClient } from './front-low';
import { clientVariableBinder } from './client';
import { watch, createFrontWithTransport } from './front';
import { createMomentary } from './ui';
import type { FrontConnectionOptions, RangeInputLike, VariableGroupSnapshot } from './index';
import { createPanelVariableHandle } from './panel';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  helloMsg,
  pausedState,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import { httpExample } from './testing/protocol-examples';
import {
  makeOperationMsg,
  makeValuesMsg,
  makeVarDef,
  makeVariablesSummary,
} from './testing/variables-harness';
import { Writable } from './values';
import type { WriteAppliedWaitOptions, WriteWaitOptions } from './variables-types';
import { normalizeOperationDetail } from './write-outcome';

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

function parseHtmlFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function countFractionDigits(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return 0;
  if (trimmed.includes('e')) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return 0;
    const expanded = parsed.toString();
    const expDot = expanded.indexOf('.');
    return expDot === -1 ? 0 : Math.min(12, expanded.length - expDot - 1);
  }
  const dot = trimmed.indexOf('.');
  return dot === -1 ? 0 : Math.min(12, trimmed.length - dot - 1);
}

/**
 * HTML Living Standard §4.10.5.1.13 ("Range state (`type=range`)") value sanitization algorithm:
 * defaults `min = 0`, `max = 100`, `step = 1` when `''` (or invalid), clamps to `[min, max]`,
 * and snaps to `min + round((v - min) / step) * step` unless `step` is ASCII case-insensitive `'any'`.
 */
function sanitizeHtmlRangeValue(
  rawValue: string,
  rawMin: string,
  rawMax: string,
  rawStep: string,
): string {
  const min = parseHtmlFloat(rawMin) ?? 0;
  const parsedMax = parseHtmlFloat(rawMax) ?? 100;
  const max = parsedMax < min ? min : parsedMax;

  let v = parseHtmlFloat(rawValue);
  if (v === null) {
    v = min + (max - min) / 2;
  }
  if (v < min) v = min;
  else if (v > max) v = max;

  if (rawStep.trim().toLowerCase() !== 'any') {
    const parsedStep = parseHtmlFloat(rawStep);
    const validStep = parsedStep !== null && parsedStep > 0;
    const step = validStep ? parsedStep : 1;
    const decimals = Math.max(
      countFractionDigits(rawMin),
      countFractionDigits(validStep ? rawStep : '1'),
    );
    const roundDecimal = (n: number): number => (decimals > 0 ? Number(n.toFixed(decimals)) : n);

    let candidate = roundDecimal(min + Math.round((v - min) / step) * step);
    if (candidate > max) {
      candidate = roundDecimal(min + Math.floor((max - min) / step) * step);
    }
    if (candidate < min) {
      candidate = min;
    }
    v = candidate;
  }

  return Object.is(v, -0) ? '0' : String(v);
}

class FakeRangeInput extends FakeEventTarget implements RangeInputLike {
  #value = '0';
  #min = '';
  #max = '';
  #step = '';
  disabled = false;
  readonly defaultView = new FakeEventTarget();
  readonly ownerDocument = { defaultView: this.defaultView };
  readonly capturedPointers: number[] = [];

  get value(): string {
    return this.#value;
  }

  set value(next: string) {
    this.#value = sanitizeHtmlRangeValue(String(next), this.#min, this.#max, this.#step);
  }

  get min(): string {
    return this.#min;
  }

  set min(next: string) {
    this.#min = String(next);
    this.#value = sanitizeHtmlRangeValue(this.#value, this.#min, this.#max, this.#step);
  }

  get max(): string {
    return this.#max;
  }

  set max(next: string) {
    this.#max = String(next);
    this.#value = sanitizeHtmlRangeValue(this.#value, this.#min, this.#max, this.#step);
  }

  get step(): string {
    return this.#step;
  }

  set step(next: string) {
    this.#step = String(next);
    this.#value = sanitizeHtmlRangeValue(this.#value, this.#min, this.#max, this.#step);
  }

  get valueAsNumber(): number {
    return this.#value === '' ? Number.NaN : Number(this.#value);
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
  const { open, running } = useFrontHarness();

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

    it('rejects a range manual-input scope belonging to another client', async () => {
      const first = await running();
      const second = await running();
      const manual = second.front.createManualInputs();
      try {
        expect(() =>
          first.front.variable('Engine.throttle').bindRange(new FakeRangeInput(), { manual }),
        ).toThrow('manual inputs must belong to this client');
      } finally {
        manual.close();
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
      createFrontWithTransport({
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
      const deferred = createFrontWithTransport({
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
      const binder = clientVariableBinder(getLowClient(rig.front))!;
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
      expect(getLowClient(rig.front).variables.state.get().run_id).toBe('1');
      expect(getLowClient(rig.front).variables.state.get().peers_omitted).toBe(0);
      expect(getLowClient(rig.front).variables.state.get().variables_omitted).toBe(0);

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
      const op = getLowClient(rig.front).variables.operations.get()[0];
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

  describe('PR3c Fix Round 1 regressions (C3C-B1..C3C-B8)', () => {
    async function switchToRun2WithValue(
      rig: Awaited<ReturnType<typeof running>>,
      throttleValue = 25,
    ): Promise<void> {
      await rig.deliver(
        { type: 'session', session: summary({ id: '2' }) },
        {
          type: 'event',
          run_id: '2',
          event: stateEvent(1, { seq: 1, time_epoch: 1 }),
        },
        makeReadyVarsMsg('2'),
      );
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '2',
        sim_ms: 100,
        paused: false,
        peers: { Engine: { sample_ms: 100, values: { throttle: throttleValue } } },
      });
    }

    it('C3C-B1 (P2.2a): bindRange commitOn:"change" single-run drag commits dragged value 60 on faithful DOM', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const thr = rig.front.variable('Engine.throttle');
      const input = new FakeRangeInput();
      const unbind = thr.bindRange(input, { commitOn: 'change' });
      const writePosts = () => rig.http.requests.filter((r) => r.request.path === 'api/write');
      try {
        await rig.deliver(
          makeValuesMsg(1, 500, false, { Engine: { sample_ms: 500, values: { throttle: 10 } } }, 1),
        );
        expect(input.value).toBe('10');

        input.dispatch('pointerdown', { pointerId: 1 });
        input.value = '60';
        input.dispatch('input');
        expect(writePosts()).toHaveLength(0);
        input.dispatch('pointerup', { pointerId: 1 });
        // Trailing change fires after pointerup (next microtask)
        await Promise.resolve();
        input.dispatch('change');

        expect(writePosts()).toHaveLength(1);
        expect((writePosts()[0].request.body as WriteBody).writes).toEqual({
          Engine: { throttle: 60 },
        });
        writePosts()[0].flush({ run_id: '1', operation: 1 });
        await rig.deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 520 }));
        expect(thr.get().write_status.kind).toBe('applied');
        expect(thr.get().value).toBe(10);
        expect(input.value).toBe('60');
        await rig.deliver(
          makeValuesMsg(1, 510, false, { Engine: { sample_ms: 510, values: { throttle: 20 } } }, 1),
        );
        expect(input.value).toBe('60');
        await rig.deliver(
          makeValuesMsg(1, 520, false, { Engine: { sample_ms: 520, values: { throttle: 35 } } }, 1),
        );
        expect(input.value).toBe('35');
        expect(writePosts()).toHaveLength(1);
      } finally {
        unbind();
      }
    });

    it('C3C-B1 (P2.2b/P2.2c/P4.1/P4.2): bindRange mid-drag Run switch A->B with confirmed Run B value sends 0 writes to Run B across input/change/keyboard/blur', async () => {
      const cases: readonly {
        name: string;
        commitOn: 'input' | 'change';
        kind: 'pointer' | 'keyboard' | 'pointer-blur';
      }[] = [
        { name: 'P2.2b default commitOn:input', commitOn: 'input', kind: 'pointer' },
        { name: 'P2.2c commitOn:change', commitOn: 'change', kind: 'pointer' },
        { name: 'P4.1 keyboard commitOn:change', commitOn: 'change', kind: 'keyboard' },
        { name: 'P4.2 pointer+blur commitOn:input', commitOn: 'input', kind: 'pointer-blur' },
      ];

      for (const tc of cases) {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const thr = rig.front.variable('Engine.throttle');
        const input = new FakeRangeInput();
        const unbind = thr.bindRange(input, { commitOn: tc.commitOn });
        const writePosts = () => rig.http.requests.filter((r) => r.request.path === 'api/write');
        try {
          await rig.deliver(
            makeValuesMsg(
              1,
              500,
              false,
              { Engine: { sample_ms: 500, values: { throttle: 10 } } },
              1,
            ),
          );
          expect(input.value, tc.name).toBe('10');

          if (tc.kind === 'keyboard') {
            input.dispatch('keydown', { key: 'ArrowRight', repeat: false });
          } else {
            input.dispatch('pointerdown', { pointerId: 1 });
          }
          input.value = '60';
          input.dispatch('input');
          if (tc.commitOn === 'input') {
            writePosts().at(-1)?.flush({ run_id: '1', operation: 1 });
            await Promise.resolve();
          }
          if (tc.kind === 'pointer-blur') {
            input.dispatch('blur');
          }

          // Run switch A -> B with transient !can_write + Run B confirmed value 25 before release
          await switchToRun2WithValue(rig, 25);

          if (tc.kind === 'keyboard') {
            input.dispatch('keyup', { key: 'ArrowRight' });
          } else {
            input.dispatch('pointerup', { pointerId: 1 });
          }
          await Promise.resolve();
          input.dispatch('change');

          const run2Posts = writePosts().filter(
            (r) => (r.request.body as WriteBody).run_id === '2',
          );
          expect(run2Posts, tc.name).toHaveLength(0);
          expect(input.value, tc.name).toBe('25');
        } finally {
          unbind();
        }
      }

      // Also verify 0ms pendingCommitTimer snaps DOM value back when no trailing change fires
      const rig2 = await running();
      await rig2.deliver(makeReadyVarsMsg('1'));
      const thr2 = rig2.front.variable('Engine.throttle');
      const inputNoChange = new FakeRangeInput();
      const unbindNoChange = thr2.bindRange(inputNoChange, { commitOn: 'change' });
      try {
        await rig2.deliver(
          makeValuesMsg(1, 500, false, { Engine: { sample_ms: 500, values: { throttle: 10 } } }, 1),
        );
        inputNoChange.dispatch('pointerdown', { pointerId: 1 });
        inputNoChange.value = '60';
        inputNoChange.dispatch('input');
        await switchToRun2WithValue(rig2, 25);
        inputNoChange.dispatch('pointerup', { pointerId: 1 });
        // Still holding '60' during trailing-change window before 0ms expiry
        expect(inputNoChange.value).toBe('60');
        await vi.advanceTimersByTimeAsync(1);
        expect(inputNoChange.value).toBe('25');
        // Subsequent idle AT change(80) commits to Run 2 cleanly
        inputNoChange.value = '80';
        inputNoChange.dispatch('change');
        const run2Posts = rig2.http.requests.filter(
          (r) => r.request.path === 'api/write' && (r.request.body as WriteBody).run_id === '2',
        );
        expect(run2Posts).toHaveLength(1);
        expect((run2Posts[0].request.body as WriteBody).writes).toEqual({
          Engine: { throttle: 80 },
        });
      } finally {
        unbindNoChange();
      }
    });

    it('C3C-B2 (P2.2d): bindRange drag started with no active run (gestureTarget === null) sends 0 writes to newly started Run B', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ session: null }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const thr = rig.front.variable('Engine.throttle');
      const input = new FakeRangeInput();
      const unbind = thr.bindRange(input, { commitOn: 'input' });
      const writePosts = () => rig.http.requests.filter((r) => r.request.path === 'api/write');
      try {
        // pointerdown while NO run is active -> pins gestureTarget = null
        input.dispatch('pointerdown', { pointerId: 1 });

        // Run B starts mid-drag and delivers confirmed value 25
        await rig.deliver(
          { type: 'session', session: summary({ id: 'run-B' }) },
          {
            type: 'event',
            run_id: 'run-B',
            event: stateEvent(1, { seq: 1, time_epoch: 1 }),
          },
          makeReadyVarsMsg('run-B'),
        );
        await rig.deliver({
          type: 'values',
          watch_id: 1,
          run_id: 'run-B',
          sim_ms: 100,
          paused: false,
          peers: { Engine: { sample_ms: 100, values: { throttle: 25 } } },
        });

        input.value = '60';
        input.dispatch('input');
        input.dispatch('pointerup', { pointerId: 1 });
        await Promise.resolve();
        input.dispatch('change');

        expect(writePosts()).toHaveLength(0);
        expect(input.value).toBe('25');
      } finally {
        unbind();
      }
    });

    it('C3C-B3 (P2.2e): bindRange onInput reentrant unbind sends 0 writes and throwing onInput is isolated without dropping writeLatest', async () => {
      const errors: unknown[] = [];
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const front = createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http.transport,
        socket: fake.factory,
        autoConnect: false,
        onError: (err) => errors.push(err),
      });
      getLowClient(front).connect();
      const sock = fake.sockets[0];
      sock.open();
      sock.send({ ...helloMsg({ session: summary({ id: '1' }) }), stream_seq: 1 });
      sock.send({
        type: 'event',
        stream_seq: 2,
        run_id: '1',
        event: stateEvent(1, { seq: 1, time_epoch: 1 }),
      });
      sock.send({ ...makeReadyVarsMsg('1'), stream_seq: 3 });
      sock.send({ type: 'synced', stream_seq: 4, run_id: '1', last_seq: 40 });
      await vi.advanceTimersByTimeAsync(200);

      const thr = front.variable('Engine.throttle');
      const writePosts = () => http.requests.filter((r) => r.request.path === 'api/write');

      try {
        // Subtest 1: reentrant unbind() inside onInput sends 0 writes
        const input1 = new FakeRangeInput();
        let unbind1: () => void = () => undefined;
        unbind1 = thr.bindRange(input1, {
          commitOn: 'input',
          onInput: () => {
            unbind1();
          },
        });
        input1.dispatch('pointerdown', { pointerId: 1 });
        input1.value = '42';
        input1.dispatch('input');
        expect(writePosts()).toHaveLength(0);
        expect(input1.listenerCount()).toBe(0);

        // Subtest 2: throwing onInput routes error to onError and still sends writeLatest(55)
        const input2 = new FakeRangeInput();
        const unbind2 = thr.bindRange(input2, {
          commitOn: 'input',
          onInput: () => {
            throw new Error('ui boom');
          },
        });
        try {
          input2.dispatch('pointerdown', { pointerId: 2 });
          input2.value = '55';
          expect(() => input2.dispatch('input')).not.toThrow();
          expect(errors).toHaveLength(1);
          expect((errors[0] as Error).message).toBe('ui boom');
          expect(writePosts()).toHaveLength(1);
          expect((writePosts()[0].request.body as WriteBody).writes).toEqual({
            Engine: { throttle: 55 },
          });
        } finally {
          unbind2();
        }
      } finally {
        front.close();
      }
    });

    it('C3C-B4 (P3.3a & P3.6): front.variables(refs) gates group.paused on pauseStopPoint.paused, subscribes to front.clock, and keeps group.get() side-effect-free', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      await rig.deliver({
        type: 'event',
        run_id: '1',
        event: stateEvent(2, {
          seq: 11,
          paused: false,
          paused_at_ms: null,
          paused_at_ns: null,
          time_epoch: 1,
        }),
      });

      const refs = { thr: 'Engine.throttle', mode: 'Engine.mode' } as const;
      const group = rig.front.variables(refs);
      const notifications: VariableGroupSnapshot<typeof refs>[] = [];
      const stop = group.subscribe((s) => notifications.push(s), { immediate: true });
      try {
        // P3.3a: Watch values(paused: true, time_epoch: 2) arrives BEFORE event(state: paused)
        await rig.deliver({
          type: 'values',
          watch_id: 1,
          run_id: '1',
          sim_ms: 100,
          sim_ns: 100_000_000,
          time_epoch: 2,
          paused: true,
          holding: false,
          peers: {
            Engine: {
              sample_ms: 100,
              sample_ns: 100_000_000,
              sample_seq: 10,
              values: { throttle: 50, mode: 1 },
            },
          },
        });
        expect(group.get().run).toBe('running');
        expect(group.get().paused).toBe(false);

        // Once event(state: paused, paused_at_ns: 100_000_000, time_epoch: 2) arrives, group.paused flips true
        await rig.deliver({
          type: 'event',
          run_id: '1',
          event: {
            ...pausedState(3, 100),
            seq: 12,
            paused_at_ns: 100_000_000,
            time_epoch: 2,
          },
        });
        expect(group.get().run).toBe('paused');
        expect(group.get().paused).toBe(true);

        // Resume and test P3.6: another variable's watch advances front.clock.sim_ms
        await rig.deliver({
          type: 'event',
          run_id: '1',
          event: stateEvent(4, {
            seq: 13,
            paused: false,
            paused_at_ms: null,
            paused_at_ns: null,
            time_epoch: 3,
          }),
        });
        const other = rig.front.variable('Engine.throttle');
        const stopOther = other.subscribe(() => undefined);
        try {
          // Deliver values on watch_id 2 (or via time event) that advances front.clock.sim_ms
          await rig.deliver({
            type: 'event',
            run_id: '1',
            event: {
              event: 'time',
              seq: 14,
              sim_ms: 777,
              speed: 1,
              actual_speed: 1,
              pacing: 'on-time',
            },
          });
          const beforeReadCount = notifications.length;
          const snap = group.get();
          expect(snap.sim_ms).toBe(777);
          // Reading group.get() must NEVER synchronously fire subscriber notifications
          expect(notifications.length).toBe(beforeReadCount);
          expect(Object.is(group.get(), snap)).toBe(true);
        } finally {
          stopOther();
        }
      } finally {
        stop();
      }
    });

    it('C3C-B5 (P1.5 & NB-3): FrontVariable.subscribe({ signal }) releases activeVariables on abort and rolls back count on syncWatchPeriod throw', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));

      // P1.5: subscribe solely with AbortSignal, discard unsub, abort -> activeVariables must release
      const ac = new AbortController();
      const v0 = rig.front.variable('Engine.leaked_target');
      v0.subscribe(() => undefined, { signal: ac.signal });
      ac.abort();

      // Add >64 idle variables and switch runs to trigger prune of non-active entries
      for (let i = 0; i < 70; i += 1) {
        rig.front.variable(`Engine.pad_${i}`);
      }
      await switchToRun2WithValue(rig, 25);

      const v1 = rig.front.variable('Engine.leaked_target');
      expect(Object.is(v1, v0)).toBe(false);

      // NB-3: count > 0 syncWatchPeriod throw rolls back count & subPeriods cleanly
      const thr = rig.front.variable('Engine.throttle');
      const stop1 = thr.subscribe(() => undefined, { periodMs: 100 });
      await rig.turn();
      const origWatch = getLowClient(rig.front).variables.watch.bind(
        getLowClient(rig.front).variables,
      );
      const watchSpy = vi
        .spyOn(getLowClient(rig.front).variables, 'watch')
        .mockImplementationOnce(() => {
          throw new Error('watch boom');
        })
        .mockImplementation(origWatch);
      try {
        expect(() => thr.subscribe(() => undefined, { periodMs: 20 })).toThrow('watch boom');
      } finally {
        watchSpy.mockRestore();
      }
      // Unsubscribing the 1st subscriber must reach count === 0 and close the watch
      const sentBefore = rig.socket.sent.length;
      stop1();
      await rig.turn();
      const unwatchMsgs = rig.socket.sent
        .slice(sentBefore)
        .filter((m) => (m as { type?: string } | null)?.type === 'unwatch');
      expect(unwatchMsgs.length).toBeGreaterThanOrEqual(1);
    });

    it('C3C-B6 (P1.6): PanelVariableHandle.get() returns Object.is-identical snapshot while unchanged', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const handle = createPanelVariableHandle(rig.front, 'Engine.throttle');
      const unsub = handle.subscribe(() => undefined);
      try {
        const snap1 = handle.get();
        const snap2 = handle.get();
        expect(Object.is(snap1, snap2)).toBe(true);

        await rig.deliver(
          makeValuesMsg(1, 500, false, { Engine: { sample_ms: 500, values: { throttle: 45 } } }, 1),
        );
        const snap3 = handle.get();
        expect(Object.is(snap3, snap1)).toBe(false);
        expect(Object.is(handle.get(), snap3)).toBe(true);
      } finally {
        unsub();
      }
    });

    it('C3C-B7 (P3.4): FlatVariableWrites rejects prototype-pollution key segments with 0 HTTP POSTs', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const forbiddenKeys = [
        '__proto__.x',
        'Engine.__proto__',
        'constructor.x',
        'Engine.constructor',
        'prototype.x',
        'Engine.prototype',
      ];
      for (const badKey of forbiddenKeys) {
        const payload = Object.defineProperty({}, badKey, {
          value: 1,
          enumerable: true,
          configurable: true,
        }) as Record<string, number>;
        await expect(rig.front.enqueueVariables(payload), badKey).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
        await expect(rig.front.writeVariables(payload), badKey).rejects.toMatchObject({
          code: 'invalid-argument',
          outcome: 'refused',
        });
      }
      expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
    });

    it('C3C-B8: write-outcome normalizeOperationDetail checks boolean strictly and type aliases match contract', () => {
      const connOpts: FrontConnectionOptions = { autoConnect: false };
      const lowWait: WriteWaitOptions = { timeoutMs: 1000 };
      const highWait: WriteAppliedWaitOptions = { ...lowWait, allowPausedWait: true };
      expect(connOpts.autoConnect).toBe(false);
      expect(highWait.allowPausedWait).toBe(true);

      const op = normalizeOperationDetail({
        run_id: '1',
        seq: 1,
        state: 'applied',
        done: 'false',
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 100,
            late: 'false',
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      expect(op?.done).toBe(false);
      expect(op?.peers['Engine']?.late).toBe(false);
    });
  });

  describe('PR3c Fix Round 2 regressions (C3C-R2-B1)', () => {
    function makeVehicleRangeVarsMsg(runId: string, rpmMax = 5000) {
      return {
        type: 'variables',
        run_id: runId,
        variables: makeVariablesSummary([
          {
            name: 'Engine',
            connected: true,
            variables: [
              makeVarDef('rpm', { unit: 'rpm', min: 0, max: rpmMax, step: 1 }),
              makeVarDef('temp', { unit: 'degC', min: -40, max: 120, step: 1 }),
              makeVarDef('pedal', { unit: 'ratio', min: 0, max: 1, step: 0.01 }),
            ],
          },
        ]),
      };
    }

    const midDragRunSwitchCases: readonly {
      name: string;
      varName: 'rpm' | 'temp' | 'pedal';
      ref: string;
      commitOn: 'input' | 'change';
      gesture: 'pointer' | 'keyboard';
      runARpmMax: number;
      runBRpmMax: number;
      initialA: number;
      dragA: number;
      confirmedB: number;
      followUpB: number;
      expectedMinB: string;
      expectedMaxB: string;
      expectedStepB: string;
    }[] = [
      {
        name: 'Engine.rpm (0..5000 -> 0..4000, drag 3000, pointer, commitOn:input)',
        varName: 'rpm',
        ref: 'Engine.rpm',
        commitOn: 'input',
        gesture: 'pointer',
        runARpmMax: 5000,
        runBRpmMax: 4000,
        initialA: 1200,
        dragA: 3000,
        confirmedB: 2500,
        followUpB: 3200,
        expectedMinB: '0',
        expectedMaxB: '4000',
        expectedStepB: '1',
      },
      {
        name: 'Engine.rpm (0..5000 -> 0..2000, drag 3000, keyboard, commitOn:change)',
        varName: 'rpm',
        ref: 'Engine.rpm',
        commitOn: 'change',
        gesture: 'keyboard',
        runARpmMax: 5000,
        runBRpmMax: 2000,
        initialA: 1200,
        dragA: 3000,
        confirmedB: 1500,
        followUpB: 1800,
        expectedMinB: '0',
        expectedMaxB: '2000',
        expectedStepB: '1',
      },
      {
        name: 'Engine.temp (-40..120, drag -20, pointer, commitOn:input)',
        varName: 'temp',
        ref: 'Engine.temp',
        commitOn: 'input',
        gesture: 'pointer',
        runARpmMax: 5000,
        runBRpmMax: 4000,
        initialA: 20,
        dragA: -20,
        confirmedB: -15,
        followUpB: -10,
        expectedMinB: '-40',
        expectedMaxB: '120',
        expectedStepB: '1',
      },
      {
        name: 'Engine.pedal (0..1 step 0.01, drag 0.5, pointer, commitOn:input)',
        varName: 'pedal',
        ref: 'Engine.pedal',
        commitOn: 'input',
        gesture: 'pointer',
        runARpmMax: 5000,
        runBRpmMax: 4000,
        initialA: 0.1,
        dragA: 0.5,
        confirmedB: 0.25,
        followUpB: 0.75,
        expectedMinB: '0',
        expectedMaxB: '1',
        expectedStepB: '0.01',
      },
    ];

    it.each(midDragRunSwitchCases)(
      'C3C-R2-B1 (R2-P4.5): bindRange locks min/max/step during mid-drag Run switch A->B ($name)',
      async (tc) => {
        const rig = await running();
        await rig.deliver(makeVehicleRangeVarsMsg('1', tc.runARpmMax));
        const v = rig.front.variable(tc.ref);
        const input = new FakeRangeInput();
        const unbind = v.bindRange(input, { commitOn: tc.commitOn });
        const writePosts = () => rig.http.requests.filter((r) => r.request.path === 'api/write');
        try {
          await rig.deliver(
            makeValuesMsg(
              1,
              500,
              false,
              { Engine: { sample_ms: 500, values: { [tc.varName]: tc.initialA } } },
              1,
            ),
          );
          expect(input.value).toBe(String(tc.initialA));

          if (tc.gesture === 'keyboard') {
            input.dispatch('keydown', { key: 'ArrowRight', repeat: false });
          } else {
            input.dispatch('pointerdown', { pointerId: 1 });
          }
          input.value = String(tc.dragA);
          input.dispatch('input');
          if (tc.commitOn === 'input') {
            writePosts().at(-1)?.flush({ run_id: '1', operation: 1 });
            await Promise.resolve();
          }

          // Step 1 of Run switch A -> B: session('2') stages Run switch, clearing min/max/step to null
          // before Run B's schema or values arrive.
          await rig.deliver({ type: 'session', session: summary({ id: '2' }) });
          const valueDuringStageSwitch = input.value;

          // Step 2 of Run switch A -> B: Run B state, schema, and confirmed value outside [0, 100] arrive.
          await rig.deliver(
            {
              type: 'event',
              run_id: '2',
              event: stateEvent(1, { seq: 1, time_epoch: 1 }),
            },
            makeVehicleRangeVarsMsg('2', tc.runBRpmMax),
          );
          await rig.deliver({
            type: 'values',
            watch_id: 1,
            run_id: '2',
            sim_ms: 100,
            paused: false,
            peers: { Engine: { sample_ms: 100, values: { [tc.varName]: tc.confirmedB } } },
          });
          const valueBeforeRelease = input.value;

          if (tc.gesture === 'keyboard') {
            input.dispatch('keyup', { key: 'ArrowRight' });
          } else {
            input.dispatch('pointerup', { pointerId: 1 });
          }
          await Promise.resolve();
          input.dispatch('change');

          const run2Posts = writePosts().filter(
            (r) => (r.request.body as WriteBody).run_id === '2',
          );
          expect(run2Posts).toHaveLength(0);
          expect(valueDuringStageSwitch).toBe(String(tc.dragA));
          expect(valueBeforeRelease).toBe(String(tc.dragA));
          expect(input.min).toBe(tc.expectedMinB);
          expect(input.max).toBe(tc.expectedMaxB);
          expect(input.step).toBe(tc.expectedStepB);
          expect(input.value).toBe(String(tc.confirmedB));

          // Follow one step beyond unlock: legitimate operation on Run B commits cleanly.
          input.value = String(tc.followUpB);
          input.dispatch('change');
          const afterUnlockPosts = writePosts().filter(
            (r) => (r.request.body as WriteBody).run_id === '2',
          );
          expect(afterUnlockPosts).toHaveLength(1);
          expect((afterUnlockPosts[0].request.body as WriteBody).writes).toEqual({
            Engine: { [tc.varName]: tc.followUpB },
          });
        } finally {
          unbind();
        }
      },
    );

    it('C3C-R2-B1: atomic min/max/step->value restore across 0ms expiry, pointercancel, and initial bindRange attach', async () => {
      // Sanity-check FakeRangeInput's HTML Living Standard §4.10.5.1.13 sanitization directly:
      const probe = new FakeRangeInput();
      probe.min = '0';
      probe.max = '5000';
      probe.step = '1';
      probe.value = '3000';
      expect(probe.value).toBe('3000');
      probe.max = '';
      expect(probe.value).toBe('100');
      probe.min = '0';
      probe.max = '1';
      probe.step = 'any';
      probe.value = '0.333';
      expect(probe.value).toBe('0.333');
      probe.step = '';
      expect(probe.value).toBe('0');

      // Unlock via 0ms pendingCommitTimer expiry (no trailing `change`) AND `pointercancel`,
      // plus initial `bindRange` attach onto already-confirmed values outside [0, 100]:
      const rig2 = await running();
      await rig2.deliver(makeVehicleRangeVarsMsg('1', 5000));
      const stopWarm = rig2.front
        .variables({ rpm: 'Engine.rpm', temp: 'Engine.temp', pedal: 'Engine.pedal' })
        .subscribe(() => undefined);
      const rpm = rig2.front.variable('Engine.rpm');
      const inputNoChange = new FakeRangeInput();
      const unbindNoChange = rpm.bindRange(inputNoChange, { commitOn: 'change' });
      try {
        await rig2.deliver(
          makeValuesMsg(
            1,
            500,
            false,
            { Engine: { sample_ms: 500, values: { rpm: 1200, temp: 20, pedal: 0.1 } } },
            1,
          ),
        );
        inputNoChange.dispatch('pointerdown', { pointerId: 1 });
        inputNoChange.value = '3000';
        inputNoChange.dispatch('input');
        await rig2.deliver({ type: 'session', session: summary({ id: '2' }) });
        await rig2.deliver(
          {
            type: 'event',
            run_id: '2',
            event: stateEvent(1, { seq: 1, time_epoch: 1 }),
          },
          makeVehicleRangeVarsMsg('2', 4000),
        );
        await rig2.deliver({
          type: 'values',
          watch_id: 1,
          run_id: '2',
          sim_ms: 100,
          paused: false,
          peers: {
            Engine: { sample_ms: 100, values: { rpm: 2500, temp: -15, pedal: 0.25 } },
          },
        });
        inputNoChange.dispatch('pointerup', { pointerId: 1 });
        expect(inputNoChange.value).toBe('3000');
        await vi.advanceTimersByTimeAsync(1);
        expect(
          rig2.http.requests.filter(
            (r) => r.request.path === 'api/write' && (r.request.body as WriteBody).run_id === '2',
          ),
        ).toHaveLength(0);
        expect(inputNoChange.min).toBe('0');
        expect(inputNoChange.max).toBe('4000');
        expect(inputNoChange.step).toBe('1');
        expect(inputNoChange.value).toBe('2500');

        // Initial attach onto already-confirmed values outside [0, 100] (2500, -15, 0.25)
        // must write min/max/step BEFORE value so stale [0, 100] defaults never clamp them:
        const inputAttachRpm = new FakeRangeInput();
        const unbindAttachRpm = rpm.bindRange(inputAttachRpm);
        try {
          expect(inputAttachRpm.min).toBe('0');
          expect(inputAttachRpm.max).toBe('4000');
          expect(inputAttachRpm.step).toBe('1');
          expect(inputAttachRpm.value).toBe('2500');
        } finally {
          unbindAttachRpm();
        }

        const pedal = rig2.front.variable('Engine.pedal');
        const inputAttachPedal = new FakeRangeInput();
        const unbindAttachPedal = pedal.bindRange(inputAttachPedal);
        try {
          expect(inputAttachPedal.min).toBe('0');
          expect(inputAttachPedal.max).toBe('1');
          expect(inputAttachPedal.step).toBe('0.01');
          expect(inputAttachPedal.value).toBe('0.25');
        } finally {
          unbindAttachPedal();
        }

        // pointercancel during Run switch B -> C restores immediately without clamping to [0, 100]
        const temp = rig2.front.variable('Engine.temp');
        const inputCancel = new FakeRangeInput();
        const unbindCancel = temp.bindRange(inputCancel, { commitOn: 'input' });
        try {
          expect(inputCancel.min).toBe('-40');
          expect(inputCancel.max).toBe('120');
          expect(inputCancel.step).toBe('1');
          expect(inputCancel.value).toBe('-15');

          inputCancel.dispatch('pointerdown', { pointerId: 7 });
          inputCancel.value = '-20';
          inputCancel.dispatch('input');
          rig2.http.requests.at(-1)?.flush({ run_id: '2', operation: 1 });
          await Promise.resolve();

          await rig2.deliver({ type: 'session', session: summary({ id: '3' }) });
          await rig2.deliver(
            {
              type: 'event',
              run_id: '3',
              event: stateEvent(1, { seq: 1, time_epoch: 1 }),
            },
            makeVehicleRangeVarsMsg('3', 4000),
          );
          await rig2.deliver({
            type: 'values',
            watch_id: 1,
            run_id: '3',
            sim_ms: 100,
            paused: false,
            peers: {
              Engine: { sample_ms: 100, values: { rpm: 2500, temp: -25, pedal: 0.25 } },
            },
          });
          inputCancel.dispatch('pointercancel', { pointerId: 7 });
          expect(
            rig2.http.requests.filter(
              (r) => r.request.path === 'api/write' && (r.request.body as WriteBody).run_id === '3',
            ),
          ).toHaveLength(0);
          expect(inputCancel.min).toBe('-40');
          expect(inputCancel.max).toBe('120');
          expect(inputCancel.step).toBe('1');
          expect(inputCancel.value).toBe('-25');
        } finally {
          unbindCancel();
        }
      } finally {
        unbindNoChange();
        stopWarm();
      }
    });
  });

  describe('PR3c External Review Item #1 regressions (writeLatest pending abort ownership)', () => {
    it('restores active owner when pending writeLatest is aborted via AbortController so writing clears on settlement and new samples', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const throttle = rig.front.variable('Engine.throttle');
      const group = rig.front.variables({ throttle: 'Engine.throttle' });
      const lowBind = getLowClient(rig.front).variables.bind({ peer: 'Engine', name: 'throttle' });
      const seenViews: { writing: boolean; pending_value: unknown; display_value: unknown }[] = [];
      const stopVar = throttle.subscribe((v) => {
        seenViews.push({
          writing: v.writing,
          pending_value: v.pending_value,
          display_value: v.display_value,
        });
      });
      const stopGroup = group.subscribe(() => undefined);

      try {
        // 1. writeLatest(10) in flight (hold HTTP response)
        throttle.writeLatest(10);
        const post10 = rig.http.expectOne('api/write');
        expect((post10.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 10 } });
        expect(throttle.get()).toMatchObject({
          writing: true,
          write_phase: 'sending',
          pending_value: null,
          display_value: 10,
        });

        // 2. Queue pending writeLatest(20, { signal }) using standard AbortController
        const controller = new AbortController();
        throttle.writeLatest(20, { signal: controller.signal });
        expect(throttle.get()).toMatchObject({
          writing: true,
          pending_value: 20,
          display_value: 20,
        });
        expect(lowBind.state.get().pending).toBe(20);

        // 3. Abort only the unsent 20
        controller.abort();
        expect(throttle.get()).toMatchObject({
          writing: true,
          write_phase: 'sending',
          pending_value: null,
          display_value: 10,
        });
        expect(lowBind.state.get().pending).toBe(10);

        // 4. Deliver HTTP 200 acceptance and WS applied for 10
        post10.flush({ run_id: '1', operation: 1 });
        await Promise.resolve();
        expect(throttle.get()).toMatchObject({
          writing: true,
          write_phase: 'queued',
          pending_value: null,
          display_value: 10,
        });

        await rig.deliver(makeOperationMsg(1, 'applied', true));

        // Only the single POST for 10 was sent; 0 POSTs for aborted 20.
        expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
        expect(throttle.get()).toMatchObject({
          writing: false,
          write_phase: 'applied',
          write_status: { kind: 'applied', seq: 1, value: 10 },
          pending_value: null,
        });
        expect(lowBind.state.get().pending).toBeNull();
        expect(group.get().views.throttle.writing).toBe(false);
        expect(seenViews.at(-1)?.writing).toBe(false);

        // 5. Deliver a new measured sample reading (12)
        await rig.deliver(
          makeValuesMsg(1, 200, false, {
            Engine: { sample_ms: 200, values: { throttle: 12 } },
          }),
        );
        expect(throttle.get()).toMatchObject({
          value: 12,
          display_value: 12,
          pending_value: null,
          writing: false,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();
        expect(group.get().views.throttle).toMatchObject({
          value: 12,
          display_value: 12,
          writing: false,
        });

        // 6. Follow-up normal write after abort succeeds and clears cleanly
        throttle.writeLatest(40);
        const post40 = rig.http.expectOne('api/write');
        expect((post40.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 40 } });
        post40.flush({ run_id: '1', operation: 2 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(2, 'applied', true));
        await rig.deliver(
          makeValuesMsg(1, 300, false, {
            Engine: { sample_ms: 300, values: { throttle: 40 } },
          }),
        );
        expect(throttle.get()).toMatchObject({
          value: 40,
          display_value: 40,
          pending_value: null,
          writing: false,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();

        // 7. Also verify WS rejected and HTTP failure settlements after pending abort clear writing
        throttle.writeLatest(50);
        const post50 = rig.http.expectOne('api/write');
        const cRej = new AbortController();
        throttle.writeLatest(60, { signal: cRej.signal });
        cRej.abort();
        post50.flush({ run_id: '1', operation: 3 });
        await Promise.resolve();
        await rig.deliver(
          makeOperationMsg(3, 'rejected', true, { reason: 'rejected by ECU', applied_writes: 0 }),
        );
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'not-applied',
          write_status: { kind: 'failed' },
        });
        expect(lowBind.state.get().pending).toBeNull();

        throttle.writeLatest(70);
        const post70 = rig.http.expectOne('api/write');
        const cHttp = new AbortController();
        throttle.writeLatest(80, { signal: cHttp.signal });
        cHttp.abort();
        post70.flush(
          { code: 'internal', message: 'server error' },
          { status: 500, statusText: 'Internal Server Error' },
        );
        await Promise.resolve();
        await Promise.resolve();
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'unknown',
        });
        expect(lowBind.state.get().pending).toBeNull();

        throttle.writeLatest(75);
        const post75 = rig.http.expectOne('api/write');
        const cRefused = new AbortController();
        throttle.writeLatest(85, { signal: cRefused.signal });
        cRefused.abort();
        post75.flush(
          { code: 'bad-value', message: 'value out of range' },
          { status: 400, statusText: 'Bad Request' },
        );
        await Promise.resolve();
        await Promise.resolve();
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'not-applied',
        });
        expect(lowBind.state.get().pending).toBeNull();
      } finally {
        stopVar();
        stopGroup();
        lowBind.close();
      }
    });

    it('clears writing cleanly after multi-replace pendingLatest abort, explicit in-flight + pending abort, waitQueue abort, and positive no-abort control', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const throttle = rig.front.variable('Engine.throttle');
      const lowBind = getLowClient(rig.front).variables.bind({ peer: 'Engine', name: 'throttle' });
      const stopVar = throttle.subscribe(() => undefined);

      try {
        // (a) Multi-replace: writeLatest(10) -> writeLatest(20) -> writeLatest(30, { signal }) -> abort() -> 10 settles
        throttle.writeLatest(10);
        const p10 = rig.http.expectOne('api/write');
        throttle.writeLatest(20);
        const c30 = new AbortController();
        throttle.writeLatest(30, { signal: c30.signal });
        expect(throttle.get().pending_value).toBe(30);
        c30.abort();
        expect(throttle.get()).toMatchObject({ writing: true, pending_value: null });
        expect(lowBind.state.get().pending).toBe(10);
        p10.flush({ run_id: '1', operation: 1 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(1, 'applied', true));
        // Only the single POST for 10 was sent; 0 POSTs for replaced 20 or aborted 30.
        expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();

        // (b) Explicit enqueue(10) in-flight -> writeLatest(20, { signal }) -> abort() -> 10 settles (applied & rejected)
        const eq10 = throttle.enqueue(10);
        const reqEq10 = rig.http.expectOne('api/write');
        const cAfterEq = new AbortController();
        throttle.writeLatest(20, { signal: cAfterEq.signal });
        expect(lowBind.state.get().pending).toBe(20);
        cAfterEq.abort();
        expect(throttle.get()).toMatchObject({ writing: true, pending_value: null });
        expect(lowBind.state.get().pending).toBe(10);
        reqEq10.flush({ run_id: '1', operation: 2 });
        await eq10;
        await rig.deliver(makeOperationMsg(2, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();

        const eq11 = throttle.enqueue(11);
        const reqEq11 = rig.http.expectOne('api/write');
        const cAfterEqFail = new AbortController();
        throttle.writeLatest(21, { signal: cAfterEqFail.signal });
        cAfterEqFail.abort();
        expect(lowBind.state.get().pending).toBe(11);
        reqEq11.flush({ run_id: '1', operation: 3 });
        await eq11;
        await rig.deliver(
          makeOperationMsg(3, 'rejected', true, { reason: 'out of range', applied_writes: 0 }),
        );
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'not-applied',
          write_status: { kind: 'failed' },
        });
        expect(lowBind.state.get().pending).toBeNull();

        // (c) writeLatest(10) in-flight -> explicit enqueue(20, { signal }) in waitQueue -> abort() -> 10 settles
        throttle.writeLatest(10);
        const reqW10 = rig.http.expectOne('api/write');
        const cWait = new AbortController();
        const waitP = throttle.enqueue(20, { signal: cWait.signal }).catch((e: unknown) => e);
        cWait.abort();
        expect(await waitP).toMatchObject({ code: 'aborted', outcome: 'refused' });
        reqW10.flush({ run_id: '1', operation: 4 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(4, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();

        // (d) Positive control (no abort): writeLatest(15) -> writeLatest(25) -> both settle -> writing === false
        throttle.writeLatest(15);
        const req15 = rig.http.expectOne('api/write');
        throttle.writeLatest(25);
        req15.flush({ run_id: '1', operation: 5 });
        await Promise.resolve();
        const req25 = rig.http.expectOne('api/write');
        expect((req25.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 25 } });
        req25.flush({ run_id: '1', operation: 6 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(5, 'applied', true));
        expect(throttle.get().writing).toBe(true);
        await rig.deliver(makeOperationMsg(6, 'applied', true));
        expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowBind.state.get().pending).toBeNull();
      } finally {
        stopVar();
        lowBind.close();
      }
    });

    it('preserves newer owners after pendingLatest abort across subsequent writeLatest, waitQueue explicit writes, and already-settled queued writes', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const throttle = rig.front.variable('Engine.throttle');
      const mode = rig.front.variable('Engine.mode');
      const lowThrottle = getLowClient(rig.front).variables.bind({
        peer: 'Engine',
        name: 'throttle',
      });
      const stopVar = throttle.subscribe(() => undefined);

      try {
        // (a) writeLatest(10) -> writeLatest(20, { signal }) -> abort() -> writeLatest(30) -> 10 settles MUST NOT clear 30
        throttle.writeLatest(10);
        const req10 = rig.http.expectOne('api/write');
        const c20 = new AbortController();
        throttle.writeLatest(20, { signal: c20.signal });
        c20.abort();
        throttle.writeLatest(30);
        expect(throttle.get()).toMatchObject({
          writing: true,
          pending_value: 30,
          display_value: 30,
        });
        req10.flush({ run_id: '1', operation: 1 });
        await Promise.resolve();
        const req30 = rig.http.expectOne('api/write');
        expect((req30.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 30 } });

        // 10 settles applied while 30 is still sending: MUST preserve 30's ownership
        await rig.deliver(makeOperationMsg(1, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: true,
          display_value: 30,
          write_phase: 'sending',
        });
        expect(lowThrottle.state.get().pending).toBe(30);

        req30.flush({ run_id: '1', operation: 2 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(2, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowThrottle.state.get().pending).toBeNull();

        // (b) writeLatest(10) in-flight -> enqueue(20) waiting -> writeLatest(30, { signal }) -> abort()
        // Ordering 10 -> 20 preserved; 10 settling MUST NOT clear 20; 20 settling clears writing
        throttle.writeLatest(10);
        const reqB10 = rig.http.expectOne('api/write');
        const eqB20 = throttle.enqueue(20);
        const cB30 = new AbortController();
        throttle.writeLatest(30, { signal: cB30.signal });
        cB30.abort();
        expect(throttle.get()).toMatchObject({ writing: true, pending_value: null });
        expect(lowThrottle.state.get().pending).toBe(10);

        reqB10.flush({ run_id: '1', operation: 3 });
        await Promise.resolve();
        const reqB20 = rig.http.expectOne('api/write');
        expect((reqB20.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 20 } });

        // 10 settles applied while 20 is in-flight -> 20 remains owner
        await rig.deliver(makeOperationMsg(3, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: true,
          display_value: 20,
          write_phase: 'sending',
        });
        expect(lowThrottle.state.get().pending).toBe(20);

        reqB20.flush({ run_id: '1', operation: 4 });
        await eqB20;
        await rig.deliver(makeOperationMsg(4, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowThrottle.state.get().pending).toBeNull();

        // (c) Already-accepted queued write settles BEFORE pendingLatest aborts while multi-key explicit waits on sibling key
        throttle.writeLatest(45);
        const reqC45 = rig.http.expectOne('api/write');
        reqC45.flush({ run_id: '1', operation: 5 });
        await Promise.resolve();
        // Hold sibling key Engine.mode busy so multi-key explicit stays in waitQueue on Engine.throttle
        mode.writeLatest('DRIVE');
        const reqMode = rig.http.expectOne('api/write');
        const cMulti = new AbortController();
        const multiP = rig.front
          .enqueueVariables(
            { 'Engine.throttle': 55, 'Engine.mode': 'SPORT' },
            { signal: cMulti.signal },
          )
          .catch((e: unknown) => e);
        const cC65 = new AbortController();
        throttle.writeLatest(65, { signal: cC65.signal });
        expect(throttle.get()).toMatchObject({ writing: true, pending_value: 65 });

        // Queued op 5 (45) settles BEFORE cC65 aborts!
        await rig.deliver(makeOperationMsg(5, 'applied', true));
        // Now abort pendingLatest(65) AND abort waiting multi-key explicit -> must NOT resurrect settled 45!
        cC65.abort();
        expect(lowThrottle.state.get().pending).toBeNull();
        expect(throttle.get().writing).toBe(true); // multi-key still in waitQueue
        cMulti.abort();
        expect(await multiP).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowThrottle.state.get().pending).toBeNull();

        reqMode.flush({ run_id: '1', operation: 6 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(6, 'applied', true));

        // (d) Queued unsettled owner still active when pendingLatest aborts: restored while queued, cleared when settled
        throttle.writeLatest(46);
        const reqD46 = rig.http.expectOne('api/write');
        reqD46.flush({ run_id: '1', operation: 7 });
        await Promise.resolve();
        mode.writeLatest('OFF');
        const reqModeD = rig.http.expectOne('api/write');
        const cMultiD = new AbortController();
        const multiDP = rig.front
          .enqueueVariables(
            { 'Engine.throttle': 56, 'Engine.mode': 'DRIVE' },
            { signal: cMultiD.signal },
          )
          .catch((e: unknown) => e);
        const cD66 = new AbortController();
        throttle.writeLatest(66, { signal: cD66.signal });
        expect(lowThrottle.state.get().pending).toBe(66);

        // Abort pendingLatest(66) while op 7 (46) is still queued -> restores 46 as pending owner
        cD66.abort();
        expect(lowThrottle.state.get().pending).toBe(46);
        // Cancel waiting multi-key, then settle op 7 -> pending and writing clear cleanly
        cMultiD.abort();
        expect(await multiDP).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(throttle.get().writing).toBe(true);
        await rig.deliver(makeOperationMsg(7, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
          write_phase: 'applied',
        });
        expect(lowThrottle.state.get().pending).toBeNull();

        reqModeD.flush({ run_id: '1', operation: 8 });
        await Promise.resolve();
        await rig.deliver(makeOperationMsg(8, 'applied', true));

        // (e) silentView explicit write in-flight -> writeLatest(77, { signal }) -> abort() MUST NOT attribute silentView to pending
        const binder = clientVariableBinder(getLowClient(rig.front))!;
        const silentP = binder.enqueueExplicit(
          { Engine: { throttle: 75 } },
          {
            pinnedTarget: getLowClient(rig.front).session.currentTarget(),
            checkGate: () => null,
            silentView: true,
          },
        );
        const reqSilent = rig.http.expectOne('api/write');
        const cSilent = new AbortController();
        throttle.writeLatest(77, { signal: cSilent.signal });
        expect(lowThrottle.state.get().pending).toBe(77);
        cSilent.abort();
        expect(lowThrottle.state.get().pending).toBeNull();
        reqSilent.flush({ run_id: '1', operation: 9 });
        await silentP;
        await rig.deliver(makeOperationMsg(9, 'applied', true));
        expect(throttle.get()).toMatchObject({
          writing: false,
          pending_value: null,
        });
        expect(lowThrottle.state.get().pending).toBeNull();
      } finally {
        stopVar();
        lowThrottle.close();
      }
    });

    it('EXT1-B1: does not resurrect aborted pendingLatest during startExplicitAdmission finalGateError rollback (HTTP 200 and HTTP 500)', async () => {
      for (const mode of ['http200', 'http500'] as const) {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const group = rig.front.variables({ throttle: 'Engine.throttle' });
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        const ac = new AbortController();
        let abortedOnSending20 = false;

        const stopVar = throttle.subscribe((view) => {
          if (
            !abortedOnSending20 &&
            view.write_phase === 'sending' &&
            view.write_status.kind === 'sending' &&
            view.write_status.value === 20
          ) {
            abortedOnSending20 = true;
            ac.abort();
          }
        });
        const stopGroup = group.subscribe(() => undefined);

        try {
          throttle.writeLatest(10);
          const post10 = rig.http.expectOne('api/write');
          expect((post10.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 10 } });

          const eq20 = throttle.enqueue(20, { signal: ac.signal }).catch((e: unknown) => e);
          throttle.writeLatest(30, { signal: ac.signal });
          expect(throttle.get().pending_value).toBe(30);
          expect(lowBind.state.get().pending).toBe(30);

          if (mode === 'http200') {
            post10.flush({ run_id: '1', operation: 1 });
            await Promise.resolve();
            expect(abortedOnSending20).toBe(true);
            expect(await eq20).toMatchObject({ code: 'aborted', outcome: 'refused' });
            expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
            expect(lowBind.state.get().pending).toBe(10);
            expect(throttle.get().writing).toBe(true);

            await rig.deliver(makeOperationMsg(1, 'applied', true));
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'applied',
            });
            expect(group.get().views.throttle.writing).toBe(false);
            expect(lowBind.state.get().pending).toBeNull();

            await rig.deliver(
              makeValuesMsg(1, 200, false, {
                Engine: { sample_ms: 200, values: { throttle: 12 } },
              }),
            );
            expect(throttle.get()).toMatchObject({
              value: 12,
              display_value: 12,
              writing: false,
              pending_value: null,
            });
            expect(group.get().views.throttle.writing).toBe(false);
            expect(lowBind.state.get().pending).toBeNull();
          } else {
            post10.flush(
              { code: 'internal', message: 'server error' },
              { status: 500, statusText: 'Internal Server Error' },
            );
            await Promise.resolve();
            await Promise.resolve();
            expect(abortedOnSending20).toBe(true);
            expect(await eq20).toMatchObject({ code: 'aborted', outcome: 'refused' });
            expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'unknown',
            });
            expect(group.get().views.throttle.writing).toBe(false);
            expect(lowBind.state.get().pending).toBeNull();
          }
        } finally {
          stopVar();
          stopGroup();
          lowBind.close();
          rig.front.close();
        }
      }
    });

    it('EXT1-B2: excludes silentView admissions from hasActiveWrite so subscribers clear writing while keeping compound-step exclusion active', async () => {
      for (const outcome of ['http200', 'http400', 'http500'] as const) {
        // (a) Public createMomentary + writeLatest(77, { signal }) + abort()
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const group = rig.front.variables({ throttle: 'Engine.throttle' });
        const binder = clientVariableBinder(getLowClient(rig.front))!;
        const ctrl = createMomentary(rig.front, 'Engine.throttle', {
          on: 50,
          off: 0,
          onError: () => undefined,
        });
        const varLog: { writing: boolean; pending_value: unknown }[] = [];
        const grpLog: { writing: boolean; pending_value: unknown }[] = [];
        const stopVar = throttle.subscribe((v) => {
          varLog.push({ writing: v.writing, pending_value: v.pending_value });
        });
        const stopGroup = group.subscribe((snap) => {
          grpLog.push({
            writing: snap.views.throttle.writing,
            pending_value: snap.views.throttle.pending_value,
          });
        });

        try {
          ctrl.press('mouse');
          const postOn = rig.http.expectOne('api/write');
          expect((postOn.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 50 } });

          // Compound-step exclusion MUST remain active while momentary HTTP write is in flight.
          expect(binder.hasActiveNormalWriteAdmission()).toBe(true);
          expect(binder.beginCompoundStep()).toBeNull();

          const c = new AbortController();
          throttle.writeLatest(77, { signal: c.signal });
          expect(varLog.at(-1)).toEqual({ writing: true, pending_value: 77 });
          expect(grpLog.at(-1)).toEqual({ writing: true, pending_value: 77 });

          c.abort();
          // Still blocked for compound step while momentary HTTP write is in flight.
          expect(binder.hasActiveNormalWriteAdmission()).toBe(true);
          expect(binder.beginCompoundStep()).toBeNull();

          if (outcome === 'http200') {
            postOn.flush({ run_id: '1', operation: 1 });
            await Promise.resolve();
            await rig.deliver(makeOperationMsg(1, 'applied', true));
          } else if (outcome === 'http400') {
            postOn.flush(
              { code: 'bad-value', message: 'value out of range' },
              { status: 400, statusText: 'Bad Request' },
            );
            await Promise.resolve();
            await Promise.resolve();
          } else {
            postOn.flush(
              { code: 'internal', message: 'server error' },
              { status: 500, statusText: 'Internal Server Error' },
            );
            await Promise.resolve();
            await Promise.resolve();
          }

          // Assert reactive subscriber emissions BEFORE calling .get().
          expect(varLog.at(-1)).toEqual({ writing: false, pending_value: null });
          expect(grpLog.at(-1)).toEqual({ writing: false, pending_value: null });
          expect(throttle.get().writing).toBe(false);
          expect(group.get().views.throttle.writing).toBe(false);
        } finally {
          stopVar();
          stopGroup();
          ctrl.close();
          rig.front.close();
        }
      }

      // (b) Direct silentView: true admission checked via BOTH variable & group subscribers BEFORE calling .get()
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const throttle = rig.front.variable('Engine.throttle');
      const group = rig.front.variables({ throttle: 'Engine.throttle' });
      const binder = clientVariableBinder(getLowClient(rig.front))!;
      const varLog: { writing: boolean; pending_value: unknown }[] = [];
      const grpLog: { writing: boolean; pending_value: unknown }[] = [];
      const stopVar = throttle.subscribe((v) => {
        varLog.push({ writing: v.writing, pending_value: v.pending_value });
      });
      const stopGroup = group.subscribe((snap) => {
        grpLog.push({
          writing: snap.views.throttle.writing,
          pending_value: snap.views.throttle.pending_value,
        });
      });

      try {
        const silentP = binder.enqueueExplicit(
          { Engine: { throttle: 75 } },
          {
            pinnedTarget: getLowClient(rig.front).session.currentTarget(),
            checkGate: () => null,
            silentView: true,
          },
        );
        const postSilent = rig.http.expectOne('api/write');
        expect(binder.hasActiveNormalWriteAdmission()).toBe(true);
        expect(binder.beginCompoundStep()).toBeNull();

        const c = new AbortController();
        throttle.writeLatest(77, { signal: c.signal });
        c.abort();

        postSilent.flush({ run_id: '1', operation: 1 });
        await silentP;
        await rig.deliver(makeOperationMsg(1, 'applied', true));

        expect(varLog.at(-1)).toEqual({ writing: false, pending_value: null });
        expect(grpLog.at(-1)).toEqual({ writing: false, pending_value: null });
        expect(throttle.get().writing).toBe(false);
        expect(group.get().views.throttle.writing).toBe(false);
      } finally {
        stopVar();
        stopGroup();
        rig.front.close();
      }
    });

    it('EXT1-B3: detaches stale pendingLatest when reentrant writeLatest or Binding.write runs inside enqueue queued or HTTP-500 callbacks', async () => {
      for (const trigger of ['queued', 'http500'] as const) {
        for (const entryApi of ['writeLatest', 'lowBindWrite'] as const) {
          const rig = await running();
          await rig.deliver(makeReadyVarsMsg('1'));
          const throttle = rig.front.variable('Engine.throttle');
          const group = rig.front.variables({ throttle: 'Engine.throttle' });
          const lowBind = getLowClient(rig.front).variables.bind({
            peer: 'Engine',
            name: 'throttle',
          });
          let triggered40 = false;

          const stopVar = throttle.subscribe((v) => {
            if (triggered40) return;
            const matchQueued =
              trigger === 'queued' &&
              v.write_phase === 'queued' &&
              v.write_status.kind === 'queued' &&
              v.write_status.value === 20;
            const matchHttp500 =
              trigger === 'http500' &&
              v.write_phase === 'unknown' &&
              v.write_status.kind === 'no-answer' &&
              v.write_status.value === 20;
            if (matchQueued || matchHttp500) {
              triggered40 = true;
              if (entryApi === 'writeLatest') {
                throttle.writeLatest(40);
              } else {
                lowBind.write(40);
              }
            }
          });
          const stopGroup = group.subscribe(() => undefined);

          try {
            throttle.writeLatest(10);
            const post10 = rig.http.expectOne('api/write');
            expect((post10.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 10 } });

            const eq20 = throttle.enqueue(20).catch((e: unknown) => e);
            const c30 = new AbortController();
            throttle.writeLatest(30, { signal: c30.signal });

            // 10 finishes HTTP 200 -> promotes enqueue(20)
            post10.flush({ run_id: '1', operation: 1 });
            await Promise.resolve();
            const post20 = rig.http.expectOne('api/write');
            expect((post20.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 20 } });

            // 20 finishes HTTP 200 (queued) or HTTP 500 -> subscriber reentrantly sends 40
            if (trigger === 'queued') {
              post20.flush({ run_id: '1', operation: 2 });
              await eq20;
            } else {
              post20.flush(
                { code: 'internal', message: 'server error' },
                { status: 500, statusText: 'Internal Server Error' },
              );
              await eq20;
            }
            expect(triggered40).toBe(true);

            // 40 must be sent once, with no stale pendingLatest(30) left behind.
            const post40 = rig.http.expectOne('api/write');
            expect((post40.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 40 } });
            expect(throttle.get()).toMatchObject({
              writing: true,
              write_phase: 'sending',
              pending_value: null,
              display_value: 40,
            });
            expect(lowBind.state.get().pending).toBe(40);

            // Aborting the superseded 30's signal later must be a harmless no-op.
            c30.abort();
            expect(throttle.get()).toMatchObject({
              writing: true,
              write_phase: 'sending',
              pending_value: null,
              display_value: 40,
            });
            expect(lowBind.state.get().pending).toBe(40);

            post40.flush({ run_id: '1', operation: 3 });
            await Promise.resolve();

            // Zero stale POSTs for 30 after 40!
            expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);

            await rig.deliver(makeOperationMsg(1, 'applied', true));
            if (trigger === 'queued') {
              await rig.deliver(makeOperationMsg(2, 'applied', true));
            }
            await rig.deliver(makeOperationMsg(3, 'applied', true));

            expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'applied',
            });
            expect(group.get().views.throttle.writing).toBe(false);
            expect(lowBind.state.get().pending).toBeNull();
          } finally {
            stopVar();
            stopGroup();
            lowBind.close();
            rig.front.close();
          }
        }
      }
    });

    it('EXT1-R2-B1: does not resurrect settled queued status on explicit finalGateError rollback across close and same-run reconnect', async () => {
      for (const priorKind of ['writeLatest', 'enqueue'] as const) {
        for (const mode of [
          'front_close',
          'low_close_reconnect',
          'ws_fail_reconnect',
          'multikey_low_close_reconnect',
        ] as const) {
          let streamSeq = 0;
          const nextSeq = () => ++streamSeq;
          const http = new FakeHttp();
          const fake = new FakeWebSockets();
          const front = createFrontWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            http: http.transport,
            socket: fake.factory,
            autoConnect: false,
            onError: (err) => {
              throw err;
            },
          });

          const syncSameRun = async (sock: ReturnType<FakeWebSockets['last']>) => {
            sock.send({ ...helloMsg({ session: summary({ id: '1' }) }), stream_seq: nextSeq() });
            sock.send({
              type: 'event',
              stream_seq: nextSeq(),
              run_id: '1',
              event: stateEvent(1, { seq: nextSeq(), time_epoch: 1 }),
            });
            sock.send({ ...makeReadyVarsMsg('1'), stream_seq: nextSeq() });
            sock.send({
              type: 'synced',
              stream_seq: nextSeq(),
              run_id: '1',
              last_seq: 40,
            });
            await vi.advanceTimersByTimeAsync(200);
          };

          const activeWatchIds = (sock: ReturnType<FakeWebSockets['last']>): number[] => {
            const ids = new Set<number>();
            for (const raw of sock.sent) {
              const msg = raw as { type?: string; id?: number };
              if (msg.type === 'watch' && typeof msg.id === 'number') ids.add(msg.id);
              if (msg.type === 'unwatch' && typeof msg.id === 'number') ids.delete(msg.id);
            }
            return ids.size > 0 ? [...ids] : [1];
          };

          const sendSample = (
            sock: ReturnType<FakeWebSockets['last']>,
            simMs: number,
            values: Record<string, number>,
          ) => {
            for (const id of activeWatchIds(sock)) {
              sock.send(
                makeValuesMsg(id, simMs, false, {
                  Engine: { sample_ms: simMs, values },
                }),
              );
            }
          };

          getLowClient(front).connect();
          const sock1 = fake.last();
          sock1.open();
          await syncSameRun(sock1);

          const throttle = front.variable('Engine.throttle');
          const modeVar = front.variable('Engine.mode');
          const group = front.variables({
            throttle: 'Engine.throttle',
            mode: 'Engine.mode',
          });
          const lowBind = getLowClient(front).variables.bind({ peer: 'Engine', name: 'throttle' });
          const slider = new FakeRangeInput();
          const unbindSlider = throttle.bindRange(slider);
          const varLog: {
            writing: boolean;
            write_phase: string;
            display_value: unknown;
            problem_code: string | null;
          }[] = [];
          const grpLog: {
            writing: boolean;
            write_phase: string;
            display_value: unknown;
          }[] = [];

          let triggeredOnSending20 = false;
          const stopVar = throttle.subscribe((v) => {
            varLog.push({
              writing: v.writing,
              write_phase: v.write_phase,
              display_value: v.display_value,
              problem_code: v.problem?.code ?? null,
            });
            if (
              !triggeredOnSending20 &&
              v.write_phase === 'sending' &&
              v.write_status.kind === 'sending' &&
              v.write_status.value === 20
            ) {
              triggeredOnSending20 = true;
              if (mode === 'front_close') {
                front.close();
              } else if (mode === 'ws_fail_reconnect') {
                sock1.fail();
              } else {
                getLowClient(front).close();
              }
            }
          });
          const stopMode = modeVar.subscribe(() => undefined);
          const stopGroup = group.subscribe((snap) => {
            grpLog.push({
              writing: snap.views.throttle.writing,
              write_phase: snap.views.throttle.write_phase,
              display_value: snap.views.throttle.display_value,
            });
          });
          await vi.advanceTimersByTimeAsync(200);

          try {
            // Seed initial confirmed sample (throttle = 5, mode = OFF/0)
            sendSample(sock1, 100, { throttle: 5, mode: 0 });
            await vi.advanceTimersByTimeAsync(200);
            expect(throttle.get().display_value).toBe(5);

            // 1. Accept prior write op 1 (value 10 -> queued in unsettledOwners)
            let eq10: Promise<unknown> | null = null;
            if (priorKind === 'writeLatest') {
              throttle.writeLatest(10);
            } else {
              eq10 = throttle.enqueue(10);
            }
            const post10 = http.expectOne('api/write');
            expect((post10.request.body as WriteBody).writes).toEqual({
              Engine: { throttle: 10 },
            });
            post10.flush({ run_id: '1', operation: 1 });
            if (eq10) await eq10;
            else await Promise.resolve();
            expect(throttle.get()).toMatchObject({
              writing: true,
              write_phase: 'queued',
              display_value: 10,
            });

            // 2. Start explicit write 20 whose synchronous `sending` subscriber closes/disconnects
            const op2Promise =
              mode === 'multikey_low_close_reconnect'
                ? front
                    .enqueueVariables({ 'Engine.throttle': 20, 'Engine.mode': 'SPORT' })
                    .catch((e: unknown) => e)
                : throttle.enqueue(20).catch((e: unknown) => e);

            const err2 = await op2Promise;
            expect(triggeredOnSending20).toBe(true);
            expect(http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
            expect(err2).toMatchObject({
              code: mode === 'front_close' ? 'closed' : 'offline',
              outcome: 'refused',
            });

            const expectedProblemCode = mode === 'ws_fail_reconnect' ? 'disconnected' : 'closed';

            // Reactive subscriber notifications MUST already reflect writing: false before .get()
            expect(varLog.at(-1)).toEqual({
              writing: false,
              write_phase: 'unknown',
              display_value: 5,
              problem_code: expectedProblemCode,
            });
            expect(grpLog.at(-1)).toEqual({
              writing: false,
              write_phase: 'unknown',
              display_value: 5,
            });
            expect(lowBind.state.get().pending).toBeNull();
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              value: 5,
              display_value: 5,
              write_phase: 'unknown',
              problem: { code: expectedProblemCode },
            });
            expect(group.get().views.throttle).toMatchObject({
              writing: false,
              display_value: 5,
              write_phase: 'unknown',
            });

            if (mode === 'front_close') continue;

            // 3. Reconnect to the SAME run ('1') and deliver live ECU sample 15
            if (mode === 'ws_fail_reconnect') {
              await vi.advanceTimersByTimeAsync(1_000);
            } else {
              getLowClient(front).connect();
            }
            const sock2 = fake.last();
            expect(sock2).not.toBe(sock1);
            sock2.open();
            await syncSameRun(sock2);

            sendSample(sock2, 300, { throttle: 15, mode: 1 });
            await vi.advanceTimersByTimeAsync(200);

            expect(varLog.at(-1)).toEqual({
              writing: false,
              write_phase: 'unknown',
              display_value: 15,
              problem_code: expectedProblemCode,
            });
            expect(grpLog.at(-1)).toEqual({
              writing: false,
              write_phase: 'unknown',
              display_value: 15,
            });
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              problem: { code: expectedProblemCode },
            });
            expect(group.get().views.throttle).toMatchObject({
              writing: false,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              problem: { code: expectedProblemCode },
            });
            expect(slider.value).toBe('15');
            if (mode === 'multikey_low_close_reconnect') {
              expect(group.get().views.mode).toMatchObject({
                writing: false,
                value: 1,
                display_value: 1,
                write_phase: 'idle',
                problem: null,
              });
              expect(modeVar.get()).toMatchObject({
                writing: false,
                value: 1,
                display_value: 1,
                write_phase: 'idle',
                problem: null,
              });
            }

            // 4. Follow one step beyond transition: legitimate write on reconnected run succeeds cleanly
            throttle.writeLatest(40);
            const post40 = http.expectOne('api/write');
            expect((post40.request.body as WriteBody).writes).toEqual({
              Engine: { throttle: 40 },
            });
            post40.flush({ run_id: '1', operation: 2 });
            await Promise.resolve();
            sock2.send({ ...makeOperationMsg(2, 'applied', true), stream_seq: nextSeq() });
            sendSample(sock2, 400, { throttle: 40, mode: 1 });
            await vi.advanceTimersByTimeAsync(200);
            expect(throttle.get()).toMatchObject({
              writing: false,
              value: 40,
              display_value: 40,
              write_phase: 'applied',
              problem: null,
            });
          } finally {
            unbindSlider();
            stopVar();
            stopMode();
            stopGroup();
            lowBind.close();
            front.close();
          }
        }
      }
    });

    it('EXT1-R2-B1: preserves settled unknown outcome for Case A promoted enqueue(20) on close and disconnect', async () => {
      for (const scenario of ['caseA_promoted_enqueue'] as const) {
        for (const disconnect of ['low_close', 'ws_fail'] as const) {
          let streamSeq = 0;
          const nextSeq = () => ++streamSeq;
          const http = new FakeHttp();
          const fake = new FakeWebSockets();
          const front = createFrontWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            http: http.transport,
            socket: fake.factory,
            autoConnect: false,
            onError: (err) => {
              throw err;
            },
          });

          const syncSameRun = async (sock: ReturnType<FakeWebSockets['last']>) => {
            sock.send({ ...helloMsg({ session: summary({ id: '1' }) }), stream_seq: nextSeq() });
            sock.send({
              type: 'event',
              stream_seq: nextSeq(),
              run_id: '1',
              event: stateEvent(1, { seq: nextSeq(), time_epoch: 1 }),
            });
            sock.send({ ...makeReadyVarsMsg('1'), stream_seq: nextSeq() });
            sock.send({
              type: 'synced',
              stream_seq: nextSeq(),
              run_id: '1',
              last_seq: 40,
            });
            await vi.advanceTimersByTimeAsync(200);
          };

          const activeWatchIds = (sock: ReturnType<FakeWebSockets['last']>): number[] => {
            const ids = new Set<number>();
            for (const raw of sock.sent) {
              const msg = raw as { type?: string; id?: number };
              if (msg.type === 'watch' && typeof msg.id === 'number') ids.add(msg.id);
              if (msg.type === 'unwatch' && typeof msg.id === 'number') ids.delete(msg.id);
            }
            return ids.size > 0 ? [...ids] : [1];
          };

          const sendSample = (
            sock: ReturnType<FakeWebSockets['last']>,
            simMs: number,
            values: Record<string, number>,
          ) => {
            for (const id of activeWatchIds(sock)) {
              sock.send(
                makeValuesMsg(id, simMs, false, {
                  Engine: { sample_ms: simMs, values },
                }),
              );
            }
          };

          getLowClient(front).connect();
          const sock1 = fake.last();
          sock1.open();
          await syncSameRun(sock1);

          const throttle = front.variable('Engine.throttle');
          const group = front.variables({ throttle: 'Engine.throttle' });
          const lowBind = getLowClient(front).variables.bind({ peer: 'Engine', name: 'throttle' });

          let triggeredOnSending20 = false;
          const stopVar = throttle.subscribe((v) => {
            if (
              !triggeredOnSending20 &&
              v.write_phase === 'sending' &&
              v.write_status.kind === 'sending' &&
              v.write_status.value === 20
            ) {
              triggeredOnSending20 = true;
              if (disconnect === 'low_close') {
                getLowClient(front).close();
              } else {
                sock1.fail();
              }
            }
          });
          const stopGroup = group.subscribe(() => undefined);
          await vi.advanceTimersByTimeAsync(200);

          try {
            if (scenario === 'caseA_promoted_enqueue') {
              // Case A: writeLatest(10) HTTP in-flight while enqueue(20) waits in waitQueue;
              // HTTP 200 on 10 promotes 20 while entry.status is still sending(10).
              throttle.writeLatest(10);
              const post10 = http.expectOne('api/write');
              const eq20 = throttle.enqueue(20).catch((e: unknown) => e);
              post10.flush({ run_id: '1', operation: 1 });
              const err20 = await eq20;
              expect(err20).toMatchObject({ code: 'offline', outcome: 'refused' });
            } else {
              // Symmetric writeLatest(10) queued + writeLatest(20) pre-transport rollback
              throttle.writeLatest(10);
              const post10 = http.expectOne('api/write');
              post10.flush({ run_id: '1', operation: 1 });
              await Promise.resolve();
              expect(throttle.get().write_phase).toBe('queued');
              throttle.writeLatest(20);
            }

            expect(triggeredOnSending20).toBe(true);
            expect(http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);

            const expectedProblemCode = disconnect === 'ws_fail' ? 'disconnected' : 'closed';

            if (disconnect === 'ws_fail') {
              await vi.advanceTimersByTimeAsync(1_000);
            } else {
              getLowClient(front).connect();
            }
            const sock2 = fake.last();
            expect(sock2).not.toBe(sock1);
            sock2.open();
            await syncSameRun(sock2);

            sendSample(sock2, 300, { throttle: 15 });
            await vi.advanceTimersByTimeAsync(200);

            expect(lowBind.state.get().pending).toBeNull();
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              write_status: {
                kind: disconnect === 'ws_fail' ? 'no-answer' : 'closed',
                seq: 1,
                value: 10,
              },
              problem: { code: expectedProblemCode },
            });
            expect(group.get().views.throttle).toMatchObject({
              writing: false,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              problem: { code: expectedProblemCode },
            });
          } finally {
            stopVar();
            stopGroup();
            lowBind.close();
            front.close();
          }
        }
      }
    });

    it('EXT1-R2-B1: preserves prior settled unknown outcome on symmetric writeLatest(20) pre-transport rollback', async () => {
      for (const priorMode of [
        'writeLatest_queued',
        'enqueue_queued',
        'promoted_latest',
      ] as const) {
        for (const disconnect of ['front_close', 'low_close', 'ws_fail'] as const) {
          let streamSeq = 0;
          const nextSeq = () => ++streamSeq;
          const http = new FakeHttp();
          const fake = new FakeWebSockets();
          const front = createFrontWithTransport({
            baseUrl: 'http://127.0.0.1:1/',
            token: 'secret',
            http: http.transport,
            socket: fake.factory,
            autoConnect: false,
            onError: (err) => {
              throw err;
            },
          });

          const syncSameRun = async (sock: ReturnType<FakeWebSockets['last']>) => {
            sock.send({ ...helloMsg({ session: summary({ id: '1' }) }), stream_seq: nextSeq() });
            sock.send({
              type: 'event',
              stream_seq: nextSeq(),
              run_id: '1',
              event: stateEvent(1, { seq: nextSeq(), time_epoch: 1 }),
            });
            sock.send({ ...makeReadyVarsMsg('1'), stream_seq: nextSeq() });
            sock.send({
              type: 'synced',
              stream_seq: nextSeq(),
              run_id: '1',
              last_seq: 40,
            });
            await vi.advanceTimersByTimeAsync(200);
          };

          const activeWatchIds = (sock: ReturnType<FakeWebSockets['last']>): number[] => {
            const ids = new Set<number>();
            for (const raw of sock.sent) {
              const msg = raw as { type?: string; id?: number };
              if (msg.type === 'watch' && typeof msg.id === 'number') ids.add(msg.id);
              if (msg.type === 'unwatch' && typeof msg.id === 'number') ids.delete(msg.id);
            }
            return ids.size > 0 ? [...ids] : [1];
          };

          const sendSample = (
            sock: ReturnType<FakeWebSockets['last']>,
            simMs: number,
            values: Record<string, number>,
          ) => {
            for (const id of activeWatchIds(sock)) {
              sock.send(
                makeValuesMsg(id, simMs, false, {
                  Engine: { sample_ms: simMs, values },
                }),
              );
            }
          };

          getLowClient(front).connect();
          const sock1 = fake.last();
          sock1.open();
          await syncSameRun(sock1);

          const throttle = front.variable('Engine.throttle');
          const group = front.variables({ throttle: 'Engine.throttle' });
          const lowBind = getLowClient(front).variables.bind({ peer: 'Engine', name: 'throttle' });

          let triggeredOnSending20 = false;
          const stopVar = throttle.subscribe((v) => {
            if (
              !triggeredOnSending20 &&
              v.write_phase === 'sending' &&
              v.write_status.kind === 'sending' &&
              v.write_status.value === 20
            ) {
              triggeredOnSending20 = true;
              if (disconnect === 'front_close') {
                front.close();
              } else if (disconnect === 'low_close') {
                getLowClient(front).close();
              } else {
                sock1.fail();
              }
            }
          });
          const stopGroup = group.subscribe(() => undefined);
          await vi.advanceTimersByTimeAsync(200);

          try {
            if (priorMode === 'promoted_latest') {
              throttle.writeLatest(10);
              const post10 = http.expectOne('api/write');
              throttle.writeLatest(20);
              post10.flush({ run_id: '1', operation: 1 });
              await Promise.resolve();
            } else if (priorMode === 'enqueue_queued') {
              const eq10 = throttle.enqueue(10);
              const post10 = http.expectOne('api/write');
              post10.flush({ run_id: '1', operation: 1 });
              await eq10;
              throttle.writeLatest(20);
            } else {
              throttle.writeLatest(10);
              const post10 = http.expectOne('api/write');
              post10.flush({ run_id: '1', operation: 1 });
              await Promise.resolve();
              throttle.writeLatest(20);
            }

            expect(triggeredOnSending20).toBe(true);
            expect(http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);

            const expectedProblemCode = disconnect === 'ws_fail' ? 'disconnected' : 'closed';

            expect(lowBind.state.get().pending).toBeNull();
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'unknown',
              write_status: {
                kind: disconnect === 'ws_fail' ? 'no-answer' : 'closed',
                seq: 1,
                value: 10,
              },
              problem: { code: expectedProblemCode },
            });

            if (disconnect === 'front_close') continue;

            if (disconnect === 'ws_fail') {
              await vi.advanceTimersByTimeAsync(1_000);
            } else {
              getLowClient(front).connect();
            }
            const sock2 = fake.last();
            expect(sock2).not.toBe(sock1);
            sock2.open();
            await syncSameRun(sock2);

            sendSample(sock2, 300, { throttle: 15 });
            await vi.advanceTimersByTimeAsync(200);

            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              write_status: {
                kind: disconnect === 'ws_fail' ? 'no-answer' : 'closed',
                seq: 1,
                value: 10,
              },
              problem: { code: expectedProblemCode },
            });
            expect(group.get().views.throttle).toMatchObject({
              writing: false,
              value: 15,
              display_value: 15,
              write_phase: 'unknown',
              problem: { code: expectedProblemCode },
            });
          } finally {
            stopVar();
            stopGroup();
            lowBind.close();
            front.close();
          }
        }
      }

      // Also verify buffered WS `applied` / `rejected` flushed synchronously on WS close during `sending(20)`:
      for (const bufferedState of ['applied', 'rejected'] as const) {
        let streamSeq = 0;
        const nextSeq = () => ++streamSeq;
        const http = new FakeHttp();
        const fake = new FakeWebSockets();
        const front = createFrontWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          http: http.transport,
          socket: fake.factory,
          autoConnect: false,
          onError: (err) => {
            throw err;
          },
        });
        getLowClient(front).connect();
        const sock1 = fake.last();
        sock1.open();
        sock1.send({ ...helloMsg({ session: summary({ id: '1' }) }), stream_seq: nextSeq() });
        sock1.send({
          type: 'event',
          stream_seq: nextSeq(),
          run_id: '1',
          event: stateEvent(1, { seq: nextSeq(), time_epoch: 1 }),
        });
        sock1.send({ ...makeReadyVarsMsg('1'), stream_seq: nextSeq() });
        sock1.send({ type: 'synced', stream_seq: nextSeq(), run_id: '1', last_seq: 40 });
        await vi.advanceTimersByTimeAsync(200);

        const throttle = front.variable('Engine.throttle');
        let failedOnSending20 = false;
        const stopVar = throttle.subscribe((v) => {
          if (
            !failedOnSending20 &&
            v.write_phase === 'sending' &&
            v.write_status.kind === 'sending' &&
            v.write_status.value === 20
          ) {
            failedOnSending20 = true;
            sock1.fail();
          }
        });
        await vi.advanceTimersByTimeAsync(200);

        try {
          throttle.writeLatest(10);
          const post10 = http.expectOne('api/write');
          post10.flush({ run_id: '1', operation: 1 });
          await Promise.resolve();

          // Buffer WS operation(1) inside Connection's batch queue (do NOT advance timer yet)
          sock1.send({
            ...(bufferedState === 'applied'
              ? makeOperationMsg(1, 'applied', true)
              : makeOperationMsg(1, 'rejected', true, {
                  reason: 'out of range',
                  applied_writes: 0,
                })),
            stream_seq: nextSeq(),
          });

          const err20 = await throttle.enqueue(20).catch((e: unknown) => e);
          expect(failedOnSending20).toBe(true);
          expect(err20).toMatchObject({ code: 'offline', outcome: 'refused' });
          expect(http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);

          if (bufferedState === 'applied') {
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'applied',
              write_status: { kind: 'applied', seq: 1, value: 10 },
              problem: null,
            });
          } else {
            expect(throttle.get()).toMatchObject({
              writing: false,
              pending_value: null,
              write_phase: 'not-applied',
              write_status: { kind: 'failed', seq: 1, value: 10 },
              problem: { message: expect.stringContaining('out of range') },
            });
          }
        } finally {
          stopVar();
          front.close();
        }
      }
    });
  });

  describe('PR3c External Review Item #4 regressions (EXT-4: Q -> W -> H queued writeLatest preservation)', () => {
    type DeliveryOrder = 'H->Q->W' | 'Q->H->W' | 'Q->W->H' | 'W->H';
    type CategoryBOutcome = 'late' | 'rejected0' | 'applied';
    type WriteApiKind = 'writeLatest' | 'binding.write';

    function makeOutcomeMsg(seq: number, kind: CategoryBOutcome | 'rejectedNull') {
      if (kind === 'applied') {
        return makeOperationMsg(seq, 'applied', true, { applied_at_ms: 520 });
      }
      if (kind === 'late') {
        return makeOperationMsg(seq, 'late', true, {
          late: true,
          applied_writes: 0,
          reason: 'missed at_ms 500',
        });
      }
      if (kind === 'rejected0') {
        return makeOperationMsg(seq, 'rejected', true, {
          applied_writes: 0,
          reason: 'rejected by ECU',
        });
      }
      return makeOperationMsg(seq, 'rejected', true, {
        applied_writes: null,
        reason: 'ambiguous ECU rejection',
      });
    }

    async function flushMicrotasks(): Promise<void> {
      await Promise.resolve();
      await Promise.resolve();
    }

    async function deliverOrder(
      rig: Awaited<ReturnType<typeof running>>,
      post10: ReturnType<FakeHttp['expectOne']>,
      order: DeliveryOrder,
      outcome: CategoryBOutcome | 'rejectedNull',
    ): Promise<void> {
      const steps: readonly ('H' | 'Q' | 'W')[] =
        order === 'H->Q->W'
          ? ['H', 'Q', 'W']
          : order === 'Q->H->W'
            ? ['Q', 'H', 'W']
            : order === 'Q->W->H'
              ? ['Q', 'W', 'H']
              : ['W', 'H'];
      for (const step of steps) {
        if (step === 'H') {
          post10.flush({ run_id: '1', operation: 1 });
        } else if (step === 'Q') {
          await rig.deliver(makeOperationMsg(1, 'queued', false));
        } else {
          await rig.deliver(makeOutcomeMsg(1, outcome));
        }
        await flushMicrotasks();
      }
    }

    const orderInvarianceCases: readonly {
      api: WriteApiKind;
      outcome: CategoryBOutcome;
      order: DeliveryOrder;
    }[] = (['writeLatest', 'binding.write'] as const).flatMap((api) =>
      (['late', 'rejected0', 'applied'] as const).flatMap((outcome) =>
        (['H->Q->W', 'Q->H->W', 'Q->W->H', 'W->H'] as const).map((order) => ({
          api,
          outcome,
          order,
        })),
      ),
    );

    it.each(orderInvarianceCases)(
      'EXT-4: $api preserves queued follow-up 30 across $order when op 1 settles $outcome',
      async ({ api, outcome, order }) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        const observedStatuses: { kind: string; value?: unknown }[] = [];
        const stop = throttle.subscribe((v) => {
          observedStatuses.push({
            kind: v.write_status.kind,
            value: 'value' in v.write_status ? v.write_status.value : undefined,
          });
        });

        try {
          const sentValues: unknown[] = [];
          if (api === 'writeLatest') {
            throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          } else {
            lowBind.write(10);
          }
          const post10 = rig.http.expectOne('api/write');
          sentValues.push((post10.request.body as WriteBody).writes?.['Engine']?.['throttle']);

          if (api === 'writeLatest') {
            throttle.writeLatest(30);
          } else {
            lowBind.write(30);
          }
          expect(throttle.get().pending_value).toBe(30);
          expect(lowBind.state.get().pending).toBe(30);
          rig.http.expectNone('api/write');

          await deliverOrder(rig, post10, order, outcome);

          // Op 10 failure must NEVER be turned into success
          if (outcome !== 'applied') {
            expect(observedStatuses.some((s) => s.kind === 'applied' && s.value === 10)).toBe(
              false,
            );
          }

          // Follow-up 30 must be dispatched exactly once (no auto-resend of 10)
          const post30 = rig.http.expectOne('api/write');
          sentValues.push((post30.request.body as WriteBody).writes?.['Engine']?.['throttle']);
          expect(sentValues).toEqual([10, 30]);
          rig.http.expectNone('api/write');

          // Settle 30 as applied + new measured sample 30
          post30.flush({ run_id: '1', operation: 2 });
          await flushMicrotasks();
          await rig.deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 600 }));
          await rig.deliver(
            makeValuesMsg(1, 600, false, {
              Engine: { sample_ms: 600, values: { throttle: 30 } },
            }),
          );

          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            value: 30,
            display_value: 30,
            writing: false,
            pending_value: null,
            can_write: true,
            write_phase: 'applied',
            write_status: { kind: 'applied', seq: 2, value: 30 },
            problem: null,
          });
          expect(lowBind.state.get().pending).toBeNull();
        } finally {
          stop();
          lowBind.close();
        }
      },
    );

    it.each([
      {
        name: 'HTTP 400 invalid-field',
        status: 400,
        statusText: 'Bad Request',
        body: { code: 'invalid-field', message: 'invalid value', detail: { mutated: false } },
      },
      {
        name: 'HTTP 409 write-in-progress',
        status: 409,
        statusText: 'Conflict',
        body: { code: 'write-in-progress', message: 'busy', detail: { mutated: false } },
      },
    ])(
      'EXT-4 Category A negative guard: pre-queue $name still drops buffered 30',
      async ({ status, statusText, body }) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        try {
          throttle.writeLatest(10);
          const post10 = rig.http.expectOne('api/write');
          throttle.writeLatest(30);
          post10.flush(body, { status, statusText });
          await flushMicrotasks();

          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            writing: false,
            pending_value: null,
            write_phase: 'not-applied',
            write_status: { kind: 'refused', value: 10 },
          });
          expect(lowBind.state.get().pending).toBeNull();
        } finally {
          lowBind.close();
        }
      },
    );

    it.each([
      { name: 'W=rejected(applied_writes:null) Q->W->H', kind: 'rejectedNull-QWH' as const },
      { name: 'W=rejected(applied_writes:null) W->H', kind: 'rejectedNull-WH' as const },
      { name: 'HTTP 504 with detail.operation:1', kind: 'http-504' as const },
      { name: 'WS disconnect before H', kind: 'ws-disconnect' as const },
      { name: 'Run A->B switch before H', kind: 'run-switch' as const },
      { name: 'front.close() before H', kind: 'front-close' as const },
      { name: 'AbortController.abort() on 30 before H', kind: 'abort-30' as const },
    ])(
      'EXT-4 Category C safety guard: $name sends 0 HTTP requests for buffered 30',
      async ({ kind }) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        try {
          throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          const post10 = rig.http.expectOne('api/write');
          const ac30 = new AbortController();
          throttle.writeLatest(30, { signal: ac30.signal });

          if (kind === 'rejectedNull-QWH' || kind === 'rejectedNull-WH') {
            await deliverOrder(
              rig,
              post10,
              kind === 'rejectedNull-QWH' ? 'Q->W->H' : 'W->H',
              'rejectedNull',
            );
            expect(throttle.get().write_phase).toBe('unknown');
          } else if (kind === 'http-504') {
            post10.flush(
              {
                code: 'write-timeout',
                message: 'timed out waiting for ECU',
                detail: { operation: 1, state: 'sent' },
              },
              { status: 504, statusText: 'Gateway Timeout' },
            );
            await flushMicrotasks();
            expect(throttle.get().write_phase).toBe('unknown');
          } else if (kind === 'ws-disconnect') {
            await rig.deliver(makeOperationMsg(1, 'queued', false));
            await rig.deliver(makeOutcomeMsg(1, 'late'));
            rig.socket.fail();
            post10.flush({ run_id: '1', operation: 1 });
            await flushMicrotasks();
          } else if (kind === 'run-switch') {
            await rig.deliver(makeOperationMsg(1, 'queued', false));
            await rig.deliver(makeOutcomeMsg(1, 'late'));
            await rig.deliver(
              { type: 'session', session: summary({ id: '2' }) },
              { type: 'event', run_id: '2', event: stateEvent(1, { seq: 1, time_epoch: 1 }) },
              makeReadyVarsMsg('2'),
            );
            post10.flush({ run_id: '1', operation: 1 });
            await flushMicrotasks();
          } else if (kind === 'front-close') {
            await rig.deliver(makeOperationMsg(1, 'queued', false));
            await rig.deliver(makeOutcomeMsg(1, 'late'));
            rig.front.close();
            post10.flush({ run_id: '1', operation: 1 });
            await flushMicrotasks();
          } else {
            await rig.deliver(makeOperationMsg(1, 'queued', false));
            await rig.deliver(makeOutcomeMsg(1, 'late'));
            ac30.abort();
            post10.flush({ run_id: '1', operation: 1 });
            await flushMicrotasks();
          }

          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            writing: false,
            pending_value: null,
          });
          expect(lowBind.state.get().pending).toBeNull();
        } finally {
          lowBind.close();
        }
      },
    );

    it.each(['H->Q->W', 'Q->W->H'] as const)(
      'EXT-4 unwritable drop consistency: peer disconnect before H under %s drops 30 with problem.code "dropped"',
      async (order) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        try {
          throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          const post10 = rig.http.expectOne('api/write');
          throttle.writeLatest(30);

          // Disconnect Engine peer before H arrives so scheduleKey drops 30
          await rig.deliver({
            type: 'variables',
            run_id: '1',
            variables: makeVariablesSummary([
              {
                name: 'Engine',
                connected: false,
                variables: [makeVarDef('throttle', { unit: '%', min: 0, max: 100, step: 5 })],
              },
            ]),
          });

          await deliverOrder(rig, post10, order, 'late');

          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            writing: false,
            pending_value: null,
            write_phase: 'not-applied',
            write_status: { kind: 'dropped', value: 30 },
            problem: { code: 'dropped' },
          });
          expect(lowBind.state.get().pending).toBeNull();
        } finally {
          lowBind.close();
        }
      },
    );

    it('EXT-4 preserves waitQueue ordering (10 -> 20 -> 30), compound exclusion across handoff, and standalone enqueue immediate late rejection', async () => {
      const rig = await running();
      await rig.deliver(makeReadyVarsMsg('1'));
      const throttle = rig.front.variable('Engine.throttle');
      const binder = clientVariableBinder(getLowClient(rig.front))!;

      // 1. writeLatest(10) -> enqueue(20) -> writeLatest(30) under Q -> W(late) -> H sends [10, 20, 30]
      throttle.writeLatest(10, { atMs: 500, late: 'reject' });
      const post10 = rig.http.expectOne('api/write');
      const enq20 = throttle.enqueue(20);
      throttle.writeLatest(30);
      expect(binder.beginCompoundStep()).toBeNull();

      await deliverOrder(rig, post10, 'Q->W->H', 'late');

      const post20 = rig.http.expectOne('api/write');
      expect((post20.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 20 } });
      expect(binder.beginCompoundStep()).toBeNull();
      post20.flush({ run_id: '1', operation: 2 });
      const q20 = await enq20;
      expect(q20.seq).toBe(2);
      await flushMicrotasks();

      const post30 = rig.http.expectOne('api/write');
      expect((post30.request.body as WriteBody).writes).toEqual({ Engine: { throttle: 30 } });
      expect(binder.beginCompoundStep()).toBeNull();
      post30.flush({ run_id: '1', operation: 3 });
      await flushMicrotasks();

      // Once 30 is queued (no active normal write admission), compound exclusion may acquire & release
      const token = binder.beginCompoundStep();
      expect(token).not.toBeNull();
      binder.endCompoundStep(token!);

      await rig.deliver(
        makeOperationMsg(2, 'applied', true, { applied_at_ms: 550 }),
        makeOperationMsg(3, 'applied', true, { applied_at_ms: 560 }),
      );
      expect(throttle.get()).toMatchObject({ writing: false, pending_value: null });

      // 2. Standalone front variable.enqueue() & low.variables.enqueue() under Q -> W(late) -> H
      //    still reject immediately with code 'late' and operation.seq
      const highP = throttle.enqueue(40, { atMs: 500, late: 'reject' });
      const post40 = rig.http.expectOne('api/write');
      await rig.deliver(makeOperationMsg(4, 'queued', false));
      await rig.deliver(makeOutcomeMsg(4, 'late'));
      post40.flush({ run_id: '1', operation: 4 });
      await expect(highP).rejects.toMatchObject({
        code: 'late',
        outcome: 'refused',
        operation: { seq: 4, state: 'late' },
      });

      const lowP = getLowClient(rig.front).variables.enqueue(
        { Engine: { throttle: 45 } },
        { atMs: 500, late: 'reject' },
      );
      const post45 = rig.http.expectOne('api/write');
      await rig.deliver(makeOperationMsg(5, 'queued', false));
      await rig.deliver(makeOutcomeMsg(5, 'late'));
      post45.flush({ run_id: '1', operation: 5 });
      await expect(lowP).rejects.toMatchObject({
        kind: 'failed',
        code: 'late',
        operation: { seq: 5, state: 'late' },
      });
    });

    it.each([
      'abort-30',
      'writeLatest-40',
      'enqueue-40',
      'ws-fail',
      'front-close',
      'compound-check',
    ] as const)(
      'EXT-4 reentrant subscriber action during finishSettled(10) under Q->W(late)->H: %s',
      async (action) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const binder = clientVariableBinder(getLowClient(rig.front))!;
        const ac30 = new AbortController();
        let triggered = false;
        let compoundDuringCallback: symbol | null = Symbol('unset');
        let reentrantEnqueue: Promise<unknown> | null = null;

        const stop = throttle.subscribe((v) => {
          if (!triggered && v.write_status.kind === 'failed' && v.write_status.value === 10) {
            triggered = true;
            if (action === 'abort-30') {
              ac30.abort();
            } else if (action === 'writeLatest-40') {
              throttle.writeLatest(40);
            } else if (action === 'enqueue-40') {
              reentrantEnqueue = throttle.enqueue(40);
            } else if (action === 'ws-fail') {
              rig.socket.fail();
            } else if (action === 'front-close') {
              rig.front.close();
            } else {
              compoundDuringCallback = binder.beginCompoundStep();
            }
          }
        });

        try {
          throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          const post10 = rig.http.expectOne('api/write');
          throttle.writeLatest(30, { signal: ac30.signal });

          await deliverOrder(rig, post10, 'Q->W->H', 'late');
          expect(triggered).toBe(true);

          if (action === 'abort-30' || action === 'ws-fail' || action === 'front-close') {
            rig.http.expectNone('api/write');
            expect(throttle.get()).toMatchObject({ writing: false, pending_value: null });
          } else if (action === 'writeLatest-40' || action === 'enqueue-40') {
            const post40 = rig.http.expectOne('api/write');
            expect((post40.request.body as WriteBody).writes).toEqual({
              Engine: { throttle: 40 },
            });
            rig.http.expectNone('api/write');
            post40.flush({ run_id: '1', operation: 2 });
            if (reentrantEnqueue) await reentrantEnqueue;
            await flushMicrotasks();
            await rig.deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 610 }));
            expect(throttle.get()).toMatchObject({ writing: false, pending_value: null });
          } else {
            // Compound must be blocked during callback while pendingLatest(30) is preserved
            expect(compoundDuringCallback).toBeNull();
            const post30 = rig.http.expectOne('api/write');
            expect((post30.request.body as WriteBody).writes).toEqual({
              Engine: { throttle: 30 },
            });
            rig.http.expectNone('api/write');
            post30.flush({ run_id: '1', operation: 2 });
            await flushMicrotasks();
            await rig.deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 620 }));
            expect(throttle.get()).toMatchObject({ writing: false, pending_value: null });
          }
        } finally {
          stop();
        }
      },
    );

    it.each(['late', 'rejected0', 'applied'] as const)(
      'EXT4-B1: reentrant socket.fail() during finishSettled(10) with older unsettled op 0 sends 0 HTTP and drops 30 cleanly under Q->W(%s)->H',
      async (outcome) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        const binder = clientVariableBinder(getLowClient(rig.front))!;
        let triggered = false;
        const expectedKind = outcome === 'applied' ? 'applied' : 'failed';

        const stop = throttle.subscribe((v) => {
          if (!triggered && v.write_status.kind === expectedKind && v.write_status.value === 10) {
            triggered = true;
            rig.socket.fail();
          }
        });

        try {
          // op 0: accepted on HTTP 200 and left unsettled
          throttle.writeLatest(5);
          const post5 = rig.http.expectOne('api/write');
          post5.flush({ run_id: '1', operation: 99 });
          await flushMicrotasks();

          // op 1 in-flight + op 2 buffered in pendingLatest
          throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          const post10 = rig.http.expectOne('api/write');
          throttle.writeLatest(30);
          rig.http.expectNone('api/write');

          await deliverOrder(rig, post10, 'Q->W->H', outcome);
          expect(triggered).toBe(true);

          // 0 HTTP POST /api/write requests after socket.fail()
          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            writing: false,
            write_status: { kind: 'dropped', value: 30 },
            write_phase: 'not-applied',
            problem: { code: 'dropped' },
            pending_value: null,
          });
          expect(lowBind.state.get().pending).toBeNull();
          expect(binder.hasActiveNormalWriteAdmission()).toBe(false);
          const token = binder.beginCompoundStep();
          expect(token).not.toBeNull();
          binder.endCompoundStep(token!);
        } finally {
          stop();
          lowBind.close();
        }
      },
    );

    const ext4B2Cases = (['ws-fail', 'front-close', 'low-close'] as const).flatMap((action) =>
      ([false, true] as const).map((withUnsettledOp0) => ({ action, withUnsettledOp0 })),
    );

    it.each(ext4B2Cases)(
      'EXT4-B2: reentrant $action during finishSettled(10) under Q->W(late)->H (withUnsettledOp0=$withUnsettledOp0) drops 30 with problem.code "dropped"',
      async ({ action, withUnsettledOp0 }) => {
        const rig = await running();
        await rig.deliver(makeReadyVarsMsg('1'));
        const throttle = rig.front.variable('Engine.throttle');
        const lowBind = getLowClient(rig.front).variables.bind({
          peer: 'Engine',
          name: 'throttle',
        });
        const binder = clientVariableBinder(getLowClient(rig.front))!;
        let triggered = false;

        const stop = throttle.subscribe((v) => {
          if (!triggered && v.write_status.kind === 'failed' && v.write_status.value === 10) {
            triggered = true;
            if (action === 'ws-fail') {
              rig.socket.fail();
            } else if (action === 'front-close') {
              rig.front.close();
            } else {
              getLowClient(rig.front).close();
            }
          }
        });

        try {
          if (withUnsettledOp0) {
            throttle.writeLatest(5);
            const post5 = rig.http.expectOne('api/write');
            post5.flush({ run_id: '1', operation: 99 });
            await flushMicrotasks();
          }

          throttle.writeLatest(10, { atMs: 500, late: 'reject' });
          const post10 = rig.http.expectOne('api/write');
          throttle.writeLatest(30);
          rig.http.expectNone('api/write');

          await deliverOrder(rig, post10, 'Q->W->H', 'late');
          expect(triggered).toBe(true);

          rig.http.expectNone('api/write');
          expect(throttle.get()).toMatchObject({
            writing: false,
            pending_value: null,
            write_status: { kind: 'dropped', value: 30 },
            write_phase: 'not-applied',
            problem: { code: 'dropped' },
          });
          expect(lowBind.state.get().pending).toBeNull();
          expect(binder.hasActiveNormalWriteAdmission()).toBe(false);
        } finally {
          stop();
          lowBind.close();
        }
      },
    );
  });
});
