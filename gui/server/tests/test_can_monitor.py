"""Tests for standalone passive external SIL Kit CAN monitor endpoints and WS integration."""

from __future__ import annotations

import asyncio
import json

import pytest
from conftest import CONFIGS
from fake_runtime import DEFAULT_FEATURES, in_process_gui

from vehicle_sil_gui.can_monitor import MAX_STDERR_BYTES
from vehicle_sil_gui.can_trace import CanLimits


def test_can_monitor_loopback_ssrf_and_input_validation() -> None:
    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            # Initial state is null monitor
            status, body = await env.client.get("api/can-monitor")
            assert status == 200
            assert body == {"instance": env.server.instance, "monitor": None}

            # Reject non-loopback URIs (SSRF defense), bad schemes, paths, ports, control chars
            bad_uris = [
                "silkit://192.168.1.10:8500",
                "silkit://10.0.0.1:8500",
                "silkit://example.com:8500",
                "silkit://0.0.0.0:8500",
                "silkit://[::]:8500",
                "http://127.0.0.1:8500",
                "silkit://127.0.0.1:8500/path",
                "silkit://127.0.0.1:0",
                "silkit://127.0.0.1:70000",
                "silkit://127.0.0.1:8500\n",
                "",
            ]
            for uri in bad_uris:
                st, err = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": uri, "networks": ["CAN1"]},
                )
                assert st == 400, (uri, st, err)
                assert err["error"]["code"] == "invalid-field", (uri, err)

            # Reject invalid networks (empty, duplicate, >32, control chars) and bad participant_name
            bad_payloads = [
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": []},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": [""]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["   "]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1", "CAN1"]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": [f"CAN{i}" for i in range(33)]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1\n"]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["--help"]},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"], "participant_name": ""},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"], "participant_name": "-bad"},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"], "participant_name": "a\x00b"},
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"], "participant_name": None},
            ]
            for payload in bad_payloads:
                st, err = await env.client.post("api/can-monitor", payload)
                assert st == 400, (payload, st, err)
                assert err["error"]["code"] == "invalid-field", (payload, err)

    asyncio.run(scenario())


def test_can_monitor_feature_gate_returns_400_unsupported() -> None:
    async def scenario() -> None:
        features_without = tuple(f for f in DEFAULT_FEATURES if f != "can-monitor")
        async with in_process_gui(CONFIGS, features=features_without) as env:
            status, body = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert status == 400, body
            assert body["error"]["code"] == "unsupported"

    asyncio.run(scenario())


