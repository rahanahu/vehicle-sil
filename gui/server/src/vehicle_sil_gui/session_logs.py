"""Bounded per-source log ring buffers, dropped-sequence tracking, staging buffers, and reconnect replay."""

from __future__ import annotations

from array import array
from bisect import bisect_left, insort
from collections import deque
from dataclasses import dataclass, field
import heapq
from itertools import islice

from .session_projection import Limits

SHARED_LOG = "*"  # the source key of the log shared by the sources after Limits.log_sources


class _DroppedSeqs:
    """The seqs of the last `size` dropped lines of one source (the largest seqs), in seq order. Lines are
    mostly dropped in seq order (the oldest kept line first); a line too long to keep is dropped when it comes,
    before older ones, and is put in its place."""

    def __init__(self, size: int):
        self.size = size
        self.data = array("q")
        self.start = 0  # data[start:] are recorded; data[:start] were pushed out and are removed in bulk

    def add(self, seq: int) -> None:
        if self.size <= 0:
            return
        if len(self) and seq < self.data[-1]:
            insort(self.data, seq, lo=self.start)
        else:
            self.data.append(seq)
        if len(self) > self.size:
            self.start += 1
        if self.start >= self.size:
            del self.data[:self.start]
            self.start = 0

    def __len__(self) -> int:
        return len(self.data) - self.start

    def oldest(self) -> int | None:
        return self.data[self.start] if len(self) else None

    def count_from(self, seq: int) -> int:
        """How many of the recorded seqs are >= seq."""
        return len(self.data) - bisect_left(self.data, seq, lo=self.start)


class _Log:
    """The lines kept of one source, with the launcher's log_dropped events among them (markers: where the
    launcher could not write lines of this source; one event can stand in the logs of several sources)."""

    __slots__ = ("lines", "bytes", "dropped", "ring", "markers", "launcher_dropped",
                 "prestart_dropped", "prestart_seq")

    def __init__(self, ring_size: int):
        self.lines: deque[tuple[int, int, dict]] = deque()  # (seq, size, event)
        self.bytes = 0
        self.dropped = 0  # lines this server did not keep
        self.ring = _DroppedSeqs(ring_size)
        self.markers = 0  # log_dropped events in lines
        self.launcher_dropped = 0  # lines the launcher did not write (log_dropped)
        self.prestart_dropped = 0  # lines dropped while pre-start buffering before session registration
        self.prestart_seq = 0  # stream_seq boundary at which prestart_dropped was accounted

    @property
    def kept(self) -> int:
        return len(self.lines) - self.markers

    def drop_oldest(self, *, record_ring: bool = True) -> int:
        seq, size, event = self.lines.popleft()
        self.bytes -= size
        if event["event"] == "log_dropped":
            self.markers -= 1
        else:
            self.drop(seq, record_ring=record_ring)
        return size

    def drop(self, seq: int, *, record_ring: bool = True) -> None:
        self.dropped += 1
        if record_ring:
            self.ring.add(seq)

    def dropped_from(self, seq: int | None) -> tuple[int, bool]:
        """(dropped lines with a seq >= seq, whether the count is exact)."""
        if seq is None:
            return self.dropped + self.prestart_dropped, True
        n = self.ring.count_from(seq)
        exact = not (self.dropped > len(self.ring) and (not len(self.ring) or self.ring.oldest() > seq))
        if self.prestart_dropped and self.prestart_seq >= seq:
            n += self.prestart_dropped
        return n, exact


@dataclass
class _Staging:
    """Pre-start staging buffers; allocated on Session only while staged=True and detached on commit."""

    order: int = 0
    last_seq: int | None = None
    items: deque[tuple[int, tuple]] = field(default_factory=deque)
    markers: deque[tuple[int, int, dict]] = field(default_factory=deque)
    marker_bytes: int = 0
    heartbeat: tuple[int, dict, int] | None = None
    problem_counts: dict[str, int] = field(default_factory=lambda: {"launcher": 0, "server": 0})
    omitted_problems: int = 0
    line_too_long_seen: bool = False
    decision: bool = False
    passed_check: dict | None = None
    failed_check: dict | None = None
    discarded: bool = False
    cleanup_called: bool = False
    logs: list[tuple[int, tuple]] = field(default_factory=list)
    source_order: tuple[str, ...] = ()
    prestart_counts: tuple[tuple[str, int], ...] = ()

    def next_order(self) -> int:
        self.order += 1
        return self.order

    def settle(self, *, passed: dict | None = None, failed: dict | None = None) -> None:
        if not self.decision:
            self.passed_check, self.failed_check, self.decision = passed, failed, True

    def merged_items(self) -> list[tuple]:
        streams: list[object] = [self.items]
        if self.logs:
            streams.append(self.logs)
        if self.markers:
            streams.append(((o, ("event", ev, sz)) for o, sz, ev in self.markers))
        if self.heartbeat is not None:
            streams.append([(self.heartbeat[0], ("event", self.heartbeat[1], self.heartbeat[2]))])
        return [item for _, item in heapq.merge(*streams, key=lambda entry: entry[0])]


