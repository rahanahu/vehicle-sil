"""HTTP request models and `POST /api/time` command contracts."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Annotated, Any, Literal, Union

from pydantic import Field, StrictStr, TypeAdapter, ValidationError, ValidationInfo, field_validator, model_validator

from .base import (
    AtMs,
    ContractModel,
    DEFAULT_WRITES_PER_REQUEST,
    ExactLiteral1,
    LatePolicy,
    NonEmptyStr,
    NonEmptyUtf8Str,
    OmitAfterScenario,
    OmitAtMs,
    OmitBool,
    OmitCanMaxBytes,
    OmitCommandId,
    OmitNonEmptyStr,
    OmitNonEmptyUtf8Str,
    OmitOnly,
    OmitOptionalBool,
    OmitRecordAfterFailMs,
    OmitSpeedValue,
    OmitStepMs,
    OmitStr,
    ParamScalar,
    RunTarget,
    SpeedValue,
    StampStr,
    StepMs,
    TIME_COMMANDS,
    UniqueNameList,
    Utf8Str,
    _check_unique_names,
)
from .errors import format_validation_error


# ------------------------------------------------------------ POST /api/time contracts


class PauseCommand(ContractModel):
    command: Literal["pause"]
    id: OmitCommandId = None


class ResumeCommand(ContractModel):
    command: Literal["resume"]
    id: OmitCommandId = None


class StepCommand(ContractModel):
    command: Literal["step"]
    ms: StepMs
    id: OmitCommandId = None


class RunUntilCommand(ContractModel):
    command: Literal["run_until"]
    at_ms: AtMs
    id: OmitCommandId = None


class SpeedCommand(ContractModel):
    command: Literal["speed"]
    value: SpeedValue
    id: OmitCommandId = None


TimeCommand = Annotated[
    Union[PauseCommand, ResumeCommand, StepCommand, RunUntilCommand, SpeedCommand],
    Field(discriminator="command"),
]


class _TimeTargetMixin(RunTarget):
    def to_launcher_command(self) -> dict[str, Any]:
        data = self.model_dump(exclude={"run_id", "instance"}, exclude_none=True)
        if data["command"] == "speed" and data["value"] != "max":
            data["value"] = float(data["value"])
        return data


class PauseCommandRequest(_TimeTargetMixin, PauseCommand):
    pass


class ResumeCommandRequest(_TimeTargetMixin, ResumeCommand):
    pass


class StepCommandRequest(_TimeTargetMixin, StepCommand):
    pass


class RunUntilCommandRequest(_TimeTargetMixin, RunUntilCommand):
    pass


class SpeedCommandRequest(_TimeTargetMixin, SpeedCommand):
    pass


TimeCommandRequest = Annotated[
    Union[
        PauseCommandRequest,
        ResumeCommandRequest,
        StepCommandRequest,
        RunUntilCommandRequest,
        SpeedCommandRequest,
    ],
    Field(discriminator="command"),
]
TIME_COMMAND_REQUEST_ADAPTER: TypeAdapter[TimeCommandRequest] = TypeAdapter(TimeCommandRequest)


class TimeCommandAck(ContractModel):
    run_id: NonEmptyStr
    command: TimeCommand


def parse_time_command_request(body: Mapping[str, Any]) -> tuple[dict[str, Any], str, str]:
    """Validates `POST /api/time` body, returning `(normalized_command, run_id, instance)` or raising ValueError."""
    if not isinstance(body, Mapping):
        raise ValueError("the body must be a JSON object")
    if body.get("command") not in TIME_COMMANDS:
        raise ValueError(
            f"command must be one of {', '.join(TIME_COMMANDS)} (to stop, use POST api/stop-session)"
        )
    try:
        req = TIME_COMMAND_REQUEST_ADAPTER.validate_python(body)
    except ValidationError as exc:
        _, message = format_validation_error(exc)
        raise ValueError(message) from None
    return req.to_launcher_command(), req.run_id, req.instance


# ------------------------------------------------------------ HTTP Request Models (23 endpoints)


class ConfigSaveRequest(ContractModel):
    file: NonEmptyStr
    text: Utf8Str
    stamp: StampStr | None


class PrepareRequest(ContractModel):
    file: NonEmptyStr
    variant: OmitNonEmptyStr = None
    disable: Annotated[UniqueNameList | None, OmitOnly] = None
    enable: Annotated[UniqueNameList | None, OmitOnly] = None
    manual: Annotated[UniqueNameList | None, OmitOnly] = None

    @field_validator("disable", "enable", "manual")
    @classmethod
    def _unique_participants(cls, value: list[str] | None, info: ValidationInfo) -> list[str] | None:
        return _check_unique_names(info.field_name or "list", value)


class RunRequest(PrepareRequest):
    schema_uri: OmitStr = Field(default=None, alias="$schema")
    vehicle_sil_run_request: Annotated[ExactLiteral1 | None, OmitOnly] = None
    scenario: OmitStr = None
    case: OmitNonEmptyUtf8Str = None
    after_scenario: OmitAfterScenario = None
    record: Annotated[list[NonEmptyUtf8Str] | None, OmitOnly] = None
    record_after_fail_ms: OmitRecordAfterFailMs = None
    record_events: OmitOptionalBool = None
    record_can: OmitOptionalBool = None
    can_max_bytes: OmitCanMaxBytes = None
    params: Annotated[dict[StrictStr, ParamScalar] | None, OmitOnly] = None
    strict: OmitBool = False
    connect: Annotated[dict[NonEmptyStr, StrictStr] | None, OmitOnly] = None
    time_policy: OmitNonEmptyStr = None
    speed: OmitSpeedValue = None
    start_paused: OmitBool = False
    stop_at_ms: OmitStepMs = None
    late_tolerance_ms: OmitAtMs = None

    @model_validator(mode="after")
    def _check_can_max_bytes_requires_record_can(self) -> RunRequest:
        if self.can_max_bytes is not None and not self.record_can:
            raise ValueError("can_max_bytes requires record_can: true")
        return self


CheckFileRequest = RunRequest


class CheckTextRequest(ContractModel):
    file: NonEmptyStr
    schema_uri: OmitStr = Field(default=None, alias="$schema")
    vehicle_sil_run_request: Annotated[ExactLiteral1 | None, OmitOnly] = None
    variant: OmitNonEmptyStr = None
    strict: OmitBool = False
    text: Utf8Str


CheckRequest = CheckTextRequest | CheckFileRequest


class DescribeRequest(ContractModel):
    file: NonEmptyStr
    variant: OmitNonEmptyStr = None


class ConnectionsRequest(ContractModel):
    file: NonEmptyStr
    network: NonEmptyStr


class StopSessionRequest(ContractModel):
    force: OmitBool = False
    run_id: NonEmptyStr
    instance: NonEmptyStr


PeerWritesMap = Annotated[dict[StrictStr, Any], Field(json_schema_extra={"minProperties": 1})]


class WritePayload(ContractModel):
    writes: Annotated[dict[StrictStr, PeerWritesMap], Field(json_schema_extra={"minProperties": 1})]
    at_ms: AtMs | None = None
    late: Annotated[LatePolicy, OmitOnly] = "reject"

    @field_validator("writes")
    @classmethod
    def _check_writes_non_empty(
        cls,
        value: dict[str, dict[str, Any]],
        info: ValidationInfo,
    ) -> dict[str, dict[str, Any]]:
        if not value or not all(v for v in value.values()):
            raise ValueError(
                'writes must be {"<peer>": {"<variable>": <value>}} with at least one variable for each peer named'
            )
        count = sum(len(v) for v in value.values())
        limits = info.context.get("limits") if isinstance(info.context, dict) else None
        max_writes = getattr(limits, "writes_per_request", DEFAULT_WRITES_PER_REQUEST)
        if count > max_writes:
            raise ValueError(
                f"one request writes at most {max_writes} variables (this one {count}): send more requests"
            )
        return value


class WriteRequest(WritePayload):
    run_id: NonEmptyStr
    instance: NonEmptyStr


def _has_control_char(value: str) -> bool:
    return any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)


class CanMonitorStartRequest(ContractModel):
    registry_uri: NonEmptyStr
    networks: Annotated[
        list[NonEmptyStr],
        Field(min_length=1, max_length=32, json_schema_extra={"uniqueItems": True}),
    ]
    participant_name: OmitNonEmptyStr = None

    @field_validator("networks")
    @classmethod
    def _check_networks(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("networks names a network twice")
        for net in value:
            if not net.strip() or _has_control_char(net):
                raise ValueError("networks entries must be non-empty strings without control characters")
            if net.lstrip().startswith("-"):
                raise ValueError("networks entries must not start with '-'")
        return value

    @field_validator("participant_name")
    @classmethod
    def _check_participant_name(cls, value: str | None) -> str | None:
        if value is not None:
            if not value.strip() or _has_control_char(value):
                raise ValueError("participant_name must be a non-empty string without control characters")
            if value.lstrip().startswith("-"):
                raise ValueError("participant_name must not start with '-'")
        return value


class CanMonitorStopRequest(ContractModel):
    pass
