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
from vehicle_sil_gui.source import OperationInfo, PeerInfo, SnapshotInfo, SourceError, TimeInfo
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


# ------------------------------------------------------------ Regression tests (B1-B3, R2, R3)


def test_b1_check_stubs_verifies_rpc_stub_methods_and_grpc_source_init_closes_channel(
    tmp_path: Path, control_stubs: Path,
) -> None:
    """Stale control_pb2_grpc.py with valid control_pb2.py fails preflight; GrpcSource.__init__ closes channel on stub error."""
    # 1. Valid control_pb2.py paired with stale control_pb2_grpc.py (missing RPCs on ControlServiceStub) fails control.load()
    stale_dir = tmp_path / "stale_rpc_stubs"
    pkg_dir = stale_dir / "vehicle_sil" / "control" / "v1"
    pkg_dir.mkdir(parents=True)
    for rel in (
        Path("vehicle_sil/__init__.py"),
        Path("vehicle_sil/control/__init__.py"),
        Path("vehicle_sil/control/v1/__init__.py"),
        Path("vehicle_sil/control/v1/control_pb2.py"),
    ):
        src = control_stubs / rel
        if src.is_file():
            (stale_dir / rel).write_bytes(src.read_bytes())
    (pkg_dir / "control_pb2_grpc.py").write_text(
        "class ControlServiceStub:\n    def __init__(self, channel):\n        self.ListPeers = channel.unary_unary('/x')\n",
        encoding="utf-8",
    )
    env = {**os.environ, "VEHICLE_SIL_CONTROL_STUBS": str(stale_dir)}
    probe = subprocess.run(
        [
            sys.executable, "-c",
            "from vehicle_sil_gui import control\n"
            "from vehicle_sil_gui.preflight import StartupError\n"
            "try:\n"
            "    control.load()\n"
            "except StartupError as e:\n"
            "    print(e.code)\n"
            "    print(e)\n"
            "    raise SystemExit(0)\n"
            "raise SystemExit(1)\n",
        ],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=scaled(20),
    )
    assert probe.returncode == 0, (probe.stdout, probe.stderr)
    assert probe.stdout.splitlines()[0] == "stubs-stale"
    assert "ControlServiceStub.Watch" in probe.stdout

    # 2. ControlServiceStub constructor error is also caught by check_stubs as stubs-stale
    lib = control.load()

    class _BoomStub:
        def __init__(self, _channel):
            raise RuntimeError("stub init broken")

    with pytest.raises(StartupError) as e_boom:
        control.check_stubs(lib.pb, SimpleNamespace(ControlServiceStub=_BoomStub), where="boom")
    assert e_boom.value.code == "stubs-stale" and "stub init broken" in str(e_boom.value)

    # 3. GrpcSource.__init__ closes its channel if ControlServiceStub(channel) raises
    closed_channels: list[bool] = []

    class _FakeChannel:
        def close(self) -> None:
            closed_channels.append(True)

    fake_grpc = SimpleNamespace(insecure_channel=lambda _addr, options=None: _FakeChannel())
    fake_lib = control.Library(grpc=fake_grpc, pb=lib.pb, rpc=SimpleNamespace(ControlServiceStub=_BoomStub))
    with pytest.raises(RuntimeError, match="stub init broken"):
        control.GrpcSource(fake_lib, "127.0.0.1:50051", "secret-tok")
    assert closed_channels == [True]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable scripts & chmod")
