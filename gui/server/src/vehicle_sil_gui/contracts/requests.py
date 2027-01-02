"""HTTP request models and `POST /api/time` command contracts."""

from __future__ import annotations

import ipaddress
from collections.abc import Mapping
from typing import Annotated, Any, Literal, Union

from pydantic import Field, StrictBool, StrictInt, StrictStr, TypeAdapter, ValidationError, ValidationInfo, field_validator, model_validator

from .base import (
    AtMs,
    CanId,
    CommandId,
    ContractModel,
    DEFAULT_WRITES_PER_REQUEST,
    ExactFiniteFloat,
    ExactLiteral1,
    FiniteFloat,
    FiniteNumber,
    INITIAL_INPUTS_MAX_ENTRIES,
    InitialInputValue,
    LatePolicy,
    NonEmptyStr,
    NonEmptyUtf8Str,
    NonNegInt,
    OmitAfterScenario,
    OmitAtMs,
    OmitBool,
    OmitCanMaxBytes,
    OmitCommandId,
    OmitNonEmptyStr,
    OmitNonEmptyUtf8Str,
    OmitNonNegInt,
    OmitOnly,
    OmitOptionalBool,
    OmitPosInt,
    OmitRecordAfterFailMs,
    OmitSpeedValue,
    OmitStepMs,
    OmitStr,
    OperationSeq,
    PEER_NAME_MAX_BYTES,
    ParamScalar,
    PosInt,
    RunTarget,
    SignedInt64,
    SpeedValue,
    StampStr,
    StepMs,
    TIME_COMMANDS,
    UINT32_MAX,
    UINT64_MAX,
    UniqueNameList,
    Utf8Str,
    _check_unique_names,
)
from .connect import ConnectRequestValue
from .errors import format_validation_error
from .responses import CanJ1939MessageStatus, CanJ1939Transport


# ------------------------------------------------------------ POST /api/time contracts


TIME_WAIT_TIMEOUT_MS_DEFAULT: int = 5_000
TIME_WAIT_TIMEOUT_MS_MAX: int = 60_000
TimeWaitTimeoutMs = Annotated[StrictInt, Field(ge=1, le=TIME_WAIT_TIMEOUT_MS_MAX)]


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
    if_time_epoch: OmitNonNegInt = None


class RunUntilCommand(ContractModel):
    command: Literal["run_until"]
    at_ms: AtMs
    id: OmitCommandId = None
    if_time_epoch: OmitNonNegInt = None


class SpeedCommand(ContractModel):
    command: Literal["speed"]
    value: SpeedValue
    id: OmitCommandId = None


TimeCommand = Annotated[
    Union[PauseCommand, ResumeCommand, StepCommand, RunUntilCommand, SpeedCommand],
    Field(discriminator="command"),
]


class _TimeTargetMixin(RunTarget):
    wait: OmitBool = False
    wait_timeout_ms: Annotated[TimeWaitTimeoutMs | None, OmitOnly] = None

    @model_validator(mode="after")
    def _check_wait_timeout_requires_wait(self) -> _TimeTargetMixin:
        if self.wait_timeout_ms is not None and not self.wait:
            raise ValueError("wait_timeout_ms requires wait: true")
        return self

    def to_launcher_command(self) -> dict[str, Any]:
        data = self.model_dump(exclude={"run_id", "instance", "wait", "wait_timeout_ms"}, exclude_none=True)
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


class TimeCommandDecision(ContractModel):
    accepted: StrictBool
    command: NonEmptyStr
    id: CommandId | None = None
    seq: NonNegInt | None = None
    reason: StrictStr | None = None
    message: StrictStr | None = None
    ms: OmitPosInt = None
    at_ms: OmitNonNegInt = None
    time_epoch: OmitNonNegInt = None


class TimeCommandAck(ContractModel):
    run_id: NonEmptyStr
    command: TimeCommand
    decision: Annotated[TimeCommandDecision | None, OmitOnly] = None


def parse_time_command_request_with_options(
    body: Mapping[str, Any],
) -> tuple[dict[str, Any], str, str, bool, int | None]:
    """Validates `POST /api/time` body, returning `(normalized_command, run_id, instance, wait, wait_timeout_ms)`."""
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
    return req.to_launcher_command(), req.run_id, req.instance, bool(req.wait), req.wait_timeout_ms


