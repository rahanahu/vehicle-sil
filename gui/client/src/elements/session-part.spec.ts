import { settle } from '../testing/elements-harness';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import { helloMsg } from '../testing/front-harness';
import { buildProtocolExample } from '../testing/protocol-fixtures';
import { ActionError } from '../index';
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

  it('leaks 0 subscriptions and emits no duplicate vsil-status on reentrant remove, client swap, or same-turn move inside vsil-status', async () => {
    // (a) Reentrant session.remove() inside vsil-status listener.
    const front1 = fakeFront();
    const sessionA = document.createElement('vsil-session');
    sessionA.client = front1;
    let removeOnce = true;
    const seenA: string[] = [];
    sessionA.addEventListener('vsil-status', (ev) => {
      seenA.push(ev.detail.run);
      if (removeOnce) {
        removeOnce = false;
        sessionA.remove();
      }
    });
    document.body.append(sessionA);
    expect(front1.subscriptions()).toBe(0);
    front1.cells.status.patch({ run: 'running', run_id: '1' });
    expect(seenA).toEqual(['none']);

    // Next valid operation: re-appending subscribes cleanly and fires once per update.
    document.body.append(sessionA);
    expect(front1.subscriptions()).toBe(1);
    front1.cells.status.patch({ run: 'paused', run_id: '1' });
    expect(seenA).toEqual(['none', 'running', 'paused']);
    sessionA.remove();
    expect(front1.subscriptions()).toBe(0);

    // (b) Reentrant session.client = front2 inside vsil-status listener.
    const frontB1 = fakeFront();
    const frontB2 = fakeFront();
    const sessionB = document.createElement('vsil-session');
    sessionB.client = frontB1;
    let swapped = false;
    const seenB: string[] = [];
    sessionB.addEventListener('vsil-status', (ev) => {
      seenB.push(ev.detail.run);
      if (!swapped) {
        swapped = true;
        sessionB.client = frontB2;
      }
    });
    document.body.append(sessionB);
    expect(frontB1.subscriptions()).toBe(0);
    expect(frontB2.subscriptions()).toBe(1);

    sessionB.remove();
    expect(frontB1.subscriptions()).toBe(0);
    expect(frontB2.subscriptions()).toBe(0);

    // Re-appending must fire vsil-status once per update (no duplicate subscriptions).
    seenB.length = 0;
    document.body.append(sessionB);
    expect(seenB).toEqual(['none']);
    frontB2.cells.status.patch({ run: 'running', run_id: '2' });
    expect(seenB).toEqual(['none', 'running']);
    sessionB.remove();
    expect(frontB2.subscriptions()).toBe(0);

    // (c) Adjacent path: reentrant same-turn DOM move (remove + append) inside vsil-status listener.
    const frontC = fakeFront();
    const sessionC = document.createElement('vsil-session');
    sessionC.client = frontC;
    let moved = false;
    const seenC: string[] = [];
    sessionC.addEventListener('vsil-status', (ev) => {
      seenC.push(ev.detail.run);
      if (!moved) {
        moved = true;
        sessionC.remove();
        document.body.append(sessionC);
      }
    });
    document.body.append(sessionC);
    expect(frontC.subscriptions()).toBe(1);
    seenC.length = 0;
    frontC.cells.status.patch({ run: 'running', run_id: '3' });
    expect(seenC).toEqual(['running']);
    sessionC.remove();
    expect(frontC.subscriptions()).toBe(0);
  });

  it('synchronously tears down borrowed front1 subscriptions on same-turn child.client = explicitFront followed by session.client = front2', async () => {
    const front1 = fakeFront();
    const front2 = fakeFront();
    const explicitFront = fakeFront();

    const session = document.createElement('vsil-session');
    session.client = front1;
    const child = document.createElement('vsil-status');
    session.append(child);
    document.body.append(session);
    await settle();
    expect(front1.subscriptions()).toBeGreaterThan(1);

    // Same turn: assign explicit client on child, then replace parent session client.
    child.client = explicitFront;
    session.client = front2;

    // Borrowed subscriptions on front1 MUST be cleared synchronously (0 remaining).
    expect(front1.subscriptions()).toBe(0);

    await settle();
    expect(explicitFront.subscriptions()).toBeGreaterThan(0);
    // front2 only has session's own status watch, not child's bindings.
    expect(front2.subscriptions()).toBe(1);

    // Adjacent path: reverse order (session.client = front3, then child.client = explicitFront2 in same turn).
    const front3 = fakeFront();
    const explicitFront2 = fakeFront();
    const child2 = document.createElement('vsil-status');
    session.append(child2);
    await settle();
    expect(front2.subscriptions()).toBeGreaterThan(1);

    session.client = front3;
    child2.client = explicitFront2;
    expect(front2.subscriptions()).toBe(0);
    await settle();
    expect(explicitFront2.subscriptions()).toBeGreaterThan(0);
    expect(front3.subscriptions()).toBe(1);
  });

  it('keeps oldOwned intact and recovers cleanly when attributeChangedCallback throws on invalid watch-period-ms or url', async () => {
    created.factory = (opts) => {
      if (opts && typeof opts === 'object') {
        if (opts.watchPeriodMs !== undefined && !Number.isFinite(opts.watchPeriodMs)) {
          throw new ActionError('invalid-argument', 'watchPeriodMs must be finite', 'refused');
        }
        if (opts.baseUrl === 'not-a-valid-url') {
          throw new ActionError('invalid-argument', 'invalid baseUrl', 'refused');
        }
      }
      return fakeFront();
    };

    const captureWindowErrors = (fn: () => void): unknown[] => {
      const caught: unknown[] = [];
      const onError = (ev: ErrorEvent) => {
        ev.preventDefault();
        caught.push(ev.error);
      };
      window.addEventListener('error', onError);
      try {
        fn();
      } finally {
        window.removeEventListener('error', onError);
      }
      return caught;
    };

    const session = document.createElement('vsil-session');
    session.setAttribute('url', 'http://127.0.0.1:18765/');
    session.setAttribute('watch-period-ms', '100');
    document.body.append(session);
    await settle();

    const owned1 = created.fronts[0]!;
    expect(session.front).toBe(owned1);

    // Invalid watch-period-ms throws (reported to window error in Custom Elements reaction),
    // must NOT orphan owned1 or wedge subsequent valid updates.
    const err1 = captureWindowErrors(() => session.setAttribute('watch-period-ms', 'abc'));
    expect(err1).toHaveLength(1);
    expect(err1[0]).toBeInstanceOf(ActionError);
    expect(owned1.close).not.toHaveBeenCalled();
    expect(session.front).toBe(owned1);

    // Subsequent valid attribute update recovers cleanly and closes owned1 once.
    session.setAttribute('watch-period-ms', '50');
    await settle();
    expect(owned1.close).toHaveBeenCalledTimes(1);
    const owned2 = created.fronts[1]!;
    expect(session.front).toBe(owned2);
    expect(owned2.close).not.toHaveBeenCalled();

    // Invalid url throw followed directly by disconnect still closes owned2 on microtask.
    const err2 = captureWindowErrors(() => session.setAttribute('url', 'not-a-valid-url'));
    expect(err2).toHaveLength(1);
    expect(err2[0]).toBeInstanceOf(ActionError);
    expect(owned2.close).not.toHaveBeenCalled();
    session.remove();
    await settle();
    expect(owned2.close).toHaveBeenCalledTimes(1);

    // Adjacent path: connected initially with invalid watch-period-ms recovers when fixed.
    const session2 = document.createElement('vsil-session');
    session2.setAttribute('watch-period-ms', 'abc');
    const err3 = captureWindowErrors(() => document.body.append(session2));
    expect(err3).toHaveLength(1);
    expect(err3[0]).toBeInstanceOf(ActionError);
    session2.setAttribute('watch-period-ms', '50');
    await settle();
    const owned3 = created.fronts[2]!;
    expect(session2.front).toBe(owned3);
    session2.remove();
    await settle();
    expect(owned3.close).toHaveBeenCalledTimes(1);
  });

  for (const inside of [false, true]) {
    it(
      'tracks the active client after replacement ' +
        (inside ? 'inside' : 'after') +
        ' the first connecting notification without owning the replacement or keeping the old status subscription',
      async () => {
        const real = await vi.importActual<typeof import('../index')>('../index');
        created.factory = (opts) => real.createFront(opts) as unknown as FakeFront;
        const appResp = (buildProtocolExample('app') as { response: Record<string, unknown> })
          .response;

        let wsOpened = 0;
        let wsClosed = 0;
        vi.stubGlobal(
          'WebSocket',
          class {
            constructor() {
              wsOpened++;
            }
            close() {
              wsClosed++;
            }
          },
        );
        vi.stubGlobal('fetch', async () => Response.json(appResp));

        const cleanups: (() => void)[] = [];
        try {
          const s = document.createElement('vsil-session');
          s.url = 'http://test.invalid/';
          s.token = 'tok';
          const replacement = fakeFront();
          replacement.cells.status.patch({ file: 'other.yaml' });
          const events: (string | null)[] = [];
          s.addEventListener('vsil-status', (e) => events.push(e.detail.file));
          const owned = s.front;
          cleanups.push(
            owned.status.subscribe((status) => {
              if (inside && status.link === 'connecting') s.client = replacement;
            }),
          );
          document.body.append(s);
          await settle();
          if (!inside) s.client = replacement;

          expect(s.front).toBe(replacement);
          expect(wsOpened).toBe(inside ? 0 : 1);
          expect(wsClosed).toBe(wsOpened);
          expect(owned.low.connection.state.get()).toBe('closed');
          replacement.cells.status.patch({ file: 'new.yaml' });
          await settle();
          expect(events.slice(-2)).toEqual(['other.yaml', 'new.yaml']);

          // Disconnecting must release replacement's status watch without ever closing external replacement.
          s.remove();
          await settle();
          expect(replacement.subscriptions()).toBe(0);
          expect(replacement.close).not.toHaveBeenCalled();

          // Adjacent path: reentrant remove() inside connecting notification releases status watch, closes owned Front, and fires 0 GET api/app.
          if (inside) {
            let appFetches = 0;
            vi.stubGlobal('fetch', async () => {
              appFetches++;
              return Response.json(appResp);
            });
            const s2 = document.createElement('vsil-session');
            s2.url = 'http://test.invalid/';
            s2.token = 'tok';
            const events2: (string | null)[] = [];
            s2.addEventListener('vsil-status', (e) => events2.push(e.detail.file));
            const owned2 = s2.front;
            cleanups.push(
              owned2.status.subscribe((status) => {
                if (status.link === 'connecting') s2.remove();
              }),
            );
            document.body.append(s2);
            await settle();
            expect(s2.isConnected).toBe(false);
            expect(events2).toEqual([]);
            expect(appFetches).toBe(0);
            expect(wsClosed).toBe(wsOpened);
            expect(owned2.low.connection.state.get()).toBe('closed');
          }
        } finally {
          for (const fn of cleanups.splice(0)) fn();
          vi.unstubAllGlobals();
        }
      },
    );
  }

  it('preserves front3 status subscription on reentrant client swap inside borrower teardown, and detaches external client on reentrant remove inside client=null', async () => {
    // 1. #switchActiveFront reentrancy: s.client = front2 -> <vsil-connect> teardown -> intentStore subscriber sets s.client = front3.
    const front1 = fakeFront();
    const front2 = fakeFront();
    const front3 = fakeFront();
    front3.cells.status.patch({ file: 'third.yaml' });

    const session = document.createElement('vsil-session');
    session.client = front1;
    const bridge = document.createElement('vsil-connect');
    bridge.network = 'ETH_EXT';
    session.append(bridge);
    const seen: (string | null)[] = [];
    session.addEventListener('vsil-status', (e) => seen.push(e.detail.file));
    document.body.append(session);
    await settle();

    session.intent.update({ connect: { ETH_EXT: 'eth0' } });
    let swappedToFront3 = false;
    const off = intentFor(front1).subscribe(() => {
      if (!swappedToFront3 && intentFor(front1).get().connect === undefined) {
        swappedToFront3 = true;
        session.client = front3;
      }
    });
    session.client = front2;
    off();

    expect(swappedToFront3).toBe(true);
    expect(session.front).toBe(front3);
    expect(front1.subscriptions()).toBe(0);
    expect(front2.subscriptions()).toBe(0);
    expect(front3.subscriptions()).toBe(1);
    front3.cells.status.patch({ file: 'third-next.yaml' });
    expect(seen.slice(-2)).toEqual(['third.yaml', 'third-next.yaml']);
    session.remove();
    await settle();
    expect(front3.subscriptions()).toBe(0);

    // 2. set client(null) reentrancy: remove() inside new owned Front's connecting still clears session.client without closing ext1.
    const real = await vi.importActual<typeof import('../index')>('../index');
    const appResp = (buildProtocolExample('app') as { response: Record<string, unknown> }).response;
    let opened = 0;
    let closed = 0;
    let activeSessionForRemove: HTMLElement | null = null;
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          opened++;
          if (activeSessionForRemove) {
            const target = activeSessionForRemove;
            activeSessionForRemove = null;
            target.remove();
          }
        }
        close() {
          closed++;
        }
      },
    );
    vi.stubGlobal('fetch', async () => Response.json(appResp));
    created.factory = (opts) => real.createFront(opts) as unknown as FakeFront;

    try {
      const ext1 = fakeFront();
      const s = document.createElement('vsil-session');
      s.url = 'http://test.invalid/';
      s.token = 'tok';
      s.client = ext1;
      document.body.append(s);
      await settle();

      activeSessionForRemove = s;
      s.client = null;
      await settle();

      expect(s.isConnected).toBe(false);
      expect(s.client).toBeNull();
      expect(ext1.close).not.toHaveBeenCalled();
      expect(ext1.subscriptions()).toBe(0);
      expect(opened).toBe(1);
      expect(closed).toBe(1);

      // Next valid operation: re-appending creates a fresh owned Front instead of resurrecting ext1.
      document.body.append(s);
      await settle();
      expect(s.client).toBeNull();
      expect(s.front).not.toBe(ext1);
      expect(opened).toBe(2);
      s.remove();
      await settle();
      expect(closed).toBe(2);

      // 3. set client(null) ABA reentrancy: connecting assigns ext2 -> ext1 while staying connected -> ext1 stays active.
      const extA = fakeFront();
      extA.cells.status.patch({ file: 'extA.yaml' });
      const extB = fakeFront();
      let abaSession: (HTMLElement & { client: FakeFront | null }) | null = null;
      vi.stubGlobal(
        'WebSocket',
        class {
          constructor() {
            opened++;
            if (abaSession) {
              const target = abaSession;
              abaSession = null;
              target.client = extB;
              target.client = extA;
            }
          }
          close() {
            closed++;
          }
        },
      );
      const sAba = document.createElement('vsil-session');
      sAba.url = 'http://test.invalid/';
      sAba.token = 'tok';
      sAba.client = extA;
      const abaEvents: (string | null)[] = [];
      sAba.addEventListener('vsil-status', (e) => abaEvents.push(e.detail.file));
      document.body.append(sAba);
      await settle();

      abaSession = sAba as HTMLElement & { client: FakeFront | null };
      sAba.client = null;
      await settle();

      expect(sAba.client).toBe(extA);
      expect(sAba.front).toBe(extA);
      expect(extA.close).not.toHaveBeenCalled();
      expect(extB.close).not.toHaveBeenCalled();
      expect(closed).toBe(opened);
      extA.cells.status.patch({ file: 'extA-next.yaml' });
      expect(abaEvents.slice(-2)).toEqual(['extA.yaml', 'extA-next.yaml']);
      sAba.remove();
      await settle();
    } finally {
      vi.unstubAllGlobals();
    }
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

  it('does not leak front1 runtime-reflected config or run-option state into intentFor(front2) on session.client replacement', async () => {
    // Part A: <vsil-config-select> without authored value attribute.
    const front1 = fakeFront();
    front1.cells.status.patch({ file: 'a.yaml' });
    front1.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const front2 = fakeFront();
    front2.cells.status.patch({ file: 'b.yaml' });
    intentFor(front2).setFile('b.yaml');
    front2.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const frontEmpty = fakeFront();
    frontEmpty.cells.status.patch({ file: null });
    frontEmpty.spies.configs.mockResolvedValue({ files: [], truncated: false });

    const session = document.createElement('vsil-session');
    session.client = front1;
    const cfg = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, run);
    document.body.append(session);
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('a.yaml');
    expect(cfg.value).toBe('a.yaml');
    expect(intentFor(front1).getFile()).toBe('a.yaml');

    // Part B: toggle start-paused checkbox on front1 (no authored attribute).
    const cbPaused1 = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cbPaused1.checked = true;
    cbPaused1.dispatchEvent(new Event('change'));
    expect(intentFor(front1).get().start_paused).toBe(true);
    expect(run.startPaused).toBe(true);

    // Switch session.client to front2: front1 runtime state must NOT contaminate intentFor(front2).
    session.client = front2;
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('b.yaml');
    expect(cfg.value).toBe('b.yaml');
    expect(intentFor(front2).getFile()).toBe('b.yaml');
    expect(intentFor(front2).get().start_paused).toBeUndefined();
    const cbPaused2 = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    expect(cbPaused2.checked).toBe(false);
    expect(run.startPaused).toBe(false);

    // Switch to frontEmpty (files: []): cfg.value must clear to ''.
    session.client = frontEmpty;
    await settle();
    expect(cfg.value).toBe('');
    expect(cfg.querySelector('select')!.disabled).toBe(true);
    expect(intentFor(frontEmpty).getFile()).toBeNull();

    // Adjacent path: switch back to front1 -> front1's checkbox state restores from intentFor(front1).
    session.client = front1;
    await settle();
    expect(run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked).toBe(
      true,
    );
    expect(cfg.value).toBe('a.yaml');

    // Adjacent path: authored value / start-paused attributes still apply to a fresh front.
    const front3 = fakeFront();
    front3.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });
    const sessionAuthored = document.createElement('vsil-session');
    sessionAuthored.client = front3;
    const cfgAuthored = document.createElement('vsil-config-select');
    cfgAuthored.setAttribute('value', 'b.yaml');
    const runAuthored = document.createElement('vsil-run-controls');
    runAuthored.setAttribute('start-paused', '');
    sessionAuthored.append(cfgAuthored, runAuthored);
    document.body.append(sessionAuthored);
    await settle();

    expect(cfgAuthored.value).toBe('b.yaml');
    expect(intentFor(front3).getFile()).toBe('b.yaml');
    expect(intentFor(front3).get().start_paused).toBe(true);

    // User unchecks authored start-paused on front3, then rebind via label change preserves uncheck.
    const cb3 = runAuthored.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cb3.checked = false;
    cb3.dispatchEvent(new Event('change'));
    expect(intentFor(front3).get().start_paused).toBeUndefined();
    runAuthored.labelStart = 'Go';
    await settle();
    expect(intentFor(front3).get().start_paused).toBeUndefined();
    expect(
      runAuthored.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked,
    ).toBe(false);
  });

  it('prevents same-turn client+option mutation on old front, syncs removeAttribute after runtime removal, and preserves per-front config selection across switches', async () => {
    // 3A: Same-turn `run.client = explicitFront; run.startPaused = true;` must NOT contaminate intentFor(front1).
    const front1 = fakeFront();
    const explicitFront = fakeFront();
    const session = document.createElement('vsil-session');
    session.client = front1;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    run.client = explicitFront;
    run.startPaused = true;
    expect(intentFor(front1).get().start_paused).toBeUndefined();
    await settle();
    expect(intentFor(front1).get().start_paused).toBeUndefined();
    expect(pageIntent.get().start_paused).toBe(true);
    expect(run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked).toBe(
      true,
    );

    // 3B: Calling removeAttribute after runtime reflection already removed the attribute clears authored defaults.
    const frontA = fakeFront();
    frontA.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });
    const frontEmpty = fakeFront();
    frontEmpty.spies.configs.mockResolvedValue({ files: [], truncated: false });
    const frontB = fakeFront();
    frontB.cells.status.patch({ file: 'b.yaml' });
    frontB.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const sessionB = document.createElement('vsil-session');
    sessionB.client = frontA;
    const cfgB = document.createElement('vsil-config-select');
    cfgB.setAttribute('value', 'a.yaml');
    const runB = document.createElement('vsil-run-controls');
    runB.setAttribute('start-paused', '');
    sessionB.append(cfgB, runB);
    document.body.append(sessionB);
    await settle();

    // User unchecks start-paused (runtime reflection removes host attr), then host explicitly calls removeAttribute.
    const cbA = runB.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cbA.checked = false;
    cbA.dispatchEvent(new Event('change'));
    expect(runB.hasAttribute('start-paused')).toBe(false);
    runB.removeAttribute('start-paused');

    // Switch to frontEmpty (runtime reflection removes value attr), then host explicitly calls removeAttribute('value').
    sessionB.client = frontEmpty;
    await settle();
    expect(cfgB.hasAttribute('value')).toBe(false);
    cfgB.removeAttribute('value');

    // Switch to frontB: neither removed authored default should re-apply to frontB!
    sessionB.client = frontB;
    await settle();
    expect(intentFor(frontB).get().start_paused).toBeUndefined();
    expect(runB.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked).toBe(
      false,
    );
    expect(intentFor(frontB).getFile()).toBe('b.yaml');
    expect(cfgB.value).toBe('b.yaml');

    // 3C: Authored <vsil-config-select value="a.yaml"> preserves user selection on front1 across front1 -> front2 -> front1.
    const f1 = fakeFront();
    f1.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });
    const f2 = fakeFront();
    f2.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const sessionC = document.createElement('vsil-session');
    sessionC.client = f1;
    const cfgC = document.createElement('vsil-config-select');
    cfgC.setAttribute('value', 'a.yaml');
    sessionC.append(cfgC);
    document.body.append(sessionC);
    await settle();
    expect(intentFor(f1).getFile()).toBe('a.yaml');

    const sel1 = cfgC.querySelector('select')!;
    sel1.value = 'b.yaml';
    sel1.dispatchEvent(new Event('change'));
    expect(intentFor(f1).getFile()).toBe('b.yaml');

    sessionC.client = f2;
    await settle();
    expect(intentFor(f2).getFile()).toBe('a.yaml');

    sessionC.client = f1;
    await settle();
    expect(intentFor(f1).getFile()).toBe('b.yaml');
    expect(cfgC.value).toBe('b.yaml');
  });

  it('keeps displayed config aligned with POST api/run after reset, setFile(null), and value=null without waiting for status', async () => {
    for (const mode of ['reset', 'setFile(null)', 'value=null'] as const) {
      const front = fakeFront();
      front.cells.status.patch({ file: 'connect.yaml' });
      front.spies.configs.mockResolvedValue({
        files: [
          { path: 'connect.yaml', simulation: true },
          { path: 'simulation.yaml', simulation: true },
        ],
        truncated: false,
      });

      const session = document.createElement('vsil-session');
      session.client = front;
      const cfg = document.createElement('vsil-config-select');
      const run = document.createElement('vsil-run-controls');
      session.append(cfg, run);
      document.body.append(session);
      await settle();

      const sel = cfg.querySelector('select')!;
      expect(sel.value).toBe('connect.yaml');

      // User selects B directly: Start sends B.
      sel.value = 'simulation.yaml';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(sel.value).toBe('simulation.yaml');
      session.intent.update({ speed: 2 });

      if (mode === 'reset') session.intent.reset();
      else if (mode === 'setFile(null)') session.intent.setFile(null);
      else cfg.value = null;
      await settle();

      // Display must align immediately with fallback A without waiting for a status update.
      expect(session.intent.getFile()).toBeNull();
      if (mode === 'reset') expect(session.intent.get().speed).toBeUndefined();
      const shownBeforeClick = sel.value;
      run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      expect(front.spies.start).toHaveBeenLastCalledWith(mode === 'reset' ? {} : { speed: 2 }, {
        file: 'connect.yaml',
      });
      expect(shownBeforeClick).toBe('connect.yaml');
      expect(cfg.value).toBe('connect.yaml');

      // Next valid operation: user selects B again -> Start sends B.
      sel.value = 'simulation.yaml';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      expect(front.spies.start).toHaveBeenLastCalledWith(mode === 'reset' ? {} : { speed: 2 }, {
        file: 'simulation.yaml',
      });

      // Explicit file attribute on run-controls keeps precedence over both intent and status.file.
      run.file = 'explicit.yaml';
      await settle();
      run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      expect(front.spies.start).toHaveBeenLastCalledWith(mode === 'reset' ? {} : { speed: 2 }, {
        file: 'explicit.yaml',
      });

      session.remove();
      await settle();
    }
  });

  it('drops old intent file when configs() succeeds with an empty list, but preserves it on fetch failure', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'connect.yaml' });
    front.spies.configs.mockResolvedValueOnce({
      files: [
        { path: 'connect.yaml', simulation: true },
        { path: 'simulation.yaml', simulation: true },
      ],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, run);
    document.body.append(session);
    await settle();

    const sel = cfg.querySelector('select')!;
    sel.value = 'simulation.yaml';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(session.intent.getFile()).toBe('simulation.yaml');

    // Fetch failure on remount must NOT wipe the previous selection, and retries when online.
    front.spies.configs.mockRejectedValueOnce(new Error('503 temporary'));
    cfg.remove();
    session.prepend(cfg);
    await settle();
    expect(session.intent.getFile()).toBe('simulation.yaml');

    // Successful empty list clears the old choice, disables select, and lets Start fall back to status.file.
    front.spies.configs.mockResolvedValueOnce({ files: [], truncated: false });
    front.cells.status.patch({ link: 'online' });
    await settle();
    expect(cfg.querySelector('select')!.disabled).toBe(true);
    expect(session.intent.getFile()).toBeNull();
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'connect.yaml' });

    // Explicit file attribute still wins over empty config list.
    run.file = 'override.yaml';
    await settle();
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'override.yaml' });

    // Next valid operation: remounting with a non-empty list restores selection cleanly.
    front.spies.configs.mockResolvedValueOnce({
      files: [{ path: 'simulation.yaml', simulation: true }],
      truncated: false,
    });
    cfg.remove();
    session.prepend(cfg);
    await settle();
    expect(cfg.querySelector('select')!.disabled).toBe(false);
    expect(session.intent.getFile()).toBe('simulation.yaml');
  });

  it('does not open WebSocket or GET api/app when reading front/intent detached, connects on mount/remount, and keeps active instance open on session.client = session.front', async () => {
    const real = await vi.importActual<typeof import('../index')>('../index');
    created.factory = (opts) => real.createFront(opts) as unknown as FakeFront;

    let opened = 0;
    let closed = 0;
    let appFetches = 0;
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          opened++;
        }
        close() {
          closed++;
        }
      },
    );
    vi.stubGlobal('fetch', async () => {
      appFetches++;
      return Response.json({
        app: 'vehicle-sil',
        version: '0.0.0',
        initial_file: 'connect.yaml',
        features: [],
        limits: { speed_min: 0.1, speed_max: 10, speed_default: 1 },
      });
    });

    try {
      // 1. Pre-connect read + draft config must not open WebSocket or fetch api/app until mounted.
      const pre = document.createElement('vsil-session');
      pre.url = 'http://test.invalid/';
      pre.token = 'tok';
      pre.intent.setFile('simulation.yaml');
      await settle();
      expect([opened, closed, appFetches]).toEqual([0, 0, 0]);

      document.body.append(pre);
      await settle();
      expect([opened, closed, appFetches]).toEqual([1, 0, 1]);
      expect(pre.intent.getFile()).toBe('simulation.yaml');

      // 2. Teardown closes owned Front; reading intent/front while detached opens 0 WebSockets / 0 fetches.
      pre.remove();
      await settle();
      expect([opened, closed, appFetches]).toEqual([1, 1, 1]);

      void pre.intent;
      void pre.front;
      await settle();
      expect([opened, closed, appFetches]).toEqual([1, 1, 1]);

      // 3. Remount after detached read connects cleanly and closes on next teardown.
      document.body.append(pre);
      await settle();
      expect([opened, closed, appFetches]).toEqual([2, 1, 2]);
      pre.remove();
      await settle();
      expect([opened, closed, appFetches]).toEqual([2, 2, 2]);

      // 4. Transferring active owned Front via `session.client = session.front` must NOT close it.
      const handoff = document.createElement('vsil-session');
      handoff.url = 'http://test.invalid/';
      handoff.token = 'tok';
      document.body.append(handoff);
      await settle();
      expect([opened, closed]).toEqual([3, 2]);

      const active = handoff.front;
      handoff.client = active;
      await settle();
      expect([opened, closed]).toEqual([3, 2]);
      expect(handoff.front).toBe(active);

      // Disconnecting after handoff must never close the now-external Front.
      handoff.remove();
      await settle();
      expect([opened, closed]).toEqual([3, 2]);
      active.close();
      expect([opened, closed]).toEqual([3, 3]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('applies detached config.value updates on reconnect to the same session and keeps display, attribute, intent, and Start aligned for unlisted files', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
        { path: 'c.yaml', simulation: true },
      ],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    cfg.setAttribute('value', 'b.yaml');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, run);
    document.body.append(session);
    await settle();

    const sel = cfg.querySelector('select')!;
    expect(sel.value).toBe('b.yaml');
    expect(session.intent.getFile()).toBe('b.yaml');

    // User selects a.yaml.
    sel.value = 'a.yaml';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(session.intent.getFile()).toBe('a.yaml');

    // 1. Detached value update (`config.value = 'c.yaml'`) then reconnect to the SAME session must apply 'c.yaml'.
    cfg.remove();
    cfg.value = 'c.yaml';
    session.prepend(cfg);
    await settle();

    const selAfter = cfg.querySelector('select')!;
    expect(selAfter.value).toBe('c.yaml');
    expect(cfg.value).toBe('c.yaml');
    expect(cfg.getAttribute('value')).toBe('c.yaml');
    expect(session.intent.getFile()).toBe('c.yaml');

    // Adjacent path: detached `setAttribute('value', 'b.yaml')` also applies on reconnect to the same session.
    cfg.remove();
    cfg.setAttribute('value', 'b.yaml');
    session.prepend(cfg);
    await settle();
    expect(cfg.querySelector('select')!.value).toBe('b.yaml');
    expect(session.intent.getFile()).toBe('b.yaml');

    // Adjacent path: detached `config.value = 'b.yaml'` (matching teardown-restored authored value) after user chose 'a.yaml' applies 'b.yaml'.
    const selMid = cfg.querySelector('select')!;
    selMid.value = 'a.yaml';
    selMid.dispatchEvent(new Event('change', { bubbles: true }));
    expect(session.intent.getFile()).toBe('a.yaml');
    cfg.remove();
    cfg.value = 'b.yaml';
    session.prepend(cfg);
    await settle();
    expect(cfg.querySelector('select')!.value).toBe('b.yaml');
    expect(session.intent.getFile()).toBe('b.yaml');

    // Adjacent path: plain remove + re-append without changing value still preserves user selection 'a.yaml'.
    const selPlain = cfg.querySelector('select')!;
    selPlain.value = 'a.yaml';
    selPlain.dispatchEvent(new Event('change', { bubbles: true }));
    cfg.remove();
    session.prepend(cfg);
    await settle();
    expect(cfg.querySelector('select')!.value).toBe('a.yaml');
    expect(session.intent.getFile()).toBe('a.yaml');

    // 2. Unlisted `config.value = 'unknown.yaml'` while loaded must keep attribute, select, and intent aligned immediately.
    cfg.value = 'unknown.yaml';
    expect(cfg.querySelector('select')!.value).toBe('a.yaml');
    expect(cfg.getAttribute('value')).toBe('a.yaml');
    expect(cfg.value).toBe('a.yaml');
    expect(session.intent.getFile()).toBe('a.yaml');

    // 3. Unlisted `session.intent.setFile('unknown.yaml')` while loaded must reconcile intent so display and POST api/run agree.
    session.intent.setFile('unknown.yaml');
    expect(cfg.querySelector('select')!.value).toBe('a.yaml');
    expect(cfg.getAttribute('value')).toBe('a.yaml');
    expect(cfg.value).toBe('a.yaml');
    expect(session.intent.getFile()).toBe('a.yaml');
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'a.yaml' });

    // Next valid operation: valid selection 'c.yaml' still works cleanly.
    cfg.value = 'c.yaml';
    expect(cfg.querySelector('select')!.value).toBe('c.yaml');
    expect(cfg.getAttribute('value')).toBe('c.yaml');
    expect(session.intent.getFile()).toBe('c.yaml');
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'c.yaml' });
  });

  it('prevents mutual writeback oscillation across two pickers (equal, disjoint, partial overlap, reverse arrival, speed updates, and removal)', async () => {
    const real = await vi.importActual<typeof import('../index')>('../index');
    const example = (name: string) =>
      (buildProtocolExample(name) as { response: Record<string, unknown> }).response;
    const only = (...files: string[]) => {
      const list = example('configs');
      return {
        ...list,
        files: (list['files'] as { path: string }[]).filter((item) => files.includes(item.path)),
      };
    };
    const fileA = 'connect.yaml';
    const fileB = 'simulation.yaml';

    // 1. Equal & disjoint lists with real Front + FakeHttp + FakeWebSockets.
    for (const secondFile of [fileA, fileB]) {
      const http = new FakeHttp();
      const sockets = new FakeWebSockets();
      const front = real.createFront({
        baseUrl: 'http://test.invalid/',
        token: 'tok',
        http: http.transport,
        socket: sockets.factory,
        batchMs: 0,
      });
      try {
        const session = document.createElement('vsil-session');
        session.client = front;
        const first = document.createElement('vsil-config-select');
        const run = document.createElement('vsil-run-controls');
        session.append(first, run);
        document.body.append(session);
        await settle();
        http.expectOne('api/app').flush({ ...example('app'), initial_file: fileA });
        const ws = sockets.last();
        ws.open();
        ws.send({ ...helloMsg(), stream_seq: 1 });
        ws.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        await settle();
        http.expectOne('api/configs').flush(only(fileA));
        await settle();

        const second = document.createElement('vsil-config-select');
        const writes: string[] = [];
        const store = session.intent;
        const original = store.setFile;
        const guard = vi.spyOn(store, 'setFile').mockImplementation((file) => {
          if (file !== null) writes.push(file);
          if (writes.length > 12) return;
          original(file);
        });
        try {
          session.append(second);
          await settle();
          http.expectOne('api/configs').flush(only(secondFile));
          await settle();

          expect(first.isConnected && second.isConnected).toBe(true);
          expect(writes.length, JSON.stringify(writes)).toBeLessThanOrEqual(1);
          const count = writes.length;
          session.intent.update({ speed: 1 });
          expect(writes.length).toBe(count);

          // Display on both pickers and POST api/run agree on the authoritative file.
          expect(first.querySelector('select')!.value).toBe(secondFile);
          expect(second.querySelector('select')!.value).toBe(secondFile);
          expect(session.intent.getFile()).toBe(secondFile);
          run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
          const sent = http.expectOne('api/run').request.body as { file: string };
          expect(sent.file).toBe(secondFile);
        } finally {
          second.remove();
          guard.mockRestore();
        }
        session.remove();
        await settle();
      } finally {
        front.close();
      }
    }

    // 2. Reverse response order, partial overlap, and valid selection after removing one picker.
    const front = fakeFront();
    front.cells.status.patch({ file: 'a.yaml' });
    const req1 = deferred<ConfigList>();
    const req2 = deferred<ConfigList>();
    front.spies.configs.mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise);

    const session = document.createElement('vsil-session');
    session.client = front;
    const p1 = document.createElement('vsil-config-select');
    const p2 = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    session.append(p1, p2, run);
    document.body.append(session);
    await settle();

    // Newer request (p2) arrives BEFORE older request (p1): late older [a.yaml] must NOT overwrite [b.yaml, c.yaml].
    req2.resolve({
      files: [
        { path: 'b.yaml', simulation: true },
        { path: 'c.yaml', simulation: true },
      ],
      truncated: false,
    });
    await settle();
    expect(p1.querySelector('select')!.value).toBe('b.yaml');
    expect(p2.querySelector('select')!.value).toBe('b.yaml');
    expect(session.intent.getFile()).toBe('b.yaml');

    req1.resolve({
      files: [{ path: 'a.yaml', simulation: true }],
      truncated: false,
    });
    await settle();
    expect(p1.querySelector('select')!.value).toBe('b.yaml');
    expect(p2.querySelector('select')!.value).toBe('b.yaml');
    expect(session.intent.getFile()).toBe('b.yaml');

    // Partial overlap: add p3 with [c.yaml, d.yaml] while 'c.yaml' is selected -> keeps 'c.yaml' with 0 writes.
    const sel1 = p1.querySelector('select')!;
    sel1.value = 'c.yaml';
    sel1.dispatchEvent(new Event('change', { bubbles: true }));
    expect(session.intent.getFile()).toBe('c.yaml');

    front.spies.configs.mockResolvedValueOnce({
      files: [
        { path: 'c.yaml', simulation: true },
        { path: 'd.yaml', simulation: true },
      ],
      truncated: false,
    });
    const setFileSpy = vi.spyOn(session.intent, 'setFile');
    const p3 = document.createElement('vsil-config-select');
    session.append(p3);
    await settle();
    expect(setFileSpy).not.toHaveBeenCalled();
    expect(p1.querySelector('select')!.value).toBe('c.yaml');
    expect(p3.querySelector('select')!.value).toBe('c.yaml');
    setFileSpy.mockRestore();

    // Removing p2 & p3 leaves p1 able to pick 'd.yaml' and start it cleanly.
    p2.remove();
    p3.remove();
    await settle();
    const selAfter = p1.querySelector('select')!;
    selAfter.value = 'd.yaml';
    selAfter.dispatchEvent(new Event('change', { bubbles: true }));
    expect(session.intent.getFile()).toBe('d.yaml');
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'd.yaml' });
    session.remove();
    await settle();

    // 3. Shared pageIntent with two pickers bound to distinct Fronts: removing p2 reconciles pageIntent back to p1's list.
    const fA = fakeFront();
    fA.spies.configs.mockResolvedValue({
      files: [{ path: 'a.yaml', simulation: true }],
      truncated: false,
    });
    const fB = fakeFront();
    fB.spies.configs.mockResolvedValue({
      files: [{ path: 'b.yaml', simulation: true }],
      truncated: false,
    });
    const sharedP1 = document.createElement('vsil-config-select');
    sharedP1.client = fA;
    const sharedRun1 = document.createElement('vsil-run-controls');
    sharedRun1.client = fA;
    document.body.append(sharedP1, sharedRun1);
    await settle();
    expect(pageIntent.getFile()).toBe('a.yaml');

    const sharedP2 = document.createElement('vsil-config-select');
    sharedP2.client = fB;
    document.body.append(sharedP2);
    await settle();
    expect(pageIntent.getFile()).toBe('b.yaml');

    sharedP2.remove();
    expect(pageIntent.getFile()).toBe('a.yaml');
    expect(sharedP1.querySelector('select')!.value).toBe('a.yaml');
    sharedRun1.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(fA.spies.start).toHaveBeenLastCalledWith({}, { file: 'a.yaml' });
  });

  it('honors later setFile(A)/reset() over earlier pending value=B during loading, reverse order, and detached value=null / removeAttribute("value") vs detached no-op', async () => {
    const fileA = 'connect.yaml';
    const fileB = 'simulation.yaml';
    const bothConfigs: ConfigList = {
      files: [
        { path: fileA, simulation: true },
        { path: fileB, simulation: true },
      ],
      truncated: false,
    };

    const mountSession = async () => {
      const front = fakeFront();
      front.cells.status.patch({ file: fileA });
      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      const session = document.createElement('vsil-session');
      session.client = front;
      const config = document.createElement('vsil-config-select');
      const run = document.createElement('vsil-run-controls');
      session.append(config, run);
      document.body.append(session);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      const startFile = () => {
        run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
        return (front.spies.start.mock.lastCall?.[1] as { file?: string } | undefined)?.file;
      };
      return { front, session, config, run, startFile };
    };

    // 1. During list loading: value=B followed by reset() or setFile(A) -> A wins on arrival.
    for (const reset of [true, false]) {
      const { front, session, config, startFile } = await mountSession();
      const pending = deferred<ConfigList>();
      front.spies.configs.mockReturnValueOnce(pending.promise);
      config.remove();
      session.prepend(config);
      await settle();

      config.value = fileB;
      if (reset) session.intent.reset();
      else session.intent.setFile(fileA);
      expect(session.intent.getFile()).toBe(reset ? null : fileA);

      pending.resolve(bothConfigs);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(startFile()).toBe(fileA);
      session.remove();
      await settle();
    }

    // 2. Reverse order during list loading: reset() or setFile(A) followed by value=B (and unrelated speed update) -> B wins.
    for (const reset of [true, false]) {
      const { front, session, config, startFile } = await mountSession();
      const pending = deferred<ConfigList>();
      front.spies.configs.mockReturnValueOnce(pending.promise);
      config.remove();
      session.prepend(config);
      await settle();

      if (reset) session.intent.reset();
      else session.intent.setFile(fileA);
      config.value = fileB;
      session.intent.update({ speed: 2 });

      pending.resolve(bothConfigs);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileB);
      expect(startFile()).toBe(fileB);
      session.remove();
      await settle();
    }

    // 3. Detached value=B followed by reconnect + setFile(A) (same as current file A) -> A wins.
    {
      const { front, session, config, startFile } = await mountSession();
      const pending = deferred<ConfigList>();
      front.spies.configs.mockReturnValueOnce(pending.promise);
      config.remove();
      config.value = fileB;
      session.prepend(config);
      await settle();
      session.intent.setFile(fileA);

      pending.resolve(bothConfigs);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(startFile()).toBe(fileA);
      session.remove();
      await settle();
    }

    // 4. Detached no-op keeps B, while detached value=null and detached removeAttribute('value') revert to initial A.
    for (const mode of ['noop', 'value=null', 'removeAttribute'] as const) {
      const { front, session, config, startFile } = await mountSession();
      const sel = config.querySelector('select')!;
      sel.value = fileB;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(session.intent.getFile()).toBe(fileB);

      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.remove();
      if (mode === 'value=null') config.value = null;
      else if (mode === 'removeAttribute') config.removeAttribute('value');
      session.prepend(config);
      await settle();

      const expected = mode === 'noop' ? fileB : fileA;
      expect(config.querySelector('select')!.value).toBe(expected);
      expect(startFile()).toBe(expected);
      session.remove();
      await settle();
    }

    // 5. Same-turn before microtask draw(): later setFile/reset wins over earlier config.value = B or null, and reverse wins.
    for (const reset of [true, false]) {
      const { front, session, config, startFile } = await mountSession();
      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.remove();
      session.prepend(config);
      config.value = fileB;
      if (reset) session.intent.reset();
      else session.intent.setFile(fileA);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(startFile()).toBe(fileA);
      session.remove();
      await settle();
    }
    {
      const { front, session, config, startFile } = await mountSession();
      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.remove();
      config.value = fileB;
      session.prepend(config);
      session.intent.setFile(fileA);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(startFile()).toBe(fileA);
      session.remove();
      await settle();
    }
    {
      const { front, session, config, startFile } = await mountSession();
      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.remove();
      config.value = null;
      session.prepend(config);
      session.intent.setFile(fileB);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileB);
      expect(startFile()).toBe(fileB);
      session.remove();
      await settle();
    }
    {
      const { front, session, config, startFile } = await mountSession();
      front.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.remove();
      session.prepend(config);
      session.intent.setFile(fileA);
      config.value = fileB;
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileB);
      expect(startFile()).toBe(fileB);
      session.remove();
      await settle();
    }

    // 6. Synchronous intentStore.subscribe overwrite during config.value = B while configs() is pending does not rewind to B.
    for (const reset of [true, false]) {
      const { front, session, config, startFile } = await mountSession();
      const pending = deferred<ConfigList>();
      front.spies.configs.mockReturnValueOnce(pending.promise);
      config.remove();
      session.prepend(config);
      await settle();

      let overrode = false;
      const off = session.intent.subscribe(() => {
        if (!overrode && session.intent.getFile() === fileB) {
          overrode = true;
          if (reset) session.intent.reset();
          else session.intent.setFile(fileA);
        }
      });
      config.value = fileB;
      off();
      expect(overrode).toBe(true);

      pending.resolve(bothConfigs);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(startFile()).toBe(fileA);
      session.remove();
      await settle();
    }

    // 7. Same-turn rebind (cfg.client = front2, session.client = front3, and session1 -> session2 move):
    // later setFile(A) wins over earlier cfg.value = B / authored value / value = null, and reverse wins.
    {
      // 7A: cfg.client = front2; cfg.value = fileB; pageIntent.setFile(fileA);
      const { session, config } = await mountSession();
      const front2 = fakeFront();
      front2.cells.status.patch({ file: fileA });
      front2.spies.configs.mockResolvedValueOnce(bothConfigs);
      config.client = front2;
      config.value = fileB;
      pageIntent.setFile(fileA);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(pageIntent.getFile()).toBe(fileA);
      session.remove();
      pageIntent.reset();
      await settle();
    }
    {
      // 7B: session.client = front3; cfg.value = fileB; session.intent.setFile(fileA);
      const { session, config } = await mountSession();
      const front3 = fakeFront();
      front3.cells.status.patch({ file: fileA });
      front3.spies.configs.mockResolvedValueOnce(bothConfigs);
      session.client = front3;
      config.value = fileB;
      session.intent.setFile(fileA);
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileA);
      expect(session.intent.getFile()).toBe(fileA);

      // Reverse order on next rebind: setFile(A) then cfg.value = B -> B wins.
      const front4 = fakeFront();
      front4.cells.status.patch({ file: fileA });
      front4.spies.configs.mockResolvedValueOnce(bothConfigs);
      session.client = front4;
      session.intent.setFile(fileA);
      config.value = fileB;
      await settle();
      expect(config.querySelector('select')!.value).toBe(fileB);
      expect(session.intent.getFile()).toBe(fileB);
      session.remove();
      await settle();
    }
    {
      // 7C: cross-session move before microtask draw(): session1.append(cfg); cfg.value = B|null; session2.append(cfg); session2.intent.setFile(...)
      for (const mode of ['value=B', 'value=null'] as const) {
        const front1 = fakeFront();
        front1.spies.configs.mockResolvedValue(bothConfigs);
        const front2 = fakeFront();
        front2.cells.status.patch({ file: fileA });
        front2.spies.configs.mockResolvedValue(bothConfigs);
        const s1 = document.createElement('vsil-session');
        s1.client = front1;
        const s2 = document.createElement('vsil-session');
        s2.client = front2;
        document.body.append(s1, s2);
        await settle();

        const cfg = document.createElement('vsil-config-select');
        s1.append(cfg);
        cfg.value = mode === 'value=B' ? fileB : null;
        s2.append(cfg);
        const target = mode === 'value=B' ? fileA : fileB;
        s2.intent.setFile(target);
        await settle();

        expect(cfg.querySelector('select')!.value).toBe(target);
        expect(s2.intent.getFile()).toBe(target);
        s1.remove();
        s2.remove();
        await settle();
      }
    }
  });
});
