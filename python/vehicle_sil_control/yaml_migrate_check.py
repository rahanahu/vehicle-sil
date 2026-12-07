# SPDX-License-Identifier: MIT
"""Read-only migration inspector for vehicle-sil owned YAML files.

Compares legacy per-entry YAML interpretation against the unified YAML 1.2 Core
input contract across simulation, scenario, scenario-template, project,
dashboard, and J1939/CAN Codec YAML files (including referenced templates,
codecs, includes, and project-linked files).

Module-level imports are strictly Python 3.11+ standard-library-only (`python -S`
safe). PyYAML is imported lazily inside `_get_yaml()`.

Never modifies any file and never auto-replaces ambiguous tokens such as `010`.
Findings are ordered so silent semantic changes ("both_ok_diff") appear first,
followed by new contract errors ("new_error"), format version updates
("version_header"), and unverified/unreadable inputs ("unverified_legacy").
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import datetime
from fractions import Fraction
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

from . import codec_yaml as cy
from . import yaml_contract as yc

OWNED_SUFFIXES = (".yaml", ".yml")

FORMAT_HEADERS: dict[str, tuple[str, tuple[int, ...], int]] = {
    "vehicle_sil_simulation": ("simulation", (1, 2), 3),
    "vehicle_sil_scenario": ("scenario", (1,), 2),
    "vehicle_sil_scenario_template": ("template", (1,), 2),
    "vehicle_sil_project": ("project", (1,), 2),
    "vehicle_sil_dashboard": ("dashboard", (1,), 2),
    "vehicle_sil_codec": ("codec", (), 1),
}

CATEGORY_ORDER = {"both_ok_diff": 0, "new_error": 1, "version_header": 2, "unverified_legacy": 3}

_INT64_MIN = -(1 << 63)
_UINT64_MAX = (1 << 64) - 1

_CODEC_RATIONAL_KEYS = frozenset({"scale", "offset", "min", "max"})
_CODEC_MSG_KEYS = frozenset({"pgn", "proprietary_a", "proprietary_b", "can_id", "signals", "name", "<<"})
_CODEC_ROOT_KEYS = frozenset({"namespace", "messages", "indicator_profiles", "defaults", "pgn_defaults", "fill", "indicators"})
_CODEC_HINT_KEYS = _CODEC_ROOT_KEYS | _CODEC_MSG_KEYS - {"messages", "name", "<<"}
_NON_CODEC_ROOT_KEYS = frozenset({"SchemaVersion", "openapi", "swagger", "asyncapi", "jobs"})
_LEGACY_CODEC_INT_RE = re.compile(r"^(?:[-+]?(?:0|[1-9][0-9_]*)|0x[0-9a-fA-F][0-9a-fA-F_]*|0b[01][01_]*)$")
_LEGACY_CODEC_FLOAT_RE = re.compile(
    r"^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$"
)
_LEGACY_BOOL_12_RE = re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$")
_DEC_INT_RE = re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$")
_LEGACY_CPP_DEC_INT_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)$")
_HEX_INT_RE = re.compile(r"^0x[0-9a-fA-F]+$")
_LEGACY_CPP_REAL_RE = re.compile(
    r"^(?:-?(?:0|[1-9][0-9]*)\.[0-9]*(?:[eE][+-]?[0-9]+)?|-\.[0-9]+(?:[eE][+-]?[0-9]+)?|-?(?:0|[1-9][0-9]*)[eE][+-]?[0-9]+)$"
)
_RAPID_OCTAL_RE = re.compile(r"^[+-]?0[oO][0-7]+$")
_RAPID_HEX_UPPER_RE = re.compile(r"^0X[0-9a-fA-F]+$")
_RAPID_LEAD_ZERO_INT_RE = re.compile(r"^[+-]?0[0-9]+$")
_ANCHOR_PREFIX_RE = re.compile(r"^&[^\s]+\s+")

_KeySeg = str | int


@dataclass(frozen=True)
class MigrationFinding:
    """One reported difference, contract error, or version upgrade item."""

    file: str
    line: int
    column: int
    path: str
    raw: str
    category: str
    file_kind: str
    legacy: str
    proposed: str
    fix: str

    def sort_key(self) -> tuple[int, str, int, int, str]:
        return (CATEGORY_ORDER.get(self.category, 99), self.file, self.line, self.column, self.path)


def _get_yaml() -> Any:
    try:
        import yaml  # type: ignore[import-untyped]
    except ImportError as exc:
        raise RuntimeError(
            "migrate-check requires PyYAML "
            "(run with `uv run --no-project --with pyyaml python -m vehicle_sil_control migrate-check ...`, "
            "`uv run --no-project --with-requirements <tools>/python/requirements.txt python -P -m vehicle_sil_control migrate-check ...`, "
            "`pip install pyyaml`, or `uv sync`)"
        ) from exc
    return yaml


def _make_legacy_codec_loader(yaml_mod: Any) -> type[Any]:
    class _LegacyCodecLoader(yaml_mod.SafeLoader):
        pass

    _LegacyCodecLoader.yaml_implicit_resolvers = {
        k: [(t, r) for t, r in v if t not in ("tag:yaml.org,2002:bool", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float")]
        for k, v in yaml_mod.SafeLoader.yaml_implicit_resolvers.items()
    }
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:bool", _LEGACY_BOOL_12_RE, list("tTfF"))
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:int", _LEGACY_CODEC_INT_RE, list("-+0123456789"))
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:float", _LEGACY_CODEC_FLOAT_RE, list("-+0123456789."))
    return _LegacyCodecLoader


def _describe_val(val: Any) -> str:
    if val is None:
        return "null"
    if isinstance(val, bool):
        return f"bool {'true' if val else 'false'}"
    if isinstance(val, int):
        try:
            return f"int {val}"
        except ValueError:
            return f"int (~{val.bit_length()} bits)"
    if isinstance(val, float):
        return f"real {val!r}"
    if isinstance(val, str):
        return f"string {val!r}"
    if isinstance(val, (datetime.date, datetime.datetime)):
        return f"{type(val).__name__} {val.isoformat()!r}"
    if isinstance(val, dict):
        return f"mapping ({len(val)} keys)"
    if isinstance(val, list):
        return f"sequence ({len(val)} items)"
    return f"{type(val).__name__} {val!r}"


def _safe_construct(loader: Any, node: Any) -> tuple[bool, Any]:
    try:
        return True, loader.construct_object(node, deep=True)
    except (Exception, RecursionError) as exc:
        return False, f"unconstructible ({type(exc).__name__}: {exc})"


def _safe_int(text: str, base: int) -> tuple[bool, int | None]:
    if len(text) > 1000:
        return False, None
    try:
        return True, int(text, base)
    except ValueError:
        return False, None


def _guess_owned_kind_from_text(clean_text: str, file_path: Path | None = None) -> str | None:
    """Fallback header/shape detector for owned YAML files that fail legacy `compose_all`."""
    for header_key, (kind, _, _) in FORMAT_HEADERS.items():
        if re.search(rf"(?m)^(?:---[ \t]+|\{{[ \t]*)?['\"]?{re.escape(header_key)}['\"]?[ \t]*:", clean_text):
            return kind
    for non_key in _NON_CODEC_ROOT_KEYS:
        if re.search(rf"(?m)^(?:---[ \t]+|\{{[ \t]*)?['\"]?{re.escape(non_key)}['\"]?[ \t]*:", clean_text):
            return None
    if re.search(r"(?m)^(?:---[ \t]+|\{[ \t]*)?['\"]?messages['\"]?[ \t]*:", clean_text):
        if file_path is not None and ("codec" in file_path.name.lower() or "messages" in file_path.name.lower()):
            return "codec"
        for hint_key in _CODEC_HINT_KEYS:
            if re.search(rf"(?m)(?:^|[ \t{{,-])['\"]?{re.escape(hint_key)}['\"]?[ \t]*:", clean_text):
                return "codec"
    return None


def detect_file_kind(
    root_mapping_keys: set[str], path: Path | None = None, root_node: Any = None, yaml_mod: Any = None
) -> str | None:
    """Identify whether a parsed root mapping belongs to one of vehicle-sil's 6 owned YAML kinds."""
    for header_key, (kind, _, _) in FORMAT_HEADERS.items():
        if header_key in root_mapping_keys:
            return kind
    if "messages" not in root_mapping_keys or (root_mapping_keys & _NON_CODEC_ROOT_KEYS):
        return None
    if root_mapping_keys.issubset(_CODEC_ROOT_KEYS):
        return "codec"
    if path is not None and ("codec" in path.name.lower() or "messages" in path.name.lower()):
        return "codec"
    if root_node is not None and yaml_mod is not None and isinstance(root_node, yaml_mod.MappingNode):
        for k_node, v_node in root_node.value:
            if isinstance(k_node, yaml_mod.ScalarNode) and k_node.value == "messages":
                if isinstance(v_node, yaml_mod.SequenceNode) and v_node.value and isinstance(v_node.value[0], yaml_mod.MappingNode):
                    msg_keys = {str(mk.value) for mk, _ in v_node.value[0].value if isinstance(mk, yaml_mod.ScalarNode)}
                    if msg_keys & _CODEC_MSG_KEYS:
                        return "codec"
                break
    return None


