# SPDX-License-Identifier: MIT
"""Unit tests for scripts/verify_common.py and the verify*.py scripts that use it.

    python tests/scripts/test_verify_common.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import busy_machine  # noqa: E402
import verify_common  # noqa: E402


def _load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


class VerifyCommonTest(unittest.TestCase):
    def test_root_and_log_dir(self) -> None:
        self.assertEqual(verify_common.ROOT, ROOT)
        self.assertEqual(verify_common.LOG_DIR, ROOT / "build" / "logs")

    def test_scripts_tests_synced_between_cmake_and_verify_python(self) -> None:
        scripts_dir = ROOT / "tests" / "scripts"
        on_disk = sorted(p.name for p in scripts_dir.glob("test_*.py"))
        cmake_text = (scripts_dir / "CMakeLists.txt").read_text(encoding="utf-8")
        verify_py_text = (ROOT / "scripts" / "verify-python.py").read_text(encoding="utf-8")
        # Split modules re-exported by an aggregate entrypoint stay standalone-runnable
        # without being registered a second time in CTest or verify-python.py.
        aggregated_into = {
            "test_package_archives.py": "test_package.py",
            "test_package_version.py": "test_package.py",
        }
        for name in on_disk:
            if name in aggregated_into:
                parent = aggregated_into[name]
                self.assertNotIn(
                    name,
                    cmake_text,
                    f"{name} is aggregated by {parent} and should not be registered in tests/scripts/CMakeLists.txt",
                )
                self.assertNotIn(
                    f"tests/scripts/{name}",
                    verify_py_text,
                    f"tests/scripts/{name} is aggregated by {parent} and should not be registered in scripts/verify-python.py",
                )
                continue
            self.assertIn(name, cmake_text, f"{name} is missing from tests/scripts/CMakeLists.txt")
            self.assertIn(
                f"tests/scripts/{name}",
                verify_py_text,
                f"tests/scripts/{name} is missing from scripts/verify-python.py",
            )

        def collect_test_ids(filename: str) -> list[str]:
            spec = importlib.util.spec_from_file_location(f"_sync_check_{Path(filename).stem}", scripts_dir / filename)
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            ids: list[str] = []

            def walk(suite: unittest.TestSuite) -> None:
                for item in suite:
                    if isinstance(item, unittest.TestSuite):
                        walk(item)
                    else:
                        ids.append(f"{item.__class__.__name__}.{item._testMethodName}")

            walk(unittest.defaultTestLoader.loadTestsFromModule(mod))
            return ids

        for child, parent in aggregated_into.items():
            self.assertIn(parent, on_disk)
            parent_ids = collect_test_ids(parent)
            child_ids = collect_test_ids(child)
            self.assertEqual(len(parent_ids), len(set(parent_ids)), f"duplicate test IDs in {parent}")
            missing = sorted(set(child_ids) - set(parent_ids))
            self.assertEqual(missing, [], f"{parent} does not re-export tests from {child}: {missing}")

    def test_reconfigure_stdio(self) -> None:
        class FakeStream:
            def __init__(self) -> None:
                self.calls: list[dict[str, str]] = []

            def reconfigure(self, **kwargs: str) -> None:
                self.calls.append(kwargs)

        out, err = FakeStream(), FakeStream()
        with mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err):
            verify_common.reconfigure_stdio()
            self.assertEqual(out.calls, [{"errors": "backslashreplace"}])
            self.assertEqual(err.calls, [])

            verify_common.reconfigure_stdio(encoding="utf-8", stderr=True)
            self.assertEqual(out.calls[-1], {"errors": "backslashreplace", "encoding": "utf-8"})
            self.assertEqual(err.calls, [{"errors": "backslashreplace", "encoding": "utf-8"}])

        plain = io.StringIO()
        with mock.patch.object(sys, "stdout", plain), mock.patch.object(sys, "stderr", plain):
            verify_common.reconfigure_stdio(encoding="utf-8", stderr=True)

    def test_die_usage(self) -> None:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as cm:
            verify_common.die_usage("verify-web", "bad flag")
        self.assertEqual(cm.exception.code, 2)
        self.assertEqual(stderr.getvalue(), "verify-web: error: bad flag\n")

    def test_rel(self) -> None:
        custom_root = Path("/tmp/custom-root") if os.name != "nt" else Path("C:/custom-root")
        self.assertEqual(verify_common.rel(custom_root / "build" / "logs" / "a.log", custom_root), "build/logs/a.log")
        outside = Path("/var/tmp/other.log") if os.name != "nt" else Path("D:/other.log")
        self.assertEqual(verify_common.rel(outside, custom_root), str(outside))

    def test_validate_tag(self) -> None:
        self.assertEqual(verify_common.validate_tag("verify", "verify"), "verify")
        self.assertEqual(verify_common.validate_tag("verify", "ci-1.0_test"), "ci-1.0_test")
        for bad in ("", "a/b", "a b", "a:b"):
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as cm:
                verify_common.validate_tag("verify-gui", bad)
            self.assertEqual(cm.exception.code, 2)
            self.assertIn("verify-gui: error: --tag", stderr.getvalue())

    def test_clean_lines(self) -> None:
        raw = "\x1b[31merror line\x1b[0m   \n\x1b[?25h" + ("x" * 350) + "\n"
        cleaned = verify_common.clean_lines(raw)
        self.assertEqual(cleaned[0], "error line")
        self.assertEqual(len(cleaned[1]), verify_common.LINE_CHARS)
        self.assertEqual(verify_common.clean_lines("abcdef", limit=3), ["abc"])

    def test_process_group_kwargs(self) -> None:
        with mock.patch.object(verify_common.os, "name", "nt"), \
             mock.patch.object(verify_common.subprocess, "CREATE_NEW_PROCESS_GROUP", 512, create=True):
            self.assertEqual(verify_common.process_group_kwargs(), {"creationflags": 512})
        with mock.patch.object(verify_common.os, "name", "posix"):
            self.assertEqual(verify_common.process_group_kwargs(), {"start_new_session": True})

    def test_stop_group_windows(self) -> None:
        proc = mock.Mock(pid=4321)
        with mock.patch.object(verify_common.os, "name", "nt"), \
             mock.patch.object(verify_common.subprocess, "run") as run_mock:
            verify_common.stop_group(proc)
        run_mock.assert_called_once_with(["taskkill", "/T", "/F", "/PID", "4321"], capture_output=True)

    def test_stop_group_posix(self) -> None:
        proc = mock.Mock(pid=9999)
        kill_calls: list[tuple[int, int]] = []
        expected_sigkill = getattr(signal, "SIGKILL", 9)

        def killpg_immediate(pgid: int, sig: int) -> None:
            kill_calls.append((pgid, sig))

        with mock.patch.object(verify_common.os, "name", "posix"), \
             mock.patch.object(verify_common.os, "killpg", side_effect=killpg_immediate, create=True), \
             mock.patch.object(verify_common.signal, "SIGKILL", expected_sigkill, create=True):
            # (a) Immediate exit after SIGINT
            with mock.patch.object(verify_common, "_group_alive", side_effect=[True, False, False]), \
                 mock.patch.object(verify_common.time, "monotonic", side_effect=[0.0, 0.1]), \
                 mock.patch.object(verify_common.time, "sleep"):
                verify_common.stop_group(proc)
            self.assertEqual(kill_calls, [(9999, signal.SIGINT)])

            # (b) Already dead on probe
            kill_calls.clear()
            with mock.patch.object(verify_common, "_group_alive", return_value=False):
                verify_common.stop_group(proc)
            self.assertEqual(kill_calls, [])

            # (c) Timeout escalation SIGINT -> SIGTERM -> SIGKILL
            kill_calls.clear()
            with mock.patch.object(verify_common, "_group_alive", return_value=True), \
                 mock.patch.object(verify_common.time, "monotonic", side_effect=[0.0, 21.0, 0.0, 6.0, 0.0, 2.0]), \
                 mock.patch.object(verify_common.time, "sleep"):
                verify_common.stop_group(proc)
            self.assertEqual(kill_calls, [(9999, signal.SIGINT), (9999, signal.SIGTERM), (9999, expected_sigkill)])

            # (e) Reap after SIGKILL inside the 1s reap window
            kill_calls.clear()
            sigkill_reaped = False

            def poll_after_sigkill():
                nonlocal sigkill_reaped
                if (9999, expected_sigkill) in kill_calls:
                    sigkill_reaped = True
                return -expected_sigkill if sigkill_reaped else None

            def alive_until_sigkill_reap(_pgid: int) -> bool:
                return not sigkill_reaped

            proc_kill = mock.Mock(pid=9999)
            proc_kill.poll.side_effect = poll_after_sigkill
            with mock.patch.object(verify_common, "_group_alive", side_effect=alive_until_sigkill_reap), \
                 mock.patch.object(verify_common.time, "monotonic", side_effect=[0.0, 21.0, 0.0, 6.0, 0.0, 0.1]), \
                 mock.patch.object(verify_common.time, "sleep"):
                verify_common.stop_group(proc_kill)
            self.assertEqual(kill_calls, [(9999, signal.SIGINT), (9999, signal.SIGTERM), (9999, expected_sigkill)])
            self.assertTrue(sigkill_reaped)

            # (d) Leader is reaped by proc.poll() inside the wait loop so _group_alive turns False without escalation
            kill_calls.clear()
            reaped = False

            def poll_reaps():
                nonlocal reaped
                if kill_calls:
                    reaped = True
                return -signal.SIGINT if reaped else None

            def alive_after_reap(_pgid: int) -> bool:
                return not reaped

            proc_reap = mock.Mock(pid=9999)
            proc_reap.poll.side_effect = poll_reaps
            with mock.patch.object(verify_common, "_group_alive", side_effect=alive_after_reap), \
                 mock.patch.object(verify_common.time, "monotonic", side_effect=[0.0, 0.1]), \
                 mock.patch.object(verify_common.time, "sleep"):
                verify_common.stop_group(proc_reap)
            self.assertEqual(kill_calls, [(9999, signal.SIGINT)])
            self.assertGreaterEqual(proc_reap.poll.call_count, 2)

            # (f) Leader exits during process.wait(timeout=...) -> zero time.sleep calls
            kill_calls.clear()
            waited = False

            def poll_until_wait():
                return -signal.SIGINT if waited else None

            def wait_exits(timeout=None):
                nonlocal waited
                self.assertEqual(timeout, 20)
                waited = True
                return -signal.SIGINT

            proc_wait = mock.Mock(pid=9999)
            proc_wait.poll.side_effect = poll_until_wait
            proc_wait.wait.side_effect = wait_exits
            with mock.patch.object(verify_common, "_group_alive", side_effect=lambda _pgid: not waited), \
                 mock.patch.object(verify_common.time, "sleep") as sleep_mock:
                verify_common.stop_group(proc_wait)
            self.assertEqual(kill_calls, [(9999, signal.SIGINT)])
            proc_wait.wait.assert_called_once_with(timeout=20)
            sleep_mock.assert_not_called()

    def test_parse_steps(self) -> None:
        valid = ("a", "b", "c", "d")
        self.assertEqual(verify_common.parse_steps("prog", ["c,a", "b,a"], valid), ["a", "b", "c"])
        for bad in ([""], ["a,,b"], ["z"]):
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as cm:
                verify_common.parse_steps("prog", bad, valid)
            self.assertEqual(cm.exception.code, 2, bad)
            self.assertIn("prog: error:", stderr.getvalue())

    @unittest.skipIf(os.name == "nt", "POSIX process groups")
    def test_stop_group_posix_real_subprocess_no_zombie_stall(self) -> None:
        # Case 1: Single process exiting on SIGINT (must reap leader zombie without stalling 20s+5s)
        script1 = (
            "import signal, sys, time\n"
            "signal.signal(signal.SIGINT, signal.SIG_DFL)\n"
            "print('ready', flush=True)\n"
            "time.sleep(30)\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", script1],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            text=True,
            **verify_common.process_group_kwargs(),
        )
        try:
            self.assertEqual(proc.stdout.readline().strip(), "ready")
            started = time.monotonic()
            verify_common.stop_group(proc)
            elapsed = time.monotonic() - started
            self.assertLess(elapsed, 2.0)
            self.assertEqual(proc.returncode, -signal.SIGINT)
            self.assertFalse(verify_common._group_alive(proc.pid))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc.stdout is not None:
                proc.stdout.close()

        # Case 2: Leader exits immediately on SIGINT while child ignores SIGINT briefly, then exits
        with tempfile.TemporaryDirectory() as d:
            ready_file = Path(d) / "child.ready"
            pid_file = Path(d) / "child.pid"
            script2 = (
                "import pathlib, signal, subprocess, sys, time\n"
                "child_code = (\n"
                "    'import os, pathlib, signal, sys, time\\n'\n"
                "    'def write_atomic(dst_str, text):\\n'\n"
                "    '    dst = pathlib.Path(dst_str)\\n'\n"
                "    '    tmp = dst.with_name(f\".{dst.name}.{os.getpid()}.tmp\")\\n'\n"
                "    '    with open(tmp, \"w\", encoding=\"utf-8\") as f:\\n'\n"
                "    '        f.write(text)\\n'\n"
                "    '        f.flush()\\n'\n"
                "    '    os.replace(tmp, dst)\\n'\n"
                "    'signal.signal(signal.SIGINT, signal.SIG_IGN)\\n'\n"
                "    'write_atomic(sys.argv[1], str(os.getpid()))\\n'\n"
                "    'write_atomic(sys.argv[2], \"ready\")\\n'\n"
                "    'time.sleep(0.1)\\n'\n"
                ")\n"
                "subprocess.Popen([sys.executable, '-c', child_code, sys.argv[1], sys.argv[2]])\n"
                "signal.signal(signal.SIGINT, signal.SIG_DFL)\n"
                "deadline = time.monotonic() + 10.0\n"
                "while not pathlib.Path(sys.argv[2]).exists():\n"
                "    if time.monotonic() >= deadline:\n"
                "        sys.exit(2)\n"
                "    time.sleep(0.01)\n"
                "print('ready', flush=True)\n"
                "time.sleep(30)\n"
            )
            proc2 = subprocess.Popen(
                [sys.executable, "-c", script2, str(pid_file), str(ready_file)],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                stdin=subprocess.DEVNULL,
                text=True,
                **verify_common.process_group_kwargs(),
            )
            try:
                self.assertEqual(proc2.stdout.readline().strip(), "ready")
                child_pid = int(pid_file.read_text().strip())
                started = time.monotonic()
                verify_common.stop_group(proc2)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2.0)
                self.assertEqual(proc2.returncode, -signal.SIGINT)
                self.assertFalse(verify_common._group_alive(proc2.pid))
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)
            finally:
                if proc2.poll() is None:
                    proc2.kill()
                    proc2.wait()
                if proc2.stdout is not None:
                    proc2.stdout.close()

    def test_install_sigterm_handler(self) -> None:
        with mock.patch.object(verify_common.signal, "signal") as signal_mock:
            verify_common.install_sigterm_handler()
        signal_mock.assert_called_once()
        sig, handler = signal_mock.call_args.args
        self.assertEqual(sig, signal.SIGTERM)
        with self.assertRaises(KeyboardInterrupt):
            handler(signal.SIGTERM, None)

    def test_verify_scripts_import_shared_helpers(self) -> None:
        for name, filename in (("verify_web_common_test", "verify-web.py"),
                               ("verify_gui_common_test", "verify-gui.py")):
            mod = _load_script(name, filename)
            for attr in ("LOG_DIR", "ROOT", "Step", "die_usage", "rel", "clean_lines", "stop_group"):
                self.assertTrue(hasattr(mod, attr), f"{filename} missing {attr}")


class SanitizedPythonEnvTest(unittest.TestCase):
    def test_windows_mixed_case_and_parent_immutability(self) -> None:
        raw = {
            "Path": r"C:\Windows\System32",
            "PythonHome": r"C:\uv\cpython-3.13",
            "__PyVenv_Launcher__": r"C:\uv\python3.13.exe",
            "Virtual_Env": r"C:\other\.venv",
            "Uv_Python": "3.12",
            "uv_python_preference": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
            "PYTHONPATH": r"C:\repo\python",
            "PYTHONUTF8": "1",
            "UV_CACHE_DIR": r"C:\cache\uv",
            "VEHICLE_SIL_PYTHON": r"C:\custom\python.exe",
        }
        snapshot = dict(raw)

        basic = verify_common.sanitized_python_env(raw, windows=True)
        self.assertEqual(raw, snapshot)
        self.assertNotIn("PythonHome", basic)
        self.assertNotIn("__PyVenv_Launcher__", basic)
        # Non-uv boundaries keep VIRTUAL_ENV and UV_* intact.
        for kept in ("Path", "Virtual_Env", "Uv_Python", "uv_python_preference", "UV_NO_MANAGED_PYTHON",
                     "PYTHONPATH", "PYTHONUTF8", "UV_CACHE_DIR", "VEHICLE_SIL_PYTHON"):
            self.assertEqual(basic.get(kept), raw[kept], kept)

        isolated = verify_common.sanitized_python_env(raw, isolate_uv=True, windows=True)
        self.assertEqual(raw, snapshot)
        for stripped in ("PythonHome", "__PyVenv_Launcher__", "Virtual_Env", "Uv_Python",
                         "uv_python_preference", "UV_NO_MANAGED_PYTHON"):
            self.assertNotIn(stripped, isolated)
        for kept in ("Path", "PYTHONPATH", "PYTHONUTF8", "UV_CACHE_DIR", "VEHICLE_SIL_PYTHON"):
            self.assertEqual(isolated.get(kept), raw[kept], kept)

    def test_default_uses_os_environ_without_mutating_it(self) -> None:
        injected = {
            "PYTHONHOME": "/fake/py313",
            "__PYVENV_LAUNCHER__": "/fake/launcher",
            "VIRTUAL_ENV": "/fake/venv",
            "UV_PYTHON": "3.12",
            "PYTHONPATH": "/fake/python",
            "PYTHONUTF8": "1",
        }
        with mock.patch.dict(os.environ, injected, clear=False):
            before = dict(os.environ)
            child = verify_common.sanitized_python_env(isolate_uv=True)
            self.assertEqual(dict(os.environ), before)
        for key in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON"):
            self.assertNotIn(key, child)
        self.assertEqual(child.get("PYTHONPATH"), "/fake/python")
        self.assertEqual(child.get("PYTHONUTF8"), "1")

    def test_respect_explicit_vehicle_sil_python_preserves_pythonhome(self) -> None:
        raw_win = {
            "Vehicle_Sil_Python": r"C:\custom\python.exe",
            "PythonHome": r"C:\custom\home",
            "__PyVenv_Launcher__": r"C:\uv\shim.exe",
            "PYTHONPATH": r"C:\repo\python",
        }
        res_win = verify_common.sanitized_python_env(raw_win, respect_explicit_python=True, windows=True)
        self.assertEqual(res_win.get("PythonHome"), r"C:\custom\home")
        self.assertEqual(res_win.get("Vehicle_Sil_Python"), r"C:\custom\python.exe")
        self.assertNotIn("__PyVenv_Launcher__", res_win)
        self.assertEqual(res_win.get("PYTHONPATH"), r"C:\repo\python")

        # Empty / whitespace-only VEHICLE_SIL_PYTHON does NOT preserve PYTHONHOME.
        blank = {"VEHICLE_SIL_PYTHON": "   ", "PYTHONHOME": "/stale/home"}
        res_blank = verify_common.sanitized_python_env(blank, respect_explicit_python=True, windows=False)
        self.assertNotIn("PYTHONHOME", res_blank)

    def test_posix_does_not_leak_windows_case_folding(self) -> None:
        raw = {
            "PYTHONHOME": "/upper/home",
            "pythonhome": "/lower/custom",
            "__PYVENV_LAUNCHER__": "/upper/launcher",
            "VIRTUAL_ENV": "/upper/venv",
            "virtual_env": "/lower/venv",
            "UV_PYTHON": "3.12",
            "uv_python": "custom-lower",
            "PYTHONPATH": "/repo/python",
        }
        with mock.patch.object(verify_common.os, "name", "posix"):
            child = verify_common.sanitized_python_env(raw, isolate_uv=True)
        for upper in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON"):
            self.assertNotIn(upper, child)
        for lower in ("pythonhome", "virtual_env", "uv_python", "PYTHONPATH"):
            self.assertEqual(child.get(lower), raw[lower], lower)

    def test_package_version_sync_sanitizes_uv_lock_check_env(self) -> None:
        from _package import common as pkg_common
        from _package import version as pkg_version

        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            for rel in (
                "CMakeLists.txt",
                "CHANGELOG.md",
                "gui/server/pyproject.toml",
                "python/pyproject.toml",
                "python/vehicle_sil_control/__init__.py",
                "gui/server/src/vehicle_sil_gui/__init__.py",
                "template/get_tools.py",
                "template/CMakeLists.txt",
                "examples/fetchcontent_consumer/CMakeLists.txt",
                "template/README.md",
                "template/README.ja.md",
                "uv.lock",
            ):
                src = ROOT / rel
                dst = tmp / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(src.read_bytes())
            # Bump gui/server/pyproject.toml so sync_versions triggers `uv lock --check --offline`.
            pyproj = tmp / "gui" / "server" / "pyproject.toml"
            pyproj.write_text(pyproj.read_text(encoding="utf-8").replace('version = "', 'version = "0.0.', 1), encoding="utf-8")

            seen_env: dict[str, str] = {}

            def fake_run(cmd, cwd=None, env=None, capture_output=False, text=False):
                seen_env.clear()
                if env is not None:
                    seen_env.update(env)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            polluted = {
                "PYTHONHOME": "/polluted/3.13",
                "__PYVENV_LAUNCHER__": "/polluted/shim",
                "VIRTUAL_ENV": "/polluted/venv",
                "UV_PYTHON": "3.12",
                "UV_PYTHON_PREFERENCE": "only-system",
                "UV_NO_MANAGED_PYTHON": "1",
                "PYTHONUTF8": "1",
            }
            with (
                mock.patch.object(pkg_common, "ROOT", tmp),
                mock.patch.object(pkg_version.shutil, "which", return_value="/fake/uv"),
                mock.patch.object(pkg_version.subprocess, "run", side_effect=fake_run),
                mock.patch.dict(os.environ, polluted, clear=False),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                rc = pkg_version.sync_versions(pkg_version.project_version(), dry_run=False)
            self.assertEqual(rc, 0)
            for key in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON",
                        "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
                self.assertNotIn(key, seen_env)
            self.assertEqual(seen_env.get("PYTHONUTF8"), "1")


class BusyMachineTest(unittest.TestCase):
    def test_linux_matches_ninja_build_and_formats_details(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d)
            for pid, comm in (
                ("101", "ninja-build"),
                ("102", "ctest"),
                ("103", "qemu-system-x86"),
                ("104", "python3"),
                ("105", "ninja"),
            ):
                p = proc_root / pid
                p.mkdir()
                (p / "comm").write_text(comm + "\n", encoding="utf-8")
            (proc_root / "self").mkdir()
            (proc_root / "self" / "comm").write_text("python3\n", encoding="utf-8")

            cwds = {
                proc_root / "101" / "cwd": "/home/dev/wt-m5",
                proc_root / "102" / "cwd": "/home/dev/vehicle-sil",
                proc_root / "105" / "cwd": "/",
            }

            def fake_readlink(path: Path) -> str:
                if path in cwds:
                    return cwds[path]
                raise PermissionError("permission denied")

            with mock.patch.object(busy_machine.os, "readlink", side_effect=fake_readlink):
                names = busy_machine._names_linux(proc_root)
                self.assertIn("ninja-build", names)
                details = busy_machine._details_linux(proc_root)

            self.assertEqual(
                details,
                [
                    "ctest (pid 102, vehicle-sil)",
                    "ninja (pid 105, /)",
                    "ninja-build (pid 101, wt-m5)",
                    "qemu-system-x86 (pid 103)",
                ],
            )

    def test_windows_nt_path_matches_ninja_build_exe_and_degrades_details(self) -> None:
        csv_out = (
            '"System Idle Process","0","Services","0","8 K"\r\n'
            '"ninja-build.exe","4120","Console","1","12,000 K"\r\n'
            '"ctest.exe","4124","Console","1","10,000 K"\r\n'
            '"qemu-system-x86_64.exe","4200","Console","1","1,000,000 K"\r\n'
            '"python.exe","5000","Console","1","20,000 K"\r\n'
        )
        fake_res = mock.Mock(stdout=csv_out)
        with (
            mock.patch.object(busy_machine.os, "name", "nt"),
            mock.patch.object(busy_machine.subprocess, "run", return_value=fake_res) as run_mock,
        ):
            self.assertEqual(busy_machine.busy_processes(), ["ctest", "ninja-build", "qemu-system-x86_64"])
            self.assertEqual(busy_machine.busy_details(), ["ctest", "ninja-build", "qemu-system-x86_64"])
        run_mock.assert_called_with(["tasklist", "/fo", "csv", "/nh"], capture_output=True, text=True, errors="replace")

    def test_ps_fallback_path(self) -> None:
        ps_out = "/usr/bin/ninja-build\nctest\n/bin/bash\n"
        fake_res = mock.Mock(stdout=ps_out)
        with (
            mock.patch.object(busy_machine.Path, "exists", return_value=False),
            mock.patch.object(busy_machine.os, "name", "posix"),
            mock.patch.object(busy_machine.subprocess, "run", return_value=fake_res),
        ):
            self.assertEqual(busy_machine.busy_processes(), ["ctest", "ninja-build"])
            self.assertEqual(busy_machine.busy_details(), ["ctest", "ninja-build"])

    def test_wait_until_quiet_formats_details_and_truncates(self) -> None:
        items = [f"ctest (pid {i}, wt-{i})" for i in range(6)]
        err = io.StringIO()
        with (
            mock.patch.object(busy_machine, "busy_details", side_effect=[items, []]),
            mock.patch.object(busy_machine.time, "monotonic", side_effect=[0.0, 1.0]),
            mock.patch.object(busy_machine.time, "sleep") as sleep_mock,
            contextlib.redirect_stderr(err),
        ):
            busy_machine.wait_until_quiet("verify-gui", limit_s=600, poll_s=1.0)
        sleep_mock.assert_called_once_with(1.0)
        msg = err.getvalue()
        self.assertIn("verify-gui: waiting for ctest (pid 0, wt-0)", msg)
        self.assertIn(", and 2 more to end", msg)
        self.assertNotIn("wt-4", msg)


class VerifyPythonFilteringTest(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = _load_script("verify_python_test", "verify-python.py")

    def _run_main(self, argv: list[str]) -> tuple[int, str, str, list[tuple[str, bool, list[str] | None, bool, int]]]:
        calls: list[tuple[str, bool, list[str] | None, bool, int]] = []

        def fake_check_version(_uv: str, version: str, _tag: str, _files: list[str],
                               lowest: bool = False, selected: list[str] | None = None,
                               skip_repo_rules: bool = False, jobs: int | None = None):
            calls.append((version, lowest, selected, skip_repo_rules, jobs if jobs is not None else 0))
            return True, "ok (sync 0 s)", [], None

        out, err = io.StringIO(), io.StringIO()
        code = 0
        with (
            mock.patch.object(self.mod, "pinned_version", return_value="3.14"),
            mock.patch.object(self.mod, "tracked_python_files", return_value=["scripts/verify.py"]),
            mock.patch.object(self.mod.shutil, "which", return_value="/fake/uv"),
            mock.patch.object(self.mod, "check_version", side_effect=fake_check_version),
            mock.patch.object(sys, "argv", ["scripts/verify-python.py", *argv]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                code = self.mod.main()
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
        return code, out.getvalue(), err.getvalue(), calls

    def test_only_scripts_skips_lowest_automatically(self) -> None:
        code, out, err, calls = self._run_main(["--only", "scripts"])
        self.assertEqual(code, 0, err + out)
        self.assertEqual([(v, lo, sel) for v, lo, sel, _skip, _j in calls],
                         [("3.11", False, ["scripts"]), ("3.14", False, ["scripts"])])
        self.assertTrue(all(not skip for _v, _lo, _sel, skip, _j in calls))
        self.assertIn("python 3.11 lowest: skipped", out)
        self.assertIn("2 of 2 runs passed", out)

    def test_only_control_and_scripts_canonical_order_keeps_lowest(self) -> None:
        code, out, err, calls = self._run_main(["--only", "control,scripts"])
        self.assertEqual(code, 0, err + out)
        self.assertEqual(
            [(v, lo, sel) for v, lo, sel, _skip, _j in calls],
            [
                ("3.11", False, ["scripts", "control"]),
                ("3.14", False, ["scripts", "control"]),
                ("3.11", True, ["scripts", "control"]),
            ],
        )
        self.assertIn("3 of 3 runs passed", out)

    def test_skip_repo_rules_and_jobs_cli_options(self) -> None:
        code, _out, err, calls = self._run_main(["--only", "scripts", "--skip-repo-rules", "--jobs", "2"])
        self.assertEqual(code, 0, err)
        self.assertEqual(
            calls,
            [
                ("3.11", False, ["scripts"], True, 2),
                ("3.14", False, ["scripts"], True, 2),
            ],
        )
        for bad in ("0", "-1"):
            code, _out, err, calls = self._run_main(["--jobs", bad])
            self.assertEqual(code, 2, (bad, err))
            self.assertEqual(calls, [])
            self.assertIn("--jobs", err)

    def test_only_unknown_or_empty_exits_two(self) -> None:
        for bad in ("bogus", "", "scripts,,control"):
            code, _out, err, calls = self._run_main(["--only", bad])
            self.assertEqual(code, 2, (bad, err))
            self.assertEqual(calls, [])
            self.assertIn("verify-python: error:", err)

    def test_check_version_filters_steps_for_normal_and_lowest(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            log_dir = tmp / "logs"
            log_dir.mkdir()
            env_dir = tmp / "envs"
            ran_cmds: list[list[str]] = []

            def fake_run(self_step, cmd: list[str], cwd: Path = ROOT) -> bool:
                ran_cmds.append(list(cmd))
                return True

            with (
                mock.patch.object(self.mod, "LOG_DIR", log_dir),
                mock.patch.object(self.mod, "ENV_DIR", env_dir),
                mock.patch.object(self.mod.Step, "run", fake_run),
                mock.patch.object(self.mod, "lower_bounds", return_value={}),
                mock.patch.object(self.mod, "installed_versions", return_value={}),
            ):
                ok, text, _lines, _log = self.mod.check_version(
                    "/fake/uv", "3.11", "t", ["scripts/verify.py"], lowest=False, selected=["codegen", "schema"]
                )
                self.assertTrue(ok, text)
                self.assertIn("sync", text)
                self.assertIn("codegen", text)
                self.assertIn("schema", text)
                for skipped in ("syntax", "knowledge", "template", "scripts", "control"):
                    self.assertNotIn(skipped, text)

                ok_low, text_low, _lines, _log = self.mod.check_version(
                    "/fake/uv", "3.11", "t", ["scripts/verify.py"], lowest=True, selected=["scripts", "schema"]
                )
                self.assertTrue(ok_low, text_low)
                self.assertIn("sync", text_low)
                self.assertIn("schema", text_low)
                self.assertNotIn("scripts", text_low)
                self.assertNotIn("codegen", text_low)
                self.assertNotIn("control", text_low)

    def test_require_can_log_exits_two_when_missing(self) -> None:
        with mock.patch.object(self.mod, "resolve_can_log_lib", return_value=None):
            code, _out, err, calls = self._run_main(["--require-can-log"])
        self.assertEqual(code, 2, err)
        self.assertEqual(calls, [])
        self.assertIn("C ABI library not found", err)

    def test_env_python_windows_and_posix(self) -> None:
        env = Path("/tmp/fake-env")
        with mock.patch.object(self.mod.os, "name", "nt"):
            self.assertEqual(self.mod.env_python(env), env / "Scripts" / "python.exe")
        with mock.patch.object(self.mod.os, "name", "posix"):
            self.assertEqual(self.mod.env_python(env), env / "bin" / "python")

    def test_check_version_sanitizes_child_env_without_mutating_parent(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            log_dir = tmp / "logs"
            log_dir.mkdir()
            env_dir = tmp / "envs"
            captured_envs: list[dict[str, str]] = []

            def fake_run(self_step, cmd: list[str], cwd: Path = ROOT, env: dict[str, str] | None = None) -> bool:
                captured_envs.append(dict(self_step.env if env is None else env))
                return True

            polluted = {
                "PYTHONHOME": "/polluted/3.13",
                "__PYVENV_LAUNCHER__": "/polluted/shim",
                "VIRTUAL_ENV": "/polluted/venv",
                "UV_PYTHON": "3.12",
                "UV_PYTHON_PREFERENCE": "only-system",
                "UV_NO_MANAGED_PYTHON": "1",
                "PYTHONUTF8": "1",
                "VEHICLE_SIL_PYTHON": "/custom/python",
            }
            with (
                mock.patch.dict(os.environ, polluted, clear=False),
                mock.patch.object(self.mod, "LOG_DIR", log_dir),
                mock.patch.object(self.mod, "ENV_DIR", env_dir),
                mock.patch.object(self.mod.Step, "run", fake_run),
            ):
                before = dict(os.environ)
                ok, text, _lines, _log = self.mod.check_version(
                    "/fake/uv", "3.14", "t", ["scripts/verify.py"], lowest=False, selected=["syntax"]
                )
                self.assertEqual(dict(os.environ), before)
            self.assertTrue(ok, text)
            self.assertGreaterEqual(len(captured_envs), 2)
            for child_env in captured_envs:
                for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON",
                                 "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
                    self.assertNotIn(stripped, child_env)
                self.assertEqual(child_env.get("PYTHONUTF8"), "1")
                self.assertEqual(child_env.get("VEHICLE_SIL_PYTHON"), "/custom/python")
                self.assertEqual(child_env.get("PYTHONPATH"), str(ROOT / "python"))

    def test_skip_repo_rules_omits_only_repo_rules_command(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            log_dir = tmp / "logs"
            log_dir.mkdir()
            env_dir = tmp / "envs"

            def run_scripts(skip: bool) -> list[list[str]]:
                cmds: list[list[str]] = []

                def fake_run(_s, cmd: list[str], cwd: Path = ROOT, env: dict[str, str] | None = None) -> bool:
                    cmds.append(list(cmd))
                    return True

                with (
                    mock.patch.object(self.mod, "LOG_DIR", log_dir),
                    mock.patch.object(self.mod, "ENV_DIR", env_dir),
                    mock.patch.object(self.mod.Step, "run", fake_run),
                ):
                    ok, text, _lines, _log = self.mod.check_version(
                        "/fake/uv",
                        "3.11",
                        "t",
                        ["scripts/verify.py"],
                        lowest=False,
                        selected=["scripts"],
                        skip_repo_rules=skip,
                    )
                self.assertTrue(ok, text)
                return cmds

            default_cmds = run_scripts(skip=False)
            skipped_cmds = run_scripts(skip=True)
            self.assertTrue(any(c[-1] == "scripts/check-repo-rules.py" for c in default_cmds))
            self.assertFalse(any(c[-1] == "scripts/check-repo-rules.py" for c in skipped_cmds))
            # Unit tests for check-repo-rules.py must still run even when --skip-repo-rules is set.
            self.assertTrue(any(c[-1] == "tests/scripts/test_check_repo_rules.py" for c in skipped_cmds))
            self.assertEqual(len(default_cmds) - len(skipped_cmds), 1)

    def test_step_run_parallel_deterministic_order_and_failure_tail(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            log_pass = tmp / "pass.log"
            step = self.mod.Step(log_pass, dict(os.environ))
            try:
                tasks = [
                    ([sys.executable, "-c", "import time; time.sleep(0.05); print('task-0')"], ROOT, None),
                    ([sys.executable, "-c", "print('task-1')"], ROOT, None),
                    ([sys.executable, "-c", "print('task-2')"], ROOT, None),
                ]
                self.assertTrue(step.run_parallel(tasks, max_workers=3))
            finally:
                step.close()
            pass_text = log_pass.read_text(encoding="utf-8")
            self.assertLess(pass_text.index("task-0"), pass_text.index("task-1"))
            self.assertLess(pass_text.index("task-1"), pass_text.index("task-2"))

            # Fault-injection: first task fails while later tasks pass; failure must be reported and placed at log tail.
            log_fail = tmp / "fail.log"
            step_fail = self.mod.Step(log_fail, dict(os.environ))
            try:
                fail_tasks = [
                    ([sys.executable, "-c", "import sys; print('INJECTED_BOOM'); sys.exit(7)"], ROOT, None),
                    ([sys.executable, "-c", "import time; time.sleep(0.05); print('later-pass')"], ROOT, None),
                ]
                self.assertFalse(step_fail.run_parallel(fail_tasks, max_workers=2))
            finally:
                step_fail.close()
            tail = "\n".join(self.mod.first_lines(log_fail))
            self.assertIn("INJECTED_BOOM", tail)
            self.assertIn("(exit code 7)", tail)
            fail_text = log_fail.read_text(encoding="utf-8")
            self.assertIn("later-pass", fail_text)
            self.assertLess(fail_text.index("later-pass"), fail_text.index("INJECTED_BOOM"))

    def test_first_lines_preserves_failing_block_even_with_inner_dollar_lines(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            failing_script = tmp / "fake_failing_test.py"
            failing_script.write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_log_assertion(self):\n"
                "        captured = 'header\\n$ cmake --build --preset linux-gcc-debug\\nbuild output ok\\n'\n"
                "        self.assertTrue(False, captured)\n"
                "unittest.main()\n",
                encoding="utf-8",
            )
            # Both Step.run_parallel() and Step.run() must keep the authoritative command header + traceback + assertion.
            for mode in ("parallel", "serial"):
                log = tmp / f"{mode}.log"
                step = self.mod.Step(log, dict(os.environ))
                try:
                    if mode == "parallel":
                        ok = step.run_parallel([
                            ([sys.executable, "-c", "print('passing_before')"], ROOT, None),
                            ([sys.executable, str(failing_script)], ROOT, None),
                        ], max_workers=2)
                    else:
                        ok = step.run([sys.executable, "-c", "print('passing_before')"]) and step.run([sys.executable, str(failing_script)])
                finally:
                    step.close()
                self.assertFalse(ok, mode)
                self.assertIsNotNone(step.last_failed_block, mode)
                summary = self.mod.first_lines(log, block=step.last_failed_block)
                joined = "\n".join(summary)
                self.assertNotIn("passing_before", joined, mode)
                self.assertIn(str(failing_script), summary[0], mode)
                self.assertIn("FAIL: test_log_assertion", joined, mode)
                self.assertIn("Traceback (most recent call last):", joined, mode)
                self.assertIn("AssertionError:", joined, mode)
                self.assertIn("$ cmake --build --preset linux-gcc-debug", joined, mode)
                self.assertIn("(exit code 1)", summary[-1], mode)

            # Deep traceback block must emit explicit omission marker while keeping header, ERROR:, Traceback, and tail.
            deep_block = "\n".join([
                "$ /env/bin/python -m unittest -v test_failing_suite",
                *[f"test_ok_{i:02d} (test_failing_suite.Case.test_ok_{i:02d}) ... ok" for i in range(18)],
                "======================================================================",
                "ERROR: test_broken (test_failing_suite.Case.test_broken)",
                "----------------------------------------------------------------------",
                "Traceback (most recent call last):",
                *[f'  File "pkg/layer_{i}.py", line {20 + i}, in step_{i}' for i in range(20)],
                "ValueError: expected monotonic timeline",
                "----------------------------------------------------------------------",
                "Ran 19 tests in 0.50s",
                "FAILED (errors=1)",
                "(exit code 1)",
            ])
            deep_summary = self.mod.first_lines(tmp / "unused.log", block=deep_block)
            deep_joined = "\n".join(deep_summary)
            self.assertIn("$ /env/bin/python -m unittest -v test_failing_suite", deep_summary[0])
            self.assertIn("ERROR: test_broken (test_failing_suite.Case.test_broken)", deep_joined)
            self.assertIn("Traceback (most recent call last):", deep_joined)
            self.assertIn("ValueError: expected monotonic timeline", deep_joined)
            self.assertIn("FAILED (errors=1)", deep_joined)
            self.assertIn("(exit code 1)", deep_summary[-1])
            self.assertTrue(any("lines omitted) ..." in ln for ln in deep_summary), deep_joined)

    def test_verify_python_main_failure_prints_source_log_ref_and_exits_one(self) -> None:
        out, err = io.StringIO(), io.StringIO()
        fake_log = ROOT / "build" / "logs" / "t-py3.14-scripts.log"
        with (
            mock.patch.object(self.mod, "pinned_version", return_value="3.14"),
            mock.patch.object(self.mod, "tracked_python_files", return_value=["scripts/verify.py"]),
            mock.patch.object(self.mod.shutil, "which", return_value="/fake/uv"),
            mock.patch.object(
                self.mod,
                "check_version",
                return_value=(False, "FAILED (scripts)", ["$ py test.py", "... (4 lines omitted) ...", "RuntimeError: boom"], fake_log),
            ),
            mock.patch.object(sys, "argv", ["scripts/verify-python.py", "--python", "3.14", "--skip-lowest", "--only", "scripts"]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = self.mod.main()
        self.assertEqual(code, 1, err.getvalue() + out.getvalue())
        self.assertIn("  --- (full output: build/logs/t-py3.14-scripts.log)\n", out.getvalue())
        self.assertIn("  log: build/logs/t-py3.14-scripts.log\n", out.getvalue())
        self.assertIn("RuntimeError: boom", out.getvalue())

    def test_summarize_failure_lines_invariant_on_empty_and_boundary_omissions(self) -> None:
        self.assertEqual(verify_common.summarize_failure_lines([]), [])
        self.assertEqual(verify_common.summarize_failure_lines(["", "   "]), [])
        # 26 lines with default head=10, tail=15 omits strictly 1 line ("1 line omitted", singular).
        seq = [f"line {i}" for i in range(26)]
        res = verify_common.summarize_failure_lines(seq)
        self.assertIn("... (1 line omitted) ...", res)
        self.assertEqual(res[0], "line 0")
        self.assertEqual(res[-1], "line 25")
        # head_lines=0 or tail_lines=0 still emits explicit leading/trailing omission markers.
        head_zero = verify_common.summarize_failure_lines(seq[:20], head_lines=0, tail_lines=5)
        self.assertEqual(head_zero[0], "... (15 lines omitted) ...")
        self.assertEqual(head_zero[-1], "line 19")
        tail_zero = verify_common.summarize_failure_lines(seq[:20], head_lines=5, tail_lines=0)
        self.assertEqual(tail_zero[0], "line 0")
        self.assertEqual(tail_zero[-1], "... (15 lines omitted) ...")


if __name__ == "__main__":
    unittest.main()
