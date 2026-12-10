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
_CODEC_VALID_ROOT_KEYS = frozenset({"vehicle_sil_codec", "messages", "namespace", "indicators", "indicator_profiles", "fill"})
_CODEC_VALID_MSG_KEYS = frozenset({
    "name", "can_id", "extended", "pgn", "proprietary_a", "proprietary_b",
    "sa", "da", "priority", "length", "fill", "indicators", "selector", "signals", "comment",
})
_CODEC_VALID_SIG_KEYS = frozenset({
    "name", "start_bit", "length", "byte_order", "signed", "scale", "offset", "min", "max",
    "unit", "indicators", "special_values", "not_available", "error", "spn", "values", "comment",
})
_CODEC_VALID_SELECTOR_KEYS = frozenset({"start_bit", "length", "value", "byte_order"})
_CODEC_VALID_SPECIAL_ENTRY_KEYS = frozenset({"value", "range", "send"})
_CODEC_VALID_PROFILE_RULE_KEYS = frozenset({"values", "when"})
_CODEC_VALID_PROFILE_WHEN_KEYS = frozenset({"length", "signed"})
_CODEC_ENUM_FORBIDDEN_KEYS = ("signed", "scale", "offset", "min", "max", "unit")
_CODEC_JSON_ONLY_SIG_KEYS = frozenset({"raw_min", "raw_max", "enumerators", "kind"})
_YAML_11_BOOL_WORDS: dict[str, bool] = {
    "yes": True,
    "on": True,
    "y": True,
    "no": False,
    "off": False,
    "n": False,
}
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
        raise RuntimeError(yc.pyyaml_missing_message("migrate-check")) from exc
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


def _is_boolean_field(
    file_kind: str, key_stack: tuple[_KeySeg, ...], param_decl_types: dict[str, str]
) -> bool:
    """Return True when `key_stack` points to a known boolean-only field of an owned YAML format."""
    n = len(key_stack)
    if n == 0:
        return False
    if file_kind == "simulation":
        if n == 4 and key_stack[0] == "networks" and isinstance(key_stack[1], int) and key_stack[2] == "external" and key_stack[3] == "all_frames":
            return True
        if n == 3 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] in ("describe", "required", "enabled", "manual"):
            return True
        if n == 5 and key_stack[0] == "participants" and isinstance(key_stack[1], int) and key_stack[2] == "variables" and key_stack[4] == "absent":
            return True
        if n == 5 and key_stack[0] == "variants" and key_stack[2] == "participants" and key_stack[4] == "enabled":
            return True
        if n == 7 and key_stack[0] == "variants" and key_stack[2] == "participants" and key_stack[4] == "variables" and key_stack[6] == "absent":
            return True
    elif file_kind in ("scenario", "template"):
        if n == 5 and key_stack[0] == "inputs" and key_stack[2] == "dither" and key_stack[3] == "sawtooth" and key_stack[4] == "falling":
            return True
        if n == 6 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "dither" and key_stack[4] == "sawtooth" and key_stack[5] == "falling":
            return True
        if n == 6 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "wave":
            if (key_stack[4] == "sawtooth" and key_stack[5] == "falling") or (key_stack[4] == "lag" and key_stack[5] == "settle"):
                return True
        if n == 5 and key_stack[0] == "steps" and isinstance(key_stack[1], int) and key_stack[2] == "expect_can" and key_stack[3] == "raw" and key_stack[4] == "extended":
            return True
        if n == 3 and key_stack[0] == "parameters" and isinstance(key_stack[1], str) and key_stack[2] == "default":
            return param_decl_types.get(key_stack[1]) == "boolean"
        if n == 4 and key_stack[0] == "parameters" and isinstance(key_stack[1], str) and key_stack[2] == "values" and isinstance(key_stack[3], int):
            return param_decl_types.get(key_stack[1]) == "boolean"
    elif file_kind == "codec":
        if n == 3 and key_stack[0] == "messages" and isinstance(key_stack[1], int) and key_stack[2] == "extended":
            return True
        if n == 5 and key_stack[0] == "messages" and isinstance(key_stack[1], int) and key_stack[2] == "signals" and isinstance(key_stack[3], int) and key_stack[4] == "signed":
            return True
        if n == 4 and key_stack[0] == "indicator_profiles" and key_stack[2] == "when" and key_stack[3] == "signed":
            return True
        if n == 5 and key_stack[0] == "indicator_profiles" and isinstance(key_stack[2], int) and key_stack[3] == "when" and key_stack[4] == "signed":
            return True
    elif file_kind == "dashboard":
        if n == 3 and key_stack[0] == "sections" and isinstance(key_stack[1], int) and key_stack[2] == "collapsed":
            return True
    return False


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


