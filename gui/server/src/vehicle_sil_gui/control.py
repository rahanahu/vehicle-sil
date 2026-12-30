"""The launcher's control server (gRPC, docs/control-api.md) as the source of a run's variables.

gRPC is required: the GUI server does not start without grpcio, protobuf and Control API stubs that match the
proto file of this version (load(), called before the server listens, says why and what to do). The stubs are taken
from the directory named by VEHICLE_SIL_CONTROL_STUBS (an error there is reported, never replaced by other stubs);
without it, from the repository they are made now with grpcio-tools from proto/vehicle_sil/control/v1/control.proto
(into a temporary directory, removed as soon as the stubs are imported: a directory that waits for the process to
exit stays behind when the process is killed). Outside the repository VEHICLE_SIL_CONTROL_STUBS must name them (the
wrapper of the tools archive names the stubs that came with it).

Threads: one reader thread per source reads the Watch stream (the peers, the operations, the time, the availability
of the variables) and keeps
only the latest of what it reads (per peer, per operation) until the event loop takes it; it never waits for the
loop, and the loop never waits for it. Single calls (the time and the values, a write) are gRPC futures whose
result is passed to the loop.

The values are not taken from the stream: they are read, together with the time, with one GetSnapshot when a
screen watches them (variables.Variables.refresh), as often as the screens ask and no more. A stream of values
comes as fast as the simulation runs, and what waits in it (in the connection's buffers, which this side cannot
bound) would be old by the time it is read; a read gives the latest sample at that moment, whatever the
simulation's speed.

The token of the run is in a file that only this user can read (credentials_file), never in an argument, an
event or a message: every text that comes from the control server is cleaned of it before it is shown.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import importlib
import logging
import math
import os
import shutil
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from vehicle_sil_control.grpc_helpers import (
    BOUND_WRITE_FEATURE,
    LOCAL_PEER_PREPARE_FEATURE,
    LOCAL_PEER_START_FEATURE,
    PEER_CONTROL_FEATURE,
    PROTO,
    REASON_METADATA,
    REASON_RUN_CHANGED,
    RUN_METADATA,
    SCENARIO_CLIENT,
    STUBS_VARIABLE,
    build_can_filter_proto as _build_can_filter_proto,
    build_write_request,
    can_buckets_from_proto as _can_buckets_from_proto,
    can_frames_from_proto as _can_frames_from_proto,
    can_j1939_message_detail_from_proto as _can_j1939_message_detail_from_proto,
    can_j1939_messages_from_proto as _can_j1939_messages_from_proto,
    can_latest_from_proto as _can_latest_from_proto,
    can_summary_from_proto as _can_summary_from_proto,
    check_loopback_address as check_address,
    credentials_file,
    decode_proto_snapshot_values,
    enum_name,
    generate_stubs,
    proto_target_fields,
    redact_token,
    remove_file as remove,
    to_proto_value,
    trailing_reason,
)
from vehicle_sil_control.protocol import validate_initial_input_scalar

from .preflight import (
    GRPCIO_REQUIRED,
    PROTOBUF_REQUIRED,
    StartupError,
    at_least,
    environment,
    python_steps,
    repository,
)
from .source import (
    AVAILABILITY,
    OperationInfo,
    PeerControlError,
    PeerInfo,
    Sink,
    SnapshotInfo,
    Source,
    SourceError,
    StartCatalogInfo,
    StartCatalogRow,
    StartPeerResult,
    StopPeerResult,
    TargetInfo,
    TimeInfo,
)

FEATURE = "control-server"  # of vehicle_sil_launch version --json: run --control and the event below
INITIAL_CONTROL_FEATURE = "initial-control-v1"  # connection_id + opt-in StartCatalog on Watch
_PEER_OP_MUTATED_PRECONDITION_REASONS = frozenset({
    "handed-over",
    "peer-start-failed",
    "peer-start-reap-unconfirmed",
    "peer-stop-failed",
    "peer-stop-rejected",
})
EVENT = "control_server"  # {"address", "tls", "credentials"}: where the run's control server listens
RECONNECT_MIN_S, RECONNECT_MAX_S = 0.2, 2.0
MAX_MESSAGE = 64 * 1024 * 1024  # one peer with the most variables the launcher takes
OPERATIONS_WAITING = 4096  # operations read and not yet taken by the event loop
# Per-peer intermediate transition cap in a single drain (`>= 4` preserves generation boundaries
# under overflow without synthesizing removes). `_peer_transitions` is keyed only by peer names
# updated in `_peers | _removed` during that drain (no independent total peer-name cap in GrpcSource;
# memory is `O(32 * updated_peer_names_in_drain)` schema-less `_PeerTransition | None` records with
# zero `pb.PeerInfo`/`schema` retained in `_peer_transitions`, while standard Runner `HubTransport`
# bounds real agent names at lifetime 256).
PEER_TRANSITIONS_PER_PEER = 32
CLOSE_WAIT_S = 2.0
SYNC_TIMEOUT_S = 10.0  # for the control server to send what there is, once connected; then the connection is ended

# What this server calls of the Control API, checked in the stubs' descriptors before it starts: a stub of another
# version that lacks one of them is refused at startup instead of failing on the first run.
REQUIRED_RPCS = ("Ping", "ListPeers", "WriteBound", "GetOperation", "WaitOperation", "Watch", "GetSnapshot")
REQUIRED_FIELDS: dict[str, tuple[str, ...]] = {
    "PingReply": ("text", "server_version", "vehicle_sil", "run", "features"),
    "PeerInfo": ("participant", "incarnation", "connected", "schema", "has_agent", "virtual_time", "step_ns",
                 "sample_period_ns", "simulation_state", "connection_id"),
    "WatchRequest": ("values", "events", "operations", "time", "availability", "operation_clients_excluded",
                     "start_catalog"),
    "Update": ("dropped", "peer", "removed_peer", "operation", "availability", "time", "initial_done", "values",
               "initial"),
    "StartCatalog": ("rows",),
    "PeerValues": ("peer", "incarnation", "snapshot", "settled", "connected", "virtual_time", "availability",
                   "connection_id"),
    "GetValuesReply": ("has_values", "incarnation", "snapshot", "connection_id"),
    "GetSnapshotRequest": ("peers", "settle_timeout_ms"),
    "GetSnapshotReply": ("time", "values", "consistent", "settled"),
    "TimeState": ("now_ns", "paused", "running", "ended", "holding", "time_epoch"),
    "WriteTarget": ("peer", "incarnation", "connection_id"),
    "WriteRequest": ("writes", "at_ns", "late", "targets"),
    "WriteReply": ("seq", "accepted_at_ns", "operation"),
    "WaitOperationRequest": ("seq", "until", "timeout_ms"),
    "Operation": ("seq", "done", "targets"),
}

# Wire-schema invariants pinned for Control API v1 (field number, protobuf FieldDescriptor.TYPE_*, repeated).
_PB_TYPE_UINT64 = 4
_PB_TYPE_BOOL = 8
_PB_TYPE_STRING = 9
_PB_TYPE_MESSAGE = 11
_PB_TYPE_SINT64 = 18
_PB_LABEL_REPEATED = 3

log = logging.getLogger("vehicle_sil_gui")

# A Source made for one run: (address, token, run_id) -> Source.
SourceFactory = Callable[[str, "str | None", "str | None"], Source]


@dataclass(frozen=True)
class Library:
    grpc: object
    pb: object
    rpc: object


_PB_MODULE = "vehicle_sil.control.v1.control_pb2"
_RPC_MODULE = "vehicle_sil.control.v1.control_pb2_grpc"
_PB_REL = PROTO.with_name("control_pb2.py")
_RPC_REL = PROTO.with_name("control_pb2_grpc.py")
_STUB_MODULES: tuple[tuple[str, Path], ...] = (
    (_PB_MODULE, _PB_REL),
    (_RPC_MODULE, _RPC_REL),
)

# The library loaded for the stubs that VEHICLE_SIL_CONTROL_STUBS named then (None: none named): loaded once, and
# re-checked whenever that variable changes. A failure is not kept: the next call checks again.
_loaded: tuple[str | None, Library] | None = None
_load_lock = threading.Lock()


def _module_origin(mod: object) -> Path | None:
    raw = getattr(mod, "__file__", None)
    if not isinstance(raw, str) or not raw:
        return None
    try:
        return Path(raw).resolve()
    except OSError:
        return Path(raw)


def _same_path(left: Path, right: Path) -> bool:
    try:
        if left.exists() and right.exists():
            return os.path.samefile(left, right)
    except OSError:
        pass
    try:
        return os.path.normcase(str(left.resolve())) == os.path.normcase(str(right.resolve()))
    except OSError:
        return False


def _same_directory(left: Path | None, right: Path | None) -> bool:
    return left is not None and right is not None and _same_path(left, right)


def _matches_expected_file(mod: object, expected: Path) -> bool:
    origin = _module_origin(mod)
    return origin is not None and _same_path(origin, expected)


def _stubs_match_directory(pb: object, rpc: object, directory: Path) -> bool:
    return (
        (directory / _PB_REL).is_file()
        and (directory / _RPC_REL).is_file()
        and _matches_expected_file(pb, directory / _PB_REL)
        and _matches_expected_file(rpc, directory / _RPC_REL)
    )


def _stubs_conflict_error(
    explicit: str | None,
    stubs: Path | None,
    mod_name: str,
    existing: object,
) -> StartupError:
    origin = _module_origin(existing)
    origin_text = str(origin) if origin is not None else "another location"
    if explicit is not None:
        return StartupError(
            f"cannot switch Control API stubs to {STUBS_VARIABLE}={explicit} in this Python process: "
            f"{mod_name} was already loaded from {origin_text} (protobuf registers one stub set per process)",
            target=f"{STUBS_VARIABLE} ({explicit})",
            detected=f"already loaded from {origin_text}",
            required=f"stubs from {stubs}",
            steps=python_steps("stubs-conflict"),
            code="stubs-conflict",
        )
    required = f"stubs from {stubs}" if stubs is not None else "both Control API stub modules from the same directory"
    return StartupError(
        f"cannot load Control API stubs from proto/ in this Python process: "
        f"{mod_name} was already loaded from {origin_text} (protobuf registers one stub set per process)",
        target=f"{mod_name} ({STUBS_VARIABLE} unset)",
        detected=f"already loaded from {origin_text}",
        required=required,
        steps=python_steps("stubs-conflict"),
        code="stubs-conflict",
    )


def _split_stubs_conflict_error(existing_pb: object, existing_rpc: object) -> StartupError:
    pb_origin = _module_origin(existing_pb)
    rpc_origin = _module_origin(existing_rpc)
    pb_text = str(pb_origin) if pb_origin is not None else "an unknown location"
    rpc_text = str(rpc_origin) if rpc_origin is not None else "an unknown location"
    return StartupError(
        "cannot reuse already-loaded Control API stubs in this Python process: "
        f"{_PB_MODULE} ({pb_text}) and {_RPC_MODULE} ({rpc_text}) are not from the same directory "
        "(protobuf registers one stub set per process)",
        target=f"{_PB_MODULE}, {_RPC_MODULE}",
        detected=f"{_PB_MODULE} from {pb_text}; {_RPC_MODULE} from {rpc_text}",
        required="both Control API stub modules from the same directory",
        steps=python_steps("stubs-conflict"),
        code="stubs-conflict",
    )


def _temp_directory_label() -> str:
    try:
        return tempfile.gettempdir()
    except OSError:
        return os.environ.get("TMPDIR") or os.environ.get("TEMP") or os.environ.get("TMP") or "the temporary directory"


def _os_error_detail(exc: OSError) -> str:
    if exc.errno is not None and exc.strerror:
        return f"{type(exc).__name__}: {exc.strerror} (errno {exc.errno})"
    return f"{type(exc).__name__}: {exc}"


def load() -> Library:
    """gRPC, protobuf and the Control API stubs, checked (blocking: call it before the event loop runs, or off it).
    Raises preflight.StartupError with the whole diagnostic when they cannot be used."""
    global _loaded
    explicit = os.environ.get(STUBS_VARIABLE) or None
    with _load_lock:
        if _loaded is not None:
            loaded_explicit, library = _loaded
            if explicit is None and loaded_explicit is None:
                return library
            if explicit is not None and _stubs_match_directory(library.pb, library.rpc, Path(explicit)):
                return library
        library = _load(explicit)
        _loaded = (explicit, library)
        return library


def source_factory(library: Library) -> SourceFactory:
    """The one factory of a server: every run's source is a GrpcSource over the library loaded at startup."""
    def make(address: str, token: str | None, run_id: str | None) -> Source:
        return GrpcSource(library, address, token, run_id=run_id)
    return make


