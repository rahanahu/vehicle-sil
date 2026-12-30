#!/usr/bin/env python3
"""Check the Python code with uv on the lowest supported Python and on the pinned one, and print a short summary.

For each Python version (default: 3.11, the lowest that pyproject.toml allows, and the one in
.python-version) it makes an environment from uv.lock in build/python-envs/<version> and runs what
needs no C++ build:

  sync     uv sync --locked (fails when uv.lock does not match pyproject.toml)
  syntax   compiles every tracked *.py file
  codegen  tools/j1939_codegen/test_j1939_codegen.py
  knowledge tools/knowledge: the tests of shared_edit.py and init_local.py (POSIX only)
  template tests/template/test_get_tools.py (the template's get_tools.py, scripts/package.py template and version,
           with archives made there, no network)
  schema   tests/schema/test_schemas.py: the JSON Schemas of schema/ against the examples and the documents (the
           part that needs no launcher; CTest runs all of it, as schema.files_and_launcher)
  scripts  scripts/*.py --help, tests/scripts/test_run_gui.py (scripts/run-gui.py),
           tests/scripts/test_doctor.py (scripts/doctor.py),
           tests/scripts/test_job_summary.py (scripts/job_summary.py), tests/scripts/test_check_docs.py
           (scripts/check-docs.py), tests/scripts/test_check_commits.py (scripts/check-commits.py),
           tests/scripts/test_ci_ccache_oci.py (compiler snapshots and publication),
           tests/scripts/test_ci_msys2.py (scripts/ci_msys2.py and the MSYS2 workflow),
           tests/scripts/test_ci_workflow.py (.github/workflows/ci.yml),
           tests/scripts/test_ci_cache_policy.py (scripts/ci_cache_policy.py), tests/scripts/test_verify.py
           (scripts/verify.py), tests/scripts/test_verify_web.py (scripts/verify-web.py),
           tests/scripts/test_verify_common.py (scripts/verify_common.py),
           tests/scripts/test_hotspots.py (scripts/hotspots.py),
           tests/scripts/test_trace_report.py (scripts/trace-report.py),
           tests/scripts/test_benchmark_vtime.py (scripts/benchmark-vtime.py) and
           tests/scripts/test_package.py (scripts/package.py)
  control  generates the gRPC stubs of the Control API, imports the client and its tests, and runs
           `python -m vehicle_sil_control --help` and the examples of examples/launch_control with
           --help
  gui      imports the GUI server dependencies and runs gui/server/tests/test_contracts.py (fast
           contracts and protocol-parity smoke check; excludes full server and OpenAPI drift tests)
  openapi  checks offline generation and byte-for-byte determinism of openapi.yaml and
           schemas/*.schema.json via `python -m vehicle_sil_gui.openapi --write/--check`
           (locked uv.lock environments only; excluded from 3.11 lowest)

Then, unless --skip-lowest, one more run on 3.11 ("3.11 lowest", build/python-envs/3.11-lowest) with
the lower bounds of pyproject.toml, gui/server/pyproject.toml and python/pyproject.toml instead of uv.lock: its sync step
makes the environment with uv's lowest-direct resolution of the dev group and fails unless every
declared "name>=version" was installed at exactly that version; then codegen, schema, control and
gui as above. So a declared bound is always one that the tests ran with.

The full output of every step goes to build/logs/<tag>-py<version>[-lowest]-<step>.log. The summary
names the failed step, the first lines of its output and the log file.

Exit codes: 0 every run passed, 1 a step failed, 2 usage error (also when uv is not installed).
Requires Python 3.11+ (standard library only) and uv; runs on Linux and in MSYS2 on Windows.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
from pathlib import Path, PurePosixPath

import job_summary
import verify_common

ROOT = verify_common.ROOT
LOG_DIR = verify_common.LOG_DIR
ENV_DIR = ROOT / "build" / "python-envs"
LOWEST = "3.11"
ALL_STEPS = ("syntax", "codegen", "knowledge", "template", "schema", "scripts", "control", "gui", "openapi")
LOWEST_STEPS = ("codegen", "schema", "control", "gui")
DEFAULT_MAX_JOBS = 4
OUTPUT_LINES = 15
LINE_CHARS = 400


def default_jobs() -> int:
    return max(1, min(DEFAULT_MAX_JOBS, os.cpu_count() or 1))


def die_usage(message: str) -> None:
    verify_common.die_usage("verify-python", message)


def pinned_version() -> str | None:
    path = ROOT / ".python-version"
    if not path.is_file():
        return None
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            return line
    return None


def is_cli_script(rel_path: str) -> bool:
    """Return True for tracked scripts/ entrypoints that support --help (excludes internal _* modules/packages)."""
    parts = PurePosixPath(rel_path.replace("\\", "/")).parts
    if len(parts) < 2 or parts[0] != "scripts":
        return False
    return not any(part.startswith("_") for part in parts[1:])


def tracked_python_files() -> list[str]:
    proc = subprocess.run(["git", "-c", "core.quotePath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                           "--", "*.py"], cwd=ROOT,
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode == 0:
        return sorted(p for p in proc.stdout.split("\0") if p and (ROOT / p).is_file())
    # Not a git checkout (a source archive): the directories that hold Python code.
    dirs = ["python", "scripts", "tests", "tools"]
    return sorted(p.relative_to(ROOT).as_posix() for d in dirs for p in (ROOT / d).rglob("*.py"))


def env_python(env: Path) -> Path:
    if os.name == "nt":
        return env / "Scripts" / "python.exe"
    return env / "bin" / "python"


def rel(path: Path) -> str:
    return verify_common.rel(path, ROOT)


def first_lines(log: Path, *, block: str | None = None) -> list[str]:
    """Summarize the authoritative failing command block (or full log fallback) with explicit elision and tail."""
    text = log.read_text(encoding="utf-8", errors="replace") if block is None else block
    non_empty = [ln for ln in text.splitlines() if ln.strip()]
    return verify_common.summarize_failure_lines(
        non_empty,
        head_lines=5,
        tail_lines=OUTPUT_LINES,
        max_marked=5,
        line_chars=LINE_CHARS,
        clip_ellipsis=True,
    )


class Step:
    def __init__(self, log: Path, env: dict[str, str]):
        self.log = log
        self.env = env
        self.file = open(log, "w", encoding="utf-8", errors="replace")
        self.last_failed_block: str | None = None

    def _run_buffered(self, cmd: list[str], cwd: Path = ROOT, env: dict[str, str] | None = None) -> tuple[bool, str]:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            env=self.env if env is None else env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        header = "$ " + " ".join(cmd) + "\n"
        body = proc.stdout or ""
        if body and not body.endswith("\n"):
            body += "\n"
        footer = f"(exit code {proc.returncode})\n" if proc.returncode != 0 else ""
        return proc.returncode == 0, header + body + footer

    def run(self, cmd: list[str], cwd: Path = ROOT, env: dict[str, str] | None = None) -> bool:
        self.file.flush()
        start_byte = self.log.stat().st_size if self.log.exists() else 0
        self.file.write("$ " + " ".join(cmd) + "\n")
        self.file.flush()
        code = subprocess.run(cmd, cwd=cwd, env=self.env if env is None else env, stdout=self.file,
                              stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL).returncode
        if code != 0:
            self.file.write(f"(exit code {code})\n")
            self.file.flush()
            with open(self.log, "rb") as rf:
                rf.seek(start_byte)
                self.last_failed_block = rf.read().decode("utf-8", errors="replace").replace("\r\n", "\n")
        else:
            self.file.flush()
        return code == 0

    def run_parallel(
        self,
        tasks: list[tuple[list[str], Path, dict[str, str] | None]],
        max_workers: int,
    ) -> bool:
        if not tasks:
            return True
        if type(self).run is not _DEFAULT_STEP_RUN or "run" in self.__dict__:
            results_ok: list[bool] = []
            for cmd, cwd, env in tasks:
                if env is not None:
                    results_ok.append(self.run(cmd, cwd=cwd, env=env))
                elif cwd != ROOT:
                    results_ok.append(self.run(cmd, cwd=cwd))
                else:
                    results_ok.append(self.run(cmd))
            return all(results_ok)

        workers = max(1, min(max_workers, len(tasks)))
        if workers == 1:
            results = [self._run_buffered(cmd, cwd, env) for cmd, cwd, env in tasks]
        else:
            pool = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
            try:
                futures = [pool.submit(self._run_buffered, cmd, cwd, env) for cmd, cwd, env in tasks]
                results = [f.result() for f in futures]
            except BaseException:
                pool.shutdown(wait=False, cancel_futures=True)
                raise
            else:
                pool.shutdown(wait=True)

        # Write passing outputs first in deterministic task order, then failing outputs last so
        # first_lines(log) (the tail of the log) always captures a failing command's diagnostics.
        passed = [text for ok, text in results if ok]
        failed = [text for ok, text in results if not ok]
        for chunk in passed + failed:
            self.file.write(chunk)
        self.file.flush()
        if failed:
            self.last_failed_block = failed[-1]
        return not failed

    def note(self, text: str) -> None:
        self.file.write(text + "\n")
        self.file.flush()

    def close(self) -> None:
        self.file.close()


_DEFAULT_STEP_RUN = Step.run


def normalize(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def lower_bounds() -> dict[str, str]:
    """{package: version} of every 'name>=version' requirement in root, gui/server and python pyproject.toml."""
    bounds: dict[str, str] = {}

    def collect(items: list, source: str) -> None:
        for item in items:
            m = re.fullmatch(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*>=\s*([^\s,;]+)\s*", item) if isinstance(item, str) else None
            if m:
                pkg, ver = normalize(m.group(1)), m.group(2)
                if pkg in bounds and bounds[pkg] != ver:
                    raise ValueError(f"conflicting lower bounds for {pkg}: {bounds[pkg]} vs {ver} ({source})")
                bounds[pkg] = ver

    with open(ROOT / "pyproject.toml", "rb") as f:
        for items in tomllib.load(f).get("dependency-groups", {}).values():
            collect(items, "pyproject.toml")
    for rel_path in ("gui/server/pyproject.toml", "python/pyproject.toml"):
        member_pyproject = ROOT / rel_path
        if member_pyproject.is_file():
            with open(member_pyproject, "rb") as f:
                project = tomllib.load(f).get("project", {})
            collect(project.get("dependencies", []), rel_path)
            for items in project.get("optional-dependencies", {}).values():
                collect(items, rel_path)
    return bounds


def installed_versions(python: str, env: dict[str, str]) -> dict[str, str]:
    code = ("import importlib.metadata as m\n"
            "for d in m.distributions():\n"
            "    print(d.metadata['Name'], d.version)\n")
    proc = subprocess.run([python, "-c", code], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return {normalize(n): v for n, v in (ln.split() for ln in proc.stdout.splitlines() if len(ln.split()) == 2)}


def resolve_can_log_lib() -> Path | None:
    """Locate the native vehicle_sil_can_log_c shared library from env or standalone build/can-log-c."""
    env_lib = os.environ.get("VEHICLE_SIL_CAN_LOG_LIB", "").strip()
    if env_lib:
        candidate = Path(env_lib)
        return candidate if candidate.is_file() else None
    lib_name = "vehicle_sil_can_log_c.dll" if os.name == "nt" else "libvehicle_sil_can_log_c.so"
    standalone = ROOT / "build" / "can-log-c" / lib_name
    return standalone if standalone.is_file() else None


def check_version(uv: str, version: str, tag: str, files: list[str],
                  lowest: bool = False,
                  selected: list[str] | None = None,
                  skip_repo_rules: bool = False,
                  jobs: int | None = None) -> tuple[bool, str, list[str], Path | None]:
    """Runs selected steps (or every step) for one Python version. Returns (ok, description, failure lines, failed log).

    With lowest, the environment gets the lower bounds of pyproject.toml (uv's lowest-direct resolution,
    not uv.lock), and the sync step fails unless each declared lower bound is what was installed.
    """
    max_workers = default_jobs() if jobs is None else max(1, jobs)
    name = f"{version}-lowest" if lowest else version
    env_dir = ENV_DIR / name
    python = str(env_python(env_dir))
    stubs = env_dir / "control-stubs"
    env = verify_common.sanitized_python_env(isolate_uv=True)
    env.update({
        "UV_PROJECT_ENVIRONMENT": str(env_dir),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(ROOT / "python"),
        "VEHICLE_SIL_CONTROL_STUBS": str(stubs),
    })
    can_log_lib = resolve_can_log_lib()
    env.pop("VEHICLE_SIL_CAN_LOG_LIB", None)  # only pass to C ABI control tests; scripts tests assert clean env
    resolved: list[str] = []

    def sync(s: Step) -> bool:
        if not lowest:
            return s.run([uv, "sync", "--locked", "--python", version])
        if not (s.run([uv, "venv", "--clear", "--python", version, str(env_dir)])
                and s.run([uv, "pip", "install", "--python", python, "--resolution", "lowest-direct",
                           "--group", "dev"])):
            return False
        try:
            bounds = lower_bounds()
        except ValueError as exc:
            s.note(f"error: {exc}")
            return False
        got = installed_versions(python, env)
        ok = True
        for package, bound in sorted(bounds.items()):
            have = got.get(package)
            resolved.append(f"{package} {have}")
            if have != bound:
                s.note(f"error: pyproject.toml / gui/server/pyproject.toml / python/pyproject.toml declares {package}>={bound}, but the lowest "
                       f"resolution on Python {version} installed {have} (the bound has no usable release there, or "
                       f"another package needs more): the tests never run with {bound}; raise the bound to {have}")
                ok = False
        s.note("lower bounds installed: " + ", ".join(resolved))
        return ok

    def syntax(s: Step) -> bool:
        code = ("import sys\n"
                "for f in sys.argv[1:]:\n"
                "    compile(open(f, 'rb').read(), f, 'exec', dont_inherit=True)\n"
                "print(len(sys.argv) - 1, 'files compiled')\n")
        return s.run([python, "-c", code, *files])

    def codegen(s: Step) -> bool:
        return s.run([python, "tools/j1939_codegen/test_j1939_codegen.py"])

    def knowledge(s: Step) -> bool:
        if os.name != "posix":
            return True  # shared_edit.py locks with fcntl
        return s.run([python, "-m", "unittest", "discover", "-s", "tools/knowledge"])

    def template(s: Step) -> bool:
        return s.run([python, "tests/template/test_get_tools.py"])

    def schema(s: Step) -> bool:
        return s.run([python, "tests/schema/test_schemas.py"])

    def scripts(s: Step) -> bool:
        tasks: list[tuple[list[str], Path, dict[str, str] | None]] = [
            ([python, "tests/scripts/test_hotspots.py"], ROOT, None),
            ([python, "tests/scripts/test_ci_workflow.py"], ROOT, None),
            ([python, "-B", "-S", "tests/scripts/test_ci_ccache_oci.py"], ROOT, None),
            ([python, "tests/scripts/test_package.py"], ROOT, None),
            ([python, "tests/scripts/test_run_gui.py"], ROOT, None),
            ([python, "tests/scripts/test_doctor.py"], ROOT, None),
            ([python, "tests/scripts/test_job_summary.py"], ROOT, None),
            ([python, "tests/scripts/test_check_docs.py"], ROOT, None),
            ([python, "tests/scripts/test_check_commits.py"], ROOT, None),
            ([python, "tests/scripts/test_check_repo_rules.py"], ROOT, None),
            ([python, "-B", "-S", "tests/scripts/test_ci_msys2.py"], ROOT, None),
            ([python, "tests/scripts/test_ci_cache_policy.py"], ROOT, None),
            ([python, "tests/scripts/test_verify.py"], ROOT, None),
            ([python, "tests/scripts/test_verify_web.py"], ROOT, None),
            ([python, "tests/scripts/test_verify_common.py"], ROOT, None),
            ([python, "tests/scripts/test_trace_report.py"], ROOT, None),
            ([python, "tests/scripts/test_benchmark_vtime.py"], ROOT, None),
            ([python, "tests/scripts/test_watch_prs.py"], ROOT, None),
            ([python, "tests/unit/test_timeout_scale.py"], ROOT, None),
        ]
        if not skip_repo_rules:
            tasks.insert(0, ([python, "scripts/check-repo-rules.py"], ROOT, None))
        tasks.extend(([python, p, "--help"], ROOT, None) for p in files if is_cli_script(p))
        return s.run_parallel(tasks, max_workers=max_workers)

    def control(s: Step) -> bool:
        if not s.run([python, "-m", "vehicle_sil_control.generate", "--out", str(stubs)]):
            return False
        can_log_tasks: list[tuple[list[str], Path, dict[str, str] | None]] = []
        if can_log_lib is not None:
            can_log_env = {**env, "VEHICLE_SIL_CAN_LOG_LIB": str(can_log_lib)}
            can_log_tasks = [
                ([python, "-S", "-m", "unittest", "-v", "test_can_log_unit"],
                 ROOT / "tests" / "control_server", can_log_env),
                ([python, "-S", "-m", "unittest", "-v", "test_timeline_canlog_unit"],
                 ROOT / "tests" / "can_log", can_log_env),
                ([python, "-S", "-m", "unittest", "-v", "test_can_export_unit"],
                 ROOT / "tests" / "can_log", can_log_env),
                ([python, "-m", "unittest", "-v", "test_can_codec_unit"],
                 ROOT / "tests" / "can_log", can_log_env),
                ([python, "-m", "unittest", "-v", "test_cli_j1939_codec_unit"],
                 ROOT / "tests" / "can_log", can_log_env),
            ]
        else:
            s.note("skipping C ABI Python tests: VEHICLE_SIL_CAN_LOG_LIB not set and build/can-log-c missing")
        tasks: list[tuple[list[str], Path, dict[str, str] | None]] = [
            ([python, "-m", "unittest", "-v", "test_serve_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_timeline_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_peer_handles_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_control_a6_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_control_a5_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_write_receipt_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_cli_a5_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_cli_live_can_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_sim_time_unit"], ROOT / "tests" / "control_server", None),
            ([python, "-S", "-m", "unittest", "-v", "test_serve_peer_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_startup_preparation_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-m", "unittest", "-v", "test_control_observation_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-S", "-m", "unittest", "-v", "test_timeline_diff_evidence_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-S", "-m", "unittest", "-v", "test_first_cycle_recovery_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-S", "-m", "unittest", "-v", "test_dbc_convert_unit"], ROOT / "tests" / "can_log", None),
            ([python, "-m", "unittest", "-v", "test_codec_yaml_unit"], ROOT / "tests" / "can_log", None),
            ([python, "-m", "unittest", "discover", "-s", "tests/yaml_contract", "-v"], ROOT, None),
            *can_log_tasks,
            ([python, "-S", "-c",
              "import sys, vehicle_sil_control as c, vehicle_sil_control.can_log, "
              "vehicle_sil_control.can_export, vehicle_sil_control._native_can_log, "
              "vehicle_sil_control._timeline_diff, "
              "vehicle_sil_control.can_codec, vehicle_sil_control.dbc_convert, vehicle_sil_control.codec_yaml, "
              "vehicle_sil_control.yaml_contract, vehicle_sil_control.yaml_migrate_check; "
              "from vehicle_sil_control import Serve, RunHandle, ServeError, Launch, LaunchError, control_address, "
              "Timeline, TimelineError, decode_j1939_id, diff_timelines, "
              "CanCodecRegistry, CanCodecError, CanCodecConflictError, CanCodecDbcError, dbc_to_codec_json, "
              "SimTime, ms, ns, s, check_config, CheckResult; "
              "assert 'grpc' not in sys.modules and 'yaml' not in sys.modules "
              "and 'vehicle_sil_control.client' not in sys.modules; "
              "print('stdlib-only ok')"], ROOT, None),
            ([python, "-c", "import vehicle_sil_control as c; c.Control; print('imported', c.__name__)"],
             ROOT, None),
            ([python, "-c",
              "import test_python_client, test_launcher, test_guide_operate_signals, test_serve_unit, "
              "test_serve_peer_unit, test_serve_client, test_startup_preparation_unit, test_control_observation_unit, "
              "test_control_a5_unit, test_control_a6_unit, test_write_receipt_unit, test_peer_handles_unit, test_cli_a5_unit, "
              "test_timeline_unit, test_timeline_diff_evidence_unit, "
              "test_sim_time_unit, test_cli_live_can_unit"],
             ROOT / "tests" / "control_server", None),
            ([python, "-S", "-m", "vehicle_sil_control", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "migrate-check", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "can", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "j1939", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "timeline", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "timeline", "can", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "timeline", "j1939", "--help"], ROOT, None),
            ([python, "-S", "-m", "vehicle_sil_control", "timeline", "export", "--help"], ROOT, None),
            ([python, "-S", "examples/can_export/export_tsv.py", "--help"], ROOT, None),
            ([python, "-S", "examples/first_cycle_recovery/check_first_active_sample.py", "--help"], ROOT, None),
            ([python, "-m", "py_compile", "examples/launch_control/write_and_read.py"], ROOT, None),
            ([python, "examples/launch_control/write_before_start.py", "--help"], ROOT, None),
            ([python, "examples/launch_control/pause_and_step.py", "--help"], ROOT, None),
            ([python, "examples/launch_control/serve_runs.py", "--help"], ROOT, None),
        ]
        return s.run_parallel(tasks, max_workers=max_workers)

    def gui(s: Step) -> bool:
        return all([
            s.run([python, "-c",
                   "import aiohttp, pydantic, yaml; "
                   "import vehicle_sil_gui.contracts, vehicle_sil_gui.server; "
                   "print('gui imports ok', pydantic.__version__)"]),
            s.run([python, "-m", "pytest", "gui/server/tests/test_contracts.py", "-q"]),
        ])

    def openapi(s: Step) -> bool:
        out_dir = env_dir / "gui-protocol"
        shutil.rmtree(out_dir, ignore_errors=True)
        return (
            s.run([python, "-m", "vehicle_sil_gui.openapi", "--write", "--out", str(out_dir)])
            and s.run([python, "-m", "vehicle_sil_gui.openapi", "--check", "--out", str(out_dir)])
        )

    step_map = {
        "syntax": syntax,
        "codegen": codegen,
        "knowledge": knowledge,
        "template": template,
        "schema": schema,
        "scripts": scripts,
        "control": control,
        "gui": gui,
        "openapi": openapi,
    }
    wanted = list(ALL_STEPS) if selected is None else selected
    if lowest:  # the syntax, the template's script and the scripts do not depend on the packages
        wanted = [s for s in wanted if s in LOWEST_STEPS]
    steps = [("sync", sync)] + [(s, step_map[s]) for s in wanted]
    times = []
    for step_name, body in steps:
        log = LOG_DIR / f"{tag}-py{name}-{step_name}.log"
        step = Step(log, env)
        start = time.monotonic()
        try:
            ok = body(step)
        finally:
            step.close()
        times.append(f"{step_name} {time.monotonic() - start:.0f} s")
        if not ok:
            return False, f"FAILED ({step_name})", first_lines(log, block=step.last_failed_block), log
    text = f"ok ({', '.join(times)})"
    if resolved:
        text += "\n  with " + ", ".join(resolved)
    return True, text, [], None


def main() -> int:
    verify_common.reconfigure_stdio()
    pinned = pinned_version()
    parser = argparse.ArgumentParser(
        prog="scripts/verify-python.py",
        description="Check the Python code (J1939 code generator, Control API client, scripts) with uv on "
        "several Python versions and print a short summary; the full output goes to build/logs/. "
        "Exit code 0 if every version passed, 1 if a step failed, 2 on a usage error or without uv.",
        epilog="examples:\n"
        "  scripts/verify-python.py                  # 3.11, .python-version, and 3.11 with the lower bounds\n"
        "  scripts/verify-python.py --skip-lowest    # only the versions of uv.lock\n"
        "  scripts/verify-python.py --only control   # only sync + control (across 3.11, pinned, 3.11 lowest)\n"
        "  scripts/verify-python.py --only scripts   # only sync + scripts (skips 3.11 lowest automatically)\n"
        "  scripts/verify-python.py --python 3.13\n",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--python", action="append", metavar="VERSION",
                        help=f"a Python version to check (repeatable; default: {LOWEST} and .python-version"
                        + (f", {pinned}" if pinned else "") + ")")
    parser.add_argument("--skip-lowest", action="store_true",
                        help=f"leave out the run on Python {LOWEST} with the lower bounds of pyproject.toml "
                        "(uv's lowest-direct resolution; it needs the package index or uv's cache)")
    parser.add_argument("--only", action="append", metavar="STEPS",
                        help="run only these comma-separated steps after sync (repeatable; valid: "
                        + ", ".join(ALL_STEPS) + ")")
    parser.add_argument("--tag", default="verify", help="prefix of the log names (default: verify)")
    parser.add_argument(
        "--require-can-log",
        action="store_true",
        help="require VEHICLE_SIL_CAN_LOG_LIB or build/can-log-c so C ABI Python unit tests run (exit 2 if missing)",
    )
    parser.add_argument(
        "--skip-repo-rules",
        action="store_true",
        help="skip running scripts/check-repo-rules.py inside the scripts step (when already run separately; "
        "tests/scripts/test_check_repo_rules.py still runs)",
    )
    parser.add_argument(
        "-j",
        "--jobs",
        type=int,
        default=None,
        metavar="N",
        help=f"maximum parallel subprocesses inside scripts and control steps (default: min({DEFAULT_MAX_JOBS}, CPU count))",
    )
    args = parser.parse_args()

    verify_common.validate_tag("verify-python", args.tag)
    if args.jobs is not None and args.jobs < 1:
        die_usage(f"--jobs {args.jobs}: must be >= 1")
    jobs = default_jobs() if args.jobs is None else args.jobs
    selected = verify_common.parse_steps("verify-python", args.only, ALL_STEPS) if args.only else None
    can_log_lib = resolve_can_log_lib()
    if args.require_can_log and can_log_lib is None:
        die_usage(
            "C ABI library not found (build standalone with: "
            "cmake -S libs/can_log -B build/can-log-c -DCMAKE_BUILD_TYPE=Release && cmake --build build/can-log-c)"
        )
    versions = list(dict.fromkeys(args.python or [LOWEST] + ([pinned] if pinned else [])))
    for v in versions:
        if not re.fullmatch(r"3\.\d+(\.\d+)?", v):
            die_usage(f"--python {v!r}: give a CPython version such as 3.11 or 3.14.2")
    uv = shutil.which("uv")
    if uv is None:
        die_usage("uv is not on PATH; install it (https://docs.astral.sh/uv/getting-started/installation/). "
                  "Without uv, install the packages of pyproject.toml's [dependency-groups] with pip "
                  "or the OS packages and run the tests directly")

    LOG_DIR.mkdir(parents=True, exist_ok=True)
    files = tracked_python_files()
    runs = [(v, False) for v in versions]
    skipped_lowest: str | None = None
    if not args.skip_lowest:
        lowest_wanted = [s for s in (selected or ALL_STEPS) if s in LOWEST_STEPS]
        if lowest_wanted:
            runs.append((LOWEST, True))
        else:
            skipped_lowest = f"none of {', '.join(selected or [])} use lower-bound packages"
    failed = []
    try:
        for v, lowest in runs:
            label = f"{v} lowest" if lowest else v
            ok, text, lines, log = check_version(
                uv,
                v,
                args.tag,
                files,
                lowest,
                selected,
                skip_repo_rules=args.skip_repo_rules,
                jobs=jobs,
            )
            print(f"python {label}: {text}")
            if not ok:
                failed.append(label)
                print(f"  --- (full output: {rel(log)})")
                for ln in lines:
                    print("    " + ln)
                print(f"  log: {rel(log)}")
            sys.stdout.flush()
    except KeyboardInterrupt:
        print("verify-python: interrupted", file=sys.stderr)
        return 130
    if not failed and skipped_lowest is not None:
        print(f"python {LOWEST} lowest: skipped ({skipped_lowest})")
    if failed:
        print("verify-python: FAILED " + ", ".join(failed))
        return 1
    print(f"verify-python: {len(runs)} of {len(runs)} runs passed")
    return 0


if __name__ == "__main__":
    sys.exit(job_summary.run(main))
