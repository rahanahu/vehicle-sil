"""Local StartPeer translation with generated messages and no live transport."""

import asyncio
import hashlib
from concurrent.futures import Future
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fake_control import load
from vehicle_sil_gui._local_peer import LocalPeerSelection, build_local_peer_start
from vehicle_sil_gui.config_service import ConfigService, _canonical_inputs_path
from vehicle_sil_gui.contracts import PeerStartRequest
from vehicle_sil_gui.control import GrpcSource, Library
from vehicle_sil_gui.run_manager import RunManager
from vehicle_sil_gui.variables_state import READY
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.run_sink import Run
from vehicle_sil_gui.runtime_handle import ServeRunHandle, _Resident


@pytest.fixture
def selection(tmp_path: Path):
    grpc, pb, _ = load()
    config = ConfigService(tmp_path, Launcher(tmp_path / "unused"))
    path = tmp_path / "device.yaml"
    path.write_text("version: 1", encoding="utf-8")
    version = asyncio.run(config.read_version(path.name))
    assert version is not None
    source = GrpcSource(Library(Mock(), pb, Mock()), "unused", "test-token", run_id="launcher-run")
    source._grpc = grpc
    run = Run(SimpleNamespace(id="screen-id"), SimpleNamespace(run_id="launcher-run"),
              SimpleNamespace(source=source, closed=False), token="test-token")
    ping = pb.PingReply(run="launcher-run", features=["peer-control-v1", "local-peer-start-v1", "local-peer-prepare-v1"])
    args = dict(selection_id="picked", approved=version, file=path.name, sha256=version.sha256, peer="diagnostic",
                assignments={"can0": "vehicle"}, initial_inputs=[], timeout_ms=500)
    return run, source, ping, args