def _distribution_version(name: str) -> str | None:
    try:
        from importlib.metadata import PackageNotFoundError, version
    except ImportError:  # pragma: no cover - stdlib since 3.8
        return None
    try:
        return version(name)
    except PackageNotFoundError:
        return None


def _import(module: str, dist: str, required: str):
    try:
        return importlib.import_module(module)
    except ModuleNotFoundError as e:
        missing = e.name or module
        if module == missing or module.startswith(missing + "."):
            why = f"the Python module {module!r} is not installed"
        else:
            why = f"{module} needs the Python module {missing!r}, which is not installed"
        raise StartupError(why, target=f"{module} ({dist})", detected="not installed", required=required,
                           code="missing-module") from None
    except Exception as e:  # ImportError of a native part, OSError of a DLL, a wheel of another ABI
        found = _distribution_version(dist.split(">=")[0])
        raise StartupError(f"{module} is installed but does not load ({type(e).__name__}: {e}); a wheel of another "
                           "Python ABI or a missing native library (DLL) is typical",
                           target=f"{module} ({dist})", detected=found or "unknown", required=required,
                           code="module-load") from None


def _load(explicit: str | None) -> Library:
    grpc = _import("grpc", "grpcio", f"grpcio>={GRPCIO_REQUIRED}")
    found = str(getattr(grpc, "__version__", "") or _distribution_version("grpcio") or "unknown")
    if not at_least(found, GRPCIO_REQUIRED):
        raise StartupError("grpcio is older than this GUI server needs", target="grpc (grpcio)",
                           detected=found, required=f"grpcio>={GRPCIO_REQUIRED}", code="old-module")
    protobuf = _import("google.protobuf", "protobuf", f"protobuf>={PROTOBUF_REQUIRED}")
    found = str(getattr(protobuf, "__version__", "") or _distribution_version("protobuf") or "unknown")
    if not at_least(found, PROTOBUF_REQUIRED):
        raise StartupError("protobuf is older than this GUI server needs", target="google.protobuf (protobuf)",
                           detected=found, required=f"protobuf>={PROTOBUF_REQUIRED}", code="old-module")
    if explicit is None:
        existing_pb = sys.modules.get(_PB_MODULE)
        existing_rpc = sys.modules.get(_RPC_MODULE)
        if existing_pb is not None and existing_rpc is not None:
            pb_origin = _module_origin(existing_pb)
            rpc_origin = _module_origin(existing_rpc)
            if not _same_directory(
                pb_origin.parent if pb_origin is not None else None,
                rpc_origin.parent if rpc_origin is not None else None,
            ):
                raise _split_stubs_conflict_error(existing_pb, existing_rpc)
            where = str(pb_origin.parents[3]) if pb_origin is not None and len(pb_origin.parents) >= 4 else "loaded stubs"
            check_stubs(existing_pb, existing_rpc, where=where)
            return Library(grpc, existing_pb, existing_rpc)
        if existing_pb is not None or existing_rpc is not None:
            loaded_name, loaded_mod = (
                (_PB_MODULE, existing_pb) if existing_pb is not None else (_RPC_MODULE, existing_rpc)
            )
            raise _stubs_conflict_error(None, None, loaded_name, loaded_mod)
    stubs, made = _stubs_directory(explicit)
    pb, rpc = _import_stubs(stubs, made, explicit)
    check_stubs(pb, rpc, where=str(stubs) if not made else "the stubs made from proto/")
    return Library(grpc, pb, rpc)


def _stubs_directory(explicit: str | None) -> tuple[Path, bool]:
    """Where the stubs are, and whether this call made the directory (a temporary one, removed once imported)."""
    if explicit:
        path = Path(explicit)
        missing_file = next((f for f in (_PB_REL, _RPC_REL) if not (path / f).is_file()), None)
        if missing_file is not None:
            raise StartupError(f"{STUBS_VARIABLE}={explicit} has no {missing_file.as_posix()}",
                               target=f"{STUBS_VARIABLE} ({missing_file.as_posix()})", detected="missing",
                               required="stubs of this version's proto/vehicle_sil/control/v1/control.proto",
                               steps=python_steps("stale-stubs"), code="stubs-missing")
        return path, False
    repo = repository() if environment() == "repository" else None
    if repo is None:
        raise StartupError(f"no Control API stubs: outside the vehicle-sil repository {STUBS_VARIABLE} must name "
                           "the stubs made from this version's proto file (they are not assumed to be in the "
                           "installed package)", target=STUBS_VARIABLE, detected="not set",
                           required="a directory with vehicle_sil/control/v1/control_pb2.py",
                           steps=python_steps("no-stubs"), code="stubs-missing")
    try:
        importlib.import_module("grpc_tools.protoc")
    except Exception as e:
        raise StartupError(f"the Control API stubs cannot be made from {repo / 'proto' / PROTO} without "
                           f"grpcio-tools ({type(e).__name__}: {e})", target="grpc_tools (grpcio-tools)",
                           detected="not installed" if isinstance(e, ModuleNotFoundError) else "does not load",
                           required="grpcio-tools", steps=python_steps("generate"), code="stubs-generate") from None
    try:
        out = Path(tempfile.mkdtemp(prefix="vehicle-sil-gui-stubs-"))
    except OSError as e:
        temp_base = _temp_directory_label()
        detail = _os_error_detail(e)
        raise StartupError(
            f"cannot create a temporary directory for Control API stubs in {temp_base} ({detail}): "
            "check free disk space and directory permissions",
            target=f"temporary directory ({temp_base})",
            detected=detail,
            required="a writable temporary directory with free disk space",
            steps=python_steps("stubs-tempdir"),
            code="stubs-tempdir",
        ) from e
    try:
        generate_stubs(repo, out)
    except BaseException as e:
        shutil.rmtree(out, ignore_errors=True)
        if not isinstance(e, Exception):
            raise
        raise StartupError(f"making the Control API stubs from {repo / 'proto' / PROTO} failed "
                           f"({type(e).__name__}: {e})", target="grpc_tools.protoc (grpcio-tools)",
                           steps=python_steps("generate"), code="stubs-generate") from e
    return out, True


def _import_stubs(stubs: Path, made: bool, explicit: str | None) -> tuple[Any, Any]:
    # One process holds one set of stubs (protobuf registers the proto file once).
    # Verify both pb and rpc origins against `stubs` before and after import (for both explicit
    # directories and freshly generated repo temp directories) so a previously loaded set or half
    # from another directory is never silently reused or mixed.
    added_to_path = False
    try:
        for mod_name, rel_path in _STUB_MODULES:
            existing = sys.modules.get(mod_name)
            if existing is not None and not _matches_expected_file(existing, stubs / rel_path):
                raise _stubs_conflict_error(explicit, stubs, mod_name, existing)
        existing_pb = sys.modules.get(_PB_MODULE)
        existing_rpc = sys.modules.get(_RPC_MODULE)
        if existing_pb is not None and existing_rpc is not None:
            return existing_pb, existing_rpc
        sys.path.insert(0, str(stubs))
        added_to_path = True
        importlib.invalidate_caches()
        try:
            pb = importlib.import_module(_PB_MODULE)
            rpc = importlib.import_module(_RPC_MODULE)
        except Exception as e:
            where = f"{STUBS_VARIABLE}={explicit}" if explicit else "the stubs made from proto/"
            raise StartupError(f"the Control API stubs of {where} cannot be loaded ({type(e).__name__}: {e}): they "
                               "do not match the installed protobuf/grpcio or this version's proto file",
                               target=f"{_PB_MODULE} ({stubs})", steps=python_steps("stale-stubs" if explicit else
                                                                                   "generate"),
                               code="stubs-stale") from e
        for mod_name, rel_path, mod in ((_PB_MODULE, _PB_REL, pb), (_RPC_MODULE, _RPC_REL, rpc)):
            if not _matches_expected_file(mod, stubs / rel_path):
                raise _stubs_conflict_error(explicit, stubs, mod_name, mod)
        return pb, rpc
    finally:
        if added_to_path:
            with contextlib.suppress(ValueError):
                sys.path.remove(str(stubs))
        if made:
            shutil.rmtree(stubs, ignore_errors=True)


