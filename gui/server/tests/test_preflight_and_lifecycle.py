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
    with monkeypatch.context() as m:
        m.setattr(preflight.os, "name", "posix")
        assert any("linux-gcc-control" in s for s in preflight.launcher_steps())
    with monkeypatch.context() as m:
        m.setattr(preflight.os, "name", "nt")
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
        with monkeypatch.context() as m:
            m.setattr(preflight.os, "name", os_name)
            steps = preflight.python_steps("dependencies")
        joined = "\n".join(steps)
        assert "pip install --require-hashes" in joined
        assert expected_py in joined
        assert "uv sync" not in joined


def test_import_failure_pythonhome_conflict_present_and_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """import_failure() adds PYTHONHOME mismatch guidance only when evidence confirms conflict,
    never merely because PYTHONHOME is set, and preserves genuine wheel/DLL/ABI diagnostics."""
    py314_home = tmp_path / "cpython-3.14.2"
    py313_home = tmp_path / "cpython-3.13.11"
    (py314_home / "bin").mkdir(parents=True)
    (py314_home / "lib" / "python3.14").mkdir(parents=True)
    (py314_home / "lib" / "python3.14" / "os.py").write_text("", encoding="utf-8")
    (py313_home / "bin").mkdir(parents=True)
    (py313_home / "lib" / "python3.13").mkdir(parents=True)
    (py313_home / "lib" / "python3.13" / "os.py").write_text("", encoding="utf-8")
    py314_exe = py314_home / "bin" / "python3"
    py314_exe.write_text("", encoding="utf-8")

    # Venv pointing to py314_home via pyvenv.cfg
    venv_dir = tmp_path / ".venv"
    (venv_dir / "Scripts").mkdir(parents=True)
    venv_exe = venv_dir / "Scripts" / "python.exe"
    venv_exe.write_text("", encoding="utf-8")
    (venv_dir / "pyvenv.cfg").write_text(f"home = {py314_home}\n", encoding="utf-8")

    # 1. Conflict ABSENT: PYTHONHOME unset -> standard wheel/DLL/ABI diagnostic, zero PYTHONHOME mention
    monkeypatch.delenv("PYTHONHOME", raising=False)
    monkeypatch.setattr(preflight.sys, "executable", str(py314_exe))
    err_unset = preflight.import_failure(ImportError("DLL load failed while importing _socket", name="_socket"))
    assert err_unset.code == "module-load"
    assert "PYTHONHOME" not in str(err_unset)
    assert "wrong-ABI wheel" in str(err_unset)

    # 2. Conflict ABSENT: PYTHONHOME matches running Python's actual home (both direct & venv) -> NO false positive
    for exe in (py314_exe, venv_exe):
        monkeypatch.setattr(preflight.sys, "executable", str(exe))
        monkeypatch.setenv("PYTHONHOME", str(py314_home))
        err_match = preflight.import_failure(
            ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
        )
        assert err_match.code == "module-load"
        assert "PYTHONHOME" not in str(err_match)
        assert "wrong-ABI wheel" in str(err_match)

        err_sock_match = preflight.import_failure(ImportError("DLL load failed while importing _socket", name="_socket"))
        assert err_sock_match.code == "module-load"
        assert "PYTHONHOME" not in str(err_sock_match)

    # 3. Conflict PRESENT (direct stdlib mismatch): PYTHONHOME=3.13 while running 3.14 venv -> clear PYTHONHOME conflict
    monkeypatch.setattr(preflight, "environment", lambda: "repository")
    monkeypatch.setattr(preflight.sys, "executable", str(venv_exe))
    monkeypatch.setenv("PYTHONHOME", str(py313_home))
    for os_name, expected_cmd in (("nt", "Remove-Item Env:PYTHONHOME"), ("posix", "unset PYTHONHOME")):
        with monkeypatch.context() as m:
            m.setattr(preflight.os, "name", os_name)
            err_sock = preflight.import_failure(
                ImportError("DLL load failed while importing _socket", name="_socket")
            )
        rendered = str(err_sock)
        assert err_sock.code == "module-load"
        assert "PYTHONHOME" in rendered and str(py313_home) in rendered and str(py314_home) in rendered
        assert expected_cmd in rendered
        assert "wrong-ABI wheel" not in rendered

    # 4. Conflict PRESENT on stdlib ModuleNotFoundError (e.g. encodings) -> reports PYTHONHOME conflict
    err_enc = preflight.import_failure(ModuleNotFoundError("No module named 'encodings'", name="encodings"))
    assert err_enc.code == "module-load"
    assert "PYTHONHOME" in str(err_enc)

    # 5. Conflict PRESENT on third-party ModuleNotFoundError (aiohttp) -> stays missing-module (not hijacked)
    err_aio = preflight.import_failure(ModuleNotFoundError("No module named 'aiohttp'", name="aiohttp"))
    assert err_aio.code == "missing-module"
    assert "aiohttp" in str(err_aio)
    assert "PYTHONHOME" not in str(err_aio)

    # 6. Conflict PRESENT on third-party native load failure -> preserves wheel/DLL/ABI guidance AND notes PYTHONHOME
    err_grpc = preflight.import_failure(
        ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
    )
    rendered_grpc = str(err_grpc)
    assert err_grpc.code == "module-load"
    assert "wrong-ABI wheel" in rendered_grpc
    assert "PYTHONHOME" in rendered_grpc and str(py313_home) in rendered_grpc


