"""Local StartPeer translation with generated messages and no live transport."""

import asyncio
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fake_control import load
from vehicle_sil_gui._local_peer import build_local_peer_start, prepare_local_peer_start
from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path
from vehicle_sil_gui.control import GrpcSource, Library
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.run_sink import Run
from vehicle_sil_gui.runtime_handle import ServeRunHandle, _Resident


@pytest.fixture
def selection(tmp_path: Path):
    _, pb, _ = load()
    config = ConfigService(tmp_path, Launcher(tmp_path / "unused"))
    path = tmp_path / "device.yaml"
    path.write_text("version: 1", encoding="utf-8")
    version = asyncio.run(config.read_version(path.name))
    assert version is not None
    source = GrpcSource(Library(Mock(), pb, Mock()), "unused", "test-token", run_id="launcher-run")
    run = Run(SimpleNamespace(id="screen-id"), SimpleNamespace(run_id="launcher-run"),
              SimpleNamespace(source=source, closed=False), token="test-token")
    ping = pb.PingReply(run="launcher-run", features=["peer-control-v1", "local-peer-start-v1"])
    args = dict(approved=version, file=path.name, sha256=version.sha256, peer="diagnostic",
                assignments={"can0": "vehicle"}, initial_inputs=[], timeout_ms=500)
    return run, source, ping, args


def test_local_start_pins_the_explicit_definition_on_each_request(selection):
    run, source, ping, args = selection
    first = build_local_peer_start(run, source, ping, **args)
    wire = source._pb.StartPeerRequest.FromString(first.SerializeToString())
    assert wire.peer == "" and wire.timeout_ms == 500
    assert wire.local_definition.peer == "diagnostic"
    assert wire.local_definition.resolved_path == _canonical_inputs_path(args["approved"].resolved_path)
    assert wire.local_definition.sha256 == args["sha256"]
    args["assignments"]["can0"] = "other"
    second = build_local_peer_start(run, source, ping, **args)
    assert first == wire
    assert [(a.executable_port, a.simulation_bus) for a in wire.local_definition.assignments] == [("can0", "vehicle")]
    assert second.local_definition.assignments[0].simulation_bus == "other"
    source._stub.StartPeer.assert_not_called()


@pytest.mark.parametrize("change, code", [
    ({"approved": None}, "peer-version-mismatch"),
    ({"file": "other.yaml"}, "peer-version-mismatch"),
    ({"sha256": "0" * 64}, "peer-version-mismatch"),
    ({"peer": ""}, "invalid-field"),
    ({"assignments": {}}, "invalid-field"),
    ({"assignments": {"": "vehicle"}}, "invalid-field"),
    ({"assignments": {"can0": ""}}, "invalid-field"),
])
def test_invalid_selection_never_falls_back_to_registered_start(selection, change, code):
    run, source, ping, args = selection
    with pytest.raises(Refused) as exc:
        build_local_peer_start(run, source, ping, **(args | change))
    assert exc.value.code == code and exc.value.detail == {"mutated": False}
    assert build_local_peer_start(run, source, ping, **args).HasField("local_definition")
    source._stub.StartPeer.assert_not_called()


def test_restart_rechecks_the_source_credentials_run_and_capabilities(selection, monkeypatch):
    run, source, ping, args = selection
    first = build_local_peer_start(run, source, ping, **args)
    for obj, key, value, code in (
        (run.variables, "source", object(), "run-changed"),
        (run.variables, "closed", True, "run-changed"),
        (source, "_closed", True, "run-changed"),
        (run.handle, "run_id", "new-run", "run-changed"),
        (run, "token", None, "not-authorized"),
        (run, "token", "another-token", "not-authorized"),
        (source, "_metadata", source._metadata[:1], "not-authorized"),
        (source, "_pb", SimpleNamespace(StartPeerRequest=object), "launcher-unsupported"),
        (source, "_stub", SimpleNamespace(), "launcher-unsupported"),
    ):
        with monkeypatch.context() as patch:
            patch.setattr(obj, key, value)
            with pytest.raises(Refused) as exc:
                build_local_peer_start(run, source, ping, **args)
            assert exc.value.code == code and exc.value.detail == {"mutated": False}
        assert build_local_peer_start(run, source, ping, **args) == first
    for run_id, features, code in (
        (run.session.id, ping.features, "run-changed"),
        (ping.run, [], "launcher-unsupported"),
        (ping.run, ["peer-control-v1"], "launcher-unsupported"),
        (ping.run, ["local-peer-start-v1"], "launcher-unsupported"),
    ):
        old = source._pb.PingReply(run=run_id, features=features)
        with pytest.raises(Refused) as exc:
            build_local_peer_start(run, source, old, **args)
        assert exc.value.code == code and exc.value.detail == {"mutated": False}
        assert build_local_peer_start(run, source, ping, **args) == first
    source._stub.StartPeer.assert_not_called()


