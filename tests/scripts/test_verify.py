# SPDX-License-Identifier: MIT
"""Tests of scripts/verify.py: --summarize on CTest/build/missing logs, --slowest, --cmake-arg,
ctest filter forwarding, --no-build, and CMakePresets.json parsing/cycle guards.

    python tests/scripts/test_verify.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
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


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_") and callable(test):
            test()
    if failures:
        print(f"test_verify: {len(failures)} failed")
        sys.exit(1)
    print("test_verify: passed")