def test_import_failure_uv_shim_webencodings_and_windows_mixed_case_pythonhome(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Covers uv Windows trampoline shim home detection, third-party *encodings* modules, and mixed-case PythonHome on nt."""
    # Realistic Windows CPython homes (Lib/os.py + python*.dll)
    py313_home = tmp_path / "uv" / "python" / "cpython-3.13.11-windows-x86_64-none"
    (py313_home / "Lib").mkdir(parents=True)
    (py313_home / "Lib" / "os.py").write_text("", encoding="utf-8")
    (py313_home / "python313.dll").write_text("", encoding="utf-8")
    py313_base_exe = py313_home / "python.exe"
    py313_base_exe.write_text("", encoding="utf-8")

    py314_home = tmp_path / "uv" / "python" / "cpython-3.14.2-windows-x86_64-none"
    (py314_home / "Lib").mkdir(parents=True)
    (py314_home / "Lib" / "os.py").write_text("", encoding="utf-8")
    (py314_home / "python314.dll").write_text("", encoding="utf-8")

    # uv trampoline shim under .local/bin without pyvenv.cfg (plus a decoy user site-packages without os.py)
    local_dir = tmp_path / ".local"
    (local_dir / "bin").mkdir(parents=True)
    (local_dir / "lib" / "python3.13" / "site-packages").mkdir(parents=True)
    shim_exe = local_dir / "bin" / "python3.13.exe"
    shim_exe.write_text("", encoding="utf-8")

    monkeypatch.setattr(preflight, "environment", lambda: "repository")
    monkeypatch.setattr(preflight.sys, "executable", str(shim_exe))
    monkeypatch.setattr(preflight.sys, "_base_executable", str(py313_base_exe), raising=False)

    # 1. uv shim derives actual base CPython home via sys._base_executable (never .local)
    assert preflight._interpreter_home() == str(py313_home.resolve())

    # 1a. Matching PYTHONHOME (as set by uv trampoline itself) -> zero false positive, wheel/DLL/ABI preserved
    monkeypatch.setenv("PYTHONHOME", str(py313_home))
    err_cygrpc_ok = preflight.import_failure(
        ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
    )
    assert err_cygrpc_ok.code == "module-load"
    assert "PYTHONHOME" not in str(err_cygrpc_ok)
    assert "wrong-ABI wheel" in str(err_cygrpc_ok)

    err_sock_ok = preflight.import_failure(
        ImportError("DLL load failed while importing _socket", name="_socket")
    )
    assert err_sock_ok.code == "module-load"
    assert "PYTHONHOME" not in str(err_sock_ok)
    assert "wrong-ABI wheel" in str(err_sock_ok)

    # 1b. Mismatched PYTHONHOME (3.14 home under 3.13 shim) -> conflict detected
    monkeypatch.setenv("PYTHONHOME", str(py314_home))
    err_sock_bad = preflight.import_failure(
        ImportError("DLL load failed while importing _socket", name="_socket")
    )
    assert err_sock_bad.code == "module-load"
    assert "PYTHONHOME" in str(err_sock_bad)
    assert str(py314_home) in str(err_sock_bad) and str(py313_home.resolve()) in str(err_sock_bad)

    err_cygrpc_bad = preflight.import_failure(
        ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
    )
    assert err_cygrpc_bad.code == "module-load"
    assert "wrong-ABI wheel" in str(err_cygrpc_bad)
    assert "PYTHONHOME" in str(err_cygrpc_bad) and str(py314_home) in str(err_cygrpc_bad)

    # 1c. Unknown non-Python executable with no valid _base_executable -> returns None, zero false positive
    unknown_bin = tmp_path / "custom" / "bin"
    unknown_bin.mkdir(parents=True)
    unknown_exe = unknown_bin / "wrapper.exe"
    unknown_exe.write_text("", encoding="utf-8")
    with monkeypatch.context() as m:
        m.setattr(preflight.sys, "executable", str(unknown_exe))
        m.setattr(preflight.sys, "_base_executable", None, raising=False)
        m.setenv("PYTHONHOME", str(py313_home))
        assert preflight._interpreter_home() is None
        err_unknown = preflight.import_failure(
            ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
        )
        assert err_unknown.code == "module-load"
        assert "PYTHONHOME" not in str(err_unknown)
        assert "wrong-ABI wheel" in str(err_unknown)

    # 2. Third-party ModuleNotFoundError whose name contains 'encodings' stays missing-module under mismatched PYTHONHOME
    monkeypatch.setenv("PYTHONHOME", str(py314_home))
    for pkg in ("webencodings", "my_encodings_pkg", "encodings_extra"):
        err_third_party = preflight.import_failure(
            ModuleNotFoundError(f"No module named {pkg!r}", name=pkg)
        )
        assert err_third_party.code == "missing-module", pkg
        assert pkg in str(err_third_party)
        assert "PYTHONHOME" not in str(err_third_party)

    # Real stdlib encodings errors remain detected as PYTHONHOME conflicts
    for real_exc in (
        ModuleNotFoundError("No module named 'encodings'", name="encodings"),
        ModuleNotFoundError("No module named 'encodings'"),
        ImportError("init_fs_encoding: failed to get the Python codec of the filesystem encoding"),
    ):
        err_real_enc = preflight.import_failure(real_exc)
        assert err_real_enc.code == "module-load", repr(real_exc)
        assert "PYTHONHOME" in str(err_real_enc)

    # 3. Mixed-case PythonHome on mocked os.name == "nt" (uses plain dict to preserve mixed case on Windows too)
    base_env = {k: v for k, v in os.environ.items() if k.upper() != "PYTHONHOME"}
    with monkeypatch.context() as m:
        m.setattr(preflight.os, "name", "nt")
        m.setattr(preflight.os, "environ", {**base_env, "PythonHome": str(py314_home)})
        assert preflight._read_env_ci("PYTHONHOME") == str(py314_home)
        err_mixed_bad = preflight.import_failure(
            ImportError("DLL load failed while importing _socket", name="_socket")
        )
        rendered_mixed = str(err_mixed_bad)
        assert err_mixed_bad.code == "module-load"
        assert "PYTHONHOME" in rendered_mixed and str(py314_home) in rendered_mixed
        assert "Remove-Item Env:PYTHONHOME" in rendered_mixed

        m.setattr(preflight.os, "environ", {**base_env, "PythonHome": str(py313_home)})
        err_mixed_ok = preflight.import_failure(
            ImportError("DLL load failed while importing cygrpc", name="grpc._cython.cygrpc")
        )
        assert err_mixed_ok.code == "module-load"
        assert "PYTHONHOME" not in str(err_mixed_ok)
        assert "wrong-ABI wheel" in str(err_mixed_ok)


def test_import_failure_external_native_error_preserves_wheel_dll_guidance_regardless_of_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """External native ImportError keeps wheel/ABI/DLL guidance even when exc.path lies inside mismatched PYTHONHOME."""
    py314_home = tmp_path / "cpython-3.14.2"
    py313_home = tmp_path / "cpython-3.13.11"
    for home in (py314_home, py313_home):
        (home / "Lib" / "site-packages" / "aiohttp").mkdir(parents=True)
        (home / "Lib" / "os.py").write_text("", encoding="utf-8")
        (home / "DLLs").mkdir(parents=True)
    exe314 = py314_home / "python.exe"
    exe314.write_text("", encoding="utf-8")

    monkeypatch.setattr(preflight, "environment", lambda: "repository")
    monkeypatch.setattr(preflight.sys, "executable", str(exe314))
    monkeypatch.setattr(preflight.sys, "_base_executable", str(exe314), raising=False)
    monkeypatch.setenv("PYTHONHOME", str(py313_home))

    inside_path = str(py313_home / "Lib" / "site-packages" / "aiohttp" / "_http_parser.pyd")
    outside_path = str(tmp_path / "venv" / "Lib" / "site-packages" / "aiohttp" / "_http_parser.pyd")

    # 1. External native ImportError inside vs outside PYTHONHOME -> both keep wheel/ABI/DLL guidance AND co-report PYTHONHOME
    for label, mod_path in (("inside_pythonhome", inside_path), ("outside_pythonhome", outside_path)):
        err = preflight.import_failure(
            ImportError(
                "DLL load failed while importing _http_parser",
                name="aiohttp._http_parser",
                path=mod_path,
            )
        )
        rendered = str(err)
        assert err.code == "module-load", label
        assert "wrong-ABI wheel" in rendered, (label, rendered)
        assert "native library (DLL)" in rendered, (label, rendered)
        assert "PYTHONHOME" in rendered and str(py313_home) in rendered and str(py314_home) in rendered, (label, rendered)

    # 2. Stdlib native ImportError with path inside mismatched PYTHONHOME keeps direct stdlib mismatch diagnosis
    err_stdlib = preflight.import_failure(
        ImportError(
            "DLL load failed while importing _socket",
            name="_socket",
            path=str(py313_home / "DLLs" / "_socket.pyd"),
        )
    )
    rendered_stdlib = str(err_stdlib)
    assert err_stdlib.code == "module-load"
    assert "PYTHONHOME" in rendered_stdlib and str(py313_home) in rendered_stdlib and str(py314_home) in rendered_stdlib
    assert "wrong-ABI wheel" not in rendered_stdlib

    # 3. Missing external module stays missing-module even if path is inside PYTHONHOME
    err_missing = preflight.import_failure(
        ModuleNotFoundError(
            "No module named 'aiohttp'",
            name="aiohttp",
            path=str(py313_home / "Lib" / "site-packages" / "aiohttp"),
        )
    )
    assert err_missing.code == "missing-module"
    assert "PYTHONHOME" not in str(err_missing)

    # 4. Valid matching PYTHONHOME reports zero PYTHONHOME conflict even when exc.path is inside PYTHONHOME
    monkeypatch.setenv("PYTHONHOME", str(py314_home))
    err_matching = preflight.import_failure(
        ImportError(
            "DLL load failed while importing _http_parser",
            name="aiohttp._http_parser",
            path=str(py314_home / "Lib" / "site-packages" / "aiohttp" / "_http_parser.pyd"),
        )
    )
    rendered_matching = str(err_matching)
    assert err_matching.code == "module-load"
    assert "wrong-ABI wheel" in rendered_matching
    assert "native library (DLL)" in rendered_matching
    assert "PYTHONHOME" not in rendered_matching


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
        v = Variables("r-f1-grpc", sent.extend, ending=lambda: True, final_read_peers_hint=2)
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
        v1 = Variables("r-stray", sent1.extend, ending=lambda: True, final_read_peers_hint=2)
        v1.connect(src1)
        v1.on_peers([engine], [])
        assert v1.state == "connecting" and not v1.was_ready

        close_task1 = asyncio.create_task(v1.close())
        await src1.entered_read_peers.wait()
        assert v1._closing and not v1._closed

        v1.on_lost("PERMISSION_DENIED: wrong run", fatal=True)
        v1.on_synced()
        v1.on_peers([body], [])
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
        v2 = Variables("r-end-lost", sent2.extend, ending=lambda: True, final_read_peers_hint=2)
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
        v3 = Variables("r-promote-ok", sent3.extend, ending=lambda: True, final_read_peers_hint=2)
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
        v4 = Variables("r-reconnect", sent4.extend, ending=lambda: ending4[0], final_read_peers_hint=1)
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


# ------------------------------------------------------------ PR #828 follow-up regressions (①, ②, ④)


def _atomic_write_marker_script(target: Path, content: str, *, mode: int = 0o755) -> None:
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.chmod(mode)
    os.replace(tmp, target)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable scripts, inodes, and chmod")
def test_followup_1a_cancelled_probe_reaps_child_never_caches_stale_and_concurrent_caller_probes_b(
    tmp_path: Path,
) -> None:
    """PR #828 follow-up ①a: cancelling a probe after B starts reaps B, never keeps A's usable=True,
    lets concurrent and subsequent probes reject B, leaves an active healthy Run intact, retires idle residents,
    and recovers cleanly to conforming C."""
    import json as _json
    import time as _time
    from vehicle_sil_gui import __version__

    swappable = tmp_path / "launch_1a"
    started_marker = tmp_path / "b_started.marker"
    b_run_count = tmp_path / "b_runs.txt"
    c_probe_count = tmp_path / "c_probes.txt"

    def write_conforming(path: Path, *, count_file: Path | None = None) -> None:
        hook = ""
        if count_file is not None:
            hook = (
                f"import sys as _s, pathlib as _p\n"
                f"if _s.argv[1:3] == ['version', '--json']:\n"
                f"    with _p.Path({str(count_file)!r}).open('a', encoding='utf-8') as _f: _f.write('1\\n')\n"
            )
        _atomic_write_marker_script(
            path,
            f"#!{sys.executable}\n{hook}import runpy\nrunpy.run_path({str(REPLAY)!r}, run_name='__main__')\n",
        )

    def write_blocking_non_control(path: Path) -> None:
        # First version --json call creates started_marker atomically and blocks until killed;
        # subsequent calls return non-control version JSON immediately; any non-version call records a bug.
        payload_b = _json.dumps({
            "vehicle_sil_launch": 1,
            "vehicle_sil": __version__,
            "features": [f for f in REQUIRED_FEATURES if f != "control-server"],
        })
        _atomic_write_marker_script(
            path,
            f"#!{sys.executable}\n"
            "import os, pathlib, sys, time\n"
            f"marker = pathlib.Path({str(started_marker)!r})\n"
            f"runs = pathlib.Path({str(b_run_count)!r})\n"
            "if sys.argv[1:3] != ['version', '--json']:\n"
            "    with runs.open('a', encoding='utf-8') as f: f.write(' '.join(sys.argv[1:]) + '\\n')\n"
            "    sys.exit(1)\n"
            "if not marker.exists():\n"
            "    tmp = marker.with_suffix('.tmp')\n"
            "    tmp.write_text(str(os.getpid()), encoding='utf-8')\n"
            "    os.replace(tmp, marker)\n"
            "    time.sleep(60)\n"
            f"print({payload_b!r})\n",
        )

    write_conforming(swappable)

    async def scenario() -> None:
        async with in_process_stub_gui(tmp_path, launcher=swappable) as (_gui, server, c):
            # 1. Prepare creates an idle resident from compatible A.
            st, _ = await c.post("api/prepare", {"file": "simulation.yaml"})
            assert st == 200
            old_idle_pid = server.runs.runtime.resident_pid
            assert old_idle_pid is not None
            assert server.runs.runtime.has_reusable_resident("simulation.yaml")

            # 2. Replace A with non-control B, synchronize on B's version --json starting, and cancel probe.
            write_blocking_non_control(swappable)
            probe1 = asyncio.create_task(server.o.launcher.probe())
            deadline = _time.monotonic() + scaled(5.0)
            while not started_marker.exists():
                assert _time.monotonic() < deadline, "B version --json did not start"
                await asyncio.sleep(0.01)
            b_pid = int(started_marker.read_text(encoding="utf-8").strip())
            # Queue a concurrent probe2 while probe1 holds the lock.
            probe2 = asyncio.create_task(server.o.launcher.probe())
            await asyncio.sleep(0)

            probe1.cancel()
            with pytest.raises(asyncio.CancelledError):
                await probe1

            # Cancelled child must be reaped (no live process left) and probe2 must re-probe B and reject it.
            await probe2
            assert not server.o.launcher.usable
            assert any(p["code"] == "missing-feature" for p in server.o.launcher.problems)
            with pytest.raises(ProcessLookupError):
                os.kill(b_pid, 0)

            # Old idle resident is NOT reused and new Run against B is refused with 0 invocations of B.
            assert not server.runs.runtime.has_reusable_resident("simulation.yaml")
            st_run, err_run = await c.post("api/run", {"file": "simulation.yaml"})
            assert st_run == 503 and err_run["error"]["code"] == "launcher-unusable"
            assert not b_run_count.exists(), "B must never receive any run/serve command"

            # 3. Recover to conforming C: probe succeeds, repeated unchanged probes spawn 0 extra children.
            write_conforming(swappable, count_file=c_probe_count)
            st_app1, app1 = await c.get("api/app")
            assert st_app1 == 200 and app1["launcher"]["usable"] is True
            probes_after_first = len(c_probe_count.read_text(encoding="utf-8").splitlines())
            assert probes_after_first == 1
            st_app2, app2 = await c.get("api/app")
            assert st_app2 == 200 and app2["launcher"]["usable"] is True
            assert len(c_probe_count.read_text(encoding="utf-8").splitlines()) == 1

            # 4. Start a healthy paused Run on C; swap C -> non-control B during the Run; running Run stays healthy!
            st_start, started = await c.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st_start == 200, started
            run_id = started["run_id"]
            write_blocking_non_control(swappable)
            # Trigger probe on B while the Run is active (started_marker already exists so B replies immediately).
            st_app3, app3 = await c.get("api/app")
            assert st_app3 == 200 and app3["launcher"]["usable"] is False
            _, sess = await c.get("api/session")
            assert sess["session"] is not None and sess["session"]["id"] == run_id
            assert sess["session"]["state"] not in ("ended", "failed"), (
                f"active healthy Run must not be collateral-killed: {sess['session']}"
            )
            assert sess["allowed"]["stop"]["ok"] is True
            # Stop the healthy Run cleanly via API.
            st_stop, _ = await c.post("api/stop-session", {"instance": server.instance, "run_id": run_id})
            assert st_stop == 200
            deadline = _time.monotonic() + scaled(10.0)
            while True:
                _, sess_end = await c.get("api/session")
                if sess_end["session"]["state"] in ("ended", "failed"):
                    break
                assert _time.monotonic() < deadline
                await asyncio.sleep(0.02)
            # After Run ends, B is still rejected and cannot start a new Run.
            st_run_b, err_b = await c.post("api/run", {"file": "simulation.yaml"})
            assert st_run_b == 503 and err_b["error"]["code"] == "launcher-unusable"
            assert not b_run_count.exists()

    asyncio.run(scenario())


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable scripts, inodes, and chmod")
def test_followup_1b_same_size_same_mtime_mid_probe_and_uncacheable_inode_zero(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """PR #828 follow-up ①b: same-size same-mtime_ns replacement, mid-probe swap, and st_ino==0 uncacheable fs."""
    import json as _json
    import time as _time
    from vehicle_sil_gui import __version__

    assert len("control-server") == len("xontrol-server")
    feats_a = list(REQUIRED_FEATURES)
    feats_b = ["xontrol-server" if f == "control-server" else f for f in REQUIRED_FEATURES]
    src_a = f"#!{sys.executable}\nprint({_json.dumps({'vehicle_sil_launch': 1, 'vehicle_sil': __version__, 'features': feats_a})!r})\n"
    src_b = f"#!{sys.executable}\nprint({_json.dumps({'vehicle_sil_launch': 1, 'vehicle_sil': __version__, 'features': feats_b})!r})\n"
    assert len(src_a.encode("utf-8")) == len(src_b.encode("utf-8"))

    # 1. Exact same byte length & identical mtime_ns replacement (no cancellation) MUST detect B!
    target = tmp_path / "launch_1b"
    target.write_text(src_a, encoding="utf-8")
    target.chmod(0o755)
    st_a = target.stat()

    async def check_same_size_mtime() -> None:
        l = Launcher(target)
        await l.probe()
        assert l.usable is True and l.stamp is not None

        b_new = tmp_path / "launch_1b_replacement"
        b_new.write_text(src_b, encoding="utf-8")
        b_new.chmod(0o755)
        os.utime(b_new, ns=(st_a.st_atime_ns, st_a.st_mtime_ns))
        os.replace(b_new, target)
        st_b = target.stat()
        assert st_b.st_size == st_a.st_size and st_b.st_mtime_ns == st_a.st_mtime_ns and st_b.st_ino != st_a.st_ino

        await l.probe()
        assert l.usable is False
        assert any(p["code"] == "missing-feature" for p in l.problems)

    asyncio.run(check_same_size_mtime())

    # 2. Mid-probe swap (A replaced by B while A's version --json is running) MUST NOT cache A's usable=True for B!
    mid_target = tmp_path / "launch_mid"
    mid_started = tmp_path / "mid_started"
    mid_release = tmp_path / "mid_release"
    mid_payload_a = _json.dumps({"vehicle_sil_launch": 1, "vehicle_sil": __version__, "features": feats_a})
    mid_target.write_text(
        f"#!{sys.executable}\n"
        "import os, pathlib, time\n"
        f"s = pathlib.Path({str(mid_started)!r})\n"
        f"r = pathlib.Path({str(mid_release)!r})\n"
        "tmp = s.with_suffix('.tmp'); tmp.write_text('1'); os.replace(tmp, s)\n"
        "while not r.exists(): time.sleep(0.01)\n"
        f"print({mid_payload_a!r})\n",
        encoding="utf-8",
    )
    mid_target.chmod(0o755)

    async def check_mid_probe() -> None:
        l = Launcher(mid_target)
        t = asyncio.create_task(l.probe())
        deadline = _time.monotonic() + scaled(5.0)
        while not mid_started.exists():
            assert _time.monotonic() < deadline
            await asyncio.sleep(0.01)
        # Swap mid_target to non-control B while A is still running, then let A finish.
        _atomic_write_marker_script(mid_target, src_b)
        mid_release.write_text("go", encoding="utf-8")
        await t
        assert l.usable is False
        assert any(p["code"] == "missing-feature" for p in l.problems)

    asyncio.run(check_mid_probe())

    # 3. Uncacheable filesystem (st_ino == 0): re-probes every call and ServeRuntime never reuses idle resident.
    calls = 0
    ino0_target = tmp_path / "launch_ino0"
    ino0_count = tmp_path / "ino0_count.txt"
    ino0_target.write_text(
        f"#!{sys.executable}\n"
        f"with open({str(ino0_count)!r}, 'a', encoding='utf-8') as f: f.write('1\\n')\n"
        f"print({mid_payload_a!r})\n",
        encoding="utf-8",
    )
    ino0_target.chmod(0o755)
    real_stat = Path.stat

    def zero_ino_stat(self: Path, *args, **kwargs):
        nonlocal calls
        st = real_stat(self, *args, **kwargs)
        if self == ino0_target:
            calls += 1
            return os.stat_result((st.st_mode, 0, st.st_dev, st.st_nlink, st.st_uid, st.st_gid,
                                   st.st_size, st.st_atime, st.st_mtime, st.st_ctime))
        return st

    monkeypatch.setattr(Path, "stat", zero_ino_stat)

    async def check_ino0() -> None:
        l = Launcher(ino0_target)
        await l.probe()
        assert l.usable is True and l.stamp is None
        await l.probe()
        assert l.usable is True and l.stamp is None
        assert len(ino0_count.read_text(encoding="utf-8").splitlines()) == 2

    asyncio.run(check_ino0())


def test_followup_2_explicit_stubs_single_set_provenance_isolated_subprocesses(
    tmp_path: Path, control_stubs: Path,
) -> None:
    """PR #828 follow-up ②: verifies A->A (relative/abs/symlink), A->B refusal with cause + restart steps,
    SDK-first import provenance check, partial single-module refusal, initial invalid -> valid recovery,
    default temp-generated reuse/cleanup, CLI exit 2 before listen, and offline SDK zero gRPC dependency."""
    from vehicle_sil_control.grpc_helpers import generate_stubs

    stubs_a = tmp_path / "stubs_a"
    stubs_a.mkdir()
    generate_stubs(REPO_ROOT, stubs_a)

    stubs_b_broken = tmp_path / "stubs_b_broken"
    (stubs_b_broken / "vehicle_sil" / "control" / "v1").mkdir(parents=True)
    (stubs_b_broken / "vehicle_sil" / "control" / "v1" / "control_pb2.py").write_text(
        "raise RuntimeError('broken B pb')\n", encoding="utf-8",
    )
    (stubs_b_broken / "vehicle_sil" / "control" / "v1" / "control_pb2_grpc.py").write_text(
        "raise RuntimeError('broken B rpc')\n", encoding="utf-8",
    )

    stubs_b_valid = tmp_path / "stubs_b_valid"
    stubs_b_valid.mkdir()
    generate_stubs(REPO_ROOT, stubs_b_valid)

    link_a = tmp_path / "link_to_stubs_a"
    if sys.platform != "win32":
        link_a.symlink_to(stubs_a)

    def run_py(code: str, *, env_extra: dict[str, str | None] | None = None, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env.pop("VEHICLE_SIL_CONTROL_STUBS", None)
        if env_extra:
            for k, v in env_extra.items():
                if v is None:
                    env.pop(k, None)
                else:
                    env[k] = v
        return subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True, text=True, encoding="utf-8", env=env, cwd=cwd, timeout=scaled(25),
        )

    # 1. A -> A (absolute, relative, symlink) reuses cleanly; A -> B (broken and valid) refuses with StartupError(code='stubs-conflict')
    r1 = run_py(
        f"""
import os
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

stubs_a = Path({str(stubs_a)!r})
stubs_b_broken = Path({str(stubs_b_broken)!r})
stubs_b_valid = Path({str(stubs_b_valid)!r})
link_a = Path({str(link_a)!r})

os.environ['VEHICLE_SIL_CONTROL_STUBS'] = str(stubs_a)
lib1 = control.load()

# Relative path to the same directory A -> reuses cleanly
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = './stubs_a'
lib2 = control.load()
assert lib2 is lib1

# Symlink to the same directory A -> reuses cleanly (POSIX)
if link_a.exists():
    os.environ['VEHICLE_SIL_CONTROL_STUBS'] = str(link_a)
    lib3 = control.load()
    assert lib3 is lib1

# Switch A -> broken B MUST refuse with stubs-conflict (never silently return A!)
for other in (stubs_b_broken, stubs_b_valid):
    os.environ['VEHICLE_SIL_CONTROL_STUBS'] = str(other)
    try:
        control.load()
        raise SystemExit('expected StartupError on A->B switch')
    except StartupError as e:
        assert e.code == 'stubs-conflict', e.code
        msg = str(e).lower()
        assert 'new python process' in msg or 'restart' in msg, str(e)
        assert str(stubs_a) in str(e), str(e)
print('OK_1')
""",
        cwd=tmp_path,
    )
    assert r1.returncode == 0 and "OK_1" in r1.stdout, (r1.stdout, r1.stderr)

    # 2. SDK imported stubs FIRST (from stubs_a), then control.load() with matching A succeeds and different B refuses!
    r2 = run_py(
        f"""
import os
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_a)!r}
import vehicle_sil_control._stubs as sdk_stubs

# Same path (via relative './stubs_a') matches SDK-loaded stubs cleanly
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = './stubs_a'
lib = control.load()
assert lib.pb is sdk_stubs.pb and lib.rpc is sdk_stubs.rpc

# Different explicit path B is refused
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_b_broken)!r}
try:
    control.load()
    raise SystemExit('expected StartupError after SDK-first import')
except StartupError as e:
    assert e.code == 'stubs-conflict', e.code
print('OK_2')
""",
        cwd=tmp_path,
    )
    assert r2.returncode == 0 and "OK_2" in r2.stdout, (r2.stdout, r2.stderr)

    # 3. Partial single-module already in sys.modules (only pb OR only rpc from A) refuses switch to B before importing the other!
    for which, other_mod, rel_file in (
        ("vehicle_sil.control.v1.control_pb2", "vehicle_sil.control.v1.control_pb2_grpc", "vehicle_sil/control/v1/control_pb2.py"),
        ("vehicle_sil.control.v1.control_pb2_grpc", "vehicle_sil.control.v1.control_pb2", "vehicle_sil/control/v1/control_pb2_grpc.py"),
    ):
        r3 = run_py(
            f"""
import os, sys, types
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

if {which!r}.endswith('_pb2'):
    import importlib
    sys.path.insert(0, {str(stubs_a)!r})
    importlib.import_module({which!r})
    sys.path.remove({str(stubs_a)!r})
else:
    mod = types.ModuleType({which!r})
    mod.__file__ = str(Path({str(stubs_a)!r}) / {rel_file!r})
    sys.modules[{which!r}] = mod

assert {which!r} in sys.modules and {other_mod!r} not in sys.modules
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_b_valid)!r}
try:
    control.load()
    raise SystemExit('expected StartupError on partial module conflict')
except StartupError as e:
    assert e.code == 'stubs-conflict', e.code
assert {other_mod!r} not in sys.modules, 'must not import the other stub module from B'
print('OK_3')
""",
        )
        assert r3.returncode == 0 and "OK_3" in r3.stdout, (which, r3.stdout, r3.stderr)

    # 4. Initial invalid explicit path fails cleanly (missing files, then broken pb import),
    # and subsequent valid explicit path succeeds cleanly in the same process!
    r4 = run_py(
        f"""
import os
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

# Missing dir
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(tmp_path / 'does_not_exist')!r}
try:
    control.load()
    raise SystemExit('expected stubs-missing')
except StartupError as e:
    assert e.code == 'stubs-missing', e.code

# Existing files with failing import in control_pb2.py
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_b_broken)!r}
try:
    control.load()
    raise SystemExit('expected stubs-stale')
except StartupError as e:
    assert e.code == 'stubs-stale', e.code

# Valid stubs now load cleanly in the same process!
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_a)!r}
lib = control.load()
assert lib.pb.DESCRIPTOR.name.endswith('control.proto')
print('OK_4')
""",
    )
    assert r4.returncode == 0 and "OK_4" in r4.stdout, (r4.stdout, r4.stderr)

    # 5. Default (no explicit env): repeated control.load() reuses cached library and leaves 0 temp dirs;
    # subsequent switch to explicit B is refused (never silently returns temp-generated stubs).
    temp_base = tmp_path / "default_tmp"
    temp_base.mkdir()
    r5 = run_py(
        f"""
import os, tempfile
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

tempfile.tempdir = {str(temp_base)!r}
lib1 = control.load()
lib2 = control.load()
assert lib1 is lib2
assert list(Path({str(temp_base)!r}).iterdir()) == []

os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_b_broken)!r}
try:
    control.load()
    raise SystemExit('expected stubs-conflict from default -> explicit B')
except StartupError as e:
    assert e.code == 'stubs-conflict', e.code
print('OK_5')
""",
    )
    assert r5.returncode == 0 and "OK_5" in r5.stdout, (r5.stdout, r5.stderr)

    # 6. CLI exits 2 before bind/listen/URL/browser/resident when explicit stubs conflict with already-loaded stubs.
    r6 = run_py(
        f"""
import os
from vehicle_sil_gui import cli_app, control
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_a)!r}
control.load()
bound = []
cli_app.bind = lambda port: (bound.append(port), (_ for _ in ()).throw(AssertionError('bind called')))
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(stubs_b_broken)!r}
rc = cli_app.main(['--no-browser', '--json', '--root', {str(tmp_path)!r}])
assert rc == 2 and bound == [], (rc, bound)
print('CLI_OK')
""",
    )
    assert r6.returncode == 0 and "CLI_OK" in r6.stdout, (r6.stdout, r6.stderr)
    assert "Traceback" not in r6.stderr
    assert r6.stderr.count("vehicle-sil-gui: error: the GUI server cannot start:") == 1

    # 7. B1 regression: failed explicit BAD (valid pb + corrupt rpc) -> unset env -> control.load() and CLI
    # MUST refuse with StartupError(code='stubs-conflict'), never mixing (BAD.pb, temp.rpc) or creating temp dirs.
    bad_half = tmp_path / "bad_half"
    bad_v1 = bad_half / "vehicle_sil" / "control" / "v1"
    bad_v1.mkdir(parents=True)
    pb_src = (stubs_a / "vehicle_sil" / "control" / "v1" / "control_pb2.py").read_text(encoding="utf-8")
    (bad_v1 / "control_pb2.py").write_text(pb_src + '\n_BAD_HALF_MARKER = "FROM_BAD_DIR"\n', encoding="utf-8")
    (bad_v1 / "control_pb2_grpc.py").write_text('raise RuntimeError("corrupt rpc stub")\n', encoding="utf-8")
    b1_tmp = tmp_path / "b1_tmp"
    b1_tmp.mkdir()
    r7 = run_py(
        f"""
import os, sys, tempfile
from pathlib import Path
from vehicle_sil_gui import cli_app, control
from vehicle_sil_gui.preflight import StartupError

tempfile.tempdir = {str(b1_tmp)!r}
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = {str(bad_half)!r}
try:
    control.load()
    raise SystemExit('expected stubs-stale on bad_half')
except StartupError as e:
    assert e.code == 'stubs-stale', e.code

assert 'vehicle_sil.control.v1.control_pb2' in sys.modules
assert 'vehicle_sil.control.v1.control_pb2_grpc' not in sys.modules

# Unset VEHICLE_SIL_CONTROL_STUBS: MUST refuse with stubs-conflict (never mix BAD.pb + temp.rpc)
os.environ.pop('VEHICLE_SIL_CONTROL_STUBS', None)
for _ in range(2):
    try:
        control.load()
        raise SystemExit('expected stubs-conflict when env unset after partial import')
    except StartupError as e:
        assert e.code == 'stubs-conflict', e.code
        assert 'control_pb2' in str(e), str(e)
        assert str(Path({str(bad_half)!r}).resolve()) in str(e), str(e)
        msg = str(e).lower()
        assert 'new python process' in msg or 'restart' in msg, str(e)
assert 'vehicle_sil.control.v1.control_pb2_grpc' not in sys.modules
assert list(Path({str(b1_tmp)!r}).iterdir()) == []

# CLI also exits 2 before bind() on partial-load conflict with env unset
bound = []
cli_app.bind = lambda port: (bound.append(port), (_ for _ in ()).throw(AssertionError('bind called')))
rc = cli_app.main(['--no-browser', '--json', '--root', {str(tmp_path)!r}])
assert rc == 2 and bound == [], (rc, bound)
print('OK_7')
""",
    )
    assert r7.returncode == 0 and "OK_7" in r7.stdout, (r7.stdout, r7.stderr)
    assert "Traceback" not in r7.stderr
    assert r7.stderr.count("vehicle-sil-gui: error: the GUI server cannot start:") == 1

    # 8. Adjacent default-unset provenance checks:
    # (a) rpc-only pre-load refuses with stubs-conflict without importing pb or creating temp dirs;
    # (b) split-origin pair (pb from A, rpc from B) refuses with stubs-conflict without caching;
    # (c) post-import origin mismatch on freshly generated temp dir refuses with stubs-conflict and cleans up temp dir;
    # (d) fixing corrupt rpc in the SAME directory bad_recoverable recovers cleanly.
    r8a = run_py(
        f"""
import sys, tempfile, types
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

tmp_dir = Path({str(b1_tmp)!r})
tempfile.tempdir = str(tmp_dir)
rpc_mod = types.ModuleType('vehicle_sil.control.v1.control_pb2_grpc')
rpc_mod.__file__ = str(Path({str(stubs_a)!r}) / 'vehicle_sil/control/v1/control_pb2_grpc.py')
sys.modules['vehicle_sil.control.v1.control_pb2_grpc'] = rpc_mod

try:
    control.load()
    raise SystemExit('expected stubs-conflict on rpc-only pre-load')
except StartupError as e:
    assert e.code == 'stubs-conflict', e.code
    assert 'control_pb2_grpc' in str(e), str(e)
assert 'vehicle_sil.control.v1.control_pb2' not in sys.modules
assert list(tmp_dir.iterdir()) == []
print('OK_8A')
""",
    )
    assert r8a.returncode == 0 and "OK_8A" in r8a.stdout, (r8a.stdout, r8a.stderr)

    r8b = run_py(
        f"""
import importlib, sys, tempfile, types
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

tmp_dir = Path({str(b1_tmp)!r})
tempfile.tempdir = str(tmp_dir)
sys.path.insert(0, {str(stubs_a)!r})
importlib.import_module('vehicle_sil.control.v1.control_pb2')
sys.path.remove({str(stubs_a)!r})

rpc_mod = types.ModuleType('vehicle_sil.control.v1.control_pb2_grpc')
rpc_mod.__file__ = str(Path({str(stubs_b_valid)!r}) / 'vehicle_sil/control/v1/control_pb2_grpc.py')
sys.modules['vehicle_sil.control.v1.control_pb2_grpc'] = rpc_mod

for _ in range(2):
    try:
        control.load()
        raise SystemExit('expected stubs-conflict on split-origin pre-loaded pair')
    except StartupError as e:
        assert e.code == 'stubs-conflict', e.code
        assert str(Path({str(stubs_a)!r}).resolve()) in str(e) and str(Path({str(stubs_b_valid)!r}).resolve()) in str(e), str(e)
assert list(tmp_dir.iterdir()) == []
print('OK_8B')
""",
    )
    assert r8b.returncode == 0 and "OK_8B" in r8b.stdout, (r8b.stdout, r8b.stderr)

    post_tmp = tmp_path / "post_origin_tmp"
    post_tmp.mkdir()
    r8c = run_py(
        f"""
import importlib, tempfile, types
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

tmp_dir = Path({str(post_tmp)!r})
tempfile.tempdir = str(tmp_dir)
real_import = control.importlib.import_module
def redirected_import(name):
    mod = real_import(name)
    if name == 'vehicle_sil.control.v1.control_pb2_grpc':
        wrong = types.ModuleType(name)
        wrong.__file__ = str(Path({str(stubs_a)!r}) / 'vehicle_sil/control/v1/control_pb2_grpc.py')
        return wrong
    return mod

control.importlib.import_module = redirected_import
try:
    control.load()
    raise SystemExit('expected stubs-conflict on post-import origin mismatch for generated temp dir')
except StartupError as e:
    assert e.code == 'stubs-conflict', e.code
    assert 'control_pb2_grpc' in str(e), str(e)
assert list(tmp_dir.iterdir()) == [], list(tmp_dir.iterdir())
print('OK_8C')
""",
    )
    assert r8c.returncode == 0 and "OK_8C" in r8c.stdout, (r8c.stdout, r8c.stderr)

    recoverable = tmp_path / "recoverable_dir"
    rec_v1 = recoverable / "vehicle_sil" / "control" / "v1"
    rec_v1.mkdir(parents=True)
    (rec_v1 / "control_pb2.py").write_bytes((stubs_a / "vehicle_sil/control/v1/control_pb2.py").read_bytes())
    (rec_v1 / "control_pb2_grpc.py").write_text('raise RuntimeError("broken rpc")\n', encoding="utf-8")
    valid_rpc_bytes = (stubs_a / "vehicle_sil/control/v1/control_pb2_grpc.py").read_bytes()
    r8d = run_py(
        f"""
import os
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

rec = Path({str(recoverable)!r})
os.environ['VEHICLE_SIL_CONTROL_STUBS'] = str(rec)
try:
    control.load()
    raise SystemExit('expected stubs-stale before rpc fix')
except StartupError as e:
    assert e.code == 'stubs-stale', e.code

# Fix rpc in the SAME directory -> coherent load succeeds!
(rec / 'vehicle_sil/control/v1/control_pb2_grpc.py').write_bytes({valid_rpc_bytes!r})
lib = control.load()
assert Path(lib.pb.__file__).resolve().parent == Path(lib.rpc.__file__).resolve().parent
print('OK_8D')
""",
    )
    assert r8d.returncode == 0 and "OK_8D" in r8d.stdout, (r8d.stdout, r8d.stderr)

    # 9. launcher_compat rejects non-int JSON schema values (True, 1.0) cleanly.
    from vehicle_sil_gui.launcher_compat import check_version_payload
    for bad_schema in (True, 1.0):
        ver, probs = check_version_payload(
            {"vehicle_sil_launch": bad_schema, "vehicle_sil": "0.13.0", "features": list(REQUIRED_FEATURES)},
            "fake_launch",
        )
        assert ver is None and probs and probs[0]["code"] == "launcher-malformed", (bad_schema, ver, probs)


@pytest.mark.parametrize(("err_no", "err_name"), [(errno.ENOSPC, "ENOSPC"), (errno.EACCES, "EACCES")])
def test_followup_4_mkdtemp_failure_converts_to_startup_error_cli_exit_2_and_cleans_post_mkdtemp_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, err_no: int, err_name: str,
) -> None:
    """PR #828 follow-up ④: ENOSPC and EACCES in tempfile.mkdtemp raise StartupError with cause preserved;
    CLI exits 2 with zero traceback, zero listen/URL/browser/resident; post-mkdtemp generate failure cleans temp dir."""
    # 1. Direct _stubs_directory check + environment guidance (repository, tools, external; POSIX & mocked Windows)
    monkeypatch.delenv("VEHICLE_SIL_CONTROL_STUBS", raising=False)

    def fail_mkdtemp(*_a, **_kw):
        raise OSError(err_no, os.strerror(err_no))

    monkeypatch.setattr(control.tempfile, "mkdtemp", fail_mkdtemp)
    with pytest.raises(StartupError) as exc_info:
        control._stubs_directory(None)
    err = exc_info.value
    assert err.code == "stubs-tempdir"
    assert isinstance(err.__cause__, OSError) and err.__cause__.errno == err_no
    rendered = str(err)
    assert "temporary directory" in rendered
    assert "disk space" in rendered and "permissions" in rendered
    assert "VEHICLE_SIL_CONTROL_STUBS" in rendered

    # Windows recovery step names TEMP/TMP
    with monkeypatch.context() as m:
        m.setattr(preflight, "environment", lambda: "repository")
        m.setattr(preflight.os, "name", "nt")
        win_steps = "\n".join(preflight.python_steps("stubs-tempdir"))
    assert "TEMP or TMP" in win_steps

    # 2. Isolated subprocess: CLI exit 2 with zero traceback, zero stdout/URL, zero bind, zero browser, zero resident;
    # and embedded GuiServer raises StartupError with OSError cause preserved.
    env = dict(os.environ)
    env.pop("VEHICLE_SIL_CONTROL_STUBS", None)
    sub = subprocess.run(
        [
            sys.executable, "-c",
            f"""
import errno, os, tempfile, webbrowser
from pathlib import Path
from vehicle_sil_gui import cli_app
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.preflight import StartupError
from vehicle_sil_gui.server import GuiServer, Options

def boom(*a, **kw):
    raise OSError({err_no}, os.strerror({err_no}))

tempfile.mkdtemp = boom
events = []
cli_app.bind = lambda port: events.append(('bind', port))
webbrowser.open = lambda url: events.append(('browser', url))

# Embedded raises StartupError with cause preserved
try:
    GuiServer(Options(root=Path({str(tmp_path)!r}), launcher=Launcher(Path({str(REPLAY)!r})), port=0, token='tok'))
    raise SystemExit('expected StartupError from GuiServer')
except StartupError as e:
    assert e.code == 'stubs-tempdir', e.code
    assert isinstance(e.__cause__, OSError) and e.__cause__.errno == {err_no}, e.__cause__

# CLI exits 2 cleanly with zero stdout/traceback/bind/browser
rc = cli_app.main(['--json', '--root', {str(tmp_path)!r}, '--launcher', {str(REPLAY)!r}])
assert rc == 2, rc
assert events == [], events
""",
        ],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=scaled(25),
    )
    assert sub.returncode == 0, (err_name, sub.stdout, sub.stderr)
    assert sub.stdout == "", f"CLI must emit zero stdout/URL on startup failure: {sub.stdout!r}"
    assert "Traceback" not in sub.stderr, sub.stderr
    assert sub.stderr.count("vehicle-sil-gui: error: the GUI server cannot start:") == 1, sub.stderr
    assert "temporary directory" in sub.stderr and "disk space" in sub.stderr

    # 3. Post-mkdtemp generate_stubs failure cleans up the created temp directory so retry succeeds cleanly.
    if err_no == errno.ENOSPC:
        stub_tmp = tmp_path / "post_mkdtemp"
        stub_tmp.mkdir()
        sub_clean = subprocess.run(
            [
                sys.executable, "-c",
                f"""
import tempfile
from pathlib import Path
from vehicle_sil_gui import control
from vehicle_sil_gui.preflight import StartupError

tempfile.tempdir = {str(stub_tmp)!r}
real_gen = control.generate_stubs
def fail_gen(repo, out):
    (out / 'partial.py').write_text('x = 1\\n', encoding='utf-8')
    raise RuntimeError('protoc failed (1)')

control.generate_stubs = fail_gen
try:
    control.load()
    raise SystemExit('expected stubs-generate StartupError')
except StartupError as e:
    assert e.code == 'stubs-generate', e.code
    assert isinstance(e.__cause__, RuntimeError)

# Temp dir created by mkdtemp MUST be removed
assert list(Path({str(stub_tmp)!r}).iterdir()) == [], list(Path({str(stub_tmp)!r}).iterdir())

# Retry after fixing generate_stubs succeeds cleanly and also leaves 0 temp dirs
control.generate_stubs = real_gen
lib = control.load()
assert lib.pb.DESCRIPTOR.name.endswith('control.proto')
assert list(Path({str(stub_tmp)!r}).iterdir()) == []
print('RETRY_OK')
""",
            ],
            capture_output=True, text=True, encoding="utf-8", env=env, timeout=scaled(25),
        )
        assert sub_clean.returncode == 0 and "RETRY_OK" in sub_clean.stdout, (sub_clean.stdout, sub_clean.stderr)

