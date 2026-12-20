#!/usr/bin/env python3
"""Cross-platform delayed-ECU wrapper for Playwright real-launcher E2E tests.

Passes ``--describe`` through immediately with ZERO delay so launcher checks stay fast,
while delaying runtime ECU startup by ``--delay-ms`` milliseconds to reproduce multi-ECU
startup races on both Linux and Windows.

Usage:
    python delayed_ecu_wrapper.py --delay-ms 250 [--mode normal|exit-early] -- <ecu_exe> [args...]
"""

from __future__ import annotations

import os
import subprocess
import sys
import time


def _run_target(command: list[str]) -> int:
    if os.name != "nt":
        os.execv(command[0], command)
    completed = subprocess.run(command, check=False)
    return int(completed.returncode)


def main(argv: list[str]) -> int:
    delay_ms = 0
    mode = "normal"
    idx = 0
    while idx < len(argv):
        arg = argv[idx]
        if arg == "--":
            idx += 1
            break
        if arg == "--delay-ms" and idx + 1 < len(argv):
            delay_ms = int(argv[idx + 1])
            idx += 2
            continue
        if arg == "--mode" and idx + 1 < len(argv):
            mode = argv[idx + 1]
            idx += 2
            continue
        print(f"delayed_ecu_wrapper.py: unexpected argument: {arg}", file=sys.stderr)
        return 2

    target = argv[idx:]
    if not target:
        print("delayed_ecu_wrapper.py: missing target executable after '--'", file=sys.stderr)
        return 2

    # Never delay --describe: launcher check probes must pass through immediately.
    if "--describe" in target[1:]:
        return _run_target(target)

    if delay_ms > 0:
        time.sleep(delay_ms / 1000.0)

    if mode == "exit-early":
        print("delayed_ecu_wrapper.py: simulated delayed startup failure (exit-early)", file=sys.stderr)
        return 1

    return _run_target(target)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
