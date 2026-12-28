# SPDX-License-Identifier: MIT
"""Pure write-operation response verification helpers (`python -S` safe, zero gRPC imports)."""
from __future__ import annotations

import dataclasses
import math
from typing import Any, Dict, List, Literal, Mapping, Optional, Protocol, Sequence

from ._time_plan import AppliedTimeWindow
from .sim_time import SimTime

OPEN_STATUSES: frozenset[str] = frozenset(("sent", "queued", "disconnected"))
FINAL_STATUSES: frozenset[str] = frozenset((
    "applied",
    "late",
    "rejected",
    "cancelled",
    "invalid",
    "busy",
    "unknown",
))
VALID_STATUSES: frozenset[str] = OPEN_STATUSES | FINAL_STATUSES
# Valid non-unspecified wire pb.TargetStatus enum values (control.proto: 1..10).
VALID_RAW_TARGET_STATUSES: frozenset[int] = frozenset(range(1, 11))


class TargetLike(Protocol):
    @property
    def peer(self) -> str: ...
    @property
    def status(self) -> str: ...
    @property
    def applied_at(self) -> Optional[SimTime]: ...
    @property
    def late(self) -> bool: ...
    @property
    def reason(self) -> str: ...
    @property
    def applied_writes(self) -> Optional[int]: ...
    @property
    def failed_write(self) -> Optional[int]: ...


class OperationLike(Protocol):
    @property
    def seq(self) -> int: ...
    @property
    def targets(self) -> Sequence[TargetLike]: ...
    @property
    def done(self) -> bool: ...


@dataclasses.dataclass(frozen=True, slots=True)
class OperationCheck:
    """Outcome of verifying one `Operation` reply against request & stage invariants."""

    ok: bool
    own_operation: bool
    outcome: Literal["ok", "reported", "unknown"]
    message: str = ""
    reason: str = ""
    failed_targets: tuple[Any, ...] = ()


def peer_write_counts_from_request(request: Any) -> Dict[str, int]:
    """Count writes per peer in a protobuf `WriteRequest`."""
    counts: Dict[str, int] = {}
    for w in request.writes:
        counts[w.peer] = counts.get(w.peer, 0) + 1
    return counts


def requests_match(sent_request: Any, reply_request: Any) -> Optional[str]:
    """Verify exact equality between the sent protobuf `WriteRequest` and `Operation.request`.

    Returns `None` on exact match, or a diagnostic mismatch string.
    """
    if sent_request.HasField("at_ns") != reply_request.HasField("at_ns"):
        return "Operation.request at_ns presence does not match sent WriteRequest"
    if sent_request.HasField("at_ns") and sent_request.at_ns != reply_request.at_ns:
        return (
            f"Operation.request at_ns={reply_request.at_ns} does not match "
            f"sent at_ns={sent_request.at_ns}"
        )
    if int(sent_request.late) != int(reply_request.late):
        return (
            f"Operation.request late={int(reply_request.late)} does not match "
            f"sent late={int(sent_request.late)}"
        )
    if len(sent_request.writes) != len(reply_request.writes):
        return (
            f"Operation.request write count {len(reply_request.writes)} does not match "
            f"sent count {len(sent_request.writes)}"
        )
    for idx, (sw, rw) in enumerate(zip(sent_request.writes, reply_request.writes)):
        if sw.peer != rw.peer or sw.name != rw.name:
            return (
                f"Operation.request write[{idx}] target ({rw.peer!r}, {rw.name!r}) does not match "
                f"sent ({sw.peer!r}, {sw.name!r})"
            )
        sw_has_item = sw.HasField("item")
        rw_has_item = rw.HasField("item")
        sw_has_val = sw.HasField("value")
        rw_has_val = rw.HasField("value")
        if sw_has_item != rw_has_item or sw_has_val != rw_has_val:
            return f"Operation.request write[{idx}] value/item kind does not match sent write"
        if sw_has_item:
            if sw.item != rw.item:
                return f"Operation.request write[{idx}] item {rw.item!r} does not match sent {sw.item!r}"
        else:
            sk = sw.value.WhichOneof("kind")
            rk = rw.value.WhichOneof("kind")
            if sk != rk or not sk:
                return f"Operation.request write[{idx}] Value kind {rk!r} does not match sent {sk!r}"
            sv = getattr(sw.value, sk)
            rv = getattr(rw.value, rk)
            if sk == "d" and not math.isfinite(rv):
                return f"Operation.request write[{idx}] returned non-finite float value {rv!r}"
            if sv != rv:
                return f"Operation.request write[{idx}] value {rv!r} does not match sent {sv!r}"
    sent_targets = tuple(getattr(sent_request, "targets", ()))
    reply_targets = tuple(getattr(reply_request, "targets", ()))
    if len(sent_targets) != len(reply_targets):
        return (
            f"Operation.request target count {len(reply_targets)} does not match "
            f"sent count {len(sent_targets)}"
        )
    for idx, (st, rt) in enumerate(zip(sent_targets, reply_targets)):
        if (
            st.peer != rt.peer
            or st.incarnation != rt.incarnation
            or int(st.connection_id) != int(rt.connection_id)
        ):
            return (
                f"Operation.request target[{idx}] ({rt.peer!r}, {rt.incarnation!r}, {int(rt.connection_id)}) "
                f"does not match sent ({st.peer!r}, {st.incarnation!r}, {int(st.connection_id)})"
            )
    return None


