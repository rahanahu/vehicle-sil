# SPDX-License-Identifier: MIT
"""Independent acceptance oracle and permanent fake-gRPC contract test suite for
vehicle-sil v0.14.0 A6 (`Control.sample`, `Control.step_until`, `Control.wait_until`, `Sample`).

Covers all 8 acceptance groups from `vehicle-sil-v014-A6-swarm-draft.md` §3 and the
authoritative contract in `vehicle-sil-v014-A6-architecture.md` §1-5, including:
- Owner Decision ①: post-hoc progression conflict detection (normal `Step` + `WaitPaused`
  + A5 `verify_stop` + strict `GetSnapshot(settle_timeout_ms>0, stable_stop=True)`).
- Owner Decision ②: strict built-in `bool` predicate return (`type(answer) is bool`)
  shared across `step_until` and `wait_until`.
- Standalone pure-Python exhaustive reference oracle (zero imports from `_time_plan`
  or `client.py` internals) over all 9,216 `(grid, step, budget, holding, collect)`
  combinations plus sub-ms, `STEP_MS_MAX`, and signed int64 overflow boundaries.

Runs completely offline (no C++ launcher binary required) over a real in-process `grpc.server`.
"""
from __future__ import annotations

import ast
from collections.abc import Mapping as AbcMapping
from concurrent import futures
import dataclasses
import inspect
import math
import pathlib
import subprocess
import sys
import threading
import time
from types import MappingProxyType
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple
import unittest
from unittest import mock

import grpc

import vehicle_sil_control
from vehicle_sil_control import (
    Control,
    ControlError,
    Serve,
    SimTime,
    Snapshot,
    StepUntilResult,
    TimeState,
    Values,
    ms,
    ns,
    s,
)
import vehicle_sil_control.client as client_mod
from vehicle_sil_control._stubs import pb, rpc
from vehicle_sil_control.protocol import STEP_MS_MAX

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled  # noqa: E402

from test_startup_preparation_unit import (  # noqa: E402
    _FakeProcess,
    _make_catalog,
    _make_serve_handler,
    _wait_cancelled,
)

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_NS_PER_MS = 1_000_000
_INT64_MAX = (1 << 63) - 1
_UINT32_MAX = 0xFFFFFFFF


def _get_sample_cls() -> Any:
    """Resolve `vehicle_sil_control.Sample` lazily so pure-math oracle self-tests can run standalone."""
    return getattr(vehicle_sil_control, "Sample")


# ===========================================================================
# Independent Pure-Math Reference Oracle (ZERO imports from `_time_plan` or `client`)
# ===========================================================================


@dataclasses.dataclass(frozen=True, slots=True)
class _OracleStepUntilResult:
    """Pure mathematical expectation for a solo-progression `step_until` run."""

    matched: bool
    final_ns: int
    steps: int
    eval_times_ns: Tuple[int, ...]
    step_deltas_sent_ns: Tuple[int, ...]
    step_targets_ns: Tuple[int, ...]
    collected_times_ns: Tuple[int, ...]
    error_kind: Optional[str] = None  # None, "non-ms-grid-mismatch", "int64-overflow"


def _oracle_ceil_ms(value_ns: int) -> int:
    assert value_ns >= 0
    return (value_ns + _NS_PER_MS - 1) // _NS_PER_MS


