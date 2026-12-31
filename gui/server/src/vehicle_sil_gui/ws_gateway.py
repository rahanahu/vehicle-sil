"""WebSocket gateway: connection pools, auth/eviction, replay snapshots, watch scheduling, and Hub ownership.

Owns:
- `Hub` instance (broadcast/per-client queues)
- `_sockets`, `_unauthenticated`, `_authenticated`, `_evicting`
- `_watching`, `_ticker`, `_tick_now`
- Clean awaited shutdown of `_ticker`, `_evicting`, and open WebSocket connections

Does not import `ConfigService`, `ServeRuntime`, or `server`.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from aiohttp import WSCloseCode, WSMsgType, web

from . import __version__, process
from .can_trace import CAN_LIMITS, CanLimits, CanTraceStore, CanWatch, check_can_watch
from .contracts import PROTOCOL, SERVER_FEATURES, error_payload
from .hub import CLOSE, RESYNC, Client, Hub, Outgoing, encode
from .run_manager import SOCKETS_CLOSE_S, RunManager
from .variables import Limits as VariableLimits, Rejected, Variables, Watch, check_watch

if TYPE_CHECKING:
    from .can_monitor import CanMonitorManager

MAX_WS_MESSAGE = 256 * 1024  # a watch that names many variables
MAX_SOCKETS = 32  # authenticated WebSocket connections
MAX_UNAUTHENTICATED = 16  # connections waiting for their auth; when full, the oldest is closed for a new one
AUTH_TIMEOUT_S = 5
WS_CLOSE_TIMEOUT_S = 2  # waiting for the screen's answer to a close
MAX_READ_BACKOFF_S = 0.05  # bound read_again backoff so settle waits never stall follow-up reads

log = logging.getLogger("vehicle_sil_gui")


def same_secret(given: str, token: str) -> bool:
    """Constant time. surrogatepass: whatever the client sent (a header that is not UTF-8, a lone surrogate in
    JSON) is compared, never an error."""
    return hmac.compare_digest(given.encode("utf-8", "surrogatepass"), token.encode("utf-8", "surrogatepass"))


def count_or_none(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


@dataclass(eq=False)
class Connection:
    """An authenticated screen: its queue and its watches (by the id the screen gave them)."""
    client: Client
    watches: dict[int, Watch] = field(default_factory=dict)
    can_watch: CanWatch | None = None


class WsGateway:
    """Owns the WebSocket upgrade lifecycle, Hub fan-out, replay snapshots, and variable/CAN watch schedulers."""

    def __init__(
        self,
        runs: RunManager,
        *,
        can_monitor: CanMonitorManager | None = None,
        auth: bool = True,
        token: str = "",
        variable_limits: VariableLimits | None = None,
        can_limits: CanLimits | None = None,
    ):
        self._runs = runs
        self._can_monitor = can_monitor
        self._auth = auth
        self._token = token
        self._variable_limits = variable_limits or VariableLimits()
        self._can_limits = can_limits or CAN_LIMITS
        self.hub = Hub(self.snapshot, next_stream_seq=runs.next_stream_seq)
        self._sockets: dict[web.WebSocketResponse, web.BaseRequest] = {}
        self._unauthenticated: dict[web.WebSocketResponse, None] = {}  # oldest first
        self._authenticated: set[web.WebSocketResponse] = set()
        self._evicting: set[asyncio.Task] = set()
        self._watching: dict[Watch, Client] = {}  # every watch of every connection, with its connection's queue
        self._ticker: asyncio.Task | None = None
        self._tick_now = asyncio.Event()
        self._wake_urgent = False
        self._can_watching: dict[CanWatch, Client] = {}
        self._can_ticker: asyncio.Task | None = None
        self._can_tick_now = asyncio.Event()

    def wake_watches(self) -> None:
        """Marks every active watch due immediately (called when variable state, schema, or paused time changes)."""
        if self._watching:
            now = time.monotonic()
            for watch in self._watching:
                watch.due = now
            self._wake_urgent = True
            self._tick_now.set()

    def flush_watches(self, variables: Variables) -> None:
        """Synchronously queues final `values` frames on every active watch before `variables(state='ended')`."""
        if not variables.has_values or not self._watching:
            return
        run_id = variables.run_id
        flushed_availability = False
        for watch, client in list(self._watching.items()):
            try:
                if watch.cancelled or client not in self.hub.clients:
                    continue
                if client.items and (client.items[0] is RESYNC or client.items[-1] is CLOSE):
                    continue
                knows_run = (
                    client.variables_of == run_id
                    or any(isinstance(it, Outgoing) and it.variables_of == run_id for it in client.items)
                )
                if not knows_run:
                    continue
                client.drop_deferred(watch)
                if variables.stamp(watch) != watch.sent:
                    if not flushed_availability:
                        flushed_availability = True
                        variables.flush_pending_availability()
                        if client.items and (client.items[0] is RESYNC or client.items[-1] is CLOSE):
                            continue
                    msg = Outgoing(variables.values_message(watch))
                    client.put(msg)
            except Exception:
                log.exception("flushing final watched variable values for watch %s", getattr(watch, "id", "?"))

    def wake_can(self) -> None:
        """Wakes the opt-in CAN watch scheduler when new frames, drops, or status arrive."""
        if self._can_watching:
            self._can_tick_now.set()

    def active_can_source(self) -> tuple[str, CanTraceStore, bool] | None:
        """Selects the active CAN trace source: `(source_id, store, is_external_monitor)` or `None`.

        Uses the standalone external monitor when active or more recently started than `runs.session`;
        otherwise falls back to `runs.session`.
        """
        mon = self._can_monitor.current if self._can_monitor is not None else None
        sess = self._runs.session
        if mon is not None and mon.is_active:
            return mon.id, mon.store, True
        if sess is not None and sess.state == "running":
            return sess.id, sess.can_trace, False
        if mon is not None and sess is not None:
            if mon.started_order >= sess.started_order:
                return mon.id, mon.store, True
            return sess.id, sess.can_trace, False
        if mon is not None:
            return mon.id, mon.store, True
        if sess is not None:
            return sess.id, sess.can_trace, False
        return None

    def snapshot(self, run_id: str | None, after_stream_seq: int | None) -> list[dict]:
        s = self._runs.session
        sseq = self._runs.stream_seq
        source = self.active_can_source()
        can_monitor_summary = (
            self._can_monitor.summary()
            if (self._can_monitor is not None and source is not None and source[2])
            else None
        )
        hello = {
            "type": "hello", "vehicle_sil_gui": PROTOCOL, "version": __version__,
            "instance": self._runs.instance, "stream_seq": sseq,
            "session": self._runs.session_summary(s),
            "allowed": self._runs.allowed(s), "replay": None,
            "runtime": self._runs.runtime.status(),
            "can_monitor": can_monitor_summary,
            "timelines": self._runs.timelines.summaries(),
            "features": list(SERVER_FEATURES),
        }
        if s is None:
            return [hello, {"type": "synced", "stream_seq": sseq, "run_id": None, "last_seq": None}]
        start = after_stream_seq if (run_id == s.id and after_stream_seq is not None) else None
        hello["replay"] = {"after_stream_seq": start}
        dropped, events = s.replay(start)
        return [hello, *([dropped] if dropped else []), *events,
                {"type": "synced", "stream_seq": sseq, "run_id": s.id, "last_seq": s.last_seq}]

    async def handle_ws(self, request: web.Request) -> web.StreamResponse:
        if self._runs.closing:
            return web.json_response(error_payload("shutting-down", "the GUI server is stopping"), status=503)
        if len(self._authenticated) >= MAX_SOCKETS:
            return web.json_response(
                error_payload("too-many-connections", "too many screens are connected: close some tabs"),
                status=503,
            )
        if self._auth and len(self._unauthenticated) >= MAX_UNAUTHENTICATED:
            # The oldest connection that has not sent its auth makes room: a process without the token that
            # opens connections cannot keep the screen out, only make it try again.
            oldest = next(iter(self._unauthenticated))
            del self._unauthenticated[oldest]
            task = asyncio.create_task(self._make_room(oldest))
            self._evicting.add(task)
            task.add_done_callback(self._evicting.discard)
        ws = web.WebSocketResponse(max_msg_size=MAX_WS_MESSAGE, heartbeat=30, timeout=WS_CLOSE_TIMEOUT_S)
        self._sockets[ws] = request  # counted from here, before the handshake's first await
        if self._auth:
            self._unauthenticated[ws] = None
        else:
            self._authenticated.add(ws)
        try:
            await ws.prepare(request)
            await self._talk(ws)
        finally:
            self._sockets.pop(ws, None)
            self._unauthenticated.pop(ws, None)
            self._authenticated.discard(ws)
        return ws

    async def shutdown(self) -> None:
        """Closes Hub queues, cancels and awaits background watch/eviction tasks, and closes all WS sockets."""
        self.hub.close_all()
        bg_tasks: list[asyncio.Task] = []
        if self._ticker is not None:
            ticker, self._ticker = self._ticker, None
            ticker.cancel()
            bg_tasks.append(ticker)
        if self._can_ticker is not None:
            can_ticker, self._can_ticker = self._can_ticker, None
            can_ticker.cancel()
            bg_tasks.append(can_ticker)
        for task in list(self._evicting):
            task.cancel()
            bg_tasks.append(task)
        if bg_tasks:
            results = await asyncio.gather(*bg_tasks, return_exceptions=True)
            for res in results:
                if isinstance(res, asyncio.CancelledError):
                    continue
                if isinstance(res, Exception):
                    log.exception("background server task failed during shutdown", exc_info=res)
                elif isinstance(res, BaseException):
                    raise res
        await self._close_sockets()

    async def _close_sockets(self) -> None:
        sockets = dict(self._sockets)
        if not sockets:
            return
        closing = [asyncio.create_task(ws.close(code=WSCloseCode.GOING_AWAY, message=b"server stopping"))
                   for ws in sockets]
        await asyncio.wait(closing, timeout=SOCKETS_CLOSE_S)
        for task in closing:
            task.cancel()
        await asyncio.gather(*closing, return_exceptions=True)
        for ws, request in sockets.items():
            if not ws.closed and request.transport is not None:
                request.transport.abort()

    @staticmethod
    async def _make_room(ws: web.WebSocketResponse) -> None:
        try:
            await ws.close(code=WSCloseCode.TRY_AGAIN_LATER, message=b"too-many-unauthenticated")
        except Exception:  # not prepared yet: _talk closes it when it is
            pass

    async def _authenticate(self, ws: web.WebSocketResponse) -> tuple[bool, str | None, int | None]:
        """Performs the initial auth frame exchange; returns (ok, replay_run_id, replay_after_stream_seq)."""
        if ws not in self._unauthenticated:  # it made room for a newer one during its handshake
            await ws.close(code=WSCloseCode.TRY_AGAIN_LATER, message=b"too-many-unauthenticated")
            return False, None, None
        try:
            async with asyncio.timeout(AUTH_TIMEOUT_S):
                msg = await ws.receive()
        except TimeoutError:
            await ws.close(code=4401, message=b"auth-timeout")
            return False, None, None
        if self._runs.closing or ws.closed or ws not in self._unauthenticated or \
                msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED, WSMsgType.ERROR):
            return False, None, None
        auth = None
        if msg.type == WSMsgType.TEXT:
            try:
                auth = json.loads(msg.data)
            except (ValueError, RecursionError):
                pass
        if not (isinstance(auth, dict) and auth.get("type") == "auth" and isinstance(auth.get("token"), str)
                and same_secret(auth["token"], self._token)):
            await ws.send_json({"type": "error", "run_id": None, "code": "unauthorized",
                                "message": "the first message must be {\"type\":\"auth\",\"token\":...} with the "
                                           "token of the URL the server printed", "detail": None})
            await ws.close(code=4401, message=b"unauthorized")
            return False, None, None
        del self._unauthenticated[ws]
        if len(self._authenticated) >= MAX_SOCKETS:  # others authenticated since this one's handshake
            await ws.close(code=WSCloseCode.TRY_AGAIN_LATER, message=b"too-many-connections")
            return False, None, None
        self._authenticated.add(ws)
        req_run_id = auth.get("run_id") if isinstance(auth.get("run_id"), str) and auth.get("run_id") else None
        req_after_seq = count_or_none(auth.get("after_stream_seq"))
        if "instance" in auth and auth.get("instance") is not None and auth.get("instance") != self._runs.instance:
            req_run_id = None
            req_after_seq = None
        return True, req_run_id, req_after_seq

    async def _talk(self, ws: web.WebSocketResponse) -> None:
        req_run_id: str | None = None
        req_after_seq: int | None = None
        if self._auth:
            ok, req_run_id, req_after_seq = await self._authenticate(ws)
            if not ok:
                return
        elif self._runs.closing or ws.closed:
            return
        client = self.hub.client(ws.send_str)
        connection = Connection(client)
        try:
            await process.race_first(
                self.hub.serve(client, req_run_id, req_after_seq),
                self._listen(ws, connection),
                propagate=False,
            )
        finally:
            for watch in connection.watches.values():
                self._unwatch(watch)
            connection.watches.clear()
            if connection.can_watch is not None:
                self._unwatch_can(connection.can_watch)
                connection.can_watch = None
        await ws.close(code=WSCloseCode.GOING_AWAY if self._runs.closing else WSCloseCode.OK)

    async def _listen(self, ws: web.WebSocketResponse, connection: Connection) -> None:
        """Reads what the screen sends after auth (watch, unwatch), until it closes."""
        async for msg in ws:
            if msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                return
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                self._from_screen(connection, msg.data)
            except Rejected as e:
                connection.client.put(Outgoing({"type": "error", "run_id": None, "code": e.code,
                                                "message": str(e), "detail": e.detail}))

    def _from_screen(self, connection: Connection, text: str) -> None:
        try:
            message = json.loads(text)
        except (ValueError, RecursionError):
            message = None
        if not isinstance(message, dict) or not isinstance(message.get("type"), str):
            raise Rejected(400, "invalid-message", 'a message must be a JSON object with "type" '
                                                   "(watch, unwatch, watch_can, unwatch_can): it is ignored")
        limits = self._variable_limits
        if message["type"] == "watch":
            id, wanted, period_s = check_watch(message, limits)
            old = connection.watches.pop(id, None)  # the same id again: the watch is replaced
            if old is not None:
                self._unwatch(old)
            elif len(connection.watches) >= limits.watches:
                raise Rejected(400, "too-many-watches", f"a connection has at most {limits.watches} watches: end "
                                                        'one ({"type":"unwatch","id":...}) or put the variables '
                                                        "into one watch", {"id": id})
            client = connection.client
            watch = Watch(id, wanted, period_s, time.monotonic(),  # due at once: the last values
                          lambda w: self._values_text(w, client))
            connection.watches[id] = watch
            self._watching[watch] = connection.client
            if not self._runs.closing and (self._ticker is None or self._ticker.done()):
                self._ticker = asyncio.create_task(self._tick())
            self._tick_now.set()
        elif message["type"] == "unwatch":
            watch = connection.watches.pop(message.get("id"), None) if count_or_none(message.get("id")) is not None \
                else None
            if watch is not None:
                self._unwatch(watch)
        elif message["type"] == "watch_can":
            after_seq, period_s, req_run_id = check_can_watch(message, self._can_limits)
            if connection.can_watch is not None:
                self._unwatch_can(connection.can_watch)
            client = connection.client
            source = self.active_can_source()
            run_id = source[0] if source is not None else None
            if req_run_id is not None and req_run_id != run_id:
                after_seq = 0
            can_watch = CanWatch(
                run_id=run_id,
                sent_seq=after_seq,
                period_s=period_s,
                now=time.monotonic(),
                render=lambda w: self._can_frames_text(w, client),
            )
            connection.can_watch = can_watch
            self._can_watching[can_watch] = client
            if not self._runs.closing and (self._can_ticker is None or self._can_ticker.done()):
                self._can_ticker = asyncio.create_task(self._can_tick())
            self._can_tick_now.set()
        elif message["type"] == "unwatch_can":
            if connection.can_watch is not None:
                self._unwatch_can(connection.can_watch)
                connection.can_watch = None

    def _unwatch(self, watch: Watch) -> None:
        watch.cancelled = True
        client = self._watching.pop(watch, None)
        if client is not None:
            client.drop_deferred(watch)  # it does not wait in the queue of a screen that does not read

    def _unwatch_can(self, watch: CanWatch) -> None:
        watch.cancelled = True
        client = self._can_watching.pop(watch, None)
        if client is not None:
            client.drop_deferred(watch)

    def _can_frames_text(self, watch: CanWatch, client: Client) -> str | None:
        """Builds one `can_frames` WS frame when the connection's queue is ready to send it."""
        source = self.active_can_source()
        if source is None:
            return None
        source_id, store, is_monitor = source
        if is_monitor:
            if client.can_of != source_id:
                watch.due = time.monotonic()
                self._can_tick_now.set()
                return None
        elif client.session_of != source_id:
            watch.due = time.monotonic()
            self._can_tick_now.set()
            return None
        if watch.run_id != source_id:
            watch.run_id = source_id
            watch.sent_seq = 0
            watch.last_dropped_total = 0
        res = store.read_after(watch.sent_seq)
        drop_activity = res.dropped["total"] + res.dropped["untimed"]
        if not res.frames and res.client_dropped == 0 and drop_activity == watch.last_dropped_total:
            return None
        watch.sent_seq = res.cursor
        watch.last_dropped_total = drop_activity
        return encode({
            "type": "can_frames",
            "run_id": source_id,
            "networks": res.networks,
            "frames": res.frames,
            "dropped": res.dropped,
            "client_dropped": res.client_dropped,
            "kept_frames": res.kept_frames,
            "oldest_seq": res.oldest_seq,
            "latest_seq": res.latest_seq,
            "has_more": res.has_more,
        })

    async def _can_tick(self) -> None:
        """Schedules deferred `can_frames` renders for opt-in CAN watchers without blocking on I/O."""
        while self._can_watching and not self._runs.closing:
            self._can_tick_now.clear()
            now = time.monotonic()
            next_wake = now + 1.0
            try:
                source = self.active_can_source()
                for watch, client in list(self._can_watching.items()):
                    if watch.cancelled or source is None:
                        continue
                    source_id, store, _ = source
                    if watch.run_id != source_id:
                        watch.run_id = source_id
                        watch.sent_seq = 0
                        watch.last_dropped_total = 0
                    has_new = (
                        store.latest_seq > watch.sent_seq
                        or store.drop_activity_total != watch.last_dropped_total
                    )
                    if not has_new:
                        continue
                    if watch.due <= now:
                        watch.due = now + watch.period_s
                        client.put_deferred(watch)
                    if watch.due < next_wake:
                        next_wake = watch.due
            except Exception:
                log.exception("sending CAN frames to watches")
            if not self._can_watching or self._runs.closing:
                break
            try:
                async with asyncio.timeout(max(next_wake - time.monotonic(), 0.001)):
                    await self._can_tick_now.wait()
            except TimeoutError:
                pass

    def _values_text(self, watch: Watch, client: Client) -> str | None:
        """The `values` message of a watch, made when its connection sends it."""
        run = self._runs.current
        if run is None or not run.variables.has_values:
            return None
        run_id = run.session.id
        if client.variables_of != run_id:
            watch.due = time.monotonic()  # again, now behind the run's `variables` in the queue
            self._tick_now.set()
            return None
        run.variables.flush_pending_availability()
        if client.items and (client.items[0] is RESYNC or client.items[-1] is CLOSE):
            return None
        if client.has_pending_variable_meta(run_id):
            if not watch.cancelled:
                client.put_deferred(watch)
            return None
        return encode(run.variables.values_message(watch))

    async def _tick(self) -> None:
        """Refreshes due watched peers from the active run's control server and schedules changed watch frames."""
        read_again = 0.0
        while self._watching and not self._runs.closing:
            self._tick_now.clear()
            now = time.monotonic()
            urgent = self._wake_urgent
            self._wake_urgent = False  # clear before await so a wake while refresh() is in flight re-triggers
            try:
                due = [(watch, client) for watch, client in self._watching.items() if watch.due <= now]
                for watch, _ in due:
                    watch.due = max(watch.due + watch.period_s, now + watch.period_s / 2)
                run = self._runs.current
                if due and run is not None and run.variables.state == "ready":
                    if urgent or now >= read_again:
                        names = {name for watch, _ in due for name in run.variables.peer_names(watch)}
                        if names:
                            await run.variables.refresh(names)  # ends within the read's timeout; never raises
                            finished = time.monotonic()
                            read_again = finished + min(finished - now, MAX_READ_BACKOFF_S)
                    else:
                        for watch, _ in due:
                            watch.due = min(watch.due, read_again)
                run = self._runs.current
                variables = run.variables if run is not None and run.variables.has_values else None
                flushed_availability = False
                for watch, client in due:
                    if variables is not None and not watch.cancelled and variables.stamp(watch) != watch.sent:
                        if not flushed_availability and run is not None and client.variables_of == run.session.id:
                            flushed_availability = True
                            variables.flush_pending_availability()
                        client.put_deferred(watch)
            except Exception:  # a bug must not end the values of every screen
                log.exception("sending the values of the watches")
            if not self._watching or self._runs.closing:
                break
            wake = min([now + 1.0, *(watch.due for watch in self._watching)])
            try:
                async with asyncio.timeout(max(wake - time.monotonic(), 0.001)):
                    await self._tick_now.wait()
            except TimeoutError:
                pass
