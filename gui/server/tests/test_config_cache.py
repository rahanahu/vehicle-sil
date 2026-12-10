"""Config-version cache consistency, concurrency write-back safety, and call-count tests for ConfigService.

Covers:
1. Same-size + restored mtime_ns edits (`Engine` -> `MotorX`) across POST /api/check, /api/prepare, /api/run,
   and text checks (Descriptions).
2. Waitpoint concurrency safety: in-flight check/inspect_config/staged-check on version V1 never populates
   stale V1 data or clobbers a newer cached V2 version.
3. Exact subprocess/runtime call-count invariants across Check -> Prepare -> Run flows.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

import aiohttp
import pytest
from aiohttp.test_utils import TestServer
from conftest import CONFIGS, REPLAY, Client, Gui, is_ended, is_synced, run_stub_gui
from fake_runtime import FakeLauncher, FakeRun, FakeRuntime, default_check_result
from vehicle_sil_gui.config_service import ConfigService, file_sha256
from vehicle_sil_gui.contracts import RunRequest
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.run_manager import RunManager
from vehicle_sil_gui.runtime import ConfigInspection, HotDecision, ServeRuntime
from vehicle_sil_gui.server import GuiServer, Options
from vehicle_sil_gui.ws_gateway import WsGateway

TEXT_LAUNCHER = Path(__file__).resolve().parent / "text_launcher.py"


def _write_two_ecu_config(path: Path, *, first: str = "Engine", fixed_registry: bool = False) -> None:
    reg = "registry_uri: silkit://127.0.0.1:8500\n" if fixed_registry else ""
    path.write_text(
        "vehicle_sil_simulation: 3\n"
        f"{reg}"
        "networks:\n"
        "  - name: J1939_CAN\n"
        "    kind: can\n"
        "participants:\n"
        f"  - name: {first}\n"
        "    command: [./engine]\n"
        "    step_ms: 10\n"
        "  - name: Dashboard\n"
        "    command: [./dashboard]\n"
        "    step_ms: 5\n",
        encoding="utf-8",
    )


def _same_stamp_rename(path: Path, old: str = "Engine", new: str = "MotorX") -> tuple[str, str]:
    """Replaces `old` with same-byte-length `new` and restores exact (st_atime_ns, st_mtime_ns)."""
    assert len(old.encode("utf-8")) == len(new.encode("utf-8"))
    st_before = path.stat()
    orig_text = path.read_text(encoding="utf-8")
    orig_sha = file_sha256(path)
    assert orig_sha is not None and old in orig_text
    edited_text = orig_text.replace(old, new)
    assert len(edited_text.encode("utf-8")) == len(orig_text.encode("utf-8"))
    path.write_text(edited_text, encoding="utf-8")
    os.utime(path, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))
    st_after = path.stat()
    assert (st_after.st_mtime_ns, st_after.st_size) == (st_before.st_mtime_ns, st_before.st_size)
    new_sha = file_sha256(path)
    assert new_sha is not None and new_sha != orig_sha
    return orig_sha, new_sha


@asynccontextmanager
async def _stub_gui(root: Path) -> AsyncIterator[tuple[GuiServer, Client]]:
    launcher = Launcher(REPLAY)
    await launcher.probe()
    assert launcher.usable, launcher.problems
    server = GuiServer(Options(root=root, launcher=launcher, port=0, token="tok", variables=False))
    ts = TestServer(server.app(), host="127.0.0.1")
    await ts.start_server()
    assert ts.port is not None
    server.hosts = {f"127.0.0.1:{ts.port}"}
    server.origins = {f"http://127.0.0.1:{ts.port}"}
    gui = Gui(proc=None, port=ts.port, token="tok",
              url=f"http://127.0.0.1:{ts.port}/#token=tok", stderr=root / ".err")
    try:
        async with aiohttp.ClientSession() as http:
            yield server, Client(gui, http)
    finally:
        await server.shutdown()
        await ts.close()


@pytest.mark.parametrize(
    "case",
    [
        "check_disable_new",
        "check_disable_old",
        "check_manual_new",
        "check_manual_old",
        "prepare_all",
        "run_plain",
        "run_disable_new",
        "run_disable_old",
        "run_manual_new",
        "run_manual_old",
    ],
)
def test_same_stamp_rename_invalidates_all_caches_without_intervening_check(
    tmp_path: Path, case: str,
) -> None:
    """Criterion 1: After plain POST /api/check, editing Engine -> same-length MotorX with restored mtime_ns
    must be seen immediately by /api/check, /api/prepare, and /api/run without an intervening plain check."""
    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        async with _stub_gui(root) as (server, c):
            st, body = await c.post("api/check", {"file": "sim.yaml"})
            assert st == 200 and body["check"]["result"] == "passed", body
            assert [p["name"] for p in body["check"]["participants"]] == ["Engine", "Dashboard"]

            _same_stamp_rename(cfg, "Engine", "MotorX")

            if case == "check_disable_new":
                st, res = await c.post("api/check", {"file": "sim.yaml", "disable": ["MotorX"]})
                assert st == 200 and res["check"]["result"] == "passed", res
                assert res["disable"] == ["MotorX"]
            elif case == "check_disable_old":
                st, res = await c.post("api/check", {"file": "sim.yaml", "disable": ["Engine"]})
                assert (st, res["error"]["code"]) == (400, "unknown-participant"), res
                assert "MotorX" in res["error"]["message"]
            elif case == "check_manual_new":
                st, res = await c.post("api/check", {"file": "sim.yaml", "manual": ["MotorX"]})
                assert st == 200 and res["check"]["result"] == "passed", res
                assert res["manual"] == ["MotorX"]
            elif case == "check_manual_old":
                st, res = await c.post("api/check", {"file": "sim.yaml", "manual": ["Engine"]})
                assert (st, res["error"]["code"]) == (400, "unknown-participant"), res
                assert "MotorX" in res["error"]["message"]
            elif case == "prepare_all":
                st, _ = await c.post("api/prepare", {"file": "sim.yaml"})
                assert st == 200
                _, sess = await c.get("api/session")
                assert sess["runtime"]["mode"] == "hot" and sess["runtime"]["state"] == "ready", sess["runtime"]

                st, _ = await c.post("api/prepare", {"file": "sim.yaml", "disable": ["MotorX"]})
                assert st == 200
                _, sess = await c.get("api/session")
                assert sess["runtime"]["mode"] == "hot" and sess["runtime"]["state"] == "ready", sess["runtime"]

                st, _ = await c.post("api/prepare", {"file": "sim.yaml", "disable": ["Engine"]})
                assert st == 200
                _, sess = await c.get("api/session")
                assert sess["runtime"]["mode"] == "cold" and sess["runtime"]["reason"] == "usage", sess["runtime"]

                for manual_name in ("MotorX", "Engine"):
                    st, _ = await c.post("api/prepare", {"file": "sim.yaml", "manual": [manual_name]})
                    assert st == 200
                    _, sess = await c.get("api/session")
                    assert sess["runtime"]["mode"] == "cold"
                    assert sess["runtime"]["reason"] == "manual-participants", sess["runtime"]
            elif case == "run_plain":
                ws = await c.ws()
                await ws.until(is_synced)
                st, res = await c.post("api/run", {"file": "sim.yaml", "stop_at_ms": 100})
                assert st == 200, res
                await ws.until(is_ended)
                _, sess = await c.get("api/session")
                assert [p["name"] for p in sess["session"]["participants"]] == ["MotorX", "Dashboard"]
                await ws.close()
            elif case == "run_disable_new":
                ws = await c.ws()
                await ws.until(is_synced)
                st, res = await c.post("api/run", {"file": "sim.yaml", "disable": ["MotorX"], "stop_at_ms": 100})
                assert st == 200, res
                await ws.until(is_ended)
                _, sess = await c.get("api/session")
                assert [p["name"] for p in sess["session"]["participants"]] == ["MotorX", "Dashboard"]
                await ws.close()
            elif case == "run_disable_old":
                st, res = await c.post("api/run", {"file": "sim.yaml", "disable": ["Engine"], "stop_at_ms": 100})
                assert (st, res["error"]["code"]) == (400, "unknown-participant"), res
                assert "MotorX" in res["error"]["message"]
            elif case == "run_manual_new":
                ws = await c.ws()
                await ws.until(is_synced)
                st, res = await c.post("api/run", {"file": "sim.yaml", "manual": ["MotorX"], "stop_at_ms": 100})
                assert st == 200, res
                # POST /api/run settles the pre-start check; participant events arrive asynchronously afterwards.
                seen_participants: set[str] = set()

                def _all_participants_reported(m: dict) -> bool:
                    if m["type"] == "event" and m["event"]["event"] == "participant":
                        seen_participants.add(m["event"]["name"])
                    return len(seen_participants) >= 2

                await ws.until(_all_participants_reported)
                _, sess = await c.get("api/session")
                assert [p["name"] for p in sess["session"]["participants"]] == ["MotorX", "Dashboard"]
                st_stop, _ = await c.post(
                    "api/stop-session", {"run_id": res["run_id"], "instance": res["instance"]},
                )
                assert st_stop == 200
                await ws.until(is_ended)
                await ws.close()
            elif case == "run_manual_old":
                st, res = await c.post("api/run", {"file": "sim.yaml", "manual": ["Engine"], "stop_at_ms": 100})
                assert (st, res["error"]["code"]) == (400, "unknown-participant"), res
                assert "MotorX" in res["error"]["message"]

    asyncio.run(main())


def test_text_check_re_describes_after_same_stamp_content_edit(tmp_path: Path) -> None:
    """Criterion 1 (Descriptions): Same-size + restored mtime_ns edit invalidates saved Descriptions before text check."""
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    log_path = tmp_path / "text-launcher.jsonl"
    cfg = root / "simulation.yaml"

    def check_entries() -> list[dict]:
        if not log_path.exists():
            return []
        entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
        return [e for e in entries if e["argv"][:1] == ["check"]]

    async def main(c: Client) -> None:
        # 1. Warm Descriptions with plain saved-file check.
        st, body = await c.post("api/check", {"file": "simulation.yaml"})
        assert st == 200 and body["check"]["result"] == "passed", body
        assert len(check_entries()) == 1 and "--write-descriptions" in check_entries()[0]["argv"]

        # 2. Text check reuses warm descriptions (no extra --write-descriptions).
        text = cfg.read_text(encoding="utf-8") + "# unsaved\n"
        st, body = await c.post("api/check", {"file": "simulation.yaml", "text": text})
        assert st == 200 and body["check"]["result"] == "passed", body
        assert len(check_entries()) == 2 and "--write-descriptions" not in check_entries()[1]["argv"]

        # 3. Same-size + restored mtime_ns content edit must invalidate Descriptions and trigger --write-descriptions.
        _same_stamp_rename(cfg, "Engine", "MotorX")
        before = len(check_entries())
        st, body = await c.post("api/check", {"file": "simulation.yaml", "text": text})
        assert st == 200 and body["check"]["result"] == "passed", body
        after = check_entries()[before:]
        assert ["--write-descriptions" in e["argv"] for e in after] == [True, False]

    run_stub_gui(main, tmp_path, root=root, launcher=TEXT_LAUNCHER,
                 env={"TEXT_LAUNCHER_LOG": str(log_path)})


def test_in_flight_check_edit_does_not_populate_stale_caches(tmp_path: Path) -> None:
    """Criterion 2a: Editing a config (including same-stamp) while check is in flight must not populate
    _inspections, _names, _networks, or Descriptions with the stale version."""
    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        entered = asyncio.Event()
        release = asyncio.Event()
        captured_sha = file_sha256(cfg)

        async def gated_check(
            argv: list[str], request: Path, descriptions: Path | None = None, text: bytes | None = None,
        ) -> tuple[int, dict]:
            entered.set()
            await release.wait()
            res = default_check_result("sim.yaml", participants=("Engine", "Dashboard"))
            res["networks"] = [{"name": "J1939_CAN"}]
            res["file_sha256"] = captured_sha
            return 0, res

        configs = ConfigService(root, FakeLauncher(), check_runner=gated_check)
        try:
            task = asyncio.create_task(configs.check({"file": "sim.yaml"}))
            await asyncio.wait_for(entered.wait(), timeout=5.0)
            _same_stamp_rename(cfg, "Engine", "MotorX")
            release.set()
            reply = await asyncio.wait_for(task, timeout=5.0)
            assert reply["exit_code"] == 0
            assert await configs.cached_inspection("sim.yaml") is None
            assert await configs.cached_names("sim.yaml", None) is None
            assert await configs.cached_networks("sim.yaml", None) is None
            assert configs.descriptions.made_from(("sim.yaml", None)) is None
        finally:
            release.set()
            await configs.cleanup()

    asyncio.run(main())


def test_late_v1_staged_check_and_inspect_do_not_clobber_newer_v2_caches(tmp_path: Path) -> None:
    """Criterion 2b: When V2 is edited and cached via Check while an older V1 Run staged check or
    V1 inspect_config is in flight, V1's late write-back/invalidation must never overwrite or delete V2."""
    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        # --- Part 1: Late V1 staged check arrives after V2 Check cached ---
        v1_sha = file_sha256(cfg)
        assert v1_sha is not None

        async def dynamic_check(
            argv: list[str], request: Path, descriptions: Path | None = None, text: bytes | None = None,
        ) -> tuple[int, dict]:
            raw = cfg.read_text(encoding="utf-8")
            first = "MotorX" if "MotorX" in raw else "Engine"
            res = default_check_result("sim.yaml", participants=(first, "Dashboard"))
            res["networks"] = [{"name": "J1939_CAN"}]
            res["file_sha256"] = file_sha256(cfg)
            return 0, res

        class StagedFakeRuntime(FakeRuntime):
            async def start_run(self, spec):
                run = await super().start_run(spec)
                run.waits_for_check = True
                return run

            async def inspect_config(self, config, **kwargs):
                raw = (root / config).read_text(encoding="utf-8")
                first = "MotorX" if "MotorX" in raw else "Engine"
                return ConfigInspection(
                    hot=HotDecision(False, "fake-runtime"),
                    participants=[first, "Dashboard"],
                    networks=["J1939_CAN"],
                    file_sha256=file_sha256(root / config),
                    result="passed",
                )

        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=dynamic_check)
        runtime = StagedFakeRuntime()
        runs = RunManager(instance="inst-1", launcher=launcher, configs=configs, runtime=runtime, variables=False)
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)

        try:
            run_task = asyncio.create_task(runs.start_run(RunRequest(file="sim.yaml"), {"file": "sim.yaml"}))
            await asyncio.wait_for(runtime.start_entered.wait(), timeout=5.0)
            while not runtime.runs or runtime.runs[0].sink is None:
                await asyncio.sleep(0.005)
            v1_run = runtime.runs[0]

            # Edit V1 -> V2 (same stamp!) and cache V2 via Check while V1 staged check is still pending.
            _, v2_sha = _same_stamp_rename(cfg, "Engine", "MotorX")
            await configs.check({"file": "sim.yaml"})
            v2_ver = await configs.read_version("sim.yaml")
            assert v2_ver is not None and v2_ver.sha256 == v2_sha
            assert await configs.cached_names("sim.yaml", None) == ["MotorX", "Dashboard"]
            assert await configs.cached_inspection("sim.yaml") is not None

            # Now V1 staged check completes with V1 payload.
            v1_check = default_check_result("sim.yaml", participants=("Engine", "Dashboard"))
            v1_check["networks"] = [{"name": "OLD_CAN"}]
            v1_check["file_sha256"] = v1_sha
            v1_run.emit("check", check=v1_check)
            await asyncio.wait_for(run_task, timeout=5.0)
            await v1_run.finish(returncode=0)

            # V2 caches must remain completely intact!
            assert await configs.cached_names("sim.yaml", None) == ["MotorX", "Dashboard"]
            assert await configs.cached_networks("sim.yaml", None) == ["J1939_CAN"]
            v2_insp = await configs.cached_inspection("sim.yaml")
            assert v2_insp is not None and v2_insp.participants == ["MotorX", "Dashboard"]
            assert v2_insp.file_sha256 == v2_sha
            assert configs.descriptions.made_from(("sim.yaml", None)) == v2_ver

            # --- Part 2: Late V1 inspect_config (passed, failed, unreadable) must not clobber V2 ---
            for outcome in ("passed", "failed", "unreadable"):
                _write_two_ecu_config(cfg, first="Engine")
                configs._inspections.clear()
                configs._names.clear()
                configs._networks.clear()
                v1_sha_case = file_sha256(cfg)
                entered = asyncio.Event()
                release = asyncio.Event()

                async def slow_inspect(*args, **kwargs) -> ConfigInspection:
                    entered.set()
                    await release.wait()
                    return ConfigInspection(
                        hot=HotDecision(outcome == "passed", None if outcome == "passed" else outcome),
                        participants=["Engine", "Dashboard"] if outcome != "unreadable" else None,
                        networks=["OLD_CAN"] if outcome == "passed" else None,
                        file_sha256=v1_sha_case if outcome != "unreadable" else None,
                        result=outcome,
                    )

                cfg_file = configs.resolve("sim.yaml")
                resolve_task = asyncio.create_task(
                    configs.resolve_run(
                        cfg_file,
                        RunRequest(file="sim.yaml"),
                        None,
                        need_metadata=False,
                        want_control=False,
                        force_live_inspect=True,
                        inspect_fn=slow_inspect,
                    )
                )
                await asyncio.wait_for(entered.wait(), timeout=5.0)
                _, v2_sha_case = _same_stamp_rename(cfg, "Engine", "MotorX")
                await configs.check({"file": "sim.yaml"})
                release.set()
                await asyncio.wait_for(resolve_task, timeout=5.0)

                assert await configs.cached_names("sim.yaml", None) == ["MotorX", "Dashboard"], outcome
                assert await configs.cached_networks("sim.yaml", None) == ["J1939_CAN"], outcome
                insp_v2 = await configs.cached_inspection("sim.yaml")
                assert insp_v2 is not None and insp_v2.file_sha256 == v2_sha_case, outcome
                assert insp_v2.participants == ["MotorX", "Dashboard"], outcome
        finally:
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