def test_ping_is_bound_to_the_original_selection_and_checked_again_before_start(selection):
    run, source, ping, args = selection
    resident = _Resident("sim.yaml", Mock(returncode=None), None, run.token)
    resident.proc.stdin.is_closing.return_value = False
    resident.hello = {"vehicle_sil_events": 4, "launcher": "child", "features": ["gui-operator-v1"]}
    resident.execution_status = {"instance": "child", "status_rev": 1, "launcher_state": "running"}
    resident.status_rev = 1
    run.handle = ServeRunHandle(resident, command_id=1, on_finished=Mock())
    run.handle._run_id = ping.run
    resident.current_run = run.handle
    args.pop("timeout_ms")
    current = run
    instance = "screen"

    def resolve(session_id, expected_instance, action):
        assert action == "start_peer"
        if instance != expected_instance or current.session.id != session_id:
            raise Refused(409, "session-changed", "changed", {"mutated": False})
        return current, current.variables.source

    async def start():
        active, request = await prepare_local_peer_start(
            resolve, instance="screen", session_id="screen-id", deadline=asyncio.get_running_loop().time() + 5,
            **args,
        )
        active._stub.StartPeer(request)

    source._unary = AsyncMock()
    resident.hello["features"] = ["expect-xl-v1"]
    with pytest.raises(Refused) as exc:
        asyncio.run(start())
    assert exc.value.code == "launcher-unsupported" and exc.value.detail == {"mutated": False}
    source._unary.assert_not_awaited()
    source._stub.StartPeer.assert_not_called()
    resident.hello["features"] = ["gui-operator-v1"]
    original_session = run.session
    for change in ("instance", "session", "same-id", "run", "source", "handle", "credentials", "capability"):
        async def interrupted(*_):
            nonlocal current, instance
            if change == "instance":
                instance = "other"
            if change == "session":
                run.session.id = "other"
            if change == "same-id":
                run.session = SimpleNamespace(id="screen-id")
            if change == "run":
                current = replace(run)
            if change == "source":
                run.variables.source = Mock()
            if change == "handle":
                run.handle._run_id = "other"
            if change == "credentials":
                run.token = None
            if change == "capability":
                return source._pb.PingReply(run=ping.run, features=["peer-control-v1"])
            return ping

        source._unary = AsyncMock(side_effect=interrupted)
        with pytest.raises(Refused) as exc:
            asyncio.run(start())
        assert exc.value.detail == {"mutated": False}
        source._stub.StartPeer.assert_not_called()
        source._unary.assert_awaited_once()
        instance, current = "screen", run
        run.session, run.token = original_session, resident.token
        run.session.id, run.variables.source, run.handle._run_id = "screen-id", source, ping.run

        async def accepted(*_):
            args["assignments"]["can0"] = "changed"
            return ping

        args["assignments"]["can0"] = "vehicle"
        source._unary = AsyncMock(side_effect=accepted)
        asyncio.run(start())
        source._unary.assert_awaited_once()
        source._stub.StartPeer.assert_called_once()
        sent = source._stub.StartPeer.call_args.args[0]
        assert sent.local_definition.assignments[0].simulation_bus == "vehicle"
        source._stub.StartPeer.reset_mock()
