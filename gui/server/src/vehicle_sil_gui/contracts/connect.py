"""Run request and session shapes for external network selections."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Literal, TypedDict

from pydantic import StrictStr, field_validator

from .base import ContractModel, OmitNonEmptyUtf8Str


class EthernetConnectRequest(ContractModel):
    physical: OmitNonEmptyUtf8Str = None
    virtual: OmitNonEmptyUtf8Str = None

    @field_validator("physical", "virtual")
    @classmethod
    def _require_target(cls, value: str | None) -> str | None:
        if value == "none":
            raise ValueError("omit the field for an unconnected NIC")
        return value


ConnectRequestValue = StrictStr | EthernetConnectRequest


class EthernetConnect(TypedDict, total=False):
    physical: str
    virtual: str


ConnectValue = str | EthernetConnect
ConnectSide = Literal["physical", "virtual"]


def connect_endpoints(
    connect: Mapping[str, ConnectValue],
) -> Iterator[tuple[str, ConnectSide | None, str]]:
    """Yield each selected endpoint, preserving the backend semantics of legacy values."""
    for network, selection in connect.items():
        if isinstance(selection, str):
            if selection != "none":
                yield network, None, selection
            continue
        if "physical" in selection:
            yield network, "physical", selection["physical"]
        if "virtual" in selection:
            yield network, "virtual", selection["virtual"]
