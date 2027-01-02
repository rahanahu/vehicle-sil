"""Vehicle-independent XL enumeration and launch-scoped release, without child processes."""

from __future__ import annotations

import asyncio
from dataclasses import replace
import json

import pytest
from conftest import scaled
from fake_runtime import FakeLauncher

from vehicle_sil_gui import process
from vehicle_sil_gui.config_service import ConfigService
from vehicle_sil_gui.contracts import ConnectionsRequest
from vehicle_sil_gui.direct_xl import DirectXlOwner, DirectXlRow, DirectXlSelection
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.xl_channels import ListedTarget
from vehicle_sil_gui.xl_launch import (
    XlBridgePlan, bridge_children_reaped, reserve_xl_bridges, resolve_xl_pair, xl_expectations,
)


ROW = DirectXlRow("Diag", origin="peers/diag.yaml", definition_version="approved")
VIRTUAL = DirectXlSelection("virtual:1", "virtual", 1, 100, 0, 0, 0, "list")
PHYSICAL = DirectXlSelection("physical:1", "physical", 1, 200, 1, 42, 2, "list")


@pytest.fixture
def resolved(tmp_path):
    sil, direct, bridge = (tmp_path / folder / "tool.exe" for folder in ("sil", "diagnostic", "bridge"))
    for path in (sil, direct, bridge):
        path.parent.mkdir()
        path.write_bytes(b"stub")
        path.chmod(0o755)
    return dict(row=ROW, sil=sil, features=["vector-xl-direct"],
                pairs=[(sil.with_name("other.exe"), bridge), (sil, direct)], bridge=bridge)


def test_approved_pair_uses_its_bridge_and_pins_the_selected_device(resolved, monkeypatch):
    pair = resolve_xl_pair(**resolved)
    assert pair.direct == resolved["pairs"][1][1]
    calls = []

    async def listing(argv, *, cwd, timeout_s):
        calls.append((argv, cwd, timeout_s))
        can = dict(target="virtual", number=1, hw_type=100, hw_index=0, serial=len(calls) - 1, hw_channel=0)
        return 0, json.dumps(dict(vehicle_sil_targets=1, tool="vehicle_sil_vector_xl_bridge",
                                  targets=[dict(usable=True, value="virtual:1", can=can)])).encode(), b""

    monkeypatch.setattr(process, "run_to_end", listing)
    first, = asyncio.run(pair.list_channels(selection_basis="first", timeout_s=10))
    second, = asyncio.run(pair.list_channels(selection_basis="second", timeout_s=10))
    assert calls == [([str(resolved["bridge"]), "--list-targets", "--json"], pair.bridge.parent, 10)] * 2
    assert first.value == second.value and first.channel_key != second.channel_key
    assert first.expect_xl_arg == "100,0,0,0" and first.selection_basis == "first"
    assert first.definition_version == ROW.definition_version and first.executable_version == pair.executable_version
    assert resolve_xl_pair(**resolved) == pair
    assert resolve_xl_pair(**(resolved | dict(row=DirectXlRow("Diag", "other.yaml", "approved")))) != pair


def test_unresolved_or_ambiguous_pair_is_not_inferred(resolved):
    for override in (dict(features=[]), dict(features="vector-xl-direct"), dict(row=DirectXlRow("Diag")),
                     dict(bridge=None), dict(pairs=resolved["pairs"][:1]), dict(pairs=resolved["pairs"] * 2)):
        with pytest.raises(Refused, match="Vector XL"):
            resolve_xl_pair(**(resolved | override))
    resolved["pairs"][1][1].unlink()
    with pytest.raises(Refused, match="unavailable"):
        resolve_xl_pair(**resolved)


