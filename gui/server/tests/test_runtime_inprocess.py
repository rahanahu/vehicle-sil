"""In-process GuiServer lifecycle tests using aiohttp TestServer and FakeRuntime (zero OS subprocesses)."""

from __future__ import annotations

import asyncio
from pathlib import Path

from conftest import is_ended, is_synced, is_variables
from fake_runtime import FakeRun, FakeRuntime, default_check_result, in_process_gui

from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.source import PeerInfo, Sink, SnapshotInfo, TimeInfo


def _simple_config(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    return root


def _is_problem(code: str):
    return lambda m: m.get("type") == "error" and m.get("code") == code


def test_full_run_lifecycle_and_request_cleanup(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            status, body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert status == 200 and body == {"instance": app.server.instance, "run_id": f"{app.server.instance}-1"}
            run = app.runtime.runs[0]
            assert run.started.is_set()
            request_file = run.spec.request
            assert request_file.is_file()

            run.emit("run_start", run="r-1")
            run.emit("phase", phase="running")
            run.emit("time", sim_ms=500, actual_speed=1.0, late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0)
            run.emit("state", rev=1, paused=False, running=True, paused_at_ms=None, speed="max", allowed={})
            run.emit("result", result={"vehicle_sil_run": 3, "result": "passed", "end": "completed", "ok": True})
            await run.finish(returncode=0)

            messages = await sock.until(is_ended)
            ended = messages[-1]["session"]
            assert ended["state"] == "ended"
            assert ended["result"]["result"] == "passed"
            assert ended["launcher"]["exit_code"] == 0
            assert not request_file.exists()
            await sock.close()

    asyncio.run(main())


def test_stop_and_force_stop_and_idempotency(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            status, started1 = await app.client.post("api/run", {"file": "simple.yaml"})
            assert status == 200
            target1 = {"run_id": started1["run_id"], "instance": started1["instance"]}
            run1 = app.runtime.runs[0]

            s1, _ = await app.client.post("api/stop-session", target1)
            s2, _ = await app.client.post("api/stop-session", target1)  # duplicate non-force stop sends nothing
            s3, _ = await app.client.post("api/stop-session", {**target1, "force": True})
            s4, _ = await app.client.post("api/stop-session", {**target1, "force": True})  # already forced
            assert (s1, s2, s3, s4) == (200, 200, 200, 200)
            assert run1.stops == ["graceful", "force"]
            await run1.finish(returncode=0)

            # A fresh run stopped immediately with force=True receives a single force stop command.
            status, started2 = await app.client.post("api/run", {"file": "simple.yaml"})
            assert status == 200
            target2 = {"run_id": started2["run_id"], "instance": started2["instance"]}
            run2 = app.runtime.runs[1]
            status, _ = await app.client.post("api/stop-session", {**target2, "force": True})
            assert status == 200 and run2.stops == ["force"]
            await run2.finish(returncode=0)

    asyncio.run(main())


def test_stop_not_delivered_when_input_closed(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            status, started = await app.client.post("api/run", {"file": "simple.yaml"})
            assert status == 200
            run = app.runtime.runs[0]
            run.input_open = False

            status, body = await app.client.post(
                "api/stop-session", {"run_id": started["run_id"], "instance": started["instance"]},
            )
            assert status == 200 and body == started
            await sock.until(_is_problem("stop-not-delivered"))
            _, sess = await app.client.get("api/session")
            assert sess["session"]["stop"] == "requested"
            await run.finish(returncode=1)
            await sock.close()

    asyncio.run(main())


def test_stop_session_rejects_during_startup_and_wrong_targets(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        runtime = FakeRuntime()
        runtime.start_gate = asyncio.Event()
        async with in_process_gui(root, runtime=runtime) as app:
            start_task = asyncio.create_task(app.client.post("api/run", {"file": "simple.yaml"}))
            await runtime.start_entered.wait()

            # api/stop-session during startup is rejected with 409 session-changed and writes no stop.
            st_targeted, err_targeted = await app.client.post(
                "api/stop-session", {"run_id": f"{app.server.instance}-1", "instance": app.server.instance},
            )
            assert st_targeted == 409 and err_targeted["error"]["code"] == "session-changed"

            runtime.start_gate.set()
            st_run, run_body = await start_task
            assert st_run == 200
            run = runtime.runs[0]
            assert run.stops == []

            # Wrong run_id / wrong instance on api/stop-session is rejected after start too.
            st_wrong_sid, err_wrong_sid = await app.client.post(
                "api/stop-session", {"run_id": f"{app.server.instance}-999", "instance": app.server.instance},
            )
            st_wrong_inst, err_wrong_inst = await app.client.post(
                "api/stop-session", {"run_id": run_body["run_id"], "instance": "wrong"},
            )
            assert st_wrong_sid == 409 and err_wrong_sid["error"]["code"] == "session-changed"
            assert st_wrong_inst == 409 and err_wrong_inst["error"]["code"] == "session-changed"
            assert run.stops == []

            st_ok, stop_body = await app.client.post(
                "api/stop-session", {"run_id": run_body["run_id"], "instance": app.server.instance},
            )
            assert st_ok == 200 and stop_body == run_body
            assert run.stops == ["graceful"]

            await run.finish(returncode=0)

            # Delayed stop targeting run 1 must not affect a subsequent run 2.
            runtime.start_gate = None
            st_run2, run2_body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st_run2 == 200 and run2_body["run_id"] != run_body["run_id"]
            st_stale, err_stale = await app.client.post(
                "api/stop-session", {"run_id": run_body["run_id"], "instance": app.server.instance},
            )
            assert st_stale == 409 and err_stale["error"]["code"] == "session-changed"
            assert runtime.runs[1].stops == []
            await runtime.runs[1].finish(returncode=0)

            # Invalid payloads and removed unscoped POST api/stop.
            for bad in (
                *({"run_id": v, "instance": "x"} for v in (None, 0, -1, True, "", 1.5)),
                {"run_id": "inst-1"},
                {"run_id": "inst-1", "instance": "x", "forse": True},
                {"session": 1, "instance": "x"},
            ):
                st_bad, err_bad = await app.client.post("api/stop-session", bad)
                assert st_bad == 400 and err_bad["error"]["code"] == "invalid-field", (bad, err_bad)
            st_old, err_old = await app.client.post("api/stop", {})
            assert st_old == 404 and err_old["error"]["code"] == "not-found"

    asyncio.run(main())


def test_time_commands_order_and_input_errors(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            # Missing instance/run_id -> 400 invalid-field; no run active with target -> 409 session-changed.
            st, err = await app.client.post("api/time", {"command": "pause"})
            assert st == 400 and err["error"]["code"] == "invalid-field"
            st, err = await app.client.post("api/time", {
                "command": "pause", "run_id": "1", "instance": app.server.instance,
            })
            assert st == 409 and err["error"]["code"] == "session-changed"

            st, run_body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200
            rid = run_body["run_id"]
            target = {"run_id": rid, "instance": app.server.instance}
            run = app.runtime.runs[0]

            cmds = [
                {"command": "pause", "id": 1},
                {"command": "step", "ms": 20, "id": 2},
                {"command": "resume", "id": 3},
                {"command": "speed", "value": 2.0, "id": 4},
                {"command": "run_until", "at_ms": 500, "id": 5},
            ]
            for c in cmds:
                st, ans = await app.client.post("api/time", {**c, **target})
                assert st == 200 and ans == {"run_id": rid, "command": c}
            assert run.time_commands == cmds

            # Targeted time command for wrong run_id/instance -> 409 session-changed.
            st, err = await app.client.post("api/time", {
                "command": "pause", "run_id": f"{rid}-stale", "instance": app.server.instance,
            })
            assert st == 409 and err["error"]["code"] == "session-changed"

            # Drain failure -> 409 not-running.
            run.drain_ok = False
            st, err = await app.client.post("api/time", {"command": "pause", **target})
            assert st == 409 and err["error"]["code"] == "not-running"

            # Closed input -> 409 not-running.
            run.drain_ok = True
            run.input_open = False
            st, err = await app.client.post("api/time", {"command": "pause", **target})
            assert st == 409 and err["error"]["code"] == "not-running"

            await run.finish(returncode=0)

    asyncio.run(main())


def test_concurrent_run_conflicts_and_start_failure_cleanup(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        runtime = FakeRuntime()
        runtime.start_gate = asyncio.Event()
        async with in_process_gui(root, runtime=runtime) as app:
            # First run blocked inside start_run -> second run gets 409 starting.
            t1 = asyncio.create_task(app.client.post("api/run", {"file": "simple.yaml"}))
            await runtime.start_entered.wait()
            st_dup, err_dup = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st_dup == 409 and err_dup["error"]["code"] == "starting"

            # Fail start_run with Refused(502, "launcher-start") -> server recovers cleanly for next run.
            runtime.start_error = Refused(502, "launcher-start", "cannot start fake launcher")
            runtime.start_gate.set()
            st_fail, err_fail = await t1
            assert st_fail == 502 and err_fail["error"]["code"] == "launcher-start"
            assert not runtime.runs

            # Next start succeeds -> another run while active gets 409 already-running.
            runtime.start_error = None
            runtime.start_gate = None
            st_ok, _ = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st_ok == 200
            st_busy, err_busy = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st_busy == 409 and err_busy["error"]["code"] == "already-running"
            await runtime.runs[0].finish(returncode=0)

    asyncio.run(main())


def test_line_too_long_stderr_hiding_and_crash_problems(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            status, _ = await app.client.post("api/run", {"file": "simple.yaml", "stop_at_ms": 2500})
            assert status == 200
            run = app.runtime.runs[0]

            run.emit_raw(None)  # triggers line-too-long + preflight_timing fallback before `check` event
            msg = (await sock.until(_is_problem("line-too-long")))[-1]
            assert msg["code"] == "line-too-long"
            run.emit_stderr(f"failed near {run.spec.request}, line 7")
            await run.finish(returncode=2, output_cut=True)

            await sock.until(is_ended)
            _, sess = await app.client.get("api/session")
            session = sess["session"]
            codes = [p["code"] for p in session["problems"]]
            assert codes == ["line-too-long", "launcher-stderr", "output-left-open", "no-result"]
            stderr_problem = next(p for p in session["problems"] if p["code"] == "launcher-stderr")
            assert str(run.spec.request) not in stderr_problem["message"]
            assert "the request" in stderr_problem["message"]
            assert session["stop_at_ms"] == 2500
            await sock.close()

    asyncio.run(main())


class _FakeSource:
    def __init__(self) -> None:
        self.closed = False
        self._sink: Sink | None = None

    def start(self, sink: Sink) -> None:
        self._sink = sink
        sink.on_peers([PeerInfo(name="Engine", incarnation="1", connected=True, variables=[
            {"name": "speed", "type": "real", "role": "output", "unit": "rpm",
             "min": None, "max": None, "step": None, "description": "", "enum": [], "availability": None},
        ])], [])
        sink.on_time(TimeInfo(now_ns=0, paused=False, running=True, ended=False))
        sink.on_synced()

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
        return SnapshotInfo(TimeInfo(0, False, True, False), {p: None for p in peers}, False)

    async def read_operation(self, seq: int, timeout_s: float):
        return None

    async def wait_queued(self, seq: int, timeout_s: float):
        return None

    async def write(self, writes, at_ns, late, timeout_s: float, *, targets=None) -> int:
        return 1

    async def close(self) -> None:
        self.closed = True


def test_run_finish_without_process_exit_closes_variables(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)
    sources: list[_FakeSource] = []

    def make_source(address: str, token: str) -> _FakeSource:
        src = _FakeSource()
        sources.append(src)
        return src

    async def main() -> None:
        async with in_process_gui(root, source=make_source) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            status, _ = await app.client.post("api/run", {"file": "simple.yaml"})
            assert status == 200
            run = app.runtime.runs[0]
            creds = run.spec.credentials
            assert creds is not None and creds.is_file()

            run.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=True)
            await sock.until(is_variables("ready"))
            assert not creds.exists()
            assert len(sources) == 1 and not sources[0].closed

            # Ending the run window without exiting the process closes Variables and ends Session.
            await run.finish(process_exited=False)
            await sock.until(is_variables("ended"))
            await sock.until(is_ended)
            assert sources[0].closed
            assert app.server.runs.session is not None and app.server.runs.session.state == "ended"
            await sock.close()

    asyncio.run(main())


def test_shutdown_hurry_escalation_and_kill_all(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    async def main() -> None:
        # 1) shutdown while a start_run is in flight waits for start_run then stops it, while rejecting new starts.
        rt1 = FakeRuntime()
        rt1.start_gate = asyncio.Event()
        async with in_process_gui(root, runtime=rt1, stop_timeout_s=0.2) as app:
            start_task = asyncio.create_task(app.client.post("api/run", {"file": "simple.yaml"}))
            await rt1.start_entered.wait()
            shutdown_task = asyncio.create_task(app.server.shutdown())
            while not app.server.runs._closing:
                await asyncio.sleep(0)
            rt1.start_gate.set()
            st, body = await start_task
            await shutdown_task
            assert st == 503 and body["error"]["code"] == "shutting-down"
            assert len(rt1.runs) == 1 and rt1.runs[0].shutdown_requested.is_set()
            assert rt1.runs[0].finished.is_set()

        # 2) unresponsive run escalates on second shutdown() (`hurry`) and kill_all delegates to runtime.
        rt2 = FakeRuntime(escalate_wait_s=0.05)
        rt2.shutdown_auto_finish = False
        async with in_process_gui(root, runtime=rt2, stop_timeout_s=5.0) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            st, _ = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200
            run = rt2.runs[0]

            first = asyncio.create_task(app.server.shutdown())
            await run.shutdown_requested.wait()
            assert not run.escalated
            await app.server.shutdown()  # sets hurry
            await first
            assert run.escalated and run.killed and run.finished.is_set()
            app.server.kill_all()
            assert rt2.kill_all_called == 1
            await sock.close()

    asyncio.run(main())


class _GatedFakeRun(FakeRun):
    """FakeRun that uses staged Session buffering, with a hook run inside start(sink)."""

    waits_for_check = True

    def __init__(self, spec, *, pid: int, on_done, on_start):
        super().__init__(spec, pid=pid, on_done=on_done)
        self._on_start = on_start

    def start(self, sink) -> None:
        super().start(sink)
        self._on_start(self)


class _GatedFakeRuntime(FakeRuntime):
    def __init__(self, on_start):
        super().__init__()
        self._on_start = on_start

    async def start_run(self, spec):
        self.start_entered.set()
        self._next_pid += 1
        run = _GatedFakeRun(spec, pid=self._next_pid, on_done=self._active.discard, on_start=self._on_start)
        self.runs.append(run)
        self._active.add(run)
        return run


def test_prestart_gate_buffered_exit_does_not_push_intermediate_allowed(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    def on_start(run: _GatedFakeRun) -> None:
        run.emit("run_start", run="r-1")
        run.emit("check", check=default_check_result("simple.yaml"))
        run.emit("log", source="Dashboard", line="before crash")
        run.emit_stderr("dying on purpose")
        # Launcher exits while Session is still staged, before on_run_finished runs.
        run.exit_process(70)

    async def main() -> None:
        runtime = _GatedFakeRuntime(on_start)
        async with in_process_gui(root, runtime=runtime) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)

            st, body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200
            assert body == {"instance": app.server.instance, "run_id": f"{app.server.instance}-1"}

            await runtime.runs[0].finish(returncode=70, process_exited=False)
            await sock.until(is_ended)

            allowed_frames = [m for m in sock.received if m["type"] == "allowed"]
            assert [m["allowed"]["start"]["reason"] for m in allowed_frames] == ["starting"]
            sessions = [m["session"] for m in sock.received if m["type"] == "session"]
            assert [s["state"] for s in sessions] == ["running", "ended"]
            assert sessions[0]["allowed"]["start"]["reason"] == "already-running"
            assert sessions[-1]["allowed"]["start"]["ok"] is True
            assert sessions[-1]["allowed"]["stop"]["reason"] == "not-running"
            assert sessions[-1]["allowed"]["force"]["reason"] == "not-running"
            await sock.close()

    asyncio.run(main())


def test_prestart_gate_buffered_finish_preserves_ended_allowed_and_allows_next_run(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    def on_start(run: _GatedFakeRun) -> None:
        async def drive() -> None:
            run.emit("run_start", run="r-1")
            run.emit("check", check=default_check_result("simple.yaml"))
            run.emit_stderr("dying immediately")
            run.exit_process(70)
            # While session.staged is True, on_run_finished and on_run_cleanup stage without yielding,
            # so finish + cleanup land in staged buffers before _start() wakes from check_decision.wait().
            await run.finish(returncode=70, process_exited=False)

        asyncio.create_task(drive())

    async def main() -> None:
        runtime = _GatedFakeRuntime(on_start)
        async with in_process_gui(root, runtime=runtime) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)

            st, body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200
            r1 = f"{app.server.instance}-1"
            r2 = f"{app.server.instance}-2"
            assert body == {"instance": app.server.instance, "run_id": r1}

            await sock.until(is_ended)

            # Start a second run and wait for it to end as a deterministic WS FIFO fence: any
            # trailing frame from run 1 would arrive before run 2's frames without needing a sleep.
            st2, body2 = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st2 == 200 and body2["run_id"] == r2
            await sock.until(lambda m: m.get("type") == "session" and m["session"]["id"] == r2
                             and m["session"]["state"] == "ended")

            allowed_frames = [m for m in sock.received if m["type"] == "allowed"]
            assert [m["allowed"]["start"]["reason"] for m in allowed_frames] == ["starting", "starting"]
            sessions = [m["session"] for m in sock.received if m["type"] == "session"]
            assert [(s["id"], s["state"]) for s in sessions] == [
                (r1, "running"),
                (r1, "ended"),
                (r2, "running"),
                (r2, "ended"),
            ]
            for ended_session in (sessions[1], sessions[3]):
                ended_allowed = ended_session["allowed"]
                assert ended_allowed["start"]["ok"] is True
                assert ended_allowed["stop"]["reason"] == "not-running"
                assert ended_allowed["force"]["reason"] == "not-running"
            await sock.close()

    asyncio.run(main())


def test_shutdown_waits_for_prestart_gate_buffered_finish_and_cleanup(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    def on_start(run: _GatedFakeRun) -> None:
        async def drive() -> None:
            run.emit("run_start", run="r-1")
            run.emit("check", check=default_check_result("simple.yaml"))
            run.exit_process(70)
            await run.finish(returncode=70, process_exited=False)

        asyncio.create_task(drive())

    async def main() -> None:
        runtime = _GatedFakeRuntime(on_start)
        async with in_process_gui(root, runtime=runtime) as app:
            entered = asyncio.Event()
            release = asyncio.Event()
            orig_close_variables = app.server.runs._close_variables

            async def gated_close_variables(run, **kwargs) -> None:
                entered.set()
                await release.wait()
                await orig_close_variables(run, **kwargs)

            app.server.runs._close_variables = gated_close_variables  # type: ignore[method-assign]

            start_task = asyncio.create_task(app.client.post("api/run", {"file": "simple.yaml"}))
            await entered.wait()

            # The handle already finished into gate.buffer, so runtime.active_pids() is empty;
            # shutdown() must still wait via _started until post_run() finishes draining and cleanup.
            assert runtime.active_pids() == []
            assert not app.server.runs._started.is_set()
            shutdown_task = asyncio.create_task(app.server.shutdown())
            for _ in range(5):
                await asyncio.sleep(0)
            assert not shutdown_task.done()
            assert not app.server.ws.hub.closed

            release.set()
            st, body = await start_task
            await shutdown_task
            assert st == 503 and body["error"]["code"] == "shutting-down"
            assert app.server.runs._started.is_set()
            assert app.server.runs._starts_in_flight == 0
            assert not app.server.runs._runs

    asyncio.run(main())


def test_prestart_gate_buffers_and_replays_parsed_events(tmp_path: Path) -> None:
    root = _simple_config(tmp_path)

    def on_start(run: _GatedFakeRun) -> None:
        run.emit_event("run_start", run="r-1")
        run.emit_event("check", check=default_check_result("simple.yaml"))
        run.emit_event("log", source="Engine", line="via event")

    async def main() -> None:
        runtime = _GatedFakeRuntime(on_start)
        async with in_process_gui(root, runtime=runtime) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            st, body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200 and body == {"instance": app.server.instance, "run_id": f"{app.server.instance}-1"}
            run = runtime.runs[0]
            run.emit_event("result", result={"vehicle_sil_run": 3, "result": "passed", "end": "completed", "ok": True})
            await run.finish(returncode=0)
            msgs = await sock.until(is_ended)
            assert any(m["type"] == "event" and m["event"]["event"] == "log" and m["event"]["line"] == "via event"
                       for m in msgs)
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            await sock.close()

    asyncio.run(main())


def test_send_time_run_until_unsettles_variables(tmp_path: Path) -> None:
    """B-2: POST /api/time run_until must unsettle Variables just like resume and step."""
    from vehicle_sil_gui.source import ListSample

    root = _simple_config(tmp_path)

    class _PausedSource(_FakeSource):
        def __init__(self) -> None:
            super().__init__()
            self.snapshot_calls = 0

        def start(self, sink: Sink) -> None:
            self._sink = sink
            sink.on_peers([PeerInfo(name="Engine", incarnation="1", connected=True, variables=[
                {"name": "speed", "type": "real", "role": "output", "unit": "rpm",
                 "min": None, "max": None, "step": None, "description": "", "enum": [], "availability": None},
            ])], [])
            sink.on_time(TimeInfo(now_ns=100_000_000, paused=True, running=True, ended=False))
            sink.on_synced()

        async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
            self.snapshot_calls += 1
            sample = ListSample(
                incarnation="1", time_ns=100_000_000, sequence=1,
                values=[1000.0],
            )
            return SnapshotInfo(
                TimeInfo(100_000_000, True, True, False),
                {p: sample for p in peers},
                True,
            )

    async def main() -> None:
        src = _PausedSource()
        async with in_process_gui(root, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid = run_body["run_id"]
            target = {"run_id": rid, "instance": app.server.instance}
            run = app.server.runs.current
            assert run is not None
            app.runtime.runs[0].emit("control_server", address="127.0.0.1:12345", tls=False, credentials=True)
            assert run.variables.state == "ready"

            # First refresh settles the paused snapshot so standing-read throttling activates.
            await run.variables.refresh(["Engine"])
            assert src.snapshot_calls == 1
            epoch0 = run.variables._epoch
            # While settled, an immediate refresh is throttled by STANDING_READ_S.
            await run.variables.refresh(["Engine"])
            assert src.snapshot_calls == 1

            # Non-advancing commands (pause, speed) keep the standing snapshot settled.
            for cmd in ({"command": "pause"}, {"command": "speed", "value": 2.0}):
                st, _ = await app.client.post("api/time", {**cmd, **target})
                assert st == 200
                assert run.variables._epoch == epoch0

            # Advancing commands (run_until, step, resume) all unsettle so paused is cleared and next refresh reads.
            expected_calls = 1
            for cmd in (
                {"command": "run_until", "at_ms": 500},
                {"command": "step", "ms": 20},
                {"command": "resume"},
            ):
                before_epoch = run.variables._epoch
                st, _ = await app.client.post("api/time", {**cmd, **target})
                assert st == 200
                assert run.variables._epoch == before_epoch + 1, cmd
                assert run.variables._news is True, cmd
                await run.variables.refresh(["Engine"])
                expected_calls += 1
                assert src.snapshot_calls == expected_calls, cmd

            await app.runtime.runs[0].finish(returncode=0)

    asyncio.run(main())


def test_discard_failed_start_removes_timeline_and_canlog_sidecar(tmp_path: Path) -> None:
    """R-4: _discard_failed_start() removes both the timeline file and its sibling .canlog sidecar."""
    from vehicle_sil_gui.timelines import can_log_path_for

    root = _simple_config(tmp_path)
    created: list[Path] = []

    def on_start(run: _GatedFakeRun) -> None:
        tl = run.spec.timeline
        assert tl is not None
        tl.write_text("partial", encoding="utf-8")
        sidecar = can_log_path_for(tl)
        sidecar.write_bytes(b"VSCAN001")
        created.extend([tl, sidecar])
        run.emit_event("run_start", run="r-1")
        failed = default_check_result("simple.yaml")
        failed["result"] = "failed"
        failed["errors"] = 1
        failed["findings"] = [{"severity": "error", "code": "bad", "message": "boom"}]
        run.emit_event("check", check=failed)
        asyncio.create_task(run.finish(returncode=1))

    async def main() -> None:
        runtime = _GatedFakeRuntime(on_start)
        async with in_process_gui(root, runtime=runtime) as app:
            st, err = await app.client.post("api/run", {"file": "simple.yaml", "record_can": True})
            assert st == 422 and err["error"]["code"] == "check-failed"
            assert len(created) == 2
            tl, sidecar = created
            assert not tl.exists()
            assert not sidecar.exists()

    asyncio.run(main())


def test_scenario_step_failure_and_can_evidence_survive_session_reconnect(tmp_path: Path) -> None:
    """GET /api/session reconnect preserves step.failure and step.can_evidence (including []/0 and oversized results)."""
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.session_projection import Limits

    root = _simple_config(tmp_path)
    (root / "scenarios").mkdir()
    (root / "scenarios" / "check.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

    can_ev_zero = {
        "network": "CAN1",
        "kind": "raw",
        "can_id": 0x123,
        "extended": False,
        "matched_count": 0,
        "signals": [],
    }
    step1_failure = {
        "at_ms": 150.0,
        "code": "scenario-failed",
        "conditions": [
            {
                "variable": "Dashboard.speed",
                "expected": [{"op": "ge", "value": 1500, "tolerance": None}],
                "actual": 1200,
                "sample_ms": 150.0,
            },
        ],
        "writes": [
            {
                "variable": "Engine.throttle",
                "at_ms": 50.0,
                "value": 50,
                "applied": False,
                "reason": "late",
            },
        ],
    }
    step2_failure = {
        "at_ms": 200.0,
        "code": "scenario-failed",
        "conditions": [],
        "writes": [],
    }

    async def main() -> None:
        async with in_process_gui(root) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            status, _ = await app.client.post(
                "api/run", {"file": "simple.yaml", "scenario": "scenarios/check.yaml"},
            )
            assert status == 200
            run = app.runtime.runs[0]
            assert run.started.is_set()

            run.emit("run_start", run="r-1")
            run.emit("phase", phase="running")
            # Live step 1: plain failed step (no failure object yet, no can_evidence)
            run.emit(
                "scenario_step",
                index=1,
                line=5,
                kind="expect",
                text="expect Dashboard.speed ge 1500",
                status="failed",
                start_ms=50.0,
                at_ms=150.0,
                end_ms=150.0,
                code="scenario-failed",
                message="actual 1200",
            )
            # Live step 2: expect_can failed with can_evidence (matched_count=0, signals=[]) and no failure yet
            run.emit(
                "scenario_step",
                index=2,
                line=10,
                kind="expect_can",
                text="expect_can CAN1 0x123",
                status="failed",
                start_ms=150.0,
                at_ms=200.0,
                end_ms=200.0,
                code="scenario-failed",
                message="no matching CAN frame",
                can_evidence=can_ev_zero,
            )
            await sock.until(
                lambda m: m.get("type") == "event"
                and m["event"].get("event") == "scenario_step"
                and m["event"].get("index") == 2
            )

            # Mid-run GET /api/session reconnect before result
            st, mid = await app.client.get("api/session")
            assert st == 200
            C.SessionResponse.model_validate(mid)
            mid_steps = mid["session"]["scenario"]["steps"]
            assert "failure" not in mid_steps[0] and "can_evidence" not in mid_steps[0]
            assert "failure" not in mid_steps[1]
            assert mid_steps[1]["can_evidence"] == can_ev_zero

            # Final result arrives (with huge padding so summary.result is oversized and stripped,
            # verifying summary.scenario.steps remains authoritative on reconnect)
            run.emit(
                "result",
                result={
                    "vehicle_sil_run": 3,
                    "result": "failed",
                    "end": "completed",
                    "ok": False,
                    "padding": "x" * (Limits().object_bytes + 1024),
                    "scenario": {
                        "file": "scenarios/check.yaml",
                        "name": "check",
                        "status": "failed",
                        "over_at_ms": 200.0,
                        "steps": [
                            {
                                "index": 1,
                                "line": 5,
                                "kind": "expect",
                                "text": "expect Dashboard.speed ge 1500",
                                "status": "failed",
                                "start_ms": 50.0,
                                "at_ms": 150.0,
                                "end_ms": 150.0,
                                "code": "scenario-failed",
                                "message": "actual 1200",
                                "failure": step1_failure,
                            },
                            {
                                "index": 2,
                                "line": 10,
                                "kind": "expect_can",
                                "text": "expect_can CAN1 0x123",
                                "status": "failed",
                                "start_ms": 150.0,
                                "at_ms": 200.0,
                                "end_ms": 200.0,
                                "code": "scenario-failed",
                                "message": "no matching CAN frame",
                                "can_evidence": can_ev_zero,
                                "failure": step2_failure,
                            },
                        ],
                    },
                },
            )
            await run.finish(returncode=1)
            await sock.until(is_ended)

            # Post-end GET /api/session reconnect preserves both failure and can_evidence even when result was oversized
            st, after = await app.client.get("api/session")
            assert st == 200
            C.SessionResponse.model_validate(after)
            assert "scenario" not in after["session"]["result"]
            after_steps = after["session"]["scenario"]["steps"]
            assert after_steps[0]["failure"] == step1_failure
            assert "can_evidence" not in after_steps[0]
            assert after_steps[1]["failure"] == step2_failure
            assert after_steps[1]["can_evidence"] == can_ev_zero
            await sock.close()

    asyncio.run(main())
