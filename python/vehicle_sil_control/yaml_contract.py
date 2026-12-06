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

_FORBIDDEN_RAW_RE = re.compile(r"[\x00\t\u0085\u2028\u2029\ud800-\udfff]|\r(?!\n)")
_YAML_12_DIRECTIVE_RE = re.compile(r"^%YAML[ ]+1\.2$")

_NON_FINITE_RE = re.compile(r"^(?:[+-]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$")
_OCTAL_RE = re.compile(r"^[+-]?0[oO][0-7_]*[0-7]$")
_BINARY_RE = re.compile(r"^[+-]?0[bB][01_]*[01]$")
_BROAD_HEX_RE = re.compile(r"^[+-]?0[xX][0-9a-fA-F_]*[0-9a-fA-F]$")
_VALID_HEX_RE = re.compile(r"^0x[0-9a-fA-F]+$")
_LEADING_ZERO_DEC_RE = re.compile(
    r"^[+-]?0[0-9_]*[0-9](?:\.(?:[0-9](?:[0-9_]*[0-9])?)?)?(?:[eE][+-]?[0-9](?:[0-9_]*[0-9])?)?$"
)
_UNDERSCORE_INT_RE = re.compile(r"^[+-]?[0-9][0-9_]*_[0-9_]*[0-9]$")
_UNDERSCORE_FLOAT_RE = re.compile(
    r"^[+-]?(?:[0-9][0-9_]*\.[0-9_]*(?:[eE][+-]?[0-9][0-9_]*)?"
    r"|\.[0-9_]*[0-9][0-9_]*(?:[eE][+-]?[0-9][0-9_]*)?"
    r"|[0-9][0-9_]*[eE][+-]?[0-9][0-9_]*)$"
)

_NULL_TOKENS = frozenset({"", "null", "Null", "NULL", "~"})
_TRUE_TOKENS = frozenset({"true", "True", "TRUE"})
_FALSE_TOKENS = frozenset({"false", "False", "FALSE"})
_VALID_DEC_INT_RE = re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$")
_VALID_REAL_RE = re.compile(
    r"^[+-]?(?:(?:0|[1-9][0-9]*)\.[0-9]*(?:[eE][+-]?[0-9]+)?"
    r"|\.[0-9]+(?:[eE][+-]?[0-9]+)?|(?:0|[1-9][0-9]*)[eE][+-]?[0-9]+)$"
)

_EXACT_DEC_STR_RE = re.compile(r"^[+-]?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$")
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
        self.code = code
        self.message = message
        self.line = line
        self.column = column
        self.path = path
        self.raw = raw
        self.first_line = first_line
        self.first_column = first_column
        self.source = source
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


def parse_exact_rational(node: YamlNode, *, source: str | None = None) -> Fraction:
    """Parse an exact finite `Fraction` from an `int`, `real`, or dedicated numeric/fraction string node."""
    if node.kind == "int":
        return Fraction(node.value)
    if node.kind == "real":
        return Fraction(node.raw)
    if node.kind == "string":
        frac_match = _EXACT_FRAC_STR_RE.fullmatch(node.value)
        if frac_match is not None:
            return Fraction(int(frac_match.group(1)), int(frac_match.group(2)))
        if _EXACT_DEC_STR_RE.fullmatch(node.value) is not None:
            return Fraction(node.value)
    raise YamlContractError(
        "yaml-type",
        f"expected a finite number or exact decimal/fraction string, found {node.kind} {node.raw!r}",
        line=node.line, column=node.column, path=node.path, raw=node.raw, source=source,
    )


