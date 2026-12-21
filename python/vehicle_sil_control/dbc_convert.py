# SPDX-License-Identifier: MIT
"""Standard-library-only Vector DBC -> canonical CAN Codec JSON (`schema_version: 1`) converter.

Zero third-party dependencies (`python -S` safe). Converts standard CAN and J1939 `.dbc`
files into the canonical JSON schema consumed by `vehicle_sil::can_codec::CodecRegistry`.

Supported DBC constructs:
- `BO_` messages (11-bit standard and 29-bit extended via bit 31 `0x80000000`;
  `VECTOR__INDEPENDENT_SIG_MSG` `0xC0000000` is skipped).
- `SG_` signals (Intel `@1` -> `"little"`, Motorola `@0` -> `"big"` 1:1 with `codec.hpp`,
  unsigned `+` / signed `-`, finite non-zero `scale` including `scale < 0`, `offset`,
  `[min|max]` with `[0|0]` treated as unconstrained, `"unit"`).
- `VAL_` value tables (enumerator labels).
- `CM_` message and signal comments (including multi-line quoted strings).
- `BA_` / `BA_DEF_DEF_` attributes (`ProtocolType`, `VFrameFormat`, `SPN`).
- `SIG_VALTYPE_` validation (rejects IEEE-754 float/double signals explicitly).
- Q4 multiplexing rejection (`M` / `m0` / `m1` / `m0M` on `SG_` and `SG_MUL_VAL_`).

All 64-bit integer fields (`raw_min`, `raw_max`, `enumerators[*].value`) are emitted as
decimal strings to avoid IEEE-754 53-bit truncation in JavaScript clients.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction
import math
import os
import pathlib
import re
from typing import Any, Literal

_MAX_STANDARD_ID = 0x7FF
_MAX_EXTENDED_ID = 0x1FFFFFFF
_EXTENDED_FLAG = 0x80000000
_INDEPENDENT_SIG_MSG_ID = 0xC0000000
_MAX_RAW_LENGTH = 64
_MAX_J1939_LENGTH = 1785

_NUM_PAT = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
_DEC_SCI_RE = re.compile(
    r"^[+-]?(?:(?P<int>\d+)(?:\.(?P<frac>\d*))?|\.(?P<frac2>\d+))(?:[eE](?P<exp>[+-]?\d+))?$"
)
_MAX_SAFE_DECIMAL_EXP = 1_000_000

_BO_RE = re.compile(
    r"^BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d+)\s+(\S+)\s*$"
)
_SG_RE = re.compile(
    r"^SG_\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+([mM][0-9]*[mM]?|[mM]))?\s*:\s*"
    r"(\d+)\s*\|\s*(\d+)\s*@\s*([01])\s*([+-])\s*"
    r"\(\s*(" + _NUM_PAT + r")\s*,\s*(" + _NUM_PAT + r")\s*\)\s*"
    r"\[\s*(" + _NUM_PAT + r")\s*\|\s*(" + _NUM_PAT + r")\s*\]\s*"
    r'"((?:[^"\\]|\\.)*)"\s*(.*)$'
)
_NS_HEADER_RE = re.compile(
    r"^NS_\s*:(?:\s*$|\s+[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*\s*$)"
)
_NS_SYMBOL_LINE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*$")
_IDENT_AT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_UINT_AT_RE = re.compile(r"[0-9]+")
_ASCII_WS = " \t\r\n\v\f"
_MAX_U64 = (1 << 64) - 1
_SG_MUL_VAL_RE = re.compile(
    r"^SG_MUL_VAL_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
_VAL_HEADER_RE = re.compile(
    r"^VAL_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*);\s*$", re.DOTALL
)
_VAL_ITEM_RE = re.compile(r'(-?\d+)\s+"((?:[^"\\]|\\.)*)"')
_CM_BO_RE = re.compile(
    r'^CM_\s+BO_\s+(\d+)\s+"((?:[^"\\]|\\.)*)"\s*;\s*$', re.DOTALL
)
_CM_SG_RE = re.compile(
    r'^CM_\s+SG_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+"((?:[^"\\]|\\.)*)"\s*;\s*$',
    re.DOTALL,
)
_BA_GLOBAL_STR_RE = re.compile(
    r'^BA_\s+"([^"]+)"\s+"((?:[^"\\]|\\.)*)"\s*;\s*$', re.DOTALL
)
_BA_DEF_DEF_STR_RE = re.compile(
    r'^BA_DEF_DEF_\s+"([^"]+)"\s+"((?:[^"\\]|\\.)*)"\s*;\s*$', re.DOTALL
)
_BA_BO_INT_RE = re.compile(
    r'^BA_\s+"([^"]+)"\s+BO_\s+(\d+)\s+(-?\d+)\s*;\s*$'
)
_BA_BO_STR_RE = re.compile(
    r'^BA_\s+"([^"]+)"\s+BO_\s+(\d+)\s+"((?:[^"\\]|\\.)*)"\s*;\s*$', re.DOTALL
)
_BA_SG_INT_RE = re.compile(
    r'^BA_\s+"([^"]+)"\s+SG_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(-?\d+)\s*;\s*$'
)
_QUOTED_AT_RE = re.compile(r'"((?:[^"\\]|\\.)*)"')
_INT_AT_RE = re.compile(r"-?[0-9]+")


class CanCodecError(ValueError):
    """Base exception for CAN/J1939 runtime signal codec conversion, registration, and decoding errors."""


class CanCodecDbcError(CanCodecError):
    """Raised when a `.dbc` definition is invalid or uses an unsupported v0.10.0 feature (e.g. multiplexing)."""

    def __init__(
        self,
        message: str,
        *,
        filename: str = "<dbc>",
        line: int | None = None,
        message_name: str | None = None,
        signal_name: str | None = None,
        reason: str | None = None,
    ) -> None:
        super().__init__(message)
        self.filename = filename
        self.line = line
        self.message_name = message_name
        self.signal_name = signal_name
        self.reason = reason


@dataclass
class _DbcSignal:
    name: str
    line: int
    start_bit: int
    length: int
    byte_order: Literal["little", "big"]
    signed: bool
    scale: Fraction
    offset: Fraction
    phys_min: Fraction
    phys_max: Fraction
    unit: str
    comment: str = ""
    spn: int | None = None
    val_entries: dict[int, str] = field(default_factory=dict)


@dataclass
class _DbcMessage:
    raw_id: int
    can_id: int
    extended: bool
    name: str
    length: int
    line: int
    comment: str = ""
    vframe_format: int | str | None = None
    signals: list[_DbcSignal] = field(default_factory=list)


def _unescape_dbc_string(raw: str) -> str:
    return raw.replace('\\"', '"').replace("\\\\", "\\")


def _parse_fraction(text: str, *, filename: str, line: int, label: str, msg_name: str, sig_name: str) -> Fraction:
    s = text.strip()
    m = _DEC_SCI_RE.match(s)
    if m is None:
        raise CanCodecDbcError(
            f"{filename}:{line}: message '{msg_name}' signal '{sig_name}': invalid {label} {text!r}",
            filename=filename,
            line=line,
            message_name=msg_name,
            signal_name=sig_name,
            reason="invalid-number",
        )
    int_part = m.group("int") or ""
    frac_part = m.group("frac") or m.group("frac2") or ""
    sig_raw = (int_part + frac_part).lstrip("0")
    if not sig_raw:
        return Fraction(0)

    # Validate exponent magnitude and IEEE-754 double range BEFORE building Fraction so extreme
    # exponents (e.g. `1e999999999` or `1e-999999999`) fail instantaneously, while unnormalized
    # finite literals such as `1000...0e-401` (= 0.1) or `0.000...1e401` (= 1.0) are canonicalized
    # identically to C++ `dbc_decimal.cpp`.
    exp_part = 0
    exp_str = m.group("exp")
    if exp_str is not None:
        exp_neg = exp_str.startswith("-")
        exp_digits = exp_str.lstrip("+-0")
        if len(exp_digits) > 7:
            raise CanCodecDbcError(
                f"{filename}:{line}: message '{msg_name}' signal '{sig_name}': {label} {text!r} does not fit in double",
                filename=filename,
                line=line,
                message_name=msg_name,
                signal_name=sig_name,
                reason="invalid-number",
            )
        exp_mag = int(exp_digits) if exp_digits else 0
        if exp_mag > _MAX_SAFE_DECIMAL_EXP:
            raise CanCodecDbcError(
                f"{filename}:{line}: message '{msg_name}' signal '{sig_name}': {label} {text!r} does not fit in double",
                filename=filename,
                line=line,
                message_name=msg_name,
                signal_name=sig_name,
                reason="invalid-number",
            )
        exp_part = -exp_mag if exp_neg else exp_mag

    as_float = float(s)
    if not math.isfinite(as_float) or as_float == 0.0:
        raise CanCodecDbcError(
            f"{filename}:{line}: message '{msg_name}' signal '{sig_name}': {label} {text!r} does not fit in double",
            filename=filename,
            line=line,
            message_name=msg_name,
            signal_name=sig_name,
            reason="invalid-number",
        )

    sig_stripped = sig_raw.rstrip("0")
    trailing_zeros = len(sig_raw) - len(sig_stripped)
    total_exp = exp_part - len(frac_part) + trailing_zeros

    if len(sig_stripped) <= 4000:
        num = int(sig_stripped)
    else:
        num = 0
        for i in range(0, len(sig_stripped), 9):
            chunk = sig_stripped[i : i + 9]
            num = num * (10 ** len(chunk)) + int(chunk)
    if s.startswith("-"):
        num = -num
    if total_exp >= 0:
        return Fraction(num * (10**total_exp), 1)
    return Fraction(num, 10 ** (-total_exp))


def _bit_positions(start_bit: int, length: int, byte_order: Literal["little", "big"]) -> list[int]:
    if byte_order == "little":
        return [start_bit + i for i in range(length)]
    positions: list[int] = []
    pos = start_bit
    for _ in range(length):
        positions.append(pos)
        pos = pos - 1 if (pos % 8) else pos + 15
    return positions


def _iter_dbc_statements(text: str) -> list[tuple[int, str]]:
    """Split DBC text into logical statements while keeping multi-line quoted strings together
    and separating semicolon-terminated statements on the same line."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    out: list[tuple[int, str]] = []
    parts: list[str] = []
    start_line = 1
    in_quote = False
    has_buf = False

    def flush_stmt() -> None:
        nonlocal has_buf
        if not has_buf:
            return
        stmt = "".join(parts).rstrip(_ASCII_WS)
        if stmt:
            out.append((start_line, stmt))
        parts.clear()
        has_buf = False

    for line_no, raw_line in enumerate(lines, start=1):
        n = len(raw_line)
        i = 0
        if in_quote:
            parts.append("\n")
        else:
            while i < n and raw_line[i] in _ASCII_WS:
                i += 1
            if i < n:
                start_line = line_no
                has_buf = True

        seg_start = i
        while i < n:
            ch = raw_line[i]
            if in_quote:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == '"':
                    in_quote = False
                i += 1
                continue

            if ch == '"':
                in_quote = True
                i += 1
                continue
            if ch == ";":
                parts.append(raw_line[seg_start : i + 1])
                flush_stmt()
                i += 1
                while i < n and raw_line[i] in _ASCII_WS:
                    i += 1
                seg_start = i
                if i < n:
                    start_line = line_no
                    has_buf = True
                continue
            i += 1

        if has_buf:
            if seg_start < n:
                parts.append(raw_line[seg_start:])
            if not in_quote:
                flush_stmt()

    if has_buf:
        out.append((start_line, "".join(parts)))
    return out


