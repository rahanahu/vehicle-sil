// REST artifact and metadata fetch helpers for Front (`timeline`, `dashboard`, `connections`, `scenarios`)
// and the same-origin path normalization security boundary. Internal module.
import type { GuiClient } from './client';
import { actionError, noFileError } from './front-actions';
import { entriesOf } from './front-outside';
import type { AbortSignalLike } from './front-types';
import { ActionError, type ConnectEntry, type Front } from './front-types';
import { type HttpTransport, preSendErrorOf } from './http';
import type { DashboardResponse, ScenarioFile } from './protocol';
import type { Readable } from './values';
import { isAbortSignalLike } from './variables';

export const TIMELINE_OPTION_FIELDS = new Set(['runId', 'url', 'signal']);
export const DASHBOARD_OPTION_FIELDS = new Set(['file']);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/;
const TIMELINE_SENTINEL_ORIGINS = ['http://vehicle-sil.invalid/', 'https://vehicle-sil.invalid/'];

export interface FrontArtifactDeps {
  readonly low: GuiClient;
  readonly http: HttpTransport;
  readonly baseUrl: string;
  readonly timeline_url: Readable<string | null>;
  readonly initialFile: () => string | null;
  readonly isClosed: () => boolean;
}

export function normalizeSameOriginTimelinePath(rawUrl: string, baseUrl: string): string {
  if (CONTROL_OR_BACKSLASH_RE.test(rawUrl)) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without control characters, backslashes, a URL scheme, or leading //',
      'refused',
    );
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || URL_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without a URL scheme or leading //',
      'refused',
    );
  }
  const path = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  if (
    path.length === 0 ||
    path !== path.trimStart() ||
    URL_SCHEME_RE.test(path) ||
    path.startsWith('/')
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without a URL scheme or leading //',
      'refused',
    );
  }
  for (const base of [...TIMELINE_SENTINEL_ORIGINS, baseUrl]) {
    let origin: string;
    let resolvedTrimmed: URL;
    let resolvedPath: URL;
    try {
      origin = new URL(base).origin;
      resolvedTrimmed = new URL(trimmed, base);
      resolvedPath = new URL(path, base);
    } catch {
      throw new ActionError(
        'invalid-argument',
        'options.url must be a non-empty relative path without a URL scheme or leading //',
        'refused',
      );
    }
    if (resolvedTrimmed.origin !== origin || resolvedPath.origin !== origin) {
      throw new ActionError(
        'invalid-argument',
        'options.url must be a non-empty relative path without a URL scheme or leading //',
        'refused',
      );
    }
  }
  return path;
}

export function fetchFrontTimeline(
  deps: FrontArtifactDeps,
  timelineOptions?: Parameters<Front['timeline']>[0],
): Promise<unknown> {
  if (deps.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before fetching the timeline', 'refused'),
    );
  }
  if (timelineOptions !== undefined) {
    if (
      typeof timelineOptions !== 'object' ||
      timelineOptions === null ||
      Array.isArray(timelineOptions)
    ) {
      return Promise.reject(
        new ActionError('invalid-argument', 'the options of timeline must be an object', 'refused'),
      );
    }
    const unknown = Object.keys(timelineOptions).filter((k) => !TIMELINE_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      return Promise.reject(
        new ActionError(
          'unknown-field',
          `the options of timeline have ${unknown.join(', ')}, which timeline does not know: the fields are ${[...TIMELINE_OPTION_FIELDS].join(', ')}`,
          'refused',
        ),
      );
    }
    if (timelineOptions.runId !== undefined && timelineOptions.url !== undefined) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          'options.runId and options.url cannot both be provided',
          'refused',
        ),
      );
    }
    if (timelineOptions.signal !== undefined && !isAbortSignalLike(timelineOptions.signal)) {
      return Promise.reject(
        new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused'),
      );
    }
  }

  let path: string;
  try {
    if (timelineOptions?.url !== undefined) {
      const rawUrl = timelineOptions.url;
      if (typeof rawUrl !== 'string') {
        throw new ActionError(
          'invalid-argument',
          'options.url must be a non-empty relative path without a URL scheme or leading //',
          'refused',
        );
      }
      path = normalizeSameOriginTimelinePath(rawUrl, deps.baseUrl);
    } else if (timelineOptions?.runId !== undefined) {
      const runId = timelineOptions.runId;
      if (typeof runId !== 'string' || runId.length === 0) {
        throw new ActionError(
          'invalid-argument',
          'options.runId must be a non-empty string',
          'refused',
        );
      }
      path = `api/timeline/${encodeURIComponent(runId)}`;
    } else {
      const currentUrl = deps.timeline_url.get();
      if (currentUrl === null) {
        throw new ActionError(
          'no-timeline',
          'no timeline is available yet for the current run',
          'refused',
        );
      }
      path = normalizeSameOriginTimelinePath(currentUrl, deps.baseUrl);
    }
  } catch (error) {
    return Promise.reject(actionError(error));
  }

  const signal: AbortSignalLike | undefined = timelineOptions?.signal;
  // Nothing has been sent yet: the server cannot have acted on it
  if (signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the timeline request was aborted', 'refused'),
    );
  }
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new ActionError('aborted', 'the timeline request was aborted', 'unknown'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      deps.http({ method: 'GET', path, ...(signal ? { signal } : {}) }, (outcome) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (!outcome.ok) {
          if (
            preSendErrorOf(outcome.error) === undefined &&
            outcome.error.status === 0 &&
            !outcome.error.timedOut &&
            signal?.aborted
          ) {
            reject(new ActionError('aborted', 'the timeline request was aborted', 'unknown'));
            return;
          }
          reject(actionError(outcome.error));
          return;
        }
        resolve(outcome.body);
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(actionError(error));
      }
    }
  });
}

