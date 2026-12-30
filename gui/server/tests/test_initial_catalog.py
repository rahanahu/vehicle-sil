"""Comprehensive Protocol v7 StartCatalog, GrpcSource drain, and Watch state-machine tests."""

from __future__ import annotations

import asyncio
from concurrent import futures
import itertools
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from conftest import Client, is_synced, run_stub_gui, scaled
from vehicle_sil_gui import contracts as C, control, launcher as launcher_mod
from vehicle_sil_gui.preflight import StartupError
from vehicle_sil_gui.source import (
    OperationInfo,
    PeerInfo,
    SnapshotInfo,
    SourceError,
    StartCatalogInfo,
    StartCatalogRow,
    TimeInfo,
)
from vehicle_sil_gui.variables import Limits, Variables

SCHEMA_A = [
    {"name": "ecu.connected", "type": "bool", "role": "input", "unit": "", "min": None, "max": None,
     "step": None, "description": "", "enum": [], "builtin": True, "availability": None},
    {"name": "a.mode", "type": "enum", "role": "parameter", "unit": "", "min": None, "max": None,
     "step": None, "description": "", "enum": [("off", 0), ("on", 1)], "builtin": False, "availability": "unknown"},
]
SCHEMA_B = [
    {"name": "b.gain", "type": "real", "role": "parameter", "unit": "", "min": 0.0, "max": 10.0,
     "step": None, "description": "", "enum": [], "builtin": False, "availability": "inactive"},
]
SCHEMA_X = [
    {"name": "x.flag", "type": "bool", "role": "parameter", "unit": "", "min": None, "max": None,
     "step": None, "description": "", "enum": [], "builtin": False, "availability": None},
]


class _NoopSource:
    def __init__(self, *, peers: list[PeerInfo] | None = None) -> None:
        self.peers = list(peers or [])
        self.read_peers_calls = 0

    def start(self, _sink) -> None:
        return None

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        self.read_peers_calls += 1
        return list(self.peers)

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        return SnapshotInfo(TimeInfo(0, True, False, False, holding=True), {n: None for n in peers}, True, settled=True)

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        return None

    async def close(self) -> None:
        return None


def _make_peer(
    name: str,
    conn_id: int,
    schema: list[dict],
    *,
    connected: bool = True,
    has_agent: bool | None = True,
    virtual_time: bool | None = True,
    incarnation: str = "inc-1",
    simulation_state: str = "Running",
) -> PeerInfo:
    return PeerInfo(
        name,
        incarnation,
        connected,
        schema,
        simulation_state=simulation_state,
        virtual_time=virtual_time,
        step_ns=10_000_000 if virtual_time else None,
        sample_period_ns=10_000_000 if virtual_time else None,
        connection_id=conn_id,
        has_agent=has_agent,
    )


def _assert_no_internal_leaks(summary: dict) -> None:
    """Validates schema and ensures internal start-catalog/agent fields are never exposed."""
    C.VariablesSummary.model_validate(summary)
    assert "connection_id" not in summary
    assert "start_catalog" not in summary
    assert "expected_peers" not in summary
    for peer in summary["peers"]:
        assert isinstance(peer["connection_id"], int) and peer["connection_id"] >= 0
        assert isinstance(peer["incarnation"], str)
        assert "has_agent" not in peer
        assert type(peer["step0_eligible"]) is bool


# ------------------------------------------------------------ 1. Descriptor & Feature Validation


