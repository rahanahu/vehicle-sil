import { ActionError, WriteError } from './index';
import type { Front, FrontVariable, FrontWriteOptions, VariableView, WriteResult } from './index';
import { createPanelVariableHandle, definePanel, mountPanel } from './panel';
import type { DashboardPanelProps, PanelVariableSnapshot } from './panel';

interface MockVar {
  listeners: Set<(v: VariableView) => void>;
  view: VariableView;
  write: ReturnType<
    typeof vi.fn<(v: number | boolean | string, opts?: FrontWriteOptions) => Promise<WriteResult>>
  >;
  set(v: VariableView): void;
  patch(fields: Partial<VariableView>): void;
}

function viewOf(fields: Partial<VariableView> = {}): VariableView {
  return {
    info: null,
    value: 1,
    text: '1',
    unit: '',
    min: null,
    max: null,
    step: null,
    sim_ms: 0,
    stale: false,
    note: null,
    availability: 'active',
    can_write: true,
    why: null,
    writing: false,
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
      const write = vi.fn(async (value: number | boolean | string): Promise<WriteResult> => ({
        session: '1',
        seq: 1,
        peer: peer ?? '',
        name,
        value,
        appliedAtMs: 10,
        late: false,
      }));
      m = {
        listeners,
        view: viewOf(),
        write,
        set(next: VariableView) {
          this.view = next;
          for (const fn of [...this.listeners]) fn(next);
        },
        patch(fields: Partial<VariableView>) {
          this.set({ ...this.view, ...fields });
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
        subscribe: (listener: (v: VariableView) => void) => {
          m.listeners.add(listener);
          return () => m.listeners.delete(listener);
        },
        write: (value: number | boolean | string, opts?: FrontWriteOptions) => m.write(value, opts),
      } as unknown as FrontVariable;
    },
  } as unknown as Front;
  return { front, varOf: ensure };
}

describe('createPanelVariableHandle', () => {
  it('exposes enumLabel, items, lastWriteProblem, and Promise-returning write()', async () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.mode');
    v.set(
      viewOf({
        value: 1,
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
    expect(handle.enumLabel).toBe('DRIVE');
    expect(handle.items).toEqual([
      { name: 'PARK', value: 0 },
      { name: 'DRIVE', value: 1 },
      { name: 'REVERSE', value: 2 },
    ]);
    expect(handle.lastWriteProblem).toBeNull();

    const seen: PanelVariableSnapshot[] = [];
    const unsub = handle.subscribe((snap) => seen.push(snap));

    // Value updates recompute enumLabel reactively.
    v.patch({ value: 2, text: 'REVERSE' });
    expect(handle.enumLabel).toBe('REVERSE');
    expect(seen.at(-1)?.enumLabel).toBe('REVERSE');

    // Rejected write captures structured lastWriteProblem and notifies subscribers.
    v.write.mockRejectedValueOnce(new WriteError('refused', 'value exceeds max', 'out-of-range'));
    await expect(handle.write(99)).rejects.toThrow('value exceeds max');
    expect(handle.lastWriteProblem).toEqual({ code: 'out-of-range', message: 'value exceeds max' });
    expect(seen.at(-1)?.lastWriteProblem).toEqual({
      code: 'out-of-range',
      message: 'value exceeds max',
    });

    // Successful write resolves with WriteResult and clears lastWriteProblem.
    const res = await handle.write(0);
    expect(res.value).toBe(0);
    expect(res.peer).toBe('Engine');
    expect(res.name).toBe('e.mode');
    expect(handle.lastWriteProblem).toBeNull();
    expect(seen.at(-1)?.lastWriteProblem).toBeNull();

    // ActionError also populates lastWriteProblem cleanly and clearWriteProblem resets it.
    v.write.mockRejectedValueOnce(new ActionError('busy', 'another action is running', 'refused'));
    await expect(handle.write(1)).rejects.toThrow('another action is running');
    expect(handle.lastWriteProblem).toEqual({ code: 'busy', message: 'another action is running' });
    handle.clearWriteProblem();
    expect(handle.lastWriteProblem).toBeNull();

    unsub();
    expect(v.listeners.size).toBe(0);
  });

  it('resets lastWriteProblem when view.problem clears back to null (NB-1 / PP4)', async () => {
    const { front, varOf } = makeMockFront();
    const v = varOf('Engine.e.torque');
    const handle = createPanelVariableHandle(front, 'Engine.e.torque');

    const seen: PanelVariableSnapshot['lastWriteProblem'][] = [];
    const unsub = handle.subscribe((snap) => seen.push(snap.lastWriteProblem));

    // Simulate a failed write where Front updates view.problem and rejects.
    const problem = { code: 'out-of-range', message: 'value exceeds max' };
    v.write.mockImplementationOnce(async () => {
      v.patch({ problem });
      throw new WriteError('refused', problem.message, problem.code);
    });
    await expect(handle.write(500)).rejects.toThrow('value exceeds max');
    expect(handle.lastWriteProblem).toEqual(problem);

    // When view.problem later clears (e.g., run end or external write succeeds), lastWriteProblem clears too.
    v.patch({ problem: null });
    expect(handle.lastWriteProblem).toBeNull();
    expect(seen.at(-1)).toBeNull();

    unsub();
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
        expect(h.value).toBe(1200);
        expect(h.unit).toBe('rpm');
        h.subscribe(() => undefined);
        ctx.onCleanup(() => cleanups.push('manual'));
        return {
          update: (next) => updates.push(next.options.title),
          dispose: () => cleanups.push('dispose'),
        };
      },
      {
        client: {} as DashboardPanelProps['client'],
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
          client: {} as DashboardPanelProps['client'],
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
    const presetClient = { id: 'client-1' } as unknown as DashboardPanelProps['client'];
    const presetOptions = { title: 'PreUpgrade' };
    const presetVars = [{ peer: 'Engine', name: 'e.rpm' }];

    // Simulate a pre-upgraded element that already has own data properties before super() returns.
    class PreUpgradedBase {
      ownerDocument = null;
      constructor() {
        for (const [k, value] of Object.entries({
          client: presetClient,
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

    let seen: { title: unknown; varsLen: number; hasFront: boolean; hasClient: boolean } | null =
      null;
    const tag = 'unit-preupgrade-props-panel';
    definePanel<{ title?: string }>(
      tag,
      (ctx) => {
        seen = {
          title: ctx.options.title,
          varsLen: ctx.variables.length,
          hasFront: ctx.front === front,
          hasClient: ctx.client === presetClient,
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
    expect(Object.hasOwn(el, 'client')).toBe(false);

    el.connectedCallback();
    expect(seen).toEqual({ title: 'PreUpgrade', varsLen: 1, hasFront: true, hasClient: true });
    el.disconnectedCallback();
  });
});
