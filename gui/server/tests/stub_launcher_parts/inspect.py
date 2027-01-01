"""Configuration inspection (`check`, `--file-only`, `--variant-only`, `prepare`) for `stub_launcher`."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

from .common import external_network_kind, fault_of, peer_variables, version

_SCENARIO_TOP_KEYS = frozenset({
    "vehicle_sil_scenario", "name", "samples", "only", "params", "cases",
    "codecs", "inputs", "end_ms", "faults", "steps",
})
_SCENARIO_ONLY_FORBIDDEN = frozenset({
    "--file-only", "--scenario", "--request", "--variant", "--disable", "--enable",
    "--manual", "--connect", "--time-policy", "--speed", "--stop-at-ms", "--after-scenario",
    "--record", "--record-after-fail-ms", "--record-events", "--record-can", "--can-max-bytes",
    "--allow-scenarios", "--descriptions", "--write-descriptions", "--compare-commands",
    "--describe-timeout-ms", "--participant-start-timeout-ms", "--participant-stop-timeout-ms",
})


def inspect_scenario_only(
    file_path: str,
    *,
    argv: list[str] | None = None,
    text_from_stdin: bool = False,
    stdin_bytes: bytes | None = None,
) -> tuple[int, dict]:
    """Stub implementation of `vehicle_sil_launch check --scenario-only [--text-from-stdin] --json`."""
    hot = {
        "eligible": False,
        "reason": "scenario-only",
        "message": "standalone scenario check has no simulation configuration",
    }
    if argv:
        for tok in argv:
            if tok == "--":
                break
            flag = tok.split("=", 1)[0]
            if flag in _SCENARIO_ONLY_FORBIDDEN:
                return 4, _error_doc(
                    file_path,
                    result="usage",
                    code="usage",
                    file=file_path,
                    line=None,
                    message=f"{flag} cannot be used with --scenario-only",
                    sha=None,
                    hot_eligibility=hot,
                    extra={"scenario_only": True},
                )
    if text_from_stdin:
        raw = b"" if stdin_bytes is None else stdin_bytes
    else:
        try:
            raw = Path(file_path).read_bytes()
        except OSError:
            return 3, _error_doc(
                file_path,
                result="unreadable",
                code="file",
                file=file_path,
                line=None,
                message=f"the scenario file does not exist: {file_path}",
                sha=None,
                hot_eligibility=hot,
                extra={"scenario_only": True},
            )
    sha = hashlib.sha256(raw).hexdigest()
    if b"\0" in raw:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="encoding",
            file=file_path,
            line=None,
            message="the file is not UTF-8 text (it has NUL bytes)",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="encoding",
            file=file_path,
            line=None,
            message="the file is not UTF-8 text",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    import yaml as _yaml

    try:
        parsed = _yaml.safe_load(text)
    except _yaml.YAMLError as exc:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="yaml-syntax",
            file=file_path,
            line=1,
            message=f"syntax error: {exc}",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    if not isinstance(parsed, dict) or "vehicle_sil_scenario_template" in parsed:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="not-a-scenario",
            file=file_path,
            line=1,
            message="the file is not a scenario",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    if "vehicle_sil_scenario" not in parsed:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="missing-key",
            file=file_path,
            line=1,
            message="the file has no vehicle_sil_scenario",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    if parsed.get("vehicle_sil_scenario") != 2 or isinstance(parsed.get("vehicle_sil_scenario"), bool):
        return 1, _error_doc(
            file_path,
            result="failed",
            code="format-version",
            file=file_path,
            line=1,
            message="YAML scenarios require vehicle_sil_scenario: 2",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    extra_keys = sorted(set(parsed.keys()) - _SCENARIO_TOP_KEYS)
    if extra_keys:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="unknown-key",
            file=file_path,
            line=1,
            message=f"unknown key '{extra_keys[0]}'",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    steps = parsed.get("steps")
    if not isinstance(steps, list) or not steps:
        return 1, _error_doc(
            file_path,
            result="failed",
            code="value" if "steps" in parsed else "missing-key",
            file=file_path,
            line=1,
            message="steps must be a list with at least one step",
            sha=sha,
            hot_eligibility=hot,
            extra={"scenario_only": True},
        )
    return 0, {
        "vehicle_sil_check": 2,
        "vehicle_sil": version(),
        "file": file_path,
        "result": "passed",
        "scenario_only": True,
        "strict": False,
        "errors": 0,
        "warnings": 0,
        "notes": 0,
        "participants": [],
        "networks": [],
        "time_lock": None,
        "findings": [],
        "file_sha256": sha,
        "hot_eligibility": hot,
        "scenario": {
            "file": file_path,
            "name": parsed.get("name") if isinstance(parsed.get("name"), str) else None,
            "steps": len(steps),
            "inputs": [],
            "lines": [],
            "end_ms": parsed.get("end_ms") if isinstance(parsed.get("end_ms"), int) else None,
        },
    }


def _error_doc(
    cfg_path: str,
    *,
    result: str,
    code: str,
    file: str,
    line: int | None,
    message: str,
    sha: str | None,
    hot_eligibility: dict,
    extra: dict | None = None,
) -> dict:
    doc = {
        "vehicle_sil_check": 2,
        "vehicle_sil": version(),
        "file": cfg_path,
        "result": result,
        **(extra or {}),
        "strict": False,
        "errors": 1,
        "warnings": 0,
        "notes": 0,
        "participants": [],
        "networks": [],
        "findings": [{
            "severity": "error",
            "code": code,
            "file": file,
            "line": line,
            "participant": None,
            "network": None,
            "message": message,
        }],
        "file_sha256": sha,
        "hot_eligibility": hot_eligibility,
    }
    return doc


def _known_participant_names(name: str, text: str, fault: str | None) -> list[str]:
    if name == "control-trouble.yaml" or fault == "control-trouble":
        return ["Engine", "Dashboard", "Gauge", "Logger"]
    if name == "dash-name.yaml":
        return ["-name", "Dashboard"]
    known_names: list[str] = []
    for ln in text.splitlines():
        s = ln.strip()
        if s.startswith("- name:"):
            val = s.split(":", 1)[1].strip().strip("'\"")
            if val not in ("J1939_CAN", "ETH_EXT", "CAN1", "BodyCAN") and val not in known_names:
                known_names.append(val)
    return known_names or ["Engine", "Dashboard", "Logger"]


def _build_participants(
    known_names: list[str],
    *,
    name: str,
    text: str,
    disable: list[str],
    enable: list[str],
    manual: list[str],
) -> list[dict]:
    participants: list[dict] = []
    for pname in known_names:
        is_disabled = pname in disable and pname not in enable
        yaml_manual = (name in ("manual.yaml", "network.yaml") or "manual: true" in text) and pname == "Dashboard"
        is_manual = (yaml_manual or pname in manual) and not is_disabled
        is_logger = pname == "Logger"
        is_gauge = pname == "Gauge"
        if is_disabled:
            pvars = None
            status = "disabled"
        elif is_logger or is_gauge:
            pvars = [] if is_gauge else None
            status = "manual" if is_manual else "not_described"
        elif pname in ("Engine", "-name"):
            pvars = peer_variables("Engine")
            status = "manual" if is_manual else "described"
        else:
            pvars = peer_variables("Dashboard")
            status = "manual" if is_manual else "described"
        participants.append({
            "name": pname,
            "enabled": not is_disabled,
            "manual": is_manual,
            "required": not is_logger,
            "describe": not is_logger,
            "status": status,
            "step_ms": 10 if (pname in ("Engine", "-name") or name == "simulation-step10.yaml") else (None if is_logger else 5),
            "command": [f"{pname.lower()}/vehicle_sil_{pname.lower()}_ecu"],
            "variables": pvars,
        })
    return participants


def _validate_record_entries(
    record_list: list,
    participants: list[dict],
    finding_file: str,
    findings: list[dict],
) -> bool:
    failed = False
    parts_by_name = {pt["name"]: pt for pt in participants}
    for entry in dict.fromkeys(record_list):
        if not isinstance(entry, str) or "." not in entry:
            failed = True
            findings.append({
                "severity": "error", "code": "record-variable-format", "file": finding_file,
                "line": None, "participant": None, "network": None,
                "message": f"record '{entry}': expected '<participant>.<variable>'",
            })
            continue
        pname, vname = entry.split(".", 1)
        if not pname or not vname:
            failed = True
            findings.append({
                "severity": "error", "code": "record-variable-format", "file": finding_file,
                "line": None, "participant": None, "network": None,
                "message": f"record '{entry}': expected '<participant>.<variable>'",
            })
            continue
        pt = parts_by_name.get(pname)
        if pt is None:
            failed = True
            findings.append({
                "severity": "error", "code": "record-unknown-participant", "file": finding_file,
                "line": None, "participant": None, "network": None,
                "message": f"record '{entry}': unknown participant '{pname}'",
            })
            continue
        if not pt["enabled"] or pt.get("variables") is None:
            failed = True
            findings.append({
                "severity": "error", "code": "record-participant-unusable", "file": finding_file,
                "line": None, "participant": pname, "network": None,
                "message": f"record '{entry}': participant '{pname}' is not usable for recording",
            })
            continue
        known_vars = {v["name"] for v in pt["variables"]}
        if vname not in known_vars:
            failed = True
            findings.append({
                "severity": "error", "code": "record-unknown-variable", "file": finding_file,
                "line": None, "participant": pname, "network": None,
                "message": f"record '{entry}': participant '{pname}' has no variable '{vname}'",
            })
    return failed


def _build_scenario_info(
    p: Path,
    cfg_path: str,
    req_path: str | None,
    *,
    scenario: str,
    scenario_case: str | None,
    params: dict,
    file_only: bool,
    findings: list[dict],
    doc: dict,
    exit_code: int,
) -> int:
    sname = "impossible speed" if "fails" in scenario else "throttle up"
    sc_obj: dict = {"file": scenario, "name": sname, "steps": 3, "inputs": [], "lines": [], "end_ms": None}
    sc_path = p.parent / scenario
    sc_data: dict | None = None
    if sc_path.is_file():
        try:
            import yaml as _yaml
            parsed = _yaml.safe_load(sc_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                sc_data = parsed
        except Exception:
            sc_data = None
    if sc_data is not None:
        if isinstance(sc_data.get("name"), str) and sc_data["name"]:
            sc_obj["name"] = sc_data["name"]
        raw_cases = sc_data.get("cases")
        if isinstance(raw_cases, dict) and raw_cases:
            case_names = [str(k) for k in raw_cases]
            case_details = []
            for cname, cbody in raw_cases.items():
                only_val = cbody.get("only") if isinstance(cbody, dict) else None
                if isinstance(only_val, str):
                    only_list: list[str] | None = [only_val]
                elif isinstance(only_val, list):
                    only_list = [str(x) for x in only_val]
                else:
                    only_list = None
                case_details.append({"name": str(cname), "only": only_list})
            sc_obj["cases"] = case_details
            raw_sc_params = sc_data.get("params") if isinstance(sc_data.get("params"), dict) else {}
            raw_param_defs = sc_data.get("parameters") if isinstance(sc_data.get("parameters"), dict) else {}
            case_params: dict = {}
            if scenario_case in raw_cases and isinstance(raw_cases[scenario_case], dict):
                cp = raw_cases[scenario_case].get("params")
                if isinstance(cp, dict):
                    case_params = cp
            param_meta: list[dict] = []
            meta_by_name: dict[str, dict] = {}
            defaults_by_name: dict[str, object] = {}
            for pk, pdef in raw_param_defs.items():
                meta_entry: dict = {"name": str(pk)}
                if isinstance(pdef, dict):
                    if isinstance(pdef.get("type"), str):
                        meta_entry["type"] = pdef["type"]
                    if isinstance(pdef.get("values"), list):
                        meta_entry["values"] = [
                            ("true" if v else "false") if isinstance(v, bool) else str(v)
                            for v in pdef["values"]
                        ]
                    if isinstance(pdef.get("description"), str):
                        meta_entry["description"] = pdef["description"]
                    if "default" in pdef:
                        defaults_by_name[str(pk)] = pdef["default"]
                param_meta.append(meta_entry)
                meta_by_name[str(pk)] = meta_entry
            if param_meta:
                sc_obj["param_meta"] = param_meta
            merged_params: list[dict] = []
            missing_params: list[str] = []
            all_keys = list(
                dict.fromkeys([
                    *raw_param_defs.keys(),
                    *raw_sc_params.keys(),
                    *case_params.keys(),
                    *params.keys(),
                ])
            )
            for pk in all_keys:
                sk = str(pk)
                entry: dict | None = None
                if pk in params:
                    entry = {"name": sk, "value": params[pk], "from": "request"}
                elif pk in case_params:
                    entry = {"name": sk, "value": case_params[pk], "from": "case"}
                elif pk in raw_sc_params:
                    entry = {"name": sk, "value": raw_sc_params[pk], "from": "scenario"}
                elif sk in defaults_by_name:
                    entry = {"name": sk, "value": defaults_by_name[sk], "from": "default"}
                elif sk in meta_by_name:
                    missing_params.append(sk)
                if entry is not None:
                    merged_params.append(entry)
            if merged_params:
                sc_obj["params"] = merged_params
            if missing_params:
                sc_obj["missing_params"] = missing_params
            if scenario_case is None or scenario_case not in raw_cases:
                sc_obj["case"] = None
                if not file_only:
                    msg = (
                        f"{scenario} has cases ({', '.join(case_names)}): choose a case with --case"
                        if scenario_case is None
                        else f"{scenario} has no case {scenario_case!r}: the cases are {', '.join(case_names)}"
                    )
                    findings.insert(0, {
                        "severity": "error", "code": "usage", "file": req_path or cfg_path, "line": None,
                        "participant": None, "network": None, "message": msg,
                    })
                    doc["result"] = "usage"
                    doc["errors"] = sum(1 for f in findings if f["severity"] == "error")
                    doc["warnings"] = sum(1 for f in findings if f["severity"] == "warning")
                    doc["notes"] = sum(1 for f in findings if f["severity"] == "note")
                    exit_code = 4
            else:
                sc_obj["case"] = scenario_case
        elif scenario_case is not None and not file_only:
            findings.insert(0, {
                "severity": "error", "code": "usage", "file": req_path or cfg_path, "line": None,
                "participant": None, "network": None,
                "message": f"{scenario} has no cases: leave case out",
            })
            doc["result"] = "usage"
            doc["errors"] = sum(1 for f in findings if f["severity"] == "error")
            exit_code = 4
        elif params:
            sc_obj["params"] = [{"name": str(pk), "value": pv, "from": "request"} for pk, pv in params.items()]
    elif scenario_case is not None:
        sc_obj["case"] = scenario_case
        if params:
            sc_obj["params"] = [{"name": str(pk), "value": pv, "from": "request"} for pk, pv in params.items()]
    doc["scenario"] = sc_obj
    return exit_code


def inspect_config(
    cfg_path: str,
    req: dict | None = None,
    *,
    req_path: str | None = None,
    file_only: bool = False,
    variant_only: bool = False,
) -> tuple[int, dict, str | None]:
    req = req or {}
    p = Path(cfg_path)
    try:
        raw = p.read_bytes()
        text = raw.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return 3, _error_doc(
            cfg_path,
            result="unreadable",
            code="unreadable",
            file=cfg_path,
            line=1,
            message=f"cannot read {cfg_path}",
            sha=None,
            hot_eligibility={"eligible": False, "reason": "config-unreadable", "message": "configuration could not be read"},
        ), None
    sha = hashlib.sha256(raw).hexdigest()
    fault = fault_of(text)
    name = Path(cfg_path).name
    eligible_ok = {"eligible": True, "reason": None, "message": None}

    if "networks: not-a-list" in text:
        return 1, _error_doc(
            cfg_path,
            result="failed",
            code="invalid-networks",
            file=cfg_path,
            line=2,
            message="networks must be a list",
            sha=sha,
            hot_eligibility={"eligible": False, "reason": "config-unreadable", "message": "networks must be a list"},
        ), fault

    known_names = _known_participant_names(name, text, fault)

    disable = list(req.get("disable", ()))
    enable = list(req.get("enable", ()))
    manual = list(req.get("manual", ()))
    variant = req.get("variant")
    scenario = req.get("scenario")
    scenario_case = req.get("case")
    connect = req.get("connect") or {}
    time_policy = req.get("time_policy")
    stop_at_ms = req.get("stop_at_ms")
    params = req.get("params") or {}

    findings: list[dict] = []
    # Params validation
    if isinstance(params, dict):
        for k in params:
            if not k or not (k[0].isalpha() or k[0] == "_"):
                f_path = req_path or cfg_path
                return 2, _error_doc(
                    cfg_path,
                    result="usage",
                    code="usage",
                    file=f_path,
                    line=5,
                    message=f"{f_path}, line 5: params: a name is letters",
                    sha=sha,
                    hot_eligibility={"eligible": False, "reason": "usage", "message": "invalid params"},
                ), fault

    # Variants validation
    has_variants = name == "variants.yaml" or "variants:" in text
    valid_variants = ("small", "big", "quiet")
    if has_variants and not variant_only:
        if variant is None or variant not in valid_variants:
            if not file_only or variant is not None:
                return 2, _error_doc(
                    cfg_path,
                    result="usage",
                    code="usage",
                    file=cfg_path,
                    line=1,
                    message=f"{cfg_path} has variants (small, big, quiet): choose a variant",
                    sha=sha,
                    hot_eligibility=eligible_ok,
                    extra={"variant": None, "variants": list(valid_variants)},
                ), fault

    # Unknown participant override check
    if not variant_only:
        unknown = [n for n in (*disable, *manual) if n not in known_names]
        conflict = set(disable) & set(manual)
        if unknown or conflict:
            return 4 if file_only else 2, _error_doc(
                cfg_path,
                result="usage",
                code="usage",
                file=cfg_path,
                line=None,
                message="invalid participant override",
                sha=sha,
                hot_eligibility={"eligible": False, "reason": "usage", "message": "invalid participant override"},
            ), fault

    # Scenario + start_paused check
    if scenario and req.get("start_paused") is True and not file_only:
        return 2, _error_doc(
            cfg_path,
            result="usage",
            code="usage",
            file=req_path or cfg_path,
            line=1,
            message="a scenario run cannot start paused",
            sha=sha,
            hot_eligibility=eligible_ok,
        ), fault

    if scenario_case and not scenario and not file_only:
        return 4, _error_doc(
            cfg_path,
            result="usage",
            code="usage",
            file=req_path or cfg_path,
            line=1,
            message='case chooses a case of a scenario: give "scenario" in the request, or leave case out',
            sha=sha,
            hot_eligibility=eligible_ok,
        ), fault

    after_scenario = req.get("after_scenario")
    if after_scenario is not None and after_scenario not in ("stop", "pause"):
        return 2, _error_doc(
            cfg_path,
            result="usage",
            code="usage",
            file=req_path or cfg_path,
            line=1,
            message="after_scenario must be 'stop' or 'pause'",
            sha=sha,
            hot_eligibility=eligible_ok,
        ), fault
    if after_scenario == "pause" and not file_only and (not scenario or stop_at_ms is not None):
        msg = "after_scenario 'pause' needs --scenario" if not scenario else "after_scenario 'pause' cannot be used with stop_at_ms"
        return 2, _error_doc(
            cfg_path,
            result="usage",
            code="usage",
            file=req_path or cfg_path,
            line=1,
            message=msg,
            sha=sha,
            hot_eligibility=eligible_ok,
        ), fault

    record_after_fail_ms = req.get("record_after_fail_ms")
    if record_after_fail_ms is not None and not file_only:
        if (
            isinstance(record_after_fail_ms, bool)
            or not isinstance(record_after_fail_ms, int)
            or record_after_fail_ms < 1
            or record_after_fail_ms > 600000
        ):
            return 4, _error_doc(
                cfg_path,
                result="usage",
                code="usage",
                file=req_path or cfg_path,
                line=1,
                message="record_after_fail_ms must be an integer between 1 and 600000",
                sha=sha,
                hot_eligibility=eligible_ok,
            ), fault
        if not scenario:
            return 4, _error_doc(
                cfg_path,
                result="usage",
                code="usage",
                file=req_path or cfg_path,
                line=1,
                message="--record-after-fail-ms needs a scenario",
                sha=sha,
                hot_eligibility=eligible_ok,
            ), fault

    participants = _build_participants(
        known_names, name=name, text=text, disable=disable, enable=enable, manual=manual,
    )

    # Networks
    has_eth = name == "connect.yaml" or "ETH_EXT" in text
    net_parts = [pt["name"] for pt in participants if pt["enabled"] and pt["name"] in ("Engine", "Dashboard", "-name")]
    networks: list[dict] = [{"name": "J1939_CAN", "kind": "can", "participants": net_parts, "outside": None}]
    outside = None
    if has_eth and external_network_kind(text) == "can":
        networks.append({"name": "ETH_EXT", "kind": "can", "participants": net_parts, "outside": None})
    elif has_eth:
        eth_target = connect.get("ETH_EXT")
        if isinstance(eth_target, dict):
            if eth_target:
                outside = {"target": eth_target.get("physical", "none"),
                           "backend": "packet" if "physical" in eth_target else "tap"}
                if "virtual" in eth_target:
                    outside["virtual_target"] = eth_target["virtual"]
        elif eth_target and eth_target != "none":
            outside = {"target": eth_target, "backend": "tap" if eth_target.startswith("tap:") else "packet"}
        networks.append({"name": "ETH_EXT", "kind": "ethernet", "participants": net_parts, "outside": outside})
    known_net_names = {n["name"] for n in networks}
    for net_name, target in connect.items():
        if net_name not in known_net_names and target != "none":
            findings.append({
                "severity": "note", "code": "connect-network-unused",
                "file": req_path or cfg_path, "line": None,
                "participant": None, "network": net_name,
                "message": f"connect names {net_name!r}, which the configuration does not have",
            })
    connected_outside = outside is not None
    outside_locked = connected_outside and time_policy != "free"
    if outside_locked and req.get("speed") is None:
        findings.append({
            "severity": "note", "code": "outside-speed-set",
            "file": cfg_path, "line": None,
            "participant": None, "network": "ETH_EXT",
            "message": "--connect connects ETH_EXT to a real bus, which does not wait for the virtual time: the run goes at speed 1 (real time), not as fast as possible",
        })
    elif connected_outside and req.get("speed", 1) != 1:
        findings.append({
            "severity": "note", "code": "outside-not-real-time",
            "file": cfg_path, "line": None, "participant": None, "network": "ETH_EXT",
            "message": "External devices stay on wall-clock time when the simulation runs at another speed.",
        })

    if "0.0.0.0" in text or name == "network.yaml":
        findings.append({
            "severity": "note", "code": "registry-on-network", "file": cfg_path, "line": 4,
            "participant": None, "network": None,
            "message": "registry_uri listens on a network address (0.0.0.0)",
        })
    for pt in participants:
        if pt["manual"]:
            env_hint = " with VEHICLE_SIL_LISTEN_ON_NETWORK=1" if ("0.0.0.0" in text or name == "network.yaml") else ""
            findings.append({
                "severity": "note", "code": "participant-manual", "file": cfg_path, "line": None,
                "participant": pt["name"], "network": None,
                "message": f"start {pt['name']} manually{env_hint}: {pt['name'].lower()}_ecu --name {pt['name']}",
            })

    # Step mismatch or check-error
    result = "passed"
    exit_code = 0
    if not file_only:
        if connected_outside:
            for setting, enabled in (("start_paused", req.get("start_paused")), ("after_scenario pause", after_scenario == "pause")):
                if not enabled:
                    continue
                if outside_locked:
                    result, exit_code = "failed", 1
                findings.append({
                    "severity": "error" if outside_locked else "note",
                    "code": "outside-real-time" if outside_locked else "outside-not-real-time",
                    "file": req_path or cfg_path, "line": None, "participant": None, "network": "ETH_EXT",
                    "message": f"{setting}: external devices continue while the simulation is paused.",
                })
        if name == "check-error.yaml" or fault == "check-error":
            result = "failed"
            exit_code = 1
            findings.insert(0, {
                "severity": "error", "code": "step-mismatch", "file": cfg_path, "line": 11,
                "participant": "Engine", "network": None,
                "message": "participant 'Engine': step_ms is 20, but the executable's step is 10 ms: write step_ms: 10, or remove step_ms",
            })
        elif name == "simulation-step10.yaml" and isinstance(stop_at_ms, int) and stop_at_ms % 10 != 0:
            result = "failed"
            exit_code = 1
            findings.insert(0, {
                "severity": "error", "code": "stop-at-ms", "file": req_path or cfg_path, "line": 1,
                "participant": None, "network": None,
                "message": f"stop_at_ms ({stop_at_ms}) is not a multiple of the time step (10 ms)",
            })
        record_list = req.get("record") or []
        if record_list and not variant_only:
            if _validate_record_entries(record_list, participants, req_path or cfg_path, findings):
                result, exit_code = "failed", 1

    # Hot eligibility
    if (
        "registry_uri:" in text
        or name in ("result-then-wait.yaml", "orphan.yaml", "launcher-crash.yaml")
        or fault in ("result-then-wait", "orphan", "launcher-crash")
    ):
        elig = {"eligible": False, "reason": "fixed-registry", "message": "configuration uses a fixed registry_uri"}
    elif any(pt["enabled"] and pt["manual"] for pt in participants):
        elig = {"eligible": False, "reason": "manual-participants", "message": "configuration waits for manual participants"}
    elif os.environ.get("VEHICLE_SIL_TRACE"):
        elig = {"eligible": False, "reason": "trace-enabled", "message": "serve does not run with VEHICLE_SIL_TRACE set"}
    else:
        elig = eligible_ok

    time_step_ms = 10 if (name == "simulation-step10.yaml" or "Dashboard" in disable) else 5
    doc: dict = {
        "vehicle_sil_check": 2,
        "vehicle_sil": version(),
        "file": cfg_path,
        "result": result,
        **({"variant": variant, "variants": list(valid_variants)} if has_variants else {}),
        "strict": bool(req.get("strict", False)),
        "errors": sum(1 for f in findings if f["severity"] == "error"),
        "warnings": sum(1 for f in findings if f["severity"] == "warning"),
        "notes": sum(1 for f in findings if f["severity"] == "note"),
        "time_step_ms": time_step_ms,
        "stop_at_ms": stop_at_ms if isinstance(stop_at_ms, int) else (1000 if "stop_at_ms: 1000" in text else None),
        "participants": participants,
        "networks": networks,
        "findings": findings,
        "file_sha256": sha,
        "hot_eligibility": elig,
    }
    if connected_outside:
        doc["time_lock"] = {"locked": outside_locked, "because": ["ETH_EXT"]}
    else:
        doc["time_lock"] = {"locked": False, "because": []}
    if scenario:
        exit_code = _build_scenario_info(
            p,
            cfg_path,
            req_path,
            scenario=scenario,
            scenario_case=scenario_case,
            params=params,
            file_only=file_only,
            findings=findings,
            doc=doc,
            exit_code=exit_code,
        )
    return exit_code, doc, fault
