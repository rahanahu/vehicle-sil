# SPDX-License-Identifier: MIT
"""The Python client and the CLI.

- LaunchedTest: against vehicle_sil_launch run --control with the two ECUs of examples/ecu_main
  (started here).
- ConversionTest: what the client makes of variables and values, without a server.
- ReleaseTest: the release check of the first call, against a server here that answers Ping alone.
- RunBindingTest: a Control bound to a run (run=..., for_current_run()), against a server here that
  checks the run as the launcher's does.
(TLS, tokens and roles, the audit log and the CLI with them: test_launcher.py.)

Environment: VEHICLE_SIL_LAUNCH_EXE, VEHICLE_SIL_EXAMPLE_DIR (examples/ecu_main in the build tree),
VEHICLE_SIL_LAUNCH_SCRATCH (a directory to write into), PYTHONPATH with the repository's python/
directory, VEHICLE_SIL_CONTROL_STUBS (generated stubs).
"""
import contextlib
import io
import json
import os
import pathlib
import signal
import subprocess
import sys
import threading
import time
import unittest
import warnings

from vehicle_sil_control import (
    CheckResult,
    Control,
    ControlError,
    ControlWarning,
    EventInfo,
    Launch,
    Operation,
    Peer,
    PeerSnapshot,
    Sample,
    SimTime,
    SimulationState,
    StepUntilResult,
    Target,
    Values,
    WriteError,
    check_config,
    ms,
    ns,
    s,
)

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled, timeout_scale  # noqa: E402

EXE = ".exe" if os.name == "nt" else ""


def first(test, updates, pred, timeout=20.0):
    """The first of `updates` for which `pred` holds; fails after `timeout` s (scaled) instead of hanging
    (the caller closes the client, which ends the iteration left behind)."""
    found = []

    def run():
        for u in updates:
            if pred(u):
                found.append(u)
                return

    limit = scaled(timeout)
    reader = threading.Thread(target=run, daemon=True)
    reader.start()
    reader.join(limit)
    test.assertTrue(found, f"no matching update within {limit} s")
    return found[0]


