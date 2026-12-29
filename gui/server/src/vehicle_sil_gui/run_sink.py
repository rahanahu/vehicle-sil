"""Active run state container (`Run`) and runtime callback adapter (`_RunSink`)."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from . import control
from .allowed import Facts
from .can_trace import CanTraceStore
from .hub import Hub
from .launcher import hide_request
from .recording import Recording
from .runtime_handle import LauncherRuntime, RunHandle
from .session import Session, now_iso
from .timelines import Timelines
from .variables import Variables

if TYPE_CHECKING:
    from .xl_launch import XlBridgePlan
    from ._local_peer import LocalPeers

MAX_LINE = 16 * 1024 * 1024  # one line of the launcher's events (a check with many variables is long)

log = logging.getLogger("vehicle_sil_gui")


@dataclass(eq=False)
class Run:
    """One active or completed run and the session it feeds."""

    session: Session
    handle: RunHandle
    variables: Variables
    silence_task: asyncio.Task | None = None
    step_task: asyncio.Task[Any] | None = None
    features: tuple[str, ...] = ()  # of the launcher that runs it (version --json when it started)
    credentials: Path | None = None  # the control server's credentials file, until the launcher has read it
    request: Path | None = None  # the request file (what the browser chose); its name is hidden from the output
    request_gone: bool = False  # the file is removed (when the launcher has ended)
    token: str | None = None  # of that file
    recording: Recording = field(default_factory=Recording)  # the applied writes made through this server
    timeline: Path | None = None  # the file the launcher writes the scenario's timeline to (--timeline)
    preflight_timing: dict = field(default_factory=dict)
    local_peers: LocalPeers | None = None
    xl_plan: XlBridgePlan | None = None  # reserved XL channels awaiting this handle's final result report

    @property
    def can(self) -> CanTraceStore:
        return self.session.can_trace


class _RunSinkHost(Protocol):
    """Narrow RunManager surface consumed by `_RunSink`."""

    runtime: LauncherRuntime
    timelines: Timelines
    step_coord: Any
    time_waiters: Any
    _hub: Hub
    _runs: set[Run]

    def relay_event(self, session: Session, event: dict, size: int, run: Run | None = None) -> None: ...

    def session_message(self, session: Session) -> dict: ...

    def allowed(self, session: Session | None = None) -> dict: ...

    def facts(self) -> Facts: ...

    async def _close_variables(self, run: Run, *, end_reason: str | None = None) -> None: ...

    async def _keep_timeline(self, run: Run) -> None: ...

    def _remove_credentials(self, run: Run, last: bool = False) -> None: ...

    def _wake_can(self) -> None: ...

    def _on_run_result_for_xl(self, run: Run, event: dict) -> None: ...


class _RunSink:
    """Routes runtime lifecycle callbacks for one run to RunManager, Session, Variables, and Hub."""

    def __init__(self, manager: _RunSinkHost, run: Run):
        self._runs = manager
        self._run = run
        self.check_decision = asyncio.Event()
        self.cleanup_done = asyncio.Event()

    def on_stdout_event(self, event: dict, size: int) -> None:
        run = self._run
        if event.get("event") == "result":
            self._runs._on_run_result_for_xl(run, event)
        if run.session.discarded:
            return
        self._runs.relay_event(run.session, event, size, run)
        st = run.session._staging
        if st is not None and st.decision:
            self.check_decision.set()

    def on_stdout_line(self, line: str | None) -> None:
        run, session = self._run, self._run.session
        if session.discarded:
            return
        if line is None:
            if session.staged:
                session.stage_line_too_long()
                return
            messages = session.problem("line-too-long", f"the launcher wrote a line longer than "
                                       f"{MAX_LINE} bytes: it is skipped", None)
            if session.check is None and not session.check_timing and run.preflight_timing:
                # Check and run use the same intent, including its stop time.
                session.check_timing = run.preflight_timing
                messages.append(self._runs.session_message(session))
            self._runs._hub.broadcast(messages)
        elif line.strip():
            raw = hide_request(line, run.request) if run.request is not None else line
            text = raw if isinstance(raw, str) else line
            if session.silent_s is not None:
                messages = session.bad_line(text, allowed=self._runs.allowed(session))
            else:
                messages = session.bad_line(text)
            if messages:
                self._runs._hub.broadcast(messages)

    def on_stderr_line(self, line: str) -> None:
        if not line or self._run.session.discarded:
            return
        run = self._run
        raw = hide_request(line, run.request) if run.request is not None else line
        text = raw if isinstance(raw, str) else line
        messages = run.session.stderr_line(text)
        if messages:
            self._runs._hub.broadcast(messages)

    def on_problem(self, code: str, message: str, detail: object = None) -> None:
        session = self._run.session
        if session.discarded:
            return
        messages = session.problem(code, message, detail)
        if messages:
            self._runs._hub.broadcast(messages)

    def on_process_exited(self, returncode: int | None) -> None:
        run = self._run
        if run.session.staged:
            run.session.stage_exit(returncode)
            return
        if run.silence_task is not None:
            run.silence_task.cancel()
        # Recorded now (api/session and a stop see it), sent with the end: a summary sent before the
        # launcher's last lines are read would be older than the events that follow it.
        run.session.launcher_exited(returncode, tell=False)
        run.request_gone = control.remove(run.request)  # the launcher has ended: it needs the file no more
        self._runs.step_coord.on_run_ended(run.session.id)
        self._runs.time_waiters.on_run_ended(run.session.id)

    async def on_run_finished(self, *, output_cut: bool = False, launcher_alive: bool = False) -> None:
        run = self._run
        if run.session.staged:
            run.session.stage_finish(output_cut, launcher_alive)
            if not run.session.discarded:
                self.check_decision.set()
            return
        if run.silence_task is not None:
            run.silence_task.cancel()
        if not run.request_gone:
            run.request_gone = control.remove(run.request)
        self._runs.step_coord.on_run_ended(run.session.id)
        self._runs.time_waiters.on_run_ended(run.session.id)
        end_reason = self._pre_control_end_reason(run, output_cut=output_cut)
        await self._runs._close_variables(run, end_reason=end_reason)  # before the end: the summary sent with it has their last state
        if run.session.ended_at is None:
            run.session.ended_at = now_iso()
        await self._runs._keep_timeline(run)  # before the end too: the summary says where the file is
        self._runs._hub.broadcast(run.session.ended(
            output_cut=output_cut, launcher_alive=launcher_alive,
            facts=self._runs.facts(), execution_status=self._runs.runtime.execution_status(),
            timelines=self._runs.timelines.summaries(),
        ))
        self._runs._wake_can()

    @staticmethod
    def _pre_control_end_reason(run: Run, *, output_cut: bool) -> str | None:
        if run.variables.source is not None or run.variables.state != "connecting":
            return None
        session = run.session
        result = session.result
        if isinstance(result, dict) and result.get("ok") is False:
            detail = result.get("message") or result.get("end") or result.get("result")
            if isinstance(detail, str) and detail.strip():
                return f"the run ended before its control server started ({detail.strip()})"
        if session.problems:
            detail = session.problems[-1].get("message")
            if isinstance(detail, str) and detail.strip():
                return f"the run ended before its control server started ({detail.strip()})"
        if session.exit_code not in (None, 0):
            return f"the run ended before its control server started (launcher exit code {session.exit_code})"
        if output_cut:
            return "the run ended before its control server started (launcher output cut off)"
        return None

    async def on_run_cleanup(self) -> None:
        session = self._run.session
        if session.staged:
            if not session.discarded:
                session.mark_cleanup_staged()
                self.cleanup_done.set()
                return
            await self._cleanup_run()
            self.cleanup_done.set()
            return
        await self._cleanup_run()

    async def _cleanup_run(self) -> None:
        run = self._run
        if run.silence_task is not None:
            run.silence_task.cancel()
            await asyncio.gather(run.silence_task, return_exceptions=True)
            run.silence_task = None
        self._runs._remove_credentials(run, last=True)
        if not run.request_gone and not control.remove(run.request):
            log.warning("the request file %s of run %s could not be removed: remove it by hand", run.request,
                        run.session.id)
        if not run.variables.closed:  # cancelled on the way: the connection is still closed
            await asyncio.shield(self._runs._close_variables(run))
        self._runs.time_waiters.on_run_ended(run.session.id)
        self._runs._runs.discard(run)
