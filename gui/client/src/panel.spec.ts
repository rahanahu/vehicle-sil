import { ActionError } from './index';
import { WriteError } from './low';
import type {
  BindRangeOptions,
  Front,
  FrontVariable,
  FrontWriteOptions,
  QueuedWrite,
  RangeInputLike,
  VariableSubscribeOptions,
  VariableView,
  VariableWriteLatestOptions,
  WriteResult,
} from './index';
import { createPanelVariableHandle, definePanel, mountPanel } from './panel';
import type { PanelVariableSnapshot } from './panel';
import { subscribeReadable } from './values';

interface MockVar {
  listeners: Set<(v: VariableView) => void>;
  view: VariableView;
  write: ReturnType<
    typeof vi.fn<(v: number | boolean | string, opts?: FrontWriteOptions) => Promise<WriteResult>>
  >;
  enqueue: ReturnType<
    typeof vi.fn<(v: number | boolean | string, opts?: FrontWriteOptions) => Promise<QueuedWrite>>
  >;
  writeLatest: ReturnType<
    typeof vi.fn<(v: number | boolean | string, opts?: VariableWriteLatestOptions) => void>
  >;
  bindRange: ReturnType<
    typeof vi.fn<(input: RangeInputLike, opts?: BindRangeOptions) => () => void>
  >;
  set(v: VariableView): void;
  patch(fields: Partial<VariableView>): void;
}

function viewOf(fields: Partial<VariableView> = {}): VariableView {
  const value = fields.value !== undefined ? fields.value : 1;
  return {
    info: null,
    value,
    current_value: fields.current_value !== undefined ? fields.current_value : value,
    display_value: fields.display_value !== undefined ? fields.display_value : value,
    pending_value: null,
    text: '1',
    unit: '',
    min: null,
    max: null,
    step: null,
    sample_ms: 0,
    sample_ns: 0n,
    sample_seq: 0n,
    peer_connected: true,
    stale: false,
    note: null,
    availability: 'active',
    can_write: true,
    why: null,
    writing: false,
    write_phase: 'idle',
    problem: null,
    condition: { kind: 'live', reading: { value: 1, sampleMs: 0, simMs: 0, paused: false } },
    block: null,
    write_status: { kind: 'idle' },
    ...fields,
  } as VariableView;
}

function makeMockFront() {
  const vars = new Map<string, MockVar>();
  const ensure = (key: string): MockVar => {
    let m = vars.get(key);
    if (!m) {
      const [peer, ...rest] = key.split('.');
      const name = rest.join('.');
      const listeners = new Set<(v: VariableView) => void>();
      const makeRes = (value: number | boolean | string): WriteResult => ({
        run_id: '1',
        seq: 1,
        peer: peer ?? '',
        name,
        value,
        applied_at_ms: 10,
        late: false,
      });
      const write = vi.fn(async (value: number | boolean | string) => makeRes(value));
      const enqueue = vi.fn(async (value: number | boolean | string): Promise<QueuedWrite> => ({
        run_id: '1',
        seq: 1,
        peer: peer ?? '',
        name,
        value,
        applied: async () => makeRes(value),
      }));
      const writeLatest = vi.fn(() => undefined);
      const bindRange = vi.fn(() => () => undefined);
      m = {
        listeners,
        view: viewOf(),
        write,
        enqueue,
        writeLatest,
        bindRange,
        set(next: VariableView) {
          this.view = next;
          for (const fn of [...this.listeners]) {
            if (this.listeners.has(fn)) fn(next);
          }
        },
        patch(fields: Partial<VariableView>) {
          const next = { ...this.view, ...fields };
          if (fields.value !== undefined && fields.display_value === undefined) {
            next.display_value = fields.value;
          }
          this.set(next);
        },
      };
      vars.set(key, m);
    }
    return m;
  };
  const front = {
    variable(ref: string | { peer: string; name: string }): FrontVariable {
      const key = typeof ref === 'string' ? ref : `${ref.peer}.${ref.name}`;
      const m = ensure(key);
      return {
        get: () => m.view,
        subscribe: (listener: (v: VariableView) => void, opts?: VariableSubscribeOptions) =>
          subscribeReadable(
            {
              get: () => m.view,
              subscribeRaw: (fn) => {
                m.listeners.add(fn);
                return () => m.listeners.delete(fn);
              },
            },
            listener,
            opts,
          ),
        write: (value: number | boolean | string, opts?: FrontWriteOptions) => m.write(value, opts),
        enqueue: (value: number | boolean | string, opts?: FrontWriteOptions) =>
          m.enqueue(value, opts),
        writeLatest: (value: number | boolean | string, opts?: VariableWriteLatestOptions) =>
          m.writeLatest(value, opts),
        bindRange: (input: RangeInputLike, opts?: BindRangeOptions) => m.bindRange(input, opts),
      } as unknown as FrontVariable;
    },
  } as unknown as Front;
  return { front, varOf: ensure };
}

