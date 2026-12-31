# SPDX-License-Identifier: MIT
"""Tests of scripts/verify.py: --summarize on CTest/build/missing logs, --slowest, --cmake-arg,
ctest filter forwarding, --no-build, and CMakePresets.json parsing/cycle guards.

    python tests/scripts/test_verify.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import job_summary  # noqa: E402
import verify  # noqa: E402

VERIFY = ROOT / "scripts" / "verify.py"
failures: list[str] = []


def check(condition: bool, what: str) -> None:
    if not condition:
        failures.append(what)
        print(f"FAILED: {what}")
        if __name__ != "__main__":
            raise AssertionError(what)


def ctest_log(output: list[str]) -> str:
    return "\n".join([
        "Test project /work/build/linux-gcc-debug",
        "    Start 1: launch_run.long",
        "    Start 2: launch_run.fine",
        "1/2 Test #2: launch_run.fine .................   Passed    0.50 sec",
        "2/2 Test #1: launch_run.long .................***Failed   12.00 sec",
        *output,
        "",
        "50% tests passed, 1 tests failed out of 2",
        "",
        "The following tests FAILED:",
        "\t  1 - launch_run.long (Failed)",
        "Errors while running CTest",
        "",
    ])


def summarize(text: str, extra_args: list[str] | None = None) -> tuple[int, str, str]:
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "verify-linux-gcc-debug-test.log"
        log.write_text(text, encoding="utf-8")
        return run_verify_inprocess("--summarize", str(log), *(extra_args or []))


def run_verify_inprocess(*argv: str) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    code = 0
    with (
        mock.patch.object(sys, "argv", ["scripts/verify.py", *argv]),
        mock.patch.object(verify.verify_common, "reconfigure_stdio"),
        contextlib.redirect_stdout(out),
        contextlib.redirect_stderr(err),
    ):
        try:
            code = verify.main()
        except SystemExit as exc:
            code = exc.code if isinstance(exc.code, int) else 1
    return code, out.getvalue(), err.getvalue()


def test_fail_line_summary_boundaries() -> None:
    output = [f"[launch_run] step {i}" for i in range(60)]
    output[20] = "FAIL: the JSON has no traffic before the findings"
    output[25] = "Error: Engine left the simulation"
    rc, out, _ = summarize(ctest_log(output))
    check(rc == 1, f"failed test exit 1, got {rc}")
    check("1 failed, 1 passed" in out, out)
    check("  --- launch_run.long (full output: " in out and "verify-linux-gcc-debug-test.log)" in out, out)
    check("    [launch_run] step 0\n" in out and "    [launch_run] step 9\n" in out and "    [launch_run] step 10\n" not in out, out)
    check("    ... (10 lines omitted) ...\n    FAIL: the JSON has no traffic before the findings\n    ... (4 lines omitted) ...\n    Error: Engine left the simulation\n" in out, out)
    check("    ... (19 lines omitted) ...\n    [launch_run] step 45\n" in out and "    [launch_run] step 59\n" in out, out)

    _, short_out, _ = summarize(ctest_log(["FAIL: Hand ended with 3", "[launch_run] the logs:"]))
    check(short_out.count("FAIL: Hand ended with 3") == 1 and "omitted" not in short_out, short_out)

    # Cap middle FAIL_MARK lines at MAX_FAIL_LINES (5) while still preserving the tail.
    capped = [f"[launch_run] step {i}" for i in range(10)] + [f"FAIL: check {i}" for i in range(8)] + [f"[launch_run] tail {i}" for i in range(20)]
    _, cap_out, _ = summarize(ctest_log(capped))
    check("FAIL: check 4\n" in cap_out and "FAIL: check 5" not in cap_out, cap_out)
    check("    ... (8 lines omitted) ...\n    [launch_run] tail 5\n" in cap_out and "    [launch_run] tail 19\n" in cap_out, cap_out)


def test_batch_abort_and_python_traceback_diagnostics_preserve_counts_and_exit() -> None:
    # 1. CTest batch abort ("Subprocess aborted***Exception:") with 14 passing cases then a crash on case 15.
    batch_lines: list[str] = []
    for i in range(14):
        batch_lines.append(f"[ RUN  ] passing_case_{i:02d}_handles_Error_and_Exception")
        batch_lines.append(f"[ PASS ] passing_case_{i:02d}_handles_Error_and_Exception")
    batch_lines.append("[ RUN  ] crashing_case_final_generation_guard")
    batch_lines.append("terminate called without an active exception")
    abort_log = "\n".join([
        "Test project /work/build/linux-gcc-release",
        "    Start 1: launch.batch.test_run_watch_wiring",
        "    Start 2: launch.fine",
        "1/2 Test #2: launch.fine .......................   Passed    0.10 sec",
        "2/2 Test #1: launch.batch.test_run_watch_wiring ....Subprocess aborted***Exception:   1.21 sec",
        *batch_lines,
        "",
        "50% tests passed, 1 tests failed out of 2",
        "",
        "The following tests FAILED:",
        "\t  1 - launch.batch.test_run_watch_wiring (Subprocess aborted)",
        "Errors while running CTest",
        "",
    ])
    rc, out, _ = summarize(abort_log)
    check(rc == 1, f"abort_log expected exit 1, got {rc}")
    check("FAILED (test) - 1 failed, 1 passed" in out, out)
    check("  --- launch.batch.test_run_watch_wiring (full output: " in out, out)
    check("    ... (5 lines omitted) ...\n" in out, out)
    check("    [ RUN  ] crashing_case_final_generation_guard\n" in out, out)
    check("    terminate called without an active exception\n" in out, out)

    # JUnit XML path must produce identical summarized lines to outputs_from_log.
    with tempfile.TemporaryDirectory() as d:
        junit_path = Path(d) / "ci.junit.xml"
        escaped = "\n".join(batch_lines)
        junit_path.write_text(
            f'<testsuite><testcase name="launch.batch.test_run_watch_wiring" status="fail">'
            f'<system-out>{escaped}</system-out></testcase></testsuite>',
            encoding="utf-8",
        )
        from_log = verify.outputs_from_log(abort_log, ["launch.batch.test_run_watch_wiring"])
        from_junit = verify.outputs_from_junit(junit_path, ["launch.batch.test_run_watch_wiring"])
        check(from_log == from_junit, f"log vs junit mismatch: {from_log} != {from_junit}")

    # 2. Last [ RUN  ] pushed above the tail window by 25 noisy teardown lines must still be anchored.
    teardown_lines = (
        [f"[ RUN  ] ok_{i}" for i in range(6)]
        + [f"[ PASS ] ok_{i}" for i in range(6)]
        + ["[ RUN  ] late_abort_target"]
        + [f"teardown trace {i}" for i in range(25)]
        + ["Aborted (core dumped)"]
    )
    rc_td, out_td, _ = summarize(ctest_log(teardown_lines))
    check(rc_td == 1, f"teardown expected exit 1, got {rc_td}")
    check("    [ RUN  ] late_abort_target\n" in out_td, out_td)
    check("    Aborted (core dumped)\n" in out_td, out_td)
    check("lines omitted) ..." in out_td, out_td)

    # 3. CTest Python unittest failure with noisy middle Error lines (exhausting MAX_FAIL_LINES), docstring, and deep traceback.
    py_lines = (
        [f"test_ok_{i:02d} (test_mod.Suite.test_ok_{i:02d}) ... ok" for i in range(12)]
        + [f"expected Error probe {i}" for i in range(6)]
        + [
            "======================================================================",
            "ERROR: test_deep_boom (test_mod.Suite.test_deep_boom)",
            "Short docstring line for test_deep_boom.",
            "----------------------------------------------------------------------",
            "Traceback (most recent call last):",
        ]
        + [f'  File "mod_{i}.py", line {10 + i}, in frame_{i}' for i in range(20)]
        + [
            "RuntimeError: injected control boom",
            "",
            "----------------------------------------------------------------------",
            "Ran 13 tests in 0.42s",
            "",
            "FAILED (errors=1)",
        ]
    )
    rc_py, out_py, _ = summarize(ctest_log(py_lines))
    check(rc_py == 1, f"python ctest expected exit 1, got {rc_py}")
    check("FAILED (test) - 1 failed, 1 passed" in out_py, out_py)
    check("    ERROR: test_deep_boom (test_mod.Suite.test_deep_boom)\n" in out_py, out_py)
    check("    Traceback (most recent call last):\n" in out_py, out_py)
    check("    RuntimeError: injected control boom\n" in out_py, out_py)
    check("    FAILED (errors=1)\n" in out_py, out_py)
    check("lines omitted) ..." in out_py, out_py)


def _make_fake_cmake_ctest(bin_dir: Path, cmake_calls: Path, ctest_calls: Path) -> None:
    bin_dir.mkdir(exist_ok=True)
    if os.name == "nt":
        (bin_dir / "cmake.bat").write_text(f'@echo off\r\necho %* >> "{cmake_calls}"\r\nexit /b 0\r\n', encoding="utf-8")
        (bin_dir / "ctest.bat").write_text(
            f'@echo off\r\necho %* >> "{ctest_calls}"\r\n'
            "echo Test project /work/build/preset\r\n"
            "echo 1/2 Test #1: core.fast ..................   Passed    0.25 sec\r\n"
            "echo 2/2 Test #2: launch.heavy ...............   Passed   14.75 sec\r\n"
            "echo 100%% tests passed, 0 tests failed out of 2\r\nexit /b 0\r\n",
            encoding="utf-8",
        )
    else:
        cmake_sh = bin_dir / "cmake"
        cmake_sh.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{cmake_calls!s}\"\nexit 0\n", encoding="utf-8")
        cmake_sh.chmod(0o755)
        ctest_sh = bin_dir / "ctest"
        ctest_sh.write_text(
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{ctest_calls!s}\"\n"
            "printf '%s\\n' 'Test project /work/build/preset' "
            "'1/2 Test #1: core.fast ..................   Passed    0.25 sec' "
            "'2/2 Test #2: launch.heavy ...............   Passed   14.75 sec' "
            "'100% tests passed, 0 tests failed out of 2'\nexit 0\n",
            encoding="utf-8",
        )
        ctest_sh.chmod(0o755)


def test_cli_cmake_arg_ctest_filters_no_build_and_job_summary() -> None:
    preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
    base_env = {k: v for k, v in os.environ.items() if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}

    # 1. Subprocess smoke: --cmake-arg + ctest filter flags forwarded.
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir, cmake_calls, ctest_calls = tmp / "bin", tmp / "cmake.txt", tmp / "ctest.txt"
        _make_fake_cmake_ctest(bin_dir, cmake_calls, ctest_calls)
        env = {**base_env, "PATH": str(bin_dir) + os.pathsep + base_env.get("PATH", "")}
        run = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--tag", "test-filters",
             "--cmake-arg", "-DCMAKE_C_FLAGS_DEBUG=-g1", "--cmake-arg=-DCMAKE_CXX_FLAGS_DEBUG=-g1",
             "--tests", "launch_run", "-E", "slow", "-L", "config", "-LE", "integration"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(run.returncode == 0, f"verify.py filters exited {run.returncode}: {run.stdout}\n{run.stderr}")
        c_lines = cmake_calls.read_text(encoding="utf-8").splitlines() if cmake_calls.exists() else []
        check(len(c_lines) >= 1 and "-DCMAKE_C_FLAGS_DEBUG=-g1" in c_lines[0] and "-DCMAKE_CXX_FLAGS_DEBUG=-g1" in c_lines[0], f"cmake: {c_lines}")
        t_lines = ctest_calls.read_text(encoding="utf-8").splitlines() if ctest_calls.exists() else []
        check(len(t_lines) == 1 and all(tok in t_lines[0] for tok in ("-R launch_run", "-E slow", "-L config", "-LE integration")), f"ctest: {t_lines}")

    # 2. Subprocess smoke: --no-build skips cmake, forwards long filter flags, writes slowest tests to stdout & GITHUB_STEP_SUMMARY.
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir, cmake_calls, ctest_calls, summary_file = tmp / "bin", tmp / "cmake.txt", tmp / "ctest.txt", tmp / "step_summary.md"
        _make_fake_cmake_ctest(bin_dir, cmake_calls, ctest_calls)
        env = {**base_env, "PATH": str(bin_dir) + os.pathsep + base_env.get("PATH", ""), job_summary.SUMMARY_ENV: str(summary_file)}
        live = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--tag", "test-nobuild", "--no-build",
             "--labels", "unit", "--exclude-labels", "integration", "--exclude", "flaky"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(live.returncode == 0 and not cmake_calls.exists(), f"--no-build: {live.returncode} {live.stderr}")
        t_lines = ctest_calls.read_text(encoding="utf-8").splitlines() if ctest_calls.exists() else []
        check(len(t_lines) == 1 and all(tok in t_lines[0] for tok in ("-E flaky", "-L unit", "-LE integration")), f"ctest: {t_lines}")
        expected_live = "  slowest tests (top 2 of 2, sum 15.00 s):\n    14.75 s  launch.heavy\n     0.25 s  core.fast\n"
        check(expected_live in live.stdout, live.stdout)
        md = summary_file.read_text(encoding="utf-8") if summary_file.exists() else ""
        check(expected_live in md and ": passed" in md, md)

    # 3. Conflicting flags (in-process -> exit 2).
    for argv in ([preset, "--no-build", "--targets", "foo"], [preset, "--no-build", "--cmake-arg=-DFOO=ON"], ["--summarize", "foo.log", "--all-linux"]):
        rc, _, err = run_verify_inprocess(*argv)
        check(rc == 2, f"{argv} expected exit 2, got {rc}: {err}")


def test_presets_loading_user_presets_and_error_guards() -> None:
    known = verify.load_presets()
    check("windows-mingw-control" in known and known["windows-mingw-control"]["host"] == "Windows", "windows-mingw-control")
    check(verify.default_linux_presets(known) == ["linux-gcc-debug", "linux-gcc-release", "linux-clang-debug", "linux-clang-asan", "linux-clang-tsan"], "defaults")
    all_linux = verify.all_linux_presets(known)
    check(len(all_linux) == 9 and "linux-gcc-control" in all_linux and known["linux-clang-tsan"]["test_jobs"] == 8, f"all_linux: {all_linux}")

    # User presets inherit host/test_jobs but are excluded from --linux / --all-linux; diamond DAG resolves cleanly.
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "CMakePresets.json").write_text(json.dumps({
            "version": 3,
            "configurePresets": [
                {"name": "linux-base", "hidden": True, "condition": {"type": "equals", "lhs": "${hostSystemName}", "rhs": "Linux"}},
                {"name": "b", "hidden": True, "inherits": "linux-base"},
                {"name": "c", "hidden": True, "inherits": "linux-base"},
                {"name": "proj-default", "inherits": ["b", "c"], "vendor": {"vehicle_sil": {"linux_default": True}}},
                {"name": "proj-extra", "inherits": "linux-base"},
            ],
            "buildPresets": [{"name": "proj-default", "configurePreset": "proj-default"}, {"name": "proj-extra", "configurePreset": "proj-extra"}],
            "testPresets": [
                {"name": "tb", "hidden": True, "execution": {"jobs": 8}},
                {"name": "proj-default", "inherits": "tb", "configurePreset": "proj-default"},
                {"name": "proj-extra", "inherits": "tb", "configurePreset": "proj-extra"},
            ],
        }), encoding="utf-8")
        (tmp / "CMakeUserPresets.json").write_text(json.dumps({
            "version": 3,
            "configurePresets": [{"name": "user-p", "inherits": "proj-default"}, {"name": "user-cfg-only", "inherits": "linux-base"}],
            "buildPresets": [{"name": "user-p", "configurePreset": "user-p"}, {"name": "user-cfg-only", "configurePreset": "user-cfg-only"}],
            "testPresets": [{"name": "user-p", "inherits": "tb", "configurePreset": "user-p"}],
        }), encoding="utf-8")
        k = verify.load_presets(tmp)
        check(k["proj-default"]["host"] == "Linux" and k["user-p"]["test_jobs"] == 8 and "user-cfg-only" not in k, str(k))
        check(verify.default_linux_presets(k) == ["proj-default"] and verify.all_linux_presets(k) == ["proj-default", "proj-extra"], str(k))

    # Null arrays, cyclic inherits, and non-UTF-8: strict=False returns {}, strict=True exits 2.
    bad_payloads = [
        json.dumps({"version": 3, "configurePresets": None}).encode("utf-8"),
        json.dumps({"version": 3, "configurePresets": [{"name": "a", "inherits": "b"}, {"name": "b", "inherits": "a"}], "buildPresets": [{"name": "a", "configurePreset": "a"}], "testPresets": [{"name": "a", "configurePreset": "a"}]}).encode("utf-8"),
        json.dumps({"version": 3, "configurePresets": [{"name": "a"}], "buildPresets": [{"name": "a", "configurePreset": "a"}], "testPresets": [{"name": "a", "configurePreset": "a", "inherits": "tb"}, {"name": "tb", "hidden": True, "inherits": "a"}]}).encode("utf-8"),
        b"\xff\xfe\x00\x00",
    ]
    for idx, raw in enumerate(bad_payloads):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            (tmp / "CMakePresets.json").write_bytes(raw)
            check(verify.load_presets(tmp, strict=False) == {}, f"bad payload {idx} strict=False")
            try:
                verify.load_presets(tmp, strict=True)
                check(False, f"bad payload {idx} strict=True should exit 2")
            except SystemExit as e:
                check(e.code == 2, f"bad payload {idx} exited {e.code}")


def test_parse_ctest_durations_and_slowest_summary() -> None:
    log = "\n".join([
        "Test project /work/build/linux-clang-tsan",
        "    Test #2: ecu.batch.ecu_unit_tests ....................   Passed    1.25 sec",
        "1/6 Test #2: ecu.batch.ecu_unit_tests ....................   Passed    1.50 sec",
        "2/6 Test #3: j1939.batch.tp ..............................   Passed    0.05 sec",
        "3/6 Test #4: unit.skip_test ..............................***Skipped   0.00 sec",
        "4/6 Test #5: unit.disabled_test ..........................***Not Run (Disabled)   0.00 sec",
        "5/6 Test #6: unit.segfault_test ..........................***Exception: SegFault  0.42 sec",
        "6/6 Test #1: launch_run.big_scenario .....................***Timeout 120.01 sec",
        "50% tests passed, 2 tests failed out of 5",
    ])
    res = verify.Result(name="mixed", kind="log")
    check(verify.parse_ctest(log, res) and res.total == 5, str(res))
    check(abs(res.test_durations["ecu.batch.ecu_unit_tests"] - 2.75) < 1e-9, str(res.test_durations))
    check([n for n, _ in res.slowest_tests(6)] == [
        "launch_run.big_scenario", "ecu.batch.ecu_unit_tests", "unit.segfault_test",
        "j1939.batch.tp", "unit.disabled_test", "unit.skip_test",
    ], str(res.slowest_tests(6)))

    res44 = verify.Result(name="c44", kind="log")
    check(verify.parse_ctest("1/1 Test #1: core.fast ... Passed 10 sec\n100% tests passed out of 1\n", res44) and res44.test_durations == {"core.fast": 10.0}, str(res44))
    check(not verify.parse_ctest("", verify.Result(name="empty", kind="log")), "empty returns False")

    cases = [(f"t.{i:02d}", float(i)) for i in range(1, 13)]
    passing_log = "\n".join(
        ["Test project /work/build/p"]
        + [f"{i}/12 Test #{i}: {n} ... Passed {s:5.2f} sec" for i, (n, s) in enumerate(cases, 1)]
        + ["100% tests passed, 0 tests failed out of 12"]
    ) + "\n"
    rc, out, _ = summarize(passing_log)
    check(rc == 0 and "slowest tests (top 10 of 12, sum 78.00 s):" in out and "t.02" not in out, out)
    rc3, out3, _ = summarize(passing_log, ["--slowest", "3", "--json"])
    payload = json.loads(out3)["results"][0]
    check(rc3 == 0 and payload["test_duration_sum"] == 78.0 and [x["name"] for x in payload["slowest"]] == ["t.12", "t.11", "t.10"], str(payload))
    check("slowest tests" not in summarize(passing_log, ["--slowest", "0"])[1], "--slowest 0")
    check(summarize(passing_log, ["--slowest", "-1"])[0] == 2, "--slowest -1")

    # Build/empty/missing logs omit slowest tests; failing CTest log orders failed < slowest < log.
    rc_b, out_b, _ = summarize("FAILED: libcore.a\nfoo.cpp:1: error: boom\nninja: build stopped\n", ["--json"])
    check(rc_b == 1 and json.loads(out_b)["results"][0]["slowest"] == [] and json.loads(out_b)["results"][0]["test_duration_sum"] is None, out_b)
    check(summarize("")[0] == 1, "empty log")
    with tempfile.TemporaryDirectory() as d:
        rc_m, out_m, _ = run_verify_inprocess("--summarize", str(Path(d) / "missing.log"))
        check(rc_m == 1 and "FAILED (read)" in out_m and "slowest tests" not in out_m, out_m)
    rc_f, out_f, _ = summarize(ctest_log(["FAIL: boom"]))
    check(rc_f == 1 and 0 <= out_f.find("  failed: launch_run.long") < out_f.find("  slowest tests") < out_f.find("  log: "), out_f)


def test_run_step_sanitizes_python_env_only() -> None:
    seen_env: dict[str, str] = {}

    def fake_run(cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None):
        seen_env.clear()
        if env is not None:
            seen_env.update(env)
        return subprocess.CompletedProcess(cmd, 0)

    polluted = {
        "PYTHONHOME": "/polluted/py313",
        "__PYVENV_LAUNCHER__": "/polluted/shim",
        "VIRTUAL_ENV": "/keep/venv",
        "UV_PYTHON": "3.14",
        "PYTHONPATH": "/keep/python",
        "PYTHONUTF8": "1",
    }
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "step.log"
        with (
            mock.patch.dict(os.environ, polluted, clear=False),
            mock.patch.object(verify.subprocess, "run", side_effect=fake_run),
        ):
            before = dict(os.environ)
            code, _ = verify.run_step(["cmake", "--version"], log)
            check(dict(os.environ) == before, "verify.run_step must not mutate parent os.environ")
    check(code == 0, f"verify.run_step returned {code}")
    check("PYTHONHOME" not in seen_env and "__PYVENV_LAUNCHER__" not in seen_env,
          f"verify.run_step strips PYTHONHOME/__PYVENV_LAUNCHER__ ({seen_env.get('PYTHONHOME')!r})")
    for kept in ("VIRTUAL_ENV", "UV_PYTHON", "PYTHONPATH", "PYTHONUTF8"):
        check(seen_env.get(kept) == polluted[kept], f"verify.run_step keeps {kept} ({seen_env.get(kept)!r})")


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
    os.replace(tmp, path)


class _RecordingStream:
    """Thread-safe stderr double that signals an event whenever a line is written."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._chunks: list[str] = []
        self._updated = threading.Condition(self._lock)

    def write(self, text: str) -> int:
        with self._updated:
            self._chunks.append(text)
            self._updated.notify_all()
        return len(text)

    def flush(self) -> None:
        pass

    def text(self) -> str:
        with self._lock:
            return "".join(self._chunks)

    def lines(self) -> list[str]:
        return self.text().splitlines()

    def wait_for(self, predicate, timeout: float = 15.0) -> bool:
        deadline = time.monotonic() + timeout
        with self._updated:
            while True:
                if predicate("".join(self._chunks)):
                    return True
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._updated.wait(timeout=remaining)


