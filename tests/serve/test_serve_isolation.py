# SPDX-License-Identifier: MIT
"""Acceptance tests for vehicle_sil_launch serve: stale stdin rejection (#3), event window
isolation (#4), idle signals and run/SIGINT race (#6), stop vs launcher end + close_cut (#7),
fault-injected not_closed_ms Cold fallback (#8), trace refusal and bounded resources (#9)."""
from __future__ import annotations

import json
import os
import pathlib
import signal
import subprocess
import time
import unittest
import unittest.mock

import serve_fixtures as fx
import serve_support
from serve_digest import deterministic, differences, digest, first_time_ms, stream_problems
from serve_support import (
    EXIT_CONTAMINATED,
    EXIT_IDLE_EOF,
    EXIT_INTERRUPTED,
    EXIT_USAGE,
    FAULT_CLOSE_TIMEOUT_ENV,
    FAULT_DELAY_ENV,
    REASON_REAP_UNCONFIRMED,
    REASON_RUN_CHANGED,
    REASON_RUN_REQUIRED,
    Scratch,
    Serve,
    ServeError,
    TRACE_ENV,
    WINDOWS,
    asan_built,
    tsan_built,
    cold,
    descendants,
    env_path,
    fault_delay_built,
    format_fd_diff,
    format_resources,
    is_unobservable_fd,
    run_command,
    runs,
    say,
    scaled,
    settled_resources,
    slope,
    stable_resources,
)


class ServeIsolationAcceptanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.launch = env_path("VEHICLE_SIL_LAUNCH_EXE")

    def test_03_stale_stdin_stop_and_time_refused_50_runs(self) -> None:
        n = runs("VEHICLE_SIL_SERVE_RUNS_STALE", 10)
        scratch = Scratch("iso_stale")
        cfg = fx.bench(scratch, ["T1"])
        scen = fx.vt0_scenario(scratch)
        req = scratch.request("vt0", scenario=scen.name)
        c_ref = cold(self.launch, cfg, req, scratch.timeline("cold"))
        self.assertEqual(c_ref.returncode, 0, c_ref.stderr)
        ref_digest = digest(c_ref.result, c_ref.timeline)

        with Serve(self.launch, cfg, keep_logs=False) as srv:
            srv.ready()
            # Untargeted stop/pause refused with run-required.
            srv.send({"command": "stop", "id": 1})
            e1 = srv.wait_for(lambda e: e.get("event") == "command" and e.get("id") == 1, "run-required stop")
            self.assertFalse(e1["accepted"])
            self.assertEqual(e1["reason"], REASON_RUN_REQUIRED)

            # First run cleanly.
            first = srv.run_once(req, scratch.timeline("hot_0"))
            self.assertEqual(digest(first.result, first.timeline), ref_digest)
            prev_run = first.run

            for i in range(1, n):
                # Send run(N+1) + stale stop(N) + stale pause(N) in one single write.
                tl = scratch.timeline(f"hot_{i}")
                run_id_num = 5000 + i
                stale_id_1 = 6000 + i
                stale_id_2 = 7000 + i
                payload = (
                    json.dumps(run_command(req, tl, command_id=run_id_num)) + "\n"
                    + json.dumps({"command": "stop", "run": prev_run, "id": stale_id_1}) + "\n"
                    + json.dumps({"command": "pause", "run": prev_run, "id": stale_id_2}) + "\n"
                ).encode()
                before = srv.ready()
                srv.send_raw(payload)
                rs = srv.wait_event("run_start", after=before, id=run_id_num)
                cur_run = rs["run"]
                # Wait for phase ended, then immediately send a late stop for cur_run (must never leak to next Run).
                srv.wait_for(lambda e: e.get("event") == "phase" and e.get("run") == cur_run and e.get("phase") == "ended",
                             f"phase ended for {cur_run}")
                # Check cur_run's state BEFORE sending the late stop for cur_run itself: prev_run's stops never leaked!
                win_before = srv.window(cur_run)
                for st in (e for e in win_before if e.get("event") == "state"):
                    self.assertEqual(st.get("stop", {}).get("requests", 0), 0, f"stale stop leaked into {cur_run}")
                srv.send({"command": "stop", "run": cur_run, "id": 8000 + i})
                res = srv.wait_event("result", run=cur_run)
                for cid in (stale_id_1, stale_id_2):
                    ref = srv.wait_for(lambda e, c=cid: e.get("event") == "command" and e.get("id") == c, f"refusal {cid}")
                    self.assertFalse(ref["accepted"])
                    self.assertEqual(ref["reason"], REASON_RUN_CHANGED)
                    self.assertEqual(ref.get("asked_run"), prev_run)
                    self.assertNotIn("run", ref)
                self.assertEqual(res["result"]["result"], "passed", f"run {i}")
                from serve_support import read_json
                self.assertEqual(digest(res["result"], read_json(tl)), ref_digest)
                prev_run = cur_run

            srv.close_input()
            self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
            self.assertEqual(stream_problems(srv.snapshot()), [])

    def test_04_events_isolation_and_per_run_log_dir(self) -> None:
        n = runs("VEHICLE_SIL_SERVE_RUNS_EVENTS", 10)
        scratch = Scratch("iso_events")
        # ECU that emits log lines every step.
        cfg = fx.bench(scratch, ["T1"], behaviour="variables talk BUS log-every-step")
        scen = fx.vt0_scenario(scratch)
        req_scen = scratch.request("scen", scenario=scen.name)
        req_paused = scratch.request("paused", start_paused=True, stop_at_ms=100)
        log_dir = scratch.path("logs")

        run_ids = []
        with Serve(self.launch, cfg, arguments=["--log-dir", str(log_dir)], keep_logs=False) as srv:
            srv.ready()
            for i in range(n):
                if i % 4 == 2:
                    # Run with start_paused + step + resume.
                    srv.ready()
                    run_handle = srv.start(request=req_paused)
                    rid = run_handle.id
                    run_ids.append(rid)
                    run_handle.wait_for_event("state", paused=True)
                    run_handle.send({"command": "step", "ms": 20, "id": 9000 + i * 10})
                    run_handle.send({"command": "resume", "id": 9000 + i * 10 + 1})
                    res = run_handle.wait()
                    self.assertEqual(res["result"], "passed")
                else:
                    rec = srv.run_once(req_scen)
                    run_ids.append(rec.run)
                    self.assertEqual(rec.result["result"], "passed")
            srv.close_input()
            self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
            self.assertEqual(srv.bad_lines, [])
            self.assertEqual(stream_problems(srv.snapshot()), [])

        # Per-run log directories exist and are separated by Run ID.
        for rid in (run_ids[0], run_ids[-1]):
            self.assertTrue((log_dir / rid / "T1.log").is_file(), f"missing log for {rid}")

    def _run_sigint_race(self, cfg: pathlib.Path, req_long: pathlib.Path, indices: range) -> None:
        # A-M1 race: send run command and SIGINT concurrently, repeated.
        for i in indices:
            with Serve(self.launch, cfg, keep_logs=False) as srv:
                srv.ready()
                pid = srv.process.pid
                srv.send(run_command(req_long, command_id=1))
                if i % 3 == 1:
                    time.sleep(0.002)
                elif i % 3 == 2:
                    time.sleep(0.010)
                srv.signal(signal.SIGINT)
                code = srv.wait(30)
                self.assertEqual(code, EXIT_INTERRUPTED, f"race iteration {i}")
                self.assertEqual(descendants(pid), [], f"descendants left in race {i}")
                ev = srv.snapshot()
                self.assertEqual(stream_problems(ev), [], f"stream broken in race {i}")
                starts = [e for e in ev if e.get("event") == "run_start"]
                if starts:
                    results = [e for e in ev if e.get("event") == "result"]
                    self.assertEqual(len(results), 1)
                    self.assertTrue(results[0]["launcher_ends"])
                    self.assertEqual(results[0]["result"]["result"], "interrupted")

    def test_06a_idle_signals_eof_stdout_closed_and_run_sigint_race_part1(self) -> None:
        scratch = Scratch("iso_idle_end")
        cfg = fx.bench(scratch, ["T1"])
        long_scen = fx.long_scenario(scratch)
        req_long = scratch.request("long", scenario=long_scen.name)

        # Idle stdin EOF -> exit 0.
        with Serve(self.launch, cfg) as srv:
            srv.ready()
            srv.close_input()
            self.assertEqual(srv.wait(10), EXIT_IDLE_EOF)
            self.assertFalse(any(e.get("event") == "run_start" for e in srv.snapshot()))
            self.assertEqual(stream_problems(srv.snapshot()), [])

        if WINDOWS:
            return

        # Idle SIGINT / SIGTERM / SIGHUP -> exit 130, no run_start, no descendants.
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            with Serve(self.launch, cfg) as srv:
                srv.ready()
                pid = srv.process.pid
                srv.signal(sig)
                self.assertEqual(srv.wait(10), EXIT_INTERRUPTED, f"signal {sig}")
                self.assertFalse(any(e.get("event") == "run_start" for e in srv.snapshot()))
                self.assertEqual(descendants(pid), [])

        # Idle stdout closed -> exit 130 + stderr note.
        proc = subprocess.Popen(
            [str(self.launch), "serve", "--", str(cfg)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True,
        )
        try:
            # Read hello and idle, then close stdout reader.
            for _ in range(2):
                line = proc.stdout.readline()
                self.assertTrue(line)
            proc.stdout.close()
            # Wait for heartbeat to notice closed stdout (1s + margin).
            code = proc.wait(timeout=scaled(10))
            err = proc.stderr.read().decode("utf-8", "replace")
            self.assertEqual(code, EXIT_INTERRUPTED, err)
            self.assertIn("cannot write the events", err)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(scaled(10))
            if proc.stdin:
                proc.stdin.close()
            if proc.stderr:
                proc.stderr.close()

        n_race = runs("VEHICLE_SIL_SERVE_RUNS_RACE", 9)
        self._run_sigint_race(cfg, req_long, range(n_race))

    def test_07_stop_vs_launcher_end_and_close_cut(self) -> None:
        scratch = Scratch("iso_stop")
        cfg = fx.bench(scratch, ["T1"])
        vt0 = fx.vt0_scenario(scratch)
        long_s = fx.long_scenario(scratch)
        req_vt0 = scratch.request("vt0", scenario=vt0.name)
        req_long = scratch.request("long", scenario=long_s.name, speed=1)
        c_vt0 = cold(self.launch, cfg, req_vt0)
        self.assertEqual(c_vt0.returncode, 0, c_vt0.stderr)

        # (a) Targeted stdin stop ends Run only; launcher stays idle and runs next Run.
        # (c) Two targeted stops (Force) also keep launcher alive when close succeeds.
        with Serve(self.launch, cfg) as srv:
            srv.ready()
            for double_stop in (False, True):
                srv.ready()
                run_h = srv.start(request=req_long)
                run_h.wait_for_event("phase", phase="running")
                if double_stop:
                    run_h.request_stop(force=False)
                    res = run_h.stop(force=True)
                else:
                    res = run_h.stop()
                self.assertFalse(run_h.launcher_ends)
                self.assertIn(res["result"], ("stopped", "incomplete"))
                nxt = srv.run_once(req_vt0)
                self.assertEqual(digest(nxt.result), digest(c_vt0.result))
            srv.close_input()
            self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
            self.assertEqual(stream_problems(srv.snapshot()), [])

        # (f) stdin EOF during Run -> interrupted ("end of input"), launcher_ends: true, exit 130.
        with Serve(self.launch, cfg) as srv:
            srv.ready()
            run_h = srv.start(request=req_long)
            run_h.wait_for_event("phase", phase="running")
            srv.close_input()
            res = run_h.wait()
            self.assertTrue(run_h.launcher_ends)
            self.assertEqual(res["result"], "interrupted")
            self.assertEqual(res["interrupted_by"], "end of input")
            self.assertEqual(srv.wait(30), EXIT_INTERRUPTED)
            self.assertEqual(stream_problems(srv.snapshot()), [])

        if not WINDOWS:
            # (d) SIGINT during Run -> interrupted, launcher_ends: true, no idle, exit 130.
            with Serve(self.launch, cfg) as srv:
                srv.ready()
                run_h = srv.start(request=req_long)
                run_h.wait_for_event("phase", phase="running")
                srv.signal(signal.SIGINT)
                res = run_h.wait()
                self.assertTrue(run_h.launcher_ends)
                self.assertEqual(res["result"], "interrupted")
                self.assertEqual(srv.wait(30), EXIT_INTERRUPTED)
                self.assertEqual(stream_problems(srv.snapshot()), [])

            # (e) Double SIGINT during Run -> skips waits, exit 130.
            with Serve(self.launch, cfg) as srv:
                srv.ready()
                run_h = srv.start(request=req_long)
                run_h.wait_for_event("phase", phase="running")
                srv.signal(signal.SIGINT)
                time.sleep(0.05)
                srv.signal(signal.SIGINT)
                self.assertEqual(srv.wait(30), EXIT_INTERRUPTED)

            # (g) SIGKILL launcher -> ECU children die via PDEATHSIG; Serve.close() reports
            # unconfirmed reaping because the launcher died without writing a result.
            with self.assertRaises(ServeError) as kill_ctx:
                with Serve(self.launch, cfg) as srv:
                    srv.ready()
                    run_h = srv.start(request=req_long)
                    ev_p = run_h.wait_for_event("participant", state="started")
                    child_pid = ev_p["pid"]
                    os.kill(srv.process.pid, signal.SIGKILL)
                    srv.process.wait(scaled(10))
                    deadline = time.monotonic() + scaled(5)
                    while pathlib.Path(f"/proc/{child_pid}").exists() and time.monotonic() < deadline:
                        time.sleep(0.05)
                    self.assertFalse(pathlib.Path(f"/proc/{child_pid}").exists(), f"child {child_pid} survived SIGKILL")
            self.assertEqual(kill_ctx.exception.reason, REASON_REAP_UNCONFIRMED)

        # (h) A-M2 + #8: H2 fault injection (test build only).
        if fault_delay_built():
            # Single late stop during close does NOT cut close_within -> no contamination, launcher stays alive.
            env_h = dict(os.environ)
            env_h[FAULT_DELAY_ENV] = str(int(scaled(500)))
            with Serve(self.launch, cfg, env=env_h) as srv:
                srv.ready()
                run_h = srv.start(request=req_vt0)
                run_h.wait_for_event("phase", phase="stopping")
                run_h.wait_for_event("participant", state="ended")
                time.sleep(0.05)
                res = run_h.stop()
                self.assertFalse(run_h.launcher_ends, f"single late stop contaminated launcher: {res}")
                codes = [f.get("code") for f in res.get("findings", [])]
                self.assertNotIn("connection-not-closed", codes)
                # Next run matches Cold.
                nxt = srv.run_once(req_vt0)
                self.assertEqual(digest(nxt.result), digest(c_vt0.result))
                srv.close_input()
                self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
                self.assertEqual(stream_problems(srv.snapshot()), [])

    def test_08_not_closed_ms_contaminates_and_fresh_launcher_matches_cold(self) -> None:
        if not fault_delay_built():
            self.skipTest("VEHICLE_SIL_FAULT_INJECTION is OFF in this build")
        scratch = Scratch("iso_contaminated")
        cfg = fx.bench(scratch, ["T1"])
        vt0 = fx.vt0_scenario(scratch)
        req_vt0 = scratch.request("vt0", scenario=vt0.name)
        c_vt0 = cold(self.launch, cfg, req_vt0)
        self.assertEqual(c_vt0.returncode, 0, c_vt0.stderr)

        # Case A: close_within expires its limit -> connection-not-closed finding, launcher_ends: true, exit 6.
        env_timeout = dict(os.environ)
        env_timeout[FAULT_CLOSE_TIMEOUT_ENV] = str(int(scaled(400)))
        env_timeout[FAULT_DELAY_ENV] = str(int(scaled(1000)))
        with Serve(
            self.launch, cfg, arguments=["--participant-stop-timeout-ms", str(int(scaled(1000)))], env=env_timeout
        ) as srv:
            old_instance = srv.instance
            srv.ready()
            run_h = srv.start(request=req_vt0)
            res = run_h.wait()
            self.assertTrue(run_h.launcher_ends)
            codes = [f.get("code") for f in res.get("findings", [])]
            self.assertIn("connection-not-closed", codes, res)
            code = srv.wait(30)
            self.assertEqual(code, EXIT_CONTAMINATED)
            ev = srv.snapshot()
            self.assertEqual(stream_problems(ev), [])
            # No automatic retry: exactly one run_start.
            self.assertEqual(len([e for e in ev if e.get("event") == "run_start"]), 1)

        # Case B: Force (2 stops during close) cuts close_within immediately -> launcher_ends: true, exit 6.
        env_force = dict(os.environ)
        env_force[FAULT_DELAY_ENV] = "15000"
        with Serve(self.launch, cfg, env=env_force) as srv_f:
            srv_f.ready()
            run_h = srv_f.start(request=req_vt0)
            run_h.wait_for_event("phase", phase="stopping")
            run_h.wait_for_event("participant", state="ended")
            time.sleep(0.05)
            run_h.request_stop(force=False)
            run_h.stop(force=True)
            self.assertTrue(run_h.launcher_ends)
            self.assertEqual(srv_f.wait(30), EXIT_CONTAMINATED)
            self.assertEqual(stream_problems(srv_f.snapshot()), [])

        # Caller starts a fresh launcher without fault delay: new instance, Cold-equivalent result.
        env_clean = dict(os.environ)
        env_clean.pop(FAULT_DELAY_ENV, None)
        env_clean.pop(FAULT_CLOSE_TIMEOUT_ENV, None)
        with Serve(self.launch, cfg, env=env_clean) as srv2:
            self.assertNotEqual(srv2.instance, old_instance)
            rec = srv2.run_once(req_vt0)
            self.assertEqual(rec.run, f"{srv2.instance}-1")
            self.assertEqual(digest(rec.result), digest(c_vt0.result))
            srv2.close_input()
            self.assertEqual(srv2.wait(), EXIT_IDLE_EOF)
            self.assertEqual(stream_problems(srv2.snapshot()), [])

    def _assert_fds_match(
        self,
        before: dict,
        after: dict,
        *,
        context: str,
        before_label: str,
        after_label: str,
    ) -> None:
        if after.get("fds") != before.get("fds"):
            self.assertEqual(
                after.get("fds"),
                before.get("fds"),
                f"fd leak {context}: {format_resources(after)} vs {format_resources(before)}\n"
                f"{format_fd_diff(before, after, before_label=before_label, after_label=after_label)}",
            )
        if after.get("fd_map") != before.get("fd_map"):
            self.assertEqual(
                after.get("fd_map"),
                before.get("fd_map"),
                f"fd swap {context}: {format_resources(after)} vs {format_resources(before)}\n"
                f"{format_fd_diff(before, after, before_label=before_label, after_label=after_label)}",
            )

    def test_09b_fd_swap_same_count_rejected(self) -> None:
        """Guards #728: equal FD counts must still fail when fd_map targets or numbers swap."""
        baseline = {
            "fds": 3,
            "threads": 4,
            "descendants": 0,
            "listen": 0,
            "fd_map": {0: "pipe:[1]", 1: "pipe:[2]", 3: "socket:[100]"},
        }
        rebound = {**baseline, "fd_map": {0: "pipe:[1]", 1: "pipe:[2]", 3: "socket:[200]"}}
        swapped_fd = {**baseline, "fd_map": {0: "pipe:[1]", 1: "pipe:[2]", 4: "socket:[200]"}}

        with self.assertRaises(AssertionError) as cm_rebound:
            self._assert_fds_match(baseline, rebound, context="at run 1", before_label="baseline", after_label="run_1")
        self.assertIn("fd swap", str(cm_rebound.exception))
        self.assertIn("rebound:", str(cm_rebound.exception))
        self.assertIn("socket:[100] -> socket:[200]", str(cm_rebound.exception))

        with self.assertRaises(AssertionError) as cm_swap:
            self._assert_fds_match(baseline, swapped_fd, context="at run 2", before_label="baseline", after_label="run_2")
        self.assertIn("fd swap", str(cm_swap.exception))
        self.assertIn("added:", str(cm_swap.exception))
        self.assertIn("removed:", str(cm_swap.exception))

        # stable_resources and settled_resources must also check fd_map identity, not only fds count.
        with unittest.mock.patch.object(
            serve_support, "resources", side_effect=[baseline, rebound, swapped_fd, swapped_fd]
        ) as mock_res:
            stable = stable_resources(12345, timeout=1.0, poll_interval=0.0)
        self.assertIsNotNone(stable)
        self.assertTrue(stable.get("stable"))
        self.assertEqual(stable["fd_map"], swapped_fd["fd_map"])
        self.assertEqual(mock_res.call_count, 4)

        with unittest.mock.patch.object(serve_support, "resources", side_effect=[rebound, baseline]) as mock_res:
            settled = settled_resources(12345, baseline, timeout=1.0)
        self.assertEqual(settled["fd_map"], baseline["fd_map"])
        self.assertEqual(mock_res.call_count, 2)

    def test_09_trace_refused_and_bounded_resources(self) -> None:
        scratch = Scratch("iso_trace_res")
        cfg = fx.bench(scratch, ["T1"])
        vt0 = fx.vt0_scenario(scratch)
        req = scratch.request("vt0", scenario=vt0.name)

        # T4: serve refuses VEHICLE_SIL_TRACE at startup with exit 4 and guidance to use `run`.
        env_tr = dict(os.environ)
        env_tr[TRACE_ENV] = str(scratch.path("trace_out"))
        with Serve(self.launch, cfg, env=env_tr) as srv:
            code = srv.wait(15)
            self.assertEqual(code, EXIT_USAGE, srv.stderr_text)
            ev = srv.snapshot()
            self.assertEqual(stream_problems(ev), [])
            self.assertEqual(ev[-1]["event"], "result")
            self.assertTrue(ev[-1].get("launcher_ends"))
            self.assertNotIn("run", ev[-1])
            self.assertEqual(ev[-1]["result"]["result"], "usage")
            msg = ev[-1]["result"]["message"]
            self.assertIn("VEHICLE_SIL_TRACE", msg)
            self.assertIn("run", msg)

        # Bounded resources over N Runs (Linux /proc).
        if not WINDOWS:
            n_res = runs("VEHICLE_SIL_SERVE_RUNS_RES", 20)
            rss_series = []
            with Serve(self.launch, cfg, keep_logs=False) as srv:
                srv.ready()
                # Round-trip a status command so the stdin reader thread has started before taking
                # the idle snapshot (initial status is emitted before start_reading_serve_commands).
                srv.status(timeout=scaled(30.0))
                idle = stable_resources(srv.process.pid)
                self.assertIsNotNone(idle)
                self.assertTrue(
                    idle.get("stable"),
                    f"resources did not stabilize at idle: {format_resources(idle)}\n"
                    f"{format_fd_diff(idle.get('unstable_prev'), idle, before_label='idle_prev', after_label='idle_last')}",
                )
                self.assertFalse(
                    any(is_unobservable_fd(target) for target in idle["fd_map"].values()),
                    f"unobservable FDs at idle: {idle['fd_map']}",
                )
                self.assertEqual(idle["descendants"], 0, f"descendants at idle: {format_resources(idle)}")
                self.assertEqual(idle["listen"], 0, f"listening sockets at idle: {format_resources(idle)}")
                # Warm up 3 runs before taking baseline (glibc/allocator/SIL Kit one-time caches).
                for _ in range(3):
                    rec = srv.run_once(req)
                    self.assertEqual(rec.result["result"], "passed")
                baseline = settled_resources(srv.process.pid, idle)
                self._assert_fds_match(
                    idle,
                    baseline,
                    context="during warmup",
                    before_label="idle",
                    after_label="baseline",
                )
                self.assertEqual(
                    baseline["threads"],
                    idle["threads"],
                    f"thread leak during warmup: {format_resources(baseline)} vs {format_resources(idle)}",
                )
                self.assertEqual(baseline["descendants"], 0, f"descendants left during warmup: {format_resources(baseline)}")
                self.assertEqual(baseline["listen"], 0, f"listening sockets left during warmup: {format_resources(baseline)}")
                for i in range(n_res):
                    rec = srv.run_once(req)
                    self.assertEqual(rec.result["result"], "passed")
                    check_listen = (i % 10 == 0 or i == n_res - 1)
                    now = settled_resources(srv.process.pid, baseline, check_listen=check_listen)
                    self._assert_fds_match(
                        baseline,
                        now,
                        context=f"at run {i + 1}",
                        before_label="baseline",
                        after_label=f"run_{i + 1}",
                    )
                    self.assertEqual(
                        now["threads"],
                        baseline["threads"],
                        f"thread leak at run {i + 1}: {format_resources(now)} vs {format_resources(baseline)}",
                    )
                    self.assertEqual(now["descendants"], 0, f"descendants left at run {i + 1}")
                    if check_listen:
                        self.assertEqual(now["listen"], 0, f"listening sockets left at run {i + 1}")
                    rss_series.append(now["rss_kb"])
                srv.close_input()
                self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
                self.assertEqual(stream_problems(srv.snapshot()), [])
            tail = rss_series[len(rss_series) // 2:]
            rss_slope = slope(tail)
            if asan_built():
                # AddressSanitizer retains freed memory in its quarantine (256 MiB by default) for UAF
                # detection, so VmRSS grows across Runs by design. Keep full-quarantine UAF checking,
                # LeakSanitizer at exit (EXIT_IDLE_EOF above), and FD/thread/descendant/listen bounds;
                # VmRSS slope is enforced on every non-sanitizer Linux build.
                say(f"[resources] {n_res} Runs after warmup: fds={baseline['fds']} threads={baseline['threads']} "
                    f"rss_start={rss_series[0]}KiB rss_end={rss_series[-1]}KiB tail_slope={rss_slope:.2f}KiB/Run "
                    "(RSS slope guard skipped under ASan; full quarantine UAF + LSan exit check active)")
            elif tsan_built():
                # ThreadSanitizer lazily faults shadow memory and sync/trace metadata slabs across the
                # first ~40-60 Runs (~250 KiB/Run during runs 13-23 vs ~3 KiB/Run on non-sanitizer builds).
                # Keep TSan race detection and FD/thread/descendant/listen bounds here; VmRSS slope is
                # enforced on every non-sanitizer Linux build.
                say(f"[resources] {n_res} Runs after warmup: fds={baseline['fds']} threads={baseline['threads']} "
                    f"rss_start={rss_series[0]}KiB rss_end={rss_series[-1]}KiB tail_slope={rss_slope:.2f}KiB/Run "
                    "(RSS slope guard skipped under TSan; race + FD/thread/descendant/listen checks active)")
            else:
                say(f"[resources] {n_res} Runs after warmup: fds={baseline['fds']} threads={baseline['threads']} "
                    f"rss_start={rss_series[0]}KiB rss_end={rss_series[-1]}KiB tail_slope={rss_slope:.2f}KiB/Run")
                # Loose guard against gross leaks (e.g., 37 MB/Run); exact slope is recorded above.
                self.assertLess(rss_slope, 128.0, f"RSS grew too fast: {rss_slope:.2f} KiB/Run")


if __name__ == "__main__":
    unittest.main()
