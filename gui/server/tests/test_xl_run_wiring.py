"""End-to-end simulated-runtime wiring for Vector XL reservation, expect_xl pinning, and reap-confirmed release."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from fake_runtime import FakeLauncher
from vehicle_sil_control.protocol import MAX_COMMAND_LINE, serve_run_command
from vehicle_sil_gui import config_service as config_service_mod, process, runtime as runtime_mod
from vehicle_sil_gui.config_service import ConfigService
from vehicle_sil_gui.contracts import ConnectionsRequest, RunRequest
from vehicle_sil_gui.direct_xl import DirectXlOwner
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.run_manager import RunManager
from vehicle_sil_gui.runtime import ConfigInspection, HotDecision, ServeRuntime
from vehicle_sil_gui.runtime_handle import _Resident, handle_resident_stdout_line
from vehicle_sil_gui.xl_channels import DirectXlSelection


def _xl_row(network: str, targets: list[tuple[str, str, int, int, int, int, int]]) -> dict:
    return {
        "name": network,
        "kind": "can",
        "backend": "xl",
        "list": {
            "vehicle_sil_targets": 1,
            "tool": "vehicle_sil_vector_xl_bridge",
            "targets": [
                {
                    "value": value,
                    "usable": True,
                    "can": {
                        "target": target_kind,
                        "number": number,
                        "hw_type": hw_type,
                        "hw_index": hw_index,
                        "serial": serial,
                        "hw_channel": hw_channel,
                    },
                }
                for value, target_kind, number, hw_type, hw_index, serial, hw_channel in targets
            ],
        },
    }


def _eth_row(network: str, *values: str, backend: str = "packet") -> dict:
    return {
        "name": network,
        "kind": "ethernet",
        "backend": backend,
        "list": {"targets": [{"value": v, "usable": True} for v in values]},
    }


def _reaped_result(
    run_id: str,
    outside: list[tuple[str, str, str]],
    *,
    ended: str = "exited",
    unconfirmed_network: str | None = None,
    launcher_ends: bool = False,
) -> dict:
    participants = []
    for network, target, name in outside:
        row: dict[str, object] = {
            "name": name,
            "for_network": network,
            "enabled": True,
            "manual": False,
            "ended": ended,
            "left_processes": False,
        }
        if network == unconfirmed_network:
            row["reap_unconfirmed"] = True
        participants.append(row)
    return {
        "event": "result",
        "run": run_id,
        "launcher_ends": launcher_ends,
        "status": {
            "instance": "child",
            "status_rev": 2,
            "launcher_state": "ending" if launcher_ends else "ready",
            "active_run_id": None,
            "last_run_id": run_id,
        },
        "result": {
            "vehicle_sil_run": 3,
            "result": "passed" if ended != "not_started" else "failed",
            "outside": [
                {"network": network, "target": target, "participant": name}
                for network, target, name in outside
            ],
            "participants": participants,
        },
    }


def _sim_child(
    *,
    once: bool = False,
    features: list[str] | object = (),
    hello_extra: dict | None = None,
    instance: str = "child",
    run_id: str = "child-run-1",
    on_write=None,
) -> tuple[_Resident, list[dict], list[dict]]:
    """Build an in-memory ServeRuntime child that captures written run commands and request-file contents."""
    proc = Mock(returncode=None, pid=4242)
    proc.stdin.is_closing.return_value = False
    resident = _Resident("sim.yaml", proc, None, None if once else "token", once=once)
    hello: dict[str, object] = {
        "event": "hello",
        "vehicle_sil_events": 4,
        "launcher": instance,
    }
    if features != ():
        hello["features"] = features
    if hello_extra:
        hello.update(hello_extra)
    handle_resident_stdout_line(resident, json.dumps(hello))
    handle_resident_stdout_line(resident, json.dumps({
        "event": "status",
        "instance": instance,
        "status_rev": 1,
        "launcher_state": "ready",
    }))
    commands: list[dict] = []
    requests: list[dict] = []
    counter = 0

    def _write(data: bytes) -> None:
        nonlocal counter
        cmd = json.loads(data)
        commands.append(cmd)
        req_path = cmd.get("request")
        if isinstance(req_path, str) and Path(req_path).is_file():
            requests.append(json.loads(Path(req_path).read_text(encoding="utf-8")))
        else:
            requests.append({})
        if on_write is not None:
            on_write(resident, cmd, data)
            return
        counter += 1
        rid = run_id if counter == 1 else f"{run_id}-{counter}"
        handle_resident_stdout_line(resident, json.dumps({
            "event": "run_start",
            "id": cmd["id"],
            "run": rid,
            "start_paused": False,
        }))
        handle_resident_stdout_line(resident, json.dumps({
            "event": "check",
            "run": rid,
            "check": {"result": "passed", "participants": [], "findings": []},
        }))

    proc.stdin.write.side_effect = _write
    return resident, commands, requests


async def _wait_for_drain(handle) -> None:
    await asyncio.wait_for(handle._drain_done.wait(), timeout=2.0)


def _make_harness(
    tmp_path: Path,
    *,
    resident: _Resident | None,
    once_child: _Resident | None = None,
    hot: bool = True,
    networks: list[str] | None = None,
    launcher_features: tuple[str, ...] = ("gui-operator-v1", "expect-xl-v1"),
    xl_owner: DirectXlOwner | None = None,
) -> tuple[RunManager, ConfigService, ServeRuntime, Path]:
    cfg = tmp_path / "sim.yaml"
    cfg.write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    launcher = FakeLauncher(features=launcher_features)
    configs = ConfigService(tmp_path, launcher)
    runtime = ServeRuntime(launcher, cwd=tmp_path)
    runtime._ensure_resident = AsyncMock(return_value=resident)
    runtime._spawn_process = AsyncMock(return_value=once_child)
    runtime._close_resident_shielded = AsyncMock()
    inspection = ConfigInspection(
        hot=HotDecision(hot, None if hot else "cold-test"),
        participants=["Engine"],
        networks=list(networks if networks is not None else ["CAN1", "CAN2", "ETH1", "CAN3"]),
        file_sha256=config_service_mod.file_sha256(cfg),
        result="passed",
    )
    runtime.inspect_config = AsyncMock(return_value=inspection)
    manager = RunManager(
        instance="srv",
        launcher=launcher,
        configs=configs,
        runtime=runtime,
        source_factory=lambda *_: Mock(),
        xl_owner=xl_owner,
    )
    return manager, configs, runtime, cfg


async def _list_network(configs: ConfigService, monkeypatch, network: str, rows: list[dict]) -> None:
    async def _run_list(*_args, **_kwargs):
        return 0, json.dumps({"networks": rows}).encode("utf-8"), b""

    monkeypatch.setattr(process, "run_to_end", _run_list)
    await configs.connections(ConnectionsRequest(file="sim.yaml", network=network), "sim.yaml")


@pytest.mark.parametrize("once", [False, True])
def test_xl_run_reserves_pins_and_releases_only_on_original_child_reap(tmp_path: Path, monkeypatch, once: bool):
    child, commands, requests = _sim_child(
        once=once,
        features=["gui-operator-v1", "expect-xl-v1"],
        run_id="r-xl-1",
    )
    manager, configs, runtime, _ = _make_harness(
        tmp_path,
        resident=None if once else child,
        once_child=child if once else None,
        hot=not once,
    )
    can1_serial = 0

    async def scenario() -> None:
        nonlocal can1_serial
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, can1_serial, 0)]),
            ])
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("physical:2", "physical", 2, 200, 1, 42, 2)]),
            ])
            await _list_network(configs, monkeypatch, "ETH1", [_eth_row("ETH1", "fake0")])

            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "physical:2", "ETH1": "fake0", "CAN3": "none"},
                "expect_xl": {"CAN1": [100, 0, 0, 0], "CAN2": [200, 1, 42, 2]},
            }
            reply = await manager.start_run(RunRequest.model_validate(body), body)
            assert reply["instance"] == "srv" and reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert requests[0]["connect"] == body["connect"]
            assert requests[0]["expect_xl"] == {"CAN1": [100, 0, 0, 0], "CAN2": [200, 1, 42, 2]}
            # No new HTTP/WS fields leaked into session.intent.
            assert manager.current is not None
            assert "expect_xl" not in manager.current.session.intent
            expected_keys = {("virtual", 100, 0, 0, 0), ("physical", 200, 1, 42, 2)}
            assert manager.xl_owner.reserved_channels() == expected_keys

            # Direct/concurrent reservation of either channel is blocked while the run is active.
            conflict = DirectXlSelection("virtual:1", "virtual", 1, 100, 0, 0, 0, "b")
            with pytest.raises(Refused) as busy:
                manager.xl_owner.reserve_bridge([conflict])
            assert (busy.value.status, busy.value.code) == (409, "channel-in-use")

            # Another window re-lists CAN1 with a new serial=23 mid-run: active cleanup still checks original serial=0.
            can1_serial = 23
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, can1_serial, 0)]),
            ])

            # Foreign run result cannot release the reservation.
            handle = manager.current.handle
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "foreign-run",
                [("CAN1", "virtual:1", "can1"), ("CAN2", "physical:2", "can2"), ("ETH1", "fake0", "eth1")],
            )))
            await asyncio.sleep(0)
            assert manager.xl_owner.reserved_channels() == expected_keys

            # Original child emits valid format-3 result confirming every bridge reaped.
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "r-xl-1",
                [("CAN1", "virtual:1", "can1"), ("CAN2", "physical:2", "can2"), ("ETH1", "fake0", "eth1")],
                launcher_ends=once,
            )))
            if once:
                child.current_run = None
                handle.enqueue(("exit", 0))
                handle.enqueue(("finish", False, False))
            await _wait_for_drain(handle)
            assert manager.xl_owner.reserved_channels() == frozenset()

            # Window 1 reusing the original body (serial=0) after Window 2's re-list (serial=23) MUST fail 409
            # with zero child writes and zero reservations (no silent replacement with latest serial).
            if once:
                child2, commands2, requests2 = _sim_child(
                    once=True,
                    features=["expect-xl-v1"],
                    run_id="r-xl-2",
                )
                runtime._spawn_process.return_value = child2
                writes_before_stale = 0
            else:
                commands2, requests2 = commands, requests
                writes_before_stale = len(commands2)
            with pytest.raises(Refused) as stale_window:
                await manager.start_run(RunRequest.model_validate(body), body)
            assert (stale_window.value.status, stale_window.value.code) == (409, "selection-stale")
            assert stale_window.value.detail == {"mutated": False}
            assert len(commands2) == writes_before_stale
            assert manager.xl_owner.reserved_channels() == frozenset()

            # Window 2 explicitly pinning serial=23 succeeds with exact [100, 0, 23, 0].
            body2 = {
                **body,
                "expect_xl": {"CAN1": [100, 0, 23, 0], "CAN2": [200, 1, 42, 2]},
            }
            reply2 = await manager.start_run(RunRequest.model_validate(body2), body2)
            assert reply2["run_id"] == "srv-2"
            assert requests2[-1]["expect_xl"] == {"CAN1": [100, 0, 23, 0], "CAN2": [200, 1, 42, 2]}
            assert manager.xl_owner.reserved_channels() == {
                ("virtual", 100, 0, 23, 0), ("physical", 200, 1, 42, 2),
            }
            if once:
                assert "gui_operator" not in commands2[-1]
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("features,hello_extra", [
    ([], None),
    (["gui-operator-v1"], None),
    (["gui-operator-v1", "expect-xl-v1"], {"vehicle_sil_events": 3}),
    (["gui-operator-v1", "expect-xl-v1"], {"launcher": "other"}),
    (["gui-operator-v1", "expect-xl-v1"], {"run": "stale"}),
    ("expect-xl-v1", None),
])
def test_old_single_capability_or_bad_hello_refuses_xl_rolls_back_and_keeps_pure_sil(
    tmp_path: Path, monkeypatch, features, hello_extra,
):
    child, commands, requests = _sim_child(features=features, hello_extra=hello_extra, run_id="r-sil-1")
    # A second hello trying to grant expect-xl-v1 must be ignored.
    handle_resident_stdout_line(child, json.dumps({
        "event": "hello", "vehicle_sil_events": 4, "launcher": "child",
        "features": ["gui-operator-v1", "expect-xl-v1"],
    }))
    manager, configs, runtime, _ = _make_harness(tmp_path, resident=child)

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            xl_body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as exc:
                await manager.start_run(RunRequest.model_validate(xl_body), xl_body)
            assert (exc.value.status, exc.value.code) == (409, "launcher-unsupported")
            assert exc.value.detail == {"mutated": False, "command": "run", "reason": "expect-xl-unsupported"}
            assert commands == []
            runtime._spawn_process.assert_not_called()
            assert manager.xl_owner.reserved_channels() == frozenset()

            # Pure SIL run still works on the same child (preserving gui-operator-v1 if validly advertised).
            sil_body = {"file": "sim.yaml"}
            reply = await manager.start_run(RunRequest.model_validate(sil_body), sil_body)
            assert reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert "expect_xl" not in requests[0]
            expect_gui = features == ["gui-operator-v1"] and hello_extra is None
            assert ("gui_operator" in commands[0]) is expect_gui
            assert manager.xl_owner.reserved_channels() == frozenset()
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("replacement_capable", [False, True])
def test_not_sent_fallback_keeps_reservation_and_rechecks_replacement_child(
    tmp_path: Path, monkeypatch, replacement_capable: bool,
):
    old_child, old_commands, _ = _sim_child(features=["gui-operator-v1", "expect-xl-v1"])
    old_child.proc.stdin.is_closing.return_value = True
    replacement, rep_commands, rep_requests = _sim_child(
        once=True,
        features=["expect-xl-v1"] if replacement_capable else ["gui-operator-v1"],
        run_id="r-rep-1",
    )
    observed_during_spawn: list[frozenset] = []
    manager, configs, runtime, _ = _make_harness(tmp_path, resident=old_child, once_child=replacement)

    async def _spawn_and_observe(*_args, **_kwargs):
        observed_during_spawn.append(manager.xl_owner.reserved_channels())
        return replacement

    runtime._spawn_process = AsyncMock(side_effect=_spawn_and_observe)

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 5, 0)]),
            ])
            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 5, 0]},
            }
            if not replacement_capable:
                with pytest.raises(Refused) as exc:
                    await manager.start_run(RunRequest.model_validate(body), body)
                assert (exc.value.status, exc.value.code) == (409, "launcher-unsupported")
                assert exc.value.detail["mutated"] is False
                assert old_commands == [] and rep_commands == []
                assert observed_during_spawn == [frozenset({("virtual", 100, 0, 5, 0)})]
                assert manager.xl_owner.reserved_channels() == frozenset()
            else:
                reply = await manager.start_run(RunRequest.model_validate(body), body)
                assert reply["run_id"] == "srv-1"
                assert old_commands == [] and len(rep_commands) == 1
                assert "gui_operator" not in rep_commands[0]
                assert rep_requests[0]["expect_xl"] == {"CAN1": [100, 0, 5, 0]}
                assert observed_during_spawn == [frozenset({("virtual", 100, 0, 5, 0)})]
                assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 5, 0)})
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


def test_wrong_duplicate_unknown_and_conflicting_selections_fail_closed_before_write(tmp_path: Path, monkeypatch):
    child, commands, _ = _sim_child(features=["expect-xl-v1"], run_id="r-ok-1")
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1", "CAN2", "ETH1"])

    async def scenario() -> None:
        try:
            # 1. Corrupt XL target identity (missing `can` 4-tuple).
            await _list_network(configs, monkeypatch, "CAN1", [{
                "name": "CAN1", "kind": "can", "backend": "xl",
                "list": {"vehicle_sil_targets": 1, "tool": "vehicle_sil_vector_xl_bridge",
                         "targets": [{"value": "virtual:1", "usable": True}]},
            }])
            body = {"file": "sim.yaml", "connect": {"CAN1": "virtual:1"}}
            with pytest.raises(Refused) as stale:
                await manager.start_run(RunRequest.model_validate(body), body)
            assert (stale.value.status, stale.value.code) == (409, "selection-stale")
            assert stale.value.detail == {"mutated": False}

            # 2. Duplicate selector across two networks.
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            dup_sel = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0], "CAN2": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as exc1:
                await manager.start_run(RunRequest.model_validate(dup_sel), dup_sel)
            assert (exc1.value.status, exc1.value.code) == (409, "selection-stale")
            assert exc1.value.detail == {"mutated": False}

            # 3. Different channel numbers sharing the same hardware 4-tuple across networks.
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("virtual:2", "virtual", 2, 100, 0, 0, 0)]),
            ])
            dup_key = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "virtual:2"},
                "expect_xl": {"CAN1": [100, 0, 0, 0], "CAN2": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as exc2:
                await manager.start_run(RunRequest.model_validate(dup_key), dup_key)
            assert (exc2.value.status, exc2.value.code) == (409, "channel-in-use")
            assert exc2.value.detail == {"mutated": False}
            assert manager.xl_owner.reserved_channels() == frozenset()

            # 4. Unknown network paired with a valid XL network.
            with_unknown = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "NOPE": "virtual:9"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as exc3:
                await manager.start_run(RunRequest.model_validate(with_unknown), with_unknown)
            assert (exc3.value.status, exc3.value.code) == (409, "selection-stale")
            assert exc3.value.detail == {"mutated": False}

            # 5. One channel already reserved -> multi-XL admission fails atomically with zero partial reservation.
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("physical:2", "physical", 2, 200, 1, 42, 2)]),
            ])
            held = manager.xl_owner.reserve_bridge([
                DirectXlSelection("physical:2", "physical", 2, 200, 1, 42, 2, "direct"),
            ])
            multi_body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "physical:2"},
                "expect_xl": {"CAN1": [100, 0, 0, 0], "CAN2": [200, 1, 42, 2]},
            }
            with pytest.raises(Refused) as exc4:
                await manager.start_run(RunRequest.model_validate(multi_body), multi_body)
            assert (exc4.value.status, exc4.value.code) == (409, "channel-in-use")
            assert exc4.value.detail == {"mutated": False}
            assert manager.xl_owner.reserved_channels() == frozenset({("physical", 200, 1, 42, 2)})
            assert commands == []

            # Releasing the external holder lets the next valid multi-XL run succeed.
            assert manager.xl_owner.settle_bridge(held, unsent=True)
            reply = await manager.start_run(RunRequest.model_validate(multi_body), multi_body)
            assert reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert manager.xl_owner.reserved_channels() == frozenset({
                ("virtual", 100, 0, 0, 0), ("physical", 200, 1, 42, 2),
            })
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("failure_kind", ["write-error", "timeout", "cancel", "refused", "exit-before-start"])
def test_post_send_failures_never_resend_or_release_and_pure_sil_or_other_channel_still_works(
    tmp_path: Path, monkeypatch, failure_kind: str,
):
    write_seen = asyncio.Event()

    def _on_write(resident: _Resident, cmd: dict, _data: bytes) -> None:
        write_seen.set()
        if failure_kind == "write-error":
            raise BrokenPipeError("broken")
        if failure_kind == "refused":
            handle_resident_stdout_line(resident, json.dumps({
                "event": "command",
                "command": "run",
                "id": cmd["id"],
                "accepted": False,
                "reason": "busy",
                "message": "busy",
            }))
        elif failure_kind == "exit-before-start":
            resident.exited = True
            resident.exit_code = 7
            pending = resident.pending_run
            resident.pending_run = None
            if pending is not None:
                pending._started_event.set()
        # timeout / cancel intentionally leave _started_event unset.

    failing_child, failing_cmds, _ = _sim_child(features=["expect-xl-v1"], on_write=_on_write)
    fallback_child, fallback_cmds, _ = _sim_child(once=True, features=["expect-xl-v1"])
    manager, configs, runtime, _ = _make_harness(
        tmp_path, resident=failing_child, once_child=fallback_child,
    )
    if failure_kind == "timeout":
        monkeypatch.setattr(runtime_mod, "RUN_START_TIMEOUT_S", 0.02)

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [
                    ("virtual:1", "virtual", 1, 100, 0, 0, 0),
                    ("virtual:2", "virtual", 2, 100, 0, 0, 1),
                ]),
            ])
            body1 = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            if failure_kind == "cancel":
                task = asyncio.create_task(manager.start_run(RunRequest.model_validate(body1), body1))
                await asyncio.wait_for(write_seen.wait(), timeout=2.0)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                with pytest.raises(Refused) as exc:
                    await manager.start_run(RunRequest.model_validate(body1), body1)
                if failure_kind == "timeout":
                    assert exc.value.status == 504 and exc.value.detail["mutated"] is True
                elif failure_kind == "refused":
                    assert exc.value.status == 502 and exc.value.detail["mutated"] is False
                else:
                    assert exc.value.status == 502 and exc.value.detail["mutated"] is True

            # Never resent, never fell back, and virtual:1 stays reserved without reap evidence.
            assert len(failing_cmds) == 1
            assert fallback_cmds == []
            runtime._spawn_process.assert_not_called()
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})

            # Subsequent attempt on the held channel is blocked before write.
            healthy_child, healthy_cmds, healthy_reqs = _sim_child(
                features=["expect-xl-v1"], run_id="r-next",
            )
            runtime._ensure_resident.return_value = healthy_child
            with pytest.raises(Refused) as blocked:
                await manager.start_run(RunRequest.model_validate(body1), body1)
            assert (blocked.value.status, blocked.value.code) == (409, "channel-in-use")
            assert healthy_cmds == []

            # A different free XL channel AND a pure SIL run still work normally.
            body2 = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:2"},
                "expect_xl": {"CAN1": [100, 0, 0, 1]},
            }
            reply2 = await manager.start_run(RunRequest.model_validate(body2), body2)
            assert reply2["run_id"] == "srv-1"
            assert healthy_reqs[0]["expect_xl"] == {"CAN1": [100, 0, 0, 1]}
            handle2 = manager.current.handle
            handle_resident_stdout_line(healthy_child, json.dumps(_reaped_result(
                "r-next", [("CAN1", "virtual:2", "can1")],
            )))
            await _wait_for_drain(handle2)
            # Only virtual:2 was released; virtual:1 remains held.
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})

            sil_body = {"file": "sim.yaml"}
            reply3 = await manager.start_run(RunRequest.model_validate(sil_body), sil_body)
            assert reply3["run_id"] == "srv-2"
            assert "expect_xl" not in healthy_reqs[1]
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("mode", ["no-result-crash", "unconfirmed-bridge-and-second-result"])
def test_missing_or_unconfirmed_reap_retains_all_xl_channels(tmp_path: Path, monkeypatch, mode: str):
    once = mode == "unconfirmed-bridge-and-second-result"
    child, _, _ = _sim_child(once=once, features=["expect-xl-v1"], run_id="r-leak-1")
    manager, configs, _, _ = _make_harness(
        tmp_path,
        resident=None if once else child,
        once_child=child if once else None,
        hot=not once,
    )

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("physical:2", "physical", 2, 200, 1, 42, 2)]),
            ])
            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "physical:2"},
                "expect_xl": {"CAN1": [100, 0, 0, 0], "CAN2": [200, 1, 42, 2]},
            }
            await manager.start_run(RunRequest.model_validate(body), body)
            assert manager.current is not None
            handle = manager.current.handle
            both = frozenset({("virtual", 100, 0, 0, 0), ("physical", 200, 1, 42, 2)})
            assert manager.xl_owner.reserved_channels() == both

            if mode == "no-result-crash":
                child.current_run = None
                handle.enqueue(("exit", -9))
                handle.enqueue(("finish", False, False))
            else:
                # First result leaves CAN2 reap_unconfirmed -> neither channel may be released.
                handle_resident_stdout_line(child, json.dumps(_reaped_result(
                    "r-leak-1",
                    [("CAN1", "virtual:1", "can1"), ("CAN2", "physical:2", "can2")],
                    unconfirmed_network="CAN2",
                    launcher_ends=True,
                )))
                # Even a duplicate second result on serve --once must not override the first verdict.
                handle_resident_stdout_line(child, json.dumps(_reaped_result(
                    "r-leak-1",
                    [("CAN1", "virtual:1", "can1"), ("CAN2", "physical:2", "can2")],
                    launcher_ends=True,
                )))
                child.current_run = None
                handle.enqueue(("exit", 0))
                handle.enqueue(("finish", False, False))

            await _wait_for_drain(handle)
            assert manager.xl_owner.reserved_channels() == both
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("emit_reaped_result", [True, False])
def test_staged_check_failed_releases_only_when_original_child_confirms_reap(
    tmp_path: Path, monkeypatch, emit_reaped_result: bool,
):
    def _on_write(resident: _Resident, cmd: dict, _data: bytes) -> None:
        handle_resident_stdout_line(resident, json.dumps({
            "event": "run_start", "id": cmd["id"], "run": "r-chk-1", "start_paused": False,
        }))
        handle_resident_stdout_line(resident, json.dumps({
            "event": "check",
            "run": "r-chk-1",
            "check": {
                "result": "failed",
                "errors": 1,
                "findings": [{"severity": "error", "code": "connect-target", "message": "mismatch"}],
            },
        }))
        if emit_reaped_result:
            handle_resident_stdout_line(resident, json.dumps(_reaped_result(
                "r-chk-1",
                [("CAN1", "virtual:1", "can1")],
                ended="not_started",
            )))
        else:
            current = resident.current_run
            resident.current_run = None
            assert current is not None
            current.enqueue(("exit", 1))
            current.enqueue(("finish", False, False))

    child, _, _ = _sim_child(features=["expect-xl-v1"], on_write=_on_write)
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1"])

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as exc:
                await manager.start_run(RunRequest.model_validate(body), body)
            assert (exc.value.status, exc.value.code) == (422, "check-failed")
            if emit_reaped_result:
                assert manager.xl_owner.reserved_channels() == frozenset()
            else:
                assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


def test_unsent_pre_dispatch_failures_roll_back_xl_reservation(tmp_path: Path, monkeypatch):
    child, commands, _ = _sim_child(features=["gui-operator-v1", "expect-xl-v1"])
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1"])

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }

            # 1. Request file creation failure (before start_run) rolls back.
            orig_make = config_service_mod.write_request_file

            def _disk_full(_intent):
                raise OSError("disk full")

            monkeypatch.setattr(config_service_mod, "write_request_file", _disk_full)
            with pytest.raises(Refused) as rf:
                await manager.start_run(RunRequest.model_validate(body), body)
            assert (rf.value.status, rf.value.code) == (500, "request-file")
            assert manager.xl_owner.reserved_channels() == frozenset()
            monkeypatch.setattr(config_service_mod, "write_request_file", orig_make)

            # 2. Single-peer start falling back to serve --once is refused before write and rolls back.
            child.proc.stdin.is_closing.return_value = True
            peer_body = {
                "file": "sim.yaml",
                "peer": "Engine",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            with pytest.raises(Refused) as unsupported:
                await manager.start_run(RunRequest.model_validate(peer_body), peer_body)
            assert (unsupported.value.status, unsupported.value.code) == (409, "launcher-unsupported")
            assert unsupported.value.detail["reason"] == "single-run-unsupported"
            assert commands == []
            assert manager.xl_owner.reserved_channels() == frozenset()

            # 3. Cancellation while awaiting child spawn (provably before stdin.write) rolls back cleanly.
            spawn_entered = asyncio.Event()
            release_spawn = asyncio.Event()

            async def _blocked_spawn(*_args, **_kwargs):
                spawn_entered.set()
                await release_spawn.wait()
                return child

            manager.runtime._ensure_resident = AsyncMock(side_effect=_blocked_spawn)
            task = asyncio.create_task(manager.start_run(RunRequest.model_validate(body), body))
            await asyncio.wait_for(spawn_entered.wait(), timeout=2.0)
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert commands == []
            assert manager.xl_owner.reserved_channels() == frozenset()

            # 4. Next valid XL run succeeds immediately after pre-send rollback.
            child.proc.stdin.is_closing.return_value = False
            manager.runtime._ensure_resident = AsyncMock(return_value=child)
            reply = await manager.start_run(RunRequest.model_validate(body), body)
            assert reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


def test_xl_run_at_64kib_boundary_omits_optional_gui_operator_and_keeps_expect_xl(tmp_path: Path, monkeypatch):
    child, commands, requests = _sim_child(
        features=["gui-operator-v1", "expect-xl-v1"],
        run_id="r-64k",
    )
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1"])
    real_write_request = config_service_mod.write_request_file
    created: list[Path] = []

    def _long_request(intent):
        actual = real_write_request(intent)
        created.append(actual)
        # Produce a request path whose plain run line is exactly MAX_COMMAND_LINE bytes (before LF).
        prefix = str(actual.parent) + "/"
        padding = MAX_COMMAND_LINE - len(serve_run_command(prefix + "x", command_id=1).removesuffix(b"\n")) + 1
        long_path = Path(prefix + "x" * padding)
        monkeypatch.setattr(Path, "is_file", lambda self: True if self == long_path else Path.exists(self))
        monkeypatch.setattr(Path, "read_text", lambda self, encoding="utf-8": (
            actual.read_text(encoding=encoding) if self == long_path else open(self, encoding=encoding).read()
        ))
        return long_path

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 7, 0)]),
            ])
            monkeypatch.setattr(config_service_mod, "write_request_file", _long_request)
            body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 7, 0]},
            }
            reply = await manager.start_run(RunRequest.model_validate(body), body)
            assert reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert "gui_operator" not in commands[0]
            assert requests[0]["connect"] == {"CAN1": "virtual:1"}
            assert requests[0]["expect_xl"] == {"CAN1": [100, 0, 7, 0]}
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 7, 0)})
            handle = manager.current.handle
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "r-64k", [("CAN1", "virtual:1", "can1")],
            )))
            await _wait_for_drain(handle)
            assert manager.xl_owner.reserved_channels() == frozenset()
        finally:
            for p in created:
                p.unlink(missing_ok=True)
            await configs.cleanup()

    asyncio.run(scenario())


def test_same_name_ethernet_target_coexists_with_xl_and_non_xl_runs_need_no_expect_xl(tmp_path: Path, monkeypatch):
    child, commands, requests = _sim_child(features=["expect-xl-v1"], run_id="r-eth-xl")
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1", "ETH1"])

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, 0, 0)]),
            ])
            await _list_network(configs, monkeypatch, "ETH1", [_eth_row("ETH1", "virtual:1")])

            # Pure Ethernet run (even named "virtual:1") does not reserve XL or write expect_xl.
            eth_only = {"file": "sim.yaml", "connect": {"ETH1": "virtual:1"}}
            await manager.start_run(RunRequest.model_validate(eth_only), eth_only)
            assert "expect_xl" not in requests[0]
            assert manager.xl_owner.reserved_channels() == frozenset()
            handle0 = manager.current.handle
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "r-eth-xl", [("ETH1", "virtual:1", "eth1")],
            )))
            await _wait_for_drain(handle0)

            # Combined XL + same-name Ethernet pins only CAN1 in expect_xl and checks both in result.
            both = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "ETH1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 0, 0]},
            }
            await manager.start_run(RunRequest.model_validate(both), both)
            assert requests[1]["expect_xl"] == {"CAN1": [100, 0, 0, 0]}
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})
            handle1 = manager.current.handle
            # Result missing ETH1 must NOT release CAN1.
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "r-eth-xl-2", [("CAN1", "virtual:1", "can1")],
            )))
            await _wait_for_drain(handle1)
            assert manager.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 0, 0)})
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


def test_expect_xl_rejects_missing_extra_replaced_and_kind_mismatched_pins_before_write(
    tmp_path: Path, monkeypatch,
):
    child, commands, requests = _sim_child(features=["expect-xl-v1"], run_id="r-pin-ok")
    manager, configs, _, _ = _make_harness(tmp_path, resident=child, networks=["CAN1", "CAN2", "ETH1", "CAN3"])

    async def scenario() -> None:
        try:
            await _list_network(configs, monkeypatch, "CAN1", [
                _xl_row("CAN1", [
                    ("virtual:1", "virtual", 1, 100, 0, 10, 0),
                    ("physical:1", "physical", 1, 200, 1, 55, 0),
                ]),
            ])
            await _list_network(configs, monkeypatch, "CAN2", [
                _xl_row("CAN2", [("physical:2", "physical", 2, 200, 1, 56, 1)]),
            ])
            await _list_network(configs, monkeypatch, "ETH1", [_eth_row("ETH1", "virtual:1")])

            for bad_body in (
                # Legacy client omitting expect_xl on a single XL run.
                {"file": "sim.yaml", "connect": {"CAN1": "virtual:1"}},
                # Multi-XL run missing CAN2 in expect_xl.
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "virtual:1", "CAN2": "physical:2"},
                    "expect_xl": {"CAN1": [100, 0, 10, 0]},
                },
                # Extra expect_xl on pure SIL run.
                {"file": "sim.yaml", "expect_xl": {"CAN1": [100, 0, 10, 0]}},
                # Extra expect_xl on connect=none only run.
                {"file": "sim.yaml", "connect": {"CAN3": "none"}, "expect_xl": {"CAN3": [100, 0, 10, 0]}},
                # Extra expect_xl on pure Ethernet (even when named "virtual:1").
                {"file": "sim.yaml", "connect": {"ETH1": "virtual:1"}, "expect_xl": {"ETH1": [100, 0, 10, 0]}},
                # Extra expect_xl alongside a valid XL network (non-XL ETH1, none CAN3, or unknown NOPE).
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "virtual:1", "ETH1": "virtual:1"},
                    "expect_xl": {"CAN1": [100, 0, 10, 0], "ETH1": [100, 0, 10, 0]},
                },
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "virtual:1", "CAN3": "none"},
                    "expect_xl": {"CAN1": [100, 0, 10, 0], "CAN3": [100, 0, 10, 0]},
                },
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "virtual:1"},
                    "expect_xl": {"CAN1": [100, 0, 10, 0], "NOPE": [100, 0, 10, 0]},
                },
                # Replaced/stale 4-tuple (serial mismatch).
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "virtual:1"},
                    "expect_xl": {"CAN1": [100, 0, 99, 0]},
                },
                # Target kind mismatch: physical:1 paired with virtual:1's 4-tuple.
                {
                    "file": "sim.yaml",
                    "connect": {"CAN1": "physical:1"},
                    "expect_xl": {"CAN1": [100, 0, 10, 0]},
                },
            ):
                with pytest.raises(Refused) as exc:
                    await manager.start_run(RunRequest.model_validate(bad_body), bad_body)
                assert (exc.value.status, exc.value.code) == (409, "selection-stale"), bad_body
                assert exc.value.detail == {"mutated": False}, bad_body
                assert commands == []
                assert manager.xl_owner.reserved_channels() == frozenset()

            # Valid explicit physical + virtual + non-XL mix succeeds after all refusals.
            ok_body = {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1", "CAN2": "physical:2", "ETH1": "virtual:1", "CAN3": "none"},
                "expect_xl": {"CAN1": [100, 0, 10, 0], "CAN2": [200, 1, 56, 1]},
            }
            reply = await manager.start_run(RunRequest.model_validate(ok_body), ok_body)
            assert reply["run_id"] == "srv-1"
            assert len(commands) == 1
            assert requests[0]["connect"] == ok_body["connect"]
            assert requests[0]["expect_xl"] == ok_body["expect_xl"]
            assert manager.xl_owner.reserved_channels() == frozenset({
                ("virtual", 100, 0, 10, 0), ("physical", 200, 1, 56, 1),
            })
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("supports_xl", [False, True])
def test_http_post_run_enforces_expect_xl_syntax_and_two_window_pinning(tmp_path: Path, monkeypatch, supports_xl):
    from fake_runtime import in_process_gui

    cfg = tmp_path / "sim.yaml"
    cfg.write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    features = ["expect-xl-v1"] if supports_xl else ["gui-operator-v1"]
    child, commands, requests = _sim_child(features=features, run_id="r-http-1")
    launcher = FakeLauncher(features=("gui-operator-v1", "expect-xl-v1"))
    runtime = ServeRuntime(launcher, cwd=tmp_path)
    runtime._ensure_resident = AsyncMock(return_value=child)
    runtime._spawn_process = AsyncMock(return_value=None)
    runtime._close_resident_shielded = AsyncMock()
    runtime.inspect_config = AsyncMock(return_value=ConfigInspection(
        hot=HotDecision(True),
        participants=["Engine"],
        networks=["CAN1", "ETH1"],
        file_sha256=config_service_mod.file_sha256(cfg),
        result="passed",
    ))

    serial = 0

    async def _list_targets(*_args, **_kwargs):
        rows = [
            _xl_row("CAN1", [("virtual:1", "virtual", 1, 100, 0, serial, 0)]),
            _eth_row("ETH1", "fake0"),
        ]
        return 0, json.dumps({"networks": rows}).encode("utf-8"), b""

    monkeypatch.setattr(process, "run_to_end", _list_targets)

    async def scenario() -> None:
        nonlocal serial
        async with in_process_gui(tmp_path, runtime=runtime, source=lambda *_: Mock()) as env:
            # Syntax errors return 400 invalid-field before touching state.
            for bad_expect in ({}, None, {"CAN1": [1, 2, 3]}, {"CAN1": [True, 0, 0, 0]}):
                status, body = await env.client.post("api/run", {"file": "sim.yaml", "expect_xl": bad_expect})
                assert status == 400 and body["error"]["code"] == "invalid-field", (bad_expect, status, body)

            # Window 1 lists CAN1 -> serial=0 (X).
            st1, _ = await env.client.post("api/connections", {"file": "sim.yaml", "network": "CAN1"})
            assert st1 == 200

            # Window 2 re-lists CAN1 -> serial=23 (Y).
            serial = 23
            st2, _ = await env.client.post("api/connections", {"file": "sim.yaml", "network": "CAN1"})
            assert st2 == 200

            # Legacy client (no expect_xl) and Window 1 (stale X) both fail 409 selection-stale mutated=False.
            for stale_req in (
                {"file": "sim.yaml", "connect": {"CAN1": "virtual:1"}},
                {"file": "sim.yaml", "connect": {"CAN1": "virtual:1"}, "expect_xl": {"CAN1": [100, 0, 0, 0]}},
            ):
                st, err = await env.client.post("api/run", stale_req)
                assert (st, err["error"]["code"], err["error"]["detail"]) == (
                    409, "selection-stale", {"mutated": False},
                ), (stale_req, st, err)
            assert commands == []
            assert env.server.runs.xl_owner.reserved_channels() == frozenset()

            # Only a child advertising the capability may receive the pinned selection.
            st_ok, ok_body = await env.client.post("api/run", {
                "file": "sim.yaml",
                "connect": {"CAN1": "virtual:1"},
                "expect_xl": {"CAN1": [100, 0, 23, 0]},
            })
            if not supports_xl:
                assert (st_ok, ok_body["error"]["code"], ok_body["error"]["detail"]) == (
                    409, "launcher-unsupported", {"mutated": False, "command": "run", "reason": "expect-xl-unsupported"},
                )
                assert commands == [] and not env.server.runs.xl_owner.reserved_channels()
                return
            assert st_ok == 200 and ok_body["run_id"]
            assert len(commands) == 1
            assert requests[0]["expect_xl"] == {"CAN1": [100, 0, 23, 0]}
            assert env.server.runs.xl_owner.reserved_channels() == frozenset({("virtual", 100, 0, 23, 0)})

            # Finish run cleanly so server shutdown has no active run.
            assert env.server.runs.current is not None
            handle = env.server.runs.current.handle
            handle_resident_stdout_line(child, json.dumps(_reaped_result(
                "r-http-1", [("CAN1", "virtual:1", "can1")],
            )))
            await _wait_for_drain(handle)
            assert env.server.runs.xl_owner.reserved_channels() == frozenset()

    asyncio.run(scenario())


def test_run_manager_shutdown_reaps_direct_xl_rejects_new_admission_and_keeps_unconfirmed_bridge(
    tmp_path: Path, monkeypatch,
):
    from types import SimpleNamespace
    from vehicle_sil_gui import direct_xl_process as delivery
    from vehicle_sil_gui.direct_xl import DirectXlRow

    children = []

    class StubDirectChild:
        def __init__(self, pid: int):
            self.pid = pid
            self.stdout = asyncio.StreamReader()
            self.stderr = asyncio.StreamReader()
            self.exit = asyncio.Event()
            self.stop = asyncio.Event()
            self.stdin = SimpleNamespace(close=self._on_stop)
            self.returncode = None

        def _on_stop(self) -> None:
            self.stop.set()
            asyncio.get_running_loop().call_soon(self.finish, 0)

        async def wait(self) -> int:
            await self.exit.wait()
            assert self.returncode is not None
            return self.returncode

        def finish(self, code: int = 0) -> None:
            if self.returncode is None:
                self.returncode = code
                self.exit.set()
                self.stdout.feed_eof()
                self.stderr.feed_eof()

    async def kill_bounded(proc, timeout_s):
        return delivery.kill_tree(proc)

    monkeypatch.setattr(delivery, "kill_tree_bounded", kill_bounded)
    monkeypatch.setattr(delivery, "kill_tree", lambda proc: False)
    monkeypatch.setattr(delivery, "os_process_gone", lambda proc: proc.returncode is not None)

    async def spawner(argv, cwd, stdin, no_window):
        proc = StubDirectChild(4100 + len(children))
        children.append(proc)
        proc.stdout.feed_data(b"vector-xl-ready\n")
        return proc

    async def scenario() -> None:
        owner = DirectXlOwner(
            instance="srv",
            spawner=spawner,
            use_stdin_eof_stop=True,
            participant_stop_timeout_ms=500,
        )
        manager, configs, _runtime, _cfg = _make_harness(tmp_path, resident=None, xl_owner=owner)
        try:
            direct_sel = DirectXlSelection("virtual:1", "virtual", 1, 100, 0, 1, 0, "list")
            bridge_sel = DirectXlSelection("virtual:2", "virtual", 2, 100, 0, 2, 1, "list")
            other_sel = DirectXlSelection("physical:1", "physical", 1, 200, 1, 9, 0, "list")
            accepted = owner.start(DirectXlRow("Diag"), "/fake/diag_xl", direct_sel)
            assert await accepted.wait_ready(1.0)
            batch = owner.reserve_bridge([bridge_sel])
            assert owner.active_pids() == [4100]

            # begin_shutdown immediately blocks new direct/bridge admission and delivers polite stop.
            assert manager.begin_shutdown() is True
            assert owner.is_closing is True
            assert children[0].stop.is_set()
            with pytest.raises(Refused) as direct_exc:
                owner.start(DirectXlRow("Diag2"), "/fake/diag_xl", other_sel)
            assert (direct_exc.value.status, direct_exc.value.code) == (503, "shutting-down")
            with pytest.raises(Refused) as bridge_exc:
                owner.reserve_bridge([other_sel])
            assert (bridge_exc.value.status, bridge_exc.value.code) == (503, "shutting-down")

            await manager.shutdown_runtime()
            assert owner.targets() == ()
            assert owner.active_pids() == []
            settled = owner.last_settled(accepted.target)
            assert settled is not None and settled.released is True and settled.terminal_reason == "stopped"
            # Adjacent path: unconfirmed bridge stays reserved across shutdown until explicitly settled.
            assert owner.reserved_channels() == frozenset({bridge_sel.channel_key})
            assert owner.settle_bridge(batch, children_reaped=True) is True
            assert owner.reserved_channels() == frozenset()
        finally:
            await configs.cleanup()

    asyncio.run(scenario())


@pytest.mark.parametrize("delivered", [False, True])
def test_run_manager_hurry_warn_and_kill_all_cover_direct_xl(tmp_path: Path, monkeypatch, caplog, delivered):
    from types import SimpleNamespace
    from vehicle_sil_gui import direct_xl_process as delivery
    from vehicle_sil_gui.direct_xl import DirectXlRow

    killed = []
    children = []

    class StuckDirectChild:
        def __init__(self, pid: int):
            self.pid = pid
            self.stdout = asyncio.StreamReader()
            self.stderr = asyncio.StreamReader()
            self.exit = asyncio.Event()
            self.stop = asyncio.Event()
            self.stdin = SimpleNamespace(close=self.stop.set)
            self.returncode = None

        async def wait(self) -> int:
            await self.exit.wait()
            assert self.returncode is not None
            return self.returncode

        def finish(self, code: int = -9) -> None:
            if self.returncode is None:
                self.returncode = code
                self.exit.set()
                self.stdout.feed_eof()
                self.stderr.feed_eof()

    def fake_kill(proc) -> bool:
        killed.append(proc.pid)
        return delivered

    async def fake_kill_bounded(proc, timeout_s):
        return fake_kill(proc)

    monkeypatch.setattr(delivery, "kill_tree", fake_kill)
    monkeypatch.setattr(delivery, "kill_tree_bounded", fake_kill_bounded)
    monkeypatch.setattr(delivery, "os_process_gone", lambda proc: proc.returncode is not None)

    async def spawner(argv, cwd, stdin, no_window):
        proc = StuckDirectChild(5200 + len(children))
        children.append(proc)
        proc.stdout.feed_data(b"vector-xl-ready\n")
        return proc

    async def scenario() -> None:
        owner = DirectXlOwner(
            instance="srv",
            spawner=spawner,
            use_stdin_eof_stop=True,
            participant_stop_timeout_ms=60_000,
            kill_wait_s=0.05,
        )
        manager, configs, _runtime, _cfg = _make_harness(tmp_path, resident=None, xl_owner=owner)
        try:
            sel = DirectXlSelection("virtual:1", "virtual", 1, 100, 0, 1, 0, "list")
            accepted = owner.start(DirectXlRow("Diag"), "/fake/diag_xl", sel)
            assert await accepted.wait_ready(1.0)

            assert manager.begin_shutdown() is True
            assert children[0].stop.is_set()
            assert killed == []

            # Second begin_shutdown (hurry) cuts grace to 0 and escalates immediately during shutdown_runtime.
            assert manager.begin_shutdown() is False
            await asyncio.wait_for(manager.shutdown_runtime(), 2)
            assert 5200 in killed
            assert owner.active_pids() == [5200]
            assert owner.reserved_channels() == frozenset({sel.channel_key})

            with caplog.at_level("WARNING", logger="vehicle_sil_gui"):
                manager.warn_active_pids()
            assert any("5200" in rec.getMessage() for rec in caplog.records)

            # kill_all forwards to xl_owner and preserves killed phase.
            before_kills = len(killed)
            manager.kill_all()
            assert len(killed) > before_kills
            assert owner._killed_all is True

            # Late child exit still reaps and releases cleanly.
            children[0].finish(-9)
            await accepted.wait_closed(1.0)
            assert owner.active_pids() == []
            assert owner.reserved_channels() == frozenset()
        finally:
            await configs.cleanup()

    asyncio.run(scenario())