def _collect_references(file_path: Path, file_kind: str, legacy_doc: Any) -> list[tuple[Path, str | None]]:
    """Extract referenced owned YAML files `(path, fallback_kind)` (templates, codecs, includes, project links)."""
    if not isinstance(legacy_doc, dict):
        return []
    refs: list[tuple[Path, str | None]] = []
    base = file_path.parent

    def _add_file(rel: Any, kind_hint: str | None = None) -> None:
        if isinstance(rel, str) and rel.strip():
            cand = (base / rel).resolve()
            if cand.is_file() and cand.suffix.lower() in OWNED_SUFFIXES:
                refs.append((cand, kind_hint))

    def _add_includes(mapping: dict[Any, Any]) -> None:
        for k in ("include", "includes"):
            inc = mapping.get(k)
            for item in ([inc] if isinstance(inc, str) else inc if isinstance(inc, list) else []):
                _add_file(item)

    def _add_codecs(codecs_val: Any) -> None:
        if isinstance(codecs_val, list):
            for item in codecs_val:
                if isinstance(item, str):
                    _add_file(item, "codec")
                elif isinstance(item, dict):
                    _add_file(item.get("file"), "codec")

    if file_kind == "project":
        _add_file(legacy_doc.get("simulation"))
        paths = legacy_doc.get("paths")
        if isinstance(paths, dict):
            _add_file(paths.get("dashboard"))
            scen = paths.get("scenarios")
            for rel in ([scen] if isinstance(scen, str) else scen if isinstance(scen, list) else []):
                if isinstance(rel, str) and rel.strip():
                    d = (base / rel).resolve()
                    if d.is_dir():
                        refs.extend(
                            (c.resolve(), None)
                            for c in sorted(d.rglob("*"))
                            if c.is_file() and c.suffix.lower() in OWNED_SUFFIXES
                        )
    elif file_kind == "simulation":
        _add_includes(legacy_doc)
        networks = legacy_doc.get("networks")
        if isinstance(networks, list):
            for net in networks:
                if isinstance(net, dict):
                    _add_codecs(net.get("codecs"))
        companion = file_path.with_name(f"{file_path.stem}.dashboard.yaml")
        if companion.is_file():
            refs.append((companion.resolve(), None))
    elif file_kind in ("scenario", "template"):
        seen: set[int] = set()

        def _walk_refs(obj: Any) -> None:
            if id(obj) in seen:
                return
            if isinstance(obj, dict):
                seen.add(id(obj))
                _add_file(obj.get("template"))
                _add_codecs(obj.get("codecs"))
                _add_includes(obj)
                for v in obj.values():
                    _walk_refs(v)
            elif isinstance(obj, list):
                seen.add(id(obj))
                for item in obj:
                    _walk_refs(item)

        _walk_refs(legacy_doc)
    return refs


def _extract_simulation_enum_vars(legacy_doc: Any) -> set[str]:
    """Collect `<Participant>.<variable>` names explicitly mapped as enums via `variables.<v>.map`."""
    if not isinstance(legacy_doc, dict):
        return set()
    enums: set[str] = set()

    def _scan_vars(participant_name: Any, vars_obj: Any) -> None:
        if not isinstance(participant_name, str) or not isinstance(vars_obj, dict):
            return
        for var_name, spec in vars_obj.items():
            if isinstance(var_name, str) and isinstance(spec, dict) and isinstance(spec.get("map"), dict):
                enums.add(f"{participant_name}.{var_name}")

    participants = legacy_doc.get("participants")
    if isinstance(participants, list):
        for p in participants:
            if isinstance(p, dict):
                _scan_vars(p.get("name"), p.get("variables"))
    variants = legacy_doc.get("variants")
    if isinstance(variants, dict):
        for v_spec in variants.values():
            if isinstance(v_spec, dict) and isinstance(v_spec.get("participants"), dict):
                for p_name, p_spec in v_spec["participants"].items():
                    if isinstance(p_spec, dict):
                        _scan_vars(p_name, p_spec.get("variables"))
    return enums


def _is_params_context(file_kind: str, key_stack: tuple[_KeySeg, ...]) -> bool:
    """Return True when `key_stack` points to a parameter value in simulation, scenario, or template."""
    if file_kind not in ("simulation", "scenario", "template") or not key_stack:
        return False
    n = len(key_stack)
    if n == 2 and key_stack[0] == "params" and isinstance(key_stack[1], str):
        return True
    if file_kind == "simulation" and n == 4 and key_stack[0] == "variants" and key_stack[2] == "params":
        return True
    if file_kind in ("scenario", "template"):
        if n == 4 and key_stack[0] == "cases" and key_stack[2] == "params":
            return True
        if n == 4 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "params":
            return True
        if n == 3 and key_stack[0] == "parameters" and key_stack[2] == "default":
            return True
        if n == 4 and key_stack[0] == "parameters" and key_stack[2] == "values" and isinstance(key_stack[3], int):
            return True
    return False


