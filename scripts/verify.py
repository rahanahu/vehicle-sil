#!/usr/bin/env python3
"""Configure, build and test CMake presets, and print a short summary.

The full output of every step goes to build/logs/<tag>-<preset>-{configure,build,test}.log and the
test results to build/logs/<tag>-<preset>.junit.xml. The summary names the failed stage, the failed
tests with the head, middle diagnostic anchors, explicit omission markers, and tail of their output
plus source log references, the first compiler errors, the slowest CTest tests and the log files.

Exit codes: 0 every preset passed, 1 a preset failed, 2 usage error.
Requires Python 3.11+ (standard library only); runs on Linux and in MSYS2 on Windows.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

import job_summary
import verify_common

ROOT = verify_common.ROOT
LOG_DIR = verify_common.LOG_DIR
MAX_FAILED_NAMES = 20
MAX_FAILED_OUTPUTS = 3
HEAD_LINES = verify_common.SUMMARY_HEAD_LINES
TAIL_LINES = verify_common.SUMMARY_TAIL_LINES
OUTPUT_LINES = HEAD_LINES
# Lines in the omitted middle of a failing test's output that say what failed: shown with explicit
# omission markers between head and tail so long passing prefixes cannot hide the final crash/exception.
FAIL_MARK = verify_common.FAILURE_DIAG_MARK
MAX_FAIL_LINES = verify_common.SUMMARY_MAX_MARKED
# The longest line shown (longer ones are cut): a test's message whole, as far as it is sensible.
LINE_CHARS = 400
MAX_ERRORS = 3
ERROR_CONTEXT = 3
MAX_SLOWEST_TESTS = 10
CI_PROGRESS_INTERVAL_S = 60.0
CI_PROGRESS_POLL_S = 1.0
CI_PROGRESS_MAX_TESTS = 5
CI_FAILURE_BATCH_MAX = 3
CI_FAILURE_TOTAL_MAX = 20
_CI_SAFE_TOKEN_MAX = 120
_CI_SAFE_TOKEN_RE = re.compile(r"[^A-Za-z0-9._/+-]")
_PROGRESS_READ_CHUNK = 65536
_PROGRESS_MAX_PENDING_CHARS = 65536

# ctest's status line of one test, e.g. "  12/831 Test #823: name ....***Failed  0.00 sec".
STATUS_LINE = re.compile(r"^\s*(?:\d+/\d+\s+)?Test\s+#\d+:\s+(\S+)\s+\.*\s*(\**)(.*?)\s+(\d+(?:\.\d+)?)\s+sec\s*$")
START_LINE = re.compile(r"^\s+Start\s+\d+:\s")
_CTEST_START_RE = re.compile(r"^[ \t]*+Start[ \t]++(\d{1,12}):[ \t]++(\S++)$")
_CTEST_TEST_HEADER_RE = re.compile(
    r"^[ \t]*+(?:\d{1,12}/\d{1,12}[ \t]++)?Test[ \t]++#(\d{1,12}):[ \t]++(\S++)"
    r"[ \t]++(?:\.++[ \t]*+)?+"
)
_CTEST_SEC_TAIL_RE = re.compile(r"[ \t]++(\d{1,9}(?:\.\d{1,6})?)[ \t]++sec$")
_NINJA_PROGRESS_RE = re.compile(r"^[ \t]*+\[(\d{1,12})/(\d{1,12})\][ \t]++")
# CTest 4.4 and later leave out ", 0 tests failed" when none failed ("100% tests passed out of 12").
SUMMARY_LINE = re.compile(r"^\d+% tests passed(?:, (\d+) tests? failed)? out of (\d+)")
LISTED_TEST = re.compile(r"^\s*\d+ - (\S+) \(([^)]*)\)")
BUILD_ERROR = re.compile(r"(^|[\s:])(fatal )?error:|undefined reference|ld returned|^CMake Error|^FAILED: ", re.IGNORECASE)


def die_usage(message: str) -> None:
    verify_common.die_usage("verify", message)


def read_text(path: Path) -> str:
    """Reads a log as text: UTF-8, or UTF-16 when it has a BOM or NUL bytes (logs from Windows)."""
    data = path.read_bytes()
    if data[:2] in (b"\xff\xfe", b"\xfe\xff") or b"\0" in data[:200]:
        return data.decode("utf-16", "replace").replace("\r", "")
    return data.decode("utf-8", "replace").replace("\r", "")


@dataclass
class Result:
    name: str
    kind: str  # "preset" or "log"
    ok: bool = True
    stage: str | None = None  # the stage that failed
    total: int | None = None
    failed_tests: list[tuple[str, str]] = field(default_factory=list)  # (name, status)
    skipped_tests: list[str] = field(default_factory=list)
    test_durations: dict[str, float] = field(default_factory=dict)  # test name -> total seconds
    outputs: dict[str, list[str]] = field(default_factory=dict)  # first lines of failed tests' output
    errors: list[list[str]] = field(default_factory=list)  # configure or build errors, with context
    note: str | None = None
    seconds: dict[str, float] = field(default_factory=dict)
    logs: dict[str, str] = field(default_factory=dict)

    def counts(self) -> str:
        if self.total is None:
            return ""
        failed, skipped = len(self.failed_tests), len(self.skipped_tests)
        parts = []
        if failed:
            parts.append(f"{failed} failed")
        parts.append(f"{self.total - failed - skipped} passed")
        if skipped:
            parts.append(f"{skipped} skipped")
        return ", ".join(parts)

    def slowest_tests(self, limit: int = MAX_SLOWEST_TESTS) -> list[tuple[str, float]]:
        if limit <= 0 or not self.test_durations:
            return []
        return sorted(self.test_durations.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]

    def to_json(self, *, slowest: int = MAX_SLOWEST_TESTS) -> dict:
        return {
            "name": self.name,
            "kind": self.kind,
            "ok": self.ok,
            "stage": self.stage,
            "total": self.total,
            "failed": [{"name": n, "status": s, "output": self.outputs.get(n, [])} for n, s in self.failed_tests],
            "skipped": self.skipped_tests,
            "slowest": [{"name": n, "seconds": round(s, 2)} for n, s in self.slowest_tests(slowest)],
            "test_duration_sum": round(sum(self.test_durations.values()), 2) if self.test_durations else None,
            "errors": self.errors,
            "note": self.note,
            "seconds": {k: round(v, 1) for k, v in self.seconds.items()},
            "logs": self.logs,
        }


# --- reading ctest and build output -------------------------------------------------------------


def parse_ctest(text: str, result: Result) -> bool:
    """Fills the test results from ctest's output. False if the output has no final summary."""
    lines = text.splitlines()
    summary = None
    for i, line in enumerate(lines):
        m = SUMMARY_LINE.match(line)
        if m:
            summary = i
            result.total = int(m.group(2))
    if summary is None:
        return False
    for line in lines[:summary]:
        m = STATUS_LINE.match(line)
        if m:
            name = m.group(1)
            result.test_durations[name] = result.test_durations.get(name, 0.0) + float(m.group(4))
    section = None
    for line in lines[summary + 1:]:
        if line.startswith("The following tests FAILED"):
            section = "failed"
        elif line.startswith("The following tests did not run"):
            section = "skipped"
        elif section:
            m = LISTED_TEST.match(line)
            if not m:
                continue
            if section == "failed":
                result.failed_tests.append((m.group(1), m.group(2)))
            elif m.group(2) == "Skipped":
                result.skipped_tests.append(m.group(1))
    return True


