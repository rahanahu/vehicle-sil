"""A stand-in for the control server of vehicle_sil_launch (gRPC, docs/control-api.md), for the GUI server's tests.

The stand-in launcher starts it when it is run with --control (replay_launcher.py), and tests start it by themselves.
It serves the part of ControlService that the GUI server uses (Ping, ListPeers, GetSnapshot, Write, GetOperation,
Watch; and GetValues and GetTime), with the contract of the real one where the GUI server relies on it:

- GetSnapshot reads the time first and all the values after it (between_reads, if set, is called in between: what
  a test lets happen there), so the values are never older than the time. consistent: the time read stood still
  and had not ended, and no sample is of a step after it. One entry per name asked for, in that order (a name
  given again is left out); without names, every peer by name. A peer without a sample has an entry with its
  incarnation and no snapshot, an unknown name one without either. More than max_snapshot_peers names are
  INVALID_ARGUMENT, an answer of more than max_snapshot_bytes is RESOURCE_EXHAUSTED. With snapshot=False the
  call is UNIMPLEMENTED, as with a launcher from before it;
- Watch sends the peers, their last values and the time, then initial_done, then the changes; of values and of
  the time only the latest (a slow reader gets fewer, never older ones after newer ones);
- while the time stands still at P, the values of every step that began before P are there, and the step that
  begins at P has run too (step() is called before set_time(); the real launcher's ECUs have run it or are
  running it);
- a write is queued at once and applied in the first step that begins at or after its time (the next step
  without one). A write whose time is not after the last step that ran is late (libs/control: "a step at or
  after its time ran before the command arrived"): at the next step it gets the result late and is not made,
  or, when asked, is made in that step with late true. So standing still at P, a write for P is late, as with the real one;
- a parameter is refused once a step has run; an operation's number grows by one from 1;
- a call needs the role its credential has: reading the role viewer, writing operator (as the real server);
- the variables named in `availability` report whether they are in use: PeerInfo declares the state they start
  with, and a Watch that asks for it gets each such peer's PeerAvailability with the first updates and when it
  changes (the first step sets the second state of each). Every peer's incarnation is "1".

Each peer has the variables of variables() below: ecu.connected (a bool input, true at first, which
changes nothing else here), <name>.demand (a real input, 0 to 100),
<name>.speed (an integer output: ten times the demand, plus the step's time in ms) and <name>.mode (an enum
parameter); with REPLAY_VARIABLES=more also <name>.enabled (a bool input), <name>.warning (a bool output:
the demand is above 50) and <name>.offset (a real input, added to the speed). Needs grpcio and the stubs of the Control API: those in VEHICLE_SIL_CONTROL_STUBS (conftest.py makes
them), else it makes them itself with grpcio-tools.
"""

from __future__ import annotations

import os
import sys
import threading
import time
from concurrent import futures

NS_PER_MS = 1_000_000
BUILTIN_PREFIXES = ("ecu.", "peer.", "j1939.", "can.", "lin.", "eth.")


def availability(name: str) -> dict[str, tuple[str, str]]:
    """What REPLAY_AVAILABILITY=1 makes a peer of the stand-in launcher report: of <name>.speed and <name>.demand
    the state they start with and the one its first step sets (the demand is written and the speed follows it as
    before: the availability is information only)."""
    base = name.lower()
    return {f"{base}.speed": ("unknown", "active"), f"{base}.demand": ("unknown", "inactive")}


def variables(name: str) -> list[dict]:
    """The variables of a peer, in the form of a check's participants[].variables: first ecu.connected (on every ECU,
    builtin), then its own. replay_launcher.py puts these in place of the recorded ones."""
    base = name.lower()
    return [
        {"name": "ecu.connected", "type": "bool", "causality": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on",
         "items": [], "builtin": True},
        {"name": f"{base}.demand", "type": "real", "causality": "input", "unit": "%", "min": 0, "max": 100,
         "step": None, "description": "requested level", "items": [], "builtin": False},
        {"name": f"{base}.speed", "type": "integer", "causality": "output", "unit": "rpm", "min": None,
         "max": None, "step": None, "description": "", "items": [], "builtin": False},
        {"name": f"{base}.mode", "type": "enum", "causality": "parameter", "unit": "", "min": None, "max": None,
         "step": None, "description": "operating mode",
         "items": [{"name": "off", "value": 0}, {"name": "on", "value": 1}], "builtin": False},
    ] + (more_variables(base) if os.environ.get("REPLAY_VARIABLES") == "more" else [])


