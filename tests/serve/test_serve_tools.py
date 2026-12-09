# SPDX-License-Identifier: MIT
"""The tools of tests/serve on made-up data, without a launcher: the digest leaves out exactly what changes from
process to process, and the Events v4 stream check finds each kind of broken stream."""
import copy
import errno
import os
import pathlib
import tempfile
import unittest
from unittest import mock

from serve_digest import deterministic, differences, digest, first_points_ms, first_time_ms, stream_problems
from serve_support import (
    WINDOWS,
    asan_built,
    format_fd_diff,
    format_resources,
    is_unobservable_fd,
    resources,
    settled_resources,
    slope,
    stable_resources,
)

RESULT = {
    "vehicle_sil_run": 3, "vehicle_sil": "0.0.0", "file": "sim.yaml", "result": "passed", "end": "completed", "ok": True,
    "message": "The run reached its end without errors", "strict": False, "errors": 0, "warnings": 1, "notes": 0,
    "simulation": "reached_stop_at", "interrupted_by": None, "registry_uri": "silkit://127.0.0.1:40001", "stop_at_ms": 500,
    "timing": {"speed": "max", "time_step_ms": 10, "ecu_step_ms": 10, "step_delay_ms": 0, "late_tolerance_ms": 10,
               "sim_ms": 500, "wall_ms": 31, "actual_speed": 16.1, "paced_steps": 0, "late_steps": 0, "max_late_ms": 0,
               "slipped_ms": 0, "late_ms": 0, "paused_ms": 0},
    "participants": [{"name": "T1", "required": True, "enabled": True, "manual": False, "for_network": None,
                      "ended": "exited", "exit_code": 0, "signal": None, "left_processes": False,
                      "log": "/tmp/a/T1.log", "control_link": {"state": "connected", "variables": 5}}],
    "outside": [], "traffic": {"networks": []}, "findings": [],
    "check": {"result": "passed", "findings": [], "registry_uri": None,
              "time_lock": {"locked": False, "because": []}},
    "scenario": {"file": "vt0.yaml", "name": "vt0", "status": "passed", "over_at_ms": 510, "steps": []},
    "timeline": "/tmp/a/tl-0001.json",
}
TIMELINE = {"vehicle_sil_timeline": 2, "vehicle_sil": "0.0.0", "file": "/tmp/a/sim.yaml",
            "variant": None, "params": {}, "time_step_ms": 10, "scenario": {"file": "/tmp/a/vt0.yaml", "name": "vt0"},
            "recorded_to_ms": 500,
            "variables": [], "steps": [], "series": [{"variable": "T1.ticks", "points": [[0, 1], [10, 2]]}],
            "lines": [], "findings": [], "limits": {}}


