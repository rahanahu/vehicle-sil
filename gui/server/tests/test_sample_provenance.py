"""Tests for sample connection provenance (`sample_connection_id`) and server feature advertisement."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from vehicle_sil_gui import contracts as C
from vehicle_sil_gui import control
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
from vehicle_sil_gui.variables import Limits, Variables, Watch

MS = 1_000_000

SCHEMA = [
    {"name": "rpm", "type": "integer", "role": "output", "unit": "rpm", "min": None, "max": None,
     "step": None, "description": "", "enum": [], "builtin": False, "availability": None},
]


class _ProvenanceSource:
    """In-memory ControlSource stub returning explicitly stamped ListSample origins."""

    def __init__(self) -> None:
        self.time = TimeInfo(0, paused=False, running=True, ended=False, holding=False, time_epoch=1)
        self.samples: dict[str, ListSample | None] = {}
        self.peer_connected: dict[str, bool] = {}
        self.peer_incarnation: dict[str, str] = {}
        self.sink = None
        self.closed = False

    def start(self, sink) -> None:
        self.sink = sink

    async def close(self) -> None:
        self.closed = True

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        del timeout_s, settle
        return SnapshotInfo(
            time=self.time,
            samples={p: self.samples.get(p) for p in peers},
            consistent=self.time.paused and not self.time.ended,
            settled=self.time.paused and not self.time.ended,
            peer_incarnation={p: self.peer_incarnation[p] for p in peers if p in self.peer_incarnation},
            peer_connected={p: self.peer_connected[p] for p in peers if p in self.peer_connected},
        )


def _make_variables(source: _ProvenanceSource) -> Variables:
    v = Variables("run-1", lambda _: None, limits=Limits())
    v.connect(source)
    return v


def test_snapshot_origin_and_read_snapshot_capture_connection_id() -> None:
    snap_proto = SimpleNamespace(time_ns=50 * MS, sequence=7, values=[])
    s_default = control._Snapshot("inc-a", snap_proto)
    assert s_default.origin == 0
    s_conn = control._Snapshot("inc-a", snap_proto, 42)
    assert s_conn.origin == 42
    s_neg = control._Snapshot("inc-a", snap_proto, -5)
    assert s_neg.origin == 0

    class _FakePb:
        class GetSnapshotRequest:
            def __init__(self, **kwargs):
                self.kwargs = kwargs

    class _FakeRow:
        def __init__(self, peer: str, inc: str, connected: bool, conn_id: int, has_snap: bool = True):
            self.peer = peer
            self.incarnation = inc
            self.connected = connected
            self.connection_id = conn_id
            self.virtual_time = True
            self.settled = True
            self.availability = []
            self.snapshot = snap_proto
            self._has_snap = has_snap

        def HasField(self, name: str) -> bool:
            return name == "snapshot" and self._has_snap

    async def run() -> None:
        src = object.__new__(control.GrpcSource)
        src._closed = False
        src._pb = _FakePb
        src._stub = SimpleNamespace(GetSnapshot=object())
        src._peer_var_names = {}

        async def fake_unary(*_args, **_kwargs):
            return SimpleNamespace(
                time=SimpleNamespace(now_ns=50 * MS, paused=False, running=True, ended=False, holding=False, time_epoch=1),
                consistent=False,
                settled=False,
                values=[
                    _FakeRow("Engine", "e1", True, 5, has_snap=True),
                    _FakeRow("Detached", "d1", False, 9, has_snap=True),
                    _FakeRow("Waiting", "w1", True, 11, has_snap=False),
                ],
            )

        src._unary = fake_unary  # type: ignore[method-assign]
        info = await src.read_snapshot(["Engine", "Detached", "Waiting"], 1.0, settle=False)
        assert info.samples["Engine"] is not None
        assert info.samples["Engine"].origin == 5
        assert info.samples["Detached"] is not None
        # Disconnected row must never carry a positive live connection origin.
        assert info.samples["Detached"].origin == 0
        assert info.samples["Waiting"] is None

    asyncio.run(run())


def test_cached_sample_keeps_acquisition_origin_and_never_backfills_new_roster_id() -> None:
    async def main() -> None:
        src = _ProvenanceSource()
        v = _make_variables(src)
        watch = Watch(1, None, 0.02, 0.0, lambda _: None)

        v.on_peers([
            PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1),
            PeerInfo("Dashboard", "d1", True, SCHEMA, connection_id=2),
        ], [])
        v.on_synced()

        src.time = TimeInfo(100 * MS, paused=False, running=True, ended=False, time_epoch=1)
        src.samples["Engine"] = ListSample("e1", 100 * MS, 10, [1200], origin=1)
        src.samples["Dashboard"] = ListSample("d1", 100 * MS, 20, [50], origin=2)
        src.peer_incarnation = {"Engine": "e1", "Dashboard": "d1"}
        src.peer_connected = {"Engine": True, "Dashboard": True}
        await v.refresh({"Engine", "Dashboard"})

        msg1 = v.values_message(watch)
        assert msg1["peers"]["Engine"]["sample_connection_id"] == 1
        assert msg1["peers"]["Engine"]["values"] == {"rpm": 1200}
        assert msg1["peers"]["Dashboard"]["sample_connection_id"] == 2
        assert msg1["peers"]["Dashboard"]["values"] == {"rpm": 50}

        # Same-incarnation reconnect for Engine: connection_id advances 1 -> 3, Dashboard stays 2.
        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=3)], [])

        # Without a new Engine sample, cached sample MUST keep acquisition origin 1 (never backfilled to 3!).
        msg2 = v.values_message(watch)
        assert msg2["peers"]["Engine"]["sample_connection_id"] == 1
        assert msg2["peers"]["Engine"]["values"] == {"rpm": 1200}
        assert msg2["peers"]["Dashboard"]["sample_connection_id"] == 2

        # Late GetSnapshot carrying origin=1 (stale connection) MUST be rejected and MUST NOT clear awaiting_live_sample.
        src.time = TimeInfo(110 * MS, paused=False, running=True, ended=False, time_epoch=1)
        src.samples["Engine"] = ListSample("e1", 110 * MS, 11, [1250], origin=1)
        await v.refresh({"Engine"})
        assert "Engine" in v._awaiting_live_sample
        assert v.peers["Engine"].read is None
        msg3 = v.values_message(watch)
        assert msg3["peers"]["Engine"]["sample_connection_id"] == 1
        assert msg3["peers"]["Engine"]["sample_seq"] == 10
        assert msg3["peers"]["Engine"]["values"] == {"rpm": 1200}

        # Disconnected/zero-origin sample MUST also be rejected and never overwrite known origin=1.
        src.samples["Engine"] = ListSample("e1", 115 * MS, 12, [1260], origin=0)
        await v.refresh({"Engine"})
        assert "Engine" in v._awaiting_live_sample
        assert v.peers["Engine"].sample.origin == 1

        # Fresh sample from origin=3 (even with same value 1200) is accepted and clears awaiting_live_sample.
        src.time = TimeInfo(120 * MS, paused=False, running=True, ended=False, time_epoch=1)
        src.samples["Engine"] = ListSample("e1", 120 * MS, 13, [1200], origin=3)
        await v.refresh({"Engine"})
        assert "Engine" not in v._awaiting_live_sample
        msg4 = v.values_message(watch)
        assert msg4["peers"]["Engine"]["sample_connection_id"] == 3
        assert msg4["peers"]["Engine"]["sample_seq"] == 13
        assert msg4["peers"]["Engine"]["values"] == {"rpm": 1200}
        assert msg4["peers"]["Dashboard"]["sample_connection_id"] == 2

    asyncio.run(main())


def test_late_same_seq_old_origin_does_not_confirm_paused_read_or_clear_awaiting() -> None:
    """A late snapshot with the same seq as the cached sample but old origin must not confirm read or clear awaiting."""
    async def main() -> None:
        src = _ProvenanceSource()
        v = _make_variables(src)
        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        src.time = TimeInfo(100 * MS, paused=True, running=True, ended=False, time_epoch=2)
        src.samples["Engine"] = ListSample("e1", 100 * MS, 10, [900], origin=1)
        src.peer_incarnation = {"Engine": "e1"}
        src.peer_connected = {"Engine": True}
        await v.refresh({"Engine"})
        assert v.peers["Engine"].read is not None

        # Reconnect same incarnation: connection_id 1 -> 2.
        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=2)], [])
        assert "Engine" in v._awaiting_live_sample

        # Late GetSnapshot returns the exact same (inc="e1", seq=10, origin=1).
        await v.refresh({"Engine"}, force=True)
        assert "Engine" in v._awaiting_live_sample
        assert v.peers["Engine"].read is None

        # Once conn=2 produces seq=11, origin=2, read confirms cleanly.
        src.samples["Engine"] = ListSample("e1", 100 * MS, 11, [900], origin=2)
        await v.refresh({"Engine"}, force=True)
        assert "Engine" not in v._awaiting_live_sample
        assert v.peers["Engine"].read is not None
        assert v.peers["Engine"].sample.origin == 2

    asyncio.run(main())


def test_zero_origin_cannot_overwrite_known_origin_even_when_peer_connection_id_is_zero() -> None:
    async def main() -> None:
        src = _ProvenanceSource()
        v = _make_variables(src)
        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=4)], [])
        v.on_synced()
        assert v._take_sample("Engine", ListSample("e1", 10 * MS, 1, [500], origin=4)) is not None
        # Peer temporarily loses live connection_id (e.g. disconnected placeholder with connection_id=0).
        v.on_peers([PeerInfo("Engine", "e1", False, SCHEMA, connection_id=0)], [])
        assert v._take_sample("Engine", ListSample("e1", 20 * MS, 2, [600], origin=0)) is None
        assert v.peers["Engine"].sample.origin == 4
        assert v.peers["Engine"].sample.sequence == 1
        await v.close()

    asyncio.run(main())


def test_contracts_advertise_sample_provenance_feature_and_validate_sample_connection_id() -> None:
    assert C.PROTOCOL == 7
    assert C.SAMPLE_PROVENANCE_FEATURE == "sample-provenance-v1"
    assert C.SAMPLE_PROVENANCE_FEATURE in C.SERVER_FEATURES

    # PeerValuesSnapshot accepts both explicit sample_connection_id and omitted (backward-compatible schema).
    snap_with = C.PeerValuesSnapshot.model_validate({
        "sample_connection_id": 3, "sample_ms": 10, "sample_ns": 10 * MS, "sample_seq": 1, "values": {"rpm": 0},
    })
    assert snap_with.sample_connection_id == 3
    snap_without = C.PeerValuesSnapshot.model_validate({
        "sample_ms": 10, "values": {"rpm": 0},
    })
    assert snap_without.sample_connection_id is None
    with pytest.raises(ValidationError):
        C.PeerValuesSnapshot.model_validate({"sample_connection_id": -1, "sample_ms": 10, "values": {"rpm": 0}})
    with pytest.raises(ValidationError):
        C.PeerValuesSnapshot.model_validate({"sample_connection_id": True, "sample_ms": 10, "values": {"rpm": 0}})

    # WsHelloMessage and AppResponse accept features and default to [] when omitted.
    hello_base = {
        "type": "hello",
        "vehicle_sil_gui": 7,
        "version": "0.15.0",
        "instance": "inst-1",
        "stream_seq": 0,
        "session": None,
        "allowed": {
            "start": {"ok": True, "reason": None, "message": None},
            "stop": {"ok": False, "reason": "not-running", "message": "none"},
            "force": {"ok": False, "reason": "not-running", "message": "none"},
            "save": {"ok": True, "reason": None, "message": None, "caution": None},
        },
        "replay": None,
        "runtime": {"mode": "cold", "state": "idle", "config": None, "reason": None, "message": None},
    }
    assert C.WsHelloMessage.model_validate(hello_base).features == []
    hello_feat = C.WsHelloMessage.model_validate({**hello_base, "features": ["sample-provenance-v1"]})
    assert hello_feat.features == ["sample-provenance-v1"]
    with pytest.raises(ValidationError):
        C.WsHelloMessage.model_validate({**hello_base, "features": [""]})


def test_real_gui_server_app_hello_and_values_emit_provenance_and_features(tmp_path: Path, control_env: dict[str, str]) -> None:
    from conftest import run_stub_gui
    from vehicle_sil_gui import contracts as _C

    async def talk(c) -> None:
        status, app = await c.get("api/app")
        assert status == 200
        assert app["vehicle_sil_gui"] == _C.PROTOCOL
        assert _C.SAMPLE_PROVENANCE_FEATURE in app["features"]

        ws = await c.ws()
        got = await ws.until(lambda m: m["type"] == "synced")
        hello = got[0]
        assert hello["type"] == "hello"
        assert hello["vehicle_sil_gui"] == _C.PROTOCOL
        assert _C.SAMPLE_PROVENANCE_FEATURE in hello["features"]
        await ws.close()

    run_stub_gui(talk, tmp_path, env=control_env)
