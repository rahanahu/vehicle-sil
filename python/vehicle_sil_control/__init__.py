# SPDX-License-Identifier: MIT
"""Python client of the vehicle-sil Control API (gRPC). See docs/control-api.md.

The names are loaded on first use, so `python -m vehicle_sil_control.generate` works before the
gRPC stubs exist, and SimTime, ms, ns, s, check_config, CheckResult, Launch, LaunchError,
control_address, Serve, RunHandle, ServeReply, ServeError, execution_status, Timeline,
TimelineError, decode_j1939_id and diff_timelines (standard library only) work without gRPC.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .can_codec import (
        CanCodecConflictError,
        CanCodecDbcError,
        CanCodecError,
        CanCodecNotFoundError,
        CanCodecRegistry,
        CanCodecYamlError,
        dbc_file_to_codec_json,
        dbc_to_codec_json,
        yaml_file_to_codec_json,
        yaml_to_codec_json,
    )
    from .check import CheckResult, check_config
    from .client import (
        Control,
        ControlError,
        ControlWarning,
        EventInfo,
        Operation,
        Peer,
        PeerHandle,
        PeerSnapshot,
        Sample,
        SimulationState,
        Snapshot,
        StepUntilResult,
        StopPeerResult,
        Target,
        TimeState,
        Values,
        Variable,
        WriteError,
        WriteOutcome,
        WriteReceipt,
        WriteStage,
        WriteValue,
    )
    from .launcher import Launch, LaunchError, control_address
    from .serve import RunHandle, Serve, ServeError, ServeReply, execution_status
    from .sim_time import SimTime, ms, ns, s
    from .timeline import Timeline, TimelineError, decode_j1939_id, diff_timelines

# The vehicle-sil release of this client. A literal, not the package metadata (the tools archive puts the
# client in place without installing it); scripts/package.py version keeps it equal to CMakeLists.txt.
__version__ = "0.15.0-rc.2"

_SIM_TIME = ["SimTime", "ms", "ns", "s"]
_CHECK = ["CheckResult", "check_config"]
_LAUNCHER = ["Launch", "LaunchError", "control_address"]
_SERVE = ["RunHandle", "Serve", "ServeError", "ServeReply", "execution_status"]
_TIMELINE = ["Timeline", "TimelineError", "decode_j1939_id", "diff_timelines"]
_CAN_CODEC = [
    "CanCodecConflictError",
    "CanCodecDbcError",
    "CanCodecError",
    "CanCodecNotFoundError",
    "CanCodecRegistry",
    "CanCodecYamlError",
    "dbc_file_to_codec_json",
    "dbc_to_codec_json",
    "yaml_file_to_codec_json",
    "yaml_to_codec_json",
]
_CLIENT = [
    "Control",
    "ControlError",
    "ControlWarning",
    "EventInfo",
    "Operation",
    "Peer",
    "PeerHandle",
    "PeerSnapshot",
    "Sample",
    "SimulationState",
    "Snapshot",
    "StepUntilResult",
    "StopPeerResult",
    "Target",
    "TimeState",
    "Values",
    "Variable",
    "WriteError",
    "WriteOutcome",
    "WriteReceipt",
    "WriteStage",
    "WriteValue",
]
__all__ = _CLIENT + _SIM_TIME + _CHECK + _LAUNCHER + _SERVE + _TIMELINE + _CAN_CODEC


def __getattr__(name: str):
    if name in _SIM_TIME:
        from . import sim_time

        return getattr(sim_time, name)
    if name in _CHECK:
        from . import check

        return getattr(check, name)
    if name in _LAUNCHER:
        from . import launcher

        return getattr(launcher, name)
    if name in _SERVE:
        from . import serve

        return getattr(serve, name)
    if name in _TIMELINE:
        from . import timeline

        return getattr(timeline, name)
    if name in _CAN_CODEC:
        from . import can_codec

        return getattr(can_codec, name)
    if name in _CLIENT:
        from . import client

        return getattr(client, name)
    raise AttributeError(name)


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
