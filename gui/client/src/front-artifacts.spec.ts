import { normalizeSameOriginTimelinePath } from './front-artifacts';
import { ActionError } from './front-types';
import { type CloseWaitHook, withAbortSignal } from './front-wait';

describe('front-artifacts: normalizeSameOriginTimelinePath', () => {
  const baseUrl = 'http://127.0.0.1:8765/';

  it('normalizes valid relative and leading-slash timeline paths', () => {
    expect(normalizeSameOriginTimelinePath('api/timeline/run-1', baseUrl)).toBe(
      'api/timeline/run-1',
    );
    expect(normalizeSameOriginTimelinePath('/api/timeline/run-2?fmt=json', baseUrl)).toBe(
      'api/timeline/run-2?fmt=json',
    );
    expect(normalizeSameOriginTimelinePath('  api/timeline/run-3  ', baseUrl)).toBe(
      'api/timeline/run-3',
    );
  });

  it.each([
    '',
    '   ',
    '/',
    '//evil.example/api/timeline/1',
    '///evil.example/api/timeline/1',
    'https://evil.example/api/timeline/1',
    'http://127.0.0.1:8765/api/timeline/1',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '/ https://evil.example/api/timeline/1',
    '/http://evil.example/api/timeline/1',
    '\\\\evil.example\\share',
    'api/timeline/run-1\\..\\secret',
    'api/timeline/run-1\nX-Injected: 1',
    'api/timeline/run-1\r\n',
    'api/timeline/run-1\u0000',
    'api/timeline/run-1\u007f',
  ])('rejects cross-origin, scheme, control-char, or empty path %j', (raw) => {
    let caught: unknown;
    try {
      normalizeSameOriginTimelinePath(raw, baseUrl);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionError);
    expect(caught).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
  });

  it('rejects when baseUrl is not a valid URL', () => {
    expect(() => normalizeSameOriginTimelinePath('api/timeline/1', 'not-a-url')).toThrow(
      ActionError,
    );
  });
});

describe('front-wait: withAbortSignal with CloseWaitHook', () => {
  const makeHook = () => {
    let closed = false;
    const cancelers = new Set<() => void>();
    const hook: CloseWaitHook = {
      isClosed: () => closed,
      register: (cancel) => {
        cancelers.add(cancel);
        return () => cancelers.delete(cancel);
      },
      error: () => new ActionError('closed', 'closed while waiting', 'unknown'),
    };
    return {
      hook,
      cancelers,
      close: () => {
        closed = true;
        for (const cancel of [...cancelers]) cancel();
        cancelers.clear();
      },
    };
  };

  it('rejects immediately when CloseWaitHook is already closed and swallows late promise errors', async () => {
    const { hook, close } = makeHook();
    close();
    const lateReject = Promise.reject(new Error('late'));
    await expect(withAbortSignal(lateReject, undefined, hook)).rejects.toMatchObject({
      code: 'closed',
      outcome: 'unknown',
    });
  });

  it('cancels a pending promise when close() fires and unregisters on normal settlement', async () => {
    const first = makeHook();
    const neverSettled = new Promise<number>(() => undefined);
    const pending = withAbortSignal(neverSettled, undefined, first.hook);
    expect(first.cancelers.size).toBe(1);
    first.close();
    await expect(pending).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
    expect(first.cancelers.size).toBe(0);

    const second = makeHook();
    const resolved = await withAbortSignal(Promise.resolve(42), undefined, second.hook);
    expect(resolved).toBe(42);
    expect(second.cancelers.size).toBe(0);
  });
});