class _ProbeChannel:
    """Minimal gRPC channel stand-in so check_stubs() can verify ControlServiceStub binds every required RPC."""

    def _method(self, *_args: object, **_kwargs: object) -> Callable[..., None]:
        return lambda *_a, **_kw: None

    unary_unary = _method
    unary_stream = _method
    stream_unary = _method
    stream_stream = _method


def check_stubs(pb: Any, rpc: Any, *, where: str) -> None:
    """Refuses stubs that lack a call or a field this server uses (stubs of another vehicle-sil version)."""
    missing: list[str] = []
    file_desc = getattr(pb, "DESCRIPTOR", None)
    services = getattr(file_desc, "services_by_name", None) or {}
    service = services.get("ControlService")
    stub_cls = getattr(rpc, "ControlServiceStub", None)
    if service is None or not callable(stub_cls):
        missing.append("service ControlService")
    else:
        methods = {m.name for m in service.methods}
        missing.extend(f"rpc {name}" for name in REQUIRED_RPCS if name not in methods)
        try:
            stub = stub_cls(_ProbeChannel())
        except Exception as e:
            missing.append(f"ControlServiceStub ({type(e).__name__}: {e})")
        else:
            for name in REQUIRED_RPCS:
                if not callable(getattr(stub, name, None)):
                    missing.append(f"ControlServiceStub.{name}")
    messages = getattr(file_desc, "message_types_by_name", None) or {}
    for message, fields in REQUIRED_FIELDS.items():
        desc = messages.get(message)
        if desc is None:
            missing.append(f"message {message}")
            continue
        missing.extend(f"{message}.{f}" for f in fields if f not in desc.fields_by_name)

    def _check_field(
        msg_desc: Any,
        msg_name: str,
        field_name: str,
        *,
        number: int,
        field_type: int,
        repeated: bool = False,
        oneof: str | None = None,
        message_name: str | None = None,
    ) -> Any:
        if msg_desc is None:
            return None
        fdesc = getattr(msg_desc, "fields_by_name", {}).get(field_name)
        if fdesc is None:
            return None
        if hasattr(fdesc, "is_repeated"):
            is_repeated = bool(fdesc.is_repeated)
        else:
            is_repeated = getattr(fdesc, "label", None) == _PB_LABEL_REPEATED
        actual_oneof = getattr(getattr(fdesc, "containing_oneof", None), "name", None)
        actual_msg_type = getattr(fdesc, "message_type", None)
        actual_msg_name = getattr(actual_msg_type, "name", None)
        if (
            getattr(fdesc, "number", None) != number
            or getattr(fdesc, "type", None) != field_type
            or is_repeated != repeated
            or (oneof is not None and actual_oneof != oneof)
            or (message_name is not None and actual_msg_name != message_name)
        ):
            missing.append(f"{msg_name}.{field_name} (wire schema mismatch)")
            return None
        return actual_msg_type

    _check_field(messages.get("PingReply"), "PingReply", "text", number=1, field_type=_PB_TYPE_STRING)
    _check_field(messages.get("PingReply"), "PingReply", "server_version", number=2, field_type=_PB_TYPE_STRING)
    _check_field(messages.get("PingReply"), "PingReply", "vehicle_sil", number=3, field_type=_PB_TYPE_STRING)
    _check_field(messages.get("PingReply"), "PingReply", "run", number=4, field_type=_PB_TYPE_STRING)
    _check_field(
        messages.get("PingReply"),
        "PingReply",
        "features",
        number=5,
        field_type=_PB_TYPE_STRING,
        repeated=True,
    )
    _check_field(messages.get("PeerInfo"), "PeerInfo", "connection_id", number=11, field_type=_PB_TYPE_UINT64)
    _check_field(messages.get("PeerValues"), "PeerValues", "connection_id", number=8, field_type=_PB_TYPE_UINT64)
    _check_field(messages.get("GetValuesReply"), "GetValuesReply", "connection_id", number=4, field_type=_PB_TYPE_UINT64)
    _check_field(messages.get("WriteTarget"), "WriteTarget", "peer", number=1, field_type=_PB_TYPE_STRING)
    _check_field(messages.get("WriteTarget"), "WriteTarget", "incarnation", number=2, field_type=_PB_TYPE_STRING)
    _check_field(messages.get("WriteTarget"), "WriteTarget", "connection_id", number=3, field_type=_PB_TYPE_UINT64)
    _check_field(
        messages.get("WriteRequest"),
        "WriteRequest",
        "targets",
        number=4,
        field_type=_PB_TYPE_MESSAGE,
        repeated=True,
        message_name="WriteTarget",
    )
    _check_field(messages.get("WriteReply"), "WriteReply", "accepted_at_ns", number=2, field_type=_PB_TYPE_SINT64)
    _check_field(
        messages.get("WriteReply"),
        "WriteReply",
        "operation",
        number=3,
        field_type=_PB_TYPE_MESSAGE,
        message_name="Operation",
    )
    _check_field(messages.get("WatchRequest"), "WatchRequest", "start_catalog", number=10, field_type=_PB_TYPE_BOOL)
    _check_field(
        messages.get("Update"),
        "Update",
        "initial",
        number=11,
        field_type=_PB_TYPE_MESSAGE,
        oneof="kind",
        message_name="StartCatalog",
    )
    row_desc = _check_field(
        messages.get("StartCatalog"),
        "StartCatalog",
        "rows",
        number=1,
        field_type=_PB_TYPE_MESSAGE,
        repeated=True,
        message_name="Row",
    )
    if row_desc is not None:
        row_fields = getattr(row_desc, "fields_by_name", None) or {}
        for fname in ("peer", "connection", "reason"):
            if fname not in row_fields:
                missing.append(f"StartCatalog.Row.{fname}")
        _check_field(row_desc, "StartCatalog.Row", "peer", number=1, field_type=_PB_TYPE_STRING)
        _check_field(row_desc, "StartCatalog.Row", "connection", number=2, field_type=_PB_TYPE_UINT64)
        _check_field(row_desc, "StartCatalog.Row", "reason", number=3, field_type=_PB_TYPE_STRING)
    elif messages.get("StartCatalog") is not None and "rows" in getattr(messages["StartCatalog"], "fields_by_name", {}):
        # rows mismatch already recorded above
        pass

    if missing:
        shown = ", ".join(missing[:8]) + (f" and {len(missing) - 8} more" if len(missing) > 8 else "")
        target = ("vehicle_sil.control.v1.control_pb2_grpc"
                  if all(item.startswith("ControlServiceStub") for item in missing)
                  else "vehicle_sil.control.v1.control_pb2")
        raise StartupError(f"the Control API stubs of {where} are of another version: they lack {shown}",
                           target=target, detected="stubs without " + missing[0],
                           required="stubs of this version's proto/vehicle_sil/control/v1/control.proto",
                           steps=python_steps("stale-stubs"), code="stubs-stale")


class _Snapshot:
    """A sample as it came (a protobuf Snapshot), turned into values only when a screen needs them."""

    __slots__ = ("incarnation", "time_ns", "sequence", "count", "_values", "origin")

    def __init__(self, incarnation: str, snapshot, origin: int = 0):
        self.incarnation = incarnation
        self.time_ns = snapshot.time_ns
        self.sequence = snapshot.sequence
        self._values = snapshot.values
        self.count = len(self._values)
        self.origin = origin if type(origin) is int and origin >= 0 else 0

    def decode(self, types: list[str]) -> list:
        return decode_proto_snapshot_values(self._values, types)


_UINT64_MAX = (1 << 64) - 1


def _is_valid_uint64(value: object) -> bool:
    return type(value) is int and 0 <= value <= _UINT64_MAX


def _unsent_error(kind: str, message: str) -> SourceError:
    err = SourceError(kind, message)
    err.dispatched = False  # type: ignore[attr-defined]
    return err


@dataclass(frozen=True, slots=True)
class _PeerTransition:
    """Schema-less intermediate peer lifecycle transition buffered between `_follow()` and `_take()`."""

    name: str
    incarnation: str
    connected: bool
    simulation_state: str
    connection_id: int
    has_agent: bool


def _peer_transition(p) -> _PeerTransition:
    return _PeerTransition(
        name=p.participant,
        incarnation=p.incarnation,
        connected=bool(p.connected),
        simulation_state=p.simulation_state or "",
        connection_id=int(p.connection_id),
        has_agent=bool(p.has_agent),
    )


