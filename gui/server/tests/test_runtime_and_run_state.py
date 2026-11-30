"""Focused unit tests for pure helpers in `runtime_protocol`, `run_state`, and `static.find_web_dir`."""

from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fake_runtime import FakeLauncher, FakeRuntime
from vehicle_sil_control.protocol import EVENTS_FORMAT

from vehicle_sil_gui import control, run_manager, run_state, runtime, runtime_protocol, static
from vehicle_sil_gui.allowed import RunFacts
from vehicle_sil_gui.config_service import ConfigService
from vehicle_sil_gui.contracts import StopSessionRequest
from vehicle_sil_gui.hub import Hub
from vehicle_sil_gui.launcher import NO_CONNECTION
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.run_manager import Run, RunManager
from vehicle_sil_gui.session import Session
from vehicle_sil_gui.source import PeerInfo
from vehicle_sil_gui.variables import Variables


def test_pure_helper_modules_do_not_import_asyncio_or_process() -> None:
    pkg_dir = Path(__file__).resolve().parents[1] / "src" / "vehicle_sil_gui"
    for mod_name in ("runtime_protocol", "run_state"):
        tree = ast.parse((pkg_dir / f"{mod_name}.py").read_text(encoding="utf-8"))
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imported.add(node.module.split(".")[0])
                else:
                    imported.update(alias.name for alias in node.names)
        assert not (imported & {"asyncio", "process", "subprocess"}), f"{mod_name} imported I/O modules: {imported}"


def test_runtime_and_run_manager_preserve_reexports() -> None:
    for sym in (
        "HotDecision",
        "ConfigInspection",
        "RunSpec",
        "RunSink",
        "RunHandle",
        "LauncherRuntime",
        "ServeRunHandle",
        "ServeRuntime",
        "_Resident",
        "parse_file_only_check",
        "parse_prepare_event",
        "_pre_launch_hot_guard",
        "_extract_execution_status",
        "_EXECUTION_STATUS_KEYS",
    ):
        assert hasattr(runtime, sym), f"missing runtime.{sym}"
    assert hasattr(runtime, "json")

    for sym in (
        "Run",
        "RunManager",
        "_RunSink",
        "_ResolvedRun",
        "_variables_ending",
        "_is_failed_run",
        "_expected_peers",
        "_first_finding_summary",
    ):
        assert hasattr(run_manager, sym), f"missing run_manager.{sym}"


def test_pre_launch_hot_guard_precedence() -> None:
    assert runtime_protocol.pre_launch_hot_guard(manual=(), trace_env=None) is None
    traced = runtime_protocol.pre_launch_hot_guard(manual=("EcuA",), trace_env="1")
    assert traced is not None and not traced.hot and traced.reason == "trace-enabled"
    manual_only = runtime_protocol.pre_launch_hot_guard(manual=("EcuA",), trace_env="")
    assert manual_only is not None and not manual_only.hot and manual_only.reason == "manual-participants"


def test_accept_execution_status_guards_and_deepcopy() -> None:
    base = {
        "instance": "inst-1",
        "status_rev": 2,
        "launcher_state": "running",
        "config": "sim.yaml",
        "active_run_id": "r-1",
        "run_state": {"rev": 1, "phase": "running"},
        "extra_ignored": "drop",
    }
    accepted = runtime_protocol.accept_execution_status(
        base, expected_instance="inst-1", current_rev=1, active_run_id="r-1",
    )
    assert accepted is not None
    rev, extracted = accepted
    assert rev == 2
    assert "extra_ignored" not in extracted
    base["run_state"]["phase"] = "mutated"
    assert extracted["run_state"]["phase"] == "running"

    # Reject instance mismatch, bool rev, stale rev, and active run mismatch.
    assert runtime_protocol.accept_execution_status(
        {**base, "instance": "other"}, expected_instance="inst-1", current_rev=1, active_run_id="r-1",
    ) is None
    assert runtime_protocol.accept_execution_status(
        {**base, "status_rev": True}, expected_instance="inst-1", current_rev=0, active_run_id=None,
    ) is None
    assert runtime_protocol.accept_execution_status(
        {**base, "status_rev": 1}, expected_instance="inst-1", current_rev=2, active_run_id="r-1",
    ) is None
    assert runtime_protocol.accept_execution_status(
        {**base, "active_run_id": "r-2"}, expected_instance="inst-1", current_rev=1, active_run_id="r-1",
    ) is None
    # Non-running snapshot while active run is in flight requires matching last_run_id unless settled.
    ready_other = {**base, "launcher_state": "ready", "active_run_id": None, "last_run_id": "r-0"}
    assert runtime_protocol.accept_execution_status(
        ready_other, expected_instance="inst-1", current_rev=1, active_run_id="r-1", settled=False,
    ) is None
    assert runtime_protocol.accept_execution_status(
        ready_other, expected_instance="inst-1", current_rev=1, active_run_id="r-1", settled=True,
    ) is not None


