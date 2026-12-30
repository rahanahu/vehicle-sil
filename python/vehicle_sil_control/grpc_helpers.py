# SPDX-License-Identifier: MIT
"""Shared gRPC Control API helpers (stub resolution, metadata constants, token redaction,
trailing reason extraction, and Protobuf conversions) for `vehicle_sil_control` and `vehicle_sil_gui`.

Top-level imports use only the Python standard library so importing this module is `python -S` safe.
"""
from __future__ import annotations

import importlib
import importlib.util
import logging
import math
import os
import re
import secrets
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any, Mapping, Sequence

from .can_log import _NS_PER_MS, _decode_j1939_id, _format_can_id_hex

INT64_MIN: int = -(1 << 63)
INT64_MAX: int = (1 << 63) - 1
UINT64_MAX: int = (1 << 64) - 1

STUBS_VARIABLE: str = "VEHICLE_SIL_CONTROL_STUBS"
RUN_KEY: str = "vehicle-sil-run"
RUN_METADATA: str = RUN_KEY
REASON_KEY: str = "vehicle-sil-reason"
REASON_METADATA: str = REASON_KEY
REASON_RUN_CHANGED: str = "run-changed"
BOUND_WRITE_FEATURE: str = "bound-write-v1"
PEER_CONTROL_FEATURE: str = "peer-control-v1"
LOCAL_PEER_START_FEATURE: str = "local-peer-start-v1"
LOCAL_PEER_PREPARE_FEATURE: str = "local-peer-prepare-v1"
SCENARIO_CLIENT: str = "scenario"
PROTO: Path = Path("vehicle_sil") / "control" / "v1" / "control.proto"
ROLE_LINE: str = "operator vehicle-sil-gui {token}\n"
ADDRESS = re.compile(r"127\.0\.0\.1:(\d{1,5})")

log = logging.getLogger("vehicle_sil_gui")


def repository(anchor: Path | None = None) -> Path | None:
    """The repository root containing `proto/vehicle_sil/control/v1/control.proto`, or None."""
    start = (anchor or Path(__file__)).resolve()
    for parent in start.parents:
        if (parent / "proto" / PROTO).is_file():
            return parent
    return None