class _LogStore:
    """Per-source bounded log ring buffers, byte/line eviction, pre-start folding, and reconnect delta replay."""

    def __init__(self, limits: Limits):
        self.limits = limits
        self.logs: dict[str, _Log] = {}
        self.total_bytes = 0

    def clear(self) -> None:
        self.logs.clear()
        self.total_bytes = 0

    def log_of(self, source: str) -> _Log:
        if source not in self.logs and len(self.logs) >= self.limits.log_sources:
            source = SHARED_LOG
        log = self.logs.get(source)
        if log is None:
            log = self.logs[source] = _Log(self.limits.dropped_seqs)
        return log

    def log_key(self, source: str) -> str:
        """The name under which the log lines of a source are counted in the summary."""
        return source if source in self.logs else SHARED_LOG

    def keep_log(self, event: dict, size: int, stream_seq: int, *, record_ring: bool) -> None:
        log = self.log_of(event["source"])
        cap_bytes = min(self.limits.log_line_bytes, self.limits.log_bytes_per_source, self.limits.log_bytes)
        if self.limits.log_lines_per_source <= 0 or size > cap_bytes:
            log.drop(stream_seq, record_ring=record_ring)
            return
        log.lines.append((stream_seq, size, event))
        log.bytes += size
        self.total_bytes += size
        self._trim(log, record_ring=record_ring)

    def stage_marker(self, st: _Staging, event: dict, size: int) -> None:
        """Holds staged log_dropped markers in one bounded deque so oversized/evicted markers fold once into
        prestart_dropped without touching per-source log.lines or launcher_dropped."""
        def fold(ev: dict) -> None:
            for source, count in ev["sources"].items():
                if count > 0:
                    self.log_of(source).prestart_dropped += count

        max_bytes = min(self.limits.log_bytes_per_source, self.limits.log_bytes)
        if self.limits.log_lines_per_source <= 0 or size > self.limits.log_line_bytes or size > max_bytes:
            fold(event)
            return
        st.markers.append((st.next_order(), size, event))
        st.marker_bytes += size
        while st.markers and (len(st.markers) > self.limits.log_lines_per_source or st.marker_bytes > max_bytes):
            _, sz, old = st.markers.popleft()
            st.marker_bytes -= sz
            fold(old)

    def keep_marker(self, event: dict, size: int, stream_seq: int, *, record_ring: bool) -> None:
        """A log_dropped event: counted in the dropped lines of each source it names, and kept in their logs
        where it came (once per log), so that a screen that connects later shows the gap in the same place."""
        counts: dict[int, list] = {}
        for source, count in event["sources"].items():
            log = self.log_of(source)
            counts.setdefault(id(log), [log, 0])[1] += count
        for log, count in counts.values():
            log.launcher_dropped += count
            if size > self.limits.log_line_bytes:
                continue
            log.lines.append((stream_seq, size, event))
            log.markers += 1
            log.bytes += size
            self.total_bytes += size
            self._trim(log, record_ring=record_ring)

    def _trim(self, log: _Log, *, record_ring: bool) -> None:
        while len(log.lines) > self.limits.log_lines_per_source or log.bytes > self.limits.log_bytes_per_source:
            self.total_bytes -= log.drop_oldest(record_ring=record_ring)
        while self.total_bytes > self.limits.log_bytes:  # all sources: the oldest line first
            oldest = min((l for l in self.logs.values() if l.lines), key=lambda l: l.lines[0][0])
            self.total_bytes -= oldest.drop_oldest(record_ring=record_ring)

    def snapshot_and_clear_for_staging(self, st: _Staging) -> None:
        st.source_order = tuple(src for src in self.logs if src != SHARED_LOG)
        st.prestart_counts = tuple(
            (src, n) for src, log in self.logs.items() if (n := log.dropped + log.prestart_dropped) > 0
        )
        st.logs = sorted(
            ((o, ("event", ev, sz)) for log in self.logs.values() for o, sz, ev in log.lines),
            key=lambda entry: entry[0],
        )
        self.clear()

    def apply_prestart_dropped(self, st: _Staging, *, run_id: str, prestart_seq: int) -> list[dict]:
        """Restores pre-start log buckets when drops occurred and returns an out-of-band `dropped` notice."""
        if not st.prestart_counts:
            return []
        for src in st.source_order:
            self.log_of(src)
        reported: dict[str, int] = {}
        for src, count in st.prestart_counts:
            log = self.log_of(src)
            log.prestart_dropped += count
            log.prestart_seq = prestart_seq
            reported[src] = reported.get(src, 0) + count
        return [{"type": "dropped", "run_id": run_id, "reason": "not-kept", "log": reported,
                 "at_least": [], "events": 0}]

    def clamp_prestart_seq(self, seq: int) -> None:
        """Clamps prestart_seq to the current stream head when zero stamped frames followed `variables`."""
        for log in self.logs.values():
            if log.prestart_seq > seq:
                log.prestart_seq = seq

    def summary(self) -> dict[str, dict[str, int]]:
        return {
            source: {"kept": log.kept, "dropped": log.dropped + log.prestart_dropped + log.launcher_dropped}
            for source, log in self.logs.items()
        }

    def replay(self, run_id: str, after_stream_seq: int | None) -> tuple[dict | None, list[dict]]:
        """(the dropped message, or None when nothing is missing; the log events to send), for a screen that
        has everything up to after_stream_seq (None: nothing)."""
        from_seq = None if after_stream_seq is None else after_stream_seq + 1
        counts, at_least = {}, []
        for source, log in self.logs.items():
            n, exact = log.dropped_from(from_seq)
            if n:
                counts[source] = n
            if not exact:
                at_least.append(source)
        start = from_seq or 0
        streams = []
        for log in self.logs.values():
            first = bisect_left(log.lines, start, key=lambda line: line[0]) if start else 0
            streams.append(islice(log.lines, first, None))
        events, last = [], -1
        for sseq, _, e in heapq.merge(*streams, key=lambda item: item[0]):
            if sseq != last:  # a log_dropped kept in the logs of several sources is sent once
                events.append({"type": "event", "stream_seq": sseq, "run_id": run_id, "event": e})
                last = sseq
        dropped = None
        if counts or at_least:
            dropped = {"type": "dropped", "run_id": run_id, "reason": "not-kept", "log": counts,
                       "at_least": at_least, "events": 0}
        return dropped, events