def test_check_stubs_validates_initial_control_v1_wire_descriptors(control_env: dict) -> None:
    lib = control.load()
    control.check_stubs(lib.pb, lib.rpc, where="real-v7")
    assert "control-server" in launcher_mod.REQUIRED_FEATURES
    assert "initial-control-v1" in launcher_mod.REQUIRED_FEATURES

    def make_field(number: int, ftype: int, *, repeated: bool = False, oneof: str | None = None, msg_type=None):
        return SimpleNamespace(
            number=number,
            type=ftype,
            is_repeated=repeated,
            containing_oneof=SimpleNamespace(name=oneof) if oneof else None,
            message_type=msg_type,
        )

    def make_valid_pb_and_rpc():
        row_desc = SimpleNamespace(
            name="Row",
            fields_by_name={
                "peer": make_field(1, control._PB_TYPE_STRING),
                "connection": make_field(2, control._PB_TYPE_UINT64),
                "reason": make_field(3, control._PB_TYPE_STRING),
            },
        )
        start_catalog_desc = SimpleNamespace(
            name="StartCatalog",
            fields_by_name={
                "rows": make_field(1, control._PB_TYPE_MESSAGE, repeated=True, msg_type=row_desc),
            },
        )
        messages: dict[str, SimpleNamespace] = {}
        for msg_name, fields in control.REQUIRED_FIELDS.items():
            messages[msg_name] = SimpleNamespace(
                name=msg_name,
                fields_by_name={f: SimpleNamespace() for f in fields},
            )
        write_target_desc = SimpleNamespace(
            name="WriteTarget",
            fields_by_name={
                "peer": make_field(1, control._PB_TYPE_STRING),
                "incarnation": make_field(2, control._PB_TYPE_STRING),
                "connection_id": make_field(3, control._PB_TYPE_UINT64),
            },
        )
        messages["WriteTarget"] = write_target_desc
        messages["PingReply"].fields_by_name["text"] = make_field(1, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["server_version"] = make_field(2, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["vehicle_sil"] = make_field(3, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["run"] = make_field(4, control._PB_TYPE_STRING)
        messages["PingReply"].fields_by_name["features"] = make_field(5, control._PB_TYPE_STRING, repeated=True)
        messages["PeerInfo"].fields_by_name["connection_id"] = make_field(11, control._PB_TYPE_UINT64)
        messages["PeerValues"].fields_by_name["connection_id"] = make_field(8, control._PB_TYPE_UINT64)
        messages["WatchRequest"].fields_by_name["start_catalog"] = make_field(10, control._PB_TYPE_BOOL)
        messages["Update"].fields_by_name["initial"] = make_field(
            11, control._PB_TYPE_MESSAGE, oneof="kind", msg_type=start_catalog_desc,
        )
        messages["StartCatalog"] = start_catalog_desc
        messages["WriteRequest"].fields_by_name["targets"] = make_field(
            4, control._PB_TYPE_MESSAGE, repeated=True, msg_type=write_target_desc,
        )
        messages["WriteReply"].fields_by_name["accepted_at_ns"] = make_field(2, control._PB_TYPE_SINT64)
        messages["WriteReply"].fields_by_name["operation"] = make_field(
            3, control._PB_TYPE_MESSAGE, msg_type=messages["Operation"],
        )
        messages["GetValuesReply"].fields_by_name["connection_id"] = make_field(4, control._PB_TYPE_UINT64)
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

        rpc = SimpleNamespace(ControlServiceStub=_Stub)
        return pb, rpc

    pb_ok, rpc_ok = make_valid_pb_and_rpc()
    control.check_stubs(pb_ok, rpc_ok, where="synthetic-ok")

    mutations = [
        ("PingReply.features wrong number", lambda m: m["PingReply"].fields_by_name.__setitem__(
            "features", make_field(6, control._PB_TYPE_STRING, repeated=True))),
        ("PingReply.features wrong type", lambda m: m["PingReply"].fields_by_name.__setitem__(
            "features", make_field(5, control._PB_TYPE_UINT64, repeated=True))),
        ("PingReply.features non-repeated", lambda m: m["PingReply"].fields_by_name.__setitem__(
            "features", make_field(5, control._PB_TYPE_STRING, repeated=False))),
        ("PeerInfo.connection_id wrong number", lambda m: m["PeerInfo"].fields_by_name.__setitem__(
            "connection_id", make_field(99, control._PB_TYPE_UINT64))),
        ("PeerInfo.connection_id wrong type", lambda m: m["PeerInfo"].fields_by_name.__setitem__(
            "connection_id", make_field(11, control._PB_TYPE_STRING))),
        ("PeerValues.connection_id missing", lambda m: m["PeerValues"].fields_by_name.pop("connection_id")),
        ("PeerValues.connection_id wrong number", lambda m: m["PeerValues"].fields_by_name.__setitem__(
            "connection_id", make_field(9, control._PB_TYPE_UINT64))),
        ("PeerValues.connection_id wrong type", lambda m: m["PeerValues"].fields_by_name.__setitem__(
            "connection_id", make_field(8, control._PB_TYPE_STRING))),
        ("WatchRequest.start_catalog wrong number", lambda m: m["WatchRequest"].fields_by_name.__setitem__(
            "start_catalog", make_field(12, control._PB_TYPE_BOOL))),
        ("WatchRequest.start_catalog wrong type", lambda m: m["WatchRequest"].fields_by_name.__setitem__(
            "start_catalog", make_field(10, control._PB_TYPE_UINT64))),
        ("Update.initial wrong oneof", lambda m: m["Update"].fields_by_name.__setitem__(
            "initial", make_field(11, control._PB_TYPE_MESSAGE, oneof="other", msg_type=m["StartCatalog"]))),
        ("Update.initial wrong number", lambda m: m["Update"].fields_by_name.__setitem__(
            "initial", make_field(12, control._PB_TYPE_MESSAGE, oneof="kind", msg_type=m["StartCatalog"]))),
        ("StartCatalog.rows non-repeated", lambda m: m["StartCatalog"].fields_by_name.__setitem__(
            "rows", make_field(1, control._PB_TYPE_MESSAGE, repeated=False,
                               msg_type=m["StartCatalog"].fields_by_name["rows"].message_type))),
        ("StartCatalog.Row.peer missing", lambda m: m["StartCatalog"].fields_by_name["rows"].message_type
            .fields_by_name.pop("peer")),
        ("StartCatalog.Row.connection wrong type", lambda m: m["StartCatalog"].fields_by_name["rows"].message_type
            .fields_by_name.__setitem__("connection", make_field(2, control._PB_TYPE_STRING))),
        ("StartCatalog.Row.reason wrong number", lambda m: m["StartCatalog"].fields_by_name["rows"].message_type
            .fields_by_name.__setitem__("reason", make_field(4, control._PB_TYPE_STRING))),
    ]
    for label, mutate in mutations:
        pb_bad, rpc_bad = make_valid_pb_and_rpc()
        mutate(pb_bad.DESCRIPTOR.message_types_by_name)
        with pytest.raises(StartupError) as exc_info:
            control.check_stubs(pb_bad, rpc_bad, where=label)
        assert exc_info.value.code == "stubs-stale", label


# ------------------------------------------------------------ 2. All 120 Permutations & 600 Prefixes


def test_all_120_permutations_of_targets_optional_sync_and_start_catalog() -> None:
    """Exhaustively verifies all 5! = 120 orderings of {A, B, optional X, sync, StartCatalog} and every prefix."""
    peer_a = _make_peer("A", 11, SCHEMA_A, virtual_time=True)
    peer_b = _make_peer("B", 22, SCHEMA_B, virtual_time=True)
    peer_x = _make_peer("X", 33, SCHEMA_X, virtual_time=True)
    catalog = StartCatalogInfo(rows=(StartCatalogRow("A", 11, ""), StartCatalogRow("B", 22, "")))

    events = ("A", "B", "X", "sync", "catalog")
    required = {"A", "B", "sync", "catalog"}

    async def run_all() -> None:
        for perm in itertools.permutations(events):
            sent: list[dict] = []
            v = Variables("r-perm", sent.extend)
            v.connect(_NoopSource())
            seen: set[str] = set()
            transitioned_ready = False
            assert v.summary()["initial"] == {"state": "pending"}
            for ev in perm:
                if ev == "A":
                    v.on_peers([peer_a], [])
                elif ev == "B":
                    v.on_peers([peer_b], [])
                elif ev == "X":
                    v.on_peers([peer_x], [])
                elif ev == "sync":
                    v.on_synced()
                elif ev == "catalog":
                    v.on_initial_catalog(catalog)
                seen.add(ev)
                summary = v.summary()
                _assert_no_internal_leaks(summary)
                expected_state = "ready" if required <= seen else "pending"
                assert summary["initial"] == {"state": expected_state}, (perm, seen, summary["initial"])
                if expected_state == "ready" and not transitioned_ready:
                    # Transition to ready must cancel TOLD_TOGETHER_S and emit immediately.
                    transitioned_ready = True
                    assert v._schema_timer is None
                    assert sent and sent[-1]["variables"]["initial"] == {"state": "ready"}
                elif transitioned_ready and ev == "X":
                    # Subsequent unrelated optional peer updates preserve TOLD_TOGETHER_S display coalescing.
                    assert v._schema_timer is not None
            by_name = {p["name"]: p for p in v.summary()["peers"]}
            assert by_name["A"]["step0_eligible"] is True
            assert by_name["B"]["step0_eligible"] is True
            assert by_name["X"]["step0_eligible"] is False
            await v.close()

    asyncio.run(run_all())


# ------------------------------------------------------------ 3. Failure Mapping, Corruption & Duplicates


@pytest.mark.parametrize(
    ("cpp_reason", "expected_code"),
    [
        ("missing", "missing-agent"),
        ("not-confirmed", "not-confirmed"),
        ("incompatible", "incompatible"),
        ("ended", "ended"),
        ("cancelled", "ended"),
        ("catalog-invalid", "catalog-invalid"),
    ],
)
def test_start_catalog_cpp_reason_mapping_and_failure_overrides_pending(
    cpp_reason: str, expected_code: str,
) -> None:
    async def main() -> None:
        sent: list[dict] = []
        v = Variables("r-fail", sent.extend)
        v.connect(_NoopSource())
        # Target A has not arrived yet and sync has not arrived, yet B's confirmed failure overrides pending.
        v.on_initial_catalog(StartCatalogInfo(rows=(
            StartCatalogRow("Z", 0, "missing"),
            StartCatalogRow("B", 0, cpp_reason),
            StartCatalogRow("A", 1, ""),
        )))
        summary = v.summary()
        _assert_no_internal_leaks(summary)
        # Sorted target order: A (pending), B (first failure!), Z (second failure) -> reports B.
        assert summary["initial"] == {
            "state": "failed",
            "code": expected_code,
            "peer": "B",
            "reason": cpp_reason,
        }
        assert sent and sent[-1]["variables"]["initial"] == summary["initial"]
        await v.close()

    asyncio.run(main())


def test_start_catalog_duplicates_contradictions_and_corrupt_rows() -> None:
    async def main() -> None:
        # 1. Identical duplicate (including reordered rows) is ignored.
        sent: list[dict] = []
        v = Variables("r-dup", sent.extend)
        v.connect(_NoopSource())
        v.on_peers([_make_peer("A", 1, SCHEMA_A), _make_peer("B", 2, SCHEMA_B)], [])
        v.on_synced()
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("B", 2, ""), StartCatalogRow("A", 1, ""))))
        assert v.summary()["initial"] == {"state": "ready"}
        count_before = len(sent)
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""), StartCatalogRow("B", 2, ""))))
        assert v.summary()["initial"] == {"state": "ready"}
        assert len(sent) == count_before

        # 2. Conflicting second StartCatalog immediately invalidates as protocol and clears step0_eligible.
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 99, ""), StartCatalogRow("B", 2, ""))))
        summary = v.summary()
        _assert_no_internal_leaks(summary)
        assert summary["initial"]["state"] == "failed" and summary["initial"]["code"] == "protocol"
        assert all(p["step0_eligible"] is False for p in summary["peers"])
        await v.close()

        # 3. Every malformed StartCatalog row shape -> protocol failure.
        bad_catalogs = [
            StartCatalogInfo(rows=(StartCatalogRow("", 1, ""),)),
            StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""), StartCatalogRow("A", 1, ""))),
            StartCatalogInfo(rows=(StartCatalogRow("A", 1, "missing"),)),
            StartCatalogInfo(rows=(StartCatalogRow("A", 0, ""),)),
            StartCatalogInfo(rows=(StartCatalogRow("A", 0, "unknown-code"),)),
            StartCatalogInfo(rows=(StartCatalogRow("A", -1, ""),)),
        ]
        for bad in bad_catalogs:
            vb = Variables("r-bad", lambda _: None)
            vb.connect(_NoopSource())
            vb.on_peers([_make_peer("A", 1, SCHEMA_A)], [])
            vb.on_synced()
            vb.on_initial_catalog(bad)
            s = vb.summary()
            _assert_no_internal_leaks(s)
            assert s["initial"]["state"] == "failed" and s["initial"]["code"] == "protocol", bad
            assert all(p["step0_eligible"] is False for p in s["peers"])
            await vb.close()

    asyncio.run(main())


# ------------------------------------------------------------ 4. Synthetic 0, Older ID, & Irreversible Disconnect


