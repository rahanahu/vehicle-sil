import { settle } from '../testing/elements-harness';
import type { ConfigList, CreateFrontOptions, FrontStatus } from '../index';
import { fakeFront } from './fake-front';
import type { FakeFront } from './fake-front';
import './index';
import { intentFor, pageIntent, setUiText } from './index';

const created = vi.hoisted(() => ({
  calls: [] as (string | CreateFrontOptions | undefined)[],
  fronts: [] as FakeFront[],
  factory: null as ((opts?: string | CreateFrontOptions) => FakeFront) | null,
}));

vi.mock('../index', async (original) => ({
  ...(await original<typeof import('../index')>()),
  createFront: (opts?: string | CreateFrontOptions) => {
    created.calls.push(opts);
    const next = created.factory ? created.factory(opts) : fakeFront();
    created.fronts.push(next);
    return next;
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  created.calls.length = 0;
  created.fronts.length = 0;
  created.factory = null;
});

afterEach(() => {
  document.body.replaceChildren();
  setUiText(null);
  pageIntent.reset();
});

describe('<vsil-session> ownership, lifecycle, and borrower invalidation', () => {
  it('creates an owned Front once at connectedCallback after attributes/properties are set, and closes only after microtask if still disconnected', async () => {
    const session = document.createElement('vsil-session');
    session.url = 'http://127.0.0.1:8765/';
    session.token = 'tok-1';
    session.watchPeriodMs = 50;
    expect(created.calls).toHaveLength(0);

    document.body.append(session);
    expect(created.calls).toEqual([
      {
        autoConnect: true,
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'tok-1',
        watchPeriodMs: 50,
      },
    ]);
    const owned = created.fronts[0]!;
    expect(session.front).toBe(owned);
    expect(session.intent).toBe(intentFor(owned));

    // Disconnecting does not close synchronously; microtask closes when still disconnected.
    session.remove();
    expect(owned.close).not.toHaveBeenCalled();
    await settle();
    expect(owned.close).toHaveBeenCalledTimes(1);

    // Re-appending in a later turn creates a fresh Front; stale close never closes the new one.
    document.body.append(session);
    await settle();
    expect(created.calls).toHaveLength(2);
    const secondOwned = created.fronts[1]!;
    expect(session.front).toBe(secondOwned);
    expect(secondOwned.close).not.toHaveBeenCalled();
  });

  it('survives same-turn disconnect + reconnect (DOM move / StrictMode) without closing or recreating owned Front', async () => {
    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    document.body.append(hostA, hostB);

    const session = document.createElement('vsil-session');
    const status = document.createElement('vsil-status');
    session.append(status);
    hostA.append(session);
    await settle();

    const owned = created.fronts[0]!;
    expect(created.calls).toHaveLength(1);
    expect(owned.subscriptions()).toBeGreaterThan(0);

    // Move to another parent in the same synchronous turn.
    session.remove();
    hostB.append(session);
    await settle();

    expect(created.calls).toHaveLength(1);
    expect(owned.close).not.toHaveBeenCalled();
    expect(session.front).toBe(owned);
    expect(owned.subscriptions()).toBeGreaterThan(0);
  });

  it('prefers external .client over attributes, never closes external .client, and keeps stale disconnect microtasks from closing replacement', async () => {
    const extA = fakeFront();
    const extB = fakeFront();

    const session = document.createElement('vsil-session');
    session.url = 'http://127.0.0.1:9999/';
    session.client = extA;
    document.body.append(session);
    await settle();

    expect(created.calls).toHaveLength(0);
    expect(session.front).toBe(extA);

    // Replacing external client never closes extA.
    session.client = extB;
    await settle();
    expect(extA.close).not.toHaveBeenCalled();
    expect(session.front).toBe(extB);

    // Disconnecting never closes extB.
    session.remove();
    await settle();
    expect(extB.close).not.toHaveBeenCalled();

    // Owned Front disconnected, then replaced by external .client before microtask:
    // old owned Front closes, external .client is NEVER closed.
    const session2 = document.createElement('vsil-session');
    document.body.append(session2);
    const owned = created.fronts[0]!;
    session2.remove();
    session2.client = extA;
    document.body.append(session2);
    await settle();
    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(extA.close).not.toHaveBeenCalled();
    expect(session2.front).toBe(extA);
  });

  it('synchronously invalidates only borrowing children on .client replacement without affecting explicit .client children or sibling sessions', async () => {
    const front1 = fakeFront();
    const front2 = fakeFront();
    const explicitFront = fakeFront();
    const siblingFront = fakeFront();

    const session1 = document.createElement('vsil-session');
    session1.client = front1;
    const borrowed = document.createElement('vsil-status');
    const explicitChild = document.createElement('vsil-status');
    explicitChild.client = explicitFront;
    session1.append(borrowed, explicitChild);

    const session2 = document.createElement('vsil-session');
    session2.client = siblingFront;
    const siblingChild = document.createElement('vsil-status');
    session2.append(siblingChild);

    document.body.append(session1, session2);
    await settle();

    expect(front1.subscriptions()).toBeGreaterThan(0);
    const explicitSubsBefore = explicitFront.subscriptions();
    const siblingSubsBefore = siblingFront.subscriptions();
    const explicitRootBefore = explicitChild.querySelector('.vsil');
    const siblingRootBefore = siblingChild.querySelector('.vsil');

    // Replace session1.client: borrowed child MUST drop front1 subscriptions SYNCHRONOUSLY!
    session1.client = front2;
    expect(front1.subscriptions()).toBe(0);
    expect(front1.close).not.toHaveBeenCalled();
    expect(explicitFront.subscriptions()).toBe(explicitSubsBefore);
    expect(siblingFront.subscriptions()).toBe(siblingSubsBefore);

    await settle();
    expect(front2.subscriptions()).toBeGreaterThan(0);
    expect(explicitChild.querySelector('.vsil')).toBe(explicitRootBefore);
    expect(siblingChild.querySelector('.vsil')).toBe(siblingRootBefore);

    // Removing borrowed child never closes borrowed Front.
    borrowed.remove();
    await settle();
    expect(front2.close).not.toHaveBeenCalled();
  });

  it('emits vsil-status events for the active Front and stops emitting for old Front after replacement', async () => {
    const front1 = fakeFront();
    const front2 = fakeFront();
    const seen: FrontStatus[] = [];

    const session = document.createElement('vsil-session');
    session.client = front1;
    session.addEventListener('vsil-status', (ev) => seen.push(ev.detail));
    document.body.append(session);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.run).toBe('none');

    front1.cells.status.patch({ run: 'running', run_id: '1' });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.run).toBe('running');

    session.client = front2;
    expect(seen).toHaveLength(3);
    expect(seen[2]!.run).toBe('none');

    // Updates on old front1 must NOT emit vsil-status anymore.
    front1.cells.status.patch({ run: 'ended' });
    expect(seen).toHaveLength(3);

    front2.cells.status.patch({ run: 'paused', run_id: '2' });
    expect(seen).toHaveLength(4);
    expect(seen[3]!.run).toBe('paused');
  });
});

