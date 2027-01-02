"""Simulated `connections` subcommand handler for `stub_launcher`."""

from __future__ import annotations

import os
from pathlib import Path
import time

from .common import emit, external_network_kind, version


def handle_connections(argv: list[str]) -> int:
    if delay_ms := int(os.environ.get("REPLAY_CHECK_DELAY_MS", "0")):
        time.sleep(delay_ms / 1000.0)
    cfg = argv[-1]
    net = argv[argv.index("--network") + 1] if "--network" in argv else ""
    if net == "ETH_EXT" and external_network_kind(Path(cfg).read_text(encoding="utf-8")) == "can":
        emit({
            "vehicle_sil_connections": 1, "vehicle_sil": version(), "file": cfg,
            "result": "listed", "findings": [],
            "networks": [{"name": net, "kind": "can", "backend": "socketcan", "list": {"targets": [
                {"value": "fake-can0", "label": "fake-can0", "usable": True},
            ]}}],
        })
        return 0
    if net == "ETH_EXT":
        backend = os.environ.get("REPLAY_ETHERNET_BACKEND", "packet")
        usable = ["fake0", "fake1", "fake-echo", "fake-wifi", "fake-down", *[f"fake{i}" for i in range(2, 12)]]
        networks = [
            {"name": "ETH_EXT", "kind": "ethernet", "backend": backend,
             "list": {"targets": [{
                 "value": v, "label": v,
                 "detail": (
                     "up, connected; Fake Ethernet adapter; in use by a vehicle-sil bridge (process 4321)"
                     if v == "fake1"
                     else "up, connected; Fake Ethernet adapter"
                 ),
                 "usable": True, "reason": None,
                 "in_use": v == "fake1",
                 "in_use_by": [4321] if v == "fake1" else [],
                 "in_use_count": 1 if v == "fake1" else 0,
             } for v in usable]}}
        ]
        if backend == "packet":
            networks.append({
                "name": "ETH_EXT", "kind": "ethernet", "backend": "tap",
                "list": {"targets": [{
                    "value": "tap:lo", "label": "lo",
                    "detail": "not Ethernet (link type 772), down",
                    "usable": False, "reason": "not Ethernet (link type 772)",
                    "in_use": False, "in_use_by": [], "in_use_count": 0,
                }, {
                    "value": "tap:fake-tap", "label": "fake-tap", "detail": "up, TAP adapter",
                    "usable": True, "reason": None,
                }]},
            })
        emit({
            "vehicle_sil_connections": 1, "vehicle_sil": version(), "file": cfg,
            "result": "listed", "findings": [],
            "networks": networks,
        })
        return 0
    if net == "J1939_CAN":
        emit({
            "vehicle_sil_connections": 1, "vehicle_sil": version(), "file": cfg,
            "result": "listed", "findings": [],
            "networks": [{"name": "J1939_CAN", "kind": "can", "backend": "socketcan", "list": {"targets": []}}],
        })
        return 0
    emit({
        "vehicle_sil_connections": 1, "vehicle_sil": version(), "file": cfg,
        "result": "usage", "networks": [],
        "findings": [{
            "severity": "error", "code": "usage", "file": cfg, "line": None,
            "participant": None, "network": net,
            "message": f"--network names the network {net!r}, which the file does not have: the networks are J1939_CAN, ETH_EXT",
        }],
    })
    return 4