class GrpcSource:
    def __init__(self, library: Library, address: str, token: str | None, *, run_id: str | None = None):
        self._grpc, self._pb = library.grpc, library.pb
        self._peer_var_names: dict[tuple[str, str], list[str]] = {}
        self._address = address
        self._token = token
        metadata: list[tuple[str, str]] = []
        if token:
            metadata.append(("authorization", f"Bearer {token}"))
        if run_id:
            metadata.append((RUN_METADATA, run_id))
        self._metadata = tuple(metadata) or None
        self._channel = self._grpc.insecure_channel(address, options=[
            ("grpc.enable_retries", 0),
            ("grpc.enable_http_proxy", 0),
            ("grpc.max_receive_message_length", MAX_MESSAGE),
        ])
        try:
            self._stub = library.rpc.ControlServiceStub(self._channel)
        except BaseException:
            with contextlib.suppress(Exception):
                self._channel.close()
            raise
        self._loop: asyncio.AbstractEventLoop | None = None
        self._sink: Sink | None = None
        self._thread: threading.Thread | None = None
        self._thread_done: asyncio.Event | None = None
        self._done_future: concurrent.futures.Future[None] | None = None
        self._reader_exited = threading.Event()
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._stop_flag = False
        self._taken_flag = False  # the loop has taken a lost connection: the reader may connect again
        self._watch_ended = False  # terminal TimeState.ended=True observed on Watch: do not open another Watch stream
        self._call = None
        self._scheduled = False
        self._closed = False
        self._bound_write_verified = False
        self._peer_control_verified = False
        self._write_dispatched = False
        self._last_write_operation: OperationInfo | None = None
        # read by the reader, taken by the loop (under _lock)
        self._peers: dict[str, object] = {}
        # Ordered per-peer intermediate lifecycle transitions before final `_peers`/`_removed`
        # (keyed strictly by peer names in `_peers | _removed` for the current drain):
        # `_PeerTransition` (schema-less) or `None` (observed `removed_peer`).
        self._peer_transitions: dict[str, list[_PeerTransition | None]] = {}
        self._peer_states: dict[str, tuple[str, bool, str, int]] = {}  # per-stream (incarnation, connected, sim_state, conn_id)
        self._removed: set[str] = set()
        self._values: dict[str, object] = {}
        self._operations: dict[int, object] = {}
        self._availability: dict[str, object] = {}  # the latest PeerAvailability of each peer
        self._initial_catalogs: list[StartCatalogInfo] = []  # immutable StartCatalog slot(s); preserves conflicts in one drain
        self._time = None
        self._synced = False
        self._dropped = False
        self._lost: tuple[str, bool] | None = None

    # ------------------------------------------------------------ the event loop's side

    def start(self, sink: Sink) -> None:
        self._loop = asyncio.get_running_loop()
        self._sink = sink
        self._thread_done = asyncio.Event()
        self._done_future = concurrent.futures.Future()
        self._reader_exited.clear()
        with self._cond:
            self._stop_flag = False
            self._taken_flag = False
            self._watch_ended = False
        self._thread = threading.Thread(target=self._read, name="vehicle_sil_gui control", daemon=True)
        try:
            self._thread.start()
        except BaseException:
            self._thread = None
            self._closed = True
            with self._cond:
                self._stop_flag = True
                self._taken_flag = True
                self._cond.notify_all()
            with contextlib.suppress(Exception):
                self._channel.close()
            raise

    def _clear_buffered_locked(self) -> None:
        """Under `_lock`/`_cond`: clear buffered Watch state so nothing is retained or carried over."""
        self._peers.clear()
        self._peer_transitions.clear()
        self._removed.clear()
        self._peer_states.clear()
        self._values.clear()
        self._operations.clear()
        self._availability.clear()
        self._initial_catalogs.clear()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        with self._cond:
            self._stop_flag = True
            self._taken_flag = True
            self._clear_buffered_locked()
            self._cond.notify_all()
            call = self._call
        if call is not None:
            call.cancel()
        self._channel.close()  # ends every call
        thread = self._thread
        if thread is None or not thread.is_alive():
            return
        deadline = time.monotonic() + CLOSE_WAIT_S
        done = self._thread_done
        done_future = self._done_future
        same_loop = self._loop is asyncio.get_running_loop()
        if done is not None and same_loop and not self._reader_exited.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(done.wait(), timeout=CLOSE_WAIT_S)
        elif done_future is not None and not self._reader_exited.is_set():
            # Cross-loop close(): wrap the thread-safe Future on the caller's loop (no sleep polling).
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(asyncio.wrap_future(done_future), timeout=CLOSE_WAIT_S)
        elif not self._reader_exited.is_set():
            await asyncio.to_thread(thread.join, CLOSE_WAIT_S)
            return
        if self._reader_exited.is_set() and thread.is_alive():
            # _read() has already reached its finally block; join the exiting OS thread off the event loop
            # so thread.is_alive() is reliably False when close() returns without blocking the loop.
            remaining = max(0.0, deadline - time.monotonic())
            if remaining > 0.0:
                await asyncio.to_thread(thread.join, remaining)

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        reply = await self._unary(self._stub.ListPeers, self._pb.ListPeersRequest(), timeout_s)
        return [self._peer(p) for p in reply.peers]

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        if getattr(self, "_closed", False):
            raise SourceError("unavailable", "the connection to the control server is closed")
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise SourceError("timeout", "DEADLINE_EXCEEDED: snapshot read timed out before dispatch")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        if settle:
            # Cap settle_timeout_ms strictly below timeout_s so short-timeout callers retain margin for
            # the server's settle timeout response and immediate settle_timeout_ms=0 fallback.
            settle_timeout_ms = min(500, max(1, int(timeout_s * 500)))
            try:
                reply = await self._unary(
                    self._stub.GetSnapshot,
                    self._pb.GetSnapshotRequest(peers=peers, settle_timeout_ms=settle_timeout_ms),
                    timeout_s,
                    exhausted="wait-exhausted",
                )
            except SourceError as e:
                if e.kind not in ("timeout", "wait-exhausted"):
                    raise
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise
                reply = await self._unary(
                    self._stub.GetSnapshot,
                    self._pb.GetSnapshotRequest(peers=peers),
                    remaining,
                    exhausted="too-large",
                )
        else:
            reply = await self._unary(
                self._stub.GetSnapshot,
                self._pb.GetSnapshotRequest(peers=peers),
                timeout_s,
                exhausted="too-large",
            )
        samples = {
            v.peer: _Snapshot(
                v.incarnation,
                v.snapshot,
                int(v.connection_id) if v.connected and v.connection_id > 0 else 0,
            )
            if v.HasField("snapshot")
            else None
            for v in reply.values
        }
        settled = bool(reply.settled)
        peer_settled: dict[str, bool] = {}
        peer_availability: dict[str, dict[str, str]] = {}
        peer_availability_invalid: set[str] = set()
        peer_incarnation: dict[str, str] = {}
        peer_connected: dict[str, bool] = {}
        peer_virtual_time: dict[str, bool | None] = {}
        for v in reply.values:
            peer_incarnation[v.peer] = v.incarnation
            peer_connected[v.peer] = bool(v.connected)
            peer_virtual_time[v.peer] = bool(v.virtual_time) if v.incarnation else None
            peer_settled[v.peer] = bool(v.settled) or settled
            raw_av = v.availability
            if raw_av:
                var_names = self._peer_var_names.get((v.peer, v.incarnation))
                if var_names is None or len(var_names) != len(raw_av):
                    peer_availability_invalid.add(v.peer)
                else:
                    projected: dict[str, str] = {}
                    valid = True
                    for name, s in zip(var_names, raw_av):
                        st = self._state_strict(s)
                        if st is None:
                            valid = False
                            break
                        projected[name] = st
                    if valid:
                        peer_availability[v.peer] = projected
                    else:
                        peer_availability_invalid.add(v.peer)
        return SnapshotInfo(
            _time(reply.time),
            samples,
            reply.consistent,
            settled=settled,
            peer_settled=peer_settled,
            peer_availability=peer_availability,
            peer_incarnation=peer_incarnation,
            peer_connected=peer_connected,
            peer_virtual_time=peer_virtual_time,
            peer_availability_invalid=frozenset(peer_availability_invalid),
        )

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        if not _is_valid_uint64(seq):
            return None
        reply = await self._unary(self._stub.GetOperation, self._pb.GetOperationRequest(seq=seq), timeout_s,
                                  missing=None)
        return None if reply is None else self._operation(reply)

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        if not _is_valid_uint64(seq):
            return None
        if getattr(self, "_closed", False):
            raise SourceError("unavailable", "the connection to the control server is closed")
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise SourceError("timeout", "DEADLINE_EXCEEDED: wait for queued timed out")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        pb = self._pb
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise SourceError("timeout", "DEADLINE_EXCEEDED: wait for queued timed out")
        timeout_ms = min(2 ** 31 - 1, math.ceil(remaining * 1000))
        request = pb.WaitOperationRequest(seq=seq, until=pb.WAIT_FOR_QUEUED, timeout_ms=timeout_ms)
        reply = await self._unary(self._stub.WaitOperation, request, remaining, missing=None)
        return None if reply is None else self._operation(reply)

    def _mark_write_dispatched(self) -> None:
        self._write_dispatched = True

    async def write(
        self,
        writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_s: float,
        *,
        targets: Mapping[str, tuple[str, int]],
    ) -> int:
        self._write_dispatched = False
        self._last_write_operation = None
        if getattr(self, "_closed", False):
            raise _unsent_error("unavailable", "the connection to the control server is closed")
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise _unsent_error("timeout", "DEADLINE_EXCEEDED: write timed out before dispatch")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        request = build_write_request(
            writes,
            self._pb,
            at_ns=at_ns,
            late=late,
            allow_gui_late=True,
            targets=targets,
        )
        if not self._bound_write_verified:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise _unsent_error("timeout", "DEADLINE_EXCEEDED: write timed out before dispatch")
            try:
                ping = await self._unary(
                    self._stub.Ping,
                    self._pb.PingRequest(),
                    remaining,
                    unimplemented=self._UNIMPLEMENTED,
                )
            except SourceError as exc:
                if exc.kind in ("timeout", "unavailable"):
                    raise _unsent_error(exc.kind, str(exc)) from None
                raise
            if ping is self._UNIMPLEMENTED or BOUND_WRITE_FEATURE not in getattr(ping, "features", ()):
                raise SourceError(
                    "unsupported-server",
                    f"control server does not advertise required feature {BOUND_WRITE_FEATURE!r} "
                    "(target-bound writes are not supported by this server)",
                )
            self._bound_write_verified = True
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise _unsent_error("timeout", "DEADLINE_EXCEEDED: write timed out before dispatch")
        if getattr(self, "_closed", False):
            raise _unsent_error("unavailable", "the connection to the control server is closed")
        reply = await self._unary(
            self._stub.WriteBound,
            request,
            remaining,
            unimplemented=self._UNIMPLEMENTED,
            on_dispatched=self._mark_write_dispatched,
        )
        if reply is self._UNIMPLEMENTED:
            self._bound_write_verified = False
            raise SourceError(
                "unsupported-server",
                "UNIMPLEMENTED: control server does not implement WriteBound "
                "(target-bound writes are not supported by this server)",
            )
        seq = int(reply.seq)
        sink = self._sink
        if reply.HasField("operation") and int(reply.operation.seq) == seq:
            op = self._operation(reply.operation)
            self._last_write_operation = op
            if not self._closed and sink is not None:
                sink.on_operations([op])
        return seq

    async def _unary_raw_peer(
        self,
        method,
        request,
        timeout_s: float,
        *,
        op: str,
        mutating_rpc: bool,
    ):
        """Dispatches one unary gRPC call for peer control, mapping RpcError and trailing reason without retries."""
        grpc = self._grpc
        timeout_code = "peer-start-timeout" if op == "start" else "peer-stop-timeout"
        cancel_code = "peer-start-cancelled" if op == "start" else "peer-stop-cancelled"
        fail_code = "peer-start-failed" if op == "start" else "peer-stop-failed"
        if getattr(self, "_closed", False):
            raise PeerControlError(
                502,
                fail_code,
                "the connection to the control server is closed",
                mutated=False,
                reason="closed",
            )
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise PeerControlError(
                504,
                timeout_code,
                "DEADLINE_EXCEEDED: deadline expired before RPC dispatch",
                mutated=False,
                reason=timeout_code,
            )
        loop = asyncio.get_running_loop()
        result: asyncio.Future = loop.create_future()
        try:
            call = method.future(request, timeout=timeout_s, metadata=self._metadata)
        except Exception as exc:  # channel closed before RPC dispatch
            raise PeerControlError(
                502,
                fail_code,
                self._clean(f"the control server cannot be called ({type(exc).__name__})"),
                mutated=False,
                reason="closed",
            ) from None

        def settle() -> None:
            if result.done():
                return
            try:
                result.set_result(call.result())
            except BaseException as exc:
                result.set_exception(exc)

        def done(_call) -> None:
            try:
                loop.call_soon_threadsafe(settle)
            except RuntimeError:
                pass

        call.add_done_callback(done)
        try:
            return await result
        except asyncio.CancelledError:
            call.cancel()
            raise
        except grpc.RpcError as exc:
            code = exc.code()
            reason = trailing_reason(exc)
            msg = self._clean(f"{code.name}: {exc.details() or 'no details'}")
            if code == grpc.StatusCode.UNIMPLEMENTED:
                self._peer_control_verified = False
                raise PeerControlError(
                    409,
                    "launcher-unsupported",
                    msg,
                    mutated=False,
                    reason=reason or "launcher-unsupported",
                ) from None
            if code == grpc.StatusCode.INVALID_ARGUMENT:
                raise PeerControlError(
                    400,
                    "invalid-field",
                    msg,
                    mutated=False,
                    reason=reason or "invalid-field",
                ) from None
            if code == grpc.StatusCode.PERMISSION_DENIED:
                err_code = reason or "permission-denied"
                raise PeerControlError(
                    403,
                    err_code,
                    msg,
                    mutated=False,
                    reason=err_code,
                ) from None
            if code == grpc.StatusCode.FAILED_PRECONDITION:
                err_code = reason or "peer-op-refused"
                mutated = mutating_rpc and (reason in _PEER_OP_MUTATED_PRECONDITION_REASONS)
                raise PeerControlError(
                    409,
                    err_code,
                    msg,
                    mutated=mutated,
                    reason=err_code,
                ) from None
            if code == grpc.StatusCode.RESOURCE_EXHAUSTED:
                raise PeerControlError(
                    503,
                    "peer-op-busy",
                    msg,
                    mutated=False,
                    reason=reason or "peer-op-busy",
                ) from None
            if code == grpc.StatusCode.DEADLINE_EXCEEDED:
                raise PeerControlError(
                    504,
                    timeout_code,
                    msg,
                    mutated=mutating_rpc,
                    reason=reason or timeout_code,
                ) from None
            if code == grpc.StatusCode.CANCELLED:
                raise PeerControlError(
                    409,
                    cancel_code,
                    msg,
                    mutated=mutating_rpc,
                    reason=reason or cancel_code,
                ) from None
            raise PeerControlError(
                502,
                fail_code,
                msg,
                mutated=mutating_rpc,
                reason=reason or code.name.lower(),
            ) from None
        except Exception as exc:
            raise PeerControlError(
                502,
                fail_code,
                self._clean(f"the call was ended ({type(exc).__name__})"),
                mutated=mutating_rpc,
                reason="unavailable",
            ) from None

    @property
    def is_closed(self) -> bool:
        return bool(self._closed)

    def matches_operator_credentials(self, token: str | None, run_id: str | None) -> bool:
        return bool(token and run_id) and self._metadata == (
            ("authorization", f"Bearer {token}"),
            (RUN_METADATA, run_id),
        )

    def supports_local_peer_control(self, ping: Any) -> bool:
        features = getattr(ping, "features", ())
        request_type = getattr(self._pb, "StartPeerRequest", None)
        return (
            PEER_CONTROL_FEATURE in features
            and LOCAL_PEER_START_FEATURE in features
            and LOCAL_PEER_PREPARE_FEATURE in features
            and callable(getattr(self._stub, "StartPeer", None))
            and callable(getattr(self._stub, "PreparePeer", None))
            and hasattr(self._pb, "PreparePeerRequest")
            and hasattr(request_type, "LocalDefinition")
        )

    async def ping_peer_control(self, deadline: float, *, op: str = "start") -> Any:
        remaining = deadline - asyncio.get_running_loop().time()
        return await self._unary_raw_peer(
            self._stub.Ping,
            self._pb.PingRequest(),
            remaining,
            op=op,
            mutating_rpc=False,
        )

    async def _ensure_peer_control_supported(self, deadline: float, *, op: str) -> None:
        if self._peer_control_verified:
            return
        ping = await self.ping_peer_control(deadline, op=op)
        if PEER_CONTROL_FEATURE not in getattr(ping, "features", ()):
            raise PeerControlError(
                409,
                "launcher-unsupported",
                f"control server does not advertise required feature {PEER_CONTROL_FEATURE!r} "
                "(individual peer control is not supported by this launcher)",
                mutated=False,
                reason="launcher-unsupported",
            )
        self._peer_control_verified = True

    async def start_peer(
        self,
        peer: str,
        initial_inputs: Mapping[str, bool | int | float] | None = None,
        timeout_s: float = 60.0,
    ) -> StartPeerResult:
        """Starts or restarts one participant via Control Server `StartPeer` without automatic retries."""
        if not isinstance(peer, str) or not peer:
            raise PeerControlError(
                400,
                "invalid-field",
                "peer must be a non-empty string",
                mutated=False,
                reason="invalid-field",
            )
        if getattr(self, "_closed", False):
            raise PeerControlError(
                502,
                "peer-start-failed",
                "the connection to the control server is closed",
                mutated=False,
                reason="closed",
            )
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise PeerControlError(
                504,
                "peer-start-timeout",
                "DEADLINE_EXCEEDED: deadline expired before RPC dispatch",
                mutated=False,
                reason="peer-start-timeout",
            )
        proto_inputs = self._peer_inputs(initial_inputs)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        await self._ensure_peer_control_supported(deadline, op="start")
        remaining = deadline - loop.time()
        timeout_ms = min(2**31 - 1, max(1, math.ceil(remaining * 1000))) if remaining > 0 else 1
        request = self._pb.StartPeerRequest(peer=peer, initial_inputs=proto_inputs, timeout_ms=timeout_ms)
        return await self._send_peer_start(request, deadline)

    def _peer_inputs(self, initial_inputs: Mapping[str, bool | int | float] | None) -> list[Any]:
        input_cls = getattr(self._pb, "PeerInput", None)
        if (not callable(getattr(self._stub, "StartPeer", None))
                or getattr(self._pb, "StartPeerRequest", None) is None or input_cls is None):
            raise PeerControlError(
                409,
                "launcher-unsupported",
                "Control API stubs do not include StartPeer (individual peer control is not supported)",
                mutated=False,
                reason="launcher-unsupported",
            )
        proto_inputs = []
        for var_name, raw_val in (initial_inputs or {}).items():
            if not isinstance(var_name, str) or not var_name:
                raise PeerControlError(
                    400,
                    "invalid-field",
                    "initial_inputs keys must be non-empty strings",
                    mutated=False,
                    reason="invalid-field",
                )
            try:
                val = validate_initial_input_scalar(raw_val, key=var_name, name="initial_inputs")
            except (TypeError, ValueError) as exc:
                raise PeerControlError(
                    400,
                    "invalid-field",
                    str(exc),
                    mutated=False,
                    reason="invalid-field",
                ) from None
            proto_inputs.append(input_cls(name=var_name, value=to_proto_value(val, self._pb)))

        return proto_inputs

    def encode_peer_inputs(self, initial_inputs: Mapping[str, bool | int | float] | None) -> list[Any]:
        return self._peer_inputs(initial_inputs)

    def build_local_peer_start_request(
        self,
        *,
        resolved_path: str,
        sha256: str,
        selection_id: str,
        peer: str,
        assignments: Mapping[str, str],
        initial_inputs: Sequence[Any],
        timeout_ms: int,
    ) -> Any:
        """Build a StartPeerRequest carrying local_definition while keeping peer empty."""
        # Leave the registered name empty so a server ignoring the new field cannot
        # accidentally start a vehicle participant of the same name.
        request = self._pb.StartPeerRequest(initial_inputs=initial_inputs, timeout_ms=timeout_ms)
        local = request.local_definition
        local.resolved_path = resolved_path
        local.sha256 = sha256
        local.selection_id = selection_id
        local.peer = peer
        for port, bus in assignments.items():
            local.assignments.add(executable_port=port, simulation_bus=bus)
        return request

    async def send_local_peer_start(self, request: Any, deadline: float) -> StartPeerResult:
        """Dispatch a prebuilt local-definition StartPeerRequest under the caller's deadline."""
        return await self._send_peer_start(request, deadline)

    async def prepare_local_peer(
        self,
        *,
        resolved_path: str,
        sha256: str,
        saved: bool,
        deadline: float,
    ) -> Any:
        """Dispatch one PreparePeer RPC under the caller's deadline without retries."""
        request = self._pb.PreparePeerRequest(
            resolved_path=resolved_path,
            sha256=sha256,
            saved=saved,
        )
        remaining = deadline - asyncio.get_running_loop().time()
        return await self._unary_raw_peer(
            self._stub.PreparePeer,
            request,
            remaining,
            op="start",
            mutating_rpc=False,
        )

    async def _send_peer_start(self, request: Any, deadline: float) -> StartPeerResult:
        remaining = deadline - asyncio.get_running_loop().time()
        reply = await self._unary_raw_peer(self._stub.StartPeer, request, remaining, op="start", mutating_rpc=True)
        return StartPeerResult(
            peer=str(reply.peer),
            connection_id=int(reply.connection_id),
            incarnation=str(reply.incarnation),
        )

    async def stop_peer(
        self,
        peer: str,
        incarnation: str,
        connection_id: int,
        timeout_s: float = 60.0,
    ) -> StopPeerResult:
        """Stops one participant pinned by `(peer, incarnation, connection_id)` without automatic retries."""
        if not isinstance(peer, str) or not peer:
            raise PeerControlError(
                400,
                "invalid-field",
                "target.peer must be a non-empty string",
                mutated=False,
                reason="invalid-field",
            )
        if not isinstance(incarnation, str) or not incarnation:
            raise PeerControlError(
                400,
                "invalid-field",
                "target.incarnation must be a non-empty string",
                mutated=False,
                reason="invalid-field",
            )
        if not _is_valid_uint64(connection_id) or connection_id < 1:
            raise PeerControlError(
                400,
                "invalid-field",
                "target.connection_id must be a positive uint64 integer",
                mutated=False,
                reason="invalid-field",
            )
        if getattr(self, "_closed", False):
            raise PeerControlError(
                502,
                "peer-stop-failed",
                "the connection to the control server is closed",
                mutated=False,
                reason="closed",
            )
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise PeerControlError(
                504,
                "peer-stop-timeout",
                "DEADLINE_EXCEEDED: deadline expired before RPC dispatch",
                mutated=False,
                reason="peer-stop-timeout",
            )
        method = getattr(self._stub, "StopPeer", None)
        req_cls = getattr(self._pb, "StopPeerRequest", None)
        target_cls = getattr(self._pb, "WriteTarget", None)
        if not callable(method) or req_cls is None or target_cls is None:
            raise PeerControlError(
                409,
                "launcher-unsupported",
                "Control API stubs do not include StopPeer (individual peer control is not supported)",
                mutated=False,
                reason="launcher-unsupported",
            )
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        await self._ensure_peer_control_supported(deadline, op="stop")
        remaining = deadline - loop.time()
        timeout_ms = min(2**31 - 1, max(1, math.ceil(remaining * 1000))) if remaining > 0 else 1
        request = req_cls(
            target=target_cls(peer=peer, incarnation=incarnation, connection_id=connection_id),
            timeout_ms=timeout_ms,
        )
        reply = await self._unary_raw_peer(method, request, remaining, op="stop", mutating_rpc=True)
        return StopPeerResult(
            peer=str(reply.peer),
            connection_id=int(reply.connection_id),
            incarnation=str(reply.incarnation),
            forced=bool(reply.forced),
        )

    async def can_summary(self, *, timeout_s: float = 5.0) -> dict[str, Any] | None:
        """Read live CAN ring-buffer retention and network summary, or None if unsupported by the server/stubs."""
        method = getattr(self._stub, "GetCanSummary", None)
        req_cls = getattr(self._pb, "GetCanSummaryRequest", None)
        if method is None or req_cls is None:
            return None
        reply = await self._unary(method, req_cls(), timeout_s, unimplemented=None)
        return None if reply is None else _can_summary_from_proto(reply)

    async def query_can_frames(
        self,
        *,
        networks: list[str] | None = None,
        can_ids: list[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgns: list[int] | None = None,
        sas: list[int] | None = None,
        das: list[int] | None = None,
        da_kind: str | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: str = "forward",
        after_seq: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
        timeout_s: float = 5.0,
    ) -> dict[str, Any] | None:
        """Query filtered, cursor-paged live CAN frames, or None if unsupported by the server/stubs."""
        method = getattr(self._stub, "QueryCanFrames", None)
        req_cls = getattr(self._pb, "QueryCanFramesRequest", None)
        if method is None or req_cls is None:
            return None
        pb = self._pb
        flt = _build_can_filter_proto(
            pb,
            networks=networks,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgns=pgns,
            sas=sas,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
        )
        pb_dir = (
            pb.CAN_SCAN_DIRECTION_BACKWARD
            if direction == "backward"
            else pb.CAN_SCAN_DIRECTION_FORWARD
        )
        wire_limit = 1 if limit == 0 else limit
        req = req_cls(
            filter=flt,
            direction=pb_dir,
            limit=wire_limit,
            scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
        )
        if after_seq is not None:
            req.after_seq = after_seq
        if before_seq is not None:
            req.before_seq = before_seq
        reply = await self._unary(method, req, timeout_s, unimplemented=None)
        return None if reply is None else _can_frames_from_proto(reply, requested_limit=limit)

    async def can_buckets(
        self,
        *,
        networks: list[str] | None = None,
        can_ids: list[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgns: list[int] | None = None,
        sas: list[int] | None = None,
        das: list[int] | None = None,
        da_kind: str | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        bucket_count: int = 120,
        scan_limit_chunks: int | None = None,
        after_seq: int | None = None,
        exact: bool = False,
        timeout_s: float = 5.0,
    ) -> dict[str, Any] | None:
        """Compute live CAN time-bucket density counts, or None if unsupported by the server/stubs."""
        method = getattr(self._stub, "GetCanBuckets", None)
        req_cls = getattr(self._pb, "GetCanBucketsRequest", None)
        if method is None or req_cls is None:
            return None
        pb = self._pb
        flt = _build_can_filter_proto(
            pb,
            networks=networks,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgns=pgns,
            sas=sas,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
        )
        req = req_cls(
            filter=flt,
            bucket_count=bucket_count,
            scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
            exact=exact,
        )
        if from_ns is not None:
            req.from_ns = from_ns
        if to_ns is not None:
            req.to_ns = to_ns
        if after_seq is not None:
            req.after_seq = after_seq
        reply = await self._unary(method, req, timeout_s, unimplemented=None)
        return None if reply is None else _can_buckets_from_proto(reply, req_from_ns=from_ns, req_to_ns=to_ns)

    async def can_latest(
        self,
        *,
        max_keys: int = 4096,
        timeout_s: float = 5.0,
    ) -> dict[str, Any] | None:
        """Compute live CAN latest-per-ID summary across the retained ring, or None if unsupported."""
        method = getattr(self._stub, "GetCanLatest", None)
        req_cls = getattr(self._pb, "GetCanLatestRequest", None)
        if method is None or req_cls is None:
            return None
        req = req_cls(max_keys=max_keys)
        reply = await self._unary(method, req, timeout_s, unimplemented=None)
        return None if reply is None else _can_latest_from_proto(reply)

    async def query_can_j1939_messages(
        self,
        *,
        networks: list[str] | None = None,
        pgns: list[int] | None = None,
        pgn_prefix: str | None = None,
        sas: list[int] | None = None,
        das: list[int] | None = None,
        da_kind: str | None = None,
        transports: list[str] | None = None,
        statuses: list[str] | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: str = "forward",
        after_at_ns: int | None = None,
        after_seq: int | None = None,
        before_at_ns: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
        timeout_s: float = 5.0,
    ) -> dict[str, Any] | None:
        """Query reconstructed 1-message=1-row J1939 messages from the live CAN ring, or None if unsupported."""
        method = getattr(self._stub, "QueryCanJ1939Messages", None)
        req_cls = getattr(self._pb, "QueryCanJ1939MessagesRequest", None)
        flt_cls = getattr(self._pb, "CanJ1939MessageFilter", None)
        if method is None or req_cls is None or flt_cls is None:
            return None
        pb = self._pb
        flt = flt_cls()
        if networks:
            flt.networks.extend(networks)
        if pgns:
            flt.pgns.extend(pgns)
        if pgn_prefix:
            flt.pgn_prefix = pgn_prefix
        if sas:
            flt.sas.extend(sas)
        if das:
            flt.das.extend(das)
        if da_kind is not None:
            flt.da_kind = da_kind
        if transports:
            tr_map = {
                "single": pb.CAN_J1939_TRANSPORT_SINGLE,
                "bam": pb.CAN_J1939_TRANSPORT_BAM,
                "rts_cts": pb.CAN_J1939_TRANSPORT_RTS_CTS,
            }
            flt.transports.extend(tr_map[t] for t in transports if t in tr_map)
        if statuses:
            st_map = {
                "complete": pb.CAN_J1939_MESSAGE_STATUS_COMPLETE,
                "in_progress": pb.CAN_J1939_MESSAGE_STATUS_IN_PROGRESS,
                "incomplete": pb.CAN_J1939_MESSAGE_STATUS_INCOMPLETE,
                "aborted_by_sender": pb.CAN_J1939_MESSAGE_STATUS_ABORTED_BY_SENDER,
                "aborted_by_receiver": pb.CAN_J1939_MESSAGE_STATUS_ABORTED_BY_RECEIVER,
                "timed_out": pb.CAN_J1939_MESSAGE_STATUS_TIMED_OUT,
                "replaced": pb.CAN_J1939_MESSAGE_STATUS_REPLACED,
                "lost": pb.CAN_J1939_MESSAGE_STATUS_LOST,
                "refused": pb.CAN_J1939_MESSAGE_STATUS_REFUSED,
                "evicted": pb.CAN_J1939_MESSAGE_STATUS_EVICTED,
                "orphan": pb.CAN_J1939_MESSAGE_STATUS_ORPHAN,
            }
            flt.statuses.extend(st_map[s] for s in statuses if s in st_map)
        if from_ns is not None:
            flt.from_ns = from_ns
        if to_ns is not None:
            flt.to_ns = to_ns
        pb_dir = (
            pb.CAN_SCAN_DIRECTION_BACKWARD
            if direction == "backward"
            else pb.CAN_SCAN_DIRECTION_FORWARD
        )
        wire_limit = 1 if limit == 0 else limit
        req = req_cls(
            filter=flt,
            direction=pb_dir,
            limit=wire_limit,
            scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
        )
        if after_at_ns is not None:
            req.after_at_ns = after_at_ns
        if after_seq is not None:
            req.after_seq = after_seq
        if before_at_ns is not None:
            req.before_at_ns = before_at_ns
        if before_seq is not None:
            req.before_seq = before_seq
        reply = await self._unary(method, req, timeout_s, unimplemented=None)
        return None if reply is None else _can_j1939_messages_from_proto(reply, requested_limit=limit)

    async def get_can_j1939_message_detail(
        self,
        *,
        first_seq: int,
        timeout_s: float = 5.0,
    ) -> dict[str, Any] | None:
        """Return reconstructed J1939 message + constituent frames from the live CAN ring, or None if unsupported."""
        method = getattr(self._stub, "GetCanJ1939MessageDetail", None)
        req_cls = getattr(self._pb, "GetCanJ1939MessageDetailRequest", None)
        if method is None or req_cls is None:
            return None
        reply = await self._unary(method, req_cls(first_seq=first_seq), timeout_s, unimplemented=None)
        return None if reply is None else _can_j1939_message_detail_from_proto(reply)

    _NO_DEFAULT = object()
    _UNIMPLEMENTED = object()

    async def _unary(self, method, request, timeout_s: float, missing: object = _NO_DEFAULT,
                     exhausted: str = "refused", unimplemented: object = _NO_DEFAULT,
                     on_dispatched: Callable[[], None] | None = None):
        """One call, without blocking the loop. missing: what NOT_FOUND gives (else it is refused). exhausted: the
        kind of the SourceError for RESOURCE_EXHAUSTED (GetSnapshot: the answer would be too large)."""
        grpc = self._grpc
        if self._closed:
            raise _unsent_error("unavailable", "the connection to the control server is closed")
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise _unsent_error("timeout", "DEADLINE_EXCEEDED: deadline expired before RPC dispatch")
        loop = asyncio.get_running_loop()
        result: asyncio.Future = loop.create_future()
        try:
            call = method.future(request, timeout=timeout_s, metadata=self._metadata)
        except Exception as e:  # the channel was closed meanwhile
            raise _unsent_error("unavailable", f"the control server cannot be called ({type(e).__name__})") from None
        if on_dispatched is not None:
            on_dispatched()

        def settle() -> None:
            if result.done():
                return
            try:
                result.set_result(call.result())
            except grpc.RpcError as e:
                result.set_exception(e)
            except Exception as e:  # cancelled
                result.set_exception(SourceError("unavailable", f"the call was ended ({type(e).__name__})"))

        def done(_call) -> None:
            try:
                loop.call_soon_threadsafe(settle)
            except RuntimeError:  # the loop is closed
                pass

        call.add_done_callback(done)
        try:
            return await result
        except asyncio.CancelledError:
            call.cancel()
            raise
        except grpc.RpcError as e:
            code = e.code()
            if code == grpc.StatusCode.NOT_FOUND and missing is not self._NO_DEFAULT:
                return missing
            if code == grpc.StatusCode.UNIMPLEMENTED and unimplemented is not self._NO_DEFAULT:
                return unimplemented
            if code == grpc.StatusCode.RESOURCE_EXHAUSTED:
                raise SourceError(exhausted, self._clean(f"{code.name}: {e.details() or 'no details'}")) from None
            raise self._error(code, e.details()) from None

    def _error(self, code, details: str | None) -> SourceError:
        grpc = self._grpc
        text = self._clean(f"{code.name}: {details or 'no details'}")
        if code == grpc.StatusCode.DEADLINE_EXCEEDED:
            return SourceError("timeout", text)
        if code in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.CANCELLED, grpc.StatusCode.UNKNOWN,
                    grpc.StatusCode.INTERNAL):
            return SourceError("unavailable", text)
        return SourceError("refused", text)

    def _clean(self, text: str) -> str:
        return redact_token(text, self._token)

    def _take(self) -> None:
        """On the loop: passes on what the reader has read since the last time."""
        with self._lock:
            self._scheduled = False
            peers, self._peers = self._peers, {}
            peer_transitions, self._peer_transitions = self._peer_transitions, {}
            removed, self._removed = self._removed, set()
            values, self._values = self._values, {}
            operations, self._operations = self._operations, {}
            availability, self._availability = self._availability, {}
            initial_catalogs = getattr(self, "_initial_catalogs", [])
            self._initial_catalogs = []
            time_, self._time = self._time, None
            synced, self._synced = self._synced, False
            dropped, self._dropped = self._dropped, False
            lost, self._lost = self._lost, None
        sink = self._sink
        if self._closed or sink is None:
            with self._cond:
                self._taken_flag = True
                self._cond.notify_all()
            return
        batch_ctx = getattr(sink, "batch", None)
        cm = batch_ctx() if callable(batch_ctx) else contextlib.nullcontext()
        try:
            with cm:
                if removed:
                    removed_sorted = sorted(removed)
                    removed_only = [name for name in removed_sorted if name not in peer_transitions]
                    if removed_only:
                        sink.on_peers([], removed_only)
                    for name in removed_sorted:
                        bucket = peer_transitions.pop(name, None)
                        if bucket is not None:
                            for item in bucket:
                                if item is None:
                                    sink.on_peers([], [name])
                                else:
                                    sink.on_peers([self._transition_peer(item)], [])
                            sink.on_peers([], [name])
                for name, bucket in peer_transitions.items():
                    for item in bucket:
                        if item is None:
                            sink.on_peers([], [name])
                        else:
                            sink.on_peers([self._transition_peer(item)], [])
                if peers:
                    sink.on_peers([self._peer(p) for p in peers.values()], [])
                for a in availability.values():  # after the peers: the incarnation it is of may be one of them
                    sink.on_availability(a.peer, a.incarnation, [self._state(s) for s in a.states])
                if initial_catalogs:
                    on_initial = getattr(sink, "on_initial_catalog", None)
                    if callable(on_initial):
                        for catalog in initial_catalogs:
                            on_initial(catalog)
                if operations:
                    sink.on_operations([self._operation(o) for _, o in sorted(operations.items())])
                if values:
                    # Watch requests `values=False`; per `control.proto`, unsolicited `Update.values`
                    # carries `connection_id == 0`, producing `origin=0` so `Variables._take_sample`
                    # drops it for any live peer with `peer.connection_id > 0` (`GetSnapshot` is the
                    # sole provenanced sample source).
                    sink.on_samples({
                        name: _Snapshot(
                            v.incarnation,
                            v.snapshot,
                            int(v.connection_id) if v.connected and v.connection_id > 0 else 0,
                        )
                        for name, v in values.items()
                    })
                if time_ is not None:
                    sink.on_time(_time(time_))
                if synced:
                    sink.on_synced()
                if dropped:
                    sink.on_dropped()
                if lost is not None:
                    sink.on_lost(self._clean(lost[0]), lost[1])
        except Exception:
            log.exception("taking what the control server sent")
        finally:
            if lost is not None:
                with self._cond:
                    self._taken_flag = True
                    self._cond.notify_all()

    def _transition_peer(self, t: _PeerTransition) -> PeerInfo:
        return PeerInfo(
            t.name,
            t.incarnation,
            t.connected,
            [],
            simulation_state=t.simulation_state,
            connection_id=t.connection_id,
            has_agent=t.has_agent,
            schema_included=False,
        )

    def _peer(self, p) -> PeerInfo:
        pb = self._pb
        types = {pb.VALUE_TYPE_BOOL: "bool", pb.VALUE_TYPE_INTEGER: "integer", pb.VALUE_TYPE_REAL: "real",
                 pb.VALUE_TYPE_ENUM: "enum"}
        roles = {pb.CAUSALITY_INPUT: "input", pb.CAUSALITY_OUTPUT: "output", pb.CAUSALITY_PARAMETER: "parameter"}
        variables = [{"name": v.name, "type": types.get(v.type, ""), "role": roles.get(v.causality, "output"),
                      "unit": v.unit, "min": v.min if v.HasField("min") else None,
                      "max": v.max if v.HasField("max") else None, "step": v.step if v.HasField("step") else None,
                      "description": v.description, "enum": [(i.name, i.value) for i in v.items],
                      "builtin": bool(v.builtin), "availability": self._declared(v)}
                     for v in p.schema]
        self._peer_var_names[(p.participant, p.incarnation)] = [v.name for v in p.schema]
        has_agent = bool(p.has_agent)
        virtual_time: bool | None = bool(p.virtual_time) if has_agent else None
        raw_step = int(p.step_ns)
        step_ns: int | None = raw_step if has_agent and raw_step > 0 else None
        raw_period = int(p.sample_period_ns)
        sample_period_ns: int | None = raw_period if has_agent and raw_period >= 0 else None
        return PeerInfo(
            p.participant,
            p.incarnation,
            bool(p.connected),
            variables,
            simulation_state=p.simulation_state or "",
            virtual_time=virtual_time,
            step_ns=step_ns,
            sample_period_ns=sample_period_ns,
            connection_id=int(p.connection_id),
            has_agent=has_agent,
        )

    def _declared(self, v) -> str | None:
        """The state a VariableInfo starts with; None: it does not report (UNSPECIFIED)."""
        return self._state(v.availability) if v.availability else None

    def _state(self, value: int) -> str:
        """An Availability of the Control API as the screens name it. One this side does not know is shown as in
        use, as a variable that does not report."""
        name = enum_name(self._pb.Availability, value, "AVAILABILITY_", default="active")
        return name if name in AVAILABILITY else "active"

    def _state_strict(self, value: int) -> str | None:
        """Strict Availability decoder for authoritative snapshots: returns None for unknown/unspecified enums."""
        name = enum_name(self._pb.Availability, value, "AVAILABILITY_", default="")
        return name if name in AVAILABILITY else None

    def _operation(self, o) -> OperationInfo:
        pb = self._pb
        targets = [
            TargetInfo(*proto_target_fields(t, pb, unspecified_as_unknown=True))
            for t in o.targets
        ]
        return OperationInfo(o.seq, o.done, targets)

    # ------------------------------------------------------------ the reader thread

    def _wake(self) -> None:
        """Under _cond: asks the loop to take what was read, once however much is read before it does."""
        is_closed = getattr(self._loop, "is_closed", None)
        if callable(is_closed) and is_closed():
            self._stop_flag = True
            self._taken_flag = True
            self._cond.notify_all()
            return
        if self._scheduled:
            return
        self._scheduled = True
        try:
            self._loop.call_soon_threadsafe(self._take)
        except RuntimeError:  # the loop is closed
            self._stop_flag = True
            self._taken_flag = True
            self._cond.notify_all()

    def _notify_thread_done(self) -> None:
        self._reader_exited.set()
        done_future = self._done_future
        if done_future is not None:
            with contextlib.suppress(concurrent.futures.InvalidStateError):
                done_future.set_result(None)
        loop, done = self._loop, self._thread_done
        if loop is not None and done is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(done.set)
            except RuntimeError:  # the loop is closed
                pass

    def _read(self) -> None:
        try:
            self._read_loop()
        finally:
            self._notify_thread_done()

    def _read_loop(self) -> None:
        grpc, pb = self._grpc, self._pb
        delay = RECONNECT_MIN_S
        fatal_codes = (grpc.StatusCode.UNAUTHENTICATED, grpc.StatusCode.PERMISSION_DENIED,
                       grpc.StatusCode.UNIMPLEMENTED, grpc.StatusCode.INVALID_ARGUMENT)
        while True:
            with self._cond:
                if self._stop_flag:
                    return
                # `_take()` already drained the ended stream before `_taken_flag`; clear per-stream
                # `_peer_states` here so Stream-1 entries are not retained if `Watch()` fails before `_follow()`.
                self._peer_states.clear()
            reason, fatal, synced = "the control server ended the connection", False, False
            silent = threading.Event()
            try:
                # Not the operations of the scenario's own writes: they can be one per step, and nothing here
                # uses them.
                request = pb.WatchRequest(
                    values=False,
                    events=False,
                    operations=True,
                    time=True,
                    availability=True,
                    operation_clients_excluded=[SCENARIO_CLIENT],
                    start_catalog=True,
                )
                call = self._stub.Watch(request, metadata=self._metadata)
                with self._cond:
                    self._call = call
                    stopped = self._stop_flag
                if stopped:
                    call.cancel()
                # A server that takes the call and then says nothing (it hangs) is not waited for for ever.
                watchdog = threading.Timer(SYNC_TIMEOUT_S, lambda: (silent.set(), call.cancel()))
                watchdog.daemon = True
                watchdog.start()
                try:
                    synced = self._follow(call, watchdog)
                finally:
                    watchdog.cancel()
            except grpc.RpcError as e:
                code = e.code()
                reason_meta = trailing_reason(e)
                fatal = code in fatal_codes or (
                    code == grpc.StatusCode.FAILED_PRECONDITION and reason_meta == REASON_RUN_CHANGED
                )
                reason = f"the control server at {self._address} "
                if silent.is_set():
                    reason += f"did not send its state in {SYNC_TIMEOUT_S:g} s"
                elif code == grpc.StatusCode.FAILED_PRECONDITION and reason_meta == REASON_RUN_CHANGED:
                    reason += "switched away from this run (run-changed)"
                elif code in (grpc.StatusCode.UNAUTHENTICATED, grpc.StatusCode.PERMISSION_DENIED):
                    reason += f"refused this GUI server ({code.name}: {e.details()})"
                elif code == grpc.StatusCode.UNAVAILABLE:
                    reason += "cannot be reached"
                else:
                    reason += f"ended the connection ({code.name}: {e.details()})"
            except Exception as e:  # the channel was closed under the call, or a message/contract mismatch
                fatal = True
                reason = f"reading from the control server failed ({type(e).__name__}: {e})"
            if synced:
                delay = RECONNECT_MIN_S
            with self._cond:
                self._call = None
                if self._stop_flag:
                    return
                self._taken_flag = False
                self._lost = (reason, fatal)
                self._wake()
                if fatal or getattr(self, "_watch_ended", False):
                    return
                # Not before the loop has taken the end of this connection: what the next one sends comes after it.
                self._cond.wait_for(lambda: self._taken_flag or self._stop_flag)
                if self._stop_flag:
                    return
                if self._cond.wait_for(lambda: self._stop_flag, timeout=delay):
                    return
            delay = min(delay * 2, RECONNECT_MAX_S)

    def _push_peer_transition(self, name: str, item: _PeerTransition | None) -> None:
        """Under `_cond`: append one bounded intermediate lifecycle transition for `name`.

        `self._peer_transitions` is keyed strictly by peer names updated in `_peers | _removed`
        during the current drain: for generic Watch input there is no independent total peer-name
        cap or downstream admission shadow set in `GrpcSource`, keeping memory bounded at
        `O(PEER_TRANSITIONS_PER_PEER * updated_peer_names_in_drain)` schema-less `_PeerTransition`
        records (zero `pb.PeerInfo`/`schema` retained in `_peer_transitions`), while standard
        Runner (`HubTransport`) bounds real agent names at lifetime 256.

        Consecutive same-incarnation peer transitions, consecutive removals, and empty-incarnation
        placeholder rows (`incarnation == ""` and `connection_id == 0`) collapse in place, so
        same-incarnation reconnect storms (with or without placeholders) stay O(1) without
        overflowing or evicting an earlier generation boundary. When a single peer exceeds
        `PEER_TRANSITIONS_PER_PEER` distinct boundaries in one drain, the oldest transition is
        dropped (`_dropped = True`) while the remaining alternating tail still preserves generation
        separation without synthesizing an unobserved `removed_peer`.
        """
        bucket = self._peer_transitions.get(name)
        if bucket is None:
            self._peer_transitions[name] = [item]
            return
        last = bucket[-1]
        if item is None:
            if last is None:
                return
            if not last.incarnation and last.connection_id == 0:
                bucket[-1] = None
                return
        elif not item.incarnation and item.connection_id == 0:
            if last is None:
                return
            if last.connected:
                bucket[-1] = _PeerTransition(
                    name=last.name,
                    incarnation=last.incarnation,
                    connected=False,
                    simulation_state=last.simulation_state,
                    connection_id=last.connection_id,
                    has_agent=last.has_agent,
                )
            return
        elif last is not None and not last.incarnation and last.connection_id == 0:
            bucket[-1] = _PeerTransition(
                name=item.name,
                incarnation=item.incarnation,
                connected=last.connected and item.connected,
                simulation_state=item.simulation_state,
                connection_id=item.connection_id,
                has_agent=item.has_agent,
            )
            return
        elif last is not None and last.incarnation == item.incarnation:
            if item.connection_id > last.connection_id:
                bucket[-1] = item
            elif item.connection_id == last.connection_id:
                bucket[-1] = _PeerTransition(
                    name=item.name,
                    incarnation=item.incarnation,
                    connected=last.connected and item.connected,
                    simulation_state=item.simulation_state if not item.connected else last.simulation_state,
                    connection_id=item.connection_id,
                    has_agent=last.has_agent or item.has_agent,
                )
            return
        if len(bucket) >= PEER_TRANSITIONS_PER_PEER:
            bucket.pop(0)
            self._dropped = True
        bucket.append(item)

    def _follow(self, call, watchdog: threading.Timer) -> bool:
        """Reads the stream to its end; whether it got as far as the first full state."""
        synced = False
        dropped_seen = 0
        with self._cond:
            self._peer_states.clear()
        for update in call:
            kind = update.WhichOneof("kind")
            with self._cond:
                if self._stop_flag:
                    break
                if update.dropped > dropped_seen:
                    dropped_seen = update.dropped
                    self._dropped = True
                if kind == "values":  # WatchRequest sets values=False; unsolicited Update.values carry connection_id=0 and are rejected by Variables for live peers (connection_id > 0)
                    self._values[update.values.peer] = update.values
                elif kind == "peer":
                    name = update.peer.participant
                    prev = self._peer_states.get(name)
                    sim_state = update.peer.simulation_state or ""
                    conn_id = int(update.peer.connection_id)
                    curr = (update.peer.incarnation, bool(update.peer.connected), sim_state, conn_id)
                    prev_peer = self._peers.get(name)
                    if name in self._removed:
                        self._removed.discard(name)
                        self._push_peer_transition(name, None)
                    elif prev_peer is not None and (
                        prev_peer.incarnation != update.peer.incarnation
                        or (int(prev_peer.connection_id) > 0 and int(prev_peer.connection_id) != conn_id)
                        or (
                            not prev_peer.connected
                            and (update.peer.connected or int(prev_peer.connection_id) != conn_id)
                        )
                    ):
                        self._push_peer_transition(name, _peer_transition(prev_peer))
                    self._peer_states[name] = curr
                    self._peers[name] = update.peer
                    if not update.peer.connected:
                        self._values.pop(name, None)
                    elif prev is not None:
                        prev_inc, prev_conn, prev_sim, prev_conn_id = prev
                        pure_sim_state = (
                            prev_inc == curr[0]
                            and prev_conn
                            and prev_conn_id == curr[3]
                            and prev_sim != curr[2]
                        )
                        if not pure_sim_state:
                            # Incarnation change, F -> T reconnect, or same-incarnation Hub link replacement:
                            # discard any buffered pre-reconnect values from earlier in this batch.
                            self._values.pop(name, None)
                elif kind == "removed_peer":
                    old_peer = self._peers.pop(update.removed_peer, None)
                    if old_peer is not None and (int(old_peer.connection_id) > 0 or bool(old_peer.incarnation)):
                        self._push_peer_transition(update.removed_peer, _peer_transition(old_peer))
                    self._peer_states.pop(update.removed_peer, None)
                    self._values.pop(update.removed_peer, None)
                    self._availability.pop(update.removed_peer, None)
                    self._removed.add(update.removed_peer)
                elif kind == "operation":
                    self._operations[update.operation.seq] = update.operation
                    if len(self._operations) > OPERATIONS_WAITING:  # the loop does not take them: read again later
                        del self._operations[next(iter(self._operations))]
                        self._dropped = True
                elif kind == "availability":
                    self._availability[update.availability.peer] = update.availability
                elif kind == "initial":
                    catalog = StartCatalogInfo(
                        rows=tuple(
                            StartCatalogRow(r.peer, int(r.connection), r.reason)
                            for r in update.initial.rows
                        )
                    )
                    if not self._initial_catalogs:
                        self._initial_catalogs.append(catalog)
                    elif (
                        len(self._initial_catalogs) == 1
                        and sorted(catalog.rows, key=lambda r: (r.peer, r.connection, r.reason))
                        != sorted(self._initial_catalogs[0].rows, key=lambda r: (r.peer, r.connection, r.reason))
                    ):
                        self._initial_catalogs.append(catalog)
                elif kind == "time":
                    self._time = update.time
                    if update.time.ended:
                        self._watch_ended = True
                elif kind == "initial_done":
                    watchdog.cancel()
                    self._synced = synced = True
                self._wake()
        return synced


def _time(t) -> TimeInfo:
    return TimeInfo(
        t.now_ns,
        t.paused,
        t.running,
        t.ended,
        holding=bool(t.holding),
        time_epoch=int(t.time_epoch),
    )