def generate_stubs(root: Path, out: Path) -> None:
    """Generate gRPC stubs from `root / "proto"` into `out` using `vehicle_sil_control.generate`."""
    path = root / "python" / "vehicle_sil_control" / "generate.py"
    spec = importlib.util.spec_from_file_location("_vehicle_sil_control_generate", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.generate(root / "proto", out)


_UNSET = object()


def resolve_stubs_directory(
    *,
    root: Path | None | object = _UNSET,
    error_cls: type[Exception] = ImportError,
    allow_package_generated: bool = True,
) -> tuple[Path, bool]:
    """Locate or generate the Control API gRPC stubs directory.
    Returns `(stubs_dir, made_temporary)`."""
    explicit = os.environ.get(STUBS_VARIABLE)
    if explicit:
        explicit_path = Path(explicit)
        if not (explicit_path / PROTO.with_name("control_pb2.py")).is_file():
            raise error_cls(
                f"{STUBS_VARIABLE}={explicit} has no {PROTO.with_name('control_pb2.py')}: make the "
                "stubs with `python -m vehicle_sil_control.generate --out <directory>`"
            )
        return explicit_path, False
    repo = repository() if root is _UNSET else root
    assert repo is None or isinstance(repo, Path)
    generated = repo / "python" / "vehicle_sil_control" / "_generated" if repo is not None else None
    if repo is not None:
        out = Path(tempfile.mkdtemp(prefix="vehicle-sil-gui-stubs-"))
        try:
            generate_stubs(repo, out)
            return out, True
        except ImportError:
            shutil.rmtree(out, ignore_errors=True)
        except Exception as e:
            shutil.rmtree(out, ignore_errors=True)
            log.warning("making the Control API stubs failed (%s)", e)
    if generated is not None and (generated / PROTO.with_name("control_pb2.py")).is_file():
        return generated, False
    if allow_package_generated:
        pkg_generated = Path(__file__).resolve().parent / "_generated"
        if (pkg_generated / PROTO.with_name("control_pb2.py")).is_file():
            return pkg_generated, False
    where = (
        "this GUI server does not run from the vehicle-sil repository, which has the proto file they are made from"
        if repo is None
        else "grpcio-tools is not installed (`uv sync` installs it)"
    )
    raise error_cls(
        f"the Control API stubs are missing ({where}): run the GUI server from the repository after "
        "`uv sync`, or make the stubs there with `python -m vehicle_sil_control.generate --out "
        f"<directory>` and set {STUBS_VARIABLE} to that directory"
    )


def import_stubs(
    stubs: Path,
    made: bool = False,
    *,
    error_cls: type[Exception] = ImportError,
) -> tuple[Any, Any]:
    """Import `(control_pb2, control_pb2_grpc)` from `stubs`, removing temporary directories if `made`."""
    if str(stubs) not in sys.path:
        sys.path.insert(0, str(stubs))
    try:
        pb = importlib.import_module("vehicle_sil.control.v1.control_pb2")
        rpc = importlib.import_module("vehicle_sil.control.v1.control_pb2_grpc")
    except Exception as e:
        raise error_cls(
            f"the Control API stubs in {stubs} cannot be loaded ({type(e).__name__}: {e}): make them "
            "again with `python -m vehicle_sil_control.generate` (docs/control-api.md)"
        ) from None
    finally:
        if made:
            if str(stubs) in sys.path:
                sys.path.remove(str(stubs))
            shutil.rmtree(stubs, ignore_errors=True)
    return pb, rpc


def credentials_file(*, role_line: str = ROLE_LINE, prefix: str = "vehicle-sil-gui-control-") -> tuple[Path, str]:
    """Create a user-only temporary credentials file and return `(path, token)`."""
    token = secrets.token_urlsafe(32)
    fd, name = tempfile.mkstemp(prefix=prefix, suffix=".txt")
    try:
        with os.fdopen(fd, "w", encoding="ascii", newline="\n") as f:
            f.write(role_line.format(token=token))
    except BaseException:
        remove_file(Path(name))
        raise
    return Path(name), token


def remove_file(path: Path | None) -> bool:
    """Remove `path`; returns True if gone or None, False if still held open."""
    if path is None:
        return True
    try:
        path.unlink()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return True


def check_loopback_address(address: object) -> str:
    """Validate that `address` is `127.0.0.1:<1..65535>`."""
    m = ADDRESS.fullmatch(address) if isinstance(address, str) else None
    if m is None or not 0 < int(m.group(1)) <= 65535:
        raise ValueError("the launcher's control_server event names an address that is not 127.0.0.1:<port>")
    return address


def redact_token(text: str, token: str | None) -> str:
    """Replace `token` in `text` with `<token>`."""
    return text.replace(token, "<token>") if token else text


def trailing_reason(err: object) -> str | None:
    """Extract `vehicle-sil-reason` from a gRPC RpcError's trailing metadata."""
    metadata = getattr(err, "trailing_metadata", None)
    if not callable(metadata):
        return None
    try:
        entries = metadata() or ()
    except Exception:
        return None
    for entry in entries:
        key, val = entry[0], entry[1]
        if isinstance(key, bytes):
            key = key.decode("utf-8", errors="ignore")
        if key.lower() == REASON_KEY:
            return val.decode("utf-8", errors="ignore") if isinstance(val, bytes) else str(val)
    return None


def enum_name(enum_wrapper: Any, value: int, prefix: str, default: str = "unknown") -> str:
    """Convert a protobuf enum integer to its lowercase suffix without `prefix`."""
    try:
        return enum_wrapper.Name(value)[len(prefix):].lower()
    except ValueError:
        return default


def to_proto_value(x: bool | int | float, pb: Any) -> Any:
    """Convert a Python bool/int/float into a `pb.Value`."""
    if isinstance(x, bool):
        return pb.Value(b=x)
    if isinstance(x, int):
        return pb.Value(i=x)
    return pb.Value(d=float(x))


def add_proto_peer_write(request: Any, peer: str, name: str, value: bool | int | float | str, pb: Any) -> Any:
    """Append one `pb.PeerWrite` to `request.writes`, sending `str` via `item` and bool/int/float via `value`."""
    if isinstance(value, str):
        return request.writes.add(peer=peer, name=name, item=value)
    return request.writes.add(peer=peer, name=name, value=to_proto_value(value, pb))


def resolve_late_policy(
    late: object,
    pb: Any,
    *,
    allow_gui_alias: bool = False,
) -> int:
    """Resolve a late-write policy string to its protobuf `LatePolicy` enum value.

    Accepts `"reject"` and `"apply_next"`. When `allow_gui_alias=True`, also accepts the GUI
    API's `"apply"` as `LATE_POLICY_APPLY_NEXT`; when `False`, rejects `"apply"` with a hint.
    """
    if late == "reject":
        return int(pb.LATE_POLICY_REJECT)
    if late == "apply_next":
        return int(pb.LATE_POLICY_APPLY_NEXT)
    if late == "apply":
        if allow_gui_alias:
            return int(pb.LATE_POLICY_APPLY_NEXT)
        raise ValueError(
            "late must be 'reject' or 'apply_next', got 'apply' "
            "(hint: the Python SDK uses 'apply_next', not the GUI API's 'apply')"
        )
    allowed = "'reject', 'apply_next', or 'apply'" if allow_gui_alias else "'reject' or 'apply_next'"
    raise ValueError(f"late must be {allowed}, got {late!r}")


def validate_write_value(value: object) -> bool | int | float | str:
    """Validate and normalize one write value (`bool`, signed 64-bit `int`, finite `float`, or non-empty `str`)."""
    if isinstance(value, bool):
        return bool(value)
    if isinstance(value, int):
        exact_int = value if type(value) is int else int.__int__(value)
        if exact_int < INT64_MIN or exact_int > INT64_MAX:
            raise ValueError(f"integer write value out of signed 64-bit range: {exact_int}")
        return exact_int
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"float write value must be finite, got {value!r}")
        return float(value)
    if isinstance(value, str):
        exact_str = value if type(value) is str else str.__str__(value)
        if not exact_str:
            raise ValueError("enum item write value must not be empty")
        return exact_str
    raise TypeError(
        f"write value must be bool, int, finite float, or str (enum item), got {type(value).__name__}"
    )