@pytest.mark.parametrize("changed", ["sil", "direct", "bridge"])
def test_executable_replaced_during_listing_requires_reselection(resolved, changed, monkeypatch):
    pair = resolve_xl_pair(**resolved)
    calls = []

    async def listing(argv, **kwargs):
        calls.append(argv)
        path = getattr(pair, changed)
        replacement = path.with_name("new.exe")
        replacement.write_bytes(path.read_bytes())
        replacement.chmod(0o755)
        replacement.replace(path)
        return 0, b'{"vehicle_sil_targets":1,"tool":"vehicle_sil_vector_xl_bridge","targets":[]}', b""

    monkeypatch.setattr(process, "run_to_end", listing)
    for _ in range(2):
        with pytest.raises(Refused, match="changed"):
            asyncio.run(pair.list_channels(selection_basis="list", timeout_s=10))
    assert len(calls) == 1
    assert resolve_xl_pair(**resolved).executable_version != pair.executable_version


def result_event():
    def child(network, name, ended):
        return dict(for_network=network, name=name, enabled=True, manual=False, ended=ended, left_processes=False)

    return dict(event="result", run="r1", launcher_ends=False, result=dict(
        vehicle_sil_run=3, ok=False,
        outside=[dict(network="A", target="virtual:1", participant="va"),
                 dict(network="B", target="physical:1", participant="pb")],
        participants=[child(None, "ecu", "exited"), child("B", "pb", "killed"), child("A", "va", "stopped")],
    ))


def test_one_unconfirmed_child_retains_the_entire_batch_until_its_own_result():
    owner = DirectXlOwner(instance="server")
    batch = owner.reserve_bridge([VIRTUAL, PHYSICAL])
    event = result_event()
    child = event["result"]["participants"][1]
    child["reap_unconfirmed"] = True

    def settle():
        reaped = bridge_children_reaped(event, run_id="r1", plan=XlBridgePlan(("A", "B"), batch))
        return owner.settle_bridge(batch, children_reaped=reaped)

    assert not settle()
    for choice in (VIRTUAL, PHYSICAL):
        with pytest.raises(Refused, match="reserved"):
            owner.reserve_bridge([choice])
    del child["reap_unconfirmed"]
    child["left_processes"] = True  # descendants observed before final cleanup
    assert settle()
    successor = owner.reserve_bridge([VIRTUAL, PHYSICAL])
    assert not settle()
    assert owner.reserved_channels() == successor.keys
    assert owner.settle_bridge(successor, unsent=True)


def test_incomplete_foreign_or_ambiguous_result_cannot_confirm_the_batch():
    batch = DirectXlOwner(instance="server").reserve_bridge([VIRTUAL, PHYSICAL])
    event = result_event()
    report = event["result"]
    a, b = report["outside"]
    ecu, pb, va = report["participants"]

    def confirmed(candidate, networks=("A", "B")):
        return bridge_children_reaped(candidate, run_id="r1", plan=XlBridgePlan(networks, batch))

    assert confirmed(event)
    for candidate in (None, {}, event | dict(run="r2"), event | dict(event="state"),
                      event | dict(result=None), event | dict(launcher_ends=True, result={})):
        assert not confirmed(candidate)
    for networks in ((), ("A",), ("A", "A"), ("B", "A")):
        assert not confirmed(event, networks)
    for links in (None, [a], [a, b, b], [a, b | dict(target="physical:2")], [a, b | dict(participant="va")]):
        assert not confirmed(event | dict(result=report | dict(outside=links)))
    for rows in ([], [ecu, pb], [ecu, pb, va, va], [va, None], [va, pb | dict(for_network=["B"])],
                 [va, pb, ecu | dict(name="va")], [va, pb, ecu | dict(for_network="C")]):
        assert not confirmed(event | dict(result=report | dict(participants=rows)))
    for change in (dict(reap_unconfirmed=None), dict(ended="unknown"), dict(enabled=False), dict(manual=True),
                   dict(name="other"), dict(for_network="C")):
        assert not confirmed(event | dict(result=report | dict(participants=[va, pb | change])))
    assert not confirmed(event | dict(result=report | dict(vehicle_sil_run=4)))


def test_single_xl_bridge_not_started_and_an_unrelated_bridge_unconfirmed():
    event = result_event()
    report = event["result"]
    report["outside"][1]["target"] = "socketcan:can0"
    report["participants"][1]["reap_unconfirmed"] = True
    report["participants"][2]["ended"] = "not_started"
    plan = reserve_xl_bridges(DirectXlOwner(instance="server"), {"A": "virtual:1", "B": "socketcan:can0"},
                              {"A": VIRTUAL}, {("A", "virtual:1"): ListedTarget("can", "xl", (VIRTUAL,)),
                                               ("B", "socketcan:can0"): ListedTarget("can", "socketcan")})
    assert bridge_children_reaped(event, run_id="r1", plan=plan)


