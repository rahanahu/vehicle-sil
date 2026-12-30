"""Base strict JSON helpers, `OmitOnly` schema generator, base models, and shared scalar/sub-model types."""

from __future__ import annotations

import json
import math
from typing import Annotated, Any, ClassVar, Literal, Union

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    GetJsonSchemaHandler,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    model_validator,
)
from pydantic.json_schema import GenerateJsonSchema, JsonSchemaValue
from pydantic_core import CoreSchema
from vehicle_sil_control.protocol import (
    EVENTS_FORMAT,
    INITIAL_INPUTS_MAX_ENTRIES,
    INT64_MAX,
    INT64_MIN,
    MAX_ID,
    PEER_NAME_MAX_BYTES,
    RECORD_AFTER_FAIL_MS_MAX,
    RECORD_AFTER_FAIL_MS_MIN,
    SPEED_MAX,
    SPEED_MIN,
    STEP_MS_MAX,
    TIME_COMMANDS,
)

PROTOCOL: int = 7
SAMPLE_PROVENANCE_FEATURE: str = "sample-provenance-v1"
SERVER_FEATURES: tuple[str, ...] = (SAMPLE_PROVENANCE_FEATURE,)
STAMP_PATTERN: str = r"^[0-9a-f]{64}$"
REQUEST_FIELDS: tuple[str, ...] = (
    "file",
    "$schema",
    "vehicle_sil_run_request",
    "scenario",
    "case",
    "after_scenario",
    "variant",
    "params",
    "disable",
    "enable",
    "manual",
    "record",
    "record_after_fail_ms",
    "record_events",
    "record_can",
    "can_max_bytes",
    "strict",
    "connect",
    "time_policy",
    "speed",
    "start_paused",
    "stop_at_ms",
    "late_tolerance_ms",
)
RUN_FIELDS: tuple[str, ...] = (
    *REQUEST_FIELDS,
    "if_current",
    "reset_from_current",
    "requires_step0",
    "peer",
    "initial_inputs",
    "expect_xl",
)
CHECK_FIELDS: tuple[str, ...] = (*REQUEST_FIELDS, "text")

DEFAULT_WRITES_PER_REQUEST: int = 256
DEFAULT_WATCH_VARIABLES: int = 2000
DEFAULT_PERIOD_MS_MIN: int = 20
DEFAULT_PERIOD_MS_MAX: int = 60_000
CAN_MAX_BYTES_MIN: int = 65_536
CAN_MAX_BYTES_MAX: int = 4_294_967_296
CAN_MAX_BYTES_DEFAULT: int = 67_108_864
UINT32_MAX: int = (1 << 32) - 1
UINT64_MAX: int = (1 << 64) - 1


# ------------------------------------------------------------ Strict JSON helpers


def no_json_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def finite_json_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"{text} is not a finite number")
    return value


def parse_strict_json(raw: str | bytes) -> Any:
    """Parses strict JSON (no NaN/Infinity, no overflowing floats, catches deep recursion)."""
    try:
        return json.loads(raw, parse_constant=no_json_constant, parse_float=finite_json_float)
    except RecursionError as exc:
        raise ValueError("JSON nesting is too deep") from exc


def parse_json_object(raw: str | bytes, *, allow_non_finite: bool = False) -> dict[str, Any]:
    """Parses a JSON object, raising ValueError on malformed JSON, duplicate keys, deep nesting, or non-object root."""
    duplicate_key: str | None = None

    def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        nonlocal duplicate_key
        out: dict[str, Any] = {}
        for key, value in pairs:
            if key in out:
                duplicate_key = key
                raise ValueError("duplicate key")
            out[key] = value
        return out

    try:
        if allow_non_finite:
            data = json.loads(raw, object_pairs_hook=_unique_object)
        else:
            data = json.loads(
                raw,
                parse_constant=no_json_constant,
                parse_float=finite_json_float,
                object_pairs_hook=_unique_object,
            )
    except (ValueError, UnicodeDecodeError, RecursionError) as exc:
        if duplicate_key is not None:
            shown = duplicate_key if len(duplicate_key) <= 64 else f"{duplicate_key[:64]}..."
            raise ValueError(f"the body has duplicate JSON key {shown!r}") from exc
        raise ValueError("the body is not JSON") from exc
    if not isinstance(data, dict):
        raise ValueError("the body must be a JSON object")
    return data


# ------------------------------------------------------------ OmitOnly & JSON Schema hook


class _OmitOnlyMarker:
    """Marks an optional field as omit-only: omitted is allowed, explicit `null` is rejected at runtime and in schema."""

    def __repr__(self) -> str:
        return "OmitOnly"

    def __get_pydantic_json_schema__(
        self,
        core_schema: CoreSchema,
        handler: GetJsonSchemaHandler,
    ) -> JsonSchemaValue:
        schema = dict(handler(core_schema))
        schema["x-omit-only"] = True
        return schema