def check_format_version(
    root: YamlNode,
    key: str,
    expected: int,
    *,
    legacy_versions: tuple[int, ...] = (),
    source: str | None = None,
) -> int:
    """Validate a required integer format version field on a root mapping node."""
    if root.kind != "mapping":
        raise YamlContractError(
            "yaml-type", f"expected a YAML mapping at document root, found {root.kind}",
            line=root.line, column=root.column, path=root.path, raw=root.raw, source=source,
        )
    if key not in root.value:
        raise YamlContractError(
            "yaml-format-version",
            f"missing required '{key}: {expected}' header; run tools/yaml_migrate_check.py to inspect legacy files before upgrading",
            line=root.line, column=root.column, path=key, source=source,
        )
    ver_node: YamlNode = root.value[key]
    if ver_node.kind != "int":
        raise YamlContractError(
            "yaml-format-version",
            f"expected integer {expected} for '{key}', found {ver_node.kind} {ver_node.raw!r}",
            line=ver_node.line, column=ver_node.column, path=ver_node.path, raw=ver_node.raw, source=source,
        )
    if ver_node.value == expected:
        return ver_node.value
    if ver_node.value in legacy_versions:
        raise YamlContractError(
            "yaml-format-version",
            f"legacy format '{key}: {ver_node.value}' is not supported by this version (expected {expected}); "
            "run tools/yaml_migrate_check.py to check for value or type changes before updating the version",
            line=ver_node.line, column=ver_node.column, path=ver_node.path, raw=ver_node.raw, source=source,
        )
    raise YamlContractError(
        "yaml-format-version",
        f"unsupported '{key}: {ver_node.value}' (expected {expected})",
        line=ver_node.line, column=ver_node.column, path=ver_node.path, raw=ver_node.raw, source=source,
    )


def _line_col_at(text: str, index: int) -> tuple[int, int]:
    """Return 1-based `(line, Unicode scalar column)` at character offset `index` in `text`."""
    prefix = text[:index]
    return prefix.count("\n") + 1, len(prefix) - prefix.rfind("\n")


def _mark_pos(mark: Any) -> tuple[int, int]:
    return (1, 1) if mark is None else (int(mark.line) + 1, int(mark.column) + 1)


def _classify_yaml_error_code(exc: Any, *, saw_directive: bool = False) -> str:
    combined = f"{getattr(exc, 'context', '') or ''} {getattr(exc, 'problem', '') or ''}".lower()
    if "directive" in combined or (saw_directive and "expected '<document start>'" in combined):
        return "yaml-version"
    return "yaml-syntax"


def _prescan_text(text: str | bytes, *, source: str | None, max_bytes: int | None) -> str:
    """Validate UTF-8, byte budget, line endings, and forbidden raw characters; strip one leading BOM."""
    if isinstance(text, bytes):
        if max_bytes is not None and len(text) > max_bytes:
            raise YamlContractError(
                "yaml-limit", f"YAML input exceeds maximum size of {max_bytes} bytes ({len(text)} bytes)",
                source=source,
            )
        try:
            decoded = text.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise YamlContractError("yaml-syntax", f"input is not valid UTF-8 (byte {exc.start})", source=source) from None
    elif isinstance(text, str):
        decoded = text
    else:
        raise TypeError(f"expected str or bytes, got {type(text).__name__}")

    clean = decoded[1:] if decoded.startswith("\ufeff") else decoded

    match = _FORBIDDEN_RAW_RE.search(clean)
    if match is not None:
        ch = match.group(0)
        line, col = _line_col_at(clean, match.start())
        cp = ord(ch)
        if ch == "\t":
            msg = "raw tab characters are not allowed; use spaces for indentation or '\\t' inside double quotes"
        elif ch == "\x00":
            msg = "NUL byte (U+0000) is not allowed in YAML input"
        elif ch == "\r":
            msg = "standalone CR (U+000D) line ending is not allowed; use LF or CRLF"
        elif ch in ("\u0085", "\u2028", "\u2029"):
            names = {"\u0085": "NEL (U+0085)", "\u2028": "LS (U+2028)", "\u2029": "PS (U+2029)"}
            msg = f"raw {names[ch]} line break character is not allowed; use '\\u{cp:04X}' inside double quotes if literal data is intended"
        else:
            msg = f"lone UTF-16 surrogate (U+{cp:04X}) is not allowed in UTF-8 YAML input"
        raise YamlContractError("yaml-syntax", msg, line=line, column=col, raw=repr(ch), source=source)

    if isinstance(text, str) and max_bytes is not None:
        byte_len = len(decoded.encode("utf-8"))
        if byte_len > max_bytes:
            raise YamlContractError(
                "yaml-limit", f"YAML input exceeds maximum size of {max_bytes} bytes ({byte_len} bytes)",
                source=source,
            )
    return clean


