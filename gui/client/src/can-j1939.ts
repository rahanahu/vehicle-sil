/**
 * Stateless CAN identifier formatting, hex parsing, and 29-bit SAE J1939 decoding helpers.
 *
 * Unlike `vehicle_sil::j1939::Identifier::decode` (which represents PDU2 destination as broadcast 0xFF),
 * `decodeJ1939Id` distinguishes PDU1 specific (`daKind: 'specific'`), PDU1 global (`daKind: 'global'`, `da: 0xFF`),
 * and PDU2 broadcast where PS is a Group Extension rather than a Destination Address (`da: null`, `daKind: 'none'`).
 */

/** How the destination address field applies to a decoded 29-bit J1939 identifier. */
export type J1939DaKind = 'specific' | 'global' | 'none';

/** Decoded fields of a 29-bit extended J1939 CAN identifier. */
export interface J1939Decoded {
  /** 3-bit priority (0..7). */
  priority: number;
  /** 18-bit Parameter Group Number (EDP, DP, PF, and PS for PDU2 or 0 for PDU1). */
  pgn: number;
  /** Uppercase hexadecimal PGN with `0x` prefix (at least 4 hex digits, e.g. `0xF004`, `0x1F004`). */
  pgnHex: string;
  /** 8-bit Source Address (0..255). */
  sa: number;
  /** Uppercase hexadecimal Source Address with `0x` prefix (2 hex digits, e.g. `0x00`). */
  saHex: string;
  /** 8-bit Destination Address for PDU1 (`PF < 240`), or `null` for PDU2 (`PF >= 240`). */
  da: number | null;
  /** Uppercase hexadecimal Destination Address (`0xXX`) for PDU1, or `null` for PDU2. */
  daHex: string | null;
  /** Destination kind: `'specific'` (PDU1, DA != 0xFF), `'global'` (PDU1, DA == 0xFF), or `'none'` (PDU2). */
  daKind: J1939DaKind;
  /** True for PDU1 (`PF < 240`, peer-to-peer / global destination in PS); false for PDU2 (`PF >= 240`, group extension). */
  pdu1: boolean;
}

const HEX_ID_PATTERN = /^(?:0[xX])?([0-9a-fA-F]+)$/;
const MAX_STANDARD_CAN_ID = 0x7ff;
const MAX_EXTENDED_CAN_ID = 0x1fffffff;
const MAX_J1939_PGN = 0x3ffff;
const EXTENDED_CACHE_KEY_FLAG = 0x20000000;

/** Maximum number of entries kept in the memoized J1939 decode LRU cache. */
export const J1939_DECODE_CACHE_CAPACITY = 2_048;

const j1939DecodeCache = new Map<number, J1939Decoded>();
const canIdHexCache = new Map<number, string>();

/** Decodes a 29-bit extended CAN identifier into its SAE J1939 fields. */
export function decodeJ1939Id(id: number): J1939Decoded {
  const u = (id >>> 0) & MAX_EXTENDED_CAN_ID;
  const priority = (u >>> 26) & 0x7;
  const edp = (u >>> 25) & 0x1;
  const dp = (u >>> 24) & 0x1;
  const pf = (u >>> 16) & 0xff;
  const ps = (u >>> 8) & 0xff;
  const sa = u & 0xff;
  const pdu1 = pf < 240;
  const pgn = (edp << 17) | (dp << 16) | (pf << 8) | (pdu1 ? 0 : ps);
  const da = pdu1 ? ps : null;
  const daHex = da === null ? null : `0x${da.toString(16).toUpperCase().padStart(2, '0')}`;
  const daKind: J1939DaKind = !pdu1 ? 'none' : ps === 0xff ? 'global' : 'specific';
  return {
    priority,
    pgn,
    pgnHex: `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`,
    sa,
    saHex: `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`,
    da,
    daHex,
    daKind,
    pdu1,
  };
}

/**
 * Memoized 29-bit SAE J1939 decoder backed by a bounded LRU `Map` (`J1939_DECODE_CACHE_CAPACITY`).
 * Returns a frozen `J1939Decoded` instance so callers cannot mutate cached entries.
 */
export function decodeJ1939Cached(id: number): J1939Decoded {
  const key = (id >>> 0) & MAX_EXTENDED_CAN_ID;
  const cached = j1939DecodeCache.get(key);
  if (cached !== undefined) {
    // Refresh recency for LRU eviction.
    j1939DecodeCache.delete(key);
    j1939DecodeCache.set(key, cached);
    return cached;
  }
  const decoded = Object.freeze(decodeJ1939Id(key));
  if (j1939DecodeCache.size >= J1939_DECODE_CACHE_CAPACITY) {
    const oldestKey = j1939DecodeCache.keys().next().value;
    if (oldestKey !== undefined) {
      j1939DecodeCache.delete(oldestKey);
    }
  }
  j1939DecodeCache.set(key, decoded);
  return decoded;
}

/** Clears the memoized J1939 decode cache (primarily for unit tests). */
export function clearJ1939DecodeCache(): void {
  j1939DecodeCache.clear();
}

/** Returns the current number of entries in the memoized J1939 decode cache. */
export function getJ1939DecodeCacheSize(): number {
  return j1939DecodeCache.size;
}

