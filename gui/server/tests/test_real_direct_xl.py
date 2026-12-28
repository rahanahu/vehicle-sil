"""Direct diagnostics and bridge re-identification against the two compiled Fake XL executables."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import uuid

import pytest
from conftest import scaled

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
