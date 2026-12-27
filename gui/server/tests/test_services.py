"""Independent unit tests for ConfigService, RunManager, WsGateway, RouteSpec, and the acyclic import DAG."""

from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path

import pytest
from conftest import CONFIGS, REPLAY
from fake_runtime import FakeLauncher, FakeRuntime, default_check_result

from vehicle_sil_gui.allowed import Facts
from vehicle_sil_gui.config_service import ConfigService
from vehicle_sil_gui.contracts import DescribeRequest, RunRequest, StopSessionRequest
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.run_manager import RunManager
from vehicle_sil_gui.server import GuiServer, Options, route_specs
from vehicle_sil_gui.session import Session
from vehicle_sil_gui.variables import Watch
from vehicle_sil_gui.ws_gateway import WsGateway


def _simple_root(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    return root


def test_route_specs_cover_all_36_api_endpoints_and_match_aiohttp_router() -> None:
    specs = route_specs()
    assert len(specs) == 36
    assert len({(s.method, s.path) for s in specs}) == 36
    assert len({s.operation_id for s in specs}) == 36
    for spec in specs:
        assert spec.path.startswith("/api/")
        assert spec.tags
        assert hasattr(GuiServer, spec.handler)
        if spec.method == "POST":
            assert spec.request_model is not None
            if spec.path not in ("/api/can-monitor/stop", "/api/runs/{run_id}/can/exports"):
                assert spec.request_body_required is True
        if spec.path not in ("/api/timeline/{run_id}", "/api/runs/{run_id}/can/exports/{export_id}"):
            assert spec.response_model is not None
    write_spec = next(s for s in specs if s.path == "/api/write")
    assert 502 in write_spec.error_statuses

    server = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=1, token="t"))
    app = server.app()
    registered_api: set[tuple[str, str]] = set()
    for route in app.router.routes():
        canonical = route.resource.canonical if route.resource is not None else ""
        if canonical.startswith("/api/") and canonical != "/api/{rest}":
            registered_api.add((route.method, canonical))

    expected = {(s.method, s.path) for s in specs}
    expected_heads = {("HEAD", s.path) for s in specs if s.method == "GET"}
    assert registered_api == expected | expected_heads


def test_package_import_dag_is_strictly_acyclic_and_respects_service_boundaries() -> None:
    pkg_dir = Path(__file__).resolve().parents[1] / "src" / "vehicle_sil_gui"
    modules = {p.stem: p for p in sorted(pkg_dir.glob("*.py"))}
    graph: dict[str, set[str]] = {name: set() for name in modules}
    for name, path in modules.items():
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level == 1:
                if node.module:
                    target = node.module.split(".")[0]
                    if target in modules and target != name:
                        graph[name].add(target)
                else:
                    for alias in node.names:
                        if alias.name in modules and alias.name != name:
                            graph[name].add(alias.name)

    # Detect any cycle via 3-color DFS.
    WHITE, GRAY, BLACK = 0, 1, 2
    color = {m: WHITE for m in graph}
    cycles: list[list[str]] = []

    def dfs(u: str, stack: list[str]) -> None:
        color[u] = GRAY
        stack.append(u)
        for v in sorted(graph[u]):
            if color[v] == GRAY:
                cycles.append(stack[stack.index(v):] + [v])
            elif color[v] == WHITE:
                dfs(v, stack)
        stack.pop()
        color[u] = BLACK

    for m in sorted(graph):
        if color[m] == WHITE:
            dfs(m, [])

    assert cycles == [], f"import cycles detected: {cycles}"
    assert not (graph["config_service"] & {"run_manager", "ws_gateway", "server", "session", "hub", "variables", "runtime"})
    assert not (graph["run_manager"] & {"ws_gateway", "server"})
    assert not (graph["ws_gateway"] & {"config_service", "server", "runtime"})
    assert not (graph["can_codec"] & {"config_service", "run_manager", "ws_gateway", "server", "session", "runtime"})
    # Session no longer carries circular back-callbacks to server/runtime.
    s = Session("1", "simple.yaml", [], None, False)
    assert not hasattr(s, "facts")
    assert not hasattr(s, "execution_status")


def test_config_service_operates_independently_and_invokes_save_hook(tmp_path: Path) -> None:
    from vehicle_sil_gui.config_service import file_sha256

    root = _simple_root(tmp_path)
    saved_events: list[tuple[str, bool]] = []

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        res = default_check_result("simple.yaml")
        res["networks"] = [{"name": "CAN1"}]
        res["file_sha256"] = file_sha256(root / "simple.yaml")
        if "--compare-commands" in argv:
            res["commands"] = "same"
        return 0, res

    async def main() -> None:
        async def on_saved(rel: str) -> None:
            # Must run while _check_lock is held (before caches are cleared and next queued op runs).
            saved_events.append((rel, svc._check_lock.locked()))

        svc = ConfigService(root, FakeLauncher(), check_runner=fake_check, on_config_saved=on_saved)
        listed = await svc.list_configs()
        assert [f["path"] for f in listed["files"]] == ["simple.yaml"]

        got = await svc.get_config("simple.yaml")
        assert got["file"] == "simple.yaml" and "vehicle_sil_simulation: 3" in got["text"]

        checked = await svc.check({"file": "simple.yaml"})
        assert checked["exit_code"] == 0 and checked["check"]["result"] == "passed"
        assert await svc.cached_names("simple.yaml", None) == ["Engine"]
        assert await svc.cached_networks("simple.yaml", None) == ["CAN1"]

        # Connect target not listed -> 400 target-not-listed.
        with pytest.raises(Refused) as exc:
            svc.validate_connect_targets("simple.yaml", {"CAN1": "vcan0"}, ["CAN1"])
        assert (exc.value.status, exc.value.code) == (400, "target-not-listed")

        # Direct programmatic save_config enforces Facts(save=False) without mutating disk.
        ro_svc = ConfigService(root, FakeLauncher(), check_runner=fake_check, facts=lambda: Facts(save=False))
        before_text = (root / "simple.yaml").read_text(encoding="utf-8")
        with pytest.raises(Refused) as save_exc:
            await ro_svc.save_config({"file": "simple.yaml", "text": before_text + "# blocked\n", "stamp": got["stamp"]})
        assert (save_exc.value.status, save_exc.value.code) == (403, "save-disabled")
        assert (root / "simple.yaml").read_text(encoding="utf-8") == before_text

        # Save replaces file, invokes on_config_saved under _check_lock, and clears caches.
        new_text = got["text"] + "# edited\n"
        saved = await svc.save_config({"file": "simple.yaml", "text": new_text, "stamp": got["stamp"]})
        assert saved["file"] == "simple.yaml" and saved["stamp"] != got["stamp"]
        assert saved_events == [("simple.yaml", True)]
        assert await svc.cached_names("simple.yaml", None) is None
        assert await svc.cached_networks("simple.yaml", None) is None

        # Describe uses injected check_runner cleanly.
        described = await svc.describe(DescribeRequest(file="simple.yaml"), "simple.yaml")
        assert described["exit_code"] == 0
        await svc.cleanup()

    asyncio.run(main())