def test_synthetic_placeholder_older_id_and_irreversible_connection_changed() -> None:
    async def main() -> None:
        # Older smaller ID and synthetic 0 before confirmed ID stay pending, then become ready.
        v = Variables("r-old", lambda _: None)
        v.connect(_NoopSource())
        v.on_synced()
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 5, ""),)))
        v.on_peers([_make_peer("A", 0, [], connected=False, has_agent=False, virtual_time=None)], [])
        assert v.summary()["initial"] == {"state": "pending"}
        assert v.summary()["peers"][0]["step0_eligible"] is False

        v.on_peers([_make_peer("A", 3, SCHEMA_A, connected=True)], [])
        assert v.summary()["initial"] == {"state": "pending"}
        v.on_peers([_make_peer("A", 3, SCHEMA_A, connected=False)], [])
        assert v.summary()["initial"] == {"state": "pending"}

        # Confirmed ID 5 arrives -> ready!
        v.on_peers([_make_peer("A", 5, SCHEMA_A, connected=True)], [])
        assert v.summary()["initial"] == {"state": "ready"}
        assert v.summary()["peers"][0]["step0_eligible"] is True

        # Now confirmed ID 5 disconnects -> irreversible connection-changed; synthetic 0 or new ID 6 never reverts.
        v.on_peers([_make_peer("A", 5, SCHEMA_A, connected=False)], [])
        assert v.summary()["initial"]["state"] == "failed"
        assert v.summary()["initial"]["code"] == "connection-changed"
        assert v.summary()["initial"]["peer"] == "A"
        assert v.summary()["peers"][0]["step0_eligible"] is False

        v.on_peers([_make_peer("A", 0, [], connected=False, has_agent=False, virtual_time=None)], [])
        assert v.summary()["initial"]["code"] == "connection-changed"
        v.on_peers([_make_peer("A", 6, SCHEMA_A, connected=True)], [])
        assert v.summary()["initial"]["code"] == "connection-changed"
        assert v.summary()["peers"][0]["step0_eligible"] is False
        await v.close()

        # Connection replacement observed BEFORE StartCatalog arrives -> immediate connection-changed on catalog!
        v2 = Variables("r-pre-replace", lambda _: None)
        v2.connect(_NoopSource())
        v2.on_peers([_make_peer("A", 6, SCHEMA_A, connected=True)], [])
        v2.on_synced()
        v2.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 5, ""),)))
        assert v2.summary()["initial"]["state"] == "failed"
        assert v2.summary()["initial"]["code"] == "connection-changed"
        assert v2.summary()["initial"]["peer"] == "A"
        await v2.close()

        # Peer removed after confirmed ID seen -> irreversible connection-changed.
        v3 = Variables("r-removed", lambda _: None)
        v3.connect(_NoopSource())
        v3.on_peers([_make_peer("A", 5, SCHEMA_A, connected=True)], [])
        v3.on_peers([], ["A"])
        v3.on_synced()
        v3.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 5, ""),)))
        assert v3.summary()["initial"]["state"] == "failed"
        assert v3.summary()["initial"]["code"] == "connection-changed"
        await v3.close()

    asyncio.run(main())


# ------------------------------------------------------------ 5. Limits, Schema Completeness, 0-Var Target, Empty E


def test_peer_and_variable_limits_schema_completeness_zero_var_and_empty_catalog() -> None:
    async def main() -> None:
        # 1. Peer limit: unrelated optional omitted -> ready; required target omitted -> catalog-limit.
        v_opt = Variables("r-lim-opt", lambda _: None, limits=Limits(peers=2))
        v_opt.connect(_NoopSource())
        v_opt.on_peers([
            _make_peer("A", 1, SCHEMA_A),
            _make_peer("B", 2, SCHEMA_B),
            _make_peer("X", 3, SCHEMA_X),  # omitted by peer limit
        ], [])
        v_opt.on_synced()
        v_opt.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""), StartCatalogRow("B", 2, ""))))
        assert v_opt.summary()["peers_omitted"] == 1
        assert v_opt.summary()["initial"] == {"state": "ready"}
        await v_opt.close()

        v_req = Variables("r-lim-req", lambda _: None, limits=Limits(peers=2))
        v_req.connect(_NoopSource())
        v_req.on_peers([
            _make_peer("X", 3, SCHEMA_X),
            _make_peer("Y", 4, SCHEMA_X),
            _make_peer("A", 1, SCHEMA_A),  # required target omitted by peer limit!
        ], [])
        v_req.on_synced()
        v_req.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        assert v_req.summary()["initial"]["state"] == "failed"
        assert v_req.summary()["initial"]["code"] == "catalog-limit"
        assert v_req.summary()["initial"]["peer"] == "A"
        await v_req.close()

        # 2. Variable limit: optional truncated -> ready; target truncated -> catalog-limit.
        v_var_opt = Variables("r-vlim-opt", lambda _: None, limits=Limits(variables=2))
        v_var_opt.connect(_NoopSource())
        v_var_opt.on_peers([_make_peer("A", 1, SCHEMA_A), _make_peer("X", 3, SCHEMA_X)], [])
        v_var_opt.on_synced()
        v_var_opt.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        assert v_var_opt.summary()["variables_omitted"] == 1
        assert v_var_opt.summary()["initial"] == {"state": "ready"}
        await v_var_opt.close()

        v_var_req = Variables("r-vlim-req", lambda _: None, limits=Limits(variables=1))
        v_var_req.connect(_NoopSource())
        v_var_req.on_peers([_make_peer("A", 1, SCHEMA_A)], [])
        v_var_req.on_synced()
        v_var_req.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        assert v_var_req.summary()["initial"]["state"] == "failed"
        assert v_var_req.summary()["initial"]["code"] == "catalog-limit"
        assert v_var_req.summary()["initial"]["peer"] == "A"
        await v_var_req.close()

        # 3. Legitimate 0-variable target -> ready, vs truncated-to-0 -> catalog-limit, vs invalid-to-0 -> catalog-invalid.
        v_zero = Variables("r-zero", lambda _: None)
        v_zero.connect(_NoopSource())
        v_zero.on_peers([_make_peer("A", 1, [])], [])
        v_zero.on_synced()
        v_zero.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        assert v_zero.summary()["initial"] == {"state": "ready"}
        assert v_zero.summary()["peers"][0]["step0_eligible"] is True
        await v_zero.close()

        v_trunc0 = Variables("r-trunc0", lambda _: None, limits=Limits(variables=0))
        v_trunc0.connect(_NoopSource())
        v_trunc0.on_peers([_make_peer("A", 1, SCHEMA_B)], [])
        v_trunc0.on_synced()
        v_trunc0.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        assert v_trunc0.summary()["initial"]["code"] == "catalog-limit"
        await v_trunc0.close()

        for bad_schema in (
            [{"name": "bad.type", "type": "", "role": "input"}],
            [{"name": "", "type": "bool", "role": "input"}],
            [
                {"name": "dup", "type": "bool", "role": "input"},
                {"name": "dup", "type": "bool", "role": "input"},
            ],
        ):
            v_inv = Variables("r-inv", lambda _: None)
            v_inv.connect(_NoopSource())
            v_inv.on_peers([_make_peer("A", 1, bad_schema)], [])
            v_inv.on_synced()
            v_inv.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
            assert v_inv.summary()["initial"]["state"] == "failed"
            assert v_inv.summary()["initial"]["code"] == "catalog-invalid"
            assert v_inv.summary()["initial"]["peer"] == "A"
            await v_inv.close()

        # 4. Empty StartCatalog (E = empty) + synced -> ready with zero step0_eligible peers; distinct from missing catalog.
        v_empty = Variables("r-empty", lambda _: None)
        v_empty.connect(_NoopSource())
        v_empty.on_peers([_make_peer("Optional", 9, SCHEMA_X)], [])
        v_empty.on_synced()
        assert v_empty.summary()["initial"] == {"state": "pending"}
        v_empty.on_initial_catalog(StartCatalogInfo(rows=()))
        assert v_empty.summary()["initial"] == {"state": "ready"}
        assert v_empty.summary()["peers"][0]["step0_eligible"] is False
        await v_empty.close()

        # 5. Non-virtual-time confirmed target satisfies initial.ready, but step0_eligible is False.
        v_rt = Variables("r-rt", lambda _: None)
        v_rt.connect(_NoopSource())
        v_rt.on_peers([
            _make_peer("VT", 1, SCHEMA_A, virtual_time=True),
            _make_peer("RT", 2, SCHEMA_B, virtual_time=False),
            _make_peer("OptVT", 3, SCHEMA_X, virtual_time=True),
        ], [])
        v_rt.on_synced()
        v_rt.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("VT", 1, ""), StartCatalogRow("RT", 2, ""))))
        s_rt = v_rt.summary()
        assert s_rt["initial"] == {"state": "ready"}
        by_name = {p["name"]: p["step0_eligible"] for p in s_rt["peers"]}
        assert by_name == {"VT": True, "RT": False, "OptVT": False}
        await v_rt.close()

    asyncio.run(main())


