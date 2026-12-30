"""Shared helpers for scripts/verify*.py (paths, stdio, usage errors, tag validation, process groups).

Standard library only (Python 3.11+); runs on Linux and Windows.
"""

from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Mapping
from pathlib import Path
from typing import NoReturn

ROOT = Path(__file__).resolve().parent.parent
LOG_DIR = ROOT / "build" / "logs"
LINE_CHARS = 300
SUMMARY_HEAD_LINES = 10
SUMMARY_TAIL_LINES = 15
SUMMARY_MAX_MARKED = 5
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
TAG_PATTERN = re.compile(r"[A-Za-z0-9._-]+")
FAILURE_RUN_MARK = re.compile(r"^\s*\[\s*RUN\s*\]")
FAILURE_TRACEBACK_MARK = re.compile(r"Traceback \(most recent call last\):")
FAILURE_DIAG_MARK = re.compile(
    r"FAIL|Error|ERROR:|Exception|terminate called|Aborted|AssertionError"
    r"|AddressSanitizer|ThreadSanitizer|UndefinedBehaviorSanitizer"
)
_NON_DIAG_BANNER_LINE = re.compile(r"^\s*\[\s*(?:RUN|PASS|OK)\s*\]")
_UNITTEST_HEADER_LINE = re.compile(r"^(?:ERROR|FAIL):")
_PYTHON_ENV_STRIP = frozenset({"PYTHONHOME", "__PYVENV_LAUNCHER__"})
_UV_ENV_STRIP = frozenset({"VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"})
_EXPLICIT_PYTHON_ENV = "VEHICLE_SIL_PYTHON"


def _has_env_value(env: Mapping[str, str], name: str, *, windows: bool) -> bool:
    if windows:
        target = name.upper()
        return any(k.upper() == target and bool(v.strip()) for k, v in env.items())
    return bool(env.get(name, "").strip())


def sanitized_python_env(
    base: Mapping[str, str] | None = None,
    *,
    isolate_uv: bool = False,
    respect_explicit_python: bool = False,
    windows: bool | None = None,
) -> dict[str, str]:
    """Return a child environment copy safe for spawning another Python or uv process.

    Never mutates `os.environ` or `base`. Removes inherited `PYTHONHOME` and `__PYVENV_LAUNCHER__`
    (case-insensitively on Windows, exact-case on POSIX), plus `VIRTUAL_ENV`, `UV_PYTHON`,
    `UV_PYTHON_PREFERENCE`, and `UV_NO_MANAGED_PYTHON` when `isolate_uv=True`. When
    `respect_explicit_python=True` and `VEHICLE_SIL_PYTHON` is non-empty, `PYTHONHOME` is preserved
    for that explicit interpreter. Preserves `PYTHONPATH`, `PYTHONUTF8`, and `VEHICLE_SIL_PYTHON`.
    """
    source = os.environ if base is None else base
    is_windows = (os.name == "nt") if windows is None else windows
    strip = set(_PYTHON_ENV_STRIP)
    if respect_explicit_python and _has_env_value(source, _EXPLICIT_PYTHON_ENV, windows=is_windows):
        strip.discard("PYTHONHOME")
    if isolate_uv:
        strip.update(_UV_ENV_STRIP)
    if is_windows:
        strip_upper = {name.upper() for name in strip}
        return {k: v for k, v in source.items() if k.upper() not in strip_upper}
    return {k: v for k, v in source.items() if k not in strip}


def reconfigure_stdio(*, encoding: str | None = None, stderr: bool = False) -> None:
    streams = (sys.stdout, sys.stderr) if stderr else (sys.stdout,)
    kwargs: dict[str, str] = {"errors": "backslashreplace"}
    if encoding is not None:
        kwargs["encoding"] = encoding
    for stream in streams:
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(**kwargs)


def die_usage(prog: str, message: str) -> NoReturn:
    print(f"{prog}: error: {message}", file=sys.stderr)
    sys.exit(2)


def rel(path: Path, root: Path = ROOT) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def validate_tag(prog: str, tag: str) -> str:
    if not TAG_PATTERN.fullmatch(tag):
        die_usage(prog, f"--tag {tag!r}: use letters, digits, '.', '_' and '-' only (it becomes part of file names)")
    return tag


def parse_steps(prog: str, raw: list[str], valid: tuple[str, ...], flag: str = "--only") -> list[str]:
    """Parse comma-separated/repeatable step names and return them in `valid`'s canonical order."""
    chosen: set[str] = set()
    for item in raw:
        parts = [p.strip() for p in item.split(",")]
        if not parts or any(not p for p in parts):
            die_usage(prog, f"{flag} {item!r}: empty step name; valid steps: {', '.join(valid)}")
        for p in parts:
            if p not in valid:
                die_usage(prog, f"unknown step {p!r} in {flag}; valid steps: {', '.join(valid)}")
            chosen.add(p)
    return [step for step in valid if step in chosen]


