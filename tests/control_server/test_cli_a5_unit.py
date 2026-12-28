# SPDX-License-Identifier: MIT
"""Unit tests for the A5 CLI contract (`python -m vehicle_sil_control`):
- V21 value parsing (leading zeros, int64 bounds, conversion limits, radices, bool/float/enum; exit 2, 0 RPCs).
- CLI `set`: shared request building/submission/verification, `--wait none|queued|done`, default `late="reject"`,
  target failures, verification mismatches, single absolute deadline, preserved `seq`/`run`/`applied_writes` (null vs 0 vs N),
  and clean diagnostics (no Python repr, no `seq=None operation=None`).
- CLI Run pinning (Decision 4): single Ping on same channel, `--run` match/mismatch, auto-pin, Run swap refusal,
  empty `PingReply.run` refusal, and `--run RUN operation SEQ` via `c.low.operation(seq)`.
- CLI time commands: `step`, `run-until` real-stop verification; `pause` acceptance vs immediate `pause --wait`
  vs `pause --at-ms T --wait` (already paused reservation confirmation without auto-resume vs running stop).
"""
from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from typing import Any
from unittest import mock

import grpc

from vehicle_sil_control import __version__
from vehicle_sil_control import __main__ as cli
from vehicle_sil_control import client as client_mod
from vehicle_sil_control._stubs import pb
from vehicle_sil_control.grpc_helpers import REASON_KEY, RUN_KEY


class _FakeRpcError(grpc.RpcError):
    def __init__(self, code: grpc.StatusCode, details: str = "", reason: str = "") -> None:
        super().__init__(details)
        self._code = code
        self._details = details
        self._reason = reason

    def code(self) -> grpc.StatusCode:
        return self._code

    def details(self) -> str:
        return self._details

    def trailing_metadata(self):
        return ((REASON_KEY, self._reason),) if self._reason else ()


class _FakeClock:
    def __init__(self, now: float = 0.0) -> None:
        self.now = now

    def monotonic(self) -> float:
        return self.now

    def advance(self, dt: float) -> None:
        self.now += dt


def _time_pb(
    *,
    now_ns: int = 100_000_000,
    paused: bool = True,
    running: bool = True,
    ended: bool = False,
    holding: bool = False,
    available: bool = True,
    time_step_ns: int = 5_000_000,
    time_epoch: int = 1,
    pause_target_ns: int | None = None,
) -> Any:
    msg = pb.TimeState(
        available=available,
        now_ns=now_ns,
        paused=paused,
        running=running,
        ended=ended,
        holding=holding,
        time_step_ns=time_step_ns,
        time_epoch=time_epoch,
    )
    if pause_target_ns is not None:
        msg.pause_target_ns = pause_target_ns
    return msg


