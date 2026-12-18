import { createFrontWithTransport } from '../front';
import { getLowClient } from '../front-low';
import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import { helloMsg } from '../testing/front-harness';
import { buildProtocolExample } from '../testing/protocol-fixtures';
import { ActionError } from '../index';
import type { LaunchDraft, SpeedPreference } from '../index';
import type { ConfigList, CreateFrontOptions, FrontStatus } from '../index';
import { fakeFront } from './fake-front';
import type { FakeFront } from './fake-front';
import './index';
import { setUiText } from './index';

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
});

describe('<vsil-session> ownership, lifecycle, and borrower invalidation', () => {
  it.each(['read', 'remount', 'transfer'] as const)(
    'handles front close notification during retirement: %s',
    async (mode) => {
      const session = document.createElement('vsil-session');
      document.body.append(session);
      const old = session.front as FakeFront;
      const borrowed = fakeFront();
      let readFront: typeof old | undefined;
      let draft: LaunchDraft | undefined;
      let speed: SpeedPreference | undefined;
      vi.spyOn(old, 'close').mockImplementation(() => {
        if (mode === 'remount') document.body.append(session);
        if (mode === 'transfer') session.client = borrowed;
        readFront = session.front as FakeFront;
        draft = session.draft;
        speed = session.speedPreference;
      });
      session.remove();
      await settle();
      expect(old.close).toHaveBeenCalledTimes(1);
      expect(readFront).not.toBe(old);
      if (mode === 'transfer') expect(readFront).toBe(borrowed);
      if (mode === 'read') expect(readFront!.close).toHaveBeenCalledTimes(1);
      if (mode === 'remount') expect(readFront).toBe(session.front);
      expect(draft!.get().disposed).toBe(mode !== 'remount');
      expect(speed!.get().disposed).toBe(mode !== 'remount');
      expect(borrowed.close).not.toHaveBeenCalled();
      if (mode === 'remount') {
        expect(session.front).not.toBe(old);
        session.remove();
        await settle();
      }
      expect(borrowed.subscriptions()).toBe(0);
    },
  );
  it.each([false, true])(
    'closes a front created during teardown (reinsert: %s)',
    async (reinsert) => {
      const borrowed = fakeFront();
      const session = document.createElement('vsil-session');
      session.client = borrowed;
      document.body.append(session);
      const old = session.draft;
      old.subscribe((state) => {
        if (!state.disposed) return;
        session.client = null;
        session.draft.get();
        session.speedPreference.get();
        void session.front;
        if (reinsert) document.body.append(session);
      });
      session.remove();
      await settle();
      const owned = created.fronts[0]!;
      expect(owned.close).toHaveBeenCalledTimes(reinsert ? 0 : 1);
      expect(borrowed.close).not.toHaveBeenCalled();
      if (!reinsert) {
        document.body.append(session);
        expect(session.front).not.toBe(owned);
      } else {
        expect(session.front).toBe(owned);
      }
      expect(session.draft.get().disposed).toBe(false);
      const remounted = session.front;
      session.remove();
      await settle();
      expect(remounted.close).toHaveBeenCalledTimes(1);
      expect(borrowed.close).not.toHaveBeenCalled();
    },
  );
  it.each(['draft', 'speed', 'switch', 'null'] as const)(
    'retires resources read during detached disposal: %s',
    async (mode) => {
      const a = fakeFront();
      const b = fakeFront();
      const session = document.createElement('vsil-session');
      session.client = a;
      document.body.append(session);
      const old = session.draft;
      let replacement = old;
      old.subscribe((state) => {
        if (!state.disposed) return;
        if (mode === 'switch') session.client = b;
        if (mode === 'speed') session.speedPreference.get();
        else replacement = session.draft;
      });
      session.remove();
      if (mode === 'null') session.client = null;
      else if (mode !== 'switch') session.client = b;
      await settle();
      if (mode === 'switch') expect(replacement).not.toBe(old);
      expect(replacement.get().disposed).toBe(true);
      expect(a.subscriptions()).toBe(0);
      expect(b.subscriptions()).toBe(0);
      expect(a.close).not.toHaveBeenCalled();
      expect(b.close).not.toHaveBeenCalled();
      document.body.append(session);
      const fresh = session.draft;
      expect(fresh).not.toBe(old);
      expect(fresh.get().disposed).toBe(false);
      session.remove();
      await settle();
      expect(a.subscriptions() + b.subscriptions()).toBe(0);
    },
  );

  it('preserves the replacement during a same-turn move and retires it on final removal', async () => {
    const a = fakeFront();
    const b = fakeFront();
    const session = document.createElement('vsil-session');
    session.client = a;
    document.body.append(session);
    const old = session.draft;
    session.remove();
    session.client = b;
    const replacement = session.draft;
    replacement.update({ start_paused: true });
    document.body.append(session);
    await settle();
    expect(old.get().disposed).toBe(true);
    expect(session.draft).toBe(replacement);
    expect(replacement.get().selection.start_paused).toBe(true);
    session.remove();
    await settle();
    expect(b.subscriptions()).toBe(0);
  });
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
    expect(session.draft.get().disposed).toBe(false);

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
          expect(getLowClient(owned).connection.state.get()).toBe('closed');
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
            expect(getLowClient(owned2).connection.state.get()).toBe('closed');
          }
        } finally {
          for (const fn of cleanups.splice(0)) fn();
          vi.unstubAllGlobals();
        }
      },
    );
  }

  it('preserves front3 status subscription on reentrant client swap inside draft disposal, and detaches external client on reentrant remove inside client=null', async () => {
    // 1. #switchActiveFront reentrancy: s.client = front2 -> owned draft dispose notification -> subscriber sets s.client = front3.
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

    session.draft.setConnect('ETH_EXT', 'eth0');
    let swappedToFront3 = false;
    const off = session.draft.subscribe((snap) => {
      if (!swappedToFront3 && snap.disposed) {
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

describe('LaunchDraft per-<vsil-session> isolation and explicit sharing', () => {
  it('isolates LaunchDraft per <vsil-session> instance (even on shared Front)', async () => {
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

    expect(sessionA.draft.get().file).toBe('a1.yaml');
    expect(sessionB.draft.get().file).toBe('b1.yaml');

    // Selecting a2.yaml in session A updates only session A and triggers scenario fetch for a2.yaml.
    const selA = cfgA.querySelector('select')!;
    selA.value = 'a2.yaml';
    selA.dispatchEvent(new Event('change'));
    await settle();

    expect(sessionA.draft.get().file).toBe('a2.yaml');
    expect(sessionB.draft.get().file).toBe('b1.yaml');
    expect(frontA.spies.scenarios).toHaveBeenLastCalledWith({
      file: 'a2.yaml',
      signal: expect.any(AbortSignal),
    });

    // Start in session A uses session A's draft file; start in session B uses session B's file.
    runA.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontA.spies.start).toHaveBeenLastCalledWith({}, { file: 'a2.yaml' });
    runB.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontB.spies.start).toHaveBeenLastCalledWith({}, { file: 'b1.yaml' });

    // Explicit file attribute on <vsil-run-controls> isolates it in a fixed-file LaunchDraft (0 extra configs fetches).
    const cfgCallsBefore = frontA.spies.configs.mock.calls.length;
    sessionA.draft.update({ variant: 'only-a2' });
    runA.file = 'override.yaml';
    await settle();
    expect(frontA.spies.configs).toHaveBeenCalledTimes(cfgCallsBefore);
    runA.querySelector<HTMLButtonElement>('button[data-action="start"]')!.click();
    expect(frontA.spies.start).toHaveBeenLastCalledWith({}, { file: 'override.yaml' });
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
    scope(front).append(el);
    await settle();

    const select = el.querySelector('select')!;
    expect(select.disabled).toBe(true);
    expect(select.options[0]!.textContent).toBe('(no configurations)');
    expect(el.dataset['configs']).toBe('none');
    expect(el.dataset['fileStatus']).toBe('empty');

    setUiText({ 'no-configs': '（構成なし）' });
    expect(select.options[0]!.textContent).toBe('（構成なし）');

    // Remount with simulation configs: exact option count (no extra placeholder <option>).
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
    el2.addEventListener('vsil-config-change', (ev) => events.push(ev.detail.file));
    scope(front2).append(el2);
    await settle();

    const select2 = el2.querySelector('select')!;
    expect(select2.disabled).toBe(false);
    expect([...select2.options].map((o) => o.value)).toEqual(['alpha.yaml', 'beta.yaml']);
    expect(select2.value).toBe('alpha.yaml');
    expect(scope(front2).draft.get().file).toBe('alpha.yaml');

    select2.value = 'beta.yaml';
    select2.dispatchEvent(new Event('change'));
    expect(scope(front2).draft.get().file).toBe('beta.yaml');
    expect(el2.value).toBe('beta.yaml');
    expect(events).toEqual(['beta.yaml']);
  });

  it('aborts a slow configs() response from an old Front on session.client swap and persists selector mode', async () => {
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

    const draft1 = session.draft;
    expect(signal1).toBeDefined();
    expect(signal1!.aborted).toBe(false);

    // Switch session to front2 while front1.configs() is still pending.
    session.client = front2;
    expect(draft1.get().disposed).toBe(true);
    expect(signal1!.aborted).toBe(true);
    expect(front1.subscriptions()).toBe(0);
    await settle();

    expect(session.draft.get().mode).toBe('selector');
    expect(cfg.querySelector('select')!.value).toBe('new-b.yaml');
    expect(session.draft.get().file).toBe('new-b.yaml');

    // Late resolution from old front1 must be completely ignored.
    slow1.resolve({
      files: [{ path: 'stale-a.yaml', simulation: true }],
      truncated: false,
    });
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('new-b.yaml');
    expect([...cfg.querySelector('select')!.options].map((o) => o.value)).toEqual(['new-b.yaml']);
    expect(session.draft.get().file).toBe('new-b.yaml');
  });

  it('does not leak front1 runtime-reflected config or run-option state into a new draft on session.client replacement', async () => {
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
    expect(session.draft.get().file).toBe('a.yaml');

    // Toggle start-paused checkbox on front1 (no authored attribute).
    const cbPaused1 = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cbPaused1.checked = true;
    cbPaused1.dispatchEvent(new Event('change'));
    expect(session.draft.get().selection.start_paused).toBe(true);
    expect(run.startPaused).toBe(true);

    // Switch session.client to front2: front1 runtime state must NOT contaminate front2's fresh draft.
    session.client = front2;
    await settle();

    expect(cfg.querySelector('select')!.value).toBe('b.yaml');
    expect(cfg.value).toBe('b.yaml');
    expect(session.draft.get().file).toBe('b.yaml');
    expect(session.draft.get().selection.start_paused).toBe(false);
    const cbPaused2 = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    expect(cbPaused2.checked).toBe(false);
    expect(run.startPaused).toBe(false);

    // Switch to frontEmpty (files: []): cfg.value clears to '' and Start is refused.
    session.client = frontEmpty;
    await settle();
    expect(cfg.value).toBe('');
    expect(cfg.querySelector('select')!.disabled).toBe(true);
    expect(session.draft.get().file).toBeNull();
    expect(session.draft.get().fileStatus).toBe('empty');

    // Authored value / start-paused attributes still apply to a fresh session draft.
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
    expect(sessionAuthored.draft.get().file).toBe('b.yaml');
    expect(sessionAuthored.draft.get().selection.start_paused).toBe(true);

    // User unchecks authored start-paused on front3, then rebind via label change preserves uncheck.
    const cb3 = runAuthored.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cb3.checked = false;
    cb3.dispatchEvent(new Event('change'));
    expect(sessionAuthored.draft.get().selection.start_paused).toBe(false);
    runAuthored.labelStart = 'Go';
    await settle();
    expect(sessionAuthored.draft.get().selection.start_paused).toBe(false);
    expect(
      runAuthored.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked,
    ).toBe(false);
  });

  it('prevents same-turn client+option mutation on old front and syncs removeAttribute after runtime removal', async () => {
    // 1. Same-turn `run.client = explicitFront; run.startPaused = true;` must NOT contaminate session.draft.
    const front1 = fakeFront();
    const explicitFront = fakeFront();
    const session = document.createElement('vsil-session');
    session.client = front1;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    run.draft = scope(explicitFront).draft;
    run.client = explicitFront;
    run.startPaused = true;
    expect(session.draft.get().selection.start_paused).toBe(false);
    await settle();
    expect(session.draft.get().selection.start_paused).toBe(false);
    expect(scope(explicitFront).draft.get().selection.start_paused).toBe(true);
    expect(run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked).toBe(
      true,
    );

    // 2. Calling removeAttribute after runtime reflection already removed the attribute clears authored defaults.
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

    const cbA = runB.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    cbA.checked = false;
    cbA.dispatchEvent(new Event('change'));
    expect(runB.hasAttribute('start-paused')).toBe(false);
    runB.removeAttribute('start-paused');

    sessionB.client = frontEmpty;
    await settle();
    expect(cfgB.hasAttribute('value')).toBe(false);
    cfgB.removeAttribute('value');

    sessionB.client = frontB;
    await settle();
    expect(sessionB.draft.get().selection.start_paused).toBe(false);
    expect(runB.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!.checked).toBe(
      false,
    );
    expect(sessionB.draft.get().file).toBe('b.yaml');
    expect(cfgB.value).toBe('b.yaml');
  });

  it('refuses Start with 0 POST /api/run and sets selectedIndex = -1 after reset, clearFile, value=null, or unlisted file (never falls back to status.file)', async () => {
    for (const mode of ['reset', 'clearFile', 'value=null', 'unlisted'] as const) {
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
      expect(sel.options).toHaveLength(2);
      expect(sel.value).toBe('connect.yaml');

      sel.value = 'simulation.yaml';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(sel.value).toBe('simulation.yaml');
      await session.speedPreference.set(2);

      if (mode === 'reset') session.draft.reset();
      else if (mode === 'clearFile') session.draft.clearFile();
      else if (mode === 'value=null') cfg.value = null;
      else cfg.value = 'unknown.yaml';
      await settle();

      // Zero silent fallback: file is null, select has selectedIndex === -1 (still 2 options), Start is refused!
      expect(session.draft.get().file).toBeNull();
      expect(sel.options).toHaveLength(2);
      expect(sel.selectedIndex).toBe(-1);
      expect(cfg.value).toBe('');
      // Preferred speed survives draft reset/clear!
      expect(session.speedPreference.get().preferred).toBe(2);

      const startBtn = run.querySelector<HTMLButtonElement>('[data-action=start]')!;
      expect(startBtn.getAttribute('aria-disabled')).toBe('true');
      expect(startBtn.dataset['reason']).toBe(
        mode === 'unlisted' ? 'file-not-listed' : 'file-cleared',
      );
      startBtn.click();
      expect(front.spies.start).not.toHaveBeenCalled();

      // Next valid operation: selecting 'simulation.yaml' (or resetToDefault()) re-enables Start.
      if (mode === 'reset') {
        expect(session.draft.resetToDefault()).toBe(true);
        expect(sel.value).toBe('connect.yaml');
        startBtn.click();
        expect(front.spies.start).toHaveBeenLastCalledWith({ speed: 2 }, { file: 'connect.yaml' });
      } else {
        sel.value = 'simulation.yaml';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        startBtn.click();
        expect(front.spies.start).toHaveBeenLastCalledWith(
          { speed: 2 },
          { file: 'simulation.yaml' },
        );
      }

      session.remove();
      await settle();
    }
  });

  it('refuses Start on empty or failed configs(), and recovers cleanly after reloadConfigs() succeeds', async () => {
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
    expect(session.draft.get().file).toBe('simulation.yaml');

    // Fetch failure refuses Start (0 POST /api/run) and preserves selection intent for recovery.
    front.spies.configs.mockRejectedValueOnce(new Error('503 temporary'));
    await session.draft.reloadConfigs().catch(() => undefined);
    expect(session.draft.get().fileStatus).toBe('error');
    expect(session.draft.get().file).toBeNull();
    const startBtn = run.querySelector<HTMLButtonElement>('[data-action=start]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('configs-error');
    startBtn.click();
    expect(front.spies.start).not.toHaveBeenCalled();

    // Empty config list disables select and refuses Start (NEVER falls back to status.file!).
    front.spies.configs.mockResolvedValueOnce({ files: [], truncated: false });
    front.cells.status.patch({ link: 'offline' });
    front.cells.status.patch({ link: 'online' });
    await settle();
    expect(cfg.querySelector('select')!.disabled).toBe(true);
    expect(session.draft.get().fileStatus).toBe('empty');
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('no-configs');
    startBtn.click();
    expect(front.spies.start).not.toHaveBeenCalled();

    // Explicit file attribute on run-controls isolates into a fixed-file draft (starts without configs).
    run.file = 'override.yaml';
    await settle();
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'override.yaml' });
    run.file = null;
    await settle();

    // Next valid operation: reloadConfigs() returning simulation.yaml confirms previous explicit selection cleanly.
    front.spies.configs.mockResolvedValueOnce({
      files: [{ path: 'simulation.yaml', simulation: true }],
      truncated: false,
    });
    await session.draft.reloadConfigs();
    expect(cfg.querySelector('select')!.disabled).toBe(false);
    expect(session.draft.get().file).toBe('simulation.yaml');
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'simulation.yaml' });
  });

  it('does not open WebSocket or GET api/app when reading front/draft detached, connects on mount/remount, and keeps active instance open on session.client = session.front', async () => {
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
      pre.draft.setFile('simulation.yaml');
      await settle();
      expect([opened, closed, appFetches]).toEqual([0, 0, 0]);

      document.body.append(pre);
      await settle();
      expect([opened, closed, appFetches]).toEqual([1, 0, 1]);
      expect(pre.draft.get().file).toBe('simulation.yaml');

      // 2. Teardown closes owned Front; reading draft/front while detached opens 0 WebSockets / 0 fetches.
      pre.remove();
      await settle();
      expect([opened, closed, appFetches]).toEqual([1, 1, 1]);

      void pre.draft;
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

  it('applies detached config.value updates on reconnect and keeps two pickers on one draft synchronized with 0 oscillation', async () => {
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
    const cfg1 = document.createElement('vsil-config-select');
    cfg1.setAttribute('value', 'b.yaml');
    const cfg2 = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg1, cfg2, run);
    document.body.append(session);
    await settle();

    // Only 1 GET /api/configs issued by LaunchDraft for both pickers.
    expect(front.spies.configs).toHaveBeenCalledTimes(1);
    expect(cfg1.querySelector('select')!.value).toBe('b.yaml');
    expect(cfg2.querySelector('select')!.value).toBe('b.yaml');
    expect(session.draft.get().file).toBe('b.yaml');

    // Selecting on cfg1 updates cfg2 with zero writeback oscillation.
    const selections: string[] = [];
    const stop = session.draft.subscribe(
      ({ file }) => {
        if (file !== null && selections.at(-1) !== file) selections.push(file);
      },
      { immediate: false },
    );
    const revision = session.draft.get().revision;
    const sel1 = cfg1.querySelector('select')!;
    sel1.value = 'a.yaml';
    sel1.dispatchEvent(new Event('change', { bubbles: true }));
    expect(selections).toEqual(['a.yaml']);
    expect(session.draft.get().revision).toBe(revision + 1);
    expect(cfg2.querySelector('select')!.value).toBe('a.yaml');
    stop();

    // Detached value update then reconnect to the same session applies 'c.yaml'.
    cfg1.remove();
    cfg1.value = 'c.yaml';
    session.prepend(cfg1);
    await settle();
    expect(cfg1.querySelector('select')!.value).toBe('c.yaml');
    expect(cfg2.querySelector('select')!.value).toBe('c.yaml');
    expect(session.draft.get().file).toBe('c.yaml');

    // Plain detach + reattach without changing value preserves 'c.yaml'.
    cfg1.remove();
    session.prepend(cfg1);
    await settle();
    expect(cfg1.querySelector('select')!.value).toBe('c.yaml');
    expect(session.draft.get().file).toBe('c.yaml');

    // Same-turn before microtask draw(): later draft.setFile('a.yaml') supersedes earlier pending cfg1.value = 'b.yaml'.
    cfg1.remove();
    session.prepend(cfg1);
    cfg1.value = 'b.yaml';
    session.draft.setFile('a.yaml');
    await settle();
    expect(cfg1.querySelector('select')!.value).toBe('a.yaml');
    expect(session.draft.get().file).toBe('a.yaml');

    // Explicit .draft sharing across two sessions on a real Front with FakeHttp + FakeWebSockets.
    const real = await vi.importActual<typeof import('../index')>('../index');
    const example = (name: string) =>
      (buildProtocolExample(name) as { response: Record<string, unknown> }).response;
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const realFront = createFrontWithTransport({
      baseUrl: 'http://test.invalid/',
      token: 'tok',
      http: http.transport,
      socket: sockets.factory,
      batchMs: 0,
    });
    const sharedDraft = realFront.createLaunchDraft({
      mode: 'selector',
      initialFilePolicy: 'default',
    });
    try {
      const s1 = document.createElement('vsil-session');
      s1.client = realFront;
      s1.draft = sharedDraft;
      const p1 = document.createElement('vsil-config-select');
      s1.append(p1);

      const s2 = document.createElement('vsil-session');
      s2.client = realFront;
      s2.draft = sharedDraft;
      const p2 = document.createElement('vsil-config-select');
      const r2 = document.createElement('vsil-run-controls');
      s2.append(p2, r2);

      document.body.append(s1, s2);
      await settle();
      http.expectOne('api/app').flush({ ...example('app'), initial_file: 'connect.yaml' });
      const ws = sockets.last();
      ws.open();
      ws.send({ ...helloMsg(), stream_seq: 1 });
      ws.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await settle();
      http.expectOne('api/configs').flush(example('configs'));
      await settle();

      expect(p1.querySelector('select')!.value).toBe('connect.yaml');
      expect(p2.querySelector('select')!.value).toBe('connect.yaml');

      p1.querySelector('select')!.value = 'simulation.yaml';
      p1.querySelector('select')!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(p2.querySelector('select')!.value).toBe('simulation.yaml');
      r2.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      expect((http.expectOne('api/run').request.body as { file: string }).file).toBe(
        'simulation.yaml',
      );

      // Disconnecting s1 must NOT dispose injected sharedDraft.
      s1.remove();
      await settle();
      expect(sharedDraft.get().disposed).toBe(false);
      s2.remove();
      await settle();
      expect(sharedDraft.get().disposed).toBe(false);
    } finally {
      sharedDraft.dispose();
      realFront.close();
    }
  });

  it('keeps fixed-file launch speed aligned on re-entrant speedPreference replacement (draft and dispose notifications)', async () => {
    for (const reentry of ['draft', 'dispose'] as const) {
      const front = fakeFront();
      const session = document.createElement('vsil-session');
      session.client = front;
      session.file = 'a.yaml';
      const run = document.createElement('vsil-run-controls');
      run.file = 'b.yaml';
      const time = document.createElement('vsil-time-controls');
      time.speeds = '0.5 1 2 5';
      session.append(run, time);
      document.body.append(session);
      await settle();

      const oldPref = session.speedPreference;
      const two = front.createSpeedPreference({ initialPreferred: 2 });
      const five = front.createSpeedPreference({ initialPreferred: 5 });
      const off =
        reentry === 'dispose'
          ? oldPref.subscribe((v) => {
              if (v.disposed) session.speedPreference = five;
            })
          : session.draft.subscribe((v) => {
              if (v.startRequest?.intent.speed === 2 && session.speedPreference === two) {
                session.speedPreference = five;
              }
            });
      try {
        session.speedPreference = two;
        await settle();
        const select = time.querySelector('select')!;
        expect(session.speedPreference).toBe(five);
        expect(select.value).toBe('5');
        run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
        await settle();
        select.value = '0.5';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
        await settle();
        expect(front.spies.setSpeed).not.toHaveBeenCalled();
        expect(front.spies.start.mock.calls).toEqual([
          [{ speed: 5 }, { file: 'b.yaml' }],
          [{ speed: 0.5 }, { file: 'b.yaml' }],
        ]);
      } finally {
        off();
        session.remove();
        await settle();
        two.dispose();
        five.dispose();
      }
    }
  });

  it('preserves external .draft ownership and refuses Start when session.client mismatches .draft front, recovering once cleared or replaced', async () => {
    const frontX = fakeFront();
    const frontY = fakeFront();
    frontX.cells.status.patch({ link: 'online', run: 'none', file: 'a.yaml' });
    frontY.cells.status.patch({ link: 'online', run: 'none', file: 'b.yaml' });

    const externalDraft = frontX.createLaunchDraft({ mode: 'fixed', file: 'a.yaml' });
    const session = document.createElement('vsil-session');
    session.client = frontX;
    session.draft = externalDraft;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    // Switch session.client to frontY while externalDraft belongs to frontX.
    session.client = frontY;
    await settle();
    expect(session.front).toBe(frontY);
    expect(session.draft).toBe(externalDraft);
    expect(externalDraft.get().disposed).toBe(false);

    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('client-mismatch');
    startBtn.click();
    await settle();
    expect(frontX.spies.start).not.toHaveBeenCalled();
    expect(frontY.spies.start).not.toHaveBeenCalled();

    // Clearing .draft restores owned draft on frontY and sends 1 clean start to frontY.
    session.draft = null;
    await settle();
    expect(externalDraft.get().disposed).toBe(false);
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(frontX.spies.start).not.toHaveBeenCalled();
    expect(frontY.spies.start).toHaveBeenCalledTimes(1);
    expect(frontY.spies.start).toHaveBeenLastCalledWith({}, { file: 'b.yaml' });

    externalDraft.dispose();
  });

  it('preserves same-turn session.draft.setFile(A) over pre-mount config.value=B even before first draft access', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    cfg.value = 'b.yaml';
    session.append(cfg, run);
    document.body.append(session);
    // Same-turn explicit file selection after mount without prior session.draft access.
    session.draft.setFile('a.yaml');
    await settle();

    expect(session.draft.get().file).toBe('a.yaml');
    expect(cfg.querySelector('select')!.value).toBe('a.yaml');
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'a.yaml' });
  });
});