def shown_output(lines: list[str]) -> list[str]:
    """What the summary shows of a failing test's output: its head, key middle anchors (last RUN,
    Traceback, diagnostic lines), explicit omission markers, and the failing block tail."""
    return verify_common.summarize_failure_lines(
        lines,
        head_lines=HEAD_LINES,
        tail_lines=TAIL_LINES,
        max_marked=MAX_FAIL_LINES,
        line_chars=LINE_CHARS,
    )


def outputs_from_log(text: str, names: list[str]) -> dict[str, list[str]]:
    """The output ctest printed after the first failing status line of each named test."""
    wanted, found = set(names), {}
    current: str | None = None
    for line in text.splitlines():
        m = STATUS_LINE.match(line)
        if m or START_LINE.match(line) or SUMMARY_LINE.match(line):
            current = None
            if m and "***" in (m.group(2) + m.group(3)) and m.group(1) in wanted and m.group(1) not in found:
                current = m.group(1)
                found[current] = []
            continue
        if current is not None:
            found[current].append(line)
    return {n: shown_output(v) for n, v in found.items()}


def outputs_from_junit(path: Path, names: list[str]) -> dict[str, list[str]]:
    wanted, found = set(names), {}
    try:
        tree = ET.parse(path)
    except (OSError, ET.ParseError):
        return {}
    for case in tree.getroot().iter("testcase"):
        name = case.get("name", "")
        if name in wanted:
            out = case.findtext("system-out") or ""
            found[name] = shown_output(out.replace("\r", "").splitlines())
    return found


def _trim(lines: list[str]) -> list[str]:
    while lines and not lines[-1].strip():
        lines.pop()
    return [ln[:LINE_CHARS] for ln in lines]


def first_errors(text: str) -> list[list[str]]:
    """The first lines that look like configure, compiler or linker errors, with a few lines after."""
    lines = text.splitlines()
    blocks, i = [], 0
    while i < len(lines) and len(blocks) < MAX_ERRORS:
        if BUILD_ERROR.search(lines[i]) and not lines[i].startswith("FAILED: "):
            block = [ln[:LINE_CHARS] for ln in lines[i:i + 1 + ERROR_CONTEXT]]
            blocks.append(_trim(block))
            i += 1 + ERROR_CONTEXT
        else:
            i += 1
    if not blocks:
        tail = [ln[:LINE_CHARS] for ln in lines[-8:]]
        if tail:
            blocks.append(tail)
    return blocks


def failed_targets(text: str) -> list[str]:
    return [ln[len("FAILED: "):][:200] for ln in text.splitlines() if ln.startswith("FAILED: ")][:5]


def summarize_log(path: Path) -> Result:
    result = Result(name=str(path), kind="log", logs={"log": str(path)})
    try:
        text = read_text(path)
    except OSError as e:
        result.ok, result.stage, result.note = False, "read", f"cannot read the log: {e.strerror}"
        return result
    if parse_ctest(text, result):
        result.stage = "test"
        if result.failed_tests:
            result.ok = False
            names = [n for n, _ in result.failed_tests[:MAX_FAILED_OUTPUTS]]
            result.outputs = outputs_from_log(text, names)
        else:
            result.stage = None
        return result
    result.ok = False
    if "Test project " in text:
        result.stage = "test"
        result.note = "ctest did not print its summary (interrupted, or it failed before running the tests)"
        result.errors = [_trim([ln[:LINE_CHARS] for ln in text.splitlines()[-8:]])]
    elif "ninja: build stopped" in text or "FAILED: " in text or "error:" in text:
        result.stage = "build"
        result.errors = first_errors(text)
        targets = failed_targets(text)
        if targets:
            result.note = "failed: " + "; ".join(targets)
    elif "CMake Error" in text or "Configuring incomplete" in text:
        result.stage = "configure"
        result.errors = first_errors(text)
    else:
        result.stage = "unknown"
        result.note = "no ctest summary, build error or CMake error found in the log"
    return result