def _string_field_rule(
    file_kind: str, key_stack: tuple[_KeySeg, ...], param_decl_types: dict[str, str]
) -> str | None:
    """Return `'required'` (non-null string), `'nullable'` (string or null), or `None` for a scalar field."""
    n = len(key_stack)
    if n == 0:
        return None
    if file_kind == "simulation":
        if key_stack == ("registry_uri",):
            return "required"
        if n == 3 and key_stack[0] == "networks" and isinstance(key_stack[1], int) and key_stack[2] in ("name", "kind"):
            return "required"
        if n == 4 and key_stack[0] == "networks" and isinstance(key_stack[1], int) and key_stack[2] == "codecs" and isinstance(key_stack[3], int):
            return "required"
        if n == 5 and key_stack[0] == "networks" and isinstance(key_stack[1], int) and key_stack[2] == "codecs" and isinstance(key_stack[3], int) and key_stack[4] in ("file", "dbc_mode"):
            return "required"
        if n == 3 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] in ("name", "role", "command"):
            return "required"
        if n == 4 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "command" and isinstance(key_stack[3], int):
            return "required"
        if n == 4 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "network_names":
            return "required"
        if n == 4 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "variables":
            return "required"
        if n == 5 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "variables":
            if key_stack[4] == "from":
                return "required"
            if key_stack[4] == "unit":
                return "nullable"
        if n == 5 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "j1939_nodes" and isinstance(key_stack[3], int) and key_stack[4] == "network":
            return "required"
        if n >= 5 and key_stack[0] == "variants" and key_stack[2] == "participants":
            tail = key_stack[4:]
            if tail == ("command",) or (len(tail) == 2 and tail[0] == "command" and isinstance(tail[1], int)):
                return "required"
            if len(tail) == 2 and tail[0] in ("network_names", "variables"):
                return "required"
            if len(tail) == 3 and tail[0] == "variables":
                if tail[2] == "from":
                    return "required"
                if tail[2] == "unit":
                    return "nullable"
            if len(tail) == 3 and tail[0] == "j1939_nodes" and isinstance(tail[1], int) and tail[2] == "network":
                return "required"
        if n == 3 and key_stack[0] == "faults" and isinstance(key_stack[1], int) and key_stack[2] in ("network", "participant", "controller", "direction"):
            return "required"
    elif file_kind in ("scenario", "template"):
        if key_stack in (("name",), ("samples",)):
            return "required"
        if n == 2 and key_stack[0] == "only" and isinstance(key_stack[1], int):
            return "required"
        if n == 3 and key_stack[0] == "cases" and key_stack[2] == "name":
            return "required"
        if n == 4 and key_stack[0] == "cases" and key_stack[2] == "only" and isinstance(key_stack[3], int):
            return "required"
        if n == 5 and key_stack[0] == "inputs" and key_stack[2] == "dither" and key_stack[3] == "noise" and key_stack[4] == "distribution":
            return "required"
        if n == 3 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] in ("name", "template"):
            return "required"
        if n == 2 and key_stack[0] == "codecs" and isinstance(key_stack[1], int):
            return "required"
        if n == 3 and key_stack[0] == "codecs" and isinstance(key_stack[1], int) and key_stack[2] in ("network", "file", "dbc_mode"):
            return "required"
        if n == 3 and key_stack[0] == "faults" and isinstance(key_stack[1], int) and key_stack[2] in ("network", "participant", "controller", "direction"):
            return "required"
        if n >= 5 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] in ("expect", "wait_until"):
            if n == 5 and key_stack[4] == "variable":
                return "required"
            if n == 6 and key_stack[4] in ("eq", "ne", "ge", "le", "gt", "lt", "near") and key_stack[5] == "variable":
                return "required"
        if n >= 4 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "expect_can":
            tail = key_stack[3:]
            if tail in (("network",), ("match",)):
                return "required"
            if len(tail) == 2 and tail[0] in ("j1939", "raw") and tail[1] == "message":
                return "required"
            if len(tail) == 3 and tail[0] == "expect" and tail[2] in ("state", "special"):
                return "required"
        if n >= 5 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "wave":
            tail = key_stack[4:]
            if tail in (("distribution",), ("sweep",), ("interpolation",), ("unit",)):
                return "required"
            if len(tail) == 2 and (
                (tail[0] == "noise" and tail[1] == "distribution")
                or (tail[0] == "chirp" and tail[1] == "sweep")
                or (tail[0] == "points" and tail[1] in ("file", "value", "interpolation"))
            ):
                return "required"
        if n == 3 and key_stack[0] == "parameters" and key_stack[2] == "type":
            return "required"
        if n == 3 and key_stack[0] == "parameters" and isinstance(key_stack[1], str) and key_stack[2] == "default":
            if param_decl_types.get(key_stack[1]) == "string":
                return "required"
        if n == 4 and key_stack[0] == "parameters" and isinstance(key_stack[1], str) and key_stack[2] == "values" and isinstance(key_stack[3], int):
            if param_decl_types.get(key_stack[1]) == "string":
                return "required"
    elif file_kind == "codec":
        if key_stack in (("namespace",), ("indicators",)):
            return "required"
        if n == 3 and key_stack[0] == "messages" and isinstance(key_stack[1], int) and key_stack[2] in ("name", "indicators", "comment"):
            return "required"
        if n == 4 and key_stack[0] == "messages" and isinstance(key_stack[1], int) and key_stack[2] == "selector" and key_stack[3] in ("signal", "byte_order"):
            return "required"
        if n == 5 and key_stack[0] == "messages" and isinstance(key_stack[1], int) and key_stack[2] == "signals" and isinstance(key_stack[3], int) and key_stack[4] in ("name", "unit", "byte_order", "indicators", "comment"):
            return "required"
    elif file_kind == "project":
        if key_stack == ("simulation",):
            return "required"
        if key_stack in (("paths", "dashboard"), ("paths", "scenarios"), ("paths", "recordings")):
            return "required"
        if n == 3 and key_stack[0] == "paths" and key_stack[1] == "scenarios" and isinstance(key_stack[2], int):
            return "required"
    elif file_kind == "dashboard":
        if key_stack == ("title",):
            return "required"
        if n == 2 and key_stack[0] == "panels" and isinstance(key_stack[1], int):
            return "required"
        if n == 3 and key_stack[0] == "sections" and isinstance(key_stack[1], int) and key_stack[2] == "title":
            return "required"
        if n == 5 and key_stack[0] == "sections" and isinstance(key_stack[1], int) and key_stack[2] == "items" and isinstance(key_stack[3], int) and key_stack[4] in ("variable", "widget", "label", "panel", "auto"):
            return "required"
        if n == 6 and key_stack[0] == "sections" and isinstance(key_stack[1], int) and key_stack[2] == "items" and isinstance(key_stack[3], int) and key_stack[4] == "variables" and isinstance(key_stack[5], int):
            return "required"
    return None


