# SPDX-License-Identifier: MIT
"""Standard-library wrapper over `vehicle_sil_launch check --json` (no YAML parsing in Python).

Delegates all configuration and scenario validation, executable `--describe` inspection, and
variable mapping resolution strictly to `vehicle_sil_launch check --json`. Safe under `python -S`.
"""
from __future__ import annotations

import dataclasses
import json
import math
import os
import subprocess
from collections.abc import Mapping, Sequence
from typing import Any, Dict, List, Optional, Union

from .protocol import validate_name_sequence
from .serve import LaunchError

__all__ = ["CheckResult", "check_config"]

_SUPPORTED_CHECK_FORMAT = 2


@dataclasses.dataclass(frozen=True)
class CheckResult:
    """Structured result returned by `check_config()` (`vehicle_sil_launch check --json`)."""

    ok: bool
    result: str
    findings: List[Dict[str, Any]]
    participants: List[Dict[str, Any]]
    networks: List[Dict[str, Any]]
    scenario: Optional[Dict[str, Any]]
    raw: Dict[str, Any]

    def variables(
        self,
        participant: Optional[str] = None,
        writable: Optional[bool] = None,
        include_builtin: bool = False,
    ) -> List[Dict[str, Any]]:
        """Return described variables across participants, filtered by participant, writability, and builtin flag.

        Each returned dict is a copy of the variable metadata reported by `check --json`, augmented
        with `"participant"` (participant name) and `"writable"` (`causality != "output"`).
        Participants whose `variables` is `null` (for example under `file_only=True`, disabled,
        `describe: false`, or failed describe) contribute no entries.
        """
        if participant is not None and not isinstance(participant, str):
            raise TypeError(f"participant must be a str or None, got {type(participant).__name__}")
        if writable is not None and not isinstance(writable, bool):
            raise TypeError(f"writable must be a bool or None, got {type(writable).__name__}")
        if not isinstance(include_builtin, bool):
            raise TypeError(f"include_builtin must be a bool, got {type(include_builtin).__name__}")

        out: List[Dict[str, Any]] = []
        for p in self.participants:
            if not isinstance(p, Mapping):
                continue
            p_name = p.get("name")
            if participant is not None and p_name != participant:
                continue
            raw_vars = p.get("variables")
            if not isinstance(raw_vars, list):
                continue
            for v in raw_vars:
                if not isinstance(v, Mapping):
                    continue
                is_builtin = bool(v.get("builtin", False))
                if not include_builtin and is_builtin:
                    continue
                is_writable = v.get("causality") != "output"
                if writable is not None and is_writable != writable:
                    continue
                entry: Dict[str, Any] = {"participant": p_name, **v, "writable": is_writable}
                out.append(entry)
        return out


def _format_param_value(key: str, value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"param {key!r} must be a finite number, got {value!r}")
        return repr(value)
    if isinstance(value, str):
        return value
    raise TypeError(f"param {key!r} value must be bool, int, float, or str, got {type(value).__name__}")


