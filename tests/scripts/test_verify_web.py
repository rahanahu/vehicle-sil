# SPDX-License-Identifier: MIT
"""Tests of scripts/verify-web.py (--summarize-junit, --only, parallel pre-E2E lanes, --workbench) and
scripts/verify-gui.py (--no-sync, --workers, --skip-server/--with-contract, stale launcher, can-log-c).

    python tests/scripts/test_verify_web.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import job_summary  # noqa: E402

VERIFY_WEB = ROOT / "scripts" / "verify-web.py"
VERIFY_GUI = ROOT / "scripts" / "verify-gui.py"

spec = importlib.util.spec_from_file_location("verify_web", VERIFY_WEB)
verify_web_mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = verify_web_mod
spec.loader.exec_module(verify_web_mod)

spec_gui = importlib.util.spec_from_file_location("verify_gui", VERIFY_GUI)
verify_gui_mod = importlib.util.module_from_spec(spec_gui)
sys.modules[spec_gui.name] = verify_gui_mod
spec_gui.loader.exec_module(verify_gui_mod)


SAMPLE_PASSING_XML = """<?xml version="1.0" encoding="UTF-8"?>
<testsuites id="" name="" tests="5" failures="0" skipped="1" errors="0" time="10.5">
  <testsuite name="fast.spec.ts" tests="2" failures="0" skipped="1" time="1.25" errors="0">
    <testcase name="fast › quick check" classname="fast.spec.ts" time="1.25"/>
    <testcase name="fast › skipped workbench check" classname="fast.spec.ts"><skipped /></testcase>
  </testsuite>
  <testsuite name="run.spec.ts" tests="3" failures="0" skipped="0" time="8.75" errors="0">
    <testcase name="run › medium run" classname="run.spec.ts" time="2.50"/>
    <testcase name="run › every width" classname="run.spec.ts" time="5.50"/>
    <testcase name="run › short run" classname="run.spec.ts" time="0.75"/>
  </testsuite>
</testsuites>
"""

SAMPLE_FAILING_XML = """<?xml version="1.0" encoding="UTF-8"?>
<testsuites id="" name="" tests="3" failures="1" skipped="0" errors="0" time="4.2">
  <testsuite name="design.spec.ts" tests="2" failures="1" skipped="0" time="3.2" errors="0">
    <testcase name="design › passes" classname="design.spec.ts" time="1.1"/>
    <testcase name="design › fails assertion" classname="design.spec.ts" time="2.1">
      <failure message="Expected 1 to be 2" type="FAILURE">Error: Expected 1 to be 2</failure>
    </testcase>
  </testsuite>
  <testsuite name="check.spec.ts" tests="1" failures="0" skipped="0" time="1.0" errors="0">
    <testcase name="check › passes" classname="check.spec.ts" time="1.0"/>
  </testsuite>