def _scenario_var_value_target(file_kind: str, key_stack: tuple[_KeySeg, ...]) -> str | None:
    """Return `<Participant>.<var>` if `key_stack` is a variable value in `set`/`expect`/`wait_until`."""
    if file_kind not in ("scenario", "template") or len(key_stack) < 4:
        return None
    if key_stack[0] != "steps" or not isinstance(key_stack[1], int):
        return None
    step_key = key_stack[2]
    if step_key == "set" and len(key_stack) == 4 and isinstance(key_stack[3], str):
        return key_stack[3]
    if step_key in ("expect", "wait_until") and isinstance(key_stack[3], str):
        if len(key_stack) == 4:
            return key_stack[3]
        if len(key_stack) == 5 and key_stack[4] in ("eq", "ne"):
            return key_stack[3]
    return None


def _is_expect_can_signal_value(file_kind: str, key_stack: tuple[_KeySeg, ...]) -> bool:
    """Return True for decoded CAN signal value positions in `steps[].expect_can.expect.<sig>`."""
    if file_kind not in ("scenario", "template") or len(key_stack) < 5:
        return False
    if key_stack[0] != "steps" or not isinstance(key_stack[1], int) or key_stack[2] != "expect_can":
        return False
    if key_stack[3] != "expect" or not isinstance(key_stack[4], str):
        return False
    return len(key_stack) == 5 or (len(key_stack) == 6 and key_stack[5] in ("eq", "ne"))


def _legacy_scalar_value(
    file_kind: str, node: Any, safe_loader: Any, codec_loader: Any, *, in_params: bool = False
) -> tuple[str, Any, bool]:
    if node.style in ("'", '"', "|", ">") or file_kind in ("dashboard", "project", "codec"):
        loader = codec_loader if (file_kind == "codec" and node.style is None) else safe_loader
        ok, val = _safe_construct(loader, node)
        return (_describe_val(val), val, True) if ok else (str(val), None, False)

    text = node.value
    if text in ("", "null", "Null", "NULL", "~"):
        return "null", None, True
    if text == "true":
        return "bool true", True, True
    if text == "false":
        return "bool false", False, True
    if text in ("True", "TRUE"):
        if file_kind == "simulation" and not in_params:
            return "bool true", True, True
        return f"string {text!r}", text, True
    if text in ("False", "FALSE"):
        if file_kind == "simulation" and not in_params:
            return "bool false", False, True
        return f"string {text!r}", text, True
    for rx, base, note in (
        (_RAPID_LEAD_ZERO_INT_RE, 10, f" (or string {text!r} in string fields)"),
        (_RAPID_OCTAL_RE, 8, " (unsigned fields) / error (signed)"),
        (_RAPID_HEX_UPPER_RE, 16, " (scenario/enum)"),
        (_LEGACY_CPP_DEC_INT_RE, 10, ""),
        (_HEX_INT_RE, 16, ""),
    ):
        if rx.fullmatch(text):
            ok, iv = _safe_int(text, base)
            return (f"int {iv}{note}", iv, True) if ok else (f"int ({len(text)} chars)", None, False)
    if _LEGACY_CPP_REAL_RE.fullmatch(text):
        flt = float(text)
        return f"real {flt!r}", flt, True
    return f"string {text!r}", text, True


def _suggest_fix_for_diff(file_kind: str, path: str, raw: str, legacy_val: Any, new_node: yc.YamlNode) -> str:
    if isinstance(legacy_val, bool) and new_node.kind == "string":
        return f"Write {'true' if legacy_val else 'false'} for boolean, or \"{raw}\" if string '{raw}' is intended."
    if isinstance(legacy_val, str) and new_node.kind == "int":
        return f"Write \"{raw}\" to preserve string '{raw}', or {new_node.value} for an integer."
    if isinstance(legacy_val, str) and new_node.kind == "real":
        return f"Write \"{raw}\" to keep a string, or {new_node.value!r} for a real number."
    if isinstance(legacy_val, str) and new_node.kind == "bool":
        return f"Write \"{raw}\" to preserve string '{raw}', or {'true' if new_node.value else 'false'} for a boolean."
    if isinstance(legacy_val, int) and new_node.kind == "string" and ":" in raw:
        return f"Write {legacy_val} for the YAML 1.1 base-60 integer, or \"{raw}\" for string '{raw}'."
    if isinstance(legacy_val, (datetime.date, datetime.datetime)) and new_node.kind == "string":
        return f"YAML 1.2 treats '{raw}' as string; quote \"{raw}\" to be explicit."
    return f"Review intended type at {path or '<root>'}: legacy={_describe_val(legacy_val)}, new={_describe_val(new_node.value)}."


def _has_explicit_container_tag(node: Any, raw: str, yaml_mod: Any) -> bool:
    if not raw.startswith("!"):
        return False
    if isinstance(node, yaml_mod.MappingNode) and node.value:
        return node.value[0][0].start_mark.index > node.start_mark.index
    if isinstance(node, yaml_mod.SequenceNode) and node.value:
        return node.value[0].start_mark.index > node.start_mark.index
    return True


def _legacy_codec_rational(legacy_val: Any) -> Fraction | None:
    """Evaluate a legacy codec rational value exactly as legacy `codec_yaml._number()` did."""
    if isinstance(legacy_val, bool) or legacy_val is None:
        return None
    if isinstance(legacy_val, int):
        frac = Fraction(legacy_val)
    elif isinstance(legacy_val, float):
        if not math.isfinite(legacy_val):
            return None
        return Fraction(repr(legacy_val))
    elif isinstance(legacy_val, str):
        if len(legacy_val) > 256:
            return None
        stripped = legacy_val.strip()
        exp_m = re.search(r"[eE]([+-]?[0-9]+)", stripped)
        if exp_m is not None and abs(int(exp_m.group(1))) > 1000:
            return None
        try:
            frac = Fraction(stripped)
        except (ValueError, ZeroDivisionError):
            return None
    else:
        return None
    try:
        as_double = float(frac)
    except OverflowError:
        return None
    if not math.isfinite(as_double) or (frac != 0 and as_double == 0.0):
        return None
    return frac