def test_can_monitor_live_stream_untimed_frames_and_clean_stop(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    calls_file = tmp_path / "calls.jsonl"
    monkeypatch.setenv("REPLAY_CALLS", str(calls_file))

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                await sock.until(lambda m: m["type"] == "synced")
                await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})

                status, started = await env.client.post(
                    "api/can-monitor",
                    {
                        "registry_uri": "silkit://localhost:8500",
                        "networks": ["CAN1"],
                        "participant_name": "MyMon",
                    },
                )
                assert status == 200, started
                mon = started["monitor"]
                assert mon["id"] == "can-monitor-1"
                assert mon["registry_uri"] == "silkit://localhost:8500"
                assert mon["networks"] == ["CAN1"]
                assert mon["participant_name"] == "MyMon"

                # Wait for recording can_status + untimed frames batch over WS
                got = await sock.until(lambda m: m["type"] == "can_frames" and len(m["frames"]) >= 2)
                status_msgs = [m for m in sock.received if m["type"] == "can_status"]
                assert any(
                    m["run_id"] == "can-monitor-1"
                    and (m.get("monitor") or {}).get("registry_uri") == "silkit://localhost:8500"
                    and m["can"]["state"] == "recording"
                    for m in status_msgs
                ), status_msgs

                frame_msg = next(m for m in got if m["type"] == "can_frames")
                assert frame_msg["run_id"] == "can-monitor-1"
                assert frame_msg["networks"] == ["CAN1"]
                assert frame_msg["frames"][0][1] is None  # untimed external frame
                assert frame_msg["frames"][0][3] == 0x123
                assert frame_msg["frames"][1][3] == 0x18EAFF17

                # Verify CLI invocation passed exact arguments
                recorded_calls = [json.loads(line) for line in calls_file.read_text().splitlines() if line.strip()]
                monitor_call = next(c for c in recorded_calls if c[:1] == ["monitor"])
                assert monitor_call == [
                    "monitor", "--registry", "silkit://localhost:8500",
                    "--network", "CAN1", "--json", "--stdin-commands", "--name", "MyMon",
                ]

                # Late-joining WS client receives hello.can_monitor
                late = await env.client.ws()
                try:
                    late_msgs = await late.until(lambda m: m["type"] == "synced")
                    hello = late_msgs[0]
                    assert hello["type"] == "hello"
                    assert hello["can_monitor"]["id"] == "can-monitor-1"
                    assert hello["can_monitor"]["state"] == "recording"
                    assert hello["can_monitor"]["can"]["total_frames"] == 2
                finally:
                    await late.close()

                # Stop gracefully via POST /api/can-monitor/stop
                stop_status, stopped = await env.client.post("api/can-monitor/stop", {})
                assert stop_status == 200, stopped
                assert stopped["monitor"]["state"] == "ended"
                assert stopped["monitor"]["error"] is None

                ended_msgs = await sock.until(
                    lambda m: m["type"] == "can_status"
                    and m["run_id"] == "can-monitor-1"
                    and m["can"]["state"] == "ended"
                )
                assert ended_msgs[-1]["monitor"]["state"] == "ended"

                # Second stop is idempotent
                stop2_status, stopped2 = await env.client.post("api/can-monitor/stop", {})
                assert stop2_status == 200
                assert stopped2["monitor"]["state"] == "ended"
            finally:
                await sock.close()

    asyncio.run(scenario())


def test_can_monitor_mutual_exclusion_with_run_and_source_switching() -> None:
    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            # 1. Start standalone monitor -> cannot start another monitor or a Run
            st, body = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st == 200, body

            st_dup, err_dup = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st_dup == 409 and err_dup["error"]["code"] == "already-running"

            st_run, err_run = await env.client.post("api/run", {"file": "simulation.yaml", "disable": []})
            assert st_run == 409 and err_run["error"]["code"] == "can-monitor-active"

            # GET /api/session reports allowed.start.ok == False while monitor is active
            _, sess_body = await env.client.get("api/session")
            assert sess_body["allowed"]["start"]["ok"] is False
            assert sess_body["allowed"]["start"]["reason"] == "can-monitor-active"

            # Stop monitor -> Run can now start
            st_stop, _ = await env.client.post("api/can-monitor/stop", {})
            assert st_stop == 200

            _, sess_after = await env.client.get("api/session")
            assert sess_after["allowed"]["start"]["ok"] is True

            # 2. Start Run -> cannot start monitor while Run is active
            st_run2, run_body = await env.client.post(
                "api/run", {"file": "simulation.yaml", "disable": [], "record_can": True}
            )
            assert st_run2 == 200, run_body
            run_id = run_body["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()

            st_mon2, err_mon2 = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st_mon2 == 409 and err_mon2["error"]["code"] == "already-running"

            # Active CAN source switched to the newer Run (hello.can_monitor is None)
            sock = await env.client.ws()
            try:
                msgs = await sock.until(lambda m: m["type"] == "synced")
                assert msgs[0]["session"]["id"] == run_id
                assert msgs[0]["can_monitor"] is None
            finally:
                await sock.close()

            await fake_run.finish(returncode=0)

            # 3. After Run ends, standalone monitor can attach again and becomes active CAN source
            st_mon3, mon3 = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://[::1]:8500", "networks": ["CAN2"]},
            )
            assert st_mon3 == 200, mon3
            assert mon3["monitor"]["id"] == "can-monitor-2"
            await env.client.post("api/can-monitor/stop", {})

    asyncio.run(scenario())


