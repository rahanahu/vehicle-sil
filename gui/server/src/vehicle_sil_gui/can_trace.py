"""Bounded per-run live CAN trace store and WebSocket watch helper.

Stores compact CAN frame tuples received from Events v4 (`can_status`, `can_batch`, `can_dropped`)
in a bounded in-memory ring enforcing global frame count, per-network frame count, and byte limits.
Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

import math
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from itertools import islice
from typing import Any, Literal

from pydantic import ValidationError
from vehicle_sil_control.can_log import match_can_id_prefix, normalize_can_j1939_query_args
from vehicle_sil_control.timeline import decode_j1939_id

from .contracts import WatchCanPayload, format_validation_error
from .variables_state import Rejected

CAN_LIVE_FEATURE = "can-live"
MAX_DROP_SPANS = 1024

_FRAME_OVERHEAD_BYTES = 96
_NS_PER_MS = 1_000_000
_SINT64_MIN = -(1 << 63)
_SINT64_MAX = (1 << 63) - 1


@dataclass
class DropSpan:
    """Bounded virtual-time interval where timed CAN frames may have been dropped."""

    lower_ns: int
    upper_ns: int | None
    network: str | None


@dataclass(frozen=True)
class CanLimits:
    max_frames: int = 4_000
    max_frames_per_network: int = 4_000
    max_bytes: int = 2 * 1024 * 1024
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
        return self.queue + self.stream + self.buffer

    @property
    def has_any(self) -> bool:
        return self.total > 0 or self.untimed > 0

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
    kept_frames: int
    oldest_seq: int | None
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
        self._ring_max_bytes: int | None = None
        self._latest_seq = 0
        self._drop_queue = 0
        self._drop_stream = 0
        self._drop_untimed = 0
        self._drop_buffer = 0
        self._drop_gap = 0
        self._unabsorbed_timed_drops = 0
        self._net_drops: dict[str, _NetDrops] = {}
        self._drop_spans: deque[DropSpan] = deque()
        self._has_open_spans = False
        self._last_at_ns: dict[str, int] = {}
        self._last_at_ns_any = 0

    @property
    def networks(self) -> list[str]:
        return list(self._networks)

    def _timed_drop_and_total(self) -> tuple[int, int]:
        """Returns ``(dropped_frames, total_frames)`` for timed frames (excluding ``untimed``)."""
        dropped = self._drop_buffer + self._drop_queue + self._drop_stream + self._drop_gap
        total_frames = len(self._frames) + dropped
        return dropped, total_frames

    @property
    def total_frames(self) -> int:
        _, total = self._timed_drop_and_total()
        return total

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
        dropped, _ = self._timed_drop_and_total()
        return dropped

    @property
    def drop_activity_total(self) -> int:
        """Monotonic counter covering both timed drops and untimed rejections (for WS watch wakeups)."""
        return self.dropped_total + self._drop_untimed

    @property
    def ring_log_backed(self) -> bool:
        """True when the launcher reported a positive C++ ``CanRingLog`` byte budget on ``can_status``."""
        return self._ring_max_bytes is not None and self._ring_max_bytes > 0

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

    def _append_drop_span(self, span: DropSpan) -> None:
        while len(self._drop_spans) >= MAX_DROP_SPANS:
            a = self._drop_spans.popleft()
            b = self._drop_spans.popleft()
            merged = DropSpan(
                lower_ns=min(a.lower_ns, b.lower_ns),
                upper_ns=None if (a.upper_ns is None or b.upper_ns is None) else max(a.upper_ns, b.upper_ns),
                network=a.network if a.network == b.network else None,
            )
            self._drop_spans.appendleft(merged)
        self._drop_spans.append(span)
        if span.upper_ns is None:
            self._has_open_spans = True

    def _record_eviction_span(self, network: str, evicted_at_ns: int) -> None:
        for span in reversed(self._drop_spans):
            if span.lower_ns == 0 and span.upper_ns is not None and span.network == network:
                if evicted_at_ns > span.upper_ns:
                    span.upper_ns = evicted_at_ns
                return
        self._append_drop_span(DropSpan(lower_ns=0, upper_ns=evicted_at_ns, network=network))

    def _close_matching_open_spans(self, network: str, at_ns: int) -> None:
        if not self._has_open_spans:
            return
        still_open = False
        for span in self._drop_spans:
            if span.upper_ns is None:
                if span.network is None or span.network == network:
                    span.upper_ns = max(span.lower_ns, at_ns)
                else:
                    still_open = True
        self._has_open_spans = still_open

    def close_open_spans(self, bound_ns: int) -> None:
        """Closes all open `DropSpan` intervals using `upper_ns = max(lower_ns, bound_ns)`."""
        if not self._has_open_spans:
            return
        for span in self._drop_spans:
            if span.upper_ns is None:
                span.upper_ns = max(span.lower_ns, bound_ns)
        self._has_open_spans = False

    @staticmethod
    def _span_overlaps(
        span: DropSpan,
        *,
        from_ns: int | None,
        to_ns: int | None,
        net_set: set[str] | None,
    ) -> bool:
        if span.network is not None and net_set is not None and span.network not in net_set:
            return False
        if to_ns is not None and span.lower_ns > to_ns:
            return False
        if from_ns is not None and span.upper_ns is not None and span.upper_ns < from_ns:
            return False
        return True

    def _network_may_have_drops(self, net_set: set[str] | None) -> bool:
        if net_set is None or self._drop_gap > 0:
            return True
        if any(span.network is None for span in self._drop_spans):
            return True
        for net in net_set:
            drops = self._net_drops.get(net)
            if drops is not None and drops.total > 0:
                return True
        return False

    def on_status(
        self,
        state: str,
        networks: Sequence[str],
        *,
        max_bytes: int | None = None,
    ) -> bool:
        """Applies a launcher `can_status` event and returns whether summary metadata changed."""
        before = (self.state, self.reason, tuple(self._networks), self.ring_log_backed)
        if max_bytes is not None:
            self._ring_max_bytes = max_bytes if max_bytes > 0 else None
        for net in networks:
            self._register_network(net)
        if state == "recording":
            self.state = "recording"
            self.reason = None
        elif state == "no_can_networks":
            self.state = "off"
            self.reason = "no-can-networks"
        elif state == "ended":
            if self.state != "off" or self.total_frames > 0:
                self.state = "ended"
                self.reason = None
            self.close_open_spans(self._last_at_ns_any)
        return (self.state, self.reason, tuple(self._networks), self.ring_log_backed) != before

    def add_batch(
        self,
        batch_networks: Sequence[str],
        frames: Sequence[Sequence[Any]],
        *,
        seqs: Sequence[int] | None = None,
    ) -> bool:
        """Ingests one Events v4 `can_batch` payload; honors canonical C++ `seqs` when provided."""
        state_changed = False
        if self.state == "waiting":
            self.state = "recording"
            self.reason = None
            state_changed = True
        idx_map = [self._register_network(net) for net in batch_networks]
        max_frames = self.limits.max_frames
        max_per_net = self.limits.max_frames_per_network
        max_bytes = self.limits.max_bytes
        use_canonical = seqs is not None and len(seqs) == len(frames)

        for idx, raw in enumerate(frames):
            at_ms, batch_net_idx, can_id, flags, dlc, data_hex = raw
            net_idx = idx_map[batch_net_idx]
            net_name = self._networks[net_idx]
            at_ns = int(round(float(at_ms) * _NS_PER_MS)) if at_ms is not None else None
            if use_canonical:
                assert seqs is not None
                seq = int(seqs[idx])
                if seq <= self._latest_seq:
                    continue
                gap = seq - self._latest_seq - 1
                if gap > 0:
                    absorbed = min(gap, self._unabsorbed_timed_drops)
                    self._unabsorbed_timed_drops -= absorbed
                    unexplained = gap - absorbed
                    self._drop_gap += unexplained
                    if unexplained > 0:
                        gap_lower = self._last_at_ns_any
                        gap_upper = max(gap_lower, at_ns) if at_ns is not None else None
                        self._append_drop_span(DropSpan(lower_ns=gap_lower, upper_ns=gap_upper, network=None))
                self._latest_seq = seq
            else:
                self._latest_seq += 1
                seq = self._latest_seq

            if at_ns is not None:
                self._close_matching_open_spans(net_name, at_ns)
                self._last_at_ns[net_name] = max(self._last_at_ns.get(net_name, at_ns), at_ns)
                self._last_at_ns_any = max(self._last_at_ns_any, at_ns)

            est_bytes = _FRAME_OVERHEAD_BYTES + len(data_hex)

            if max_frames <= 0 or max_per_net <= 0 or est_bytes > max_bytes:
                self._drop_buffer += 1
                self._drops_of(net_name).buffer += 1
                if at_ns is not None:
                    self._record_eviction_span(net_name, at_ns)
                continue

            entry = [seq, at_ms, net_idx, can_id, flags, dlc, data_hex]
            self._frames[seq] = (entry, est_bytes)
            net_q = self._by_net[net_idx]
            net_q.append(seq)
            self._bytes += est_bytes

            while len(net_q) > max_per_net:
                evicted_seq = net_q.popleft()
                evicted_entry, evicted_bytes = self._frames.pop(evicted_seq)
                self._bytes -= evicted_bytes
                self._drop_buffer += 1
                self._drops_of(net_name).buffer += 1
                evicted_at_ms = evicted_entry[1]
                if evicted_at_ms is not None:
                    self._record_eviction_span(net_name, int(round(float(evicted_at_ms) * _NS_PER_MS)))

            while len(self._frames) > max_frames or self._bytes > max_bytes:
                evicted_seq = next(iter(self._frames))
                evicted_entry, evicted_bytes = self._frames.pop(evicted_seq)
                evicted_net_idx = evicted_entry[2]
                evicted_net_name = self._networks[evicted_net_idx]
                self._by_net[evicted_net_idx].popleft()
                self._bytes -= evicted_bytes
                self._drop_buffer += 1
                self._drops_of(evicted_net_name).buffer += 1
                evicted_at_ms = evicted_entry[1]
                if evicted_at_ms is not None:
                    self._record_eviction_span(evicted_net_name, int(round(float(evicted_at_ms) * _NS_PER_MS)))

        return state_changed

    def add_dropped(
        self,
        queue: Mapping[str, int],
        stream: Mapping[str, int],
        untimed: Mapping[str, int],
    ) -> None:
        """Accumulates launcher-reported `can_dropped` counts per bucket and network."""
        timed_nets: dict[str, None] = {}
        for net, count in queue.items():
            if count > 0:
                self._register_network(net)
                self._drop_queue += count
                self._unabsorbed_timed_drops += count
                self._drops_of(net).queue += count
                timed_nets[net] = None
        for net, count in stream.items():
            if count > 0:
                self._register_network(net)
                self._drop_stream += count
                self._unabsorbed_timed_drops += count
                self._drops_of(net).stream += count
                timed_nets[net] = None
        for net in timed_nets:
            lower_ns = self._last_at_ns.get(net, 0)
            if not (
                self._has_open_spans
                and any(
                    s.upper_ns is None and s.network == net and s.lower_ns <= lower_ns
                    for s in self._drop_spans
                )
            ):
                self._append_drop_span(DropSpan(lower_ns=lower_ns, upper_ns=None, network=net))
        for net, count in untimed.items():
            if count > 0:
                self._register_network(net)
                self._drop_untimed += count
                self._drops_of(net).untimed += count

    def end(self) -> bool:
        """Marks an active CAN trace ended when the run finishes."""
        self.close_open_spans(self._last_at_ns_any)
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
            "by_network": {net: entry.to_dict() for net, entry in self._net_drops.items() if entry.has_any},
        }

    def summary(self) -> dict[str, Any]:
        _, total_frames = self._timed_drop_and_total()
        return {
            "state": self.state,
            "reason": self.reason,
            "networks": list(self._networks),
            "total_frames": total_frames,
            "kept_frames": len(self._frames),
            "oldest_seq": self.oldest_seq,
            "latest_seq": self._latest_seq,
            "ring_log_backed": self.ring_log_backed,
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
        kept_frames = len(self._frames)
        oldest_seq = self.oldest_seq
        if after_seq >= self._latest_seq:
            return CanReadResult(
                networks=list(self._networks),
                frames=[],
                dropped=dropped,
                client_dropped=0,
                cursor=after_seq,
                kept_frames=kept_frames,
                oldest_seq=oldest_seq,
                latest_seq=self._latest_seq,
                has_more=False,
            )
        if not self._frames:
            evicted_gap = (
                self._latest_seq - after_seq
                if (after_seq > 0 and after_seq < self._latest_seq)
                else 0
            )
            return CanReadResult(
                networks=list(self._networks),
                frames=[],
                dropped=dropped,
                client_dropped=evicted_gap,
                cursor=self._latest_seq,
                kept_frames=0,
                oldest_seq=None,
                latest_seq=self._latest_seq,
                has_more=False,
            )

        oldest = oldest_seq
        assert oldest is not None
        effective_start = max(after_seq, oldest - 1)
        span = self._latest_seq - effective_start

        if effective_start < oldest:
            kept_count = kept_frames
            evicted_gap = (oldest - 1 - after_seq) if (after_seq > 0 and after_seq + 1 < oldest) else 0
            skip_count = (kept_count - backlog_cap) if (backlog_cap > 0 and kept_count > backlog_cap) else 0
            frames = [pair[0] for pair in islice(self._frames.values(), skip_count, skip_count + limit)]
            has_more = (skip_count + len(frames)) < kept_count
            cursor = frames[-1][0] if (has_more and frames) else self._latest_seq
            client_dropped = evicted_gap + skip_count
        elif (backlog_cap <= 0 or span <= backlog_cap) and span <= kept_frames:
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
            kept_frames=kept_frames,
            oldest_seq=oldest_seq,
            latest_seq=self._latest_seq,
            has_more=has_more,
        )

    def _retention_dict(self, *, provisional_ring_log: bool = False) -> dict[str, Any]:
        oldest_ms: float | None = None
        latest_ms: float | None = None
        for entry, _ in self._frames.values():
            at_ms = entry[1]
            if at_ms is not None:
                val = float(at_ms)
                oldest_ms = val if oldest_ms is None else min(oldest_ms, val)
                latest_ms = val if latest_ms is None else max(latest_ms, val)
        oldest_ns = int(round(oldest_ms * _NS_PER_MS)) if oldest_ms is not None else None
        latest_ns = int(round(latest_ms * _NS_PER_MS)) if latest_ms is not None else None
        retained = len(self._frames)
        dropped, total_frames = self._timed_drop_and_total()
        if provisional_ring_log and self.ring_log_backed:
            dropped = max(0, dropped - self._drop_buffer)
        return {
            "available": self.state != "off" or total_frames > 0,
            "recording": self.state == "recording",
            "closed": self.state == "ended",
            "clean_close": True,
            "max_bytes": self._ring_max_bytes if self._ring_max_bytes is not None else self.limits.max_bytes,
            "retained_bytes": self._bytes,
            "chunk_count": 1 if retained > 0 else 0,
            "total_frames": total_frames,
            "retained_frames": retained,
            "dropped_frames": dropped,
            "untimed_dropped": self._drop_untimed,
            "oldest_seq": self.oldest_seq or 0,
            "latest_seq": self._latest_seq,
            "oldest_at_ns": oldest_ns,
            "latest_at_ns": latest_ns,
            "oldest_ms": oldest_ms,
            "latest_ms": latest_ms,
        }

    def can_summary(self, *, provisional_ring_log: bool = False) -> dict[str, Any]:
        """Normalized CAN summary matching `CanLogReader.summary()` / `CanRunSummaryResponse`.

        When ``provisional_ring_log`` is True and ``self.ring_log_backed`` is True (live startup
        before Control Server gRPC connects, or ``--no-variables``), reports ``format: 1`` and
        excludes Python WS-tail ``buffer`` evictions from ``dropped_frames`` so REST callers do
        not misclassify WS-tail eviction as C++ ``CanRingLog`` eviction or fallback loss.
        """
        ring_provisional = provisional_ring_log and self.ring_log_backed
        networks_out: list[dict[str, Any]] = []
        for idx, net in enumerate(self._networks):
            drops = self._net_drops.get(net)
            if drops is None:
                dropped_frames = 0
                untimed = 0
                net_dropped_all = 0
            elif ring_provisional:
                dropped_frames = drops.queue + drops.stream
                untimed = drops.untimed
                net_dropped_all = drops.total
            else:
                dropped_frames = drops.total
                untimed = drops.untimed
                net_dropped_all = drops.total
            retained = len(self._by_net[idx])
            networks_out.append({
                "name": net,
                "total_frames": retained + net_dropped_all,
                "dropped_frames": dropped_frames,
                "untimed_dropped": untimed,
                "dropped_from_ns": None,
                "dropped_before_ns": None,
                "dropped_from_ms": None,
                "dropped_before_ms": None,
            })
        retention = self._retention_dict(provisional_ring_log=provisional_ring_log)
        return {
            "format": 1 if ring_provisional else None,
            "retention": retention,
            "networks": networks_out,
        }

    def _entry_to_query_item(self, entry: list[Any]) -> dict[str, Any]:
        seq, at_ms, net_idx, can_id, flags, dlc, data_hex = entry
        extended = bool(flags & 1)
        rtr = bool(flags & 2)
        fd = bool(flags & 4)
        at_ns = int(round(float(at_ms) * _NS_PER_MS)) if at_ms is not None else None
        net_name = self._networks[net_idx] if net_idx < len(self._networks) else ""
        return {
            "seq": seq,
            "at_ns": at_ns,
            "at_ms": float(at_ms) if at_ms is not None else None,
            "network": net_name,
            "id": can_id,
            "id_hex": f"0x{can_id:08X}" if extended else f"0x{can_id:03X}",
            "extended": extended,
            "dlc": dlc,
            "data": data_hex.upper(),
            "rtr": rtr,
            "fd": fd,
            "j1939": decode_j1939_id(can_id) if extended else None,
        }

    def _matches_entry(
        self,
        entry: list[Any],
        *,
        net_set: set[str] | None,
        id_set: set[int] | None,
        can_id_prefix: str | None,
        extended: bool | None,
        rtr: bool | None,
        fd: bool | None,
        pgn_set: set[int] | None,
        sa_set: set[int] | None,
        da_set: set[int] | None,
        da_kind: Literal["specific", "global", "none"] | None,
        from_ns: int | None,
        to_ns: int | None,
    ) -> bool:
        _seq, at_ms, net_idx, can_id, flags, _dlc, _data = entry
        if from_ns is not None or to_ns is not None:
            if at_ms is None:
                return False
            at_ns = int(round(float(at_ms) * _NS_PER_MS))
            if from_ns is not None and at_ns < from_ns:
                return False
            if to_ns is not None and at_ns > to_ns:
                return False
        if net_set is not None:
            net_name = self._networks[net_idx] if net_idx < len(self._networks) else ""
            if net_name not in net_set:
                return False
        is_ext = bool(flags & 1)
        is_rtr = bool(flags & 2)
        is_fd = bool(flags & 4)
        if extended is not None and is_ext is not extended:
            return False
        if rtr is not None and is_rtr is not rtr:
            return False
        if fd is not None and is_fd is not fd:
            return False
        if id_set is not None and can_id not in id_set:
            return False
        if can_id_prefix is not None and not match_can_id_prefix(can_id, is_ext, can_id_prefix):
            return False
        if pgn_set is not None or sa_set is not None or da_set is not None or da_kind is not None:
            if not is_ext:
                return False
            j = decode_j1939_id(can_id)
            if pgn_set is not None and j["pgn"] not in pgn_set:
                return False
            if sa_set is not None and j["sa"] not in sa_set:
                return False
            if da_set is not None and (j["da"] is None or j["da"] not in da_set):
                return False
            if da_kind is not None and j["da_kind"] != da_kind:
                return False
        return True

    def query(
        self,
        *,
        networks: Sequence[str] | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgns: Sequence[int] | None = None,
        sas: Sequence[int] | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: Literal["forward", "backward"] = "forward",
        after_seq: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
        provisional_ring_log: bool = False,
    ) -> dict[str, Any]:
        """Normalized CAN frame query over the in-memory tail store (matches `CanFramesQueryResponse`)."""
        _ = scan_limit_chunks
        retention = self._retention_dict(provisional_ring_log=provisional_ring_log)
        raw_dropped, _ = self._timed_drop_and_total()
        oldest_seq = retention["oldest_seq"]
        oldest_at_ns = retention["oldest_at_ns"]

        net_set = set(networks) if networks is not None else None
        id_set = set(can_ids) if can_ids is not None else None
        pgn_set = set(pgns) if pgns is not None else None
        sa_set = set(sas) if sas is not None else None
        da_set = set(das) if das is not None else None

        req_min_seq = (after_seq + 1) if after_seq is not None else 1
        req_max_seq = (before_seq - 1) if before_seq is not None else None
        impossible = (
            (before_seq is not None and before_seq <= 0)
            or (req_max_seq is not None and req_min_seq > req_max_seq)
            or (from_ns is not None and to_ns is not None and from_ns > to_ns)
        )
        need_j1939 = pgn_set is not None or sa_set is not None or da_set is not None or da_kind is not None
        if need_j1939 and extended is False:
            impossible = True
        if net_set is not None and not any(n in self._net_to_idx for n in net_set):
            impossible = True
        if id_set is not None and (len(id_set) == 0 or (extended is False and all(cid > 0x7FF for cid in id_set))):
            impossible = True
        if pgn_set is not None and len(pgn_set) == 0:
            impossible = True
        if sa_set is not None and len(sa_set) == 0:
            impossible = True
        if da_set is not None and len(da_set) == 0:
            impossible = True
        if da_set and da_kind is not None:
            if da_kind == "none":
                impossible = True
            elif da_kind == "global" and 0xFF not in da_set:
                impossible = True
            elif da_kind == "specific" and all(d == 0xFF for d in da_set):
                impossible = True

        if impossible:
            return {
                "retention": retention,
                "networks": list(self._networks),
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": False,
            }

        requested_evicted = False
        if raw_dropped > 0:
            has_time_filter = from_ns is not None or to_ns is not None
            if retention["retained_frames"] == 0:
                max_seen_seq = max(self._latest_seq, retention["total_frames"], raw_dropped)
                if (after_seq is not None and after_seq < max_seen_seq) or before_seq is not None:
                    requested_evicted = True
                elif has_time_filter and any(
                    self._span_overlaps(span, from_ns=from_ns, to_ns=to_ns, net_set=net_set)
                    for span in self._drop_spans
                ):
                    requested_evicted = True
            else:
                if oldest_seq > 1:
                    if after_seq is not None and after_seq < oldest_seq - 1:
                        requested_evicted = True
                    if before_seq is not None and before_seq <= oldest_seq:
                        requested_evicted = True
                    if (
                        has_time_filter
                        and self._network_may_have_drops(net_set)
                        and (from_ns is None or (oldest_at_ns is not None and from_ns <= oldest_at_ns))
                    ):
                        requested_evicted = True
                if not requested_evicted and has_time_filter:
                    requested_evicted = any(
                        self._span_overlaps(span, from_ns=from_ns, to_ns=to_ns, net_set=net_set)
                        for span in self._drop_spans
                    )

        selected: list[list[Any]] = []
        has_more = False
        if direction == "backward":
            for seq, (entry, _) in reversed(self._frames.items()):
                if before_seq is not None and seq >= before_seq:
                    continue
                if after_seq is not None and seq <= after_seq:
                    break
                if self._matches_entry(
                    entry,
                    net_set=net_set,
                    id_set=id_set,
                    can_id_prefix=can_id_prefix,
                    extended=extended,
                    rtr=rtr,
                    fd=fd,
                    pgn_set=pgn_set,
                    sa_set=sa_set,
                    da_set=da_set,
                    da_kind=da_kind,
                    from_ns=from_ns,
                    to_ns=to_ns,
                ):
                    if len(selected) < limit:
                        selected.append(entry)
                    else:
                        has_more = True
                        break
            selected.reverse()
            items = [self._entry_to_query_item(entry) for entry in selected]
            cursor_seq = items[0]["seq"] if (has_more and items) else None
        else:
            for seq, (entry, _) in self._frames.items():
                if after_seq is not None and seq <= after_seq:
                    continue
                if before_seq is not None and seq >= before_seq:
                    break
                if self._matches_entry(
                    entry,
                    net_set=net_set,
                    id_set=id_set,
                    can_id_prefix=can_id_prefix,
                    extended=extended,
                    rtr=rtr,
                    fd=fd,
                    pgn_set=pgn_set,
                    sa_set=sa_set,
                    da_set=da_set,
                    da_kind=da_kind,
                    from_ns=from_ns,
                    to_ns=to_ns,
                ):
                    if len(selected) < limit:
                        selected.append(entry)
                    else:
                        has_more = True
                        break
            items = [self._entry_to_query_item(entry) for entry in selected]
            cursor_seq = items[-1]["seq"] if (has_more and items) else None

        return {
            "retention": retention,
            "networks": list(self._networks),
            "items": items,
            "has_more": has_more,
            "scan_limited": False,
            "cursor_seq": cursor_seq,
            "scanned_chunks": 1 if self._frames else 0,
            "skipped_chunks": 0,
            "total_chunks_in_range": 1 if self._frames else 0,
            "requested_evicted": requested_evicted,
        }

    def buckets(
        self,
        *,
        networks: Sequence[str] | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgns: Sequence[int] | None = None,
        sas: Sequence[int] | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        bucket_count: int = 120,
        scan_limit_chunks: int | None = None,
        after_seq: int | None = None,
        provisional_ring_log: bool = False,
    ) -> dict[str, Any]:
        """Normalized time-bucket density aggregation over the in-memory tail store."""
        _ = scan_limit_chunks
        if from_ns is not None and to_ns is not None and from_ns > to_ns:
            raise ValueError(f"from_ns ({from_ns}) must be <= to_ns ({to_ns})")
        retention = self._retention_dict(provisional_ring_log=provisional_ring_log)
        oldest_ns = retention["oldest_at_ns"]
        latest_ns = retention["latest_at_ns"]
        range_from_ns = from_ns if from_ns is not None else (oldest_ns if oldest_ns is not None else 0)
        range_to_ns = to_ns if to_ns is not None else (latest_ns if latest_ns is not None else range_from_ns)
        if not self._frames or oldest_ns is None or latest_ns is None or range_from_ns > range_to_ns:
            return {
                "retention": retention,
                "from_ns": range_from_ns,
                "to_ns": range_to_ns,
                "from_ms": range_from_ns / _NS_PER_MS,
                "to_ms": range_to_ns / _NS_PER_MS,
                "buckets": [],
                "approximate": False,
                "complete": True,
                "cursor_seq": None,
            }

        span = range_to_ns - range_from_ns
        counts = [0] * bucket_count
        first_seqs = [0] * bucket_count
        last_seqs = [0] * bucket_count

        net_set = set(networks) if networks is not None else None
        id_set = set(can_ids) if can_ids is not None else None
        pgn_set = set(pgns) if pgns is not None else None
        sa_set = set(sas) if sas is not None else None
        da_set = set(das) if das is not None else None

        for seq, (entry, _) in self._frames.items():
            if after_seq is not None and seq <= after_seq:
                continue
            at_ms = entry[1]
            if at_ms is None:
                continue
            at_ns = int(round(float(at_ms) * _NS_PER_MS))
            if at_ns < range_from_ns or at_ns > range_to_ns:
                continue
            if not self._matches_entry(
                entry,
                net_set=net_set,
                id_set=id_set,
                can_id_prefix=can_id_prefix,
                extended=extended,
                rtr=rtr,
                fd=fd,
                pgn_set=pgn_set,
                sa_set=sa_set,
                da_set=da_set,
                da_kind=da_kind,
                from_ns=None,
                to_ns=None,
            ):
                continue
            if span == 0 or at_ns <= range_from_ns:
                b = 0
            elif at_ns >= range_to_ns:
                b = bucket_count - 1
            else:
                b = min(bucket_count - 1, ((at_ns - range_from_ns) * bucket_count) // span)
            counts[b] += 1
            if first_seqs[b] == 0:
                first_seqs[b] = seq
            last_seqs[b] = seq

        bucket_list: list[dict[str, Any]] = []
        for b in range(bucket_count):
            b_from = range_from_ns + (span * b) // bucket_count
            b_to = range_to_ns if b + 1 == bucket_count else range_from_ns + (span * (b + 1)) // bucket_count
            bucket_list.append({
                "from_ns": b_from,
                "to_ns": b_to,
                "from_ms": b_from / _NS_PER_MS,
                "to_ms": b_to / _NS_PER_MS,
                "count": counts[b],
                "first_seq": first_seqs[b],
                "last_seq": last_seqs[b],
            })

        return {
            "retention": retention,
            "from_ns": range_from_ns,
            "to_ns": range_to_ns,
            "from_ms": range_from_ns / _NS_PER_MS,
            "to_ms": range_to_ns / _NS_PER_MS,
            "buckets": bucket_list,
            "approximate": False,
            "complete": True,
            "cursor_seq": None,
        }

    def latest(
        self,
        *,
        max_keys: int = 4096,
        provisional_ring_log: bool = False,
    ) -> dict[str, Any]:
        """Per-`(network, extended, id)` latest-value summary over the in-memory tail store."""
        if not isinstance(max_keys, int) or isinstance(max_keys, bool) or max_keys < 1:
            raise ValueError(f"max_keys must be a positive integer, got {max_keys!r}")
        retention = self._retention_dict(provisional_ring_log=provisional_ring_log)
        by_key: dict[tuple[int, bool, int], list[Any]] = {}
        overflow = 0
        for entry, _ in self._frames.values():
            _seq, at_ms, net_idx, can_id, flags, _dlc, _data_hex = entry
            ext = bool(flags & 1)
            key = (net_idx, ext, can_id)
            finite_at_ms = float(at_ms) if at_ms is not None and math.isfinite(float(at_ms)) else None
            existing = by_key.get(key)
            if existing is None:
                if len(by_key) >= max_keys:
                    overflow += 1
                    continue
                by_key[key] = [entry, None, None, 1, None, finite_at_ms]
            else:
                existing[1] = existing[0][6]
                existing[2] = int(existing[0][5])
                existing[0] = entry
                existing[3] += 1
                if finite_at_ms is not None:
                    if existing[5] is not None:
                        existing[4] = finite_at_ms - existing[5]
                    existing[5] = finite_at_ms

        entries_out: list[dict[str, Any]] = []
        for entry, prev_data_hex, prev_dlc, count, last_interval_ms, last_at_ms in by_key.values():
            entries_out.append({
                "latest": self._entry_to_query_item(entry),
                "prev_data": None if prev_data_hex is None else str(prev_data_hex).upper(),
                "prev_dlc": prev_dlc,
                "count": count,
                "last_interval_ms": last_interval_ms,
                "last_at_ms": last_at_ms,
            })
        return {
            "retention": retention,
            "entries": entries_out,
            "overflow": overflow,
        }


def _parse_int_str(raw: str, name: str, *, allow_hex: bool = False) -> int:
    try:
        return int(raw, 0) if allow_hex else int(raw, 10)
    except ValueError:
        kind = "integer (decimal or 0x hex)" if allow_hex else "integer"
        raise ValueError(f"{name} must be an {kind}, got {raw!r}") from None


def _parse_int_param(raw: str, name: str, *, min_val: int, max_val: int, allow_hex: bool = False) -> int:
    val = _parse_int_str(raw, name, allow_hex=allow_hex)
    if val < min_val or val > max_val:
        raise ValueError(f"{name} must be between {min_val} and {max_val}, got {val}")
    return val


def _parse_bool_param(raw: str, name: str) -> bool:
    low = raw.lower()
    if low in ("true", "1"):
        return True
    if low in ("false", "0"):
        return False
    raise ValueError(f"{name} must be a boolean ('true' or 'false'), got {raw!r}")


def _parse_ms_to_ns(raw: str, name: str) -> int:
    try:
        val = float(raw)
    except ValueError:
        raise ValueError(f"{name} must be a finite number, got {raw!r}") from None
    if not math.isfinite(val):
        raise ValueError(f"{name} must be a finite number, got {raw!r}")
    scaled = val * _NS_PER_MS
    if not math.isfinite(scaled):
        raise ValueError(f"{name} is out of range, got {raw!r}")
    return int(round(scaled))


def _query_getall(query: Any, key: str) -> list[str]:
    if hasattr(query, "getall"):
        return list(query.getall(key, []))
    val = query.get(key)
    if val is None:
        return []
    return [val] if isinstance(val, str) else list(val)


def _query_getone(query: Any, key: str) -> str | None:
    vals = _query_getall(query, key)
    if not vals:
        return None
    if len(vals) > 1:
        raise ValueError(f"{key} may be given at most once")
    return vals[0]


def _parse_optional_int_list(
    query: Any,
    key: str,
    *,
    min_val: int,
    max_val: int,
    allow_hex: bool = False,
) -> list[int] | None:
    raw_vals = _query_getall(query, key)
    if not raw_vals:
        return None
    return [_parse_int_param(v, key, min_val=min_val, max_val=max_val, allow_hex=allow_hex) for v in raw_vals]


def _parse_common_can_filters(query: Any) -> dict[str, Any]:
    networks_raw = _query_getall(query, "network")
    networks: list[str] | None = None
    if networks_raw:
        if any(not n for n in networks_raw):
            raise ValueError("network must be a non-empty string")
        networks = networks_raw

    pgns = _parse_optional_int_list(query, "pgn", min_val=0, max_val=0x3FFFF, allow_hex=True)
    sas = _parse_optional_int_list(query, "sa", min_val=0, max_val=0xFF, allow_hex=True)
    das = _parse_optional_int_list(query, "da", min_val=0, max_val=0xFF, allow_hex=True)

    da_kind = _query_getone(query, "da_kind")
    if da_kind is not None and da_kind not in ("specific", "global", "none"):
        raise ValueError(f"da_kind must be 'specific', 'global', or 'none', got {da_kind!r}")

    return {
        "networks": networks,
        "pgns": pgns,
        "sas": sas,
        "das": das,
        "da_kind": da_kind,
    }


def _parse_time_range(query: Any) -> tuple[int | None, int | None]:
    from_ns_s = _query_getone(query, "from_ns")
    from_ms_s = _query_getone(query, "from_ms")
    if from_ns_s is not None and from_ms_s is not None:
        raise ValueError("cannot specify both from_ns and from_ms")
    from_ns = (
        _parse_int_param(from_ns_s, "from_ns", min_val=_SINT64_MIN, max_val=_SINT64_MAX)
        if from_ns_s is not None
        else (_parse_ms_to_ns(from_ms_s, "from_ms") if from_ms_s is not None else None)
    )

    to_ns_s = _query_getone(query, "to_ns")
    to_ms_s = _query_getone(query, "to_ms")
    if to_ns_s is not None and to_ms_s is not None:
        raise ValueError("cannot specify both to_ns and to_ms")
    to_ns = (
        _parse_int_param(to_ns_s, "to_ns", min_val=_SINT64_MIN, max_val=_SINT64_MAX)
        if to_ns_s is not None
        else (_parse_ms_to_ns(to_ms_s, "to_ms") if to_ms_s is not None else None)
    )
    if from_ns is not None and to_ns is not None and from_ns > to_ns:
        raise ValueError(f"from_ns ({from_ns}) must be <= to_ns ({to_ns})")
    return from_ns, to_ns


def _parse_paging_params(query: Any) -> dict[str, Any]:
    direction_raw = _query_getone(query, "direction")
    direction = "forward" if direction_raw is None else direction_raw
    if direction not in ("forward", "backward"):
        raise ValueError(f"direction must be 'forward' or 'backward', got {direction!r}")

    after_seq_s = _query_getone(query, "after_seq")
    after_seq = (
        _parse_int_param(after_seq_s, "after_seq", min_val=0, max_val=(1 << 63) - 1)
        if after_seq_s is not None
        else None
    )
    before_seq_s = _query_getone(query, "before_seq")
    before_seq = (
        _parse_int_param(before_seq_s, "before_seq", min_val=1, max_val=(1 << 63) - 1)
        if before_seq_s is not None
        else None
    )
    limit_s = _query_getone(query, "limit")
    limit = _parse_int_param(limit_s, "limit", min_val=0, max_val=2000) if limit_s is not None else 500
    scan_s = _query_getone(query, "scan_limit_chunks")
    scan_limit_chunks = (
        _parse_int_param(scan_s, "scan_limit_chunks", min_val=1, max_val=256)
        if scan_s is not None
        else 64
    )

    return {
        "direction": direction,
        "after_seq": after_seq,
        "before_seq": before_seq,
        "limit": limit,
        "scan_limit_chunks": scan_limit_chunks,
    }


def parse_can_query_params(
    query: Any,
    *,
    for_buckets: bool = False,
) -> dict[str, Any]:
    """Parses and validates query parameters for `GET /api/runs/{run_id}/can/{frames,buckets}`."""
    common = _parse_common_can_filters(query)
    can_ids = _parse_optional_int_list(query, "can_id", min_val=0, max_val=0x1FFFFFFF, allow_hex=True)
    can_id_prefix_raw = _query_getone(query, "can_id_prefix")
    can_id_prefix: str | None = None
    if can_id_prefix_raw is not None:
        if len(can_id_prefix_raw) > 64 or any(ord(c) < 0x20 or ord(c) == 0x7F for c in can_id_prefix_raw):
            raise ValueError("can_id_prefix must be a printable string of at most 64 characters")
        stripped_prefix = can_id_prefix_raw.strip()
        can_id_prefix = stripped_prefix if stripped_prefix else None

    ext_s = _query_getone(query, "extended")
    extended = _parse_bool_param(ext_s, "extended") if ext_s is not None else None
    rtr_s = _query_getone(query, "rtr")
    rtr = _parse_bool_param(rtr_s, "rtr") if rtr_s is not None else None
    fd_s = _query_getone(query, "fd")
    fd = _parse_bool_param(fd_s, "fd") if fd_s is not None else None

    from_ns, to_ns = _parse_time_range(query)

    params: dict[str, Any] = {
        "networks": common["networks"],
        "can_ids": can_ids,
        "can_id_prefix": can_id_prefix,
        "extended": extended,
        "rtr": rtr,
        "fd": fd,
        "pgns": common["pgns"],
        "sas": common["sas"],
        "das": common["das"],
        "da_kind": common["da_kind"],
        "from_ns": from_ns,
        "to_ns": to_ns,
    }
    if for_buckets:
        after_seq_s = _query_getone(query, "after_seq")
        params["after_seq"] = (
            _parse_int_param(after_seq_s, "after_seq", min_val=0, max_val=(1 << 63) - 1)
            if after_seq_s is not None
            else None
        )
        scan_s = _query_getone(query, "scan_limit_chunks")
        params["scan_limit_chunks"] = (
            _parse_int_param(scan_s, "scan_limit_chunks", min_val=1, max_val=256)
            if scan_s is not None
            else 64
        )
        bc_s = _query_getone(query, "bucket_count")
        params["bucket_count"] = (
            _parse_int_param(bc_s, "bucket_count", min_val=1, max_val=500)
            if bc_s is not None
            else 120
        )
    else:
        paging = _parse_paging_params(query)
        params["after_seq"] = paging["after_seq"]
        params["scan_limit_chunks"] = paging["scan_limit_chunks"]
        params["direction"] = paging["direction"]
        params["before_seq"] = paging["before_seq"]
        params["limit"] = paging["limit"]
    return params


def parse_can_latest_params(query: Any) -> dict[str, Any]:
    """Parses and validates query parameters for `GET /api/runs/{run_id}/can/latest`."""
    raw_val = _query_getone(query, "max_keys")
    if raw_val is None:
        return {}
    return {"max_keys": _parse_int_param(raw_val, "max_keys", min_val=1, max_val=65536)}


def parse_can_j1939_messages_params(query: Any) -> dict[str, Any]:
    """Parses and validates query parameters for `GET /api/runs/{run_id}/can/j1939/messages`."""
    common = _parse_common_can_filters(query)
    pgn_prefix_raw = _query_getone(query, "pgn_prefix")
    transports_raw = _query_getall(query, "transport")
    statuses_raw = _query_getall(query, "status")
    from_ns, to_ns = _parse_time_range(query)

    direction_raw = _query_getone(query, "direction")
    direction = "forward" if direction_raw is None else direction_raw
    after_at_ns_s = _query_getone(query, "after_at_ns")
    after_at_ns = _parse_int_str(after_at_ns_s, "after_at_ns") if after_at_ns_s is not None else None
    after_seq_s = _query_getone(query, "after_seq")
    after_seq = _parse_int_str(after_seq_s, "after_seq") if after_seq_s is not None else None
    before_at_ns_s = _query_getone(query, "before_at_ns")
    before_at_ns = _parse_int_str(before_at_ns_s, "before_at_ns") if before_at_ns_s is not None else None
    before_seq_s = _query_getone(query, "before_seq")
    before_seq = _parse_int_str(before_seq_s, "before_seq") if before_seq_s is not None else None
    limit_s = _query_getone(query, "limit")
    limit = _parse_int_str(limit_s, "limit") if limit_s is not None else 500
    scan_s = _query_getone(query, "scan_limit_chunks")
    scan_limit_chunks = _parse_int_str(scan_s, "scan_limit_chunks") if scan_s is not None else 64

    q = normalize_can_j1939_query_args(
        networks=common["networks"],
        pgns=common["pgns"],
        pgn_prefix=pgn_prefix_raw,
        sas=common["sas"],
        das=common["das"],
        da_kind=common["da_kind"],
        transports=transports_raw or None,
        statuses=statuses_raw or None,
        from_ns=from_ns,
        to_ns=to_ns,
        direction=direction,
        after_at_ns=after_at_ns,
        after_seq=after_seq,
        before_at_ns=before_at_ns,
        before_seq=before_seq,
        limit=limit,
        scan_limit_chunks=scan_limit_chunks,
        max_limit=2000,
        min_scan_limit_chunks=1,
        max_scan_limit_chunks=256,
        min_before_seq=1,
        max_seq=(1 << 63) - 1,
        min_ts_ns=_SINT64_MIN,
        max_ts_ns=_SINT64_MAX,
        pgn_prefix_max_len=64,
        pgn_prefix_printable_only=True,
        error_cls=ValueError,
    )

    return {
        "networks": common["networks"],
        "pgns": common["pgns"],
        "pgn_prefix": q.pgn_prefix,
        "sas": common["sas"],
        "das": common["das"],
        "da_kind": q.filter.da_kind,
        "transports": list(q.transports) if q.transports is not None else None,
        "statuses": list(q.statuses) if q.statuses is not None else None,
        "from_ns": q.filter.from_ns,
        "to_ns": q.filter.to_ns,
        "direction": q.direction,
        "after_at_ns": q.after_at_ns,
        "after_seq": q.after_seq,
        "before_at_ns": q.before_at_ns,
        "before_seq": q.before_seq,
        "limit": q.limit,
        "scan_limit_chunks": q.scan_limit_chunks,
    }


def parse_can_decode_param(query: Any) -> Literal["none", "summary"]:
    """Parses optional `?decode=none|summary` query parameter (defaults to `'none'`)."""
    raw = _query_getone(query, "decode")
    if raw is None:
        return "none"
    if raw == "none" or raw == "summary":
        return raw
    raise ValueError(f"decode must be 'none' or 'summary', got {raw!r}")


def parse_can_j1939_seq_param(raw: str) -> int:
    """Parses and validates the path parameter `{seq}` for `GET /api/runs/{run_id}/can/j1939/messages/{seq}`."""
    if not raw or not raw.isascii() or not raw.isdigit():
        raise ValueError(f"seq must be a positive integer, got {raw!r}")
    val = int(raw, 10)
    if val < 1 or val > (1 << 63) - 1:
        raise ValueError(f"seq must be between 1 and {(1 << 63) - 1}, got {val}")
    return val
