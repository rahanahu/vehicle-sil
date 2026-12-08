// Zero-dependency Vite development proxy helper (`@vehicle-sil/gui-client/vite`).
// Returns a plain Vite `server.proxy` map forwarding all vehicle-sil GUI HTTP and WebSocket routes.

/** Default backend target when no target URL is supplied to `vehicleSilViteProxy()`. */
export const DEFAULT_VEHICLE_SIL_GUI_TARGET = 'http://127.0.0.1:8765';

/** Route prefixes proxied to `vehicle-sil-gui`. */
export const VEHICLE_SIL_PROXY_PATHS = [
  '/api',
  '/ws',
  '/vsil',
  '/timeline',
  '/panels',
  '/can-exports',
] as const;

export type VehicleSilProxyPath = (typeof VEHICLE_SIL_PROXY_PATHS)[number];

/** One entry in the Vite `server.proxy` configuration map. */
export interface VehicleSilViteProxyEntry {
  readonly target: string;
  readonly changeOrigin: boolean;
  readonly ws?: boolean;
  readonly secure?: boolean;
}

/** Options accepted by `vehicleSilViteProxy()`. */
export interface VehicleSilViteProxyOptions {
  /**
   * Base URL of `vehicle-sil-gui` (default: `'http://127.0.0.1:8765'`).
   * Accepts `http://`, `https://`, `ws://`, or `wss://` (normalizing `ws:`/`wss:` to `http:`/`https:`),
   * and strips any trailing slash, path, query, or `#token=...` fragment.
   */
  readonly target?: string;
  /** Forwarded to each proxy rule's `changeOrigin` option (default: `true`). */
  readonly changeOrigin?: boolean;
  /** Optional TLS certificate verification setting forwarded to each proxy rule. */
  readonly secure?: boolean;
}

/** Map compatible with Vite's `server.proxy` configuration option. */
export type VehicleSilViteProxyMap = Record<VehicleSilProxyPath, VehicleSilViteProxyEntry>;

function normalizeProxyTarget(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    throw new Error('vehicleSilViteProxy: target URL must be a non-empty string');
  }
  const withScheme = trimmed.replace(/^ws(s?):\/\//i, 'http$1://');
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(
      `vehicleSilViteProxy: invalid target URL '${rawTarget}' (expected http://, https://, ws://, or wss:// URL)`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `vehicleSilViteProxy: unsupported target protocol '${parsed.protocol}' (expected http:, https:, ws:, or wss:)`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`vehicleSilViteProxy: target URL '${rawTarget}' must include a hostname`);
  }
  return parsed.origin;
}

/**
 * Builds a Vite `server.proxy` map forwarding `/api`, `/ws` (`ws: true`), `/vsil`, `/timeline`,
 * `/panels`, and `/can-exports` to a local `vehicle-sil-gui` server.
 *
 * Zero runtime dependencies: works in `vite.config.ts` / `vite.config.mjs` without importing `vite`.
 */
export function vehicleSilViteProxy(
  targetOrOptions?: string | VehicleSilViteProxyOptions,
): VehicleSilViteProxyMap {
  let rawTarget = DEFAULT_VEHICLE_SIL_GUI_TARGET;
  let changeOrigin = true;
  let secure: boolean | undefined;

  if (typeof targetOrOptions === 'string') {
    rawTarget = targetOrOptions;
  } else if (targetOrOptions !== undefined) {
    if (
      typeof targetOrOptions !== 'object' ||
      targetOrOptions === null ||
      Array.isArray(targetOrOptions)
    ) {
      throw new TypeError(
        'vehicleSilViteProxy: argument must be a target URL string or options object',
      );
    }
    if (targetOrOptions.target !== undefined) {
      if (typeof targetOrOptions.target !== 'string') {
        throw new TypeError('vehicleSilViteProxy: options.target must be a string');
      }
      rawTarget = targetOrOptions.target;
    }
    if (targetOrOptions.changeOrigin !== undefined) {
      if (typeof targetOrOptions.changeOrigin !== 'boolean') {
        throw new TypeError('vehicleSilViteProxy: options.changeOrigin must be a boolean');
      }
      changeOrigin = targetOrOptions.changeOrigin;
    }
    if (targetOrOptions.secure !== undefined) {
      if (typeof targetOrOptions.secure !== 'boolean') {
        throw new TypeError('vehicleSilViteProxy: options.secure must be a boolean');
      }
      secure = targetOrOptions.secure;
    }
  }

  const target = normalizeProxyTarget(rawTarget);
  const baseEntry = (): VehicleSilViteProxyEntry => ({
    target,
    changeOrigin,
    ...(secure !== undefined ? { secure } : {}),
  });

  return {
    '/api': baseEntry(),
    '/ws': { ...baseEntry(), ws: true },
    '/vsil': baseEntry(),
    '/timeline': baseEntry(),
    '/panels': baseEntry(),
    '/can-exports': baseEntry(),
  };
}
