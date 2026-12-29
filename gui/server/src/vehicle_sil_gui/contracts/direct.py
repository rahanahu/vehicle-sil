"""Closed HTTP contracts for diagnostics owned by one GUI server, independent of a Run."""

from typing import Literal

from .base import ContractModel, NonEmptyStr


class DirectTarget(ContractModel):
    target: NonEmptyStr
    peer: NonEmptyStr
    channel: NonEmptyStr
    state: NonEmptyStr
    result: str | None
    shared_bus: bool


class DirectStatus(ContractModel):
    instance: NonEmptyStr
    targets: list[DirectTarget]


class DirectStopRequest(ContractModel):
    instance: NonEmptyStr
    targets: list[NonEmptyStr]


class DirectStopResult(ContractModel):
    target: NonEmptyStr
    request: Literal["sent", "not-sent", "already-ending", "failed", "unknown"]
    release: Literal["released", "remaining", "unknown"]
    reason: str | None


class DirectStopResponse(ContractModel):
    instance: NonEmptyStr
    results: list[DirectStopResult]


class DirectCandidate(ContractModel):
    id: NonEmptyStr
    label: NonEmptyStr
    version: NonEmptyStr


class DirectList(ContractModel):
    instance: NonEmptyStr
    candidates: list[DirectCandidate]


class DirectSelection(ContractModel):
    instance: NonEmptyStr
    id: NonEmptyStr
    version: NonEmptyStr


class DirectChannel(ContractModel):
    id: NonEmptyStr
    label: NonEmptyStr
    hw_type: int
    hw_index: int
    serial: int
    hw_channel: int
    busy: bool
    shared: bool


class DirectPreparation(ContractModel):
    version: NonEmptyStr
    peer: NonEmptyStr
    channels: list[DirectChannel]


class DirectStarted(ContractModel):
    instance: NonEmptyStr
    target: NonEmptyStr
