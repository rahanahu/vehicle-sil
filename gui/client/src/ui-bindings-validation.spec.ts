import { createFrontWithTransport } from './front';
import { ActionError } from './index';
import { bindActionButton, bindNumberInput } from './ui';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';

function makeFakeTarget(): EventTarget {
  return {
    addEventListener() {
      throw new Error('should not register listeners');
    },
    removeEventListener() {
      throw new Error('should not remove listeners');
    },
    dispatchEvent() {
      return false;
    },
  };
}

describe('@vehicle-sil/gui-client/ui bindActionButton / bindNumberInput (Node validation)', () => {
  it('validates arguments, rejects unknown fields, and honors pre-aborted signals in Node', () => {
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8080',
      autoConnect: false,
      http: http.transport,
      socket: sockets.factory,
    });
    const fakeButton = makeFakeTarget() as unknown as HTMLButtonElement;
    const fakeInput = makeFakeTarget() as unknown as HTMLInputElement;

    try {
      expect(() =>
        bindActionButton(null as never, fakeButton, { onCommit: () => undefined }),
      ).toThrowError(ActionError);
      expect(() =>
        bindActionButton(front, null as never, { onCommit: () => undefined }),
      ).toThrowError(ActionError);
      expect(() =>
        bindActionButton(front, fakeButton, {
          onCommit: () => undefined,
          extra: true,
        } as never),
      ).toThrowError(/unknown-field|does not know/);
      expect(() =>
        bindActionButton(front, fakeButton, {
          scope: 'bad' as never,
          onCommit: () => undefined,
        }),
      ).toThrowError(ActionError);

      expect(() => bindNumberInput(null as never, 'Engine.x', { input: fakeInput })).toThrowError(
        ActionError,
      );
      expect(() => bindNumberInput(front, 'no-dot', { input: fakeInput })).toThrowError(
        ActionError,
      );
      expect(() =>
        bindNumberInput(front, 'Engine.x', { input: fakeInput, extra: 1 } as never),
      ).toThrowError(/does not know/);
      expect(() => bindNumberInput(front, 'Engine.x', { input: fakeInput, step: 0 })).toThrowError(
        ActionError,
      );

      // Pre-aborted signal returns no-op without touching DOM listeners.
      const pre = new AbortController();
      pre.abort();
      const unbindBtn = bindActionButton(front, fakeButton, {
        signal: pre.signal,
        onCommit: () => undefined,
      });
      const unbindNum = bindNumberInput(front, 'Engine.x', {
        input: fakeInput,
        signal: pre.signal,
      });
      expect(() => unbindBtn()).not.toThrow();
      expect(() => unbindNum()).not.toThrow();
    } finally {
      front.close();
    }
  });
});
