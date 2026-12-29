"""Vehicle-free direct admission and exact-set cancellation through the GUI server."""

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from aiohttp.test_utils import TestClient
from conftest import BoundTestServer
from fake_runtime import FakeLauncher

from vehicle_sil_gui import process
from vehicle_sil_gui.direct_catalog import Registration
from vehicle_sil_gui.server import GuiServer, Options

AUTH = {"Authorization": "Bearer local"}


def tools(root):
    files = []
    for name in ("sil", "direct", "bridge", "launcher"):
        path = root / name
        path.write_bytes(b"first")
        path.chmod(0o755)
        files.append(path)
    (root / "peer.yaml").write_text("vehicle_sil_peer: 1\nname: Diag\ncommand: [./sil]\n")
    return Registration("peer.yaml", *files[:3])


def gui(root, *rows):
    return GuiServer(Options(root, FakeLauncher(path=root / "launcher"), 0, "local",
                             direct_xl=rows, source=lambda *_: None))


def test_catalog_denies_ambiguous_pairs_and_never_executes_on_list(tmp_path, monkeypatch):
    row = tools(tmp_path)
    probe = AsyncMock()
    monkeypatch.setattr(process, "run_to_end", probe)

    async def run():
        second = Registration(row.file, row.sil, row.bridge, row.bridge)
        server = gui(tmp_path, row, second)
        assert not await server.direct.candidates()
        await server.shutdown()
        server = gui(tmp_path, row)
        async with TestClient(BoundTestServer(server)) as client:
            client.session.headers["Origin"] = str(client.make_url("/")).rstrip("/")
            assert (await client.get("/api/direct/candidates")).status == 401
            body = await (await client.get("/api/direct/candidates", headers=AUTH)).json()
            item, = body["candidates"]
            assert set(item) == {"id", "label", "version"}
            request = dict(instance=body["instance"], id=item["id"], version=item["version"])
            url = "/api/direct/prepare"
            assert (await client.post(url, json=request)).status == 401
            for extra in ({"file": row.file}, {"executable": str(row.sil)}, {"args": ["--help"]}):
                assert (await client.post(url, json=request | extra, headers=AUTH)).status == 400
            for key in request:
                assert (await client.post(url, json=request | {key: "other"}, headers=AUTH)).status == 409
            (tmp_path / "peer.yaml").write_text("changed")
            assert (await client.post(url, json=request, headers=AUTH)).status == 409
            probe.assert_not_called()
        await server.shutdown()

    asyncio.run(run())


@pytest.mark.parametrize("change", ["sil", "direct", "bridge", "definition", "launcher", "cwd",
                                    "hw_type", "hw_index", "serial", "hw_channel", "occupancy", "shadow", "stop"])
def test_start_rechecks_after_wait_before_spawning(tmp_path: Path, monkeypatch, change):
    async def run():
        root = tmp_path / "root"
        root.mkdir()
        row = tools(root)
        server = gui(root, row)
        owner = server.runs.xl_owner
        spawn = AsyncMock()
        monkeypatch.setattr(owner, "_spawner", spawn)
        entered, resume = asyncio.Event(), asyncio.Event()
        can = dict(target="virtual", number=1, hw_type=100, hw_index=0, serial=0, hw_channel=0)
        listings = 0

        async def probe(argv, **kwargs):
            nonlocal listings
            if "--describe-direct-xl-v1" in argv:
                return 0, b'{"direct_xl":1,"peer":"Diag","feature":"vector-xl-direct"}', b""
            if "--verify-direct-xl-v1" in argv:
                return (1, b"", b"") if change == "shadow" else (0, b"verified", b"")
            assert argv == [str(row.bridge), "--list-targets", "--json"]
            listings += 1
            if listings == 2:
                entered.set()
                await resume.wait()
            usage = dict(in_use_by=[789], in_use_count=1, in_use=True) if change == "occupancy" and listings == 2 else {}
            listing = dict(vehicle_sil_targets=1, tool="vehicle_sil_vector_xl_bridge",
                           targets=[dict(usable=True, value="virtual:1", can=can, **usage)])
            return 0, json.dumps(listing).encode(), b""

        monkeypatch.setattr(process, "run_to_end", probe)
        async with TestClient(BoundTestServer(server), headers=AUTH) as client:
            client.session.headers["Origin"] = str(client.make_url("/")).rstrip("/")
            candidate, = await server.direct.candidates()
            prepared = await server.direct.prepare(candidate["id"], candidate["version"])
            assert not owner.targets() and not owner.reserved_channels()
            body = dict(instance=server.instance, id=prepared["channels"][0]["id"], version=prepared["version"])
            task = asyncio.ensure_future(client.post("/api/direct/start", json=body))
            await asyncio.wait_for(entered.wait(), 3)
            try:
                targets = await (await client.get("/api/direct")).json()
                assert targets["targets"][0]["state"] == "starting"
                assert (await client.post("/api/direct/start", json=body)).status == 409
                stop = "/api/direct/stop-all"
                batch = dict(instance=server.instance, targets=["D1"])
                for bad in ({"instance": "old"}, {"targets": []}, {"targets": ["D1", "D1"]}):
                    assert (await client.post(stop, json=batch | bad)).status == 409
                    assert not owner.targets()[0].stop_requested
                if change == "stop":
                    pending = asyncio.ensure_future(client.post(stop, json=batch))
                    async with asyncio.timeout(2):
                        while not owner.targets()[0].stop_requested:
                            await asyncio.sleep(0)
                    assert (await client.post(stop, json=batch)).status == 409
                elif change in ("occupancy", "shadow"):
                    pass  # The second listing or final executable resolution reports a change.
                elif change in can:
                    can[change] += 1
                elif change == "cwd":
                    old = root.rename(tmp_path / "old")
                    root.mkdir()
                    for file in old.iterdir():
                        file.rename(root / file.name)
                else:
                    (root / ("peer.yaml" if change == "definition" else change)).write_bytes(b"other")
            finally:
                resume.set()
            assert (await task).status == 409
            if change == "stop":
                assert (await pending).status == 200
            spawn.assert_not_called()
            assert not owner.reserved_channels()
        await server.shutdown()

    asyncio.run(run())


@pytest.mark.parametrize("alias", ["peer", "sil"])
def test_registration_uses_file_identity(tmp_path, alias):
    row = tools(tmp_path)
    peer = tmp_path / "other.yaml"
    sil = tmp_path / "other-sil"
    original = tmp_path / row.file
    if alias == "peer":
        peer.hardlink_to(original)
        second = Registration(peer.name, row.sil, row.direct, row.direct)
    else:
        peer.write_bytes(original.read_bytes())
        sil.hardlink_to(row.sil)
        second = Registration(peer.name, sil, row.bridge, row.bridge)

    async def run():
        server = gui(tmp_path, row, second)
        assert not await server.direct.candidates()
        await server.shutdown()

    asyncio.run(run())