def test_run_manager_and_ws_gateway_operate_independently(tmp_path: Path) -> None:
    root = _simple_root(tmp_path)

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        return 0, default_check_result("simple.yaml")

    async def main() -> None:
        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        runtime = FakeRuntime()
        runs = RunManager(instance="inst-1", launcher=launcher, configs=configs, runtime=runtime)
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)

        # Idle snapshot & allowed projection.
        snap = ws.snapshot(None, None)
        assert snap[0]["type"] == "hello" and snap[0]["session"] is None
        assert snap[0]["allowed"]["start"]["ok"] is True
        assert snap[0]["allowed"]["stop"]["reason"] == "not-running"
        assert snap[1]["type"] == "synced" and snap[1]["run_id"] is None

        # Start a run directly through RunManager.
        req = RunRequest(file="simple.yaml")
        started = await runs.start_run(req, {"file": "simple.yaml"})
        assert started == {"instance": "inst-1", "run_id": "inst-1-1"}
        assert runs.allowed()["start"]["reason"] == "already-running"
        assert runs.allowed()["stop"]["ok"] is True

        # Session JSON payload matches RunManager projection.
        payload = json.loads(runs.get_session_payload())
        assert payload["session"]["id"] == "inst-1-1"
        assert payload["allowed"] == runs.allowed()

        # Stop through RunManager updates allowed immediately.
        stopped = await runs.stop_session(StopSessionRequest(instance="inst-1", run_id="inst-1-1", force=False))
        assert stopped == {"instance": "inst-1", "run_id": "inst-1-1"}
        assert runs.allowed()["stop"]["reason"] == "already-stopping"
        assert runs.allowed()["force"]["ok"] is True

        # Second begin_shutdown call sets _hurry and returns False.
        await runtime.runs[0].finish(returncode=0)
        assert runs.begin_shutdown() is True
        assert runs.closing is True
        assert not runs._hurry.is_set()
        assert runs.begin_shutdown() is False
        assert runs._hurry.is_set()

        # WsGateway wake_watches marks watches due & sets _tick_now.
        w = Watch(1, (), 10.0, 1e18, lambda _: None)
        ws._watching[w] = ws.hub.client(lambda _: asyncio.sleep(0))
        ws.wake_watches()
        assert ws._tick_now.is_set()
        assert w.due < 1e18
        ws._watching.clear()

        await runs.shutdown_runtime()
        await ws.shutdown()
        await runs.cleanup_timelines()
        await configs.cleanup()

    asyncio.run(main())


def test_config_service_validates_and_forwards_after_scenario(tmp_path: Path) -> None:
    root = _simple_root(tmp_path)
    (root / "scenarios").mkdir()
    (root / "scenarios" / "a.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

    async def main() -> None:
        cfg_file = ConfigService(root, FakeLauncher()).resolve("simple.yaml")

        # 1. Valid after_scenario="pause" and "stop" with scenario-handover feature
        svc = ConfigService(root, FakeLauncher())
        intent, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", scenario="scenarios/a.yaml", after_scenario="pause"),
            "scenarios/a.yaml",
        )
        assert intent["after_scenario"] == "pause"

        intent_stop, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", scenario="scenarios/a.yaml", after_scenario="stop"),
            "scenarios/a.yaml",
        )
        assert intent_stop["after_scenario"] == "stop"

        # Omitted after_scenario stays omitted from intent
        intent_omitted, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", scenario="scenarios/a.yaml"),
            "scenarios/a.yaml",
        )
        assert "after_scenario" not in intent_omitted

        # 2. Missing scenario -> 400 invalid-field
        with pytest.raises(Refused) as exc_no_sc:
            await svc.build_intent(cfg_file, RunRequest(file="simple.yaml", after_scenario="pause"), None)
        assert (exc_no_sc.value.status, exc_no_sc.value.code) == (400, "invalid-field")

        # 3. Combined with stop_at_ms -> 400 invalid-field
        with pytest.raises(Refused) as exc_stop_at:
            await svc.build_intent(
                cfg_file,
                RunRequest(file="simple.yaml", scenario="scenarios/a.yaml", after_scenario="pause", stop_at_ms=500),
                "scenarios/a.yaml",
            )
        assert (exc_stop_at.value.status, exc_stop_at.value.code) == (400, "invalid-field")

    asyncio.run(main())


def test_config_service_validates_and_forwards_record(tmp_path: Path) -> None:
    from vehicle_sil_control.protocol import request_text

    root = _simple_root(tmp_path)

    async def main() -> None:
        cfg_file = ConfigService(root, FakeLauncher()).resolve("simple.yaml")

        # 1. Valid record list is deduplicated preserving order and serialized by request_text()
        svc = ConfigService(root, FakeLauncher())
        intent, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(
                file="simple.yaml",
                record=["Dashboard.dashboard.speed", "Engine.engine.mode", "Dashboard.dashboard.speed"],
            ),
            None,
        )
        assert intent["record"] == ["Dashboard.dashboard.speed", "Engine.engine.mode"]
        serialized = json.loads(request_text(intent))
        assert serialized["record"] == ["Dashboard.dashboard.speed", "Engine.engine.mode"]

        # 2. Omitted or empty record stays omitted from intent
        intent_omitted, _, _ = await svc.build_intent(cfg_file, RunRequest(file="simple.yaml"), None)
        assert "record" not in intent_omitted
        intent_empty, _, _ = await svc.build_intent(cfg_file, RunRequest(file="simple.yaml", record=[]), None)
        assert "record" not in intent_empty

    asyncio.run(main())