def test_local_start_pins_the_explicit_definition_on_each_request(selection):
    run, source, ping, args = selection
    first = build_local_peer_start(run, source, ping, **args)
    wire = source._pb.StartPeerRequest.FromString(first.SerializeToString())
    assert wire.peer == "" and wire.timeout_ms == 500
    assert wire.local_definition.selection_id == "picked"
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
        (ping.run, ["peer-control-v1", "local-peer-start-v1"], "launcher-unsupported"),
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
    run.session = SimpleNamespace(
        id="screen-id", staged=False, discarded=False, phase="running", state="running",
        launcher_running=True, stop="none", result=None, launcher_state=None, scenario=None,
    )
    run.variables.state = READY
    run.variables.kept_inputs_snapshot = lambda: {}
    run.variables.peers = {}
    manager = RunManager(instance="screen", launcher=Mock(), configs=Mock(), runtime=Mock(), source_factory=Mock())
    manager.current = run
    local = LocalPeerSelection(args["approved"], args["file"], args["sha256"], args["assignments"], "picked")
    req = PeerStartRequest(instance="screen", peer="diagnostic", initial_inputs={"rpm": 17})
    ping_call = source._stub.Ping.future
    start_call = source._stub.StartPeer.future

    def completed(value):
        f = Future()
        if isinstance(value, Exception):
            f.set_exception(value)
        else:
            f.set_result(value)
        return f

    def start():
        return asyncio.run(manager.start_peer("screen-id", req, local=local))

    resident.hello["features"] = ["expect-xl-v1"]
    with pytest.raises(Refused) as exc:
        start()
    assert exc.value.code == "launcher-unsupported" and exc.value.detail == {"mutated": False}
    ping_call.assert_not_called()
    start_call.assert_not_called()
    resident.hello["features"] = ["gui-operator-v1"]
    original_session = run.session
    reply = source._pb.StartPeerReply(peer="diagnostic", connection_id=7, incarnation="second")
    for change in ("instance", "session", "same-id", "run", "source", "handle", "credentials", "capability", "stop"):
        def interrupted(*_, **kwargs):
            if change == "instance":
                manager.instance = "other"
            if change == "session":
                run.session.id = "other"
            if change == "same-id":
                run.session = SimpleNamespace(**vars(original_session))
            if change == "run":
                manager.current = replace(run)
            if change == "source":
                run.variables.source = Mock()
            if change == "handle":
                run.handle._run_id = "other"
            if change == "credentials":
                run.token = None
            if change == "capability":
                return completed(source._pb.PingReply(run=ping.run, features=["peer-control-v1"]))
            if change == "stop":
                run.session.phase = "stopping"
            return completed(ping)

        ping_call.side_effect = interrupted
        with pytest.raises(Refused) as exc:
            start()
        assert exc.value.detail["mutated"] is False
        start_call.assert_not_called()
        ping_call.assert_called_once()
        ping_call.reset_mock()
        manager.instance, manager.current = "screen", run
        run.session, run.token = original_session, resident.token
        run.session.id, run.session.phase = "screen-id", "running"
        run.variables.source, run.handle._run_id = source, ping.run

        def accepted(*_, **kwargs):
            args["assignments"]["can0"] = "changed"
            req.initial_inputs["rpm"] = 42
            return completed(ping)

        args["assignments"]["can0"] = "vehicle"
        req.initial_inputs["rpm"] = 17
        ping_call.side_effect = accepted
        start_call.return_value = completed(reply)
        assert start() == {"instance": "screen", "run_id": "screen-id", "peer": "diagnostic",
                           "connection_id": 7, "incarnation": "second"}
        ping_call.assert_called_once()
        start_call.assert_called_once()
        sent = start_call.call_args.args[0]
        assert sent.local_definition.assignments[0].simulation_bus == "vehicle"
        assert sent.initial_inputs[0].value.i == 17
        assert start_call.call_args.kwargs["metadata"] == ping_call.call_args.kwargs["metadata"] == source._metadata
        ping_call.reset_mock()
        start_call.reset_mock()

    ping_call.side_effect = None
    ping_call.return_value = completed(ping)
    with pytest.raises(Refused) as exc:
        asyncio.run(manager.start_peer("screen-id", req, local=replace(local, sha256="0" * 64)))
    assert exc.value.code == "peer-version-mismatch" and exc.value.detail["mutated"] is False
    start_call.assert_not_called()

    # Before dispatch a lost Ping cannot have changed the Run. After sending
    # StartPeer we cannot know whether the mutation succeeded and must not retry.
    ping_call.return_value = completed(RuntimeError("lost Ping"))
    with pytest.raises(Refused) as exc:
        start()
    assert exc.value.detail["mutated"] is False
    start_call.assert_not_called()
    ping_call.return_value = completed(ping)
    start_call.return_value = completed(RuntimeError("lost reply"))
    with pytest.raises(Refused) as exc:
        start()
    assert exc.value.detail["mutated"] is True
    start_call.assert_called_once()
    start_call.return_value = completed(reply)
    assert start()["connection_id"] == 7
    assert start_call.call_count == 2

    # Registered starts still use the same transport without a local definition.
    ping_call.return_value = completed(source._pb.PingReply(run=ping.run, features=["peer-control-v1"]))
    assert asyncio.run(manager.start_peer("screen-id", req))["connection_id"] == 7
    registered = start_call.call_args.args[0]
    assert registered.peer == req.peer and not registered.HasField("local_definition")


