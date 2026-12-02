import { DOCUMENT } from '@angular/core';
import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { authInterceptor } from './auth-interceptor';
import { AUTH_CHANNEL_NAME, AuthToken } from './auth-token';

describe('AuthToken', () => {
  beforeEach(() => {
    sessionStorage.clear();
    history.replaceState(null, '', '/');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  function create(): AuthToken {
    TestBed.configureTestingModule({});
    return TestBed.inject(AuthToken);
  }

  it('takes the token from the URL, removes it from the URL and keeps it for a reload', () => {
    history.replaceState(null, '', '/some/path?x=1#token=abc-_123');
    const auth = create();
    expect(auth.token()).toBe('abc-_123');
    const location = TestBed.inject(DOCUMENT).location;
    expect(location.hash).toBe('');
    expect(location.pathname + location.search).toBe('/some/path?x=1');
    expect(sessionStorage.getItem('vehicle-sil-gui-token')).toBe('abc-_123');
  });

  it('reads the kept token after a reload', () => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'kept');
    expect(create().token()).toBe('kept');
  });

  it('has no token when the page was not opened from the server URL', () => {
    expect(create().token()).toBeNull();
  });

  it('replies to same-origin BroadcastChannel need-token requests with a valid nonce', async () => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'shared-secret');
    const auth = create();
    const peer = new BroadcastChannel(AUTH_CHANNEL_NAME);
    try {
      const reply = new Promise<unknown>((resolve) => {
        peer.addEventListener('message', (event) => resolve(event.data), { once: true });
      });
      peer.postMessage({ type: 'need-token', nonce: 'n-123' });
      expect(await reply).toEqual({ type: 'token', nonce: 'n-123', token: 'shared-secret' });

      // Invalid nonces, array payloads, and rejected tokens do not receive a reply
      const unexpected: unknown[] = [];
      peer.addEventListener('message', (event) => unexpected.push(event.data));
      peer.postMessage({ type: 'need-token', nonce: '' });
      peer.postMessage({ type: 'need-token', nonce: 'x'.repeat(129) });
      peer.postMessage(Object.assign([], { type: 'need-token', nonce: 'arr-nonce' }));
      auth.markRejected();
      peer.postMessage({ type: 'need-token', nonce: 'n-after-reject' });
      await new Promise((r) => setTimeout(r, 30));
      expect(unexpected).toEqual([]);
    } finally {
      peer.close();
    }
  });
});

describe('authInterceptor', () => {
  let http: HttpTestingController;
  let client: HttpClient;
  let auth: AuthToken;

  beforeEach(() => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    client = TestBed.inject(HttpClient);
    auth = TestBed.inject(AuthToken);
  });

  afterEach(() => {
    http.verify();
    sessionStorage.clear();
  });

  it('sends the token to the API only', () => {
    client.get('api/app').subscribe();
    client.get('favicon.svg').subscribe();
    expect(http.expectOne('api/app').request.headers.get('Authorization')).toBe('Bearer secret');
    expect(http.expectOne('favicon.svg').request.headers.has('Authorization')).toBe(false);
  });

  it('notes that the server refused the token', () => {
    client.get('api/app').subscribe({ error: () => undefined });
    expect(auth.rejected()).toBe(false);
    http.expectOne('api/app').flush({ message: 'no' }, { status: 401, statusText: 'Unauthorized' });
    expect(auth.rejected()).toBe(true);
  });
});
