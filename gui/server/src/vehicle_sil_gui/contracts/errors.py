"""Centralized error code catalog, error response envelopes, and validation error formatting."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Any, TypeVar

from pydantic import BaseModel, ValidationError

from .base import ContractModel, NonEmptyStr

_M = TypeVar("_M", bound=ContractModel)


class ErrorCode(StrEnum):
    """Stable lowercase-hyphenated error codes across HTTP and WebSocket protocol v7."""

    http_status: int | None

    def __new__(cls, value: str, http_status: int | None = None) -> ErrorCode:
        obj = str.__new__(cls, value)
        obj._value_ = value
        obj.http_status = http_status
        return obj

    # HTTP 400
    INVALID_JSON = ("invalid-json", 400)
    INVALID_FIELD = ("invalid-field", 400)
    INVALID_PATH = ("invalid-path", 400)
    OUTSIDE_ROOT = ("outside-root", 400)
    NOT_A_CONFIGURATION = ("not-a-configuration", 400)
    UNKNOWN_PARTICIPANT = ("unknown-participant", 400)
    UNKNOWN_NETWORK = ("unknown-network", 400)
    TARGET_NOT_LISTED = ("target-not-listed", 400)
    SCENARIO_NOT_LISTED = ("scenario-not-listed", 400)
    UNSUPPORTED = ("unsupported", 400)
    UNKNOWN_VARIABLE = ("unknown-variable", 400)
    NOT_WRITABLE = ("not-writable", 400)
    WRITE_REFUSED = ("write-refused", 400)
    # HTTP 401
    UNAUTHORIZED = ("unauthorized", 401)
    # HTTP 403
    FORBIDDEN_HOST = ("forbidden-host", 403)
    FORBIDDEN_ORIGIN = ("forbidden-origin", 403)
    CORS_NOT_ALLOWED = ("cors-not-allowed", 403)
    SAVE_DISABLED = ("save-disabled", 403)
    COMMANDS_CHANGED = ("commands-changed", 403)
    # HTTP 404
    FILE_NOT_FOUND = ("file-not-found", 404)
    NOT_FOUND = ("not-found", 404)
    NO_TIMELINE = ("no-timeline", 404)
    # HTTP 405
    METHOD_NOT_ALLOWED = ("method-not-allowed", 405)
    # HTTP 409
    ALREADY_RUNNING = ("already-running", 409)
    CAN_MONITOR_ACTIVE = ("can-monitor-active", 409)
    STARTING = ("starting", 409)
    NOT_RUNNING = ("not-running", 409)
    NOT_PAUSED = ("not-paused", 409)
    SNAPSHOT_INCONSISTENT = ("snapshot-inconsistent", 409)
    SNAPSHOT_UNAVAILABLE = ("snapshot-unavailable", 409)
    FUTURE_PAUSE = ("future-pause", 409)
    STEP_IN_PROGRESS = ("step-in-progress", 409)
    WRITE_IN_PROGRESS = ("write-in-progress", 409)
    INTERRUPTED = ("interrupted", 409)
    LAUNCHER_UNSUPPORTED = ("launcher-unsupported", 409)
    SELECTION_STALE = ("selection-stale", 409)
    CHANNEL_IN_USE = ("channel-in-use", 409)
    SCENARIO_RUNNING = ("scenario-running", 409)
    RESET_PARAMETERS_UNAVAILABLE = ("reset-parameters-unavailable", 409)
    SESSION_CHANGED = ("session-changed", 409)
    CONFIG_CHANGED = ("config-changed", 409)
    CONFIG_BUSY = ("config-busy", 409)
    VARIABLES_NOT_READY = ("variables-not-ready", 409)
    CODEC_CONFLICT = ("codec-conflict", 409)
    RUN_ACTIVE = ("run-active", 409)
    ALREADY_EXISTS = ("already-exists", 409)
    # HTTP 413
    TOO_LARGE = ("too-large", 413)
    TEXT_TOO_LARGE = ("text-too-large", 413)
    CONFIG_TOO_LARGE = ("config-too-large", 413)
    # HTTP 415
    UNSUPPORTED_MEDIA_TYPE = ("unsupported-media-type", 415)
    # HTTP 422
    CHECK_FAILED = ("check-failed", 422)
    CONFIG_UNREADABLE = ("config-unreadable", 422)
    INVALID_CODEC = ("invalid-codec", 422)
    INVALID_SCENARIO = ("invalid-scenario", 422)
    EXPORT_FORMAT_ERROR = ("export-format-error", 422)
    # HTTP 500
    INTERNAL = ("internal", 500)
    REQUEST_FILE = ("request-file", 500)
    # HTTP 502
    LAUNCHER_START = ("launcher-start", 502)
    LAUNCHER_OUTPUT = ("launcher-output", 502)
    WRITE_FAILED = ("write-failed", 502)
    SNAPSHOT_FAILED = ("snapshot-failed", 502)
    # HTTP 503
    LAUNCHER_UNUSABLE = ("launcher-unusable", 503)
    CONTROL_CREDENTIALS = ("control-credentials", 503)
    CHECK_BUSY = ("check-busy", 503)
    WRITE_BUSY = ("write-busy", 503)
    SHUTTING_DOWN = ("shutting-down", 503)
    TOO_MANY_CONNECTIONS = ("too-many-connections", 503)
    CODEC_UNAVAILABLE = ("codec-unavailable", 503)
    # HTTP 504
    CHECK_TIMEOUT = ("check-timeout", 504)
    WRITE_TIMEOUT = ("write-timeout", 504)
    SNAPSHOT_TIMEOUT = ("snapshot-timeout", 504)
    STEP_TIMEOUT = ("step-timeout", 504)
    COMMAND_TIMEOUT = ("command-timeout", 504)
    # WebSocket / run problem codes
    INVALID_MESSAGE = "invalid-message"
    INVALID_WATCH = "invalid-watch"
    TOO_MANY_WATCHES = "too-many-watches"
    BAD_EVENT = "bad-event"
    KEPT_LIMIT = "kept-limit"
    NO_RESULT = "no-result"
    OUTPUT_LEFT_OPEN = "output-left-open"
    STOP_NOT_DELIVERED = "stop-not-delivered"
    STOP_ESCALATED = "stop-escalated"
    LAUNCHER_SILENT = "launcher-silent"
    LAUNCHER_STDERR = "launcher-stderr"
    SEQ_ORDER = "seq-order"
    SEQ_GAP = "seq-gap"
    LINE_TOO_LONG = "line-too-long"
    EVENTS_FORMAT = "events-format"


HTTP_ERROR_CODES: dict[ErrorCode, int] = {c: c.http_status for c in ErrorCode if c.http_status is not None}


class ErrorBody(ContractModel):
    code: NonEmptyStr
    message: NonEmptyStr
    detail: dict[str, Any] | list[Any] | None


class ErrorResponse(ContractModel):
    error: ErrorBody


def error_payload(code: str, message: str, detail: Any = None) -> dict[str, Any]:
    return {"error": {"code": code, "message": message, "detail": detail}}


def model_allowed_fields(model: type[BaseModel]) -> tuple[str, ...]:
    return tuple(info.alias or name for name, info in model.model_fields.items())


def format_validation_error(
    exc: ValidationError,
    *,
    endpoint: str | None = None,
    allowed_fields: Sequence[str] | None = None,
    extra_with_text: bool = False,
) -> tuple[str, str]:
    """Formats a Pydantic ValidationError into `(code, message)` preserving legacy client phrasing."""
    errors = exc.errors()
    if endpoint and allowed_fields is not None:
        extras = sorted({
            str(e["loc"][0])
            for e in errors
            if e["type"] == "extra_forbidden" and len(e["loc"]) == 1
        })
        if extras:
            names = ", ".join(repr(k) for k in extras)
            takes = ", ".join(allowed_fields)
            if extra_with_text:
                return (
                    ErrorCode.INVALID_FIELD,
                    f"{endpoint} takes no {names} together with text: a check of unsaved text checks the "
                    f"configuration only; the fields it takes with text are {takes}",
                )
            return (
                ErrorCode.INVALID_FIELD,
                f"{endpoint} takes no {names}: the fields it takes are {takes}",
            )
    parts: list[str] = []
    for err in errors:
        loc_parts = [str(p) for p in err["loc"] if p != "__root__"]
        msg = err["msg"].removeprefix("Value error, ")
        if err["type"] == "missing" and loc_parts:
            parts.append(f"{'.'.join(loc_parts)} is missing")
        elif loc_parts and not msg.startswith(loc_parts[0]):
            parts.append(f"{'.'.join(loc_parts)}: {msg}")
        else:
            parts.append(msg)
    return ErrorCode.INVALID_FIELD, "; ".join(parts) or "invalid field"


def validate_model_defer_file(
    model: type[_M],
    body: Mapping[str, Any],
) -> tuple[_M, object]:
    """Validates `body` with `model` while deferring invalid/missing `file` and non-string `scenario` to path checks."""
    raw_file = body.get("file")
    patched: dict[str, Any] | None = None
    if not (isinstance(raw_file, str) and raw_file):
        patched = {**body, "file": "__deferred__"}
    if "scenario" in model.model_fields and "scenario" in body:
        raw_scenario = body["scenario"]
        if raw_scenario is not None and not isinstance(raw_scenario, str):
            patched = {**(patched if patched is not None else body), "scenario": "__deferred__"}
    return model.model_validate(patched if patched is not None else body), raw_file