def _inspect_codec_rational(add: Any, path: str, legacy_val: Any, node: yc.YamlNode) -> bool:
    """Compare legacy codec rational evaluation against actual `codec_yaml._number(node)`.

    Returns True when the field is semantically evaluated as a codec rational so the caller
    skips raw YAML scalar-type diffs (e.g. `1.00000000000000001e0` or `1e3`, where legacy
    parsed a string and new YAML 1.2 parses a real, yet both evaluate to the identical Fraction).
    """
    legacy_frac = _legacy_codec_rational(legacy_val)
    if legacy_frac is None:
        return False
    try:
        exact_new = cy._number(path or "<root>", node)
    except cy.CanCodecYamlError:
        try:
            yc.parse_exact_rational(node)
        except yc.YamlContractError as err:
            err_desc = f"error [{err.code}] {err.message}"
        else:
            err_desc = f"error [yaml-number-range] {node.raw} does not fit in a double"
        legacy_src = (
            f"Fraction({legacy_frac}) via legacy Fraction(str.strip())"
            if isinstance(legacy_val, str)
            else f"Fraction({legacy_frac})"
        )
        add(
            node.line, node.column, path, node.raw, "new_error",
            legacy_src,
            err_desc,
            f"Write a strict decimal or fraction without surrounding spaces or leading zeros (e.g. {legacy_frac.numerator}/{legacy_frac.denominator} or {legacy_frac}).",
        )
        return True
    if exact_new != legacy_frac:
        legacy_desc = (
            f"float-rounded Fraction({legacy_frac}) from float({legacy_val!r})"
            if isinstance(legacy_val, float)
            else f"Fraction({legacy_frac})"
        )
        add(
            node.line, node.column, path, node.raw, "both_ok_diff",
            legacy_desc,
            f"exact decimal Fraction({exact_new})",
            f"Write {legacy_frac} if the legacy rounded boundary was intended, or quote \"{node.raw}\" to use the exact decimal value consistently.",
        )
    return True


def _check_version_header(
    yaml_mod: Any, clean_text: str, file_kind: str, root_node: Any, root_keys: set[str], add: Any
) -> None:
    if file_kind == "codec" and "vehicle_sil_codec" not in root_keys:
        add(1, 1, "vehicle_sil_codec", "", "version_header", "missing header (legacy unversioned codec YAML)",
            "requires 'vehicle_sil_codec: 1'", "After resolving any value/syntax findings above, add 'vehicle_sil_codec: 1' at the top level.")
        return
    for hdr_key, (hdr_kind, legacy_vers, target_ver) in FORMAT_HEADERS.items():
        if hdr_kind != file_kind:
            continue
        for k_node, v_node in root_node.value:
            if isinstance(k_node, yaml_mod.ScalarNode) and k_node.value == hdr_key:
                sm, em = v_node.start_mark, v_node.end_mark
                raw_ver = clean_text[sm.index : em.index]
                if isinstance(v_node, yaml_mod.ScalarNode) and v_node.style is None and _DEC_INT_RE.fullmatch(v_node.value):
                    ok, ver_int = _safe_int(v_node.value, 10)
                    if ok and ver_int == target_ver:
                        return
                    if ok and ver_int in legacy_vers:
                        add(sm.line + 1, sm.column + 1, hdr_key, raw_ver, "version_header", f"int {ver_int}",
                            f"requires '{hdr_key}: {target_ver}'",
                            f"After resolving any value/syntax findings above, update '{hdr_key}: {ver_int}' to '{hdr_key}: {target_ver}'.")
                        return
                add(sm.line + 1, sm.column + 1, hdr_key, raw_ver, "new_error", f"non-integer version {raw_ver!r}",
                    f"error [yaml-format-version] expected integer {target_ver} for '{hdr_key}'",
                    f"Write integer '{hdr_key}: {target_ver}' instead of {raw_ver!r}.")
                return


def _scan_document_tokens(yaml_mod: Any, clean_text: str, safe_loader_cls: type[Any], add: Any) -> None:
    try:
        tok_loader = safe_loader_cls(clean_text)
        while tok_loader.check_token():
            tok = tok_loader.get_token()
            sm, em = tok.start_mark, tok.end_mark
            line, col = sm.line + 1, sm.column + 1
            if isinstance(tok, yaml_mod.DirectiveToken):
                raw_dir = clean_text[sm.index : em.index]
                if tok.name == "YAML":
                    if tok.value != (1, 2) or not yc.is_valid_yaml_12_directive(raw_dir):
                        add(line, col, "", raw_dir, "new_error", f"YAML directive {raw_dir!r}",
                            f"error [yaml-version] unsupported YAML directive {raw_dir!r}",
                            "Remove the directive or update it to '%YAML 1.2' followed by '---'.")
                elif tok.name == "TAG":
                    add(line, col, "", raw_dir, "new_error", f"YAML directive {raw_dir!r}",
                        f"error [yaml-syntax] explicit %TAG directive {raw_dir!r} is not allowed",
                        "Remove the %TAG directive and all explicit tags.")
                else:
                    add(line, col, "", raw_dir, "new_error", f"YAML directive {raw_dir!r}",
                        f"error [yaml-version] unknown YAML directive '%{tok.name}' is not allowed",
                        "Remove the unknown directive.")
            elif isinstance(tok, yaml_mod.AnchorToken):
                add(line, col, "", f"&{tok.value}", "new_error", f"YAML anchor '&{tok.value}'",
                    f"error [yaml-syntax] YAML anchor '&{tok.value}' is not allowed",
                    f"Inline the value anchored by '&{tok.value}' directly where it is used.")
            elif isinstance(tok, yaml_mod.AliasToken):
                add(line, col, "", f"*{tok.value}", "new_error", f"YAML alias '*{tok.value}'",
                    f"error [yaml-syntax] YAML alias '*{tok.value}' is not allowed",
                    f"Replace '*{tok.value}' with the expanded value.")
    except Exception:
        pass


def _extract_param_decl_types(yaml_mod: Any, root_node: Any) -> dict[str, str]:
    """Read declared `parameters.<name>.type` values from a scenario or template MappingNode."""
    types: dict[str, str] = {}
    if not isinstance(root_node, yaml_mod.MappingNode):
        return types
    for k_node, v_node in root_node.value:
        if isinstance(k_node, yaml_mod.ScalarNode) and k_node.value == "parameters" and isinstance(v_node, yaml_mod.MappingNode):
            for pk, pv in v_node.value:
                if isinstance(pk, yaml_mod.ScalarNode) and isinstance(pv, yaml_mod.MappingNode):
                    for fk, fv in pv.value:
                        if isinstance(fk, yaml_mod.ScalarNode) and fk.value == "type" and isinstance(fv, yaml_mod.ScalarNode):
                            types[str(pk.value)] = str(fv.value)
            break
    return types


