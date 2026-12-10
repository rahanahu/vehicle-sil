# SPDX-License-Identifier: MIT
"""Tests of .github/workflows/ci.yml: the job `all checks` (the one required check of the branch protection) must
wait for every other job (except `linux-tsan`, which does not hold a pull request and fails the run on main), must
run even when one of them failed or was cancelled, and the job `changes` must select the expected jobs for each
kind of change without leaving `linux` with an unguarded empty matrix.

    python tests/scripts/test_ci_workflow.py      (exit code 0 when every test passes; needs PyYAML)
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
CI_TEXT = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
RELEASE_TEXT = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
BUILD_DEPS_GRPC_TEXT = (ROOT / ".github" / "workflows" / "build-deps-grpc.yml").read_text(encoding="utf-8")
WORKFLOW = yaml.safe_load(CI_TEXT)
RELEASE_WORKFLOW = yaml.safe_load(RELEASE_TEXT)
BUILD_DEPS_GRPC_WORKFLOW = yaml.safe_load(BUILD_DEPS_GRPC_TEXT)
ON = WORKFLOW.get("on") or WORKFLOW.get(True)
JOBS = WORKFLOW["jobs"]
GATE = "all-checks"
# Jobs that `all checks` does not wait for: the thread sanitizer, which does not hold a pull request (its result there
# is a success because of continue-on-error), and which fails the run on main (release.yml reads the run).
NOT_WAITED = {"linux-tsan"}


def find_bash() -> str | None:
    """Finds a POSIX bash (MSYS2 or Git for Windows on Windows, never the System32 WSL stub)."""
    exe = Path(sys.executable).resolve()
    if len(exe.parents) >= 3:
        msys_bash = exe.parents[2] / "usr" / "bin" / ("bash.exe" if os.name == "nt" else "bash")
        if msys_bash.is_file():
            return str(msys_bash)
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory or "system32" in directory.lower():
            continue
        candidate = shutil.which("bash", path=directory)
        if candidate:
            return candidate
    return None


BASH = find_bash()


class AllChecks(unittest.TestCase):
    def test_the_name_is_the_one_the_protection_uses(self):
        self.assertEqual(JOBS[GATE]["name"], "all checks")

    def test_needs_every_other_job(self):
        needs = JOBS[GATE]["needs"]
        needs = [needs] if isinstance(needs, str) else needs
        others = sorted(name for name in JOBS if name != GATE and name not in NOT_WAITED)
        self.assertEqual(sorted(needs), others,
                         f"add a new job to `needs` of {GATE} in .github/workflows/ci.yml (and to its RESULTS list)")

    def test_lists_every_result(self):
        results = JOBS[GATE]["steps"][0]["env"]["RESULTS"]
        for name in JOBS:
            if name != GATE and name not in NOT_WAITED:
                self.assertIn(f"needs.{name}.result", results, f"RESULTS of {GATE} does not list {name}")

    def test_a_job_not_waited_for_holds_only_main(self):
        # Not waited for, it must not fail a pull request's run silently, and must count on main.
        for name in NOT_WAITED:
            self.assertEqual(str(JOBS[name]["continue-on-error"]).strip(),
                             "${{ github.event_name == 'pull_request' }}", name)

    def test_runs_after_a_failure_and_a_cancel(self):
        # `!cancelled()` would leave the job skipped in a cancelled run, and a skipped required check passes.
        self.assertEqual(str(JOBS[GATE]["if"]).strip(), "always()")

    def test_no_workflow_level_paths_filter_blocks_the_required_check(self):
        # A workflow-level paths/paths-ignore filter on pull_request leaves `all checks` permanently Pending when a
        # change is filtered out, and on push to main leaves release.yml without a ci.yml run on the tagged commit.
        for trigger in ("push", "pull_request"):
            self.assertIn(trigger, ON)
            config = ON[trigger] or {}
            self.assertNotIn("paths", config, trigger)
            self.assertNotIn("paths-ignore", config, trigger)

    def test_linux_matrix_is_guarded_when_presets_is_empty(self):
        # GitHub Actions fails a workflow run if a matrix vector evaluates to `[]` unless the job's `if:` skips it.
        self.assertEqual(str(JOBS["linux"].get("if", "")).strip(), "needs.changes.outputs.presets != '[]'")

    def test_every_server_test_that_uses_the_real_launcher_matches_the_control_filter(self):
        # The leg linux-gcc-control runs verify-gui.py with `-k test_real_` (gui-server runs the stand-in tests).
        steps = JOBS["linux"]["steps"]
        step = next(s for s in steps if s.get("name") == "The GUI server against this launcher")
        self.assertIn("-k test_real_", step["run"])
        self.assertIn("--no-sync", step["run"])
        self.assertIn("--workers 4", step["run"])
        tests_dir = ROOT / "gui" / "server" / "tests"
        for path in sorted(tests_dir.rglob("test_*.py")):
            if path.relative_to(tests_dir).as_posix() == "test_example_client.py":
                continue
            text = path.read_text(encoding="utf-8")
            if any(token in text for token in ("VEHICLE_SIL_GUI_LAUNCHER", "VEHICLE_SIL_GUI_EXAMPLES", "real_configs")):
                self.assertTrue(
                    path.name.startswith("test_real_"),
                    f"{path.name} uses VEHICLE_SIL_GUI_LAUNCHER, VEHICLE_SIL_GUI_EXAMPLES or real_configs, so its "
                    "name must start with test_real_ to run in the linux-gcc-control step",
                )

    def test_release_workflow_decouples_cpp_builds_from_web(self):
        rjobs = RELEASE_WORKFLOW["jobs"]
        for builder in ("build-linux", "build-windows"):
            self.assertIn(builder, rjobs)
            self.assertNotIn("needs", rjobs[builder])
        self.assertEqual(sorted(rjobs["package-linux"]["needs"]), ["build-linux", "web"])
        self.assertEqual(sorted(rjobs["package-windows"]["needs"]), ["build-windows", "web"])
        self.assertEqual(sorted(rjobs["draft"]["needs"]), ["package-linux", "package-windows", "web"])


class WorkflowCachesAndSanitizers(unittest.TestCase):
    """Checks cache keys, apt-grpc warming, ccache content-hash gating, node_modules cache, and sanitizer flags."""

    def test_no_broken_env_image_version_in_workflows(self):
        for name, text, wf in (
            ("ci.yml", CI_TEXT, WORKFLOW),
            ("release.yml", RELEASE_TEXT, RELEASE_WORKFLOW),
            ("build-deps-grpc.yml", BUILD_DEPS_GRPC_TEXT, BUILD_DEPS_GRPC_WORKFLOW),
        ):
            self.assertNotIn("env.ImageVersion", text, f"{name} must read ImageVersion via a runner-img step output")
            for job_name, job in wf["jobs"].items():
                steps = job.get("steps", [])
                seen_runner_img = False
                for step in steps:
                    if step.get("id") == "runner-img":
                        seen_runner_img = True
                    key = str((step.get("with") or {}).get("key", ""))
                    if "steps.runner-img.outputs.version" in key:
                        self.assertTrue(
                            seen_runner_img,
                            f"{name}:{job_name} references steps.runner-img.outputs.version before defining runner-img",
                        )

    def test_apt_grpc_warms_on_main_without_installing_and_installs_on_prs(self):
        steps = JOBS["linux"]["steps"]
        restore = next(s for s in steps if s.get("id") == "apt-grpc")
        self.assertTrue(str(restore.get("uses", "")).startswith("actions/cache/restore@"))
        self.assertIn("github.event_name == 'pull_request'", restore["if"])
        self.assertIn("github.ref == 'refs/heads/main'", restore["if"])
        self.assertEqual(restore["with"]["key"], "apt-grpc-ubuntu2404-${{ steps.runner-img.outputs.version }}")
        self.assertEqual(restore["with"]["lookup-only"], "${{ github.event_name != 'pull_request' }}")

        warm = next(s for s in steps if s.get("name") == "Warm gRPC package cache (main)")
        self.assertIn("github.event_name != 'pull_request'", warm["if"])
        self.assertIn("github.ref == 'refs/heads/main'", warm["if"])
        self.assertIn("steps.apt-grpc.outputs.cache-hit != 'true'", warm["if"])
        self.assertIn("--download-only", warm["run"])

        pr_install = next(s for s in steps if s.get("name") == "gRPC of the distribution (pull requests)")
        self.assertIn("github.event_name == 'pull_request'", pr_install["if"])
        self.assertIn("dpkg -i --no-triggers", pr_install["run"])
        self.assertIn("ldconfig", pr_install["run"])
        self.assertIn("dpkg -s libgrpc++-dev", pr_install["run"])

        saves = [
            s for s in steps
            if str(s.get("uses", "")).startswith("actions/cache/save@")
            and (s.get("with") or {}).get("path") == "~/.cache/apt-debs/grpc"
        ]
        self.assertEqual(len(saves), 1)
        self.assertIn("steps.apt-grpc.outputs.cache-hit != 'true'", saves[0]["if"])
        self.assertEqual(saves[0]["with"]["key"], restore["with"]["key"])

    def test_ccache_uses_content_hash_and_skips_save_on_exact_hit(self):
        self.assertEqual(JOBS["changes"]["outputs"]["cpp_hash"], "${{ steps.cpp-hash.outputs.hash }}")
        expected_jobs = {
            "linux": (
                "ccache-${{ matrix.preset }}-",
                "ccache-${{ matrix.preset }}-${{ steps.compiler-ver.outputs.hash }}-${{ needs.changes.outputs.cpp_hash }}",
            ),
            "linux-tsan": (
                "ccache-linux-clang-tsan-",
                "ccache-linux-clang-tsan-${{ steps.compiler-ver.outputs.hash }}-${{ needs.changes.outputs.cpp_hash }}",
            ),
            "linux-oldest-cmake": (
                "ccache-linux-oldest-cmake-",
                "ccache-linux-oldest-cmake-${{ steps.compiler-ver.outputs.hash }}-${{ needs.changes.outputs.cpp_hash }}",
            ),
            "windows": (
                "ccache-windows-mingw-release-",
                "ccache-windows-mingw-release-"
                "${{ steps.msys2-key.outputs.hash }}-${{ steps.compiler-ver.outputs.hash }}-${{ needs.changes.outputs.cpp_hash }}",
            ),
        }
        for job_name, (prefix, expected_key) in expected_jobs.items():
            steps = JOBS[job_name]["steps"]
            compiler_idx = next(i for i, s in enumerate(steps) if s.get("id") == "compiler-ver")
            restore_idx = next(i for i, s in enumerate(steps) if s.get("id") == "ccache-restore")
            self.assertLess(compiler_idx, restore_idx, f"{job_name}: compiler-ver must run before ccache-restore")
            compiler_run = steps[compiler_idx]["run"]
            self.assertIn("--version", compiler_run, job_name)
            self.assertIn("sha256sum", compiler_run, job_name)

            restore = steps[restore_idx]
            self.assertTrue(str(restore.get("uses", "")).startswith("actions/cache/restore@"), job_name)
            self.assertEqual(restore["with"]["key"], expected_key, job_name)
            self.assertNotIn("runner-img", expected_key, job_name)
            self.assertEqual(restore["with"]["restore-keys"], prefix, job_name)

            saves = [
                s for s in steps
                if str(s.get("uses", "")).startswith("actions/cache/save@")
                and (s.get("with") or {}).get("path") == ".ccache"
            ]
            self.assertEqual(len(saves), 1, job_name)
            save_if = str(saves[0]["if"])
            self.assertIn("github.ref == 'refs/heads/main'", save_if, job_name)
            self.assertIn("steps.ccache-restore.outputs.cache-hit != 'true'", save_if, job_name)
            self.assertEqual(saves[0]["with"]["key"], expected_key, job_name)

    def test_apt_and_msys2_caches_keep_runner_image_version_key(self):
        checked_keys: list[str] = []
        for wf_name, wf in (
            ("ci.yml", WORKFLOW),
            ("release.yml", RELEASE_WORKFLOW),
            ("build-deps-grpc.yml", BUILD_DEPS_GRPC_WORKFLOW),
        ):
            for job_name, job in wf["jobs"].items():
                for step in job.get("steps", []):
                    uses = str(step.get("uses", ""))
                    if not uses.startswith("actions/cache"):
                        continue
                    key = str((step.get("with") or {}).get("key", ""))
                    if key.startswith(("apt-", "msys64-")):
                        checked_keys.append(f"{wf_name}:{job_name}:{key}")
                        self.assertIn(
                            "steps.runner-img.outputs.version",
                            key,
                            f"{wf_name}:{job_name} cache key {key!r} must retain runner-img version",
                        )
        # Ensure we actually verified both apt-* and msys64-* keys across workflows.
        self.assertTrue(any(":apt-" in k for k in checked_keys), checked_keys)
        self.assertTrue(any(":msys64-" in k for k in checked_keys), checked_keys)
        self.assertGreaterEqual(len(checked_keys), 10, checked_keys)

    def test_linux_registration_checks_cover_serve_grpc_and_schema_on_control(self):
        steps = JOBS["linux"]["steps"]
        ctrl_step = next(s for s in steps if s.get("name") == "The control server's Python tests were run")
        self.assertEqual(ctrl_step["if"], "matrix.preset == 'linux-gcc-control'")
        for required in (
            "control_server.python_client",
            "control_server.launcher",
            "control_server.example_write_before_start",
            "control_server.example_pause_and_step",
            "serve.grpc",
        ):
            self.assertIn(required, ctrl_step["run"])

        schema_step = next(s for s in steps if s.get("name") == "The test of the JSON Schemas against the launcher was run")
        self.assertIn("matrix.preset == 'linux-gcc-debug'", schema_step["if"])
        self.assertIn("matrix.preset == 'linux-gcc-control'", schema_step["if"])
        self.assertIn("build/${{ matrix.preset }}", schema_step["run"])
        self.assertIn(r"schema\.files_and_launcher", schema_step["run"])

    def test_release_ci_gate_allows_prior_cancelled_run_but_blocks_failures_and_pr_only(self):
        steps = RELEASE_WORKFLOW["jobs"]["draft"]["steps"]
        gate = next(s for s in steps if s.get("name") == "ci.yml passed on this commit")
        script = gate["run"]
        self.assertIn("--json event,status,conclusion", script)
        m = re.search(r"--jq '([^']+)'", script)
        self.assertIsNotNone(m, "release.yml ci.yml gate must have a single-quoted --jq filter")
        jq_filter = m.group(1)

        jq_bin = shutil.which("jq")
        if jq_bin is None:
            self.skipTest("jq is needed to execute the release.yml ci.yml gate filter")

        cases = [
            ("no runs", [], "no run"),
            (
                "pull_request success alone does not pass",
                [{"event": "pull_request", "status": "completed", "conclusion": "success"}],
                "no run",
            ),
            (
                "single push success passes",
                [{"event": "push", "status": "completed", "conclusion": "success"}],
                "success",
            ),
            (
                "single cancelled push fails with cancelled marker",
                [{"event": "push", "status": "completed", "conclusion": "cancelled"}],
                "completed/cancelled",
            ),
            (
                "cancelled push followed by workflow_dispatch success passes",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "success"},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "success",
            ),
            (
                "cancelled push with pull_request success still fails",
                [
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                    {"event": "pull_request", "status": "completed", "conclusion": "success"},
                ],
                "completed/cancelled",
            ),
            (
                "failed push with workflow_dispatch success still fails",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "success"},
                    {"event": "push", "status": "completed", "conclusion": "failure"},
                ],
                "completed/success, completed/failure",
            ),
            (
                "in-progress push with workflow_dispatch success still fails",
                [
                    {"event": "push", "status": "in_progress", "conclusion": None},
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "success"},
                ],
                "in_progress/, completed/success",
            ),
            (
                "non-completed run with success conclusion still fails",
                [
                    {"event": "push", "status": "in_progress", "conclusion": "success"},
                ],
                "in_progress/success",
            ),
            (
                "cancelled push with failed workflow_dispatch reports failure without cancelled marker",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "failure"},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "completed/failure",
            ),
            (
                "cancelled push with timed_out workflow_dispatch reports timed_out without cancelled marker",
                [
                    {"event": "workflow_dispatch", "status": "completed", "conclusion": "timed_out"},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "completed/timed_out",
            ),
            (
                "cancelled push with queued workflow_dispatch reports queued without cancelled marker",
                [
                    {"event": "workflow_dispatch", "status": "queued", "conclusion": None},
                    {"event": "push", "status": "completed", "conclusion": "cancelled"},
                ],
                "queued/",
            ),
        ]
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
        BASH is None or any(shutil.which(cmd) is None for cmd in ("git", "sha256sum", "tee")),
        "bash, git, sha256sum and tee are needed to run the cpp-hash step",
    )
    def test_cpp_hash_paths_exist_and_produce_hex_digest(self):
        step = next(s for s in JOBS["changes"]["steps"] if s.get("id") == "cpp-hash")
        paths = re.findall(r"HEAD:([^\s\\)]+)", step["run"])
        self.assertGreaterEqual(len(paths), 14)
        for required in (
            ".github/workflows/ci.yml",
            "CMakeLists.txt",
            "CMakePresets.json",
            ".gitmodules",
            "libs",
            "tests",
            "template",
        ):
            self.assertIn(required, paths)
        for rel in paths:
            self.assertTrue((ROOT / rel).exists(), f"cpp-hash path missing on HEAD: {rel}")

        wrapper = 'export PATH="/usr/bin:/bin:$PATH"\nset -euo pipefail\n' + step["run"]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "github_output.txt"
            env = {**os.environ, "GITHUB_OUTPUT": out.as_posix()}
            proc = subprocess.run(
                [BASH, "-c", wrapper],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"stdout: {proc.stdout}\nstderr: {proc.stderr}")
            lines = [line.strip() for line in out.read_text(encoding="utf-8").splitlines() if "=" in line]
        outputs = dict(line.split("=", 1) for line in lines)
        self.assertRegex(outputs["hash"], r"^[0-9a-f]{16}$")

    def test_fast_offline_dpkg_install_retains_verification_and_fallback(self):
        checked = [
            (JOBS["linux"], "Install Ninja, ccache, lld, ethtool and libpcap", "dpkg -s ninja-build ccache lld ethtool"),
            (JOBS["linux-tsan"], "Install Ninja, ccache, lld, ethtool and libpcap", "dpkg -s ninja-build ccache lld ethtool"),
            (JOBS["linux-oldest-cmake"], "Install Ninja, ccache, lld, ethtool and libpcap", "dpkg -s ninja-build ccache lld ethtool"),
            (JOBS["gui"], "Install the browser of the end-to-end tests", "playwright install-deps --dry-run"),
            (RELEASE_WORKFLOW["jobs"]["web"], "Install the browser of the unit tests of the GUI parts", "playwright install-deps --dry-run"),
            (RELEASE_WORKFLOW["jobs"]["build-linux"], "Install GCC 12, Ninja and ccache", "dpkg -s g++-12"),
            (RELEASE_WORKFLOW["jobs"]["package-linux"], "Install GCC 12, Ninja and ccache", "dpkg -s g++-12"),
            (BUILD_DEPS_GRPC_WORKFLOW["jobs"]["build-linux"], "Install GCC 12 and Ninja", "dpkg -s g++-12"),
        ]
        for job, step_name, verify_marker in checked:
            step = next(s for s in job["steps"] if s.get("name") == step_name)
            script = step["run"]
            self.assertIn("NEEDRESTART_SUSPEND=1", script, step_name)
            self.assertIn("DEBIAN_FRONTEND=noninteractive", script, step_name)
            self.assertIn("dpkg -i --no-triggers", script, step_name)
            self.assertIn("ldconfig", script, step_name)
            self.assertIn(verify_marker, script, step_name)
            if "playwright" in verify_marker:
                self.assertIn("--auto-deconfigure", script, step_name)
                self.assertIn("fc-cache", script, step_name)
                self.assertIn("npx playwright install-deps chromium", script, step_name)
            else:
                self.assertIn("apt-get install -f", script, step_name)

    def test_web_node_modules_cached_consistently_in_ci_and_release(self):
        expected_key = (
            "node-modules-${{ runner.os }}-${{ runner.arch }}-"
            "${{ steps.setup-node.outputs.node-version }}-"
            "${{ hashFiles('gui/web/package-lock.json') }}"
        )
        for name, job, expect_docs_guard in (
            ("ci:gui", JOBS["gui"], False),
            ("ci:gui-server", JOBS["gui-server"], True),
            ("release:web", RELEASE_WORKFLOW["jobs"]["web"], False),
        ):
            steps = job["steps"]
            setup_node = next(s for s in steps if str(s.get("uses", "")).startswith("actions/setup-node@"))
            self.assertEqual(setup_node.get("id"), "setup-node", name)
            self.assertNotIn("cache", setup_node.get("with") or {}, name)

            nm_cache = next(s for s in steps if s.get("id") == "web-node-modules")
            self.assertEqual(nm_cache["with"]["path"], "gui/web/node_modules", name)
            self.assertEqual(nm_cache["with"]["key"], expected_key, name)

            install = next(s for s in steps if s.get("name") == "Install the packages")
            if expect_docs_guard:
                self.assertEqual(setup_node.get("if"), "needs.changes.outputs.docs_only != 'true'", name)
                self.assertEqual(nm_cache.get("if"), "needs.changes.outputs.docs_only != 'true'", name)
                self.assertEqual(
                    install["if"],
                    "needs.changes.outputs.docs_only != 'true' && steps.web-node-modules.outputs.cache-hit != 'true'",
                    name,
                )
            else:
                self.assertEqual(install["if"], "steps.web-node-modules.outputs.cache-hit != 'true'", name)

    def test_gui_contract_runs_once_in_gui_server_and_gui_jobs_log_cpu(self):
        gui_steps = JOBS["gui"]["steps"]
        screen_step = next(s for s in gui_steps if s.get("name") == "Screen and examples")
        self.assertIn("--skip-server", screen_step["run"])
        self.assertIn("--skip-contract", screen_step["run"])
        runner_img = next(s for s in gui_steps if s.get("id") == "runner-img")
        self.assertIn("lscpu", runner_img["run"])
        self.assertIn("runner-cpu:", runner_img["run"])

        server_step = next(s for s in JOBS["gui-server"]["steps"] if s.get("name") == "Server")
        build_c_abi_step = next(
            s for s in JOBS["gui-server"]["steps"] if s.get("name") == "Build standalone CAN log C ABI"
        )
        self.assertIn("cmake -S libs/can_log -B build/can-log-c", build_c_abi_step["run"])
        self.assertLess(
            JOBS["gui-server"]["steps"].index(build_c_abi_step),
            JOBS["gui-server"]["steps"].index(server_step),
        )
        self.assertEqual(server_step["env"]["DOCS_ONLY"], "${{ needs.changes.outputs.docs_only }}")
        self.assertIn("--skip-web", server_step["run"])
        self.assertIn("--with-contract", server_step["run"])
        self.assertIn('if [ "$DOCS_ONLY" != "true" ]; then', server_step["run"])
        self.assertIn("lscpu", server_step["run"])
        self.assertIn("runner-cpu:", server_step["run"])

        pw_cfg = (ROOT / "gui" / "web" / "playwright.config.ts").read_text(encoding="utf-8")
        self.assertRegex(pw_cfg, r"process\.env\['CI'\]\s*\?\s*3\b")

        gui_steps = JOBS["gui"]["steps"]
        fixture_cache = next(s for s in gui_steps if s.get("id") == "consumer-fixture-modules")
        self.assertEqual(
            fixture_cache["with"]["key"],
            "consumer-fixtures-${{ runner.os }}-${{ runner.arch }}-"
            "${{ steps.setup-node.outputs.node-version }}-"
            "${{ hashFiles('gui/client/fixtures/**/package-lock.json') }}",
        )
        for rel_nm in (
            "gui/client/fixtures/react/v18/node_modules",
            "gui/client/fixtures/react/v19/node_modules",
            "gui/client/fixtures/vue/node_modules",
            "gui/client/fixtures/svelte/node_modules",
        ):
            self.assertIn(rel_nm, fixture_cache["with"]["path"])
        fixture_install = next(s for s in gui_steps if s.get("name") == "Install consumer fixture packages")
        self.assertIn("steps.consumer-fixture-modules.outputs.cache-hit != 'true'", fixture_install["if"])

        wb_cache = next(s for s in gui_steps if s.get("id") == "workbench-node-modules")
        self.assertEqual(wb_cache["if"], "needs.changes.outputs.docs_only != 'true'")
        self.assertEqual(wb_cache["with"]["path"], "gui/web/workbench/node_modules")
        self.assertEqual(
            wb_cache["with"]["key"],
            "workbench-node-modules-${{ runner.os }}-${{ runner.arch }}-"
            "${{ steps.setup-node.outputs.node-version }}-"
            "${{ hashFiles('gui/web/workbench/package-lock.json') }}",
        )
        wb_install = next(s for s in gui_steps if s.get("name") == "Install the packages of the Workbench")
        self.assertEqual(
            wb_install["if"],
            "needs.changes.outputs.docs_only != 'true' && steps.workbench-node-modules.outputs.cache-hit != 'true'",
        )

    def test_ci_sanitizers_use_o1_g1_and_tsan_warns_on_pr_failure(self):
        linux_run = next(s for s in JOBS["linux"]["steps"] if s.get("name") == "Configure, build and test")["run"]
        self.assertIn("linux-clang-asan)", linux_run)
        self.assertIn('-DCMAKE_C_FLAGS_DEBUG=-O1 -g1', linux_run)
        self.assertIn('-DCMAKE_CXX_FLAGS_DEBUG=-O1 -g1', linux_run)
        self.assertIn('--cmake-arg=-DCMAKE_EXE_LINKER_FLAGS=-fuse-ld=lld', linux_run)
        self.assertIn('--cmake-arg="-DCMAKE_SHARED_LINKER_FLAGS=-fuse-ld=lld -Wl,--undefined-version"', linux_run)

        tsan_steps = JOBS["linux-tsan"]["steps"]
        tsan_run = next(s for s in tsan_steps if s.get("name") == "Configure, build and test")["run"]
        self.assertIn('-DCMAKE_C_FLAGS_DEBUG=-O1 -g1', tsan_run)
        self.assertIn('-DCMAKE_CXX_FLAGS_DEBUG=-O1 -g1', tsan_run)
        self.assertIn('--cmake-arg=-DCMAKE_EXE_LINKER_FLAGS=-fuse-ld=lld', tsan_run)
        self.assertIn('--cmake-arg="-DCMAKE_SHARED_LINKER_FLAGS=-fuse-ld=lld -Wl,--undefined-version"', tsan_run)

        warn = next(s for s in tsan_steps if s.get("name") == "Warn on PR TSan failure")
        self.assertEqual(warn["if"], "failure() && github.event_name == 'pull_request'")
        self.assertIn("::warning::linux-clang-tsan failed", warn["run"])
        self.assertIn("GITHUB_STEP_SUMMARY", warn["run"])

    def test_apt_linux_tools_cache_key_and_lld_consistent_across_linux_jobs(self):
        expected_key = "apt-linux-tools-v2-ubuntu2404-${{ steps.runner-img.outputs.version }}"
        for job_name in ("linux", "linux-tsan", "linux-oldest-cmake"):
            steps = JOBS[job_name]["steps"]
            cache = next(s for s in steps if s.get("id") == "apt-tools")
            self.assertEqual(cache["with"]["path"], "~/.cache/apt-debs/linux-tools", job_name)
            self.assertEqual(cache["with"]["key"], expected_key, job_name)
            install = next(s for s in steps if s.get("name") == "Install Ninja, ccache, lld, ethtool and libpcap")
            script = install["run"]
            self.assertIn("dpkg -s ninja-build ccache lld ethtool", script, job_name)
            self.assertIn("ninja-build ccache lld ethtool libpcap0.8", script, job_name)

    def test_python_docs_only_fast_path_and_ctest_filter_wiring(self):
        self.assertEqual(JOBS["changes"]["outputs"]["ctest_filter"], "${{ steps.look.outputs.ctest_filter }}")

        python_job = JOBS["python"]
        needs = python_job.get("needs")
        needs = [needs] if isinstance(needs, str) else list(needs or [])
        self.assertIn("changes", needs)
        py_step = next(s for s in python_job["steps"] if s.get("name") == "Python checks")
        self.assertEqual(
            py_step["env"]["DOCS_ONLY"],
            "${{ github.event_name == 'pull_request' && needs.changes.outputs.docs_only == 'true' }}",
        )
        self.assertIn(".python-version", py_step["run"])
        self.assertIn("--skip-lowest --only schema,template", py_step["run"])
        self.assertIn("--require-can-log", py_step["run"])
        c_abi_step = next(s for s in python_job["steps"] if s.get("name") == "Build standalone CAN log C ABI")
        self.assertIn("cmake -S libs/can_log -B build/can-log-c", c_abi_step["run"])

        draft_step = next(s for s in RELEASE_WORKFLOW["jobs"]["draft"]["steps"] if s.get("name") == "Draft release")
        self.assertIn("GITHUB_REPOSITORY", draft_step["run"])
        self.assertIn("https://github.com/{repo}/{kind}/{tag}/{target}", draft_step["run"])

        for job_name in ("linux", "windows"):
            step = next(s for s in JOBS[job_name]["steps"] if s.get("name") == "Configure, build and test")
            self.assertEqual(step["env"]["CTEST_FILTER"], "${{ needs.changes.outputs.ctest_filter }}", job_name)
            self.assertIn('--tests "$CTEST_FILTER"', step["run"], job_name)
            self.assertIn("-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON", step["run"], job_name)
            # Batching must only be enabled when CTEST_FILTER is empty (in the else branch).
            self.assertRegex(
                step["run"],
                r'if \[ -n "\$CTEST_FILTER" \]; then\s+extra\+=\(--tests "\$CTEST_FILTER"\)\s+else\s+extra\+=\(--cmake-arg=-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON\)\s+fi',
                job_name,
            )

        oldest_step = next(
            s for s in JOBS["linux-oldest-cmake"]["steps"] if s.get("name") == "Configure, build and test"
        )
        self.assertIn("-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON", oldest_step["run"])

        # TSan enables unit test batching ONLY for explicit TSAN_BATCHABLE pure suites; mutex-using
        # unit suites stay per-case in VehicleSilTestHelpers.cmake to keep detect_deadlocks=1 clean.
        tsan_step = next(s for s in JOBS["linux-tsan"]["steps"] if s.get("name") == "Configure, build and test")
        self.assertIn("-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON", tsan_step["run"])
        helpers = (ROOT / "cmake" / "VehicleSilTestHelpers.cmake").read_text(encoding="utf-8")
        self.assertIn("TSAN_BATCHABLE", helpers)
        self.assertIn("_vehicle_sil_tsan_enabled", helpers)

        contract_step = next(
            s for s in JOBS["linux"]["steps"] if s.get("name") == "The GUI's Events v4 contract against this launcher"
        )
        self.assertIn("needs.changes.outputs.ctest_filter == ''", contract_step["if"])
        self.assertIn("test_real_launcher_events_v4_contract_and_stub_parity", contract_step["run"])

    def test_ccache_maxsize_and_age_eviction_policy(self):
        self.assertIn("matrix.preset == 'linux-clang-asan' && '700M'", JOBS["linux"]["env"]["CCACHE_MAXSIZE"])
        self.assertEqual(JOBS["linux-tsan"]["env"]["CCACHE_MAXSIZE"], "700M")
        for job_name in ("linux", "linux-tsan", "linux-oldest-cmake", "windows"):
            step = next(s for s in JOBS[job_name]["steps"] if s.get("name") == "Compiler cache statistics and cleanup")
            self.assertIn("ccache --evict-older-than 7d", step["run"], job_name)
            self.assertLess(
                step["run"].index("ccache --evict-older-than 7d"),
                step["run"].index("ccache -c"),
                job_name,
            )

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

    def test_build_deps_grpc_workflow_and_release_ghcr_integration(self):
        on_cfg = BUILD_DEPS_GRPC_WORKFLOW.get("on") or BUILD_DEPS_GRPC_WORKFLOW.get(True)
        self.assertEqual(list(on_cfg.keys()), ["workflow_dispatch"])
        self.assertEqual(BUILD_DEPS_GRPC_WORKFLOW.get("permissions"), {"contents": "read"})

        deps_jobs = BUILD_DEPS_GRPC_WORKFLOW["jobs"]
        self.assertEqual(sorted(deps_jobs.keys()), ["build-linux", "build-windows", "publish"])
        self.assertEqual(deps_jobs["publish"].get("permissions"), {"contents": "read", "packages": "write"})
        self.assertEqual(sorted(deps_jobs["publish"]["needs"]), ["build-linux", "build-windows"])
        self.assertNotIn("permissions", deps_jobs["build-linux"])
        self.assertNotIn("permissions", deps_jobs["build-windows"])

        for wf_name, wf_text in (
            ("build-deps-grpc.yml", BUILD_DEPS_GRPC_TEXT),
            ("release.yml", RELEASE_TEXT),
        ):
            for line in wf_text.splitlines():
                m = re.search(r"^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?", line)
                if m:
                    ref, comment = m.group(1), m.group(2)
                    self.assertRegex(ref, r"@[0-9a-f]{40}$", f"unpinned action in {wf_name}: {line}")
                    self.assertIsNotNone(comment, f"missing version comment on action in {wf_name}: {line}")
                    self.assertRegex(comment, r"^v\d+\.\d+\.\d+$", f"{wf_name}: {line}")

        for plat_job, expected_flag in (
            ("build-linux", "-DgRPC_USE_SYSTEMD=OFF"),
            ("build-windows", "-DOPENSSL_NO_ASM=ON"),
        ):
            steps = deps_jobs[plat_job]["steps"]
            build_step = next(s for s in steps if s.get("name") == "Build, install, verify, and archive static gRPC")
            script = build_step["run"]
            for required in (
                "-DBUILD_SHARED_LIBS=OFF",
                "-Dprotobuf_BUILD_SHARED_LIBS=OFF",
                "-DgRPC_INSTALL=ON",
                "-DABSL_ENABLE_INSTALL=ON",
                "-DSKIP_INSTALL_ALL=ON",
                "-DgRPC_ZLIB_PROVIDER=module",
                "stage_grpc_licenses_from_source",
                expected_flag,
            ):
                self.assertIn(required, script, f"{plat_job}: missing {required}")
            if plat_job == "build-linux":
                self.assertIn("LINUX_SYSTEM_LIBRARIES", script)
            else:
                self.assertIn("cygpath -w", script)

        push_step = next(s for s in deps_jobs["publish"]["steps"] if s.get("name") == "Push OCI artifacts to GHCR")
        self.assertIn("ghcr.io/${owner}/vehicle-sil-deps:grpc-${GRPC_VERSION}-${plat}", push_step["run"])

        rjobs = RELEASE_WORKFLOW["jobs"]
        for builder, plat, expect_bash in (
            ("build-linux", "linux-x86_64", False),
            ("build-windows", "windows-x86_64", True),
        ):
            self.assertEqual(rjobs[builder].get("permissions"), {"contents": "read", "packages": "read"}, builder)
            steps = rjobs[builder]["steps"]
            pull_step = next(s for s in steps if s.get("id") == "grpc-prebuild")
            if expect_bash:
                self.assertEqual(pull_step.get("shell"), "bash")
                self.assertIn("cygpath -m", pull_step["run"])
            self.assertIn(f"vehicle-sil-deps:grpc-${{grpc_ver}}-{plat}", pull_step["run"])
            self.assertIn("oras pull", pull_step["run"])
            self.assertIn("if tar -xzf", pull_step["run"])
            self.assertIn("falling back to FetchContent", pull_step["run"])
            build_step = next(s for s in steps if s.get("name") == "Build tools binaries")
            self.assertEqual(build_step["env"]["GRPC_PREFIX"], "${{ steps.grpc-prebuild.outputs.prefix }}")
            self.assertIn("--grpc-prefix", build_step["run"])


@unittest.skipIf(
    BASH is None or any(shutil.which(cmd) is None for cmd in ("grep", "tee")),
    "bash, grep and tee are needed to run the `changes` job script",
)
class ChangesTruthTable(unittest.TestCase):
    """Runs the bash script of the `changes` job against each change category and event."""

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
                return subprocess.run(
                    [BASH, "-c", runner, "bash", chunk_id],
                    env=env,
                    capture_output=True,
                    text=True,
                )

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
                out_path = tmp_path / f"out_{idx}.txt"
                lines = [line.strip() for line in out_path.read_text(encoding="utf-8").splitlines() if "=" in line]
                results.append(dict(line.split("=", 1) for line in lines))
        return results

    def evaluate(self, event: str, files: list[str]) -> dict[str, str]:
        return self.evaluate_many([(event, files)])[0]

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
        cases = [
            # (description, event, files, expected outputs — ctest_filter defaults to "")
            (
                "pure docs / CHANGELOG",
                "pull_request",
                ["CHANGELOG.md", "README.md", "docs/architecture.md", "docs/ja/architecture.md", "template/README.md"],
                {"docs_only": "true", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "C++-tested reference docs",
                "pull_request",
                ["docs/simulation-config.md", "docs/scenario.md", "docs/ecu-executable.md", "docs/j1939-guide.md"],
                {"docs_only": "true", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": debug},
            ),
            (
                "control-server-tested guides",
                "pull_request",
                ["docs/howto/first-ecu.md", "docs/howto/operate-signals.md"],
                {"docs_only": "true", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": std},
            ),
            (
                "GUI manual (docs/gui.md) runs gui-server and timeline test",
                "pull_request",
                ["docs/gui.md", "docs/ja/gui.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "true", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI custom-screen manual (docs/gui-custom-screen.md) runs gui-server and timeline test",
                "pull_request",
                ["docs/gui-custom-screen.md", "docs/ja/gui-custom-screen.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "true", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI sample-screens doc (docs/gui-screens.md) skips gui and gui-server",
                "pull_request",
                ["docs/gui-screens.md", "docs/ja/gui-screens.md"],
                {"docs_only": "true", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI protocol README runs gui-server and format check",
                "pull_request",
                ["gui/protocol/README.md", "gui/protocol/README.ja.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "true", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI web README runs format check only",
                "pull_request",
                ["gui/web/README.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI starter and client READMEs run pack:client",
                "pull_request",
                ["examples/gui_starter/README.md", "gui/client/README.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "true", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "pure frontend (gui/web, gui/client, gui/timeline, examples/gui_*) skips C++ and Windows",
                "pull_request",
                ["gui/web/src/app/design/designer.ts", "gui/timeline/src/element.ts", "examples/gui_client/run.mjs"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "frontend constant files (client.ts, server.ts, speed-picker.ts, run-page.ts) skip C++ and Windows",
                "pull_request",
                [
                    "gui/client/src/client.ts",
                    "gui/client/src/protocol/server.ts",
                    "gui/web/src/app/run/speed-picker.ts",
                    "gui/web/src/app/run/run-page.ts",
                ],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI client protocol fixtures skip C++ and Windows",
                "pull_request",
                ["gui/client/src/testing/protocol-fixtures.ts"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "empty pull request diff falls back to full matrix",
                "pull_request",
                [],
                {"docs_only": "false", "full": "true", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_pr},
            ),
            (
                "mixed docs_only: GUI manual + control-server-tested guide",
                "pull_request",
                ["docs/gui.md", "docs/howto/first-ecu.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "true", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": std},
            ),
            (
                "mixed docs_only: GUI manual + GUI starter README",
                "pull_request",
                ["docs/gui.md", "examples/gui_starter/README.md"],
                {"docs_only": "true", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "true", "gui_pack_docs": "true", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "GUI server fast path runs scoped linux-gcc-control alongside gui and gui-server",
                "pull_request",
                ["gui/server/src/vehicle_sil_gui/server.py"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false",
                 "presets": control, "ctest_filter": gui_server_filter},
            ),
            (
                "dashboard.schema.json fast path runs scoped linux-gcc-control alongside gui and gui-server",
                "pull_request",
                ["gui/protocol/dashboard.schema.json"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false",
                 "presets": control, "ctest_filter": gui_server_filter},
            ),
            (
                "GUI server + frontend file stays on scoped linux-gcc-control (runs schema.*)",
                "pull_request",
                ["gui/server/src/vehicle_sil_gui/launcher.py", "gui/client/src/client.ts", "docs/gui.md"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false",
                 "presets": control, "ctest_filter": gui_server_filter},
            ),
            (
                "GUI server + C++-tested reference doc falls back to full debug and control",
                "pull_request",
                ["gui/server/src/vehicle_sil_gui/server.py", "docs/simulation-config.md"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": std},
            ),
            (
                "GUI server + control-server-tested guide falls back to full debug and control",
                "pull_request",
                ["gui/server/src/vehicle_sil_gui/server.py", "docs/howto/first-ecu.md"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": std},
            ),
            (
                "pure non-GUI scripts and script tests run python plus configure-only Windows scripts/template.get_tools",
                "pull_request",
                ["scripts/package.py", "scripts/hotspots.py", "tests/scripts/test_package.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": "[]", "ctest_filter": scripts_filter},
            ),
            (
                "scripts/verify.py escalates to linux-gcc-debug and full Windows build to exercise live configure/build",
                "pull_request",
                ["scripts/verify.py", "tests/scripts/test_verify.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": scripts_filter},
            ),
            (
                "pure scripts/_package/*.py internal modules use the non-GUI scripts fast path",
                "pull_request",
                ["scripts/_package/__init__.py", "scripts/_package/version.py", "scripts/_package/tools.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": "[]", "ctest_filter": scripts_filter},
            ),
            (
                "scripts/_package/*.py mixed with C++ skips gui/gui-server and runs full C++",
                "pull_request",
                ["scripts/_package/deps.py", "libs/launch/src/run.cpp"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "unlisted scripts/_other/*.py does not match non_gui_scripts fast path",
                "pull_request",
                ["scripts/_other/helper.py"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "pure scripts/trace-report.py also runs launch_run.trace_files",
                "pull_request",
                ["scripts/trace-report.py", "tests/scripts/test_trace_report.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": trace_scripts_filter},
            ),
            (
                "pure scripts/benchmark-vtime.py also runs benchmark.smoke_determinism",
                "pull_request",
                ["scripts/benchmark-vtime.py", "tests/scripts/test_benchmark_vtime.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": bench_scripts_filter},
            ),
            (
                "pure scripts/_benchmark_vtime/*.py uses non-GUI fast path and runs benchmark.smoke_determinism",
                "pull_request",
                ["scripts/_benchmark_vtime/__init__.py", "scripts/_benchmark_vtime/verification.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": bench_scripts_filter},
            ),
            (
                "scripts/trace-report.py + scripts/_benchmark_vtime/*.py composes both smoke filters",
                "pull_request",
                ["scripts/trace-report.py", "scripts/_benchmark_vtime/report.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": both_scripts_filter},
            ),
            (
                "scripts/_benchmark_vtime/*.py mixed with C++ skips gui/gui-server and runs full C++",
                "pull_request",
                ["scripts/_benchmark_vtime/provenance.py", "libs/launch/src/run.cpp"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "nested scripts/_benchmark_vtime/sub/*.py does not match non_gui_scripts fast path",
                "pull_request",
                ["scripts/_benchmark_vtime/sub/nested.py"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "both trace-report.py and benchmark-vtime.py compose both smoke filters",
                "pull_request",
                ["scripts/trace-report.py", "scripts/benchmark-vtime.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": debug, "ctest_filter": both_scripts_filter},
            ),
            (
                "GUI-related and shared scripts still run gui, gui-server, debug, control, tsan and Windows",
                "pull_request",
                ["scripts/verify-gui.py", "scripts/verify-web.py", "scripts/web_i18n.py",
                 "scripts/busy_machine.py", "scripts/run-gui.py", "scripts/verify_common.py", "scripts/job_summary.py"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "pure .agents/scripts/*.py uses non-GUI scripts fast path (runs python + configure-only Windows scripts.*)",
                "pull_request",
                [".agents/scripts/swarm-telemetry.py", "tests/scripts/test_check_repo_rules.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "true",
                 "presets": "[]", "ctest_filter": scripts_filter},
            ),
            (
                ".agents/scripts/*.py mixed with .agents/*.md runs Linux + Windows (no Windows skip)",
                "pull_request",
                [".agents/scripts/swarm-telemetry.py", ".agents/rules/swarm.md", "tests/scripts/test_check_repo_rules.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "repo-rules markdown files (.agents/*.md, AGENTS.md, CLAUDE.md, skills/*/SKILL.md) stay docs_only (checked by python)",
                "pull_request",
                [
                    ".agents/rules/swarm.md",
                    ".agents/plugins/challenger/agents/challenger.md",
                    "AGENTS.md",
                    "CLAUDE.md",
                    "skills/vehicle-sil-debug/SKILL.md",
                ],
                {"docs_only": "true", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                ".claude/skills symlink path is non-md and runs Windows + Linux",
                "pull_request",
                [".claude/skills/run-challenge"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "non-GUI script mixed with C++ skips gui/gui-server and runs full C++",
                "pull_request",
                ["scripts/package.py", "libs/launch/src/run.cpp"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "C++ libraries, bridges, tools and tests skip gui and gui-server",
                "pull_request",
                ["libs/launch/src/run.cpp", "tests/launch/test_run.cpp", "bridges/ethernet/main.cpp"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "examples/ecu_main dashboard and panels run gui-server alongside C++",
                "pull_request",
                ["examples/ecu_main/simulation.dashboard.yaml", "examples/ecu_main/panels/rpm-bar.js"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "libs/can_log C++ changes run gui-server alongside C++, tsan and Windows without Playwright gui",
                "pull_request",
                ["libs/can_log/src/can_log.cpp", "libs/can_log/src/c_api.cpp"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "standalone CAN log C ABI inputs (can_codec, json, j1939 codec.hpp, sim_time.hpp) run gui-server without Playwright gui",
                "pull_request",
                [
                    "libs/can_codec/src/decoder.cpp",
                    "libs/json/include/vehicle_sil/json/json_reader.hpp",
                    "libs/j1939/codec/include/vehicle_sil/j1939/codec.hpp",
                    "libs/core/include/vehicle_sil/core/sim_time.hpp",
                ],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "libs/can_codec/CMakeLists.txt runs full C++ matrix plus gui-server without Playwright gui",
                "pull_request",
                ["libs/can_codec/CMakeLists.txt"],
                {"docs_only": "false", "full": "true", "gui": "false", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_pr},
            ),
            (
                "tests/can_log/corpus_prefix_match.json triggers gui and gui-server alongside C++, tsan and Windows",
                "pull_request",
                ["tests/can_log/corpus_prefix_match.json"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "schema/timeline.schema.json triggers gui-server (--with-contract) alongside C++, tsan and Windows without Playwright gui",
                "pull_request",
                ["schema/timeline.schema.json"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "non-GUI JSON Schemas in schema/ skip gui and gui-server",
                "pull_request",
                ["schema/scenario.schema.json"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "schema/simulation.schema.json triggers gui and gui-server alongside C++, tsan and Windows",
                "pull_request",
                ["schema/simulation.schema.json"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "schema/run-request.schema.json triggers gui and gui-server alongside C++, tsan and Windows",
                "pull_request",
                ["schema/run-request.schema.json"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "schema/shared-constants.json triggers gui and gui-server alongside C++, tsan and Windows",
                "pull_request",
                ["schema/shared-constants.json"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "proto, python and scripts run C++, Windows, gui and gui-server",
                "pull_request",
                ["proto/vehicle_sil/control/v1/control.proto", "python/vehicle_sil_control/client.py", "scripts/verify.py"],
                {"docs_only": "false", "full": "false", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": std},
            ),
            (
                "tools/knowledge/ runs python only",
                "pull_request",
                ["tools/knowledge/shared_edit.py", "tools/knowledge/test_shared_edit.py"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "tools/knowledge/ templates (.md) are not docs_only so full knowledge Python tests still run",
                "pull_request",
                ["tools/knowledge/templates/STATE.md"],
                {"docs_only": "false", "full": "false", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "false", "windows": "false", "presets": "[]"},
            ),
            (
                "build files inside tools/knowledge/ or gui/ still force full C++ matrix (full=true override)",
                "pull_request",
                ["tools/knowledge/CMakeLists.txt"],
                {"docs_only": "false", "full": "true", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_pr},
            ),
            (
                "CMakeLists.txt, cmake/, CMakePresets.json, patches/, external/, .gitmodules run full C++ matrix",
                "pull_request",
                ["CMakeLists.txt", "cmake/VehicleSilHelpers.cmake", ".gitmodules"],
                {"docs_only": "false", "full": "true", "gui": "false", "gui_server": "false",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_pr},
            ),
            (
                ".github/workflows/ci.yml runs full C++ matrix, gui and gui-server",
                "pull_request",
                [".github/workflows/ci.yml"],
                {"docs_only": "false", "full": "true", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_pr},
            ),
            (
                "push to main always runs full matrix including linux-clang-asan",
                "push",
                ["CHANGELOG.md"],
                {"docs_only": "false", "full": "true", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_main},
            ),
            (
                "workflow_dispatch runs full matrix including linux-clang-asan",
                "workflow_dispatch",
                [],
                {"docs_only": "false", "full": "true", "gui": "true", "gui_server": "true",
                 "gui_docs": "false", "gui_pack_docs": "false", "tsan": "true", "windows": "true", "presets": full_main},
            ),
        ]
        actuals = self.evaluate_many([(event, files) for _, event, files, _ in cases])
        for (description, event, _files, expected), actual in zip(cases, actuals, strict=True):
            with self.subTest(description=description, event=event):
                self.assertEqual(actual, {"ctest_filter": "", **expected}, description)
                # Invariant: whenever the full `gui` job runs (docs_only != true), `gui-server` MUST also run
                # because `gui` passes --skip-contract and relies on `gui-server` running --with-contract.
                if actual["docs_only"] != "true" and actual["gui"] == "true":
                    self.assertEqual(
                        actual["gui_server"],
                        "true",
                        f"{description}: gui runs with --skip-contract while gui_server is false (would drop contract)",
                    )
                if actual["tsan"] == "true":
                    self.assertEqual(
                        actual["ctest_filter"],
                        "",
                        f"{description}: tsan=true must not coexist with a narrowed ctest_filter",
                    )
                if actual["ctest_filter"]:
                    self.assertTrue(
                        actual["presets"] != "[]" or actual["windows"] == "true",
                        f"{description}: non-empty ctest_filter without linux or windows jobs",
                    )

    def test_contract_sensitive_changes_always_run_gui_server_non_docs_only(self):
        # Every file category that can affect OpenAPI/WS schemas, protocol examples, or client contract checks must
        # route through gui-server with docs_only=false so `verify-gui.py --skip-web --with-contract` always runs.
        contract_paths = [
            "gui/server/src/vehicle_sil_gui/openapi.py",
            "gui/server/src/vehicle_sil_gui/contracts/ws.py",
            "gui/server/tests/test_protocol_examples.py",
            "gui/client/src/protocol-contract.spec.ts",
            "gui/client/src/protocol/server-http.ts",
            "gui/client/src/testing/protocol-fixtures.ts",
            "gui/client/vitest.contract.config.mjs",
            "gui/protocol/dashboard.schema.json",
            "gui/web/package.json",
            "gui/web/package-lock.json",
            "schema/simulation.schema.json",
            "schema/run-request.schema.json",
            "schema/shared-constants.json",
            "schema/timeline.schema.json",
            "tests/can_log/corpus_prefix_match.json",
            "examples/ecu_main/simulation.dashboard.yaml",
            "examples/ecu_main/panels/rpm-bar.js",
            "scripts/verify-gui.py",
        ]
        actuals = self.evaluate_many([("pull_request", [path]) for path in contract_paths])
        for path, actual in zip(contract_paths, actuals, strict=True):
            with self.subTest(path=path):
                self.assertEqual(actual["docs_only"], "false", f"{path} must not be classified docs_only")
                self.assertEqual(actual["gui_server"], "true", f"{path} must run gui-server (--with-contract)")

    def test_standalone_can_log_c_abi_dependencies_always_trigger_gui_server(self):
        # `gui-server` builds `cmake -S libs/can_log -B build/can-log-c` and runs CAN log/codec server tests
        # against the resulting library. Every C++ source, header, and CMakeLists in its standalone transitive
        # include closure must trigger gui-server on pull requests.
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
        allowed_suffixes = {".c", ".cc", ".cpp", ".h", ".hpp", ".ver", ".txt"}
        queue = [p for p in seed_files if p.is_file() and p.suffix in allowed_suffixes]
        include_re = re.compile(r'^\s*#\s*include\s+"(vehicle_sil/[^"]+)"', re.MULTILINE)
        while queue:
            cur = queue.pop()
            rel = cur.relative_to(ROOT).as_posix()
            if rel in closure:
                continue
            closure.add(rel)
            text = cur.read_text(encoding="utf-8", errors="replace")
            for header in include_re.findall(text):
                resolved = next((inc / header for inc in include_roots if (inc / header).is_file()), None)
                self.assertIsNotNone(resolved, f"unresolved standalone CAN log include {header!r} from {rel}")
                assert resolved is not None
                queue.append(resolved)

        paths = sorted(closure)
        self.assertGreaterEqual(len(paths), 25)
        actuals = self.evaluate_many([("pull_request", [p]) for p in paths])
        for rel, actual in zip(paths, actuals, strict=True):
            with self.subTest(path=rel):
                self.assertEqual(actual["docs_only"], "false", rel)
                self.assertEqual(actual["gui_server"], "true", f"{rel} is compiled by gui-server's standalone C ABI")

    def test_gui_client_and_web_external_imports_trigger_gui(self):
        # Any non-contract test under gui/client/src/ that imports a file outside gui/ (e.g. a shared JSON corpus
        # under tests/ or schema/) must trigger both `gui` and `gui-server`.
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
        actuals = self.evaluate_many([("pull_request", [p]) for p in sorted(external_refs)])
        for rel, actual in zip(sorted(external_refs), actuals, strict=True):
            with self.subTest(path=rel):
                self.assertEqual(actual["gui"], "true", f"{rel} is imported by gui/client specs and must trigger gui")
                self.assertEqual(actual["gui_server"], "true", f"{rel} must also trigger gui-server")

    def test_changes_pairwise_monotonicity_and_filter_consistency(self):
        # Combining any two change categories in one PR must never drop a job required by either file alone,
        # narrow an unfiltered preset run into a ctest_filter, or break the gui/gui-server/tsan invariants.
        import itertools

        reps = [
            "AGENTS.md",
            ".agents/scripts/swarm-telemetry.py",
            ".github/agents/challenger.agent.md",
            ".github/workflows/ci.yml",
            "CMakeLists.txt",
            "docs/simulation-config.md",
            "docs/howto/first-ecu.md",
            "docs/gui.md",
            "docs/gui-custom-screen.md",
            "docs/gui-screens.md",
            "docs/images/gui-variables.png",
            "gui/protocol/README.md",
            "gui/protocol/dashboard.schema.json",
            "gui/web/src/app/app.ts",
            "gui/client/README.md",
            "gui/server/src/vehicle_sil_gui/server.py",
            "examples/gui_starter/README.md",
            "libs/launch/src/run.cpp",
            "libs/can_codec/src/decoder.cpp",
            "schema/timeline.schema.json",
            "tests/can_log/corpus_prefix_match.json",
            "scripts/trace-report.py",
            "scripts/benchmark-vtime.py",
            "scripts/verify.py",
            "scripts/verify-gui.py",
            "tools/knowledge/shared_edit.py",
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
                "tsan": d["tsan"] == "true",
                "oldest_cmake": d["docs_only"] != "true" and d["full"] == "true",
                "presets": set(json.loads(d["presets"])),
                "ctest_filter": d["ctest_filter"],
            }

        for (a, b), dab in zip(pairs, results[len(reps) :], strict=True):
            ea, eb, eab = eff(single[a]), eff(single[b]), eff(dab)
            for key in (
                "gui_full",
                "gui_any",
                "gui_server_full",
                "gui_server_any",
                "gui_docs",
                "gui_pack",
                "windows",
                "tsan",
                "oldest_cmake",
            ):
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
        win_step = next(s for s in JOBS["windows"]["steps"] if s.get("name") == "Configure, build and test")
        self.assertEqual(win_step["env"]["PRESETS"], "${{ needs.changes.outputs.presets }}")
        win_run = win_step["run"]
        self.assertIn("CTEST_FILTER\" = '^(scripts\\.|template\\.get_tools$)' ] && [ \"$PRESETS\" = '[]' ]", win_run)
        self.assertIn("cmake --preset windows-mingw-release", win_run)
        self.assertIn("extra+=(--no-build)", win_run)


if __name__ == "__main__":
    unittest.main()
