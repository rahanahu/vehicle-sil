# SPDX-License-Identifier: MIT
"""Tests of scripts/verify.py --summarize on made-up ctest logs: a failing test whose output is longer than the
lines the summary shows still has its FAIL line in the summary, below its first lines; a short output is shown
whole, once.

    python tests/scripts/test_verify.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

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
    """A ctest log (--output-on-failure) in which launch_run.long fails with `output` and launch_run.fine passes."""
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


def summarize(text: str, extra_args: list[str] | None = None,
              extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "verify-linux-gcc-debug-test.log"
        log.write_text(text, encoding="utf-8")
        env = {k: v for k, v in os.environ.items()
               if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        if extra_env:
            env.update(extra_env)
        cmd = [sys.executable, str(VERIFY), "--summarize", str(log), *(extra_args or [])]
        return subprocess.run(cmd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env)


def test_a_fail_line_far_down_is_shown() -> None:
    output = [f"[launch_run] step {i}" for i in range(40)]
    output[30] = "FAIL: the JSON has no traffic before the findings"
    output[35] = "Error: Engine left the simulation"
    run = summarize(ctest_log(output))
    out = run.stdout
    check(run.returncode == 1, f"a failed test: exit code 1, not {run.returncode}")
    check("    [launch_run] step 0\n" in out and "    [launch_run] step 14\n" in out,
          "the first 15 lines of the output are shown:\n" + out)
    check("    [launch_run] step 15\n" not in out, "the 16th line is not shown:\n" + out)
    check("    ...\n    FAIL: the JSON has no traffic before the findings\n    Error: Engine left the simulation\n" in out,
          "the FAIL and Error lines further down follow the first lines, after '...':\n" + out)


def test_a_short_output_is_shown_once() -> None:
    output = ["FAIL: Hand ended with 3, as its behaviour says", "[launch_run] the logs:"]
    out = summarize(ctest_log(output)).stdout
    check(out.count("FAIL: Hand ended with 3") == 1 and "    ...\n" not in out,
          "a FAIL line among the first lines is shown once, with no '...':\n" + out)


def test_at_most_five_lines_further_down() -> None:
    output = [f"[launch_run] step {i}" for i in range(15)] + [f"FAIL: check {i}" for i in range(8)]
    out = summarize(ctest_log(output)).stdout
    check("FAIL: check 4\n" in out and "FAIL: check 5" not in out, "five lines further down at most:\n" + out)


def test_cmake_arg_is_forwarded_to_configure() -> None:
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        cmake_calls = tmp / "cmake-calls.txt"
        if os.name == "nt":
            (bin_dir / "cmake.bat").write_text(
                f'@echo off\r\necho %* >> "{cmake_calls}"\r\nexit /b 0\r\n', encoding="utf-8")
            (bin_dir / "ctest.bat").write_text(
                '@echo off\r\necho 100%% tests passed out of 1\r\nexit /b 0\r\n', encoding="utf-8")
        else:
            cmake_sh = bin_dir / "cmake"
            cmake_sh.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {cmake_calls!s}\nexit 0\n", encoding="utf-8")
            cmake_sh.chmod(0o755)
            ctest_sh = bin_dir / "ctest"
            ctest_sh.write_text("#!/bin/sh\necho '100% tests passed out of 1'\nexit 0\n", encoding="utf-8")
            ctest_sh.chmod(0o755)
        env = {k: v for k, v in os.environ.items()
               if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        env["PATH"] = str(bin_dir) + os.pathsep + env.get("PATH", "")
        preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
        run = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--tag", "test-cmake-arg",
             "--cmake-arg", "-DCMAKE_C_FLAGS_DEBUG=-g1", "--cmake-arg=-DCMAKE_CXX_FLAGS_DEBUG=-g1"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(run.returncode == 0, f"verify.py --cmake-arg exited {run.returncode}: {run.stdout}\n{run.stderr}")
        calls = cmake_calls.read_text(encoding="utf-8").splitlines() if cmake_calls.exists() else []
        check(len(calls) >= 1 and "-DCMAKE_C_FLAGS_DEBUG=-g1" in calls[0] and "-DCMAKE_CXX_FLAGS_DEBUG=-g1" in calls[0],
              f"configure received --cmake-arg values: {calls}")


def _make_fake_cmake_ctest(bin_dir: Path, cmake_calls: Path, ctest_calls: Path) -> None:
    bin_dir.mkdir(exist_ok=True)
    if os.name == "nt":
        (bin_dir / "cmake.bat").write_text(
            f'@echo off\r\necho %* >> "{cmake_calls}"\r\nexit /b 0\r\n', encoding="utf-8")
        (bin_dir / "ctest.bat").write_text(
            f'@echo off\r\necho %* >> "{ctest_calls}"\r\necho 100%% tests passed out of 1\r\nexit /b 0\r\n',
            encoding="utf-8")
    else:
        cmake_sh = bin_dir / "cmake"
        cmake_sh.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{cmake_calls!s}\"\nexit 0\n", encoding="utf-8")
        cmake_sh.chmod(0o755)
        ctest_sh = bin_dir / "ctest"
        ctest_sh.write_text(
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{ctest_calls!s}\"\necho '100% tests passed out of 1'\nexit 0\n",
            encoding="utf-8")
        ctest_sh.chmod(0o755)


def test_ctest_filters_and_no_build() -> None:
    preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
    base_env = {k: v for k, v in os.environ.items()
                if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}

    # 1. -L, -LE, -E forwarded to ctest alongside --tests
    # Avoid '^' in the test regex: cmd.exe strips unquoted '^' when running a fake ctest.bat on Windows.
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir = tmp / "bin"
        cmake_calls = tmp / "cmake.txt"
        ctest_calls = tmp / "ctest.txt"
        _make_fake_cmake_ctest(bin_dir, cmake_calls, ctest_calls)
        env = {**base_env, "PATH": str(bin_dir) + os.pathsep + base_env.get("PATH", "")}
        run = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--tag", "test-filters", "--no-configure",
             "--tests", "launch_run", "-E", "slow", "-L", "config", "-LE", "integration"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(run.returncode == 0, f"verify.py filters exited {run.returncode}: {run.stdout}\n{run.stderr}")
        ctest_lines = ctest_calls.read_text(encoding="utf-8").splitlines() if ctest_calls.exists() else []
        check(len(ctest_lines) == 1, f"expected 1 ctest call, got {ctest_lines}")
        if ctest_lines:
            line = ctest_lines[0]
            for token in ("-R launch_run", "-E slow", "-L config", "-LE integration"):
                check(token in line, f"ctest call missing {token!r}: {line}")

    # 2. --no-build skips both configure and build (cmake is never invoked)
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir = tmp / "bin"
        cmake_calls = tmp / "cmake.txt"
        ctest_calls = tmp / "ctest.txt"
        _make_fake_cmake_ctest(bin_dir, cmake_calls, ctest_calls)
        env = {**base_env, "PATH": str(bin_dir) + os.pathsep + base_env.get("PATH", "")}
        run = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--tag", "test-nobuild", "--no-build",
             "--labels", "unit", "--exclude-labels", "integration", "--exclude", "flaky"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(run.returncode == 0, f"verify.py --no-build exited {run.returncode}: {run.stdout}\n{run.stderr}")
        check(not cmake_calls.exists(), f"--no-build should not invoke cmake, got: {cmake_calls}")
        ctest_lines = ctest_calls.read_text(encoding="utf-8").splitlines() if ctest_calls.exists() else []
        check(len(ctest_lines) == 1, f"--no-build expected 1 ctest call, got {ctest_lines}")
        if ctest_lines:
            line = ctest_lines[0]
            for token in ("-E flaky", "-L unit", "-LE integration"):
                check(token in line, f"--no-build ctest call missing {token!r}: {line}")

    # 3. --no-build conflicts with --targets and --cmake-arg (exit 2)
    for extra in (["--targets", "foo"], ["--cmake-arg=-DFOO=ON"]):
        bad = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--no-build", *extra],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=base_env,
        )
        check(bad.returncode == 2, f"--no-build {extra} exited {bad.returncode}, expected 2: {bad.stderr}")
        check("--no-build" in bad.stderr, f"--no-build {extra} stderr missing hint: {bad.stderr}")


def test_linux_presets_derived_from_cmake_presets() -> None:
    known = verify.load_presets()
    check("windows-mingw-control" in known and known["windows-mingw-control"]["host"] == "Windows",
          f"windows-mingw-control present with Windows host: {known.get('windows-mingw-control')}")
    check(verify.default_linux_presets(known) == [
        "linux-gcc-debug",
        "linux-gcc-release",
        "linux-clang-debug",
        "linux-clang-asan",
        "linux-clang-tsan",
    ], f"default_linux_presets mismatch: {verify.default_linux_presets(known)}")
    all_linux = verify.all_linux_presets(known)
    for expected in (
        "linux-gcc-debug",
        "linux-gcc-release",
        "linux-gcc-static",
        "linux-clang-debug",
        "linux-gcc-asan",
        "linux-gcc-tsan",
        "linux-clang-asan",
        "linux-clang-tsan",
        "linux-gcc-control",
    ):
        check(expected in all_linux, f"{expected} missing from all_linux_presets: {all_linux}")
    check(len(all_linux) == 9, f"expected 9 Linux presets, got {len(all_linux)}: {all_linux}")
    check(known["linux-gcc-tsan"]["test_jobs"] == 8 and known["linux-clang-tsan"]["test_jobs"] == 8,
          f"tsan presets inherit test_jobs=8: {known['linux-gcc-tsan']}, {known['linux-clang-tsan']}")


def test_user_presets_ignored_by_linux_flags() -> None:
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "CMakePresets.json").write_text(json.dumps({
            "version": 3,
            "configurePresets": [
                {"name": "linux-base", "hidden": True,
                 "condition": {"type": "equals", "lhs": "${hostSystemName}", "rhs": "Linux"}},
                {"name": "proj-default", "inherits": "linux-base",
                 "vendor": {"vehicle_sil": {"linux_default": True}}},
                {"name": "proj-extra", "inherits": "linux-base"},
            ],
            "buildPresets": [
                {"name": "proj-default", "configurePreset": "proj-default"},
                {"name": "proj-extra", "configurePreset": "proj-extra"},
            ],
            "testPresets": [
                {"name": "test-base", "hidden": True, "execution": {"jobs": 8}},
                {"name": "proj-default", "inherits": "test-base", "configurePreset": "proj-default"},
                {"name": "proj-extra", "inherits": "test-base", "configurePreset": "proj-extra"},
            ],
        }), encoding="utf-8")
        (tmp / "CMakeUserPresets.json").write_text(json.dumps({
            "version": 3,
            "configurePresets": [
                {"name": "user-inherits-default", "inherits": "proj-default"},
                {"name": "user-claims-default", "inherits": "linux-base",
                 "vendor": {"vehicle_sil": {"linux_default": True}, "vscode": {"flag": 1}}},
                {"name": "user-configure-only", "inherits": "linux-base"},
            ],
            "buildPresets": [
                {"name": "user-inherits-default", "configurePreset": "user-inherits-default"},
                {"name": "user-claims-default", "configurePreset": "user-claims-default"},
                {"name": "user-configure-only", "configurePreset": "user-configure-only"},
            ],
            "testPresets": [
                {"name": "user-inherits-default", "inherits": "test-base", "configurePreset": "user-inherits-default"},
                {"name": "user-claims-default", "inherits": "test-base", "configurePreset": "user-claims-default"},
            ],
        }), encoding="utf-8")
        known = verify.load_presets(tmp)
        check("user-inherits-default" in known and known["user-inherits-default"]["host"] == "Linux",
              f"user preset inherits host: {known.get('user-inherits-default')}")
        check(known["user-inherits-default"]["test_jobs"] == 8,
              f"user preset inherits test_jobs: {known.get('user-inherits-default')}")
        check("user-configure-only" not in known, f"configure-only preset excluded: {known}")
        check(verify.default_linux_presets(known) == ["proj-default"],
              f"user presets excluded from default_linux_presets: {verify.default_linux_presets(known)}")
        check(verify.all_linux_presets(known) == ["proj-default", "proj-extra"],
              f"user presets excluded from all_linux_presets: {verify.all_linux_presets(known)}")


def test_help_and_all_linux_cli() -> None:
    env = {k: v for k, v in os.environ.items()
           if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
    help_run = subprocess.run([sys.executable, str(VERIFY), "--help"], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env)
    check(help_run.returncode == 0, f"--help exited {help_run.returncode}: {help_run.stderr}")
    for token in ("--linux", "--all-linux", "linux-gcc-debug", "linux-gcc-control"):
        check(token in help_run.stdout, f"--help missing {token!r}:\n{help_run.stdout}")
    bad_run = subprocess.run([sys.executable, str(VERIFY), "--summarize", "foo.log", "--all-linux"],
                             capture_output=True, text=True, encoding="utf-8", errors="replace",
                             stdin=subprocess.DEVNULL, env=env)
    check(bad_run.returncode == 2, f"--summarize --all-linux exited {bad_run.returncode}, expected 2: {bad_run.stderr}")


def test_load_presets_guards_null_invalid_and_cycles() -> None:
    # 1. null top-level preset arrays: strict=False returns {}, strict=True calls die_usage (exit 2)
    for key in ("configurePresets", "buildPresets", "testPresets"):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            (tmp / "CMakePresets.json").write_text(json.dumps({"version": 3, key: None}), encoding="utf-8")
            check(verify.load_presets(tmp, strict=False) == {}, f"{key}=null with strict=False should return {{}}")
            try:
                verify.load_presets(tmp, strict=True)
                check(False, f"{key}=null with strict=True should exit 2")
            except SystemExit as e:
                check(e.code == 2, f"{key}=null with strict=True exited {e.code}, expected 2")

    # 2. null/bool/invalid subfields do not crash load_presets
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "CMakePresets.json").write_text(json.dumps({
            "version": 3,
            "include": None,
            "configurePresets": [
                {"name": "base", "hidden": True,
                 "condition": {"type": "equals", "lhs": "${hostSystemName}", "rhs": "Linux"}},
                {"name": "p1", "inherits": [None, "base"],
                 "condition": {"type": "equals", "lhs": "${hostSystemName}", "rhs": None}},
                {"name": "p2", "inherits": None},
                {"name": "p3", "inherits": [None, "base"]},
            ],
            "buildPresets": [
                {"name": "p1", "configurePreset": "p1"},
                {"name": "p2", "configurePreset": "p2"},
                {"name": "p3", "configurePreset": "p3"},
            ],
            "testPresets": [
                {"name": "p1", "configurePreset": "p1", "execution": None, "inherits": [None, "tb"]},
                {"name": "tb", "hidden": True, "execution": {"jobs": True}},
                {"name": "p2", "configurePreset": "p2", "inherits": None},
                {"name": "p3", "configurePreset": "p3", "inherits": [None, "tb"], "execution": {"jobs": 4}},
            ],
        }), encoding="utf-8")
        known = verify.load_presets(tmp, strict=True)
        check(known["p1"]["host"] is None and known["p1"]["test_jobs"] is None, f"p1 null/bool subfields: {known['p1']}")
        check(known["p2"]["host"] is None and known["p2"]["test_jobs"] is None, f"p2 null inherits: {known['p2']}")
        check(known["p3"]["host"] == "Linux" and known["p3"]["test_jobs"] == 4, f"p3 skips null parent: {known['p3']}")

    # 3. Cyclic inherits (configurePresets and testPresets)
    cycles = [
        {
            "version": 3,
            "configurePresets": [
                {"name": "a", "inherits": "b"},
                {"name": "b", "inherits": "a"},
            ],
            "buildPresets": [{"name": "a", "configurePreset": "a"}],
            "testPresets": [{"name": "a", "configurePreset": "a"}],
        },
        {
            "version": 3,
            "configurePresets": [{"name": "self", "inherits": "self"}],
            "buildPresets": [{"name": "self", "configurePreset": "self"}],
            "testPresets": [{"name": "self", "configurePreset": "self"}],
        },
        {
            "version": 3,
            "configurePresets": [{"name": "a"}],
            "buildPresets": [{"name": "a", "configurePreset": "a"}],
            "testPresets": [
                {"name": "a", "configurePreset": "a", "inherits": "tb"},
                {"name": "tb", "hidden": True, "inherits": "a"},
            ],
        },
    ]
    for idx, payload in enumerate(cycles):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            (tmp / "CMakePresets.json").write_text(json.dumps(payload), encoding="utf-8")
            check(verify.load_presets(tmp, strict=False) == {}, f"cycle {idx} strict=False should return {{}}")
            try:
                verify.load_presets(tmp, strict=True)
                check(False, f"cycle {idx} strict=True should exit 2")
            except SystemExit as e:
                check(e.code == 2, f"cycle {idx} strict=True exited {e.code}, expected 2")

    # 4. Diamond inherits DAG resolves host and test_jobs without false cycle error
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "CMakePresets.json").write_text(json.dumps({
            "version": 3,
            "configurePresets": [
                {"name": "a", "hidden": True,
                 "condition": {"type": "equals", "lhs": "${hostSystemName}", "rhs": "Linux"}},
                {"name": "b", "hidden": True, "inherits": "a"},
                {"name": "c", "hidden": True, "inherits": "a"},
                {"name": "d", "inherits": ["b", "c"]},
            ],
            "buildPresets": [{"name": "d", "configurePreset": "d"}],
            "testPresets": [
                {"name": "ta", "hidden": True, "execution": {"jobs": 6}},
                {"name": "tb", "hidden": True, "inherits": "ta"},
                {"name": "tc", "hidden": True, "inherits": "ta"},
                {"name": "d", "configurePreset": "d", "inherits": ["tb", "tc"]},
            ],
        }), encoding="utf-8")
        known = verify.load_presets(tmp, strict=True)
        check(known["d"]["host"] == "Linux" and known["d"]["test_jobs"] == 6,
              f"diamond DAG should resolve cleanly: {known['d']}")

    # 5. Non-UTF-8 preset files: strict=False returns {}, strict=True exits 2
    for filename in ("CMakePresets.json", "CMakeUserPresets.json"):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            if filename == "CMakeUserPresets.json":
                (tmp / "CMakePresets.json").write_text(json.dumps({"version": 3}), encoding="utf-8")
            (tmp / filename).write_bytes(b"\xff\xfe\x00\x00")
            check(verify.load_presets(tmp, strict=False) == {},
                  f"non-UTF-8 {filename} with strict=False should return {{}}")
            try:
                verify.load_presets(tmp, strict=True)
                check(False, f"non-UTF-8 {filename} with strict=True should exit 2")
            except SystemExit as e:
                check(e.code == 2, f"non-UTF-8 {filename} with strict=True exited {e.code}, expected 2")


def test_parse_ctest_durations_and_edge_cases() -> None:
    # 1. Mixed statuses: Passed, Failed, Timeout, Skipped, Not Run (Disabled), Exception, Subprocess aborted,
    #    batched and unbatched names, sub-second and multi-second durations, and --repeat accumulation.
    log = "\n".join([
        "Test project /work/build/linux-clang-tsan",
        "    Start 1: launch_run.big_scenario",
        "    Start 2: ecu.batch.ecu_unit_tests",
        "    Test #2: ecu.batch.ecu_unit_tests ....................   Passed    1.25 sec",
        "1/8 Test #2: ecu.batch.ecu_unit_tests ....................   Passed    1.50 sec",
        "2/8 Test #3: j1939.batch.vehicle_sil_j1939_tests.tp ......   Passed    0.05 sec",
        "3/8 Test #4: eth_link.fake_pcap_imports.basic ............   Passed    0.00 sec",
        "4/8 Test #5: unit.skip_test ..............................***Skipped   0.00 sec",
        "5/8 Test #6: unit.disabled_test ..........................***Not Run (Disabled)   0.00 sec",
        "6/8 Test #7: unit.segfault_test ..........................***Exception: SegFault  0.42 sec",
        "7/8 Test #8: unit.abort_test .............................Subprocess aborted***Exception:  0.11 sec",
        "8/8 Test #1: launch_run.big_scenario .....................***Timeout 120.01 sec",
        "",
        "50% tests passed, 3 tests failed out of 7",
        "",
        "The following tests did not run:",
        "\t  5 - unit.skip_test (Skipped)",
        "\t  6 - unit.disabled_test (Disabled)",
        "",
        "The following tests FAILED:",
        "\t  1 - launch_run.big_scenario (Timeout)",
        "\t  7 - unit.segfault_test (SEGFAULT)",
        "\t  8 - unit.abort_test (Subprocess aborted)",
        "",
    ])
    res = verify.Result(name="mixed", kind="log")
    check(verify.parse_ctest(log, res), "parse_ctest should succeed on mixed status log")
    check(res.total == 7, f"expected total=7, got {res.total}")
    expected_durations = {
        "ecu.batch.ecu_unit_tests": 2.75,
        "j1939.batch.vehicle_sil_j1939_tests.tp": 0.05,
        "eth_link.fake_pcap_imports.basic": 0.0,
        "unit.skip_test": 0.0,
        "unit.disabled_test": 0.0,
        "unit.segfault_test": 0.42,
        "unit.abort_test": 0.11,
        "launch_run.big_scenario": 120.01,
    }
    check(len(res.test_durations) == len(expected_durations),
          f"expected {len(expected_durations)} timed tests, got {res.test_durations}")
    for name, secs in expected_durations.items():
        got = res.test_durations.get(name)
        check(got is not None and abs(got - secs) < 1e-9,
              f"duration mismatch for {name}: expected {secs}, got {got}")

    # Tie-breaking: equal durations are ordered alphabetically by name.
    top = res.slowest_tests(10)
    names_ordered = [n for n, _ in top]
    check(names_ordered == [
        "launch_run.big_scenario",
        "ecu.batch.ecu_unit_tests",
        "unit.segfault_test",
        "unit.abort_test",
        "j1939.batch.vehicle_sil_j1939_tests.tp",
        "eth_link.fake_pcap_imports.basic",
        "unit.disabled_test",
        "unit.skip_test",
    ], f"unexpected slowest_tests order: {names_ordered}")

    # 2. CTest 4.4+ passing summary line without ', 0 tests failed'.
    ctest44 = "\n".join([
        "Test project /work/build/linux-clang-tsan",
        "1/2 Test #1: core.fast ..............   Passed    0.04 sec",
        "2/2 Test #2: launch.slow ............   Passed   10 sec",
        "100% tests passed out of 2",
    ])
    res44 = verify.Result(name="ctest44", kind="log")
    check(verify.parse_ctest(ctest44, res44), "parse_ctest should accept CTest 4.4+ summary line")
    check(res44.test_durations == {"core.fast": 0.04, "launch.slow": 10.0},
          f"unexpected CTest 4.4 durations: {res44.test_durations}")

    # 3. Empty log and summary-only log (no status lines).
    empty_res = verify.Result(name="empty", kind="log")
    check(not verify.parse_ctest("", empty_res), "empty log should return False")
    check(empty_res.test_durations == {}, f"empty log should have no durations: {empty_res.test_durations}")

    summary_only = verify.Result(name="summary-only", kind="log")
    check(verify.parse_ctest("100% tests passed out of 1\n", summary_only), "summary-only log should return True")
    check(summary_only.test_durations == {}, f"summary-only log should have no durations: {summary_only.test_durations}")
    check(summary_only.slowest_tests() == [], "slowest_tests should be empty when no durations parsed")


def test_passing_summary_shows_top_n_slowest_and_json_and_job_summary() -> None:
    # 12 passing tests: default shows top 10, sorted descending, with total count and sum.
    cases = [
        ("config.load_yaml", 0.02),
        ("ecu.batch.ecu_unit_tests", 14.50),
        ("launch_run.big_scenario", 182.34),
        ("control_server.launcher_scenarios", 95.12),
        ("j1939.batch.transport_tests", 44.80),
        ("lin.schedule_timing", 8.05),
        ("can.bus_arbitration", 3.20),
        ("eth_link.fake_pcap_imports.basic", 1.90),
        ("scripts.verify", 0.45),
        ("core.virtual_time_sync", 22.10),
        ("ecu.state_machine", 0.10),
        ("j1939.bam_reassembly", 5.60),
    ]
    lines = ["Test project /work/build/linux-clang-tsan"]
    for idx, (name, secs) in enumerate(cases, start=1):
        lines.append(f"{idx:2d}/{len(cases)} Test #{idx}: {name} ............   Passed  {secs:6.2f} sec")
    lines.append(f"100% tests passed, 0 tests failed out of {len(cases)}")
    passing_log = "\n".join(lines) + "\n"

    total_sum = sum(s for _, s in cases)
    run = summarize(passing_log)
    check(run.returncode == 0, f"passing log summarize exited {run.returncode}: {run.stdout}\n{run.stderr}")
    out = run.stdout
    check(f"  slowest tests (top 10 of 12, sum {total_sum:.2f} s):\n" in out,
          "passing summary should include top 10 header with total count and sum:\n" + out)
    expected_block = "\n".join([
        f"  slowest tests (top 10 of 12, sum {total_sum:.2f} s):",
        "    182.34 s  launch_run.big_scenario",
        "     95.12 s  control_server.launcher_scenarios",
        "     44.80 s  j1939.batch.transport_tests",
        "     22.10 s  core.virtual_time_sync",
        "     14.50 s  ecu.batch.ecu_unit_tests",
        "      8.05 s  lin.schedule_timing",
        "      5.60 s  j1939.bam_reassembly",
        "      3.20 s  can.bus_arbitration",
        "      1.90 s  eth_link.fake_pcap_imports.basic",
        "      0.45 s  scripts.verify",
    ]) + "\n"
    check(expected_block in out, f"expected aligned top-10 block:\n{expected_block}\nactual:\n{out}")
    check("ecu.state_machine" not in out and "config.load_yaml" not in out,
          "11th and 12th fastest tests should be omitted from top 10:\n" + out)

    # --slowest 3 narrows the list; --slowest 0 hides it; --slowest -1 exits 2.
    run3 = summarize(passing_log, ["--slowest", "3"])
    check(run3.returncode == 0, f"--slowest 3 exited {run3.returncode}")
    check(f"  slowest tests (top 3 of 12, sum {total_sum:.2f} s):\n" in run3.stdout,
          "--slowest 3 header mismatch:\n" + run3.stdout)
    check("j1939.batch.transport_tests" in run3.stdout and "core.virtual_time_sync" not in run3.stdout,
          "--slowest 3 should stop at 3 entries:\n" + run3.stdout)

    run0 = summarize(passing_log, ["--slowest", "0"])
    check(run0.returncode == 0, f"--slowest 0 exited {run0.returncode}")
    check("slowest tests" not in run0.stdout, "--slowest 0 should omit slowest tests:\n" + run0.stdout)

    bad = summarize(passing_log, ["--slowest", "-1"])
    check(bad.returncode == 2, f"--slowest -1 exited {bad.returncode}, expected 2")
    check("--slowest" in bad.stderr, f"--slowest -1 stderr missing hint: {bad.stderr}")

    # --json includes slowest list and test_duration_sum.
    run_json = summarize(passing_log, ["--slowest", "3", "--json"])
    check(run_json.returncode == 0, f"--json exited {run_json.returncode}")
    payload = json.loads(run_json.stdout)
    r0 = payload["results"][0]
    check(r0["ok"] is True and r0["total"] == 12, f"unexpected json summary: {r0}")
    check(r0["test_duration_sum"] == round(total_sum, 2), f"unexpected test_duration_sum: {r0}")
    check(r0["slowest"] == [
        {"name": "launch_run.big_scenario", "seconds": 182.34},
        {"name": "control_server.launcher_scenarios", "seconds": 95.12},
        {"name": "j1939.batch.transport_tests", "seconds": 44.8},
    ], f"unexpected json slowest: {r0['slowest']}")

    # Live passing preset run writes slowest tests to stdout and GITHUB_STEP_SUMMARY.
    preset = "windows-mingw-debug" if os.name == "nt" else "linux-gcc-debug"
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        summary_file = tmp / "step_summary.md"
        if os.name == "nt":
            (bin_dir / "ctest.bat").write_text(
                "@echo off\r\n"
                "echo Test project /work/build/preset\r\n"
                "echo 1/2 Test #1: core.fast ..................   Passed    0.25 sec\r\n"
                "echo 2/2 Test #2: launch.heavy ...............   Passed   14.75 sec\r\n"
                "echo 100%% tests passed, 0 tests failed out of 2\r\n"
                "exit /b 0\r\n",
                encoding="utf-8",
            )
        else:
            ctest_sh = bin_dir / "ctest"
            ctest_sh.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' \\\n"
                "  'Test project /work/build/preset' \\\n"
                "  '1/2 Test #1: core.fast ..................   Passed    0.25 sec' \\\n"
                "  '2/2 Test #2: launch.heavy ...............   Passed   14.75 sec' \\\n"
                "  '100% tests passed, 0 tests failed out of 2'\n"
                "exit 0\n",
                encoding="utf-8",
            )
            ctest_sh.chmod(0o755)
        env = {k: v for k, v in os.environ.items()
               if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        env["PATH"] = str(bin_dir) + os.pathsep + env.get("PATH", "")
        env[job_summary.SUMMARY_ENV] = str(summary_file)
        live = subprocess.run(
            [sys.executable, str(VERIFY), preset, "--no-build", "--tag", "test-slowest"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        check(live.returncode == 0, f"live --no-build run exited {live.returncode}: {live.stdout}\n{live.stderr}")
        expected_live = "\n".join([
            "  slowest tests (top 2 of 2, sum 15.00 s):",
            "    14.75 s  launch.heavy",
            "     0.25 s  core.fast",
        ]) + "\n"
        check(expected_live in live.stdout, f"live stdout missing slowest tests:\n{live.stdout}")
        md = summary_file.read_text(encoding="utf-8") if summary_file.exists() else ""
        check(expected_live in md and ": passed" in md,
              f"GITHUB_STEP_SUMMARY missing passing slowest tests:\n{md}")


def test_non_ctest_and_missing_logs_omit_slowest_tests() -> None:
    # Build error log: no slowest tests block and test_duration_sum is null in JSON.
    build_log = "FAILED: libcore.a\nfoo.cpp:12:5: error: undeclared identifier\nninja: build stopped: subcommand failed.\n"
    run = summarize(build_log)
    check(run.returncode == 1, f"build log summarize exited {run.returncode}, expected 1")
    check("FAILED (build)" in run.stdout and "slowest tests" not in run.stdout,
          "build log should not show slowest tests:\n" + run.stdout)
    run_json = summarize(build_log, ["--json"])
    payload = json.loads(run_json.stdout)
    check(payload["results"][0]["slowest"] == [] and payload["results"][0]["test_duration_sum"] is None,
          f"build log json should have empty slowest and null sum: {payload['results'][0]}")

    # Empty log: fails cleanly without slowest tests.
    empty_run = summarize("")
    check(empty_run.returncode == 1, f"empty log summarize exited {empty_run.returncode}, expected 1")
    check("slowest tests" not in empty_run.stdout, "empty log should not show slowest tests:\n" + empty_run.stdout)

    # Missing log file: fails cleanly with read stage and no slowest tests.
    with tempfile.TemporaryDirectory() as d:
        missing = Path(d) / "does-not-exist.log"
        env = {k: v for k, v in os.environ.items()
               if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        miss_run = subprocess.run([sys.executable, str(VERIFY), "--summarize", str(missing)],
                                  capture_output=True, text=True, encoding="utf-8", errors="replace",
                                  stdin=subprocess.DEVNULL, env=env)
        check(miss_run.returncode == 1, f"missing log exited {miss_run.returncode}, expected 1")
        check("FAILED (read)" in miss_run.stdout and "slowest tests" not in miss_run.stdout,
              "missing log should fail in read stage without slowest tests:\n" + miss_run.stdout)

    # Failing CTest log: failure details stay first, slowest tests follow before log paths.
    fail_run = summarize(ctest_log(["FAIL: assertion failed"]))
    check(fail_run.returncode == 1, f"failing ctest log exited {fail_run.returncode}, expected 1")
    fail_out = fail_run.stdout
    idx_fail = fail_out.find("  failed: launch_run.long (Failed)")
    idx_slow = fail_out.find("  slowest tests (top 2 of 2, sum 12.50 s):")
    idx_log = fail_out.find("  log: ")
    check(0 <= idx_fail < idx_slow < idx_log,
          f"expected failed < slowest < log order ({idx_fail}, {idx_slow}, {idx_log}):\n{fail_out}")


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_") and callable(test):
            test()
    if failures:
        print(f"test_verify: {len(failures)} failed")
        sys.exit(1)
    print("test_verify: passed")