def test_session_intent_preserves_record_in_summary(tmp_path: Path) -> None:
    from fake_runtime import in_process_gui

    root = _simple_root(tmp_path)

    async def main() -> None:
        async with in_process_gui(root=root) as gui:
            status, body = await gui.client.post(
                "api/run",
                {"file": "simple.yaml", "disable": [], "record": ["Dashboard.dashboard.speed"]},
            )
            assert status == 200, body
            s_status, s_body = await gui.client.get("api/session")
            assert s_status == 200
            assert s_body["session"]["intent"]["record"] == ["Dashboard.dashboard.speed"]
            await gui.runtime.runs[0].finish(returncode=0)

    asyncio.run(main())


def test_config_service_validates_and_forwards_record_after_fail_ms(tmp_path: Path) -> None:
    from vehicle_sil_control.protocol import request_text

    root = _simple_root(tmp_path)
    sc_dir = root / "scenarios"
    sc_dir.mkdir()
    (sc_dir / "fails.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

    async def main() -> None:
        cfg_file = ConfigService(root, FakeLauncher()).resolve("simple.yaml")

        # 1. Valid record_after_fail_ms is forwarded and serialized by request_text()
        svc = ConfigService(root, FakeLauncher())
        intent, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", scenario="scenarios/fails.yaml", record_after_fail_ms=300),
            "scenarios/fails.yaml",
        )
        assert intent["record_after_fail_ms"] == 300
        serialized = json.loads(request_text(intent))
        assert serialized["record_after_fail_ms"] == 300

        # 2. Omitted stays omitted from intent
        intent_omitted, _, _ = await svc.build_intent(cfg_file, RunRequest(file="simple.yaml"), None)
        assert "record_after_fail_ms" not in intent_omitted

    asyncio.run(main())


def test_session_intent_preserves_record_after_fail_ms_in_summary(tmp_path: Path) -> None:
    from fake_runtime import in_process_gui

    root = _simple_root(tmp_path)
    sc_dir = root / "scenarios"
    sc_dir.mkdir()
    (sc_dir / "fails.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

    async def main() -> None:
        async with in_process_gui(root=root) as gui:
            status, body = await gui.client.post(
                "api/run",
                {
                    "file": "simple.yaml",
                    "disable": [],
                    "scenario": "scenarios/fails.yaml",
                    "record_after_fail_ms": 300,
                },
            )
            assert status == 200, body
            s_status, s_body = await gui.client.get("api/session")
            assert s_status == 200
            assert s_body["session"]["intent"]["record_after_fail_ms"] == 300
            await gui.runtime.runs[0].finish(returncode=0)

    asyncio.run(main())


def test_config_service_validates_and_forwards_record_events(tmp_path: Path) -> None:
    from vehicle_sil_control.protocol import request_text

    root = _simple_root(tmp_path)

    async def main() -> None:
        cfg_file = ConfigService(root, FakeLauncher()).resolve("simple.yaml")

        # 1. record_events=True is forwarded and serialized by request_text()
        svc = ConfigService(root, FakeLauncher())
        intent, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", record_events=True),
            None,
        )
        assert intent["record_events"] is True
        serialized = json.loads(request_text(intent))
        assert serialized["record_events"] is True

        # 2. Omitted or False stays omitted from intent
        intent_omitted, _, _ = await svc.build_intent(cfg_file, RunRequest(file="simple.yaml"), None)
        assert "record_events" not in intent_omitted
        intent_false, _, _ = await svc.build_intent(
            cfg_file, RunRequest(file="simple.yaml", record_events=False), None,
        )
        assert "record_events" not in intent_false

    asyncio.run(main())


def test_session_intent_preserves_record_events_in_summary(tmp_path: Path) -> None:
    from fake_runtime import in_process_gui

    root = _simple_root(tmp_path)

    async def main() -> None:
        async with in_process_gui(root=root) as gui:
            status, body = await gui.client.post(
                "api/run",
                {
                    "file": "simple.yaml",
                    "disable": [],
                    "record_events": True,
                },
            )
            assert status == 200, body
            s_status, s_body = await gui.client.get("api/session")
            assert s_status == 200
            assert s_body["session"]["intent"]["record_events"] is True
            await gui.runtime.runs[0].finish(returncode=0)

    asyncio.run(main())


def test_config_service_validates_and_forwards_record_can(tmp_path: Path) -> None:
    from vehicle_sil_control.protocol import request_text

    root = _simple_root(tmp_path)

    async def main() -> None:
        cfg_file = ConfigService(root, FakeLauncher()).resolve("simple.yaml")

        # 1. record_can=True is forwarded and serialized by request_text()
        svc = ConfigService(root, FakeLauncher())
        intent, _, _ = await svc.build_intent(
            cfg_file,
            RunRequest(file="simple.yaml", record_can=True),
            None,
        )
        assert intent["record_can"] is True
        serialized = json.loads(request_text(intent))
        assert serialized["record_can"] is True

        # 2. Omitted or False stays omitted from intent
        intent_omitted, _, _ = await svc.build_intent(cfg_file, RunRequest(file="simple.yaml"), None)
        assert "record_can" not in intent_omitted
        intent_false, _, _ = await svc.build_intent(
            cfg_file, RunRequest(file="simple.yaml", record_can=False), None,
        )
        assert "record_can" not in intent_false

    asyncio.run(main())


def test_session_intent_preserves_record_can_and_hot_start_isolation(tmp_path: Path) -> None:
    from fake_runtime import in_process_gui

    root = _simple_root(tmp_path)

    async def main() -> None:
        async with in_process_gui(root=root) as gui:
            status1, body1 = await gui.client.post(
                "api/run",
                {
                    "file": "simple.yaml",
                    "disable": [],
                    "record_can": True,
                },
            )
            assert status1 == 200, body1
            s_status1, s_body1 = await gui.client.get("api/session")
            assert s_status1 == 200
            assert s_body1["session"]["intent"]["record_can"] is True
            assert gui.runtime.runs[0].spec.timeline is not None
            await gui.runtime.runs[0].finish(returncode=0)

            # Second run on the same server without record_can must not inherit record_can or timeline
            status2, body2 = await gui.client.post(
                "api/run",
                {
                    "file": "simple.yaml",
                    "disable": [],
                },
            )
            assert status2 == 200, body2
            s_status2, s_body2 = await gui.client.get("api/session")
            assert s_status2 == 200
            assert "record_can" not in (s_body2["session"]["intent"] or {})
            assert gui.runtime.runs[1].spec.timeline is None
            await gui.runtime.runs[1].finish(returncode=0)

    asyncio.run(main())


