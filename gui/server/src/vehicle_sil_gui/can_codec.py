"""Server-scoped, network-keyed CAN/J1939 runtime signal codec service.

Wraps `vehicle_sil_control.can_codec.CanCodecRegistry` (backed by the in-process C++
`vehicle_sil::can_codec::CodecRegistry` via `vehicle_sil_can_log_c` ABI v8+) so codec
definitions persist across Run switches, synchronize automatically with `simulation.yaml`
`networks[].codecs` metadata from `vehicle_sil_launch check --json`, and decode rows
uniformly for Live runs, `.canlog` replays, external passive CAN monitors, and local
`.timeline.json` degraded views.

If the native library is unavailable (or older than ABI v8), initialization succeeds with
`available = False` so the GUI server still starts cleanly, `GET /api/can-codecs` reports
`available: false`, and mutating/decode endpoints return HTTP `503 codec-unavailable`.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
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
    CanCodecDbcMode,
    CanCodecDecodeBatchRequest,
    CanCodecDecodeJ1939Request,
    CanCodecDecodeRawRequest,
    CanCodecFormat,
    CanCodecOrigin,
    CanCodecRegisterFileRequest,
    CanCodecRegisterTextRequest,
    CanCodecUnregisterRequest,
    MAX_DECODE_BATCH_ITEMS,
    parse_strict_json,
)
from .paths import ConfigFile, ConfigRoot, PathRejected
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

_CodecFingerprint = tuple[str, str, int, int, str]  # (network, rel_path, mtime_ns, size_bytes, dbc_mode)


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
    network: str
    format: CanCodecFormat
    source_kind: Literal["file", "text"]
    file: str | None
    origin: CanCodecOrigin = "user"
    config_file: str | None = None
    fingerprint: _CodecFingerprint | None = None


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
        self._sync_lock = threading.Lock()
        self._closed = False
        self._next_id = 0
        self._meta: dict[str, _SourceMeta] = {}
        self._active_config_file: str | None = None
        self._dismissed_config_codecs: set[tuple[str, str, str]] = set()
        self._sync_warnings: list[dict[str, str]] = []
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

    def needs_config_sync(self, config_file: str) -> bool:
        with self._lock:
            if self._closed or self._registry is None:
                return False
            return self._active_config_file != config_file

    def close(self) -> None:
        """Close the backing native codec registry. Idempotent."""
        with self._lock:
            self._closed = True
            reg = self._registry
            self._registry = None
            self._meta.clear()
            self._active_config_file = None
            self._dismissed_config_codecs.clear()
            self._sync_warnings = []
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
            "origin": meta.origin if meta is not None else "user",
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
            "codec_revision": 0,
            "instance": self._instance,
            "available": False,
            "reason": reason,
            "networks": {},
            "items": [],
            "sync_warnings": [],
        }

    def _list_sync(self, network: str | None) -> dict[str, Any]:
        if network is not None:
            _validate_network_name(network)
        with self._lock:
            if self._closed or self._registry is None:
                return self._unavailable_list_payload()
            try:
                codec_revision, raw_items = self._registry.list_with_revision(network)
            except CanCodecError:
                if self._closed:
                    return self._unavailable_list_payload()
                raise
            items = [
                self._enrich_item(item, meta)
                for item in raw_items
                if (meta := self._meta.get(str(item["id"]))) is not None
            ]
            warnings = (
                list(self._sync_warnings)
                if network is None
                else [dict(w) for w in self._sync_warnings if w["network"] == network]
            )
        networks_map: dict[str, list[dict[str, Any]]] = {}
        for item in items:
            networks_map.setdefault(item["network"], []).append(item)
        return {
            "codec_revision": codec_revision,
            "instance": self._instance,
            "available": True,
            "reason": None,
            "networks": networks_map,
            "items": items,
            "sync_warnings": warnings,
        }

    async def list_codecs(self, network: str | None = None) -> dict[str, Any]:
        """List registered CAN/J1939 codec definitions (optionally filtered to one network)."""
        if network is not None:
            _validate_network_name(network)
        return await asyncio.to_thread(self._list_sync, network)

    def _read_and_convert_file(
        self,
        cfg_file: ConfigFile,
        *,
        fmt_override: CanCodecFormat | None = None,
        mode_override: CanCodecDbcMode | None = None,
    ) -> tuple[CanCodecFormat, dict[str, Any]]:
        fmt = fmt_override if fmt_override is not None else _infer_format(cfg_file.relative)
        if fmt is None:
            raise Refused(
                400,
                "invalid-field",
                f"format could not be inferred from {cfg_file.relative!r}: pass format 'yaml', 'dbc', or 'json'",
            )
        if mode_override is not None and fmt != "dbc":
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
        return fmt, self._convert_text_to_canonical(
            text=text,
            filename=cfg_file.relative,
            fmt=fmt,
            dbc_mode=mode_override if mode_override is not None else "auto",
        )

    @staticmethod
    def _convert_text_to_canonical(
        *,
        text: str,
        filename: str,
        fmt: CanCodecFormat,
        dbc_mode: CanCodecDbcMode,
    ) -> dict[str, Any]:
        if fmt == "dbc":
            try:
                return dbc_to_codec_json(text, filename=filename, mode=dbc_mode)
            except CanCodecDbcError as exc:
                detail: dict[str, Any] = {
                    "reason": exc.reason or "invalid-dbc",
                    "filename": exc.filename,
                    "message_name": exc.message_name,
                    "signal_name": exc.signal_name,
                    "line": exc.line,
                }
                raise Refused(422, "invalid-codec", str(exc), detail) from None
        if fmt == "yaml":
            try:
                return yaml_to_codec_json(text, filename=filename)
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
        return parsed

    def _register_sync(
        self,
        req: CanCodecRegisterFileRequest | CanCodecRegisterTextRequest,
        raw_file: object = _UNSET,
    ) -> dict[str, Any]:
        self._require_registry()
        network = _validate_network_name(req.network)

        if isinstance(req, CanCodecRegisterFileRequest):
            target_file = req.file if raw_file is _UNSET else raw_file
            try:
                cfg_file = self._root.resolve_codec(target_file)
            except PathRejected as exc:
                status = 404 if exc.code == "file-not-found" else 400
                raise Refused(status, exc.code, str(exc)) from None
            fmt, canonical = self._read_and_convert_file(
                cfg_file,
                fmt_override=req.format,
                mode_override=req.mode,
            )
            filename = cfg_file.relative
            source_kind: Literal["file", "text"] = "file"
            rel_file: str | None = cfg_file.relative
        else:
            filename = _validate_display_filename(req.filename)
            fmt_inferred = req.format if req.format is not None else _infer_format(filename)
            if fmt_inferred is None:
                raise Refused(
                    400,
                    "invalid-field",
                    f"format is required when filename {filename!r} does not end with .yaml, .yml, .dbc, or .json",
                )
            fmt = fmt_inferred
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
            canonical = self._convert_text_to_canonical(
                text=text,
                filename=filename,
                fmt=fmt,
                dbc_mode=req.mode if req.mode is not None else "auto",
            )
            source_kind = "text"
            rel_file = None

        meta = _SourceMeta(
            network=network,
            format=fmt,
            source_kind=source_kind,
            file=rel_file,
            origin="user",
        )
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            if self._registry is None:
                raise Refused(
                    503,
                    "codec-unavailable",
                    self._unavailable_reason or "CAN signal codec native library is unavailable",
                )
            self._next_id += 1
            source_id = f"codec-{self._next_id}"
            try:
                summary = self._registry.register_json(network, canonical, filename=filename, source_id=source_id)
            except CanCodecConflictError as exc:
                raise Refused(
                    409,
                    "codec-conflict",
                    str(exc),
                    {"conflicts": exc.conflicts},
                ) from None
            except CanCodecError as exc:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                raise Refused(
                    422,
                    "invalid-codec",
                    str(exc),
                    {"reason": "invalid-schema", "filename": filename},
                ) from None
            self._meta[source_id] = meta
            if rel_file is not None:
                self._dismissed_config_codecs = {
                    entry
                    for entry in self._dismissed_config_codecs
                    if not (entry[1] == network and entry[2] == rel_file)
                }

        return {
            "codec_revision": int(summary.get("codec_revision", 0)),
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

    def _record_dismissed_locked(self, meta: _SourceMeta | None) -> None:
        if (
            meta is not None
            and meta.origin == "config"
            and meta.config_file is not None
            and meta.file is not None
        ):
            self._dismissed_config_codecs.add((meta.config_file, meta.network, meta.file))

    def _unregister_sync(self, req: CanCodecUnregisterRequest) -> dict[str, Any]:
        if req.id is not None:
            if _has_control_char(req.id):
                raise Refused(400, "invalid-field", "id must not contain control characters")
            with self._lock:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down")
                if self._registry is None:
                    raise Refused(
                        503,
                        "codec-unavailable",
                        self._unavailable_reason or "CAN signal codec native library is unavailable",
                    )
                try:
                    codec_revision = self._registry.unregister_with_revision(req.id)
                except CanCodecNotFoundError as exc:
                    raise Refused(404, "not-found", str(exc), {"id": req.id}) from None
                except CanCodecError as exc:
                    if self._closed:
                        raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                    raise Refused(400, "invalid-field", str(exc)) from None
                meta = self._meta.pop(req.id, None)
                self._record_dismissed_locked(meta)
            return {"codec_revision": codec_revision, "instance": self._instance, "removed_ids": [req.id]}

        target_net = _validate_network_name(req.network) if req.network is not None else None
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            if self._registry is None:
                raise Refused(
                    503,
                    "codec-unavailable",
                    self._unavailable_reason or "CAN signal codec native library is unavailable",
                )
            try:
                codec_revision, removed = self._registry.clear_with_revision(target_net)
            except CanCodecError as exc:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                raise Refused(400, "invalid-field", str(exc)) from None
            for sid in removed:
                meta = self._meta.pop(sid, None)
                self._record_dismissed_locked(meta)
        return {"codec_revision": codec_revision, "instance": self._instance, "removed_ids": removed}

    async def unregister(self, req: CanCodecUnregisterRequest) -> dict[str, Any]:
        """Remove one registered codec by id, all codecs on one network, or all codecs."""
        return await asyncio.to_thread(self._unregister_sync, req)

    def _sync_config_codecs_sync(self, config_file: str, check_result: Mapping[str, Any]) -> None:
        if not config_file:
            return
        with self._sync_lock:
            with self._lock:
                if self._closed or self._registry is None:
                    return
                config_switched = self._active_config_file != config_file

            res_status = check_result.get("result")
            raw_networks = check_result.get("networks")
            if not isinstance(raw_networks, list) or (
                res_status in ("unreadable", "usage") and not raw_networks
            ):
                if config_switched:
                    with self._lock:
                        if self._closed or self._registry is None:
                            return
                        self._active_config_file = config_file
                        self._dismissed_config_codecs.clear()
                        self._sync_warnings = []
                        stale_ids = [sid for sid, m in self._meta.items() if m.origin == "config"]
                        for sid in stale_ids:
                            try:
                                self._registry.unregister_with_revision(sid)
                            except CanCodecError:
                                pass
                            self._meta.pop(sid, None)
                return

            config_parent = config_file.rpartition("/")[0]
            declared: list[tuple[str, str, CanCodecDbcMode]] = []
            seen_decl: set[tuple[str, str]] = set()
            for net_obj in raw_networks:
                if not isinstance(net_obj, Mapping):
                    continue
                net_name = net_obj.get("name")
                if not isinstance(net_name, str) or not net_name.strip() or _has_control_char(net_name):
                    continue
                raw_codecs = net_obj.get("codecs")
                if not isinstance(raw_codecs, list):
                    continue
                for c_obj in raw_codecs:
                    if not isinstance(c_obj, Mapping):
                        continue
                    raw_file = c_obj.get("file")
                    if not isinstance(raw_file, str):
                        continue
                    raw_mode = c_obj.get("dbc_mode", "auto")
                    dbc_mode: CanCodecDbcMode = (
                        raw_mode if raw_mode in ("auto", "raw", "j1939") else "auto"
                    )
                    key = (net_name, raw_file)
                    if key not in seen_decl:
                        seen_decl.add(key)
                        declared.append((net_name, raw_file, dbc_mode))

            warnings: list[dict[str, str]] = []
            resolved_entries: list[tuple[str, ConfigFile, CanCodecDbcMode, _CodecFingerprint]] = []
            for net_name, raw_file, dbc_mode in declared:
                display_file = raw_file or "(empty)"
                try:
                    self._root.parts(raw_file)
                    rel_candidate = f"{config_parent}/{raw_file}" if config_parent else raw_file
                    cfg_file = self._root.resolve_codec(rel_candidate)
                    st = cfg_file.absolute.stat()
                except PathRejected as exc:
                    warnings.append({
                        "network": net_name,
                        "file": display_file,
                        "code": exc.code,
                        "message": str(exc),
                    })
                    continue
                except OSError as exc:
                    warnings.append({
                        "network": net_name,
                        "file": display_file,
                        "code": "file-not-found",
                        "message": str(exc),
                    })
                    continue
                fp: _CodecFingerprint = (net_name, cfg_file.relative, st.st_mtime_ns, st.st_size, dbc_mode)
                resolved_entries.append((net_name, cfg_file, dbc_mode, fp))

            with self._lock:
                if self._closed or self._registry is None:
                    return
                if self._active_config_file != config_file:
                    self._active_config_file = config_file
                    self._dismissed_config_codecs.clear()
                dismissed_snapshot = set(self._dismissed_config_codecs)
                existing_config_by_key: dict[tuple[str, str], tuple[str, _SourceMeta]] = {
                    (m.network, m.file): (sid, m)
                    for sid, m in self._meta.items()
                    if m.origin == "config" and m.file is not None
                }

            active_entries: list[tuple[str, ConfigFile, CanCodecDbcMode, _CodecFingerprint]] = []
            desired_fingerprints: dict[tuple[str, str], _CodecFingerprint] = {}
            for net_name, cfg_file, dbc_mode, fp in resolved_entries:
                if (config_file, net_name, cfg_file.relative) in dismissed_snapshot:
                    continue
                active_entries.append((net_name, cfg_file, dbc_mode, fp))
                desired_fingerprints[(net_name, cfg_file.relative)] = fp

            # Pre-parse only new or modified files outside `self._lock`; unchanged fingerprints do 0 disk reads.
            prepared_to_register: list[
                tuple[str, ConfigFile, CanCodecFormat, dict[str, Any], _CodecFingerprint]
            ] = []
            for net_name, cfg_file, dbc_mode, fp in active_entries:
                existing = existing_config_by_key.get((net_name, cfg_file.relative))
                if existing is not None and existing[1].fingerprint == fp:
                    continue
                inferred_fmt = _infer_format(cfg_file.relative)
                mode_arg: CanCodecDbcMode | None = dbc_mode if inferred_fmt == "dbc" else None
                try:
                    fmt, canonical = self._read_and_convert_file(
                        cfg_file,
                        fmt_override=None,
                        mode_override=mode_arg,
                    )
                except Refused as exc:
                    warnings.append({
                        "network": net_name,
                        "file": cfg_file.relative,
                        "code": exc.code,
                        "message": str(exc),
                    })
                    continue
                prepared_to_register.append((net_name, cfg_file, fmt, canonical, fp))

            with self._lock:
                if self._closed or self._registry is None:
                    return
                # Unregister stale or modified `origin == "config"` entries while preserving `"user"` codecs.
                stale_sids = [
                    sid
                    for sid, m in self._meta.items()
                    if m.origin == "config"
                    and (
                        m.file is None
                        or desired_fingerprints.get((m.network, m.file)) != m.fingerprint
                    )
                ]
                for sid in stale_sids:
                    try:
                        self._registry.unregister_with_revision(sid)
                    except CanCodecError:
                        pass
                    self._meta.pop(sid, None)

                for net_name, cfg_file, fmt, canonical, fp in prepared_to_register:
                    if (config_file, net_name, cfg_file.relative) in self._dismissed_config_codecs:
                        continue
                    already = any(
                        m.origin == "config" and m.fingerprint == fp
                        for m in self._meta.values()
                    )
                    if already:
                        continue
                    self._next_id += 1
                    source_id = f"codec-{self._next_id}"
                    try:
                        self._registry.register_json(
                            net_name,
                            canonical,
                            filename=cfg_file.relative,
                            source_id=source_id,
                        )
                    except CanCodecConflictError as exc:
                        warnings.append({
                            "network": net_name,
                            "file": cfg_file.relative,
                            "code": "codec-conflict",
                            "message": str(exc),
                        })
                        continue
                    except CanCodecError as exc:
                        warnings.append({
                            "network": net_name,
                            "file": cfg_file.relative,
                            "code": "invalid-codec",
                            "message": str(exc),
                        })
                        continue
                    self._meta[source_id] = _SourceMeta(
                        network=net_name,
                        format=fmt,
                        source_kind="file",
                        file=cfg_file.relative,
                        origin="config",
                        config_file=config_file,
                        fingerprint=fp,
                    )

                self._sync_warnings = warnings

    async def sync_config_codecs(self, config_file: str, check_result: Mapping[str, Any]) -> None:
        """Synchronize `origin == 'config'` codecs from `check --json` `networks[].codecs` metadata."""
        if not config_file or not isinstance(check_result, Mapping):
            return
        await asyncio.to_thread(self._sync_config_codecs_sync, config_file, check_result)

    def _decode_sync(
        self,
        req: CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request,
    ) -> dict[str, Any]:
        network = _validate_network_name(req.network)
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            if self._registry is None:
                raise Refused(
                    503,
                    "codec-unavailable",
                    self._unavailable_reason or "CAN signal codec native library is unavailable",
                )
            try:
                if isinstance(req, CanCodecDecodeRawRequest):
                    return self._registry.decode_raw(
                        network=network,
                        can_id=req.can_id,
                        extended=req.extended,
                        rtr=req.rtr,
                        data=req.data,
                    )
                return self._registry.decode_j1939(
                    network=network,
                    pgn=req.pgn,
                    sa=req.sa,
                    da=req.da,
                    status=req.status,
                    transport=req.transport,
                    expected_length=req.expected_length,
                    data=req.data,
                )
            except CanCodecError as exc:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                raise Refused(400, "invalid-field", str(exc)) from None

    async def decode(
        self,
        req: CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request,
    ) -> dict[str, Any]:
        """Statelessly decode one Raw CAN frame or J1939 message row against registered definitions."""
        return await asyncio.to_thread(self._decode_sync, req)

    def _decode_batch_sync(self, req: CanCodecDecodeBatchRequest) -> dict[str, Any]:
        if len(req.items) > MAX_DECODE_BATCH_ITEMS:
            raise Refused(
                400,
                "invalid-field",
                f"items exceeds maximum batch size {MAX_DECODE_BATCH_ITEMS}",
            )
        items: list[dict[str, Any]] = []
        for row in req.items:
            network = _validate_network_name(row.network)
            if isinstance(row, CanCodecDecodeRawRequest):
                items.append({
                    "kind": "raw",
                    "network": network,
                    "can_id": row.can_id,
                    "extended": row.extended,
                    "rtr": row.rtr,
                    "data": row.data,
                })
            else:
                items.append({
                    "kind": "j1939",
                    "network": network,
                    "pgn": row.pgn,
                    "sa": row.sa,
                    "da": row.da,
                    "status": row.status,
                    "data": row.data,
                })
        with self._lock:
            if self._closed:
                raise Refused(503, "shutting-down", "the GUI server is shutting down")
            if self._registry is None:
                raise Refused(
                    503,
                    "codec-unavailable",
                    self._unavailable_reason or "CAN signal codec native library is unavailable",
                )
            try:
                return self._registry.decode_summary_batch(items, max_signals=req.max_signals)
            except CanCodecError as exc:
                if self._closed:
                    raise Refused(503, "shutting-down", "the GUI server is shutting down") from None
                raise Refused(400, "invalid-field", str(exc)) from None

    async def decode_batch(self, req: CanCodecDecodeBatchRequest) -> dict[str, Any]:
        """Decode a heterogeneous batch of Raw CAN frames and/or J1939 messages into list summaries."""
        return await asyncio.to_thread(self._decode_batch_sync, req)

    def _decode_batch_nonfatal(self, batch_req: list[dict[str, Any]]) -> tuple[int, list[Any] | None]:
        with self._lock:
            if self._closed or self._registry is None:
                return 0, None
            try:
                res = self._registry.decode_summary_batch(batch_req)
            except CanCodecError:
                return 0, None
            return int(res["codec_revision"]), list(res["items"])

    def _attach_frames_sync(self, payload: dict[str, Any]) -> dict[str, Any]:
        rows = payload.get("items") or []
        batch_req = [
            {
                "kind": "raw",
                "network": r["network"],
                "can_id": r["id"],
                "extended": bool(r["extended"]),
                "rtr": bool(r["rtr"]),
                "data": r.get("data", ""),
            }
            for r in rows
        ]
        codec_rev, summaries = self._decode_batch_nonfatal(batch_req)
        if summaries is None:
            return {
                **payload,
                "codec_revision": 0,
                "items": [{**r, "decode": None} for r in rows],
            }
        return {
            **payload,
            "codec_revision": codec_rev,
            "items": [{**r, "decode": summaries[i]} for i, r in enumerate(rows)],
        }

    async def attach_frames_decode(self, payload: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(self._attach_frames_sync, payload)

    def _attach_latest_sync(self, payload: dict[str, Any]) -> dict[str, Any]:
        entries = payload.get("entries") or []
        batch_req = [
            {
                "kind": "raw",
                "network": e["latest"]["network"],
                "can_id": e["latest"]["id"],
                "extended": bool(e["latest"]["extended"]),
                "rtr": bool(e["latest"]["rtr"]),
                "data": e["latest"].get("data", ""),
            }
            for e in entries
        ]
        codec_rev, summaries = self._decode_batch_nonfatal(batch_req)
        if summaries is None:
            return {
                **payload,
                "codec_revision": 0,
                "entries": [{**e, "latest": {**e["latest"], "decode": None}} for e in entries],
            }
        return {
            **payload,
            "codec_revision": codec_rev,
            "entries": [{**e, "latest": {**e["latest"], "decode": summaries[i]}} for i, e in enumerate(entries)],
        }

    async def attach_latest_decode(self, payload: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(self._attach_latest_sync, payload)

    def _attach_j1939_sync(self, payload: dict[str, Any]) -> dict[str, Any]:
        rows = payload.get("items") or []
        batch_req = [
            {
                "kind": "j1939",
                "network": r["network"],
                "pgn": r.get("pgn"),
                "sa": r["sa"],
                "da": r.get("da"),
                "status": r["status"],
                "data": r.get("data", ""),
            }
            for r in rows
        ]
        codec_rev, summaries = self._decode_batch_nonfatal(batch_req)
        if summaries is None:
            return {
                **payload,
                "codec_revision": 0,
                "items": [{**r, "decode": None} for r in rows],
            }
        return {
            **payload,
            "codec_revision": codec_rev,
            "items": [{**r, "decode": summaries[i]} for i, r in enumerate(rows)],
        }

    async def attach_j1939_decode(self, payload: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(self._attach_j1939_sync, payload)