def _get_yaml_module(source: str | None) -> Any:
    """Lazily import PyYAML (`yaml`). Always uses pure `yaml.SafeLoader`."""
    try:
        import yaml  # type: ignore[import-untyped]
    except ImportError as exc:  # pragma: no cover - exercised under python -S without PyYAML
        raise YamlContractError(
            "yaml-unavailable", "YAML parsing requires PyYAML (`pip install pyyaml` or `uv sync`)", source=source
        ) from exc
    return yaml


def _scan_tokens(
    yaml_mod: Any,
    clean_text: str,
    *,
    source: str | None,
    max_depth: int | None,
    max_nodes: int | None,
    max_scalar_length: int | None,
) -> None:
    """Validate directives, anchors, aliases, tags, explicit keys, flow indicators, and early budgets."""
    loader = yaml_mod.SafeLoader(clean_text)
    seen_yaml_directive = False
    pending_directive: tuple[int, int, str] | None = None
    doc_end_count = 0
    flow_depth = 0
    depth = 0
    approx_nodes = 0

    def _check_limits(line: int, col: int, *, check_depth: bool = False) -> None:
        if check_depth and max_depth is not None and depth > max_depth:
            raise YamlContractError("yaml-limit", f"YAML nesting exceeds maximum depth of {max_depth}", line=line, column=col, source=source)
        if max_nodes is not None and approx_nodes > max_nodes:
            raise YamlContractError("yaml-limit", f"YAML document exceeds maximum of {max_nodes} nodes", line=line, column=col, source=source)

    try:
        while loader.check_token():
            tok = loader.get_token()
            sm, em = tok.start_mark, tok.end_mark
            line, col = _mark_pos(sm)

            if isinstance(tok, yaml_mod.DirectiveToken):
                raw_dir = clean_text[sm.index : em.index]
                if tok.name == "YAML":
                    if seen_yaml_directive:
                        raise YamlContractError("yaml-version", "duplicate %YAML directive is not allowed", line=line, column=col, raw=raw_dir, source=source)
                    if tok.value != (1, 2) or _YAML_12_DIRECTIVE_RE.fullmatch(raw_dir) is None:
                        raise YamlContractError(
                            "yaml-version", f"unsupported YAML version directive {raw_dir!r}; only '%YAML 1.2' (or no directive) is supported",
                            line=line, column=col, raw=raw_dir, source=source,
                        )
                    seen_yaml_directive = True
                    pending_directive = (line, col, raw_dir)
                elif tok.name == "TAG":
                    raise YamlContractError("yaml-syntax", f"explicit %TAG directive {raw_dir!r} is not allowed", line=line, column=col, raw=raw_dir, source=source)
                else:
                    raise YamlContractError("yaml-version", f"unknown YAML directive '%{tok.name}' is not allowed", line=line, column=col, raw=raw_dir, source=source)
            elif isinstance(tok, yaml_mod.DocumentStartToken):
                pending_directive = None
            elif pending_directive is not None and not isinstance(tok, yaml_mod.StreamStartToken):
                raise YamlContractError("yaml-version", "'%YAML 1.2' directive must be followed by '---'", line=line, column=col, raw=pending_directive[2], source=source)
            elif isinstance(tok, yaml_mod.DocumentEndToken):
                doc_end_count += 1
                if doc_end_count > 1:
                    raise YamlContractError("yaml-syntax", "multiple document-end ('...') markers are not allowed", line=line, column=col, raw="...", source=source)
            elif isinstance(tok, (yaml_mod.FlowMappingStartToken, yaml_mod.FlowSequenceStartToken)):
                flow_depth += 1
                depth += 1
                approx_nodes += 1
                _check_limits(line, col, check_depth=True)
            elif isinstance(tok, (yaml_mod.FlowMappingEndToken, yaml_mod.FlowSequenceEndToken)):
                flow_depth = max(0, flow_depth - 1)
                depth = max(0, depth - 1)
            elif isinstance(tok, (yaml_mod.BlockMappingStartToken, yaml_mod.BlockSequenceStartToken)):
                depth += 1
                approx_nodes += 1
                _check_limits(line, col, check_depth=True)
            elif isinstance(tok, yaml_mod.BlockEndToken):
                depth = max(0, depth - 1)
            elif isinstance(tok, yaml_mod.AnchorToken):
                raise YamlContractError("yaml-syntax", f"YAML anchor '&{tok.value}' is not allowed", line=line, column=col, raw=f"&{tok.value}", source=source)
            elif isinstance(tok, yaml_mod.AliasToken):
                raise YamlContractError("yaml-syntax", f"YAML alias '*{tok.value}' is not allowed", line=line, column=col, raw=f"*{tok.value}", source=source)
            elif isinstance(tok, yaml_mod.TagToken):
                raw_tag = clean_text[sm.index : em.index]
                raise YamlContractError("yaml-syntax", f"explicit YAML tag {raw_tag!r} is not allowed", line=line, column=col, raw=raw_tag, source=source)
            elif isinstance(tok, yaml_mod.KeyToken):
                if clean_text[sm.index : em.index] == "?":
                    msg = (
                        "unquoted leading '?' or explicit key in flow collection is not allowed; quote the string (e.g. \"?...\") if literal"
                        if flow_depth > 0
                        else "explicit mapping keys ('?') are not supported"
                    )
                    raise YamlContractError("yaml-syntax", msg, line=line, column=col, raw="?", source=source)
            elif isinstance(tok, yaml_mod.ScalarToken):
                approx_nodes += 1
                _check_limits(line, col)
                if max_scalar_length is not None and len(tok.value) > max_scalar_length * 2:
                    raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, source=source)
                if tok.plain and flow_depth > 0:
                    raw_tok = clean_text[sm.index : em.index]
                    if raw_tok.startswith(("?", ":")) or raw_tok == "-":
                        raise YamlContractError("yaml-syntax", f"unquoted scalar {raw_tok!r} in flow collection must be quoted", line=line, column=col, raw=raw_tok, source=source)
    except YamlContractError:
        raise
    except yaml_mod.MarkedYAMLError as exc:
        line, col = _mark_pos(exc.problem_mark or exc.context_mark)
        code = _classify_yaml_error_code(exc, saw_directive=pending_directive is not None or seen_yaml_directive)
        raise YamlContractError(code, exc.problem or str(exc), line=line, column=col, source=source) from None
    except yaml_mod.YAMLError as exc:
        raise YamlContractError("yaml-syntax", str(exc), source=source) from None
    except ValueError as exc:
        line, col = _mark_pos(loader.get_mark())
        raise YamlContractError("yaml-syntax", f"invalid escape sequence in YAML scalar: {exc}", line=line, column=col, source=source) from None


