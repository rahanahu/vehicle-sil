"""Runs through the API and the WebSocket with the stand-in launcher's recordings, reconnection, and stopping the
server with a run going (no process may be left)."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import signal
import sys
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from conftest import (CONFIGS, REPLAY, Client, Gui, alive, gui_server, is_ended, is_state, is_synced, run_async,
                      run_stub_gui, scaled, until_async, wait_until, without_variables)
from vehicle_sil_gui import __version__

POSIX = sys.platform != "win32"


def events(messages: list[dict], kind: str | None = None) -> list[dict]:
    return [m["event"] for m in messages if m["type"] == "event" and (kind is None or m["event"]["event"] == kind)]


def started_pids(messages: list[dict]) -> list[int]:
    return [e["pid"] for e in events(messages, "participant") if e["state"] == "started"]


async def run_to_end(c: Client, body: dict) -> list[dict]:
    sock = await c.ws()
    await sock.until(is_synced)
    status, reply = await c.post("api/run", body)
    assert status == 200, reply
    got = await sock.until(is_ended)
    await sock.close()
    return got


def test_stop_time_survives_an_overlong_check_event(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        status, body = await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 1000})
        assert status == 200, body
        await sock.until(lambda m: m["type"] == "error" and m["code"] == "line-too-long")
        summary = (await sock.until(lambda m: m["type"] == "session"
                                    and "stop_at_ms" in m["session"]))[-1]["session"]
        assert summary["check"] is None and summary["stop_at_ms"] == 1000
        late = await c.ws()
        hello = (await late.until(lambda m: m["type"] == "hello"))[-1]["session"]
        assert hello["check"] is None and hello["stop_at_ms"] == 1000
        await late.close()
        await sock.until(is_ended)

    run_stub_gui(main, tmp_path, env={"REPLAY_FAULT": "overlong-check"})


# The features that every launcher of this GUI's version has and that the server requires at its start.
REQUIRED = ("events,stdin-commands,request,time-commands,stdin-run-until,state,"
            "speed,start-paused,scenario,manual-participants,control-server,initial-control-v1")


def is_time(**fields) -> Callable[[dict], bool]:
    """A time event with these values."""
    return lambda m: m["type"] == "event" and m["event"]["event"] == "time" and \
        all(m["event"].get(k) == v for k, v in fields.items())


def is_command(name: str, accepted: bool) -> Callable[[dict], bool]:
    return lambda m: m["type"] == "event" and m["event"]["event"] == "command" and \
        m["event"]["command"] == name and m["event"]["accepted"] is accepted


def test_a_run_that_passes(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        status, app = await c.get("api/app")
        assert app["version"] == __version__
        assert app["launcher"]["version"]["vehicle_sil"] == __version__
        assert app["launcher"]["usable"] and app["initial_file"] is None
        got = await run_to_end(c, {"file": "simulation.yaml", "disable": ["Logger"], "speed": 2, "stop_at_ms": 1000})
        seqs = [e["seq"] for e in events(got)]
        assert seqs == sorted(seqs)
        rs = events(got, "run_start")[0]
        assert rs["run"].startswith("feed") and rs["run"].endswith("-1")
        end = got[-1]["session"]
        assert end["launcher"]["mode"] == "hot" and end["launcher"]["process_alive"] is True
        assert end["result"]["result"] == "passed" and end["problems"] == []
        assert {p["name"]: p["state"] for p in end["participants"]} == \
            {"Engine": "ended", "Dashboard": "ended", "Logger": "disabled"}
        assert [p["name"] for p in end["check"]["participants"]] == ["Engine", "Dashboard", "Logger"]
        assert all(not alive(pid) for pid in started_pids(got))
        status, body = await c.get("api/session")
        assert without_variables(body["session"]) == end
        assert body["session"]["variables"]["state"] in ("ended", "ready")
    run_stub_gui(main, tmp_path, env={"REPLAY_NO_SLEEPERS": "0"})


def test_a_launcher_that_writes_nothing_for_a_while_is_reported(tmp_path: Path) -> None:
    # Scale both thresholds together so mandatory gRPC FakeControl startup under load cannot trip
    # launcher-silent early while the intentional pause still reliably triggers it once.
    silent_after_s = scaled(0.5)
    env = {"REPLAY_FAULT": "silent", "REPLAY_SILENT_S": f"{silent_after_s * 2.5:.2f}"}
    async def main(c: Client) -> None:
        got = await run_to_end(c, {"file": "simulation.yaml", "stop_at_ms": 1000})
        summaries = [m["session"] for m in got if m["type"] == "session"]
        silent = [s["launcher"]["silent_s"] for s in summaries]
        assert any(s is not None for s in silent), silent
        assert silent[-1] is None, "it wrote again: no longer silent"
        problems = [m for m in got if m["type"] == "error"]
        assert [p["code"] for p in problems] == ["launcher-silent"], problems
        assert got[-1]["session"]["result"]["result"] == "passed"
    run_stub_gui(main, tmp_path, env=env, silent_after_s=silent_after_s)


def test_lines_the_launcher_could_not_write_are_counted(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        got = await run_to_end(c, {"file": "simulation.yaml", "disable": ["Logger"], "stop_at_ms": 1000})
        assert len(events(got, "log_dropped")) == 1
        log = got[-1]["session"]["log"]
        assert log["Engine"]["dropped"] == 120 and log["vehicle_sil_launch"]["dropped"] == 5
        sock = await c.ws()  # a screen that connects later gets the marker in its place
        replay = await sock.until(is_synced)
        assert [e["seq"] for e in events(replay, "log_dropped")] == [events(got, "log_dropped")[0]["seq"]]
        await sock.close()
    run_stub_gui(main, tmp_path, env={"REPLAY_FAULT": "log-dropped"})


def test_a_participant_that_the_user_starts(tmp_path: Path) -> None:
    """manual: given to the launcher as --manual; it is not started, its command is in the summary; stopped while
    the run waits for it, the simulation does not start."""
    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "simulation.yaml", "manual": ["Dashboard"]})
        assert status == 200 and body["manual"] == ["Dashboard"]
        assert [p["manual"] for p in body["check"]["participants"]] == [False, True, False]
        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", {"file": "simulation.yaml", "manual": ["Dashboard"]})
        assert status == 200 and reply["run_id"]
        _, s_body = await c.get("api/session")
        assert s_body["session"]["intent"]["manual"] == ["Dashboard"]
        got = await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "participant"
                               and m["event"]["state"] == "manual")
        assert events(got, "run_start")
        await c.post("api/stop-session", {"run_id": reply["run_id"], "instance": reply["instance"], "force": False})
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        dashboard = next(p for p in end["participants"] if p["name"] == "Dashboard")
        assert dashboard["state"] == "manual" and "--name Dashboard" in dashboard["command_line"]
        assert dashboard["working_directory"] and "pid" not in dashboard
        assert end["result"]["result"] == "stopped" and end["result"]["simulation"] == "not_started"
        assert [p["manual"] for p in end["result"]["participants"]] == [False, True, False]
    run_stub_gui(main, tmp_path)


def test_the_environment_to_start_a_participant_with_reaches_the_screen(tmp_path: Path) -> None:
    """A registry that is not on a loopback address (network.yaml): the check's note registry-on-network, and the
    environment of the manual event (VEHICLE_SIL_LISTEN_ON_NETWORK=1) in the event and in the summary, as the
    launcher wrote them."""
    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "network.yaml"})
        assert status == 200
        notes = {f["code"]: f for f in body["check"]["findings"]}
        assert notes["registry-on-network"]["severity"] == "note"
        assert "VEHICLE_SIL_LISTEN_ON_NETWORK=1" in notes["participant-manual"]["message"]
        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", {"file": "network.yaml"})
        assert status == 200
        got = await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "participant"
                               and m["event"]["state"] == "manual")
        assert events(got, "participant")[-1]["environment"] == {"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}
        await c.post("api/stop-session", {"run_id": reply["run_id"], "instance": reply["instance"], "force": False})
        end = (await sock.until(is_ended))[-1]["session"]
        dashboard = next(p for p in end["participants"] if p["name"] == "Dashboard")
        assert dashboard["environment"] == {"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}
        engine = next(p for p in end["participants"] if p["name"] == "Engine")
        assert "environment" not in engine
    run_stub_gui(main, tmp_path)


def test_check_then_run_with_a_participant_left_out(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "simulation.yaml", "disable": ["Dashboard"]})
        assert status == 200 and body["exit_code"] == 0
        dashboard = next(p for p in body["check"]["participants"] if p["name"] == "Dashboard")
        assert dashboard["status"] == "disabled" and dashboard["variables"] is None
        engine = next(p for p in body["check"]["participants"] if p["name"] == "Engine")
        # every ECU has ecu.connected first (builtin: vehicle-sil adds it), then its own
        assert [v["name"] for v in engine["variables"]] == ["ecu.connected", "engine.demand", "engine.speed",
                                                             "engine.mode"]
        assert [v["builtin"] for v in engine["variables"]] == [True, False, False, False]
        status, body = await c.post("api/check", {"file": "check-error.yaml"})
        assert status == 200 and body["exit_code"] == 1 and body["check"]["result"] == "failed"
    run_stub_gui(main, tmp_path)


def test_a_run_whose_check_fails_is_refused_with_the_findings_of_the_check(tmp_path: Path) -> None:
    """No run is started: 422 check-failed, and detail.findings are the findings that api/check returns."""
    async def main(c: Client) -> None:
        req = {"file": "check-error.yaml", "disable": []}
        status, checked = await c.post("api/check", req)
        assert status == 200 and checked["check"]["result"] == "failed"
        status, body = await c.post("api/run", req)
        assert status == 422, body
        error = body["error"]
        assert error["code"] == "check-failed" and "check-error.yaml" in error["message"]
        assert "check-error.yaml:11:" in error["message"]
        assert "step_ms is 20" in error["message"]
        assert error["detail"] == {"result": "failed", "findings": checked["check"]["findings"]}
        assert any(f["severity"] == "error" for f in error["detail"]["findings"])
        status, body = await c.get("api/session")
        assert body["session"] is None  # nothing was started, and the next start is not blocked
        got = await run_to_end(c, {"file": "simulation.yaml", "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
    run_stub_gui(main, tmp_path)


def test_check_failed_message_summarizes_first_finding_and_fallbacks() -> None:
    from vehicle_sil_gui.run_manager import RunManager

    msg_multi = RunManager._check_failed_message("sim.yaml", {
        "result": "failed",
        "errors": 2,
        "findings": [
            {"severity": "warning", "message": "minor warn"},
            {"severity": "error", "file": "a.yaml", "line": 7, "message": "first\nerror"},
            {"severity": "error", "file": "b.yaml", "line": 9, "message": "second error"},
        ],
    })
    assert msg_multi == "the check of sim.yaml found 2 error(s), so no run was started: a.yaml:7: first error (+1 more)"

    msg_strict = RunManager._check_failed_message("sim.yaml", {
        "result": "failed",
        "errors": 0,
        "findings": [
            {"severity": "warning", "file": "", "line": 4, "message": "strict warning"},
        ],
    })
    assert msg_strict == "the check of sim.yaml found the result 'failed', so no run was started: line 4: strict warning"

    msg_empty = RunManager._check_failed_message("sim.yaml", {"result": "failed", "errors": 1, "findings": []})
    assert "fix what detail.findings lists" in msg_empty


def test_a_variant_goes_to_the_check_and_the_run(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "variants.yaml", "variant": "small"})
        assert status == 200 and body["check"]["result"] == "passed", body
        status, body = await c.post("api/check", {"file": "variants.yaml", "variant": "quiet", "disable": []})
        assert status == 200 and body["check"]["result"] == "passed", body
        # without a variant, the launcher's check says to choose one: the run is refused with that finding
        status, body = await c.post("api/run", {"file": "variants.yaml"})
        assert (status, body["error"]["code"]) == (422, "check-failed"), body
        got = await run_to_end(c, {"file": "variants.yaml", "variant": "small", "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
        assert events(got, "run_start")
    run_stub_gui(main, tmp_path)


def test_a_start_checks_the_file_once_and_asks_for_the_names_only_for_disable_or_manual(tmp_path: Path) -> None:
    """Starting a run performs one check --file-only before spawning the resident, and subsequent runs on the same
    resident reuse serve prepare without extra check subprocesses."""
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    calls = tmp_path / "calls.jsonl"

    def checks() -> int:
        lines = calls.read_text(encoding="utf-8").splitlines() if calls.exists() else []
        return sum(1 for line in lines if json.loads(line)[:1] == ["check"])

    async def main(c: Client) -> None:
        got = await run_to_end(c, {"file": "simulation.yaml", "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
        assert checks() == 1
        got = await run_to_end(c, {"file": "simulation.yaml", "disable": ["Logger"], "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
        assert checks() == 1
        stat = (root / "simulation.yaml").stat()
        os.utime(root / "simulation.yaml", ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        got = await run_to_end(c, {"file": "simulation.yaml", "disable": ["Logger"], "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
        assert checks() == 1
    run_stub_gui(main, tmp_path, root=root, env={"REPLAY_CALLS": str(calls)})


@pytest.mark.skipif(not POSIX, reason="file modes")
def test_the_intent_goes_to_the_launcher_in_a_request_file_that_is_removed_afterwards(tmp_path: Path) -> None:
    """What the browser chose is written to a file of this server's (readable by this user only) and given as
    --request (for check) or request in serve's run command; the scenario is written from the directory of the
    configuration file; the files are gone once the check or the run is done."""
    seen = tmp_path / "seen"
    seen.mkdir()

    def made() -> list[dict]:
        return [json.loads(f.read_text()) for f in sorted(seen.iterdir(), key=lambda f: int(f.stem))]

    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "simulation.yaml", "scenario": "scenarios/throttle.yaml",
                                                  "vehicle_sil_run_request": 1})
        assert status == 200, body
        check = made()[-1]
        assert check["argv"][:2] == ["check", "--json"] and check["mode"] == 0o600
        assert json.loads(check["text"]) == {"vehicle_sil_run_request": 1, "scenario": "scenarios/throttle.yaml"}
        assert not os.path.exists(check["path"])
        got = await run_to_end(c, {"file": "simulation.yaml", "speed": 2, "disable": ["Logger"], "stop_at_ms": 1000})
        assert got[-1]["session"]["result"]["result"] == "passed"
        run = made()[-1]
        assert run["argv"][:1] == ["serve"] and run["argv"][-2:] == ["--", "simulation.yaml"]
        assert not {"--disable", "--speed", "--scenario", "--variant"} & set(run["argv"])  # the intent is not in them
        assert json.loads(run["text"]) == {"vehicle_sil_run_request": 1, "disable": ["Logger"], "speed": 2.0, "stop_at_ms": 1000}
        assert run["mode"] == 0o600 and not os.path.exists(run["path"])
    run_stub_gui(main, tmp_path, env={"REPLAY_SEEN_REQUESTS": str(seen)})


def test_default_speed_is_real_time_when_omitted_and_exposed_in_app(tmp_path: Path) -> None:
    """Omitting speed on POST api/run runs at real time (1), exposed in GET api/app limits.speed_default;
    an explicit speed such as 'max' overrides it, while POST api/check does not inject a default."""
    seen = tmp_path / "seen"
    seen.mkdir()

    def made() -> list[dict]:
        return [json.loads(f.read_text()) for f in sorted(seen.iterdir(), key=lambda f: int(f.stem))]

    async def main(c: Client) -> None:
        status, app = await c.get("api/app")
        assert status == 200 and app["limits"]["speed_default"] == 1, app

        # Start without speed -> server fills speed=1 (real time) in request file and session
        got = await run_to_end(c, {"file": "simulation.yaml", "stop_at_ms": 1000})
        end = got[-1]["session"]
        assert end["result"]["result"] == "passed"
        assert end["speed"] == 1
        assert end["intent"]["speed"] == 1
        assert json.loads(made()[-1]["text"]) == {"vehicle_sil_run_request": 1, "speed": 1, "stop_at_ms": 1000}

        # Explicit speed: "max" overrides the GUI server default
        got_max = await run_to_end(c, {"file": "simulation.yaml", "speed": "max", "stop_at_ms": 1000})
        end_max = got_max[-1]["session"]
        assert end_max["result"]["result"] == "passed"
        assert end_max["speed"] == "max"
        assert end_max["intent"]["speed"] == "max"
        assert json.loads(made()[-1]["text"]) == {"vehicle_sil_run_request": 1, "speed": "max", "stop_at_ms": 1000}

    run_stub_gui(main, tmp_path, env={"REPLAY_SEEN_REQUESTS": str(seen)})


@pytest.mark.skipif(not POSIX, reason="file modes")
def test_the_launchers_words_do_not_name_the_temporary_request_file(tmp_path: Path) -> None:
    """The launcher says where in its request file a value is wrong, naming the file that this server made: the
    answer says "the request" instead (a file that is gone before the answer, and not one the sender can open)."""
    async def main(c: Client) -> None:
        status, body = await c.post("api/check", {"file": "simulation.yaml", "params": {"1a": 1}})
        assert status == 200 and "vehicle-sil-gui-request" not in json.dumps(body), body
        finding = body["check"]["findings"][0]
        assert (finding["file"], finding["line"]) == ("the request", None)
        assert finding["message"] == "the request: params: a name is letters"
        status, body = await c.post("api/run", {"file": "simulation.yaml", "params": {"1a": 1}})
        assert (status, body["error"]["code"]) == (422, "check-failed"), body
        assert "vehicle-sil-gui-request" not in json.dumps(body), body
        assert body["error"]["detail"]["findings"][0]["message"] == "the request: params: a name is letters"
    run_stub_gui(main, tmp_path)


def test_variant_and_params_of_the_wrong_shape_are_refused(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        scenario = "scenarios/throttle.yaml"
        for path in ("api/check", "api/run"):
            for body, code in (({"variant": ""}, "invalid-field"), ({"variant": 1}, "invalid-field"),
                               ({"variant": None}, "invalid-field"), ({"scenario": None}, "invalid-field"),
                               ({"params": ["a"]}, "invalid-field"), ({"params": None}, "invalid-field"),
                               ({"params": {"a": [1]}, "scenario": scenario}, "invalid-field"),
                               ({"params": {"a": None}, "scenario": scenario}, "invalid-field"),
                               ({"enable": "A"}, "invalid-field"), ({"enable": [1]}, "invalid-field"),
                               ({"strict": 1}, "invalid-field"), ({"strict": None}, "invalid-field"),
                               ({"vehicle_sil_run_request": 2}, "invalid-field"),
                               ({"connect": ["ETH=x"]}, "invalid-field"), ({"connect": {"ETH": 1}}, "invalid-field"),
                               ({"connect": {"": "none"}}, "invalid-field"), ({"connect": None}, "invalid-field"),
                               ({"time_policy": ""}, "invalid-field"), ({"time_policy": True}, "invalid-field"),
                               ({"time_policy": None}, "invalid-field")):
                status, reply = await c.post(path, {"file": "simulation.yaml", **body})
                assert (status, reply["error"]["code"]) == (400, code), (path, body, reply)
        status, body = await c.get("api/session")
        assert body["session"] is None
    run_stub_gui(main, tmp_path)


def test_one_run_at_a_time_and_stop(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        status, r1 = await c.post("api/run", {"file": "forever.yaml"})
        assert status == 200
        status, body = await c.post("api/run", {"file": "simulation.yaml"})
        assert status == 409 and body["error"]["code"] == "already-running"
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
        status, body = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        assert status == 200 and body == {"instance": r1["instance"], "run_id": r1["run_id"]}
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        assert end["result"]["result"] == "stopped"
        assert (end["result"]["end"], end["result"]["ok"]) == ("stopped", True) and end["result"]["message"]
        assert all(not alive(pid) for pid in started_pids(sock.received))
        status, r2 = await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 1000})  # the next run may start
        assert status == 200
        got = [m for m in await sock.until(is_ended) if m["type"] not in ("allowed", "runtime")]  # (`starting` comes first)
        assert got[0]["type"] == "session" and got[0]["session"]["id"] == r2["run_id"]
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "50", "REPLAY_NO_SLEEPERS": "0"})


def test_problems_of_the_launcher_are_shown(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        got = await run_to_end(c, {"file": "participant-crash.yaml"})
        end = got[-1]["session"]
        assert end["result"]["result"] == "failed" and end["findings"][0]["code"] == "participant-failed"
        assert {p["name"]: p.get("exit_code") for p in end["participants"]}["Dashboard"] == 3
        got = await run_to_end(c, {"file": "launcher-crash.yaml", "stop_at_ms": 1000})
        end = got[-1]["session"]
        assert end["launcher"]["exit_code"] == 70
        assert [p["code"] for p in end["problems"]] == ["launcher-stderr", "no-result"]
        if POSIX:  # what the dead launcher left in its process group is killed
            assert wait_until(lambda: all(not alive(pid) for pid in started_pids(got)), 5)
        got = await run_to_end(c, {"file": "bad-lines.yaml", "stop_at_ms": 1000})
        assert [m["code"] for m in got if m["type"] == "error"] == ["launcher-output", "launcher-output", "seq-gap"]
        assert events(got, "mystery")  # an unknown event is passed on
        assert any(e.get("colour") == "blue" for e in events(got, "log"))  # unknown fields are passed on
        assert got[-1]["session"]["result"]["result"] == "passed"
        got = await run_to_end(c, {"file": "future-events.yaml", "stop_at_ms": 1000})
        assert [m["code"] for m in got if m["type"] == "error"] == ["events-format"]
    run_stub_gui(main, tmp_path, env={"REPLAY_NO_SLEEPERS": "0"})


def test_a_launcher_that_runs_on_after_its_result_can_be_stopped(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        st, r1 = await c.post("api/run", {"file": "result-then-wait.yaml", "stop_at_ms": 300})
        assert st == 200
        await sock.until(lambda m: m.get("event", {}).get("event") == "result")
        await asyncio.sleep(0.05)
        status, body = await c.get("api/session")
        summary = body["session"]
        assert summary["result"]["result"] == "passed" and summary["phase"] == "ended"
        assert summary["launcher"]["running"] and summary["state"] == "running"  # so the screen offers Stop
        assert summary["launcher_state"]["allowed"]["pause"]["reason"] == "not-running"
        # a time command is refused with the launcher's own sentence (and not written: the replay has none)
        status, body = await c.post("api/time", {"command": "resume", "run_id": r1["run_id"], "instance": r1["instance"]})
        assert status == 409 and body["error"]["code"] == "not-running", body
        assert body["error"]["message"] == summary["launcher_state"]["allowed"]["resume"]["message"], body
        status, body = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        assert status == 200 and body == {"instance": r1["instance"], "run_id": r1["run_id"]}
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        assert end["launcher"]["running"] is False and end["launcher"]["exit_code"] == 0
        # the launcher writes nothing after its result, not even the command event of this stop
        assert end["result"]["result"] == "passed" and end["last_command"] is None
    run_stub_gui(main, tmp_path)


def test_reconnecting_replays_the_kept_log(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        live = await run_to_end(c, {"file": "flood.yaml", "stop_at_ms": 1000})
        again = await c.ws()
        got = await again.until(is_synced)
        hello = got[0]
        assert hello["type"] == "hello"
        run_id = hello["session"]["id"]
        assert without_variables(hello["session"]) == live[-1]["session"]
        assert hello["replay"] == {"after_stream_seq": None}
        live_engine = [e for e in events(live, "log") if e["source"] == "Engine"]
        assert {k: v for k, v in got[1].items() if k != "stream_seq"} == {
            "type": "dropped", "run_id": run_id, "reason": "not-kept",
            "log": {"Engine": len(live_engine) - 2000}, "at_least": [], "events": 0,
        }
        assert hello["session"]["log"]["Engine"] == {"kept": 2000, "dropped": len(live_engine) - 2000}
        assert events(got) == [e for e in events(live, "log") if e not in live_engine[:-2000]]
        assert {k: v for k, v in got[-1].items() if k != "stream_seq"} == {
            "type": "synced", "run_id": run_id, "last_seq": events(live)[-1]["seq"],
        }
        log_msgs = [m for m in live if m["type"] == "event" and m["event"]["event"] == "log"]
        after_seq = log_msgs[-6]["stream_seq"]
        resumed = await c.ws({"run_id": run_id, "after_stream_seq": after_seq})
        got = await resumed.until(is_synced)
        assert got[0]["replay"] == {"after_stream_seq": after_seq} and events(got) == events(live, "log")[-5:]
        other = await c.ws({"run_id": "other-99", "after_stream_seq": 10_000})  # an old session: everything again
        got = await other.until(is_synced)
        assert got[0]["replay"]["after_stream_seq"] is None and len(events(got)) > 2000
    run_stub_gui(main, tmp_path, env={"REPLAY_FLOOD": "2500"})


def test_several_screens_see_the_same_run(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        a, b = await c.ws(), await c.ws()
        await a.until(is_synced)
        await b.until(is_synced)
        await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 1000})
        got_a, got_b = await asyncio.gather(a.until(is_ended), b.until(is_ended))
        assert events(got_a) == events(got_b)
    run_stub_gui(main, tmp_path)


def test_checks_and_configs(tmp_path: Path) -> None:
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    (root / "nested" / "deeper").mkdir(parents=True)
    shutil.copy(CONFIGS / "simulation.yaml", root / "nested" / "deeper" / "n.yml")
    (root / ".git").mkdir()
    (root / ".git" / "x.yaml").write_text("vehicle_sil_simulation: 3\n")
    async def main(c: Client) -> None:
        status, app = await c.get("api/app")
        assert app["initial_file"] == "nested/deeper/n.yml" and app["root"] == str(root.resolve())
        status, body = await c.get("api/configs")
        paths = [f["path"] for f in body["files"]]
        assert "nested/deeper/n.yml" in paths and not any(p.startswith(".git") for p in paths)
        results = await asyncio.gather(*(c.post("api/check", {"file": "simulation.yaml"}) for _ in range(3)))
        assert [s for s, _ in results] == [200, 200, 200]  # they wait their turn
    run_stub_gui(main, tmp_path, root=root, initial_file="nested/deeper/n.yml",
                 env={"REPLAY_CHECK_DELAY_MS": "100"})


# ---------------------------------------------------------------- the server's end


def start_run(gui: Gui, file: str, wait_for: str = "time") -> list[int]:
    """Starts a run and returns the pids of the launcher and its participants once it is running."""
    async def main(c: Client) -> list[int]:
        sock = await c.ws()
        await sock.until(is_synced)
        status, body = await c.post("api/run", {"file": file})
        assert status == 200, body
        await sock.until(lambda m: m.get("event", {}).get("event") == wait_for)
        _, s_body = await c.get("api/session")
        await sock.close()
        return [s_body["session"]["launcher"]["pid"], *started_pids(sock.received)]
    return run_async(main, gui)


@pytest.mark.skipif(not POSIX, reason="signals and /proc")
@pytest.mark.parametrize("how", [signal.SIGTERM, signal.SIGINT, signal.SIGHUP])
def test_stopping_the_server_stops_the_run(tmp_path: Path, how: int) -> None:
    with gui_server(tmp_path, env={"REPLAY_NO_SLEEPERS": "0"}) as gui:
        pids = start_run(gui, "forever.yaml")
        assert len(pids) == 4 and all(alive(p) for p in pids)
        start = time.monotonic()
        gui.proc.send_signal(how)
        assert gui.proc.wait(scaled(20)) == 0
        assert time.monotonic() - start < scaled(10)  # in order, through the end of input: no waiting for a timeout
        assert wait_until(lambda: not any(alive(p) for p in pids), 5)



def _run_cli_error(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], *,
                   env: dict[str, str] | None = None, args: tuple[str, ...] = (),
                   launcher: Path | None = REPLAY, cwd: Path | None = None) -> tuple[int, str]:
    from vehicle_sil_gui import cli
    for k, v in (env or {}).items():
        monkeypatch.setenv(k, v)
    if cwd is not None:
        monkeypatch.chdir(cwd)
    argv = ["--no-browser", "--json", *(["--launcher", str(launcher)] if launcher is not None else []),
            "--root", str(CONFIGS), *args]
    rc = cli.main(argv)
    return rc, capsys.readouterr().err


@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "-1"])
def test_stop_timeout_rejects_non_finite_or_negative_values(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], value: str,
) -> None:
    rc, err = _run_cli_error(monkeypatch, capsys, args=(f"--stop-timeout={value}",))
    assert rc == 2
    assert "--stop-timeout must be a finite number of 0 or more seconds" in err


@pytest.mark.skipif(not POSIX, reason="signals and /proc")
def test_a_second_signal_skips_the_waiting(tmp_path: Path) -> None:
    with gui_server(tmp_path, env={"REPLAY_NO_SLEEPERS": "0"}) as gui:
        pids = start_run(gui, "ignore-stop.yaml")
        gui.proc.send_signal(signal.SIGINT)

        async def wait_shutting_down(c: Client) -> None:
            async def ending() -> bool:
                return (await c.post("api/check", {"file": "../outside.yaml"}))[0] == 503
            assert await until_async(ending)

        run_async(wait_shutting_down, gui)
        assert gui.proc.poll() is None  # waiting for the launcher, which ignores the first stop
        start = time.monotonic()
        gui.proc.send_signal(signal.SIGINT)
        assert gui.proc.wait(scaled(20)) == 0
        assert time.monotonic() - start < scaled(10)
        assert wait_until(lambda: not any(alive(p) for p in pids), 5)


@pytest.mark.skipif(not POSIX, reason="signals and /proc")
def test_a_killed_server_leaves_no_run(tmp_path: Path) -> None:
    # The server cannot clean up; the launcher's input ends, and the launcher stops (the contract).
    with gui_server(tmp_path, env={"REPLAY_NO_SLEEPERS": "0"}) as gui:
        pids = start_run(gui, "forever.yaml")
        gui.proc.kill()
        gui.proc.wait()
        assert wait_until(lambda: not any(alive(p) for p in pids), 10)


# ---------------------------------------------------------------- the command line


@pytest.mark.parametrize("env,args,expected", [
    ({"REPLAY_FEATURES": "events"}, (), "has no 'stdin-commands'"),
    ({"REPLAY_FEATURES": ""}, (), "has no 'events'"),
    *[({"REPLAY_FEATURES": ",".join(f for f in REQUIRED.split(",") if f != missing)}, (),
       f"has no '{missing}' (its features: ")
      for missing in ("request", "time-commands", "stdin-run-until", "state", "speed", "start-paused", "scenario",
                 "manual-participants")],
    ({"REPLAY_FEATURES": "events"}, (), "use the vehicle_sil_launch of the same vehicle-sil version"),
    ({}, ("--port", "70000"), "--port"),
    ({}, ("--port", "80"), "--port 80"),
    ({}, ("/nonexistent/x.yaml",), "no such file"),
])
def test_start_errors_exit_with_2(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], env: dict, args: tuple, expected: str,
) -> None:
    rc, err = _run_cli_error(monkeypatch, capsys, env=env, args=args)
    assert rc == 2
    assert expected in err


def test_launcher_that_is_not_found_or_too_old(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    rc, err = _run_cli_error(monkeypatch, capsys, launcher=tmp_path / "missing")
    assert rc == 2 and "no such file" in err
    old = tmp_path / "old_launcher.py"
    old.write_text("import sys\nprint('usage: vehicle_sil_launch check|run', file=sys.stderr)\nsys.exit(4)\n")
    rc, err = _run_cli_error(monkeypatch, capsys, launcher=old)
    assert rc == 2 and "older than this GUI" in err


@pytest.mark.parametrize("theirs", ["0.1.0", "0.2.0", "0.2.0-rc.2", "0.1.0-rc.1"])
def test_launcher_of_another_version_is_refused_at_start(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], theirs: str,
) -> None:
    from vehicle_sil_gui import __version__
    shown = theirs if theirs != __version__ else theirs + "-x"  # never the GUI's own version
    rc, err = _run_cli_error(monkeypatch, capsys, env={"REPLAY_VERSION": shown})
    assert rc == 2
    assert f"is vehicle-sil {shown}, this GUI is {__version__}" in err


def test_a_launcher_replaced_by_another_version_is_refused(tmp_path: Path) -> None:
    from vehicle_sil_gui import __version__
    launcher = tmp_path / "vehicle_sil_launch"

    def write(version: str) -> None:  # another size each time: the server asks the new one for its version
        launcher.write_text(f"#!{sys.executable}\n# {version}\nimport os, runpy\n"
                            f"os.environ['REPLAY_VERSION'] = {version!r}\n"
                            f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n")
        launcher.chmod(0o755)

    write(__version__)
    async def main(c: Client) -> None:
        other = await c.ws()
        assert (await other.until(is_synced))[0]["allowed"]["start"]["ok"]
        write(__version__ + "-rc.9")
        await c.get("api/app")
        got = await other.until(lambda m: m["type"] == "allowed" and not m["allowed"]["start"]["ok"])
        assert got[-1]["allowed"]["start"]["reason"] == "launcher-unusable"
        assert "this GUI is " + __version__ in got[-1]["allowed"]["start"]["message"]
    run_stub_gui(main, tmp_path, launcher=launcher)


def test_a_config_outside_the_root_is_refused_at_start(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    outside = tmp_path / "elsewhere.yaml"
    shutil.copy(CONFIGS / "simulation.yaml", outside)
    rc, err = _run_cli_error(monkeypatch, capsys, args=(str(outside),))
    assert rc == 2 and "--root" in err


def test_the_url_line(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        assert gui.url == f"http://127.0.0.1:{gui.port}/#token={gui.token}" and len(gui.token) >= 40
    with gui_server(tmp_path) as other:
        assert other.token != gui.token
    # One real-subprocess smoke check that __main__ exits with code 2 on usage errors.
    with gui_server(tmp_path, args=("--port", "70000"), expect_start=False) as bad:
        assert bad.proc.returncode == 2 and "--port" in bad.stderr_text()


@pytest.mark.skipif(not POSIX, reason="an executable script")
def test_a_launcher_in_the_current_directory_is_not_taken_from_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    # Windows looks in the current directory before PATH: a folder received from someone could run its own
    # vehicle_sil_launch. The server does not take a launcher found there; --launcher still can name it.
    from vehicle_sil_gui.launcher import Launcher
    here = tmp_path / "received"
    here.mkdir()
    planted = here / "vehicle_sil_launch"
    planted.write_text(f"#!{sys.executable}\n" + REPLAY.read_text())
    planted.chmod(0o755)
    env = {"PATH": os.pathsep.join([".", os.environ.get("PATH", "")]), "VEHICLE_SIL_LAUNCH": ""}
    rc, err = _run_cli_error(monkeypatch, capsys, launcher=None, env=env, cwd=here)
    assert rc == 2 and "current directory" in err
    launcher_obj = Launcher(planted)
    asyncio.run(launcher_obj.probe())
    assert launcher_obj.usable, launcher_obj.problems


def test_pause_step_resume_and_speed(tmp_path: Path) -> None:
    """Started paused: a step (rounded up to the controller's time step), a new speed, resume, pause, stop. Each
    command goes to the launcher at once; what it did comes as its events, and the summary keeps the last."""
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        status, body = await c.post("api/run", {"file": "forever.yaml", "disable": ["Logger"], "speed": "max",
                                                "start_paused": True})
        assert status == 200 and body["run_id"], body
        run_id, inst = body["run_id"], body["instance"]
        await sock.until_stands(0)
        assert events(sock.received, "run_start")
        target = {"run_id": run_id, "instance": inst}
        status, body = await c.post("api/time", {"command": "step", "ms": 25, **target})
        assert status == 200 and body == {"run_id": run_id, "command": {"command": "step", "ms": 25}}, body
        await sock.until_stands(25)
        step = next(e for e in events(sock.received, "command"))
        assert step["accepted"] and step["ms"] == 25  # whole steps of 5 ms
        status, body = await c.post("api/time", {"command": "speed", "value": 2, "id": 7, **target})
        assert status == 200 and body["command"] == {"command": "speed", "value": 2.0, "id": 7}
        await sock.until_stands(speed=2)
        # the launcher returns the id in the answer to that line, and null in the others
        answers = {e["command"]: e["id"] for e in events(sock.received, "command")}
        assert answers == {"step": None, "speed": 7}, answers
        await c.post("api/time", {"command": "resume", **target})
        await sock.until(is_state(paused=False))
        status, body = await c.post("api/time", {"command": "step", "ms": 10, **target})
        assert status == 200  # the server passes it on; the launcher refuses it
        got = await sock.until(is_command("step", False))
        assert "paused" in got[-1]["event"]["message"]
        await c.post("api/time", {"command": "pause", **target})
        await sock.until_stands()
        status, body = await c.get("api/session")
        summary = body["session"]
        assert "paused" not in summary["time"] and "speed" not in summary["time"]
        assert summary["launcher_state"]["paused"] is True and summary["launcher_state"]["speed"] == 2
        assert summary["last_command"]["command"] == "pause" and summary["last_command"]["accepted"] is True
        await c.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        assert end["result"]["result"] == "stopped" and end["launcher_state"]["paused"] is False
        timing = end["result"]["timing"]
        assert timing["speed"] == 2 and timing["time_step_ms"] == 5 and timing["paused_ms"] > 0
        status, body = await c.post("api/time", {"command": "resume", **target})
        assert status == 409 and body["error"]["code"] == "not-running"
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "200"})


def test_time_commands_are_checked(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        _, app = await c.get("api/app")
        t = {"run_id": "1", "instance": app["instance"]}
        status, body = await c.post("api/time", {"command": "pause", **t})
        assert status == 409 and body["error"]["code"] == "session-changed", body
        for bad in ({}, {"command": "pause"}, {"command": "stop", **t}, {"command": "Pause", **t},
                    {"command": "step", **t}, {"command": "step", "ms": 0, **t},
                    {"command": "step", "ms": 1.5, **t}, {"command": "step", "ms": True, **t},
                    {"command": "step", "ms": "5", **t}, {"command": "step", "ms": 10 ** 12 + 1, **t},
                    {"command": "speed", **t}, {"command": "speed", "value": 0, **t},
                    {"command": "speed", "value": "fast", **t}, {"command": "speed", "value": 10 ** 7, **t},
                    {"command": "pause", "ms": 5, **t}, {"command": "run_until", **t},
                    {"command": "run_until", "at_ms": -1, **t}, {"command": "run_until", "at_ms": 1.5, **t},
                    {"command": "run_until", "at_ms": 10 ** 12 + 1, **t},
                    {"command": "run_until", "at_ms": 5, "ms": 5, **t}, {"command": "pause", "id": -1, **t},
                    {"command": "pause", "run_id": "1"}, {"command": "pause", "instance": "x"},
                    {"command": "pause", "run_id": None, "instance": None},
                    {"command": "pause", "run_id": True, "instance": "x"},
                    {"command": "pause", "run_id": "1", "instance": ""},
                    {"command": "pause", "session": 1, "instance": "x"}):
            status, body = await c.post("api/time", bad)
            assert status == 400 and body["error"]["code"] == "invalid-field", (bad, body)
        status, body = await c.post("api/time", raw=b'{"command": "speed", "value": NaN, "run_id": "1", "instance": "x"}')
        assert status == 400
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "forever.yaml"})
        await sock.until(is_time(sim_ms=0))
        status, body = await c.post("api/time", {"command": "step", "ms": 10 ** 12, "run_id": r1["run_id"], "instance": r1["instance"]})
        assert status == 200
        await sock.until(is_command("step", False))  # not paused
        await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        await sock.until(is_ended)
    run_stub_gui(main, tmp_path)


def test_time_commands_reject_stale_run_targets(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        status, first = await c.post("api/run", {"file": "forever.yaml"})
        assert status == 200, first
        await sock.until(is_time(sim_ms=0))
        await c.post("api/stop-session", {"run_id": first["run_id"], "instance": first["instance"], "force": False})
        await sock.until(is_ended)

        status, second = await c.post("api/run", {"file": "forever.yaml"})
        assert status == 200, second
        current_id = second["run_id"]
        await sock.until(lambda m: m.get("run_id") == current_id and is_time(sim_ms=0)(m))

        for target in ({"run_id": first["run_id"], "instance": first["instance"]},
                       {"run_id": current_id, "instance": "previous-server"}):
            status, body = await c.post("api/time", {"command": "resume", "id": 7, **target})
            assert status == 409 and body["error"]["code"] == "session-changed", body
        await c.post("api/stop-session", {"run_id": current_id, "instance": second["instance"], "force": False})
        ended = (await sock.until(is_ended))[-1]["session"]
        assert ended["id"] == current_id and ended["result"]["result"] == "stopped", ended
        assert [e["command"] for e in events(sock.received, "command")][-2:] == ["stop", "stop"]

    run_stub_gui(main, tmp_path)


def test_allowed_follows_the_run_and_the_summary_keeps_the_last_state(tmp_path: Path) -> None:
    def start(allowed: dict) -> object:
        return allowed["start"]["reason"]

    async def main(c: Client) -> None:
        status, body = await c.get("api/session")
        assert body["session"] is None and start(body["allowed"]) is None
        assert body["allowed"]["stop"]["reason"] == body["allowed"]["force"]["reason"] == "not-running"
        sock = await c.ws()
        got = await sock.until(is_synced)
        assert got[0]["session"] is None and start(got[0]["allowed"]) is None  # hello says it with no run
        status, r1 = await c.post("api/run", {"file": "forever.yaml"})
        assert status == 200
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "state")
        status, body = await c.get("api/session")
        allowed = body["allowed"]
        assert allowed == body["session"]["allowed"]
        assert allowed["start"]["reason"] == "already-running" and allowed["stop"]["ok"] and allowed["force"]["ok"]
        assert isinstance(allowed["start"]["message"], str) and allowed["stop"]["message"] is None
        assert isinstance(body["session"]["launcher_state"]["rev"], int)
        status, _ = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        assert status == 200
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        assert end["allowed"]["start"]["ok"] and end["allowed"]["stop"]["reason"] == "not-running"
        assert end["launcher_state"]["phase"] in ("ended", "stopping", "running")
        states = events(sock.received, "state")  # many came; the summary has only the last
        assert len(states) > 1 and end["launcher_state"]["rev"] == states[-1]["rev"] and end["launcher_state"]["seq"] == states[-1]["seq"]
        assert "event" not in end["launcher_state"] and "t_ms" not in end["launcher_state"]
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "50"})


def test_the_probe_that_changes_the_launcher_is_pushed_to_the_other_screens(tmp_path: Path) -> None:
    launcher = tmp_path / "vehicle_sil_launch"

    def write(features: str) -> None:  # another size each time: the server asks the new one for its version
        launcher.write_text(f"#!{sys.executable}\n# {features}\nimport os, runpy\n"
                            f"os.environ['REPLAY_FEATURES'] = {features!r}\n"
                            f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n")
        launcher.chmod(0o755)

    write(REQUIRED)
    async def main(c: Client) -> None:
        other = await c.ws()
        hello_msg = (await other.until(is_synced))[0]
        assert hello_msg["allowed"]["start"]["ok"]
        write("check-variables")  # no events: this launcher cannot be used
        status, app = await c.get("api/app")
        got = await other.until(lambda m: m["type"] == "allowed" and not m["allowed"]["start"]["ok"])
        unusable_msg = got[-1]
        assert unusable_msg["allowed"]["start"]["reason"] == "launcher-unusable"
        assert unusable_msg["stream_seq"] > hello_msg["stream_seq"]
        status, body = await c.get("api/session")
        assert body["allowed"] == unusable_msg["allowed"]
        write(REQUIRED + ",check-variables")  # usable again
        await c.get("api/app")
        got = await other.until(lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"])
        assert got[-1]["stream_seq"] > unusable_msg["stream_seq"]
    run_stub_gui(main, tmp_path, launcher=launcher)


def test_allowed_alone_is_pushed_only_when_no_session_message_carries_it(tmp_path: Path) -> None:
    """A start beginning, and a start that fails, change `allowed` with no session message to carry it: a message
    `allowed` says so. A start that works is carried by its session message: nothing else is pushed."""
    def pushed(sock) -> list[dict]:
        return [m for m in sock.received if m["type"] == "allowed"]

    async def main(c: Client) -> None:
        sock = await c.ws()
        got = await sock.until(is_synced)
        hello_msg = got[0]
        assert hello_msg["allowed"]["start"]["ok"]
        status, body = await c.post("api/run", {"file": "check-error.yaml"})
        assert status == 422
        await sock.until(lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"])
        starting, back = pushed(sock)
        assert starting["run_id"] is None and starting["allowed"]["start"]["reason"] == "starting"
        assert starting["allowed"]["start"]["message"] and back["allowed"]["start"]["ok"]
        assert hello_msg["stream_seq"] < starting["stream_seq"] < back["stream_seq"]
        status, body = await c.get("api/session")
        assert body["allowed"] == back["allowed"]
        sock.received.clear()
        status, r1 = await c.post("api/run", {"file": "forever.yaml"})
        assert status == 200
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
        assert [m["allowed"]["start"]["reason"] for m in pushed(sock)] == ["starting"]  # and no more after it
        await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        await sock.until(is_ended)
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "50"})


def test_lateness_reaches_the_screen_and_the_summary(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "late.yaml", "speed": 1})
        got = await sock.until(is_time(late_steps=1, late_ms=0))
        stalled = [e for e in events(got, "time") if e["late_ms"] > 0]
        assert stalled and stalled[0]["late_ms"] == 200 and stalled[0]["slipped_ms"] == 200
        status, body = await c.get("api/session")
        assert body["session"]["time"]["late_steps"] == 1 and body["session"]["time"]["max_late_ms"] == 200
        await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        # The real launcher's order: warnings before notes
        assert [f["code"] for f in end["result"]["findings"]] == ["behind-real-time", "stopped"]
        assert [e["code"] for e in events(got, "finding")] == ["behind-real-time", "stopped"]
        timing = end["result"]["timing"]
        assert (timing["late_steps"], timing["max_late_ms"], timing["slipped_ms"], timing["speed"]) == (1, 200, 200, 1)
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "50"})


def test_lateness_within_the_tolerance_is_not_a_late_step(tmp_path: Path) -> None:
    """late_ms comes and goes while each step's synchronisation takes a little longer than its real time; only a
    step later than the tolerance counts (late_steps), and only that makes the warning."""
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "jitter.yaml"})
        # a second of virtual time (the real launcher's time events come about every 100 ms, not on round times)
        got = await sock.until(lambda m: is_time()(m) and m["event"]["sim_ms"] >= 1000)
        times = events(got, "time")
        assert {t["late_ms"] for t in times} == {0, 3} and {t["late_steps"] for t in times} == {0}
        await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        got = await sock.until(is_ended)
        end = got[-1]["session"]
        assert [f["code"] for f in end["result"]["findings"]] == ["stopped"]
        assert end["result"]["timing"]["late_steps"] == 0
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "20"})


@pytest.mark.skipif(sys.platform != "linux", reason="the stand-in makes its input pipe small with F_SETPIPE_SZ")
def test_a_launcher_that_does_not_read_its_input_holds_no_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Commands to a launcher that reads nothing fill its input; a request then returns after about
    STDIN_DRAIN_S instead of waiting, and the launcher's events go on reaching the screens meanwhile."""
    from vehicle_sil_gui import run_manager as run_manager_mod
    monkeypatch.setattr(run_manager_mod, "STDIN_DRAIN_S", 0.25)
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "deaf.yaml"})
        await sock.until(is_time(sim_ms=0))
        body = {"command": "speed", "value": 0.000001, "run_id": r1["run_id"], "instance": r1["instance"]}  # the longest line
        for _ in range(200):  # until the input pipe and the server's own buffer (64 KiB) are full
            began = time.monotonic()
            replies = await asyncio.gather(*(c.post("api/time", body) for _ in range(100)))
            took = time.monotonic() - began
            assert all(status == 200 for status, _ in replies), replies[0]
            if took >= 0.2:
                break
        assert 0.2 <= took < scaled(10), took
        logs = len(events(sock.received, "log"))
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "log")
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "log")
        assert len(events(sock.received, "log")) >= logs + 2
    run_stub_gui(main, tmp_path, env={"REPLAY_TICK_MS": "50"}, stop_timeout_s=0.3)


