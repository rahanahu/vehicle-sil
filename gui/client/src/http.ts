import type { AbortSignalLike } from './abort-signal';
import { ServerProblem, readServerProblem } from './protocol';
import { parseProtocolJson } from './protocol/index';

/** One request to the GUI server. path is relative to the base (`api/run` and so on, with no leading /). */
export interface HttpRequest {
  method: 'GET' | 'POST';
  path: string;
  /** Body of a POST (sent as JSON). */
  body?: unknown;
  /** How long to wait for the answer (ms). Omitted: the transport's default (DEFAULT_TIMEOUT_MS for fetchTransport). */
  timeoutMs?: number | undefined;
  /** Forwarded to fetch() as `keepalive` so a request sent during `pagehide` can outlive the page. */
  keepalive?: boolean | undefined;
  /** Aborts an in-flight request when triggered. */
  signal?: AbortSignalLike | undefined;
}

/** Default time to wait for an answer (ms). A check (`api/check`) waits for the server's check limit plus this. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Outcome of a request: the answer's JSON on success, an HttpError on failure. */
export type HttpOutcome = { ok: true; body: unknown } | { ok: false; error: HttpError };

/**
 * Sends requests to the GUI server. Calls done exactly once, with the outcome. Adding the token (Authorization) and
 * Origin is the transport's job. The default is fetchTransport; it can be replaced with a framework's HTTP tool
 * (such as Angular's HttpClient).
 */
export type HttpTransport = (request: HttpRequest, done: (outcome: HttpOutcome) => void) => void;

/**
 * HTTP failure. Status 0 means the server did not answer (the request never arrived, or the wait timed out). problem
 * is the content of the server's error shape (`{"error": {...}}`). timedOut means the client gave up after the
 * timeout (the server may have received the request and still be working on it).
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly problem: ServerProblem | null,
    readonly timedOut = false,
  ) {
    super(
      problem ? problem.message : timedOut ? statusText : `HTTP ${status} ${statusText}`.trim(),
    );
    this.name = 'HttpError';
  }

  /** Machine-readable server error code (`this.problem?.code`), or undefined when no server problem is present. */
  get code(): string | undefined {
    return this.problem?.code;
  }

  /** Optional structured error detail (`this.problem?.detail`), or undefined when omitted or no server problem is present. */
  get detail(): unknown {
    return this.problem?.detail;
  }

  /** Error for a request given up after the timeout. */
  static noAnswer(method: string, path: string, timeoutMs: number): HttpError {
    return new HttpError(
      0,
      `no answer from ${method} ${path} within ${timeoutMs / 1000} s`,
      null,
      true,
    );
  }

  /**
   * Builds the error from the answer's body (parsed JSON). problem is null unless the body has the server's error
   * shape.
   */
  static from(status: number, statusText: string, body: unknown): HttpError {
    let problem: ServerProblem | null = null;
    if (typeof body === 'object' && body !== null && 'error' in body) {
      try {
        problem = readServerProblem(body.error, 'response.error');
      } catch {
        problem = null;
      }
    }
    return new HttpError(status, statusText, problem);
  }
}

/**
 * Gets the text to show a person for a failure: the server's message for a server error (in English, including how
 * to fix it), the status code for other HTTP failures.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Structural fetch response accepted by `fetchTransport()` without requiring `lib.dom.d.ts`. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  text?(): Promise<string>;
  json(): Promise<unknown>;
}

/** Structural fetch init options passed by `fetchTransport()` (compatible with standard DOM `RequestInit`). */
export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: 'error' | 'follow' | 'manual';
  keepalive?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  signal?: any;
}

