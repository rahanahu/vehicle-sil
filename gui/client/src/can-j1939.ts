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
const MAX_EXTENDED_CAN_ID = 0x1fffffff;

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

/** Formats a CAN identifier as uppercase hex (`0x123` for 11-bit standard, `0x0CF00400` for 29-bit extended). */
export function formatCanIdHex(id: number, extended: boolean): string {
  const mask = extended ? MAX_EXTENDED_CAN_ID : 0x7ff;
  const u = (id >>> 0) & mask;
  return `0x${u
    .toString(16)
    .toUpperCase()
    .padStart(extended ? 8 : 3, '0')}`;
}

/** Formats a hex payload string (e.g. `"010aFF"`) as space-separated uppercase bytes (`"01 0A FF"`). */
export function formatCanDataHex(data: string): string {
  if (typeof data !== 'string' || data.length === 0) return '';
  const clean = data.replace(/\s+/g, '').toUpperCase();
  if (clean.length === 0) return '';
  const bytes: string[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    bytes.push(clean.slice(i, i + 2));
  }
  return bytes.join(' ');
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
