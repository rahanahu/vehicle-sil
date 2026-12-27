# SPDX-License-Identifier: MIT
"""Acceptance tests for vehicle_sil_launch serve with the gRPC Control Server (#5, #7b):
- Fixed address gRPC rejects stale clients bound to Run N when Run N+1 starts (run-changed).
- Unbound clients can Ping (getting PingReply.run == Run N+1) but are refused on all other calls (run-required).
- Control.for_current_run() binds cleanly to the active Run.
- Per-run credentials file reload rejects the previous Run's token (UNAUTHENTICATED).
- gRPC Stop ends the current Run only; the launcher returns to idle.
- Audit log records Run ID prefix and refusal lines."""
from __future__ import annotations

import os
import unittest

import grpc

import serve_fixtures as fx
from serve_digest import stream_problems
from serve_support import (
    EXIT_IDLE_EOF,
    REASON_RUN_CHANGED,
    REASON_RUN_REQUIRED,
    Scratch,
    Serve,
    env_path,
    free_port,
)
from vehicle_sil_control import Control, ControlError, ms
from vehicle_sil_control._stubs import pb, rpc
from vehicle_sil_control.grpc_helpers import trailing_reason


class ServeGrpcAcceptanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.launch = env_path("VEHICLE_SIL_LAUNCH_EXE")

    def test_05_fixed_address_stale_and_unbound_clients_and_grpc_stop(self) -> None:
        scratch = Scratch("grpc_binding")
        cfg = fx.bench(scratch, ["T1"])
        req_paused = scratch.request("paused", start_paused=True, stop_at_ms=200)
        port = free_port()
        address = f"127.0.0.1:{port}"
        audit_path = scratch.path("audit.log")

        with Serve(self.launch, cfg, arguments=["--control", address, "--control-audit-log", str(audit_path)]) as srv:
            # --- Run 1 ---
            srv.ready()
            run1_h = srv.start(request=req_paused)
            run1 = run1_h.id
            cs1 = run1_h.wait_for_event("control_server")
            self.assertEqual(cs1["address"], address)
            run1_h.wait_for_event("state", holding=True)

            old_explicit = Control(address, run=run1)
            old_bound = Control.for_current_run(address)
            auto_pinned = Control(address)
            try:
                self.assertEqual(old_bound.run, run1)
                self.assertEqual(auto_pinned.current_run(), run1)
                # Write in Run 1 succeeds (and pins auto_pinned on first non-Ping RPC).
                op1 = old_explicit.low.submit_write({"T1": {"level": 5}})
                self.assertGreater(op1, 0)
                self.assertTrue(auto_pinned.peers())
                self.assertEqual(auto_pinned.run, run1)
                # #7(b): gRPC Stop ends Run 1 only; launcher stays alive.
                old_bound.sim.stop("test stop run 1")
                res1 = run1_h.wait()
                self.assertFalse(run1_h.launcher_ends)
                self.assertEqual(res1["result"], "stopped")

                # --- Run 2 on the exact same fixed address ---
                run2_h = srv.start(request=req_paused)
                run2 = run2_h.id
                self.assertNotEqual(run1, run2)
                cs2 = run2_h.wait_for_event("control_server")
                self.assertEqual(cs2["address"], address)
                run2_h.wait_for_event("state", holding=True)

                # Raw unbound gRPC client (no vehicle-sil-run metadata): Ping reports run2; every other RPC -> run-required.
                with grpc.insecure_channel(address) as raw_ch:
                    raw_stub = rpc.ControlServiceStub(raw_ch)
                    self.assertEqual(raw_stub.Ping(pb.PingRequest(), timeout=10.0).run, run2)
                    for raw_call in (
                        lambda: raw_stub.ListPeers(pb.ListPeersRequest(), timeout=10.0),
                        lambda: raw_stub.Write(
                            pb.WriteRequest(writes=[pb.PeerWrite(peer="T1", name="level", value=pb.Value(i=9))]),
                            timeout=10.0,
                        ),
                        lambda: raw_stub.WriteBound(
                            pb.WriteRequest(writes=[pb.PeerWrite(peer="T1", name="level", value=pb.Value(i=9))]),
                            timeout=10.0,
                        ),
                        lambda: raw_stub.Stop(pb.StopRequest(), timeout=10.0),
                        lambda: raw_stub.Pause(pb.PauseRequest(), timeout=10.0),
                        lambda: raw_stub.Step(pb.StepRequest(duration_ns=ms(10).ns), timeout=10.0),
                        lambda: next(raw_stub.Watch(pb.WatchRequest(time=True), timeout=10.0)),
                    ):
                        with self.assertRaises(grpc.RpcError) as raw_ctx:
                            raw_call()
                        self.assertEqual(raw_ctx.exception.code(), grpc.StatusCode.FAILED_PRECONDITION)
                        self.assertEqual(trailing_reason(raw_ctx.exception), REASON_RUN_REQUIRED)

                # Stale clients (reconnecting to same fixed address): never re-select run2; every call -> run-changed.
                for stale in (old_explicit, old_bound, auto_pinned):
                    self.assertEqual(stale.current_run(), run2)
                    for call in (
                        lambda s=stale: s.low.submit_write({"T1": {"level": 9}}),
                        lambda s=stale: s.sim.stop(),
                        lambda s=stale: s.sim.pause(),
                        lambda s=stale: s.sim.step(ms(10)),
                        lambda s=stale: s.low.operation(op1),
                        lambda s=stale: next(s.watch(time=True)),
                    ):
                        with self.assertRaises(ControlError) as ctx:
                            call()
                        self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                        self.assertEqual(ctx.exception.reason, REASON_RUN_CHANGED)

                # Current client works normally and resumes Run 2 to completion (passed, not stopped!).
                with Control.for_current_run(address) as cur:
                    self.assertEqual(cur.run, run2)
                    cur.sim.resume()
                res2 = run2_h.wait()
                self.assertFalse(run2_h.launcher_ends)
                self.assertEqual(res2["result"], "passed")
            finally:
                old_explicit.close()
                old_bound.close()
                auto_pinned.close()

            srv.close_input()
            self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
            self.assertEqual(stream_problems(srv.snapshot()), [])

        audit_text = audit_path.read_text(encoding="utf-8")
        self.assertIn(f"[run {run1}]", audit_text)
        self.assertIn(f"[run {run2}]", audit_text)
        self.assertIn("run-changed", audit_text)
        self.assertIn("run-required", audit_text)

    def test_05_per_run_credentials_reloaded(self) -> None:
        scratch = Scratch("grpc_creds")
        cfg = fx.bench(scratch, ["T1"])
        req_paused = scratch.request("paused", start_paused=True, stop_at_ms=100)
        tok1 = "token-run-1-0123456789abcdef"
        tok2 = "token-run-2-fedcba9876543210"
        creds = scratch.write("creds.txt", f"admin alice {tok1}\n")

        with Serve(self.launch, cfg, arguments=["--control", "127.0.0.1:0", "--control-credentials", str(creds)]) as srv:
            srv.ready()
            run1_h = srv.start(request=req_paused)
            run1 = run1_h.id
            addr1 = run1_h.wait_for_event("control_server")["address"]
            run1_h.wait_for_event("state", holding=True)
            with Control(addr1, token=tok1, run=run1) as c1:
                c1.sim.resume()
            res1 = run1_h.wait()
            self.assertEqual(res1["result"], "passed")

            # Rotate credentials atomically before Run 2.
            creds_tmp = creds.with_suffix(".txt.tmp")
            with creds_tmp.open("w", encoding="utf-8") as f:
                f.write(f"admin bob {tok2}\n")
                f.flush()
            os.replace(creds_tmp, creds)
            run2_h = srv.start(request=req_paused)
            run2 = run2_h.id
            addr2 = run2_h.wait_for_event("control_server")["address"]
            run2_h.wait_for_event("state", holding=True)

            # Old token is rejected with UNAUTHENTICATED.
            with Control(addr2, token=tok1, run=run2) as old_tok:
                with self.assertRaises(ControlError) as ctx:
                    old_tok.peers()
                self.assertEqual(ctx.exception.code, grpc.StatusCode.UNAUTHENTICATED)

            # New token succeeds.
            with Control(addr2, token=tok2, run=run2) as c2:
                c2.sim.resume()
            res2 = run2_h.wait()
            self.assertEqual(res2["result"], "passed")

            srv.close_input()
            self.assertEqual(srv.wait(), EXIT_IDLE_EOF)
            self.assertEqual(stream_problems(srv.snapshot()), [])


if __name__ == "__main__":
    unittest.main()