</testsuites>
"""


def run_verify_web_inprocess(*args: str) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    code = 0
    with (
        mock.patch.object(sys, "argv", ["scripts/verify-web.py", *args]),
        mock.patch.object(verify_web_mod.verify_common, "reconfigure_stdio"),
        contextlib.redirect_stdout(out),
        contextlib.redirect_stderr(err),
    ):
        try:
            code = verify_web_mod.main()
        except SystemExit as exc:
            code = exc.code if isinstance(exc.code, int) else 1
    return code, out.getvalue(), err.getvalue()


class VerifyWebJUnitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def test_summarize_passing_text_json_and_cli_smoke(self) -> None:
        xml_path = self.dir / "gui-web-e2e.junit.xml"
        xml_path.write_text(SAMPLE_PASSING_XML, encoding="utf-8")

        # One real subprocess smoke test for CLI entrypoint + UTF-8 output.
        env = {k: v for k, v in os.environ.items() if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        proc = subprocess.run(
            [sys.executable, str(VERIFY_WEB), "--summarize-junit", str(xml_path), "--top", "2"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, env=env,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        out = proc.stdout
        self.assertIn("4 passed, 0 failed, 1 skipped, 5 total (10.0 s)", out)
        self.assertLess(out.find("run.spec.ts"), out.find("fast.spec.ts"))
        self.assertIn("slowest tests (top 2 of 5):", out)
        self.assertIn("5.50 s  [passed]  run.spec.ts :: run › every width", out)
        self.assertIn("2.50 s  [passed]  run.spec.ts :: run › medium run", out)
        self.assertNotIn("run › short run", out)

        code, out_json, err = run_verify_web_inprocess("--summarize-junit", str(xml_path), "--top", "3", "--json")
        self.assertEqual(code, 0, err)
        data = json.loads(out_json)
        self.assertEqual(data["vehicle_sil_verify_web_junit"], 1)
        self.assertTrue(data["ok"])
        self.assertEqual((data["total"], data["passed"], data["failed"], data["skipped"]), (5, 4, 0, 1))
        self.assertAlmostEqual(data["seconds"], 10.0)
        self.assertEqual([f["file"] for f in data["files"]], ["run.spec.ts", "fast.spec.ts"])
        self.assertEqual(data["files"][0]["seconds"], 8.75)
        self.assertEqual([t["name"] for t in data["slowest"]], ["run › every width", "run › medium run", "fast › quick check"])

    def test_summarize_failing_nested_and_empty_xml(self) -> None:
        xml_path = self.dir / "failing.junit.xml"
        xml_path.write_text(SAMPLE_FAILING_XML, encoding="utf-8")
        code, out, _ = run_verify_web_inprocess("--summarize-junit", str(xml_path))
        self.assertEqual(code, 1)
        self.assertIn("FAILED - 2 passed, 1 failed, 0 skipped, 3 total", out)
        self.assertIn("[failed]  design.spec.ts :: design › fails assertion", out)

        code_j, out_j, _ = run_verify_web_inprocess("--summarize-junit", str(xml_path), "--json")
        self.assertEqual(code_j, 1)
        self.assertEqual((json.loads(out_j)["ok"], json.loads(out_j)["failed"]), (False, 1))

        nested_xml = self.dir / "nested.junit.xml"
        nested_xml.write_text(
            '<testsuite name="root"><testsuite name="suite-a.spec.ts">'
            '<testcase name="a › pass" file="override-a.spec.ts" classname="suite-a.spec.ts" time="1.5"/>'
            '<testcase name="a › err" classname="suite-a.spec.ts" time="0.5"><error message="boom"/></testcase>'
            "</testsuite></testsuite>",
            encoding="utf-8",
        )
        code_n, out_n, _ = run_verify_web_inprocess("--summarize-junit", str(nested_xml), "--json")
        self.assertEqual(code_n, 1)
        data = json.loads(out_n)
        self.assertEqual((data["total"], data["passed"], data["failed"]), (2, 1, 1))
        self.assertEqual([f["file"] for f in data["files"]], ["override-a.spec.ts", "suite-a.spec.ts"])

        empty_xml = self.dir / "empty.junit.xml"
        empty_xml.write_text("<testsuites/>", encoding="utf-8")
        code_e, out_e, _ = run_verify_web_inprocess("--summarize-junit", str(empty_xml), "--json")
        self.assertEqual(code_e, 0)
        self.assertEqual((json.loads(out_e)["ok"], json.loads(out_e)["total"]), (True, 0))

    def test_missing_or_malformed_xml_and_bad_top_exit_two(self) -> None:
        for blank in ("", "   "):
            code, _, err = run_verify_web_inprocess("--summarize-junit", blank)
            self.assertEqual(code, 2)
            self.assertIn("--summarize-junit requires a file path", err)

        code, _, err = run_verify_web_inprocess("--summarize-junit", str(self.dir / "missing.xml"))
        self.assertEqual(code, 2)
        self.assertIn("verify-web: error:", err)

        malformed = self.dir / "malformed.xml"
        malformed.write_text("<testsuites><testsuite>", encoding="utf-8")
        self.assertEqual(run_verify_web_inprocess("--summarize-junit", str(malformed))[0], 2)

        wrong_root = self.dir / "wrong-root.xml"
        wrong_root.write_text("<project></project>", encoding="utf-8")
        code, _, err = run_verify_web_inprocess("--summarize-junit", str(wrong_root))
        self.assertEqual(code, 2)
        self.assertIn("expected <testsuites> or <testsuite>", err)

        for raw_time in ("not-a-float", "NaN", "inf", "-2.5"):
            bad_time = self.dir / f"bad-time-{raw_time}.xml"
            bad_time.write_text(f'<testsuite name="a.spec.ts"><testcase name="t" time="{raw_time}"/></testsuite>', encoding="utf-8")
            code, _, err = run_verify_web_inprocess("--summarize-junit", str(bad_time))
            self.assertEqual(code, 2, raw_time)
            self.assertIn("invalid testcase time", err)

        for bad_top in ("0", "-1"):
            code, _, err = run_verify_web_inprocess("--summarize-junit", str(wrong_root), "--top", bad_top)
            self.assertEqual(code, 2, bad_top)
            self.assertIn("--top must be 1 or more", err)

    def test_step_json_junit_field_and_verify_gui_no_sync_cli(self) -> None:
        web_step = verify_web_mod.Step("e2e", ["npm", "run", "e2e"], log="build/logs/a.log", junit="build/logs/a.junit.xml")
        self.assertEqual(web_step.to_json()["junit"], "build/logs/a.junit.xml")
        self.assertNotIn("junit", verify_web_mod.Step("lint", ["npm", "run", "lint"], log="build/logs/l.log").to_json())

        real_step = verify_gui_mod.Step("real", ["npm", "run", "e2e:real"], log="build/logs/r.log", junit="build/logs/r.junit.xml")
        self.assertEqual(real_step.to_json()["junit"], "build/logs/r.junit.xml")
        self.assertNotIn("junit", verify_gui_mod.Step("sync", ["uv", "sync"], log="build/logs/s.log").to_json())

        # Verify --no-sync missing venv -> exit 2, and existing venv passes --no-sync to uv run.
        bin_dir = self.dir / "fake-bin"
        bin_dir.mkdir()
        args_log = self.dir / "uv-calls.txt"
        fake_uv = bin_dir / ("uv.bat" if os.name == "nt" else "uv")
        if os.name == "nt":
            fake_uv.write_text(f'@echo off\r\necho %* >> "{args_log}"\r\nexit /b 0\r\n', encoding="utf-8")
        else:
            fake_uv.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {args_log!s}\nexit 0\n", encoding="utf-8")
            fake_uv.chmod(0o755)

        env = {k: v for k, v in os.environ.items() if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
        env["PATH"] = str(bin_dir) + os.pathsep + env.get("PATH", "")

        missing_venv = self.dir / "missing-venv"
        proc_miss = subprocess.run(
            [sys.executable, str(VERIFY_GUI), "--skip-web", "--no-wait", "--no-sync"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL,
            env={**env, "UV_PROJECT_ENVIRONMENT": str(missing_venv)},
        )
        self.assertEqual(proc_miss.returncode, 2, proc_miss.stderr)
        self.assertIn("--no-sync", proc_miss.stderr)

        venv = self.dir / "existing-venv"
        venv.mkdir()
        proc_ok = subprocess.run(
            [sys.executable, str(VERIFY_GUI), "--skip-web", "--no-wait", "--no-sync", "--json", "--tag", "test-nosync"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL,
            env={**env, "UV_PROJECT_ENVIRONMENT": str(venv)},
        )
        self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)
        self.assertEqual([s["step"] for s in json.loads(proc_ok.stdout)["steps"]], ["server"])
        calls = args_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(calls), 1)
        self.assertIn("run --no-sync pytest", calls[0])


class VerifyWebFilteringTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.web_dir = self.dir / "web"
        self.web_dir.mkdir()
        (self.web_dir / "package.json").write_text(
            json.dumps({"engines": {"node": "^24.15.0 || ^26.0.0", "npm": ">=11.12.1"}}),
            encoding="utf-8",
        )
        self.log_dir = self.dir / "logs"
        self.addCleanup(self.tmp.cleanup)

    def _run_main(
        self,
        argv: list[str],
        *,
        has_node_modules: bool = True,
        has_dist: bool = True,
        has_uv: bool = True,
    ) -> tuple[int, str, str, list[tuple[str, list[str]]], list[str]]:
        nm = self.web_dir / "node_modules"
        dist_browser = self.web_dir / "dist" / "browser"
        if has_node_modules:
            nm.mkdir(exist_ok=True)
        elif nm.exists():
            shutil.rmtree(nm)
        if has_dist:
            dist_browser.mkdir(parents=True, exist_ok=True)
        elif dist_browser.exists():
            shutil.rmtree(dist_browser)

        ran: list[tuple[str, list[str]]] = []
        waits: list[str] = []

        def fake_which(cmd: str) -> str | None:
            return None if (cmd == "uv" and not has_uv) else f"/fake/{cmd}"

        def fake_run_step(step, _env, _log, _junit=None) -> None:
            ran.append((step.name, list(step.command)))
            step.ok = True
            step.code = 0

        out, err = io.StringIO(), io.StringIO()
        code = 0
        with (
            mock.patch.object(verify_web_mod, "WEB", self.web_dir),
            mock.patch.object(verify_web_mod, "LOG_DIR", self.log_dir),
            mock.patch.object(verify_web_mod.shutil, "which", side_effect=fake_which),
            mock.patch.object(verify_web_mod, "check_engine"),
            mock.patch.object(verify_web_mod, "run_step", side_effect=fake_run_step),
            mock.patch.object(verify_web_mod, "check_translations"),
            mock.patch.object(verify_web_mod, "wait_until_quiet", side_effect=lambda prog, _s=0: waits.append(prog)),
            mock.patch.object(verify_web_mod.verify_common, "install_sigterm_handler"),
            mock.patch.object(sys, "argv", ["scripts/verify-web.py", *argv]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                code = verify_web_mod.main()
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
        return code, out.getvalue(), err.getvalue(), ran, waits

    def test_only_order_heavy_waits_prereqs_and_conflicts(self) -> None:
        self.assertEqual(verify_web_mod.HEAVY, {"test", "client", "consumers", "e2e", "e2e-dev"})

        code, _out, err, ran, waits = self._run_main(["--only", "e2e,build", "--only", "lint"], has_dist=False)
        self.assertEqual((code, [n for n, _ in ran], waits), (0, ["lint", "build", "e2e"], ["verify-web"]), err)

        code, out, err, ran, waits = self._run_main(["--only", "format,lint", "--json"], has_uv=False, has_dist=False)
        self.assertEqual((code, [s["step"] for s in json.loads(out)["steps"]], waits), (0, ["format", "lint"], []), err)

        code, _out, err, ran, _ = self._run_main(["--only", "e2e-dev", "--no-wait"], has_dist=False)
        self.assertEqual((code, [n for n, _ in ran]), (0, ["e2e-dev"]), err)

        for bad in ("bogus", "", "lint,,format"):
            self.assertEqual(self._run_main(["--only", bad])[0], 2, bad)
        for conflict in ("--skip-install", "--skip-e2e", "--e2e-dev", "--i18n-update", "--workbench"):
            self.assertEqual(self._run_main(["--only", "lint", conflict])[0], 2, conflict)
        for removed in ("--skip-checks", "--skip-build", "--i18n-only"):
            self.assertEqual(self._run_main([removed])[0], 2, removed)
        self.assertEqual(self._run_main(["--workbench", "--i18n-update"])[0], 2)

        self.assertEqual(self._run_main(["--only", "lint"], has_node_modules=False)[0], 2)
        self.assertEqual(self._run_main(["--only", "e2e"], has_dist=False)[0], 2)
        self.assertEqual(self._run_main(["--only", "e2e"], has_uv=False)[0], 2)

    def test_parallel_pre_e2e_lanes_order_and_fail_fast(self) -> None:
        # All 3 lanes enter their first step concurrently and emit canonical stdout order.
        barrier = threading.Barrier(3, timeout=5.0)
        first_steps = {lane[0] for lane in verify_web_mod.PRE_E2E_LANES}
        waits: list[str] = []
        (self.web_dir / "node_modules").mkdir(exist_ok=True)

        def fake_run_step(step, _env, _log, _junit=None) -> None:
            if step.name in first_steps:
                barrier.wait()
            step.ok = True
            step.code = 0

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(verify_web_mod, "WEB", self.web_dir),
            mock.patch.object(verify_web_mod, "LOG_DIR", self.log_dir),
            mock.patch.object(verify_web_mod.shutil, "which", side_effect=lambda cmd: f"/fake/{cmd}"),
            mock.patch.object(verify_web_mod, "check_engine"),
            mock.patch.object(verify_web_mod, "run_step", side_effect=fake_run_step),
            mock.patch.object(verify_web_mod, "check_translations"),
            mock.patch.object(verify_web_mod, "wait_until_quiet", side_effect=lambda prog, _s=0: waits.append(prog)),
            mock.patch.object(verify_web_mod.verify_common, "install_sigterm_handler"),
            mock.patch.object(sys, "argv", ["scripts/verify-web.py", "--skip-install"]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = verify_web_mod.main()
        self.assertEqual(code, 0, err.getvalue() + out.getvalue())
        self.assertEqual(waits, ["verify-web", "verify-web"])
        printed = [line.split(":")[0].removeprefix("web ") for line in out.getvalue().splitlines() if line.startswith("web ")]
        self.assertEqual(printed, ["format", "lint", "test", "client", "timeline", "i18n", "build", "bundle", "package", "consumers", "e2e"])

        # Fail-fast stops siblings, skips e2e, and omits cancelled siblings from JSON failure report.
        (self.web_dir / "dist" / "browser").mkdir(parents=True, exist_ok=True)
        stop_calls: list[str] = []
        ran: list[str] = []
        lock = threading.Lock()
        sibling_entered = threading.Event()

        def failing_step(step, _env, _log, _junit=None) -> None:
            with lock:
                ran.append(step.name)
            if step.name == "format":
                sibling_entered.wait(timeout=5.0)
                step.ok, step.code, step.errors = False, 1, ["[warn] bad formatting"]
                return
            if step.name == "lint":
                sibling_entered.set()
                verify_web_mod._CANCEL_EVENT.wait(timeout=5.0)
                raise verify_web_mod._StepCancelled
            step.ok, step.code = True, 0

        out2, err2 = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(verify_web_mod, "WEB", self.web_dir),
            mock.patch.object(verify_web_mod, "LOG_DIR", self.log_dir),
            mock.patch.object(verify_web_mod.shutil, "which", side_effect=lambda cmd: f"/fake/{cmd}"),
            mock.patch.object(verify_web_mod, "check_engine"),
            mock.patch.object(verify_web_mod, "run_step", side_effect=failing_step),
            mock.patch.object(verify_web_mod, "_stop_active_procs", side_effect=lambda: stop_calls.append("stop")),
            mock.patch.object(verify_web_mod, "wait_until_quiet"),
            mock.patch.object(verify_web_mod.verify_common, "install_sigterm_handler"),
            mock.patch.object(sys, "argv", ["scripts/verify-web.py", "--only", "format,lint,e2e", "--no-wait", "--json"]),
            contextlib.redirect_stdout(out2),
            contextlib.redirect_stderr(err2),
        ):
            code2 = verify_web_mod.main()
        self.assertEqual(code2, 1)
        self.assertNotIn("e2e", ran)
        self.assertEqual(stop_calls, ["stop"])
        self.assertEqual([(s["step"], s["ok"]) for s in json.loads(out2.getvalue())["steps"]], [("format", False)])

        # build and bundle must share one lane (never race on build/gui-client), while --only bundle stays standalone.
        build_lanes = [idx for idx, lane in enumerate(verify_web_mod.PRE_E2E_LANES) if "build" in lane]
        bundle_lanes = [idx for idx, lane in enumerate(verify_web_mod.PRE_E2E_LANES) if "bundle" in lane]
        self.assertEqual(build_lanes, bundle_lanes)
        self.assertEqual(len(build_lanes), 1)
        code_bb, _out_bb, err_bb, ran_bb, _ = self._run_main(["--only", "build,bundle", "--no-wait"])
        self.assertEqual((code_bb, [n for n, _ in ran_bb]), (0, ["build", "bundle"]), err_bb)
        code_b, _out_b, err_b, ran_b, _ = self._run_main(["--only", "bundle", "--no-wait"])
        self.assertEqual((code_b, ran_b), (0, [("bundle", ["/fake/npm", "run", "build:client"])]), err_b)

    def test_workbench_e2e_spec_forwarding_and_ci_env_propagation(self) -> None:
        code, _out, err, ran, _ = self._run_main(["--skip-install", "--workbench", "--no-wait", "--e2e-grep", "handover"])
        self.assertEqual(code, 0, err)
        self.assertEqual(ran[0], ("build", ["/fake/npm", "run", "build:workbench"]))
        self.assertEqual(ran[1], ("e2e", ["/fake/npm", "run", "e2e", "--", "e2e/workbench.spec.ts", "--grep", "handover"]))

        code, _out, err, ran, _ = self._run_main([
            "--only", "e2e", "--no-wait", "--e2e-spec", "e2e/app.spec.ts", "--e2e-grep", "double click", "--e2e-repeat", "2",
        ])
        self.assertEqual(code, 0, err)
        self.assertEqual(ran[0][1], ["/fake/npm", "run", "e2e", "--", "e2e/app.spec.ts", "--grep", "double click", "--repeat-each", "2"])
        for bad in ("", "   ", "--grep"):
            self.assertEqual(self._run_main(["--only", "e2e", "--e2e-spec", bad])[0], 2, bad)

        # run_step sets CI=1/NO_COLOR=1 for non-e2e and preserves caller CI for e2e/e2e-dev.
        captured: list[tuple[str, str | None, str | None]] = []

        class FakePopen:
            def __init__(self, _cmd, *, env, **_kwargs):
                captured.append((current_step, env.get("CI"), env.get("NO_COLOR")))

            def wait(self) -> int:
                return 0

        self.log_dir.mkdir(parents=True, exist_ok=True)
        local_base = {"NG_CLI_ANALYTICS": "false", "FORCE_COLOR": "0"}
        with (
            mock.patch.object(verify_web_mod, "WEB", self.web_dir),
            mock.patch.object(verify_web_mod.subprocess, "Popen", FakePopen),
        ):
            for current_step, base_env in (("test", local_base), ("e2e", local_base), ("e2e-dev", local_base), ("e2e", {**local_base, "CI": "true"})):
                verify_web_mod.run_step(verify_web_mod.Step(current_step, ["/fake/npm", "run", current_step]), base_env, self.log_dir / f"{current_step}.log")
        self.assertEqual(captured, [("test", "1", "1"), ("e2e", None, None), ("e2e-dev", None, None), ("e2e", "true", None)])


class VerifyGuiFilteringTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.log_dir = self.dir / "logs"
        self.venv = self.dir / "venv"
        self.venv.mkdir()
        self.launcher = self.dir / "vehicle_sil_launch"
        self.launcher.write_text("#!/bin/sh\n", encoding="utf-8")
        self.addCleanup(self.tmp.cleanup)

    def _run_main(
        self,
        argv: list[str],
        *,
        has_node: bool = True,
        env_extra: dict[str, str] | None = None,
    ) -> tuple[int, str, str, list[tuple[str, list[str]]], list[str]]:
        ran: list[tuple[str, list[str]]] = []
        waited_steps: list[str] = []
        self.ran_steps: list = []

        def fake_which(cmd: str) -> str | None:
            return None if (cmd == "node" and not has_node) else f"/fake/{cmd}"

        def fake_run_step(step, step_env, _log, _junit=None) -> None:
            self.last_env = dict(step_env)
            self.ran_steps.append(step)
            ran.append((step.name, list(step.command)))
            step.ok, step.code = True, 0

        env = {k: v for k, v in os.environ.items() if k != "VEHICLE_SIL_GUI_LAUNCHER"}
        env["UV_PROJECT_ENVIRONMENT"] = str(self.venv)
        if env_extra:
            env.update(env_extra)

        out, err = io.StringIO(), io.StringIO()
        code = 0
        with (
            mock.patch.object(verify_gui_mod, "LOG_DIR", self.log_dir),
            mock.patch.object(verify_gui_mod.shutil, "which", side_effect=fake_which),
            mock.patch.object(verify_gui_mod, "launcher_control_error", return_value=None),
            mock.patch.object(verify_gui_mod, "run_step", side_effect=fake_run_step),
            mock.patch.object(verify_gui_mod, "wait_until_quiet", side_effect=lambda _p, _s=0: waited_steps.append(f"before:{len(ran)}")),
            mock.patch.object(verify_gui_mod.verify_common, "install_sigterm_handler"),
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(sys, "argv", ["scripts/verify-gui.py", *argv]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                code = verify_gui_mod.main()
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
        return code, out.getvalue(), err.getvalue(), ran, waited_steps

    def test_k_positional_and_workers_scaling(self) -> None:
        code, out, err, ran, _ = self._run_main(["--no-sync", "--no-wait", "-k", "security", "--json"], has_node=False)
        self.assertEqual((code, [n for n, _ in ran]), (0, ["server"]), err + out)
        self.assertNotIn("-n", ran[0][1])
        self.assertEqual({e["step"] for e in json.loads(out)["skipped"]}, {"web", "contract", "example", "real"})

        code, out, err, ran, _ = self._run_main(["--no-sync", "--no-wait", "-k", "test_real_", "--workers", "4"], has_node=False)
        self.assertEqual((code, ran[0][1][ran[0][1].index("-n") + 1]), (0, "4"), err + out)

        code, out, err, ran, _ = self._run_main(["--skip-web", "--no-sync", "--no-wait", "--workers", "1"], has_node=False)
        self.assertEqual(code, 0, err + out)
        self.assertNotIn("-n", ran[0][1])
        for bad in ("0", "-2"):
            self.assertEqual(self._run_main(["--skip-web", "--no-sync", "--workers", bad], has_node=False)[0], 2)

        for cpu_count, expected_n in ((4, "4"), (24, "12")):
            with mock.patch.object(verify_gui_mod.os, "cpu_count", return_value=cpu_count):
                code, _, _, ran, _ = self._run_main(["--no-sync", "--no-wait"])
            self.assertEqual(code, 0)
            by_name = dict(ran)
            self.assertEqual(by_name["server"][by_name["server"].index("-n") + 1], expected_n)
            self.assertEqual(by_name["example"][by_name["example"].index("-n") + 1], expected_n)

        target = "gui/server/tests/test_availability.py"
        code, _, _, ran, _ = self._run_main(["--no-sync", "--no-wait", target], has_node=False)
        self.assertEqual((code, [n for n, _ in ran]), (0, ["server"]))
        self.assertIn(target, ran[0][1])
        self.assertFalse(any(a.startswith("--ignore=") for a in ran[0][1]))

    def test_skip_server_contract_export_and_real_mode_validation(self) -> None:
        # Full run: waits before server/example/real, strips ambient protocol env, server exports examples once.
        code, out, err, ran, waited = self._run_main(
            ["--launcher", str(self.launcher)],
            env_extra={"VEHICLE_SIL_PROTOCOL_DIR": "/ambient", "VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES": "/ambient/ex"},
        )
        self.assertEqual((code, [n for n, _ in ran], waited), (0, ["sync", "server", "web", "contract", "example", "real"], ["before:1", "before:4", "before:5"]), err + out)
        self.assertNotIn("VEHICLE_SIL_PROTOCOL_DIR", self.last_env)
        by_name = {s.name: s for s in self.ran_steps}
        self.assertEqual(len(by_name["contract"].before), 1)
        self.assertEqual(by_name["server"].clean_dirs, [ROOT / "build" / "gui-protocol" / "examples"])

        # --skip-server exports examples in contract step; --skip-web --with-contract reuses server export.
        code, _, _, ran, _ = self._run_main(["--skip-server", "--no-sync", "--no-wait", "--workers", "3"])
        self.assertEqual((code, [n for n, _ in ran]), (0, ["web", "contract", "example"]))
        self.assertEqual({s.name: s for s in self.ran_steps}["contract"].command_labels, ["openapi", "examples", "vitest"])

        code, _, _, ran, _ = self._run_main(["--skip-web", "--with-contract", "--no-sync", "--no-wait"], has_node=False)
        self.assertEqual((code, [n for n, _ in ran]), (0, ["server", "contract"]))
        self.assertEqual({s.name: s for s in self.ran_steps}["contract"].command_labels, ["openapi", "vitest"])

        code, _, _, ran, _ = self._run_main(["--skip-server", "--skip-web", "--with-contract", "--no-sync", "--no-wait", "--workers", "1"], has_node=False)
        self.assertEqual((code, [n for n, _ in ran]), (0, ["contract"]))
        self.assertEqual(self.ran_steps[0].command_labels, ["openapi", "examples", "vitest"])

        # Real-only mode with --real-spec / --real-grep.
        code, _, _, ran, _ = self._run_main([
            "--skip-server", "--skip-web", "--no-sync", "--no-wait", "--launcher", str(self.launcher),
            "--real-spec", "e2e/real/scenario.spec.ts", "--real-grep", "stops cleanly",
        ])
        self.assertEqual((code, ran[0]), (0, ("real", ["/fake/npm", "--prefix", "gui/web", "run", "e2e:real", "--", "e2e/real/scenario.spec.ts", "--grep", "stops cleanly"])))

        # Conflicting / invalid flags -> exit 2.
        for bad_argv in (
            ["--skip-server", "gui/server/tests/test_availability.py"],
            ["--skip-server", "-k", "foo"],
            ["--skip-server", "--skip-web"],
            ["--skip-server", "--skip-web", "--skip-e2e", "--launcher", str(self.launcher)],
            ["--skip-contract", "--with-contract"],
            ["--with-contract", "-k", "security"],
            ["--skip-server", "--skip-web", "--no-sync", "--launcher", str(self.launcher), "--real-spec", "--grep"],
        ):
            self.assertEqual(self._run_main(bad_argv)[0], 2, bad_argv)

    def test_run_step_timings_stale_launcher_and_can_log_c_build(self) -> None:
        log_path = self.dir / "contract.log"
        step = verify_gui_mod.Step(
            "contract",
            [sys.executable, "-c", "print('      Tests  4 passed (4)')"],
            before=[[sys.executable, "-c", "print('openapi done')"]],
            command_labels=["openapi", "vitest"],
        )
        verify_gui_mod.run_step(step, dict(os.environ), log_path)
        self.assertTrue(step.ok)
        self.assertEqual([t["name"] for t in step.timings], ["openapi", "vitest"])
        self.assertEqual(step.summary, "Tests  4 passed (4)")

        fake_root = self.dir / "repo"
        src_file = fake_root / "libs" / "launch" / "src" / "run.cpp"
        src_file.parent.mkdir(parents=True)
        src_file.write_text("// edited\n", encoding="utf-8")
        os.utime(self.launcher, (1_700_000_000, 1_700_000_000))
        os.utime(src_file, (1_700_000_100, 1_700_000_100))
        with mock.patch.object(verify_gui_mod, "ROOT", fake_root):
            code, _, err, _, _ = self._run_main(["--skip-server", "--skip-web", "--no-sync", "--no-wait", "--launcher", str(self.launcher)])
        self.assertEqual(code, 0)
        self.assertIn("warning: launcher", err)
        os.utime(self.launcher, (1_700_000_200, 1_700_000_200))
        self.assertIsNone(verify_gui_mod.stale_launcher_source(self.launcher, fake_root))

        # can-log-c build commands: skipped for contract-only, uses --config Release, skips when up-to-date.
        can_log_src = fake_root / "libs" / "can_log" / "CMakeLists.txt"
        can_log_src.parent.mkdir(parents=True)
        can_log_src.write_text("# cmake\n", encoding="utf-8")
        os.utime(can_log_src, (1_700_000_000, 1_700_000_000))
        with mock.patch.object(verify_gui_mod, "ROOT", fake_root):
            cmds = verify_gui_mod.can_log_c_build_commands("/fake/cmake")
            self.assertEqual((len(cmds), cmds[1][cmds[1].index("--config") + 1]), (2, "Release"))
            lib_name = "vehicle_sil_can_log_c.dll" if os.name == "nt" else ("libvehicle_sil_can_log_c.dylib" if sys.platform == "darwin" else "libvehicle_sil_can_log_c.so")
            mc_lib = fake_root / "build" / "can-log-c" / "Release" / lib_name
            mc_lib.parent.mkdir(parents=True)
            mc_lib.write_bytes(b"lib")
            os.utime(mc_lib, (1_700_000_100, 1_700_000_100))
            self.assertEqual(verify_gui_mod.can_log_c_build_commands("/fake/cmake"), [])

    def test_can_log_c_build_commands_windows_ninja_mingw_and_linux_default(self) -> None:
        fake_root = self.dir / "repo-can-log"
        can_log_src = fake_root / "libs" / "can_log" / "CMakeLists.txt"
        can_log_src.parent.mkdir(parents=True)
        can_log_src.write_text("# cmake\n", encoding="utf-8")

        with (
            mock.patch.object(verify_gui_mod, "ROOT", fake_root),
            mock.patch.object(verify_gui_mod.os, "name", "nt"),
            mock.patch.dict(os.environ, {}, clear=True),
        ):
            cmds_default = verify_gui_mod.can_log_c_build_commands("/fake/cmake")
            self.assertEqual(len(cmds_default), 2)
            self.assertEqual(
                cmds_default[0],
                [
                    "/fake/cmake",
                    "-S", str(fake_root / "libs" / "can_log"),
                    "-B", str(fake_root / "build" / "can-log-c"),
                    "-DCMAKE_BUILD_TYPE=Release",
                    "-G", "Ninja",
                    "-DCMAKE_CXX_COMPILER=g++",
                    "-DVEHICLE_SIL_STATIC=ON",
                ],
            )
            self.assertEqual(
                cmds_default[1],
                ["/fake/cmake", "--build", str(fake_root / "build" / "can-log-c"), "--config", "Release", "--parallel"],
            )

        with (
            mock.patch.object(verify_gui_mod, "ROOT", fake_root),
            mock.patch.object(verify_gui_mod.os, "name", "nt"),
            mock.patch.dict(os.environ, {"CXX": "x86_64-w64-mingw32-g++"}, clear=True),
        ):
            cmds_cxx = verify_gui_mod.can_log_c_build_commands("/fake/cmake")
            self.assertIn("-DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++", cmds_cxx[0])
            self.assertIn("-G", cmds_cxx[0])
            self.assertIn("Ninja", cmds_cxx[0])
            self.assertIn("-DVEHICLE_SIL_STATIC=ON", cmds_cxx[0])

        with (
            mock.patch.object(verify_gui_mod, "ROOT", fake_root),
            mock.patch.object(verify_gui_mod.os, "name", "posix"),
            mock.patch.object(verify_gui_mod.sys, "platform", "linux"),
            mock.patch.dict(os.environ, {"CXX": "g++"}, clear=True),
        ):
            cmds_linux = verify_gui_mod.can_log_c_build_commands("/fake/cmake")
            self.assertEqual(
                cmds_linux[0],
                [
                    "/fake/cmake",
                    "-S", str(fake_root / "libs" / "can_log"),
                    "-B", str(fake_root / "build" / "can-log-c"),
                    "-DCMAKE_BUILD_TYPE=Release",
                ],
            )
            self.assertNotIn("-G", cmds_linux[0])
            self.assertNotIn("-DVEHICLE_SIL_STATIC=ON", cmds_linux[0])

    def test_launcher_control_probing_rejects_non_control_and_broken_launchers(self) -> None:
        # Accepts a launcher that advertises control-server and initial-control-v1.
        ok_proc = subprocess.CompletedProcess(
            [], 0, stdout='{"features": ["events", "control-server", "initial-control-v1"]}\n', stderr="",
        )
        with mock.patch.object(verify_gui_mod.subprocess, "run", return_value=ok_proc):
            self.assertIsNone(verify_gui_mod.launcher_control_error(self.launcher))

        # Rejects launcher missing initial-control-v1 even when control-server is present.
        no_init = subprocess.CompletedProcess([], 0, stdout='{"features": ["events", "control-server"]}\n', stderr="")
        with mock.patch.object(verify_gui_mod.subprocess, "run", return_value=no_init):
            msg_no_init = verify_gui_mod.launcher_control_error(self.launcher)
            self.assertIsNotNone(msg_no_init)
            assert msg_no_init is not None
            self.assertIn("initial-control-v1", msg_no_init)

        # Rejects non-control launcher with OS-appropriate preset recovery guidance.
        no_ctrl = subprocess.CompletedProcess([], 0, stdout='{"features": ["events"]}\n', stderr="")
        with (
            mock.patch.object(verify_gui_mod.subprocess, "run", return_value=no_ctrl),
            mock.patch.object(verify_gui_mod.os, "name", "posix"),
            mock.patch.object(verify_gui_mod.sys, "platform", "linux"),
        ):
            msg_linux = verify_gui_mod.launcher_control_error(self.launcher)
            self.assertIsNotNone(msg_linux)
            assert msg_linux is not None
            self.assertIn("control-server", msg_linux)
            self.assertIn("linux-gcc-control", msg_linux)
        with (
            mock.patch.object(verify_gui_mod.subprocess, "run", return_value=no_ctrl),
            mock.patch.object(verify_gui_mod.os, "name", "nt"),
        ):
            msg_win = verify_gui_mod.launcher_control_error(self.launcher)
            self.assertIsNotNone(msg_win)
            assert msg_win is not None
            self.assertIn("windows-mingw-control", msg_win)
            self.assertIn("MSYS2 UCRT64", msg_win)

        # Rejects non-executable, non-zero exit, invalid JSON, and missing features list.
        with mock.patch.object(verify_gui_mod.subprocess, "run", side_effect=PermissionError(13, "Permission denied")):
            err_perm = verify_gui_mod.launcher_control_error(self.launcher)
            self.assertIsNotNone(err_perm)
            assert err_perm is not None
            self.assertIn("cannot execute", err_perm)
        for label, proc, expected in (
            ("nonzero", subprocess.CompletedProcess([], 3, stdout="", stderr="boom"), "exit 3"),
            ("bad_json", subprocess.CompletedProcess([], 0, stdout="not-json", stderr=""), "invalid JSON"),
            ("no_features", subprocess.CompletedProcess([], 0, stdout='{"version": 1}', stderr=""), "features list"),
        ):
            with self.subTest(label=label), mock.patch.object(verify_gui_mod.subprocess, "run", return_value=proc):
                err = verify_gui_mod.launcher_control_error(self.launcher)
                self.assertIsNotNone(err)
                assert err is not None
                self.assertIn(expected, err)

        # End-to-end main(): non-control --launcher fails with usage exit code 2 before running any step.
        ran: list[str] = []
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(verify_gui_mod, "LOG_DIR", self.log_dir),
            mock.patch.object(verify_gui_mod.shutil, "which", return_value="/fake/tool"),
            mock.patch.object(verify_gui_mod.subprocess, "run", return_value=no_ctrl),
            mock.patch.object(verify_gui_mod, "run_step", side_effect=lambda step, *a, **kw: ran.append(step.name)),
            mock.patch.object(sys, "argv", ["scripts/verify-gui.py", "--skip-web", "--no-sync", "--launcher", str(self.launcher)]),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            with self.assertRaises(SystemExit) as ctx:
                verify_gui_mod.main()
        self.assertEqual(ctx.exception.code, 2)
        self.assertEqual(ran, [])
        self.assertIn("missing required feature 'control-server'", err.getvalue())


    def test_verify_web_and_gui_child_env_sanitization(self) -> None:
        # verify-web.py: non-e2e keeps VIRTUAL_ENV/UV_PYTHON; e2e strips them too; PYTHONHOME always stripped.
        captured: dict[str, dict[str, str]] = {}

        class FakeProc:
            def __init__(self, cmd, cwd=None, env=None, stdout=None, stderr=None, stdin=None, **kwargs):
                self._env = dict(env or {})
                self.pid = 1234

            def wait(self):
                return 0

        polluted = {
            "PYTHONHOME": "/polluted/3.13",
            "__PYVENV_LAUNCHER__": "/polluted/shim",
            "VIRTUAL_ENV": "/polluted/venv",
            "UV_PYTHON": "3.12",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
            "PYTHONPATH": "/keep/python",
            "PYTHONUTF8": "1",
        }
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            with mock.patch.dict(os.environ, polluted, clear=False):
                before = dict(os.environ)
                base_env = verify_web_mod.verify_common.sanitized_python_env()

                def fake_popen(cmd, **kwargs):
                    step_name = cmd[-1]
                    captured[step_name] = dict(kwargs.get("env") or {})
                    return FakeProc(cmd, **kwargs)

                with mock.patch.object(verify_web_mod.subprocess, "Popen", side_effect=fake_popen):
                    verify_web_mod.run_step(verify_web_mod.Step("lint", ["npm", "run", "lint"]), base_env, tmp / "lint.log")
                    verify_web_mod.run_step(verify_web_mod.Step("e2e", ["npm", "run", "e2e"]), base_env, tmp / "e2e.log")
                self.assertEqual(dict(os.environ), before)

        self.assertNotIn("PYTHONHOME", captured["lint"])
        self.assertNotIn("__PYVENV_LAUNCHER__", captured["lint"])
        self.assertEqual(captured["lint"].get("VIRTUAL_ENV"), "/polluted/venv")
        self.assertEqual(captured["lint"].get("UV_PYTHON"), "3.12")
        self.assertEqual(captured["lint"].get("PYTHONPATH"), "/keep/python")
        self.assertEqual(captured["lint"].get("PYTHONUTF8"), "1")

        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON",
                         "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertNotIn(stripped, captured["e2e"])
        self.assertEqual(captured["e2e"].get("PYTHONPATH"), "/keep/python")
        self.assertEqual(captured["e2e"].get("PYTHONUTF8"), "1")

        # verify-gui.py builds an isolated uv env without mutating parent os.environ.
        seen_gui_env: dict[str, str] = {}

        def fake_run_step(step, env, log, junit=None):
            seen_gui_env.clear()
            seen_gui_env.update(env)
            step.ok = True

        with tempfile.TemporaryDirectory() as d:
            venv_dir = Path(d) / "venv"
            venv_dir.mkdir()
            with (
                mock.patch.dict(os.environ, {**polluted, "UV_PROJECT_ENVIRONMENT": str(venv_dir)}, clear=False),
                mock.patch.object(sys, "argv", ["scripts/verify-gui.py", "--skip-web", "--no-wait", "--no-sync"]),
                mock.patch.object(verify_gui_mod.verify_common, "reconfigure_stdio"),
                mock.patch.object(verify_gui_mod.verify_common, "install_sigterm_handler"),
                mock.patch.object(verify_gui_mod.shutil, "which", return_value="/fake/uv"),
                mock.patch.object(verify_gui_mod, "can_log_c_build_commands", return_value=[]),
                mock.patch.object(verify_gui_mod, "run_step", side_effect=fake_run_step),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                before = dict(os.environ)
                rc = verify_gui_mod.main()
                self.assertEqual(dict(os.environ), before)
        self.assertEqual(rc, 0)
        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON",
                         "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertNotIn(stripped, seen_gui_env)
        self.assertEqual(seen_gui_env.get("PYTHONPATH"), "/keep/python")
        self.assertEqual(seen_gui_env.get("PYTHONUTF8"), "1")


if __name__ == "__main__":
    unittest.main()