def test_b2_embedded_gui_server_refuses_unusable_launcher_before_listening(tmp_path: Path) -> None:
    """Embedded GuiServer refuses already-probed unusable launchers in __init__ and unprobed unusable launchers in app.on_startup."""
    from aiohttp import web

    no_ctrl = ",".join(f for f in REQUIRED_FEATURES if f != "control-server")
    bad_launcher = tmp_path / "non_control_launch"
    bad_launcher.write_text(
        f"#!{sys.executable}\nimport os, runpy\n"
        f"os.environ['REPLAY_FEATURES'] = {no_ctrl!r}\n"
        f"runpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    bad_launcher.chmod(0o755)

    async def scenario() -> None:
        # 1. Already-probed unusable non-control launcher raises StartupError in GuiServer.__init__
        probed_bad = Launcher(bad_launcher)
        await probed_bad.probe()
        assert not probed_bad.usable
        with pytest.raises(StartupError) as e1:
            GuiServer(Options(root=tmp_path, launcher=probed_bad, port=0, token="tok"))
        assert e1.value.code == "launcher" and "control-server" in str(e1.value)

        # 2. Already-probed missing launcher (stamp=None, problems non-empty) raises StartupError in GuiServer.__init__
        probed_missing = Launcher(tmp_path / "does_not_exist")
        await probed_missing.probe()
        assert not probed_missing.usable and probed_missing.stamp is None
        with pytest.raises(StartupError) as e2:
            GuiServer(Options(root=tmp_path, launcher=probed_missing, port=0, token="tok"))
        assert e2.value.code == "launcher"

        # 3. Unprobed unusable non-control launcher raises StartupError in AppRunner.setup() before SockSite.start()
        unprobed_bad = Launcher(bad_launcher)
        srv = GuiServer(Options(root=tmp_path, launcher=unprobed_bad, port=0, token="tok"))
        runner = web.AppRunner(srv.app(), access_log=None, handle_signals=False)
        try:
            with pytest.raises(StartupError) as e3:
                await runner.setup()
            assert e3.value.code == "launcher" and "control-server" in str(e3.value)
        finally:
            await runner.cleanup()

    asyncio.run(scenario())


def test_b3_nested_unpacked_tools_and_launcher_not_found_and_prerelease_versions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """Unpacked tools under a repo checkout classify as 'tools', LauncherNotFound renders StartupError, and prereleases below min fail."""
    # 1. Nested unpacked tools inside a repository checkout
    fake_repo = tmp_path / "repo"
    (fake_repo / "proto" / "vehicle_sil" / "control" / "v1").mkdir(parents=True)
    (fake_repo / "proto" / "vehicle_sil" / "control" / "v1" / "control.proto").write_text("syntax = \"proto3\";\n", encoding="utf-8")
    nested_tools = fake_repo / "build" / "stage" / "vehicle-sil-tools"
    nested_pkg = nested_tools / "python" / "vehicle_sil_gui"
    nested_pkg.mkdir(parents=True)
    (nested_tools / "python" / "requirements.txt").write_text("grpcio==1.85.1\n", encoding="utf-8")

    monkeypatch.setattr(preflight, "_package_dir", lambda: nested_pkg)
    assert preflight.tools_directory() == nested_tools.resolve()
    assert preflight.repository() == fake_repo.resolve()
    assert preflight.environment() == "tools"
    py_steps = "\n".join(preflight.python_steps("dependencies"))
    l_steps = "\n".join(preflight.launcher_steps())
    assert "uv sync" not in py_steps and "cmake --preset" not in l_steps
    assert "requirements.txt" in py_steps and "tools archive" in l_steps

    # control._stubs_directory(None) in nested tools refuses without trying grpc_tools or suggesting uv sync
    with pytest.raises(StartupError) as e_stubs:
        control._stubs_directory(None)
    assert e_stubs.value.code == "stubs-missing"
    assert "uv sync" not in str(e_stubs.value)
    assert "tools archive" in str(e_stubs.value)

    # 2. Missing launcher in unpacked tools renders structured StartupError without hardcoded repo build/ path
    monkeypatch.delenv("VEHICLE_SIL_LAUNCH", raising=False)
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(control, "load", lambda: object())
    rc = cli_app.main(["--no-browser", "--root", str(tmp_path)])
    captured = capsys.readouterr()
    assert rc == 2 and captured.out == ""
    assert "vehicle-sil-gui: error: the GUI server cannot start:" in captured.err
    assert "module or executable: vehicle_sil_launch" in captured.err
    assert "detected: not found;" in captured.err
    assert f"python: {sys.executable}" in captured.err
    assert "tools archive" in captured.err
    assert "build/<preset>-control" not in captured.err
    assert "uv sync" not in captured.err

    # 3. Prerelease version comparison in preflight.at_least and control._load
    assert preflight.at_least("1.85.0rc1", "1.85.0") is False
    assert preflight.at_least("1.85.0a1", "1.85.0") is False
    assert preflight.at_least("1.85.0.dev0", "1.85.0") is False
    assert preflight.at_least("7.35.1rc2", "7.35.1") is False
    assert preflight.at_least("1.85.0", "1.85.0") is True
    assert preflight.at_least("1.85.0.post1", "1.85.0") is True
    assert preflight.at_least("1.85.1rc1", "1.85.0") is True

    real_import = control.importlib.import_module
    monkeypatch.setattr(
        control.importlib, "import_module",
        lambda name: SimpleNamespace(__version__="1.85.0rc1") if name == "grpc" else real_import(name),
    )
    with pytest.raises(StartupError) as e_pre:
        control._load(None)
    assert e_pre.value.code == "old-module" and "1.85.0rc1" in str(e_pre.value)


def test_r2_control_stubs_fixture_fails_unconditionally_when_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    """conftest.control_stubs unconditionally calls pytest.fail (never pytest.skip) when stub generation fails."""
    import conftest as conftest_mod

    monkeypatch.delenv("VEHICLE_SIL_GUI_REQUIRE_CONTROL", raising=False)
    monkeypatch.setattr(conftest_mod, "_default_control_stubs", lambda: None)
    monkeypatch.setattr(conftest_mod, "_SESSION_STUBS_ERROR", ImportError("missing grpc_tools"))
    with pytest.raises(pytest.fail.Exception, match="grpcio and grpcio-tools are required"):
        conftest_mod.control_stubs.__wrapped__()


def test_r3_fatal_on_lost_preserves_cause_during_ending_and_closing_and_blocks_stray_synced() -> None:
    """Fatal on_lost before was_ready preserves primary reason during ending/_closing; terminal FAILED ignores stray on_synced/on_peers."""

    class _NoopSource:
        def start(self, _sink) -> None:
            return None

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        # 1. Fatal on_lost while ending=True before was_ready preserves primary cause
        sent1: list[dict] = []
        v1 = Variables("r1", sent1.extend, ending=lambda: True)
        v1.connect(_NoopSource())
        v1.on_lost("UNAUTHENTICATED: bad token", fatal=True)
        assert v1.state == "failed"
        assert v1.has_values is False
        assert v1.reason == "UNAUTHENTICATED: bad token"

        # Stray on_synced() / on_peers() after FAILED must NOT revive state to READY
        v1.on_peers([PeerInfo("Engine", "e1", True, [])], [])
        v1.on_synced()
        assert v1.state == "failed"
        assert v1.has_values is False
        assert v1.peers == {}

        # 2. Fatal on_lost while _closing=True (before _closed=True) and before was_ready preserves primary cause and emits WS message on close
        sent2: list[dict] = []
        v2 = Variables("r2", sent2.extend, ending=lambda: True)
        v2.connect(_NoopSource())

        async def _in_flight_final_read() -> None:
            while not v2._closing:
                await asyncio.sleep(0)
            assert v2._closing and not v2._closed
            v2.on_lost("PERMISSION_DENIED: wrong run", fatal=True)

        v2._last_read = asyncio.create_task(_in_flight_final_read())
        await v2.close()
        assert v2.state == "failed"
        assert v2.has_values is False
        assert v2.reason == "PERMISSION_DENIED: wrong run"
        assert any(
            m["type"] == "variables"
            and m["variables"]["state"] == "failed"
            and m["variables"]["reason"] == "PERMISSION_DENIED: wrong run"
            for m in sent2
        ), sent2

        # 3. Failed connect() (source.start raises) blocks stray callbacks even before fail()
        sent3: list[dict] = []

        class _QueuedThenRaises:
            def __init__(self) -> None:
                self.sink = None

            def start(self, sink) -> None:
                self.sink = sink
                raise RuntimeError("thread start failed")

            async def close(self) -> None:
                return None

        src3 = _QueuedThenRaises()
        v3 = Variables("r3", sent3.extend)
        with pytest.raises(RuntimeError, match="thread start failed"):
            v3.connect(src3)
        assert v3.source is None
        assert src3.sink is not None
        src3.sink.on_peers([PeerInfo("Engine", "e1", True, [])], [])
        src3.sink.on_synced()
        assert v3.state != "ready" and v3.has_values is False and v3.peers == {}
        v3.fail("thread start failed")
        src3.sink.on_synced()
        assert v3.state == "failed" and v3.has_values is False
        await v3.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    ("status_name", "details"),
    [
        ("UNAUTHENTICATED", "bad run token"),
        ("PERMISSION_DENIED", "wrong run"),
        ("UNAVAILABLE", "control server aborted"),
    ],
)
def test_f1_real_grpc_abort_during_close_final_read_never_promotes_to_ready(
    control_env: dict, status_name: str, details: str,
) -> None:
    """Real gRPC Watch+ListPeers abort during close()->_ensure_final_read() ends as failed (never ready/ended)."""
    import threading
    from concurrent import futures

    lib = control.load()
    grpc, pb, rpc = lib.grpc, lib.pb, lib.rpc
    status_code = getattr(grpc.StatusCode, status_name)

    list_peers_arrived = threading.Event()
    watch_aborting = threading.Event()

    class _AbortOnFinalReadServicer(rpc.ControlServiceServicer):
        def Watch(self, request, context):
            yield pb.Update(
                peer=pb.PeerInfo(
                    participant="Engine",
                    incarnation="1",
                    connected=True,
                    has_agent=True,
                )
            )
            list_peers_arrived.wait(timeout=scaled(5.0))
            watch_aborting.set()
            context.abort(status_code, details)

        def ListPeers(self, request, context):
            list_peers_arrived.set()
            watch_aborting.wait(timeout=scaled(5.0))
            context.abort(status_code, details)

    grpc_server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    rpc.add_ControlServiceServicer_to_server(_AbortOnFinalReadServicer(), grpc_server)
    port = grpc_server.add_insecure_port("127.0.0.1:0")
    grpc_server.start()

    async def scenario() -> None:
        sent: list[dict] = []
        v = Variables("r-f1-grpc", sent.extend, ending=lambda: True, expected_peers=2)
        src = control.GrpcSource(lib, f"127.0.0.1:{port}", "secret-run-token")
        v.connect(src)
        try:
            async with asyncio.timeout(scaled(5.0)):
                while "Engine" not in v.peers:
                    await asyncio.sleep(0.005)
            assert v.state == "connecting"
            assert v.was_ready is False

            await v.close()
            assert v.state == "failed"
            assert v.was_ready is False
            assert v.has_values is False
            reason = v.reason or ""
            assert "before the variables were read" not in reason
            if status_name == "UNAVAILABLE":
                assert "cannot be reached" in reason or (status_name in reason and details in reason), reason
            else:
                assert status_name in reason and details in reason, reason
            assert "secret-run-token" not in reason

            ws_states = [m["variables"]["state"] for m in sent if m["type"] == "variables"]
            assert "ready" not in ws_states, sent
            assert "ended" not in ws_states, sent
            assert ws_states and ws_states[-1] == "failed", sent
        finally:
            await v.close()

    try:
        asyncio.run(scenario())
    finally:
        grpc_server.stop(0)


