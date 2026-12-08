"""Tests for GUI server CAN/J1939 runtime signal codec service, REST API, and query parser cleanup."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import threading
from typing import Any

import pytest
from fake_runtime import in_process_gui

from vehicle_sil_gui.can_codec import CanCodecService, MAX_CODEC_TEXT
from vehicle_sil_gui.can_trace import (
    parse_can_j1939_messages_params,
    parse_can_latest_params,
    parse_can_query_params,
)
from vehicle_sil_gui.contracts import (
    CanCodecDecodeRawRequest,
    CanCodecDecodeResponse,
    CanCodecRegisterFileRequest,
    CanCodecRegisterResponse,
    CanCodecRegisterTextRequest,
    CanCodecUnregisterRequest,
    CanCodecUnregisterResponse,
    CanCodecsListResponse,
)
from vehicle_sil_gui.paths import ConfigRoot
from vehicle_sil_gui.refusal import Refused


def _make_root(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    codecs_dir = root / "codecs"
    codecs_dir.mkdir()
    (codecs_dir / "engine.yaml").write_text(
        """
vehicle_sil_codec: 1
indicators: j1939
messages:
  - name: EngineRaw
    can_id: 0x100
    length: 8
    signals:
      - {name: speed, start_bit: 0, length: 16, scale: 0.125, unit: rpm, indicators: none}
      - {name: inv_temp, start_bit: 16, length: 8, scale: -0.5, offset: 100, min: -25, max: 100, unit: C, indicators: none}
  - name: PropATp
    proprietary_a: {}
    sa: 0x80
    da: 0x21
    length: 12
    signals:
      - {name: head, start_bit: 0, length: 8, indicators: none}
      - {name: tail_rpm, start_bit: 80, length: 16, scale: 0.125, unit: rpm, indicators: none}
