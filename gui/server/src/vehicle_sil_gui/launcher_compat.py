"""Shared launcher compatibility rules (standard library only).

Used by both `vehicle_sil_gui.launcher` and `scripts/run-gui.py` so the required
features, product version match, and `version --json` schema check have one
authoritative source of truth without duplicating lists or importing gRPC.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import __version__

LAUNCHER_NAME = "vehicle_sil_launch"
VERSION_SCHEMA = 1
# `request`: run --request and check --request read the run's intent from a file (schema/run-request.schema.json), which
# is how this server gives the launcher everything that the browser chose. `time-commands`, `stdin-run-until` and
# `state`: the time commands (with their `id`) that the server writes to the launcher's input, and the `state` event
# that says what it accepts now. `speed` and `start-paused`: the run's speed and its start paused; `scenario` and
# `manual-participants`: the scenario runs and the manual participants. `control-server`: run --control and the
# control_server event, where the ECUs' variables are read and written (the GUI server has no mode without them).
# `initial-control-v1`: PeerInfo.connection_id and opt-in StartCatalog confirmation on Watch.
# Every launcher of the same version has all of them, so the server does not ask per run; a launcher without one is
# refused when the server starts (and when the launcher is replaced).
REQUIRED_FEATURES = (
    "events",
    "stdin-commands",
    "request",
    "time-commands",
    "stdin-run-until",
    "state",
    "speed",
    "start-paused",
    "scenario",
    "manual-participants",
    "control-server",
    "initial-control-v1",
)


def features_from_version(version: dict[str, Any] | None) -> list[str]:
    """Return string feature names reported by a parsed `version --json` object."""
    f = (version or {}).get("features")
    return [x for x in f if isinstance(x, str)] if isinstance(f, list) else []


def check_version_payload(
    payload: object,
    path: Path | str,
    *,
    expected_version: str = __version__,
) -> tuple[dict[str, Any] | None, list[dict[str, str]]]:
    """Validate a parsed `version --json` payload against this GUI's compatibility contract.

    Returns `(version_dict_or_none, problems)` where an empty `problems` list means compatible.
    """
    schema = payload.get("vehicle_sil_launch") if isinstance(payload, dict) else None
    if (
        not isinstance(payload, dict)
        or type(schema) is not int
        or schema != VERSION_SCHEMA
        or not isinstance(payload.get("features"), list)
    ):
        return None, [
            {
                "code": "launcher-malformed",
                "message": (
                    f"{path} version --json did not write the version object of {LAUNCHER_NAME} "
                    f"(vehicle_sil_launch: {VERSION_SCHEMA} with its features): it is not a launcher of this GUI"
                ),
            }
        ]
    theirs = payload.get("vehicle_sil")
    if theirs != expected_version:  # in full, pre-release included
        return payload, [
            {
                "code": "launcher-version-mismatch",
                "message": (
                    f"this {LAUNCHER_NAME} ({path}) is vehicle-sil {theirs}, this GUI is {expected_version}: "
                    f"use the {LAUNCHER_NAME} of the same version"
                ),
            }
        ]
    feats = features_from_version(payload)
    missing = [f for f in REQUIRED_FEATURES if f not in feats]
    problems = [
        {
            "code": "missing-feature",
            "message": (
                f"{path} has no '{f}' (its features: {', '.join(feats) or 'none'}): "
                f"this {LAUNCHER_NAME} is not the version of this GUI; "
                f"use the {LAUNCHER_NAME} of the same vehicle-sil version"
            ),
        }
        for f in missing
    ]
    return payload, problems


def check_version_output(
    code: int,
    out: bytes | str,
    err: bytes | str,
    path: Path | str,
    *,
    expected_version: str = __version__,
) -> tuple[dict[str, Any] | None, list[dict[str, str]]]:
    """Validate exit code, stdout, and stderr of `<launcher> version --json`."""
    err_text = err.decode("utf-8", "replace") if isinstance(err, (bytes, bytearray)) else str(err)
    last = err_text.strip().splitlines()[-1:] or [""]
    if code != 0:
        return None, [
            {
                "code": "launcher-version",
                "message": (
                    f"{path} version --json failed (exit code {code}"
                    f"{': ' + last[0] if last[0] else ''}): this {LAUNCHER_NAME} is older "
                    "than this GUI, or not a launcher"
                ),
            }
        ]
    try:
        version = json.loads(out)
    except (ValueError, RecursionError):
        version = None
    return check_version_payload(version, path, expected_version=expected_version)


def concise_incompatibility(
    version: dict[str, Any] | None,
    problems: list[dict[str, str]],
    *,
    returncode: int = 0,
    invalid_json: bool = False,
    expected_version: str = __version__,
) -> str | None:
    """Return a concise single-line rejection reason for CLI candidate listings, or None if compatible."""
    if not problems:
        return None
    codes = {p.get("code") for p in problems}
    if "launcher-version" in codes:
        return f"'version --json' failed (exit {returncode})"
    if "launcher-malformed" in codes:
        if invalid_json:
            return "'version --json' returned invalid JSON"
        return f"'version --json' did not report a vehicle_sil_launch v{VERSION_SCHEMA} object with features"
    if "launcher-version-mismatch" in codes:
        theirs = version.get("vehicle_sil") if isinstance(version, dict) else None
        return f"version mismatch (vehicle-sil {theirs}, this GUI requires {expected_version})"
    if "missing-feature" in codes:
        feats = features_from_version(version)
        missing = [f for f in REQUIRED_FEATURES if f not in feats]
        reported = ", ".join(feats) if feats else "none"
        if missing == ["control-server"]:
            return (
                "built without the Control Server "
                f"(missing required feature 'control-server'; reported features: {reported})"
            )
        missing_text = ", ".join(f"'{f}'" for f in missing)
        if "control-server" in missing:
            return (
                "built without the Control Server "
                f"(missing required features: {missing_text}; reported features: {reported})"
            )
        return f"missing required feature(s): {missing_text} (reported features: {reported})"
    return "; ".join(p.get("message", "") for p in problems if p.get("message")) or "incompatible launcher"
