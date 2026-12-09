# SPDX-License-Identifier: MIT
"""Shared YAML 1.2 Core input contract parser and validator for vehicle-sil.

Module-level imports are strictly Python 3.11+ standard-library-only (`python -S`
safe) and completely independent of other `vehicle_sil_control` submodules so
standalone tools (such as `tools/j1939_codegen/j1939_codegen.py`) can load this
file directly without installing the SDK.

PyYAML (`yaml`) is imported lazily inside `parse_yaml()` and always uses pure
`yaml.SafeLoader` (never `CSafeLoader`), guaranteeing identical grammar and error
reporting across environments.
"""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
import json
import math
import re
from typing import Any, Literal

YamlKind = Literal["null", "bool", "int", "real", "string", "mapping", "sequence"]

JS_MAX_SAFE_INT = (1 << 53) - 1  # 9_007_199_254_740_991
_MAX_INT_DECIMAL_DIGITS = 1000
_MAX_HEX_DIGITS = 800
_MAX_RATIONAL_CHARS = 256
_MAX_RATIONAL_EXPONENT = 1000
_MAX_SUGGESTION_DIGITS = 128

_FORBIDDEN_RAW_RE = re.compile(r"[\x00\t\u0085\u2028\u2029\ud800-\udfff]|\r(?!\n)")
_YAML_12_DIRECTIVE_RE = re.compile(r"^%YAML[ ]+1\.2$")

_DIGITS = r"[0-9](?:_+[0-9]|[0-9])*"
_NON_FINITE_RE = re.compile(r"^(?:[+-]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$")
_OCTAL_RE = re.compile(r"^[+-]?0[oO][0-7](?:_+[0-7]|[0-7])*$")
_BINARY_RE = re.compile(r"^[+-]?0[bB][01](?:_+[01]|[01])*$")
_BROAD_HEX_RE = re.compile(r"^[+-]?0[xX][0-9a-fA-F](?:_+[0-9a-fA-F]|[0-9a-fA-F])*$")
_VALID_HEX_RE = re.compile(r"^0x[0-9a-fA-F]+$")
_LEADING_ZERO_DEC_RE = re.compile(
    rf"^[+-]?0(?:_+[0-9]|[0-9])(?:_+[0-9]|[0-9])*(?:\.(?:{_DIGITS})?)?(?:[eE][+-]?{_DIGITS})?$"
)
_UNDERSCORE_INT_RE = re.compile(rf"^[+-]?{_DIGITS}$")
_UNDERSCORE_FLOAT_RE = re.compile(
    rf"^[+-]?(?:{_DIGITS}\.(?:{_DIGITS})?(?:[eE][+-]?{_DIGITS})?"
    rf"|\.{_DIGITS}(?:[eE][+-]?{_DIGITS})?|{_DIGITS}[eE][+-]?{_DIGITS})$"
)

_NULL_TOKENS = frozenset({"", "null", "Null", "NULL", "~"})
_TRUE_TOKENS = frozenset({"true", "True", "TRUE"})
_FALSE_TOKENS = frozenset({"false", "False", "FALSE"})
_VALID_DEC_INT_RE = re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$")
_VALID_REAL_RE = re.compile(
    r"^[+-]?(?:(?:0|[1-9][0-9]*)\.[0-9]*(?:[eE][+-]?[0-9]+)?"
    r"|\.[0-9]+(?:[eE][+-]?[0-9]+)?|(?:0|[1-9][0-9]*)[eE][+-]?[0-9]+)$"
)
_EXACT_DEC_STR_RE = re.compile(r"^[+-]?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE]([+-]?[0-9]+))?$")
_EXACT_FRAC_STR_RE = re.compile(r"^([+-]?(?:0|[1-9][0-9]*))/([1-9][0-9]*)$")
_SIMPLE_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")