def test_can_monitor_stderr_error_surfacing_and_bounding(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "connect-error")
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                await sock.until(lambda m: m["type"] == "synced")
                st, _ = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8599", "networks": ["CAN1"]},
                )
                assert st == 200

                got = await sock.until(
                    lambda m: m["type"] == "can_status"
                    and (m.get("monitor") or {}).get("state") == "failed"
                )
                meta = got[-1]["monitor"]
                assert meta["state"] == "failed"
                assert "connection refused" in (meta["error"] or "")

                _, fetched = await env.client.get("api/can-monitor")
                assert fetched["monitor"]["state"] == "failed"
                assert "connection refused" in fetched["monitor"]["error"]
            finally:
                await sock.close()

        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "huge-stderr")
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                await sock.until(lambda m: m["type"] == "synced")
                st, _ = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8599", "networks": ["CAN1"]},
                )
                assert st == 200
                got = await sock.until(
                    lambda m: m["type"] == "can_status"
                    and (m.get("monitor") or {}).get("state") == "failed"
                )
                err_text = got[-1]["monitor"]["error"]
                assert isinstance(err_text, str)
                assert len(err_text.encode("utf-8")) <= MAX_STDERR_BYTES
                assert "END_ERR_MARKER" in err_text
            finally:
                await sock.close()

    asyncio.run(scenario())


def test_can_monitor_bounded_storage_and_shutdown_escalation(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        monkeypatch.setenv("REPLAY_MONITOR_FLOOD", "250")
        small_limits = CanLimits(max_frames=40, max_frames_per_network=30, max_bytes=1024 * 1024)
        async with in_process_gui(CONFIGS, can_limits=small_limits) as env:
            flood_done = asyncio.Event()
            orig_handle_flood = env.server.can_monitor._handle_event

            def track_flood(mon, ev) -> None:
                orig_handle_flood(mon, ev)
                if mon.store.summary()["total_frames"] >= 250:
                    flood_done.set()

            monkeypatch.setattr(env.server.can_monitor, "_handle_event", track_flood)
            st, _ = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1", "CAN2"]},
            )
            assert st == 200
            await asyncio.wait_for(flood_done.wait(), timeout=5.0)
            _, snap = await env.client.get("api/can-monitor")
            can = snap["monitor"]["can"]
            assert can["total_frames"] == 250
            assert can["kept_frames"] <= 40
            assert can["dropped"]["buffer"] >= 210
            await env.client.post("api/can-monitor/stop", {})

        # Escalation / server shutdown cleanup when child ignores stdin stop & SIGTERM
        monkeypatch.delenv("REPLAY_MONITOR_FLOOD", raising=False)
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "ignore-stop")
        async with in_process_gui(CONFIGS) as env:
            env.server.can_monitor._stop_grace_s = 0.1
            env.server.can_monitor._escalate_wait_s = 0.1
            st, _ = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st == 200
            assert env.server.can_monitor.is_active() is True
            # Exiting context calls env.server.shutdown(), which must cleanly stop/kill the child
        assert env.server.can_monitor.current is not None
        assert env.server.can_monitor.current.proc is None
        assert env.server.can_monitor.current.state == "ended"

    asyncio.run(scenario())


