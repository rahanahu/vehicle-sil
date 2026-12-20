# SPDX-License-Identifier: MIT
"""Thin 1-run helper over `vehicle_sil_launch serve --once` with its control server (standard library only).

    with Launch("build/.../vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
        with Control(launch.address) as c:
            ...
    print(launch.result["result"])

The launcher writes its Events v4 stream on standard output (`serve --once`); the event
`"control_server"` says where the server listens. See docs/control-api.md.
"""
from __future__ import annotations

import json
import os
import threading
import time
from typing import TYPE_CHECKING, Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple, Union

if TYPE_CHECKING:
    from .client import Control
    from .timeline import Timeline

from .serve import (
    LaunchError,
    RunHandle,
    Serve,
    ServeError,
    _MAX_FINDING_DETAIL_CHARS,
    _build_run_intent,
    _format_finding,
    _participant_pids,
    _why,
)
from .sim_time import SimTime

__all__ = ["Launch", "LaunchError", "control_address"]

_PER_RUN_FLAG_TO_KWARG: Dict[str, str] = {
    "--variant": "variant=...",
    "--param": "params={...}",
    "--scenario": "scenario=...",
    "--case": "case=...",
    "--disable": "disable=[...]",
    "--enable": "enable=[...]",
    "--manual": "manual=[...]",
    "--connect": "connect={...}",
    "--time-policy": "time_policy=...",
    "--speed": "speed=...",
    "--start-paused": "start_paused=True",
    "--strict": "strict=True",
    "--stop-at-ms": "stop_at_ms=...",
    "--late-tolerance-ms": "late_tolerance_ms=...",
    "--after-scenario": "after_scenario=...",
    "--allow-scenarios": "allow_scenarios=True",
    "--record": "record=[...]",
    "--record-after-fail-ms": "record_after_fail_ms=...",
    "--record-events": "record_events=True",
    "--record-can": "record_can=True",
    "--can-max-bytes": "can_max_bytes=...",
    "--request": "request=...",
    "--timeline": "timeline=...",
}


def control_address(events: Iterable[Union[str, bytes, Mapping]]) -> str:
    """The address of the first "control_server" event among `events` (NDJSON lines, or
    events already read as dicts). LaunchError if the result comes, or the events end, first."""
    for event in events:
        if not isinstance(event, Mapping):
            text = event.decode("utf-8", "replace") if isinstance(event, bytes) else event
            if not text.strip():
                continue
            event = json.loads(text)
        if event.get("event") == "control_server":
            return event["address"]
        if event.get("event") == "result":
            raise LaunchError(f"the run ended before its control server started: {_why(event)}")
    raise LaunchError("the events ended before the control server started")


def _validate_host_arguments(arguments: Sequence[str]) -> Tuple[str, ...]:
    if isinstance(arguments, (str, bytes)):
        raise TypeError("arguments must be a sequence of strings, not str/bytes")
    validated: List[str] = []
    for arg in arguments:
        if not isinstance(arg, str):
            raise TypeError("arguments elements must be strings")
        flag = arg.split("=", 1)[0]
        hint = _PER_RUN_FLAG_TO_KWARG.get(flag)
        if hint is not None:
            raise ValueError(
                "Launch(..., arguments=...) accepts host CLI flags only; "
                f"pass {hint} as a keyword argument instead of {flag!r}"
            )
        validated.append(arg)
    return tuple(validated)


