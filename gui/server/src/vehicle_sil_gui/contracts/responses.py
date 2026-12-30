"""HTTP response models for app, configs, check, describe, connections, run acks, dashboard, scenarios, and recording."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import Field, StrictBool, StrictInt, StrictStr

from .base import (
    AtMs,
    CanDlc,
    CanId,
    ContractModel,
    ExactLiteral7,
    FiniteFloat,
    FiniteNumber,
    NonEmptyStr,
    NonNegFiniteNumber,
    NonNegInt,
    OmitNonEmptyStr,
    OmitNonNegInt,
    OmitOnly,
    OpenContractModel,
    ParamScalar,
    PosInt,
    RunTarget,
    StampStr,
    Utf8ParamScalar,
    Utf8Str,
    VariableRef,
)


class LauncherProblem(OpenContractModel):
    code: StrictStr | None = None
    message: StrictStr


class LauncherVersionInfo(OpenContractModel):
    vehicle_sil_launch: StrictInt
    vehicle_sil: StrictStr
    formats: dict[StrictStr, StrictInt] = Field(default_factory=dict)
    features: list[StrictStr] = Field(default_factory=list)


class LauncherInfo(ContractModel):
    path: StrictStr
    usable: StrictBool
    problems: list[LauncherProblem]
    version: LauncherVersionInfo | None


class CanServerLimits(ContractModel):
    max_frames: PosInt
    max_frames_per_network: PosInt
    max_bytes: PosInt
    ws_batch_frames: PosInt
    ws_period_ms_min: PosInt
    ws_period_ms_default: PosInt
    ws_period_ms_max: PosInt


class ServerLimits(ContractModel):
    log_lines_per_source: NonNegInt
    check_timeout_s: StrictInt | FiniteFloat
    speed_min: FiniteFloat
    speed_max: FiniteFloat
    speed_default: FiniteFloat
    step_ms_max: PosInt
    watches: PosInt
    watch_variables: PosInt
    watch_period_ms_min: PosInt
    watch_period_ms_max: PosInt
    writes_per_request: PosInt
    write_at_ms_max: PosInt
    write_timeout_s: StrictInt | FiniteFloat
    can: CanServerLimits


class AppResponse(ContractModel):
    vehicle_sil_gui: ExactLiteral7
    version: NonEmptyStr
    instance: NonEmptyStr
    root: StrictStr
    initial_file: StrictStr | None
    launcher: LauncherInfo
    limits: ServerLimits
    features: list[NonEmptyStr] = Field(default_factory=list)


class ConfigEntry(ContractModel):
    path: NonEmptyStr
    modified: NonEmptyStr
    size: NonNegInt
    simulation: StrictBool


class ConfigsResponse(ContractModel):
    root: StrictStr
    files: list[ConfigEntry]
    truncated: StrictBool


class ConfigGetResponse(ContractModel):
    file: NonEmptyStr
    text: StrictStr
    stamp: StampStr


class ConfigSaveResponse(ContractModel):
    file: NonEmptyStr
    stamp: StampStr


class ScenarioSaveResponse(ContractModel):
    file: NonEmptyStr
    stamp: StampStr


class ScenarioCallFrame(OpenContractModel):
    file: Utf8Str | None = None
    line: NonNegInt | None = None
    name: Utf8Str | None = None
    params: dict[Utf8Str, Utf8ParamScalar] = Field(default_factory=dict)


class FindingSummary(OpenContractModel):
    severity: StrictStr
    message: StrictStr
    code: StrictStr | None = None
    file: StrictStr | None = None
    line: StrictInt | None = None
    participant: StrictStr | None = None
    network: StrictStr | None = None
    key: StrictStr | None = None
    detail: Any = None
    call_stack: list[ScenarioCallFrame] | None = None


class CheckParticipant(OpenContractModel):
    name: StrictStr
    line: StrictInt | None = None
    command: list[StrictStr] | None = None
    describe: StrictBool | None = None
    required: StrictBool | None = None
    enabled: StrictBool | None = None
    manual: StrictBool | None = None
    role: StrictStr | None = None
    step_ms: StrictInt | None = None
    status: StrictStr | None = None


class CheckNetwork(OpenContractModel):
    name: StrictStr
    kind: StrictStr | None = None


class CheckScenarioCaseDetail(OpenContractModel):
    name: StrictStr
    only: list[StrictStr] | None = None


class CheckScenarioParamMeta(OpenContractModel):
    name: StrictStr
    type: StrictStr | None = None
    values: list[StrictStr] | None = None
    description: StrictStr | None = None


class CheckScenarioParam(OpenContractModel):
    name: StrictStr
    value: ParamScalar
    from_: StrictStr = Field(alias="from")


class CheckScenario(OpenContractModel):
    file: StrictStr | None = None
    name: StrictStr | None = None
    case: StrictStr | None = None
    cases: list[CheckScenarioCaseDetail] | None = None
    steps: NonNegInt | None = None
    only: list[StrictStr] | None = None
    params: list[CheckScenarioParam] | None = None
    param_meta: list[CheckScenarioParamMeta] | None = None
    missing_params: list[StrictStr] | None = None
    skipped_steps: NonNegInt | None = None
    unchecked_expects: NonNegInt | None = None
    end_ms: NonNegInt | None = None


class CheckObject(OpenContractModel):
    result: StrictStr | None = None
    variant: StrictStr | None = None
    variants: list[StrictStr] | None = None
    params: list[CheckScenarioParam] | None = None
    participants: list[CheckParticipant] = Field(default_factory=list)
    networks: list[CheckNetwork] | None = None
    findings: list[FindingSummary] = Field(default_factory=list)
    errors: NonNegInt | None = None
    warnings: NonNegInt | None = None
    notes: NonNegInt | None = None
    stop_at_ms: PosInt | None = None
    time_step_ms: PosInt | None = None
    commands: StrictStr | None = None
    scenario: CheckScenario | None = None


class CheckResponse(ContractModel):
    file: NonEmptyStr
    disable: list[StrictStr]
    manual: list[StrictStr]
    scenario: StrictStr | None
    exit_code: StrictInt
    check: CheckObject


class DescribeResponse(ContractModel):
    file: NonEmptyStr
    variant: StrictStr | None
    exit_code: StrictInt
    check: CheckObject


class ConnectionTarget(OpenContractModel):
    value: StrictStr
    label: StrictStr | None = None
    detail: StrictStr | None = None
    usable: StrictBool
    reason: StrictStr | None = None
    in_use: StrictBool | None = None
    in_use_by: list[StrictInt] | None = None
    in_use_count: NonNegInt | None = None


class ConnectionTargetList(OpenContractModel):
    vehicle_sil_targets: StrictInt | None = None
    tool: StrictStr | None = None
    backend: StrictStr | None = None
    source: StrictStr | None = None
    targets: list[ConnectionTarget] = Field(default_factory=list)


class ConnectionNetwork(OpenContractModel):
    name: StrictStr
    kind: StrictStr | None = None
    tool: StrictStr | None = None
    backend: StrictStr | None = None
    tool_path: StrictStr | None = None
    list: ConnectionTargetList | None = None


class ConnectionsObject(OpenContractModel):
    vehicle_sil_connections: StrictInt | None = None
    vehicle_sil: StrictStr | None = None
    file: StrictStr | None = None
    result: StrictStr | None = None
    networks: list[ConnectionNetwork] = Field(default_factory=list)
    findings: list[FindingSummary] = Field(default_factory=list)


class ConnectionsResponse(ContractModel):
    file: NonEmptyStr
    network: NonEmptyStr
    exit_code: StrictInt
    connections: ConnectionsObject


class PrepareResponse(ContractModel):
    instance: NonEmptyStr


class RunResponse(RunTarget):
    pass


class StopSessionResponse(RunTarget):
    pass


class OperationPeerResult(ContractModel):
    state: StrictStr
    applied_at_ms: StrictInt | None
    late: StrictBool
    reason: StrictStr | None
    applied_writes: NonNegInt | None
    failed_write: NonNegInt | None


class OperationRecord(ContractModel):
    seq: NonNegInt
    state: StrictStr
    done: StrictBool
    peers: dict[StrictStr, OperationPeerResult]


class WriteResponse(ContractModel):
    run_id: NonEmptyStr
    operation: NonNegInt
    all_queued: Annotated[StrictBool | None, OmitOnly] = None
    operation_record: Annotated[OperationRecord | None, OmitOnly] = None


class PeerDefinition(ContractModel):
    file: NonEmptyStr
    definition_id: NonEmptyStr
    peer: NonEmptyStr | None
    sha256: StampStr
    saved: StrictBool


class PeerDefinitionsResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    definitions: list[PeerDefinition]


class PeerPrepareResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    peer: NonEmptyStr
    selection_id: NonEmptyStr
    ports: dict[NonEmptyStr, list[NonEmptyStr]]


class PeerStartResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    peer: NonEmptyStr
    connection_id: PosInt
    incarnation: NonEmptyStr


class PeerStopResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    peer: NonEmptyStr
    connection_id: PosInt
    incarnation: NonEmptyStr
    forced: StrictBool


RunSnapshotPeerStatus = Literal["observed", "waiting", "not-settled", "disconnected", "missing"]
VariableAvailabilityState = Literal["active", "inactive", "unknown"]


class RunSnapshotPeer(ContractModel):
    status: RunSnapshotPeerStatus
    connected: StrictBool
    virtual_time: StrictBool | None
    step_ns: NonNegInt | None
    sample_period_ns: NonNegInt | None
    sample_ms: StrictInt | None
    sample_ns: StrictInt | None
    sample_seq: PosInt | None
    values: dict[StrictStr, StrictBool | StrictInt | FiniteFloat | None]
    availability: dict[StrictStr, VariableAvailabilityState]


class RunSnapshotResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    run_state: Literal["paused", "ended"]
    sim_ms: StrictInt | None
    sim_ns: StrictInt | None
    time_epoch: NonNegInt | None
    holding: StrictBool
    reason: StrictStr | None
    peers: dict[StrictStr, RunSnapshotPeer]


class StepWindowWire(ContractModel):
    from_ms: StrictInt
    to_ms: StrictInt
    delta_ms: NonNegInt
    from_ns: StrictInt
    to_ns: StrictInt
    initial_hold: StrictBool


StepWriteStatus = Literal["applied", "queued", "not-applied", "unknown"]
WriteScalarValue = StrictBool | StrictInt | FiniteFloat | StrictStr
ReadingScalarValue = StrictBool | StrictInt | FiniteFloat | None


class StepWriteOutcomeWire(ContractModel):
    status: StepWriteStatus
    peer: NonEmptyStr
    name: StrictStr
    value: WriteScalarValue | None = None
    seq: NonNegInt
    applied_at_ms: StrictInt | None = None
    late: StrictBool = False
    reason: StrictStr | None = None
    peer_state: StrictStr | None = None


class ObservedReadingWire(ContractModel):
    status: Literal["observed"]
    peer: NonEmptyStr
    name: NonEmptyStr
    value: ReadingScalarValue
    changed: StrictBool | None
    availability: VariableAvailabilityState
    sample_ms: StrictInt
    sample_ns: StrictInt
    sample_seq: PosInt | None
    sample_updated: StrictBool | None
    virtual_time: StrictBool | None
    step_ns: NonNegInt | None
    step_ms: NonNegFiniteNumber | None
    sample_period_ns: NonNegInt | None
    sample_period_ms: NonNegFiniteNumber | None


class WaitingReadingWire(ContractModel):
    status: Literal["waiting"]
    peer: NonEmptyStr
    name: NonEmptyStr
    availability: VariableAvailabilityState
    virtual_time: StrictBool | None = None
    step_ns: NonNegInt | None = None
    step_ms: NonNegFiniteNumber | None = None
    sample_period_ns: NonNegInt | None = None
    sample_period_ms: NonNegFiniteNumber | None = None


class EcuDisconnectedReadingWire(ContractModel):
    status: Literal["ecu-disconnected"]
    peer: NonEmptyStr
    name: NonEmptyStr
    availability: VariableAvailabilityState
    last_value: ReadingScalarValue = None
    last_sample_ms: StrictInt | None = None
    last_sample_ns: StrictInt | None = None
    last_sample_seq: PosInt | None = None
    virtual_time: StrictBool | None = None
    step_ns: NonNegInt | None = None
    step_ms: NonNegFiniteNumber | None = None
    sample_period_ns: NonNegInt | None = None
    sample_period_ms: NonNegFiniteNumber | None = None


class NotSettledReadingWire(ContractModel):
    status: Literal["not-settled"]
    peer: NonEmptyStr
    name: NonEmptyStr
    availability: VariableAvailabilityState
    last_value: ReadingScalarValue = None
    last_sample_ms: StrictInt | None = None
    last_sample_ns: StrictInt | None = None
    last_sample_seq: PosInt | None = None
    virtual_time: StrictBool | None = None
    step_ns: NonNegInt | None = None
    step_ms: NonNegFiniteNumber | None = None
    sample_period_ns: NonNegInt | None = None
    sample_period_ms: NonNegFiniteNumber | None = None


class MissingReadingWire(ContractModel):
    status: Literal["missing"]
    peer: NonEmptyStr
    name: NonEmptyStr
    reason: StrictStr | None = None


SnapshotReadingWire = Annotated[
    Union[
        ObservedReadingWire,
        WaitingReadingWire,
        EcuDisconnectedReadingWire,
        NotSettledReadingWire,
        MissingReadingWire,
    ],
    Field(discriminator="status"),
]


class StepAndReadInlineError(ContractModel):
    code: NonEmptyStr
    message: NonEmptyStr
    outcome: Literal["unknown"]


StepCoordinatorPhase = Literal[
    "validate",
    "write",
    "step",
    "wait-command",
    "wait-pause",
    "snapshot",
    "operation",
]


class StepAndReadErrorDetail(ContractModel):
    mutated: StrictBool
    reason: StrictStr | None = None
    operation: OperationRecord | None = None
    phase: StepCoordinatorPhase | None = None
    instance: NonEmptyStr | None = None
    run_id: NonEmptyStr | None = None
    time_epoch: NonNegInt | None = None
    time: StepWindowWire | None = None


class StepAndReadResponse(ContractModel):
    status: Literal["ok", "partial"]
    instance: NonEmptyStr
    run_id: NonEmptyStr
    time_epoch: NonNegInt
    all_writes_applied: StrictBool
    time: StepWindowWire
    writes: dict[StrictStr, dict[StrictStr, StepWriteOutcomeWire]]
    readings: dict[StrictStr, SnapshotReadingWire]
    staged_writes: dict[StrictStr, dict[StrictStr, StepWriteOutcomeWire]] | None
    operation: OperationRecord | None
    error: StepAndReadInlineError | None


# ------------------------------------------------------------ Dashboard / Scenarios / Recording responses


class DashboardErrorInfo(ContractModel):
    line: NonNegInt
    column: NonNegInt
    at: StrictStr
    message: StrictStr


class DashboardPanel(ContractModel):
    module: NonEmptyStr
    url: NonEmptyStr


DashboardSpan = Literal["normal", "wide", "full"]


class DashboardVariableItem(ContractModel):
    variable: VariableRef
    widget: StrictStr | None
    label: StrictStr | None
    options: dict[StrictStr, Any]
    span: Annotated[DashboardSpan | None, OmitOnly] = None


class DashboardPanelItem(ContractModel):
    panel: NonEmptyStr
    label: StrictStr | None
    options: dict[StrictStr, Any]
    variables: list[VariableRef]
    span: Annotated[DashboardSpan | None, OmitOnly] = None


class DashboardAutoItem(ContractModel):
    auto: NonEmptyStr


DashboardItem = DashboardVariableItem | DashboardPanelItem | DashboardAutoItem


class DashboardSection(ContractModel):
    title: StrictStr | None
    collapsed: StrictBool
    span: Annotated[DashboardSpan | None, OmitOnly] = None
    items: list[DashboardItem]


class DashboardDocument(ContractModel):
    title: StrictStr | None
    panels: list[DashboardPanel]
    sections: list[DashboardSection]


class DashboardResponse(ContractModel):
    file: NonEmptyStr
    path: NonEmptyStr
    found: StrictBool
    errors: list[DashboardErrorInfo]
    dashboard: DashboardDocument | None


class ScenarioEntry(ContractModel):
    path: NonEmptyStr
    name: NonEmptyStr
    title: str | None
    size: NonNegInt


class ScenariosResponse(ContractModel):
    file: NonEmptyStr
    directory: NonEmptyStr
    directories: Annotated[list[NonEmptyStr] | None, OmitOnly] = None
    found: StrictBool
    scenarios: list[ScenarioEntry]
    truncated: StrictBool


class KeptInputEntry(ContractModel):
    value: WriteScalarValue
    seq: PosInt
    incarnation: StrictStr
    connection_id: NonNegInt


class RecordingPeerGeneration(ContractModel):
    generation: PosInt
    incarnation: StrictStr


class RecordingSegment(ContractModel):
    index: NonNegInt
    peers: dict[StrictStr, RecordingPeerGeneration]
    writes: NonNegInt
    omitted: NonNegInt
    steps: NonNegInt
    end_ms: AtMs | None
    yaml: StrictStr | None


class RecordingSummary(ContractModel):
    run_id: NonEmptyStr
    file: NonEmptyStr
    state: Literal["running", "ended"]
    available: StrictBool
    reason: StrictStr | None
    writes: NonNegInt
    omitted: NonNegInt
    unrecorded_unknown: OmitNonNegInt = None
    steps: NonNegInt
    end_ms: AtMs | None
    yaml: StrictStr | None
    directory: OmitNonEmptyStr = None
    kept_inputs: Annotated[dict[StrictStr, dict[StrictStr, KeptInputEntry]] | None, OmitOnly] = None
    segments: Annotated[list[RecordingSegment] | None, OmitOnly] = None


class RecordingResponse(ContractModel):
    recording: RecordingSummary | None


class CanRetentionResponse(ContractModel):
    available: StrictBool
    recording: StrictBool
    closed: StrictBool
    clean_close: StrictBool = True
    max_bytes: NonNegInt
    retained_bytes: NonNegInt
    chunk_count: NonNegInt
    total_frames: NonNegInt
    retained_frames: NonNegInt
    dropped_frames: NonNegInt
    untimed_dropped: NonNegInt
    oldest_seq: NonNegInt
    latest_seq: NonNegInt
    oldest_at_ns: StrictInt | None
    latest_at_ns: StrictInt | None
    oldest_ms: FiniteNumber | None
    latest_ms: FiniteNumber | None


class CanNetworkSummaryItem(ContractModel):
    name: StrictStr
    total_frames: NonNegInt
    dropped_frames: NonNegInt
    untimed_dropped: NonNegInt
    dropped_from_ns: StrictInt | None
    dropped_before_ns: StrictInt | None
    dropped_from_ms: FiniteNumber | None
    dropped_before_ms: FiniteNumber | None


class CanRunSummaryResponse(ContractModel):
    format: PosInt | None
    retention: CanRetentionResponse
    networks: list[CanNetworkSummaryItem]


class CanJ1939Decoded(ContractModel):
    priority: Annotated[StrictInt, Field(ge=0, le=7)]
    pgn: Annotated[StrictInt, Field(ge=0, le=0x3FFFF)]
    pgn_hex: NonEmptyStr
    sa: Annotated[StrictInt, Field(ge=0, le=0xFF)]
    sa_hex: NonEmptyStr
    da: Annotated[StrictInt, Field(ge=0, le=0xFF)] | None
    da_hex: NonEmptyStr | None
    da_kind: Literal["specific", "global", "none"]
    pdu1: StrictBool


CanCodecSignalState = Literal[
    "valid",
    "out_of_range",
    "error",
    "not_available",
    "special",
    "undefined",
]


class CanRowDecodedSignalSummary(ContractModel):
    name: NonEmptyStr
    state: CanCodecSignalState
    physical: FiniteNumber | None
    unit: StrictStr
    label: StrictStr | None
    exact: OmitNonEmptyStr = None


CanRowDecodeSummaryStatus = Literal[
    "decoded",
    "transfer_incomplete",
    "payload_too_short",
    "rtr_frame",
]


class CanRowDecodeSummary(ContractModel):
    status: CanRowDecodeSummaryStatus
    transfer_status: CanJ1939MessageStatus | None
    source_id: NonEmptyStr | None
    message_name: NonEmptyStr | None
    total_signals: NonNegInt
    error_count: NonNegInt
    signals: list[CanRowDecodedSignalSummary]


class CanQueryFrameItem(ContractModel):
    seq: PosInt
    at_ns: StrictInt | None
    at_ms: NonNegFiniteNumber | None
    network: StrictStr
    id: CanId
    id_hex: NonEmptyStr
    extended: StrictBool
    dlc: CanDlc
    data: StrictStr
    rtr: StrictBool
    fd: StrictBool
    j1939: CanJ1939Decoded | None
    decode: CanRowDecodeSummary | None = None


class CanFramesQueryResponse(ContractModel):
    codec_revision: OmitNonNegInt = None
    retention: CanRetentionResponse
    networks: list[StrictStr]
    items: list[CanQueryFrameItem]
    has_more: StrictBool
    scan_limited: StrictBool
    cursor_seq: NonNegInt | None
    scanned_chunks: NonNegInt
    skipped_chunks: NonNegInt
    total_chunks_in_range: NonNegInt
    requested_evicted: StrictBool


class CanBucketItem(ContractModel):
    from_ns: StrictInt
    to_ns: StrictInt
    from_ms: FiniteNumber
    to_ms: FiniteNumber
    count: NonNegInt
    first_seq: NonNegInt
    last_seq: NonNegInt


class CanBucketsResponse(ContractModel):
    retention: CanRetentionResponse
    from_ns: StrictInt
    to_ns: StrictInt
    from_ms: FiniteNumber
    to_ms: FiniteNumber
    buckets: list[CanBucketItem]
    approximate: StrictBool
    complete: StrictBool
    cursor_seq: NonNegInt | None


class CanLatestApiEntry(ContractModel):
    latest: CanQueryFrameItem
    prev_data: StrictStr | None
    prev_dlc: CanDlc | None = None
    count: PosInt
    last_interval_ms: FiniteNumber | None
    last_at_ms: NonNegFiniteNumber | None


class CanLatestResponse(ContractModel):
    codec_revision: OmitNonNegInt = None
    retention: CanRetentionResponse
    entries: list[CanLatestApiEntry]
    overflow: NonNegInt


CanJ1939Transport = Literal["single", "bam", "rts_cts"]

CanJ1939MessageStatus = Literal[
    "complete",
    "in_progress",
    "incomplete",
    "aborted_by_sender",
    "aborted_by_receiver",
    "timed_out",
    "replaced",
    "lost",
    "refused",
    "evicted",
    "orphan",
]

CanJ1939FrameRole = Literal[
    "single",
    "bam",
    "rts",
    "cts",
    "dt",
    "eom_ack",
    "abort",
    "orphan_data",
    "orphan_control",
    "malformed_announcement",
    "no_session",
]


class CanJ1939MessageItem(ContractModel):
    seq: PosInt
    first_seq: PosInt
    last_seq: PosInt
    at_ns: StrictInt
    at_ms: FiniteNumber
    started_at_ns: StrictInt
    started_at_ms: FiniteNumber
    ack_at_ns: StrictInt | None
    ack_at_ms: FiniteNumber | None
    network: StrictStr
    transport: CanJ1939Transport
    status: CanJ1939MessageStatus
    abort_reason: NonNegInt
    priority: Annotated[StrictInt, Field(ge=0, le=7)]
    pgn: Annotated[StrictInt, Field(ge=0, le=0x3FFFF)] | None
    pgn_hex: NonEmptyStr | None
    pdu1: StrictBool
    sa: Annotated[StrictInt, Field(ge=0, le=0xFF)]
    sa_hex: NonEmptyStr
    da: Annotated[StrictInt, Field(ge=0, le=0xFF)] | None
    da_hex: NonEmptyStr | None
    da_kind: Literal["specific", "global", "none"]
    length: NonNegInt
    expected_length: NonNegInt
    packets_expected: NonNegInt
    packets_received: NonNegInt
    frame_count: NonNegInt
    retransmit_count: NonNegInt
    conflicting_packets: NonNegInt
    data: StrictStr
    decode: CanRowDecodeSummary | None = None


class CanJ1939MessagesResponse(ContractModel):
    codec_revision: OmitNonNegInt = None
    retention: CanRetentionResponse
    networks: list[StrictStr]
    items: list[CanJ1939MessageItem]
    has_more: StrictBool
    scan_limited: StrictBool
    cursor_at_ns: StrictInt | None
    cursor_seq: NonNegInt | None
    scanned_chunks: NonNegInt
    skipped_chunks: NonNegInt
    total_chunks_in_range: NonNegInt
    requested_evicted: StrictBool
    skipped_non_j1939_frames: NonNegInt


class CanJ1939ConstituentFrame(ContractModel):
    frame: CanQueryFrameItem
    role: CanJ1939FrameRole
    tp_seq: Annotated[StrictInt, Field(ge=0, le=255)] | None
    retransmit: StrictBool
    conflicting: StrictBool
    bad_packet: StrictBool
    from_responder: StrictBool
    direction: Literal["initiator", "responder"]


class CanJ1939MessageDetailResponse(ContractModel):
    retention: CanRetentionResponse
    networks: list[StrictStr]
    found: StrictBool
    evicted: StrictBool
    partial_frames_evicted: StrictBool
    message: CanJ1939MessageItem | None
    frames: list[CanJ1939ConstituentFrame]


# ------------------------------------------------------------ CAN/J1939 runtime signal codec responses


CanCodecSourceFormat = Literal["yaml", "dbc", "json"]
CanCodecSourceKind = Literal["file", "text"]
CanCodecOrigin = Literal["config", "user"]
CanCodecDecodeStatus = Literal[
    "decoded",
    "unmatched",
    "transfer_incomplete",
    "payload_too_short",
    "rtr_frame",
]


class CanCodecInfo(ContractModel):
    id: NonEmptyStr
    network: NonEmptyStr
    filename: NonEmptyStr
    format: CanCodecSourceFormat
    source_kind: CanCodecSourceKind
    file: StrictStr | None
    origin: CanCodecOrigin = "user"
    message_count: NonNegInt
    raw_count: NonNegInt
    j1939_count: NonNegInt


class CanCodecSyncWarning(ContractModel):
    network: NonEmptyStr
    file: NonEmptyStr
    code: NonEmptyStr
    message: StrictStr


class CanCodecsListResponse(ContractModel):
    codec_revision: NonNegInt
    instance: NonEmptyStr
    available: StrictBool
    reason: StrictStr | None
    networks: dict[StrictStr, list[CanCodecInfo]]
    items: list[CanCodecInfo]
    sync_warnings: list[CanCodecSyncWarning] = Field(default_factory=list)


class CanCodecRegisterResponse(ContractModel):
    codec_revision: NonNegInt
    instance: NonEmptyStr
    codec: CanCodecInfo
    warnings: list[StrictStr]


class CanCodecUnregisterResponse(ContractModel):
    codec_revision: NonNegInt
    instance: NonEmptyStr
    removed_ids: list[NonEmptyStr]


class CanCodecDecodedDefinition(ContractModel):
    name: NonEmptyStr
    comment: StrictStr
    match_kind: Literal["raw", "j1939"]
    pgn: Annotated[StrictInt, Field(ge=0, le=0x3FFFF)] | None
    pgn_hex: NonEmptyStr | None
    can_id: CanId | None
    can_id_hex: NonEmptyStr | None
    extended: StrictBool | None
    sa: Annotated[StrictInt, Field(ge=0, le=0xFF)] | None
    da: Annotated[StrictInt, Field(ge=0, le=0xFF)] | None
    length: NonNegInt


class CanCodecDecodedSignal(ContractModel):
    name: NonEmptyStr
    state: CanCodecSignalState
    raw: NonEmptyStr
    raw_hex: NonEmptyStr
    physical: FiniteNumber | None
    unit: StrictStr
    enum_name: StrictStr | None
    special_name: StrictStr | None
    spn: NonNegInt | None
    start_bit: NonNegInt
    length: Annotated[StrictInt, Field(ge=1, le=64)]
    byte_order: Literal["little", "big"]
    signed: StrictBool
    scale: FiniteNumber
    offset: FiniteNumber
    raw_min: NonEmptyStr
    raw_max: NonEmptyStr
    comment: StrictStr


class CanCodecDecodeResponse(ContractModel):
    codec_revision: NonNegInt
    kind: Literal["raw", "j1939"]
    network: NonEmptyStr
    matched: StrictBool
    status: CanCodecDecodeStatus
    transfer_status: CanJ1939MessageStatus | None
    source_id: NonEmptyStr | None
    filename: NonEmptyStr | None
    definition: CanCodecDecodedDefinition | None
    payload_length: NonNegInt
    expected_length: NonNegInt | None
    reason: StrictStr | None
    signals: list[CanCodecDecodedSignal]


class CanCodecDecodeBatchResponse(ContractModel):
    codec_revision: NonNegInt
    items: list[CanRowDecodeSummary | None]


# ------------------------------------------------------------ CAN export responses


class CanExportScope(ContractModel):
    format: Literal["asc"]
    networks: list[NonEmptyStr] | None
    can_ids: list[CanId] | None
    extended: StrictBool | None
    rtr: StrictBool | None
    fd: StrictBool | None
    pgns: list[Annotated[StrictInt, Field(ge=0, le=0x3FFFF)]] | None
    sas: list[Annotated[StrictInt, Field(ge=0, le=0xFF)]] | None
    das: list[Annotated[StrictInt, Field(ge=0, le=0xFF)]] | None
    da_kind: Literal["specific", "global", "none"] | None
    from_ns: StrictInt | None
    to_ns: StrictInt | None
    on_unsupported: Literal["error", "skip"]


class CanExportExecutionSummary(ContractModel):
    complete: StrictBool
    matched_frames: NonNegInt
    written_frames: NonNegInt
    skipped_frames: NonNegInt
    first_seq: PosInt | None
    last_seq: PosInt | None
    first_at_ns: StrictInt | None
    last_at_ns: StrictInt | None


class CanExportNetworkGapInfo(ContractModel):
    network: StrictStr
    dropped_frames: NonNegInt
    dropped_from_ns: StrictInt | None
    dropped_before_ns: StrictInt | None
    untimed_dropped: NonNegInt
    evicted_in_scope: StrictBool


class CanExportSourceGapSummary(ContractModel):
    may_have_gaps: StrictBool
    clean_close: StrictBool
    requested_evicted: StrictBool
    matching_networks_have_untimed_drops: StrictBool
    matching_networks_untimed_dropped: NonNegInt
    recording_dropped_frames: NonNegInt
    recording_untimed_dropped: NonNegInt
    affected_networks: list[CanExportNetworkGapInfo]


class CanExportConversionSummary(ContractModel):
    has_value_or_frame_loss: StrictBool
    value_losses: dict[NonEmptyStr, NonNegInt]
    skipped_frames: NonNegInt
    skipped_reasons: dict[NonEmptyStr, NonNegInt]
    omitted_source_fields: list[NonEmptyStr]
    assumed_target_defaults: list[NonEmptyStr]
    format_metadata: dict[StrictStr, Any]


class CanExportReport(ContractModel):
    format: NonEmptyStr
    execution: CanExportExecutionSummary
    source_gaps: CanExportSourceGapSummary
    conversion: CanExportConversionSummary


class CanExportCreateResponse(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr
    export_id: NonEmptyStr
    filename: NonEmptyStr
    size_bytes: NonNegInt
    api_download_path: NonEmptyStr
    download_url: NonEmptyStr
    scope: CanExportScope
    report: CanExportReport