def flatten_write_updates(
    updates: Mapping[str, Mapping[str, Any]],
) -> tuple[tuple[str, str, bool | int | float | str], ...]:
    """Snapshot and validate `{peer: {name: value}}` once into an ordered tuple of `(peer, name, value)` entries."""
    if not isinstance(updates, Mapping):
        raise TypeError(f"updates must be a mapping of {{peer: {{variable: value}}}}, got {type(updates).__name__}")
    if not updates:
        raise ValueError("updates must not be empty")
    entries: list[tuple[str, str, bool | int | float | str]] = []
    for peer, variables in updates.items():
        if not isinstance(peer, str):
            raise TypeError(f"peer name must be str, got {type(peer).__name__}")
        exact_peer = peer if type(peer) is str else str.__str__(peer)
        if not exact_peer:
            raise ValueError("peer name must not be empty")
        if not isinstance(variables, Mapping):
            raise TypeError(
                f"writes for peer {exact_peer!r} must be a mapping of {{variable: value}}, "
                f"got {type(variables).__name__}"
            )
        if not variables:
            raise ValueError(f"writes for peer {exact_peer!r} must not be empty")
        for name, value in variables.items():
            if not isinstance(name, str):
                raise TypeError(f"variable name for peer {exact_peer!r} must be str, got {type(name).__name__}")
            exact_name = name if type(name) is str else str.__str__(name)
            if not exact_name:
                raise ValueError(f"variable name for peer {exact_peer!r} must not be empty")
            entries.append((exact_peer, exact_name, validate_write_value(value)))
    return tuple(entries)


