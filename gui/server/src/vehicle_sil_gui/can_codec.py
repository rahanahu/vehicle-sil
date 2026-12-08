"""Server-scoped, network-keyed CAN/J1939 runtime signal codec service.

Wraps `vehicle_sil_control.can_codec.CanCodecRegistry` (backed by the in-process C++
`vehicle_sil::can_codec::CodecRegistry` via `vehicle_sil_can_log_c` ABI v5+) so codec
definitions persist across Run switches and decode rows uniformly for Live runs, `.canlog`
replays, external passive CAN monitors, and local `.timeline.json` degraded views.

If the native library is unavailable (or older than ABI v5), initialization succeeds with
`available = False` so the GUI server still starts cleanly, `GET /api/can-codecs` reports
`available: false`, and mutating/decode endpoints return HTTP `503 codec-unavailable`.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import pathlib
import threading
from typing import Any, Literal

from vehicle_sil_control.can_codec import (
    CanCodecConflictError,
    CanCodecDbcError,
    CanCodecError,
    CanCodecNotFoundError,
    CanCodecRegistry,
    CanCodecYamlError,
    dbc_to_codec_json,
    yaml_to_codec_json,
)

from .contracts import (
    CanCodecDecodeBatchRequest,
    CanCodecDecodeJ1939Request,
    CanCodecDecodeRawRequest,
    CanCodecFormat,
    CanCodecRegisterFileRequest,
    CanCodecRegisterTextRequest,
    CanCodecUnregisterRequest,
    MAX_DECODE_BATCH_ITEMS,
    parse_strict_json,
)
from .paths import ConfigRoot, PathRejected
from .refusal import Refused

MAX_CODEC_TEXT: int = 4 * 1024 * 1024  # 4 MiB UTF-8 / CP1252 definition text
MAX_CODEC_BODY: int = 8 * 1024 * 1024  # 8 MiB HTTP JSON request body budget for register
MAX_DECODE_BATCH_BODY: int = 4 * 1024 * 1024  # 4 MiB HTTP JSON request body budget for decode-batch

_SUFFIX_TO_FORMAT: dict[str, CanCodecFormat] = {
    ".yaml": "yaml",
    ".yml": "yaml",
    ".dbc": "dbc",
    ".json": "json",
}


def _has_control_char(value: str) -> bool:
    return any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)


def _infer_format(filename: str) -> CanCodecFormat | None:
    return _SUFFIX_TO_FORMAT.get(pathlib.Path(filename).suffix.lower())


def _validate_network_name(network: str) -> str:
    if not network or not network.strip() or _has_control_char(network):
        raise Refused(
            400,
            "invalid-field",
            "network must be a non-empty string without control characters",
        )
    return network


def _validate_display_filename(filename: str) -> str:
    if not filename or not filename.strip() or _has_control_char(filename):
        raise Refused(
            400,
            "invalid-field",
            "filename must be a non-empty string without control characters",
        )
    return filename


@dataclass(frozen=True)
class _SourceMeta:
    format: CanCodecFormat
    source_kind: Literal["file", "text"]
    file: str | None


_UNSET = object()


class CanCodecService:
    """Thread-safe GUI server owner of the in-process C++ CAN/J1939 codec registry."""

    def __init__(
        self,
        *,
        instance: str,
        root: ConfigRoot,
        registry_factory: Any = None,
    ) -> None:
        self._instance = instance
        self._root = root
        self._lock = threading.Lock()
        self._closed = False
        self._next_id = 0
        self._meta: dict[str, _SourceMeta] = {}
        self._registry: Any = None
        self._unavailable_reason: str | None = None

        factory = registry_factory if registry_factory is not None else CanCodecRegistry
        try:
            self._registry = factory()
        except Exception as exc:
            self._registry = None
            self._unavailable_reason = str(exc) or "CAN signal codec native library is unavailable"

    @property
    def available(self) -> bool:
        with self._lock:
            return self._registry is not None and not self._closed

    @property
    def unavailable_reason(self) -> str | None:
        with self._lock:
            return self._unavailable_reason

    def close(self) -> None:
        """Close the backing native codec registry. Idempotent."""
        with self._lock:
            self._closed = True
            reg = self._registry
            self._registry = None
            self._meta.clear()
        if reg is not None:
            reg.close()

    def _require_registry(self) -> Any:
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            if self._registry is None:
                raise Refused(
                    503,
                    "codec-unavailable",
                    self._unavailable_reason or "CAN signal codec native library is unavailable",
                )
            return self._registry

    def _enrich_item(self, raw: dict[str, Any], meta: _SourceMeta | None) -> dict[str, Any]:
        return {
            "id": str(raw["id"]),
            "network": str(raw["network"]),
            "filename": str(raw["filename"]),
            "format": meta.format if meta is not None else "json",
            "source_kind": meta.source_kind if meta is not None else "text",
            "file": meta.file if meta is not None else None,
            "message_count": int(raw["message_count"]),
            "raw_count": int(raw["raw_count"]),
            "j1939_count": int(raw["j1939_count"]),
        }

    def _unavailable_list_payload(self) -> dict[str, Any]:
        reason = (
            "the GUI server is shutting down"
            if self._closed
            else (self._unavailable_reason or "CAN signal codec native library is unavailable")
        )
        return {
            "instance": self._instance,
            "available": False,
            "reason": reason,
            "networks": {},
            "items": [],
        }

    def _list_sync(self, network: str | None) -> dict[str, Any]:
        if network is not None:
            _validate_network_name(network)
        with self._lock:
            if self._closed or self._registry is None:
                return self._unavailable_list_payload()
            reg = self._registry
        try:
            raw_items = reg.list(network)
        except CanCodecError:
            with self._lock:
                if self._closed:
                    return self._unavailable_list_payload()
            raise
        with self._lock:
            if self._closed:
                return self._unavailable_list_payload()
            items = [
                self._enrich_item(item, meta)
                for item in raw_items
                if (meta := self._meta.get(str(item["id"]))) is not None
            ]
        networks_map: dict[str, list[dict[str, Any]]] = {}
        for item in items:
            networks_map.setdefault(item["network"], []).append(item)
        return {
            "instance": self._instance,
            "available": True,
            "reason": None,
            "networks": networks_map,
            "items": items,
        }

    async def list_codecs(self, network: str | None = None) -> dict[str, Any]:
        """List registered CAN/J1939 codec definitions (optionally filtered to one network)."""
        if network is not None:
            _validate_network_name(network)
        return await asyncio.to_thread(self._list_sync, network)

    def _register_sync(
        self,
        req: CanCodecRegisterFileRequest | CanCodecRegisterTextRequest,
        raw_file: object = _UNSET,
    ) -> dict[str, Any]:
        reg = self._require_registry()
        network = _validate_network_name(req.network)

        if isinstance(req, CanCodecRegisterFileRequest):
            target_file = req.file if raw_file is _UNSET else raw_file
            try:
                cfg_file = self._root.resolve_codec(target_file)
            except PathRejected as exc:
                status = 404 if exc.code == "file-not-found" else 400
                raise Refused(status, exc.code, str(exc)) from None
            fmt = req.format if req.format is not None else _infer_format(cfg_file.relative)
            if fmt is None:
                raise Refused(
                    400,
                    "invalid-field",
                    f"format could not be inferred from {cfg_file.relative!r}: pass format 'yaml', 'dbc', or 'json'",
                )
            if req.mode is not None and fmt != "dbc":
                raise Refused(400, "invalid-field", "mode is only valid when registering a 'dbc' definition")
            try:
                with open(cfg_file.absolute, "rb") as fh:
                    raw_bytes = fh.read(MAX_CODEC_TEXT + 1)
            except FileNotFoundError:
                raise Refused(
                    404,
                    "file-not-found",
                    f"{cfg_file.relative!r} does not exist under the root ({self._root.root})",
                ) from None
            except OSError as exc:
                raise Refused(
                    422,
                    "invalid-codec",
                    f"could not read codec file {cfg_file.relative!r}: {exc}",
                    {"reason": "unreadable-file", "filename": cfg_file.relative},
                ) from None
            if len(raw_bytes) > MAX_CODEC_TEXT:
                raise Refused(
                    413,
                    "too-large",
                    f"{cfg_file.relative!r} exceeds the {MAX_CODEC_TEXT // (1024 * 1024)} MiB codec file limit",
                )
            if b"\x00" in raw_bytes:
                raise Refused(
                    422,
                    "invalid-codec",
                    f"{cfg_file.relative!r} contains NUL bytes and is not a valid text codec definition",
                    {"reason": "invalid-encoding", "filename": cfg_file.relative},
                )
            if fmt == "dbc":
                try:
                    text = raw_bytes.decode("utf-8-sig")
                except UnicodeDecodeError:
                    try:
                        text = raw_bytes.decode("cp1252")
                    except UnicodeDecodeError as exc:
                        raise Refused(
                            422,
                            "invalid-codec",
                            f"{cfg_file.relative!r} is not valid UTF-8 or Windows-1252 text: {exc}",
                            {"reason": "invalid-encoding", "filename": cfg_file.relative},
                        ) from None
            elif fmt == "yaml":
                try:
                    text = raw_bytes.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise Refused(
                        422,
                        "invalid-codec",
                        f"{cfg_file.relative!r} is not valid UTF-8 text: {exc}",
                        {"reason": "invalid-encoding", "filename": cfg_file.relative},
                    ) from None
            else:
                try:
                    text = raw_bytes.decode("utf-8-sig")
                except UnicodeDecodeError as exc:
                    raise Refused(
                        422,
                        "invalid-codec",
                        f"{cfg_file.relative!r} is not valid UTF-8 text: {exc}",
                        {"reason": "invalid-encoding", "filename": cfg_file.relative},
                    ) from None
            filename = cfg_file.relative
            source_kind: Literal["file", "text"] = "file"
            rel_file: str | None = cfg_file.relative
        else:
            filename = _validate_display_filename(req.filename)
            fmt = req.format if req.format is not None else _infer_format(filename)
            if fmt is None:
                raise Refused(
                    400,
                    "invalid-field",
                    f"format is required when filename {filename!r} does not end with .yaml, .yml, .dbc, or .json",
                )
            if req.mode is not None and fmt != "dbc":
                raise Refused(400, "invalid-field", "mode is only valid when registering a 'dbc' definition")
            text = req.text
            if "\x00" in text:
                raise Refused(
                    422,
                    "invalid-codec",
                    f"{filename!r} contains NUL characters and is not a valid text codec definition",
                    {"reason": "invalid-encoding", "filename": filename},
                )
            if len(text.encode("utf-8")) > MAX_CODEC_TEXT:
                raise Refused(
                    413,
                    "too-large",
                    f"text exceeds the {MAX_CODEC_TEXT // (1024 * 1024)} MiB codec text limit",
                )
            if fmt != "yaml":
                text = text.removeprefix("\ufeff")
            source_kind = "text"
            rel_file = None

        # Convert source format -> canonical schema_version: 1 JSON dict.
        if fmt == "dbc":
            dbc_mode = req.mode if req.mode is not None else "auto"
            try:
                canonical = dbc_to_codec_json(text, filename=filename, mode=dbc_mode)
            except CanCodecDbcError as exc:
                detail: dict[str, Any] = {
                    "reason": exc.reason or "invalid-dbc",
                    "filename": exc.filename,
                    "message_name": exc.message_name,
                    "signal_name": exc.signal_name,
                    "line": exc.line,
                }
                raise Refused(422, "invalid-codec", str(exc), detail) from None
        elif fmt == "yaml":
            try:
                canonical = yaml_to_codec_json(text, filename=filename)
            except CanCodecYamlError as exc:
                raise Refused(
                    422,
                    "invalid-codec",
                    str(exc),
                    {
                        "reason": "invalid-yaml",
                        "filename": exc.filename or filename,
                        "message_name": exc.message_name,
                        "signal_name": exc.signal_name,
                        "line": exc.line,
                    },
                ) from None
        else:
            try:
                parsed = parse_strict_json(text)
            except ValueError as exc:
                raise Refused(
                    422,
                    "invalid-codec",
                    f"{filename}: invalid JSON: {exc}",
                    {"reason": "invalid-json", "filename": filename},
                ) from None
            if not isinstance(parsed, dict):
                raise Refused(
                    422,
                    "invalid-codec",
                    f"{filename}: canonical codec JSON root must be an object",
                    {"reason": "invalid-schema", "filename": filename},
                )
            canonical = parsed

        meta = _SourceMeta(format=fmt, source_kind=source_kind, file=rel_file)
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            self._next_id += 1
            source_id = f"codec-{self._next_id}"
            self._meta[source_id] = meta

        try:
            summary = reg.register_json(network, canonical, filename=filename, source_id=source_id)
        except CanCodecConflictError as exc:
            with self._lock:
                self._meta.pop(source_id, None)
            raise Refused(
                409,
                "codec-conflict",
                str(exc),
                {"conflicts": exc.conflicts},
            ) from None
        except CanCodecError as exc:
            with self._lock:
                self._meta.pop(source_id, None)
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
            raise Refused(
                422,
                "invalid-codec",
                str(exc),
                {"reason": "invalid-schema", "filename": filename},
            ) from None
        except BaseException:
            with self._lock:
                self._meta.pop(source_id, None)
            raise

        return {
            "instance": self._instance,
            "codec": self._enrich_item(summary, meta),
            "warnings": [],
        }

    async def register(
        self,
        req: CanCodecRegisterFileRequest | CanCodecRegisterTextRequest,
        *,
        raw_file: object = _UNSET,
    ) -> dict[str, Any]:
        """Validate, convert, and atomically register a CAN/J1939 codec definition on a network."""
        return await asyncio.to_thread(self._register_sync, req, raw_file)

    def _unregister_sync(self, req: CanCodecUnregisterRequest) -> dict[str, Any]:
        reg = self._require_registry()
        if req.id is not None:
            if _has_control_char(req.id):
                raise Refused(400, "invalid-field", "id must not contain control characters")
            try:
                reg.unregister(req.id)
            except CanCodecNotFoundError as exc:
                raise Refused(404, "not-found", str(exc), {"id": req.id}) from None
            except CanCodecError as exc:
                with self._lock:
                    if self._closed:
                        raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                raise Refused(400, "invalid-field", str(exc)) from None
            with self._lock:
                self._meta.pop(req.id, None)
            return {"instance": self._instance, "removed_ids": [req.id]}

        target_net = _validate_network_name(req.network) if req.network is not None else None
        try:
            removed = reg.clear(target_net)
        except CanCodecError as exc:
            with self._lock:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
            raise Refused(400, "invalid-field", str(exc)) from None
        with self._lock:
            for sid in removed:
                self._meta.pop(sid, None)
        return {"instance": self._instance, "removed_ids": removed}

    async def unregister(self, req: CanCodecUnregisterRequest) -> dict[str, Any]:
        """Remove one registered codec by id, all codecs on one network, or all codecs."""
        return await asyncio.to_thread(self._unregister_sync, req)

    def _decode_sync(
        self,
        req: CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request,
    ) -> dict[str, Any]:
        reg = self._require_registry()
        network = _validate_network_name(req.network)
        try:
            if isinstance(req, CanCodecDecodeRawRequest):
                out = reg.decode_raw(
                    network=network,
                    can_id=req.can_id,
                    extended=req.extended,
                    rtr=req.rtr,
                    data=req.data,
                )
            else:
                out = reg.decode_j1939(
                    network=network,
                    pgn=req.pgn,
                    sa=req.sa,
                    da=req.da,
                    status=req.status,
                    transport=req.transport,
                    expected_length=req.expected_length,
                    data=req.data,
                )
            out.pop("codec_revision", None)
            return out
        except CanCodecError as exc:
            with self._lock:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
            raise Refused(400, "invalid-field", str(exc)) from None

    async def decode(
        self,
        req: CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request,
    ) -> dict[str, Any]:
        """Statelessly decode one Raw CAN frame or J1939 message row against registered definitions."""
        return await asyncio.to_thread(self._decode_sync, req)

    @staticmethod
    def _decode_item_with_registry(
        reg: Any,
        req: CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request,
        network: str,
    ) -> dict[str, Any]:
        if isinstance(req, CanCodecDecodeRawRequest):
            out = reg.decode_raw(
                network=network,
                can_id=req.can_id,
                extended=req.extended,
                rtr=req.rtr,
                data=req.data,
            )
        else:
            out = reg.decode_j1939(
                network=network,
                pgn=req.pgn,
                sa=req.sa,
                da=req.da,
                status=req.status,
                transport=req.transport,
                expected_length=req.expected_length,
                data=req.data,
            )
        out.pop("codec_revision", None)
        return out

    def _decode_batch_sync(self, req: CanCodecDecodeBatchRequest) -> dict[str, Any]:
        reg = self._require_registry()
        if len(req.items) > MAX_DECODE_BATCH_ITEMS:
            raise Refused(
                400,
                "invalid-field",
                f"items exceeds maximum batch size {MAX_DECODE_BATCH_ITEMS}",
            )
        validated_networks = [_validate_network_name(item.network) for item in req.items]
        try:
            results = [
                self._decode_item_with_registry(reg, item, net)
                for item, net in zip(req.items, validated_networks)
            ]
        except CanCodecError as exc:
            with self._lock:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
            raise Refused(400, "invalid-field", str(exc)) from None
        return {"items": results}

    async def decode_batch(self, req: CanCodecDecodeBatchRequest) -> dict[str, Any]:
        """Statelessly decode a batch of Raw CAN frames and/or J1939 message rows in one worker call."""
        return await asyncio.to_thread(self._decode_batch_sync, req)