def _is_availability_field(file_kind: str, key_stack: tuple[_KeySeg, ...]) -> bool:
    """Return True when `key_stack` points to `steps[].{expect,wait_until}.<var>.availability`."""
    if file_kind not in ("scenario", "template") or len(key_stack) != 5:
        return False
    return (
        key_stack[0] == "steps"
        and isinstance(key_stack[1], int)
        and key_stack[2] in ("expect", "wait_until")
        and isinstance(key_stack[3], str)
        and key_stack[4] == "availability"
    )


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
        if file_kind == "codec" and node.style is None:
            resolved_tag = codec_loader.resolve(type(node), node.value, (True, False))
            node_for_construct = type(node)(resolved_tag, node.value, node.start_mark, node.end_mark, node.style)
            ok, val = _safe_construct(codec_loader, node_for_construct)
        else:
            ok, val = _safe_construct(safe_loader, node)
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


def _suggest_fix_for_diff(
    file_kind: str, path: str, raw: str, legacy_val: Any, new_node: yc.YamlNode, *, is_bool_field: bool = False
) -> str:
    if isinstance(legacy_val, bool) and new_node.kind == "string":
        target = "true" if legacy_val else "false"
        if is_bool_field:
            return f"Write {target} instead of {raw!r} (boolean field; YAML 1.2 Core treats {raw!r} as a string)."
        return f"Write {target} for boolean, or \"{raw}\" if string '{raw}' is intended."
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

                if _is_availability_field(file_kind, key_stack):
                    if not new_node.quoted and new_node.kind == "string" and new_node.value.lower() in _YAML_11_BOOL_WORDS:
                        add(
                            line,
                            col,
                            path,
                            raw,
                            "new_error",
                            legacy_desc,
                            f"error [scenario-value] availability must be \"active\", \"inactive\", or \"unknown\", found string {raw!r} (YAML 1.1 boolean word)",
                            f"Write \"active\", \"inactive\", or \"unknown\" instead of {raw!r}.",
                        )
                        return
                    if new_node.kind != "string":
                        add(
                            line,
                            col,
                            path,
                            raw,
                            "new_error",
                            legacy_desc,
                            f"error [scenario-value] availability must be \"active\", \"inactive\", or \"unknown\", found {new_node.kind} {raw!r}",
                            f"Write \"active\", \"inactive\", or \"unknown\" instead of {raw!r}.",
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

                is_bool_field = _is_boolean_field(file_kind, key_stack, param_decl_types)
                if comparable and (
                    type(legacy_val) is not type(new_node.value)
                    or (isinstance(legacy_val, float) and isinstance(new_node.value, float)
                        and not ((math.isnan(legacy_val) and math.isnan(new_node.value)) or legacy_val == new_node.value))
                    or (not isinstance(legacy_val, float) and legacy_val != new_node.value)
                ):
                    add(line, col, path, raw, "both_ok_diff", legacy_desc, _describe_val(new_node.value),
                        _suggest_fix_for_diff(file_kind, path, raw, legacy_val, new_node, is_bool_field=is_bool_field))
                elif is_bool_field and not new_node.quoted and new_node.kind == "string":
                    bool_word = _YAML_11_BOOL_WORDS.get(new_node.value.lower())
                    if bool_word is not None:
                        target = "true" if bool_word else "false"
                        add(
                            line,
                            col,
                            path,
                            raw,
                            "new_error",
                            legacy_desc,
                            f"error [yaml-type] boolean field requires true or false, found string {raw!r} (YAML 1.1 boolean word)",
                            f"Write {target} instead of {raw!r} (YAML 1.2 Core treats {raw!r} as a string, not a boolean).",
                        )
        finally:
            active_ids.discard(nid)
            visited_shared.add(nid)

    _walk(root_node, "", ())


def _codec_node_is_null(yaml_mod: Any, node: Any) -> bool:
    return isinstance(node, yaml_mod.ScalarNode) and node.style is None and node.value in yc._NULL_TOKENS


def _codec_map_entries(yaml_mod: Any, node: Any) -> tuple[dict[str, tuple[Any, Any]], bool]:
    entries: dict[str, tuple[Any, Any]] = {}
    has_merge = False
    for k_node, v_node in node.value:
        if not isinstance(k_node, yaml_mod.ScalarNode):
            continue
        k_str = str(k_node.value)
        if k_str == "<<":
            has_merge = True
            continue
        if k_str not in entries:
            entries[k_str] = (k_node, v_node)
    return entries, has_merge


def _validate_codec_structure(yaml_mod: Any, clean_text: str, root_node: Any, add: Any) -> None:
    """Validate Codec YAML keys and structural constraints matching `codec_yaml` rules."""

    def _raw(n: Any) -> str:
        return clean_text[n.start_mark.index : n.end_mark.index]

    def _pos(n: Any) -> tuple[int, int]:
        return n.start_mark.line + 1, n.start_mark.column + 1

    def _check_map_keys(
        node: Any,
        path: str,
        required: tuple[str, ...],
        allowed: frozenset[str],
        *,
        is_signal: bool = False,
    ) -> dict[str, tuple[Any, Any]] | None:
        if not isinstance(node, yaml_mod.MappingNode):
            if not _codec_node_is_null(yaml_mod, node):
                ln, cl = _pos(node)
                add(ln, cl, path, _raw(node)[:64], "new_error", "non-mapping value",
                    "error [codec-schema] expected a mapping", f"Write a YAML mapping at {path or '<root>'}.")
            return None
        entries, has_merge = _codec_map_entries(yaml_mod, node)
        allowed_list = ", ".join(sorted(allowed))
        for k, (kn, _) in entries.items():
            if k not in allowed:
                kl, kc = _pos(kn)
                cpath = yc.format_path(path, k)
                if is_signal and k in ("raw_min", "raw_max"):
                    add(kl, kc, cpath, _raw(kn), "new_error", f"signal key {k!r}",
                        f"error [codec-schema] unknown key {k!r} (canonical Codec JSON field, not accepted in Codec YAML)",
                        f"Remove {k!r}; Codec YAML computes raw bounds from physical 'min'/'max', 'scale', and 'offset'.")
                elif is_signal and k in _CODEC_JSON_ONLY_SIG_KEYS:
                    add(kl, kc, cpath, _raw(kn), "new_error", f"signal key {k!r}",
                        f"error [codec-schema] unknown key {k!r} (canonical Codec JSON field, not accepted in Codec YAML)",
                        f"Remove {k!r}; use 'values' for enumerated signals in Codec YAML.")
                else:
                    add(kl, kc, cpath, _raw(kn), "new_error", f"key {k!r}",
                        f"error [codec-schema] unknown key {k!r}",
                        f"Remove or rename unknown key {k!r} (allowed: {allowed_list}).")
        if not has_merge:
            ml, mc = _pos(node)
            for req in required:
                if req not in entries:
                    add(ml, mc, yc.format_path(path, req), "", "new_error", f"missing required key {req!r}",
                        f"error [codec-schema] '{req}' is missing", f"Add required key '{req}' to {path or '<root>'}.")
        return entries

    def _check_special_values_map(sv_node: Any, sv_path: str) -> dict[str, tuple[Any, Any]] | None:
        if not isinstance(sv_node, yaml_mod.MappingNode):
            if not _codec_node_is_null(yaml_mod, sv_node):
                ln, cl = _pos(sv_node)
                add(ln, cl, sv_path, _raw(sv_node)[:64], "new_error", "non-mapping special_values",
                    "error [codec-schema] expected a mapping of names to values",
                    f"Write a mapping of special value names to raw values at {sv_path}.")
            return None
        sv_entries, _ = _codec_map_entries(yaml_mod, sv_node)
        for sp_name, (sp_kn, sp_vn) in sv_entries.items():
            sp_path = yc.format_path(sv_path, sp_name)
            if isinstance(sp_vn, yaml_mod.MappingNode):
                inner = _check_map_keys(sp_vn, sp_path, (), _CODEC_VALID_SPECIAL_ENTRY_KEYS)
                if inner is not None and ("value" in inner) == ("range" in inner):
                    ln, cl = _pos(sp_vn)
                    add(ln, cl, sp_path, _raw(sp_kn), "new_error", f"special value {sp_name!r}",
                        "error [codec-schema] give either 'value' or 'range'",
                        f"Specify exactly one of 'value' or 'range' under {sp_path}.")
        return sv_entries

    root_entries = _check_map_keys(root_node, "", ("messages",), _CODEC_VALID_ROOT_KEYS)
    if root_entries is None:
        return

    if "indicator_profiles" in root_entries:
        _, prof_node = root_entries["indicator_profiles"]
        if isinstance(prof_node, yaml_mod.MappingNode):
            prof_entries, _ = _codec_map_entries(yaml_mod, prof_node)
            for pname, (pkn, pvn) in prof_entries.items():
                ppath = yc.format_path("indicator_profiles", pname)
                if not pname or pname == "none":
                    pl, pc = _pos(pkn)
                    msg = "'none' cannot be redefined" if pname == "none" else "expected a non-empty profile name"
                    add(pl, pc, ppath, _raw(pkn), "new_error", f"indicator profile {pname!r}",
                        f"error [codec-schema] {msg}", f"Rename indicator profile {pname!r}.")
                    continue
                is_seq = isinstance(pvn, yaml_mod.SequenceNode)
                rules = list(pvn.value) if is_seq else [pvn]
                for ri, rnode in enumerate(rules):
                    rpath = yc.format_path(ppath, ri) if is_seq else ppath
                    rentries = _check_map_keys(rnode, rpath, ("values",), _CODEC_VALID_PROFILE_RULE_KEYS)
                    if rentries is None:
                        continue
                    if "when" in rentries:
                        _check_map_keys(rentries["when"][1], yc.format_path(rpath, "when"), (), _CODEC_VALID_PROFILE_WHEN_KEYS)
                    if "values" in rentries:
                        _check_special_values_map(rentries["values"][1], yc.format_path(rpath, "values"))
        elif not _codec_node_is_null(yaml_mod, prof_node):
            ln, cl = _pos(prof_node)
            add(ln, cl, "indicator_profiles", _raw(prof_node)[:64], "new_error", "non-mapping indicator_profiles",
                "error [codec-schema] expected a mapping of names to profiles",
                "Write a mapping of indicator profile names to rules under 'indicator_profiles'.")

    if "messages" not in root_entries:
        return
    _, msgs_node = root_entries["messages"]
    if not isinstance(msgs_node, yaml_mod.SequenceNode):
        if not _codec_node_is_null(yaml_mod, msgs_node):
            ln, cl = _pos(msgs_node)
            add(ln, cl, "messages", _raw(msgs_node)[:64], "new_error", "non-sequence messages",
                "error [codec-schema] expected a list", "Write 'messages' as a YAML sequence of message definitions.")
        return

    for mi, mnode in enumerate(msgs_node.value):
        mpath = yc.format_path("messages", mi)
        mentries = _check_map_keys(mnode, mpath, ("name",), _CODEC_VALID_MSG_KEYS)
        if mentries is None:
            continue
        _, m_has_merge = _codec_map_entries(yaml_mod, mnode)
        has_can_id = "can_id" in mentries
        j1939_keys = [k for k in ("pgn", "proprietary_a", "proprietary_b") if k in mentries]
        ml, mc = _pos(mnode)
        if has_can_id and j1939_keys:
            add(ml, mc, mpath, _raw(mentries["can_id"][0]), "new_error",
                f"both 'can_id' and {j1939_keys[0]!r}",
                "error [codec-schema] cannot specify both 'can_id' and J1939 keys ('pgn', 'proprietary_a', 'proprietary_b')",
                f"Keep either 'can_id' (raw CAN) or one J1939 key on {mpath}.")
        elif not has_can_id and not j1939_keys and not m_has_merge:
            add(ml, mc, mpath, "", "new_error", "missing message identifier",
                "error [codec-schema] give one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'",
                f"Add one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b' to {mpath}.")
        elif len(j1939_keys) > 1:
            add(ml, mc, mpath, _raw(mentries[j1939_keys[1]][0]), "new_error",
                f"multiple J1939 keys ({', '.join(j1939_keys)})",
                "error [codec-schema] give exactly one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'",
                f"Keep only one J1939 identifier key on {mpath}.")

        if has_can_id:
            for forbidden in ("sa", "da"):
                if forbidden in mentries:
                    fl, fc = _pos(mentries[forbidden][0])
                    add(fl, fc, yc.format_path(mpath, forbidden), _raw(mentries[forbidden][0]), "new_error",
                        f"{forbidden!r} on can_id message",
                        f"error [codec-schema] '{forbidden}' is only valid for J1939 messages, not 'can_id' messages",
                        f"Remove '{forbidden}' from raw CAN message {mpath}.")
        elif j1939_keys and "extended" in mentries:
            el, ec = _pos(mentries["extended"][0])
            add(el, ec, yc.format_path(mpath, "extended"), _raw(mentries["extended"][0]), "new_error",
                "'extended' on J1939 message",
                "error [codec-schema] 'extended' is only valid for 'can_id' messages, not J1939 messages",
                f"Remove 'extended' from J1939 message {mpath}.")

        if "proprietary_a" in mentries:
            pa_vn = mentries["proprietary_a"][1]
            if not _codec_node_is_null(yaml_mod, pa_vn):
                _check_map_keys(pa_vn, yc.format_path(mpath, "proprietary_a"), (), frozenset({"data_page"}))
        if "proprietary_b" in mentries:
            pb_vn = mentries["proprietary_b"][1]
            if isinstance(pb_vn, yaml_mod.MappingNode):
                _check_map_keys(pb_vn, yc.format_path(mpath, "proprietary_b"), ("group_extension",), frozenset({"group_extension", "data_page"}))
        if "selector" in mentries:
            _check_map_keys(mentries["selector"][1], yc.format_path(mpath, "selector"), ("start_bit", "length", "value"), _CODEC_VALID_SELECTOR_KEYS)

        if "signals" not in mentries:
            continue
        sigs_node = mentries["signals"][1]
        sigs_path = yc.format_path(mpath, "signals")
        if not isinstance(sigs_node, yaml_mod.SequenceNode):
            if not _codec_node_is_null(yaml_mod, sigs_node):
                ln, cl = _pos(sigs_node)
                add(ln, cl, sigs_path, _raw(sigs_node)[:64], "new_error", "non-sequence signals",
                    "error [codec-schema] expected a list", f"Write {sigs_path} as a YAML sequence.")
            continue

        for si, snode in enumerate(sigs_node.value):
            spath = yc.format_path(sigs_path, si)
            sentries = _check_map_keys(snode, spath, ("name", "start_bit", "length"), _CODEC_VALID_SIG_KEYS, is_signal=True)
            if sentries is None:
                continue
            own_specials = [k for k in ("special_values", "not_available", "error") if k in sentries]
            if own_specials and "indicators" in sentries:
                il, ic = _pos(sentries["indicators"][0])
                add(il, ic, yc.format_path(spath, "indicators"), _raw(sentries["indicators"][0]), "new_error",
                    "'indicators' combined with signal special values",
                    "error [codec-schema] give either 'indicators' or the signal's own special values",
                    f"Remove either 'indicators' or {', '.join(repr(k) for k in own_specials)} on {spath}.")
            sv_entries: dict[str, tuple[Any, Any]] | None = None
            if "special_values" in sentries:
                sv_entries = _check_special_values_map(sentries["special_values"][1], yc.format_path(spath, "special_values"))
            if sv_entries is not None:
                for dup_k in ("not_available", "error"):
                    if dup_k in sentries and dup_k in sv_entries:
                        dl, dc = _pos(sentries[dup_k][0])
                        add(dl, dc, yc.format_path(spath, dup_k), _raw(sentries[dup_k][0]), "new_error",
                            f"duplicate {dup_k!r}", f"error [codec-schema] '{dup_k}' is given twice",
                            f"Define '{dup_k}' in only one place on {spath}.")
            for single_k in ("not_available", "error"):
                if single_k in sentries and isinstance(sentries[single_k][1], yaml_mod.MappingNode):
                    sk_path = yc.format_path(spath, single_k)
                    sk_vn = sentries[single_k][1]
                    inner = _check_map_keys(sk_vn, sk_path, (), _CODEC_VALID_SPECIAL_ENTRY_KEYS)
                    if inner is not None and ("value" in inner) == ("range" in inner):
                        ln, cl = _pos(sk_vn)
                        add(ln, cl, sk_path, _raw(sentries[single_k][0]), "new_error", f"special value {single_k!r}",
                            "error [codec-schema] give either 'value' or 'range'",
                            f"Specify exactly one of 'value' or 'range' under {sk_path}.")
            if "values" in sentries and not _codec_node_is_null(yaml_mod, sentries["values"][1]):
                val_vn = sentries["values"][1]
                if not isinstance(val_vn, yaml_mod.MappingNode) or not val_vn.value:
                    vl, vc = _pos(val_vn)
                    add(vl, vc, yc.format_path(spath, "values"), _raw(val_vn)[:64], "new_error", "invalid 'values'",
                        "error [codec-schema] expected a mapping of names to raw values",
                        f"Write a non-empty mapping of enumerator names to raw integers at {yc.format_path(spath, 'values')}.")
                for fk in _CODEC_ENUM_FORBIDDEN_KEYS:
                    if fk in sentries:
                        fl, fc = _pos(sentries[fk][0])
                        add(fl, fc, yc.format_path(spath, fk), _raw(sentries[fk][0]), "new_error",
                            f"{fk!r} on enumerated signal",
                            "error [codec-schema] an enumerated signal ('values') is unsigned, without scale, offset, min, max, unit, or signed",
                            f"Remove '{fk}' from enumerated signal {spath} (or remove 'values' if this is a numeric signal).")


def _resolve_codec_error_location(
    parsed_root: yc.YamlNode, file_display: str, err_text: str
) -> tuple[int, int, str, str, str]:
    """Map a `codec_yaml` error string back to `(line, column, path, raw, message)` in `parsed_root`."""
    rest = err_text[len(file_display) :] if err_text.startswith(file_display) else err_text
    if rest.startswith(": "):
        return parsed_root.line, parsed_root.column, "", "", rest[2:]
    if rest.startswith(".") and ": " in rest:
        where_raw, msg = rest[1:].split(": ", 1)
    elif ": " in rest:
        where_raw, msg = rest.split(": ", 1)
    else:
        return parsed_root.line, parsed_root.column, "", "", err_text
    cleaned = re.sub(r" \([^)]*\)", "", where_raw)
    node = parsed_root
    for token in re.finditer(r"([^.\[\]]+)|\[(\d+)\]", cleaned):
        key_seg, idx_seg = token.group(1), token.group(2)
        if key_seg is not None and node.kind == "mapping" and key_seg in node.value:
            node = node.value[key_seg]
        elif idx_seg is not None and node.kind == "sequence":
            idx = int(idx_seg)
            if 0 <= idx < len(node.value):
                node = node.value[idx]
            else:
                break
        else:
            break
    raw_val = node.raw[:64] if node.kind not in ("mapping", "sequence") else ""
    return node.line, node.column, node.path, raw_val, msg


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
    parsed_root: yc.YamlNode | None = None
    try:
        parsed_root = yc.parse_yaml(text, source=file_display)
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
    if file_kind == "codec":
        _validate_codec_structure(yaml_mod, clean_text, legacy_root_node, add)
        if parsed_root is not None and not any(f.category == "new_error" for f in findings):
            try:
                cy._convert_codec_root(parsed_root, filename=file_display, check_version=False)
            except cy.CanCodecYamlError as err:
                el, ec, ep, er, em = _resolve_codec_error_location(parsed_root, file_display, str(err))
                add(el, ec, ep, er, "new_error", "invalid codec definition", f"error [codec-schema] {em}", f"Fix codec schema error: {em}")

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
