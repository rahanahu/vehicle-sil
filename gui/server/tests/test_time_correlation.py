"""Permanent unit and HTTP/WS integration tests for `POST /api/time` command correlation (R1/R2/R3).

Covers deterministic in-process HTTP + WebSocket tests with controllable `FakeRun` (disjoint tab IDs,
StepCoordinator ID sharing & 409 exclusion, intervening/wrong-source filtering, early WS state reconciliation,
command-before-drain race, drain timeout/shutdown/unsent-pause hardening, post-send `mutated: true` vs pre-send
`mutated: false` error contracts, startup/checking non-blocking waits, and legacy coexistence).
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import aiohttp
import pytest
from conftest import Client, is_synced, scaled
from fake_runtime import FakeRun, in_process_gui

import vehicle_sil_gui.run_manager as run_manager_mod
from vehicle_sil_gui.contracts import TimeCommandAck
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
from vehicle_sil_gui.step_coordinator import MAX_SAFE_WIRE_ID, _COMMAND_ID_BASE

MS = 1_000_000


def _write_simple_config(tmp_path: Path) -> Path:
    root = tmp_path / "root"
    root.mkdir(parents=True, exist_ok=True)
    (root / "simple.yaml").write_text("vehicle_sil_simulation: 3\nparticipants: []\n", encoding="utf-8")
    return root


async def _wait_cond(pred, *, timeout: float = 5.0) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not pred():
        if loop.time() >= deadline:
            return False
        await asyncio.sleep(0.005)
    return True


def _emit_state(
    run: FakeRun,
    *,
    rev: int,
    phase: str = "running",
    paused: bool = True,
    paused_at_ms: int | None = 0,
    holding: bool = False,
    time_epoch: int = 1,
    speed: float | str = 1.0,
    stop_requests: int = 0,
) -> dict[str, Any]:
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    not_running = {"ok": False, "reason": "not-running", "message": "not running", "caution": None}
    allowed_entry = not_running if phase in ("stopping", "ended") else ok
    return run.emit(
        "state",
        rev=rev,
        phase=phase,
        paused=paused,
        paused_at_ms=paused_at_ms,
        paused_at_ns=paused_at_ms * MS if paused_at_ms is not None else None,
        holding=holding,
        time_epoch=time_epoch,
        speed=speed,
        pacing="not-paced",
        stop={"requests": stop_requests, "mode": "graceful" if stop_requests else "none"},
        scenario=False,
        handed_over=False,
        scenario_over_at_ms=None,
        allowed={
            "pause": allowed_entry,
            "resume": allowed_entry,
            "step": {**allowed_entry, "min_ms": 1, "max_ms": 10**12},
            "run_until": allowed_entry,
            "speed": {**allowed_entry, "min": 1e-6, "max": 1e6},
            "write": allowed_entry,
        },
        outside=[],
    )


def _emit_command(
    run: FakeRun,
    *,
    command: str | None,
    cmd_id: int | None,
    accepted: bool,
    source: str = "stdin",
    reason: str | None = None,
    message: str | None = None,
    time_epoch: int = 1,
    ms: int | None = None,
    at_ms: int | None = None,
) -> dict[str, Any]:
    extra: dict[str, Any] = {}
    if ms is not None:
        extra["ms"] = ms
    if at_ms is not None:
        extra["at_ms"] = at_ms
    return run.emit(
        "command",
        command=command,
        source=source,
        accepted=accepted,
        reason=reason,
        message=message,
        id=cmd_id,
        time_epoch=time_epoch,
        **extra,
    )


class _SettledPausedSource:
    """Minimal Variable Source that starts settled at paused t=0 so unsettle() bumps `_epoch` cleanly."""

    def __init__(self) -> None:
        self.sink = None
        self.time = TimeInfo(now_ns=0, paused=True, running=True, ended=False, holding=True, time_epoch=1)
        self.samples = {"Engine": ListSample("e1", 0, 1, [0.0])}

    def start(self, sink: Any) -> None:
        self.sink = sink
        sink.on_peers(
            [
                PeerInfo(
                    name="Engine",
                    incarnation="e1",
                    connected=True,
                    variables=[
                        {
                            "name": "speed",
                            "type": "real",
                            "role": "output",
                            "unit": "rpm",
                            "min": None,
                            "max": None,
                            "step": None,
                            "description": "",
                            "enum": [],
                            "availability": None,
                        }
                    ],
                )
            ],
            [],
        )
        sink.on_time(self.time)
        sink.on_synced()

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        return SnapshotInfo(
            time=self.time,
            samples={p: self.samples.get(p) for p in peers},
            consistent=True,
            settled=True,
            peer_settled={p: True for p in peers},
        )

    async def close(self) -> None:
        return


# ==============================================================================
# Part A: Deterministic in-process real HTTP + WS probes (Probes 1-8)
# ==============================================================================


def test_probe1_two_tabs_same_id_and_omitted_id_zero_collision(tmp_path: Path) -> None:
    """Probe 1: Two concurrent tabs sending identical `id: 1` (and both omitting `id`) never collide or overwrite waiters."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # Case 1a: Two tabs both send explicit `id: 1` concurrently with different commands.
            tab_a = asyncio.create_task(
                app.client.post("api/time", {"command": "step", "ms": 20, "id": 1, "wait": True, **target})
            )
            tab_b = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 2, "id": 1, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            assert app.server.runs.time_waiters.pending_count(rid) == 2

            sent_by_cmd = {c["command"]: c for c in fake_run.time_commands}
            wid_step = sent_by_cmd["step"]["id"]
            wid_speed = sent_by_cmd["speed"]["id"]
            assert wid_step != wid_speed and wid_step != 1 and wid_speed != 1

            # Respond OUT OF ORDER (speed first, step refused second) to prove exact correlation.
            _emit_command(fake_run, command="speed", cmd_id=wid_speed, accepted=True, time_epoch=1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=wid_step,
                accepted=False,
                reason="epoch-mismatch",
                message="stale epoch",
                time_epoch=1,
            )

            (st_a, body_a), (st_b, body_b) = await asyncio.gather(tab_a, tab_b)
            assert st_a == 200 and st_b == 200
            TimeCommandAck.model_validate(body_a)
            TimeCommandAck.model_validate(body_b)
            assert body_a["command"]["id"] == 1
            assert body_a["decision"]["id"] == wid_step
            assert body_a["decision"]["accepted"] is False and body_a["decision"]["reason"] == "epoch-mismatch"
            assert body_b["command"]["id"] == 1
            assert body_b["decision"]["id"] == wid_speed
            assert body_b["decision"]["accepted"] is True
            assert app.server.runs.time_waiters.pending_count() == 0

            # Case 1b: Two tabs both OMIT `id` concurrently with the SAME command (`speed`).
            fake_run.time_commands.clear()
            tab_c = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 3, "wait": True, **target})
            )
            tab_d = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 4, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            assert app.server.runs.time_waiters.pending_count(rid) == 2

            by_val = {c["value"]: c["id"] for c in fake_run.time_commands}
            wid_c, wid_d = by_val[3.0], by_val[4.0]
            assert wid_c != wid_d

            _emit_command(fake_run, command="speed", cmd_id=wid_d, accepted=False, reason="outside-real-time", message="locked")
            _emit_command(fake_run, command="speed", cmd_id=wid_c, accepted=True, time_epoch=1)

            (st_c, body_c), (st_d, body_d) = await asyncio.gather(tab_c, tab_d)
            assert st_c == 200 and st_d == 200
            assert "id" not in body_c["command"] and body_c["decision"]["id"] == wid_c and body_c["decision"]["accepted"] is True
            assert "id" not in body_d["command"] and body_d["decision"]["id"] == wid_d and body_d["decision"]["accepted"] is False
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_probe2_step_coordinator_disjoint_ids_and_409_rejection(tmp_path: Path) -> None:
    """Probe 2: Standalone `/api/time` and `StepCoordinator` share one monotonic ID sequence and enforce 409 `step-in-progress`."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        src = _SettledPausedSource()
        async with in_process_gui(root, variables=True, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            fake_run.emit("control_server", address="127.0.0.1:12345")
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            # Launch a composite step-and-read that waits in Stage 5 (`wait-command`).
            step_task = asyncio.create_task(
                app.client.post(f"api/runs/{rid}/step-and-read", {"instance": inst, "step_ms": 20})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            step_cmd_id = fake_run.time_commands[0]["id"]

            # Conflicting standalone advancing commands immediately return 409 step-in-progress (mutated: False, 0 waiters).
            for conflicting in (
                {"command": "step", "ms": 10, "wait": True, **target},
                {"command": "run_until", "at_ms": 50, "wait": True, **target},
                {"command": "resume", "wait": True, **target},
            ):
                code, err = await app.client.post("api/time", conflicting)
                assert code == 409 and err["error"]["code"] == "step-in-progress", (code, err)
                assert err["error"]["detail"]["mutated"] is False
            assert len(fake_run.time_commands) == 1
            assert app.server.runs.time_waiters.pending_count() == 0

            # Non-conflicting standalone `speed` (`wait: true`) gets a strictly distinct wire ID from StepCoordinator.
            speed_task = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 2, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            speed_cmd_id = fake_run.time_commands[1]["id"]
            assert speed_cmd_id != step_cmd_id and speed_cmd_id > step_cmd_id

            # Resolve speed first, then finish StepCoordinator cleanly.
            _emit_command(fake_run, command="speed", cmd_id=speed_cmd_id, accepted=True, time_epoch=1)
            sp_st, sp_body = await speed_task
            assert sp_st == 200 and sp_body["decision"]["accepted"] is True and sp_body["decision"]["id"] == speed_cmd_id

            _emit_command(fake_run, command="step", cmd_id=step_cmd_id, accepted=True, ms=20, at_ms=20, time_epoch=2)
            src.time = TimeInfo(now_ns=20 * MS, paused=True, running=True, ended=False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            comp_st, comp_body = await step_task
            assert comp_st == 200 and comp_body["status"] == "ok"

            # Follow-up standalone command also allocates a strictly higher ID (never collides with step_cmd_id or speed_cmd_id).
            t_next = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 3)
            next_id = fake_run.time_commands[2]["id"]
            assert len({step_cmd_id, speed_cmd_id, next_id}) == 3
            _emit_command(fake_run, command="pause", cmd_id=next_id, accepted=True, time_epoch=3)
            st_p, body_p = await t_next
            assert st_p == 200 and body_p["decision"]["accepted"] is True
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_probe3_intervening_commands_and_wrong_source_never_corrupt_waiter(tmp_path: Path) -> None:
    """Probe 3: Intervening commands, non-stdin sources, wrong command names, and missing IDs never falsely resolve a waiter."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        src = _SettledPausedSource()
        async with in_process_gui(root, variables=True, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            fake_run.emit("control_server", address="127.0.0.1:12345")
            run = app.server.runs.current
            assert run is not None
            await run.variables.refresh(["Engine"])
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)
            epoch_before = run.variables._epoch

            step_task = asyncio.create_task(
                app.client.post(
                    "api/time",
                    {"command": "step", "ms": 25, "if_time_epoch": 1, "wait": True, **target},
                )
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid = fake_run.time_commands[0]["id"]
            # Must NOT unsettle before Runner accepts!
            assert run.variables._epoch == epoch_before

            # Noise 1: Another tab's `speed` and `pause` commands on stdin with different IDs.
            _emit_command(fake_run, command="speed", cmd_id=wid + 99, accepted=True, source="stdin", time_epoch=1)
            _emit_command(fake_run, command="pause", cmd_id=wid + 100, accepted=True, source="stdin", time_epoch=2)
            # Noise 2: Same ID `wid` and command `"step"` but from `control_server` (source != "stdin")!
            _emit_command(fake_run, command="step", cmd_id=wid, accepted=True, source="control_server", ms=25, at_ms=25, time_epoch=2)
            # Noise 3: Same ID `wid` and `source="stdin"` but wrong command name `"pause"`.
            _emit_command(fake_run, command="pause", cmd_id=wid, accepted=True, source="stdin", time_epoch=2)
            # Noise 4: `id: None` on stdin.
            _emit_command(fake_run, command="step", cmd_id=None, accepted=True, source="stdin", ms=25, at_ms=25, time_epoch=2)

            await asyncio.sleep(0)
            assert not step_task.done()
            assert app.server.runs.time_waiters.pending_count(rid) == 1
            assert run.variables._epoch == epoch_before

            # Real matching refusal arrives -> resolves waiter, MUST NOT unsettle variables!
            _emit_command(
                fake_run,
                command="step",
                cmd_id=wid,
                accepted=False,
                source="stdin",
                reason="epoch-mismatch",
                message="expected 1, current 2",
                time_epoch=2,
            )
            code, body = await step_task
            assert code == 200
            assert body["decision"]["accepted"] is False
            assert body["decision"]["reason"] == "epoch-mismatch"
            assert run.variables._epoch == epoch_before  # Refused step NEVER unsettles!

            # Now send an accepted step -> unsettles ONCE upon Runner acceptance.
            step_ok = asyncio.create_task(
                app.client.post(
                    "api/time",
                    {"command": "step", "ms": 25, "if_time_epoch": 2, "wait": True, **target},
                )
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            wid2 = fake_run.time_commands[1]["id"]
            assert run.variables._epoch == epoch_before
            _emit_command(fake_run, command="step", cmd_id=wid2, accepted=True, source="stdin", ms=25, at_ms=25, time_epoch=3)
            code2, body2 = await step_ok
            assert code2 == 200 and body2["decision"]["accepted"] is True and body2["decision"]["time_epoch"] == 3
            assert run.variables._epoch == epoch_before + 1
            await fake_run.finish()

    asyncio.run(main())


def test_probe4_same_ws_batch_and_early_state_before_http_reconciliation(tmp_path: Path) -> None:
    """Probe 4: Client reconciler catches WS `state` arriving before HTTP returns without bypassing acceptance proof."""
    root = _write_simple_config(tmp_path)

    def _reconcile_move(
        decision: dict[str, Any],
        seen_states: list[dict[str, Any]],
    ) -> tuple[str, str | None]:
        """Minimal PR2 client-side reconciler for `step`/`run_until` after HTTP 200 returns."""
        if not decision["accepted"]:
            return "refused", decision.get("reason") or "refused"
        expected_epoch = decision.get("time_epoch")
        at_ms = decision.get("at_ms")
        if not isinstance(expected_epoch, int) or not isinstance(at_ms, int):
            return "unknown", "no-answer"
        target_ns = at_ms * MS
        for st in seen_states:
            ev_epoch = st.get("time_epoch")
            if not isinstance(ev_epoch, int) or ev_epoch < expected_epoch:
                continue
            if ev_epoch > expected_epoch:
                return "interrupted", "epoch-mismatch"
            if st.get("paused") is True:
                if st.get("holding") is True:
                    return "interrupted", "holding-not-cleared"
                paused_ns = st.get("paused_at_ns")
                if paused_ns == target_ns:
                    return "completed", None
                if isinstance(paused_ns, int) and paused_ns > target_ns:
                    return "interrupted", "overshoot"
                return "interrupted", "early-pause"
        return "moving", None

    async def main() -> None:
        async with in_process_gui(root) as app:
            sock = await app.client.ws()
            await sock.until(is_synced)
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "state")

            # Case 4a: Runner emits `command` + target `state` + subsequent tab's `state(epoch=3)`
            # ALL in the same tick BEFORE client handles HTTP response!
            idx_before = len(sock.received)
            http_task = asyncio.create_task(
                app.client.post("api/time", {"command": "step", "ms": 25, "if_time_epoch": 1, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="step", cmd_id=wid, accepted=True, ms=25, at_ms=25, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=25, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=25, holding=False, time_epoch=3)

            # Force client WS to drain BOTH states BEFORE inspecting HTTP result.
            await sock.until(
                lambda m: m["type"] == "event"
                and m["event"]["event"] == "state"
                and m["event"].get("time_epoch") == 3
            )
            code, body = await http_task
            assert code == 200
            seen_states = [
                m["event"]
                for m in sock.received[idx_before:]
                if m["type"] == "event" and m["event"]["event"] == "state"
            ]
            assert _reconcile_move(body["decision"], seen_states) == ("completed", None)

            # Case 4b: Runner refuses `step` (`epoch-mismatch`), while an early WS `state` matching target_ns arrives
            # before HTTP returns -> acceptance proof MUST NOT be bypassed!
            idx_before2 = len(sock.received)
            http_refused = asyncio.create_task(
                app.client.post("api/time", {"command": "step", "ms": 25, "if_time_epoch": 1, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            wid2 = fake_run.time_commands[1]["id"]
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=50, holding=False, time_epoch=3)
            _emit_command(
                fake_run, command="step", cmd_id=wid2, accepted=False, reason="epoch-mismatch", message="stale", time_epoch=3
            )
            await sock.until(
                lambda m: m["type"] == "event"
                and m["event"]["event"] == "state"
                and m["event"].get("rev") == 4
            )
            code2, body2 = await http_refused
            assert code2 == 200
            seen_states2 = [
                m["event"]
                for m in sock.received[idx_before2:]
                if m["type"] == "event" and m["event"]["event"] == "state"
            ]
            assert _reconcile_move(body2["decision"], seen_states2) == ("refused", "epoch-mismatch")

            await sock.close()
            await fake_run.finish()

    asyncio.run(main())


def test_probe5_command_event_arriving_before_drain_completes(tmp_path: Path) -> None:
    """Probe 5: Pre-registered waiter catches `event: "command"` even when it arrives before `drain()` returns."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # Subcase 5a: command event arrives while drain() is gated, then drain() succeeds.
            fake_run.drain_gate = asyncio.Event()
            req = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid = fake_run.time_commands[0]["id"]
            assert not req.done()
            # Emit Runner's command event BEFORE releasing drain_gate!
            _emit_command(fake_run, command="pause", cmd_id=wid, accepted=True, time_epoch=2)
            assert app.server.runs.time_waiters.pending_count(rid) == 0
            fake_run.drain_gate.set()
            code, body = await req
            assert code == 200 and body["decision"]["accepted"] is True and body["decision"]["time_epoch"] == 2

            # Subcase 5b: command event arrives BEFORE drain() completes AND drain() then returns False (EOF after reply).
            fake_run.drain_gate = asyncio.Event()
            fake_run.drain_ok = False
            req2 = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 2, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            wid2 = fake_run.time_commands[1]["id"]
            _emit_command(fake_run, command="speed", cmd_id=wid2, accepted=True, time_epoch=2)
            fake_run.drain_gate.set()
            code2, body2 = await req2
            assert code2 == 200 and body2["decision"]["accepted"] is True and body2["decision"]["id"] == wid2

            # Subcase 5c: drain() returns False WITHOUT any command event -> 409 not-running with detail.mutated=True!
            fake_run.drain_gate = None
            fake_run.drain_ok = False
            code3, err3 = await app.client.post("api/time", {"command": "pause", "wait": True, **target})
            assert code3 == 409 and err3["error"]["code"] == "not-running", err3
            assert err3["error"]["detail"]["mutated"] is True
            assert err3["error"]["detail"]["command"] == "pause"
            assert err3["error"]["detail"]["reason"] == "not-running"

            # Subcase 5d: Runner emits refused command with command=None matching wire_id -> decision.command falls back cleanly.
            fake_run.drain_ok = True
            req4 = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 4)
            wid4 = fake_run.time_commands[3]["id"]
            _emit_command(fake_run, command=None, cmd_id=wid4, accepted=False, reason="run-changed", message="wrong run")
            code4, body4 = await req4
            assert code4 == 200
            TimeCommandAck.model_validate(body4)
            assert body4["decision"]["accepted"] is False
            assert body4["decision"]["command"] == "pause"
            assert body4["decision"]["reason"] == "run-changed"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_probe6_failures_after_send_cleanup_no_leaks_no_id_reuse(tmp_path: Path) -> None:
    """Probe 6: Timeout, HTTP disconnect, launcher exit, run end, and server shutdown clean up waiters without ID reuse or misattribution."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        src = _SettledPausedSource()
        async with in_process_gui(root, variables=True, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            fake_run.emit("control_server", address="127.0.0.1:12345")
            run = app.server.runs.current
            assert run is not None
            await run.variables.refresh(["Engine"])
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # Pre-send session-changed & not-running refusals on `wait: true` carry `detail.mutated == False`.
            sc_code, sc_err = await app.client.post(
                "api/time",
                {"command": "pause", "wait": True, "run_id": f"{rid}-wrong", "instance": inst},
            )
            assert sc_code == 409 and sc_err["error"]["code"] == "session-changed"
            assert sc_err["error"]["detail"] == {"mutated": False}

            fake_run.input_open = False
            nr_code, nr_err = await app.client.post(
                "api/time",
                {"command": "pause", "wait": True, **target},
            )
            assert nr_code == 409 and nr_err["error"]["code"] == "not-running"
            assert nr_err["error"]["detail"] == {"mutated": False}
            fake_run.input_open = True

            # Pre-send failure inside send_time() (can_send() True -> send_time() returns False) carries mutated=False.
            orig_send = fake_run.send_time
            fake_run.send_time = lambda _cmd: False  # type: ignore[method-assign]
            try:
                ps_code, ps_err = await app.client.post("api/time", {"command": "pause", "wait": True, **target})
            finally:
                fake_run.send_time = orig_send  # type: ignore[method-assign]
            assert ps_code == 409 and ps_err["error"]["code"] == "not-running"
            assert ps_err["error"]["detail"]["mutated"] is False
            assert app.server.runs.time_waiters.pending_count(rid) == 0

            # 6a. Timeout -> 504 command-timeout with detail.mutated=True, waiter removed, ID never reused, late acceptance still unsettles without misattribution.
            epoch0 = run.variables._epoch
            code_to, err_to = await app.client.post(
                "api/time",
                {"command": "step", "ms": 10, "wait": True, "wait_timeout_ms": 40, **target},
            )
            assert code_to == 504 and err_to["error"]["code"] == "command-timeout", err_to
            wid_to = err_to["error"]["detail"]["id"]
            assert err_to["error"]["detail"]["mutated"] is True
            assert err_to["error"]["detail"]["reason"] == "command-timeout"
            assert app.server.runs.time_waiters.pending_count(rid) == 0
            assert run.variables._epoch == epoch0

            # Start a fresh waiter -> MUST get a strictly new wire_id (never reuses wid_to).
            fresh_task = asyncio.create_task(
                app.client.post("api/time", {"command": "step", "ms": 10, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            wid_fresh = fake_run.time_commands[1]["id"]
            assert wid_fresh != wid_to

            # Late response for timed-out `wid_to` arrives -> does NOT resolve `fresh_task`, DOES unsettle variables!
            _emit_command(fake_run, command="step", cmd_id=wid_to, accepted=True, ms=10, at_ms=10, time_epoch=2)
            await asyncio.sleep(0)
            assert not fresh_task.done()
            assert run.variables._epoch == epoch0 + 1

            # Resolve fresh_task cleanly.
            _emit_command(fake_run, command="step", cmd_id=wid_fresh, accepted=False, reason="not-paused", message="moving", time_epoch=2)
            code_f, body_f = await fresh_task
            assert code_f == 200 and body_f["decision"]["id"] == wid_fresh and body_f["decision"]["accepted"] is False

            # 6b. HTTP client disconnect -> server cancels handler, cleans up waiter, never reuses ID.
            raw_session = aiohttp.ClientSession()
            raw_client = Client(app.client.gui, raw_session)
            try:
                disc_req = asyncio.create_task(
                    raw_client.post("api/time", {"command": "pause", "wait": True, "wait_timeout_ms": 10000, **target})
                )
                assert await _wait_cond(lambda: len(fake_run.time_commands) == 3)
                assert app.server.runs.time_waiters.pending_count(rid) == 1
                wid_disc = fake_run.time_commands[2]["id"]
                disc_req.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await disc_req
                await raw_session.close()
                # Closing the TCP socket wakes aiohttp handler cancellation; wait for waiter cleanup.
                assert await _wait_cond(lambda: app.server.runs.time_waiters.pending_count(rid) == 0)
            finally:
                if not raw_session.closed:
                    await raw_session.close()

            # Late response for disconnected request causes zero errors.
            _emit_command(fake_run, command="pause", cmd_id=wid_disc, accepted=True, time_epoch=3)

            # 6c. Launcher exit while waiter is pending -> 409 not-running immediately, zero leaked waiters.
            exit_task = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, "wait_timeout_ms": 10000, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 4)
            assert fake_run.time_commands[3]["id"] != wid_disc
            fake_run.exit_process(returncode=1)
            code_ex, err_ex = await exit_task
            assert code_ex == 409 and err_ex["error"]["code"] == "not-running", err_ex
            assert err_ex["error"]["detail"]["mutated"] is True
            assert err_ex["error"]["detail"]["reason"] == "run-ended"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish(returncode=1)

            # 6d. Run end via `result` event while waiter is pending -> 409 not-running (mutated=True), zero leaked waiters.
            st2, run2_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st2 == 200
            rid2 = run2_body["run_id"]
            t2 = {"run_id": rid2, "instance": inst}
            fake_run2 = app.runtime.runs[1]
            _emit_state(fake_run2, rev=1, paused=True, paused_at_ms=0, time_epoch=1)
            res_task = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, "wait_timeout_ms": 10000, **t2})
            )
            assert await _wait_cond(lambda: len(fake_run2.time_commands) == 1)
            fake_run2.emit("result", result={"result": "stopped"})
            code_res, err_res = await res_task
            assert code_res == 409 and err_res["error"]["code"] == "not-running", err_res
            assert err_res["error"]["detail"]["mutated"] is True
            assert err_res["error"]["detail"]["reason"] == "run-ended"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run2.finish()

            # 6e. Server shutdown while waiter is pending -> 503 shutting-down (mutated=True) immediately, zero leaked waiters.
            st3, run3_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st3 == 200
            rid3 = run3_body["run_id"]
            t3 = {"run_id": rid3, "instance": inst}
            fake_run3 = app.runtime.runs[2]
            _emit_state(fake_run3, rev=1, paused=True, paused_at_ms=0, time_epoch=1)
            shut_task = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, "wait_timeout_ms": 10000, **t3})
            )
            assert await _wait_cond(lambda: len(fake_run3.time_commands) == 1)
            app.server.runs.begin_shutdown()
            code_sh, err_sh = await shut_task
            assert code_sh == 503 and err_sh["error"]["code"] == "shutting-down", err_sh
            assert err_sh["error"]["detail"]["mutated"] is True
            assert err_sh["error"]["detail"]["reason"] == "shutting-down"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run3.finish()

    asyncio.run(main())


def test_probe7a_non_blocking_during_checking_pre_lock_wait(tmp_path: Path) -> None:
    """Probe 7a (simulated checking before `set_time_lock`): `send_time` holds no lock so `GET`/`speed`/`stop` never block."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            # Simulate `checking` phase before C++ `set_time_lock()` where non-stop commands sit in `s.waiting`.
            fake_run.emit("phase", phase="checking")

            pause_task = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, "wait_timeout_ms": 10000, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid_pause = fake_run.time_commands[0]["id"]
            assert not pause_task.done()

            # While `pause` is waiting on Runner's `s.waiting` queue, `GET /api/session` and `POST /api/stop-session`
            # MUST complete immediately without blocking!
            g_st, g_body = await app.client.get("api/session")
            assert g_st == 200 and g_body["session"]["id"] == rid

            stop_st, stop_body = await app.client.post("api/stop-session", {**target, "force": False})
            assert stop_st == 200 and stop_body["run_id"] == rid
            assert fake_run.stops == ["graceful"]
            assert not pause_task.done()

            # C++ `detach()` calls `answer_waiting()`, refusing queued `pause` with `not-running` during `stopping` phase.
            fake_run.emit("phase", phase="stopping")
            _emit_command(
                fake_run,
                command="pause",
                cmd_id=wid_pause,
                accepted=False,
                reason="not-running",
                message="the simulation is stopping: pause is refused once a stop has been requested",
                time_epoch=0,
            )
            p_st, p_body = await pause_task
            assert p_st == 200
            assert p_body["decision"]["accepted"] is False and p_body["decision"]["reason"] == "not-running"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

            # Subcase 7a-2: `starting` phase (`ControlStage::SettingUp` after `set_time_lock()`, before `attach()`):
            # `pause` is accepted immediately, `step` is refused `not-set-up`, and `GET`/`stop` stay non-blocking.
            st2, run2_body = await app.client.post("api/run", {"file": "simple.yaml"})
            assert st2 == 200
            rid2 = run2_body["run_id"]
            t2 = {"run_id": rid2, "instance": inst}
            fake_run2 = app.runtime.runs[1]
            fake_run2.emit("phase", phase="starting")
            _emit_state(fake_run2, rev=1, phase="starting", paused=False, paused_at_ms=None, time_epoch=0)

            p2_task = asyncio.create_task(app.client.post("api/time", {"command": "pause", "wait": True, **t2}))
            s2_task = asyncio.create_task(app.client.post("api/time", {"command": "step", "ms": 10, "wait": True, **t2}))
            assert await _wait_cond(lambda: len(fake_run2.time_commands) == 2)
            by_cmd = {c["command"]: c["id"] for c in fake_run2.time_commands}
            _emit_command(fake_run2, command="pause", cmd_id=by_cmd["pause"], accepted=True, time_epoch=1)
            _emit_command(
                fake_run2,
                command="step",
                cmd_id=by_cmd["step"],
                accepted=False,
                reason="not-set-up",
                message="the simulation has not been set up yet: step works once the simulation stands still",
                time_epoch=1,
            )
            (p2_st, p2_body), (s2_st, s2_body) = await asyncio.gather(p2_task, s2_task)
            assert p2_st == 200 and p2_body["decision"]["accepted"] is True and p2_body["decision"]["time_epoch"] == 1
            assert s2_st == 200 and s2_body["decision"]["accepted"] is False and s2_body["decision"]["reason"] == "not-set-up"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run2.finish()

    asyncio.run(main())


def test_probe8_legacy_client_coexistence(tmp_path: Path) -> None:
    """Probe 8: Legacy clients omitting `wait` keep exact `{run_id, command}` + explicit `id` even concurrently with `wait: true`."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # New client starts correlated `wait: true` with explicit `id: 7`.
            new_task = asyncio.create_task(
                app.client.post("api/time", {"command": "speed", "value": 2, "id": 7, "wait": True, **target})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid_new = fake_run.time_commands[0]["id"]
            assert wid_new != 7

            # Legacy client concurrently sends explicit `id: 7` WITHOUT `wait`: returns immediately with exact legacy shape!
            leg_st, leg_body = await app.client.post(
                "api/time", {"command": "speed", "value": 3, "id": 7, **target}
            )
            assert leg_st == 200
            assert leg_body == {"run_id": rid, "command": {"command": "speed", "value": 3.0, "id": 7}}
            assert fake_run.time_commands[1] == {"command": "speed", "value": 3.0, "id": 7}

            # Runner emits legacy `id: 7` first -> does NOT resolve new client's waiter!
            _emit_command(fake_run, command="speed", cmd_id=7, accepted=True, time_epoch=1)
            await asyncio.sleep(0)
            assert not new_task.done()

            # Runner emits new client's `wid_new` -> resolves new client cleanly.
            _emit_command(fake_run, command="speed", cmd_id=wid_new, accepted=True, time_epoch=1)
            new_st, new_body = await new_task
            assert new_st == 200
            assert new_body["command"] == {"command": "speed", "value": 2.0, "id": 7}
            assert new_body["decision"]["accepted"] is True and new_body["decision"]["id"] == wid_new
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_old_owner_release_does_not_evict_newer_waiter(tmp_path: Path) -> None:
    """Command ID reuse safety (2): stale `discard`/`cancel_unsent` for an old waiter never evicts a newer waiter."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            waiters = app.server.runs.time_waiters
            rid = "run-old-owner"
            wid = waiters.allocate_id(rid)

            old_waiter = waiters.register(rid, wid, "step", advancing=True)
            waiters.discard(rid, wid, old_waiter)
            assert waiters.pending_count(rid) == 0

            # A newer waiter now occupies `(rid, wid)`.
            new_waiter = waiters.register(rid, wid, "step", advancing=True)
            assert waiters.pending_count(rid) == 1

            # Late cleanup for `old_waiter` MUST be a no-op for `new_waiter` and its advancing flag.
            waiters.discard(rid, wid, old_waiter)
            waiters.cancel_unsent(rid, wid, old_waiter)
            assert waiters.pending_count(rid) == 1
            assert waiters.is_in_flight(rid, wid) is True
            assert not new_waiter.future.done()

            accepted_advances = 0

            def _on_advance() -> None:
                nonlocal accepted_advances
                accepted_advances += 1

            ev = {
                "event": "command",
                "source": "stdin",
                "command": "step",
                "id": wid,
                "accepted": True,
                "ms": 10,
                "at_ms": 10,
                "time_epoch": 2,
            }
            waiters.on_launcher_event(rid, ev, on_accept_advancing=_on_advance)
            assert new_waiter.future.done()
            assert new_waiter.future.result() == ("command", ev)
            assert accepted_advances == 1
            assert waiters.pending_count(rid) == 0
            assert waiters.is_in_flight(rid, wid) is False

    asyncio.run(main())


def test_same_id_after_cancel_never_misattributes_delayed_event(tmp_path: Path) -> None:
    """Command ID reuse safety (3): Tab 1 (`id: 1, wait: true`) cancels -> Tab 2 (`id: 1, wait: true`) ignores Tab 1's delayed event."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # Tab 1 sends `id: 1, wait: true`, then disconnects/cancels before Runner answers.
            tab1_session = aiohttp.ClientSession()
            tab1_client = Client(app.client.gui, tab1_session)
            try:
                tab1_task = asyncio.create_task(
                    tab1_client.post(
                        "api/time",
                        {"command": "step", "ms": 20, "id": 1, "wait": True, "wait_timeout_ms": 10000, **target},
                    )
                )
                assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
                wid_tab1 = fake_run.time_commands[0]["id"]
                assert wid_tab1 != 1
                tab1_task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await tab1_task
                await tab1_session.close()
                assert await _wait_cond(lambda: app.server.runs.time_waiters.pending_count(rid) == 0)
            finally:
                if not tab1_session.closed:
                    await tab1_session.close()

            # Tab 2 sends the exact same `id: 1, wait: true` -> receives a strictly distinct wire_id.
            tab2_task = asyncio.create_task(
                app.client.post(
                    "api/time",
                    {"command": "step", "ms": 20, "id": 1, "wait": True, "wait_timeout_ms": 10000, **target},
                )
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 2)
            wid_tab2 = fake_run.time_commands[1]["id"]
            assert wid_tab2 != wid_tab1 and wid_tab2 != 1

            # Delayed Runner `command` event for Tab 1's `wid_tab1` arrives -> MUST NOT settle Tab 2!
            _emit_command(fake_run, command="step", cmd_id=wid_tab1, accepted=True, ms=20, at_ms=20, time_epoch=2)
            await asyncio.sleep(0)
            assert not tab2_task.done()
            assert app.server.runs.time_waiters.pending_count(rid) == 1

            # Runner's event for Tab 2's own `wid_tab2` arrives -> settles Tab 2 cleanly.
            _emit_command(
                fake_run,
                command="step",
                cmd_id=wid_tab2,
                accepted=False,
                reason="not-paused",
                message="moving",
                time_epoch=2,
            )
            st2, body2 = await tab2_task
            assert st2 == 200
            TimeCommandAck.model_validate(body2)
            assert body2["command"]["id"] == 1
            assert body2["decision"]["id"] == wid_tab2
            assert body2["decision"]["accepted"] is False
            assert body2["decision"]["reason"] == "not-paused"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_legacy_wait_false_explicit_id_collision_guard(tmp_path: Path) -> None:
    """Legacy `wait: false` passing an in-flight server wire ID is rejected pre-send (`mutated: false`, 0 stdin writes)."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        src = _SettledPausedSource()
        async with in_process_gui(root, variables=True, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            fake_run.emit("control_server", address="127.0.0.1:12345")
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            coord = app.server.runs.step_coord
            future_caller_id = coord._command_seq + 50

            # 1. Active `wait: true` waiter: passing `future_caller_id` must NOT pollute `_external_command_ids`.
            wait_task = asyncio.create_task(
                app.client.post(
                    "api/time",
                    {"command": "speed", "value": 2, "id": future_caller_id, "wait": True, **target},
                )
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            wid_wait = fake_run.time_commands[0]["id"]
            assert future_caller_id not in coord._external_command_ids.get(rid, set())

            # Legacy `wait: false` passing `id: wid_wait` is rejected pre-send (0 stdin writes, mutated=False).
            col_st, col_err = await app.client.post(
                "api/time", {"command": "speed", "value": 3, "id": wid_wait, **target}
            )
            assert col_st == 400 and col_err["error"]["code"] == "invalid-field", (col_st, col_err)
            assert col_err["error"]["detail"]["mutated"] is False
            assert col_err["error"]["detail"]["id"] == wid_wait
            assert col_err["error"]["detail"]["reason"] == "id-in-flight"
            assert len(fake_run.time_commands) == 1
            assert not wait_task.done()
            assert app.server.runs.time_waiters.pending_count(rid) == 1

            # In-flight `wait: true` waiter resolves cleanly.
            _emit_command(fake_run, command="speed", cmd_id=wid_wait, accepted=True, time_epoch=1)
            w_st, w_body = await wait_task
            assert w_st == 200 and w_body["decision"]["id"] == wid_wait and w_body["decision"]["accepted"] is True

            # 2. Timed-out `wait: true` advancing command still tracked in `_advancing_wire_ids` -> still guarded!
            to_st, to_err = await app.client.post(
                "api/time", {"command": "step", "ms": 10, "wait": True, "wait_timeout_ms": 40, **target}
            )
            assert to_st == 504 and to_err["error"]["code"] == "command-timeout"
            wid_to = to_err["error"]["detail"]["id"]
            assert len(fake_run.time_commands) == 2

            adv_col_st, adv_col_err = await app.client.post(
                "api/time", {"command": "speed", "value": 4, "id": wid_to, **target}
            )
            assert adv_col_st == 400 and adv_col_err["error"]["code"] == "invalid-field", (adv_col_st, adv_col_err)
            assert adv_col_err["error"]["detail"]["mutated"] is False
            assert len(fake_run.time_commands) == 2
            # Release the late advancing wire ID cleanly.
            _emit_command(fake_run, command="step", cmd_id=wid_to, accepted=False, reason="epoch-mismatch", time_epoch=1)
            assert app.server.runs.time_waiters.is_in_flight(rid, wid_to) is False

            # 3. Active `StepCoordinator` command ID -> legacy `wait: false` `pause` with that ID is rejected pre-send
            #    and does NOT set `pause_requested` on the active step.
            step_task = asyncio.create_task(
                app.client.post(f"api/runs/{rid}/step-and-read", {"instance": inst, "step_ms": 20})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 3)
            step_cmd_id = fake_run.time_commands[2]["id"]
            assert coord.is_command_id_in_flight(rid, step_cmd_id) is True

            p_col_st, p_col_err = await app.client.post(
                "api/time", {"command": "pause", "id": step_cmd_id, **target}
            )
            assert p_col_st == 400 and p_col_err["error"]["code"] == "invalid-field", (p_col_st, p_col_err)
            assert p_col_err["error"]["detail"]["mutated"] is False
            assert len(fake_run.time_commands) == 3
            assert coord.active_step is not None and coord.active_step.pause_requested is False

            _emit_command(fake_run, command="step", cmd_id=step_cmd_id, accepted=True, ms=20, at_ms=20, time_epoch=2)
            src.time = TimeInfo(now_ns=20 * MS, paused=True, running=True, ended=False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            sr_st, sr_body = await step_task
            assert sr_st == 200 and sr_body["status"] == "ok"
            await fake_run.finish()

    asyncio.run(main())


def test_allocate_command_id_safe_integer_cap_and_wraparound(tmp_path: Path) -> None:
    """Server-allocated wire IDs stay <= JS MAX_SAFE_INTEGER ((1<<53)-1), wrap cleanly, and skip in-flight waiters."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            coord = app.server.runs.step_coord
            waiters = app.server.runs.time_waiters
            rid = "run-safe-cap"

            assert MAX_SAFE_WIRE_ID == (1 << 53) - 1 == 9_007_199_254_740_991

            # Starting at MAX_SAFE_WIRE_ID - 1: first emits MAX_SAFE_WIRE_ID, next wraps to _COMMAND_ID_BASE + 1 (never 1 << 53).
            coord._command_seq = MAX_SAFE_WIRE_ID - 1
            id_at_cap = coord.allocate_command_id(rid)
            assert id_at_cap == MAX_SAFE_WIRE_ID
            assert id_at_cap < (1 << 53)

            id_wrapped = coord.allocate_command_id(rid)
            assert id_wrapped == _COMMAND_ID_BASE + 1
            assert id_wrapped != (1 << 53)

            # When `_COMMAND_ID_BASE + 1` is in-flight in `time_waiters`, `StepCoordinator._next_command_id()` skips it!
            in_flight_w = waiters.register(rid, _COMMAND_ID_BASE + 1, "pause", advancing=False)
            try:
                coord._command_seq = MAX_SAFE_WIRE_ID
                id_step = coord._next_command_id(rid)
                assert id_step == _COMMAND_ID_BASE + 2
                assert id_step != (1 << 53)
            finally:
                waiters.discard(rid, _COMMAND_ID_BASE + 1, in_flight_w)

            # External IDs above MAX_SAFE_WIRE_ID (e.g. legacy 1 << 53) are not uselessly stored.
            coord.note_external_command_id(rid, 1 << 53)
            assert (1 << 53) not in coord._external_command_ids.get(rid, set())

    asyncio.run(main())


def test_send_time_wait_drain_bounded_by_wait_timeout_and_subtracts_elapsed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """N1: `send_time(wait=True)` bounds `drain()` by `min(STDIN_DRAIN_S, timeout_s)` and subtracts elapsed drain time."""
    root = _write_simple_config(tmp_path)
    monkeypatch.setattr(run_manager_mod, "STDIN_DRAIN_S", 30.0)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            # Subcase 1: Stalled drain() receives `wait_timeout_ms / 1000.0` (not 30s STDIN_DRAIN_S) and returns 504 promptly.
            seen_timeouts: list[float] = []
            orig_drain = fake_run.drain
            fake_run.drain_gate = asyncio.Event()

            async def recording_drain(timeout_s: float) -> bool:
                seen_timeouts.append(timeout_s)
                return await orig_drain(timeout_s)

            fake_run.drain = recording_drain  # type: ignore[method-assign]
            loop = asyncio.get_running_loop()
            t0 = loop.time()
            code, err = await app.client.post(
                "api/time",
                {"command": "pause", "wait": True, "wait_timeout_ms": 40, **target},
            )
            elapsed = loop.time() - t0
            assert code == 504 and err["error"]["code"] == "command-timeout", (code, err)
            assert err["error"]["detail"]["mutated"] is True
            assert err["error"]["detail"]["reason"] == "command-timeout"
            assert seen_timeouts == [pytest.approx(0.04)]
            assert elapsed < scaled(2.0), elapsed
            assert app.server.runs.time_waiters.pending_count(rid) == 0

            # Subcase 2: Decision arriving before drain() finishes still returns 200 even if drain hits the deadline.
            seen_timeouts.clear()
            fake_run.drain_gate = asyncio.Event()

            async def drain_and_emit(timeout_s: float) -> bool:
                seen_timeouts.append(timeout_s)
                wid = fake_run.time_commands[-1]["id"]
                ok = await orig_drain(timeout_s)
                _emit_command(fake_run, command="pause", cmd_id=wid, accepted=True, time_epoch=2)
                return ok

            fake_run.drain = drain_and_emit  # type: ignore[method-assign]
            code2, body2 = await app.client.post(
                "api/time",
                {"command": "pause", "wait": True, "wait_timeout_ms": 40, **target},
            )
            assert code2 == 200 and body2["decision"]["accepted"] is True
            assert seen_timeouts == [pytest.approx(0.04)]
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_send_time_wait_shutdown_during_failed_drain_returns_503(tmp_path: Path) -> None:
    """N2: `begin_shutdown()` while `drain()` is in flight and returns `False` raises 503 `shutting-down` with `mutated: True`."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        async with in_process_gui(root) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, time_epoch=1)

            drain_entered = asyncio.Event()
            fake_run.drain_gate = asyncio.Event()
            fake_run.drain_ok = False
            orig_drain = fake_run.drain

            async def gated_drain(timeout_s: float) -> bool:
                drain_entered.set()
                return await orig_drain(timeout_s)

            fake_run.drain = gated_drain  # type: ignore[method-assign]

            req = asyncio.create_task(
                app.client.post("api/time", {"command": "pause", "wait": True, **target})
            )
            await drain_entered.wait()
            assert app.server.runs.begin_shutdown() is True
            fake_run.drain_gate.set()

            code, err = await req
            assert code == 503 and err["error"]["code"] == "shutting-down", (code, err)
            assert err["error"]["detail"]["mutated"] is True
            assert err["error"]["detail"]["reason"] == "shutting-down"
            assert err["error"]["detail"]["command"] == "pause"
            assert app.server.runs.time_waiters.pending_count() == 0
            await fake_run.finish()

    asyncio.run(main())


def test_send_time_failure_does_not_mark_pause_requested(tmp_path: Path) -> None:
    """N3: Failed unsent `send_time()` for `pause` (`wait: true` and `wait: false`) never sets `step.pause_requested`."""
    root = _write_simple_config(tmp_path)

    async def main() -> None:
        src = _SettledPausedSource()
        async with in_process_gui(root, variables=True, source=lambda _a, _t: src) as app:
            st, run_body = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert st == 200
            rid, inst = run_body["run_id"], app.server.instance
            target = {"run_id": rid, "instance": inst}
            fake_run = app.runtime.runs[0]
            fake_run.emit("control_server", address="127.0.0.1:12345")
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            coord = app.server.runs.step_coord
            step_task = asyncio.create_task(
                app.client.post(f"api/runs/{rid}/step-and-read", {"instance": inst, "step_ms": 20})
            )
            assert await _wait_cond(lambda: len(fake_run.time_commands) == 1)
            step_cmd_id = fake_run.time_commands[0]["id"]
            assert coord.active_step is not None and coord.active_step.pause_requested is False

            orig_send = fake_run.send_time
            fake_run.send_time = lambda _cmd: False  # type: ignore[method-assign]
            try:
                for payload in (
                    {"command": "pause", "wait": True, **target},
                    {"command": "pause", **target},
                ):
                    code, err = await app.client.post("api/time", payload)
                    assert code == 409 and err["error"]["code"] == "not-running", (code, err)
                    assert coord.active_step is not None and coord.active_step.pause_requested is False
            finally:
                fake_run.send_time = orig_send  # type: ignore[method-assign]

            assert app.server.runs.time_waiters.pending_count() == 0
            _emit_command(fake_run, command="step", cmd_id=step_cmd_id, accepted=True, ms=20, at_ms=20, time_epoch=2)
            src.time = TimeInfo(now_ns=20 * MS, paused=True, running=True, ended=False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            sr_st, sr_body = await step_task
            assert sr_st == 200 and sr_body["status"] == "ok"
            await fake_run.finish()

    asyncio.run(main())