def parse_time_command_request(body: Mapping[str, Any]) -> tuple[dict[str, Any], str, str]:
    """Validates `POST /api/time` body, returning `(normalized_command, run_id, instance)` or raising ValueError."""
    cmd, run_id, inst, _, _ = parse_time_command_request_with_options(body)
    return cmd, run_id, inst


# ------------------------------------------------------------ HTTP Request Models


class ConfigSaveRequest(ContractModel):
    file: NonEmptyStr
    text: Utf8Str
    stamp: StampStr | None


class ScenarioSaveRequest(ContractModel):
    file: NonEmptyStr
    text: Utf8Str
    overwrite: OmitBool = False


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


class CheckFileRequest(PrepareRequest):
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
    connect: Annotated[dict[NonEmptyStr, ConnectRequestValue] | None, OmitOnly] = None
    time_policy: OmitNonEmptyStr = None
    speed: OmitSpeedValue = None
    start_paused: OmitBool = False
    stop_at_ms: OmitStepMs = None
    late_tolerance_ms: OmitAtMs = None

    @model_validator(mode="after")
    def _check_can_max_bytes_requires_record_can(self) -> CheckFileRequest:
        if self.can_max_bytes is not None and not self.record_can:
            raise ValueError("can_max_bytes requires record_can: true")
        return self


class RunStartCondition(ContractModel):
    instance: NonEmptyStr
    run_id: NonEmptyStr | None


def _validate_single_line_utf8_name(value: str, label: str) -> str:
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        raise ValueError(f"{label} must be UTF-8 text on one line without control characters")
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"{label} must be valid UTF-8 (no lone surrogates)") from None
    if len(encoded) > PEER_NAME_MAX_BYTES:
        raise ValueError(f"{label} exceeds {PEER_NAME_MAX_BYTES} bytes")
    return value


XlUint32 = Annotated[StrictInt, Field(ge=0, le=UINT32_MAX)]
XlExpectationValue = Annotated[list[XlUint32], Field(min_length=4, max_length=4)]
ExpectXlMap = Annotated[dict[NonEmptyStr, XlExpectationValue], Field(min_length=1)]


class RunRequest(CheckFileRequest):
    reset_from_current: OmitBool = False
    requires_step0: OmitBool = False
    if_current: Annotated[RunStartCondition | None, OmitOnly] = None
    peer: OmitNonEmptyStr = None
    initial_inputs: Annotated[dict[NonEmptyStr, InitialInputValue] | None, OmitOnly] = None
    expect_xl: Annotated[ExpectXlMap | None, OmitOnly] = None

    @field_validator("peer")
    @classmethod
    def _check_peer_name(cls, value: str | None) -> str | None:
        if value is not None:
            _validate_single_line_utf8_name(value, "peer")
        return value

    @field_validator("initial_inputs")
    @classmethod
    def _check_initial_inputs(
        cls,
        value: dict[str, bool | int | float] | None,
    ) -> dict[str, bool | int | float] | None:
        if value is None:
            return None
        if len(value) > INITIAL_INPUTS_MAX_ENTRIES:
            raise ValueError(
                f"initial_inputs supports at most {INITIAL_INPUTS_MAX_ENTRIES} entries (got {len(value)})"
            )
        for key in value:
            _validate_single_line_utf8_name(key, "initial_inputs key")
        return value

    @model_validator(mode="after")
    def _check_initial_inputs_requires_peer(self) -> RunRequest:
        if self.initial_inputs is not None and self.peer is None:
            raise ValueError("initial_inputs requires peer")
        return self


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
WriteConnectionId = Annotated[StrictInt, Field(ge=1, le=UINT64_MAX)]


class WriteTargetRef(ContractModel):
    incarnation: NonEmptyStr
    connection_id: WriteConnectionId


class WritePayload(ContractModel):
    writes: Annotated[dict[StrictStr, PeerWritesMap], Field(json_schema_extra={"minProperties": 1})]
    targets: Annotated[dict[StrictStr, WriteTargetRef], Field(json_schema_extra={"minProperties": 1})]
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

    @model_validator(mode="after")
    def _check_targets_match_writes(self) -> WritePayload:
        if set(self.targets.keys()) != set(self.writes.keys()):
            raise ValueError("targets must provide an incarnation and connection_id for every peer in writes")
        return self