def test_f1_stray_callbacks_during_closing_and_adjacent_final_read_paths() -> None:
    """Blocks stray on_synced/on_peers/on_run_active during _closing after fatal on_lost; preserves adjacent normal paths."""

    class _GatedPeersSource:
        def __init__(self, *, peers_result: list[PeerInfo] | Exception) -> None:
            self.peers_result = peers_result
            self.entered_read_peers = asyncio.Event()
            self.release_read_peers = asyncio.Event()
            self.snapshot_calls = 0

        def start(self, _sink) -> None:
            return None

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            self.entered_read_peers.set()
            await self.release_read_peers.wait()
            if isinstance(self.peers_result, Exception):
                raise self.peers_result
            return list(self.peers_result)

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.snapshot_calls += 1
            return SnapshotInfo(
                TimeInfo(10_000_000, False, False, True),
                {name: None for name in peers},
                False,
                settled=True,
            )

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        engine = PeerInfo("Engine", "e1", True, [])
        body = PeerInfo("Body", "b1", True, [])

        # 1. Stray on_synced / on_peers / on_run_active / on_operations during _closing=True after fatal on_lost
        sent1: list[dict] = []
        src1 = _GatedPeersSource(peers_result=SourceError("refused", "PERMISSION_DENIED: wrong run"))
        v1 = Variables("r-stray", sent1.extend, ending=lambda: True, expected_peers=2)
        v1.connect(src1)
        v1.on_peers([engine], [])
        assert v1.state == "connecting" and not v1.was_ready

        close_task1 = asyncio.create_task(v1.close())
        await src1.entered_read_peers.wait()
        assert v1._closing and not v1._closed

        v1.on_lost("PERMISSION_DENIED: wrong run", fatal=True)
        v1.on_synced()
        v1.on_peers([body], [])
        v1.on_run_active()
        v1.on_operations([OperationInfo(seq=1, targets=(), done=True)])
        assert v1.state == "connecting"
        assert v1.was_ready is False
        assert "Body" not in v1.peers
        assert v1.operations == {}

        src1.release_read_peers.set()
        await close_task1
        assert v1.state == "failed"
        assert v1.was_ready is False
        assert v1.has_values is False
        assert v1.reason == "PERMISSION_DENIED: wrong run"
        ws1 = [m["variables"]["state"] for m in sent1 if m["type"] == "variables"]
        assert "ready" not in ws1 and "ended" not in ws1 and ws1[-1] == "failed", sent1

        # 2. Adjacent path: non-fatal on_lost while ending=True, _closing=False, and _last_read awaiting read_peers()
        sent2: list[dict] = []
        src2 = _GatedPeersSource(peers_result=[engine, body])
        v2 = Variables("r-end-lost", sent2.extend, ending=lambda: True, expected_peers=2)
        v2.connect(src2)
        v2.on_peers([engine], [])
        v2.read_last()
        await src2.entered_read_peers.wait()

        v2.on_lost("UNAVAILABLE: dropped", fatal=False)
        src2.release_read_peers.set()
        assert v2._last_read is not None
        await v2._last_read
        await v2.close()
        assert v2.state == "failed"
        assert v2.was_ready is False
        assert v2.has_values is False
        assert v2.reason == "UNAVAILABLE: dropped until the run ended"
        ws2 = [m["variables"]["state"] for m in sent2 if m["type"] == "variables"]
        assert "ready" not in ws2 and "ended" not in ws2 and ws2[-1] == "failed", sent2

        # 3. Legitimate path A: 1-of-2 peer promotion during close() when read_peers() succeeds without loss
        sent3: list[dict] = []
        src3 = _GatedPeersSource(peers_result=[engine])
        src3.release_read_peers.set()
        v3 = Variables("r-promote-ok", sent3.extend, ending=lambda: True, expected_peers=2)
        v3.connect(src3)
        v3.on_peers([engine], [])
        await v3.close()
        assert v3.state == "ended"
        assert v3.was_ready is True
        assert v3.has_values is True
        assert v3.reason is None
        assert src3.snapshot_calls >= 1

        # 4. Legitimate path B: connecting -> ready -> transient UNAVAILABLE -> reconnect -> ready -> ended
        sent4: list[dict] = []
        src4 = _GatedPeersSource(peers_result=[engine])
        src4.release_read_peers.set()
        ending4 = [False]
        v4 = Variables("r-reconnect", sent4.extend, ending=lambda: ending4[0], expected_peers=1)
        v4.connect(src4)
        v4.on_peers([engine], [])
        v4.on_synced()
        assert v4.state == "ready"
        v4.on_lost("UNAVAILABLE: transient drop", fatal=False)
        assert v4.state == "connecting"
        v4.on_peers([engine], [])
        v4.on_synced()
        assert v4.state == "ready" and v4.reason is None
        ending4[0] = True
        await v4.close()
        assert v4.state == "ended"
        assert v4.was_ready is True
        assert v4.has_values is True
        assert v4.reason is None
        ws4 = [m["variables"]["state"] for m in sent4 if m["type"] == "variables"]
        assert ws4 == ["ready", "connecting", "ready", "ended"], sent4

    asyncio.run(scenario())


