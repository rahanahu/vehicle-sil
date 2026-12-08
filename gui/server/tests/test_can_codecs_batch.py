"""Tests for POST /api/can-codecs/decode-batch (mixed Raw/J1939 batching, limits, single to_thread)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import threading
from typing import Any

import pytest
from fake_runtime import in_process_gui

from vehicle_sil_gui.can_codec import CanCodecService, MAX_DECODE_BATCH_BODY
from vehicle_sil_gui.contracts import (
    CanCodecDecodeBatchRequest,
    CanCodecDecodeBatchResponse,
    CanCodecDecodeResponse,
    MAX_DECODE_BATCH_ITEMS,
)
from vehicle_sil_gui.paths import ConfigRoot


def _make_batch_root(tmp_path: Path) -> Path:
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
    (codecs_dir / "wide64.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "messages": [
                    {
                        "name": "Wide64",
                        "kind": "raw",
                        "can_id": 419361024,
                        "extended": True,
                        "length": 8,
                        "signals": [
                            {
                                "name": "counter64",
                                "start_bit": 0,
                                "length": 64,
                                "byte_order": "little",
                                "signed": False,
                                "kind": "numeric",
                                "scale": 1.0,
                                "offset": 0.0,
                                "raw_min": "0",
                                "raw_max": "18446744073709551615",
                                "unit": "",
                                "comment": "",
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    return root


def test_can_codecs_decode_batch_mixed_rows_limits_and_unavailable(tmp_path: Path) -> None:
    root = _make_batch_root(tmp_path)

    async def scenario() -> None:
        async with in_process_gui(root) as env:
            st_check, info = await env.client.get("api/can-codecs")
            assert st_check == 200
            if not info["available"]:
                pytest.skip(f"native codec library unavailable: {info['reason']}")

            for net, rel in (("CAN1", "codecs/engine.yaml"), ("CAN2", "codecs/wide64.json")):
                st_reg, reg_body = await env.client.post(
                    "api/can-codecs/register",
                    {"network": net, "file": rel},
                )
                assert st_reg == 200, reg_body

            # Empty batch succeeds and returns current codec_revision + empty items list.
            st_empty, empty_body = await env.client.post("api/can-codecs/decode-batch", {"items": []})
            assert st_empty == 200 and empty_body == {"codec_revision": 2, "items": []}
            CanCodecDecodeBatchResponse.model_validate(empty_body)

            tp_hex = bytes([0x2A, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xE8, 0x03]).hex().upper()
            batch_items: list[dict[str, Any]] = [
                {
                    "kind": "raw",
                    "network": "CAN1",
                    "can_id": 0x100,
                    "extended": False,
                    "data": "4006C80000000000",
                },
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
                {
                    "kind": "raw",
                    "network": "CAN2",
                    "can_id": 419361024,
                    "extended": True,
                    "data": "F0DEBC9A78563412",
                },
                {
                    "kind": "raw",
                    "network": "CAN_OTHER",
                    "can_id": 0x100,
                    "extended": False,
                    "data": "00" * 8,
                },
            ]

            st_batch, batch_resp = await env.client.post(
                "api/can-codecs/decode-batch",
                {"items": batch_items},
            )
            assert st_batch == 200, batch_resp
            CanCodecDecodeBatchResponse.model_validate(batch_resp)
            assert batch_resp["codec_revision"] == 2
            assert len(batch_resp["items"]) == len(batch_items)

            # Single-row POST /api/can-codecs/decode remains full detail and matches compact summaries 1:1.
            for idx, item_req in enumerate(batch_items):
                st_one, one_resp = await env.client.post("api/can-codecs/decode", item_req)
                assert st_one == 200, one_resp
                CanCodecDecodeResponse.model_validate(one_resp)
                assert one_resp["codec_revision"] == 2
                summary = batch_resp["items"][idx]
                if not one_resp["matched"]:
                    assert summary is None
                else:
                    assert summary is not None
                    assert summary["status"] == one_resp["status"]
                    assert summary["message_name"] == one_resp["definition"]["name"]
                    assert summary["source_id"] == one_resp["source_id"]
                    assert summary["total_signals"] == len(one_resp["signals"])

            assert batch_resp["items"][0]["total_signals"] == 2
            assert [s["name"] for s in batch_resp["items"][0]["signals"]] == ["speed", "inv_temp"]
            assert batch_resp["items"][1]["message_name"] == "PropATp" and batch_resp["items"][1]["status"] == "decoded"
            assert batch_resp["items"][2]["status"] == "transfer_incomplete"
            assert batch_resp["items"][2]["transfer_status"] == "aborted_by_sender"
            assert batch_resp["items"][2]["message_name"] == "PropATp"
            assert batch_resp["items"][2]["signals"] == [] and batch_resp["items"][2]["total_signals"] == 0
            assert batch_resp["items"][3]["signals"][0]["exact"] == str(0x123456789ABCDEF0)
            assert batch_resp["items"][4] is None

            # max_signals caps returned signals while keeping total_signals authoritative.
            st_cap, cap_resp = await env.client.post(
                "api/can-codecs/decode-batch",
                {"items": [batch_items[0]], "max_signals": 1},
            )
            assert st_cap == 200, cap_resp
            CanCodecDecodeBatchResponse.model_validate(cap_resp)
            assert len(cap_resp["items"][0]["signals"]) == 1
            assert cap_resp["items"][0]["total_signals"] == 2

            # Upper item count limit (> MAX_DECODE_BATCH_ITEMS) -> 400 invalid-field.
            over_count = [
                {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "data": ""}
                for _ in range(MAX_DECODE_BATCH_ITEMS + 1)
            ]
            st_over, over_err = await env.client.post(
                "api/can-codecs/decode-batch",
                {"items": over_count},
            )
            assert st_over == 400 and over_err["error"]["code"] == "invalid-field", (st_over, over_err)

            # Body-size upper limit (> MAX_DECODE_BATCH_BODY) -> 413 too-large.
            oversized_raw = (
                b'{"items":[{"kind":"raw","network":"'
                + (b"N" * (MAX_DECODE_BATCH_BODY + 1024))
                + b'","can_id":1,"extended":false}]}'
            )
            st_big, big_err = await env.client.post("api/can-codecs/decode-batch", raw=oversized_raw)
            assert st_big == 413 and big_err["error"]["code"] == "too-large", (st_big, big_err)

            # Invalid item / max_signals / unknown field -> 400 invalid-field.
            for bad_payload in (
                {"items": "not-a-list"},
                {"items": [], "extra": True},
                {"items": [], "max_signals": 0},
                {"items": [], "max_signals": 65},
                {"items": [], "max_signals": True},
                {"items": [], "max_signals": None},
                {"items": [{"kind": "unknown", "network": "CAN1"}]},
                {"items": [{"kind": "raw", "network": "CAN1", "can_id": 0x800, "extended": False}]},
            ):
                st_bad, bad_err = await env.client.post("api/can-codecs/decode-batch", bad_payload)
                assert st_bad == 400 and bad_err["error"]["code"] == "invalid-field", (bad_payload, st_bad, bad_err)

        # Unavailable native codec library returns 503 codec-unavailable even for empty batch.
        def broken_factory() -> Any:
            raise RuntimeError("native codec library disabled for test")

        async with in_process_gui(root, can_codec_registry_factory=broken_factory) as unavail_env:
            st_503, err_503 = await unavail_env.client.post("api/can-codecs/decode-batch", {"items": []})
            assert st_503 == 503 and err_503["error"]["code"] == "codec-unavailable", (st_503, err_503)

    asyncio.run(scenario())


def test_decode_batch_executes_in_single_to_thread_call(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = _make_batch_root(tmp_path)
    calls: list[tuple[str, int]] = []
    orig_to_thread = asyncio.to_thread

    async def spy_to_thread(func: Any, /, *args: Any, **kwargs: Any) -> Any:
        calls.append((getattr(func, "__name__", repr(func)), threading.get_ident()))
        return await orig_to_thread(func, *args, **kwargs)

    class _FakeRegistry:
        def __init__(self) -> None:
            self.worker_threads: set[int] = set()
            self.decoded = 0
            self.batch_calls = 0
            self.seen_max_signals: list[int] = []

        def close(self) -> None:
            return None

        def decode_summary_batch(
            self,
            items: list[dict[str, Any]],
            *,
            max_signals: int = 6,
        ) -> dict[str, Any]:
            self.worker_threads.add(threading.get_ident())
            self.batch_calls += 1
            self.seen_max_signals.append(max_signals)
            self.decoded += len(items)
            return {"codec_revision": 0, "items": [None for _ in items]}

    fake_reg = _FakeRegistry()
    svc = CanCodecService(instance="inst-1", root=ConfigRoot(root), registry_factory=lambda: fake_reg)
    monkeypatch.setattr(asyncio, "to_thread", spy_to_thread)

    req = CanCodecDecodeBatchRequest.model_validate(
        {
            "max_signals": 4,
            "items": [
                {"kind": "raw", "network": "CAN1", "can_id": i + 1, "extended": False, "data": "0102"}
                for i in range(25)
            ]
            + [
                {"kind": "j1939", "network": "CAN1", "pgn": 0xFEF1, "sa": 0x00, "data": "00" * 8}
                for _ in range(25)
            ],
        }
    )

    async def run_batch() -> dict[str, Any]:
        return await svc.decode_batch(req)

    try:
        out = asyncio.run(run_batch())
    finally:
        svc.close()

    assert out["codec_revision"] == 0
    assert out["items"] == [None] * 50
    assert fake_reg.decoded == 50
    assert fake_reg.batch_calls == 1
    assert fake_reg.seen_max_signals == [4]
    assert len(calls) == 1
    assert len(fake_reg.worker_threads) == 1
