"""The timeline of a scenario run started from the GUI: the timeline field in serve's run command (only with a
launcher that has the feature), the file served under api/timeline/<run_id> with the token, how many files are kept,
and the page (gui/timeline) served under timeline/ without a token."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import aiohttp
import pytest
from aiohttp.test_utils import TestServer
from conftest import CONFIGS, REPLAY, REPOSITORY, Client, free_port, gui_server, is_ended, is_synced, run_async, stop_server

from vehicle_sil_gui import timelines as timeline_files
from vehicle_sil_gui.launcher import Launcher, serve_run_command
from vehicle_sil_gui.server import CSP, GuiServer, Options
from vehicle_sil_gui.timelines import KEPT, Timelines, api_path, find_page_dir, written_whole

PASS, FAIL = "scenarios/throttle.yaml", "scenarios/fails.yaml"
WITHOUT_TIMELINE = (
    "events,stdin-commands,request,check-variables,speed,start-paused,time-commands,"
    "stdin-run-until,state,control-links,scenario,manual-participants,serve,check-file-only,serve-prepare"
)


def is_run_start_event(m: dict) -> bool:
    return m["type"] == "event" and m["event"]["event"] == "run_start"


async def run_to_end(c: Client, body: dict) -> tuple[dict, dict]:
    """Starts a run, waits for its end: (the summary at the end, the run_start event)."""
    ws = await c.ws()
    await ws.until(is_synced)
    status, started = await c.post("api/run", body)
    assert status == 200, started
    got = await ws.until(is_ended)
    run_start = next(m["event"] for m in got if is_run_start_event(m))
    await ws.close()
    _, now = await c.get("api/session")
    return now["session"], run_start


async def get_raw(c: Client, path: str, **headers) -> tuple[int, bytes, dict]:
    async with c.http.get(f"{c.gui.base}/{path}", headers=c.gui.headers(**headers), allow_redirects=False) as r:
        return r.status, await r.read(), dict(r.headers)


def test_a_scenario_run_records_its_timeline_and_the_server_serves_it(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        where: list[Path] = []

        async def talk(c: Client) -> None:
            session, run_start = await run_to_end(c, {"file": "simulation.yaml", "scenario": FAIL})
            assert "timeline" not in run_start
            path = Path(session["result"]["scenario"]["timeline"])
            assert path.is_absolute() and path.parent.name.startswith("vehicle-sil-gui-timelines-")
            where.append(path.parent)
            url = session["scenario"]["timeline_url"]
            assert url == api_path(session["id"]) == f"api/timeline/{session['id']}"
            assert session["timeline_url"] == url

            status, body, headers = await get_raw(c, url)
            assert status == 200, body
            assert json.loads(body)["vehicle_sil_timeline"] == 1
            assert headers["Content-Type"].startswith("application/json")
            assert headers["Content-Disposition"] == 'inline; filename="fails.timeline.json"'
            assert headers["Cache-Control"] == "no-store" and headers["Content-Security-Policy"] == CSP

            # The token is needed, as for every api/ request
            for token in (None, "wrong"):
                status, body, headers = await get_raw(c, url, token=token)
                assert status == 401 and json.loads(body)["error"]["code"] == "unauthorized"

            # Another run: a manual run without record has none; an id the server never gave has none
            other, run_start_other = await run_to_end(c, {"file": "simulation.yaml", "stop_at_ms": 1000})
            assert "timeline" not in run_start_other and other["scenario"] is None and "scenario" not in other["result"]
            assert other.get("timeline_url") is None
            for wrong in (other["id"], "999", "x", "-1", "1e3", "１"):
                status, body = await c.get(f"api/timeline/{wrong}")
                assert (status, body["error"]["code"]) == (404, "no-timeline"), (wrong, body)
                assert "the feature 'timeline'" in body["error"]["message"]
            # The first run's file is still there
            status, _, _ = await get_raw(c, url)
            assert status == 200
        run_async(talk, gui)
        assert stop_server(gui.proc) == 0
    assert where and not where[0].exists(), "the server removes its timeline files when it ends"


def test_a_manual_run_with_record_writes_and_serves_a_timeline(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def talk(c: Client) -> None:
            session, run_start = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 1000,
                    "record": ["Engine.engine.speed", "Dashboard.dashboard.speed"],
                },
            )
            assert "timeline" not in run_start
            assert session["scenario"] is None
            assert "scenario" not in session["result"]
            path = Path(session["result"]["timeline"])
            assert path.is_absolute() and path.parent.name.startswith("vehicle-sil-gui-timelines-")
            url = session["timeline_url"]
            assert url == api_path(session["id"])

            status, body, headers = await get_raw(c, url)
            assert status == 200, body
            tl = json.loads(body)
            assert tl["vehicle_sil_timeline"] == 1
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 1000
            assert tl["steps"] == [] and tl["lines"] == []
            assert [v["name"] for v in tl["variables"]] == ["Engine.engine.speed", "Dashboard.dashboard.speed"]
            assert all(v["recorded"] is True and v["written"] is False and v["watched"] is False for v in tl["variables"])
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
        run_async(talk, gui)


def test_a_manual_run_with_record_gets_no_timeline_without_manual_timeline_feature(tmp_path: Path) -> None:
    features = f"{WITHOUT_TIMELINE},timeline,run-stop-at,record-signals"
    with gui_server(tmp_path, env={"REPLAY_FEATURES": features}) as gui:
        async def talk(c: Client) -> None:
            session, _ = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 1000,
                    "record": ["Engine.engine.speed"],
                },
            )
            assert session["scenario"] is None
            assert session.get("timeline_url") is None
            assert "timeline" not in session["result"]
            status, body = await c.get(api_path(session["id"]))
            assert (status, body["error"]["code"]) == (404, "no-timeline")
        run_async(talk, gui)


def test_a_manual_run_with_record_events_writes_and_serves_a_timeline(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def talk(c: Client) -> None:
            session, run_start = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 500,
                    "record_events": True,
                },
            )
            assert "timeline" not in run_start
            assert session["scenario"] is None
            url = session["timeline_url"]
            assert url == api_path(session["id"])

            status, body, headers = await get_raw(c, url)
            assert status == 200, body
            tl = json.loads(body)
            assert tl["vehicle_sil_timeline"] == 1
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 500
            assert tl["variables"] == [] and tl["series"] == []
            assert len(tl["events"]) >= 2
            assert tl["events"][0]["at_ms"] == 0
            assert tl["limits"]["events_dropped"] == []
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
        run_async(talk, gui)


def test_a_manual_run_with_record_events_gets_no_timeline_without_manual_timeline_feature(tmp_path: Path) -> None:
    features = f"{WITHOUT_TIMELINE},timeline,run-stop-at,record-events"
    with gui_server(tmp_path, env={"REPLAY_FEATURES": features}) as gui:
        async def talk(c: Client) -> None:
            session, _ = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 500,
                    "record_events": True,
                },
            )
            assert session["scenario"] is None
            assert session.get("timeline_url") is None
            assert "timeline" not in session["result"]
            status, body = await c.get(api_path(session["id"]))
            assert (status, body["error"]["code"]) == (404, "no-timeline")
        run_async(talk, gui)


def test_a_scenario_run_with_record_events_includes_events_and_omits_when_off(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def talk(c: Client) -> None:
            with_ev, _ = await run_to_end(
                c, {"file": "simulation.yaml", "scenario": PASS, "record_events": True},
            )
            status, body, _ = await get_raw(c, with_ev["timeline_url"])
            assert status == 200
            tl_with = json.loads(body)
            assert isinstance(tl_with["events"], list) and len(tl_with["events"]) >= 2
            assert tl_with["limits"]["events_dropped"] == []

            without_ev, _ = await run_to_end(c, {"file": "simulation.yaml", "scenario": PASS})
            status2, body2, _ = await get_raw(c, without_ev["timeline_url"])
            assert status2 == 200
            tl_without = json.loads(body2)
            assert "events" not in tl_without
            assert "events_dropped" not in tl_without["limits"]
        run_async(talk, gui)


def test_a_manual_run_with_record_can_writes_and_serves_a_timeline(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def talk(c: Client) -> None:
            session, run_start = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 500,
                    "record_can": True,
                },
            )
            assert "timeline" not in run_start
            assert session["scenario"] is None
            url = session["timeline_url"]
            assert url == api_path(session["id"])

            status, body, headers = await get_raw(c, url)
            assert status == 200, body
            tl = json.loads(body)
            assert tl["vehicle_sil_timeline"] == 1
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 500
            assert tl["variables"] == [] and tl["series"] == []
            assert len(tl["can_frames"]) >= 2
            assert tl["can_frames"][0]["at_ms"] == 0
            assert tl["can_frames"][0]["network"] == "J1939_CAN"
            assert tl["limits"]["can_dropped"] == []
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
        run_async(talk, gui)


def test_a_manual_run_with_record_can_gets_no_timeline_without_manual_timeline_feature(tmp_path: Path) -> None:
    features = f"{WITHOUT_TIMELINE},timeline,run-stop-at,record-can"
    with gui_server(tmp_path, env={"REPLAY_FEATURES": features}) as gui:
        async def talk(c: Client) -> None:
            session, _ = await run_to_end(
                c,
                {
                    "file": "simulation.yaml",
                    "stop_at_ms": 500,
                    "record_can": True,
                },
            )
            assert session["scenario"] is None
            assert session.get("timeline_url") is None
            assert "timeline" not in session["result"]
            status, body = await c.get(api_path(session["id"]))
            assert (status, body["error"]["code"]) == (404, "no-timeline")
        run_async(talk, gui)


def test_a_scenario_run_with_record_can_includes_frames_and_omits_when_off(tmp_path: Path) -> None:
    with gui_server(tmp_path) as gui:
        async def talk(c: Client) -> None:
            with_can, _ = await run_to_end(
                c, {"file": "simulation.yaml", "scenario": PASS, "record_can": True},
            )
            status, body, _ = await get_raw(c, with_can["timeline_url"])
            assert status == 200
            tl_with = json.loads(body)
            assert isinstance(tl_with["can_frames"], list) and len(tl_with["can_frames"]) >= 2
            assert tl_with["limits"]["can_dropped"] == []

            # Second run in the same hot server without record_can omits can_frames & can_dropped
            without_can, _ = await run_to_end(c, {"file": "simulation.yaml", "scenario": PASS})
            status2, body2, _ = await get_raw(c, without_can["timeline_url"])
            assert status2 == 200
            tl_without = json.loads(body2)
            assert "can_frames" not in tl_without
            assert "can_dropped" not in tl_without["limits"]
        run_async(talk, gui)


def test_a_launcher_without_the_feature_is_given_no_timeline(tmp_path: Path) -> None:
    with gui_server(tmp_path, env={"REPLAY_FEATURES": WITHOUT_TIMELINE}) as gui:
        async def talk(c: Client) -> None:
            session, run_start = await run_to_end(c, {"file": "simulation.yaml", "scenario": PASS})
            assert "timeline" not in run_start
            assert session["result"]["scenario"]["timeline"] is None
            assert session["scenario"]["status"] == "passed" and session["scenario"]["timeline_url"] is None
            status, body = await c.get(api_path(session["id"]))
            assert (status, body["error"]["code"]) == (404, "no-timeline")
        run_async(talk, gui)


def _built_timeline_page(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "timeline.html").write_text("<!doctype html><vehicle-sil-timeline></vehicle-sil-timeline>\n", encoding="utf-8")
    (directory / "vehicle-sil-timeline.js").write_text("window.VehicleSilTimeline = {};\n", encoding="utf-8")
    (directory / "page.js").write_text("/* page */\n", encoding="utf-8")
    (directory / "timeline.css").write_text(":host {}\n", encoding="utf-8")
    return directory


async def _fetch_page(server: TestServer, path: str, **headers) -> tuple[int, bytes, dict]:
    async with aiohttp.ClientSession() as http:
        url = server.make_url("/").with_path(path, encoded=True)
        async with http.get(url, headers=headers, allow_redirects=False) as r:
            return r.status, await r.read(), dict(r.headers)


def _serving_timeline(page_dir: Path | None, monkeypatch) -> tuple[GuiServer, TestServer]:
    monkeypatch.setattr(timeline_files, "find_page_dir", lambda: page_dir)
    port = free_port()
    server = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=port, token="t"))
    return server, TestServer(server.app(), host="127.0.0.1", port=port)


def test_the_page_is_served_without_a_token_under_the_servers_checks(tmp_path: Path, monkeypatch) -> None:
    page = _built_timeline_page(tmp_path / "gui-timeline")
    _, ts = _serving_timeline(page, monkeypatch)

    async def talk() -> None:
        async with ts:
            for path, media, name in (("/timeline/", "text/html", "timeline.html"),
                                      ("/timeline/timeline.html", "text/html", "timeline.html"),
                                      ("/timeline/vehicle-sil-timeline.js", "text/javascript",
                                       "vehicle-sil-timeline.js"),
                                      ("/timeline/page.js", "text/javascript", "page.js")):
                status, body, headers = await _fetch_page(ts, path)
                assert status == 200, (path, body[:200])
                assert body == (page / name).read_bytes()
                assert headers["Content-Type"].startswith(media)
                assert headers["Content-Security-Policy"] == CSP and headers["X-Content-Type-Options"] == "nosniff"
            status, _, headers = await _fetch_page(ts, "/timeline")
            assert status == 308 and headers["Location"] == "/timeline/"
            # The page's query (the file and the language) goes along
            async with aiohttp.ClientSession() as http:
                async with http.get(ts.make_url("/timeline?src=/api/timeline/inst-3&lang=ja"), allow_redirects=False) as r:
                    assert r.status == 308 and r.headers["Location"] == "/timeline/?src=/api/timeline/inst-3&lang=ja"
            # The sources of the one file, and the files to work on it, are not served
            for path in ("/timeline/eslint.config.js", "/timeline/tests/viewer.test.js", "/timeline/..%2Fweb",
                         "/timeline/x.js", "/timeline/viewer.js", "/timeline/messages.js", "/timeline/bundle.js",
                         "/timeline/timeline.css"):
                status, body, _ = await _fetch_page(ts, path)
                assert status == 404, (path, body[:200])
            status, body, _ = await _fetch_page(ts, "/timeline/", Host="localhost:1")
            assert status == 403 and json.loads(body)["error"]["code"] == "forbidden-host"

    asyncio.run(talk())


def test_missing_timeline_build_returns_hint_without_leaking_paths_and_picks_up_lazily(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    packaged, built_dir = timeline_files.candidates()
    assert packaged.name == "timeline"
    assert built_dir == REPOSITORY / "build" / "gui-timeline"

    _, ts = _serving_timeline(None, monkeypatch)

    async def talk() -> None:
        async with ts:
            # Unknown names under /timeline/ return 404 without logging the missing-build warning.
            status, _, _ = await _fetch_page(ts, "/timeline/unknown.js")
            assert status == 404 and caplog.records == []

            for path in ("/timeline/", "/timeline/vehicle-sil-timeline.js"):
                status, body, _ = await _fetch_page(ts, path)
                err = json.loads(body)["error"]
                assert status == 404 and err["code"] == "not-found"
                assert timeline_files.BUILD_COMMAND in err["message"] and "gui/web" in err["message"]
                assert "tools archive" in err["message"]
                for candidate in timeline_files.candidates():
                    assert str(candidate) not in err["message"], err
                    assert str(candidate) in timeline_files.missing_message(where=True)
            assert [r.getMessage() for r in caplog.records] == [timeline_files.missing_message(where=True)]

            # Once built after the server started, requests pick it up lazily.
            page = _built_timeline_page(tmp_path / "gui-timeline")
            monkeypatch.setattr(timeline_files, "find_page_dir", lambda: page)
            status, body, _ = await _fetch_page(ts, "/timeline/vehicle-sil-timeline.js")
            assert status == 200 and body == (page / "vehicle-sil-timeline.js").read_bytes()

    asyncio.run(talk())


# ---------------------------------------------------------------- without a server


def test_serve_run_command_names_the_timeline_file(tmp_path: Path) -> None:
    file, request = tmp_path / "t.timeline.json", tmp_path / "r.json"
    with_tl = json.loads(serve_run_command(request, timeline=file, command_id=1))
    assert with_tl == {"command": "run", "request": str(request), "timeline": str(file), "id": 1}
    without_tl = json.loads(serve_run_command(request, command_id=1))
    assert "timeline" not in without_tl


def test_a_file_is_kept_only_when_the_result_says_it_was_written_whole() -> None:
    assert written_whole({"result": "failed", "findings": [{"code": "scenario-failed"}]}) is True
    assert written_whole({"result": "passed"}) is True
    assert written_whole({"findings": [{"code": "scenario-failed"}, {"code": "timeline-write"}]}) is False
    assert written_whole(None) is False  # no result: the launcher ended before it wrote the file


def test_the_files_of_the_last_runs_are_kept_and_the_rest_removed(tmp_path: Path) -> None:
    timelines = Timelines()
    try:
        files = []
        for idx in range(1, KEPT + 3):
            run_id = f"inst-{idx}"
            path = timelines.new_file()
            assert path.parent == timelines.directory and not path.exists()
            files.append(path)
            if idx == 2:  # the launcher wrote nothing (it ended before the run)
                assert timelines.finish(run_id, path, True, FAIL) is False
                continue
            path.write_text('{"vehicle_sil_timeline": 1}\n')
            if idx == 3:  # a file written only in part (the result reports timeline-write)
                assert timelines.finish(run_id, path, False, FAIL) is False
                assert not path.exists()
                continue
            assert timelines.finish(run_id, path, True, "scenarios/a b.yaml" if idx == 4 else
                                    "scenarios/ü.yaml") is True
        assert KEPT == 4  # the number in docs/gui.md and gui/protocol/README.md
        kept = sorted(timelines.ready)
        assert kept == ["inst-1", "inst-4", "inst-5", "inst-6"]
        assert sorted(p.name for p in timelines.directory.iterdir()) == sorted(
            timelines.ready[i][0].name for i in kept)
        assert (timelines.file_of("inst-4")[1], timelines.file_of("inst-5")[1]) == (
            "a_b.timeline.json", "_.timeline.json"
        )
        # one more: the oldest goes
        path = timelines.new_file()
        path.write_text("{}")
        timelines.finish("inst-7", path, True, PASS)
        assert timelines.file_of("inst-1") is None and not files[0].exists() and timelines.file_of("inst-7")[1] == \
            "throttle.timeline.json"
        directory = timelines.directory
    finally:
        timelines.remove_all()
    assert not directory.exists() and timelines.ready == {}


def test_keep_runs_evicts_passing_runs_before_failed_runs() -> None:
    timelines = Timelines(kept=3)
    try:
        def add(run_id: str, *, failed: bool = False) -> Path:
            p = timelines.new_file()
            p.write_text('{"vehicle_sil_timeline": 1}\n', encoding="utf-8")
            assert timelines.finish(run_id, p, True, f"{run_id}.yaml", failed=failed) is True
            return p

        p_fail1 = add("fail-1", failed=True)
        add("pass-1")
        add("pass-2")
        # Adding pass-3 evicts pass-1 (oldest passing), keeping fail-1.
        add("pass-3")
        assert list(timelines.ready) == ["fail-1", "pass-2", "pass-3"]
        assert p_fail1.is_file()

        # Adding pass-4 evicts pass-2, keeping fail-1.
        add("pass-4")
        assert list(timelines.ready) == ["fail-1", "pass-3", "pass-4"]
        assert p_fail1.is_file()

        # When failed runs fill the cap and another failed run finishes, oldest failed is evicted.
        add("fail-2", failed=True)
        add("fail-3", failed=True)
        assert list(timelines.ready) == ["fail-1", "fail-2", "fail-3"]
        add("fail-4", failed=True)
        assert list(timelines.ready) == ["fail-2", "fail-3", "fail-4"]
        assert not p_fail1.exists()

        # Even if all kept slots are failed, a newly finished passing run is kept (oldest failed evicted).
        add("pass-new")
        assert list(timelines.ready) == ["fail-3", "fail-4", "pass-new"]
    finally:
        timelines.remove_all()

    with pytest.raises(ValueError, match="1 or more"):
        Timelines(kept=0)


@pytest.mark.parametrize("name", ["timeline.html", "vehicle-sil-timeline.js", "page.js"])
def test_the_page_dir_is_found_only_with_all_its_files(tmp_path: Path, monkeypatch, name: str) -> None:
    import vehicle_sil_gui.timelines as module
    fake = tmp_path / "vehicle_sil_gui"
    (fake / "timeline").mkdir(parents=True)
    for other in ("timeline.html", "vehicle-sil-timeline.js", "page.js"):
        if other != name:
            (fake / "timeline" / other).write_text("x")
    monkeypatch.setattr(module, "__file__", str(fake / "timelines.py"))
    assert find_page_dir() is None  # neither the packaged one (one file missing) nor a repository above tmp_path
    (fake / "timeline" / name).write_text("x")
    assert find_page_dir() == fake / "timeline"