def test_run_manager_write_variables_honors_handover_and_prestate_refusals(tmp_path: Path) -> None:
    from vehicle_sil_gui.session import Limits as SessionLimits
    from vehicle_sil_gui.source import PeerInfo

    class _StubSource:
        def start(self, sink) -> None:
            sink.on_peers([PeerInfo("Engine", "1", True, [{
                "name": "engine.demand", "type": "real", "role": "input", "writable": True,
                "unit": "%", "min": 0.0, "max": 100.0, "step": None, "description": "", "enum": None,
                "availability": None,
            }], connection_id=1)], [])
            sink.on_synced()

        async def write(self, writes, at_ns, late, timeout, *, targets=None):
            from vehicle_sil_gui.source import OperationInfo, TargetInfo
            self._last_peers = list(dict.fromkeys(w[0] for w in writes))
            return 1

        async def wait_queued(self, seq, timeout):
            from vehicle_sil_gui.source import OperationInfo, TargetInfo
            peers = getattr(self, "_last_peers", ["Engine"])
            return OperationInfo(seq, False, [TargetInfo(p, "queued") for p in peers])

        async def close(self) -> None:
            return

    root = _simple_root(tmp_path)
    (root / "scenarios").mkdir()
    (root / "scenarios" / "a.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        return 0, default_check_result("simple.yaml")

    async def main() -> None:
        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        runtime = FakeRuntime()
        stub_src = _StubSource()
        runs = RunManager(
            instance="inst-1", launcher=launcher, configs=configs, runtime=runtime,
            source_factory=lambda _addr, _tok, _run_id: stub_src,
        )
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)
        try:
            req = RunRequest(file="simple.yaml", scenario="scenarios/a.yaml", after_scenario="pause")
            started = await runs.start_run(req, {"file": "simple.yaml", "scenario": "scenarios/a.yaml",
                                                 "after_scenario": "pause"})
            run = runs.current
            assert run is not None
            run.session.limits = SessionLimits(state_bytes=120)
            # Connect stub control variables directly
            run.variables.connect(stub_src)

            # 1. Before first state event (launcher_state is None): refused as scenario-running
            with pytest.raises(Refused) as exc_pre:
                await runs.write_variables({"instance": "inst-1", "run_id": started["run_id"],
                                            "writes": {"Engine": {"engine.demand": 10}}})
            assert (exc_pre.value.status, exc_pre.value.code) == (409, "scenario-running")

            # 2. During replay (launcher_state says scenario-running): refused
            run.session.feed_event({
                "event": "state", "seq": 1, "rev": 1, "handed_over": False, "scenario_over_at_ms": None,
                "allowed": {"write": {"ok": False, "reason": "scenario-running", "message": "scenario running"}},
            }, 80)
            with pytest.raises(Refused) as exc_rep:
                await runs.write_variables({"instance": "inst-1", "run_id": started["run_id"],
                                            "writes": {"Engine": {"engine.demand": 10}}})
            assert (exc_rep.value.status, exc_rep.value.code) == (409, "scenario-running")

            # 3. Oversized handover state (> state_bytes) leaves launcher_state stale, yet unlocks writes
            run.session.feed_event({
                "event": "state", "seq": 2, "rev": 2, "handed_over": True, "scenario_over_at_ms": 500,
                "allowed": {"write": {"ok": True, "reason": None, "message": None}},
                "outside": ["x" * 400],
            }, 600)
            assert run.session.scenario_handed_over is True
            assert run.session.launcher_state["rev"] == 1
            wrote = await runs.write_variables({
                "instance": "inst-1",
                "run_id": started["run_id"],
                "writes": {"Engine": {"engine.demand": 25}},
                "targets": {"Engine": {"incarnation": "1", "connection_id": 1}},
            })
            assert wrote == {
                "run_id": started["run_id"],
                "operation": 1,
                "all_queued": True,
                "operation_record": {
                    "seq": 1,
                    "state": "queued",
                    "done": False,
                    "peers": {
                        "Engine": {
                            "state": "queued",
                            "applied_at_ms": None,
                            "late": False,
                            "reason": None,
                            "applied_writes": None,
                            "failed_write": None,
                        },
                    },
                },
            }

            # 4. After normal state with not-running, still refused as not-running even when handed_over is True
            run.session.feed_event({
                "event": "state", "seq": 3, "rev": 3, "handed_over": True, "scenario_over_at_ms": 500,
                "allowed": {"write": {"ok": False, "reason": "not-running", "message": "not running"}},
            }, 80)
            with pytest.raises(Refused) as exc_nr:
                await runs.write_variables({"instance": "inst-1", "run_id": started["run_id"],
                                            "writes": {"Engine": {"engine.demand": 10}}})
            assert (exc_nr.value.status, exc_nr.value.code) == (409, "not-running")
        finally:
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