def test_next_run_state_and_track_event_seq_and_decode() -> None:
    status = {"run_state": {"rev": 3, "paused": False}}
    assert runtime_protocol.next_run_state(status, {"event": "state", "rev": 2}) is None
    assert runtime_protocol.next_run_state(status, {"event": "state", "rev": True}) is None
    updated = runtime_protocol.next_run_state(
        status, {"event": "state", "seq": 10, "t_ms": 50, "run": "r-1", "rev": 3, "paused": True},
    )
    assert updated == {"rev": 3, "paused": True}

    last, prob = runtime_protocol.track_event_seq(5, {"seq": 7}, has_current_run=True)
    assert last == 7 and prob is not None and prob[1] == "seq-gap" and "seq 6 " in prob[2]
    last, prob = runtime_protocol.track_event_seq(5, {"seq": 9}, has_current_run=True)
    assert last == 9 and prob is not None and "seq 6 to 8" in prob[2]
    last, prob = runtime_protocol.track_event_seq(5, {"seq": 9}, has_current_run=False)
    assert last == 9 and prob is None
    assert runtime_protocol.track_event_seq(5, {"seq": True}, has_current_run=True) == (5, None)
    assert runtime_protocol.track_event_seq(5, {"seq": -1}, has_current_run=True) == (5, None)

    assert runtime_protocol.events_format_problem({"vehicle_sil_events": EVENTS_FORMAT}) is None
    fmt_prob = runtime_protocol.events_format_problem({"vehicle_sil_events": EVENTS_FORMAT - 1})
    assert fmt_prob is not None and fmt_prob[1] == "events-format"
    assert runtime_protocol.extract_startup_error({"result": {"findings": [{"message": "bad cfg"}]}}) == "bad cfg"
    assert runtime_protocol.extract_startup_error({}) == "serve refused startup"

    assert runtime_protocol.decode_stdout_event('{"event":"hello","seq":0}') == ({"event": "hello", "seq": 0}, 25)
    assert runtime_protocol.decode_stdout_event('{"event":"x","v":NaN}') is None
    assert runtime_protocol.decode_stdout_event('{"no_event":1}') is None


def test_project_runtime_status_precedence() -> None:
    common = dict(
        resetting=False,
        resetting_config=None,
        spawning_config=None,
        preparing_config=None,
        resident_active=True,
        resident_execution_status={"launcher_state": "ready", "config": "a.yaml"},
        resident_config="a.yaml",
        cold_status=("b.yaml", "manual-participants", "manual"),
    )
    assert runtime_protocol.project_runtime_status(**common)["state"] == "ready"
    assert runtime_protocol.project_runtime_status(**{**common, "preparing_config": "p.yaml"}) == {
        "mode": "hot", "state": "preparing", "config": "p.yaml", "reason": None, "message": None,
    }
    assert runtime_protocol.project_runtime_status(**{**common, "spawning_config": "s.yaml", "preparing_config": "p.yaml"})["config"] == "s.yaml"
    assert runtime_protocol.project_runtime_status(**{**common, "resetting": True, "resetting_config": "r.yaml"})["state"] == "resetting"
    assert runtime_protocol.project_runtime_status(**{**common, "resident_active": False})["mode"] == "cold"
    assert runtime_protocol.project_runtime_status(**{**common, "resident_active": False, "cold_status": None})["state"] == "idle"


def test_run_state_intent_timeline_and_finding_helpers() -> None:
    assert not run_state.needs_run_metadata([], [], {"CAN1": NO_CONNECTION})
    assert run_state.needs_run_metadata([], [], {"CAN1": "vcan0"})
    assert run_state.needs_run_metadata(["EcuA"], [], {})

    assert run_state.should_record_timeline("sc.yaml", {})
    assert not run_state.should_record_timeline(None, {})
    assert run_state.should_record_timeline(None, {"record": ["sig"]})
    assert run_state.should_record_timeline(None, {"record_events": True})
    assert run_state.should_record_timeline(None, {"record_can": True})

    intent = {"variant": "v1", "disable": ["A"], "scenario": "old", "stop_at_ms": 500}
    built = run_state.build_session_intent(intent, "new.yaml")
    assert built["scenario"] == "new.yaml" and built["disable"] == ["A"] and built["disable"] is not intent["disable"]
    assert run_state.extract_preflight_timing(intent) == {"stop_at_ms": 500}

    assert run_state.extract_passed_check_names({"result": "usage", "participants": []}) is None
    assert run_state.extract_passed_check_names({"result": "passed", "participants": []}) == []
    assert run_state.extract_passed_check_names({"result": "passed", "participants": [{"name": "A"}]}) == ["A"]
    # The check of a run result has no participants: it says nothing of the names
    assert run_state.extract_passed_check_names({"result": "passed", "findings": []}) is None

    long_msg = "x" * 260
    summary = run_state.first_finding_summary([
        {"severity": "warning", "message": "warn"},
        {"severity": "error", "file": "sim.yaml", "line": 12, "message": long_msg},
        {"severity": "error", "message": "second"},
    ])
    assert summary.startswith("sim.yaml:12: ") and summary.endswith("... (+1 more)")
    assert run_state.first_finding_summary([{"severity": "error", "line": True, "message": "bool line"}]) == "bool line"