class WriteRequest(WritePayload):
    run_id: NonEmptyStr
    instance: NonEmptyStr


PEER_CONTROL_TIMEOUT_MS_DEFAULT: int = 60_000
PEER_CONTROL_TIMEOUT_MS_MAX: int = 120_000
PeerControlTimeoutMs = Annotated[StrictInt, Field(ge=1, le=PEER_CONTROL_TIMEOUT_MS_MAX)]
PeerStartInputValue = StrictBool | SignedInt64 | ExactFiniteFloat | NonEmptyStr


class PeerDefinitionsRequest(ContractModel):
    instance: NonEmptyStr


class PeerPrepareRequest(PeerDefinitionsRequest):
    definition_id: NonEmptyStr
    sha256: StampStr


class PeerAttachRequest(PeerDefinitionsRequest):
    selection_id: NonEmptyStr
    assignments: Annotated[dict[NonEmptyStr, NonEmptyStr], Field(min_length=1)]


class PeerStartRequest(ContractModel):
    instance: NonEmptyStr
    peer: NonEmptyStr
    keep_inputs: Annotated[Literal["all"] | UniqueNameList | None, OmitOnly] = None
    reset_inputs: Annotated[UniqueNameList | None, OmitOnly] = None
    initial_inputs: Annotated[dict[NonEmptyStr, PeerStartInputValue] | None, OmitOnly] = None
    timeout_ms: Annotated[PeerControlTimeoutMs | None, OmitOnly] = None

    @field_validator("peer")
    @classmethod
    def _check_peer(cls, value: str) -> str:
        return _validate_single_line_utf8_name(value, "peer")

    @field_validator("keep_inputs")
    @classmethod
    def _check_keep_inputs(cls, value: Literal["all"] | list[str] | None) -> Literal["all"] | list[str] | None:
        if isinstance(value, list):
            if len(set(value)) != len(value):
                raise ValueError("keep_inputs names a variable twice")
            for name in value:
                _validate_single_line_utf8_name(name, "keep_inputs entry")
        return value

    @field_validator("reset_inputs")
    @classmethod
    def _check_reset_inputs(cls, value: list[str] | None) -> list[str] | None:
        if value is not None:
            if len(set(value)) != len(value):
                raise ValueError("reset_inputs names a variable twice")
            for name in value:
                _validate_single_line_utf8_name(name, "reset_inputs entry")
        return value

    @field_validator("initial_inputs")
    @classmethod
    def _check_initial_inputs(
        cls,
        value: dict[str, bool | int | float | str] | None,
    ) -> dict[str, bool | int | float | str] | None:
        if value is None:
            return None
        if len(value) > INITIAL_INPUTS_MAX_ENTRIES:
            raise ValueError(
                f"initial_inputs supports at most {INITIAL_INPUTS_MAX_ENTRIES} entries (got {len(value)})"
            )
        for key in value:
            _validate_single_line_utf8_name(key, "initial_inputs key")
        return value

    @model_validator(mode="after")
    def _check_input_overlaps(self) -> PeerStartRequest:
        reset_set = set(self.reset_inputs or ())
        if not reset_set:
            return self
        if self.initial_inputs:
            overlap = sorted(reset_set & set(self.initial_inputs))
            if overlap:
                names = ", ".join(repr(k) for k in overlap)
                raise ValueError(f"reset_inputs and initial_inputs cannot both name {names}")
        if isinstance(self.keep_inputs, list):
            overlap = sorted(reset_set & set(self.keep_inputs))
            if overlap:
                names = ", ".join(repr(k) for k in overlap)
                raise ValueError(f"reset_inputs and keep_inputs cannot both name {names}")
        return self


class PeerStopTarget(ContractModel):
    peer: NonEmptyStr
    incarnation: NonEmptyStr
    connection_id: WriteConnectionId

    @field_validator("peer")
    @classmethod
    def _check_target_peer(cls, value: str) -> str:
        return _validate_single_line_utf8_name(value, "target.peer")

    @field_validator("incarnation")
    @classmethod
    def _check_target_incarnation(cls, value: str) -> str:
        return _validate_single_line_utf8_name(value, "target.incarnation")


class PeerStopRequest(ContractModel):
    instance: NonEmptyStr
    target: PeerStopTarget
    timeout_ms: Annotated[PeerControlTimeoutMs | None, OmitOnly] = None