describe('intentFor(front) and multi-session isolation', () => {
  it('isolates IntentStores per Front and leaves pageIntent unchanged for session-scoped elements', async () => {
    const frontA = fakeFront();
    const frontB = fakeFront();
    frontA.spies.configs.mockResolvedValue({
      files: [
        { path: 'a1.yaml', simulation: true },
        { path: 'a2.yaml', simulation: true },
      ],
      truncated: false,
    });
    frontB.spies.configs.mockResolvedValue({
      files: [{ path: 'b1.yaml', simulation: true }],
      truncated: false,
    });

    expect(intentFor()).toBe(pageIntent);
    expect(intentFor(null)).toBe(pageIntent);
    expect(intentFor(frontA)).toBe(intentFor(frontA));
    expect(intentFor(frontA)).not.toBe(intentFor(frontB));
    expect(intentFor(frontA)).not.toBe(pageIntent);

    const sessionA = document.createElement('vsil-session');
    sessionA.client = frontA;
    const cfgA = document.createElement('vsil-config-select');
    const runA = document.createElement('vsil-run-controls');
    const scenA = document.createElement('vsil-scenario-select');
    const varA = document.createElement('vsil-variant-select');
    const caseA = document.createElement('vsil-case-select');
    const connA = document.createElement('vsil-connect');
    connA.network = 'CAN1';
    const outA = document.createElement('vsil-outside');
    sessionA.append(cfgA, runA, scenA, varA, caseA, connA, outA);

    const sessionB = document.createElement('vsil-session');
    sessionB.client = frontB;
    const cfgB = document.createElement('vsil-config-select');
    const runB = document.createElement('vsil-run-controls');
    sessionB.append(cfgB, runB);

    document.body.append(sessionA, sessionB);
    await settle();

    expect(sessionA.intent.getFile()).toBe('a1.yaml');
    expect(sessionB.intent.getFile()).toBe('b1.yaml');
    expect(pageIntent.getFile()).toBeNull();

    // Selecting a2.yaml in session A updates only session A and triggers scenario fetch for a2.yaml.
    const selA = cfgA.querySelector('select')!;
    selA.value = 'a2.yaml';
    selA.dispatchEvent(new Event('change'));
    await settle();

    expect(sessionA.intent.getFile()).toBe('a2.yaml');
    expect(sessionB.intent.getFile()).toBe('b1.yaml');
    expect(pageIntent.getFile()).toBeNull();
    expect(frontA.spies.scenarios).toHaveBeenLastCalledWith({ file: 'a2.yaml' });

    // Start in session A uses session A's intentStore file; start in session B uses session B's file.
    runA.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontA.spies.start).toHaveBeenLastCalledWith({}, { file: 'a2.yaml' });
    runB.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontB.spies.start).toHaveBeenLastCalledWith({}, { file: 'b1.yaml' });

    // Explicit file attribute on <vsil-run-controls> wins over intentStore.getFile().
    runA.file = 'override.yaml';
    await settle();
    runA.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontA.spies.start).toHaveBeenLastCalledWith({}, { file: 'override.yaml' });
  });

  it('supports SubscribeOptions (signal + immediate) and duplicate listeners on IntentStore', () => {
    const front = fakeFront();
    const store = intentFor(front);
    const ctrl = new AbortController();
    const calls: string[] = [];
    const fn = () => calls.push('hit');

    const off1 = store.subscribe(fn, { immediate: true, signal: ctrl.signal });
    const off2 = store.subscribe(fn);
    expect(calls).toEqual(['hit']);

    store.update({ scenario: 's.yaml' });
    expect(calls).toEqual(['hit', 'hit', 'hit']);

    ctrl.abort();
    store.setFile('cfg.yaml');
    expect(calls).toEqual(['hit', 'hit', 'hit', 'hit']);

    off1();
    off2();
    store.reset();
    expect(calls).toEqual(['hit', 'hit', 'hit', 'hit']);
    expect(store.getFile()).toBeNull();
  });
});

