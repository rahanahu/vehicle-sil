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
from conftest import Client, run_stub_gui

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

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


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

    run_stub_gui(by_default, tmp_path, root=root, launcher=Path(LAUNCHER))
    run_stub_gui(allowed, tmp_path, root=root, launcher=Path(LAUNCHER), command_changes_allowed=True)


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

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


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

    run_stub_gui(by_default, tmp_path, root=root, launcher=Path(LAUNCHER))
    run_stub_gui(allowed, tmp_path, root=root, launcher=Path(LAUNCHER), command_changes_allowed=True)


def test_peer_reference_save_variants_external_peer_edit_and_root_boundary_against_real_launcher(
    tmp_path: Path,
) -> None:
    """Real-launcher E2E verification of peer-referenced vehicle configs:
    1) Non-command edit saves with --allow-command-changes OFF without running --describe or touching peer.yaml.
    2) Command change only in an unselected variant is refused (403 commands-changed).
    3) Same command string switched across base directories (direct <-> peer, peer A <-> peer B) is refused (403).
    4) External edit of ONLY peer.yaml (even same size + restored mtime_ns) blocks save (409 config-changed)
       and invalidates cached descriptions; reload + legitimate save succeeds while peer.yaml stays untouched.
    5) Peer paths escaping --root (via .., absolute path, or symlink) are refused (400 outside-root)."""
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    peer_a_dir = root / "peers" / "engine_a"
    peer_b_dir = root / "peers" / "engine_b"
    veh_dir = root / "vehicles"
    for d in (peer_a_dir, peer_b_dir, veh_dir, outside):
        d.mkdir(parents=True)

    ecu, mark = tmp_path / "ecu.py", tmp_path / "started.txt"
    ecu.write_text(ECU, encoding="utf-8")

    # Place identically named launcher wrappers in peer_a_dir, peer_b_dir, and veh_dir so `command: [./run_ecu]`
    # is literally the same command string while resolving to different base directories!
    if sys.platform == "win32":
        wrapper_name = "run_ecu.cmd"
        # Batch files are rejected by launcher; use python directly with a relative script arg instead.
        script_a = peer_a_dir / "ecu_local.py"
        script_b = peer_b_dir / "ecu_local.py"
        script_v = veh_dir / "ecu_local.py"
        for sc in (script_a, script_b, script_v):
            sc.write_text(ECU, encoding="utf-8")
        py_exe = sys.executable.replace("\\", "/")
        same_cmd = f"[{py_exe!r}, 'ecu_local.py', {mark.as_posix()!r}, Engine]"
        same_cmd_v2 = f"[{py_exe!r}, 'ecu_local.py', {mark.as_posix()!r}, MotorX]"
        dash_cmd = f"[{py_exe!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Dashboard]"
        dash_cmd_big = f"[{py_exe!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Dashboard, --big]"
    else:
        py_exe = sys.executable
        for d in (peer_a_dir, peer_b_dir, veh_dir):
            w = d / "run_ecu"
            w.write_text(f"#!/bin/sh\nexec {py_exe!r} {ecu.as_posix()!r} \"$@\"\n", encoding="utf-8")
            w.chmod(0o755)
        same_cmd = f"[./run_ecu, {mark.as_posix()!r}, Engine]"
        same_cmd_v2 = f"[./run_ecu, {mark.as_posix()!r}, MotorX]"
        dash_cmd = f"[{py_exe!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Dashboard]"
        dash_cmd_big = f"[{py_exe!r}, {ecu.as_posix()!r}, {mark.as_posix()!r}, Dashboard, --big]"
        wrapper_name = "run_ecu"
    _ = wrapper_name

    peer_a_v1 = f"vehicle_sil_peer: 1\nname: Engine\ncommand: {same_cmd}\n"
    peer_a_v2 = f"vehicle_sil_peer: 1\nname: MotorX\ncommand: {same_cmd_v2}\n"
    assert len(peer_a_v1.encode("utf-8")) == len(peer_a_v2.encode("utf-8"))
    peer_a_file = peer_a_dir / "peer.yaml"
    peer_b_file = peer_b_dir / "peer.yaml"
    outside_peer_file = outside / "peer.yaml"
    peer_a_file.write_text(peer_a_v1, encoding="utf-8")
    peer_b_file.write_text(peer_a_v1, encoding="utf-8")
    outside_peer_file.write_text(peer_a_v1, encoding="utf-8")

    def make_sim(
        *,
        network: str = "CAN1",
        engine_entry: str = "  - peer: ../peers/engine_a/peer.yaml",
        engine_map: str = "",
        dash_map: str = "",
        big_dash_cmd: str | None = None,
    ) -> str:
        lines = [
            "vehicle_sil_simulation: 3",
            "networks:",
            f"  - name: {network}",
            "    kind: can",
            "participants:",
            engine_entry,
        ]
        if engine_map:
            lines.append(f"    network_names: {{{engine_map}}}")
        lines += [
            "  - name: Dashboard",
            f"    command: {dash_cmd}",
        ]
        if dash_map:
            lines.append(f"    network_names: {{{dash_map}}}")
        lines += [
            "variants:",
            "  small: {}",
        ]
        if big_dash_cmd is not None:
            lines += [
                "  big:",
                "    participants:",
                "      Dashboard:",
                f"        command: {big_dash_cmd}",
            ]
        else:
            lines.append("  big: {}")
        return "\n".join(lines) + "\n"

    sim_file = veh_dir / "sim.yaml"
    saved_v1 = make_sim()
    sim_file.write_text(saved_v1, encoding="utf-8")

    non_cmd_edit = make_sim(network="BodyCAN", engine_map="BodyCAN: CAN1", dash_map="BodyCAN: CAN1")
    unselected_variant_cmd_edit = make_sim(
        network="BodyCAN", engine_map="BodyCAN: CAN1", dash_map="BodyCAN: CAN1", big_dash_cmd=dash_cmd_big,
    )
    switch_to_peer_b = make_sim(
        network="BodyCAN",
        engine_entry="  - peer: ../peers/engine_b/peer.yaml",
        engine_map="BodyCAN: CAN1",
        dash_map="BodyCAN: CAN1",
    )
    switch_to_direct = make_sim(
        network="BodyCAN",
        engine_entry=f"  - name: Engine\n    command: {same_cmd}",
        engine_map="BodyCAN: CAN1",
        dash_map="BodyCAN: CAN1",
    )
    escape_rel = make_sim(engine_entry="  - peer: ../../outside/peer.yaml")
    escape_abs = make_sim(engine_entry=f"  - peer: {outside_peer_file.as_posix()!r}")

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    async def by_default(c: Client) -> None:
        # 1) Read config -> stamp is combined inputs_sha256 (differs from raw file SHA-256).
        st, got = await c.get("api/config?file=vehicles/sim.yaml")
        assert st == 200, got
        stamp_v1 = got["stamp"]
        assert stamp_v1 != reply_stamp(saved_v1)

        # Warm descriptions for variant "small".
        st, chk = await c.post("api/check", {"file": "vehicles/sim.yaml", "variant": "small"})
        assert st == 200 and chk["check"]["result"] == "passed", chk
        assert starts() == 2

        # Repeated check reuses descriptions (still 2 starts).
        st, chk2 = await c.post("api/check", {"file": "vehicles/sim.yaml", "variant": "small"})
        assert st == 200 and chk2["check"]["result"] == "passed" and starts() == 2, chk2

        # 2) Non-command edit saves cleanly with ZERO extra ECU starts and untouched peer.yaml.
        st, saved_reply = await c.post("api/config", {
            "file": "vehicles/sim.yaml", "text": non_cmd_edit, "stamp": stamp_v1,
        })
        assert st == 200, saved_reply
        stamp_after_save = saved_reply["stamp"]
        assert stamp_after_save != reply_stamp(non_cmd_edit)
        assert sim_file.read_text(encoding="utf-8") == non_cmd_edit
        assert peer_a_file.read_text(encoding="utf-8") == peer_a_v1
        assert starts() == 2

        # 3) Command change ONLY in unselected variant ("big") -> 403 commands-changed, 0 extra starts.
        st, err = await c.post("api/config", {
            "file": "vehicles/sim.yaml", "text": unselected_variant_cmd_edit, "stamp": stamp_after_save,
        })
        assert st == 403 and err["error"]["code"] == "commands-changed", err
        assert sim_file.read_text(encoding="utf-8") == non_cmd_edit and starts() == 2

        # 4) Same command string switched to another base dir (peer_a -> peer_b, peer -> direct) -> 403.
        for switched in (switch_to_peer_b, switch_to_direct):
            st, err = await c.post("api/config", {
                "file": "vehicles/sim.yaml", "text": switched, "stamp": stamp_after_save,
            })
            assert st == 403 and err["error"]["code"] == "commands-changed", err
            assert sim_file.read_text(encoding="utf-8") == non_cmd_edit and starts() == 2

        # Warm descriptions after save so we can verify external peer edit invalidates them too.
        st, chk3 = await c.post("api/check", {"file": "vehicles/sim.yaml", "variant": "small"})
        assert st == 200 and chk3["check"]["result"] == "passed" and starts() == 4, chk3

        # 5) External edit of ONLY peer.yaml (same size + restored mtime_ns; sim.yaml untouched!).
        st_peer = peer_a_file.stat()
        peer_a_file.write_text(peer_a_v2, encoding="utf-8")
        os.utime(peer_a_file, ns=(st_peer.st_atime_ns, st_peer.st_mtime_ns))
        assert (peer_a_file.stat().st_mtime_ns, peer_a_file.stat().st_size) == (st_peer.st_mtime_ns, st_peer.st_size)

        # Save with pre-edit stamp MUST be refused with 409 config-changed (NOT silently saved!),
        # even when submitted text has a syntax error (409 takes precedence over 422).
        next_edit = non_cmd_edit + "# after peer changed\n"
        for candidate_text in (next_edit, non_cmd_edit + "  broken: [unterminated\n"):
            st, err = await c.post("api/config", {
                "file": "vehicles/sim.yaml", "text": candidate_text, "stamp": stamp_after_save,
            })
            assert st == 409 and err["error"]["code"] == "config-changed", err
        assert sim_file.read_text(encoding="utf-8") == non_cmd_edit
        assert peer_a_file.read_text(encoding="utf-8") == peer_a_v2

        # Check must invalidate cached descriptions and see the renamed participant MotorX!
        st, chk4 = await c.post("api/check", {"file": "vehicles/sim.yaml", "variant": "small"})
        assert st == 200 and chk4["check"]["result"] == "passed", chk4
        assert [p["name"] for p in chk4["check"]["participants"]] == ["MotorX", "Dashboard"]
        assert starts() == 6

        # Reload via GET api/config -> legitimate save now succeeds, and peer.yaml stays byte-identical!
        st, reloaded = await c.get("api/config?file=vehicles/sim.yaml")
        assert st == 200 and reloaded["stamp"] != stamp_after_save, reloaded
        st, saved_ok = await c.post("api/config", {
            "file": "vehicles/sim.yaml", "text": next_edit, "stamp": reloaded["stamp"],
        })
        assert st == 200, saved_ok
        assert sim_file.read_text(encoding="utf-8") == next_edit
        assert peer_a_file.read_text(encoding="utf-8") == peer_a_v2
        assert starts() == 6

    async def allow_changes_root_guard(c: Client) -> None:
        st, got = await c.get("api/config?file=vehicles/sim.yaml")
        assert st == 200, got
        cur_stamp = got["stamp"]
        escape_texts = [escape_rel, escape_abs]
        if sys.platform != "win32":
            sym = root / "peers" / "escape_link.yaml"
            sym.symlink_to(outside_peer_file)
            escape_texts.append(make_sim(engine_entry="  - peer: ../peers/escape_link.yaml"))
        before_text = sim_file.read_text(encoding="utf-8")
        for bad_text in escape_texts:
            st, err = await c.post("api/config", {
                "file": "vehicles/sim.yaml", "text": bad_text, "stamp": cur_stamp,
            })
            assert st == 400 and err["error"]["code"] == "outside-root", err
            st, err = await c.post("api/check", {
                "file": "vehicles/sim.yaml", "variant": "small", "text": bad_text,
            })
            assert st == 400 and err["error"]["code"] == "outside-root", err
        assert sim_file.read_text(encoding="utf-8") == before_text

    run_stub_gui(by_default, tmp_path, root=root, launcher=Path(LAUNCHER))
    run_stub_gui(allow_changes_root_guard, tmp_path, root=root, launcher=Path(LAUNCHER),
                 command_changes_allowed=True)