def _check_target_invariants(
    target: TargetLike,
    *,
    expected_count: int,
    req_at_ns: Optional[int],
    req_late_is_reject: bool,
    applied_window: Optional[AppliedTimeWindow],
    prev_applied: Optional[TargetLike],
) -> Optional[str]:
    st = target.status
    if st not in VALID_STATUSES:
        return f"target {target.peer!r} has invalid status {st!r}"

    if prev_applied is not None:
        if (
            target.status != prev_applied.status
            or target.applied_at != prev_applied.applied_at
            or target.late != prev_applied.late
            or target.applied_writes != prev_applied.applied_writes
            or target.failed_write != prev_applied.failed_write
            or target.reason != prev_applied.reason
        ):
            return (
                f"target {target.peer!r} terminal applied result changed between queued and done "
                f"(was applied_at={prev_applied.applied_at}, now status={target.status!r} "
                f"applied_at={target.applied_at})"
            )

    if st in OPEN_STATUSES:
        if target.applied_at is not None:
            return f"open target {target.peer!r} ({st}) unexpectedly reported applied_at={target.applied_at}"
        if target.applied_writes is not None:
            return f"open target {target.peer!r} ({st}) unexpectedly reported applied_writes={target.applied_writes}"
        if target.failed_write is not None:
            return f"open target {target.peer!r} ({st}) unexpectedly reported failed_write={target.failed_write}"
        return None

    if st == "applied":
        if target.applied_writes is None or target.applied_writes != expected_count:
            return (
                f"applied target {target.peer!r} reported applied_writes={target.applied_writes}, "
                f"expected {expected_count}"
            )
        if target.failed_write is not None:
            return f"applied target {target.peer!r} unexpectedly reported failed_write={target.failed_write}"
        if target.applied_at is None or target.applied_at.ns < 0:
            return f"applied target {target.peer!r} missing valid non-negative applied_at ({target.applied_at})"
        if req_at_ns is not None and target.applied_at.ns < req_at_ns:
            return (
                f"applied target {target.peer!r} applied at {target.applied_at} "
                f"before requested at {SimTime(req_at_ns)}"
            )
        if req_late_is_reject and target.late:
            return f"applied target {target.peer!r} reported late=True under late='reject'"
        if applied_window is not None:
            x_ns = target.applied_at.ns
            if target.late:
                return f"composite write target {target.peer!r} unexpectedly reported late=True"
            if applied_window.initial_hold:
                if x_ns != 0:
                    return (
                        f"initial-hold write target {target.peer!r} applied at {target.applied_at}, expected 0 ms"
                    )
            else:
                if not (applied_window.start_ns < x_ns <= applied_window.target_ns):
                    return (
                        f"composite write target {target.peer!r} applied at {target.applied_at}, "
                        f"outside ({SimTime(applied_window.start_ns)}, {SimTime(applied_window.target_ns)}]"
                    )
                expected_at = applied_window.expected_peer_at_ns.get(target.peer)
                if expected_at is not None and x_ns != expected_at:
                    return (
                        f"composite write target {target.peer!r} applied at {target.applied_at}, "
                        f"expected first reachable cycle {SimTime(expected_at)}"
                    )
        return None

    # Non-applied terminal statuses must never report applied_at:
    if target.applied_at is not None:
        return f"non-applied target {target.peer!r} ({st}) unexpectedly reported applied_at={target.applied_at}"

    if st in ("late", "busy", "invalid"):
        if target.applied_writes is not None and target.applied_writes != 0:
            return f"target {target.peer!r} ({st}) reported non-zero applied_writes={target.applied_writes}"
        if st == "invalid":
            if target.failed_write is not None and not (0 <= target.failed_write < expected_count):
                return (
                    f"invalid target {target.peer!r} reported out-of-range failed_write={target.failed_write} "
                    f"(expected 0..{expected_count - 1})"
                )
        elif target.failed_write is not None:
            return f"target {target.peer!r} ({st}) unexpectedly reported failed_write={target.failed_write}"
        return None

    if st == "rejected":
        if target.applied_writes is not None and not (0 <= target.applied_writes < expected_count):
            return (
                f"rejected target {target.peer!r} reported out-of-range applied_writes={target.applied_writes} "
                f"(expected 0..{expected_count - 1})"
            )
        if target.failed_write is not None:
            if not (0 <= target.failed_write < expected_count):
                return (
                    f"rejected target {target.peer!r} reported out-of-range failed_write={target.failed_write} "
                    f"(expected 0..{expected_count - 1})"
                )
            if target.applied_writes is not None and target.failed_write != target.applied_writes:
                return (
                    f"rejected target {target.peer!r} has inconsistent applied_writes={target.applied_writes} "
                    f"and failed_write={target.failed_write}"
                )
        return None

    if st == "cancelled":
        if target.applied_writes is not None and not (0 <= target.applied_writes < expected_count):
            return (
                f"cancelled target {target.peer!r} reported out-of-range applied_writes={target.applied_writes} "
                f"(expected None or 0..{expected_count - 1})"
            )
        if target.failed_write is not None:
            return f"cancelled target {target.peer!r} unexpectedly reported failed_write={target.failed_write}"
        return None

    if st == "unknown":
        if target.applied_writes is not None or target.failed_write is not None:
            return (
                f"unknown target {target.peer!r} unexpectedly reported "
                f"applied_writes={target.applied_writes}, failed_write={target.failed_write}"
            )
        return None

    return f"unhandled target status {st!r}"