# --- running presets ----------------------------------------------------------------------------


def host_system() -> str:
    """The value CMake uses for ${hostSystemName}."""
    s = platform.system()
    if s.startswith(("MSYS", "MINGW", "CYGWIN")) or s == "Windows":
        return "Windows"
    return s


def load_presets(root: Path | None = None, *, strict: bool = True) -> dict[str, dict]:
    """Visible configure presets that also have a build and a test preset of the same name."""
    base = ROOT if root is None else root
    found: dict[str, dict] = {}
    configure: list[tuple[dict, bool]] = []
    builds: set[str] = set()
    tests: dict[str, dict] = {}
    for name, from_project in (("CMakePresets.json", True), ("CMakeUserPresets.json", False)):
        path = base / name
        if not path.exists():
            continue
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
            if not strict:
                return {}
            die_usage(f"cannot read {name}: {e}")
        if not isinstance(loaded, dict):
            if not strict:
                return {}
            die_usage(f"cannot read {name}: top-level JSON value must be an object")
        for key in ("configurePresets", "buildPresets", "testPresets"):
            if key in loaded and not isinstance(loaded[key], list):
                if not strict:
                    return {}
                die_usage(f"cannot read {name}: {key} must be a JSON array")
        for p in loaded.get("configurePresets") or []:
            if isinstance(p, dict) and isinstance(p.get("name"), str):
                configure.append((p, from_project))
        for p in loaded.get("buildPresets") or []:
            if isinstance(p, dict) and isinstance(p.get("name"), str):
                builds.add(p["name"])
        for p in loaded.get("testPresets") or []:
            if isinstance(p, dict) and isinstance(p.get("name"), str):
                tests.setdefault(p["name"], p)
    by_name: dict[str, dict] = {}
    for p, _ in configure:
        by_name.setdefault(p["name"], p)
    for preset, from_project in configure:
        name = preset["name"]
        if name in found or preset.get("hidden") or name not in builds or name not in tests:
            continue
        try:
            host = _required_host(preset, by_name)
            jobs = _test_jobs(tests[name], tests)
        except ValueError as e:
            if not strict:
                return {}
            die_usage(f"cannot read preset {name!r}: {e}")
        vendor = preset.get("vendor")
        vs = vendor.get("vehicle_sil") if isinstance(vendor, dict) else None
        linux_default = from_project and host == "Linux" and isinstance(vs, dict) and vs.get("linux_default") is True
        found[name] = {
            "host": host,
            "test_jobs": jobs,
            "linux_default": linux_default,
            "from_project": from_project,
        }
    return found


def default_linux_presets(known: dict[str, dict]) -> list[str]:
    return [name for name, info in known.items() if info.get("linux_default")]


def all_linux_presets(known: dict[str, dict]) -> list[str]:
    return [name for name, info in known.items() if info.get("from_project") and info.get("host") == "Linux"]


def _inherits(preset: dict) -> list[str]:
    parents = preset.get("inherits", [])
    if isinstance(parents, str):
        return [parents]
    if isinstance(parents, list):
        return [p for p in parents if isinstance(p, str)]
    return []


def _test_jobs(preset: dict, by_name: dict[str, dict], seen: frozenset[str] = frozenset()) -> int | None:
    """execution.jobs of a test preset, or of the first preset it inherits that sets it."""
    execution = preset.get("execution")
    jobs = execution.get("jobs") if isinstance(execution, dict) else None
    if isinstance(jobs, int) and not isinstance(jobs, bool):
        return jobs
    name = preset.get("name")
    if isinstance(name, str):
        seen = seen | {name}
    for parent in _inherits(preset):
        if parent in seen:
            raise ValueError(f"cyclic inherits involving {parent!r}")
        if parent in by_name:
            jobs = _test_jobs(by_name[parent], by_name, seen)
            if jobs is not None:
                return jobs
    return None


def default_test_jobs(preset_jobs: int | None) -> int | None:
    """ctest -j when --test-jobs is not given: the test preset's, but no more than this computer's CPUs (more tests
    at once than CPUs slow down the tests that wait in real time). None: leave it to the preset."""
    cpus = os.cpu_count()
    if preset_jobs is not None and cpus is not None and cpus < preset_jobs:
        return cpus
    return None


def _required_host(preset: dict, by_name: dict[str, dict], seen: frozenset[str] = frozenset()) -> str | None:
    cond = preset.get("condition")
    if isinstance(cond, dict) and cond.get("type") == "equals" and cond.get("lhs") == "${hostSystemName}":
        rhs = cond.get("rhs")
        return rhs if isinstance(rhs, str) else None
    name = preset.get("name")
    if isinstance(name, str):
        seen = seen | {name}
    for parent in _inherits(preset):
        if parent in seen:
            raise ValueError(f"cyclic inherits involving {parent!r}")
        if parent in by_name:
            host = _required_host(by_name[parent], by_name, seen)
            if host:
                return host
    return None


def _ci_progress_enabled() -> bool:
    return os.environ.get("GITHUB_ACTIONS") == "true"


def _sanitize_ci_token(value: str, *, max_len: int = _CI_SAFE_TOKEN_MAX) -> str:
    """Restrict a name emitted to CI stderr to safe ASCII characters and bounded length."""
    cleaned = _CI_SAFE_TOKEN_RE.sub("_", value[:max_len])
    return cleaned or "unknown"