def normalize_write_targets(
    targets: Mapping[str, Any],
    *,
    expected_peers: Sequence[str] | None = None,
    allow_missing: bool = False,
) -> tuple[tuple[str, str, int], ...]:
    """Validate and normalize per-peer write target bindings into ordered `(peer, incarnation, connection_id)` tuples.

    Each target value may be a `(incarnation, connection_id)` 2-tuple, a mapping with
    `incarnation` and `connection_id` keys, or an object with `.incarnation` and `.connection_id`
    attributes (such as `Peer` or `PeerSnapshot`). Requires non-empty `incarnation` and positive
    64-bit `connection_id`. When `expected_peers` is provided, requires exact peer key equality
    (or a subset when `allow_missing=True`) and orders output to match `expected_peers`.
    """
    if not isinstance(targets, Mapping):
        raise TypeError(
            f"targets must be a mapping of {{peer: target}}, got {type(targets).__name__}"
        )
    if not targets and not allow_missing:
        raise ValueError("targets must not be empty")
    parsed: dict[str, tuple[str, int]] = {}
    for peer, spec in targets.items():
        if not isinstance(peer, str):
            raise TypeError(f"target peer name must be str, got {type(peer).__name__}")
        exact_peer = peer if type(peer) is str else str.__str__(peer)
        if not exact_peer:
            raise ValueError("target peer name must not be empty")
        if exact_peer in parsed:
            raise ValueError(f"duplicate target peer {exact_peer!r}")
        if isinstance(spec, Mapping):
            if "incarnation" not in spec or "connection_id" not in spec:
                raise ValueError(
                    f"target for peer {exact_peer!r} mapping must contain 'incarnation' and 'connection_id'"
                )
            raw_inc = spec["incarnation"]
            raw_conn = spec["connection_id"]
        elif (
            not isinstance(spec, (str, bytes, bytearray, memoryview))
            and isinstance(spec, Sequence)
            and len(spec) == 2
        ):
            raw_inc, raw_conn = spec[0], spec[1]
        elif hasattr(spec, "incarnation") and hasattr(spec, "connection_id"):
            raw_inc = getattr(spec, "incarnation")
            raw_conn = getattr(spec, "connection_id")
        else:
            raise TypeError(
                f"target for peer {exact_peer!r} must be (incarnation, connection_id), a mapping, "
                f"or an object with incarnation and connection_id, got {type(spec).__name__}"
            )
        if not isinstance(raw_inc, str):
            raise TypeError(
                f"target incarnation for peer {exact_peer!r} must be str, got {type(raw_inc).__name__}"
            )
        exact_inc = raw_inc if type(raw_inc) is str else str.__str__(raw_inc)
        if not exact_inc:
            raise ValueError(f"target incarnation for peer {exact_peer!r} must not be empty")
        if isinstance(raw_conn, bool) or not isinstance(raw_conn, int):
            raise TypeError(
                f"target connection_id for peer {exact_peer!r} must be int, got {type(raw_conn).__name__}"
            )
        exact_conn = raw_conn if type(raw_conn) is int else int.__int__(raw_conn)
        if exact_conn < 1 or exact_conn > UINT64_MAX:
            raise ValueError(
                f"target connection_id for peer {exact_peer!r} must be between 1 and {UINT64_MAX}, got {exact_conn}"
            )
        parsed[exact_peer] = (exact_inc, exact_conn)
    if expected_peers is not None:
        ordered_expected = list(dict.fromkeys(expected_peers))
        expected_set = set(ordered_expected)
        actual_set = set(parsed)
        missing = [] if allow_missing else [p for p in ordered_expected if p not in actual_set]
        extra = [p for p in parsed if p not in expected_set]
        if missing or extra:
            parts = []
            if missing:
                parts.append(f"missing target(s) for {missing!r}")
            if extra:
                parts.append(f"unexpected target(s) for {extra!r}")
            raise ValueError("write targets must match written peers: " + "; ".join(parts))
        return tuple((p, parsed[p][0], parsed[p][1]) for p in ordered_expected if p in parsed)
    return tuple((p, inc, conn) for p, (inc, conn) in parsed.items())


def build_write_request(
    entries: Sequence[tuple[str, str, Any]],
    pb: Any,
    *,
    at_ns: int | None = None,
    late: str = "reject",
    allow_gui_late: bool = True,
    targets: Mapping[str, Any] | None = None,
    allow_missing_targets: bool = False,
) -> Any:
    """Build a `pb.WriteRequest` from an ordered sequence of `(peer, name, value)` tuples.

    Preserves exact entry order and duplicate `(peer, name)` entries without collapsing through a
    dict. Sets `request.at_ns` only when `at_ns is not None` (distinguishing `0` from `None`).
    When `targets` is provided, populates `request.targets` with validated per-peer
    `(peer, incarnation, connection_id)` bindings matching the written peers.
    """
    if isinstance(entries, (str, bytes, bytearray, memoryview)) or not isinstance(entries, Sequence):
        raise TypeError(
            f"entries must be a sequence of (peer, name, value) tuples, got {type(entries).__name__}"
        )
    if not entries:
        raise ValueError("write entries must not be empty")
    pb_late = resolve_late_policy(late, pb, allow_gui_alias=allow_gui_late)
    exact_at_ns: int | None = None
    if at_ns is not None:
        if isinstance(at_ns, bool) or not isinstance(at_ns, int):
            raise TypeError(f"at_ns must be an int or None, got {type(at_ns).__name__}")
        exact_at_ns = at_ns if type(at_ns) is int else int.__int__(at_ns)
        if exact_at_ns < INT64_MIN or exact_at_ns > INT64_MAX:
            raise ValueError(f"at_ns is out of signed 64-bit nanosecond range: {exact_at_ns}")

    validated: list[tuple[str, str, bool | int | float | str]] = []
    for idx, entry in enumerate(entries):
        if isinstance(entry, (str, bytes, bytearray, memoryview)) or not isinstance(entry, Sequence) or len(entry) != 3:
            raise TypeError(f"write entry at index {idx} must be a (peer, name, value) 3-tuple")
        peer, name, value = entry
        if not isinstance(peer, str):
            raise TypeError(f"write entry {idx} peer must be str, got {type(peer).__name__}")
        exact_peer = peer if type(peer) is str else str.__str__(peer)
        if not exact_peer:
            raise ValueError(f"write entry {idx} peer must not be empty")
        if not isinstance(name, str):
            raise TypeError(f"write entry {idx} variable name must be str, got {type(name).__name__}")
        exact_name = name if type(name) is str else str.__str__(name)
        if not exact_name:
            raise ValueError(f"write entry {idx} variable name must not be empty")
        validated.append((exact_peer, exact_name, validate_write_value(value)))

    normalized_targets: tuple[tuple[str, str, int], ...] = ()
    if targets is not None:
        normalized_targets = normalize_write_targets(
            targets,
            expected_peers=[peer for peer, _, _ in validated],
            allow_missing=allow_missing_targets,
        )

    request = pb.WriteRequest(late=pb_late)
    if exact_at_ns is not None:
        request.at_ns = exact_at_ns
    for peer, name, value in validated:
        add_proto_peer_write(request, peer, name, value, pb)
    for peer, incarnation, connection_id in normalized_targets:
        request.targets.add(peer=peer, incarnation=incarnation, connection_id=connection_id)
    return request


