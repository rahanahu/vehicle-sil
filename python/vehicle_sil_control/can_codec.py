# SPDX-License-Identifier: MIT
"""Standard-library-only Python SDK for runtime CAN & J1939 signal decoding (`vehicle_sil_can_log_c` ABI v5+).

Module imports are 100% Python 3.11+ stdlib-only (`python -S` safe; zero gRPC, zero PyYAML,
and zero native-library loading at import time):
- Instantiating :class:`CanCodecRegistry` lazily loads `vehicle_sil_can_log_c` (ABI v5+) via
  `ctypes` and manages a thread-safe, bus-scoped C++ `vehicle_sil::can_codec::CodecRegistry`.
- `.json` and `.dbc` definitions work under bare `python -S` with zero external packages.
- `.yaml`/`.yml` definitions lazily import `PyYAML` inside :meth:`CanCodecRegistry.register_yaml`
  (raising :class:`CanCodecYamlError` with an install hint if PyYAML is absent).
"""
from __future__ import annotations

import json
import os
import pathlib
import re
from typing import Any, Literal, Mapping

from .codec_yaml import CanCodecYamlError, yaml_file_to_codec_json, yaml_to_codec_json
from .dbc_convert import CanCodecDbcError, CanCodecError, dbc_file_to_codec_json, dbc_to_codec_json

