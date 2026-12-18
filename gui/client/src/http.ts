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

/** @internal Pre-send failure metadata attached to an `HttpError` when a request fails provably before dispatch. */
export interface PreSendFailure {
  /** Authoritative error to unwrap (such as a closed/caller-guard `ActionError` or an `ActionError` thrown by `token()`). */
  readonly error?: unknown;
  /** Machine code when no authoritative `ActionError` was supplied (such as `'aborted'` or `'failed'`). */
  readonly code?: string;
  /** Original thrown cause (such as an error thrown by `token()` or `JSON.stringify()`). */
  readonly cause?: unknown;
}

/** @internal Per-request pre-dispatch guard and dispatch-commit callback. */
export interface RequestDispatchHooks {
  /**
   * Caller-owned validity check evaluated during pre-send preparation and immediately before dispatch.
   * Returning a non-nullish value (or throwing) refuses the request before handoff with zero sends.
   */
  readonly beforeDispatch?: () => unknown;
  /** One-shot callback invoked strictly after all pre-send checks pass, immediately before `fetch()` or custom transport. */
  readonly onDispatch?: () => void;
}

const preSendErrors = new WeakMap<HttpError, PreSendFailure>();
const requestHooks = new WeakMap<HttpRequest, RequestDispatchHooks>();

/** @internal Attaches pre-send refusal metadata to an `HttpError`. */
export function markPreSendError(error: HttpError, failure: PreSendFailure): HttpError {
  preSendErrors.set(error, failure);
  return error;
}

function cloneHttpError(source: HttpError): HttpError {
  const copy = new HttpError(source.status, source.statusText, source.problem, source.timedOut);
  if (copy.message !== source.message) copy.message = source.message;
  Object.defineProperty(copy, 'cause', { value: source, configurable: true, writable: true });
  return copy;
}

/** @internal Wraps an arbitrary pre-send refusal or thrown error into an `HttpError` carrying `PreSendFailure`. */
export function toPreSendHttpError(cause: unknown, code = 'failed'): HttpError {
  if (cause instanceof HttpError) {
    const existing = preSendErrors.get(cause);
    return markPreSendError(cloneHttpError(cause), existing ?? { code, cause });
  }
  const isAction = cause instanceof Error && cause.name === 'ActionError';
  const httpErr = new HttpError(0, errorMessage(cause), null);
  if (!isAction && cause !== undefined) {
    Object.defineProperty(httpErr, 'cause', { value: cause, configurable: true, writable: true });
  }
  return markPreSendError(httpErr, isAction ? { error: cause } : { code, cause });
}

/** @internal Returns pre-send failure metadata if `error` failed provably before handing the request to transport/`fetch`. */
export function preSendErrorOf(error: unknown): PreSendFailure | undefined {
  return error instanceof HttpError ? preSendErrors.get(error) : undefined;
}

/** @internal Attaches optional pre-dispatch guard and/or dispatch-commit callback to `request`. */
export function attachRequestHooks(request: HttpRequest, hooks: RequestDispatchHooks): HttpRequest {
  requestHooks.set(request, hooks);
  return request;
}

/** @internal Evaluates any registered `beforeDispatch` guard on `request` without consuming `onDispatch`. */
export function checkRequestBeforeDispatch(request: HttpRequest): HttpError | null {
  const hooks = requestHooks.get(request);
  if (!hooks?.beforeDispatch) return null;
  let refusal: unknown;
  try {
    refusal = hooks.beforeDispatch();
  } catch (error) {
    return toPreSendHttpError(error);
  }
  return refusal !== null && refusal !== undefined ? toPreSendHttpError(refusal) : null;
}

/** @internal Drops any registered hooks on `request` after a pre-send refusal. */
export function cancelRequestHooks(request: HttpRequest): void {
  requestHooks.delete(request);
}

/** @internal Consumes and invokes any registered dispatch-commit callback for `request`. */
export function commitRequestDispatch(request: HttpRequest): void {
  const hooks = requestHooks.get(request);
  if (!hooks) return;
  requestHooks.delete(request);
  hooks.onDispatch?.();
}

/** @internal Pre-send eligibility gate for `createFetchTransport`, checked before starting timers or calling `fetch`. */
export interface FetchPreSendGate {
  /** Checked before and after user preparation (`token()`, `JSON.stringify()`, signal setup), immediately before `fetch()`. */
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
    const preSendAbortedError = () =>
      markPreSendError(new HttpError(0, 'aborted', null), { code: 'aborted' });