def test_xl_release_matches_both_endpoints_of_an_ethernet_bridge():
    event = result_event()
    outside = event["result"]["outside"][1]
    outside.update(target="packet:eth0", virtual_target="tap:host0")
    plan = reserve_xl_bridges(
        DirectXlOwner(instance="server"),
        {"A": "virtual:1", "B": {"physical": "packet:eth0", "virtual": "tap:host0"}},
        {"A": VIRTUAL},
        {("A", "virtual:1"): ListedTarget("can", "xl", (VIRTUAL,)),
         ("B", "packet:eth0"): ListedTarget("ethernet", "packet"),
         ("B", "tap:host0"): ListedTarget("ethernet", "tap")},
    )
    assert plan is not None and bridge_children_reaped(event, run_id="r1", plan=plan)
    outside["virtual_target"] = "tap:another"
    assert not bridge_children_reaped(event, run_id="r1", plan=plan)


@pytest.mark.parametrize("extra", ["virtual:1", "xl:virtual:01", "physical:2", "xl:physical:000000002"])
def test_unreserved_xl_bridge_cannot_be_ignored_at_release(extra):
    owner = DirectXlOwner(instance="server")
    batch = owner.reserve_bridge([VIRTUAL, PHYSICAL])
    event = result_event()
    report = event["result"]
    report["outside"].append(dict(network="C", participant="vc", target=extra))
    report["participants"].append(dict(report["participants"][2], for_network="C", name="vc", reap_unconfirmed=True))
    plan = XlBridgePlan(("A", "B"), batch)
    assert not bridge_children_reaped(event, run_id="r1", plan=plan)
    assert owner.reserved_channels() == batch.keys
    valid = result_event()
    valid["result"]["outside"][0]["target"] = "xl:virtual:01"
    assert bridge_children_reaped(valid, run_id="r1", plan=plan)


def test_xl_admission_covers_all_aliases_and_only_uses_the_original_server_selections():
    owner = DirectXlOwner(instance="server")
    connect = {"B": "xl:physical:01", "E": "packet:eth0", "A": "virtual:001", "D": "none"}
    selected = {"A": VIRTUAL, "B": PHYSICAL}
    current = {"B": (PHYSICAL,), "A": (VIRTUAL,)}

    def routes(requests, lists):
        return {(network, target): ListedTarget("ethernet", "packet") if network == "E"
                else ListedTarget("can", "xl", lists.get(network, ())) for network, target in requests.items()}

    assert reserve_xl_bridges(owner, {"E": "packet:eth0", "D": "none"}, {}, routes(connect, current)) is None

    for requests, choices, lists in (
        (connect, {"A": VIRTUAL}, current),
        (connect | {"B": "none"}, selected, current),
        (connect | {"C": "xl:virtual:01"}, selected | {"C": VIRTUAL}, current | {"C": (VIRTUAL,)}),
        (connect | {"A": "xl:virtual:65"}, selected, current),
        (connect, selected, current | {"A": (replace(VIRTUAL, serial=99),)}),
        (connect, selected, current | {"B": (replace(PHYSICAL, selection_basis="later"),)}),
        (connect, selected, current | {"A": (VIRTUAL, VIRTUAL)}),
        (connect, selected, current | {"A": (VIRTUAL, replace(VIRTUAL, serial=99))}),
    ):
        with pytest.raises(Refused) as rejected:
            reserve_xl_bridges(owner, requests, choices, routes(requests, lists))
        assert rejected.value.status == 409 and rejected.value.detail == {"mutated": False}
        assert not owner.reserved_channels()

    plan = reserve_xl_bridges(owner, connect, selected, routes(connect, current))
    assert plan.networks == ("B", "A")
    assert xl_expectations(plan) == {"A": [100, 0, 0, 0], "B": [200, 1, 42, 2]}
    assert owner.reserved_channels() == {VIRTUAL.channel_key, PHYSICAL.channel_key}
    assert owner.settle_bridge(plan.batch, unsent=True)
    successor = reserve_xl_bridges(owner, connect, selected, routes(connect, current))
    assert not owner.settle_bridge(plan.batch, children_reaped=True)
    event = result_event()
    assert not bridge_children_reaped(event, run_id="r1", plan=successor)
    event["result"]["outside"].append(dict(network="E", target="packet:eth0", participant="eth"))
    event["result"]["participants"].append(dict(name="eth", for_network="E"))
    reaped = bridge_children_reaped(event, run_id="r1", plan=successor)
    assert owner.settle_bridge(successor.batch, children_reaped=reaped)


