"""The ECUs' variables of one run, as the screens see them: the schema, the last values, the writes and their results.

The values come from a source (source.Source: the launcher's control server over gRPC, or a stand-in of the
tests), which calls the on_* methods here on the event loop. Nothing here does I/O of its own, and nothing here
grows without a limit:

- the schema is kept up to Limits.peers and Limits.variables (what is left out is counted in the summary);
- of the values only the last sample of each peer is kept (a history is the screen's business), and they are
  read from the source only for the peers that a screen watches, as often as it asks (refresh);
- of the operations (the writes and their results) the last Limits.operations are kept; every change of one is
  sent to the screens, kept or not. The summary has the open ones that are kept and the last few, and says from
  which number on it has them all (operations_from_seq) and how many open ones are not kept
  (operations_open_omitted): a screen that connects again can tell a result it missed from one still to come;
- of the availability of the variables (whether the ECU uses each now) the latest state of each peer's
  incarnation, apart from the schema: a peer told again (connected or not, its SIL Kit state) keeps it, and only
  another incarnation (another process) starts again from the states its schema declares. It is information
  only: the writes, the values and the watches do not look at it. Each variable of the summary has its state, and
  an `availability` message tells the peers whose states changed, once for the changes of a short time
  (TOLD_TOGETHER_S), after the summary that named their variables.

The values and their time are read together (Source.read_snapshot: the control server's GetSnapshot), and only
such a read says of which moment values are. Each peer remembers the read its values are from (_Read). A `values`
message is made when it is sent (values_message), from the state at that moment, in one step of the event loop.
Its `paused` is true when every peer of the watch was last read standing still at one and the same time, and every
read since found it standing still at that time too: then the source's promise holds for each of them (every step
that began before `sim_ms` is in the values, none after it). Peers read by different calls are put together only
so: each call's promise is about its own peers and the time P it names, and what is true of each peer for the same
P is true of them together. Only a read makes `paused` true (there is no second look at the time and no trying
again); what ends it without a read is a command passed on, a lost connection, and news of the time that it has
gone past where it stood or has ended (the time does not go back, so that news is never too old to be true).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from typing import Any

from .source import (AVAILABILITY, OperationInfo, PeerInfo, Sample, SnapshotInfo, Source, SourceError,
                     StartCatalogInfo, TimeInfo)
from .variables_ops import (
    ADMITTED_TARGET_STATES,
    KeptInput,
    _PendingKeptItem,
    _PendingKeptTarget,
    build_closed_write_operation,
    build_sent_operation,
    build_variables_summary,
    check_value as _check_value,
    close_open_operation,
    is_kept_input_compatible,
    merge_operation,
    operation_confirmed,
    record_operation,
    validate_write_payload,
)
from .variables_state import (
    AT_MS_MAX,
    CONNECTING,
    ENDED,
    EXACT,
    FAILED,
    FINAL,
    FORGOTTEN_OPEN,
    INITIAL_CATALOG_REASON_MAP,
    INT64_MAX,
    INT64_MIN,
    NS_PER_MS,
    READY,
    ROLES,
    TYPES,
    Limits,
    MergedSnapshot,
    ProjectedPeerSnapshot,
    Rejected,
    SnapshotProjectionError,
    Watch,
    _Peer,
    _Read,
    _time_is_holding,
    apply_peer_schema,
    build_availability_diff,
    build_run_snapshot_payload,
    build_values_message,
    check_watch,
    clean_text,
    compute_watch_moment,
    cut,
    finite_or_none as _finite_or_none,
    is_count as _is_count,
    merge_snapshot_reads,
    merge_snapshot_reads_detailed,
    normalize_variable,
    peer_rank as _peer_rank,
    peer_schema_complete,
    plan_watch,
    project_merged_snapshot_peer,
    read_stands,
    show_peer_availability,
    update_omitted_counts,
    validate_ended_snapshot,
)

__all__ = [
    "AT_MS_MAX",
    "CONNECTING",
    "ENDED",
    "EXACT",
    "FAILED",
    "FINAL",
    "FORGOTTEN_OPEN",
    "INT64_MAX",
    "INT64_MIN",
    "Limits",
    "MAX_SETTLE_ATTEMPTS",
    "NS_PER_MS",
    "READY",
    "READ_FAILURES",
    "ROLES",
    "Rejected",
    "STANDING_READ_S",
    "TOLD_TOGETHER_S",
    "TYPES",
    "Variables",
    "Watch",
    "_Peer",
    "_Read",
    "_check_value",
    "_finite_or_none",
    "_is_count",
    "_peer_rank",
    "check_watch",
    "cut",
]

STANDING_READ_S = 0.25  # while it stands still with every value read, the watched peers are read this often
MAX_SETTLE_ATTEMPTS = 3  # consecutive unsettled reads at one (now_ns, time_epoch) before peer settle=False quarantine
READ_FAILURES = 3  # reads in a row that gave nothing, before the summary says so (state ready, with a reason)
TOLD_TOGETHER_S = 0.05  # the changes of the summary, and of the availability, of this long are told in one message
CLOSE_PARTIAL_S = 2.0  # at the run's end, for a source that could not start to be closed

log = logging.getLogger("vehicle_sil_gui")


class Variables:
    def __init__(self, run_id: str, emit: Callable[[list[dict]], object], *, limits: Limits | None = None,
                 ending: Callable[[], bool] = lambda: False, secret: str | None = None,
                 final_read_peers_hint: int = 0,
                 on_before_end: Callable[[Variables], object] | None = None,
                 on_wake: Callable[[], object] | None = None):
        """emit(messages) sends messages to every screen. ending() says whether the run is ending (then a lost
        connection is the end, not a failure). secret: never shown in a reason (the source's token)."""
        self.run_id = str(run_id)
        self.limits = limits or Limits()
        self._emit = emit
        self._ending = ending
        # Per registration, independent of operation history eviction.
        self._written_inputs: set[tuple[str, str]] = set()
        self.requires_step0 = False
        self._secret = secret
        self._final_read_peers_hint = max(0, final_read_peers_hint)
        self._on_before_end = on_before_end
        self._on_wake = on_wake
        self._synced = False
        self._had_synced_stream = False
        # Immutable run-level startup catalog record (pending / StartCatalog / irreversible failure).
        self._initial_catalog: StartCatalogInfo | None = None
        self._initial_failure: tuple[str, str | None, str | None] | None = None
        self._protocol_invalid = False
        self._max_conn_seen: dict[str, int] = {}
        self._dead_conn_max: dict[str, int] = {}
        self._peer_limit_omitted: set[str] = set()
        self._last_published_initial: dict = {"state": "pending"}
        # Atomic drain batching (for GrpcSource._take() and reentrant on_* handlers).
        self._batch_depth = 0
        self._batch_ops: list[dict] = []
        self._batch_schema_now = False
        self._batch_schema_soon = False
        self._batch_avail_soon = False
        self._batch_wake = False
        self._batch_read_last = False
        self._batch_reconcile_peers: bool | None = None
        self._batch_flush_before_end = False
        # Every run has its control server: connecting until its address comes and the source has the peers.
        self.state = CONNECTING
        self.reason: str | None = None
        self.source: Source | None = None
        self._had_source = False
        self.peers: dict[str, _Peer] = {}
        self.variables_omitted = 0
        self.peers_omitted = 0
        self._seen: dict[str, int] = {}  # how many variables the source has for each peer it named
        self.operations: dict[int, dict] = {}  # by seq, in the order they were first seen
        self._operation_writes: dict[int, list[tuple[str, str, object]]] = {}  # bounded to retained operations
        self._kept_inputs: dict[str, dict[str, KeptInput]] = {}  # GUI-admitted writes retained across disconnects/limits
        self._pending_kept: dict[int, dict[str, _PendingKeptTarget]] = {}  # GUI writes still in `sent`
        self._inflight_write_ops: dict[int, dict] | None = None  # pre-close/pre-eviction capture during source.write()
        self._last_write_op: tuple[int, dict] | None = None  # 1-slot fallback for observed write op evicted from operations
        # O(peers) monotonic per-peer generation tracking (ignoring empty-incarnation placeholders).
        self._peer_gen_count: dict[str, int] = {}
        self._peer_last_incarnation: dict[str, str] = {}
        self.time: TimeInfo | None = None  # as the source last told by itself (the values' time comes with a read)
        self.schema_version = 0
        self.state_version = 0  # counts the changes of the state
        self._epoch = 0  # grows when a standstill that was read may be over (see _Read.epoch)
        self._last: tuple[bool, int, bool, int] | None = None  # last read: (consistent, now_ns, holding, time_epoch)
        self._final_snapshot: MergedSnapshot | None = None  # frozen final read captured on run end
        self._settle_key: tuple[int, int] | None = None  # (now_ns, time_epoch) scope for settle quarantine
        self._unsettled_attempts: dict[str, int] = {}
        self._quarantined_peers: set[str] = set()
        self._per_call: int | None = None  # at most this many peers in one call (None: any): more did not fit
        self._too_large: set[str] = set()  # peers whose values no answer can hold: not read (until they change)
        self._live_sample_gen = 0
        self._connection_gen = 0
        # Peer name -> `_live_sample_gen` when `on_peers` armed it after a same-incarnation disconnect,
        # disconnected/unknown -> connected transition, or unchanged-state Hub link-replacement re-announcement:
        # the Hub may omit `snapshot` (`sample is None`) until a new live sample arrives, and an in-flight
        # `refresh()` started before that generation (or a stale pre-disconnect `on_samples` push while
        # disconnected) must not clear the entry.
        self._awaiting_live_sample: dict[str, int] = {}
        self._read_failures = 0  # reads in a row that gave nothing
        self.was_ready = False
        self._schema_timer: asyncio.TimerHandle | None = None
        self._schema_pending = False
        self._pending_pre_end_schema: dict | None = None
        self._availability_timer: asyncio.TimerHandle | None = None
        self._availability_changed: set[str] = set()  # peers whose availability is not told yet
        # The latest availability the source told of each peer, with its incarnation, also of an incarnation that
        # is not the peer's here now (a peer not taken yet, or a list that arrived late): when the peer comes to that
        # incarnation, it starts from these states instead of the declared ones, which the source does not tell again.
        self._told_availability: dict[str, tuple[str, list[str]]] = {}
        self._reconciling: asyncio.Task | None = None
        self._reconcile_pending_peers: bool | None = None
        self._reconcile_active: tuple[Source, int] | None = None
        self._reconcile_rpc: asyncio.Task | None = None
        self._last_read: asyncio.Task | None = None
        self._lost: str | None = None  # why the connection was last lost
        self._fatal_reason: str | None = None  # primary fatal cause before the variables became ready
        self._closing_source: asyncio.Future | None = None  # the close of a source that could not start
        self._since_lost: set[str] | None = None  # the peers told since the connection came back (None: not lost)
        self._forgotten_open: set[int] = set()  # open operations that _keep_operation had no room for
        self._forgotten_max = -1  # the highest number of an operation that is not kept any more
        self._reading = asyncio.Lock()  # one read at a time: they are taken in the order the source answered
        self._news = False  # the time may have changed since the last read: the next one is not put off
        self._writing = asyncio.Lock()
        self._write_slots = asyncio.Semaphore(self.limits.writes_waiting)
        self._closing = False
        self._closed = False
        self._finalized = False
        self._last_read_ended = False
        self._lost_at_end = False
        self._ending_lost = False
        self._end_flushed = False

    # ------------------------------------------------------------ the state

    def set_final_read_peers_hint(self, count: int) -> None:
        """Hint used strictly by `_ensure_final_read` to detect missing peers when a short run ends."""
        self._final_read_peers_hint = max(0, count)

    def flush_schema(self) -> None:
        """Immediately sends any debounced schema update if a schema timer is pending."""
        if self._schema_timer is not None and not self._closed:
            self._tell_schema()

    def _capture_pre_end_schema(self) -> None:
        """Captures an unsent pre-end `variables` summary before transitioning into ENDED.

        Emitted lazily by `flush_pending_availability()` only if a watch actually flushes final `values`.
        """
        if (
            self._pending_pre_end_schema is None
            and self.was_ready
            and self.state in (READY, CONNECTING)
            and (self._schema_pending or self._batch_schema_now)
        ):
            self._pending_pre_end_schema = self.message()

    def flush_pending_availability(self) -> bool:
        """Immediately sends any debounced schema or availability update before a `values` frame is sent.

        Returns True when a `variables` or `availability` message was emitted.
        """
        if not self.has_values:
            return False
        if self._pending_pre_end_schema is not None:
            msg, self._pending_pre_end_schema = self._pending_pre_end_schema, None
            if self._schema_timer is not None:
                self._schema_timer.cancel()
                self._schema_timer = None
            if self._availability_timer is not None:
                self._availability_timer.cancel()
                self._availability_timer = None
            self._schema_pending = False
            self._availability_changed.clear()
            self._last_published_initial = msg["variables"]["initial"]
            self._emit([msg])
            return True
        if self.state == READY:
            if self._schema_timer is not None or self._schema_pending:
                self._tell_schema()
                return True
            if self._availability_timer is not None or self._availability_changed:
                return self._tell_availability()
            return False
        # When ENDED without a pending pre-end schema (e.g. final watch flush after availability-only
        # updates), emit any unsent availability diff without prematurely emitting `variables(state='ended')`.
        if self._availability_timer is not None:
            self._availability_timer.cancel()
            self._availability_timer = None
        if not self._availability_changed:
            return False
        changed, self._availability_changed = self._availability_changed, set()
        peers = build_availability_diff(self.peers, changed)
        if peers:
            self._emit([{"type": "availability", "run_id": self.run_id, "peers": peers}])
            return True
        return False

    def _source_inactive(self, *, allow_ending_lost: bool = False) -> bool:
        """True once variables reached a terminal/fatal state or a previously attached source failed to start."""
        return (
            self._closed
            or self.state in (ENDED, FAILED)
            or self._fatal_reason is not None
            or (self._ending_lost and not allow_ending_lost)
            or (self._had_source and self.source is None)
        )

    @contextlib.contextmanager
    def batch(self) -> Iterator[None]:
        """Applies coalesced drain events atomically before publishing summary or firing callbacks once."""
        self._batch_depth += 1
        try:
            yield
        finally:
            self._batch_depth -= 1
            if self._batch_depth == 0:
                self._flush_batch()

    def _flush_batch(self) -> None:
        new_initial = self._recompute_initial()
        schema_now = self._batch_schema_now
        schema_soon = self._batch_schema_soon
        avail_soon = self._batch_avail_soon
        batch_ops = self._batch_ops
        batch_wake = self._batch_wake
        batch_read_last = self._batch_read_last
        batch_reconcile_peers = self._batch_reconcile_peers
        flush_before_end = self._batch_flush_before_end

        self._batch_ops = []
        self._batch_schema_now = False
        self._batch_schema_soon = False
        self._batch_avail_soon = False
        self._batch_wake = False
        self._batch_read_last = False
        self._batch_reconcile_peers = None
        self._batch_flush_before_end = False

        if new_initial != self._last_published_initial and new_initial["state"] in ("ready", "failed"):
            # Once initial is already ready, an ended TimeInfo while still READY is immediately followed by the
            # terminal ENDED frame; avoid emitting a redundant full-schema `ready` frame just before `ended`.
            if not (
                self._last_published_initial.get("state") == "ready"
                and new_initial.get("code") == "ended"
                and self.state == READY
            ):
                schema_now = True

        if flush_before_end and not self._closed:
            self._flush_before_end()

        if not self._closed:
            if schema_now:
                self._tell_schema(soon=False)
            elif schema_soon:
                self._tell_schema(soon=True)
            elif avail_soon:
                self._tell_availability(soon=True)
            if batch_ops:
                self._emit(batch_ops)

        if batch_read_last and not self._closed and not self._closing and self.state not in (ENDED, FAILED):
            self.read_last()
        if batch_reconcile_peers is not None and not self._source_inactive():
            self._start_reconcile(peers=batch_reconcile_peers)
        if (
            batch_wake
            and self.state == READY
            and not self._closed
            and self._on_wake is not None
            and self.time is not None
            and self.time.paused
            and not self.time.ended
        ):
            self._on_wake()

    def _fail_initial(self, code: str, peer: str | None, reason: str | None) -> None:
        """Latches the first irreversible startup-catalog failure for this Run."""
        if self._initial_failure is None:
            cleaned = self._clean(reason) if reason is not None else None
            self._initial_failure = (code, peer, cleaned)

    def _confirmed_targets(self) -> dict[str, int]:
        if self._protocol_invalid or self._initial_failure is not None or self._initial_catalog is None:
            return {}
        return {
            row.peer: row.connection
            for row in self._initial_catalog.rows
            if row.connection > 0 and not row.reason
        }

    def _evaluate_initial(self) -> dict:
        """Derives the Run's startup-catalog readiness without mutating state."""
        if self._initial_failure is not None:
            code, peer, reason = self._initial_failure
            return {"state": "failed", "code": code, "peer": peer, "reason": reason}
        if self.state == FAILED:
            return {"state": "failed", "code": "connection-changed", "peer": None, "reason": self.reason}
        if self.state == ENDED or (self.time is not None and self.time.ended):
            return {"state": "failed", "code": "ended", "peer": None, "reason": self.reason or "the run has ended"}
        catalog = self._initial_catalog
        if catalog is None:
            return {"state": "pending"}

        # Pass 1: any confirmed failure overrides pending (deterministic sorted target order).
        for row in catalog.rows:
            if row.connection == 0:
                code = INITIAL_CATALOG_REASON_MAP[row.reason]
                return {"state": "failed", "code": code, "peer": row.peer, "reason": self._clean(row.reason)}
            if len(row.peer) > self.limits.name_chars or row.peer in self._peer_limit_omitted:
                return {
                    "state": "failed",
                    "code": "catalog-limit",
                    "peer": row.peer,
                    "reason": f"peer {row.peer!r} exceeded GUI server catalog limits",
                }
            if (
                self._max_conn_seen.get(row.peer, 0) > row.connection
                or self._dead_conn_max.get(row.peer, 0) >= row.connection
            ):
                return {
                    "state": "failed",
                    "code": "connection-changed",
                    "peer": row.peer,
                    "reason": f"peer {row.peer!r} disconnected or changed control connection",
                }
            peer = self.peers.get(row.peer)
            if peer is not None and peer.connection_id == row.connection:
                if not peer.connected or not peer.has_agent:
                    return {
                        "state": "failed",
                        "code": "connection-changed",
                        "peer": row.peer,
                        "reason": f"peer {row.peer!r} is no longer connected on its confirmed control connection",
                    }
                if peer.schema_limit_hit:
                    return {
                        "state": "failed",
                        "code": "catalog-limit",
                        "peer": row.peer,
                        "reason": f"peer {row.peer!r} variables exceeded GUI server catalog limits",
                    }
                if not peer_schema_complete(peer):
                    return {
                        "state": "failed",
                        "code": "catalog-invalid",
                        "peer": row.peer,
                        "reason": f"peer {row.peer!r} variable schema is incomplete or invalid",
                    }

        # Pass 2: wait while Watch is not synced or any confirmed target has not arrived yet.
        if not self._synced or self.state != READY:
            return {"state": "pending"}
        for row in catalog.rows:
            peer = self.peers.get(row.peer)
            if (
                peer is None
                or peer.connection_id != row.connection
                or not peer.connected
                or not peer.has_agent
            ):
                return {"state": "pending"}
        return {"state": "ready"}

    def _recompute_initial(self) -> dict:
        """Evaluates `initial` and latches any newly confirmed irreversible failure."""
        result = self._evaluate_initial()
        if result["state"] == "failed" and self._initial_failure is None:
            self._initial_failure = (result["code"], result["peer"], result["reason"])
        return result

    def connect(self, source: Source) -> None:
        """Starts reading the source. When it cannot start (its reader thread, say), the source is closed again and
        the exception goes to the caller, which says why the variables failed: no half-started source is kept."""
        self._had_source = True
        self.source = source
        try:
            source.start(self)
        except BaseException:
            self.source = None
            self._closing_source = asyncio.ensure_future(self._close_partial(source))
            raise

    @staticmethod
    async def _close_partial(source: Source) -> None:
        try:
            await source.close()
        except Exception:
            log.exception("closing a source that could not start")

    def fail(self, reason: str) -> None:
        self._fail_initial("ended" if self._ending() else "connection-changed", None, reason)
        self._set_state(FAILED, reason)

    def _set_state(self, state: str, reason: str | None, tell: bool = True) -> None:
        reason = self._clean(reason) if reason is not None else None
        if (state, reason) == (self.state, self.reason):
            return
        self.state, self.reason = state, reason
        self.was_ready = self.was_ready or state == READY
        self.state_version += 1
        if tell:
            if self._batch_depth > 0:
                self._batch_schema_now = True
            else:
                self._tell_schema()

    def _clean(self, text: str) -> str:
        return clean_text(text, secret=self._secret, limit=self.limits.reason_chars)

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def has_values(self) -> bool:
        return self.state in (READY, ENDED)

    def summary(self) -> dict:
        return build_variables_summary(
            state=self.state,
            reason=self.reason,
            initial=self._evaluate_initial(),
            confirmed_targets=self._confirmed_targets(),
            peers=self.peers,
            peers_omitted=self.peers_omitted,
            variables_omitted=self.variables_omitted,
            operations=self.operations,
            operations_in_summary=self.limits.operations_in_summary,
            forgotten_max=self._forgotten_max,
            forgotten_open_count=len(self._forgotten_open),
        )

    def message(self) -> dict:
        return {"type": "variables", "run_id": self.run_id, "variables": self.summary()}

    def _tell_schema(self, soon: bool = False) -> None:
        """Sends the summary to the screens: now, or (soon) once for the changes of a short time (peers come one
        by one, and the summary of many variables is large)."""
        if self._schema_timer is not None:
            if soon:
                return
            self._schema_timer.cancel()
            self._schema_timer = None
        if soon and not self._closed:
            self._schema_pending = True
            self._schema_timer = asyncio.get_running_loop().call_later(TOLD_TOGETHER_S, self._tell_schema)
            return
        if self._availability_timer is not None:
            self._availability_timer.cancel()
            self._availability_timer = None
        self._schema_pending = False
        self._pending_pre_end_schema = None
        self._availability_changed.clear()  # the summary has every variable's availability
        msg = self.message()
        self._last_published_initial = msg["variables"]["initial"]
        self._emit([msg])

    def _tell_availability(self, soon: bool = False) -> bool:
        """Sends the availability of the peers whose availability changed: of each, the states of all its variables
        that report (by name; it replaces what was sent of the peer before). soon: once for the changes of a short
        time. A summary that is due goes instead (it has the states too, and names the variables they are of)."""
        if soon:
            if self._availability_timer is None and not self._closed:
                self._availability_timer = asyncio.get_running_loop().call_later(TOLD_TOGETHER_S,
                                                                                 self._tell_availability)
            return False
        if self._availability_timer is not None:
            self._availability_timer.cancel()
            self._availability_timer = None
        if self._schema_timer is not None:
            self._tell_schema()
            return True
        changed, self._availability_changed = self._availability_changed, set()
        peers = build_availability_diff(self.peers, changed)
        if peers:
            self._emit([{"type": "availability", "run_id": self.run_id, "peers": peers}])
            return True
        return False

    # ------------------------------------------------------------ from the source (on the event loop)

    def on_initial_catalog(self, catalog: StartCatalogInfo) -> None:
        """Records the Run's frozen StartCatalog from Watch (`Update.initial`)."""
        with self.batch():
            if self._source_inactive():
                return
            seen_peers: set[str] = set()
            for row in catalog.rows:
                if not isinstance(row.peer, str) or not row.peer:
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial("protocol", None, "empty peer name in start catalog")
                    return
                if row.peer in seen_peers:
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial("protocol", row.peer, f"duplicate peer {row.peer!r} in start catalog")
                    return
                seen_peers.add(row.peer)
                if type(row.connection) is not int or row.connection < 0:
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial("protocol", row.peer, f"invalid connection id for {row.peer!r}")
                    return
                if not isinstance(row.reason, str):
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial("protocol", row.peer, f"invalid reason for {row.peer!r}")
                    return
                if (row.connection != 0 and row.reason != "") or (row.connection == 0 and row.reason == ""):
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial(
                        "protocol",
                        row.peer,
                        f"inconsistent start catalog row for {row.peer!r}",
                    )
                    return
                if row.connection == 0 and row.reason not in INITIAL_CATALOG_REASON_MAP:
                    self._protocol_invalid = True
                    self._initial_catalog = None
                    self._fail_initial(
                        "protocol",
                        row.peer,
                        f"unknown start catalog reason {row.reason!r} for {row.peer!r}",
                    )
                    return

            normalized = StartCatalogInfo(rows=tuple(sorted(catalog.rows, key=lambda r: r.peer)))
            if self._protocol_invalid:
                return
            if self._initial_catalog is None:
                self._initial_catalog = normalized
            elif self._initial_catalog != normalized:
                self._protocol_invalid = True
                self._initial_catalog = None
                self._fail_initial("protocol", None, "conflicting start catalog received")

    def on_protocol_error(self, reason: str) -> None:
        with self.batch():
            if self._source_inactive():
                return
            self._protocol_invalid = True
            self._initial_catalog = None
            self._fail_initial("protocol", None, reason)

    def on_peers(self, peers: list[PeerInfo], removed: list[str]) -> None:
        self._apply_peers(peers, removed, allow_ending_lost=False)

    def _apply_peers(self, peers: list[PeerInfo], removed: list[str], *, allow_ending_lost: bool) -> None:
        with self.batch():
            if self._source_inactive(allow_ending_lost=allow_ending_lost):
                return
            self._per_call = None  # other peers or variables: what fits one answer is found again
            for name in removed:
                old_peer = self.peers.pop(name, None)
                old_conn = old_peer.connection_id if old_peer is not None else 0
                dead_conn = max(old_conn, self._max_conn_seen.get(name, 0))
                if dead_conn > 0:
                    self._dead_conn_max[name] = max(self._dead_conn_max.get(name, 0), dead_conn)
                self._peer_limit_omitted.discard(name)
                self._too_large.discard(name)
                self._awaiting_live_sample.pop(name, None)
                self._told_availability.pop(name, None)
                self._unsettled_attempts.pop(name, None)
                self._quarantined_peers.discard(name)
                if self._since_lost is not None:
                    self._since_lost.discard(name)
            for info in peers:
                if not isinstance(info.name, str) or len(info.name) == 0:
                    continue
                info_conn_id = info.connection_id if type(info.connection_id) is int and info.connection_id >= 0 else 0
                info_has_agent = (
                    info.has_agent
                    if info.has_agent is not None
                    else (bool(info.incarnation) or info.connected or info_conn_id > 0)
                )
                prev_max_conn = self._max_conn_seen.get(info.name, 0)
                if prev_max_conn > 0 and (info_conn_id == 0 or info_conn_id > prev_max_conn):
                    self._dead_conn_max[info.name] = max(self._dead_conn_max.get(info.name, 0), prev_max_conn)
                if info_conn_id > 0:
                    self._max_conn_seen[info.name] = max(prev_max_conn, info_conn_id)
                    if not info.connected or not info_has_agent or info_conn_id < prev_max_conn:
                        self._dead_conn_max[info.name] = max(self._dead_conn_max.get(info.name, 0), info_conn_id)
                if len(info.name) > self.limits.name_chars:
                    self._peer_limit_omitted.add(info.name)
                    continue
                peer = self.peers.get(info.name)
                was_existing = peer is not None
                was_connected = peer.connected if peer is not None else False
                prev_sim_state = peer.simulation_state if peer is not None else ""
                prev_conn_id = peer.connection_id if peer is not None else 0
                if peer is None:
                    if len(self.peers) >= self.limits.peers:
                        self._peer_limit_omitted.add(info.name)
                        continue
                    peer = self.peers[info.name] = _Peer(info.name)
                self._peer_limit_omitted.discard(info.name)
                if prev_conn_id > 0 and info_conn_id != prev_conn_id:
                    self._dead_conn_max[info.name] = max(self._dead_conn_max.get(info.name, 0), prev_conn_id)
                if info.incarnation:
                    prev_gen_inc = self._peer_last_incarnation.get(info.name)
                    if prev_gen_inc is None:
                        self._peer_gen_count[info.name] = 1
                        self._peer_last_incarnation[info.name] = info.incarnation
                    elif prev_gen_inc != info.incarnation:
                        self._peer_gen_count[info.name] = self._peer_gen_count.get(info.name, 0) + 1
                        self._peer_last_incarnation[info.name] = info.incarnation
                same_incarnation = was_existing and peer.incarnation == info.incarnation
                if peer.incarnation != info.incarnation:  # another process under the name: its values are not these
                    peer.sample, peer.decoded, peer.read = None, None, None
                    peer.last_positive_connection_id = 0
                    peer.require_sample_origin = False
                    # nor its availability: it starts from what it declares, or from what the source told of it already
                    told = self._told_availability.get(info.name)
                    peer.states = list(told[1]) if told is not None and told[0] == info.incarnation else None
                    peer.version += 1
                    self._too_large.discard(peer.name)
                    self._awaiting_live_sample.pop(peer.name, None)
                    self._unsettled_attempts.pop(peer.name, None)
                    self._quarantined_peers.discard(peer.name)
                if (
                    same_incarnation
                    and info_conn_id > 0
                    and peer.last_positive_connection_id > 0
                    and info_conn_id != peer.last_positive_connection_id
                ):
                    peer.require_sample_origin = True
                if info_conn_id > 0:
                    peer.last_positive_connection_id = info_conn_id
                peer.incarnation, peer.connected = info.incarnation, info.connected
                peer.connection_id = info_conn_id
                peer.has_agent = info_has_agent
                peer.simulation_state = info.simulation_state
                peer.virtual_time = info.virtual_time
                peer.step_ns = info.step_ns
                peer.sample_period_ns = info.sample_period_ns
                if info.schema_included:
                    self._take_schema(peer, info.variables)
                    if bool(peer.incarnation) and info_has_agent:
                        self._prune_kept_inputs(info.name, peer)
                    # A schema update can overtake the receipt. Only a name that was
                    # actually sent can make replay unsafe, not an unrelated ECU joining.
                    if self._written_inputs and any(
                        v.get("role") == "parameter" and isinstance(v.get("name"), str)
                        and (info.name, v["name"]) in self._written_inputs
                        for v in info.variables
                    ):
                        self.requires_step0 = True
                pure_sim_state_update = (
                    same_incarnation
                    and was_connected
                    and info.connected
                    and prev_conn_id == info_conn_id
                    and info.simulation_state != prev_sim_state
                )
                if same_incarnation and not pure_sim_state_update:
                    self._live_sample_gen += 1
                    self._awaiting_live_sample[peer.name] = self._live_sample_gen
                    peer.connection_epoch += 1
                elif was_existing and (not same_incarnation or was_connected != info.connected or prev_conn_id != info_conn_id):
                    peer.connection_epoch += 1
                if info.schema_included:
                    peer.declared = [v.get("availability") if v.get("availability") in AVAILABILITY else None
                                     for v in info.variables]
                    show_peer_availability(peer)
                if self._since_lost is not None:
                    self._since_lost.add(info.name)
            self.peers_omitted, self.variables_omitted = update_omitted_counts(
                self._seen, self.peers, [p for p in peers if p.schema_included], removed
            )
            self.schema_version += 1
            if self.state in (READY, ENDED):
                self._schema_pending = True
                self._batch_schema_soon = True
            elif self.state == CONNECTING and self.was_ready and (peers or removed):
                self._schema_pending = True

    def _take_schema(self, peer: _Peer, variables: list[dict]) -> None:
        room = self.limits.variables - sum(len(p.variables) for p in self.peers.values() if p is not peer)
        if apply_peer_schema(peer, variables, room=room, limits=self.limits):
            self._too_large.discard(peer.name)

    def _prune_kept_inputs(self, peer_name: str, peer: _Peer) -> None:
        kept = self._kept_inputs.get(peer_name)
        if not kept:
            return
        for var_name in list(kept):
            entry = kept[var_name]
            if not is_kept_input_compatible(
                peer_name,
                peer.index.get(var_name),
                value=entry.value,
                var_type=entry.var_type,
                role=entry.role,
                enum_items=entry.enum_items,
            ):
                del kept[var_name]
        if not kept:
            self._kept_inputs.pop(peer_name, None)

    def _commit_pending_kept_target(self, seq: int, peer_name: str, target: _PendingKeptTarget) -> None:
        live_peer = self.peers.get(peer_name)
        if live_peer is not None and bool(live_peer.incarnation) and (live_peer.has_agent is not False):
            check_live_schema = True
        else:
            check_live_schema = False
            last_inc = self._peer_last_incarnation.get(peer_name)
            if bool(target.incarnation) and last_inc is not None and last_inc != target.incarnation:
                return
        peer_kept = self._kept_inputs.setdefault(peer_name, {})
        for item in target.items:
            prev = peer_kept.get(item.name)
            if prev is not None and (seq, item.write_order) <= (prev.seq, prev.write_order):
                continue
            if check_live_schema:
                assert live_peer is not None
                if not is_kept_input_compatible(
                    peer_name,
                    live_peer.index.get(item.name),
                    value=item.value,
                    var_type=item.var_type,
                    role=item.role,
                    enum_items=item.enum_items,
                ):
                    continue
            peer_kept[item.name] = KeptInput(
                value=item.value,
                seq=seq,
                write_order=item.write_order,
                incarnation=target.incarnation,
                connection_id=target.connection_id,
                var_type=item.var_type,
                role=item.role,
                enum_items=item.enum_items,
            )
        if not peer_kept:
            self._kept_inputs.pop(peer_name, None)

    def _process_pending_kept_states(
        self,
        seq: int,
        peer_states: Mapping[str, str],
        *,
        done: bool,
    ) -> None:
        pending_by_peer = self._pending_kept.get(seq)
        if pending_by_peer is None:
            return
        for peer_name, status in peer_states.items():
            target = pending_by_peer.get(peer_name)
            if target is None:
                continue
            if status in ADMITTED_TARGET_STATES:
                self._commit_pending_kept_target(seq, peer_name, target)
                del pending_by_peer[peer_name]
            elif status in FINAL:
                del pending_by_peer[peer_name]
        if done or not pending_by_peer:
            self._pending_kept.pop(seq, None)

    def _process_pending_kept_op(self, op: OperationInfo) -> None:
        if op.seq not in self._pending_kept:
            return
        self._process_pending_kept_states(
            op.seq,
            {t.peer: t.status for t in op.targets},
            done=op.done,
        )

    def peer_generation(self, peer: str, incarnation: str = "") -> int:
        """Returns the 1-based generation number assigned to `peer` in this run."""
        del incarnation
        return self._peer_gen_count.get(peer, 1)

    def capture_write_recording_meta(
        self,
        writes: Sequence[tuple[str, str, object]],
        targets: Mapping[str, tuple[str, int]],
    ) -> tuple[dict[str, int], dict[tuple[str, str], list[dict] | None]]:
        """Snapshots `(peer_generations, write_enums)` right after `check_write()` while targets match live peers."""
        peer_generations = {
            peer_name: self.peer_generation(peer_name, inc)
            for peer_name, (inc, _conn_id) in targets.items()
        }
        write_enums: dict[tuple[str, str], list[dict] | None] = {}
        for peer_name, var_name, _ in writes:
            key = (peer_name, var_name)
            if key in write_enums:
                continue
            peer = self.peers.get(peer_name)
            target_inc = targets.get(peer_name, ("", 0))[0]
            if peer is not None and (not target_inc or peer.incarnation == target_inc):
                meta = peer.index.get(var_name)
                if meta is not None:
                    if meta.get("type") == "enum" and isinstance(meta.get("enum"), list):
                        write_enums[key] = [dict(item) for item in meta["enum"]]
                    else:
                        write_enums[key] = None
        return peer_generations, write_enums

    def kept_inputs_snapshot(self) -> dict[str, dict[str, dict[str, object]]]:
        """Returns a read-only snapshot of GUI-admitted retained inputs per peer and variable."""
        out: dict[str, dict[str, dict[str, object]]] = {}
        for peer_name, vars_map in self._kept_inputs.items():
            if not vars_map:
                continue
            out[peer_name] = {
                var_name: {
                    "value": entry.value,
                    "seq": entry.seq,
                    "incarnation": entry.incarnation,
                    "connection_id": entry.connection_id,
                }
                for var_name, entry in vars_map.items()
            }
        return out

    def _variable(self, v: dict) -> dict | None:
        return normalize_variable(v, self.limits)

    def on_availability(self, name: str, incarnation: str, states: list[str]) -> None:
        """The availability of every variable of a peer now (source.Sink). Dropped when it is of another
        incarnation than the peer's now (of the process before it, or of one not told yet), when it does not fit
        the schema, and for a peer none of whose variables report."""
        with self.batch():
            if self._source_inactive():
                return
            states = [s if s in AVAILABILITY else "active" for s in states]
            self._told_availability[name] = (incarnation, states)
            peer = self.peers.get(name)
            if peer is None or incarnation != peer.incarnation or len(states) != len(peer.declared) \
                    or all(d is None for d in peer.declared):
                return
            before = peer.availability()
            peer.states = list(states)
            if peer.availability() == before:  # sent again, unchanged
                return
            show_peer_availability(peer)
            if self.state in (READY, ENDED):
                self._availability_changed.add(name)
                self._batch_avail_soon = True
            elif self.state == CONNECTING and self.was_ready:
                self._availability_changed.add(name)

    def on_samples(self, samples: dict[str, Sample]) -> None:
        """Samples the source tells by itself (the control server is not asked to). They are the peers' latest
        values, but of no read: nothing is said about their moment until the peer is read."""
        if self._source_inactive():
            return
        for name, sample in samples.items():
            peer = self._take_sample(name, sample)
            if peer is not None:
                peer.read = None
                if peer.connected:
                    self._awaiting_live_sample.pop(name, None)

    def _take_sample(self, name: str, sample: Sample) -> _Peer | None:
        """The peer whose latest sample this now is (None: not taken).

        Provenance contract:
        - `GrpcSource` runs with `WatchRequest(values=False)` and reads live values via `GetSnapshot`,
          stamping `_Snapshot.origin` from `PeerValues.connection_id` (`> 0` for live rows, `0` when
          disconnected or on unsolicited `Watch` `Update.values`).
        - Explicit `origin` (`int >= 0`) must match `peer.connection_id`, so unsolicited `origin == 0`
          Watch samples are intentionally dropped whenever `peer.connection_id > 0`.
        - When `peer.connection_id == 0` (e.g. after `on_lost` or a zero-id placeholder), `origin == 0`
          still cannot downgrade a previously captured positive `origin > 0`.
        - Unattributed test samples (`origin is None`) cannot overwrite a positive `origin > 0` and
          are rejected once the same incarnation advances to a new positive `connection_id`.
        - At the same `sequence`, an authoritative positive `origin == peer.connection_id` may upgrade
          an unattributed (`origin is None` or `0`) sample only before a same-incarnation positive
          `connection_id` advance (`not peer.require_sample_origin`), never across distinct positive
          origins.
        """
        peer = self.peers.get(name)
        if peer is None or sample.incarnation != peer.incarnation or sample.count != len(peer.types):
            return None  # of a peer or a schema not known (yet): the next one fits
        raw_origin = getattr(sample, "origin", None)
        prev = peer.sample
        prev_origin = getattr(prev, "origin", None) if prev is not None else None
        prev_positive = type(prev_origin) is int and prev_origin > 0
        if raw_origin is None:
            if prev_positive or peer.require_sample_origin:
                return None
            origin: int | None = None
        else:
            if type(raw_origin) is not int or raw_origin < 0:
                return None
            origin = raw_origin
            if origin != peer.connection_id:
                return None
            if origin == 0 and prev_positive:
                return None
        if prev is not None:
            if sample.sequence < prev.sequence:
                return None
            if sample.sequence == prev.sequence:
                can_upgrade_origin = (
                    origin is not None
                    and origin > 0
                    and not prev_positive
                    and not peer.require_sample_origin
                )
                if not can_upgrade_origin:
                    return None
        peer.sample, peer.decoded = sample, None
        peer.version += 1
        return peer

    # ---- reading from the source. Live WS reads go through refresh() (serialized by _reading); HTTP APIs
    # go through read_snapshot_for_api() without acquiring _reading.

    def _clear_settle_quarantine(self) -> None:
        self._settle_key = None
        self._unsettled_attempts.clear()
        self._quarantined_peers.clear()

    def _record_settle_quarantine(self, merged: MergedSnapshot) -> None:
        """Updates per-peer settle quarantine counters monotonically within a `(now_ns, time_epoch)` stop scope."""
        key = (merged.time.now_ns, merged.time.time_epoch)
        if self._settle_key is not None:
            if (key[1], key[0]) < (self._settle_key[1], self._settle_key[0]):
                return
            if key != self._settle_key:
                self._settle_key = key
                self._unsettled_attempts.clear()
                self._quarantined_peers.clear()
        else:
            self._settle_key = key
        for name in merged.samples:
            peer = self.peers.get(name)
            if peer is None:
                continue
            snap_inc = merged.peer_incarnation.get(name)
            if snap_inc is not None and snap_inc != peer.incarnation:
                continue
            p_connected = merged.peer_connected.get(name, peer.connected)
            p_virtual_time = merged.peer_virtual_time.get(name, peer.virtual_time)
            trivial = (not p_connected) or (p_virtual_time is False)
            if trivial:
                p_settled = True
            elif name in merged.peer_settled:
                p_settled = bool(merged.peer_settled[name])
            else:
                p_settled = merged.standing
            if p_settled:
                self._unsettled_attempts.pop(name, None)
                self._quarantined_peers.discard(name)
            else:
                attempts = self._unsettled_attempts.get(name, 0) + 1
                self._unsettled_attempts[name] = attempts
                if attempts >= MAX_SETTLE_ATTEMPTS:
                    self._quarantined_peers.add(name)

    @staticmethod
    def _fill_missing_incarnations(
        merged: MergedSnapshot,
        read_incarnations: dict[str, str],
    ) -> MergedSnapshot:
        merged_incarnations = dict(merged.peer_incarnation)
        for name in merged.samples:
            if name not in merged_incarnations and name in read_incarnations:
                merged_incarnations[name] = read_incarnations[name]
        if merged_incarnations == merged.peer_incarnation:
            return merged
        return MergedSnapshot(
            time=merged.time,
            samples=merged.samples,
            consistent=merged.consistent,
            standing=merged.standing,
            peer_settled=merged.peer_settled,
            peer_availability=merged.peer_availability,
            peer_incarnation=merged_incarnations,
            peer_connected=merged.peer_connected,
            peer_virtual_time=merged.peer_virtual_time,
            peer_availability_invalid=merged.peer_availability_invalid,
            latest_time=merged.latest_time,
            all_ended=merged.all_ended,
        )

    @staticmethod
    async def _call_read_snapshot(source: Source, group: list[str], timeout: float, *, settle: bool) -> SnapshotInfo:
        if settle:
            return await source.read_snapshot(group, timeout)
        try:
            return await source.read_snapshot(group, timeout, settle=False)
        except TypeError as exc:
            if "settle" not in str(exc):
                raise
            return await source.read_snapshot(group, timeout)

    async def read_snapshot_for_api(
        self,
        peer_names: Collection[str] | None = None,
        *,
        settle: bool = True,
        timeout_s: float | None = None,
        deadline: float | None = None,
    ) -> MergedSnapshot | None:
        """Reads an authoritative snapshot directly from the source for HTTP APIs.

        Never acquires `self._reading` and never mutates live WS display caches (`_last`, `peer.read`, `peer.sample`,
        `peer.states`, `_epoch`, `_news`, `_read_failures`, `_too_large`, `_awaiting_live_sample`). Only updates the
        monotonic `(now_ns, time_epoch)` per-peer settle quarantine counters when `settle=True` and a consistent
        paused snapshot is read (`settle=False` non-blocking pre-reads never increment quarantine attempts).

        - `peer_names is None`: reads all currently known peers; for a 0-peer active run (`not self.peers`), issues
          one non-blocking `GetSnapshot(peers=[], settle=False)` to fetch authoritative `TimeInfo`.
        - Explicit empty `peer_names` (e.g. `[]` / `set()`): returns `None` immediately with zero gRPC calls (never
          sends a wildcard `GetSnapshotRequest(peers=[])`).
        - Propagates `SourceError` (including partial chunk failures and single-peer `too-large`) directly.
        """
        if peer_names is not None and not peer_names:
            return None
        source = self.source
        if self._closed or self.state != READY or source is None:
            raise SourceError("unavailable", "the variables source is not ready")
        names = list(self.peers) if peer_names is None else list(dict.fromkeys(peer_names))
        epoch = self._epoch
        read_incarnations = {name: self.peers[name].incarnation for name in names if name in self.peers}
        merged, _ = await self._read_chunks(
            source, names, settle=settle, strict=True, timeout_s=timeout_s, deadline=deadline
        )
        assert merged is not None
        merged = self._fill_missing_incarnations(merged, read_incarnations)
        watch_ahead = (
            self.time is not None
            and (
                self.time.ended
                or (self.time.time_epoch, self.time.now_ns) > (merged.time.time_epoch, merged.time.now_ns)
            )
        )
        if (
            settle
            and not self._closed
            and self.source is source
            and self.state == READY
            and merged.consistent
            and merged.time.paused
            and not merged.time.ended
            and not watch_ahead
            and (
                epoch == self._epoch
                or self._settle_key == (merged.time.now_ns, merged.time.time_epoch)
            )
        ):
            self._record_settle_quarantine(merged)
        return merged

    async def wait_operation_done(
        self,
        seq: int,
        *,
        timeout_s: float | None = None,
        deadline: float | None = None,
    ) -> dict | None:
        """Returns the settled operation record for `seq`, issuing one authoritative `read_operation` if not yet done."""
        loop = asyncio.get_running_loop()
        if deadline is not None:
            effective_deadline = deadline
        elif timeout_s is not None:
            effective_deadline = loop.time() + timeout_s
        else:
            effective_deadline = loop.time() + self.limits.read_timeout_s

        remaining = effective_deadline - loop.time()
        if not math.isfinite(remaining) or remaining <= 0:
            raise SourceError("timeout", "DEADLINE_EXCEEDED: operation reconciliation timed out")

        existing = self.operation_for_write(seq)
        if existing is not None and existing["done"]:
            return dict(existing)
        source = self.source
        if source is not None and not self._closed:
            remaining = effective_deadline - loop.time()
            if not math.isfinite(remaining) or remaining <= 0:
                raise SourceError("timeout", "DEADLINE_EXCEEDED: operation reconciliation timed out")
            op = await source.read_operation(seq, remaining)
            if op is not None and not self._closed:
                self.on_operations([op])
            if effective_deadline - loop.time() <= 0:
                raise SourceError("timeout", "DEADLINE_EXCEEDED: operation reconciliation timed out")
            if op is not None:
                updated = self.operations.get(seq)
                return dict(updated) if updated is not None else self._operation(op)
            current = self.operation_for_write(seq)
            if current is not None and current["done"]:
                return dict(current)
            return None
        current = self.operation_for_write(seq)
        if current is not None and current["done"]:
            return dict(current)
        return None

    def operation_for_write(self, seq: int) -> dict | None:
        """Returns the operation record for `seq`, falling back to the 1-slot write cache if evicted."""
        existing = self.operations.get(seq)
        if existing is not None:
            return existing
        if self._last_write_op is not None and self._last_write_op[0] == seq:
            return self._last_write_op[1]
        return None

    def operation_writes(self, seq: int) -> list[tuple[str, str, object]] | None:
        """Returns the recorded `(peer, name, value)` tuples for a write operation submitted through this server."""
        writes = self._operation_writes.get(seq)
        return list(writes) if writes is not None else None

    def _can_freeze_final_snapshot(self, merged: MergedSnapshot) -> bool:
        if not merged.all_ended or not set(self.peers).issubset(merged.samples):
            return False
        try:
            validate_ended_snapshot(
                merged,
                self.peers,
                expected_peer_names=list(self.peers),
            )
        except SnapshotProjectionError:
            return False
        return True

    @property
    def final_snapshot(self) -> MergedSnapshot | None:
        return self._final_snapshot

    @property
    def connection_gen(self) -> int:
        return self._connection_gen

    async def refresh(self, names: set[str] | None = None, *, force: bool = False) -> MergedSnapshot | None:
        """Reads the time and the last sample of the peers named (None: all) from the source. A read that fails
        changes nothing (READ_FAILURES in a row: the summary says why the values are old). While they stand still
        with their values read, at most every STANDING_READ_S (only the step it stands at can still come), unless
        there is news of the time, a command was passed on, or `force=True`."""
        source = self.source
        if self._closed or self.state != READY or source is None:
            return None
        peers = [p for p in self.peers.values() if (names is None or p.name in names) and p.name not in self._too_large]
        recent = asyncio.get_running_loop().time() - STANDING_READ_S
        if not peers or (not force and not self._news and all(self._stands(p.read) and p.read.at > recent for p in peers)):
            return None
        async with self._reading:
            if self._closed or self.source is not source or self.state != READY:
                return None
            peers = [
                p for p in self.peers.values()
                if (names is None or p.name in names) and p.name not in self._too_large
            ]
            if not peers:
                return None
            self._news = False
            epoch = self._epoch
            live_sample_gen = self._live_sample_gen
            read_incarnations = {p.name: p.incarnation for p in peers}
            try:
                merged, error = await self._read(source, list(read_incarnations))
            except Exception:  # a source that breaks its word (SourceError only): not the end of reading
                log.exception("reading the variables")
                return None
            if self._closed or self.source is not source or self.state != READY:
                return None
            if merged is not None:
                merged = self._fill_missing_incarnations(merged, read_incarnations)
                full_read = names is None
                froze_final = False
                if (
                    full_read
                    and error is None
                    and not self._too_large
                    and self._can_freeze_final_snapshot(merged)
                ):
                    self._final_snapshot = merged
                    froze_final = True
                # A standstill that was called over while this was read (a command, news of the time) is not
                # called standing by an answer that may be from before that.
                epoch_ok = epoch == self._epoch
                self._take_read(
                    merged.time,
                    merged.samples,
                    merged.standing and epoch_ok,
                    consistent=merged.consistent and epoch_ok,
                    peer_settled=merged.peer_settled if epoch_ok else {},
                    peer_incarnation=merged.peer_incarnation,
                    peer_connected=merged.peer_connected,
                    peer_virtual_time=merged.peer_virtual_time,
                    live_sample_gen=live_sample_gen,
                    epoch_ok=epoch_ok,
                    mark_ended=froze_final,
                )
            self._count_read(merged is not None, error)
            return merged

    async def _read(self, source: Source, names: list[str]) \
            -> tuple[MergedSnapshot | None, SourceError | None]:
        """Live WS read wrapper over `_read_chunks(strict=False)`."""
        return await self._read_chunks(source, names, settle=True, strict=False)

    async def _read_chunks(
        self,
        source: Source,
        names: list[str],
        *,
        settle: bool,
        strict: bool,
        timeout_s: float | None = None,
        deadline: float | None = None,
    ) -> tuple[MergedSnapshot | None, SourceError | None]:
        """Shared chunked `GetSnapshot` reader with quarantine splitting (`settle=False`) and `too-large` bisection.

        When `strict=True`, any `SourceError` (including single-peer `too-large`) raises immediately without partial
        merging or mutating `_too_large`.
        """
        loop = asyncio.get_running_loop()
        if deadline is not None:
            effective_deadline = deadline
            timeout = self.limits.read_timeout_s if timeout_s is None else timeout_s
        elif timeout_s is not None:
            timeout = timeout_s
            effective_deadline = loop.time() + timeout_s
        else:
            timeout = self.limits.read_timeout_s
            effective_deadline = loop.time() + timeout
        if not names:
            remaining = effective_deadline - loop.time()
            if not math.isfinite(remaining) or remaining <= 0.0:
                timeout_err = SourceError("timeout", f"the snapshot read timed out after {timeout:.3g}s before dispatch")
                if strict:
                    raise timeout_err
                return None, timeout_err
            try:
                answer = await self._call_read_snapshot(source, [], remaining, settle=False)
            except SourceError as exc:
                if strict:
                    raise
                return None, exc
            if strict and effective_deadline - loop.time() <= 0.0:
                raise SourceError("timeout", f"the snapshot read timed out after {timeout:.3g}s")
            return merge_snapshot_reads_detailed([answer]), None
        size = self._per_call or len(names)
        if settle:
            unquarantined = [n for n in names if n not in self._quarantined_peers]
            quarantined = [n for n in names if n in self._quarantined_peers]
            pending: list[tuple[list[str], bool]] = [
                *[(unquarantined[i:i + size], True) for i in range(0, len(unquarantined), size)],
                *[(quarantined[i:i + size], False) for i in range(0, len(quarantined), size)],
            ]
        else:
            pending = [(names[i:i + size], False) for i in range(0, len(names), size)]
        good: list[SnapshotInfo] = []
        error: SourceError | None = None
        first_round = True
        while pending:
            remaining = effective_deadline - loop.time()
            if not math.isfinite(remaining) or remaining <= 0.0:
                timeout_err = SourceError(
                    "timeout",
                    f"the snapshot read timed out after {timeout:.3g}s"
                    + (" before dispatch" if first_round else " while splitting oversized replies"),
                )
                if strict:
                    raise timeout_err
                error = timeout_err
                break
            first_round = False
            round_timeout = remaining
            answers = await asyncio.gather(
                *(
                    self._call_read_snapshot(source, group, round_timeout, settle=grp_settle)
                    for group, grp_settle in pending
                ),
                return_exceptions=True,
            )
            for answer in answers:
                if not isinstance(answer, (SnapshotInfo, SourceError)):
                    raise answer
            again: list[tuple[list[str], bool]] = []
            for (group, grp_settle), answer in zip(pending, answers):
                if isinstance(answer, SnapshotInfo):
                    good.append(answer)
                elif answer.kind != "too-large":
                    if strict:
                        raise answer
                    error = answer
                elif len(group) > 1:
                    half = len(group) // 2
                    again += [(group[:half], grp_settle), (group[half:], grp_settle)]
                    if self._per_call is None:
                        log.warning("the values of the watched ECUs do not fit one answer of the control server: "
                                    "they are read with several calls")
                    self._per_call = min(self._per_call or half, half)
                elif strict:
                    raise answer
                else:
                    self._too_large.add(group[0])
                    log.warning("the values of %s do not fit one answer of the control server: they are not read",
                                group[0])
            pending = again
        if strict and effective_deadline - loop.time() <= 0.0:
            raise SourceError("timeout", f"the snapshot read timed out after {timeout:.3g}s")
        if not good:
            if strict and error is not None:
                raise error
            return None, error
        return merge_snapshot_reads_detailed(good), error

    def _count_read(self, ok: bool, error: SourceError | None) -> None:
        """The values that stop coming do so with a reason: after READ_FAILURES reads in a row that gave nothing,
        the summary's reason says why (the state stays ready: the rest works), until a read gives values again."""
        if ok:
            self._read_failures = 0
            if self.reason is not None:
                self._set_state(READY, None)
        elif error is not None:
            self._read_failures += 1
            if self._read_failures == READ_FAILURES:
                self._set_state(READY, f"the values cannot be read from the control server ({error.kind}: {error}): "
                                       "those shown are the last that were read; it is tried again")

    def _take_read(
        self,
        time: TimeInfo,
        samples: dict[str, Sample | None],
        standing: bool,
        *,
        consistent: bool | None = None,
        peer_settled: dict[str, bool] | None = None,
        peer_incarnation: dict[str, str] | None = None,
        peer_connected: dict[str, bool] | None = None,
        peer_virtual_time: dict[str, bool | None] | None = None,
        live_sample_gen: int | None = None,
        epoch_ok: bool = True,
        mark_ended: bool = True,
    ) -> None:
        raw_holding = _time_is_holding(time)
        superseded_by_watch = (
            self.time is not None
            and not time.ended
            and (
                self.time.ended
                or (
                    time.paused
                    and (
                        self.time.now_ns > time.now_ns
                        or self.time.time_epoch > time.time_epoch
                        or (raw_holding and self.time.running)
                    )
                )
            )
        )
        if (not epoch_ok or superseded_by_watch) and not time.ended:
            # Standstill moved or ended while this read was in flight: accept strictly newer same-incarnation samples,
            # but do not update `_last` or mark peers as standing at the superseded moment.
            self._news = True
            for name, sample in samples.items():
                peer = self.peers.get(name)
                if peer is None:
                    continue
                snap_inc = (peer_incarnation.get(name) if peer_incarnation else None) or (
                    sample.incarnation if sample is not None else None
                )
                if sample is not None and (snap_inc is None or snap_inc == peer.incarnation):
                    self._take_sample(name, sample)
                peer.read = None
            return
        consistent_ok = standing if consistent is None else consistent
        holding = consistent_ok and raw_holding
        if (consistent_ok, time.now_ns, holding, time.time_epoch) != self._last:
            self._last = (consistent_ok, time.now_ns, holding, time.time_epoch)
            self._epoch += 1  # it moved, or stands elsewhere: what was read standing before is not "now" any more
        if time.ended and mark_ended:
            self._last_read_ended = True
        if consistent_ok and time.paused and not time.ended:
            self._record_settle_quarantine(
                MergedSnapshot(
                    time=time,
                    samples=samples,
                    consistent=consistent_ok,
                    standing=standing,
                    peer_settled=peer_settled or {},
                    peer_availability={},
                    peer_incarnation=peer_incarnation or {},
                    peer_connected=peer_connected or {},
                    peer_virtual_time=peer_virtual_time or {},
                )
            )
        else:
            self._clear_settle_quarantine()
        loop_now = asyncio.get_running_loop().time()
        read_gen = self._live_sample_gen if live_sample_gen is None else live_sample_gen
        for name, sample in samples.items():
            peer = self.peers.get(name)
            if peer is None:
                continue
            snap_inc = (peer_incarnation.get(name) if peer_incarnation else None) or (
                sample.incarnation if sample is not None else None
            )
            if snap_inc is not None and snap_inc != peer.incarnation:
                peer.read = None
                continue
            if sample is not None:
                self._take_sample(name, sample)
            p_connected = peer_connected[name] if (peer_connected and name in peer_connected) else peer.connected
            p_virtual_time = (
                peer_virtual_time[name]
                if (peer_virtual_time and name in peer_virtual_time)
                else peer.virtual_time
            )
            trivial = (not p_connected) or (p_virtual_time is False)
            if consistent_ok and trivial:
                p_settled = True
            elif peer_settled is not None and name in peer_settled:
                p_settled = consistent_ok and bool(peer_settled[name])
            else:
                p_settled = standing
            p_standing = consistent_ok and p_settled
            # The read speaks for the peer only if what is kept is what was read (not when the sample was not
            # taken: another incarnation or schema than the one known here). When the Hub omits `snapshot`
            # (`sample is None`) for a disconnected peer or a same-incarnation reconnect before its first live
            # sample, `peer.sample` keeps the last known values and the read still stands for live WS Watch.
            mine = peer.sample
            if sample is None:
                same = mine is None or (
                    not raw_holding
                    and mine.incarnation == peer.incarnation
                    and mine.time_ns <= time.now_ns
                    and (not peer.connected or name in self._awaiting_live_sample)
                )
            else:
                sample_origin = getattr(sample, "origin", None)
                mine_origin = getattr(mine, "origin", None) if mine is not None else None
                mine_positive = type(mine_origin) is int and mine_origin > 0
                if sample_origin is None:
                    origin_ok = not peer.require_sample_origin and not mine_positive
                else:
                    origin_ok = (
                        type(sample_origin) is int
                        and sample_origin >= 0
                        and sample_origin == peer.connection_id
                        and mine_origin == sample_origin
                    )
                same = (
                    mine is not None
                    and origin_ok
                    and (mine.incarnation, mine.sequence) == (sample.incarnation, sample.sequence)
                )
                armed_gen = self._awaiting_live_sample.get(name)
                if same and peer.connected and armed_gen is not None and read_gen >= armed_gen:
                    self._awaiting_live_sample.pop(name, None)
            peer.read = (
                _Read(
                    time.now_ns,
                    p_standing,
                    self._epoch,
                    loop_now,
                    holding=holding,
                    settled=p_settled,
                    time_epoch=time.time_epoch,
                )
                if same
                else None
            )

    def _stands(self, read: _Read | None) -> bool:
        return read_stands(read, self._epoch)

    def _can_promote_for_final_read(self) -> bool:
        return (
            self.state == CONNECTING
            and not self.was_ready
            and self._fatal_reason is None
            and self._lost is None
        )

    async def _ensure_final_read(self, budget_s: float | None = None) -> None:
        """Reads any not-yet-synced peer schemas and the final committed snapshot before closing."""
        try:
            source = self.source
            if self._closed or source is None or self._last_read_ended:
                return
            flush_timeout = min(self.limits.read_timeout_s, 1.0)
            if budget_s is not None:
                flush_timeout = min(flush_timeout, max(0.01, budget_s))
            need_peers = not self.peers or (
                self._final_read_peers_hint > 0 and len(self.peers) < self._final_read_peers_hint
            )
            if self._can_promote_for_final_read():
                read_peers_failed = False
                if need_peers:
                    start_gen = self._connection_gen
                    start_schema = self.schema_version
                    try:
                        known = await source.read_peers(flush_timeout)
                    except SourceError as exc:
                        known = []
                        read_peers_failed = True
                        if self._lost is None and self._fatal_reason is None:
                            cleaned = self._clean(str(exc))
                            if exc.kind == "refused":
                                self._fatal_reason = cleaned
                            else:
                                self._lost = cleaned
                    except Exception:
                        known = []
                        read_peers_failed = True
                    stale = (
                        self._closed
                        or self.source is not source
                        or self._connection_gen != start_gen
                        or self.schema_version != start_schema
                        or self._last_read_ended
                        or self.state in (ENDED, FAILED)
                        or self._fatal_reason is not None
                    )
                    if (
                        not stale
                        and known
                        and (self._can_promote_for_final_read() or self.state == READY)
                    ):
                        missing = [p for p in known if p.name not in self.peers]
                        if missing:
                            self.on_peers(missing, [])
                if (
                    not read_peers_failed
                    and self._can_promote_for_final_read()
                    and not self._closed
                    and self.source is source
                    and (self.peers or self._synced)
                ):
                    # Final-read promotion NEVER publishes initial.ready.
                    self._fail_initial("ended", None, "the run ended before startup catalog completed")
                    self._set_state(READY, None)
            elif self.state == READY and need_peers:
                start_gen = self._connection_gen
                start_schema = self.schema_version
                try:
                    known = await source.read_peers(flush_timeout)
                except Exception:
                    known = []
                stale = (
                    self._closed
                    or self.source is not source
                    or self.state != READY
                    or self._connection_gen != start_gen
                    or self.schema_version != start_schema
                    or self._last_read_ended
                )
                if not stale:
                    missing = [p for p in known if p.name not in self.peers]
                    if missing:
                        self._apply_peers(missing, [], allow_ending_lost=True)
            if not self._closed and self.source is source and self.state == READY:
                if self._schema_timer is not None:
                    self._tell_schema()
                elif self._availability_timer is not None:
                    self._tell_availability()
                if self.peers and not self._last_read_ended:
                    self._news = True
                    await self.refresh(force=True)
                elif not self.peers and not self._last_read_ended:
                    try:
                        answer = await self._call_read_snapshot(source, [], flush_timeout, settle=False)
                    except SourceError:
                        answer = None
                    if (
                        answer is not None
                        and not self._closed
                        and self.source is source
                        and self.state == READY
                        and not self.peers
                        and answer.time.ended
                    ):
                        self._final_snapshot = merge_snapshot_reads_detailed([answer])
                        self._last_read_ended = True
        finally:
            if self._last_read is asyncio.current_task() and not self._last_read_ended:
                self._last_read = None
            if self._lost_at_end and not self._closed and not self._closing:
                self._lost_at_end = False
                self._finish_ended_on_lost()

    def read_last(self) -> None:
        """The simulation has ended, and the source may close soon: reads every peer once more, so that the
        values kept after the run are its last ones (if the source is still there)."""
        if (
            self._last_read is None
            and not self._closed
            and not self._closing
            and self.source is not None
            and (self.state == READY or self._can_promote_for_final_read())
        ):
            self._news = True
            self._last_read = asyncio.create_task(self._ensure_final_read())

    def peer_names(self, watch: Watch) -> list[str]:
        return [peer.name for peer, _ in self._plan(watch)]

    def on_time(self, time: TimeInfo) -> None:
        """News of the time. What a `values` message says comes from a read; the news makes the next one be read
        without waiting. News that it has gone past the time it
        was last read standing at, or has ended, ends `paused` whether or not the next read works: the time does
        not go back, so such news is not older than that read. (News of that very time, not paused, may be older,
        and says nothing.)"""
        with self.batch():
            if self._source_inactive():
                return
            if time == self.time:
                return
            self.time = time
            self._news = True
            if self._last is not None:
                if (
                    time.ended
                    or time.now_ns > self._last[1]
                    or (self._last[2] and time.running)
                    or time.time_epoch > self._last[3]
                ):
                    self._last = None
                    self._epoch += 1
            elif time.ended or not time.paused:
                self._epoch += 1
            if self._settle_key is not None:
                sk_ns, sk_epoch = self._settle_key
                if time.ended:
                    self._clear_settle_quarantine()
                elif not time.paused:
                    if (time.time_epoch, time.now_ns) >= (sk_epoch, sk_ns):
                        self._clear_settle_quarantine()
                elif (time.time_epoch, time.now_ns) > (sk_epoch, sk_ns):
                    self._clear_settle_quarantine()
            if time.ended:
                self._batch_reconcile_peers = None
                self._reconcile_pending_peers = None
                self._cancel_reconcile_rpc()
                self._fail_initial("ended", None, "the simulation has ended")
                self._batch_read_last = True
            elif time.paused and self.state == READY and not self._closed:
                self._batch_wake = True

    def on_launcher_state(
        self,
        paused: bool,
        paused_at_ms: int | None,
        paused_at_ns: int | None = None,
        holding: bool = False,
        time_epoch: int | None = None,
    ) -> None:
        """Synchronously reflects a launcher `state` event so consecutive pause stops never skip on `STANDING_READ_S`."""
        if self._closed or self.state == ENDED:
            return
        if time_epoch is not None:
            known_epochs = [
                e for e in (
                    self._last[3] if self._last is not None else None,
                    self._settle_key[1] if self._settle_key is not None else None,
                    self.time.time_epoch if self.time is not None else None,
                )
                if e is not None
            ]
            if known_epochs and time_epoch < max(known_epochs):
                return
        if paused and (paused_at_ms is not None or paused_at_ns is not None):
            if self._last is not None:
                _, last_now_ns, last_holding, last_time_epoch = self._last
                advanced = (
                    (paused_at_ns is not None and paused_at_ns > last_now_ns)
                    or (paused_at_ns is None and paused_at_ms is not None and paused_at_ms > last_now_ns // NS_PER_MS)
                    or (time_epoch is not None and time_epoch > last_time_epoch)
                    or (last_holding and not holding and (time_epoch is None or time_epoch >= last_time_epoch))
                )
                if advanced:
                    self._last = None
                    self._epoch += 1
                    self._clear_settle_quarantine()
            else:
                self._epoch += 1
            if self._settle_key is not None:
                sk_ns, sk_epoch = self._settle_key
                epoch_advanced = time_epoch is not None and time_epoch > sk_epoch
                time_advanced = (
                    (paused_at_ns is not None and paused_at_ns > sk_ns)
                    or (paused_at_ns is None and paused_at_ms is not None and paused_at_ms > sk_ns // NS_PER_MS)
                )
                if epoch_advanced or time_advanced:
                    self._clear_settle_quarantine()
            self._news = True
            if self.state == READY and self._on_wake is not None:
                self._on_wake()
        elif not paused:
            self.unsettle()

    def unsettle(self) -> None:
        """A command that may end the standstill is on its way (this server passed it on): `paused` is not said
        until the peers are read again, which the next watch that is due does without waiting. (If the launcher
        has not taken the command by then, the read finds it standing where it stood, which is true.)"""
        if self._closed or self.state == ENDED:
            return
        self._last = None
        self._epoch += 1
        self._news = True
        self._clear_settle_quarantine()

    def on_operations(self, operations: list[OperationInfo]) -> None:
        with self.batch():
            if (
                self._closed
                or self.state == FAILED
                or self._fatal_reason is not None
                or (self._had_source and self.source is None)
            ):
                return
            inflight_cap = max(self.limits.operations, 64)
            for op in operations:
                if self._inflight_write_ops is not None:
                    if op.seq not in self._inflight_write_ops:
                        while len(self._inflight_write_ops) >= inflight_cap:
                            del self._inflight_write_ops[next(iter(self._inflight_write_ops))]
                    self._inflight_write_ops[op.seq] = self._merge_operation(
                        self._inflight_write_ops.get(op.seq), op
                    )
                self._process_pending_kept_op(op)
                if self._last_write_op is not None and self._last_write_op[0] == op.seq:
                    self._last_write_op = (op.seq, self._merge_operation(self._last_write_op[1], op))
                prev = self.operations.get(op.seq)
                if prev is not None and prev["done"]:
                    continue
                if prev is None and op.seq <= self._forgotten_max and op.seq not in self._forgotten_open:
                    continue
                entry = self._merge_operation(prev, op)
                if prev == entry:
                    continue
                self._keep_operation(entry)
                self._batch_ops.append({"type": "operation", "run_id": self.run_id, **entry})

    def _merge_operation(self, prev: dict | None, op: OperationInfo) -> dict:
        return merge_operation(prev, op, self._clean)

    def _operation(self, op: OperationInfo) -> dict:
        return self._merge_operation(None, op)

    def _keep_operation(self, entry: dict) -> None:
        self._forgotten_max = record_operation(
            self.operations,
            entry,
            max_operations=self.limits.operations,
            forgotten_open=self._forgotten_open,
            forgotten_max=self._forgotten_max,
        )
        if len(self._operation_writes) > self.limits.operations:
            for stale_seq in [s for s in self._operation_writes if s not in self.operations]:
                del self._operation_writes[stale_seq]

    def on_synced(self) -> None:
        """The source has sent what there is now: the peers, their values, the time."""
        with self.batch():
            if self._source_inactive():
                return
            self._synced = True
            self._had_synced_stream = True
            again = self._since_lost is not None
            if again:  # connected again: a peer that was not told this time is gone
                gone = [name for name in self.peers if name not in self._since_lost]
                self._since_lost = None
                if gone:
                    self.on_peers([], gone)
            self._set_state(READY, None)
            if self.time is not None and self.time.ended:
                self._batch_read_last = True
            if again and (any(not e["done"] for e in self.operations.values()) or self._pending_kept):
                if self._batch_reconcile_peers is None:
                    self._batch_reconcile_peers = False  # what became of the operations while it was not connected

    def on_dropped(self) -> None:
        """The source could not hold every change for this server: the peers and the operations still open are
        read again, and startup catalog correlation is safely invalidated."""
        with self.batch():
            if self._source_inactive():
                return
            self._fail_initial("connection-changed", None, "control stream dropped updates")
            self._batch_reconcile_peers = True

    def _reconcile_pass_stale(self, source: Source | None, start_gen: int) -> bool:
        return (
            source is None
            or self._closing
            or self._source_inactive()
            or self.source is not source
            or self.state != READY
            or self._connection_gen != start_gen
            or (self.time is not None and self.time.ended)
            or self._ending()
        )

    def _cancel_reconcile_rpc(self) -> None:
        if self._reconcile_rpc is not None and not self._reconcile_rpc.done():
            self._reconcile_rpc.cancel()

    def _start_reconcile(self, peers: bool) -> None:
        if self._reconcile_pass_stale(self.source, self._connection_gen):
            return
        self._reconcile_pending_peers = True if (self._reconcile_pending_peers or peers) else False
        if self._reconciling is not None and not self._reconciling.done():
            # Interrupt only an in-flight RPC belonging to an obsolete generation or source so
            # the single runner advances immediately to the active generation without losing work.
            if self._reconcile_active is not None and self._reconcile_active != (self.source, self._connection_gen):
                self._cancel_reconcile_rpc()
            return
        self._reconciling = asyncio.create_task(self._reconcile())

    async def _await_reconcile_rpc(self, coro: Any) -> tuple[bool, Any]:
        rpc = asyncio.create_task(coro)
        self._reconcile_rpc = rpc
        try:
            return False, await rpc
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling() > 0:
                if not rpc.done():
                    rpc.cancel()
                try:
                    await rpc
                except (asyncio.CancelledError, SourceError):
                    pass
                except Exception:
                    log.exception("reconcile RPC failed during cancellation")
                raise
            return True, None
        finally:
            if self._reconcile_rpc is rpc:
                self._reconcile_rpc = None

    async def _reconcile(self) -> None:
        try:
            while self._reconcile_pending_peers is not None:
                peers = self._reconcile_pending_peers
                self._reconcile_pending_peers = None
                source = self.source
                start_gen = self._connection_gen
                if self._reconcile_pass_stale(source, start_gen):
                    continue
                assert source is not None
                timeout = self.limits.read_timeout_s
                start_schema = self.schema_version
                self._reconcile_active = (source, start_gen)
                try:
                    if peers:
                        try:
                            superseded, known = await self._await_reconcile_rpc(source.read_peers(timeout))
                        except SourceError:
                            known = None
                            superseded = False
                        if superseded or self._reconcile_pass_stale(source, start_gen):
                            continue
                        if known is not None and self.schema_version == start_schema:
                            names = {p.name for p in known}
                            self.on_peers(known, [name for name in self.peers if name not in names])
                    pending_seqs = dict.fromkeys(
                        [*(s for s, e in self.operations.items() if not e["done"]), *self._pending_kept]
                    )
                    for seq in pending_seqs:
                        if self._reconcile_pass_stale(source, start_gen):
                            break
                        try:
                            superseded, op = await self._await_reconcile_rpc(source.read_operation(seq, timeout))
                        except SourceError:
                            break
                        if superseded or self._reconcile_pass_stale(source, start_gen):
                            break
                        if op is not None:
                            self.on_operations([op])
                        else:
                            self._pending_kept.pop(seq, None)
                finally:
                    self._reconcile_active = None
        finally:
            self._reconcile_active = None
            self._reconcile_rpc = None

    def _flush_before_end(self) -> None:
        if self._end_flushed or self._on_before_end is None or not self.has_values:
            return
        self._end_flushed = True
        try:
            self._on_before_end(self)
        except Exception:
            log.exception("flushing watched variable values before run end")

    def _unread_reason(self) -> str:
        """Why the variables of a run that ended were never readable: a fatal error, a prior disconnect, or that it ended."""
        if self._fatal_reason:
            return self._fatal_reason
        if self._lost:
            return self._lost + " until the run ended"
        return "the run ended before the variables were read"

    def _finish_ended_on_lost(self) -> None:
        self._fail_initial("ended", None, self._lost or self._fatal_reason or "the run has ended")
        if self.was_ready:
            if self._batch_depth > 0:
                self._capture_pre_end_schema()
                for peer in self.peers.values():
                    peer.connected = False
                self._set_state(ENDED, None, tell=False)
                self._batch_flush_before_end = True
                self._batch_schema_now = True
            else:
                if self._schema_timer is not None:
                    self._tell_schema()
                elif self._availability_timer is not None:
                    self._tell_availability()
                self._capture_pre_end_schema()
                for peer in self.peers.values():
                    peer.connected = False
                self._set_state(ENDED, None, tell=False)
                self._flush_before_end()
                self._tell_schema()
        else:
            self._set_state(FAILED, self._unread_reason())

    def on_lost(self, reason: str, fatal: bool) -> None:
        """The connection to the source ended. The source connects again by itself unless fatal."""
        with self.batch():
            if self._source_inactive():
                return
            self._synced = False
            self._epoch += 1
            self._connection_gen += 1
            self._batch_reconcile_peers = None
            self._reconcile_pending_peers = None
            self._cancel_reconcile_rpc()
            self._since_lost = set()
            ending = (self.time is not None and self.time.ended) or self._ending() or self._closing
            if ending:
                self._capture_pre_end_schema()
            for peer in self.peers.values():
                peer.connected = False
            if ending:
                self._fail_initial("ended", None, reason)
            elif fatal or self._had_synced_stream or self._initial_catalog is not None:
                self._fail_initial("connection-changed", None, reason)
            else:
                # Initial pre-sync transient reconnect before StartCatalog: stay pending and clear pre-sync
                # peers and connection observations so the fresh Watch stream establishes startup state cleanly
                # without stale Stream 1 peers occupying `limits.peers` slots.
                if not self.was_ready:
                    self.peers.clear()
                    self._seen.clear()
                    self.peers_omitted = 0
                    self.variables_omitted = 0
                    self._too_large.clear()
                    self._awaiting_live_sample.clear()
                    self._unsettled_attempts.clear()
                    self._quarantined_peers.clear()
                else:
                    for peer in self.peers.values():
                        peer.connection_id = 0
                self._max_conn_seen.clear()
                self._dead_conn_max.clear()
                self._peer_limit_omitted.clear()
            if fatal and not self.was_ready:
                cleaned = self._clean(reason)
                if self._fatal_reason is None:
                    self._fatal_reason = cleaned
                if self._lost is None:
                    self._lost = cleaned
                if self._closing:
                    return
                self._set_state(FAILED, self._fatal_reason)
                return
            if ending:
                self._ending_lost = True
                if not self.was_ready and self._lost is None:
                    self._lost = self._clean(reason)
                if self._closing:
                    return
                if self._last_read is not None and not self._last_read.done():
                    self._lost_at_end = True
                    return
                self._finish_ended_on_lost()
            elif fatal:
                self._set_state(FAILED, reason)
            else:
                self._lost = self._clean(reason)
                self._set_state(CONNECTING, reason + ": connecting again")

    # ------------------------------------------------------------ the end of the run

    @staticmethod
    def _consume_task_exception(task: asyncio.Task) -> None:
        if task.cancelled():
            return
        exc = task.exception()
        if isinstance(exc, Exception):
            log.exception("background variables task failed during close", exc_info=exc)

    @classmethod
    async def _await_bounded(
        cls,
        coro_or_task: Any,
        timeout_s: float,
        *,
        cancelled_tasks: list[asyncio.Task] | None = None,
    ) -> bool:
        task = coro_or_task if isinstance(coro_or_task, asyncio.Task) else asyncio.create_task(coro_or_task)
        try:
            done, _ = await asyncio.wait((task,), timeout=max(0.0, timeout_s))
        except asyncio.CancelledError:
            if not task.done():
                task.cancel()
                task.add_done_callback(cls._consume_task_exception)
            raise
        if not done:
            task.cancel()
            if cancelled_tasks is not None:
                cancelled_tasks.append(task)
            else:
                task.add_done_callback(cls._consume_task_exception)
            return False
        if task.cancelled():
            return True
        exc = task.exception()
        if exc is not None:
            raise exc
        return True

    @classmethod
    async def _drain_cancelled(cls, tasks: list[asyncio.Task], timeout_s: float) -> None:
        live: list[asyncio.Task] = []
        for task in tasks:
            if task.done():
                cls._consume_task_exception(task)
            else:
                live.append(task)
        if not live:
            return
        try:
            done, pending = await asyncio.wait(live, timeout=max(0.0, timeout_s))
        except asyncio.CancelledError:
            for task in live:
                if not task.done():
                    task.add_done_callback(cls._consume_task_exception)
            raise
        for task in done:
            if task.cancelled():
                continue
            exc = task.exception()
            if isinstance(exc, Exception):
                log.exception("background variables task failed during close", exc_info=exc)
            elif exc is not None:
                raise exc
        if pending:
            log.warning("%d cancelled variables task(s) did not exit within %.2fs", len(pending), max(0.0, timeout_s))
            for task in pending:
                task.add_done_callback(cls._consume_task_exception)

    def _finalize_close(self, *, want_final_read: bool, end_reason: str | None = None) -> None:
        if self._finalized:
            return
        self._finalized = True
        if want_final_read and not self._closed and self.state == READY:
            if self._schema_timer is not None:
                self._tell_schema()
            elif self._availability_timer is not None:
                self._tell_availability()
        self._closed = True
        self._pending_kept.clear()
        self._last_write_op = None
        self._lost_at_end = False
        self._reconcile_pending_peers = None
        if self._schema_timer is not None:
            self._schema_timer.cancel()
            self._schema_timer = None
        if self._availability_timer is not None:
            self._availability_timer.cancel()
            self._availability_timer = None
        open_ones = [e for e in self.operations.values() if not e["done"]]
        for entry in open_ones:
            closed = close_open_operation(entry)
            self.operations[entry["seq"]] = closed
            self._emit([{"type": "operation", "run_id": self.run_id, **closed}])
        for seq in sorted(self._forgotten_open):  # open ones that were forgotten: their end, without the peers
            self._emit([{"type": "operation", "run_id": self.run_id, "seq": seq, "state": "unknown",
                         "done": True, "peers": {}}])
        self._forgotten_open.clear()
        if not self._end_flushed:
            self._epoch += 1
            self.state_version += 1
        before = self.summary()
        self._capture_pre_end_schema()
        for peer in self.peers.values():
            peer.connected = False
        self._fail_initial("ended", None, end_reason or self.reason or self._fatal_reason or "the run has ended")
        if self.was_ready:
            lost = self.state not in (READY, ENDED)
            self._set_state(ENDED, "the connection to the run's control server was lost before the run ended: the "
                                   "values may be older than its end" if lost else None, tell=False)
        elif self.state == FAILED:
            pass  # it stays what went wrong
        elif self.source is None:
            self._set_state(
                FAILED,
                self.reason or self._fatal_reason or end_reason or "the run ended before its control server started",
                tell=False,
            )
        else:
            self._set_state(FAILED, self._unread_reason(), tell=False)
        self._flush_before_end()
        after = self.summary()
        if open_ones or self._availability_changed or self._schema_pending or after != before:
            self._tell_schema()  # with the availability not told yet
        else:
            self._pending_pre_end_schema = None

    async def close(self, *, end_reason: str | None = None) -> None:
        """The run is over: the source is closed, the operations still open get their end, the last state is
        told. The last values stay (a watch still gets them once)."""
        if self._closed or self._closing:
            return
        self._closing = True
        partial, self._closing_source = self._closing_source, None
        if partial is not None and not partial.done():
            await self._await_bounded(partial, CLOSE_PARTIAL_S)
        current = asyncio.current_task()
        loop = asyncio.get_running_loop()
        flush_budget = min(max(self.limits.read_timeout_s, 0.05), 1.0)
        deadline = loop.time() + flush_budget

        self._reconcile_pending_peers = None
        reconciling, self._reconciling = self._reconciling, None
        cancelled_tasks: list[asyncio.Task] = []
        if reconciling is not None and reconciling is not current and not reconciling.done():
            reconciling.cancel()
            cancelled_tasks.append(reconciling)

        last_read, self._last_read = self._last_read, None
        want_final_read = (
            last_read is not None
            or (self.time is not None and self.time.ended)
            or self._ending()
        )
        source_close_started = False
        try:
            if last_read is not None and last_read is not current:
                try:
                    await self._await_bounded(
                        last_read,
                        deadline - loop.time(),
                        cancelled_tasks=cancelled_tasks,
                    )
                except asyncio.CancelledError:
                    if current is not None and current.cancelling() > 0:
                        raise
                except Exception:
                    log.exception("final variables read failed during close")
            elif (
                last_read is None
                and want_final_read
                and not self._last_read_ended
                and self.source is not None
                and (self.state == READY or self._can_promote_for_final_read())
            ):
                remaining = max(0.0, deadline - loop.time())
                final_task = asyncio.create_task(self._ensure_final_read(remaining))
                try:
                    await self._await_bounded(
                        final_task,
                        remaining,
                        cancelled_tasks=cancelled_tasks,
                    )
                except asyncio.CancelledError:
                    if current is not None and current.cancelling() > 0:
                        raise
                except Exception:
                    log.exception("final variables snapshot drain failed during close")

            if want_final_read and self.state == READY:
                if self._schema_timer is not None:
                    self._tell_schema()
                elif self._availability_timer is not None:
                    self._tell_availability()

            self._closed = True
            self._lost_at_end = False
            if self._schema_timer is not None:
                self._schema_timer.cancel()
                self._schema_timer = None
            if self._availability_timer is not None:
                self._availability_timer.cancel()
                self._availability_timer = None

            cleanup_deadline = loop.time() + min(flush_budget, 0.5)
            if self.source is not None:
                source_close_started = True
                try:
                    if not await self._await_bounded(self.source.close(), cleanup_deadline - loop.time()):
                        log.warning("closing the variables source timed out")
                except asyncio.CancelledError:
                    if current is not None and current.cancelling() > 0:
                        raise
                except Exception:
                    log.exception("closing the source of the variables")
            if cancelled_tasks:
                await self._drain_cancelled(cancelled_tasks, cleanup_deadline - loop.time())
        finally:
            if self.source is not None and not source_close_started:
                try:
                    bg_close = asyncio.create_task(self.source.close())
                    bg_close.add_done_callback(self._consume_task_exception)
                except Exception:
                    log.exception("scheduling background close of variables source")
            self._finalize_close(want_final_read=want_final_read, end_reason=end_reason)

    # ------------------------------------------------------------ values for a watch

    def stamp(self, watch: Watch) -> object:
        """Changes when a `values` message for the watch would differ from the last one."""
        plan = self._plan(watch)
        return (self.run_id, self.state_version, self._epoch, self._moment(plan), sum(peer.version for peer, _ in plan))

    def _moment(self, plan: list[tuple[_Peer, list[str] | None]]) -> tuple[bool, int | None, int | None, int | None, bool]:
        """(`paused`, `sim_ms`, `sim_ns`, `time_epoch`, `holding`) of a message with these peers."""
        return compute_watch_moment(plan, state=self.state, epoch=self._epoch)

    def _plan(self, watch: Watch) -> list[tuple[_Peer, list[str] | None]]:
        return plan_watch(watch, run_id=self.run_id, schema_version=self.schema_version, peers=self.peers)

    def values_message(self, watch: Watch) -> dict:
        """The watch's variables as they are now, with the time they belong to. No await: one moment."""
        return build_values_message(
            watch,
            run_id=self.run_id,
            schema_version=self.schema_version,
            state_version=self.state_version,
            state=self.state,
            epoch=self._epoch,
            time=self.time,
            peers=self.peers,
        )

    def snapshot_payload(
        self,
        *,
        instance: str,
        run_state: str,
        peer_names: list[str] | None = None,
        ended_sim_ms: int | None = None,
        snapshot: MergedSnapshot | None = None,
        local_pause: tuple[int | None, int | None, bool] | None = None,
    ) -> dict:
        """Projects an authoritative `MergedSnapshot` (active paused) or frozen ended state into `RunSnapshotResponse`."""
        effective_snapshot = (
            snapshot
            if snapshot is not None
            else (self._final_snapshot if run_state == "ended" else None)
        )
        return build_run_snapshot_payload(
            instance=instance,
            run_id=self.run_id,
            run_state=run_state,
            peers=self.peers,
            peer_names=peer_names,
            watch_time=self.time,
            ended_sim_ms=ended_sim_ms,
            reason=self.reason,
            snapshot=effective_snapshot,
            local_pause=local_pause,
        )

    # ------------------------------------------------------------ writes

    def check_write(
        self,
        body: dict,
    ) -> tuple[list[tuple[str, str, object]], dict[str, tuple[str, int]], int | None, str]:
        """The body of POST api/write as what the source is given: (writes, targets, at in ns or None, late).
        Rejected with what is wrong and what to send."""
        return validate_write_payload(
            body,
            limits=self.limits,
            state=self.state,
            reason=self.reason,
            source_present=self.source is not None,
            peers=self.peers,
            seen_peers=set(self._seen) | set(self._max_conn_seen),
        )

    async def write(self, writes: list[tuple[str, str, object]], at_ns: int | None, late: str,
                    *, targets: Mapping[str, tuple[str, int]],
                    on_wrote: Callable[[int], None] | None = None,
                    on_unknown_write: Callable[[], None] | None = None,
                    before_dispatch: Callable[[], None] | None = None,
                    timeout_s: float | None = None,
                    deadline: float | None = None) -> int:
        """Gives the source the write and waits until every target has left `sent` (`wait_queued`); returns the
        operation's number. `source.write` runs one at a time in the order asked so operation numbers follow FIFO
        arrival order; `wait_queued` runs outside `_writing` so one slow or hung ECU never blocks other ECUs.
        When `before_dispatch` is given, it runs synchronously right before `source.write` while `_writing` is held;
        if it raises, `source.write` is not called and both locks are released."""
        if self._write_slots.locked():
            raise Rejected(503, "write-busy", f"{self.limits.writes_waiting} writes are already waiting for the "
                                              "control server: wait for their answers, then write again")
        loop = asyncio.get_running_loop()
        if deadline is not None:
            effective_deadline = deadline
            budget = self.limits.write_timeout_s if timeout_s is None else timeout_s
        elif timeout_s is not None:
            budget = timeout_s
            effective_deadline = loop.time() + timeout_s
        else:
            budget = self.limits.write_timeout_s
            effective_deadline = loop.time() + budget
        async with self._write_slots:
            waited_for_lock = self._writing.locked()
            if not waited_for_lock and (self._closed or self._closing or self.state != READY or self.source is None):
                raise Rejected(409, "variables-not-ready", "the variables cannot be written any more (the run has "
                                                           "ended, or the connection to its control server is lost)")
            try:
                remaining_for_lock = effective_deadline - loop.time()
                if not math.isfinite(remaining_for_lock) or remaining_for_lock <= 0:
                    raise TimeoutError
                async with asyncio.timeout(remaining_for_lock):
                    await self._writing.acquire()
            except TimeoutError:
                if waited_for_lock:
                    raise Rejected(503, "write-busy", f"an earlier write has waited for the control server for more "
                                                      f"than {budget:g} s: this one was not sent") from None
                raise Rejected(504, "write-timeout",
                               f"the write timed out after {budget:g} s before dispatch (it was not sent)") from None
            try:
                source = self.source
                if self._closed or self._closing or self.state != READY or source is None:
                    raise Rejected(409, "variables-not-ready", "the variables cannot be written any more (the run has "
                                                               "ended, or the connection to its control server is lost)")
                remaining = effective_deadline - loop.time()
                if not math.isfinite(remaining) or remaining <= 0:
                    if waited_for_lock:
                        raise Rejected(503, "write-busy", f"an earlier write has waited for the control server for more "
                                                          f"than {budget:g} s: this one was not sent")
                    raise Rejected(504, "write-timeout",
                                   f"the write timed out after {budget:g} s before dispatch (it was not sent)")
                if before_dispatch is not None:
                    before_dispatch()
                remaining = effective_deadline - loop.time()
                if not math.isfinite(remaining) or remaining <= 0:
                    raise Rejected(504, "write-timeout",
                                   f"the write timed out after {budget:g} s before dispatch (it was not sent)")
                # Keep the guard independent of bounded operation history.
                # Remember unique targets, never values or individual commands.
                if not self.requires_step0:
                    for peer, name, _ in writes:
                        key = (peer, name)
                        if key in self._written_inputs:
                            continue
                        current = self.peers.get(peer)
                        meta = current.index.get(name) if current else None
                        if (not meta or meta.get("role") == "parameter"
                                or len(self._written_inputs) >= self.limits.variables):
                            self.requires_step0 = True
                            break
                        self._written_inputs.add(key)
                pending_targets: dict[str, _PendingKeptTarget] = {}
                for write_order, (peer_name, var_name, value) in enumerate(writes):
                    target_inc, target_conn = targets.get(peer_name, ("", 0))
                    current_peer = self.peers.get(peer_name)
                    meta = (
                        current_peer.index.get(var_name)
                        if current_peer is not None and current_peer.incarnation == target_inc
                        else None
                    )
                    if meta is not None:
                        var_type = str(meta["type"])
                        role = str(meta["role"])
                        raw_enum = meta.get("enum")
                        enum_items = (
                            tuple((i["name"], i["value"]) for i in raw_enum)
                            if var_type == "enum" and isinstance(raw_enum, list)
                            else None
                        )
                    else:
                        var_type, role, enum_items = "", "", None
                    pending_target = pending_targets.get(peer_name)
                    if pending_target is None:
                        pending_target = _PendingKeptTarget(target_inc, target_conn, [])
                        pending_targets[peer_name] = pending_target
                    pending_target.items.append(
                        _PendingKeptItem(write_order, var_name, value, var_type, role, enum_items)
                    )
                unknown_recorded = False

                def _record_unknown_once() -> None:
                    nonlocal unknown_recorded
                    if not unknown_recorded and on_unknown_write is not None:
                        unknown_recorded = True
                        on_unknown_write()

                self._inflight_write_ops = {}
                try:
                    try:
                        seq = await source.write(writes, at_ns, late, remaining, targets=targets)
                    except asyncio.CancelledError:
                        if getattr(source, "_write_dispatched", True):
                            _record_unknown_once()
                        raise
                    except SourceError as e:
                        dispatched = getattr(e, "dispatched", True)
                        if e.kind == "unsent-timeout" or (e.kind == "timeout" and not dispatched):
                            raise Rejected(
                                504,
                                "write-timeout",
                                f"the write timed out after {budget:g} s before dispatch (it was not sent)",
                            ) from None
                        if e.kind == "unsent-unavailable" or (e.kind == "unavailable" and not dispatched):
                            raise Rejected(
                                502,
                                "write-failed",
                                f"the write was not sent: {self._clean(str(e))}",
                            ) from None
                        if e.kind == "timeout":
                            _record_unknown_once()
                            raise Rejected(504, "write-timeout",
                                           f"the control server did not answer the write in {budget:g} s: it may or may "
                                           "not have been taken (it is not sent again)") from None
                        if e.kind == "refused":
                            raise Rejected(400, "write-refused",
                                           f"the control server refused the write: {self._clean(str(e))}") from None
                        if e.kind == "unsupported-server":
                            raise Rejected(
                                409,
                                "launcher-unsupported",
                                f"the control server does not support target-bound writes: {self._clean(str(e))}",
                            ) from None
                        _record_unknown_once()
                        raise Rejected(502, "write-failed", f"the write did not reach the control server: "
                                                            f"{self._clean(str(e))}") from None
                    self._operation_writes[seq] = list(writes)
                    self._pending_kept[seq] = pending_targets
                    inflight_op = self._inflight_write_ops.get(seq) if self._inflight_write_ops is not None else None
                    reply_op = getattr(source, "_last_write_operation", None)
                    if isinstance(reply_op, OperationInfo) and reply_op.seq == seq:
                        inflight_op = self._merge_operation(inflight_op, reply_op)
                    existing = self.operations.get(seq)
                    observed = inflight_op if inflight_op is not None else existing
                    if observed is not None:
                        self._last_write_op = (seq, observed)
                        self._process_pending_kept_states(
                            seq,
                            {p: info["state"] for p, info in observed["peers"].items()},
                            done=bool(observed["done"]),
                        )
                    if self._closed or self._closing:
                        self._pending_kept.pop(seq, None)
                        # taken while the run ended: close() has given the open ones their end already, so this one gets
                        # it here without calling wait_queued (a screen that waits for its write is told none will come)
                        if observed is not None and observed["done"]:
                            if existing != observed:
                                if not (
                                    seq not in self.operations
                                    and (len(self.operations) >= self.limits.operations or seq <= self._forgotten_max)
                                ):
                                    self._keep_operation(observed)
                                if existing is not None or seq > self._forgotten_max:
                                    self._emit([{"type": "operation", "run_id": self.run_id, **observed}])
                        elif existing is None or not existing["done"]:
                            entry = build_closed_write_operation(seq, observed, writes)
                            self._last_write_op = (seq, entry)
                            if not (
                                seq not in self.operations
                                and (len(self.operations) >= self.limits.operations or seq <= self._forgotten_max)
                            ):
                                self._keep_operation(entry)
                            self._emit([{"type": "operation", "run_id": self.run_id, **entry}])
                        if on_wrote is not None:
                            on_wrote(seq)
                        if effective_deadline - loop.time() <= 0:
                            current_op = self.operation_for_write(seq)
                            state = current_op["state"] if current_op is not None else "unknown"
                            raise Rejected(
                                504,
                                "write-timeout",
                                f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                                "still take effect (it is not sent again)",
                                {"operation": seq, "state": state},
                            )
                        return seq
                    if seq not in self.operations:
                        if observed is not None:
                            if not (
                                observed["done"]
                                and (len(self.operations) >= self.limits.operations or seq <= self._forgotten_max)
                            ):
                                self._keep_operation(observed)
                        else:
                            entry = build_sent_operation(seq, writes)
                            self._keep_operation(entry)
                            self._emit([{"type": "operation", "run_id": self.run_id, **entry}])
                    if on_wrote is not None:
                        on_wrote(seq)
                finally:
                    self._inflight_write_ops = None
            finally:
                self._writing.release()

            def _post_write_detail() -> dict[str, object]:
                current_op = self.operation_for_write(seq)
                state = current_op["state"] if current_op is not None else "sent"
                return {"operation": seq, "state": state}

            remaining = effective_deadline - loop.time()
            if not math.isfinite(remaining) or remaining <= 0:
                raise Rejected(
                    504,
                    "write-timeout",
                    f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                    "still take effect (it is not sent again)",
                    _post_write_detail(),
                )
            if self._closed or self._closing:
                raise Rejected(
                    502,
                    "write-failed",
                    f"the run closed while waiting for the ECUs to queue the write (operation {seq})",
                    _post_write_detail(),
                )
            if self._operation_confirmed(seq):
                return seq
            try:
                op = await source.wait_queued(seq, remaining)
            except SourceError as e:
                if effective_deadline - loop.time() <= 0:
                    raise Rejected(
                        504,
                        "write-timeout",
                        f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                        "still take effect (it is not sent again)",
                        _post_write_detail(),
                    ) from None
                if self._closed or self._closing:
                    if e.kind == "timeout":
                        raise Rejected(
                            504,
                            "write-timeout",
                            f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                            "still take effect (it is not sent again)",
                            _post_write_detail(),
                        ) from None
                    raise Rejected(
                        502,
                        "write-failed",
                        f"waiting for the ECUs to queue the write (operation {seq}) failed: "
                        f"{self._clean(str(e))}",
                        _post_write_detail(),
                    ) from None
                if self._operation_confirmed(seq):
                    return seq
                if e.kind == "timeout":
                    raise Rejected(
                        504,
                        "write-timeout",
                        f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                        "still take effect (it is not sent again)",
                        _post_write_detail(),
                    ) from None
                raise Rejected(
                    502,
                    "write-failed",
                    f"waiting for the ECUs to queue the write (operation {seq}) failed: "
                    f"{self._clean(str(e))}",
                    _post_write_detail(),
                ) from None
            if op is not None and not self._closed:
                self.on_operations([op])
                if seq not in self.operations:
                    prev_last = (
                        self._last_write_op[1]
                        if self._last_write_op is not None and self._last_write_op[0] == seq
                        else None
                    )
                    self._last_write_op = (seq, self._merge_operation(prev_last, op))
            if effective_deadline - loop.time() <= 0:
                raise Rejected(
                    504,
                    "write-timeout",
                    f"the ECUs did not queue the write (operation {seq}) in {budget:g} s: it may "
                    "still take effect (it is not sent again)",
                    _post_write_detail(),
                )
            if self._closed or self._closing:
                raise Rejected(
                    502,
                    "write-failed",
                    f"the run closed while waiting for the ECUs to queue the write (operation {seq})",
                    _post_write_detail(),
                )
            if op is not None or self._operation_confirmed(seq):
                return seq
            raise Rejected(
                502,
                "write-failed",
                f"the control server no longer has operation {seq} before it was queued",
                _post_write_detail(),
            )

    def _operation_confirmed(self, seq: int) -> bool:
        if operation_confirmed(
            self.operations,
            seq,
            forgotten_max=self._forgotten_max,
            forgotten_open=self._forgotten_open,
        ):
            return True
        if self._last_write_op is not None and self._last_write_op[0] == seq:
            op = self._last_write_op[1]
            return bool(op["done"] or op["state"] != "sent")
        return False
