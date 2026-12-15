"""Launcher Events v4 models (inbound & outbound) and discriminated WebSocket command event contracts."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal

from pydantic import Field, StrictBool, StrictInt, StrictStr, ValidationError, ValidationInfo, field_validator

from .base import (
    CanBatchFrameTuple,
    CommandId,
    ContractModel,
    ExactLiteral2,
    ExactLiteralFalse,
    ExactLiteralTrue,
    NonEmptyStr,
    NonNegInt,
    OmitCommandId,
    OmitNonEmptyStr,
    OmitNonNegInt,
    OmitPosInt,
    OpenContractModel,
    PosInt,
)
from .session import LauncherAllowedItem, ResultSummary


# ------------------------------------------------------------ WebSocket `ws-command-event` (discriminated)


CommandSource = Literal["stdin", "eof", "control_server", "api"]


class _CommandEventBase(ContractModel):
    event: Literal["command"]
    seq: NonNegInt
    t_ms: OmitNonNegInt = None
    run: OmitNonEmptyStr = None
    source: CommandSource
    message: StrictStr | None
    id: CommandId | None
    time_epoch: OmitNonNegInt = None


class AcceptedStepCommandEvent(_CommandEventBase):
    command: Literal["step"]
    accepted: ExactLiteralTrue
    reason: Literal[None]
    ms: OmitPosInt = None
    at_ms: OmitNonNegInt = None


class AcceptedOtherCommandEvent(_CommandEventBase):
    command: NonEmptyStr
    accepted: ExactLiteralTrue
    reason: Literal[None]
    at_ms: OmitNonNegInt = None


class RefusedCommandEvent(_CommandEventBase):
    command: StrictStr | None
    accepted: ExactLiteralFalse
    reason: StrictStr | None
    asked_run: StrictStr | None = Field(default=None)


WsCommandEventPayload = AcceptedStepCommandEvent | AcceptedOtherCommandEvent | RefusedCommandEvent


class WsCommandEventMessage(ContractModel):
    type: Literal["event"]
    stream_seq: NonNegInt
    run_id: NonEmptyStr
    event: WsCommandEventPayload


# ------------------------------------------------------------ Events v4 Models (Inbound & Outbound)


class _LauncherEventBase(OpenContractModel):
    event: NonEmptyStr
    seq: CommandId
    t_ms: OmitCommandId = None
    run: OmitNonEmptyStr = None


class RunStartEvent(_LauncherEventBase):
    event: Literal["run_start"]
    run: NonEmptyStr


class PhaseEvent(_LauncherEventBase):
    event: Literal["phase"]
    phase: StrictStr


class InboundCheckParticipant(OpenContractModel):
    name: StrictStr


class InboundCheckObject(OpenContractModel):
    participants: list[InboundCheckParticipant] = Field(default_factory=list)


class CheckEvent(_LauncherEventBase):
    event: Literal["check"]
    check: InboundCheckObject


class WsCheckObject(InboundCheckObject):
    vehicle_sil_check: ExactLiteral2


class WsCheckEvent(_LauncherEventBase):
    event: Literal["check"]
    check: WsCheckObject


class RegistryEvent(_LauncherEventBase):
    event: Literal["registry"]
    uri: StrictStr | None = None


class ParticipantEvent(_LauncherEventBase):
    event: Literal["participant"]
    name: StrictStr
    state: StrictStr
    pid: StrictInt | None = None
    exit_code: StrictInt | None = None


class LogEvent(_LauncherEventBase):
    event: Literal["log"]
    source: StrictStr
    line: StrictStr


class FindingEvent(_LauncherEventBase):
    event: Literal["finding"]
    severity: StrictStr
    message: StrictStr


class TimeEvent(_LauncherEventBase):
    event: Literal["time"]
    sim_ms: StrictInt


class LogDroppedEvent(_LauncherEventBase):
    event: Literal["log_dropped"]
    count: CommandId
    sources: dict[StrictStr, CommandId]


class InboundCommandEvent(_LauncherEventBase):
    event: Literal["command"]
    command: StrictStr | None = None
    accepted: StrictBool
    id: CommandId | None = None
    time_epoch: OmitNonNegInt = None


class StateEvent(_LauncherEventBase):
    event: Literal["state"]
    rev: CommandId
    allowed: dict[StrictStr, Any]
    paused_at_ns: StrictInt | None = None
    time_epoch: OmitNonNegInt = None
    handed_over: StrictBool = False
    scenario_over_at_ms: NonNegInt | None = None


class ResultEvent(_LauncherEventBase):
    event: Literal["result"]
    result: dict[StrictStr, Any]


class ControlLinkEvent(_LauncherEventBase):
    event: Literal["control_link"]
    name: StrictStr
    state: StrictStr


class ScenarioStepEvent(_LauncherEventBase):
    event: Literal["scenario_step"]
    index: PosInt
    status: StrictStr


class CanStatusEvent(_LauncherEventBase):
    event: Literal["can_status"]
    state: Literal["recording", "no_can_networks", "ended"]
    networks: list[StrictStr]
    max_bytes: NonNegInt | None = None


class CanBatchEvent(_LauncherEventBase):
    event: Literal["can_batch"]
    networks: list[StrictStr]
    frames: list[CanBatchFrameTuple]
    seqs: list[PosInt] | None = None

    @field_validator("frames")
    @classmethod
    def _check_net_indices(cls, value: list[CanBatchFrameTuple], info: ValidationInfo) -> list[CanBatchFrameTuple]:
        networks = info.data.get("networks")
        if isinstance(networks, list):
            n = len(networks)
            for frame in value:
                if frame[1] >= n:
                    raise ValueError(f"net_idx {frame[1]} out of range for {n} networks")
        return value

    @field_validator("seqs")
    @classmethod
    def _check_seqs_len(cls, value: list[int] | None, info: ValidationInfo) -> list[int] | None:
        if value is None:
            return None
        frames = info.data.get("frames")
        if isinstance(frames, list) and len(value) != len(frames):
            raise ValueError(f"seqs length {len(value)} does not match frames length {len(frames)}")
        return value


class CanDroppedEvent(_LauncherEventBase):
    event: Literal["can_dropped"]
    count: CommandId
    queue: dict[StrictStr, CommandId] = Field(default_factory=dict)
    stream: dict[StrictStr, CommandId] = Field(default_factory=dict)
    untimed: dict[StrictStr, CommandId] = Field(default_factory=dict)


class HeartbeatEvent(_LauncherEventBase):
    event: Literal["heartbeat"]


class HelloEvent(_LauncherEventBase):
    event: Literal["hello"]


_EVENT_MODELS: dict[str, tuple[type[OpenContractModel], str]] = {
    "run_start": (RunStartEvent, "run is not a string"),
    "phase": (PhaseEvent, "phase is not a string"),
    "check": (CheckEvent, "check is not an object or check.participants is invalid"),
    "registry": (RegistryEvent, "uri is not a string"),
    "participant": (ParticipantEvent, "participant fields have wrong types"),
    "log": (LogEvent, "source or line is not a string"),
    "finding": (FindingEvent, "severity or message is not a string"),
    "time": (TimeEvent, "sim_ms is not an integer"),
    "log_dropped": (LogDroppedEvent, "count or sources is not a count, or an object of counts"),
    "command": (InboundCommandEvent, "command, accepted, or id has wrong type"),
    "state": (StateEvent, "rev is not an integer from 0 to 2^53, or allowed is not an object"),
    "result": (ResultEvent, "result is not an object"),
    "control_link": (ControlLinkEvent, "name or state is not a string"),
    "scenario_step": (ScenarioStepEvent, "index is not a whole number from 1, or status is not a string"),
    "can_status": (CanStatusEvent, "state or networks is invalid"),
    "can_batch": (CanBatchEvent, "networks or frames is invalid"),
    "can_dropped": (CanDroppedEvent, "count, queue, stream, or untimed is invalid"),
}
_KNOWN_EVENT_KINDS: tuple[str, ...] = tuple(sorted((*_EVENT_MODELS, "heartbeat", "hello")))
_KNOWN_EVENT_KIND_SET: frozenset[str] = frozenset(_KNOWN_EVENT_KINDS)


class UnknownLauncherEvent(_LauncherEventBase):
    """Forward-compatible fallback strictly for unknown future launcher event kinds."""

    event: NonEmptyStr = Field(json_schema_extra={"not": {"enum": list(_KNOWN_EVENT_KINDS)}})

    @field_validator("event")
    @classmethod
    def _forbid_known_event_kinds(cls, value: str) -> str:
        if value in _KNOWN_EVENT_KIND_SET:
            raise ValueError(f"known event kind {value!r} must match its typed schema")
        return value


class WsStateEvent(_LauncherEventBase):
    event: Literal["state"]
    rev: CommandId
    allowed: dict[StrictStr, LauncherAllowedItem]
    paused_at_ns: StrictInt | None = None
    time_epoch: OmitNonNegInt = None
    handed_over: StrictBool = False
    scenario_over_at_ms: NonNegInt | None = None


class WsResultEvent(_LauncherEventBase):
    event: Literal["result"]
    result: ResultSummary


LauncherEventPayload = (
    RunStartEvent
    | PhaseEvent
    | WsCheckEvent
    | RegistryEvent
    | ParticipantEvent
    | LogEvent
    | FindingEvent
    | TimeEvent
    | LogDroppedEvent
    | WsCommandEventPayload
    | WsStateEvent
    | WsResultEvent
    | ControlLinkEvent
    | ScenarioStepEvent
    | HeartbeatEvent
    | HelloEvent
    | UnknownLauncherEvent
)


def validate_launcher_event(event: Mapping[str, Any]) -> str | None:
    """Validates a known Events v4 payload; returns None for valid or unknown future events, or a concise reason."""
    kind = event.get("event")
    spec = _EVENT_MODELS.get(kind) if isinstance(kind, str) else None
    if spec is None:
        return None
    model, fallback = spec
    payload = event if "seq" in event else {**event, "seq": 0}
    try:
        model.model_validate(payload)
    except ValidationError:
        return fallback
    return None