@pytest.mark.parametrize("target", ["virtual:1", "xl:logger", "physical:1", "xl:virtual:3"])
def test_verified_routes_survive_relisting_for_cleanup_but_do_not_repin_a_new_run(tmp_path, monkeypatch, target):
    config = tmp_path / "sim.yaml"
    config.write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    service = ConfigService(tmp_path, FakeLauncher())
    owner = DirectXlOwner(instance="server")
    connect = {"A": "virtual:1", "B": target}
    can = dict(target="virtual", number=1, hw_type=100, hw_index=0, serial=0, hw_channel=0)
    xl = dict(name="A", kind="can", backend="xl", list=dict(
        vehicle_sil_targets=1, tool="vehicle_sil_vector_xl_bridge",
        targets=[dict(value="virtual:1", usable=True, can=can)]))
    eth = dict(name="B", kind="ethernet", backend="packet", list=dict(targets=[dict(value=target, usable=True)]))
    rows = [xl, eth]

    async def listing(*args, **kwargs):
        return 0, json.dumps(dict(networks=rows)).encode(), b""

    monkeypatch.setattr(process, "run_to_end", listing)

    async def refresh(network):
        await service.connections(ConnectionsRequest(file=config.name, network=network), config.name)

    def verified():
        return service.validate_connect_targets(config.name, connect, ["A", "B"])

    async def run():
        try:
            await refresh("A")
            await refresh("B")
            routes = verified()
            original, = routes["A", "virtual:1"].channels
            selected = {"A": original}
            plan = reserve_xl_bridges(owner, connect, selected, routes)
            assert xl_expectations(plan) == {"A": [100, 0, 0, 0]}
            can["serial"] = 23
            await refresh("A")
            routes.clear()
            event = result_event()
            event["result"]["outside"][1]["target"] = "other"
            assert not bridge_children_reaped(event, run_id="r1", plan=plan)
            event["result"]["outside"][1]["target"] = target
            assert bridge_children_reaped(event, run_id="r1", plan=plan)
            assert owner.settle_bridge(plan.batch, children_reaped=True)
            with pytest.raises(Refused) as stale:
                reserve_xl_bridges(owner, connect, selected, verified())
            assert stale.value.status == 409 and stale.value.detail == {"mutated": False}
            assert not owner.reserved_channels() and original.serial == 0
            replacement, = verified()["A", "virtual:1"].channels
            successor = reserve_xl_bridges(owner, connect, {"A": replacement}, verified())
            assert xl_expectations(successor) == {"A": [100, 0, 23, 0]}
            assert owner.settle_bridge(successor.batch, unsent=True)

            for invalid in ([eth, dict(eth, backend="tap")], [dict(eth, kind=None)],
                            [eth, dict(eth, kind="can", backend="socketcan", list=dict(targets=[]))],
                            [dict(eth, kind="can", backend="socketcan")],
                            [dict(eth, kind="can", backend="xl")]):
                rows[:] = invalid
                await refresh("B")
                with pytest.raises(Refused) as ambiguous:
                    verified()
                assert ambiguous.value.status == 409 and ambiguous.value.detail == {"mutated": False}
            config.write_text("# changed\n", encoding="utf-8")
            with pytest.raises(Refused) as changed:
                verified()
            assert (changed.value.status, changed.value.code) == (400, "target-not-listed")
        finally:
            await service.cleanup()

    asyncio.run(run())