""",
        encoding="utf-8",
    )
    (codecs_dir / "latin.dbc").write_bytes(
        'BO_ 512 CabinTemp: 8 Cabin\n SG_ Temp : 0|8@1+ (1,-40) [-40|215] "\xb0C" Display\n'.encode("cp1252")
    )
    (codecs_dir / "wide64.json").write_text(
        """
{
  "schema_version": 1,
  "messages": [
    {
      "name": "Wide64",
      "kind": "raw",
      "can_id": 419361024,
      "extended": true,
      "length": 8,
      "signals": [
        {
          "name": "counter64",
          "start_bit": 0,
          "length": 64,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 1.0,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "18446744073709551615",
          "unit": "",
          "comment": ""
        }
      ]
    }
  ]
}
""",
        encoding="utf-8",
    )
    return root


def test_can_codecs_register_list_decode_unregister_and_64bit_fidelity(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            # Initial empty list reports available=True against C ABI v5.
            st, body = await env.client.get("api/can-codecs")
            assert st == 200, body
            CanCodecsListResponse.model_validate(body)
            assert body["available"] is True
            assert body["reason"] is None
            assert body["items"] == []
            assert body["networks"] == {}

            # 1. Register workspace YAML file on CAN1.
            st, reg1 = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "file": "codecs/engine.yaml"},
            )
            assert st == 200, reg1
            CanCodecRegisterResponse.model_validate(reg1)
            c1 = reg1["codec"]
            assert c1["network"] == "CAN1"
            assert c1["filename"] == "codecs/engine.yaml"
            assert c1["format"] == "yaml"
            assert c1["source_kind"] == "file"
            assert c1["file"] == "codecs/engine.yaml"
            assert c1["message_count"] == 2
            assert c1["raw_count"] == 1
            assert c1["j1939_count"] == 1

            # 2. Register workspace CP1252 DBC file on CAN1 (coexists with different CAN ID).
            st, reg2 = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "file": "codecs/latin.dbc"},
            )
            assert st == 200, reg2
            assert reg2["codec"]["format"] == "dbc"

            # 3. Register workspace canonical JSON with 64-bit signal on CAN2.
            st, reg3 = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN2", "file": "codecs/wide64.json"},
            )
            assert st == 200, reg3
            assert reg3["codec"]["format"] == "json"

            # 4. Register uploaded DBC text on CAN2.
            st, reg4 = await env.client.post(
                "api/can-codecs/register",
                {
                    "network": "CAN2",
                    "filename": "uploaded.dbc",
                    "text": 'BO_ 256 UploadedRaw: 8 ECU\n SG_ Val : 0|8@1+ (1,0) [0|0] "" ECU\n',
                },
            )
            assert st == 200, reg4
            assert reg4["codec"]["source_kind"] == "text"
            assert reg4["codec"]["file"] is None
            assert reg4["codec"]["format"] == "dbc"

            # List all vs filtered by network.
            st, all_list = await env.client.get("api/can-codecs")
            assert st == 200
            assert len(all_list["items"]) == 4
            assert set(all_list["networks"]) == {"CAN1", "CAN2"}
            st, net_list = await env.client.get("api/can-codecs?network=CAN1")
            assert st == 200
            assert [c["filename"] for c in net_list["items"]] == ["codecs/engine.yaml", "codecs/latin.dbc"]

            # Decode Raw frame (works identically for Live, Replay, External Monitor, and local .timeline.json).
            # speed=1600 (0x0640 -> 200.0 rpm), inv_temp=200 (0xC8 -> 0.0 C)
            st, dec_raw = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x100,
                    "extended": False,
                    "data": "4006C80000000000",
                },
            )
            assert st == 200, dec_raw
            CanCodecDecodeResponse.model_validate(dec_raw)
            assert dec_raw["matched"] is True
            assert dec_raw["status"] == "decoded"
            assert dec_raw["source_id"] == c1["id"]
            sigs = {s["name"]: s for s in dec_raw["signals"]}
            assert sigs["speed"]["raw"] == "1600"
            assert sigs["speed"]["physical"] == 200.0
            assert sigs["inv_temp"]["physical"] == 0.0

            # Decode CP1252 DBC signal with degree symbol unit.
            st, dec_dbc = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 512,
                    "extended": False,
                    "data": "3C00000000000000",
                },
            )
            assert st == 200, dec_dbc
            assert dec_dbc["signals"][0]["physical"] == 20.0
            assert dec_dbc["signals"][0]["unit"] == "°C"

            # Decode 64-bit unsigned value exceeding 53-bit JS safe integer: exact decimal string preserved!
            # 0x123456789ABCDEF0 in little endian = F0 DE BC 9A 78 56 34 12
            expected_u64 = 0x123456789ABCDEF0
            st, dec64 = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN2",
                    "can_id": 419361024,
                    "extended": True,
                    "data": "F0DEBC9A78563412",
                },
            )
            assert st == 200, dec64
            CanCodecDecodeResponse.model_validate(dec64)
            s64 = dec64["signals"][0]
            assert isinstance(s64["raw"], str)
            assert s64["raw"] == str(expected_u64)
            assert s64["raw_min"] == "0"
            assert s64["raw_max"] == str((1 << 64) - 1)

            # Decode complete 12-byte J1939 TP payload (signals past byte 8).
            tp_hex = bytes([0x2A, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xE8, 0x03]).hex().upper()
            st, dec_tp = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xEF00,
                    "sa": 0x80,
                    "da": 0x21,
                    "transport": "rts_cts",
                    "status": "complete",
                    "expected_length": 12,
                    "data": tp_hex,
                },
            )
            assert st == 200, dec_tp
            CanCodecDecodeResponse.model_validate(dec_tp)
            assert dec_tp["status"] == "decoded"
            tp_sigs = {s["name"]: s for s in dec_tp["signals"]}
            assert tp_sigs["head"]["raw"] == "42"
            assert tp_sigs["tail_rpm"]["physical"] == 125.0

            # Q3: Incomplete/aborted J1939 TP transfer returns transfer_status only and empty signals!
            st, dec_inc = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xEF00,
                    "sa": 0x80,
                    "da": 0x21,
                    "transport": "rts_cts",
                    "status": "aborted_by_sender",
                    "expected_length": 12,
                    "data": "",
                },
            )
            assert st == 200, dec_inc
            CanCodecDecodeResponse.model_validate(dec_inc)
            assert dec_inc["status"] == "transfer_incomplete"
            assert dec_inc["transfer_status"] == "aborted_by_sender"
            assert dec_inc["signals"] == []

            # Unmatched row on another bus or unknown ID.
            st, dec_un = await env.client.post(
                "api/can-codecs/decode",
                {"kind": "raw", "network": "CAN_OTHER", "can_id": 0x100, "extended": False, "data": "00" * 8},
            )
            assert st == 200, dec_un
            assert dec_un["matched"] is False
            assert dec_un["status"] == "unmatched"
            assert dec_un["signals"] == []

            # Unregister by id, unknown id -> 404, clear by network, clear all.
            st, unreg1 = await env.client.post("api/can-codecs/unregister", {"id": c1["id"]})
            assert st == 200, unreg1
            CanCodecUnregisterResponse.model_validate(unreg1)
            assert unreg1["removed_ids"] == [c1["id"]]

            st, err_nf = await env.client.post("api/can-codecs/unregister", {"id": c1["id"]})
            assert st == 404 and err_nf["error"]["code"] == "not-found"

            st, unreg_net = await env.client.post("api/can-codecs/unregister", {"network": "CAN1"})
            assert st == 200
            assert unreg_net["removed_ids"] == [reg2["codec"]["id"]]

            st, unreg_all = await env.client.post("api/can-codecs/unregister", {"all": True})
            assert st == 200
            assert set(unreg_all["removed_ids"]) == {reg3["codec"]["id"], reg4["codec"]["id"]}

            st, final_list = await env.client.get("api/can-codecs")
            assert st == 200 and final_list["items"] == []

    asyncio.run(scenario())


def test_can_codecs_q8_conflict_q4_mux_and_validation_errors(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            st, _ = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "file": "codecs/engine.yaml"},
            )
            assert st == 200

            # Q8 conflict: wildcard sa on PGN 0xEF00 overlaps existing sa=0x80 da=0x21 on CAN1 -> 409 codec-conflict.
            st, err_conf = await env.client.post(
                "api/can-codecs/register",
                {
                    "network": "CAN1",
                    "filename": "overlap.yaml",
                    "text": "vehicle_sil_codec: 1\nmessages:\n  - name: WildPropA\n    proprietary_a: {}\n    length: 12\n",
                },
            )
            assert st == 409, err_conf
            assert err_conf["error"]["code"] == "codec-conflict"
            conflicts = err_conf["error"]["detail"]["conflicts"]
            assert len(conflicts) == 1
            assert conflicts[0]["existing_file"] == "codecs/engine.yaml"
            assert conflicts[0]["existing_definition"] == "PropATp"
            assert conflicts[0]["incoming_file"] == "overlap.yaml"
            assert conflicts[0]["incoming_definition"] == "WildPropA"
            assert "codecs/engine.yaml" in err_conf["error"]["message"]
            assert "overlap.yaml" in err_conf["error"]["message"]

            # Vector CANdb++ / cantools NS_ : block listing SG_MUL_VAL_ (no real record) succeeds.
            st, ns_reg = await env.client.post(
                "api/can-codecs/register",
                {
                    "network": "CAN1",
                    "filename": "candb_ns.dbc",
                    "text": (
                        'VERSION ""\n\n'
                        "NS_ :\n"
                        "\tNS_DESC_\n"
                        "\tCM_\n"
                        "\tSIG_VALTYPE_\n"
                        "\tSG_MUL_VAL_\n\n"
                        "BS_:\n\n"
                        "BU_: ECU\n\n"
                        "BO_ 770 NsOkMsg: 8 ECU\n"
                        ' SG_ Val : 0|8@1+ (1,0) [0|255] "" ECU\n'
                    ),
                },
            )
            assert st == 200, ns_reg
            assert ns_reg["codec"]["filename"] == "candb_ns.dbc"
            assert ns_reg["codec"]["message_count"] == 1
            st_unreg_ns, _ = await env.client.post(
                "api/can-codecs/unregister", {"id": ns_reg["codec"]["id"]}
            )
            assert st_unreg_ns == 200

            # Q4 DBC multiplexing rejected -> 422 invalid-codec with structured detail.
            st, err_mux = await env.client.post(
                "api/can-codecs/register",
                {
                    "network": "CAN1",
                    "filename": "mux.dbc",
                    "text": (
                        'BO_ 768 MuxFrame: 8 ECU\n'
                        ' SG_ MuxSel M : 0|8@1+ (1,0) [0|0] "" ECU\n'
                        ' SG_ Sig0 m0 : 8|8@1+ (1,0) [0|0] "" ECU\n'
                    ),
                },
            )
            assert st == 422, err_mux
            assert err_mux["error"]["code"] == "invalid-codec"
            detail = err_mux["error"]["detail"]
            assert detail["reason"] == "multiplexing-unsupported"
            assert detail["filename"] == "mux.dbc"
            assert detail["message_name"] == "MuxFrame"
            assert detail["signal_name"] == "MuxSel"
            assert isinstance(detail["line"], int)

            # Invalid YAML syntax -> 422 invalid-codec with structured CanCodecInvalidDetail.
            st, err_yaml = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "bad.yaml", "text": "messages:\n  - name: [unclosed\n"},
            )
            assert st == 422 and err_yaml["error"]["code"] == "invalid-codec"
            yd = err_yaml["error"]["detail"]
            assert yd["reason"] == "invalid-yaml"
            assert yd["filename"] == "bad.yaml"
            assert yd["message_name"] is None
            assert yd["signal_name"] is None
            assert isinstance(yd["line"], int) and yd["line"] >= 1

            # Invalid YAML signal -> 422 invalid-codec carries exact line, message_name, signal_name.
            st, err_yaml_sig = await env.client.post(
                "api/can-codecs/register",
                {
                    "network": "CAN1",
                    "filename": "bad_sig.yaml",
                    "text": (
                        "vehicle_sil_codec: 1\n"
                        "messages:\n"
                        "  - name: Engine\n"
                        "    pgn: 0xF004\n"
                        "    length: 8\n"
                        "    signals:\n"
                        "      - name: Speed\n"
                        "        start_bit: 0\n"
                        "        length: 16\n"
                        "        scale: 0\n"
                    ),
                },
            )
            assert st == 422 and err_yaml_sig["error"]["code"] == "invalid-codec", err_yaml_sig
            ysd = err_yaml_sig["error"]["detail"]
            assert ysd == {
                "reason": "invalid-yaml",
                "filename": "bad_sig.yaml",
                "message_name": "Engine",
                "signal_name": "Speed",
                "line": 10,
            }, ysd

            # Ambiguous / invalid request shapes -> 400 invalid-field.
            for bad_reg in (
                {"network": "CAN1"},
                {"network": "CAN1", "file": "codecs/engine.yaml", "filename": "a.yaml", "text": "messages: []"},
                {"network": "CAN1", "filename": "noext", "text": "messages: []"},
                {"network": "CAN1", "filename": "a.yaml", "text": "messages: []", "mode": "raw"},
                {"network": "CAN\x001", "filename": "a.yaml", "text": "messages: []"},
            ):
                st, err = await env.client.post("api/can-codecs/register", bad_reg)
                assert st == 400 and err["error"]["code"] == "invalid-field", (bad_reg, st, err)

            for bad_unreg in (
                {},
                {"all": False},
                {"id": "codec-1", "network": "CAN1"},
                {"id": "codec-1", "all": True},
                {"id": None},
            ):
                st, err = await env.client.post("api/can-codecs/unregister", bad_unreg)
                assert st == 400 and err["error"]["code"] == "invalid-field", (bad_unreg, st, err)

            for bad_dec in (
                {"kind": "unknown", "network": "CAN1"},
                {"kind": "raw", "network": "CAN1", "can_id": 0x800, "extended": False, "data": ""},
                {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "data": "ABC"},
                {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "data": "GG"},
                {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 300, "data": ""},
            ):
                st, err = await env.client.post("api/can-codecs/decode", bad_dec)
                assert st == 400 and err["error"]["code"] == "invalid-field", (bad_dec, st, err)

            # Duplicate network query param -> 400.
            st, err_dup = await env.client.get("api/can-codecs?network=CAN1&network=CAN2")
            assert st == 400 and err_dup["error"]["code"] == "invalid-field"

    asyncio.run(scenario())


def test_can_codecs_path_security_size_limit_and_503_unavailable(tmp_path: Path) -> None:
    root = _make_root(tmp_path)
    outside = tmp_path / "secret.yaml"
    outside.write_text("messages:\n  - name: Secret\n    can_id: 1\n", encoding="utf-8")
    escape_link = root / "codecs" / "escape.yaml"
    escape_link.symlink_to(outside)

    hidden_dir = root / ".hidden"
    hidden_dir.mkdir()
    (hidden_dir / "h.yaml").write_text("messages:\n  - name: Hidden\n    can_id: 1\n", encoding="utf-8")

    (root / "codecs" / "notes.txt").write_text("not a codec", encoding="utf-8")
    (root / "codecs" / "bad_link.yaml").symlink_to(root / "codecs" / "notes.txt")
    (root / "codecs" / "huge.dbc").write_bytes(b" " * (MAX_CODEC_TEXT + 16))

    async def scenario_security() -> None:
        async with in_process_gui(root) as env:
            # Traversal, outside symlink, hidden segment, wrong suffix, link to wrong suffix -> 400.
            for rel, expected_code in (
                ("../secret.yaml", "outside-root"),
                ("/etc/passwd", "outside-root"),
                ("codecs/escape.yaml", "outside-root"),
                (".hidden/h.yaml", "invalid-path"),
                ("codecs/notes.txt", "invalid-path"),
                ("codecs/bad_link.yaml", "invalid-path"),
                ("", "invalid-path"),
            ):
                st, err = await env.client.post("api/can-codecs/register", {"network": "CAN1", "file": rel})
                assert st == 400 and err["error"]["code"] == expected_code, (rel, st, err)

            # Missing file -> 404 file-not-found.
            st, err_missing = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/missing.yaml"}
            )
            assert st == 404 and err_missing["error"]["code"] == "file-not-found"

            # File > 4 MiB -> 413 too-large.
            st, err_big = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/huge.dbc"}
            )
            assert st == 413 and err_big["error"]["code"] == "too-large"

            # Text > 4 MiB -> 413 too-large.
            st, err_big_txt = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "big.dbc", "text": " " * (MAX_CODEC_TEXT + 16)},
            )
            assert st == 413 and err_big_txt["error"]["code"] == "too-large"

    asyncio.run(scenario_security())

    # Unavailable native library: server still starts cleanly, GET reports available=False, POST returns 503.
    def failing_factory() -> Any:
        raise RuntimeError("simulated missing vehicle_sil_can_log_c v5")

    async def scenario_unavailable() -> None:
        async with in_process_gui(root, can_codec_registry_factory=failing_factory) as env:
            st, listed = await env.client.get("api/can-codecs")
            assert st == 200, listed
            CanCodecsListResponse.model_validate(listed)
            assert listed["available"] is False
            assert "simulated missing" in (listed["reason"] or "")
            assert listed["items"] == []

            st, err_reg = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/engine.yaml"}
            )
            assert st == 503 and err_reg["error"]["code"] == "codec-unavailable"

            st, err_unreg = await env.client.post("api/can-codecs/unregister", {"all": True})
            assert st == 503 and err_unreg["error"]["code"] == "codec-unavailable"

            st, err_dec = await env.client.post(
                "api/can-codecs/decode",
                {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "data": ""},
            )
            assert st == 503 and err_dec["error"]["code"] == "codec-unavailable"

    asyncio.run(scenario_unavailable())


def test_can_trace_deduplicated_query_parsers_preserve_semantics(tmp_path: Path) -> None:
    # Frames query
    parsed = parse_can_query_params(
        {
            "network": ["CAN1", "CAN2"],
            "can_id": ["0x100", "257"],
            "pgn": ["0xF004"],
            "sa": ["0x00"],
            "da": ["0xFF"],
            "da_kind": "global",
            "extended": "true",
            "rtr": "false",
            "fd": "0",
            "from_ms": "10.5",
            "to_ms": "25.0",
            "direction": "backward",
            "after_seq": "1",
            "before_seq": "100",
            "limit": "50",
            "scan_limit_chunks": "16",
        },
        for_buckets=False,
    )
    assert parsed == {
        "networks": ["CAN1", "CAN2"],
        "can_ids": [0x100, 257],
        "can_id_prefix": None,
        "extended": True,
        "rtr": False,
        "fd": False,
        "pgns": [0xF004],
        "sas": [0],
        "das": [0xFF],
        "da_kind": "global",
        "from_ns": 10_500_000,
        "to_ns": 25_000_000,
        "after_seq": 1,
        "scan_limit_chunks": 16,
        "direction": "backward",
        "before_seq": 100,
        "limit": 50,
    }

    # Buckets query
    b_parsed = parse_can_query_params({"from_ns": "100", "to_ns": "200", "bucket_count": "20"}, for_buckets=True)
    assert b_parsed["bucket_count"] == 20
    assert b_parsed["from_ns"] == 100
    assert b_parsed["to_ns"] == 200
    assert "direction" not in b_parsed

    # Latest query
    assert parse_can_latest_params({}) == {}
    assert parse_can_latest_params({"max_keys": "1024"}) == {"max_keys": 1024}
    with pytest.raises(ValueError, match="at most once"):
        parse_can_latest_params({"max_keys": ["10", "20"]})

    # J1939 messages query
    j_parsed = parse_can_j1939_messages_params(
        {
            "network": ["CAN1"],
            "pgn": ["0xFECA"],
            "pgn_prefix": "FEC",
            "sa": ["0x21"],
            "da": ["0xFF"],
            "da_kind": "global",
            "transport": ["BAM", "rts_cts"],
            "status": ["Complete", "aborted_by_sender"],
            "from_ms": "1",
            "to_ms": "50",
            "direction": "backward",
            "after_at_ns": "1000",
            "after_seq": "2",
            "before_at_ns": "50000",
            "before_seq": "10",
            "limit": "25",
            "scan_limit_chunks": "8",
        }
    )
    assert j_parsed["networks"] == ["CAN1"]
    assert j_parsed["pgns"] == [0xFECA]
    assert j_parsed["pgn_prefix"] == "FEC"
    assert j_parsed["transports"] == ["bam", "rts_cts"]
    assert j_parsed["statuses"] == ["complete", "aborted_by_sender"]
    assert j_parsed["after_at_ns"] == 1000
    assert j_parsed["before_at_ns"] == 50000

    # Error cases preserved identically.
    with pytest.raises(ValueError, match="both from_ns and from_ms"):
        parse_can_query_params({"from_ns": "1", "from_ms": "1"})
    with pytest.raises(ValueError, match="from_ns"):
        parse_can_j1939_messages_params({"from_ns": "200", "to_ns": "100"})
    with pytest.raises(ValueError, match="network must be a non-empty string"):
        parse_can_j1939_messages_params({"network": [""]})
    with pytest.raises(ValueError, match="at most once"):
        parse_can_query_params({"direction": ["forward", "backward"]})

    # Direct unit test on CanCodecService.available after close().
    svc = CanCodecService(instance="inst-1", root=_dummy_root(tmp_path))
    assert svc.available is True
    svc.close()
    assert svc.available is False


def test_can_codecs_persist_across_run_switches(tmp_path: Path) -> None:
    root = _make_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            st, reg = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "file": "codecs/engine.yaml"},
            )
            assert st == 200, reg
            codec_id = reg["codec"]["id"]

            # Run 1 starts & finishes, Run 2 starts & finishes; codec registration survives both.
            for _ in range(2):
                st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
                assert st == 200, started
                await env.runtime.runs[-1].finish(returncode=0)

            st, listed = await env.client.get("api/can-codecs?network=CAN1")
            assert st == 200 and [c["id"] for c in listed["items"]] == [codec_id]

            st, dec = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x100,
                    "extended": False,
                    "data": "4006C80000000000",
                },
            )
            assert st == 200 and dec["status"] == "decoded"

    asyncio.run(scenario())


def _dummy_root(tmp_path: Path):
    d = tmp_path / "svc_root"
    d.mkdir(exist_ok=True)
    return ConfigRoot(d)


def test_can_codec_service_concurrency_and_close_races(tmp_path: Path) -> None:
    root_path = _make_root(tmp_path)
    svc = CanCodecService(instance="inst-race", root=ConfigRoot(root_path))
    assert svc.available is True

    errors: list[BaseException] = []
    stop_flag = threading.Event()
    registered_ids: list[str] = []
    id_lock = threading.Lock()

    def register_worker() -> None:
        try:
            for idx in range(40):
                net = f"BUS_{idx % 8}"
                req_file = CanCodecRegisterFileRequest(network=net, file="codecs/engine.yaml")
                try:
                    res = svc._register_sync(req_file)
                    with id_lock:
                        registered_ids.append(res["codec"]["id"])
                except Refused as exc:
                    # 409 conflict is expected when same bus already holds engine.yaml.
                    if exc.status != 409:
                        errors.append(exc)
        except BaseException as exc:
            errors.append(exc)

    def list_worker() -> None:
        try:
            while not stop_flag.is_set():
                listed = svc._list_sync(None)
                if listed["available"]:
                    for item in listed["items"]:
                        assert item["format"] == "yaml", f"corrupted format: {item}"
                        assert item["source_kind"] == "file", f"corrupted source_kind: {item}"
                        assert item["file"] == "codecs/engine.yaml", f"corrupted file: {item}"
        except BaseException as exc:
            errors.append(exc)

    def unregister_worker() -> None:
        try:
            while not stop_flag.is_set():
                sid: str | None = None
                with id_lock:
                    if registered_ids:
                        sid = registered_ids.pop(0)
                if sid is None:
                    continue
                try:
                    svc._unregister_sync(CanCodecUnregisterRequest(id=sid))
                except Refused as exc:
                    if exc.status != 404:
                        errors.append(exc)
        except BaseException as exc:
            errors.append(exc)

    threads = [
        threading.Thread(target=register_worker),
        threading.Thread(target=register_worker),
        threading.Thread(target=list_worker),
        threading.Thread(target=list_worker),
        threading.Thread(target=unregister_worker),
    ]
    for t in threads:
        t.start()
    threads[0].join(timeout=10)
    threads[1].join(timeout=10)
    stop_flag.set()
    for t in threads[2:]:
        t.join(timeout=10)
    assert not errors, errors
    svc.close()

    # Race close() against concurrent list(), decode(), register(), and unregister():
    # list() must NEVER raise unhandled CanCodecError (returns available=False), and
    # decode/register/unregister must return 503 shutting-down (never 400/422/500).
    for _ in range(5):
        svc2 = CanCodecService(instance="inst-close", root=ConfigRoot(root_path))
        reg_res = svc2._register_sync(
            CanCodecRegisterTextRequest(
                network="CAN1",
                filename="m.dbc",
                text='BO_ 256 M: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n',
            )
        )
        sid = reg_res["codec"]["id"]
        barrier = threading.Barrier(5)
        race_errors: list[BaseException] = []

        def _list_race() -> None:
            try:
                barrier.wait(timeout=5)
                for _ in range(30):
                    out = svc2._list_sync(None)
                    assert isinstance(out["available"], bool)
            except BaseException as exc:
                race_errors.append(exc)

        def _decode_race() -> None:
            try:
                barrier.wait(timeout=5)
                for _ in range(30):
                    try:
                        svc2._decode_sync(
                            CanCodecDecodeRawRequest(
                                kind="raw",
                                network="CAN1",
                                can_id=256,
                                extended=False,
                                data="0100000000000000",
                            )
                        )
                    except Refused as exc:
                        if exc.status != 503 or exc.code != "shutting-down":
                            race_errors.append(exc)
                            return
            except BaseException as exc:
                race_errors.append(exc)

        def _register_race() -> None:
            try:
                barrier.wait(timeout=5)
                for i in range(15):
                    try:
                        svc2._register_sync(
                            CanCodecRegisterTextRequest(
                                network=f"RACE_{i}",
                                filename="r.dbc",
                                text='BO_ 257 R: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n',
                            )
                        )
                    except Refused as exc:
                        if exc.status != 503 or exc.code != "shutting-down":
                            race_errors.append(exc)
                            return
            except BaseException as exc:
                race_errors.append(exc)

        def _unregister_race() -> None:
            try:
                barrier.wait(timeout=5)
                for _ in range(15):
                    try:
                        svc2._unregister_sync(CanCodecUnregisterRequest(id=sid))
                    except Refused as exc:
                        if (exc.status, exc.code) not in ((404, "not-found"), (503, "shutting-down")):
                            race_errors.append(exc)
                            return
            except BaseException as exc:
                race_errors.append(exc)

        def _closer() -> None:
            try:
                barrier.wait(timeout=5)
                svc2.close()
            except BaseException as exc:
                race_errors.append(exc)

        race_threads = [
            threading.Thread(target=_list_race),
            threading.Thread(target=_decode_race),
            threading.Thread(target=_register_race),
            threading.Thread(target=_unregister_race),
            threading.Thread(target=_closer),
        ]
        for t in race_threads:
            t.start()
        for t in race_threads:
            t.join(timeout=10)
        assert not race_errors, race_errors

        # Post-close deterministic checks.
        after_list = svc2._list_sync(None)
        assert after_list["available"] is False
        with pytest.raises(Refused) as exc_dec:
            svc2._decode_sync(
                CanCodecDecodeRawRequest(
                    kind="raw", network="CAN1", can_id=256, extended=False, data="00" * 8
                )
            )
        assert exc_dec.value.status == 503 and exc_dec.value.code == "shutting-down"


def test_can_codecs_non_regular_files_hidden_symlink_and_encodings(tmp_path: Path) -> None:
    root = _make_root(tmp_path)
    codecs_dir = root / "codecs"

    # Directory named *.yaml -> 400 invalid-path.
    (codecs_dir / "dir_as_file.yaml").mkdir()

    # Symlink pointing to a hidden file inside --root -> 400 invalid-path.
    hidden_file = root / ".secret.yaml"
    hidden_file.write_text("messages:\n  - name: H\n    can_id: 1\n", encoding="utf-8")
    (codecs_dir / "link_to_hidden.yaml").symlink_to(hidden_file)

    # FIFO named *.yaml (POSIX only) -> 400 invalid-path without blocking.
    has_fifo = hasattr(os, "mkfifo")
    if has_fifo:
        os.mkfifo(codecs_dir / "pipe.yaml")

    # Encoding fixtures.
    (codecs_dir / "cp1252.yaml").write_bytes(
        'messages:\n  - name: Y\n    can_id: 1\n    signals:\n      - {name: t, start_bit: 0, length: 8, unit: "\xb0C"}\n'.encode(
            "cp1252"
        )
    )
    (codecs_dir / "cp1252.json").write_bytes(
        '{"schema_version":1,"messages":[{"name":"J","kind":"raw","can_id":1,"extended":false,"length":8,"comment":"\xb0C","signals":[]}]}'.encode(
            "cp1252"
        )
    )
    # 0x81 is undefined in Windows-1252 (and invalid standalone UTF-8 byte).
    (codecs_dir / "bad_cp1252.dbc").write_bytes(b'BO_ 1 M: 8 E\n SG_ A : 0|8@1+ (1,0) [0|0] "\x81" E\n')
    (codecs_dir / "nul.dbc").write_bytes(b'BO_ 1 M: 8 E\x00\n')

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            # Non-regular files & symlink to hidden file -> 400 invalid-path without blocking.
            bad_paths = ["codecs/dir_as_file.yaml", "codecs/link_to_hidden.yaml"]
            if has_fifo:
                bad_paths.append("codecs/pipe.yaml")
            for rel in bad_paths:
                st, err = await env.client.post("api/can-codecs/register", {"network": "CAN1", "file": rel})
                assert st == 400 and err["error"]["code"] == "invalid-path", (rel, st, err)

            # Strict UTF-8 required for .yaml/.json -> CP1252 bytes rejected with 422 invalid-codec.
            for rel in ("codecs/cp1252.yaml", "codecs/cp1252.json", "codecs/bad_cp1252.dbc", "codecs/nul.dbc"):
                st, err = await env.client.post("api/can-codecs/register", {"network": "CAN1", "file": rel})
                assert st == 422 and err["error"]["code"] == "invalid-codec", (rel, st, err)
                assert err["error"]["detail"]["reason"] == "invalid-encoding"

            # NUL character in uploaded text -> 422 invalid-codec.
            st, err_nul = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "nul.dbc", "text": "BO_ 1 M: 8 E\x00\n"},
            )
            assert st == 422 and err_nul["error"]["code"] == "invalid-codec"
            assert err_nul["error"]["detail"]["reason"] == "invalid-encoding"

            # UTF-8 BOM in uploaded JSON text -> 200 OK.
            bom_json = (
                '\ufeff{"schema_version":1,"messages":[{"name":"BomJson","kind":"raw",'
                '"can_id":300,"extended":false,"length":8,"signals":[]}]}'
            )
            st, ok_bom = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "bom.json", "text": bom_json},
            )
            assert st == 200, ok_bom
            assert ok_bom["codec"]["format"] == "json"
            assert ok_bom["codec"]["message_count"] == 1

    asyncio.run(scenario())


def test_can_codecs_decode_edge_cases_rtr_short_signed64_and_boundaries(tmp_path: Path) -> None:
    root = _make_root(tmp_path)
    edge_json = {
        "schema_version": 1,
        "messages": [
            {
                "name": "RawFd64",
                "kind": "raw",
                "can_id": 0x200,
                "extended": False,
                "length": 64,
                "signals": [
                    {
                        "name": "s64",
                        "start_bit": 0,
                        "length": 64,
                        "byte_order": "little",
                        "signed": True,
                        "kind": "numeric",
                        "scale": 1.0,
                        "offset": 0.0,
                        "raw_min": str(-(1 << 63)),
                        "raw_max": str((1 << 63) - 1),
                        "unit": "",
                        "comment": "",
                    },
                    {
                        "name": "last_byte",
                        "start_bit": 63 * 8,
                        "length": 8,
                        "byte_order": "little",
                        "signed": False,
                        "kind": "numeric",
                        "scale": 1.0,
                        "offset": 0.0,
                        "raw_min": "0",
                        "raw_max": "255",
                        "unit": "",
                        "comment": "",
                    },
                ],
            },
            {
                "name": "J1939MaxTp",
                "kind": "j1939",
                "pgn": 0xFF40,
                "length": 1785,
                "signals": [
                    {
                        "name": "end_byte",
                        "start_bit": 1784 * 8,
                        "length": 8,
                        "byte_order": "little",
                        "signed": False,
                        "kind": "numeric",
                        "scale": 1.0,
                        "offset": 0.0,
                        "raw_min": "0",
                        "raw_max": "255",
                        "unit": "",
                        "comment": "",
                    },
                ],
            },
        ],
    }

    async def scenario() -> None:
        import json

        async with in_process_gui(root) as env:
            st, reg = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "edge.json", "text": json.dumps(edge_json)},
            )
            assert st == 200, reg

            # 1. RTR frame -> status == "rtr_frame", empty signals.
            st, dec_rtr = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x200,
                    "extended": False,
                    "rtr": True,
                    "data": "",
                },
            )
            assert st == 200, dec_rtr
            CanCodecDecodeResponse.model_validate(dec_rtr)
            assert dec_rtr["matched"] is True
            assert dec_rtr["status"] == "rtr_frame"
            assert dec_rtr["signals"] == []

            # 2. Raw payload_too_short (8B for 64B definition).
            st, dec_raw_short = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x200,
                    "extended": False,
                    "data": "00" * 8,
                },
            )
            assert st == 200, dec_raw_short
            CanCodecDecodeResponse.model_validate(dec_raw_short)
            assert dec_raw_short["matched"] is True
            assert dec_raw_short["status"] == "payload_too_short"
            assert dec_raw_short["signals"] == []

            # 3. Exact 64B raw boundary with signed 64-bit INT64_MIN (-9223372036854775808 = 0x8000000000000000 LE).
            payload_64 = bytes([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80]) + bytes(55) + bytes([0xAB])
            st, dec_64 = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x200,
                    "extended": False,
                    "data": payload_64.hex().upper(),
                },
            )
            assert st == 200, dec_64
            CanCodecDecodeResponse.model_validate(dec_64)
            assert dec_64["status"] == "decoded"
            sigs = {s["name"]: s for s in dec_64["signals"]}
            assert sigs["s64"]["raw"] == "-9223372036854775808"
            assert sigs["s64"]["raw_min"] == "-9223372036854775808"
            assert sigs["last_byte"]["raw"] == str(0xAB)

            # 4. 65B raw payload -> 400 invalid-field (exceeds 64B CAN-FD max).
            st, err_65 = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x200,
                    "extended": False,
                    "data": "00" * 65,
                },
            )
            assert st == 400 and err_65["error"]["code"] == "invalid-field"

            # 5. J1939 payload_too_short (16B for 1785B definition).
            st, dec_j_short = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xFF40,
                    "sa": 0x10,
                    "transport": "bam",
                    "status": "complete",
                    "expected_length": 16,
                    "data": "00" * 16,
                },
            )
            assert st == 200, dec_j_short
            CanCodecDecodeResponse.model_validate(dec_j_short)
            assert dec_j_short["matched"] is True
            assert dec_j_short["status"] == "payload_too_short"
            assert dec_j_short["signals"] == []

            # 6. Exact 1785B J1939 TP boundary -> decoded!
            payload_1785 = bytes(1784) + bytes([0xCD])
            st, dec_1785 = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xFF40,
                    "sa": 0x10,
                    "transport": "bam",
                    "status": "complete",
                    "expected_length": 1785,
                    "data": payload_1785.hex().upper(),
                },
            )
            assert st == 200, dec_1785
            CanCodecDecodeResponse.model_validate(dec_1785)
            assert dec_1785["status"] == "decoded"
            assert dec_1785["signals"][0]["raw"] == str(0xCD)

            # 7. 1786B J1939 payload -> 400 invalid-field (exceeds 1785B TP max).
            st, err_1786 = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xFF40,
                    "sa": 0x10,
                    "transport": "bam",
                    "status": "complete",
                    "expected_length": 1786,
                    "data": "00" * 1786,
                },
            )
            assert st == 400 and err_1786["error"]["code"] == "invalid-field"

    asyncio.run(scenario())


def test_can_codecs_v1_golden_18byte_raw_11_29_and_atomicity(tmp_path: Path) -> None:
    """Verify v1 Codec YAML golden 18B J1939 payload, Raw CAN 11/29-bit distinction, and atomic rejection."""
    root = _make_root(tmp_path)
    golden_yaml = """\