def from_proto_value(v: Any, *, non_finite_none: bool = False) -> bool | int | float | None:
    """Extract a Python bool/int/float from a `pb.Value`."""
    kind = v.WhichOneof("kind")
    if not kind:
        return None
    val = getattr(v, kind)
    if non_finite_none and isinstance(val, float) and not math.isfinite(val):
        return None
    return val


def decode_proto_snapshot_values(values: Any, types: list[str]) -> list[ Any ]:
    """Decode a sequence of `pb.Value` according to `types` (`real`, `bool`, `integer`/`enum`)."""
    out = []
    for value, type_ in zip(values, types):
        if type_ == "real":
            x = value.d
            out.append(x if math.isfinite(x) else None)
        elif type_ == "bool":
            out.append(value.b)
        elif type_:
            out.append(value.i)
        else:
            out.append(from_proto_value(value, non_finite_none=True))
    return out


def proto_target_fields(
    t: Any,
    pb: Any,
    *,
    unspecified_as_unknown: bool = False,
) -> tuple[str, str, int | None, bool, str, int | None, int | None]:
    """Extract `(peer, status, applied_at_ns, late, reason, applied_writes, failed_write)` from a `TargetResult`."""
    status = enum_name(
        pb.TargetStatus,
        t.status,
        "TARGET_STATUS_",
        default="unknown" if unspecified_as_unknown else f"invalid({t.status})",
    )
    if unspecified_as_unknown and status == "unspecified":
        status = "unknown"
    applied_at = t.applied_at_ns if t.HasField("applied_at_ns") else None
    applied_writes = t.applied_writes if t.HasField("applied_writes") else None
    failed_write = t.failed_write if t.HasField("failed_write") else None
    return (t.peer, status, applied_at, t.late, t.reason, applied_writes, failed_write)


def build_can_filter_proto(
    pb: Any,
    *,
    networks: Sequence[str] | None = None,
    can_ids: Sequence[int] | None = None,
    can_id_prefix: str | None = None,
    extended: bool | None = None,
    rtr: bool | None = None,
    fd: bool | None = None,
    pgns: Sequence[int] | None = None,
    pgn_prefix: str | None = None,
    sas: Sequence[int] | None = None,
    das: Sequence[int] | None = None,
    da_kind: str | None = None,
    from_ns: int | None = None,
    to_ns: int | None = None,
) -> Any:
    """Build a ``pb.CanFilter`` message from normalized filter arguments."""
    flt = pb.CanFilter(
        networks=list(networks) if networks else [],
        can_ids=list(can_ids) if can_ids else [],
        pgns=list(pgns) if pgns else [],
        sas=list(sas) if sas else [],
        das=list(das) if das else [],
        da_kind=da_kind or "",
    )
    if can_id_prefix:
        if "\x00" in can_id_prefix:
            raise ValueError("can_id_prefix must not contain NUL bytes")
        flt.can_id_prefix = can_id_prefix
    if pgn_prefix:
        if "\x00" in pgn_prefix:
            raise ValueError("pgn_prefix must not contain NUL bytes")
        flt.pgn_prefix = pgn_prefix
    if extended is not None:
        flt.extended = extended
    if rtr is not None:
        flt.rtr = rtr
    if fd is not None:
        flt.fd = fd
    if from_ns is not None:
        flt.from_ns = from_ns
    if to_ns is not None:
        flt.to_ns = to_ns
    return flt