describe('createPanelVariableHandle', () => {
  it('exposes snapshot enum_label, display_enum_label, write_phase, items, problem, writeLatest, enqueue, bindRange, and Promise-returning write()', async () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.mode');
    v.set(
      viewOf({
        value: 1,
        display_value: 1,
        text: 'DRIVE',
        unit: '',
        can_write: true,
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
            { name: 'PARK', value: 0 },
            { name: 'DRIVE', value: 1 },
            { name: 'REVERSE', value: 2 },
          ],
        },
      }),
    );

    const handle = createPanelVariableHandle(front, 'Engine.e.mode');
    expect(handle.ref).toEqual({ peer: 'Engine', name: 'e.mode' });
    expect(handle.get().enum_label).toBe('DRIVE');
    expect(handle.get().display_enum_label).toBe('DRIVE');
    expect(handle.get().write_phase).toBe('idle');
    expect(handle.get().items).toEqual([
      { name: 'PARK', value: 0 },
      { name: 'DRIVE', value: 1 },
      { name: 'REVERSE', value: 2 },
    ]);
    expect(handle.get().problem).toBeNull();

    const seen: PanelVariableSnapshot[] = [];
    const unsub = handle.subscribe((snap) => seen.push(snap));

    // Value updates recompute enum_label and display_enum_label reactively.
    v.patch({ value: 2, display_value: 0, text: 'REVERSE', write_phase: 'sending' });
    expect(handle.get().enum_label).toBe('REVERSE');
    expect(handle.get().display_enum_label).toBe('PARK');
    expect(handle.get().write_phase).toBe('sending');
    expect(seen.at(-1)?.enum_label).toBe('REVERSE');
    expect(seen.at(-1)?.display_enum_label).toBe('PARK');

    // Rejected write surfaces problem from view.problem (no separate shadow store).
    const problem = { code: 'out-of-range', message: 'value exceeds max' };
    v.write.mockImplementationOnce(async () => {
      v.patch({ problem, write_phase: 'not-applied' });
      throw new WriteError('refused', problem.message, problem.code);
    });
    await expect(handle.write(99)).rejects.toThrow('value exceeds max');
    expect(handle.get().problem).toEqual(problem);
    expect(seen.at(-1)?.problem).toEqual(problem);

    // Successful write resolves with WriteResult.
    v.patch({ problem: null, write_phase: 'applied' });
    const res = await handle.write(0);
    expect(res.value).toBe(0);
    expect(res.peer).toBe('Engine');
    expect(res.name).toBe('e.mode');
    expect(res.run_id).toBe('1');
    expect(res.applied_at_ms).toBe(10);
    expect(handle.get().problem).toBeNull();
    expect(seen.at(-1)?.problem).toBeNull();

    // writeLatest, enqueue, and bindRange delegate cleanly to FrontVariable.
    handle.writeLatest(1);
    expect(v.writeLatest).toHaveBeenCalledWith(1, undefined);
    const q = await handle.enqueue(2);
    expect(q.run_id).toBe('1');
    expect(v.enqueue).toHaveBeenCalledWith(2, undefined);
    const fakeInput = {
      value: '1',
      valueAsNumber: 1,
      min: '0',
      max: '2',
      step: '1',
      disabled: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const stopBind = handle.bindRange(fakeInput);
    expect(v.bindRange).toHaveBeenCalledWith(fakeInput, undefined);
    stopBind();

    // ActionError propagates cleanly.
    v.write.mockRejectedValueOnce(new ActionError('busy', 'another action is running', 'refused'));
    await expect(handle.write(1)).rejects.toThrow('another action is running');

    unsub();
    expect(v.listeners.size).toBe(0);
  });

  it('supports subscribe({ immediate, signal }) cleanly', () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.torque');
    const handle = createPanelVariableHandle(front, 'Engine.e.torque');

    const ac = new AbortController();
    const seen: unknown[] = [];
    handle.subscribe((snap) => seen.push(snap.value), { immediate: true, signal: ac.signal });
    expect(seen).toEqual([1]);

    v.patch({ value: 42 });
    expect(seen).toEqual([1, 42]);

    ac.abort();
    expect(v.listeners.size).toBe(0);
    v.patch({ value: 99 });
    expect(seen).toEqual([1, 42]);
  });
});