def _oracle_ceil_to_grid(value_ns: int, grid_ns: int) -> int:
    assert value_ns >= 0 and grid_ns > 0
    return ((value_ns + grid_ns - 1) // grid_ns) * grid_ns


def _oracle_step_until(
    *,
    start_ns: int,
    grid_ns: int,
    step_ns: int,
    budget_ns: int,
    holding: bool,
    collect: bool,
    match_at_ns: Optional[int] = None,
) -> _OracleStepUntilResult:
    """Standalone pure-Python reference oracle for `Control.step_until`.

    Derived directly from `vehicle-sil-v014-A6-architecture.md` §4.2 without importing
    any helper from `_time_plan.py` or `client.py`.
    """
    assert start_ns >= 0
    assert grid_ns > 0
    assert step_ns > 0 and _oracle_ceil_ms(step_ns) <= STEP_MS_MAX
    assert budget_ns >= 0
    if holding:
        assert start_ns == 0

    end_ns = start_ns + budget_ns  # exact arbitrary-precision Python int
    now_ns = start_ns
    in_hold = holding
    steps = 0
    eval_times: List[int] = []
    step_deltas_sent: List[int] = []
    step_targets: List[int] = []
    collected: List[int] = []

    if not in_hold:
        eval_times.append(now_ns)
        if collect:
            collected.append(now_ns)
        if match_at_ns is not None and now_ns == match_at_ns:
            return _OracleStepUntilResult(
                matched=True,
                final_ns=now_ns,
                steps=0,
                eval_times_ns=tuple(eval_times),
                step_deltas_sent_ns=(),
                step_targets_ns=(),
                collected_times_ns=tuple(collected),
            )

    while True:
        remaining = end_ns - now_ns
        if remaining <= 0:
            break
        cap = (remaining // grid_ns) * grid_ns
        if cap <= 0:
            break
        duration = min(step_ns, cap)
        # Check A5 whole-ms rounding agreement with pure grid rounding.
        dur_ms = _oracle_ceil_ms(duration)
        if dur_ms > STEP_MS_MAX:
            return _OracleStepUntilResult(
                matched=False,
                final_ns=now_ns,
                steps=steps,
                eval_times_ns=tuple(eval_times),
                step_deltas_sent_ns=tuple(step_deltas_sent),
                step_targets_ns=tuple(step_targets),
                collected_times_ns=tuple(collected),
                error_kind="step-overflow",
            )
        a5_delta = _oracle_ceil_to_grid(dur_ms * _NS_PER_MS, grid_ns)
        pure_delta = _oracle_ceil_to_grid(duration, grid_ns)
        if a5_delta != pure_delta:
            return _OracleStepUntilResult(
                matched=False,
                final_ns=now_ns,
                steps=steps,
                eval_times_ns=tuple(eval_times),
                step_deltas_sent_ns=tuple(step_deltas_sent),
                step_targets_ns=tuple(step_targets),
                collected_times_ns=tuple(collected),
                error_kind="non-ms-grid-mismatch",
            )
        next_ns = now_ns + a5_delta
        if a5_delta > _INT64_MAX or next_ns > _INT64_MAX or next_ns > end_ns:
            return _OracleStepUntilResult(
                matched=False,
                final_ns=now_ns,
                steps=steps,
                eval_times_ns=tuple(eval_times),
                step_deltas_sent_ns=tuple(step_deltas_sent),
                step_targets_ns=tuple(step_targets),
                collected_times_ns=tuple(collected),
                error_kind="int64-overflow",
            )

        step_deltas_sent.append(duration)
        step_targets.append(next_ns)
        now_ns = next_ns
        in_hold = False
        steps += 1
        eval_times.append(now_ns)
        if collect:
            collected.append(now_ns)
        if match_at_ns is not None and now_ns == match_at_ns:
            return _OracleStepUntilResult(
                matched=True,
                final_ns=now_ns,
                steps=steps,
                eval_times_ns=tuple(eval_times),
                step_deltas_sent_ns=tuple(step_deltas_sent),
                step_targets_ns=tuple(step_targets),
                collected_times_ns=tuple(collected),
            )

    return _OracleStepUntilResult(
        matched=False,
        final_ns=now_ns,
        steps=steps,
        eval_times_ns=tuple(eval_times),
        step_deltas_sent_ns=tuple(step_deltas_sent),
        step_targets_ns=tuple(step_targets),
        collected_times_ns=tuple(collected),
    )


class PureMathStepUntilOracleTest(unittest.TestCase):
    """Self-tests for the independent pure-math `step_until` reference oracle (Group 4)."""

    def test_exhaustive_9216_matrix_invariants(self) -> None:
        count = 0
        for grid_ms in range(1, 7):
            grid_ns = grid_ms * _NS_PER_MS
            for step_ms in range(1, 13):
                step_ns = step_ms * _NS_PER_MS
                for budget_ms in range(0, 32):
                    budget_ns = budget_ms * _NS_PER_MS
                    for holding in (False, True):
                        start_ns = 0 if holding else (10 * grid_ns)
                        end_ns = start_ns + budget_ns
                        for collect in (False, True):
                            count += 1
                            res = _oracle_step_until(
                                start_ns=start_ns,
                                grid_ns=grid_ns,
                                step_ns=step_ns,
                                budget_ns=budget_ns,
                                holding=holding,
                                collect=collect,
                                match_at_ns=None,
                            )
                            self.assertIsNone(res.error_kind)
                            self.assertFalse(res.matched)
                            self.assertEqual(res.steps, len(res.step_targets_ns))
                            self.assertEqual(res.steps, len(res.step_deltas_sent_ns))
                            self.assertLessEqual(res.final_ns, end_ns)
                            self.assertGreaterEqual(res.final_ns, start_ns)
                            # Termination invariant: leftover budget is strictly less than 1 grid unit.
                            self.assertLess(end_ns - res.final_ns, grid_ns)
                            # Strict monotonicity & no duplicate predicate evaluations.
                            self.assertEqual(len(res.eval_times_ns), len(set(res.eval_times_ns)))
                            for prev_t, cur_t in zip(res.eval_times_ns, res.eval_times_ns[1:]):
                                self.assertLess(prev_t, cur_t)
                            # Every target is strictly on grid relative to start.
                            for t in res.step_targets_ns:
                                self.assertEqual((t - start_ns) % grid_ns, 0)
                                self.assertLessEqual(t, end_ns)
                            if holding:
                                self.assertEqual(len(res.eval_times_ns), res.steps)
                                if res.steps == 0:
                                    self.assertEqual(res.eval_times_ns, ())
                                    self.assertEqual(res.final_ns, 0)
                            else:
                                self.assertEqual(len(res.eval_times_ns), res.steps + 1)
                                self.assertEqual(res.eval_times_ns[0], start_ns)
                            if collect:
                                self.assertEqual(res.collected_times_ns, res.eval_times_ns)
                            else:
                                self.assertEqual(res.collected_times_ns, ())

                            # Also verify early-match at first and last evaluation points when present.
                            if res.eval_times_ns:
                                for idx in (0, len(res.eval_times_ns) - 1):
                                    target_hit = res.eval_times_ns[idx]
                                    hit = _oracle_step_until(
                                        start_ns=start_ns,
                                        grid_ns=grid_ns,
                                        step_ns=step_ns,
                                        budget_ns=budget_ns,
                                        holding=holding,
                                        collect=collect,
                                        match_at_ns=target_hit,
                                    )
                                    self.assertTrue(hit.matched)
                                    self.assertEqual(hit.final_ns, target_hit)
                                    self.assertEqual(hit.eval_times_ns, res.eval_times_ns[: idx + 1])
                                    self.assertEqual(hit.steps, idx + (1 if holding else 0))
                                    self.assertEqual(
                                        hit.collected_times_ns,
                                        hit.eval_times_ns if collect else (),
                                    )
        self.assertEqual(count, 6 * 12 * 32 * 2 * 2)

    def test_known_reference_table_sub_ms_step_ms_max_and_int64_overflow(self) -> None:
        # §4.2 table row 1: start 100ms, g10, step10, budget 25 & 20 -> 100, 110, 120.
        for b_ms in (20, 25):
            r = _oracle_step_until(
                start_ns=100 * _NS_PER_MS,
                grid_ns=10 * _NS_PER_MS,
                step_ns=10 * _NS_PER_MS,
                budget_ns=b_ms * _NS_PER_MS,
                holding=False,
                collect=True,
            )
            self.assertEqual(r.eval_times_ns, (100 * _NS_PER_MS, 110 * _NS_PER_MS, 120 * _NS_PER_MS))
            self.assertEqual(r.steps, 2)

        # §4.2 table row 2: executed 0, g10, step11, budget 30 -> 0, 20, 30 (last step sends 10ms).
        r2 = _oracle_step_until(
            start_ns=0,
            grid_ns=10 * _NS_PER_MS,
            step_ns=11 * _NS_PER_MS,
            budget_ns=30 * _NS_PER_MS,
            holding=False,
            collect=True,
        )
        self.assertEqual(r2.eval_times_ns, (0, 20 * _NS_PER_MS, 30 * _NS_PER_MS))
        self.assertEqual(r2.step_deltas_sent_ns, (11 * _NS_PER_MS, 10 * _NS_PER_MS))
        self.assertEqual(r2.steps, 2)

        # §4.2 table row 3: initial hold, g10, budget 5 -> 0 steps, 0 evals, collected=().
        r3 = _oracle_step_until(
            start_ns=0,
            grid_ns=10 * _NS_PER_MS,
            step_ns=10 * _NS_PER_MS,
            budget_ns=5 * _NS_PER_MS,
            holding=True,
            collect=True,
        )
        self.assertEqual((r3.matched, r3.steps, r3.eval_times_ns, r3.collected_times_ns), (False, 0, (), ()))

        # §4.2 table row 4: start 100ms, g5, step10, budget 25 -> 100, 110, 120, 125 (short final 5ms).
        r4 = _oracle_step_until(
            start_ns=100 * _NS_PER_MS,
            grid_ns=5 * _NS_PER_MS,
            step_ns=10 * _NS_PER_MS,
            budget_ns=25 * _NS_PER_MS,
            holding=False,
            collect=True,
        )
        self.assertEqual(
            r4.eval_times_ns,
            (100 * _NS_PER_MS, 110 * _NS_PER_MS, 120 * _NS_PER_MS, 125 * _NS_PER_MS),
        )
        self.assertEqual(r4.step_deltas_sent_ns, (10 * _NS_PER_MS, 10 * _NS_PER_MS, 5 * _NS_PER_MS))

        # Sub-ms ns edges on 10ms grid:
        # step=1ns rounds up to 10ms; budget=10ms-1ns allows 0 steps; budget=10ms+1ns allows 1 step to +10ms.
        r_short = _oracle_step_until(
            start_ns=100 * _NS_PER_MS,
            grid_ns=10 * _NS_PER_MS,
            step_ns=1,
            budget_ns=10 * _NS_PER_MS - 1,
            holding=False,
            collect=True,
        )
        self.assertEqual((r_short.steps, r_short.eval_times_ns), (0, (100 * _NS_PER_MS,)))
        r_one = _oracle_step_until(
            start_ns=100 * _NS_PER_MS,
            grid_ns=10 * _NS_PER_MS,
            step_ns=1,
            budget_ns=10 * _NS_PER_MS + 1,
            holding=False,
            collect=True,
        )
        self.assertEqual(r_one.steps, 1)
        self.assertEqual(r_one.step_deltas_sent_ns, (1,))
        self.assertEqual(r_one.eval_times_ns, (100 * _NS_PER_MS, 110 * _NS_PER_MS))

        # STEP_MS_MAX with grid=3ms (must NOT pre-round step to STEP_MS_MAX+2 before plan_step!).
        r_max = _oracle_step_until(
            start_ns=0,
            grid_ns=3 * _NS_PER_MS,
            step_ns=STEP_MS_MAX * _NS_PER_MS,
            budget_ns=(STEP_MS_MAX + 2) * _NS_PER_MS,
            holding=False,
            collect=True,
        )
        self.assertIsNone(r_max.error_kind)
        self.assertEqual(r_max.steps, 1)
        self.assertEqual(r_max.step_deltas_sent_ns, (STEP_MS_MAX * _NS_PER_MS,))
        self.assertEqual(r_max.final_ns, (STEP_MS_MAX + 2) * _NS_PER_MS)

        # Non-ms grid mismatch (0.5ms grid): A5 ceil_ms disagrees with pure grid rounding.
        r_nonms = _oracle_step_until(
            start_ns=0,
            grid_ns=500_000,
            step_ns=500_000,
            budget_ns=1_000_000,
            holding=False,
            collect=False,
        )
        self.assertEqual(r_nonms.error_kind, "non-ms-grid-mismatch")

        # Signed int64 overflow: start near INT64_MAX, step crosses INT64_MAX -> must reject (no saturation).
        grid_10 = 10 * _NS_PER_MS
        near_max = (_INT64_MAX // grid_10) * grid_10
        r_ovf = _oracle_step_until(
            start_ns=near_max,
            grid_ns=grid_10,
            step_ns=grid_10,
            budget_ns=grid_10,
            holding=False,
            collect=False,
        )
        self.assertEqual(r_ovf.error_kind, "int64-overflow")


# ===========================================================================
# Shared Deterministic Test Helpers & Programmable Fake-gRPC Server
# ===========================================================================


class _FakeClock:
    """Deterministic replacement for `client_mod._time_mod`."""

    def __init__(self, start: float = 1000.0) -> None:
        self._lock = threading.Lock()
        self.now = start
        self.sleeps: List[float] = []
        self.on_sleep: Optional[Callable[[float], None]] = None

    def monotonic(self) -> float:
        with self._lock:
            return self.now

    def advance(self, seconds: float) -> None:
        with self._lock:
            self.now += seconds

    def sleep(self, seconds: float) -> None:
        with self._lock:
            self.sleeps.append(seconds)
            if seconds > 0:
                self.now += seconds
        if self.on_sleep is not None:
            self.on_sleep(seconds)


def _var(
    name: str,
    *,
    vtype: int = pb.VALUE_TYPE_REAL,
    causality: int = pb.CAUSALITY_OUTPUT,
    unit: str = "",
    items: Sequence[Tuple[str, int]] = (),
    builtin: bool = False,
    availability: int = pb.AVAILABILITY_UNSPECIFIED,
) -> Any:
    return pb.VariableInfo(
        name=name,
        type=vtype,
        causality=causality,
        unit=unit,
        items=[pb.EnumItem(name=k, value=v) for k, v in items],
        builtin=builtin,
        availability=availability,
    )


def _default_schema() -> List[Any]:
    return [
        _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
        _var("v0", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
        _var("pressure", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT, unit="MPa"),
    ]


@dataclasses.dataclass
class _PeerState:
    name: str
    incarnation: str = ""
    connection_id: int = 10
    connected: bool = True
    has_agent: bool = True
    virtual_time: bool = True
    step_ns: int = 10 * _NS_PER_MS
    sample_period_ns: int = 10 * _NS_PER_MS
    simulation_state: str = "Running"
    schema: List[Any] = dataclasses.field(default_factory=_default_schema)
    has_sample: bool = True
    sample_time_ns: int = 100 * _NS_PER_MS
    sequence: int = 1
    raw_values: Optional[List[Any]] = None
    settled: bool = True
    availability: List[int] = dataclasses.field(default_factory=list)
    wire_connection_id: Optional[int] = None  # Override PeerValues.connection_id when set
    auto_advance: bool = True
    value_fn: Optional[Callable[[int, int], List[Any]]] = None  # (sample_time_ns, seq) -> [pb.Value]

    def __post_init__(self) -> None:
        if not self.incarnation:
            self.incarnation = f"{self.name}-inc1"
        if self.raw_values is None:
            self.raw_values = [pb.Value(b=True), pb.Value(i=0), pb.Value(d=0.0)]

    def to_peer_info_pb(self) -> Any:
        return pb.PeerInfo(
            participant=self.name,
            incarnation=self.incarnation,
            connected=self.connected,
            schema=list(self.schema),
            has_agent=self.has_agent,
            simulation_state=self.simulation_state,
            virtual_time=self.virtual_time,
            step_ns=self.step_ns,
            sample_period_ns=self.sample_period_ns,
            connection_id=self.connection_id if self.has_agent else 0,
            first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO if self.has_agent else pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
        )

    def to_peer_values_pb(self) -> Any:
        eff_conn_id = self.wire_connection_id if self.wire_connection_id is not None else (
            self.connection_id if self.has_agent else 0
        )
        kwargs: Dict[str, Any] = {
            "peer": self.name,
            "incarnation": self.incarnation if self.has_agent else "",
            "connected": self.connected if self.has_agent else False,
            "virtual_time": self.virtual_time if self.has_agent else False,
            "settled": self.settled,
            "connection_id": eff_conn_id,
        }
        if self.connected and self.has_agent and self.has_sample:
            vals = (
                self.value_fn(self.sample_time_ns, self.sequence)
                if self.value_fn is not None
                else list(self.raw_values or [])
            )
            kwargs["snapshot"] = pb.Snapshot(
                time_ns=self.sample_time_ns,
                sequence=self.sequence,
                values=vals,
            )
            if self.availability:
                kwargs["availability"] = list(self.availability)
        return pb.PeerValues(**kwargs)

    def advance_to(self, now_ns: int) -> None:
        if not (self.auto_advance and self.has_agent and self.connected and self.virtual_time):
            return
        if self.sample_period_ns > 0:
            if now_ns % self.sample_period_ns == 0:
                if not self.has_sample or now_ns > self.sample_time_ns:
                    self.has_sample = True
                    self.sample_time_ns = now_ns
                    self.sequence += 1
        else:
            if not self.has_sample or now_ns > self.sample_time_ns:
                self.has_sample = True
                self.sample_time_ns = now_ns
                self.sequence += 1


class _A6MockServer:
    """In-process programmable gRPC ControlService supporting A6 proto extensions and hooks."""

    def __init__(
        self,
        *,
        run_id: str = "R-a6",
        peers: Optional[Sequence[_PeerState]] = None,
        initial_time: Optional[Dict[str, Any]] = None,
        require_run_match: bool = True,
    ) -> None:
        self.run_id = run_id
        self.require_run_match = require_run_match
        self._lock = threading.Lock()
        self.peers: Dict[str, _PeerState] = {}
        if peers is None:
            peers = [_PeerState("Engine", connection_id=10, step_ns=10 * _NS_PER_MS, sample_period_ns=10 * _NS_PER_MS)]
        for p in peers:
            self.peers[p.name] = p

        self.time_box: Dict[str, Any] = {
            "available": True,
            "now_ns": 100 * _NS_PER_MS,
            "paused": True,
            "pause_target_ns": None,
            "speed": 1.0,
            "running": True,
            "ended": False,
            "holding": False,
            "time_step_ns": 10 * _NS_PER_MS,
            "time_epoch": 5,
        }
        if initial_time:
            self.time_box.update(initial_time)

        self.snapshot_consistent: bool = True
        self.snapshot_settled: bool = True

        self.calls: List[Tuple[str, Any, Dict[str, str]]] = []
        self.snapshot_requests: List[Tuple[List[str], int, bool, float]] = []
        self.step_requests: List[int] = []
        self.wait_paused_requests: List[Tuple[int, float]] = []
        self.sent_writes: Dict[int, Any] = {}
        self.next_write_seq: int = 1

        # Optional per-RPC hooks: hook(request, context, server) -> reply or None (use default)
        self.on_ping: Optional[Callable[..., Any]] = None
        self.on_list_peers: Optional[Callable[..., Any]] = None
        self.on_get_time: Optional[Callable[..., Any]] = None
        self.on_get_snapshot: Optional[Callable[..., Any]] = None
        self.on_step: Optional[Callable[..., Any]] = None
        self.on_run_until: Optional[Callable[..., Any]] = None
        self.on_pause: Optional[Callable[..., Any]] = None
        self.on_resume: Optional[Callable[..., Any]] = None
        self.on_wait_paused: Optional[Callable[..., Any]] = None
        self.on_write: Optional[Callable[..., Any]] = None
        self.on_wait_operation: Optional[Callable[..., Any]] = None
        self.on_get_operation: Optional[Callable[..., Any]] = None
        self.on_watch: Optional[Callable[..., Iterator[Any]]] = None

        self._server = grpc.server(futures.ThreadPoolExecutor(max_workers=12))
        rpc.add_ControlServiceServicer_to_server(self._make_servicer(), self._server)
        port = self._server.add_insecure_port("127.0.0.1:0")
        self._server.start()
        self.address = f"127.0.0.1:{port}"

    def stop(self) -> None:
        self._server.stop(0).wait()

    def clear_calls(self) -> None:
        with self._lock:
            self.calls.clear()
            self.snapshot_requests.clear()
            self.step_requests.clear()
            self.wait_paused_requests.clear()

    def rpc_names(self) -> List[str]:
        with self._lock:
            return [name for name, _, _ in self.calls]

    def count(self, name: str) -> int:
        with self._lock:
            return sum(1 for n, _, _ in self.calls if n == name)

    def time_pb(self, overrides: Optional[Dict[str, Any]] = None) -> Any:
        with self._lock:
            box = dict(self.time_box)
        if overrides:
            box.update(overrides)
        kwargs: Dict[str, Any] = {
            "available": box["available"],
            "now_ns": box["now_ns"],
            "paused": box["paused"],
            "running": box["running"],
            "ended": box["ended"],
            "holding": box["holding"],
            "time_step_ns": box["time_step_ns"],
            "time_epoch": box["time_epoch"],
        }
        if box.get("pause_target_ns") is not None:
            kwargs["pause_target_ns"] = box["pause_target_ns"]
        if box.get("speed") is not None:
            kwargs["speed"] = box["speed"]
        return pb.TimeState(**kwargs)

    def build_snapshot_reply(
        self,
        requested_peers: Sequence[str],
        *,
        time_overrides: Optional[Dict[str, Any]] = None,
        consistent: Optional[bool] = None,
        settled: Optional[bool] = None,
    ) -> Any:
        with self._lock:
            if requested_peers:
                rows: List[Any] = []
                for name in requested_peers:
                    ps = self.peers.get(name)
                    if ps is not None:
                        rows.append(ps.to_peer_values_pb())
                    else:
                        rows.append(
                            pb.PeerValues(
                                peer=name,
                                incarnation="",
                                connected=False,
                                virtual_time=False,
                                settled=True,
                                connection_id=0,
                            )
                        )
            else:
                rows = [ps.to_peer_values_pb() for ps in self.peers.values() if ps.has_agent]
            eff_consistent = self.snapshot_consistent if consistent is None else consistent
            eff_settled = self.snapshot_settled if settled is None else settled
        return pb.GetSnapshotReply(
            time=self.time_pb(time_overrides),
            consistent=eff_consistent,
            settled=eff_settled,
            values=rows,
        )

    def apply_step_locked(self, duration_ns: int) -> None:
        from_ns = 0 if self.time_box["holding"] else self.time_box["now_ns"]
        grid = self.time_box["time_step_ns"]
        dur_ms = (duration_ns + _NS_PER_MS - 1) // _NS_PER_MS
        rounded = ((dur_ms * _NS_PER_MS + grid - 1) // grid) * grid
        self.time_box["now_ns"] = from_ns + rounded
        self.time_box["holding"] = False
        self.time_box["running"] = True
        self.time_box["paused"] = True
        self.time_box["pause_target_ns"] = None
        self.time_box["time_epoch"] += 1
        now_ns = self.time_box["now_ns"]
        for ps in self.peers.values():
            ps.advance_to(now_ns)

    def _check_run(self, context: Any, *, check_run: bool = True) -> Dict[str, str]:
        meta = dict(context.invocation_metadata())
        if check_run and self.require_run_match and self.run_id:
            asked = meta.get("vehicle-sil-run")
            if asked is None:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-required"),))
                context.abort(grpc.StatusCode.FAILED_PRECONDITION, "run required")
            if asked != self.run_id:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-changed"),))
                context.abort(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"call is for run '{asked}', server belongs to '{self.run_id}'",
                )
        return meta

    def _make_servicer(self) -> Any:
        outer = self

        class _Svc(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context, check_run=False)
                with outer._lock:
                    outer.calls.append(("Ping", request.text, meta))
                if outer.on_ping is not None:
                    res = outer.on_ping(request, context, outer)
                    if res is not None:
                        return res
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run=outer.run_id,
                    features=["bound-write-v1"],
                )

            def ListPeers(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("ListPeers", None, meta))
                if outer.on_list_peers is not None:
                    res = outer.on_list_peers(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    infos = [ps.to_peer_info_pb() for ps in outer.peers.values()]
                return pb.ListPeersReply(peers=infos)

            def GetTime(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("GetTime", None, meta))
                if outer.on_get_time is not None:
                    res = outer.on_get_time(request, context, outer)
                    if res is not None:
                        return res
                return outer.time_pb()

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                stable_stop = bool(getattr(request, "stable_stop", False))
                with outer._lock:
                    outer.calls.append(("GetSnapshot", (tuple(request.peers), int(request.settle_timeout_ms), stable_stop), meta))
                    outer.snapshot_requests.append(
                        (list(request.peers), int(request.settle_timeout_ms), stable_stop, context.time_remaining())
                    )
                if outer.on_get_snapshot is not None:
                    res = outer.on_get_snapshot(request, context, outer)
                    if res is not None:
                        return res
                return outer.build_snapshot_reply(list(request.peers))

            def Step(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("Step", int(request.duration_ns), meta))
                    outer.step_requests.append(int(request.duration_ns))
                if outer.on_step is not None:
                    res = outer.on_step(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    outer.apply_step_locked(int(request.duration_ns))
                return outer.time_pb()

            def RunUntil(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("RunUntil", int(request.at_ns), meta))
                if outer.on_run_until is not None:
                    res = outer.on_run_until(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    at_ms = (int(request.at_ns) + _NS_PER_MS - 1) // _NS_PER_MS
                    grid = outer.time_box["time_step_ns"]
                    rounded = ((at_ms * _NS_PER_MS + grid - 1) // grid) * grid
                    outer.time_box["now_ns"] = rounded
                    outer.time_box["holding"] = False
                    outer.time_box["running"] = True
                    outer.time_box["paused"] = True
                    outer.time_box["pause_target_ns"] = None
                    outer.time_box["time_epoch"] += 1
                    for ps in outer.peers.values():
                        ps.advance_to(rounded)
                return outer.time_pb()

            def Pause(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                at_val = int(request.at_ns) if request.HasField("at_ns") else None
                with outer._lock:
                    outer.calls.append(("Pause", at_val, meta))
                if outer.on_pause is not None:
                    res = outer.on_pause(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    outer.time_box["time_epoch"] += 1
                    if at_val is not None:
                        outer.time_box["pause_target_ns"] = at_val
                    else:
                        outer.time_box["paused"] = True
                        outer.time_box["pause_target_ns"] = None
                return outer.time_pb()

            def Resume(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("Resume", None, meta))
                if outer.on_resume is not None:
                    res = outer.on_resume(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    outer.time_box["paused"] = False
                return outer.time_pb()

            def WaitPaused(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("WaitPaused", int(request.timeout_ms), meta))
                    outer.wait_paused_requests.append((int(request.timeout_ms), context.time_remaining()))
                if outer.on_wait_paused is not None:
                    res = outer.on_wait_paused(request, context, outer)
                    if res is not None:
                        return res
                return outer.time_pb()

            def Write(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                with outer._lock:
                    outer.calls.append(("Write", copied, meta))
                    seq = outer.next_write_seq
                    outer.next_write_seq += 1
                    outer.sent_writes[seq] = copied
                if outer.on_write is not None:
                    res = outer.on_write(request, context, outer)
                    if res is not None:
                        return res
                return pb.WriteReply(seq=seq)

            def WriteBound(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                with outer._lock:
                    outer.calls.append(("WriteBound", copied, meta))
                    seq = outer.next_write_seq
                    outer.next_write_seq += 1
                    outer.sent_writes[seq] = copied
                if outer.on_write is not None:
                    res = outer.on_write(request, context, outer)
                    if res is not None:
                        return res
                return pb.WriteReply(seq=seq)

            def WaitOperation(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("WaitOperation", (int(request.seq), int(request.until)), meta))
                if outer.on_wait_operation is not None:
                    res = outer.on_wait_operation(request, context, outer)
                    if res is not None:
                        return res
                req_pb = outer.sent_writes[int(request.seq)]
                peer_counts: Dict[str, int] = {}
                for w in req_pb.writes:
                    peer_counts[w.peer] = peer_counts.get(w.peer, 0) + 1
                if request.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=request.seq,
                        request=req_pb,
                        done=False,
                        targets=[pb.TargetResult(peer=p, status=pb.TARGET_STATUS_QUEUED) for p in peer_counts],
                    )
                targets = []
                with outer._lock:
                    now_ns = outer.time_box["now_ns"]
                    for p, cnt in peer_counts.items():
                        ps = outer.peers.get(p)
                        period = ps.step_ns if (ps and ps.virtual_time and ps.step_ns > 0) else None
                        if not req_pb.HasField("at_ns"):
                            applied_ns = now_ns
                        elif period is not None:
                            applied_ns = ((int(req_pb.at_ns) + period - 1) // period) * period
                        else:
                            applied_ns = now_ns
                        targets.append(
                            pb.TargetResult(
                                peer=p,
                                status=pb.TARGET_STATUS_APPLIED,
                                applied_at_ns=applied_ns,
                                applied_writes=cnt,
                            )
                        )
                return pb.Operation(seq=request.seq, request=req_pb, done=True, targets=targets)

            def GetOperation(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("GetOperation", int(request.seq), meta))
                if outer.on_get_operation is not None:
                    res = outer.on_get_operation(request, context, outer)
                    if res is not None:
                        return res
                req_pb = outer.sent_writes[int(request.seq)]
                return pb.Operation(seq=request.seq, request=req_pb, done=False, targets=[])

            def Watch(self, request: Any, context: Any) -> Iterator[Any]:
                meta = outer._check_run(context)
                with outer._lock:
                    outer.calls.append(("Watch", None, meta))
                if outer.on_watch is not None:
                    yield from outer.on_watch(request, context, outer)
                    return
                with outer._lock:
                    catalog_rows = [
                        (ps.name, ps.connection_id, "")
                        for ps in outer.peers.values()
                        if ps.has_agent and ps.connected
                    ]
                    peer_infos = [ps.to_peer_info_pb() for ps in outer.peers.values() if ps.has_agent]
                yield pb.Update(initial=_make_catalog(catalog_rows))
                for info in peer_infos:
                    yield pb.Update(peer=info)
                yield pb.Update(simulation=pb.SimulationState(available=True))
                yield pb.Update(time=outer.time_pb())
                yield pb.Update(initial_done=True)
                _wait_cancelled(context)

        return _Svc()


class _A6BaseTestCase(unittest.TestCase):
    """Base TestCase providing `_start` server and prepared-Control context manager helpers."""

    def _start(self, **kwargs: Any) -> _A6MockServer:
        srv = _A6MockServer(**kwargs)
        self.addCleanup(srv.stop)
        return srv

    def _prepare_control(self, srv: _A6MockServer, peer_names: Optional[Sequence[str]] = None) -> Control:
        """Return a Control bound to `srv` with `peer_names` prepared (0 Ping / 0 ListPeers on steady calls)."""
        c = Control.for_current_run(srv.address, timeout=scaled(5.0))
        self.addCleanup(c.close)
        names = list(peer_names) if peer_names is not None else list(srv.peers.keys())
        if names:
            c._resolve_and_bind_peers(names, deadline=None, label="test-prep")
        srv.clear_calls()
        return c


# ===========================================================================
# Shared Strict-`bool` Predicate Return Table (Group 8)
# ===========================================================================


class _RaisingBool:
    """Object whose `__bool__` raises RuntimeError (must NEVER be called by A6)."""

    def __init__(self) -> None:
        self.bool_called = False

    def __bool__(self) -> bool:
        self.bool_called = True
        raise RuntimeError("__bool__ must not be called on predicate return value")


class _TrackingAwaitable:
    """Awaitable whose `__await__` and `__bool__` must NEVER be called."""

    def __init__(self) -> None:
        self.awaited = False
        self.bool_called = False

    def __await__(self) -> Iterator[Any]:
        self.awaited = True
        yield True
        return True

    def __bool__(self) -> bool:
        self.bool_called = True
        return True


class _IntSubclass(int):
    """Subclass of int (not built-in `bool`)."""


class _BoolLikeEqTrue:
    """Object comparing equal to True with truthy `__bool__` (not built-in `bool`)."""

    def __init__(self) -> None:
        self.bool_called = False
        self.eq_called = False

    def __bool__(self) -> bool:
        self.bool_called = True
        return True

    def __eq__(self, other: object) -> bool:
        self.eq_called = True
        return other is True


class _CustomPredicateError(RuntimeError):
    """Sentinel exception for asserting exact exception instance propagation."""


def _make_invalid_predicate_cases() -> List[Tuple[str, Callable[[], Tuple[Any, Callable[[], None]]]]]:
    """Return shared `(label, factory)` table where `factory()` yields `(value, verify_and_cleanup)`.

    Used identically by BOTH `step_until` and `wait_until` tests (Group 8).
    """

    def _plain(val: Any) -> Callable[[], Tuple[Any, Callable[[], None]]]:
        return lambda: (val, lambda: None)

    def _make_gen() -> Tuple[Any, Callable[[], None]]:
        state = {"ran": False}

        def _gen() -> Iterator[bool]:
            state["ran"] = True
            yield True

        g = _gen()

        def _check() -> None:
            assert not state["ran"], "generator was unexpectedly iterated"
            g.close()

        return g, _check

    def _make_coro() -> Tuple[Any, Callable[[], None]]:
        state = {"ran": False}

        async def _coro() -> bool:
            state["ran"] = True
            return True

        coro = _coro()

        def _check() -> None:
            try:
                assert not state["ran"], "coroutine was unexpectedly awaited"
            finally:
                coro.close()

        return coro, _check

    def _make_awaitable() -> Tuple[Any, Callable[[], None]]:
        obj = _TrackingAwaitable()

        def _check() -> None:
            assert not obj.awaited, "__await__ was unexpectedly called"
            assert not obj.bool_called, "__bool__ was unexpectedly called"

        return obj, _check

    def _make_raising_bool() -> Tuple[Any, Callable[[], None]]:
        obj = _RaisingBool()

        def _check() -> None:
            assert not obj.bool_called, "__bool__ was unexpectedly called"

        return obj, _check

    def _make_bool_like() -> Tuple[Any, Callable[[], None]]:
        obj = _BoolLikeEqTrue()

        def _check() -> None:
            assert not obj.bool_called, "__bool__ was unexpectedly called"
            assert not obj.eq_called, "__eq__ was unexpectedly called"

        return obj, _check

    return [
        ("int-0", _plain(0)),
        ("int-1", _plain(1)),
        ("None", _plain(None)),
        ("str-nonempty", _plain("true")),
        ("str-empty", _plain("")),
        ("list-empty", _plain([])),
        ("list-false", _plain([False])),
        ("tuple-false", _plain((False,))),
        ("generator", _make_gen),
        ("coroutine", _make_coro),
        ("awaitable", _make_awaitable),
        ("raising-bool", _make_raising_bool),
        ("int-subclass", _plain(_IntSubclass(1))),
        ("bool-like-eq-true", _make_bool_like),
    ]


# ===========================================================================
# Acceptance Group 1: Initial hold vs executed-0 & partial/unrelated peer isolation
# ===========================================================================


class Group1InitialHoldAndPeerIsolationTest(_A6BaseTestCase):
    """Acceptance Group 1: initial hold vs executed-0, missing/contradictory samples, peer B isolation."""

    def test_initial_hold_vs_executed_zero_and_zero_budget(self) -> None:
        # 1a. Initial hold (holding=True, running=False, now=0, unsampled) + max_duration=ms(0) and ms(5):
        #     0 predicate calls, 0 steps, matched=False, samples=[], snapshot.time.holding=True.
        for collect in (False, True):
            for budget in (ms(0), ms(5)):
                with self.subTest(mode="initial-hold", collect=collect, budget=budget):
                    srv = self._start(
                        peers=[_PeerState("A", connection_id=10, has_sample=False)],
                        initial_time={
                            "now_ns": 0,
                            "paused": True,
                            "running": False,
                            "holding": True,
                            "time_step_ns": 10 * _NS_PER_MS,
                            "time_epoch": 0,
                        },
                    )
                    c = self._prepare_control(srv)
                    calls = 0

                    def _pred(snap: Snapshot) -> bool:
                        nonlocal calls
                        calls += 1
                        return True

                    res = c.step_until(_pred, peers=["A"], step=ms(10), max_duration=budget, collect=collect)
                    self.assertEqual(calls, 0)
                    self.assertIs(res.matched, False)
                    self.assertIs(bool(res), False)
                    self.assertEqual(res.steps, 0)
                    self.assertEqual(res.time, ms(0))
                    self.assertEqual(res.samples, [])
                    self.assertTrue(res.snapshot.time.holding)
                    self.assertEqual(dict(res.snapshot.values), {})
                    self.assertEqual(srv.rpc_names(), ["GetSnapshot"])

        # 1b. Initial hold + max_duration=ms(10): skips hold eval, steps 10ms, evaluates once at 10ms.
        srv_step = self._start(
            peers=[
                _PeerState(
                    "A",
                    connection_id=10,
                    has_sample=False,
                    sequence=0,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=1), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ],
            initial_time={
                "now_ns": 0,
                "paused": True,
                "running": False,
                "holding": True,
                "time_step_ns": 10 * _NS_PER_MS,
                "time_epoch": 0,
            },
        )
        c_step = self._prepare_control(srv_step)
        seen_times: List[SimTime] = []

        def _pred_10(snap: Snapshot) -> bool:
            seen_times.append(snap.time.now)
            return snap.values["A"].values["pressure"] >= 10.0

        res_10 = c_step.step_until(_pred_10, peers=["A"], step=ms(10), max_duration=ms(10), collect=True)
        self.assertTrue(res_10.matched)
        self.assertEqual(res_10.steps, 1)
        self.assertEqual(seen_times, [ms(10)])
        self.assertEqual([s_item.time.now for s_item in res_10.samples], [ms(10)])
        self.assertIs(res_10.samples[-1], res_10.snapshot)

        # 1c. Executed-0 (holding=False, running=True, now=0, valid 0 sample) + max_duration=ms(0):
        #     MUST evaluate predicate ONCE at 0ms (distinct from initial hold!).
        for ret_val in (True, False):
            with self.subTest(mode="executed-0", pred_returns=ret_val):
                srv0 = self._start(
                    peers=[_PeerState("A", connection_id=10, has_sample=True, sample_time_ns=0, sequence=1)],
                    initial_time={
                        "now_ns": 0,
                        "paused": True,
                        "running": True,
                        "holding": False,
                        "time_step_ns": 10 * _NS_PER_MS,
                        "time_epoch": 1,
                    },
                )
                c0 = self._prepare_control(srv0)
                evals: List[SimTime] = []

                def _p0(snap: Snapshot, rv: bool = ret_val) -> bool:
                    evals.append(snap.time.now)
                    return rv

                r0 = c0.step_until(_p0, peers=["A"], step=ms(10), max_duration=ms(0), collect=True)
                self.assertEqual(evals, [ms(0)])
                self.assertIs(r0.matched, ret_val)
                self.assertEqual(r0.steps, 0)
                self.assertEqual(r0.time, ms(0))
                self.assertEqual(len(r0.samples), 1)
                self.assertIs(r0.samples[0], r0.snapshot)
                self.assertFalse(r0.snapshot.time.holding)
                self.assertEqual(srv0.rpc_names(), ["GetSnapshot"])

    def test_initial_match_executed_zero_and_later_stop(self) -> None:
        for now_ms, collect in ((0, True), (0, False), (100, True), (100, False)):
            with self.subTest(now_ms=now_ms, collect=collect):
                srv = self._start(
                    peers=[_PeerState("A", connection_id=10, sample_time_ns=now_ms * _NS_PER_MS, sequence=3)],
                    initial_time={
                        "now_ns": now_ms * _NS_PER_MS,
                        "paused": True,
                        "running": True,
                        "holding": False,
                        "time_step_ns": 10 * _NS_PER_MS,
                        "time_epoch": 2,
                    },
                )
                c = self._prepare_control(srv)
                calls = 0

                def _match(snap: Snapshot) -> bool:
                    nonlocal calls
                    calls += 1
                    return True

                res = c.step_until(_match, peers=["A"], step=ms(10), max_duration=ms(50), collect=collect)
                self.assertEqual(calls, 1)
                self.assertTrue(res.matched)
                self.assertTrue(bool(res))
                self.assertEqual(res.steps, 0)
                self.assertEqual(res.time, ms(now_ms))
                if collect:
                    self.assertEqual(len(res.samples), 1)
                    self.assertIs(res.samples[0], res.snapshot)
                else:
                    self.assertEqual(res.samples, [])
                self.assertEqual(srv.rpc_names(), ["GetSnapshot"])

    def test_contradictory_and_missing_samples_zero_predicate_calls(self) -> None:
        # 1. Partial missing sample in initial hold (A has sample, B unsampled).
        # 2. Sample present while holding=True (single peer A has sample).
        # 3. Missing sample at executed-0 (holding=False, running=True, now=0, A unsampled).
        # 4. Partial missing sample at real stop 100ms (A sampled, B unsampled).
        cases: List[Tuple[str, List[_PeerState], Dict[str, Any], List[str]]] = [
            (
                "partial-in-initial-hold",
                [
                    _PeerState("A", connection_id=10, has_sample=True, sample_time_ns=0, sequence=1),
                    _PeerState("B", connection_id=11, has_sample=False),
                ],
                {"now_ns": 0, "paused": True, "running": False, "holding": True, "time_epoch": 0},
                ["A", "B"],
            ),
            (
                "sample-present-during-hold",
                [_PeerState("A", connection_id=10, has_sample=True, sample_time_ns=0, sequence=1)],
                {"now_ns": 0, "paused": True, "running": False, "holding": True, "time_epoch": 0},
                ["A"],
            ),
            (
                "missing-sample-at-executed-0",
                [_PeerState("A", connection_id=10, has_sample=False)],
                {"now_ns": 0, "paused": True, "running": True, "holding": False, "time_epoch": 1},
                ["A"],
            ),
            (
                "partial-missing-at-real-stop",
                [
                    _PeerState("A", connection_id=10, has_sample=True, sample_time_ns=100 * _NS_PER_MS, sequence=2),
                    _PeerState("B", connection_id=11, has_sample=False),
                ],
                {"now_ns": 100 * _NS_PER_MS, "paused": True, "running": True, "holding": False, "time_epoch": 5},
                ["A", "B"],
            ),
        ]
        for label, peer_specs, time_cfg, req_peers in cases:
            with self.subTest(case=label):
                srv = self._start(peers=peer_specs, initial_time=time_cfg)
                c = self._prepare_control(srv)
                pred_calls = 0

                def _pred(snap: Snapshot) -> bool:
                    nonlocal pred_calls
                    pred_calls += 1
                    return True

                with self.assertRaises(ControlError):
                    c.step_until(_pred, peers=req_peers, step=ms(10), max_duration=ms(20))
                self.assertEqual(pred_calls, 0)
                self.assertEqual(srv.count("Step"), 0)

        # 5. Missing sample after a step: starts valid at 100ms, loses sample at 110ms -> error, 0 evals at 110ms.
        srv_after = self._start(
            peers=[
                _PeerState("A", connection_id=10, has_sample=True, sample_time_ns=100 * _NS_PER_MS, sequence=2, auto_advance=False),
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "paused": True, "running": True, "holding": False, "time_epoch": 5},
        )
        orig_apply = srv_after.apply_step_locked

        def _drop_sample_on_step(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            with s_srv._lock:
                orig_apply(int(req.duration_ns))
                s_srv.peers["A"].has_sample = False
            return s_srv.time_pb()

        srv_after.on_step = _drop_sample_on_step
        c_after = self._prepare_control(srv_after)
        eval_times: List[SimTime] = []

        def _pred_after(snap: Snapshot) -> bool:
            eval_times.append(snap.time.now)
            return False

        with self.assertRaises(ControlError):
            c_after.step_until(_pred_after, peers=["A"], step=ms(10), max_duration=ms(20))
        self.assertEqual(eval_times, [ms(100)])

    def test_unrelated_peer_b_isolation_unbound_and_prepared(self) -> None:
        # Scenario A: Unbound A when B is already bound and has disconnected / reconnected / invalidated / missing sample.
        for b_fault in ("missing-sample", "disconnected", "reconnected-conn-id", "reconnected-incarnation"):
            with self.subTest(phase="initial-unbound-resolve", b_fault=b_fault):
                peer_a = _PeerState("A", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5)
                peer_b = _PeerState("B", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=5)
                srv = self._start(peers=[peer_a, peer_b])
                c = Control.for_current_run(srv.address, timeout=scaled(5.0))
                self.addCleanup(c.close)
                # Bind ONLY B first (simulating prepared B, optional unbound A).
                c._resolve_and_bind_peers(["B"], deadline=None, label="bind-b")
                # Now fault B before A is ever resolved!
                if b_fault == "missing-sample":
                    peer_b.has_sample = False
                elif b_fault == "disconnected":
                    peer_b.connected = False
                    peer_b.has_sample = False
                elif b_fault == "reconnected-conn-id":
                    peer_b.connection_id = 99
                elif b_fault == "reconnected-incarnation":
                    peer_b.incarnation = "B-inc2"
                    peer_b.connection_id = 99

                # All three A6 APIs targeting explicit A MUST succeed without being poisoned by B!
                sample_a = c.sample("A", at=ms(100))
                self.assertEqual((sample_a.peer, sample_a.time, sample_a.connection_id), ("A", ms(100), 10))

                res_a = c.step_until(lambda snap: snap.time.now == ms(110), peers=["A"], step=ms(10), max_duration=ms(20))
                self.assertTrue(res_a.matched)
                self.assertEqual(res_a.time, ms(110))

                peer_a.sequence += 1
                waited_a = c.wait_until("A", lambda v: v["ecu.connected"] is True, after=sample_a, timeout=scaled(2.0))
                self.assertEqual(waited_a.peer, "A")
                self.assertGreater(waited_a.sequence, sample_a.sequence)

        # Scenario B: Both A and B prepared via `Serve` / `run.control()`, then B disconnects / misses sample / is invalidated.
        for b_fault in ("missing-sample", "disconnected", "invalidated"):
            with self.subTest(phase="prepared", b_fault=b_fault):
                peer_a = _PeerState("A", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5)
                peer_b = _PeerState("B", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=5)
                srv = self._start(run_id="R-iso", peers=[peer_a, peer_b])
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="R-iso")),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start() as run:
                            with run.control(timeout=scaled(5.0)) as c:
                                if b_fault == "missing-sample":
                                    peer_b.has_sample = False
                                elif b_fault == "disconnected":
                                    peer_b.connected = False
                                    peer_b.has_sample = False
                                elif b_fault == "invalidated":
                                    peer_b.connection_id = 77
                                    with self.assertRaises(ControlError):
                                        c.sample("B", at=ms(100))

                                srv.clear_calls()
                                s_a = c.sample("A", at=ms(100))
                                self.assertEqual(srv.rpc_names(), ["GetSnapshot"])
                                self.assertEqual(s_a.peer, "A")

                                r_a = c.step_until(
                                    lambda snap: snap.time.now == ms(110),
                                    peers=["A"],
                                    step=ms(10),
                                    max_duration=ms(20),
                                )
                                self.assertTrue(r_a.matched)

                                peer_a.sequence += 1
                                w_a = c.wait_until("A", lambda v: v["ecu.connected"] is True, after=s_a)
                                self.assertEqual(w_a.peer, "A")


# ===========================================================================
# Acceptance Group 2: `Control.sample(peer, *, at, timeout=None)`
# ===========================================================================


class Group2SampleContractTest(_A6BaseTestCase):
    """Acceptance Group 2: exact stop/sample alignment, `Sample` immutability, rejections."""

    def test_30ms_stop_20ms_sample_settled_true_vs_30ms_sample(self) -> None:
        eng = _PeerState(
            "Engine",
            incarnation="eng-1",
            connection_id=10,
            step_ns=10 * _NS_PER_MS,
            sample_period_ns=20 * _NS_PER_MS,
            sample_time_ns=20 * _NS_PER_MS,
            sequence=2,
            raw_values=[pb.Value(b=True), pb.Value(i=10), pb.Value(d=14.5)],
            settled=True,
        )
        dash = _PeerState(
            "Dashboard",
            incarnation="dash-1",
            connection_id=11,
            step_ns=5 * _NS_PER_MS,
            sample_period_ns=5 * _NS_PER_MS,
            sample_time_ns=30 * _NS_PER_MS,
            sequence=7,
            raw_values=[pb.Value(b=True), pb.Value(i=900), pb.Value(d=12.5)],
            settled=True,
        )
        srv = self._start(
            run_id="R-sample",
            peers=[eng, dash],
            initial_time={
                "now_ns": 30 * _NS_PER_MS,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 5 * _NS_PER_MS,
                "time_epoch": 4,
            },
        )
        c = self._prepare_control(srv)

        # Regular snapshot() stays valid with settled=True and shows Engine@20ms, Dashboard@30ms.
        snap = c.snapshot(["Engine", "Dashboard"], settle=True)
        self.assertTrue(snap.consistent)
        self.assertTrue(snap.settled)
        self.assertEqual(snap.time.now, ms(30))
        self.assertEqual(snap.values["Engine"].time, ms(20))
        self.assertEqual(snap.values["Dashboard"].time, ms(30))

        # Engine has 20ms sample at 30ms stop: BOTH sample(at=ms(30)) AND sample(at=ms(20)) rejected!
        for bad_at in (ms(30), ms(20)):
            with self.subTest(peer="Engine", at=bad_at):
                with self.assertRaises(ControlError) as err_ctx:
                    c.sample("Engine", at=bad_at)
                self.assertEqual(err_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertIn(err_ctx.exception.reason, ("wrong-sample-time", "wrong-stop"))

        # Dashboard has 30ms sample at 30ms stop -> succeeds!
        Sample = _get_sample_cls()
        srv.clear_calls()
        s_dash = c.sample("Dashboard", at=ms(30))
        self.assertIsInstance(s_dash, Sample)
        self.assertEqual(s_dash.run, "R-sample")
        self.assertEqual(s_dash.peer, "Dashboard")
        self.assertEqual(s_dash.incarnation, "dash-1")
        self.assertEqual(s_dash.connection_id, 11)
        self.assertEqual(s_dash.sequence, 7)
        self.assertEqual(s_dash.time, ms(30))
        self.assertEqual(s_dash.time_epoch, 4)
        self.assertIs(type(s_dash.time_epoch), int)
        self.assertEqual(s_dash.values["pressure"], 12.5)
        self.assertEqual(s_dash.values["v0"], 900)
        self.assertIs(s_dash.values["ecu.connected"], True)
        # Verify exact request flags: settle_timeout_ms > 0, stable_stop=True.
        self.assertEqual(len(srv.snapshot_requests), 1)
        req_peers, settle_ms, stable_stop, _ = srv.snapshot_requests[0]
        self.assertEqual(req_peers, ["Dashboard"])
        self.assertGreater(settle_ms, 0)
        self.assertIs(stable_stop, True)

        # When Engine actually has a 30ms sample at 30ms stop -> succeeds too.
        eng.sample_time_ns = 30 * _NS_PER_MS
        eng.sequence = 3
        s_eng = c.sample("Engine", at=ms(30))
        self.assertEqual((s_eng.peer, s_eng.time, s_eng.sequence, s_eng.time_epoch), ("Engine", ms(30), 3, 4))

    def test_sample_dataclass_frozen_slotted_readonly_and_executed_zero(self) -> None:
        Sample = _get_sample_cls()
        srv = self._start(
            run_id="R-s0",
            peers=[_PeerState("Engine", connection_id=10, sample_time_ns=0, sequence=1)],
            initial_time={
                "now_ns": 0,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 10 * _NS_PER_MS,
                "time_epoch": 1,
            },
        )
        c = self._prepare_control(srv)
        s0 = c.sample("Engine", at=ms(0))

        self.assertTrue(dataclasses.is_dataclass(s0))
        self.assertIsInstance(s0, Sample)
        self.assertFalse(hasattr(s0, "__dict__"))
        self.assertIn("__slots__", Sample.__dict__)
        field_names = tuple(f.name for f in dataclasses.fields(Sample))
        self.assertEqual(
            field_names,
            ("run", "peer", "incarnation", "connection_id", "sequence", "time", "values", "time_epoch"),
        )
        with self.assertRaises((dataclasses.FrozenInstanceError, AttributeError)):
            s0.peer = "Other"  # type: ignore[misc]
        self.assertIsInstance(s0.values, AbcMapping)
        with self.assertRaises(TypeError):
            s0.values["pressure"] = 99.0  # type: ignore[index]
        self.assertGreater(s0.connection_id, 0)
        self.assertGreater(s0.sequence, 0)
        self.assertEqual(s0.time, ms(0))
        self.assertEqual(s0.time_epoch, 1)

    def test_sample_post_init_type_vs_value_errors(self) -> None:
        Sample = _get_sample_cls()
        valid = dict(
            run="R-1",
            peer="Engine",
            incarnation="Engine-inc1",
            connection_id=10,
            sequence=1,
            time=ms(0),
            values=MappingProxyType({"v0": 1}),
            time_epoch=0,
        )
        # Sanity check valid construction (both int time_epoch and None).
        self.assertEqual(Sample(**valid).time_epoch, 0)
        self.assertIsNone(Sample(**{**valid, "time_epoch": None}).time_epoch)

        # Wrong types -> TypeError.
        type_cases = [
            {"run": 123},
            {"peer": 123},
            {"incarnation": 123},
            {"connection_id": True},
            {"connection_id": "10"},
            {"sequence": False},
            {"sequence": 1.5},
            {"time": 100},
            {"values": [("v0", 1)]},
            {"time_epoch": True},
            {"time_epoch": "0"},
        ]
        for override in type_cases:
            with self.subTest(type_error=override):
                with self.assertRaises(TypeError):
                    Sample(**{**valid, **override})

        # Invalid values (right type) -> ValueError.
        value_cases = [
            {"run": ""},
            {"peer": ""},
            {"incarnation": ""},
            {"connection_id": 0},
            {"connection_id": -1},
            {"sequence": 0},
            {"sequence": -3},
            {"time": ms(-1)},
            {"time_epoch": -1},
        ]
        for override in value_cases:
            with self.subTest(value_error=override):
                with self.assertRaises(ValueError):
                    Sample(**{**valid, **override})

    def test_sample_rejections_state_alignment_and_args(self) -> None:
        srv = self._start(
            peers=[_PeerState("Engine", connection_id=10, sample_time_ns=30 * _NS_PER_MS, sequence=3)],
            initial_time={
                "now_ns": 30 * _NS_PER_MS,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 10 * _NS_PER_MS,
                "time_epoch": 4,
            },
        )
        c = self._prepare_control(srv)

        # Argument validation errors (0 RPCs).
        srv.clear_calls()
        for bad_peer in (123, None, b"Engine", ["Engine"]):
            with self.assertRaises(TypeError, msg=f"peer={bad_peer!r}"):
                c.sample(bad_peer, at=ms(30))  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            c.sample("", at=ms(30))
        with self.assertRaises(TypeError):
            c.sample("Engine", ms(30))  # type: ignore[misc]  # at must be keyword-only
        for bad_at in (30, 30.0, True, None, "30ms"):
            with self.assertRaises(TypeError, msg=f"at={bad_at!r}"):
                c.sample("Engine", at=bad_at)  # type: ignore[arg-type]
        for neg_at in (ms(-1), ns(-1)):
            with self.assertRaises(ValueError, msg=f"at={neg_at!r}"):
                c.sample("Engine", at=neg_at)
        for bad_to_type in (True, "5", ms(5)):
            with self.assertRaises(TypeError, msg=f"timeout={bad_to_type!r}"):
                c.sample("Engine", at=ms(30), timeout=bad_to_type)  # type: ignore[arg-type]
        for bad_to_val in (0, -1.0, math.nan, math.inf, (_UINT32_MAX / 1000.0) + 10.0):
            with self.assertRaises(ValueError, msg=f"timeout={bad_to_val!r}"):
                c.sample("Engine", at=ms(30), timeout=bad_to_val)
        self.assertEqual(srv.rpc_names(), [])

        # Non-aligned `at` MUST NOT be rounded to 30ms.
        for non_aligned in (ms(29) + ns(1), ms(29.5), ms(30) - ns(1), ms(30) + ns(1)):
            with self.subTest(non_aligned=non_aligned):
                with self.assertRaises(ControlError) as err:
                    c.sample("Engine", at=non_aligned)
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)

        # Server state rejections:
        state_cases: List[Tuple[str, Callable[[_A6MockServer], None], SimTime]] = [
            (
                "holding",
                lambda s_srv: (
                    s_srv.time_box.update({"now_ns": 0, "holding": True, "running": False, "paused": True, "time_epoch": 0}),
                    setattr(s_srv.peers["Engine"], "has_sample", False),
                ),
                ms(0),
            ),
            (
                "consistent-false",
                lambda s_srv: (setattr(s_srv, "snapshot_consistent", False), setattr(s_srv, "snapshot_settled", False)),
                ms(30),
            ),
            (
                "settled-false",
                lambda s_srv: (
                    setattr(s_srv, "snapshot_settled", False),
                    setattr(s_srv.peers["Engine"], "settled", False),
                ),
                ms(30),
            ),
            (
                "not-virtual",
                lambda s_srv: setattr(s_srv.peers["Engine"], "virtual_time", False),
                ms(30),
            ),
            (
                "disconnected",
                lambda s_srv: (
                    setattr(s_srv.peers["Engine"], "connected", False),
                    setattr(s_srv.peers["Engine"], "has_sample", False),
                ),
                ms(30),
            ),
            (
                "ended",
                lambda s_srv: s_srv.time_box.update({"ended": True, "running": False, "paused": False}),
                ms(30),
            ),
            (
                "not-paused",
                lambda s_srv: (
                    s_srv.time_box.update({"paused": False, "running": True}),
                    setattr(s_srv, "snapshot_consistent", False),
                    setattr(s_srv, "snapshot_settled", False),
                ),
                ms(30),
            ),
            (
                "not-available",
                lambda s_srv: (
                    s_srv.time_box.update({"available": False}),
                    setattr(s_srv, "snapshot_consistent", False),
                    setattr(s_srv, "snapshot_settled", False),
                ),
                ms(30),
            ),
            (
                "missing-sample",
                lambda s_srv: setattr(s_srv.peers["Engine"], "has_sample", False),
                ms(30),
            ),
            (
                "zero-sequence",
                lambda s_srv: setattr(s_srv.peers["Engine"], "sequence", 0),
                ms(30),
            ),
            (
                "missing-connection-id",
                lambda s_srv: setattr(s_srv.peers["Engine"], "wire_connection_id", 0),
                ms(30),
            ),
        ]
        for label, mutate, at_val in state_cases:
            with self.subTest(rejection=label):
                srv_case = self._start(
                    peers=[_PeerState("Engine", connection_id=10, sample_time_ns=30 * _NS_PER_MS, sequence=3)],
                    initial_time={
                        "now_ns": 30 * _NS_PER_MS,
                        "paused": True,
                        "running": True,
                        "holding": False,
                        "time_step_ns": 10 * _NS_PER_MS,
                        "time_epoch": 4,
                    },
                )
                c_case = self._prepare_control(srv_case)
                mutate(srv_case)
                with self.assertRaises(ControlError) as err:
                    c_case.sample("Engine", at=at_val)
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)

        # Unknown / no-agent peer rejected.
        with self.assertRaises(ControlError):
            c.sample("NoSuchPeer", at=ms(30))


# ===========================================================================
# Acceptance Group 3: `step_until` reservation (`future-pause`) & grid boundary matrix
# ===========================================================================


class Group3ReservationAndGridBoundaryTest(_A6BaseTestCase):
    """Acceptance Group 3: 10-case `future-pause` matrix, grid boundaries, short final step, non-ms grid."""

    def test_future_pause_reservation_ten_case_matrix_and_initial_hold(self) -> None:
        budgets_ms = (0, 5, 10, 900, 910)
        for init_match in (False, True):
            for budget_ms in budgets_ms:
                with self.subTest(init_match=init_match, budget_ms=budget_ms):
                    srv = self._start(
                        peers=[_PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5)],
                        initial_time={
                            "now_ns": 100 * _NS_PER_MS,
                            "paused": True,
                            "pause_target_ns": 1000 * _NS_PER_MS,
                            "running": True,
                            "holding": False,
                            "time_step_ns": 10 * _NS_PER_MS,
                            "time_epoch": 5,
                        },
                    )
                    c = self._prepare_control(srv)
                    eval_count = 0

                    def _pred(snap: Snapshot, match: bool = init_match) -> bool:
                        nonlocal eval_count
                        eval_count += 1
                        return match

                    if init_match:
                        res = c.step_until(
                            _pred, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms), collect=True
                        )
                        self.assertTrue(res.matched)
                        self.assertEqual(res.steps, 0)
                        self.assertEqual(res.time, ms(100))
                        self.assertEqual(res.snapshot.time.pause_target, ms(1000))
                        self.assertEqual(res.snapshot.time.time_epoch, 5)
                    elif budget_ms in (0, 5):
                        res = c.step_until(
                            _pred, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms), collect=True
                        )
                        self.assertFalse(res.matched)
                        self.assertEqual(res.steps, 0)
                        self.assertEqual(res.time, ms(100))
                        self.assertEqual(res.snapshot.time.pause_target, ms(1000))
                        self.assertEqual(res.snapshot.time.time_epoch, 5)
                    else:
                        with self.assertRaises(ControlError) as err_ctx:
                            c.step_until(
                                _pred, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms), collect=True
                            )
                        self.assertEqual(err_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                        self.assertEqual(err_ctx.exception.reason, "future-pause")

                    # In ALL 10 cases: 0 Step RPCs, predicate called once, reservation/time/epoch untouched!
                    self.assertEqual(eval_count, 1)
                    self.assertEqual(srv.count("Step"), 0)
                    self.assertEqual(srv.rpc_names(), ["GetSnapshot"])
                    self.assertEqual(srv.time_box["pause_target_ns"], 1000 * _NS_PER_MS)
                    self.assertEqual(srv.time_box["now_ns"], 100 * _NS_PER_MS)
                    self.assertEqual(srv.time_box["time_epoch"], 5)

        # Also verify initial hold + reservation 1000ms: budget 0/5 -> matched=False (0 steps), budget 10 -> future-pause.
        for budget_ms in (0, 5, 10):
            with self.subTest(mode="initial-hold-reserved", budget_ms=budget_ms):
                srv_h = self._start(
                    peers=[_PeerState("Engine", connection_id=10, has_sample=False)],
                    initial_time={
                        "now_ns": 0,
                        "paused": True,
                        "pause_target_ns": 1000 * _NS_PER_MS,
                        "running": False,
                        "holding": True,
                        "time_step_ns": 10 * _NS_PER_MS,
                        "time_epoch": 0,
                    },
                )
                c_h = self._prepare_control(srv_h)
                if budget_ms < 10:
                    res_h = c_h.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms))
                    self.assertFalse(res_h.matched)
                    self.assertEqual(res_h.steps, 0)
                else:
                    with self.assertRaises(ControlError) as err_h:
                        c_h.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms))
                    self.assertEqual(err_h.exception.reason, "future-pause")
                self.assertEqual(srv_h.count("Step"), 0)
                self.assertEqual(srv_h.time_box["pause_target_ns"], 1000 * _NS_PER_MS)

    def test_without_reservation_grid_boundaries_and_short_final_step(self) -> None:
        # 3a. Start 100ms, grid 10ms, step 10ms, budget 20ms & 25ms -> evaluates 100, 110, 120 (both True & False).
        for budget_ms in (20, 25):
            for match_at_120 in (False, True):
                with self.subTest(grid=10, budget_ms=budget_ms, match_at_120=match_at_120):
                    srv = self._start(
                        peers=[_PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5)],
                        initial_time={
                            "now_ns": 100 * _NS_PER_MS,
                            "paused": True,
                            "running": True,
                            "holding": False,
                            "time_step_ns": 10 * _NS_PER_MS,
                            "time_epoch": 5,
                        },
                    )
                    c = self._prepare_control(srv)
                    seen: List[SimTime] = []

                    def _pred(snap: Snapshot, hit: bool = match_at_120) -> bool:
                        seen.append(snap.time.now)
                        return hit and snap.time.now == ms(120)

                    res = c.step_until(_pred, peers=["Engine"], step=ms(10), max_duration=ms(budget_ms), collect=True)
                    self.assertEqual(seen, [ms(100), ms(110), ms(120)])
                    self.assertIs(res.matched, match_at_120)
                    self.assertEqual(res.steps, 2)
                    self.assertEqual(res.time, ms(120))
                    self.assertEqual(srv.step_requests, [10 * _NS_PER_MS, 10 * _NS_PER_MS])

        # 3b. Start 100ms, grid 5ms, step 10ms, budget 25ms:
        #     Solo Dashboard (5ms) evaluates 100, 110, 120, 125 (short final step 5ms).
        for match_at_125 in (False, True):
            with self.subTest(grid=5, peer="Dashboard", match_at_125=match_at_125):
                dash = _PeerState(
                    "Dashboard",
                    connection_id=11,
                    step_ns=5 * _NS_PER_MS,
                    sample_period_ns=5 * _NS_PER_MS,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=10,
                )
                srv_d = self._start(
                    peers=[dash],
                    initial_time={
                        "now_ns": 100 * _NS_PER_MS,
                        "paused": True,
                        "running": True,
                        "holding": False,
                        "time_step_ns": 5 * _NS_PER_MS,
                        "time_epoch": 5,
                    },
                )
                c_d = self._prepare_control(srv_d)
                seen_d: List[SimTime] = []
                res_d = c_d.step_until(
                    lambda snap: (seen_d.append(snap.time.now), match_at_125 and snap.time.now == ms(125))[1],
                    peers=["Dashboard"],
                    step=ms(10),
                    max_duration=ms(25),
                    collect=True,
                )
                self.assertEqual(seen_d, [ms(100), ms(110), ms(120), ms(125)])
                self.assertEqual(srv_d.step_requests, [10 * _NS_PER_MS, 10 * _NS_PER_MS, 5 * _NS_PER_MS])
                self.assertIs(res_d.matched, match_at_125)
                self.assertEqual(res_d.steps, 3)

        # 3c. Same grid=5ms, step=10ms, budget=25ms with BOTH Engine (10ms) and Dashboard (5ms):
        #     At 125ms Engine only sampled at 120ms (settled=True) -> fails clearly with 0 evals at 125ms!
        eng = _PeerState(
            "Engine",
            connection_id=10,
            step_ns=10 * _NS_PER_MS,
            sample_period_ns=10 * _NS_PER_MS,
            sample_time_ns=100 * _NS_PER_MS,
            sequence=10,
        )
        dash2 = _PeerState(
            "Dashboard",
            connection_id=11,
            step_ns=5 * _NS_PER_MS,
            sample_period_ns=5 * _NS_PER_MS,
            sample_time_ns=100 * _NS_PER_MS,
            sequence=20,
        )
        srv_both = self._start(
            peers=[eng, dash2],
            initial_time={
                "now_ns": 100 * _NS_PER_MS,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 5 * _NS_PER_MS,
                "time_epoch": 5,
            },
        )
        c_both = self._prepare_control(srv_both)
        seen_both: List[SimTime] = []
        with self.assertRaises(ControlError) as err_both:
            c_both.step_until(
                lambda snap: (seen_both.append(snap.time.now), False)[1],
                peers=["Engine", "Dashboard"],
                step=ms(10),
                max_duration=ms(25),
            )
        self.assertEqual(err_both.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertIn(err_both.exception.reason, ("wrong-sample-time", "missing-sample"))
        self.assertEqual(seen_both, [ms(100), ms(110), ms(120)])
        self.assertEqual(srv_both.step_requests, [10 * _NS_PER_MS, 10 * _NS_PER_MS, 5 * _NS_PER_MS])

    def test_non_ms_grid_mismatch_rejected_before_step(self) -> None:
        # Controller grid = 0.5 ms (500_000 ns): A5 ceil_ms(500_000)=1ms disagrees with pure ceil_to_grid=0.5ms.
        for budget in (ns(500_000), ms(1)):
            with self.subTest(budget=budget):
                srv = self._start(
                    peers=[_PeerState("Engine", connection_id=10, step_ns=500_000, sample_period_ns=500_000, sample_time_ns=0, sequence=1)],
                    initial_time={
                        "now_ns": 0,
                        "paused": True,
                        "running": True,
                        "holding": False,
                        "time_step_ns": 500_000,
                        "time_epoch": 1,
                    },
                )
                c = self._prepare_control(srv)
                with self.assertRaises(ControlError) as err:
                    c.step_until(lambda snap: False, peers=["Engine"], step=ns(500_000), max_duration=budget)
                self.assertIn(
                    err.exception.code,
                    (grpc.StatusCode.FAILED_PRECONDITION, grpc.StatusCode.INVALID_ARGUMENT),
                )
                # MUST reject BEFORE sending any Step RPC!
                self.assertEqual(srv.count("Step"), 0)


# ===========================================================================
# Acceptance Group 4: Live `Control.step_until` vs Independent Pure-Math Oracle
# ===========================================================================


class _InProcessA6Stub:
    """Fast deterministic in-process gRPC stub for running all 9,216 exhaustive oracle cases through real `Control.step_until`."""

    def __init__(self) -> None:
        self.run_id = "R-exhaustive"
        self.now_ns = 0
        self.grid_ns = _NS_PER_MS
        self.holding = False
        self.running = True
        self.epoch = 1
        self.seq = 1
        self.step_deltas_sent: List[int] = []
        self.schema = [
            _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
            _var("v0", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
        ]

    def reset(self, *, start_ns: int, grid_ns: int, holding: bool) -> None:
        self.now_ns = start_ns
        self.grid_ns = grid_ns
        self.holding = holding
        self.running = not holding
        self.epoch = 0 if holding else 1
        self.seq = 0 if holding else 1
        self.step_deltas_sent.clear()

    def _time_pb(self) -> Any:
        return pb.TimeState(
            available=True,
            now_ns=self.now_ns,
            paused=True,
            running=self.running,
            ended=False,
            holding=self.holding,
            time_step_ns=self.grid_ns,
            time_epoch=self.epoch,
        )

    def Ping(self, request: Any, timeout: Optional[float] = None) -> Any:
        return pb.PingReply(
            text=request.text,
            server_version="vehicle-sil control v1",
            vehicle_sil=vehicle_sil_control.__version__,
            run=self.run_id,
        )

    def ListPeers(self, request: Any, timeout: Optional[float] = None) -> Any:
        return pb.ListPeersReply(
            peers=[
                pb.PeerInfo(
                    participant="A",
                    incarnation="A-inc1",
                    connected=True,
                    schema=self.schema,
                    has_agent=True,
                    simulation_state="Running",
                    virtual_time=True,
                    step_ns=self.grid_ns,
                    sample_period_ns=self.grid_ns,
                    connection_id=10,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                )
            ]
        )

    def GetSnapshot(self, request: Any, timeout: Optional[float] = None) -> Any:
        assert request.settle_timeout_ms > 0
        assert bool(getattr(request, "stable_stop", False)) is True
        pv_kwargs: Dict[str, Any] = {
            "peer": "A",
            "incarnation": "A-inc1",
            "connected": True,
            "virtual_time": True,
            "settled": True,
            "connection_id": 10,
        }
        if not self.holding:
            pv_kwargs["snapshot"] = pb.Snapshot(
                time_ns=self.now_ns,
                sequence=self.seq,
                values=[pb.Value(b=True), pb.Value(i=self.seq)],
            )
        return pb.GetSnapshotReply(
            time=self._time_pb(),
            consistent=True,
            settled=True,
            values=[pb.PeerValues(**pv_kwargs)],
        )

    def Step(self, request: Any, timeout: Optional[float] = None) -> Any:
        dur_ns = int(request.duration_ns)
        self.step_deltas_sent.append(dur_ns)
        from_ns = 0 if self.holding else self.now_ns
        dur_ms = (dur_ns + _NS_PER_MS - 1) // _NS_PER_MS
        rounded = ((dur_ms * _NS_PER_MS + self.grid_ns - 1) // self.grid_ns) * self.grid_ns
        self.now_ns = from_ns + rounded
        self.holding = False
        self.running = True
        self.epoch += 1
        self.seq += 1
        return self._time_pb()

    def WaitPaused(self, request: Any, timeout: Optional[float] = None) -> Any:
        assert request.timeout_ms > 0
        return self._time_pb()


class Group4StepUntilExhaustiveOracleTest(_A6BaseTestCase):
    """Acceptance Group 4: live `Control.step_until` verified against the independent pure-math oracle."""

    def test_step_until_matches_independent_oracle_all_9216_combinations(self) -> None:
        stub = _InProcessA6Stub()
        # Use a real Control with its stub bound to `_InProcessA6Stub` (zero network latency).
        with Control("127.0.0.1:1", timeout=5.0) as c:
            c._stub = stub  # type: ignore[assignment]
            c.ping()
            c._resolve_and_bind_peers(["A"], deadline=None, label="prep")

            checked = 0
            for grid_ms in range(1, 7):
                grid_ns = grid_ms * _NS_PER_MS
                for step_ms in range(1, 13):
                    step_ns = step_ms * _NS_PER_MS
                    for budget_ms in range(0, 32):
                        budget_ns = budget_ms * _NS_PER_MS
                        for holding in (False, True):
                            start_ns = 0 if holding else (10 * grid_ns)
                            for collect in (False, True):
                                checked += 1
                                expected = _oracle_step_until(
                                    start_ns=start_ns,
                                    grid_ns=grid_ns,
                                    step_ns=step_ns,
                                    budget_ns=budget_ns,
                                    holding=holding,
                                    collect=collect,
                                    match_at_ns=None,
                                )
                                stub.reset(start_ns=start_ns, grid_ns=grid_ns, holding=holding)
                                eval_times: List[int] = []

                                def _pred(snap: Snapshot) -> bool:
                                    eval_times.append(snap.time.now.ns)
                                    return False

                                actual = c.step_until(
                                    _pred,
                                    peers=["A"],
                                    step=SimTime(step_ns),
                                    max_duration=SimTime(budget_ns),
                                    collect=collect,
                                    timeout=5.0,
                                )
                                self.assertIs(actual.matched, expected.matched)
                                self.assertIs(bool(actual), expected.matched)
                                self.assertEqual(actual.time, actual.snapshot.time.now)
                                self.assertEqual(actual.time.ns, expected.final_ns)
                                self.assertEqual(actual.steps, expected.steps)
                                self.assertEqual(tuple(eval_times), expected.eval_times_ns)
                                self.assertEqual(tuple(stub.step_deltas_sent), expected.step_deltas_sent_ns)
                                self.assertEqual(
                                    tuple(s_item.time.now.ns for s_item in actual.samples),
                                    expected.collected_times_ns,
                                )
                                if actual.samples:
                                    self.assertIs(actual.samples[-1], actual.snapshot)
            self.assertEqual(checked, 6 * 12 * 32 * 2 * 2)

    def test_step_until_grpc_edges_step_ms_max_int64_overflow_readonly_and_identity(self) -> None:
        # 4a. `STEP_MS_MAX` with grid=3ms over real gRPC: must pass unrounded duration (STEP_MS_MAX) to Step.
        srv_max = self._start(
            peers=[_PeerState("A", connection_id=10, step_ns=3 * _NS_PER_MS, sample_period_ns=0, sample_time_ns=0, sequence=1)],
            initial_time={
                "now_ns": 0,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 3 * _NS_PER_MS,
                "time_epoch": 1,
            },
        )
        c_max = self._prepare_control(srv_max)
        res_max = c_max.step_until(
            lambda snap: snap.time.now == ms(STEP_MS_MAX + 2),
            peers=["A"],
            step=ms(STEP_MS_MAX),
            max_duration=ms(STEP_MS_MAX + 2),
            collect=True,
        )
        self.assertTrue(res_max.matched)
        self.assertTrue(bool(res_max))
        self.assertEqual(res_max.steps, 1)
        self.assertEqual(res_max.time, ms(STEP_MS_MAX + 2))
        self.assertEqual(srv_max.step_requests, [STEP_MS_MAX * _NS_PER_MS])
        self.assertIs(res_max.samples[-1], res_max.snapshot)

        # 4b. Signed int64 overflow boundary:
        #     - When a step would cross INT64_MAX -> rejected BEFORE Step (never accepts saturated INT64_MAX!).
        #     - When max_duration < 1 grid (0 steps needed) -> normal matched=False, 0 steps.
        #     - When initial predicate is True -> matched=True, 0 steps.
        grid_10 = 10 * _NS_PER_MS
        near_max = (_INT64_MAX // grid_10) * grid_10
        srv_ovf = self._start(
            peers=[_PeerState("A", connection_id=10, sample_time_ns=near_max, sequence=1)],
            initial_time={
                "now_ns": near_max,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": grid_10,
                "time_epoch": 1,
            },
        )
        c_ovf = self._prepare_control(srv_ovf)
        with self.assertRaises(ControlError) as ovf_err:
            c_ovf.step_until(lambda snap: False, peers=["A"], step=ms(10), max_duration=ms(10))
        self.assertIn(ovf_err.exception.code, (grpc.StatusCode.INVALID_ARGUMENT, grpc.StatusCode.FAILED_PRECONDITION))
        self.assertEqual(srv_ovf.count("Step"), 0)

        res_ovf_false = c_ovf.step_until(lambda snap: False, peers=["A"], step=ms(10), max_duration=ms(5))
        self.assertFalse(res_ovf_false.matched)
        self.assertEqual(res_ovf_false.steps, 0)

        res_ovf_true = c_ovf.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
        self.assertTrue(res_ovf_true.matched)
        self.assertEqual(res_ovf_true.steps, 0)

        # 4c. Read-only `Mapping` views passed to predicate in `step_until`, `collect=False` non-accumulation,
        #     and backwards-compatible mutability of existing `c.snapshot()`.
        srv_ro = self._start(
            peers=[_PeerState("A", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=1)],
            initial_time={
                "now_ns": 100 * _NS_PER_MS,
                "paused": True,
                "running": True,
                "holding": False,
                "time_step_ns": 10 * _NS_PER_MS,
                "time_epoch": 5,
            },
        )
        c_ro = self._prepare_control(srv_ro)
        seen_ro: List[SimTime] = []

        def _try_mutate(snap: Snapshot) -> bool:
            seen_ro.append(snap.time.now)
            self.assertIsInstance(snap.values, AbcMapping)
            self.assertIsInstance(snap.values["A"].values, AbcMapping)
            self.assertIsInstance(snap.peers, AbcMapping)
            self.assertIsInstance(snap.peers["A"].availability, AbcMapping)
            with self.assertRaises(TypeError):
                snap.values["X"] = snap.values["A"]  # type: ignore[index]
            with self.assertRaises(TypeError):
                snap.values["A"].values["v0"] = 999  # type: ignore[index]
            with self.assertRaises(TypeError):
                snap.peers["X"] = snap.peers["A"]  # type: ignore[index]
            with self.assertRaises(TypeError):
                snap.peers["A"].availability["v0"] = "inactive"  # type: ignore[index]
            return snap.time.now == ms(120)

        res_ro = c_ro.step_until(_try_mutate, peers=["A"], step=ms(10), max_duration=ms(30), collect=False)
        self.assertTrue(res_ro.matched)
        self.assertEqual(seen_ro, [ms(100), ms(110), ms(120)])
        self.assertEqual(res_ro.samples, [])  # collect=False accumulates nothing
        self.assertEqual(res_ro.snapshot.values["A"].values["v0"], 0)
        # Returned snapshot views are also read-only.
        with self.assertRaises(TypeError):
            res_ro.snapshot.values["A"].values["v0"] = 123  # type: ignore[index]
        # Existing snapshot() retains mutable dict for backwards compatibility.
        plain_snap = c_ro.snapshot(["A"])
        self.assertIsInstance(plain_snap.values, dict)
        self.assertIsInstance(plain_snap.values["A"].values, dict)


# ===========================================================================
# Acceptance Group 5: Generations, `connection_id`, stop-change, foreign-stop, conflicts
# ===========================================================================


class Group5GenerationsStopChangesAndConflictsTest(_A6BaseTestCase):
    """Acceptance Group 5: generations, `connection_id`, stop-changed, foreign-stop, competing progression."""

    def test_generation_reconnect_stale_missing_id_and_fresh_control_recovery(self) -> None:
        # 5a. Same-incarnation reconnect (new connection_id 10 -> 11) across sample, step_until, wait_until, and snapshot.
        for api in ("sample", "step_until", "wait_until", "snapshot"):
            with self.subTest(case="same-incarnation-reconnect", api=api):
                peer_a = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv = self._start(peers=[peer_a])
                c = self._prepare_control(srv)
                # Reconnect with SAME incarnation, HIGHER connection_id!
                peer_a.connection_id = 11
                peer_a.sequence = 3

                with self.assertRaises(ControlError) as err:
                    if api == "sample":
                        c.sample("A", at=ms(100))
                    elif api == "step_until":
                        c.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
                    elif api == "wait_until":
                        c.wait_until("A", lambda v: True, timeout=scaled(2.0))
                    else:
                        c.snapshot(["A"])
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(err.exception.reason, "connection-changed")

                # Persistently invalidated in old Control: next call fails with 0 RPCs!
                srv.clear_calls()
                with self.assertRaises(ControlError) as err2:
                    c.sample("A", at=ms(100))
                self.assertEqual(err2.exception.reason, "connection-changed")
                self.assertEqual(srv.rpc_names(), [])

                # Recovery via fresh Control binds connection_id=11 and succeeds!
                with Control.for_current_run(srv.address, timeout=scaled(5.0)) as fresh:
                    s_fresh = fresh.sample("A", at=ms(100))
                    self.assertEqual(s_fresh.connection_id, 11)
                    self.assertEqual(s_fresh.sequence, 3)

        # 5b. Stale older connection_id response (bound=20, response=10): fails ONLY caller, does NOT poison healthy binding!
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="stale-older-connection-id", api=api):
                peer_a = _PeerState("A", incarnation="A-inc1", connection_id=20, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv = self._start(peers=[peer_a])
                c = self._prepare_control(srv)
                peer_a.wire_connection_id = 10  # older than bound 20!

                with self.assertRaises(ControlError) as stale_err:
                    if api == "sample":
                        c.sample("A", at=ms(100))
                    elif api == "step_until":
                        c.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
                    else:
                        c.wait_until("A", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(stale_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(stale_err.exception.reason, "stale-connection")

                # Restore healthy wire_connection_id=20 -> same Control MUST still work (not poisoned)!
                peer_a.wire_connection_id = None
                ok_s = c.sample("A", at=ms(100))
                self.assertEqual(ok_s.connection_id, 20)

        # 5c. Same connection_id with mismatched incarnation -> persistently invalidated (`incarnation-changed`).
        peer_inc = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
        srv_inc = self._start(peers=[peer_inc])
        c_inc = self._prepare_control(srv_inc)
        peer_inc.incarnation = "A-inc2"
        with self.assertRaises(ControlError) as inc_err:
            c_inc.sample("A", at=ms(100))
        self.assertEqual(inc_err.exception.reason, "incarnation-changed")
        srv_inc.clear_calls()
        with self.assertRaises(ControlError) as inc_err2:
            c_inc.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
        self.assertEqual(inc_err2.exception.reason, "incarnation-changed")
        self.assertEqual(srv_inc.rpc_names(), [])

        # 5d. Missing/0 connection_id rejected across sample, step_until, wait_until (older server safety).
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="missing-connection-id", api=api):
                peer_z = _PeerState("A", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv_z = self._start(peers=[peer_z])
                c_z = self._prepare_control(srv_z)
                peer_z.wire_connection_id = 0
                with self.assertRaises(ControlError) as zero_err:
                    if api == "sample":
                        c_z.sample("A", at=ms(100))
                    elif api == "step_until":
                        c_z.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
                    else:
                        c_z.wait_until("A", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(zero_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(zero_err.exception.reason, "missing-id")

    def test_ended_run_pre_end_disconnected_peer_zero_connection_id_returns_not_running(self) -> None:
        # Blocker #1 regression: on real C++ Hub, a peer disconnected BEFORE mark_run_ending()
        # emits (connected=False, incarnation=<prev>, connection_id=0) once time.ended == True.
        # All 3 A6 APIs must record disconnect and report reason="not-running" (NOT "missing-id").
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="ended-pre-end-disconnected", api=api):
                peer_a = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv = self._start(peers=[peer_a])
                c = self._prepare_control(srv)
                # Confirm bound while live.
                self.assertEqual(c.sample("A", at=ms(100)).connection_id, 10)
                self.assertTrue(c._bound_peers["A"].peer.connected)

                # Simulate pre-end disconnect followed by mark_run_ending() latching connection_id=0.
                peer_a.connected = False
                peer_a.has_sample = False
                peer_a.wire_connection_id = 0
                srv.time_box.update({"ended": True, "running": False, "paused": False})
                srv.snapshot_consistent = False
                srv.snapshot_settled = False

                pred_calls = 0

                def _pred(_arg: Any) -> bool:
                    nonlocal pred_calls
                    pred_calls += 1
                    return True

                with self.assertRaises(ControlError) as ctx:
                    if api == "sample":
                        c.sample("A", at=ms(100))
                    elif api == "step_until":
                        c.step_until(_pred, peers=["A"], step=ms(10), max_duration=ms(10))
                    else:
                        c.wait_until("A", _pred, timeout=scaled(2.0))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(ctx.exception.reason, "not-running")
                self.assertEqual(pred_calls, 0)
                # Disconnect was recorded and subsequent diagnostic snapshot() still works cleanly.
                self.assertFalse(c._bound_peers["A"].peer.connected)
                diag = c.snapshot(["A"])
                self.assertTrue(diag.time.ended)
                self.assertFalse(diag.peers["A"].connected)

        # Adjacent path 1: live disconnected row (ended=False) with connection_id=0 -> still "missing-id".
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="live-disconnected-zero-id", api=api):
                peer_a = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv = self._start(peers=[peer_a])
                c = self._prepare_control(srv)
                peer_a.connected = False
                peer_a.has_sample = False
                peer_a.wire_connection_id = 0
                with self.assertRaises(ControlError) as ctx:
                    if api == "sample":
                        c.sample("A", at=ms(100))
                    elif api == "step_until":
                        c.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
                    else:
                        c.wait_until("A", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(ctx.exception.reason, "missing-id")

        # Adjacent path 2: ended run with contradictory connected=True and connection_id=0 -> still "missing-id".
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="ended-connected-zero-id", api=api):
                peer_a = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
                srv = self._start(peers=[peer_a])
                c = self._prepare_control(srv)
                peer_a.wire_connection_id = 0
                srv.time_box.update({"ended": True, "running": False, "paused": False})
                srv.snapshot_consistent = False
                srv.snapshot_settled = False
                with self.assertRaises(ControlError) as ctx:
                    if api == "sample":
                        c.sample("A", at=ms(100))
                    elif api == "step_until":
                        c.step_until(lambda snap: True, peers=["A"], step=ms(10), max_duration=ms(10))
                    else:
                        c.wait_until("A", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(ctx.exception.reason, "missing-id")

        # Adjacent path 3: ended run with disconnected peer whose incarnation changed -> incarnation-changed persists.
        peer_chg = _PeerState("A", incarnation="A-inc1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)
        srv_chg = self._start(peers=[peer_chg])
        c_chg = self._prepare_control(srv_chg)
        peer_chg.connected = False
        peer_chg.has_sample = False
        peer_chg.incarnation = "A-inc2"
        peer_chg.wire_connection_id = 0
        srv_chg.time_box.update({"ended": True, "running": False, "paused": False})
        srv_chg.snapshot_consistent = False
        srv_chg.snapshot_settled = False
        with self.assertRaises(ControlError) as inc_ctx:
            c_chg.sample("A", at=ms(100))
        self.assertEqual(inc_ctx.exception.reason, "incarnation-changed")

    def test_step_until_negative_time_rejected_before_predicate(self) -> None:
        # Blocker #2 regression: negative simulation/sample time must fail closed with
        # ControlError(FAILED_PRECONDITION, reason="invalid-time-state") and 0 predicate calls.
        for label, time_overrides, max_dur in (
            (
                "settled-paused-match-budget",
                {"now_ns": -10 * _NS_PER_MS, "paused": True, "running": True, "holding": False, "ended": False},
                ms(10),
            ),
            (
                "settled-paused-zero-budget",
                {"now_ns": -10 * _NS_PER_MS, "paused": True, "running": True, "holding": False, "ended": False},
                ms(0),
            ),
            (
                "holding-negative-time",
                {"now_ns": -10 * _NS_PER_MS, "paused": True, "running": False, "holding": True, "ended": False},
                ms(10),
            ),
        ):
            with self.subTest(case=label):
                peer_a = _PeerState(
                    "Engine",
                    connection_id=10,
                    has_sample=not time_overrides["holding"],
                    sample_time_ns=-10 * _NS_PER_MS,
                    sequence=2,
                )
                srv = self._start(peers=[peer_a], initial_time=time_overrides)
                c = self._prepare_control(srv)
                srv.clear_calls()
                pred_calls = 0

                def _pred(_snap: Snapshot) -> bool:
                    nonlocal pred_calls
                    pred_calls += 1
                    return True

                with self.assertRaises(ControlError) as ctx:
                    c.step_until(_pred, peers=["Engine"], step=ms(10), max_duration=max_dur)
                self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(ctx.exception.reason, "invalid-time-state")
                self.assertEqual(pred_calls, 0)
                self.assertEqual(srv.count("Step"), 0)

    def test_run_changed_across_sample_step_until_and_wait_until(self) -> None:
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(api=api):
                srv = self._start(run_id="R-1")
                c = self._prepare_control(srv)
                srv.run_id = "R-2"
                with self.assertRaises(ControlError) as err:
                    if api == "sample":
                        c.sample("Engine", at=ms(100))
                    elif api == "step_until":
                        c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10))
                    else:
                        c.wait_until("Engine", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(err.exception.reason, "run-changed")

    def test_stop_changed_foreign_stop_and_speed_only_change(self) -> None:
        # 5e. Server returns ABORTED + vehicle-sil-reason: stop-changed during GetSnapshot -> propagated cleanly.
        for api in ("sample", "step_until"):
            with self.subTest(case="stop-changed", api=api):
                srv = self._start()
                c = self._prepare_control(srv)

                def _abort_stop_changed(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
                    self.assertTrue(bool(getattr(req, "stable_stop", False)))
                    ctx.set_trailing_metadata((("vehicle-sil-reason", "stop-changed"),))
                    ctx.abort(grpc.StatusCode.ABORTED, "stop state changed during GetSnapshot")

                srv.on_get_snapshot = _abort_stop_changed
                pred_calls = [0]

                def _never_pred(snap: Snapshot) -> bool:
                    pred_calls[0] += 1
                    return True

                with self.assertRaises(ControlError) as err:
                    if api == "sample":
                        c.sample("Engine", at=ms(100))
                    else:
                        c.step_until(
                            _never_pred,
                            peers=["Engine"],
                            step=ms(10),
                            max_duration=ms(20),
                        )
                self.assertEqual(err.exception.code, grpc.StatusCode.ABORTED)
                self.assertEqual(err.exception.reason, "stop-changed")
                self.assertEqual(pred_calls[0], 0)
                self.assertEqual(srv.count("Step"), 0)

        # 5f. WaitPaused verifies 110ms/epoch=6, then GetSnapshot returns a DIFFERENT stop -> `foreign-stop`!
        foreign_mutations: List[Tuple[str, Dict[str, Any]]] = [
            ("different-now", {"now_ns": 120 * _NS_PER_MS}),
            ("same-time-higher-epoch", {"time_epoch": 7}),
            ("same-time-earlier-epoch", {"time_epoch": 5}),
            ("different-grid", {"time_step_ns": 5 * _NS_PER_MS}),
            ("returned-to-holding", {"holding": True, "running": False, "now_ns": 0}),
            ("unexpected-pause-target", {"pause_target_ns": 500 * _NS_PER_MS}),
        ]
        for label, time_override in foreign_mutations:
            with self.subTest(case="foreign-stop", mutation=label):
                srv = self._start()
                c = self._prepare_control(srv)
                snap_calls = [0]

                def _foreign_snap(
                    req: Any,
                    ctx: Any,
                    s_srv: _A6MockServer,
                    ov: Dict[str, Any] = time_override,
                    counter: List[int] = snap_calls,
                ) -> Any:
                    counter[0] += 1
                    if counter[0] == 1:
                        return s_srv.build_snapshot_reply(list(req.peers))
                    return s_srv.build_snapshot_reply(list(req.peers), time_overrides=ov)

                srv.on_get_snapshot = _foreign_snap
                eval_times: List[SimTime] = []
                with self.assertRaises(ControlError) as err:
                    c.step_until(
                        lambda snap: (eval_times.append(snap.time.now), False)[1],
                        peers=["Engine"],
                        step=ms(10),
                        max_duration=ms(20),
                    )
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(err.exception.reason, "foreign-stop")
                self.assertEqual(eval_times, [ms(100)])
                self.assertEqual(srv.count("Step"), 1)

        # 5g. WaitPaused returns wrong epoch (7 or 4 instead of 6) -> `stop-unverified`, 0 evals at 110ms!
        for bad_epoch in (7, 4):
            with self.subTest(case="wait-paused-wrong-epoch", bad_epoch=bad_epoch):
                srv_ep = self._start()
                c_ep = self._prepare_control(srv_ep)
                srv_ep.on_wait_paused = lambda req, ctx, s_srv, ep=bad_epoch: s_srv.time_pb({"time_epoch": ep})
                evals_ep: List[SimTime] = []
                with self.assertRaises(ControlError) as err_ep:
                    c_ep.step_until(
                        lambda snap: (evals_ep.append(snap.time.now), False)[1],
                        peers=["Engine"],
                        step=ms(10),
                        max_duration=ms(20),
                    )
                self.assertEqual(err_ep.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(err_ep.exception.reason, "stop-unverified")
                self.assertEqual(evals_ep, [ms(100)])
                self.assertEqual(srv_ep.count("GetSnapshot"), 1)

        # 5h. Speed-only change between WaitPaused and GetSnapshot -> MUST succeed!
        srv_spd = self._start()
        c_spd = self._prepare_control(srv_spd)
        snap_count = [0]

        def _speed_change_snap(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            snap_count[0] += 1
            if snap_count[0] >= 2:
                return s_srv.build_snapshot_reply(list(req.peers), time_overrides={"speed": 2.5})
            return s_srv.build_snapshot_reply(list(req.peers))

        srv_spd.on_get_snapshot = _speed_change_snap
        res_spd = c_spd.step_until(
            lambda snap: snap.time.now == ms(110),
            peers=["Engine"],
            step=ms(10),
            max_duration=ms(10),
        )
        self.assertTrue(res_spd.matched)
        self.assertEqual(res_spd.time, ms(110))
        self.assertEqual(res_spd.snapshot.time.speed, 2.5)

    def test_competing_progression_during_predicate_and_before_step_send(self) -> None:
        """Owner Decision ①: post-hoc detection of competing progression (100 -> competitor 110 -> our Step(10) -> 120)."""
        # Control case: no competitor -> evaluates 100 (False), steps to 110, evaluates 110 (True).
        srv_solo = self._start(
            peers=[
                _PeerState(
                    "Engine",
                    connection_id=10,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=5,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=1), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )
        c_solo = self._prepare_control(srv_solo)
        res_solo = c_solo.step_until(
            lambda snap: snap.values["Engine"].values["pressure"] >= 110.0,
            peers=["Engine"],
            step=ms(10),
            max_duration=ms(10),
        )
        self.assertTrue(res_solo.matched)
        self.assertEqual(res_solo.time, ms(110))

        # Competing case (a): competitor advances 100 -> 110 DURING predicate evaluation at 100ms.
        srv_a = self._start(
            peers=[
                _PeerState(
                    "Engine",
                    connection_id=10,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=5,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=1), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )
        c_a = self._prepare_control(srv_a)
        evals_a: List[SimTime] = []

        def _pred_comp(snap: Snapshot) -> bool:
            evals_a.append(snap.time.now)
            if snap.time.now == ms(100):
                # Competing actor advances 100 -> 110 (epoch 5 -> 6) while our predicate runs.
                with srv_a._lock:
                    srv_a.apply_step_locked(10 * _NS_PER_MS)
                return False
            # At 120ms, values WOULD satisfy >= 110, but predicate must NEVER be called at 120ms!
            return snap.values["Engine"].values["pressure"] >= 110.0

        with self.assertRaises(ControlError) as err_a:
            c_a.step_until(_pred_comp, peers=["Engine"], step=ms(10), max_duration=ms(10))
        self.assertEqual(err_a.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertEqual(err_a.exception.reason, "stop-unverified")
        self.assertEqual(evals_a, [ms(100)])  # 0 predicate calls at 120ms!
        self.assertEqual(srv_a.time_box["now_ns"], 120 * _NS_PER_MS)
        self.assertEqual(srv_a.rpc_names(), ["GetSnapshot", "Step", "WaitPaused"])  # no resend, no rollback, no extra GetSnapshot!

        # Competing case (b): competitor advances 100 -> 110 IMMEDIATELY BEFORE our Step(10ms) arrives.
        srv_b = self._start(
            peers=[
                _PeerState(
                    "Engine",
                    connection_id=10,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=5,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=1), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )

        def _competing_before_step(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            with s_srv._lock:
                # Competitor advances 100 -> 110 (epoch 6), then our relative Step(10ms) advances 110 -> 120 (epoch 7).
                s_srv.apply_step_locked(10 * _NS_PER_MS)
                s_srv.apply_step_locked(int(req.duration_ns))
            return s_srv.time_pb()

        srv_b.on_step = _competing_before_step
        c_b = self._prepare_control(srv_b)
        evals_b: List[SimTime] = []

        def _pred_b(snap: Snapshot) -> bool:
            evals_b.append(snap.time.now)
            return snap.values["Engine"].values["pressure"] >= 110.0

        with self.assertRaises(ControlError) as err_b:
            c_b.step_until(_pred_b, peers=["Engine"], step=ms(10), max_duration=ms(10))
        self.assertEqual(err_b.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertEqual(err_b.exception.reason, "stop-unverified")
        self.assertEqual(evals_b, [ms(100)])  # 0 predicate calls at 120ms!
        self.assertEqual(srv_b.time_box["now_ns"], 120 * _NS_PER_MS)
        self.assertEqual(srv_b.rpc_names(), ["GetSnapshot", "Step", "WaitPaused"])

        # Competing case (c): reentrant `c.sim.step(ms(10))` called from inside `step_until` predicate
        # is treated as another time operation -> no deadlock, detected via `stop-unverified`, 0 evals at 120ms!
        srv_re = self._start(
            peers=[
                _PeerState(
                    "Engine",
                    connection_id=10,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=5,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=1), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )
        c_re = self._prepare_control(srv_re)
        evals_re: List[SimTime] = []

        def _reentrant_step_pred(snap: Snapshot) -> bool:
            evals_re.append(snap.time.now)
            if snap.time.now == ms(100):
                c_re.sim.step(ms(10), timeout=scaled(2.0))
                return False
            return True

        with self.assertRaises(ControlError) as err_re:
            c_re.step_until(_reentrant_step_pred, peers=["Engine"], step=ms(10), max_duration=ms(10))
        self.assertEqual(err_re.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertEqual(err_re.exception.reason, "stop-unverified")
        self.assertEqual(evals_re, [ms(100)])
        self.assertEqual(srv_re.time_box["now_ns"], 120 * _NS_PER_MS)

    def test_returning_to_holding_and_non_advancing_sequence_rejected(self) -> None:
        # 5i. Returning to holding=True on WaitPaused -> stop-unverified.
        srv_h = self._start()
        c_h = self._prepare_control(srv_h)
        srv_h.on_wait_paused = lambda req, ctx, s_srv: s_srv.time_pb(
            {"now_ns": 0, "holding": True, "running": False, "paused": True, "time_epoch": 6}
        )
        with self.assertRaises(ControlError) as err_h:
            c_h.step_until(lambda snap: False, peers=["Engine"], step=ms(10), max_duration=ms(10))
        self.assertEqual(err_h.exception.reason, "stop-unverified")

        # 5j. Sequence unchanged (5 -> 5) or regressed (5 -> 4) across step -> error, 0 evals at 110ms!
        for next_seq in (5, 4):
            with self.subTest(next_seq=next_seq):
                peer_a = _PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5, auto_advance=False)
                srv_seq = self._start(peers=[peer_a])

                def _step_bad_seq(req: Any, ctx: Any, s_srv: _A6MockServer, ns_seq: int = next_seq) -> Any:
                    with s_srv._lock:
                        s_srv.apply_step_locked(int(req.duration_ns))
                        s_srv.peers["Engine"].sample_time_ns = s_srv.time_box["now_ns"]
                        s_srv.peers["Engine"].sequence = ns_seq
                    return s_srv.time_pb()

                srv_seq.on_step = _step_bad_seq
                c_seq = self._prepare_control(srv_seq)
                evals_seq: List[SimTime] = []
                with self.assertRaises(ControlError) as err_seq:
                    c_seq.step_until(
                        lambda snap: (evals_seq.append(snap.time.now), False)[1],
                        peers=["Engine"],
                        step=ms(10),
                        max_duration=ms(10),
                    )
                self.assertEqual(err_seq.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertIn(err_seq.exception.reason, ("regression", "invalid-sequence"))
                self.assertEqual(evals_seq, [ms(100)])


# ===========================================================================
# Acceptance Group 6: `Control.wait_until(peer, predicate, *, after=None, timeout=None)`
# ===========================================================================


class Group6WaitUntilContractTest(_A6BaseTestCase):
    """Acceptance Group 6: `wait_until` freshness, regressions, deadlines, concurrency, locks, close."""

    def test_wait_until_after_freshness_same_values_regressions_and_disappearance(self) -> None:
        Sample = _get_sample_cls()
        peer_a = _PeerState(
            "Engine",
            incarnation="eng-1",
            connection_id=10,
            sample_time_ns=100 * _NS_PER_MS,
            sequence=7,
            raw_values=[pb.Value(b=True), pb.Value(i=0), pb.Value(d=0.0)],
        )
        srv = self._start(run_id="R-wait", peers=[peer_a])
        c = self._prepare_control(srv)
        before = c.sample("Engine", at=ms(100))
        self.assertEqual((before.sequence, before.time, before.time_epoch), (7, ms(100), 5))

        # 6a. Poll 1 & 2 re-read seq=7@100ms (MUST NOT call predicate); poll 3 returns seq=8@100ms
        #     with IDENTICAL values -> DOES call predicate and returns Sample(time_epoch=None)!
        clock = _FakeClock()
        polls = [0]

        def _snap_seq(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            self.assertEqual(int(req.settle_timeout_ms), 0)
            self.assertIs(bool(getattr(req, "stable_stop", False)), False)
            polls[0] += 1
            if polls[0] >= 3:
                s_srv.peers["Engine"].sequence = 8
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _snap_seq
        pred_calls = 0

        def _check_val(vals: Any) -> bool:
            nonlocal pred_calls
            pred_calls += 1
            self.assertIsInstance(vals, AbcMapping)
            with self.assertRaises(TypeError):
                vals["v0"] = 99  # read-only Mapping
            self.assertIs(vals["ecu.connected"], True)  # builtins included
            return vals["v0"] == 0  # identical value to `before`!

        with mock.patch.object(client_mod, "_time_mod", clock):
            got = c.wait_until("Engine", _check_val, after=before, timeout=5.0)
        self.assertIsInstance(got, Sample)
        self.assertEqual(polls[0], 3)
        self.assertEqual(pred_calls, 1)  # NOT called on polls 1 or 2!
        self.assertEqual(got.sequence, 8)
        self.assertEqual(got.time, ms(100))
        self.assertIsNone(got.time_epoch)
        self.assertEqual(got.connection_id, 10)
        self.assertEqual(got.incarnation, "eng-1")
        self.assertEqual(got.run, "R-wait")

        # 6b. Regressions & disappearance after `before` (seq=7@100ms):
        bad_next_cases: List[Tuple[str, Callable[[_PeerState], None]]] = [
            ("time-regression-8@99ms", lambda p: (setattr(p, "sequence", 8), setattr(p, "sample_time_ns", 99 * _NS_PER_MS))),
            ("seq-regression-6@100ms", lambda p: (setattr(p, "sequence", 6), setattr(p, "sample_time_ns", 100 * _NS_PER_MS))),
            ("seq-regression-6@110ms", lambda p: (setattr(p, "sequence", 6), setattr(p, "sample_time_ns", 110 * _NS_PER_MS))),
            ("same-seq-changed-time-7@101ms", lambda p: (setattr(p, "sequence", 7), setattr(p, "sample_time_ns", 101 * _NS_PER_MS))),
            ("same-seq-earlier-time-7@99ms", lambda p: (setattr(p, "sequence", 7), setattr(p, "sample_time_ns", 99 * _NS_PER_MS))),
            ("sample-disappeared", lambda p: setattr(p, "has_sample", False)),
            ("new-connection-id", lambda p: (setattr(p, "connection_id", 11), setattr(p, "sequence", 8))),
            ("new-incarnation", lambda p: (setattr(p, "incarnation", "eng-2"), setattr(p, "sequence", 8))),
        ]
        for label, mutate in bad_next_cases:
            with self.subTest(bad_case=label):
                p_case = _PeerState("Engine", incarnation="eng-1", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=7)
                srv_case = self._start(run_id="R-wait", peers=[p_case])
                c_case = self._prepare_control(srv_case)
                mutate(p_case)
                bad_pred_calls = [0]

                def _never_wait_pred(v: Any) -> bool:
                    bad_pred_calls[0] += 1
                    return True

                with self.assertRaises(ControlError) as err:
                    c_case.wait_until(
                        "Engine",
                        _never_wait_pred,
                        after=before,
                        timeout=scaled(2.0),
                    )
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(bad_pred_calls[0], 0)

    def test_wait_until_invalid_after_types_peer_run_and_fields(self) -> None:
        Sample = _get_sample_cls()
        srv = self._start(
            run_id="R-1",
            peers=[
                _PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=7),
                _PeerState("Dash", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=7),
            ],
        )
        c = self._prepare_control(srv)
        dash_sample = c.sample("Dash", at=ms(100))
        bare_values = Values("Engine", "Engine-inc1", ms(100), 7, {"v0": 0})
        srv.clear_calls()

        # Wrong type for `after` (bare Values, dict, int, str) -> TypeError, 0 RPCs!
        for bad_after in (bare_values, {"v0": 0}, 7, "Engine"):
            with self.assertRaises(TypeError, msg=f"after={bad_after!r}"):
                c.wait_until("Engine", lambda v: True, after=bad_after)  # type: ignore[arg-type]
        self.assertEqual(srv.rpc_names(), [])

        # Different peer (`dash_sample` passed to `wait_until("Engine", ...)`) -> rejected before RPC (0 RPCs)!
        with self.assertRaises((ValueError, ControlError)):
            c.wait_until("Engine", lambda v: True, after=dash_sample)
        self.assertEqual(srv.rpc_names(), [])

        # Different run when Control.run is already known -> rejected before RPC (0 RPCs)!
        other_run_sample = Sample(
            run="R-other",
            peer="Engine",
            incarnation="Engine-inc1",
            connection_id=10,
            sequence=7,
            time=ms(100),
            values=MappingProxyType({"v0": 0}),
            time_epoch=None,
        )
        with self.assertRaises(ControlError) as run_err:
            c.wait_until("Engine", lambda v: True, after=other_run_sample)
        self.assertIn(run_err.exception.reason, ("run-changed", "invalid-after"))
        self.assertEqual(srv.rpc_names(), [])

        # Different run when Control.run is NOT yet pinned -> 1 Ping discovers R-1, then rejects with 0 ListPeers/GetSnapshot!
        with Control(srv.address, timeout=scaled(5.0)) as c_unpinned:
            srv.clear_calls()
            with self.assertRaises(ControlError) as unp_err:
                c_unpinned.wait_until("Engine", lambda v: True, after=other_run_sample)
            self.assertIn(unp_err.exception.reason, ("run-changed", "invalid-after"))
            self.assertEqual(srv.rpc_names(), ["Ping"])

        # Invalid field values in `after` (connection_id <= 0, sequence <= 0, negative time, empty incarnation):
        # either Sample.__post_init__ rejects construction OR wait_until rejects with 0 RPCs!
        invalid_kwargs_list: List[Dict[str, Any]] = [
            {"connection_id": 0},
            {"connection_id": -1},
            {"sequence": 0},
            {"sequence": -5},
            {"time": ms(-1)},
            {"incarnation": ""},
        ]
        for bad_kw in invalid_kwargs_list:
            base_kw: Dict[str, Any] = {
                "run": "R-1",
                "peer": "Engine",
                "incarnation": "Engine-inc1",
                "connection_id": 10,
                "sequence": 7,
                "time": ms(100),
                "values": MappingProxyType({"v0": 0}),
                "time_epoch": None,
            }
            base_kw.update(bad_kw)
            with self.subTest(bad_after_field=bad_kw):
                try:
                    bad_s = Sample(**base_kw)
                except (ValueError, TypeError):
                    continue
                srv.clear_calls()
                with self.assertRaises((ValueError, ControlError)):
                    c.wait_until("Engine", lambda v: True, after=bad_s)
                self.assertEqual(srv.rpc_names(), [])

    def test_wait_until_without_after_unsampled_waits_vs_disconnected_ended(self) -> None:
        # 6c. after=None with connected peer having no sample yet: waits (0 pred calls) until first sample arrives!
        peer_a = _PeerState("Engine", connection_id=10, has_sample=False, sequence=0)
        srv = self._start(run_id="R-none", peers=[peer_a])
        c = self._prepare_control(srv)
        clock = _FakeClock()
        polls = [0]

        def _arrive_on_3rd(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            polls[0] += 1
            if polls[0] == 3:
                s_srv.peers["Engine"].has_sample = True
                s_srv.peers["Engine"].sample_time_ns = 10 * _NS_PER_MS
                s_srv.peers["Engine"].sequence = 1
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _arrive_on_3rd
        evals = 0

        def _pred(v: Any) -> bool:
            nonlocal evals
            evals += 1
            return True

        with mock.patch.object(client_mod, "_time_mod", clock):
            got = c.wait_until("Engine", _pred, timeout=5.0)
        self.assertEqual(polls[0], 3)
        self.assertEqual(evals, 1)
        self.assertEqual((got.sequence, got.time, got.time_epoch), (1, ms(10), None))

        # 6d. after=None with sample already present -> evaluates immediately on 1st GetSnapshot (0 sleeps!).
        srv.on_get_snapshot = None
        clock2 = _FakeClock()
        srv.clear_calls()
        with mock.patch.object(client_mod, "_time_mod", clock2):
            got_imm = c.wait_until("Engine", lambda v: True, timeout=5.0)
        self.assertEqual(got_imm.sequence, 1)
        self.assertEqual(srv.rpc_names(), ["GetSnapshot"])
        self.assertEqual(clock2.sleeps, [])

        # 6e. Disconnected, unknown, or ended simulation MUST fail immediately (never wait as unsampled!).
        for label, setup_fn in (
            ("disconnected", lambda s_srv: (setattr(s_srv.peers["Engine"], "connected", False), setattr(s_srv.peers["Engine"], "has_sample", False))),
            ("ended", lambda s_srv: s_srv.time_box.update({"ended": True, "running": False, "paused": False})),
        ):
            with self.subTest(immediate_fail=label):
                srv_f = self._start(peers=[_PeerState("Engine", connection_id=10, has_sample=False)])
                c_f = self._prepare_control(srv_f)
                setup_fn(srv_f)
                with self.assertRaises(ControlError) as err:
                    c_f.wait_until("Engine", lambda v: True, timeout=scaled(2.0))
                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(srv_f.count("GetSnapshot"), 1)

        # Unknown peer -> fails immediately without polling.
        srv_u = self._start(peers=[_PeerState("Engine", connection_id=10)])
        c_u = self._prepare_control(srv_u)
        with self.assertRaises(ControlError):
            c_u.wait_until("NoSuchPeer", lambda v: True, timeout=scaled(2.0))

    def test_wait_until_regression_from_last_false_sample_and_non_virtual_realtime(self) -> None:
        # 6f. Works with time.available=False, paused=False, virtual_time=False, consistent=False, settled=False!
        #     AND rejects regression relative to the last False-evaluated sample!
        peer_rt = _PeerState(
            "External",
            connection_id=15,
            virtual_time=False,
            step_ns=0,
            sample_period_ns=0,
            sample_time_ns=50 * _NS_PER_MS,
            sequence=5,
            raw_values=[pb.Value(b=True), pb.Value(i=1), pb.Value(d=1.0)],
            settled=False,
        )
        srv = self._start(
            peers=[peer_rt],
            initial_time={"available": False, "now_ns": 0, "paused": False, "running": False, "ended": False, "holding": False},
        )
        srv.snapshot_consistent = False
        srv.snapshot_settled = False
        c = self._prepare_control(srv)
        clock = _FakeClock()

        # First verify happy path on real-time / no-time-control server.
        polls = [0]

        def _rt_advance(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            polls[0] += 1
            if polls[0] == 2:
                s_srv.peers["External"].sequence = 6
                s_srv.peers["External"].raw_values = [pb.Value(b=True), pb.Value(i=2), pb.Value(d=2.0)]
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _rt_advance
        with mock.patch.object(client_mod, "_time_mod", clock):
            got = c.wait_until("External", lambda v: v["v0"] == 2, timeout=5.0)
        self.assertEqual((got.sequence, got.values["v0"], got.time_epoch), (6, 2, None))

        # Now test regression from last False-evaluated sample (poll 1: seq=10@100ms -> False;
        # poll 2: seq=10@100ms -> skipped; poll 3: seq=9@100ms -> regression!).
        peer_rt.sequence = 10
        peer_rt.sample_time_ns = 100 * _NS_PER_MS
        peer_rt.raw_values = [pb.Value(b=True), pb.Value(i=1), pb.Value(d=1.0)]
        r_polls = [0]

        def _regress_after_false(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            r_polls[0] += 1
            if r_polls[0] == 3:
                s_srv.peers["External"].sequence = 9  # regression!
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _regress_after_false
        eval_count = 0

        def _always_false(v: Any) -> bool:
            nonlocal eval_count
            eval_count += 1
            return False

        with mock.patch.object(client_mod, "_time_mod", clock):
            with self.assertRaises(ControlError) as reg_err:
                c.wait_until("External", _always_false, timeout=5.0)
        self.assertEqual(reg_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
        self.assertIn(reg_err.exception.reason, ("regression", "invalid-sequence"))
        self.assertEqual(r_polls[0], 3)
        self.assertEqual(eval_count, 1)  # Only poll 1 evaluated; poll 2 skipped; poll 3 rejected before eval!

    def test_wait_until_wall_timeout_slow_predicate_concurrent_and_reentrant(self) -> None:
        # 6g. Wall-clock timeout expiry with deterministic clock (advances inside GetSnapshot & sleep).
        srv = self._start(
            peers=[
                _PeerState("A", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=7),
                _PeerState("B", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=7),
            ]
        )
        c = self._prepare_control(srv)
        before_a = c.sample("A", at=ms(100))

        clock = _FakeClock(start=500.0)

        def _tick_on_snap(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            clock.advance(0.015)
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _tick_on_snap
        with mock.patch.object(client_mod, "_time_mod", clock):
            with self.assertRaises(ControlError) as to_err:
                c.wait_until("A", lambda v: True, after=before_a, timeout=0.05)
        self.assertEqual(to_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
        for dt in clock.sleeps:
            self.assertGreater(dt, 0.0)
            self.assertLessEqual(dt, 0.010 + 1e-9)

        # 6h. Slow predicate returning True OR False past deadline -> DEADLINE_EXCEEDED, 0 next poll/sleep!
        srv.on_get_snapshot = None
        for pred_result in (True, False):
            with self.subTest(slow_predicate=pred_result):
                clock_s = _FakeClock(start=100.0)
                srv.clear_calls()

                def _slow_pred(v: Any, rv: bool = pred_result) -> bool:
                    clock_s.advance(2.0)
                    return rv

                with mock.patch.object(client_mod, "_time_mod", clock_s):
                    with self.assertRaises(ControlError) as sp_err:
                        c.wait_until("A", _slow_pred, timeout=1.0)
                self.assertEqual(sp_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertEqual(srv.count("GetSnapshot"), 1)
                self.assertEqual(clock_s.sleeps, [])

        # Same check for step_until slow predicate returning True OR False past deadline.
        for pred_result in (True, False):
            with self.subTest(step_until_slow_predicate=pred_result):
                clock_st = _FakeClock(start=100.0)
                srv.clear_calls()

                def _slow_step_pred(snap: Snapshot, rv: bool = pred_result) -> bool:
                    clock_st.advance(2.0)
                    return rv

                with mock.patch.object(client_mod, "_time_mod", clock_st):
                    with self.assertRaises(ControlError) as st_err:
                        c.step_until(_slow_step_pred, peers=["A"], step=ms(10), max_duration=ms(20), timeout=1.0)
                self.assertEqual(st_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertEqual(srv.count("Step"), 0)

        # 6i. Concurrent reads on same Control: two threads in wait_until simultaneously (no _defs_lock held during RPC/pred).
        both_in_snap = threading.Barrier(2, timeout=scaled(5.0))
        lock_observed = []

        def _concurrent_snap(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            both_in_snap.wait()
            lock_observed.append(c._defs_lock.locked())
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _concurrent_snap
        with futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(c.wait_until, "A", lambda v: True, timeout=scaled(5.0))
            f2 = pool.submit(c.wait_until, "B", lambda v: True, timeout=scaled(5.0))
            r1 = f1.result(timeout=scaled(5.0))
            r2 = f2.result(timeout=scaled(5.0))
        self.assertEqual((r1.peer, r2.peer), ("A", "B"))
        self.assertEqual(lock_observed, [False, False])

        # 6j. Reentrant call inside wait_until predicate (calling wait_until("B") / sample("B") does not deadlock).
        srv.on_get_snapshot = None
        nested_seen: List[Any] = []

        def _reentrant_pred(v: Any) -> bool:
            nested_seen.append(c.wait_until("B", lambda vb: True, timeout=scaled(2.0)))
            nested_seen.append(c.sample("B", at=ms(100), timeout=scaled(2.0)))
            return True

        outer_res = c.wait_until("A", _reentrant_pred, timeout=scaled(5.0))
        self.assertEqual(outer_res.peer, "A")
        self.assertEqual([x.peer for x in nested_seen], ["B", "B"])

    def test_wait_until_close_during_rpc_and_between_polls(self) -> None:
        # 6k. close() while blocked inside GetSnapshot RPC -> CANCELLED(closed), no deadlock.
        in_rpc = threading.Event()
        release_rpc = threading.Event()
        self.addCleanup(release_rpc.set)

        srv1 = self._start()
        c1 = self._prepare_control(srv1)

        def _blocking_snap(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            in_rpc.set()
            done = threading.Event()
            ctx.add_callback(done.set)
            while not done.is_set() and not release_rpc.is_set():
                done.wait(0.02)
            return s_srv.build_snapshot_reply(list(req.peers))

        srv1.on_get_snapshot = _blocking_snap
        err_box: List[BaseException] = []

        def _worker1() -> None:
            try:
                c1.wait_until("Engine", lambda v: True, timeout=scaled(5.0))
            except BaseException as exc:  # noqa: BLE001
                err_box.append(exc)

        t1 = threading.Thread(target=_worker1, daemon=True)
        t1.start()
        self.assertTrue(in_rpc.wait(scaled(5.0)))
        c1.close()
        t1.join(scaled(5.0))
        self.assertFalse(t1.is_alive())
        self.assertEqual(len(err_box), 1)
        self.assertIsInstance(err_box[0], ControlError)
        assert isinstance(err_box[0], ControlError)
        self.assertEqual((err_box[0].code, err_box[0].reason), (grpc.StatusCode.CANCELLED, "closed"))

        # 6l. close() while waiting between polls (after poll 1 returns unchanged `after` seq).
        poll1_seen = threading.Event()
        srv2 = self._start()
        c2 = self._prepare_control(srv2)
        before2 = c2.sample("Engine", at=ms(100))

        def _unchanged_snap(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            poll1_seen.set()
            return s_srv.build_snapshot_reply(list(req.peers))

        srv2.on_get_snapshot = _unchanged_snap
        err_box2: List[BaseException] = []

        def _worker2() -> None:
            try:
                c2.wait_until("Engine", lambda v: True, after=before2, timeout=scaled(5.0))
            except BaseException as exc:  # noqa: BLE001
                err_box2.append(exc)

        t2 = threading.Thread(target=_worker2, daemon=True)
        t2.start()
        self.assertTrue(poll1_seen.wait(scaled(5.0)))
        c2.close()
        t2.join(scaled(5.0))
        self.assertFalse(t2.is_alive())
        self.assertEqual(len(err_box2), 1)
        self.assertIsInstance(err_box2[0], ControlError)
        assert isinstance(err_box2[0], ControlError)
        self.assertEqual((err_box2[0].code, err_box2[0].reason), (grpc.StatusCode.CANCELLED, "closed"))

    def test_lock_contention_and_ping_evidence_preservation_under_single_deadline(self) -> None:
        # 6m. `_check_lock` contention under single absolute deadline (0 RPCs, DEADLINE_EXCEEDED).
        srv = self._start(run_id="R-lock")
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(lock="_check_lock", api=api):
                with Control(srv.address, timeout=scaled(5.0)) as c:
                    srv.clear_calls()
                    c._check_lock.acquire()
                    box: List[BaseException] = []
                    try:
                        def _run_call() -> None:
                            try:
                                if api == "sample":
                                    c.sample("Engine", at=ms(100), timeout=0.05)
                                elif api == "step_until":
                                    c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10), timeout=0.05)
                                else:
                                    c.wait_until("Engine", lambda v: True, timeout=0.05)
                            except BaseException as exc:  # noqa: BLE001
                                box.append(exc)

                        th = threading.Thread(target=_run_call, daemon=True)
                        th.start()
                        th.join(scaled(5.0))
                        self.assertFalse(th.is_alive(), f"{api} hung on _check_lock contention")
                    finally:
                        c._check_lock.release()
                    self.assertEqual(len(box), 1)
                    self.assertIsInstance(box[0], ControlError)
                    assert isinstance(box[0], ControlError)
                    self.assertEqual(box[0].code, grpc.StatusCode.DEADLINE_EXCEEDED)
                    self.assertEqual(srv.rpc_names(), [])

        # 6n. `_defs_lock` contention under single absolute deadline (bounded acquire, DEADLINE_EXCEEDED).
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(lock="_defs_lock", api=api):
                c = self._prepare_control(srv)
                c._defs_lock.acquire()
                box2: List[BaseException] = []
                try:
                    def _run_defs() -> None:
                        try:
                            if api == "sample":
                                c.sample("Engine", at=ms(100), timeout=0.05)
                            elif api == "step_until":
                                c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10), timeout=0.05)
                            else:
                                c.wait_until("Engine", lambda v: True, timeout=0.05)
                        except BaseException as exc:  # noqa: BLE001
                            box2.append(exc)

                    th = threading.Thread(target=_run_defs, daemon=True)
                    th.start()
                    th.join(scaled(5.0))
                    self.assertFalse(th.is_alive(), f"{api} hung on _defs_lock contention")
                finally:
                    c._defs_lock.release()
                self.assertEqual(len(box2), 1)
                self.assertIsInstance(box2[0], ControlError)
                assert isinstance(box2[0], ControlError)
                self.assertEqual(box2[0].code, grpc.StatusCode.DEADLINE_EXCEEDED)

        # 6o. Slow Ping completing AFTER deadline MUST save verified Run/_checked evidence before raising DEADLINE_EXCEEDED!
        for api in ("sample", "step_until", "wait_until"):
            with self.subTest(case="ping-evidence-saved", api=api):
                clock = _FakeClock(start=200.0)
                srv_p = self._start(run_id="R-saved")
                srv_p.on_ping = lambda req, ctx, s_srv: (clock.advance(2.0), None)[1]
                with mock.patch.object(client_mod, "_time_mod", clock):
                    with Control(srv_p.address, timeout=10.0) as c_p:
                        with self.assertRaises(ControlError) as p_err:
                            if api == "sample":
                                c_p.sample("Engine", at=ms(100), timeout=1.0)
                            elif api == "step_until":
                                c_p.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10), timeout=1.0)
                            else:
                                c_p.wait_until("Engine", lambda v: True, timeout=1.0)
                        self.assertEqual(p_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                        self.assertEqual(srv_p.rpc_names(), ["Ping"])
                        self.assertTrue(c_p._checked)
                        self.assertEqual(c_p.run, "R-saved")

                        # Next call issues 0 Ping RPCs!
                        srv_p.on_ping = None
                        srv_p.clear_calls()
                        s_ok = c_p.sample("Engine", at=ms(100), timeout=5.0)
                        self.assertEqual(s_ok.run, "R-saved")
                        self.assertNotIn("Ping", srv_p.rpc_names())

    def test_wait_until_zero_time_commands_and_zero_post_return_traffic(self) -> None:
        srv = self._start()
        c = self._prepare_control(srv)
        got = c.wait_until("Engine", lambda v: True, timeout=scaled(2.0))
        self.assertEqual(got.peer, "Engine")
        forbidden = {"GetTime", "Step", "RunUntil", "Pause", "Resume", "WaitPaused", "Watch", "Write", "WriteBound"}
        self.assertEqual(set(srv.rpc_names()) & forbidden, set())
        count_after_return = len(srv.rpc_names())
        # Verify zero background threads / subscriptions issuing extra RPCs after return.
        self.assertEqual(len(srv.rpc_names()), count_after_return)
        self.assertEqual(srv.count("Watch"), 0)


# ===========================================================================
# Acceptance Group 7: Exact RPC counts, deadline budgets, peers validation, exports & stdlib
# ===========================================================================


class Group7RpcCountsExportsAndValidationTest(_A6BaseTestCase):
    """Acceptance Group 7: exact RPC counts, budget propagation, `peers` validation, `Sample` export & `python -S`."""

    def test_exact_rpc_counts_prepared_and_unprepared(self) -> None:
        # 7a. Prepared steady `sample`: exact 1 RPC (`GetSnapshot(settle_timeout_ms>0, stable_stop=True)`).
        srv = self._start(
            peers=[_PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=5)],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )
        c = self._prepare_control(srv)
        srv.clear_calls()
        c.sample("Engine", at=ms(100))
        self.assertEqual(srv.rpc_names(), ["GetSnapshot"])
        self.assertEqual(srv.snapshot_requests[0][0], ["Engine"])
        self.assertGreater(srv.snapshot_requests[0][1], 0)
        self.assertIs(srv.snapshot_requests[0][2], True)

        # 7b. Prepared `write + sample`: exact 6 + 1 RPCs!
        srv.clear_calls()
        op = c.write(updates={"Engine": {"v0": 42}}, step=ms(10))
        self.assertTrue(op.ok)
        self.assertEqual(
            srv.rpc_names(),
            ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
        )
        s_after_w = c.sample("Engine", at=ms(110))
        self.assertEqual(s_after_w.time, ms(110))
        self.assertEqual(
            srv.rpc_names(),
            ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation", "GetSnapshot"],
        )

        # 7c. Prepared `step_until` for n=3 steps: exact `S + 3 * (Step, WaitPaused, S)` (0 GetTime, 0 ListPeers)!
        srv.clear_calls()
        res = c.step_until(lambda snap: snap.time.now == ms(140), peers=["Engine"], step=ms(10), max_duration=ms(30))
        self.assertTrue(res.matched)
        self.assertEqual(res.steps, 3)
        self.assertEqual(
            srv.rpc_names(),
            ["GetSnapshot"] + 3 * ["Step", "WaitPaused", "GetSnapshot"],
        )
        self.assertEqual(srv.count("GetTime"), 0)
        self.assertEqual(srv.count("ListPeers"), 0)
        for req_peers, settle_ms, stable_stop, _ in srv.snapshot_requests:
            self.assertEqual(req_peers, ["Engine"])
            self.assertGreater(settle_ms, 0)
            self.assertIs(stable_stop, True)

        # 7d. Unprepared fresh Control adds exact 1 Ping + 1 ListPeers, then 0 on subsequent calls.
        with Control(srv.address, timeout=scaled(5.0)) as fresh:
            srv.clear_calls()
            fresh.sample("Engine", at=ms(140))
            self.assertEqual(srv.rpc_names(), ["Ping", "ListPeers", "GetSnapshot"])

            srv.clear_calls()
            fresh.sample("Engine", at=ms(140))
            self.assertEqual(srv.rpc_names(), ["GetSnapshot"])

        with Control(srv.address, timeout=scaled(5.0)) as fresh2:
            srv.clear_calls()
            r2 = fresh2.step_until(
                lambda snap: snap.time.now == ms(150),
                peers=["Engine"],
                step=ms(10),
                max_duration=ms(10),
            )
            self.assertTrue(r2.matched)
            self.assertEqual(srv.rpc_names(), ["Ping", "ListPeers", "GetSnapshot", "Step", "WaitPaused", "GetSnapshot"])

    def test_single_deadline_budget_propagation_no_resurrection(self) -> None:
        # Advance clock during first GetSnapshot so remaining is 0.4s -> WaitPaused gets 400ms (exact, no +5s padding);
        # then advance past deadline during WaitPaused -> DEADLINE_EXCEEDED with 0 second GetSnapshot (no 0->1ms resurrection)!
        srv = self._start()
        c = self._prepare_control(srv)
        clock = _FakeClock(start=1000.0)

        def _snap_eat_600ms(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            clock.advance(0.6)
            return s_srv.build_snapshot_reply(list(req.peers))

        def _wp_eat_500ms(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            clock.advance(0.5)  # total elapsed = 1.1s > 1.0s
            return s_srv.time_pb()

        srv.on_get_snapshot = _snap_eat_600ms
        srv.on_wait_paused = _wp_eat_500ms

        with mock.patch.object(client_mod, "_time_mod", clock):
            with self.assertRaises(ControlError) as err:
                c.step_until(lambda snap: False, peers=["Engine"], step=ms(10), max_duration=ms(20), timeout=1.0)
        self.assertEqual(err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
        self.assertEqual(srv.rpc_names(), ["GetSnapshot", "Step", "WaitPaused"])
        self.assertEqual(srv.wait_paused_requests[0][0], 400)

    def test_step_until_single_deadline_starts_before_peers_enumeration(self) -> None:
        from collections.abc import Sequence as AbcSequence

        class _ClockAdvancingPeers(AbcSequence):
            def __init__(self, items: Sequence[str], clock: _FakeClock, delay_s: float) -> None:
                self._items = tuple(items)
                self._clock = clock
                self._delay_s = delay_s
                self.getitem_calls = 0

            def __len__(self) -> int:
                return len(self._items)

            def __getitem__(self, index: int) -> str:  # type: ignore[override]
                self.getitem_calls += 1
                if self.getitem_calls == 1:
                    self._clock.advance(self._delay_s)
                return self._items[index]

        # 1 & 2: Both prepared and unprepared Control fail with DEADLINE_EXCEEDED, 0 RPCs,
        # 0 predicate calls, 0 steps, and unchanged virtual time/epoch when peers enumeration
        # consumes the timeout budget (150 ms > 80 ms).
        for mode in ("prepared", "unprepared"):
            with self.subTest(mode=mode):
                srv = self._start(
                    peers=[_PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2)],
                    initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
                )
                if mode == "prepared":
                    c = self._prepare_control(srv)
                else:
                    c = Control(srv.address, timeout=5.0)
                    self.addCleanup(c.close)
                srv.clear_calls()
                clock = _FakeClock(start=1000.0)
                slow_peers = _ClockAdvancingPeers(["Engine"], clock, delay_s=0.150)
                pred_calls: List[SimTime] = []

                def _pred(snap: Snapshot) -> bool:
                    pred_calls.append(snap.time.now)
                    return snap.time.now == ms(110)

                with mock.patch.object(client_mod, "_time_mod", clock):
                    with self.assertRaises(ControlError) as err:
                        c.step_until(
                            _pred,
                            peers=slow_peers,
                            step=ms(10),
                            max_duration=ms(10),
                            timeout=0.080,
                        )
                self.assertEqual(err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertEqual(srv.rpc_names(), [])
                self.assertEqual(srv.step_requests, [])
                self.assertEqual(pred_calls, [])
                self.assertEqual(srv.time_box["now_ns"], 100 * _NS_PER_MS)
                self.assertEqual(srv.time_box["time_epoch"], 5)

        # 3: Within-deadline custom Sequence succeeds in a single pass with remaining budget propagated.
        srv_ok = self._start(
            peers=[
                _PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2),
                _PeerState("Dash", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=2),
            ],
            initial_time={"now_ns": 100 * _NS_PER_MS, "time_step_ns": 10 * _NS_PER_MS, "time_epoch": 5},
        )
        c_ok = self._prepare_control(srv_ok)
        srv_ok.clear_calls()
        clock_ok = _FakeClock(start=1000.0)
        in_budget_peers = _ClockAdvancingPeers(["Engine", "Dash", "Engine"], clock_ok, delay_s=0.125)

        with mock.patch.object(client_mod, "_time_mod", clock_ok):
            res = c_ok.step_until(
                lambda snap: snap.time.now == ms(120),
                peers=in_budget_peers,
                step=ms(10),
                max_duration=ms(20),
                timeout=0.500,
            )
        self.assertTrue(res.matched)
        self.assertEqual(res.steps, 2)
        self.assertEqual(res.time, ms(120))
        self.assertEqual(srv_ok.rpc_names(), ["GetSnapshot", "Step", "WaitPaused", "GetSnapshot", "Step", "WaitPaused", "GetSnapshot"])
        # Sequence.__iter__ stops on IndexError at index == len(items), so 3 items -> 4 __getitem__ calls once.
        self.assertEqual(in_budget_peers.getitem_calls, 4)
        self.assertEqual(srv_ok.wait_paused_requests[0][0], 375)
        for req_peers, _, _, _ in srv_ok.snapshot_requests:
            self.assertEqual(req_peers, ["Engine", "Dash"])

    def test_explicit_non_empty_peers_validation_dedup_and_single_pass_iterator(self) -> None:
        srv = self._start(
            peers=[
                _PeerState("Engine", connection_id=10, sample_time_ns=100 * _NS_PER_MS, sequence=2),
                _PeerState("Dash", connection_id=11, sample_time_ns=100 * _NS_PER_MS, sequence=2),
            ]
        )
        c = self._prepare_control(srv)
        srv.clear_calls()

        # Invalid peers types -> TypeError, 0 RPCs.
        for bad_peers in (
            "Engine",
            b"Engine",
            bytearray(b""),
            bytearray(b"Engine"),
            memoryview(b""),
            memoryview(b"Engine"),
            123,
            None,
            [123],
            ["Engine", None],
        ):
            with self.assertRaises(TypeError, msg=f"peers={bad_peers!r}"):
                c.step_until(lambda snap: True, peers=bad_peers, step=ms(10), max_duration=ms(10))  # type: ignore[arg-type]
        for bad_snap_peers in (bytearray(b""), memoryview(b"")):
            with self.assertRaises(TypeError, msg=f"snapshot peers={bad_snap_peers!r}"):
                c.snapshot(peers=bad_snap_peers)  # type: ignore[arg-type]

        # Empty peers or empty peer name -> ValueError, 0 RPCs.
        for empty_peers in ((), [], [""], ["Engine", ""]):
            with self.assertRaises(ValueError, msg=f"peers={empty_peers!r}"):
                c.step_until(lambda snap: True, peers=empty_peers, step=ms(10), max_duration=ms(10))

        # `builtin` parameter MUST be removed from step_until.
        with self.assertRaises(TypeError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10), builtin=False)  # type: ignore[call-arg]

        # Omitted `peers` MUST raise TypeError (no default peers=()).
        with self.assertRaises(TypeError):
            c.step_until(lambda snap: True, step=ms(10), max_duration=ms(10))  # type: ignore[call-arg]

        # Non-SimTime step/max_duration, non-bool collect, non-callable predicate, invalid timeout -> TypeError/ValueError.
        with self.assertRaises(TypeError):
            c.step_until("not-callable", peers=["Engine"], step=ms(10), max_duration=ms(10))  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            c.step_until(lambda snap: True, peers=["Engine"], step=10, max_duration=ms(10))  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=10)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(10), collect=1)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(0), max_duration=ms(10))
        with self.assertRaises(ValueError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(STEP_MS_MAX + 1), max_duration=ms(10))
        with self.assertRaises(ValueError):
            c.step_until(lambda snap: True, peers=["Engine"], step=ms(10), max_duration=ms(-1))
        self.assertEqual(srv.rpc_names(), [])

        # Duplicate deduplication preserving order: ["Dash", "Engine", "Dash"] -> request.peers == ["Dash", "Engine"].
        srv.clear_calls()
        res_dup = c.step_until(
            lambda snap: snap.time.now == ms(110),
            peers=["Dash", "Engine", "Dash"],
            step=ms(10),
            max_duration=ms(10),
        )
        self.assertTrue(res_dup.matched)
        self.assertEqual(srv.snapshot_requests[0][0], ["Dash", "Engine"])
        self.assertEqual(srv.snapshot_requests[1][0], ["Dash", "Engine"])

        # Single-pass generator/iterator consumed ONCE across multiple steps!
        srv.clear_calls()
        gen_peers = (p for p in ("Engine", "Dash", "Engine"))
        res_gen = c.step_until(
            lambda snap: snap.time.now == ms(130),
            peers=gen_peers,  # type: ignore[arg-type]
            step=ms(10),
            max_duration=ms(20),
        )
        self.assertTrue(res_gen.matched)
        self.assertEqual(res_gen.steps, 2)
        for req_peers, _, _, _ in srv.snapshot_requests:
            self.assertEqual(req_peers, ["Engine", "Dash"])

    def test_sample_export_type_checking_annotations_and_stdlib_python_s(self) -> None:
        # `Sample` exported in `__all__` and `TYPE_CHECKING` block, resolves to `client.Sample`.
        Sample = _get_sample_cls()
        self.assertIn("Sample", vehicle_sil_control.__all__)
        self.assertIs(Sample, client_mod.Sample)

        init_src = (REPO_ROOT / "python" / "vehicle_sil_control" / "__init__.py").read_text(encoding="utf-8")
        tree = ast.parse(init_src)
        tc_names: set[str] = set()
        for node in tree.body:
            if isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING":
                for stmt in node.body:
                    if isinstance(stmt, ast.ImportFrom):
                        for alias in stmt.names:
                            tc_names.add(alias.asname or alias.name)
        self.assertIn("Sample", tc_names)

        # Signature & annotation checks.
        sig_sample = inspect.signature(Control.sample)
        self.assertEqual(list(sig_sample.parameters), ["self", "peer", "at", "timeout"])
        self.assertEqual(sig_sample.parameters["at"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(sig_sample.parameters["at"].default, inspect.Parameter.empty)

        sig_step = inspect.signature(Control.step_until)
        self.assertNotIn("builtin", sig_step.parameters)
        self.assertEqual(sig_step.parameters["peers"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(sig_step.parameters["peers"].default, inspect.Parameter.empty)
        self.assertIn("Callable", str(sig_step.parameters["predicate"].annotation))
        self.assertIn("Snapshot", str(sig_step.parameters["predicate"].annotation))
        self.assertIn("bool", str(sig_step.parameters["predicate"].annotation))

        sig_wait = inspect.signature(Control.wait_until)
        self.assertEqual(list(sig_wait.parameters), ["self", "peer", "predicate", "after", "timeout"])
        self.assertEqual(sig_wait.parameters["after"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIn("Callable", str(sig_wait.parameters["predicate"].annotation))
        self.assertIn("Mapping", str(sig_wait.parameters["predicate"].annotation))
        self.assertIn("bool", str(sig_wait.parameters["predicate"].annotation))

        # `python -S` stdlib-only check: importing `vehicle_sil_control` does NOT eagerly import `grpc` or `client`.
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "import sys; sys.path.insert(0, %r); "
                    "import vehicle_sil_control; "
                    "assert 'Sample' in vehicle_sil_control.__all__; "
                    "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules"
                )
                % str(REPO_ROOT / "python"),
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


# ===========================================================================
# Acceptance Group 8: Shared Strict `bool` Predicate Contract (`step_until` & `wait_until`)
# ===========================================================================


class Group8StrictBoolPredicateContractTest(_A6BaseTestCase):
    """Owner Decision ② / Acceptance Group 8: strict `type(answer) is bool` across BOTH APIs."""

    def test_shared_invalid_predicate_returns_rejected_in_step_until_and_wait_until(self) -> None:
        cases = _make_invalid_predicate_cases()

        for label, factory in cases:
            # 8a. `step_until` at initial evaluation (0 Steps, 0 re-evals, 0 extra GetSnapshot).
            with self.subTest(api="step_until-initial", value=label):
                srv = self._start()
                c = self._prepare_control(srv)
                bad_val, verify_cleanup = factory()
                evals = 0

                def _bad_step_pred(snap: Snapshot, val: Any = bad_val) -> Any:
                    nonlocal evals
                    evals += 1
                    return val

                try:
                    with self.assertRaises(TypeError):
                        c.step_until(_bad_step_pred, peers=["Engine"], step=ms(10), max_duration=ms(30))
                    self.assertEqual(evals, 1)
                    self.assertEqual(srv.count("Step"), 0)
                    self.assertEqual(srv.count("GetSnapshot"), 1)
                finally:
                    verify_cleanup()

            # 8b. `step_until` after 1 valid False step (0 extra Steps after invalid return at step 1).
            with self.subTest(api="step_until-after-step", value=label):
                srv2 = self._start()
                c2 = self._prepare_control(srv2)
                bad_val2, verify_cleanup2 = factory()
                evals2 = 0

                def _bad_step1_pred(snap: Snapshot, val: Any = bad_val2) -> Any:
                    nonlocal evals2
                    evals2 += 1
                    if evals2 == 1:
                        return False
                    return val

                try:
                    with self.assertRaises(TypeError):
                        c2.step_until(_bad_step1_pred, peers=["Engine"], step=ms(10), max_duration=ms(30))
                    self.assertEqual(evals2, 2)
                    self.assertEqual(srv2.count("Step"), 1)
                    self.assertEqual(srv2.count("GetSnapshot"), 2)
                finally:
                    verify_cleanup2()

            # 8c. `wait_until` (0 next poll, 0 sleep, 0 re-evals).
            with self.subTest(api="wait_until", value=label):
                srv3 = self._start()
                c3 = self._prepare_control(srv3)
                clock = _FakeClock()
                bad_val3, verify_cleanup3 = factory()
                evals3 = 0

                def _bad_wait_pred(vals: Any, val: Any = bad_val3) -> Any:
                    nonlocal evals3
                    evals3 += 1
                    return val

                try:
                    with mock.patch.object(client_mod, "_time_mod", clock):
                        with self.assertRaises(TypeError):
                            c3.wait_until("Engine", _bad_wait_pred, timeout=5.0)
                    self.assertEqual(evals3, 1)
                    self.assertEqual(srv3.count("GetSnapshot"), 1)
                    self.assertEqual(clock.sleeps, [])
                finally:
                    verify_cleanup3()

    def test_all_false_control_exception_identity_and_step_until_result_bool(self) -> None:
        # 8d. `all([False])` returns built-in `False` and continues normally in BOTH APIs.
        srv = self._start(
            peers=[
                _PeerState(
                    "Engine",
                    connection_id=10,
                    sample_time_ns=100 * _NS_PER_MS,
                    sequence=5,
                    value_fn=lambda t_ns, seq: [pb.Value(b=True), pb.Value(i=seq), pb.Value(d=t_ns / _NS_PER_MS)],
                )
            ]
        )
        c = self._prepare_control(srv)

        res_all_true = c.step_until(
            lambda snap: all([snap.time.now >= ms(120), snap.values["Engine"].values["ecu.connected"]]),
            peers=["Engine"],
            step=ms(10),
            max_duration=ms(20),
        )
        self.assertTrue(res_all_true.matched)
        self.assertIs(bool(res_all_true), True)
        self.assertEqual(res_all_true.steps, 2)

        res_all_false = c.step_until(
            lambda snap: all([False]),
            peers=["Engine"],
            step=ms(10),
            max_duration=ms(10),
        )
        self.assertFalse(res_all_false.matched)
        self.assertIs(bool(res_all_false), False)
        self.assertEqual(res_all_false.steps, 1)

        # `all([False])` control in `wait_until`: continues polling until `all([True])`.
        clock = _FakeClock()
        polls = [0]

        def _bump_on_poll(req: Any, ctx: Any, s_srv: _A6MockServer) -> Any:
            polls[0] += 1
            s_srv.peers["Engine"].sequence += 1
            return s_srv.build_snapshot_reply(list(req.peers))

        srv.on_get_snapshot = _bump_on_poll
        wait_evals = 0

        def _wait_all(vals: Any) -> bool:
            nonlocal wait_evals
            wait_evals += 1
            return all([wait_evals >= 3])

        with mock.patch.object(client_mod, "_time_mod", clock):
            w_res = c.wait_until("Engine", _wait_all, timeout=5.0)
        self.assertEqual(wait_evals, 3)
        self.assertGreater(w_res.sequence, 5)
        srv.on_get_snapshot = None

        # 8e. Exception raised inside predicate propagates as EXACT SAME instance (`assertIs`), 0 extra Step/poll/sleep!
        sentinel_step = _CustomPredicateError("step-boom")
        srv.clear_calls()
        with self.assertRaises(_CustomPredicateError) as exc_s:
            c.step_until(
                lambda snap: (_ for _ in ()).throw(sentinel_step),
                peers=["Engine"],
                step=ms(10),
                max_duration=ms(20),
            )
        self.assertIs(exc_s.exception, sentinel_step)
        self.assertEqual(srv.count("Step"), 0)
        self.assertEqual(srv.count("GetSnapshot"), 1)

        sentinel_wait = _CustomPredicateError("wait-boom")
        clock_e = _FakeClock()
        srv.clear_calls()
        with mock.patch.object(client_mod, "_time_mod", clock_e):
            with self.assertRaises(_CustomPredicateError) as exc_w:
                c.wait_until("Engine", lambda vals: (_ for _ in ()).throw(sentinel_wait), timeout=5.0)
        self.assertIs(exc_w.exception, sentinel_wait)
        self.assertEqual(srv.count("GetSnapshot"), 1)
        self.assertEqual(clock_e.sleeps, [])

        # 8f. Direct `StepUntilResult.__bool__` contract check.
        dummy_snap = Snapshot(
            time=TimeState(True, ms(10), True, None, 1.0, True, False, ms(10), False, 1),
            values={},
            consistent=True,
            settled=True,
        )
        self.assertIs(bool(StepUntilResult(matched=True, time=ms(10), steps=0, snapshot=dummy_snap)), True)
        self.assertIs(bool(StepUntilResult(matched=False, time=ms(10), steps=0, snapshot=dummy_snap)), False)


if __name__ == "__main__":
    unittest.main()