def _check_raw_targets(raw_reply: Any, op: OperationLike) -> Optional[str]:
    raw_targets = getattr(raw_reply, "targets", None)
    if raw_targets is None:
        return None
    if len(raw_targets) != len(op.targets):
        return (
            f"operation {op.seq} raw target count {len(raw_targets)} does not match "
            f"decoded target count {len(op.targets)}"
        )
    for raw_t in raw_targets:
        raw_status = raw_t.status
        if isinstance(raw_status, bool) or not isinstance(raw_status, int) or raw_status not in VALID_RAW_TARGET_STATUSES:
            return f"target {raw_t.peer!r} has invalid wire TargetStatus {raw_status!r}"
    return None


def _check_targets_and_done(
    op: OperationLike,
    *,
    peer_write_counts: Mapping[str, int],
    req_at_ns: Optional[int],
    req_late_is_reject: bool,
    applied_window: Optional[AppliedTimeWindow],
    prev_applied: Optional[Mapping[str, TargetLike]],
) -> Optional[str]:
    if not peer_write_counts:
        return "operation has no expected target peers"
    if not op.targets:
        return f"operation {op.seq} returned empty targets"
    if len(op.targets) != len(peer_write_counts):
        return (
            f"operation {op.seq} target count {len(op.targets)} does not match "
            f"expected count {len(peer_write_counts)}"
        )
    seen_peers: set[str] = set()
    for target in op.targets:
        if target.peer in seen_peers:
            return f"operation {op.seq} contains duplicate target row for peer {target.peer!r}"
        seen_peers.add(target.peer)
        if target.peer not in peer_write_counts:
            return f"operation {op.seq} returned unexpected target peer {target.peer!r}"
        err = _check_target_invariants(
            target,
            expected_count=peer_write_counts[target.peer],
            req_at_ns=req_at_ns,
            req_late_is_reject=req_late_is_reject,
            applied_window=applied_window,
            prev_applied=prev_applied.get(target.peer) if prev_applied is not None else None,
        )
        if err is not None:
            return err
    if seen_peers != set(peer_write_counts):
        missing = sorted(set(peer_write_counts) - seen_peers)
        return f"operation {op.seq} missing target peer(s): {missing!r}"
    all_final = all(t.status in FINAL_STATUSES for t in op.targets)
    if bool(op.done) != all_final:
        return (
            f"operation {op.seq} has inconsistent done={op.done} for target statuses "
            f"{[t.status for t in op.targets]!r}"
        )
    return None


