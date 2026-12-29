"""Immutable selections from the Vector XL bridge's target list, shared by both launch paths."""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
from typing import Literal

from . import process
from .refusal import Refused

DirectXlTarget = Literal["virtual", "physical"]
ChannelKey = tuple[DirectXlTarget, int, int, int, int]
_U32_LIMIT = 1 << 32


def _is_strict_int(value: object) -> bool: return isinstance(value, int) and not isinstance(value, bool)


def _require_clean_str(value: object, field_name: str, *, code: str) -> str:
    if not isinstance(value, str) or not value.strip() or any(
        (cp := ord(ch)) < 0x20 or cp == 0x7F or 0xD800 <= cp <= 0xDFFF for ch in value
    ):
        raise Refused(400, code, f"{field_name} must be a non-empty string without control characters")
    return value


def validate_channel_key(key: object) -> ChannelKey:
    """Validates a 5-tuple `(target, hw_type, hw_index, serial, hw_channel)` reservation key."""
    if not isinstance(key, tuple) or len(key) != 5:
        raise Refused(400, "invalid-selection", "channel key must be a 5-tuple (target, hw_type, hw_index, serial, hw_channel)")
    target, hw_type, hw_index, serial, hw_channel = key
    if not isinstance(target, str) or target not in ("virtual", "physical"):
        raise Refused(400, "invalid-selection", "target must be 'virtual' or 'physical'")
    for name, val in (("hw_type", hw_type), ("hw_index", hw_index), ("serial", serial), ("hw_channel", hw_channel)):
        if not (_is_strict_int(val) and 0 <= int(val) < _U32_LIMIT):  # type: ignore[arg-type]
            raise Refused(400, "invalid-selection", f"{name} must be an integer in 0..4294967295")
    return ("virtual" if target == "virtual" else "physical", int(hw_type), int(hw_index), int(serial), int(hw_channel))


@dataclass(frozen=True)
class DirectXlSelection:
    """Pinned Vector XL channel selection and basis metadata."""
    value: str
    target: DirectXlTarget
    number: int
    hw_type: int
    hw_index: int
    serial: int
    hw_channel: int
    selection_basis: str
    definition_version: str | None = None
    executable_version: str | None = None
    # A shared device notice is not an exclusive channel reservation. Pin the
    # observed users so a change between selection and opening requires confirmation.
    in_use_by: tuple[int, ...] = ()
    in_use_count: int = 0

    def __post_init__(self) -> None:
        _require_clean_str(self.value, "value", code="invalid-selection")
        validate_channel_key((self.target, self.hw_type, self.hw_index, self.serial, self.hw_channel))
        if not _is_strict_int(self.number) or not (1 <= self.number <= 64):
            raise Refused(400, "invalid-selection", "number must be an integer from 1 to 64")
        _require_clean_str(self.selection_basis, "selection_basis", code="invalid-selection")
        if self.definition_version is not None:
            _require_clean_str(self.definition_version, "definition_version", code="invalid-selection")
        if self.executable_version is not None:
            _require_clean_str(self.executable_version, "executable_version", code="invalid-selection")

    def channel_args(self) -> list[str]:
        """Both child executables recheck the original tuple before opening the port."""
        return ["--xl-target", self.target, "--xl-channel", str(self.number), "--expect-xl", self.expect_xl_arg]

    @property
    def channel_key(self) -> ChannelKey: return (self.target, self.hw_type, self.hw_index, self.serial, self.hw_channel)

    @property
    def virtual_bus_key(self) -> tuple[int, int] | None: return (self.hw_type, self.hw_index) if self.target == "virtual" else None

    @property
    def expect_xl_arg(self) -> str: return f"{self.hw_type},{self.hw_index},{self.serial},{self.hw_channel}"


@dataclass(frozen=True)
class ListedTarget:
    """One usable connect value and its route in the server's verified configuration."""
    kind: str
    backend: str
    channels: tuple[DirectXlSelection, ...] = ()

    def accepts(self, value: str) -> bool:
        if self.kind == "ethernet":
            return self.backend in ("packet", "tap", "npcap")
        if self.kind != "can":
            return False
        if self.backend == "xl":
            return True  # Channel identity and selector are checked against the original selection.
        # connect.cpp requires an explicit socketcan: prefix for an interface named like an XL channel.
        channel = re.fullmatch(r"(?:virtual|physical):([0-9]{1,9})", value)
        return self.backend == "socketcan" and not value.startswith("xl:") and (not channel or int(channel[1]) == 0)


