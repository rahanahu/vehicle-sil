"""Tests for GUI server saved `.canlog` Vector ASC export API, bounded staging store, and security."""

from __future__ import annotations

import hashlib
import json
import struct
import zlib
from pathlib import Path
from typing import Any

import aiohttp
import pytest
from fake_runtime import FakeRuntime, in_process_gui
from vehicle_sil_control.can_log import CAN_LOG_FORMAT_VERSION

from vehicle_sil_gui.can_export import (
    CanExportStore,
    CanExportTooLargeError,
    is_safe_export_filename,
    sanitize_export_filename,
)
from vehicle_sil_gui.contracts import CanExportCreateRequest, CanExportCreateResponse
from vehicle_sil_gui.timelines import Timelines, can_log_path_for

FRAME_FLAG_EXTENDED = 1 << 4
FRAME_FLAG_RTR = 1 << 5
FRAME_FLAG_FD = 1 << 6


def _write_canlog_v1(
    path: Path,
    frames: list[tuple[int, int, int, int, bytes]],
    *,
    networks: list[str] | None = None,
    clean_close: bool = True,
    net_drops: list[tuple[int, int, int, int, int]] | None = None,
    first_seq: int = 1,
    total_frames: int | None = None,
) -> None:
    """Write a valid v1 `.canlog` file with configurable networks, drops, and footer flags."""
    nets = networks or ["CAN_A"]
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

    net_table = bytearray()
    for name in nets:
        raw = name.encode("utf-8")
        net_table.extend(struct.pack("<H", len(raw)) + raw)
    if len(net_table) & 7:
        net_table.extend(b"\x00" * (8 - (len(net_table) & 7)))
    chunks_offset = FILE_HEADER_SIZE + len(net_table)

    out = bytearray(struct.pack(
        "<8sHHIQIIQQ16s",
        CAN_LOG_MAGIC, CAN_LOG_FORMAT_VERSION, FILE_HEADER_SIZE, FILE_FLAG_LITTLE_ENDIAN,
        64 * 1024 * 1024, 65536, len(nets), FILE_HEADER_SIZE, chunks_offset, b"\x00" * 16,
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
        first_seq, len(frames), len(payload), len(payload), crc,
        min_ns, max_ns, 1, file_offset,
        *id_bloom, *pgn_bloom, *sa_bitmap,
    )
    out.extend(hdr)
    out.extend(payload)
    if len(out) & 7:
        out.extend(b"\x00" * (8 - (len(out) & 7)))

    if clean_close:
        index_offset = len(out)
        out.extend(hdr)
        drop_table_offset = len(out)
        if net_drops is None:
            per_net_counts = [0] * len(nets)
            for _, nidx, _, _, _ in frames:
                per_net_counts[nidx] += 1
            rows = [(cnt, 0, 0, -1, -1) for cnt in per_net_counts]
        else:
            rows = net_drops
        for row in rows:
            out.extend(struct.pack("<QQQqq", *row))
        tot = total_frames if total_frames is not None else len(frames)
        out.extend(struct.pack(
            "<QQIIQQQQ8s",
            index_offset, drop_table_offset, 1, FOOTER_FLAG_CLEAN_CLOSE,
            tot, len(frames), first_seq, first_seq + len(frames) - 1, CAN_LOG_FOOTER_MAGIC,
        ))
    path.write_bytes(bytes(out))


def _register_saved_run(
    timelines: Timelines,
    run_id: str,
    frames: list[tuple[int, int, int, int, bytes]],
    *,
    scenario: str = "scenarios/brake_test.yaml",
    networks: list[str] | None = None,
    clean_close: bool = True,
    net_drops: list[tuple[int, int, int, int, int]] | None = None,
    first_seq: int = 1,
    total_frames: int | None = None,
    inline_only: bool = False,
) -> Path:
    tl_path = timelines.new_file()
    if inline_only:
        doc: dict[str, Any] = {
            "vehicle_sil_timeline": 2,
            "can_networks": networks or ["CAN_A"],
            "can_frames": [[f[0] / 1_000_000.0, f[1], f[2], 0, f[3] & 0xF, f[4].hex().upper()] for f in frames],
        }
        tl_path.write_text(json.dumps(doc) + "\n", encoding="utf-8")
    else:
        c_path = can_log_path_for(tl_path)
        _write_canlog_v1(
            c_path,
            frames,
            networks=networks,
            clean_close=clean_close,
            net_drops=net_drops,
            first_seq=first_seq,
            total_frames=total_frames,
        )
        raw = c_path.read_bytes()
        min_ns = min(f[0] for f in frames)
        max_ns = max(f[0] for f in frames)
        tot = total_frames if total_frames is not None else len(frames)
        dropped = max(0, tot - len(frames))
        untimed = sum(r[2] for r in (net_drops or []))
        doc = {
            "vehicle_sil_timeline": 2,
            "can_log": {
                "format": 1,
                "max_bytes": 67_108_864,
                "total_frames": tot,
                "retained_frames": len(frames),
                "dropped_frames": dropped,
                "untimed_dropped": untimed,
                "oldest_seq": first_seq,
                "latest_seq": first_seq + len(frames) - 1,
                "oldest_ms": min_ns / 1_000_000.0,
                "latest_ms": max_ns / 1_000_000.0,
                "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            },
        }
        tl_path.write_text(json.dumps(doc) + "\n", encoding="utf-8")
    assert timelines.finish(run_id, tl_path, True, scenario)
    return tl_path


def _make_root(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    return root


# ------------------------------------------------------------ Unit tests for CanExportStore & filename sanitizer


def test_sanitize_export_filename_strict_ascii() -> None:
    name = sanitize_export_filename("../weird 日本語/run name", run_id="inst-1")
    assert is_safe_export_filename(name)
    assert name.endswith(".asc")
    assert ".." not in name
    assert "/" not in name and "\\" not in name

    assert not is_safe_export_filename("")
    assert not is_safe_export_filename(".hidden.asc")
    assert not is_safe_export_filename("../escape.asc")
    assert not is_safe_export_filename("a..b.asc")
    assert not is_safe_export_filename("bad space.asc")
    assert not is_safe_export_filename("not_asc.txt")


def test_can_export_store_lru_budget_ttl_and_shutdown() -> None:
    now = [100.0]
    store = CanExportStore(max_entries=2, max_bytes=100, ttl_s=10.0, clock=lambda: now[0])

    p1 = store.stage_path()
    p1.write_bytes(b"a" * 40)
    e1 = store.register(run_id="r1", filename="r1.asc", staged_path=p1, size_bytes=40)
    assert store.get_by_id("r1", e1.export_id) == e1
    assert store.get_by_ticket(e1.ticket, e1.filename) == e1
    assert store.get_by_ticket(e1.ticket, "other.asc") is None
    assert store.get_by_id("other-run", e1.export_id) is None

    p2 = store.stage_path()
    p2.write_bytes(b"b" * 40)
    e2 = store.register(run_id="r2", filename="r2.asc", staged_path=p2, size_bytes=40)

    # Touch e1 so e2 becomes LRU victim when e3 arrives
    assert store.get_by_id("r1", e1.export_id) == e1
    p3 = store.stage_path()
    p3.write_bytes(b"c" * 40)
    e3 = store.register(run_id="r3", filename="r3.asc", staged_path=p3, size_bytes=40)

    assert not p2.exists()
    assert store.get_by_id("r2", e2.export_id) is None
    assert store.get_by_id("r1", e1.export_id) == e1
    assert store.get_by_id("r3", e3.export_id) == e3

    # Oversized single artifact rejected and immediately unlinked
    p_big = store.stage_path()
    p_big.write_bytes(b"x" * 101)
    with pytest.raises(CanExportTooLargeError):
        store.register(run_id="r4", filename="big.asc", staged_path=p_big, size_bytes=101)
    assert not p_big.exists()

    # TTL expiration evicts and unlinks files
    now[0] += 11.0
    assert store.get_by_id("r1", e1.export_id) is None
    assert store.get_by_ticket(e3.ticket, e3.filename) is None
    assert not p1.exists() and not p3.exists()

    # Shutdown removes staging directory
    p4 = store.stage_path()
    p4.write_bytes(b"d" * 10)
    store.register(run_id="r5", filename="r5.asc", staged_path=p4, size_bytes=10)
    staging_dir = store.directory
    assert staging_dir is not None and staging_dir.is_dir()
    store.shutdown()
    assert not staging_dir.exists()


def test_open_verified_can_log_survives_run_eviction() -> None:
    tl = Timelines(kept=1)
    try:
        _register_saved_run(tl, "run-1", [(1_000_000, 0, 0x123, 2, b"\xAA\xBB")])
        opened = tl.open_verified_can_log("run-1")
        assert opened is not None
        reader, stem = opened
        try:
            assert stem == "brake_test"
            # Evict run-1 while export reader is open
            _register_saved_run(tl, "run-2", [(2_000_000, 0, 0x456, 1, b"\xCC")])
            assert tl.file_of("run-1") is None
            # Pinned reader remains readable
            page = reader.query()
            assert len(page["items"]) == 1
            assert page["items"][0]["id"] == 0x123
        finally:
            reader.close()
    finally:
        tl.remove_all()


# ------------------------------------------------------------ End-to-end HTTP API tests


def test_can_export_full_filtered_and_download_headers(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            # 3 frames across 2 buses, including a J1939 BAM TP.CM + TP.DT pair on CAN_A
            frames = [
                (1_000_000, 0, 0x18ECFF00, FRAME_FLAG_EXTENDED | 8, bytes.fromhex("20090002FF00F000")),
                (2_000_000, 0, 0x18EBFF00, FRAME_FLAG_EXTENDED | 8, bytes.fromhex("0101020304050607")),
                (5_000_000, 1, 0x123, 4, bytes.fromhex("DEADBEEF")),
            ]
            _register_saved_run(env.server.runs.timelines, "run-exp-1", frames, networks=["CAN_A", "CAN_B"])

            # 1. Full export (empty body accepted)
            st, resp = await env.client.post("api/runs/run-exp-1/can/exports", {})
            assert st == 200, resp
            CanExportCreateResponse.model_validate(resp)
            assert resp["run_id"] == "run-exp-1"
            assert resp["report"]["format"] == "asc"
            assert "source_path" not in resp["report"]
            assert "output_path" not in resp["report"]
            assert resp["report"]["execution"]["complete"] is True
            assert resp["report"]["execution"]["matched_frames"] == 3
            assert resp["report"]["execution"]["written_frames"] == 3
            assert resp["report"]["execution"]["skipped_frames"] == 0
            assert resp["report"]["source_gaps"]["may_have_gaps"] is False
            assert resp["report"]["conversion"]["has_value_or_frame_loss"] is False
            assert resp["report"]["conversion"]["format_metadata"]["channel_map"] == {"1": "CAN_A", "2": "CAN_B"}
            assert is_safe_export_filename(resp["filename"])

            # No host temporary path leaked anywhere in JSON payload
            raw_json = json.dumps(resp)
            staging_dir = env.server.runs.can_exports.directory
            assert staging_dir is not None
            assert str(staging_dir) not in raw_json
            assert str(env.server.runs.timelines.directory) not in raw_json

            # Download via Bearer-authenticated API endpoint
            async with env.client.http.get(
                f"{env.client.gui.base}/{resp['api_download_path']}",
                headers={"Authorization": f"Bearer {env.token}"},
            ) as r_api:
                assert r_api.status == 200
                body_api = await r_api.read()
                assert int(r_api.headers["Content-Length"]) == resp["size_bytes"] == len(body_api)
                assert r_api.headers["Content-Disposition"] == f'attachment; filename="{resp["filename"]}"'
                assert r_api.headers["Cache-Control"] == "no-store"
                assert r_api.headers["X-Content-Type-Options"] == "nosniff"
                assert r_api.headers["Content-Type"].startswith("text/plain")

            # Download via capability URL (no Authorization header)
            async with env.client.http.get(
                f"{env.client.gui.base}/{resp['download_url']}",
            ) as r_cap:
                assert r_cap.status == 200
                body_cap = await r_cap.read()
                assert body_cap == body_api
                assert int(r_cap.headers["Content-Length"]) == resp["size_bytes"]
                assert r_cap.headers["Content-Disposition"] == f'attachment; filename="{resp["filename"]}"'
                assert r_cap.headers["Cache-Control"] == "no-store"
                assert r_cap.headers["X-Content-Type-Options"] == "nosniff"

            asc_text = body_cap.decode("utf-8")
            assert "date Thu Jan 01 12:00:00.000 am 1970" in asc_text
            assert "// channel-map: 1=CAN_A, 2=CAN_B" in asc_text
            assert "18ECFF00x" in asc_text
            assert "18EBFF00x" in asc_text
            assert "123" in asc_text
            assert asc_text.endswith("End TriggerBlock\n")

            # 2. Bus + time-filtered export
            st, filt = await env.client.post(
                "api/runs/run-exp-1/can/exports",
                {"networks": ["CAN_A"], "from_ms": 1.5, "to_ms": 3.0},
            )
            assert st == 200, filt
            CanExportCreateResponse.model_validate(filt)
            assert filt["scope"]["networks"] == ["CAN_A"]
            assert filt["scope"]["from_ns"] == 1_500_000
            assert filt["scope"]["to_ns"] == 3_000_000
            assert filt["report"]["execution"]["written_frames"] == 1
            async with env.client.http.get(f"{env.client.gui.base}/{filt['download_url']}") as r_f:
                assert r_f.status == 200
                filt_asc = (await r_f.read()).decode("utf-8")
                assert "18EBFF00x" in filt_asc
                assert "18ECFF00x" not in filt_asc
                assert "DE AD BE EF" not in filt_asc

        # After server shutdown, staged export temp directory is fully cleaned up
        assert not staging_dir.exists()

    import asyncio

    asyncio.run(scenario())


def test_can_export_source_gaps_and_conversion_loss_and_error_cleanup(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            # Evicted ring + untimed drop + sub-us timestamp + classic DLC mismatch
            frames_lossy = [
                (10_000_500, 0, 0x100, 8, b"\x01\x02\x03\x04"),  # sub-us (500ns) & dlc=8 != len=4
            ]
            _register_saved_run(
                env.server.runs.timelines,
                "run-lossy",
                frames_lossy,
                networks=["CAN_A"],
                net_drops=[(11, 10, 2, 0, 10_000_000)],
                first_seq=11,
                total_frames=11,
            )

            st, resp = await env.client.post("api/runs/run-lossy/can/exports", {})
            assert st == 200, resp
            CanExportCreateResponse.model_validate(resp)
            gaps = resp["report"]["source_gaps"]
            assert gaps["may_have_gaps"] is True
            assert gaps["requested_evicted"] is True
            assert gaps["matching_networks_have_untimed_drops"] is True
            assert gaps["matching_networks_untimed_dropped"] == 2
            assert gaps["recording_dropped_frames"] == 10
            assert len(gaps["affected_networks"]) == 1
            assert gaps["affected_networks"][0]["evicted_in_scope"] is True

            conv = resp["report"]["conversion"]
            assert conv["has_value_or_frame_loss"] is True
            assert conv["value_losses"]["timestamp_sub_us_rounded"] == 1
            assert conv["value_losses"]["classic_dlc_len_mismatch"] == 1

            async with env.client.http.get(f"{env.client.gui.base}/{resp['download_url']}") as r:
                assert r.status == 200
                text = (await r.read()).decode("utf-8")
                assert "// WARNING:" in text

            # Negative timestamp: on_unsupported="error" -> 422 & zero staged file created; "skip" -> 200
            frames_neg = [
                (-1_000_000, 0, 0x100, 2, b"\xAA\xBB"),
                (2_000_000, 0, 0x101, 2, b"\xCC\xDD"),
            ]
            _register_saved_run(env.server.runs.timelines, "run-neg", frames_neg)

            staging_dir = env.server.runs.can_exports.directory
            before_files = set(staging_dir.iterdir()) if staging_dir and staging_dir.exists() else set()
            st_err, err_body = await env.client.post(
                "api/runs/run-neg/can/exports",
                {"on_unsupported": "error"},
            )
            assert st_err == 422, err_body
            assert err_body["error"]["code"] == "export-format-error"
            after_files = set(staging_dir.iterdir()) if staging_dir and staging_dir.exists() else set()
            assert after_files == before_files  # zero partial staged file left behind

            st_skip, skip_body = await env.client.post(
                "api/runs/run-neg/can/exports",
                {"on_unsupported": "skip"},
            )
            assert st_skip == 200, skip_body
            CanExportCreateResponse.model_validate(skip_body)
            assert skip_body["report"]["execution"]["matched_frames"] == 2
            assert skip_body["report"]["execution"]["written_frames"] == 1
            assert skip_body["report"]["execution"]["skipped_frames"] == 1
            assert skip_body["report"]["conversion"]["has_value_or_frame_loss"] is True
            assert skip_body["report"]["conversion"]["skipped_reasons"] == {"negative_timestamp": 1}

    import asyncio

    asyncio.run(scenario())


def test_can_export_refusal_and_security_matrix(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        rt = FakeRuntime()
        async with in_process_gui(root, runtime=rt) as env:
            # Register an inline timeline (no .canlog) and a valid .canlog run
            _register_saved_run(
                env.server.runs.timelines,
                "run-inline",
                [(1_000_000, 0, 0x100, 1, b"\x01")],
                inline_only=True,
            )
            _register_saved_run(
                env.server.runs.timelines,
                "run-valid",
                [(1_000_000, 0, 0x100, 1, b"\x01")],
            )

            # 1. Unknown run -> 404 not-found
            st, body = await env.client.post("api/runs/no-such-run/can/exports", {})
            assert st == 404 and body["error"]["code"] == "not-found"

            # 2. Inline timeline (no .canlog) -> 400 unsupported
            st, body = await env.client.post("api/runs/run-inline/can/exports", {})
            assert st == 400 and body["error"]["code"] == "unsupported"
            assert body["error"]["detail"]["reason"] == "inline-timeline"

            # 3. Invalid filter combinations -> 400 invalid-field
            for bad_req in (
                {"from_ms": 10, "to_ms": 5},
                {"from_ns": 1000, "from_ms": 1},
                {"to_ns": 1000, "to_ms": 1},
                {"format": "blf"},
                {"on_unsupported": "ignore"},
                {"networks": None},
                {"unknown_key": 1},
            ):
                st, body = await env.client.post("api/runs/run-valid/can/exports", bad_req)
                assert st == 400 and body["error"]["code"] == "invalid-field", (bad_req, st, body)

            # 4. Active live run -> 409 run-active
            st_start, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st_start == 200, started
            live_run_id = started["run_id"]
            st_active, active_body = await env.client.post(f"api/runs/{live_run_id}/can/exports", {})
            assert st_active == 409 and active_body["error"]["code"] == "run-active"

            # 5. Auth & Host/Origin security matrix
            st_ok, ok_body = await env.client.post("api/runs/run-valid/can/exports", {})
            assert st_ok == 200, ok_body

            # Missing/wrong Bearer token on POST & GET /api/... -> 401
            async with env.client.http.post(
                f"{env.client.gui.base}/api/runs/run-valid/can/exports",
                headers={"Origin": env.client.gui.origin, "Content-Type": "application/json"},
                data=b"{}",
            ) as r_unauth_post:
                assert r_unauth_post.status == 401
            async with env.client.http.get(
                f"{env.client.gui.base}/{ok_body['api_download_path']}",
            ) as r_unauth_get:
                assert r_unauth_get.status == 401

            # Wrong export_id or mismatched run_id -> 404
            st_miss, _ = await env.client.get("api/runs/run-valid/can/exports/missing-id")
            assert st_miss == 404
            st_mismatch, _ = await env.client.get(
                f"api/runs/other-run/can/exports/{ok_body['export_id']}"
            )
            assert st_mismatch == 404

            # Wrong ticket or wrong filename on /can-exports/{ticket}/{filename} -> 404
            for bad_url in (
                f"can-exports/wrong-ticket/{ok_body['filename']}",
                f"can-exports/{ok_body['download_url'].split('/')[1]}/other.asc",
                f"can-exports/{ok_body['download_url'].split('/')[1]}/..hidden.asc",
            ):
                async with env.client.http.get(f"{env.client.gui.base}/{bad_url}") as r_bad:
                    assert r_bad.status == 404, bad_url

            # Forbidden Host & Origin on /can-exports/... -> 403
            async with env.client.http.get(
                f"{env.client.gui.base}/{ok_body['download_url']}",
                headers={"Host": "evil.example:8765"},
            ) as r_host:
                assert r_host.status == 403
            async with env.client.http.get(
                f"{env.client.gui.base}/{ok_body['download_url']}",
                headers={"Origin": "http://evil.example"},
            ) as r_origin:
                assert r_origin.status == 403

            # Finish active run cleanly
            await rt.runs[-1].finish(returncode=0)

    import asyncio

    asyncio.run(scenario())


def test_can_export_request_model_contract() -> None:
    req = CanExportCreateRequest.model_validate({})
    assert req.format == "asc" and req.on_unsupported == "error"
    req_full = CanExportCreateRequest.model_validate({
        "format": "asc",
        "networks": ["CAN1"],
        "can_ids": [0x123, 0x0CF00400],
        "extended": True,
        "rtr": False,
        "fd": False,
        "pgns": [0xF004],
        "sas": [0x00],
        "das": [0xFF],
        "da_kind": "global",
        "from_ms": 0.5,
        "to_ms": 10.5,
        "on_unsupported": "skip",
    })
    assert req_full.from_ms == 0.5 and req_full.to_ms == 10.5


def test_can_export_cancellation_closes_reader_off_loop_and_leaves_no_orphan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cancelling an in-flight export neither blocks the event loop nor leaves an orphaned `.asc` file."""
    import asyncio
    import threading

    import vehicle_sil_gui.run_manager as run_manager_mod

    started_ev = threading.Event()
    release_ev = threading.Event()
    worker_done_ev = threading.Event()
    close_thread_ids: list[int] = []

    orig_export = run_manager_mod.export_saved_can_log

    def slow_export(reader: Any, req: Any, output_path: Path) -> Any:
        orig_close = reader.close

        def tracked_close() -> None:
            close_thread_ids.append(threading.get_ident())
            orig_close()
            worker_done_ev.set()

        reader.close = tracked_close  # type: ignore[method-assign]
        started_ev.set()
        assert release_ev.wait(timeout=5.0), "test timed out waiting to release export worker"
        return orig_export(reader, req, output_path)

    monkeypatch.setattr(run_manager_mod, "export_saved_can_log", slow_export)

    async def scenario() -> None:
        loop_thread_id = threading.get_ident()
        async with in_process_gui() as env:
            _register_saved_run(
                env.server.runs.timelines,
                "run-cancel",
                frames=[(1_000_000, 0, 0x100, 0, b"\x01\x02")],
            )
            cleanup_done = threading.Event()
            orig_discard = env.server.runs.can_exports.discard_path

            def tracked_discard(path: Path) -> None:
                try:
                    orig_discard(path)
                finally:
                    cleanup_done.set()

            monkeypatch.setattr(env.server.runs.can_exports, "discard_path", tracked_discard)
            task = asyncio.create_task(
                env.server.runs.create_can_export("run-cancel", CanExportCreateRequest())
            )
            await asyncio.to_thread(started_ev.wait, 5.0)
            assert started_ev.is_set()

            # Cancel while worker is still blocked inside slow_export: event loop must unwind immediately
            # without waiting on reader.close().
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=1.0)
            assert close_thread_ids == []

            # Let the worker finish writing staged_path; wait until discard_path() has actually returned
            # on the worker thread before asserting the staging directory is empty.
            release_ev.set()
            assert await asyncio.to_thread(worker_done_ev.wait, 5.0)
            assert await asyncio.to_thread(cleanup_done.wait, 5.0), (
                "cancelled export worker did not call discard_path"
            )

            assert close_thread_ids and close_thread_ids[0] != loop_thread_id
            export_dir = env.server.runs.can_exports.directory
            assert export_dir is None or list(export_dir.iterdir()) == []
            assert len(env.server.runs.can_exports._entries) == 0

    asyncio.run(scenario())


def test_can_export_http_500_sanitizes_host_temp_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """HTTP 500 responses on missing `.canlog` or export I/O errors never leak host or temp paths."""
    import asyncio

    import vehicle_sil_gui.run_manager as run_manager_mod
    from vehicle_sil_control.can_export import CanExportError

    secret_dir = tmp_path / "secret-host-export-dir"
    secret_dir.mkdir()

    async def scenario() -> None:
        async with in_process_gui() as env:
            # 1. Missing sibling .canlog sidecar -> 500 internal with no host path in JSON body
            tl_path = _register_saved_run(
                env.server.runs.timelines,
                "run-missing-sidecar",
                frames=[(1_000_000, 0, 0x100, 0, b"\x01\x02")],
            )
            cl_path = can_log_path_for(tl_path)
            cl_path.unlink()
            st, body = await env.client.post("api/runs/run-missing-sidecar/can/exports", {})
            assert st == 500 and body["error"]["code"] == "internal", (st, body)
            raw = json.dumps(body)
            assert str(tl_path.parent) not in raw
            assert str(tl_path) not in raw
            assert str(cl_path) not in raw
            assert cl_path.name not in raw
            assert "/tmp" not in raw

            # 2. Export failure carrying a host temp path -> 500 internal sanitized & zero staged files left
            _register_saved_run(
                env.server.runs.timelines,
                "run-io-fail",
                frames=[(1_000_000, 0, 0x100, 0, b"\x01\x02")],
            )

            def failing_export(reader: Any, req: Any, output_path: Path) -> Any:
                raise CanExportError(f"disk full writing {output_path} from {secret_dir}/source.canlog")

            monkeypatch.setattr(run_manager_mod, "export_saved_can_log", failing_export)
            st2, body2 = await env.client.post("api/runs/run-io-fail/can/exports", {})
            assert st2 == 500 and body2["error"]["code"] == "internal", (st2, body2)
            raw2 = json.dumps(body2)
            assert "secret-host-export-dir" not in raw2
            assert str(secret_dir) not in raw2
            assert "vehicle-sil-gui-can-exports-" not in raw2
            assert "/tmp" not in raw2
            export_dir = env.server.runs.can_exports.directory
            assert export_dir is None or list(export_dir.iterdir()) == []

    asyncio.run(scenario())


def test_malformed_can_exports_paths_return_404_never_spa_html(tmp_path: Path) -> None:
    """With a built SPA `web_dir`, malformed `/can-exports/*` paths return 404 instead of 200 HTML."""
    import asyncio
    from conftest import CONFIGS, REPLAY, BoundTestServer
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<!doctype html><title>SPA</title>", encoding="utf-8")

    async def scenario() -> None:
        gui = GuiServer(Options(root=CONFIGS, launcher=Launcher(REPLAY), port=0, token="t", web_dir=web))
        server = BoundTestServer(gui)
        await server.start_server()
        try:
            async with aiohttp.ClientSession() as http:
                for path in (
                    "/can-exports/",
                    "/can-exports/some-ticket",
                    "/can-exports/some-ticket/sub/file.asc",
                    "/can-exports/some-ticket/bad%2Fname.asc",
                ):
                    url = server.make_url("/").with_path(path, encoded=True)
                    async with http.get(url) as resp:
                        text = await resp.text()
                        assert resp.status == 404, (path, resp.status, text)
                        assert "text/html" not in resp.headers.get("Content-Type", ""), path
                        assert "<title>SPA</title>" not in text, path
        finally:
            await server.close()

    asyncio.run(scenario())