    const preSendRefusal = (): HttpError | null => {
      if (gate && !gate.canSend()) return gate.refusalError();
      if (request.signal?.aborted) return preSendAbortedError();
      const callerRefusal = checkRequestBeforeDispatch(request);
      if (callerRefusal) return callerRefusal;
      // Re-check owner and signal in case beforeDispatch mutated or aborted them re-entrantly.
      if (gate && !gate.canSend()) return gate.refusalError();
      if (request.signal?.aborted) return preSendAbortedError();
      return null;
    };

    // Phase 1: run all user-reentrant preparation (token(), JSON.stringify(), signal registration,
    // and caller guards) before arming any timer or committing dispatch.
    const method = request.method;
    const path = request.path;
    const keepalive = request.keepalive;
    const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const initialRefusal = preSendRefusal();
    if (initialRefusal) {
      cancelRequestHooks(request);
      done({ ok: false, error: initialRefusal });
      return;
    }

    let current: string | null;
    try {
      current = token();
    } catch (error) {
      cancelRequestHooks(request);
      if (gate && !gate.canSend()) {
        done({ ok: false, error: gate.refusalError() });
        return;
      }
      done({ ok: false, error: toPreSendHttpError(error) });
      return;
    }

    const afterTokenRefusal = preSendRefusal();
    if (afterTokenRefusal) {
      cancelRequestHooks(request);
      done({ ok: false, error: afterTokenRefusal });
      return;
    }

    const headers: Record<string, string> = {};
    if (current) headers['Authorization'] = `Bearer ${current}`;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      if (options.origin) headers['Origin'] = options.origin;
    }

    let url: string;
    let serializedBody: string | undefined;
    try {
      url = new URL(path, options.baseUrl).href;
      if (method === 'POST') {
        serializedBody = JSON.stringify(request.body ?? {});
      }
    } catch (error) {
      cancelRequestHooks(request);
      if (gate && !gate.canSend()) {
        done({ ok: false, error: gate.refusalError() });
        return;
      }
      done({ ok: false, error: toPreSendHttpError(error) });
      return;
    }

    const afterBodyRefusal = preSendRefusal();
    if (afterBodyRefusal) {
      cancelRequestHooks(request);
      done({ ok: false, error: afterBodyRefusal });
      return;
    }

    let settled = false;
    let dispatched = false;
    const abort = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const detachSignal = () => {
      try {
        request.signal?.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    };
    const finish = (outcome: HttpOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      timer = undefined;
      detachSignal();
      done(outcome);
    };
    const fail = (error: unknown) =>
      finish({
        ok: false,
        error:
          timedOut && !callerAborted
            ? HttpError.noAnswer(method, path, timeoutMs)
            : !dispatched && gate && !gate.canSend()
              ? gate.refusalError()
              : callerAborted
                ? dispatched
                  ? new HttpError(0, 'aborted', null)
                  : preSendAbortedError()
                : new HttpError(0, errorMessage(error), null),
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
    try {
      request.signal?.addEventListener('abort', onAbort, { once: true });
    } catch (error) {
      cancelRequestHooks(request);
      detachSignal();
      if (!settled) {
        finish({
          ok: false,
          error: gate && !gate.canSend() ? gate.refusalError() : toPreSendHttpError(error),
        });
      }
      return;
    }
    if (settled) {
      cancelRequestHooks(request);
      detachSignal();
      return;
    }
    const finalRefusal = preSendRefusal();
    if (finalRefusal || settled) {
      cancelRequestHooks(request);
      if (!settled) {
        finish({ ok: false, error: finalRefusal! });
      } else {
        detachSignal();
      }
      return;
    }

    // Phase 2: commit dispatch, arm timer, and invoke fetch() with zero user code in between.
    dispatched = true;
    commitRequestDispatch(request);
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
      method,
      headers,
      redirect: 'error',
      signal: abort.signal,
    };
    if (keepalive !== undefined) init.keepalive = keepalive;
    if (serializedBody !== undefined) init.body = serializedBody;
    let fetchPromise: Promise<FetchResponseLike>;
    try {
      fetchPromise = send(url, init);
    } catch (error) {
      fail(error);
      return;
    }
    fetchPromise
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
        detachSignal();
      });
  };
}