class LaunchedTest(unittest.TestCase):
    """The examples/ecu_main simulation (Engine: engine.throttle, engine.speed; Dashboard:
    dashboard.engine_speed, received on J1939) under the launcher, held before its first step."""

    @classmethod
    def setUpClass(cls):
        try:
            timeout_scale()
        except ValueError as e:
            raise SystemExit(str(e)) from None
        example = pathlib.Path(os.environ["VEHICLE_SIL_EXAMPLE_DIR"])
        scratch = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])
        scratch.mkdir(parents=True, exist_ok=True)
        engine = (example / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        dashboard = (example / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
        config = scratch / "python_client.yaml"
        config.write_text("vehicle_sil_simulation: 3\nnetworks:\n  - name: J1939_CAN\n    kind: can\n"
                          f"participants:\n  - name: Engine\n    command: ['{engine}']\n    step_ms: 10\n"
                          f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n")
        cls.config = config
        cls.launch = Launch(os.environ["VEHICLE_SIL_LAUNCH_EXE"], config, start_paused=True, stop_at_ms=600000)
        cls.addClassCleanup(cls.launch.close)
        cls.address = cls.launch.address
        cls.c = cls.launch.control()
        cls.addClassCleanup(cls.c.close)

    def cli(self, *args, expected_code=0, subprocess_run=False):
        if subprocess_run:
            out = subprocess.run([sys.executable, "-m", "vehicle_sil_control", "--server", self.address, *args],
                                 capture_output=True, text=True, timeout=60)
            self.assertEqual(out.returncode, expected_code, out.stderr)
            return out.stdout
        from vehicle_sil_control.__main__ import main as cli_main

        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            rc = cli_main(["--server", self.address, *args])
        self.assertEqual(rc, expected_code, err_buf.getvalue())
        return out_buf.getvalue()

    def test_a_scenario(self):
        c = self.c
        # It stands still before its first step, with both agents connected.
        t = c.low.wait_paused(timeout=60)
        self.assertTrue(t.available and t.paused and not t.running)
        self.assertEqual(t.now, ms(0))
        self.assertTrue(t.holding)
        self.assertEqual(t.time_epoch, 0)
        snap0 = c.snapshot(settle=True)
        self.assertTrue(snap0.time.holding)
        self.assertEqual(snap0.time.time_epoch, 0)
        self.assertEqual(snap0.run, self.launch.id)
        self.assertTrue(snap0.peers["Engine"].settled)
        self.assertGreater(snap0.peers["Engine"].connection_id, 0)
        self.assertIsInstance(snap0.peers["Engine"].availability, dict)
        self.assertEqual(snap0.peers["Engine"].availability.get("engine.throttle"), "active")
        self.assertTrue(all(v == "active" for v in snap0.peers["Engine"].availability.values()))
        peers = {p.participant: p for p in c.peers()}
        self.assertEqual(set(peers), {"Engine", "Dashboard"})
        self.assertTrue(all(p.connected for p in peers.values()))
        throttle = next(v for v in peers["Engine"].schema if v.name == "engine.throttle")
        self.assertEqual((throttle.type, throttle.causality, throttle.unit, throttle.min, throttle.max),
                         ("real", "input", "%", 0.0, 100.0))
        shown = next(v for v in peers["Dashboard"].schema if v.name == "dashboard.engine_speed")
        self.assertEqual((shown.type, shown.causality, shown.unit), ("integer", "output", "rpm"))
        # An ECU of ecu_main runs on the simulation's time; vehicle-sil's variables are marked.
        self.assertTrue(peers["Engine"].virtual_time)
        builtin = {v.name: v.builtin for v in peers["Engine"].schema}
        self.assertEqual((builtin.get("ecu.connected"), builtin["engine.throttle"]), (True, False))

        # On to 10 ms: it runs.
        t = c.sim.run_until(ms(10), timeout=20)
        self.assertEqual((t.now, t.running, t.ended), (ms(10), True, False))
        self.assertFalse(t.holding)
        self.assertEqual(t.time_epoch, 1)

        # ListPeers and Watch report the same peers alike (with the agent and the SIL Kit state).
        listed = {p.participant: p for p in c.peers()}
        watched = {}
        with Control(self.address) as w:
            def note(u):
                if isinstance(u, Peer):
                    watched[u.participant] = u
                return u == ("initial_done",)
            first(self, w.watch(values=False, events=False, operations=False), note)
        self.assertEqual(watched, listed)
        self.assertTrue(all(p.has_agent and p.simulation_state == "Running" for p in listed.values()))

        # A watcher in the background. Wait for its initial snapshot before writing so it is
        # subscribed on the server before the write and run_until below take place.
        seen = []
        seen_lock = threading.Lock()
        ready = threading.Event()
        stop = threading.Event()
        seq_box = [None]
        watch_error = []

        def enough():
            target_seq = seq_box[0]
            return (any(isinstance(u, Peer) for u in seen)
                    and any(isinstance(u, Values) for u in seen)
                    and target_seq is not None
                    and any(isinstance(u, Operation) and u.seq == target_seq and u.done for u in seen)
                    and any(isinstance(u, EventInfo) and "claimed" in u.text for u in seen))

        watcher_client = Control(self.address)

        def watch():
            try:
                with watcher_client:
                    for u in watcher_client.watch():
                        with seen_lock:
                            seen.append(u)
                            if u == ("initial_done",):
                                ready.set()
                            done = stop.is_set() or enough()
                        if done:
                            break
            except Exception as e:
                with seen_lock:
                    watch_error.append(e)
            finally:
                ready.set()

        watcher = threading.Thread(target=watch, daemon=True)

        def close_watcher():
            stop.set()
            watcher_client.close()
            if watcher.is_alive():
                watcher.join(scaled(2))

        self.addCleanup(close_watcher)
        watcher.start()
        self.assertTrue(ready.wait(scaled(10)), "watcher did not finish its initial snapshot in time")
        with seen_lock:
            error = watch_error[0] if watch_error else None
            has_initial = ("initial_done",) in seen
        if error is not None:
            raise error
        self.assertTrue(has_initial, "watcher ended before initial_done")

        # Schedule a write at 100 ms, make sure it is queued, then run.
        seq = c.low.submit_write({"Engine": {"engine.throttle": 80.0}}, at=ms(100))
        with seen_lock:
            seq_box[0] = seq
        op = c.low.wait(seq, until="queued")
        self.assertEqual({t.status for t in op.targets}, {"queued"})
        self.assertEqual((op.target("Engine").applied_writes, op.target("Engine").failed_write), (None, None))
        self.assertEqual(c.sim.run_until(ms(600), timeout=20).now, ms(600))
        op = c.low.wait(seq)
        self.assertTrue(op.done)
        self.assertEqual(op.target("Engine").applied_at, ms(100))
        self.assertEqual((op.target("Engine").applied_writes, op.target("Engine").failed_write), (1, None))

        # The second of two writes is refused (an output): none took effect, and the client hears which.
        refused = c.low.wait(c.low.submit_write({"Engine": {"engine.throttle": 30.0, "engine.speed": 5}}))
        target = refused.target("Engine")
        self.assertEqual((target.status, target.applied_writes, target.failed_write), ("invalid", 0, 1))
        self.assertIn("engine.speed", target.reason)

        # The engine sped up (towards 2400 rpm) and the dashboard received it over J1939.
        with Control(self.address) as w:
            first(self, w.watch(peers=["Dashboard"], values=True, events=False, operations=False),
                  lambda u: isinstance(u, Values) and u.peer == "Dashboard" and u.time >= ms(590),
                  timeout=10.0)
        engine = c.values("Engine").values
        dashboard = c.values("Dashboard").values
        self.assertEqual(engine["engine.throttle"], 80.0)
        self.assertEqual(engine["engine.speed"], 2400)
        self.assertGreater(dashboard["dashboard.engine_speed"], 2000)
        self.assertEqual(engine["j1939.J1939_CAN.node0.address_state"], 3)  # claimed

        # The simulation's state: the required participants run, nobody failed, not over.
        with Control(self.address) as w:
            u = first(self, w.watch(values=False, events=False, operations=False, simulation=True),
                      lambda u: isinstance(u, SimulationState))
        self.assertTrue(u.available)
        self.assertEqual(u.participants, {"Engine": "Running", "Dashboard": "Running"})
        self.assertEqual((u.failed_participant, u.ended, u.error), ("", False, ""))

        # Empty batch is rejected client-side before sending any RPC.
        with self.assertRaises(ValueError):
            c.low.submit_write({})
        watcher.join(scaled(10))
        timed_out = watcher.is_alive()
        if timed_out:
            stop.set()
            watcher_client.close()
            watcher.join(scaled(2))
        with seen_lock:
            error = watch_error[0] if watch_error else None
            snapshot = list(seen)
        if error is not None:
            raise error
        self.assertFalse(watcher.is_alive())
        self.assertTrue(any(isinstance(u, Peer) for u in snapshot))
        self.assertTrue(any(isinstance(u, Values) for u in snapshot))
        self.assertTrue(any(isinstance(u, Operation) and u.seq == seq and u.done for u in snapshot))
        self.assertTrue(any(isinstance(u, EventInfo) and "claimed" in u.text for u in snapshot))
        self.assertFalse(timed_out)

    def test_b_cli(self):
        # One real subprocess smoke check proves `python -m vehicle_sil_control` entrypoint works;
        # the remaining subcommands run in-process against the same live gRPC server.
        self.assertIn("Engine\tconnected", self.cli("peers", subprocess_run=True))
        self.assertIn("engine.throttle", self.cli("show", "Engine"))
        out = self.cli("set", "Engine", "engine.throttle=30", "--at-ms", "700", "--wait", "queued")
        self.assertIn("Engine: queued", out)
        out = self.cli("run-until", "800")
        self.assertIn("paused at 800 ms", out)
        self.assertIn("speed max", self.cli("time"))
        out = self.cli("watch", "--peer", "Dashboard", "--count", "1")
        self.assertIn("peer Dashboard connected", out)
        out = self.cli("set", "Engine", "engine.throttle=500", expected_code=1)
        self.assertIn("Engine: invalid", out)
        self.assertIn("out of range", out)
        self.assertNotIn("writes took effect", out)  # one write: nothing to tell apart
        out = self.cli("set", "Engine", "engine.throttle=30", "engine.speed=5", expected_code=1)
        self.assertIn("Engine: invalid", out)
        self.assertIn(", 0 of 2 writes took effect, refused: engine.speed", out)
        snap = json.loads(self.cli("snapshot", "Engine", "--no-builtin", "--json"))
        self.assertTrue(snap["consistent"])
        self.assertIn("Engine", snap["values"])
        shown = json.loads(self.cli("show", "Engine", "--no-builtin", "--var", "engine.throttle", "--json"))
        self.assertEqual([v["name"] for v in shown["variables"]], ["engine.throttle"])

    def test_d_the_run(self):
        # run (one run, the run is not required): the server reports its run; a Control bound to it
        # is served, one bound to another run is refused, one bound to none is served.
        import grpc
        run = self.c.current_run()
        self.assertTrue(run)
        with Control.for_current_run(self.address) as bound:
            self.assertEqual(bound.run, run)
            bound.sim.time()
        with Control(self.address, run=run + "-earlier") as other:
            with self.assertRaises(ControlError) as refused:
                other.sim.time()
            self.assertEqual((refused.exception.code, refused.exception.reason),
                             (grpc.StatusCode.FAILED_PRECONDITION, "run-changed"))
        self.c.sim.time()
        # The CLI: --run binds the command to a run.
        self.assertIn("paused at", self.cli("--run", run, "time"))
        from vehicle_sil_control.__main__ import main as cli_main

        out_buf, err_buf = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            rc = cli_main(["--server", self.address, "--run", run + "-earlier", "time"])
        self.assertEqual(rc, 1, err_buf.getvalue())
        self.assertIn(f"the call is for the run '{run}-earlier'", err_buf.getvalue())

    def test_c_a_warning_comes_on_every_call(self):
        from vehicle_sil_control._stubs import pb
        with Control(self.address) as c:
            c._call = lambda method, request, timeout=None: pb.ListPeersReply(simulation_error="the registry is gone")
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("default")
                filters = list(warnings.filters)
                for _ in range(3):
                    c.peers()
                self.assertEqual(warnings.filters, filters)  # the user's filters stay as they are
            self.assertEqual([str(w.message) for w in caught], ["ListPeers: the registry is gone"] * 3)
            self.assertTrue(all(w.category is ControlWarning and w.filename == __file__ for w in caught))
            with warnings.catch_warnings():
                warnings.simplefilter("error", ControlWarning)
                with self.assertRaises(ControlWarning):
                    c.peers()
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("ignore", ControlWarning)
                c.peers()
            self.assertEqual(caught, [])

    def test_e_code_mode_helpers_and_check_config(self):
        # check_config delegates to the real C++ vehicle_sil_launch check --json.
        checked = check_config(os.environ["VEHICLE_SIL_LAUNCH_EXE"], self.config)
        self.assertIsInstance(checked, CheckResult)
        self.assertTrue(checked.ok, checked.findings)
        self.assertEqual(checked.result, "passed")
        self.assertEqual({p["name"] for p in checked.participants}, {"Engine", "Dashboard"})
        self.assertEqual([n["name"] for n in checked.networks], ["J1939_CAN"])
        self.assertIsNone(checked.scenario)

        writable_engine = checked.variables(participant="Engine", writable=True)
        self.assertEqual([v["name"] for v in writable_engine], ["engine.throttle"])
        self.assertEqual([v["participant"] for v in writable_engine], ["Engine"])
        all_engine_with_builtin = checked.variables(participant="Engine", include_builtin=True)
        self.assertIn("ecu.connected", {v["name"] for v in all_engine_with_builtin})
        self.assertIn("engine.speed", {v["name"] for v in all_engine_with_builtin})

        checked_file_only = check_config(os.environ["VEHICLE_SIL_LAUNCH_EXE"], self.config, file_only=True)
        self.assertTrue(checked_file_only.ok)
        self.assertEqual(checked_file_only.variables(), [])

        # Launch.id and Launch.control() symmetry with RunHandle.
        self.assertTrue(self.launch.id)
        with self.launch.control() as bound:
            self.assertEqual(bound.run, self.launch.id)

            # sim.step & sim.run_until return verified stopped TimeState with SimTime.
            t0 = bound.sim.time()
            t1 = bound.sim.step(ms(20))
            self.assertTrue(t1.paused)
            self.assertEqual(t1.now, t0.now + ms(20))
            target_t = t1.now + ms(20)
            t2 = bound.sim.run_until(target_t)
            self.assertTrue(t2.paused)
            self.assertEqual(t2.now, target_t)

            # write() succeeds while paused with step=SimTime.
            op = bound.write(updates={"Engine": {"engine.throttle": 60.0}}, step=ms(20))
            self.assertTrue(op.ok)
            self.assertEqual(op.failed_targets(), [])
            eng_target = op.target("Engine")
            self.assertIsInstance(eng_target.applied_at, SimTime)
            self.assertEqual(bound.values("Engine").values["engine.throttle"], 60.0)

            # Operation.target(missing) raises KeyError (not StopIteration).
            with self.assertRaises(KeyError):
                op.target("NoSuchPeer")

            # write() fails fast on invalid output write (does not hang 30 s).
            wall_start = time.monotonic()
            with self.assertRaises(WriteError) as bad_ctx:
                bound.write(updates={"Engine": {"engine.speed": 1234}}, step=ms(20))
            self.assertLess(time.monotonic() - wall_start, scaled(5.0))
            self.assertIsInstance(bad_ctx.exception, ControlError)
            self.assertEqual(bad_ctx.exception.stage, "queued")
            self.assertEqual(bad_ctx.exception.outcome, "reported")
            self.assertEqual(bad_ctx.exception.reason, "invalid")
            self.assertEqual(bad_ctx.exception.failed[0].peer, "Engine")
            self.assertEqual(bad_ctx.exception.failed[0].status, "invalid")

            # write() rejects non-positive step before issuing any write (no leaked ECU mutation).
            for bad_step in (ms(0), ms(-5)):
                with self.assertRaises(ValueError):
                    bound.write(updates={"Engine": {"engine.throttle": 77.0}}, step=bad_step)
            bound.sim.step(ms(10))
            self.assertEqual(bound.snapshot(["Engine"]).values["Engine"].values["engine.throttle"], 60.0)

            # write(..., step=...) while running fails fast without leaking a write.
            import grpc
            bound.sim.set_speed(0.1)
            bound.sim.resume()
            try:
                deadline = time.monotonic() + scaled(5.0)
                while bound.sim.time().paused and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertFalse(bound.sim.time().paused)
                with self.assertRaises(WriteError) as not_paused_ctx:
                    bound.write(updates={"Engine": {"engine.throttle": 88.0}}, step=ms(10))
                self.assertEqual(not_paused_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(not_paused_ctx.exception.stage, "preflight")
                self.assertEqual(not_paused_ctx.exception.outcome, "not-sent")
                self.assertEqual(not_paused_ctx.exception.reason, "not-paused")
            finally:
                bound.sim.pause()
                bound.sim.set_speed(None)
            bound.sim.step(ms(20))
            self.assertEqual(bound.snapshot(["Engine"]).values["Engine"].values["engine.throttle"], 60.0)

            # Low-level write on a past timestamp raises WriteError with `late` hint once the next step evaluates it.
            late_seq = bound.low.submit_write({"Engine": {"engine.throttle": 10.0}}, at=ms(0))
            bound.low.wait(late_seq, until="queued").raise_for_status(allow_queued=True)
            bound.sim.step(ms(10))
            late_op = bound.low.wait(late_seq, until="done")
            with self.assertRaises(WriteError) as late_ctx:
                late_op.raise_for_status()
            self.assertEqual(late_ctx.exception.reason, "late")
            self.assertIn("now + ms(", str(late_ctx.exception))

            # step_until matches deterministically and collects snapshots (60% throttle caps at 2000 rpm; 90% drives to 2600 rpm).
            bound.write(updates={"Engine": {"engine.throttle": 90.0}}, step=ms(10))
            res = bound.step_until(
                lambda snap: "Engine" in snap.values and snap.values["Engine"].values["engine.speed"] >= 2400,
                step=ms(20),
                max_duration=s(2),
                peers=["Engine"],
                collect=True,
            )
            self.assertIsInstance(res, StepUntilResult)
            self.assertTrue(res.matched)
            self.assertGreater(res.steps, 0)
            self.assertTrue(res.snapshot.consistent)
            self.assertEqual(res.time, res.snapshot.time.now)
            self.assertEqual(len(res.samples), res.steps + 1)
            self.assertGreaterEqual(res.snapshot.values["Engine"].values["engine.speed"], 2400)

            # step_until stops at max_duration without matching when predicate stays False (Dashboard samples every 5 ms).
            before = bound.sim.time().now
            unmatched = bound.step_until(
                lambda snap: False,
                step=ms(15),
                max_duration=ms(35),
                peers=["Dashboard"],
                collect=True,
            )
            self.assertFalse(unmatched.matched)
            self.assertEqual(unmatched.steps, 3)  # 15 + 15 + 5 ms
            self.assertEqual(unmatched.time, before + ms(35))
            self.assertEqual(len(unmatched.samples), 4)

    def test_f_deterministic_settle_metadata_b7_and_stress(self):
        """Real C++ vehicle_sil_launch: Peer step/sample_period, TimeState.time_step, B-7, and deterministic settle under load."""
        with self.launch.control() as c:
            # Verify authoritative Peer.{step, sample_period} and TimeState.time_step from C++.
            peers_by_name = {p.participant: p for p in c.peers()}
            self.assertEqual(peers_by_name["Engine"].step, ms(10))
            self.assertEqual(peers_by_name["Engine"].sample_period, ms(10))
            self.assertTrue(peers_by_name["Engine"].virtual_time)
            self.assertEqual(peers_by_name["Dashboard"].step, ms(5))
            self.assertEqual(peers_by_name["Dashboard"].sample_period, ms(5))
            self.assertTrue(peers_by_name["Dashboard"].virtual_time)

            t_now = c.sim.time()
            self.assertIsNotNone(t_now.time_step)
            self.assertGreater(t_now.time_step, ms(0))

            # A5 reachability preflight against real C++ server: stepping 5 ms from a 10 ms-aligned
            # paused time cannot reach Engine's next 10 ms cycle -> fails preflight BEFORE writing.
            align0 = c.sim.time().now.ns % ms(10).ns
            if align0:
                c.sim.step(SimTime(ms(10).ns - align0))
            prev_throttle = c.snapshot(["Engine"], settle=True).values["Engine"].values["engine.throttle"]
            wall_b7 = time.monotonic()
            with self.assertRaises(WriteError) as b7_ctx:
                c.write(
                    updates={"Engine": {"engine.throttle": 12.0}},
                    step=ms(5),
                )
            self.assertLess(time.monotonic() - wall_b7, scaled(2.0))
            self.assertEqual(b7_ctx.exception.stage, "preflight")
            self.assertEqual(b7_ctx.exception.outcome, "not-sent")
            self.assertEqual(b7_ctx.exception.reason, "unreachable-step")
            c.sim.step(ms(110))
            after_b7 = c.snapshot(["Engine"], settle=True)
            self.assertTrue(after_b7.consistent and after_b7.settled)
            self.assertEqual(after_b7.values["Engine"].values["engine.throttle"], prev_throttle)

            # Snapshot exposes PeerSnapshot liveness metadata including unknown peers without extra ListPeers.
            snap_with_unknown = c.snapshot(["Engine", "Dashboard", "Unknown"], settle=True)
            self.assertTrue(snap_with_unknown.consistent and snap_with_unknown.settled)
            self.assertIn("Engine", snap_with_unknown.peers)
            self.assertTrue(snap_with_unknown.peers["Engine"].connected)
            self.assertTrue(snap_with_unknown.peers["Engine"].virtual_time)
            self.assertTrue(snap_with_unknown.peers["Engine"].settled)
            self.assertGreater(snap_with_unknown.peers["Engine"].connection_id, 0)
            self.assertEqual(snap_with_unknown.peers["Engine"].availability.get("engine.throttle"), "active")
            self.assertTrue(all(v == "active" for v in snap_with_unknown.peers["Engine"].availability.values()))
            self.assertIs(snap_with_unknown.peers["Engine"].values, snap_with_unknown.values["Engine"])
            self.assertIn("Unknown", snap_with_unknown.peers)
            self.assertFalse(snap_with_unknown.peers["Unknown"].connected)
            self.assertFalse(snap_with_unknown.peers["Unknown"].virtual_time)
            self.assertTrue(snap_with_unknown.peers["Unknown"].settled)
            self.assertEqual(snap_with_unknown.peers["Unknown"].connection_id, 0)
            self.assertEqual(snap_with_unknown.peers["Unknown"].availability, {})
            self.assertIsNone(snap_with_unknown.peers["Unknown"].values)
            self.assertNotIn("Unknown", snap_with_unknown.values)
            self.assertFalse(snap_with_unknown.time.holding)
            self.assertGreater(snap_with_unknown.time.time_epoch, 0)

            # step_until with sample_period > step (Dashboard 5ms/10ms), off-grid (Engine 10ms at 5ms steps),
            # and unknown peer completes fast with zero 50ms client-side stalls and exact deterministic timestamps.
            align_rem = c.sim.time().now.ns % ms(10).ns
            if align_rem:
                c.sim.step(SimTime(ms(10).ns - align_rem))

            stop_burn = threading.Event()

            def _cpu_burner():
                x = 0
                while not stop_burn.is_set():
                    x = (x + 1) * 3 % 1_000_003

            burners = [threading.Thread(target=_cpu_burner, daemon=True) for _ in range(2)]
            for b in burners:
                b.start()
            try:
                t_stress_start = time.monotonic()
                cycles = 3
                for _ in range(cycles):
                    # Both Engine (10 ms) and Dashboard (5 ms) align at 10 ms steps.
                    res_both = c.step_until(
                        lambda s_obj: False,
                        step=ms(10),
                        max_duration=ms(30),
                        peers=["Engine", "Dashboard"],
                        collect=True,
                        timeout=scaled(30.0),
                    )
                    self.assertFalse(res_both.matched)
                    self.assertEqual(res_both.steps, 3)
                    self.assertEqual(len(res_both.samples), 4)
                    for s_obj in res_both.samples:
                        self.assertTrue(s_obj.consistent, f"inconsistent at {s_obj.time.now}")
                        self.assertTrue(s_obj.settled, f"unsettled at {s_obj.time.now}")
                        self.assertEqual(s_obj.values["Engine"].time, s_obj.time.now)
                        self.assertEqual(s_obj.values["Dashboard"].time, s_obj.time.now)

                    # Dashboard alone aligns at 5 ms steps; diagnostic snapshot() still handles off-grid Engine + Unknown.
                    res = c.step_until(
                        lambda s_obj: False,
                        step=ms(5),
                        max_duration=ms(30),
                        peers=["Dashboard"],
                        collect=True,
                        timeout=scaled(30.0),
                    )
                    self.assertFalse(res.matched)
                    self.assertEqual(res.steps, 6)
                    self.assertEqual(len(res.samples), 7)
                    for s_obj in res.samples:
                        self.assertTrue(s_obj.consistent, f"inconsistent at {s_obj.time.now}")
                        self.assertTrue(s_obj.settled, f"unsettled at {s_obj.time.now}")
                        self.assertEqual(s_obj.values["Dashboard"].time, s_obj.time.now)

                # Verify off-grid diagnostic snapshot() settle with Engine (10 ms) at a 5 ms stop + Unknown peer.
                c.sim.step(ms(5))
                off_snap = c.snapshot(["Engine", "Dashboard", "Unknown"], settle=True, timeout=scaled(30.0))
                self.assertTrue(off_snap.consistent and off_snap.settled)
                expected_engine_ns = (off_snap.time.now.ns // ms(10).ns) * ms(10).ns
                self.assertEqual(off_snap.values["Engine"].time.ns, expected_engine_ns)
                self.assertEqual(off_snap.values["Dashboard"].time, off_snap.time.now)
                self.assertNotIn("Unknown", off_snap.values)
                stress_elapsed = time.monotonic() - t_stress_start
                # Server-side deterministic settle finishes cleanly without client-side sleep stalls.
                self.assertLess(stress_elapsed, scaled(15.0))
            finally:
                stop_burn.set()
                for b in burners:
                    b.join(timeout=2.0)

        # Cross-run determinism check: two fresh launches with identical write() + step_until match at the exact same SimTime & rpm.
        def _run_probe_once():
            with Launch(
                os.environ["VEHICLE_SIL_LAUNCH_EXE"],
                self.config,
                start_paused=True,
                stop_at_ms=2000,
                speed="max",
            ) as run:
                with run.control() as ctrl:
                    # Pre-start hold (--start-paused): run.control() is already prepared at initial hold.
                    pre = ctrl.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(5.0))
                    self.assertTrue(pre.time.paused and not pre.time.running)
                    self.assertTrue(pre.consistent and pre.settled)
                    ctrl.write(updates={"Engine": {"engine.throttle": 80.0}}, step=ms(10), timeout=scaled(30.0))
                    res = ctrl.step_until(
                        lambda snap: "Engine" in snap.values and snap.values["Engine"].values["engine.speed"] >= 1800,
                        step=ms(10),
                        max_duration=s(1),
                        peers=["Engine", "Dashboard"],
                        collect=True,
                        timeout=scaled(30.0),
                    )
                    self.assertTrue(res.matched)
                    self.assertTrue(res.snapshot.consistent and res.snapshot.settled)
                    self.assertEqual(res.snapshot.values["Engine"].time, res.time)
                    return (
                        res.time,
                        res.steps,
                        res.snapshot.values["Engine"].values["engine.speed"],
                        [(s_obj.time, s_obj.values["Engine"].time, s_obj.values["Engine"].values["engine.speed"]) for s_obj in res.samples],
                    )

        run1 = _run_probe_once()
        run2 = _run_probe_once()
        self.assertEqual(run1, run2)

    def test_g_step_until_live_grid_budget_and_concurrent_resume(self):
        """Real C++ vehicle_sil_launch: step_until never overshoots controller grid or matches inconsistent/unsettled snapshots."""
        import grpc

        example = pathlib.Path(os.environ["VEHICLE_SIL_EXAMPLE_DIR"])
        scratch = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])
        engine = (example / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        cfg = scratch / "step_until_10ms_grid.yaml"
        cfg.write_text(
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - name: J1939_CAN\n    kind: can\n"
            "participants:\n"
            f"  - name: Engine\n    command: ['{engine}']\n    step_ms: 10\n"
        )

        # Case A (live server): controller grid 10 ms, step=10 ms, max_duration=15 ms.
        # Must step once to 10 ms, NOT issue a 5 ms step that C++ rounds to 20 ms, and leave live sim.time() == 10 ms.
        with Launch(
            os.environ["VEHICLE_SIL_LAUNCH_EXE"],
            cfg,
            start_paused=True,
            stop_at_ms=2000,
            speed="max",
        ) as run:
            with run.control() as c:
                t0 = c.sim.time()
                self.assertEqual(t0.now, ms(0))
                self.assertEqual(t0.time_step, ms(10))

                step_requests = []
                orig_step = c._stub.Step

                def _record_step(req, **kw):
                    step_requests.append(req.duration_ns)
                    return orig_step(req, **kw)

                c._stub.Step = _record_step
                try:
                    res = c.step_until(
                        lambda snap: snap.time.now >= ms(20),
                        step=ms(10),
                        max_duration=ms(15),
                        peers=["Engine"],
                        collect=True,
                        timeout=scaled(30.0),
                    )
                finally:
                    c._stub.Step = orig_step

                self.assertFalse(res.matched)
                self.assertEqual(res.steps, 1)
                self.assertEqual(res.time, ms(10))
                # Initial hold skips 0 ms evaluation (unsampled); only the verified 10 ms stop is evaluated/collected.
                self.assertEqual([s_obj.time.now for s_obj in res.samples], [ms(10)])
                self.assertEqual(step_requests, [ms(10).ns])
                live_time = c.sim.time()
                self.assertEqual(live_time.now, ms(10))
                self.assertTrue(live_time.paused)

                # Exact-deadline match from 10 ms -> 20 ms still succeeds.
                exact = c.step_until(
                    lambda snap: snap.time.now >= ms(20),
                    step=ms(10),
                    max_duration=ms(10),
                    peers=["Engine"],
                    collect=True,
                    timeout=scaled(30.0),
                )
                self.assertTrue(exact.matched)
                self.assertEqual(exact.steps, 1)
                self.assertEqual(exact.time, ms(20))
                self.assertEqual(c.sim.time().now, ms(20))

        # Case B (live server): concurrent resume() before observation is detected and fails closed (never matched or silent non-match).
        with Launch(
            os.environ["VEHICLE_SIL_LAUNCH_EXE"],
            cfg,
            start_paused=True,
            stop_at_ms=5000,
            speed=1.0,
        ) as run:
            with run.control() as c, run.control() as c2:
                self.assertTrue(c.sim.time().holding)

                orig_get_snapshot = c._stub.GetSnapshot
                snap_calls = [0]

                def _resume_before_second_snapshot(req, **kw):
                    snap_calls[0] += 1
                    if snap_calls[0] == 2:
                        c2.sim.resume()
                    return orig_get_snapshot(req, **kw)

                c._stub.GetSnapshot = _resume_before_second_snapshot
                seen = []

                def _pred(snap):
                    has_engine = "Engine" in snap.values
                    seen.append((snap.time.now, snap.consistent, snap.settled, has_engine))
                    return has_engine

                try:
                    with self.assertRaises(ControlError) as b_ctx:
                        c.step_until(
                            _pred,
                            step=ms(10),
                            max_duration=ms(10),
                            peers=["Engine"],
                            collect=True,
                            timeout=scaled(30.0),
                        )
                finally:
                    c._stub.GetSnapshot = orig_get_snapshot

                self.assertIn(b_ctx.exception.reason, ("stop-changed", "foreign-stop"))
                # Initial hold skipped eval; resumed post-step stop rejected before predicate.
                self.assertEqual(seen, [])

                # Initial snapshot already running: fails closed immediately (even with max_duration=0), 0 predicate calls.
                seen_init = []
                with self.assertRaises(ControlError) as init_ctx:
                    c.step_until(
                        lambda snap: (seen_init.append(snap), True)[1],
                        step=ms(10),
                        max_duration=ms(0),
                        peers=["Engine"],
                        collect=True,
                        timeout=scaled(30.0),
                    )
                self.assertIn(init_ctx.exception.reason, ("not-paused", "stop-changed"))
                self.assertEqual(seen_init, [])

                # Trying to step further while running also fails closed with 0 predicate calls.
                seen_run_step = []
                with self.assertRaises(ControlError) as ctx:
                    c.step_until(
                        lambda snap: (seen_run_step.append(snap), True)[1],
                        step=ms(10),
                        max_duration=ms(10),
                        peers=["Engine"],
                        timeout=scaled(30.0),
                    )
                self.assertIn(ctx.exception.reason, ("not-paused", "stop-changed"))
                self.assertEqual(seen_run_step, [])

    def test_h_a6_live_sample_wait_until_and_ended_disconnect(self):
        """Real C++ vehicle_sil_launch: live sample(), prepared write+sample RPC counts (6+1),
        free-running wait_until(after=...), and SIGKILL disconnect + stop() -> not-running."""
        import grpc

        launch_exe = os.environ["VEHICLE_SIL_LAUNCH_EXE"]
        example = pathlib.Path(os.environ["VEHICLE_SIL_EXAMPLE_DIR"])
        scratch = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])
        engine = (example / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        dashboard = (example / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()

        # 1. Live sample(): initial-hold vs executed-0, off-period settled stop (Engine 10 ms vs Dashboard 5 ms),
        #    and exact prepared RPC counts for write() (6) + sample() (1).
        cfg_pair = scratch / "a6_live_pair.yaml"
        cfg_pair.write_text(
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - name: J1939_CAN\n    kind: can\n"
            "participants:\n"
            f"  - name: Engine\n    command: ['{engine}']\n    step_ms: 10\n"
            f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n"
        )
        with Launch(launch_exe, cfg_pair, start_paused=True, stop_at_ms=600000, speed="max") as run:
            with run.control() as c:
                t0 = c.low.wait_paused(timeout=scaled(30.0))
                self.assertTrue(t0.holding)

                # Initial hold: sample() refused with wrong-stop.
                with self.assertRaises(ControlError) as hold_err:
                    c.sample("Engine", at=ms(0), timeout=scaled(15.0))
                self.assertEqual(hold_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(hold_err.exception.reason, "wrong-stop")

                # Executed 0: sample("Engine", at=ms(0)) succeeds with authoritative metadata.
                c.sim.run_until(ms(0), timeout=scaled(30.0))
                s0 = c.sample("Engine", at=ms(0), timeout=scaled(15.0))
                self.assertIsInstance(s0, Sample)
                self.assertEqual(s0.peer, "Engine")
                self.assertEqual(s0.time, ms(0))
                self.assertGreater(s0.connection_id, 0)
                self.assertGreaterEqual(s0.sequence, 1)
                self.assertIsInstance(s0.time_epoch, int)
                self.assertGreaterEqual(s0.time_epoch, 1)

                # 20 ms stop: Engine (10 ms) succeeds at at=ms(20).
                c.sim.run_until(ms(20), timeout=scaled(30.0))
                s20 = c.sample("Engine", at=ms(20), timeout=scaled(15.0))
                self.assertEqual(s20.time, ms(20))

                # 25 ms stop: Engine settled at 20 ms sample -> both at=25ms (wrong-sample-time) and
                # at=20ms (wrong-stop) rejected, while Dashboard (5 ms) succeeds at at=25ms.
                c.sim.run_until(ms(25), timeout=scaled(30.0))
                diag25 = c.snapshot(["Engine"], settle=True, timeout=scaled(15.0))
                self.assertTrue(diag25.consistent and diag25.settled)
                self.assertEqual(diag25.time.now, ms(25))
                self.assertEqual(diag25.values["Engine"].time, ms(20))

                with self.assertRaises(ControlError) as e_at25:
                    c.sample("Engine", at=ms(25), timeout=scaled(15.0))
                self.assertEqual(e_at25.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(e_at25.exception.reason, "wrong-sample-time")

                with self.assertRaises(ControlError) as e_at20:
                    c.sample("Engine", at=ms(20), timeout=scaled(15.0))
                self.assertEqual(e_at20.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(e_at20.exception.reason, "wrong-stop")

                d25 = c.sample("Dashboard", at=ms(25), timeout=scaled(15.0))
                self.assertEqual(d25.time, ms(25))

                # Prepared write + sample exact RPC counts: 6 + 1 (0 Ping / 0 ListPeers).
                c.sim.run_until(ms(30), timeout=scaled(30.0))
                self.assertEqual(c.sample("Engine", at=ms(30), timeout=scaled(15.0)).time, ms(30))

                traced_rpcs = []
                rpc_names = [
                    name
                    for name in dir(c._stub)
                    if not name.startswith("_") and callable(getattr(c._stub, name))
                ]
                orig_rpcs = {name: getattr(c._stub, name) for name in rpc_names}
                try:
                    for name, fn in orig_rpcs.items():
                        def _make_wrap(rpc_name, orig_fn):
                            def _wrapped(req, **kw):
                                traced_rpcs.append(rpc_name)
                                return orig_fn(req, **kw)
                            return _wrapped
                        setattr(c._stub, name, _make_wrap(name, fn))

                    w_res = c.write(
                        updates={"Engine": {"engine.throttle": 55.0}},
                        step=ms(10),
                        timeout=scaled(30.0),
                    )
                    self.assertTrue(w_res.ok)
                    self.assertEqual(w_res.target("Engine").applied_at, ms(40))
                    write_rpcs = list(traced_rpcs)
                    traced_rpcs.clear()

                    s40 = c.sample("Engine", at=ms(40), timeout=scaled(15.0))
                    sample_rpcs = list(traced_rpcs)
                finally:
                    for name, fn in orig_rpcs.items():
                        setattr(c._stub, name, fn)

                self.assertEqual(
                    write_rpcs,
                    ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
                )
                self.assertEqual(sample_rpcs, ["GetSnapshot"])
                self.assertEqual(s40.time, ms(40))
                self.assertEqual(s40.values["engine.throttle"], 55.0)

        # 1b. Literal 30 ms stop / 20 ms sample (settled=True) using real bench_ecu (step_ms=10, sample_ms=20)
        #     vs Dashboard (step_ms=5) when vehicle_sil_bench_ecu is built alongside vehicle_sil_launch.
        bench_ecu = pathlib.Path(launch_exe).resolve().parent.parent / "bench_ecu" / f"vehicle_sil_bench_ecu{EXE}"
        if bench_ecu.is_file():
            cfg_30_20 = scratch / "a6_live_30ms_20ms.yaml"
            cfg_30_20.write_text(
                "vehicle_sil_simulation: 3\n"
                "networks:\n"
                "  - name: BENCH_CAN\n    kind: can\n"
                "  - name: J1939_CAN\n    kind: can\n"
                "participants:\n"
                f"  - name: Engine20\n    command: ['{bench_ecu.as_posix()}', '--bench-step-ms', '10', '--bench-sample-ms', '20', '--bench-vars', '4']\n    step_ms: 10\n"
                f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n"
            )
            with Launch(launch_exe, cfg_30_20, start_paused=True, stop_at_ms=600000, speed="max") as run:
                with run.control() as c:
                    c.sim.run_until(ms(20), timeout=scaled(30.0))
                    self.assertEqual(c.sample("Engine20", at=ms(20), timeout=scaled(15.0)).time, ms(20))

                    c.sim.run_until(ms(30), timeout=scaled(30.0))
                    snap30 = c.snapshot(["Engine20"], settle=True, timeout=scaled(15.0))
                    self.assertTrue(snap30.consistent and snap30.settled)
                    self.assertEqual(snap30.time.now, ms(30))
                    self.assertEqual(snap30.values["Engine20"].time, ms(20))

                    with self.assertRaises(ControlError) as e30:
                        c.sample("Engine20", at=ms(30), timeout=scaled(15.0))
                    self.assertEqual(e30.exception.reason, "wrong-sample-time")

                    with self.assertRaises(ControlError) as e20:
                        c.sample("Engine20", at=ms(20), timeout=scaled(15.0))
                    self.assertEqual(e20.exception.reason, "wrong-stop")

                    self.assertEqual(c.sample("Dashboard", at=ms(30), timeout=scaled(15.0)).time, ms(30))

        # 2. Live free-running wait_until(..., after=...): freshness, zero time commands, strict bool rejection.
        with Launch(launch_exe, cfg_pair, start_paused=False, stop_at_ms=600000, speed=1.0) as run:
            with run.control() as c:
                time_cmds = []
                time_rpc_names = ("Step", "Pause", "Resume", "SetSpeed", "WaitPaused", "Stop")
                orig_time_rpcs = {name: getattr(c._stub, name) for name in time_rpc_names}
                try:
                    for name, fn in orig_time_rpcs.items():
                        def _make_time_wrap(rpc_name, orig_fn):
                            def _wrapped(req, **kw):
                                time_cmds.append(rpc_name)
                                return orig_fn(req, **kw)
                            return _wrapped
                        setattr(c._stub, name, _make_time_wrap(name, fn))

                    first_s = c.wait_until("Engine", lambda v: True, timeout=scaled(15.0))
                    self.assertIsInstance(first_s, Sample)
                    self.assertIsNone(first_s.time_epoch)
                    self.assertGreater(first_s.connection_id, 0)
                    self.assertGreaterEqual(first_s.sequence, 1)

                    next_s = c.wait_until("Engine", lambda v: True, after=first_s, timeout=scaled(15.0))
                    self.assertGreater(next_s.sequence, first_s.sequence)
                    self.assertGreaterEqual(next_s.time, first_s.time)
                    self.assertEqual(next_s.connection_id, first_s.connection_id)
                    self.assertEqual(next_s.incarnation, first_s.incarnation)
                    self.assertIsNone(next_s.time_epoch)

                    with self.assertRaises(TypeError):
                        c.wait_until("Engine", lambda v: [False], after=next_s, timeout=scaled(15.0))  # type: ignore[arg-type,return-value]
                finally:
                    for name, fn in orig_time_rpcs.items():
                        setattr(c._stub, name, fn)
                self.assertEqual(time_cmds, [])

        # 3. Live Blocker #1 E2E regression: SIGKILL Dashboard before run end ->
        #    Hub latches (connected=False, incarnation=<prev>, connection_id=0) on ended run;
        #    sample(), step_until(), and wait_until() MUST all raise reason="not-running".
        #    A tiny `describe: false, required: false` child waits on a marker file during
        #    end_children()'s grace period so the real C++ gRPC Control Server deterministically
        #    stays open while time.ended == True on both Linux and Windows.
        hold_marker = scratch / "a6_live_end_hold.release"
        hold_marker.unlink(missing_ok=True)
        hold_script = scratch / "a6_live_end_hold.py"
        hold_script.write_text(
            "import pathlib, signal, sys, time\n"
            "for _sig_name in ('SIGTERM', 'SIGBREAK'):\n"
            "    _sig = getattr(signal, _sig_name, None)\n"
            "    if _sig is not None:\n"
            "        signal.signal(_sig, signal.SIG_IGN)\n"
            "marker = pathlib.Path(sys.argv[1])\n"
            "deadline = time.monotonic() + float(sys.argv[2])\n"
            "while not marker.exists() and time.monotonic() < deadline:\n"
            "    time.sleep(0.01)\n"
        )
        cfg_end_hold = scratch / "a6_live_end_hold.yaml"
        cfg_end_hold.write_text(
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - name: J1939_CAN\n    kind: can\n"
            "participants:\n"
            f"  - name: Engine\n    command: ['{engine}']\n    step_ms: 10\n"
            f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n"
            f"  - name: EndHold\n    command: ['{pathlib.Path(sys.executable).as_posix()}', "
            f"'{hold_script.as_posix()}', '{hold_marker.as_posix()}', '{scaled(30.0):.1f}']\n"
            "    describe: false\n"
            "    required: false\n"
        )
        try:
            with Launch(
                launch_exe,
                cfg_end_hold,
                start_paused=True,
                stop_at_ms=600000,
                speed="max",
                participant_stop_timeout_ms=int(scaled(15000)),
            ) as run:
                with run.control() as c:
                    with Control(run.address, run=c.run, timeout=scaled(15.0)) as c_bound:
                        c.sim.run_until(ms(0), timeout=scaled(30.0))
                        bound_dash = c.sample("Dashboard", at=ms(0), timeout=scaled(15.0))
                        self.assertGreater(bound_dash.connection_id, 0)
                        bound_dash2 = c_bound.sample("Dashboard", at=ms(0), timeout=scaled(15.0))
                        self.assertEqual(bound_dash2.connection_id, bound_dash.connection_id)

                        dash_pid = run.participant_pids["Dashboard"]
                        os.kill(dash_pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)

                        disc_deadline = time.monotonic() + scaled(15.0)
                        while True:
                            snap_disc = c.snapshot(["Dashboard"], timeout=scaled(15.0))
                            if not snap_disc.peers["Dashboard"].connected or snap_disc.time.ended:
                                if not snap_disc.time.ended:
                                    try:
                                        c.sim.stop()
                                    except ControlError:
                                        pass
                                break
                            if time.monotonic() >= disc_deadline:
                                self.fail("Dashboard did not report disconnected after SIGKILL")
                            time.sleep(0.01)

                        end_deadline = time.monotonic() + scaled(15.0)
                        while True:
                            ended_diag = c.snapshot(["Dashboard"], timeout=scaled(15.0))
                            if ended_diag.time.ended:
                                break
                            if time.monotonic() >= end_deadline:
                                self.fail("Run did not reach time.ended == True after stop")
                            time.sleep(0.01)

                        self.assertTrue(ended_diag.time.ended)
                        self.assertFalse(ended_diag.peers["Dashboard"].connected)
                        from vehicle_sil_control._stubs import pb

                        raw_ended = c._invoke(
                            c._stub.GetSnapshot,
                            pb.GetSnapshotRequest(peers=["Dashboard"], settle_timeout_ms=0),
                            timeout=scaled(15.0),
                        )
                        self.assertTrue(raw_ended.time.ended)
                        self.assertEqual(len(raw_ended.values), 1)
                        self.assertFalse(raw_ended.values[0].connected)
                        self.assertFalse(raw_ended.values[0].HasField("snapshot"))
                        # Disconnect before mark_run_ending() yields connection_id == 0;
                        # fault disconnect after mark_run_ending() clears connected/snapshot
                        # while keeping the latched run-end connection_id.
                        self.assertIn(raw_ended.values[0].connection_id, (0, bound_dash.connection_id))

                        for client_label, ctrl in (("pre_bound_fresh", c_bound), ("polled", c)):
                            for api in ("sample", "step_until", "wait_until"):
                                with self.subTest(client=client_label, ended_disconnect_api=api):
                                    with self.assertRaises(ControlError) as end_ctx:
                                        if api == "sample":
                                            ctrl.sample("Dashboard", at=ms(0), timeout=scaled(15.0))
                                        elif api == "step_until":
                                            ctrl.step_until(
                                                lambda snap: True,
                                                peers=["Dashboard"],
                                                step=ms(10),
                                                max_duration=ms(10),
                                                timeout=scaled(15.0),
                                            )
                                        else:
                                            ctrl.wait_until("Dashboard", lambda v: True, timeout=scaled(15.0))
                                    self.assertEqual(end_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                                    self.assertEqual(end_ctx.exception.reason, "not-running")
                # Release EndHold atomically so the run finishes promptly.
                tmp_marker = hold_marker.with_suffix(".tmp")
                with open(tmp_marker, "w", encoding="utf-8") as fh:
                    fh.write("ok\n")
                    fh.flush()
                os.replace(tmp_marker, hold_marker)
                run.wait(timeout=scaled(60.0))
        finally:
            if not hold_marker.exists():
                tmp_marker = hold_marker.with_suffix(".tmp")
                with open(tmp_marker, "w", encoding="utf-8") as fh:
                    fh.write("ok\n")
                    fh.flush()
                os.replace(tmp_marker, hold_marker)

    def test_live_can_query_and_canlog_cross_language_interop(self):
        """Real C++ vehicle_sil_launch live CAN gRPC RPCs + C++ .canlog -> Python CanLogReader/Timeline interop."""
        from vehicle_sil_control.can_log import CanLogReader, can_log_path_for
        from vehicle_sil_control.timeline import Timeline

        scratch = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])
        tl_path = scratch / "can_interop.timeline.json"
        canlog_path = can_log_path_for(tl_path)
        for p in (tl_path, canlog_path):
            if p.exists():
                p.unlink()

        with Launch(
            os.environ["VEHICLE_SIL_LAUNCH_EXE"],
            self.config,
            start_paused=True,
            stop_at_ms=250,
            speed="max",
            record_can=True,
            can_max_bytes=65_536,
            timeline=tl_path,
        ) as run:
            with run.control() as c:
                c.sim.step(ms(150), timeout=scaled(30.0))

                # Live gRPC summary
                live_sum = c.can_summary()
                self.assertEqual(live_sum["format"], 1)
                ret = live_sum["retention"]
                self.assertTrue(ret["available"])
                self.assertTrue(ret["recording"])
                self.assertFalse(ret["closed"])
                self.assertEqual(ret["max_bytes"], 65_536)
                self.assertGreaterEqual(ret["total_frames"], 2)
                self.assertGreaterEqual(ret["retained_frames"], 2)
                self.assertEqual([n["name"] for n in live_sum["networks"]], ["J1939_CAN"])

                # Live gRPC forward & backward frame queries
                page1 = c.query_can_frames(network="J1939_CAN", limit=2)
                self.assertEqual(len(page1["items"]), 2)
                self.assertEqual([it["seq"] for it in page1["items"]], [1, 2])
                self.assertTrue(all(it["extended"] and it["j1939"] is not None for it in page1["items"]))

                page2 = c.query_can_frames(network="J1939_CAN", after_seq=page1["cursor_seq"], limit=50)
                if page2["items"]:
                    self.assertGreater(page2["items"][0]["seq"], page1["items"][-1]["seq"])

                back = c.query_can_frames(direction="backward", before_seq=ret["latest_seq"] + 1, limit=2)
                self.assertEqual(len(back["items"]), 2)
                self.assertEqual(back["items"][-1]["seq"], ret["latest_seq"])
                self.assertLess(back["items"][0]["seq"], back["items"][1]["seq"])

                # Live gRPC limit=0 parity
                zero = c.query_can_frames(limit=0)
                self.assertEqual(zero["items"], [])
                self.assertTrue(zero["has_more"])

                # Live gRPC buckets & latest
                live_bk = c.can_buckets(bucket_count=5)
                self.assertEqual(len(live_bk["buckets"]), 5)
                self.assertEqual(sum(b["count"] for b in live_bk["buckets"]), ret["retained_frames"])
                live_lat = c.can_latest()
                self.assertGreaterEqual(len(live_lat["entries"]), 1)
                self.assertEqual(
                    sum(e["count"] for e in live_lat["entries"]),
                    live_lat["retention"]["retained_frames"],
                )
                self.assertIn("prev_dlc", live_lat["entries"][0])

                # Resume to stop_at_ms=250 so C++ flushes & closes the .canlog sidecar
                c.sim.resume()
            result = run.wait(timeout=scaled(30.0))
            self.assertEqual(result["result"], "passed", result)

        self.assertTrue(tl_path.is_file(), f"missing timeline file {tl_path}")
        self.assertTrue(canlog_path.is_file(), f"missing sidecar .canlog file {canlog_path}")

        # Bit-exact C++ .canlog -> Python CanLogReader verification
        with CanLogReader(canlog_path) as reader:
            self.assertTrue(reader.clean_close)
            disk_sum = reader.summary()
            self.assertEqual(disk_sum["format"], 1)
            self.assertTrue(disk_sum["retention"]["closed"])
            self.assertTrue(disk_sum["retention"]["clean_close"])
            self.assertEqual(disk_sum["retention"]["max_bytes"], 65_536)
            self.assertGreaterEqual(disk_sum["retention"]["total_frames"], ret["total_frames"])

            all_q = reader.query(network="J1939_CAN", limit=2000)
            self.assertEqual(len(all_q["items"]), disk_sum["retention"]["retained_frames"])
            # First two frames match the live gRPC query bit-for-bit!
            self.assertEqual(all_q["items"][:2], page1["items"])

            # Bloom / SA filtering on real J1939 PGN from Engine (0xFF10 / SA 0x00)
            first_pgn = all_q["items"][0]["j1939"]["pgn"]
            pgn_q = reader.query(pgn=first_pgn, sa=all_q["items"][0]["j1939"]["sa"])
            self.assertGreaterEqual(len(pgn_q["items"]), 1)
            self.assertTrue(all(it["j1939"]["pgn"] == first_pgn for it in pgn_q["items"]))

            # Non-existent ID pruned cleanly
            miss_q = reader.query(can_id=0x7FF, extended=False)
            self.assertEqual(miss_q["items"], [])

            disk_bk = reader.buckets(bucket_count=4)
            self.assertEqual(len(disk_bk["buckets"]), 4)
            self.assertEqual(sum(b["count"] for b in disk_bk["buckets"]), disk_sum["retention"]["retained_frames"])

        # Timeline.load() auto-attaches sidecar .canlog and delegates can_summary/can_frames/can_buckets
        with Timeline.load(tl_path) as tl:
            self.assertIsNotNone(tl.can_log)
            self.assertEqual(tl.can_summary()["retention"]["total_frames"], disk_sum["retention"]["total_frames"])
            tl_page = tl.can_frames(direction="backward", limit=2)
            self.assertEqual(len(tl_page["items"]), 2)
            self.assertEqual(tl_page["items"][-1]["seq"], disk_sum["retention"]["latest_seq"])
            tl_bk = tl.can_buckets(bucket_count=4)
            self.assertEqual(sum(b["count"] for b in tl_bk["buckets"]), disk_sum["retention"]["retained_frames"])

    def test_canlog_eviction_cross_language_interop(self):
        """Real C++ vehicle_sil_launch with --can-max-bytes 65536 triggers multi-chunk eviction verified by Python CanLogReader."""
        from vehicle_sil_control.can_log import CanLogReader, can_log_path_for

        scratch = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])
        tl_path = scratch / "can_eviction.timeline.json"
        canlog_path = can_log_path_for(tl_path)
        for p in (tl_path, canlog_path):
            if p.exists():
                p.unlink()

        proc = subprocess.run(
            [
                os.environ["VEHICLE_SIL_LAUNCH_EXE"],
                "run",
                str(self.config),
                "--disable",
                "Dashboard",
                "--stop-at-ms",
                "400000",
                "--speed",
                "max",
                "--record-can",
                "--can-max-bytes",
                "65536",
                "--timeline",
                str(tl_path),
                "--json",
            ],
            capture_output=True,
            text=True,
            timeout=scaled(60.0),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(canlog_path.is_file())

        with CanLogReader(canlog_path) as reader:
            self.assertTrue(reader.clean_close)
            s = reader.summary()
            ret = s["retention"]
            self.assertEqual(ret["max_bytes"], 65_536)
            self.assertLessEqual(ret["retained_bytes"], 65_536)
            self.assertGreater(ret["dropped_frames"], 0)
            self.assertGreater(ret["oldest_seq"], 1)
            self.assertEqual(ret["oldest_seq"], ret["dropped_frames"] + 1)
            self.assertEqual(ret["retained_frames"] + ret["dropped_frames"], ret["total_frames"])
            self.assertEqual(s["networks"][0]["dropped_frames"], ret["dropped_frames"])
            self.assertIsNotNone(s["networks"][0]["dropped_from_ns"])
            self.assertIsNotNone(s["networks"][0]["dropped_before_ns"])

            q = reader.query(after_seq=0, limit=5)
            self.assertTrue(q["requested_evicted"])
            self.assertEqual(q["items"][0]["seq"], ret["oldest_seq"])

            bk = reader.buckets(bucket_count=10)
            self.assertEqual(sum(b["count"] for b in bk["buckets"]), ret["retained_frames"])

    def test_z_target_binding_and_acceptance_order(self):
        """Real C++ control server: enforces target binding with zero fallback and applies
        same-opportunity writes in acceptance order without trailing invalid pollution."""
        from vehicle_sil_control._stubs import pb

        c = self.c
        t = c.low.wait_paused(timeout=60)
        self.assertTrue(t.paused)
        if t.holding:
            t = c.sim.step(ms(10))
        peers = {p.participant: p for p in c.peers()}
        eng = peers["Engine"]
        dash = peers["Dashboard"]
        self.assertTrue(eng.incarnation and eng.connection_id >= 1)
        self.assertTrue(dash.incarnation and dash.connection_id >= 1)
        eng_live = (eng.incarnation, eng.connection_id)
        dash_live = (dash.incarnation, dash.connection_id)

        # 1. Exact stale-target repro (paused -> holding step(10ms) -> observe Engine -> stale target
        #    ("stale", connection_id + 999) -> wait queued -> step(10ms) -> stays 20 -> 20 invalid).
        before_sample = c.values("Engine")
        self.assertIsNotNone(before_sample)
        before_throttle = before_sample.values["engine.throttle"]
        seq_stale_repro = c.low.submit_write(
            {"Engine": {"engine.throttle": 66.0}},
            targets={"Engine": ("stale", eng.connection_id + 999)},
        )
        op_stale_repro_q = c.low.wait(seq_stale_repro, until="queued")
        self.assertEqual(op_stale_repro_q.targets[0].status, "invalid")
        self.assertEqual(op_stale_repro_q.targets[0].applied_writes, 0)
        c.sim.step(ms(10))
        op_stale_repro_done = c.low.wait(seq_stale_repro)
        self.assertEqual(op_stale_repro_done.targets[0].status, "invalid")
        self.assertEqual(op_stale_repro_done.targets[0].applied_writes, 0)
        self.assertEqual(c.values("Engine").values["engine.throttle"], before_throttle)

        # 1b. Raw target-less WriteBound and Write both settle invalid with applied_writes=0 and zero fallback.
        for raw_method in (c._stub.WriteBound, c._stub.Write):
            raw_reply = raw_method(
                pb.WriteRequest(
                    writes=[pb.PeerWrite(peer="Engine", name="engine.throttle", value=pb.Value(d=88.0))],
                ),
                timeout=10.0,
            )
            raw_op = c.low.wait(raw_reply.seq)
            self.assertTrue(raw_op.done)
            self.assertEqual(raw_op.targets[0].status, "invalid")
            self.assertEqual(raw_op.targets[0].applied_writes, 0)

        # 1c. Happy-path valid target applies cleanly (throttle -> 66.0).
        seq_happy = c.low.submit_write(
            {"Engine": {"engine.throttle": 66.0}},
            targets={"Engine": eng_live},
        )
        self.assertIn(c.low.wait(seq_happy, until="queued").targets[0].status, ("queued", "applied"))
        c.sim.step(ms(10))
        op_happy = c.low.wait(seq_happy)
        self.assertEqual(op_happy.targets[0].status, "applied")
        self.assertEqual(c.values("Engine").values["engine.throttle"], 66.0)

        # 2. Partial batch {Dashboard: live, Engine: wrong incarnation} applies Dashboard and rejects Engine (stays 66.0).
        seq_partial = c.low.submit_write(
            {"Dashboard": {"ecu.connected": True}, "Engine": {"engine.throttle": 77.0}},
            targets={"Dashboard": dash_live, "Engine": ("stale-incarnation", eng.connection_id)},
        )
        op_q = c.low.wait(seq_partial, until="queued")
        q_by_peer = {tr.peer: tr for tr in op_q.targets}
        self.assertEqual(q_by_peer["Engine"].status, "invalid")
        self.assertEqual(q_by_peer["Engine"].applied_writes, 0)
        self.assertIn(q_by_peer["Dashboard"].status, ("queued", "applied"))

        # 3. Stale connection_id on live incarnation also settles invalid with applied_writes=0.
        seq_stale_cid = c.low.submit_write(
            {"Engine": {"engine.throttle": 55.0}},
            targets={"Engine": (eng.incarnation, eng.connection_id + 999)},
        )
        op_stale_cid = c.low.wait(seq_stale_cid)
        self.assertEqual(op_stale_cid.targets[0].status, "invalid")
        self.assertEqual(op_stale_cid.targets[0].applied_writes, 0)

        # Step once to settle Dashboard; Engine throttle must stay at 66.0 untouched by rejected writes.
        t_after_partial = c.sim.step(ms(10))
        op_partial_done = c.low.wait(seq_partial)
        self.assertEqual({tr.peer: tr.status for tr in op_partial_done.targets}["Dashboard"], "applied")
        self.assertEqual(c.values("Engine").values["engine.throttle"], 66.0)

        # 4. Acceptance order at the same apply opportunity: 40 then 50, plus trailing invalid op (99) -> 50.
        target_at = t_after_partial.now + ms(5)
        seq_40 = c.low.submit_write({"Engine": {"engine.throttle": 40.0}}, at=target_at, targets={"Engine": eng_live})
        seq_50 = c.low.submit_write({"Engine": {"engine.throttle": 50.0}}, at=target_at, targets={"Engine": eng_live})
        seq_bad = c.low.submit_write(
            {"Engine": {"engine.throttle": 99.0}},
            at=target_at,
            targets={"Engine": ("stale-trailing", eng.connection_id)},
        )
        self.assertLess(seq_40, seq_50)
        self.assertLess(seq_50, seq_bad)
        self.assertEqual(c.low.wait(seq_bad).targets[0].status, "invalid")
        t_after_4 = c.sim.step(ms(10))
        self.assertEqual(c.low.wait(seq_40).targets[0].status, "applied")
        self.assertEqual(c.low.wait(seq_50).targets[0].status, "applied")
        self.assertEqual(c.values("Engine").values["engine.throttle"], 50.0)

        # 5. Reverse acceptance order at the next opportunity: 50 then 40 -> 40.
        target_at2 = t_after_4.now + ms(5)
        seq_r50 = c.low.submit_write({"Engine": {"engine.throttle": 50.0}}, at=target_at2, targets={"Engine": eng_live})
        seq_r40 = c.low.submit_write({"Engine": {"engine.throttle": 40.0}}, at=target_at2, targets={"Engine": eng_live})
        c.sim.step(ms(10))
        self.assertEqual(c.low.wait(seq_r50).targets[0].status, "applied")
        self.assertEqual(c.low.wait(seq_r40).targets[0].status, "applied")
        self.assertEqual(c.values("Engine").values["engine.throttle"], 40.0)


class ConversionTest(unittest.TestCase):
    """What the client makes of the server's messages, without a server."""

    def test_variables_and_values(self):
        from vehicle_sil_control import client
        from vehicle_sil_control._stubs import pb
        lamp = client._variable(pb.VariableInfo(name="cabin.lamp", type=pb.VALUE_TYPE_ENUM, causality=pb.CAUSALITY_INPUT,
                                                items=[pb.EnumItem(name="off", value=0), pb.EnumItem(name="high", value=2)]))
        self.assertEqual((lamp.type, lamp.causality, lamp.items), ("enum", "input", {"off": 0, "high": 2}))
        self.assertTrue(lamp.writable)
        brake = client._variable(pb.VariableInfo(name="cabin.parking_brake", type=pb.VALUE_TYPE_BOOL,
                                                 causality=pb.CAUSALITY_OUTPUT))
        self.assertEqual((brake.type, brake.writable), ("bool", False))
        unspecified = client._variable(pb.VariableInfo(name="cabin.mystery", type=pb.VALUE_TYPE_BOOL,
                                                       causality=pb.CAUSALITY_UNSPECIFIED))
        self.assertFalse(unspecified.writable)
        param = client._variable(pb.VariableInfo(name="cabin.gain", type=pb.VALUE_TYPE_REAL,
                                                 causality=pb.CAUSALITY_PARAMETER))
        self.assertTrue(param.writable)
        for value in (True, False, 7, 2.5):
            back = client._value(client._to_value(value))
            self.assertEqual((type(back), back), (type(value), value))

    def test_which_writes_took_effect(self):
        import contextlib
        import io
        from vehicle_sil_control import __main__ as cli
        from vehicle_sil_control import client
        from vehicle_sil_control._stubs import pb
        op = client._operation(pb.Operation(seq=4, done=True, targets=[
            pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_REJECTED, reason="engine.fault: a setter threw: no",
                            applied_writes=1, failed_write=1),
            pb.TargetResult(peer="Body", status=pb.TARGET_STATUS_INVALID, applied_writes=0),
            pb.TargetResult(peer="Gate", status=pb.TARGET_STATUS_UNKNOWN),
            pb.TargetResult(peer="CancelZero", status=pb.TARGET_STATUS_CANCELLED, reason="the simulation ended",
                            applied_writes=0),
            pb.TargetResult(peer="CancelPartial", status=pb.TARGET_STATUS_CANCELLED, reason="the simulation ended",
                            applied_writes=1),
            pb.TargetResult(peer="CancelUnknown", status=pb.TARGET_STATUS_CANCELLED, reason="the simulation ended")]))
        self.assertEqual(
            [(t.status, t.applied_writes, t.failed_write) for t in op.targets],
            [
                ("rejected", 1, 1),
                ("invalid", 0, None),
                ("unknown", None, None),
                ("cancelled", 0, None),
                ("cancelled", 1, None),
                ("cancelled", None, None),
            ],
        )
        # CLI JSON and human output preserve 0 vs positive vs None for cancelled.
        as_dict = cli._operation_to_dict(op, ["pre.rx", "app.x"])
        self.assertEqual(
            [(t["peer"], t["status"], t["applied_writes"], t["failed_write"]) for t in as_dict["targets"][3:]],
            [
                ("CancelZero", "cancelled", 0, None),
                ("CancelPartial", "cancelled", 1, None),
                ("CancelUnknown", "cancelled", None, None),
            ],
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            cli._print_operation(op, ["pre.rx", "app.x"])
        out = buf.getvalue()
        self.assertIn("CancelZero: cancelled (the simulation ended), 0 of 2 writes took effect", out)
        self.assertIn("CancelPartial: cancelled (the simulation ended), 1 of 2 writes took effect", out)
        self.assertIn("CancelUnknown: cancelled (the simulation ended), applied writes unknown", out)

    def test_values_text_equality_and_repr(self):
        plain = Values("Body", "inc1", ms(10), 1, {"cabin.lamp": 2, "cabin.ok": True, "cabin.speed": 50.0})
        with_enums = Values(
            "Body",
            "inc1",
            ms(10),
            1,
            {"cabin.lamp": 2, "cabin.ok": True, "cabin.speed": 50.0},
            _enums={"cabin.lamp": {0: "off", 2: "high"}, "cabin.ok": {1: "yes"}},
        )
        # Direct construction without _enums stays equal to one with _enums, and repr hides _enums.
        self.assertEqual(plain, with_enums)
        self.assertNotIn("_enums", repr(with_enums))
        self.assertIsNone(plain.text("cabin.lamp"))
        self.assertEqual(with_enums.text("cabin.lamp"), "high")
        # Bool must not match integer enum 1; non-enum and missing names return None.
        self.assertIsNone(with_enums.text("cabin.ok"))
        self.assertIsNone(with_enums.text("cabin.speed"))
        self.assertIsNone(with_enums.text("missing.var"))
        # Unlisted enum integer returns None.
        unlisted = Values("Body", "inc1", ms(10), 2, {"cabin.lamp": 99}, _enums={"cabin.lamp": {0: "off", 2: "high"}})
        self.assertIsNone(unlisted.text("cabin.lamp"))

    def test_time_state_and_peer_snapshot_projection(self):
        from concurrent import futures
        import grpc
        from vehicle_sil_control import TimeState, __version__, client
        from vehicle_sil_control._stubs import pb, rpc

        default_time = TimeState(
            available=True, now=ms(0), paused=True, pause_target=None, speed=None, running=False
        )
        self.assertFalse(default_time.holding)
        self.assertEqual(default_time.time_epoch, 0)

        default_peer = PeerSnapshot(peer="Engine", incarnation="e1", connected=True, virtual_time=True)
        self.assertFalse(default_peer.settled)
        self.assertEqual(default_peer.availability, {})
        self.assertEqual(default_peer.connection_id, 0)

        projected_time = client._time(pb.TimeState(
            available=True, now_ns=ms(5).ns, paused=True, running=False, ended=False,
            time_step_ns=ms(5).ns, holding=True, time_epoch=12,
        ))
        self.assertTrue(projected_time.holding)
        self.assertEqual(projected_time.time_epoch, 12)

        list_peers_calls = 0

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=__version__,
                    run="r-proj",
                )

            def ListPeers(self, request, context):
                nonlocal list_peers_calls
                list_peers_calls += 1
                return pb.ListPeersReply(peers=[
                    pb.PeerInfo(
                        participant="Engine", incarnation="e1", connected=True, has_agent=True, virtual_time=True,
                        connection_id=10,
                        schema=[
                            pb.VariableInfo(
                                name="a",
                                type=pb.VALUE_TYPE_INTEGER,
                                causality=pb.CAUSALITY_INPUT,
                                availability=pb.AVAILABILITY_UNKNOWN,
                            ),
                            pb.VariableInfo(name="b", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT),
                            pb.VariableInfo(
                                name="c",
                                type=pb.VALUE_TYPE_INTEGER,
                                causality=pb.CAUSALITY_OUTPUT,
                                availability=pb.AVAILABILITY_INACTIVE,
                            ),
                        ],
                    ),
                    pb.PeerInfo(
                        participant="Body", incarnation="b1", connected=True, has_agent=True, virtual_time=True,
                        connection_id=11,
                        schema=[pb.VariableInfo(name="x", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
                    ),
                ])

            def GetSnapshot(self, request, context):
                return pb.GetSnapshotReply(
                    time=pb.TimeState(
                        available=True, now_ns=0, paused=True, running=False, ended=False,
                        time_step_ns=ms(5).ns, holding=True, time_epoch=9,
                    ),
                    consistent=True,
                    settled=False,
                    values=[
                        pb.PeerValues(
                            peer="Engine", incarnation="e1", connected=True, virtual_time=True,
                            settled=True,
                            availability=[pb.AVAILABILITY_UNKNOWN, pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_INACTIVE],
                            snapshot=pb.Snapshot(time_ns=0, sequence=1, values=[pb.Value(i=1), pb.Value(i=2), pb.Value(i=3)]),
                        ),
                        pb.PeerValues(
                            peer="Body", incarnation="b1", connected=True, virtual_time=True,
                            settled=False,
                            availability=[],
                            snapshot=pb.Snapshot(time_ns=0, sequence=1, values=[pb.Value(i=4)]),
                        ),
                    ],
                )

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)

        with Control(f"127.0.0.1:{port}") as c:
            snap = c.snapshot(["Engine", "Body"])
            self.assertTrue(snap.time.holding)
            self.assertEqual(snap.time.time_epoch, 9)
            self.assertTrue(snap.peers["Engine"].settled)
            self.assertEqual(snap.peers["Engine"].connection_id, 10)
            self.assertEqual(snap.peers["Engine"].availability, {"a": "unknown", "b": "active", "c": "inactive"})
            self.assertFalse(snap.peers["Body"].settled)
            self.assertEqual(snap.peers["Body"].connection_id, 11)
            self.assertEqual(snap.peers["Body"].availability, {"x": "active"})
            calls_after_first = list_peers_calls
            snap2 = c.snapshot(["Engine", "Body"])
            self.assertEqual(list_peers_calls, calls_after_first)
            self.assertEqual(snap2.peers["Engine"].availability, {"a": "unknown", "b": "active", "c": "inactive"})

    def test_public_client_methods_have_docstrings(self):
        from vehicle_sil_control import check, client, launcher, serve, sim_time

        for cls in (
            Control,
            client.ControlError,
            client.WriteError,
            client._Simulation,
            client._LowLevel,
            client.Variable,
            client.Peer,
            client.Target,
            client.Operation,
            client.TimeState,
            client.SimulationState,
            client.Values,
            client.Snapshot,
            client.EventInfo,
            client.StepUntilResult,
            sim_time.SimTime,
            check.CheckResult,
            launcher.Launch,
            serve.Serve,
            serve.RunHandle,
        ):
            self.assertTrue(cls.__doc__, f"{cls.__name__} missing class docstring")
            for name, member in vars(cls).items():
                if name.startswith("_"):
                    continue
                if isinstance(member, property):
                    self.assertTrue(member.fget and member.fget.__doc__, f"{cls.__name__}.{name} missing docstring")
                elif isinstance(member, (classmethod, staticmethod)):
                    self.assertTrue(member.__func__.__doc__, f"{cls.__name__}.{name} missing docstring")
                elif callable(member):
                    self.assertTrue(member.__doc__, f"{cls.__name__}.{name} missing docstring")

    def test_write_and_cli_send_enum_item_names(self):
        from concurrent import futures
        import grpc
        from vehicle_sil_control import __version__
        from vehicle_sil_control._stubs import pb, rpc

        received = []

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=__version__,
                    run="r-enum",
                    features=["bound-write-v1"],
                )

            def ListPeers(self, request, context):
                return pb.ListPeersReply(
                    peers=[
                        pb.PeerInfo(
                            participant="Vcu",
                            incarnation="vcu-inc1",
                            connected=True,
                            has_agent=True,
                            simulation_state="Running",
                            virtual_time=True,
                            step_ns=10_000_000,
                            sample_period_ns=10_000_000,
                            connection_id=1,
                            first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                            schema=[
                                pb.VariableInfo(
                                    name="vcu.gear",
                                    type=pb.VALUE_TYPE_ENUM,
                                    causality=pb.CAUSALITY_INPUT,
                                    items=[pb.EnumItem(name="P", value=0), pb.EnumItem(name="D", value=1)],
                                ),
                                pb.VariableInfo(name="vcu.speed", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
                                pb.VariableInfo(name="vcu.ok", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_INPUT),
                                pb.VariableInfo(name="vcu.gain", type=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT),
                                pb.VariableInfo(name="vcu.flag", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_INPUT),
                                pb.VariableInfo(name="vcu.count", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
                            ],
                        )
                    ]
                )

            def Write(self, request, context):
                received.append(request)
                return pb.WriteReply(seq=len(received))

            def WriteBound(self, request, context):
                received.append(request)
                return pb.WriteReply(seq=len(received))

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)
        address = f"127.0.0.1:{port}"

        with Control(address) as c:
            seq = c.low.submit_write({"Vcu": {"vcu.gear": "D", "vcu.speed": 42, "vcu.ok": True, "vcu.gain": 1.5}})
            self.assertEqual(seq, 1)

        self.assertEqual(len(received), 1)
        by_name = {w.name: w for w in received[0].writes}
        self.assertTrue(by_name["vcu.gear"].HasField("item"))
        self.assertFalse(by_name["vcu.gear"].HasField("value"))
        self.assertEqual(by_name["vcu.gear"].item, "D")
        self.assertFalse(by_name["vcu.speed"].HasField("item"))
        self.assertEqual(by_name["vcu.speed"].value.i, 42)
        self.assertTrue(by_name["vcu.ok"].value.b)
        self.assertEqual(by_name["vcu.gain"].value.d, 1.5)

        out = subprocess.run(
            [
                sys.executable, "-m", "vehicle_sil_control", "--server", address,
                "set", "Vcu", "vcu.gear=D", "vcu.flag=true", "vcu.count=7", "vcu.gain=2.5", "--wait", "none",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(len(received), 2)
        cli_by_name = {w.name: w for w in received[1].writes}
        self.assertTrue(cli_by_name["vcu.gear"].HasField("item"))
        self.assertFalse(cli_by_name["vcu.gear"].HasField("value"))
        self.assertEqual(cli_by_name["vcu.gear"].item, "D")
        self.assertTrue(cli_by_name["vcu.flag"].value.b)
        self.assertEqual(cli_by_name["vcu.count"].value.i, 7)
        self.assertEqual(cli_by_name["vcu.gain"].value.d, 2.5)


def ping_server(test, release, *, run: str = "r-release"):
    """A gRPC server on a free local port whose ControlService answers Ping alone (with `release` as
    the server's vehicle-sil release and `run` as PingReply.run) and every other call with UNIMPLEMENTED.
    Returns (its address, the list of the Ping requests' texts)."""
    from concurrent import futures
    import grpc
    from vehicle_sil_control._stubs import pb, rpc
    pings = []

    class Service(rpc.ControlServiceServicer):
        def Ping(self, request, context):
            pings.append(request.text)
            return pb.PingReply(
                text=request.text,
                server_version="vehicle-sil control v1",
                vehicle_sil=release,
                run=run,
            )

    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    rpc.add_ControlServiceServicer_to_server(Service(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    test.addCleanup(server.stop, None)
    return f"127.0.0.1:{port}", pings


class ReleaseTest(unittest.TestCase):
    """The client pings once before its first call and refuses a server of another release."""

    def test_the_same_release_is_checked_once(self):
        import vehicle_sil_control
        address, pings = ping_server(self, vehicle_sil_control.__version__)
        c = Control(address)
        self.addCleanup(c.close)
        self.assertEqual(pings, [])  # making a Control does not connect
        self.assertEqual(c.ping("one"), "vehicle-sil control v1")
        self.assertEqual(c.ping("two"), "vehicle-sil control v1")
        self.assertEqual(pings, ["", "one", "two"])  # the check, then the calls

    def refused(self, release):
        import grpc
        address, pings = ping_server(self, release)
        with Control(address) as c:
            for call in (c.peers, lambda: next(iter(c.watch()))):  # a call, and a watch
                with self.assertRaises(ControlError) as refused:
                    call()
                self.assertEqual(refused.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertEqual(pings, ["", ""])  # refused at the check, before the call; asked again next time
        return str(refused.exception)

    def test_another_release_is_refused(self):
        import vehicle_sil_control
        self.assertEqual(self.refused("0.0.1"),
                         f"FAILED_PRECONDITION: the control server is vehicle-sil 0.0.1; this vehicle_sil_control is "
                         f"{vehicle_sil_control.__version__}: use the vehicle_sil_control of the same release as the "
                         "launcher")

    def test_unsupported_protocol_version_is_refused(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc

        pings = []

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                pings.append(request.text)
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v999",
                    vehicle_sil=vehicle_sil_control.__version__,
                )

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)
        with Control(f"127.0.0.1:{port}") as c:
            with self.assertRaises(ControlError) as refused:
                c.peers()
            self.assertEqual(refused.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertIn("protocol version", str(refused.exception))
            self.assertFalse(c._checked)
        self.assertEqual(pings, [""])


def run_server(test, run, required=False):
    """A gRPC server on a free local port whose ControlService answers Ping (with `run` as its run)
    and GetTime, and refuses a GetTime for another run (or without one, if `required`) as the
    launcher's server does. Returns (its address, the metadata of each call as a dict)."""
    from concurrent import futures
    import grpc
    import vehicle_sil_control
    from vehicle_sil_control._stubs import pb, rpc
    calls = []

    class Service(rpc.ControlServiceServicer):
        def Ping(self, request, context):
            calls.append(("Ping", dict(context.invocation_metadata())))
            return pb.PingReply(text=request.text, server_version="vehicle-sil control v1",
                                vehicle_sil=vehicle_sil_control.__version__, run=run)

        def GetTime(self, request, context):
            metadata = dict(context.invocation_metadata())
            calls.append(("GetTime", metadata))
            asked = metadata.get("vehicle-sil-run")
            why = "run-required" if asked is None and required else "run-changed" if asked not in (None, run) else ""
            if why:
                context.set_trailing_metadata((("vehicle-sil-reason", why),))
                context.abort(grpc.StatusCode.FAILED_PRECONDITION, f"cannot read the time: {why}")
            return pb.TimeState(available=True, paused=True)

    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    rpc.add_ControlServiceServicer_to_server(Service(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    test.addCleanup(server.stop, None)
    return f"127.0.0.1:{port}", calls


class RunBindingTest(unittest.TestCase):
    """The run a Control is bound to goes with every call; a refusal for the run has its reason."""

    def test_the_run_and_the_token_go_with_every_call(self):
        address, calls = run_server(self, "4f2a-1", required=True)
        with Control(address, token="t" * 16, run="4f2a-1") as c:
            self.assertEqual(c.run, "4f2a-1")
            self.assertTrue(c.sim.time().paused)
            self.assertEqual(c.current_run(), "4f2a-1")
        self.assertEqual([name for name, _ in calls], ["Ping", "GetTime", "Ping"])  # the release check first
        for _, metadata in calls:
            self.assertEqual(metadata.get("vehicle-sil-run"), "4f2a-1")
            self.assertEqual(metadata.get("authorization"), "Bearer " + "t" * 16)

    def test_without_explicit_run_pins_from_first_ping_on_same_channel(self):
        # Owner Decision ④ (A5): Control(address) without explicit run= pins PingReply.run on its
        # single initial Ping and attaches vehicle-sil-run on all subsequent RPCs (pre-A5 sent no run).
        address, calls = run_server(self, "4f2a-1", required=True)
        with Control(address) as c:
            self.assertIsNone(c.run)
            self.assertTrue(c.sim.time().paused)
            self.assertEqual(c.run, "4f2a-1")
        self.assertEqual([name for name, _ in calls], ["Ping", "GetTime"])
        self.assertNotIn("vehicle-sil-run", calls[0][1])
        self.assertEqual(calls[1][1].get("vehicle-sil-run"), "4f2a-1")

    def test_a_refusal_for_the_run_has_its_reason(self):
        import grpc
        address, calls = run_server(self, "4f2a-2", required=True)
        with Control(address, run="4f2a-1") as c:
            with self.assertRaises(ControlError) as refused:
                c.sim.time()
            self.assertEqual(refused.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(refused.exception.reason, "run-changed")
            self.assertNotIn("Control.for_current_run", str(refused.exception))
            self.assertEqual(c.current_run(), "4f2a-2")  # Ping is not refused: it tells the run now
        self.assertEqual([name for name, _ in calls], ["Ping", "Ping", "Ping"])

        # Empty PingReply.run is refused before any subsequent RPC (never sends unpinned calls).
        empty_addr, empty_calls = run_server(self, "", required=False)
        with Control(empty_addr) as c_empty:
            with self.assertRaises(ControlError) as empty_refused:
                c_empty.sim.time()
            self.assertEqual(empty_refused.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertIn("belongs to no run", str(empty_refused.exception))
            self.assertIsNone(c_empty.run)
        self.assertEqual([name for name, _ in empty_calls], ["Ping"])

    def test_for_current_run_binds_to_the_run_ping_reports(self):
        # Owner Decision ④: for_current_run performs ONE Ping on the same channel (no second Ping/reconnect).
        address, calls = run_server(self, "4f2a-3", required=True)
        with Control.for_current_run(address, timeout=5.0) as c:
            self.assertEqual(c.run, "4f2a-3")
            self.assertTrue(c.sim.time().paused)
        self.assertEqual([name for name, _ in calls], ["Ping", "GetTime"])
        self.assertEqual(calls[-1][1].get("vehicle-sil-run"), "4f2a-3")
        with self.assertRaises(TypeError):
            Control.for_current_run(address, run="4f2a-3")

    def test_for_current_run_needs_a_run(self):
        import grpc
        address, _ = run_server(self, "")
        with self.assertRaises(ControlError) as refused:
            Control.for_current_run(address)
        self.assertEqual(refused.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertIn("belongs to no run", str(refused.exception))

    def test_an_empty_run_is_refused(self):
        with self.assertRaises(ValueError):
            Control("127.0.0.1:1", run="")

    def test_unavailable_hint_for_run_bound_and_unbound_control(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(text=request.text, server_version="vehicle-sil control v1",
                                    vehicle_sil=vehicle_sil_control.__version__, run="4f2a-9")

            def GetTime(self, request, context):
                return pb.TimeState(available=True, paused=True)

            def Watch(self, request, context):
                yield pb.Update(initial_done=True)

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        address = f"127.0.0.1:{port}"
        try:
            bound = Control(address, run="4f2a-9", timeout=2.0)
            unbound = Control(address, timeout=2.0)
            self.addCleanup(bound.close)
            self.addCleanup(unbound.close)
            # Establish release check while the server is alive.
            self.assertTrue(bound.sim.time().paused)
            self.assertTrue(unbound.sim.time().paused)
        finally:
            server.stop(0).wait()

        # After the run's server stops: run-bound Control gets UNAVAILABLE with the hint (call, watch, and fresh).
        with self.assertRaises(ControlError) as bound_err:
            bound.sim.time()
        self.assertEqual(bound_err.exception.code, grpc.StatusCode.UNAVAILABLE)
        self.assertEqual(bound_err.exception.reason, "")
        self.assertIn("4f2a-9", str(bound_err.exception))
        self.assertIn("Serve", str(bound_err.exception))
        self.assertIn("new Control", str(bound_err.exception))

        with self.assertRaises(ControlError) as watch_err:
            list(bound.watch(timeout=2.0))
        self.assertEqual(watch_err.exception.code, grpc.StatusCode.UNAVAILABLE)
        self.assertIn("new Control", str(watch_err.exception))

        with Control(address, run="4f2a-9", timeout=2.0) as fresh_bound:
            with self.assertRaises(ControlError) as fresh_err:
                fresh_bound.ping()
        self.assertEqual(fresh_err.exception.code, grpc.StatusCode.UNAVAILABLE)
        self.assertIn("4f2a-9", str(fresh_err.exception))
        self.assertIn("new Control", str(fresh_err.exception))

        # After auto-pinning on initial Ping (Owner Decision ④), Control(address) is also pinned to '4f2a-9'
        # and emits the run-gone hint; only a fresh Control that has not pinned a run yet omits the hint.
        with self.assertRaises(ControlError) as unbound_err:
            unbound.sim.time()
        self.assertEqual(unbound_err.exception.code, grpc.StatusCode.UNAVAILABLE)
        self.assertIn("4f2a-9", str(unbound_err.exception))
        self.assertIn("new Control", str(unbound_err.exception))

        with Control(address, timeout=2.0) as fresh_unbound:
            with self.assertRaises(ControlError) as fresh_unbound_err:
                fresh_unbound.ping()
        self.assertEqual(fresh_unbound_err.exception.code, grpc.StatusCode.UNAVAILABLE)
        self.assertNotIn("new Control", str(fresh_unbound_err.exception))


def mock_values_server(
    test,
    *,
    watch_delay: float = 0.0,
    watch_hang: bool = False,
    ping_delay: float = 0.0,
    ping_hang: bool = False,
    ping_calls=None,
    ping_started=None,
    watch_deadlines=None,
):
    """In-process gRPC server serving Ping, ListPeers, GetValues, GetSnapshot, and Watch."""
    from concurrent import futures
    import grpc
    import vehicle_sil_control
    from vehicle_sil_control._stubs import pb, rpc

    schema = [
        pb.VariableInfo(name="ecu.connected", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_INPUT, builtin=True),
        pb.VariableInfo(name="peer.speed", type=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
        pb.VariableInfo(
            name="j1939.CAN1.node0.address_state",
            type=pb.VALUE_TYPE_ENUM,
            causality=pb.CAUSALITY_OUTPUT,
            builtin=True,
            items=[pb.EnumItem(name="claiming", value=2), pb.EnumItem(name="claimed", value=3)],
        ),
        pb.VariableInfo(name="engine.speed", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, builtin=False),
        pb.VariableInfo(
            name="engine.mode",
            type=pb.VALUE_TYPE_ENUM,
            causality=pb.CAUSALITY_INPUT,
            builtin=False,
            items=[pb.EnumItem(name="idle", value=0), pb.EnumItem(name="drive", value=1)],
        ),
    ]
    peer_info = pb.PeerInfo(
        participant="Engine",
        incarnation="inc-1",
        connected=True,
        schema=schema,
        has_agent=True,
        simulation_state="Running",
        virtual_time=True,
        connection_id=1,
    )
    snap_pb = pb.Snapshot(
        time_ns=ms(100).ns,
        sequence=5,
        values=[pb.Value(b=True), pb.Value(d=1.5), pb.Value(i=3), pb.Value(i=1800), pb.Value(i=1)],
    )
    stop_watch = threading.Event()

    class Service(rpc.ControlServiceServicer):
        def Ping(self, request, context):
            if ping_calls is not None:
                ping_calls.append(request.text)
            if ping_started is not None:
                ping_started.set()
            if ping_hang:
                stop_watch.wait(timeout=10.0)
            elif ping_delay > 0:
                stop_watch.wait(timeout=ping_delay)
            return pb.PingReply(text=request.text, server_version="vehicle-sil control v1",
                                vehicle_sil=vehicle_sil_control.__version__, run="r-1")

        def ListPeers(self, request, context):
            return pb.ListPeersReply(peers=[peer_info])

        def GetValues(self, request, context):
            return pb.GetValuesReply(has_values=True, incarnation="inc-1", snapshot=snap_pb)

        def GetSnapshot(self, request, context):
            return pb.GetSnapshotReply(
                time=pb.TimeState(
                    available=True,
                    now_ns=ms(100).ns,
                    paused=True,
                    running=True,
                    time_step_ns=ms(10).ns,
                ),
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="inc-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=snap_pb,
                        connection_id=1,
                    )
                ],
                consistent=True,
                settled=True,
            )

        def Watch(self, request, context):
            if watch_deadlines is not None:
                watch_deadlines.append(context.time_remaining())
            if watch_hang:
                stop_watch.wait(timeout=5.0)
                return
            if watch_delay > 0:
                stop_watch.wait(timeout=watch_delay)
            yield pb.Update(peer=peer_info)
            yield pb.Update(values=pb.PeerValues(peer="Engine", incarnation="inc-1", snapshot=snap_pb))
            yield pb.Update(initial_done=True)

    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    rpc.add_ControlServiceServicer_to_server(Service(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    test.addCleanup(server.stop, None)
    test.addCleanup(stop_watch.set)
    return f"127.0.0.1:{port}"


class ClientSdkUnitTest(unittest.TestCase):
    """In-process gRPC tests for builtin filtering, Values.text(), and watch(timeout=...)."""

    def test_values_and_snapshot_builtin_filter_and_enum_text(self):
        address = mock_values_server(self)
        with Control(address) as c:
            all_vals = c.values("Engine")
            self.assertIsNotNone(all_vals)
            self.assertEqual(
                set(all_vals.values),
                {"ecu.connected", "peer.speed", "j1939.CAN1.node0.address_state", "engine.speed", "engine.mode"},
            )
            self.assertEqual(all_vals.text("engine.mode"), "drive")
            self.assertEqual(all_vals.text("j1939.CAN1.node0.address_state"), "claimed")
            self.assertIsNone(all_vals.text("engine.speed"))

            app_vals = c.values("Engine", builtin=False)
            self.assertIsNotNone(app_vals)
            self.assertEqual(set(app_vals.values), {"engine.speed", "engine.mode"})
            self.assertEqual(app_vals.text("engine.mode"), "drive")
            # Filtered-out builtin enum returns None instead of leaking from _enums.
            self.assertIsNone(app_vals.text("j1939.CAN1.node0.address_state"))

            snap_all = c.snapshot(["Engine"])
            self.assertEqual(set(snap_all.values["Engine"].values), set(all_vals.values))
            self.assertEqual(snap_all.values["Engine"].text("engine.mode"), "drive")
            self.assertEqual(snap_all.values["Engine"].text("j1939.CAN1.node0.address_state"), "claimed")

            snap_app = c.snapshot(["Engine"], builtin=False)
            self.assertEqual(set(snap_app.values["Engine"].values), {"engine.speed", "engine.mode"})
            self.assertEqual(snap_app.values["Engine"].text("engine.mode"), "drive")
            self.assertIsNone(snap_app.values["Engine"].text("j1939.CAN1.node0.address_state"))

    def test_watch_populates_enum_text_and_respects_timeout(self):
        import grpc

        address = mock_values_server(self)
        with Control(address) as c:
            updates = list(c.watch(timeout=5.0))
        val_updates = [u for u in updates if isinstance(u, Values)]
        self.assertEqual(len(val_updates), 1)
        self.assertEqual(val_updates[0].text("engine.mode"), "drive")
        self.assertEqual(val_updates[0].text("j1939.CAN1.node0.address_state"), "claimed")

        hanging = mock_values_server(self, watch_hang=True)
        with Control(hanging) as c:
            with self.assertRaises(ControlError) as ctx:
                list(c.watch(timeout=0.1))
        self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

    def test_watch_timeout_bounds_initial_release_check_ping(self):
        import grpc

        pings = []
        watch_deadlines = []
        address = mock_values_server(self, ping_hang=True, ping_calls=pings, watch_deadlines=watch_deadlines)
        with Control(address, timeout=10.0) as c:
            t0 = time.monotonic()
            with self.assertRaises(ControlError) as ctx:
                list(c.watch(timeout=0.1))
            elapsed = time.monotonic() - t0
            self.assertFalse(c._checked)
        self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
        self.assertLess(elapsed, scaled(2.0))
        self.assertEqual(watch_deadlines, [])

    def test_watch_timeout_carries_remaining_budget_after_slow_ping(self):
        import grpc

        pings = []
        watch_deadlines = []
        ping_delay = 0.15
        total = ping_delay + scaled(0.45)
        address = mock_values_server(
            self, ping_delay=ping_delay, watch_hang=True, ping_calls=pings, watch_deadlines=watch_deadlines
        )
        with Control(address, timeout=10.0) as c:
            t0 = time.monotonic()
            with self.assertRaises(ControlError) as ctx:
                list(c.watch(timeout=total))
            elapsed = time.monotonic() - t0
            self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertLess(elapsed, total + scaled(2.0))
            self.assertEqual(len(pings), 1)
            self.assertEqual(len(watch_deadlines), 1)
            # Watch received only the remaining budget after the slow Ping, not a fresh `total`.
            self.assertLess(watch_deadlines[0], total - 0.10)
            # The successful release check is cached and not retried by later calls.
            self.assertIsNotNone(c.values("Engine"))
            self.assertEqual(len(pings), 1)

    def test_watch_timeout_does_not_block_on_concurrent_slow_ping(self):
        import grpc

        pings = []
        watch_deadlines = []
        ping_started = threading.Event()
        address = mock_values_server(
            self,
            ping_hang=True,
            ping_calls=pings,
            ping_started=ping_started,
            watch_deadlines=watch_deadlines,
        )
        c = Control(address, timeout=10.0)
        self.addCleanup(c.close)
        thread_a_errors = []

        def run_ping():
            try:
                c.ping()
            except Exception as e:
                thread_a_errors.append(e)

        thread_a = threading.Thread(target=run_ping, daemon=True)
        thread_a.start()
        try:
            self.assertTrue(ping_started.wait(scaled(2.0)), "concurrent Ping did not start in time")
            t0 = time.monotonic()
            with self.assertRaises(ControlError) as ctx:
                list(c.watch(timeout=0.1))
            elapsed = time.monotonic() - t0
            self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertLess(elapsed, scaled(2.0))
            self.assertEqual(len(pings), 1)
            self.assertEqual(watch_deadlines, [])
        finally:
            c.close()
            thread_a.join(scaled(2.0))
        self.assertFalse(thread_a.is_alive())
        self.assertTrue(thread_a_errors)

    def test_watch_timeout_inf_and_post_check_positive_timeout(self):
        import grpc

        pings = []
        watch_deadlines = []
        address = mock_values_server(self, ping_calls=pings, watch_deadlines=watch_deadlines)
        with Control(address, timeout=10.0) as c:
            # +inf behaves like timeout=None (unbounded Watch) both before and after _checked.
            updates = list(c.watch(timeout=float("inf")))
            self.assertIn(("initial_done",), updates)
            self.assertEqual(len(pings), 1)
            self.assertGreater(watch_deadlines[-1], 1e9)

            updates2 = list(c.watch(timeout=float("inf")))
            self.assertIn(("initial_done",), updates2)
            self.assertEqual(len(pings), 1)
            self.assertGreater(watch_deadlines[-1], 1e9)

        hang_pings = []
        hang_deadlines = []
        hanging = mock_values_server(self, watch_hang=True, ping_calls=hang_pings, watch_deadlines=hang_deadlines)
        with Control(hanging, timeout=10.0) as c:
            # Complete release check first, then verify positive watch(timeout=...) still bounds Watch.
            self.assertIsNotNone(c.values("Engine"))
            self.assertEqual(len(hang_pings), 1)
            t0 = time.monotonic()
            with self.assertRaises(ControlError) as ctx:
                list(c.watch(timeout=0.1))
            elapsed = time.monotonic() - t0
            self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertLess(elapsed, scaled(2.0))
            self.assertEqual(len(hang_pings), 1)
            self.assertEqual(len(hang_deadlines), 1)
            self.assertLess(hang_deadlines[0], 0.25)

    def test_watch_timeout_non_positive_and_nan(self):
        import grpc

        pings = []
        address = mock_values_server(self, ping_calls=pings)
        with Control(address, timeout=10.0) as c:
            for bad in (0, 0.0, -1.0, float("-inf")):
                with self.assertRaises(ControlError) as ctx:
                    list(c.watch(timeout=bad))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertEqual(pings, [])
            with self.assertRaises(ValueError):
                list(c.watch(timeout=float("nan")))
            self.assertEqual(pings, [])
            # After release check succeeds, non-positive timeouts still raise DEADLINE_EXCEEDED immediately.
            updates = list(c.watch(timeout=None))
            self.assertEqual(len(pings), 1)
            self.assertIn(("initial_done",), updates)
            for bad in (0.0, -1.0):
                with self.assertRaises(ControlError) as ctx:
                    list(c.watch(timeout=bad))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

    def test_bare_int_rejected_and_operation_helpers(self):
        address = mock_values_server(self)
        with Control(address) as c:
            for call in (
                lambda: c.sim.step(100),  # type: ignore[arg-type]
                lambda: c.sim.step(10.5),  # type: ignore[arg-type]
                lambda: c.sim.step(True),  # type: ignore[arg-type]
                lambda: c.sim.run_until(500),  # type: ignore[arg-type]
                lambda: c.low.pause(at=100),  # type: ignore[arg-type]
                lambda: c.low.submit_write({"Engine": {"engine.throttle": 1.0}}, at=100),  # type: ignore[arg-type]
                lambda: c.write(updates={"Engine": {"engine.throttle": 1.0}}, step=100),  # type: ignore[arg-type]
                lambda: c.write(updates={"Engine": {"engine.throttle": 1.0}}, until=100),  # type: ignore[arg-type]
                lambda: c.step_until(lambda snap: True, peers=["Engine"], step=10, max_duration=ms(100)),  # type: ignore[arg-type]
                lambda: c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=100),  # type: ignore[arg-type]
            ):
                with self.assertRaises(TypeError) as ctx:
                    call()
                self.assertIn("ms(500)", str(ctx.exception))

            # Removed legacy APIs & signatures are absent / rejected with TypeError (never translated).
            for removed_attr in ("write_and_apply", "wait", "operation"):
                self.assertFalse(hasattr(c, removed_attr), f"Control.{removed_attr} must be removed")
            for removed_sim_attr in ("step_and_wait", "run_until_and_wait", "wait_paused"):
                self.assertFalse(hasattr(c.sim, removed_sim_attr), f"sim.{removed_sim_attr} must be removed")
            for bad_legacy_call in (
                lambda: c.write({"Engine": {"engine.throttle": 1.0}}),  # type: ignore[misc]
                lambda: c.write(writes={"Engine": {"engine.throttle": 1.0}}),  # type: ignore[call-arg]
                lambda: c.write(updates={"Engine": {"engine.throttle": 1.0}}, at=ms(10)),  # type: ignore[call-arg]
                lambda: c.write(updates={"Engine": {"engine.throttle": 1.0}}, late="reject"),  # type: ignore[call-arg]
                lambda: c.sim.pause(ms(100)),  # type: ignore[misc]
                lambda: c.sim.pause(at=ms(100)),  # type: ignore[call-arg]
            ):
                with self.assertRaises(TypeError):
                    bad_legacy_call()

            with self.assertRaises(ValueError):
                c.step_until(lambda snap: True, peers=["Engine"], step=ms(0), max_duration=ms(10))
            with self.assertRaises(ValueError):
                c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(-1))
            with self.assertRaises(TypeError):
                c.step_until("not-callable", peers=["Engine"], step=ms(10), max_duration=ms(10))  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                c.step_until(lambda snap: True, step=ms(10), max_duration=ms(10), peers="Engine")

            # step_until with immediate match does 0 steps.
            immediate = c.step_until(lambda snap: snap.consistent, peers=["Engine"], step=ms(10), max_duration=ms(0), collect=True)
            self.assertTrue(immediate.matched)
            self.assertEqual(immediate.steps, 0)
            self.assertEqual(immediate.time, ms(100))
            self.assertEqual(len(immediate.samples), 1)

        # Operation.target KeyError, Operation.ok (never True for empty targets), failed_targets, raise_for_status, WriteError.
        op_empty = Operation(seq=0, done=True, targets=[])
        self.assertFalse(op_empty.ok)
        with self.assertRaises(WriteError) as empty_ctx:
            op_empty.raise_for_status()
        self.assertEqual((empty_ctx.exception.stage, empty_ctx.exception.outcome, empty_ctx.exception.reason), ("done", "unknown", "empty-targets"))
        with self.assertRaises(WriteError) as empty_q_ctx:
            op_empty.raise_for_status(allow_queued=True)
        self.assertEqual((empty_q_ctx.exception.stage, empty_q_ctx.exception.outcome), ("queued", "unknown"))

        op_not_done = Operation(seq=9, done=False, targets=[Target("Engine", "applied", applied_at=ms(10), applied_writes=1)])
        self.assertFalse(op_not_done.ok)
        with self.assertRaises(WriteError) as nd_ctx:
            op_not_done.raise_for_status()
        self.assertEqual((nd_ctx.exception.stage, nd_ctx.exception.outcome, nd_ctx.exception.reason), ("done", "unknown", "not-done"))

        op_ok = Operation(seq=1, done=True, targets=[Target("Engine", "applied", applied_at=ms(10))])
        self.assertTrue(op_ok.ok)
        self.assertEqual(op_ok.failed_targets(), [])
        self.assertIs(op_ok.raise_for_status(), op_ok)
        with self.assertRaises(KeyError) as key_ctx:
            op_ok.target("Missing")
        self.assertEqual(key_ctx.exception.args, ("Missing",))

        op_queued = Operation(seq=2, done=False, targets=[Target("Engine", "queued")])
        self.assertFalse(op_queued.ok)
        self.assertEqual(op_queued.failed_targets(allow_queued=True), [])
        self.assertIs(op_queued.raise_for_status(allow_queued=True), op_queued)
        with self.assertRaises(WriteError) as q_ctx:
            op_queued.raise_for_status()
        self.assertEqual(q_ctx.exception.reason, "queued")
        self.assertIn("c.sim.step(", str(q_ctx.exception))
        self.assertNotIn("step_and_wait", str(q_ctx.exception))

        op_late = Operation(seq=3, done=True, targets=[Target("Engine", "late", late=True, reason="past")])
        self.assertFalse(op_late.ok)
        with self.assertRaises(WriteError) as l_ctx:
            op_late.raise_for_status(allow_queued=True)
        self.assertIs(l_ctx.exception.operation, op_late)
        self.assertEqual(l_ctx.exception.failed, op_late.targets)
        self.assertIn("now + ms(", str(l_ctx.exception))

    def test_can_proto_request_builders_and_validation(self):
        from vehicle_sil_control import client
        from vehicle_sil_control._stubs import pb

        req, lim = client._build_can_query_request(
            pb,
            network="CAN_A",
            can_id=0x123,
            extended=False,
            from_ms=10.0,
            to_ms=20.0,
            direction="backward",
            before_seq=50,
            limit=0,
            scan_limit_chunks=8,
        )
        self.assertEqual(lim, 0)
        self.assertEqual(req.limit, 1)  # wire limit=1 so proto 0 doesn't mean default 500
        self.assertEqual(req.direction, pb.CAN_SCAN_DIRECTION_BACKWARD)
        self.assertEqual(list(req.filter.networks), ["CAN_A"])
        self.assertEqual(list(req.filter.can_ids), [0x123])
        self.assertEqual(req.filter.from_ns, 10_000_000)
        self.assertEqual(req.filter.to_ns, 20_000_000)
        self.assertEqual(req.before_seq, 50)
        self.assertEqual(req.scan_limit_chunks, 8)

        breq, f_ns, t_ns = client._build_can_buckets_request(
            pb, pgn=0xF004, sa=0x00, from_ns=1_000, to_ns=9_000, bucket_count=10, exact=True
        )
        self.assertEqual((f_ns, t_ns), (1_000, 9_000))
        self.assertEqual((breq.from_ns, breq.to_ns, breq.bucket_count, breq.exact), (1_000, 9_000, 10, True))
        self.assertEqual(list(breq.filter.pgns), [0xF004])

        lreq = client._build_can_latest_request(pb, max_keys=256)
        self.assertEqual(lreq.max_keys, 256)

        for bad in (
            lambda: client._build_can_query_request(pb, direction="sideways"),
            lambda: client._build_can_query_request(pb, limit=-1),
            lambda: client._build_can_query_request(pb, limit=2001),
            lambda: client._build_can_query_request(pb, from_ns=10, to_ns=5),
            lambda: client._build_can_query_request(pb, from_ns=10, from_ms=1.0),
            lambda: client._build_can_buckets_request(pb, bucket_count=0),
            lambda: client._build_can_buckets_request(pb, bucket_count=501),
            lambda: client._build_can_latest_request(pb, max_keys=0),
            lambda: client._build_can_latest_request(pb, max_keys=65537),
            lambda: client._build_can_latest_request(pb, max_keys=True),
            lambda: client._build_can_query_request(pb, can_id_prefix="\x00"),
            lambda: client._build_can_query_request(pb, can_id_prefix="18F\x00XYZ"),
            lambda: client._build_can_buckets_request(pb, can_id_prefix="\x00"),
            lambda: client._build_can_buckets_request(pb, can_id_prefix="18F\x00XYZ"),
            lambda: client._build_can_j1939_messages_request(pb, pgn_prefix="\x00"),
            lambda: client._build_can_j1939_messages_request(pb, pgn_prefix="F00\x00XYZ"),
        ):
            with self.assertRaises(ValueError):
                bad()

        q_pfx, _ = client._build_can_query_request(pb, can_id_prefix=" 18F ")
        self.assertEqual(q_pfx.filter.can_id_prefix, "18F")
        j_pfx, _ = client._build_can_j1939_messages_request(pb, pgn_prefix=" F00 ")
        self.assertEqual(j_pfx.filter.pgn_prefix, "F00")
        j_empty, _ = client._build_can_j1939_messages_request(pb, pgn_prefix="   ")
        self.assertEqual(j_empty.filter.pgn_prefix, "")
        j_enums, j_lim = client._build_can_j1939_messages_request(
            pb,
            transport="BAM",
            transports=["rts_cts", "bam"],
            status="Complete",
            statuses=["timed_out", "complete"],
            limit=0,
            scan_limit_chunks=256,
        )
        self.assertEqual(j_lim, 0)
        self.assertEqual(j_enums.limit, 1)
        self.assertEqual(
            list(j_enums.filter.transports),
            [pb.CAN_J1939_TRANSPORT_BAM, pb.CAN_J1939_TRANSPORT_RTS_CTS],
        )
        self.assertEqual(
            list(j_enums.filter.statuses),
            [pb.CAN_J1939_MESSAGE_STATUS_COMPLETE, pb.CAN_J1939_MESSAGE_STATUS_TIMED_OUT],
        )
        for bad_j in (
            lambda: client._build_can_j1939_messages_request(pb, transport="invalid"),
            lambda: client._build_can_j1939_messages_request(pb, status="invalid"),
            lambda: client._build_can_j1939_messages_request(pb, limit=2001),
            lambda: client._build_can_j1939_messages_request(pb, scan_limit_chunks=257),
        ):
            with self.assertRaises(ValueError):
                bad_j()

    def test_snapshot_docstring_reflects_peer_disconnected_omission(self):
        from vehicle_sil_control import client

        doc = client.Snapshot.__doc__ or ""
        self.assertNotIn("stay in the snapshot", doc)
        self.assertIn("omitted", doc.lower())

    def test_write_late_and_wait_until_strict_validation(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc

        write_requests = []
        wait_requests = []
        time_requests = []

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run="r-val",
                    features=["bound-write-v1"],
                )

            def GetTime(self, request, context):
                time_requests.append(request)
                return pb.TimeState(available=True, now_ns=ms(100).ns, paused=True, running=True, time_step_ns=ms(10).ns)

            def ListPeers(self, request, context):
                return pb.ListPeersReply(
                    peers=[
                        pb.PeerInfo(
                            participant="Engine",
                            incarnation="engine-inc1",
                            connected=True,
                            has_agent=True,
                            simulation_state="Running",
                            virtual_time=True,
                            step_ns=10_000_000,
                            sample_period_ns=10_000_000,
                            connection_id=1,
                            first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                            schema=[
                                pb.VariableInfo(name="engine.throttle", type=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT),
                            ],
                        )
                    ]
                )

            def Write(self, request, context):
                write_requests.append(request)
                return pb.WriteReply(seq=len(write_requests))

            def WriteBound(self, request, context):
                write_requests.append(request)
                return pb.WriteReply(seq=len(write_requests))

            def WaitOperation(self, request, context):
                wait_requests.append(request)
                req_pb = write_requests[request.seq - 1]
                if request.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=request.seq,
                        request=req_pb,
                        done=False,
                        targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                    )
                return pb.Operation(
                    seq=request.seq,
                    request=req_pb,
                    done=True,
                    targets=[
                        pb.TargetResult(
                            peer="Engine",
                            status=pb.TARGET_STATUS_APPLIED,
                            applied_at_ns=ms(110).ns,
                            applied_writes=len(req_pb.writes),
                        )
                    ],
                )

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)

        with Control(f"127.0.0.1:{port}") as c:
            c.low.submit_write({"Engine": {"engine.throttle": 1.0}}, late="reject")
            c.low.submit_write({"Engine": {"engine.throttle": 2.0}}, late="apply_next")
            self.assertEqual(
                [r.late for r in write_requests],
                [pb.LATE_POLICY_REJECT, pb.LATE_POLICY_APPLY_NEXT],
            )

            with self.assertRaises(ValueError) as apply_ctx:
                c.low.submit_write({"Engine": {"engine.throttle": 3.0}}, late="apply")
            self.assertIn("apply_next", str(apply_ctx.exception))
            self.assertEqual(time_requests, [])

            for bad_late in ("", "REJECT", "drop", None, 123):
                with self.assertRaises(ValueError):
                    c.low.submit_write({"Engine": {"engine.throttle": 3.0}}, late=bad_late)  # type: ignore[arg-type]
            self.assertEqual(len(write_requests), 2)

            c.low.wait(1, until="done")
            c.low.wait(1, until="queued")
            self.assertEqual(
                [r.until for r in wait_requests],
                [pb.WAIT_FOR_DONE, pb.WAIT_FOR_QUEUED],
            )

            for bad_until in ("applied", "", "DONE", "none", None, 42):
                with self.assertRaises(ValueError):
                    c.low.wait(1, until=bad_until)  # type: ignore[arg-type]
            self.assertEqual(len(wait_requests), 2)

    def test_write_and_apply_pre_validates_step_bounds_and_b7(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc
        from vehicle_sil_control.protocol import STEP_MS_MAX

        state_box = {
            "available": True,
            "now_ns": ms(100).ns,
            "paused": True,
            "pause_target_ns": None,
            "running": True,
            "ended": False,
            "holding": False,
            "time_step_ns": ms(10).ns,
            "time_epoch": 1,
        }
        calls = []
        sent_requests = {}

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run="r-wa",
                    features=["bound-write-v1"],
                )

            def ListPeers(self, request, context):
                calls.append(("ListPeers", None))
                return pb.ListPeersReply(
                    peers=[
                        pb.PeerInfo(
                            participant="Engine",
                            incarnation="e1",
                            connected=True,
                            has_agent=True,
                            virtual_time=True,
                            step_ns=ms(10).ns,
                            sample_period_ns=ms(10).ns,
                            connection_id=1,
                            first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                            schema=[
                                pb.VariableInfo(
                                    name="engine.throttle",
                                    type=pb.VALUE_TYPE_REAL,
                                    causality=pb.CAUSALITY_INPUT,
                                )
                            ],
                        )
                    ]
                )

            def _time_reply(self):
                kwargs = {
                    "available": state_box["available"],
                    "now_ns": state_box["now_ns"],
                    "paused": state_box["paused"],
                    "running": state_box["running"],
                    "ended": state_box["ended"],
                    "holding": state_box["holding"],
                    "time_step_ns": state_box["time_step_ns"],
                    "time_epoch": state_box["time_epoch"],
                }
                if state_box["pause_target_ns"] is not None:
                    kwargs["pause_target_ns"] = state_box["pause_target_ns"]
                return pb.TimeState(**kwargs)

            def GetTime(self, request, context):
                calls.append(("GetTime", None))
                return self._time_reply()

            def Write(self, request, context):
                seq = len(sent_requests) + 1
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                sent_requests[seq] = copied
                calls.append(("Write", (request.at_ns if request.HasField("at_ns") else None, request.late)))
                return pb.WriteReply(seq=seq)

            def WriteBound(self, request, context):
                seq = len(sent_requests) + 1
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                sent_requests[seq] = copied
                calls.append(("WriteBound", (request.at_ns if request.HasField("at_ns") else None, request.late)))
                return pb.WriteReply(seq=seq)

            def RunUntil(self, request, context):
                calls.append(("RunUntil", request.at_ns))
                at_ms_val = (request.at_ns + 999_999) // 1_000_000
                unit_ms = (state_box["time_step_ns"] or ms(1).ns) // 1_000_000
                rounded_ms = ((at_ms_val + unit_ms - 1) // unit_ms) * unit_ms
                state_box["now_ns"] = rounded_ms * 1_000_000
                state_box["holding"] = False
                state_box["running"] = True
                state_box["paused"] = True
                state_box["pause_target_ns"] = None
                state_box["time_epoch"] += 1
                return self._time_reply()

            def Step(self, request, context):
                calls.append(("Step", request.duration_ns))
                from_ns = 0 if state_box["holding"] else state_box["now_ns"]
                unit = state_box["time_step_ns"] or ms(1).ns
                dur_ms = (request.duration_ns + 999_999) // 1_000_000
                rounded = ((dur_ms * 1_000_000 + unit - 1) // unit) * unit
                state_box["now_ns"] = from_ns + rounded
                state_box["holding"] = False
                state_box["running"] = True
                state_box["paused"] = True
                state_box["pause_target_ns"] = None
                state_box["time_epoch"] += 1
                return self._time_reply()

            def WaitPaused(self, request, context):
                calls.append(("WaitPaused", None))
                return self._time_reply()

            def WaitOperation(self, request, context):
                calls.append(("WaitOperation", request.until))
                req_pb = sent_requests[request.seq]
                if request.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=request.seq,
                        request=req_pb,
                        done=False,
                        targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                    )
                applied_ns = 0 if (not req_pb.HasField("at_ns") and state_box["now_ns"] == 0) else state_box["now_ns"]
                return pb.Operation(
                    seq=request.seq,
                    request=req_pb,
                    done=True,
                    targets=[
                        pb.TargetResult(
                            peer="Engine",
                            status=pb.TARGET_STATUS_APPLIED,
                            applied_at_ns=applied_ns,
                            applied_writes=len(req_pb.writes),
                        )
                    ],
                )

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)

        with Control(f"127.0.0.1:{port}") as c:
            # step > STEP_MS_MAX raises ValueError BEFORE GetTime or Write.
            for huge_step in (ms(STEP_MS_MAX) + ns(1), ms(STEP_MS_MAX + 1)):
                calls.clear()
                with self.assertRaises(ValueError):
                    c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=huge_step)
                self.assertEqual(calls, [])

            # Invalid step+until / until bounds fail before any RPC.
            with self.assertRaises(ValueError):
                c.write(updates={"Engine": {"engine.throttle": 1.0}}, step=ms(10), until=ms(200))
            for bad_until in (ms(-1), ms(STEP_MS_MAX) + ns(1), ms(STEP_MS_MAX + 1)):
                with self.assertRaises(ValueError):
                    c.write(updates={"Engine": {"engine.throttle": 1.0}}, until=bad_until)
            for bad_until_type in (100, True, "100"):
                with self.assertRaises(TypeError):
                    c.write(updates={"Engine": {"engine.throttle": 1.0}}, until=bad_until_type)  # type: ignore[arg-type]
            self.assertEqual(calls, [])

            # Controller time_step rounding: step=ms(1) rounds up to 10 ms -> Engine (10 ms period) applies at 10 ms.
            state_box["now_ns"] = 0
            state_box["time_step_ns"] = ms(10).ns
            calls.clear()
            op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(1))
            self.assertTrue(op.ok)
            self.assertEqual(state_box["now_ns"], ms(10).ns)
            self.assertIn(("WriteBound", (1, pb.LATE_POLICY_REJECT)), calls)

            # Second steady-state write makes 0 ListPeers and exactly 6 RPCs.
            calls.clear()
            op2 = c.write(updates={"Engine": {"engine.throttle": 55.0}}, step=ms(10))
            self.assertTrue(op2.ok)
            self.assertEqual([n for n, _ in calls], ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"])
            self.assertEqual(calls[1], ("WriteBound", (ms(10).ns + 1, pb.LATE_POLICY_REJECT)))

            # Missing controller time_step fails preflight with no-time-step (0 Write).
            state_box["time_step_ns"] = 0
            calls.clear()
            with self.assertRaises(WriteError) as no_grid_ctx:
                c.write(updates={"Engine": {"engine.throttle": 65.0}}, step=ms(1))
            self.assertEqual((no_grid_ctx.exception.stage, no_grid_ctx.exception.outcome, no_grid_ctx.exception.reason), ("preflight", "not-sent", "no-time-step"))
            self.assertEqual([n for n, _ in calls], ["GetTime"])
            state_box["time_step_ns"] = ms(10).ns

            # Owner Decision ①: omitted step/until calls GetTime; refused while paused (Write 0), allowed while running (3 RPCs).
            calls.clear()
            with self.assertRaises(WriteError) as paused_omit:
                c.write(updates={"Engine": {"engine.throttle": 25.0}})
            self.assertEqual((paused_omit.exception.stage, paused_omit.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual([n for n, _ in calls], ["GetTime"])

            state_box["paused"] = False
            calls.clear()
            op_run = c.write(updates={"Engine": {"engine.throttle": 25.0}})
            self.assertTrue(op_run.ok)
            self.assertEqual([n for n, _ in calls], ["GetTime", "WriteBound", "WaitOperation"])
            self.assertEqual(calls[1], ("WriteBound", (None, pb.LATE_POLICY_APPLY_NEXT)))
            state_box["paused"] = True

            # Unavailable time control / ended simulation fail preflight before Write.
            state_box["available"] = False
            calls.clear()
            with self.assertRaises(WriteError) as unavail_ctx:
                c.write(updates={"Engine": {"engine.throttle": 30.0}}, step=ms(10))
            self.assertEqual((unavail_ctx.exception.stage, unavail_ctx.exception.outcome, unavail_ctx.exception.reason), ("preflight", "not-sent", "not-available"))
            self.assertEqual([n for n, _ in calls], ["GetTime"])

            state_box["available"] = True
            state_box["ended"] = True
            calls.clear()
            with self.assertRaises(WriteError) as ended_ctx:
                c.write(updates={"Engine": {"engine.throttle": 30.0}}, until=ms(500))
            self.assertEqual((ended_ctx.exception.stage, ended_ctx.exception.outcome, ended_ctx.exception.reason), ("preflight", "not-sent", "not-running"))
            self.assertEqual([n for n, _ in calls], ["GetTime"])
            state_box["ended"] = False

            # Owner Decision ③: initial hold until=ms(0) omits at + apply_next, applies at 0 ms;
            # post-start paused at 0 ms rejects until=ms(0) before Write.
            state_box["now_ns"] = 0
            state_box["running"] = False
            state_box["paused"] = True
            state_box["holding"] = True
            state_box["time_step_ns"] = ms(10).ns
            calls.clear()
            op0 = c.write(updates={"Engine": {"engine.throttle": 12.0}}, until=ms(0))
            self.assertTrue(op0.ok)
            self.assertEqual([n for n, _ in calls], ["GetTime", "WriteBound", "WaitOperation", "RunUntil", "WaitPaused", "WaitOperation"])
            self.assertEqual(calls[1], ("WriteBound", (None, pb.LATE_POLICY_APPLY_NEXT)))
            self.assertTrue(state_box["running"] and not state_box["holding"])

            calls.clear()
            with self.assertRaises(WriteError) as post0_ctx:
                c.write(updates={"Engine": {"engine.throttle": 13.0}}, until=ms(0))
            self.assertEqual((post0_ctx.exception.stage, post0_ctx.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual([n for n, _ in calls], ["GetTime"])

            # until <= now fails preflight at paused t=100; until=ms(101) rounds to 110 and succeeds.
            state_box["now_ns"] = ms(100).ns
            for stale_until in (ms(50), ms(100)):
                calls.clear()
                with self.assertRaises(WriteError) as stale_ctx:
                    c.write(updates={"Engine": {"engine.throttle": 14.0}}, until=stale_until)
                self.assertEqual((stale_ctx.exception.stage, stale_ctx.exception.outcome), ("preflight", "not-sent"))
                self.assertEqual([n for n, _ in calls], ["GetTime"])

            calls.clear()
            op_u = c.write(updates={"Engine": {"engine.throttle": 16.0}}, until=ms(101))
            self.assertTrue(op_u.ok)
            self.assertEqual(state_box["now_ns"], ms(110).ns)
            self.assertEqual(calls[1], ("WriteBound", (ms(100).ns + 1, pb.LATE_POLICY_REJECT)))

    def test_snapshot_and_step_until_server_settle_contract(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc

        schema = [
            pb.VariableInfo(name="val", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, builtin=False),
        ]

        class FakeWorld:
            def __init__(self):
                self.now_ns = ms(0).ns
                self.time_epoch = 0
                self.peers = {
                    "Engine": {"connected": True, "has_agent": True, "connection_id": 1, "virtual_time": True, "incarnation": "e1", "step_ns": ms(10).ns, "sample_period_ns": ms(10).ns, "sample_time_ns": 0, "val": 1},
                    "Dash": {"connected": True, "has_agent": True, "connection_id": 2, "virtual_time": True, "incarnation": "d1", "step_ns": ms(5).ns, "sample_period_ns": ms(10).ns, "sample_time_ns": 0, "val": 2},
                    "RealTime": {"connected": True, "has_agent": True, "connection_id": 3, "virtual_time": False, "incarnation": "r1", "step_ns": 0, "sample_period_ns": 0, "sample_time_ns": 0, "val": 3},
                    "Offline": {"connected": False, "has_agent": True, "connection_id": 4, "virtual_time": True, "incarnation": "o1", "step_ns": ms(10).ns, "sample_period_ns": ms(10).ns, "sample_time_ns": None, "val": 0},
                    "NoAgent": {"connected": True, "has_agent": False, "connection_id": 0, "virtual_time": False, "incarnation": "", "step_ns": 0, "sample_period_ns": 0, "sample_time_ns": None, "val": 0},
                }
                self.snapshot_requests = []
                self.list_peers_calls = 0

        world = FakeWorld()

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run="r-su",
                )

            def ListPeers(self, request, context):
                world.list_peers_calls += 1
                infos = [
                    pb.PeerInfo(
                        participant=name,
                        incarnation=p["incarnation"],
                        connected=p["connected"],
                        schema=schema if p["has_agent"] else [],
                        has_agent=p["has_agent"],
                        simulation_state="Running" if p["connected"] else "Stopped",
                        virtual_time=p["virtual_time"],
                        step_ns=p["step_ns"],
                        sample_period_ns=p["sample_period_ns"],
                        connection_id=p["connection_id"],
                        first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO if p["has_agent"] else pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
                    )
                    for name, p in world.peers.items()
                ]
                return pb.ListPeersReply(peers=infos)

            def GetTime(self, request, context):
                return pb.TimeState(
                    available=True,
                    now_ns=world.now_ns,
                    paused=True,
                    running=True,
                    time_step_ns=ms(5).ns,
                    time_epoch=world.time_epoch,
                )

            def Step(self, request, context):
                step_ms = (request.duration_ns + 1_000_000 - 1) // 1_000_000
                world.now_ns += step_ms * 1_000_000
                world.time_epoch += 1
                # Simulate reconnect of Offline at 20 ms
                if world.now_ns == ms(20).ns:
                    world.peers["Offline"]["connected"] = True
                    world.peers["Offline"]["sample_time_ns"] = ms(20).ns
                for p in world.peers.values():
                    if p["connected"] and p["has_agent"] and p["virtual_time"] and p["step_ns"] > 0:
                        if world.now_ns % ms(10).ns == 0:
                            p["sample_time_ns"] = world.now_ns
                return pb.TimeState(
                    available=True,
                    now_ns=world.now_ns,
                    paused=True,
                    running=True,
                    time_step_ns=ms(5).ns,
                    time_epoch=world.time_epoch,
                )

            def WaitPaused(self, request, context):
                return pb.TimeState(
                    available=True,
                    now_ns=world.now_ns,
                    paused=True,
                    running=True,
                    time_step_ns=ms(5).ns,
                    time_epoch=world.time_epoch,
                )

            def GetSnapshot(self, request, context):
                world.snapshot_requests.append((list(request.peers), request.settle_timeout_ms))
                names = list(request.peers) if request.peers else [n for n, p in world.peers.items() if p["has_agent"]]
                values = []
                settled = request.settle_timeout_ms > 0
                for name in names:
                    p = world.peers.get(name)
                    if p is None or not p["has_agent"]:
                        values.append(pb.PeerValues(peer=name, connected=False, virtual_time=False, settled=settled))
                        continue
                    pv = pb.PeerValues(
                        peer=name,
                        incarnation=p["incarnation"],
                        connected=p["connected"],
                        virtual_time=p["virtual_time"],
                        settled=settled,
                        connection_id=p["connection_id"],
                    )
                    if p["connected"] and p["sample_time_ns"] is not None:
                        pv.snapshot.CopyFrom(
                            pb.Snapshot(
                                time_ns=p["sample_time_ns"],
                                sequence=len(world.snapshot_requests),
                                values=[pb.Value(i=p["val"])],
                            )
                        )
                    values.append(pv)
                return pb.GetSnapshotReply(
                    time=pb.TimeState(
                        available=True,
                        now_ns=world.now_ns,
                        paused=True,
                        running=True,
                        time_step_ns=ms(5).ns,
                        time_epoch=world.time_epoch,
                    ),
                    values=values,
                    consistent=True,
                    settled=settled,
                )

        server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
        rpc.add_ControlServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        self.addCleanup(server.stop, None)

        with Control(f"127.0.0.1:{port}") as c:
            # Peer.step, Peer.sample_period, and None vs SimTime(0) semantics.
            peers = {p.participant: p for p in c.peers()}
            self.assertEqual(peers["Engine"].step, ms(10))
            self.assertEqual(peers["Engine"].sample_period, ms(10))
            self.assertEqual(peers["Dash"].step, ms(5))
            self.assertEqual(peers["Dash"].sample_period, ms(10))
            self.assertIsNone(peers["RealTime"].step)
            self.assertEqual(peers["RealTime"].sample_period, ms(0))
            self.assertIsNone(peers["NoAgent"].step)
            self.assertIsNone(peers["NoAgent"].sample_period)

            # Default snapshot() sends settle_timeout_ms == 0; settle=True sends > 0.
            snap0 = c.snapshot(["Engine", "RealTime", "Offline", "NoAgent", "Unknown"])
            self.assertEqual(world.snapshot_requests[-1][1], 0)
            self.assertFalse(snap0.settled)
            self.assertEqual(snap0.time.time_step, ms(5))
            self.assertIsInstance(snap0.peers["Engine"], PeerSnapshot)
            self.assertTrue(snap0.peers["Engine"].connected and snap0.peers["Engine"].virtual_time)
            self.assertTrue(snap0.peers["RealTime"].connected and not snap0.peers["RealTime"].virtual_time)
            self.assertFalse(snap0.peers["Offline"].connected)
            self.assertTrue(snap0.peers["Offline"].virtual_time)
            self.assertIsNone(snap0.peers["Offline"].values)
            self.assertFalse(snap0.peers["Unknown"].connected or snap0.peers["Unknown"].virtual_time)

            snap_s = c.snapshot(["Engine"], settle=True, timeout=2.5)
            self.assertGreater(world.snapshot_requests[-1][1], 0)
            self.assertLessEqual(world.snapshot_requests[-1][1], 2500)
            self.assertTrue(snap_s.settled)

            with self.assertRaises(TypeError):
                c.snapshot(settle=1)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                c.snapshot(settle=True, timeout=0)

            # step_until delegates settling strictly to server-side GetSnapshot(settle_timeout_ms>0, stable_stop=True)
            # with exactly 1 GetSnapshot per step (0 client-side retry loops, 0 extra ListPeers polls).
            world.snapshot_requests.clear()
            before_list_peers = world.list_peers_calls
            res = c.step_until(
                lambda s_obj: s_obj.values["Engine"].time == ms(20) and s_obj.values["Dash"].time == ms(20),
                step=ms(10),
                max_duration=ms(30),
                peers=["Engine", "Dash"],
            )
            self.assertTrue(res.matched)
            self.assertEqual(res.steps, 2)  # 10, 20 ms
            self.assertEqual(len(world.snapshot_requests), 3)  # 1 initial + 2 steps, 0 retries!
            self.assertTrue(all(t_ms > 0 for _, t_ms in world.snapshot_requests))
            # Only 1 schema fetch (for initial unseen Dash) — zero polling ListPeers!
            self.assertLessEqual(world.list_peers_calls - before_list_peers, 1)

    def test_step_until_grid_budget_and_finality_unit(self):
        from concurrent import futures
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc

        schema = [
            pb.VariableInfo(name="val", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, builtin=False),
        ]

        def _start_server(world):
            class Service(rpc.ControlServiceServicer):
                def Ping(self, request, context):
                    return pb.PingReply(
                        text=request.text,
                        server_version="vehicle-sil control v1",
                        vehicle_sil=vehicle_sil_control.__version__,
                        run="r-grid",
                    )

                def ListPeers(self, request, context):
                    return pb.ListPeersReply(
                        peers=[
                            pb.PeerInfo(
                                participant="Engine",
                                incarnation="e1",
                                connected=True,
                                schema=schema,
                                has_agent=True,
                                simulation_state="Running",
                                virtual_time=True,
                                step_ns=world.get("time_step_ns", ms(10).ns),
                                sample_period_ns=world.get("time_step_ns", ms(10).ns),
                                connection_id=1,
                                first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                            )
                        ]
                    )

                def GetTime(self, request, context):
                    return self._time_pb()

                def _time_pb(self):
                    t = pb.TimeState(
                        available=world["available"],
                        now_ns=world["now_ns"],
                        paused=world["paused"],
                        running=world["running"],
                        ended=world["ended"],
                        time_step_ns=world["time_step_ns"],
                        time_epoch=world["time_epoch"],
                    )
                    if world.get("pause_target_ns") is not None:
                        t.pause_target_ns = world["pause_target_ns"]
                    return t

                def Step(self, request, context):
                    world["step_requests"].append(request.duration_ns)
                    if world.get("jump_to_ns") is not None:
                        world["now_ns"] = world["jump_to_ns"]
                    else:
                        grid_ns = world["actual_grid_ns"]
                        step_ms = (request.duration_ns + 1_000_000 - 1) // 1_000_000
                        grid_ms = max(1, grid_ns // 1_000_000)
                        rounded_ms = ((step_ms + grid_ms - 1) // grid_ms) * grid_ms
                        world["now_ns"] = world["now_ns"] + rounded_ms * 1_000_000
                        world["pause_target_ns"] = None
                    world["time_epoch"] += 1
                    world["step_index"] += 1
                    return self._time_pb()

                def WaitPaused(self, request, context):
                    return self._time_pb()

                def GetSnapshot(self, request, context):
                    idx = world["snap_index"]
                    world["snap_index"] += 1
                    override = world.get("snap_overrides", {}).get(idx, {})
                    consistent = override.get("consistent", world["consistent"])
                    settled = override.get("settled", world["settled"])
                    paused = override.get("paused", world["paused"])
                    val = override.get("val", world["now_ns"] // 1_000_000)
                    now_ns = override.get("now_ns", world["now_ns"])
                    t = pb.TimeState(
                        available=override.get("available", world["available"]),
                        now_ns=now_ns,
                        paused=paused,
                        running=world["running"],
                        ended=override.get("ended", world["ended"]),
                        time_step_ns=override.get("time_step_ns", world["time_step_ns"]),
                        time_epoch=override.get("time_epoch", world["time_epoch"]),
                    )
                    if world.get("pause_target_ns") is not None:
                        t.pause_target_ns = world["pause_target_ns"]
                    return pb.GetSnapshotReply(
                        time=t,
                        values=[
                            pb.PeerValues(
                                peer="Engine",
                                incarnation="e1",
                                connected=True,
                                virtual_time=True,
                                settled=settled,
                                snapshot=pb.Snapshot(time_ns=now_ns, sequence=idx + 1, values=[pb.Value(i=val)]),
                                connection_id=1,
                            )
                        ],
                        consistent=consistent,
                        settled=settled,
                    )

            srv = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
            rpc.add_ControlServiceServicer_to_server(Service(), srv)
            port = srv.add_insecure_port("127.0.0.1:0")
            srv.start()
            self.addCleanup(srv.stop, None)
            return f"127.0.0.1:{port}"

        def _base_world(**overrides):
            w = {
                "available": True,
                "now_ns": 0,
                "paused": True,
                "running": True,
                "ended": False,
                "time_step_ns": ms(10).ns,
                "actual_grid_ns": ms(10).ns,
                "time_epoch": 0,
                "consistent": True,
                "settled": True,
                "pause_target_ns": None,
                "step_requests": [],
                "step_index": 0,
                "snap_index": 0,
                "snap_overrides": {},
            }
            w.update(overrides)
            return w

        # 1. Case A: 10 ms grid, step=10 ms, max_duration=15 ms -> only 1 Step(10 ms), ends at 10 ms, matched=False.
        w_a = _base_world()
        with Control(_start_server(w_a)) as c:
            res = c.step_until(lambda s_obj: s_obj.time.now >= ms(20), peers=["Engine"], step=ms(10), max_duration=ms(15), collect=True)
            self.assertFalse(res.matched)
            self.assertEqual(res.steps, 1)
            self.assertEqual(res.time, ms(10))
            self.assertEqual([s_obj.time.now for s_obj in res.samples], [ms(0), ms(10)])
            self.assertEqual(w_a["step_requests"], [ms(10).ns])
            self.assertEqual(c.sim.time().now, ms(10))

        # 2. Non-grid step clamped to largest whole grid multiple in budget: grid=10 ms, step=15 ms, max_duration=35 ms -> unrounded Step(15 ms)->20 ms, then Step(10 ms)->30 ms.
        w_clamp = _base_world()
        with Control(_start_server(w_clamp)) as c:
            res = c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(15), max_duration=ms(35), collect=True)
            self.assertFalse(res.matched)
            self.assertEqual(res.steps, 2)
            self.assertEqual(res.time, ms(30))
            self.assertEqual(w_clamp["step_requests"], [ms(15).ns, ms(10).ns])
            self.assertEqual([s_obj.time.now for s_obj in res.samples], [ms(0), ms(20), ms(30)])

        # 3. Sub-grid step and max_duration < grid:
        w_sub = _base_world()
        with Control(_start_server(w_sub)) as c:
            res = c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(5), max_duration=ms(15), collect=True)
            self.assertFalse(res.matched)
            self.assertEqual(res.steps, 1)
            self.assertEqual(res.time, ms(10))
            self.assertEqual(w_sub["step_requests"], [ms(5).ns])

        w_tiny = _base_world()
        with Control(_start_server(w_tiny)) as c:
            res = c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(10), max_duration=ms(5), collect=True)
            self.assertFalse(res.matched)
            self.assertEqual(res.steps, 0)
            self.assertEqual(res.time, ms(0))
            self.assertEqual(w_tiny["step_requests"], [])

        # 4. Exact-deadline match (elapsed == max_duration) and initial 0 ms match (steps == 0).
        w_exact = _base_world()
        with Control(_start_server(w_exact)) as c:
            res = c.step_until(lambda s_obj: s_obj.time.now >= ms(20), peers=["Engine"], step=ms(10), max_duration=ms(20), collect=True)
            self.assertTrue(res.matched)
            self.assertEqual(res.steps, 2)
            self.assertEqual(res.time, ms(20))
            self.assertEqual(w_exact["step_requests"], [ms(10).ns, ms(10).ns])

        w_zero = _base_world()
        with Control(_start_server(w_zero)) as c:
            res = c.step_until(lambda s_obj: s_obj.time.now == ms(0), peers=["Engine"], step=ms(10), max_duration=ms(15), collect=True)
            self.assertTrue(res.matched)
            self.assertEqual(res.steps, 0)
            self.assertEqual(res.time, ms(0))
            self.assertEqual(w_zero["step_requests"], [])

        # 5. Pending future pause_target > now is NOT a Step base (A5): fails closed with future-pause and 0 Step RPCs.
        w_pt = _base_world(pause_target_ns=ms(10).ns)
        with Control(_start_server(w_pt)) as c:
            with self.assertRaises(ControlError) as pt_ctx:
                c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(10), max_duration=ms(15), collect=True)
            self.assertEqual(pt_ctx.exception.reason, "future-pause")
            self.assertEqual(w_pt["step_requests"], [])

        # 6. Defensive post-step budget check:
        # (a) Concurrent actor jumping server during Step is caught by real-stop verification (stop-unverified).
        w_jump_step = _base_world(jump_to_ns=ms(20).ns)
        with Control(_start_server(w_jump_step)) as c:
            with self.assertRaises(ControlError) as jump_ctx:
                c.step_until(
                    lambda s_obj: s_obj.time.now >= ms(20),
                    peers=["Engine"],
                    step=ms(10),
                    max_duration=ms(15),
                    collect=True,
                )
            self.assertEqual(jump_ctx.exception.reason, "stop-unverified")

        # (b) Concurrent actor jumping GetSnapshot past max_duration after a valid Step stop raises foreign-stop (0 evals at 20 ms).
        w_jump_snap = _base_world(snap_overrides={1: {"now_ns": ms(20).ns, "val": 20}})
        with Control(_start_server(w_jump_snap)) as c:
            seen_times = []
            with self.assertRaises(ControlError) as foreign_ctx:
                c.step_until(
                    lambda s_obj: (seen_times.append(s_obj.time.now), s_obj.time.now >= ms(20))[1],
                    peers=["Engine"],
                    step=ms(10),
                    max_duration=ms(15),
                    collect=True,
                )
            self.assertEqual(foreign_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(foreign_ctx.exception.reason, "foreign-stop")
            self.assertEqual(seen_times, [ms(0)])

        # 7. Grid unavailable (time_step is None): 0-step match & max_duration=0 work; stepping fails closed with 0 Step RPCs.
        w_nogrid_match = _base_world(time_step_ns=0)
        with Control(_start_server(w_nogrid_match)) as c:
            res = c.step_until(lambda s_obj: True, peers=["Engine"], step=ms(10), max_duration=ms(15), collect=True)
            self.assertTrue(res.matched)
            self.assertEqual(res.steps, 0)
            self.assertEqual(w_nogrid_match["step_requests"], [])

        w_nogrid_zero = _base_world(time_step_ns=0)
        with Control(_start_server(w_nogrid_zero)) as c:
            res = c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(10), max_duration=ms(0), collect=True)
            self.assertFalse(res.matched)
            self.assertEqual(res.steps, 0)
            self.assertEqual(w_nogrid_zero["step_requests"], [])

        for label, extra, expected_reason in (
            ("no-time-step", {"time_step_ns": 0}, "no-time-step"),
            ("not-available", {"available": False, "consistent": False, "settled": False, "time_step_ns": 0}, "not-available"),
            ("not-paused", {"paused": False, "consistent": False, "settled": False, "time_step_ns": 0}, "not-paused"),
            ("not-running", {"paused": False, "ended": True, "consistent": False, "settled": False, "time_step_ns": 0}, "not-running"),
        ):
            w_fc = _base_world(**extra)
            with Control(_start_server(w_fc)) as c:
                with self.assertRaises(ControlError, msg=label) as ctx:
                    c.step_until(lambda s_obj: False, peers=["Engine"], step=ms(10), max_duration=ms(15))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION, msg=label)
                self.assertEqual(ctx.exception.reason, expected_reason, msg=label)
                self.assertEqual(w_fc["step_requests"], [], msg=label)

        # 8. Case B1 & B2: step 1 observation is inconsistent or unsettled with matching value -> fails closed, never passed to predicate.
        for label, step1_override, expected_reasons in (
            ("B1 inconsistent+unsettled", {"consistent": False, "settled": False, "paused": False, "val": 99}, ("foreign-stop", "wrong-stop")),
            ("B2 consistent+unsettled", {"consistent": True, "settled": False, "paused": True, "val": 99}, ("wrong-stop",)),
        ):
            w_b = _base_world(snap_overrides={0: {"val": 0}, 1: step1_override})
            with Control(_start_server(w_b)) as c:
                seen = []
                with self.assertRaises(ControlError, msg=label) as b_err:
                    c.step_until(
                        lambda s_obj: (seen.append((s_obj.time.now, s_obj.consistent, s_obj.settled, s_obj.values["Engine"].values["val"])),
                                       s_obj.values["Engine"].values["val"] >= 1)[1],
                        peers=["Engine"],
                        step=ms(10),
                        max_duration=ms(10),
                        collect=True,
                    )
                self.assertEqual(b_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION, msg=label)
                self.assertIn(b_err.exception.reason, expected_reasons, msg=label)
                self.assertEqual(seen, [(ms(0), True, True, 0)], msg=label)

        # 9. Case B3a & B3b: initial snapshot (steps == 0) is inconsistent or unsettled -> fails closed, never passed to predicate.
        for label, init_override, expected_reasons in (
            ("B3a init inconsistent+unsettled", {"consistent": False, "settled": False, "paused": False, "val": 99}, ("not-paused",)),
            ("B3b init consistent+unsettled", {"consistent": True, "settled": False, "paused": True, "val": 99}, ("wrong-stop",)),
        ):
            w_init = _base_world(snap_overrides={0: init_override})
            with Control(_start_server(w_init)) as c:
                seen = []
                with self.assertRaises(ControlError, msg=label) as init_err:
                    c.step_until(
                        lambda s_obj: (seen.append(s_obj), True)[1],
                        peers=["Engine"],
                        step=ms(10),
                        max_duration=ms(0),
                        collect=True,
                    )
                self.assertEqual(init_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION, msg=label)
                self.assertIn(init_err.exception.reason, expected_reasons, msg=label)
                self.assertEqual(seen, [], msg=label)

        # 10. Initial snapshot unsettled -> A6 fails closed before any Step or predicate evaluation.
        w_recover = _base_world(snap_overrides={0: {"consistent": True, "settled": False, "val": 99}, 1: {"consistent": True, "settled": True, "val": 42}})
        with Control(_start_server(w_recover)) as c:
            seen = []
            with self.assertRaises(ControlError) as rec_err:
                c.step_until(
                    lambda s_obj: (seen.append((s_obj.time.now, s_obj.values["Engine"].values["val"])), s_obj.values["Engine"].values["val"] == 42)[1],
                    peers=["Engine"],
                    step=ms(10),
                    max_duration=ms(10),
                    collect=True,
                )
            self.assertEqual(rec_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(rec_err.exception.reason, "wrong-stop")
            self.assertEqual(seen, [])
            self.assertEqual(w_recover["step_requests"], [])

    def test_time_state_unit_properties_and_can_pgn_prefix_proto(self) -> None:
        from vehicle_sil_control._stubs import pb
        from vehicle_sil_control.client import TimeState, _build_can_filter
        from vehicle_sil_control.grpc_helpers import build_can_filter_proto

        t = TimeState(
            available=True,
            now=ns(123_456_000),
            paused=True,
            pause_target=ms(200),
            speed=1.0,
            running=True,
            ended=False,
            time_step=ms(10),
        )
        self.assertEqual(t.ns, 123_456_000)
        self.assertIsInstance(t.ns, int)
        self.assertAlmostEqual(t.ms, 123.456)
        self.assertAlmostEqual(t.s, 0.123456)
        self.assertEqual(t.ns, t.now.ns)
        self.assertEqual(t.ms, t.now.ms)
        self.assertEqual(t.s, t.now.s)
        for attr in ("ns", "ms", "s"):
            with self.assertRaises(AttributeError):
                setattr(t, attr, 0)

        flt, _, _ = _build_can_filter(pb, can_id_prefix=" 0x18F0 ", pgn_prefix=" F00 ")
        self.assertEqual(flt.can_id_prefix, "0x18F0")
        self.assertEqual(flt.pgn_prefix, "F00")
        with self.assertRaisesRegex(ValueError, "NUL"):
            build_can_filter_proto(pb, pgn_prefix="F0\x000")
        with self.assertRaisesRegex(ValueError, "NUL"):
            _build_can_filter(pb, pgn_prefix="F0\x000")


if __name__ == "__main__":
    unittest.main()
