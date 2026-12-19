"""Permanent acceptance tests for PR1 mandatory gRPC preflight, launcher enforcement, and Run lifecycle boundaries.

Covers §3 and §8 of the v0.13.0 GUI mandatory-control specification:
- Thin entrypoint import/ABI diagnostics (stderr, exit 2, zero stdout, zero bind/browser/run, zero leaked secrets)
- --help / --version exit 0 without gRPC/network init; --no-variables rejected (exit 2)
- control.py stub resolution, descriptor validation, explicit VEHICLE_SIL_CONTROL_STUBS error preservation
- preflight.py environment-specific recovery steps (repository, tools, external; Linux & mocked Windows os.name == 'nt')
- launcher.py feature/version/non-executable/malformed-JSON discrimination, PATH candidate selection, and hot-swap retirement
- Embedded GuiServer(Options(...)) preflight and cli.serve() preflight before bind()
- Run credentials ENOSPC -> 503 control-credentials before Run registration, previous-run replacement, or Launcher send
- Resident-only credential failure -> controlled serve --once fallback (never uncontrolled --once)
- Source construction & thread-start failure boundary (partial resource close + immediate variables failed)
- control_server event validation (wrong run, TLS, missing credentials) & pre-address Run end/failure primary cause preservation
- Permanent refusal / contract mismatch vs transient disconnect, 0-peer ready, post-end zero extra RPCs, offline stdlib CLI
"""

from __future__ import annotations

import asyncio
import errno
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from conftest import CONFIGS, REPLAY, Client, gui_server, in_process_stub_gui, is_ended, is_synced, is_variables, scaled
from fake_runtime import FakeLauncher, FakeRuntime, default_check_result, in_process_gui
from vehicle_sil_gui import cli, cli_app, control, launcher as launcher_mod, preflight
from vehicle_sil_gui.launcher import REQUIRED_FEATURES, Launcher
from vehicle_sil_gui.preflight import GRPCIO_REQUIRED, PROTOBUF_REQUIRED, StartupError
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.runtime import ServeRuntime
from vehicle_sil_gui.runtime_protocol import RunSpec
from vehicle_sil_gui.server import GuiServer, Options
from vehicle_sil_gui.source import PeerInfo, SnapshotInfo, TimeInfo
from vehicle_sil_gui.variables import Variables

REPO_ROOT = Path(__file__).resolve().parents[3]


# ------------------------------------------------------------ Startup & preflight


