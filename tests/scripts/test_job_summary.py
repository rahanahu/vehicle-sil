# SPDX-License-Identifier: MIT
"""Tests of scripts/job_summary.py: what a script appends to GitHub Actions' job summary (GITHUB_STEP_SUMMARY),
when it appends nothing, and that an unwritable summary file fails nothing.

    python tests/scripts/test_job_summary.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import job_summary  # noqa: E402

CHECK_DOCS = ROOT / "scripts" / "check-docs.py"
failures: list[str] = []


def check(condition: bool, what: str) -> None:
    if not condition:
        failures.append(what)
        print(f"FAILED: {what}")


def run_summary(summary: Path | str | None, fn, argv: list[str], **extra: str) -> tuple[int | None, str]:
    env = {k: v for k, v in os.environ.items()
           if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
    if summary is not None:
        env[job_summary.SUMMARY_ENV] = str(summary)
    env.update(extra)
    terminal = io.StringIO()
    terminal.reconfigure = lambda **_: None  # type: ignore[attr-defined]
    with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(terminal), contextlib.redirect_stderr(terminal):
        code = job_summary.run(fn, argv)
    return code, terminal.getvalue()


def test_subprocess_passed_and_failed_append(root: Path) -> None:
    """One real subprocess round-trip proving GITHUB_STEP_SUMMARY integration with a real script."""
    (root / "target.md").write_text("# Target\n", encoding="utf-8")
    good = root / "good.md"
    good.write_text("See [the target](target.md).\n", encoding="utf-8")
    bad = root / "bad.md"
    bad.write_text("See [nothing](missing.md).\n", encoding="utf-8")
    summary = root / "summary.md"
    base_env = {k: v for k, v in os.environ.items()
                if k not in (job_summary.SUMMARY_ENV, job_summary.NESTED_ENV, job_summary.ARTIFACT_ENV)}
    base_env[job_summary.SUMMARY_ENV] = str(summary)

    p1 = subprocess.run([sys.executable, str(CHECK_DOCS), str(good)], env=base_env,
                        capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    check(p1.returncode == 0, f"good doc failed: {p1.stdout}{p1.stderr}")
    text = summary.read_text(encoding="utf-8")
    check(text.startswith(f"### `check-docs.py {good}`: passed\n") and f"```text\n{p1.stdout.strip()}\n```" in text, text)
    check("artifact" not in text and "logs" not in text, text)

    p2 = subprocess.run([sys.executable, str(CHECK_DOCS), str(bad)],
                        env={**base_env, job_summary.ARTIFACT_ENV: "logs-python"},
                        capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    check(p2.returncode == 1, f"bad doc exit {p2.returncode}")
    after = summary.read_text(encoding="utf-8")
    check(after.startswith(text), "appended")
    added = after[len(text):]
    check(added.startswith(f"### `check-docs.py {bad}`: FAILED (exit 1)\n") and "missing.md" in added and "artifact `logs-python`" in added, added)
    check("###" not in p2.stdout and p2.stdout.startswith(str(bad)), p2.stdout)


def test_in_process_branches(root: Path) -> None:
    summary = root / "summary.md"

    # Nothing written when env unset, empty, --help/-h, or nested.
    ok_fn = lambda: (print("ok") or 0)
    check(run_summary(None, ok_fn, ["scripts/x.py"])[0] == 0 and not summary.exists(), "unset writes nothing")
    check(run_summary("", ok_fn, ["scripts/x.py"])[0] == 0 and not any(root.glob("*summary*")), "empty writes nothing")
    for flag in ("--help", "-h"):
        check(run_summary(summary, ok_fn, ["scripts/x.py", flag])[0] == 0 and not summary.exists(), f"{flag} writes nothing")
    check(run_summary(summary, ok_fn, ["scripts/x.py"], **{job_summary.NESTED_ENV: "1"})[0] == 0 and not summary.exists(), "nested writes nothing")

    # Unwritable summary (directory or missing parent) fails nothing and keeps failure exit code.
    for where in (root, root / "no" / "such" / "dir" / "summary.md"):
        c0, out0 = run_summary(where, ok_fn, ["scripts/x.py"])
        check(c0 == 0 and out0 == "ok\n", f"unwritable ok ({where}): {c0} {out0!r}")
        c1, _ = run_summary(where, lambda: 1, ["scripts/x.py"])
        check(c1 == 1, f"unwritable fail ({where}): {c1}")

    # Fence escaping, stderr capture, reconfigure delegation, and NESTED_ENV set inside main.
    nested_seen: list[str | None] = []

    def main_fn() -> int:
        nested_seen.append(os.environ.get(job_summary.NESTED_ENV))
        sys.stdout.reconfigure(errors="backslashreplace")
        print("a line with ``` in it")
        print("a warning", file=sys.stderr)
        return 3

    code, term = run_summary(summary, main_fn, ["scripts/x.py", "--tag", "ci"])
    check(code == 3 and term == "a line with ``` in it\na warning\n" and nested_seen == ["1"], f"{code} {term!r} {nested_seen}")
    text = summary.read_text(encoding="utf-8")
    check(text.startswith("### `x.py --tag ci`: FAILED (exit 3)\n") and "````text\na line with ``` in it\na warning\n````" in text, text)
    check("The full logs are the files under build/logs" in text, text)

    # sys.exit(2) is recorded and re-raised.
    summary.unlink()
    try:
        run_summary(summary, lambda: sys.exit(2), ["scripts/x.py"])
        check(False, "sys.exit should propagate")
    except SystemExit as e:
        check(e.code == 2 and "### `x.py`: FAILED (exit 2)" in summary.read_text(encoding="utf-8"), f"sys.exit: {e.code}")

    # Long output is truncated, keeping the head.
    long = "x" * 80 + "\n"
    cut = job_summary.markdown("y.py", 1, long * (job_summary.MAX_CHARS // len(long) + 50), None)
    check(len(cut) < job_summary.MAX_CHARS + 1000 and "(cut after" in cut, "truncation")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        for test in (test_subprocess_passed_and_failed_append, test_in_process_branches):
            d = Path(tmp).resolve() / test.__name__
            d.mkdir()
            test(d)
    print(f"{'FAILED' if failures else 'passed'}: {len(failures)} failures")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