def can_retention_from_proto(r: Any) -> dict[str, Any]:
    """Convert a ``pb.CanRetention`` message to the canonical retention dictionary."""
    oldest_at_ns = int(r.oldest_at_ns) if r.HasField("oldest_at_ns") else None
    latest_at_ns = int(r.latest_at_ns) if r.HasField("latest_at_ns") else None
    return {
        "available": bool(r.available),
        "recording": bool(r.recording),
        "closed": bool(r.closed),
        "clean_close": bool(r.clean_close),
        "max_bytes": int(r.max_bytes),
        "retained_bytes": int(r.retained_bytes),
        "chunk_count": int(r.chunk_count),
        "total_frames": int(r.total_frames),
        "retained_frames": int(r.retained_frames),
        "dropped_frames": int(r.dropped_frames),
        "untimed_dropped": int(r.untimed_dropped),
        "oldest_seq": int(r.oldest_seq),
        "latest_seq": int(r.latest_seq),
        "oldest_at_ns": oldest_at_ns,
        "latest_at_ns": latest_at_ns,
        "oldest_ms": (oldest_at_ns / _NS_PER_MS) if oldest_at_ns is not None else None,
        "latest_ms": (latest_at_ns / _NS_PER_MS) if latest_at_ns is not None else None,
    }


def can_summary_from_proto(reply: Any) -> dict[str, Any]:
    """Convert a ``GetCanSummaryReply`` protobuf message to the canonical summary dictionary."""
    retention = can_retention_from_proto(reply.retention)
    networks: list[dict[str, Any]] = []
    for n in reply.networks:
        d_from = int(n.dropped_from_ns) if n.HasField("dropped_from_ns") else None
        d_before = int(n.dropped_before_ns) if n.HasField("dropped_before_ns") else None
        networks.append({
            "name": str(n.name),
            "total_frames": int(n.total_frames),
            "dropped_frames": int(n.dropped_frames),
            "untimed_dropped": int(n.untimed_dropped),
            "dropped_from_ns": d_from,
            "dropped_before_ns": d_before,
            "dropped_from_ms": (d_from / _NS_PER_MS) if d_from is not None else None,
            "dropped_before_ms": (d_before / _NS_PER_MS) if d_before is not None else None,
        })
    return {
        "format": 1 if retention["available"] else None,
        "retention": retention,
        "networks": networks,
    }


def can_frames_from_proto(reply: Any, *, requested_limit: int | None = None) -> dict[str, Any]:
    """Convert a ``QueryCanFramesReply`` protobuf message to the canonical query dictionary."""
    retention = can_retention_from_proto(reply.retention)
    networks = [str(name) for name in reply.networks]
    if requested_limit == 0:
        has_more = bool(reply.items) or bool(reply.has_more)
        items: list[dict[str, Any]] = []
        cursor_seq: int | None = None
    else:
        has_more = bool(reply.has_more)
        cursor_seq = int(reply.cursor_seq) if reply.HasField("cursor_seq") else None
        items = []
        for rec in reply.items:
            flags = int(rec.flags)
            extended = bool(flags & 1)
            rtr = bool(flags & 2)
            fd = bool(flags & 4)
            at_ns = int(rec.at_ns)
            cid = int(rec.id)
            net_idx = int(rec.net_idx)
            net_name = networks[net_idx] if net_idx < len(networks) else ""
            items.append({
                "seq": int(rec.seq),
                "at_ns": at_ns,
                "at_ms": at_ns / _NS_PER_MS,
                "network": net_name,
                "id": cid,
                "id_hex": _format_can_id_hex(cid, extended),
                "extended": extended,
                "dlc": int(rec.dlc),
                "data": bytes(rec.data).hex().upper(),
                "rtr": rtr,
                "fd": fd,
                "j1939": _decode_j1939_id(cid) if extended else None,
            })
    return {
        "retention": retention,
        "networks": networks,
        "items": items,
        "has_more": has_more,
        "scan_limited": bool(reply.scan_limited),
        "cursor_seq": cursor_seq,
        "scanned_chunks": int(reply.scanned_chunks),
        "skipped_chunks": int(reply.skipped_chunks),
        "total_chunks_in_range": int(reply.total_chunks_in_range),
        "requested_evicted": bool(reply.requested_evicted),
    }


def can_buckets_from_proto(
    reply: Any,
    *,
    req_from_ns: int | None = None,
    req_to_ns: int | None = None,
) -> dict[str, Any]:
    """Convert a ``GetCanBucketsReply`` protobuf message to the canonical buckets dictionary."""
    retention = can_retention_from_proto(reply.retention)
    buckets: list[dict[str, Any]] = []
    for b in reply.buckets:
        b_from = int(b.from_ns)
        b_to = int(b.to_ns)
        buckets.append({
            "from_ns": b_from,
            "to_ns": b_to,
            "from_ms": b_from / _NS_PER_MS,
            "to_ms": b_to / _NS_PER_MS,
            "count": int(b.count),
            "first_seq": int(b.first_seq),
            "last_seq": int(b.last_seq),
        })
    if buckets:
        range_from_ns = buckets[0]["from_ns"]
        range_to_ns = buckets[-1]["to_ns"]
    else:
        range_from_ns = req_from_ns if req_from_ns is not None else (retention["oldest_at_ns"] or 0)
        range_to_ns = req_to_ns if req_to_ns is not None else (
            retention["latest_at_ns"] if retention["latest_at_ns"] is not None else range_from_ns
        )
    return {
        "retention": retention,
        "from_ns": range_from_ns,
        "to_ns": range_to_ns,
        "from_ms": range_from_ns / _NS_PER_MS,
        "to_ms": range_to_ns / _NS_PER_MS,
        "buckets": buckets,
        "approximate": bool(reply.approximate),
        "complete": bool(reply.complete),
        "cursor_seq": int(reply.cursor_seq) if reply.HasField("cursor_seq") else None,
    }