def _classify_ctest_abnormal(status_text: str) -> str | None:
    """Map a CTest status fragment to a fixed category, or None for pass/skip."""
    if "***" not in status_text:
        return None
    prefix, _, after = status_text.partition("***")
    if after.startswith("Skipped"):
        return None
    if after.startswith("Timeout"):
        return "Timeout"
    if after.startswith("Not Run"):
        return "Not Run"
    if after.startswith("Exception") or "Subprocess aborted" in prefix:
        return "Exception"
    if after.startswith("Failed"):
        return "Failed"
    return "Abnormal"


class _LineBufferBase:
    """Shared bounded line-framing buffer for read-only stage log tailers."""

    def __init__(self) -> None:
        self._pending = ""
        self._drop_until_newline = False
        self._unreadable = False

    def mark_unreadable(self) -> None:
        self._pending = ""
        self._drop_until_newline = False
        self._unreadable = True

    def feed(self, chunk: str, now: float | None = None) -> None:
        if not chunk:
            return
        ts = time.monotonic() if now is None else now
        parts = chunk.split("\n")
        if len(parts) == 1:
            if not self._drop_until_newline:
                self._pending += parts[0]
                if len(self._pending) > _PROGRESS_MAX_PENDING_CHARS:
                    self._pending = ""
                    self._drop_until_newline = True
            return

        if self._drop_until_newline:
            self._drop_until_newline = False
        else:
            if len(self._pending) + len(parts[0]) <= _PROGRESS_MAX_PENDING_CHARS:
                self._process_line(self._pending + parts[0], ts)
            self._pending = ""

        for line in parts[1:-1]:
            if len(line) <= _PROGRESS_MAX_PENDING_CHARS:
                self._process_line(line, ts)

        tail = parts[-1]
        if len(tail) > _PROGRESS_MAX_PENDING_CHARS:
            self._pending = ""
            self._drop_until_newline = True
        else:
            self._pending = tail

    def _process_line(self, raw_line: str, now: float) -> None:
        raise NotImplementedError


class _CTestLogTracker(_LineBufferBase):
    """Incrementally tracks active CTest tests and immediate sanitized failure/timeout completions."""

    def __init__(self) -> None:
        super().__init__()
        self._active: dict[int, tuple[str, float, int]] = {}  # num -> (name, first_seen, seq)
        self._seq = 0
        self._pending_failures: list[tuple[int, str, str, str | None]] = []

    def mark_unreadable(self) -> None:
        self._active.clear()
        super().mark_unreadable()

    def _process_line(self, raw_line: str, now: float) -> None:
        line = raw_line.rstrip("\r")
        if "\x1b" in line:
            line = verify_common.ANSI.sub("", line)
        stripped = line.rstrip(" \t")
        if "Start " in stripped:
            m = _CTEST_START_RE.match(stripped)
            if m:
                num = int(m.group(1))
                name = m.group(2)
                self._seq += 1
                self._active[num] = (name, now, self._seq)
                return
        if "Test " not in stripped or "#" not in stripped:
            return
        m = _CTEST_TEST_HEADER_RE.match(stripped)
        if not m:
            return
        num = int(m.group(1))
        name = m.group(2)
        rest = stripped[m.end():]
        if not rest:
            return
        secs: str | None = None
        if rest.endswith(" sec"):
            tail_start = max(0, len(rest) - 32)
            tm = _CTEST_SEC_TAIL_RE.search(rest, tail_start)
            if tm is not None:
                status_text = rest[:tm.start()].rstrip(" \t")
                if not status_text:
                    return
                secs = tm.group(1)
            else:
                status_text = rest
        else:
            status_text = rest
        if secs is None and "***" not in status_text:
            return
        existing = self._active.get(num)
        if existing is not None and existing[0] == name:
            del self._active[num]
        category = _classify_ctest_abnormal(status_text)
        if category is not None:
            self._pending_failures.append((num, _sanitize_ci_token(name), category, secs))

    def drain_failures(self) -> list[tuple[int, str, str, str | None]]:
        if not self._pending_failures:
            return []
        drained = self._pending_failures
        self._pending_failures = []
        return drained

    def format_active(self, now: float | None = None, *, limit: int = CI_PROGRESS_MAX_TESTS) -> str:
        if self._unreadable or not self._active:
            return "unknown"
        ts = time.monotonic() if now is None else now
        ordered = sorted(self._active.values(), key=lambda entry: (entry[1], entry[2]))
        shown = [
            f"{_sanitize_ci_token(name)} (~{max(0, int(ts - first_seen))}s)"
            for name, first_seen, _ in ordered[:limit]
        ]
        remaining = len(ordered) - len(shown)
        if remaining > 0:
            return f"{', '.join(shown)} (+{remaining} more)"
        return ", ".join(shown)


class _BuildLogTracker(_LineBufferBase):
    """Incrementally tracks Ninja [done/total] build progress without forwarding raw build output."""

    def __init__(self) -> None:
        super().__init__()
        self._done: int | None = None
        self._total: int | None = None
        self._last_update: float | None = None

    def mark_unreadable(self) -> None:
        self._done = None
        self._total = None
        self._last_update = None
        super().mark_unreadable()

    def _process_line(self, raw_line: str, now: float) -> None:
        line = raw_line.rstrip("\r")
        if "\x1b" in line:
            line = verify_common.ANSI.sub("", line)
        m = _NINJA_PROGRESS_RE.match(line)
        if not m:
            return
        done, total = int(m.group(1)), int(m.group(2))
        if total > 0 and (done != self._done or total != self._total):
            self._done = done
            self._total = total
            self._last_update = now

    def format_progress(self, now: float | None = None) -> str:
        if self._unreadable or self._done is None or self._total is None or self._last_update is None:
            return "unknown"
        ts = time.monotonic() if now is None else now
        since = max(0, int(ts - self._last_update))
        return f"{self._done}/{self._total} (last update {since}s ago)"