def _validate_and_decode_double_quoted(
    clean_text: str,
    start_index: int,
    raw: str,
    pyyaml_value: str,
    *,
    path: str,
    source: str | None,
) -> str:
    """Validate escapes in a double-quoted scalar and combine valid UTF-16 surrogate pairs."""
    if not (len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"'):
        return pyyaml_value

    inner = raw[1:-1]
    n = len(inner)
    i = 0
    has_surrogate_pair = False

    while i < n:
        if inner[i] != "\\":
            i += 1
            continue
        esc_offset = start_index + 1 + i
        if i + 1 >= n:
            break
        nxt = inner[i + 1]
        if nxt == "x" and i + 4 <= n:
            hex_part = inner[i + 2 : i + 4]
            val = int(hex_part, 16)
            if val >= 0x80:
                line, col = _line_col_at(clean_text, esc_offset)
                raise YamlContractError(
                    "yaml-syntax",
                    f"active \\x80..\\xFF escape '\\x{hex_part}' in double-quoted string is not allowed; use UTF-8 directly or '\\u{val:04X}'",
                    line=line, column=col, path=path, raw=f"\\x{hex_part}", source=source,
                )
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

    out: list[str] = []
    j, m = 0, len(pyyaml_value)
    while j < m:
        cp = ord(pyyaml_value[j])
        if 0xD800 <= cp <= 0xDBFF and j + 1 < m:
            lo = ord(pyyaml_value[j + 1])
            if 0xDC00 <= lo <= 0xDFFF:
                out.append(chr(0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00)))
                j += 2
                continue
        out.append(pyyaml_value[j])
        j += 1
    return "".join(out)