/** Structural fetch function accepted by `fetchTransport()` (compatible with `globalThis.fetch`). */
export type FetchLike = (input: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/** Options of fetchTransport. */
export interface FetchTransportOptions {
  /** URL of the server (`http://127.0.0.1:<port>/`). Request paths are relative to it. */
  baseUrl: string;
  /** The token (what follows `#token=` in the URL the server printed), if required. A function is called for each request. */
  token?: string | null | (() => string | null) | undefined;
  /**
   * Origin to send with POST. Browsers add it themselves (a value given here is not used). Outside the browser (Node
   * and so on), pass the server's own origin (the origin of baseUrl).
   */
  origin?: string | undefined;
  /** The fetch to use (default globalThis.fetch). */
  fetch?: FetchLike | undefined;
  /** Default time to wait for an answer (ms; a request's timeoutMs takes precedence). */
  timeoutMs?: number | undefined;
}

const preSendErrors = new WeakMap<HttpError, unknown>();
const dispatchListeners = new WeakMap<HttpRequest, () => void>();

/** @internal Attaches an authoritative pre-send error (such as closed/refused or a `token()` `ActionError`) to an `HttpError`. */
export function markPreSendError(error: HttpError, cause: unknown): HttpError {
  preSendErrors.set(error, cause);
  return error;
}

/** @internal Returns the attached pre-send error if `error` failed before handing the request to transport/`fetch`. */
export function preSendErrorOf(error: unknown): unknown {
  return error instanceof HttpError ? preSendErrors.get(error) : undefined;
}

/** @internal Registers a one-shot callback invoked immediately before `fetch()` (or custom transport) receives `request`. */
export function onRequestDispatch(request: HttpRequest, listener: () => void): HttpRequest {
  dispatchListeners.set(request, listener);
  return request;
}

/** @internal Consumes and invokes any registered dispatch listener for `request`. */
export function notifyRequestDispatch(request: HttpRequest): void {
  const listener = dispatchListeners.get(request);
  if (!listener) return;
  dispatchListeners.delete(request);
  listener();
}

/** @internal Pre-send eligibility gate for `createFetchTransport`, checked before starting timers or calling `fetch`. */
export interface FetchPreSendGate {
  /** Checked before and after `token()` and signal listener setup, immediately before `fetch()`. */
  canSend(): boolean;
  /** Error reported via `done({ ok: false, error })` when `canSend()` fails before handoff. */
  refusalError(): HttpError;
}

/**
 * HttpTransport that sends with the standard fetch. Works in browsers and in Node 18 or later. Does not follow
 * redirects (so the token is never sent elsewhere). After the timeout, fails with an HttpError of status 0.
 */
export function fetchTransport(options: FetchTransportOptions): HttpTransport {
  return createFetchTransport(options);
}

/** @internal Default `fetchTransport` factory supporting an owner seal pre-send gate without widening `FetchTransportOptions`. */
export function createFetchTransport(
  options: FetchTransportOptions,
  gate?: FetchPreSendGate,
): HttpTransport {
  const send: FetchLike =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init as RequestInit));
  const rawToken = options.token;
  const token: () => string | null =
    typeof rawToken === 'function' ? rawToken : () => rawToken ?? null;
  return (request, done) => {
    if (gate && !gate.canSend()) {
      done({ ok: false, error: gate.refusalError() });
      return;
    }
    const headers: Record<string, string> = {};
    let current: string | null;
    try {
      current = token();
    } catch (error) {
      if (gate && !gate.canSend()) {
        done({ ok: false, error: gate.refusalError() });
        return;
      }
      const httpErr = new HttpError(0, errorMessage(error), null);
      if (error instanceof Error && error.name === 'ActionError') {
        markPreSendError(httpErr, error);
      }
      done({ ok: false, error: httpErr });
      return;
    }
    if (gate && !gate.canSend()) {
      done({ ok: false, error: gate.refusalError() });
      return;
    }
    if (current) headers['Authorization'] = `Bearer ${current}`;
    if (request.method === 'POST') {
      headers['Content-Type'] = 'application/json';
      if (options.origin) headers['Origin'] = options.origin;
    }
    const url = new URL(request.path, options.baseUrl).href;
    const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (request.signal?.aborted) {
      done({ ok: false, error: new HttpError(0, 'aborted', null) });
      return;
    }
    let settled = false;
    const abort = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const finish = (outcome: HttpOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      timer = undefined;
      try {
        request.signal?.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
      done(outcome);
    };
    const fail = (error: unknown) =>
      finish({
        ok: false,
        error:
          timedOut && !callerAborted
            ? HttpError.noAnswer(request.method, request.path, timeoutMs)
            : new HttpError(0, callerAborted ? 'aborted' : errorMessage(error), null),
      });
    const onAbort = () => {
      callerAborted = true;
      try {
        abort.abort();
      } catch {
        // Ignore signal listener errors; settle immediately regardless of fetch implementation.
      }
      fail(null);
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (gate && !gate.canSend()) {
      finish({ ok: false, error: gate.refusalError() });
      return;
    }
    if (settled || request.signal?.aborted) {
      if (!settled) {
        onAbort();
      } else {
        try {
          request.signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
      return;
    }
    notifyRequestDispatch(request);
    timer = setTimeout(() => {
      timedOut = true;
      try {
        abort.abort();
      } catch {
        // Ignore signal listener errors; settle immediately regardless of fetch implementation.
      }
      fail(null);
    }, timeoutMs);
    const init: FetchInitLike = {
      method: request.method,
      headers,
      redirect: 'error',
      signal: abort.signal,
    };
    if (request.keepalive !== undefined) init.keepalive = request.keepalive;
    if (request.method === 'POST') init.body = JSON.stringify(request.body ?? {});
    send(url, init)
      .then(async (response) => {
        // null if the body is not JSON (unless it has the error shape, the status code reports the failure)
        let body: unknown;
        if (typeof response.text === 'function') {
          try {
            const text = await response.text();
            body = text.length > 0 ? parseProtocolJson(text) : null;
          } catch {
            body = null;
          }
        } else {
          body = await response.json().catch(() => null);
        }
        clearTimeout(timer);
        if (callerAborted || timedOut) {
          fail(null);
          return;
        }
        finish(
          response.ok
            ? { ok: true, body }
            : { ok: false, error: HttpError.from(response.status, response.statusText, body) },
        );
      }, fail)
      .finally(() => {
        clearTimeout(timer);
        try {
          request.signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      });
  };
}