def test_can_monitor_start_stop_race_and_premature_exit_hardening(monkeypatch: pytest.MonkeyPatch) -> None:
    import vehicle_sil_gui.can_monitor as cm_mod

    async def scenario() -> None:
        # 1. stop() racing mid-await process.start() cancels cleanly without leaking child process
        async with in_process_gui(CONFIGS) as env:
            real_start = cm_mod.process.start
            entered = asyncio.Event()
            release = asyncio.Event()
            spawned: list[asyncio.subprocess.Process] = []

            async def slow_start(*args, **kwargs):
                entered.set()
                await release.wait()
                proc = await real_start(*args, **kwargs)
                spawned.append(proc)
                return proc

            orig_wait_start = env.server.can_monitor._wait_in_flight_start
            stop_armed = asyncio.Event()

            async def track_wait_start(*, cancel: bool) -> None:
                asyncio.get_running_loop().call_soon(stop_armed.set)
                return await orig_wait_start(cancel=cancel)

            monkeypatch.setattr(cm_mod.process, "start", slow_start)
            monkeypatch.setattr(env.server.can_monitor, "_wait_in_flight_start", track_wait_start)
            start_task = asyncio.create_task(
                env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
                )
            )
            await asyncio.wait_for(entered.wait(), timeout=5.0)
            assert env.server.can_monitor.is_active() is True
            stop_task = asyncio.create_task(env.client.post("api/can-monitor/stop", {}))
            await asyncio.wait_for(stop_armed.wait(), timeout=5.0)
            assert env.server.can_monitor._cancel_starting is True
            release.set()

            st_start, start_body = await start_task
            st_stop, stop_body = await stop_task
            assert st_start == 409
            assert start_body["error"]["code"] == "already-running"
            assert st_stop == 200
            assert stop_body["monitor"] is None
            assert env.server.can_monitor.is_active() is False
            assert len(spawned) == 1
            assert spawned[0].returncode is not None

        monkeypatch.undo()

        # 1b. Cancelling CanMonitorManager.start() mid-_cancel_starting wait kills child (B1)
        #     and shutdown() during start returns 503 shutting-down (B2).
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "ignore-stop")
        async with in_process_gui(CONFIGS) as env:
            env.server.can_monitor._stop_grace_s = 2.0
            real_wait = cm_mod.process.wait_bounded
            wait_entered = asyncio.Event()
            spawned_b1: list[asyncio.subprocess.Process] = []
            real_start_b1 = cm_mod.process.start

            async def track_start(*args, **kwargs):
                proc = await real_start_b1(*args, **kwargs)
                spawned_b1.append(proc)
                env.server.can_monitor._cancel_starting = True
                return proc

            async def slow_wait(proc, timeout):
                wait_entered.set()
                return await real_wait(proc, timeout)

            monkeypatch.setattr(cm_mod.process, "start", track_start)
            monkeypatch.setattr(cm_mod.process, "wait_bounded", slow_wait)

            from vehicle_sil_gui.contracts import CanMonitorStartRequest

            start_task = asyncio.create_task(
                env.server.can_monitor.start(
                    CanMonitorStartRequest(registry_uri="silkit://127.0.0.1:8500", networks=["CAN1"])
                )
            )
            await asyncio.wait_for(wait_entered.wait(), timeout=5.0)
            assert env.server.can_monitor._starting_proc is spawned_b1[0]
            start_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await start_task
            assert env.server.can_monitor._starting_proc is None
            assert await real_wait(spawned_b1[0], 2.0) is True
            assert spawned_b1[0].returncode is not None

        monkeypatch.undo()

        # 1c. Concurrent POST /api/prepare vs POST /api/can-monitor enforces mutual exclusion (B3),
        #     and POST /api/prepare while monitor is active returns monitor-specific 409 message.
        async with in_process_gui(CONFIGS) as env:
            # First verify 409 message when monitor is active.
            st_m, _ = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st_m == 200
            st_prep, prep_body = await env.client.post("api/prepare", {"file": "simulation.yaml"})
            assert st_prep == 409
            assert prep_body["error"]["code"] == "can-monitor-active"
            assert "external CAN monitor" in prep_body["error"]["message"]
            st_stop, _ = await env.client.post("api/can-monitor/stop", {})
            assert st_stop == 200

            # Also verify invalid registry_uri names `registry_uri`, not `--external-registry`.
            st_bad, bad_body = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://192.0.2.10:8500", "networks": ["CAN1"]},
            )
            assert st_bad == 400
            assert "registry_uri" in bad_body["error"]["message"]
            assert "--external-registry" not in bad_body["error"]["message"]

            # Now race POST /api/prepare in flight against POST /api/can-monitor.
            real_ensure = env.server.runs.ensure_usable
            prep_entered = asyncio.Event()
            prep_release = asyncio.Event()

            async def slow_ensure():
                prep_entered.set()
                await prep_release.wait()
                return await real_ensure()

            monkeypatch.setattr(env.server.runs, "ensure_usable", slow_ensure)
            prep_task = asyncio.create_task(env.client.post("api/prepare", {"file": "simulation.yaml"}))
            await asyncio.wait_for(prep_entered.wait(), timeout=5.0)
            st_mon_race, mon_race_body = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st_mon_race == 409
            assert mon_race_body["error"]["code"] == "already-running"
            prep_release.set()
            st_prep_race, _ = await prep_task
            assert st_prep_race == 200

        monkeypatch.undo()

        # 2. Premature can_status("ended") while process still alive keeps is_active() True (409)
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "premature-ended")
        async with in_process_gui(CONFIGS) as env:
            premature_ended = asyncio.Event()
            orig_handle_end = env.server.can_monitor._handle_event

            def track_premature_end(mon, ev) -> None:
                orig_handle_end(mon, ev)
                if ev.get("event") == "can_status" and ev.get("state") == "ended":
                    premature_ended.set()

            monkeypatch.setattr(env.server.can_monitor, "_handle_event", track_premature_end)
            st, _ = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st == 200
            await asyncio.wait_for(premature_ended.wait(), timeout=5.0)
            _, snap = await env.client.get("api/can-monitor")
            assert snap["monitor"]["can"]["state"] == "ended"
            assert snap["monitor"]["state"] == "recording"
            assert env.server.can_monitor.is_active() is True
            st_conflict, err_conflict = await env.client.post(
                "api/can-monitor",
                {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
            )
            assert st_conflict == 409
            assert err_conflict["error"]["code"] == "already-running"

            st_stop, stop_body = await env.client.post("api/can-monitor/stop", {})
            assert st_stop == 200
            assert stop_body["monitor"]["state"] == "ended"
            assert env.server.can_monitor.is_active() is False

        # 3. Clean exit 0 without hello marks monitor state failed
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "silent-exit0")
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                await sock.until(lambda m: m["type"] == "synced")
                st, _ = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
                )
                assert st == 200
                got = await sock.until(
                    lambda m: m["type"] == "can_status"
                    and (m.get("monitor") or {}).get("state") == "failed"
                )
                meta = got[-1]["monitor"]
                assert meta["state"] == "failed"
                assert "before starting event stream" in (meta["error"] or "")
            finally:
                await sock.close()

    asyncio.run(scenario())