it('keeps a fixed file draft through a synchronous child move and retires it after removal', async () => {
  const front = fakeFront();
  const host = scope(front);
  const run = document.createElement('vsil-run-controls');
  run.file = 'fixed.yaml';
  host.append(run);
  await settle();
  const box = run.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  box.click();
  expect(box.checked).toBe(true);
  host.append(run);
  await settle();
  expect(run.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked).toBe(true);
  run.remove();
  await settle();
  host.append(run);
  await settle();
  expect(run.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked).toBe(false);
  host.remove();
  await settle();
  expect(front.subscriptions()).toBe(0);
});

it('keeps the remounted session alive when draft disposal reconnects it', async () => {
  const host = document.createElement('vsil-session');
  document.body.append(host);
  const front = host.front;
  const speed = host.speedPreference;
  const old = host.draft;
  old.subscribe((s) => {
    if (s.disposed) document.body.append(host);
  });
  host.remove();
  await settle();
  expect(host.isConnected).toBe(true);
  expect(host.front).toBe(front);
  expect(host.speedPreference).toBe(speed);
  expect(speed.get().disposed).toBe(false);
  expect(host.draft).not.toBe(old);
  host.remove();
  await settle();
  expect(speed.get().disposed).toBe(true);
});

for (const resource of ['draft', 'speedPreference'] as const) {
  it(`retires old fixed files before a synchronous DOM move from ${resource} disposal`, async () => {
    const a = fakeFront(),
      b = fakeFront();
    const host = scope(a);
    const run = document.createElement('vsil-run-controls');
    run.file = 'fixed.yaml';
    host.append(run);
    await settle();
    run.querySelector<HTMLInputElement>('[data-option=start-paused]')!.click();
    host[resource].subscribe((s) => {
      if (s.disposed) document.body.append(host);
    });
    host.client = b;
    await settle();
    expect(a.subscriptions()).toBe(0);
    for (const intent of [null, {}]) {
      run.intent = intent;
      run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      await settle();
    }
    expect(a.spies.start).not.toHaveBeenCalled();
    expect(b.spies.start.mock.calls).toEqual([
      [{}, { file: 'fixed.yaml' }],
      [{}, { file: 'fixed.yaml' }],
    ]);
    host.remove();
    await settle();
    expect(b.subscriptions()).toBe(0);
  });
}