class _StepProgressMonitor:
    """CI-only stderr progress monitor for one verify stage, optionally tailing a build/CTest log."""

    def __init__(
        self,
        *,
        preset: str | None,
        stage: str,
        log: Path,
        start_time: float,
        interval: float = CI_PROGRESS_INTERVAL_S,
        stream=None,
    ) -> None:
        safe_preset = _sanitize_ci_token(preset) if preset else None
        safe_stage = _sanitize_ci_token(stage)
        self._label = f"{safe_preset} [{safe_stage}]" if safe_preset else f"[{safe_stage}]"
        self._stage = stage
        self._log = log
        self._start_time = start_time
        self._interval = interval if interval > 0 else CI_PROGRESS_INTERVAL_S
        self._stream = sys.stderr if stream is None else stream
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._total_failures = 0
        self._emitted_failures = 0
        self._failure_cap_announced = False
        self._suppressed_since_heartbeat = 0

    def _emit(self, line: str) -> None:
        try:
            self._stream.write(line + "\n")
            self._stream.flush()
        except (OSError, ValueError):
            pass

    def start(self) -> None:
        self._emit(f"verify: {self._label} started")
        thread = threading.Thread(target=self._run, name=f"verify-progress-{self._stage}", daemon=True)
        self._thread = thread
        try:
            thread.start()
        except RuntimeError:
            self._thread = None
            return

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            try:
                thread.join()
            except RuntimeError:
                pass

    def emit_finished(self, code: int, elapsed: float, *, timed_out: bool = False) -> None:
        if timed_out:
            self._emit(f"verify: {self._label} finished (stage timeout, exit {code}, {max(0, int(elapsed))}s)")
        else:
            self._emit(f"verify: {self._label} finished (exit {code}, {max(0, int(elapsed))}s)")

    def _emit_failures(self, batch: list[tuple[int, str, str, str | None]]) -> None:
        if not batch or self._stop.is_set():
            return
        self._total_failures += len(batch)
        remaining_budget = max(0, CI_FAILURE_TOTAL_MAX - self._emitted_failures)
        to_emit = min(len(batch), CI_FAILURE_BATCH_MAX, remaining_budget)
        for num, name, category, secs in batch[:to_emit]:
            if self._stop.is_set():
                return
            detail = f"{category}, {secs}s" if secs is not None else category
            self._emit(f"verify: {self._label} failure: #{num} {name} ({detail})")
        self._emitted_failures += to_emit
        omitted = len(batch) - to_emit
        if omitted <= 0 or self._stop.is_set():
            return
        if self._emitted_failures >= CI_FAILURE_TOTAL_MAX:
            if not self._failure_cap_announced:
                self._failure_cap_announced = True
                self._emit(
                    f"verify: {self._label} failure: +{omitted} more "
                    f"(further failures aggregated; total {self._total_failures})"
                )
            else:
                self._suppressed_since_heartbeat += omitted
        else:
            self._emit(
                f"verify: {self._label} failure: +{omitted} more in batch (total {self._total_failures})"
            )

    def _run(self) -> None:
        fh = None
        ctest_tracker = _CTestLogTracker() if self._stage == "test" else None
        build_tracker = _BuildLogTracker() if self._stage == "build" else None
        tracker: _LineBufferBase | None = ctest_tracker if ctest_tracker is not None else build_tracker
        try:
            if self._stop.is_set():
                return
            if tracker is not None:
                try:
                    fh = open(self._log, "r", encoding="utf-8", errors="replace", newline="")
                except Exception:
                    tracker.mark_unreadable()
                    fh = None

            next_heartbeat = self._start_time + self._interval
            poll_s = min(CI_PROGRESS_POLL_S, max(0.01, self._interval / 4.0)) if tracker is not None else self._interval

            while not self._stop.is_set():
                now = time.monotonic()
                remaining = next_heartbeat - now
                wait_s = min(poll_s, remaining) if tracker is not None else remaining
                if wait_s > 0 and self._stop.wait(wait_s):
                    break
                if self._stop.is_set():
                    break

                now = time.monotonic()
                if tracker is not None and fh is not None:
                    try:
                        while not self._stop.is_set():
                            chunk = fh.read(_PROGRESS_READ_CHUNK)
                            if not chunk:
                                break
                            tracker.feed(chunk, now)
                    except Exception:
                        try:
                            fh.close()
                        except Exception:
                            pass
                        fh = None
                        tracker.mark_unreadable()

                if ctest_tracker is not None and not self._stop.is_set():
                    self._emit_failures(ctest_tracker.drain_failures())

                if self._stop.is_set():
                    break
                if now >= next_heartbeat:
                    elapsed = max(0, int(now - self._start_time))
                    parts = [f"verify: {self._label} running ({elapsed}s)"]
                    if ctest_tracker is not None:
                        parts.append(f"unconfirmed in log: {ctest_tracker.format_active(now)}")
                        if self._suppressed_since_heartbeat > 0:
                            parts.append(
                                f"failures observed: {self._total_failures} "
                                f"(+{self._suppressed_since_heartbeat} aggregated)"
                            )
                            self._suppressed_since_heartbeat = 0
                    elif build_tracker is not None:
                        parts.append(f"ninja: {build_tracker.format_progress(now)}")
                    self._emit("; ".join(parts))
                    next_heartbeat = now + self._interval
        except Exception:
            pass
        finally:
            if fh is not None:
                try:
                    fh.close()
                except Exception:
                    pass


@dataclass(frozen=True)
class _StepOutcome:
    code: int
    elapsed: float
    timed_out: bool = False


