"""Connecting a network outside the simulation: the list of one network (POST api/connections), the intent's connect
and time_policy, and the guard that passes on only a target that the last list gave as usable (target-not-listed).
connect.yaml's ETH_EXT is recorded with the Ethernet bridge on the fake pcap library (record_launcher.py)."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

import pytest
from conftest import CONFIGS, REPLAY, Client, is_ended, is_synced, run_stub_gui

POSIX = sys.platform != "win32"
FILE = "connect.yaml"
LIST = {"file": FILE, "network": "ETH_EXT"}


async def listed(c: Client, body: dict = LIST) -> dict:
    status, reply = await c.post("api/connections", body)
    assert status == 200, reply
    return reply


def refused(status: int, reply: dict, code: str) -> dict:
    assert (status, reply["error"]["code"]) == (400, code), reply
    return reply["error"]


def test_the_list_of_one_network_and_a_run_connected_to_a_target_of_it(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        reply = await listed(c)
        assert (reply["file"], reply["network"], reply["exit_code"]) == (FILE, "ETH_EXT", 0)
        networks = reply["connections"]["networks"]
        assert {n["name"] for n in networks} == {"ETH_EXT"} and {n["backend"] for n in networks} == {"packet", "tap"}
        values = {t["value"]: t["usable"] for n in networks for t in n["list"]["targets"]}
        assert values["fake0"] is True and values["tap:lo"] is False
        # The check relays the launcher's pause and step restriction.
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"}})
        assert status == 200 and reply["check"]["time_lock"] == {"locked": True, "because": ["ETH_EXT"]}, reply
        assert reply["check"]["networks"][1]["outside"]["target"] == "fake0"
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"},
                                                   "time_policy": "free"})
        assert status == 200 and reply["check"]["time_lock"] == {"locked": False, "because": ["ETH_EXT"]}, reply
        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", {"file": FILE, "connect": {"ETH_EXT": "fake0"}, "stop_at_ms": 1000})
        assert status == 200, reply
        got = await sock.until(is_ended)
        assert got[-1]["session"]["result"]["result"] == "passed"
        assert got[-1]["session"]["result"]["timing"]["speed"] == 1
        outside = [m["event"] for m in got if m["type"] == "event" and m["event"]["event"] == "outside"]
        assert outside and outside[0]["network"] == "ETH_EXT"  # the launcher's event, passed on as it is
    run_stub_gui(main, tmp_path)


def test_ethernet_nic_selections_are_checked_and_restored_from_session_intent(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        physical = {"physical": "fake0"}
        virtual = {"virtual": "tap:fake-tap"}
        dual = physical | virtual

        async def check(selection: dict | str) -> tuple[int, dict]:
            return await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": selection}})

        status, reply = await check({})
        assert status == 200, reply
        assert reply["check"]["networks"][1]["outside"] is None
        refused(*await check(dual), "target-not-listed")
        for bad in ({"other": "fake0"}, {"physical": None}, {"virtual": "none"}, {"virtual": []}):
            refused(*await check(bad), "invalid-field")

        await listed(c)
        for bad in ({"virtual": "fake0"}, {"physical": "tap:fake-tap"}, physical | {"virtual": "tap:lo"}):
            refused(*await check(bad), "target-not-listed")
        for selection in (physical, virtual, dual, "tap:fake-tap"):
            status, reply = await check(selection)
            assert status == 200, reply
            assert reply["check"]["time_lock"] == {"locked": True, "because": ["ETH_EXT"]}
            outside = reply["check"]["networks"][1]["outside"]
            if isinstance(selection, str):
                assert outside["target"] == selection and "virtual_target" not in outside
            else:
                assert outside["target"] == selection.get("physical", "none")
                assert outside.get("virtual_target") == selection.get("virtual")

        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", {"file": FILE, "connect": {"ETH_EXT": dual}, "stop_at_ms": 1000})
        assert status == 200, reply
        messages = await sock.until(is_ended)
        session = messages[-1]["session"]
        assert session["intent"]["connect"] == {"ETH_EXT": dual}
        state_rows = [row for m in messages if m["type"] == "event" and m["event"]["event"] == "state"
                      for row in m["event"].get("outside", [])]
        assert any(row["target"] == "fake0" and row.get("virtual_target") == "tap:fake-tap" for row in state_rows)
        status, reply = await c.post("api/check", {"file": session["file"], **session["intent"]})
        assert status == 200 and reply["check"]["result"] == "passed", reply

    run_stub_gui(main, tmp_path)


@pytest.mark.parametrize("policy", ["realtime", "free"])
@pytest.mark.parametrize("selection", ["fake0", {"virtual": "tap:fake-tap"}])
def test_connected_run_accepts_a_requested_speed_and_runtime_changes(tmp_path: Path, policy: str, selection: str | dict) -> None:
    async def main(c: Client) -> None:
        await listed(c)
        request = {"file": FILE, "connect": {"ETH_EXT": selection}, "time_policy": policy, "speed": 2}
        status, reply = await c.post("api/check", request)
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert any(f["code"] == "outside-not-real-time" for f in reply["check"]["findings"])
        status, reply = await c.post("api/check", {**request, "start_paused": True})
        assert status == 200, reply
        assert reply["check"]["result"] == ("failed" if policy == "realtime" else "passed")
        assert any(f["code"] == "outside-real-time" for f in reply["check"]["findings"]) == (policy == "realtime")

        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", request)
        assert status == 200, reply
        target = {"instance": reply["instance"], "run_id": reply["run_id"]}

        async def state_at(speed, *, paused=False):
            batch = await sock.until(
                lambda m: m["type"] == "event" and m["event"]["event"] == "state"
                and m["event"]["phase"] == "running" and m["event"]["speed"] == speed
                and m["event"]["paused"] is paused
            )
            return batch[-1]["event"]

        state = await state_at(2)
        assert state["allowed"]["speed"]["min"] == 1e-6
        assert state["allowed"]["speed"]["max"] == 1e6
        assert state["allowed"]["speed"]["caution"]["code"] == "outside-not-real-time"
        assert state["allowed"]["pause"]["ok"] == (policy == "free")
        assert state["allowed"]["run_until"]["ok"] == (policy == "free")
        if policy == "realtime":
            assert state["allowed"]["step"]["reason"] == "outside-real-time"
        else:
            for command in ("pause", "run_until"):
                caution = state["allowed"][command]["caution"]
                assert caution["code"] == "outside-not-real-time"
                assert f"{command} is taken" in caution["message"]
            assert state["allowed"]["step"]["reason"] == "not-paused"
            assert state["allowed"]["step"]["caution"] is None

        for speed in (10, "max", 0.5, 2, 1):
            status, result = await c.post("api/time", {**target, "command": "speed", "value": speed, "wait": True})
            assert status == 200 and result["decision"]["accepted"], result
            await state_at(speed)

        if policy == "free":
            status, result = await c.post("api/time", {**target, "command": "pause", "wait": True})
            assert status == 200 and result["decision"]["accepted"], result
            paused = await state_at(1, paused=True)
            step = paused["allowed"]["step"]
            assert step["ok"] and step["caution"]["code"] == "outside-not-real-time"
            assert "step is taken" in step["caution"]["message"]

        status, reply = await c.post("api/stop-session", target)
        assert status == 200, reply
        await sock.until(is_ended)

    run_stub_gui(main, tmp_path)


def test_connected_slow_scenario_refuses_pause_step_and_run_until(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        await listed(c)
        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", {
            "file": FILE, "connect": {"ETH_EXT": "fake0"},
            "scenario": "scenarios/throttle.yaml", "speed": 0.01,
        })
        assert status == 200, reply
        target = {"instance": reply["instance"], "run_id": reply["run_id"]}
        batch = await sock.until(
            lambda m: m["type"] == "event" and m["event"]["event"] == "scenario_step"
            and m["event"]["index"] == 2 and m["event"]["status"] == "running"
        )
        running = next(m["event"] for m in batch if m["type"] == "event"
                       and m["event"]["event"] == "state" and m["event"]["phase"] == "running")
        for command in ({"command": "pause"}, {"command": "step", "ms": 10},
                        {"command": "run_until", "at_ms": 100}):
            allowed = running["allowed"][command["command"]]
            assert not allowed["ok"] and allowed["reason"] == "outside-real-time"
            status, result = await c.post("api/time", {**target, **command, "wait": True})
            assert status == 200, result
            decision = result["decision"]
            assert not decision["accepted"] and decision["reason"] == "outside-real-time", decision
            assert decision["message"] == allowed["message"]

        status, reply = await c.post("api/stop-session", target)
        assert status == 200, reply
        await sock.until(is_ended)

    run_stub_gui(main, tmp_path)


def test_the_same_npcap_target_cannot_fill_both_nic_roles(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        await listed(c)
        body = {"file": FILE, "connect": {"ETH_EXT": {"physical": "fake0", "virtual": "fake1"}}}
        status, reply = await c.post("api/check", body)
        assert status == 200 and reply["check"]["result"] == "passed", reply

        body["connect"]["ETH_EXT"]["virtual"] = "fake0"
        for endpoint in ("api/check", "api/run"):
            error = refused(*await c.post(endpoint, body), "invalid-field")
            assert error["detail"] == {"network": "ETH_EXT", "target": "fake0", "side": "virtual"}

    run_stub_gui(main, tmp_path, env={"REPLAY_ETHERNET_BACKEND": "npcap"})


@pytest.mark.skipif(not POSIX, reason="the stand-in launcher is a script")
def test_connect_and_time_policy_go_to_the_launcher_in_the_request_file(tmp_path: Path) -> None:
    seen = tmp_path / "seen"
    seen.mkdir()
    launcher = tmp_path / "vehicle_sil_launch"
    launcher.write_text(f"#!{sys.executable}\nimport json, os, runpy, sys\n"
                        f"a = sys.argv[1:]\nif '--request' in a:\n    p = a[a.index('--request') + 1]\n"
                        f"    json.dump({{'argv': a, 'text': open(p).read()}}, "
                        f"open('{seen}/' + str(len(os.listdir('{seen}'))) + '.json', 'w'))\n"
                        f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n")
    launcher.chmod(0o755)

    async def main(c: Client) -> None:
        await listed(c)
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"},
                                                   "time_policy": "free"})
        assert status == 200, reply
        last = json.loads(sorted(seen.iterdir(), key=lambda f: int(f.stem))[-1].read_text())
        assert not {"--connect", "--time-policy"} & set(last["argv"])  # the intent is not among the arguments
        assert json.loads(last["text"]) == {"vehicle_sil_run_request": 1, "connect": {"ETH_EXT": "fake0"},
                                            "time_policy": "free"}
    run_stub_gui(main, tmp_path, launcher=launcher)


def stand_in(tmp_path: Path, broken: Path | None = None) -> Path:
    """A launcher that plays the recordings with every target of ETH_EXT (but none) as the recorded one, fake0: the
    guard decides before that, and the tests here are about the guard, not about what the launcher says of a target.
    With broken: while that file is there, connections writes no list."""
    launcher = tmp_path / "vehicle_sil_launch.py"
    launcher.write_text(
        "import json, os, runpy, sys\n"
        "a = sys.argv[1:]\n"
        f"if a[:1] == ['connections'] and {str(broken)!r} != 'None' and os.path.exists({str(broken)!r}):\n"
        "    print('not json'); sys.exit(1)\n"
        "if '--request' in a:\n"
        "    p = a[a.index('--request') + 1]\n"
        "    r = json.load(open(p, encoding='utf-8'))\n"
        "    if r.get('connect', {}).get('ETH_EXT', 'none') != 'none':\n"
        "        r['connect']['ETH_EXT'] = 'fake0'\n"
        "        json.dump(r, open(p, 'w', encoding='utf-8'))\n"
        f"sys.argv[0] = {str(REPLAY)!r}\n"
        f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n")
    return launcher


def test_a_target_that_the_last_list_did_not_give_as_usable_is_refused(tmp_path: Path) -> None:
    """The browser's value reaches a bridge's device only through the guard: listed for that file and that network,
    from the file as it is now, usable, and written exactly so. none needs no list."""
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    shutil.copy(root / FILE, root / "other.yaml")  # another file with the same networks

    def expect_detail(error: dict, path: str, target: str) -> None:
        detail = dict(error["detail"])
        if path == "api/check":
            check = detail.pop("check")
            assert check["file"] == FILE and check["networks"][1]["kind"] == "ethernet"
        assert detail == {"network": "ETH_EXT", "target": target}

    async def main(c: Client) -> None:
        for path in ("api/check", "api/run"):  # before any list
            error = refused(*await c.post(path, {"file": FILE, "connect": {"ETH_EXT": "fake0"}}), "target-not-listed")
            expect_detail(error, path, "fake0")
            assert "there is no list of where 'ETH_EXT' of connect.yaml can be connected" in error["message"]
            assert 'POST api/connections {"file": "connect.yaml", "network": "ETH_EXT"}' in error["message"]
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "none"}})
        assert status == 200 and reply["check"]["result"] == "passed", reply  # none: SIL Kit only, no list needed
        await listed(c)
        for target in ("enp3s0", "tap:lo", "FAKE0", "fake0 ", "packet:fake0", ""):  # not listed, not usable, not so
            for path in ("api/check", "api/run"):
                error = refused(*await c.post(path, {"file": FILE, "connect": {"ETH_EXT": target}}),
                                "target-not-listed")
                expect_detail(error, path, target)
                assert (f"the last list of 'ETH_EXT' of connect.yaml does not have {target!r} as usable (the usable "
                        'ones: "fake0", "fake1", "fake-echo", "fake-wifi", "fake-down" and 11 more)') \
                    in error["message"], error
        # Another network, another file: their own lists
        refused(*await c.post("api/check", {"file": FILE, "connect": {"J1939_CAN": "fake0"}}), "target-not-listed")
        refused(*await c.post("api/check", {"file": "other.yaml", "connect": {"ETH_EXT": "fake0"}}),
                "target-not-listed")
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"}})
        assert status == 200, reply
        # The file has changed since the list: listed again before it is passed on
        touch(root / FILE)
        error = refused(*await c.post("api/run", {"file": FILE, "connect": {"ETH_EXT": "fake0"}, "stop_at_ms": 1000}),
                        "target-not-listed")
        assert "connect.yaml has changed since 'ETH_EXT' was listed" in error["message"]
        await listed(c)
        status, reply = await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"}})
        assert status == 200, reply
        status, body = await c.get("api/session")
        assert body["session"] is None  # nothing was started by any of the refused ones
    run_stub_gui(main, tmp_path, root=root, launcher=stand_in(tmp_path))


def touch(path: Path) -> None:
    """A newer modification time: the file's stamp changes, its text does not (the recordings still match)."""
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))


