"""Tests of scripts/watch-prs.py against a fake gh."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "watch-prs.py"


def _load_watch_prs():
    spec = importlib.util.spec_from_file_location("watch_prs_under_test", SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


WATCH_PRS = _load_watch_prs()


class _FakeClock:
    """Deterministic virtual clock for watch-prs polling/stall/limit tests."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            self.now += seconds


def _make_fake_gh(scenario: dict, mod):
    """In-process fake gh matching FAKE_GH's scenario.json contract and call counting."""
    cnt: dict = {}

    def fake_gh(*args: str) -> str:
        a = list(args)
        path = next((x for x in a if x.startswith("repos/")), "")
        kind = (
            "graphql" if a[:2] == ["api", "graphql"]
            else "joblog" if path.endswith("/logs")
            else "protection" if a[0] == "api"
            else "runs" if a[:2] == ["run", "list"]
            else "view" if a[:2] == ["run", "view"]
            else "other"
        )
        i = cnt.get(kind, 0)
        cnt[kind] = i + 1
        cnt["all"] = cnt.get("all", 0) + 1
        if kind == "graphql":
            asked = re.findall(r"p(\d+): pullRequest", a[-1])
            cnt.setdefault("asked", []).append(asked)
        if cnt["all"] <= scenario.get("fail", 0):
            raise mod.GhError("error connecting to api.github.com")
        if kind == "protection":
            return json.dumps({"c": scenario.get("required", [])})
        if kind == "graphql":
            asked = cnt["asked"][-1]
            prs = scenario["prs"]
            missing = [n for n in asked if n not in prs]
            if missing:
                raise mod.NoSuchPr(missing[0])
            repo = {f"p{n}": prs[n][min(i, len(prs[n]) - 1)] for n in asked}
            return json.dumps({"data": {"repository": repo}})
        if kind == "runs":
            seq = scenario["runs"]
            return json.dumps(seq[min(i, len(seq) - 1)])
        if kind == "view":
            return json.dumps({"jobs": scenario.get("jobs", [])})
        if kind == "joblog":
            return scenario.get("joblog", "")
        return ""

    return fake_gh, cnt

# The fake gh answers from scenario.json. "prs": {number: [state per poll, the last repeats]};
# "runs": [main run list per poll]; "fail": how many first calls fail; "required": protected checks.
# It counts calls by kind in count.json, and records the pull requests each query asked for.
FAKE_GH = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, re, sys
    d = os.environ["FAKE_DIR"]
    with open(os.path.join(d, "scenario.json"), encoding="utf-8") as fp:
        sc = json.load(fp)
    cnt_path = os.path.join(d, "count.json")
    if os.path.exists(cnt_path):
        with open(cnt_path, encoding="utf-8") as fp:
            cnt = json.load(fp)
    else:
        cnt = {}
    a = sys.argv[1:]
    path = next((x for x in a if x.startswith("repos/")), "")
    kind = "graphql" if a[:2] == ["api", "graphql"] else "joblog" if path.endswith("/logs") else \\
           "protection" if a[0] == "api" else \\
           "runs" if a[:2] == ["run", "list"] else "view" if a[:2] == ["run", "view"] else "other"
    i = cnt.get(kind, 0); cnt[kind] = i + 1
    cnt["all"] = cnt.get("all", 0) + 1
    if kind == "graphql":
        cnt.setdefault("asked", []).append(re.findall(r"p(\\d+): pullRequest", a[-1]))
    cnt_tmp = f"{cnt_path}.{os.getpid()}.tmp"
    with open(cnt_tmp, "w", encoding="utf-8") as fp:
        json.dump(cnt, fp)
        fp.flush()
    os.replace(cnt_tmp, cnt_path)
    if cnt["all"] <= sc.get("fail", 0):
        print("error connecting to api.github.com", file=sys.stderr); sys.exit(1)
    if kind == "protection":
        print(json.dumps({"c": sc.get("required", [])}))
    elif kind == "graphql":
        repo = {}
        if any(n not in sc["prs"] for n in cnt["asked"][-1]):
            n = next(n for n in cnt["asked"][-1] if n not in sc["prs"])
            print(f"GraphQL: Could not resolve to a PullRequest with the number of {n}. (repository.p{n})",
                  file=sys.stderr); sys.exit(1)
        for n in cnt["asked"][-1]:
            seq = sc["prs"][n]; repo["p" + n] = seq[min(i, len(seq) - 1)]
        print(json.dumps({"data": {"repository": repo}}))
    elif kind == "runs":
        seq = sc["runs"]; print(json.dumps(seq[min(i, len(seq) - 1)]))
    elif kind == "view":
        print(json.dumps({"jobs": sc.get("jobs", [])}))
    elif kind == "joblog":
        sys.stdout.buffer.write(sc.get("joblog", "").encode("utf-8"))
