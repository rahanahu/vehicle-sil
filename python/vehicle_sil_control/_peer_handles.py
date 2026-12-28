# SPDX-License-Identifier: MIT
"""Pure stdlib peer-handle value types, wire-field validation, and target-extraction helpers.

This module intentionally avoids importing `grpc` or generated protobuf stubs so offline `python -S`
paths remain standard-library only. Runtime state ownership and locking stay exclusively on `Control`.
"""
from __future__ import annotations

import dataclasses
from typing import Any, Dict, Mapping, Optional, Tuple, Type, TypeVar, Union

from .protocol import (
    PEER_NAME_MAX_BYTES as _MAX_WIRE_NAME_BYTES,
    validate_initial_inputs as _protocol_validate_initial_inputs,
    validate_peer_name as _protocol_validate_peer_name,
)

Number = Union[bool, int, float]
_UINT64_MAX: int = (1 << 64) - 1

_SILENT_REBIND_GUIDANCE = (
    "within the same run; silent rebinding is unsupported "
    "(use start_peer() for explicit restart, open a new Control, or start a new run)"
)


@dataclasses.dataclass(frozen=True, slots=True)
class StopPeerResult:
    """Result of `Control.stop_peer()` / `PeerHandle.stop()`."""

    run: str
    peer: str
    connection_id: int
    incarnation: str
    forced: bool


@dataclasses.dataclass(frozen=True, slots=True)
class _PendingPeerGeneration:
    """Authoritative generation bound via `start_peer()` before full `PeerInfo`/schema is fetched."""

    peer: str
    connection_id: int
    incarnation: str
    connected: bool = True


def _conn_drift_message(name: str, old_conn: int, new_conn: int) -> str:
    return f"peer {name!r} connection_id changed from {old_conn} to {new_conn} {_SILENT_REBIND_GUIDANCE}"


def _inc_drift_message(name: str, old_inc: str, new_inc: str) -> str:
    return f"peer {name!r} incarnation changed from {old_inc!r} to {new_inc!r} {_SILENT_REBIND_GUIDANCE}"


def _is_valid_run_id(run: str) -> bool:
    """Match C++ `ServerOptions.run` validation: 1..128 printable ASCII chars without spaces."""
    return 1 <= len(run) <= 128 and all(0x21 <= ord(ch) <= 0x7E for ch in run)


def _validate_wire_single_line_name(value: object, *, label: str) -> str:
    """Validate a peer or initial-input name matching C++ wire rules via shared `protocol.validate_peer_name`."""
    return _protocol_validate_peer_name(value, name=label)


def _validate_wire_incarnation(value: object, *, label: str = "incarnation") -> str:
    """Validate an incarnation string: non-empty valid UTF-8 <= 256 bytes."""
    if not isinstance(value, str):
        raise TypeError(f"{label} must be a str, got {type(value).__name__}")
    exact = value if type(value) is str else str.__str__(value)
    if not exact:
        raise ValueError(f"{label} must not be empty")
    try:
        encoded = exact.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError(f"{label} must be valid UTF-8 without surrogate code points") from exc
    if len(encoded) > _MAX_WIRE_NAME_BYTES:
        raise ValueError(f"{label} exceeds {_MAX_WIRE_NAME_BYTES} UTF-8 bytes (got {len(encoded)})")
    return exact


def _validate_initial_inputs(
    initial_inputs: Optional[Mapping[str, Number]],
) -> Tuple[Tuple[str, Number], ...]:
    """Validate `initial_inputs` mapping matching C++ `StartPeer` wire rules via shared `protocol.validate_initial_inputs`."""
    if initial_inputs is None:
        return ()
    return tuple(_protocol_validate_initial_inputs(initial_inputs).items())


def _validate_peer_handle_fields(
    run: object,
    peer: object,
    connection_id: object,
    incarnation: object,
) -> Tuple[str, str, int, str]:
    """Validate and normalize `(run, peer, connection_id, incarnation)` for `PeerHandle`."""
    if not isinstance(run, str):
        raise TypeError(f"PeerHandle.run must be a str, got {type(run).__name__}")
    exact_run = run if type(run) is str else str.__str__(run)
    if not _is_valid_run_id(exact_run):
        raise ValueError(
            f"PeerHandle.run must be 1..128 printable ASCII characters without spaces, got {exact_run!r}"
        )

    exact_peer = _validate_wire_single_line_name(peer, label="PeerHandle.peer")

    if isinstance(connection_id, bool) or not isinstance(connection_id, int):
        raise TypeError(
            f"PeerHandle.connection_id must be an int, got {type(connection_id).__name__}"
        )
    exact_conn = connection_id if type(connection_id) is int else int.__int__(connection_id)
    if exact_conn < 1 or exact_conn > _UINT64_MAX:
        raise ValueError(
            f"PeerHandle.connection_id must be between 1 and {_UINT64_MAX}, got {exact_conn}"
        )

    exact_inc = _validate_wire_incarnation(incarnation, label="PeerHandle.incarnation")
    return exact_run, exact_peer, exact_conn, exact_inc


_H = TypeVar("_H")


def _snapshot_write_targets(
    targets: Mapping[str, Any],
    *,
    handle_cls: Type[_H],
) -> Tuple[Dict[str, Any], Dict[str, _H]]:
    """Capture `targets` in one pass, rejecting duplicate normalized keys and validating `PeerHandle.peer`."""
    if not isinstance(targets, Mapping):
        raise TypeError(
            f"targets must be a mapping of {{peer: target}}, got {type(targets).__name__}"
        )
    snapshot: Dict[str, Any] = {}
    handle_targets: Dict[str, _H] = {}
    for peer_key, spec in targets.items():
        if not isinstance(peer_key, str):
            raise TypeError(f"target peer name must be str, got {type(peer_key).__name__}")
        exact_key = peer_key if type(peer_key) is str else str.__str__(peer_key)
        if not exact_key:
            raise ValueError("target peer name must not be empty")
        if exact_key in snapshot:
            raise ValueError(f"duplicate target peer {exact_key!r}")
        snapshot[exact_key] = spec
        if isinstance(spec, handle_cls):
            if getattr(spec, "peer") != exact_key:
                raise ValueError(
                    f"PeerHandle target for peer {exact_key!r} is bound to peer {getattr(spec, 'peer')!r}"
                )
            handle_targets[exact_key] = spec
    return snapshot, handle_targets