def clean_lines(text: str, limit: int = LINE_CHARS) -> list[str]:
    return [ANSI.sub("", ln).rstrip()[:limit] for ln in text.splitlines()]


def _clip_line(line: str, limit: int, *, ellipsis: bool = False) -> str:
    if len(line) <= limit:
        return line
    return line[:limit] + (" ..." if ellipsis else "")


def summarize_failure_lines(
    lines: list[str],
    *,
    head_lines: int = SUMMARY_HEAD_LINES,
    tail_lines: int = SUMMARY_TAIL_LINES,
    max_marked: int = SUMMARY_MAX_MARKED,
    line_chars: int = 400,
    clip_ellipsis: bool = False,
) -> list[str]:
    """Summarize a failing output block without hiding its tail or eliding silently.

    Keeps the head and tail of the block, anchors the last `[ RUN ... ]` and
    `Traceback (most recent call last):` lines (plus an immediately preceding `ERROR:`/`FAIL:`
    header) along with up to `max_marked` diagnostic lines in the omitted middle, and inserts
    an explicit `... (N lines omitted) ...` marker wherever lines are skipped.
    """
    trimmed = list(lines)
    while trimmed and not trimmed[-1].strip():
        trimmed.pop()
    if not trimmed:
        return []
    n = len(trimmed)
    head_end = max(0, min(head_lines, n))
    tail_start = max(head_end, n - max(0, tail_lines))

    selected: set[int] = set(range(head_end)) | set(range(tail_start, n))
    if head_end < tail_start:
        last_run = next((i for i in range(n - 1, -1, -1) if FAILURE_RUN_MARK.search(trimmed[i])), None)
        if last_run is not None and head_end <= last_run < tail_start:
            selected.add(last_run)
        last_tb = next((i for i in range(n - 1, -1, -1) if FAILURE_TRACEBACK_MARK.search(trimmed[i])), None)
        if last_tb is not None:
            if head_end <= last_tb < tail_start:
                selected.add(last_tb)
            for back in (1, 2, 3):
                hdr = last_tb - back
                if head_end <= hdr < tail_start and _UNITTEST_HEADER_LINE.match(trimmed[hdr]):
                    selected.add(hdr)
                    break
        marked_added = 0
        for i in range(head_end, tail_start):
            if marked_added >= max_marked:
                break
            if _NON_DIAG_BANNER_LINE.search(trimmed[i]):
                continue
            if FAILURE_DIAG_MARK.search(trimmed[i]):
                selected.add(i)
                marked_added += 1

    ordered = sorted(selected)
    out: list[str] = []

    def append_omitted(count: int) -> None:
        if count > 0:
            unit = "line" if count == 1 else "lines"
            out.append(f"... ({count} {unit} omitted) ...")

    if not ordered:
        append_omitted(n)
        return out
    append_omitted(ordered[0])
    prev: int | None = None
    for idx in ordered:
        if prev is not None and idx > prev + 1:
            append_omitted(idx - prev - 1)
        out.append(_clip_line(trimmed[idx], line_chars, ellipsis=clip_ellipsis))
        prev = idx
    append_omitted(n - 1 - ordered[-1])
    return out


def process_group_kwargs() -> dict[str, object]:
    if os.name == "nt":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def _group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False


def stop_group(process: subprocess.Popen) -> None:
    """Stop a process and everything in its process group."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True)
        return
    # SIGINT first: Playwright then stops the web servers it started (they run in their own process groups).
    for sig, seconds in ((signal.SIGINT, 20), (signal.SIGTERM, 5), (signal.SIGKILL, 1)):
        process.poll()
        if not _group_alive(process.pid):
            return
        try:
            os.killpg(process.pid, sig)
        except ProcessLookupError:
            return
        deadline = time.monotonic() + seconds
        if process.poll() is None:
            try:
                process.wait(timeout=seconds)
            except subprocess.TimeoutExpired:
                pass
        while True:
            process.poll()
            if not _group_alive(process.pid):
                return
            now = time.monotonic()
            if now >= deadline:
                break
            time.sleep(min(0.2, deadline - now))


def _on_sigterm(_signum: int, _frame: object) -> None:
    raise KeyboardInterrupt


def install_sigterm_handler() -> None:
    signal.signal(signal.SIGTERM, _on_sigterm)


if __name__ == "__main__":
    if "-h" in sys.argv[1:] or "--help" in sys.argv[1:]:
        print((__doc__ or "").strip())
    sys.exit(0)