def can_latest_from_proto(reply: Any) -> dict[str, Any]:
    """Convert a ``GetCanLatestReply`` protobuf message to the canonical latest-summary dictionary."""
    retention = can_retention_from_proto(reply.retention)
    networks = [str(name) for name in reply.networks]
    entries: list[dict[str, Any]] = []
    for entry in reply.entries:
        rec = entry.latest
        flags = int(rec.flags)
        extended = bool(flags & 1)
        rtr = bool(flags & 2)
        fd = bool(flags & 4)
        at_ns = int(rec.at_ns)
        cid = int(rec.id)
        net_idx = int(rec.net_idx)
        net_name = networks[net_idx] if net_idx < len(networks) else ""
        latest_frame = {
            "seq": int(rec.seq),
            "at_ns": at_ns,
            "at_ms": at_ns / _NS_PER_MS,
            "network": net_name,
            "id": cid,
            "id_hex": _format_can_id_hex(cid, extended),
            "extended": extended,
            "dlc": int(rec.dlc),
            "data": bytes(rec.data).hex().upper(),
            "rtr": rtr,
            "fd": fd,
            "j1939": _decode_j1939_id(cid) if extended else None,
        }
        prev_data = bytes(entry.prev_data).hex().upper() if entry.HasField("prev_data") else None
        prev_dlc = int(entry.prev_dlc) if entry.HasField("prev_dlc") else None
        last_interval_ms = (
            int(entry.last_interval_ns) / _NS_PER_MS if entry.HasField("last_interval_ns") else None
        )
        last_at_ms = int(entry.last_at_ns) / _NS_PER_MS if entry.HasField("last_at_ns") else None
        entries.append({
            "latest": latest_frame,
            "prev_data": prev_data,
            "prev_dlc": prev_dlc,
            "count": int(entry.count),
            "last_interval_ms": last_interval_ms,
            "last_at_ms": last_at_ms,
        })
    return {
        "retention": retention,
        "entries": entries,
        "overflow": int(reply.overflow),
    }


_PROTO_J1939_TRANSPORT_NAMES: dict[int, str] = {
    1: "single",
    2: "bam",
    3: "rts_cts",
}

_PROTO_J1939_STATUS_NAMES: dict[int, str] = {
    1: "complete",
    2: "in_progress",
    3: "incomplete",
    4: "aborted_by_sender",
    5: "aborted_by_receiver",
    6: "timed_out",
    7: "replaced",
    8: "lost",
    9: "refused",
    10: "evicted",
    11: "orphan",
}

_PROTO_J1939_ROLE_NAMES: dict[int, str] = {
    1: "single",
    2: "bam",
    3: "rts",
    4: "cts",
    5: "dt",
    6: "eom_ack",
    7: "abort",
    8: "orphan_data",
    9: "orphan_control",
    10: "malformed_announcement",
    11: "no_session",
}


