"""Direct diagnostics and bridge re-identification against the two compiled Fake XL executables."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil
import uuid

import pytest
from conftest import in_process_stub_gui, is_ended, is_synced, scaled
from real_configs import examples_dir, write

from vehicle_sil_gui import process
from vehicle_sil_gui.direct_xl import DirectXlOwner, DirectXlRow
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.xl_channels import list_xl_channels


@pytest.fixture
def fake_pair(monkeypatch):
    """Use only test binaries from the requested build. Never fall back to an installed driver."""
    if directory := os.environ.get("VEHICLE_SIL_FAKE_XL_DIR"):
        base = Path(directory).resolve()
    elif launcher := os.environ.get("VEHICLE_SIL_GUI_LAUNCHER"):
        base = Path(launcher).resolve().parents[2] / "tests" / "vector_xl"
    else:
        pytest.skip("set VEHICLE_SIL_FAKE_XL_DIR to the build's tests/vector_xl directory")
    suffix = ".exe" if os.name == "nt" else ""
    bridge = base / f"vehicle_sil_vector_xl_bridge_on_fake{suffix}"
    child = base / f"vehicle_sil_diagnostic_xl_on_fake{suffix}"
    assert bridge.is_file() and child.is_file(), f"missing compiled Fake XL pair under {base}"
    for key in tuple(os.environ):
        if key.startswith("VEHICLE_SIL_FAKE_XL_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("VEHICLE_SIL_FAKE_DEVICE_SCOPE", uuid.uuid4().hex)
    return bridge, child


def test_reenumeration_before_open_for_each_channel_and_reuse(fake_pair, tmp_path, monkeypatch):
    bridge, child = fake_pair

    async def run():
        owner = DirectXlOwner(instance="server", cwd=tmp_path, use_stdin_eof_stop=True)
        row = DirectXlRow("Diag")
        pins = await list_xl_channels(bridge, cwd=tmp_path, timeout_s=scaled(10), selection_basis="before")
        assert [pin.value for pin in pins] == ["virtual:1", "virtual:2", "physical:1", "physical:2"]
        # Preserve ordinals and names while changing the device or hardware channel.
        monkeypatch.setenv("VEHICLE_SIL_FAKE_XL_CHANNELS", ";".join([
            "Virtual Channel 1,100,1,1,1,0,0,Virtual CAN",
            "Virtual Channel 2,100,1,1,0,2,0,Virtual CAN",
            "Test CAN Device Channel 1,200,0,1,0,0,23456,Test Onboard CAN",
            "Test CAN Device Channel 2,201,0,1,0,1,12345,Test Onboard CAN",
        ]))
        current = await list_xl_channels(bridge, cwd=tmp_path, timeout_s=scaled(10), selection_basis="after")
        assert all(a.value == b.value and a.channel_key != b.channel_key for a, b in zip(pins, current, strict=True))
        for batch in (pins[:1], pins[2:3], pins):
            attempt = owner.reserve_bridge(batch)
            for pin in attempt.selections:
                with pytest.raises(Refused):
                    owner.start(row, child, pin)
                code, stdout, stderr = await process.run_to_end(
                    [str(bridge), "--registry-uri", "silkit://127.0.0.1:1", "--network", "CAN",
                     *pin.channel_args()], cwd=tmp_path, timeout_s=scaled(10),
                )
                assert code == 3 and b"refusing to open the port" in stdout + stderr
                assert b"XL port open" not in stdout + stderr
            assert owner.settle_bridge(attempt, children_reaped=True)
        for pin in pins:
            handle = owner.start(row, child, pin)
            end = await handle.wait_closed(scaled(10))
            assert end.released and not end.ready and end.exit_code == 3
            assert end.terminal_reason == "setup-failed" and "re-select" in end.error
        handle = owner.start(row, child, current[0])
        assert await handle.wait_ready(scaled(10))
        assert (await owner.stop(handle.target, timeout_s=scaled(10))).release == "released"

    asyncio.run(run())


@pytest.mark.parametrize("eof", [True] if os.name == "nt" else [True, False])
def test_diagnostic_outcome_fault_stop_and_reopen(fake_pair, tmp_path, monkeypatch, eof):
    bridge, child = fake_pair

    async def run():
        owner = DirectXlOwner(instance="server", cwd=tmp_path, use_stdin_eof_stop=eof)
        row = DirectXlRow("Diag")
        pins = await list_xl_channels(bridge, cwd=tmp_path, timeout_s=scaled(10), selection_basis="list")
        physical = pins[2]
        monkeypatch.setenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", str(int(scaled(0.5) * 1000)))
        first = owner.start(row, child, physical)
        assert await first.wait_ready(scaled(10))
        with pytest.raises(Refused):
            owner.reserve_bridge(pins)
        end = await first.wait_closed(scaled(15))
        assert end.diagnostic_result.outcome == "timed_out"
        assert end.released and end.exit_code == 1 and "device removed" in end.fault_reason
        monkeypatch.delenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS")
        monkeypatch.setenv("VEHICLE_SIL_FAKE_XL_ECHO", "0")
        for _ in range(2):
            handle = owner.start(row, child, pins[0])
            assert await handle.wait_ready(scaled(10))
            result = await handle.wait_diagnostic(scaled(10))
            assert result.outcome == "succeeded" and result.correlation == 1
            stopped = await owner.stop(handle.target, timeout_s=scaled(10))
            assert stopped.request == "sent" and stopped.release == "released"
            assert stopped.exit_code == 0 and not stopped.force_kill_attempted
            assert not owner.reserved_channels()

    asyncio.run(run())


def test_real_launcher_direct_discovery_only_runs_the_approved_pair(fake_pair, tmp_path, monkeypatch):
    """One-shot discovery does not require a simulation, registry, resident or Run."""
    import hashlib

    if not (launcher := os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")):
        pytest.skip("needs vehicle_sil_launch")
    bridge, direct = fake_pair
    sil = bridge.parents[2] / "examples/diagnostic" / ("vehicle_sil_diagnostic.exe" if os.name == "nt"
                                                      else "vehicle_sil_diagnostic")
    assert sil.is_file()
    peer = tmp_path / "peer.yaml"
    peer.write_text(f'vehicle_sil_peer: 1\nname: Diag\ncommand: [{json.dumps(str(sil))}]\n', encoding="utf-8")
    with sil.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    args = [peer.resolve().as_posix(), hashlib.sha256(peer.read_bytes()).hexdigest(),
            str(sil), digest, str(tmp_path)]

    async def run():
        for index, wrong in ((1, "0" * 64), (2, str(direct)), (3, "0" * 64), (4, str(tmp_path.parent))):
            changed = args.copy()
            changed[index] = wrong
            code, stdout, _ = await process.run_to_end(
                [launcher, "--describe-direct-xl-v1", *changed], cwd=tmp_path, timeout_s=scaled(15))
            assert code != 0 and not stdout
        code, stdout, stderr = await process.run_to_end(
            [launcher, "--describe-direct-xl-v1", *args], cwd=tmp_path, timeout_s=scaled(15))
        assert code == 0, stderr
        assert json.loads(stdout) == {"direct_xl": 1, "feature": "vector-xl-direct", "peer": "Diag"}

        # A bare name on PATH can acquire a different local meaning while the
        # bridge lists targets. The last probe checks resolution without execution.
        monkeypatch.setenv("PATH", str(sil.parent) + os.pathsep + os.environ["PATH"])
        peer.write_text(f"vehicle_sil_peer: 1\nname: Diag\ncommand: [{sil.name}]\n", encoding="utf-8")
        verify = [launcher, "--verify-direct-xl-v1", args[0], hashlib.sha256(peer.read_bytes()).hexdigest(),
                  str(sil), str(tmp_path)]
        code, stdout, stderr = await process.run_to_end(verify, cwd=tmp_path, timeout_s=scaled(10))
        assert code == 0 and stdout.strip() == b"verified", stderr
        shadow = tmp_path / sil.name
        shadow.write_bytes(b"unapproved")
        shadow.chmod(0o755)
        code, stdout, _ = await process.run_to_end(verify, cwd=tmp_path, timeout_s=scaled(10))
        assert code != 0 and not stdout

    asyncio.run(run())


def test_real_serve_forwards_pinned_xl_channel_from_http(fake_pair, tmp_path, monkeypatch):
    """Use the requested launcher with only the compiled Fake XL bridge next to it."""
    if not (launcher := os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")):
        pytest.skip("needs vehicle_sil_launch")
    bridge, _ = fake_pair
    binary = Path(launcher).resolve()
    tools = tmp_path / "tools"
    tools.mkdir()
    shutil.copy2(binary, tools)
    shutil.copy2(bridge, tools / f"vehicle_sil_vector_xl_bridge{bridge.suffix}")
    if os.name == "nt":
        for directory in (binary.parent, bridge.parent):
            for dll in directory.glob("*.dll"):
                shutil.copy2(dll, tools)
    root = tmp_path / "configs"
    write(root, examples_dir(launcher))

    async def run():
        async with in_process_stub_gui(tmp_path, root=root, launcher=tools / binary.name) as (_, server, client):
            file = "simulation.yaml"
            network = "J1939_CAN"
            # Linux lists only SocketCAN. Supply the Fake XL bridge's real list for discovery alone.
            run_to_end = process.run_to_end

            async def list_xl(argv, **kwargs):
                if argv[1] != "connections":
                    return await run_to_end(argv, **kwargs)
                code, data, err = await run_to_end([str(bridge), "--list-targets", "--json"], **kwargs)
                assert code == 0, err
                row = {"name": network, "kind": "can", "backend": "xl", "list": json.loads(data)}
                return code, json.dumps({"networks": [row]}).encode(), err

            with monkeypatch.context() as patch:
                if os.name != "nt":
                    patch.setattr(process, "run_to_end", list_xl)
                status, listing = await client.post("api/connections", {"file": file, "network": network})
            assert status == 200, listing
            request = {"file": file, "connect": {network: "physical:2"}, "stop_at_ms": 100}
            # Missing identity and changed serial both fail before the launcher receives a run.
            for extra in ({}, {"expect_xl": {network: [200, 0, 99999, 1]}}):
                status, reply = await client.post("api/run", {**request, **extra})
                assert (status, reply["error"]["code"], reply["error"]["detail"]) == (
                    409, "selection-stale", {"mutated": False},
                ), reply
                assert server.runs.current is None and not server.runs.xl_owner.reserved_channels()

            sock = await client.ws()
            await sock.until(is_synced)
            status, reply = await client.post("api/run", {**request, "expect_xl": {network: [200, 0, 12345, 1]}})
            assert status == 200, reply
            session = (await sock.until(is_ended, timeout=60))[-1]["session"]
            await sock.close()
            assert session["result"]["result"] == "passed", session["result"]
            command = next(p["command"] for p in session["participants"] if p["name"] == "bridge.J1939_CAN")
            assert command[command.index("--expect-xl") + 1] == "200,0,12345,1"

    asyncio.run(run())
