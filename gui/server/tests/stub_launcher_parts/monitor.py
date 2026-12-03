"""Standalone passive CAN monitor (`vehicle_sil_launch monitor`) stand-in for GUI tests."""

from __future__ import annotations

import json
import os
import signal
import sys
import time

from .common import emit, version


def handle_monitor(argv: list[str]) -> int:
    registry = ""
    networks: list[str] = []
    participant_name: str | None = None
    json_mode = False
    stdin_commands = False
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg == "--registry" and i + 1 < len(argv):
            registry = argv[i + 1]
            i += 2
        elif arg == "--network" and i + 1 < len(argv):
            networks.append(argv[i + 1])
            i += 2
        elif arg == "--name" and i + 1 < len(argv):
            participant_name = argv[i + 1]
            i += 2
        elif arg == "--json":
            json_mode = True
            i += 1
        elif arg == "--stdin-commands":
            stdin_commands = True
            i += 1
        else:
            i += 1

    if not registry or not networks:
        sys.stderr.write("monitor: --registry and at least one --network are required\n")
        return 2

    fault = os.environ.get("REPLAY_MONITOR_FAULT", "")
    if fault == "connect-error":
        sys.stderr.write(f"failed to connect to SIL Kit registry {registry}: connection refused\n")
        sys.stderr.flush()
        return 3
    if fault == "huge-stderr":
        sys.stderr.write("BEGIN_ERR\n" + ("E" * 10_000) + "\nEND_ERR_MARKER\n")
        sys.stderr.flush()
        return 3
    if fault == "silent-exit0":
        return 0

    seq = 0
    if json_mode:
        emit({
            "event": "hello",
            "seq": seq,
            "t_ms": 0,
            "vehicle_sil_events": 4,
            "vehicle_sil": version(),
            "pid": os.getpid(),
            "file": None,
            "arguments": argv,
            "launcher": participant_name or f"vehicle_sil_can_monitor_{os.getpid()}",
        })
        seq += 1
        emit({
            "event": "can_status",
            "seq": seq,
            "t_ms": 1,
            "state": "recording",
            "networks": networks,
        })
        seq += 1

        flood = int(os.environ.get("REPLAY_MONITOR_FLOOD", "0"))
        if flood > 0:
            batch_size = 50
            for start in range(0, flood, batch_size):
                end = min(flood, start + batch_size)
                frames = [
                    [None, idx % len(networks), 0x100 + (idx & 0xFF), 0, 8, f"{idx & 0xFF:02X}02030405060708"]
                    for idx in range(start, end)
                ]
                emit({
                    "event": "can_batch",
                    "seq": seq,
                    "t_ms": 2,
                    "networks": networks,
                    "frames": frames,
                })
                seq += 1
        else:
            raw_frames = os.environ.get("REPLAY_MONITOR_FRAMES")
            if raw_frames:
                frames = json.loads(raw_frames)
            else:
                frames = [
                    [None, 0, 0x123, 4, 8, "0102030405060708"],
                    [None, 0, 0x18EAFF17, 1, 3, "00EE00"],
                ]
            if frames:
                emit({
                    "event": "can_batch",
                    "seq": seq,
                    "t_ms": 2,
                    "networks": networks,
                    "frames": frames,
                })
                seq += 1

        if os.environ.get("REPLAY_MONITOR_DROPPED") == "1":
            emit({
                "event": "can_dropped",
                "seq": seq,
                "t_ms": 3,
                "count": 2,
                "queue": {networks[0]: 2},
                "stream": {},
                "untimed": {},
            })
            seq += 1

    if fault == "ignore-stop":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(30)
        return 0

    if fault == "premature-ended" and json_mode:
        emit({
            "event": "can_status",
            "seq": seq,
            "t_ms": 5,
            "state": "ended",
            "networks": networks,
        })
        seq += 1

    if stdin_commands:
        for line in sys.stdin:
            text = line.strip()
            if not text:
                continue
            try:
                cmd = json.loads(text)
            except ValueError:
                continue
            if isinstance(cmd, dict) and cmd.get("command") == "stop":
                break

    if json_mode:
        emit({
            "event": "can_status",
            "seq": seq,
            "t_ms": 10,
            "state": "ended",
            "networks": networks,
        })
    return 0