class DigestTest(unittest.TestCase):
    def test_what_changes_from_process_to_process_is_left_out(self):
        other = copy.deepcopy(RESULT)
        other["registry_uri"] = "silkit://127.0.0.1:40999"
        other["timing"]["wall_ms"] = 900
        other["timing"]["actual_speed"] = 0.5
        other["participants"][0]["log"] = "/tmp/b/T1.log"
        other["timeline"] = "/tmp/b/tl-0002.json"
        other_tl = copy.deepcopy(TIMELINE)
        other_tl["file"] = "/tmp/b/sim.yaml"
        other_tl["scenario"]["file"] = "/tmp/b/vt0.yaml"
        self.assertEqual(digest(RESULT, TIMELINE), digest(other, other_tl))
        self.assertEqual(differences(deterministic(RESULT, TIMELINE), deterministic(other, other_tl)), [])

    def test_what_the_simulation_did_is_kept(self):
        for change in (lambda r, t: r["timing"].__setitem__("sim_ms", 510),
                       lambda r, t: r.__setitem__("result", "failed"),
                       lambda r, t: r["participants"][0].__setitem__("exit_code", 3),
                       lambda r, t: r["findings"].append({"severity": "warning", "code": "x", "message": "m"}),
                       lambda r, t: r["check"]["time_lock"].__setitem__("locked", True),
                       lambda r, t: r["scenario"].__setitem__("over_at_ms", 520),
                       lambda r, t: t.__setitem__("recorded_to_ms", 510),
                       lambda r, t: t["series"][0]["points"].__setitem__(0, [10, 1])):
            r, t = copy.deepcopy(RESULT), copy.deepcopy(TIMELINE)
            change(r, t)
            self.assertNotEqual(digest(RESULT, TIMELINE), digest(r, t))
            self.assertNotEqual(differences(deterministic(RESULT, TIMELINE), deterministic(r, t)), [])
        self.assertNotEqual(digest(RESULT), digest(RESULT, TIMELINE))

    def test_differences_name_the_key(self):
        r = copy.deepcopy(RESULT)
        r["timing"]["sim_ms"] = 510
        self.assertEqual(differences(deterministic(RESULT), deterministic(r)), ["result.timing.sim_ms: 500 != 510"])

    def test_first_times(self):
        self.assertEqual(first_time_ms([{"event": "phase"}, {"event": "time", "sim_ms": 0}, {"event": "time", "sim_ms": 9}]), 0)
        self.assertIsNone(first_time_ms([{"event": "phase"}]))
        self.assertEqual(first_points_ms(TIMELINE), [0])

    def test_slope(self):
        self.assertAlmostEqual(slope([1, 3, 5, 7]), 2.0)
        self.assertEqual(slope([4]), 0.0)

    def test_asan_built(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(asan_built())
        for off in ("OFF", "off", "0", "false", "no", ""):
            with mock.patch.dict(os.environ, {"VEHICLE_SIL_SERVE_ASAN": off}, clear=True):
                self.assertFalse(asan_built(), off)
        for on in ("ON", "on", "1", "true", "yes"):
            with mock.patch.dict(os.environ, {"VEHICLE_SIL_SERVE_ASAN": on}, clear=True):
                self.assertTrue(asan_built(), on)


L = "0123456789abcdef"


def stream(*lines):
    """Lines with seq and t_ms filled in."""
    out = []
    for i, line in enumerate(lines):
        e = dict(line)
        e.setdefault("seq", i)
        e.setdefault("t_ms", i)
        out.append(e)
    return out


def good():
    r1, r2 = f"{L}-1", f"{L}-2"
    return stream(
        {"event": "hello", "launcher": L, "vehicle_sil_events": 4},
        {"event": "status", "id": None, "launcher_state": "unprepared"},
        {"event": "heartbeat"},
        {"event": "run_start", "run": r1, "id": 7},
        {"event": "status", "id": None, "launcher_state": "running", "active_run_id": r1},
        {"event": "phase", "run": r1, "phase": "checking"},
        {"event": "state", "run": r1, "rev": 1},
        {"event": "heartbeat", "run": r1},
        {"event": "command", "accepted": False, "reason": "busy", "id": 8},
        {"event": "state", "run": r1, "rev": 3},
        {"event": "log_dropped", "run": r1, "count": 2},
        {"event": "result", "run": r1, "launcher_ends": False, "status": {"launcher_state": "unprepared"}, "result": {"result": "passed"}},
        {"event": "command", "accepted": False, "reason": "run-changed", "asked_run": r1},
        {"event": "run_start", "run": r2, "id": 9},
        {"event": "status", "id": None, "launcher_state": "running", "active_run_id": r2},
        {"event": "state", "run": r2, "rev": 1},
        {"event": "result", "run": r2, "launcher_ends": True, "status": {"launcher_state": "ending"}, "result": {"result": "passed"}},
    )


class StreamTest(unittest.TestCase):
    def assertProblem(self, events, part):
        problems = stream_problems(events)
        self.assertTrue(any(part in p for p in problems), f"no problem with {part!r} in {problems}")

    def test_a_good_stream_has_no_problem(self):
        self.assertEqual(stream_problems(good()), [])
        self.assertEqual(stream_problems(stream({"event": "hello", "launcher": L},
                                                {"event": "result", "result": {"result": "usage"}})), [])

    def test_each_broken_rule_is_found(self):
        r1 = f"{L}-1"
        e = good()
        del e[5]
        self.assertProblem(e, "a line is missing")
        e = good()
        e[6]["t_ms"] = 1
        self.assertProblem(e, "t_ms goes back")
        e = good()
        e[0], e[1] = e[1], e[0]
        for i, x in enumerate(e):
            x["seq"] = i
        self.assertProblem(e, "the first line is not hello")
        e = good()
        del e[0]["launcher"]
        self.assertProblem(e, "hello has no")
        e = good()
        e[5] = {"event": "phase", "seq": 5, "t_ms": 5, "phase": "checking"}
        self.assertProblem(e, "without the Run inside the window")
        e = good()
        e[12] = {"event": "log", "seq": 12, "t_ms": 12, "run": r1}
        self.assertProblem(e, f"a line of Run {r1} after its result")
        e = good()
        e[1] = {"event": "heartbeat", "seq": 1, "t_ms": 1}
        self.assertProblem(e, "run_start before the initial status")
        e = good()
        e[7] = {"event": "idle", "seq": 7, "t_ms": 7}
        self.assertProblem(e, "legacy idle event")
        e = good()
        e[9]["rev"] = 1
        self.assertProblem(e, "rev 1 does not grow")
        e = good()
        e[13]["run"] = f"{L}-3"
        for x in e[15:]:
            if "run" in x:
                x["run"] = f"{L}-3"
        self.assertProblem(e, "not the next number")
        e = good()
        e[13]["run"] = "fedcba9876543210-2"
        for x in e[15:]:
            if "run" in x:
                x["run"] = "fedcba9876543210-2"
        self.assertProblem(e, "is not <launcher")
        e = good()
        del e[11]["launcher_ends"]
        self.assertProblem(e, "without launcher_ends")
        e = good() + [{"event": "status", "seq": 17, "t_ms": 17, "launcher_state": "ending"}]
        self.assertProblem(e, "after the result that said the launcher ends")
        e = good()[:10]
        self.assertProblem(e, "has no result")
        e = good()
        e[12]["accepted"] = True
        self.assertProblem(e, "not a refusal")
        e = good()
        e.insert(2, {"event": "phase", "phase": "checking"})
        for i, x in enumerate(e):
            x["seq"], x["t_ms"] = i, i
        self.assertProblem(e, "phase outside a Run's window")
        e = good()
        e[8]["accepted"] = True
        self.assertProblem(e, "without the Run inside the window")

    def test_status_and_prepare_events_allowed_in_events_v4(self):
        r1 = f"{L}-1"
        e = stream(
            {"event": "hello", "launcher": L, "vehicle_sil_events": 4},
            {"event": "status", "id": None, "launcher_state": "unprepared"},
            {"event": "status", "id": None, "launcher_state": "preparing"},
            {"event": "prepare", "id": 1, "accepted": True, "status": {"launcher_state": "ready"}},
            {"event": "status", "id": 2, "launcher_state": "ready"},
            {"event": "run_start", "run": r1, "id": 3},
            {"event": "status", "id": None, "launcher_state": "running", "active_run_id": r1},
            {"event": "status", "id": 4, "launcher_state": "running", "active_run_id": r1},
            {"event": "prepare", "id": 5, "accepted": False, "reason": "busy"},
            {"event": "result", "run": r1, "launcher_ends": False, "status": {"launcher_state": "ready"}, "result": {"result": "passed"}},
        )
        self.assertEqual(stream_problems(e), [])


class ResourceDiagnosticsTest(unittest.TestCase):
    def _make_proc(self, root: pathlib.Path, pid: int, links: dict[int, str], *, threads: int = 4) -> pathlib.Path:
        proc_pid = root / str(pid)
        fd_dir = proc_pid / "fd"
        fd_dir.mkdir(parents=True)
        (proc_pid / "task" / str(pid)).mkdir(parents=True)
        (proc_pid / "task" / str(pid) / "children").write_text("", encoding="utf-8")
        (proc_pid / "status").write_text(
            f"Name:\tlaunch\nThreads:\t{threads}\nVmRSS:\t1024 kB\nRssAnon:\t512 kB\nVmSize:\t4096 kB\n",
            encoding="utf-8",
        )
        for fd_num, target in links.items():
            link_path = fd_dir / str(fd_num)
            if WINDOWS:
                link_path.write_text(target, encoding="utf-8")
            else:
                os.symlink(target, link_path)
        return fd_dir

    def test_resources_captures_sorted_fd_map_and_skips_unobservable_for_sockets(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = pathlib.Path(tmp)
            links = {10: "socket:[12345]", 0: "/dev/null", 2: "pipe:[99]", 7: "/tmp/vanished"}
            fd_dir = self._make_proc(proc_root, 4242, links)

            real_readlink = os.readlink

            def fake_readlink(path):
                p = pathlib.Path(path)
                if p == fd_dir / "7":
                    raise FileNotFoundError(errno.ENOENT, "No such file or directory", str(p))
                if WINDOWS and p.parent == fd_dir:
                    return links[int(p.name)]
                return real_readlink(path)

            with mock.patch("serve_support.os.readlink", side_effect=fake_readlink), \
                 mock.patch("serve_support._listening_inodes", return_value={"12345"}):
                snap = resources(4242, check_listen=True, _proc_root=proc_root)

            self.assertIsNotNone(snap)
            self.assertEqual(snap["fds"], 4)
            self.assertEqual(snap["listen"], 1)
            self.assertEqual(list(snap["fd_map"].keys()), [0, 2, 7, 10])
            self.assertEqual(snap["fd_map"][0], "/dev/null")
            self.assertEqual(snap["fd_map"][2], "pipe:[99]")
            self.assertEqual(snap["fd_map"][10], "socket:[12345]")
            self.assertTrue(is_unobservable_fd(snap["fd_map"][7]), snap["fd_map"][7])
            self.assertIn("ENOENT", snap["fd_map"][7])
            self.assertNotIn("fd_map", format_resources(snap))
            self.assertEqual(format_resources(snap)["fds"], 4)

    def test_settled_resources_retains_fd_map(self):
        snap = {
            "fds": 2,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]"},
        }
        with mock.patch("serve_support.resources", return_value=snap):
            out = settled_resources(4242, {"fds": 2, "threads": 4, "descendants": 0, "listen": 0})
        self.assertEqual(out["fd_map"], {0: "/dev/null", 1: "pipe:[1]"})

    def test_format_fd_diff_cases_never_reads_proc(self):
        before = {"fds": 3, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]"}}
        same = {"fds": 3, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]"}}
        added = {"fds": 4, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]", 9: "anon_inode:[eventfd]"}}
        removed = {"fds": 2, "fd_map": {0: "/dev/null", 1: "pipe:[1]"}}
        rebound = {"fds": 3, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[99]"}}
        unobs_after = {"fds": 3, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "<unobservable: ENOENT>"}}
        unobs_both = {
            "fds": 3,
            "fd_map": {0: "/dev/null", 1: "<unobservable: ENOENT>", 5: "socket:[10]"},
        }

        with mock.patch("serve_support.os.readlink", side_effect=AssertionError("must not read /proc")):
            diff_same = format_fd_diff(before, same, before_label="idle", after_label="baseline")
            self.assertIn("no FD changes", diff_same)
            self.assertIn("+0 added, -0 removed, ~0 rebound, ?0 unobservable", diff_same)

            diff_added = format_fd_diff(before, added, before_label="idle", after_label="baseline")
            self.assertIn("+1 added, -0 removed, ~0 rebound, ?0 unobservable", diff_added)
            self.assertIn("fd 9: anon_inode:[eventfd]", diff_added)

            diff_removed = format_fd_diff(before, removed, before_label="idle", after_label="baseline")
            self.assertIn("+0 added, -1 removed, ~0 rebound, ?0 unobservable", diff_removed)
            self.assertIn("fd 5: socket:[10]", diff_removed)

            diff_rebound = format_fd_diff(before, rebound, before_label="idle", after_label="baseline")
            self.assertIn("+0 added, -0 removed, ~1 rebound, ?0 unobservable", diff_rebound)
            self.assertIn("fd 5: socket:[10] -> socket:[99]", diff_rebound)

            diff_unobs_after = format_fd_diff(before, unobs_after, before_label="idle", after_label="baseline")
            self.assertIn("+0 added, -0 removed, ~1 rebound, ?1 unobservable", diff_unobs_after)
            self.assertIn("fd 5: socket:[10] -> <unobservable: ENOENT>", diff_unobs_after)
            self.assertIn("fd 5: idle=socket:[10], baseline=<unobservable: ENOENT>", diff_unobs_after)

            diff_unobs_both = format_fd_diff(unobs_both, unobs_both, before_label="idle", after_label="baseline")
            self.assertIn("+0 added, -0 removed, ~0 rebound, ?1 unobservable", diff_unobs_both)
            self.assertIn("fd 1: idle=<unobservable: ENOENT>, baseline=<unobservable: ENOENT>", diff_unobs_both)

    def test_stable_resources_skips_transient_and_unobservable_spikes(self):
        steady = {
            "fds": 3,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "pipe:[2]"},
        }
        transient_extra = {
            **steady,
            "fds": 4,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "pipe:[2]", 8: "pipe:[9]"},
        }
        unobservable = {
            **steady,
            "fds": 4,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "pipe:[2]", 8: "<unobservable: ENOENT>"},
        }

        snapshots = [unobservable, transient_extra, steady, steady]
        with mock.patch("serve_support.resources", side_effect=snapshots), \
             mock.patch("serve_support.time.sleep"):
            out = stable_resources(4242, timeout=5.0, poll_interval=0.0)
        self.assertEqual(out, {**steady, "stable": True})
        self.assertNotIn("stable", format_resources(out))
        self.assertNotIn("fd_map", format_resources(out))

    def test_stable_resources_preserves_persistent_fd_leak(self):
        leaked = {
            "fds": 4,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "pipe:[2]", 8: "pipe:[9]"},
        }
        with mock.patch("serve_support.resources", side_effect=[leaked, leaked]), \
             mock.patch("serve_support.time.sleep"):
            out = stable_resources(4242, timeout=5.0, poll_interval=0.0)
        self.assertEqual(out, {**leaked, "stable": True})

    def test_stable_resources_timeout_oscillating_and_test_09_rejects(self):
        import test_serve_isolation

        state_a = {
            "fds": 8,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {i: f"pipe:[{i}]" for i in range(8)},
        }
        state_b = {
            "fds": 9,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {**{i: f"pipe:[{i}]" for i in range(8)}, 8: "/dev/null"},
        }

        def make_osc():
            count = 0

            def _osc(*_args, **_kwargs):
                nonlocal count
                count += 1
                return state_a if count % 2 == 1 else state_b

            return _osc

        clock = iter([0.0, 0.0, 0.0, 0.0, 1e9])
        with mock.patch("serve_support.resources", side_effect=make_osc()), \
             mock.patch("serve_support.time.monotonic", side_effect=lambda: next(clock, 1e9)), \
             mock.patch("serve_support.time.sleep"):
            out = stable_resources(4242, timeout=0.05, poll_interval=0.01)

        self.assertIsNotNone(out)
        self.assertFalse(out["stable"])
        self.assertEqual(out["fds"], 9)
        self.assertEqual(out["unstable_prev"], state_a)
        scalar = format_resources(out)
        self.assertNotIn("fd_map", scalar)
        self.assertNotIn("stable", scalar)
        self.assertNotIn("unstable_prev", scalar)

        class _FakeServe:
            def __init__(self, *_args, env=None, **_kwargs):
                self._env = env or {}
                self.process = mock.Mock(pid=4242)
                self.stderr_text = ""

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def wait(self, *_args, **_kwargs):
                return 4

            def snapshot(self):
                return [
                    {
                        "event": "result",
                        "launcher_ends": True,
                        "result": {"result": "usage", "message": "VEHICLE_SIL_TRACE requires run"},
                    }
                ]

            def ready(self):
                return {}

            def status(self, **_kwargs):
                return {}

            def run_once(self, *_args, **_kwargs):
                raise AssertionError("run_once must not run when idle fails to stabilize")

        tc = test_serve_isolation.ServeIsolationAcceptanceTest("test_09_trace_refused_and_bounded_resources")
        tc.launch = pathlib.Path("/bin/true")
        clock_09 = iter([0.0, 0.0, 0.0, 0.0, 1e9])
        with mock.patch.object(test_serve_isolation, "WINDOWS", False), \
             mock.patch.object(test_serve_isolation, "Scratch"), \
             mock.patch.object(test_serve_isolation, "fx"), \
             mock.patch.object(test_serve_isolation, "Serve", side_effect=_FakeServe), \
             mock.patch.object(test_serve_isolation, "stream_problems", return_value=[]), \
             mock.patch("serve_support.resources", side_effect=make_osc()), \
             mock.patch("serve_support.time.monotonic", side_effect=lambda: next(clock_09, 1e9)), \
             mock.patch("serve_support.time.sleep"):
            with self.assertRaises(AssertionError) as ctx:
                tc.test_09_trace_refused_and_bounded_resources()

        msg = str(ctx.exception)
        self.assertIn("resources did not stabilize at idle", msg)
        self.assertIn("idle_prev [8] -> idle_last [9]", msg)
        self.assertIn("fd 8: /dev/null", msg)

    def test_stable_resources_timeout_persistent_unobservable_and_none(self):
        unobs_1 = {
            "fds": 3,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "<unobservable: ENOENT>"},
        }
        unobs_2 = {
            "fds": 3,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 2: "<unobservable: EACCES>"},
        }
        clock = iter([0.0, 0.0, 1e9])
        with mock.patch("serve_support.resources", side_effect=[unobs_1, unobs_2]), \
             mock.patch("serve_support.time.monotonic", side_effect=lambda: next(clock, 1e9)), \
             mock.patch("serve_support.time.sleep"):
            out = stable_resources(4242, timeout=0.05, poll_interval=0.01)

        self.assertIsNotNone(out)
        self.assertFalse(out["stable"])
        self.assertEqual(out["fd_map"][2], "<unobservable: EACCES>")
        self.assertEqual(out["unstable_prev"], unobs_1)

        clock_none = iter([0.0, 0.0, 1e9])
        with mock.patch("serve_support.resources", side_effect=[unobs_1, None]), \
             mock.patch("serve_support.time.monotonic", side_effect=lambda: next(clock_none, 1e9)), \
             mock.patch("serve_support.time.sleep"):
            out_none = stable_resources(4242, timeout=0.05, poll_interval=0.01)
        self.assertIsNone(out_none)

    def test_format_fd_diff_empty_dict_snapshot_reports_unavailable(self):
        baseline = {"fds": 2, "fd_map": {0: "/dev/null", 1: "pipe:[1]"}}
        diff_empty = format_fd_diff(baseline, {}, before_label="baseline", after_label="run_1")
        self.assertIn("baseline [2] -> run_1 [unavailable]", diff_empty)
        self.assertIn("+0 added, -2 removed, ~0 rebound, ?0 unobservable", diff_empty)

        diff_none = format_fd_diff(baseline, None, before_label="baseline", after_label="after")
        self.assertIn("baseline [2] -> after [unavailable]", diff_none)

        zero_fds = {"fds": 0, "fd_map": {}}
        diff_zero = format_fd_diff(baseline, zero_fds, before_label="baseline", after_label="after")
        self.assertIn("baseline [2] -> after [0]", diff_zero)

    def test_resources_check_listen_reads_custom_proc_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = pathlib.Path(tmp)
            links = {
                0: "/dev/null",
                3: "socket:[987654321]",
                4: "socket:[987654322]",
                5: "socket:[111111111]",
            }
            fd_dir = self._make_proc(proc_root, 4242, links)
            net_dir = proc_root / "net"
            net_dir.mkdir(parents=True)
            header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            (net_dir / "tcp").write_text(
                header
                + "   0: 0100007F:9C40 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 987654321 1 0\n"
                + "   1: 0100007F:9C41 0100007F:9C42 01 00000000:00000000 00:00000000 00000000 1000 0 111111111 1 0\n",
                encoding="utf-8",
            )
            (net_dir / "tcp6").write_text(
                header
                + "   0: 00000000000000000000000000000001:9C43 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 987654322 1 0\n",
                encoding="utf-8",
            )

            real_readlink = os.readlink
            orig_read_text = pathlib.Path.read_text
            read_paths = []

            def fake_readlink(path):
                p = pathlib.Path(path)
                if WINDOWS and p.parent == fd_dir:
                    return links[int(p.name)]
                return real_readlink(path)

            def guarded_read_text(path_self, *args, **kwargs):
                read_paths.append(path_self)
                if path_self.as_posix().startswith("/proc"):
                    raise AssertionError(f"must not read host /proc: {path_self}")
                return orig_read_text(path_self, *args, **kwargs)

            with mock.patch("serve_support.os.readlink", side_effect=fake_readlink), \
                 mock.patch.object(pathlib.Path, "read_text", autospec=True, side_effect=guarded_read_text):
                snap = resources(4242, check_listen=True, _proc_root=proc_root)
            self.assertIsNotNone(snap)
            self.assertEqual(snap["listen"], 2)
            self.assertIn(net_dir / "tcp", read_paths)
            self.assertIn(net_dir / "tcp6", read_paths)

            # Empty custom/net/tcp{,6} must yield listen=0 (never falling back to host /proc/net).
            (net_dir / "tcp").write_text(header, encoding="utf-8")
            (net_dir / "tcp6").write_text(header, encoding="utf-8")
            with mock.patch("serve_support.os.readlink", side_effect=fake_readlink), \
                 mock.patch.object(pathlib.Path, "read_text", autospec=True, side_effect=guarded_read_text):
                snap_empty = resources(4242, check_listen=True, _proc_root=proc_root)
            self.assertIsNotNone(snap_empty)
            self.assertEqual(snap_empty["listen"], 0)

    def test_settled_resources_checks_fd_map_when_present_in_baseline(self):
        baseline = {
            "fds": 3,
            "threads": 4,
            "rss_kb": 100,
            "anon_kb": 50,
            "vm_kb": 200,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]"},
        }
        same_count_swap = {
            **baseline,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[99]"},
        }
        unobservable_same_count = {
            **baseline,
            "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "<unobservable: ENOENT>"},
        }

        with mock.patch("serve_support.resources", side_effect=[same_count_swap, unobservable_same_count, baseline]), \
             mock.patch("serve_support.time.sleep"):
            out = settled_resources(4242, baseline, timeout=5.0)
        self.assertEqual(out, baseline)

        # Backward compatibility: baseline without fd_map still settles on scalar keys.
        legacy_baseline = {"fds": 3, "threads": 4, "descendants": 0, "listen": 0}
        with mock.patch("serve_support.resources", return_value=same_count_swap), \
             mock.patch("serve_support.time.sleep"):
            out_legacy = settled_resources(4242, legacy_baseline, timeout=5.0)
        self.assertEqual(out_legacy, same_count_swap)

    def test_controlled_diff_detects_count_leak_and_same_count_swap(self):
        idle = {"fds": 3, "threads": 4, "descendants": 0, "listen": 0, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]"}}
        leaked = {"fds": 4, "threads": 4, "descendants": 0, "listen": 0, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[10]", 9: "pipe:[20]"}}
        swapped_num = {"fds": 3, "threads": 4, "descendants": 0, "listen": 0, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 8: "socket:[10]"}}
        swapped_target = {"fds": 3, "threads": 4, "descendants": 0, "listen": 0, "fd_map": {0: "/dev/null", 1: "pipe:[1]", 5: "socket:[99]"}}

        self.assertNotEqual(leaked["fds"], idle["fds"])
        self.assertIn("+1 added, -0 removed, ~0 rebound, ?0 unobservable", format_fd_diff(idle, leaked, before_label="idle", after_label="baseline"))

        self.assertEqual(swapped_num["fds"], idle["fds"])
        self.assertNotEqual(swapped_num["fd_map"], idle["fd_map"])
        diff_num = format_fd_diff(idle, swapped_num, before_label="idle", after_label="baseline")
        self.assertIn("+1 added, -1 removed, ~0 rebound, ?0 unobservable", diff_num)
        self.assertIn("fd 8: socket:[10]", diff_num)
        self.assertIn("fd 5: socket:[10]", diff_num)

        self.assertEqual(swapped_target["fds"], idle["fds"])
        self.assertNotEqual(swapped_target["fd_map"], idle["fd_map"])
        diff_target = format_fd_diff(idle, swapped_target, before_label="idle", after_label="baseline")
        self.assertIn("+0 added, -0 removed, ~1 rebound, ?0 unobservable", diff_target)
        self.assertIn("fd 5: socket:[10] -> socket:[99]", diff_target)


if __name__ == "__main__":
    unittest.main()
