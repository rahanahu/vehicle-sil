#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Read-only migration inspector for vehicle-sil owned YAML files.

Compares legacy per-entry YAML interpretation against the unified YAML 1.2 Core
input contract across simulation, scenario, scenario-template, project,
dashboard, and J1939/CAN Codec YAML files (including referenced templates,
includes, and project-linked files).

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

ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from vehicle_sil_control import yaml_contract as yc  # noqa: E402

OWNED_SUFFIXES = (".yaml", ".yml")

FORMAT_HEADERS: dict[str, tuple[str, tuple[int, ...], int]] = {
    "vehicle_sil_simulation": ("simulation", (1, 2), 3),
    "vehicle_sil_scenario": ("scenario", (1,), 2),
    "vehicle_sil_scenario_template": ("template", (1,), 2),
    "vehicle_sil_project": ("project", (1,), 2),
    "vehicle_sil_dashboard": ("dashboard", (1,), 2),
    "vehicle_sil_codec": ("codec", (), 1),
}

CATEGORY_ORDER: dict[str, int] = {
    "both_ok_diff": 0,
    "new_error": 1,
    "version_header": 2,
    "unverified_legacy": 3,
}

_CODEC_RATIONAL_KEYS = frozenset({"scale", "offset", "min", "max"})
_LEGACY_CODEC_INT_RE = re.compile(r"^(?:[-+]?(?:0|[1-9][0-9_]*)|0x[0-9a-fA-F][0-9a-fA-F_]*|0b[01][01_]*)$")
_LEGACY_CODEC_FLOAT_RE = re.compile(
    r"^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$"
)
_LEGACY_BOOL_12_RE = re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$")
_LEGACY_RAPID_OCTAL_RE = re.compile(r"^[+-]?0[oO][0-7]+$")
_LEGACY_RAPID_HEX_UPPER_RE = re.compile(r"^0X[0-9a-fA-F]+$")
_LEGACY_RAPID_LEAD_ZERO_INT_RE = re.compile(r"^[+-]?0[0-9]+$")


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
        raise RuntimeError("tools/yaml_migrate_check.py requires PyYAML (`pip install pyyaml` or `uv sync`)") from exc
    return yaml