__all__ = [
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

_J1939_TRANSPORT_TO_INT: dict[str, int] = {
    "single": 0,
    "bam": 1,
    "rts_cts": 2,
}

_J1939_STATUS_TO_INT: dict[str, int] = {
    "complete": 0,
    "in_progress": 1,
    "incomplete": 2,
    "aborted_by_sender": 3,
    "aborted_by_receiver": 4,
    "timed_out": 5,
    "replaced": 6,
    "lost": 7,
    "refused": 8,
    "evicted": 9,
    "orphan": 10,
}


class CanCodecConflictError(CanCodecError):
    """Raised when registering a codec definition conflicts with another definition on the same bus (Q8)."""

    def __init__(self, message: str, *, conflicts: list[dict[str, Any]] | None = None) -> None:
        super().__init__(message)
        self.conflicts: list[dict[str, Any]] = list(conflicts or [])


class CanCodecNotFoundError(CanCodecError):
    """Raised when unregistering an unknown codec registration `source_id`."""


_ASCII_WS_RE = re.compile(r"[ \t\r\n\f\v]+")


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_non_empty_c_str(value: Any, name: str) -> str:
    if not isinstance(value, str) or not value:
        raise CanCodecError(f"{name} must be a non-empty string")
    if "\x00" in value:
        raise CanCodecError(f"{name} must not contain NUL characters")
    return value


def _check_optional_c_str(value: Any, name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise CanCodecError(f"{name} must be a non-empty string or None")
    if "\x00" in value:
        raise CanCodecError(f"{name} must not contain NUL characters")
    return value


def _normalize_payload(data: bytes | bytearray | memoryview | str, *, max_len: int) -> bytes:
    if isinstance(data, str):
        compact = _ASCII_WS_RE.sub("", data)
        if not compact:
            out = b""
        else:
            if len(compact) % 2 != 0:
                raise CanCodecError(f"hex payload must have an even number of hex digits, got length {len(compact)}")
            try:
                out = bytes.fromhex(compact)
            except ValueError as exc:
                raise CanCodecError(f"invalid hex payload: {exc}") from None
    elif isinstance(data, (bytes, bytearray, memoryview)):
        out = bytes(data)
    else:
        raise CanCodecError(f"data must be bytes or hex string, got {type(data).__name__}")
    if len(out) > max_len:
        raise CanCodecError(f"payload length {len(out)} exceeds maximum {max_len} bytes")
    return out


class CanCodecRegistry:
    """Thread-safe, network-scoped runtime CAN/J1939 signal decoder backed by C++ `vehicle_sil::can_codec`."""

    def __init__(self) -> None:
        from . import _native_can_log

        self._native_mod = _native_can_log
        try:
            self._native = _native_can_log.NativeCanCodecRegistry()
        except _native_can_log.NativeCanLogUnavailableError as exc:
            raise CanCodecError(str(exc)) from exc
        except _native_can_log.NativeCanCodecCallError as exc:
            raise CanCodecError(str(exc)) from exc

    @property
    def library_path(self) -> pathlib.Path:
        """Resolved path of the backing `vehicle_sil_can_log_c` shared library."""
        return self._native.library_path

    @property
    def is_open(self) -> bool:
        """True until :meth:`close` is called."""
        return self._native.is_open

    def close(self) -> None:
        """Release the underlying C++ codec registry handle. Idempotent."""
        self._native.close()

    def __enter__(self) -> CanCodecRegistry:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _translate_native_error(self, exc: Any) -> CanCodecError:
        mod = self._native_mod
        if exc.status == mod.VSL_CAN_CODEC_ERR_CONFLICT:
            conflicts: list[dict[str, Any]] = []
            if exc.detail_json:
                try:
                    parsed = json.loads(exc.detail_json)
                    if isinstance(parsed, dict) and isinstance(parsed.get("conflicts"), list):
                        conflicts = parsed["conflicts"]
                except ValueError:
                    pass
            return CanCodecConflictError(str(exc), conflicts=conflicts)
        if exc.status == mod.VSL_CAN_CODEC_ERR_NOT_FOUND:
            return CanCodecNotFoundError(str(exc))
        return CanCodecError(str(exc))

    def register_json(
        self,
        network: str,
        definition: str | Mapping[str, Any],
        *,
        filename: str = "<memory>",
        source_id: str | None = None,
    ) -> dict[str, Any]:
        """Validate and atomically register a canonical JSON (`schema_version: 1`) definition on `network`."""
        _check_non_empty_c_str(network, "network")
        _check_non_empty_c_str(filename, "filename")
        _check_optional_c_str(source_id, "source_id")

        if isinstance(definition, Mapping):
            try:
                json_text = json.dumps(definition, allow_nan=False, separators=(",", ":"))
            except (TypeError, ValueError) as exc:
                raise CanCodecError(f"definition dict could not be serialized to strict JSON: {exc}") from None
        elif isinstance(definition, str):
            json_text = definition
        else:
            raise CanCodecError(f"definition must be a JSON string or mapping, got {type(definition).__name__}")

        try:
            summary_json = self._native.register_json(network, filename, json_text, source_id=source_id)
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None
        return json.loads(summary_json)

    def register_dbc(
        self,
        network: str,
        path: str | os.PathLike[str] | None = None,
        *,
        text: str | None = None,
        filename: str | None = None,
        mode: Literal["auto", "raw", "j1939"] = "auto",
        source_id: str | None = None,
    ) -> dict[str, Any]:
        """Convert a Vector `.dbc` file or text (stdlib-only) and register it on `network`."""
        _check_non_empty_c_str(network, "network")
        _check_optional_c_str(filename, "filename")
        _check_optional_c_str(source_id, "source_id")
        if (path is None) == (text is None):
            raise CanCodecError("provide exactly one of 'path' or 'text' to register_dbc()")
        if path is not None:
            p = pathlib.Path(path)
            doc = dbc_file_to_codec_json(p, mode=mode)
            resolved_name = filename or p.name
        else:
            assert text is not None
            resolved_name = filename or "<dbc>"
            doc = dbc_to_codec_json(text, filename=resolved_name, mode=mode)
        return self.register_json(network, doc, filename=resolved_name, source_id=source_id)

    def register_yaml(
        self,
        network: str,
        path: str | os.PathLike[str] | None = None,
        *,
        text: str | None = None,
        filename: str | None = None,
        source_id: str | None = None,
    ) -> dict[str, Any]:
        """Convert an extended Codec YAML file or text (lazy PyYAML) and register it on `network`."""
        _check_non_empty_c_str(network, "network")
        _check_optional_c_str(filename, "filename")
        _check_optional_c_str(source_id, "source_id")
        if (path is None) == (text is None):
            raise CanCodecError("provide exactly one of 'path' or 'text' to register_yaml()")
        if path is not None:
            p = pathlib.Path(path)
            doc = yaml_file_to_codec_json(p)
            resolved_name = filename or p.name
        else:
            assert text is not None
            resolved_name = filename or "<yaml>"
            doc = yaml_to_codec_json(text, filename=resolved_name)
        return self.register_json(network, doc, filename=resolved_name, source_id=source_id)

    def register_file(
        self,
        network: str,
        path: str | os.PathLike[str],
        *,
        mode: Literal["auto", "raw", "j1939"] = "auto",
        source_id: str | None = None,
    ) -> dict[str, Any]:
        """Register a `.json`, `.dbc`, `.yaml`, or `.yml` codec file on `network` based on suffix."""
        p = pathlib.Path(path)
        suffix = p.suffix.lower()
        if suffix == ".json":
            return self.register_json(
                network, p.read_text(encoding="utf-8"), filename=p.name, source_id=source_id
            )
        if suffix == ".dbc":
            return self.register_dbc(network, p, mode=mode, source_id=source_id)
        if suffix in (".yaml", ".yml"):
            return self.register_yaml(network, p, source_id=source_id)
        raise CanCodecError(
            f"unsupported codec file suffix {suffix!r} for {p.name!r} (expected .json, .dbc, .yaml, or .yml)"
        )

    def unregister(self, source_id: str) -> None:
        """Remove a previously registered source by `source_id`."""
        _check_non_empty_c_str(source_id, "source_id")
        try:
            self._native.unregister(source_id)
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None

    def clear(self, network: str | None = None) -> list[str]:
        """Remove all sources on `network` (or across all networks if `None`), returning removed IDs."""
        _check_optional_c_str(network, "network")
        try:
            raw = self._native.clear_json(network)
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None
        parsed = json.loads(raw)
        return list(parsed.get("removed_ids", []))

    def list(self, network: str | None = None) -> list[dict[str, Any]]:
        """List registered codec sources (filtered to `network` if provided)."""
        _check_optional_c_str(network, "network")
        try:
            raw = self._native.list_json(network)
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None
        parsed = json.loads(raw)
        return list(parsed.get("items", []))

    def decode_raw(
        self,
        *,
        network: str,
        can_id: int,
        extended: bool,
        data: bytes | bytearray | memoryview | str,
        rtr: bool = False,
    ) -> dict[str, Any]:
        """Decode one Raw CAN frame row against `kind == 'raw'` definitions registered on `network`."""
        _check_non_empty_c_str(network, "network")
        if not isinstance(extended, bool):
            raise CanCodecError("extended must be a bool")
        if not isinstance(rtr, bool):
            raise CanCodecError("rtr must be a bool")
        max_id = 0x1FFFFFFF if extended else 0x7FF
        if not _is_strict_int(can_id) or not (0 <= can_id <= max_id):
            raise CanCodecError(f"can_id must be an integer in 0..0x{max_id:X}, got {can_id!r}")
        payload = _normalize_payload(data, max_len=64)
        try:
            raw = self._native.decode_raw_json(network, can_id, extended, rtr, payload)
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None
        return json.loads(raw)

    def decode_j1939(
        self,
        *,
        network: str,
        pgn: int | None,
        sa: int,
        da: int | None = None,
        status: str = "complete",
        transport: str = "single",
        expected_length: int | None = None,
        data: bytes | bytearray | memoryview | str = b"",
    ) -> dict[str, Any]:
        """Decode one reconstructed J1939 message row (single-frame or TP 9..1785 B)."""
        _check_non_empty_c_str(network, "network")
        if pgn is not None and (not _is_strict_int(pgn) or not (0 <= pgn <= 0x3FFFF)):
            raise CanCodecError(f"pgn must be None or an integer in 0..0x3FFFF, got {pgn!r}")
        if not _is_strict_int(sa) or not (0 <= sa <= 0xFF):
            raise CanCodecError(f"sa must be an integer in 0..0xFF, got {sa!r}")
        if da is not None and (not _is_strict_int(da) or not (0 <= da <= 0xFF)):
            raise CanCodecError(f"da must be None or an integer in 0..0xFF, got {da!r}")
        tr_code = _J1939_TRANSPORT_TO_INT.get(transport)
        if tr_code is None:
            raise CanCodecError(
                f"transport must be one of {sorted(_J1939_TRANSPORT_TO_INT)}, got {transport!r}"
            )
        st_code = _J1939_STATUS_TO_INT.get(status)
        if st_code is None:
            raise CanCodecError(
                f"status must be one of {sorted(_J1939_STATUS_TO_INT)}, got {status!r}"
            )
        if expected_length is not None and (
            not _is_strict_int(expected_length) or not (0 <= expected_length <= 0xFFFFFFFF)
        ):
            raise CanCodecError(f"expected_length must be None or uint32, got {expected_length!r}")
        payload = _normalize_payload(data, max_len=1785)
        try:
            raw = self._native.decode_j1939_json(
                network,
                pgn is not None,
                0 if pgn is None else pgn,
                sa,
                da is not None,
                0 if da is None else da,
                tr_code,
                st_code,
                expected_length is not None,
                0 if expected_length is None else expected_length,
                payload,
            )
        except self._native_mod.NativeCanCodecCallError as exc:
            raise self._translate_native_error(exc) from None
        return json.loads(raw)

    def decode_frame(self, item: Mapping[str, Any]) -> dict[str, Any]:
        """Decode a Raw CAN frame dict as returned by `CanLogReader.query()`, `Control`, or `Timeline`."""
        if not isinstance(item, Mapping):
            raise CanCodecError(f"frame item must be a mapping, got {type(item).__name__}")
        can_id = item["id"] if "id" in item else item.get("can_id")
        return self.decode_raw(
            network=item.get("network", ""),
            can_id=can_id,  # type: ignore[arg-type]
            extended=bool(item.get("extended", False)),
            rtr=bool(item.get("rtr", False)),
            data=item.get("data", b""),
        )

    def decode_j1939_message(self, item: Mapping[str, Any]) -> dict[str, Any]:
        """Decode a reconstructed J1939 message dict as returned by `CanLogReader.j1939_messages()` or `Control`."""
        if not isinstance(item, Mapping):
            raise CanCodecError(f"J1939 message item must be a mapping, got {type(item).__name__}")
        return self.decode_j1939(
            network=item.get("network", ""),
            pgn=item.get("pgn"),
            sa=item.get("sa"),  # type: ignore[arg-type]
            da=item.get("da"),
            status=item.get("status", "complete"),
            transport=item.get("transport", "single"),
            expected_length=item.get("expected_length"),
            data=item.get("data", b""),
        )
