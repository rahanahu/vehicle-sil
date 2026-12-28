"""Minimal launcher supervision boundary for starting, controlling, and shutting down runs."""

from __future__ import annotations

import asyncio
import contextlib
import copy
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from enum import Enum
import json  # noqa: F401 - kept for callers/tests inspecting runtime.json
import logging
from pathlib import Path

from vehicle_sil_control.protocol import EVENTS_FORMAT, _encode_serve_run, serve_run_payload

from . import control, process
from .contracts import parse_strict_json
from .launcher import (
    Launcher,
    file_only_check_command,
    serve_command,
    serve_prepare_command,
    with_participant_timeouts,
)
from .refusal import Refused
from .runtime_handle import (
    LauncherRuntime,
    RunHandle,
    RunSink,
    ServeRunHandle,
    _Resident,
    apply_resident_execution_status,
    handle_resident_stdout_line,
)
from .runtime_protocol import (
    _EXECUTION_STATUS_KEYS,
    ConfigInspection,
    HotDecision,
    RunSpec,
    extract_execution_status as _extract_execution_status,
    parse_file_only_check,
    parse_prepare_event,
    pre_launch_hot_guard as _pre_launch_hot_guard,
    project_resident_status,
    project_runtime_status,
    status_dict,
)

__all__ = [
    "ConfigInspection",
    "DEFAULT_CHECK_TIMEOUT_S",
    "DEFAULT_ESCALATE_WAIT_S",
    "DEFAULT_FINISH_TIMEOUT_S",
    "DEFAULT_MAX_LINE",
    "HotDecision",
    "LauncherRuntime",
    "RESIDENT_READY_TIMEOUT_S",
    "RUN_START_TIMEOUT_S",
    "RunHandle",
    "RunSink",
    "RunSpec",
    "STDERR_MAX_LINE",
    "ServeRunHandle",
    "ServeRuntime",
    "_EXECUTION_STATUS_KEYS",
    "_Resident",
    "_extract_execution_status",
    "_pre_launch_hot_guard",
    "parse_file_only_check",
    "parse_prepare_event",
]

log = logging.getLogger("vehicle_sil_gui")

STDERR_MAX_LINE = 64 * 1024
DEFAULT_MAX_LINE = 16 * 1024 * 1024
DEFAULT_CHECK_TIMEOUT_S = 120.0
DEFAULT_ESCALATE_WAIT_S = 5.0
DEFAULT_FINISH_TIMEOUT_S = process.OUTPUT_GRACE_S + 1 + 3.0
RESIDENT_READY_TIMEOUT_S = 10.0
RUN_START_TIMEOUT_S = 10.0
_FILE_ONLY_EXIT_CODES = frozenset({0, 1, 3, 4})


def _serve_features(resident: _Resident) -> tuple[str, ...]:
    """Use only this child's first hello and its accepted execution status."""
    hello = resident.hello
    status = resident.execution_status
    if not hello or not status or resident.status_rev < 0 or hello.get("run") is not None:
        return ()
    version = hello.get("vehicle_sil_events")
    launcher = hello.get("launcher")
    features = hello.get("features")
    if (type(version) is not int or version != EVENTS_FORMAT
            or not isinstance(launcher, str) or not launcher or launcher != status.get("instance")
            or not isinstance(features, list) or not all(isinstance(name, str) and name for name in features)):
        return ()
    return tuple(features)


class _RunStartStatus(Enum):
    """Structured outcome of attempting to dispatch one `run` command on a launcher process."""

    STARTED = "started"
    NOT_SENT = "not-sent"
    REFUSED = "refused"
    TIMEOUT = "timeout"
    UNKNOWN_OUTCOME = "unknown-outcome"


@dataclass(frozen=True)
class _RunStartResult:
    """Typed result returned by `ServeRuntime._start_run_on_resident`."""

    status: _RunStartStatus
    handle: ServeRunHandle | None = None
    message: str = ""
    reason: str | None = None


