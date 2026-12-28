"""Build a local-definition StartPeer request for the GUI's current control source."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
import math
from typing import TYPE_CHECKING, Any

from vehicle_sil_control.grpc_helpers import RUN_METADATA
from vehicle_sil_control.protocol import validate_peer_name

from .config_service import ConfigVersion, _canonical_inputs_path
from .control import GrpcSource
from .refusal import Refused
from .runtime import ServeRunHandle, _serve_features
from .source import StartPeerResult

if TYPE_CHECKING:
    from .run_sink import Run


def build_local_peer_start(
    run: Run,
    source: GrpcSource,
    ping: Any,
    *,
    approved: ConfigVersion | None,
    file: str,
    sha256: str,
    peer: str,
    assignments: Mapping[str, str],
    initial_inputs: Sequence[Any],
    timeout_ms: int,
) -> Any:
    """Use the source pinned before Ping and the server-approved read_version snapshot.

    The caller checks the current GUI session after awaiting Ping. The control
    server authenticates the designated Operator on each Start, including restarts.
    """
    run_id = run.handle.run_id
    if (run.variables.source is not source or run.variables.closed or source._closed or not run_id
            or getattr(ping, "run", None) != run_id):
        raise Refused(409, "run-changed", "the selected control run changed", {"mutated": False})
    if not run.token or source._metadata != (
        ("authorization", f"Bearer {run.token}"), (RUN_METADATA, run_id),
    ):
        raise Refused(403, "not-authorized", "the GUI credentials do not match this run", {"mutated": False})

    features = getattr(ping, "features", ())
    request_type = getattr(source._pb, "StartPeerRequest", None)
    if ("peer-control-v1" not in features or "local-peer-start-v1" not in features
            or not callable(getattr(source._stub, "StartPeer", None))
            or not hasattr(request_type, "LocalDefinition")):
        raise Refused(409, "launcher-unsupported", "local peer start is not supported", {"mutated": False})

    if (approved is None or approved.relative != file or approved.sha256 != sha256
            or not approved.resolved_path.is_absolute()):
        raise Refused(409, "peer-version-mismatch", "confirm the selected peer file and version", {"mutated": False})

    # Leave the registered name empty so a server ignoring the new field cannot
    # accidentally start a vehicle participant of the same name.
    request = request_type(initial_inputs=initial_inputs, timeout_ms=timeout_ms)
    local = request.local_definition
    local.resolved_path = _canonical_inputs_path(approved.resolved_path)
    local.sha256 = approved.sha256
    try:
        local.peer = validate_peer_name(peer)
        if not assignments:
            raise ValueError("select a CAN bus for the peer")
        for port, bus in assignments.items():
            local.assignments.add(executable_port=validate_peer_name(port, "port"),
                                  simulation_bus=validate_peer_name(bus, "bus"))
    except (TypeError, ValueError) as exc:
        raise Refused(400, "invalid-field", str(exc), {"mutated": False}) from None
    return request


@dataclass(frozen=True)
class LocalPeerSelection:
    """Explicit selection paired with the server's approved snapshot for this request."""

    approved: ConfigVersion
    file: str
    sha256: str
    assignments: Mapping[str, str]


async def start_local_peer(
    resolve: Callable[[str, str, str], tuple[Run, GrpcSource]],
    run: Run,
    source: GrpcSource,
    *,
    instance: str,
    session_id: str,
    selection: LocalPeerSelection,
    peer: str,
    initial_inputs: Mapping[str, bool | int | float],
    deadline: float,
) -> StartPeerResult:
    """Probe the selected Run on every attempt and dispatch once under the original deadline."""
    session = run.session
    handle = run.handle
    run_id = handle.run_id
    if (not isinstance(source, GrpcSource) or not isinstance(handle, ServeRunHandle)
            or "gui-operator-v1" not in _serve_features(handle._resident)):
        raise Refused(409, "launcher-unsupported", "the launcher cannot designate a GUI Operator", {"mutated": False})

    selected = dict(selection.assignments)
    inputs = source._peer_inputs(initial_inputs)
    loop = asyncio.get_running_loop()
    ping = await source._unary_raw_peer(
        source._stub.Ping, source._pb.PingRequest(), deadline - loop.time(), op="start", mutating_rpc=False,
    )
    current, active = resolve(session_id, instance, "start_peer")
    if (current is not run or active is not source or current.session is not session or session.id != session_id
            or current.handle is not handle or handle.run_id != run_id or not handle.can_send()
            or "gui-operator-v1" not in _serve_features(handle._resident)):
        raise Refused(409, "run-changed", "the selected control run changed", {"mutated": False})
    remaining = deadline - loop.time()
    if remaining <= 0:
        raise Refused(504, "peer-start-timeout", "the deadline expired before StartPeer", {"mutated": False})
    request = build_local_peer_start(
        run, source, ping, approved=selection.approved, file=selection.file, sha256=selection.sha256, peer=peer,
        assignments=selected, initial_inputs=inputs, timeout_ms=min(2**31 - 1, math.ceil(remaining * 1000)),
    )
    return await source._send_peer_start(request, deadline)