def test_run_state_stop_time_write_and_control_validators() -> None:
    req = StopSessionRequest(instance="inst-1", run_id="inst-1-1", force=False)
    run_state.validate_stop_target(req, instance="inst-1", starting=False, current_run_id="inst-1-1")
    with pytest.raises(Refused) as exc:
        run_state.validate_stop_target(req, instance="inst-2", starting=False, current_run_id="inst-1-1")
    assert (exc.value.status, exc.value.code) == (409, "session-changed")

    assert run_state.can_request_stop(RunFacts(running=True, stoppable=True, stop="none"), force=False)
    assert not run_state.can_request_stop(RunFacts(running=True, stoppable=True, stop="requested"), force=False)
    assert run_state.can_request_stop(RunFacts(running=True, stoppable=True, stop="requested"), force=True)
    assert not run_state.can_request_stop(RunFacts(running=True, stoppable=True, stop="forced"), force=True)

    cmd = run_state.validate_time_command(
        {"command": "pause", "run_id": "inst-1-1", "instance": "inst-1"},
        instance="inst-1", starting=False, current_run_id="inst-1-1",
        session_state="running", launcher_running=True, can_send=True, launcher_state=None,
    )
    assert cmd == {"command": "pause"}

    # Missing instance on write is 400 invalid-field; missing run_id or instance on time is 400 invalid-field.
    with pytest.raises(Refused) as bad_w:
        run_state.validate_write_target(
            {"run_id": "inst-1-1"}, instance="inst-1", starting=False, current_run_id="inst-1-1",
            session_state="running", launcher_running=True, launcher_state=None,
            scenario=None, scenario_handed_over=False, features=(control.FEATURE,),
        )
    assert (bad_w.value.status, bad_w.value.code) == (400, "invalid-field")

    # Scenario handover clears launcher's stale scenario-running refusal; missing control feature is 400 unsupported.
    scenario_refusal = {"allowed": {"write": {"ok": False, "reason": "scenario-running", "message": "busy"}}}
    with pytest.raises(Refused) as sc_exc:
        run_state.validate_write_target(
            {"run_id": "inst-1-1", "instance": "inst-1"}, instance="inst-1", starting=False, current_run_id="inst-1-1",
            session_state="running", launcher_running=True, launcher_state=scenario_refusal,
            scenario="sc.yaml", scenario_handed_over=False, features=(control.FEATURE,),
        )
    assert (sc_exc.value.status, sc_exc.value.code) == (409, "scenario-running")

    run_state.validate_write_target(
        {"run_id": "inst-1-1", "instance": "inst-1"}, instance="inst-1", starting=False, current_run_id="inst-1-1",
        session_state="running", launcher_running=True, launcher_state=scenario_refusal,
        scenario="sc.yaml", scenario_handed_over=True, features=(control.FEATURE,),
    )
    with pytest.raises(Refused) as feat_exc:
        run_state.validate_write_target(
            {"run_id": "inst-1-1", "instance": "inst-1"}, instance="inst-1", starting=False, current_run_id="inst-1-1",
            session_state="running", launcher_running=True, launcher_state=None,
            scenario=None, scenario_handed_over=False, features=(),
        )
    assert (feat_exc.value.status, feat_exc.value.code) == (400, "unsupported")

    assert run_state.validate_control_started({"address": "127.0.0.1:5000"}) == "127.0.0.1:5000"
    with pytest.raises(ValueError, match="TLS"):
        run_state.validate_control_started({"address": "127.0.0.1:5000", "tls": True})


@pytest.mark.parametrize("fake_file", ["/pkg/static.py", "/a/b/static.py"])
def test_static_find_web_dir_handles_shallow_module_paths(
    monkeypatch: pytest.MonkeyPatch, fake_file: str,
) -> None:
    monkeypatch.setattr(static, "__file__", fake_file)
    dirs = static.candidates()
    assert len(dirs) == 1
    assert dirs[0] == Path(fake_file).resolve().parent / "web"
    assert static.find_web_dir() is None