def test_multicase_check_usage_and_subdirectory_intent_rerun_http(tmp_path: Path) -> None:
    """Multi-case check without case preserves participants/hot_eligibility/scenario on usage, and
    running a subdirectory config with case/params populates root-relative session.intent for re-run."""
    root = tmp_path / "root"
    sub = root / "sub"
    shutil.copytree(CONFIGS, sub)
    (sub / "scenarios").mkdir(exist_ok=True)
    (sub / "scenarios" / "cases.yaml").write_text(
        "vehicle_sil_scenario: 2\n"
        "name: drive cases\n"
        "parameters:\n"
        "  mode:\n"
        "    type: enum\n"
        "    values: [eco, sport]\n"
        "    default: eco\n"
        "    description: drive mode\n"
        "  target_rpm:\n"
        "    type: integer\n"
        "    description: target rpm\n"
        "cases:\n"
        "  idle:\n"
        "    params: { target_rpm: 800 }\n"
        "  load:\n"
        "    only: [small]\n"
        "    params: { target_rpm: 3000 }\n"
        "steps:\n"
        "  - set: { Engine.engine.throttle: 50 }\n",
        encoding="utf-8",
    )

    async def main(c: Client) -> None:
        # 1. Invalid case value rejected at HTTP boundary
        st, bad = await c.post("api/check", {"file": "sub/simulation.yaml", "case": ""})
        assert (st, bad["error"]["code"]) == (400, "invalid-field"), bad

        # 2. Multi-case without case returns usage with full check metadata preserved
        st, chk = await c.post(
            "api/check",
            {"file": "sub/simulation.yaml", "scenario": "sub/scenarios/cases.yaml"},
        )
        assert st == 200 and chk["check"]["result"] == "usage", chk
        assert chk["check"]["participants"], chk
        assert chk["check"]["hot_eligibility"]["eligible"] is True, chk
        sc = chk["check"]["scenario"]
        assert sc["case"] is None
        assert sc["cases"] == [{"name": "idle", "only": None}, {"name": "load", "only": ["small"]}]
        assert "case_details" not in sc
        assert [p["name"] for p in sc["param_meta"]] == ["mode", "target_rpm"]
        assert sc["missing_params"] == ["target_rpm"]

        # 3. Run with case + params in subdirectory and verify root-relative session.intent
        got = await run_to_end(
            c,
            {
                "file": "sub/simulation.yaml",
                "scenario": "sub/scenarios/cases.yaml",
                "case": "idle",
                "params": {"mode": "sport"},
                "stop_at_ms": 1000,
            },
        )
        end = got[-1]["session"]
        assert end["result"]["result"] == "passed"
        assert end["scenario"]["case"] == "idle"
        assert any(p["name"] == "mode" and p["value"] == "sport" for p in end["scenario"]["params"])
        assert end["intent"] == {
            "scenario": "sub/scenarios/cases.yaml",
            "case": "idle",
            "params": {"mode": "sport"},
            "stop_at_ms": 1000,
            "speed": 1,
        }

        # 4. Re-run directly from GET /api/session intent
        st, snap = await c.get("api/session")
        assert st == 200 and snap["session"]["intent"] == end["intent"]
        rerun = await run_to_end(c, {"file": snap["session"]["file"], **snap["session"]["intent"]})
        assert rerun[-1]["session"]["id"] != end["id"]
        assert rerun[-1]["session"]["result"]["result"] == "passed"
        assert rerun[-1]["session"]["scenario"]["case"] == "idle"

    run_stub_gui(main, tmp_path, root=root)


