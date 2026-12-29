"""One run of the launcher as the screen sees it: a summary of the events the launcher wrote, and its recent log.

The server makes no state of its own: the summary is what the launcher's events said (phase, check,
participants, findings, result), what the server did to the launcher (started it, asked it to stop) and noticed
about it (it exited; a line that is not an event, out-of-order seq, no result at the end). The summary is enough to
rebuild a screen; of the events themselves only log lines are kept, for a screen that reconnects. Everything
kept has a limit in count and in bytes, and what is dropped is counted. Nothing here does I/O; the caller feeds
lines and gets back the messages to send to the screens.
"""

from __future__ import annotations

import itertools
import json  # noqa: F401 - kept for callers/tests inspecting session.json
import math
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .allowed import Facts, RunFacts, allowed as allowed_of, project_run_facts
from .can_trace import CAN_LIMITS, CanLimits, CanTraceStore
from .contracts import validate_launcher_event
from .launcher import CONTROL_EVENT, CONTROL_SUMMARY_FIELD, SCENARIO_STEP_EVENT, STEP_MS_MAX
from .session_logs import SHARED_LOG, _DroppedSeqs, _Log, _LogStore, _Staging
from .session_projection import (
    ENVELOPE,
    ESSENTIAL,
    MAX_CALL_STACK_FRAMES,
    MAX_CALL_STACK_PARAMS,
    MAX_COUNT,
    MAX_SCENARIO_PARAMS,
    NO_VARIABLES,
    SCENARIO_STEP_FIELDS,
    SERVER_PROBLEMS,
    SILENT_AFTER_S,
    STDERR,
    STOP_FORCED,
    STOP_NONE,
    STOP_REQUESTED,
    Limits,
    StopMode,
    build_scenario_summary,
    check_timing,
    classify_check_decision,
    clean_utf8,
    copy_intent as _copy_intent,
    cut_text,
    extract_ended_sim_ms,
    fit_small_event,
    is_count as _is_count,
    is_int as _is_int,
    json_size as _size,
    now_iso,
    sanitize_call_stack,
    sanitize_scenario_params,
    sanitize_scenario_step,
    summarize_oversized_result,
)

__all__ = [
    "ENVELOPE",
    "ESSENTIAL",
    "Limits",
    "MAX_CALL_STACK_FRAMES",
    "MAX_CALL_STACK_PARAMS",
    "MAX_COUNT",
    "MAX_SCENARIO_PARAMS",
    "NO_VARIABLES",
    "SCENARIO_STEP_FIELDS",
    "SERVER_PROBLEMS",
    "SHARED_LOG",
    "SILENT_AFTER_S",
    "STDERR",
    "STOP_FORCED",
    "STOP_NONE",
    "STOP_REQUESTED",
    "Session",
    "StopMode",
    "_DroppedSeqs",
    "_Log",
    "_Staging",
    "_copy_intent",
    "_is_count",
    "_is_int",
    "_size",
    "check_timing",
    "now_iso",
]


_TERMINAL_PARTICIPANT_STATES = ("ended", "killed", "failed", "not_started", "disabled")