def _check_forbidden_number_spelling(
    val: str, *, raw: str, line: int, column: int, path: str, source: str | None
) -> None:
    """Reject ambiguous or unsupported unquoted numeric spellings before Core type resolution."""
    def _fail(msg: str) -> None:
        raise YamlContractError("yaml-number-spelling", msg, line=line, column=column, path=path, raw=raw, source=source)

    if _NON_FINITE_RE.fullmatch(val) is not None:
        _fail(f"non-finite float '{raw}' is not allowed; quote it as \"{raw}\" if intended as a string")
    if _OCTAL_RE.fullmatch(val) is not None:
        _fail(f"octal '{raw}' is unsupported. Write {int(val.replace('_', ''), 8)}.")
    if _BINARY_RE.fullmatch(val) is not None:
        dec = int(val.replace("_", ""), 2)
        suggestion = f"{dec} or 0x{dec:X}" if dec >= 0 else f"{dec}"
        _fail(f"binary '{raw}' is unsupported. Write {suggestion}.")
    if _BROAD_HEX_RE.fullmatch(val) is not None and _VALID_HEX_RE.fullmatch(val) is None:
        clean = val.replace("_", "")
        if val[0] in ("+", "-"):
            _fail(f"signed hexadecimal '{raw}' is unsupported. Write decimal {int(clean, 16)}.")
        elif "_" in val:
            _fail(f"digit separator '_' in '{raw}' is unsupported. Write 0x{clean[2:]}.")
        else:
            _fail(f"uppercase hexadecimal prefix in '{raw}' is unsupported. Write 0x{clean[2:]}.")
    if _LEADING_ZERO_DEC_RE.fullmatch(val) is not None:
        clean = val.replace("_", "")
        if "." in clean or "e" in clean or "E" in clean:
            stripped = re.sub(r"^([+-]?)0+([0-9])", r"\1\2", clean)
            _fail(f"leading-zero number '{raw}' is not allowed. Write {stripped}.")
        elif re.fullmatch(r"^[+-]?0+$", clean):
            _fail(f"leading-zero integer '{raw}' is not allowed. Write 0.")
        elif re.fullmatch(r"^[+-]?0[0-7]+$", clean):
            _fail(f"'{raw}' is ambiguous. Write {int(clean, 10)} for decimal or {int(clean, 8)} for octal.")
        else:
            _fail(f"leading-zero integer '{raw}' is not allowed. Write {int(clean, 10)}.")
    if "_" in val and (_UNDERSCORE_INT_RE.fullmatch(val) is not None or _UNDERSCORE_FLOAT_RE.fullmatch(val) is not None):
        _fail(f"digit separator '_' in '{raw}' is unsupported. Write {val.replace('_', '')}.")


def _resolve_plain_scalar(
    val: str, *, raw: str, line: int, column: int, path: str, source: str | None
) -> YamlNode:
    """Resolve an unquoted plain scalar according to the vehicle-sil YAML 1.2 Core contract."""
    _check_forbidden_number_spelling(val, raw=raw, line=line, column=column, path=path, source=source)

    if val in _NULL_TOKENS:
        return YamlNode(kind="null", value=None, raw=raw, quoted=False, line=line, column=column, path=path)
    if val in _TRUE_TOKENS:
        return YamlNode(kind="bool", value=True, raw=raw, quoted=False, line=line, column=column, path=path)
    if val in _FALSE_TOKENS:
        return YamlNode(kind="bool", value=False, raw=raw, quoted=False, line=line, column=column, path=path)

    if _VALID_DEC_INT_RE.fullmatch(val) is not None or _VALID_HEX_RE.fullmatch(val) is not None:
        base = 16 if val.startswith("0x") else 10
        try:
            int_val = int(val, base)
        except ValueError as exc:
            raise YamlContractError("yaml-limit", f"integer literal exceeds conversion digit limit: {exc}", line=line, column=column, path=path, raw=raw, source=source) from None
        return YamlNode(kind="int", value=int_val, raw=raw, quoted=False, line=line, column=column, path=path)

    if _VALID_REAL_RE.fullmatch(val) is not None:
        flt = float(val)
        if not math.isfinite(flt):
            raise YamlContractError("yaml-number-range", f"real literal '{raw}' overflows IEEE 754 double", line=line, column=column, path=path, raw=raw, source=source)
        mantissa = re.split(r"[eE]", val, maxsplit=1)[0]
        if flt == 0.0 and any(ch in "123456789" for ch in mantissa):
            raise YamlContractError("yaml-number-range", f"non-zero real literal '{raw}' underflows to 0.0 in IEEE 754 double", line=line, column=column, path=path, raw=raw, source=source)
        return YamlNode(kind="real", value=flt, raw=raw, quoted=False, line=line, column=column, path=path)

    return YamlNode(kind="string", value=val, raw=raw, quoted=False, line=line, column=column, path=path)