def _walk_legacy_nodes(
    yaml_mod: Any,
    clean_text: str,
    file_display: str,
    file_kind: str,
    root_node: Any,
    safe_loader: Any,
    codec_loader: Any,
    add: Any,
    *,
    known_enum_vars: set[str] | None = None,
    bool_var_candidates: list[tuple[str, str, int, int, str, str, str]] | None = None,
) -> None:
    active_ids: set[int] = set()
    visited_shared: set[int] = set()
    param_decl_types = _extract_param_decl_types(yaml_mod, root_node) if file_kind in ("scenario", "template") else {}

    def _walk(node: Any, path: str, key_stack: tuple[_KeySeg, ...]) -> None:
        nid = id(node)
        sm, em = node.start_mark, node.end_mark
        line, col = sm.line + 1, sm.column + 1
        if nid in active_ids:
            add(line, col, path, "", "new_error", "cyclic alias reference",
                "error [yaml-syntax] YAML aliases and cyclic references are not allowed",
                "Remove the alias and cyclic structure.")
            return
        if nid in visited_shared:
            return
        orig_raw = clean_text[sm.index : em.index]
        raw = _ANCHOR_PREFIX_RE.sub("", orig_raw, count=1) if orig_raw.startswith("&") else orig_raw
        raw_start_idx = sm.index + (len(orig_raw) - len(raw))

        if isinstance(node, yaml_mod.ScalarNode) and raw.startswith("!"):
            tag_tok = raw.split(None, 1)[0]
            ok, lv = _safe_construct(codec_loader if file_kind == "codec" else safe_loader, node)
            desc = _describe_val(lv) if ok else f"tagged value ({tag_tok} {node.value!r})"
            add(line, col, path, raw, "new_error", desc, f"error [yaml-syntax] explicit YAML tag {tag_tok!r} is not allowed",
                f"Remove explicit tag {tag_tok!r} and write the plain/quoted value matching {desc}.")
            return
        if isinstance(node, (yaml_mod.MappingNode, yaml_mod.SequenceNode)) and _has_explicit_container_tag(node, raw, yaml_mod):
            tag_tok = raw.split(None, 1)[0]
            add(line, col, path, tag_tok, "new_error", f"explicitly tagged container ({tag_tok})",
                f"error [yaml-syntax] explicit YAML tag {tag_tok!r} is not allowed", f"Remove explicit tag {tag_tok!r}.")

        active_ids.add(nid)
        try:
            if isinstance(node, yaml_mod.MappingNode):
                seen_keys: dict[str, tuple[int, int]] = {}
                for k_node, v_node in node.value:
                    k_sm, k_em = k_node.start_mark, k_node.end_mark
                    kl, kc = k_sm.line + 1, k_sm.column + 1
                    if not isinstance(k_node, yaml_mod.ScalarNode):
                        add(kl, kc, path, clean_text[k_sm.index : k_em.index], "new_error", "complex mapping key",
                            "error [yaml-syntax] mapping keys must be simple string scalars", "Replace complex mapping key with a simple string key.")
                        continue
                    k_raw, k_str = clean_text[k_sm.index : k_em.index], str(k_node.value)
                    if k_raw.startswith("!"):
                        tag_tok = k_raw.split(None, 1)[0]
                        add(kl, kc, yc.format_path(path, k_str), k_raw, "new_error", f"tagged key {k_raw!r}",
                            f"error [yaml-syntax] explicit YAML tag {tag_tok!r} is not allowed", f"Remove explicit tag {tag_tok!r} on key {k_str!r}.")
                    child_path = yc.format_path(path, k_str)
                    if k_str == "<<":
                        orig_pairs = list(node.value)
                        try:
                            ok, exp = _safe_construct(codec_loader if file_kind == "codec" else safe_loader, node)
                        finally:
                            node.value = orig_pairs
                        preview = "YAML merge key"
                        if ok and isinstance(exp, dict):
                            items_s = ", ".join(f"{ek}: {ev!r}" for ek, ev in list(exp.items())[:6])
                            preview = f"expanded mapping {{{items_s}{', ...' if len(exp) > 6 else ''}}}"
                        add(kl, kc, child_path, k_raw, "new_error", preview,
                            "error [yaml-syntax] mapping key '<<' is reserved (YAML merge keys are not supported)",
                            "Inline the merged keys and their effective overridden values explicitly into this mapping.")
                        continue
                    if k_node.style == '"':
                        try:
                            k_str = yc.decode_double_quoted_scalar(clean_text, k_sm.index, k_raw, k_node.value, path=path, source=file_display)
                            child_path = yc.format_path(path, k_str)
                        except yc.YamlContractError as err:
                            add(err.line, err.column, path, k_raw, "new_error", f"quoted key {k_raw!r}", f"error [{err.code}] {err.message}", err.message)
                    elif k_node.style is None and not k_raw.startswith("!"):
                        try:
                            rk = yc.resolve_plain_scalar(k_node.value, raw=k_raw, line=kl, column=kc, path=path, source=file_display)
                            if rk.kind != "string":
                                add(kl, kc, path, k_raw, "new_error", f"non-string key {k_raw!r}",
                                    f"error [yaml-type] mapping key must be a string, found {rk.kind}", f"Quote key as \"{k_raw}\".")
                        except yc.YamlContractError as err:
                            add(err.line, err.column, path, k_raw, "new_error", f"key {k_raw!r}", f"error [{err.code}] {err.message}", f"Quote key as \"{k_raw}\" or rename.")
                    if k_str in seen_keys:
                        fl, fc = seen_keys[k_str]
                        add(kl, kc, child_path, k_raw, "new_error", f"duplicate key {k_str!r} (first at {fl}:{fc})",
                            "error [yaml-duplicate-key] duplicate mapping key", f"Remove or rename the duplicate key {k_str!r}.")
                    else:
                        seen_keys[k_str] = (kl, kc)
                    _walk(v_node, child_path, (*key_stack, k_str))
            elif isinstance(node, yaml_mod.SequenceNode):
                for idx, item in enumerate(node.value):
                    _walk(item, yc.format_path(path, idx), (*key_stack, idx))
            elif isinstance(node, yaml_mod.ScalarNode):
                in_params = _is_params_context(file_kind, key_stack)
                legacy_desc, legacy_val, comparable = _legacy_scalar_value(
                    file_kind, node, safe_loader, codec_loader, in_params=in_params
                )
                style = node.style or ""
                try:
                    if style == '"':
                        decoded = yc.decode_double_quoted_scalar(clean_text, raw_start_idx, raw, node.value, path=path, source=file_display)
                        new_node = yc.YamlNode("string", decoded, raw, True, line, col, path, style)
                    elif style in ("'", "|", ">"):
                        new_node = yc.YamlNode("string", node.value, raw, True, line, col, path, style)
                    else:
                        new_node = yc.resolve_plain_scalar(node.value, raw=raw, line=line, column=col, path=path, source=file_display)
                except yc.YamlContractError as err:
                    fix = f"{err.message} Do not auto-replace without verifying the intended value (or quote \"{raw[:64]}\" if string)." if yc.is_ambiguous_leading_zero(node.value) else err.message
                    add(err.line, err.column, path, raw[:64], "new_error", legacy_desc, f"error [{err.code}] {err.message}", fix)
                    return

                leaf_key = key_stack[-1] if key_stack and isinstance(key_stack[-1], str) else ""
                if file_kind == "codec" and new_node.kind == "null":
                    is_prop_a = (
                        len(key_stack) == 3
                        and key_stack[0] == "messages"
                        and isinstance(key_stack[1], int)
                        and key_stack[2] == "proprietary_a"
                    )
                    if not is_prop_a:
                        field_name = str(key_stack[-1]) if key_stack else "<root>"
                        add(
                            line, col, path, raw, "new_error",
                            "null (accepted as empty/omitted in legacy codec YAML)",
                            f"error [yaml-type] found null; omit '{field_name}' instead of setting it to null",
                            f"Omit '{field_name}' instead of setting it to null (or write an empty list/mapping if required).",
                        )
                        return

                if file_kind == "codec" and leaf_key in _CODEC_RATIONAL_KEYS:
                    if _inspect_codec_rational(add, path, legacy_val, new_node):
                        return

                if file_kind == "dashboard" and "options" in key_stack and new_node.kind == "int":
                    if not yc.is_safe_js_int(new_node.value):
                        add(line, col, path, raw, "new_error", f"int {legacy_val} (precision lost in JS Number)",
                            f"error [yaml-number-range] integer outside JS safe range ±{yc.JS_MAX_SAFE_INT}",
                            f"Quote \"{raw}\" to pass exact identifier/integer as a string.")
                        return

                if in_params and new_node.kind == "int" and not (_INT64_MIN <= new_node.value <= _UINT64_MAX):
                    add(
                        line, col, path, raw, "new_error",
                        f"string {raw!r} (exceeded 64-bit integer in legacy params)",
                        f"error [yaml-number-range] integer '{raw}' is outside the 64-bit integer range",
                        f"Quote \"{raw}\" to pass the value as a string, or use a 64-bit integer.",
                    )
                    return

                str_rule = _string_field_rule(file_kind, key_stack, param_decl_types)
                if str_rule is not None and not new_node.quoted:
                    disallowed = new_node.kind != "string" if str_rule == "required" else new_node.kind not in ("string", "null")
                    if disallowed:
                        add(
                            line, col, path, raw, "new_error",
                            f"string {raw!r} (accepted as text in legacy string field)" if file_kind in ("simulation", "scenario", "template") else legacy_desc,
                            f"error [yaml-type] string field requires a string, found {new_node.kind} {raw!r}",
                            f"Quote \"{raw}\" so YAML 1.2 Core parses it as a string.",
                        )
                        return

                if _is_expect_can_signal_value(file_kind, key_stack) and new_node.kind in ("bool", "null"):
                    add(
                        line, col, path, raw, "new_error",
                        f"string {raw!r} (enumerator/text in legacy)" if new_node.kind == "bool" else "null",
                        f"error [yaml-type] CAN signal expectation requires a number or enumerator string, found {new_node.kind} {raw!r}",
                        f"Quote \"{raw}\" if '{raw}' is an enumerator name.",
                    )
                    return

                var_target = _scenario_var_value_target(file_kind, key_stack)
                if var_target is not None:
                    if new_node.kind == "null":
                        add(
                            line, col, path, raw, "new_error", "null",
                            f"error [yaml-type] variable '{var_target}' value cannot be null",
                            f"Provide a valid value for '{var_target}', or quote \"{raw}\" if an enum item name.",
                        )
                        return
                    if new_node.kind == "bool" and raw == raw.lower():
                        if known_enum_vars is not None and var_target in known_enum_vars:
                            add(
                                line, col, path, raw, "new_error",
                                f"enum item {raw!r} (accepted as unquoted enum name in legacy)",
                                f"error [yaml-type] enum variable '{var_target}' expects an item name (string) or integer, found bool {raw!r}",
                                f"Quote \"{raw}\" so YAML 1.2 Core passes it as an enum item name.",
                            )
                            return
                        if bool_var_candidates is not None:
                            bool_var_candidates.append((file_display, file_kind, line, col, path, raw, var_target))

                if comparable and (
                    type(legacy_val) is not type(new_node.value)
                    or (isinstance(legacy_val, float) and isinstance(new_node.value, float)
                        and not ((math.isnan(legacy_val) and math.isnan(new_node.value)) or legacy_val == new_node.value))
                    or (not isinstance(legacy_val, float) and legacy_val != new_node.value)
                ):
                    add(line, col, path, raw, "both_ok_diff", legacy_desc, _describe_val(new_node.value),
                        _suggest_fix_for_diff(file_kind, path, raw, legacy_val, new_node))
        finally:
            active_ids.discard(nid)
            visited_shared.add(nid)

    _walk(root_node, "", ())