def _skip_ascii_ws(text: str, pos: int) -> int:
    n = len(text)
    while pos < n and text[pos] in _ASCII_WS:
        pos += 1
    return pos


def _match_standalone_keyword(text: str, pos: int, kw: str) -> int | None:
    m = _IDENT_AT_RE.match(text, pos)
    if m is not None and m.group(0) == kw:
        return m.end()
    return None


def _find_trailing_sig_valtype_after_sg(stmt: str, after_unit_pos: int) -> int | None:
    n = len(stmt)
    pos = _skip_ascii_ws(stmt, after_unit_pos)
    if pos >= n:
        return None
    after_kw = _match_standalone_keyword(stmt, pos, "SIG_VALTYPE_")
    if after_kw is not None:
        probe = _skip_ascii_ws(stmt, after_kw)
        if probe < n and stmt[probe] != ",":
            return after_kw
    while pos < n and stmt[pos] not in _ASCII_WS and stmt[pos] != ",":
        pos += 1
    while True:
        pos = _skip_ascii_ws(stmt, pos)
        if pos >= n or stmt[pos] != ",":
            break
        pos = _skip_ascii_ws(stmt, pos + 1)
        while pos < n and stmt[pos] not in _ASCII_WS and stmt[pos] != ",":
            pos += 1
    pos = _skip_ascii_ws(stmt, pos)
    if pos < n:
        return _match_standalone_keyword(stmt, pos, "SIG_VALTYPE_")
    return None