# ------------------------------------------------------------ 6. Coalesced Drain, Pre-Sync Reconnect & Stale ListPeers


def test_coalesced_drain_zero_ready_flash_and_ended_flush(control_env: dict) -> None:
    """Single-drain GrpcSource._take() never leaks mid-drain ready, and preserves ended + on_before_end flush."""
    lib = control.load()
    pb = lib.pb

    def make_pb_peer(name: str, conn_id: int, *, connected: bool = True, has_agent: bool = True):
        return pb.PeerInfo(
            participant=name,
            incarnation="1",
            connected=connected,
            has_agent=has_agent,
            virtual_time=has_agent,
            connection_id=conn_id,
            simulation_state="Running",
            schema=[pb.VariableInfo(name="a.p", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_PARAMETER)]
            if has_agent else [],
        )

    async def main() -> None:
        # 1. Coalesced peer + StartCatalog + initial_done + on_lost in ONE _take() -> 0 flashes of ready!
        observed_mid: list[tuple[str, str]] = []
        sent: list[dict] = []

        def emit(msgs: list[dict]) -> None:
            sent.extend(msgs)
            # Even reading v.summary() synchronously inside emit never sees a transient ready state.
            s = v.summary()
            observed_mid.append((s["state"], s["initial"]["state"]))

        v = Variables("r-coalesce-lost", emit)
        src = control.GrpcSource(lib, "127.0.0.1:1", None)
        src._sink = v
        src._loop = asyncio.get_running_loop()
        v.source = src
        v._had_source = True
        with src._lock:
            src._peers["A"] = make_pb_peer("A", 1, connected=True)
            src._initial_catalogs.append(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
            src._synced = True
            src._lost = ("stream broken", False)
        src._take()
        assert sent
        for msg in sent:
            if msg["type"] == "variables":
                assert msg["variables"]["state"] != "ready"
                assert msg["variables"]["initial"]["state"] != "ready"
        assert all(st != "ready" and init_st != "ready" for st, init_st in observed_mid)
        assert v.state == "connecting"
        assert v.summary()["initial"]["state"] == "failed"
        assert v.summary()["initial"]["code"] == "connection-changed"
        await v.close()

        # 2. Coalesced peer + time.ended + initial_done + on_lost -> preserves ended & calls on_before_end!
        flushed: list[str] = []
        sent2: list[dict] = []
        v2 = Variables("r-coalesce-end", sent2.extend, on_before_end=lambda obj: flushed.append(obj.state))
        src2 = control.GrpcSource(lib, "127.0.0.1:1", None)
        src2._sink = v2
        src2._loop = asyncio.get_running_loop()
        v2.source = src2
        v2._had_source = True
        with src2._lock:
            src2._peers["A"] = make_pb_peer("A", 1, connected=True)
            src2._time = pb.TimeState(available=True, now_ns=50_000_000, paused=False, running=False, ended=True)
            src2._synced = True
            src2._lost = ("eof", False)
        src2._take()
        assert v2.state == "ended"
        assert v2.has_values is True
        assert flushed == ["ended"]
        assert v2.summary()["initial"]["code"] == "ended"
        assert [m["variables"]["state"] for m in sent2 if m["type"] == "variables"] == ["ended"]
        await v2.close()

        # 3. Coalesced conn=5 -> conn=5(disconnected) -> conn=0(synthetic) in ONE _follow/_take -> connection-changed!
        v3 = Variables("r-coalesce-syn", lambda _: None)
        src3 = control.GrpcSource(lib, "127.0.0.1:1", None)
        src3._sink = v3
        src3._loop = asyncio.get_running_loop()
        v3.source = src3
        v3._had_source = True
        updates = [
            pb.Update(peer=make_pb_peer("A", 5, connected=True)),
            pb.Update(peer=make_pb_peer("A", 5, connected=False)),
            pb.Update(peer=make_pb_peer("A", 0, connected=False, has_agent=False)),
            pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="A", connection=5, reason="")])),
            pb.Update(initial_done=True),
        ]
        # Drive _follow() without letting _wake() schedule intermediate drains.
        src3._scheduled = True
        src3._follow(iter(updates), SimpleNamespace(cancel=lambda: None))
        src3._take()
        assert v3.summary()["initial"]["state"] == "failed"
        assert v3.summary()["initial"]["code"] == "connection-changed"
        assert v3.summary()["initial"]["peer"] == "A"
        await v3.close()

        # 3b. Coalesced conn=6(connected=True) -> conn=0(synthetic) directly in ONE drain -> connection-changed!
        v3b = Variables("r-coalesce-syn-direct", lambda _: None)
        src3b = control.GrpcSource(lib, "127.0.0.1:1", None)
        src3b._sink = v3b
        src3b._loop = asyncio.get_running_loop()
        v3b.source = src3b
        v3b._had_source = True
        updates3b = [
            pb.Update(peer=make_pb_peer("A", 6, connected=True)),
            pb.Update(peer=make_pb_peer("A", 0, connected=False, has_agent=False)),
            pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="A", connection=6, reason="")])),
            pb.Update(initial_done=True),
        ]
        src3b._scheduled = True
        src3b._follow(iter(updates3b), SimpleNamespace(cancel=lambda: None))
        src3b._take()
        assert v3b.summary()["initial"]["state"] == "failed"
        assert v3b.summary()["initial"]["code"] == "connection-changed"
        assert v3b.summary()["initial"]["peer"] == "A"
        await v3b.close()

        # 4. Coalesced conn=5 -> removed_peer("A") in ONE _follow/_take -> connection-changed!
        v4 = Variables("r-coalesce-rem", lambda _: None)
        src4 = control.GrpcSource(lib, "127.0.0.1:1", None)
        src4._sink = v4
        src4._loop = asyncio.get_running_loop()
        v4.source = src4
        v4._had_source = True
        updates4 = [
            pb.Update(peer=make_pb_peer("A", 5, connected=True)),
            pb.Update(removed_peer="A"),
            pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="A", connection=5, reason="")])),
            pb.Update(initial_done=True),
        ]
        src4._scheduled = True
        src4._follow(iter(updates4), SimpleNamespace(cancel=lambda: None))
        src4._take()
        assert v4.summary()["initial"]["state"] == "failed"
        assert v4.summary()["initial"]["code"] == "connection-changed"
        await v4.close()

        # 5. Reordered duplicate StartCatalog + conflicting 3rd StartCatalog in ONE drain -> protocol!
        v5 = Variables("r-coalesce-cat3", lambda _: None)
        src5 = control.GrpcSource(lib, "127.0.0.1:1", None)
        src5._sink = v5
        src5._loop = asyncio.get_running_loop()
        v5.source = src5
        v5._had_source = True
        updates5 = [
            pb.Update(peer=make_pb_peer("A", 1, connected=True)),
            pb.Update(peer=make_pb_peer("B", 2, connected=True)),
            pb.Update(initial=pb.StartCatalog(rows=[
                pb.StartCatalog.Row(peer="B", connection=2, reason=""),
                pb.StartCatalog.Row(peer="A", connection=1, reason=""),
            ])),
            pb.Update(initial=pb.StartCatalog(rows=[
                pb.StartCatalog.Row(peer="A", connection=1, reason=""),
                pb.StartCatalog.Row(peer="B", connection=2, reason=""),
            ])),
            pb.Update(initial=pb.StartCatalog(rows=[
                pb.StartCatalog.Row(peer="A", connection=9, reason=""),
                pb.StartCatalog.Row(peer="B", connection=2, reason=""),
            ])),
            pb.Update(initial_done=True),
        ]
        src5._scheduled = True
        src5._follow(iter(updates5), SimpleNamespace(cancel=lambda: None))
        src5._take()
        assert v5.summary()["initial"]["state"] == "failed"
        assert v5.summary()["initial"]["code"] == "protocol"
        await v5.close()

    asyncio.run(main())