export function fetchFrontDashboard(
  deps: FrontArtifactDeps,
  dashboardOptions?: Parameters<Front['dashboard']>[0],
): Promise<DashboardResponse> {
  if (deps.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before fetching the dashboard', 'refused'),
    );
  }
  if (dashboardOptions !== undefined) {
    if (
      typeof dashboardOptions !== 'object' ||
      dashboardOptions === null ||
      Array.isArray(dashboardOptions)
    ) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          'the options of dashboard must be an object',
          'refused',
        ),
      );
    }
    const unknown = Object.keys(dashboardOptions).filter((k) => !DASHBOARD_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      return Promise.reject(
        new ActionError(
          'unknown-field',
          `the options of dashboard have ${unknown.join(', ')}, which dashboard does not know: the fields are ${[...DASHBOARD_OPTION_FIELDS].join(', ')}`,
          'refused',
        ),
      );
    }
    if (
      dashboardOptions.file !== undefined &&
      (typeof dashboardOptions.file !== 'string' || dashboardOptions.file.length === 0)
    ) {
      return Promise.reject(
        new ActionError('invalid-argument', 'options.file must be a non-empty string', 'refused'),
      );
    }
  }
  const file = dashboardOptions?.file ?? deps.initialFile();
  if (file === null) {
    return Promise.reject(noFileError());
  }
  return deps.low.dashboard(file).catch((error: unknown) => {
    throw actionError(error);
  });
}

export function fetchFrontConnections(
  deps: FrontArtifactDeps,
  request: { network: string },
  listOptions: { file?: string; readonly signal?: AbortSignalLike | undefined } = {},
): Promise<ConnectEntry[]> {
  if (deps.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before listing connections', 'refused'),
    );
  }
  const file = listOptions.file ?? deps.initialFile();
  if (file === null) {
    return Promise.reject(noFileError());
  }
  const req = { file, network: request.network };
  return (
    listOptions.signal !== undefined
      ? deps.low.connections(req, { signal: listOptions.signal })
      : deps.low.connections(req)
  ).then(entriesOf, (error: unknown) => {
    throw actionError(error);
  });
}

export function fetchFrontScenarios(
  deps: FrontArtifactDeps,
  listOptions: { file?: string; readonly signal?: AbortSignalLike | undefined } = {},
): Promise<ScenarioFile[]> {
  if (deps.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before listing scenarios', 'refused'),
    );
  }
  const file = listOptions.file ?? deps.initialFile();
  if (file === null) {
    return Promise.reject(
      new ActionError(
        'no-file',
        'no configuration file was given and the server has none to start with: pass { file } (a path from front.configs())',
        'refused',
      ),
    );
  }
  return (
    listOptions.signal !== undefined
      ? deps.low.scenarios(file, { signal: listOptions.signal })
      : deps.low.scenarios(file)
  ).then(
    (list) => list.scenarios,
    (error: unknown) => {
      throw actionError(error);
    },
  );
}