STEP_AND_READ_TIMEOUT_MS_DEFAULT: int = 10_000
STEP_AND_READ_TIMEOUT_MS_MAX: int = 60_000
StepTimeoutMs = Annotated[StrictInt, Field(ge=1, le=STEP_AND_READ_TIMEOUT_MS_MAX)]


class VariableRefInput(ContractModel):
    peer: NonEmptyStr
    name: NonEmptyStr


class StepAndReadRequest(ContractModel):
    instance: NonEmptyStr
    step_ms: StepMs | None = None
    run_until_ms: AtMs | None = None
    writes: dict[StrictStr, dict[StrictStr, Any]] | None = None
    targets: dict[StrictStr, WriteTargetRef] | None = None
    at_ms: AtMs | None = None
    late: Annotated[LatePolicy, OmitOnly] = "reject"
    read: dict[NonEmptyStr, NonEmptyStr | VariableRefInput] | None = None
    staged_operation_seq: OperationSeq | None = None
    timeout_ms: Annotated[StepTimeoutMs, OmitOnly] = STEP_AND_READ_TIMEOUT_MS_DEFAULT

    @field_validator("writes")
    @classmethod
    def _check_step_writes(
        cls,
        value: dict[str, dict[str, Any]] | None,
        info: ValidationInfo,
    ) -> dict[str, dict[str, Any]] | None:
        if not value:
            return value
        for peer, vars_map in value.items():
            if not peer or not vars_map or not all(isinstance(k, str) and k for k in vars_map):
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

    @field_validator("read")
    @classmethod
    def _check_read_refs(
        cls,
        value: dict[str, str | VariableRefInput] | None,
    ) -> dict[str, str | VariableRefInput] | None:
        if not value:
            return value
        for alias, ref in value.items():
            if isinstance(ref, VariableRefInput):
                continue
            peer, sep, var = ref.partition(".")
            if not (peer and sep and var):
                raise ValueError(
                    f"read[{alias!r}] must be '<peer>.<variable>' or {{peer, name}}, got {ref!r}"
                )
        return value

    @model_validator(mode="after")
    def _check_step_and_read_constraints(self) -> StepAndReadRequest:
        if (self.step_ms is not None) == (self.run_until_ms is not None):
            raise ValueError("specify exactly one of 'step_ms' or 'run_until_ms'")
        if self.at_ms is not None and not self.writes:
            raise ValueError("at_ms requires non-empty writes")
        if self.writes:
            if not self.targets or set(self.targets.keys()) != set(self.writes.keys()):
                raise ValueError("targets must provide an incarnation and connection_id for every peer in writes")
        elif self.targets is not None:
            raise ValueError("targets requires non-empty writes")
        return self


def _has_control_char(value: str) -> bool:
    return any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)


def _is_canonical_ipv4_loopback(host: str) -> bool:
    parts = host.split(".")
    if len(parts) != 4:
        return False
    octets: list[int] = []
    for part in parts:
        if not part or len(part) > 3 or not part.isascii() or not part.isdigit():
            return False
        if len(part) > 1 and part[0] == "0":
            return False
        val = int(part)
        if val > 255:
            return False
        octets.append(val)
    return octets[0] == 127


def _is_valid_loopback_silkit_uri(uri: str) -> bool:
    if not uri.startswith("silkit://"):
        return False
    rest = uri[len("silkit://") :]
    if not rest or any(ord(c) <= 0x20 or ord(c) == 0x7F or c in "/?#@%" for c in rest):
        return False
    if rest.startswith("["):
        close = rest.find("]")
        if close <= 1 or close + 2 > len(rest) or rest[close + 1] != ":":
            return False
        host = rest[1:close]
        port_part = rest[close + 2 :]
        try:
            addr6 = ipaddress.IPv6Address(host)
            mapped = addr6.ipv4_mapped
            if not (addr6.is_loopback or (mapped is not None and mapped.is_loopback)):
                return False
        except ValueError:
            return False
    else:
        colon = rest.find(":")
        if colon <= 0 or rest.find(":", colon + 1) != -1:
            return False
        host = rest[:colon]
        if "[" in host or "]" in host:
            return False
        port_part = rest[colon + 1 :]
        trimmed = host[:-1] if host.endswith(".") else host
        if trimmed.lower() != "localhost" and not _is_canonical_ipv4_loopback(host):
            return False
    if not port_part or port_part[0] == "0" or not port_part.isascii() or not port_part.isdigit():
        return False
    return 1 <= int(port_part) <= 65535