@dataclass
class _SeqFrame:
    path: str
    line: int
    column: int
    start_index: int
    style: str
    items: list[YamlNode]


@dataclass
class _MapFrame:
    path: str
    line: int
    column: int
    start_index: int
    style: str
    mapping: dict[str, YamlNode]
    key_nodes: dict[str, YamlNode]
    pending_key: YamlNode | None = None


def parse_yaml(
    text: str | bytes,
    *,
    source: str | None = None,
    max_bytes: int | None = None,
    max_depth: int | None = None,
    max_nodes: int | None = None,
    max_scalar_length: int | None = None,
) -> YamlNode:
    """Parse UTF-8 YAML text according to the vehicle-sil YAML 1.2 Core contract.

    Always uses PyYAML's pure `SafeLoader` (`CSafeLoader` is never used). Optional budget limits
    (`max_bytes`, `max_depth`, `max_nodes`, `max_scalar_length`) are enforced before constructing
    a full document tree.
    """
    clean_text = _prescan_text(text, source=source, max_bytes=max_bytes)
    yaml_mod = _get_yaml_module(source)

    _scan_tokens(
        yaml_mod, clean_text, source=source,
        max_depth=max_depth, max_nodes=max_nodes, max_scalar_length=max_scalar_length,
    )

    loader = yaml_mod.SafeLoader(clean_text)
    documents = 0
    nodes = 0
    root: YamlNode | None = None
    stack: list[_SeqFrame | _MapFrame] = []

    def _current_path() -> tuple[str, bool]:
        if not stack:
            return "", False
        top = stack[-1]
        if isinstance(top, _SeqFrame):
            return format_path(top.path, len(top.items)), False
        if top.pending_key is None:
            return top.path, True
        return format_path(top.path, top.pending_key.value), False

    def _attach(node: YamlNode) -> None:
        nonlocal root
        if not stack:
            root = node
            return
        top = stack[-1]
        if isinstance(top, _SeqFrame):
            top.items.append(node)
            return
        if top.pending_key is None:
            if node.kind != "string":
                raise YamlContractError(
                    "yaml-type",
                    f"mapping key must be a string, found {node.kind} {node.raw!r}; quote it as \"{node.raw}\" if intended as a string key",
                    line=node.line, column=node.column, path=top.path, raw=node.raw, source=source,
                )
            key_str: str = node.value
            key_path = format_path(top.path, key_str)
            if key_str == "<<":
                raise YamlContractError(
                    "yaml-syntax", "mapping key '<<' is reserved (YAML merge keys are not supported)",
                    line=node.line, column=node.column, path=key_path, raw=node.raw, source=source,
                )
            if key_str in top.key_nodes:
                first = top.key_nodes[key_str]
                raise YamlContractError(
                    "yaml-duplicate-key",
                    f"duplicate key {key_str!r} (first defined at line {first.line}, column {first.column})",
                    line=node.line, column=node.column, path=key_path, raw=node.raw,
                    first_line=first.line, first_column=first.column, source=source,
                )
            top.pending_key = node
        else:
            key_node = top.pending_key
            top.mapping[key_node.value] = node
            top.key_nodes[key_node.value] = key_node
            top.pending_key = None

    try:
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
                if ev.version is not None and ev.version != (1, 2):
                    raise YamlContractError("yaml-version", f"unsupported YAML version {ev.version[0]}.{ev.version[1]}; only YAML 1.2 is supported", line=line, column=col, source=source)
                if ev.tags:
                    raise YamlContractError("yaml-syntax", "explicit %TAG directives are not allowed", line=line, column=col, source=source)
                continue
            if isinstance(ev, yaml_mod.AliasEvent):
                raise YamlContractError("yaml-syntax", f"YAML alias '*{ev.anchor}' is not allowed", line=line, column=col, raw=f"*{ev.anchor}", source=source)
            if isinstance(ev, yaml_mod.SequenceEndEvent):
                frame = stack.pop()
                assert isinstance(frame, _SeqFrame)
                _attach(YamlNode("sequence", frame.items, clean_text[frame.start_index : em.index] if em else "", False, frame.line, frame.column, frame.path, frame.style))
                continue
            if isinstance(ev, yaml_mod.MappingEndEvent):
                frame = stack.pop()
                assert isinstance(frame, _MapFrame)
                _attach(YamlNode("mapping", frame.mapping, clean_text[frame.start_index : em.index] if em else "", False, frame.line, frame.column, frame.path, frame.style, frame.key_nodes))
                continue

            path, expecting_key = _current_path()
            if getattr(ev, "anchor", None):
                raise YamlContractError("yaml-syntax", f"YAML anchor '&{ev.anchor}' is not allowed", line=line, column=col, path=path, raw=f"&{ev.anchor}", source=source)
            if getattr(ev, "tag", None) is not None:
                raise YamlContractError("yaml-syntax", f"explicit YAML tag {ev.tag!r} is not allowed", line=line, column=col, path=path, raw=str(ev.tag), source=source)

            nodes += 1
            if max_nodes is not None and nodes > max_nodes:
                raise YamlContractError("yaml-limit", f"YAML document exceeds maximum of {max_nodes} nodes", line=line, column=col, path=path, source=source)

            if isinstance(ev, (yaml_mod.SequenceStartEvent, yaml_mod.MappingStartEvent)):
                kind_name = "sequence" if isinstance(ev, yaml_mod.SequenceStartEvent) else "mapping"
                if expecting_key:
                    raise YamlContractError("yaml-syntax", f"mapping keys must be simple string scalars ({kind_name} keys are not supported)", line=line, column=col, path=path, source=source)
                if max_depth is not None and len(stack) + 1 > max_depth:
                    raise YamlContractError("yaml-limit", f"YAML nesting exceeds maximum depth of {max_depth}", line=line, column=col, path=path, source=source)
                start_idx = sm.index if sm is not None else 0
                style_name = "flow" if ev.flow_style else "block"
                if isinstance(ev, yaml_mod.SequenceStartEvent):
                    stack.append(_SeqFrame(path, line, col, start_idx, style_name, []))
                else:
                    stack.append(_MapFrame(path, line, col, start_idx, style_name, {}, {}))
            elif isinstance(ev, yaml_mod.ScalarEvent):
                start_idx = sm.index if sm is not None else 0
                end_idx = em.index if em is not None else start_idx
                raw = clean_text[start_idx:end_idx]
                style = ev.style or ""
                if style == '"':
                    decoded = _validate_and_decode_double_quoted(clean_text, start_idx, raw, ev.value, path=path, source=source)
                    if max_scalar_length is not None and len(decoded) > max_scalar_length:
                        raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, path=path, source=source)
                    node = YamlNode("string", decoded, raw, True, line, col, path, style)
                elif style in ("'", "|", ">"):
                    if max_scalar_length is not None and len(ev.value) > max_scalar_length:
                        raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, path=path, source=source)
                    node = YamlNode("string", ev.value, raw, True, line, col, path, style)
                else:
                    if max_scalar_length is not None and len(ev.value) > max_scalar_length:
                        raise YamlContractError("yaml-limit", f"scalar exceeds maximum length of {max_scalar_length} characters", line=line, column=col, path=path, source=source)
                    node = _resolve_plain_scalar(ev.value, raw=raw, line=line, column=col, path=path, source=source)
                _attach(node)
    except YamlContractError:
        raise
    except yaml_mod.MarkedYAMLError as exc:
        line, col = _mark_pos(exc.problem_mark or exc.context_mark)
        raise YamlContractError(_classify_yaml_error_code(exc), exc.problem or str(exc), line=line, column=col, source=source) from None
    except yaml_mod.YAMLError as exc:
        raise YamlContractError("yaml-syntax", str(exc), source=source) from None
    except ValueError as exc:
        line, col = _mark_pos(loader.get_mark())
        raise YamlContractError("yaml-syntax", f"invalid escape sequence in YAML scalar: {exc}", line=line, column=col, source=source) from None

    return root if root is not None else YamlNode("null", None, "", False, 1, 1, "")