def _verify_operation_common(
    raw_reply: Any,
    op: OperationLike,
    *,
    expected_seq: int,
    sent_request: Any,
    peer_write_counts: Mapping[str, int],
    op_label: str,
    prev_applied: Optional[Mapping[str, TargetLike]] = None,
    applied_window: Optional[AppliedTimeWindow] = None,
) -> Optional[OperationCheck]:
    """Validate `seq`, `request` match, raw target statuses, and structural target/done invariants."""
    if op.seq != expected_seq:
        return OperationCheck(
            ok=False,
            own_operation=False,
            outcome="unknown",
            message=f"received {op_label} for seq {op.seq}, expected seq {expected_seq}",
            reason="seq-mismatch",
        )
    if not raw_reply.HasField("request"):
        return OperationCheck(
            ok=False,
            own_operation=False,
            outcome="unknown",
            message=f"{op_label} for seq {expected_seq} omitted request payload",
            reason="request-mismatch",
        )
    req_err = requests_match(sent_request, raw_reply.request)
    if req_err is not None:
        return OperationCheck(
            ok=False,
            own_operation=False,
            outcome="unknown",
            message=f"{op_label} for seq {expected_seq} request mismatch: {req_err}",
            reason="request-mismatch",
        )

    req_at_ns = int(sent_request.at_ns) if sent_request.HasField("at_ns") else None
    req_late_is_reject = int(sent_request.late) != 2  # LATE_POLICY_APPLY_NEXT == 2

    struct_err = _check_raw_targets(raw_reply, op)
    if struct_err is None:
        struct_err = _check_targets_and_done(
            op,
            peer_write_counts=peer_write_counts,
            req_at_ns=req_at_ns,
            req_late_is_reject=req_late_is_reject,
            applied_window=applied_window,
            prev_applied=prev_applied,
        )
    if struct_err is not None:
        return OperationCheck(
            ok=False,
            own_operation=True,
            outcome="unknown",
            message=struct_err,
            reason="inconsistent-operation",
        )
    return None


def verify_write_operation(
    raw_reply: Any,
    op: OperationLike,
    *,
    expected_seq: int,
    sent_request: Any,
    peer_write_counts: Mapping[str, int],
    stage: Literal["queued", "done"],
    prev_applied: Optional[Mapping[str, TargetLike]] = None,
    applied_window: Optional[AppliedTimeWindow] = None,
) -> OperationCheck:
    """Verify an `Operation` reply against the original sent `WriteRequest` and stage contract.

    Returns an `OperationCheck`:
    - `own_operation=False` when `seq` or `Operation.request` does not match the sent request
      (callers MUST NOT overwrite `last_op` with a foreign operation).
    - `outcome="ok"` when the stage succeeded completely.
    - `outcome="reported"` when the server reported one or more failing target statuses.
    - `outcome="unknown"` when the reply is structurally inconsistent or violates applied-time rules.
    """
    common_err = _verify_operation_common(
        raw_reply,
        op,
        expected_seq=expected_seq,
        sent_request=sent_request,
        peer_write_counts=peer_write_counts,
        op_label="Operation",
        prev_applied=prev_applied,
        applied_window=applied_window,
    )
    if common_err is not None:
        return common_err

    if stage == "queued":
        still_sent = [t for t in op.targets if t.status == "sent"]
        if still_sent:
            return OperationCheck(
                ok=False,
                own_operation=True,
                outcome="unknown",
                message=(
                    f"WaitOperation(queued) for seq {expected_seq} returned while target(s) still 'sent': "
                    f"{[t.peer for t in still_sent]!r}"
                ),
                reason="not-queued",
            )
        failed = tuple(t for t in op.targets if t.status not in ("queued", "applied"))
        if failed:
            return OperationCheck(
                ok=False,
                own_operation=True,
                outcome="reported",
                reason=failed[0].status,
                failed_targets=failed,
            )
        return OperationCheck(ok=True, own_operation=True, outcome="ok")

    # stage == "done"
    if not op.done:
        return OperationCheck(
            ok=False,
            own_operation=True,
            outcome="unknown",
            message=f"WaitOperation(done) for seq {expected_seq} returned with done=False",
            reason="not-done",
        )
    failed = tuple(t for t in op.targets if t.status != "applied")
    if failed:
        return OperationCheck(
            ok=False,
            own_operation=True,
            outcome="reported",
            reason=failed[0].status,
            failed_targets=failed,
        )
    return OperationCheck(ok=True, own_operation=True, outcome="ok")