def normalize_loopback_registry_uri(uri: str) -> str:
    """Normalizes loopback shorthands (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, `:<port>`) to `silkit://...`.

    Non-loopback hosts, explicit non-`silkit://` schemes, paths/queries/fragments/userinfo, bad ports, and
    control/whitespace characters are returned unchanged so downstream validation rejects them cleanly.
    """
    if not uri or "://" in uri:
        return uri
    if any(ord(c) <= 0x20 or ord(c) == 0x7F or c in "/?#@%" for c in uri):
        return uri
    if uri.startswith(":"):
        if ":" in uri[1:]:
            return uri
        candidate = f"silkit://127.0.0.1{uri}"
    else:
        candidate = f"silkit://{uri}"
    return candidate if _is_valid_loopback_silkit_uri(candidate) else uri


class CanMonitorStartRequest(ContractModel):
    registry_uri: NonEmptyStr

    @field_validator("registry_uri")
    @classmethod
    def _normalize_registry_uri(cls, value: str) -> str:
        return normalize_loopback_registry_uri(value)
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


CanCodecFormat = Literal["yaml", "dbc", "json"]
CanCodecDbcMode = Literal["auto", "raw", "j1939"]

_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")


def _validate_hex_payload(value: str, *, max_bytes: int) -> str:
    compact = "".join(ch for ch in value if ch not in " \t\r\n\f\v")
    if len(compact) % 2 != 0:
        raise ValueError(f"data must contain an even number of hex digits, got {len(compact)}")
    if len(compact) > max_bytes * 2:
        raise ValueError(f"data exceeds maximum {max_bytes} bytes ({max_bytes * 2} hex characters)")
    if not all(ch in _HEX_DIGITS for ch in compact):
        raise ValueError("data must contain only hexadecimal characters (0-9, a-f, A-F)")
    return compact


class CanCodecRegisterFileRequest(ContractModel):
    network: NonEmptyStr
    file: NonEmptyStr
    format: Annotated[CanCodecFormat | None, OmitOnly] = None
    mode: Annotated[CanCodecDbcMode | None, OmitOnly] = None


class CanCodecRegisterTextRequest(ContractModel):
    network: NonEmptyStr
    filename: NonEmptyStr
    text: Utf8Str
    format: Annotated[CanCodecFormat | None, OmitOnly] = None
    mode: Annotated[CanCodecDbcMode | None, OmitOnly] = None


CanCodecRegisterRequest = CanCodecRegisterFileRequest | CanCodecRegisterTextRequest


class CanCodecUnregisterRequest(ContractModel):
    id: OmitNonEmptyStr = None
    network: OmitNonEmptyStr = None
    all: OmitBool = False

    @model_validator(mode="after")
    def _check_exactly_one_target(self) -> CanCodecUnregisterRequest:
        targets = int(self.id is not None) + int(self.network is not None) + int(self.all is True)
        if targets != 1:
            raise ValueError("specify exactly one of 'id', 'network', or 'all': true")
        return self


class CanCodecDecodeRawRequest(ContractModel):
    kind: Literal["raw"]
    network: NonEmptyStr
    can_id: CanId
    extended: StrictBool
    rtr: OmitBool = False
    data: StrictStr = ""

    @field_validator("data")
    @classmethod
    def _check_raw_data(cls, value: str) -> str:
        return _validate_hex_payload(value, max_bytes=64)

    @model_validator(mode="after")
    def _check_id_width(self) -> CanCodecDecodeRawRequest:
        if not self.extended and self.can_id > 0x7FF:
            raise ValueError(f"standard CAN ID must be <= 0x7FF when extended is false, got 0x{self.can_id:X}")
        return self


class CanCodecDecodeJ1939Request(ContractModel):
    kind: Literal["j1939"]
    network: NonEmptyStr
    pgn: Annotated[StrictInt, Field(ge=0, le=0x3FFFF)] | None
    sa: Annotated[StrictInt, Field(ge=0, le=0xFF)]
    da: Annotated[StrictInt, Field(ge=0, le=0xFF)] | None = None
    transport: Annotated[CanJ1939Transport, OmitOnly] = "single"
    status: Annotated[CanJ1939MessageStatus, OmitOnly] = "complete"
    expected_length: Annotated[StrictInt, Field(ge=0, le=0xFFFFFFFF)] | None = None
    data: StrictStr = ""

    @field_validator("data")
    @classmethod
    def _check_j1939_data(cls, value: str) -> str:
        return _validate_hex_payload(value, max_bytes=1785)