def _reap_stopped_process(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.wait(timeout=15.0)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass


def _force_kill_group(proc: subprocess.Popen) -> None:
    if os.name != "nt":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


def _stop_and_reap(proc: subprocess.Popen) -> None:
    try:
        try:
            verify_common.stop_group(proc)
        except OSError:
            _force_kill_group(proc)
    except BaseException:
        _force_kill_group(proc)
        raise
    finally:
        _reap_stopped_process(proc)


def _run_step_detailed(
    cmd: list[str],
    log: Path,
    *,
    preset: str | None = None,
    stage: str | None = None,
    progress_interval: float | None = None,
    stage_timeout: float | None = None,
) -> _StepOutcome:
    start = time.monotonic()
    monitor: _StepProgressMonitor | None = None
    code: int | None = None
    timed_out = False
    with open(log, "w", encoding="utf-8", errors="replace") as f:
        f.write("$ " + " ".join(cmd) + "\n")
        f.flush()
        if stage is not None and _ci_progress_enabled():
            interval = CI_PROGRESS_INTERVAL_S if progress_interval is None else progress_interval
            monitor = _StepProgressMonitor(preset=preset, stage=stage, log=log, start_time=start, interval=interval)
        try:
            if monitor is not None:
                monitor.start()
            if stage_timeout is None:
                code = subprocess.run(
                    cmd, cwd=ROOT, env=verify_common.sanitized_python_env(),
                    stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                ).returncode
            else:
                deadline = start + stage_timeout
                proc = subprocess.Popen(
                    cmd, cwd=ROOT, env=verify_common.sanitized_python_env(),
                    stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                    **verify_common.process_group_kwargs(),
                )
                try:
                    code = proc.wait(timeout=max(0.0, deadline - time.monotonic()))
                except subprocess.TimeoutExpired:
                    timed_out = True
                    elapsed_so_far = max(0.0, time.monotonic() - start)
                    safe_preset = _sanitize_ci_token(preset) if preset else None
                    safe_stage = _sanitize_ci_token(stage or "step")
                    label = f"{safe_preset} [{safe_stage}]" if safe_preset else f"[{safe_stage}]"
                    try:
                        sys.stderr.write(
                            f"verify: {label} stage timeout after {elapsed_so_far:.1f}s "
                            f"(limit {stage_timeout:g}s); stopping process group\n"
                        )
                        sys.stderr.flush()
                    except (OSError, ValueError):
                        pass
                    _stop_and_reap(proc)
                    rc = proc.poll()
                    code = rc if rc not in (None, 0) else 124
                except KeyboardInterrupt:
                    _stop_and_reap(proc)
                    raise
        finally:
            if monitor is not None:
                monitor.stop()
    elapsed = time.monotonic() - start
    if monitor is not None and code is not None:
        monitor.emit_finished(code, elapsed, timed_out=timed_out)
    return _StepOutcome(code=0 if code is None else code, elapsed=elapsed, timed_out=timed_out)


def run_step(
    cmd: list[str],
    log: Path,
    *,
    preset: str | None = None,
    stage: str | None = None,
    progress_interval: float | None = None,
    stage_timeout: float | None = None,
) -> tuple[int, float]:
    outcome = _run_step_detailed(
        cmd,
        log,
        preset=preset,
        stage=stage,
        progress_interval=progress_interval,
        stage_timeout=stage_timeout,
    )
    return outcome.code, outcome.elapsed


def rel(path: Path) -> str:
    return verify_common.rel(path, ROOT)


def run_preset(preset: str, args: argparse.Namespace, test_jobs: int | None,
               cmake: str | None = None, ctest: str | None = None) -> Result:
    cmake_bin = None if args.no_build else (cmake or shutil.which("cmake"))
    ctest_bin = ctest or shutil.which("ctest")
    if (not args.no_build and cmake_bin is None) or ctest_bin is None:
        missing = "cmake" if (not args.no_build and cmake_bin is None) else "ctest"
        die_usage(f"{missing} is not on PATH; install CMake 3.21 or newer")

    result = Result(name=preset, kind="preset")
    base = LOG_DIR / f"{args.tag}-{preset}"
    logs = {stage: Path(f"{base}-{stage}.log") for stage in ("configure", "build", "test")}
    junit = Path(f"{base}.junit.xml")
    for stale in [*logs.values(), junit]:
        stale.unlink(missing_ok=True)

    if not args.no_configure and not args.no_build:
        cmd = [cmake_bin, "--preset", preset]
        if not args.no_werror:
            cmd.append("-DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON")
        cmd += args.cmake_arg or []
        code, result.seconds["configure"] = run_step(cmd, logs["configure"], preset=preset, stage="configure")
        result.logs["configure"] = rel(logs["configure"])
        if code != 0:
            result.ok, result.stage = False, "configure"
            result.errors = first_errors(read_text(logs["configure"]))
            return result

    if not args.no_build:
        cmd = [cmake_bin, "--build", "--preset", preset, "-j", str(args.jobs)]
        if args.targets:
            cmd += ["--target", *args.targets]
        code, result.seconds["build"] = run_step(cmd, logs["build"], preset=preset, stage="build")
        result.logs["build"] = rel(logs["build"])
        if code != 0:
            text = read_text(logs["build"])
            result.ok, result.stage = False, "build"
            result.errors = first_errors(text)
            targets = failed_targets(text)
            if targets:
                result.note = "failed: " + "; ".join(targets)
            return result

    # The test preset already sets the output on failure and the parallelism: override the parallelism on request,
    # or when this computer has fewer CPUs than the preset runs tests at once.
    cmd = [ctest_bin, "--preset", preset, "--output-junit", str(junit)]
    if test_jobs is not None:
        cmd += ["-j", str(test_jobs)]
    if args.tests:
        cmd += ["-R", args.tests]
    if args.exclude:
        cmd += ["-E", args.exclude]
    if args.labels:
        cmd += ["-L", args.labels]
    if args.exclude_labels:
        cmd += ["-LE", args.exclude_labels]
    if args.repeat > 1:
        cmd += ["--repeat", f"until-fail:{args.repeat}"]
    if args.timeout is not None:
        cmd += ["--timeout", str(args.timeout)]
    stage_timeout = getattr(args, "test_stage_timeout", None)
    step = _run_step_detailed(cmd, logs["test"], preset=preset, stage="test", stage_timeout=stage_timeout)
    code, result.seconds["test"] = step.code, step.elapsed
    result.logs["test"] = rel(logs["test"])
    if junit.exists():
        result.logs["junit"] = rel(junit)
    text = read_text(logs["test"])
    has_summary = parse_ctest(text, result)
    if step.timed_out:
        result.ok, result.stage = False, "test"
        result.note = (
            f"test stage timed out after {result.seconds['test']:.1f} s "
            f"(limit {stage_timeout:g} s); process group stopped"
        )
        if result.failed_tests:
            names = [n for n, _ in result.failed_tests[:MAX_FAILED_OUTPUTS]]
            outputs = outputs_from_junit(junit, names) if junit.exists() else {}
            if any(not outputs.get(n) for n in names):
                outputs = {**outputs_from_log(text, names), **{n: v for n, v in outputs.items() if v}}
            result.outputs = outputs
        if not has_summary:
            result.errors = [_trim([ln[:LINE_CHARS] for ln in text.splitlines()[-8:]])]
        return result
    if not has_summary:
        result.ok, result.stage = False, "test"
        result.note = f"ctest exited with {code} without its summary"
        result.errors = [_trim([ln[:LINE_CHARS] for ln in text.splitlines()[-8:]])]
        return result
    if code != 0 or result.failed_tests:
        result.ok, result.stage = False, "test"
        names = [n for n, _ in result.failed_tests[:MAX_FAILED_OUTPUTS]]
        outputs = outputs_from_junit(junit, names) if junit.exists() else {}
        if any(not outputs.get(n) for n in names):
            outputs = {**outputs_from_log(text, names), **{n: v for n, v in outputs.items() if v}}
        result.outputs = outputs
        if not result.failed_tests:
            result.note = f"ctest exited with {code}"
    return result


# --- printing -----------------------------------------------------------------------------------


def print_result(r: Result, *, slowest: int = MAX_SLOWEST_TESTS) -> None:
    times = ", ".join(f"{stage} {secs:.0f} s" for stage, secs in r.seconds.items())
    counts = r.counts()
    head = f"{r.name}: " + ("ok" if r.ok else f"FAILED ({r.stage})")
    if counts:
        head += f" - {counts}"
    if times:
        head += f" ({times})"
    print(head)
    if r.skipped_tests:
        print("  skipped: " + ", ".join(r.skipped_tests))
    if r.failed_tests:
        shown = [f"{n} ({s})" for n, s in r.failed_tests[:MAX_FAILED_NAMES]]
        more = len(r.failed_tests) - len(shown)
        print("  failed: " + ", ".join(shown) + (f", and {more} more" if more > 0 else ""))
        source_log = r.logs.get("test") or r.logs.get("log")
        for name, _ in r.failed_tests[:MAX_FAILED_OUTPUTS]:
            lines = r.outputs.get(name)
            if lines:
                ref = f" (full output: {source_log})" if source_log else ""
                print(f"  --- {name}{ref}")
                for ln in lines:
                    print("    " + ln)
    if r.note:
        print("  " + r.note)
    for block in r.errors:
        print("  ---")
        for ln in block:
            print("    " + ln)
    top = r.slowest_tests(slowest)
    if top:
        total_secs = sum(r.test_durations.values())
        print(f"  slowest tests (top {len(top)} of {len(r.test_durations)}, sum {total_secs:.2f} s):")
        width = max(len(f"{secs:.2f}") for _, secs in top)
        for name, secs in top:
            print(f"    {secs:{width}.2f} s  {name}")
    if not r.ok:
        for kind, path in r.logs.items():
            print(f"  {kind}: {path}")


def main() -> int:
    verify_common.reconfigure_stdio()
    verify_common.install_sigterm_handler()
    help_known = load_presets(strict=False)
    help_defaults = default_linux_presets(help_known)
    help_all = all_linux_presets(help_known)
    parser = argparse.ArgumentParser(
        prog="scripts/verify.py",
        description="Configure, build and test CMake presets and print a short summary; the full output "
        "goes to build/logs/. Exit code 0 if every preset passed, 1 if one failed, 2 on a usage error.",
        epilog="examples:\n"
        "  scripts/verify.py --linux                       # the default Linux presets to pass before a commit\n"
        "  scripts/verify.py linux-gcc-debug --no-configure --targets vehicle_sil_config_tests -L config\n"
        "  scripts/verify.py linux-gcc-debug --no-build --tests '^launch\\.' -LE integration\n"
        "  scripts/verify.py --linux --repeat 3 --tag nightly\n"
        "  scripts/verify.py --summarize build/logs/verify-linux-gcc-debug-test.log",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("presets", nargs="*", metavar="preset", help="configure/build/test preset names")
    parser.add_argument("--linux", action="store_true",
                        help="add the default Linux presets: " + (", ".join(help_defaults) or "(from CMakePresets.json)"))
    parser.add_argument("--all-linux", action="store_true",
                        help="add every Linux preset in CMakePresets.json: " + (", ".join(help_all) or "(from CMakePresets.json)"))
    parser.add_argument("--summarize", nargs="+", metavar="LOG", help="run nothing; summarize existing ctest or build logs")
    parser.add_argument("--tag", default="verify", help="prefix of the log names (default: verify)")
    parser.add_argument("--tests", metavar="REGEX", help="run only the tests that match (ctest -R)")
    parser.add_argument("-E", "--exclude", metavar="REGEX", help="skip tests whose names match (ctest -E)")
    parser.add_argument("-L", "--labels", metavar="REGEX", help="run only tests whose labels match (ctest -L)")
    parser.add_argument("-LE", "--exclude-labels", metavar="REGEX", help="skip tests whose labels match (ctest -LE)")
    parser.add_argument("--targets", nargs="+", metavar="T", help="build only these targets")
    parser.add_argument("--repeat", type=int, default=1, metavar="N", help="ctest --repeat until-fail:N (default: 1)")
    parser.add_argument("--jobs", type=int, default=os.cpu_count() or 4, metavar="N", help="build jobs (default: the number of CPUs)")
    parser.add_argument("--test-jobs", type=int, metavar="N", help="ctest -j (default: the test preset's, 8, but no more than the number of CPUs)")
    parser.add_argument("--timeout", type=int, metavar="SEC", help="ctest --timeout (default: none, as the test preset)")
    parser.add_argument("--test-stage-timeout", type=int, metavar="SEC",
                        help="wall-clock limit in seconds for the entire ctest stage (default: none)")
    parser.add_argument("--no-werror", action="store_true",
                        help="do not pass -DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON (the CMake cache keeps its earlier value)")
    parser.add_argument("--no-configure", action="store_true", help="skip the configure step")
    parser.add_argument("--no-build", action="store_true", help="skip configure and build steps and run ctest only")
    parser.add_argument("--cmake-arg", action="append", metavar="ARG",
                        help="one more configure argument (repeatable, e.g. --cmake-arg=-DFOO=ON)")
    parser.add_argument("--slowest", type=int, default=MAX_SLOWEST_TESTS, metavar="N",
                        help=f"number of slowest CTest tests to show in the summary (default: {MAX_SLOWEST_TESTS}, 0 to hide)")
    parser.add_argument("--json", action="store_true", help='print the summary as JSON ({"vehicle_sil_verify": 1, ...})')
    raw_argv = []
    i = 1
    while i < len(sys.argv):
        if sys.argv[i] == "--cmake-arg" and i + 1 < len(sys.argv):
            raw_argv.append(f"--cmake-arg={sys.argv[i + 1]}")
            i += 2
        else:
            raw_argv.append(sys.argv[i])
            i += 1
    args = parser.parse_args(raw_argv)

    if args.slowest < 0:
        die_usage("--slowest must be 0 or more")

    if args.summarize:
        if args.presets or args.linux or args.all_linux:
            die_usage("--summarize takes log files only; leave out the preset names, --linux and --all-linux")
        results = [summarize_log(Path(p)) for p in args.summarize]
    else:
        if not args.presets and not args.linux and not args.all_linux:
            die_usage("name at least one preset, or use --linux, --all-linux or --summarize (see --help)")
        if args.no_build and (args.targets or args.cmake_arg):
            die_usage("--no-build cannot be combined with --targets or --cmake-arg")
        if args.repeat < 1 or args.jobs < 1 or (args.test_jobs is not None and args.test_jobs < 1):
            die_usage("--repeat, --jobs and --test-jobs must be 1 or more")
        if args.test_stage_timeout is not None and args.test_stage_timeout < 1:
            die_usage("--test-stage-timeout must be 1 or more")
        verify_common.validate_tag("verify", args.tag)
        known = load_presets()
        presets = list(dict.fromkeys(
            (default_linux_presets(known) if args.linux else [])
            + (all_linux_presets(known) if args.all_linux else [])
            + args.presets
        ))
        if not presets:
            die_usage("no Linux presets found in CMakePresets.json")
        unknown = [p for p in presets if p not in known]
        if unknown:
            die_usage(f"unknown preset {', '.join(unknown)}; CMakePresets.json has: {', '.join(sorted(known))}")
        here = host_system()
        foreign = [p for p in presets if known[p]["host"] not in (None, here)]
        if foreign:
            die_usage(f"{', '.join(foreign)} cannot run on this {here} host (the presets require another host system)")
        tools: dict[str, str] = {}
        for tool in (("ctest",) if args.no_build else ("cmake", "ctest")):
            resolved = shutil.which(tool)
            if resolved is None:
                die_usage(f"{tool} is not on PATH; install CMake 3.21 or newer")
            tools[tool] = resolved
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        results = []
        try:
            for preset in presets:
                test_jobs = args.test_jobs if args.test_jobs is not None else default_test_jobs(known[preset]["test_jobs"])
                r = run_preset(preset, args, test_jobs, tools.get("cmake"), tools["ctest"])
                results.append(r)
                if not args.json:
                    print_result(r, slowest=args.slowest)
                    sys.stdout.flush()
        except KeyboardInterrupt:
            print("verify: interrupted", file=sys.stderr)
            return 130

    failed = [r for r in results if not r.ok]
    if args.json:
        print(json.dumps({
            "vehicle_sil_verify": 1,
            "ok": not failed,
            "results": [r.to_json(slowest=args.slowest) for r in results],
        }, indent=2))
    else:
        if args.summarize:
            for r in results:
                print_result(r, slowest=args.slowest)
        if failed:
            print("verify: FAILED " + ", ".join(f"{r.name} ({r.stage})" for r in failed))
        else:
            what = "logs" if args.summarize else "presets"
            print(f"verify: {len(results)} of {len(results)} {what} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(job_summary.run(main))