@dataclass
class Session:
    id: str
    file: str
    disable: list[str]
    speed: float | str | None
    start_paused: bool
    limits: Limits = field(default_factory=Limits)
    launcher_pid: int | None = None
    launcher_mode: str = "cold"
    started_at: str = field(default_factory=now_iso)
    scenario: str | None = None  # the scenario file given to --scenario (root-relative), or None
    manual: list[str] = field(default_factory=list)  # the names given to --manual (the user starts them)
    staged: bool = False  # pre-start buffering until the initial check settles on pass or fail
    intent: dict[str, Any] = field(default_factory=dict)  # root-relative GUI API intent for re-running this session
    can_limits: CanLimits = field(default_factory=lambda: CAN_LIMITS)
    can_live_supported: bool = True
    started_order: int = 0

    def __post_init__(self) -> None:
        self.id = str(self.id)
        if self.intent is None:
            self.intent = {}
        self.ended_at: str | None = None
        self.state = "running"  # until the run ends and its output is read
        self.launcher_running = True
        self.launcher_process_alive = True
        self.exit_code: int | None = None
        self.signal: int | None = None
        self.stop = STOP_NONE
        self.phase: str | None = None
        self.last_seq: int | None = None
        self.last_t_ms: int | None = None
        self.time: dict | None = None
        self.check: dict | None = None
        self.check_timing: dict = {}  # kept only when the full check cannot be retained
        self.registry: dict | None = None
        self.participants: dict[str, dict] = {}
        self.participants_omitted = 0
        self.findings: list[dict] = []
        self.findings_bytes = 0
        self.findings_omitted = 0
        self.last_command: dict | None = None
        self.launcher_state: dict | None = None  # the last `state` event of the launcher (what it accepts now)
        self.next_stream_seq: Callable[[], int] = itertools.count(1).__next__
        self.result: dict | None = None
        self.problems: list[dict] = []
        self.problems_omitted = 0
        self._problem_counts = {"launcher": 0, "server": 0}
        self._stderr_lines = 0
        self._stderr_last: deque[str] = deque(maxlen=self.limits.stderr_last)
        self.run_id: str | None = None
        self.run_t0_ms: int = 0
        self._log_store = _LogStore(self.limits)
        self._logs: dict[str, _Log] = self._log_store.logs
        self._limit_reported: set[str] = set()
        self._small_problems: list[dict] = []
        self.last_line_at = time.monotonic()  # when the launcher last wrote a line (or started)
        self.silent_s: int | None = None  # how long it has written nothing, once that is SILENT_AFTER_S or more
        # The ECUs' variables of the run (the schema, the state, the last operations), made by the server's
        # variables.Variables when a summary is asked for. Not in the `session` messages (see message).
        self.variables: Callable[[], dict] | None = None
        # The scenario's progress (a run with --scenario): from the check, the scenario_step events, the result.
        self.scenario_name: str | None = None
        self.scenario_case: str | None = (
            self._cut(self._clean_utf8(self.intent["case"]), self.limits.message_chars)
            if self.scenario is not None and isinstance(self.intent, dict)
            and isinstance(self.intent.get("case"), str) and self.intent["case"]
            else None
        )
        self.scenario_params: list[dict[str, Any]] | None = None
        self.scenario_step_count: int | None = None
        self.scenario_steps: dict[int, dict] = {}
        self.scenario_steps_omitted = 0
        self.scenario_status: str | None = None
        self.scenario_over_at_ms: float | None = None
        self.scenario_handed_over: bool = False
        self.ended_sim_ms: int | None = None
        # Where the server serves the run's timeline file (api/timeline/<id>), once the run has ended with one.
        self.timeline_url: str | None = None
        self.can_trace = CanTraceStore(
            limits=self.can_limits,
            record_can=bool(self.intent.get("record_can")),
            supported=self.can_live_supported,
        )
        self._staging: _Staging | None = _Staging() if self.staged else None

    @property
    def _log_bytes(self) -> int:
        return self._log_store.total_bytes

    @_log_bytes.setter
    def _log_bytes(self, value: int) -> None:
        self._log_store.total_bytes = value

    # ------------------------------------------------------------ pre-start staging

    @property
    def discarded(self) -> bool:
        return self._staging is not None and self._staging.discarded

    def _inspect_check_decision(self, st: _Staging, ev: object) -> None:
        if st.decision:
            return
        outcome = classify_check_decision(ev, self.file)
        if outcome is None:
            return
        verdict, payload = outcome
        if verdict == "passed":
            st.settle(passed=payload)
        elif verdict == "failed":
            st.settle(failed=payload)
        else:
            st.settle()

    def _stage_problem_room(self, st: _Staging, room: str | None) -> bool:
        if room is None:
            return True
        limit = self.limits.server_problems if room == "server" else self.limits.problems
        if st.problem_counts[room] < limit:
            st.problem_counts[room] += 1
            return True
        st.omitted_problems += 1
        return False

    def stage_line_too_long(self) -> None:
        st = self._staging
        if st is None or st.discarded:
            return
        if not st.line_too_long_seen:
            st.line_too_long_seen = True
            st.items.append((st.next_order(), ("line_too_long",)))
        elif self._stage_problem_room(st, "launcher"):
            st.items.append((st.next_order(), ("line_too_long",)))

    def stage_exit(self, returncode: int | None) -> None:
        if (st := self._staging) is not None and not st.discarded:
            st.items.append((st.next_order(), ("exit", returncode)))

    def stage_finish(self, output_cut: bool, launcher_alive: bool) -> None:
        if (st := self._staging) is not None and not st.discarded:
            st.settle()
            st.items.append((st.next_order(), ("finish", output_cut, launcher_alive)))

    def mark_cleanup_staged(self) -> None:
        if self._staging is not None:
            self._staging.cleanup_called = True

    def discard_staging(self) -> None:
        """Discards staged pre-start payloads when a start fails, times out, or is cancelled."""
        if self._staging is not None:
            self._staging = _Staging(discarded=True)
            self._log_store.clear()
            self._stderr_last.clear()

    def take_staged(self) -> _Staging | None:
        """Detaches staging buffers and switches to live mode, leaving pre-event summary clean."""
        st = self._staging
        if st is None:
            return None
        self._log_store.snapshot_and_clear_for_staging(st)
        self.staged = False
        self._staging = None
        return st

    def apply_prestart_dropped(self, st: _Staging, *, prestart_seq: int) -> list[dict]:
        """Restores pre-start log buckets when drops occurred and returns an out-of-band `dropped` notice."""
        return self._log_store.apply_prestart_dropped(st, run_id=self.id, prestart_seq=prestart_seq)

    def clamp_prestart_seq(self, seq: int) -> None:
        """Clamps prestart_seq to the current stream head when zero stamped frames followed `variables`."""
        self._log_store.clamp_prestart_seq(seq)

    # ------------------------------------------------------------ input

    def _with_silence(self, fn: Callable[[], list[dict]], *, allowed: dict | None = None) -> list[dict]:
        self.last_line_at = time.monotonic()
        if self.silent_s is not None:  # it was silent, and writes again
            self.silent_s = None
            return [self.message(allowed=allowed), *fn()]
        return fn()

    def bad_line(self, line: str, *, allowed: dict | None = None) -> list[dict]:
        """Records a non-event line from the launcher's standard output as a launcher-output problem."""
        return self._with_silence(lambda: self.problem(
            "launcher-output",
            "the launcher wrote a line that is not an event (a JSON object with \"event\"): "
            "the line is ignored; if it repeats, the launcher and this GUI do not match",
            self._cut(line),
        ), allowed=allowed)

    def feed_event(self, event: dict, size: int, *, allowed: dict | None = None) -> list[dict]:
        """Takes one already-parsed event dict and its UTF-8 byte size; returns the messages for the screens."""
        return self._with_silence(lambda: self._feed_event(event, size), allowed=allowed)

    def _feed_event(self, event: dict, size: int, *, detail: str | None = None) -> list[dict]:
        st = self._staging
        if st is not None:
            if st.discarded:
                return []
            self._inspect_check_decision(st, event)

        def problem_detail() -> str:
            return self._cut(detail if detail is not None else repr(event))

        if not isinstance(event, dict) or not isinstance(event.get("event"), str):
            return self.problem("launcher-output",
                                "the launcher wrote a line that is not an event (a JSON object with \"event\"): "
                                "the line is ignored; if it repeats, the launcher and this GUI do not match",
                                problem_detail())
        seq = event.get("seq")
        if not _is_count(seq):
            return self.problem("launcher-output",
                                f"the launcher wrote a '{self._cut(event['event'])}' event without a seq that is an "
                                "integer from 0 to 2^53: it is ignored", problem_detail())
        prev_seq = st.last_seq if st is not None else self.last_seq
        if prev_seq is not None and seq <= prev_seq:
            return self.problem("seq-order",
                                f"the launcher wrote seq {seq} after {prev_seq}: the event is ignored "
                                "(events must come in order)", problem_detail())
        kind = event["event"]
        if st is not None:
            st.last_seq = seq
        else:
            self.last_seq = seq
        wrong = None if "t_ms" not in event or _is_count(event["t_ms"]) else "t_ms is not an integer from 0 to 2^53"
        if wrong is None:
            if st is None and "t_ms" in event:
                self.last_t_ms = event["t_ms"]
            wrong = validate_launcher_event(event)
        if wrong is not None:
            return self.problem("bad-event", f"the launcher wrote a '{kind}' event whose {wrong}: it is "
                                             "ignored (not shown); the launcher and this GUI may not match",
                                problem_detail())
        if st is not None:
            if kind == "log":
                self._keep_log(event, size, st.next_order())
            elif kind == "log_dropped":
                self._stage_marker(st, event, size)
            elif kind == "heartbeat":
                st.heartbeat = (st.next_order(), event, size)
            else:
                st.items.append((st.next_order(), ("event", event, size)))
            return []
        if kind == "can_status":
            self.can_trace.on_status(
                event["state"],
                event["networks"],
                max_bytes=event.get("max_bytes"),
            )
            return [{"type": "can_status", "run_id": self.id, "can": self.can_trace.summary()}]
        if kind == "can_batch":
            if self.can_trace.add_batch(
                event["networks"],
                event["frames"],
                seqs=event.get("seqs"),
            ):
                return [{"type": "can_status", "run_id": self.id, "can": self.can_trace.summary()}]
            return []
        if kind == "can_dropped":
            self.can_trace.add_dropped(event.get("queue", {}), event.get("stream", {}), event.get("untimed", {}))
            return []
        out = self._apply(event, size)
        sseq = self.next_stream_seq()
        if kind == "log":
            self._keep_log(event, size, sseq)
        elif kind == "log_dropped":
            self._keep_marker(event, size, sseq)
        out.append({"type": "event", "stream_seq": sseq, "run_id": self.id, "event": event})
        return out

    def _apply(self, event: dict, size: int) -> list[dict]:
        kind = event["event"]
        out: list[dict] = []
        if kind == "run_start":
            if isinstance(event.get("run"), str):
                self.run_id = event["run"]
            if _is_count(event.get("t_ms")):
                self.run_t0_ms = event["t_ms"]
        elif kind == SCENARIO_STEP_EVENT:
            self._keep_step(event)
        elif kind == "check":
            check = event["check"]
            self._scenario_of_check(check)
            self.check_timing = {}
            if size <= self.limits.object_bytes:
                self.check = check
            else:
                self.check = None
                self.check_timing = check_timing(check)
                out += self._limit("check", f"the launcher's check is larger than {self.limits.object_bytes} "
                                            "bytes: it is shown now, but not kept for a screen opened later")
        elif kind == "result":
            res = event["result"]
            self._scenario_of_result(res)
            self.ended_sim_ms = extract_ended_sim_ms(res)
            if size <= self.limits.object_bytes:
                self.result = res
            else:
                self.result = summarize_oversized_result(res)
                out += self._limit("result", f"the launcher's result is larger than {self.limits.object_bytes} "
                                             "bytes: only its short plain fields are kept for a screen opened later")
        elif kind == "finding":
            entry = {k: v for k, v in event.items() if k not in ENVELOPE}
            if "call_stack" in entry:
                entry["call_stack"] = self._keep_call_stack(entry["call_stack"])
            if len(self.findings) < self.limits.findings and self.findings_bytes + size <= self.limits.findings_bytes:
                self.findings.append(entry)
                self.findings_bytes += size
            else:
                self.findings_omitted += 1
                out += self._limit("findings", f"more findings than {self.limits.findings} (or "
                                               f"{self.limits.findings_bytes} bytes): later ones are shown now, but "
                                               "not kept for a screen opened later")
        elif kind == "phase":
            if len(event["phase"]) <= self.limits.small_bytes:
                self.phase = event["phase"]
            else:
                out += self._limit(kind, f"the launcher wrote a phase name longer than {self.limits.small_bytes} "
                                         "characters: it is shown now, but not kept for a screen opened later")
        elif kind == "time":
            kept = self._small(kind, {k: v for k, v in event.items() if k != "run"}, None)
            self.time = kept if kept is not None else self.time
        elif kind == "state":
            if self.scenario is not None and event.get("handed_over") is True:
                self.scenario_handed_over = True
                self.scenario_status = "passed"
                over = event.get("scenario_over_at_ms")
                if _is_int(over) and 0 <= over <= STEP_MS_MAX:
                    self.scenario_over_at_ms = over
            # Only the last one is kept (the launcher writes one whenever what it accepts changes); with its seq
            # and rev, so that a screen tells a new one from the same one sent again in a later summary.
            if size <= self.limits.state_bytes:
                self.launcher_state = {k: v for k, v in event.items() if k not in ("event", "t_ms", "run")}
            else:
                out += self._limit("state", f"the launcher's state is larger than {self.limits.state_bytes} "
                                            "bytes: it is shown now, but not kept for a screen opened later")
        elif kind == "registry":
            kept = self._small(kind, {k: v for k, v in event.items() if k not in ENVELOPE}, None)
            self.registry = kept if kept is not None else self.registry
        elif kind == "command":
            # with its seq: a screen tells a new answer from the same one sent again in a later summary
            kept = self._small(kind, {k: v for k, v in event.items() if k not in ("event", "t_ms", "run", "asked_run")}, None)
            self.last_command = kept if kept is not None else self.last_command
        elif kind in ("participant", CONTROL_EVENT):
            name = event["name"]
            if name in self.participants or len(self.participants) < self.limits.participants:
                fields = {k: v for k, v in event.items() if k not in ENVELOPE}
                old = self.participants.get(name, {"name": name})
                if kind == CONTROL_EVENT:
                    # the participant's control link, kept as one field of its entry
                    fields = {"name": name, CONTROL_SUMMARY_FIELD: {k: v for k, v in fields.items() if k != "name"}}
                elif event["state"] == "started" or (
                    event["state"] == "joined" and old.get("state") in _TERMINAL_PARTICIPANT_STATES
                ):
                    # A new process owns its entire entry, including any omitted fields.
                    old = {"name": name}
                elif event["state"] == "stop_requested":
                    # kept after later states: a participant asked to stop that then ends is not a failure
                    fields["stop_requested"] = True
                kept = self._small("participant", fields, old)
                if kept is not None:
                    # Preserve link diagnostics, but never report a live connection after termination.
                    link = kept.get(CONTROL_SUMMARY_FIELD)
                    if (kept.get("state") in _TERMINAL_PARTICIPANT_STATES
                            and isinstance(link, dict) and link.get("state") == "connected"):
                        del kept[CONTROL_SUMMARY_FIELD]
                    self.participants[name] = kept
            else:
                self.participants_omitted += 1
                out += self._limit("participants", f"more participants than {self.limits.participants}: the "
                                                   "later ones are shown now, but not kept for a screen opened later")
        out += self._small_problems
        self._small_problems = []
        return out

    def _small(self, kind: str, fields: dict, old: dict | None) -> dict | None:
        kept, limit_msg = fit_small_event(kind, fields, old, self.limits.small_bytes)
        if limit_msg is not None:
            self._small_problems += self._limit(kind, limit_msg)
        return kept

    def _keep_call_stack(self, raw: object) -> list[dict] | None:
        return sanitize_call_stack(raw, self.limits.message_chars)

    def _keep_step(self, step: object) -> None:
        if self.scenario is None or not isinstance(step, dict):
            return
        index = step.get("index")
        if not _is_int(index) or index < 1:
            return
        if index > self.limits.scenario_steps:
            self.scenario_steps_omitted = max(self.scenario_steps_omitted, index - self.limits.scenario_steps)
            return
        self.scenario_steps[index] = sanitize_scenario_step(
            step, self.scenario_steps.get(index), self.limits.message_chars,
        )

    def _keep_scenario_params(self, raw: object) -> list[dict[str, Any]] | None:
        return sanitize_scenario_params(raw, self.limits.message_chars)

    def _scenario_of_check(self, check: dict) -> None:
        found = check.get("scenario")
        if self.scenario is None or not isinstance(found, dict):
            return
        if isinstance(found.get("name"), str):
            self.scenario_name = self._cut(self._clean_utf8(found["name"]), self.limits.message_chars)
        if isinstance(found.get("case"), str) and found["case"]:
            self.scenario_case = self._cut(self._clean_utf8(found["case"]), self.limits.message_chars)
        if "params" in found:
            params = self._keep_scenario_params(found.get("params"))
            if params is not None:
                self.scenario_params = params
        if _is_count(found.get("steps")):
            self.scenario_step_count = found["steps"]

    def _scenario_of_result(self, result: dict) -> None:
        found = result.get("scenario")
        if self.scenario is None or not isinstance(found, dict):
            return
        if isinstance(found.get("status"), str):
            self.scenario_status = self._cut(self._clean_utf8(found["status"]), 100)
        over = found.get("over_at_ms")
        if isinstance(over, (int, float)) and not isinstance(over, bool) and math.isfinite(over):
            self.scenario_over_at_ms = over
        elif not self.scenario_handed_over:
            self.scenario_over_at_ms = None
        if isinstance(found.get("name"), str):
            self.scenario_name = self._cut(self._clean_utf8(found["name"]), self.limits.message_chars)
        if isinstance(found.get("case"), str) and found["case"]:
            self.scenario_case = self._cut(self._clean_utf8(found["case"]), self.limits.message_chars)
        if "params" in found:
            params = self._keep_scenario_params(found.get("params"))
            if params is not None:
                self.scenario_params = params
        steps = found.get("steps")
        if isinstance(steps, list):
            for step in steps:
                self._keep_step(step)
            if self.scenario_step_count is None:
                self.scenario_step_count = len(steps)

    def scenario_summary(self) -> dict | None:
        return build_scenario_summary(
            scenario=self.scenario,
            name=self.scenario_name,
            case=self.scenario_case,
            step_count=self.scenario_step_count,
            steps=self.scenario_steps,
            steps_omitted=self.scenario_steps_omitted,
            status=self.scenario_status,
            over_at_ms=self.scenario_over_at_ms,
            handed_over=self.scenario_handed_over,
            params=self.scenario_params,
        )

    def _keep_log(self, event: dict, size: int, stream_seq: int) -> None:
        self._log_store.keep_log(event, size, stream_seq, record_ring=not self.staged)

    def _log_of(self, source: str) -> _Log:
        return self._log_store.log_of(source)

    def _stage_marker(self, st: _Staging, event: dict, size: int) -> None:
        self._log_store.stage_marker(st, event, size)

    def _keep_marker(self, event: dict, size: int, stream_seq: int) -> None:
        self._log_store.keep_marker(event, size, stream_seq, record_ring=not self.staged)

    def log_key(self, source: str) -> str:
        """The name under which the log lines of a source are counted in the summary."""
        return self._log_store.log_key(source)

    def _limit(self, what: str, message: str) -> list[dict]:
        """A kept-limit problem, once per kind of thing."""
        if what in self._limit_reported:
            return []
        self._limit_reported.add(what)
        return self.problem("kept-limit", message, {"what": what})

    def problem(self, code: str, message: str, detail: Any) -> list[dict]:
        """A problem for the screens, kept in the summary while its room has space: the server's own problems,
        the launcher's standard error (bounded by stderr_line) and the rest of what the launcher wrote each have
        their own room."""
        room = "server" if code in SERVER_PROBLEMS else None if code == STDERR else "launcher"
        st = self._staging
        if st is not None:
            if not st.discarded and self._stage_problem_room(st, room):
                st.items.append((st.next_order(), ("problem", code, message, detail)))
            return []
        entry = {"code": code, "message": message, "detail": detail}
        limit = self.limits.server_problems if room == "server" else self.limits.problems
        if room is None or self._problem_counts[room] < limit:
            self.problems.append(entry)
            if room is not None:
                self._problem_counts[room] += 1
        else:
            self.problems_omitted += 1
        return [{"type": "error", "stream_seq": self.next_stream_seq(), "run_id": self.id, **entry}]

    def stderr_line(self, line: str) -> list[dict]:
        """A line of the launcher's standard error. The first stderr_first lines are problems at once; of the
        later ones only the last stderr_last are kept, and they become problems when the run ends (the last
        lines of a launcher that fails say why)."""
        st = self._staging
        if st is not None and st.discarded:
            return []
        self._stderr_lines += 1
        if self._stderr_lines > self.limits.stderr_first:
            self._stderr_last.append(line)
            return []
        if st is not None:
            st.items.append((st.next_order(), ("stderr_first", line)))
            return []
        return self._stderr_problem(line)

    def _stderr_problem(self, line: str) -> list[dict]:
        cut = cut_text(line, self.limits.message_chars)
        return self.problem(STDERR, f"the launcher wrote: {cut}", None)

    def _stderr_end(self) -> list[dict]:
        out: list[dict] = []
        skipped = self._stderr_lines - self.limits.stderr_first - len(self._stderr_last)
        if skipped > 0:
            out += self.problem(STDERR, f"the launcher wrote {skipped} more lines to its standard error here: "
                                        f"they are not shown (only the first {self.limits.stderr_first} and the "
                                        f"last {self.limits.stderr_last} are)", {"skipped": skipped})
        for line in self._stderr_last:
            out += self._stderr_problem(line)
        self._stderr_last.clear()
        return out

    # ------------------------------------------------------------ what the server did and saw

    def request_stop(self, force: bool) -> StopMode | None:
        """Records a stop request and returns the StopMode to send, or None when nothing new is requested."""
        if self.state != "running" or not self.launcher_running:
            return None
        if not force:
            if self.stop != STOP_NONE:
                return None
            self.stop = STOP_REQUESTED
            return "graceful"
        if self.stop == STOP_FORCED:
            return None
        self.stop = STOP_FORCED
        return "force"

    def check_silence(self, now: float, after_s: float = SILENT_AFTER_S, *,
                      allowed: dict | None = None) -> list[dict]:
        """Whether the launcher has written nothing for after_s or more while its process runs and before its
        result (when it writes a heartbeat every second): the summary says for how long (`launcher.silent_s`,
        updated every after_s), and a problem says so once each time it falls silent."""
        if self.state != "running" or not self.launcher_running or self.result is not None:
            return []
        silent = now - self.last_line_at
        if silent < after_s:
            return []
        shown = int(silent // after_s * after_s)
        if self.silent_s is not None and shown <= self.silent_s:
            return []
        out = []
        if self.silent_s is None:
            out = self.problem("launcher-silent",
                               f"the launcher has written nothing for {shown} s, not even the heartbeat it writes "
                               "every second: it may hang; stop the run, or stop the GUI server if that does not "
                               "end it", {"seconds": shown})
        self.silent_s = shown
        return out + [self.message(allowed=allowed)]

    def launcher_exited(self, returncode: int | None, *, tell: bool = True,
                        facts: Facts | None = None, execution_status: dict | None = None) -> list[dict]:
        """The launcher process has exited (its output may still be being read). A negative returncode is the
        POSIX signal that ended it. The message is for a caller that sends it at once."""
        self.launcher_running = False
        self.launcher_process_alive = False
        self.silent_s = None
        if returncode is not None and returncode < 0:
            self.exit_code, self.signal = None, -returncode
        else:
            self.exit_code, self.signal = returncode, None
        return [self.message(allowed=self.allowed(facts, execution_status))] if tell else []

    def ended(
        self,
        output_cut: bool = False,
        *,
        launcher_alive: bool = False,
        facts: Facts | None = None,
        execution_status: dict | None = None,
        timelines: list[dict[str, Any]] | None = None,
    ) -> list[dict]:
        """The run has ended and its output is read (or, output_cut, given up on)."""
        out: list[dict] = self._stderr_end()
        if output_cut:
            out += self.problem("output-left-open",
                                "the launcher has exited, but a process it started still holds its output open: "
                                "the rest of the output is not read; that process may still be running", None)
        if self.result is None:
            how = f"exit code {self.exit_code}" if self.signal is None else f"signal {self.signal}"
            out += self.problem("no-result",
                                f"the launcher ended ({how}) without writing its result: the participants' states "
                                "shown may be stale; see the launcher's last lines",
                                {"exit_code": self.exit_code})
        self.state = "ended"
        self.launcher_running = False
        self.launcher_process_alive = bool(launcher_alive)
        if self.ended_at is None:
            self.ended_at = now_iso()
        self.can_trace.end()
        return out + [self.message(allowed=self.allowed(facts, execution_status), timelines=timelines)]

    @staticmethod
    def _clean_utf8(text: str) -> str:
        return clean_utf8(text)

    def _cut(self, text: str, n: int | None = None) -> str:
        return cut_text(text, n or self.limits.detail_chars)

    # ------------------------------------------------------------ output

    def run_facts(self, execution_status: dict | None = None) -> RunFacts:
        """Projects this session's run state together with optional runtime execution status."""
        return project_run_facts(
            self.state == "running",
            self.launcher_running,
            self.stop,
            launcher_mode=self.launcher_mode,
            execution_status=execution_status,
            run_state=self.launcher_state,
        )

    def summary(self, variables: bool = True, *, allowed: dict | None = None) -> dict:
        out = {
            "id": self.id, "run_t0_ms": self.run_t0_ms, "file": self.file,
            "speed": self.speed, "started_at": self.started_at, "ended_at": self.ended_at,
            "state": self.state,
            "launcher": {"pid": self.launcher_pid, "running": self.launcher_running, "exit_code": self.exit_code,
                         "signal": self.signal, "silent_s": self.silent_s,
                         "mode": self.launcher_mode, "process_alive": self.launcher_process_alive},
            "stop": self.stop, "phase": self.phase, "last_seq": self.last_seq, "last_t_ms": self.last_t_ms,
            "time": self.time, "check": self.check, "registry": self.registry,
            "participants": list(self.participants.values()), "participants_omitted": self.participants_omitted,
            "findings": list(self.findings), "findings_omitted": self.findings_omitted,
            "last_command": self.last_command, "launcher_state": self.launcher_state,
            "allowed": allowed if allowed is not None else self.allowed(), "result": self.result,
            "log": self._log_store.summary(),
            "problems": list(self.problems), "problems_omitted": self.problems_omitted,
            "scenario": self.scenario_summary(),
            "timeline_url": self.timeline_url,
            "intent": _copy_intent(self.intent),
            "can": self.can_trace.summary(),
            **self.check_timing,
        }
        if variables:
            out["variables"] = self.variables() if self.variables is not None else dict(NO_VARIABLES)
        return out

    def allowed(self, facts: Facts | None = None, execution_status: dict | None = None) -> dict:
        """What this server accepts now: start, stop, force (see allowed.py)."""
        return allowed_of(facts if facts is not None else Facts(), self.run_facts(execution_status))

    def message(
        self,
        *,
        allowed: dict | None = None,
        timelines: list[dict[str, Any]] | None = None,
    ) -> dict:
        """The summary for the screens that are connected. Without `variables`: they are large, change seldom,
        and have a message of their own when they do (`variables`); hello and the HTTP answers have them."""
        msg = {"type": "session", "stream_seq": self.next_stream_seq(),
               "session": self.summary(variables=False, allowed=allowed)}
        if timelines is not None:
            msg["timelines"] = timelines
        return msg

    def replay(self, after_stream_seq: int | None) -> tuple[dict | None, list[dict]]:
        """(the dropped message, or None when nothing is missing; the log events to send), for a screen that
        has everything up to after_stream_seq (None: nothing)."""
        return self._log_store.replay(self.id, after_stream_seq)
