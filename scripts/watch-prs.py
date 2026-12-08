#!/usr/bin/env python3
"""Wait quietly for pull requests and main's CI, and print short blocks only when you must act.

  python3 scripts/watch-prs.py PR [PR ...] [--main SHA ...]   wait until one of them needs you
  python3 scripts/watch-prs.py --main [SHA]                   only main's CI for SHA (no SHA: main's newest commit
                                                              that has a run, fixed when it starts)
  python3 scripts/watch-prs.py --once [PR ...]                print the state now and exit (no PR: all open ones)
  python3 scripts/watch-prs.py --log RUN                      the failing part of each failed job (full logs saved);
                                                              works while the run is still going
  python3 scripts/watch-prs.py --stop PR|main-SHA             stop the watcher that holds that target

Start it with Bash run_in_background. It prints nothing while things go normally (CI running,
auto-merge about to fire) and exits once, with a block for every target that needs you at that
moment; Claude Code delivers the exit as the task's completion notice. Do not restart it while CI
runs: it waits up to --limit (default 4 h). Its last line "then:" is the command that goes on
watching what is left (a merged pull request is replaced by its merge commit on main); it carries
--seen for what this block told, so that the next watcher does not tell it again.

Events (each block starts "watch-prs: #<PR> <event>" or "watch-prs: main <event>"):
  failed    a check failed on the current head. Said once while other checks still run (the
            failed job's log can be read already), and again when the run has finished (only
            then can it be re-run)
  cancelled checks were cancelled on the current head and none is running
  conflict  the branch conflicts with main
  passed    every check passed, the branch merges cleanly, and auto-merge is off
  stalled   auto-merge is on and every check passed, but it has not merged for --stall seconds;
            or a required check (or any check at all) has not reported for --stall seconds
  merged    merged (clean up; main's CI for the merge commit is watched next)
  closed    closed without merging
  main-passed / main-failed / main-cancelled   main's CI run for SHA finished; a run cancelled
            because a newer merge's run covers it is followed to that newer run
  main-missing  no CI run for SHA appeared within 2 x --stall
  limit     --limit reached with nothing to act on (the state of each target is shown)
  error     gh failed several times in a row (network, authentication, API limit): not a CI result

Only the current head commit counts: after a push, checks and timers start again. Of several
check runs with the same name, the newest counts. One query per poll covers all pull requests.
A target is held by one watcher: a new watcher of a target stops the one that held it; that one
prints which targets it lost and a "then:" for the rest.
Exit: 0 events printed, 1 error, 2 usage (also a pull request that does not exist), 3 stopped.
"""
from __future__ import annotations

import argparse
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

REPO = "rahanahu/vehicle-sil"
WORKFLOW = "ci.yml"
GH = os.environ.get("WATCH_PRS_GH", "gh")
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def _default_state_dir() -> Path:
    override = os.environ.get("WATCH_PRS_STATE")
    if override:
        return Path(override)
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            common = Path(proc.stdout.strip())
            if not common.is_absolute():
                common = (ROOT / common).resolve()
            return common / "watch-prs"
    except (OSError, subprocess.SubprocessError):
        pass
    return ROOT / "build" / "watch-prs"


STATE_DIR = _default_state_dir()
CMD = "python3 scripts/watch-prs.py"
ERRORS_BEFORE_EVENT = 6

PR_FIELDS = """number state merged isDraft headRefOid mergeable mergeStateStatus
 autoMergeRequest{enabledAt} mergeCommit{oid}
 commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){nodes{__typename
  ... on CheckRun{databaseId name status conclusion isRequired(pullRequestNumber:N) checkSuite{workflowRun{databaseId}}}
  ... on StatusContext{context state isRequired(pullRequestNumber:N)}}}}}}}"""

FAILED = {"FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"}
CANCELLED = {"CANCELLED", "STALE"}
JOB_FAILED = ("failure", "timed_out", "startup_failure")


class GhError(Exception):
    pass


class NoSuchPr(Exception):
    pass