def test_can_monitor_ws_allowed_unlocks_on_stop_and_natural_exit(monkeypatch: pytest.MonkeyPatch) -> None:
    async def wait_since(sock, start_idx: int, predicate) -> dict:
        for msg in sock.received[start_idx:]:
            if predicate(msg):
                return msg
        got = await sock.until(predicate)
        return got[-1]

    async def scenario() -> None:
        # 1. Explicit stop (POST api/can-monitor/stop) AND natural clean process exit (EOF -> rc=0)
        #    must immediately push `allowed` WS messages unlocking start without reconnecting or GET api/session.
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                init_msgs = await sock.until(lambda m: m["type"] == "synced")
                assert init_msgs[0]["type"] == "hello"
                assert init_msgs[0]["allowed"]["start"]["ok"] is True

                # Start monitor #1 -> WS immediately receives allowed.start.ok == False
                idx = len(sock.received)
                st, started = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
                )
                assert st == 200, started
                locked = await wait_since(
                    sock,
                    idx,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is False,
                )
                assert locked["allowed"]["start"]["reason"] == "can-monitor-active"
                assert "external CAN monitor" in (locked["allowed"]["start"]["message"] or "")
                await wait_since(
                    sock,
                    idx,
                    lambda m: m["type"] == "can_status"
                    and m["run_id"] == "can-monitor-1"
                    and m["can"]["state"] == "recording",
                )

                # Stop via POST api/can-monitor/stop -> same WS receives allowed.start.ok == True
                stop_idx = len(sock.received)
                st_stop, stopped = await env.client.post("api/can-monitor/stop", {})
                assert st_stop == 200, stopped
                assert stopped["monitor"]["state"] == "ended"
                unlocked_stop = await wait_since(
                    sock,
                    stop_idx,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is True,
                )
                assert unlocked_stop["allowed"]["start"]["reason"] is None

                # Start monitor #2 -> WS receives allowed.start.ok == False again
                idx2 = len(sock.received)
                st2, started2 = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]},
                )
                assert st2 == 200, started2
                await wait_since(
                    sock,
                    idx2,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is False,
                )
                await wait_since(
                    sock,
                    idx2,
                    lambda m: m["type"] == "can_status"
                    and m["run_id"] == "can-monitor-2"
                    and m["can"]["state"] == "recording",
                )

                # Trigger natural clean process exit (close child stdin -> EOF -> rc=0, no /stop call)
                exit_idx = len(sock.received)
                mon = env.server.can_monitor.current
                assert mon is not None and mon.proc is not None and mon.proc.stdin is not None
                mon.proc.stdin.close()

                ended_ev = await wait_since(
                    sock,
                    exit_idx,
                    lambda m: m["type"] == "can_status"
                    and m["run_id"] == "can-monitor-2"
                    and (m.get("monitor") or {}).get("state") == "ended",
                )
                assert ended_ev["monitor"]["error"] is None
                unlocked_natural = await wait_since(
                    sock,
                    exit_idx,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is True,
                )
                assert unlocked_natural["allowed"]["start"]["reason"] is None
                assert env.server.can_monitor.is_active() is False
            finally:
                await sock.close()

        # 2. Natural failure exit (connect-error, rc=3) also unlocks allowed.start over the same WS.
        monkeypatch.setenv("REPLAY_MONITOR_FAULT", "connect-error")
        async with in_process_gui(CONFIGS) as env:
            sock = await env.client.ws()
            try:
                init_msgs = await sock.until(lambda m: m["type"] == "synced")
                assert init_msgs[0]["allowed"]["start"]["ok"] is True

                idx = len(sock.received)
                st, _ = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": "silkit://127.0.0.1:8599", "networks": ["CAN1"]},
                )
                assert st == 200
                await wait_since(
                    sock,
                    idx,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is False,
                )
                await wait_since(
                    sock,
                    idx,
                    lambda m: m["type"] == "can_status"
                    and (m.get("monitor") or {}).get("state") == "failed",
                )
                unlocked_fail = await wait_since(
                    sock,
                    idx,
                    lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"] is True,
                )
                assert unlocked_fail["allowed"]["start"]["reason"] is None
                assert env.server.can_monitor.is_active() is False
            finally:
                await sock.close()

    asyncio.run(scenario())