def test_presync_transient_reconnect_recovers_while_postsync_drop_recovers_general_only() -> None:
    async def main() -> None:
        # 1. Pre-sync transient disconnect even after PeerInfo arrived -> reconnect with StartCatalog BEFORE PeerInfo -> ready!
        v = Variables("r-presync", lambda _: None)
        v.connect(_NoopSource())
        v.on_peers([_make_peer("A", 5, SCHEMA_A, connected=True)], [])
        v.on_lost("UNAVAILABLE: transient", fatal=False)
        assert v.summary()["initial"] == {"state": "pending"}
        # On the fresh Watch stream, StartCatalog arrives BEFORE PeerInfo(A, 5) is re-sent!
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 5, ""),)))
        assert v.summary()["initial"] == {"state": "pending"}
        v.on_peers([_make_peer("A", 5, SCHEMA_A, connected=True)], [])
        v.on_synced()
        assert v.state == "ready"
        assert v.summary()["initial"] == {"state": "ready"}
        assert v.summary()["peers"][0]["step0_eligible"] is True

        # 2. Post-sync stream drop -> initial fails permanently; resync recovers general screen to ready!
        v.on_lost("UNAVAILABLE: mid-run drop", fatal=False)
        assert v.state == "connecting"
        assert v.summary()["initial"]["state"] == "failed"
        assert v.summary()["initial"]["code"] == "connection-changed"

        v.on_peers([_make_peer("A", 5, SCHEMA_A, connected=True)], [])
        v.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 5, ""),)))
        v.on_synced()
        assert v.state == "ready"
        # General display recovered, but startup catalog NEVER revives!
        assert v.summary()["initial"]["state"] == "failed"
        assert v.summary()["initial"]["code"] == "connection-changed"
        await v.close()

    asyncio.run(main())


def test_dropped_and_stale_list_peers_discarded_same_stream_and_across_reconnect() -> None:
    class _GatedListPeersSource(_NoopSource):
        def __init__(self, reply: list[PeerInfo]) -> None:
            super().__init__(peers=reply)
            self.entered = asyncio.Event()
            self.release = asyncio.Event()

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            self.read_peers_calls += 1
            self.entered.set()
            await self.release.wait()
            return list(self.peers)

    async def main() -> None:
        # 1. Same-stream stale ListPeers: Peer A disconnects while ListPeers is in flight -> stale reply discarded!
        stale_reply = [_make_peer("A", 1, SCHEMA_A, connected=True)]
        src1 = _GatedListPeersSource(stale_reply)
        v1 = Variables("r-stale-same", lambda _: None)
        v1.connect(src1)
        v1.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v1.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v1.on_synced()
        assert v1.summary()["initial"] == {"state": "ready"}

        v1.on_dropped()
        assert v1.summary()["initial"]["state"] == "failed"
        assert v1.summary()["initial"]["code"] == "connection-changed"
        await asyncio.wait_for(src1.entered.wait(), timeout=scaled(2.0))

        # Watch delivers disconnect while ListPeers is still in flight -> bumps schema_version.
        v1.on_peers([_make_peer("A", 1, SCHEMA_A, connected=False)], [])
        assert v1.peers["A"].connected is False

        src1.release.set()
        assert v1._reconciling is not None
        await v1._reconciling
        # Stale ListPeers MUST NOT revive A.connected to True!
        assert v1.peers["A"].connected is False
        assert v1.summary()["initial"]["code"] == "connection-changed"
        await v1.close()

        # 2. Across-reconnect stale ListPeers: on_lost + reconnect bumps _connection_gen -> stale reply discarded!
        src2 = _GatedListPeersSource([_make_peer("A", 1, SCHEMA_A, connected=True)])
        v2 = Variables("r-stale-reconn", lambda _: None)
        v2.connect(src2)
        v2.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v2.on_synced()
        v2.on_dropped()
        await asyncio.wait_for(src2.entered.wait(), timeout=scaled(2.0))

        v2.on_lost("UNAVAILABLE: reconnect", fatal=False)
        v2.on_peers([_make_peer("A", 2, SCHEMA_A, connected=False)], [])
        v2.on_synced()
        assert v2.peers["A"].connection_id == 2 and v2.peers["A"].connected is False

        src2.release.set()
        assert v2._reconciling is not None
        await v2._reconciling
        assert v2.peers["A"].connection_id == 2 and v2.peers["A"].connected is False
        await v2.close()

        # 3. Final-read promotion NEVER publishes initial.ready, and discards stale ListPeers.
        src3 = _GatedListPeersSource([_make_peer("A", 1, SCHEMA_A, connected=True)])
        v3 = Variables("r-final-promo", lambda _: None, ending=lambda: True, final_read_peers_hint=1)
        v3.connect(src3)
        close_task = asyncio.create_task(v3.close())
        await asyncio.wait_for(src3.entered.wait(), timeout=scaled(2.0))
        src3.release.set()
        await close_task
        assert v3.state == "ended"
        assert v3.summary()["initial"]["state"] == "failed"
        assert v3.summary()["initial"]["code"] == "ended"

    asyncio.run(main())


# ------------------------------------------------------------ 7. End-to-End GrpcSource + FakeControl & Cross-Surface Parity


def test_grpc_source_start_catalog_deferred_and_connection_replacement(control_env: dict) -> None:
    """Real GrpcSource + FakeControl: opt-in start_catalog, deferred catalog, same-incarnation connection replacement."""
    import fake_control

    server = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine"), "Optional": fake_control.variables("Optional")},
        defer_start_catalog=True,
    )
    addr = server.start()

    async def main() -> None:
        sent: list[dict] = []
        ready_ev = asyncio.Event()
        init_ready_ev = asyncio.Event()
        init_failed_ev = asyncio.Event()

        def emit(msgs: list[dict]) -> None:
            sent.extend(msgs)
            for m in msgs:
                if m["type"] != "variables":
                    continue
                vs = m["variables"]
                _assert_no_internal_leaks(vs)
                if vs["state"] == "ready":
                    ready_ev.set()
                if vs["initial"]["state"] == "ready":
                    init_ready_ev.set()
                if vs["initial"]["state"] == "failed":
                    init_failed_ev.set()

        v = Variables("r-e2e-grpc", emit)
        src = control.GrpcSource(control.load(), addr, None)
        v.connect(src)
        try:
            await asyncio.wait_for(ready_ev.wait(), timeout=scaled(5.0))
            assert server.requests and server.requests[-1].start_catalog is True
            # Synced Watch without StartCatalog yet -> state=ready, initial=pending!
            assert v.summary()["initial"] == {"state": "pending"}
            assert all(p["step0_eligible"] is False for p in v.summary()["peers"])

            # Publish StartCatalog confirming ONLY Engine (not Optional) AFTER initial_done!
            engine_conn = server.peer_connection_ids["Engine"]
            server.publish_start_catalog([("Engine", engine_conn, "")])
            await asyncio.wait_for(init_ready_ev.wait(), timeout=scaled(5.0))
            s = v.summary()
            assert s["initial"] == {"state": "ready"}
            by_name = {p["name"]: p["step0_eligible"] for p in s["peers"]}
            assert by_name == {"Engine": True, "Optional": False}

            # Same-incarnation connection replacement on Engine -> immediate connection-changed & step0_eligible=False!
            old_epoch = v.peers["Engine"].connection_epoch
            server.replace_peer_connection("Engine", connected=True)
            await asyncio.wait_for(init_failed_ev.wait(), timeout=scaled(5.0))
            s2 = v.summary()
            assert s2["initial"]["state"] == "failed"
            assert s2["initial"]["code"] == "connection-changed"
            assert s2["initial"]["peer"] == "Engine"
            assert {p["name"]: p["step0_eligible"] for p in s2["peers"]} == {"Engine": False, "Optional": False}
            assert v.peers["Engine"].connection_epoch > old_epoch
            # General display stays ready!
            assert s2["state"] == "ready"
            # Non-opt-in Watch (start_catalog=False) NEVER receives Update.initial from FakeControl.
            class _FakeCtx:
                def is_active(self) -> bool:
                    return False

            req_no_opt = server.pb.WatchRequest(
                values=False, events=False, operations=False, time=True, availability=False, start_catalog=False,
            )
            no_opt_updates = list(server._watch(req_no_opt, _FakeCtx()))
            assert not any(u.WhichOneof("kind") == "initial" for u in no_opt_updates)
        finally:
            await v.close()

    try:
        asyncio.run(main())
    finally:
        server.stop()