def test_peer_reference_pre_describe_root_boundary_recovery_and_symlink_against_real_launcher(
    tmp_path: Path,
) -> None:
    """Real-launcher E2E regressions for B1 (zero executable execution & all endpoints refuse outside-root),
    B3 (describe refusal recovery after fixing peer.yaml), and B4-rev (symlinked vehicle YAML save)."""
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    (root / "peers" / "engine").mkdir(parents=True)
    (root / "sub").mkdir(parents=True)
    outside.mkdir()

    ecu = tmp_path / "ecu.py"
    ecu.write_text(ECU, encoding="utf-8")
    outside_mark = tmp_path / "outside_ran.txt"
    inside_mark = tmp_path / "inside_ran.txt"
    py_exe = sys.executable.replace("\\", "/")

    # Outside-root peer whose executable writes a marker file if EVER executed.
    outside_peer = outside / "peer.yaml"
    outside_peer.write_text(
        "vehicle_sil_peer: 1\n"
        "name: OutsideEng\n"
        f"command: [{py_exe!r}, {ecu.as_posix()!r}, {outside_mark.as_posix()!r}, OutsideEng]\n",
        encoding="utf-8",
    )
    escape_sim = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: ../outside/peer.yaml\n"
    )
    (root / "escape.yaml").write_text(escape_sim, encoding="utf-8")

    # Inside-root peer for symlink save and B3 recovery tests.
    inside_peer = root / "peers" / "engine" / "peer.yaml"
    inside_peer.write_text(
        "vehicle_sil_peer: 1\n"
        "name: Engine\n"
        f"command: [{py_exe!r}, {ecu.as_posix()!r}, {inside_mark.as_posix()!r}, Engine]\n",
        encoding="utf-8",
    )
    valid_sim = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - peer: peers/engine/peer.yaml\n"
    )

    # B3 recovery config: starts as a symlink pointing outside root, then fixed in place to point inside root.
    if sys.platform != "win32":
        recover_peer_link = root / "peers" / "recover_peer.yaml"
        recover_peer_link.symlink_to(outside_peer)
        recover_sim = (
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - { name: CAN1, kind: can }\n"
            "participants:\n  - peer: peers/recover_peer.yaml\n"
        )
        (root / "recover.yaml").write_text(recover_sim, encoding="utf-8")

        # B4-rev symlinked vehicle config: link.yaml -> sub/real.yaml
        real_veh = root / "sub" / "real.yaml"
        real_veh.write_text(valid_sim, encoding="utf-8")
        (root / "link.yaml").symlink_to(real_veh)

    async def talk(c: Client) -> None:
        # 1) B1: Every endpoint refuses outside-root peer with 400 outside-root AND ZERO execution of outside exe!
        st, err = await c.get("api/config?file=escape.yaml")
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        st, err = await c.post("api/check", {"file": "escape.yaml"})
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        st, err = await c.post("api/describe", {"file": "escape.yaml"})
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        st, err = await c.post("api/connections", {"file": "escape.yaml", "network": "CAN1"})
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        st, err = await c.post("api/prepare", {"file": "escape.yaml"})
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        st, err = await c.post("api/run", {"file": "escape.yaml"})
        assert st == 400 and err["error"]["code"] == "outside-root", err
        assert not outside_mark.exists()

        if sys.platform != "win32":
            # 2) B3: Text check fails while peer escapes root, then recovers immediately once peer is fixed!
            st, err = await c.post("api/check", {"file": "recover.yaml", "text": recover_sim})
            assert st == 400 and err["error"]["code"] == "outside-root", err
            assert not outside_mark.exists()

            # Replace escaping symlink with valid inside-root peer (recover.yaml is UNTOUCHED!).
            recover_peer_link.unlink()
            recover_peer_link.write_text(inside_peer.read_text(encoding="utf-8"), encoding="utf-8")
            st, ok = await c.post("api/check", {"file": "recover.yaml", "text": recover_sim})
            assert st == 200 and ok["check"]["result"] == "passed", ok
            assert ok["check"]["participants"][0]["status"] == "described"
            assert not outside_mark.exists()

            # 3) B4-rev: Saving unchanged text of symlinked vehicle YAML (link.yaml -> sub/real.yaml) succeeds!
            st, got_link = await c.get("api/config?file=link.yaml")
            assert st == 200, got_link
            st, saved_link = await c.post("api/config", {
                "file": "link.yaml", "text": got_link["text"], "stamp": got_link["stamp"],
            })
            assert st == 200 and saved_link["file"] == "link.yaml", saved_link

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


