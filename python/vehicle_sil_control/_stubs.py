# SPDX-License-Identifier: MIT
"""Loads the generated gRPC stubs of the Control API v1.

The stubs are generated from proto/vehicle_sil/control/v1/control.proto with grpcio-tools into
a directory that is put on sys.path: VEHICLE_SIL_CONTROL_STUBS if set, else the package's
_generated directory (python -m vehicle_sil_control.generate makes it).
"""
import os
import pathlib

from .grpc_helpers import PROTO, STUBS_VARIABLE, import_stubs

_STUBS = pathlib.Path(os.environ.get(STUBS_VARIABLE) or pathlib.Path(__file__).parent / "_generated")
if not (_STUBS / PROTO.with_name("control_pb2.py")).is_file():
    raise ImportError(
        f"the Control API stubs are missing in {_STUBS}: run `python -m vehicle_sil_control.generate` "
        f"(needs grpcio-tools) or set {STUBS_VARIABLE}")

pb, rpc = import_stubs(_STUBS, made=False, error_cls=ImportError)

__all__ = ["pb", "rpc"]
