"""Pure in-memory tests for bounded coalesced peer lifecycle transitions in `GrpcSource -> Variables`.

Covers:
1. Coalesced vs separate-drain equivalence across incarnation return (`A1 -> B2 -> A3 -> A4`,
   with and without disconnect updates), control `A1 -> B2 -> A3`, same-incarnation reconnects,
   and single/multiple `removed_peer` + re-add cycles.
2. Per-peer transition bounds (`PEER_TRANSITIONS_PER_PEER = 32`): same-incarnation and
   empty-incarnation placeholder (`incarnation=""`, `connection_id=0`) collapsing, alternating
   incarnation overflow (`on_dropped` with zero synthesized `removed_peer`), and buffer invariants.
3. Synthetic high-cardinality Watch input (`511`/`512` and Hub `std::map` alphabetical `P000..P511`
   before `Z` across reconnect) contrasting bounce, same-incarnation reconnect, and `remove/readd`
   plus next normal updates (distinct from standard Runner's lifetime 256-name `HubTransport`).
4. Schema-less intermediate notifications (`PeerInfo.schema_included=False`) preserving existing
   `Variables` schema, `StartCatalog`, `Limits.peers` slot release, `values` discard / `pure_sim_state`,
   and reconnect / `close()` buffer cleanup (`Watch` start failure, `_stop_flag`, zero carryover).
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from conftest import scaled
from vehicle_sil_gui import control
from vehicle_sil_gui.source import ListSample
from vehicle_sil_gui.variables import Limits, Variables

_WATCHDOG = SimpleNamespace(cancel=lambda: None)


class _SpySink:
    """Shared forwarding `Sink` wrapper around `Variables` recording lifecycle callbacks."""

    def __init__(self, target: Variables) -> None:
        self._target = target
        self.events: list[tuple] = []
        self.removed_calls: list[list[str]] = []
        self.dropped_calls = 0
        self.record_events = False
        self.on_fatal_lost: asyncio.Event | None = None

    def batch(self):
        return self._target.batch()

    def on_peers(self, peers, removed):
        if removed:
            self.removed_calls.append(list(removed))
        if self.record_events:
            self.events.append((
                "peers",
                [(p.name, p.incarnation, p.connection_id, p.connected, p.schema_included) for p in peers],
                list(removed),
            ))
        self._target.on_peers(peers, removed)

    def on_availability(self, peer_name, incarnation, states):
        if self.record_events:
            self.events.append(("availability", peer_name, incarnation, list(states)))
        self._target.on_availability(peer_name, incarnation, states)

    def on_initial_catalog(self, catalog):
        if self.record_events:
            self.events.append(("initial_catalog", len(catalog.rows)))
        self._target.on_initial_catalog(catalog)

    def on_operations(self, ops):
        if self.record_events:
            self.events.append(("operations", [o.seq for o in ops]))
        self._target.on_operations(ops)

    def on_samples(self, samples):
        if self.record_events:
            self.events.append(("samples", {k: v.sequence for k, v in samples.items()}))
        self._target.on_samples(samples)

    def on_time(self, t):
        if self.record_events:
            self.events.append(("time", t.now_ns))
        self._target.on_time(t)

    def on_synced(self):
        if self.record_events:
            self.events.append(("synced",))
        self._target.on_synced()

    def on_dropped(self):
        self.dropped_calls += 1
        if self.record_events:
            self.events.append(("dropped",))
        self._target.on_dropped()

    def on_lost(self, reason, fatal):
        if self.record_events:
            self.events.append(("lost", fatal))
        if fatal and self.on_fatal_lost is not None:
            self.on_fatal_lost.set()
        self._target.on_lost(reason, fatal)


def _make_peer(
    pb,
    name: str,
    inc: str,
    conn: int,
    *,
    connected: bool = True,
    has_agent: bool = True,
    sim_state: str = "",
    with_schema: bool = True,
):
    schema = (
        [
            pb.VariableInfo(
                name="x",
                type=pb.VALUE_TYPE_REAL,
                causality=pb.CAUSALITY_INPUT,
                availability=pb.AVAILABILITY_ACTIVE,
            ),
            pb.VariableInfo(
                name="mode",
                type=pb.VALUE_TYPE_ENUM,
                causality=pb.CAUSALITY_INPUT,
                items=[pb.EnumItem(name="OFF", value=0), pb.EnumItem(name="RUN", value=1)],
            ),
        ]
        if with_schema
        else []
    )
    return pb.PeerInfo(
        participant=name,
        incarnation=inc,
        connection_id=conn,
        connected=connected,
        has_agent=has_agent,
        simulation_state=sim_state,
        virtual_time=has_agent,
        schema=schema,
    )


def _make_placeholder(pb, name: str = "E"):
    return pb.PeerInfo(participant=name, incarnation="", connection_id=0, connected=False, has_agent=False)


def _peer_update(pb, name: str, inc: str, conn: int, **kwargs):
    return pb.Update(peer=_make_peer(pb, name, inc, conn, **kwargs))


def _attach_source(lib, sink) -> control.GrpcSource:
    src = control.GrpcSource(lib, "127.0.0.1:1", None)
    src._sink = sink
    src._wake = lambda: None  # type: ignore[method-assign]
    return src


def _buffer_lengths(src: control.GrpcSource) -> dict[str, int]:
    with src._lock:
        return {
            "peers": len(src._peers),
            "peer_transitions": len(src._peer_transitions),
            "removed": len(src._removed),
            "peer_states": len(src._peer_states),
            "values": len(src._values),
            "operations": len(src._operations),
            "availability": len(src._availability),
            "initial_catalogs": len(src._initial_catalogs),
        }


def test_coalesced_lifecycle_boundaries_match_separate_drains(control_env: dict) -> None:
    """Coalesced `_follow()` + `_take()` delivers the same `Variables` lifecycle transitions as
    separate drains across incarnation return (`A1 -> B2 -> A3 -> A4`, with/without disconnects),
    control (`A1 -> B2 -> A3`), same-incarnation reconnects, and single/multiple `remove/readd`."""
    lib = control.load()
    pb = lib.pb

    def run_history(drain2: list, *, coalesced: bool, followup: list | None = None) -> dict:
        v = Variables("r-life", emit=lambda _: None, ending=lambda: False)
        spy = _SpySink(v)
        src = _attach_source(lib, spy)

        async def main() -> dict:
            # Drain 1: initial A1 + cached sample on E so incarnation change clearance is observable.
            src._follow(iter([_peer_update(pb, "E", "A", 1), pb.Update(initial_done=True)]), _WATCHDOG)
            src._take()
            v.peers["E"].sample = ListSample("A", 1_000_000, 1, [1.0, 0])
            spy.record_events = True

            if coalesced:
                src._follow(iter(drain2), _WATCHDOG)
                src._take()
            else:
                for upd in drain2:
                    src._follow(iter([upd]), _WATCHDOG)
                    src._take()

            spy.record_events = False
            # Next normal operation after Drain 2.
            for upd in (followup or []):
                src._follow(iter([upd]), _WATCHDOG)
                src._take()

            peer = v.peers.get("E")
            res = {
                "present": peer is not None,
                "incarnation": peer.incarnation if peer is not None else None,
                "connection_id": peer.connection_id if peer is not None else None,
                "version": peer.version if peer is not None else None,
                "sample_cleared": (peer.sample is None) if peer is not None else True,
                "var_names": [item["name"] for item in peer.variables] if peer is not None else [],
                "dead_conn_max": v._dead_conn_max.get("E", 0),
                "max_conn_seen": v._max_conn_seen.get("E", 0),
                "removed_calls": spy.removed_calls,
                "dropped_calls": spy.dropped_calls,
                "peer_seq": [
                    ("rem", rem) if rem else ("peer", [(n, i, c) for n, i, c, _, _ in ps])
                    for kind, ps, rem in (e for e in spy.events if e[0] == "peers")
                ],
            }
            await src.close()
            return res

        return asyncio.run(main())

    # 1) Incarnation return B2 -> A3 -> A4 (without and with disconnect frames) + next normal update A4 Paused
    bounce_no_disc = [
        _peer_update(pb, "E", "B", 2),
        _peer_update(pb, "E", "A", 3),
        _peer_update(pb, "E", "A", 4),
    ]
    sep = run_history(bounce_no_disc, coalesced=False, followup=[_peer_update(pb, "E", "A", 4, sim_state="Paused")])
    coal = run_history(bounce_no_disc, coalesced=True, followup=[_peer_update(pb, "E", "A", 4, sim_state="Paused")])
    assert coal == sep
    assert coal["version"] == 3  # A1(1) -> B2(2) -> A3(3) -> A4(3)
    assert coal["sample_cleared"] is True
    assert coal["var_names"] == ["x", "mode"]
    assert coal["dead_conn_max"] == 3
    assert coal["max_conn_seen"] == 4
    assert coal["removed_calls"] == []

    bounce_with_disc = [
        _peer_update(pb, "E", "A", 1, connected=False),
        _peer_update(pb, "E", "B", 2, connected=True),
        _peer_update(pb, "E", "B", 2, connected=False),
        _peer_update(pb, "E", "A", 3, connected=True),
        _peer_update(pb, "E", "A", 3, connected=False),
        _peer_update(pb, "E", "A", 4, connected=True),
    ]
    disc_sep = run_history(bounce_with_disc, coalesced=False)
    disc_coal = run_history(bounce_with_disc, coalesced=True)
    assert disc_coal["version"] == disc_sep["version"] == 3
    assert disc_coal["sample_cleared"] is True
    assert disc_coal["dead_conn_max"] == disc_sep["dead_conn_max"] == 3
    assert disc_coal["max_conn_seen"] == disc_sep["max_conn_seen"] == 4
    assert disc_coal["removed_calls"] == []

    # 2) Control: A1 -> B2 -> A3
    ctrl = [_peer_update(pb, "E", "B", 2), _peer_update(pb, "E", "A", 3)]
    assert run_history(ctrl, coalesced=True) == run_history(ctrl, coalesced=False)

    # 3) Same-incarnation reconnect only (with and without disconnects): version stays 1, sample kept until refresh
    for same_inc in (
        [_peer_update(pb, "E", "A", 2), _peer_update(pb, "E", "A", 3), _peer_update(pb, "E", "A", 4)],
        [
            _peer_update(pb, "E", "A", 1, connected=False),
            _peer_update(pb, "E", "A", 2, connected=True),
            _peer_update(pb, "E", "A", 2, connected=False),
            _peer_update(pb, "E", "A", 3, connected=True),
            _peer_update(pb, "E", "A", 3, connected=False),
            _peer_update(pb, "E", "A", 4, connected=True),
        ],
    ):
        same_sep = run_history(same_inc, coalesced=False)
        same_coal = run_history(same_inc, coalesced=True)
        assert same_coal["version"] == same_sep["version"] == 1
        assert same_coal["sample_cleared"] is False
        assert same_coal["dead_conn_max"] == same_sep["dead_conn_max"] == 3
        assert same_coal["max_conn_seen"] == same_sep["max_conn_seen"] == 4
        assert same_coal["removed_calls"] == []

    # 4) Single remove/readd/remove followed by next drain A3, and multiple remove/readd cycles in one drain
    rem_readd_rem = [
        pb.Update(removed_peer="E"),
        _peer_update(pb, "E", "A", 2),
        pb.Update(removed_peer="E"),
    ]
    r3_sep = run_history(rem_readd_rem, coalesced=False, followup=[_peer_update(pb, "E", "A", 3)])
    r3_coal = run_history(rem_readd_rem, coalesced=True, followup=[_peer_update(pb, "E", "A", 3)])
    assert r3_coal == r3_sep
    assert r3_coal["removed_calls"] == [["E"], ["E"]]
    assert r3_coal["dead_conn_max"] == 2
    assert r3_coal["max_conn_seen"] == 3

    multi_rem = [
        pb.Update(removed_peer="E"),
        _peer_update(pb, "E", "A", 2),
        pb.Update(removed_peer="E"),
        _peer_update(pb, "E", "A", 3),
        pb.Update(removed_peer="E"),
        _peer_update(pb, "E", "A", 4),
    ]
    mr_sep = run_history(multi_rem, coalesced=False)
    mr_coal = run_history(multi_rem, coalesced=True)
    assert mr_coal == mr_sep
    assert mr_coal["removed_calls"] == [["E"], ["E"], ["E"]]
    assert mr_coal["dead_conn_max"] == 3
    assert mr_coal["max_conn_seen"] == 4


def test_per_peer_bounds_placeholders_and_overflow_without_fake_remove(control_env: dict) -> None:
    """Verify O(1) collapsing for same-incarnation and empty-incarnation placeholder floods,
    bounded alternating-incarnation overflow (`on_dropped` with zero fabricated `removed`),
    and `_take()` buffer release."""
    lib = control.load()
    pb = lib.pb
    cap = control.PEER_TRANSITIONS_PER_PEER

    def run_flood(drain2: list, final_conn: int) -> dict:
        v = Variables("r-flood", emit=lambda _: None, ending=lambda: False)
        spy = _SpySink(v)
        src = _attach_source(lib, spy)

        async def main() -> dict:
            src._follow(
                iter([
                    _peer_update(pb, "E", "A", 1),
                    pb.Update(availability=pb.PeerAvailability(
                        peer="E", incarnation="A", states=[pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_ACTIVE]
                    )),
                    pb.Update(initial_done=True),
                ]),
                _WATCHDOG,
            )
            src._take()
            v.peers["E"].sample = ListSample("A", 1_000_000, 1, [1.0, 0])

            src._follow(iter(drain2), _WATCHDOG)
            with src._lock:
                bucket_lens = {k: len(b) for k, b in src._peer_transitions.items()}
                keys_subset = set(src._peer_transitions) <= (set(src._peers) | src._removed)
                all_lightweight = all(
                    item is None or isinstance(item, control._PeerTransition)
                    for b in src._peer_transitions.values()
                    for item in b
                )
            src._take()
            after_take = _buffer_lengths(src)

            # Next normal operation on the latest connection.
            src._follow(iter([_peer_update(pb, "E", "A", final_conn, sim_state="Running")]), _WATCHDOG)
            src._take()

            peer = v.peers["E"]
            res = {
                "bucket_lens": bucket_lens,
                "keys_subset": keys_subset,
                "all_lightweight": all_lightweight,
                "after_take_empty": all(after_take[k] == 0 for k in ("peers", "peer_transitions", "removed")),
                "removed_calls": spy.removed_calls,
                "dropped_calls": spy.dropped_calls,
                "version": peer.version,
                "sample_cleared": peer.sample is None,
                "sim_state": peer.simulation_state,
                "dead_conn_max": v._dead_conn_max.get("E", 0),
                "max_conn_seen": v._max_conn_seen.get("E", 0),
                "told_avail_present": "E" in v._told_availability,
            }
            await src.close()
            return res

        return asyncio.run(main())

    # 1) Pure same-incarnation reconnect flood (> cap) stays O(1), version == 1, dropped == 0, no remove
    n_same = cap + 50
    r_same = run_flood([_peer_update(pb, "E", "A", c) for c in range(2, n_same + 1)], n_same)
    assert r_same["keys_subset"] and r_same["all_lightweight"] and r_same["after_take_empty"]
    assert r_same["bucket_lens"] == {"E": 1}
    assert r_same["dropped_calls"] == 0 and r_same["removed_calls"] == []
    assert r_same["version"] == 1 and r_same["sample_cleared"] is False
    assert r_same["dead_conn_max"] == n_same - 1 and r_same["max_conn_seen"] == n_same
    assert r_same["told_avail_present"] is True and r_same["sim_state"] == "Running"

    # 2) B2 followed by > cap same-incarnation reconnects keeps B2 in O(1) without drop or fake remove
    r_mid = run_flood(
        [_peer_update(pb, "E", "B", 2)] + [_peer_update(pb, "E", "A", c) for c in range(3, n_same + 1)],
        n_same,
    )
    assert r_mid["bucket_lens"] == {"E": 2}
    assert r_mid["dropped_calls"] == 0 and r_mid["removed_calls"] == []
    assert r_mid["version"] == 3 and r_mid["sample_cleared"] is True
    assert r_mid["dead_conn_max"] == n_same - 1 and r_mid["told_avail_present"] is True

    # 3) Empty-incarnation placeholders ("", 0) interleaved with same-incarnation / B2 / removed_peer
    n_ph = cap + 10
    ph_same = [u for c in range(2, n_ph + 1) for u in (pb.Update(peer=_make_placeholder(pb)), _peer_update(pb, "E", "A", c))]
    r_ph_same = run_flood(ph_same, n_ph)
    assert r_ph_same["bucket_lens"] == {"E": 1}
    assert r_ph_same["dropped_calls"] == 0 and r_ph_same["removed_calls"] == []
    assert r_ph_same["version"] == 1

    ph_bounce = [_peer_update(pb, "E", "B", 2)] + [
        u for c in range(3, n_ph + 1) for u in (pb.Update(peer=_make_placeholder(pb)), _peer_update(pb, "E", "A", c))
    ]
    r_ph_bounce = run_flood(ph_bounce, n_ph)
    assert r_ph_bounce["bucket_lens"] == {"E": 2}
    assert r_ph_bounce["dropped_calls"] == 0 and r_ph_bounce["removed_calls"] == []
    assert r_ph_bounce["version"] == 3 and r_ph_bounce["sample_cleared"] is True

    ph_rem = [pb.Update(removed_peer="E"), _peer_update(pb, "E", "A", 2)] + [
        u for c in range(3, n_ph + 1) for u in (pb.Update(peer=_make_placeholder(pb)), _peer_update(pb, "E", "A", c))
    ]
    r_ph_rem = run_flood(ph_rem, n_ph)
    assert r_ph_rem["bucket_lens"] == {"E": 2}
    assert r_ph_rem["dropped_calls"] == 0 and r_ph_rem["removed_calls"] == [["E"]]

    # 4) True alternating-incarnation overflow (> cap) ending on "A": capped at cap, on_dropped, ZERO fake remove
    n_alt = cap * 2 + 5  # odd -> ends on "A"
    alt_flood = [_peer_update(pb, "E", "B" if c % 2 == 0 else "A", c) for c in range(2, n_alt + 1)]
    r_alt = run_flood(alt_flood, n_alt)
    assert r_alt["keys_subset"] and r_alt["all_lightweight"] and r_alt["after_take_empty"]
    assert r_alt["bucket_lens"] == {"E": cap}
    assert r_alt["dropped_calls"] == 1 and r_alt["removed_calls"] == []
    assert r_alt["version"] > 1 and r_alt["sample_cleared"] is True
    assert r_alt["dead_conn_max"] == n_alt - 1 and r_alt["max_conn_seen"] == n_alt
    assert r_alt["told_avail_present"] is True and r_alt["sim_state"] == "Running"


def test_synthetic_high_cardinality_and_map_order_reconnect_contrasts(control_env: dict) -> None:
    """Synthetic high-cardinality Watch input boundary check (distinct from standard Runner's
    lifetime 256-name `HubTransport`): verifies 511/512 reconnect and Hub `std::map` alphabetical
    order (`P000..P511` before `Z`) across incarnation bounce, same-incarnation reconnect, and
    `removed_peer` + re-add contrasts with next normal operations."""
    lib = control.load()
    pb = lib.pb

    def run_case(
        target: str,
        n_others: int,
        *,
        map_order: bool,
        mode: str,
        limits: Limits | None = None,
    ) -> dict:
        v = Variables(f"r-hc-{target}-{n_others}-{mode}", emit=lambda _: None, ending=lambda: False, limits=limits)
        spy = _SpySink(v)
        src = _attach_source(lib, spy)

        async def main() -> dict:
            if map_order:
                # Z syncs alone first (held in v.peers), then P000..P{n-2} join.
                src._follow(iter([_peer_update(pb, target, "A", 1), pb.Update(initial_done=True)]), _WATCHDOG)
                src._take()
                src._follow(iter([_peer_update(pb, f"P{i:03d}", "A", 2 + i) for i in range(n_others - 1)]), _WATCHDOG)
                src._take()
            else:
                first = (
                    [_peer_update(pb, target, "A", 1)]
                    + [_peer_update(pb, f"P{i}", "A", 2 + i) for i in range(511)]
                    + [pb.Update(initial_done=True)]
                )
                src._follow(iter(first), _WATCHDOG)
                src._take()
            assert target in v.peers
            v.peers[target].sample = ListSample("A", 1_000_000, 1, [1.0, 0])

            with src._lock:
                src._lost = ("UNAVAILABLE: reconnect", False)
            src._take()

            def resync_and_churn():
                prefix = (lambda i: f"P{i:03d}") if map_order else (lambda i: f"P{i}")
                for i in range(n_others):
                    yield _peer_update(pb, prefix(i), "A", 2 + i)
                src._take()
                yield _peer_update(pb, target, "A", 1)
                yield pb.Update(initial_done=True)
                for r in range(2):
                    for i in range(n_others):
                        yield _peer_update(pb, prefix(i), "A", 1000 + r * 1000 + i)
                if mode == "bounce":
                    yield _peer_update(pb, target, "B", 3000)
                    yield _peer_update(pb, target, "A", 3001)
                elif mode == "same_inc":
                    yield _peer_update(pb, target, "A", 3000)
                    yield _peer_update(pb, target, "A", 3001)
                elif mode == "remove_readd":
                    yield pb.Update(removed_peer=target)
                    yield _peer_update(pb, target, "A", 3001)

            spy.record_events = True
            src._follow(resync_and_churn(), _WATCHDOG)
            src._take()
            spy.record_events = False
            assert all(_buffer_lengths(src)[k] == 0 for k in ("peers", "peer_transitions", "removed"))

            # Next normal update on latest connection 3001.
            src._follow(iter([_peer_update(pb, target, "A", 3001, sim_state="Paused")]), _WATCHDOG)
            src._take()

            peer = v.peers.get(target)
            target_events = [
                ("rem", target) if target in rem else ("peer", [(i, c) for n, i, c, _, _ in ps if n == target])
                for kind, ps, rem in (e for e in spy.events if e[0] == "peers")
                if target in rem or any(n == target for n, _, _, _, _ in ps)
            ]
            res = {
                "present": peer is not None,
                "omitted": target in v._peer_limit_omitted,
                "version": peer.version if peer is not None else None,
                "sample_cleared": (peer.sample is None) if peer is not None else True,
                "sim_state": peer.simulation_state if peer is not None else None,
                "dead_conn_max": v._dead_conn_max.get(target, 0),
                "max_conn_seen": v._max_conn_seen.get(target, 0),
                "dropped_calls": spy.dropped_calls,
                "removed_calls": [r for r in spy.removed_calls if target in r],
                "target_events": target_events,
            }
            await src.close()
            return res

        return asyncio.run(main())

    # 1) 511 and 512 reconnect bounces (under default Limits(peers=256), E remains held in v.peers)
    for n in (511, 512):
        r = run_case("E", n, map_order=False, mode="bounce")
        assert r["present"] is True and r["version"] == 3 and r["sample_cleared"] is True
        assert r["dead_conn_max"] == 3000 and r["max_conn_seen"] == 3001
        assert r["dropped_calls"] == 0 and r["removed_calls"] == []
        assert r["sim_state"] == "Paused"

    # 2) Hub std::map order (P000..P511 before Z): bounce vs same_inc vs remove_readd
    r_bounce = run_case("Z", 512, map_order=True, mode="bounce")
    assert r_bounce["present"] is True and r_bounce["version"] == 3 and r_bounce["sample_cleared"] is True
    assert r_bounce["dead_conn_max"] == 3000 and r_bounce["max_conn_seen"] == 3001
    assert r_bounce["dropped_calls"] == 0 and r_bounce["removed_calls"] == []

    r_same = run_case("Z", 512, map_order=True, mode="same_inc")
    assert r_same["present"] is True and r_same["version"] == 1 and r_same["sample_cleared"] is False
    assert r_same["dead_conn_max"] == 3000 and r_same["max_conn_seen"] == 3001
    assert r_same["dropped_calls"] == 0 and r_same["removed_calls"] == []

    # Under default Limits(peers=256) saturation, removed_peer("Z") frees slot 256 so P255 takes it
    # before Z(A, 3001) arrives; GrpcSource still delivers Z's removal -> readd transition in order.
    r_rem_sat = run_case("Z", 512, map_order=True, mode="remove_readd")
    assert r_rem_sat["present"] is False and r_rem_sat["omitted"] is True
    assert r_rem_sat["dead_conn_max"] == 1 and r_rem_sat["max_conn_seen"] == 3001
    assert r_rem_sat["dropped_calls"] == 0 and r_rem_sat["removed_calls"] == [["Z"]]
    assert ("rem", "Z") in r_rem_sat["target_events"]
    assert ("peer", [("A", 3001)]) in r_rem_sat["target_events"]
    assert r_rem_sat["target_events"].index(("rem", "Z")) < r_rem_sat["target_events"].index(("peer", [("A", 3001)]))

    # With room in Limits(peers), Z re-enters v.peers cleanly and accepts the next normal update.
    r_rem_room = run_case("Z", 512, map_order=True, mode="remove_readd", limits=Limits(peers=514))
    assert r_rem_room["present"] is True and r_rem_room["omitted"] is False
    assert r_rem_room["sample_cleared"] is True and r_rem_room["sim_state"] == "Paused"
    assert r_rem_room["dead_conn_max"] == 1 and r_rem_room["max_conn_seen"] == 3001
    assert r_rem_room["dropped_calls"] == 0 and r_rem_room["removed_calls"] == [["Z"]]


def test_schema_less_intermediates_preserve_catalog_limits_and_cleanup(control_env: dict) -> None:
    """Verify schema-less intermediate transitions preserve `StartCatalog`, `Limits.peers` slot
    release, `Variables` schema/omitted counts, `values`/`pure_sim_state`, `Watch` start-failure
    `_peer_states` cleanup, `close()` release, and reconnect notification ordering."""
    lib = control.load()
    pb = lib.pb

    async def main() -> None:
        # 1) Limits.peers saturation: pure-removed P0 and transient add+remove Temp release slots
        #    before live peer E's coalesced A1 -> B2 -> A3 transitions replay.
        for mode in ("pure_remove", "transient_add_remove"):
            v_lim = Variables(f"r-lim-{mode}", emit=lambda _: None, ending=lambda: False, limits=Limits(peers=2))
            src_lim = _attach_source(lib, v_lim)
            if mode == "pure_remove":
                src_lim._follow(iter([_peer_update(pb, "P0", "P", 1), _peer_update(pb, "P1", "P", 1)]), _WATCHDOG)
                src_lim._take()
                drain2 = [
                    pb.Update(removed_peer="P0"),
                    _peer_update(pb, "E", "A", 1),
                    _peer_update(pb, "E", "B", 2),
                    _peer_update(pb, "E", "A", 3),
                ]
            else:
                src_lim._follow(iter([_peer_update(pb, "P0", "P", 1)]), _WATCHDOG)
                src_lim._take()
                drain2 = [
                    _peer_update(pb, "Temp", "T", 1),
                    pb.Update(removed_peer="Temp"),
                    _peer_update(pb, "E", "A", 1),
                    _peer_update(pb, "E", "B", 2),
                    _peer_update(pb, "E", "A", 3),
                ]
            src_lim._follow(iter(drain2), _WATCHDOG)
            src_lim._take()
            assert "E" in v_lim.peers and v_lim.peers_omitted == 0 and v_lim.variables_omitted == 0
            assert v_lim.peers["E"].version == 3  # A1(1) -> B2(2) -> A3(3)
            assert [item["name"] for item in v_lim.peers["E"].variables] == ["x", "mode"]
            assert v_lim._dead_conn_max.get("E") == 2
            await src_lim.close()

        # 2) StartCatalog integrity with placeholder before confirmed row and coalesced death
        v_cat = Variables("r-cat", emit=lambda _: None, ending=lambda: False)
        src_cat = _attach_source(lib, v_cat)
        src_cat._follow(
            iter([
                pb.Update(peer=_make_placeholder(pb, "Req")),
                _peer_update(pb, "Req", "A", 5),
                pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="Req", connection=5, reason="")])),
                pb.Update(initial_done=True),
            ]),
            _WATCHDOG,
        )
        src_cat._take()
        assert v_cat.summary()["initial"] == {"state": "ready"}
        assert [item["name"] for item in v_cat.peers["Req"].variables] == ["x", "mode"]
        await src_cat.close()

        v_cat_dead = Variables("r-cat-dead", emit=lambda _: None, ending=lambda: False)
        src_cat_dead = _attach_source(lib, v_cat_dead)
        src_cat_dead._follow(
            iter([
                _peer_update(pb, "Req", "A", 5),
                pb.Update(removed_peer="Req"),
                pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="Req", connection=5, reason="")])),
                pb.Update(initial_done=True),
            ]),
            _WATCHDOG,
        )
        src_cat_dead._take()
        assert v_cat_dead.summary()["initial"]["state"] == "failed"
        assert v_cat_dead.summary()["initial"]["code"] == "connection-changed"
        await src_cat_dead.close()

        # 2b) Values discard on reconnect/bounce vs preservation on pure simulation_state change
        v_val = Variables("r-val", emit=lambda _: None, ending=lambda: False)
        spy_val = _SpySink(v_val)
        src_val = _attach_source(lib, spy_val)
        val_batches = [
            [_peer_update(pb, "E", "A", 1, sim_state="Running"), pb.Update(initial_done=True)],
            [
                pb.Update(values=pb.PeerValues(
                    peer="E", incarnation="A", snapshot=pb.Snapshot(time_ns=1_000_000, sequence=10, values=[pb.Value(d=1.0), pb.Value(i=0)])
                )),
                _peer_update(pb, "E", "A", 1, sim_state="Paused"),
            ],
            [
                pb.Update(values=pb.PeerValues(
                    peer="E", incarnation="A", snapshot=pb.Snapshot(time_ns=2_000_000, sequence=11, values=[pb.Value(d=2.0), pb.Value(i=1)])
                )),
                _peer_update(pb, "E", "B", 2, sim_state="Paused"),
                _peer_update(pb, "E", "A", 3, sim_state="Paused"),
            ],
        ]
        batch_samples: list[list[dict[str, int]]] = []

        def val_stream():
            for batch in val_batches:
                yield from batch
                spy_val.events.clear()
                spy_val.record_events = True
                src_val._take()
                spy_val.record_events = False
                batch_samples.append([e[1] for e in spy_val.events if e[0] == "samples"])

        src_val._follow(val_stream(), _WATCHDOG)
        assert batch_samples[1] == [{"E": 10}]  # pure_sim_state preserved buffered sample
        assert batch_samples[2] == []  # incarnation bounce discarded stale pre-bounce sample
        await src_val.close()

        # 3) close() clears all 8 buffered Watch collections immediately and _follow() stops on _stop_flag
        v_cl = Variables("r-close", emit=lambda _: None, ending=lambda: False)
        spy_cl = _SpySink(v_cl)
        spy_cl.record_events = True
        src_cl = _attach_source(lib, spy_cl)
        src_cl._follow(
            iter([
                _peer_update(pb, "E", "A", 1),
                _peer_update(pb, "E", "B", 2),
                pb.Update(removed_peer="Gone"),
                pb.Update(operation=pb.Operation(seq=1, done=False)),
                pb.Update(availability=pb.PeerAvailability(peer="E", incarnation="B", states=[pb.AVAILABILITY_ACTIVE])),
                pb.Update(initial=pb.StartCatalog(rows=[pb.StartCatalog.Row(peer="E", connection=2, reason="")])),
                pb.Update(values=pb.PeerValues(
                    peer="E", incarnation="B", snapshot=pb.Snapshot(time_ns=1_000_000, sequence=1, values=[pb.Value(d=1.0)])
                )),
            ]),
            _WATCHDOG,
        )
        assert all(count > 0 for count in _buffer_lengths(src_cl).values())
        await src_cl.close()
        assert all(count == 0 for count in _buffer_lengths(src_cl).values())
        # _follow() after close() breaks immediately on _stop_flag; late _take() delivers zero callbacks.
        src_cl._follow(iter([_peer_update(pb, "Late", "L", 1)]), _WATCHDOG)
        src_cl._take()
        assert all(count == 0 for count in _buffer_lengths(src_cl).values())
        assert spy_cl.events == []

        # 4) Real in-memory _read_loop(): Stream-1 notifications drain before on_lost(), Stream-2
        #    Watch() fatal start failure clears _peer_states immediately with zero carryover.
        v_rl = Variables("r-rl", emit=lambda _: None, ending=lambda: False)
        spy_rl = _SpySink(v_rl)
        spy_rl.record_events = True
        fatal_lost = asyncio.Event()
        spy_rl.on_fatal_lost = fatal_lost
        src_rl = control.GrpcSource(lib, "127.0.0.1:1", None)

        class _FakeRpcError(lib.grpc.RpcError):
            def __init__(self, code, details: str):
                super().__init__()
                self._code = code
                self._details = details

            def code(self):
                return self._code

            def details(self):
                return self._details

            def trailing_metadata(self):
                return ()

        watch_calls = 0
        s2_bufs_at_watch: dict[str, int] = {}

        class _FakeCall:
            def __init__(self, items, exc):
                self._items = items
                self._exc = exc

            def cancel(self):
                pass

            def __iter__(self):
                yield from self._items
                raise self._exc

        def fake_watch(request, metadata=None):
            nonlocal watch_calls
            watch_calls += 1
            if watch_calls == 1:
                return _FakeCall(
                    [
                        _peer_update(pb, "E", "A", 1),
                        _peer_update(pb, "E", "B", 2),
                        pb.Update(time=pb.TimeState(now_ns=1_000_000, paused=True, running=True, ended=False)),
                        pb.Update(initial_done=True),
                    ],
                    _FakeRpcError(lib.grpc.StatusCode.UNAVAILABLE, "transient"),
                )
            s2_bufs_at_watch.update(_buffer_lengths(src_rl))
            raise _FakeRpcError(lib.grpc.StatusCode.UNAUTHENTICATED, "fatal")

        src_rl._stub = SimpleNamespace(Watch=fake_watch)
        src_rl.start(spy_rl)  # type: ignore[arg-type]
        await asyncio.wait_for(fatal_lost.wait(), timeout=scaled(5.0))
        assert src_rl._thread_done is not None
        await asyncio.wait_for(src_rl._thread_done.wait(), timeout=scaled(5.0))
        assert watch_calls == 2
        assert s2_bufs_at_watch["peer_states"] == 0
        assert all(count == 0 for count in s2_bufs_at_watch.values())
        kinds = [e[0] for e in spy_rl.events]
        assert kinds.index("peers") < kinds.index("time") < kinds.index("synced") < kinds.index("lost")
        assert ("lost", False) in spy_rl.events and ("lost", True) in spy_rl.events
        await src_rl.close()

    asyncio.run(main())
