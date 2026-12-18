// Public root function declarations decoupled from `./front` internal/low-level transport helpers so
// `index.d.ts` never references `GuiClient`, `ClientOptions`, `HttpTransport`, or `SocketFactory`.
import { connectPublic, createFrontPublic } from './front';
import type { ConnectOptions, CreateFrontOptions, Front } from './front-types';

export { until, watch } from './front-wait';
export type { ConnectOptions, UntilOptions } from './front-types';

/**
 * Synchronously creates a `Front` handle for apps that need to render UI before the server answers or while offline.
 * By default (`autoConnect: true`), it starts the WebSocket connection and loads `/api/app` in the background.
 * Pass `{ autoConnect: false }` to defer connection, and pass `{ signal }` to close the `Front` automatically when aborted.
 * Rejects `http`/`socket` options (use `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`).
 */
export function createFront(urlOrOptions?: string | CreateFrontOptions): Front;
export function createFront(urlOrOptions?: string | CreateFrontOptions, ...rest: unknown[]): Front {
  return createFrontPublic(urlOrOptions, ...rest);
}

/**
 * Connects to the GUI server and returns the front door. Without options (in the browser) it connects once and returns
 * the same connection to each caller and standalone displays and writes. With options or a server URL string it makes a
 * connection of its own (close it with `close()`). Rejects `http`/`socket` options.
 */
export function connect(): Promise<Front>;
export function connect(
  serverUrl: string,
  options?: Omit<ConnectOptions, 'baseUrl'> & { readonly baseUrl?: never },
): Promise<Front>;
export function connect(options: ConnectOptions): Promise<Front>;
export function connect(
  options: Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string | undefined },
): Promise<Front>;
export function connect(
  optionsOrUrl?: (Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string | undefined }) | string,
  extraOptions?: Omit<ConnectOptions, 'baseUrl'> & { readonly baseUrl?: never },
  ...rest: unknown[]
): Promise<Front> {
  return connectPublic(optionsOrUrl, extraOptions, ...rest);
}