describe('<vsil-config-select>', () => {
  it('filters to simulation: true files, emits vsil-config-change, and localizes empty placeholder via setUiText', async () => {
    const front = fakeFront();
    front.spies.configs.mockResolvedValueOnce({
      files: [{ path: 'notes.yaml', simulation: false }],
      truncated: false,
    });
    const el = document.createElement('vsil-config-select');
    el.client = front;
    document.body.append(el);
    await settle();

    const select = el.querySelector('select')!;
    expect(select.disabled).toBe(true);
    expect(select.options[0]!.textContent).toBe('(no configurations)');
    expect(el.dataset['configs']).toBe('none');

    setUiText({ 'no-configs': '（構成なし）' });
    expect(select.options[0]!.textContent).toBe('（構成なし）');

    // Remount with simulation configs.
    el.remove();
    const front2 = fakeFront();
    front2.spies.configs.mockResolvedValue({
      files: [
        { path: 'other.yaml', simulation: false },
        { path: 'alpha.yaml', simulation: true },
        { path: 'beta.yaml', simulation: true },
      ],
      truncated: false,
    });
    const events: (string | null)[] = [];
    const el2 = document.createElement('vsil-config-select');
    el2.client = front2;
    el2.addEventListener('vsil-config-change', (ev) => events.push(ev.detail.file));
    document.body.append(el2);
    await settle();

    const select2 = el2.querySelector('select')!;
    expect(select2.disabled).toBe(false);
    expect([...select2.options].map((o) => o.value)).toEqual(['alpha.yaml', 'beta.yaml']);
    expect(select2.value).toBe('alpha.yaml');
    expect(pageIntent.getFile()).toBe('alpha.yaml');

    select2.value = 'beta.yaml';
    select2.dispatchEvent(new Event('change'));
    expect(pageIntent.getFile()).toBe('beta.yaml');
    expect(el2.value).toBe('beta.yaml');
    expect(events).toEqual(['beta.yaml']);
  });

  it('blocks a slow configs() response from an old Front via generation + AbortController without altering new selection', async () => {
    const front1 = fakeFront();
    const front2 = fakeFront();

    const slow1 = deferred<ConfigList>();
    let signal1: AbortSignal | undefined;
    front1.spies.configs.mockImplementation((opts?: { signal?: AbortSignal }) => {
      signal1 = opts?.signal;
      return slow1.promise;
    });
    front2.spies.configs.mockResolvedValue({
      files: [{ path: 'new-b.yaml', simulation: true }],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.client = front1;
    const cfg = document.createElement('vsil-config-select');
    session.append(cfg);
    document.body.append(session);
    await settle();

    expect(signal1).toBeDefined();
    expect(signal1!.aborted).toBe(false);

    // Switch session to front2 while front1.configs() is still pending.
    session.client = front2;
    expect(signal1!.aborted).toBe(true);
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('new-b.yaml');
    expect(intentFor(front2).getFile()).toBe('new-b.yaml');

    // Late resolution from old front1 must be completely ignored.
    slow1.resolve({
      files: [{ path: 'stale-a.yaml', simulation: true }],
      truncated: false,
    });
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('new-b.yaml');
    expect([...cfg.querySelector('select')!.options].map((o) => o.value)).toEqual(['new-b.yaml']);
    expect(intentFor(front2).getFile()).toBe('new-b.yaml');
    expect(intentFor(front1).getFile()).toBeNull();
  });
});