def test_can_monitor_loopback_shorthand_normalization_and_ssrf_rejections(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    calls_file = tmp_path / "calls_shorthand.jsonl"
    monkeypatch.setenv("REPLAY_CALLS", str(calls_file))

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            # 1. All 4 loopback shorthands normalize to canonical silkit:// URIs without weakening validation.
            shorthands = [
                ("127.0.0.1:8500", "silkit://127.0.0.1:8500"),
                ("localhost:8501", "silkit://localhost:8501"),
                ("[::1]:8502", "silkit://[::1]:8502"),
                (":8503", "silkit://127.0.0.1:8503"),
                ("LOCALHOST:8504", "silkit://LOCALHOST:8504"),
            ]
            for raw_uri, expected_uri in shorthands:
                st, started = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": raw_uri, "networks": ["CAN1"]},
                )
                assert st == 200, (raw_uri, st, started)
                assert started["monitor"]["registry_uri"] == expected_uri
                st_stop, _ = await env.client.post("api/can-monitor/stop", {})
                assert st_stop == 200

            recorded_calls = [json.loads(line) for line in calls_file.read_text().splitlines() if line.strip()]
            monitor_uris = [c[2] for c in recorded_calls if c[:2] == ["monitor", "--registry"]]
            assert monitor_uris == [exp for _, exp in shorthands]

            # 2. Shorthand-shaped SSRF / wildcard / userinfo / zone / non-canonical IPv4 inputs stay rejected.
            rejected = [
                "0.0.0.0:8500",
                "[::]:8500",
                "192.168.1.10:8500",
                "10.0.0.1:8500",
                "example.com:8500",
                "user@127.0.0.1:8500",
                "silkit://user@127.0.0.1:8500",
                "[::1%eth0]:8500",
                "127.0.0.1:8500/path",
                "127.0.0.1:8500?x=1",
                "127.0.0.1:8500#frag",
                "127.1:8500",
                "0177.0.0.1:8500",
                ":0",
                ":65536",
                ":abc",
                "ws://127.0.0.1:8500",
                "  localhost:8504  ",
            ]
            for bad_uri in rejected:
                st, err = await env.client.post(
                    "api/can-monitor",
                    {"registry_uri": bad_uri, "networks": ["CAN1"]},
                )
                assert st == 400 and err["error"]["code"] == "invalid-field", (bad_uri, st, err)

    asyncio.run(scenario())


