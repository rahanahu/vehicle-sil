"""Bounded per-run live CAN trace store and WebSocket watch helper.

Stores compact CAN frame tuples received from Events v4 (`can_status`, `can_batch`, `can_dropped`)
in a bounded in-memory ring enforcing global frame count, per-network frame count, and byte limits.
Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from itertools import islice
from typing import Any

from pydantic import ValidationError

from .contracts import WatchCanPayload, format_validation_error
from .variables_state import Rejected

CAN_LIVE_FEATURE = "can-live"

_FRAME_OVERHEAD_BYTES = 96


@dataclass(frozen=True)
class CanLimits:
    max_frames: int = 20_000
    max_frames_per_network: int = 10_000
    max_bytes: int = 8 * 1024 * 1024
    ws_batch_frames: int = 512
    ws_period_ms_min: int = 50
    ws_period_ms_default: int = 100
    ws_period_ms_max: int = 5000

    def to_dict(self) -> dict[str, int]:
        return {
            "max_frames": self.max_frames,
            "max_frames_per_network": self.max_frames_per_network,
            "max_bytes": self.max_bytes,
            "ws_batch_frames": self.ws_batch_frames,
            "ws_period_ms_min": self.ws_period_ms_min,
            "ws_period_ms_default": self.ws_period_ms_default,
            "ws_period_ms_max": self.ws_period_ms_max,
        }


CAN_LIMITS = CanLimits()


@dataclass
class _NetDrops:
    queue: int = 0
    stream: int = 0
    untimed: int = 0
    buffer: int = 0

    @property
    def total(self) -> int:
        return self.queue + self.stream + self.untimed + self.buffer

    def to_dict(self) -> dict[str, int]:
        return {
            "total": self.total,
            "queue": self.queue,
            "stream": self.stream,
            "untimed": self.untimed,
            "buffer": self.buffer,
        }


@dataclass(frozen=True)
class CanReadResult:
    networks: list[str]
    frames: list[list[Any]]
    dropped: dict[str, Any]
    client_dropped: int
    cursor: int
    latest_seq: int
    has_more: bool


class CanWatch:
    """Per-connection opt-in CAN frame watch cursor rendered lazily via `Client.put_deferred`.

    Holds O(1) state per subscribed WebSocket client so a slow reader never buffers frame copies.
    """

    size = 0

    def __init__(
        self,
        *,
        run_id: str | None,
        sent_seq: int,
        period_s: float,
        now: float,
        render: Callable[[CanWatch], str | None],
    ) -> None:
        self.run_id = run_id
        self.sent_seq = sent_seq
        self.period_s = period_s
        self.due = now
        self.last_dropped_total = 0
        self.cancelled = False
        self._render = render

    def render(self) -> str | None:
        return None if self.cancelled else self._render(self)


def check_can_watch(message: dict[str, Any], limits: CanLimits) -> tuple[int, float, str | None]:
    """Validates a `watch_can` WS frame and returns `(after_seq, clamped_period_s, run_id)`."""
    payload = {k: v for k, v in message.items() if k != "type"} if isinstance(message, dict) else message
    try:
        watch = WatchCanPayload.model_validate(payload)
    except ValidationError as exc:
        _, reason = format_validation_error(exc)
        raise Rejected(
            400,
            "invalid-watch",
            reason + ': send {"type":"watch_can","after_seq":0,"period_ms":100}',
            None,
        ) from None
    after_seq = 0 if watch.after_seq is None else watch.after_seq
    raw_period = limits.ws_period_ms_default if watch.period_ms is None else watch.period_ms
    clamped_ms = max(limits.ws_period_ms_min, min(limits.ws_period_ms_max, raw_period))
    return after_seq, clamped_ms / 1000.0, watch.run_id


class CanTraceStore:
    """Bounded per-run CAN frame buffer with per-network and global eviction accounting."""

    def __init__(
        self,
        *,
        limits: CanLimits | None = None,
        record_can: bool = False,
        supported: bool = True,
    ) -> None:
        self.limits = limits or CAN_LIMITS
        if not record_can:
            self.state = "off"
            self.reason: str | None = "not-requested"
        elif not supported:
            self.state = "off"
            self.reason = "unsupported"
        else:
            self.state = "waiting"
            self.reason = None
        self._networks: list[str] = []
        self._net_to_idx: dict[str, int] = {}
        # Insertion-ordered by ascending frame_seq: seq -> ([frame_seq, at_ms, net_idx, id, flags, dlc, data_hex], bytes)
        self._frames: dict[int, tuple[list[Any], int]] = {}
        self._by_net: dict[int, deque[int]] = {}
        self._bytes = 0
        self._total_frames = 0
        self._latest_seq = 0
        self._drop_queue = 0
        self._drop_stream = 0
        self._drop_untimed = 0
        self._drop_buffer = 0
        self._net_drops: dict[str, _NetDrops] = {}

    @property
    def networks(self) -> list[str]:
        return list(self._networks)

    @property
    def total_frames(self) -> int:
        return self._total_frames

    @property
    def kept_frames(self) -> int:
        return len(self._frames)

    @property
    def bytes_used(self) -> int:
        return self._bytes

    @property
    def oldest_seq(self) -> int | None:
        if not self._frames:
            return None
        return next(iter(self._frames))

    @property
    def latest_seq(self) -> int:
        return self._latest_seq

    @property
    def dropped_total(self) -> int:
        return self._drop_queue + self._drop_stream + self._drop_untimed + self._drop_buffer

    def _register_network(self, name: str) -> int:
        idx = self._net_to_idx.get(name)
        if idx is None:
            idx = len(self._networks)
            self._networks.append(name)
            self._net_to_idx[name] = idx
            self._by_net[idx] = deque()
        return idx

    def _drops_of(self, name: str) -> _NetDrops:
        entry = self._net_drops.get(name)
        if entry is None:
            entry = self._net_drops[name] = _NetDrops()
        return entry

    def on_status(self, state: str, networks: Sequence[str]) -> bool:
        """Applies a launcher `can_status` event and returns whether summary metadata changed."""
        before = (self.state, self.reason, tuple(self._networks))
        for net in networks:
            self._register_network(net)
        if state == "recording":
            self.state = "recording"
            self.reason = None
        elif state == "no_can_networks":
            self.state = "off"
            self.reason = "no-can-networks"
        elif state == "ended":
            if self.state != "off" or self._total_frames > 0:
                self.state = "ended"
                self.reason = None
        return (self.state, self.reason, tuple(self._networks)) != before

    def add_batch(self, batch_networks: Sequence[str], frames: Sequence[Sequence[Any]]) -> bool:
        """Ingests one Events v4 `can_batch` payload; returns True if `state` transitioned."""
        state_changed = False
        if self.state == "waiting":
            self.state = "recording"
            self.reason = None
            state_changed = True
        idx_map = [self._register_network(net) for net in batch_networks]
        max_frames = self.limits.max_frames
        max_per_net = self.limits.max_frames_per_network
        max_bytes = self.limits.max_bytes

        for raw in frames:
            at_ms, batch_net_idx, can_id, flags, dlc, data_hex = raw
            net_idx = idx_map[batch_net_idx]
            net_name = self._networks[net_idx]
            self._latest_seq += 1
            self._total_frames += 1
            seq = self._latest_seq
            est_bytes = _FRAME_OVERHEAD_BYTES + len(data_hex)

            if max_frames <= 0 or max_per_net <= 0 or est_bytes > max_bytes:
                self._drop_buffer += 1
                self._drops_of(net_name).buffer += 1
                continue

            entry = [seq, at_ms, net_idx, can_id, flags, dlc, data_hex]
            self._frames[seq] = (entry, est_bytes)
            net_q = self._by_net[net_idx]
            net_q.append(seq)
            self._bytes += est_bytes

            while len(net_q) > max_per_net:
                evicted_seq = net_q.popleft()
                _, evicted_bytes = self._frames.pop(evicted_seq)
                self._bytes -= evicted_bytes
                self._drop_buffer += 1
                self._drops_of(net_name).buffer += 1

            while len(self._frames) > max_frames or self._bytes > max_bytes:
                evicted_seq = next(iter(self._frames))
                evicted_entry, evicted_bytes = self._frames.pop(evicted_seq)
                evicted_net_idx = evicted_entry[2]
                self._by_net[evicted_net_idx].popleft()
                self._bytes -= evicted_bytes
                self._drop_buffer += 1
                self._drops_of(self._networks[evicted_net_idx]).buffer += 1

        return state_changed

    def add_dropped(
        self,
        queue: Mapping[str, int],
        stream: Mapping[str, int],
        untimed: Mapping[str, int],
    ) -> None:
        """Accumulates launcher-reported `can_dropped` counts per bucket and network."""
        for net, count in queue.items():
            if count > 0:
                self._register_network(net)
                self._drop_queue += count
                self._drops_of(net).queue += count
        for net, count in stream.items():
            if count > 0:
                self._register_network(net)
                self._drop_stream += count
                self._drops_of(net).stream += count
        for net, count in untimed.items():
            if count > 0:
                self._register_network(net)
                self._drop_untimed += count
                self._drops_of(net).untimed += count

    def end(self) -> bool:
        """Marks an active CAN trace ended when the run finishes."""
        if self.state in ("waiting", "recording"):
            self.state = "ended"
            self.reason = None
            return True
        return False

    def dropped_dict(self) -> dict[str, Any]:
        return {
            "total": self.dropped_total,
            "queue": self._drop_queue,
            "stream": self._drop_stream,
            "untimed": self._drop_untimed,
            "buffer": self._drop_buffer,
            "by_network": {net: entry.to_dict() for net, entry in self._net_drops.items() if entry.total > 0},
        }

    def summary(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "reason": self.reason,
            "networks": list(self._networks),
            "total_frames": self._total_frames,
            "kept_frames": len(self._frames),
            "oldest_seq": self.oldest_seq,
            "latest_seq": self._latest_seq,
            "dropped": self.dropped_dict(),
        }

    def read_after(
        self,
        after_seq: int,
        *,
        batch_size: int | None = None,
        max_backlog: int | None = None,
    ) -> CanReadResult:
        """Reads up to `batch_size` frames strictly after `after_seq`, advancing past evicted/excess backlog."""
        limit = self.limits.ws_batch_frames if batch_size is None else max(1, batch_size)
        backlog_cap = self.limits.ws_batch_frames * 8 if max_backlog is None else max_backlog
        dropped = self.dropped_dict()
        if after_seq >= self._latest_seq:
            return CanReadResult(
                networks=list(self._networks),
                frames=[],
                dropped=dropped,
                client_dropped=0,
                cursor=after_seq,
                latest_seq=self._latest_seq,
                has_more=False,
            )
        if not self._frames:
            return CanReadResult(
                networks=list(self._networks),
                frames=[],
                dropped=dropped,
                client_dropped=0,
                cursor=self._latest_seq,
                latest_seq=self._latest_seq,
                has_more=False,
            )

        oldest = next(iter(self._frames))
        effective_start = max(after_seq, oldest - 1)
        span = self._latest_seq - effective_start

        if effective_start < oldest:
            kept_count = len(self._frames)
            skip_count = (kept_count - backlog_cap) if (backlog_cap > 0 and kept_count > backlog_cap) else 0
            frames = [pair[0] for pair in islice(self._frames.values(), skip_count, skip_count + limit)]
            has_more = (skip_count + len(frames)) < kept_count
            cursor = frames[-1][0] if (has_more and frames) else self._latest_seq
            client_dropped = skip_count
        elif (backlog_cap <= 0 or span <= backlog_cap) and span <= len(self._frames):
            frames = []
            cursor = effective_start
            has_more = False
            for seq in range(effective_start + 1, self._latest_seq + 1):
                pair = self._frames.get(seq)
                if pair is None:
                    continue
                if len(frames) >= limit:
                    has_more = True
                    break
                frames.append(pair[0])
                cursor = seq
            if not has_more:
                cursor = self._latest_seq
            client_dropped = 0
        else:
            kept_after = [pair[0] for seq, pair in self._frames.items() if seq > effective_start]
            kept_count = len(kept_after)
            skip_count = (kept_count - backlog_cap) if (backlog_cap > 0 and kept_count > backlog_cap) else 0
            frames = kept_after[skip_count : skip_count + limit]
            has_more = (skip_count + len(frames)) < kept_count
            cursor = frames[-1][0] if (has_more and frames) else self._latest_seq
            client_dropped = skip_count

        return CanReadResult(
            networks=list(self._networks),
            frames=frames,
            dropped=dropped,
            client_dropped=client_dropped,
            cursor=cursor,
            latest_seq=self._latest_seq,
            has_more=has_more,
        )