@pytest.mark.parametrize("lost_reply", [False, True])
def test_http_selections_require_a_fresh_approved_version_and_explicit_ports(selection, tmp_path, lost_reply):
    from vehicle_sil_gui.contracts.requests import PeerAttachRequest, PeerDefinitionsRequest, PeerPrepareRequest

    run, source, ping, args = selection
    resident = _Resident("sim.yaml", Mock(returncode=None), None, run.token)
    resident.proc.stdin.is_closing.return_value = False
    resident.hello = {"vehicle_sil_events": 4, "launcher": "child", "features": ["gui-operator-v1"]}
    resident.execution_status = {"instance": "child", "status_rev": 1, "launcher_state": "running"}
    resident.status_rev = 1
    run.handle = ServeRunHandle(resident, command_id=1, on_finished=Mock())
    run.handle._run_id = ping.run
    resident.current_run = run.handle
    run.session = SimpleNamespace(id="screen-id", staged=False, discarded=False, phase="running",
                                  state="running", launcher_running=True, stop="none", result=None,
                                  launcher_state=None, scenario=None)
    run.variables.state = READY
    run.variables.kept_inputs_snapshot = lambda: {}
    run.variables.peers = {}
    config = ConfigService(tmp_path, Launcher(tmp_path / "unused"))
    manager = RunManager(instance="screen", launcher=Mock(), configs=config, runtime=Mock(), source_factory=Mock())
    manager.current = run
    path = tmp_path / "peer.yaml"
    path.write_text("vehicle_sil_peer: 1\n", encoding="utf-8")
    (tmp_path / ".hidden.yaml").write_text("vehicle_sil_peer: 1\n", encoding="utf-8")

    def completed(message):
        f = Future()
        f.set_result(message)
        return f

    def call(model, disconnected=lambda: False, **kwargs):
        return asyncio.run(manager.local_peer("screen-id", model(instance="screen", **kwargs),
                                              is_disconnected=disconnected))

    source._stub.Ping.future.side_effect = lambda *a, **kw: completed(ping)
    discovery = source._stub.PreparePeer.future
    start = source._stub.StartPeer.future
    reply = source._pb.PreparePeerReply(peer="Diag", selection_id="first")
    reply.ports.add(executable_port="Port", candidate_buses=["CAN0"])
    discovery.side_effect = lambda *a, **kw: completed(reply)
    start.return_value = completed(source._pb.StartPeerReply(peer="Diag", connection_id=2, incarnation="test"))
    path.write_text("# vehicle_sil_simulation\n#" + "x" * 4096 + '\n"vehicle_sil_\\x70eer": 1\n', encoding="utf-8")
    (tmp_path / "note.yaml").write_text("# vehicle_sil_peer\n", encoding="utf-8")
    first, = call(PeerDefinitionsRequest)["definitions"]
    assert first["file"] == "peer.yaml" and not first["saved"]
    discovery.assert_not_called()
    path.write_text("vehicle_sil_peer: 1\n# changed", encoding="utf-8")
    with pytest.raises(Refused, match="select"):
        call(PeerPrepareRequest, definition_id=first["definition_id"], sha256=first["sha256"])
    discovery.assert_not_called()
    current, = call(PeerDefinitionsRequest)["definitions"]
    request = {key: current[key] for key in ("definition_id", "sha256")}
    ping_calls = source._stub.Ping.future
    before = ping_calls.call_count
    with pytest.raises(Refused, match="interrupted"):
        call(PeerPrepareRequest, disconnected=lambda: ping_calls.call_count > before, **request)
    discovery.assert_not_called()
    assert call(PeerPrepareRequest, **request)["ports"] == {"Port": ["CAN0"]}
    assert not manager._local_peers[run].saved
    with pytest.raises(Refused):
        call(PeerAttachRequest, selection_id="first", assignments={"Port": "unknown"})
    start.assert_not_called()
    reply.selection_id = "second"
    call(PeerPrepareRequest, **request)
    attach = dict(selection_id="second", assignments={"Port": "CAN0"})
    before = ping_calls.call_count
    with pytest.raises(Refused, match="interrupted"):
        call(PeerAttachRequest, disconnected=lambda: ping_calls.call_count > before, **attach)
    start.assert_not_called()
    call(PeerPrepareRequest, **request)
    if lost_reply:
        class Deadline(source._grpc.RpcError):
            def code(self):
                return source._grpc.StatusCode.DEADLINE_EXCEEDED

            def details(self):
                return "lost"

            def trailing_metadata(self):
                return ()

        failed = Future()
        failed.set_exception(Deadline())
        start.return_value = failed
        with pytest.raises(Refused, match="lost") as outcome:
            call(PeerAttachRequest, **attach)
        assert outcome.value.status == 504 and outcome.value.detail["mutated"]
        path.unlink()
        ping.accepted_local_definitions.append("unrelated")
        assert call(PeerDefinitionsRequest)["definitions"] == []
        identity = f"{_canonical_inputs_path(path)}\n{current['sha256']}"
        ping.accepted_local_definitions.append(hashlib.sha256(identity.encode()).hexdigest())
    else:
        assert call(PeerAttachRequest, **attach)["peer"] == "Diag"
    with pytest.raises(Refused):
        call(PeerAttachRequest, **attach)
    start.assert_called_once()
    assert start.call_args.args[0].local_definition.selection_id == "second"
    path.unlink(missing_ok=True)
    saved, = call(PeerDefinitionsRequest)["definitions"]
    assert saved["saved"] and saved["sha256"] == current["sha256"]
    with pytest.raises(Refused):
        call(PeerPrepareRequest, **request)
    call(PeerPrepareRequest, definition_id=saved["definition_id"], sha256=saved["sha256"])
    assert discovery.call_args.args[0].saved
    start.assert_called_once()