def _find_trailing_sig_valtype_after_semicolon_stmt(stmt: str, keyword: str) -> int | None:
    """Detect a trailing `SIG_VALTYPE_` on the same line after a statement missing `;`."""
    n = len(stmt)
    pos = _skip_ascii_ws(stmt, len(keyword))
    if pos >= n:
        return None

    def check_at(p: int) -> int | None:
        p = _skip_ascii_ws(stmt, p)
        if p < n and stmt[p] == ";":
            return None
        if p < n:
            return _match_standalone_keyword(stmt, p, "SIG_VALTYPE_")
        return None

    if keyword == "CM_":
        if stmt[pos] == '"':
            mq = _QUOTED_AT_RE.match(stmt, pos)
            return check_at(mq.end()) if mq else None
        tok_end = pos
        while tok_end < n and stmt[tok_end] not in _ASCII_WS:
            tok_end += 1
        target = stmt[pos:tok_end]
        pos = _skip_ascii_ws(stmt, tok_end)
        if target == "BO_":
            mu = _UINT_AT_RE.match(stmt, pos)
            if not mu:
                return None
            pos = _skip_ascii_ws(stmt, mu.end())
            mq = _QUOTED_AT_RE.match(stmt, pos)
            return check_at(mq.end()) if mq else None
        if target == "SG_":
            mu = _UINT_AT_RE.match(stmt, pos)
            if not mu:
                return None
            pos = _skip_ascii_ws(stmt, mu.end())
            mi = _IDENT_AT_RE.match(stmt, pos)
            if not mi:
                return None
            pos = _skip_ascii_ws(stmt, mi.end())
            mq = _QUOTED_AT_RE.match(stmt, pos)
            return check_at(mq.end()) if mq else None
        if target in ("BU_", "EV_"):
            mi = _IDENT_AT_RE.match(stmt, pos)
            if not mi:
                return None
            pos = _skip_ascii_ws(stmt, mi.end())
            mq = _QUOTED_AT_RE.match(stmt, pos)
            return check_at(mq.end()) if mq else None
        return None

    if keyword == "BA_DEF_DEF_":
        m1 = _QUOTED_AT_RE.match(stmt, pos)
        if not m1:
            return None
        pos = _skip_ascii_ws(stmt, m1.end())
        m2 = _QUOTED_AT_RE.match(stmt, pos)
        return check_at(m2.end()) if m2 else None

    if keyword == "BA_":
        m1 = _QUOTED_AT_RE.match(stmt, pos)
        if not m1:
            return None
        pos = _skip_ascii_ws(stmt, m1.end())
        if pos >= n:
            return None
        if stmt[pos] == '"':
            m2 = _QUOTED_AT_RE.match(stmt, pos)
            return check_at(m2.end()) if m2 else None
        tok_end = pos
        while tok_end < n and stmt[tok_end] not in _ASCII_WS:
            tok_end += 1
        target = stmt[pos:tok_end]
        pos = _skip_ascii_ws(stmt, tok_end)
        if target == "BO_":
            mu = _UINT_AT_RE.match(stmt, pos)
            if not mu:
                return None
            pos = _skip_ascii_ws(stmt, mu.end())
            if pos >= n:
                return None
            mv = _QUOTED_AT_RE.match(stmt, pos) if stmt[pos] == '"' else _INT_AT_RE.match(stmt, pos)
            return check_at(mv.end()) if mv else None
        if target == "SG_":
            mu = _UINT_AT_RE.match(stmt, pos)
            if not mu:
                return None
            pos = _skip_ascii_ws(stmt, mu.end())
            mi = _IDENT_AT_RE.match(stmt, pos)
            if not mi:
                return None
            pos = _skip_ascii_ws(stmt, mi.end())
            mv = _INT_AT_RE.match(stmt, pos)
            return check_at(mv.end()) if mv else None
        return None

    return None


def _find_trailing_sig_valtype_in_val(stmt: str, body_start: int) -> int | None:
    n = len(stmt)
    pos = body_start
    while True:
        pos = _skip_ascii_ws(stmt, pos)
        if pos >= n or stmt[pos] == ";":
            return None
        after_kw = _match_standalone_keyword(stmt, pos, "SIG_VALTYPE_")
        if after_kw is not None:
            return after_kw
        mi = _INT_AT_RE.match(stmt, pos)
        if mi is None:
            return None
        next_pos = _skip_ascii_ws(stmt, mi.end())
        if next_pos == mi.end():
            return None
        mq = _QUOTED_AT_RE.match(stmt, next_pos)
        if mq is None:
            return None
        pos = mq.end()