OmitOnly = _OmitOnlyMarker()


def _strip_omit_only(node: Any) -> Any:
    if isinstance(node, dict):
        if node.pop("x-omit-only", None):
            if node.get("default") is None:
                node.pop("default", None)
            if "anyOf" in node and isinstance(node["anyOf"], list):
                non_null = [s for s in node["anyOf"] if s != {"type": "null"}]
                if len(non_null) == 1:
                    rest = {k: v for k, v in node.items() if k != "anyOf"}
                    node = {**non_null[0], **rest}
                else:
                    node["anyOf"] = non_null
        return {k: _strip_omit_only(v) for k, v in node.items()}
    if isinstance(node, list):
        return [_strip_omit_only(v) for v in node]
    return node


class ContractJsonSchemaGenerator(GenerateJsonSchema):
    """Pydantic v2 JSON Schema generator keeping `OmitOnly` fields non-nullable in OpenAPI 3.1 / Draft 2020-12."""

    def generate(self, schema: CoreSchema, mode: str = "validation") -> JsonSchemaValue:
        return _strip_omit_only(super().generate(schema, mode=mode))

    def generate_definitions(self, inputs: Any) -> Any:
        remap, defs = super().generate_definitions(inputs)
        return remap, _strip_omit_only(defs)


# ------------------------------------------------------------ Base models & scalar types


class _OmitOnlyMixin(BaseModel):
    """Rejects explicit `null` for fields annotated with `OmitOnly`."""

    _omit_only_keys: ClassVar[frozenset[str]] = frozenset()

    @classmethod
    def __pydantic_init_subclass__(cls, **kwargs: Any) -> None:
        super().__pydantic_init_subclass__(**kwargs)
        cls._omit_only_keys = frozenset(
            (info.alias or name)
            for name, info in cls.model_fields.items()
            if any(m is OmitOnly for m in info.metadata)
        )

    @model_validator(mode="before")
    @classmethod
    def _reject_omit_only_nulls(cls, data: Any) -> Any:
        if isinstance(data, dict) and cls._omit_only_keys:
            nulls = sorted(k for k in cls._omit_only_keys if k in data and data[k] is None)
            if nulls:
                raise ValueError(
                    f"null is not allowed for {', '.join(repr(k) for k in nulls)}: leave it out instead"
                )
        return data


class ContractModel(_OmitOnlyMixin):
    """Strict closed wire contract model (`extra='forbid'`, `strict=True`, rejects explicit `null` on `OmitOnly`)."""

    model_config = ConfigDict(extra="forbid", strict=True)


class OpenContractModel(_OmitOnlyMixin):
    """Launcher-originated payload model: types known fields while allowing future launcher keys."""

    model_config = ConfigDict(extra="allow")


def _exact_int(value: Any) -> Any:
    if type(value) is not int:
        raise ValueError("must be an integer, not a boolean")
    return value


def _exact_bool(value: Any) -> Any:
    if type(value) is not bool:
        raise ValueError("must be true or false")
    return value


def _check_utf8_str(value: str) -> str:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(
            "text is not valid Unicode (it has a lone surrogate such as \\ud800): send the text as UTF-8"
        ) from None
    return value


def _check_unique_names(key: str, value: list[str] | None) -> list[str] | None:
    if value is not None and len(set(value)) != len(value):
        raise ValueError(f"{key} names a participant twice")
    return value


ExactLiteral1 = Annotated[Literal[1], BeforeValidator(_exact_int)]
ExactLiteral2 = Annotated[Literal[2], BeforeValidator(_exact_int)]
ExactLiteral7 = Annotated[Literal[7], BeforeValidator(_exact_int)]
ExactLiteralTrue = Annotated[Literal[True], BeforeValidator(_exact_bool)]
ExactLiteralFalse = Annotated[Literal[False], BeforeValidator(_exact_bool)]

NonEmptyStr = Annotated[StrictStr, Field(min_length=1)]
Utf8Str = Annotated[StrictStr, AfterValidator(_check_utf8_str)]
NonEmptyUtf8Str = Annotated[Utf8Str, Field(min_length=1)]
NonNegInt = Annotated[StrictInt, Field(ge=0)]
PosInt = Annotated[StrictInt, Field(ge=1)]
OperationSeq = Annotated[StrictInt, Field(ge=1, le=UINT64_MAX)]
CommandId = Annotated[StrictInt, Field(ge=0, le=MAX_ID)]
StepMs = Annotated[StrictInt, Field(ge=1, le=STEP_MS_MAX)]
AtMs = Annotated[StrictInt, Field(ge=0, le=STEP_MS_MAX)]
RecordAfterFailMs = Annotated[StrictInt, Field(ge=RECORD_AFTER_FAIL_MS_MIN, le=RECORD_AFTER_FAIL_MS_MAX)]
CanMaxBytes = Annotated[StrictInt, Field(ge=CAN_MAX_BYTES_MIN, le=CAN_MAX_BYTES_MAX)]
def _list_to_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