class YamlContractError(ValueError):
    """Structured diagnostic raised when YAML input violates the vehicle-sil contract."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        line: int = 1,
        column: int = 1,
        path: str = "",
        raw: str | None = None,
        first_line: int | None = None,
        first_column: int | None = None,
        source: str | None = None,
    ) -> None:
        self.code, self.message = code, message
        self.line, self.column, self.path, self.raw = line, column, path, raw
        self.first_line, self.first_column, self.source = first_line, first_column, source
        super().__init__(self.format())

    def format(self, source: str | None = None) -> str:
        """Format as `<source>:<line>:<column> [<code>] <path>: <message>`."""
        name = source if source is not None else self.source
        loc = f"{name}:{self.line}:{self.column}" if name else f"{self.line}:{self.column}"
        return f"{loc} [{self.code}] {self.path}: {self.message}" if self.path else f"{loc} [{self.code}] {self.message}"


@dataclass(frozen=True)
class YamlNode:
    """Resolved YAML 1.2 Core value retaining original lexeme, quote state, location, and path."""

    kind: YamlKind
    value: Any
    raw: str
    quoted: bool
    line: int
    column: int
    path: str = ""
    style: str = ""
    keys: dict[str, YamlNode] | None = None

    def to_python(self) -> Any:
        """Convert recursively to plain Python objects (`None`, `bool`, `int`, `float`, `str`, `dict`, `list`)."""
        if self.kind == "mapping":
            return {k: v.to_python() for k, v in self.value.items()}
        if self.kind == "sequence":
            return [item.to_python() for item in self.value]
        return self.value


def format_path(parent: str, key_or_index: str | int) -> str:
    """Build a canonical diagnostic field path from a parent path and key or index."""
    if isinstance(key_or_index, int):
        return f"{parent}[{key_or_index}]"
    if _SIMPLE_KEY_RE.fullmatch(key_or_index):
        return f"{parent}.{key_or_index}" if parent else key_or_index
    return f"{parent}[{json.dumps(key_or_index, ensure_ascii=False)}]"


def is_safe_js_int(value: int) -> bool:
    """Return True when `value` is an exact IEEE 754 / JavaScript safe integer (`±(2^53 - 1)`)."""
    return -JS_MAX_SAFE_INT <= value <= JS_MAX_SAFE_INT


def is_valid_yaml_12_directive(raw: str) -> bool:
    """Return True when `raw` is an exact `%YAML 1.2` directive without leading zeros."""
    return _YAML_12_DIRECTIVE_RE.fullmatch(raw) is not None


def is_ambiguous_leading_zero(value: str) -> bool:
    """Return True when `value` matches a forbidden leading-zero decimal token."""
    return _LEADING_ZERO_DEC_RE.fullmatch(value) is not None


def parse_exact_rational(node: YamlNode, *, source: str | None = None) -> Fraction:
    """Parse an exact finite `Fraction` from an `int`, `real`, or dedicated numeric/fraction string node."""
    if node.kind == "int":
        return Fraction(node.value)
    if node.kind in ("real", "string"):
        text = node.raw if node.kind == "real" else node.value
        if len(text) > _MAX_RATIONAL_CHARS:
            raise YamlContractError("yaml-limit", f"numeric literal exceeds maximum length of {_MAX_RATIONAL_CHARS} characters", line=node.line, column=node.column, path=node.path, raw=node.raw[:64], source=source)
        if node.kind == "string":
            frac_match = _EXACT_FRAC_STR_RE.fullmatch(text)
            if frac_match is not None:
                return Fraction(int(frac_match.group(1)), int(frac_match.group(2)))
        dec_match = _EXACT_DEC_STR_RE.fullmatch(text)
        if dec_match is not None:
            exp_text = dec_match.group(1)
            if exp_text is not None and abs(int(exp_text)) > _MAX_RATIONAL_EXPONENT:
                raise YamlContractError("yaml-number-range", f"exponent in '{node.raw}' exceeds supported finite range (±{_MAX_RATIONAL_EXPONENT})", line=node.line, column=node.column, path=node.path, raw=node.raw, source=source)
            return Fraction(text)
    raise YamlContractError("yaml-type", f"expected a finite number or exact decimal/fraction string, found {node.kind} {node.raw!r}", line=node.line, column=node.column, path=node.path, raw=node.raw, source=source)


def check_format_version(
    root: YamlNode, key: str, expected: int, *, legacy_versions: tuple[int, ...] = (), source: str | None = None
) -> int:
    """Validate a required integer format version field on a root mapping node."""
    if root.kind != "mapping":
        raise YamlContractError("yaml-type", f"expected a YAML mapping at document root, found {root.kind}", line=root.line, column=root.column, path=root.path, raw=root.raw, source=source)
    if key not in root.value:
        raise YamlContractError(
            "yaml-format-version",
            f"missing required '{key}: {expected}' header; inspect legacy files with "
            "python3 -m vehicle_sil_control migrate-check <file> "
            "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before upgrading",
            line=root.line,
            column=root.column,
            path=key,
            source=source,
        )
    ver_node: YamlNode = root.value[key]
    if ver_node.kind != "int":
        raise YamlContractError("yaml-format-version", f"expected integer {expected} for '{key}', found {ver_node.kind} {ver_node.raw!r}", line=ver_node.line, column=ver_node.column, path=ver_node.path, raw=ver_node.raw, source=source)
    if ver_node.value == expected:
        return ver_node.value
    if ver_node.value in legacy_versions:
        raise YamlContractError(
            "yaml-format-version",
            f"legacy format '{key}: {ver_node.value}' is not supported by this version (expected {expected}); "
            "inspect with python3 -m vehicle_sil_control migrate-check <file> "
            "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before updating the version",
            line=ver_node.line,
            column=ver_node.column,
            path=ver_node.path,
            raw=ver_node.raw,
            source=source,
        )
    raise YamlContractError("yaml-format-version", f"unsupported '{key}: {ver_node.value}' (expected {expected})", line=ver_node.line, column=ver_node.column, path=ver_node.path, raw=ver_node.raw, source=source)


def _line_col_at(text: str, index: int) -> tuple[int, int]:
    prefix = text[: max(0, min(index, len(text)))]
    return prefix.count("\n") + 1, len(prefix) - prefix.rfind("\n")


def _mark_pos(mark: Any) -> tuple[int, int]:
    return (1, 1) if mark is None else (int(mark.line) + 1, int(mark.column) + 1)


def _classify_yaml_error_code(exc: Any, *, saw_directive: bool = False) -> str:
    combined = f"{getattr(exc, 'context', '') or ''} {getattr(exc, 'problem', '') or ''}".lower()
    return "yaml-version" if ("directive" in combined or (saw_directive and "expected '<document start>'" in combined)) else "yaml-syntax"


def _prescan_text(text: str | bytes, *, source: str | None, max_bytes: int | None) -> str:
    """Validate byte budget, UTF-8, single leading BOM, line endings, and forbidden raw characters."""
    if isinstance(text, bytes):
        if max_bytes is not None and len(text) > max_bytes:
            raise YamlContractError("yaml-limit", f"YAML input exceeds maximum size of {max_bytes} bytes ({len(text)} bytes)", source=source)
        try:
            decoded = text.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise YamlContractError("yaml-syntax", f"input is not valid UTF-8 (byte {exc.start})", source=source) from None
    elif isinstance(text, str):
        if max_bytes is not None:
            if len(text) > max_bytes or len(text.encode("utf-8", errors="surrogatepass")) > max_bytes:
                raise YamlContractError("yaml-limit", f"YAML input exceeds maximum size of {max_bytes} bytes", source=source)
        decoded = text
    else:
        raise TypeError(f"expected str or bytes, got {type(text).__name__}")

    clean = decoded[1:] if decoded.startswith("\ufeff") else decoded
    if clean.startswith("\ufeff"):
        raise YamlContractError("yaml-syntax", "duplicate UTF-8 BOM (U+FEFF) at start of document", line=1, column=1, raw="'\\ufeff'", source=source)

    match = _FORBIDDEN_RAW_RE.search(clean)
    if match is not None:
        ch = match.group(0)
        line, col = _line_col_at(clean, match.start())
        cp = ord(ch)
        raw_msgs = {
            "\t": "raw tab characters are not allowed; use spaces for indentation or '\\t' inside double quotes",
            "\x00": "NUL byte (U+0000) is not allowed in YAML input",
            "\r": "standalone CR (U+000D) line ending is not allowed; use LF or CRLF",
            "\u0085": "raw NEL (U+0085) line break character is not allowed; use '\\u0085' inside double quotes if literal data is intended",
            "\u2028": "raw LS (U+2028) line break character is not allowed; use '\\u2028' inside double quotes if literal data is intended",
            "\u2029": "raw PS (U+2029) line break character is not allowed; use '\\u2029' inside double quotes if literal data is intended",
        }
        msg = raw_msgs.get(ch, f"lone UTF-16 surrogate (U+{cp:04X}) is not allowed in UTF-8 YAML input")
        raise YamlContractError("yaml-syntax", msg, line=line, column=col, raw=repr(ch), source=source)
    return clean


def pyyaml_missing_message(what: str, *, extra_note: str | None = None) -> str:
    """Return unified guidance when PyYAML is unavailable (e.g. under `python -S` or missing venv)."""
    msg = (
        f"{what} requires PyYAML ("
        "packaged tools: run `python3 get_tools.py --setup-venv` then use `bin/vehicle-sil-control` "
        "(or `tools/current/bin/vehicle-sil-control`); "
        "source/direct Python: `pip install \"vehicle-sil-control[yaml]\"` or `uv sync`, and run without `-S`"
        ")"
    )
    if extra_note:
        msg = f"{msg}; {extra_note}"
    return msg


def _get_yaml_module(source: str | None) -> Any:
    try:
        import yaml  # type: ignore[import-untyped]
    except ImportError as exc:  # pragma: no cover - exercised under python -S without PyYAML
        raise YamlContractError("yaml-unavailable", pyyaml_missing_message("YAML parsing"), source=source) from exc
    return yaml


def decode_double_quoted_scalar(
    clean_text: str, start_index: int, raw: str, pyyaml_value: str, *, path: str = "", source: str | None = None
) -> str:
    """Validate escapes in a double-quoted scalar and combine valid UTF-16 surrogate pairs."""
    if not (len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"'):
        return pyyaml_value
    inner, n, i, has_surrogate_pair = raw[1:-1], len(raw) - 2, 0, False
    while i < n:
        if inner[i] != "\\":
            i += 1
            continue
        if i + 1 >= n:
            break
        esc_offset, nxt = start_index + 1 + i, inner[i + 1]
        if nxt == "x" and i + 4 <= n:
            hex_part = inner[i + 2 : i + 4]
            val = int(hex_part, 16)
            if val >= 0x80:
                line, col = _line_col_at(clean_text, esc_offset)
                raise YamlContractError("yaml-syntax", f"active \\x80..\\xFF escape '\\x{hex_part}' in double-quoted string is not allowed; use UTF-8 directly or '\\u{val:04X}'", line=line, column=col, path=path, raw=f"\\x{hex_part}", source=source)
            i += 4
        elif nxt == "u" and i + 6 <= n:
            hex_part = inner[i + 2 : i + 6]
            val = int(hex_part, 16)
            if 0xD800 <= val <= 0xDBFF:
                low_val = -1
                if i + 12 <= n and inner[i + 6 : i + 8] == "\\u":
                    try:
                        low_val = int(inner[i + 8 : i + 12], 16)
                    except ValueError:
                        low_val = -1
                if 0xDC00 <= low_val <= 0xDFFF:
                    has_surrogate_pair = True
                    i += 12
                    continue
                line, col = _line_col_at(clean_text, esc_offset)
                raise YamlContractError("yaml-syntax", f"lone high surrogate escape '\\u{hex_part}' is not allowed", line=line, column=col, path=path, raw=f"\\u{hex_part}", source=source)
            if 0xDC00 <= val <= 0xDFFF:
                line, col = _line_col_at(clean_text, esc_offset)
                raise YamlContractError("yaml-syntax", f"lone low surrogate escape '\\u{hex_part}' is not allowed", line=line, column=col, path=path, raw=f"\\u{hex_part}", source=source)
            i += 6
        elif nxt == "U" and i + 10 <= n:
            hex_part = inner[i + 2 : i + 10]
            val = int(hex_part, 16)
            if val > 0x10FFFF or (0xD800 <= val <= 0xDFFF):
                line, col = _line_col_at(clean_text, esc_offset)
                raise YamlContractError("yaml-syntax", f"invalid Unicode scalar escape '\\U{hex_part}'", line=line, column=col, path=path, raw=f"\\U{hex_part}", source=source)
            i += 10
        elif nxt == "\r" and i + 2 < n and inner[i + 2] == "\n":
            i += 3
        else:
            i += 2

    if not has_surrogate_pair:
        return pyyaml_value
    out, j, m = [], 0, len(pyyaml_value)
    while j < m:
        cp = ord(pyyaml_value[j])
        if 0xD800 <= cp <= 0xDBFF and j + 1 < m and 0xDC00 <= ord(pyyaml_value[j + 1]) <= 0xDFFF:
            out.append(chr(0x10000 + ((cp - 0xD800) << 10) + (ord(pyyaml_value[j + 1]) - 0xDC00)))
            j += 2
            continue
        out.append(pyyaml_value[j])
        j += 1
    return "".join(out)


def _safe_int(clean: str, base: int) -> int | None:
    if len(clean) > _MAX_SUGGESTION_DIGITS:
        return None
    try:
        return int(clean, base)
    except ValueError:
        return None


def _short_raw(raw: str) -> str:
    return raw if len(raw) <= 64 else raw[:61] + "..."


def _check_forbidden_number_spelling(
    val: str, *, raw: str, line: int, column: int, path: str, source: str | None
) -> None:
    shown = _short_raw(raw)

    def _fail(msg: str) -> None:
        raise YamlContractError("yaml-number-spelling", msg, line=line, column=column, path=path, raw=raw, source=source)

    if _NON_FINITE_RE.fullmatch(val) is not None:
        _fail(f"non-finite float '{shown}' is not allowed; quote it as \"{shown}\" if intended as a string")
    if _OCTAL_RE.fullmatch(val) is not None:
        dec = _safe_int(val.replace("_", ""), 8)
        _fail(f"octal '{shown}' is unsupported." + (f" Write {dec}." if dec is not None else " Write a decimal integer."))
    if _BINARY_RE.fullmatch(val) is not None:
        dec = _safe_int(val.replace("_", ""), 2)
        if dec is None:
            _fail(f"binary '{shown}' is unsupported. Write a decimal or 0x hexadecimal integer.")
        _fail(f"binary '{shown}' is unsupported. Write {f'{dec} or 0x{dec:X}' if dec >= 0 else dec}.")
    if _BROAD_HEX_RE.fullmatch(val) is not None and _VALID_HEX_RE.fullmatch(val) is None:
        clean = val.replace("_", "")
        if val[0] in ("+", "-"):
            dec = _safe_int(clean, 16)
            _fail(f"signed hexadecimal '{shown}' is unsupported." + (f" Write decimal {dec}." if dec is not None else " Write a decimal integer."))
        hint = f" Write 0x{clean[2:]}." if len(clean) <= _MAX_SUGGESTION_DIGITS else ""
        _fail((f"digit separator '_' in '{shown}'" if "_" in val else f"uppercase hexadecimal prefix in '{shown}'") + f" is unsupported.{hint}")
    if _LEADING_ZERO_DEC_RE.fullmatch(val) is not None:
        clean = val.replace("_", "")
        if "." in clean or "e" in clean or "E" in clean:
            stripped = re.sub(r"^([+-]?)0+([0-9])", r"\1\2", clean)
            _fail(f"leading-zero number '{shown}' is not allowed." + (f" Write {stripped}." if len(stripped) <= _MAX_SUGGESTION_DIGITS else ""))
        elif re.fullmatch(r"^[+-]?0+$", clean):
            _fail(f"leading-zero integer '{shown}' is not allowed. Write 0.")
        elif re.fullmatch(r"^[+-]?0[0-7]+$", clean):
            dec, oct_v = _safe_int(clean, 10), _safe_int(clean, 8)
            if dec is not None and oct_v is not None and dec != oct_v:
                _fail(f"'{shown}' is ambiguous. Write {dec} for decimal or {oct_v} for octal.")
            _fail(f"leading-zero integer '{shown}' is not allowed." + (f" Write {dec}." if dec is not None else ""))
        else:
            dec = _safe_int(clean, 10)
            _fail(f"leading-zero integer '{shown}' is not allowed." + (f" Write {dec}." if dec is not None else ""))
    if "_" in val and (_UNDERSCORE_INT_RE.fullmatch(val) is not None or _UNDERSCORE_FLOAT_RE.fullmatch(val) is not None):
        cleaned = val.replace("_", "")
        _fail(f"digit separator '_' in '{shown}' is unsupported." + (f" Write {cleaned}." if len(cleaned) <= _MAX_SUGGESTION_DIGITS else ""))


def resolve_plain_scalar(
    value: str, *, raw: str | None = None, line: int = 1, column: int = 1, path: str = "", source: str | None = None
) -> YamlNode:
    """Resolve an unquoted plain scalar according to the vehicle-sil YAML 1.2 Core contract."""
    raw_text = value if raw is None else raw
    _check_forbidden_number_spelling(value, raw=raw_text, line=line, column=column, path=path, source=source)

    if value in _NULL_TOKENS:
        return YamlNode("null", None, raw_text, False, line, column, path)
    if value in _TRUE_TOKENS:
        return YamlNode("bool", True, raw_text, False, line, column, path)
    if value in _FALSE_TOKENS:
        return YamlNode("bool", False, raw_text, False, line, column, path)
    if _VALID_DEC_INT_RE.fullmatch(value) is not None:
        if len(value.lstrip("+-")) > _MAX_INT_DECIMAL_DIGITS:
            raise YamlContractError("yaml-limit", f"integer literal exceeds {_MAX_INT_DECIMAL_DIGITS} digits", line=line, column=column, path=path, raw=_short_raw(raw_text), source=source)
        return YamlNode("int", int(value, 10), raw_text, False, line, column, path)
    if _VALID_HEX_RE.fullmatch(value) is not None:
        if len(value) - 2 > _MAX_HEX_DIGITS:
            raise YamlContractError("yaml-limit", f"hexadecimal integer exceeds {_MAX_HEX_DIGITS} hex digits", line=line, column=column, path=path, raw=_short_raw(raw_text), source=source)
        return YamlNode("int", int(value, 16), raw_text, False, line, column, path)
    if _VALID_REAL_RE.fullmatch(value) is not None:
        flt = float(value)
        if not math.isfinite(flt):
            raise YamlContractError("yaml-number-range", f"real literal '{_short_raw(raw_text)}' overflows IEEE 754 double", line=line, column=column, path=path, raw=raw_text, source=source)
        if flt == 0.0 and any(ch in "123456789" for ch in re.split(r"[eE]", value, maxsplit=1)[0]):
            raise YamlContractError("yaml-number-range", f"non-zero real literal '{_short_raw(raw_text)}' underflows to 0.0 in IEEE 754 double", line=line, column=column, path=path, raw=raw_text, source=source)
        return YamlNode("real", flt, raw_text, False, line, column, path)
    return YamlNode("string", value, raw_text, False, line, column, path)


def _make_single_pass_loader(
    yaml_mod: Any, clean_text: str, *, source: str | None, max_depth: int | None, max_nodes: int | None, max_scalar_length: int | None
) -> Any:
    """Create a pure `SafeLoader` subclass that validates tokens inline during single-pass parsing."""
    flow_starts = (yaml_mod.FlowMappingStartToken, yaml_mod.FlowSequenceStartToken)
    flow_ends = (yaml_mod.FlowMappingEndToken, yaml_mod.FlowSequenceEndToken)
    block_starts = (yaml_mod.BlockMappingStartToken, yaml_mod.BlockSequenceStartToken)

    class _ContractLoader(yaml_mod.SafeLoader):
        def __init__(self, stream: str) -> None:
            self._seen_yaml_directive = False
            self._pending_directive: str | None = None
            self._doc_end_count = self._flow_depth = self._tok_depth = self._tok_nodes = 0
            super().__init__(stream)

        def get_token(self) -> Any:
            tok = super().get_token()
            if tok is not None:
                self._validate_token(tok)
            return tok

        def _validate_token(self, tok: Any) -> None:
            sm, em = tok.start_mark, tok.end_mark
            line, col = _mark_pos(sm)
            if isinstance(tok, yaml_mod.DirectiveToken):
                raw_dir = clean_text[sm.index : em.index]
                if tok.name == "YAML":
                    if self._seen_yaml_directive:
                        raise YamlContractError("yaml-version", "duplicate %YAML directive is not allowed", line=line, column=col, raw=raw_dir, source=source)
                    if tok.value != (1, 2) or not is_valid_yaml_12_directive(raw_dir):
                        raise YamlContractError("yaml-version", f"unsupported YAML version directive {raw_dir!r}; only '%YAML 1.2' (or no directive) is supported", line=line, column=col, raw=raw_dir, source=source)
                    self._seen_yaml_directive, self._pending_directive = True, raw_dir
                elif tok.name == "TAG":
                    raise YamlContractError("yaml-syntax", f"explicit %TAG directive {raw_dir!r} is not allowed", line=line, column=col, raw=raw_dir, source=source)
                else:
                    raise YamlContractError("yaml-version", f"unknown YAML directive '%{tok.name}' is not allowed", line=line, column=col, raw=raw_dir, source=source)
            elif isinstance(tok, yaml_mod.DocumentStartToken):
                self._pending_directive = None
            elif self._pending_directive is not None and not isinstance(tok, yaml_mod.StreamStartToken):
                raise YamlContractError("yaml-version", "'%YAML 1.2' directive must be followed by '---'", line=line, column=col, raw=self._pending_directive, source=source)
            elif isinstance(tok, yaml_mod.DocumentEndToken):
                self._doc_end_count += 1
                if self._doc_end_count > 1:
                    raise YamlContractError("yaml-syntax", "multiple document-end ('...') markers are not allowed", line=line, column=col, raw="...", source=source)
            elif isinstance(tok, flow_starts + block_starts):
                if isinstance(tok, flow_starts):
                    self._flow_depth += 1
                self._tok_depth += 1
                self._tok_nodes += 1
                if max_depth is not None and self._tok_depth > max_depth:
                    raise YamlContractError("yaml-limit", f"YAML nesting exceeds maximum depth of {max_depth}", line=line, column=col, source=source)
                if max_nodes is not None and self._tok_nodes > max_nodes:
                    raise YamlContractError("yaml-limit", f"YAML document exceeds maximum of {max_nodes} nodes", line=line, column=col, source=source)
            elif isinstance(tok, flow_ends + (yaml_mod.BlockEndToken,)):
                if isinstance(tok, flow_ends):
                    self._flow_depth = max(0, self._flow_depth - 1)
                self._tok_depth = max(0, self._tok_depth - 1)
            elif isinstance(tok, yaml_mod.AnchorToken):
                raise YamlContractError("yaml-syntax", f"YAML anchor '&{tok.value}' is not allowed", line=line, column=col, raw=f"&{tok.value}", source=source)
            elif isinstance(tok, yaml_mod.AliasToken):
                raise YamlContractError("yaml-syntax", f"YAML alias '*{tok.value}' is not allowed", line=line, column=col, raw=f"*{tok.value}", source=source)
            elif isinstance(tok, yaml_mod.TagToken):
                raw_tag = clean_text[sm.index : em.index]
                raise YamlContractError("yaml-syntax", f"explicit YAML tag {raw_tag!r} is not allowed", line=line, column=col, raw=raw_tag, source=source)
            elif isinstance(tok, yaml_mod.KeyToken) and clean_text[sm.index : em.index] == "?":
                msg = (
                    "unquoted leading '?' or explicit key in flow collection is not allowed; quote the string (e.g. \"?...\") if literal"
                    if self._flow_depth > 0
                    else "explicit mapping keys ('?') are not supported"
                )
                raise YamlContractError("yaml-syntax", msg, line=line, column=col, raw="?", source=source)
            elif isinstance(tok, yaml_mod.ScalarToken):
                self._tok_nodes += 1
                if max_nodes is not None and self._tok_nodes > max_nodes:
                    raise YamlContractError("yaml-limit", f"YAML document exceeds maximum of {max_nodes} nodes", line=line, column=col, source=source)
                if max_scalar_length is not None and len(tok.value) > max_scalar_length * 2:
                    raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, source=source)
                if tok.plain and self._flow_depth > 0:
                    raw_tok = clean_text[sm.index : em.index]
                    if raw_tok.startswith(("?", ":")) or raw_tok == "-":
                        raise YamlContractError("yaml-syntax", f"unquoted scalar {raw_tok!r} in flow collection must be quoted", line=line, column=col, raw=raw_tok, source=source)
                if tok.style in ('"', "'") and em.index < len(clean_text) and clean_text[em.index] == "#":
                    end_line, end_col = _mark_pos(em)
                    raise YamlContractError("yaml-syntax", "comment '#' after quoted scalar must be preceded by whitespace", line=end_line, column=end_col, raw="#", source=source)

    return _ContractLoader(clean_text)


def parse_yaml(
    text: str | bytes,
    *,
    source: str | None = None,
    max_bytes: int | None = None,
    max_depth: int | None = None,
    max_nodes: int | None = None,
    max_scalar_length: int | None = None,
) -> YamlNode:
    """Parse UTF-8 YAML text in a single pass according to the vehicle-sil YAML 1.2 Core contract."""
    clean_text = _prescan_text(text, source=source, max_bytes=max_bytes)
    yaml_mod = _get_yaml_module(source)

    documents = nodes = 0
    root: YamlNode | None = None
    # Stack frames: ("seq", path, line, col, start_idx, style, items)
    #            or ("map", path, line, col, start_idx, style, mapping, key_nodes, [pending_key])
    stack: list[list[Any]] = []
    loader: Any = None

    def _current_path() -> tuple[str, bool]:
        if not stack:
            return "", False
        top = stack[-1]
        if top[0] == "seq":
            return format_path(top[1], len(top[6])), False
        return (top[1], True) if top[8] is None else (format_path(top[1], top[8].value), False)

    def _attach(node: YamlNode) -> None:
        nonlocal root
        if not stack:
            root = node
            return
        top = stack[-1]
        if top[0] == "seq":
            top[6].append(node)
            return
        if top[8] is None:
            if node.kind != "string":
                raise YamlContractError("yaml-type", f"mapping key must be a string, found {node.kind} {node.raw!r}; quote it as \"{node.raw}\" if intended as a string key", line=node.line, column=node.column, path=top[1], raw=node.raw, source=source)
            key_str: str = node.value
            key_path = format_path(top[1], key_str)
            if key_str == "<<":
                raise YamlContractError("yaml-syntax", "mapping key '<<' is reserved (YAML merge keys are not supported)", line=node.line, column=node.column, path=key_path, raw=node.raw, source=source)
            if key_str in top[7]:
                first = top[7][key_str]
                raise YamlContractError("yaml-duplicate-key", f"duplicate key {key_str!r} (first defined at line {first.line}, column {first.column})", line=node.line, column=node.column, path=key_path, raw=node.raw, first_line=first.line, first_column=first.column, source=source)
            top[8] = node
        else:
            key_node = top[8]
            top[6][key_node.value] = node
            top[7][key_node.value] = key_node
            top[8] = None

    try:
        loader = _make_single_pass_loader(
            yaml_mod, clean_text, source=source, max_depth=max_depth, max_nodes=max_nodes, max_scalar_length=max_scalar_length
        )
        while loader.check_event():
            ev = loader.get_event()
            sm, em = getattr(ev, "start_mark", None), getattr(ev, "end_mark", None)
            line, col = _mark_pos(sm)

            if isinstance(ev, (yaml_mod.StreamStartEvent, yaml_mod.StreamEndEvent, yaml_mod.DocumentEndEvent)):
                continue
            if isinstance(ev, yaml_mod.DocumentStartEvent):
                documents += 1
                if documents > 1:
                    raise YamlContractError("yaml-syntax", "expected a single YAML document, found a second document", line=line, column=col, raw="---", source=source)
                continue
            if isinstance(ev, (yaml_mod.SequenceEndEvent, yaml_mod.MappingEndEvent)):
                frame = stack.pop()
                raw_slice = clean_text[frame[4] : em.index] if em is not None else ""
                if frame[0] == "seq":
                    _attach(YamlNode("sequence", frame[6], raw_slice, False, frame[2], frame[3], frame[1], frame[5]))
                else:
                    _attach(YamlNode("mapping", frame[6], raw_slice, False, frame[2], frame[3], frame[1], frame[5], frame[7]))
                continue

            path, expecting_key = _current_path()
            nodes += 1
            if max_nodes is not None and nodes > max_nodes:
                raise YamlContractError("yaml-limit", f"YAML document exceeds maximum of {max_nodes} nodes", line=line, column=col, path=path, source=source)

            if isinstance(ev, (yaml_mod.SequenceStartEvent, yaml_mod.MappingStartEvent)):
                is_seq = isinstance(ev, yaml_mod.SequenceStartEvent)
                if expecting_key:
                    raise YamlContractError("yaml-syntax", f"mapping keys must be simple string scalars ({'sequence' if is_seq else 'mapping'} keys are not supported)", line=line, column=col, path=path, source=source)
                if max_depth is not None and len(stack) + 1 > max_depth:
                    raise YamlContractError("yaml-limit", f"YAML nesting exceeds maximum depth of {max_depth}", line=line, column=col, path=path, source=source)
                start_idx, style_name = (sm.index if sm is not None else 0), ("flow" if ev.flow_style else "block")
                stack.append(["seq", path, line, col, start_idx, style_name, []] if is_seq else ["map", path, line, col, start_idx, style_name, {}, {}, None])
            elif isinstance(ev, yaml_mod.ScalarEvent):
                start_idx = sm.index if sm is not None else 0
                raw = clean_text[start_idx : (em.index if em is not None else start_idx)]
                style = ev.style or ""
                decoded = decode_double_quoted_scalar(clean_text, start_idx, raw, ev.value, path=path, source=source) if style == '"' else ev.value
                if max_scalar_length is not None and len(decoded) > max_scalar_length:
                    raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, path=path, source=source)
                node = (
                    YamlNode("string", decoded, raw, True, line, col, path, style)
                    if style in ('"', "'", "|", ">")
                    else resolve_plain_scalar(decoded, raw=raw, line=line, column=col, path=path, source=source)
                )
                _attach(node)
    except YamlContractError:
        raise
    except yaml_mod.reader.ReaderError as exc:
        line, col = _line_col_at(clean_text, getattr(exc, "position", 0))
        ch, reason = getattr(exc, "character", None), getattr(exc, "reason", str(exc))
        raise YamlContractError("yaml-syntax", f"unacceptable character U+{ch:04X}: {reason}" if isinstance(ch, int) else str(exc), line=line, column=col, source=source) from None
    except yaml_mod.MarkedYAMLError as exc:
        line, col = _mark_pos(exc.problem_mark or exc.context_mark)
        saw_dir = bool(loader is not None and (loader._pending_directive is not None or loader._seen_yaml_directive))
        raise YamlContractError(_classify_yaml_error_code(exc, saw_directive=saw_dir), exc.problem or str(exc), line=line, column=col, source=source) from None
    except yaml_mod.YAMLError as exc:
        raise YamlContractError("yaml-syntax", str(exc), source=source) from None
    except ValueError as exc:
        line, col = _mark_pos(loader.get_mark() if loader is not None else None)
        raise YamlContractError("yaml-syntax", f"invalid escape sequence in YAML scalar: {exc}", line=line, column=col, source=source) from None

    return root if root is not None else YamlNode("null", None, "", False, 1, 1, "")