def _parse_sig_valtype_declaration(
    statements: list[tuple[int, str]],
    idx: int,
    start_pos: int,
    start_line: int,
    filename: str,
    pending_valtype: list[tuple[int, int, str, int]],
) -> int:
    text = statements[idx][1]
    pos = start_pos

    def skip_ws_across() -> int:
        nonlocal idx, text, pos
        start = pos
        pos = _skip_ascii_ws(text, pos)
        skipped = pos - start
        while pos >= len(text) and idx + 1 < len(statements):
            idx += 1
            text = statements[idx][1]
            pos = _skip_ascii_ws(text, 0)
            skipped += 1 + pos
        return skipped

    def syntax_err(detail: str) -> CanCodecDbcError:
        return CanCodecDbcError(
            f"{filename}:{start_line}: malformed SIG_VALTYPE_ declaration: {detail}",
            filename=filename,
            line=start_line,
            reason="syntax-error",
        )

    if skip_ws_across() == 0 or pos >= len(text):
        raise syntax_err("expected message ID")
    m_id = _UINT_AT_RE.match(text, pos)
    if m_id is None:
        raise syntax_err("invalid message ID")
    raw_id = int(m_id.group(0), 10)
    if raw_id > _MAX_U64:
        raise syntax_err("invalid message ID")
    pos = m_id.end()

    if skip_ws_across() == 0 or pos >= len(text):
        raise syntax_err("expected signal name")
    m_sig = _IDENT_AT_RE.match(text, pos)
    if m_sig is None:
        raise syntax_err("expected signal name")
    sig_name = m_sig.group(0)
    pos = m_sig.end()

    skip_ws_across()
    if pos >= len(text) or text[pos] != ":":
        raise syntax_err("expected ':'")
    pos += 1

    skip_ws_across()
    if pos >= len(text):
        raise syntax_err("expected value type")
    m_vt = _UINT_AT_RE.match(text, pos)
    if m_vt is None:
        raise syntax_err("expected unsigned integer value type")
    val_type = int(m_vt.group(0), 10)
    if val_type > _MAX_U64:
        raise syntax_err("expected unsigned integer value type")
    pos = m_vt.end()

    skip_ws_across()
    if pos >= len(text) or text[pos] != ";":
        raise syntax_err("missing ';' terminator")
    pos = _skip_ascii_ws(text, pos + 1)
    if pos < len(text):
        raise syntax_err("unexpected trailing tokens after ';'")

    pending_valtype.append((start_line, raw_id, sig_name, val_type))
    return idx


def _decode_j1939_29bit(can_id: int) -> tuple[int, int, int | None, bool]:
    """Return `(pgn, sa, da, pdu1)` for a 29-bit extended CAN identifier."""
    edp = (can_id >> 25) & 0x1
    dp = (can_id >> 24) & 0x1
    pf = (can_id >> 16) & 0xFF
    ps = (can_id >> 8) & 0xFF
    sa = can_id & 0xFF
    pdu1 = pf < 240
    pgn = (edp << 17) | (dp << 16) | (pf << 8) | (0 if pdu1 else ps)
    da = ps if pdu1 else None
    return pgn, sa, da, pdu1


def _is_j1939_message(msg: _DbcMessage, protocol_type: str | None, mode: Literal["auto", "raw", "j1939"]) -> bool:
    if mode == "raw":
        return False
    if mode == "j1939":
        return True
    if not msg.extended:
        return False
    if msg.vframe_format is not None:
        if isinstance(msg.vframe_format, int):
            return msg.vframe_format == 3
        return msg.vframe_format.strip().lower() in ("j1939pg", "j1939")
    return protocol_type is not None and protocol_type.strip().lower() == "j1939"


