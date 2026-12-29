"""Active run lifecycle, `allowed()` projection, AsyncExitStack start pipeline, and shutdown coordination.

Owns:
- `current`, `_runs`, `_starting`, `_starts_in_flight`/`_started`, `_prepares_in_flight`/`_prepared`
- `_next_session_id`, `_stream_seq`, `_closing`, `_hurry`
- `Timelines`, `LauncherRuntime` (`ServeRuntime`), and the server's one `Source` factory (made at startup)
- `facts()`, `run_facts()`, `allowed()` (sole owner — no circular callbacks from `Session`)
- `Run.silence_task` and `_RunSink` event/finish/cleanup delivery

Does not import `aiohttp`, `WsGateway`, or `server`.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import logging
import math
import threading
import time
import weakref
from collections.abc import AsyncIterator, Callable, Mapping
from pathlib import Path
from typing import Any

from vehicle_sil_control.can_export import CanExportError, CanExportFormatError
from vehicle_sil_control.can_log import CanLogError
from vehicle_sil_control.timeline import Timeline, TimelineError

from . import control, process
from ._local_peer import LocalPeers, LocalPeerSelection, start_local_peer
from .contracts.requests import PeerDefinitionsRequest
from .allowed import Facts, RunFacts, allowed as allowed_of, allowed_start
from .can_export import (
    CanExportStore,
    CanExportTooLargeError,
    StagedCanExport,
    export_saved_can_log,
    sanitize_export_filename,
)
from .can_trace import (
    CAN_LIMITS,
    CAN_LIVE_FEATURE,
    CanLimits,
    CanTraceStore,
    parse_can_j1939_messages_params,
    parse_can_j1939_seq_param,
    parse_can_latest_params,
    parse_can_query_params,
)
from .config_service import CHECK_TIMEOUT_S, ConfigService, make_request_file
from .contracts import (
    CanExportCreateRequest,
    INITIAL_INPUTS_MAX_ENTRIES,
    INT64_MAX,
    INT64_MIN,
    PEER_CONTROL_TIMEOUT_MS_DEFAULT,
    PeerStartRequest,
    PeerStopRequest,
    PrepareRequest,
    RunRequest,
    StepAndReadRequest,
    StopSessionRequest,
    TIME_WAIT_TIMEOUT_MS_DEFAULT,
)
from .direct_xl import DirectXlOwner
from .hub import Hub, encode
from .launcher import NO_CONNECTION, Launcher, hide_request, hide_request_in_event
from .refusal import Refused
from .run_sink import MAX_LINE, Run, _RunSink
from .run_state import (
    SPEED_DEFAULT,
    _ResolvedRun,
    build_app_payload,
    build_recording_for_run,
    build_recording_payload,
    build_retained_timeline_summary,
    build_session_intent,
    can_request_stop,
    check_failed_message,
    expected_peers as _expected_peers,
    extract_preflight_timing,
    first_finding_summary as _first_finding_summary,
    is_failed_run as _is_failed_run,
    launcher_refusal,
    needs_run_metadata,
    no_timeline_refusal,
    should_record_timeline,
    validate_control_started,
    validate_run_start_condition,
    validate_stop_target,
    validate_time_command,
    validate_time_command_with_options,
    validate_write_target,
    variables_ending as _variables_ending,
)
from .runtime import HotDecision, LauncherRuntime, RunHandle, RunSpec, ServeRuntime
from .session import SILENT_AFTER_S, Limits, Session, _Staging
from .source import PeerControlError, SourceError
from .step_coordinator import StepCoordinator
from .time_command_waiters import ADVANCING_TIME_COMMANDS, TimeCommandWaiters, build_time_command_decision
from .variables_state import READY, SnapshotProjectionError, _time_is_holding
from .timelines import KEPT as TIMELINES_KEPT, Timelines, api_path, remove_timeline_with_sidecar, written_whole
from .variables import Limits as VariableLimits, NS_PER_MS, Rejected, Variables
from .xl_channels import DirectXlSelection, ListedTarget
from .xl_launch import (
    XlBridgePlan,
    _xl_selector,
    bridge_children_reaped,
    reserve_xl_bridges,
    xl_expectations,
)

__all__ = [
    "END_BUDGET_S",
    "ESCALATE_WAIT_S",
    "Limits",
    "MAX_LINE",
    "RUNNER_SHUTDOWN_S",
    "Run",
    "RunManager",
    "SILENT_AFTER_S",
    "SOCKETS_CLOSE_S",
    "START_WAIT_S",
    "STDIN_DRAIN_S",
    "VARIABLES_CLOSE_S",
    "VariableLimits",
    "_ResolvedRun",
    "_RunSink",
    "_expected_peers",
    "_first_finding_summary",
    "_is_failed_run",
    "_variables_ending",
]

STDIN_DRAIN_S = 2  # writing a stop command to a launcher that does not read its input
ESCALATE_WAIT_S = 5  # at the server's end, after asking the group to stop, before killing it
START_WAIT_S = 5  # at the server's end, for a launcher being started to be registered
VARIABLES_CLOSE_S = 3  # at a run's end, for the connection to its control server to close
SOCKETS_CLOSE_S = 3  # at the server's end, for the WebSocket connections to close
# The longest the server's end takes after --stop-timeout (see cli.py): the waits above, the output read
# after the launcher's exit, and aiohttp's own end (twice its shutdown_timeout).
RUNNER_SHUTDOWN_S = 1.0
END_BUDGET_S = (START_WAIT_S + ESCALATE_WAIT_S + process.KILL_WAIT_S + process.OUTPUT_GRACE_S + 1
                + VARIABLES_CLOSE_S + SOCKETS_CLOSE_S + 2 * RUNNER_SHUTDOWN_S)

log = logging.getLogger("vehicle_sil_gui")


def _noop() -> None:
    return None


class RunManager:
    """Single owner of active run lifecycle, `allowed()` projection, timelines, and runtime supervision."""

    def __init__(
        self,
        *,
        instance: str,
        launcher: Launcher,
        configs: ConfigService,
        runtime: LauncherRuntime | None = None,
        initial_file: str | None = None,
        stop_timeout_s: float | None = None,
        participant_start_timeout_ms: int = 30000,
        participant_stop_timeout_ms: int = 10000,
        external_registry_uri: str | None = None,
        check_timeout_s: float = CHECK_TIMEOUT_S,
        silent_after_s: float = SILENT_AFTER_S,
        keep_runs: int = TIMELINES_KEPT,
        limits: Limits | None = None,
        variable_limits: VariableLimits | None = None,
        can_limits: CanLimits | None = None,
        source_factory: control.SourceFactory | None = None,
        save: bool = True,
        command_changes_allowed: bool = False,
        auth: bool = True,
        hub: Hub | None = None,
        on_variables_changed: Callable[[], None] = _noop,
        on_variables_ending: Callable[[Variables], None] | None = None,
        on_can_activity: Callable[[], None] = _noop,
        xl_owner: DirectXlOwner | None = None,
    ):
        self.instance = instance
        self.launcher = launcher
        self._configs = configs
        self._local_peers: weakref.WeakKeyDictionary[Run, LocalPeers] = weakref.WeakKeyDictionary()
        self._initial_file = initial_file
        self._stop_timeout_s = stop_timeout_s
        self._check_timeout_s = check_timeout_s
        self._silent_after_s = silent_after_s
        self._limits = limits or Limits()
        self._variable_limits = variable_limits or VariableLimits()
        self._can_limits = can_limits or CAN_LIMITS
        # Every run's source of variables: made once, closing over the gRPC library that the server checked when
        # it started (control.load() raises preflight.StartupError when it cannot be used).
        self._source_factory: control.SourceFactory = (
            source_factory if source_factory is not None else control.source_factory(control.load())
        )
        self._save = save
        self._command_changes_allowed = command_changes_allowed
        self._auth = auth
        self.timelines = Timelines(kept=keep_runs)
        self.can_exports = CanExportStore()
        self._normal_writes_in_flight: dict[str, int] = {}
        self.step_coord = StepCoordinator(self)
        self.time_waiters = TimeCommandWaiters(self.step_coord)
        self.step_coord.bind_in_flight_check(self.time_waiters.is_in_flight)
        self.current: Run | None = None  # the last run started (the one the screens see)
        self._runs: set[Run] = set()  # every launcher not yet followed to its end
        self._starting = False
        self._starts_in_flight = 0  # post_run() calls not yet past registration and buffered-event drain
        self._started = asyncio.Event()  # set when no post_run() is in flight
        self._started.set()
        self._prepares_in_flight = 0
        self._prepared = asyncio.Event()  # set when no post_prepare() is in flight
        self._prepared.set()
        self._next_session_id = 1
        self._can_source_order = 0
        self._can_monitor_active: Callable[[], bool] = lambda: False
        self._codec_sync_needed: Callable[[str], bool] = lambda _rel: False
        self._stream_seq = 0
        self._hurry = asyncio.Event()
        self._closing = False
        self._hub: Hub = hub if hub is not None else Hub(lambda *_: [], next_stream_seq=self.next_stream_seq)
        self._on_variables_changed = on_variables_changed
        self._on_variables_ending = on_variables_ending
        self._on_can_activity = on_can_activity
        self.xl_owner: DirectXlOwner = (
            xl_owner
            if xl_owner is not None
            else DirectXlOwner(
                instance=instance,
                cwd=configs.root.root,
                participant_start_timeout_ms=participant_start_timeout_ms,
                participant_stop_timeout_ms=participant_stop_timeout_ms,
            )
        )
        self.runtime: LauncherRuntime = runtime or ServeRuntime(
            self.launcher, cwd=configs.root.root,
            participant_start_timeout_ms=participant_start_timeout_ms,
            participant_stop_timeout_ms=participant_stop_timeout_ms,
            external_registry_uri=external_registry_uri,
            check_timeout_s=check_timeout_s,
            max_line=MAX_LINE, escalate_wait_s=ESCALATE_WAIT_S,
            finish_timeout_s=process.OUTPUT_GRACE_S + 1 + VARIABLES_CLOSE_S,
            on_status=self._on_runtime_status,
            track=configs.checks,
        )
        self.runtime.sync_launcher()

    def bind_hub(
        self,
        hub: Hub,
        on_variables_changed: Callable[[], None],
        on_can_activity: Callable[[], None] = _noop,
        *,
        on_variables_ending: Callable[[Variables], None] | None = None,
    ) -> None:
        """Connects the WebSocket gateway's Hub and watch wakeup callbacks."""
        self._hub = hub
        self._on_variables_changed = on_variables_changed
        self._on_variables_ending = on_variables_ending
        self._on_can_activity = on_can_activity

    def bind_can_monitor_active(self, predicate: Callable[[], bool]) -> None:
        """Connects the mutual-exclusion check for an active standalone CAN monitor."""
        self._can_monitor_active = predicate

    def bind_codec_sync_needed(self, predicate: Callable[[str], bool]) -> None:
        """Connects CanCodecService predicate so hot-prepared runs without prior check still sync codecs."""
        self._codec_sync_needed = predicate

    def next_can_source_order(self) -> int:
        self._can_source_order += 1
        return self._can_source_order

    def is_run_active(self) -> bool:
        return self._starting or self._prepares_in_flight > 0 or self.run_facts().running

    def push_allowed(self) -> None:
        self._push_allowed()

    def _wake_can(self) -> None:
        self._on_can_activity()

    @property
    def session(self) -> Session | None:
        return self.current.session if self.current else None

    @property
    def closing(self) -> bool:
        return self._closing

    @property
    def stream_seq(self) -> int:
        return self._stream_seq

    def next_stream_seq(self) -> int:
        self._stream_seq += 1
        return self._stream_seq

    def not_closing(self) -> None:
        if self._closing:
            raise Refused(503, "shutting-down", "the GUI server is stopping: start it again to go on")

    # ------------------------------------------------------------ facts & allowed (single owner)

    def facts(self) -> Facts:
        """What `allowed` needs of the server itself (the launcher is as the last probe found it)."""
        usable = self.launcher.usable
        return Facts(closing=self._closing, starting=self._starting, launcher_usable=usable,
                     launcher_message="" if usable else "; ".join(p["message"] for p in self.launcher.problems),
                     save=self._save, command_changes_allowed=self._command_changes_allowed, auth=self._auth,
                     can_monitor_active=self._can_monitor_active())

    def run_facts(self, session: Session | None = None) -> RunFacts:
        s = session if session is not None else self.session
        if s is None:
            return RunFacts()
        return s.run_facts(self.runtime.execution_status())

    def allowed(self, session: Session | None = None) -> dict:
        """The `allowed` of the given/current run; with no run, what the server accepts (start)."""
        return allowed_of(self.facts(), self.run_facts(session))

    def session_summary(self, session: Session | None = None, *, variables: bool = True) -> dict | None:
        s = session if session is not None else self.session
        return s.summary(variables=variables, allowed=self.allowed(s)) if s is not None else None

    def session_message(self, session: Session) -> dict:
        return session.message(allowed=self.allowed(session))

    def _on_runtime_status(self, status: dict) -> None:
        self._hub.broadcast([{"type": "runtime", "runtime": status}])
        if not self._starting:
            self._push_allowed()

    def _push_allowed(self) -> None:
        """Tells the screens an `allowed` that changed with no `session` message to carry it."""
        answer = self.allowed()
        if answer != self._hub.last_allowed:
            self._hub.broadcast([{"type": "allowed", "run_id": self.session.id if self.session else None,
                                  "allowed": answer}])

    async def ensure_usable(self) -> None:
        await self.launcher.probe()
        self.runtime.sync_launcher()
        self._push_allowed()
        if not self.launcher.usable:
            raise Refused(503, "launcher-unusable",
                          "; ".join(p["message"] for p in self.launcher.problems) or "the launcher is not usable")

    # ------------------------------------------------------------ read endpoints

    async def get_app(self) -> dict:
        await self.launcher.probe()
        self.runtime.sync_launcher()
        self._push_allowed()  # the probe may have made the launcher usable or not
        return build_app_payload(
            instance=self.instance,
            root=self._configs.root.root,
            initial_file=self._initial_file,
            launcher_info=self.launcher.info(),
            limits=self._limits,
            check_timeout_s=self._check_timeout_s,
            variable_limits=self._variable_limits,
            can_limits=self._can_limits,
        )

    def get_session_payload(self) -> str:
        # Strict JSON encoding matching WebSocket (never bare NaN or Infinity).
        return encode({"instance": self.instance, "session": self.session_summary(),
                       "allowed": self.allowed(), "runtime": self.runtime.status(),
                       "timelines": self.timelines.summaries()})

    @staticmethod
    def _parse_snapshot_query(raw_query: Any) -> tuple[str | None, list[str] | None]:
        if raw_query is None:
            return None, None
        items = list(raw_query.items()) if hasattr(raw_query, "items") else list(raw_query)
        instances: list[str] = []
        peers: list[str] = []
        for key, value in items:
            if key == "instance":
                if not isinstance(value, str) or not value:
                    raise Refused(400, "invalid-field", "instance must be a non-empty string")
                instances.append(value)
            elif key == "peer":
                if not isinstance(value, str) or not value:
                    raise Refused(400, "invalid-field", "peer must be a non-empty string")
                peers.append(value)
            else:
                raise Refused(
                    400,
                    "invalid-field",
                    f"api/runs/{{run_id}}/snapshot takes no {key!r}: the query parameters it takes are instance, peer",
                )
        if len(instances) > 1:
            raise Refused(400, "invalid-field", "instance may be given at most once")
        return (instances[0] if instances else None), (list(dict.fromkeys(peers)) if peers else None)

    @staticmethod
    def _require_variables_ready(run: Run, run_id: str) -> None:
        if run.variables.state in ("connecting", "failed"):
            raise Refused(
                409,
                "variables-not-ready",
                f"variables for run {run_id!r} are not ready (state: {run.variables.state})",
                {"state": run.variables.state},
            )

    @staticmethod
    def _is_locally_ended(run: Run) -> bool:
        ls = run.session.launcher_state if isinstance(run.session.launcher_state, dict) else None
        wt = run.variables.time
        return (
            run.session.state == "ended"
            or run.variables.state == "ended"
            or run.variables.final_snapshot is not None
            or run.variables.closed
            or run.variables._closing
            or run.session.phase == "ended"
            or run.session.result is not None
            or not run.session.launcher_running
            or (wt is not None and wt.ended)
            or (ls is not None and ls.get("phase") == "ended")
        )

    @staticmethod
    def _resolve_local_pause_point(run: Run) -> tuple[int | None, int | None, bool] | None:
        if RunManager._is_locally_ended(run):
            return None
        ls = run.session.launcher_state if isinstance(run.session.launcher_state, dict) else None
        wt = run.variables.time
        ls_epoch = (
            ls["time_epoch"]
            if ls is not None and type(ls.get("time_epoch")) is int and ls["time_epoch"] >= 0
            else None
        )
        ls_paused = (
            ls is not None
            and ls.get("paused") is True
            and not (ls.get("phase") == "starting" and not bool(ls.get("holding")))
        )
        ls_ns = StepCoordinator._event_paused_ns(ls) if ls is not None else None
        wt_paused = wt is not None and wt.paused and not wt.ended

        if ls is not None and ls_epoch is None and ls.get("paused") is False:
            return None
        if wt is not None and (ls_epoch is None or wt.time_epoch > ls_epoch):
            if not wt_paused:
                return None
            if (
                ls is not None
                and ls_epoch is None
                and ls_paused
                and ls_ns is not None
                and (ls_ns, not bool(ls.get("holding"))) > (wt.now_ns, not _time_is_holding(wt))
            ):
                return ls_ns, None, bool(ls.get("holding"))
            return wt.now_ns, wt.time_epoch, _time_is_holding(wt)
        if ls_epoch is not None and (wt is None or ls_epoch > wt.time_epoch):
            if ls_paused and ls_ns is not None:
                return ls_ns, ls_epoch, bool(ls.get("holding"))
            return None
        if wt_paused:
            assert wt is not None
            return wt.now_ns, wt.time_epoch, _time_is_holding(wt)
        if ls_paused and ls_ns is not None:
            return ls_ns, ls_epoch, bool(ls.get("holding"))
        return None

    def _project_run_snapshot(
        self,
        run: Run,
        *,
        run_state: str,
        peer_names: list[str] | None,
        snapshot: Any = None,
        local_pause: tuple[int | None, int | None, bool] | None = None,
    ) -> dict[str, Any]:
        try:
            return run.variables.snapshot_payload(
                instance=self.instance,
                run_state=run_state,
                peer_names=peer_names,
                ended_sim_ms=run.session.ended_sim_ms,
                snapshot=snapshot,
                local_pause=local_pause,
            )
        except SnapshotProjectionError as exc:
            raise Refused(exc.http_status, exc.code, str(exc)) from None

    async def get_run_snapshot(self, run_id: str, raw_query: Any = None) -> dict[str, Any]:
        """Returns the authoritative variable snapshot for a paused active run or frozen ended run."""
        self.not_closing()
        req_instance, req_peers = self._parse_snapshot_query(raw_query)
        if req_instance is not None and req_instance != self.instance:
            raise Refused(
                409,
                "session-changed",
                f"instance {req_instance!r} does not match this server instance ({self.instance!r})",
            )
        run = self._find_run_by_id(run_id) if run_id else None
        if run is None:
            raise Refused(404, "not-found", f"no run named {run_id!r} is available")
        self._require_variables_ready(run, run_id)
        if run.session.state == "ended" or run.variables.state == "ended":
            return self._project_run_snapshot(run, run_state="ended", peer_names=req_peers)
        known_peers: list[str] | None = (
            None if req_peers is None else [name for name in req_peers if name in run.variables.peers]
        )
        if known_peers is not None and not known_peers:
            if self._is_locally_ended(run):
                if run.variables.final_snapshot is not None:
                    return self._project_run_snapshot(run, run_state="ended", peer_names=req_peers)
                raise Refused(
                    409,
                    "snapshot-inconsistent",
                    f"run {run_id!r} ended before its final snapshot was frozen: retry to read the final snapshot",
                )
            local_pause = self._resolve_local_pause_point(run)
            if local_pause is None:
                raise Refused(
                    409,
                    "not-paused",
                    f"run {run_id!r} is running: pause it before reading a snapshot",
                )
            return self._project_run_snapshot(
                run,
                run_state="paused",
                peer_names=req_peers,
                local_pause=local_pause,
            )
        try:
            snapshot = await run.variables.read_snapshot_for_api(known_peers, settle=True)
        except SourceError as exc:
            self.not_closing()
            if run.session.state == "ended" or run.variables.state == "ended":
                self._require_variables_ready(run, run_id)
                return self._project_run_snapshot(run, run_state="ended", peer_names=req_peers)
            self._require_variables_ready(run, run_id)
            detail_msg = run.variables._clean(str(exc))
            if exc.kind == "timeout":
                raise Refused(
                    504,
                    "snapshot-timeout",
                    f"the control server did not answer the snapshot read in time: {detail_msg}",
                ) from None
            raise Refused(
                502,
                "snapshot-failed",
                f"the control server could not read the snapshot: {detail_msg}",
            ) from None
        assert snapshot is not None
        self.not_closing()
        self._require_variables_ready(run, run_id)
        latest = snapshot.latest_time or snapshot.time
        all_ended = snapshot.all_ended if snapshot.latest_time is not None else snapshot.time.ended
        if run.session.state == "ended" or run.variables.state == "ended":
            return self._project_run_snapshot(run, run_state="ended", peer_names=req_peers)
        if all_ended:
            return self._project_run_snapshot(run, run_state="ended", peer_names=req_peers, snapshot=snapshot)
        if latest.ended:
            raise Refused(
                409,
                "snapshot-inconsistent",
                f"run {run_id!r} ended while reading the snapshot: retry to read the final snapshot",
            )
        if not latest.paused:
            raise Refused(
                409,
                "not-paused",
                f"run {run_id!r} is running: pause it before reading a snapshot",
            )
        if not snapshot.consistent:
            raise Refused(
                409,
                "snapshot-inconsistent",
                f"run {run_id!r} changed time or epoch while reading the snapshot: retry at a stable pause point",
            )
        return self._project_run_snapshot(run, run_state="paused", peer_names=req_peers, snapshot=snapshot)

    def get_recording(self, *, directory: str | None = None) -> dict:
        run = self.current
        if run is None:
            return {"recording": None}
        return build_recording_payload(
            run_id=run.session.id,
            file=run.session.file,
            state=run.session.state,
            peers=run.variables.peers,
            recording=run.recording,
            ended_sim_ms=run.session.ended_sim_ms,
            directory=directory,
            kept_inputs=run.variables.kept_inputs_snapshot(),
        )

    async def get_timeline_file(self, run_id: str) -> tuple[Path, str]:
        path = await asyncio.to_thread(self.timelines.file_of, run_id) if run_id else None
        if path is None:
            raise no_timeline_refusal(run_id, self.timelines.kept)
        return path

    def _find_run_by_id(self, run_id: str) -> Run | None:
        if (
            self.current is not None
            and self.current.session.id == run_id
            and not self.current.session.staged
            and not self.current.session.discarded
        ):
            return self.current
        for run in self._runs:
            if run.session.id == run_id and not run.session.staged and not run.session.discarded:
                return run
        return None

    def _can_session_for(self, run_id: str) -> Session | None:
        run = self._find_run_by_id(run_id)
        return run.session if run is not None else None

    async def _try_live_can_rpc(
        self,
        run: Run | None,
        run_id: str,
        method_name: str,
        kwargs: dict[str, Any],
    ) -> dict[str, Any] | None:
        if (
            run is None
            or run.session.id != run_id
            or run.session.staged
            or run.session.discarded
            or run.session.state != "running"
        ):
            return None
        source = run.variables.source
        if source is None:
            return None
        fn = getattr(source, method_name, None)
        if not callable(fn):
            return None
        try:
            result = await fn(**kwargs, timeout_s=5.0)
        except Exception:
            return None
        return result if isinstance(result, dict) else None

    @staticmethod
    def _query_inline_timeline(path: Path, op: str, params: dict[str, Any]) -> dict[str, Any]:
        with Timeline.load(path) as tl:
            if op == "summary":
                return tl.can_summary()
            if op == "buckets":
                return tl.can_buckets(**params)
            if op == "latest":
                return tl.can_latest(**params)
            res = tl.can_frames(**params)
            res.pop("total", None)
            res.pop("limit", None)
            res.pop("truncated", None)
            return res

    @staticmethod
    def _is_missing_timeline_error(exc: BaseException) -> bool:
        return isinstance(exc, FileNotFoundError) or isinstance(exc.__cause__, FileNotFoundError)

    async def _query_can_run(
        self,
        run_id: str,
        *,
        op: str,
        rpc_method: str | None,
        params: dict[str, Any],
        from_trace: Callable[[CanTraceStore, bool], dict[str, Any]],
    ) -> dict[str, Any]:
        # Pin the Run and Session belonging to run_id before any await so a newer run replacing
        # self.current while RPC/disk I/O is suspended can never leak its session.can_trace here.
        run = self._find_run_by_id(run_id)
        session = run.session if run is not None else None
        if rpc_method is not None:
            live = await self._try_live_can_rpc(run, run_id, rpc_method, params)
            if live is not None:
                return live
        try:
            disk = await asyncio.to_thread(self.timelines.query_can_log, run_id, op, **params)
        except CanLogError as exc:
            raise Refused(500, "internal", f"CAN log for run {run_id!r} could not be read: {exc}") from None
        if disk is not None:
            return disk
        if session is not None and session.state == "running":
            try:
                return from_trace(session.can_trace, True)
            except ValueError as exc:
                raise Refused(400, "invalid-field", str(exc)) from None
        tl_entry = await asyncio.to_thread(self.timelines.file_of, run_id)
        if tl_entry is not None:
            try:
                inline = await asyncio.to_thread(self._query_inline_timeline, tl_entry[0], op, params)
            except (FileNotFoundError, TimelineError) as exc:
                if not self._is_missing_timeline_error(exc):
                    raise Refused(500, "internal", f"timeline for run {run_id!r} could not be read: {exc}") from None
            else:
                if inline["retention"]["total_frames"] > 0 or session is None:
                    return inline
        if session is not None:
            try:
                return from_trace(session.can_trace, False)
            except ValueError as exc:
                raise Refused(400, "invalid-field", str(exc)) from None
        raise Refused(404, "not-found", f"no CAN trace is available for run {run_id!r}", {"run_id": run_id})

    async def get_can_summary(self, run_id: str) -> dict[str, Any]:
        """Returns normalized CAN retention & network summary for ``run_id`` (live RPC -> .canlog -> fallback)."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        return await self._query_can_run(
            run_id,
            op="summary",
            rpc_method="can_summary",
            params={},
            from_trace=lambda trace, provisional: trace.can_summary(provisional_ring_log=provisional),
        )

    async def query_can_frames(self, run_id: str, raw_query: Any) -> dict[str, Any]:
        """Queries filtered, cursor-paged CAN frames for ``run_id`` (live RPC -> .canlog -> fallback)."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        try:
            params = parse_can_query_params(raw_query, for_buckets=False)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        return await self._query_can_run(
            run_id,
            op="query",
            rpc_method="query_can_frames",
            params=params,
            from_trace=lambda trace, provisional: trace.query(**params, provisional_ring_log=provisional),
        )

    async def get_can_buckets(self, run_id: str, raw_query: Any) -> dict[str, Any]:
        """Computes CAN frame time-bucket density for ``run_id`` (live RPC -> .canlog -> fallback)."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        try:
            params = parse_can_query_params(raw_query, for_buckets=True)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        return await self._query_can_run(
            run_id,
            op="buckets",
            rpc_method="can_buckets",
            params=params,
            from_trace=lambda trace, provisional: trace.buckets(**params, provisional_ring_log=provisional),
        )

    async def get_can_latest(self, run_id: str, raw_query: Any = None) -> dict[str, Any]:
        """Computes per-`(network, extended, id)` latest CAN frame summary for ``run_id`` (live RPC -> .canlog -> fallback)."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        try:
            params = parse_can_latest_params(raw_query or {})
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        return await self._query_can_run(
            run_id,
            op="latest",
            rpc_method="can_latest",
            params=params,
            from_trace=lambda trace, provisional: trace.latest(**params, provisional_ring_log=provisional),
        )

    async def _try_live_can_j1939_rpc(
        self,
        run: Run | None,
        run_id: str,
        method_name: str,
        kwargs: dict[str, Any],
    ) -> tuple[dict[str, Any] | None, str | None]:
        """Call live Control Server J1939 RPC, separating UNIMPLEMENTED from transient/teardown failures."""
        if (
            run is None
            or run.session.id != run_id
            or run.session.staged
            or run.session.discarded
            or run.session.state != "running"
        ):
            return None, None
        if run.variables.closed:
            return None, "closing"
        closing = _variables_ending(run.session)
        source = run.variables.source
        if source is None:
            return (None, "closing") if closing else (None, None)
        fn = getattr(source, method_name, None)
        if not callable(fn):
            return None, None
        try:
            result = await fn(**kwargs, timeout_s=5.0)
        except SourceError as exc:
            if run.variables.closed or _variables_ending(run.session) or run.session.state != "running":
                return None, "closing"
            if exc.kind in ("timeout", "unavailable"):
                return None, "grpc-unavailable"
            return None, "grpc-unavailable"
        except Exception:
            if run.variables.closed or _variables_ending(run.session) or run.session.state != "running":
                return None, "closing"
            return None, "grpc-unavailable"
        return (result, None) if isinstance(result, dict) else (None, None)

    async def _query_can_j1939_run(
        self,
        run_id: str,
        *,
        op: str,
        rpc_method: str,
        params: dict[str, Any],
    ) -> dict[str, Any]:
        """Routes J1939 1-message=1-row queries strictly to C++ live gRPC or cached `.canlog` (zero Python TP fallback).

        Pins ``run`` and ``session`` before any ``await`` so concurrent run switches never cross-contaminate.
        Distinguishes permanent backend non-support (`400 unsupported`) from transient gRPC / teardown windows
        (`503 unavailable`) so clients never latch degraded mode during timeouts or run-end handoff to `.canlog`.
        """
        run = self._find_run_by_id(run_id)
        session = run.session if run is not None else None
        live, transient_reason = await self._try_live_can_j1939_rpc(run, run_id, rpc_method, params)
        if live is not None:
            return live
        try:
            disk = await asyncio.to_thread(self.timelines.query_can_log, run_id, op, **params)
        except CanLogError as exc:
            raise Refused(500, "internal", f"CAN log for run {run_id!r} could not be read: {exc}") from None
        if disk is not None:
            return disk
        if session is not None and session.state != "running" and session.timeline_url is not None:
            try:
                disk = await asyncio.to_thread(self.timelines.query_can_log, run_id, op, **params)
            except CanLogError as exc:
                raise Refused(500, "internal", f"CAN log for run {run_id!r} could not be read: {exc}") from None
            if disk is not None:
                return disk
        if session is not None:
            if session.state == "running":
                closing = run is not None and (run.variables.closed or _variables_ending(session))
                if transient_reason is not None or closing:
                    reason = "closing" if closing else (transient_reason or "grpc-unavailable")
                    raise Refused(
                        503,
                        "unavailable",
                        f"J1939 message reconstruction is temporarily unavailable for run {run_id!r}",
                        {"run_id": run_id, "reason": reason},
                    )
                reason = (
                    "grpc-connecting"
                    if (
                        session.can_trace.ring_log_backed
                        and run is not None
                        and run.variables.source is None
                        and run.variables.state == "connecting"
                    )
                    else "unsupported-backend"
                )
                raise Refused(
                    400,
                    "unsupported",
                    f"J1939 message reconstruction is unavailable for live run {run_id!r}: "
                    "requires a launcher Control Server supporting QueryCanJ1939Messages",
                    {"run_id": run_id, "reason": reason},
                )
            raise Refused(
                400,
                "unsupported",
                f"J1939 message reconstruction is unavailable for run {run_id!r}: no .canlog sidecar is available",
                {"run_id": run_id, "reason": "no-can-log"},
            )
        tl_entry = await asyncio.to_thread(self.timelines.file_of, run_id)
        if tl_entry is not None:
            raise Refused(
                400,
                "unsupported",
                f"J1939 message reconstruction is unavailable for run {run_id!r}: "
                "inline timeline recordings have no .canlog sidecar",
                {"run_id": run_id, "reason": "inline-timeline"},
            )
        raise Refused(404, "not-found", f"no CAN trace is available for run {run_id!r}", {"run_id": run_id})

    async def query_can_j1939_messages(self, run_id: str, raw_query: Any) -> dict[str, Any]:
        """Queries reconstructed 1-message=1-row J1939 messages for ``run_id`` (live gRPC -> .canlog; no Python TP)."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        try:
            params = parse_can_j1939_messages_params(raw_query)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        return await self._query_can_j1939_run(
            run_id,
            op="j1939_messages",
            rpc_method="query_can_j1939_messages",
            params=params,
        )

    async def get_can_j1939_message_detail(self, run_id: str, raw_seq: str) -> dict[str, Any]:
        """Returns reconstructed J1939 message + chronological constituent frames for ``(run_id, seq)``."""
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        try:
            first_seq = parse_can_j1939_seq_param(raw_seq)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        result = await self._query_can_j1939_run(
            run_id,
            op="j1939_message_detail",
            rpc_method="get_can_j1939_message_detail",
            params={"first_seq": first_seq},
        )
        if not result.get("found") and not result.get("evicted"):
            raise Refused(
                404,
                "not-found",
                f"no reconstructed J1939 message found at seq {first_seq} for run {run_id!r}",
                {"run_id": run_id, "seq": first_seq},
            )
        return result

    async def create_can_export(self, run_id: str, req: CanExportCreateRequest) -> dict[str, Any]:
        """Export a completed run's verified ``.canlog`` sidecar to a staged Vector ASC artifact."""
        self.not_closing()
        if not run_id:
            raise Refused(400, "invalid-field", "run_id must be a non-empty string")
        run = self._find_run_by_id(run_id)
        session = run.session if run is not None else None
        if session is not None and session.state == "running":
            raise Refused(
                409,
                "run-active",
                f"run {run_id!r} is still running: stop or finish the run before exporting its saved .canlog",
                {"run_id": run_id},
            )

        cancelled = threading.Event()
        registered_id: list[str] = []

        class _ExportCancelled(Exception):
            pass

        def _run_export() -> tuple[StagedCanExport, dict[str, Any], dict[str, Any]]:
            if cancelled.is_set():
                raise _ExportCancelled()
            try:
                opened = self.timelines.open_verified_can_log(run_id)
            except CanLogError:
                log.warning("CAN log for run %r could not be read for export", run_id, exc_info=True)
                raise Refused(
                    500,
                    "internal",
                    f"CAN log for run {run_id!r} could not be read",
                    {"run_id": run_id},
                ) from None
            if opened is None:
                tl_entry = self.timelines.file_of(run_id)
                if tl_entry is not None:
                    raise Refused(
                        400,
                        "unsupported",
                        f"ASC export is unavailable for run {run_id!r}: "
                        "inline timeline recordings have no .canlog sidecar",
                        {"run_id": run_id, "reason": "inline-timeline"},
                    )
                if session is not None:
                    raise Refused(
                        400,
                        "unsupported",
                        f"ASC export is unavailable for run {run_id!r}: no saved .canlog sidecar is available",
                        {"run_id": run_id, "reason": "no-can-log"},
                    )
                raise Refused(
                    404,
                    "not-found",
                    f"no saved CAN recording is available for run {run_id!r}",
                    {"run_id": run_id},
                )

            reader, stem = opened
            staged_path: Path | None = None
            registered = False
            try:
                try:
                    if cancelled.is_set():
                        raise _ExportCancelled()
                    try:
                        staged_path = self.can_exports.stage_path()
                    except RuntimeError:
                        raise Refused(
                            503, "shutting-down", "the GUI server is stopping: start it again to go on"
                        ) from None
                    try:
                        scope_dict, report_dict, size_bytes = export_saved_can_log(reader, req, staged_path)
                    except CanExportFormatError as exc:
                        raise Refused(
                            422,
                            "export-format-error",
                            str(exc),
                            {"run_id": run_id, "format": req.format},
                        ) from None
                    except (CanExportError, CanLogError, OSError):
                        log.warning("CAN export for run %r failed", run_id, exc_info=True)
                        raise Refused(
                            500,
                            "internal",
                            f"CAN export for run {run_id!r} failed",
                            {"run_id": run_id},
                        ) from None
                finally:
                    reader.close()

                if cancelled.is_set():
                    raise _ExportCancelled()

                filename = sanitize_export_filename(stem, run_id=run_id)
                try:
                    staged = self.can_exports.register(
                        run_id=run_id,
                        filename=filename,
                        staged_path=staged_path,
                        size_bytes=size_bytes,
                    )
                except CanExportTooLargeError as exc:
                    raise Refused(
                        413, "too-large", str(exc), {"run_id": run_id, "size_bytes": size_bytes}
                    ) from None
                except RuntimeError:
                    raise Refused(
                        503, "shutting-down", "the GUI server is stopping: start it again to go on"
                    ) from None
                registered = True
                registered_id.append(staged.export_id)
                if cancelled.is_set():
                    self.can_exports.remove(staged.export_id)
                    raise _ExportCancelled()
                return staged, scope_dict, report_dict
            finally:
                if not registered and staged_path is not None:
                    self.can_exports.discard_path(staged_path)

        try:
            staged, scope_dict, report_dict = await asyncio.to_thread(_run_export)
        except BaseException:
            cancelled.set()
            if registered_id:
                self.can_exports.remove(registered_id[0])
            raise

        return {
            "instance": self.instance,
            "run_id": run_id,
            "export_id": staged.export_id,
            "filename": staged.filename,
            "size_bytes": staged.size_bytes,
            "api_download_path": f"api/runs/{run_id}/can/exports/{staged.export_id}",
            "download_url": f"can-exports/{staged.ticket}/{staged.filename}",
            "scope": scope_dict,
            "report": report_dict,
        }

    async def get_can_export_by_id(self, run_id: str, export_id: str) -> StagedCanExport:
        """Look up a staged export artifact by ``(run_id, export_id)`` or raise ``404 not-found``."""
        staged = await asyncio.to_thread(self.can_exports.get_by_id, run_id, export_id)
        if staged is None:
            raise Refused(
                404,
                "not-found",
                f"no CAN export {export_id!r} is available for run {run_id!r} (it may have expired or been evicted)",
                {"run_id": run_id, "export_id": export_id},
            )
        return staged

    async def get_can_export_by_ticket(self, ticket: str, filename: str) -> StagedCanExport | None:
        """Look up a staged export artifact by capability ``ticket`` and exact ``filename``."""
        return await asyncio.to_thread(self.can_exports.get_by_ticket, ticket, filename)

    # ------------------------------------------------------------ prepare, start, stop, time, write

    async def release_config(self, relative: str) -> None:
        await self.runtime.release_config(relative)

    @contextlib.asynccontextmanager
    async def prepare_guard(self) -> AsyncIterator[None]:
        self._prepares_in_flight += 1
        self._prepared.clear()
        try:
            self.not_closing()
            start = allowed_start(self.facts(), self.run_facts().running)
            if start["reason"] == "can-monitor-active":
                raise Refused(409, "can-monitor-active", start["message"])
            if start["reason"] in ("already-running", "starting"):
                raise Refused(409, "already-running", "a simulation is running: stop it before preparing another")
            yield
        finally:
            self._prepares_in_flight -= 1
            if self._prepares_in_flight == 0:
                self._prepared.set()

    async def prepare(self, req: PrepareRequest, raw_file: object) -> dict:
        config = self._configs.resolve(raw_file)
        await self.ensure_usable()
        self.not_closing()
        if self._can_monitor_active():
            raise Refused(
                409,
                "can-monitor-active",
                "an external CAN monitor is active: disconnect it before starting a simulation",
            )
        disable = tuple(req.disable or ())
        enable = tuple(req.enable or ())
        manual = tuple(req.manual or ())
        await self._configs.ensure_peer_boundary(
            config.relative, variant=req.variant, disable=disable, enable=enable, manual=manual,
        )

        async def cached_hot_decision() -> HotDecision | None:
            return await self._configs.cached_hot_decision(
                config.relative,
                variant=req.variant,
                disable=disable,
                enable=enable,
                manual=manual,
            )

        await self.runtime.prepare(
            config.relative,
            variant=req.variant,
            disable=disable,
            enable=enable,
            manual=manual,
            cached_hot_decision=cached_hot_decision,
        )
        if self._can_monitor_active():
            await self.runtime.release_config(config.relative)
            raise Refused(
                409,
                "can-monitor-active",
                "an external CAN monitor is active: disconnect it before starting a simulation",
            )
        return {"instance": self.instance}

    async def start_run(self, req: RunRequest, body: dict) -> dict:
        self.not_closing()
        validate_run_start_condition(
            req.if_current,
            instance=self.instance,
            current_run_id=self.current.session.id if self.current is not None else None,
        )
        start = allowed_start(self.facts(), self.run_facts().running)
        if start["reason"] in ("already-running", "starting", "can-monitor-active"):
            raise Refused(409, start["reason"], start["message"])
        if req.reset_from_current:
            old = self.current
            if not req.if_current or not old:
                raise Refused(409, "session-changed", "reset requires an existing registration")
            if self._starts_in_flight:
                raise Refused(409, "starting", "a start has not finished")
            if old.variables.requires_step0:
                raise Refused(409, "reset-parameters-unavailable", "cannot reproduce initial parameters")
        # From here until the launcher is registered (or the start fails), no other run may start.
        self._starting = True
        self._starts_in_flight += 1
        self._started.clear()
        self._push_allowed()
        registered = False

        def finish_starting() -> None:
            nonlocal registered
            registered = True
            self._starting = False

        try:
            return await self._start(req, body, finish_starting)
        finally:
            if not registered:
                self._starting = False
                self._push_allowed()
            self._starts_in_flight -= 1
            if self._starts_in_flight == 0:
                self._started.set()

    async def _run_credentials(self) -> tuple[Path, str]:
        """The run's control server credentials file, made before anything else of the start: when it cannot be made
        (the temporary directory is full, not writable), the start is refused (503) before the launcher is asked
        anything, the run is registered or the last run is replaced. A run never starts without its control server."""
        try:
            credentials, token = await process.run_thread_reclaimable(
                control.credentials_file, lambda pair: control.remove(pair[0]),
            )
        except OSError as e:
            raise Refused(503, "control-credentials",
                          f"the file with the run's control server credentials could not be made in the temporary "
                          f"directory ({e.strerror or type(e).__name__}): free space there, or set TMPDIR to a "
                          "directory that this user can write; no run was started",
                          {"reason": "credentials-file", "mutated": False}) from None
        if self._closing:
            control.remove(credentials)
            self.not_closing()
        return credentials, token

    async def _start(self, req: RunRequest, body: dict, finish_starting: Callable[[], None]) -> dict:
        credentials, token = await self._run_credentials()
        try:
            resolved = await self._resolve_run_intent(req, body)
            run, sink = await self._launch_run(resolved, credentials, token)
        except BaseException:
            control.remove(credentials)
            raise
        if req.requires_step0 or req.peer is not None:
            run.variables.requires_step0 = True
        passed_check: dict | None = None
        if run.session.staged:
            passed_check = await self._await_staged_check(run, sink, resolved)
        reply = await self._commit_run(run, sink, finish_starting)
        if passed_check is not None and not self._closing:
            await self._configs.notify_check_completed(resolved.config.relative, passed_check)
            await self._configs.record_staged_check(
                resolved.config.relative,
                resolved.intent.get("variant"),
                resolved.checked_version,
                passed_check,
            )
        elif not run.session.staged and not self._closing and self._codec_sync_needed(resolved.config.relative):
            await self._configs.sync_file_only_codecs(
                resolved.config.relative, variant=resolved.intent.get("variant"),
            )
        return reply

    async def _resolve_run_intent(self, req: RunRequest, body: dict) -> _ResolvedRun:
        config = self._configs.resolve(body.get("file"))
        await self.ensure_usable()
        scenario = await self._configs.resolve_scenario(config, body.get("scenario"))
        need_metadata = needs_run_metadata(list(req.disable or ()), list(req.manual or ()), req.connect or {})
        resolved = await self._configs.resolve_run(
            config,
            req,
            scenario,
            need_metadata=need_metadata,
            force_live_inspect=self.runtime.has_reusable_resident(config.relative),
            inspect_fn=self.runtime.inspect_config,
        )
        resolved.intent.setdefault("speed", SPEED_DEFAULT)
        return _ResolvedRun(
            resolved.config,
            resolved.scenario,
            resolved.intent,
            resolved.disable,
            resolved.manual,
            resolved.hot_decision,
            resolved.known_networks,
            resolved.checked_stamp,
            resolved.checked_sha256,
            resolved.checked_version,
            peer=req.peer,
            initial_inputs=dict(req.initial_inputs) if req.initial_inputs is not None else None,
            expect_xl=(
                {net: (vals[0], vals[1], vals[2], vals[3]) for net, vals in req.expect_xl.items()}
                if req.expect_xl is not None
                else None
            ),
        )

    async def _launch_run(self, r: _ResolvedRun, credentials: Path, token: str) -> tuple[Run, _RunSink]:
        """credentials: the run's (the caller removes the file when this raises)."""
        self.not_closing()
        async with contextlib.AsyncExitStack() as stack:
            timeline: Path | None = None
            if should_record_timeline(r.scenario, r.intent):
                timeline = await process.run_thread_reclaimable(
                    self.timelines.new_file, remove_timeline_with_sidecar,
                )
                stack.callback(remove_timeline_with_sidecar, timeline)
            self.not_closing()
            # Last await is above: from here to launcher start no other request runs (TOCTOU guard).
            connect = r.intent.get("connect", {})
            routes = self._configs.validate_connect_targets(
                r.config.relative, connect, r.known_networks,
                r.checked_stamp, r.checked_sha256, checked_version=r.checked_version,
            )
            xl_plan = self._reserve_xl_plan(connect, routes, r.expect_xl)
            dispatch_started = False

            def release_unsent_xl() -> None:
                if xl_plan is not None and not dispatch_started:
                    self.xl_owner.settle_bridge(xl_plan.batch, unsent=True)

            if xl_plan is not None:
                stack.callback(release_unsent_xl)
            request_intent = (
                {**r.intent, "expect_xl": xl_expectations(xl_plan)}
                if xl_plan is not None
                else r.intent
            )
            request = make_request_file(request_intent)
            stack.callback(control.remove, request)

            def mark_dispatch_started() -> None:
                nonlocal dispatch_started
                dispatch_started = True

            handle = await self.runtime.start_run(RunSpec(
                config=r.config.relative, request=request, credentials=credentials, timeline=timeline,
                variant=r.intent.get("variant"), disable=tuple(r.disable), enable=tuple(r.intent.get("enable", ())),
                manual=tuple(r.manual), hot_decision=r.hot_decision,
                peer=r.peer, initial_inputs=r.initial_inputs,
                requires_expect_xl=xl_plan is not None,
                on_run_write=mark_dispatch_started if xl_plan is not None else None,
            ))

            def abort_handle(h: RunHandle = handle) -> None:
                h.send_stop(force=True)
                if (abort := getattr(h, "abort", None)) is not None:
                    abort()

            stack.callback(abort_handle)
            run_credentials: Path | None = credentials
            run_token = token
            if handle.control_token is not None:  # a persistent launcher: its own control server and token
                control.remove(run_credentials)
                run_credentials = None
                run_token = handle.control_token
            run, sink = self._build_run(r, handle, run_credentials, run_token, timeline, request, xl_plan=xl_plan)
            self._runs.add(run)
            stack.callback(self._runs.discard, run)
            handle.start(sink)
            stack.pop_all()
            return run, sink

    def _reserve_xl_plan(
        self,
        connect: Mapping[str, str],
        routes: Mapping[tuple[str, str], ListedTarget],
        expected_xl: Mapping[str, tuple[int, int, int, int]] | None,
    ) -> XlBridgePlan | None:
        has_xl = any(route.backend == "xl" for route in routes.values())
        if not has_xl:
            if expected_xl is not None:
                raise Refused(
                    409,
                    "selection-stale",
                    "select Vector XL channels again: unexpected expect_xl for a non-XL run",
                    {"mutated": False},
                )
            return None
        if expected_xl is None:
            raise Refused(
                409,
                "selection-stale",
                "select Vector XL channels again: expect_xl is required for every Vector XL connection",
                {"mutated": False},
            )
        selected: dict[str, DirectXlSelection] = {}
        for network, target in connect.items():
            if target == NO_CONNECTION:
                continue
            route = routes.get((network, target))
            if route is None or route.backend != "xl":
                continue
            want_tuple = expected_xl.get(network)
            if want_tuple is None:
                continue
            try:
                selector = _xl_selector(target)
            except ValueError:
                continue
            matches = [
                choice
                for choice in route.channels
                if choice.value == selector and choice.channel_key[1:] == want_tuple
            ]
            if len(matches) == 1:
                selected[network] = matches[0]
        if set(expected_xl) != set(selected):
            raise Refused(
                409,
                "selection-stale",
                "select Vector XL channels again: expect_xl does not match the current verified XL channels",
                {"mutated": False},
            )
        return reserve_xl_bridges(self.xl_owner, connect, selected, routes)

    def _on_run_result_for_xl(self, run: Run, event: dict) -> None:
        plan = run.xl_plan
        if plan is None:
            return
        run_id = run.handle.run_id
        if not isinstance(run_id, str) or not run_id or event.get("run") != run_id:
            return
        run.xl_plan = None
        if bridge_children_reaped(event, run_id=run_id, plan=plan):
            self.xl_owner.settle_bridge(plan.batch, children_reaped=True)

    def _build_run(
        self,
        r: _ResolvedRun,
        handle: RunHandle,
        credentials: Path | None,
        token: str | None,
        timeline: Path | None,
        request: Path,
        *,
        xl_plan: XlBridgePlan | None = None,
    ) -> tuple[Run, _RunSink]:
        session_intent = build_session_intent(r.intent, r.scenario)
        session = Session(
            f"{self.instance}-{self._next_session_id}", r.config.relative, r.disable, r.intent.get("speed"),
            r.intent.get("start_paused", False), limits=self._limits, launcher_pid=handle.pid,
            launcher_mode=handle.mode, scenario=r.scenario, manual=r.manual, staged=handle.waits_for_check,
            intent=session_intent, can_limits=self._can_limits,
            can_live_supported=CAN_LIVE_FEATURE in self.launcher.features,
        )
        session.next_stream_seq = self.next_stream_seq
        variables = Variables(
            session.id, lambda msgs: None if session.discarded else self._tell_variables(msgs),
            limits=self._variable_limits, secret=token, ending=lambda: _variables_ending(session),
            on_before_end=lambda v: (
                None if session.discarded or self._on_variables_ending is None else self._on_variables_ending(v)
            ),
            on_wake=lambda: None if session.discarded else self._on_variables_changed(),
        )
        session.variables = variables.summary  # connecting until the run's control server is read
        recording = build_recording_for_run(r.scenario)
        preflight_timing = extract_preflight_timing(r.intent)
        run = Run(session, handle, variables, features=tuple(self.launcher.features), credentials=credentials,
                  token=token, recording=recording, timeline=timeline, request=request,
                  preflight_timing=preflight_timing, xl_plan=xl_plan)
        return run, _RunSink(self, run)

    async def _abort_staged_run(self, run: Run, sink: _RunSink, *, force_stop: bool, wait_s: float) -> None:
        handle = run.handle
        try:
            if force_stop:
                handle.send_stop(force=True)
            if not sink.cleanup_done.is_set():
                with contextlib.suppress(TimeoutError, Exception):
                    async with asyncio.timeout(wait_s):
                        await sink.cleanup_done.wait()
            if not sink.cleanup_done.is_set():
                abort = getattr(handle, "abort", None)
                if abort is not None:
                    abort()
                with contextlib.suppress(TimeoutError, Exception):
                    async with asyncio.timeout(process.KILL_WAIT_S + 1.0):
                        await sink.cleanup_done.wait()
        finally:
            await asyncio.shield(self._discard_failed_start(run))

    async def _await_staged_check(self, run: Run, sink: _RunSink, resolved: _ResolvedRun) -> dict | None:
        session = run.session
        st = session._staging
        assert st is not None
        wait_cap = 5.0 if self._stop_timeout_s is None else self._stop_timeout_s
        try:
            async with asyncio.timeout(self._check_timeout_s):
                await sink.check_decision.wait()
        except BaseException as exc:
            session.discard_staging()
            await self._abort_staged_run(run, sink, force_stop=True, wait_s=min(1.0, wait_cap))
            if isinstance(exc, TimeoutError):
                raise Refused(504, "check-timeout",
                              f"the check did not end in {self._check_timeout_s:g} s (it was stopped): "
                              "an ECU's --describe may hang") from None
            raise
        if st.failed_check is not None:
            session.discard_staging()
            await self._abort_staged_run(run, sink, force_stop=False, wait_s=min(5.0, wait_cap))
            self.not_closing()
            checked = hide_request(st.failed_check, run.request) if run.request is not None else st.failed_check
            raise Refused(422, "check-failed", self._check_failed_message(resolved.config.relative, checked),
                          {"result": checked.get("result"), "findings": checked.get("findings", [])})
        if self._closing:
            session.discard_staging()
            await asyncio.shield(self._discard_failed_start(run))
            raise Refused(503, "shutting-down", "the GUI server is stopping: the run that was starting is stopped")
        if isinstance(st.passed_check, dict):
            run.variables.set_final_read_peers_hint(_expected_peers(st.passed_check))
            return st.passed_check
        return None

    async def _commit_run(self, run: Run, sink: _RunSink, finish_starting: Callable[[], None]) -> dict:
        session = run.session
        staged = session.take_staged()
        self._next_session_id += 1
        session.started_order = self.next_can_source_order()
        self.current = run
        run.silence_task = asyncio.create_task(self._watch_silence(session))
        # Registration is complete: clear starting state before broadcasting the session and draining
        # staged callbacks so an already-exited launcher neither corrupts `allowed` while draining
        # nor triggers a spurious `allowed` push when start_run() exits.
        finish_starting()
        # Step 1: initial session (clean pre-event summary + allowed) followed by variables.
        self._hub.broadcast([self.session_message(session)])
        self._tell_variables([run.variables.message()])
        self._on_can_activity()
        if staged is not None:
            if staged.omitted_problems:
                session.problems_omitted += staged.omitted_problems
            # Step 2: out-of-band prestart dropped notice (no stream_seq) with watermark S_vars + 1.
            vars_sseq = self._stream_seq
            dropped = session.apply_prestart_dropped(staged, prestart_seq=vars_sseq + 1)
            if dropped:
                self._hub.broadcast(dropped)
            # Step 3: one-by-one merged dispatch preserving _push_allowed() and per-event bad-event isolation.
            await self._replay_staged(run, sink, staged)
            if dropped and self._stream_seq == vars_sseq:
                session.clamp_prestart_seq(vars_sseq)
        if self._closing:  # the end began while the launcher was starting: it is stopped with the others
            raise Refused(503, "shutting-down", "the GUI server is stopping: the run that was starting is stopped")
        return {"instance": self.instance, "run_id": session.id}

    async def _replay_staged(self, run: Run, sink: _RunSink, staged: _Staging) -> None:
        session = run.session
        for item in staged.merged_items():
            kind = item[0]
            if kind == "event":
                sink.on_stdout_event(item[1], item[2])
            elif kind == "line_too_long":
                sink.on_stdout_line(None)
            elif kind == "stderr_first":
                self._hub.broadcast(session._stderr_problem(item[1]))
            elif kind == "problem":
                sink.on_problem(item[1], item[2], item[3])
            elif kind == "exit":
                sink.on_process_exited(item[1])
            elif kind == "finish":
                if staged.last_seq is not None and (session.last_seq is None or staged.last_seq > session.last_seq):
                    session.last_seq = staged.last_seq
                await sink.on_run_finished(output_cut=item[1], launcher_alive=item[2])
        if staged.last_seq is not None and (session.last_seq is None or staged.last_seq > session.last_seq):
            session.last_seq = staged.last_seq
        if staged.cleanup_called:
            await sink.on_run_cleanup()

    async def _discard_failed_start(self, run: Run) -> None:
        self._remove_credentials(run)
        if not run.request_gone:
            run.request_gone = control.remove(run.request)
        remove_timeline_with_sidecar(run.timeline)
        run.timeline = None
        if not run.variables.closed:
            await self._close_variables(run)
        self._runs.discard(run)

    def normal_writes_in_flight(self, run_id: str) -> int:
        """Returns the number of normal `POST /api/write` admissions currently in flight for `run_id`."""
        return self._normal_writes_in_flight.get(run_id, 0)

    async def step_and_read(
        self,
        run_id: str,
        req: StepAndReadRequest,
        *,
        is_disconnected: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        """Delegates coordinated single-slot step-and-read execution to `StepCoordinator`."""
        return await self.step_coord.step_and_read(run_id, req, is_disconnected=is_disconnected)

    async def stop_session(self, req: StopSessionRequest) -> dict:
        """Stop one identified run, never a run that replaced it."""
        validate_stop_target(
            req,
            instance=self.instance,
            starting=self._starting,
            current_run_id=self.current.session.id if self.current is not None else None,
        )
        assert self.current is not None
        run = self.current
        if not self._closing:
            sent = self._write_stop(run, req.force)  # decided, recorded and written before any await
            self.step_coord.on_stop_requested(run.session.id, force=req.force)
            if sent:
                await run.handle.drain(STDIN_DRAIN_S)
        return {"instance": self.instance, "run_id": run.session.id}

    async def send_time(self, body: dict) -> dict:
        """Forwards one validated time command to the running launcher's standard input."""
        run = self.current
        command, wait, wait_timeout_ms = validate_time_command_with_options(
            body,
            instance=self.instance,
            starting=self._starting,
            current_run_id=run.session.id if run is not None else None,
            session_state=run.session.state if run is not None else None,
            launcher_running=run.session.launcher_running if run is not None else False,
            can_send=run.handle.can_send() if run is not None else False,
            launcher_state=run.session.launcher_state if run is not None else None,
        )
        assert run is not None
        run_id = run.session.id
        if command["command"] in ("step", "run_until", "resume"):
            self.step_coord.reject_if_active(command["command"], run_id=run_id)
        gone = Refused(409, "not-running", "the launcher's input is closed (it is ending): the command was not sent")
        if not wait:
            cmd_id = command.get("id")
            if type(cmd_id) is int:
                if self.time_waiters.is_in_flight(run_id, cmd_id) or self.step_coord.is_command_id_in_flight(
                    run_id, cmd_id
                ):
                    raise Refused(
                        400,
                        "invalid-field",
                        f"command id {cmd_id} collides with an in-flight server time command",
                        {"mutated": False, "id": cmd_id, "command": command["command"], "reason": "id-in-flight"},
                    )
                self.step_coord.note_external_command_id(run_id, cmd_id)
            if not run.handle.send_time(command):  # written before any await: in the order the requests came
                raise gone
            if command["command"] == "pause":
                self.step_coord.on_pause_requested(run_id)
            if command["command"] in ADVANCING_TIME_COMMANDS:
                run.variables.unsettle()  # it runs on: the values are not called paused until they are read again
            if not await run.handle.drain(STDIN_DRAIN_S):
                raise Refused(
                    409,
                    "not-running",
                    "the launcher's input closed while sending the command: its outcome is unknown",
                    {"mutated": True, "command": command["command"], "reason": "not-running"},
                )
            return {"run_id": run_id, "command": command}

        wire_id = self.time_waiters.allocate_id(run_id)
        wire_command = {**command, "id": wire_id}
        advancing = command["command"] in ADVANCING_TIME_COMMANDS
        waiter = self.time_waiters.register(run_id, wire_id, command["command"], advancing=advancing)
        try:
            if not run.handle.send_time(wire_command):  # written before any await: in the order the requests came
                self.time_waiters.cancel_unsent(run_id, wire_id, waiter)
                raise Refused(
                    409,
                    "not-running",
                    "the launcher's input is closed (it is ending): the command was not sent",
                    {"mutated": False, "id": wire_id, "command": command["command"], "reason": "not-running"},
                )
            if command["command"] == "pause":
                self.step_coord.on_pause_requested(run_id)
            timeout_s = (wait_timeout_ms if wait_timeout_ms is not None else TIME_WAIT_TIMEOUT_MS_DEFAULT) / 1000.0
            deadline = asyncio.get_running_loop().time() + timeout_s
            drained = await run.handle.drain(min(STDIN_DRAIN_S, timeout_s))
            if not drained:
                if waiter.future.done() and waiter.future.result()[0] in ("command", "shutdown"):
                    outcome_kind, ev = waiter.future.result()
                else:
                    raise Refused(
                        409,
                        "not-running",
                        "the launcher's input closed before the command decision arrived",
                        {"mutated": True, "id": wire_id, "command": command["command"], "reason": "not-running"},
                    )
            elif waiter.future.done():
                outcome_kind, ev = waiter.future.result()
            else:
                remaining_s = deadline - asyncio.get_running_loop().time()
                try:
                    if remaining_s <= 0:
                        raise TimeoutError
                    async with asyncio.timeout(remaining_s):
                        outcome_kind, ev = await asyncio.shield(waiter.future)
                except TimeoutError:
                    raise Refused(
                        504,
                        "command-timeout",
                        f"the launcher did not emit a decision for {command['command']!r} within {timeout_s:g} s",
                        {"mutated": True, "id": wire_id, "command": command["command"], "reason": "command-timeout"},
                    ) from None
            if outcome_kind == "shutdown":
                raise Refused(
                    503,
                    "shutting-down",
                    "the GUI server is stopping before the command decision arrived",
                    {"mutated": True, "id": wire_id, "command": command["command"], "reason": "shutting-down"},
                )
            if outcome_kind == "run-ended" or ev is None:
                raise Refused(
                    409,
                    "not-running",
                    f"run {run_id!r} ended before the command decision arrived",
                    {"mutated": True, "id": wire_id, "command": command["command"], "reason": "run-ended"},
                )
            return {
                "run_id": run_id,
                "command": command,
                "decision": build_time_command_decision(ev, fallback_command=command["command"]),
            }
        finally:
            self.time_waiters.discard(run_id, wire_id, waiter)

    async def write_variables(self, body: dict) -> dict:
        """Validates and forwards a variable write to the running simulation's control server."""
        run = self.current
        validate_write_target(
            body,
            instance=self.instance,
            starting=self._starting,
            current_run_id=run.session.id if run is not None else None,
            session_state=run.session.state if run is not None else None,
            launcher_running=run.session.launcher_running if run is not None else False,
            launcher_state=run.session.launcher_state if run is not None else None,
            scenario=run.session.scenario if run is not None else None,
            scenario_handed_over=run.session.scenario_handed_over if run is not None else False,
        )
        assert run is not None
        self.step_coord.reject_if_active("write", run_id=run.session.id)
        try:
            writes, targets, at_ns, late = run.variables.check_write(body)
        except Rejected as e:
            raise Refused(e.status, e.code, str(e), e.detail) from None
        run_id = run.session.id
        self._normal_writes_in_flight[run_id] = self._normal_writes_in_flight.get(run_id, 0) + 1
        peer_generations, write_enums = run.variables.capture_write_recording_meta(writes, targets)

        try:
            seq = await run.variables.write(
                writes,
                at_ns,
                late,
                targets=targets,
                on_wrote=lambda seq: run.recording.wrote(
                    seq,
                    writes,
                    run.variables.operation_for_write(seq),
                    requested_at_ms=None if at_ns is None else at_ns // NS_PER_MS,
                    targets=targets,
                    peer_generations=peer_generations,
                    enums=write_enums,
                ),
                on_unknown_write=run.recording.record_unknown_write,
            )
        except Rejected as e:
            raise Refused(e.status, e.code, str(e), e.detail) from None
        finally:
            remaining = self._normal_writes_in_flight.get(run_id, 0) - 1
            if remaining <= 0:
                self._normal_writes_in_flight.pop(run_id, None)
            else:
                self._normal_writes_in_flight[run_id] = remaining
        operation = run.variables.operation_for_write(seq)
        peers = operation["peers"] if operation is not None else {}
        all_queued = all(peers.get(peer, {}).get("state") in ("queued", "applied") for peer, _, _ in writes)
        response: dict[str, Any] = {"run_id": run_id, "operation": seq, "all_queued": all_queued}
        if operation is not None:
            response["operation_record"] = copy.deepcopy(operation)
        return response

    def _resolve_peer_control_run(self, run_id: str, instance: str, action: str) -> tuple[Run, Any]:
        self.not_closing()
        if instance != self.instance:
            raise Refused(
                409,
                "session-changed",
                f"instance {instance!r} does not match this server instance ({self.instance!r})",
                {"mutated": False},
            )
        run = self._find_run_by_id(run_id) if run_id else None
        if run is None:
            raise Refused(
                404,
                "not-found",
                f"no run named {run_id!r} is available",
                {"mutated": False},
            )
        if self._starting or self.current is not run:
            raise Refused(
                409,
                "session-changed",
                f"run {run_id!r} is no longer the current run",
                {"mutated": False},
            )
        if run.session.state != "running" or not run.session.launcher_running or _variables_ending(run.session):
            raise Refused(
                409,
                "not-running",
                f"run {run_id!r} is not running",
                {"mutated": False},
            )
        ls = run.session.launcher_state
        said = launcher_refusal(ls, "write")
        if said is not None and said[0] == "scenario-running" and run.session.scenario_handed_over:
            said = None
        if said is None and run.session.scenario is not None and not run.session.scenario_handed_over:
            if ls is None or not (isinstance(ls, dict) and ls.get("handed_over") is True):
                said = (
                    "scenario-running",
                    f"run {run.session.id} is running scenario {run.session.scenario}: "
                    "individual peer start/stop is refused while a scenario runs (global stop remains available)",
                )
        if said is not None and said[0] == "scenario-running":
            raise Refused(409, "scenario-running", said[1], {"mutated": False})
        self.step_coord.reject_if_active(action, run_id=run.session.id)
        if run.variables.state != READY:
            raise Refused(
                409,
                "variables-not-ready",
                f"variables for run {run_id!r} are not ready (state: {run.variables.state})",
                {"mutated": False, "state": run.variables.state},
            )
        source = run.variables.source
        if source is None:
            raise Refused(
                409,
                "variables-not-ready",
                f"control server source for run {run_id!r} is not connected",
                {"mutated": False, "state": run.variables.state},
            )
        return run, source

    @staticmethod
    def _resolve_peer_start_inputs(run: Run, req: PeerStartRequest) -> dict[str, bool | int | float]:
        kept_for_peer = run.variables.kept_inputs_snapshot().get(req.peer, {})
        reset_set = set(req.reset_inputs or ())
        resolved_raw: dict[str, object] = {}
        if req.keep_inputs == "all":
            for var_name, entry in kept_for_peer.items():
                if var_name not in reset_set:
                    resolved_raw[var_name] = entry["value"]
        elif isinstance(req.keep_inputs, list):
            for var_name in req.keep_inputs:
                entry = kept_for_peer.get(var_name)
                if entry is not None:
                    resolved_raw[var_name] = entry["value"]
        if req.initial_inputs:
            for var_name, val in req.initial_inputs.items():
                resolved_raw[var_name] = val
        if len(resolved_raw) > INITIAL_INPUTS_MAX_ENTRIES:
            raise Refused(
                400,
                "invalid-field",
                f"resolved initial_inputs supports at most {INITIAL_INPUTS_MAX_ENTRIES} entries "
                f"(got {len(resolved_raw)})",
                {"mutated": False},
            )
        live_peer = run.variables.peers.get(req.peer)
        resolved: dict[str, bool | int | float] = {}
        for var_name, raw_val in resolved_raw.items():
            if isinstance(raw_val, bool):
                resolved[var_name] = bool(raw_val)
            elif isinstance(raw_val, int):
                if raw_val < INT64_MIN or raw_val > INT64_MAX:
                    raise Refused(
                        400,
                        "invalid-field",
                        f"initial input {var_name!r} for {req.peer!r} is out of signed 64-bit integer range",
                        {"mutated": False, "peer": req.peer, "name": var_name},
                    )
                resolved[var_name] = int(raw_val)
            elif isinstance(raw_val, float):
                if not math.isfinite(raw_val):
                    raise Refused(
                        400,
                        "invalid-field",
                        f"initial input {var_name!r} for {req.peer!r} must be a finite number",
                        {"mutated": False, "peer": req.peer, "name": var_name},
                    )
                resolved[var_name] = float(raw_val)
            elif isinstance(raw_val, str):
                meta = live_peer.index.get(var_name) if live_peer is not None else None
                enum_items = meta.get("enum") if (isinstance(meta, dict) and meta.get("type") == "enum") else None
                if not isinstance(enum_items, list):
                    raise Refused(
                        400,
                        "invalid-field",
                        f"cannot resolve enum string {raw_val!r} for {req.peer}.{var_name}: no live enum metadata "
                        "is available (pass the numeric value instead)",
                        {"mutated": False, "peer": req.peer, "name": var_name},
                    )
                matches = [
                    item["value"]
                    for item in enum_items
                    if isinstance(item, dict) and item.get("name") == raw_val and type(item.get("value")) is int
                ]
                if len(matches) != 1 or not (INT64_MIN <= matches[0] <= INT64_MAX):
                    raise Refused(
                        400,
                        "invalid-field",
                        f"cannot unambiguously resolve enum string {raw_val!r} for {req.peer}.{var_name} against "
                        "live enum metadata",
                        {"mutated": False, "peer": req.peer, "name": var_name},
                    )
                resolved[var_name] = matches[0]
            else:
                raise Refused(
                    400,
                    "invalid-field",
                    f"initial input {var_name!r} for {req.peer!r} has an unsupported value type",
                    {"mutated": False, "peer": req.peer, "name": var_name},
                )
        return resolved

    async def local_peer(
        self, run_id: str, req: PeerDefinitionsRequest, *, is_disconnected: Callable[[], bool] = lambda: False,
    ) -> dict:
        run, source = self._resolve_peer_control_run(run_id, req.instance, "start_peer")
        choices = self._local_peers.setdefault(run, LocalPeers())
        return await choices.handle(self, run, source, self._configs, run_id, req, is_disconnected)

    async def start_peer(
        self, run_id: str, req: PeerStartRequest, *, local: LocalPeerSelection | None = None,
    ) -> dict[str, Any]:
        """Starts or restarts one participant via Control Server `StartPeer` (common admission order, no retries)."""
        run, source = self._resolve_peer_control_run(run_id, req.instance, "start_peer")
        start_fn = getattr(source, "start_peer", None)
        if not callable(start_fn):
            raise Refused(
                409,
                "launcher-unsupported",
                "the active control server source does not support individual peer control",
                {"mutated": False, "reason": "launcher-unsupported"},
            )
        resolved_inputs = self._resolve_peer_start_inputs(run, req)
        timeout_s = (req.timeout_ms if req.timeout_ms is not None else PEER_CONTROL_TIMEOUT_MS_DEFAULT) / 1000.0
        try:
            if local is None:
                result = await start_fn(req.peer, resolved_inputs, timeout_s=timeout_s)
            else:
                result = await start_local_peer(
                    self._resolve_peer_control_run, run, source, instance=req.instance, session_id=run_id,
                    selection=local, peer=req.peer, initial_inputs=resolved_inputs,
                    deadline=asyncio.get_running_loop().time() + timeout_s,
                )
        except PeerControlError as exc:
            detail: dict[str, Any] = {"mutated": exc.mutated}
            if exc.reason is not None:
                detail["reason"] = exc.reason
            raise Refused(exc.status_code, exc.code, str(exc), detail) from None
        return {
            "instance": self.instance,
            "run_id": run.session.id,
            "peer": result.peer,
            "connection_id": result.connection_id,
            "incarnation": result.incarnation,
        }

    async def stop_peer(self, run_id: str, req: PeerStopRequest) -> dict[str, Any]:
        """Stops one participant pinned by `(peer, incarnation, connection_id)` via Control Server `StopPeer`."""
        run, source = self._resolve_peer_control_run(run_id, req.instance, "stop_peer")
        stop_fn = getattr(source, "stop_peer", None)
        if not callable(stop_fn):
            raise Refused(
                409,
                "launcher-unsupported",
                "the active control server source does not support individual peer control",
                {"mutated": False, "reason": "launcher-unsupported"},
            )
        timeout_s = (req.timeout_ms if req.timeout_ms is not None else PEER_CONTROL_TIMEOUT_MS_DEFAULT) / 1000.0
        try:
            result = await stop_fn(
                req.target.peer,
                req.target.incarnation,
                req.target.connection_id,
                timeout_s=timeout_s,
            )
        except PeerControlError as exc:
            detail: dict[str, Any] = {"mutated": exc.mutated}
            if exc.reason is not None:
                detail["reason"] = exc.reason
            raise Refused(exc.status_code, exc.code, str(exc), detail) from None
        return {
            "instance": self.instance,
            "run_id": run.session.id,
            "peer": result.peer,
            "connection_id": result.connection_id,
            "incarnation": result.incarnation,
            "forced": result.forced,
        }

    # ------------------------------------------------------------ variables, events, helpers

    @staticmethod
    def _launcher_refuses(run: Run, name: str) -> tuple[str, str] | None:
        return launcher_refusal(run.session.launcher_state, name)

    @staticmethod
    def _check_failed_message(relative: str, result: dict) -> str:
        return check_failed_message(relative, result)

    def _tell_variables(self, messages: list[dict]) -> None:
        self._hub.broadcast(messages)
        for m in messages:
            if m.get("type") == "operation":
                for run in self._runs:
                    if run.session.id == m.get("run_id"):
                        run.recording.on_operation(m)
        if any(m.get("type") == "variables" for m in messages):
            self._on_variables_changed()

    def _write_stop(self, run: Run, force: bool) -> bool:
        """Records a stop request and writes its commands to the launcher's input (no await)."""
        session = run.session
        run_facts = self.run_facts(session)
        if not can_request_stop(run_facts, force=force):
            return False
        mode = session.request_stop(force)
        if mode is None:
            return False
        delivered = run.handle.send_stop(force=mode == "force")
        messages = []
        if not delivered:
            messages = session.problem("stop-not-delivered", "the stop could not be written to the launcher's "
                                                             "input (it is closed): the launcher may be ending; "
                                                             "if it is not, stop the GUI server", None)
        messages.append(self.session_message(session))
        self._hub.broadcast(messages)
        return delivered

    async def _keep_timeline(self, run: Run) -> None:
        if run.timeline is None:
            return
        whole = written_whole(run.session.result)
        failed = _is_failed_run(run.session)
        url = api_path(run.session.id)
        summary = build_retained_timeline_summary(run.session, timeline_url=url)
        if await asyncio.to_thread(
            self.timelines.finish,
            run.session.id,
            run.timeline,
            whole,
            run.session.scenario or run.session.file,
            failed=failed,
            summary=summary,
        ):
            run.session.timeline_url = url

    def _remove_credentials(self, run: Run, last: bool = False) -> None:
        if control.remove(run.credentials):
            run.credentials = None
        elif last:
            log.warning("the credentials file %s of run %s could not be removed: remove it by hand (its token is "
                        "of no use after the run)", run.credentials, run.session.id)

    async def _close_variables(self, run: Run, *, end_reason: str | None = None) -> None:
        self._remove_credentials(run)
        try:
            async with asyncio.timeout(VARIABLES_CLOSE_S):
                await run.variables.close(end_reason=end_reason)
        except TimeoutError:
            log.warning("the connection to the control server of run %s did not close in time", run.session.id)

    def _control_started(self, run: Run, event: dict) -> None:
        """The run's control server listens: its source is made and started within one failure boundary. An event
        of another run, an address that is not loopback, TLS or missing credentials, a source that cannot be made
        or whose reader cannot start: the variables fail with the reason (a partial source is closed), never stay
        connecting for ever nor read as ready."""
        self._remove_credentials(run)
        variables = run.variables
        if variables.state != "connecting" or variables.source is not None or variables.closed:
            return
        try:
            address = validate_control_started(event, run_id=run.handle.run_id, token=run.token)
            source = self._source_factory(address, run.token, run.handle.run_id)
        except Exception as e:
            variables.fail(f"{e}: the variables of this run are not read")
            return
        try:
            variables.connect(source)
        except Exception as e:
            variables.fail(f"reading the run's control server could not start ({type(e).__name__}: {e}): the "
                           "variables of this run are not read")
            return
        if _variables_ending(run.session):
            variables.read_last()

    async def _watch_silence(self, session: Session) -> None:
        while True:
            await asyncio.sleep(min(1.0, self._silent_after_s / 4))
            self._hub.broadcast(session.check_silence(
                time.monotonic(), self._silent_after_s, allowed=self.allowed(session),
            ))

    def _dispatch_messages(self, session: Session, messages: list[dict], run: Run | None) -> bool:
        # session.feed_event() has already stamped stream_seq on `messages`; broadcast them
        # before any follow-up side-effects that may emit additional frames.
        sent = self._hub.broadcast(messages, session.log_key)
        for m in messages:
            if m["type"] != "event":
                continue
            ev = m["event"]
            ev_kind = ev["event"]
            if ev_kind == "state" and ev.get("paused") is True:
                paused_at_ns = ev.get("paused_at_ns") if type(ev.get("paused_at_ns")) is int else None
                paused_at_ms = ev.get("paused_at_ms") if type(ev.get("paused_at_ms")) is int else None
                if paused_at_ns is not None:
                    session.can_trace.close_open_spans(paused_at_ns)
                elif paused_at_ms is not None:
                    session.can_trace.close_open_spans(paused_at_ms * 1_000_000)
            elif ev_kind == "time":
                sim_ms = ev.get("sim_ms")
                if type(sim_ms) is int:
                    session.can_trace.close_open_spans(sim_ms * 1_000_000)
        if run is not None:
            for m in messages:
                if m["type"] != "event":
                    continue
                if m["event"]["event"] == "check":
                    run.variables.set_final_read_peers_hint(_expected_peers(m["event"].get("check")))
                elif m["event"]["event"] == control.EVENT:
                    self._control_started(run, m["event"])
                elif (
                    (m["event"]["event"] == "phase" and m["event"].get("phase") in ("stopping", "ended"))
                    or m["event"]["event"] == "result"
                ):
                    run.variables.read_last()  # the simulation is over: its control server closes soon
                    self.step_coord.on_launcher_event(run.session.id, m["event"])
                    self.time_waiters.on_launcher_event(
                        run.session.id, m["event"], on_accept_advancing=run.variables.unsettle,
                    )
                elif m["event"]["event"] == "command":
                    self.step_coord.on_launcher_event(run.session.id, m["event"])
                    self.time_waiters.on_launcher_event(
                        run.session.id, m["event"], on_accept_advancing=run.variables.unsettle,
                    )
                elif m["event"]["event"] == "state":
                    ev = m["event"]
                    if isinstance(ev.get("paused"), bool):
                        run.variables.on_launcher_state(
                            paused=ev["paused"],
                            paused_at_ms=ev.get("paused_at_ms") if type(ev.get("paused_at_ms")) is int else None,
                            paused_at_ns=ev.get("paused_at_ns") if type(ev.get("paused_at_ns")) is int else None,
                            holding=bool(ev.get("holding", False)),
                            time_epoch=ev.get("time_epoch") if type(ev.get("time_epoch")) is int else None,
                        )
                    self.step_coord.on_launcher_event(run.session.id, ev)
                    self.time_waiters.on_launcher_event(
                        run.session.id, ev, on_accept_advancing=run.variables.unsettle,
                    )
                    self._push_allowed()
        return sent

    def relay_event(self, session: Session, event: dict, size: int, run: Run | None = None) -> None:
        """One already-parsed launcher event: into the summary and to the screens."""
        try:
            if run is not None and run.request is not None:
                cleaned = (
                    hide_request_in_event(event, run.request)
                    if isinstance(event, dict)
                    else hide_request(event, run.request)
                )
            else:
                cleaned = event
            ev_kind = cleaned.get("event") if isinstance(cleaned, dict) else None
            if session.silent_s is not None:
                messages = session.feed_event(cleaned, size, allowed=self.allowed(session))
            else:
                messages = session.feed_event(cleaned, size)
            if ev_kind in ("can_batch", "can_dropped", "can_status") and not session.staged:
                self._on_can_activity()
            if not messages or self._dispatch_messages(session, messages, run):
                return
            error_msg = "a message for the screens could not be made of it"
        except Exception as e:  # a shape the checks did not foresee
            log.exception("reading an event")
            error_msg = type(e).__name__
        detail = session._cut(repr(event))
        if run is not None and run.request is not None:
            redacted = hide_request(detail, run.request)
            detail = redacted if isinstance(redacted, str) else detail
        problem = session.problem("bad-event", f"the server could not pass on an event ({error_msg}): it is "
                                               "ignored", detail)
        if problem:
            self._hub.broadcast(problem)

    # ------------------------------------------------------------ shutdown phases

    def begin_shutdown(self) -> bool:
        """Starts shutdown (returning True), or hurries an in-progress shutdown (returning False)."""
        if self._closing:
            self._hurry.set()
            self.runtime.begin_shutdown(hurry=True)
            self.xl_owner.begin_shutdown(hurry=True)
            return False
        self._closing = True
        self.runtime.begin_shutdown()
        self.xl_owner.begin_shutdown()
        self.step_coord.on_shutdown()
        self.time_waiters.on_shutdown()
        self._push_allowed()
        return True

    async def shutdown_runtime(self) -> None:
        try:
            async with asyncio.timeout(START_WAIT_S):
                await self._started.wait()
        except TimeoutError:
            log.warning("a run was still starting when the server stopped")
        await self.step_coord.aclose()
        await asyncio.gather(
            self.runtime.shutdown(self._hurry, self._stop_timeout_s),
            self.xl_owner.shutdown(timeout_s=self._stop_timeout_s),
        )
        try:
            async with asyncio.timeout(START_WAIT_S):
                await self._prepared.wait()
        except TimeoutError:
            log.warning("a prepare was still running when the server stopped")

    def warn_active_pids(self) -> None:
        for pid in self.runtime.active_pids():
            log.warning("the launcher (pid %s) could not be stopped: stop it by hand", pid)
        for pid in self.xl_owner.active_pids():
            log.warning("the direct Vector XL diagnostic (pid %s) could not be stopped: stop it by hand", pid)

    async def cleanup_timelines(self) -> None:
        await asyncio.to_thread(self.can_exports.shutdown)
        await asyncio.to_thread(self.timelines.remove_all)

    def kill_all(self) -> None:
        self.runtime.kill_all()
        self.xl_owner.kill_all()
