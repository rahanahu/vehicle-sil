# SPDX-License-Identifier: MIT
"""Extended CAN/J1939 Codec YAML -> canonical JSON (`schema_version: 1`) converter.

Module-level imports are 100% Python 3.11+ standard-library-only (`python -S` import-safe).
`yaml` (PyYAML) is imported lazily only when `yaml_to_codec_json()` or `yaml_file_to_codec_json()`
is called, matching `tools/j1939_codegen/j1939_codegen.py`'s strict YAML parsing rules:
- `"on"`, `"off"`, `"yes"`, `"no"` stay strings (no YAML 1.1 implicit booleans).
- Decimal (no leading zero), `0x` hex, and `0b` binary integers only (no octal `010`, no base-60 `1:10`).
- Duplicate mapping keys are rejected (keys inherited via `<<` merge may be overridden).
- Exact `Fraction` arithmetic for `scale`, `offset`, `min`, `max` (supports finite non-zero `scale`,
  including `scale < 0` with inverted `min`/`max` raw range narrowing).
- Fully resolves `indicators` / `indicator_profiles` into concrete `special_values` and `raw_min`/`raw_max`.
- Supports both Raw CAN (`can_id`, optional `extended`) and J1939 (`pgn` / `proprietary_a` /
  `proprietary_b`, optional `sa`, optional `da` [PDU1 only], optional `selector`) message definitions.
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

MAX_RAW_LENGTH = 64
MAX_J1939_LENGTH = 1785

_SPECIAL_NAME_RE = re.compile(r"[a-z_][a-z0-9_]*")
_BUILTIN_NONE = "none"

_YAML_LOADER_CLS: type[Any] | None = None


class CanCodecYamlError(CanCodecError):
    """Raised when an extended Codec YAML definition is invalid or PyYAML is unavailable."""


def _j1939_bytes_rule(length: int) -> dict[str, Any]:
    rest = length - 8
    low = (1 << rest) - 1
    return {
        "when": {"length": length, "signed": False},
        "values": {
            "parameter_specific": [0xFB << rest, (0xFB << rest) | low],
            "reserved": [0xFC << rest, (0xFD << rest) | low],
            "error": [0xFE << rest, (0xFE << rest) | low],
            "not_available": {"range": [0xFF << rest, (1 << length) - 1], "send": (1 << length) - 1},
        },
    }


_BUILTIN_PROFILES: dict[str, list[dict[str, Any]]] = {
    "j1939": [
        _j1939_bytes_rule(8),
        _j1939_bytes_rule(16),
        _j1939_bytes_rule(32),
        {"when": {"length": 2, "signed": False}, "values": {"error": 2, "not_available": 3}},
    ],
}


def _get_yaml_loader() -> tuple[Any, type[Any]]:
    """Lazily import PyYAML and return `(yaml_module, strict_loader_cls)`."""
    global _YAML_LOADER_CLS
    try:
        import yaml  # type: ignore[import-untyped]
    except ImportError as exc:  # pragma: no cover - exercised under python -S without pyyaml
        raise CanCodecYamlError(
            "YAML codec definitions require PyYAML (`pip install pyyaml` or `uv sync`); "
            "canonical JSON and DBC definitions work without PyYAML"
        ) from exc

    if _YAML_LOADER_CLS is None:
        class _StrictLoader(yaml.SafeLoader):
            pass

        _StrictLoader.yaml_implicit_resolvers = {
            first: [
                (tag, regexp)
                for tag, regexp in resolvers
                if tag not in ("tag:yaml.org,2002:bool", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float")
            ]
            for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
        }
        _StrictLoader.add_implicit_resolver(
            "tag:yaml.org,2002:bool",
            re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"),
            list("tTfF"),
        )
        _StrictLoader.add_implicit_resolver(
            "tag:yaml.org,2002:int",
            re.compile(r"^(?:[-+]?(?:0|[1-9][0-9_]*)|0x[0-9a-fA-F][0-9a-fA-F_]*|0b[01][01_]*)$"),
            list("-+0123456789"),
        )
        _StrictLoader.add_implicit_resolver(
            "tag:yaml.org,2002:float",
            re.compile(
                r"""^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?
                    |\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?
                    |[-+]?\.(?:inf|Inf|INF)
                    |\.(?:nan|NaN|NAN))$""",
                re.X,
            ),
            list("-+0123456789."),
        )

        def _construct_mapping(loader: Any, node: Any) -> dict[Any, Any]:
            own = {id(key_node) for key_node, _ in node.value if key_node.tag != "tag:yaml.org,2002:merge"}
            loader.flatten_mapping(node)
            result: dict[Any, Any] = {}
            written: set[Any] = set()
            for key_node, value_node in node.value:
                key = loader.construct_object(key_node, deep=True)
                mine = id(key_node) in own
                if key in result and (key in written or not mine):
                    raise CanCodecYamlError(f"line {key_node.start_mark.line + 1}: duplicate key '{key}'")
                result[key] = loader.construct_object(value_node, deep=True)
                if mine:
                    written.add(key)
            return result

        _StrictLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_mapping)
        _YAML_LOADER_CLS = _StrictLoader

    return yaml, _YAML_LOADER_CLS


def _fail(where: str, text: str) -> Any:
    raise CanCodecYamlError(f"{where}: {text}")


def _check_keys(where: str, mapping: Any, required: list[str], optional: list[str]) -> None:
    if not isinstance(mapping, dict):
        _fail(where, "expected a mapping")
    for key in required:
        if key not in mapping:
            _fail(where, f"'{key}' is missing")
    allowed = set(required) | set(optional)
    for key in mapping:
        if key not in allowed:
            _fail(where, f"unknown key '{key}'")


def _non_empty_str(where: str, value: Any) -> str:
    if not isinstance(value, str) or not value:
        _fail(where, f"expected a non-empty string, got {value!r}")
    return value


def _str(where: str, value: Any) -> str:
    if not isinstance(value, str):
        _fail(where, f"expected a string, got {value!r}")
    return value


def _integer(where: str, value: Any, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        _fail(where, f"expected an integer, got {value!r}")
    if not low <= value <= high:
        _fail(where, f"{value} is outside {low} .. {high}")
    return value


def _fits_double(where: str, value: Fraction, raw_text: Any) -> Fraction:
    try:
        as_double = float(value)
    except OverflowError:
        as_double = math.inf
    if not math.isfinite(as_double) or (value != 0 and as_double == 0.0):
        _fail(where, f"{raw_text} does not fit in a double")
    return value


def _number(where: str, value: Any) -> Fraction:
    if isinstance(value, bool):
        _fail(where, f"expected a number, got {value!r}")
    if isinstance(value, int):
        return _fits_double(where, Fraction(value), value)
    if isinstance(value, float):
        if not math.isfinite(value):
            _fail(where, "expected a finite number")
        return Fraction(repr(value))
    if isinstance(value, str):
        try:
            result = Fraction(value.strip())
        except (ValueError, ZeroDivisionError):
            result = None
        if result is not None:
            return _fits_double(where, result, value)
    _fail(where, f"expected a number, got {value!r}")
    raise AssertionError("unreachable")


def _positions(start: int, length: int, big_endian: bool) -> list[int]:
    if not big_endian:
        return [start + i for i in range(length)]
    result: list[int] = []
    pos = start
    for _ in range(length):
        result.append(pos)
        pos = pos - 1 if (pos % 8) else pos + 15
    return result


@dataclass
class _Rule:
    lengths: set[int] | None
    signed: bool | None
    values: dict[str, tuple[int, int, int | None]]


def _parse_special_values(where: str, values: Any) -> dict[str, tuple[int, int, int | None]]:
    if not isinstance(values, dict):
        _fail(where, "expected a mapping of names to values")
    result: dict[str, tuple[int, int, int | None]] = {}
    for name, value in values.items():
        if not isinstance(name, str) or not _SPECIAL_NAME_RE.fullmatch(name):
            _fail(where, f"'{name}' is not a special value name (lowercase letters, digits, _)")
        w = f"{where}.{name}"
        send: int | None = None
        if isinstance(value, dict):
            _check_keys(w, value, [], ["value", "range", "send"])
            if ("value" in value) == ("range" in value):
                _fail(w, "give either 'value' or 'range'")
            if "send" in value:
                send = _integer(w + ".send", value["send"], -(1 << 64), (1 << 64) - 1)
            value = value.get("value", value.get("range"))
        if isinstance(value, list):
            if len(value) != 2:
                _fail(w, "expected a value or [first, last]")
            first = _integer(w, value[0], -(1 << 64), (1 << 64) - 1)
            last = _integer(w, value[1], -(1 << 64), (1 << 64) - 1)
        else:
            first = last = _integer(w, value, -(1 << 64), (1 << 64) - 1)
        result[name] = (first, last, send)
    return result


def _parse_profile(where: str, profile: Any) -> list[_Rule]:
    rules_in = profile if isinstance(profile, list) else [profile]
    rules: list[_Rule] = []
    for i, r in enumerate(rules_in):
        w = f"{where}[{i}]" if isinstance(profile, list) else where
        _check_keys(w, r, ["values"], ["when"])
        lengths: set[int] | None = None
        signed: bool | None = None
        when = r.get("when")
        if when is None:
            when = {}
        _check_keys(w + ".when", when, [], ["length", "signed"])
        if "length" in when:
            raw_lengths = when["length"] if isinstance(when["length"], list) else [when["length"]]
            if not raw_lengths:
                _fail(w + ".when.length", "give at least one length")
            lengths = {_integer(w + ".when.length", n, 1, 64) for n in raw_lengths}
        if "signed" in when:
            if not isinstance(when["signed"], bool):
                _fail(w + ".when.signed", "expected true or false")
            signed = when["signed"]
        raw_values = r["values"]
        if raw_values is None:
            raw_values = {}
        values = _parse_special_values(w + ".values", raw_values)
        rules.append(_Rule(lengths=lengths, signed=signed, values=values))
    return rules


def _parse_profiles(where: str, document: dict[str, Any]) -> tuple[dict[str, list[_Rule]], set[str]]:
    profiles = {
        name: _parse_profile(f"built-in profile {name}", rules) for name, rules in _BUILTIN_PROFILES.items()
    }
    defined = document.get("indicator_profiles")
    if defined is None:
        defined = {}
    if not isinstance(defined, dict):
        _fail(where + ".indicator_profiles", "expected a mapping of names to profiles")
    for name, profile in defined.items():
        w = f"{where}.indicator_profiles.{name}"
        _non_empty_str(w, name)
        if name == _BUILTIN_NONE:
            _fail(w, "'none' cannot be redefined")
        profiles[name] = _parse_profile(w, profile)
    return profiles, set(defined)


def _profile_name(where: str, value: Any, profiles: dict[str, list[_Rule]]) -> str:
    if not isinstance(value, str):
        _fail(where, f"expected a profile name, got {value!r}")
    if value != _BUILTIN_NONE and value not in profiles:
        known = ", ".join(sorted(list(profiles) + [_BUILTIN_NONE]))
        _fail(where, f"unknown profile '{value}' (known: {known})")
    return value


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
    where: str,
    low: int,
    high: int,
    specials: list[tuple[str, int, int, int]],
    source: str,
    length: int,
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


def _parse_layout(where: str, s: dict[str, Any], message_bits: int) -> tuple[int, int, str, list[int]]:
    if message_bits <= 0:
        _fail(where, "does not fit in a 0-byte message")
    start = _integer(where + ".start_bit", s["start_bit"], 0, message_bits - 1)
    length = _integer(where + ".length", s["length"], 1, 64)
    order = s.get("byte_order", "little")
    if order not in ("little", "big"):
        _fail(where + ".byte_order", "expected 'little' or 'big'")
    bits = _positions(start, length, order == "big")
    if max(bits) >= message_bits:
        _fail(where, f"does not fit in the message ({message_bits // 8} bytes)")
    return start, length, order, bits


def _special_values_of(
    where: str,
    s: dict[str, Any],
    inherited: tuple[str, str],
    profiles: dict[str, list[_Rule]],
    length: int,
    signed: bool,
) -> tuple[list[tuple[str, int, int, int]], str, bool]:
    own = {key: s[key] for key in ("special_values", "not_available", "error") if key in s}
    if own:
        if "indicators" in s:
            _fail(where, "give either 'indicators' or the signal's own special values")
        raw_sv = own.get("special_values")
        if raw_sv is None:
            raw_sv = {}
        values = _parse_special_values(where + ".special_values", raw_sv)
        for key in ("not_available", "error"):
            if key in own:
                if key in values:
                    _fail(where, f"'{key}' is given twice")
                values.update(_parse_special_values(where, {key: own[key]}))
        source = "the signal's own"
        return _fit_special_values(where, values, length, signed, source), source, False
    if "indicators" in s:
        name = _profile_name(where + ".indicators", s["indicators"], profiles)
        explicit, source = True, f"profile {name} of the signal"
    else:
        name, chosen_at = inherited
        explicit, source = False, f"profile {name} of {chosen_at}"
    if name == _BUILTIN_NONE:
        return [], source, False
    rule = _matching_rule(profiles[name], length, signed)
    if rule is None:
        if explicit:
            _fail(where, f"profile '{name}' has no rule for a {length}-bit {'signed' if signed else 'unsigned'} signal")
        return [], source, False
    return _fit_special_values(where, rule.values, length, signed, source), source, not explicit


def _parse_signal(
    where: str,
    s: Any,
    inherited: tuple[str, str],
    profiles: dict[str, list[_Rule]],
    message_bits: int,
) -> tuple[dict[str, Any], list[int], bool, bool]:
    _check_keys(
        where,
        s,
        ["name", "start_bit", "length"],
        [
            "byte_order",
            "signed",
            "scale",
            "offset",
            "min",
            "max",
            "unit",
            "indicators",
            "special_values",
            "not_available",
            "error",
            "spn",
            "values",
            "comment",
        ],
    )
    sig_name = _non_empty_str(where + ".name", s["name"])
    where = f"{where} ({sig_name})"
    start_bit, length, byte_order, bits = _parse_layout(where, s, message_bits)
    signed = s.get("signed", False)
    if not isinstance(signed, bool):
        _fail(where + ".signed", "expected true or false")
    scale = _number(where + ".scale", s.get("scale", 1))
    offset = _number(where + ".offset", s.get("offset", 0))
    if scale == 0:
        _fail(where + ".scale", "must not be 0")
    unit = _str(where + ".unit", s.get("unit", ""))
    comment = _str(where + ".comment", s.get("comment", ""))
    spn = _integer(where + ".spn", s["spn"], 0, (1 << 32) - 1) if "spn" in s else None

    specials, source, inherited_match = _special_values_of(where, s, inherited, profiles, length, signed)
    inherits = not any(key in s for key in ("indicators", "special_values", "not_available", "error"))

    top = (1 << length) - 1
    if signed:
        low, high = -(1 << (length - 1)), (1 << (length - 1)) - 1
    else:
        low, high = 0, top

    enumerators: list[dict[str, str]] | None = None
    if "values" in s:
        values = s["values"]
        if not isinstance(values, dict) or not values:
            _fail(where + ".values", "expected a mapping of names to raw values")
        if signed or "scale" in s or "offset" in s or "min" in s or "max" in s or "unit" in s:
            _fail(where, "an enumerated signal ('values') is unsigned, without scale, offset, min, max or unit")
        enumerators = []
        seen_raw: set[int] = set()
        for key, raw in values.items():
            enum_name = _non_empty_str(where + ".values", key)
            raw_int = _integer(f"{where}.values.{enum_name}", raw, 0, top)
            if raw_int in seen_raw:
                _fail(where + ".values", f"raw value {raw_int} appears twice")
            for sp_name, first, last, _ in specials:
                if first <= raw_int <= last:
                    _fail(f"{where}.values.{enum_name}", f"raw value {raw_int} is the special value '{sp_name}'")
            seen_raw.add(raw_int)
            enumerators.append({"name": enum_name, "value": str(raw_int)})
        low, high = min(seen_raw), max(seen_raw)
    else:
        if scale > 0:
            if "min" in s:
                low = max(low, math.ceil((_number(where + ".min", s["min"]) - offset) / scale))
            if "max" in s:
                high = min(high, math.floor((_number(where + ".max", s["max"]) - offset) / scale))
        else:
            if "min" in s:
                high = min(high, math.floor((_number(where + ".min", s["min"]) - offset) / scale))
            if "max" in s:
                low = max(low, math.ceil((_number(where + ".max", s["max"]) - offset) / scale))
        if low > high:
            _fail(where, "the valid range is empty (min, max, special values)")
        low, high = _without_special_values(where, low, high, specials, source, length)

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


def _parse_pgn(where: str, m: dict[str, Any]) -> int:
    kinds = [k for k in ("pgn", "proprietary_a", "proprietary_b") if k in m]
    if len(kinds) != 1:
        _fail(where, "give exactly one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'")
    kind = kinds[0]
    if kind == "pgn":
        pgn = _integer(where + ".pgn", m["pgn"], 0, 0x3FFFF)
        if ((pgn >> 8) & 0xFF) < 0xF0 and (pgn & 0xFF):
            _fail(where + ".pgn", f"0x{pgn:X} is a PDU1 group: its low byte must be 0")
        return pgn
    value = m[kind]
    if kind == "proprietary_a":
        if value is None:
            value = {}
        _check_keys(where + ".proprietary_a", value, [], ["data_page"])
        page = _integer(where + ".proprietary_a.data_page", value.get("data_page", 0), 0, 1)
        return (page << 16) | 0xEF00
    if isinstance(value, dict):
        _check_keys(where + ".proprietary_b", value, ["group_extension"], ["data_page"])
        extension = _integer(where + ".proprietary_b.group_extension", value["group_extension"], 0, 255)
        page = _integer(where + ".proprietary_b.data_page", value.get("data_page", 0), 0, 1)
    else:
        extension = _integer(where + ".proprietary_b", value, 0, 255)
        page = 0
    return (page << 16) | 0xFF00 | extension


def _parse_fill_compat(where: str, value: Any, length: int) -> None:
    """Validate optional `fill` key for compatibility with C++ codegen YAML files."""
    if isinstance(value, list):
        if len(value) != length:
            _fail(where, f"a list of {length} bytes (the message's length), got {len(value)}")
        for b in value:
            _integer(where, b, 0, 255)
        return
    _integer(where, value, 0, 255)


def _check_profile_used(
    where: str,
    chosen: tuple[str, str],
    scope: str,
    inheriting: list[tuple[int, bool, bool]],
    defined: set[str],
) -> None:
    name = chosen[0]
    if name not in defined or not inheriting or any(matched for _, _, matched in inheriting):
        return
    kinds = sorted({f"{length}-bit {'signed' if signed else 'unsigned'}" for length, signed, _ in inheriting})
    _fail(where, f"profile '{name}' of the {scope} has no rule for any of its signals ({', '.join(kinds)}): check its 'when'")


def _parse_message(
    where: str,
    m: Any,
    defaults: dict[str, Any],
    profiles: dict[str, list[_Rule]],
    defined: set[str],
) -> tuple[dict[str, Any], bool, list[tuple[int, bool, bool]]]:
    _check_keys(
        where,
        m,
        ["name"],
        [
            "can_id",
            "extended",
            "pgn",
            "proprietary_a",
            "proprietary_b",
            "sa",
            "da",
            "priority",
            "length",
            "fill",
            "indicators",
            "selector",
            "signals",
            "comment",
        ],
    )
    msg_name = _non_empty_str(where + ".name", m["name"])
    where = f"{where} ({msg_name})"

    has_can_id = "can_id" in m
    j1939_keys = [k for k in ("pgn", "proprietary_a", "proprietary_b") if k in m]
    if has_can_id and j1939_keys:
        _fail(where, "cannot specify both 'can_id' and J1939 keys ('pgn', 'proprietary_a', 'proprietary_b')")
    if not has_can_id and not j1939_keys:
        _fail(where, "give one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'")

    if has_can_id:
        for forbidden in ("sa", "da"):
            if forbidden in m:
                _fail(where, f"'{forbidden}' is only valid for J1939 messages, not 'can_id' messages")
        extended = m.get("extended", False)
        if not isinstance(extended, bool):
            _fail(where + ".extended", "expected true or false")
        max_id = 0x1FFFFFFF if extended else 0x7FF
        can_id = _integer(where + ".can_id", m["can_id"], 0, max_id)
        length = _integer(where + ".length", m.get("length", 8), 0, MAX_RAW_LENGTH)
        pgn: int | None = None
        sa: int | None = None
        da: int | None = None
    else:
        if "extended" in m:
            _fail(where, "'extended' is only valid for 'can_id' messages, not J1939 messages")
        pgn = _parse_pgn(where, m)
        sa = _integer(where + ".sa", m["sa"], 0, 0xFF) if "sa" in m and m["sa"] is not None else None
        da = None
        if "da" in m and m["da"] is not None:
            if ((pgn >> 8) & 0xFF) >= 0xF0:
                _fail(where + ".da", f"destination address filter is only valid for PDU1 PGNs (PF < 0xF0), not 0x{pgn:05X}")
            da = _integer(where + ".da", m["da"], 0, 0xFF)
        length = _integer(where + ".length", m.get("length", 8), 0, MAX_J1939_LENGTH)
        can_id = 0
        extended = False

    if "priority" in m:
        _integer(where + ".priority", m["priority"], 0, 7)
    if "fill" in m:
        _parse_fill_compat(where + ".fill", m["fill"], length)

    if "indicators" in m:
        indicators = (_profile_name(where + ".indicators", m["indicators"], profiles), "the message")
    else:
        indicators = defaults["indicators"]
    own_indicators = "indicators" in m
    comment = _str(where + ".comment", m.get("comment", ""))

    bits = length * 8
    used: dict[int, str] = {}

    def claim(owner: str, positions_: list[int]) -> None:
        for p in positions_:
            if p in used:
                _fail(where, f"{owner} overlaps {used[p]} (bit {p})")
            used[p] = owner

    selector_obj: dict[str, Any] | None = None
    if "selector" in m and m["selector"] is not None:
        sw = where + ".selector"
        _check_keys(sw, m["selector"], ["start_bit", "length", "value"], ["byte_order"])
        sel_start, sel_len, sel_order, sel_bits = _parse_layout(sw, m["selector"], bits)
        sel_val = _integer(sw + ".value", m["selector"]["value"], 0, (1 << sel_len) - 1)
        claim("the selector", sel_bits)
        selector_obj = {
            "start_bit": sel_start,
            "length": sel_len,
            "byte_order": sel_order,
            "value": str(sel_val),
        }

    signals_raw = m.get("signals")
    if signals_raw is None:
        signals_raw = []
    if not isinstance(signals_raw, list):
        _fail(where + ".signals", "expected a list")

    signals_out: list[dict[str, Any]] = []
    seen_sig_names: set[str] = set()
    inheriting_sigs: list[tuple[int, bool, bool]] = []
    for i, s in enumerate(signals_raw):
        sig_obj, sig_bits, inherits, inherited_match = _parse_signal(
            f"{where}.signals[{i}]", s, indicators, profiles, bits
        )
        if sig_obj["name"] in seen_sig_names:
            _fail(where, f"duplicate signal name '{sig_obj['name']}'")
        seen_sig_names.add(sig_obj["name"])
        claim(f"signal '{sig_obj['name']}'", sig_bits)
        signals_out.append(sig_obj)
        if inherits:
            inheriting_sigs.append((sig_obj["length"], sig_obj["signed"], inherited_match))

    if own_indicators:
        _check_profile_used(where, indicators, "message", inheriting_sigs, defined)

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


def yaml_to_codec_json(text: str, *, filename: str = "<yaml>") -> dict[str, Any]:
    """Parse extended CAN/J1939 Codec YAML text and return canonical Codec JSON dict (`schema_version: 1`)."""
    if not isinstance(text, str):
        raise CanCodecYamlError("YAML text must be a string")
    yaml_mod, loader_cls = _get_yaml_loader()
    try:
        document = yaml_mod.load(text, Loader=loader_cls)
    except CanCodecYamlError:
        raise
    except Exception as exc:
        raise CanCodecYamlError(f"{filename}: {exc}") from exc

    if not isinstance(document, dict):
        _fail(filename, "expected a mapping with 'messages'")
    _check_keys(
        filename,
        document,
        ["messages"],
        ["namespace", "indicators", "indicator_profiles", "fill"],
    )
    if "namespace" in document and document["namespace"] is not None:
        _non_empty_str(filename + ".namespace", document["namespace"])

    profiles, defined = _parse_profiles(filename, document)
    default_fill = document.get("fill", 0xFF)
    if isinstance(default_fill, list):
        _fail(filename + ".fill", "the default fill is one byte (a list of bytes belongs to a message)")
    _integer(filename + ".fill", default_fill, 0, 255)
    defaults = {
        "indicators": (_profile_name(filename + ".indicators", document.get("indicators", _BUILTIN_NONE), profiles), "the file"),
        "fill": default_fill,
    }

    messages_in = document["messages"]
    if not isinstance(messages_in, list):
        _fail(filename + ".messages", "expected a list")

    messages_out: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    file_inheriting: list[tuple[int, bool, bool]] = []
    for i, m in enumerate(messages_in):
        msg_obj, own_indicators, inheriting_sigs = _parse_message(
            f"{filename}.messages[{i}]", m, defaults, profiles, defined
        )
        if msg_obj["name"] in seen_names:
            _fail(filename, f"message '{msg_obj['name']}' appears twice")
        seen_names.add(msg_obj["name"])
        messages_out.append(msg_obj)
        if not own_indicators:
            file_inheriting.extend(inheriting_sigs)

    _check_profile_used(filename, defaults["indicators"], "file", file_inheriting, defined)
    return {
        "schema_version": 1,
        "source_name": filename,
        "messages": messages_out,
    }


def yaml_file_to_codec_json(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Read a UTF-8 extended Codec YAML file and convert it to canonical Codec JSON."""
    p = pathlib.Path(path)
    text = p.read_text(encoding="utf-8")
    return yaml_to_codec_json(text, filename=p.name)