def _j1939_message_from_proto(msg: Any, networks: Sequence[str]) -> dict[str, Any]:
    first_seq = int(msg.first_seq)
    at_ns = int(msg.at_ns)
    started_at_ns = int(msg.started_at_ns)
    ack_at_ns = int(msg.ack_at_ns) if msg.HasField("ack_at_ns") else None
    net_idx = int(msg.net_idx)
    pgn = int(msg.pgn) if msg.HasField("pgn") else None
    sa = int(msg.sa)
    da = int(msg.da) if msg.HasField("da") else None
    data_bytes = bytes(msg.data)
    return {
        "seq": first_seq,
        "first_seq": first_seq,
        "last_seq": int(msg.last_seq),
        "at_ns": at_ns,
        "at_ms": at_ns / _NS_PER_MS,
        "started_at_ns": started_at_ns,
        "started_at_ms": started_at_ns / _NS_PER_MS,
        "ack_at_ns": ack_at_ns,
        "ack_at_ms": (ack_at_ns / _NS_PER_MS) if ack_at_ns is not None else None,
        "network": networks[net_idx] if net_idx < len(networks) else "",
        "transport": _PROTO_J1939_TRANSPORT_NAMES.get(int(msg.transport), "single"),
        "status": _PROTO_J1939_STATUS_NAMES.get(int(msg.status), "incomplete"),
        "abort_reason": int(msg.abort_reason),
        "priority": int(msg.priority),
        "pgn": pgn,
        "pgn_hex": f"0x{pgn:04X}" if pgn is not None else None,
        "pdu1": bool(msg.pdu1),
        "sa": sa,
        "sa_hex": f"0x{sa:02X}",
        "da": da,
        "da_hex": f"0x{da:02X}" if da is not None else None,
        "da_kind": str(msg.da_kind) if msg.da_kind else "none",
        "length": int(msg.length),
        "expected_length": int(msg.expected_length),
        "packets_expected": int(msg.packets_expected),
        "packets_received": int(msg.packets_received),
        "frame_count": int(msg.frame_count),
        "retransmit_count": int(msg.retransmit_count),
        "conflicting_packets": int(msg.conflicting_packets),
        "data": data_bytes.hex().upper() if data_bytes else "",
    }


def can_j1939_messages_from_proto(
    reply: Any, *, requested_limit: int | None = None
) -> dict[str, Any]:
    """Convert a ``QueryCanJ1939MessagesReply`` protobuf message to the canonical dictionary."""
    retention = can_retention_from_proto(reply.retention)
    networks = [str(name) for name in reply.networks]
    if requested_limit == 0:
        has_more = bool(reply.items) or bool(reply.has_more)
        items: list[dict[str, Any]] = []
        cursor_at_ns: int | None = None
        cursor_seq: int | None = None
    else:
        has_more = bool(reply.has_more)
        cursor_at_ns = int(reply.cursor_at_ns) if reply.HasField("cursor_at_ns") else None
        cursor_seq = int(reply.cursor_seq) if reply.HasField("cursor_seq") else None
        items = [_j1939_message_from_proto(m, networks) for m in reply.items]
    return {
        "retention": retention,
        "networks": networks,
        "items": items,
        "has_more": has_more,
        "scan_limited": bool(reply.scan_limited),
        "cursor_at_ns": cursor_at_ns,
        "cursor_seq": cursor_seq,
        "scanned_chunks": int(reply.scanned_chunks),
        "skipped_chunks": int(reply.skipped_chunks),
        "total_chunks_in_range": int(reply.total_chunks_in_range),
        "requested_evicted": bool(reply.requested_evicted),
        "skipped_non_j1939_frames": int(reply.skipped_non_j1939_frames),
    }


def can_j1939_message_detail_from_proto(reply: Any) -> dict[str, Any]:
    """Convert a ``GetCanJ1939MessageDetailReply`` protobuf message to the canonical dictionary."""
    retention = can_retention_from_proto(reply.retention)
    networks = [str(name) for name in reply.networks]
    found = bool(reply.found)
    message = _j1939_message_from_proto(reply.message, networks) if (found and reply.HasField("message")) else None
    frames_out: list[dict[str, Any]] = []
    for cf in reply.frames:
        rec = cf.frame
        flags = int(rec.flags)
        extended = bool(flags & 1)
        rtr = bool(flags & 2)
        fd = bool(flags & 4)
        at_ns = int(rec.at_ns)
        cid = int(rec.id)
        net_idx = int(rec.net_idx)
        from_resp = bool(cf.from_responder)
        frames_out.append({
            "frame": {
                "seq": int(rec.seq),
                "at_ns": at_ns,
                "at_ms": at_ns / _NS_PER_MS,
                "network": networks[net_idx] if net_idx < len(networks) else "",
                "id": cid,
                "id_hex": _format_can_id_hex(cid, extended),
                "extended": extended,
                "dlc": int(rec.dlc),
                "data": bytes(rec.data).hex().upper(),
                "rtr": rtr,
                "fd": fd,
                "j1939": _decode_j1939_id(cid) if extended else None,
            },
            "role": _PROTO_J1939_ROLE_NAMES.get(int(cf.role), "dt"),
            "tp_seq": int(cf.tp_seq) if cf.HasField("tp_seq") else None,
            "retransmit": bool(cf.retransmit),
            "conflicting": bool(cf.conflicting),
            "bad_packet": bool(cf.bad_packet),
            "from_responder": from_resp,
            "direction": "responder" if from_resp else "initiator",
        })
    return {
        "retention": retention,
        "networks": networks,
        "found": found,
        "evicted": bool(reply.evicted),
        "partial_frames_evicted": bool(reply.partial_frames_evicted),
        "message": message,
        "frames": frames_out,
    }