def _make_local_peer_harness(selection, tmp_path: Path):
    from vehicle_sil_gui.contracts.requests import PeerAttachRequest, PeerDefinitionsRequest, PeerPrepareRequest

    run, source, ping, _ = selection
    resident = _Resident("sim.yaml", Mock(returncode=None), None, run.token)
    resident.proc.stdin.is_closing.return_value = False
    resident.hello = {"vehicle_sil_events": 4, "launcher": "child", "features": ["gui-operator-v1"]}
    resident.execution_status = {"instance": "child", "status_rev": 1, "launcher_state": "running"}
    resident.status_rev = 1
    run.handle = ServeRunHandle(resident, command_id=1, on_finished=Mock())
    run.handle._run_id = ping.run
    resident.current_run = run.handle
    run.session = SimpleNamespace(
        id="screen-id", staged=False, discarded=False, phase="running", state="running",
        launcher_running=True, stop="none", result=None, launcher_state=None, scenario=None,
    )
    run.variables.state = READY
    run.variables.kept_inputs_snapshot = lambda: {}
    run.variables.peers = {}
    config = ConfigService(tmp_path, Launcher(tmp_path / "unused"))
    manager = RunManager(instance="screen", launcher=Mock(), configs=config, runtime=Mock(), source_factory=Mock())
    manager.current = run

    selections: dict[str, tuple[str, str, str]] = {}
    sent: list[tuple[str, str]] = []
    seq = 0

    def done(value):
        f = Future()
        if isinstance(value, Exception):
            f.set_exception(value)
        else:
            f.set_result(value)
        return f

    def receipt_of(resolved_path: str, sha256: str) -> str:
        return hashlib.sha256(f"{resolved_path}\n{sha256}".encode()).hexdigest()

    def prepare_rpc(req, **_kw):
        nonlocal seq
        seq += 1
        receipt = receipt_of(req.resolved_path, req.sha256)
        assert req.saved == (receipt in ping.accepted_local_definitions)
        peer = Path(req.resolved_path).stem
        reply = source._pb.PreparePeerReply(peer=peer, selection_id=f"pick-{seq}")
        for port in ("P", "Q"):
            reply.ports.add(executable_port=port, candidate_buses=["CAN0", "CAN1"])
        selections[req.resolved_path] = (reply.selection_id, peer, req.sha256)
        return done(reply)

    def start_rpc(req, **_kw):
        d = req.local_definition
        assert not req.peer
        assert selections.pop(d.resolved_path) == (d.selection_id, d.peer, d.sha256)
        assert {a.executable_port: a.simulation_bus for a in d.assignments} == {"P": "CAN0", "Q": "CAN1"}
        sent.append((d.peer, d.resolved_path))
        receipt = receipt_of(d.resolved_path, d.sha256)
        if receipt not in ping.accepted_local_definitions:
            ping.accepted_local_definitions.append(receipt)
        return done(source._pb.StartPeerReply(
            peer=d.peer, connection_id=len(sent) + 1, incarnation=f"boot{len(sent) + 1}",
        ))

    source._stub.Ping.future.side_effect = lambda *_a, **_kw: done(ping)
    source._stub.PreparePeer.future.side_effect = prepare_rpc
    source._stub.StartPeer.future.side_effect = start_rpc

    async def rows():
        return (await manager.local_peer("screen-id", PeerDefinitionsRequest(instance="screen")))["definitions"]

    async def pick(row):
        return (await manager.local_peer(
            "screen-id", PeerPrepareRequest(instance="screen", definition_id=row["definition_id"], sha256=row["sha256"]),
        ))["selection_id"]

    async def join(selection_id: str):
        return await manager.local_peer(
            "screen-id",
            PeerAttachRequest(instance="screen", selection_id=selection_id, assignments={"P": "CAN0", "Q": "CAN1"}),
        )

    return SimpleNamespace(
        root=tmp_path, ping=ping, source=source, manager=manager,
        done=done, start_rpc=start_rpc, sent=sent, rows=rows, pick=pick, join=join,
    )


