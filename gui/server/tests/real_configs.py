#!/usr/bin/env python3
"""Configurations for the tests against the real vehicle_sil_launch and the ecu_main example ECUs.

    real_configs.py <directory> [<examples>]

writes the files below into <directory> (made if missing). <examples> is the build directory of the ecu_main
example (build/<preset>/examples/ecu_main, with engine/ and dashboard/); by default the one next to the launcher
named by VEHICLE_SIL_GUI_LAUNCHER (build/<preset>/tools/launch/vehicle_sil_launch). The commands are absolute
paths, so the files work in any directory, and nothing is written into the build directory.
Standard library only; also used by the e2e of gui/web (e2e-real/).

  simulation.yaml          Engine and Dashboard: runs until stopped
  forever.yaml             the same participants, for runs stopped by the user
  missing-executable.yaml  Dashboard's executable does not exist: the check fails (executable)
  wrong-step.yaml          Engine's step_ms is 20, its executable says 10: the check fails (step-mismatch)
  not-joined.yaml          a required participant that never joins (sleep): the run fails (not-joined)
  variants.yaml            the same as simulation.yaml, with the variants small and big: a run must choose one
  broken.yaml              not YAML: the file cannot be read
  example.yaml             the same as forever.yaml, with the ecu_main example's dashboard file
                           (example.dashboard.yaml, from examples/ecu_main/simulation.dashboard.yaml) and its
                           panel (panels/rpm-bar.js)
  dual_bus_can.yaml        unmodified standard SIL Kit dual-bus participant (when built next to launcher)
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

EXAMPLE = Path(__file__).resolve().parents[3] / "examples" / "ecu_main"  # in the repository
ENGINE = "engine/vehicle_sil_engine_ecu"
DASHBOARD = "dashboard/vehicle_sil_dashboard_ecu"
DUAL_BUS_PEER = "tests/launch/standard_silkit_dual_bus_peer" + (".exe" if os.name == "nt" else "")


def dual_bus_peer_executable(examples: Path | None) -> Path | None:
    """Path to the standalone standard SIL Kit dual-bus peer test binary next to the launcher build."""
    if not examples:
        return None
    candidate = examples.resolve().parent.parent / DUAL_BUS_PEER
    return candidate if candidate.is_file() else None


def examples_dir(launcher: str | None = None) -> Path | None:
    """The ecu_main example's build directory: VEHICLE_SIL_GUI_EXAMPLES, or the one next to the launcher."""
    explicit = os.environ.get("VEHICLE_SIL_GUI_EXAMPLES")
    if explicit:
        return Path(explicit)
    launcher = launcher or os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
    if not launcher:
        return None
    return Path(launcher).resolve().parent.parent.parent / "examples" / "ecu_main"


def executables(examples: Path) -> tuple[Path, Path]:
    suffix = ".exe" if os.name == "nt" else ""
    return examples / (ENGINE + suffix), examples / (DASHBOARD + suffix)


def usable(examples: Path | None) -> bool:
    return examples is not None and all(p.is_file() for p in executables(examples))


def _participants(engine: str, dashboard: str, engine_step: int = 10) -> str:
    return (f"participants:\n"
            f"  - name: Engine\n    command: ['{engine}']\n    step_ms: {engine_step}\n"
            f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n")


NETWORKS = "networks:\n  - name: J1939_CAN\n    kind: can\n"


def write(directory: Path, examples: Path) -> list[Path]:
    engine, dashboard = (p.as_posix() for p in executables(examples))
    head = "vehicle_sil_simulation: 3\n"
    files = {
        "simulation.yaml": head + NETWORKS
                           + _participants(engine, dashboard),
        "variants.yaml": head + NETWORKS + _participants(engine, dashboard)
                         + "variants:\n  small: {}\n  big: {}\n",
        "forever.yaml": head + NETWORKS + _participants(engine, dashboard),
        "missing-executable.yaml": head + NETWORKS
                                   + _participants(engine, dashboard + "-missing"),
        "wrong-step.yaml": head + NETWORKS
                           + _participants(engine, dashboard, engine_step=20),
        "not-joined.yaml": head
                           + NETWORKS + _participants(engine, dashboard)
                           + "  - name: Logger\n    command: [sleep, '100']\n    describe: false\n",
        "broken.yaml": "vehicle_sil_simulation: 3\nparticipants: [\n",
        "example.yaml": head + NETWORKS + _participants(engine, dashboard),
        "example.dashboard.yaml": (EXAMPLE / "simulation.dashboard.yaml").read_text(encoding="utf-8"),
        "panels/rpm-bar.js": (EXAMPLE / "panels" / "rpm-bar.js").read_text(encoding="utf-8"),
        "scenarios/throttle_step.yaml": (EXAMPLE / "scenarios" / "throttle_step.yaml").read_text(encoding="utf-8"),
        "scenarios/engine_disconnect.yaml": (EXAMPLE / "scenarios" / "engine_disconnect.yaml").read_text(encoding="utf-8"),
        # The second step fails with the real ECUs (the speed stays far below)
        "scenarios/fails.yaml": "vehicle_sil_scenario: 1\nname: speed too high\nsteps:\n  - at_ms: 0\n"
                                "    set: { Engine.engine.throttle: 50 }\n  - after_ms: 50\n"
                                "    expect: { Engine.engine.speed: { ge: 5000 } }\n"
                                "  - expect: { Engine.engine.speed: 0 }\n",
    }
    dual_bus_peer = dual_bus_peer_executable(examples)
    if dual_bus_peer is not None:
        files["dual_bus_can.yaml"] = (
            head
            + "time_step_ms: 10\n"
            + "networks:\n  - name: CAN_A\n    kind: can\n  - name: CAN_B\n    kind: can\n"
            + "participants:\n"
            + "  - name: DualBusPeer\n"
            + "    describe: false\n"
            + f"    command: ['{dual_bus_peer.as_posix()}', '--name', '{{name}}', '--registry-uri', '{{registry_uri}}',"
            + " '--step-ms', '10', '--bus-a', 'CAN_A', '--bus-b', 'CAN_B', '--can-id', '0x200',"
            + " '--period-a-ms', '50', '--period-b-init-ms', '50', '--period-b-changed-ms', '20',"
            + " '--change-at-ms', '150', '--stop-id', '0x201', '--stop-after-ms', '100']\n"
        )
    directory.mkdir(parents=True, exist_ok=True)
    written = []
    for name, text in files.items():
        path = directory / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")
        written.append(path)
    return written


def main(argv: list[str]) -> int:
    if len(argv) not in (1, 2):
        print(__doc__, file=sys.stderr)
        return 2
    examples = Path(argv[1]) if len(argv) == 2 else examples_dir()
    if not usable(examples):
        print(f"real_configs.py: no ecu_main example executables in {examples}: build the example, or set "
              "VEHICLE_SIL_GUI_EXAMPLES to build/<preset>/examples/ecu_main", file=sys.stderr)
        return 1
    for path in write(Path(argv[0]), examples):
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