def test_retained_timelines_in_session_hello_and_ended_frames(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simulation.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    scen_dir = root / "scenarios"
    scen_dir.mkdir()
    (scen_dir / "fails.yaml").write_text("vehicle_sil_scenario: 2\nname: fail check\nsteps: []\n", encoding="utf-8")
    (scen_dir / "cases.yaml").write_text(
        "vehicle_sil_scenario: 2\n"
        "name: case demo\n"
        "params:\n"
        "  mode: normal\n"
        "cases:\n"
        "  idle:\n"
        "    params: { mode: eco }\n"
        "steps:\n"
        "  - set: { Engine.engine.throttle: 50 }\n",
        encoding="utf-8",
    )

    async def main(c: Client) -> None:
        # 1. Idle state: GET api/session and WS hello report empty timelines list.
        st, idle = await c.get("api/session")
        assert st == 200 and idle["timelines"] == []

        ws = await c.ws()
        try:
            hello = await ws.until(is_synced)
            assert hello[0]["type"] == "hello" and hello[0]["timelines"] == []

            # 2. Failed scenario run: intermediate running session omits `timelines`,
            #    final ended session carries it atomically with matching `ended_at`.
            st, ack1 = await c.post("api/run", {"file": "simulation.yaml", "scenario": "scenarios/fails.yaml"})
            assert st == 200
            r1_id = ack1["run_id"]
            r1_msgs = await ws.until(is_ended)
            r1_sessions = [m for m in r1_msgs if m.get("type") == "session"]
            assert any(m["session"]["state"] == "running" and "timelines" not in m for m in r1_sessions)
            r1_end = r1_sessions[-1]
            assert r1_end["session"]["state"] == "ended"
            assert len(r1_end["timelines"]) == 1
            t1 = r1_end["timelines"][0]
            assert t1["run_id"] == r1_id
            assert t1["timeline_url"] == f"api/timeline/{r1_id}"
            assert t1["file"] == "simulation.yaml"
            assert t1["scenario"] == "scenarios/fails.yaml"
            assert t1["status"] == "failed"
            assert t1["ended_at"] == r1_end["session"]["ended_at"]
            assert t1["started_at"] == r1_end["session"]["started_at"]
            assert isinstance(t1["has_can_log"], bool)

            # 3. Passed scenario run with case + explicit params override.
            st, ack2 = await c.post(
                "api/run",
                {
                    "file": "simulation.yaml",
                    "scenario": "scenarios/cases.yaml",
                    "case": "idle",
                    "params": {"mode": "sport"},
                },
            )
            assert st == 200
            r2_id = ack2["run_id"]
            r2_msgs = await ws.until(is_ended)
            r2_end = [m for m in r2_msgs if m.get("type") == "session"][-1]
            assert [t["run_id"] for t in r2_end["timelines"]] == [r1_id, r2_id]
            t2 = r2_end["timelines"][1]
            assert t2["status"] == "passed"
            assert t2["case"] == "idle"
            assert t2["params"] == {"mode": "sport"}
            assert t2["ended_at"] == r2_end["session"]["ended_at"]

            # 4. Third run (manual with record_events) with keep_runs=2 evicts passing r2, preserving failed r1.
            st, ack3 = await c.post(
                "api/run",
                {"file": "simulation.yaml", "stop_at_ms": 500, "record_events": True},
            )
            assert st == 200
            r3_id = ack3["run_id"]
            r3_msgs = await ws.until(is_ended)
            r3_end = [m for m in r3_msgs if m.get("type") == "session"][-1]
            assert [t["run_id"] for t in r3_end["timelines"]] == [r1_id, r3_id]
            t3 = r3_end["timelines"][1]
            assert t3["status"] == "ended"
            assert t3["scenario"] is None
            assert t3["params"] is None
            assert t3["ended_at"] == r3_end["session"]["ended_at"]
        finally:
            await ws.close()

        # 5. GET api/session and a fresh WS hello match the post-eviction retained list.
        st, snap = await c.get("api/session")
        assert st == 200
        assert [t["run_id"] for t in snap["timelines"]] == [r1_id, r3_id]
        ws2 = await c.ws()
        try:
            hello2 = await ws2.until(is_synced)
            assert [t["run_id"] for t in hello2[0]["timelines"]] == [r1_id, r3_id]
        finally:
            await ws2.close()

    run_stub_gui(main, tmp_path, root=root, keep_runs=2)


def test_post_run_if_current_lifecycle_and_no_intent_leak(tmp_path: Path) -> None:
    """Verifies `if_current` on POST /api/run across idle/ended/active/instance-mismatch, `/api/check` rejection,
    non-reuse of `run_id`, and exclusion from request files, launcher argv, and `session.intent`."""
    seen = tmp_path / "seen"
    seen.mkdir()

    def made() -> list[dict]:
        return [json.loads(f.read_text(encoding="utf-8")) for f in sorted(seen.iterdir(), key=lambda f: int(f.stem))]

    async def main(c: Client) -> None:
        _, app = await c.get("api/app")
        inst = app["instance"]

        # 1. /api/check rejects `if_current` for both file checks and unsaved text checks.
        for bad_check in (
            {"file": "simulation.yaml", "if_current": {"instance": inst, "run_id": None}},
            {"file": "simulation.yaml", "text": "vehicle_sil_simulation: 3\n", "if_current": {"instance": inst, "run_id": None}},
        ):
            st, err = await c.post("api/check", bad_check)
            assert (st, err["error"]["code"]) == (400, "invalid-field"), err
            assert "if_current" in err["error"]["message"], err

        # 2. Malformed `if_current` on /api/run returns 400 invalid-field without starting a run.
        for bad_cond in (None, {"instance": inst}, {"instance": "", "run_id": None}, {"instance": inst, "run_id": ""}):
            st, err = await c.post("api/run", {"file": "simulation.yaml", "if_current": bad_cond})
            assert (st, err["error"]["code"]) == (400, "invalid-field"), (bad_cond, err)

        # 3. Initial unregistered state: non-null run_id or wrong instance is refused with 409 session-changed and 0 launches.
        for stale in (
            {"instance": inst, "run_id": f"{inst}-1"},
            {"instance": "wrong-instance", "run_id": None},
        ):
            st, err = await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 500, "if_current": stale})
            assert (st, err["error"]["code"]) == (409, "session-changed"), (stale, err)
        assert made() == []

        # 4. Initial unregistered state with `run_id: null` succeeds; `if_current` does not leak into request/argv/intent.
        sock = await c.ws()
        try:
            await sock.until(is_synced)
            st, r1 = await c.post("api/run", {
                "file": "simulation.yaml",
                "stop_at_ms": 500,
                "if_current": {"instance": inst, "run_id": None},
            })
            assert st == 200 and r1 == {"instance": inst, "run_id": f"{inst}-1"}, r1
            r1_id = r1["run_id"]

            # 5. While r1 is active: stale run_id/instance -> 409 session-changed; matching run_id -> 409 already-running.
            st, err = await c.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": inst, "run_id": None},
            })
            assert (st, err["error"]["code"]) == (409, "session-changed"), err
            st, err = await c.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": inst, "run_id": r1_id},
            })
            assert (st, err["error"]["code"]) == (409, "already-running"), err

            got = await sock.until(is_ended)
            end1 = got[-1]["session"]
            assert end1["id"] == r1_id and end1["state"] == "ended"
            assert "if_current" not in end1["intent"]

            # Request file & launcher argv must not contain `if_current`.
            req_record = made()[-1]
            assert "if_current" not in json.loads(req_record["text"])
            assert not any("if_current" in arg for arg in req_record["argv"])

            # 6. After r1 ended: `run_id: null`, wrong run_id, and wrong instance are refused with 409 session-changed.
            before_count = len(made())
            for stale in (
                {"instance": inst, "run_id": None},
                {"instance": inst, "run_id": f"{inst}-999"},
                {"instance": "other-inst", "run_id": r1_id},
            ):
                st, err = await c.post("api/run", {
                    "file": "simulation.yaml",
                    "stop_at_ms": 500,
                    "if_current": stale,
                })
                assert (st, err["error"]["code"]) == (409, "session-changed"), (stale, err)
            assert len(made()) == before_count

            # 7. Matching latest ended run_id starts r2 (new non-reused run_id), and legacy omitted `if_current` still works.
            st, r2 = await c.post("api/run", {
                "file": "simulation.yaml",
                "stop_at_ms": 500,
                "if_current": {"instance": inst, "run_id": r1_id},
            })
            assert st == 200 and r2 == {"instance": inst, "run_id": f"{inst}-2"}, r2
            await sock.until(is_ended)

            # Old r1_id is now stale; omitted if_current starts r3.
            st, err = await c.post("api/run", {
                "file": "simulation.yaml",
                "stop_at_ms": 500,
                "if_current": {"instance": inst, "run_id": r1_id},
            })
            assert (st, err["error"]["code"]) == (409, "session-changed"), err
            st, r3 = await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 500})
            assert st == 200 and r3 == {"instance": inst, "run_id": f"{inst}-3"}, r3
            await sock.until(is_ended)
        finally:
            await sock.close()

    run_stub_gui(main, tmp_path, env={"REPLAY_SEEN_REQUESTS": str(seen), "REPLAY_NO_SLEEPERS": "0"})