def test_a_run_compares_its_targets_right_before_the_launcher_starts(tmp_path: Path) -> None:
    """While a run is preparing before the launcher starts, if the file changes or the network is listed again
    and fails, the run is refused and nothing starts."""
    from aiohttp.test_utils import TestServer
    import aiohttp
    from conftest import Gui
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    broken = tmp_path / "broken"
    run = {"file": FILE, "connect": {"ETH_EXT": "fake0"}}

    async def main() -> None:
        launcher_path = stand_in(tmp_path, broken)
        launcher = Launcher(launcher_path)
        await launcher.probe()
        server = GuiServer(Options(root=root, launcher=launcher, port=0, token="test-token"))
        test_server = TestServer(server.app(), host="127.0.0.1")
        await test_server.start_server()
        assert test_server.port is not None
        server.hosts = {f"127.0.0.1:{test_server.port}"}
        server.origins = {f"http://127.0.0.1:{test_server.port}"}
        gui = Gui(proc=None, port=test_server.port, token="test-token",
                  url=f"http://127.0.0.1:{test_server.port}/#token=test-token", stderr=tmp_path / ".err")
        orig_launch = server.runs._launch_run
        entered = asyncio.Event()
        release = asyncio.Event()

        async def slow_launch(*args, **kwargs):
            entered.set()
            await release.wait()
            return await orig_launch(*args, **kwargs)

        server.runs._launch_run = slow_launch  # type: ignore[method-assign]
        try:
            async with aiohttp.ClientSession() as http:
                c = Client(gui, http)
                await listed(c)
                starting = asyncio.ensure_future(c.post("api/run", run))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5.0)
                    touch(root / FILE)
                finally:
                    release.set()
                refused(*await asyncio.wait_for(starting, timeout=5.0), "target-not-listed")

                await listed(c)
                broken.touch()
                entered.clear()
                release.clear()
                starting = asyncio.ensure_future(c.post("api/run", run))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5.0)
                    status, reply = await c.post("api/connections", LIST)
                    assert (status, reply["error"]["code"]) == (502, "launcher-output"), reply
                finally:
                    release.set()
                error = refused(*await asyncio.wait_for(starting, timeout=5.0), "target-not-listed")
                assert "there is no list of where 'ETH_EXT'" in error["message"]
                status, body = await c.get("api/session")
                assert body["session"] is None
        finally:
            release.set()
            await server.shutdown()
            await test_server.close()

    asyncio.run(main())


