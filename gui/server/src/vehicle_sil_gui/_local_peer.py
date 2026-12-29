"""Build a local-definition StartPeer request for the GUI's current control source."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
import hashlib
import math
import secrets
from typing import TYPE_CHECKING, Any

from vehicle_sil_control.grpc_helpers import RUN_METADATA
from vehicle_sil_control.protocol import validate_peer_name
from vehicle_sil_control.yaml_contract import YamlContractError, parse_yaml

from .config_service import ConfigService, ConfigVersion, _canonical_inputs_path
from .control import GrpcSource
from .refusal import Refused
from .runtime import ServeRunHandle, _serve_features
from .source import PeerControlError, StartPeerResult
from .contracts.requests import PeerAttachRequest, PeerDefinitionsRequest, PeerPrepareRequest, PeerStartRequest

if TYPE_CHECKING:
    from .run_sink import Run


def _check_source(run: Run, source: GrpcSource, ping: Any) -> None:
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
            or "local-peer-prepare-v1" not in features
            or not callable(getattr(source._stub, "PreparePeer", None))
            or not hasattr(source._pb, "PreparePeerRequest")
            or not hasattr(request_type, "LocalDefinition")):
        raise Refused(409, "launcher-unsupported", "local peer start is not supported", {"mutated": False})


def build_local_peer_start(
    run: Run,
    source: GrpcSource,
    ping: Any,
    *,
    approved: ConfigVersion | None,
    selection_id: str,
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
    _check_source(run, source, ping)
    request_type = source._pb.StartPeerRequest
    if not selection_id:
        raise Refused(409, "selection-stale", "prepare the selected peer again", {"mutated": False})
    if (approved is None or approved.relative != file or approved.sha256 != sha256
            or not approved.resolved_path.is_absolute()):
        raise Refused(409, "peer-version-mismatch", "confirm the selected peer file and version", {"mutated": False})

    # Leave the registered name empty so a server ignoring the new field cannot
    # accidentally start a vehicle participant of the same name.
    request = request_type(initial_inputs=initial_inputs, timeout_ms=timeout_ms)
    local = request.local_definition
    local.resolved_path = _canonical_inputs_path(approved.resolved_path)
    local.sha256 = approved.sha256
    local.selection_id = selection_id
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
    selection_id: str
    is_disconnected: Callable[[], bool] = lambda: False


def _require_connected(is_disconnected: Callable[[], bool]) -> None:
    if is_disconnected():
        raise Refused(409, "interrupted", "the request was interrupted before dispatch", {"mutated": False})


async def _probe(resolve, run: Run, source: GrpcSource, instance: str, session_id: str, deadline: float):
    session = run.session
    handle = run.handle
    run_id = handle.run_id
    if (not isinstance(source, GrpcSource) or not isinstance(handle, ServeRunHandle)
            or "gui-operator-v1" not in _serve_features(handle._resident)):
        raise Refused(409, "launcher-unsupported", "the launcher cannot designate a GUI Operator", {"mutated": False})

    loop = asyncio.get_running_loop()
    ping = await source._unary_raw_peer(
        source._stub.Ping, source._pb.PingRequest(), deadline - loop.time(), op="start", mutating_rpc=False,
    )
    current, active = resolve(session_id, instance, "start_peer")
    if (current is not run or active is not source or current.session is not session or session.id != session_id
            or current.handle is not handle or handle.run_id != run_id or not handle.can_send()
            or "gui-operator-v1" not in _serve_features(handle._resident)):
        raise Refused(409, "run-changed", "the selected control run changed", {"mutated": False})
    _check_source(run, source, ping)
    return ping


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
    selected = dict(selection.assignments)
    inputs = source._peer_inputs(initial_inputs)
    ping = await _probe(resolve, run, source, instance, session_id, deadline)
    loop = asyncio.get_running_loop()
    remaining = deadline - loop.time()
    if remaining <= 0:
        raise Refused(504, "peer-start-timeout", "the deadline expired before StartPeer", {"mutated": False})
    request = build_local_peer_start(
        run, source, ping, approved=selection.approved, file=selection.file, sha256=selection.sha256, peer=peer,
        selection_id=selection.selection_id, assignments=selected, initial_inputs=inputs, timeout_ms=min(2**31 - 1, math.ceil(remaining * 1000)),
    )
    _require_connected(selection.is_disconnected)
    return await source._send_peer_start(request, deadline)


def _origin(version: ConfigVersion) -> str:
    return _canonical_inputs_path(version.resolved_path)


def _receipt(version: ConfigVersion) -> str:
    identity = f"{_origin(version)}\n{version.sha256}"
    return hashlib.sha256(identity.encode()).hexdigest()


def _candidates(configs: ConfigService, saved_origins: set[str]) -> list[ConfigVersion]:
    """Only visible peer documents under the configured root. Never call a launcher here."""
    files, _ = configs.root.list()
    versions = []
    for entry in files:
        version = configs._read_version_sync(entry["path"])
        if version is None or _origin(version) in saved_origins:
            continue
        inside = version.resolved_path.relative_to(configs.root.root)
        if any(part.startswith(".") for part in inside.parts):
            continue
        try:
            document = parse_yaml(version.resolved_path.read_bytes())
            if document.kind == "mapping" and "vehicle_sil_peer" in document.value:
                versions.append(version)
        except (OSError, YamlContractError):
            continue
    return versions


def _stale() -> Refused:
    return Refused(409, "selection-stale", "select the definition and buses again", {"mutated": False})


class LocalPeers:
    """GUI choices for one Run. The launcher owns acceptance, bus admission and fixed definitions."""

    def __init__(self) -> None:
        self.listed: dict[str, tuple[ConfigVersion, bool]] = {}
        self.prepared: dict[str, tuple[ConfigVersion, bool, str, dict[str, list[str]]]] = {}
        self.saved: dict[str, tuple[ConfigVersion, str]] = {}
        self.uncertain: dict[str, tuple[ConfigVersion, str]] = {}

    async def handle(self, manager, run: Run, source: GrpcSource, configs: ConfigService,
                     run_id: str, req: PeerDefinitionsRequest, is_disconnected: Callable[[], bool]) -> dict:
        resolve = manager._resolve_peer_control_run
        target = {"instance": req.instance, "run_id": run_id}
        deadline = asyncio.get_running_loop().time() + 60
        handle = run.handle
        session = run.session
        launcher_run = getattr(handle, "run_id", None)

        def current() -> None:
            _require_connected(is_disconnected)
            active, link = resolve(run_id, req.instance, "start_peer")
            if (active is not run or link is not source or run.handle is not handle or run.session is not session
                    or getattr(handle, "run_id", None) != launcher_run):
                raise _stale()

        if isinstance(req, PeerAttachRequest):
            item = self.prepared.pop(req.selection_id, None)
            if item is None:
                raise _stale()
            version, saved, name, ports = item
            if (req.assignments.keys() != ports.keys()
                    or any(bus not in ports[port] for port, bus in req.assignments.items())
                    or len(set(req.assignments.values())) != len(ports)):
                raise _stale()
            if not saved and await configs.read_version(version.relative) != version:
                raise _stale()
            if saved != (_origin(version) in self.saved):
                raise _stale()
            current()
            selection = LocalPeerSelection(version, version.relative, version.sha256, req.assignments,
                                           req.selection_id, is_disconnected)
            try:
                result = await manager.start_peer(run_id, PeerStartRequest(instance=req.instance, peer=name),
                                                  local=selection)
            except (Refused, asyncio.CancelledError) as exc:
                # A lost reply is not proof of acceptance. Reconcile only on a later bound Ping.
                if not saved and (isinstance(exc, asyncio.CancelledError)
                                  or isinstance(exc.detail, dict) and exc.detail.get("mutated")):
                    self.uncertain[_receipt(version)] = (version, name)
                raise
            self.uncertain.pop(_receipt(version), None)
            self.saved.setdefault(_origin(version), (version, name))
            return result

        try:
            if isinstance(req, PeerPrepareRequest):
                entry = self.listed.get(req.definition_id)
                if entry is None or entry[0].sha256 != req.sha256:
                    raise _stale()
                version, saved = entry
                if not saved and await configs.read_version(version.relative) != version:
                    raise _stale()
                current()
                await _probe(resolve, run, source, req.instance, run_id, deadline)
                if self.listed.get(req.definition_id) != entry or saved != (_origin(version) in self.saved):
                    raise _stale()
                request = source._pb.PreparePeerRequest(resolved_path=_origin(version),
                                                        sha256=version.sha256, saved=saved)
                _require_connected(is_disconnected)
                reply = await source._unary_raw_peer(source._stub.PreparePeer, request,
                                                      deadline - asyncio.get_running_loop().time(),
                                                      op="start", mutating_rpc=False)
                current()
                ports = {p.executable_port: list(p.candidate_buses) for p in reply.ports}
                if (not reply.selection_id or not reply.peer or not ports or len(ports) != len(reply.ports)
                        or any(not key or not buses or not all(buses) for key, buses in ports.items())):
                    raise _stale()
                if len(self.prepared) >= 64:
                    self.prepared.pop(next(iter(self.prepared)))
                self.prepared[reply.selection_id] = (version, saved, reply.peer, ports)
                return dict(target, peer=reply.peer, selection_id=reply.selection_id, ports=ports)

            ping = await _probe(resolve, run, source, req.instance, run_id, deadline)
            for receipt in getattr(ping, "accepted_local_definitions", ()):
                accepted = self.uncertain.pop(receipt, None)
                if accepted is not None:
                    self.saved.setdefault(_origin(accepted[0]), accepted)
            versions = await asyncio.to_thread(_candidates, configs, set(self.saved))
            current()
            origins = set(self.saved)
            rows = [(v, True) for v, _ in self.saved.values()]
            rows.extend((v, False) for v in versions if _origin(v) not in origins)
            # Retain ids across a refresh by another screen for identical versions only.
            existing = {item: key for key, item in self.listed.items()}
            self.listed = {existing.get(item) or secrets.token_hex(16): item for item in rows}
            return dict(target, definitions=[
                dict(definition_id=key, file=v.relative, sha256=v.sha256, saved=saved,
                     peer=self.saved[_origin(v)][1] if saved else None)
                for key, (v, saved) in self.listed.items()
            ])
        except PeerControlError as exc:
            raise Refused(exc.status_code, exc.code, str(exc), {"mutated": False, "reason": exc.reason}) from None
