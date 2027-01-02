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
        # Peer temporarily loses live connection_id (e.g. disconnected placeholder or on_lost zeroing).
        v.on_peers([PeerInfo("Engine", "e1", False, SCHEMA, connection_id=0)], [])
        assert v._take_sample("Engine", ListSample("e1", 20 * MS, 2, [600], origin=0)) is None
        assert v.peers["Engine"].sample.origin == 4
        assert v.peers["Engine"].sample.sequence == 1
        await v.close()

    asyncio.run(main())


def test_check_stubs_requires_peer_values_connection_id(control_env: dict[str, str]) -> None:
    """check_stubs() must reject stubs lacking PeerValues.connection_id (field #8, uint64) at startup."""
    from vehicle_sil_gui.preflight import StartupError

    assert "connection_id" in control.REQUIRED_FIELDS["PeerValues"]
    lib = control.load()
    control.check_stubs(lib.pb, lib.rpc, where="real-stubs")

    def make_field(number: int, ftype: int, *, repeated: bool = False, oneof: str | None = None, msg_type=None):
        return SimpleNamespace(
            number=number,
            type=ftype,
            is_repeated=repeated,
            containing_oneof=SimpleNamespace(name=oneof) if oneof else None,
            message_type=msg_type,
        )

    row_desc = SimpleNamespace(
        name="Row",
        fields_by_name={
            "peer": make_field(1, control._PB_TYPE_STRING),
            "connection": make_field(2, control._PB_TYPE_UINT64),
            "reason": make_field(3, control._PB_TYPE_STRING),
        },
    )
    sc_desc = SimpleNamespace(
        name="StartCatalog",
        fields_by_name={"rows": make_field(1, control._PB_TYPE_MESSAGE, repeated=True, msg_type=row_desc)},
    )
    wt_desc = SimpleNamespace(
        name="WriteTarget",
        fields_by_name={
            "peer": make_field(1, control._PB_TYPE_STRING),
            "incarnation": make_field(2, control._PB_TYPE_STRING),
            "connection_id": make_field(3, control._PB_TYPE_UINT64),
        },
    )

    def make_pb_and_rpc(*, peer_values_conn_field: object | None):
        messages: dict[str, SimpleNamespace] = {
            msg_name: SimpleNamespace(
                name=msg_name,
                fields_by_name={fname: SimpleNamespace() for fname in fields},
            )
            for msg_name, fields in control.REQUIRED_FIELDS.items()
        }
        messages["WriteTarget"] = wt_desc
        messages["StartCatalog"] = sc_desc
        messages["PingReply"].fields_by_name["text"] = make_field(1, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["server_version"] = make_field(2, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["vehicle_sil"] = make_field(3, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["run"] = make_field(4, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["features"] = make_field(5, control._PB_TYPE_STRING, repeated=True)
        messages["PeerInfo"].fields_by_name["connection_id"] = make_field(11, control._PB_TYPE_UINT64)
        messages["GetValuesReply"].fields_by_name["connection_id"] = make_field(4, control._PB_TYPE_UINT64)
        messages["WatchRequest"].fields_by_name["start_catalog"] = make_field(10, control._PB_TYPE_BOOL)
        messages["Update"].fields_by_name["initial"] = make_field(
            11, control._PB_TYPE_MESSAGE, oneof="kind", msg_type=sc_desc,
        )
        messages["WriteRequest"].fields_by_name["targets"] = make_field(
            4, control._PB_TYPE_MESSAGE, repeated=True, msg_type=wt_desc,
        )
        messages["WriteReply"].fields_by_name["accepted_at_ns"] = make_field(2, control._PB_TYPE_SINT64)
        messages["WriteReply"].fields_by_name["operation"] = make_field(
            3, control._PB_TYPE_MESSAGE, msg_type=messages["Operation"],
        )
        if peer_values_conn_field is None:
            messages["PeerValues"].fields_by_name.pop("connection_id", None)
        else:
            messages["PeerValues"].fields_by_name["connection_id"] = peer_values_conn_field
        service = SimpleNamespace(methods=[SimpleNamespace(name=m) for m in control.REQUIRED_RPCS])
        pb = SimpleNamespace(
            DESCRIPTOR=SimpleNamespace(
                services_by_name={"ControlService": service},
                message_types_by_name=messages,
            )
        )

        class _Stub:
            def __init__(self, _ch) -> None:
                for m in control.REQUIRED_RPCS:
                    setattr(self, m, lambda *_a, **_kw: None)

        return pb, SimpleNamespace(ControlServiceStub=_Stub)

    pb_ok, rpc_ok = make_pb_and_rpc(peer_values_conn_field=make_field(8, control._PB_TYPE_UINT64))
    control.check_stubs(pb_ok, rpc_ok, where="ok")

    for label, field_desc in [
        ("missing", None),
        ("wrong-number", make_field(9, control._PB_TYPE_UINT64)),
        ("wrong-type", make_field(8, control._PB_TYPE_STRING)),
    ]:
        pb_bad, rpc_bad = make_pb_and_rpc(peer_values_conn_field=field_desc)
        with pytest.raises(StartupError) as exc_info:
            control.check_stubs(pb_bad, rpc_bad, where=label)
        assert exc_info.value.code == "stubs-stale"
        assert "PeerValues.connection_id" in str(exc_info.value)


def test_unattributed_and_invalid_origins_never_downgrade_or_bypass_reconnect() -> None:
    async def main() -> None:
        src = _ProvenanceSource()
        v = _make_variables(src)
        watch = Watch(1, None, 0.02, 0.0, lambda _: None)

        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        # Establish provenanced sample with origin=1.
        src.time = TimeInfo(50 * MS, paused=False, running=True, ended=False, time_epoch=1)
        src.samples["Engine"] = ListSample("e1", 50 * MS, 5, [500], origin=1)
        src.peer_incarnation = {"Engine": "e1"}
        src.peer_connected = {"Engine": True}
        await v.refresh({"Engine"})
        assert v.peers["Engine"].sample.origin == 1

        # Unattributed (origin=None), negative, bool, or zero samples must NOT overwrite positive origin=1.
        for bad_origin in (None, 0, -1, True):
            v.on_samples({"Engine": ListSample("e1", 70 * MS, 7, [700], origin=bad_origin)})  # type: ignore[arg-type]
            assert v.peers["Engine"].sample.origin == 1
            assert v.peers["Engine"].sample.sequence == 5
            msg = v.values_message(watch)
            assert msg["peers"]["Engine"]["sample_connection_id"] == 1
            assert msg["peers"]["Engine"]["values"]["rpm"] == 500

        # Same-incarnation reconnect (conn 1 -> 2) on a peer whose prior sample was unattributed:
        # unattributed samples must be rejected after positive connection_id advances.
        v2 = _make_variables(_ProvenanceSource())
        v2.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1)], [])
        v2.on_synced()
        assert v2._take_sample("Engine", ListSample("e1", 100 * MS, 10, [1000])) is not None
        v2.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=2)], [])
        assert "Engine" in v2._awaiting_live_sample
        assert v2._take_sample("Engine", ListSample("e1", 110 * MS, 11, [1100])) is None
        assert v2.peers["Engine"].sample.sequence == 10
        assert "Engine" in v2._awaiting_live_sample
        # Same-seq positive origin=2 must also NOT promote an old conn=1 sample across reconnect.
        assert v2._take_sample("Engine", ListSample("e1", 100 * MS, 10, [1000], origin=2)) is None
        assert "Engine" in v2._awaiting_live_sample
        # Only a strictly newer sample carrying origin=2 is accepted.
        assert v2._take_sample("Engine", ListSample("e1", 120 * MS, 12, [1200], origin=2)) is not None
        assert v2.peers["Engine"].sample.origin == 2

        await v.close()
        await v2.close()

    asyncio.run(main())


