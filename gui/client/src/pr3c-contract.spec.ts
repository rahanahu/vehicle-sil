import { clientVariableBinder } from './client';
import { createFront, watch } from './front';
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
      const front = createFront({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: http.transport,
        socket: fake.factory,
        autoConnect: false,
        onError: (err) => errors.push(err),
      });
      front.low.connect();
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
      const origWatch = rig.front.low.variables.watch.bind(rig.front.low.variables);
      const watchSpy = vi
        .spyOn(rig.front.low.variables, 'watch')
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
});