def xl_network(network, serial):
    can = dict(target="virtual", number=1, hw_type=100, hw_index=0, serial=serial, hw_channel=0)
    return dict(name=network, kind="can", backend="xl", list=dict(
        vehicle_sil_targets=1, tool="vehicle_sil_vector_xl_bridge",
        targets=[dict(value="virtual:1", usable=True, can=can)]))


@pytest.mark.parametrize("outcome", ["success", "cancel", "failure", "third"])
def test_only_the_latest_list_can_authorize_the_next_xl_reservation(tmp_path, monkeypatch, outcome):
    config = tmp_path / "sim.yaml"
    config.write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    service = ConfigService(tmp_path, FakeLauncher())
    owner = DirectXlOwner(instance="server")
    connect = {"A": "virtual:1"}
    started = asyncio.Queue()

    async def listing(argv, **kwargs):
        network = argv[argv.index("--network") + 1]
        reply = asyncio.get_running_loop().create_future()
        started.put_nowait((network, reply))
        serial = await reply
        if serial is None:
            return 1, b"invalid", b""
        return 0, json.dumps(dict(networks=[xl_network(network, serial)])).encode(), b""

    monkeypatch.setattr(process, "run_to_end", listing)

    async def enqueue(network):
        entered = asyncio.Event()

        async def refresh():
            entered.set()
            return await service.connections(ConnectionsRequest(file=config.name, network=network), config.name)

        task = asyncio.create_task(refresh())
        await entered.wait()
        return task

    async def answer(network, serial):
        actual, reply = await started.get()
        assert actual == network
        reply.set_result(serial)

    def routes():
        return service.validate_connect_targets(config.name, connect, ["A"])

    async def run():
        try:
            initial = await enqueue("A")
            await answer("A", 0)
            await initial
            original, = routes()["A", "virtual:1"].channels

            def unavailable():
                with pytest.raises(Refused) as refused:
                    reserve_xl_bridges(owner, connect, {"A": original}, routes())
                assert (refused.value.status, refused.value.code) == (400, "target-not-listed")
                assert not owner.reserved_channels()

            first = await enqueue("A")
            unavailable()
            other = await enqueue("C")
            latest = await enqueue("A")
            if outcome == "third":
                middle, latest = latest, await enqueue("A")
            if outcome == "cancel":
                latest.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await latest
            await answer("A", 0)
            await first
            unavailable()  # C blocks the queue. A's first result must not become usable again.
            await answer("C", 7)
            await other
            if outcome == "third":
                await answer("A", 12)
                await middle
                unavailable()
            if outcome == "failure":
                await answer("A", None)
                with pytest.raises(Refused) as failed:
                    await latest
                assert failed.value.status == 502
            if outcome in ("cancel", "failure"):
                unavailable()
                latest = await enqueue("A")
            await answer("A", 23)
            await latest
            with pytest.raises(Refused) as stale:
                reserve_xl_bridges(owner, connect, {"A": original}, routes())
            assert stale.value.status == 409 and not owner.reserved_channels()
            current, = routes()["A", "virtual:1"].channels
            plan = reserve_xl_bridges(owner, connect, {"A": current}, routes())
            assert xl_expectations(plan) == {"A": [100, 0, 23, 0]}
            assert owner.settle_bridge(plan.batch, unsent=True)
            kept = service.validate_connect_targets(config.name, {"C": "virtual:1", "absent": "xl:logger"}, ["C"])
            assert set(kept) == {("C", "virtual:1")}
            assert kept["C", "virtual:1"].channels[0].serial == 7
        finally:
            await service.cleanup()

    asyncio.run(asyncio.wait_for(run(), timeout=scaled(10)))