def verify_intake_operation(
    raw_reply: Any,
    op: OperationLike,
    *,
    expected_seq: int,
    sent_request: Any,
    peer_write_counts: Mapping[str, int],
) -> Optional[str]:
    """Verify an immediate post-intake `Operation` snapshot returned in `WriteReply.operation`.

    Checks exact `seq` and `request` match against `sent_request`, valid wire target statuses,
    target completeness/uniqueness, per-target invariants (allowing open `"sent"` / `"queued"` /
    `"disconnected"` and immediate terminal statuses like `"invalid"` / `"busy"` while forbidding
    `applied_at` / `applied_writes` / `failed_write` on open statuses), and `done` consistency.
    Returns `None` when valid, or an error string describing the protocol violation.
    """
    common_err = _verify_operation_common(
        raw_reply,
        op,
        expected_seq=expected_seq,
        sent_request=sent_request,
        peer_write_counts=peer_write_counts,
        op_label="WriteReply.operation",
    )
    return None if common_err is None else common_err.message


def verify_low_operation_reply(
    raw_reply: Any,
    op: OperationLike,
    *,
    expected_seq: int,
    wait_until: Optional[Literal["queued", "done"]] = None,
) -> Optional[str]:
    """Verify internal consistency of a `low.operation(seq)` or `low.wait(seq, until=...)` reply.

    Because the caller did not supply the original `WriteRequest`, this verifies `seq`,
    self-consistency with `raw_reply.request`, target completeness/uniqueness, per-target
    invariants, `done` consistency, and stage satisfaction (without attaching a foreign op).
    Returns `None` when valid, or an error string describing the inconsistency.
    """
    if op.seq != expected_seq:
        return f"received Operation for seq {op.seq}, expected seq {expected_seq}"
    if not raw_reply.HasField("request") or len(raw_reply.request.writes) == 0:
        return f"operation {expected_seq} reply has missing or empty request"
    counts: Dict[str, int] = {}
    for idx, w in enumerate(raw_reply.request.writes):
        if not w.peer or not w.name:
            return f"operation {expected_seq} request write[{idx}] has empty peer or variable name"
        has_val = w.HasField("value")
        has_item = w.HasField("item")
        if has_val == has_item:
            return (
                f"operation {expected_seq} request write[{idx}] must set exactly one of value or item "
                f"(value={has_val}, item={has_item})"
            )
        if has_item:
            if not w.item:
                return f"operation {expected_seq} request write[{idx}] has empty item name"
        else:
            vk = w.value.WhichOneof("kind")
            if not vk:
                return f"operation {expected_seq} request write[{idx}] has unset Value kind"
            if vk == "d" and not math.isfinite(w.value.d):
                return f"operation {expected_seq} request write[{idx}] has non-finite float value {w.value.d!r}"
        counts[w.peer] = counts.get(w.peer, 0) + 1
    req_late = int(raw_reply.request.late)
    if req_late not in (0, 1, 2):
        return f"operation {expected_seq} request has invalid late policy {req_late}"
    seen_target_peers: set[str] = set()
    for idx, rt in enumerate(getattr(raw_reply.request, "targets", ())):
        if not rt.peer:
            return f"operation {expected_seq} request target[{idx}] has empty peer name"
        if rt.peer in seen_target_peers:
            return f"operation {expected_seq} request contains duplicate target peer {rt.peer!r}"
        seen_target_peers.add(rt.peer)
        if int(rt.connection_id) < 0:
            return f"operation {expected_seq} request target[{idx}] has negative connection_id {rt.connection_id}"
    req_at_ns = int(raw_reply.request.at_ns) if raw_reply.request.HasField("at_ns") else None
    req_late_is_reject = req_late != 2

    struct_err = _check_raw_targets(raw_reply, op)
    if struct_err is None:
        struct_err = _check_targets_and_done(
            op,
            peer_write_counts=counts,
            req_at_ns=req_at_ns,
            req_late_is_reject=req_late_is_reject,
            applied_window=None,
            prev_applied=None,
        )
    if struct_err is not None:
        return struct_err

    if wait_until == "queued":
        still_sent = [t.peer for t in op.targets if t.status == "sent"]
        if still_sent:
            return f"WaitOperation(queued) for seq {expected_seq} returned while target(s) still 'sent': {still_sent!r}"
    elif wait_until == "done":
        if not op.done:
            return f"WaitOperation(done) for seq {expected_seq} returned with done=False"
    return None
