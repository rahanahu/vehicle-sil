/**
 * Non-destructive JSON parser that keeps `JSON.parse` output untouched while recording raw
 * integer tokens (and non-integer tokens whose JS value equals a safe integer, e.g. `10.0`)
 * in a `WeakMap` keyed by each parent object/array so schema-validated readers can restore
 * exact 64-bit `bigint` values without mutating user-controlled payloads (`params`, `detail`).
 */

const INTEGER_TOKEN_RE = /^-?(?:0|[1-9][0-9]*)$/;
const NEEDS_SIDECAR_SCAN_RE = /\d{16}|[.eE]/;

const RAW_NUMBER_TOKENS = new WeakMap<object, Map<string, string>>();

const SUPPORTS_JSON_REVIVER_SOURCE = (() => {
  let supported = false;
  try {
    JSON.parse('1', ((_key: string, value: unknown, context?: { source?: unknown }) => {
      supported = typeof context?.source === 'string';
      return value;
    }) as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    supported = false;
  }
  return supported;
})();

function recordToken(parent: object, key: string, source: string, parsedValue: number): void {
  const isSafeInt = Number.isSafeInteger(parsedValue);
  const isIntToken = INTEGER_TOKEN_RE.test(source);
  if ((!isSafeInt && isIntToken) || (isSafeInt && !isIntToken)) {
    let map = RAW_NUMBER_TOKENS.get(parent);
    if (!map) {
      map = new Map<string, string>();
      RAW_NUMBER_TOKENS.set(parent, map);
    }
    map.set(key, source);
  }
}

/**
 * Fallback scanner for runtimes without ES2024 `JSON.parse` reviver `context.source`.
 * Walks valid JSON text in lockstep with the already-parsed value and records raw numeric
 * tokens in `RAW_NUMBER_TOKENS` without mutating `parsed`.
 */
function scanJsonTokens(text: string, root: unknown): void {
  let pos = 0;
  const len = text.length;

  const skipWs = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): string => {
    const start = pos;
    pos += 1; // opening quote
    let hasEscape = false;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        const raw = text.slice(start, pos + 1);
        pos += 1;
        return hasEscape ? (JSON.parse(raw) as string) : raw.slice(1, -1);
      }
      if (ch === 0x5c) {
        hasEscape = true;
        pos += 2;
      } else {
        pos += 1;
      }
    }
    return '';
  };

  const readNumberToken = (): string => {
    const start = pos;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      // 0-9, -, +, ., e, E
      if (
        (ch >= 0x30 && ch <= 0x39) ||
        ch === 0x2d ||
        ch === 0x2b ||
        ch === 0x2e ||
        ch === 0x65 ||
        ch === 0x45
      ) {
        pos += 1;
      } else {
        break;
      }
    }
    return text.slice(start, pos);
  };

  const walk = (parent: object | null, key: string | null, current: unknown): void => {
    skipWs();
    if (pos >= len) return;
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      // '{'
      pos += 1;
      skipWs();
      if (text.charCodeAt(pos) === 0x7d) {
        pos += 1;
        return;
      }
      const obj = current as Record<string, unknown>;
      while (pos < len) {
        skipWs();
        const k = readString();
        skipWs();
        if (text.charCodeAt(pos) === 0x3a) pos += 1; // ':'
        const child = Object.hasOwn(obj, k) ? obj[k] : undefined;
        walk(obj, k, child);
        skipWs();
        if (text.charCodeAt(pos) === 0x2c) {
          pos += 1;
        } else if (text.charCodeAt(pos) === 0x7d) {
          pos += 1;
          break;
        } else {
          break;
        }
      }
      return;
    }
    if (ch === 0x5b) {
      // '['
      pos += 1;
      skipWs();
      if (text.charCodeAt(pos) === 0x5d) {
        pos += 1;
        return;
      }
      const arr = current as unknown[];
      let idx = 0;
      while (pos < len) {
        walk(arr, String(idx), arr[idx]);
        idx += 1;
        skipWs();
        if (text.charCodeAt(pos) === 0x2c) {
          pos += 1;
        } else if (text.charCodeAt(pos) === 0x5d) {
          pos += 1;
          break;
        } else {
          break;
        }
      }
      return;
    }
    if (ch === 0x22) {
      readString();
      return;
    }
    if (ch === 0x74) {
      pos += 4; // true
      return;
    }
    if (ch === 0x66) {
      pos += 5; // false
      return;
    }
    if (ch === 0x6e) {
      pos += 4; // null
      return;
    }
    const token = readNumberToken();
    if (parent !== null && key !== null && typeof current === 'number' && token.length > 0) {
      recordToken(parent, key, token, current);
    }
  };

  walk(null, null, root);
}

/**
 * Parses a protocol JSON string into standard `JSON.parse` values without mutating any field,
 * while recording raw integer tokens (and non-integer tokens that collapse to safe JS integers)
 * in a sidecar `WeakMap` for exact `bigint` restoration in schema readers.
 */
export function parseProtocolJson(text: string): unknown {
  if (!NEEDS_SIDECAR_SCAN_RE.test(text)) {
    return JSON.parse(text);
  }
  if (SUPPORTS_JSON_REVIVER_SOURCE) {
    return JSON.parse(text, function (
      this: unknown,
      key: string,
      value: unknown,
      context?: { source?: string },
    ) {
      if (
        typeof value === 'number' &&
        typeof this === 'object' &&
        this !== null &&
        context &&
        typeof context.source === 'string'
      ) {
        recordToken(this, key, context.source, value);
      }
      return value;
    } as (this: unknown, key: string, value: unknown) => unknown);
  }
  const parsed = JSON.parse(text);
  if (typeof parsed === 'object' && parsed !== null) {
    scanJsonTokens(text, parsed);
  }
  return parsed;
}

/**
 * Returns the recorded raw JSON numeric token for `(parent, key)` if `parent` came from
 * `parseProtocolJson` and that property needed sidecar preservation or non-integer disambiguation.
 */
export function getProtocolRawNumberToken(parent: object, key: string): string | undefined {
  return RAW_NUMBER_TOKENS.get(parent)?.get(key);
}

/** Returns whether `token` is a strict JSON integer token (`-?(0|[1-9][0-9]*)`). */
export function isStrictJsonIntegerToken(token: string): boolean {
  return INTEGER_TOKEN_RE.test(token);
}