vehicle_sil_codec: 1
namespace: bench
messages:
  - name: Golden18
    proprietary_b: 0x0A
    length: 18
    selector: {start_bit: 0, length: 64, value: 18446744073709551615}
    signals:
      - {name: wide_enum, start_bit: 64, length: 64, values: {hi_id: 9007199254740993}}
      - {name: be_scaled, start_bit: 135, length: 16, byte_order: big, scale: 1/8, offset: -1}
  - name: Raw11
    can_id: 0x123
    extended: false
    length: 8
    signals:
      - {name: v11, start_bit: 0, length: 8}
  - name: Raw29
    can_id: 0x123
    extended: true
    length: 8
    signals:
      - {name: v29, start_bit: 0, length: 8, scale: 2}
"""

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            st, reg = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "golden.yaml", "text": golden_yaml},
            )
            assert st == 200, reg

            # Decode golden 18-byte J1939 payload via GUI HTTP.
            st, dec = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xFF0A,
                    "sa": 0x80,
                    "transport": "bam",
                    "status": "complete",
                    "expected_length": 18,
                    "data": "FFFFFFFFFFFFFFFF01000000000020000018",
                },
            )
            assert st == 200, dec
            CanCodecDecodeResponse.model_validate(dec)
            assert dec["status"] == "decoded"
            assert dec["definition"]["name"] == "Golden18"
            sigs = {s["name"]: s for s in dec["signals"]}
            assert sigs["wide_enum"]["raw"] == "9007199254740993"
            assert sigs["wide_enum"]["enum_name"] == "hi_id"
            assert sigs["be_scaled"]["raw"] == "24"
            assert sigs["be_scaled"]["physical"] == 2.0

            # Same numeric can_id 0x123 resolves distinctly by extended flag (11-bit vs 29-bit).
            st11, d11 = await env.client.post(
                "api/can-codecs/decode",
                {"kind": "raw", "network": "CAN1", "can_id": 0x123, "extended": False, "data": "0A00000000000000"},
            )
            st29, d29 = await env.client.post(
                "api/can-codecs/decode",
                {"kind": "raw", "network": "CAN1", "can_id": 0x123, "extended": True, "data": "0A00000000000000"},
            )
            assert st11 == 200 and d11["definition"]["name"] == "Raw11" and d11["signals"][0]["physical"] == 10.0
            assert st29 == 200 and d29["definition"]["name"] == "Raw29" and d29["signals"][0]["physical"] == 20.0

            # Rejected legacy/invalid YAML registration leaves existing codecs and decode results intact (atomicity).
            for bad_text in (
                "messages:\n  - {name: LegacyNoHeader, can_id: 0x200}\n",
                "vehicle_sil_codec: 1\nmessages:\n  - {name: BadBin, can_id: 0b1010}\n",
            ):
                st_bad, err_bad = await env.client.post(
                    "api/can-codecs/register",
                    {"network": "CAN1", "filename": "bad.yaml", "text": bad_text},
                )
                assert st_bad == 422 and err_bad["error"]["code"] == "invalid-codec"

            st_after, dec_after = await env.client.post(
                "api/can-codecs/decode",
                {
                    "kind": "j1939",
                    "network": "CAN1",
                    "pgn": 0xFF0A,
                    "sa": 0x80,
                    "transport": "bam",
                    "status": "complete",
                    "expected_length": 18,
                    "data": "FFFFFFFFFFFFFFFF01000000000020000018",
                },
            )
            assert st_after == 200 and dec_after["status"] == "decoded"
            assert {s["name"]: s["raw"] for s in dec_after["signals"]}["wide_enum"] == "9007199254740993"

    asyncio.run(scenario())


def test_can_codecs_yaml_and_dbc_contract_parity(tmp_path: Path) -> None:
    root = _make_root(tmp_path)
    base_yaml = (
        "vehicle_sil_codec: 1\n"
        "namespace: bench\n"
        "messages:\n"
        "  - name: ParityMsg\n"
        "    proprietary_b: 0x0B\n"
        "    signals:\n"
        "      - name: load\n"
        "        start_bit: 0\n"
        "        length: 8\n"
        "        min: 10\n"
        "        max: 200\n"
        '        unit: "%" #percent\n'
    )
    (root / "codecs" / "single_bom.yaml").write_bytes(b"\xef\xbb\xbf" + base_yaml.encode("utf-8"))
    (root / "codecs" / "double_bom.yaml").write_bytes(b"\xef\xbb\xbf\xef\xbb\xbf" + base_yaml.encode("utf-8"))
    (root / "codecs" / "bare_cr.yaml").write_bytes(base_yaml.replace("\n", "\r").encode("utf-8"))
    (root / "codecs" / "cp932.dbc").write_bytes(
        (
            'VERSION ""\n'
            "BO_ 256 Engine: 8 ECU\n"
            ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
            'CM_ BO_ 256 "エンジン回転数・制御信号";\n'
        ).encode("cp932")
    )
    (root / "codecs" / "utf8_jp.dbc").write_bytes(
        b"\xef\xbb\xbf"
        + (
            'VERSION ""\n'
            "BO_ 257 EngineUtf8: 8 ECU\n"
            ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
            'CM_ BO_ 257 "エンジン回転数・制御信号！";\n'
        ).encode("utf-8")
    )
    (root / "codecs" / "valid_cp1252.dbc").write_bytes(
        (
            'VERSION ""\n'
            "BO_ 258 Climate: 8 ECU\n"
            ' SG_ Temp : 0|16@1+ (0.1,-40) [-40|120] "°C" Vector__XXX\n'
            'CM_ BO_ 258 "Temperatur € ä – OK";\n'
        ).encode("cp1252")
    )

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            # 1. Double BOM rejected on BOTH file and text endpoints; single BOM accepted on BOTH.
            st, err = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/double_bom.yaml"}
            )
            assert st == 422 and err["error"]["code"] == "invalid-codec", (st, err)
            assert "BOM" in err["error"]["message"]

            st, err = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "double_bom.yaml", "text": "\ufeff\ufeff" + base_yaml},
            )
            assert st == 422 and err["error"]["code"] == "invalid-codec", (st, err)
            assert "BOM" in err["error"]["message"]

            st, reg = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/single_bom.yaml"}
            )
            assert st == 200, reg
            await env.client.post("api/can-codecs/unregister", {"all": True})

            st, reg = await env.client.post(
                "api/can-codecs/register",
                {"network": "CAN1", "filename": "single_bom.yaml", "text": "\ufeff" + base_yaml},
            )
            assert st == 200, reg
            await env.client.post("api/can-codecs/unregister", {"all": True})

            # 2. Bare CR file, unquoted '%', adjacent quoted '#' comment, '---' same-line map, raw_min -> 422.
            st, err = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/bare_cr.yaml"}
            )
            assert st == 422 and err["error"]["code"] == "invalid-codec", (st, err)

            for bad_text in (
                "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n"
                "    signals:\n      - name: s\n        start_bit: 0\n        length: 8\n        unit: %\n",
                "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n"
                '    signals:\n      - name: s\n        start_bit: 0\n        length: 8\n        unit: "rpm"#speed\n',
                "--- vehicle_sil_codec: 1\nmessages: []\n",
                "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n"
                "    signals:\n      - {name: s, start_bit: 0, length: 8, raw_min: 10}\n",
            ):
                st, err = await env.client.post(
                    "api/can-codecs/register",
                    {"network": "CAN1", "filename": "bad.yaml", "text": bad_text},
                )
                assert st == 422 and err["error"]["code"] == "invalid-codec", (bad_text, st, err)

            # 3. CP932/Shift-JIS DBC returns structured 422 invalid-codec (invalid-encoding);
            #    valid UTF-8 Japanese DBC and valid CP1252 DBC succeed.
            st, err = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/cp932.dbc"}
            )
            assert st == 422, (st, err)
            assert err["error"]["code"] == "invalid-codec", err
            assert err["error"]["detail"]["reason"] == "invalid-encoding", err

            st, reg_utf8 = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/utf8_jp.dbc"}
            )
            assert st == 200, reg_utf8

            st, reg_cp1252 = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/valid_cp1252.dbc"}
            )
            assert st == 200, reg_cp1252

    asyncio.run(scenario())


def test_codec_revision_monotonic_across_register_unregister_and_decode(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (root / "codecs").mkdir()
    (root / "codecs" / "engine.yaml").write_text(
        "vehicle_sil_codec: 1\nmessages:\n  - name: EngineRaw\n    can_id: 0x100\n    length: 8\n"
        "    signals:\n      - {name: speed, start_bit: 0, length: 16, scale: 0.125, unit: rpm, indicators: none}\n",
        encoding="utf-8",
    )

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            st0, list0 = await env.client.get("api/can-codecs")
            assert st0 == 200
            if not list0["available"]:
                pytest.skip(f"native codec library unavailable: {list0['reason']}")
            assert list0["codec_revision"] == 0
            assert list0["sync_warnings"] == []

            # Register bumps codec_revision 0 -> 1 and tags origin="user".
            st_reg, reg = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/engine.yaml"}
            )
            assert st_reg == 200, reg
            assert reg["codec_revision"] == 1
            assert reg["codec"]["origin"] == "user"

            # Decode reports current codec_revision without bumping it.
            st_dec, dec = await env.client.post(
                "api/can-codecs/decode",
                {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "data": "4006000000000000"},
            )
            assert st_dec == 200 and dec["codec_revision"] == 1

            # Failed register (conflict) and no-op unregister do NOT bump codec_revision.
            st_conf, _ = await env.client.post(
                "api/can-codecs/register", {"network": "CAN1", "file": "codecs/engine.yaml"}
            )
            assert st_conf == 409
            st_miss, _ = await env.client.post("api/can-codecs/unregister", {"id": "codec-999"})
            assert st_miss == 404
            st_noop, noop = await env.client.post("api/can-codecs/unregister", {"network": "CAN_EMPTY"})
            assert st_noop == 200 and noop["removed_ids"] == [] and noop["codec_revision"] == 1

            # Removing an active codec bumps codec_revision 1 -> 2.
            st_unreg, unreg = await env.client.post("api/can-codecs/unregister", {"id": reg["codec"]["id"]})
            assert st_unreg == 200 and unreg["removed_ids"] == [reg["codec"]["id"]]
            assert unreg["codec_revision"] == 2

    asyncio.run(scenario())


def test_sync_config_codecs_fingerprint_config_switch_dismissal_and_warnings(tmp_path: Path) -> None:
    import os
    from fake_runtime import FakeLauncher, default_check_result
    from vehicle_sil_gui.config_service import ConfigService, file_sha256

    root = tmp_path / "root"
    root.mkdir()
    for name in ("simulation.yaml", "alt.yaml"):
        (root / name).write_text(
            "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
            encoding="utf-8",
        )
    codecs_dir = root / "codecs"
    codecs_dir.mkdir()
    eng_path = codecs_dir / "engine.yaml"
    eng_path.write_text(
        "vehicle_sil_codec: 1\nmessages:\n  - name: EngineRaw\n    can_id: 0x100\n    length: 8\n"
        "    signals:\n      - {name: speed, start_bit: 0, length: 16, scale: 0.125, unit: rpm, indicators: none}\n",
        encoding="utf-8",
    )
    user_path = codecs_dir / "user.yaml"
    user_path.write_text(
        "vehicle_sil_codec: 1\nmessages:\n  - name: UserRaw\n    can_id: 0x200\n    length: 8\n"
        "    signals:\n      - {name: load, start_bit: 0, length: 8, indicators: none}\n",
        encoding="utf-8",
    )
    alt_path = codecs_dir / "alt.yaml"
    alt_path.write_text(
        "vehicle_sil_codec: 1\nmessages:\n  - name: AltRaw\n    can_id: 0x300\n    length: 8\n"
        "    signals:\n      - {name: torque, start_bit: 0, length: 8, indicators: none}\n",
        encoding="utf-8",
    )
    broken_path = codecs_dir / "broken.yaml"
    broken_path.write_text("vehicle_sil_codec: 99\nmessages: []\n", encoding="utf-8")

    networks_by_cfg: dict[str, list[dict]] = {
        "simulation.yaml": [
            {"name": "CAN1", "codecs": [{"file": "codecs/engine.yaml", "dbc_mode": "j1939", "line": 4}]},
        ],
        "alt.yaml": [
            {"name": "CAN3", "codecs": [{"file": "codecs/alt.yaml", "dbc_mode": "raw", "line": 5}]},
        ],
    }

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        cfg_arg = next(a for a in reversed(argv) if a.endswith(".yaml"))
        rel = Path(cfg_arg).name
        res = default_check_result(rel)
        res["networks"] = networks_by_cfg[rel]
        res["file_sha256"] = file_sha256(root / rel)
        return 0, res

    async def main() -> None:
        codec_svc = CanCodecService(instance="inst-1", root=ConfigRoot(root))
        if not (await codec_svc.list_codecs())["available"]:
            codec_svc.close()
            pytest.skip("native codec library unavailable")
        cfg_svc = ConfigService(
            root,
            FakeLauncher(),
            check_runner=fake_check,
            on_check_completed=codec_svc.sync_config_codecs,
        )
        try:
            # 1. Initial check syncs configured codec with origin="config".
            await cfg_svc.check({"file": "simulation.yaml"})
            listed1 = await codec_svc.list_codecs()
            assert listed1["codec_revision"] == 1
            assert listed1["sync_warnings"] == []
            assert len(listed1["items"]) == 1
            first_id = listed1["items"][0]["id"]
            assert listed1["items"][0]["origin"] == "config"
            assert listed1["items"][0]["file"] == "codecs/engine.yaml"

            # 2. Re-checking unchanged file produces zero churn (same id, same codec_revision).
            await cfg_svc.check({"file": "simulation.yaml"})
            listed2 = await codec_svc.list_codecs()
            assert listed2["codec_revision"] == 1
            assert [it["id"] for it in listed2["items"]] == [first_id]

            # 3. Updating file on disk triggers clean replacement and bumps codec_revision.
            eng_path.write_text(
                "vehicle_sil_codec: 1\nmessages:\n  - name: EngineRawV2\n    can_id: 0x100\n    length: 8\n"
                "    signals:\n      - {name: speed, start_bit: 0, length: 16, scale: 0.25, unit: rpm, indicators: none}\n",
                encoding="utf-8",
            )
            st_ns = eng_path.stat().st_mtime_ns + 1_000_000
            os.utime(eng_path, ns=(st_ns, st_ns))
            await cfg_svc.check({"file": "simulation.yaml"})
            listed3 = await codec_svc.list_codecs()
            assert listed3["codec_revision"] > 1
            assert listed3["items"][0]["id"] != first_id
            assert listed3["items"][0]["origin"] == "config"

            # 4. Register user codec on CAN2, then switch config -> CAN1 config codec removed, CAN2 user codec preserved!
            from vehicle_sil_gui.contracts import CanCodecRegisterFileRequest, CanCodecUnregisterRequest

            user_reg = await codec_svc.register(CanCodecRegisterFileRequest(network="CAN2", file="codecs/user.yaml"))
            user_id = user_reg["codec"]["id"]
            assert user_reg["codec"]["origin"] == "user"

            await cfg_svc.check({"file": "alt.yaml"})
            listed_alt = await codec_svc.list_codecs()
            by_net = {it["network"]: it for it in listed_alt["items"]}
            assert set(by_net) == {"CAN2", "CAN3"}
            assert by_net["CAN2"]["id"] == user_id and by_net["CAN2"]["origin"] == "user"
            assert by_net["CAN3"]["file"] == "codecs/alt.yaml" and by_net["CAN3"]["origin"] == "config"

            # 5. Explicit unregister of config codec dismisses it on re-check until config switch or manual register.
            alt_id = by_net["CAN3"]["id"]
            await codec_svc.unregister(CanCodecUnregisterRequest(id=alt_id))
            rev_after_dismiss = (await codec_svc.list_codecs())["codec_revision"]
            await cfg_svc.check({"file": "alt.yaml"})
            after_recheck = await codec_svc.list_codecs()
            assert after_recheck["codec_revision"] == rev_after_dismiss
            assert [it["network"] for it in after_recheck["items"]] == ["CAN2"]

            # Switching away to simulation.yaml and back to alt.yaml clears dismissal.
            await cfg_svc.check({"file": "simulation.yaml"})
            await cfg_svc.check({"file": "alt.yaml"})
            assert {it["network"] for it in (await codec_svc.list_codecs())["items"]} == {"CAN2", "CAN3"}

            # 6. Non-blocking sync_warnings on path escape, user conflict, and invalid codec.
            networks_by_cfg["simulation.yaml"] = [
                {
                    "name": "CAN2",
                    "codecs": [
                        {"file": "../outside.yaml", "dbc_mode": "j1939", "line": 2},
                        {"file": "codecs/user.yaml", "dbc_mode": "j1939", "line": 3},
                        {"file": "codecs/broken.yaml", "dbc_mode": "j1939", "line": 4},
                    ],
                },
            ]
            chk_warn = await cfg_svc.check({"file": "simulation.yaml"})
            assert chk_warn["exit_code"] == 0
            warn_list = await codec_svc.list_codecs()
            warn_codes = [w["code"] for w in warn_list["sync_warnings"]]
            assert "outside-root" in warn_codes
            assert "codec-conflict" in warn_codes
            assert "invalid-codec" in warn_codes
            # User codec on CAN2 remains intact!
            assert [it["id"] for it in warn_list["items"]] == [user_id]
        finally:
            await cfg_svc.cleanup()
            codec_svc.close()

    asyncio.run(main())