def test_a_network_that_the_file_lacks_is_left_to_the_launcher(tmp_path: Path) -> None:
    """A request file of a test bench may connect networks that this configuration does not have: the launcher
    leaves them out with a note, as for run --request, and connects nothing for them."""
    async def main(c: Client) -> None:
        req = {"file": FILE, "connect": {"CAN1": "physical:1"}, "stop_at_ms": 1000}
        status, reply = await c.post("api/check", req)
        assert status == 200 and reply["check"]["result"] == "passed", reply
        assert "connect-network-unused" in {f["code"] for f in reply["check"]["findings"]}
        sock = await c.ws()
        await sock.until(is_synced)
        status, reply = await c.post("api/run", req)
        assert status == 200, reply
        got = await sock.until(is_ended)
        assert got[-1]["session"]["result"]["result"] == "passed"
    run_stub_gui(main, tmp_path)


def test_a_run_whose_file_changes_during_its_check_connects_nothing(tmp_path: Path) -> None:
    """A network that the file lacks is left to the launcher, but only for the file as it was read: if the file
    changes before the launcher starts, it may have that network now, so the run is refused."""
    from aiohttp.test_utils import TestServer
    import aiohttp
    from conftest import Gui
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)

    async def main() -> None:
        launcher = Launcher(stand_in(tmp_path))
        await launcher.probe()
        server = GuiServer(Options(root=root, launcher=launcher, port=0, token="test-token"))
        test_server = TestServer(server.app(), host="127.0.0.1")
        await test_server.start_server()
        assert test_server.port is not None
        server.hosts = {f"127.0.0.1:{test_server.port}"}
        server.origins = {f"http://127.0.0.1:{test_server.port}"}
        gui = Gui(proc=None, port=test_server.port, token="test-token",
                  url=f"http://127.0.0.1:{test_server.port}/#token=test-token", stderr=tmp_path / ".err")
        orig_launch = server.runs._launch_run
        entered = asyncio.Event()
        release = asyncio.Event()

        async def slow_launch(*args, **kwargs):
            entered.set()
            await release.wait()
            return await orig_launch(*args, **kwargs)

        server.runs._launch_run = slow_launch  # type: ignore[method-assign]
        try:
            async with aiohttp.ClientSession() as http:
                c = Client(gui, http)
                starting = asyncio.ensure_future(c.post("api/run", {"file": FILE, "connect": {"CAN1": "physical:1"}}))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5.0)
                    touch(root / FILE)
                finally:
                    release.set()
                error = refused(*await asyncio.wait_for(starting, timeout=5.0), "target-not-listed")
                assert "connect.yaml has changed since this run was checked" in error["message"]
                assert error["detail"] == {"network": "CAN1", "target": "physical:1"}
                status, body = await c.get("api/session")
                assert body["session"] is None
        finally:
            release.set()
            await server.shutdown()
            await test_server.close()

    asyncio.run(main())