class ServeRuntime:
    """Supervises one persistent `vehicle_sil_launch serve` resident plus `serve --once` single-run processes."""

    def __init__(
        self,
        launcher: Launcher,
        *,
        cwd: Path,
        participant_start_timeout_ms: int = 30000,
        participant_stop_timeout_ms: int = 10000,
        external_registry_uri: str | None = None,
        check_timeout_s: float = DEFAULT_CHECK_TIMEOUT_S,
        max_line: int = DEFAULT_MAX_LINE,
        escalate_wait_s: float = DEFAULT_ESCALATE_WAIT_S,
        finish_timeout_s: float = DEFAULT_FINISH_TIMEOUT_S,
        on_status: Callable[[dict], None] | None = None,
        track: set[asyncio.subprocess.Process] | None = None,
    ):
        self._launcher = launcher
        self._cwd = cwd
        self._participant_start_timeout_ms = participant_start_timeout_ms
        self._participant_stop_timeout_ms = participant_stop_timeout_ms
        self._external_registry_uri = external_registry_uri
        self._check_timeout_s = check_timeout_s
        self._max_line = max_line
        self._escalate_wait_s = escalate_wait_s
        self._finish_timeout_s = finish_timeout_s
        self._on_status = on_status
        self._track = track
        self._lock = asyncio.Lock()
        self._residents: set[_Resident] = set()
        self._cleanup_tasks: set[asyncio.Task[None]] = set()
        self._resident: _Resident | None = None
        self._active_resident: _Resident | None = None
        self._closing = False
        self._hurry = asyncio.Event()
        self.resident_starts = 0
        self.runs_completed = 0
        self._cold_status: tuple[str | None, str | None, str | None] | None = None
        self._spawning_config: str | None = None
        self._preparing_config: str | None = None
        self._resetting = False
        self._resetting_config: str | None = None
        self._last_status: dict = self._projected_status()

    @property
    def resident_pid(self) -> int | None:
        resident = self._resident
        if resident is not None and not resident.once and resident.is_alive():
            return resident.proc.pid
        return None

    def has_reusable_resident(self, config: str) -> bool:
        """Whether an idle persistent `serve` resident of the current launcher can handle `prepare` for this config."""
        resident = self._resident
        return resident is not None and not resident.once and self._reusable(resident, config)

    def _resident_matches_launcher(self, resident: _Resident) -> bool:
        return (
            self._launcher.usable
            and resident.launcher_stamp is not None
            and resident.launcher_stamp == self._launcher.stamp
        )

    def _reusable(self, resident: _Resident, config: str) -> bool:
        """An idle resident of this config, started from the launcher file as it is now (a launcher replaced since,
        which the next probe checks again, is not reused)."""
        return resident.is_reusable(config) and self._resident_matches_launcher(resident)

    def execution_status(self) -> dict | None:
        for resident in (self._active_resident, self._resident):
            if (
                resident is not None
                and resident.is_visible_for_status()
                and resident.execution_status is not None
            ):
                return copy.deepcopy(resident.execution_status)
        return None

    @staticmethod
    def _status_dict(
        mode: str,
        state: str,
        config: str | None = None,
        reason: str | None = None,
        message: str | None = None,
    ) -> dict:
        return status_dict(mode, state, config, reason, message)

    def _project_resident_status(self, resident: _Resident) -> dict:
        return project_resident_status(resident.execution_status, resident.config)

    def _projected_status(self) -> dict:
        resident = self._resident
        resident_active = (
            resident is not None
            and not resident.once
            and resident.is_visible_for_status()
            and (
                resident.current_run is not None
                or self._resident_matches_launcher(resident)
            )
        )
        return project_runtime_status(
            resetting=self._resetting,
            resetting_config=self._resetting_config,
            spawning_config=self._spawning_config,
            preparing_config=self._preparing_config,
            resident_active=resident_active,
            resident_execution_status=resident.execution_status if resident_active and resident is not None else None,
            resident_config=resident.config if resident_active and resident is not None else "",
            cold_status=self._cold_status,
        )

    def _sync_status(self, *, notify: bool = True) -> dict:
        new_status = self._projected_status()
        changed = new_status != self._last_status
        self._last_status = new_status
        if changed and notify and self._on_status is not None:
            self._on_status(dict(new_status))
        return dict(new_status)

    def _schedule_sync_status(self) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._sync_status()
            return
        loop.call_soon(self._sync_status_if_open)

    def _sync_status_if_open(self) -> None:
        if not self._closing:
            self._sync_status()

    def sync_launcher(self) -> None:
        resident = self._resident
        if (
            resident is not None
            and not resident.once
            and not resident.ending
            and resident.current_run is None
            and resident.pending_run is None
            and not self._lock.locked()
            and not self._resident_matches_launcher(resident)
        ):
            resident.ending = True
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                pass
            else:
                self._track_cleanup_task(
                    asyncio.create_task(self._close_resident(resident, self._hurry, self._escalate_wait_s))
                )
        self._sync_status(notify=False)

    def status(self) -> dict:
        return self._projected_status()

    def _apply_execution_status(self, resident: _Resident, raw: dict, *, settled: bool = False) -> bool:
        return apply_resident_execution_status(resident, raw, settled=settled)

    def _track_cleanup_task(self, task: asyncio.Task[None]) -> asyncio.Task[None]:
        self._cleanup_tasks.add(task)

        def _done(t: asyncio.Task[None]) -> None:
            self._cleanup_tasks.discard(t)
            if not t.cancelled():
                exc = t.exception()
                if exc is not None:
                    log.warning("background runtime cleanup failed: %s", exc)

        task.add_done_callback(_done)
        return task

    async def _kill_and_close(self, proc: asyncio.subprocess.Process) -> None:
        """Kills a spawned process tree, reaps it within KILL_WAIT_S, and closes its pipes."""
        async def _reap_and_close() -> None:
            try:
                await process.wait_bounded(proc, process.KILL_WAIT_S)
            finally:
                process.close_pipes(proc)

        process.kill_tree(proc)
        task = self._track_cleanup_task(asyncio.create_task(_reap_and_close()))
        await asyncio.shield(task)

    async def _close_resident_shielded(self, resident: _Resident) -> None:
        resident.ending = True
        task = self._track_cleanup_task(
            asyncio.create_task(self._close_resident(resident, self._hurry, self._escalate_wait_s))
        )
        await asyncio.shield(task)

    async def _reset_resident(self, resident: _Resident, config: str | None) -> None:
        self._resetting = True
        self._resetting_config = config
        if not self._closing:
            self._sync_status()
        try:
            await self._close_resident_shielded(resident)
        finally:
            self._resetting = False
            self._resetting_config = None
            if not self._closing:
                self._sync_status()

    async def _run_file_only_check(
        self,
        config: str,
        *,
        variant: str | None = None,
        disable: tuple[str, ...] = (),
        enable: tuple[str, ...] = (),
        manual: tuple[str, ...] = (),
    ) -> ConfigInspection:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        argv = file_only_check_command(
            self._launcher, config, variant=variant, disable=disable, enable=enable, manual=manual,
        )
        try:
            code, out, err = await process.run_to_end(
                argv, cwd=self._cwd, timeout_s=self._check_timeout_s, track=self._track,
            )
        except TimeoutError:
            raise Refused(504, "check-timeout", f"the check did not end in {self._check_timeout_s:g} s (it was "
                                                "stopped): an ECU's --describe may hang") from None
        except OSError as e:
            raise Refused(502, "launcher-start", f"cannot start {self._launcher.path}: {e}") from None
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        if code not in _FILE_ONLY_EXIT_CODES:
            tail = err.decode("utf-8", "replace").strip().splitlines()[-10:]
            raise Refused(502, "launcher-output", f"check --file-only --json exited with code {code}", tail)
        try:
            doc = parse_strict_json(out)
        except ValueError:
            doc = None
        if not isinstance(doc, dict):
            tail = err.decode("utf-8", "replace").strip().splitlines()[-10:]
            raise Refused(502, "launcher-output", f"check --file-only --json exited with code {code} and did not "
                                                  "write a valid JSON object", tail)
        return parse_file_only_check(doc)

    async def _send_prepare(
        self,
        resident: _Resident,
        *,
        variant: str | None = None,
        disable: tuple[str, ...] = (),
        enable: tuple[str, ...] = (),
        manual: tuple[str, ...] = (),
    ) -> dict | None:
        if self._closing or not resident.can_accept_command():
            return None
        stdin = resident.proc.stdin
        assert stdin is not None
        cmd_id = resident.next_command_id()
        fut: asyncio.Future[dict] = asyncio.get_running_loop().create_future()
        resident.pending_prepare = (cmd_id, fut)
        try:
            stdin.write(serve_prepare_command(
                variant=variant, disable=disable, enable=enable, manual=manual, command_id=cmd_id,
            ))
        except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError):
            resident.pending_prepare = None
            return None
        try:
            async with asyncio.timeout(self._check_timeout_s):
                return await fut
        except (TimeoutError, RuntimeError):
            return None
        finally:
            if resident.pending_prepare is not None and resident.pending_prepare[0] == cmd_id:
                resident.pending_prepare = None

    async def _inspect_unlocked(
        self,
        config: str,
        *,
        variant: str | None = None,
        disable: tuple[str, ...] = (),
        enable: tuple[str, ...] = (),
        manual: tuple[str, ...] = (),
        need_metadata: bool = True,
        allow_prepare_on_resident: bool = True,
        cached_hot_decision: Callable[[], Awaitable[HotDecision | None]] | None = None,
    ) -> tuple[ConfigInspection, _Resident | None]:
        guard = _pre_launch_hot_guard(manual=manual)
        if guard is not None:
            if not need_metadata:
                return ConfigInspection(hot=guard), None
            checked = await self._run_file_only_check(
                config, variant=variant, disable=disable, enable=enable, manual=manual,
            )
            return ConfigInspection(
                hot=guard,
                participants=checked.participants,
                networks=checked.networks,
                file_sha256=checked.file_sha256,
                result=checked.result,
                peer_files=checked.peer_files,
                inputs_sha256=checked.inputs_sha256,
            ), None

        resident = self._resident
        if allow_prepare_on_resident and resident is not None and self._reusable(resident, config):
            prev_preparing = self._preparing_config
            self._preparing_config = config
            self._sync_status()
            try:
                ev = await self._send_prepare(
                    resident, variant=variant, disable=disable, enable=enable, manual=manual,
                )
            except BaseException:
                self._preparing_config = prev_preparing
                await self._close_resident_shielded(resident)
                raise
            finally:
                self._preparing_config = prev_preparing
                if not self._closing:
                    self._sync_status()
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if ev is not None:
                parsed = parse_prepare_event(ev)
                if parsed is not None:
                    return parsed, resident
            await self._reset_resident(resident, config)
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
        elif not need_metadata and cached_hot_decision is not None:
            decision = await cached_hot_decision()
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if decision is not None:
                return ConfigInspection(hot=decision), None

        return await self._run_file_only_check(
            config, variant=variant, disable=disable, enable=enable, manual=manual,
        ), None

    async def inspect_config(
        self,
        config: str,
        *,
        variant: str | None = None,
        disable: tuple[str, ...] = (),
        enable: tuple[str, ...] = (),
        manual: tuple[str, ...] = (),
        need_metadata: bool = True,
        allow_prepare_on_resident: bool = True,
    ) -> ConfigInspection:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        async with self._lock:
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            inspection, _ = await self._inspect_unlocked(
                config,
                variant=variant,
                disable=disable,
                enable=enable,
                manual=manual,
                need_metadata=need_metadata,
                allow_prepare_on_resident=allow_prepare_on_resident,
            )
            return inspection

    def _has_active_run(self) -> bool:
        return any(r.has_active_run() for r in self._residents)

    async def prepare(
        self,
        config: str,
        *,
        variant: str | None = None,
        disable: tuple[str, ...] = (),
        enable: tuple[str, ...] = (),
        manual: tuple[str, ...] = (),
        cached_hot_decision: Callable[[], Awaitable[HotDecision | None]] | None = None,
    ) -> dict:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        async with self._lock:
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if self._has_active_run():
                raise Refused(409, "already-running", "a simulation is running: stop it before preparing another")

            inspected_resident = self._resident
            inspection, prepared_resident = await self._inspect_unlocked(
                config,
                variant=variant,
                disable=disable,
                enable=enable,
                manual=manual,
                need_metadata=False,
                cached_hot_decision=cached_hot_decision,
            )
            decision = inspection.hot
            if not decision.hot:
                self._cold_status = (config, decision.reason, decision.message)
                if self._resident is not None:
                    await self._reset_resident(self._resident, config)
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping")
                return self._sync_status()

            already_prepared_hint = (
                prepared_resident is not None
                and prepared_resident is inspected_resident
                and prepared_resident is self._resident
            )
            self._cold_status = None
            if not already_prepared_hint:
                self._preparing_config = config
                self._sync_status()
            try:
                resident = await self._ensure_resident(config)
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping")
                if resident is None:
                    self._preparing_config = None
                    return self._sync_status()
                already_prepared = (
                    prepared_resident is not None
                    and resident is inspected_resident
                    and resident is prepared_resident
                )
                if not already_prepared:
                    try:
                        ev = await self._send_prepare(
                            resident, variant=variant, disable=disable, enable=enable, manual=manual,
                        )
                    except BaseException:
                        self._preparing_config = None
                        await self._close_resident_shielded(resident)
                        raise
                    if self._closing:
                        self._preparing_config = None
                        await self._close_resident_shielded(resident)
                        raise Refused(503, "shutting-down", "the GUI server is stopping")
                    parsed = parse_prepare_event(ev) if ev is not None else None
                    if parsed is None:
                        self._preparing_config = None
                        self._cold_status = (
                            config,
                            "resident-failed",
                            "the persistent launcher could not prepare the configuration",
                        )
                        await self._close_resident_shielded(resident)
                        if self._closing:
                            raise Refused(503, "shutting-down", "the GUI server is stopping")
                        return self._sync_status()
                    if not parsed.hot.hot:
                        self._preparing_config = None
                        self._cold_status = (config, parsed.hot.reason, parsed.hot.message)
                        await self._reset_resident(resident, config)
                        if self._closing:
                            raise Refused(503, "shutting-down", "the GUI server is stopping")
                        return self._sync_status()
            finally:
                self._preparing_config = None
                if not self._closing:
                    self._sync_status()
            return self.status()

    async def release_config(self, config: str) -> None:
        async with self._lock:
            if self._resident is None or self._resident.config != config:
                return
            if self._resident.current_run is not None or self._resident.pending_run is not None:
                self._resident.ending = True
                return
            self._cold_status = None
            await self._reset_resident(self._resident, None)

    @staticmethod
    def _shutting_down_for_run_start(outcome: _RunStartResult) -> Refused:
        mutated = outcome.status not in (_RunStartStatus.NOT_SENT, _RunStartStatus.REFUSED)
        return Refused(
            503,
            "shutting-down",
            "the GUI server is stopping",
            {"mutated": mutated, "command": "run", "reason": "shutting-down"},
        )

    @staticmethod
    def _refusal_for_run_start(outcome: _RunStartResult) -> Refused:
        if outcome.status is _RunStartStatus.TIMEOUT:
            return Refused(
                504,
                "command-timeout",
                outcome.message,
                {"mutated": True, "command": "run", "reason": outcome.reason or "command-timeout"},
            )
        if outcome.status is _RunStartStatus.REFUSED:
            return Refused(
                502,
                "launcher-output",
                outcome.message,
                {"mutated": False, "command": "run", "reason": outcome.reason or "refused"},
            )
        if outcome.status is _RunStartStatus.NOT_SENT:
            return Refused(
                502,
                "launcher-output",
                outcome.message,
                {"mutated": False, "command": "run", "reason": outcome.reason or "not-sent"},
            )
        return Refused(
            502,
            "launcher-output",
            outcome.message,
            {"mutated": True, "command": "run", "reason": outcome.reason or "unknown-outcome"},
        )

    async def _start_run_on_resident(self, resident: _Resident, spec: RunSpec) -> _RunStartResult:
        if self._closing:
            return _RunStartResult(
                _RunStartStatus.NOT_SENT,
                message="the GUI server is stopping",
                reason="shutting-down",
            )
        if not resident.can_accept_command():
            return _RunStartResult(
                _RunStartStatus.NOT_SENT,
                message="the launcher closed before the run command was sent",
                reason="not-sent",
            )
        assert resident.proc.stdin is not None
        features = _serve_features(resident)
        if spec.requires_expect_xl and "expect-xl-v1" not in features:
            raise Refused(
                409, "launcher-unsupported", "the launcher cannot verify the selected XL channels",
                {"mutated": False, "command": "run", "reason": "expect-xl-unsupported"},
            )
        handle = ServeRunHandle(
            resident,
            command_id=resident.next_command_id(),
            on_finished=self._on_run_finished,
        )
        gui_credentials = spec.credentials is not None if resident.once else bool(resident.token)
        payload = _encode_serve_run(
            serve_run_payload(
                spec.request,
                spec.timeline,
                handle._command_id,
                peer=spec.peer,
                initial_inputs=spec.initial_inputs,
            ),
            designate_gui=gui_credentials and "gui-operator-v1" in features,
        )
        resident.pending_run = handle
        if spec.on_run_write is not None:
            spec.on_run_write()
        try:
            resident.proc.stdin.write(payload)
        except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError) as exc:
            if resident.pending_run is handle:
                resident.pending_run = None
            return _RunStartResult(
                _RunStartStatus.UNKNOWN_OUTCOME,
                message=(
                    f"sending the run command to the launcher failed ({exc}): "
                    "the start outcome could not be confirmed"
                ),
                reason="write-failed",
            )

        try:
            async with asyncio.timeout(RUN_START_TIMEOUT_S):
                await handle._started_event.wait()
        except TimeoutError:
            if resident.pending_run is handle:
                resident.pending_run = None
            return _RunStartResult(
                _RunStartStatus.TIMEOUT,
                message=(
                    "the launcher did not confirm run_start in time: "
                    "the start outcome could not be confirmed"
                ),
                reason="command-timeout",
            )
        except BaseException:
            if resident.pending_run is handle:
                resident.pending_run = None
            await self._close_resident_shielded(resident)
            if not self._closing:
                self._sync_status()
            raise

        if self._closing:
            if resident.pending_run is handle:
                resident.pending_run = None
            await self._close_resident_shielded(resident)
            mutated = handle._run_id is not None or not handle._startup_refused
            raise Refused(
                503,
                "shutting-down",
                "the GUI server is stopping",
                {"mutated": mutated, "command": "run", "reason": "shutting-down"},
            )

        if handle._run_id is not None:
            return _RunStartResult(_RunStartStatus.STARTED, handle=handle)

        if resident.pending_run is handle:
            resident.pending_run = None
        if handle._startup_refused:
            reason = handle._startup_refusal_reason
            detail_msg = handle._startup_refusal_message or reason
            msg = (
                f"the launcher refused the run command: {detail_msg}"
                if detail_msg
                else "the launcher refused the run command"
            )
            return _RunStartResult(_RunStartStatus.REFUSED, message=msg, reason=reason)
        if resident.startup_error:
            return _RunStartResult(
                _RunStartStatus.UNKNOWN_OUTCOME,
                message=(
                    f"the launcher ended before confirming run_start ({resident.startup_error}): "
                    "the start outcome could not be confirmed"
                ),
                reason="launcher-ended",
            )
        if resident.exited:
            exit_info = f" (exit code {resident.exit_code})" if resident.exit_code is not None else ""
            return _RunStartResult(
                _RunStartStatus.UNKNOWN_OUTCOME,
                message=(
                    f"the launcher exited{exit_info} before confirming run_start: "
                    "the start outcome could not be confirmed"
                ),
                reason="launcher-exited",
            )
        return _RunStartResult(
            _RunStartStatus.UNKNOWN_OUTCOME,
            message="the launcher did not confirm run_start: the start outcome could not be confirmed",
            reason="missing-run-start",
        )

    @staticmethod
    def _reject_single_run_peer(spec: RunSpec) -> None:
        if spec.peer is not None or spec.initial_inputs is not None:
            raise Refused(
                409,
                "launcher-unsupported",
                "initial single-peer start requires persistent serve mode and cannot fall back to single-run serve --once",
                {"mutated": False, "command": "run", "reason": "single-run-unsupported"},
            )

    async def _start_once(self, spec: RunSpec) -> RunHandle:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        self._reject_single_run_peer(spec)
        resident = await self._spawn_process(spec.config, once=True, credentials=spec.credentials)
        assert resident is not None
        try:
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            outcome = await self._start_run_on_resident(resident, spec)
            if outcome.status is not _RunStartStatus.STARTED:
                to_close, resident = resident, None
                await self._close_resident_shielded(to_close)
                if self._closing:
                    raise self._shutting_down_for_run_start(outcome)
                raise self._refusal_for_run_start(outcome)
            assert outcome.handle is not None
            return outcome.handle
        except BaseException:
            if resident is not None and resident in self._residents and resident.current_run is None:
                await self._close_resident_shielded(resident)
            raise

    async def start_run(self, spec: RunSpec) -> RunHandle:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        async with self._lock:
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if spec.credentials is None:
                # Every run has its control server: no run is started without the run's credentials (and so never
                # a serve --once without --control).
                raise Refused(503, "control-credentials", "the run has no control server credentials: no run was "
                                                          "started")
            if spec.hot_decision is not None:
                decision = spec.hot_decision
            else:
                inspection, _ = await self._inspect_unlocked(
                    spec.config,
                    variant=spec.variant,
                    disable=spec.disable,
                    enable=spec.enable,
                    manual=spec.manual,
                    need_metadata=False,
                )
                decision = inspection.hot
            if not decision.hot:
                self._reject_single_run_peer(spec)
                self._cold_status = (spec.config, decision.reason, decision.message)
                if self._resident is not None:
                    await self._reset_resident(self._resident, spec.config)
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping")
                self._sync_status()
                return await self._start_once(spec)

            self._cold_status = None
            resident = await self._ensure_resident(spec.config)
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if resident is None:
                return await self._start_once(spec)

            outcome = await self._start_run_on_resident(resident, spec)
            if outcome.status is _RunStartStatus.NOT_SENT:
                await self._close_resident_shielded(resident)
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping")
                self._cold_status = (spec.config, "resident-failed", outcome.message)
                self._sync_status()
                return await self._start_once(spec)
            if outcome.status is not _RunStartStatus.STARTED:
                await self._close_resident_shielded(resident)
                if self._closing:
                    raise self._shutting_down_for_run_start(outcome)
                self._sync_status()
                raise self._refusal_for_run_start(outcome)

            assert outcome.handle is not None
            self._sync_status()
            return outcome.handle

    async def _ensure_resident(self, config: str) -> _Resident | None:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        resident = self._resident
        if resident is not None and self._reusable(resident, config):
            return resident
        if resident is not None:
            await self._reset_resident(resident, config)
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")

        return await self._spawn_process(config, once=False)

    async def _create_hot_credentials(self, config: str) -> tuple[Path, str] | None:
        try:
            credentials, token = await process.run_thread_reclaimable(
                control.credentials_file,
                lambda pair: control.remove(pair[0]),
            )
        except OSError as e:
            self._cold_status = (
                config,
                "resident-failed",
                f"cannot create serve credentials ({e}): falling back to single-run serve",
            )
            return None
        if self._closing:
            control.remove(credentials)
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        return credentials, token

    async def _await_resident_ready(self, resident: _Resident, config: str, *, once: bool) -> _Resident | None:
        owned: _Resident | None = resident
        try:
            if not self._closing:
                try:
                    async with asyncio.timeout(RESIDENT_READY_TIMEOUT_S):
                        await resident.ready_or_ended.wait()
                except TimeoutError:
                    resident.startup_error = (
                        "the single-run launcher did not become ready in time"
                        if once
                        else "the persistent launcher did not report initial status in time"
                    )
            if self._closing:
                raise Refused(503, "shutting-down", "the GUI server is stopping")
            if (
                resident.exited
                or resident.ending
                or resident.startup_error is not None
                or resident.execution_status is None
            ):
                fallback = (
                    "the single-run launcher failed during startup"
                    if once
                    else "the persistent launcher failed during startup"
                )
                msg = resident.startup_error or fallback
                if once:
                    raise Refused(502, "launcher-output", msg)
                to_close, owned = resident, None
                await self._close_resident_shielded(to_close)
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping")
                self._cold_status = (config, "resident-failed", msg)
                return None
            owned = None
            return resident
        except BaseException:
            if owned is not None:
                await self._close_resident_shielded(owned)
            raise

    async def _spawn_process(
        self,
        config: str,
        *,
        once: bool,
        credentials: Path | None = None,
    ) -> _Resident | None:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping")
        if not once:
            self._spawning_config = config
            self._sync_status()
        owned_credentials: Path | None = None
        token: str | None = None
        proc: asyncio.subprocess.Process | None = None
        resident: _Resident | None = None
        try:
            if not once:
                created = await self._create_hot_credentials(config)
                if created is None:
                    return None
                owned_credentials, token = created
            elif credentials is None:
                raise Refused(503, "control-credentials", "the run has no control server credentials: no run was "
                                                          "started")

            cmd_credentials = credentials if once else owned_credentials
            assert cmd_credentials is not None
            argv = with_participant_timeouts(
                serve_command(
                    self._launcher,
                    config,
                    cmd_credentials,
                    once=once,
                    external_registry_uri=self._external_registry_uri,
                ),
                self._participant_start_timeout_ms,
                self._participant_stop_timeout_ms,
            )
            try:
                proc = await process.start(argv, cwd=self._cwd)
            except OSError as e:
                control.remove(owned_credentials)
                owned_credentials = None
                if self._closing:
                    raise Refused(503, "shutting-down", "the GUI server is stopping") from None
                if once:
                    raise Refused(502, "launcher-start", f"cannot start {self._launcher.path}: {e}") from None
                self._cold_status = (config, "resident-failed", f"cannot start {self._launcher.path} serve: {e}")
                return None
            if self._closing:
                closing_proc, proc = proc, None
                control.remove(owned_credentials)
                owned_credentials = None
                await self._kill_and_close(closing_proc)
                raise Refused(503, "shutting-down", "the GUI server is stopping")

            if not once:
                self.resident_starts += 1
            resident = _Resident(
                config=config,
                proc=proc,
                credentials=owned_credentials,
                token=token,
                once=once,
                launcher_stamp=self._launcher.stamp,
            )
            owned_credentials = None
            proc = None
            self._residents.add(resident)
            self._active_resident = resident
            if not once:
                self._resident = resident
            resident.follow_task = asyncio.create_task(self._follow_resident(resident))
            handed_off, resident = resident, None
            return await self._await_resident_ready(handed_off, config, once=once)
        except BaseException:
            if resident is not None:
                await self._close_resident_shielded(resident)
            elif proc is not None:
                await self._kill_and_close(proc)
            if owned_credentials is not None:
                control.remove(owned_credentials)
            raise
        finally:
            if not once:
                self._spawning_config = None
                if not self._closing:
                    self._sync_status()

    async def _follow_resident(self, resident: _Resident) -> None:
        proc = resident.proc
        reader = asyncio.create_task(self._read_resident(resident))
        try:
            code = await process.wait_exit(proc)
            process.kill_tree(proc)
            done, _ = await asyncio.wait({reader}, timeout=process.OUTPUT_GRACE_S)
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
            process.close_pipes(proc)
            resident.exited = True
            resident.exit_code = code
            resident.ready_or_ended.set()
            if (current := resident.current_run) is not None:
                resident.current_run = None
                current.enqueue(("exit", code))
                current.enqueue(("finish", not done, False))
            if (pending := resident.pending_run) is not None:
                resident.pending_run = None
                pending._started_event.set()
            if (prep := resident.pending_prepare) is not None:
                resident.pending_prepare = None
                _, fut = prep
                if not fut.done():
                    fut.set_exception(RuntimeError("the persistent launcher exited during prepare"))
            if self._active_resident is resident:
                self._active_resident = None
            if not self._closing and self._resident is resident:
                self._resident = None
                self._sync_status()
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
            process.close_pipes(proc)
            control.remove(resident.credentials)
            resident.credentials = None
            self._residents.discard(resident)
            if self._active_resident is resident:
                self._active_resident = None
            if self._resident is resident:
                self._resident = None
                if not self._closing:
                    self._sync_status()

    async def _read_resident(self, resident: _Resident) -> None:
        assert resident.proc.stdout is not None and resident.proc.stderr is not None

        async def stdout() -> None:
            async for line in process.lines(resident.proc.stdout, self._max_line):
                self._handle_stdout_line(resident, line)

        async def stderr() -> None:
            async for line in process.lines(resident.proc.stderr, STDERR_MAX_LINE):
                if line and (current := resident.current_run) is not None:
                    current.enqueue(("stderr", line))

        await asyncio.gather(stdout(), stderr(), return_exceptions=True)

    def _handle_stdout_line(self, resident: _Resident, line: str | None) -> None:
        outcome = handle_resident_stdout_line(resident, line)
        if outcome.run_completed:
            self.runs_completed += 1
        if outcome.sync_status and self._resident is resident:
            self._schedule_sync_status()

    def _on_run_finished(self, handle: ServeRunHandle) -> None:
        if self._closing:
            return
        self._sync_status()

    async def _close_resident(self, resident: _Resident, hurry: asyncio.Event,
                              stop_timeout_s: float | None) -> None:
        proc = resident.proc
        resident.ending = True
        active_handle = resident.current_run
        if proc.returncode is None:
            if proc.stdin is not None and not proc.stdin.is_closing():
                with contextlib.suppress(BrokenPipeError, ConnectionResetError, RuntimeError, OSError):
                    proc.stdin.close()
            if not await process.wait_exit_or_hurry(proc, hurry, stop_timeout_s):
                why = ("shutdown was requested again" if hurry.is_set() or stop_timeout_s is None else
                       f"the launcher did not stop in {stop_timeout_s:g} s after its input closed")
                active_handle = active_handle or resident.current_run
                if active_handle is not None:
                    active_handle.enqueue((
                        "problem",
                        "stop-escalated",
                        f"{why}: the launcher was asked to stop (SIGTERM / Ctrl+Break)",
                        None,
                    ))
                process.ask_to_stop(proc)
                if not await process.wait_exit_or_hurry(proc, hurry, self._escalate_wait_s):
                    process.kill_tree(proc)
                    await process.wait_bounded(proc, process.KILL_WAIT_S)
        if resident.follow_task is not None:
            await asyncio.wait({resident.follow_task}, timeout=self._finish_timeout_s)
        else:
            process.close_pipes(proc)
            control.remove(resident.credentials)
            resident.credentials = None
            self._residents.discard(resident)
        active_handle = active_handle or resident.current_run
        if active_handle is not None and active_handle._task is not None:
            await asyncio.wait({active_handle._task}, timeout=self._finish_timeout_s)
        if self._active_resident is resident:
            self._active_resident = None
        if self._resident is resident:
            self._resident = None

    def begin_shutdown(self, *, hurry: bool = False) -> None:
        self._closing = True
        if hurry:
            self._hurry.set()
        for resident in list(self._residents):
            resident.ready_or_ended.set()
            if (prep := resident.pending_prepare) is not None:
                resident.pending_prepare = None
                _, fut = prep
                if not fut.done():
                    fut.set_exception(RuntimeError("the GUI server is stopping"))

    async def shutdown(self, hurry: asyncio.Event, stop_timeout_s: float | None) -> None:
        self.begin_shutdown(hurry=hurry.is_set())
        await asyncio.gather(
            *(self._close_resident(r, hurry, stop_timeout_s) for r in list(self._residents)),
        )
        while self._cleanup_tasks:
            pending = list(self._cleanup_tasks)
            await asyncio.gather(*pending, return_exceptions=True)
            for task in pending:
                if task.done():
                    self._cleanup_tasks.discard(task)

    def kill_all(self) -> None:
        for resident in list(self._residents):
            process.kill_tree(resident.proc)

    def active_pids(self) -> list[int]:
        return [r.proc.pid for r in list(self._residents) if r.proc.pid is not None and r.proc.returncode is None]