def _make_legacy_codec_loader(yaml_mod: Any) -> type[Any]:
    class _LegacyCodecLoader(yaml_mod.SafeLoader):
        pass

    _LegacyCodecLoader.yaml_implicit_resolvers = {
        first: [
            (tag, regexp)
            for tag, regexp in resolvers
            if tag not in ("tag:yaml.org,2002:bool", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float")
        ]
        for first, resolvers in yaml_mod.SafeLoader.yaml_implicit_resolvers.items()
    }
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:bool", _LEGACY_BOOL_12_RE, list("tTfF"))
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:int", _LEGACY_CODEC_INT_RE, list("-+0123456789"))
    _LegacyCodecLoader.add_implicit_resolver("tag:yaml.org,2002:float", _LEGACY_CODEC_FLOAT_RE, list("-+0123456789."))
    return _LegacyCodecLoader


def _describe_py_value(val: Any) -> str:
    if val is None:
        return "null"
    if isinstance(val, bool):
        return f"bool {'true' if val else 'false'}"
    if isinstance(val, int):
        return f"int {val}"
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


def _describe_contract_node(node: yc.YamlNode) -> str:
    if node.kind == "null":
        return "null"
    if node.kind == "bool":
        return f"bool {'true' if node.value else 'false'}"
    if node.kind == "int":
        return f"int {node.value}"
    if node.kind == "real":
        return f"real {node.value!r}"
    if node.kind == "string":
        return f"string {node.value!r}"
    return node.kind


def detect_file_kind(root_mapping_keys: set[str], path: Path | None = None) -> str | None:
    """Identify whether a parsed root mapping belongs to one of vehicle-sil's 6 owned YAML kinds."""
    for header_key, (kind, _, _) in FORMAT_HEADERS.items():
        if header_key in root_mapping_keys:
            return kind
    if "messages" in root_mapping_keys and "SchemaVersion" not in root_mapping_keys and "openapi" not in root_mapping_keys:
        codec_only_keys = {"namespace", "messages", "indicator_profiles", "defaults", "pgn_defaults"}
        if root_mapping_keys.issubset(codec_only_keys) or (
            path is not None and ("codec" in path.name.lower() or "messages" in path.name.lower())
        ):
            return "codec"
    return None


def _collect_references(file_path: Path, file_kind: str, legacy_doc: Any) -> list[Path]:
    """Extract referenced owned YAML files (templates, includes, project simulation/dashboard/scenarios)."""
    refs: list[Path] = []
    if not isinstance(legacy_doc, dict):
        return refs
    base = file_path.parent

    def _add_file(rel: Any) -> None:
        if isinstance(rel, str) and rel.strip():
            candidate = (base / rel).resolve()
            if candidate.is_file() and candidate.suffix.lower() in OWNED_SUFFIXES:
                refs.append(candidate)

    def _add_dir_yamls(rel: Any) -> None:
        if isinstance(rel, str) and rel.strip():
            d = (base / rel).resolve()
            if d.is_dir():
                for child in sorted(d.rglob("*")):
                    if child.is_file() and child.suffix.lower() in OWNED_SUFFIXES:
                        refs.append(child.resolve())

    def _add_includes(mapping: dict[Any, Any]) -> None:
        for inc_key in ("include", "includes"):
            inc = mapping.get(inc_key)
            if isinstance(inc, str):
                _add_file(inc)
            elif isinstance(inc, list):
                for item in inc:
                    _add_file(item)

    if file_kind == "project":
        _add_file(legacy_doc.get("simulation"))
        paths = legacy_doc.get("paths")
        if isinstance(paths, dict):
            _add_file(paths.get("dashboard"))
            scen = paths.get("scenarios")
            for item in ([scen] if isinstance(scen, str) else scen if isinstance(scen, list) else []):
                _add_dir_yamls(item)
    elif file_kind == "simulation":
        _add_includes(legacy_doc)
        companion = file_path.with_name(f"{file_path.stem}.dashboard.yaml")
        if companion.is_file():
            refs.append(companion.resolve())
    elif file_kind in ("scenario", "template"):
        def _walk_refs(obj: Any) -> None:
            if isinstance(obj, dict):
                _add_file(obj.get("template"))
                _add_includes(obj)
                for v in obj.values():
                    _walk_refs(v)
            elif isinstance(obj, list):
                for item in obj:
                    _walk_refs(item)

        _walk_refs(legacy_doc)
    return refs


def _legacy_scalar_value(file_kind: str, node: Any, safe_loader: Any, codec_loader: Any) -> tuple[str, Any]:
    """Return `(legacy_description, legacy_python_value)` for a scalar node under the file kind's legacy reader."""
    if node.style in ("'", '"', "|", ">"):
        val = safe_loader.construct_scalar(node)
        return _describe_py_value(val), val
    if file_kind in ("dashboard", "project"):
        val = safe_loader.construct_object(node, deep=True)
        return _describe_py_value(val), val
    if file_kind == "codec":
        val = codec_loader.construct_object(node, deep=True)
        return _describe_py_value(val), val

    text = node.value
    if text in ("", "null", "Null", "NULL", "~"):
        return "null", None
    if text in ("true", "True", "TRUE"):
        return "bool true", True
    if text in ("false", "False", "FALSE"):
        return "bool false", False
    if _LEGACY_RAPID_LEAD_ZERO_INT_RE.fullmatch(text):
        return f"int {int(text, 10)} (or string {text!r} in string fields)", int(text, 10)
    if _LEGACY_RAPID_OCTAL_RE.fullmatch(text):
        return f"int {int(text, 8)} (unsigned fields) / error (signed)", int(text, 8)
    if _LEGACY_RAPID_HEX_UPPER_RE.fullmatch(text):
        return f"int {int(text, 16)} (scenario/enum)", int(text, 16)
    if yc._VALID_DEC_INT_RE.fullmatch(text):
        return f"int {int(text, 10)}", int(text, 10)
    if yc._VALID_HEX_RE.fullmatch(text):
        return f"int {int(text, 16)}", int(text, 16)
    if yc._VALID_REAL_RE.fullmatch(text):
        flt = float(text)
        return f"real {flt!r}", flt
    return f"string {text!r}", text


def _is_in_dashboard_options(path: str) -> bool:
    return ".options." in path or path.endswith(".options") or path.startswith("options.")


def _is_in_sim_params(path: str) -> bool:
    return path.startswith("params.") or ".params." in path


def _suggest_fix_for_diff(file_kind: str, path: str, raw: str, legacy_val: Any, new_node: yc.YamlNode) -> str:
    if isinstance(legacy_val, bool) and new_node.kind == "string":
        return f"Write {'true' if legacy_val else 'false'} for boolean, or \"{raw}\" if string '{raw}' is intended."
    if isinstance(legacy_val, str) and new_node.kind == "real":
        return f"Write \"{raw}\" to keep a string, or {new_node.value!r} for a real number."
    if isinstance(legacy_val, int) and new_node.kind == "string" and ":" in raw:
        return f"Write {legacy_val} for the YAML 1.1 base-60 integer, or \"{raw}\" for string '{raw}'."
    if isinstance(legacy_val, (datetime.date, datetime.datetime)) and new_node.kind == "string":
        return f"YAML 1.2 treats '{raw}' as string; quote \"{raw}\" to be explicit."
    if file_kind == "simulation" and _is_in_sim_params(path) and new_node.kind == "bool":
        return f"Legacy check output emitted \"{raw}\" as string; quote \"{raw}\" to preserve string or keep boolean."
    return f"Review intended type at {path or '<root>'}: legacy={_describe_py_value(legacy_val)}, new={_describe_contract_node(new_node)}."


def _inspect_codec_rational(file_display: str, path: str, node: yc.YamlNode, findings: list[MigrationFinding]) -> None:
    """Check Codec scale/offset/min/max precision differences and strict rational string rules."""
    if node.kind == "real":
        try:
            exact_new = Fraction(node.raw)
            legacy_from_float = Fraction(repr(float(node.raw)))
        except (ValueError, OverflowError):
            return
        if exact_new != legacy_from_float:
            findings.append(
                MigrationFinding(
                    file_display, node.line, node.column, path, node.raw, "both_ok_diff", "codec",
                    f"float-rounded Fraction({legacy_from_float}) from float({float(node.raw)!r})",
                    f"exact decimal Fraction({exact_new})",
                    f"Write {legacy_from_float} if the legacy rounded boundary was intended, or quote \"{node.raw}\" to use the exact decimal value consistently.",
                )
            )
    elif node.kind == "string":
        try:
            legacy_frac = Fraction(node.value.strip())
        except (ValueError, ZeroDivisionError):
            return
        try:
            yc.parse_exact_rational(node)
        except yc.YamlContractError as err:
            findings.append(
                MigrationFinding(
                    file_display, node.line, node.column, path, node.raw, "new_error", "codec",
                    f"Fraction({legacy_frac}) via legacy Fraction(str.strip())",
                    f"error [{err.code}] {err.message}",
                    f"Write a strict decimal or fraction without surrounding spaces or leading zeros (e.g. {legacy_frac.numerator}/{legacy_frac.denominator} or {legacy_frac}).",
                )
            )


def _check_version_header(
    yaml_mod: Any, clean_text: str, file_display: str, file_kind: str,
    root_node: Any, root_keys: set[str], findings: list[MigrationFinding],
) -> None:
    if file_kind == "codec":
        if "vehicle_sil_codec" not in root_keys:
            findings.append(
                MigrationFinding(
                    file_display, 1, 1, "vehicle_sil_codec", "", "version_header", "codec",
                    "missing header (legacy unversioned codec YAML)",
                    "requires 'vehicle_sil_codec: 1'",
                    "After resolving any value/syntax findings above, add 'vehicle_sil_codec: 1' at the top level.",
                )
            )
        return

    for hdr_key, (hdr_kind, legacy_vers, target_ver) in FORMAT_HEADERS.items():
        if hdr_kind != file_kind:
            continue
        for k_node, v_node in root_node.value:
            if isinstance(k_node, yaml_mod.ScalarNode) and k_node.value == hdr_key:
                sm, em = v_node.start_mark, v_node.end_mark
                raw_ver = clean_text[sm.index : em.index] if isinstance(v_node, yaml_mod.ScalarNode) else ""
                if isinstance(v_node, yaml_mod.ScalarNode) and v_node.style is None:
                    if yc._VALID_DEC_INT_RE.fullmatch(v_node.value):
                        ver_int = int(v_node.value, 10)
                        if ver_int in legacy_vers:
                            findings.append(
                                MigrationFinding(
                                    file_display, sm.line + 1, sm.column + 1, hdr_key, raw_ver,
                                    "version_header", file_kind, f"int {ver_int}",
                                    f"requires '{hdr_key}: {target_ver}'",
                                    f"After resolving any value/syntax findings above, update '{hdr_key}: {ver_int}' to '{hdr_key}: {target_ver}'.",
                                )
                            )
                    elif yc._VALID_REAL_RE.fullmatch(v_node.value):
                        findings.append(
                            MigrationFinding(
                                file_display, sm.line + 1, sm.column + 1, hdr_key, raw_ver,
                                "new_error", file_kind,
                                f"real {float(v_node.value)!r} (accepted by legacy equality)",
                                f"error [yaml-format-version] expected integer {target_ver}",
                                f"Write integer '{hdr_key}: {target_ver}' instead of '{raw_ver}'.",
                            )
                        )
                return


def _scan_document_tokens(
    yaml_mod: Any, clean_text: str, file_display: str, file_kind: str,
    safe_loader_cls: type[Any], findings: list[MigrationFinding],
) -> None:
    try:
        tok_loader = safe_loader_cls(clean_text)
        while tok_loader.check_token():
            tok = tok_loader.get_token()
            sm, em = tok.start_mark, tok.end_mark
            line, col = sm.line + 1, sm.column + 1
            if isinstance(tok, yaml_mod.DirectiveToken):
                raw_dir = clean_text[sm.index : em.index]
                if tok.name == "YAML":
                    if tok.value != (1, 2) or yc._YAML_12_DIRECTIVE_RE.fullmatch(raw_dir) is None:
                        findings.append(MigrationFinding(
                            file_display, line, col, "", raw_dir, "new_error", file_kind,
                            f"YAML directive {raw_dir!r}", f"error [yaml-version] unsupported YAML directive {raw_dir!r}",
                            "Remove the directive or update it to '%YAML 1.2' followed by '---'.",
                        ))
                elif tok.name == "TAG":
                    findings.append(MigrationFinding(
                        file_display, line, col, "", raw_dir, "new_error", file_kind,
                        f"YAML directive {raw_dir!r}", f"error [yaml-syntax] explicit %TAG directive {raw_dir!r} is not allowed",
                        "Remove the %TAG directive and all explicit tags.",
                    ))
                else:
                    findings.append(MigrationFinding(
                        file_display, line, col, "", raw_dir, "new_error", file_kind,
                        f"YAML directive {raw_dir!r}", f"error [yaml-version] unknown YAML directive '%{tok.name}' is not allowed",
                        "Remove the unknown directive.",
                    ))
            elif isinstance(tok, yaml_mod.AnchorToken):
                findings.append(MigrationFinding(
                    file_display, line, col, "", f"&{tok.value}", "new_error", file_kind,
                    f"YAML anchor '&{tok.value}'", f"error [yaml-syntax] YAML anchor '&{tok.value}' is not allowed",
                    f"Inline the value anchored by '&{tok.value}' directly where it is used.",
                ))
            elif isinstance(tok, yaml_mod.AliasToken):
                findings.append(MigrationFinding(
                    file_display, line, col, "", f"*{tok.value}", "new_error", file_kind,
                    f"YAML alias '*{tok.value}'", f"error [yaml-syntax] YAML alias '*{tok.value}' is not allowed",
                    f"Replace '*{tok.value}' with the expanded value.",
                ))
    except Exception:
        pass


def _walk_legacy_nodes(
    yaml_mod: Any, clean_text: str, file_display: str, file_kind: str,
    root_node: Any, safe_loader_cls: type[Any], codec_loader_cls: type[Any],
    findings: list[MigrationFinding],
) -> None:
    safe_loader = safe_loader_cls(clean_text)
    codec_loader = codec_loader_cls(clean_text)

    def _walk(node: Any, path: str) -> None:
        sm, em = node.start_mark, node.end_mark
        line, col = sm.line + 1, sm.column + 1
        raw = clean_text[sm.index : em.index]

        if raw.startswith("!"):
            tag_tok = raw.split(None, 1)[0]
            legacy_val = (codec_loader if file_kind == "codec" else safe_loader).construct_object(node, deep=True)
            findings.append(MigrationFinding(
                file_display, line, col, path, raw, "new_error", file_kind,
                _describe_py_value(legacy_val),
                f"error [yaml-syntax] explicit YAML tag {tag_tok!r} is not allowed",
                f"Remove explicit tag {tag_tok!r} and write the plain/quoted value matching {_describe_py_value(legacy_val)}.",
            ))
            return

        if isinstance(node, yaml_mod.MappingNode):
            seen_keys: dict[str, tuple[int, int]] = {}
            for k_node, v_node in node.value:
                k_sm, k_em = k_node.start_mark, k_node.end_mark
                k_line, k_col = k_sm.line + 1, k_sm.column + 1
                if not isinstance(k_node, yaml_mod.ScalarNode):
                    findings.append(MigrationFinding(
                        file_display, k_line, k_col, path, clean_text[k_sm.index : k_em.index], "new_error", file_kind,
                        "complex mapping key", "error [yaml-syntax] mapping keys must be simple string scalars",
                        "Replace complex mapping key with a simple string key.",
                    ))
                    continue
                k_raw = clean_text[k_sm.index : k_em.index]
                k_str = str(k_node.value)
                child_path = yc.format_path(path, k_str)
                if k_str == "<<":
                    expanded_preview = "YAML merge key"
                    try:
                        loader_m = (codec_loader_cls if file_kind == "codec" else safe_loader_cls)(clean_text)
                        expanded = loader_m.construct_object(node, deep=True)
                        if isinstance(expanded, dict):
                            preview = ", ".join(f"{ek}: {ev!r}" for ek, ev in list(expanded.items())[:6])
                            if len(expanded) > 6:
                                preview += ", ..."
                            expanded_preview = f"expanded mapping {{{preview}}}"
                    except Exception:
                        pass
                    findings.append(MigrationFinding(
                        file_display, k_line, k_col, child_path, k_raw, "new_error", file_kind,
                        expanded_preview, "error [yaml-syntax] mapping key '<<' is reserved (YAML merge keys are not supported)",
                        "Inline the merged keys and their effective overridden values explicitly into this mapping.",
                    ))
                    continue

                if k_node.style is None:
                    try:
                        resolved_k = yc._resolve_plain_scalar(k_node.value, raw=k_raw, line=k_line, column=k_col, path=path, source=file_display)
                        if resolved_k.kind != "string":
                            findings.append(MigrationFinding(
                                file_display, k_line, k_col, path, k_raw, "new_error", file_kind,
                                f"non-string key {k_raw!r}", f"error [yaml-type] mapping key must be a string, found {resolved_k.kind}",
                                f"Quote key as \"{k_raw}\".",
                            ))
                    except yc.YamlContractError as err:
                        findings.append(MigrationFinding(
                            file_display, err.line, err.column, path, k_raw, "new_error", file_kind,
                            f"key {k_raw!r}", f"error [{err.code}] {err.message}", f"Quote key as \"{k_raw}\" or rename.",
                        ))

                if k_str in seen_keys:
                    first_line, first_col = seen_keys[k_str]
                    findings.append(MigrationFinding(
                        file_display, k_line, k_col, child_path, k_raw, "new_error", file_kind,
                        f"duplicate key {k_str!r} (first at {first_line}:{first_col})",
                        "error [yaml-duplicate-key] duplicate mapping key", f"Remove or rename the duplicate key {k_str!r}.",
                    ))
                else:
                    seen_keys[k_str] = (k_line, k_col)
                _walk(v_node, child_path)
            return

        if isinstance(node, yaml_mod.SequenceNode):
            for idx, item in enumerate(node.value):
                _walk(item, yc.format_path(path, idx))
            return

        if isinstance(node, yaml_mod.ScalarNode):
            legacy_desc, legacy_val = _legacy_scalar_value(file_kind, node, safe_loader, codec_loader)
            style = node.style or ""
            try:
                if style == '"':
                    decoded = yc._validate_and_decode_double_quoted(clean_text, sm.index, raw, node.value, path=path, source=file_display)
                    new_node = yc.YamlNode("string", decoded, raw, True, line, col, path, style)
                elif style in ("'", "|", ">"):
                    new_node = yc.YamlNode("string", node.value, raw, True, line, col, path, style)
                else:
                    new_node = yc._resolve_plain_scalar(node.value, raw=raw, line=line, column=col, path=path, source=file_display)
            except yc.YamlContractError as err:
                fix = err.message
                if raw in ("010", "-010", "+010") or yc._LEADING_ZERO_DEC_RE.fullmatch(node.value):
                    fix = f"{err.message} Do not auto-replace without verifying the intended value (or quote \"{raw}\" if string)."
                findings.append(MigrationFinding(
                    file_display, err.line, err.column, path, raw, "new_error", file_kind,
                    legacy_desc, f"error [{err.code}] {err.message}", fix,
                ))
                return

            leaf_key = path.rsplit(".", 1)[-1] if path else ""
            if file_kind == "codec" and leaf_key in _CODEC_RATIONAL_KEYS:
                _inspect_codec_rational(file_display, path, new_node, findings)

            if file_kind == "dashboard" and _is_in_dashboard_options(path) and new_node.kind == "int":
                if not yc.is_safe_js_int(new_node.value):
                    findings.append(MigrationFinding(
                        file_display, line, col, path, raw, "new_error", file_kind,
                        f"int {legacy_val} (precision lost in JS Number)",
                        f"error [yaml-type] integer outside JS safe range ±{yc.JS_MAX_SAFE_INT}",
                        f"Quote \"{raw}\" to pass exact identifier/integer as a string.",
                    ))
                    return

            if file_kind == "simulation" and _is_in_sim_params(path) and new_node.kind == "bool" and raw != raw.lower():
                findings.append(MigrationFinding(
                    file_display, line, col, path, raw, "both_ok_diff", file_kind,
                    f"string {raw!r} in legacy check JSON output", _describe_contract_node(new_node),
                    _suggest_fix_for_diff(file_kind, path, raw, legacy_val, new_node),
                ))
                return

            differs = (
                type(legacy_val) is not type(new_node.value)
                or (
                    isinstance(legacy_val, float)
                    and isinstance(new_node.value, float)
                    and not ((math.isnan(legacy_val) and math.isnan(new_node.value)) or legacy_val == new_node.value)
                )
                or (not isinstance(legacy_val, float) and legacy_val != new_node.value)
            )
            if differs:
                findings.append(MigrationFinding(
                    file_display, line, col, path, raw, "both_ok_diff", file_kind,
                    legacy_desc, _describe_contract_node(new_node),
                    _suggest_fix_for_diff(file_kind, path, raw, legacy_val, new_node),
                ))

    _walk(root_node, "")


def inspect_yaml_text(
    text: str,
    *,
    file_display: str,
    file_kind_override: str | None = None,
    file_path: Path | None = None,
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
    safe_loader_cls = yaml_mod.SafeLoader
    codec_loader_cls = _make_legacy_codec_loader(yaml_mod)

    legacy_root_node: Any = None
    extra_docs_found = False
    try:
        docs = list(yaml_mod.compose_all(clean_text, Loader=safe_loader_cls))
        if docs:
            legacy_root_node = docs[0]
        extra_docs_found = len(docs) > 1
    except Exception as exc:
        proposed = f"error [{contract_error.code}] {contract_error.message}" if contract_error else "parsed under new contract"
        findings.append(MigrationFinding(
            file_display,
            contract_error.line if contract_error else 1,
            contract_error.column if contract_error else 1,
            contract_error.path if contract_error else "",
            (contract_error.raw or "") if contract_error else "",
            "unverified_legacy",
            file_kind_override or "unknown",
            f"unreadable by legacy loader ({exc})",
            proposed,
            "Fix YAML syntax or verify manually with the legacy tool; do not treat as migrated.",
        ))
        return file_kind_override, findings, None

    if not isinstance(legacy_root_node, yaml_mod.MappingNode):
        if contract_error is not None and file_kind_override is not None:
            findings.append(MigrationFinding(
                file_display, contract_error.line, contract_error.column, contract_error.path,
                contract_error.raw or "", "new_error", file_kind_override, "legacy parsed",
                f"error [{contract_error.code}] {contract_error.message}", contract_error.message,
            ))
        return file_kind_override, findings, None

    root_keys = {str(k.value) for k, _ in legacy_root_node.value if isinstance(k, yaml_mod.ScalarNode)}
    file_kind = file_kind_override or detect_file_kind(root_keys, file_path)
    if file_kind is None:
        return None, [], None

    legacy_doc: Any = None
    try:
        legacy_doc = yaml_mod.load(clean_text, Loader=codec_loader_cls if file_kind == "codec" else safe_loader_cls)
    except Exception:
        legacy_doc = None

    _check_version_header(yaml_mod, clean_text, file_display, file_kind, legacy_root_node, root_keys, findings)
    before_nodes = len(findings)
    _walk_legacy_nodes(yaml_mod, clean_text, file_display, file_kind, legacy_root_node, safe_loader_cls, codec_loader_cls, findings)
    _scan_document_tokens(yaml_mod, clean_text, file_display, file_kind, safe_loader_cls, findings)

    if extra_docs_found:
        findings.append(MigrationFinding(
            file_display,
            contract_error.line if contract_error else 1,
            contract_error.column if contract_error else 1,
            "", "---", "new_error", file_kind, "multiple YAML documents",
            "error [yaml-syntax] expected a single YAML document, found a second document",
            "Remove trailing '---' or move additional documents into separate files.",
        ))
    elif contract_error is not None and len(findings) == before_nodes:
        findings.append(MigrationFinding(
            file_display, contract_error.line, contract_error.column, contract_error.path,
            contract_error.raw or "", "new_error", file_kind, "accepted by legacy loader",
            f"error [{contract_error.code}] {contract_error.message}", contract_error.message,
        ))

    return file_kind, findings, legacy_doc


def inspect_paths(
    inputs: list[Path],
    *,
    base_dir: Path | None = None,
    follow_references: bool = True,
) -> tuple[list[str], list[MigrationFinding]]:
    """Inspect files and directories (following owned YAML references), returning `(checked_files, sorted_findings)`."""
    queue: list[Path] = []
    for raw_p in inputs:
        p = raw_p.resolve()
        if p.is_dir():
            for child in sorted(p.rglob("*")):
                if child.is_file() and child.suffix.lower() in OWNED_SUFFIXES:
                    queue.append(child.resolve())
        elif p.is_file():
            queue.append(p)
        else:
            raise FileNotFoundError(f"path not found: {raw_p}")

    visited: set[Path] = set()
    checked_files: list[str] = []
    all_findings: list[MigrationFinding] = []
    display_root = (base_dir or Path.cwd()).resolve()

    while queue:
        current = queue.pop(0)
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
            all_findings.append(MigrationFinding(
                display, 1, 1, "", "", "unverified_legacy", "unknown",
                f"unreadable ({exc})", "error [yaml-syntax] file must be readable UTF-8",
                "Ensure the file exists and is valid UTF-8.",
            ))
            continue

        file_kind, findings, legacy_doc = inspect_yaml_text(text, file_display=display, file_path=current)
        if file_kind is None:
            continue
        checked_files.append(display)
        all_findings.extend(findings)

        if follow_references and legacy_doc is not None:
            for ref in _collect_references(current, file_kind, legacy_doc):
                if ref not in visited:
                    queue.append(ref)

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
            lines.append(
                f"  {f.file}:{f.line}:{f.column} [{f.file_kind}] {f.path or '<root>'} | raw={f.raw!r} | legacy={f.legacy} | new={f.proposed}"
            )
            lines.append(f"    fix: {f.fix}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only migration checker for vehicle-sil owned YAML files (simulation, scenario, template, project, dashboard, codec) and their references."
    )
    parser.add_argument("paths", nargs="+", type=Path, help="YAML file(s) or directory tree(s) to inspect.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit findings as structured JSON.")
    parser.add_argument("--no-follow", action="store_true", help="Do not follow referenced templates, includes, or project-linked YAML files.")
    args = parser.parse_args(argv)

    try:
        checked_files, findings = inspect_paths(args.paths, follow_references=not args.no_follow)
    except (FileNotFoundError, RuntimeError) as exc:
        sys.stderr.write(f"yaml_migrate_check: {exc}\n")
        return 2

    if args.as_json:
        print(json.dumps({"checked_files": checked_files, "findings": [asdict(f) for f in findings]}, indent=2, ensure_ascii=False))
    else:
        print(format_report(checked_files, findings))
    return 1 if findings else 0


if __name__ == "__main__":
    raise SystemExit(main())