def test_post_run_if_current_stopping_concurrent_race_and_failed_start(tmp_path: Path) -> None:
    """Verifies synchronous `if_current` admission under concurrent POST /api/run, stopping state, and failed starts."""
    from fake_runtime import FakeRun, FakeRuntime, in_process_gui

    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")

    class _StagedCheckRuntime(FakeRuntime):
        def __init__(self) -> None:
            super().__init__()
            self.fail_next_check = False

        async def start_run(self, spec):
            if not self.fail_next_check:
                return await super().start_run(spec)
            self.fail_next_check = False
            self.start_entered.set()
            self._next_pid += 1

            class _StagedFailRun(FakeRun):
                waits_for_check = True

                def start(self, sink) -> None:
                    super().start(sink)
                    self.emit("check", check={
                        "vehicle_sil_check": 2, "file": "simple.yaml", "result": "failed",
                        "errors": 1, "warnings": 0, "notes": 0,
                        "findings": [{"severity": "error", "code": "bad", "message": "boom", "file": "simple.yaml", "line": 1}],
                        "participants": [], "networks": [],
                    })
                    asyncio.create_task(self.finish(returncode=1))

            run = _StagedFailRun(spec, pid=self._next_pid, on_done=self._active.discard)
            self.runs.append(run)
            self._active.add(run)
            return run

    async def main() -> None:
        runtime = _StagedCheckRuntime()
        async with in_process_gui(root, runtime=runtime) as app:
            inst = app.server.instance
            c = app.client

            # 1. Failed staged start (check-failed before _commit_run) leaves baseline unchanged (`run_id: null`).
            runtime.fail_next_check = True
            st, err = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": None},
            })
            assert (st, err["error"]["code"]) == (422, "check-failed"), err
            assert app.server.runs.current is None
            assert app.server.runs._next_session_id == 1
            assert len(runtime.runs) == 1
            await runtime.runs[0].finish(returncode=1)
            runtime.runs.clear()
            runtime.start_entered.clear()

            # 2. Concurrent POST /api/run with identical `if_current`: only one enters runtime.start_run().
            runtime.start_gate = asyncio.Event()
            t1 = asyncio.create_task(c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": None},
            }))
            await asyncio.wait_for(runtime.start_entered.wait(), timeout=5.0)
            st2, err2 = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": None},
            })
            assert st2 == 409 and err2["error"]["code"] == "starting", err2
            st_wrong, err_wrong = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": f"{inst}-1"},
            })
            assert st_wrong == 409 and err_wrong["error"]["code"] == "session-changed", err_wrong
            assert len(runtime.runs) == 0

            runtime.start_gate.set()
            st1, r1 = await t1
            assert st1 == 200 and r1 == {"instance": inst, "run_id": f"{inst}-1"}, r1
            assert len(runtime.runs) == 1

            # 3. Stopping state (stop requested, run not yet ended): rejects immediately with 409 and 0 side effects.
            st_stop, _ = await c.post("api/stop-session", {"instance": inst, "run_id": r1["run_id"], "force": False})
            assert st_stop == 200
            assert app.server.runs.current is not None and app.server.runs.current.session.stop == "requested"

            st_match, err_match = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": r1["run_id"]},
            })
            assert st_match == 409 and err_match["error"]["code"] == "already-running", err_match

            st_stale, err_stale = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": None},
            })
            assert st_stale == 409 and err_stale["error"]["code"] == "session-changed", err_stale
            assert len(runtime.runs) == 1

            # 4. Once stopping finishes and run ends, `run_id` stays retained and enables next run once.
            await runtime.runs[0].finish(returncode=0)
            st_next, r2 = await c.post("api/run", {
                "file": "simple.yaml",
                "if_current": {"instance": inst, "run_id": r1["run_id"]},
            })
            assert st_next == 200 and r2 == {"instance": inst, "run_id": f"{inst}-2"}, r2
            assert len(runtime.runs) == 2
            await runtime.runs[1].finish(returncode=0)

    asyncio.run(main())