def test_cross_surface_variables_summary_parity_ws_hello_frame_and_rest(tmp_path: Path, control_env: dict) -> None:
    """WS standalone `variables`, WS `hello.session.variables`, and REST `GET /api/session` share identical v7 summary."""
    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "simulation.yaml", "start_paused": True})
        assert status == 200 and started["run_id"]
        got = await ws.until(
            lambda m: m["type"] == "variables"
            and m["variables"]["state"] == "ready"
            and m["variables"]["initial"]["state"] == "ready"
        )
        ws_vars = got[-1]["variables"]
        _assert_no_internal_leaks(ws_vars)
        assert ws_vars["initial"] == {"state": "ready"}
        assert all(p["step0_eligible"] is True for p in ws_vars["peers"])

        # REST GET /api/session returns identical summary
        status, rest = await c.get("api/session")
        assert status == 200
        rest_vars = rest["session"]["variables"]
        _assert_no_internal_leaks(rest_vars)
        assert rest_vars == ws_vars

        # Late WS hello returns identical summary
        late = await c.ws()
        hello = (await late.until(is_synced))[0]
        assert hello["vehicle_sil_gui"] == 7
        hello_vars = hello["session"]["variables"]
        _assert_no_internal_leaks(hello_vars)
        assert hello_vars == ws_vars

        await late.close()
        await ws.close()

    run_stub_gui(talk, tmp_path, env=control_env)


def test_initial_catalog_contract_rejects_unknown_codes_and_v6() -> None:
    """Protocol v7 Pydantic contracts strictly validate InitialCatalogSummary and reject v6 / malformed states."""
    for code in (
        "missing-agent", "not-confirmed", "incompatible", "ended",
        "catalog-limit", "catalog-invalid", "connection-changed", "protocol",
    ):
        model = C.VariablesSummary.model_validate({
            "state": "ready",
            "reason": None,
            "initial": {"state": "failed", "code": code, "peer": "Engine", "reason": "why"},
            "peers": [],
            "peers_omitted": 0,
            "variables_omitted": 0,
            "operations": [],
            "operations_from_seq": 0,
            "operations_open_omitted": 0,
        })
        assert model.initial.state == "failed"

    for bad_initial in (
        {"state": "unknown"},
        {"state": "ready", "code": "ended"},
        {"state": "failed", "code": "not-a-code", "peer": None, "reason": None},
        {"state": "failed", "code": "missing-agent"},  # missing peer & reason
    ):
        with pytest.raises(ValidationError):
            C.VariablesSummary.model_validate({
                "state": "ready",
                "reason": None,
                "initial": bad_initial,
                "peers": [],
                "peers_omitted": 0,
                "variables_omitted": 0,
                "operations": [],
                "operations_from_seq": 0,
                "operations_open_omitted": 0,
            })


def test_peer_limit_omitted_then_removed_fails_immediately_both_separate_and_coalesced_drains() -> None:
    """B1 regression: target omitted by limits.peers and then removed MUST fail immediately (never pending)."""
    lib = control.load()
    pb = lib.pb

    async def main() -> None:
        # 1. Separate drains (2h1): Opt occupies limits.peers=1, Req(conn=2) is omitted, then Req is removed
        #    before StartCatalog arrives -> must fail immediately with connection-changed!
        v1 = Variables("r-lim-rem-sep", lambda _: None, limits=Limits(peers=1))
        v1.connect(_NoopSource())
        v1.on_peers([_make_peer("Opt", 1, SCHEMA_A, connected=True)], [])
        v1.on_peers([_make_peer("Req", 2, SCHEMA_A, connected=True)], [])
        v1.on_peers([], ["Req"])
        v1.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("Req", 2, ""),)))
        v1.on_synced()
        s1 = v1.summary()
        _assert_no_internal_leaks(s1)
        assert s1["initial"]["state"] == "failed"
        assert s1["initial"]["code"] in ("connection-changed", "catalog-limit")
        assert s1["initial"]["peer"] == "Req"
        assert all(p["step0_eligible"] is False for p in s1["peers"])
        await v1.close()

        # 2. Single coalesced GrpcSource._follow() + _take() drain (2h2): Opt already occupies limits.peers=1,
        #    then Req(conn=2) connects, is removed, StartCatalog + initial_done arrive in ONE drain!
        v2 = Variables("r-lim-rem-coal", lambda _: None, limits=Limits(peers=1))
        src2 = control.GrpcSource(lib, "127.0.0.1:1", None)
        src2._sink = v2
        v2.source = src2
        v2._had_source = True
        v2.on_peers([_make_peer("Opt", 1, SCHEMA_A, connected=True)], [])

        updates2 = [
            pb.Update(peer=pb.PeerInfo(
                participant="Req", incarnation="i2", connected=True, has_agent=True,
                virtual_time=True, connection_id=2,
            )),
            pb.Update(removed_peer="Req"),
            pb.Update(initial=pb.StartCatalog(rows=[
                pb.StartCatalog.Row(peer="Req", connection=2, reason=""),
            ])),
            pb.Update(initial_done=True),
        ]
        src2._scheduled = True
        src2._follow(iter(updates2), SimpleNamespace(cancel=lambda: None))
        src2._take()
        s2 = v2.summary()
        _assert_no_internal_leaks(s2)
        assert s2["initial"]["state"] == "failed"
        assert s2["initial"]["code"] in ("connection-changed", "catalog-limit")
        assert s2["initial"]["peer"] == "Req"
        assert all(p["step0_eligible"] is False for p in s2["peers"])
        await v2.close()

        # 3. Pre-sync transient reconnect at exact limits.peers saturation (Note 1): stale Stream 1 optional peer
        #    must NOT block Stream 2's confirmed target from taking the slot!
        v3 = Variables("r-presync-sat", lambda _: None, limits=Limits(peers=1))
        v3.connect(_NoopSource())
        v3.on_peers([_make_peer("Opt", 1, SCHEMA_A, connected=True)], [])
        v3.on_lost("UNAVAILABLE: transient", fatal=False)
        assert v3.summary()["initial"] == {"state": "pending"}
        v3.on_peers([_make_peer("Req", 2, SCHEMA_A, connected=True)], [])
        v3.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("Req", 2, ""),)))
        v3.on_synced()
        s3 = v3.summary()
        _assert_no_internal_leaks(s3)
        assert s3["initial"] == {"state": "ready"}
        assert [(p["name"], p["step0_eligible"]) for p in s3["peers"]] == [("Req", True)]
        await v3.close()

    asyncio.run(main())


def test_step0_eligible_is_false_whenever_initial_failed_or_schema_incomplete() -> None:
    """B2 regression: step0_eligible MUST be False on every peer when initial.state != 'ready' or schema invalid."""
    async def main() -> None:
        # 5b1: Own schema truncated by limits.variables -> catalog-limit -> step0_eligible is False.
        v1 = Variables("r-b2-5b1", lambda _: None, limits=Limits(variables=1))
        v1.connect(_NoopSource())
        two_vars = [
            {"name": "p1", "type": "real", "role": "parameter", "writable": True},
            {"name": "p2", "type": "real", "role": "parameter", "writable": True},
        ]
        v1.on_peers([_make_peer("A", 1, two_vars, connected=True)], [])
        v1.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v1.on_synced()
        s1 = v1.summary()
        assert s1["initial"]["state"] == "failed" and s1["initial"]["code"] == "catalog-limit"
        assert all(p["step0_eligible"] is False for p in s1["peers"])
        await v1.close()

        # 5b2: on_dropped() invalidates startup correlation -> connection-changed -> step0_eligible is False.
        v2 = Variables("r-b2-5b2", lambda _: None)
        v2.connect(_NoopSource())
        v2.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v2.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v2.on_synced()
        assert v2.summary()["initial"] == {"state": "ready"}
        assert v2.summary()["peers"][0]["step0_eligible"] is True
        v2.on_dropped()
        s2 = v2.summary()
        assert s2["initial"]["state"] == "failed" and s2["initial"]["code"] == "connection-changed"
        assert all(p["step0_eligible"] is False for p in s2["peers"])
        await v2.close()

        # 5b3: Sibling target failed (missing-agent) -> step0_eligible is False even on healthy peer A.
        v3 = Variables("r-b2-5b3", lambda _: None)
        v3.connect(_NoopSource())
        v3.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v3.on_initial_catalog(StartCatalogInfo(rows=(
            StartCatalogRow("A", 1, ""),
            StartCatalogRow("B", 0, "missing"),
        )))
        v3.on_synced()
        s3 = v3.summary()
        assert s3["initial"]["state"] == "failed" and s3["initial"]["code"] == "missing-agent"
        assert all(p["step0_eligible"] is False for p in s3["peers"])
        await v3.close()

        # 5b5: Corrupt variable schema -> catalog-invalid -> step0_eligible is False.
        v5 = Variables("r-b2-5b5", lambda _: None)
        v5.connect(_NoopSource())
        v5.on_peers([_make_peer("A", 1, [{"name": "", "type": "real", "role": "parameter"}], connected=True)], [])
        v5.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v5.on_synced()
        s5 = v5.summary()
        assert s5["initial"]["state"] == "failed" and s5["initial"]["code"] == "catalog-invalid"
        assert all(p["step0_eligible"] is False for p in s5["peers"])
        await v5.close()

        # Post-sync reconnect: initial stays failed(connection-changed) -> step0_eligible stays False after resync.
        v6 = Variables("r-b2-reconn", lambda _: None)
        v6.connect(_NoopSource())
        v6.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v6.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v6.on_synced()
        v6.on_lost("UNAVAILABLE: drop", fatal=False)
        v6.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v6.on_synced()
        s6 = v6.summary()
        assert s6["state"] == "ready"
        assert s6["initial"]["state"] == "failed" and s6["initial"]["code"] == "connection-changed"
        assert all(p["step0_eligible"] is False for p in s6["peers"])
        await v6.close()

    asyncio.run(main())