def test_same_sequence_provenance_upgrade_confirms_pause_without_promoting_stale_connections() -> None:
    async def main() -> None:
        # 1. Existing unattributed sample (origin=None, seq=10) at conn=1 upgraded by paused GetSnapshot(origin=1, seq=10).
        src1 = _ProvenanceSource()
        v1 = _make_variables(src1)
        w1 = Watch(1, None, 0.02, 0.0, lambda _: None)
        v1.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1)], [])
        v1.on_synced()
        v1.on_samples({"Engine": ListSample("e1", 100 * MS, 10, [1200])})

        src1.time = TimeInfo(100 * MS, paused=True, running=True, ended=False, time_epoch=2)
        src1.samples = {"Engine": ListSample("e1", 100 * MS, 10, [1200], origin=1)}
        src1.peer_incarnation = {"Engine": "e1"}
        src1.peer_connected = {"Engine": True}
        await v1.refresh({"Engine"}, force=True)
        msg1 = v1.values_message(w1)
        assert v1.peers["Engine"].read is not None
        assert v1.peers["Engine"].sample.origin == 1
        assert msg1["paused"] is True
        assert msg1["sim_ms"] == 100
        assert msg1["peers"]["Engine"]["sample_connection_id"] == 1

        # 2. Existing origin=0 sample (at conn=0) upgraded when conn advances 0 -> 1 and paused GetSnapshot returns (origin=1, seq=10).
        src2 = _ProvenanceSource()
        v2 = _make_variables(src2)
        w2 = Watch(1, None, 0.02, 0.0, lambda _: None)
        v2.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=0)], [])
        v2.on_synced()
        v2.on_samples({"Engine": ListSample("e1", 100 * MS, 10, [1200], origin=0)})
        v2.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=1)], [])
        assert "Engine" in v2._awaiting_live_sample

        src2.time = TimeInfo(100 * MS, paused=True, running=True, ended=False, time_epoch=2)
        src2.samples = {"Engine": ListSample("e1", 100 * MS, 10, [1200], origin=1)}
        src2.peer_incarnation = {"Engine": "e1"}
        src2.peer_connected = {"Engine": True}
        await v2.refresh({"Engine"}, force=True)
        msg2 = v2.values_message(w2)
        assert v2.peers["Engine"].read is not None
        assert "Engine" not in v2._awaiting_live_sample
        assert v2.peers["Engine"].sample.origin == 1
        assert msg2["paused"] is True
        assert msg2["sim_ms"] == 100
        assert msg2["peers"]["Engine"]["sample_connection_id"] == 1

        # 3. Same-sequence upgrade MUST NEVER cross distinct positive origins (origin=1 -> origin=2).
        v2.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, connection_id=2)], [])
        assert "Engine" in v2._awaiting_live_sample
        src2.samples = {"Engine": ListSample("e1", 100 * MS, 10, [1200], origin=2)}
        await v2.refresh({"Engine"}, force=True)
        assert v2.peers["Engine"].sample.origin == 1
        assert v2.peers["Engine"].read is None
        assert "Engine" in v2._awaiting_live_sample

        await v1.close()
        await v2.close()

    asyncio.run(main())