def test_can_monitor_active_all_five_guards_and_toctou_prepare_release(monkeypatch: pytest.MonkeyPatch) -> None:
    """Covers all 5 can-monitor-active guards: prepare_guard, 3 TOCTOU checks in prepare(), and start_run."""

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            monitor_active = [True]
            env.server.runs.bind_can_monitor_active(lambda: monitor_active[0])

            # Guard 1: prepare_guard before entering prepare()
            st1, body1 = await env.client.post("api/prepare", {"file": "simulation.yaml"})
            assert st1 == 409 and body1["error"]["code"] == "can-monitor-active"

            # Guard 5: start_run()
            st5, body5 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st5 == 409 and body5["error"]["code"] == "can-monitor-active"

            # Guard 2: monitor activates during ensure_usable() inside prepare()
            real_ensure = env.server.runs.ensure_usable
            real_no_vars = env.server.runs._no_variables
            real_rt_prepare = env.server.runs.runtime.prepare
            released: list[str] = []

            async def track_release(rel: str) -> None:
                released.append(rel)

            monkeypatch.setattr(env.server.runs.runtime, "release_config", track_release)

            async def activate_in_ensure() -> None:
                await real_ensure()
                monitor_active[0] = True

            monitor_active[0] = False
            monkeypatch.setattr(env.server.runs, "ensure_usable", activate_in_ensure)
            st2, body2 = await env.client.post("api/prepare", {"file": "simulation.yaml"})
            assert st2 == 409 and body2["error"]["code"] == "can-monitor-active"
            monkeypatch.setattr(env.server.runs, "ensure_usable", real_ensure)

            # Guard 3: monitor activates during _no_variables() inside prepare()
            async def activate_in_no_vars():
                res = await real_no_vars()
                monitor_active[0] = True
                return res

            monitor_active[0] = False
            monkeypatch.setattr(env.server.runs, "_no_variables", activate_in_no_vars)
            st3, body3 = await env.client.post("api/prepare", {"file": "simulation.yaml"})
            assert st3 == 409 and body3["error"]["code"] == "can-monitor-active"
            monkeypatch.setattr(env.server.runs, "_no_variables", real_no_vars)

            # Guard 4: monitor activates during runtime.prepare() -> 409 can-monitor-active + release_config()
            async def activate_in_rt_prepare(*args, **kwargs):
                res = await real_rt_prepare(*args, **kwargs)
                monitor_active[0] = True
                return res

            monitor_active[0] = False
            monkeypatch.setattr(env.server.runs.runtime, "prepare", activate_in_rt_prepare)
            st4, body4 = await env.client.post("api/prepare", {"file": "simulation.yaml"})
            assert st4 == 409 and body4["error"]["code"] == "can-monitor-active"
            assert released == ["simulation.yaml"]

    asyncio.run(scenario())