def _symlink_or_skip(link: Path, target: Path) -> None:
    link.unlink(missing_ok=True)
    try:
        link.symlink_to(target)
    except OSError as exc:
        pytest.skip(f"symlinks are unavailable in this environment: {exc}")


@pytest.mark.parametrize("mode", ["sequential", "late_reply", "missing_reply", "both_missing", "distinct_names"])
def test_same_display_name_preserves_both_saved_origins_across_deletion_and_rejoin(selection, tmp_path: Path, mode: str):
    """Two distinct resolved targets sharing a display name must both remain saved, stoppable and rejoinable."""
    h = _make_local_peer_harness(selection, tmp_path)
    a = tmp_path / "A.yaml"
    b = tmp_path / "B.yaml"
    a.write_text("vehicle_sil_peer: 1\nname: A\ncommand: [diag]\n", encoding="utf-8")
    b.write_text("vehicle_sil_peer: 1\nname: B\ncommand: [diag]\n", encoding="utf-8")
    alias = tmp_path / "current.yaml"
    _symlink_or_skip(alias, a)

    async def scenario() -> None:
        async def row_for(name: str):
            return next(r for r in await h.rows() if r["file"] == name and not r["saved"])

        if mode == "sequential":
            row_a = await row_for(alias.name)
            first = await h.pick(row_a)
            _symlink_or_skip(alias, b)
            row_b = await row_for(alias.name)
            second = await h.pick(row_b)
            assert (await h.join(second))["peer"] == "B"
            _symlink_or_skip(alias, a)
            assert (await h.join(first))["peer"] == "A"
            expected_files = {"A": alias.name, "B": alias.name}
        elif mode == "both_missing":
            first = await h.pick(await row_for(alias.name))
            _symlink_or_skip(alias, b)
            second = await h.pick(await row_for(alias.name))

            def lose_after_accept(req, **kw):
                h.start_rpc(req, **kw).result()
                return h.done(RuntimeError("reply lost after acceptance"))

            h.source._stub.StartPeer.future.side_effect = lose_after_accept
            with pytest.raises(Refused) as err_b:
                await h.join(second)
            assert err_b.value.status == 502 and err_b.value.detail["mutated"]
            _symlink_or_skip(alias, a)
            with pytest.raises(Refused) as err_a:
                await h.join(first)
            assert err_a.value.status == 502 and err_a.value.detail["mutated"]
            h.source._stub.StartPeer.future.side_effect = h.start_rpc
            expected_files = {"A": alias.name, "B": alias.name}
        else:
            first = await h.pick(await row_for(alias.name))
            hold: Future = Future()
            accepted = asyncio.Event()
            first_reply = {}

            def delay(req, **kw):
                first_reply["value"] = h.start_rpc(req, **kw).result()
                accepted.set()
                return hold

            h.source._stub.StartPeer.future.side_effect = delay
            task = asyncio.create_task(h.join(first))
            await accepted.wait()
            _symlink_or_skip(alias, b)
            second_name = b.name if mode == "distinct_names" else alias.name
            second = await h.pick(await row_for(second_name))
            if mode == "missing_reply":
                hold.set_exception(RuntimeError("reply lost after acceptance"))
                with pytest.raises(Refused) as err:
                    await task
                assert err.value.status == 502 and err.value.detail["mutated"]
            else:
                hold.set_result(first_reply["value"])
                assert (await task)["peer"] == "A"
            h.source._stub.StartPeer.future.side_effect = h.start_rpc
            assert (await h.join(second))["peer"] == "B"
            expected_files = {"A": alias.name, "B": second_name}

        assert len(h.ping.accepted_local_definitions) == 2
        before = await h.rows()
        assert {(r["peer"], r["file"], r["saved"]) for r in before} == {
            ("A", expected_files["A"], True),
            ("B", expected_files["B"], True),
        }
        ids_before = {r["peer"]: r["definition_id"] for r in before}
        assert len(set(ids_before.values())) == 2

        for path in (alias, a, b):
            path.unlink()

        after = await h.rows()
        assert {(r["peer"], r["file"], r["saved"]) for r in after} == {
            ("A", expected_files["A"], True),
            ("B", expected_files["B"], True),
        }
        assert {r["peer"]: r["definition_id"] for r in after} == ids_before

        for row in after:
            rejoin_id = await h.pick(row)
            rejoined = await h.join(rejoin_id)
            assert rejoined["peer"] == row["peer"]

    asyncio.run(scenario())