def gh(*args: str) -> str:
    try:
        p = subprocess.run([GH, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise GhError(str(e)) from e
    if p.returncode != 0:
        text = (p.stderr or p.stdout).strip()
        m = re.search(r"Could not resolve to a PullRequest with the number of (\d+)", text)
        if m:
            raise NoSuchPr(m.group(1))
        tail = text.splitlines()
        raise GhError(tail[-1] if tail else f"gh exited with {p.returncode}")
    return p.stdout


def gh_json(*args: str):
    try:
        return json.loads(gh(*args))
    except json.JSONDecodeError as e:
        raise GhError(f"gh printed no JSON: {e}") from e


# --- pull requests ------------------------------------------------------------------------

def pr_states(prs: list[int]) -> dict[int, dict]:
    """The state of every pull request, in one GraphQL query."""
    owner, name = REPO.split("/")
    body = " ".join(f"p{n}: pullRequest(number:{n}){{{PR_FIELDS.replace('N)', f'{n})')}}}" for n in prs)
    d = gh_json("api", "graphql", "-f", f'query=query{{repository(owner:"{owner}",name:"{name}"){{{body}}}}}')
    repo = (d.get("data") or {}).get("repository") or {}
    missing = [n for n in prs if not repo.get(f"p{n}")]
    if missing:
        raise NoSuchPr(" ".join(map(str, missing)))
    return {n: parse_pr(repo[f"p{n}"]) for n in prs}


def parse_pr(p: dict) -> dict:
    nodes = p["commits"]["nodes"]
    commit = nodes[0]["commit"] if nodes else {"oid": None, "statusCheckRollup": None}
    latest: dict[str, dict] = {}
    # Checks count only when they belong to the head commit; otherwise none is known yet.
    if commit["oid"] == p["headRefOid"] and commit.get("statusCheckRollup"):
        for c in commit["statusCheckRollup"]["contexts"]["nodes"]:
            if c["__typename"] == "CheckRun":
                state = (c["conclusion"] or "PENDING") if c["status"] == "COMPLETED" else "PENDING"
                run = ((c.get("checkSuite") or {}).get("workflowRun") or {}).get("databaseId")
                chk = {"name": c["name"], "state": state, "required": c["isRequired"], "run": run,
                       "id": c.get("databaseId") or 0}
            else:
                state = "PENDING" if c["state"] in ("PENDING", "EXPECTED") else c["state"]
                chk = {"name": c["context"], "state": state, "required": c["isRequired"], "run": None, "id": 0}
            old = latest.get(chk["name"])
            if old is None or chk["id"] >= old["id"]:  # a re-run or a second run: the newest counts
                latest[chk["name"]] = chk
    return {"n": p["number"], "state": p["state"], "merged": p["merged"], "draft": p["isDraft"],
            "head": p["headRefOid"], "mergeable": p["mergeable"], "merge_state": p["mergeStateStatus"],
            "auto": p["autoMergeRequest"] is not None,
            "merge_commit": (p.get("mergeCommit") or {}).get("oid"), "checks": list(latest.values())}


def required_contexts() -> list[str]:
    try:
        return gh_json("api", f"repos/{REPO}/branches/main/protection/required_status_checks",
                       "-q", "{c:.contexts}")["c"]
    except (GhError, KeyError, TypeError):
        return []  # Not readable: rely on isRequired of the checks that exist.


def summarize(s: dict, required: list[str]) -> dict:
    """Classify the head commit. status is an event, or pending / auto-waiting / missing."""
    checks = s["checks"]
    failed = [c for c in checks if c["state"] in FAILED]
    pending = [c for c in checks if c["state"] == "PENDING"]
    cancelled = [c for c in checks if c["state"] in CANCELLED]
    missing = [r for r in required if r not in {c["name"] for c in checks}] if checks else ["(no check at all)"]
    base = {"failed": failed, "pending": pending, "cancelled": cancelled, "missing": missing}

    def st(status, key=None):
        return {**base, "status": status, "key": key or status}
    if s["merged"]:
        return st("merged")
    if s["state"] == "CLOSED":
        return st("closed")
    if s["mergeable"] == "CONFLICTING":
        return st("conflict")
    if failed:
        return st("failed", "failed:" + ",".join(sorted(f"{c['name']}#{c['id']}" for c in failed))
                  + (":running" if pending else ":finished"))
    if pending:
        return st("pending")
    if cancelled:
        return st("cancelled")
    if missing:
        return st("missing")  # stalled after --stall
    if s["mergeable"] != "MERGEABLE":
        return st("pending")  # GitHub has not computed it yet (UNKNOWN)
    if s["auto"]:
        return st("auto-waiting")  # stalled after --stall
    return st("passed")


def names(cs: list[dict]) -> str:
    return ", ".join(c["name"] + (" [required]" if c["required"] else "") for c in cs)


def runs_of(cs: list[dict]) -> list[int]:
    return sorted({c["run"] for c in cs if c["run"]})


def pr_block(s: dict, sm: dict, event: str, waited: float | None = None) -> str:
    n = s["n"]
    lines = [f"watch-prs: #{n} {event}  head {(s['head'] or '')[:8]}  merge-state {s['merge_state']}"
             f"  auto-merge {'on' if s['auto'] else 'off'}{'  draft' if s['draft'] else ''}"]
    if sm["failed"]:
        lines.append(f"  failed: {names(sm['failed'])}")
    if sm["pending"]:
        lines.append(f"  still running: {names(sm['pending'])}")
    if sm["cancelled"]:
        lines.append(f"  cancelled: {names(sm['cancelled'])}")
    if sm["missing"] and event in ("stalled", "limit"):
        lines.append(f"  not reported: {', '.join(sm['missing'])}")
    nxt = []
    if event == "failed":
        for r in runs_of(sm["failed"]):
            nxt.append(f"{CMD} --log {r}   (the failing part of each failed job; the full log is saved)")
        if not runs_of(sm["failed"]):
            nxt.append(f"a status from outside GitHub Actions failed: gh pr checks {n}")
        if sm["pending"]:
            nxt.append("caused by the change: fix and push. Otherwise wait: re-running is possible only when the run")
            nxt.append("  has finished, and the next watcher tells you then")
        else:
            nxt.append("caused by the change: fix and push. Unrelated and in plans/FLAKY.md: "
                       + "; ".join(f"gh run rerun {r} --failed" for r in runs_of(sm["failed"])))
    elif event == "cancelled":
        for r in runs_of(sm["cancelled"]):
            nxt.append(f"nothing newer replaced it: gh run rerun {r}")
    elif event == "conflict":
        nxt.append("merge origin/main into the branch (no rebase, no force push) and push")
    elif event == "passed":
        nxt.append("merge only when the independent review is done and its findings handled, the pull requests")
        nxt.append(f"  it needs are merged, and it is not a draft: gh pr merge {n} --squash --auto")
    elif event == "stalled" and sm["status"] == "missing":
        lines.append(f"  waited {int(waited or 0) // 60} min for them")
        nxt.append(f"see whether the workflow started for this head: gh run list --commit {s['head']}")
        nxt.append("a run that never started (skipped, outage): push again or re-run it; protection will not let it merge")
    elif event == "stalled":
        lines.append(f"  waited {int(waited or 0) // 60} min with every check passed")
        nxt.append(f"gh pr view {n} --json mergeStateStatus,mergeable,autoMergeRequest,reviewDecision")
        nxt.append("every condition met (required checks, independent review, the pull requests it needs, protection):")
        nxt.append(f"  gh pr merge {n} --disable-auto && gh pr merge {n} --squash --body '<body>'")
        nxt.append("never bypass required checks, the review or the protection; a condition is unmet: fix that")
    elif event == "merged":
        mc = s["merge_commit"]
        lines.append(f"  merge commit {mc[:8]}" if mc else "  merge commit unknown: find it with git log origin/main")
        nxt.append("remove the work tree and branch (plans/RULES.md), add the Changelog line, update your stream file")
    return "\n".join(lines + [f"  next: {x}" for x in nxt])


def seen_hash(head: str | None, key: str) -> str:
    return hashlib.sha1(f"{head} {key}".encode()).hexdigest()[:10]


# --- main's CI ----------------------------------------------------------------------------

def main_runs() -> list[dict]:
    return gh_json("run", "list", "-R", REPO, "--workflow", WORKFLOW, "--branch", "main", "--event", "push",
                   "-L", "30", "--json", "databaseId,headSha,status,conclusion")


def failed_jobs(run: int) -> list[str]:
    try:
        jobs = gh_json("run", "view", str(run), "-R", REPO, "--json", "jobs")["jobs"]
    except (GhError, KeyError):
        return []
    return [j["name"] for j in jobs if j.get("conclusion") in JOB_FAILED]


def full_sha(sha: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{7,40}", sha):
        raise ValueError(f"not a commit SHA: {sha}")
    return sha if len(sha) == 40 else gh("api", f"repos/{REPO}/commits/{sha}", "-q", ".sha").strip()


class MainTarget:
    """main's CI for one commit. Follows a cancelled run to the newer run that covers it."""

    def __init__(self, sha: str):
        self.sha, self.following, self.notes, self.first_seen = sha, None, [], time.monotonic()

    @property
    def name(self) -> str:
        return f"main-{self.sha[:12]}"

    def arg(self) -> str:
        return f"--main {self.sha[:12]}"

    def run(self, runs: list[dict]) -> dict | None:
        runs = sorted(runs, key=lambda r: r["databaseId"])  # run ids grow with time
        while True:
            if self.following is not None:
                run = next((r for r in runs if r["databaseId"] == self.following), None)
            else:
                run = next((r for r in runs if r["headSha"] == self.sha), None)
            if not (run and run["status"] == "completed" and run["conclusion"] in ("cancelled", "skipped")):
                return run
            later = [r for r in runs if r["databaseId"] > run["databaseId"]]
            if not later:
                return run  # cancelled and nothing newer: report it
            nr = later[0]
            self.notes.append(f"  run {run['databaseId']} on {run['headSha'][:8]} was cancelled; "
                              f"followed run {nr['databaseId']} on {nr['headSha'][:8]}, which covers it")
            self.following = nr["databaseId"]

    def block(self, run: dict) -> str:
        ok = run["conclusion"] == "success"
        event = "main-passed" if ok else "main-cancelled" if run["conclusion"] in ("cancelled", "skipped") else "main-failed"
        covers = f"  (covers {self.sha[:8]})" if run["headSha"] != self.sha else ""
        lines = [f"watch-prs: main {event}  run {run['databaseId']}"
                 f" on {run['headSha'][:8]}  {run['conclusion']}{covers}", *self.notes]
        if event == "main-cancelled":
            lines.append(f"  next: no newer run covers it: gh run rerun {run['databaseId']}")
        elif not ok:
            fj = failed_jobs(run["databaseId"])
            if fj:
                lines.append(f"  failed: {', '.join(fj)}")
            lines.append(f"  next: {CMD} --log {run['databaseId']}; caused by your merge or another? "
                         "Unrelated and flaky: add it to plans/FLAKY.md and tell the owner")
        return "\n".join(lines)


# --- pid files ----------------------------------------------------------------------------

def is_watcher(pid: int) -> bool:
    try:
        return b"watch-prs" in Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False


def holder(target: str) -> int | None:
    try:
        return int((STATE_DIR / f"{target}.pid").read_text())
    except (OSError, ValueError):
        return None


class Lock:
    """Held briefly around the pid files. SIGTERM waits until it is released (its handler takes it too)."""

    def __enter__(self):
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        self.fd = os.open(STATE_DIR / ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)

    def __exit__(self, *_):
        os.close(self.fd)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})


def stop(target: str) -> str | None:
    with Lock():
        pid = holder(target)
        (STATE_DIR / f"{target}.pid").unlink(missing_ok=True)
    if pid and pid != os.getpid() and is_watcher(pid):
        try:
            os.kill(pid, signal.SIGTERM)
            return f"watch-prs: stopped the watcher (pid {pid}) that held {target}"
        except OSError:
            pass
    return None


WATCHING: dict = {"prs": [], "mains": [], "seen": {}}


def on_sigterm(*_):
    me = os.getpid()
    prs = [n for n in WATCHING["prs"] if holder(f"pr{n}") == me]
    mains = [m for m in WATCHING["mains"] if holder(m.name) == me]
    lost = [f"#{n}" for n in WATCHING["prs"] if n not in prs] + \
           [m.name for m in WATCHING["mains"] if m not in mains]
    print(f"watch-prs: stopped  (lost to a newer watcher or --stop: {' '.join(lost) or 'none'})")
    print("\n".join(then(prs, mains, WATCHING["seen"])))
    unregister()
    sys.exit(3)


def register(prs: list[int], mains: list[MainTarget]) -> list[str]:
    WATCHING.update(prs=list(prs), mains=list(mains))
    signal.signal(signal.SIGTERM, on_sigterm)
    notes = []
    with Lock():
        for t in [f"pr{n}" for n in prs] + [m.name for m in mains]:
            pid = holder(t)
            pid_path = STATE_DIR / f"{t}.pid"
            tmp_path = STATE_DIR / f".{t}.pid.{os.getpid()}.tmp"
            with open(tmp_path, "w", encoding="utf-8") as fp:
                fp.write(str(os.getpid()))
                fp.flush()
            os.replace(tmp_path, pid_path)  # before the signal: the old one reads it
            if pid and pid != os.getpid() and is_watcher(pid):
                try:
                    os.kill(pid, signal.SIGTERM)
                    notes.append(f"watch-prs: took {t} from the watcher pid {pid}")
                except OSError:
                    pass
    return notes


def unregister() -> None:
    with Lock():
        for t in [f"pr{n}" for n in WATCHING["prs"]] + [m.name for m in WATCHING["mains"]]:
            if holder(t) == os.getpid():
                (STATE_DIR / f"{t}.pid").unlink(missing_ok=True)


# --- the loop -----------------------------------------------------------------------------

def watch(prs: list[int], mains: list[MainTarget], seen: dict[str, str], a) -> int:
    out = register(prs, mains)
    WATCHING["seen"] = seen
    required = required_contexts() if prs else []
    since: dict[int, tuple[str, float]] = {}  # head -> when it first looked settled (auto-waiting / missing)
    start, errors, last_error = time.monotonic(), 0, ""
    try:
        while True:
            try:
                states = pr_states(prs) if prs else {}
                runs = main_runs() if mains else []
                errors = 0
            except NoSuchPr as e:
                print("\n".join(out + [f"watch-prs: no pull request #{e} in {REPO}: check the number",
                                       *then([n for n in prs if str(n) not in str(e).split()], mains, seen)]))
                return 2
            except (GhError, KeyError, TypeError) as e:
                errors, last_error = errors + 1, str(e)
                if errors >= ERRORS_BEFORE_EVENT:
                    print("\n".join(out + [f"watch-prs: error  gh failed {errors} times in a row: {last_error}",
                                           "  next: not a CI result. Check the network and gh auth status, then start again:",
                                           *then(prs, mains, seen)]))
                    return 1
                time.sleep(min(a.interval * 2 ** errors, max(a.interval, 600)))
                continue
            blocks, left_prs, left_mains, now = [], [], list(mains), time.monotonic()
            new_seen = dict(seen)
            summaries = {}
            for n in prs:
                s = states[n]
                sm = summaries[n] = summarize(s, required)
                event = sm["status"] if sm["status"] in ("merged", "closed", "conflict", "failed", "cancelled", "passed") else None
                waited = None
                if sm["status"] in ("auto-waiting", "missing"):
                    if since.get(n, ("", 0))[0] != s["head"]:
                        since[n] = (s["head"], now)
                    waited = now - since[n][1]
                    if waited >= a.stall:
                        event = "stalled"
                else:
                    since.pop(n, None)
                key = seen_hash(s["head"], "stalled" if event == "stalled" else sm["key"])
                told = seen.get(f"pr{n}")
                same_episode = told == seen_hash(s["head"], "stalled") and sm["status"] in ("auto-waiting", "missing")
                if event and key == told and event not in ("merged", "closed"):
                    event = None  # the previous block told this; wait for a change
                elif key != told and not same_episode:
                    seen.pop(f"pr{n}", None)  # the state moved on: the next occurrence is news again
                    new_seen.pop(f"pr{n}", None)
                if event:
                    new_seen[f"pr{n}"] = key
                    blocks.append(pr_block(s, sm, event, waited))
                if event == "merged":
                    new_seen.pop(f"pr{n}", None)
                    if s["merge_commit"]:
                        left_mains.append(MainTarget(s["merge_commit"]))
                elif event != "closed":
                    left_prs.append(n)
            for m in mains:
                run = m.run(runs)
                if run and run["status"] == "completed":
                    blocks.append(m.block(run))
                    left_mains.remove(m)
                elif run is None and now - m.first_seen >= 2 * a.stall:
                    blocks.append(f"watch-prs: main main-missing  no CI run for {m.sha[:8]} after "
                                  f"{int(2 * a.stall // 60)} min\n  next: gh run list --commit {m.sha}  "
                                  "(a [skip ci] commit has none; otherwise re-run the workflow for it)")
                    left_mains.remove(m)
            if blocks:
                signal.signal(signal.SIGTERM, signal.SIG_IGN)  # the answer is out: a stop now adds nothing
                print("\n".join(out + blocks + then(left_prs, left_mains, new_seen)))
                return 0
            if now - start >= a.limit:
                lines = [f"watch-prs: limit  nothing new to act on in {int(a.limit // 60)} min"]
                for n in prs:
                    sm = summaries[n]
                    lines.append(f"  #{n} {sm['status']}  head {(states[n]['head'] or '')[:8]}"
                                 + (f"  failed: {names(sm['failed'])}" if sm["failed"] else "")
                                 + (f"  running: {names(sm['pending'])}" if sm["pending"] else "")
                                 + (f"  not reported: {', '.join(sm['missing'])}" if sm["missing"] else ""))
                for m in mains:
                    run = m.run(runs)
                    lines.append(f"  {m.name}: " + (f"run {run['databaseId']} {run['status']}" if run else "no run yet"))
                print("\n".join(out + lines + then(prs, mains, new_seen)))
                return 0
            time.sleep(a.interval)
    finally:
        unregister()


def then(prs: list[int], mains: list[MainTarget], seen: dict[str, str]) -> list[str]:
    args = [str(n) for n in prs] + [m.arg() for m in mains]
    args += [f"--seen {t[2:]}:{h}" for t, h in sorted(seen.items()) if t[2:].isdigit() and int(t[2:]) in prs]
    return [f"then: {CMD} {' '.join(args)}   (in the background)"] if prs or mains else ["then: nothing left to watch"]


# --- one-shot commands --------------------------------------------------------------------

def once(prs: list[int]) -> int:
    if not prs:
        prs = [x["number"] for x in gh_json("pr", "list", "-R", REPO, "--state", "open", "--json", "number")]
    required = required_contexts()
    for n, s in sorted(pr_states(prs).items()) if prs else []:
        sm = summarize(s, required)
        print(f"#{n} {(s['head'] or '')[:8]} {sm['status']}  merge-state {s['merge_state']}"
              f"  auto-merge {'on' if s['auto'] else 'off'}{'  draft' if s['draft'] else ''}"
              + (f"  failed: {names(sm['failed'])}" if sm["failed"] else "")
              + (f"  running {len(sm['pending'])}" if sm["pending"] else ""))
    for r in sorted(main_runs(), key=lambda r: r["databaseId"])[-3:]:
        print(f"main run {r['databaseId']} {r['headSha'][:8]} {r['status']} {r['conclusion'] or ''}")
    return 0


PREFIX = re.compile(r"^﻿?(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?")


def excerpt(text: str, limit: int = 40, most: int = 3) -> list[str]:
    """The lines before each ##[error] back to the previous group boundary, without repeats."""
    lines = [PREFIX.sub("", x) for x in text.splitlines()]
    shown, done, out = 0, 0, []
    for i, x in enumerate(lines):
        if not x.startswith("##[error]"):
            continue
        k = i
        while k > done and i - k < limit and not lines[k - 1].startswith(("##[endgroup]", "##[group]")):
            k -= 1
        out += ["  " + (y if len(y) <= 200 else y[:200] + " ...") for y in lines[max(k, done):i + 1]]
        done = i + 1
        shown += 1
        if shown == most:
            break
    return out or ["  (no ##[error] line; read the full log)"]


def logs(run: int) -> int:
    jobs = gh_json("run", "view", str(run), "-R", REPO, "--json", "jobs")["jobs"]
    bad = [j for j in jobs if j.get("conclusion") in JOB_FAILED]
    if not bad:
        print(f"watch-prs: run {run} has no failed job (yet)")
        return 0
    d = STATE_DIR / "logs"
    d.mkdir(parents=True, exist_ok=True)
    for j in bad:
        # The job's own log: available as soon as the job ends, even while the run goes on.
        text = gh("api", "--allow-escape-sequences", f"repos/{REPO}/actions/jobs/{j['databaseId']}/logs")
        path = d / f"{run}-{j['databaseId']}.log"
        path.write_text(text, encoding="utf-8")
        print(f"== {j['name']}  (full log: {path})")
        print("\n".join(excerpt(text)))
    return 0


def main(argv: list[str]) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pr", nargs="*", type=int)
    ap.add_argument("--main", nargs="?", const="", action="append", metavar="SHA",
                    help="also watch main's CI for SHA (repeatable)")
    ap.add_argument("--seen", action="append", default=[], metavar="PR:HASH",
                    help="what a previous block told (copied from its then: line)")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--log", type=int, metavar="RUN")
    ap.add_argument("--stop", metavar="TARGET")
    ap.add_argument("--interval", type=float, default=120, help="seconds between polls (default 120)")
    ap.add_argument("--stall", type=float, default=300, help="seconds before stalled (default 300)")
    ap.add_argument("--limit", type=float, default=4 * 3600, help="seconds before it gives up quietly (default 4 h)")
    a = ap.parse_args(argv)
    try:
        if a.stop:
            if fcntl is None:
                print("watch-prs: --stop requires POSIX (fcntl)", file=sys.stderr)
                return 2
            t = f"pr{a.stop}" if a.stop.isdigit() else a.stop
            if t.startswith("main-"):
                t = f"main-{full_sha(t[5:])[:12]}"
            print(stop(t) or f"watch-prs: no watcher holds {t}")
            return 0
        if a.log is not None:
            return logs(a.log)
        if a.once:
            return once(a.pr)
        if not a.pr and not a.main:
            ap.error("name the pull requests to watch (or --main, --once, --log, --stop)")
        if fcntl is None:
            print("watch-prs: watch mode requires POSIX (fcntl)", file=sys.stderr)
            return 2
        mains = []
        for s in a.main or []:
            if not s:
                runs = sorted(main_runs(), key=lambda r: r["databaseId"])
                if not runs:
                    ap.error("main has no CI run yet: give the SHA")
                s = runs[-1]["headSha"]  # fixed now, so that later merges do not move the target
            mains.append(MainTarget(full_sha(s)))
        seen = {}
        for x in a.seen:
            n, _, h = x.partition(":")
            if not (n.isdigit() and h):
                ap.error(f"--seen takes PR:HASH (got {x})")
            seen[f"pr{n}"] = h
        return watch(sorted(set(a.pr)), mains, seen, a)
    except ValueError as e:
        print(f"watch-prs: {e}", file=sys.stderr)
        return 2
    except NoSuchPr as e:
        print(f"watch-prs: no pull request #{e} in {REPO}", file=sys.stderr)
        return 2
    except GhError as e:
        print(f"watch-prs: gh failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