it('reading a detached session during disposal does not subscribe again', async () => {
  const front = fakeFront();
  const host = scope(front);
  const draft = host.draft,
    speed = host.speedPreference;
  const reads: unknown[] = [];
  draft.subscribe((s) => {
    if (s.disposed) reads.push(host.draft);
  });
  speed.subscribe((s) => {
    if (s.disposed) reads.push(host.speedPreference);
  });
  host.remove();
  await settle();
  expect(reads).toEqual([draft, speed]);
  expect(front.subscriptions()).toBe(0);
  document.body.append(host);
  expect(host.draft).not.toBe(draft);
  host.remove();
  await settle();
  expect(front.subscriptions()).toBe(0);
});

it('honors detached edits on moves and releases first-time reads during teardown', async () => {
  const front = fakeFront();
  const host = scope(front);
  host.file = 'a.yaml';
  host.draft.update({ variant: 'old' });
  host.remove();
  host.file = 'b.yaml';
  host.draft.update({ variant: 'new' });
  document.body.append(host);
  await settle();
  expect(host.draft.get().startRequest).toMatchObject({
    file: 'b.yaml',
    intent: { variant: 'new' },
  });
  host.remove();
  await settle();
  const another = scope(front);
  another.speedPreference.subscribe((s) => {
    if (s.disposed) void another.draft.get();
  });
  another.remove();
  await settle();
  expect(front.subscriptions()).toBe(0);
});