def test_case_validation_and_root_relative_session_intent(tmp_path: Path) -> None:
    """case rejects invalid values, writes config-relative scenario to
    launcher request while preserving root-relative Session.intent, and re-run still runs TOCTOU validation."""
    from pydantic import ValidationError

    root = tmp_path / "root"
    sub = root / "sub"
    (sub / "scenarios").mkdir(parents=True)
    cfg = sub / "simple.yaml"
    cfg.write_text(
        "vehicle_sil_simulation: 3\n"
        "networks:\n"
        "  - name: CAN1\n"
        "    connect:\n"
        "      lab: { backend: socketcan, channel: vcan0 }\n"
        "participants:\n"
        "  - name: Engine\n"
        "    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (sub / "scenarios" / "cases.yaml").write_text(
        "vehicle_sil_scenario: 2\ncases:\n  load: {}\nsteps: []\n",
        encoding="utf-8",
    )

    # Validation: empty/null/non-string case and case+text rejected
    for bad in ("", None, 42, ["load"]):
        with pytest.raises(ValidationError):
            RunRequest.model_validate({"file": "sub/simple.yaml", "case": bad})

    # Subdirectory coordinate system + Session.intent round-trip + TOCTOU connect validation on re-run
    seen_intents: list[dict] = []

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        seen_intents.append(json.loads(request.read_text(encoding="utf-8")))
        res = default_check_result("sub/simple.yaml")
        res["networks"] = [{"name": "CAN1"}]
        return 0, res

    async def main() -> None:
        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        runtime = FakeRuntime()
        runs = RunManager(instance="inst-1", launcher=launcher, configs=configs, runtime=runtime)
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)
        try:
            # case with text -> 400 invalid-field
            with pytest.raises(Refused) as bad_text:
                await configs.check({"file": "sub/simple.yaml", "text": cfg.read_text(encoding="utf-8"), "case": "load"})
            assert (bad_text.value.status, bad_text.value.code) == (400, "invalid-field")

            # Seed connect target list via check
            await configs.check({"file": "sub/simple.yaml"})
            # Manually populate connect targets allowlist for CAN1 -> ("lab",)
            st = configs.stamp("sub/simple.yaml")
            configs._targets[("sub/simple.yaml", "CAN1")] = (st, None, ("lab",))

            raw_req = {
                "file": "sub/simple.yaml",
                "scenario": "sub/scenarios/cases.yaml",
                "case": "load",
                "after_scenario": "pause",
                "params": {"rpm": 3000, "dry": False},
                "connect": {"CAN1": "lab"},
            }
            req = RunRequest.model_validate(raw_req)
            await runs.start_run(req, raw_req)
            run = runs.current
            assert run is not None
            # Launcher received config-relative scenario path and case
            sent = json.loads(runtime.runs[-1].spec.request.read_text(encoding="utf-8"))
            assert sent["scenario"] == "scenarios/cases.yaml"
            assert sent["case"] == "load"
            assert sent["after_scenario"] == "pause"

            # Feed check + result events to verify scenario.params tracking ({name, value, from})
            run.session.feed_event({
                "event": "check",
                "seq": 1,
                "check": {
                    "result": "passed",
                    "scenario": {
                        "file": "scenarios/cases.yaml",
                        "name": "cases",
                        "case": "load",
                        "steps": 1,
                        "params": [
                            {"name": "rpm", "value": 3000, "from": "cli"},
                            {"name": "dry", "value": False, "from": "cli"},
                        ],
                    },
                },
            }, 200)
            run.session.feed_event({
                "event": "result",
                "seq": 2,
                "result": {
                    "result": "passed",
                    "end": "completed",
                    "ok": True,
                    "scenario": {
                        "file": "scenarios/cases.yaml",
                        "name": "cases",
                        "case": "load",
                        "params": [
                            {"name": "rpm", "value": 3000, "from": "cli"},
                            {"name": "dry", "value": False, "from": "cli"},
                        ],
                        "status": "passed",
                        "over_at_ms": 100,
                        "steps": [],
                    },
                },
            }, 200)

            summary = run.session.summary()
            # Session.intent keeps GUI API root-relative scenario path and exact re-run options
            assert summary["intent"] == {
                "scenario": "sub/scenarios/cases.yaml",
                "case": "load",
                "after_scenario": "pause",
                "params": {"rpm": 3000, "dry": False},
                "connect": {"CAN1": "lab"},
                "speed": 1,
            }
            assert summary["scenario"]["case"] == "load"
            assert summary["scenario"]["params"] == [
                {"name": "rpm", "value": 3000, "from": "cli"},
                {"name": "dry", "value": False, "from": "cli"},
            ]

            # End the first run so we can re-run from summary["intent"]
            await runtime.runs[-1].finish(returncode=0)
            rerun_payload = {"file": summary["file"], **summary["intent"]}
            rerun_req = RunRequest.model_validate(rerun_payload)
            await runs.start_run(rerun_req, rerun_payload)
            sent2 = json.loads(runtime.runs[-1].spec.request.read_text(encoding="utf-8"))
            assert sent2["scenario"] == "scenarios/cases.yaml"
            assert sent2["case"] == "load"

            # TOCTOU: if connect targets change on disk/allowlist, re-running via POST /api/run is still rejected
            await runtime.runs[-1].finish(returncode=0)
            configs._targets[("sub/simple.yaml", "CAN1")] = (st, None, ("other",))
            with pytest.raises(Refused) as toctou:
                await runs.start_run(rerun_req, rerun_payload)
            assert (toctou.value.status, toctou.value.code) == (400, "target-not-listed")
        finally:
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


