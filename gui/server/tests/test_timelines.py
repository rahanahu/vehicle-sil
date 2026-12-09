"""The timeline of a recorded run started from the GUI: the timeline field in serve's run command,
the file served under api/timeline/<run_id> with the token, how many files are kept,
and the page (gui/timeline) served under timeline/ without a token."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import aiohttp
import pytest
from aiohttp.test_utils import TestServer
from conftest import CONFIGS, REPLAY, REPOSITORY, BoundTestServer, Client, gui_server, is_ended, is_synced, run_async, stop_server

from vehicle_sil_gui import timelines as timeline_files
from vehicle_sil_gui.launcher import Launcher, serve_run_command
from vehicle_sil_gui.server import CSP, GuiServer, Options
from vehicle_sil_gui.timelines import KEPT, Timelines, api_path, find_page_dir, written_whole

PASS, FAIL = "scenarios/throttle.yaml", "scenarios/fails.yaml"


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
            assert "timeline" not in session["result"]["scenario"]
            path = Path(session["result"]["timeline"])
            assert path.is_absolute() and path.parent.name.startswith("vehicle-sil-gui-timelines-")
            where.append(path.parent)
            assert "timeline_url" not in session["scenario"]
            url = session["timeline_url"]
            assert url == api_path(session["id"]) == f"api/timeline/{session['id']}"

            status, body, headers = await get_raw(c, url)
            assert status == 200, body
            assert json.loads(body)["vehicle_sil_timeline"] == 3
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
                assert "records one" in body["error"]["message"]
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
            assert tl["vehicle_sil_timeline"] == 3
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 1000
            assert tl["steps"] == [] and tl["lines"] == []
            assert [v["name"] for v in tl["variables"]] == ["Engine.engine.speed", "Dashboard.dashboard.speed"]
            assert all(v["recorded"] is True and v["written"] is False and v["watched"] is False for v in tl["variables"])
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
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
            assert tl["vehicle_sil_timeline"] == 3
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 500
            assert tl["variables"] == [] and tl["series"] == []
            assert len(tl["events"]) >= 2
            assert tl["events"][0]["at_ms"] == 0
            assert tl["limits"]["events_dropped"] == []
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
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
            assert tl["vehicle_sil_timeline"] == 3
            assert tl["scenario"] is None
            assert tl["recorded_to_ms"] == 500
            assert tl["variables"] == [] and tl["series"] == []
            assert len(tl["can_frames"]) >= 2
            assert tl["can_frames"][0]["at_ms"] == 0
            assert tl["can_frames"][0]["network"] == "J1939_CAN"
            assert tl["limits"]["can_dropped"] == []
            assert headers["Content-Disposition"] == 'inline; filename="simulation.timeline.json"'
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
    server = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=0, token="t"))
    return server, BoundTestServer(server)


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
            path.write_text('{"vehicle_sil_timeline": 2}\n')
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
            p.write_text('{"vehicle_sil_timeline": 2}\n', encoding="utf-8")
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


def _write_minimal_canlog(path: Path, frames: list[tuple[int, int, int, int, bytes]]) -> None:
    """Write a minimal valid v1 .canlog file with one uncompressed chunk.

    Each frame is ``(at_ns, net_idx, can_id, flags_dlc, data)``.
    """
    import struct
    import zlib
    from vehicle_sil_control.can_log import CAN_LOG_FORMAT_VERSION

    CAN_LOG_MAGIC = b"VSLCAN01"
    CAN_LOG_FOOTER_MAGIC = b"VSLEND01"
    CAN_LOG_CHUNK_MAGIC = b"CHNK"
    FILE_HEADER_SIZE = 64
    FILE_FLAG_LITTLE_ENDIAN = 1 << 0
    FOOTER_FLAG_CLEAN_CLOSE = 1 << 0
    CODEC_NONE = 0
    CHUNK_FLAG_HAS_STD = 1 << 0
    CHUNK_FLAG_HAS_EXT = 1 << 1
    CHUNK_FLAG_HAS_RTR = 1 << 2
    CHUNK_FLAG_HAS_FD = 1 << 3
    FRAME_FLAG_EXTENDED = 1 << 4
    FRAME_FLAG_RTR = 1 << 5
    FRAME_FLAG_FD = 1 << 6

    def _splitmix64(x: int) -> int:
        x = (x + 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & 0xFFFFFFFFFFFFFFFF
        return (x ^ (x >> 31)) & 0xFFFFFFFFFFFFFFFF

    def id_bloom_bits(can_id: int, extended: bool) -> tuple[int, int, int]:
        h = _splitmix64(((1 << 32) if extended else 0) | (can_id & 0x1FFFFFFF))
        return (h & 511, (h >> 9) & 511, (h >> 18) & 511)

    def pgn_bloom_bits(pgn: int) -> tuple[int, int, int]:
        h = _splitmix64(pgn & 0x3FFFF)
        return (h & 255, (h >> 8) & 255, (h >> 16) & 255)

    net_raw = b"CAN_A"
    net_table = bytearray(struct.pack("<H", len(net_raw)) + net_raw)
    if len(net_table) & 7:
        net_table.extend(b"\x00" * (8 - (len(net_table) & 7)))
    chunks_offset = FILE_HEADER_SIZE + len(net_table)

    out = bytearray(struct.pack(
        "<8sHHIQIIQQ16s",
        CAN_LOG_MAGIC, CAN_LOG_FORMAT_VERSION, FILE_HEADER_SIZE, FILE_FLAG_LITTLE_ENDIAN,
        64 * 1024 * 1024, 65536, 1, FILE_HEADER_SIZE, chunks_offset, b"\x00" * 16,
    ))
    out.extend(net_table)

    payload = bytearray()
    chunk_flags = 0
    id_bloom = [0] * 8
    pgn_bloom = [0] * 4
    sa_bitmap = [0] * 4
    min_ns = frames[0][0]
    max_ns = frames[0][0]
    for at_ns, net_idx, can_id, flags_dlc, data in frames:
        extended = bool(flags_dlc & FRAME_FLAG_EXTENDED)
        chunk_flags |= CHUNK_FLAG_HAS_EXT if extended else CHUNK_FLAG_HAS_STD
        if flags_dlc & FRAME_FLAG_RTR:
            chunk_flags |= CHUNK_FLAG_HAS_RTR
        if flags_dlc & FRAME_FLAG_FD:
            chunk_flags |= CHUNK_FLAG_HAS_FD
        min_ns = min(min_ns, at_ns)
        max_ns = max(max_ns, at_ns)
        for b in id_bloom_bits(can_id, extended):
            id_bloom[b >> 6] |= 1 << (b & 63)
        if extended:
            pf = (can_id >> 16) & 0xFF
            ps = (can_id >> 8) & 0xFF
            pgn = (((can_id >> 24) & 0x3) << 16) | (pf << 8) | (0 if pf < 240 else ps)
            for b in pgn_bloom_bits(pgn):
                pgn_bloom[b >> 6] |= 1 << (b & 63)
            sa = can_id & 0xFF
            sa_bitmap[sa >> 6] |= 1 << (sa & 63)
        payload.extend(struct.pack("<qIHBB", at_ns, can_id, net_idx, flags_dlc, len(data)))
        payload.extend(data)

    crc = zlib.crc32(payload) & 0xFFFFFFFF
    file_offset = len(out)
    hdr = struct.pack(
        "<4sBBHQIIIIqqQQ8Q4Q4Q",
        CAN_LOG_CHUNK_MAGIC, CODEC_NONE, chunk_flags, 0,
        1, len(frames), len(payload), len(payload), crc,
        min_ns, max_ns, 1, file_offset,
        *id_bloom, *pgn_bloom, *sa_bitmap,
    )
    out.extend(hdr)
    out.extend(payload)
    if len(out) & 7:
        out.extend(b"\x00" * (8 - (len(out) & 7)))

    index_offset = len(out)
    out.extend(hdr)
    drop_table_offset = len(out)
    out.extend(struct.pack("<QQQqq", len(frames), 0, 0, -1, -1))
    out.extend(struct.pack(
        "<QQIIQQQQ8s",
        index_offset, drop_table_offset, 1, FOOTER_FLAG_CLEAN_CLOSE,
        len(frames), len(frames), 1, len(frames), CAN_LOG_FOOTER_MAGIC,
    ))
    path.write_bytes(bytes(out))


def _can_log_contract_for(path: Path, frames: list[tuple[int, int, int, int, bytes]]) -> dict:
    import hashlib

    raw = path.read_bytes()
    min_ns = min(f[0] for f in frames)
    max_ns = max(f[0] for f in frames)
    return {
        "format": 1,
        "max_bytes": 67_108_864,
        "total_frames": len(frames),
        "retained_frames": len(frames),
        "dropped_frames": 0,
        "untimed_dropped": 0,
        "oldest_seq": 1,
        "latest_seq": len(frames),
        "oldest_ms": min_ns / 1_000_000.0,
        "latest_ms": max_ns / 1_000_000.0,
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _write_timeline_with_canlog(tl_path: Path, frames: list[tuple[int, int, int, int, bytes]]) -> Path:
    from vehicle_sil_gui.timelines import can_log_path_for

    c_path = can_log_path_for(tl_path)
    _write_minimal_canlog(c_path, frames)
    doc = {"vehicle_sil_timeline": 2, "can_log": _can_log_contract_for(c_path, frames)}
    tl_path.write_text(json.dumps(doc) + "\n", encoding="utf-8")
    return c_path


def test_can_log_sidecar_lifecycle_caching_and_eviction() -> None:
    from vehicle_sil_control.can_log import can_log_path_for as canonical_can_log_path_for
    from vehicle_sil_gui.timelines import can_log_path_for, remove_timeline_with_sidecar

    for sample_path in (
        "a.timeline.json",
        "dir/B.JSON",
        "dir/no_ext",
        Path("/tmp/run.timeline.json"),
    ):
        assert can_log_path_for(sample_path) == canonical_can_log_path_for(sample_path)

    timelines = Timelines(kept=2)
    try:
        p1 = timelines.new_file()
        c1 = _write_timeline_with_canlog(p1, [(1_000_000, 0, 0x123, 2, b"\xAA\xBB")])
        assert c1 == p1.with_suffix(".canlog")
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        assert timelines.can_log_path("run-1") == c1

        # Query through cached reader
        summary = timelines.query_can_log("run-1", "summary")
        assert summary is not None and summary["retention"]["total_frames"] == 1
        assert "run-1" in timelines._can_readers

        # Failed finish cleans up both .timeline.json and .canlog
        p_bad = timelines.new_file()
        c_bad = can_log_path_for(p_bad)
        p_bad.write_text("{", encoding="utf-8")
        _write_minimal_canlog(c_bad, [(1_000_000, 0, 0x100, 1, b"\x01")])
        assert timelines.finish("run-bad", p_bad, False, "bad.yaml") is False
        assert not p_bad.exists() and not c_bad.exists()

        # Pre-start orphan helper removes both
        p_orphan = timelines.new_file()
        c_orphan = can_log_path_for(p_orphan)
        p_orphan.write_text("{}", encoding="utf-8")
        c_orphan.write_bytes(b"stub")
        remove_timeline_with_sidecar(p_orphan)
        assert not p_orphan.exists() and not c_orphan.exists()

        # Evicting run-1 closes its cached reader and removes both files
        for rid in ("run-2", "run-3"):
            p = timelines.new_file()
            _write_timeline_with_canlog(p, [(2_000_000, 0, 0x200, 1, b"\xCC")])
            assert timelines.finish(rid, p, True, f"{rid}.yaml") is True

        assert timelines.can_log_path("run-1") is None
        assert "run-1" not in timelines._can_readers
        assert not p1.exists() and not c1.exists()
        assert timelines.can_log_path("run-2") is not None
    finally:
        timelines.remove_all()
    assert timelines._can_readers == {}


def test_timelines_query_can_log_releases_global_lock_during_disk_io(monkeypatch) -> None:
    """Narrowed Timelines._lock must not block metadata lookups or other runs during slow .canlog I/O."""
    import threading

    from vehicle_sil_control.can_log import CanLogReader

    timelines = Timelines(kept=4)
    try:
        for rid, can_id in (("run-1", 0x101), ("run-2", 0x202)):
            p = timelines.new_file()
            _write_timeline_with_canlog(p, [(1_000_000, 0, can_id, 2, b"\xAA\xBB")])
            assert timelines.finish(rid, p, True, f"{rid}.yaml") is True

        # Prime run-1 reader, then pause inside run-1's buckets() to simulate a long disk scan.
        assert timelines.query_can_log("run-1", "summary") is not None
        entered = threading.Event()
        release = threading.Event()
        orig_buckets = CanLogReader.buckets

        def slow_buckets(self, *args, **kwargs):
            if self.path == timelines.can_log_path("run-1"):
                entered.set()
                assert release.wait(timeout=5.0), "timed out waiting for non-blocking checks"
            return orig_buckets(self, *args, **kwargs)

        monkeypatch.setattr(CanLogReader, "buckets", slow_buckets)

        result_holder: list[dict | None] = []
        err_holder: list[BaseException] = []

        def worker() -> None:
            try:
                result_holder.append(timelines.query_can_log("run-1", "buckets", bucket_count=4))
            except BaseException as exc:  # pragma: no cover
                err_holder.append(exc)

        t = threading.Thread(target=worker)
        t.start()
        assert entered.wait(timeout=5.0), "slow buckets did not start"

        try:
            # While run-1 is inside disk I/O, Timelines._lock MUST be free for metadata and other runs.
            assert timelines.file_of("run-2") is not None
            assert timelines.can_log_path("run-2") is not None
            _ = timelines.new_file()
            r2 = timelines.query_can_log("run-2", "query", limit=10)
            assert r2 is not None and [it["id"] for it in r2["items"]] == [0x202]
            r2_b = timelines.query_can_log("run-2", "buckets", bucket_count=4)
            assert r2_b is not None and sum(b["count"] for b in r2_b["buckets"]) == 1
        finally:
            release.set()
            t.join(timeout=5.0)

        assert not err_holder, err_holder
        assert len(result_holder) == 1 and result_holder[0] is not None
        assert sum(b["count"] for b in result_holder[0]["buckets"]) == 1

        # Concurrent eviction while a reader is busy waits cleanly on the per-reader lock before closing.
        evict_entered = threading.Event()
        evict_release = threading.Event()

        def slow_buckets_for_evict(self, *args, **kwargs):
            if self.path == timelines.can_log_path("run-1"):
                evict_entered.set()
                assert evict_release.wait(timeout=5.0)
            return orig_buckets(self, *args, **kwargs)

        monkeypatch.setattr(CanLogReader, "buckets", slow_buckets_for_evict)
        evict_res: list[dict | None] = []
        t2 = threading.Thread(target=lambda: evict_res.append(timelines.query_can_log("run-1", "buckets", bucket_count=2)))
        t2.start()
        assert evict_entered.wait(timeout=5.0)
        # Trigger removal in background thread while t2 holds entry.lock, then release t2.
        t_rm = threading.Thread(target=timelines.remove_all)
        t_rm.start()
        evict_release.set()
        t2.join(timeout=5.0)
        t_rm.join(timeout=5.0)
        assert len(evict_res) == 1 and evict_res[0] is not None
    finally:
        timelines.remove_all()


def test_timelines_query_can_log_handles_concurrent_eviction_before_open(monkeypatch) -> None:
    """Evicting and unlinking a run between _lock release and CanLogReader(path) must return None, not 500."""
    from vehicle_sil_control.can_log import CanLogReader

    timelines = Timelines(kept=1)
    try:
        p1 = timelines.new_file()
        c1 = _write_timeline_with_canlog(p1, [(1_000_000, 0, 0x101, 2, b"\xAA\xBB")])
        assert timelines.finish("run-1", p1, True, "run-1.yaml") is True

        orig_init = CanLogReader.__init__
        fired = False

        def evict_then_init(self, path, *args, **kwargs):
            nonlocal fired
            if not fired and path == c1:
                fired = True
                # Simulate another run finishing & evicting run-1 (unlinking c1) right before open().
                p2 = timelines.new_file()
                _write_timeline_with_canlog(p2, [(2_000_000, 0, 0x202, 2, b"\xCC\xDD")])
                assert timelines.finish("run-2", p2, True, "run-2.yaml") is True
                assert not c1.exists()
            return orig_init(self, path, *args, **kwargs)

        monkeypatch.setattr(CanLogReader, "__init__", evict_then_init)
        assert timelines.query_can_log("run-1", "summary") is None
        assert fired is True
        # run-2 remains cleanly queryable (including latest).
        s2 = timelines.query_can_log("run-2", "summary")
        assert s2 is not None and s2["retention"]["total_frames"] == 1
        l2 = timelines.query_can_log("run-2", "latest")
        assert l2 is not None and [e["latest"]["id"] for e in l2["entries"]] == [0x202]
    finally:
        timelines.remove_all()


def test_query_inline_timeline_delegates_to_timeline_can_methods(tmp_path: Path) -> None:
    from vehicle_sil_gui.run_manager import RunManager

    tl_path = tmp_path / "inline.timeline.json"
    tl_path.write_text(
        json.dumps(
            {
                "vehicle_sil_timeline": 2,
                "vehicle_sil": "0.1.0",
                "file": "sim.yaml",
                "variant": None,
                "params": [],
                "time_step_ms": 5,
                "scenario": None,
                "recorded_to_ms": 100,
                "variables": [],
                "steps": [],
                "series": [],
                "lines": [],
                "findings": [],
                "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": [], "can_dropped": []},
                "can_frames": [
                    {"at_ms": 10.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 2, "data": "0102"},
                    {"at_ms": 20.0, "network": "CAN1", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "11" * 8},
                ],
            }
        ),
        encoding="utf-8",
    )
    summary = RunManager._query_inline_timeline(tl_path, "summary", {})
    assert summary["retention"]["total_frames"] == 2
    frames = RunManager._query_inline_timeline(tl_path, "query", {"pgns": [0xF004], "limit": 10})
    assert [it["id"] for it in frames["items"]] == [0x0CF00400]
    buckets = RunManager._query_inline_timeline(tl_path, "buckets", {"bucket_count": 4, "networks": ["CAN0"]})
    assert sum(b["count"] for b in buckets["buckets"]) == 1
    latest = RunManager._query_inline_timeline(tl_path, "latest", {})
    assert [e["latest"]["id"] for e in latest["entries"]] == [0x100, 0x0CF00400]


def test_timelines_caches_completed_can_log_latest_safely_and_invalidates_on_change(monkeypatch) -> None:
    import os

    from vehicle_sil_control.can_log import CanLogError, CanLogReader
    from vehicle_sil_gui.can_trace import CanTraceStore
    from vehicle_sil_gui.timelines import _MAX_LATEST_CACHE_KEYS

    FRAME_FLAG_EXTENDED = 1 << 4

    timelines = Timelines(kept=2)
    try:
        p1 = timelines.new_file()
        v1_frames = [
            (1_000_000, 0, 0x100, 2, b"\x01\x02"),
            (2_000_000, 0, 0x100, 2, b"\x01\x03"),
            (3_000_000, 0, 0x18FF1000, FRAME_FLAG_EXTENDED | 2, b"\xAA\xBB"),
            (4_000_000, 0, 0x200, 1, b"\x05"),
        ]
        c1 = _write_timeline_with_canlog(p1, v1_frames)
        assert timelines.finish("run-1", p1, True, "a.yaml") is True

        calls: list[int] = []
        orig_latest = CanLogReader.latest

        def counting_latest(self, *, max_keys: int = 4096):
            calls.append(max_keys)
            return orig_latest(self, max_keys=max_keys)

        monkeypatch.setattr(CanLogReader, "latest", counting_latest)

        # 1. Cache miss followed by cache hit (default and explicit max_keys=4096 share the key).
        res1 = timelines.query_can_log("run-1", "latest")
        assert res1 is not None
        assert calls == [4096]
        assert [e["latest"]["id"] for e in res1["entries"]] == [0x100, 0x18FF1000, 0x200]

        # Mutate every nested container in caller's response to prove returned copies are isolated.
        res1["retention"]["total_frames"] = 999_999
        res1["entries"][1]["latest"]["data"] = "CORRUPT"
        res1["entries"][1]["latest"]["j1939"]["pgn"] = 0
        res1["entries"].clear()

        res2 = timelines.query_can_log("run-1", "latest", max_keys=4096)
        assert res2 is not None
        assert calls == [4096], "second call with same max_keys must hit cache without rescanning"
        assert res2["retention"]["total_frames"] == 4
        assert [e["latest"]["id"] for e in res2["entries"]] == [0x100, 0x18FF1000, 0x200]
        assert res2["entries"][1]["latest"]["data"] == "AABB"
        assert res2["entries"][1]["latest"]["j1939"]["pgn"] == 0xFF10

        # 2. Distinct max_keys values cache independently and respect the per-entry bound.
        res_k1 = timelines.query_can_log("run-1", "latest", max_keys=1)
        assert res_k1 is not None and len(res_k1["entries"]) == 1 and res_k1["overflow"] == 2
        assert calls == [4096, 1]
        res_k1_hit = timelines.query_can_log("run-1", "latest", max_keys=1)
        assert res_k1_hit == res_k1 and calls == [4096, 1]

        for mk in range(2, _MAX_LATEST_CACHE_KEYS + 3):
            res_mk = timelines.query_can_log("run-1", "latest", max_keys=mk)
            assert res_mk is not None
        entry = timelines._can_readers["run-1"]
        assert len(entry._latest_cache) == _MAX_LATEST_CACHE_KEYS

        # 3. Open fd / path stat change invalidates and re-verifies cleanly:
        #    (a) mtime bump via os.utime forces reopen & rescan (content still matches contract)
        prev_calls = len(calls)
        st = os.stat(c1)
        os.utime(c1, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
        res_after_utime = timelines.query_can_log("run-1", "latest")
        assert res_after_utime is not None
        assert len(calls) == prev_calls + 1, "mtime change must invalidate cache and reopen"
        assert entry.closed is True, "stale reader entry must be closed when reopened"
        entry = timelines._can_readers["run-1"]

        #    (b) atomic os.replace() with DIFFERENT content without updating timeline.json fails ownership check;
        #        re-finishing with matching timeline.json reloads fresh entries cleanly.
        v2_frames = [
            (10_000_000, 0, 0x777, 2, b"\xCA\xFE"),
            (20_000_000, 0, 0x778, 1, b"\x42"),
        ]
        c1_tmp = c1.with_name(c1.name + ".tmp")
        _write_minimal_canlog(c1_tmp, v2_frames)
        os.replace(c1_tmp, c1)
        with pytest.raises(CanLogError, match="mismatched CAN log sidecar"):
            timelines.query_can_log("run-1", "latest")
        assert entry.closed is True
        p1.write_text(
            json.dumps({"vehicle_sil_timeline": 2, "can_log": _can_log_contract_for(c1, v2_frames)}) + "\n",
            encoding="utf-8",
        )
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        res_after_replace = timelines.query_can_log("run-1", "latest")
        assert res_after_replace is not None
        assert [e["latest"]["id"] for e in res_after_replace["entries"]] == [0x777, 0x778]

        #    (c) in-place overwrite & truncation of >16 KiB .canlog (same inode, beyond BufferedReader)
        large_v1 = [(i * 1_000_000, 0, 0x100, 8, bytes([1, i & 0xFF, 0, 0, 0, 0, 0, 0])) for i in range(1, 1001)]
        _write_timeline_with_canlog(p1, large_v1)
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        ino_before = os.stat(c1).st_ino
        res_large_v1 = timelines.query_can_log("run-1", "latest")
        assert res_large_v1 is not None
        assert res_large_v1["retention"]["total_frames"] == 1000
        assert [e["latest"]["id"] for e in res_large_v1["entries"]] == [0x100]

        large_v2 = [(i * 1_000_000, 0, 0x100, 8, bytes([2, i & 0xFF, 0, 0, 0, 0, 0, 0])) for i in range(1, 1001)]
        large_v2.extend(
            (i * 1_000_000, 0, 0x200, 8, bytes([3, i & 0xFF, 0, 0, 0, 0, 0, 0])) for i in range(1001, 1201)
        )
        _write_minimal_canlog(c1, large_v2)
        assert os.stat(c1).st_ino == ino_before, "Path.write_bytes overwrites in-place on the same inode"
        # Mismatched in-place overwrite is rejected immediately rather than serving stale buffered data.
        with pytest.raises(CanLogError, match="mismatched CAN log sidecar"):
            timelines.query_can_log("run-1", "latest")
        # Updating timeline.json contract + finish reloads the new large file cleanly.
        p1.write_text(
            json.dumps({"vehicle_sil_timeline": 2, "can_log": _can_log_contract_for(c1, large_v2)}) + "\n",
            encoding="utf-8",
        )
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        res_large_v2 = timelines.query_can_log("run-1", "latest")
        assert res_large_v2 is not None
        assert res_large_v2["retention"]["total_frames"] == 1200
        assert [e["latest"]["id"] for e in res_large_v2["entries"]] == [0x100, 0x200]
        assert res_large_v2["entries"][0]["latest"]["data"].startswith("02")

        # In-place truncation must raise CanLogError rather than serving stale buffered/cached frames.
        c1.write_bytes(b"short")
        with pytest.raises(CanLogError, match="incomplete or corrupted CAN log sidecar"):
            timelines.query_can_log("run-1", "latest")

        # Restore a valid log for invalid max_keys passthrough & eviction checks.
        _write_timeline_with_canlog(p1, [(1_000_000, 0, 0x100, 2, b"\x01\x02")])
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        assert timelines.query_can_log("run-1", "latest") is not None
        entry = timelines._can_readers["run-1"]

        #    (d) invalid max_keys (0, bool) bypass cache and raise CanLogError
        for bad_max_keys in (0, -1, True, False):
            with pytest.raises(CanLogError):
                timelines.query_can_log("run-1", "latest", max_keys=bad_max_keys)

        # 4. Eviction / close clears the reader entry's latest cache.
        for rid in ("run-2", "run-3"):
            p = timelines.new_file()
            _write_timeline_with_canlog(p, [(1_000_000, 0, 0x300, 1, b"\x01")])
            assert timelines.finish(rid, p, True, f"{rid}.yaml") is True
        assert entry.closed is True
        assert entry._latest_cache == {}

        # 5. Live CanTraceStore.latest() is never cached: new frames reflect immediately.
        store = CanTraceStore(record_can=True)
        store.on_status("recording", ["CAN_A"])
        store.add_batch(["CAN_A"], [[1.0, 0, 0x100, 0, 1, "01"]])
        live1 = store.latest()
        assert len(live1["entries"]) == 1 and live1["entries"][0]["latest"]["data"] == "01"
        store.add_batch(["CAN_A"], [[2.0, 0, 0x100, 0, 1, "02"]])
        live2 = store.latest()
        assert len(live2["entries"]) == 1
        assert live2["entries"][0]["latest"]["data"] == "02"
        assert live2["entries"][0]["count"] == 2
    finally:
        timelines.remove_all()


def test_timelines_uses_only_public_can_log_reader_boundary_across_replace_overwrite_and_truncate(
    monkeypatch,
) -> None:
    """Timelines must never touch private CanLogReader._fp or CanLogReader._file_id attributes."""
    import ast
    import inspect
    import os

    import vehicle_sil_control.can_log as can_log_mod
    from vehicle_sil_control.can_log import CanLogError, CanLogReader
    from vehicle_sil_gui import timelines as timelines_mod

    tree = ast.parse(inspect.getsource(timelines_mod))
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            assert node.attr not in ("_fp", "_file_id")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            assert node.value not in ("_fp", "_file_id")

    class PublicOnlyReaderProxy:
        """Wraps CanLogReader and fails immediately if any private attribute is ever accessed."""

        def __init__(self, path: Path) -> None:
            object.__setattr__(self, "_inner", CanLogReader(path))

        def __getattr__(self, name: str):
            if name.startswith("_"):
                raise AssertionError(f"Timelines accessed private CanLogReader attribute {name!r}")
            return getattr(object.__getattribute__(self, "_inner"), name)

    monkeypatch.setattr(can_log_mod, "CanLogReader", PublicOnlyReaderProxy)

    timelines = Timelines(kept=2)
    try:
        p1 = timelines.new_file()
        # Small (<1 KiB) initial .canlog file
        c1 = _write_timeline_with_canlog(p1, [(1_000_000, 0, 0x111, 2, b"\x01\x02")])
        assert timelines.finish("run-1", p1, True, "a.yaml") is True

        q1 = timelines.query_can_log("run-1", "query")
        assert q1 is not None and [it["id"] for it in q1["items"]] == [0x111]
        l1 = timelines.query_can_log("run-1", "latest")
        assert l1 is not None and [e["latest"]["data"] for e in l1["entries"]] == ["0102"]

        # 1. Atomic same-name replacement (os.replace) with matching content reloads cleanly via public API;
        #    replacement with mismatched content is detected & rejected via public API.
        c1_tmp = c1.with_name(c1.name + ".tmp")
        _write_minimal_canlog(c1_tmp, [(1_000_000, 0, 0x111, 2, b"\x01\x02")])
        os.replace(c1_tmp, c1)
        q1_re = timelines.query_can_log("run-1", "query")
        assert q1_re is not None and [it["id"] for it in q1_re["items"]] == [0x111]

        v2_frames = [(2_000_000, 0, 0x222, 2, b"\xAA\xBB")]
        _write_minimal_canlog(c1_tmp, v2_frames)
        os.replace(c1_tmp, c1)
        with pytest.raises(CanLogError, match="mismatched CAN log sidecar"):
            timelines.query_can_log("run-1", "query")
        p1.write_text(
            json.dumps({"vehicle_sil_timeline": 2, "can_log": _can_log_contract_for(c1, v2_frames)}) + "\n",
            encoding="utf-8",
        )
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        q2 = timelines.query_can_log("run-1", "query")
        assert q2 is not None and [it["id"] for it in q2["items"]] == [0x222]
        l2 = timelines.query_can_log("run-1", "latest")
        assert l2 is not None and [e["latest"]["data"] for e in l2["entries"]] == ["AABB"]

        # 2. Small-file (<1 KiB) in-place overwrite on the same inode is detected via public identity API.
        ino_before = os.stat(c1).st_ino
        v3_frames = [
            (2_000_000, 0, 0x222, 2, b"\xCC\xDD"),
            (3_000_000, 0, 0x333, 1, b"\xEE"),
        ]
        _write_minimal_canlog(c1, v3_frames)
        assert os.stat(c1).st_ino == ino_before
        with pytest.raises(CanLogError, match="mismatched CAN log sidecar"):
            timelines.query_can_log("run-1", "query")
        p1.write_text(
            json.dumps({"vehicle_sil_timeline": 2, "can_log": _can_log_contract_for(c1, v3_frames)}) + "\n",
            encoding="utf-8",
        )
        assert timelines.finish("run-1", p1, True, "a.yaml") is True
        q3 = timelines.query_can_log("run-1", "query")
        assert q3 is not None and [it["id"] for it in q3["items"]] == [0x222, 0x333]
        l3 = timelines.query_can_log("run-1", "latest")
        assert l3 is not None and [e["latest"]["data"] for e in l3["entries"]] == ["CCDD", "EE"]

        # 3. In-place truncation raises CanLogError instead of serving stale data.
        os.truncate(c1, 12)
        with pytest.raises(CanLogError, match="incomplete or corrupted CAN log sidecar"):
            timelines.query_can_log("run-1", "query")
    finally:
        timelines.remove_all()


def test_timelines_sidecar_ownership_unrecorded_and_failure_modes() -> None:
    """Timelines must never adopt or delete unowned sibling .canlog files, and must verify declared sidecars."""
    from vehicle_sil_control.can_log import CanLogError
    from vehicle_sil_gui.timelines import can_log_path_for

    timelines = Timelines(kept=1)
    try:
        # 1. Unrecorded timeline (no "can_log") beside a pre-existing .canlog:
        #    must NOT register _can_logs, must NOT delete the sibling .canlog on finish OR eviction.
        p_unrec = timelines.new_file()
        c_unowned = can_log_path_for(p_unrec)
        _write_minimal_canlog(c_unowned, [(1_000_000, 0, 0x555, 2, b"\xDE\xAD")])
        original_bytes = c_unowned.read_bytes()
        p_unrec.write_text('{"vehicle_sil_timeline": 2, "recorded_to_ms": 100}\n', encoding="utf-8")

        assert timelines.finish("run-unrec", p_unrec, True, "unrec.yaml") is True
        assert timelines.can_log_path("run-unrec") is None
        assert timelines.query_can_log("run-unrec", "summary") is None
        assert c_unowned.exists() and c_unowned.read_bytes() == original_bytes

        # Evict run-unrec by finishing run-2 -> p_unrec is deleted, unowned c_unowned is preserved!
        p2 = timelines.new_file()
        c2 = _write_timeline_with_canlog(p2, [(2_000_000, 0, 0x222, 2, b"\x11\x22")])
        assert timelines.finish("run-2", p2, True, "run-2.yaml") is True
        assert not p_unrec.exists()
        assert c_unowned.exists() and c_unowned.read_bytes() == original_bytes
        assert timelines.can_log_path("run-2") == c2

        # 2. Declared can_log with missing / incomplete / mismatched sidecar raises distinct CanLogError.
        c2.unlink()
        with pytest.raises(CanLogError, match="missing sibling CAN log sidecar"):
            timelines.query_can_log("run-2", "summary")

        c2.write_bytes(b"CORRUPT")
        with pytest.raises(CanLogError, match="incomplete or corrupted CAN log sidecar"):
            timelines.query_can_log("run-2", "summary")

        _write_minimal_canlog(c2, [(9_000_000, 0, 0x999, 2, b"\x99\x88")])
        with pytest.raises(CanLogError, match="mismatched CAN log sidecar"):
            timelines.query_can_log("run-2", "summary")

        # 3. BF-2: Empty "can_log": {}, malformed oldest_ms, and non-object "can_log" MUST raise
        #    CanLogError (never attach foreign .canlog and never escape RunManager as ValueError/TypeError).
        from vehicle_sil_gui.refusal import Refused
        from vehicle_sil_gui.run_manager import RunManager

        class _FakeRM:
            def __init__(self, tl_store: Timelines) -> None:
                self.timelines = tl_store

            def _find_run_by_id(self, run_id: str):
                return None

            _query_inline_timeline = staticmethod(RunManager._query_inline_timeline)
            _is_missing_timeline_error = staticmethod(RunManager._is_missing_timeline_error)

        rm = _FakeRM(timelines)
        base_contract = _can_log_contract_for(c2, [(9_000_000, 0, 0x999, 2, b"\x99\x88")])
        for label, bad_cl in (
            ("empty", {}),
            ("bad_oldest_ms", dict(base_contract, oldest_ms="corrupt-not-float")),
            ("bool_total", dict(base_contract, total_frames=True)),
            ("non_dict", "bad-can-log"),
        ):
            p_bad = timelines.new_file()
            c_foreign = can_log_path_for(p_bad)
            _write_minimal_canlog(c_foreign, [(1_000_000, 0, 0x777, 2, b"\xCA\xFE")])
            p_bad.write_text(json.dumps({"vehicle_sil_timeline": 2, "can_log": bad_cl}) + "\n", encoding="utf-8")
            rid = f"run-bad-{label}"
            assert timelines.finish(rid, p_bad, True, "bad.yaml") is True
            with pytest.raises(CanLogError):
                timelines.query_can_log(rid, "summary")
            with pytest.raises(Refused) as exc_info:
                asyncio.run(
                    RunManager._query_can_run(
                        rm, rid, op="summary", rpc_method=None, params={}, from_trace=lambda *_: {}
                    )
                )
            assert exc_info.value.status == 500 and exc_info.value.code == "internal"

        # 4. finish(..., usable=False) must not delete a sibling .canlog owned by another run_id.
        p_shared = timelines.new_file()
        c_shared = _write_timeline_with_canlog(p_shared, [(3_000_000, 0, 0x333, 2, b"\xAA\xBB")])
        assert timelines.finish("run-owner", p_shared, True, "owner.yaml") is True
        assert timelines.finish("run-other-failed", p_shared, False, "other.yaml") is False
        assert c_shared.exists(), "unusable finish for another run_id must not delete an owned sidecar"
    finally:
        timelines.remove_all()


def test_timelines_summaries_retention_can_log_and_no_disk_io(monkeypatch) -> None:
    timelines = Timelines(kept=2)
    try:
        def make_summary(run_id: str, status: str = "passed", *, params: dict | None = None) -> dict:
            return {
                "run_id": run_id,
                "timeline_url": f"api/timeline/{run_id}",
                "file": "sim.yaml",
                "variant": None,
                "scenario": "scenarios/a.yaml",
                "scenario_name": "demo",
                "case": None,
                "params": params,
                "status": status,
                "started_at": "2026-01-01T00:00:00.000Z",
                "ended_at": "2026-01-01T00:00:01.000Z",
                "ended_sim_ms": 0,
                "has_can_log": False,
            }

        # 1. Valid can_log contract + existing sidecar -> has_can_log True; defensive copy on input & output.
        p1 = timelines.new_file()
        c1 = _write_timeline_with_canlog(p1, [(1_000_000, 0, 0x111, 2, b"\x01\x02")])
        caller_params = {"gain": 2}
        s1 = make_summary("r1", "failed", params=caller_params)
        assert timelines.finish("r1", p1, True, "a.yaml", failed=True, summary=s1) is True
        caller_params["gain"] = 999
        s1["status"] = "mutated"

        # 2. Declared can_log contract with MISSING sidecar -> has_can_log False.
        p2 = timelines.new_file()
        c2 = _write_timeline_with_canlog(p2, [(2_000_000, 0, 0x222, 2, b"\x03\x04")])
        c2.unlink()
        assert timelines.finish("r2", p2, True, "b.yaml", failed=False, summary=make_summary("r2", "passed")) is True

        # summaries() must not touch disk (even after sidecar disappears or Path.is_file is poisoned).
        c1.unlink()
        monkeypatch.setattr(Path, "is_file", lambda _self: (_ for _ in ()).throw(AssertionError("no disk I/O")))
        snap = timelines.summaries()
        assert [item["run_id"] for item in snap] == ["r1", "r2"]
        assert snap[0]["has_can_log"] is True
        assert snap[0]["params"] == {"gain": 2}
        assert snap[0]["status"] == "failed"
        assert snap[0]["ended_sim_ms"] == 0
        assert snap[1]["has_can_log"] is False
        snap[0]["params"]["gain"] = 12345
        assert timelines.summaries()[0]["params"] == {"gain": 2}
    finally:
        monkeypatch.undo()
        timelines.remove_all()


def test_timelines_summaries_eviction_unusable_and_summary_none() -> None:
    timelines = Timelines(kept=2)
    try:
        def write_plain(path: Path) -> None:
            path.write_text('{"vehicle_sil_timeline": 3}\n', encoding="utf-8")

        def make_summary(run_id: str, status: str) -> dict:
            return {
                "run_id": run_id,
                "timeline_url": f"api/timeline/{run_id}",
                "file": "sim.yaml",
                "variant": None,
                "scenario": None,
                "scenario_name": None,
                "case": None,
                "params": None,
                "status": status,
                "started_at": "2026-01-01T00:00:00.000Z",
                "ended_at": "2026-01-01T00:00:01.000Z",
                "ended_sim_ms": 100,
                "has_can_log": False,
            }

        # Unusable finish is not retained.
        p0 = timelines.new_file()
        write_plain(p0)
        assert timelines.finish("r0", p0, False, "sim.yaml", summary=make_summary("r0", "ended")) is False
        assert timelines.summaries() == []

        # Keep r1 (failed), r2 (passed); adding r3 (ended) evicts r2 (passing) before r1 (failed).
        p1 = timelines.new_file()
        write_plain(p1)
        assert timelines.finish("r1", p1, True, "sim.yaml", failed=True, summary=make_summary("r1", "failed")) is True

        p2 = timelines.new_file()
        write_plain(p2)
        assert timelines.finish("r2", p2, True, "sim.yaml", failed=False, summary=make_summary("r2", "passed")) is True

        p3 = timelines.new_file()
        write_plain(p3)
        assert timelines.finish("r3", p3, True, "sim.yaml", failed=False, summary=make_summary("r3", "ended")) is True
        assert [s["run_id"] for s in timelines.summaries()] == ["r1", "r3"]

        # Backward compatibility: finish(..., summary=None) keeps file in ready without adding a malformed summary.
        p4 = timelines.new_file()
        write_plain(p4)
        assert timelines.finish("r4", p4, True, "sim.yaml") is True
        assert list(timelines.ready.keys()) == ["r1", "r4"]
        assert [s["run_id"] for s in timelines.summaries()] == ["r1"]

        timelines.remove_all()
        assert timelines.summaries() == []
    finally:
        timelines.remove_all()