class CiLiveProgressTest(unittest.TestCase):
    def test_live_in_flight_fake_subprocess_reports_unconfirmed_before_release(self) -> None:
        child_src = (
            "import pathlib, sys, time\n"
            "gate = pathlib.Path(sys.argv[1])\n"
            "print('Test project /work/build/fake', flush=True)\n"
            "print('    Start 1: slow.still_running', flush=True)\n"
            "print('    Start 2: fast.done_already', flush=True)\n"
            "print('1/2 Test #2: fast.done_already .................   Passed    0.01 sec', flush=True)\n"
            "deadline = time.monotonic() + 30.0\n"
            "while not gate.exists():\n"
            "    if time.monotonic() >= deadline:\n"
            "        sys.exit(99)\n"
            "    time.sleep(0.01)\n"
            "print('2/2 Test #1: slow.still_running ................   Passed    0.20 sec', flush=True)\n"
            "print('100% tests passed, 0 tests failed out of 2', flush=True)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "fake_ctest.py"
            gate = tmp / "release.gate"
            log = tmp / "verify-linux-gcc-debug-test.log"
            script.write_text(child_src, encoding="utf-8")

            stream = _RecordingStream()
            outcome: dict[str, object] = {}

            def worker() -> None:
                try:
                    outcome["result"] = verify.run_step(
                        [sys.executable, str(script), str(gate)],
                        log,
                        preset="linux-gcc-debug",
                        stage="test",
                        progress_interval=0.05,
                    )
                except BaseException as exc:
                    outcome["exc"] = exc

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                contextlib.redirect_stderr(stream),
            ):
                t = threading.Thread(target=worker)
                t.start()
                try:
                    got_heartbeat = stream.wait_for(
                        lambda s: "unconfirmed in log:" in s and "slow.still_running (~" in s,
                        timeout=15.0,
                    )
                    self.assertTrue(got_heartbeat, f"missing in-flight heartbeat; stderr={stream.text()!r}")
                    # Verify assertions BEFORE releasing the child process.
                    self.assertTrue(t.is_alive(), "child should still be blocked on release gate")
                    before_release = stream.text()
                    self.assertIn("verify: linux-gcc-debug [test] started", before_release)
                    self.assertIn("unconfirmed in log: slow.still_running (~", before_release)
                    self.assertNotIn("fast.done_already", before_release)
                    self.assertNotIn("finished", before_release)
                    self.assertNotIn(str(script), before_release)
                    self.assertNotIn("Test project /work/build/fake", before_release)

                    _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)
                    self.assertFalse(t.is_alive(), "run_step did not finish after gate release")
                finally:
                    if not gate.exists():
                        _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)

            self.assertNotIn("exc", outcome, str(outcome.get("exc")))
            code, elapsed = outcome["result"]  # type: ignore[misc]
            self.assertEqual(code, 0)
            self.assertGreaterEqual(elapsed, 0.0)
            after_lines = stream.lines()
            self.assertTrue(
                after_lines[-1].startswith("verify: linux-gcc-debug [test] finished (exit 0,"),
                after_lines,
            )
            log_text = log.read_text(encoding="utf-8")
            self.assertTrue(log_text.startswith("$ "))
            parsed = verify.Result(name="fake", kind="log")
            self.assertTrue(verify.parse_ctest(log_text, parsed))
            self.assertEqual(parsed.total, 2)
            self.assertEqual(parsed.failed_tests, [])

    def test_tracker_out_of_order_parallel_completions_and_top_n_cap(self) -> None:
        tracker = verify._CTestLogTracker()
        self.assertEqual(tracker.format_active(now=10.0), "unknown")

        tracker.feed("    Start 1: suite.oldest\n", now=10.0)
        tracker.feed("    Start 2: suite.fast\n", now=15.0)
        # Mismatched (num, name) must NOT deregister Test #1.
        tracker.feed("1/2 Test #1: suite.wrong_name ................   Passed    0.10 sec\n", now=16.0)
        self.assertEqual(tracker.format_active(now=25.0), "suite.oldest (~15s), suite.fast (~10s)")

        # Out-of-order completion: Test #2 finishes before Test #1.
        tracker.feed("1/2 Test #2: suite.fast ......................   Passed    0.20 sec\n", now=20.0)
        self.assertEqual(tracker.format_active(now=30.0), "suite.oldest (~20s)")

        # Test #1 finishes last -> back to unknown.
        tracker.feed("2/2 Test #1: suite.oldest ....................   Passed   20.00 sec\n", now=31.0)
        self.assertEqual(tracker.format_active(now=32.0), "unknown")

        # More than CI_PROGRESS_MAX_TESTS active: oldest-first + (+M more).
        for i in range(1, 8):
            tracker.feed(f"    Start {i}: t.{i}\n", now=100.0 + i * 2.0)
        summary = tracker.format_active(now=120.0, limit=5)
        self.assertEqual(
            summary,
            "t.1 (~18s), t.2 (~16s), t.3 (~14s), t.4 (~12s), t.5 (~10s) (+2 more)",
        )

    def test_tracker_repeat_restart_and_all_completion_statuses(self) -> None:
        tracker = verify._CTestLogTracker()
        # --repeat: Start #5, non-denominated completion, Start #5 again resets timestamp.
        tracker.feed("    Start 5: repeat.case\n", now=10.0)
        self.assertEqual(tracker.format_active(now=40.0), "repeat.case (~30s)")
        tracker.feed("    Test #5: repeat.case .....................   Passed    0.12 sec\n", now=41.0)
        self.assertEqual(tracker.format_active(now=42.0), "unknown")
        tracker.feed("    Start 5: repeat.case\n", now=50.0)
        self.assertEqual(tracker.format_active(now=55.0), "repeat.case (~5s)")
        # Re-Start of same num without completion updates name and timestamp cleanly.
        tracker.feed("    Start 5: repeat.renamed\n", now=60.0)
        self.assertEqual(tracker.format_active(now=62.0), "repeat.renamed (~2s)")
        tracker.feed("1/1 Test #5: repeat.renamed ..................   Passed    0.05 sec\n", now=63.0)
        self.assertEqual(tracker.format_active(now=64.0), "unknown")

        # Cover every CTest completion outcome (denominated, non-denominated, ANSI-colored).
        cases = [
            (10, "case.failed", "1/6 Test #10: case.failed ...................***Failed    1.20 sec"),
            (11, "case.timeout", "2/6 Test #11: case.timeout ..................***Timeout 120.01 sec"),
            (12, "case.not_run", "3/6 Test #12: case.not_run ..................***Not Run (Disabled)   0.00 sec"),
            (13, "case.not_run_plain", "4/6 Test #13: case.not_run_plain ............***Not Run"),
            (14, "case.aborted", "5/6 Test #14: case.aborted ....Subprocess aborted***Exception:   1.21 sec"),
            (15, "case.segfault", "6/6 Test #15: case.segfault .................***Exception: SegFault  0.42 sec"),
            (16, "case.skipped", "    Test #16: case.skipped ..................***Skipped   0.00 sec"),
            (17, "case.ansi", "    Test #17: case.ansi ..................\x1b[32m   Passed\x1b[0m    0.05 sec"),
        ]
        for num, name, done_line in cases:
            tracker.feed(f"    Start {num}: {name}\n", now=100.0)
            self.assertIn(name, tracker.format_active(now=101.0), done_line)
            tracker.feed(done_line + "\n", now=102.0)
            self.assertEqual(tracker.format_active(now=103.0), "unknown", done_line)

    def test_tracker_partial_line_chunks_and_crlf_splits(self) -> None:
        tracker = verify._CTestLogTracker()
        # Partial Start line without '\n' must NOT be registered.
        tracker.feed("Start 7: par", now=10.0)
        self.assertEqual(tracker.format_active(now=20.0), "unknown")
        # Arriving newline completes the line and registers with arrival timestamp.
        tracker.feed("tial_test\n", now=25.0)
        self.assertEqual(tracker.format_active(now=30.0), "partial_test (~5s)")

        # Partial completion line without '\n' must NOT deregister yet.
        tracker.feed("1/2 Test #7: partial_test ...........   Pass", now=31.0)
        self.assertEqual(tracker.format_active(now=32.0), "partial_test (~7s)")
        tracker.feed("ed    0.10 sec\n", now=33.0)
        self.assertEqual(tracker.format_active(now=34.0), "unknown")

        # CRLF split across chunks must NOT fire on '\r' alone.
        tracker.feed("    Start 8: crlf.case\r", now=40.0)
        self.assertEqual(tracker.format_active(now=41.0), "unknown")
        tracker.feed("\n", now=42.0)
        self.assertEqual(tracker.format_active(now=45.0), "crlf.case (~3s)")

        # Oversized single line without '\n' is dropped safely; next line still parses.
        tracker.feed("x" * (verify._PROGRESS_MAX_PENDING_CHARS + 100), now=50.0)
        tracker.feed("more_noise\n    Start 9: after.huge\n", now=51.0)
        self.assertEqual(tracker.format_active(now=55.0), "crlf.case (~13s), after.huge (~4s)")

    def test_no_trailing_output_after_normal_nonzero_and_interrupt(self) -> None:
        for mode in ("ok", "nonzero", "interrupt"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d:
                log = Path(d) / f"{mode}.log"
                stream = _RecordingStream()
                monitors: list[verify._StepProgressMonitor] = []
                orig_cls = verify._StepProgressMonitor

                def make_monitor(*args, **kwargs):
                    m = orig_cls(*args, **kwargs)
                    monitors.append(m)
                    return m

                def fake_run(cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None):
                    stdout.write("    Start 1: active.case\n")
                    stdout.flush()
                    got_hb = stream.wait_for(lambda s: "active.case (~" in s, timeout=10.0)
                    self.assertTrue(got_hb, f"mode={mode} never saw heartbeat: {stream.text()!r}")
                    if mode == "interrupt":
                        raise KeyboardInterrupt
                    return subprocess.CompletedProcess(cmd, 0 if mode == "ok" else 1)

                with (
                    mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                    mock.patch.object(verify, "_StepProgressMonitor", side_effect=make_monitor),
                    mock.patch.object(verify.subprocess, "run", side_effect=fake_run),
                    contextlib.redirect_stderr(stream),
                ):
                    if mode == "interrupt":
                        with self.assertRaises(KeyboardInterrupt):
                            verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.02)
                    else:
                        code, _ = verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.02)
                        self.assertEqual(code, 0 if mode == "ok" else 1)

                self.assertEqual(len(monitors), 1)
                thread = monitors[0]._thread
                self.assertIsNotNone(thread)
                self.assertFalse(thread.is_alive(), f"mode={mode}: monitor thread still alive after return")

                lines_right_after = stream.lines()
                if mode == "interrupt":
                    self.assertFalse(any("finished" in ln for ln in lines_right_after), lines_right_after)
                else:
                    expected_exit = 0 if mode == "ok" else 1
                    self.assertTrue(
                        lines_right_after[-1].startswith(f"verify: p [test] finished (exit {expected_exit},"),
                        lines_right_after,
                    )

                # Negative check: no trailing lines emitted after return/interruption.
                time.sleep(0.15)
                self.assertEqual(stream.lines(), lines_right_after)

        # Non-test stages (configure without log tail; build with Ninja progress tracking).
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "configure.log"
            stream = _RecordingStream()

            def fake_cfg(cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None):
                self.assertTrue(stream.wait_for(lambda s: "verify: p [configure] running (" in s, timeout=10.0))
                return subprocess.CompletedProcess(cmd, 0)

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                mock.patch.object(verify.subprocess, "run", side_effect=fake_cfg),
                contextlib.redirect_stderr(stream),
            ):
                code, _ = verify.run_step(["cmake", "--preset", "p"], log, preset="p", stage="configure", progress_interval=0.02)
            self.assertEqual(code, 0)
            text = stream.text()
            self.assertIn("verify: p [configure] started", text)
            self.assertIn("verify: p [configure] running (", text)
            self.assertNotIn("unconfirmed in log:", text)
            self.assertNotIn("ninja:", text)
            self.assertIn("verify: p [configure] finished (exit 0,", text)

    def test_immediate_sanitized_failure_alerts_while_child_running(self) -> None:
        """CTest Failed/Timeout/Exception/Not Run completions emit immediate sanitized stderr alerts
        BEFORE the step exits, never leak raw failure bodies or workflow commands, ignore ***Skipped,
        and preserve the full raw log intact."""
        child_src = (
            "import pathlib, sys, time\n"
            "gate = pathlib.Path(sys.argv[1])\n"
            "print('Test project /work/build/fake', flush=True)\n"
            "print('    Start 1: suite.bad::error::inject\\x07name', flush=True)\n"
            "print('1/4 Test #1: suite.bad::error::inject\\x07name .....***Failed    1.25 sec', flush=True)\n"
            "print('::error::SECRET_RAW_FAILURE_BODY should never reach stderr', flush=True)\n"
            "print('    Start 2: suite.timed_out', flush=True)\n"
            "print('2/4 Test #2: suite.timed_out .................***Timeout  90.00 sec', flush=True)\n"
            "print('    Start 3: suite.skip_me', flush=True)\n"
            "print('3/4 Test #3: suite.skip_me ...................***Skipped   0.00 sec', flush=True)\n"
            "print('    Start 4: suite.still_running', flush=True)\n"
            "deadline = time.monotonic() + 30.0\n"
            "while not gate.exists():\n"
            "    if time.monotonic() >= deadline:\n"
            "        sys.exit(99)\n"
            "    time.sleep(0.01)\n"
            "print('4/4 Test #4: suite.still_running .............   Passed    0.10 sec', flush=True)\n"
            "print('50% tests passed, 2 tests failed out of 4', flush=True)\n"
            "sys.exit(0)\n"  # deliberately exit 0 to prove alert never overrides exit code
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "fake_fail_ctest.py"
            gate = tmp / "release.gate"
            log = tmp / "verify-fail-test.log"
            script.write_text(child_src, encoding="utf-8")

            stream = _RecordingStream()
            outcome: dict[str, object] = {}

            def worker() -> None:
                try:
                    outcome["result"] = verify.run_step(
                        [sys.executable, str(script), str(gate)],
                        log,
                        preset="linux-gcc-release",
                        stage="test",
                        progress_interval=5.0,  # long heartbeat; alerts must arrive on short poll!
                    )
                except BaseException as exc:
                    outcome["exc"] = exc

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                contextlib.redirect_stderr(stream),
            ):
                t = threading.Thread(target=worker)
                t.start()
                try:
                    # Wait for BOTH failure alerts while the 4th test is still blocked on gate.
                    got_alerts = stream.wait_for(
                        lambda s: (
                            "failure: #1 suite.bad__error__inject_name (Failed, 1.25s)" in s
                            and "failure: #2 suite.timed_out (Timeout, 90.00s)" in s
                        ),
                        timeout=10.0,
                    )
                    self.assertTrue(got_alerts, f"missing immediate alerts; stderr={stream.text()!r}")
                    self.assertTrue(t.is_alive(), "child should still be alive waiting on gate")
                    before = stream.text()
                    self.assertNotIn("SECRET_RAW_FAILURE_BODY", before)
                    self.assertNotIn("::error::", before)
                    self.assertNotIn("\x07", before)
                    self.assertNotIn("suite.skip_me", before)
                    self.assertNotIn("finished", before)
                    self.assertNotIn("running (", before)

                    _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)
                    self.assertFalse(t.is_alive())
                finally:
                    if not gate.exists():
                        _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)

            self.assertNotIn("exc", outcome, str(outcome.get("exc")))
            code, _ = outcome["result"]  # type: ignore[misc]
            self.assertEqual(code, 0, "immediate failure alerts must not alter run_step exit code")
            raw_log = log.read_text(encoding="utf-8")
            self.assertIn("::error::SECRET_RAW_FAILURE_BODY should never reach stderr", raw_log)
            self.assertIn("50% tests passed, 2 tests failed out of 4", raw_log)

    def test_failure_burst_and_total_aggregation(self) -> None:
        stream = _RecordingStream()
        mon = verify._StepProgressMonitor(
            preset="p",
            stage="test",
            log=Path("unused.log"),
            start_time=0.0,
            interval=60.0,
            stream=stream,
        )
        # Single burst of 8 failures -> emit first 3 + "+5 more in batch (total 8)".
        burst = [(i, f"t.{i}", "Failed", "0.10") for i in range(1, 9)]
        mon._emit_failures(burst)
        lines = stream.lines()
        self.assertEqual(len(lines), 4, lines)
        self.assertIn("#1 t.1 (Failed, 0.10s)", lines[0])
        self.assertIn("#3 t.3 (Failed, 0.10s)", lines[2])
        self.assertIn("+5 more in batch (total 8)", lines[3])

        # Drain through the total cap (20 individual lines) and verify storm aggregation.
        for batch_idx in range(10):
            base = 100 + batch_idx * 3
            mon._emit_failures([(base + j, f"s.{base + j}", "Timeout", "10.00") for j in range(3)])
        all_lines = stream.lines()
        individual = [ln for ln in all_lines if "failure: #" in ln]
        self.assertEqual(len(individual), verify.CI_FAILURE_TOTAL_MAX)
        self.assertEqual(sum("further failures aggregated" in ln for ln in all_lines), 1)
        self.assertGreater(mon._suppressed_since_heartbeat, 0)

        # Verify Not Run (without seconds) and Exception categories as well.
        tracker = verify._CTestLogTracker()
        tracker.feed(
            "1/3 Test #5: a.notrun ............***Not Run\n"
            "2/3 Test #6: a.abort ...Subprocess aborted***Exception:   0.50 sec\n"
            "3/3 Test #7: a.skip ..............***Skipped   0.00 sec\n",
            now=10.0,
        )
        self.assertEqual(
            tracker.drain_failures(),
            [(5, "a.notrun", "Not Run", None), (6, "a.abort", "Exception", "0.50")],
        )

    def test_build_stage_ninja_live_progress_and_fallback(self) -> None:
        # 1. Live Ninja progress visible BEFORE fake build exits, without leaking compiler lines.
        child_src = (
            "import pathlib, sys, time\n"
            "gate = pathlib.Path(sys.argv[1])\n"
            "print('[0/2] Re-checking globbed directories...', flush=True)\n"
            "print('[1/10] Building CXX object SECRET_PATH/a.cpp.o', flush=True)\n"
            "print('[4/10] Building CXX object SECRET_PATH/d.cpp.o', flush=True)\n"
            "deadline = time.monotonic() + 30.0\n"
            "while not gate.exists() and time.monotonic() < deadline:\n"
            "    time.sleep(0.01)\n"
            "print('[10/10] Linking CXX executable app', flush=True)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "fake_build.py"
            gate = tmp / "build.gate"
            log = tmp / "verify-p-build.log"
            script.write_text(child_src, encoding="utf-8")

            stream = _RecordingStream()
            outcome: dict[str, object] = {}

            def worker() -> None:
                outcome["result"] = verify.run_step(
                    [sys.executable, str(script), str(gate)],
                    log,
                    preset="linux-gcc-release",
                    stage="build",
                    progress_interval=0.05,
                )

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                contextlib.redirect_stderr(stream),
            ):
                t = threading.Thread(target=worker)
                t.start()
                try:
                    got_hb = stream.wait_for(
                        lambda s: "ninja: 4/10 (last update " in s,
                        timeout=10.0,
                    )
                    self.assertTrue(got_hb, f"missing ninja progress; stderr={stream.text()!r}")
                    self.assertTrue(t.is_alive(), "fake build should still be waiting on gate")
                    before = stream.text()
                    self.assertIn("verify: linux-gcc-release [build] started", before)
                    self.assertNotIn("SECRET_PATH", before)
                    self.assertNotIn("Building CXX", before)
                    self.assertNotIn("unconfirmed in log:", before)
                    _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)
                    self.assertFalse(t.is_alive())
                finally:
                    if not gate.exists():
                        _write_atomic(gate, "go\n")
                    t.join(timeout=15.0)

            code, _ = outcome["result"]  # type: ignore[misc]
            self.assertEqual(code, 0)
            self.assertIn("verify: linux-gcc-release [build] finished (exit 0,", stream.text())

        # 2. Non-Ninja / empty build output degrades to ninja: unknown cleanly.
        tracker = verify._BuildLogTracker()
        self.assertEqual(tracker.format_progress(now=10.0), "unknown")
        tracker.feed("plain make output without ninja brackets\n", now=12.0)
        self.assertEqual(tracker.format_progress(now=15.0), "unknown")
        tracker.feed("[3/20] Compiling foo.cpp\n", now=20.0)
        self.assertEqual(tracker.format_progress(now=27.0), "3/20 (last update 7s ago)")
        # Duplicate [3/20] must NOT reset last_update.
        tracker.feed("[3/20] Repeated status\n", now=26.0)
        self.assertEqual(tracker.format_progress(now=27.0), "3/20 (last update 7s ago)")
        tracker.mark_unreadable()
        self.assertEqual(tracker.format_progress(now=30.0), "unknown")

    def test_challenger_regressions_redos_multiline_regex_and_start_interrupt(self) -> None:
        # 1. Linear-time matching on adversarial 65,000-space lines (no catastrophic backtracking)
        #    and bounded digit fields (>4300-digit numbers do not raise ValueError / degrade state).
        tracker = verify._CTestLogTracker()
        t0 = time.monotonic()
        tracker.feed("Test #1: foo" + " " * 65000 + "bar\n", now=1.0)
        tracker.feed("Test #1: foo" + " " * 65000 + "1.00 sec\n", now=1.0)
        tracker.feed("Test #1: foo .... x" + " " * 65000 + "bar sec\n", now=1.0)
        # Split across two 65k chunks exceeds _PROGRESS_MAX_PENDING_CHARS and is dropped safely.
        tracker.feed("Test #1: foo .... x" + " " * 65000, now=1.0)
        tracker.feed(" " * 65000 + "bar sec\n", now=1.0)
        tracker.feed("Test #" + "9" * 5000 + ": huge.num ............***Failed 1.00 sec\n", now=1.0)
        self.assertLess(time.monotonic() - t0, 0.25, "CTest line parsing took too long on adversarial input")
        tracker.feed("    Start 2: still.healthy\n", now=2.0)
        self.assertEqual(tracker.format_active(now=5.0), "still.healthy (~3s)")

        # 1b. Right-aligned CTest test numbers (Test   #1:, Test  #15: in >=100-test suites)
        #     deregister cleanly and emit failure alerts for every number width.
        tracker_pad = verify._CTestLogTracker()
        for idx, pad in ((1, "   "), (15, "  "), (105, " ")):
            tracker_pad.feed(f"        Start{pad}{idx}: t{idx:03d}_fail\n", now=10.0)
            tracker_pad.feed(
                f"{idx:3d}/105 Test{pad}#{idx}: t{idx:03d}_fail ........................***Failed    0.01 sec\n",
                now=11.0,
            )
        tracker_pad.feed("        Start   2: t002_pass\n", now=10.0)
        tracker_pad.feed("  2/105 Test   #2: t002_pass ........................   Passed    0.01 sec\n", now=11.0)
        self.assertEqual(tracker_pad.format_active(now=12.0), "unknown")
        self.assertEqual(
            tracker_pad.drain_failures(),
            [
                (1, "t001_fail", "Failed", "0.01"),
                (15, "t015_fail", "Failed", "0.01"),
                (105, "t105_fail", "Failed", "0.01"),
            ],
        )

        # 2. Real CTest two-line PASS_REGULAR_EXPRESSION failure (no same-line 'sec') and
        #    PASS/FAIL_REGULAR_EXPRESSION mentioning '***Skipped' or '***Timeout' both classify as Failed.
        tracker2 = verify._CTestLogTracker()
        tracker2.feed("    Start 1: config.boundary_check\n", now=10.0)
        tracker2.feed(
            "  1/100 Test   #1: config.boundary_check ............***Failed  Required regular expression not found. Regex=[***Skipped\n"
            "]  0.02 sec\n",
            now=11.0,
        )
        self.assertEqual(tracker2.format_active(now=12.0), "unknown")
        self.assertEqual(tracker2.drain_failures(), [(1, "config.boundary_check", "Failed", None)])

        tracker2.feed("    Start 2: suite.fail_regex_skipword\n", now=13.0)
        tracker2.feed(
            "  2/100 Test   #2: suite.fail_regex_skipword ........***Failed  Error regular expression found in output. Regex=[***Timeout]  0.01 sec\n",
            now=14.0,
        )
        self.assertEqual(tracker2.format_active(now=15.0), "unknown")
        self.assertEqual(tracker2.drain_failures(), [(2, "suite.fail_regex_skipword", "Failed", "0.01")])

        # 3. KeyboardInterrupt raised right after Thread.start() launches the OS thread still joins it.
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "start_interrupt.log"
            stream = _RecordingStream()
            started_threads: list[threading.Thread] = []
            orig_start = threading.Thread.start

            def interrupting_start(self_thread: threading.Thread) -> None:
                orig_start(self_thread)
                if self_thread.name.startswith("verify-progress-"):
                    started_threads.append(self_thread)
                    raise KeyboardInterrupt

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                mock.patch.object(threading.Thread, "start", interrupting_start),
                contextlib.redirect_stderr(stream),
            ):
                with self.assertRaises(KeyboardInterrupt):
                    verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.05)

            self.assertEqual(len(started_threads), 1)
            self.assertFalse(started_threads[0].is_alive(), "monitor thread leaked after KeyboardInterrupt in start()")


    def test_non_ci_and_json_invariance(self) -> None:
        preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
        base_env = {
            k: v for k, v in os.environ.items()
            if k not in ("GITHUB_ACTIONS", job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)
        }
        payloads: dict[str, dict] = {}
        logs_by_mode: dict[str, str] = {}

        for mode, env_extra in (("unset", {}), ("false", {"GITHUB_ACTIONS": "false"}), ("ci", {"GITHUB_ACTIONS": "true"})):
            with tempfile.TemporaryDirectory() as d:
                tmp = Path(d)
                bin_dir = tmp / "bin"
                _make_fake_cmake_ctest(bin_dir, tmp / "cmake.txt", tmp / "ctest.txt")
                env = {**base_env, **env_extra, "PATH": str(bin_dir) + os.pathsep + base_env.get("PATH", "")}
                tag = f"test-ci-inv-{mode}"
                run = subprocess.run(
                    [sys.executable, str(VERIFY), preset, "--tag", tag, "--no-build", "--json"],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    stdin=subprocess.DEVNULL, env=env,
                )
                self.assertEqual(run.returncode, 0, f"mode={mode}: stdout={run.stdout!r} stderr={run.stderr!r}")
                if mode in ("unset", "false"):
                    self.assertEqual(run.stderr, "", f"mode={mode} emitted unexpected stderr: {run.stderr!r}")
                else:
                    self.assertIn(f"verify: {preset} [test] started", run.stderr)
                    self.assertIn(f"verify: {preset} [test] finished (exit 0,", run.stderr)

                data = json.loads(run.stdout)
                self.assertEqual(data["vehicle_sil_verify"], 1)
                self.assertTrue(data["ok"])
                # Normalize tag-dependent log paths and wall-clock seconds for exact structural equality.
                res = data["results"][0]
                test_log = ROOT / res["logs"]["test"]
                logs_by_mode[mode] = test_log.read_text(encoding="utf-8").splitlines()[1:]  # skip "$ <tmp-ctest-path>"
                res["logs"] = {}
                res["seconds"] = {}
                payloads[mode] = data

        self.assertEqual(payloads["unset"], payloads["false"])
        self.assertEqual(payloads["unset"], payloads["ci"])
        self.assertEqual(logs_by_mode["unset"], logs_by_mode["false"])
        self.assertEqual(logs_by_mode["unset"], logs_by_mode["ci"])

    def test_fault_tolerance_unreadable_decode_error_and_stderr_error(self) -> None:
        # 1. Unreadable log on open("r") does not alter exit code and reports unknown.
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "unreadable.log"
            stream = _RecordingStream()
            real_open = open

            def flaky_open(file, mode="r", *args, **kwargs):
                if Path(file) == log and "r" in mode:
                    raise PermissionError("simulated unreadable log")
                return real_open(file, mode, *args, **kwargs)

            def fake_run(cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None):
                self.assertTrue(stream.wait_for(lambda s: "unconfirmed in log: unknown" in s, timeout=10.0))
                return subprocess.CompletedProcess(cmd, 7)

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                mock.patch("builtins.open", side_effect=flaky_open),
                mock.patch.object(verify.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stderr(stream),
            ):
                code, _ = verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.02)
            self.assertEqual(code, 7)
            self.assertIn("unconfirmed in log: unknown", stream.text())

        # 2. Mid-run decode/read failure resets active state to unknown and preserves exit code.
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "decode_glitch.log"
            stream = _RecordingStream()
            real_open = open

            class GlitchReader:
                def __init__(self) -> None:
                    self._calls = 0

                def read(self, _n: int = -1) -> str:
                    self._calls += 1
                    if self._calls == 1:
                        return "    Start 1: stale.before_glitch\n"
                    raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "simulated glitch")

                def close(self) -> None:
                    pass

            def glitch_open(file, mode="r", *args, **kwargs):
                if Path(file) == log and "r" in mode:
                    return GlitchReader()
                return real_open(file, mode, *args, **kwargs)

            def fake_run(cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None):
                self.assertTrue(stream.wait_for(lambda s: "unconfirmed in log: unknown" in s, timeout=10.0))
                return subprocess.CompletedProcess(cmd, 0)

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                mock.patch("builtins.open", side_effect=glitch_open),
                mock.patch.object(verify.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stderr(stream),
            ):
                code, _ = verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.02)
            self.assertEqual(code, 0)
            self.assertIn("unconfirmed in log: unknown", stream.text())

        # 3. Real invalid UTF-8 bytes in log do not break monitor or exit code.
        child_bad_utf8 = (
            "import pathlib, sys, time\n"
            "gate = pathlib.Path(sys.argv[1])\n"
            "sys.stdout.buffer.write(b'\\xff\\xfe\\x80\\n    Start 3: valid.after_bytes\\n')\n"
            "sys.stdout.buffer.flush()\n"
            "deadline = time.monotonic() + 30.0\n"
            "while not gate.exists() and time.monotonic() < deadline:\n"
            "    time.sleep(0.01)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "bad_utf8.py"
            gate = tmp / "gate"
            log = tmp / "bad_utf8.log"
            script.write_text(child_bad_utf8, encoding="utf-8")
            stream = _RecordingStream()
            result_box: dict[str, int] = {}

            def worker() -> None:
                code, _ = verify.run_step(
                    [sys.executable, str(script), str(gate)],
                    log,
                    preset="p",
                    stage="test",
                    progress_interval=0.03,
                )
                result_box["code"] = code

            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                contextlib.redirect_stderr(stream),
            ):
                t = threading.Thread(target=worker)
                t.start()
                try:
                    self.assertTrue(stream.wait_for(lambda s: "valid.after_bytes (~" in s, timeout=15.0))
                finally:
                    _write_atomic(gate, "done\n")
                    t.join(timeout=15.0)
            self.assertEqual(result_box.get("code"), 0)

        # 4. Broken stderr stream does not fail run_step.
        class BrokenStderr:
            def write(self, _text: str) -> int:
                raise OSError("broken pipe")

            def flush(self) -> None:
                raise OSError("broken pipe")

        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "broken_stderr.log"
            with (
                mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                mock.patch.object(verify.subprocess, "run", return_value=subprocess.CompletedProcess(["ctest"], 0)),
                contextlib.redirect_stderr(BrokenStderr()),
            ):
                code, _ = verify.run_step(["ctest"], log, preset="p", stage="test", progress_interval=0.02)
            self.assertEqual(code, 0)