def more_variables(base: str) -> list[dict]:
    """The variables that REPLAY_VARIABLES=more adds: one of each kind the screen's widgets show."""
    return [
        {"name": f"{base}.enabled", "type": "bool", "causality": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "switched on", "items": [], "builtin": False},
        {"name": f"{base}.warning", "type": "bool", "causality": "output", "unit": "", "min": None, "max": None,
         "step": None, "description": "the demand is above 50", "items": [], "builtin": False},
        {"name": f"{base}.offset", "type": "real", "causality": "input", "unit": "rpm", "min": None, "max": None,
         "step": None, "description": "added to the speed", "items": [], "builtin": False},
    ]


def load():
    import shutil

    import grpc

    given = os.environ.get("VEHICLE_SIL_CONTROL_STUBS")
    stubs = given or _make_stubs()
    if stubs not in sys.path:
        sys.path.insert(0, stubs)
    try:
        from vehicle_sil.control.v1 import control_pb2 as pb
        from vehicle_sil.control.v1 import control_pb2_grpc as rpc
    finally:
        if not given:  # made here: removed as soon as it is imported, so that a process that is killed leaves none
            sys.path.remove(stubs)
            shutil.rmtree(stubs, ignore_errors=True)
    return grpc, pb, rpc


def _make_stubs() -> str:
    """The stubs, made now from the repository's proto file (needs grpcio-tools) into a temporary directory that
    load() removes after the import: for a stand-in launcher that is started without VEHICLE_SIL_CONTROL_STUBS
    (the e2e of gui/web)."""
    import importlib.util
    import shutil
    import tempfile
    from pathlib import Path

    root = Path(__file__).resolve().parents[3]
    path = root / "python" / "vehicle_sil_control" / "generate.py"
    spec = importlib.util.spec_from_file_location("_vehicle_sil_control_generate", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    out = Path(tempfile.mkdtemp(prefix="fake-control-stubs-"))
    try:
        module.generate(root / "proto", out)
    except Exception:
        shutil.rmtree(out, ignore_errors=True)
        raise
    return str(out)


class FakeControl:
    def __init__(self, peers: dict[str, list[dict]], token: str | None = None, role: str = "operator",
                 snapshot: bool = True, availability: dict[str, dict[str, tuple[str, str]]] | None = None,
                 start_catalog: list[tuple[str, int, str]] | None = None,
                 defer_start_catalog: bool = False,
                 features: tuple[str, ...] | list[str] = ("bound-write-v1",),
                 has_write_bound: bool = True,
                 allow_legacy_targetless_write: bool = False):
        """peers: the variables of each (the dicts of a check's `variables`). token: every call must carry it;
        role: what the token may do (viewer: read; operator, admin: write too). snapshot: has GetSnapshot.
        availability: of each peer, its variables that report their availability, each with the state it starts
        with and the state the first step sets (unknown, active, inactive)."""
        self.grpc, self.pb, self.rpc = load()
        self.token = token
        self.role = role
        self.has_snapshot = snapshot
        self.features = list(features)
        self.has_write_bound = has_write_bound
        self.allow_legacy_targetless_write = allow_legacy_targetless_write
        self.between_reads = None  # called by GetSnapshot after it read the time, before it reads the values
        self.snapshot_settled: bool | None = None  # optional override for GetSnapshotReply.settled
        self.peer_settled: dict[str, bool] | None = None  # optional per-peer override for PeerValues.settled
        self.peer_virtual_time: dict[str, bool] = {}  # optional per-peer virtual_time override (default True)
        self.peer_step_ns: dict[str, int] = {}  # optional per-peer step_ns override (default 0)
        self.peer_sample_period_ns: dict[str, int] = {}  # optional per-peer sample_period_ns override (default 0)
        self.peer_connection_ids: dict[str, int] = {name: i + 1 for i, name in enumerate(peers)}
        self.peer_incarnations: dict[str, str] = {name: "1" for name in peers}
        self.peer_connected: dict[str, bool] = {name: True for name in peers}
        self._next_connection_id = len(peers) + 1
        self._peer_versions: dict[str, int] = {name: 0 for name in peers}
        self._start_catalog_rows: list[tuple[str, int, str]] | None = (
            None
            if defer_start_catalog
            else (
                list(start_catalog)
                if start_catalog is not None
                else [(name, self.peer_connection_ids[name], "") for name in peers]
            )
        )
        self._start_catalog_version: int = 0 if self._start_catalog_rows is None else 1
        self.snapshot_requests: list = []  # GetSnapshotRequests taken
        self.snapshot_error = None  # optional callable(request, context) called at start of GetSnapshot
        self.max_snapshot_peers = 1024
        self.max_snapshot_bytes = 4 * 1024 * 1024
        self.last_step_ms: int | None = None  # the time the last step that ran began at
        self.requests: list = []  # the WatchRequests taken
        self.write_requests: list = []  # the WriteRequests taken
        self.changed = threading.Condition()
        self.version = 0
        self.peers = peers
        self.values = {name: [self._initial(v) for v in variables] for name, variables in peers.items()}
        self.reports = availability or {}
        # peer -> (the state of each variable in schema order, version); only the peers with a variable that reports
        self.states: dict[str, tuple[list[str], int]] = {
            name: ([self.reports[name][v["name"]][0] if v["name"] in self.reports[name] else "active"
                    for v in variables], 0) for name, variables in peers.items() if self.reports.get(name)}
        self.samples: dict[str, tuple[int, int, list, int]] = {}  # peer -> (time_ns, sequence, values, version)
        self.operations: dict[int, dict] = {}
        self.queued: list[dict] = []
        self.time = {
            "now_ns": 0, "paused": False, "running": False, "ended": False,
            "holding": False, "time_epoch": 0, "version": 0,
        }
        self.steps = 0
        self.seq = 0
        self.stopped = False
        self.refuse_writes: str | None = None  # every write is refused with this (a scenario runs)
        self.write_error: tuple[object, str] | None = None  # (StatusCode, details) raised before seq on Write
        self.hold_sent: set[str] = set()  # peers whose writes stay SENT until release_sent()
        self.wait_queued_error: tuple[object, str] | None = None  # (StatusCode, details) raised on WaitOperation
        self.on_wait_queued_blocked = None  # optional callable(seq) called when WAIT_FOR_QUEUED waits on SENT
        self.delivered_targets: list[tuple[int, str, str, int]] = []  # (seq, peer, incarnation, connection_id)
        self.calls: list[str] = []
        self.server = None
        self.address = ""

    @staticmethod
    def _initial(variable: dict):
        if variable["name"] == "ecu.connected":
            return True  # an ECU starts on its buses
        return {"bool": False, "integer": 0, "real": 0.0, "enum": 0}[variable["type"]]

    # ------------------------------------------------------------ the launcher's side

    def start(self, address: str = "127.0.0.1:0") -> str:
        grpc, rpc = self.grpc, self.rpc
        outer = self

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request, context):
                outer._enter("Ping", context)
                return outer.pb.PingReply(text=request.text, server_version="fake", features=list(outer.features))

            def ListPeers(self, request, context):
                outer._enter("ListPeers", context)
                return outer.pb.ListPeersReply(peers=[outer._peer(name) for name in outer.peers])

            def GetValues(self, request, context):
                outer._enter("GetValues", context)
                with outer.changed:
                    sample = outer.samples.get(request.peer)
                    if request.peer not in outer.peers:
                        context.abort(grpc.StatusCode.NOT_FOUND, f"no peer {request.peer}")
                    if sample is None:
                        return outer.pb.GetValuesReply(has_values=False)
                    return outer.pb.GetValuesReply(
                        has_values=True,
                        incarnation=outer.peer_incarnations.get(request.peer, "1"),
                        snapshot=outer._snapshot(request.peer, sample),
                        connection_id=outer.peer_connection_ids.get(request.peer, 0),
                    )

            def GetTime(self, request, context):
                outer._enter("GetTime", context)
                with outer.changed:
                    return outer._time()

            def GetSnapshot(self, request, context):
                outer._enter("GetSnapshot", context)
                if not outer.has_snapshot:
                    context.abort(grpc.StatusCode.UNIMPLEMENTED, "Method not implemented!")
                outer.snapshot_requests.append(request)
                if outer.snapshot_error is not None:
                    outer.snapshot_error(request, context)
                if len(request.peers) > outer.max_snapshot_peers:
                    context.abort(grpc.StatusCode.INVALID_ARGUMENT,
                                  f"at most {outer.max_snapshot_peers} peers in one request")
                with outer.changed:  # the time first ...
                    time, now_ns = outer._time(), outer.time["now_ns"]
                if outer.between_reads is not None:
                    outer.between_reads()
                with outer.changed:  # ... then all the values at one moment
                    raw_entries: list[tuple[str, tuple | None]] = []
                    newer = False
                    for name in dict.fromkeys(request.peers) if request.peers else sorted(outer.peers):
                        sample = outer.samples.get(name) if name in outer.peers else None
                        if sample is not None:
                            newer = newer or sample[0] > now_ns
                        raw_entries.append((name, sample))
                    consistent = time.paused and not time.ended and not newer
                    default_settled = consistent if outer.snapshot_settled is None else outer.snapshot_settled
                    values = []
                    for name, sample in raw_entries:
                        if name not in outer.peers:
                            p_settled = (
                                outer.peer_settled[name]
                                if outer.peer_settled is not None and name in outer.peer_settled
                                else default_settled
                            )
                            values.append(outer.pb.PeerValues(peer=name, settled=p_settled))
                        else:
                            connected = not outer.time["ended"]
                            vt = outer.peer_virtual_time.get(name, True)
                            p_settled = (
                                outer.peer_settled[name]
                                if outer.peer_settled is not None and name in outer.peer_settled
                                else default_settled
                            )
                            av = (
                                [outer._availability(s) for s in outer.states[name][0]]
                                if name in outer.states
                                else []
                            )
                            kwargs: dict = {
                                "peer": name,
                                "incarnation": outer.peer_incarnations.get(name, "1"),
                                "connected": connected,
                                "virtual_time": vt,
                                "settled": p_settled,
                                "availability": av,
                                "connection_id": outer.peer_connection_ids.get(name, 0),
                            }
                            if sample is not None:
                                kwargs["snapshot"] = outer._snapshot(name, sample)
                            values.append(outer.pb.PeerValues(**kwargs))
                settled = (
                    (consistent and all(v.settled for v in values))
                    if outer.snapshot_settled is None
                    else outer.snapshot_settled
                )
                reply = outer.pb.GetSnapshotReply(time=time, values=values,
                                                  consistent=consistent, settled=settled)
                if reply.ByteSize() > outer.max_snapshot_bytes:
                    context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED,
                                  f"the snapshot is larger than {outer.max_snapshot_bytes} bytes: ask for fewer peers")
                return reply

            def Write(self, request, context):
                outer._enter("Write", context, writes=True)
                seq, accepted_at_ns, op_proto = outer._write(
                    request,
                    context,
                    enforce_targets=not outer.allow_legacy_targetless_write,
                )
                return outer.pb.WriteReply(seq=seq, accepted_at_ns=accepted_at_ns, operation=op_proto)

            def WriteBound(self, request, context):
                outer._enter("WriteBound", context, writes=True)
                if not outer.has_write_bound:
                    context.abort(grpc.StatusCode.UNIMPLEMENTED, "Method not implemented!")
                seq, accepted_at_ns, op_proto = outer._write(request, context, enforce_targets=True)
                return outer.pb.WriteReply(seq=seq, accepted_at_ns=accepted_at_ns, operation=op_proto)

            def GetOperation(self, request, context):
                outer._enter("GetOperation", context)
                with outer.changed:
                    op = outer.operations.get(request.seq)
                    if op is None:
                        context.abort(grpc.StatusCode.NOT_FOUND, f"no operation {request.seq}")
                    return outer._operation(op)

            def WaitOperation(self, request, context):
                outer._enter("WaitOperation", context)
                return outer._wait_operation(request, context)

            def Watch(self, request, context):
                outer._enter("Watch", context)
                yield from outer._watch(request, context)

        self.server = grpc.server(futures.ThreadPoolExecutor(max_workers=16))
        rpc.add_ControlServiceServicer_to_server(Service(), self.server)
        port = self.server.add_insecure_port(address)
        self.server.start()
        self.address = f"127.0.0.1:{port}"
        return self.address

    def step(self, start_ms: int) -> None:
        """A step that began at start_ms has run: the writes due are applied, and every peer is read."""
        with self.changed:
            self.steps += 1
            self.version += 1
            self.last_step_ms = start_ms
            if self.steps == 1:  # every peer's in one go: a watch gets them together
                for name, reports in self.reports.items():
                    self._set_states(name, {variable: states[1] for variable, states in reports.items()})
            due = [q for q in self.queued if q["at_ms"] is None or q["at_ms"] <= start_ms]
            self.queued = [q for q in self.queued if q not in due]
            for q in sorted(due, key=lambda q: q["seq"]):
                op = self.operations[q["seq"]]
                late = q["late"]
                for target in op["targets"]:
                    if target["status"] != "QUEUED":
                        continue
                    if late and not q["apply_late"]:
                        target.update(status="LATE", late=True, reason="its time had passed", applied_writes=0)
                        continue
                    for name, value in q["writes"][target["peer"]]:
                        index = [v["name"] for v in self.peers[target["peer"]]].index(name)
                        self.values[target["peer"]][index] = value
                    target.update(status="APPLIED", applied_at_ns=start_ms * NS_PER_MS, late=late,
                                  applied_writes=len(q["writes"][target["peer"]]))
                op["done"] = True
                op["version"] = self.version
            for name, variables in self.peers.items():
                values = self.values[name]
                demand = next((values[j] for j, w in enumerate(variables) if w["name"].endswith(".demand")), 0)
                offset = next((values[j] for j, w in enumerate(variables) if w["name"].endswith(".offset")), 0)
                for i, v in enumerate(variables):
                    if v["name"].endswith(".speed"):
                        values[i] = int(demand * 10 + offset) + start_ms
                    elif v["name"].endswith(".warning"):
                        values[i] = demand > 50
                self.samples[name] = (start_ms * NS_PER_MS, self.steps, list(values), self.version)
            self.changed.notify_all()

    def _set_states(self, peer: str, states: dict[str, str]) -> None:
        names = [v["name"] for v in self.peers[peer]]
        now = list(self.states[peer][0])
        for variable, state in states.items():
            now[names.index(variable)] = state
        self.states[peer] = (now, self.version)

    def set_time(
        self,
        sim_ms: int,
        paused: bool,
        running: bool = True,
        ended: bool = False,
        *,
        holding: bool | None = None,
        time_epoch: int | None = None,
    ) -> None:
        with self.changed:
            eff_holding = (paused and not running and not ended) if holding is None else holding
            eff_epoch = self.time["time_epoch"] if time_epoch is None else time_epoch
            new = {
                "now_ns": sim_ms * NS_PER_MS,
                "paused": paused,
                "running": running,
                "ended": ended,
                "holding": eff_holding,
                "time_epoch": eff_epoch,
            }
            if all(self.time[k] == v for k, v in new.items()):
                return
            self.version += 1
            self.time = {**new, "version": self.version}
            if ended:  # what was not applied by now is cancelled
                for q in self.queued:
                    op = self.operations[q["seq"]]
                    for target in op["targets"]:
                        if target["status"] in ("SENT", "QUEUED"):
                            target.update(status="CANCELLED", reason="the simulation ended")
                    op["done"], op["version"] = True, self.version
                self.queued = []
            self.changed.notify_all()

    def release_sent(self, peer: str | None = None) -> None:
        """Moves held SENT targets (for `peer`, or every peer when None) to QUEUED and wakes WaitOperation/Watch."""
        with self.changed:
            changed = False
            for op in self.operations.values():
                if op["done"]:
                    continue
                op_changed = False
                for target in op["targets"]:
                    if target["status"] == "SENT" and (peer is None or target["peer"] == peer):
                        target["status"] = "QUEUED"
                        op_changed = True
                if op_changed:
                    if not changed:
                        self.version += 1
                        changed = True
                    op["version"] = self.version
            if changed:
                self.changed.notify_all()

    def publish_start_catalog(self, rows: list[tuple[str, int, str]] | None = None) -> None:
        """Publishes (or updates) StartCatalog rows and wakes opt-in Watch streams."""
        with self.changed:
            self.version += 1
            self._start_catalog_rows = (
                [(name, self.peer_connection_ids[name], "") for name in self.peers]
                if rows is None
                else list(rows)
            )
            self._start_catalog_version = self.version
            self.changed.notify_all()

    def replace_peer_connection(self, name: str, *, connected: bool = True) -> int:
        """Assigns a fresh monotonic connection_id to `name` and wakes active Watch streams."""
        with self.changed:
            self.version += 1
            conn_id = self._next_connection_id
            self._next_connection_id += 1
            self.peer_connection_ids[name] = conn_id
            self.peer_connected[name] = connected
            self._peer_versions[name] = self.version
            self.changed.notify_all()
            return conn_id

    def restart_peer(self, name: str, *, incarnation: str | None = None, connected: bool = True) -> tuple[str, int]:
        """Simulates a same-name ECU restart (new incarnation + new connection_id) and wakes Watch."""
        with self.changed:
            self.version += 1
            conn_id = self._next_connection_id
            self._next_connection_id += 1
            new_inc = incarnation or f"{self.peer_incarnations.get(name, '1')}-r{conn_id}"
            self.peer_incarnations[name] = new_inc
            self.peer_connection_ids[name] = conn_id
            self.peer_connected[name] = connected
            self.samples.pop(name, None)
            self._peer_versions[name] = self.version
            self.changed.notify_all()
            return new_inc, conn_id

    def stop(self) -> None:
        with self.changed:
            self.stopped = True
            self.changed.notify_all()
        if self.server is not None:
            self.server.stop(0.5).wait(2)

    # ------------------------------------------------------------ the calls

    def _enter(self, name: str, context, writes: bool = False) -> None:
        grpc = self.grpc
        self.calls.append(name)
        if self.token is not None:
            given = dict(context.invocation_metadata()).get("authorization", "")
            if given != f"Bearer {self.token}":
                context.abort(grpc.StatusCode.UNAUTHENTICATED, "missing or wrong token")
            if writes and self.role not in ("operator", "admin"):
                context.abort(grpc.StatusCode.PERMISSION_DENIED, f"{name} needs the role operator")

    def _peer(self, name: str):
        pb = self.pb
        types = {"bool": pb.VALUE_TYPE_BOOL, "integer": pb.VALUE_TYPE_INTEGER, "real": pb.VALUE_TYPE_REAL,
                 "enum": pb.VALUE_TYPE_ENUM}
        roles = {"input": pb.CAUSALITY_INPUT, "output": pb.CAUSALITY_OUTPUT, "parameter": pb.CAUSALITY_PARAMETER}
        schema = []
        reports = self.reports.get(name, {})
        for v in self.peers[name]:
            builtin = bool(v["builtin"]) if "builtin" in v else v["name"].startswith(BUILTIN_PREFIXES)
            info = pb.VariableInfo(name=v["name"], type=types[v["type"]], causality=roles[v["causality"]],
                                   unit=v["unit"], description=v["description"],
                                   items=[pb.EnumItem(name=i["name"], value=i["value"]) for i in v["items"]],
                                   builtin=builtin)
            if v["name"] in reports:
                info.availability = self._availability(reports[v["name"]][0])
            for key in ("min", "max", "step"):
                if v[key] is not None:
                    setattr(info, key, v[key])
            schema.append(info)
        return pb.PeerInfo(
            participant=name,
            incarnation=self.peer_incarnations.get(name, "1"),
            connected=self.peer_connected.get(name, True) and not self.time["ended"],
            schema=schema,
            has_agent=True,
            simulation_state="Running",
            virtual_time=self.peer_virtual_time.get(name, True),
            step_ns=self.peer_step_ns.get(name, 0),
            sample_period_ns=self.peer_sample_period_ns.get(name, 0),
            connection_id=self.peer_connection_ids.get(name, 0),
        )

    def _start_catalog(self):
        pb = self.pb
        rows = [
            pb.StartCatalog.Row(peer=peer, connection=conn, reason=reason)
            for peer, conn, reason in (self._start_catalog_rows or [])
        ]
        return pb.StartCatalog(rows=rows)

    def _availability(self, state: str):
        return getattr(self.pb, "AVAILABILITY_" + state.upper())

    def _states(self, name: str):
        return self.pb.PeerAvailability(peer=name, incarnation=self.peer_incarnations.get(name, "1"),
                                        states=[self._availability(s) for s in self.states[name][0]])

    def _snapshot(self, name: str, sample: tuple):
        pb = self.pb
        time_ns, sequence, values, _ = sample
        out = []
        for v, x in zip(self.peers[name], values):
            out.append(pb.Value(b=x) if v["type"] == "bool" else pb.Value(d=x) if v["type"] == "real"
                       else pb.Value(i=x))
        return pb.Snapshot(time_ns=time_ns, sequence=sequence, values=out)

    def _time(self):
        t = self.time
        return self.pb.TimeState(
            available=True,
            now_ns=t["now_ns"],
            paused=t["paused"],
            running=t["running"],
            ended=t["ended"],
            holding=t.get("holding", False),
            time_epoch=t.get("time_epoch", 0),
        )

    def _operation(self, op: dict):
        pb = self.pb
        targets = []
        for t in op["targets"]:
            target = pb.TargetResult(peer=t["peer"], status=getattr(pb, "TARGET_STATUS_" + t["status"]),
                                     late=t.get("late", False), reason=t.get("reason", ""))
            for optional in ("applied_at_ns", "applied_writes", "failed_write"):
                if t.get(optional) is not None:
                    setattr(target, optional, t[optional])
            targets.append(target)
        kwargs = {"seq": op["seq"], "targets": targets, "done": op["done"]}
        if op.get("request") is not None:
            kwargs["request"] = op["request"]
        return pb.Operation(**kwargs)

    def _write(self, request, context, *, enforce_targets: bool = True) -> tuple[int, int, object]:
        grpc = self.grpc
        if not request.writes:
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "a write needs at least one value")
        if self.refuse_writes:  # as the real one: the reason as the trailing metadata vehicle-sil-reason
            context.set_trailing_metadata((("vehicle-sil-reason", "scenario-running"),))
            context.abort(grpc.StatusCode.FAILED_PRECONDITION, self.refuse_writes)
        if self.write_error is not None:
            code, details = self.write_error
            context.abort(code, details)
        expected_targets: dict[str, tuple[str, int]] = {}
        for t in request.targets:
            if not t.peer:
                context.abort(grpc.StatusCode.INVALID_ARGUMENT, "write target peer must not be empty")
            if t.peer in expected_targets:
                context.abort(grpc.StatusCode.INVALID_ARGUMENT, f"duplicate write target for peer {t.peer!r}")
            expected_targets[t.peer] = (t.incarnation, int(t.connection_id))
        with self.changed:
            self.write_requests.append(request)
            self.seq += 1
            self.version += 1
            raw_by_peer: dict[str, list[tuple[str, object, bool]]] = {}
            for w in request.writes:
                has_value = w.HasField("value")
                has_item = w.HasField("item")
                if has_value and has_item:
                    context.abort(grpc.StatusCode.INVALID_ARGUMENT, "a write cannot set both value and item")
                if not has_value and not has_item:
                    context.abort(grpc.StatusCode.INVALID_ARGUMENT, "a write must set either value or item")
                if has_item:
                    raw_by_peer.setdefault(w.peer, []).append((w.name, w.item, True))
                else:
                    kind = w.value.WhichOneof("kind")
                    if not kind:
                        context.abort(grpc.StatusCode.INVALID_ARGUMENT, "a write without a value")
                    raw_by_peer.setdefault(w.peer, []).append((w.name, getattr(w.value, kind), False))
            by_peer: dict[str, list[tuple[str, object]]] = {}
            targets, queued = [], False
            for peer, writes in raw_by_peer.items():
                variables = {v["name"]: v for v in self.peers.get(peer, [])}
                problem, failed = None, None
                resolved_writes: list[tuple[str, object]] = []
                expected = expected_targets.get(peer)
                if peer not in self.peers:
                    problem = f"no peer {peer}"
                elif self.time["ended"]:
                    problem = "the simulation has ended"
                elif not self.peer_connected.get(peer, True):
                    problem = f"peer '{peer}' is disconnected"
                elif enforce_targets and expected is None:
                    problem = f"missing expected target for peer '{peer}'"
                elif enforce_targets and (expected[1] == 0 or not expected[0]):
                    problem = f"invalid target binding for peer '{peer}'"
                elif enforce_targets and (
                    expected[1] != self.peer_connection_ids.get(peer, 0)
                    or expected[0] != self.peer_incarnations.get(peer, "1")
                ):
                    problem = (
                        f"target mismatch for peer '{peer}': expected "
                        f"({expected[0]!r}, {expected[1]}), live "
                        f"({self.peer_incarnations.get(peer, '1')!r}, {self.peer_connection_ids.get(peer, 0)})"
                    )
                for i, (name, val, is_item) in enumerate(writes):
                    v = variables.get(name)
                    if problem is None and v is None:
                        problem, failed = f"no variable {name}", i
                    elif problem is None and v["causality"] == "output":
                        problem, failed = f"{name} is an output", i
                    elif problem is None and is_item:
                        if v["type"] != "enum":
                            problem, failed = (
                                f"{name}: enum item name '{val}' is only valid for an enum variable "
                                f"(variable is {v['type']})",
                                i,
                            )
                        else:
                            items = v.get("items") or []
                            match = next((it["value"] for it in items if it["name"] == val), None)
                            if match is None:
                                allowed = ", ".join(f"{it['name']} ({it['value']})" for it in items)
                                problem, failed = f"{name}: unknown enum item '{val}' (allowed: {allowed})", i
                            else:
                                val = match
                    if problem is None and v is not None and v["causality"] == "parameter" and self.steps > 0:
                        problem, failed = f"{name} is a parameter: it can be written before the first step only", i
                    resolved_writes.append((name, val))
                by_peer[peer] = resolved_writes
                if problem is not None:
                    targets.append({"peer": peer, "status": "INVALID", "reason": problem, "applied_writes": 0,
                                    "failed_write": failed})
                elif peer in self.hold_sent:
                    targets.append({"peer": peer, "status": "SENT"})
                    self.delivered_targets.append((
                        self.seq,
                        peer,
                        self.peer_incarnations.get(peer, "1"),
                        self.peer_connection_ids.get(peer, 0),
                    ))
                    queued = True
                else:
                    targets.append({"peer": peer, "status": "QUEUED"})
                    self.delivered_targets.append((
                        self.seq,
                        peer,
                        self.peer_incarnations.get(peer, "1"),
                        self.peer_connection_ids.get(peer, 0),
                    ))
                    queued = True
            at_ms = request.at_ns // NS_PER_MS if request.HasField("at_ns") else None
            # Late: a step at or after its time ran before the write came. The ECU finds that out when it takes
            # the write, at its next step: until then the write is queued, as any other.
            late = at_ms is not None and self.last_step_ms is not None and self.last_step_ms >= at_ms
            op = {
                "seq": self.seq,
                "request": request,
                "targets": targets,
                "done": not queued,
                "version": self.version,
            }
            self.operations[self.seq] = op
            if queued:
                self.queued.append({"seq": self.seq, "writes": by_peer, "at_ms": None if late else at_ms,
                                    "late": late, "apply_late": request.late == self.pb.LATE_POLICY_APPLY_NEXT})
            op_proto = self._operation(op)
            accepted_at_ns = int(self.time["now_ns"])
            self.changed.notify_all()
            return self.seq, accepted_at_ns, op_proto

    def _wait_operation(self, request, context):
        grpc, pb = self.grpc, self.pb
        want_done = request.until != pb.WAIT_FOR_QUEUED
        deadline = time.monotonic() + max(0.0, request.timeout_ms / 1000.0)
        notified_wait_queued = False
        with self.changed:
            while True:
                if self.wait_queued_error is not None:
                    code, details = self.wait_queued_error
                    context.abort(code, details)
                op = self.operations.get(request.seq)
                if op is None:
                    context.abort(grpc.StatusCode.NOT_FOUND, f"no operation {request.seq}")
                ready = op["done"] if want_done else (
                    op["done"] or all(t["status"] != "SENT" for t in op["targets"])
                )
                if ready:
                    return self._operation(op)
                if self.stopped or not context.is_active():
                    context.abort(grpc.StatusCode.CANCELLED, "the wait was cancelled")
                now = time.monotonic()
                if now >= deadline:
                    context.abort(grpc.StatusCode.DEADLINE_EXCEEDED, "WaitOperation timed out")
                if not want_done and not notified_wait_queued:
                    notified_wait_queued = True
                    callback = self.on_wait_queued_blocked
                    if callback is not None:
                        callback(request.seq)
                self.changed.wait(min(0.02, deadline - now))

    def _watch(self, request, context):
        pb = self.pb
        self.requests.append(request)
        with self.changed:
            if self.stopped:
                return
            seen = self.version
            catalog_sent_version = 0
            first = [pb.Update(peer=self._peer(name)) for name in self.peers]
            if request.availability:
                first += [pb.Update(availability=self._states(name)) for name in self.states]
            if request.values:
                first += [pb.Update(values=pb.PeerValues(peer=name, incarnation=self.peer_incarnations.get(name, "1"),
                                                         snapshot=self._snapshot(name, s)))
                          for name, s in self.samples.items()]
            if request.time:
                first.append(pb.Update(time=self._time()))
            if request.start_catalog and self._start_catalog_rows is not None:
                first.append(pb.Update(initial=self._start_catalog()))
                catalog_sent_version = self._start_catalog_version
            first.append(pb.Update(initial_done=True))
        yield from first
        while context.is_active():
            with self.changed:
                if not self.stopped and self.version == seen:
                    self.changed.wait(0.1)
                stopping = self.stopped
                updates = []
                if not stopping or self.time["ended"]:
                    for name, pver in self._peer_versions.items():
                        if pver > seen and name in self.peers:
                            updates.append(pb.Update(peer=self._peer(name)))
                    if (
                        request.start_catalog
                        and self._start_catalog_rows is not None
                        and self._start_catalog_version > catalog_sent_version
                    ):
                        updates.append(pb.Update(initial=self._start_catalog()))
                        catalog_sent_version = self._start_catalog_version
                    for op in self.operations.values():
                        if request.operations and op["version"] > seen:
                            updates.append(pb.Update(operation=self._operation(op)))
                    for name, s in self.samples.items():
                        if request.values and s[3] > seen:
                            updates.append(pb.Update(values=pb.PeerValues(peer=name,
                                                                          incarnation=self.peer_incarnations.get(name, "1"),
                                                                          snapshot=self._snapshot(name, s))))
                    for name, (_, version) in self.states.items():
                        if request.availability and version > seen:
                            updates.append(pb.Update(availability=self._states(name)))
                    if request.time and self.time["version"] > seen:
                        updates.append(pb.Update(time=self._time()))
                    seen = self.version
            if updates:
                yield from updates
            if stopping:
                return