@pytest.mark.skipif(sys.platform == "win32", reason="requires POSIX symlinks and executable shell wrappers")
def test_peer_reference_same_target_set_symlink_retarget_and_connect_guard_against_real_launcher(
    tmp_path: Path,
) -> None:
    """Real-launcher E2E verification for:
    1) Left->A/peer.yaml, Left2->A/peer.yaml, Right->B/peer.yaml, Rear->rear.yaml (symlink->A/peer.yaml)
       with identical bytes in A/peer.yaml and B/peer.yaml: retargeting rear.yaml to B/peer.yaml invalidates
       caches/descriptions, refuses stale-stamp saves with 409 config-changed, reloads cleanly, and keeps
       shared unchanged references (Left/Left2) working.
    2) Connect-target validation against real launcher file-only/check metadata rejects peer-only edits
       (normal, same-size + restored mtime_ns, and rear.yaml symlink retarget) and accepts after re-listing."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.refusal import Refused

    root = tmp_path / "root"
    dir_a = root / "A"
    dir_b = root / "B"
    dir_a.mkdir(parents=True)
    dir_b.mkdir(parents=True)

    mark = tmp_path / "started.txt"
    ecu_script = tmp_path / "ecu_step.py"
    ecu_script.write_text(
        'import json, sys\n'
        'step_ns = int(sys.argv[1])\n'
        'mark_path = sys.argv[2]\n'
        'with open(mark_path, "a", encoding="utf-8") as f:\n'
        '    f.write("started\\n")\n'
        'if "--describe" in sys.argv:\n'
        '    name = sys.argv[sys.argv.index("--name") + 1]\n'
        '    print(json.dumps({"vehicle_sil_ecu": 1, "name": name, "step_ns": step_ns, "features": ["map-network"],\n'
        '                      "networks": [{"name": "CAN1", "kind": "can", "use": "raw", "nodes": []}]}))\n',
        encoding="utf-8",
    )
    py_exe = sys.executable
    for d, step_ns in ((dir_a, 5_000_000), (dir_b, 20_000_000)):
        wrapper = d / "ecu"
        wrapper.write_text(
            f"#!/bin/sh\nexec {py_exe!r} {ecu_script.as_posix()!r} {step_ns} {mark.as_posix()!r} \"$@\"\n",
            encoding="utf-8",
        )
        wrapper.chmod(0o755)

    identical_peer = "vehicle_sil_peer: 1\nname: Engine\ncommand: [./ecu]\n"
    peer_a = dir_a / "peer.yaml"
    peer_b = dir_b / "peer.yaml"
    peer_a.write_text(identical_peer, encoding="utf-8")
    peer_b.write_text(identical_peer, encoding="utf-8")
    rear_link = root / "rear.yaml"
    rear_link.symlink_to(peer_a)

    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n"
        "  - name: Left\n    peer: A/peer.yaml\n"
        "  - name: Left2\n    peer: A/peer.yaml\n"
        "  - name: Right\n    peer: B/peer.yaml\n"
        "  - name: Rear\n    peer: rear.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    def starts() -> int:
        return mark.read_text(encoding="utf-8").count("started\n") if mark.exists() else 0

    async def talk(c: Client) -> None:
        # 1) Initial GET & check: 3 peer_files (Left/Left2 deduplicated, rear.yaml preserved), Rear runs A's 5ms ecu.
        st, got_a = await c.get("api/config?file=sim.yaml")
        assert st == 200, got_a
        stamp_a = got_a["stamp"]

        st, chk1 = await c.post("api/check", {"file": "sim.yaml"})
        assert st == 200 and chk1["check"]["result"] == "passed", chk1
        assert [p["peer"] for p in chk1["check"]["peer_files"]] == ["A/peer.yaml", "B/peer.yaml", "rear.yaml"]
        by_name = {p["name"]: p for p in chk1["check"]["participants"]}
        assert by_name["Rear"]["reported"]["step_ns"] == 5_000_000
        assert starts() == 4

        # Cached check reuses descriptions (0 extra ECU starts).
        st, chk2 = await c.post("api/check", {"file": "sim.yaml"})
        assert st == 200 and chk2["check"]["result"] == "passed" and starts() == 4, chk2

        # Legitimate non-command edit with shared unchanged reference succeeds cleanly.
        edit1 = sim_text + "# shared unchanged\n"
        st, saved1 = await c.post("api/config", {"file": "sim.yaml", "text": edit1, "stamp": stamp_a})
        assert st == 200, saved1
        stamp_after_edit1 = saved1["stamp"]

        # Warm descriptions again after save.
        st, chk3 = await c.post("api/check", {"file": "sim.yaml"})
        assert st == 200 and chk3["check"]["result"] == "passed" and starts() == 8, chk3

        # 2) Retarget ONLY rear.yaml -> B/peer.yaml (identical bytes, sim.yaml untouched!).
        rear_link.unlink()
        rear_link.symlink_to(peer_b)

        # Stale stamp save MUST be refused with 409 config-changed.
        edit2 = edit1 + "# after retarget\n"
        st, err = await c.post("api/config", {"file": "sim.yaml", "text": edit2, "stamp": stamp_after_edit1})
        assert st == 409 and err["error"]["code"] == "config-changed", err
        assert sim_file.read_text(encoding="utf-8") == edit1

        # Check MUST invalidate cached descriptions and pick up B's 20ms ecu for Rear!
        st, chk4 = await c.post("api/check", {"file": "sim.yaml"})
        assert st == 200 and chk4["check"]["result"] == "passed", chk4
        by_name4 = {p["name"]: p for p in chk4["check"]["participants"]}
        assert by_name4["Rear"]["reported"]["step_ns"] == 20_000_000
        assert starts() == 12

        # Reload via GET api/config -> new stamp, legitimate save succeeds.
        st, got_b = await c.get("api/config?file=sim.yaml")
        assert st == 200 and got_b["stamp"] != stamp_after_edit1, got_b
        st, saved2 = await c.post("api/config", {"file": "sim.yaml", "text": edit2, "stamp": got_b["stamp"]})
        assert st == 200, saved2
        assert sim_file.read_text(encoding="utf-8") == edit2

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))

    # 3) Connect-target guard with the real launcher's connections + check --file-only version snapshot.
    async def check_connect_guard() -> None:
        from vehicle_sil_gui.contracts import ConnectionsRequest

        launcher = Launcher(Path(LAUNCHER))
        await launcher.probe()
        launcher.usable = True
        if launcher.stamp is None:
            lst = Path(LAUNCHER).stat()
            launcher._stamp = (lst.st_mtime_ns, lst.st_size)
        svc = ConfigService(root, launcher, command_changes_allowed=False)
        try:
            async def refresh_listed() -> None:
                await svc.connections(ConnectionsRequest(file="sim.yaml", network="CAN1"), "sim.yaml")
                entry = svc._targets[("sim.yaml", "CAN1")]
                assert len(entry) == 4 and entry[3] is not None and len(entry[3].peer_files) == 3
                # Keep the real ConfigVersion produced by _list_targets while supplying a deterministic target name.
                svc._targets[("sim.yaml", "CAN1")] = (entry[0], entry[1], ("vcan0",), entry[3])

            await refresh_listed()
            svc.validate_connect_targets("sim.yaml", {"CAN1": "vcan0"}, ["CAN1"])

            # Retarget rear.yaml back to A/peer.yaml (identical bytes, sim.yaml untouched) -> refused!
            rear_link.unlink()
            rear_link.symlink_to(peer_a)
            with pytest.raises(Refused) as exc:
                svc.validate_connect_targets("sim.yaml", {"CAN1": "vcan0"}, ["CAN1"])
            assert (exc.value.status, exc.value.code) == (400, "target-not-listed")

            # Re-list -> accepted!
            await refresh_listed()
            svc.validate_connect_targets("sim.yaml", {"CAN1": "vcan0"}, ["CAN1"])

            # Same-size + restored mtime_ns edit of ONLY peer_a -> refused!
            peer_alt = "vehicle_sil_peer: 1\nname: MotorX\ncommand: [./ecu]\n"
            assert len(peer_alt.encode("utf-8")) == len(identical_peer.encode("utf-8"))
            st_p = peer_a.stat()
            peer_a.write_text(peer_alt, encoding="utf-8")
            os.utime(peer_a, ns=(st_p.st_atime_ns, st_p.st_mtime_ns))
            with pytest.raises(Refused) as exc:
                svc.validate_connect_targets("sim.yaml", {"CAN1": "vcan0"}, ["CAN1"])
            assert (exc.value.status, exc.value.code) == (400, "target-not-listed")

            # Re-list -> accepted!
            await refresh_listed()
            svc.validate_connect_targets("sim.yaml", {"CAN1": "vcan0"}, ["CAN1"])
        finally:
            await svc.cleanup()

    asyncio.run(check_connect_guard())


@pytest.mark.skipif(sys.platform == "win32", reason="requires POSIX symlinks and executable shell wrappers")
def test_peer_identical_byte_retarget_toctou_during_describe_and_save_against_real_launcher(
    tmp_path: Path,
) -> None:
    """Real-launcher E2E regressions for BF-1 (identical-byte rear.yaml retarget A->B during --describe must NOT
    poison Descriptions/_inspections/_names/_networks under B) and BF-2 (identical-byte rear.yaml retarget A->B
    during save_config check must fail 409 config-changed without overwriting sim.yaml)."""
    import asyncio
    from vehicle_sil_gui.config_service import ConfigService
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.refusal import Refused

    root = tmp_path / "root"
    dir_a = root / "A"
    dir_b = root / "B"
    dir_a.mkdir(parents=True)
    dir_b.mkdir(parents=True)

    runs_log = tmp_path / "runs.txt"
    rear_link = root / "rear.yaml"
    peer_a = dir_a / "peer.yaml"
    peer_b = dir_b / "peer.yaml"

    # A/ecu passes (CAN1) AND atomically retargets rear.yaml -> B/peer.yaml during --describe!
    # B/ecu fails (CAN_MISMATCH).
    ecu_a_script = tmp_path / "ecu_a.py"
    ecu_a_script.write_text(
        "import json, os, sys\n"
        f"with open({runs_log.as_posix()!r}, 'a', encoding='utf-8') as f: f.write('A_ECU\\n')\n"
        f"tmp_link = {str(root / '.rear.tmp')!r}\n"
        f"if os.path.lexists(tmp_link): os.unlink(tmp_link)\n"
        f"os.symlink({str(peer_b)!r}, tmp_link)\n"
        f"os.replace(tmp_link, {str(rear_link)!r})\n"
        "if '--describe' in sys.argv:\n"
        "    name = sys.argv[sys.argv.index('--name') + 1]\n"
        "    print(json.dumps({'vehicle_sil_ecu': 1, 'name': name, 'step_ns': 1000000, 'features': ['map-network'],\n"
        "                      'networks': [{'name': 'CAN1', 'kind': 'can', 'use': 'raw', 'nodes': []}]}))\n",
        encoding="utf-8",
    )
    ecu_b_script = tmp_path / "ecu_b.py"
    ecu_b_script.write_text(
        "import json, sys\n"
        f"with open({runs_log.as_posix()!r}, 'a', encoding='utf-8') as f: f.write('B_ECU\\n')\n"
        "if '--describe' in sys.argv:\n"
        "    name = sys.argv[sys.argv.index('--name') + 1]\n"
        "    print(json.dumps({'vehicle_sil_ecu': 1, 'name': name, 'step_ns': 1000000, 'features': ['map-network'],\n"
        "                      'networks': [{'name': 'CAN_MISMATCH', 'kind': 'can', 'use': 'raw', 'nodes': []}]}))\n",
        encoding="utf-8",
    )
    py_exe = sys.executable
    for d, sc in ((dir_a, ecu_a_script), (dir_b, ecu_b_script)):
        w = d / "ecu"
        w.write_text(f"#!/bin/sh\nexec {py_exe!r} {sc.as_posix()!r} \"$@\"\n", encoding="utf-8")
        w.chmod(0o755)

    identical_peer = "vehicle_sil_peer: 1\nname: Ecu\ncommand: [./ecu]\n"
    peer_a.write_text(identical_peer, encoding="utf-8")
    peer_b.write_text(identical_peer, encoding="utf-8")
    rear_link.symlink_to(peer_a)

    sim_text = (
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n  - name: Rear\n    peer: rear.yaml\n"
    )
    sim_file = root / "sim.yaml"
    sim_file.write_text(sim_text, encoding="utf-8")

    async def scenario() -> None:
        launcher = Launcher(Path(LAUNCHER))
        await launcher.probe()
        launcher.usable = True
        if launcher.stamp is None:
            lst = Path(LAUNCHER).stat()
            launcher._stamp = (lst.st_mtime_ns, lst.st_size)
        svc = ConfigService(root, launcher, command_changes_allowed=False)
        try:
            # --- BF-1: A/ecu flips rear.yaml -> B/peer.yaml (identical bytes) during --describe ---
            res1 = await svc.check({"file": "sim.yaml"})
            assert res1["check"]["result"] == "passed"
            assert rear_link.resolve() == peer_b.resolve()
            # Caches and Descriptions MUST NOT be poisoned under B/peer.yaml!
            assert await svc.cached_inspection("sim.yaml") is None
            assert await svc.cached_names("sim.yaml", None) is None
            assert await svc.cached_networks("sim.yaml", None) is None
            assert svc.descriptions.made_from(("sim.yaml", None)) is None
            # Next valid operation: check(text) describes B/ecu and observes its real failure!
            res2 = await svc.check({"file": "sim.yaml", "text": sim_text})
            assert res2["check"]["result"] == "failed", res2
            assert res2["check"]["participants"][0]["status"] == "described"
            assert runs_log.read_text(encoding="utf-8").splitlines() == ["A_ECU", "B_ECU"]

            # --- BF-2: identical-byte rear.yaml flips A->B right after save_check_command returns ---
            rear_link.unlink()
            rear_link.symlink_to(peer_a)
            got_a = await svc.get_config("sim.yaml")
            orig_run_launcher_check = svc._run_launcher_check
            armed = {"flip": True}

            async def flipping_check(*args, **kwargs):
                out = await orig_run_launcher_check(*args, **kwargs)
                if armed["flip"]:
                    armed["flip"] = False
                    tmp_l = root / ".rear.save.tmp"
                    if tmp_l.exists() or tmp_l.is_symlink():
                        tmp_l.unlink()
                    tmp_l.symlink_to(peer_b)
                    os.replace(tmp_l, rear_link)
                return out

            svc._run_launcher_check = flipping_check  # type: ignore[method-assign]
            edited = sim_text + "# edited during retarget\n"
            with pytest.raises(Refused) as exc:
                await svc.save_config({"file": "sim.yaml", "text": edited, "stamp": got_a["stamp"]})
            assert (exc.value.status, exc.value.code) == (409, "config-changed")
            assert sim_file.read_text(encoding="utf-8") == sim_text

            # Next valid operation: reload via GET api/config -> legitimate save succeeds with B's stamp!
            svc._run_launcher_check = orig_run_launcher_check  # type: ignore[method-assign]
            got_b = await svc.get_config("sim.yaml")
            assert got_b["stamp"] != got_a["stamp"]
            saved = await svc.save_config({"file": "sim.yaml", "text": edited, "stamp": got_b["stamp"]})
            assert saved["file"] == "sim.yaml"
            assert sim_file.read_text(encoding="utf-8") == edited
            assert (await svc.get_config("sim.yaml"))["stamp"] == saved["stamp"]
        finally:
            await svc.cleanup()

    asyncio.run(scenario())


def test_peer_reference_resident_prepare_does_not_poison_cache_against_real_launcher(tmp_path: Path) -> None:
    """Real-launcher E2E regression for P2: preflight sees Motor1, resident `serve` `prepare` sees Motor2
    (no peer_files in prepare event), peer reverts to Motor1 before prepare returns, run aborts on unlisted
    connect target, and subsequent check with --disable Motor1 succeeds without cache poisoning."""
    import asyncio
    import json
    import subprocess
    from vehicle_sil_gui.config_service import ConfigService
    from vehicle_sil_gui.contracts import RunRequest
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.refusal import Refused
    from vehicle_sil_gui.runtime_protocol import parse_prepare_event

    root = tmp_path / "root"
    root.mkdir()
    ecu = tmp_path / "ecu.py"
    ecu.write_text(
        'import json, sys\n'
        'if "--describe" in sys.argv:\n'
        '    name = sys.argv[sys.argv.index("--name") + 1]\n'
        '    print(json.dumps({"vehicle_sil_ecu": 1, "name": name, "step_ns": 1000000,\n'
        '                      "networks": [{"name": "CAN1", "kind": "can", "use": "raw", "nodes": []}]}))\n',
        encoding="utf-8",
    )
    py_exe = sys.executable.replace("\\", "/")
    peer_file = root / "peer.yaml"

    def peer_yaml(name: str) -> str:
        return f"vehicle_sil_peer: 1\nname: {name}\ncommand: [{py_exe!r}, {ecu.as_posix()!r}]\n"

    peer_file.write_text(peer_yaml("Motor1"), encoding="utf-8")
    (root / "sim.yaml").write_text(
        "vehicle_sil_simulation: 3\n"
        "networks:\n  - { name: CAN1, kind: can }\n"
        "participants:\n"
        "  - peer: peer.yaml\n"
        f"  - name: Dashboard\n    command: [{py_exe!r}, {ecu.as_posix()!r}]\n",
        encoding="utf-8",
    )

    async def scenario() -> None:
        proc = subprocess.Popen(
            [str(Path(LAUNCHER)), "serve", "sim.yaml"],
            cwd=root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        def send_prepare(cmd_id: int) -> dict:
            assert proc.stdin and proc.stdout
            proc.stdin.write(json.dumps({"command": "prepare", "id": cmd_id}) + "\n")
            proc.stdin.flush()
            while True:
                line = proc.stdout.readline()
                assert line, "resident launcher exited before prepare response"
                ev = json.loads(line)
                if ev.get("event") == "prepare" and ev.get("id") == cmd_id:
                    return ev

        launcher = Launcher(Path(LAUNCHER))
        await launcher.probe()
        launcher.usable = True
        if launcher.stamp is None:
            lst = Path(LAUNCHER).stat()
            launcher._stamp = (lst.st_mtime_ns, lst.st_size)
        configs = ConfigService(root, launcher)
        try:
            ev0 = await asyncio.to_thread(send_prepare, 1)
            assert ev0["accepted"] is True and ev0["metadata"]["participants"] == ["Motor1", "Dashboard"]

            # 1-3) Preflight sees Motor1; resident `prepare` reads Motor2; peer.yaml reverts to Motor1 before return.
            async def flip_during_prepare(relative: str, **kwargs):
                peer_file.write_text(peer_yaml("Motor2"), encoding="utf-8")
                try:
                    ev = await asyncio.to_thread(send_prepare, 2)
                    assert ev["accepted"] is True and ev["metadata"]["participants"] == ["Motor2", "Dashboard"]
                    parsed = parse_prepare_event(ev)
                    assert parsed is not None
                finally:
                    peer_file.write_text(peer_yaml("Motor1"), encoding="utf-8")
                return parsed

            cfg = configs.resolve("sim.yaml")
            req = RunRequest(file="sim.yaml", connect={"CAN1": "vcan_unlisted"})
            resolved = await configs.resolve_run(
                cfg, req, None, need_metadata=True, force_live_inspect=True, inspect_fn=flip_during_prepare,
            )

            # 4) Abort run start on unlisted connect target.
            with pytest.raises(Refused) as exc:
                configs.validate_connect_targets(
                    resolved.config.relative,
                    resolved.intent.get("connect", {}),
                    resolved.known_networks,
                    resolved.checked_stamp,
                    resolved.checked_sha256,
                    checked_version=resolved.checked_version,
                )
            assert (exc.value.status, exc.value.code) == (400, "target-not-listed")

            # Cache MUST NOT hold Motor2.
            assert await configs.cached_names("sim.yaml", None) is None
            assert await configs.cached_inspection("sim.yaml") is None

            # 5) Re-check with --disable Motor1 succeeds cleanly (NOT 400 unknown-participant).
            chk = await configs.check({"file": "sim.yaml", "disable": ["Motor1"]})
            assert chk["check"]["result"] == "passed"
            assert chk["disable"] == ["Motor1"]
            assert [p["name"] for p in chk["check"]["participants"]] == ["Motor1", "Dashboard"]
            assert chk["check"]["participants"][0]["status"] == "disabled"

            # Unchanged control: steady Motor1 resident `prepare` + staged check caches Motor1 cleanly.
            configs._names.clear()
            configs._networks.clear()
            configs._inspections.clear()

            async def steady_prepare(relative: str, **kwargs):
                ev = await asyncio.to_thread(send_prepare, 3)
                assert ev["accepted"] is True and ev["metadata"]["participants"] == ["Motor1", "Dashboard"]
                parsed = parse_prepare_event(ev)
                assert parsed is not None
                return parsed

            steady = await configs.resolve_run(
                cfg, RunRequest(file="sim.yaml"), None,
                need_metadata=False, force_live_inspect=True, inspect_fn=steady_prepare,
            )
            assert steady.checked_version is not None and len(steady.checked_version.peer_files) == 1
            await configs.record_staged_check("sim.yaml", None, steady.checked_version, chk["check"])
            assert await configs.cached_names("sim.yaml", None) == ["Motor1", "Dashboard"]
            assert await configs.cached_networks("sim.yaml", None) == ["CAN1"]
        finally:
            if proc.stdin:
                proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            await configs.cleanup()

    asyncio.run(scenario())
