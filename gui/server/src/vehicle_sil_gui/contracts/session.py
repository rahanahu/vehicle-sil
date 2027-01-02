"""Variables, operations, and session summary contract models."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import Field, StrictBool, StrictInt, StrictStr, ValidationInfo, field_validator

from .base import (
    AtMs,
    CommandId,
    ContractModel,
    FiniteFloat,
    FiniteNumber,
    NonEmptyStr,
    NonEmptyUtf8Str,
    NonNegInt,
    OmitAfterScenario,
    OmitAtMs,
    OmitCanMaxBytes,
    OmitNonEmptyStr,
    OmitNonEmptyUtf8Str,
    OmitNonNegInt,
    OmitOnly,
    OmitOptionalBool,
    OmitRecordAfterFailMs,
    OmitSpeedValue,
    OmitStepMs,
    OmitStr,
    OpenContractModel,
    ParamScalar,
    PosInt,
    RuntimeStatus,
    ServerAllowed,
    SpeedValue,
    StepMs,
    UniqueNameList,
    Utf8ParamScalar,
    Utf8Str,
    CautionInfo,
    _check_unique_names,
)
from .connect import ConnectRequestValue
from .responses import (
    CheckObject,
    CheckScenarioParam,
    FindingSummary,
    OperationPeerResult,
    OperationRecord,
    ScenarioCallFrame,
)


class VariableEnumItem(ContractModel):
    name: StrictStr
    value: StrictInt


class VariableSpec(ContractModel):
    name: NonEmptyStr
    type: Literal["bool", "integer", "real", "enum"]
    role: Literal["input", "output", "parameter"]
    writable: StrictBool
    builtin: StrictBool
    unit: StrictStr
    description: StrictStr
    min: FiniteNumber | None
    max: FiniteNumber | None
    step: FiniteNumber | None
    enum: list[VariableEnumItem] | None
    availability: Literal["active", "inactive", "unknown"]


InitialCatalogCode = Literal[
    "missing-agent",
    "not-confirmed",
    "incompatible",
    "ended",
    "catalog-limit",
    "catalog-invalid",
    "connection-changed",
    "protocol",
]


class InitialCatalogPending(ContractModel):
    state: Literal["pending"]


class InitialCatalogReady(ContractModel):
    state: Literal["ready"]


class InitialCatalogFailed(ContractModel):
    state: Literal["failed"]
    code: InitialCatalogCode
    peer: StrictStr | None
    reason: StrictStr | None


InitialCatalogSummary = Annotated[
    Union[InitialCatalogPending, InitialCatalogReady, InitialCatalogFailed],
    Field(discriminator="state"),
]


class VariablePeer(ContractModel):
    name: NonEmptyStr
    incarnation: StrictStr = ""
    connection_id: NonNegInt = 0
    connected: StrictBool
    step0_eligible: StrictBool
    virtual_time: StrictBool | None = None
    step_ns: NonNegInt | None = None
    sample_period_ns: NonNegInt | None = None
    variables: list[VariableSpec]


class VariablesSummary(ContractModel):
    state: Literal["connecting", "ready", "failed", "ended"]
    reason: StrictStr | None
    initial: InitialCatalogSummary
    peers: list[VariablePeer]
    peers_omitted: NonNegInt
    variables_omitted: NonNegInt
    operations: list[OperationRecord]
    operations_from_seq: NonNegInt
    operations_open_omitted: NonNegInt


class SessionLauncherSummary(ContractModel):
    pid: StrictInt | None
    running: StrictBool
    exit_code: StrictInt | None
    signal: StrictInt | None
    silent_s: NonNegInt | None
    mode: Literal["hot", "cold"]
    process_alive: StrictBool


class LogSourceStats(ContractModel):
    kept: NonNegInt
    dropped: NonNegInt


class CanNetworkDrops(ContractModel):
    total: NonNegInt
    queue: NonNegInt
    stream: NonNegInt
    untimed: NonNegInt
    buffer: NonNegInt


class CanDropCounts(ContractModel):
    total: NonNegInt
    queue: NonNegInt
    stream: NonNegInt
    untimed: NonNegInt
    buffer: NonNegInt
    by_network: dict[StrictStr, CanNetworkDrops]


class CanSummary(ContractModel):
    state: Literal["off", "waiting", "recording", "ended"]
    reason: StrictStr | None
    networks: list[StrictStr]
    total_frames: NonNegInt
    kept_frames: NonNegInt
    oldest_seq: PosInt | None
    latest_seq: NonNegInt
    ring_log_backed: StrictBool = False
    dropped: CanDropCounts


CanMonitorState = Literal["connecting", "recording", "ended", "failed"]


class CanMonitorMeta(ContractModel):
    id: NonEmptyStr
    registry_uri: NonEmptyStr
    networks: list[NonEmptyStr]
    participant_name: StrictStr | None
    state: CanMonitorState
    error: StrictStr | None


class CanMonitorSummary(CanMonitorMeta):
    can: CanSummary


class CanMonitorResponse(ContractModel):
    instance: NonEmptyStr
    monitor: CanMonitorSummary | None


class SessionProblem(ContractModel):
    code: NonEmptyStr
    message: StrictStr
    detail: Any


ScenarioStepFailureScalar = StrictBool | StrictInt | FiniteFloat


class ScenarioStepExpectedComparisonSummary(OpenContractModel):
    op: Utf8Str
    value: ScenarioStepFailureScalar | None = None
    variable: Annotated[Utf8Str | None, OmitOnly] = None
    tolerance: FiniteNumber | None = None


class ScenarioStepComparedValueSummary(OpenContractModel):
    variable: Utf8Str
    value: ScenarioStepFailureScalar | None = None
    sample_ms: FiniteNumber | None = None


class ScenarioStepFailedConditionSummary(OpenContractModel):
    variable: Utf8Str
    expected: list[ScenarioStepExpectedComparisonSummary]
    actual: ScenarioStepFailureScalar | None = None
    sample_ms: FiniteNumber | None = None
    compared: Annotated[list[ScenarioStepComparedValueSummary] | None, OmitOnly] = None
    expected_availability: Annotated[Utf8Str | None, OmitOnly] = None
    actual_availability: Utf8Str | None = None
    availability_ms: FiniteNumber | None = None
    availability_since_ms: FiniteNumber | None = None
    availability_reason: Utf8Str | None = None
    expected_transition: Annotated[Utf8Str | None, OmitOnly] = None
    previous: ScenarioStepFailureScalar | None = None
    previous_sample_ms: FiniteNumber | None = None
    transition_reason: Utf8Str | None = None


class ScenarioStepFailedWriteSummary(OpenContractModel):
    variable: Utf8Str
    at_ms: FiniteNumber | None = None
    value: ScenarioStepFailureScalar | None = None
    applied: StrictBool | None = None
    reason: Utf8Str | None = None
    expected_apply_ms: FiniteNumber | None = None
    actual_apply_ms: FiniteNumber | None = None


class ScenarioStepFailureSummary(OpenContractModel):
    at_ms: FiniteNumber | None = None
    code: Utf8Str | None = None
    conditions: list[ScenarioStepFailedConditionSummary]
    writes: list[ScenarioStepFailedWriteSummary]


class ScenarioStepCanSignalEvidenceSummary(OpenContractModel):
    name: Utf8Str
    expected: Utf8Str
    actual: Utf8Str
    state: Utf8Str
    matched: StrictBool


class ScenarioStepCanEvidenceSummary(OpenContractModel):
    network: Utf8Str
    kind: Utf8Str
    message: Annotated[Utf8Str | None, OmitOnly] = None
    can_id: Annotated[NonNegInt | None, OmitOnly] = None
    extended: Annotated[StrictBool | None, OmitOnly] = None
    pgn: Annotated[NonNegInt | None, OmitOnly] = None
    sa: Annotated[NonNegInt | None, OmitOnly] = None
    da: Annotated[NonNegInt | None, OmitOnly] = None
    at_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    started_at_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    observable_at_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    ack_at_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    seq: Annotated[NonNegInt | None, OmitOnly] = None
    first_seq: Annotated[NonNegInt | None, OmitOnly] = None
    last_seq: Annotated[NonNegInt | None, OmitOnly] = None
    matched_count: NonNegInt
    signals: list[ScenarioStepCanSignalEvidenceSummary]


class ScenarioStepSummary(OpenContractModel):
    index: PosInt
    status: Utf8Str
    file: Utf8Str | None = None
    line: StrictInt | None = None
    failed_line: PosInt | None = None
    kind: Utf8Str | None = None
    name: Utf8Str | None = None
    text: Utf8Str | None = None
    start_ms: FiniteNumber | None = None
    at_ms: FiniteNumber | None = None
    end_ms: FiniteNumber | None = None
    code: Utf8Str | None = None
    message: Utf8Str | None = None
    call_stack: list[ScenarioCallFrame] | None = None
    failure: Annotated[ScenarioStepFailureSummary | None, OmitOnly] = None
    can_evidence: Annotated[ScenarioStepCanEvidenceSummary | None, OmitOnly] = None


class SessionScenarioSummary(ContractModel):
    file: NonEmptyUtf8Str
    name: Utf8Str | None
    case: Utf8Str | None = None
    params: list[CheckScenarioParam] | None = None
    status: Utf8Str | None
    step_count: NonNegInt | None
    over_at_ms: FiniteNumber | None
    steps: list[ScenarioStepSummary]
    steps_omitted: NonNegInt
    handed_over: StrictBool


class RegistrySummary(OpenContractModel):
    uri: StrictStr | None
    omitted_fields: list[StrictStr] | None = None


class TimeSummary(OpenContractModel):
    event: Literal["time"]
    seq: NonNegInt | None = None
    t_ms: NonNegInt | None = None
    sim_ms: StrictInt
    actual_speed: FiniteNumber | None = None
    late_steps: NonNegInt | None = None
    max_late_ms: NonNegInt | None = None
    slipped_ms: NonNegInt | None = None
    late_ms: NonNegInt | None = None
    omitted_fields: list[StrictStr] | None = None


class CommandSummary(OpenContractModel):
    seq: NonNegInt
    command: StrictStr | None = None
    source: StrictStr | None = None
    accepted: StrictBool
    message: StrictStr | None = None
    reason: StrictStr | None = None
    ms: PosInt | None = None
    at_ms: NonNegInt | None = None
    asked_run: StrictStr | None = None
    id: CommandId | None = None
    omitted_fields: list[StrictStr] | None = None


class LauncherAllowedItem(OpenContractModel):
    ok: StrictBool
    reason: StrictStr | None
    message: StrictStr | None
    caution: CautionInfo | None


class LauncherStateSummary(OpenContractModel):
    seq: NonNegInt
    rev: CommandId
    allowed: dict[StrictStr, LauncherAllowedItem]
    paused_at_ns: StrictInt | None = None
    time_epoch: OmitNonNegInt = None
    handed_over: StrictBool = False
    scenario_over_at_ms: NonNegInt | None = None


class ParticipantControlLink(OpenContractModel):
    state: StrictStr
    name: StrictStr | None = None
    variables: NonNegInt | None = None
    version: StrictInt | StrictStr | None = None


class ParticipantSummary(OpenContractModel):
    name: StrictStr
    state: OmitStr = None
    pid: StrictInt | None = None
    exit_code: StrictInt | None = None
    signal: StrictStr | StrictInt | None = None
    reason: StrictStr | None = None
    stop_requested: StrictBool | None = None
    control_link: ParticipantControlLink | None = None
    omitted_fields: list[StrictStr] | None = None


class ResultSummary(OpenContractModel):
    result: StrictStr
    ok: StrictBool
    end: StrictStr | None = None
    message: StrictStr | None = None
    timeline: StrictStr | None = None


class SessionIntentSummary(ContractModel):
    """Root-relative run intent suitable for re-submitting to `POST /api/run` with `session.file`."""

    variant: OmitNonEmptyStr = None
    disable: Annotated[UniqueNameList | None, OmitOnly] = None
    enable: Annotated[UniqueNameList | None, OmitOnly] = None
    manual: Annotated[UniqueNameList | None, OmitOnly] = None
    scenario: OmitNonEmptyStr = None
    case: OmitNonEmptyUtf8Str = None
    after_scenario: OmitAfterScenario = None
    record: Annotated[list[NonEmptyUtf8Str] | None, OmitOnly] = None
    record_after_fail_ms: OmitRecordAfterFailMs = None
    record_events: OmitOptionalBool = None
    record_can: OmitOptionalBool = None
    can_max_bytes: OmitCanMaxBytes = None
    params: Annotated[dict[StrictStr, ParamScalar] | None, OmitOnly] = None
    strict: OmitOptionalBool = None
    connect: Annotated[dict[NonEmptyStr, ConnectRequestValue] | None, OmitOnly] = None
    time_policy: OmitNonEmptyStr = None
    speed: OmitSpeedValue = None
    start_paused: OmitOptionalBool = None
    stop_at_ms: OmitStepMs = None
    late_tolerance_ms: OmitAtMs = None

    @field_validator("disable", "enable", "manual")
    @classmethod
    def _unique_participants(cls, value: list[str] | None, info: ValidationInfo) -> list[str] | None:
        return _check_unique_names(info.field_name or "list", value)


class SessionWsSummary(ContractModel):
    """Session summary in WS `session` frames (omits `variables`)."""

    id: NonEmptyStr
    run_t0_ms: NonNegInt | None
    file: NonEmptyStr
    speed: SpeedValue | None
    started_at: NonEmptyStr
    ended_at: StrictStr | None
    state: Literal["running", "ended"]
    launcher: SessionLauncherSummary
    stop: Literal["none", "requested", "forced"]
    phase: StrictStr | None
    last_seq: NonNegInt | None
    last_t_ms: NonNegInt | None
    time: TimeSummary | None
    check: CheckObject | None
    registry: RegistrySummary | None
    participants: list[ParticipantSummary]
    participants_omitted: NonNegInt
    findings: list[FindingSummary]
    findings_omitted: NonNegInt
    last_command: CommandSummary | None
    launcher_state: LauncherStateSummary | None
    allowed: ServerAllowed
    result: ResultSummary | None
    log: dict[StrictStr, LogSourceStats]
    problems: list[SessionProblem]
    problems_omitted: NonNegInt
    scenario: SessionScenarioSummary | None
    timeline_url: Utf8Str | None
    stop_at_ms: StepMs | None = None
    intent: SessionIntentSummary
    can: CanSummary


class SessionSummary(SessionWsSummary):
    """Full session summary in `GET /api/session` and WS `hello` (includes `variables`)."""

    variables: VariablesSummary


class RetainedTimelineSummary(ContractModel):
    """Metadata for one retained timeline file held by the GUI server."""

    run_id: NonEmptyStr
    timeline_url: NonEmptyStr
    file: NonEmptyUtf8Str
    variant: Utf8Str | None = None
    scenario: Utf8Str | None = None
    scenario_name: Utf8Str | None = None
    case: Utf8Str | None = None
    params: dict[Utf8Str, Utf8ParamScalar] | None = None
    status: Literal["passed", "failed", "ended"]
    started_at: NonEmptyStr
    ended_at: NonEmptyStr
    ended_sim_ms: AtMs | None = None
    has_can_log: StrictBool


class SessionResponse(ContractModel):
    instance: NonEmptyStr
    session: SessionSummary | None
    allowed: ServerAllowed
    runtime: RuntimeStatus
    timelines: list[RetainedTimelineSummary] = Field(default_factory=list)