# ------------------------------------------------------------ 9. Reconcile Write-Operation Recovery Regressions


def test_reconcile_write_operation_recovery_state_machine() -> None:
    """PR #830 follow-up Finding 1: ListPeers freshness is separated from open-operation recovery,
    generation switches supersede dead-gen RPCs without applying stale results, extra drops coalesce
    on the single runner, close/end/source-swap discard stale results with zero leaked tasks, and
    reconcile never flips initial.failed back to ready."""
    from vehicle_sil_gui.source import TargetInfo

    class _ReconcileSource(_NoopSource):
        def __init__(self) -> None:
            super().__init__()
            self.peers_replies: list[tuple[asyncio.Event | None, list[PeerInfo]]] = []
            self.op_replies: list[tuple[asyncio.Event | None, OperationInfo | None]] = []
            self.read_peers_entered: list[asyncio.Event] = []
            self.read_op_entered: list[asyncio.Event] = []
            self.read_op_calls: list[int] = []
            self.cancelled_rpcs = 0

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            idx = self.read_peers_calls
            self.read_peers_calls += 1
            if idx < len(self.read_peers_entered):
                self.read_peers_entered[idx].set()
            gate, reply = self.peers_replies[min(idx, len(self.peers_replies) - 1)]
            try:
                if gate is not None:
                    await gate.wait()
            except asyncio.CancelledError:
                self.cancelled_rpcs += 1
                raise
            return list(reply)

        async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
            idx = len(self.read_op_calls)
            self.read_op_calls.append(seq)
            if idx < len(self.read_op_entered):
                self.read_op_entered[idx].set()
            gate, reply = self.op_replies[min(idx, len(self.op_replies) - 1)]
            try:
                if gate is not None:
                    await gate.wait()
            except asyncio.CancelledError:
                self.cancelled_rpcs += 1
                raise
            return reply

    async def main() -> None:
        # 1. Same-generation optional ECU join during ListPeers -> read_operation runs, done=True, no peer rewind.
        src1 = _ReconcileSource()
        g1 = asyncio.Event()
        e1 = asyncio.Event()
        src1.read_peers_entered.append(e1)
        src1.peers_replies.append((g1, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src1.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=10_000_000)])))
        v1 = Variables("r-rec-opt-join", lambda _: None)
        v1.connect(src1)
        v1.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v1.on_synced()
        v1.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v1.on_dropped()
        await asyncio.wait_for(e1.wait(), timeout=scaled(2.0))
        v1.on_peers([_make_peer("X", 2, SCHEMA_X, connected=True)], [])
        g1.set()
        assert v1._reconciling is not None
        await asyncio.wait_for(v1._reconciling, timeout=scaled(2.0))
        assert set(v1.peers) == {"A", "X"}  # no peer rewind
        assert src1.read_op_calls == [1]
        assert v1.operations[1]["done"] is True and v1.operations[1]["state"] == "applied"
        await v1.close()

        # 2. Same-generation target ECU disconnect during ListPeers -> disconnected ECU NOT revived AND op recovers.
        src2 = _ReconcileSource()
        g2 = asyncio.Event()
        e2 = asyncio.Event()
        src2.read_peers_entered.append(e2)
        src2.peers_replies.append((g2, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src2.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=15_000_000)])))
        v2 = Variables("r-rec-disc", lambda _: None)
        v2.connect(src2)
        v2.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v2.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v2.on_synced()
        assert v2.summary()["initial"] == {"state": "ready"}
        v2.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v2.on_dropped()
        await asyncio.wait_for(e2.wait(), timeout=scaled(2.0))
        v2.on_peers([_make_peer("A", 1, SCHEMA_A, connected=False)], [])
        g2.set()
        assert v2._reconciling is not None
        await asyncio.wait_for(v2._reconciling, timeout=scaled(2.0))
        assert v2.peers["A"].connected is False  # never revived
        assert src2.read_op_calls == [1]
        assert v2.operations[1]["done"] is True and v2.operations[1]["state"] == "applied"
        assert v2.summary()["initial"]["state"] == "failed"
        assert v2.summary()["initial"]["code"] == "connection-changed"
        await v2.close()

        # 3a. Connection-generation switch while old-gen ListPeers is HUNG -> dead gen RPC superseded, new gen recovers.
        src3a = _ReconcileSource()
        hung_gate = asyncio.Event()  # intentionally never set
        e3a = asyncio.Event()
        src3a.read_peers_entered.append(e3a)
        src3a.peers_replies.append((hung_gate, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src3a.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=20_000_000)])))
        v3a = Variables("r-rec-gen-hung", lambda _: None)
        v3a.connect(src3a)
        v3a.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v3a.on_synced()
        v3a.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v3a.on_dropped()
        await asyncio.wait_for(e3a.wait(), timeout=scaled(2.0))
        runner3a = v3a._reconciling
        assert runner3a is not None
        v3a.on_lost("UNAVAILABLE: reconnect", fatal=False)
        v3a.on_peers([_make_peer("A", 2, SCHEMA_A, connected=False)], [])
        v3a.on_synced()  # triggers new-gen op recovery while old-gen read_peers is still hung
        await asyncio.wait_for(runner3a, timeout=scaled(2.0))
        assert v3a._reconciling is runner3a  # single runner reused
        assert src3a.cancelled_rpcs == 1
        assert src3a.read_peers_calls == 1
        assert src3a.read_op_calls == [1]
        assert v3a.peers["A"].connection_id == 2 and v3a.peers["A"].connected is False
        assert v3a.operations[1]["done"] is True and v3a.operations[1]["state"] == "applied"
        await v3a.close()

        # 3b. Connection-generation switch while old-gen read_operation is in flight -> old-gen reply ignored,
        # new valid connection recovers open op with fresh result.
        src3b = _ReconcileSource()
        op_gate = asyncio.Event()
        op_entered = asyncio.Event()
        src3b.peers_replies.append((None, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src3b.read_op_entered.append(op_entered)
        src3b.op_replies.append((op_gate, OperationInfo(1, True, [TargetInfo("A", "rejected", reason="stale-gen")])))
        src3b.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=30_000_000)])))
        v3b = Variables("r-rec-gen-op", lambda _: None)
        v3b.connect(src3b)
        v3b.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v3b.on_synced()
        v3b.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v3b.on_dropped()
        await asyncio.wait_for(op_entered.wait(), timeout=scaled(2.0))
        v3b.on_lost("UNAVAILABLE: drop", fatal=False)
        op_gate.set()
        assert v3b._reconciling is not None
        await asyncio.wait_for(v3b._reconciling, timeout=scaled(2.0))
        # Stale gen-0 read_operation reply MUST be ignored.
        assert v3b.operations[1]["done"] is False and v3b.operations[1]["state"] == "queued"
        # Now reconnect on gen 1 -> fresh read_operation recovers op 1.
        v3b.on_peers([_make_peer("A", 2, SCHEMA_A, connected=True)], [])
        v3b.on_synced()
        assert v3b._reconciling is not None
        await asyncio.wait_for(v3b._reconciling, timeout=scaled(2.0))
        assert src3b.read_op_calls == [1, 1]
        assert v3b.operations[1]["done"] is True and v3b.operations[1]["state"] == "applied"
        assert v3b.operations[1]["peers"]["A"]["applied_at_ms"] == 30
        await v3b.close()

        # 3c. on_lost() cancels an obsolete in-flight reconcile RPC immediately even when NO reconnect arrives,
        # and clears any same-batch _batch_reconcile_peers so no stale reconcile starts.
        for fatal in (False, True):
            src3c = _ReconcileSource()
            never_gate = asyncio.Event()
            e3c = asyncio.Event()
            src3c.read_peers_entered.append(e3c)
            src3c.peers_replies.append((never_gate, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
            v3c = Variables(f"r-rec-lost-cancel-{int(fatal)}", lambda _: None)
            v3c.connect(src3c)
            v3c.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
            v3c.on_synced()
            v3c.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
            v3c.on_dropped()
            await asyncio.wait_for(e3c.wait(), timeout=scaled(2.0))
            runner3c = v3c._reconciling
            rpc3c = v3c._reconcile_rpc
            assert runner3c is not None and rpc3c is not None and not rpc3c.done()
            with v3c.batch():
                v3c.on_dropped()
                v3c.on_lost("UNAVAILABLE: dropped without reconnect", fatal=fatal)
            assert v3c._batch_reconcile_peers is None
            assert v3c._reconcile_pending_peers is None
            await asyncio.wait_for(runner3c, timeout=scaled(2.0))
            assert runner3c.done() and rpc3c.done()
            assert v3c._reconcile_rpc is None
            assert src3c.cancelled_rpcs == 1
            assert src3c.read_peers_calls == 1
            assert src3c.read_op_calls == []
            await v3c.close()

        # 4. Extra on_dropped during in-flight reconcile -> coalesced into one follow-up pass, single runner, no loop.
        src4 = _ReconcileSource()
        g4 = asyncio.Event()
        e4 = asyncio.Event()
        src4.read_peers_entered.append(e4)
        src4.peers_replies.append((g4, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src4.peers_replies.append((None, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src4.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=10_000_000)])))
        src4.op_replies.append((None, OperationInfo(2, False, [TargetInfo("A", "queued")])))
        src4.op_replies.append((None, OperationInfo(2, True, [TargetInfo("A", "applied", applied_at_ns=20_000_000)])))
        v4 = Variables("r-rec-coalesce", lambda _: None)
        v4.connect(src4)
        v4.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v4.on_synced()
        v4.on_operations([
            OperationInfo(1, False, [TargetInfo("A", "queued")]),
            OperationInfo(2, False, [TargetInfo("A", "queued")]),
        ])
        v4.on_dropped()
        await asyncio.wait_for(e4.wait(), timeout=scaled(2.0))
        runner4 = v4._reconciling
        assert runner4 is not None
        # Multiple drops during in-flight reconcile coalesce into one follow-up pass.
        v4.on_dropped()
        v4.on_dropped()
        v4.on_dropped()
        assert v4._reconciling is runner4
        g4.set()
        await asyncio.wait_for(runner4, timeout=scaled(2.0))
        assert v4._reconciling is runner4 and runner4.done()
        assert src4.read_peers_calls == 2
        assert src4.read_op_calls == [1, 2, 2]
        assert v4.operations[1]["done"] is True and v4.operations[2]["done"] is True
        await v4.close()

        # 5a. Run end via on_time(ended=True) during read_operation -> cancels obsolete RPC immediately
        # without waiting for the gate and leaves operation untouched.
        src5a = _ReconcileSource()
        g5a = asyncio.Event()
        e5a = asyncio.Event()
        src5a.peers_replies.append((None, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src5a.read_op_entered.append(e5a)
        src5a.op_replies.append((g5a, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=50_000_000)])))
        v5a = Variables("r-rec-end", lambda _: None)
        v5a.connect(src5a)
        v5a.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v5a.on_synced()
        v5a.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v5a.on_dropped()
        await asyncio.wait_for(e5a.wait(), timeout=scaled(2.0))
        rpc5a = v5a._reconcile_rpc
        assert rpc5a is not None and not rpc5a.done()
        v5a.on_time(TimeInfo(50_000_000, False, False, True))
        assert v5a._reconciling is not None
        await asyncio.wait_for(v5a._reconciling, timeout=scaled(2.0))
        assert rpc5a.done() and v5a._reconcile_rpc is None
        assert src5a.cancelled_rpcs == 1
        assert v5a.operations[1]["done"] is False and v5a.operations[1]["state"] == "queued"
        await v5a.close()

        # 5b. close() during hung read_peers -> cleanly cancels runner and inner RPC, zero lingering tasks.
        src5b = _ReconcileSource()
        g5b = asyncio.Event()
        e5b = asyncio.Event()
        src5b.read_peers_entered.append(e5b)
        src5b.peers_replies.append((g5b, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        v5b = Variables("r-rec-close", lambda _: None)
        v5b.connect(src5b)
        v5b.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v5b.on_synced()
        v5b.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v5b.on_dropped()
        await asyncio.wait_for(e5b.wait(), timeout=scaled(2.0))
        rpc_task = v5b._reconcile_rpc
        runner5b = v5b._reconciling
        assert rpc_task is not None and runner5b is not None
        await v5b.close()
        assert v5b._reconciling is None and v5b._reconcile_rpc is None
        assert runner5b.done() and rpc_task.done()
        assert src5b.cancelled_rpcs == 1

        # 5c. Source swap during in-flight recovery -> stale old-source results ignored, new source recovers cleanly.
        src5c_old = _ReconcileSource()
        g5c_old = asyncio.Event()
        e5c_old = asyncio.Event()
        src5c_old.read_peers_entered.append(e5c_old)
        src5c_old.peers_replies.append((g5c_old, [_make_peer("A", 1, SCHEMA_A, connected=False)]))
        src5c_old.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "rejected", reason="old-src")])))

        src5c_new = _ReconcileSource()
        src5c_new.peers_replies.append((None, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src5c_new.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=40_000_000)])))

        v5c = Variables("r-rec-swap", lambda _: None)
        v5c.connect(src5c_old)
        v5c.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v5c.on_synced()
        v5c.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v5c.on_dropped()
        await asyncio.wait_for(e5c_old.wait(), timeout=scaled(2.0))
        v5c.connect(src5c_new)
        v5c.on_dropped()
        assert v5c._reconciling is not None
        await asyncio.wait_for(v5c._reconciling, timeout=scaled(2.0))
        assert src5c_old.read_op_calls == []
        assert src5c_new.read_op_calls == [1]
        assert v5c.peers["A"].connected is True
        assert v5c.operations[1]["done"] is True and v5c.operations[1]["state"] == "applied"
        await v5c.close()

        # 6. initial.failed is NEVER reverted to ready by reconcile (ListPeers, op recovery, or resync).
        src6 = _ReconcileSource()
        src6.peers_replies.append((None, [_make_peer("A", 1, SCHEMA_A, connected=True)]))
        src6.op_replies.append((None, OperationInfo(1, True, [TargetInfo("A", "applied", applied_at_ns=10_000_000)])))
        v6 = Variables("r-rec-init-latch", lambda _: None)
        v6.connect(src6)
        v6.on_peers([_make_peer("A", 1, SCHEMA_A, connected=True)], [])
        v6.on_initial_catalog(StartCatalogInfo(rows=(StartCatalogRow("A", 1, ""),)))
        v6.on_synced()
        assert v6.summary()["initial"] == {"state": "ready"}
        v6.on_operations([OperationInfo(1, False, [TargetInfo("A", "queued")])])
        v6.on_dropped()
        assert v6._reconciling is not None
        await asyncio.wait_for(v6._reconciling, timeout=scaled(2.0))
        assert v6.summary()["initial"]["state"] == "failed"
        assert v6.summary()["initial"]["code"] == "connection-changed"
        v6.on_synced()
        assert v6.summary()["initial"]["state"] == "failed"
        assert v6.summary()["initial"]["code"] == "connection-changed"
        await v6.close()

    asyncio.run(main())
