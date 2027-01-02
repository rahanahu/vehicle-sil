# SPDX-License-Identifier: MIT
"""Thin 1-run helper over `vehicle_sil_launch serve --once` with its control server (standard library only).

    with Launch("build/.../vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
        with launch.control() as c:
            ...
    print(launch.result["result"])

The launcher writes its Events v4 stream on standard output (`serve --once`); the event
`"control_server"` says where the server listens. See docs/control-api.md.
"""
from __future__ import annotations

import json
import os
import threading
from typing import TYPE_CHECKING, Any, Dict, Iterable, List, Literal, Mapping, Optional, Sequence, Tuple, Union

if TYPE_CHECKING:
    from .client import Control
    from .timeline import Timeline

from .protocol import (
    REASON_REAP_UNCONFIRMED,
    REASON_TIMEOUT,
    validate_command_id,
    validate_initial_inputs,
    validate_peer_name,
)
from .serve import (
    ConnectSelection,
    LaunchError,
    RunHandle,
    Serve,
    ServeError,
    _CLEANUP_TIMEOUT_S,
    _MAX_FINDING_DETAIL_CHARS,
    _build_run_intent,
    _copy_serve_error,
    _format_finding,
    _make_deadline,
    _participant_pids,
    _remaining,
    _wait_arg,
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
    "--connect-virtual": "connect={...}",
    "--time-policy": "time_policy=...",
    "--speed": "speed=...",
    "--start-paused": "start_paused=True",
    "--strict": "strict=True",
    "--stop-at-ms": "stop_at_ms=...",
    "--late-tolerance-ms": "late_tolerance_ms=...",
    "--after-scenario": "after_scenario=...",
    "--allow-scenarios": "allow_scenarios=True",
    "--samples": "samples=...",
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
    and `RunHandle`.

    When starting with `allow_scenarios=True`, call `launch.wait_for_event("state", phase="running")`
    before `launch.run_scenario()`. With `start_paused=True`, the run holds before step 0 in
    `phase="waiting"`: resume via `c.sim.resume()` (from `launch.control()`) or
    `launch.send({"command": "resume"})` **before** `launch.wait_for_event("state", phase="running")`
    so the wait does not hang and the dynamic scenario can advance (calling `step()` leaves
    step-0 hold but keeps the simulation paused).
    """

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
        connect: Optional[Mapping[str, ConnectSelection]] = None,
        time_policy: Optional[str] = None,
        speed: Optional[Union[float, int, str]] = None,
        start_paused: Optional[bool] = None,
        strict: Optional[bool] = None,
        stop_at: Optional[Union[int, SimTime]] = None,
        stop_at_ms: Optional[Union[int, SimTime]] = None,
        late_tolerance_ms: Optional[Union[int, SimTime]] = None,
        after_scenario: Optional[str] = None,
        allow_scenarios: Optional[bool] = None,
        samples: Optional[Union[Literal["every_step"], Sequence[str]]] = None,
        record: Sequence[str] = (),
        record_after_fail_ms: Optional[Union[int, SimTime]] = None,
        record_events: Optional[bool] = None,
        record_can: Optional[bool] = None,
        can_max_bytes: Optional[int] = None,
        timeline: Optional[Union[str, os.PathLike]] = None,
        peer: Optional[str] = None,
        initial_inputs: Optional[Mapping[str, Union[bool, int, float]]] = None,
        arguments: Sequence[str] = (),
        cwd: Optional[Union[str, os.PathLike]] = None,
        stderr: Optional[Any] = None,
        keep_logs: bool = True,
    ) -> None:
        host_args = _validate_host_arguments(arguments)
        if initial_inputs is not None and peer is None:
            raise ValueError("initial_inputs requires peer")
        valid_peer = validate_peer_name(peer) if peer is not None else None
        valid_initial_inputs = (
            validate_initial_inputs(initial_inputs) if initial_inputs is not None else None
        )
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
            samples=samples,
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
                peer=valid_peer,
                initial_inputs=valid_initial_inputs,
            )
        except BaseException as exc:
            try:
                self._serve.close()
            except ServeError as close_exc:
                exc.add_note(f"vehicle-sil cleanup after Launch start failure unconfirmed: {close_exc}")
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
        timeout_val, deadline = _make_deadline(timeout)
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
                left = _remaining(deadline)
                if left <= 0:
                    raise LaunchError(f"no {event} event{keys_suffix} within {timeout_val} s")
                self._serve._changed.wait(_wait_arg(left))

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

    def control(self, *, timeout: Optional[float] = None, **options: Any) -> "Control":
        """Connect a prepared gRPC `Control` client bound to this run (`run=self.id`)."""
        return self._run.control(timeout=timeout, **options)

    def timeline(self) -> "Timeline":
        """Load and verify the recorded `Timeline` attributed to this run (delegates to `RunHandle.timeline()`)."""
        return self._run.timeline()

    def send(self, command: Mapping[str, Any], *, timeout: float = 30.0) -> None:
        """One command on the launcher's standard input ({"command": "stop"}, ...)."""
        self._run.send(command, timeout=timeout)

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
        """Start a dynamic scenario inside this run (requires `allow_scenarios=True`).

        Call `wait_for_event("state", phase="running")` after starting the run before calling
        `run_scenario()`. With `start_paused=True`, the run holds before step 0 in
        `phase="waiting"`: resume via `c.sim.resume()` (from `control()`) or
        `send({"command": "resume"})` **before** `wait_for_event("state", phase="running")`
        so the wait does not hang and the dynamic scenario can advance (calling `step()`
        leaves step-0 hold but keeps the simulation paused).
        """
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

    def request_stop(
        self,
        force: Optional[bool] = None,
        *,
        id: Optional[int] = None,
        timeout: float = 30.0,
    ) -> Optional[dict]:
        """Request stopping the run without waiting for its final `result` or launcher exit."""
        return self._run.request_stop(force=force, id=id, timeout=timeout)

    def _close_serve_attaching_note(self, primary: BaseException, *, timeout: float = 10.0) -> None:
        try:
            self._serve.close(timeout=timeout)
        except ServeError as close_exc:
            primary.add_note(f"single-run launcher close unconfirmed: {close_exc}")

    def _wait_single_run_exit(self, deadline: float, timeout_val: float) -> None:
        self._serve.close_input()
        try:
            rc = self._serve.wait(timeout=max(0.0, _remaining(deadline)))
        except ServeError as exc:
            if exc.reason == REASON_REAP_UNCONFIRMED:
                self._close_serve_attaching_note(exc, timeout=0.0)
                raise
            err = LaunchError(f"vehicle_sil_launch did not end within {timeout_val} s: it was killed")
            self._close_serve_attaching_note(err, timeout=0.0)
            raise err from None
        if rc is None or self.returncode is None:
            raise ServeError(
                "vehicle_sil_launch exit code remained None after wait()",
                reason=REASON_REAP_UNCONFIRMED,
            )

    def stop(
        self,
        force: Optional[bool] = None,
        *,
        id: Optional[int] = None,
        timeout: float = 120.0,
    ) -> dict:
        """Stop the run, verify owned ECU reaping and single-run launcher exit within one deadline, and return `result`."""
        self._serve._check_not_reader_thread("Launch.stop()")
        timeout_val, deadline = _make_deadline(timeout)
        if force is not None and not isinstance(force, bool):
            raise TypeError("force must be True, False, or None")
        explicit_id = validate_command_id(id) if id is not None else None
        try:
            result = self._run._stop_until(
                force,
                explicit_id=explicit_id,
                deadline=deadline,
                timeout_label=timeout_val,
            )
        except ServeError as exc:
            if exc.reason == REASON_REAP_UNCONFIRMED:
                self._close_serve_attaching_note(exc, timeout=max(0.0, _remaining(deadline)))
            raise
        self._wait_single_run_exit(deadline, timeout_val)
        return result

    def wait(self, timeout: float = 120.0) -> dict:
        """Wait for the run result, verify owned ECU reaping and single-run launcher exit, and return `result`."""
        self._serve._check_not_reader_thread("Launch.wait()")
        timeout_val, deadline = _make_deadline(timeout)
        try:
            result = self._run._wait_until_deadline(deadline, timeout_val)
        except ServeError as exc:
            if exc.reason == REASON_REAP_UNCONFIRMED:
                self._close_serve_attaching_note(exc, timeout=max(0.0, _remaining(deadline)))
                raise
            if exc.reason == REASON_TIMEOUT:
                close_exc: Optional[ServeError] = None
                try:
                    self._serve.close(timeout=_CLEANUP_TIMEOUT_S)
                except ServeError as exc_close:
                    close_exc = exc_close
                with self._serve._changed:
                    has_result = self._run._result_event is not None
                detail = "stopped on timeout"
                if close_exc is not None and not has_result and self.returncode != 0:
                    detail = "it was killed"
                err = LaunchError(f"vehicle_sil_launch did not end within {timeout_val} s: {detail}")
                if close_exc is not None:
                    err.add_note(f"single-run launcher close unconfirmed: {close_exc}")
                raise err from None
            raise
        self._wait_single_run_exit(deadline, timeout_val)
        return result

    @property
    def returncode(self) -> Optional[int]:
        """Launcher child process exit code, or `None` if still running."""
        return self._serve.returncode

    def __enter__(self) -> "Launch":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        if exc_type is not None:
            try:
                self.close()
            except LaunchError as close_exc:
                if exc_val is not None:
                    close_msg = str(close_exc)
                    existing_notes = getattr(exc_val, "__notes__", ())
                    if close_msg != str(exc_val) and not any(close_msg in note for note in existing_notes):
                        exc_val.add_note(f"vehicle-sil launch close/reap unconfirmed: {close_exc}")
        else:
            self.close()

    def close(self, timeout: float = 60.0) -> Optional[int]:
        """Stop the run if active, verify owned ECU reaping and single-run launcher exit, and close pipes."""
        self._serve._check_not_reader_thread("Launch.close()")
        timeout_val, deadline = _make_deadline(timeout)
        with self._serve._changed:
            already_closed = self._serve._close_done
            settled = self._run._result_event is not None
            ended = self._serve._ended
        if already_closed:
            return self._serve.close(timeout=timeout_val)

        primary_exc: Optional[BaseException] = None
        try:
            if not settled and not ended:
                self._run._stop_until(
                    False,
                    explicit_id=None,
                    deadline=deadline,
                    timeout_label=timeout_val,
                )
            else:
                self._run._wait_until_deadline(deadline, timeout_val)
        except ServeError as exc:
            primary_exc = exc

        with self._serve._changed:
            run_still_active = self._run._result_event is None and not self._serve._ended
        remaining = max(0.0, _remaining(deadline))
        close_budget = max(remaining, _CLEANUP_TIMEOUT_S) if run_still_active else remaining
        rc: Optional[int] = None
        try:
            rc = self._serve.close(timeout=close_budget)
        except ServeError as close_exc:
            if primary_exc is not None:
                primary_exc.add_note(f"single-run launcher close also failed: {close_exc}")
            else:
                primary_exc = close_exc

        if (
            isinstance(primary_exc, ServeError)
            and primary_exc.reason == REASON_REAP_UNCONFIRMED
        ):
            with self._serve._changed:
                if self._serve._close_done and self._serve._close_error is None:
                    self._serve._close_error = _copy_serve_error(primary_exc)

        if primary_exc is not None:
            raise primary_exc
        if rc is None or self.returncode is None:
            raise ServeError(
                "vehicle_sil_launch exit code remained None after close()",
                reason=REASON_REAP_UNCONFIRMED,
            )
        return rc
