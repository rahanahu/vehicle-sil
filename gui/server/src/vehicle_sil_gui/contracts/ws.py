"""WebSocket client/server frame contracts and CLI `--json` readiness message."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, TypeAdapter, ValidationInfo, field_validator

from .base import (
    CanFrameTuple,
    CommandId,
    ContractModel,
    DEFAULT_PERIOD_MS_MAX,
    DEFAULT_PERIOD_MS_MIN,
    DEFAULT_WATCH_VARIABLES,
    ExactLiteral7,
    ExactLiteralFalse,
    FiniteFloat,
    NonEmptyStr,
    NonNegInt,
    OmitNonEmptyStr,
    OmitNonNegInt,
    OmitOnly,
    OmitOptionalBool,
    OmitPosInt,
    PosInt,
    RuntimeStatus,
    ServerAllowed,
    WatchVariableRef,
    _OmitOnlyMixin,
)
from .events import LauncherEventPayload
from .session import (
    CanDropCounts,
    CanMonitorMeta,
    CanMonitorSummary,
    CanSummary,
    OperationRecord,
    RetainedTimelineSummary,
    SessionSummary,
    SessionWsSummary,
    VariablesSummary,
)


# ------------------------------------------------------------ WebSocket Client -> Server (5 frames)


class WsAuthMessage(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    type: Literal["auth"]
    token: StrictStr
    instance: NonEmptyStr | None = None
    run_id: NonEmptyStr | None = None
    after_stream_seq: NonNegInt | None = None


class WatchPayload(_OmitOnlyMixin):
    model_config = ConfigDict(extra="ignore", strict=True)
    id: CommandId
    variables: Literal["all"] | list[WatchVariableRef]
    period_ms: OmitPosInt = None

    @field_validator("period_ms")
    @classmethod
    def _check_period_bounds(cls, value: int | None, info: ValidationInfo) -> int | None:
        if value is None:
            return None
        limits = info.context.get("limits") if isinstance(info.context, dict) else None
        lo = getattr(limits, "period_ms_min", DEFAULT_PERIOD_MS_MIN)
        hi = getattr(limits, "period_ms_max", DEFAULT_PERIOD_MS_MAX)
        if not lo <= value <= hi:
            raise ValueError(f"period_ms must be a whole number of milliseconds from {lo} to {hi}")
        return value

    @field_validator("variables")
    @classmethod
    def _check_watch_limit(
        cls,
        value: Literal["all"] | list[WatchVariableRef],
        info: ValidationInfo,
    ) -> Literal["all"] | list[WatchVariableRef]:
        if isinstance(value, list):
            limits = info.context.get("limits") if isinstance(info.context, dict) else None
            max_vars = getattr(limits, "watch_variables", DEFAULT_WATCH_VARIABLES)
            if len(value) > max_vars:
                raise ValueError(
                    f'a watch names at most {max_vars} variables (this one {len(value)}): watch "all", or use more watches'
                )
        return value


class WsWatchMessage(WatchPayload):
    type: Literal["watch"]


class WsUnwatchMessage(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    type: Literal["unwatch"]
    id: CommandId


class WatchCanPayload(_OmitOnlyMixin):
    model_config = ConfigDict(extra="ignore", strict=True)
    run_id: NonEmptyStr | None = None
    after_seq: OmitNonNegInt = None
    period_ms: OmitPosInt = None


class WsWatchCanMessage(WatchCanPayload):
    type: Literal["watch_can"]


class WsUnwatchCanMessage(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    type: Literal["unwatch_can"]


WsClientMessage = Annotated[
    Union[WsAuthMessage, WsWatchMessage, WsUnwatchMessage, WsWatchCanMessage, WsUnwatchCanMessage],
    Field(discriminator="type"),
]


# ------------------------------------------------------------ WebSocket Server -> Client (15 frames)


class ReplayInfo(ContractModel):
    after_stream_seq: NonNegInt | None


class WsHelloMessage(ContractModel):
    type: Literal["hello"]
    vehicle_sil_gui: ExactLiteral7
    version: NonEmptyStr
    instance: NonEmptyStr
    stream_seq: NonNegInt
    session: SessionSummary | None
    allowed: ServerAllowed
    replay: ReplayInfo | None
    runtime: RuntimeStatus
    can_monitor: CanMonitorSummary | None = None
    timelines: list[RetainedTimelineSummary] = Field(default_factory=list)
    features: list[NonEmptyStr] = Field(default_factory=list)


class WsSyncedMessage(ContractModel):
    type: Literal["synced"]
    stream_seq: NonNegInt
    run_id: StrictStr | None
    last_seq: NonNegInt | None


class WsSessionMessage(ContractModel):
    type: Literal["session"]
    stream_seq: NonNegInt
    session: SessionWsSummary
    timelines: Annotated[list[RetainedTimelineSummary] | None, OmitOnly] = None


class WsEventMessage(ContractModel):
    type: Literal["event"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr
    event: LauncherEventPayload


class WsAllowedMessage(ContractModel):
    type: Literal["allowed"]
    stream_seq: NonNegInt
    run_id: StrictStr | None
    allowed: ServerAllowed


class WsRuntimeMessage(ContractModel):
    type: Literal["runtime"]
    stream_seq: NonNegInt
    runtime: RuntimeStatus


class WsVariablesMessage(ContractModel):
    type: Literal["variables"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr
    variables: VariablesSummary


class PeerValuesSnapshot(ContractModel):
    sample_connection_id: NonNegInt | None = None
    sample_ms: StrictInt
    values: dict[StrictStr, StrictBool | StrictInt | FiniteFloat | None]
    sample_ns: StrictInt | None = None
    sample_seq: PosInt | None = None


class WsValuesMessage(ContractModel):
    type: Literal["values"]
    watch_id: CommandId
    run_id: NonEmptyStr
    sim_ms: StrictInt | None
    sim_ns: StrictInt | None = None
    time_epoch: NonNegInt | None = None
    paused: StrictBool
    holding: OmitOptionalBool = None
    peers: dict[StrictStr, PeerValuesSnapshot]


class WsOperationMessage(OperationRecord):
    type: Literal["operation"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr


class WsAvailabilityMessage(ContractModel):
    type: Literal["availability"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr
    peers: dict[StrictStr, dict[StrictStr, Literal["active", "inactive", "unknown"]]] = Field(min_length=1)


class WsDroppedMessage(ContractModel):
    type: Literal["dropped"]
    run_id: StrictStr | None
    reason: Literal["not-kept", "slow-client"]
    log: dict[StrictStr, NonNegInt]
    at_least: list[StrictStr]
    events: NonNegInt


class WsResyncMessage(ContractModel):
    type: Literal["resync"]
    reason: NonEmptyStr
    message: NonEmptyStr


class WsErrorMessage(ContractModel):
    type: Literal["error"]
    stream_seq: OmitNonNegInt = None
    run_id: StrictStr | None
    code: NonEmptyStr
    message: StrictStr
    detail: Any


class WsCanStatusMessage(ContractModel):
    type: Literal["can_status"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr
    can: CanSummary
    monitor: CanMonitorMeta | None = None


class WsCanFramesMessage(ContractModel):
    type: Literal["can_frames"]
    run_id: NonEmptyStr
    networks: list[StrictStr]
    frames: list[CanFrameTuple]
    dropped: CanDropCounts
    client_dropped: NonNegInt
    kept_frames: NonNegInt
    oldest_seq: PosInt | None
    latest_seq: NonNegInt
    has_more: StrictBool


WsServerMessage = Annotated[
    Union[
        WsHelloMessage,
        WsSyncedMessage,
        WsSessionMessage,
        WsEventMessage,
        WsAllowedMessage,
        WsRuntimeMessage,
        WsVariablesMessage,
        WsValuesMessage,
        WsOperationMessage,
        WsAvailabilityMessage,
        WsDroppedMessage,
        WsResyncMessage,
        WsErrorMessage,
        WsCanStatusMessage,
        WsCanFramesMessage,
    ],
    Field(discriminator="type"),
]
WS_SERVER_MESSAGE_ADAPTER: TypeAdapter[WsServerMessage] = TypeAdapter(WsServerMessage)
WS_CLIENT_MESSAGE_ADAPTER: TypeAdapter[WsClientMessage] = TypeAdapter(WsClientMessage)


# ------------------------------------------------------------ CLI `--json` readiness message


class CliReadyMessage(ContractModel):
    vehicle_sil_gui: ExactLiteral7
    url: NonEmptyStr
    port: Annotated[StrictInt, Field(ge=1, le=65535)]
    pid: Annotated[StrictInt, Field(ge=1)]
    instance: NonEmptyStr
    dev_url: OmitNonEmptyStr = None
    auth: Annotated[ExactLiteralFalse | None, OmitOnly] = None