def test_call_counts_across_check_prepare_run_flows(tmp_path: Path) -> None:
    """Criterion 3: Exact call-count verification across all 6 Check / Prepare / Run flows."""
    async def measure(flow: str) -> dict[str, int]:
        root = tmp_path / flow
        root.mkdir()
        _write_two_ecu_config(root / "sim.yaml", first="Engine", fixed_registry=(flow == "cold_check_prepare"))

        async with _stub_gui(root) as (server, c):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            counts = {
                "check_proc": 0,
                "inspect_config": 0,
                "file_only_check": 0,
                "resident_prepare": 0,
                "spawn_resident": 0,
                "spawn_once": 0,
            }

            orig_check = server.configs._launcher_check
            orig_inspect = rt.inspect_config
            orig_file_only = rt._run_file_only_check
            orig_send_prep = rt._send_prepare
            orig_spawn = rt._spawn_process

            async def spy_check(*args, **kwargs):
                counts["check_proc"] += 1
                return await orig_check(*args, **kwargs)

            async def spy_inspect(*args, **kwargs):
                counts["inspect_config"] += 1
                return await orig_inspect(*args, **kwargs)

            async def spy_file_only(*args, **kwargs):
                counts["file_only_check"] += 1
                return await orig_file_only(*args, **kwargs)

            async def spy_send_prep(*args, **kwargs):
                counts["resident_prepare"] += 1
                return await orig_send_prep(*args, **kwargs)

            async def spy_spawn(*args, **kwargs):
                once = kwargs.get("once", False)
                counts["spawn_once" if once else "spawn_resident"] += 1
                return await orig_spawn(*args, **kwargs)

            server.configs._launcher_check = spy_check  # type: ignore[method-assign]
            rt.inspect_config = spy_inspect  # type: ignore[method-assign]
            rt._run_file_only_check = spy_file_only  # type: ignore[method-assign]
            rt._send_prepare = spy_send_prep  # type: ignore[method-assign]
            rt._spawn_process = spy_spawn  # type: ignore[method-assign]

            ws = await c.ws()
            await ws.until(is_synced)
            try:
                if flow == "check_run":
                    assert (await c.post("api/check", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/run", {"file": "sim.yaml", "stop_at_ms": 100}))[0] == 200
                    await ws.until(is_ended)
                elif flow == "check_prepare_run":
                    assert (await c.post("api/check", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/prepare", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/run", {"file": "sim.yaml", "stop_at_ms": 100}))[0] == 200
                    await ws.until(is_ended)
                elif flow == "cold_check_prepare":
                    assert (await c.post("api/check", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/prepare", {"file": "sim.yaml"}))[0] == 200
                elif flow == "check_plain_then_disable":
                    assert (await c.post("api/check", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/check", {"file": "sim.yaml", "disable": ["Engine"]}))[0] == 200
                elif flow == "check_manual_run_manual":
                    assert (await c.post("api/check", {"file": "sim.yaml", "manual": ["Engine"]}))[0] == 200
                    st_run, started = await c.post(
                        "api/run", {"file": "sim.yaml", "manual": ["Engine"], "stop_at_ms": 100},
                    )
                    assert st_run == 200, started
                    st_stop, _ = await c.post(
                        "api/stop-session", {"run_id": started["run_id"], "instance": started["instance"]},
                    )
                    assert st_stop == 200
                    await ws.until(is_ended)
                elif flow == "warm_prepare_run":
                    assert (await c.post("api/prepare", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/prepare", {"file": "sim.yaml"}))[0] == 200
                    assert (await c.post("api/run", {"file": "sim.yaml", "stop_at_ms": 100}))[0] == 200
                    await ws.until(is_ended)
            finally:
                await ws.close()
            return counts

    async def main() -> None:
        assert await measure("check_run") == {
            "check_proc": 1, "inspect_config": 0, "file_only_check": 0,
            "resident_prepare": 0, "spawn_resident": 1, "spawn_once": 0,
        }
        assert await measure("check_prepare_run") == {
            "check_proc": 1, "inspect_config": 1, "file_only_check": 0,
            "resident_prepare": 2, "spawn_resident": 1, "spawn_once": 0,
        }
        assert await measure("cold_check_prepare") == {
            "check_proc": 1, "inspect_config": 0, "file_only_check": 0,
            "resident_prepare": 0, "spawn_resident": 0, "spawn_once": 0,
        }
        assert await measure("check_plain_then_disable") == {
            "check_proc": 2, "inspect_config": 0, "file_only_check": 0,
            "resident_prepare": 0, "spawn_resident": 0, "spawn_once": 0,
        }
        assert await measure("check_manual_run_manual") == {
            "check_proc": 2, "inspect_config": 0, "file_only_check": 0,
            "resident_prepare": 0, "spawn_resident": 0, "spawn_once": 1,
        }
        assert await measure("warm_prepare_run") == {
            "check_proc": 0, "inspect_config": 1, "file_only_check": 1,
            "resident_prepare": 3, "spawn_resident": 1, "spawn_once": 0,
        }

    asyncio.run(main())


@pytest.mark.parametrize("field", ["disable", "manual"])
def test_resolve_run_midflight_edit_does_not_fallback_to_stale_names(tmp_path: Path, field: str) -> None:
    """Regression (Finding 2 / Reviewer): A mid-flight V1 -> V2 rename after resolve_run snapshots before_version
    must not fall back to stale V1 _names (returning 422 check-failed); it must re-inspect V2 and return
    400 unknown-participant without spawning a run."""
    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        async with _stub_gui(root) as (server, c):
            # 1. Warm V1 caches via POST /api/check.
            st, body = await c.post("api/check", {"file": "sim.yaml"})
            assert st == 200 and body["check"]["result"] == "passed", body

            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            orig_inspect = rt.inspect_config
            orig_start_run = rt.start_run
            entered = asyncio.Event()
            release = asyncio.Event()
            inspect_calls = 0
            start_run_calls = 0

            async def gated_inspect(*args, **kwargs):
                nonlocal inspect_calls
                inspect_calls += 1
                if inspect_calls == 1:
                    entered.set()
                    await release.wait()
                return await orig_inspect(*args, **kwargs)

            async def spy_start_run(*args, **kwargs):
                nonlocal start_run_calls
                start_run_calls += 1
                return await orig_start_run(*args, **kwargs)

            rt.inspect_config = gated_inspect  # type: ignore[method-assign]
            rt.start_run = spy_start_run  # type: ignore[method-assign]

            run_task = asyncio.create_task(
                c.post("api/run", {"file": "sim.yaml", field: ["Engine"], "stop_at_ms": 100})
            )
            await asyncio.wait_for(entered.wait(), timeout=5.0)
            # Mid-flight rename V1 (Engine) -> V2 (MotorX) before inspect_config runs.
            _same_stamp_rename(cfg, "Engine", "MotorX")
            release.set()

            st_run, err = await asyncio.wait_for(run_task, timeout=5.0)
            assert (st_run, err["error"]["code"]) == (400, "unknown-participant"), err
            assert "MotorX" in err["error"]["message"], err
            assert start_run_calls == 0
            assert inspect_calls == 2  # override inspect (usage on V2) + fresh V2 base inspect

    asyncio.run(main())


def test_resolve_run_midflight_edit_does_not_bypass_connect_toctou_via_stale_networks(tmp_path: Path) -> None:
    """Regression (Finding 1): A mid-flight same-stamp edit renaming J1939_CAN -> J1939_ALT with a file-only
    error (inspection.networks is None) must NOT fall back to stale V1 _networks and bypass validate_connect_targets."""
    from vehicle_sil_gui.refusal import Refused

    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        async def fake_check(
            argv: list[str], request: Path, descriptions: Path | None = None, text: bytes | None = None,
        ) -> tuple[int, dict]:
            res = default_check_result("sim.yaml", participants=("Engine", "Dashboard"))
            res["networks"] = [{"name": "J1939_CAN"}]
            res["file_sha256"] = file_sha256(cfg)
            return 0, res

        launcher = FakeLauncher()
        configs = ConfigService(root, launcher, check_runner=fake_check)
        runtime = FakeRuntime()
        runs = RunManager(instance="inst-1", launcher=launcher, configs=configs, runtime=runtime, variables=False)
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)

        entered = asyncio.Event()
        release = asyncio.Event()

        async def gated_inspect(config: str, **kwargs) -> ConfigInspection:
            entered.set()
            await release.wait()
            # Simulates V2 file-only check failing with networks=None and V2's file_sha256.
            return ConfigInspection(
                hot=HotDecision(False, "failed", "invalid step_ms"),
                participants=["Engine", "Dashboard"],
                networks=None,
                file_sha256=file_sha256(root / config),
                result="failed",
            )

        runtime.inspect_config = gated_inspect  # type: ignore[method-assign]

        try:
            # 1. Warm V1 _networks = ["J1939_CAN"].
            await configs.check({"file": "sim.yaml"})
            assert await configs.cached_networks("sim.yaml", None) == ["J1939_CAN"]

            # 2. Start run with unlisted connect target on J1939_ALT; edit J1939_CAN -> J1939_ALT (same stamp) mid-flight.
            payload = {
                "file": "sim.yaml",
                "disable": ["Dashboard"],
                "connect": {"J1939_ALT": "evil:unlisted-target"},
            }
            req = RunRequest.model_validate(payload)
            run_task = asyncio.create_task(runs.start_run(req, payload))
            await asyncio.wait_for(entered.wait(), timeout=5.0)
            _same_stamp_rename(cfg, "J1939_CAN", "J1939_ALT")
            release.set()

            with pytest.raises(Refused) as exc_info:
                await asyncio.wait_for(run_task, timeout=5.0)
            assert (exc_info.value.status, exc_info.value.code) == (400, "target-not-listed")
            assert exc_info.value.detail == {"network": "J1939_ALT", "target": "evil:unlisted-target"}
            assert runtime.runs == []  # Never spawned launcher!
        finally:
            release.set()
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


@pytest.mark.parametrize("describe_outcome", ["timeout", "unreadable", "usage"])
def test_text_check_midflight_edit_and_failed_describe_never_passes_stale_descriptions_file(
    tmp_path: Path, describe_outcome: str,
) -> None:
    """Regression (Finding 3): After V1 descriptions exist on disk and file edits V1 -> V2, if _describe_locked(V2)
    fails or returns unreadable/usage across a mid-flight V2 -> V3 edit, _text_check_locked must pass a non-existent
    descriptions path (never the stale V1 descriptions file on disk)."""
    from vehicle_sil_gui.refusal import Refused

    root = tmp_path / "cfg"
    root.mkdir()
    cfg = root / "sim.yaml"
    _write_two_ecu_config(cfg, first="Engine")

    async def main() -> None:
        entered = asyncio.Event()
        release = asyncio.Event()
        phase = {"step": "v1_warm"}
        observed_desc_exists: list[bool] = []
        observed_desc_contents: list[str] = []

        async def fake_check(
            argv: list[str], request: Path, descriptions: Path | None = None, text: bytes | None = None,
        ) -> tuple[int, dict]:
            if "--text-from-stdin" in argv:
                assert descriptions is not None
                exists = descriptions.is_file()
                observed_desc_exists.append(exists)
                if exists:
                    observed_desc_contents.append(descriptions.read_text(encoding="utf-8"))
                res = default_check_result("sim.yaml", participants=("MotorX", "Dashboard"))
                res["file_sha256"] = file_sha256(cfg)
                return 0, res
            if phase["step"] == "v1_warm":
                assert descriptions is not None and "--write-descriptions" in argv
                descriptions.write_text('{"version": "V1_ENGINE"}', encoding="utf-8")
                res = default_check_result("sim.yaml", participants=("Engine", "Dashboard"))
                res["file_sha256"] = file_sha256(cfg)
                return 0, res
            # phase == "v2_describe"
            entered.set()
            await release.wait()
            if describe_outcome == "timeout":
                raise Refused(504, "check-timeout", "describe timed out")
            res = default_check_result("sim.yaml", participants=())
            res["result"] = describe_outcome
            res["file_sha256"] = None if describe_outcome == "unreadable" else file_sha256(cfg)
            return (3 if describe_outcome == "unreadable" else 4), res

        configs = ConfigService(root, FakeLauncher(), check_runner=fake_check)
        try:
            # 1. Warm V1 descriptions file on disk.
            await configs.check({"file": "sim.yaml"})
            v1_ver = await configs.read_version("sim.yaml")
            assert configs.descriptions.made_from(("sim.yaml", None)) == v1_ver

            # 2. Edit V1 -> V2, then trigger POST /api/check with text.
            _same_stamp_rename(cfg, "Engine", "MotorX")
            phase["step"] = "v2_describe"
            text_task = asyncio.create_task(
                configs.check({"file": "sim.yaml", "text": cfg.read_text(encoding="utf-8") + "# unsaved\n"})
            )
            await asyncio.wait_for(entered.wait(), timeout=5.0)
            # 3. Mid-flight edit V2 -> V3 while _describe_locked is in flight.
            _same_stamp_rename(cfg, "MotorX", "DriveZ")
            release.set()

            reply = await asyncio.wait_for(text_task, timeout=5.0)
            assert reply["exit_code"] == 0
            assert observed_desc_exists == [False], f"stale descriptions passed: {observed_desc_contents}"
            assert observed_desc_contents == []
        finally:
            release.set()
            await configs.cleanup()

    asyncio.run(main())