def test_the_list_is_of_a_network_of_the_file(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        error = refused(*await c.post("api/connections", {"file": FILE, "network": "NOPE"}), "unknown-network")
        assert error["detail"]["network"] == "NOPE" and error["detail"]["findings"][0]["code"] == "usage"
        assert error["message"] == ("connect.yaml has no network 'NOPE' to list (the launcher says: --network names "
                                    "the network 'NOPE', which the file does not have: the networks are J1939_CAN, "
                                    "ETH_EXT): give the name of a can or ethernet network of the file, as "
                                    "networks[].name of its check")
        for body in ({"file": FILE}, {"file": FILE, "network": ""}, {"file": FILE, "network": ["ETH_EXT"]},
                     {"file": FILE, "network": None}, {**LIST, "connect": {"ETH_EXT": "fake0"}}):
            refused(*await c.post("api/connections", body), "invalid-field")
        status, reply = await c.post("api/connections", {"file": "../connect.yaml", "network": "ETH_EXT"})
        assert (status, reply["error"]["code"]) == (400, "outside-root"), reply
        # A file with variants: listed without a check first (its networks are the same in every variant)
        reply = await listed(c, {"file": "variants.yaml", "network": "J1939_CAN"})
        assert reply["exit_code"] == 0 and reply["connections"]["networks"][0]["name"] == "J1939_CAN"
    run_stub_gui(main, tmp_path)


def test_non_list_networks_yaml_fails_closed_on_connect(tmp_path: Path) -> None:
    """When networks cannot be read from C++ metadata, non-'none' connect targets fail closed unless listed."""
    from vehicle_sil_gui.runtime import parse_file_only_check, parse_prepare_event

    failed = parse_file_only_check({
        "result": "failed",
        "participants": [{"name": "Engine"}],
        "networks": [],
        "file_sha256": "a" * 64,
        "hot_eligibility": {"eligible": True, "reason": None, "message": None},
    })
    assert failed.participants == ["Engine"] and failed.networks is None and failed.file_sha256 == "a" * 64

    for bad_result in ("usage", "unreadable"):
        bad = parse_file_only_check({
            "result": bad_result,
            "participants": [{"name": "Engine"}],
            "networks": [{"name": "CAN1"}],
            "file_sha256": None,
            "hot_eligibility": {"eligible": False, "reason": bad_result, "message": "bad"},
        })
        assert bad.participants is None and bad.networks is None

    prep_failed = parse_prepare_event({
        "event": "prepare",
        "accepted": True,
        "status": {"eligibility": {"eligible": True, "reason": None, "message": None}},
        "metadata": {"participants": ["Engine"], "networks": [], "variants": [], "file_sha256": "b" * 64},
        "findings": [{"severity": "error", "code": "networks", "message": "networks must be a list"}],
    })
    assert prep_failed is not None
    assert prep_failed.participants == ["Engine"] and prep_failed.networks is None

    root = tmp_path / "root"
    root.mkdir()
    (root / "weird.yaml").write_text("vehicle_sil_simulation: 3\nnetworks: not-a-list\nparticipants: []\n",
                                      encoding="utf-8")
    async def refuse(c: Client) -> None:
        error = refused(*await c.post("api/run", {"file": "weird.yaml", "connect": {"CAN1": "fake0"}}),
                        "target-not-listed")
        assert error["detail"] == {"network": "CAN1", "target": "fake0"}
    run_stub_gui(refuse, tmp_path, root=root)


def test_file_only_metadata_fail_closed_and_sha256_toctou(tmp_path: Path) -> None:
    """With check-file-only enabled, non-passed checks fail closed and same-stamp content edits fail file_sha256 TOCTOU."""
    from aiohttp.test_utils import TestServer
    import aiohttp
    import hashlib
    from conftest import Gui
    from vehicle_sil_gui import __version__
    from vehicle_sil_gui.launcher import Launcher, REQUIRED_FEATURES
    from vehicle_sil_gui.server import GuiServer, Options

    root = tmp_path / "root"
    root.mkdir()
    cfg = root / "sim.yaml"
    original_text = "vehicle_sil_simulation: 3\nnetworks:\n  - name: ETH_EXT\n    kind: ethernet\nparticipants: []\n"
    cfg.write_text(original_text, encoding="utf-8")
    weird = root / "weird.yaml"
    weird.write_text("vehicle_sil_simulation: 3\nnetworks: not-a-list\nparticipants: []\n", encoding="utf-8")

    launcher_script = tmp_path / "file_only_launcher.py"
    launcher_script.write_text(
        "import hashlib, json, sys\n"
        "a = sys.argv[1:]\n"
        "if a == ['version', '--json']:\n"
        "    print(json.dumps({'vehicle_sil_launch': 1, 'vehicle_sil': " + json.dumps(__version__) + ", "
        "'events': 4, 'features': " + json.dumps([*REQUIRED_FEATURES, 'timeline', 'run-stop-at', 'check-file-only']) + "}))\n"
        "    sys.exit(0)\n"
        "if a[:3] == ['check', '--file-only', '--json']:\n"
        "    path = a[-1]\n"
        "    raw = open(path, 'rb').read()\n"
        "    sha = hashlib.sha256(raw).hexdigest()\n"
        "    if path.endswith('weird.yaml'):\n"
        "        print(json.dumps({'vehicle_sil_check': 2, 'result': 'failed', 'participants': [{'name': 'Engine'}], "
        "'networks': [], 'file_sha256': sha, 'hot_eligibility': {'eligible': True, 'reason': None, 'message': None}}))\n"
        "        sys.exit(1)\n"
        "    print(json.dumps({'vehicle_sil_check': 2, 'result': 'passed', 'participants': [{'name': 'Engine'}], "
        "'networks': [{'name': 'ETH_EXT'}], 'file_sha256': sha, 'hot_eligibility': {'eligible': False, 'reason': 'fixed-registry', 'message': 'fixed'}}))\n"
        "    sys.exit(0)\n"
        "if a[:1] == ['connections']:\n"
        "    print(json.dumps({'vehicle_sil_connections': 1, 'result': 'listed', 'networks': [{'name': 'ETH_EXT', "
        "'list': {'targets': [{'value': 'fake0', 'usable': True}]}}]}))\n"
        "    sys.exit(0)\n",
        encoding="utf-8",
    )

    async def main() -> None:
        launcher = Launcher(launcher_script)
        await launcher.probe()
        assert launcher.usable, launcher.problems
        server = GuiServer(Options(root=root, launcher=launcher, port=0, token="test-token"))
        test_server = TestServer(server.app(), host="127.0.0.1")
        await test_server.start_server()
        assert test_server.port is not None
        server.hosts = {f"127.0.0.1:{test_server.port}"}
        server.origins = {f"http://127.0.0.1:{test_server.port}"}
        gui = Gui(proc=None, port=test_server.port, token="test-token",
                  url=f"http://127.0.0.1:{test_server.port}/#token=test-token", stderr=tmp_path / ".err")
        orig_launch = server.runs._launch_run
        entered = asyncio.Event()
        release = asyncio.Event()

        async def slow_launch(*args, **kwargs):
            entered.set()
            await release.wait()
            return await orig_launch(*args, **kwargs)

        try:
            async with aiohttp.ClientSession() as http:
                c = Client(gui, http)
                # 1. check --file-only returning exit code 1 ('failed') fails closed on unused connect
                err_weird = refused(*await c.post("api/run", {"file": "weird.yaml", "connect": {"CAN1": "fake0"}}),
                                    "target-not-listed")
                assert err_weird["detail"] == {"network": "CAN1", "target": "fake0"}

                # 2. Content edit preserving exact st_mtime_ns and st_size is caught by file_sha256 TOCTOU
                await listed(c, {"file": "sim.yaml", "network": "ETH_EXT"})
                st_before = cfg.stat()
                edited_text = original_text.replace("ETH_EXT", "CAN_NEW")
                assert len(edited_text.encode("utf-8")) == len(original_text.encode("utf-8"))
                server.runs._launch_run = slow_launch  # type: ignore[method-assign]
                starting = asyncio.ensure_future(c.post("api/run", {"file": "sim.yaml", "connect": {"ETH_EXT": "fake0"}}))
                try:
                    try:
                        await asyncio.wait_for(entered.wait(), timeout=5.0)
                        cfg.write_text(edited_text, encoding="utf-8")
                        os.utime(cfg, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
                        assert (cfg.stat().st_mtime_ns, cfg.stat().st_size) == (
                            st_before.st_mtime_ns, st_before.st_size
                        )
                        assert (
                            hashlib.sha256(cfg.read_bytes()).hexdigest()
                            != hashlib.sha256(original_text.encode("utf-8")).hexdigest()
                        )
                    finally:
                        release.set()
                    status, body = await asyncio.wait_for(starting, timeout=5.0)
                except BaseException:
                    if not starting.done():
                        starting.cancel()
                        await asyncio.gather(starting, return_exceptions=True)
                    raise
                err_sha = refused(status, body, "target-not-listed")
                assert "sim.yaml has changed since this run was checked" in err_sha["message"]
        finally:
            release.set()
            await server.shutdown()
            await test_server.close()

    asyncio.run(main())


def test_lists_wait_in_the_queue_of_the_checks(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        replies = await asyncio.gather(*(c.post("api/connections", LIST) for _ in range(8)))
        codes = sorted(r[1]["error"]["code"] if r[0] != 200 else "ok" for r in replies)
        assert "ok" in codes and "check-busy" in codes and set(codes) == {"ok", "check-busy"}, codes
    run_stub_gui(main, tmp_path, env={"REPLAY_CHECK_DELAY_MS": "100"})


def test_a_list_that_is_not_one_is_said_so_and_names_no_target(tmp_path: Path) -> None:
    broken = tmp_path / "broken"

    async def main(c: Client) -> None:
        await listed(c)
        broken.touch()  # the next list fails: the one before it is no longer used either
        status, reply = await c.post("api/connections", LIST)
        assert (status, reply["error"]["code"]) == (502, "launcher-output"), reply
        refused(*await c.post("api/check", {"file": FILE, "connect": {"ETH_EXT": "fake0"}}), "target-not-listed")
    run_stub_gui(main, tmp_path, launcher=stand_in(tmp_path, broken))


def test_peer_only_edit_same_stamp_and_symlink_retarget_invalidate_connect_targets(tmp_path: Path) -> None:
    """After POST api/connections on a peer-referencing config, editing ONLY a peer YAML (normal edit,
    same-size + restored mtime_ns, or symlink retarget to identical bytes) refuses connect selection on
    api/check and api/run (400 target-not-listed) until api/connections is re-fetched; mid-run peer
    TOCTOU between resolve_run and _launch_run is also refused."""
    from aiohttp.test_utils import TestServer
    import aiohttp
    import hashlib
    from conftest import Gui
    from vehicle_sil_gui import __version__
    from vehicle_sil_gui.launcher import Launcher, REQUIRED_FEATURES
    from vehicle_sil_gui.server import GuiServer, Options

    root = tmp_path / "root"
    (root / "A").mkdir(parents=True)
    (root / "B").mkdir(parents=True)

    peer_v1 = "vehicle_sil_peer: 1\nname: EngineA\ncommand: [./ecu_v1]\n"
    peer_v2 = "vehicle_sil_peer: 1\nname: EngineB\ncommand: [./ecu_v2]\n"
    assert len(peer_v1.encode("utf-8")) == len(peer_v2.encode("utf-8"))

    peer_a = root / "A" / "peer.yaml"
    peer_b = root / "B" / "peer.yaml"
    peer_a.write_text(peer_v1, encoding="utf-8")
    peer_b.write_text(peer_v1, encoding="utf-8")
    if POSIX:
        rear_link = root / "rear.yaml"
        rear_link.symlink_to(peer_a)
        sim_text = (
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - name: ETH_EXT\n    kind: ethernet\n"
            "participants:\n"
            "  - name: Left\n    peer: A/peer.yaml\n"
            "  - name: Right\n    peer: B/peer.yaml\n"
            "  - name: Rear\n    peer: rear.yaml\n"
        )
        peer_list = ["A/peer.yaml", "B/peer.yaml", "rear.yaml"]
    else:
        sim_text = (
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - name: ETH_EXT\n    kind: ethernet\n"
            "participants:\n"
            "  - name: Left\n    peer: A/peer.yaml\n"
            "  - name: Right\n    peer: B/peer.yaml\n"
        )
        peer_list = ["A/peer.yaml", "B/peer.yaml"]
    (root / "sim.yaml").write_text(sim_text, encoding="utf-8")

    launcher_script = tmp_path / "peer_connect_launcher.py"
    launcher_script.write_text(
        "import hashlib, json, pathlib, sys\n"
        "a = sys.argv[1:]\n"
        "if a == ['version', '--json']:\n"
        "    print(json.dumps({'vehicle_sil_launch': 1, 'vehicle_sil': " + json.dumps(__version__) + ", "
        "'events': 4, 'features': " + json.dumps([*REQUIRED_FEATURES, 'timeline', 'run-stop-at', 'check-file-only']) + "}))\n"
        "    sys.exit(0)\n"
        "if a[:1] == ['connections']:\n"
        "    print(json.dumps({'vehicle_sil_connections': 1, 'result': 'listed', 'networks': [{'name': 'ETH_EXT', "
        "'list': {'targets': [{'value': 'fake0', 'usable': True}]}}]}))\n"
        "    sys.exit(0)\n"
        "if a[:1] == ['check']:\n"
        "    path = pathlib.Path(a[-1])\n"
        "    raw = path.read_bytes()\n"
        "    sha = hashlib.sha256(raw).hexdigest()\n"
        f"    peer_names = {peer_list!r}\n"
        "    peers = []\n"
        "    h = hashlib.sha256(b'vehicle_sil_inputs_v1\\0' + sha.encode() + b'\\0')\n"
        "    for p in sorted(peer_names):\n"
        "        rp = (path.parent / p).resolve()\n"
        "        psha = hashlib.sha256(rp.read_bytes()).hexdigest()\n"
        "        peers.append({'peer': p, 'file': p, 'sha256': psha})\n"
        "        rpos = rp.as_posix()\n"
        "        if rpos.startswith('//?/UNC/'): rpos = '//' + rpos[8:]\n"
        "        elif rpos.startswith('//?/'): rpos = rpos[4:]\n"
        "        if len(rpos) >= 2 and rpos[1] == ':' and 'a' <= rpos[0] <= 'z': rpos = rpos[0].upper() + rpos[1:]\n"
        "        h.update(p.encode() + b'\\0' + rpos.encode() + b'\\0' + psha.encode() + b'\\0')\n"
        "    print(json.dumps({'vehicle_sil_check': 2, 'result': 'passed', "
        "'participants': [{'name': 'Left', 'status': 'described'}], "
        "'networks': [{'name': 'ETH_EXT'}], 'findings': [], 'file_sha256': sha, "
        "'inputs_sha256': h.hexdigest(), 'peer_files': peers, "
        "'hot_eligibility': {'eligible': False, 'reason': 'fixed-registry', 'message': 'fixed'}}))\n"
        "    sys.exit(0)\n",
        encoding="utf-8",
    )

    async def main() -> None:
        launcher = Launcher(launcher_script)
        await launcher.probe()
        assert launcher.usable, launcher.problems
        server = GuiServer(Options(root=root, launcher=launcher, port=0, token="test-token"))
        test_server = TestServer(server.app(), host="127.0.0.1")
        await test_server.start_server()
        assert test_server.port is not None
        server.hosts = {f"127.0.0.1:{test_server.port}"}
        server.origins = {f"http://127.0.0.1:{test_server.port}"}
        gui = Gui(proc=None, port=test_server.port, token="test-token",
                  url=f"http://127.0.0.1:{test_server.port}/#token=test-token", stderr=tmp_path / ".err")
        orig_launch = server.runs._launch_run
        entered = asyncio.Event()
        release = asyncio.Event()

        async def slow_launch(*args, **kwargs):
            entered.set()
            await release.wait()
            return await orig_launch(*args, **kwargs)

        try:
            async with aiohttp.ClientSession() as http:
                c = Client(gui, http)
                list_req = {"file": "sim.yaml", "network": "ETH_EXT"}
                check_req = {"file": "sim.yaml", "connect": {"ETH_EXT": "fake0"}}

                # Initial list -> check accepts fake0.
                await listed(c, list_req)
                st, rep = await c.post("api/check", check_req)
                assert st == 200, rep

                # 1. Normal edit of ONLY peer_a (sim.yaml untouched) -> refused on check & run.
                peer_a.write_text(peer_v1 + "# edited\n", encoding="utf-8")
                for ep in ("api/check", "api/run"):
                    err = refused(*await c.post(ep, check_req), "target-not-listed")
                    assert "sim.yaml has changed since 'ETH_EXT' was listed" in err["message"]

                # Re-list -> accepted again.
                await listed(c, list_req)
                st, rep = await c.post("api/check", check_req)
                assert st == 200, rep

                # 2. Same-size + restored mtime_ns edit of ONLY peer_a -> refused on check & run.
                peer_a.write_text(peer_v1, encoding="utf-8")
                await listed(c, list_req)
                st_before = peer_a.stat()
                peer_a.write_text(peer_v2, encoding="utf-8")
                os.utime(peer_a, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
                assert (peer_a.stat().st_mtime_ns, peer_a.stat().st_size) == (st_before.st_mtime_ns, st_before.st_size)
                assert hashlib.sha256(peer_a.read_bytes()).hexdigest() != hashlib.sha256(peer_v1.encode()).hexdigest()
                for ep in ("api/check", "api/run"):
                    err = refused(*await c.post(ep, check_req), "target-not-listed")
                    assert "sim.yaml has changed since 'ETH_EXT' was listed" in err["message"]

                # Re-list -> accepted again.
                await listed(c, list_req)
                st, rep = await c.post("api/check", check_req)
                assert st == 200, rep

                # 3. POSIX symlink retarget of rear.yaml from A/peer.yaml to B/peer.yaml (identical bytes!) -> refused.
                if POSIX:
                    peer_a.write_text(peer_v1, encoding="utf-8")
                    peer_b.write_text(peer_v1, encoding="utf-8")
                    await listed(c, list_req)
                    st, rep = await c.post("api/check", check_req)
                    assert st == 200, rep

                    rear_link.unlink()
                    rear_link.symlink_to(peer_b)
                    for ep in ("api/check", "api/run"):
                        err = refused(*await c.post(ep, check_req), "target-not-listed")
                        assert "sim.yaml has changed since 'ETH_EXT' was listed" in err["message"]

                    await listed(c, list_req)
                    st, rep = await c.post("api/check", check_req)
                    assert st == 200, rep

                # 4. TOCTOU: peer_a edited (same-size + restored mtime_ns) during api/run before _launch_run -> refused.
                peer_a.write_text(peer_v1, encoding="utf-8")
                await listed(c, list_req)
                st_before = peer_a.stat()
                server.runs._launch_run = slow_launch  # type: ignore[method-assign]
                starting = asyncio.ensure_future(c.post("api/run", check_req))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5.0)
                    peer_a.write_text(peer_v2, encoding="utf-8")
                    os.utime(peer_a, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
                finally:
                    release.set()
                err_toctou = refused(*await asyncio.wait_for(starting, timeout=5.0), "target-not-listed")
                assert "sim.yaml has changed since this run was checked" in err_toctou["message"]
                st, body = await c.get("api/session")
                assert body["session"] is None
        finally:
            release.set()
            await server.shutdown()
            await test_server.close()

    asyncio.run(main())