def inspect_yaml_text(
    text: str,
    *,
    file_display: str,
    file_kind_override: str | None = None,
    file_path: Path | None = None,
    explicit: bool = True,
    known_enum_vars: set[str] | None = None,
    _bool_var_candidates: list[tuple[str, str, int, int, str, str, str]] | None = None,
) -> tuple[str | None, list[MigrationFinding], Any]:
    """Inspect one YAML text and return `(detected_kind, findings, legacy_doc)`."""
    yaml_mod = _get_yaml()
    findings: list[MigrationFinding] = []
    contract_error: yc.YamlContractError | None = None
    try:
        yc.parse_yaml(text, source=file_display)
    except yc.YamlContractError as err:
        contract_error = err

    clean_text = text[1:] if text.startswith("\ufeff") else text
    safe_loader_cls, codec_loader_cls = yaml_mod.SafeLoader, _make_legacy_codec_loader(yaml_mod)

    legacy_root_node: Any = None
    extra_docs_found = False
    try:
        docs = list(yaml_mod.compose_all(clean_text, Loader=safe_loader_cls))
        legacy_root_node = docs[0] if docs else None
        extra_docs_found = len(docs) > 1
    except Exception as exc:
        guessed_kind = file_kind_override or _guess_owned_kind_from_text(clean_text, file_path)
        if guessed_kind is None and not explicit:
            return None, [], None
        reported_kind = guessed_kind or "unknown"
        proposed = f"error [{contract_error.code}] {contract_error.message}" if contract_error else "parsed under new contract"
        findings.append(MigrationFinding(
            file_display, contract_error.line if contract_error else 1, contract_error.column if contract_error else 1,
            contract_error.path if contract_error else "", (contract_error.raw or "") if contract_error else "",
            "unverified_legacy", reported_kind, f"unreadable by legacy loader ({exc})", proposed,
            "Fix YAML syntax or verify manually with the legacy tool; do not treat as migrated.",
        ))
        return reported_kind, findings, None

    if not isinstance(legacy_root_node, yaml_mod.MappingNode):
        guessed_kind = file_kind_override or _guess_owned_kind_from_text(clean_text, file_path)
        if contract_error is not None and (guessed_kind is not None or explicit):
            reported_kind = guessed_kind or "unknown"
            findings.append(MigrationFinding(
                file_display, contract_error.line, contract_error.column, contract_error.path,
                contract_error.raw or "", "new_error", reported_kind, "legacy parsed",
                f"error [{contract_error.code}] {contract_error.message}", contract_error.message,
            ))
            return reported_kind, findings, None
        return file_kind_override, findings, None

    root_keys = {str(k.value) for k, _ in legacy_root_node.value if isinstance(k, yaml_mod.ScalarNode)}
    file_kind = detect_file_kind(root_keys, file_path, legacy_root_node, yaml_mod) or file_kind_override
    if file_kind is None:
        return None, [], None

    def add(line: int, col: int, path: str, raw: str, category: str, legacy: str, proposed: str, fix: str) -> None:
        findings.append(MigrationFinding(file_display, line, col, path, raw, category, file_kind, legacy, proposed, fix))

    safe_loader, codec_loader = safe_loader_cls(clean_text), codec_loader_cls(clean_text)
    _check_version_header(yaml_mod, clean_text, file_kind, legacy_root_node, root_keys, add)
    _walk_legacy_nodes(
        yaml_mod,
        clean_text,
        file_display,
        file_kind,
        legacy_root_node,
        safe_loader,
        codec_loader,
        add,
        known_enum_vars=known_enum_vars,
        bool_var_candidates=_bool_var_candidates,
    )
    _scan_document_tokens(yaml_mod, clean_text, safe_loader_cls, add)

    # Construct legacy_doc AFTER walking nodes because PyYAML's flatten_mapping mutates MappingNode.value in-place.
    ok_doc, legacy_doc_val = _safe_construct(codec_loader if file_kind == "codec" else safe_loader, legacy_root_node)
    legacy_doc = legacy_doc_val if ok_doc else None

    if extra_docs_found:
        add(contract_error.line if contract_error else 1, contract_error.column if contract_error else 1, "", "---",
            "new_error", "multiple YAML documents", "error [yaml-syntax] expected a single YAML document, found a second document",
            "Remove trailing '---' or move additional documents into separate files.")

    if contract_error is not None and not any(
        f.category == "new_error" and f.line == contract_error.line and f.column == contract_error.column and f"[{contract_error.code}]" in f.proposed
        for f in findings
    ):
        add(contract_error.line, contract_error.column, contract_error.path, contract_error.raw or "", "new_error",
            "accepted by legacy loader", f"error [{contract_error.code}] {contract_error.message}", contract_error.message)

    return file_kind, findings, legacy_doc