def test_unsolicited_watch_values_preserve_snapshot_attribution(control_env: dict[str, str]) -> None:
    """GrpcSource ignores Watch samples even when they appear to match the live connection."""
    lib = control.load()
    pb = lib.pb
    schema_pb = [pb.VariableInfo(name="rpm", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)]

    class _DummyTimer:
        def cancel(self) -> None:
            pass

    async def main() -> None:
        src = _ProvenanceSource()
        v = _make_variables(src)
        watch = Watch(1, None, 0.02, 0.0, lambda _: None)

        grpc_src = control.GrpcSource(lib, "127.0.0.1:1", None)
        try:
            grpc_src._sink = v

            def drain_batch(updates: list[object]) -> None:
                grpc_src._scheduled = True
                grpc_src._follow(iter(updates), _DummyTimer())
                grpc_src._take()

            # Peer announced on Watch with positive connection_id=1 + unsolicited Update.values (connection_id=0).
            drain_batch([
                pb.Update(peer=pb.PeerInfo(
                    participant="Engine", incarnation="e1", connected=True, connection_id=1,
                    has_agent=True, virtual_time=True, schema=schema_pb,
                )),
                pb.Update(initial_done=True),
                pb.Update(values=pb.PeerValues(
                    peer="Engine", incarnation="e1", connected=True, connection_id=0,
                    snapshot=pb.Snapshot(time_ns=10 * MS, sequence=1, values=[pb.Value(i=111)]),
                )),
            ])
            assert v.peers["Engine"].sample is None

            # A paused GetSnapshot establishes the sample's provenance and read attribution.
            src.time = TimeInfo(50 * MS, paused=True, running=True, ended=False, time_epoch=1)
            src.samples = {"Engine": ListSample("e1", 50 * MS, 5, [500], origin=1)}
            src.peer_incarnation = {"Engine": "e1"}
            src.peer_connected = {"Engine": True}
            await v.refresh({"Engine"})
            assert v.peers["Engine"].sample is not None
            assert v.peers["Engine"].sample.origin == 1
            read = v.peers["Engine"].read
            assert read is not None
            before = v.values_message(watch)
            assert before["paused"] is True
            assert before["peers"]["Engine"]["sample_connection_id"] == 1

            # A non-compliant server can also supply a matching connection ID.
            drain_batch([
                pb.Update(values=pb.PeerValues(
                    peer="Engine", incarnation="e1", connected=True, connection_id=1,
                    snapshot=pb.Snapshot(time_ns=60 * MS, sequence=6, values=[pb.Value(i=600)]),
                )),
            ])
            assert v.peers["Engine"].sample.origin == 1
            assert v.peers["Engine"].sample.sequence == 5
            assert v.peers["Engine"].values()["rpm"] == 500
            assert v.peers["Engine"].read is read
            assert v.values_message(watch) == before

            # After transient Watch stream loss or a zero-id disconnected PeerInfo update, an origin=0
            # sample must still never downgrade the retained positive origin=1 sample.
            v.on_lost("transient stream drop", fatal=False)
            assert v._take_sample("Engine", ListSample("e1", 70 * MS, 7, [700], origin=0)) is None
            assert v.peers["Engine"].sample.origin == 1
            v.on_peers([PeerInfo("Engine", "e1", False, SCHEMA, connection_id=0)], [])
            assert v.peers["Engine"].connection_id == 0
            assert v._take_sample("Engine", ListSample("e1", 80 * MS, 8, [800], origin=0)) is None
            assert v.peers["Engine"].sample.origin == 1
            assert v.peers["Engine"].sample.sequence == 5
        finally:
            grpc_src._channel.close()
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
