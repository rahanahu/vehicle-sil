"""The check of an unsaved text (POST api/check with text) against the real launcher: it starts no process, and the
check of the saved file that saves the descriptions before it (and POST api/describe) starts each executable once.
Saving a text (POST api/config): the launcher's check --compare-commands decides what is saved by default.

The participants are a small Python program that says who it is to --describe and marks each start in a file, so
only the launcher is needed (no example ECU). Runs only when VEHICLE_SIL_GUI_LAUNCHER names a real vehicle_sil_launch
(scripts/verify-gui.py --launcher <path>); otherwise skipped, with the reason.
"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

import pytest
from conftest import Client, gui_server, run_async

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
REASON = ("no real launcher: set VEHICLE_SIL_GUI_LAUNCHER to build/<preset>/tools/launch/vehicle_sil_launch "
          "(scripts/verify-gui.py --launcher <path>)" if not LAUNCHER or not Path(LAUNCHER).is_file() else None)
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")

ECU = '''import json, sys
with open(sys.argv[1], "a", encoding="utf-8") as f:
    f.write("started\\n")
if "--describe" in sys.argv:
    print(json.dumps({"vehicle_sil_ecu": 1, "name": sys.argv[2], "step_ns": 1000000, "features": ["map-network"],
                      "networks": [{"name": "CAN1", "kind": "can", "use": "raw", "nodes": []}]}))
'''


def participant(name: str, ecu: Path, mark: Path) -> str:
    return (f"  - name: {name}\n    command: [{sys.executable.replace(chr(92), '/')!r}, "
            f"{ecu.as_posix()!r}, {mark.as_posix()!r}, {name}]\n")


def test_a_text_check_starts_nothing(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    ecu, mark = tmp_path / "ecu.py", tmp_path / "started.txt"
    ecu.write_text(ECU, encoding="utf-8")
    saved = ("vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n"
             + participant("Engine", ecu, mark) + participant("Dashboard", ecu, mark))
    (root / "sim.yaml").write_text(saved, encoding="utf-8")

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    def statuses(reply: dict) -> dict[str, str]:
        return {p["name"]: p["status"] for p in reply["check"]["participants"]}

    async def talk(c: Client) -> None:
        # No descriptions yet: the saved file is checked first (each executable describes itself once)
        status, reply = await c.post("api/check", {"file": "sim.yaml", "text": saved})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert statuses(reply) == {"Engine": "described", "Dashboard": "described"}
        assert starts() == 2
        # An edited text with a participant that the saved file lacks: nothing starts, and that one is not described
        edited = (saved + participant("Gateway", ecu, mark)).replace("\n", "\r\n")
        status, reply = await c.post("api/check", {"file": "sim.yaml", "text": edited})
        assert status == 200, reply
        assert statuses(reply) == {"Engine": "described", "Dashboard": "described", "Gateway": "not_described"}
        assert "not-described" in {f["code"] for f in reply["check"]["findings"]}
        assert starts() == 2
        # Describing again starts each executable of the saved file once more
        status, reply = await c.post("api/describe", {"file": "sim.yaml"})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert starts() == 4
        status, reply = await c.post("api/check", {"file": "sim.yaml", "text": saved})
        assert status == 200 and statuses(reply) == {"Engine": "described", "Dashboard": "described"}, reply
        assert starts() == 4

    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER)) as gui:
        run_async(talk, gui)


def test_saving_keeps_the_commands_by_default(tmp_path: Path) -> None:
    """An edit of the networks and their mapping is saved by default; an edit of a command is refused, and saved
    with --allow-command-changes. After a save, the check of the text describes the saved file again and passes."""
    root = tmp_path / "root"
    root.mkdir()
    ecu, mark = tmp_path / "ecu.py", tmp_path / "started.txt"
    ecu.write_text(ECU, encoding="utf-8")
    saved = ("vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n"
             + participant("Engine", ecu, mark) + participant("Dashboard", ecu, mark))
    (root / "sim.yaml").write_text(saved, encoding="utf-8")
    # The networks and their mapping only: the simulation calls the bus BodyCAN, the executables still CAN1
    mapped = saved.replace("  - name: CAN1\n", "  - name: BodyCAN\n").replace(
        "Engine]\n", "Engine]\n    network_names: {BodyCAN: CAN1}\n").replace(
        "Dashboard]\n", "Dashboard]\n    network_names: {BodyCAN: CAN1}\n")
    assert mapped.count("network_names") == 2
    # A command that changes: the executable gets another argument
    commanded = mapped.replace("Engine]\n", "Engine, --verbose]\n")
    stamp = hashlib.sha256(saved.encode()).hexdigest()

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    async def by_default(c: Client) -> None:
        status, reply = await c.post("api/config", {"file": "sim.yaml", "text": mapped, "stamp": stamp})
        assert status == 200, reply
        assert (root / "sim.yaml").read_text(encoding="utf-8") == mapped
        assert starts() == 0  # the save started nothing
        status, reply = await c.post("api/check", {"file": "sim.yaml", "text": mapped})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert starts() == 2  # the saved file was described first
        status, reply = await c.post("api/config", {"file": "sim.yaml", "text": commanded,
                                                    "stamp": reply_stamp(mapped)})
        assert status == 403 and reply["error"]["code"] == "commands-changed", reply
        assert reply["error"]["detail"]["commands"] == "changed"
        assert "participant 'Engine': command differs" in reply["error"]["message"]
        assert (root / "sim.yaml").read_text(encoding="utf-8") == mapped and starts() == 2

    async def allowed(c: Client) -> None:
        status, reply = await c.post("api/config", {"file": "sim.yaml", "text": commanded,
                                                    "stamp": reply_stamp(mapped)})
        assert status == 200 and reply["stamp"] == reply_stamp(commanded), reply
        status, reply = await c.post("api/check", {"file": "sim.yaml", "text": commanded})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert starts() == 4  # the new command described itself

    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER)) as gui:
        run_async(by_default, gui)
    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER), args=("--allow-command-changes",)) as gui:
        run_async(allowed, gui)


def reply_stamp(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def test_saved_check_reuses_descriptions_and_falls_back_when_executable_changes(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    ecu, mark = tmp_path / "ecu.py", tmp_path / "started.txt"
    ecu.write_text(ECU, encoding="utf-8")
    if sys.platform == "win32":
        ecu_exe = tmp_path / "ecu.cmd"
        exe_body = f'@echo off\r\n"{sys.executable}" "{ecu}" %*\r\n'
        rebuild_suffix = "\r\nrem rebuilt\r\n"
    else:
        ecu_exe = tmp_path / "ecu.sh"
        exe_body = f"#!/bin/sh\nexec {sys.executable!r} {ecu.as_posix()!r} \"$@\"\n"
        rebuild_suffix = "\n# rebuilt\n"
    ecu_exe.write_text(exe_body, encoding="utf-8")
    ecu_exe.chmod(0o755)
    saved = (
        "vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN1\n    kind: can\nparticipants:\n"
        f"  - name: Engine\n    command: [{ecu_exe.as_posix()!r}, {mark.as_posix()!r}, Engine]\n"
        f"  - name: Dashboard\n    command: [{ecu_exe.as_posix()!r}, {mark.as_posix()!r}, Dashboard]\n"
    )
    (root / "sim.yaml").write_text(saved, encoding="utf-8")

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    async def talk(c: Client) -> None:
        status, reply = await c.post("api/check", {"file": "sim.yaml"})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert starts() == 2

        # Second check on the unchanged saved file + YAML skips --describe.
        status, reply = await c.post("api/check", {"file": "sim.yaml"})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert starts() == 2

        # Modifying the ECU executable (different size/mtime) without touching sim.yaml triggers fallback.
        ecu_exe.write_text(exe_body + rebuild_suffix, encoding="utf-8")
        ecu_exe.chmod(0o755)
        status, reply = await c.post("api/check", {"file": "sim.yaml"})
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert {p["status"] for p in reply["check"]["participants"]} == {"described"}
        assert starts() == 4

        # Next check reuses the refreshed descriptions.
        status, reply = await c.post("api/check", {"file": "sim.yaml"})
        assert status == 200 and starts() == 4, reply

    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER)) as gui:
        run_async(talk, gui)


def test_saving_variants_config_against_real_launcher(tmp_path: Path) -> None:
    """POST api/config on a multi-variant simulation config validates every variant against the real launcher:
    non-command edits save with --allow-command-changes OFF, command/variant diffs return 403, broken YAML/structure
    is never saved, and new multi-variant files work with --allow-command-changes ON."""
    root = tmp_path / "root"
    root.mkdir()
    ecu, mark = tmp_path / "ecu.py", tmp_path / "started.txt"
    ecu.write_text(ECU, encoding="utf-8")

    def make_variants_yaml(
        *,
        network: str = "CAN1",
        engine_net_map: str = "",
        dashboard_net_map: str = "",
        extra_big_arg: str = "",
        extra_variant: str = "",
        include_big: bool = True,
        big_body: str | None = None,
    ) -> str:
        lines = [
            "vehicle_sil_simulation: 3",
            "networks:",
            f"  - name: {network}",
            "    kind: can",
            "participants:",
            "  - name: Engine",
            f"    command: [{sys.executable.replace(chr(92), '/')!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Engine]",
        ]
        if engine_net_map:
            lines.append(f"    network_names: {{{engine_net_map}}}")
        lines += [
            "  - name: Dashboard",
            f"    command: [{sys.executable.replace(chr(92), '/')!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Dashboard]",
        ]
        if dashboard_net_map:
            lines.append(f"    network_names: {{{dashboard_net_map}}}")
        lines += [
            "variants:",
            "  small: {}",
        ]
        if include_big:
            if big_body is not None:
                lines.append(f"  big: {big_body}")
            elif extra_big_arg:
                lines += [
                    "  big:",
                    "    participants:",
                    "      Engine:",
                    f"        command: [{sys.executable.replace(chr(92), '/')!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Engine, {extra_big_arg}]",
                ]
            else:
                lines.append("  big: {}")
        if extra_variant:
            lines.append(extra_variant)
        return "\n".join(lines) + "\n"

    saved = make_variants_yaml()
    (root / "variants.yaml").write_text(saved, encoding="utf-8")

    # Non-command edit: rename network + network_names mapping (commands stay identical in all variants).
    non_cmd_edit = make_variants_yaml(
        network="BodyCAN",
        engine_net_map="BodyCAN: CAN1",
        dashboard_net_map="BodyCAN: CAN1",
    )
    # Command change ONLY in the 2nd variant ("big").
    cmd_in_second_variant = make_variants_yaml(
        network="BodyCAN",
        engine_net_map="BodyCAN: CAN1",
        dashboard_net_map="BodyCAN: CAN1",
        extra_big_arg="--big-flag",
    )
    # Adding a new variant ("extra").
    added_variant = make_variants_yaml(
        network="BodyCAN",
        engine_net_map="BodyCAN: CAN1",
        dashboard_net_map="BodyCAN: CAN1",
        extra_variant="  extra: {}",
    )
    # Removing a variant ("big").
    removed_variant = make_variants_yaml(
        network="BodyCAN",
        engine_net_map="BodyCAN: CAN1",
        dashboard_net_map="BodyCAN: CAN1",
        include_big=False,
    )
    # Broken YAML syntax in a variant.
    broken_yaml = non_cmd_edit + "  broken: [unterminated\n"
    # Broken variant structure: non-mapping variant value.
    broken_variant_scalar = make_variants_yaml(
        network="BodyCAN",
        engine_net_map="BodyCAN: CAN1",
        dashboard_net_map="BodyCAN: CAN1",
        big_body="123",
    )
    # Broken variant structure: invalid participant override inside variant.
    broken_variant_override = (
        make_variants_yaml(
            network="BodyCAN",
            engine_net_map="BodyCAN: CAN1",
            dashboard_net_map="BodyCAN: CAN1",
            include_big=False,
        )
        + "  big:\n    participants:\n      Engine: 123\n"
    )

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    async def by_default(c: Client) -> None:
        # Warm saved descriptions for both variants before saving so we can confirm save invalidates both.
        for variant in ("small", "big"):
            status, reply = await c.post("api/check", {"file": "variants.yaml", "text": saved, "variant": variant})
            assert status == 200 and reply["check"]["result"] == "passed", (variant, reply)
        assert starts() == 4

        # 1) Non-command edit saves cleanly with --allow-command-changes OFF (no ECU processes started during save).
        status, reply = await c.post("api/config", {
            "file": "variants.yaml", "text": non_cmd_edit, "stamp": reply_stamp(saved),
        })
        assert status == 200 and reply == {"file": "variants.yaml", "stamp": reply_stamp(non_cmd_edit)}, reply
        assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit
        assert starts() == 4

        # Both variant description caches were invalidated by the save, so text checks re-describe each variant.
        for variant in ("small", "big"):
            status, reply = await c.post("api/check", {
                "file": "variants.yaml", "text": non_cmd_edit, "variant": variant,
            })
            assert status == 200 and reply["check"]["result"] == "passed", (variant, reply)
        assert starts() == 8

        cur_stamp = reply_stamp(non_cmd_edit)

        # 2) Changing command ONLY in 2nd variant -> 403 commands-changed.
        status, reply = await c.post("api/config", {
            "file": "variants.yaml", "text": cmd_in_second_variant, "stamp": cur_stamp,
        })
        assert status == 403 and reply["error"]["code"] == "commands-changed", reply
        assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

        # 3) Adding a variant -> 403 commands-changed.
        status, reply = await c.post("api/config", {
            "file": "variants.yaml", "text": added_variant, "stamp": cur_stamp,
        })
        assert status == 403 and reply["error"]["code"] == "commands-changed", reply
        assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

        # 4) Removing a variant -> 403 commands-changed.
        status, reply = await c.post("api/config", {
            "file": "variants.yaml", "text": removed_variant, "stamp": cur_stamp,
        })
        assert status == 403 and reply["error"]["code"] == "commands-changed", reply
        assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

        # 5) Broken YAML syntax in a variant -> 422 config-unreadable.
        status, reply = await c.post("api/config", {
            "file": "variants.yaml", "text": broken_yaml, "stamp": cur_stamp,
        })
        assert status == 422 and reply["error"]["code"] == "config-unreadable", reply
        assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

        # 6) Broken variant structures -> 403 commands-changed or 422 config-unreadable, never saved.
        for bad_text in (broken_variant_scalar, broken_variant_override):
            status, reply = await c.post("api/config", {
                "file": "variants.yaml", "text": bad_text, "stamp": cur_stamp,
            })
            assert (status, reply["error"]["code"]) in (
                (403, "commands-changed"),
                (422, "config-unreadable"),
            ), reply
            assert (root / "variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

    async def allowed(c: Client) -> None:
        # 7) New file (stamp=None) with variants: succeeds with --allow-command-changes ON.
        status, reply = await c.post("api/config", {
            "file": "new-variants.yaml", "text": non_cmd_edit, "stamp": None,
        })
        assert status == 200 and reply == {"file": "new-variants.yaml", "stamp": reply_stamp(non_cmd_edit)}, reply
        assert (root / "new-variants.yaml").read_text(encoding="utf-8") == non_cmd_edit

        # Broken YAML new file with variants: refused with 422 and not created.
        status, reply = await c.post("api/config", {
            "file": "bad-variants.yaml", "text": broken_yaml, "stamp": None,
        })
        assert status == 422 and reply["error"]["code"] == "config-unreadable", reply
        assert not (root / "bad-variants.yaml").exists()

    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER)) as gui:
        run_async(by_default, gui)
    with gui_server(tmp_path, root=root, launcher=Path(LAUNCHER), args=("--allow-command-changes",)) as gui:
        run_async(allowed, gui)
