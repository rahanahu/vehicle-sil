#!/usr/bin/env python3
"""Deterministic Events v4 scenario launcher stub for GUI server and Playwright E2E tests."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import time

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
sys.path.insert(0, str(TESTS.parent / "src"))
if not (TESTS / "stub_launcher_parts" / "common.py").is_file():
    _candidates: list[Path] = []
    if _rec := os.environ.get("REPLAY_RECORDINGS"):
        _candidates.append(Path(_rec).resolve().parent)
    try:
        import vehicle_sil_gui as _vsg

        if _vsg.__file__:
            _candidates.append(Path(_vsg.__file__).resolve().parents[2] / "tests")
    except Exception:
        pass
    for _cand in _candidates:
        if (_cand / "stub_launcher_parts" / "common.py").is_file():
            TESTS = _cand
            sys.path.insert(0, str(TESTS))
            sys.path.insert(0, str(TESTS.parent / "src"))
            break

from stub_launcher_parts.common import (  # noqa: E402
    DEFAULT_FEATURES,
    allowed_map as _allowed_map,
    emit as _emit,
    fault_of as _fault_of,
    features as _features,
    peer_variables as _peer_variables,
    read_request as _read_request,
    record_seen_request as _record_seen_request,
    result_participants as _result_participants,
    version as _version,
)
from stub_launcher_parts.connections import handle_connections as _handle_connections  # noqa: E402
from stub_launcher_parts.inspect import inspect_config, inspect_scenario_only  # noqa: E402
from stub_launcher_parts.monitor import handle_monitor as _handle_monitor  # noqa: E402
from stub_launcher_parts.run import execute_run as _execute_run  # noqa: E402
from stub_launcher_parts.serve import serve_main as _serve_main  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if calls_path := os.environ.get("REPLAY_CALLS"):
        with open(calls_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(argv) + "\n")

    if argv == ["version", "--json"]:
        _emit({
            "vehicle_sil_launch": 1,
            "vehicle_sil": _version(),
            "features": _features(),
            "formats": {
                "check": 2, "run": 3, "events": 4, "describe": 1,
                "test": 2, "timeline": 3, "connections": 1, "control_metrics": 1,
            },
        })
        return 0

    if argv[:1] == ["connections"]:
        return _handle_connections(argv)

    if argv[:1] == ["check"]:
        if "--scenario-only" in argv:
            from_stdin = "--text-from-stdin" in argv
            stdin_bytes = sys.stdin.buffer.read() if from_stdin else None
            code, doc = inspect_scenario_only(
                argv[-1], argv=argv[1:], text_from_stdin=from_stdin, stdin_bytes=stdin_bytes,
            )
            _emit(doc)
            return code
        file_only = "--file-only" in argv
        variant_only = "--variant-only" in argv
        if not file_only:
            if delay_ms := int(os.environ.get("REPLAY_CHECK_DELAY_MS", "0")):
                time.sleep(delay_ms / 1000.0)
        cfg = argv[-1]
        req, req_path = _read_request(argv)
        code, doc, fault = inspect_config(
            cfg, req, req_path=req_path, file_only=file_only, variant_only=variant_only,
        )
        if fault == "check-garbage" and not file_only:
            sys.stdout.write("not json\n")
            sys.stdout.flush()
            return 1
        _emit(doc)
        return code

    if argv[:1] == ["serve"]:
        return _serve_main(argv)

    if argv[:1] == ["monitor"]:
        return _handle_monitor(argv)

    sys.stderr.write(f"stub_launcher: unsupported command: {argv!r}\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