class TestStageTimeoutTest(unittest.TestCase):
    def test_silent_child_within_limit_succeeds(self) -> None:
        """Silence alone must never trigger a stage timeout when the child finishes in time."""
        child_src = (
            "import sys, time\n"
            "time.sleep(0.08)\n"
            "print('1/1 Test #1: silent.ok ....................   Passed    0.08 sec', flush=True)\n"
            "print('100% tests passed, 0 tests failed out of 1', flush=True)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "silent_ok.py"
            log = tmp / "silent.log"
            script.write_text(child_src, encoding="utf-8")
            out = verify._run_step_detailed(
                [sys.executable, str(script)],
                log,
                preset="linux-gcc-release",
                stage="test",
                stage_timeout=10.0,
            )
            self.assertEqual(out.code, 0)
            self.assertFalse(out.timed_out)

    def test_stage_timeout_stops_grandchild_and_preserves_alerts_log_and_partial_junit(self) -> None:
        """Exceeding --test-stage-timeout stops the child and its grandchild, preserves live failure
        alerts emitted before cutoff, preserves the raw log and partial JUnit XML, and reports the
        stage timeout reason without overwriting it with a missing-summary note."""
        if os.name == "nt":
            self.skipTest("POSIX process-group grandchild verification")
        child_src = (
            "import os, pathlib, subprocess, sys, time\n"
            "pid_file = pathlib.Path(sys.argv[1])\n"
            "junit_file = pathlib.Path(sys.argv[2])\n"
            "grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
            "pid_file.write_text(str(grand.pid), encoding='utf-8')\n"
            "junit_file.write_text('<testsuite tests=\"2\"><testcase name=\"seq.t1\"/></testsuite>\\n', encoding='utf-8')\n"
            "print('Test project /work/build/fake', flush=True)\n"
            "print('    Start 1: seq.timeout_one', flush=True)\n"
            "print('1/3 Test #1: seq.timeout_one ..............***Timeout 180.00 sec', flush=True)\n"
            "print('    Start 2: seq.timeout_two', flush=True)\n"
            "print('2/3 Test #2: seq.timeout_two ..............***Timeout 180.00 sec', flush=True)\n"
            "print('    Start 3: seq.stuck_three', flush=True)\n"
            "time.sleep(60)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "fake_ctest_timeout.py"
            pid_file = tmp / "grand.pid"
            script.write_text(child_src, encoding="utf-8")
            tag = "test-stage-cap-reap"
            preset = "linux-gcc-release"
            base = verify.LOG_DIR / f"{tag}-{preset}"
            test_log = Path(f"{base}-test.log")
            junit_file = Path(f"{base}.junit.xml")

            fake_ctest = tmp / "fake_ctest.sh"
            fake_ctest.write_text(
                f"#!/bin/sh\nexec {sys.executable!r} {str(script)!r} {str(pid_file)!r} {str(junit_file)!r}\n",
                encoding="utf-8",
            )
            fake_ctest.chmod(0o755)

            args = argparse.Namespace(
                no_build=True,
                no_configure=True,
                no_werror=False,
                cmake_arg=None,
                jobs=1,
                targets=None,
                tag=tag,
                tests=None,
                exclude=None,
                labels=None,
                exclude_labels=None,
                repeat=1,
                timeout=None,
                test_stage_timeout=0.45,
            )
            stream = _RecordingStream()
            verify.LOG_DIR.mkdir(parents=True, exist_ok=True)
            try:
                with (
                    mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False),
                    mock.patch.object(verify, "CI_PROGRESS_POLL_S", 0.02),
                    contextlib.redirect_stderr(stream),
                ):
                    res = verify.run_preset(preset, args, test_jobs=1, ctest=str(fake_ctest))

                self.assertFalse(res.ok)
                self.assertEqual(res.stage, "test")
                self.assertIsNotNone(res.note)
                assert res.note is not None
                self.assertIn("test stage timed out after", res.note)
                self.assertIn("limit 0.45 s", res.note)
                self.assertNotIn("without its summary", res.note)
                self.assertIn("test", res.logs)
                self.assertIn("junit", res.logs)
                self.assertTrue(test_log.exists())
                self.assertTrue(junit_file.exists())
                raw = test_log.read_text(encoding="utf-8")
                self.assertIn("seq.timeout_one", raw)
                self.assertIn("seq.stuck_three", raw)

                err_text = stream.text()
                self.assertIn("failure: #1 seq.timeout_one (Timeout, 180.00s)", err_text)
                self.assertIn("failure: #2 seq.timeout_two (Timeout, 180.00s)", err_text)
                self.assertIn("stage timeout after", err_text)
                self.assertIn("finished (stage timeout, exit", err_text)

                # Verify grandchild process was terminated by process-group stop.
                self.assertTrue(pid_file.exists(), "grandchild pid was never written")
                grand_pid = int(pid_file.read_text(encoding="utf-8").strip())
                deadline = time.monotonic() + 5.0
                alive = True
                while time.monotonic() < deadline:
                    try:
                        os.kill(grand_pid, 0)
                    except ProcessLookupError:
                        alive = False
                        break
                    time.sleep(0.05)
                self.assertFalse(alive, f"grandchild pid {grand_pid} survived stage timeout")
            finally:
                for p in (test_log, junit_file):
                    p.unlink(missing_ok=True)

    def test_stage_timeout_forces_failure_even_when_child_exits_zero_and_reaps_on_windows_path(self) -> None:
        """If the child exits 0 in response to stop_group (or on Windows taskkill path), stage timeout
        still marks the step failed and reaps the direct child."""
        child_src = (
            "import signal, sys, time\n"
            "signal.signal(signal.SIGINT, lambda *_: sys.exit(0))\n"
            "signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))\n"
            "print('Test project /work/build/fake', flush=True)\n"
            "print('    Start 1: traps.exit_zero', flush=True)\n"
            "time.sleep(60)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "exit_zero_on_stop.py"
            log = tmp / "exit_zero.log"
            script.write_text(child_src, encoding="utf-8")
            stream = _RecordingStream()
            with contextlib.redirect_stderr(stream):
                out = verify._run_step_detailed(
                    [sys.executable, str(script)],
                    log,
                    preset="p",
                    stage="test",
                    stage_timeout=0.15,
                )
            self.assertTrue(out.timed_out)
            self.assertNotEqual(out.code, 0, "stage timeout must never report exit code 0")

        # Simulate Windows path where stop_group calls taskkill /T /F /PID and returns without waiting;
        # verify _run_step_detailed reaps the direct child via proc.wait() and still forces non-zero code.
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "win_sim.log"
            wait_calls: list[object] = []

            class FakeWinProc:
                pid = 42424
                returncode: int | None = None

                def wait(self, timeout=None):
                    wait_calls.append(timeout)
                    if len(wait_calls) == 1:
                        raise subprocess.TimeoutExpired(["ctest"], timeout)
                    self.returncode = 0  # child returned 0 on stop; must still fail!
                    return 0

                def poll(self):
                    return self.returncode

                def kill(self):
                    self.returncode = 1

            stop_calls: list[object] = []
            with (
                mock.patch.object(verify.subprocess, "Popen", return_value=FakeWinProc()),
                mock.patch.object(verify.verify_common, "stop_group", side_effect=stop_calls.append),
                contextlib.redirect_stderr(_RecordingStream()),
            ):
                out = verify._run_step_detailed(["ctest"], log, preset="windows-mingw-release", stage="test", stage_timeout=0.05)
            self.assertEqual(len(stop_calls), 1)
            self.assertGreaterEqual(len(wait_calls), 2, "direct child must be reaped after stop_group")
            self.assertTrue(out.timed_out)
            self.assertNotEqual(out.code, 0)

    def test_stage_timeout_distinguished_from_keyboard_interrupt_and_cli_validation(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "ki.log"
            stopped: list[object] = []

            class FakeProc:
                pid = 99999
                returncode: int | None = None

                def wait(self, timeout=None):
                    if not stopped:
                        raise KeyboardInterrupt
                    self.returncode = -2
                    return -2

                def poll(self):
                    return self.returncode

            with (
                mock.patch.object(verify.subprocess, "Popen", return_value=FakeProc()),
                mock.patch.object(verify.verify_common, "stop_group", side_effect=stopped.append),
            ):
                with self.assertRaises(KeyboardInterrupt):
                    verify._run_step_detailed(["ctest"], log, preset="p", stage="test", stage_timeout=10.0)
            self.assertEqual(len(stopped), 1)

        # CLI validation: --test-stage-timeout < 1 must exit 2.
        preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
        run = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--no-build", "--test-stage-timeout", "0"],
            capture_output=True, text=True, stdin=subprocess.DEVNULL,
        )
        self.assertEqual(run.returncode, 2)
        self.assertIn("--test-stage-timeout must be 1 or more", run.stderr)

    def test_stop_group_oserror_mid_teardown_interrupt_and_sigterm_no_orphans(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX process-group teardown signal verification")
        import signal as sig

        # 1. stop_group raising OSError falls back to SIGKILL + reap and still returns timed_out=True, code=124.
        child_src = (
            "import os, pathlib, signal, sys, time\n"
            "signal.signal(signal.SIGINT, signal.SIG_IGN)\n"
            "pathlib.Path(sys.argv[1]).write_text(str(os.getpid()), encoding='utf-8')\n"
            "time.sleep(60)\n"
        )
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "ign_child.py"
            pid_file = tmp / "child.pid"
            log = tmp / "oserr.log"
            script.write_text(child_src, encoding="utf-8")
            with (
                mock.patch.object(verify.verify_common, "stop_group", side_effect=OSError("simulated stop failure")),
                contextlib.redirect_stderr(_RecordingStream()),
            ):
                out = verify._run_step_detailed(
                    [sys.executable, str(script), str(pid_file)],
                    log, preset="p", stage="test", stage_timeout=0.15,
                )
            self.assertTrue(out.timed_out)
            self.assertNotEqual(out.code, 0)
            if pid_file.exists():
                cpid = int(pid_file.read_text(encoding="utf-8").strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(cpid, 0)

        # 2. KeyboardInterrupt arriving inside stop_group escalates to SIGKILL + reap and re-raises.
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            script = tmp / "ign_child2.py"
            pid_file = tmp / "child2.pid"
            log = tmp / "ki_stop.log"
            script.write_text(child_src, encoding="utf-8")
            with (
                mock.patch.object(verify.verify_common, "stop_group", side_effect=KeyboardInterrupt),
                contextlib.redirect_stderr(_RecordingStream()),
            ):
                with self.assertRaises(KeyboardInterrupt):
                    verify._run_step_detailed(
                        [sys.executable, str(script), str(pid_file)],
                        log, preset="p", stage="test", stage_timeout=0.15,
                    )
            if pid_file.exists():
                cpid = int(pid_file.read_text(encoding="utf-8").strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(cpid, 0)

        # 3. SIGTERM to verify.py with --test-stage-timeout stops the detached session (no orphaned child).
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            bin_dir = tmp / "bin"
            bin_dir.mkdir()
            pid_file = tmp / "ctest.pid"
            fake_ctest = bin_dir / "ctest"
            fake_ctest.write_text(
                f"#!/bin/sh\necho $$ > {str(pid_file)!r}\nexec {sys.executable!r} -c 'import time; time.sleep(60)'\n",
                encoding="utf-8",
            )
            fake_ctest.chmod(0o755)
            env = {
                **os.environ,
                "PATH": str(bin_dir) + os.pathsep + os.environ.get("PATH", ""),
            }
            tag = "test-sigterm-reap"
            proc = subprocess.Popen(
                [sys.executable, str(VERIFY), "linux-gcc-debug", "--no-build", "--tag", tag, "--test-stage-timeout", "30"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, stdin=subprocess.DEVNULL, env=env,
            )
            try:
                deadline = time.monotonic() + 10.0
                while not pid_file.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(pid_file.exists(), "fake ctest did not start in time")
                cpid = int(pid_file.read_text(encoding="utf-8").strip())
                proc.send_signal(sig.SIGTERM)
                rc = proc.wait(timeout=15.0)
                self.assertEqual(rc, 130)
                wait_dead = time.monotonic() + 5.0
                alive = True
                while time.monotonic() < wait_dead:
                    try:
                        os.kill(cpid, 0)
                    except ProcessLookupError:
                        alive = False
                        break
                    time.sleep(0.05)
                self.assertFalse(alive, f"child pid {cpid} orphaned after SIGTERM to verify.py")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5.0)
                for p in (
                    verify.LOG_DIR / f"{tag}-linux-gcc-debug-test.log",
                    verify.LOG_DIR / f"{tag}-linux-gcc-debug.junit.xml",
                ):
                    p.unlink(missing_ok=True)


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_") and callable(test):
            test()
    suite = unittest.TestSuite([
        unittest.defaultTestLoader.loadTestsFromTestCase(CiLiveProgressTest),
        unittest.defaultTestLoader.loadTestsFromTestCase(TestStageTimeoutTest),
    ])
    runner_res = unittest.TextTestRunner(verbosity=1).run(suite)
    if not runner_res.wasSuccessful():
        failures.append(f"verify unit tests ({len(runner_res.failures)} failed, {len(runner_res.errors)} errors)")
    if failures:
        print(f"test_verify: {len(failures)} failed")
        sys.exit(1)
    print("test_verify: passed")
