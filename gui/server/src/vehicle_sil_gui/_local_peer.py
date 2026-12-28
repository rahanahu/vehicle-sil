"""Build a local-definition StartPeer request for the GUI's current control source."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any

from vehicle_sil_control.grpc_helpers import RUN_METADATA
from vehicle_sil_control.protocol import validate_peer_name

from .config_service import ConfigVersion, _canonical_inputs_path
from .refusal import Refused

if TYPE_CHECKING:
    from .control import GrpcSource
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