describe('mountPanel', () => {
  it('binds handles, auto-cleans handle subscriptions, aborts signal, and runs update/dispose', () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.rpm');
    v.set(viewOf({ value: 1200, text: '1200', unit: 'rpm' }));

    const fakeHost = {
      ownerDocument: null,
      replaceChildren: vi.fn(),
    } as unknown as HTMLElement;

    const updates: unknown[] = [];
    const cleanups: string[] = [];
    let capturedSignal: AbortSignal | null = null;

    const mounted = mountPanel<{ title?: string }>(
      fakeHost,
      (ctx) => {
        capturedSignal = ctx.signal;
        const h = ctx.variable(0)!;
        expect(h.get().value).toBe(1200);
        expect(h.get().unit).toBe('rpm');
        h.subscribe(() => undefined);
        ctx.onCleanup(() => cleanups.push('manual'));
        return {
          update: (next) => updates.push(next.options.title),
          dispose: () => cleanups.push('dispose'),
        };
      },
      {
        front,
        options: { title: 'Initial' },
        variables: [{ peer: 'Engine', name: 'e.rpm' }],
      },
    );

    expect(v.listeners.size).toBe(1);
    expect(capturedSignal!.aborted).toBe(false);

    mounted.update({ options: { title: 'Updated' } });
    expect(updates).toEqual(['Updated']);

    mounted.dispose();
    expect(capturedSignal!.aborted).toBe(true);
    expect(v.listeners.size).toBe(0);
    expect(cleanups).toEqual(['dispose', 'manual']);
    // Idempotent second dispose
    mounted.dispose();
    expect(cleanups).toEqual(['dispose', 'manual']);
  });

  it('cleans up subscriptions, styles, and signal when mountFn throws synchronously (NB-2 / PP5)', () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.rpm');
    const removedStyles: unknown[] = [];
    const prepended: unknown[] = [];
    const fakeHost = {
      ownerDocument: {
        createElement: () => ({
          setAttribute: () => undefined,
          textContent: '',
          remove: () => removedStyles.push('removed'),
        }),
      },
      prepend: (el: unknown) => prepended.push(el),
      replaceChildren: vi.fn(),
    } as unknown as HTMLElement;

    let capturedSignal: AbortSignal | null = null;
    const cleanups: string[] = [];

    expect(() =>
      mountPanel(
        fakeHost,
        {
          styles: '.x { color: red; }',
          mount: (ctx) => {
            capturedSignal = ctx.signal;
            ctx.variable(0)!.subscribe(() => undefined);
            ctx.onCleanup(() => cleanups.push('manual'));
            throw new Error('boom during mount');
          },
        },
        {
          front,
          options: {},
          variables: [{ peer: 'Engine', name: 'e.rpm' }],
        },
      ),
    ).toThrow('boom during mount');

    expect(v.listeners.size).toBe(0);
    expect(capturedSignal!.aborted).toBe(true);
    expect(cleanups).toEqual(['manual']);
    expect(prepended).toHaveLength(1);
    expect(removedStyles).toEqual(['removed']);
  });
});

