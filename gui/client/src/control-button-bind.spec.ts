// Node unit tests for internal `bindControllerButton` scoped tracker sharing and eager-Readable safety.
import { bindControllerButton } from './control-button-bind';
import { createFrontWithTransport } from './front';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import type { Readable } from './values';

class MiniTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    for (const listener of [...bucket]) listener(event);
  }
}

class MiniButton extends MiniTarget {
  disabled = false;
  readonly ownerDocument: MiniTarget & { readonly defaultView: MiniTarget };

  constructor(doc: MiniTarget & { readonly defaultView: MiniTarget }) {
    super();
    this.ownerDocument = doc;
  }

  getRootNode(): MiniTarget {
    return this.ownerDocument;
  }

  getAttribute(): string | null {
    return null;
  }
}

function makeFront() {
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  return createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:18765/',
    token: 'tok',
    batchMs: 0,
    http: http.transport,
    socket: sockets.factory,
  });
}

describe('bindControllerButton scoped tracker (node)', () => {
  it('performs 0 spurious notifications while binding N buttons even when state.subscribe emits eagerly on mount', () => {
    const front = makeFront();
    const win = new MiniTarget();
    const doc = Object.assign(new MiniTarget(), { defaultView: win });
    const registry = new Set<() => void>();

    let value = 0;
    let subscribeCalls = 0;
    let activeSubs = 0;
    const subscribers = new Set<(v: number) => void>();
    const eagerState: Readable<number> = {
      get: () => value,
      subscribe: (listener) => {
        subscribeCalls += 1;
        activeSubs += 1;
        subscribers.add(listener);
        // Simulate an eager observable that notifies synchronously on subscribe.
        listener(value);
        let closed = false;
        return () => {
          if (closed) return;
          closed = true;
          activeSubs -= 1;
          subscribers.delete(listener);
        };
      },
    };

    const buttons: MiniButton[] = [];
    const unbinds: (() => void)[] = [];
    let checks = 0;
    try {
      for (let i = 0; i < 64; i++) {
        const btn = new MiniButton(doc);
        buttons.push(btn);
        unbinds.push(
          bindControllerButton<number>({
            front,
            state: eagerState,
            button: btn as unknown as HTMLButtonElement,
            registry,
            isClosed: () => false,
            capture: () => value,
            isValid: () => {
              checks += 1;
              return true;
            },
            onCommit: () => undefined,
          }),
        );
        // Hold a gesture on each already-bound button before binding the next button.
        win.dispatch('keydown', {
          type: 'keydown',
          key: ' ',
          repeat: false,
          composedPath: () => [btn, doc, win],
          preventDefault: () => undefined,
        });
      }

      // Only the 64 capture checks (1 per button) should have run — 0 O(N^2) mount fan-out checks.
      expect(subscribeCalls).toBe(1);
      expect(activeSubs).toBe(1);
      expect(checks).toBe(64);

      // A single state emission checks each of the 64 held buttons once (linear O(N)).
      checks = 0;
      value += 1;
      for (const listener of [...subscribers]) listener(value);
      expect(checks).toBe(64);

      for (const unbind of unbinds) unbind();
      expect(activeSubs).toBe(0);
      expect(registry.size).toBe(0);
    } finally {
      for (const unbind of unbinds) unbind();
      front.close();
    }
  });
});