def test_static_find_web_dir_prefers_packaged_web_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pkg = tmp_path / "pkg" / "src" / "vehicle_sil_gui"
    packaged_web = pkg / "web"
    packaged_web.mkdir(parents=True)
    (packaged_web / "index.html").write_text("<!doctype html>", encoding="utf-8")
    monkeypatch.setattr(static, "__file__", str(pkg / "static.py"))
    assert static.find_web_dir() == packaged_web.resolve()


def test_has_run_active_event_classification() -> None:
    assert run_state.has_run_active_event([{"type": "event", "event": {"event": "state"}}])
    assert run_state.has_run_active_event([{"type": "event", "event": {"event": "phase", "phase": "running"}}])
    assert not run_state.has_run_active_event([{"type": "event", "event": {"event": "phase", "phase": "stopping"}}])
    assert not run_state.has_run_active_event([{"type": "session", "session": {"id": "r-1"}}])


def test_relay_event_preserves_stream_seq_order_when_on_run_active_emits_variables(tmp_path: Path) -> None:
    schema = [{"name": "rpm", "type": "real", "role": "output", "availability": "active"}]

    async def scenario(mode: str) -> list[dict]:
        configs = ConfigService(tmp_path, FakeLauncher())
        manager = RunManager(instance="inst-1", launcher=FakeLauncher(), configs=configs, runtime=FakeRuntime())
        hub = Hub(lambda *_: [], next_stream_seq=manager.next_stream_seq)
        manager.bind_hub(hub, lambda: None)

        async def _send(_text: str) -> None:
            return None

        client = hub.client(_send)
        hub.clients.add(client)

        session = Session("inst-1-1", "sim.yaml", [], None, False)
        session.next_stream_seq = manager.next_stream_seq
        variables = Variables("inst-1-1", manager._tell_variables)
        session.variables = variables.summary
        run = Run(session, SimpleNamespace(pid=None, mode="cold", waits_for_check=False, run_id="r-1"), variables)
        manager.current = run
        manager._runs.add(run)

        try:
            variables.expect()
            hub.broadcast([manager.session_message(session)])

            if mode == "connecting_state":
                variables.set_expected_peers(2)
                variables.on_synced()
                variables.on_peers([PeerInfo("Engine", "e1", True, schema)], [])
                assert variables.state == "connecting"
                ev = {
                    "event": "state", "seq": 1, "t_ms": 10, "rev": 1,
                    "phase": "running", "paused": False, "allowed": {},
                }
            elif mode == "ready_flush_phase":
                variables.on_peers([PeerInfo("Engine", "e1", True, schema)], [])
                variables.on_synced()
                assert variables.state == "ready"
                variables.on_peers([PeerInfo("Body", "b1", True, schema)], [])
                assert variables._schema_timer is not None
                ev = {"event": "phase", "seq": 1, "t_ms": 10, "phase": "running"}
            elif mode == "silence_recovery_state":
                variables.on_peers([PeerInfo("Engine", "e1", True, schema)], [])
                variables.on_synced()
                variables.on_peers([PeerInfo("Body", "b1", True, schema)], [])
                session.silent_s = 5
                ev = {
                    "event": "state", "seq": 1, "t_ms": 10, "rev": 1,
                    "phase": "running", "paused": False, "allowed": {},
                }
            else:
                raise AssertionError(mode)

            client.items.clear()
            size = len(json.dumps(ev).encode("utf-8"))
            manager.relay_event(session, ev, size, run)
            return [json.loads(item.text) for item in client.items]
        finally:
            await variables.close()

    async def main() -> None:
        frames_connecting = await scenario("connecting_state")
        assert [f["type"] for f in frames_connecting] == ["event", "variables"]
        assert frames_connecting[0]["event"]["event"] == "state"
        assert frames_connecting[1]["variables"]["state"] == "ready"
        seqs = [f["stream_seq"] for f in frames_connecting]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)

        frames_phase = await scenario("ready_flush_phase")
        assert [f["type"] for f in frames_phase] == ["event", "variables"]
        assert frames_phase[0]["event"]["event"] == "phase"
        assert [p["name"] for p in frames_phase[1]["variables"]["peers"]] == ["Engine", "Body"]
        seqs = [f["stream_seq"] for f in frames_phase]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)

        frames_silence = await scenario("silence_recovery_state")
        assert [f["type"] for f in frames_silence] == ["session", "event", "variables"]
        assert frames_silence[1]["event"]["event"] == "state"
        assert [p["name"] for p in frames_silence[2]["variables"]["peers"]] == ["Engine", "Body"]
        seqs = [f["stream_seq"] for f in frames_silence]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)

    asyncio.run(main())