def test_config_inspection_reuse_and_fallbacks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """POST /api/check caches ConfigInspection for RunManager when no resident is reusable, and falls back safely."""
    import os
    from vehicle_sil_gui.config_service import MAX_NAMES_CACHED, file_sha256
    from vehicle_sil_gui.runtime import ConfigInspection, HotDecision

    root = _simple_root(tmp_path)
    cfg = root / "simple.yaml"
    alt = root / "alt.yaml"
    alt.write_text(cfg.read_text(encoding="utf-8"), encoding="utf-8")
    cold = root / "cold.yaml"
    cold.write_text(
        "vehicle_sil_simulation: 3\nregistry_uri: silkit://127.0.0.1:8500\n"
        "participants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )

    class SpyRuntime(FakeRuntime):
        def __init__(self) -> None:
            super().__init__()
            self.reusable = False
            self.inspect_calls: list[dict] = []

        def has_reusable_resident(self, config: str) -> bool:
            return self.reusable

        async def inspect_config(
            self,
            config: str,
            *,
            variant: str | None = None,
            disable: tuple[str, ...] = (),
            enable: tuple[str, ...] = (),
            manual: tuple[str, ...] = (),
            need_metadata: bool = True,
            allow_prepare_on_resident: bool = True,
        ) -> ConfigInspection:
            self.inspect_calls.append({
                "config": config,
                "variant": variant,
                "disable": disable,
                "enable": enable,
                "manual": manual,
                "need_metadata": need_metadata,
            })
            return ConfigInspection(
                hot=HotDecision(True, None, None),
                participants=["Engine"],
                networks=["CAN1"],
                file_sha256=file_sha256(root / config),
                result="passed",
            )

    check_mode = {"status": "passed", "code": 0, "raise_exc": False, "bad_sha": False}

    async def fake_check(
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        if check_mode["raise_exc"]:
            raise Refused(504, "check-timeout", "timed out")
        rel = argv[-1]
        res = default_check_result(rel)
        res["networks"] = [{"name": "CAN1"}]
        res["file_sha256"] = "f" * 64 if check_mode["bad_sha"] else file_sha256(root / rel)
        if rel == "cold.yaml":
            res["hot_eligibility"] = {
                "eligible": False,
                "reason": "fixed-registry",
                "message": "configuration uses a fixed registry_uri",
            }
        if "--compare-commands" in argv:
            res["commands"] = "same"
        if text is None:
            res["result"] = check_mode["status"]
            return int(check_mode["code"]), res
        return 0, res

    async def main() -> None:
        monkeypatch.delenv("VEHICLE_SIL_TRACE", raising=False)
        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        runtime = SpyRuntime()
        runs = RunManager(instance="inst-1", launcher=launcher, configs=configs, runtime=runtime)
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)

        async def start_and_finish(payload: dict) -> None:
            req = RunRequest.model_validate(payload)
            await runs.start_run(req, payload)
            await runtime.runs[-1].finish(returncode=0)

        try:
            # 1. Uncached start falls back to runtime.inspect_config().
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == 1

            # 2. POST /api/check (even with extra run intent like speed/start_paused/record_events) caches inspection
            #    so the following Start skips runtime.inspect_config() completely.
            await configs.check({"file": "simple.yaml", "speed": 2, "start_paused": True, "record_events": True})
            cached = await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml"))
            assert cached is not None and cached.hot.hot is True and cached.participants == ["Engine"]
            assert cached.networks == ["CAN1"]
            # Defensive copy: mutating returned lists does not corrupt cached entry.
            assert cached.participants is not None and cached.networks is not None
            cached.participants.append("Mutated")
            cached.networks.append("Mutated")
            cached2 = await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml"))
            assert cached2 is not None and cached2.participants == ["Engine"] and cached2.networks == ["CAN1"]

            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == 1
            assert runtime.runs[-1].spec.hot_decision == HotDecision(True, None, None)

            # 3. Cold config (fixed-registry) is also reused without calling runtime.inspect_config().
            await configs.check({"file": "cold.yaml"})
            await start_and_finish({"file": "cold.yaml"})
            assert len(runtime.inspect_calls) == 1
            assert runtime.runs[-1].spec.hot_decision is not None
            assert runtime.runs[-1].spec.hot_decision.hot is False
            assert runtime.runs[-1].spec.hot_decision.reason == "fixed-registry"

            # 4. Manual override cached and reused with pre_launch_hot_guard applied.
            await configs.check({"file": "simple.yaml", "manual": ["Engine"]})
            await start_and_finish({"file": "simple.yaml", "manual": ["Engine"]})
            assert len(runtime.inspect_calls) == 1
            assert runtime.runs[-1].spec.hot_decision is not None
            assert runtime.runs[-1].spec.hot_decision.hot is False
            assert runtime.runs[-1].spec.hot_decision.reason == "manual-participants"

            # 5. Override mismatches (variant / disable / enable / manual) fall back to runtime.inspect_config().
            for mismatched in (
                {"file": "simple.yaml", "variant": "fast"},
                {"file": "simple.yaml", "disable": ["Engine"]},
                {"file": "simple.yaml", "enable": ["Engine"]},
                {"file": "simple.yaml", "manual": ["Engine"], "variant": "fast"},
            ):
                before_calls = len(runtime.inspect_calls)
                await start_and_finish(mismatched)
                assert len(runtime.inspect_calls) == before_calls + 1, mismatched

            # 6. Reusable resident present -> RunManager calls runtime.inspect_config() to run resident prepare.
            runtime.reusable = True
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1
            runtime.reusable = False

            # 7. File modification (stamp change) falls back to runtime.inspect_config().
            cfg.write_text(cfg.read_text(encoding="utf-8") + "# modified\n", encoding="utf-8")
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1

            # 8. Same-stamp in-place content edit (preserving mtime_ns and size) is caught by file_sha256.
            await configs.check({"file": "simple.yaml"})
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is not None
            st_before = cfg.stat()
            orig_text = cfg.read_text(encoding="utf-8")
            same_len_text = orig_text.replace("modified", "MODIFIED")
            assert len(same_len_text.encode("utf-8")) == len(orig_text.encode("utf-8"))
            cfg.write_text(same_len_text, encoding="utf-8")
            os.utime(cfg, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1

            # 9. VEHICLE_SIL_TRACE environment change invalidates hit and falls back.
            await configs.check({"file": "simple.yaml"})
            monkeypatch.setenv("VEHICLE_SIL_TRACE", "1")
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1
            await configs.check({"file": "simple.yaml"})
            monkeypatch.delenv("VEHICLE_SIL_TRACE", raising=False)
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1

            # 10. Launcher stamp change invalidates hit and falls back.
            await configs.check({"file": "simple.yaml"})
            launcher._stamp = (12345, 678)
            before_calls = len(runtime.inspect_calls)
            await start_and_finish({"file": "simple.yaml"})
            assert len(runtime.inspect_calls) == before_calls + 1

            # 11. Error/non-passed check responses and check exceptions invalidate prior cache and fall back.
            for status, code in (("failed", 1), ("usage", 2), ("unreadable", 3)):
                check_mode.update(status="passed", code=0, raise_exc=False, bad_sha=False)
                await configs.check({"file": "simple.yaml"})
                assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is not None
                check_mode.update(status=status, code=code)
                await configs.check({"file": "simple.yaml"})
                assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None
                before_calls = len(runtime.inspect_calls)
                await start_and_finish({"file": "simple.yaml"})
                assert len(runtime.inspect_calls) == before_calls + 1

            check_mode.update(status="passed", code=0, raise_exc=False, bad_sha=False)
            await configs.check({"file": "simple.yaml"})
            check_mode["raise_exc"] = True
            with pytest.raises(Refused):
                await configs.check({"file": "simple.yaml"})
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None

            check_mode.update(raise_exc=False, bad_sha=True)
            await configs.check({"file": "simple.yaml"})
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None
            check_mode["bad_sha"] = False

            # 12. Unsaved text check does not populate inspection cache.
            await configs.check({"file": "alt.yaml", "text": alt.read_text(encoding="utf-8") + "# unsaved\n"})
            # Pre-populate descriptions first, then clear inspections and re-run text check: must not cache.
            configs._inspections.clear()
            await configs.check({"file": "alt.yaml", "text": alt.read_text(encoding="utf-8") + "# unsaved2\n"})
            assert await configs.cached_inspection("alt.yaml", configs.stamp("alt.yaml")) is None

            # 13. Symlink retargeting and POST /api/config save invalidation (including symlink alias).
            link = root / "link.yaml"
            try:
                link.symlink_to(cfg)
            except OSError:
                link = None
            if link is not None:
                await configs.check({"file": "link.yaml"})
                assert await configs.cached_inspection("link.yaml", configs.stamp("link.yaml")) is not None
                # Retarget symlink to alt.yaml with matching mtime/size: resolved_path check catches it.
                alt.write_text(cfg.read_text(encoding="utf-8"), encoding="utf-8")
                st_cfg = cfg.stat()
                os.utime(alt, ns=(st_cfg.st_atime_ns, st_cfg.st_mtime_ns))
                link.unlink()
                link.symlink_to(alt)
                assert await configs.cached_inspection("link.yaml", configs.stamp("link.yaml")) is None
                # Re-point to cfg, cache both cfg and link, then save cfg -> both invalidated.
                link.unlink()
                link.symlink_to(cfg)
                await configs.check({"file": "link.yaml"})
                await configs.check({"file": "simple.yaml"})
                got = await configs.get_config("simple.yaml")
                await configs.save_config({
                    "file": "simple.yaml",
                    "text": got["text"] + "# saved\n",
                    "stamp": got["stamp"],
                })
                assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None
                assert await configs.cached_inspection("link.yaml", configs.stamp("link.yaml")) is None
            else:
                await configs.check({"file": "simple.yaml"})
                got = await configs.get_config("simple.yaml")
                await configs.save_config({
                    "file": "simple.yaml",
                    "text": got["text"] + "# saved\n",
                    "stamp": got["stamp"],
                })
                assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None

            # 14. Inspection cache is bounded by MAX_NAMES_CACHED.
            configs._inspections.clear()
            for idx in range(MAX_NAMES_CACHED + 5):
                await configs.check({"file": "simple.yaml", "variant": f"v{idx}"})
            assert len(configs._inspections) == MAX_NAMES_CACHED
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml"), variant="v0") is None
            assert await configs.cached_inspection(
                "simple.yaml", configs.stamp("simple.yaml"), variant=f"v{MAX_NAMES_CACHED + 4}",
            ) is not None
        finally:
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


def test_post_write_batches_ecu_bus_gate_variables_over_http(tmp_path: Path) -> None:
    import aiohttp
    from conftest import BoundTestServer
    from vehicle_sil_gui.server import GuiServer, Options
    from vehicle_sil_gui.source import OperationInfo, PeerInfo, TargetInfo

    def gate(name: str) -> dict:
        return {
            "name": name, "type": "bool", "role": "input", "writable": True, "builtin": True,
            "unit": "", "min": None, "max": None, "step": None, "description": "", "enum": None,
            "availability": None,
        }

    class _BatchedGateSource:
        def __init__(self) -> None:
            self.recorded_writes: list[list[tuple[str, str, object]]] = []
            self._sink = None

        def start(self, sink) -> None:
            self._sink = sink
            sink.on_peers([
                PeerInfo("Engine", "1", True, [
                    gate("ecu.connected"),
                    gate("ecu.bus.CAN1.connected"),
                    gate("ecu.bus.CAN1.tx"),
                    gate("ecu.bus.CAN1.rx"),
                ], connection_id=1),
                PeerInfo("Gateway", "1", True, [
                    gate("ecu.connected"),
                    gate("ecu.bus.ETH1.connected"),
                    gate("ecu.bus.ETH1.tx"),
                    gate("ecu.bus.ETH1.rx"),
                ], connection_id=2),
            ], [])
            sink.on_synced()

        async def write(self, writes, at_ns, late, timeout, *, targets=None):
            self.recorded_writes.append(list(writes))
            seq = len(self.recorded_writes)
            counts: dict[str, int] = {}
            for peer, _, _ in writes:
                counts[peer] = counts.get(peer, 0) + 1
            op = OperationInfo(
                seq=seq,
                done=True,
                targets=[
                    TargetInfo(peer=p, status="applied", applied_at_ns=20_000_000, applied_writes=n)
                    for p, n in counts.items()
                ],
            )
            self._last_op = op
            if self._sink is not None:
                self._sink.on_operations([op])
            return seq

        async def wait_queued(self, seq, timeout):
            return self._last_op

        async def close(self) -> None:
            return

    root = _simple_root(tmp_path)

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        return 0, default_check_result("simple.yaml")

    async def main() -> None:
        stub_src = _BatchedGateSource()
        server = GuiServer(Options(
            root=root,
            launcher=FakeLauncher(),
            port=0,
            token="tok",
            runtime=FakeRuntime(),
            check_runner=fake_check,
            source=lambda _addr, _tok: stub_src,
        ))
        ts = BoundTestServer(server)
        try:
            async with ts, aiohttp.ClientSession() as http:
                headers = {
                    "Authorization": "Bearer tok",
                    "Origin": f"http://127.0.0.1:{ts.port}",
                    "Content-Type": "application/json",
                }
                async with http.post(ts.make_url("/api/run"), headers=headers, json={"file": "simple.yaml"}) as r:
                    assert r.status == 200
                    started = await r.json()
                run = server.runs.current
                assert run is not None
                run.variables.connect(stub_src)

                payload = {
                    "instance": started["instance"],
                    "run_id": started["run_id"],
                    "writes": {
                        "Engine": {
                            "ecu.bus.CAN1.connected": False,
                            "ecu.bus.CAN1.tx": False,
                            "ecu.bus.CAN1.rx": True,
                        },
                        "Gateway": {
                            "ecu.bus.ETH1.tx": False,
                        },
                    },
                    "targets": {
                        "Engine": {"incarnation": "1", "connection_id": 1},
                        "Gateway": {"incarnation": "1", "connection_id": 2},
                    },
                }
                async with http.post(ts.make_url("/api/write"), headers=headers, json=payload) as r:
                    assert r.status == 200
                    body = await r.json()
                    assert body == {
                        "run_id": started["run_id"],
                        "operation": 1,
                        "all_queued": True,
                        "operation_record": {
                            "seq": 1,
                            "state": "applied",
                            "done": True,
                            "peers": {
                                "Engine": {
                                    "state": "applied",
                                    "applied_at_ms": 20,
                                    "late": False,
                                    "reason": None,
                                    "applied_writes": 3,
                                    "failed_write": None,
                                },
                                "Gateway": {
                                    "state": "applied",
                                    "applied_at_ms": 20,
                                    "late": False,
                                    "reason": None,
                                    "applied_writes": 1,
                                    "failed_write": None,
                                },
                            },
                        },
                    }

                assert stub_src.recorded_writes == [[
                    ("Engine", "ecu.bus.CAN1.connected", False),
                    ("Engine", "ecu.bus.CAN1.tx", False),
                    ("Engine", "ecu.bus.CAN1.rx", True),
                    ("Gateway", "ecu.bus.ETH1.tx", False),
                ]]

                # Non-bool write in a batch is rejected cleanly with 400 invalid-field before hitting the source.
                bad_payload = {
                    "instance": started["instance"],
                    "run_id": started["run_id"],
                    "writes": {"Engine": {"ecu.bus.CAN1.connected": False, "ecu.bus.CAN1.rx": "yes"}},
                    "targets": {"Engine": {"incarnation": "1", "connection_id": 1}},
                }
                async with http.post(ts.make_url("/api/write"), headers=headers, json=bad_payload) as r:
                    assert r.status == 400
                    err = await r.json()
                    assert err["error"]["code"] == "invalid-field"
                assert len(stub_src.recorded_writes) == 1

                # Applied bus gate writes are exported cleanly in GET /api/recording YAML.
                async with http.get(ts.make_url("/api/recording"), headers={"Authorization": "Bearer tok"}) as r:
                    assert r.status == 200
                    rec = (await r.json())["recording"]
                    assert rec["writes"] == 4
                    assert "Engine.ecu.bus.CAN1.connected: false" in rec["yaml"]
                    assert "Engine.ecu.bus.CAN1.tx: false" in rec["yaml"]
                    assert "Engine.ecu.bus.CAN1.rx: true" in rec["yaml"]
                    assert "Gateway.ecu.bus.ETH1.tx: false" in rec["yaml"]
        finally:
            await server.shutdown()

    asyncio.run(main())


def test_launcher_stamp_readonly_and_save_forgets_inspections_once(tmp_path: Path) -> None:
    """A3: Launcher.stamp is read-only and _save_locked() invalidates inspections once before _on_config_saved."""
    from vehicle_sil_gui.config_service import file_sha256

    root = _simple_root(tmp_path)

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        rel = argv[-1]
        res = default_check_result(rel)
        res["file_sha256"] = file_sha256(root / rel)
        if "--compare-commands" in argv:
            res["commands"] = "same"
        return 0, res

    async def main() -> None:
        launcher = FakeLauncher()
        launcher._stamp = (999, 42)
        assert launcher.stamp == (999, 42)
        with pytest.raises(AttributeError):
            launcher.stamp = (1, 2)  # type: ignore[misc]

        configs = ConfigService(root, launcher, check_runner=fake_check)
        events: list[str] = []
        orig_forget = configs._forget_inspections_for_file

        def tracked_forget(relative: str, resolved_path: Path | None = None) -> None:
            events.append("forget")
            orig_forget(relative, resolved_path)

        configs._forget_inspections_for_file = tracked_forget  # type: ignore[method-assign]

        async def on_saved(_relative: str) -> None:
            events.append("on_config_saved")

        configs.bind_runtime_hooks(
            not_closing=lambda: None,
            ensure_usable=launcher.probe,
            facts=configs._facts,
            on_config_saved=on_saved,
        )
        try:
            await configs.check({"file": "simple.yaml"})
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is not None
            got = await configs.get_config("simple.yaml")
            await configs.save_config({"file": "simple.yaml", "text": got["text"] + "# saved\n", "stamp": got["stamp"]})
            assert events == ["forget", "on_config_saved"]
            assert await configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")) is None
        finally:
            await configs.cleanup()

    asyncio.run(main())


def test_resolve_scenario_and_inspection_hashing_offload_off_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A6: ConfigService.resolve_scenario, _update_inspection_cache, and cached_inspection offload I/O."""
    import threading
    from vehicle_sil_gui import config_service as cs_mod

    root = _simple_root(tmp_path)
    (root / "scenarios").mkdir()
    (root / "scenarios" / "s.yaml").write_text("vehicle_sil_scenario: 2\nname: s\n", encoding="utf-8")

    orig_resolve = cs_mod.resolve_scenario
    orig_sha = cs_mod.file_sha256
    resolve_tids: list[int] = []
    sha_tids: list[int] = []
    ident_tids: list[int] = []
    pause_sha: threading.Event | None = None
    entered_sha: threading.Event | None = None

    def tracked_resolve(cfg_root, cfg, wanted):
        resolve_tids.append(threading.get_ident())
        return orig_resolve(cfg_root, cfg, wanted)

    def tracked_sha(path: Path) -> str | None:
        sha_tids.append(threading.get_ident())
        if entered_sha is not None:
            entered_sha.set()
        if pause_sha is not None:
            pause_sha.wait(timeout=5.0)
        return orig_sha(path)

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        rel = argv[-1]
        res = default_check_result(rel)
        res["file_sha256"] = orig_sha(root / rel)
        return 0, res

    async def main() -> None:
        nonlocal pause_sha, entered_sha
        loop_tid = threading.get_ident()
        monkeypatch.setattr(cs_mod, "resolve_scenario", tracked_resolve)
        monkeypatch.setattr(cs_mod, "file_sha256", tracked_sha)

        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        orig_ident = configs._file_identity

        def tracked_ident(relative: str):
            ident_tids.append(threading.get_ident())
            return orig_ident(relative)

        try:
            cfg = configs.resolve("simple.yaml")
            assert await configs.resolve_scenario(cfg, None) is None
            assert resolve_tids == []
            assert await configs.resolve_scenario(cfg, "scenarios/s.yaml") == "scenarios/s.yaml"
            assert len(resolve_tids) == 1 and resolve_tids[0] != loop_tid

            await configs.check({"file": "simple.yaml"})
            assert len(sha_tids) >= 1 and all(tid != loop_tid for tid in sha_tids)
            after_check_hashes = len(sha_tids)

            configs._file_identity = tracked_ident  # type: ignore[method-assign]
            cached = await configs.cached_inspection("simple.yaml")
            assert cached is not None and cached.hot.hot is True
            assert len(sha_tids) == after_check_hashes + 1 and sha_tids[-1] != loop_tid
            assert ident_tids and all(tid != loop_tid for tid in ident_tids)

            # Concurrent invalidation while file_sha256 runs off-loop must fail closed (return None).
            entered_sha = threading.Event()
            pause_sha = threading.Event()
            task = asyncio.create_task(configs.cached_inspection("simple.yaml", configs.stamp("simple.yaml")))
            await asyncio.to_thread(entered_sha.wait, 5.0)
            configs._inspections.clear()
            pause_sha.set()
            assert await task is None
        finally:
            if pause_sha is not None:
                pause_sha.set()
            await configs.cleanup()

    asyncio.run(main())