class Launch:
    """`vehicle_sil_launch serve --once --control <address> <config>` as a 1-run child process.
    Delegates process lifecycle, Events v4 reading, and run execution to `Serve(..., once=True, control=True)`
    and `RunHandle`."""

    def __init__(
        self,
        launcher: Union[str, os.PathLike],
        config: Union[str, os.PathLike],
        *,
        address: str = "0",
        credentials: Optional[Union[str, os.PathLike]] = None,
        tls_cert: Optional[Union[str, os.PathLike]] = None,
        tls_key: Optional[Union[str, os.PathLike]] = None,
        audit_log: Optional[Union[str, os.PathLike]] = None,
        log_dir: Optional[Union[str, os.PathLike]] = None,
        timeout_ms: Optional[int] = None,
        describe_timeout_ms: Optional[int] = None,
        participant_start_timeout_ms: Optional[int] = None,
        participant_stop_timeout_ms: Optional[int] = None,
        events_stall_ms: Optional[int] = None,
        request: Optional[Union[str, os.PathLike]] = None,
        intent: Optional[Mapping[str, Any]] = None,
        variant: Optional[str] = None,
        params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
        scenario: Optional[Union[str, os.PathLike]] = None,
        case: Optional[str] = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
        connect: Optional[Mapping[str, str]] = None,
        time_policy: Optional[str] = None,
        speed: Optional[Union[float, int, str]] = None,
        start_paused: Optional[bool] = None,
        strict: Optional[bool] = None,
        stop_at: Optional[Union[int, SimTime]] = None,
        stop_at_ms: Optional[Union[int, SimTime]] = None,
        late_tolerance_ms: Optional[Union[int, SimTime]] = None,
        after_scenario: Optional[str] = None,
        allow_scenarios: Optional[bool] = None,
        record: Sequence[str] = (),
        record_after_fail_ms: Optional[Union[int, SimTime]] = None,
        record_events: Optional[bool] = None,
        record_can: Optional[bool] = None,
        can_max_bytes: Optional[int] = None,
        timeline: Optional[Union[str, os.PathLike]] = None,
        arguments: Sequence[str] = (),
        cwd: Optional[Union[str, os.PathLike]] = None,
        stderr: Optional[Any] = None,
        keep_logs: bool = True,
    ) -> None:
        host_args = _validate_host_arguments(arguments)
        if request is not None:
            os.fspath(request)
        if timeline is not None:
            raw_tl = os.fspath(timeline)
            if not isinstance(raw_tl, str):
                raise TypeError("timeline must be a str or os.PathLike[str]")
            if "\x00" in raw_tl:
                raise ValueError("timeline must not contain NUL bytes")
        intent_dict = _build_run_intent(
            request=request,
            intent=intent,
            variant=variant,
            params=params,
            scenario=scenario,
            case=case,
            disable=disable,
            enable=enable,
            manual=manual,
            record=record,
            record_after_fail_ms=record_after_fail_ms,
            record_events=record_events,
            record_can=record_can,
            can_max_bytes=can_max_bytes,
            connect=connect,
            time_policy=time_policy,
            speed=speed,
            start_paused=start_paused,
            strict=strict,
            stop_at=stop_at,
            stop_at_ms=stop_at_ms,
            late_tolerance_ms=late_tolerance_ms,
            after_scenario=after_scenario,
            allow_scenarios=allow_scenarios,
        )

        self._keep_logs = keep_logs
        self._events: List[dict] = []
        self._result_event: Optional[dict] = None
        self._result: Optional[dict] = None
        self._events_lock = threading.Lock()
        self._serve = Serve(
            launcher,
            config,
            once=True,
            control=True,
            address=address,
            credentials=credentials,
            tls_cert=tls_cert,
            tls_key=tls_key,
            audit_log=audit_log,
            log_dir=log_dir,
            timeout_ms=timeout_ms,
            describe_timeout_ms=describe_timeout_ms,
            participant_start_timeout_ms=participant_start_timeout_ms,
            participant_stop_timeout_ms=participant_stop_timeout_ms,
            events_stall_ms=events_stall_ms,
            arguments=host_args,
            cwd=cwd,
            stderr=stderr,
            keep_logs=keep_logs,
            on_event=self._record_event,
        )
        try:
            self._run: RunHandle = self._serve.start(
                request=request,
                intent=intent_dict,
                timeline=timeline,
            )
        except BaseException:
            self._serve.close()
            raise

    def _record_event(self, event: dict) -> None:
        with self._events_lock:
            if self._keep_logs or event.get("event") != "log":
                self._events.append(event)
            if event.get("event") == "result":
                self._result_event = event
                self._result = event.get("result")

    @property
    def command(self) -> List[str]:
        """Command-line argv used to start the launcher child process."""
        return self._serve.command

    @property
    def events(self) -> List[dict]:
        """All Events v4 events read from the stream so far, as dicts."""
        with self._events_lock:
            return list(self._events)

    @property
    def result(self) -> Optional[dict]:
        """The settled run result dict once the `result` event has arrived, or `None`."""
        with self._events_lock:
            return self._result

    @property
    def bad_lines(self) -> List[bytes]:
        """Raw non-JSON stdout lines skipped while reading Events v4."""
        return self._serve.bad_lines

    @property
    def stderr_text(self) -> str:
        """Captured stderr output (when `stderr=subprocess.PIPE` was passed)."""
        return self._serve.stderr_text

    def wait_for_event(self, event: str, timeout: float = 60.0, after: Optional[Mapping] = None, **keys) -> dict:
        """The first event named `event` whose keys have the values in `keys` (waits for it); with
        `after` (an event), the first one written after it (by "seq"). LaunchError if the events
        end first or the time is over."""
        deadline = time.monotonic() + timeout
        after_seq = -1 if after is None else after["seq"]
        with self._serve._changed:
            while True:
                with self._events_lock:
                    snapshot = list(self._events)
                    result_event = self._result_event
                for e in snapshot:
                    if (
                        e.get("seq", -1) > after_seq
                        and e.get("event") == event
                        and all(e.get(k) == v for k, v in keys.items())
                    ):
                        return e
                settled = result_event or self._run._result_event
                keys_suffix = f" {keys}" if keys else ""
                if settled is not None or self._serve._ended:
                    if settled is not None:
                        why = _why(settled)
                    else:
                        why = f"its events ended{self._serve._exit_context_locked()}"
                    raise LaunchError(f"vehicle_sil_launch wrote no {event} event{keys_suffix}: {why}")
                self._serve._check_not_reader_thread(f"Launch.wait_for_event({event!r})")
                left = deadline - time.monotonic()
                if left <= 0:
                    raise LaunchError(f"no {event} event{keys_suffix} within {timeout} s")
                self._serve._changed.wait(left)

    @property
    def pid(self) -> int:
        """The child launcher process PID."""
        return self._serve.pid

    @property
    def participant_pids(self) -> Dict[str, int]:
        """Mapping of participant name -> PID from Events v4 `participant`/`started` events seen so far."""
        with self._events_lock:
            return _participant_pids(self._events)

    @property
    def id(self) -> str:
        """Unique ID of this run (as reported in `run_start` and used for `Control(run=...)`)."""
        return self._run.id

    @property
    def address(self) -> str:
        """Where the control server listens (waits for the event "control_server")."""
        return self._run.address

    def control(self, **options: Any) -> "Control":
        """Connect a gRPC `Control` client bound to this run (`run=self.id`)."""
        return self._run.control(**options)

    def timeline(self) -> "Timeline":
        """Load and verify the recorded `Timeline` attributed to this run (delegates to `RunHandle.timeline()`)."""
        return self._run.timeline()

    def send(self, command: Mapping[str, Any]) -> None:
        """One command on the launcher's standard input ({"command": "stop"}, ...)."""
        self._run.send(command)

    def run_scenario(
        self,
        *,
        scenario: Optional[Union[str, os.PathLike]] = None,
        yaml: Optional[str] = None,
        case: Optional[str] = None,
        params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
        cli_params: Optional[Mapping[str, str]] = None,
        files_beside: Optional[Union[str, os.PathLike]] = None,
        wait: bool = False,
        id: Optional[int] = None,
        timeout: float = 30.0,
    ) -> dict:
        """Start a dynamic scenario inside this run (requires `allow_scenarios=True`)."""
        return self._run.run_scenario(
            scenario=scenario,
            yaml=yaml,
            case=case,
            params=params,
            cli_params=cli_params,
            files_beside=files_beside,
            wait=wait,
            id=id,
            timeout=timeout,
        )

    def wait_scenario(self, scenario_id: Optional[int] = None, timeout: float = 60.0) -> dict:
        """Wait for a dynamic scenario's `scenario_result` event."""
        return self._run.wait_scenario(scenario_id=scenario_id, timeout=timeout)

    def stop(self) -> None:
        """Stops the run in order (as Ctrl+C)."""
        self._run.stop()

    def wait(self, timeout: float = 120.0) -> dict:
        """Waits for the launcher to end; its result (the result event's "result"). LaunchError if
        it does not end in time (it is then ended) or wrote no result."""
        deadline = time.monotonic() + timeout
        try:
            result = self._run.wait(timeout=timeout)
        except ServeError:
            with self._serve._changed:
                ended = self._serve._ended
                result_event = self._run._result_event
            if result_event is not None:
                result = result_event["result"]
            elif not ended:
                self._serve.process.kill()
                self._serve.close(timeout=10.0)
                raise LaunchError(f"vehicle_sil_launch did not end within {timeout} s: it was killed") from None
            else:
                try:
                    self._serve.wait(timeout=max(1.0, deadline - time.monotonic()))
                except ServeError:
                    pass
                with self._serve._changed:
                    exit_context = self._serve._exit_context_locked()
                raise LaunchError(f"vehicle_sil_launch ended without writing a result{exit_context}") from None
        self._serve.close_input()
        try:
            self._serve.wait(timeout=max(0.0, deadline - time.monotonic()))
        except ServeError:
            self._serve.close(timeout=10.0)
            raise LaunchError(f"vehicle_sil_launch did not end within {timeout} s: it was killed") from None
        return result

    @property
    def returncode(self) -> Optional[int]:
        """Launcher child process exit code, or `None` if still running."""
        return self._serve.returncode

    def __enter__(self) -> "Launch":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        """Stops the launcher if it still runs and closes the pipes."""
        self._run.stop()
        self._serve.close()
