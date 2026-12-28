"""Vehicle-independent XL enumeration and launch-scoped release, without child processes."""

from __future__ import annotations

import asyncio
from dataclasses import replace
import json

import pytest

from vehicle_sil_gui import process
from vehicle_sil_gui.direct_xl import DirectXlOwner, DirectXlRow, DirectXlSelection
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.xl_launch import bridge_children_reaped, reserve_xl_bridges, resolve_xl_pair, xl_expectations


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
        reaped = bridge_children_reaped(event, run_id="r1", networks=("A", "B"), batch=batch)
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
        return bridge_children_reaped(candidate, run_id="r1", networks=networks, batch=batch)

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
    batch = DirectXlOwner(instance="server").reserve_bridge([VIRTUAL])
    assert bridge_children_reaped(event, run_id="r1", networks=("A",), batch=batch)


@pytest.mark.parametrize("extra", ["virtual:1", "xl:virtual:01", "physical:2", "xl:physical:000000002"])
def test_unreserved_xl_bridge_cannot_be_ignored_at_release(extra):
    owner = DirectXlOwner(instance="server")
    batch = owner.reserve_bridge([VIRTUAL, PHYSICAL])
    event = result_event()
    report = event["result"]
    report["outside"].append(dict(network="C", participant="vc", target=extra))
    report["participants"].append(dict(report["participants"][2], for_network="C", name="vc", reap_unconfirmed=True))
    assert not bridge_children_reaped(event, run_id="r1", networks=("A", "B"), batch=batch)
    assert owner.reserved_channels() == batch.keys
    valid = result_event()
    valid["result"]["outside"][0]["target"] = "xl:virtual:01"
    assert bridge_children_reaped(valid, run_id="r1", networks=("A", "B"), batch=batch)


def test_xl_admission_covers_all_aliases_and_only_uses_the_original_server_selections():
    owner = DirectXlOwner(instance="server")
    connect = {"B": "xl:physical:01", "E": "packet:eth0", "A": "virtual:001", "D": "none"}
    selected = {"A": VIRTUAL, "B": PHYSICAL}
    current = {"B": (PHYSICAL,), "A": (VIRTUAL,)}
    assert reserve_xl_bridges(owner, {"E": "packet:eth0", "D": "none"}, {}, {}) is None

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
            reserve_xl_bridges(owner, requests, choices, lists)
        assert rejected.value.status == 409 and rejected.value.detail == {"mutated": False}
        assert not owner.reserved_channels()

    networks, batch = reserve_xl_bridges(owner, connect, selected, current)
    assert networks == ("B", "A")
    assert xl_expectations(networks, batch) == {"A": [100, 0, 0, 0], "B": [200, 1, 42, 2]}
    assert owner.reserved_channels() == {VIRTUAL.channel_key, PHYSICAL.channel_key}
    assert owner.settle_bridge(batch, unsent=True)
    networks, successor = reserve_xl_bridges(owner, connect, selected, current)
    assert not owner.settle_bridge(batch, children_reaped=True)
    reaped = bridge_children_reaped(result_event(), run_id="r1", networks=networks, batch=successor)
    assert owner.settle_bridge(successor, children_reaped=reaped)


def test_channel_key_collision_is_atomic_even_across_different_numbers():
    owner = DirectXlOwner(instance="server")
    other = replace(VIRTUAL, number=2, value="virtual:2")
    connect = {"A": "virtual:1", "C": "xl:virtual:2"}
    selected = {"A": VIRTUAL, "C": other}
    current = {"A": (VIRTUAL,), "C": (other,)}
    with pytest.raises(Refused) as refused:
        reserve_xl_bridges(owner, connect, selected, current)
    assert refused.value.code == "channel-in-use" and refused.value.detail == {"mutated": False}
    assert not owner.reserved_channels()
    _, batch = reserve_xl_bridges(owner, {"A": "virtual:1"}, {"A": VIRTUAL}, current)
    assert owner.settle_bridge(batch, unsent=True)
