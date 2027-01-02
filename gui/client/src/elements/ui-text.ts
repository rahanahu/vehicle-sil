// Single UI label registry for `<vsil-*>` custom elements (`@vehicle-sil/gui-client/elements`).
// Only `DEFAULT_UI_TEXT`, `setUiText`, and the `UiText*` types are exported publicly from `./elements`.
// `uiText` and `onUiTextChange` stay internal to the package.

/** Built-in English UI labels used across `<vsil-*>` custom elements. */
export const DEFAULT_UI_TEXT = {
  start: 'Start',
  reset: 'Reset',
  stop: 'Stop',
  'force-stop': 'Force stop',
  'start-paused': 'Start paused',
  'record-can': 'Record CAN',
  'record-events': 'Record events',
  'free-run': 'Free run',
  pause: 'Pause',
  resume: 'Resume',
  step: 'Step',
  'run-until': 'Run until',
  'step-ms': 'Step (ms)',
  'until-ms': 'Until (ms)',
  speed: 'Speed',
  'actual-speed': 'Actual speed',
  'custom-speed': 'Custom speed',
  fastest: 'fastest',
  ready: 'ready',
  'preparing-variables': 'preparing variables',
  'variables-unavailable': 'variables unavailable',
  'behind-real-time': 'behind real time',
  apply: 'Apply',
  writing: 'writing…',
  on: 'on',
  off: 'off',
  'no-configs': '(no configurations)',
  'no-options': '(no options)',
  'no-scenario': '(no scenario)',
  'no-variants': '(no variants)',
  'choose-variant': '(choose a variant)',
  'no-cases': '(no cases)',
  'choose-case': '(choose a case)',
  'sil-kit-only': 'SIL Kit only (not connected)',
  'nic-none': 'None',
  'physical-nic': 'Physical NIC',
  'virtual-nic': 'Virtual NIC',
  'windows-shared-nic':
    'On Windows, this physical NIC also serves local apps. Traffic from this PC to SIL ECUs can be sent on the physical network.',
  'dual-nic-routes':
    'Configure IP addresses and OS routes so local apps reach SIL ECUs through the virtual NIC.',
  'bridge-role': 'role: bridge',
  'real-time-locked': 'pause and step unavailable',
  'free-time-policy': 'free time policy',
  'bus-connected': 'Connected',
  'bus-rx-cut': 'Cut RX (TX safe)',
  'bus-tx-cut': 'Cut TX (RX-only)',
  'bus-disconnected': 'Disconnect',
  'no-bus-gates': 'No matching bus gates',
  'peer-starting': 'Starting…',
  'peer-stopping': 'Stopping…',
  'peer-connected': 'Connected',
  'peer-stopped': 'Stopped',
  'peer-offline': 'Offline',
  'peer-mode-reset': 'Reset inputs',
  'peer-mode-keep': 'Keep GUI inputs',
  'peer-mode-explicit': 'Explicit inputs',
  'no-peers': 'No participants in this run',
} as const;

/** Known static UI label keys across `<vsil-*>` custom elements. */
export type UiTextKey = keyof typeof DEFAULT_UI_TEXT;

/** Dictionary overriding a subset of built-in `<vsil-*>` UI labels. */
export type UiTextDictionary = Partial<Record<UiTextKey, string | null | undefined>>;

/** Function resolving a static `<vsil-*>` UI label; returning `null`/`undefined` keeps the English default. */
export type UiTextResolver = (key: UiTextKey, fallback: string) => string | null | undefined;

/** Argument accepted by `setUiText()`. */
export type UiTextInput = UiTextDictionary | UiTextResolver | null;

let customUiText: UiTextResolver | null = null;
let uiTextErrorReported = false;
const uiTextListeners = new Set<() => void>();

/** Internal subscription notified whenever `setUiText` updates the active label overrides. */
export function onUiTextChange(listener: () => void): () => void {
  uiTextListeners.add(listener);
  return () => {
    uiTextListeners.delete(listener);
  };
}

/**
 * Overrides static UI labels rendered by `<vsil-*>` custom elements (`Start`, `Stop`, `Pause`, `Step`, `Run until`,
 * etc.) with either a partial dictionary or a resolver function. Pass `null` to restore English defaults.
 * Already-mounted `<vsil-*>` elements subscribe and re-render immediately regardless of ESM import/mount order.
 */
export function setUiText(dictOrFn: UiTextInput): void {
  if (dictOrFn === null) {
    customUiText = null;
  } else if (typeof dictOrFn === 'function') {
    customUiText = dictOrFn;
  } else {
    const copy: Record<string, string | null | undefined> = { ...dictOrFn };
    customUiText = (key) => (Object.hasOwn(copy, key) ? copy[key] : undefined);
  }
  uiTextErrorReported = false;
  for (const listener of [...uiTextListeners]) listener();
}

/** Internal resolver for the active static UI label for `key`, falling back to `fallback` (or `DEFAULT_UI_TEXT[key]`). */
export function uiText(key: UiTextKey, fallback: string = DEFAULT_UI_TEXT[key]): string {
  if (!customUiText) return fallback;
  try {
    return customUiText(key, fallback) ?? fallback;
  } catch (error) {
    if (!uiTextErrorReported) {
      uiTextErrorReported = true;
      console.error(
        'The function given to setUiText threw, so the parts show the English labels instead. Fix the function; this is said once.',
        error,
      );
    }
    return fallback;
  }
}