def inspect_paths(
    inputs: list[Path], *, base_dir: Path | None = None, follow_references: bool = True
) -> tuple[list[str], list[MigrationFinding]]:
    """Inspect files and directories (following owned YAML references), returning `(checked_files, sorted_findings)`."""
    queue: list[tuple[Path, bool, str | None]] = []
    for raw_p in inputs:
        p = raw_p.resolve()
        if p.is_dir():
            queue.extend(
                (c.resolve(), False, None)
                for c in sorted(p.rglob("*"))
                if c.is_file() and c.suffix.lower() in OWNED_SUFFIXES
            )
        elif p.is_file():
            queue.append((p, True, None))
        else:
            raise FileNotFoundError(f"path not found: {raw_p}")

    visited: set[Path] = set()
    checked_files: list[str] = []
    all_findings: list[MigrationFinding] = []
    known_enum_vars: set[str] = set()
    bool_var_candidates: list[tuple[str, str, int, int, str, str, str]] = []
    display_root = (base_dir or Path.cwd()).resolve()

    while queue:
        current, is_explicit, kind_hint = queue.pop(0)
        if current in visited:
            continue
        visited.add(current)
        try:
            display = current.relative_to(display_root).as_posix()
        except ValueError:
            display = current.as_posix()
        try:
            text = current.read_bytes().decode("utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            checked_files.append(display)
            all_findings.append(MigrationFinding(
                display, 1, 1, "", "", "unverified_legacy", kind_hint or "unknown",
                f"unreadable ({exc})", "error [yaml-syntax] file must be readable UTF-8", "Ensure the file exists and is valid UTF-8.",
            ))
            continue
        file_kind, findings, legacy_doc = inspect_yaml_text(
            text,
            file_display=display,
            file_kind_override=kind_hint,
            file_path=current,
            explicit=is_explicit,
            _bool_var_candidates=bool_var_candidates,
        )
        if file_kind is None and not findings:
            continue
        checked_files.append(display)
        all_findings.extend(findings)
        if file_kind == "simulation" and legacy_doc is not None:
            known_enum_vars.update(_extract_simulation_enum_vars(legacy_doc))
        if follow_references and file_kind is not None and legacy_doc is not None:
            for ref, ref_kind in _collect_references(current, file_kind, legacy_doc):
                if ref not in visited:
                    queue.append((ref, True, ref_kind))

    if known_enum_vars and bool_var_candidates:
        for file_disp, f_kind, line, col, path, raw, var_target in bool_var_candidates:
            if var_target in known_enum_vars:
                all_findings.append(MigrationFinding(
                    file_disp, line, col, path, raw, "new_error", f_kind,
                    f"enum item {raw!r} (accepted as unquoted enum name in legacy)",
                    f"error [yaml-type] enum variable '{var_target}' expects an item name (string) or integer, found bool {raw!r}",
                    f"Quote \"{raw}\" so YAML 1.2 Core passes it as an enum item name.",
                ))

    all_findings.sort(key=lambda f: f.sort_key())
    return checked_files, all_findings


def format_report(checked_files: list[str], findings: list[MigrationFinding]) -> str:
    """Render a human-readable migration report with 'both_ok_diff' items first."""
    lines = [f"Checked {len(checked_files)} owned YAML file(s); {len(findings)} finding(s)."]
    if not findings:
        return "\n".join(lines)
    section_titles = {
        "both_ok_diff": "BOTH SUCCEED BUT DIFFER (check first — silent semantic change risk)",
        "new_error": "REJECTED BY NEW YAML CONTRACT (explicit error)",
        "version_header": "FORMAT VERSION HEADER UPDATES",
        "unverified_legacy": "UNVERIFIED / UNREADABLE INPUTS",
    }
    for cat in ("both_ok_diff", "new_error", "version_header", "unverified_legacy"):
        items = [f for f in findings if f.category == cat]
        if not items:
            continue
        lines.extend(["", f"== {section_titles[cat]} ({len(items)}) =="])
        for f in items:
            lines.append(f"  {f.file}:{f.line}:{f.column} [{f.file_kind}] {f.path or '<root>'} | raw={f.raw!r} | legacy={f.legacy} | new={f.proposed}")
            lines.append(f"    fix: {f.fix}")
    return "\n".join(lines)


def run_migrate_check(paths: list[Path], *, as_json: bool = False, follow_references: bool = True) -> int:
    """Execute migration inspection and write the report to stdout/stderr."""
    try:
        checked_files, findings = inspect_paths(paths, follow_references=follow_references)
    except (FileNotFoundError, RuntimeError) as exc:
        sys.stderr.write(f"yaml_migrate_check: {exc}\n")
        return 2
    if as_json:
        print(json.dumps({"checked_files": checked_files, "findings": [asdict(f) for f in findings]}, indent=2, ensure_ascii=False))
    else:
        print(format_report(checked_files, findings))
    return 1 if findings else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only migration checker for vehicle-sil owned YAML files (simulation, scenario, template, project, dashboard, codec) and their references."
    )
    parser.add_argument("paths", nargs="+", type=Path, help="YAML file(s) or directory tree(s) to inspect.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit findings as structured JSON.")
    parser.add_argument("--no-follow", action="store_true", help="Do not follow referenced templates, codecs, includes, or project-linked YAML files.")
    args = parser.parse_args(argv)
    return run_migrate_check(args.paths, as_json=args.as_json, follow_references=not args.no_follow)


if __name__ == "__main__":
    raise SystemExit(main())
