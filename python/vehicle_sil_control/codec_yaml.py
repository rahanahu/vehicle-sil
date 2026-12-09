# SPDX-License-Identifier: MIT
"""Extended CAN/J1939 Codec YAML (`vehicle_sil_codec: 1`) -> canonical JSON (`schema_version: 1`) converter.

Module-level imports are 100% Python 3.11+ standard-library-only (`python -S` import-safe).
PyYAML is imported lazily via `vehicle_sil_control.yaml_contract.parse_yaml()` only when
`yaml_to_codec_json()` or `yaml_file_to_codec_json()` is called, enforcing the shared YAML 1.2 Core
input contract:
- Required integer header `vehicle_sil_codec: 1` (legacy unversioned files get a migration hint).
- `"on"`, `"off"`, `"yes"`, `"no"` stay strings; booleans are `true`/`false`/`True`/`False`/`TRUE`/`FALSE`.
- Decimal integers without leading zeros and lowercase `0x` hex integers only (`010`, `0o10`, `0b100`,
  `1_0`, `0X1F`, signed hex, `.nan`, `.inf`, merge `<<`, anchors/aliases, explicit tags, `%YAML 1.1`
  are rejected before field conversion).
- Exact `Fraction` arithmetic via `parse_exact_rational()` from original decimal/fraction lexemes
  for `scale`, `offset`, `min`, `max` (never rounding through IEEE 754 `float` before `raw_min`/`raw_max`).
- Strict null vs omission distinction (`proprietary_a: null` shorthand maps to PGN `0xEF00`; other
  optional fields reject explicit `null` with omit guidance).
- Emits all 64-bit integer fields (`raw_min`, `raw_max`, `special_values`, `enumerators`,
  `selector.value`) as decimal strings.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
import math
import os
import pathlib
import re
from typing import Any

from .dbc_convert import CanCodecError
from .yaml_contract import (
    YamlContractError,
    YamlNode,
    check_format_version,
    parse_exact_rational,
    parse_yaml,
    pyyaml_missing_message,
)

FORMAT = 1
MAX_RAW_LENGTH = 64
MAX_J1939_LENGTH = 1785

_SPECIAL_NAME_RE = re.compile(r"[a-z_][a-z0-9_]*")
_BUILTIN_NONE = "none"


class CanCodecYamlError(CanCodecError):
    """Raised when an extended Codec YAML definition is invalid or PyYAML is unavailable."""

    def __init__(
        self,
        message: str,
        *,
        filename: str | None = None,
        line: int | None = None,
        message_name: str | None = None,
        signal_name: str | None = None,
    ) -> None:
        super().__init__(message)
        self.filename = filename
        self.line = line
        self.message_name = message_name
        self.signal_name = signal_name


@dataclass
class _Rule:
    lengths: set[int] | None
    signed: bool | None
    values: dict[str, tuple[int, int, int | None]]


def _j1939_bytes_rule(length: int) -> _Rule:
    rest = length - 8
    low = (1 << rest) - 1
    return _Rule(
        lengths={length},
        signed=False,
        values={
            "parameter_specific": (0xFB << rest, (0xFB << rest) | low, None),
            "reserved": (0xFC << rest, (0xFD << rest) | low, None),
            "error": (0xFE << rest, (0xFE << rest) | low, None),
            "not_available": (0xFF << rest, (1 << length) - 1, (1 << length) - 1),
        },
    )


_BUILTIN_PROFILES: dict[str, list[_Rule]] = {
    "j1939": [
        _j1939_bytes_rule(8),
        _j1939_bytes_rule(16),
        _j1939_bytes_rule(32),
        _Rule(lengths={2}, signed=False, values={"error": (2, 2, None), "not_available": (3, 3, None)}),
    ],
}


def _node_line(node: YamlNode | None) -> int | None:
    return node.line if node is not None and node.line > 0 else None


def _key_line(mapping_node: YamlNode, key: str) -> int | None:
    if mapping_node.keys and key in mapping_node.keys:
        return _node_line(mapping_node.keys[key])
    return _node_line(mapping_node)


def _fail(
    where: str,
    text: str,
    *,
    filename: str | None = None,
    line: int | None = None,
    message_name: str | None = None,
    signal_name: str | None = None,
) -> Any:
    raise CanCodecYamlError(
        f"{where}: {text}",
        filename=filename,
        line=line,
        message_name=message_name,
        signal_name=signal_name,
    )


def _omit_null(where: str, node: YamlNode, key: str, expected: str) -> None:
    if node.kind == "null":
        _fail(where, f"expected {expected}, found null; omit '{key}' instead of setting it to null", line=_node_line(node))


def _check_keys(where: str, node: YamlNode, required: list[str], optional: list[str]) -> dict[str, YamlNode]:
    if node.kind != "mapping":
        _fail(where, f"expected a mapping, found {node.kind}", line=_node_line(node))
    mapping: dict[str, YamlNode] = node.value
    for key in required:
        if key not in mapping:
            _fail(where, f"'{key}' is missing", line=_node_line(node))
    allowed = set(required) | set(optional)
    for key in mapping:
        if key not in allowed:
            _fail(where, f"unknown key '{key}'", line=_key_line(node, key))
    return mapping


def _non_empty_str(where: str, node: YamlNode, *, optional_key: str | None = None) -> str:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "a non-empty string")
    if node.kind != "string" or not node.value:
        _fail(where, f"expected a non-empty string, got {node.to_python()!r}", line=_node_line(node))
    return node.value


def _str(where: str, node: YamlNode, *, optional_key: str | None = None) -> str:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "a string")
    if node.kind != "string":
        _fail(where, f"expected a string, got {node.to_python()!r}", line=_node_line(node))
    return node.value


def _bool(where: str, node: YamlNode, *, optional_key: str | None = None) -> bool:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "true or false")
    if node.kind != "bool":
        _fail(where, "expected true or false", line=_node_line(node))
    return node.value


def _integer(where: str, node: YamlNode, low: int, high: int, *, optional_key: str | None = None) -> int:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "an integer")
    if node.kind != "int":
        _fail(where, f"expected an integer, got {node.to_python()!r}", line=_node_line(node))
    if not low <= node.value <= high:
        _fail(where, f"{node.value} is outside {low} .. {high}", line=_node_line(node))
    return node.value


def _fits_double(where: str, value: Fraction, raw_text: str, *, line: int | None = None) -> Fraction:
    try:
        as_double = float(value)
    except OverflowError:
        as_double = math.inf
    if not math.isfinite(as_double) or (value != 0 and as_double == 0.0):
        _fail(where, f"{raw_text} does not fit in a double", line=line)
    return value


def _number(where: str, node: YamlNode, *, optional_key: str | None = None) -> Fraction:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "a number")
    try:
        frac = parse_exact_rational(node)
    except YamlContractError as exc:
        if exc.code == "yaml-number-range":
            _fail(where, f"{node.raw} does not fit in a double", line=_node_line(node))
        _fail(where, f"expected a number, got {node.to_python()!r}", line=_node_line(node))
    return _fits_double(where, frac, node.raw, line=_node_line(node))


def _positions(start: int, length: int, big_endian: bool) -> list[int]:
    if not big_endian:
        return [start + i for i in range(length)]
    result: list[int] = []
    pos = start
    for _ in range(length):
        result.append(pos)
        pos = pos - 1 if (pos % 8) else pos + 15
    return result


def _parse_special_values(where: str, node: YamlNode, *, optional_key: str | None = None) -> dict[str, tuple[int, int, int | None]]:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "a mapping of names to values")
    if node.kind != "mapping":
        _fail(where, "expected a mapping of names to values", line=_node_line(node))
    result: dict[str, tuple[int, int, int | None]] = {}
    for name, val_node in node.value.items():
        if not _SPECIAL_NAME_RE.fullmatch(name):
            _fail(where, f"'{name}' is not a special value name (lowercase letters, digits, _)", line=_key_line(node, name))
        w = f"{where}.{name}"
        send: int | None = None
        if val_node.kind == "mapping":
            val_map = _check_keys(w, val_node, [], ["value", "range", "send"])
            if ("value" in val_map) == ("range" in val_map):
                _fail(w, "give either 'value' or 'range'", line=_node_line(val_node))
            if "send" in val_map:
                send = _integer(w + ".send", val_map["send"], -(1 << 64), (1 << 64) - 1, optional_key="send")
            val_node = val_map["value"] if "value" in val_map else val_map["range"]
        if val_node.kind == "sequence":
            if len(val_node.value) != 2:
                _fail(w, "expected a value or [first, last]", line=_node_line(val_node))
            first = _integer(w, val_node.value[0], -(1 << 64), (1 << 64) - 1)
            last = _integer(w, val_node.value[1], -(1 << 64), (1 << 64) - 1)
        else:
            first = last = _integer(w, val_node, -(1 << 64), (1 << 64) - 1)
        result[name] = (first, last, send)
    return result


def _parse_profile(where: str, node: YamlNode) -> list[_Rule]:
    is_seq = node.kind == "sequence"
    rules_in = node.value if is_seq else [node]
    rules: list[_Rule] = []
    for i, r_node in enumerate(rules_in):
        w = f"{where}[{i}]" if is_seq else where
        r_map = _check_keys(w, r_node, ["values"], ["when"])
        lengths: set[int] | None = None
        signed: bool | None = None
        if "when" in r_map:
            _omit_null(w + ".when", r_map["when"], "when", "a mapping")
            when_map = _check_keys(w + ".when", r_map["when"], [], ["length", "signed"])
            if "length" in when_map:
                ln_node = when_map["length"]
                _omit_null(w + ".when.length", ln_node, "length", "an integer or list of integers")
                raw_lengths = ln_node.value if ln_node.kind == "sequence" else [ln_node]
                if not raw_lengths:
                    _fail(w + ".when.length", "give at least one length")
                lengths = {_integer(w + ".when.length", n, 1, 64) for n in raw_lengths}
            if "signed" in when_map:
                signed = _bool(w + ".when.signed", when_map["signed"], optional_key="signed")
        values = _parse_special_values(w + ".values", r_map["values"])
        rules.append(_Rule(lengths=lengths, signed=signed, values=values))
    return rules


def _parse_profiles(where: str, document: dict[str, YamlNode]) -> tuple[dict[str, list[_Rule]], set[str]]:
    profiles = {name: list(rules) for name, rules in _BUILTIN_PROFILES.items()}
    if "indicator_profiles" not in document:
        return profiles, set()
    defined_node = document["indicator_profiles"]
    _omit_null(where + ".indicator_profiles", defined_node, "indicator_profiles", "a mapping of names to profiles")
    if defined_node.kind != "mapping":
        _fail(where + ".indicator_profiles", "expected a mapping of names to profiles")
    defined_names: set[str] = set()
    for name, profile_node in defined_node.value.items():
        w = f"{where}.indicator_profiles.{name}"
        if not name:
            _fail(w, "expected a non-empty profile name")
        if name == _BUILTIN_NONE:
            _fail(w, "'none' cannot be redefined")
        profiles[name] = _parse_profile(w, profile_node)
        defined_names.add(name)
    return profiles, defined_names


def _profile_name(where: str, node: YamlNode, profiles: dict[str, list[_Rule]], *, optional_key: str | None = None) -> str:
    if optional_key is not None:
        _omit_null(where, node, optional_key, "a profile name")
    if node.kind != "string":
        _fail(where, f"expected a profile name, got {node.to_python()!r}", line=_node_line(node))
    if node.value != _BUILTIN_NONE and node.value not in profiles:
        known = ", ".join(sorted(list(profiles) + [_BUILTIN_NONE]))
        _fail(where, f"unknown profile '{node.value}' (known: {known})", line=_node_line(node))
    return node.value


def _raw_value(where: str, value: int, length: int, signed: bool) -> int:
    if signed:
        low, high = -(1 << (length - 1)), (1 << (length - 1)) - 1
        if low <= value <= high:
            return value
        if high < value <= (1 << length) - 1:
            return value - (1 << length)
        _fail(where, f"{value} does not fit in a {length}-bit signed signal")
    if not 0 <= value <= (1 << length) - 1:
        _fail(where, f"{value} does not fit in a {length}-bit unsigned signal")
    return value


def _fit_special_values(
    where: str,
    values: dict[str, tuple[int, int, int | None]],
    length: int,
    signed: bool,
    source: str,
) -> list[tuple[str, int, int, int]]:
    result: list[tuple[str, int, int, int]] = []
    for name, (first, last, send) in values.items():
        w = f"{where}: special value '{name}' ({source})"
        first_raw = _raw_value(w, first, length, signed)
        last_raw = _raw_value(w, last, length, signed)
        if first_raw > last_raw:
            _fail(
                w,
                f"the range is reversed as raw values ({first_raw} > {last_raw}; "
                "a signed range across the sign is two special values)",
            )
        if send is None:
            send_raw = first_raw
        else:
            send_raw = _raw_value(w + " send", send, length, signed)
            if not first_raw <= send_raw <= last_raw:
                _fail(w, f"send {send} is outside the range")
        result.append((name, first_raw, last_raw, send_raw))
    ordered = sorted(result, key=lambda v: v[1])
    for before, after in zip(ordered, ordered[1:]):
        if after[1] <= before[2]:
            _fail(where, f"special values '{before[0]}' and '{after[0]}' overlap ({source})")
    return result


def _matching_rule(rules: list[_Rule], length: int, signed: bool) -> _Rule | None:
    for rule in rules:
        if (rule.lengths is None or length in rule.lengths) and (rule.signed is None or rule.signed == signed):
            return rule
    return None


def _hex_raw(value: int, length: int) -> str:
    pattern = f"0x{value & ((1 << length) - 1):X}"
    return f"{value} ({pattern})" if value < 0 else pattern


def _without_special_values(
    where: str, low: int, high: int, specials: list[tuple[str, int, int, int]], source: str, length: int
) -> tuple[int, int]:
    changed = True
    while changed:
        changed = False
        for _, first, last, _ in specials:
            if low > high or last < low or first > high:
                continue
            if last >= high:
                high, changed = first - 1, True
            elif first <= low:
                low, changed = last + 1, True
    if low > high:
        _fail(where, f"the special values ({source}) leave no valid value (min, max)")
    for name, first, last, _ in specials:
        if first <= high and last >= low:
            shown = (
                _hex_raw(first, length)
                if first == last
                else f"{_hex_raw(first, length)} .. {_hex_raw(last, length)}"
            )
            _fail(
                where,
                f"special value '{name}' ({shown}, {source}) lies inside the valid range "
                f"{_hex_raw(low, length)} .. {_hex_raw(high, length)}: set 'min' and 'max' around it",
            )
    return low, high


def _parse_layout(where: str, s: dict[str, YamlNode], message_bits: int) -> tuple[int, int, str, list[int]]:
    if message_bits <= 0:
        _fail(where, "does not fit in a 0-byte message")
    start = _integer(where + ".start_bit", s["start_bit"], 0, message_bits - 1)
    length = _integer(where + ".length", s["length"], 1, 64)
    if "byte_order" in s:
        order = _str(where + ".byte_order", s["byte_order"], optional_key="byte_order")
    else:
        order = "little"
    if order not in ("little", "big"):
        _fail(where + ".byte_order", "expected 'little' or 'big'", line=_node_line(s["byte_order"]))
    bits = _positions(start, length, order == "big")
    if max(bits) >= message_bits:
        _fail(where, f"does not fit in the message ({message_bits // 8} bytes)", line=_node_line(s["start_bit"]))
    return start, length, order, bits


def _special_values_of(
    where: str,
    s: dict[str, YamlNode],
    inherited: tuple[str, str],
    profiles: dict[str, list[_Rule]],
    length: int,
    signed: bool,
) -> tuple[list[tuple[str, int, int, int]], str, bool]:
    own = {key: s[key] for key in ("special_values", "not_available", "error") if key in s}
    if own:
        if "indicators" in s:
            _fail(where, "give either 'indicators' or the signal's own special values", line=_node_line(s["indicators"]))
        values: dict[str, tuple[int, int, int | None]] = {}
        if "special_values" in own:
            values = _parse_special_values(where + ".special_values", own["special_values"], optional_key="special_values")
        for key in ("not_available", "error"):
            if key in own:
                if key in values:
                    _fail(where, f"'{key}' is given twice", line=_node_line(own[key]))
                _omit_null(f"{where}.{key}", own[key], key, "an integer, range, or mapping")
                synth = YamlNode("mapping", {key: own[key]}, "", False, own[key].line, own[key].column, where)
                values.update(_parse_special_values(where, synth))
        source = "the signal's own"
        return _fit_special_values(where, values, length, signed, source), source, False
    if "indicators" in s:
        name = _profile_name(where + ".indicators", s["indicators"], profiles, optional_key="indicators")
        explicit, source = True, f"profile {name} of the signal"
    else:
        name, chosen_at = inherited
        explicit, source = False, f"profile {name} of {chosen_at}"
    if name == _BUILTIN_NONE:
        return [], source, False
    rule = _matching_rule(profiles[name], length, signed)
    if rule is None:
        if explicit:
            _fail(
                where,
                f"profile '{name}' has no rule for a {length}-bit {'signed' if signed else 'unsigned'} signal",
                line=_node_line(s["indicators"]),
            )
        return [], source, False
    return _fit_special_values(where, rule.values, length, signed, source), source, not explicit


def _parse_signal(
    where: str,
    s_node: YamlNode,
    inherited: tuple[str, str],
    profiles: dict[str, list[_Rule]],
    message_bits: int,
) -> tuple[dict[str, Any], list[int], bool, bool]:
    s = _check_keys(
        where,
        s_node,
        ["name", "start_bit", "length"],
        [
            "byte_order", "signed", "scale", "offset", "min", "max", "unit",
            "indicators", "special_values", "not_available", "error", "spn", "values", "comment",
        ],
    )
    sig_name = _non_empty_str(where + ".name", s["name"])
    where = f"{where} ({sig_name})"
    try:
        start_bit, length, byte_order, bits = _parse_layout(where, s, message_bits)
        signed = _bool(where + ".signed", s["signed"], optional_key="signed") if "signed" in s else False
        scale = _number(where + ".scale", s["scale"], optional_key="scale") if "scale" in s else Fraction(1)
        offset = _number(where + ".offset", s["offset"], optional_key="offset") if "offset" in s else Fraction(0)
        if scale == 0:
            _fail(where + ".scale", "must not be 0", line=_node_line(s["scale"]))
        unit = _str(where + ".unit", s["unit"], optional_key="unit") if "unit" in s else ""
        comment = _str(where + ".comment", s["comment"], optional_key="comment") if "comment" in s else ""
        spn = _integer(where + ".spn", s["spn"], 0, (1 << 32) - 1, optional_key="spn") if "spn" in s else None

        specials, source, inherited_match = _special_values_of(where, s, inherited, profiles, length, signed)
        inherits = not any(key in s for key in ("indicators", "special_values", "not_available", "error"))

        top = (1 << length) - 1
        low, high = (-(1 << (length - 1)), (1 << (length - 1)) - 1) if signed else (0, top)

        enumerators: list[dict[str, str]] | None = None
        if "values" in s:
            val_node = s["values"]
            _omit_null(where + ".values", val_node, "values", "a mapping of names to raw values")
            if val_node.kind != "mapping" or not val_node.value:
                _fail(where + ".values", "expected a mapping of names to raw values", line=_node_line(val_node))
            if any(k in s for k in ("signed", "scale", "offset", "min", "max", "unit")):
                _fail(
                    where,
                    "an enumerated signal ('values') is unsigned, without scale, offset, min, max, unit, or signed",
                    line=_node_line(val_node),
                )
            enumerators = []
            seen_raw: set[int] = set()
            for enum_name, raw_node in val_node.value.items():
                if not enum_name:
                    _fail(where + ".values", "expected a non-empty enumerator name", line=_key_line(val_node, enum_name))
                raw_int = _integer(f"{where}.values.{enum_name}", raw_node, 0, top)
                if raw_int in seen_raw:
                    _fail(where + ".values", f"raw value {raw_int} appears twice", line=_node_line(raw_node))
                for sp_name, first, last, _ in specials:
                    if first <= raw_int <= last:
                        _fail(
                            f"{where}.values.{enum_name}",
                            f"raw value {raw_int} is the special value '{sp_name}'",
                            line=_node_line(raw_node),
                        )
                seen_raw.add(raw_int)
                enumerators.append({"name": enum_name, "value": str(raw_int)})
            low, high = min(seen_raw), max(seen_raw)
        else:
            if scale > 0:
                if "min" in s:
                    low = max(low, math.ceil((_number(where + ".min", s["min"], optional_key="min") - offset) / scale))
                if "max" in s:
                    high = min(high, math.floor((_number(where + ".max", s["max"], optional_key="max") - offset) / scale))
            else:
                if "min" in s:
                    high = min(high, math.floor((_number(where + ".min", s["min"], optional_key="min") - offset) / scale))
                if "max" in s:
                    low = max(low, math.ceil((_number(where + ".max", s["max"], optional_key="max") - offset) / scale))
            if low > high:
                _fail(where, "the valid range is empty (min, max, special values)", line=_node_line(s_node))
            low, high = _without_special_values(where, low, high, specials, source, length)
    except CanCodecYamlError as exc:
        if exc.signal_name is None:
            exc.signal_name = sig_name
        if exc.line is None:
            exc.line = _node_line(s_node)
        raise

    sig_obj: dict[str, Any] = {
        "name": sig_name,
        "start_bit": start_bit,
        "length": length,
        "byte_order": byte_order,
        "signed": signed,
        "kind": "enum" if enumerators is not None else "numeric",
        "scale": float(scale),
        "offset": float(offset),
        "raw_min": str(low),
        "raw_max": str(high),
        "unit": unit,
        "comment": comment,
    }
    if spn is not None:
        sig_obj["spn"] = spn
    if specials:
        sig_obj["special_values"] = [
            {"name": name, "first": str(first), "last": str(last), "send": str(send)}
            for name, first, last, send in specials
        ]
    if enumerators is not None:
        sig_obj["enumerators"] = enumerators
    return sig_obj, bits, inherits, inherited_match


def _parse_pgn(where: str, m: dict[str, YamlNode]) -> int:
    kinds = [k for k in ("pgn", "proprietary_a", "proprietary_b") if k in m]
    if len(kinds) != 1:
        _fail(where, "give exactly one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'")
    kind = kinds[0]
    if kind == "pgn":
        pgn = _integer(where + ".pgn", m["pgn"], 0, 0x3FFFF)
        if ((pgn >> 8) & 0xFF) < 0xF0 and (pgn & 0xFF):
            _fail(where + ".pgn", f"0x{pgn:04X} is a PDU1 group: its low byte must be 0", line=_node_line(m["pgn"]))
        return pgn
    val_node = m[kind]
    if kind == "proprietary_a":
        if val_node.kind == "null":
            return 0xEF00
        pa_map = _check_keys(where + ".proprietary_a", val_node, [], ["data_page"])
        page = _integer(where + ".proprietary_a.data_page", pa_map["data_page"], 0, 1, optional_key="data_page") if "data_page" in pa_map else 0
        return (page << 16) | 0xEF00
    if val_node.kind == "mapping":
        pb_map = _check_keys(where + ".proprietary_b", val_node, ["group_extension"], ["data_page"])
        extension = _integer(where + ".proprietary_b.group_extension", pb_map["group_extension"], 0, 255)
        page = _integer(where + ".proprietary_b.data_page", pb_map["data_page"], 0, 1, optional_key="data_page") if "data_page" in pb_map else 0
    else:
        extension = _integer(where + ".proprietary_b", val_node, 0, 255)
        page = 0
    return (page << 16) | 0xFF00 | extension


def _parse_fill_compat(where: str, node: YamlNode, length: int) -> None:
    _omit_null(where, node, "fill", "a byte integer or list of bytes")
    if node.kind == "sequence":
        if len(node.value) != length:
            _fail(where, f"a list of {length} bytes (the message's length), got {len(node.value)}")
        for b in node.value:
            _integer(where, b, 0, 255)
        return
    _integer(where, node, 0, 255)


def _check_profile_used(
    where: str, chosen: tuple[str, str], scope: str, inheriting: list[tuple[int, bool, bool]], defined: set[str]
) -> None:
    name = chosen[0]
    if name not in defined or not inheriting or any(matched for _, _, matched in inheriting):
        return
    kinds = sorted({f"{length}-bit {'signed' if signed else 'unsigned'}" for length, signed, _ in inheriting})
    _fail(where, f"profile '{name}' of the {scope} has no rule for any of its signals ({', '.join(kinds)}): check its 'when'")


def _parse_message(
    where: str,
    m_node: YamlNode,
    defaults: dict[str, Any],
    profiles: dict[str, list[_Rule]],
    defined: set[str],
) -> tuple[dict[str, Any], bool, list[tuple[int, bool, bool]]]:
    m = _check_keys(
        where,
        m_node,
        ["name"],
        [
            "can_id", "extended", "pgn", "proprietary_a", "proprietary_b",
            "sa", "da", "priority", "length", "fill", "indicators", "selector", "signals", "comment",
        ],
    )
    msg_name = _non_empty_str(where + ".name", m["name"])
    where = f"{where} ({msg_name})"

    try:
        has_can_id = "can_id" in m
        j1939_keys = [k for k in ("pgn", "proprietary_a", "proprietary_b") if k in m]
        if has_can_id and j1939_keys:
            _fail(
                where,
                "cannot specify both 'can_id' and J1939 keys ('pgn', 'proprietary_a', 'proprietary_b')",
                line=_node_line(m_node),
            )
        if not has_can_id and not j1939_keys:
            _fail(where, "give one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'", line=_node_line(m_node))

        if has_can_id:
            for forbidden in ("sa", "da"):
                if forbidden in m:
                    _fail(
                        where,
                        f"'{forbidden}' is only valid for J1939 messages, not 'can_id' messages",
                        line=_node_line(m[forbidden]),
                    )
            extended = _bool(where + ".extended", m["extended"], optional_key="extended") if "extended" in m else False
            max_id = 0x1FFFFFFF if extended else 0x7FF
            can_id = _integer(where + ".can_id", m["can_id"], 0, max_id)
            length = _integer(where + ".length", m["length"], 0, MAX_RAW_LENGTH, optional_key="length") if "length" in m else 8
            pgn: int | None = None
            sa: int | None = None
            da: int | None = None
        else:
            if "extended" in m:
                _fail(
                    where,
                    "'extended' is only valid for 'can_id' messages, not J1939 messages",
                    line=_node_line(m["extended"]),
                )
            pgn = _parse_pgn(where, m)
            sa = _integer(where + ".sa", m["sa"], 0, 0xFF, optional_key="sa") if "sa" in m else None
            da = None
            if "da" in m:
                _omit_null(where + ".da", m["da"], "da", "a destination address integer (0..255)")
                if ((pgn >> 8) & 0xFF) >= 0xF0:
                    _fail(
                        where + ".da",
                        f"destination address filter is only valid for PDU1 PGNs (PF < 0xF0), not 0x{pgn:04X}",
                        line=_node_line(m["da"]),
                    )
                da = _integer(where + ".da", m["da"], 0, 0xFF)
            length = _integer(where + ".length", m["length"], 0, MAX_J1939_LENGTH, optional_key="length") if "length" in m else 8
            can_id = 0
            extended = False

        if "priority" in m:
            _integer(where + ".priority", m["priority"], 0, 7, optional_key="priority")
        if "fill" in m:
            _parse_fill_compat(where + ".fill", m["fill"], length)

        own_indicators = "indicators" in m
        indicators = (
            (_profile_name(where + ".indicators", m["indicators"], profiles, optional_key="indicators"), "the message")
            if own_indicators
            else defaults["indicators"]
        )
        comment = _str(where + ".comment", m["comment"], optional_key="comment") if "comment" in m else ""

        bits = length * 8
        used: dict[int, str] = {}

        def claim(owner: str, positions_: list[int], *, line: int | None = None, sig_name: str | None = None) -> None:
            for p in positions_:
                if p in used:
                    _fail(where, f"{owner} overlaps {used[p]} (bit {p})", line=line, signal_name=sig_name)
                used[p] = owner

        selector_obj: dict[str, Any] | None = None
        if "selector" in m:
            sw = where + ".selector"
            _omit_null(sw, m["selector"], "selector", "a selector mapping")
            sel_map = _check_keys(sw, m["selector"], ["start_bit", "length", "value"], ["byte_order"])
            sel_start, sel_len, sel_order, sel_bits = _parse_layout(sw, sel_map, bits)
            sel_val = _integer(sw + ".value", sel_map["value"], 0, (1 << sel_len) - 1)
            claim("the selector", sel_bits, line=_node_line(m["selector"]))
            selector_obj = {
                "start_bit": sel_start,
                "length": sel_len,
                "byte_order": sel_order,
                "value": str(sel_val),
            }

        signals_raw: list[YamlNode] = []
        if "signals" in m:
            sig_list_node = m["signals"]
            _omit_null(where + ".signals", sig_list_node, "signals", "a list")
            if sig_list_node.kind != "sequence":
                _fail(where + ".signals", "expected a list", line=_node_line(sig_list_node))
            signals_raw = sig_list_node.value

        signals_out: list[dict[str, Any]] = []
        seen_sig_names: set[str] = set()
        inheriting_sigs: list[tuple[int, bool, bool]] = []
        for i, s_node in enumerate(signals_raw):
            sig_obj, sig_bits, inherits, inherited_match = _parse_signal(
                f"{where}.signals[{i}]", s_node, indicators, profiles, bits
            )
            if sig_obj["name"] in seen_sig_names:
                _fail(
                    where,
                    f"duplicate signal name '{sig_obj['name']}'",
                    line=_node_line(s_node),
                    signal_name=sig_obj["name"],
                )
            seen_sig_names.add(sig_obj["name"])
            claim(
                f"signal '{sig_obj['name']}'",
                sig_bits,
                line=_node_line(s_node),
                sig_name=sig_obj["name"],
            )
            signals_out.append(sig_obj)
            if inherits:
                inheriting_sigs.append((sig_obj["length"], sig_obj["signed"], inherited_match))

        if own_indicators:
            _check_profile_used(where, indicators, "message", inheriting_sigs, defined)
    except CanCodecYamlError as exc:
        if exc.message_name is None:
            exc.message_name = msg_name
        if exc.line is None:
            exc.line = _node_line(m_node)
        raise

    msg_obj: dict[str, Any] = {
        "name": msg_name,
        "kind": "raw" if has_can_id else "j1939",
        "length": length,
        "comment": comment,
        "signals": signals_out,
    }
    if has_can_id:
        msg_obj["can_id"] = can_id
        msg_obj["extended"] = extended
    else:
        assert pgn is not None
        msg_obj["pgn"] = pgn
        if sa is not None:
            msg_obj["sa"] = sa
        if da is not None:
            msg_obj["da"] = da
    if selector_obj is not None:
        msg_obj["selector"] = selector_obj
    return msg_obj, own_indicators, inheriting_sigs


def _convert_codec_root(root: YamlNode, *, filename: str = "<yaml>", check_version: bool = True) -> dict[str, Any]:
    """Validate and convert an already-parsed Codec YAML root node to canonical Codec JSON dict."""
    if check_version:
        check_format_version(root, "vehicle_sil_codec", FORMAT, source=filename)
        required_root = ["vehicle_sil_codec", "messages"]
        optional_root = ["namespace", "indicators", "indicator_profiles", "fill"]
    else:
        required_root = ["messages"]
        optional_root = ["vehicle_sil_codec", "namespace", "indicators", "indicator_profiles", "fill"]

    try:
        document = _check_keys(filename, root, required_root, optional_root)
        if "namespace" in document:
            _non_empty_str(filename + ".namespace", document["namespace"], optional_key="namespace")

        profiles, defined = _parse_profiles(filename, document)
        if "fill" in document:
            fill_node = document["fill"]
            _omit_null(filename + ".fill", fill_node, "fill", "a byte integer")
            if fill_node.kind == "sequence":
                _fail(
                    filename + ".fill",
                    "the default fill is one byte (a list of bytes belongs to a message)",
                    line=_node_line(fill_node),
                )
            default_fill = _integer(filename + ".fill", fill_node, 0, 255)
        else:
            default_fill = 0xFF

        default_ind = (
            _profile_name(filename + ".indicators", document["indicators"], profiles, optional_key="indicators")
            if "indicators" in document
            else _BUILTIN_NONE
        )
        defaults = {"indicators": (default_ind, "the file"), "fill": default_fill}

        messages_node = document["messages"]
        if messages_node.kind != "sequence":
            _fail(filename + ".messages", "expected a list", line=_node_line(messages_node))

        messages_out: list[dict[str, Any]] = []
        seen_names: set[str] = set()
        file_inheriting: list[tuple[int, bool, bool]] = []
        for i, m_node in enumerate(messages_node.value):
            msg_obj, own_indicators, inheriting_sigs = _parse_message(
                f"{filename}.messages[{i}]", m_node, defaults, profiles, defined
            )
            if msg_obj["name"] in seen_names:
                _fail(
                    filename,
                    f"message '{msg_obj['name']}' appears twice",
                    line=_node_line(m_node),
                    message_name=msg_obj["name"],
                )
            seen_names.add(msg_obj["name"])
            messages_out.append(msg_obj)
            if not own_indicators:
                file_inheriting.extend(inheriting_sigs)

        _check_profile_used(filename, defaults["indicators"], "file", file_inheriting, defined)
        return {"schema_version": 1, "source_name": filename, "messages": messages_out}
    except CanCodecYamlError as exc:
        if exc.filename is None:
            exc.filename = filename
        raise


def yaml_to_codec_json(text: str, *, filename: str = "<yaml>") -> dict[str, Any]:
    """Parse extended CAN/J1939 Codec YAML (`vehicle_sil_codec: 1`) and return canonical Codec JSON dict (`schema_version: 1`)."""
    if not isinstance(text, str):
        raise CanCodecYamlError("YAML text must be a string", filename=filename)
    try:
        root = parse_yaml(text, source=filename)
        return _convert_codec_root(root, filename=filename, check_version=True)
    except YamlContractError as exc:
        if exc.code == "yaml-unavailable":
            raise CanCodecYamlError(
                pyyaml_missing_message(
                    "YAML codec definitions",
                    extra_note="canonical .json and .dbc definitions work without PyYAML",
                ),
                filename=filename,
            ) from exc
        raise CanCodecYamlError(
            str(exc),
            filename=filename,
            line=exc.line if exc.line and exc.line > 0 else None,
        ) from exc


def yaml_file_to_codec_json(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Read a UTF-8 extended Codec YAML file and convert it to canonical Codec JSON."""
    p = pathlib.Path(path)
    raw = p.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise CanCodecYamlError(
            f"{p.name}: [yaml-syntax] input is not valid UTF-8 (byte {exc.start})",
            filename=p.name,
        ) from None
    return yaml_to_codec_json(text, filename=p.name)
