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
  it('extracts and decodes #token= and strips the fragment from string and URL inputs', () => {
    expect(parseServerUrl('http://127.0.0.1:8765/#token=abc-_123')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'abc-_123',
    });
    expect(parseServerUrl('http://127.0.0.1:8765/gui/?a=1#foo=bar&token=a%2Bb%20c&baz=2')).toEqual({
      baseUrl: 'http://127.0.0.1:8765/gui/?a=1',
      token: 'a+b c',
    });
    const inputUrl = new URL('https://example.test/gui/#token=from%2Furl');
    expect(parseServerUrl(inputUrl)).toEqual({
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

  it('rejects non-string/non-URL, invalid URLs, and malformed percent-encoding without leaking fragments', () => {
    for (const bad of ['', null, undefined, 42, {}]) {
      expect(() => parseServerUrl(bad as unknown as string)).toThrow(ActionError);
      expect(() => parseServerUrl(bad as unknown as string)).toThrow(
        expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }),
      );
    }

    let caughtInvalid: unknown;
    try {
      parseServerUrl('not-a-url#token=super-secret-value');
    } catch (error) {
      caughtInvalid = error;
    }
    expect(caughtInvalid).toBeInstanceOf(ActionError);
    expect(caughtInvalid).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((caughtInvalid as ActionError).message).not.toContain('super-secret-value');
    expect((caughtInvalid as ActionError).message).not.toContain('#token');

    let caughtMalformed: unknown;
    try {
      parseServerUrl('http://127.0.0.1:8765/#token=%E0%A4%A');
    } catch (error) {
      caughtMalformed = error;
    }
    expect(caughtMalformed).toBeInstanceOf(ActionError);
    expect(caughtMalformed).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((caughtMalformed as ActionError).message).not.toContain('%E0');
  });
});