class _FakeStub:
    """In-memory ControlServiceStub recording calls, timeouts, and pinned Run metadata."""

    def __init__(self, *, run: str = "R1", clock: _FakeClock | None = None) -> None:
        self.run = run
        self.clock = clock
        self.calls: list[tuple[str, Any, float | None, str | None]] = []
        self.last_write_request: Any = None
        self.ping_handler: Any = None
        self.list_peers_handler: Any = None
        self.write_handler: Any = None
        self.wait_op_handler: Any = None
        self.get_op_handler: Any = None
        self.get_time_handler: Any = None
        self.pause_handler: Any = None
        self.step_handler: Any = None
        self.run_until_handler: Any = None
        self.wait_paused_handler: Any = None
        self._ctrl_ref: Any = None

    def _current_run_meta(self) -> str | None:
        return self._ctrl_ref.run if self._ctrl_ref is not None else None

    def Ping(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("Ping", request, timeout, self._current_run_meta()))
        if self.ping_handler is not None:
            return self.ping_handler(request, timeout)
        return pb.PingReply(
            text=request.text,
            server_version="vehicle-sil control v1",
            vehicle_sil=__version__,
            run=self.run,
            features=["bound-write-v1"],
        )

    def ListPeers(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("ListPeers", request, timeout, self._current_run_meta()))
        if self.list_peers_handler is not None:
            return self.list_peers_handler(request, timeout)
        return pb.ListPeersReply(
            peers=[
                pb.PeerInfo(
                    participant="Engine",
                    incarnation="Engine-inc1",
                    connected=True,
                    has_agent=True,
                    simulation_state="Running",
                    virtual_time=True,
                    step_ns=10_000_000,
                    sample_period_ns=10_000_000,
                    connection_id=1,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                    schema=[
                        pb.VariableInfo(name="v", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
                        pb.VariableInfo(name="v0", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
                    ],
                )
            ]
        )

    def Write(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("Write", request, timeout, self._current_run_meta()))
        self.last_write_request = request
        if self.write_handler is not None:
            return self.write_handler(request, timeout)
        return pb.WriteReply(seq=11)

    def WriteBound(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("WriteBound", request, timeout, self._current_run_meta()))
        self.last_write_request = request
        if self.write_handler is not None:
            return self.write_handler(request, timeout)
        return pb.WriteReply(seq=11)

    def WaitOperation(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("WaitOperation", request, timeout, self._current_run_meta()))
        if self.wait_op_handler is not None:
            return self.wait_op_handler(request, timeout)
        assert self.last_write_request is not None
        peers = list(dict.fromkeys(w.peer for w in self.last_write_request.writes))
        if request.until == pb.WAIT_FOR_QUEUED:
            return pb.Operation(
                seq=request.seq,
                request=self.last_write_request,
                done=False,
                targets=[pb.TargetResult(peer=p, status=pb.TARGET_STATUS_QUEUED) for p in peers],
            )
        counts = {p: sum(1 for w in self.last_write_request.writes if w.peer == p) for p in peers}
        return pb.Operation(
            seq=request.seq,
            request=self.last_write_request,
            done=True,
            targets=[
                pb.TargetResult(
                    peer=p,
                    status=pb.TARGET_STATUS_APPLIED,
                    applied_at_ns=110_000_000,
                    applied_writes=counts[p],
                )
                for p in peers
            ],
        )

    def GetOperation(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("GetOperation", request, timeout, self._current_run_meta()))
        if self.get_op_handler is not None:
            return self.get_op_handler(request, timeout)
        req = pb.WriteRequest(
            late=pb.LATE_POLICY_REJECT,
            writes=[pb.PeerWrite(peer="Engine", name="engine.throttle", value=pb.Value(d=50.0))],
        )
        return pb.Operation(
            seq=request.seq,
            request=req,
            done=True,
            targets=[
                pb.TargetResult(
                    peer="Engine",
                    status=pb.TARGET_STATUS_APPLIED,
                    applied_at_ns=100_000_000,
                    applied_writes=1,
                )
            ],
        )

    def GetTime(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("GetTime", request, timeout, self._current_run_meta()))
        if self.get_time_handler is not None:
            return self.get_time_handler(request, timeout)
        return _time_pb()

    def Pause(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("Pause", request, timeout, self._current_run_meta()))
        if self.pause_handler is not None:
            return self.pause_handler(request, timeout)
        return _time_pb(
            time_epoch=2,
            pause_target_ns=request.at_ns if request.HasField("at_ns") else None,
        )

    def Step(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("Step", request, timeout, self._current_run_meta()))
        if self.step_handler is not None:
            return self.step_handler(request, timeout)
        return _time_pb(paused=False, time_epoch=2, pause_target_ns=100_000_000 + request.duration_ns)

    def RunUntil(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("RunUntil", request, timeout, self._current_run_meta()))
        if self.run_until_handler is not None:
            return self.run_until_handler(request, timeout)
        return _time_pb(paused=False, time_epoch=2, pause_target_ns=request.at_ns)

    def WaitPaused(self, request: Any, timeout: float | None = None) -> Any:
        self.calls.append(("WaitPaused", request, timeout, self._current_run_meta()))
        if self.wait_paused_handler is not None:
            return self.wait_paused_handler(request, timeout)
        return _time_pb(now_ns=1_000_000_000, paused=True, time_epoch=2)


class CliA5UnitTest(unittest.TestCase):
    def _run_cli(
        self,
        argv: list[str],
        stub: _FakeStub,
        *,
        clock: _FakeClock | None = None,
    ) -> tuple[int, str, str]:
        orig_init = client_mod.Control.__init__

        def patched_init(ctrl_self: Any, *args: Any, **kwargs: Any) -> None:
            orig_init(ctrl_self, *args, **kwargs)
            ctrl_self._stub = stub
            stub._ctrl_ref = ctrl_self

        out_buf, err_buf = io.StringIO(), io.StringIO()
        patches: list[Any] = [mock.patch.object(client_mod.Control, "__init__", patched_init)]
        if clock is not None:
            patches.append(mock.patch.object(client_mod, "_time_mod", clock))
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            stack.enter_context(contextlib.redirect_stdout(out_buf))
            stack.enter_context(contextlib.redirect_stderr(err_buf))
            rc = cli.main(argv)
        return rc, out_buf.getvalue(), err_buf.getvalue()

    def test_v21_value_parsing_and_preconnection_validation(self) -> None:
        stub = _FakeStub()
        rc, out, err = self._run_cli(
            [
                "set", "Engine",
                "a=010",
                "b=0o10",
                "c=0x10",
                "d=0b1010",
                "e=+0_10",
                "f=-0_10",
                "g=09007199254740993",
                "h=09223372036854775807",
                "i=-09223372036854775808",
                "j=true",
                "k=false",
                "l=2.5",
                "m=DRIVE",
                "n=900719925474099\uff13",
                "o=+\uff11_\uff10\uff10\uff10",
                "p=\uff10\uff11\uff10",
                "--wait", "none",
            ],
            stub,
        )
        self.assertEqual(rc, 0, err)
        self.assertIn("seq 11", out)
        by_name = {w.name: w for w in stub.last_write_request.writes}
        self.assertEqual(by_name["a"].value.WhichOneof("kind"), "i")
        self.assertEqual(by_name["a"].value.i, 10)
        self.assertEqual(by_name["b"].value.i, 8)
        self.assertEqual(by_name["c"].value.i, 16)
        self.assertEqual(by_name["d"].value.i, 10)
        self.assertEqual(by_name["e"].value.i, 10)
        self.assertEqual(by_name["f"].value.i, -10)
        self.assertEqual(by_name["g"].value.WhichOneof("kind"), "i")
        self.assertEqual(by_name["g"].value.i, 9007199254740993)
        self.assertEqual(by_name["h"].value.i, (1 << 63) - 1)
        self.assertEqual(by_name["i"].value.i, -(1 << 63))
        self.assertEqual(by_name["j"].value.WhichOneof("kind"), "b")
        self.assertTrue(by_name["j"].value.b)
        self.assertFalse(by_name["k"].value.b)
        self.assertEqual(by_name["l"].value.WhichOneof("kind"), "d")
        self.assertEqual(by_name["l"].value.d, 2.5)
        self.assertTrue(by_name["m"].HasField("item"))
        self.assertEqual(by_name["m"].item, "DRIVE")
        self.assertEqual(by_name["n"].value.WhichOneof("kind"), "i")
        self.assertEqual(by_name["n"].value.i, 9007199254740993)
        self.assertEqual(by_name["o"].value.WhichOneof("kind"), "i")
        self.assertEqual(by_name["o"].value.i, 1000)
        self.assertEqual(by_name["p"].value.WhichOneof("kind"), "i")
        self.assertEqual(by_name["p"].value.i, 10)
        self.assertEqual(stub.last_write_request.late, pb.LATE_POLICY_REJECT)

        # Out-of-range int64, conversion limit exceeded, non-finite floats -> exit 2 BEFORE connecting (0 RPCs).
        for bad_val in (
            "9223372036854775808",
            "09223372036854775808",
            "-9223372036854775809",
            "-09223372036854775809",
            "-\uff19\uff12\uff12\uff13\uff13\uff17\uff12\uff10\uff13\uff16\uff18\uff15\uff14\uff17\uff17\uff15\uff18\uff10\uff19",
            "\uff19\uff12\uff12\uff13\uff13\uff17\uff12\uff10\uff13\uff16\uff18\uff15\uff14\uff17\uff17\uff15\uff18\uff10\uff18",
            "\uff19" * 5000,
            "0x10000000000000000",
            "0" * 5000 + "1",
            "9" * 5000,
            "nan",
            "inf",
            "-inf",
        ):
            with self.subTest(bad_val=bad_val[:24]):
                s2 = _FakeStub()
                rc2, _, err2 = self._run_cli(["set", "Engine", f"x={bad_val}"], s2)
                self.assertEqual(rc2, 2, err2)
                self.assertEqual(s2.calls, [])

        # Invalid step / run-until / operation args -> exit 2 with 0 RPCs.
        for bad_argv in (
            ["step", "0"],
            ["step", "-5"],
            ["run-until", "-1"],
            ["operation", "0"],
            ["operation", "-1"],
            ["--run", "", "time"],
        ):
            with self.subTest(bad_argv=bad_argv):
                s3 = _FakeStub()
                rc3, _, _ = self._run_cli(bad_argv, s3)
                self.assertEqual(rc3, 2)
                self.assertEqual(s3.calls, [])

    def test_set_modes_verification_mismatches_and_cancelled_counts(self) -> None:
        # Default queued mode vs --wait done vs --wait none.
        stub = _FakeStub(run="R-set")
        rc, out, err = self._run_cli(["set", "Engine", "v=1", "--json"], stub)
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual((data["run"], data["seq"], data["targets"][0]["status"]), ("R-set", 11, "queued"))
        self.assertEqual([c[0] for c in stub.calls], ["Ping", "ListPeers", "WriteBound", "WaitOperation"])
        self.assertEqual(stub.calls[3][1].until, pb.WAIT_FOR_QUEUED)

        stub_done = _FakeStub(run="R-set")
        rc, out, err = self._run_cli(["set", "Engine", "v=1", "--wait", "done", "--apply-late", "--json"], stub_done)
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual((data["run"], data["seq"], data["done"], data["targets"][0]["status"]), ("R-set", 11, True, "applied"))
        self.assertEqual(stub_done.last_write_request.late, pb.LATE_POLICY_APPLY_NEXT)
        self.assertEqual(stub_done.calls[3][1].until, pb.WAIT_FOR_DONE)

        # Cancelled applied_writes: None (unknown) vs 0 (explicit 0) vs 1 in JSON and text.
        for applied_writes, expect_json, expect_text in (
            (None, None, "applied writes unknown"),
            (0, 0, "0 of 1 writes took effect"),
            (0, 0, "0 of 1 writes took effect"),
        ):
            s_can = _FakeStub(run="R-can")

            def _make_cancel(aw: int | None):
                def _handler(req: Any, _timeout: Any) -> Any:
                    tr = pb.TargetResult(
                        peer="Engine",
                        status=pb.TARGET_STATUS_CANCELLED,
                        reason="ended",
                    )
                    if aw is not None:
                        tr.applied_writes = aw
                    return pb.Operation(seq=req.seq, request=s_can.last_write_request, done=True, targets=[tr])
                return _handler

            s_can.wait_op_handler = _make_cancel(applied_writes)
            rc_t, out_t, _ = self._run_cli(["set", "Engine", "v=1", "--wait", "done"], s_can)
            self.assertEqual(rc_t, 1)
            self.assertIn(expect_text, out_t)
            rc_j, out_j, _ = self._run_cli(["set", "Engine", "v=1", "--wait", "done", "--json"], s_can)
            self.assertEqual(rc_j, 1)
            j = json.loads(out_j)
            self.assertEqual(j["run"], "R-can")
            self.assertEqual(j["seq"], 11)
            self.assertIs(j["targets"][0]["applied_writes"], expect_json)

        # Verification mismatches: empty, foreign peer, duplicate peer, foreign seq, foreign request,
        # unapplied on done, late=True with reject, applied_at < req_at -> all exit 1, clean stderr.
        foreign_req = pb.WriteRequest(
            late=pb.LATE_POLICY_REJECT,
            writes=[pb.PeerWrite(peer="Engine", name="other", value=pb.Value(i=9))],
        )
        bad_cases = [
            ("empty", lambda s, r: pb.Operation(seq=r.seq, request=s.last_write_request, done=True, targets=[])),
            ("foreign-peer", lambda s, r: pb.Operation(
                seq=r.seq, request=s.last_write_request, done=True,
                targets=[pb.TargetResult(peer="Other", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1)],
            )),
            ("duplicate-peer", lambda s, r: pb.Operation(
                seq=r.seq, request=s.last_write_request, done=True,
                targets=[
                    pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1),
                    pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1),
                ],
            )),
            ("foreign-seq", lambda s, r: pb.Operation(
                seq=r.seq + 99, request=s.last_write_request, done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1)],
            )),
            ("foreign-request", lambda s, r: pb.Operation(
                seq=r.seq, request=foreign_req, done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1)],
            )),
            ("late-with-reject", lambda s, r: pb.Operation(
                seq=r.seq, request=s.last_write_request, done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1, late=True)],
            )),
            ("early-applied-at", lambda s, r: pb.Operation(
                seq=r.seq, request=s.last_write_request, done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=50_000_000, applied_writes=1)],
            )),
            ("unapplied-done", lambda s, r: pb.Operation(
                seq=r.seq, request=s.last_write_request, done=False,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
            )),
        ]
        for label, builder in bad_cases:
            with self.subTest(case=label):
                s_bad = _FakeStub(run="R-bad")
                s_bad.wait_op_handler = lambda req, _to, b=builder, s=s_bad: b(s, req)
                rc, out, err = self._run_cli(
                    ["set", "Engine", "v=1", "--at-ms", "105", "--wait", "done"],
                    s_bad,
                )
                self.assertEqual(rc, 1)
                self.assertIn("seq 11", out)
                self.assertIn("seq=11", err)
                self.assertIn("run=R-bad", err)
                self.assertNotIn("Operation(seq=", err)
                self.assertNotIn("seq=None", err)

    def test_set_single_deadline_and_response_loss_preserves_seq(self) -> None:
        # 1. Single absolute deadline across Ping + Write + WaitOperation (30 -> 21 -> 12 s).
        clock = _FakeClock(0.0)
        stub = _FakeStub(run="R-dl", clock=clock)

        def ping_slow(req: Any, _to: Any) -> Any:
            clock.advance(9.0)
            return pb.PingReply(
                server_version="vehicle-sil control v1",
                vehicle_sil=__version__,
                run="R-dl",
                features=["bound-write-v1"],
            )

        def write_slow(req: Any, _to: Any) -> Any:
            clock.advance(9.0)
            return pb.WriteReply(seq=37)

        def wait_slow(req: Any, _to: Any) -> Any:
            clock.advance(9.0)
            return pb.Operation(
                seq=37,
                request=stub.last_write_request,
                done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=110_000_000, applied_writes=1)],
            )

        stub.ping_handler = ping_slow
        stub.write_handler = write_slow
        stub.wait_op_handler = wait_slow
        rc, out, err = self._run_cli(["set", "Engine", "v=1", "--wait", "done"], stub, clock=clock)
        self.assertEqual(rc, 0, err)
        self.assertIn("seq 37", out)
        self.assertEqual([c[0] for c in stub.calls], ["Ping", "ListPeers", "WriteBound", "WaitOperation"])
        self.assertAlmostEqual(stub.calls[0][2], 30.0, places=3)
        self.assertAlmostEqual(stub.calls[1][2], 21.0, places=3)
        self.assertAlmostEqual(stub.calls[2][2], 21.0, places=3)
        self.assertAlmostEqual(stub.calls[3][2], 12.0, places=3)

        # 2. Deadline expires right after Write -> 0 WaitOperation, preserves seq=37 in text & JSON.
        clock2 = _FakeClock(0.0)
        stub2 = _FakeStub(run="R-dl2", clock=clock2)

        def write_expires(req: Any, _to: Any) -> Any:
            clock2.advance(31.0)
            return pb.WriteReply(seq=37)

        stub2.write_handler = write_expires
        rc2, out2, err2 = self._run_cli(["set", "Engine", "v=1", "--wait", "done", "--json"], stub2, clock=clock2)
        self.assertEqual(rc2, 1)
        self.assertEqual([c[0] for c in stub2.calls], ["Ping", "ListPeers", "WriteBound"])
        j2 = json.loads(out2)
        self.assertEqual((j2["run"], j2["seq"], j2["error"]["stage"], j2["error"]["outcome"]), ("R-dl2", 37, "submit", "unknown"))
        self.assertIn("seq=37", err2)

        # 3. WaitOperation response lost -> preserves seq=37, clean diagnostics.
        stub3 = _FakeStub(run="R-loss")
        stub3.write_handler = lambda req, _to: pb.WriteReply(seq=37)
        stub3.wait_op_handler = lambda req, _to: (_ for _ in ()).throw(_FakeRpcError(grpc.StatusCode.UNAVAILABLE, "lost"))
        rc3, out3, err3 = self._run_cli(["set", "Engine", "v=1"], stub3)
        self.assertEqual(rc3, 1)
        self.assertIn("seq 37", out3)
        self.assertIn("seq=37", err3)
        self.assertIn("run=R-loss", err3)
        self.assertNotIn("operation=None", err3)

    def test_run_pinning_empty_run_swap_and_operation_lookup(self) -> None:
        # 1. Empty PingReply.run rejected before any Write (0 Writes, clean stderr without seq=None).
        s_empty = _FakeStub(run="")
        rc, out, err = self._run_cli(["set", "Engine", "v=1"], s_empty)
        self.assertEqual(rc, 1)
        self.assertEqual([c[0] for c in s_empty.calls], ["Ping"])
        self.assertEqual(out, "")
        self.assertNotIn("seq=None", err)
        self.assertNotIn("operation=None", err)

        # 2. Explicit --run mismatch -> 0 Writes.
        s_mis = _FakeStub(run="R-B")
        rc, _, _ = self._run_cli(["--run", "R-A", "set", "Engine", "v=1"], s_mis)
        self.assertEqual(rc, 1)
        self.assertEqual([c[0] for c in s_mis.calls], ["Ping"])

        # 3. Auto-pin R-A on initial Ping; server swaps to R-B before Write -> Write carries R-A and is refused, no re-select.
        s_swap = _FakeStub(run="R-A")

        def write_after_swap(req: Any, _to: Any) -> Any:
            self.assertEqual(s_swap._current_run_meta(), "R-A")
            raise _FakeRpcError(grpc.StatusCode.FAILED_PRECONDITION, "run changed", "run-changed")

        s_swap.write_handler = write_after_swap
        rc, _, err = self._run_cli(["set", "Engine", "v=1"], s_swap)
        self.assertEqual(rc, 1)
        self.assertEqual([c[0] for c in s_swap.calls], ["Ping", "ListPeers", "WriteBound"])
        self.assertIn("run=R-A", err)

        # 4. --run R1 operation SEQ distinguishes lookup success (exit 0 even when target failed) from lookup error (exit 1).
        s_op = _FakeStub(run="R1")
        req_pb = pb.WriteRequest(
            late=pb.LATE_POLICY_REJECT,
            writes=[pb.PeerWrite(peer="Engine", name="x", value=pb.Value(i=1))],
        )
        s_op.get_op_handler = lambda req, _to: pb.Operation(
            seq=req.seq,
            request=req_pb,
            done=True,
            targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_REJECTED, reason="setter threw", applied_writes=0, failed_write=0)],
        )
        rc, out, err = self._run_cli(["--run", "R1", "operation", "7", "--json"], s_op)
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual((data["run"], data["seq"], data["targets"][0]["status"]), ("R1", 7, "rejected"))
        self.assertEqual([c[0] for c in s_op.calls], ["Ping", "GetOperation"])
        self.assertEqual(s_op.calls[1][3], "R1")

    def test_time_commands_step_run_until_and_pause_variants(self) -> None:
        # 1. step & run-until reject mid-stop (500ms instead of 1000ms) and wrong epoch, pass valid stop.
        for cmd in (["step", "900"], ["run-until", "1000"]):
            s_mid = _FakeStub(run="R-t")
            s_mid.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=3)
            s_mid.step_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_mid.run_until_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_mid.wait_paused_handler = lambda r, t: _time_pb(now_ns=500_000_000, paused=True, time_epoch=4)
            rc, _, _ = self._run_cli(cmd, s_mid)
            self.assertEqual(rc, 1, f"{cmd} must reject mid-stop 500 ms")

            s_epoch = _FakeStub(run="R-t")
            s_epoch.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=3)
            s_epoch.step_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_epoch.run_until_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_epoch.wait_paused_handler = lambda r, t: _time_pb(now_ns=1_000_000_000, paused=True, time_epoch=5)
            rc, _, _ = self._run_cli(cmd, s_epoch)
            self.assertEqual(rc, 1, f"{cmd} must reject wrong epoch at 1000 ms")

            s_ok = _FakeStub(run="R-t")
            s_ok.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=3)
            s_ok.step_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_ok.run_until_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
            s_ok.wait_paused_handler = lambda r, t: _time_pb(now_ns=1_000_000_000, paused=True, time_epoch=4)
            rc, out, err = self._run_cli(cmd, s_ok)
            self.assertEqual(rc, 0, err)
            self.assertIn("paused at 1000 ms", out)

        # 2. pause without --wait -> acceptance only (Ping + Pause, 0 WaitPaused, 0 GetTime).
        s_p_acc = _FakeStub(run="R-p")
        s_p_acc.pause_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=2, pause_target_ns=1_000_000_000)
        rc, out, err = self._run_cli(["pause", "--at-ms", "1000"], s_p_acc)
        self.assertEqual(rc, 0, err)
        self.assertEqual([c[0] for c in s_p_acc.calls], ["Ping", "Pause"])
        self.assertIn("paused at 100 ms", out)
        self.assertIn("pause at 1000 ms", out)

        # 3. Immediate pause --wait (no --at-ms) -> c.sim.pause() real stop.
        s_p_imm = _FakeStub(run="R-p")
        s_p_imm.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=3)
        s_p_imm.pause_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4)
        s_p_imm.wait_paused_handler = lambda r, t: _time_pb(now_ns=105_000_000, paused=True, time_epoch=4)
        rc, out, err = self._run_cli(["pause", "--wait"], s_p_imm)
        self.assertEqual(rc, 0, err)
        self.assertEqual([c[0] for c in s_p_imm.calls], ["Ping", "GetTime", "Pause", "WaitPaused"])
        self.assertIn("paused at 105 ms", out)

        # 4. pause --at-ms 1000 --wait while ALREADY PAUSED at 100 ms:
        # confirms reservation 1000 at current 100 without auto-resuming or claiming arrival at 1000!
        s_p_res = _FakeStub(run="R-p")
        s_p_res.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=3)
        s_p_res.pause_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=4, pause_target_ns=1_000_000_000)
        s_p_res.wait_paused_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=4, pause_target_ns=1_000_000_000)
        rc, out, err = self._run_cli(["pause", "--at-ms", "1000", "--wait"], s_p_res)
        self.assertEqual(rc, 0, err)
        self.assertEqual([c[0] for c in s_p_res.calls], ["Ping", "GetTime", "Pause", "WaitPaused"])
        self.assertIn("paused at 100 ms", out)
        self.assertIn("pause at 1000 ms", out)
        self.assertNotIn("paused at 1000 ms", out)

        rc_j, out_j, err_j = self._run_cli(["pause", "--at-ms", "1000", "--wait", "--json"], s_p_res)
        self.assertEqual(rc_j, 0, err_j)
        tj = json.loads(out_j)
        self.assertEqual((tj["paused"], tj["now_ms"], tj["pause_target_ms"]), (True, 100.0, 1000.0))

        # 5. pause --at-ms 1000 --wait while RUNNING -> verifies arrival at 1000 ms, rejects mid-stop 500 ms.
        s_p_run_bad = _FakeStub(run="R-p")
        s_p_run_bad.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=3)
        s_p_run_bad.pause_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
        s_p_run_bad.wait_paused_handler = lambda r, t: _time_pb(now_ns=500_000_000, paused=True, time_epoch=4)
        rc_b, _, _ = self._run_cli(["pause", "--at-ms", "1000", "--wait"], s_p_run_bad)
        self.assertEqual(rc_b, 1)

        s_p_run_ok = _FakeStub(run="R-p")
        s_p_run_ok.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=3)
        s_p_run_ok.pause_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=False, time_epoch=4, pause_target_ns=1_000_000_000)
        s_p_run_ok.wait_paused_handler = lambda r, t: _time_pb(now_ns=1_000_000_000, paused=True, time_epoch=4)
        rc_ok, out_ok, err_ok = self._run_cli(["pause", "--at-ms", "1000", "--wait"], s_p_run_ok)
        self.assertEqual(rc_ok, 0, err_ok)
        self.assertIn("paused at 1000 ms", out_ok)

        # Past targets while paused at 100 ms must fail preflight with INVALID_ARGUMENT and 0 mutating RPCs.
        for cmd in (["pause", "--at-ms", "50", "--wait"], ["run-until", "50"]):
            s_past = _FakeStub(run="R-t")
            s_past.get_time_handler = lambda r, t: _time_pb(now_ns=100_000_000, paused=True, time_epoch=3)
            rc_p, _, err_p = self._run_cli(cmd, s_past)
            self.assertEqual(rc_p, 1, f"{cmd} must reject past target")
            self.assertIn("INVALID_ARGUMENT", err_p)
            self.assertEqual([c[0] for c in s_past.calls], ["Ping", "GetTime"])

    def test_unrecognized_wire_target_status_and_set_at_ms_overflow_stdlib(self) -> None:
        # Unrecognized TargetStatus wire integers (99, -1) must fail with inconsistent-operation
        # on both CLI `set --wait done|queued` (outcome="unknown", never "reported") and CLI `operation`.
        for bad_raw in (99, -1):
            for wait_mode in ("done", "queued"):
                s_set = _FakeStub(run="R-bad")
                s_set.write_handler = lambda r, t: pb.WriteReply(seq=11)
                s_set.wait_op_handler = lambda r, t, st=bad_raw, s=s_set: pb.Operation(
                    seq=11,
                    request=s.last_write_request,
                    done=True,
                    targets=[pb.TargetResult(peer="Engine", status=st)],
                )
                rc, out, err = self._run_cli(
                    ["set", "Engine", "v0=1", "--wait", wait_mode, "--json"],
                    s_set,
                )
                self.assertEqual(rc, 1, f"set --wait {wait_mode} status={bad_raw} must fail")
                payload = json.loads(out)
                self.assertEqual(payload["error"]["outcome"], "unknown")
                self.assertEqual(payload["error"]["reason"], "inconsistent-operation")
                self.assertIn("invalid wire targetstatus", err.lower())
                self.assertIn(str(bad_raw), err)

            s_op = _FakeStub(run="R-bad")
            s_op.get_op_handler = lambda r, t, st=bad_raw: pb.Operation(
                seq=11,
                request=pb.WriteRequest(
                    writes=[pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(i=1))],
                ),
                done=True,
                targets=[pb.TargetResult(peer="Engine", status=st)],
            )
            rc_op, _, err_op = self._run_cli(["operation", "11"], s_op)
            self.assertEqual(rc_op, 1, f"operation status={bad_raw} must fail")
            self.assertIn("inconsistent", err_op.lower())

        # CLI `set --at-ms 1e20` (int64 ns overflow) fails pre-connect with exit 2 and 0 RPCs,
        # including under `python -S` (no gRPC import).
        s_ovf = _FakeStub(run="R-ovf")
        rc_ovf, _, err_ovf = self._run_cli(["set", "Engine", "v0=1", "--at-ms", "1e20"], s_ovf)
        self.assertEqual(rc_ovf, 2, err_ovf)
        self.assertEqual(s_ovf.calls, [])

        repo_python = str(Path(__file__).resolve().parents[2] / "python")
        env = dict(os.environ)
        env["PYTHONPATH"] = repo_python
        proc = subprocess.run(
            [sys.executable, "-S", "-m", "vehicle_sil_control", "set", "Engine", "v0=1", "--at-ms", "1e20"],
            capture_output=True,
            text=True,
            env=env,
            timeout=15.0,
        )
        self.assertEqual(proc.returncode, 2, f"stderr={proc.stderr!r}")
        self.assertIn("64-bit", proc.stderr)

    def test_set_refuses_old_server_without_bound_write_before_sending_any_write(self) -> None:
        """Simulated 0.14.0/v1 server (matching version, features=[], WriteBound UNIMPLEMENTED, legacy
        Write name-only): CLI `set` refuses in preflight with 0 Write and 0 WriteBound RPCs."""
        ecu_value = [20.0]

        def old_ping(req: Any, _to: Any) -> Any:
            return pb.PingReply(
                text=req.text,
                server_version="vehicle-sil control v1",
                vehicle_sil=__version__,
                run="R-old",
                features=[],
            )

        def legacy_write(req: Any, _to: Any) -> Any:
            ecu_value[0] = req.writes[0].value.d
            return pb.WriteReply(seq=1)

        def unimpl_write_bound(_req: Any, _to: Any) -> Any:
            raise _FakeRpcError(grpc.StatusCode.UNIMPLEMENTED, "Method not implemented!")

        for extra_args in ([], ["--json"]):
            stub = _FakeStub(run="R-old")
            stub.ping_handler = old_ping
            stub.Write = lambda req, timeout=None, s=stub: (  # type: ignore[method-assign]
                s.calls.append(("Write", req, timeout, s._current_run_meta())),
                legacy_write(req, timeout),
            )[1]
            stub.WriteBound = lambda req, timeout=None, s=stub: (  # type: ignore[method-assign]
                s.calls.append(("WriteBound", req, timeout, s._current_run_meta())),
                unimpl_write_bound(req, timeout),
            )[1]
            rc, out, err = self._run_cli(["set", "Engine", "v0=66.0", *extra_args], stub)
            self.assertEqual(rc, 1, (out, err))
            self.assertIn("bound-write-v1", err)
            self.assertIn("stage=preflight", err)
            self.assertIn("outcome=not-sent", err)
            if extra_args == ["--json"]:
                payload = json.loads(out)
                self.assertEqual(payload["error"]["stage"], "preflight")
                self.assertEqual(payload["error"]["outcome"], "not-sent")
                self.assertEqual(payload["error"]["code"], "UNIMPLEMENTED")
                self.assertEqual(payload["error"]["reason"], "unsupported-server")
            self.assertEqual([c[0] for c in stub.calls], ["Ping"])
            self.assertEqual(ecu_value[0], 20.0)


if __name__ == "__main__":
    unittest.main()
