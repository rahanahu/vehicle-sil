import { ActionError } from './front-types';
import { TOKEN_STORAGE_KEY, TokenPlace, parseServerUrl, takeToken } from './token';

function place(url: string, stored: Record<string, string> = {}) {
  const at = new URL(url);
  const replaced: string[] = [];
  const storage = new Map(Object.entries(stored));
  const value: TokenPlace = {
    location: at,
    history: {
      state: { kept: true },
      replaceState: (_data, _unused, next) => {
        replaced.push(next ?? '');
      },
    },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, item) => void storage.set(key, item),
    },
  };
  return { value, replaced, storage };
}

describe('takeToken', () => {
  it('takes the token from the URL, removes it from the URL and keeps it for a reload', () => {
    const p = place('http://127.0.0.1:8765/some/path?x=1#token=abc-_123');
    expect(takeToken(p.value)).toBe('abc-_123');
    expect(p.replaced).toEqual(['/some/path?x=1']);
    expect(p.storage.get(TOKEN_STORAGE_KEY)).toBe('abc-_123');
  });

  it('reads the kept token when the URL has none', () => {
    const p = place('http://127.0.0.1:8765/', { [TOKEN_STORAGE_KEY]: 'kept' });
    expect(takeToken(p.value)).toBe('kept');
    expect(p.replaced).toEqual([]);
  });

  it('is null when the page was not opened from the server URL', () => {
    expect(takeToken(place('http://127.0.0.1:8765/').value)).toBeNull();
  });

  it('removes a token it cannot read from the URL, and uses the kept one', () => {
    const p = place('http://127.0.0.1:8765/#token=%E0', { [TOKEN_STORAGE_KEY]: 'kept' });
    expect(takeToken(p.value)).toBe('kept');
    expect(p.replaced).toEqual(['/']);
  });

  it('works without a storage, and when the storage throws', () => {
    const p = place('http://127.0.0.1:8765/#token=t');
    expect(takeToken({ ...p.value, sessionStorage: null })).toBe('t');
    const throwing = {
      ...place('http://127.0.0.1:8765/#token=u').value,
      get sessionStorage(): never {
        throw new Error('the site data is blocked');
      },
    };
    expect(takeToken(throwing)).toBe('u');
  });
});

describe('parseServerUrl', () => {
  it('extracts and decodes #token= and strips the fragment from URL strings (including url.href)', () => {
    expect(parseServerUrl('http://127.0.0.1:8765/#token=abc-_123')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'abc-_123',
    });
    expect(parseServerUrl('http://127.0.0.1:8765/gui/?a=1#foo=bar&token=a%2Bb%20c&baz=2')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/gui/?a=1',
      token: 'a+b c',
    });
    const inputUrl = new URL('https://example.test/gui/#token=from%2Furl');
    expect(parseServerUrl(inputUrl.href)).toEqual({
      baseUrl: 'https://example.test/gui/',
      token: 'from/url',
    });
    // Does not mutate caller's URL instance
    expect(inputUrl.hash).toBe('#token=from%2Furl');
  });

  it('returns null token when #token= is absent, empty, or only other hash params exist', () => {
    expect(parseServerUrl('http://127.0.0.1:8765/')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: null,
    });
    expect(parseServerUrl('http://127.0.0.1:8765/#token=')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: null,
    });
    expect(parseServerUrl('http://127.0.0.1:8765/#token=&x=1')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: null,
    });
    expect(parseServerUrl('http://127.0.0.1:8765/#other=1&not_token=abc')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: null,
    });
    expect(parseServerUrl('http://127.0.0.1:8765/#')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: null,
    });
  });

  it('rejects non-string inputs (including URL and { href }), empty/invalid URLs, and malformed percent-encoding without leaking secrets', () => {
    const urlObj = new URL('http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-obj');
    const hrefObj = {
      href: 'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-href-obj',
    };
    const invalidInputs: { value: unknown; forbidden: string[] }[] = [
      { value: '', forbidden: [] },
      { value: null, forbidden: [] },
      { value: undefined, forbidden: [] },
      { value: 42, forbidden: [] },
      { value: {}, forbidden: [] },
      {
        value: urlObj,
        forbidden: ['secret-user', 'secret-pass', '#token', 'secret-url-obj'],
      },
      {
        value: hrefObj,
        forbidden: ['secret-user', 'secret-pass', '#token', 'secret-href-obj'],
      },
      {
        value: 'not-a-url#token=super-secret-value',
        forbidden: ['super-secret-value', '#token', '#'],
      },
      {
        value: 'http://secret-user:secret-pass@bad host/#token=super-secret-token',
        forbidden: ['secret-user', 'secret-pass', 'super-secret-token', '#token', '#'],
      },
      {
        value: 'http://secret-user:secret-pass@127.0.0.1:8765/#token=%E0%A4%A',
        forbidden: ['secret-user', 'secret-pass', '%E0'],
      },
      {
        value: 'localhost:8500',
        forbidden: ['localhost', '8500'],
      },
      {
        value: 'localhost:8765/#token=secret-opaque',
        forbidden: ['localhost', '8765', 'secret-opaque', '#token'],
      },
      {
        value: 'mailto:SECRET_USER@example.com#token=SECRET',
        forbidden: ['SECRET_USER', 'example.com', 'SECRET', '#token'],
      },
      {
        value: 'javascript:alert(1)#token=SECRET',
        forbidden: ['javascript', 'alert', 'SECRET', '#token'],
      },
      {
        value: 'file:///etc/passwd#token=SECRET',
        forbidden: ['file://', '/etc/passwd', 'SECRET', '#token'],
      },
      {
        value: 'ws://127.0.0.1:8765/#token=SECRET',
        forbidden: ['ws://', '8765', 'SECRET', '#token'],
      },
    ];

    for (const { value, forbidden } of invalidInputs) {
      let caught: unknown;
      try {
        parseServerUrl(value as unknown as string);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ActionError);
      expect(caught).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect((caught as { cause?: unknown }).cause).toBeUndefined();
      expect((caught as { base?: unknown }).base).toBeUndefined();
      const msg = (caught as ActionError).message;
      for (const secret of forbidden) {
        expect(msg).not.toContain(secret);
      }
    }
    expect(urlObj.hash).toBe('#token=secret-url-obj');

    if (false as boolean) {
      // @ts-expect-error parseServerUrl accepts string only, not URL instances
      parseServerUrl(urlObj);
      // @ts-expect-error parseServerUrl accepts string only, not { href } objects
      parseServerUrl(hrefObj);
    }
  });
});