CanCodecDecodeRequest = Annotated[
    Union[CanCodecDecodeRawRequest, CanCodecDecodeJ1939Request],
    Field(discriminator="kind"),
]
CAN_CODEC_DECODE_REQUEST_ADAPTER: TypeAdapter[CanCodecDecodeRequest] = TypeAdapter(CanCodecDecodeRequest)

MAX_DECODE_BATCH_ITEMS: int = 2000


class CanCodecDecodeBatchRequest(ContractModel):
    items: Annotated[list[CanCodecDecodeRequest], Field(max_length=MAX_DECODE_BATCH_ITEMS)]
    max_signals: Annotated[StrictInt, Field(ge=1, le=64), OmitOnly] = 6


# ------------------------------------------------------------ CAN export requests


CanExportFormat = Literal["asc"]
CanExportOnUnsupported = Literal["error", "skip"]
CanExportDaKind = Literal["specific", "global", "none"]

_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1
_NS_PER_MS = 1_000_000


def _resolve_export_bound_ns(
    *,
    ns_val: int | None,
    ms_val: int | float | None,
    ns_name: str,
    ms_name: str,
) -> int | None:
    if ns_val is not None and ms_val is not None:
        raise ValueError(f"cannot specify both {ns_name} and {ms_name}")
    if ns_val is not None:
        if not (_INT64_MIN <= ns_val <= _INT64_MAX):
            raise ValueError(f"{ns_name} is out of int64 range")
        return ns_val
    if ms_val is not None:
        if isinstance(ms_val, int):
            scaled = ms_val * _NS_PER_MS
        else:
            raw = ms_val * _NS_PER_MS
            try:
                scaled = int(round(raw))
            except (OverflowError, ValueError) as exc:
                raise ValueError(f"{ms_name} is out of range") from exc
        if not (_INT64_MIN <= scaled <= _INT64_MAX):
            raise ValueError(f"{ms_name} is out of int64 range")
        return scaled
    return None


class CanExportCreateRequest(ContractModel):
    format: Annotated[CanExportFormat, OmitOnly] = "asc"
    networks: Annotated[list[NonEmptyStr] | None, OmitOnly] = None
    can_ids: Annotated[list[CanId] | None, OmitOnly] = None
    extended: Annotated[StrictBool | None, OmitOnly] = None
    rtr: Annotated[StrictBool | None, OmitOnly] = None
    fd: Annotated[StrictBool | None, OmitOnly] = None
    pgns: Annotated[list[Annotated[StrictInt, Field(ge=0, le=0x3FFFF)]] | None, OmitOnly] = None
    sas: Annotated[list[Annotated[StrictInt, Field(ge=0, le=0xFF)]] | None, OmitOnly] = None
    das: Annotated[list[Annotated[StrictInt, Field(ge=0, le=0xFF)]] | None, OmitOnly] = None
    da_kind: Annotated[CanExportDaKind | None, OmitOnly] = None
    from_ns: Annotated[StrictInt | None, OmitOnly] = None
    to_ns: Annotated[StrictInt | None, OmitOnly] = None
    from_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    to_ms: Annotated[FiniteNumber | None, OmitOnly] = None
    on_unsupported: Annotated[CanExportOnUnsupported, OmitOnly] = "error"

    @model_validator(mode="after")
    def _check_time_bounds(self) -> CanExportCreateRequest:
        eff_from = _resolve_export_bound_ns(
            ns_val=self.from_ns,
            ms_val=self.from_ms,
            ns_name="from_ns",
            ms_name="from_ms",
        )
        eff_to = _resolve_export_bound_ns(
            ns_val=self.to_ns,
            ms_val=self.to_ms,
            ns_name="to_ns",
            ms_name="to_ms",
        )
        if eff_from is not None and eff_to is not None and eff_from > eff_to:
            raise ValueError(f"from_ns ({eff_from}) must be <= to_ns ({eff_to})")
        return self