def build_direct_xl_argv(executable: Path | str, selection: DirectXlSelection, *, use_stdin_eof_stop: bool) -> list[str]:
    """Builds the fixed direct Vector XL executable command line without user argv injection."""
    if not isinstance(executable, (str, os.PathLike)):
        raise Refused(400, "invalid-executable", "executable must be a path or string")
    exe_text = _require_clean_str(os.fspath(executable), "executable", code="invalid-executable")
    if not isinstance(selection, DirectXlSelection):
        raise Refused(400, "invalid-selection", "selection must be a DirectXlSelection")
    argv = [exe_text, *selection.channel_args()]
    return [*argv, "--stop-on-stdin-eof"] if use_stdin_eof_stop else argv


def parse_xl_targets(listing: object, *, selection_basis: str) -> tuple[DirectXlSelection, ...]:
    """Pin usable channels from one successful bridge listing, never from labels or ordinal alone."""
    if (not isinstance(listing, dict) or type(listing.get("vehicle_sil_targets")) is not int
            or listing["vehicle_sil_targets"] != 1 or listing.get("tool") != "vehicle_sil_vector_xl_bridge"
            or not isinstance(listing.get("targets"), list)):
        raise Refused(502, "launcher-output", "invalid Vector XL target list")
    selections = []
    seen_keys: set[ChannelKey] = set()
    seen_values: set[str] = set()
    for item in listing["targets"]:
        if not isinstance(item, dict) or type(item.get("usable")) is not bool:
            raise Refused(502, "launcher-output", "invalid Vector XL target")
        if not item["usable"]:
            continue
        can = item.get("can")
        if not isinstance(can, dict):
            raise Refused(502, "launcher-output", "missing Vector XL channel identity")
        try:
            users = item.get("in_use_by", [])
            count = item.get("in_use_count", len(users) if isinstance(users, list) else 0)
            if (not isinstance(users, list) or any(type(pid) is not int or pid <= 0 for pid in users)
                    or type(count) is not int or count < len(users) or item.get("in_use", count > 0) is not (count > 0)):
                raise Refused(502, "launcher-output", "invalid Vector XL occupancy")
            selection = DirectXlSelection(
                in_use_by=tuple(sorted(users)), in_use_count=count,
                value=item["value"], target=can["target"], number=can["number"], hw_type=can["hw_type"],
                hw_index=can["hw_index"], serial=can["serial"], hw_channel=can["hw_channel"],
                selection_basis=selection_basis,
            )
        except (KeyError, Refused) as exc:
            raise Refused(502, "launcher-output", "invalid Vector XL channel identity") from exc
        if (selection.value != f"{selection.target}:{selection.number}"
                or selection.channel_key in seen_keys or selection.value in seen_values):
            raise Refused(502, "launcher-output", "inconsistent or ambiguous Vector XL channel identity")
        seen_values.add(selection.value)
        seen_keys.add(selection.channel_key)
        selections.append(selection)
    return tuple(selections)


async def list_xl_channels(bridge: Path, *, cwd: Path, timeout_s: float,
                           selection_basis: str) -> tuple[DirectXlSelection, ...]:
    """List through the server-resolved bridge without requiring a vehicle or a running simulation."""
    try:
        code, stdout, _ = await process.run_to_end(
            [str(bridge), "--list-targets", "--json"], cwd=cwd, timeout_s=timeout_s,
        )
    except TimeoutError:
        raise Refused(504, "check-timeout", "Vector XL target listing timed out") from None
    except OSError:
        raise Refused(502, "launcher-start", "could not start the Vector XL bridge") from None
    if code:
        raise Refused(502, "launcher-output", f"Vector XL target listing exited with code {code}")
    try:
        listing = json.loads(stdout)
    except (ValueError, RecursionError):
        raise Refused(502, "launcher-output", "invalid Vector XL target list") from None
    return parse_xl_targets(listing, selection_basis=selection_basis)


@dataclass(frozen=True, eq=False)
class BridgeReservation:
    """One start attempt. Even an identical selection in a later attempt has a different owner."""
    selections: tuple[DirectXlSelection, ...]

    @property
    def keys(self) -> frozenset[ChannelKey]:
        return frozenset(s.channel_key for s in self.selections)
