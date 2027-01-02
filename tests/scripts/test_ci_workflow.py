# SPDX-License-Identifier: MIT
"""Tests of .github/workflows/ci.yml (and release/deps workflow invariants): branch protection gate (`all checks`),
action SHA pinning, cross-file allowlist/include-closure guards, release CI gate jq filter, and `changes` job routing.

    python tests/scripts/test_ci_workflow.py      (exit code 0 when every test passes; needs PyYAML)
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import hashlib
import importlib.util
import io
import itertools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

ROOT = Path(__file__).resolve().parents[2]
CI_TEXT = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
RELEASE_TEXT = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
BUILD_DEPS_GRPC_TEXT = (ROOT / ".github" / "workflows" / "build-deps-grpc.yml").read_text(encoding="utf-8")
MSYS2_CONFIG = json.loads((ROOT / ".github/msys2-ci.json").read_text(encoding="utf-8"))
MSYS2_WEEKLY = yaml.safe_load((ROOT / ".github/workflows/msys2-weekly.yml").read_text(encoding="utf-8"))
MSYS2_ACTION = "./.github/actions/msys2-env"
VERIFY_ACTION = "./.github/actions/windows-verify"
MSYS2_STEPS = yaml.safe_load((ROOT / MSYS2_ACTION / "action.yml").read_text(encoding="utf-8"))["runs"]["steps"]
VERIFY_STEPS = yaml.safe_load((ROOT / VERIFY_ACTION / "action.yml").read_text(encoding="utf-8"))["runs"]["steps"]
WORKFLOW = yaml.safe_load(CI_TEXT)
RELEASE_WORKFLOW = yaml.safe_load(RELEASE_TEXT)
BUILD_DEPS_GRPC_WORKFLOW = yaml.safe_load(BUILD_DEPS_GRPC_TEXT)
ON = WORKFLOW.get("on") or WORKFLOW.get(True)
JOBS = WORKFLOW["jobs"]
GATE = "all-checks"
# Jobs that `all checks` does not wait for: the thread sanitizer, which does not hold a pull request (its result there
# is a success because of continue-on-error), and which fails the run on main (release.yml reads the run).
NOT_WAITED = {"linux-tsan"}
BUILD_IF = "!cancelled() && needs.changes.result == 'success' && "
FETCH_JOBS = {
    "ccache-fetch-linux": {
        "linux-gcc-debug",
        "linux-gcc-release",
        "linux-gcc-static",
        "linux-gcc-control",
        "linux-clang-asan",
    },
    "ccache-fetch-linux-side": {
        "linux-clang-tsan",
        "linux-oldest-cmake",
    },
    "ccache-fetch-windows": {
        "windows-mingw-release",
        "windows-mingw-control",
    },
}
BUILD_TO_FETCH = {
    "linux": "ccache-fetch-linux",
    "linux-tsan": "ccache-fetch-linux-side",
    "linux-oldest-cmake": "ccache-fetch-linux-side",
    "windows": "ccache-fetch-windows",
    "windows-mingw-control": "ccache-fetch-windows",
}


def find_bash() -> str | None:
    """Finds a POSIX bash (skipping any Windows System32 WSL stub)."""
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory or "system32" in directory.lower():
            continue
        candidate = shutil.which("bash", path=directory)
        if candidate:
            return candidate
    return None


BASH = find_bash()


class AllChecks(unittest.TestCase):
    def test_gate_name_needs_results_and_always_if(self):
        self.assertEqual(JOBS[GATE]["name"], "all checks")
        needs = JOBS[GATE]["needs"]
        needs = [needs] if isinstance(needs, str) else needs
        others = sorted(name for name in JOBS if name != GATE and name not in NOT_WAITED)
        self.assertEqual(
            sorted(needs),
            others,
            f"add a new job to `needs` of {GATE} in .github/workflows/ci.yml (and to its RESULTS list)",
        )
        steps = JOBS[GATE]["steps"]
        self.assertEqual(len(steps), 2)
        cancel_step, verdict_step = steps
        self.assertEqual(cancel_step["name"], "Fail if workflow run was cancelled")
        self.assertEqual(str(cancel_step["if"]).strip(), "cancelled()")
        self.assertNotIn("env", cancel_step)
        self.assertIn("exit 1", cancel_step["run"])
        self.assertEqual(verdict_step["name"], "Every job passed or was left out")
        self.assertEqual(str(verdict_step["if"]).strip(), "${{ !cancelled() }}")
        self.assertNotIn("WORKFLOW_CANCELLED", verdict_step["env"])
        results = verdict_step["env"]["RESULTS"]
        for name in others:
            self.assertIn(f"needs.{name}.result", results, f"RESULTS of {GATE} does not list {name}")
        # Verify every job's scheduling flag in RESULTS matches its actual `if:` condition in ci.yml.
        expected_flags = {}
        for line in results.splitlines():
            parts = line.strip().split(" ", 1)
            if len(parts) == 2:
                job_name, rest = parts
                marker = f" ${{{{ needs.{job_name}.result }}}}"
                self.assertTrue(rest.endswith(marker), f"unexpected RESULTS line for {job_name}: {line}")
                expected_flags[job_name] = rest[: -len(marker)]
        self.assertEqual(sorted(expected_flags), others)
        self.assertEqual(expected_flags["changes"], "true")
        for fetch_job in FETCH_JOBS:
            self.assertEqual(expected_flags[fetch_job], "optional")
        self.assertEqual(expected_flags["python"], "true")
        for name in others:
            if name in ("changes", *FETCH_JOBS, "python"):
                continue
            job_if = " ".join(str(JOBS[name].get("if", "")).split())
            if job_if.startswith(BUILD_IF):
                job_if = job_if[len(BUILD_IF):]
            self.assertEqual(
                expected_flags[name],
                f"${{{{ {job_if} }}}}",
                f"all-checks scheduling condition for {name} drifted from ci.yml job `if:`",
            )
        # `!cancelled()` would leave the job skipped in a cancelled run, and a skipped required check passes.
        self.assertEqual(str(JOBS[GATE]["if"]).strip(), "always()")

    @unittest.skipIf(BASH is None, "bash is needed to run the all-checks verdict")
    def test_all_checks_verdict_handles_windows_control_outcomes(self):
        cancel_step, verdict_step = JOBS[GATE]["steps"]
        cancel_proc = subprocess.run(
            [BASH, "-euo", "pipefail", "-c", cancel_step["run"]],
            capture_output=True,
            text=True,
        )
        self.assertEqual(cancel_proc.returncode, 1)
        self.assertIn("Workflow run was cancelled", cancel_proc.stdout)

        script = verdict_step["run"]

        def run_gate(rows: dict[str, tuple[str, str]]) -> subprocess.CompletedProcess[str]:
            results = "\n".join(f"{job} {exp} {res}" for job, (exp, res) in rows.items()) + "\n"
            return subprocess.run(
                [BASH, "-euo", "pipefail", "-c", script],
                env={**os.environ, "RESULTS": results},
                capture_output=True,
                text=True,
            )

        base_rows = {
            "changes": ("true", "success"),
            "ccache-fetch-linux": ("optional", "skipped"),
            "ccache-fetch-linux-side": ("optional", "skipped"),
            "ccache-fetch-windows": ("optional", "skipped"),
            "linux": ("false", "skipped"),
            "linux-oldest-cmake": ("false", "skipped"),
            "windows": ("false", "skipped"),
            "windows-mingw-control": ("false", "skipped"),
            "gui": ("false", "skipped"),
            "gui-e2e": ("false", "skipped"),
            "gui-server": ("false", "skipped"),
            "python": ("true", "success"),
        }
        for scheduled, outcome, expected_rc in (
            ("false", "skipped", 0),
            ("false", "success", 0),
            ("false", "failure", 1),
            ("false", "cancelled", 1),
            ("true", "success", 0),
            ("true", "skipped", 1),
            ("true", "failure", 1),
            ("true", "cancelled", 1),
        ):
            with self.subTest(scheduled=scheduled, windows_mingw_control=outcome):
                rows = {**base_rows, "windows-mingw-control": (scheduled, outcome)}
                proc = run_gate(rows)
                self.assertEqual(proc.returncode, expected_rc, f"{scheduled}/{outcome}: {proc.stdout}\n{proc.stderr}")

        # (a) Scheduled-but-skipped compiler job fails all-checks naming the job.
        for skipped_job in ("linux", "linux-oldest-cmake", "windows", "windows-mingw-control", "gui", "gui-e2e", "gui-server", "python"):
            with self.subTest(unexpectedly_skipped=skipped_job):
                proc = run_gate({**base_rows, skipped_job: ("true", "skipped")})
                self.assertEqual(proc.returncode, 1, proc.stdout)
                self.assertIn(skipped_job, proc.stdout)

        # (b) Cancel during any ccache-fetch-* job fails all-checks (both via step 1 if: cancelled() and fetch=cancelled / skipped builds).
        for fetch_job in FETCH_JOBS:
            for label, fetch_res, linux_row in (
                ("cancelled-during-fetch-full", "cancelled", ("true", "skipped")),
                ("fetch-cancelled-alone", "cancelled", ("false", "skipped")),
            ):
                with self.subTest(fetch_job=fetch_job, cancel_case=label):
                    proc = run_gate({**base_rows, fetch_job: ("optional", fetch_res), "linux": linux_row})
                    self.assertEqual(proc.returncode, 1, f"{fetch_job}/{label}: {proc.stdout}\n{proc.stderr}")

        # (c) Any ccache-fetch-* failure or skip with all scheduled build jobs succeeding PASSES all-checks.
        for fetch_job in FETCH_JOBS:
            for fetch_res in ("success", "failure", "skipped"):
                with self.subTest(fetch_job=fetch_job, cold_fallback_fetch=fetch_res):
                    proc = run_gate({
                        **base_rows,
                        fetch_job: ("optional", fetch_res),
                        "linux": ("true", "success"),
                        "windows": ("true", "success"),
                    })
                    self.assertEqual(proc.returncode, 0, f"{fetch_job}/{fetch_res}: {proc.stdout}\n{proc.stderr}")

        # (d) Legitimate skips (docs-only PR, gui-docs-only PR, python-only/non-gui-scripts PR) PASS all-checks.
        for scenario, overrides in (
            ("docs-only", {}),
            ("gui-docs-only", {"gui": ("true", "success"), "gui-e2e": ("false", "skipped"), "gui-server": ("true", "success")}),
            ("non-gui-scripts", {"windows": ("true", "success")}),
        ):
            with self.subTest(legit_skip=scenario):
                proc = run_gate({**base_rows, **overrides})
                self.assertEqual(proc.returncode, 0, f"{scenario}: {proc.stdout}\n{proc.stderr}")

    def test_unwaited_job_holds_only_main_and_warns_on_pr(self):
        for name in NOT_WAITED:
            self.assertEqual(
                str(JOBS[name]["continue-on-error"]).strip(),
                "${{ github.event_name == 'pull_request' }}",
                name,
            )
        warn = next(s for s in JOBS["linux-tsan"]["steps"] if s.get("name") == "Warn on PR TSan failure")
        self.assertEqual(warn["if"], "failure() && github.event_name == 'pull_request'")

    def test_no_workflow_level_paths_filter_and_linux_matrix_guarded(self):
        for trigger in ("push", "pull_request"):
            self.assertIn(trigger, ON)
            config = ON[trigger] or {}
            self.assertNotIn("paths", config, trigger)
            self.assertNotIn("paths-ignore", config, trigger)
        self.assertEqual(str(JOBS["linux"].get("if", "")).strip(), BUILD_IF + "needs.changes.outputs.presets != '[]'")

    def test_every_real_launcher_server_test_matches_control_filter(self):
        step = next(s for s in JOBS["linux"]["steps"] if s.get("name") == "The GUI server against this launcher")
        self.assertEqual(step.get("if"), "matrix.preset == 'linux-gcc-control'")
        self.assertIn("-k test_real_", step["run"])
        self.assertIn("--launcher build/linux-gcc-control/tools/launch/vehicle_sil_launch", step["run"])
        self.assertEqual(
            (step.get("env") or {}).get("VEHICLE_SIL_CAN_LOG_LIB"),
            "${{ github.workspace }}/build/linux-gcc-control/libs/can_log/libvehicle_sil_can_log_c.so",
        )
        # Independent raw-launcher Events v4 parity stays on linux-gcc-debug without starting vehicle-sil-gui.
        events_step = next(
            s for s in JOBS["linux"]["steps"] if s.get("name") == "The GUI's Events v4 contract against this launcher"
        )
        self.assertIn("matrix.preset == 'linux-gcc-debug'", events_step["if"])
        self.assertIn("test_real_launcher_events_v4_contract_and_stub_parity", events_step["run"])
        self.assertNotIn("verify-gui.py", events_step["run"])
        tests_dir = ROOT / "gui" / "server" / "tests"
        for path in sorted(tests_dir.rglob("test_*.py")):
            if path.relative_to(tests_dir).as_posix() == "test_example_client.py":
                continue
            text = path.read_text(encoding="utf-8")
            if any(token in text for token in ("VEHICLE_SIL_GUI_LAUNCHER", "VEHICLE_SIL_GUI_EXAMPLES", "real_configs")):
                self.assertTrue(
                    path.name.startswith("test_real_"),
                    f"{path.name} uses real launcher fixtures, so its name must start with test_real_",
                )

    def test_release_workflow_decouples_cpp_builds_from_web(self):
        rjobs = RELEASE_WORKFLOW["jobs"]
        for builder in ("build-linux", "build-windows"):
            self.assertIn(builder, rjobs)
            self.assertNotIn("needs", rjobs[builder])
        self.assertEqual(sorted(rjobs["package-linux"]["needs"]), ["build-linux", "web"])
        self.assertEqual(sorted(rjobs["package-windows"]["needs"]), ["build-windows", "web"])
        self.assertEqual(sorted(rjobs["draft"]["needs"]), ["package-linux", "package-windows", "web"])


class WorkflowInvariants(unittest.TestCase):
    """Cross-file and security invariants across workflows (avoiding brittle command-flag mirroring)."""

    def test_no_status_check_functions_in_workflow_env(self):
        # GitHub Actions rejects status-check functions (cancelled(), always(), success(), failure())
        # inside workflow-, job-, or step-level env: values at workflow parse time.
        status_fn_re = re.compile(r"\b(?:cancelled|always|success|failure)\s*\(", re.I)
        expr_re = re.compile(r"\$\{\{(.*?)\}\}", re.S)
        workflow_paths = sorted((ROOT / ".github" / "workflows").glob("*.yml"))
        self.assertTrue(workflow_paths)
        for path in workflow_paths:
            wf = yaml.safe_load(path.read_text(encoding="utf-8"))
            env_scopes = [(f"{path.name}:workflow", wf.get("env"))]
            for job_name, job in (wf.get("jobs") or {}).items():
                if not isinstance(job, dict):
                    continue
                env_scopes.append((f"{path.name}:{job_name}", job.get("env")))
                for idx, step in enumerate(job.get("steps") or []):
                    if isinstance(step, dict):
                        step_label = step.get("name") or f"step[{idx}]"
                        env_scopes.append((f"{path.name}:{job_name}:{step_label}", step.get("env")))
            for scope, env in env_scopes:
                if not isinstance(env, dict):
                    continue
                for key, val in env.items():
                    for expr in expr_re.findall(str(val)):
                        self.assertIsNone(
                            status_fn_re.search(expr),
                            f"{scope} env.{key} must not call status-check functions: {val!r}",
                        )

    def test_actions_pinned_by_sha_and_no_broken_env_image_version(self):
        for name, text, wf in (
            ("ci.yml", CI_TEXT, WORKFLOW),
            ("release.yml", RELEASE_TEXT, RELEASE_WORKFLOW),
            ("build-deps-grpc.yml", BUILD_DEPS_GRPC_TEXT, BUILD_DEPS_GRPC_WORKFLOW),
        ):
            self.assertNotIn("env.ImageVersion", text, f"{name} must read ImageVersion via a runner-img step output")
            for line in text.splitlines():
                m = re.search(r"^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?", line)
                if m:
                    ref, comment = m.group(1), m.group(2)
                    if ref.startswith("./"):
                        self.assertIn(ref, (MSYS2_ACTION, VERIFY_ACTION))
                        self.assertEqual(name, "ci.yml")
                        continue
                    self.assertRegex(ref, r"@[0-9a-f]{40}$", f"unpinned action in {name}: {line}")
                    self.assertIsNotNone(comment, f"missing version comment on action in {name}: {line}")
                    self.assertRegex(comment, r"^v\d+\.\d+\.\d+$", f"{name}: {line}")
            for job_name, job in wf["jobs"].items():
                seen_runner_img = False
                for step in job.get("steps", []):
                    if step.get("id") == "runner-img":
                        seen_runner_img = True
                    key = str((step.get("with") or {}).get("key", ""))
                    if "steps.runner-img.outputs.version" in key:
                        self.assertTrue(
                            seen_runner_img,
                            f"{name}:{job_name} references steps.runner-img.outputs.version before defining runner-img",
                        )

    def test_cross_job_wiring_and_permissions(self):
        # gui and gui-e2e split gui (checks/examples/workbench) and gui (screen e2e) in parallel,
        # while gui-server runs --with-contract after building standalone can-log-c.
        self.assertEqual(JOBS["gui"]["needs"], "changes")
        self.assertEqual(JOBS["gui-e2e"]["needs"], "changes")
        self.assertEqual(JOBS["gui"]["runs-on"], "ubuntu-24.04")
        self.assertEqual(JOBS["gui-e2e"]["runs-on"], "ubuntu-24.04")
        self.assertEqual(JOBS["gui"]["if"], "needs.changes.outputs.gui == 'true'")
        self.assertEqual(
            JOBS["gui-e2e"]["if"],
            "needs.changes.outputs.gui == 'true' && needs.changes.outputs.docs_only != 'true'",
        )

        sys.path.insert(0, str(ROOT / "scripts"))
        spec = importlib.util.spec_from_file_location("verify_web", ROOT / "scripts" / "verify-web.py")
        verify_web_mod = importlib.util.module_from_spec(spec)
        assert spec is not None and spec.loader is not None
        sys.modules[spec.name] = verify_web_mod
        spec.loader.exec_module(verify_web_mod)

        gui_steps = JOBS["gui"]["steps"]
        e2e_steps = JOBS["gui-e2e"]["steps"]
        gui_web_step = next(s for s in gui_steps if s.get("name") == "Web checks, unit tests, package and consumers")
        e2e_web_step = next(s for s in e2e_steps if s.get("name") == "Screen end-to-end tests")
        m_gui = re.search(r"scripts/verify-web\.py\b.*?--only\s+([a-z0-9,_-]+)", gui_web_step["run"])
        m_e2e = re.search(r"scripts/verify-web\.py\b.*?--only\s+([a-z0-9,_-]+)", e2e_web_step["run"])
        self.assertIsNotNone(m_gui)
        self.assertIsNotNone(m_e2e)
        gui_only = set(m_gui.group(1).split(","))
        e2e_only = set(m_e2e.group(1).split(","))
        web_scripts = json.loads((ROOT / "gui" / "web" / "package.json").read_text(encoding="utf-8"))["scripts"]
        build_parts = [part.strip() for part in web_scripts["build"].split("&&")]
        # gui-e2e omits the standalone `bundle` step because verify-web's `build` runs `npm run build`
        # (which invokes `npm run build:client`), and `bundle` runs only `npm run build:client`.
        captured_cmds: dict[str, list[str]] = {}
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp_dir = Path(tmp_str)
            tmp_web = tmp_dir / "web"
            (tmp_web / "node_modules").mkdir(parents=True)
            (tmp_web / "package.json").write_text("{}", encoding="utf-8")

            def _capture_step(step, _env, _log, _junit=None) -> None:
                captured_cmds[step.name] = list(step.command)
                step.ok = True
                step.code = 0

            with (
                mock.patch.object(verify_web_mod, "WEB", tmp_web),
                mock.patch.object(verify_web_mod, "LOG_DIR", tmp_dir / "logs"),
                mock.patch.object(verify_web_mod.shutil, "which", side_effect=lambda cmd: f"/fake/{cmd}"),
                mock.patch.object(verify_web_mod, "check_engine"),
                mock.patch.object(verify_web_mod, "run_step", side_effect=_capture_step),
                mock.patch.object(verify_web_mod.verify_common, "reconfigure_stdio"),
                mock.patch.object(verify_web_mod.verify_common, "install_sigterm_handler"),
                mock.patch.object(sys, "argv", ["scripts/verify-web.py", "--only", "build,bundle", "--no-wait"]),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(verify_web_mod.main(), 0)
        self.assertEqual(
            captured_cmds,
            {
                "build": ["/fake/npm", "run", "build"],
                "bundle": ["/fake/npm", "run", "build:client"],
            },
        )
        self.assertIn("npm run build:client", build_parts)
        self.assertTrue(gui_only.isdisjoint(e2e_only), f"overlapping verify-web steps: {gui_only & e2e_only}")
        self.assertEqual(gui_only | e2e_only, set(verify_web_mod.ALL_STEPS) - {"install", "bundle", "e2e-dev"})
        self.assertEqual(e2e_only, {"build", "e2e"})

        for job_name in ("gui", "gui-e2e"):
            all_runs = "\n".join(str(s.get("run", "")) for s in JOBS[job_name]["steps"])
            self.assertNotIn("--with-contract", all_runs, job_name)
            self.assertNotIn("test:protocol-contract", all_runs, job_name)

        e2e_c_abi = next(s for s in e2e_steps if s.get("name") == "Build standalone CAN log C ABI")
        self.assertLess(e2e_steps.index(e2e_c_abi), e2e_steps.index(e2e_web_step))
        self.assertNotIn(
            "Build standalone CAN log C ABI",
            [s.get("name") for s in gui_steps],
        )

        example_step = next(s for s in gui_steps if s.get("name") == "Example clients")
        self.assertIn("gui/server/tests/test_example_client.py", example_step["run"])
        self.assertEqual(example_step["env"]["VEHICLE_SIL_GUI_REQUIRE_CONTROL"], "1")
        self.assertIn("--junitxml=build/logs/ci-example.junit.xml", example_step["run"])
        workbench_step = next(s for s in gui_steps if s.get("name") == "Workbench (build and browser tests)")
        self.assertIn("scripts/verify-web.py --skip-install --workbench", workbench_step["run"])
        self.assertEqual(workbench_step["env"]["VEHICLE_SIL_GUI_REQUIRE_CONTROL"], "1")
        self.assertEqual(e2e_web_step["env"]["VEHICLE_SIL_GUI_REQUIRE_CONTROL"], "1")
        gui_all_runs = "\n".join(str(s.get("run", "")) for s in gui_steps)
        for doc_cmd in (
            "npm run format:check",
            "npm --prefix gui/web run test:timeline",
            "npm --prefix gui/web run pack:client",
            "node gui/client/fixtures/verify-consumers.mjs --no-install --skip-runtime",
        ):
            self.assertIn(doc_cmd, gui_all_runs)
        fixture_cache = next(s for s in gui_steps if s.get("id") == "consumer-fixture-modules")
        fixture_install = next(s for s in gui_steps if s.get("name") == "Install consumer fixture packages")
        self.assertIn("needs.changes.outputs.gui_pack_docs == 'true'", fixture_cache["if"])
        self.assertIn("needs.changes.outputs.gui_pack_docs == 'true'", fixture_install["if"])

        self.assertEqual(JOBS["gui"]["env"]["VEHICLE_SIL_LOG_ARTIFACT"], "logs-gui")
        self.assertEqual(JOBS["gui-e2e"]["env"]["VEHICLE_SIL_LOG_ARTIFACT"], "logs-gui-e2e")
        gui_artifacts = {
            (s.get("with") or {}).get("name"): s
            for s in gui_steps
            if str(s.get("uses", "")).startswith("actions/upload-artifact@")
        }
        e2e_artifacts = {
            (s.get("with") or {}).get("name"): s
            for s in e2e_steps
            if str(s.get("uses", "")).startswith("actions/upload-artifact@")
        }
        self.assertEqual(set(gui_artifacts), {"junit-gui", "logs-gui"})
        self.assertEqual(set(e2e_artifacts), {"junit-gui-e2e", "logs-gui-e2e"})
        self.assertEqual(gui_artifacts["logs-gui"].get("if"), "failure()")
        self.assertEqual(e2e_artifacts["logs-gui-e2e"].get("if"), "failure()")
        gui_summary = next(s for s in gui_steps if s.get("name") == "Workbench test timing summary")
        self.assertIn("build/logs/ci-workbench-e2e.junit.xml", gui_summary["run"])
        e2e_summary = next(s for s in e2e_steps if s.get("name") == "End-to-end test timing summary")
        self.assertIn("build/logs/ci-web-e2e.junit.xml", e2e_summary["run"])

        srv_steps = JOBS["gui-server"]["steps"]
        srv_step = next(s for s in srv_steps if s.get("name") == "Server")
        c_abi_step = next(s for s in srv_steps if s.get("name") == "Build standalone CAN log C ABI")
        self.assertLess(srv_steps.index(c_abi_step), srv_steps.index(srv_step))
        self.assertIn("--with-contract", srv_step["run"])

        # python job needs changes, checks repo rules unconditionally, fast-paths docs-only PRs, and passes --require-can-log;
        # non-filtered runs enable unit test batching.
        self.assertEqual(JOBS["changes"]["outputs"]["ctest_filter"], "${{ steps.look.outputs.ctest_filter }}")
        py_needs = JOBS["python"].get("needs")
        py_needs = [py_needs] if isinstance(py_needs, str) else list(py_needs or [])
        self.assertIn("changes", py_needs)
        rules_step = next(s for s in JOBS["python"]["steps"] if s.get("name") == "Repository rules")
        self.assertNotIn("if", rules_step)
        self.assertIn("python3 scripts/check-repo-rules.py", rules_step["run"])
        py_step = next(s for s in JOBS["python"]["steps"] if s.get("name") == "Python checks")
        self.assertEqual(
            py_step["env"]["DOCS_ONLY"],
            "${{ github.event_name == 'pull_request' && needs.changes.outputs.docs_only == 'true' }}",
        )
        self.assertIn("--skip-lowest --only schema,template", py_step["run"])
        self.assertIn("--require-can-log", py_step["run"])
        self.assertIn("--skip-repo-rules", py_step["run"])
        self.assertLess(JOBS["python"]["steps"].index(rules_step), JOBS["python"]["steps"].index(py_step))
        for job_name in ("linux", "windows"):
            steps = VERIFY_STEPS if job_name == "windows" else JOBS[job_name]["steps"]
            step = next(s for s in steps if s.get("name") == "Configure, build and test")
            expected = "${{ inputs.ctest-filter }}" if job_name == "windows" else "${{ needs.changes.outputs.ctest_filter }}"
            self.assertEqual(step["env"]["CTEST_FILTER"], expected, job_name)
            self.assertIn('--tests "$CTEST_FILTER"', step["run"], job_name)
            self.assertIn("-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON", step["run"], job_name)
            # Batching must only be enabled when CTEST_FILTER is empty (in the else branch).
            self.assertRegex(
                step["run"],
                r'if \[ -n "\$CTEST_FILTER" \]; then\s+extra\+=\(--tests "\$CTEST_FILTER"\)\s+else\s+extra\+=\(--cmake-arg=-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON\)\s+fi',
                job_name,
            )

        # Lightweight Windows shared-gRPC control-launcher job wiring.
        self.assertEqual(JOBS["changes"]["outputs"]["windows_control"], "${{ steps.look.outputs.windows_control }}")
        wctrl = JOBS["windows-mingw-control"]
        self.assertEqual(wctrl["name"], "windows (windows-mingw-control)")
        self.assertEqual(wctrl["needs"], ["changes", "ccache-fetch-windows"])
        self.assertEqual(wctrl["if"], BUILD_IF + "needs.changes.outputs.windows_control == 'true'")
        self.assertEqual(wctrl["runs-on"], "windows-2025")
        wctrl_pkgs = set(MSYS2_CONFIG["profiles"]["control"]["packages"])
        for pkg in (
            "mingw-w64-ucrt-x86_64-python",
            "mingw-w64-ucrt-x86_64-python-yaml",
            "mingw-w64-ucrt-x86_64-grpc",
        ):
            self.assertIn(pkg, wctrl_pkgs)
        wctrl_build = next(s for s in VERIFY_STEPS if s.get("name") == "Configure and build launcher (shared gRPC)")
        self.assertIn("cmake --preset windows-mingw-control", wctrl_build["run"])
        self.assertIn("--target vehicle_sil_launch", wctrl_build["run"])
        self.assertIn(r"vehicle-sil: gRPC .* found \(.*, shared: [^)]+\)", wctrl_build["run"])
        self.assertIn("--no-tests=error", wctrl_build["run"])
        wctrl_verify = next(
            s for s in VERIFY_STEPS if s.get("name") == "Verify standalone launcher with minimal Windows PATH"
        )
        self.assertEqual(wctrl_verify.get("shell"), "pwsh")
        self.assertIn("System32", wctrl_verify["run"])
        self.assertIn("version --json", wctrl_verify["run"])
        self.assertIn("control-server", wctrl_verify["run"])

        # build-deps-grpc stays workflow_dispatch with minimal permissions (packages:write only on publish).
        on_cfg = BUILD_DEPS_GRPC_WORKFLOW.get("on") or BUILD_DEPS_GRPC_WORKFLOW.get(True)
        self.assertEqual(list(on_cfg.keys()), ["workflow_dispatch"])
        self.assertEqual(BUILD_DEPS_GRPC_WORKFLOW.get("permissions"), {"contents": "read"})
        deps_jobs = BUILD_DEPS_GRPC_WORKFLOW["jobs"]
        self.assertEqual(deps_jobs["publish"].get("permissions"), {"contents": "read", "packages": "write"})
        self.assertNotIn("permissions", deps_jobs["build-linux"])
        self.assertNotIn("permissions", deps_jobs["build-windows"])

    def test_release_ci_gate_jq_filter(self):
        gate = next(s for s in RELEASE_WORKFLOW["jobs"]["draft"]["steps"] if s.get("name") == "ci.yml passed on this commit")
        m = re.search(r"--jq '([^']+)'", gate["run"])
        self.assertIsNotNone(m, "release.yml ci.yml gate must have a single-quoted --jq filter")
        jq_bin = shutil.which("jq")
        if jq_bin is None:
            self.skipTest("jq is needed to execute the release.yml ci.yml gate filter")

        cases = [
            ("no runs", [], "no run"),
            ("pull_request only", [{"event": "pull_request", "status": "completed", "conclusion": "success"}], "no run"),
            ("push success", [{"event": "push", "status": "completed", "conclusion": "success"}], "success"),
            ("single cancelled push", [{"event": "push", "status": "completed", "conclusion": "cancelled"}], "completed/cancelled"),
            (
                "cancelled push + dispatch success",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "success"},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "success",
            ),
            (
                "cancelled push + PR success still fails",
                [
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                    {"event": "pull_request", "status": "completed", "conclusion": "success"},
                ],
                "completed/cancelled",
            ),
            (
                "failed push + dispatch success still fails",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "success"},
                    {"event": "push", "status": "completed", "conclusion": "failure"},
                ],
                "completed/success, completed/failure",
            ),
            (
                "in-progress run with success conclusion still fails",
                [{"event": "push", "status": "in_progress", "conclusion": "success"}],
                "in_progress/success",
            ),
            (
                "cancelled push + failed dispatch reports failure",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "failure"},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "completed/failure",
            ),
            (
                "cancelled push + queued dispatch reports queued",
                [
                    {"event": "workflow_dispatch", "status": "queued", "conclusion": None},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "queued/",
            ),
        ]
        jq_filter = m.group(1)
        for desc, payload, expected in cases:
            with self.subTest(desc=desc):
                proc = subprocess.run(
                    [jq_bin, "-r", jq_filter],
                    input=json.dumps(payload),
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, f"{desc}: stderr={proc.stderr}")
                self.assertEqual(proc.stdout.strip(), expected, desc)

    @unittest.skipIf(
        BASH is None or any(shutil.which(cmd) is None for cmd in ("git", "sha256sum", "tee", "awk", "sort")),
        "bash, git, sha256sum, tee, awk and sort are needed to run the cpp-hash step",
    )
    def test_cpp_hash_paths_exist_and_produce_hex_digest(self):
        step = next(s for s in JOBS["changes"]["steps"] if s.get("id") == "cpp-hash")
        self.assertNotIn("HEAD:.github/workflows/ci.yml", step["run"])
        self.assertIn("cpp-build-input-v1", step["run"])
        paths = re.findall(r"HEAD:([^\s\\)|]+)", step["run"])
        self.assertGreaterEqual(len(paths), 13)
        for rel in paths:
            self.assertTrue((ROOT / rel).exists(), f"cpp-hash path missing on HEAD: {rel}")

        wrapper = 'export PATH="/usr/bin:/bin:$PATH"\nset -euo pipefail\n' + step["run"]

        def eval_hash(cwd: Path) -> str:
            out = cwd / ".gh_out_tmp.txt"
            if out.exists():
                out.unlink()
            env = {**os.environ, "GITHUB_OUTPUT": out.as_posix()}
            proc = subprocess.run([BASH, "-c", wrapper], cwd=cwd, env=env, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"stdout: {proc.stdout}\nstderr: {proc.stderr}")
            outputs = dict(
                line.strip().split("=", 1)
                for line in out.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            out.unlink(missing_ok=True)
            return outputs["hash"]

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "github_output.txt"
            env = {**os.environ, "GITHUB_OUTPUT": out.as_posix()}
            proc = subprocess.run([BASH, "-c", wrapper], cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"stdout: {proc.stdout}\nstderr: {proc.stderr}")
            outputs = dict(
                line.strip().split("=", 1)
                for line in out.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
        self.assertRegex(outputs["hash"], r"^[0-9a-f]{16}$")

        # Verify in a minimal synthetic git repo that ci.yml and tests/scripts/ changes do NOT rotate
        # cpp_hash, while libs/ and tests/launch/ changes DO rotate cpp_hash.
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            git_env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }

            def git(*args: str) -> None:
                proc = subprocess.run(["git", *args], cwd=repo, env=git_env, capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, f"git {args} failed: {proc.stderr}")

            git("init", "-q")
            seed_files = {
                ".github/workflows/ci.yml": "name: ci\n",
                ".github/msys2-ci.json": '{"ci_source":"cache"}\n',
                "CMakeLists.txt": "cmake_minimum_required(VERSION 3.21)\n",
                "CMakePresets.json": "{}\n",
                ".gitmodules": "",
                "cmake/a.cmake": "# a\n",
                "external/a.txt": "a\n",
                "patches/a.txt": "a\n",
                "proto/a.proto": "syntax = \"proto3\";\n",
                "libs/core/a.cpp": "int a = 1;\n",
                "tools/launch/main.cpp": "int main() { return 0; }\n",
                "bridges/a.cpp": "int b = 1;\n",
                "examples/a.cpp": "int e = 1;\n",
                "template/a.txt": "t\n",
                "tests/CMakeLists.txt": "# tests\n",
                "tests/launch/test_a.cpp": "int t = 1;\n",
                "tests/scripts/test_dummy.py": "assert True\n",
            }
            for rel_path, content in seed_files.items():
                p = repo / rel_path
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(content, encoding="utf-8")
            git("add", ".")
            git("commit", "-q", "-m", "chore: seed")
            base_hash = eval_hash(repo)
            self.assertRegex(base_hash, r"^[0-9a-f]{16}$")

            # Editing ci.yml must NOT change cpp_hash.
            (repo / ".github/workflows/ci.yml").write_text("name: ci\n# comment\n", encoding="utf-8")
            git("commit", "-q", "-am", "ci: touch workflow")
            self.assertEqual(eval_hash(repo), base_hash)

            (repo / ".github/msys2-ci.json").write_text('{"ci_source":"lockfile"}\n', encoding="utf-8")
            git("commit", "-q", "-am", "ci: switch Windows toolchain source")
            self.assertEqual(eval_hash(repo), base_hash)

            # Editing tests/scripts/ must NOT change cpp_hash.
            (repo / "tests/scripts/test_dummy.py").write_text("assert 1 == 1\n", encoding="utf-8")
            git("commit", "-q", "-am", "test: touch scripts test")
            self.assertEqual(eval_hash(repo), base_hash)

            # Editing libs/ MUST change cpp_hash.
            (repo / "libs/core/a.cpp").write_text("int a = 2;\n", encoding="utf-8")
            git("commit", "-q", "-am", "fix: touch libs")
            libs_hash = eval_hash(repo)
            self.assertNotEqual(libs_hash, base_hash)

            # Editing tests/launch/ MUST change cpp_hash.
            (repo / "tests/launch/test_a.cpp").write_text("int t = 2;\n", encoding="utf-8")
            git("commit", "-q", "-am", "test: touch launch test")
            launch_hash = eval_hash(repo)
            self.assertNotEqual(launch_hash, libs_hash)

    def test_ccache_channels_and_writer(self):
        config = json.loads((ROOT / ".github/ccache-ci.json").read_bytes())
        self.assertEqual((config["ccache_source"], config["publish_enabled"]), ("ghcr", True))
        text = (ROOT / ".github/workflows/ccache-publish.yml").read_text(encoding="utf-8")
        wf = yaml.safe_load(text)
        events = wf.get("on") or wf[True]
        self.assertEqual(events["workflow_run"], {"workflows": [WORKFLOW["name"]],
                                                 "types": ["completed"], "branches": ["main"]})
        self.assertEqual(wf["concurrency"], {"group": "ccache-publish-main", "cancel-in-progress": False})
        self.assertEqual(wf["permissions"], {"contents": "read"})
        preflight, writer = wf["jobs"]["preflight"], wf["jobs"]["publish"]
        self.assertEqual(preflight["permissions"], {"contents": "read", "actions": "read"})
        self.assertTrue(preflight["if"].startswith(
            "github.repository == 'rahanahu/vehicle-sil' && github.ref == 'refs/heads/main' && "))
        for check in ("event == 'push'", "head_branch == 'main'", "head_repository.full_name == github.repository",
                      "conclusion == 'success'", "run_attempt == 1"):
            self.assertIn(check, preflight["if"])
        self.assertEqual(writer["needs"], ["preflight"])
        self.assertEqual(writer["if"], "needs.preflight.outputs.should_publish == 'true'")
        self.assertEqual(writer["permissions"], {**preflight["permissions"], "packages": "write"})
        lint = []
        verify = wf["jobs"]["verify-restore"]
        self.assertEqual(verify["permissions"], {"contents": "read", "packages": "read"})
        self.assertEqual(verify["strategy"]["matrix"]["os"], ["ubuntu-24.04", "windows-2025"])
        self.assertIn("inputs.action == 'verify-restore'", verify["if"])
        commands = [step["run"] for step in verify["steps"] if "run" in step]
        self.assertEqual(sum("ci_ccache_oci.py verify-restore" in c for c in commands), 4)
        verify_fetch = next(s for s in verify["steps"] if s.get("name") == "Fetch real private snapshots for this OS")
        self.assertNotIn("python3 -S scripts/ci_ccache_oci.py fetch-verification", verify_fetch["run"])
        self.assertIn('if [ "${RUNNER_OS:-}" = "Windows" ]; then py=python; fi', verify_fetch["run"])
        self.assertIn('"$py" -S scripts/ci_ccache_oci.py fetch-verification', verify_fetch["run"])
        verify_unset_idx = verify_fetch["run"].find("unset GH_TOKEN")
        verify_fetch_idx = verify_fetch["run"].find('"$py" -S scripts/ci_ccache_oci.py fetch-verification')
        self.assertGreaterEqual(verify_unset_idx, 0)
        self.assertGreater(verify_fetch_idx, verify_unset_idx)
        self.assertNotIn("zstd", verify_fetch["run"])
        verify_linux = next(s for s in verify["steps"] if s.get("name") == "Check first compile and one edited unit on Linux")
        self.assertIn("ccache zstd", verify_linux["run"])
        verify_msys2 = next(s for s in verify["steps"] if str(s.get("uses", "")).startswith("msys2/setup-msys2@"))
        self.assertIn("steps.msys2-config.outputs.ci_source == 'cache'", verify_msys2["if"])
        self.assertIn("mingw-w64-ucrt-x86_64-zstd", verify_msys2["with"]["install"].split())
        lock_env_steps = [s for s in verify["steps"] if s.get("uses") == MSYS2_ACTION]
        self.assertEqual([s["with"]["profile"] for s in lock_env_steps], ["release", "control"])
        for s in lock_env_steps:
            self.assertIn("steps.msys2-config.outputs.ci_source == 'lockfile'", s["if"])
            self.assertEqual(s["with"]["source"], "lockfile")
            self.assertEqual(s["with"]["cache-restore"], "false")
            self.assertEqual(s["with"]["save-cache"], "false")
        self.assertNotIn("continue-on-error", json.dumps(verify))
        inputs = events["workflow_dispatch"]["inputs"]
        self.assertIn("source_run_id", inputs)
        self.assertEqual(set(inputs["action"]["options"]),
                         {"validate", "inspect-from-run", "bootstrap", "verify-restore", "publish-from-run", "rollback"})
        self.assertEqual(text.count("packages: write"), 1)
        for job in (preflight, writer, verify):
            checkout = job["steps"][0]["with"]
            self.assertEqual(checkout["ref"], "refs/heads/main")
            self.assertEqual(checkout["fetch-depth"], 0)
            self.assertEqual(checkout["filter"], "blob:none")
            self.assertIs(checkout["sparse-checkout-cone-mode"], False)
            self.assertEqual(
                [line.strip() for line in checkout["sparse-checkout"].splitlines() if line.strip()],
                [".github/ccache-ci.json", ".github/msys2-ci.json", ".github/actions/msys2-env", "scripts"],
            )
            self.assertFalse(checkout["persist-credentials"])
            for step in job["steps"]:
                if "uses" in step:
                    if step["uses"].startswith("./"):
                        self.assertEqual(step["uses"], MSYS2_ACTION)
                    else:
                        self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
                lint.append(step)
        changes = JOBS["changes"]["steps"]
        self.assertEqual(JOBS["changes"]["outputs"]["ccache_publish_epoch"],
                         "${{ steps.ccache-config.outputs.ccache_publish_epoch }}")
        self.assertFalse(any(s.get("id") == "ccache-channel" for s in changes))
        for fetch_job in FETCH_JOBS:
            lint.extend(JOBS[fetch_job]["steps"])
        self.assertIn("--ccache-config .github/ccache-ci.json", next(
            s["run"] for s in changes if s.get("id") == "cache-budget"))
        lint.extend(s for s in changes if s.get("id", "").startswith("ccache-"))
        for job, fetch_job in BUILD_TO_FETCH.items():
            steps = JOBS[job]["steps"]
            ids = {s.get("id"): s for s in steps}
            reader = ids["ccache-reader"]
            self.assertEqual(reader["if"], "needs.changes.outputs.ccache_source == 'ghcr'")
            download = ids["ccache-download"]
            self.assertTrue(download["uses"].startswith("actions/download-artifact@"))
            self.assertIn(f"needs.{fetch_job}.outputs.ready", download["if"])
            self.assertEqual(download["with"]["name"], "ccache-fetch-${{ env.CCACHE_PRESET }}")
            self.assertTrue(download["continue-on-error"])
            self.assertIn("steps.ccache-download.outcome == 'success'", reader["env"]["RELAY_OK"])
            self.assertIn(f"needs.{fetch_job}.outputs.rejected", reader["env"]["REJECTED"])
            self.assertIn(f"needs.{fetch_job}.outputs.channel_json", reader["env"]["CHANNEL_JSON"])
            self.assertIn(f"needs.{fetch_job}.outputs.channel_status || 'unavailable'", reader["env"]["CHANNEL_STATUS"])
            self.assertIn("ci_ccache_oci.py restore", reader["run"])
            self.assertIn("ccache_restore_corrupt=true", reader["run"])
            self.assertIn("snapshot_restored=false", reader["run"])
            self.assertIn("rm -rf -- .ccache", reader["run"])
            self.assertEqual(ids["ccache-restore"]["if"], "needs.changes.outputs.ccache_source == 'cache'")
            save = next(s for s in steps if s.get("name") == "Save compiler cache")
            self.assertIn("ccache_source == 'cache'", save["if"])
            for check in ("success()", "github.event_name == 'push'", "github.ref == 'refs/heads/main'",
                          "github.repository == 'rahanahu/vehicle-sil'", "github.run_attempt == '1'",
                          "ctest_filter == ''", "ccache_publish_enabled == 'true'",
                          "ccache_restore_corrupt != 'true'"):
                self.assertIn(check, ids["ccache-decision"]["if"])
            self.assertIn("should_upload == 'true'", ids["ccache-pack"]["if"])
            upload = next(s for s in steps if s.get("name", "").startswith("Upload compiler snapshot"))
            self.assertIn("packed == 'true'", upload["if"])
            for step in (ids["ccache-decision"], ids["ccache-pack"], upload):
                for budget in ("should_save", "max_save_bytes", "ccache_allow_json"):
                    self.assertNotIn(budget, json.dumps(step), job)
            for step in (ids["ccache-decision"], ids["ccache-pack"]):
                self.assertEqual(step["env"]["PUBLISH_EPOCH"], "${{ needs.changes.outputs.ccache_publish_epoch }}")
                self.assertEqual(step["env"]["CHANNEL_JSON"], f"${{{{ needs.{fetch_job}.outputs.channel_json }}}}")
                self.assertEqual(
                    step["env"]["CHANNEL_STATUS"],
                    f"${{{{ steps.ccache-reader.outputs.restore_status || needs.{fetch_job}.outputs.channel_status || 'unavailable' }}}}",
                )
            self.assertEqual(upload["with"]["name"], "ccache-candidate-${{ env.CCACHE_PRESET }}")
            self.assertEqual(upload["with"]["retention-days"], 1)
            self.assertEqual(upload["with"]["compression-level"], 0)
            self.assertNotIn("weekly-seed", ids)
            self.assertNotIn("weekly-seed-clean", ids)
            lint.extend(s for s in steps if s.get("id", "").startswith("ccache-") or
                        "identity for snapshots" in s.get("name", ""))
        for step in lint:
            if "run" in step:
                self.assertNotIn("${{", step["run"])
                if BASH:
                    subprocess.run([BASH, "-n", "-c", step["run"]], check=True)

    @unittest.skipUnless(BASH, "requires Bash")
    def test_failed_snapshot_command_leaves_empty_cache_and_blocks_upload(self):
        reader = next(s for s in JOBS["linux"]["steps"] if s.get("id") == "ccache-reader")
        stub = 'python3() { mkdir -p .ccache/0/a; echo partial > .ccache/0/a/broken; return 1; }\n'
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "outputs"
            subprocess.run([BASH, "-euc", stub + reader["run"]], cwd=tmp, check=True, capture_output=True,
                           env=dict(os.environ, GITHUB_OUTPUT=output.as_posix()))
            self.assertEqual(list((Path(tmp) / ".ccache").iterdir()), [])
            self.assertIn("ccache_restore_corrupt=true", output.read_text().splitlines())
            self.assertIn("snapshot_restored=false", output.read_text().splitlines())

    @unittest.skipUnless(shutil.which("git"), "requires git")
    def test_ccache_publish_treeless_sparse_checkout_preserves_ancestry(self):
        wf = yaml.safe_load((ROOT / ".github/workflows/ccache-publish.yml").read_text(encoding="utf-8"))
        checkout = wf["jobs"]["preflight"]["steps"][0]["with"]
        patterns = [line.strip() for line in checkout["sparse-checkout"].splitlines() if line.strip()]
        self.assertEqual(checkout["fetch-depth"], 0)
        self.assertEqual(checkout["filter"], "blob:none")
        self.assertIs(checkout["sparse-checkout-cone-mode"], False)

        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }

        def run_git(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            proc = subprocess.run(["git", "-C", str(cwd), *args], env=git_env, capture_output=True, text=True)
            if check:
                self.assertEqual(proc.returncode, 0, f"git {args} failed: {proc.stderr}")
            return proc

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            bare = base / "origin.git"
            seed = base / "seed"
            work = base / "work"
            bare.mkdir()
            seed.mkdir()
            work.mkdir()
            run_git(bare, "init", "--bare", "-q", "-b", "main")
            run_git(bare, "config", "uploadpack.allowFilter", "true")

            run_git(seed, "init", "-q", "-b", "main")
            files = {
                ".github/ccache-ci.json": '{"schema":1}\n',
                ".github/msys2-ci.json": '{"schema":1}\n',
                ".github/actions/msys2-env/action.yml": "name: test\n",
                "scripts/ci_ccache_publish.py": "# publish\n",
                "libs/core/heavy.cpp": "int heavy() { return 1; }\n",
            }
            for rel, content in files.items():
                p = seed / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(content, encoding="utf-8")
            run_git(seed, "add", ".")
            run_git(seed, "commit", "-q", "-m", "chore: initial")
            old_main_sha = run_git(seed, "rev-parse", "HEAD").stdout.strip()

            # Create a side branch commit that is NOT an ancestor of main.
            run_git(seed, "checkout", "-q", "-b", "side")
            (seed / "libs/core/heavy.cpp").write_text("int heavy() { return 999; }\n", encoding="utf-8")
            run_git(seed, "commit", "-q", "-am", "feat: side branch")
            side_sha = run_git(seed, "rev-parse", "HEAD").stdout.strip()

            # Advance main by 4 more commits.
            run_git(seed, "checkout", "-q", "main")
            for idx in range(2, 6):
                (seed / "libs/core/heavy.cpp").write_text(f"int heavy() {{ return {idx}; }}\n", encoding="utf-8")
                run_git(seed, "commit", "-q", "-am", f"feat: main step {idx}")
            tip_sha = run_git(seed, "rev-parse", "HEAD").stdout.strip()
            run_git(seed, "remote", "add", "origin", bare.resolve().as_uri())
            run_git(seed, "push", "-q", "origin", "main", "side")

            # Mirror actions/checkout@v7 with fetch-depth: 0, filter: blob:none, non-cone sparse-checkout.
            run_git(work, "init", "-q")
            run_git(work, "remote", "add", "origin", bare.resolve().as_uri())
            run_git(work, "fetch", "--no-tags", "--prune", "--filter=blob:none",
                    "origin", "+refs/heads/*:refs/remotes/origin/*")
            run_git(work, "config", "core.sparseCheckout", "true")
            sparse_file = work / run_git(work, "rev-parse", "--git-path", "info/sparse-checkout").stdout.strip()
            sparse_file.parent.mkdir(parents=True, exist_ok=True)
            sparse_file.write_text("\n".join(patterns) + "\n", encoding="utf-8")
            run_git(work, "checkout", "--force", "-B", "main", "refs/remotes/origin/main")

            # Required workflow scripts/configs exist; C++ tree is skipped.
            for rel in (
                ".github/ccache-ci.json",
                ".github/msys2-ci.json",
                ".github/actions/msys2-env/action.yml",
                "scripts/ci_ccache_publish.py",
            ):
                self.assertTrue((work / rel).is_file(), f"missing sparse file: {rel}")
            self.assertFalse((work / "libs/core/heavy.cpp").exists())

            # All git commands required by scripts/ci_ccache_publish.py work cleanly.
            self.assertEqual(run_git(work, "rev-parse", "HEAD").stdout.strip(), tip_sha)
            self.assertEqual(run_git(work, "rev-parse", "origin/main").stdout.strip(), tip_sha)
            ls_remote = run_git(work, "ls-remote", "origin", "refs/heads/main").stdout.strip()
            self.assertEqual(ls_remote, f"{tip_sha}\trefs/heads/main")
            self.assertEqual(run_git(work, "merge-base", "--is-ancestor", old_main_sha, "origin/main", check=False).returncode, 0)
            self.assertEqual(run_git(work, "merge-base", "--is-ancestor", tip_sha, "origin/main", check=False).returncode, 0)
            self.assertNotEqual(run_git(work, "merge-base", "--is-ancestor", side_sha, "origin/main", check=False).returncode, 0)

    def test_ccache_passed_via_cmake_args_and_control_pr_fetchcontent_alignment(self):
        # None of the 5 C++ CI jobs may export CMAKE_*_COMPILER_LAUNCHER in job env (which forces
        # CMake 3.28+ try_compile scratch probes through ccache and causes recurring misses).
        for job_name in ("linux", "linux-tsan", "linux-oldest-cmake", "windows", "windows-mingw-control"):
            env = JOBS[job_name].get("env") or {}
            self.assertNotIn("CMAKE_C_COMPILER_LAUNCHER", env, job_name)
            self.assertNotIn("CMAKE_CXX_COMPILER_LAUNCHER", env, job_name)

        # Every Linux C++ build step and the Windows verify action must pass ccache via CMake args.
        for job_name in ("linux", "linux-tsan", "linux-oldest-cmake"):
            build_step = next(s for s in JOBS[job_name]["steps"] if s.get("name") == "Configure, build and test")
            self.assertIn("-DCMAKE_C_COMPILER_LAUNCHER=ccache", build_step["run"], job_name)
            self.assertIn("-DCMAKE_CXX_COMPILER_LAUNCHER=ccache", build_step["run"], job_name)
        fc_step = next(s for s in JOBS["linux"]["steps"] if s.get("name") == "The template built with FetchContent")
        self.assertIn("-DCMAKE_C_COMPILER_LAUNCHER=ccache", fc_step["run"])
        self.assertIn("-DCMAKE_CXX_COMPILER_LAUNCHER=ccache", fc_step["run"])
        for step_name in ("Configure, build and test", "Configure and build launcher (shared gRPC)"):
            win_step = next(s for s in VERIFY_STEPS if s.get("name") == step_name)
            self.assertIn("-DCMAKE_C_COMPILER_LAUNCHER=ccache", win_step["run"], step_name)
            self.assertIn("-DCMAKE_CXX_COMPILER_LAUNCHER=ccache", win_step["run"], step_name)

        # In `linux`, ccache-reader must precede apt-grpc so warm same-repo PRs reuse FetchContent gRPC
        # matching main's GHCR snapshot while cold/fork PRs fall back to apt gRPC.
        linux_steps = JOBS["linux"]["steps"]
        idx_reader = next(i for i, s in enumerate(linux_steps) if s.get("id") == "ccache-reader")
        idx_grpc_src = next(i for i, s in enumerate(linux_steps) if s.get("id") == "grpc-src")
        idx_apt_grpc = next(i for i, s in enumerate(linux_steps) if s.get("id") == "apt-grpc")
        self.assertLess(idx_reader, idx_apt_grpc)
        self.assertLess(idx_grpc_src, idx_apt_grpc)
        self.assertEqual(
            linux_steps[idx_grpc_src]["if"],
            "matrix.preset == 'linux-gcc-control' && (github.event_name != 'pull_request' || steps.ccache-reader.outputs.snapshot_restored == 'true')",
        )
        apt_install = next(s for s in linux_steps if s.get("name") == "gRPC of the distribution (pull requests)")
        self.assertIn("steps.ccache-reader.outputs.snapshot_restored != 'true'", apt_install["if"])
        self.assertIn("steps.grpc-src.outputs.cache-hit != 'true'", apt_install["if"])
        grpc_save = next(s for s in linux_steps if (s.get("with") or {}).get("path") == "~/.cache/grpc-src" and "save" in s.get("uses", ""))
        self.assertIn("github.event_name != 'pull_request'", grpc_save["if"])
        linux_build = next(s for s in linux_steps if s.get("name") == "Configure, build and test")
        self.assertEqual(linux_build["env"]["SNAPSHOT_RESTORED"], "${{ steps.ccache-reader.outputs.snapshot_restored }}")
        self.assertIn("-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=ON", linux_build["run"])

    @unittest.skipUnless(BASH, "requires Bash")
    def test_linux_gcc_control_uses_lld_without_affecting_other_gcc_presets(self):
        linux_steps = JOBS["linux"]["steps"]
        install_step = next(s for s in linux_steps if s.get("name") == "Install Ninja, ccache, lld, ethtool and libpcap")
        self.assertNotIn("if", install_step)
        self.assertIn("lld", install_step["run"])

        build_step = next(s for s in linux_steps if s.get("name") == "Configure, build and test")
        stubs = 'python3() { printf "%s\\0" "$@" > "$PY_LOG"; }\n'
        with tempfile.TemporaryDirectory() as tmp:
            py_log = Path(tmp) / "verify.log"

            def run_preset_case(preset: str) -> list[str]:
                py_log.unlink(missing_ok=True)
                env = {
                    **os.environ,
                    "PY_LOG": py_log.as_posix(),
                    "PRESET": preset,
                    "GRPC_SRC_HIT": "false",
                    "SNAPSHOT_RESTORED": "false",
                    "CTEST_FILTER": "",
                    "GITHUB_EVENT_NAME": "push",
                    "GITHUB_WORKSPACE": tmp,
                }
                proc = subprocess.run(
                    [BASH, "-euo", "pipefail", "-c", stubs + build_step["run"]],
                    cwd=ROOT,
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, f"{preset}: {proc.stderr}")
                argv = [a for a in py_log.read_bytes().decode("utf-8").split("\0") if a]
                self.assertGreaterEqual(len(argv), 2)
                self.assertEqual(argv[0], "scripts/verify.py")
                return argv[1:]

            ctrl = run_preset_case("linux-gcc-control")
            self.assertIn("--cmake-arg=-DCMAKE_C_FLAGS_DEBUG=-g1", ctrl)
            self.assertIn("--cmake-arg=-DCMAKE_CXX_FLAGS_DEBUG=-g1", ctrl)
            self.assertIn("--cmake-arg=-DCMAKE_EXE_LINKER_FLAGS=-fuse-ld=lld", ctrl)
            self.assertIn("--cmake-arg=-DCMAKE_SHARED_LINKER_FLAGS=-fuse-ld=lld -Wl,--undefined-version", ctrl)

            asan = run_preset_case("linux-clang-asan")
            self.assertIn("--cmake-arg=-DCMAKE_EXE_LINKER_FLAGS=-fuse-ld=lld", asan)
            self.assertIn("--cmake-arg=-DCMAKE_SHARED_LINKER_FLAGS=-fuse-ld=lld -Wl,--undefined-version", asan)

            for other in ("linux-gcc-debug", "linux-gcc-release", "linux-gcc-static"):
                args = run_preset_case(other)
                self.assertFalse(
                    any("-fuse-ld=lld" in a for a in args),
                    f"{other} should keep GNU ld coverage, got {args}",
                )

    @unittest.skipUnless(BASH, "requires Bash")
    def test_windows_verify_configure_only_omits_cmake_arg_with_no_build(self):
        # Regression test: windows-verify configure-only (--no-build) must not pass --cmake-arg to verify.py.
        # Uses bash function stubs and POSIX paths via env vars so it works identically on Linux and MSYS2 Windows.
        import io
        import unittest.mock as mock
        sys.path.insert(0, str(ROOT / "scripts"))
        try:
            import verify as verify_mod
        finally:
            if sys.path and sys.path[0] == str(ROOT / "scripts"):
                sys.path.pop(0)

        step = next(s for s in VERIFY_STEPS if s.get("name") == "Configure, build and test")
        stubs = (
            'cmake() { printf "%s\\n" "$*" >> "$CMAKE_LOG"; }\n'
            'python() { printf "%s\\0" "$@" > "$PY_LOG"; }\n'
        )
        with tempfile.TemporaryDirectory() as tmp:
            cmake_log = Path(tmp) / "cmake.log"
            py_log = Path(tmp) / "verify.log"
            base_env = dict(os.environ, CMAKE_LOG=cmake_log.as_posix(), PY_LOG=py_log.as_posix())

            def run_case(ctest_filter: str, presets: str) -> tuple[str, list[str]]:
                cmake_log.unlink(missing_ok=True)
                py_log.unlink(missing_ok=True)
                env = dict(base_env, CTEST_FILTER=ctest_filter, PRESETS=presets)
                proc = subprocess.run([BASH, "-euo", "pipefail", "-c", stubs + step["run"]], cwd=ROOT, env=env,
                                      capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                cmake_out = cmake_log.read_text(encoding="utf-8") if cmake_log.exists() else ""
                argv = [a for a in py_log.read_bytes().decode("utf-8").split("\0") if a]
                self.assertGreaterEqual(len(argv), 2)
                self.assertEqual(argv[0], "scripts/verify.py")
                return cmake_out, argv[1:]

            # 1. Configure-only scripts PR: invokes cmake directly, passes --no-build and no --cmake-arg.
            cmake_out, args_cfg = run_case(r"^(scripts\.|template\.get_tools$)", "[]")
            self.assertIn("--preset windows-mingw-release", cmake_out)
            self.assertIn("--no-build", args_cfg)
            self.assertIn("--tests", args_cfg)
            self.assertFalse(any(a.startswith("--cmake-arg") for a in args_cfg), args_cfg)

            # 2. Filtered build PR: passes both compiler launchers and --tests, no --no-build.
            cmake_out_flt, args_flt = run_case(r"^(scripts\.|template\.get_tools$)|^launch_run\.trace_files$", '["linux-gcc-debug"]')
            self.assertEqual(cmake_out_flt, "")
            self.assertNotIn("--no-build", args_flt)
            self.assertIn("--cmake-arg=-DCMAKE_C_COMPILER_LAUNCHER=ccache", args_flt)
            self.assertIn("--cmake-arg=-DCMAKE_CXX_COMPILER_LAUNCHER=ccache", args_flt)
            self.assertIn("--tests", args_flt)

            # 3. Full build: passes both compiler launchers and batch unit tests, no --no-build.
            cmake_out_full, args_full = run_case("", '["linux-gcc-debug"]')
            self.assertEqual(cmake_out_full, "")
            self.assertNotIn("--no-build", args_full)
            self.assertIn("--cmake-arg=-DCMAKE_C_COMPILER_LAUNCHER=ccache", args_full)
            self.assertIn("--cmake-arg=-DCMAKE_CXX_COMPILER_LAUNCHER=ccache", args_full)
            self.assertIn("--cmake-arg=-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON", args_full)

            # Exercise real scripts/verify.py CLI argument validation on all three captured argvs (without running builds).
            dummy_res = verify_mod.Result(name="windows-mingw-release", kind="preset", ok=True, total=1)
            for label, captured in (("configure-only", args_cfg), ("filtered", args_flt), ("full", args_full)):
                with self.subTest(path=label), \
                        mock.patch.object(sys, "argv", ["scripts/verify.py", *captured]), \
                        mock.patch.object(verify_mod, "host_system", return_value="Windows"), \
                        mock.patch.object(verify_mod, "run_preset", return_value=dummy_res), \
                        mock.patch("sys.stdout", new_callable=io.StringIO):
                    self.assertEqual(verify_mod.main(), 0)
            # Negative control: combining --no-build and --cmake-arg must still exit 2.
            with mock.patch.object(sys, "argv", ["scripts/verify.py", *args_cfg, "--cmake-arg=-DFOO=1"]), \
                    mock.patch.object(verify_mod, "host_system", return_value="Windows"), \
                    mock.patch.object(verify_mod, "run_preset", return_value=dummy_res), \
                    mock.patch("sys.stderr", new_callable=io.StringIO):
                with self.assertRaises(SystemExit) as cm:
                    verify_mod.main()
                self.assertEqual(cm.exception.code, 2)

    def test_optional_fetch_never_skips_a_required_build(self):
        self.assertNotIn("ccache-fetch", JOBS)
        for fetch_job in FETCH_JOBS:
            self.assertIn(fetch_job, JOBS[GATE]["needs"])
        for name, condition in {
            "linux": "presets != '[]'",
            "linux-tsan": "tsan == 'true'",
            "linux-oldest-cmake": "docs_only != 'true' && needs.changes.outputs.full == 'true'",
            "windows": "windows == 'true'",
            "windows-mingw-control": "windows_control == 'true'",
        }.items():
            job = JOBS[name]
            fetch_job = BUILD_TO_FETCH[name]
            self.assertEqual(job["needs"], ["changes", fetch_job])
            self.assertEqual(job["if"], BUILD_IF + "needs.changes.outputs." + condition)
            self.assertIsNone(job.get("permissions"), f"{name} must not grant extra permissions")
            self.assertNotIn("github.token", json.dumps(job))
            self.assertNotIn("oras login", json.dumps(job))
            for other_fetch in FETCH_JOBS:
                if other_fetch != fetch_job:
                    self.assertNotIn(f"needs.{other_fetch}.", json.dumps(job), name)
        self.assertNotIn("python -S ", CI_TEXT)

    def test_private_fetch_permissions_and_scope(self):
        base_if = (
            "github.repository == 'rahanahu/vehicle-sil' && "
            "((github.event_name == 'push' && github.ref == 'refs/heads/main' && "
            "(needs.changes.outputs.ccache_publish_enabled == 'true' || needs.changes.outputs.ccache_source == 'ghcr')) || "
            "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && "
            "needs.changes.outputs.ccache_source == 'ghcr')) && "
            "needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.ctest_filter != '^schema\\.' && "
        )
        expected_group_if = {
            "ccache-fetch-linux": "needs.changes.outputs.presets != '[]'",
            "ccache-fetch-linux-side": "(needs.changes.outputs.tsan == 'true' || needs.changes.outputs.full == 'true')",
            "ccache-fetch-windows": (
                "(needs.changes.outputs.windows_control == 'true' || "
                "(needs.changes.outputs.windows == 'true' && "
                "(needs.changes.outputs.presets != '[]' || needs.changes.outputs.ctest_filter == '')))"
            ),
        }
        all_names = set()
        for fetch_job, expected_presets in FETCH_JOBS.items():
            fetch = JOBS[fetch_job]
            self.assertEqual(fetch["needs"], "changes", fetch_job)
            self.assertTrue(fetch["continue-on-error"], fetch_job)
            self.assertEqual(fetch["runs-on"], "ubuntu-24.04", fetch_job)
            self.assertEqual(fetch["permissions"], {"contents": "read", "packages": "read", "actions": "read"}, fetch_job)
            checkout = fetch["steps"][0]["with"]
            self.assertEqual(checkout["ref"], "refs/heads/main", fetch_job)
            self.assertIs(checkout["persist-credentials"], False, fetch_job)
            self.assertIs(checkout["sparse-checkout-cone-mode"], False, fetch_job)
            self.assertEqual(
                [line.strip() for line in checkout["sparse-checkout"].splitlines() if line.strip()],
                [".github/ccache-ci.json", ".github/msys2-ci.json", "scripts"],
                fetch_job,
            )
            fetch_step = next(s for s in fetch["steps"] if s.get("id") == "fetch")
            self.assertEqual(set(json.loads(fetch_step["env"]["FETCH_PRESETS"])), expected_presets, fetch_job)
            unset_idx = fetch_step["run"].find("unset GH_TOKEN")
            fetch_idx = fetch_step["run"].find("ci_ccache_oci.py fetch")
            self.assertGreaterEqual(unset_idx, 0, fetch_job)
            self.assertGreater(fetch_idx, unset_idx, fetch_job)
            fetch_newer = next(s for s in fetch["steps"] if s.get("id") == "fetch-newer")
            self.assertEqual(set(json.loads(fetch_newer["env"]["FETCH_PRESETS"])), expected_presets, fetch_job)
            self.assertEqual(
                fetch_newer["env"]["CHANNEL_RUN_NUMBER"],
                "${{ steps.fetch.outputs.channel_run_number }}",
                fetch_job,
            )
            self.assertEqual(
                fetch_newer["env"]["MSYS2_SOURCE"],
                "${{ needs.changes.outputs.msys2_source }}",
                fetch_job,
            )
            self.assertEqual(
                fetch_newer["env"]["ADOPTED_ID"],
                "${{ needs.changes.outputs.msys2_env_id }}",
                fetch_job,
            )
            self.assertIn("ci_ccache_publish.py fetch-newer", fetch_newer["run"], fetch_job)
            cleanup_idx = next(i for i, s in enumerate(fetch["steps"]) if s.get("name") == "Remove private registry credentials")
            newer_idx = next(i for i, s in enumerate(fetch["steps"]) if s.get("id") == "fetch-newer")
            self.assertGreater(newer_idx, cleanup_idx, fetch_job)
            self.assertEqual(" ".join(fetch["if"].split()), base_if + expected_group_if[fetch_job], fetch_job)
            group_names = set()
            for step in fetch["steps"]:
                if "uses" in step:
                    self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
                if step.get("uses", "").startswith("actions/upload-artifact@"):
                    preset = step["with"]["name"].removeprefix("ccache-fetch-")
                    group_names.add(preset)
                    self.assertEqual(step["with"]["path"], "${{ runner.temp }}/ccache-relay/" + preset + "/ccache.tar.zst")
                    self.assertEqual(step["with"]["retention-days"], 1)
                    self.assertEqual(step["with"]["compression-level"], 0)
                    self.assertIn("outputs.ready", step["if"])
                    self.assertIn("'" + preset + "'", step["if"])
            self.assertEqual(group_names, expected_presets, fetch_job)
            self.assertTrue(all_names.isdisjoint(group_names), f"overlapping relay preset in {fetch_job}")
            all_names |= group_names
        self.assertEqual(all_names, {"linux-gcc-debug", "linux-gcc-control", "linux-gcc-static", "linux-gcc-release",
                                     "linux-clang-asan", "linux-clang-tsan", "linux-oldest-cmake",
                                     "windows-mingw-release", "windows-mingw-control"})
        jobs = yaml.safe_load((ROOT / ".github/workflows/ccache-publish.yml").read_text())["jobs"]
        for job in (*(JOBS[name] for name in FETCH_JOBS), jobs["publish"], jobs["verify-restore"]):
            auth = next(s for s in job["steps"] if "oras login" in s.get("run", ""))
            self.assertEqual(auth["env"]["ORAS_CONFIG"], "${{ runner.temp }}/ccache-oras.json")
            for token in ("--password-stdin", '--registry-config "$ORAS_CONFIG"', 'chmod 600', 'trap '):
                self.assertIn(token, auth["run"])
            self.assertTrue(any(s.get("if") == "always()" and 'rm -f -- "$ORAS_CONFIG"' in s.get("run", "")
                                for s in job["steps"]))

    def test_ci_cache_policy_gates_and_least_privilege_permissions(self):
        # Top-level ci.yml permissions stay read-only (`contents: read` only); no actions:write or packages:write anywhere.
        self.assertEqual(WORKFLOW.get("permissions"), {"contents": "read"})
        self.assertEqual(WORKFLOW["concurrency"]["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}")
        for job_name, job in JOBS.items():
            perms = job.get("permissions")
            if job_name == "changes":
                self.assertEqual(perms, {"contents": "read", "actions": "read"})
            elif job_name in FETCH_JOBS:
                self.assertEqual(perms, {"contents": "read", "packages": "read", "actions": "read"})
            else:
                self.assertIsNone(perms, f"job {job_name} must inherit contents:read only (no actions/packages perms)")
        self.assertNotRegex(CI_TEXT, r"\bactions:\s*write\b")
        self.assertNotRegex(CI_TEXT, r"\bpackages:\s*write\b")

        # `changes` exposes cache budget outputs via scripts/ci_cache_policy.py plan-budget.
        for out_key, expr in (
            ("ccache_allow_json", "${{ steps.cache-budget.outputs.allow_json }}"),
            ("ccache_ages_json", "${{ steps.cache-budget.outputs.cache_ages_json }}"),
            ("msys2_allow_json", "${{ steps.cache-budget.outputs.msys2_allow_json }}"),
            ("msys2_allow_release", "${{ steps.cache-budget.outputs.msys2_allow_release }}"),
            ("msys2_allow_control", "${{ steps.cache-budget.outputs.msys2_allow_control }}"),
            ("msys2_max_release", "${{ steps.cache-budget.outputs.msys2_max_release }}"),
            ("msys2_max_control", "${{ steps.cache-budget.outputs.msys2_max_control }}"),
        ):
            self.assertEqual(JOBS["changes"]["outputs"][out_key], expr)

        budget_step = next(s for s in JOBS["changes"]["steps"] if s.get("id") == "cache-budget")
        self.assertIn("scripts/ci_cache_policy.py plan-budget", budget_step["run"])
        self.assertIn("--cpp-hash", budget_step["run"])
        self.assertIn("--run-number", budget_step["run"])
        self.assertIn("--msys2-pkg-hashes", budget_step["run"])
        self.assertEqual(budget_step["env"]["MSYS2_PKG_HASHES"],
                         "release=${{ steps.msys2-config.outputs.release_pkg_hash }},"
                         "control=${{ steps.msys2-config.outputs.control_pkg_hash }}")
        self.assertIn('--msys2-env-id "$MSYS2_ENV_ID"', budget_step["run"])
        self.assertEqual(budget_step["env"]["MSYS2_ENV_ID"], "${{ steps.msys2-lock.outputs.env_id }}")
        self.assertIn('--msys2-lock-hashes "$MSYS2_LOCK_HASHES"', budget_step["run"])
        self.assertEqual(
            budget_step["env"]["MSYS2_LOCK_HASHES"],
            "release=${{ steps.msys2-lock.outputs.release_lock_hash }},"
            "control=${{ steps.msys2-lock.outputs.control_lock_hash }}",
        )

        # All 6 cache-policy shell steps (changes:cache-budget + 5 ccache-policy steps) must pass
        # dynamic expressions through env: (never inline `${{ ... }}` in run:) so valid Git refs
        # containing quotes such as `refs/heads/rc"2` never break Bash syntax.
        policy_steps_to_lint: list[tuple[str, dict]] = [("changes:cache-budget", budget_step)]

        # All 5 ccache job blocks (9 lineages total): record build start epoch, measure/prune on unfiltered
        # success(), and gate actions/cache/save on success() + main + non-exact-hit + ccache-policy should_save.
        ccache_jobs = ("linux", "linux-tsan", "linux-oldest-cmake", "windows", "windows-mingw-control")
        for job_name in ccache_jobs:
            steps = JOBS[job_name]["steps"]
            zero_step = next(s for s in steps if s.get("name") == "Zero compiler cache statistics")
            self.assertIn("CCACHE_BUILD_START_EPOCH=", zero_step["run"], job_name)

            stats_step = next(s for s in steps if s.get("name") == "Compiler cache statistics")
            self.assertIn("!cancelled()", str(stats_step.get("if", "")), job_name)
            self.assertIn("ccache -s", stats_step["run"], job_name)

            policy_step = next(s for s in steps if s.get("id") == "ccache-policy")
            policy_if = str(policy_step.get("if", ""))
            self.assertIn("success()", policy_if, job_name)
            self.assertNotIn("!cancelled()", policy_if, job_name)
            self.assertIn("needs.changes.outputs.ctest_filter == ''", policy_if, job_name)
            self.assertIn("scripts/ci_cache_policy.py prune-and-decide", policy_step["run"], job_name)
            if job_name.startswith("windows"):
                self.assertIn("cygpath -m", policy_step["run"], job_name)
            policy_steps_to_lint.append((f"{job_name}:ccache-policy", policy_step))

            save_steps = [
                s
                for s in steps
                if str(s.get("uses", "")).startswith("actions/cache/save@")
                and str((s.get("with") or {}).get("path", "")) == ".ccache"
            ]
            self.assertEqual(len(save_steps), 1, f"{job_name}: expected 1 ccache save step")
            save_if = str(save_steps[0].get("if", ""))
            self.assertIn("success()", save_if, job_name)
            self.assertNotIn("!cancelled()", save_if, job_name)
            self.assertIn("github.ref == 'refs/heads/main'", save_if, job_name)
            self.assertIn("steps.ccache-restore.outputs.cache-hit != 'true'", save_if, job_name)
            self.assertIn("steps.ccache-policy.outputs.should_save == 'true'", save_if, job_name)

        self.assertEqual(len(policy_steps_to_lint), 6)
        for label, step_obj in policy_steps_to_lint:
            run_text = str(step_obj["run"])
            self.assertNotIn("${{", run_text, f"{label}: must pass dynamic expressions via env:, not inline in run:")
            self.assertEqual(step_obj["env"].get("POLICY_REF"), "${{ github.ref }}", label)
            if BASH is not None:
                substituted = run_text.replace("${{ github.ref }}", 'refs/heads/rc"2')
                proc = subprocess.run([BASH, "-n", "-c", substituted], capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, f"{label}: bash -n failed: {proc.stderr}")

        # MSYS2 clean, actual size check, and save steps in both Windows jobs are restricted to refs/heads/main
        # AND the unified 10 GB budget + per-profile actual compressed size gate.
        for job_name, profile in (("windows", "release"), ("windows-mingw-control", "control")):
            setup = next(s for s in JOBS[job_name]["steps"] if s.get("uses") == MSYS2_ACTION)
            self.assertEqual(setup["with"]["save-cache"], "${{ needs.changes.outputs.msys2_allow_" + profile + " }}")
            self.assertEqual(setup["with"]["max-cache-bytes"], "${{ needs.changes.outputs.msys2_max_" + profile + " }}")
            steps = MSYS2_STEPS
            clean_msys = next(s for s in steps if s.get("name") == "Clean MSYS2 package cache before saving")
            size_msys = next(s for s in steps if s.get("id") == "msys2-size-check")
            save_msys = next(s for s in steps if s.get("name") == "Save MSYS2 environment")
            self.assertLess(steps.index(clean_msys), steps.index(size_msys), job_name)
            self.assertLess(steps.index(size_msys), steps.index(save_msys), job_name)
            self.assertIn("scripts/ci_cache_policy.py check-dir-budget", size_msys["run"], job_name)
            self.assertNotIn("${{", size_msys["run"], job_name)
            self.assertEqual(size_msys["env"].get("MSYS2_MAX_BYTES"), "${{ inputs.max-cache-bytes }}", job_name)
            if BASH is not None:
                proc = subprocess.run([BASH, "-n", "-c", size_msys["run"]], capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, f"{job_name}:msys2-size-check bash -n failed: {proc.stderr}")
            for label, step_obj in (("clean", clean_msys), ("size", size_msys), ("save", save_msys)):
                cond = str(step_obj.get("if", ""))
                self.assertIn("github.ref == 'refs/heads/main'", cond, f"{job_name}:{label}")
                self.assertIn("steps.restore.outputs.cache-hit != 'true'", cond, f"{job_name}:{label}")
                self.assertIn("inputs.save-cache == 'true'", cond, f"{job_name}:{label}")
                self.assertIn("inputs.source == 'cache'", cond, f"{job_name}:{label}")
            self.assertIn("steps.msys2-size-check.outputs.should_save == 'true'", str(save_msys.get("if", "")), job_name)

    def test_windows_composite_steps_and_weekly_shell_inputs(self):
        for workflow in (JOBS, MSYS2_WEEKLY["jobs"]):
            for job in workflow.values():
                for step in job["steps"]:
                    self.assertNotIn("${{", step.get("run", ""), step.get("name"))
        for step in MSYS2_STEPS + VERIFY_STEPS:
            self.assertNotIn("${{", step.get("run", ""), step.get("name"))
        for step in VERIFY_STEPS:
            self.assertNotIn("--no-werror", step.get("run", ""))
        for name in ("windows", "windows-mingw-control"):
            install = next(s for s in JOBS[name]["steps"] if s.get("uses") == MSYS2_ACTION)
            self.assertNotIn("registry-token", install["with"])

    @unittest.skipUnless(BASH, "requires Bash")
    def test_weekly_disabled_dispatch_schedule_and_main_checks(self):
        jobs = MSYS2_WEEKLY["jobs"]
        steps = jobs["plan"]["steps"]
        mode = next(s for s in steps if s.get("id") == "mode")
        head = next(s for s in steps if "git ls-remote" in s.get("run", ""))
        self.assertEqual(head["if"], "steps.mode.outputs.action != 'validate' && steps.mode.outputs.action != 'skip'")
        for action, event, publish, schedule, ref, expected in (
            ("validate", "workflow_dispatch", "false", "false", "topic", "validate"),
            ("update", "schedule", "false", "true", "main", "skip"),
            ("update", "schedule", "true", "false", "main", "skip"),
            ("update", "schedule", "true", "true", "main", "update"),
            ("update", "workflow_dispatch", "true", "false", "topic", None),
            *((a, "workflow_dispatch", "false", "false", "main", None) for a in ("bootstrap", "update", "rollback")),
            *((a, "workflow_dispatch", "true", "false", "main", a) for a in ("bootstrap", "update", "rollback")),
        ):
            with self.subTest(action=action, event=event, publish=publish, schedule=schedule, ref=ref):
                env = dict(os.environ, MODE=action, TARGET="lock-1-aaaaaaaaaaaa", PUBLISH=publish, SCHEDULE=schedule,
                           GITHUB_EVENT_NAME=event, GITHUB_REF="refs/heads/" + ref, GITHUB_OUTPUT="/dev/stdout",
                           GITHUB_REPOSITORY="rahanahu/vehicle-sil")
                result = subprocess.run([BASH, "-c", mode["run"]], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected is not None, result.stderr)
                if expected:
                    self.assertEqual(result.stdout.strip(), f"action={expected}")
                elif publish == "false":
                    self.assertIn("publish_enabled=true", result.stdout)

    def test_windows_jobs_share_one_lock_commit_and_preserve_release_and_control_proofs(self):
        self.assertIs(MSYS2_CONFIG["publish_enabled"], True)
        self.assertIs(MSYS2_CONFIG["schedule_enabled"], True)
        self.assertEqual(MSYS2_CONFIG["ci_source"], "lockfile")
        self.assertEqual(MSYS2_CONFIG["lock_branch"], "ci-data/msys2-lock")
        self.assertNotIn("vehicle-sil-msys2-ci", CI_TEXT)
        changes = JOBS["changes"]
        outputs = changes["outputs"]
        steps = {s.get("id"): s for s in changes["steps"]}
        self.assertEqual(steps["msys2-config"]["run"], "python3 -S scripts/ci_msys2.py read-config")
        self.assertEqual(outputs["msys2_source"], "${{ steps.msys2-config.outputs.ci_source }}")
        self.assertEqual(outputs["msys2_lock_branch"], "${{ steps.msys2-config.outputs.lock_branch }}")
        lock_step = steps["msys2-lock"]
        self.assertEqual(lock_step["if"], "steps.msys2-config.outputs.ci_source == 'lockfile' && "
                         "(steps.look.outputs.windows == 'true' || steps.look.outputs.windows_control == 'true')")
        self.assertIn("https://github.com/rahanahu/vehicle-sil.git", lock_step["run"])
        self.assertIn("refs/heads/$LOCK_BRANCH", lock_step["run"])
        self.assertIn("read-lock", lock_step["run"])
        self.assertNotIn("continue-on-error", lock_step)
        self.assertNotIn("msys2/setup-msys2", CI_TEXT)
        self.assertEqual(outputs["msys2_lock_sha"], "${{ steps.msys2-lock.outputs.lock_sha }}")
        self.assertEqual(outputs["msys2_env_id"], "${{ steps.msys2-lock.outputs.env_id }}")
        self.assertEqual(outputs["msys2_recipe"], "${{ steps.msys2-lock.outputs.recipe_version }}")
        self.assertEqual(outputs["msys2_release_lock_hash"], "${{ steps.msys2-lock.outputs.release_lock_hash }}")
        self.assertEqual(outputs["msys2_control_lock_hash"], "${{ steps.msys2-lock.outputs.control_lock_hash }}")
        for job, profile in (("windows", "release"), ("windows-mingw-control", "control")):
            steps = JOBS[job]["steps"]
            fetch_lock = next(s for s in steps if s.get("name") == "Fetch pinned MSYS2 lockfile")
            install = next(s for s in steps if s.get("uses") == MSYS2_ACTION)
            build = next(s for s in steps if s.get("uses") == VERIFY_ACTION)
            self.assertEqual(fetch_lock["if"], "needs.changes.outputs.msys2_source == 'lockfile'")
            self.assertEqual(fetch_lock["env"]["LOCK_SHA"], "${{ needs.changes.outputs.msys2_lock_sha }}")
            self.assertIn("https://github.com/rahanahu/vehicle-sil.git", fetch_lock["run"])
            self.assertEqual(install["id"], "msys2")
            self.assertLess(steps.index(fetch_lock), steps.index(install))
            self.assertLess(steps.index(install), steps.index(build))
            self.assertEqual(build["with"]["profile"], profile)
            self.assertEqual(install["with"]["profile"], profile)
            self.assertEqual(install["with"]["source"], "${{ needs.changes.outputs.msys2_source }}")
            self.assertEqual(install["with"]["packages"], "${{ needs.changes.outputs." + profile + "_packages }}")
            self.assertEqual(install["with"]["lockfile-path"], r"${{ runner.temp }}\msys2-lock\lock.json")
            self.assertNotIn("oci-ref", install["with"])
            if profile == "release":
                self.assertEqual(build["with"]["ctest-filter"], "${{ needs.changes.outputs.ctest_filter }}")
                self.assertEqual(build["with"]["presets"], "${{ needs.changes.outputs.presets }}")
        proof = next(s for s in VERIFY_STEPS if s["name"].startswith("Standalone MinGW"))
        self.assertEqual(proof["if"], "inputs.profile == 'release' && inputs.ctest-filter == ''")
        self.assertIn("mingw_runtime_dlls_standalone", proof["run"])
        for s in MSYS2_STEPS:
            if s.get("uses", "").startswith("msys2/setup-msys2@"):
                self.assertTrue(s["if"].startswith("inputs.source == 'cache'"))
        restore = next(s for s in MSYS2_STEPS if s.get("id") == "restore")
        self.assertEqual(restore["with"]["key"], "msys64-ucrt64-v1-${{ inputs.runner-image-version }}-"
                         "${{ steps.config.outputs[format('{0}_pkg_hash', inputs.profile)] }}")
        lock_restore = next(s for s in MSYS2_STEPS if s.get("id") == "lock-restore")
        self.assertEqual(
            lock_restore["with"]["key"],
            "msys64-ucrt64-lock-v1-${{ inputs.profile }}-${{ steps.lock-meta.outputs[format('{0}_lock_hash', inputs.profile)] }}",
        )

    @unittest.skipIf(BASH is None or not shutil.which("sha256sum"), "requires Bash and sha256sum")
    def test_compiler_keys_reuse_legacy_cache_or_only_the_adopted_pair(self):
        cpp = "c" * 16
        compiler = hashlib.sha256(b"compiler version\n").hexdigest()[:12]
        for job, profile in (("windows", "release"), ("windows-mingw-control", "control")):
            preset = "windows-mingw-" + profile
            self.assertEqual(JOBS[job]["env"]["WINDOWS_PRESET"], preset)
            steps = JOBS[job]["steps"]
            key = next(s for s in steps if s.get("id") == "ccache-key")
            self.assertEqual(key["env"], {"SOURCE": "${{ needs.changes.outputs.msys2_source }}",
                                          "ENV_ID": "${{ steps.msys2.outputs.env-id }}",
                                          "CPP_HASH": "${{ needs.changes.outputs.cpp_hash }}"})
            restore = next(s for s in steps if s.get("id") == "ccache-restore")
            save = next(s for s in steps if s.get("name") == "Save compiler cache")
            self.assertEqual(restore["with"]["key"], "${{ steps.ccache-key.outputs.key }}")
            self.assertEqual(restore["with"]["restore-keys"], "${{ steps.ccache-key.outputs.prefix }}")
            self.assertEqual(save["with"]["key"], restore["with"]["key"])
            packages = " ".join(MSYS2_CONFIG["profiles"][profile]["packages"])
            legacy = hashlib.sha256(packages.encode()).hexdigest()[:12]
            for source, env_id in (("cache", legacy), ("lockfile", "a" * 16), ("lockfile", "b" * 16), ("lockfile", "")):
                with self.subTest(source=source, env_id=env_id), tempfile.TemporaryDirectory() as tmp:
                    output = Path(tmp) / "key.txt"
                    env = dict(os.environ, CPP_HASH=cpp, SOURCE=source, ENV_ID=env_id,
                               WINDOWS_PRESET=preset, GITHUB_OUTPUT=output.as_posix())
                    proc = subprocess.run([BASH, "-c", 'g++() { echo "compiler version"; }\n' + key["run"]],
                                          env=env, capture_output=True, text=True)
                    if not env_id:
                        self.assertNotEqual(proc.returncode, 0)
                        self.assertFalse(output.exists())
                        continue
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    fields = dict(line.split("=", 1) for line in output.read_text().splitlines())
                    prefix = f"ccache-msys2-v2-{preset}-{env_id}-{compiler}-"
                    expected = dict(prefix=prefix, key=prefix + cpp)
                    if source == "cache":
                        expected = dict(prefix=f"ccache-{preset}-", key=f"ccache-{preset}-{legacy}-{compiler}-{cpp}")
                    self.assertEqual(fields, dict(expected, compiler=compiler))
        for job, preset in (("linux", "${{ matrix.preset }}"), ("linux-tsan", "linux-clang-tsan"),
                            ("linux-oldest-cmake", "linux-oldest-cmake")):
            keys = [s["with"]["key"] for s in JOBS[job]["steps"] if s.get("with", {}).get("path") == ".ccache"]
            self.assertEqual(keys, ["ccache-" + preset + "-${{ steps.compiler-ver.outputs.hash }}-${{ needs.changes.outputs.cpp_hash }}"] * 2)

    def test_non_gui_scripts_allowlist_has_no_gui_script_imports(self):
        look = next(s for s in JOBS["changes"]["steps"] if s.get("id") == "look")["run"]
        m = re.search(r"non_gui_scripts='([^']+)'", look)
        self.assertIsNotNone(m)
        pattern = re.compile(m.group(1))
        gui_scripts = {
            "busy_machine.py",
            "job_summary.py",
            "run-gui.py",
            "verify_common.py",
            "verify-gui.py",
            "verify-web.py",
            "web_i18n.py",
        }
        non_gui_modules: set[str] = set()
        for path in sorted((ROOT / "scripts").glob("*.py")):
            rel = path.relative_to(ROOT).as_posix()
            if pattern.search(rel):
                self.assertNotIn(path.name, gui_scripts, f"{rel} is shared with GUI jobs and must not be in non_gui_scripts")
                non_gui_modules.add(path.stem.replace("-", "_"))
            else:
                self.assertIn(path.name, gui_scripts, f"classify new script {rel} in ci.yml non_gui_scripts or gui_scripts")

        for pkg_dir in sorted(p for p in (ROOT / "scripts").iterdir() if p.is_dir() and p.name.startswith("_")):
            for path in sorted(pkg_dir.glob("*.py")):
                rel = path.relative_to(ROOT).as_posix()
                if pattern.search(rel):
                    non_gui_modules.add(pkg_dir.name)
                else:
                    self.fail(f"classify internal script package module {rel} in ci.yml non_gui_scripts")

        agents_scripts = ROOT / ".agents" / "scripts"
        if agents_scripts.is_dir():
            for path in sorted(agents_scripts.glob("*.py")):
                rel = path.relative_to(ROOT).as_posix()
                self.assertRegex(rel, pattern, f"{rel} should match non_gui_scripts so it runs scoped Linux + Windows")

        for name in sorted(gui_scripts):
            text = (ROOT / "scripts" / name).read_text(encoding="utf-8")
            for mod in sorted(non_gui_modules):
                self.assertIsNone(
                    re.search(rf"^\s*(?:import|from)\s+{re.escape(mod)}\b", text, re.MULTILINE),
                    f"GUI/shared script {name} imports {mod}; remove it from non_gui_scripts",
                )


@unittest.skipIf(
    BASH is None or any(shutil.which(cmd) is None for cmd in ("grep", "tee")),
    "bash, grep and tee are needed to run the `changes` job script",
)
class ChangesTruthTable(unittest.TestCase):
    """Runs the bash script of the `changes` job against each change category, cross-file closures, and pairwise monotonicity."""

    @classmethod
    def setUpClass(cls):
        look = next(s for s in JOBS["changes"]["steps"] if s.get("id") == "look")
        cls.script = look["run"]

    def evaluate_many(self, inputs: list[tuple[str, list[str]]]) -> list[dict[str, str]]:
        """Runs the `changes` bash script for all cases across chunked bash workers (isolated per-case subshells)."""
        if not inputs:
            return []
        runner = (
            'export PATH="/usr/bin:/bin:$PATH"\n'
            'chunk="$1"\n'
            "while IFS=$'\\t' read -r idx event; do\n"
            '  [ -n "$idx" ] || continue\n'
            "  (\n"
            "    set -euo pipefail\n"
            '    EVENT="$event"\n'
            '    GITHUB_OUTPUT="$CASES_DIR/out_$idx.txt"\n'
            '    MOCK_FILES=$(<"$CASES_DIR/in_$idx.txt")\n'
            '    git() { printf "%s\\n" "$MOCK_FILES"; }\n'
            '    source "$CASES_DIR/script.sh"\n'
            '  ) >"$CASES_DIR/stdout_$idx.txt" 2>"$CASES_DIR/stderr_$idx.txt"\n'
            '  printf "%s\\n" "$?" >"$CASES_DIR/rc_$idx.txt"\n'
            'done <"$CASES_DIR/cases_${chunk}.txt"\n'
        )
        workers = min(4, os.cpu_count() or 1) if len(inputs) >= 8 else 1
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            (tmp_path / "script.sh").write_text(self.script + "\n", encoding="utf-8", newline="\n")
            chunk_lines: list[list[str]] = [[] for _ in range(workers)]
            for idx, (event, files) in enumerate(inputs):
                (tmp_path / f"in_{idx}.txt").write_text(
                    "\n".join(files) + ("\n" if files else ""),
                    encoding="utf-8",
                    newline="\n",
                )
                chunk_lines[idx % workers].append(f"{idx}\t{event}")
            for chunk_idx, lines in enumerate(chunk_lines):
                (tmp_path / f"cases_{chunk_idx}.txt").write_text(
                    "\n".join(lines) + "\n",
                    encoding="utf-8",
                    newline="\n",
                )
            env = {**os.environ, "CASES_DIR": tmp_path.as_posix()}

            def run_chunk(chunk_id: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run([BASH, "-c", runner, "bash", chunk_id], env=env, capture_output=True, text=True)

            chunk_ids = [str(i) for i in range(workers)]
            if workers == 1:
                procs = [run_chunk(chunk_ids[0])]
            else:
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                    procs = list(pool.map(run_chunk, chunk_ids))
            for proc in procs:
                self.assertEqual(proc.returncode, 0, f"batch runner failed:\nstdout: {proc.stdout}\nstderr: {proc.stderr}")
            results: list[dict[str, str]] = []
            for idx, (event, files) in enumerate(inputs):
                rc_path = tmp_path / f"rc_{idx}.txt"
                self.assertTrue(rc_path.is_file(), f"missing rc file for case {idx} ({event}, {files})")
                rc = int(rc_path.read_text(encoding="utf-8").strip())
                stdout = (tmp_path / f"stdout_{idx}.txt").read_text(encoding="utf-8")
                stderr = (tmp_path / f"stderr_{idx}.txt").read_text(encoding="utf-8")
                self.assertEqual(rc, 0, f"case {idx} ({event}, {files}) failed (rc={rc}):\nstdout: {stdout}\nstderr: {stderr}")
                lines = [line.strip() for line in (tmp_path / f"out_{idx}.txt").read_text(encoding="utf-8").splitlines() if "=" in line]
                results.append(dict(line.split("=", 1) for line in lines))
        return results

    def test_pull_request_and_push_truth_table(self):
        debug = '["linux-gcc-debug"]'
        control = '["linux-gcc-control"]'
        std = '["linux-gcc-debug", "linux-gcc-control"]'
        full_pr = '["linux-gcc-debug", "linux-gcc-release", "linux-gcc-static", "linux-gcc-control"]'
        full_main = '["linux-gcc-debug", "linux-gcc-release", "linux-gcc-static", "linux-gcc-control", "linux-clang-asan"]'
        gui_server_filter = r"^schema\."
        scripts_filter = r"^(scripts\.|template\.get_tools$)"
        trace_scripts_filter = r"^(scripts\.|template\.get_tools$)|^launch_run\.trace_files$"
        bench_scripts_filter = r"^(scripts\.|template\.get_tools$)|^benchmark\.smoke_determinism$"
        both_scripts_filter = r"^(scripts\.|template\.get_tools$)|^launch_run\.trace_files$|^benchmark\.smoke_determinism$"

        def exp(**overrides: str) -> dict[str, str]:
            base = {
                "docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false",
                "windows_control": "false", "presets": "[]", "ctest_filter": "",
            }
            return {**base, **overrides}

        cases = [
            ("pure docs / repo-rules markdown", "pull_request",
             ["CHANGELOG.md", "docs/architecture.md", "docs/gui-screens.md", "AGENTS.md", ".agents/rules/swarm.md", "skills/vehicle-sil-debug/SKILL.md"],
             exp(docs_only="true")),
            ("C++-tested reference docs", "pull_request",
             ["docs/simulation-config.md", "docs/scenario.md", "docs/ecu-executable.md", "docs/j1939-guide.md"],
             exp(docs_only="true", presets=debug)),
            ("control-server-tested guides", "pull_request",
             ["docs/howto/first-ecu.md", "docs/howto/operate-signals.md"],
             exp(docs_only="true", presets=std)),
            ("GUI manual / protocol README runs gui-server + timeline test", "pull_request",
             ["docs/gui.md", "docs/gui-custom-screen.md", "gui/protocol/README.md"],
             exp(docs_only="true", gui="true", gui_server="true", gui_docs="true")),
            ("GUI web README (EN) runs pack + README framework consumer checks", "pull_request",
             ["gui/web/README.md"],
             exp(docs_only="true", gui="true", gui_pack_docs="true")),
            ("GUI web README (JA) runs pack + README framework consumer checks", "pull_request",
             ["gui/web/README.ja.md"],
             exp(docs_only="true", gui="true", gui_pack_docs="true")),
            ("GUI starter/client READMEs (EN) run pack + README framework consumer checks", "pull_request",
             ["examples/gui_starter/README.md", "gui/client/README.md"],
             exp(docs_only="true", gui="true", gui_pack_docs="true")),
            ("GUI client README (JA) runs pack + README framework consumer checks", "pull_request",
             ["gui/client/README.ja.md"],
             exp(docs_only="true", gui="true", gui_pack_docs="true")),
            ("GUI starter README (JA) runs pack + README framework consumer checks", "pull_request",
             ["examples/gui_starter/README.ja.md"],
             exp(docs_only="true", gui="true", gui_pack_docs="true")),
            ("mixed docs_only: GUI manual + control guide + starter README", "pull_request",
             ["docs/gui.md", "docs/howto/first-ecu.md", "examples/gui_starter/README.md"],
             exp(docs_only="true", gui="true", gui_server="true", gui_docs="true", gui_pack_docs="true", presets=std)),
            ("pure frontend skips C++ and Windows", "pull_request",
             ["gui/web/src/app/design/designer.ts", "gui/timeline/src/element.ts", "gui/client/src/client.ts", "examples/gui_client/run.mjs"],
             exp(gui="true", gui_server="true")),
            ("GUI server / dashboard.schema fast path runs scoped linux-gcc-control", "pull_request",
             ["gui/server/src/vehicle_sil_gui/server.py", "gui/protocol/dashboard.schema.json", "gui/client/src/client.ts"],
             exp(gui="true", gui_server="true", presets=control, ctest_filter=gui_server_filter)),
            ("GUI server + C++-tested doc falls back to full debug + control", "pull_request",
             ["gui/server/src/vehicle_sil_gui/server.py", "docs/simulation-config.md"],
             exp(gui="true", gui_server="true", presets=std)),
            ("pure non-GUI scripts + _package + .agents/scripts fast path (configure-only Windows)", "pull_request",
             ["scripts/package.py", "scripts/_package/version.py", ".agents/scripts/swarm-telemetry.py", "tests/scripts/test_package.py"],
             exp(windows="true", presets="[]", ctest_filter=scripts_filter)),
            ("scripts/verify.py escalates to linux-gcc-debug and full Windows build", "pull_request",
             ["scripts/verify.py", "tests/scripts/test_verify.py"],
             exp(windows="true", windows_control="true", presets=debug, ctest_filter=scripts_filter)),
            ("scripts/trace-report.py adds launch_run.trace_files", "pull_request",
             ["scripts/trace-report.py", "tests/scripts/test_trace_report.py"],
             exp(windows="true", presets=debug, ctest_filter=trace_scripts_filter)),
            ("scripts/benchmark-vtime.py and _benchmark_vtime add benchmark.smoke_determinism", "pull_request",
             ["scripts/benchmark-vtime.py", "scripts/_benchmark_vtime/verification.py"],
             exp(windows="true", presets=debug, ctest_filter=bench_scripts_filter)),
            ("trace-report + _benchmark_vtime compose both smoke filters", "pull_request",
             ["scripts/trace-report.py", "scripts/_benchmark_vtime/report.py"],
             exp(windows="true", presets=debug, ctest_filter=both_scripts_filter)),
            ("unlisted internal script package or nested file runs full std + gui", "pull_request",
             ["scripts/_other/helper.py"],
             exp(gui="true", gui_server="true", tsan="true", windows="true", presets=std)),
            ("GUI/shared scripts run gui, gui-server, std, tsan, Windows", "pull_request",
             ["scripts/verify-gui.py", "scripts/verify-web.py", "scripts/verify_common.py", "scripts/job_summary.py"],
             exp(gui="true", gui_server="true", tsan="true", windows="true", presets=std)),
            ("non-GUI script mixed with C++ skips gui and runs full C++", "pull_request",
             ["scripts/_package/deps.py", "libs/launch/src/run.cpp"],
             exp(tsan="true", windows="true", windows_control="true", presets=std)),
            ("C++ libs / non-GUI schemas skip gui and gui-server", "pull_request",
             ["libs/launch/src/run.cpp", "bridges/ethernet/main.cpp", "schema/scenario.schema.json"],
             exp(tsan="true", windows="true", windows_control="true", presets=std)),
            ("non-launcher/control C++ bridge skips windows-mingw-control", "pull_request",
             ["bridges/ethernet/main.cpp", "bridges/vector-xl/src/bridge.cpp"],
             exp(tsan="true", windows="true", presets=std)),
            ("control/gRPC/launcher/test changes trigger windows-mingw-control", "pull_request",
             ["libs/control_grpc/src/server.cpp", "tools/launch/main.cpp", "tests/launch/mingw_runtime_dlls_standalone.cmake"],
             exp(full="true", tsan="true", windows="true", windows_control="true", presets=full_pr)),
            ("control_grpc/tools/launch C++ changes without .cmake trigger windows-mingw-control", "pull_request",
             ["libs/control_grpc/src/server.cpp", "tools/launch/main.cpp"],
             exp(tsan="true", windows="true", windows_control="true", presets=std)),
            ("proto changes trigger windows-mingw-control alongside gui and C++", "pull_request",
             ["proto/vehicle_sil/control/v1/control.proto"],
             exp(gui="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=std)),
            ("gui_reads without gui_web_reads runs gui-server without Playwright gui", "pull_request",
             ["examples/ecu_main/simulation.dashboard.yaml", "libs/can_log/src/c_api.cpp", "schema/timeline.schema.json"],
             exp(gui_server="true", tsan="true", windows="true", presets=std)),
            ("shared constants/schemas/corpus trigger gui + gui-server + C++", "pull_request",
             ["schema/simulation.schema.json", "schema/run-request.schema.json", "schema/shared-constants.json", "tests/can_log/corpus_prefix_match.json"],
             exp(gui="true", gui_server="true", tsan="true", windows="true", presets=std)),
            ("tools/knowledge/ (including .md templates) runs python only", "pull_request",
             ["tools/knowledge/shared_edit.py", "tools/knowledge/templates/STATE.md"],
             exp()),
            ("docs + pure doc-comparison CTest -P .cmake script avoids full=true while keeping standard PR matrix", "pull_request",
             ["docs/howto/scenario-tests.md", "docs/scenario.md", "tests/launch/scenario_guide.cmake"],
             exp(full="false", tsan="true", windows="true", windows_control="true",
                 presets='["linux-gcc-debug", "linux-gcc-control"]')),
            ("CMake / build files (including in tools/knowledge or can_codec) run full C++ matrix", "pull_request",
             ["CMakeLists.txt", "cmake/VehicleSilHelpers.cmake", ".gitmodules"],
             exp(full="true", tsan="true", windows="true", windows_control="true", presets=full_pr)),
            ("libs/can_codec/CMakeLists.txt runs full C++ + gui-server without gui", "pull_request",
             ["libs/can_codec/CMakeLists.txt"],
             exp(full="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=full_pr)),
            (".github/workflows/ci.yml or empty diff runs full matrix + gui", "pull_request",
             [".github/workflows/ci.yml"],
             exp(full="true", gui="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=full_pr)),
            ("empty pull request diff falls back to full matrix", "pull_request", [],
             exp(full="true", gui="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=full_pr)),
            ("push to main runs full matrix including linux-clang-asan", "push", ["CHANGELOG.md"],
             exp(full="true", gui="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=full_main)),
            ("workflow_dispatch runs full matrix including linux-clang-asan", "workflow_dispatch", [],
             exp(full="true", gui="true", gui_server="true", tsan="true", windows="true", windows_control="true", presets=full_main)),
        ]
        actuals = self.evaluate_many([(event, files) for _, event, files, _ in cases])
        for (description, event, _files, expected), actual in zip(cases, actuals, strict=True):
            with self.subTest(description=description, event=event):
                self.assertEqual(actual, expected, description)
                if actual["docs_only"] != "true" and actual["gui"] == "true":
                    self.assertEqual(actual["gui_server"], "true", f"{description}: full gui requires gui_server")
                if actual["tsan"] == "true":
                    self.assertEqual(actual["ctest_filter"], "", f"{description}: tsan must not coexist with ctest_filter")

    def test_contract_can_log_closure_and_client_external_imports(self):
        # 1. Standalone CAN log C ABI transitive include closure must always trigger gui-server (non-docs-only).
        seed_files: list[Path] = [
            *(ROOT / "libs" / "can_log").rglob("*"),
            *(ROOT / "libs" / "can_codec").rglob("*"),
            ROOT / "libs" / "j1939" / "src" / "transfer_sniffer.cpp",
            ROOT / "libs" / "j1939" / "src" / "types.cpp",
            ROOT / "libs" / "j1939" / "src" / "transport_wire.hpp",
        ]
        include_roots = [
            ROOT / "libs" / "can_log" / "include",
            ROOT / "libs" / "can_codec" / "include",
            ROOT / "libs" / "j1939" / "include",
            ROOT / "libs" / "j1939" / "codec" / "include",
            ROOT / "libs" / "can" / "include",
            ROOT / "libs" / "core" / "include",
            ROOT / "libs" / "json" / "include",
        ]
        closure: set[str] = set()
        queue = [p for p in seed_files if p.is_file() and p.suffix in {".c", ".cc", ".cpp", ".h", ".hpp", ".ver", ".txt"}]
        include_re = re.compile(r'^\s*#\s*include\s+"(vehicle_sil/[^"]+)"', re.MULTILINE)
        while queue:
            cur = queue.pop()
            rel = cur.relative_to(ROOT).as_posix()
            if rel in closure:
                continue
            closure.add(rel)
            for header in include_re.findall(cur.read_text(encoding="utf-8", errors="replace")):
                resolved = next((inc / header for inc in include_roots if (inc / header).is_file()), None)
                self.assertIsNotNone(resolved, f"unresolved standalone CAN log include {header!r} from {rel}")
                assert resolved is not None
                queue.append(resolved)
        self.assertGreaterEqual(len(closure), 25)

        # 2. External imports from gui/client/src/*.spec.ts must trigger both gui and gui-server.
        import_re = re.compile(r"""(?:from|import)\s+['"](\.\./\.\./\.\./(?:tests|schema|examples)/[^'"]+)['"]""")
        external_refs: set[str] = set()
        for spec in sorted((ROOT / "gui" / "client" / "src").rglob("*.spec.ts")):
            if spec.name == "protocol-contract.spec.ts":
                continue
            for rel_import in import_re.findall(spec.read_text(encoding="utf-8")):
                target = (spec.parent / rel_import).resolve()
                self.assertTrue(target.is_file(), f"{spec.relative_to(ROOT)} imports missing {rel_import}")
                external_refs.add(target.relative_to(ROOT).as_posix())
        self.assertIn("tests/can_log/corpus_prefix_match.json", external_refs)

        # 3. Contract-sensitive paths must run gui-server non-docs-only.
        contract_paths = [
            "gui/server/src/vehicle_sil_gui/openapi.py",
            "gui/protocol/dashboard.schema.json",
            "gui/client/src/protocol-contract.spec.ts",
            "gui/web/package-lock.json",
            "schema/simulation.schema.json",
            "schema/timeline.schema.json",
            "examples/ecu_main/simulation.dashboard.yaml",
            "scripts/verify-gui.py",
        ]
        all_paths = sorted(closure | external_refs | set(contract_paths))
        actuals = dict(zip(all_paths, self.evaluate_many([("pull_request", [p]) for p in all_paths]), strict=True))
        for rel in sorted(closure | set(contract_paths)):
            with self.subTest(gui_server_path=rel):
                self.assertEqual(actuals[rel]["docs_only"], "false", rel)
                self.assertEqual(actuals[rel]["gui_server"], "true", f"{rel} must trigger gui-server")
        for rel in sorted(external_refs):
            with self.subTest(gui_client_ref=rel):
                self.assertEqual(actuals[rel]["gui"], "true", f"{rel} must trigger gui")
                self.assertEqual(actuals[rel]["gui_server"], "true", f"{rel} must trigger gui-server")

        # 4. Every README in gui/client/readme-examples.mjs CHECKED_READMES must trigger gui_pack_docs on docs-only PRs.
        readme_mod = (ROOT / "gui" / "client" / "readme-examples.mjs").read_text(encoding="utf-8")
        m_checked = re.search(r"export const CHECKED_READMES = \[(.*?)\];", readme_mod, re.DOTALL)
        self.assertIsNotNone(m_checked, "CHECKED_READMES missing in gui/client/readme-examples.mjs")
        assert m_checked is not None
        checked_readmes = re.findall(r"'([^']+\.md)'", m_checked.group(1))
        self.assertGreaterEqual(len(checked_readmes), 6)
        readme_actuals = dict(
            zip(checked_readmes, self.evaluate_many([("pull_request", [p]) for p in checked_readmes]), strict=True)
        )
        for rel in checked_readmes:
            with self.subTest(checked_readme=rel):
                self.assertEqual(readme_actuals[rel]["docs_only"], "true", rel)
                self.assertEqual(readme_actuals[rel]["gui"], "true", f"{rel} must trigger gui")
                self.assertEqual(readme_actuals[rel]["gui_pack_docs"], "true", f"{rel} must trigger gui_pack_docs")

    def test_changes_pairwise_monotonicity_and_filter_consistency(self):
        # One representative per distinct routing equivalence class (18 classes -> 153 pairs).
        reps = [
            "AGENTS.md",                                # pure docs_only
            "docs/simulation-config.md",                # debug_reads_docs
            "tests/launch/scenario_guide.cmake",        # doc_cmake (docs-comparison CTest script)
            "docs/howto/first-ecu.md",                  # control_reads
            "docs/gui.md",                              # gui_doc_reads
            "examples/gui_starter/README.md",           # pack_reads
            "gui/web/src/app/app.ts",                   # pure frontend
            "gui/server/src/vehicle_sil_gui/server.py", # cpp_reads_gui (scoped control)
            "libs/launch/src/run.cpp",                  # pure C++ (windows_control=true)
            "bridges/ethernet/main.cpp",                # pure C++ (windows_control=false)
            "libs/can_codec/src/decoder.cpp",           # gui_reads (non-web)
            "tests/can_log/corpus_prefix_match.json",   # gui_web_reads
            "scripts/package.py",                       # non_gui_scripts (presets=[])
            "scripts/verify.py",                        # non_gui_scripts (escalates to debug)
            "scripts/trace-report.py",                  # non_gui_scripts (+ trace filter)
            "scripts/benchmark-vtime.py",               # non_gui_scripts (+ benchmark filter)
            "CMakeLists.txt",                           # build (full=true, not_gui)
            "tools/knowledge/shared_edit.py",           # tools/knowledge only
        ]
        pairs = list(itertools.combinations(reps, 2))
        inputs = [("pull_request", [r]) for r in reps] + [("pull_request", [a, b]) for a, b in pairs]
        results = self.evaluate_many(inputs)
        single = dict(zip(reps, results[: len(reps)], strict=True))

        def eff(d: dict[str, str]) -> dict[str, object]:
            return {
                "gui_full": d["gui"] == "true" and d["docs_only"] != "true",
                "gui_any": d["gui"] == "true",
                "gui_server_full": d["gui_server"] == "true" and d["docs_only"] != "true",
                "gui_server_any": d["gui_server"] == "true",
                "gui_docs": d["gui_docs"] == "true" or (d["gui"] == "true" and d["docs_only"] != "true"),
                "gui_pack": d["gui_pack_docs"] == "true" or (d["gui"] == "true" and d["docs_only"] != "true"),
                "windows": d["windows"] == "true",
                "windows_control": d["windows_control"] == "true",
                "tsan": d["tsan"] == "true",
                "oldest_cmake": d["docs_only"] != "true" and d["full"] == "true",
                "presets": set(json.loads(d["presets"])),
                "ctest_filter": d["ctest_filter"],
            }

        for (a, b), dab in zip(pairs, results[len(reps) :], strict=True):
            ea, eb, eab = eff(single[a]), eff(single[b]), eff(dab)
            for key in ("gui_full", "gui_any", "gui_server_full", "gui_server_any", "gui_docs", "gui_pack", "windows", "windows_control", "tsan", "oldest_cmake"):
                if ea[key] or eb[key]:
                    self.assertTrue(eab[key], f"{a} + {b} dropped {key}: ab={dab}")
            missing_presets = (ea["presets"] | eb["presets"]) - eab["presets"]  # type: ignore[operator]
            self.assertEqual(missing_presets, set(), f"{a} + {b} dropped presets {missing_presets}: ab={dab}")
            if (ea["presets"] and not ea["ctest_filter"]) or (eb["presets"] and not eb["ctest_filter"]):
                self.assertEqual(eab["ctest_filter"], "", f"{a} + {b} narrowed unfiltered presets: ab={dab}")
            if dab["docs_only"] != "true" and dab["gui"] == "true":
                self.assertEqual(dab["gui_server"], "true", f"{a} + {b} dropped gui_server under full gui: ab={dab}")
            if dab["tsan"] == "true":
                self.assertEqual(dab["ctest_filter"], "", f"{a} + {b} set ctest_filter with tsan=true: ab={dab}")

    def test_linux_presets_exclude_python_duplicated_ctests_and_windows_skips_build_for_scripts_only(self):
        linux_run = next(s for s in JOBS["linux"]["steps"] if s.get("name") == "Configure, build and test")["run"]
        self.assertIn("--exclude '^(scripts\\.|template\\.get_tools$)'", linux_run)
        self.assertIn("--exclude '^(scripts\\.|template\\.get_tools$|can_log\\..*python_unit$)'", linux_run)
        self.assertIn(
            "--exclude '^(scripts\\.|template\\.get_tools$|schema\\.files_and_launcher$|can_log\\..*python_unit$)'",
            linux_run,
        )
        tsan_run = next(s for s in JOBS["linux-tsan"]["steps"] if s.get("name") == "Configure, build and test")["run"]
        self.assertIn("--exclude '^(scripts\\.|template\\.get_tools$|schema\\.files_and_launcher$)'", tsan_run)
        oldest_run = next(
            s for s in JOBS["linux-oldest-cmake"]["steps"] if s.get("name") == "Configure, build and test"
        )["run"]
        self.assertIn(
            "--exclude '^(scripts\\.|template\\.get_tools$|schema\\.files_and_launcher$|can_log\\..*python_unit$)'",
            oldest_run,
        )
        win_step = next(s for s in VERIFY_STEPS if s.get("name") == "Configure, build and test")
        self.assertEqual(win_step["env"]["PRESETS"], "${{ inputs.presets }}")
        win_run = win_step["run"]
        self.assertIn("CTEST_FILTER\" = '^(scripts\\.|template\\.get_tools$)' ] && [ \"$PRESETS\" = '[]' ]", win_run)
        self.assertIn("cmake --preset windows-mingw-release", win_run)
        self.assertIn("extra+=(--no-build)", win_run)

    def test_ci_ctest_stage_timeouts_applied_to_normal_runs_and_omitted_for_fetchcontent(self):
        linux_run = next(s for s in JOBS["linux"]["steps"] if s.get("name") == "Configure, build and test")["run"]
        self.assertIn(
            'if [ "$PRESET" = "linux-clang-asan" ]; then\n'
            '  extra+=(--test-stage-timeout 2700)\n'
            'else\n'
            '  extra+=(--test-stage-timeout 1800)\n'
            'fi',
            linux_run,
        )

        fetchcontent_run = next(
            s for s in JOBS["linux"]["steps"] if s.get("name") == "The template built with FetchContent"
        )["run"]
        self.assertIn("--tag ci-fetchcontent", fetchcontent_run)
        self.assertNotIn("--test-stage-timeout", fetchcontent_run)

        tsan_run = next(s for s in JOBS["linux-tsan"]["steps"] if s.get("name") == "Configure, build and test")["run"]
        self.assertIn("--test-stage-timeout 2700", tsan_run)

        oldest_run = next(
            s for s in JOBS["linux-oldest-cmake"]["steps"] if s.get("name") == "Configure, build and test"
        )["run"]
        self.assertIn("--test-stage-timeout 1800", oldest_run)

        win_run = next(s for s in VERIFY_STEPS if s.get("name") == "Configure, build and test")["run"]
        self.assertIn("--test-stage-timeout 2700", win_run)


if __name__ == "__main__":
    unittest.main()