def check_config(
    launcher: Union[str, os.PathLike[str]],
    config: Union[str, os.PathLike[str]],
    *,
    variant: Optional[str] = None,
    scenario: Optional[Union[str, os.PathLike[str]]] = None,
    case: Optional[str] = None,
    params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
    disable: Optional[Sequence[str]] = None,
    enable: Optional[Sequence[str]] = None,
    manual: Union[bool, Sequence[str], None] = False,
    strict: Optional[bool] = None,
    file_only: bool = False,
    timeout: float = 30.0,
    cwd: Optional[Union[str, os.PathLike[str]]] = None,
) -> CheckResult:
    """Run `vehicle_sil_launch check --json` and return a structured `CheckResult`.

    Strictly delegates configuration, variant, participant `--describe`, and scenario validation to
    `vehicle_sil_launch` without parsing YAML in Python. Returns `CheckResult` even when the check
    reports findings or usage/unreadable errors (`result.ok` is `False`), and raises `LaunchError`
    only if the launcher process cannot start, times out, or emits invalid JSON.
    """
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError(f"timeout must be a positive finite number, got {timeout!r}")
    if variant is not None and (not isinstance(variant, str) or not variant):
        raise ValueError("variant must be a non-empty string")
    if case is not None and not isinstance(case, str):
        raise TypeError("case must be a str")
    if strict is not None and not isinstance(strict, bool):
        raise TypeError("strict must be a bool or None")
    if not isinstance(file_only, bool):
        raise TypeError("file_only must be a bool")

    disable_list = validate_name_sequence(disable, "disable") if disable is not None else []
    enable_list = validate_name_sequence(enable, "enable") if enable is not None else []
    if manual is False or manual is None:
        manual_list: List[str] = []
    elif manual is True:
        raise TypeError("manual must be a sequence of participant names (or False/None), not True")
    else:
        manual_list = validate_name_sequence(manual, "manual")

    cmd: List[str] = [os.fspath(launcher), "check", "--json"]
    if variant is not None:
        cmd += ["--variant", variant]
    if scenario is not None:
        cmd += ["--scenario", os.fspath(scenario)]
    if case is not None:
        cmd += ["--case", case]
    if params is not None:
        if not isinstance(params, Mapping):
            raise TypeError("params must be a mapping")
        for key, val in params.items():
            if not isinstance(key, str) or not key or "=" in key:
                raise ValueError("params keys must be non-empty strings without '='")
            cmd += ["--param", f"{key}={_format_param_value(key, val)}"]
    for name in disable_list:
        cmd += ["--disable", name]
    for name in enable_list:
        cmd += ["--enable", name]
    for name in manual_list:
        cmd += ["--manual", name]
    if strict is not None:
        cmd.append("--strict=true" if strict else "--strict=false")
    if file_only:
        cmd.append("--file-only")
    cmd += ["--", os.fspath(config)]

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=os.fspath(cwd) if cwd is not None else None,
            stdin=subprocess.DEVNULL,
        )
    except OSError as exc:
        raise LaunchError(f"cannot start {os.fspath(launcher)}: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise LaunchError(f"vehicle_sil_launch check did not finish within {timeout} s") from exc

    stdout = proc.stdout.strip()
    if not stdout:
        stderr_tail = proc.stderr.strip()[-400:]
        detail = f": {stderr_tail}" if stderr_tail else ""
        raise LaunchError(
            f"vehicle_sil_launch check produced no JSON output (exit code {proc.returncode}){detail}"
        )
    try:
        raw = json.loads(stdout)
    except ValueError as exc:
        stderr_tail = proc.stderr.strip()[-400:]
        detail = f" (stderr: {stderr_tail})" if stderr_tail else ""
        raise LaunchError(
            f"vehicle_sil_launch check wrote invalid JSON (exit code {proc.returncode}): {exc}{detail}"
        ) from exc

    if not isinstance(raw, dict):
        raise LaunchError(f"vehicle_sil_launch check JSON must be an object, got {type(raw).__name__}")
    fmt = raw.get("vehicle_sil_check")
    if type(fmt) is not int or fmt != _SUPPORTED_CHECK_FORMAT:
        raise LaunchError(
            f"unsupported vehicle_sil_check format version {fmt!r} (expected {_SUPPORTED_CHECK_FORMAT})"
        )

    result_str = str(raw.get("result") or "")
    ok = proc.returncode == 0 and result_str == "passed"
    findings = raw.get("findings")
    participants = raw.get("participants")
    networks = raw.get("networks")
    scenario_obj = raw.get("scenario")

    return CheckResult(
        ok=ok,
        result=result_str,
        findings=list(findings) if isinstance(findings, list) else [],
        participants=list(participants) if isinstance(participants, list) else [],
        networks=list(networks) if isinstance(networks, list) else [],
        scenario=dict(scenario_obj) if isinstance(scenario_obj, Mapping) else None,
        raw=raw,
    )