''')


def check(name, conclusion=None, required=True, run=100, cid=1):
    return {"__typename": "CheckRun", "databaseId": cid, "name": name, "status": "COMPLETED" if conclusion else "IN_PROGRESS",
            "conclusion": conclusion, "isRequired": required, "checkSuite": {"workflowRun": {"databaseId": run}}}


def pr(n=7, head="a" * 40, checks=(), auto=False, merged=False, mergeable="MERGEABLE", ms="BLOCKED", draft=False,
       state=None, commit_oid=None, merge_commit=None):
    return {"number": n, "state": state or ("MERGED" if merged else "OPEN"), "merged": merged, "isDraft": draft,
            "headRefOid": head, "mergeable": mergeable, "mergeStateStatus": ms,
            "autoMergeRequest": {"enabledAt": "x"} if auto else None,
            "mergeCommit": {"oid": merge_commit} if merge_commit else None,
            "commits": {"nodes": [{"commit": {"oid": commit_oid or head,
                                              "statusCheckRollup": {"contexts": {"nodes": list(checks)}}}}]}}


def run(i, sha, status="completed", conclusion="success"):
    return {"databaseId": i, "headSha": sha, "status": status, "conclusion": conclusion if status == "completed" else ""}


RUNNING = [check("linux")]
GREEN = [check("linux", "SUCCESS")]


@unittest.skipUnless(os.name == "posix", "watch-prs.py locking requires POSIX")
class WatchPrs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        fake = self.d / "gh"
        fake.write_text(FAKE_GH)
        fake.chmod(0o755)
        self.env = {**os.environ, "WATCH_PRS_GH": str(fake), "FAKE_DIR": str(self.d),
                    "WATCH_PRS_STATE": str(self.d / "state")}
        self._last_counts: dict = {}

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, scenario, *args, timing=("--interval", "10", "--stall", "45", "--limit", "300")):
        mod = WATCH_PRS
        clock = _FakeClock()
        fake_gh, cnt = _make_fake_gh(scenario, mod)
        self._last_counts = cnt
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        old_state = mod.STATE_DIR
        old_gh = mod.gh
        old_monotonic = mod.time.monotonic
        old_sleep = mod.time.sleep
        old_sigterm = signal.getsignal(signal.SIGTERM)
        old_watching = dict(mod.WATCHING)
        try:
            mod.STATE_DIR = self.d / "state"
            mod.gh = fake_gh
            mod.time.monotonic = clock.monotonic
            mod.time.sleep = clock.sleep
            mod.WATCHING.update(prs=[], mains=[], seen={})
            with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                rc = mod.main([*args, *timing])
        finally:
            mod.STATE_DIR = old_state
            mod.gh = old_gh
            mod.time.monotonic = old_monotonic
            mod.time.sleep = old_sleep
            mod.WATCHING.clear()
            mod.WATCHING.update(old_watching)
            signal.signal(signal.SIGTERM, old_sigterm)
        return rc, out_buf.getvalue()

    def calls(self):
        return self._last_counts

    # --- normal waiting --------------------------------------------------------------------

    def test_quiet_while_running_then_one_block_when_passed(self):
        rc, out = self.go({"prs": {"7": [pr(checks=RUNNING)] * 5 + [pr(checks=GREEN, ms="CLEAN")]}}, "7")
        self.assertEqual(rc, 0)
        self.assertEqual(out.count("watch-prs:"), 1, out)
        self.assertIn("#7 passed", out)
        self.assertIn("independent review", out)
        self.assertIn("scripts/watch-prs.py 7", out)
        self.assertGreaterEqual(self.calls()["graphql"], 6)

    def test_auto_merge_waiting_is_quiet_then_stalled(self):
        rc, out = self.go({"prs": {"7": [pr(checks=GREEN, auto=True, ms="CLEAN")]}}, "7")
        self.assertIn("#7 stalled", out)
        self.assertIn("--disable-auto", out)
        self.assertIn("never bypass", out)
        self.assertGreater(self.calls()["graphql"], 3)

    def test_auto_merge_that_fires_is_merged_and_main_comes_next(self):
        green = pr(checks=GREEN, auto=True, ms="CLEAN")
        done = pr(checks=GREEN, merged=True, merge_commit="c" * 40)
        rc, out = self.go({"prs": {"7": [green, green, done]}}, "7")
        self.assertIn("#7 merged", out)
        self.assertNotIn("stalled", out)
        self.assertIn("scripts/watch-prs.py --main cccccccccccc", out)

    # --- several pull requests -------------------------------------------------------------

    def test_several_prs_in_one_query_per_poll_and_only_the_one_that_needs_you_is_told(self):
        sc = {"prs": {"7": [pr(7, checks=RUNNING)] * 3 + [pr(7, checks=[check("linux", "FAILURE", run=55)])],
                      "8": [pr(8, head="b" * 40, checks=RUNNING)]}}
        rc, out = self.go(sc, "7", "8")
        self.assertIn("#7 failed", out)
        self.assertNotIn("#8", out.split("then:")[0])
        self.assertIn("scripts/watch-prs.py 7 8", out)
        c = self.calls()
        self.assertEqual(c["graphql"], 4)  # one query per poll for both
        self.assertTrue(all(sorted(x) == ["7", "8"] for x in c["asked"]))

    def test_two_events_at_once_are_both_told_and_a_merge_moves_to_main(self):
        sc = {"prs": {"7": [pr(7, merged=True, merge_commit="c" * 40)],
                      "8": [pr(8, head="b" * 40, mergeable="CONFLICTING", ms="DIRTY")],
                      "9": [pr(9, head="d" * 40, checks=RUNNING)]}}
        rc, out = self.go(sc, "7", "8", "9")
        self.assertIn("#7 merged", out)
        self.assertIn("#8 conflict", out)
        self.assertIn("scripts/watch-prs.py 8 9 --main cccccccccccc", out)

    def test_prs_and_main_together(self):
        sha = "e" * 40
        sc = {"prs": {"8": [pr(8, checks=RUNNING)]},
              "runs": [[run(1, sha, "in_progress")], [run(1, sha, "in_progress")], [run(1, sha)]]}
        rc, out = self.go(sc, "8", "--main", sha)
        self.assertIn("main main-passed  run 1 on eeeeeeee", out)
        self.assertIn("scripts/watch-prs.py 8   (in the background)", out)

    # --- failures, repeats, heads ----------------------------------------------------------

    def test_failed_names_check_and_log_command(self):
        rc, out = self.go({"prs": {"7": [pr(checks=[check("linux", "FAILURE", run=55),
                                                     check("tsan", None, required=False)])]}}, "7")
        self.assertIn("#7 failed", out)
        self.assertIn("failed: linux [required]", out)
        self.assertIn("still running: tsan", out)
        self.assertIn("--log 55", out)

    def again(self, out):
        """The arguments of the then: line, to start the next watcher as an agent would."""
        line = next(x for x in out.splitlines() if x.startswith("then: "))
        return line.split("scripts/watch-prs.py ", 1)[1].split("   (")[0].split()

    def test_a_failure_while_others_run_is_told_again_when_the_run_has_finished(self):
        running = pr(checks=[check("linux", "FAILURE"), check("tsan")])
        finished = pr(checks=[check("linux", "FAILURE"), check("tsan", "SUCCESS")])
        rc, out = self.go({"prs": {"7": [running]}}, "7")
        self.assertIn("#7 failed", out)
        self.assertIn("re-running is possible only when the run", out)
        args = self.again(out)
        self.assertIn("--seen", args)
        rc, out = self.go({"prs": {"7": [running] * 3 + [finished]}}, *args)
        self.assertIn("watch-prs: #7 failed", out)
        self.assertIn("gh run rerun 100 --failed", out)

    def test_the_same_failure_is_not_told_twice_but_a_rerun_that_fails_again_is(self):
        failed = pr(checks=[check("linux", "FAILURE")])
        rc, out = self.go({"prs": {"7": [failed]}}, "7")
        args = self.again(out)
        rc, out = self.go({"prs": {"7": [failed]}}, *args, timing=("--interval", "10", "--stall", "45", "--limit", "30"))
        self.assertIn("watch-prs: limit", out)
        self.assertIn("#7 failed  head aaaaaaaa", out)  # the limit block still shows the state
        self.assertNotIn("watch-prs: #7 failed", out)
        rc, out = self.go({"prs": {"7": [failed, pr(checks=RUNNING), failed]}}, *args)
        self.assertIn("watch-prs: #7 failed", out)

    def test_a_rerun_that_fails_again_before_the_next_poll_is_told(self):
        first = pr(checks=[check("linux", "FAILURE", cid=1)])
        rerun = pr(checks=[check("linux", "FAILURE", cid=2)])  # never seen running
        rc, out = self.go({"prs": {"7": [first]}}, "7")
        rc, out = self.go({"prs": {"7": [first, rerun]}}, *self.again(out))
        self.assertIn("watch-prs: #7 failed", out)

    def test_a_seen_that_no_longer_applies_is_not_passed_on(self):
        failed = pr(checks=[check("linux", "FAILURE")])
        rc, out = self.go({"prs": {"7": [failed], "8": [pr(8, checks=RUNNING)]}}, "7", "8")
        args = self.again(out)
        sc = {"prs": {"7": [failed, pr(checks=RUNNING)],
                      "8": [pr(8, checks=RUNNING), pr(8, mergeable="CONFLICTING", ms="DIRTY")]}}
        rc, out = self.go(sc, *args)
        self.assertIn("#8 conflict", out)
        self.assertNotIn("--seen 7:", out)

    def test_a_watcher_started_without_seen_tells_the_current_failure(self):
        # Another agent taking over the pull request has not heard it: nothing is kept on disk.
        failed = pr(checks=[check("linux", "FAILURE")])
        self.go({"prs": {"7": [failed]}}, "7")
        rc, out = self.go({"prs": {"7": [failed]}}, "7")
        self.assertIn("watch-prs: #7 failed", out)

    def test_stalled_is_not_told_again_by_the_next_watcher(self):
        green = pr(checks=GREEN, auto=True, ms="CLEAN")
        rc, out = self.go({"prs": {"7": [green]}}, "7")
        self.assertIn("#7 stalled", out)
        rc, out = self.go({"prs": {"7": [green]}}, *self.again(out),
                          timing=("--interval", "10", "--stall", "25", "--limit", "60"))
        self.assertIn("watch-prs: limit", out)
        self.assertNotIn("watch-prs: #7 stalled", out)

    def test_no_check_at_all_is_stalled_not_pending_forever(self):
        rc, out = self.go({"prs": {"7": [pr(checks=[])]}}, "7")
        self.assertIn("#7 stalled", out)
        self.assertIn("not reported: (no check at all)", out)
        self.assertIn("gh run list --commit", out)

    def test_a_pull_request_that_does_not_exist_is_a_usage_error_at_once(self):
        rc, out = self.go({"prs": {"7": [pr(checks=RUNNING)]}}, "7", "99")
        self.assertEqual(rc, 2)
        self.assertIn("no pull request #99", out)
        self.assertEqual(self.calls()["graphql"], 1)

    def test_of_two_runs_of_the_same_check_the_newest_counts(self):
        rc, out = self.go({"prs": {"7": [pr(checks=[check("linux", "FAILURE", cid=1), check("linux", "SUCCESS", cid=2)],
                                            ms="CLEAN")]}}, "7")
        self.assertIn("#7 passed", out)

    def test_unknown_mergeability_is_not_passed_yet(self):
        sc = {"prs": {"7": [pr(checks=GREEN, mergeable="UNKNOWN", ms="UNKNOWN")] * 3
                      + [pr(checks=GREEN, mergeable="CONFLICTING", ms="DIRTY")]}}
        rc, out = self.go(sc, "7")
        self.assertIn("#7 conflict", out)
        self.assertNotIn("passed", out)

    def test_log_shows_the_summary_before_each_error_once(self):
        log = "\ufeff2026-11-18T12:20:00.1Z Current runner version\n2026-11-18T12:20:00.2Z ##[endgroup]\n" \
              "2026-11-18T12:20:01.0Z linux: FAILED (test)\n2026-11-18T12:20:01.1Z   failed: a.b\n" \
              "2026-11-18T12:20:01.2Z ##[error]first\n2026-11-18T12:20:01.3Z ##[error]Process completed with exit code 1.\n"
        sc = {"jobs": [{"name": "linux", "conclusion": "failure", "databaseId": 9},
                       {"name": "gui", "conclusion": None, "databaseId": 10}], "joblog": log}
        rc, out = self.go(sc, "--log", "55", timing=())
        self.assertEqual(rc, 0)
        self.assertIn("== linux", out)
        self.assertNotIn("gui", out)
        self.assertEqual(out.count("linux: FAILED (test)"), 1)
        self.assertIn("##[error]Process completed", out)
        self.assertNotIn("runner version", out)

    def test_a_new_head_uses_only_its_own_checks(self):
        # The head moved, but the last commit still reports the old one: no checks of the new head yet.
        moved = pr(head="b" * 40, commit_oid="a" * 40, checks=GREEN, ms="CLEAN")
        rc, out = self.go({"prs": {"7": [moved, pr(head="b" * 40, checks=RUNNING),
                                         pr(head="b" * 40, checks=[check("linux", "FAILURE")])]}}, "7")
        self.assertIn("#7 failed  head bbbbbbbb", out)
        self.assertNotIn("passed", out)

    def test_the_stall_timer_restarts_with_a_new_head(self):
        a = pr(head="a" * 40, checks=GREEN, auto=True, ms="CLEAN")
        b_run = pr(head="b" * 40, checks=RUNNING, auto=True)
        b = pr(head="b" * 40, checks=GREEN, auto=True, ms="CLEAN")
        merged = pr(head="b" * 40, merged=True, merge_commit="d" * 40)
        sc = {"prs": {"7": [a] * 3 + [b_run] * 2 + [b] * 3 + [merged]}}
        rc, out = self.go(sc, "7", timing=("--interval", "10", "--stall", "45", "--limit", "300"))
        self.assertIn("#7 merged", out)
        self.assertNotIn("stalled", out)

    def test_required_check_that_never_reports_is_stalled(self):
        rc, out = self.go({"required": ["linux", "windows"], "prs": {"7": [pr(checks=GREEN)]}}, "7")
        self.assertIn("#7 stalled", out)
        self.assertIn("not reported: windows", out)

    def test_conflict(self):
        rc, out = self.go({"prs": {"7": [pr(mergeable="CONFLICTING", ms="DIRTY")]}}, "7")
        self.assertIn("#7 conflict", out)
        self.assertIn("no rebase", out)

    def test_network_errors_are_not_a_ci_failure(self):
        rc, out = self.go({"fail": 3, "prs": {"7": [pr(checks=GREEN, ms="CLEAN")]}}, "7")
        self.assertEqual(rc, 0)
        self.assertIn("#7 passed", out)
        rc, out = self.go({"fail": 100, "prs": {"7": [pr()]}}, "7")
        self.assertEqual(rc, 1)
        self.assertIn("watch-prs: error", out)
        self.assertIn("not a CI result", out)
        self.assertIn("scripts/watch-prs.py 7", out)

    # --- main ------------------------------------------------------------------------------

    def test_main_waits_for_its_own_sha_not_the_newest_run(self):
        sha = "e" * 40
        runs1 = [run(1, sha, "in_progress"), run(2, "f" * 40, "queued")]
        runs2 = [run(1, sha), run(2, "f" * 40, "in_progress")]
        rc, out = self.go({"runs": [runs1, runs1, runs2]}, "--main", sha)
        self.assertIn("main main-passed  run 1 on eeeeeeee", out)
        self.assertIn("then: nothing left to watch", out)

    def test_main_cancelled_run_is_followed_to_the_run_that_covers_it(self):
        sha = "e" * 40
        runs1 = [run(1, "0" * 40, "in_progress"), run(2, sha, "completed", "cancelled"), run(3, "f" * 40, "queued")]
        runs2 = [run(1, "0" * 40), run(2, sha, "completed", "cancelled"), run(3, "f" * 40, "completed", "failure")]
        sc = {"runs": [runs1, runs2], "jobs": [{"name": "windows", "conclusion": "failure"}]}
        rc, out = self.go(sc, "--main", sha)
        self.assertIn("main-failed  run 3 on ffffffff  failure  (covers eeeeeeee)", out)
        self.assertEqual(out.count("run 2 on eeeeeeee was cancelled"), 1)
        self.assertIn("failed: windows", out)

    def test_main_cancelled_with_nothing_newer_is_not_called_failed(self):
        sha = "e" * 40
        rc, out = self.go({"runs": [[run(2, sha, "completed", "cancelled")]]}, "--main", sha)
        self.assertIn("main main-cancelled", out)
        self.assertIn("gh run rerun 2", out)

    # --- stopping and replacing ------------------------------------------------------------

    def wait_pid(self, target, pid):
        f = self.d / "state" / f"{target}.pid"
        for _ in range(200):
            if f.exists() and f.read_text() == str(pid):
                return
            time.sleep(0.02)
        self.fail(f"{target} was not registered by {pid}")

    def test_a_new_watcher_of_a_target_replaces_the_old_and_stop_ends_it(self):
        (self.d / "scenario.json").write_text(json.dumps({"prs": {"7": [pr(checks=RUNNING)],
                                                                  "8": [pr(8, checks=RUNNING)]}}))
        base = [sys.executable, str(SCRIPT), "--interval", "0.05", "--limit", "20"]
        first = subprocess.Popen(base + ["7", "8"], stdout=subprocess.PIPE, text=True, env=self.env)
        self.wait_pid("pr8", first.pid)
        second = subprocess.Popen(base + ["8"], stdout=subprocess.PIPE, text=True, env=self.env)
        self.assertEqual(first.wait(timeout=10), 3)
        said = first.stdout.read()
        first.stdout.close()
        self.assertIn("watch-prs: stopped  (lost to a newer watcher or --stop: #8)", said)
        self.assertIn("scripts/watch-prs.py 7   (in the background)", said)  # what it still held
        self.wait_pid("pr8", second.pid)
        self.assertFalse((self.d / "state" / "pr7.pid").exists())  # the first cleaned up after itself
        out = subprocess.run([sys.executable, str(SCRIPT), "--stop", "8"], capture_output=True, text=True,
                             env=self.env).stdout
        self.assertIn(f"stopped the watcher (pid {second.pid}) that held pr8", out)
        self.assertEqual(second.wait(timeout=10), 3)
        second.stdout.close()
        self.assertFalse((self.d / "state" / "pr8.pid").exists())

    def test_usage(self):
        p = subprocess.run([sys.executable, str(SCRIPT)], capture_output=True, text=True, env=self.env)
        self.assertEqual(p.returncode, 2)
        self.assertIn("name the pull requests", p.stderr)

    def test_cli_subprocess_with_fake_gh(self):
        (self.d / "scenario.json").write_text(json.dumps({"prs": {"7": [pr(checks=GREEN, ms="CLEAN")]}}))
        p_ok = subprocess.run(
            [sys.executable, str(SCRIPT), "7", "--interval", "0.01", "--limit", "30"],
            capture_output=True, text=True, env=self.env, timeout=30,
        )
        self.assertEqual(p_ok.returncode, 0, p_ok.stderr)
        self.assertIn("#7 passed", p_ok.stdout)

        p_missing = subprocess.run(
            [sys.executable, str(SCRIPT), "7", "99", "--interval", "0.01", "--limit", "30"],
            capture_output=True, text=True, env=self.env, timeout=30,
        )
        self.assertEqual(p_missing.returncode, 2, p_missing.stderr)
        self.assertIn("no pull request #99", p_missing.stdout)


class WatchPrsCrossPlatform(unittest.TestCase):
    """Tests that run on Linux and Windows (mocking non-POSIX fcntl=None and testing _default_state_dir)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        self.fake_gh = self.d / "gh"
        self.fake_gh.write_text(FAKE_GH, encoding="utf-8")
        if os.name == "posix":
            self.fake_gh.chmod(0o755)
        self.env = {**os.environ, "FAKE_DIR": str(self.d), "WATCH_PRS_GH": str(self.fake_gh),
                    "WATCH_PRS_STATE": str(self.d / "state")}

    def tearDown(self):
        self.tmp.cleanup()

    def _run_without_fcntl(self, args: list[str], extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        # Block `import fcntl` via sys.meta_path to exercise the Windows code path on Linux.
        harness = textwrap.dedent(f"""\
            import runpy, sys
            class _NoFcntl:
                def find_spec(self, name, path, target=None):
                    if name == "fcntl":
                        raise ImportError("simulated Windows without fcntl")
                    return None
            sys.meta_path.insert(0, _NoFcntl())
            sys.argv = [{str(SCRIPT)!r}, *{args!r}]
            runpy.run_path({str(SCRIPT)!r}, run_name="__main__")
        """)
        env = {**self.env, **(extra_env or {})}
        return subprocess.run([sys.executable, "-B", "-c", harness], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", env=env)

    @unittest.skipUnless(os.name == "posix", "fake gh uses #!/usr/bin/env python3")
    def test_utf8_bom_and_non_ascii_log_under_c_locale(self):
        log_text = "\ufeff2026-12-06T00:00:00Z ##[error]失敗: boom\n"
        (self.d / "scenario.json").write_text(json.dumps({
            "jobs": [{"databaseId": 99, "name": "linux", "conclusion": "failure"}],
            "joblog": log_text,
        }), encoding="utf-8")
        c_env = {**self.env, "LC_ALL": "C", "LANG": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"}
        p = subprocess.run([sys.executable, "-B", str(SCRIPT), "--log", "100"],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", env=c_env)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("boom", p.stdout)
        saved = (self.d / "state" / "logs" / "100-99.log").read_text(encoding="utf-8")
        self.assertEqual(saved, log_text)

    @unittest.skipUnless(os.name == "posix", "fake gh uses #!/usr/bin/env python3")
    def test_without_fcntl_modes_and_fail_fast(self):
        (self.d / "scenario.json").write_text(json.dumps({
            "prs": {"7": [pr(checks=[check("all checks", "SUCCESS")])]},
            "runs": [[]],
            "jobs": [{"databaseId": 99, "name": "linux", "conclusion": "failure"}],
            "joblog": "2026-12-06T00:00:00Z ##[error]boom\n",
        }), encoding="utf-8")

        p_help = self._run_without_fcntl(["--help"])
        self.assertEqual(p_help.returncode, 0, p_help.stderr)

        p_once = self._run_without_fcntl(["--once", "7"])
        self.assertEqual(p_once.returncode, 0, p_once.stderr)
        self.assertIn("#7", p_once.stdout)

        p_log = self._run_without_fcntl(["--log", "100"])
        self.assertEqual(p_log.returncode, 0, p_log.stderr)
        self.assertIn("boom", p_log.stdout)

        # Reset fake gh call counter and verify --stop and watch modes fail fast with 0 gh calls.
        cnt_file = self.d / "count.json"
        cnt_file.unlink(missing_ok=True)
        for args, expected in (
            (["--stop", "7"], "--stop requires POSIX"),
            (["7"], "watch mode requires POSIX"),
            (["--main"], "watch mode requires POSIX"),
            (["--main", "abcdef1"], "watch mode requires POSIX"),
        ):
            with self.subTest(args=args):
                p = self._run_without_fcntl(args)
                self.assertEqual(p.returncode, 2, p.stderr)
                self.assertIn(expected, p.stderr)
        self.assertFalse(cnt_file.exists(), "non-POSIX fail-fast must not invoke gh")

    def test_default_state_dir_override_worktree_and_nongit(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("watch_prs_mod", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # 1. Explicit WATCH_PRS_STATE override
        old_env = os.environ.get("WATCH_PRS_STATE")
        try:
            os.environ["WATCH_PRS_STATE"] = str(self.d / "override")
            self.assertEqual(mod._default_state_dir(), self.d / "override")
        finally:
            if old_env is None:
                os.environ.pop("WATCH_PRS_STATE", None)
            else:
                os.environ["WATCH_PRS_STATE"] = old_env

        # 2. Non-git directory falls back to <ROOT>/build/watch-prs
        nongit = self.d / "nongit"
        nongit.mkdir()
        old_root = mod.ROOT
        try:
            os.environ.pop("WATCH_PRS_STATE", None)
            mod.ROOT = nongit
            self.assertEqual(mod._default_state_dir(), nongit / "build" / "watch-prs")

            # 3. Git repo and linked worktree resolve to the same <main>/.git/watch-prs
            repo = self.d / "repo"
            repo.mkdir()
            git_env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                       "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
            subprocess.run(["git", "init", "-q"], cwd=repo, env=git_env, check=True)
            (repo / "a.txt").write_text("hi\n", encoding="utf-8")
            subprocess.run(["git", "add", "a.txt"], cwd=repo, env=git_env, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, env=git_env, check=True)
            wt = self.d / "linked_wt"
            subprocess.run(["git", "worktree", "add", "-q", "-b", "wt", str(wt)], cwd=repo, env=git_env, check=True)
            mod.ROOT = repo
            main_state = mod._default_state_dir()
            mod.ROOT = wt
            wt_state = mod._default_state_dir()
            self.assertEqual(main_state, (repo / ".git" / "watch-prs").resolve())
            self.assertEqual(wt_state, main_state)
        finally:
            mod.ROOT = old_root
            if old_env is not None:
                os.environ["WATCH_PRS_STATE"] = old_env


if __name__ == "__main__":
    unittest.main()