def test_same_display_name_allows_new_unsaved_target_after_first_is_saved(selection, tmp_path: Path):
    """After saving current.yaml -> A.yaml, retargeting current.yaml -> B.yaml must list and attach B cleanly."""
    h = _make_local_peer_harness(selection, tmp_path)
    a = tmp_path / "A.yaml"
    b = tmp_path / "B.yaml"
    a.write_text("vehicle_sil_peer: 1\nname: A\ncommand: [diag]\n", encoding="utf-8")
    b.write_text("vehicle_sil_peer: 1\nname: B\ncommand: [diag]\n", encoding="utf-8")
    alias = tmp_path / "current.yaml"
    _symlink_or_skip(alias, a)

    async def scenario() -> None:
        first_row = next(r for r in await h.rows() if r["file"] == alias.name)
        assert (await h.join(await h.pick(first_row)))["peer"] == "A"

        _symlink_or_skip(alias, b)
        listed = await h.rows()
        assert any(r["file"] == alias.name and r["saved"] and r["peer"] == "A" for r in listed)
        assert not any(r["file"] == a.name and not r["saved"] for r in listed)
        unsaved_alias = next(r for r in listed if r["file"] == alias.name and not r["saved"])
        assert unsaved_alias["peer"] is None and unsaved_alias["sha256"] != first_row["sha256"]

        assert (await h.join(await h.pick(unsaved_alias)))["peer"] == "B"

        for path in (alias, a, b):
            path.unlink()
        final_rows = await h.rows()
        assert {(r["peer"], r["file"], r["saved"]) for r in final_rows} == {
            ("A", alias.name, True),
            ("B", alias.name, True),
        }

    asyncio.run(scenario())