/** Formats a CAN identifier as uppercase hex (`0x123` for 11-bit standard, `0x0CF00400` for 29-bit extended). */
export function formatCanIdHex(id: number, extended: boolean): string {
  const mask = extended ? MAX_EXTENDED_CAN_ID : MAX_STANDARD_CAN_ID;
  const u = (id >>> 0) & mask;
  return `0x${u
    .toString(16)
    .toUpperCase()
    .padStart(extended ? 8 : 3, '0')}`;
}

/** Memoized uppercase hex CAN identifier formatter backed by a bounded LRU cache. */
export function formatCanIdHexCached(id: number, extended: boolean): string {
  const mask = extended ? MAX_EXTENDED_CAN_ID : MAX_STANDARD_CAN_ID;
  const masked = (id >>> 0) & mask;
  const key = extended ? masked | EXTENDED_CACHE_KEY_FLAG : masked;
  const cached = canIdHexCache.get(key);
  if (cached !== undefined) {
    canIdHexCache.delete(key);
    canIdHexCache.set(key, cached);
    return cached;
  }
  const formatted = formatCanIdHex(masked, extended);
  if (canIdHexCache.size >= J1939_DECODE_CACHE_CAPACITY) {
    const oldestKey = canIdHexCache.keys().next().value;
    if (oldestKey !== undefined) {
      canIdHexCache.delete(oldestKey);
    }
  }
  canIdHexCache.set(key, formatted);
  return formatted;
}

/** Formats a hex payload string (e.g. `"010aFF"`) as space-separated uppercase bytes (`"01 0A FF"`). */
export function formatCanDataHex(data: string): string {
  if (typeof data !== 'string' || data.length === 0) return '';
  let clean = data;
  for (let i = 0; i < data.length; i++) {
    if (data.charCodeAt(i) <= 32) {
      clean = data.replace(/\s+/g, '');
      break;
    }
  }
  if (clean.length === 0) return '';
  clean = clean.toUpperCase();
  if (clean.length <= 2) return clean;
  let out = clean.slice(0, 2);
  for (let i = 2; i < clean.length; i += 2) {
    out += ` ${clean.slice(i, i + 2)}`;
  }
  return out;
}

/**
 * Parses a hexadecimal CAN identifier string (`"0x123"`, `"123"`, `"0x18FEF100"`, `"18fef100"`).
 * Returns `null` if empty, malformed, negative, or exceeding the 29-bit CAN ID maximum (`0x1FFFFFFF`).
 */
export function parseCanHexId(input: string): number | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const match = HEX_ID_PATTERN.exec(trimmed);
  if (!match) return null;
  const digits = match[1];
  if (digits.length > 8) return null;
  const parsed = Number.parseInt(digits, 16);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_EXTENDED_CAN_ID) {
    return null;
  }
  return parsed;
}

/**
 * 3-rule Raw CAN ID hex prefix matcher (optional `0x`/`0X` prefix, up to 8 hex digits):
 * 1. Exact numeric match (ignoring leading zeros)
 * 2. Prefix of zero-padded display hex (3 digits for 11-bit standard, 8 digits for 29-bit extended)
 * 3. Prefix of unpadded minimal uppercase hex
 */
export function matchesRawCanId(id: number, extended: boolean, query: string): boolean {
  if (typeof query !== 'string') return false;
  const trimmed = query.trim();
  if (trimmed.length === 0) return true;
  const match = HEX_ID_PATTERN.exec(trimmed);
  if (!match) return false;
  const hex = match[1].toUpperCase();
  if (hex.length > 8) return false;
  const maxId = extended ? MAX_EXTENDED_CAN_ID : MAX_STANDARD_CAN_ID;
  if (!Number.isInteger(id) || id < 0 || id > maxId) return false;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && id === parsed) return true;
  const unpadded = id.toString(16).toUpperCase();
  const padded = unpadded.padStart(extended ? 8 : 3, '0');
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

/**
 * 3-rule J1939 18-bit PGN (`0x0000..0x3FFFF`) hex prefix matcher (optional `0x`/`0X` prefix, up to 8 hex digits):
 * 1. Exact numeric match (ignoring leading zeros)
 * 2. Prefix of display hex (`0x0000..0xFFFF` as 4 digits, `0x10000..0x3FFFF` as 5 digits)
 * 3. Prefix of unpadded minimal uppercase hex
 */
export function matchesJ1939Pgn(pgn: number, pgnHex: string, query: string): boolean {
  if (typeof query !== 'string') return false;
  const trimmed = query.trim();
  if (trimmed.length === 0) return true;
  const match = HEX_ID_PATTERN.exec(trimmed);
  if (!match) return false;
  const hex = match[1].toUpperCase();
  if (hex.length > 8) return false;
  if (!Number.isInteger(pgn) || pgn < 0 || pgn > MAX_J1939_PGN) return false;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && parsed <= MAX_J1939_PGN && pgn === parsed) return true;
  const padded =
    typeof pgnHex === 'string' && pgnHex.length > 0
      ? (pgnHex.startsWith('0x') || pgnHex.startsWith('0X')
          ? pgnHex.slice(2)
          : pgnHex
        ).toUpperCase()
      : pgn.toString(16).toUpperCase().padStart(4, '0');
  const unpadded = pgn.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}