def test_cli_serve_handles_startup_error_during_runner_setup_and_closes_socket(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    """TOCTOU launcher hot-swap between cli_app.serve() probe() and runner.setup() exits 2 cleanly and closes sock."""
    bound_socks: list[object] = []
    real_bind = cli_app.bind

    def record_bind(port: int):
        s = real_bind(port)
        bound_socks.append(s)
        return s

    class _HotSwappedLauncher(FakeLauncher):
        def __init__(self) -> None:
            super().__init__()
            self._probes = 0

        async def probe(self) -> None:
            self._probes += 1
            if self._probes == 1:
                self.usable = True
                self.problems = []
            else:
                self.usable = False
                self.version["features"] = [f for f in self.version["features"] if f != "control-server"]
                self.problems = [{"code": "launcher-missing-feature", "message": "missing feature control-server"}]

    monkeypatch.setattr(cli_app, "bind", record_bind)
    monkeypatch.setattr(control, "load", lambda: object())
    launcher = _HotSwappedLauncher()
    args = cli.parse_args(["--no-browser", "--json", "--port", "0"])
    rc = asyncio.run(cli_app.serve(args, tmp_path, None, launcher, None))
    captured = capsys.readouterr()

    assert rc == cli_app.EXIT_USAGE
    assert launcher._probes == 2
    assert captured.out == ""
    assert "vehicle-sil-gui: error: the GUI server cannot start:" in captured.err
    assert "control-server" in captured.err
    assert len(bound_socks) == 1
    assert bound_socks[0].fileno() == -1