def dbc_to_codec_json(
    text: str,
    *,
    filename: str = "<dbc>",
    mode: Literal["auto", "raw", "j1939"] = "auto",
) -> dict[str, Any]:
    """Convert Vector DBC text into the canonical CAN Codec JSON dict (`schema_version: 1`).

    Args:
        text: UTF-8 (or decoded CP1252) DBC file text.
        filename: Diagnostic filename recorded as `source_name` and used in error messages.
        mode: `"auto"` (emit `j1939` for 29-bit messages marked by `ProtocolType "J1939"` or
            `VFrameFormat == 3`, else `raw`), `"raw"` (always emit Raw `can_id`), or `"j1939"`
            (emit J1939 `pgn` for all 29-bit messages; rejects 11-bit standard messages).
    """
    if not isinstance(text, str):
        raise CanCodecDbcError("DBC text must be a string", filename=filename, reason="invalid-input")
    if mode not in ("auto", "raw", "j1939"):
        raise CanCodecDbcError(
            f"mode must be 'auto', 'raw', or 'j1939', got {mode!r}",
            filename=filename,
            reason="invalid-arg",
        )

    if text.startswith("\ufeff"):
        text = text[1:]

    statements = _iter_dbc_statements(text)
    messages: list[_DbcMessage] = []
    by_raw_id: dict[int, _DbcMessage] = {}
    seen_names: set[str] = set()
    current_msg: _DbcMessage | None = None
    skipping_independent = False
    in_ns_block = False

    protocol_type_default: str | None = None
    protocol_type_explicit: str | None = None

    pending_val: list[tuple[int, int, str, str]] = []
    pending_cm_bo: list[tuple[int, str]] = []
    pending_cm_sg: list[tuple[int, str, str]] = []
    pending_vframe: list[tuple[int, int | str]] = []
    pending_spn: list[tuple[int, int, str, int]] = []
    pending_valtype: list[tuple[int, int, str, int]] = []
    pending_mul_val: list[tuple[int, int, str]] = []

    idx = 0
    while idx < len(statements):
        line_no, stmt = statements[idx]
        if _NS_HEADER_RE.match(stmt):
            current_msg = None
            skipping_independent = False
            in_ns_block = True
            idx += 1
            continue
        if in_ns_block:
            if _NS_SYMBOL_LINE_RE.fullmatch(stmt):
                idx += 1
                continue
            in_ns_block = False

        # Recognize `SIG_VALTYPE_` as a standalone identifier at declaration position even if
        # immediately followed by `;` or `:` (e.g. `SIG_VALTYPE_;`, `SIG_VALTYPE_: 1;`), while
        # ignoring identifier substrings such as `MY_SIG_VALTYPE_` or `SIG_VALTYPE_2`.
        after_svt = _match_standalone_keyword(stmt, 0, "SIG_VALTYPE_")
        if after_svt is not None:
            current_msg = None
            skipping_independent = False
            idx = _parse_sig_valtype_declaration(statements, idx, after_svt, line_no, filename, pending_valtype)
            idx += 1
            continue

        keyword = stmt.split(None, 1)[0]
        if keyword == "BO_":
            m = _BO_RE.match(stmt)
            if not m:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: malformed BO_ message definition",
                    filename=filename,
                    line=line_no,
                    reason="syntax-error",
                )
            raw_id = int(m.group(1), 10)
            msg_name = m.group(2)
            dlc = int(m.group(3), 10)
            if raw_id == _INDEPENDENT_SIG_MSG_ID or msg_name == "VECTOR__INDEPENDENT_SIG_MSG":
                current_msg = None
                skipping_independent = True
                idx += 1
                continue
            skipping_independent = False
            if raw_id & ~(_EXTENDED_FLAG | _MAX_EXTENDED_ID):
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{msg_name}': CAN ID {raw_id} (0x{raw_id:X}) "
                    f"has reserved/out-of-range bits set",
                    filename=filename,
                    line=line_no,
                    message_name=msg_name,
                    reason="invalid-id",
                )
            extended = bool(raw_id & _EXTENDED_FLAG)
            can_id = raw_id & _MAX_EXTENDED_ID
            if not extended and can_id > _MAX_STANDARD_ID:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{msg_name}': standard CAN ID 0x{can_id:X} exceeds 0x7FF",
                    filename=filename,
                    line=line_no,
                    message_name=msg_name,
                    reason="invalid-id",
                )
            if msg_name in seen_names:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: duplicate message name '{msg_name}'",
                    filename=filename,
                    line=line_no,
                    message_name=msg_name,
                    reason="duplicate-message",
                )
            if raw_id in by_raw_id:
                prev = by_raw_id[raw_id]
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{msg_name}': duplicate CAN ID {raw_id} (0x{can_id:X}), "
                    f"already defined by message '{prev.name}' at line {prev.line}",
                    filename=filename,
                    line=line_no,
                    message_name=msg_name,
                    reason="duplicate-id",
                )
            seen_names.add(msg_name)
            msg = _DbcMessage(
                raw_id=raw_id,
                can_id=can_id,
                extended=extended,
                name=msg_name,
                length=dlc,
                line=line_no,
            )
            messages.append(msg)
            by_raw_id[raw_id] = msg
            current_msg = msg
            idx += 1
            continue

        if keyword == "SG_":
            if skipping_independent:
                idx += 1
                continue
            if current_msg is None:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: SG_ signal appears outside any BO_ message",
                    filename=filename,
                    line=line_no,
                    reason="syntax-error",
                )
            m = _SG_RE.match(stmt)
            if not m:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{current_msg.name}': malformed SG_ signal definition",
                    filename=filename,
                    line=line_no,
                    message_name=current_msg.name,
                    reason="syntax-error",
                )
            sig_name = m.group(1)
            mux = m.group(2)
            if mux is not None:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{current_msg.name}' signal '{sig_name}': "
                    f"DBC multiplexing ('{mux}') is not supported in v0.10.0; "
                    f"split into separate messages with 'selector' in YAML",
                    filename=filename,
                    line=line_no,
                    message_name=current_msg.name,
                    signal_name=sig_name,
                    reason="multiplexing-unsupported",
                )
            start_bit = int(m.group(3), 10)
            length = int(m.group(4), 10)
            if not (1 <= length <= 64):
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{current_msg.name}' signal '{sig_name}': "
                    f"signal length {length} must be between 1 and 64 bits",
                    filename=filename,
                    line=line_no,
                    message_name=current_msg.name,
                    signal_name=sig_name,
                    reason="invalid-length",
                )
            byte_order: Literal["little", "big"] = "little" if m.group(5) == "1" else "big"
            signed = m.group(6) == "-"
            scale = _parse_fraction(
                m.group(7), filename=filename, line=line_no, label="scale", msg_name=current_msg.name, sig_name=sig_name
            )
            offset = _parse_fraction(
                m.group(8), filename=filename, line=line_no, label="offset", msg_name=current_msg.name, sig_name=sig_name
            )
            if scale == 0:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{current_msg.name}' signal '{sig_name}': scale must not be 0",
                    filename=filename,
                    line=line_no,
                    message_name=current_msg.name,
                    signal_name=sig_name,
                    reason="invalid-scale",
                )
            phys_min = _parse_fraction(
                m.group(9), filename=filename, line=line_no, label="min", msg_name=current_msg.name, sig_name=sig_name
            )
            phys_max = _parse_fraction(
                m.group(10), filename=filename, line=line_no, label="max", msg_name=current_msg.name, sig_name=sig_name
            )
            unit = _unescape_dbc_string(m.group(11))
            current_msg.signals.append(
                _DbcSignal(
                    name=sig_name,
                    line=line_no,
                    start_bit=start_bit,
                    length=length,
                    byte_order=byte_order,
                    signed=signed,
                    scale=scale,
                    offset=offset,
                    phys_min=phys_min,
                    phys_max=phys_max,
                    unit=unit,
                )
            )
            trailing_svt = _find_trailing_sig_valtype_after_sg(stmt, m.end(11) + 1)
            if trailing_svt is not None:
                current_msg = None
                skipping_independent = False
                idx = _parse_sig_valtype_declaration(statements, idx, trailing_svt, line_no, filename, pending_valtype)
            idx += 1
            continue

        # Any non-SG_ statement ends the current BO_ block.
        current_msg = None
        skipping_independent = False

        if keyword == "SG_MUL_VAL_":
            m = _SG_MUL_VAL_RE.match(stmt)
            if m:
                pending_mul_val.append((line_no, int(m.group(1), 10), m.group(2)))
            else:
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: extended DBC multiplexing (SG_MUL_VAL_) is not supported in v0.10.0; "
                    f"split into separate messages with 'selector' in YAML",
                    filename=filename,
                    line=line_no,
                    reason="multiplexing-unsupported",
                )
            idx += 1
            continue

        if keyword == "VAL_":
            m = _VAL_HEADER_RE.match(stmt)
            if m:
                trailing_svt = _find_trailing_sig_valtype_in_val(stmt, m.start(3))
                if trailing_svt is not None:
                    idx = _parse_sig_valtype_declaration(
                        statements, idx, trailing_svt, line_no, filename, pending_valtype
                    )
                else:
                    pending_val.append((line_no, int(m.group(1), 10), m.group(2), m.group(3)))
            else:
                pos = _skip_ascii_ws(stmt, len("VAL_"))
                mu = _UINT_AT_RE.match(stmt, pos)
                if mu is not None:
                    pos = _skip_ascii_ws(stmt, mu.end())
                    mi = _IDENT_AT_RE.match(stmt, pos)
                    if mi is not None and _skip_ascii_ws(stmt, mi.end()) > mi.end():
                        trailing_svt = _find_trailing_sig_valtype_in_val(stmt, _skip_ascii_ws(stmt, mi.end()))
                        if trailing_svt is not None:
                            idx = _parse_sig_valtype_declaration(
                                statements, idx, trailing_svt, line_no, filename, pending_valtype
                            )
            idx += 1
            continue

        if keyword == "CM_":
            m_bo = _CM_BO_RE.match(stmt)
            if m_bo:
                pending_cm_bo.append((int(m_bo.group(1), 10), _unescape_dbc_string(m_bo.group(2))))
                idx += 1
                continue
            m_sg = _CM_SG_RE.match(stmt)
            if m_sg:
                pending_cm_sg.append((int(m_sg.group(1), 10), m_sg.group(2), _unescape_dbc_string(m_sg.group(3))))
                idx += 1
                continue
            trailing_svt = _find_trailing_sig_valtype_after_semicolon_stmt(stmt, "CM_")
            if trailing_svt is not None:
                idx = _parse_sig_valtype_declaration(statements, idx, trailing_svt, line_no, filename, pending_valtype)
            idx += 1
            continue

        if keyword == "BA_DEF_DEF_":
            m = _BA_DEF_DEF_STR_RE.match(stmt)
            if m:
                if m.group(1) == "ProtocolType":
                    protocol_type_default = _unescape_dbc_string(m.group(2))
            else:
                trailing_svt = _find_trailing_sig_valtype_after_semicolon_stmt(stmt, "BA_DEF_DEF_")
                if trailing_svt is not None:
                    idx = _parse_sig_valtype_declaration(
                        statements, idx, trailing_svt, line_no, filename, pending_valtype
                    )
            idx += 1
            continue

        if keyword == "BA_":
            m_g = _BA_GLOBAL_STR_RE.match(stmt)
            if m_g:
                if m_g.group(1) == "ProtocolType":
                    protocol_type_explicit = _unescape_dbc_string(m_g.group(2))
                idx += 1
                continue
            m_bi = _BA_BO_INT_RE.match(stmt)
            if m_bi:
                if m_bi.group(1) == "VFrameFormat":
                    pending_vframe.append((int(m_bi.group(2), 10), int(m_bi.group(3), 10)))
                idx += 1
                continue
            m_bs = _BA_BO_STR_RE.match(stmt)
            if m_bs:
                if m_bs.group(1) == "VFrameFormat":
                    pending_vframe.append((int(m_bs.group(2), 10), _unescape_dbc_string(m_bs.group(3))))
                idx += 1
                continue
            m_si = _BA_SG_INT_RE.match(stmt)
            if m_si:
                if m_si.group(1) == "SPN":
                    pending_spn.append((line_no, int(m_si.group(2), 10), m_si.group(3), int(m_si.group(4), 10)))
                idx += 1
                continue
            trailing_svt = _find_trailing_sig_valtype_after_semicolon_stmt(stmt, "BA_")
            if trailing_svt is not None:
                idx = _parse_sig_valtype_declaration(statements, idx, trailing_svt, line_no, filename, pending_valtype)
            idx += 1
            continue

        if keyword == "VERSION":
            pos = _skip_ascii_ws(stmt, len("VERSION"))
            mq = _QUOTED_AT_RE.match(stmt, pos)
            if mq is not None:
                pos = _skip_ascii_ws(stmt, mq.end())
                trailing_svt = _match_standalone_keyword(stmt, pos, "SIG_VALTYPE_")
                if trailing_svt is not None:
                    idx = _parse_sig_valtype_declaration(
                        statements, idx, trailing_svt, line_no, filename, pending_valtype
                    )
            idx += 1
            continue

        if keyword in ("BS_:", "BS_"):
            pos = len(keyword)
            if keyword == "BS_":
                pos = _skip_ascii_ws(stmt, pos)
                if pos >= len(stmt) or stmt[pos] != ":":
                    idx += 1
                    continue
                pos += 1
            while pos < len(stmt) and (stmt[pos] in _ASCII_WS or stmt[pos].isdigit() or stmt[pos] in ":,"):
                pos += 1
            trailing_svt = _match_standalone_keyword(stmt, pos, "SIG_VALTYPE_")
            if trailing_svt is not None:
                idx = _parse_sig_valtype_declaration(statements, idx, trailing_svt, line_no, filename, pending_valtype)
            idx += 1
            continue

        if keyword in ("BU_:", "BU_", "NS_:", "NS_"):
            pos = len(keyword)
            if keyword in ("BU_", "NS_"):
                pos = _skip_ascii_ws(stmt, pos)
                if pos >= len(stmt) or stmt[pos] != ":":
                    idx += 1
                    continue
                pos += 1
            while True:
                pos = _skip_ascii_ws(stmt, pos)
                if pos >= len(stmt):
                    break
                mi = _IDENT_AT_RE.match(stmt, pos)
                if mi is None:
                    break
                pos = mi.end()
                if mi.group(0) == "SIG_VALTYPE_":
                    probe = _skip_ascii_ws(stmt, pos)
                    if probe < len(stmt):
                        idx = _parse_sig_valtype_declaration(
                            statements, idx, pos, line_no, filename, pending_valtype
                        )
                        break
            idx += 1
            continue

        idx += 1

    # Reject any SG_MUL_VAL_ extended multiplexing declarations with explicit message/signal names.
    for line_no, raw_id, sig_name in pending_mul_val:
        if raw_id == _INDEPENDENT_SIG_MSG_ID:
            continue
        msg = by_raw_id.get(raw_id)
        msg_name = msg.name if msg is not None else f"0x{raw_id & _MAX_EXTENDED_ID:X}"
        raise CanCodecDbcError(
            f"{filename}:{line_no}: message '{msg_name}' signal '{sig_name}': "
            f"DBC extended multiplexing (SG_MUL_VAL_) is not supported in v0.10.0; "
            f"split into separate messages with 'selector' in YAML",
            filename=filename,
            line=line_no,
            message_name=msg_name,
            signal_name=sig_name,
            reason="multiplexing-unsupported",
        )

    # Reject IEEE-754 float/double signals explicitly rather than misdecoding them as integer bitfields.
    for line_no, raw_id, sig_name, val_type in pending_valtype:
        if raw_id == _INDEPENDENT_SIG_MSG_ID or val_type == 0:
            continue
        msg = by_raw_id.get(raw_id)
        msg_name = msg.name if msg is not None else f"0x{raw_id & _MAX_EXTENDED_ID:X}"
        kind_desc = {1: "IEEE-754 32-bit float", 2: "IEEE-754 64-bit double"}.get(
            val_type, f"value type {val_type}"
        )
        raise CanCodecDbcError(
            f"{filename}:{line_no}: message '{msg_name}' signal '{sig_name}': "
            f"DBC {kind_desc} signals (SIG_VALTYPE_ {val_type}) are not supported in v0.10.0",
            filename=filename,
            line=line_no,
            message_name=msg_name,
            signal_name=sig_name,
            reason="float-signal-unsupported",
        )

    # Build quick signal lookup map per raw_id.
    sig_lookup: dict[tuple[int, str], _DbcSignal] = {}
    for msg in messages:
        seen_sigs: set[str] = set()
        for sig in msg.signals:
            if sig.name in seen_sigs:
                raise CanCodecDbcError(
                    f"{filename}:{sig.line}: message '{msg.name}': duplicate signal name '{sig.name}'",
                    filename=filename,
                    line=sig.line,
                    message_name=msg.name,
                    signal_name=sig.name,
                    reason="duplicate-signal",
                )
            seen_sigs.add(sig.name)
            sig_lookup[(msg.raw_id, sig.name)] = sig

    for raw_id, comment in pending_cm_bo:
        msg = by_raw_id.get(raw_id)
        if msg is not None:
            msg.comment = comment

    for raw_id, sig_name, comment in pending_cm_sg:
        sig = sig_lookup.get((raw_id, sig_name))
        if sig is not None:
            sig.comment = comment

    for raw_id, fmt in pending_vframe:
        msg = by_raw_id.get(raw_id)
        if msg is not None:
            msg.vframe_format = fmt

    for line_no, raw_id, sig_name, spn_val in pending_spn:
        sig = sig_lookup.get((raw_id, sig_name))
        if sig is not None:
            if not (0 <= spn_val <= 0xFFFFFFFF):
                msg = by_raw_id[raw_id]
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{msg.name}' signal '{sig_name}': SPN {spn_val} out of uint32 range",
                    filename=filename,
                    line=line_no,
                    message_name=msg.name,
                    signal_name=sig_name,
                    reason="invalid-spn",
                )
            sig.spn = spn_val

    for line_no, raw_id, sig_name, items_body in pending_val:
        sig = sig_lookup.get((raw_id, sig_name))
        if sig is None:
            continue
        msg = by_raw_id[raw_id]
        lo_raw = -(1 << (sig.length - 1)) if sig.signed else 0
        hi_raw = ((1 << (sig.length - 1)) - 1) if sig.signed else ((1 << sig.length) - 1)
        for vm in _VAL_ITEM_RE.finditer(items_body):
            raw_v = int(vm.group(1), 10)
            desc = _unescape_dbc_string(vm.group(2))
            if not (lo_raw <= raw_v <= hi_raw):
                raise CanCodecDbcError(
                    f"{filename}:{line_no}: message '{msg.name}' signal '{sig_name}': "
                    f"VAL_ entry {raw_v} does not fit in {sig.length}-bit "
                    f"{'signed' if sig.signed else 'unsigned'} signal",
                    filename=filename,
                    line=line_no,
                    message_name=msg.name,
                    signal_name=sig_name,
                    reason="invalid-val",
                )
            sig.val_entries[raw_v] = desc if desc else f"value_{raw_v}"

    protocol_type = protocol_type_explicit if protocol_type_explicit is not None else protocol_type_default

    out_messages: list[dict[str, Any]] = []
    for msg in messages:
        as_j1939 = _is_j1939_message(msg, protocol_type, mode)
        if as_j1939:
            if not msg.extended:
                raise CanCodecDbcError(
                    f"{filename}:{msg.line}: message '{msg.name}': standard 11-bit ID 0x{msg.can_id:03X} "
                    f"cannot be converted in mode='j1939'",
                    filename=filename,
                    line=msg.line,
                    message_name=msg.name,
                    reason="invalid-id",
                )
            if msg.length > _MAX_J1939_LENGTH:
                raise CanCodecDbcError(
                    f"{filename}:{msg.line}: message '{msg.name}': length {msg.length} exceeds J1939 max {_MAX_J1939_LENGTH}",
                    filename=filename,
                    line=msg.line,
                    message_name=msg.name,
                    reason="invalid-length",
                )
        else:
            if msg.length > _MAX_RAW_LENGTH:
                raise CanCodecDbcError(
                    f"{filename}:{msg.line}: message '{msg.name}': length {msg.length} exceeds CAN/CAN-FD max {_MAX_RAW_LENGTH}",
                    filename=filename,
                    line=msg.line,
                    message_name=msg.name,
                    reason="invalid-length",
                )

        msg_bits = msg.length * 8
        used_bits: dict[int, str] = {}
        out_signals: list[dict[str, Any]] = []

        for sig in msg.signals:
            bits = _bit_positions(sig.start_bit, sig.length, sig.byte_order)
            if msg_bits == 0 or max(bits) >= msg_bits:
                raise CanCodecDbcError(
                    f"{filename}:{sig.line}: message '{msg.name}' signal '{sig.name}': "
                    f"does not fit in message length ({msg.length} bytes)",
                    filename=filename,
                    line=sig.line,
                    message_name=msg.name,
                    signal_name=sig.name,
                    reason="signal-out-of-bounds",
                )
            for b in bits:
                if b in used_bits:
                    raise CanCodecDbcError(
                        f"{filename}:{sig.line}: message '{msg.name}' signal '{sig.name}': "
                        f"overlaps signal '{used_bits[b]}' at bit {b}",
                        filename=filename,
                        line=sig.line,
                        message_name=msg.name,
                        signal_name=sig.name,
                        reason="signal-overlap",
                    )
                used_bits[b] = sig.name

            lo_raw = -(1 << (sig.length - 1)) if sig.signed else 0
            hi_raw = ((1 << (sig.length - 1)) - 1) if sig.signed else ((1 << sig.length) - 1)
            unconstrained = sig.phys_min == 0 and sig.phys_max == 0
            if not unconstrained:
                if sig.phys_min > sig.phys_max:
                    raise CanCodecDbcError(
                        f"{filename}:{sig.line}: message '{msg.name}' signal '{sig.name}': "
                        f"min ({float(sig.phys_min)}) must be <= max ({float(sig.phys_max)})",
                        filename=filename,
                        line=sig.line,
                        message_name=msg.name,
                        signal_name=sig.name,
                        reason="invalid-range",
                    )
                if sig.scale > 0:
                    lo_raw = max(lo_raw, math.ceil((sig.phys_min - sig.offset) / sig.scale))
                    hi_raw = min(hi_raw, math.floor((sig.phys_max - sig.offset) / sig.scale))
                else:
                    hi_raw = min(hi_raw, math.floor((sig.phys_min - sig.offset) / sig.scale))
                    lo_raw = max(lo_raw, math.ceil((sig.phys_max - sig.offset) / sig.scale))
                if lo_raw > hi_raw:
                    raise CanCodecDbcError(
                        f"{filename}:{sig.line}: message '{msg.name}' signal '{sig.name}': "
                        f"valid raw range is empty for [{float(sig.phys_min)}|{float(sig.phys_max)}]",
                        filename=filename,
                        line=sig.line,
                        message_name=msg.name,
                        signal_name=sig.name,
                        reason="invalid-range",
                    )

            enumerators = [
                {"name": name, "value": str(raw_v)}
                for raw_v, name in sorted(sig.val_entries.items())
            ]
            pure_enum = (
                bool(enumerators)
                and not sig.signed
                and sig.scale == 1
                and sig.offset == 0
                and sig.unit == ""
                and unconstrained
            )
            if pure_enum:
                raw_keys = sorted(sig.val_entries)
                lo_raw, hi_raw = raw_keys[0], raw_keys[-1]

            sig_obj: dict[str, Any] = {
                "name": sig.name,
                "start_bit": sig.start_bit,
                "length": sig.length,
                "byte_order": sig.byte_order,
                "signed": sig.signed,
                "kind": "enum" if pure_enum else "numeric",
                "scale": float(sig.scale),
                "offset": float(sig.offset),
                "raw_min": str(lo_raw),
                "raw_max": str(hi_raw),
                "unit": sig.unit,
                "comment": sig.comment,
            }
            if sig.spn is not None:
                sig_obj["spn"] = sig.spn
            if enumerators:
                sig_obj["enumerators"] = enumerators
            out_signals.append(sig_obj)

        msg_obj: dict[str, Any] = {
            "name": msg.name,
            "kind": "j1939" if as_j1939 else "raw",
            "length": msg.length,
            "comment": msg.comment,
            "signals": out_signals,
        }
        if as_j1939:
            pgn, sa, da, pdu1 = _decode_j1939_29bit(msg.can_id)
            msg_obj["pgn"] = pgn
            # J1939 DBCs use SA=0xFE (Null Address) to denote wildcard source; concrete SA is kept.
            if sa not in (0xFE, 0xFF):
                msg_obj["sa"] = sa
            # For PDU1, DA=0xFF is Global broadcast (wildcard in DBC templates); specific DA is kept.
            if pdu1 and da is not None and da not in (0xFE, 0xFF):
                msg_obj["da"] = da
        else:
            msg_obj["can_id"] = msg.can_id
            msg_obj["extended"] = msg.extended

        out_messages.append(msg_obj)

    return {
        "schema_version": 1,
        "source_name": filename,
        "messages": out_messages,
    }


def dbc_file_to_codec_json(
    path: str | os.PathLike[str],
    *,
    mode: Literal["auto", "raw", "j1939"] = "auto",
) -> dict[str, Any]:
    """Read a `.dbc` file (UTF-8 with Windows-1252 fallback) and convert to canonical Codec JSON."""
    p = pathlib.Path(path)
    raw = p.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = raw.decode("cp1252")
        except UnicodeDecodeError as exc:
            raise CanCodecDbcError(
                f"{p.name}: file is not valid UTF-8 or Windows-1252 text: {exc}",
                filename=p.name,
                reason="invalid-encoding",
            ) from None
    return dbc_to_codec_json(text, filename=p.name, mode=mode)