def _reject_int_for_float(value: Any) -> Any:
    if isinstance(value, int):
        raise ValueError("integer value is not a float")
    return value


FiniteFloat = Annotated[StrictFloat, Field(allow_inf_nan=False)]
ExactFiniteFloat = Annotated[StrictFloat, BeforeValidator(_reject_int_for_float), Field(allow_inf_nan=False)]
SignedInt64 = Annotated[StrictInt, Field(ge=INT64_MIN, le=INT64_MAX)]
InitialInputValue = StrictBool | SignedInt64 | ExactFiniteFloat
FiniteNumber = StrictInt | FiniteFloat
NonNegFiniteNumber = NonNegInt | Annotated[StrictFloat, Field(ge=0.0, allow_inf_nan=False)]
CanId = Annotated[StrictInt, Field(ge=0, le=0x1FFFFFFF)]
CanFlags = Annotated[StrictInt, Field(ge=0, le=7)]
CanDlc = Annotated[StrictInt, Field(ge=0, le=64)]
CanBatchFrameTuple = Annotated[
    tuple[NonNegFiniteNumber | None, NonNegInt, CanId, CanFlags, CanDlc, StrictStr],
    BeforeValidator(_list_to_tuple),
]
CanFrameTuple = Annotated[
    tuple[PosInt, NonNegFiniteNumber | None, NonNegInt, CanId, CanFlags, CanDlc, StrictStr],
    BeforeValidator(_list_to_tuple),
]
SpeedValue = Union[
    Literal["max"],
    Annotated[StrictInt, Field(ge=1, le=int(SPEED_MAX))],
    Annotated[StrictFloat, Field(ge=SPEED_MIN, le=SPEED_MAX, allow_inf_nan=False)],
]
StampStr = Annotated[StrictStr, Field(pattern=STAMP_PATTERN)]
ParamScalar = StrictStr | StrictBool | StrictInt | FiniteFloat
Utf8ParamScalar = Utf8Str | StrictBool | StrictInt | FiniteFloat
LatePolicy = Literal["reject", "apply"]
AfterScenario = Literal["stop", "pause"]

OmitStr = Annotated[StrictStr | None, OmitOnly]
OmitNonEmptyStr = Annotated[NonEmptyStr | None, OmitOnly]
OmitNonEmptyUtf8Str = Annotated[NonEmptyUtf8Str | None, OmitOnly]
OmitCommandId = Annotated[CommandId | None, OmitOnly]
OmitNonNegInt = Annotated[NonNegInt | None, OmitOnly]
OmitPosInt = Annotated[PosInt | None, OmitOnly]
OmitStepMs = Annotated[StepMs | None, OmitOnly]
OmitAtMs = Annotated[AtMs | None, OmitOnly]
OmitRecordAfterFailMs = Annotated[RecordAfterFailMs | None, OmitOnly]
OmitCanMaxBytes = Annotated[CanMaxBytes | None, OmitOnly]
OmitSpeedValue = Annotated[SpeedValue | None, OmitOnly]
OmitAfterScenario = Annotated[AfterScenario | None, OmitOnly]
OmitBool = Annotated[StrictBool, OmitOnly]
OmitOptionalBool = Annotated[StrictBool | None, OmitOnly]

UniqueNameList = Annotated[list[NonEmptyStr], Field(json_schema_extra={"uniqueItems": True})]


# ------------------------------------------------------------ Shared small sub-models


class RunTarget(ContractModel):
    run_id: NonEmptyStr
    instance: NonEmptyStr


class CautionInfo(ContractModel):
    code: NonEmptyStr
    message: NonEmptyStr


class AllowedItem(ContractModel):
    ok: StrictBool
    reason: StrictStr | None
    message: StrictStr | None


class SaveAllowedItem(AllowedItem):
    caution: CautionInfo | None


class ServerAllowed(ContractModel):
    start: AllowedItem
    stop: AllowedItem
    force: AllowedItem
    save: SaveAllowedItem


class RuntimeStatus(ContractModel):
    mode: Literal["hot", "cold"]
    state: Literal["idle", "preparing", "ready", "running", "resetting", "cold"]
    config: StrictStr | None
    reason: StrictStr | None
    message: StrictStr | None


class VariableRef(ContractModel):
    peer: StrictStr
    name: StrictStr


class WatchVariableRef(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    peer: StrictStr
    name: StrictStr