@pytest.mark.parametrize("in_flight", [False, True])
def test_missing_file_invalidates_only_its_requested_list_even_after_restore(tmp_path, monkeypatch, in_flight):
    config = tmp_path / "sim.yaml"
    config.write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    service = ConfigService(tmp_path, FakeLauncher())
    owner = DirectXlOwner(instance="server")
    request = ConnectionsRequest(file=config.name, network="A")
    connect = {"A": "virtual:1"}
    started, resume = asyncio.Event(), asyncio.Event()
    serial = 0

    async def listing(argv, **kwargs):
        network = argv[argv.index("--network") + 1]
        if network == "A":
            started.set()
            await resume.wait()
        return 0, json.dumps(dict(networks=[xl_network(network, serial)])).encode(), b""

    monkeypatch.setattr(process, "run_to_end", listing)

    def routes():
        return service.validate_connect_targets(config.name, connect, ["A"])

    async def run():
        nonlocal serial
        try:
            await service.connections(ConnectionsRequest(file=config.name, network="C"), config.name)
            resume.set()
            other = tmp_path / "other.yaml"
            other.write_bytes(config.read_bytes())
            await service.connections(ConnectionsRequest(file=other.name, network="A"), other.name)
            await service.connections(request, config.name)
            original, = routes()["A", "virtual:1"].channels
            with pytest.raises(Refused) as invalid:
                await service.connections(request, [])
            assert (invalid.value.status, invalid.value.code) == (400, "invalid-path")
            assert routes()["A", "virtual:1"].channels == (original,)

            if in_flight:
                started.clear()
                resume.clear()
                earlier = asyncio.create_task(service.connections(request, config.name))
                await started.wait()
            saved = config.rename(tmp_path / "held.yaml")
            try:
                with pytest.raises(Refused) as missing:
                    await service.connections(request, config.name)
                assert (missing.value.status, missing.value.code) == (404, "file-not-found")
            finally:
                saved.rename(config)
                resume.set()
            if in_flight:
                await earlier
            with pytest.raises(Refused) as stale:
                reserve_xl_bridges(owner, connect, {"A": original}, routes())
            assert (stale.value.status, stale.value.code) == (400, "target-not-listed")
            assert not owner.reserved_channels()
            assert service.validate_connect_targets(config.name, {"C": "virtual:1"}, ["C"])
            assert service.validate_connect_targets(other.name, connect, ["A"])

            serial = 23
            await service.connections(request, config.name)
            current, = routes()["A", "virtual:1"].channels
            plan = reserve_xl_bridges(owner, connect, {"A": current}, routes())
            assert xl_expectations(plan) == {"A": [100, 0, 23, 0]}
            assert owner.settle_bridge(plan.batch, unsent=True)
        finally:
            await service.cleanup()

    asyncio.run(asyncio.wait_for(run(), timeout=scaled(10)))


def test_socketcan_interface_needs_a_prefix_only_for_an_actual_xl_selector():
    owner = DirectXlOwner(instance="server")
    for name in ("socketcan:virtual:1", "socketcan:xl:logger", "virtual:0", "can0"):
        routes = {("A", name): ListedTarget("can", "socketcan")}
        assert reserve_xl_bridges(owner, {"A": name}, {}, routes) is None
    for routes in ({}, {("A", "virtual:1"): ListedTarget("can", "socketcan")},
                   {("A", "virtual:1"): ListedTarget("can", "xl", (VIRTUAL,))}):
        with pytest.raises(Refused) as rejected:
            reserve_xl_bridges(owner, {"A": "virtual:1"}, {}, routes)
        assert rejected.value.status == 409 and rejected.value.detail == {"mutated": False}
    assert not owner.reserved_channels()


def test_channel_key_collision_is_atomic_even_across_different_numbers():
    owner = DirectXlOwner(instance="server")
    other = replace(VIRTUAL, number=2, value="virtual:2")
    connect = {"A": "virtual:1", "C": "xl:virtual:2"}
    selected = {"A": VIRTUAL, "C": other}
    current = {"A": (VIRTUAL,), "C": (other,)}
    routes = {(n, t): ListedTarget("can", "xl", current[n]) for n, t in connect.items()}
    with pytest.raises(Refused) as refused:
        reserve_xl_bridges(owner, connect, selected, routes)
    assert refused.value.code == "channel-in-use" and refused.value.detail == {"mutated": False}
    assert not owner.reserved_channels()
    plan = reserve_xl_bridges(owner, {"A": "virtual:1"}, {"A": VIRTUAL}, routes)
    assert owner.settle_bridge(plan.batch, unsent=True)