describe('definePanel (Node/fake registry)', () => {
  it('tolerates hot-reload without NotSupportedError and tolerates externally registered tags', () => {
    const registryMap = new Map<string, CustomElementConstructor>();
    const fakeRegistry = {
      define(name: string, ctor: CustomElementConstructor) {
        if (registryMap.has(name)) {
          throw new Error(`NotSupportedError: ${name} already defined`);
        }
        registryMap.set(name, ctor);
      },
      get(name: string) {
        return registryMap.get(name);
      },
    };
    class FakeHTMLElement {
      ownerDocument = null;
      replaceChildren() {
        return undefined;
      }
      remove() {
        return undefined;
      }
    }

    const tag = 'unit-hot-reload-panel';
    const first = definePanel(tag, () => undefined, {
      customElements: fakeRegistry,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });
    expect(first).toEqual({ tag, hotReloaded: false, external: false });

    // Second call updates in place without throwing NotSupportedError.
    const second = definePanel(tag, () => undefined, {
      customElements: fakeRegistry,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });
    expect(second).toEqual({ tag, hotReloaded: true, external: false });

    // Pre-existing externally registered tag does not throw NotSupportedError, even on repeated calls (PP1).
    const extTag = 'unit-external-legacy-panel';
    const ExternalClass = class extends FakeHTMLElement {} as unknown as CustomElementConstructor;
    fakeRegistry.define(extTag, ExternalClass);
    const extRes1 = definePanel(extTag, () => undefined, {
      customElements: fakeRegistry,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });
    expect(extRes1).toEqual({ tag: extTag, hotReloaded: false, external: true });
    const extRes2 = definePanel(extTag, () => undefined, {
      customElements: fakeRegistry,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });
    expect(extRes2).toEqual({ tag: extTag, hotReloaded: false, external: true });
    expect(fakeRegistry.get(extTag)).toBe(ExternalClass);

    // Invalid custom element tag is rejected clearly.
    expect(() =>
      definePanel('invalidtag', () => undefined, {
        customElements: fakeRegistry,
        HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
      }),
    ).toThrow(/hyphen/);
  });

  it('isolates panel entries per options.customElements registry (B-4b / PP2)', () => {
    const makeRegistry = () => {
      const map = new Map<string, CustomElementConstructor>();
      return {
        map,
        define(name: string, ctor: CustomElementConstructor) {
          if (map.has(name)) throw new Error(`NotSupportedError: ${name}`);
          map.set(name, ctor);
        },
        get(name: string) {
          return map.get(name);
        },
      };
    };
    class FakeHTMLElement {
      ownerDocument = null;
      replaceChildren() {
        return undefined;
      }
      remove() {
        return undefined;
      }
    }

    const regA = makeRegistry();
    const regB = makeRegistry();
    const tag = 'unit-isolated-registry-panel';

    const resA = definePanel(tag, () => undefined, {
      customElements: regA,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });
    const resB = definePanel(tag, () => undefined, {
      customElements: regB,
      HTMLElement: FakeHTMLElement as unknown as typeof HTMLElement,
    });

    expect(resA).toEqual({ tag, hotReloaded: false, external: false });
    expect(resB).toEqual({ tag, hotReloaded: false, external: false });
    expect(regA.get(tag)).toBeDefined();
    expect(regB.get(tag)).toBeDefined();
    expect(regA.get(tag)).not.toBe(regB.get(tag));
  });

  it('upgrades pre-existing own properties on VsilDefinedPanel instances (B-4c)', () => {
    const registryMap = new Map<string, CustomElementConstructor>();
    const fakeRegistry = {
      define(name: string, ctor: CustomElementConstructor) {
        registryMap.set(name, ctor);
      },
      get(name: string) {
        return registryMap.get(name);
      },
    };
    const { front } = makeMockFront();
    const presetOptions = { title: 'PreUpgrade' };
    const presetVars = [{ peer: 'Engine', name: 'e.rpm' }];

    // Simulate a pre-upgraded element that already has own data properties before super() returns.
    class PreUpgradedBase {
      ownerDocument = null;
      constructor() {
        for (const [k, value] of Object.entries({
          front,
          options: presetOptions,
          variables: presetVars,
        })) {
          Object.defineProperty(this, k, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }
      replaceChildren() {
        return undefined;
      }
      remove() {
        return undefined;
      }
    }

    let seen: { title: unknown; varsLen: number; hasFront: boolean } | null = null;
    const tag = 'unit-preupgrade-props-panel';
    definePanel<{ title?: string }>(
      tag,
      (ctx) => {
        seen = {
          title: ctx.options.title,
          varsLen: ctx.variables.length,
          hasFront: ctx.front === front,
        };
      },
      {
        customElements: fakeRegistry,
        HTMLElement: PreUpgradedBase as unknown as typeof HTMLElement,
      },
    );

    const Ctor = fakeRegistry.get(tag)! as unknown as new () => {
      connectedCallback(): void;
      disconnectedCallback(): void;
      options: Record<string, unknown>;
    };
    const el = new Ctor();
    expect(Object.hasOwn(el, 'options')).toBe(false);
    expect(Object.hasOwn(el, 'variables')).toBe(false);
    expect(Object.hasOwn(el, 'front')).toBe(false);

    el.connectedCallback();
    expect(seen).toEqual({ title: 'PreUpgrade', varsLen: 1, hasFront: true });
    el.disconnectedCallback();
  });
});