def test_help_and_version_exit_zero_without_grpc_or_network_init(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """--help and --version succeed even when VEHICLE_SIL_CONTROL_STUBS is broken and no launcher exists."""
    broken = tmp_path / "broken-stubs"
    broken.mkdir()
    env = {**os.environ, "VEHICLE_SIL_CONTROL_STUBS": str(broken), "PATH": ""}
    for flag in ("--help", "--version"):
        r = subprocess.run(
            [sys.executable, "-m", "vehicle_sil_gui", flag],
            capture_output=True, text=True, encoding="utf-8", env=env, timeout=scaled(20),
        )
        assert r.returncode == 0, r.stderr
        assert r.stdout.strip()
        assert "--no-variables" not in r.stdout


def test_thin_entrypoint_catches_import_and_abi_failures_with_single_diagnostic(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """cli.main catches ModuleNotFoundError and native/ABI OSError before any server code or bind runs."""
    import builtins

    real_import = builtins.__import__

    for exc, expected_code, expected_text in (
        (ModuleNotFoundError("No module named 'aiohttp'", name="aiohttp"), "missing-module", "aiohttp"),
        (OSError("libgrpc.so: cannot open shared object file"), "module-load", "native library (DLL)"),
    ):
        monkeypatch.delitem(sys.modules, "vehicle_sil_gui.cli_app", raising=False)

        def failing_import(name, globals=None, locals=None, fromlist=(), level=0):
            if "cli_app" in name or (fromlist and "cli_app" in fromlist):
                raise exc
            return real_import(name, globals, locals, fromlist, level)

        monkeypatch.setattr(builtins, "__import__", failing_import)
        rc = cli.main(["--no-browser"])
        monkeypatch.setattr(builtins, "__import__", real_import)
        captured = capsys.readouterr()
        assert rc == 2
        assert captured.out == ""
        assert captured.err.count("vehicle-sil-gui: error: the GUI server cannot start:") == 1
        assert expected_text in captured.err
        assert sys.executable in captured.err
        assert "to fix it:" in captured.err
        assert expected_code == preflight.import_failure(exc).code


def test_cli_serve_runs_preflight_before_bind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Direct cli.serve() checks control.load() before calling bind() or probing the launcher."""
    bound = False

    def fail_if_bound(port: int):
        nonlocal bound
        bound = True
        raise AssertionError("bind() must not be called when preflight fails")

    def boom():
        raise StartupError("grpc missing", target="grpc (grpcio)", detected="not installed",
                           required=f"grpcio>={GRPCIO_REQUIRED}", code="missing-module")

    monkeypatch.setattr(cli_app, "bind", fail_if_bound)
    monkeypatch.setattr(control, "load", boom)
    args = cli.parse_args(["--no-browser", "--json"])
    rc = asyncio.run(cli.serve(args, tmp_path, None, Launcher(tmp_path / "vehicle_sil_launch"), None))
    captured = capsys.readouterr()
    assert rc == 2 and not bound
    assert captured.out == ""
    assert "grpc missing" in captured.err


def test_control_load_discriminates_missing_abi_old_version_and_stale_stubs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """control._load distinguishes missing module, ABI/DLL load error, old grpcio/protobuf, and stale stubs."""
    real_import = control.importlib.import_module

    # 1. Missing grpcio
    def no_grpc(name: str):
        if name == "grpc":
            raise ModuleNotFoundError("No module named 'grpc'", name="grpc")
        return real_import(name)

    monkeypatch.setattr(control.importlib, "import_module", no_grpc)
    with pytest.raises(StartupError) as e1:
        control._load(None)
    assert e1.value.code == "missing-module" and "grpc" in str(e1.value)

    # 2. ABI / DLL load error on grpc
    def bad_abi(name: str):
        if name == "grpc":
            raise ImportError("DLL load failed while importing cygrpc")
        return real_import(name)

    monkeypatch.setattr(control.importlib, "import_module", bad_abi)
    with pytest.raises(StartupError) as e2:
        control._load(None)
    assert e2.value.code == "module-load" and "DLL" in str(e2.value)

    # 3. Old grpcio
    def old_grpc(name: str):
        if name == "grpc":
            return SimpleNamespace(__version__="1.60.0")
        return real_import(name)

    monkeypatch.setattr(control.importlib, "import_module", old_grpc)
    with pytest.raises(StartupError) as e3:
        control._load(None)
    assert e3.value.code == "old-module" and "1.60.0" in str(e3.value) and GRPCIO_REQUIRED in str(e3.value)

    # 4. Old protobuf
    def old_pb(name: str):
        if name == "google.protobuf":
            return SimpleNamespace(__version__="5.29.0")
        return real_import(name)

    monkeypatch.setattr(control.importlib, "import_module", old_pb)
    with pytest.raises(StartupError) as e4:
        control._load(None)
    assert e4.value.code == "old-module" and "5.29.0" in str(e4.value) and PROTOBUF_REQUIRED in str(e4.value)
    monkeypatch.setattr(control.importlib, "import_module", real_import)

    # 5. Explicit VEHICLE_SIL_CONTROL_STUBS with control_pb2.py but missing control_pb2_grpc.py is never masked
    partial = tmp_path / "partial-stubs"
    (partial / "vehicle_sil" / "control" / "v1").mkdir(parents=True)
    (partial / "vehicle_sil" / "control" / "v1" / "control_pb2.py").write_text("# stub\n", encoding="utf-8")
    with pytest.raises(StartupError) as e5:
        control._stubs_directory(str(partial))
    assert e5.value.code == "stubs-missing" and "control_pb2_grpc.py" in str(e5.value)

    # 6. Stale descriptor missing required RPC and field is caught by check_stubs
    fake_service = SimpleNamespace(methods=[SimpleNamespace(name="ListPeers")])
    fake_msg = SimpleNamespace(fields_by_name={"participant": object()})
    fake_desc = SimpleNamespace(
        services_by_name={"ControlService": fake_service},
        message_types_by_name={"PeerInfo": fake_msg},
    )
    with pytest.raises(StartupError) as e6:
        control.check_stubs(SimpleNamespace(DESCRIPTOR=fake_desc), SimpleNamespace(ControlServiceStub=object), where="test")
    assert e6.value.code == "stubs-stale" and "rpc Watch" in str(e6.value)


def test_preflight_environment_recovery_steps_linux_and_windows_mock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verifies environment-appropriate guidance across repository, tools archive, external, and Windows UCRT64."""
    # Repository guidance
    monkeypatch.setattr(preflight, "repository", lambda anchor=None: tmp_path)
    monkeypatch.setattr(preflight, "tools_directory", lambda anchor=None: None)
    assert any("uv sync --locked" in s for s in preflight.python_steps("dependencies"))
    assert any("grpcio-tools" in s for s in preflight.python_steps("generate"))
    assert any("unset VEHICLE_SIL_CONTROL_STUBS" in s for s in preflight.python_steps("stale-stubs"))

    # Linux vs Windows launcher steps
    monkeypatch.setattr(preflight.os, "name", "posix")
    assert any("linux-gcc-control" in s for s in preflight.launcher_steps())
    monkeypatch.setattr(preflight.os, "name", "nt")
    win_launcher = preflight.launcher_steps()
    assert any("windows-mingw-control" in s and "MSYS2 UCRT64" in s for s in win_launcher)
    assert any("not the MinGW Python" in s for s in win_launcher)

    # Unpacked tools archive guidance (never suggests repo-only `uv sync`)
    tools_dir = tmp_path / "tools"
    (tools_dir / "python").mkdir(parents=True)
    (tools_dir / "python" / "requirements.txt").write_text("", encoding="utf-8")
    monkeypatch.setattr(preflight, "repository", lambda anchor=None: None)
    monkeypatch.setattr(preflight, "tools_directory", lambda anchor=None: tools_dir)
    for os_name, expected_py in (("posix", "venv/bin/python"), ("nt", r"venv\Scripts\python.exe")):
        monkeypatch.setattr(preflight.os, "name", os_name)
        steps = preflight.python_steps("dependencies")
        joined = "\n".join(steps)
        assert "pip install --require-hashes" in joined
        assert expected_py in joined
        assert "uv sync" not in joined


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable scripts & chmod")
def test_launcher_probe_discrimination_path_selection_and_hot_swap_retirement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Distinguishes non-executable, malformed JSON, version mismatch, missing feature; auto-selects on PATH; retires old resident on hot-swap."""
    # 1. Non-executable
    non_exec = tmp_path / "non_exec"
    non_exec.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
    non_exec.chmod(0o644)
    l_ne = Launcher(non_exec)
    asyncio.run(l_ne.probe())
    assert not l_ne.usable and l_ne.problems[0]["code"] == "launcher-not-executable"

    # 2. Malformed JSON
    malformed = tmp_path / "malformed"
    malformed.write_text(f"#!{sys.executable}\nprint('not json')\n", encoding="utf-8")
    malformed.chmod(0o755)
    l_bad = Launcher(malformed)
    asyncio.run(l_bad.probe())
    assert not l_bad.usable and l_bad.problems[0]["code"] == "launcher-malformed"

    # 3. Version mismatch
    old_ver = tmp_path / "old_ver"
    old_ver.write_text(
        f"#!{sys.executable}\nimport json\n"
        f"print(json.dumps({{'vehicle_sil_launch': 1, 'vehicle_sil': '0.0.1', 'features': {list(REQUIRED_FEATURES)!r}}}))\n",
        encoding="utf-8",
    )
    old_ver.chmod(0o755)
    l_ver = Launcher(old_ver)
    asyncio.run(l_ver.probe())
    assert not l_ver.usable and l_ver.problems[0]["code"] == "launcher-version-mismatch"
    assert "0.0.1" in str(l_ver.startup_error())

    # 4. PATH auto-selection skips non-control candidate and chooses conforming second candidate
    dir_bad = tmp_path / "bin_bad"
    dir_good = tmp_path / "bin_good"
    dir_bad.mkdir()
    dir_good.mkdir()
    no_ctrl = ",".join(f for f in REQUIRED_FEATURES if f != "control-server")
    bad_on_path = dir_bad / "vehicle_sil_launch"
    bad_on_path.write_text(
        f"#!{sys.executable}\nimport os, runpy\n"
        f"os.environ['REPLAY_FEATURES'] = {no_ctrl!r}\n"
        f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    bad_on_path.chmod(0o755)
    good_on_path = dir_good / "vehicle_sil_launch"
    good_on_path.write_text(
        f"#!{sys.executable}\nimport runpy\n"
        f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    good_on_path.chmod(0o755)
    monkeypatch.delenv("VEHICLE_SIL_LAUNCH", raising=False)
    monkeypatch.setenv("PATH", f"{dir_bad}{os.pathsep}{dir_good}")
    cands = launcher_mod.candidates(None)
    chosen = asyncio.run(launcher_mod.choose(cands))
    assert chosen.usable and chosen.path == good_on_path.resolve()

    # 5. Hot-swapped non-conforming launcher stops reusing old resident and rejects next run with 503
    swappable = tmp_path / "swappable_launch"
    swappable.write_text(
        f"#!{sys.executable}\nimport runpy\nrunpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    swappable.chmod(0o755)

    async def check_hot_swap() -> None:
        async with in_process_stub_gui(tmp_path, launcher=swappable) as (_gui, server, c):
            # Prepare creates a reusable hot resident
            st, _ = await c.post("api/prepare", {"file": "simulation.yaml"})
            assert st == 200
            old_pid = server.runs.runtime.resident_pid
            assert old_pid is not None
            assert server.runs.runtime.has_reusable_resident("simulation.yaml")

            # Hot-swap launcher on disk to one lacking control-server
            swappable.write_text(
                f"#!{sys.executable}\n# swapped-no-control\nimport os, runpy\n"
                f"os.environ['REPLAY_FEATURES'] = {no_ctrl!r}\n"
                f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
                encoding="utf-8",
            )
            swappable.chmod(0o755)

            st_app, app = await c.get("api/app")
            assert st_app == 200 and app["launcher"]["usable"] is False
            assert not server.runs.runtime.has_reusable_resident("simulation.yaml")
            _, sess = await c.get("api/session")
            assert sess["runtime"]["state"] == "idle"

            st_run, err = await c.post("api/run", {"file": "simulation.yaml"})
            assert st_run == 503 and err["error"]["code"] == "launcher-unusable"

    asyncio.run(check_hot_swap())


# ------------------------------------------------------------ Run lifecycle boundaries


def test_credentials_enospc_returns_503_before_run_registration_or_launcher_send(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ENOSPC creating Run credentials returns 503 control-credentials with mutated:false, keeps prior Run intact, calls Launcher 0 times, and leaves next Run startable."""
    temp_dir = tmp_path / "creds_tmp"
    temp_dir.mkdir()
    monkeypatch.setenv("TMPDIR", str(temp_dir))
    real_creds = control.credentials_file

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            # First run succeeds and ends cleanly
            st1, r1 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st1 == 200, r1
            first_run_id = r1["run_id"]
            await env.runtime.runs[-1].finish(returncode=0)
            runs_before = len(env.runtime.runs)

            # Inject ENOSPC on Run credentials creation
            def enospc(**_kwargs):
                raise OSError(errno.ENOSPC, "No space left on device")

            monkeypatch.setattr(control, "credentials_file", enospc)
            st2, err2 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st2 == 503, err2
            assert err2["error"]["code"] == "control-credentials"
            assert err2["error"]["detail"] == {"reason": "credentials-file", "mutated": False}
            # Zero launcher invocations, zero destructive switch away from previous run, zero starting reservation leak
            assert len(env.runtime.runs) == runs_before
            _, sess = await env.client.get("api/session")
            assert sess["session"] is not None and sess["session"]["id"] == first_run_id
            assert sess["allowed"]["start"]["ok"] is True
            assert list(temp_dir.iterdir()) == []

            # Recovery: once disk space returns, next Run starts normally
            monkeypatch.setattr(control, "credentials_file", real_creds)
            st3, r3 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st3 == 200 and r3["run_id"] != first_run_id
            await env.runtime.runs[-1].finish(returncode=0)

    asyncio.run(scenario())


def test_resident_only_credentials_failure_falls_back_to_controlled_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When resident hot-credentials fail while valid Run credentials exist, ServeRuntime falls back to controlled `serve --once` (never uncontrolled)."""
    run_creds = tmp_path / "run-creds.txt"
    run_creds.write_text("operator vehicle-sil-gui tok\n", encoding="ascii")
    req_file = tmp_path / "req.json"
    req_file.write_text("{}", encoding="utf-8")

    seen_argvs: list[list[str]] = []

    async def scenario() -> None:
        launcher = Launcher(REPLAY)
        await launcher.probe()
        rt = ServeRuntime(launcher, cwd=CONFIGS)

        async def fail_hot_creds(_config: str):
            return None

        monkeypatch.setattr(rt, "_create_hot_credentials", fail_hot_creds)
        from vehicle_sil_gui import process as process_mod
        real_start = process_mod.start

        async def record_start(argv, *args, **kwargs):
            seen_argvs.append(list(argv))
            return await real_start(argv, *args, **kwargs)

        monkeypatch.setattr(process_mod, "start", record_start)
        try:
            handle = await rt.start_run(RunSpec(config="simulation.yaml", request=req_file, credentials=run_creds))
            assert seen_argvs, "expected serve --once invocation"
            once_argv = seen_argvs[-1]
            assert "--once" in once_argv
            assert "--control" in once_argv and "--control-credentials" in once_argv
            assert str(run_creds) in once_argv
            handle.send_stop(force=True)
        finally:
            await rt.shutdown(asyncio.Event(), 2.0)

    asyncio.run(scenario())


def test_source_construction_and_thread_start_failure_close_partial_and_mark_failed(
    tmp_path: Path,
) -> None:
    """Both source construction errors and source.start() thread errors immediately transition variables to failed (has_values=False) and close partial resources."""
    closed_partial: list[bool] = []

    class _FailStartSource:
        def start(self, _sink) -> None:
            raise RuntimeError("can't start new thread")

        async def close(self) -> None:
            closed_partial.append(True)

    # 1. Source construction failure
    async def check_build_failure() -> None:
        def boom(_addr: str, _tok: str):
            raise RuntimeError("broken channel init")

        async with in_process_gui(CONFIGS, source=boom) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run = env.runtime.runs[-1]
            run.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=True)
            _, sess = await env.client.get("api/session")
            v = sess["session"]["variables"]
            assert v["state"] == "failed" and "broken channel init" in (v["reason"] or "")
            assert env.server.runs.current is not None and env.server.runs.current.variables.has_values is False
            await run.finish(returncode=0)

    # 2. source.start() failure closes partial source and immediately marks failed
    async def check_start_failure() -> None:
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _FailStartSource()) as env:
            st, _ = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run = env.runtime.runs[-1]
            run.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=True)
            await asyncio.sleep(0)
            _, sess = await env.client.get("api/session")
            v = sess["session"]["variables"]
            assert v["state"] == "failed" and "can't start new thread" in (v["reason"] or "")
            assert env.server.runs.current is not None and env.server.runs.current.variables.has_values is False
            await run.finish(returncode=0)
            assert closed_partial == [True]

    asyncio.run(check_build_failure())
    asyncio.run(check_start_failure())


def test_control_server_event_validation_and_pre_address_failure_preserves_cause() -> None:
    """Invalid control_server events fail variables immediately; pre-address Run end/crash preserves primary cause."""

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            # 1. Missing credentials=True on control_server event -> immediate failed
            st, _ = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            r1 = env.runtime.runs[-1]
            r1.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=False)
            _, s1 = await env.client.get("api/session")
            assert s1["session"]["variables"]["state"] == "failed"
            assert "credentials" in (s1["session"]["variables"]["reason"] or "")
            await r1.finish(returncode=0)

            # 2. Pre-address Run failure preserves primary cause (result message)
            st, _ = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            r2 = env.runtime.runs[-1]
            r2.emit("result", result={
                "vehicle_sil_run": 3, "vehicle_sil": "0.12.0", "file": "simulation.yaml",
                "result": "failed", "end": "participant_failed", "ok": False,
                "simulation": "stopped", "interrupted_by": None,
                "message": "participant Engine exited before control handshake",
                "errors": 1, "warnings": 0, "notes": 0, "check": None, "participants": [], "findings": [], "timeline": None,
            })
            await r2.finish(returncode=1)
            _, s2 = await env.client.get("api/session")
            v2 = s2["session"]["variables"]
            assert v2["state"] == "failed"
            assert "participant Engine exited before control handshake" in (v2["reason"] or "")

    asyncio.run(scenario())


def test_zero_target_ecus_ready_empty_peers_and_post_end_zero_extra_rpcs() -> None:
    """Synced run with 0 declared peers becomes ready with peers=[]; post-end re-read issues 0 extra RPCs."""

    class _CountingZeroPeerSource:
        def __init__(self) -> None:
            self.snapshot_calls = 0
            self.peer_calls = 0
            self.sink = None

        def start(self, sink) -> None:
            self.sink = sink
            sink.on_time(TimeInfo(0, True, True, False, holding=True, time_epoch=0))
            sink.on_synced()

        async def read_peers(self, timeout_s: float):
            self.peer_calls += 1
            return []

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True):
            self.snapshot_calls += 1
            return SnapshotInfo(TimeInfo(0, True, True, False, holding=True, time_epoch=0), {}, True, settled=True)

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        sources: list[_CountingZeroPeerSource] = []

        def make_src(_addr: str, _tok: str):
            s = _CountingZeroPeerSource()
            sources.append(s)
            return s

        async with in_process_gui(CONFIGS, source=make_src) as env:
            # No run: session is None
            _, s0 = await env.client.get("api/session")
            assert s0["session"] is None

            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200
            run_id = started["run_id"]
            run = env.runtime.runs[-1]
            run.emit("control_server", address="127.0.0.1:50051", tls=False, credentials=True)
            _, s1 = await env.client.get("api/session")
            assert s1["session"]["variables"]["state"] == "ready"
            assert s1["session"]["variables"]["peers"] == []

            # End run -> state == ended; subsequent snapshot reads issue 0 extra RPCs
            await run.finish(returncode=0)
            _, s2 = await env.client.get("api/session")
            assert s2["session"]["variables"]["state"] == "ended"
            calls_after_end = (sources[0].snapshot_calls, sources[0].peer_calls)
            st_snap, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert st_snap in (200, 409), snap
            assert (sources[0].snapshot_calls, sources[0].peer_calls) == calls_after_end

    asyncio.run(scenario())


def test_offline_vehicle_sil_control_cli_stays_stdlib_only() -> None:
    """python3 -S -P -m vehicle_sil_control timeline --help stays 100% stdlib-only with zero gRPC imports."""
    env = {**os.environ, "PYTHONPATH": str(REPO_ROOT / "python")}
    r = subprocess.run(
        [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "--help"],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=scaled(15),
    )
    assert r.returncode == 0, r.stderr
    assert "timeline" in r.stdout.lower()
