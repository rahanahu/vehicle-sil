# SPDX-License-Identifier: MIT
"""Pure standard-library protocol constants, request-file serialization, and Events v4 NDJSON command
builders shared between `vehicle_sil_control` and `vehicle_sil_gui` (`python -S` safe)."""
from __future__ import annotations

import json
import math
import os
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Literal, Union

from .sim_time import NS_PER_MS, SimTime

EVENTS_FORMAT: int = 4
REQUEST_VERSION: int = 1
REQUEST_VERSION_KEY: str = "vehicle_sil_run_request"

SPEED_MIN: float = 0.000001
SPEED_MAX: float = 1000000.0
STEP_MS_MAX: int = 10 ** 12
RECORD_AFTER_FAIL_MS_MIN: int = 1
RECORD_AFTER_FAIL_MS_MAX: int = 600_000
TIME_COMMANDS: tuple[str, ...] = ("pause", "resume", "step", "run_until", "speed")
MAX_COMMAND_ID: int = 1 << 53
MAX_ID: int = MAX_COMMAND_ID
MAX_COMMAND_LINE: int = 64 * 1024
PEER_NAME_MAX_BYTES: int = 256
INITIAL_INPUTS_MAX_ENTRIES: int = 4096
INT64_MIN: int = -(1 << 63)
INT64_MAX: int = (1 << 63) - 1

NO_CONNECTION: str = "none"

HELLO_FORMAT_KEY: str = "vehicle_sil_events"
HELLO_LAUNCHER_KEY: str = "launcher"
RUN_KEY: str = "run"

EXIT_IDLE_EOF: int = 0
EXIT_USAGE: int = 4
EXIT_CONTAMINATED: int = 6
EXIT_INTERRUPTED: int = 130

REASON_RUN_REQUIRED: str = "run-required"
REASON_RUN_CHANGED: str = "run-changed"
REASON_BUSY: str = "busy"
REASON_NOT_PREPARED: str = "not-prepared"
REASON_CONTAMINATED: str = "contaminated"
REASON_TRACE_ENABLED: str = "trace-enabled"
REASON_SCENARIOS_NOT_ALLOWED: str = "scenarios-not-allowed"
REASON_SCENARIO_BUSY: str = "scenario-busy"
REASON_SCENARIO_CHECK_FAILED: str = "scenario-check-failed"
REASON_TIMEOUT: str = "timeout"
REASON_SEND_TIMEOUT_UNSENT: str = "send-timeout-unsent"
REASON_SEND_TIMEOUT_UNKNOWN: str = "send-timeout-unknown"
REASON_REPLY_TIMEOUT_UNKNOWN: str = "reply-timeout-unknown"
REASON_STREAM_POISONED: str = "stream-poisoned"
REASON_REAP_UNCONFIRMED: str = "reap-unconfirmed"
REASON_STOP_UNKNOWN: str = "stop-unknown"


class InvalidRequest(ValueError):
    """A run/check/time request body failed schema or range validation."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def validate_command_id(command_id: Any) -> int:
    """Validate an Events v4 command ID (`0 <= id <= MAX_COMMAND_ID`, exact `int`, not `bool`)."""
    if isinstance(command_id, bool) or not isinstance(command_id, int):
        raise TypeError("id must be an int")
    exact = command_id if type(command_id) is int else int.__int__(command_id)
    if exact < 0 or exact > MAX_COMMAND_ID:
        raise ValueError(f"id must be between 0 and {MAX_COMMAND_ID}")
    return exact


def validate_name_sequence(seq: Sequence[str], name: str, *, kind: str = "participant names") -> list[str]:
    if isinstance(seq, (str, bytes, bytearray, memoryview)):
        raise TypeError(f"{name} must be a sequence of {kind}, not {type(seq).__name__}")
    out: list[str] = []
    for item in seq:
        if not isinstance(item, str):
            raise ValueError(f"{name} elements must be non-empty strings")
        exact = item if type(item) is str else str.__str__(item)
        if not exact:
            raise ValueError(f"{name} elements must be non-empty strings")
        out.append(exact)
    return out


def _validate_single_line_utf8_name(value: Any, name: str) -> str:
    if not isinstance(value, str):
        raise TypeError(f"{name} must be a str, got {type(value).__name__}")
    exact = value if type(value) is str else str.__str__(value)
    if not exact:
        raise ValueError(f"{name} must be a non-empty string")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in exact):
        raise ValueError(f"{name} must be UTF-8 text on one line without control characters")
    try:
        encoded = exact.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError(f"{name} must be valid UTF-8 (no lone surrogates)") from exc
    if len(encoded) > PEER_NAME_MAX_BYTES:
        raise ValueError(f"{name} exceeds {PEER_NAME_MAX_BYTES} bytes (got {len(encoded)})")
    return exact


def validate_peer_name(value: Any, name: str = "peer") -> str:
    """Validate a single-peer participant name (non-empty single-line UTF-8, `<= PEER_NAME_MAX_BYTES` bytes)."""
    return _validate_single_line_utf8_name(value, name)


def validate_initial_input_scalar(
    value: Any,
    *,
    key: str,
    name: str = "initial_inputs",
) -> Union[bool, int, float]:
    """Validate and normalize one `initial_inputs` scalar (`bool`, signed 64-bit `int`, or finite `float`)."""
    if isinstance(value, bool):
        return bool(value)
    if isinstance(value, int):
        exact_int = value if type(value) is int else int.__int__(value)
        if exact_int < INT64_MIN or exact_int > INT64_MAX:
            raise ValueError(
                f"{name} value for {key!r} must be in signed 64-bit range [{INT64_MIN}, {INT64_MAX}], "
                f"got {exact_int}"
            )
        return exact_int
    if isinstance(value, float):
        exact_float = value if type(value) is float else float.__float__(value)
        if not math.isfinite(exact_float):
            raise ValueError(f"{name} value for {key!r} must be finite, got {exact_float!r}")
        return exact_float
    raise TypeError(
        f"{name} value for {key!r} must be a bool, int, or finite float, "
        f"got {type(value).__name__}"
    )


def validate_initial_inputs(
    values: Any,
    name: str = "initial_inputs",
) -> dict[str, Union[bool, int, float]]:
    """Validate `initial_inputs` mapping (variable names to `bool`, signed 64-bit `int`, or finite `float`)."""
    if not isinstance(values, Mapping):
        raise TypeError(f"{name} must be a mapping, got {type(values).__name__}")
    if len(values) > INITIAL_INPUTS_MAX_ENTRIES:
        raise ValueError(f"{name} supports at most {INITIAL_INPUTS_MAX_ENTRIES} entries (got {len(values)})")
    out: dict[str, Union[bool, int, float]] = {}
    for raw_key, raw_value in values.items():
        if len(out) >= INITIAL_INPUTS_MAX_ENTRIES:
            raise ValueError(f"{name} supports at most {INITIAL_INPUTS_MAX_ENTRIES} entries")
        key = _validate_single_line_utf8_name(raw_key, f"{name} key")
        if key in out:
            raise ValueError(f"{name} contains duplicate key {key!r} after string normalization")
        out[key] = validate_initial_input_scalar(raw_value, key=key, name=name)
    return out


def validate_samples(value: Any, name: str = "samples") -> Union[Literal["every_step"], list[str]]:
    """Validate `samples` (`'every_step'` or a non-empty sequence of non-empty participant names).

    Deduplicates sequence elements preserving first-seen order and normalizes string subclasses.
    """
    if isinstance(value, str):
        exact = value if type(value) is str else str.__str__(value)
        if exact == "every_step":
            return "every_step"
        if exact:
            raise ValueError(
                f"{name} must be 'every_step' or a non-empty sequence of participant names, "
                f"got {exact!r} (hint: pass [{exact!r}] for a single participant)"
            )
        raise ValueError(f"{name} must be 'every_step' or a non-empty sequence of participant names, got ''")
    if isinstance(value, (bytes, bytearray, memoryview)) or not isinstance(value, Sequence):
        raise TypeError(
            f"{name} must be 'every_step' or a sequence of participant names, got {type(value).__name__}"
        )
    out = validate_name_sequence(value, name)
    if not out:
        raise ValueError(f"{name} must be a non-empty sequence of participant names, not an empty sequence")
    return list(dict.fromkeys(out))


def validate_ms_int(value: Any, name: str) -> int:
    if isinstance(value, SimTime):
        raise TypeError(
            f"{name} must be an int (milliseconds), got {value!r}; "
            f"host timeout *_ms arguments take integer milliseconds (SimTime is for virtual simulation time)"
        )
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an int (milliseconds), got {type(value).__name__}")
    return value


def validate_ms_or_sim_time(
    value: Any,
    name: str,
    *,
    min_ms: int | None = None,
    max_ms: int | None = None,
) -> int:
    """Validate an integer millisecond value or whole-millisecond `SimTime`, returning `int` ms."""
    if isinstance(value, SimTime):
        if value.ns % NS_PER_MS != 0:
            raise ValueError(
                f"{name} requires whole milliseconds (no sub-millisecond remainder), "
                f"got {value!r} ({value.ns} ns)"
            )
        ms_value = value.ns // NS_PER_MS
    elif isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an int (milliseconds) or SimTime, got {type(value).__name__}")
    else:
        ms_value = value

    if min_ms is not None and max_ms is not None:
        if ms_value < min_ms or ms_value > max_ms:
            raise ValueError(f"{name} must be between {min_ms} and {max_ms} ms, got {ms_value}")
    elif min_ms is not None and ms_value < min_ms:
        raise ValueError(f"{name} must be >= {min_ms} ms, got {ms_value}")
    elif max_ms is not None and ms_value > max_ms:
        raise ValueError(f"{name} must be <= {max_ms} ms, got {ms_value}")
    return ms_value


def validate_record_after_fail_ms(value: Any) -> int:
    return validate_ms_or_sim_time(
        value,
        "record_after_fail_ms",
        min_ms=RECORD_AFTER_FAIL_MS_MIN,
        max_ms=RECORD_AFTER_FAIL_MS_MAX,
    )


def speed_argument(speed: float | str) -> str:
    """A speed as --speed and the speed command take it: max, or the shortest exact decimal."""
    if speed == "max":
        return "max"
    text = repr(float(speed))
    return text[:-2] if text.endswith(".0") else text


def encode_ndjson(payload: Mapping[str, Any]) -> bytes:
    """Compact ASCII JSON bytes for one NDJSON command (without trailing newline)."""
    text = json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    return text.encode("ascii")


def command_line(command: Mapping[str, Any], *, run_id: str | None = None) -> bytes:
    """The line written to the launcher's standard input for a validated time command."""
    if command["command"] == "speed":
        value = command["value"]
        text = '"max"' if value == "max" else speed_argument(value)
        number = f',"id":{command["id"]}' if "id" in command else ""
        run_part = f',"run":{json.dumps(run_id)}' if run_id is not None else ""
        return f'{{"command":"speed","value":{text}{number}{run_part}}}\n'.encode()
    payload = {**command, "run": run_id} if run_id is not None else dict(command)
    return (json.dumps(payload, separators=(",", ":")) + "\n").encode()


def stop_command_line(
    run_id: str | None = None,
    *,
    force: bool | None = None,
    command_id: int | None = None,
) -> bytes:
    """The line written to the launcher's standard input to ask the current run to stop."""
    if run_id is None and force is None and command_id is None:
        return b'{"command":"stop"}\n'
    payload: dict[str, object] = {"command": "stop"}
    if run_id is not None:
        payload["run"] = run_id
    if force is not None:
        payload["force"] = force
    if command_id is not None:
        payload["id"] = validate_command_id(command_id)
    return encode_ndjson(payload) + b"\n"


def serve_run_payload(
    request: str | os.PathLike | None = None,
    timeline: str | os.PathLike | None = None,
    command_id: int | None = None,
    *,
    intent: Mapping[str, Any] | None = None,
    peer: str | None = None,
    initial_inputs: Mapping[str, Union[bool, int, float]] | None = None,
) -> dict[str, Any]:
    """Builds the dict payload for an Events v4 `run` command."""
    if initial_inputs is not None and peer is None:
        raise ValueError("initial_inputs requires peer")
    payload: dict[str, Any] = {"command": "run"}
    if command_id is not None:
        payload["id"] = validate_command_id(command_id)
    if request is not None:
        payload["request"] = os.fspath(request)
    if intent is not None:
        payload["intent"] = dict(intent)
    if timeline is not None:
        payload["timeline"] = os.fspath(timeline)
    if peer is not None:
        payload["peer"] = validate_peer_name(peer)
    if initial_inputs is not None:
        payload["initial_inputs"] = validate_initial_inputs(initial_inputs)
    return payload


def _encode_serve_run(payload: dict[str, Any], *, designate_gui: bool = False) -> bytes:
    """Encode a serve_run_payload, optionally naming the GUI's own Operator."""
    if type(designate_gui) is not bool:
        raise TypeError("designate_gui must be a bool")
    if payload.get("command") != "run" or "gui_operator" in payload:
        raise ValueError("expected a run payload without gui_operator")
    if not designate_gui:
        return encode_ndjson(payload) + b"\n"
    line = encode_ndjson({**payload, "gui_operator": "vehicle-sil-gui"})
    # The launcher counts bytes before LF. Omit the optional designation only
    # when adding it would make an otherwise valid command too long.
    if len(line) > MAX_COMMAND_LINE:
        plain = encode_ndjson(payload)
        if len(plain) <= MAX_COMMAND_LINE:
            line = plain
    return line + b"\n"


def serve_run_command(
    request: str | os.PathLike | None = None,
    timeline: str | os.PathLike | None = None,
    command_id: int | None = None,
    *,
    intent: Mapping[str, Any] | None = None,
    peer: str | None = None,
    initial_inputs: Mapping[str, Union[bool, int, float]] | None = None,
) -> bytes:
    """Builds the NDJSON `run` command written to `vehicle_sil_launch serve` stdin."""
    payload = serve_run_payload(
        request,
        timeline,
        command_id,
        intent=intent,
        peer=peer,
        initial_inputs=initial_inputs,
    )
    return _encode_serve_run(payload)


def serve_prepare_command(
    *,
    variant: str | None = None,
    disable: Sequence[str] = (),
    enable: Sequence[str] = (),
    manual: Sequence[str] = (),
    command_id: int | None = None,
) -> bytes:
    """Builds the NDJSON `prepare` command written to `vehicle_sil_launch serve` stdin."""
    payload: dict[str, object] = {"command": "prepare"}
    if variant is not None:
        payload["variant"] = variant
    if disable:
        payload["disable"] = list(disable)
    if enable:
        payload["enable"] = list(enable)
    if manual:
        payload["manual"] = list(manual)
    if command_id is not None:
        payload["id"] = validate_command_id(command_id)
    return encode_ndjson(payload) + b"\n"


def serve_run_scenario_payload(
    *,
    run_id: str | None = None,
    command_id: int | None = None,
    scenario: str | os.PathLike | None = None,
    yaml: str | None = None,
    case: str | None = None,
    params: Mapping[str, Any] | None = None,
    cli_params: Mapping[str, str] | None = None,
    files_beside: str | os.PathLike | None = None,
) -> dict[str, Any]:
    """Builds the dict payload for an Events v4 `run_scenario` command."""
    if (scenario is None) == (yaml is None):
        raise ValueError("pass exactly one of scenario or yaml")
    payload: dict[str, Any] = {"command": "run_scenario"}
    if run_id is not None:
        if not isinstance(run_id, str) or not run_id:
            raise ValueError("run_id must be a non-empty string")
        payload["run"] = run_id
    if command_id is not None:
        payload["id"] = validate_command_id(command_id)
    if scenario is not None:
        scenario_path = os.fspath(scenario)
        if not isinstance(scenario_path, str):
            raise TypeError("scenario must be a str or PathLike[str]")
        if not scenario_path:
            raise ValueError("scenario must be a non-empty path")
        payload["scenario"] = scenario_path
    else:
        assert yaml is not None
        if not isinstance(yaml, str):
            raise TypeError("yaml must be a str")
        if not yaml:
            raise ValueError("yaml must be a non-empty string")
        payload["yaml"] = yaml
    if case is not None:
        if not isinstance(case, str):
            raise TypeError("case must be a str")
        if not case:
            raise ValueError("case must be a non-empty string")
        payload["case"] = case
    if params is not None:
        if not isinstance(params, Mapping):
            raise TypeError("params must be a mapping")
        payload["params"] = dict(params)
    if cli_params is not None:
        if not isinstance(cli_params, Mapping):
            raise TypeError("cli_params must be a mapping")
        cli_map: dict[str, str] = {}
        for k, v in cli_params.items():
            if not isinstance(k, str) or not k:
                raise ValueError("cli_params keys must be non-empty strings")
            if not isinstance(v, str):
                raise TypeError("cli_params values must be strings")
            cli_map[k] = v
        payload["cli_params"] = cli_map
    if files_beside is not None:
        beside_path = os.fspath(files_beside)
        if not isinstance(beside_path, str):
            raise TypeError("files_beside must be a str or PathLike[str]")
        if not beside_path:
            raise ValueError("files_beside must be a non-empty path")
        payload["files_beside"] = beside_path
    return payload


def serve_run_scenario_command(
    *,
    run_id: str | None = None,
    command_id: int | None = None,
    scenario: str | os.PathLike | None = None,
    yaml: str | None = None,
    case: str | None = None,
    params: Mapping[str, Any] | None = None,
    cli_params: Mapping[str, str] | None = None,
    files_beside: str | os.PathLike | None = None,
) -> bytes:
    """Builds the NDJSON `run_scenario` command written to `vehicle_sil_launch` stdin."""
    payload = serve_run_scenario_payload(
        run_id=run_id,
        command_id=command_id,
        scenario=scenario,
        yaml=yaml,
        case=case,
        params=params,
        cli_params=cli_params,
        files_beside=files_beside,
    )
    return encode_ndjson(payload) + b"\n"


def request_text(intent: Mapping[str, Any]) -> str:
    """The text of the request file for a validated run intent."""
    return json.dumps({REQUEST_VERSION_KEY: REQUEST_VERSION, **intent}, ensure_ascii=False, allow_nan=False, indent=2) + "\n"


def write_request_file(intent: Mapping[str, Any], *, prefix: str = "vehicle-sil-gui-request-") -> Path:
    """A new request file for this run or check, readable by this user only."""
    try:
        data = request_text(intent).encode("utf-8")
    except UnicodeEncodeError:
        raise InvalidRequest(
            "invalid-field",
            "a text of the request is not valid Unicode (it has a lone surrogate such as \\ud800): "
            "send the text as UTF-8",
        ) from None
    fd, name = tempfile.mkstemp(prefix=prefix, suffix=".json")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise
    return Path(name)


def write_scenario_file(yaml_text: str, *, prefix: str = "vehicle-sil-serve-scenario-") -> Path:
    """A new temporary YAML scenario file readable by this user only."""
    if not isinstance(yaml_text, str):
        raise TypeError("yaml must be a str")
    try:
        data = yaml_text.encode("utf-8")
    except UnicodeEncodeError:
        raise InvalidRequest(
            "invalid-field",
            "scenario YAML text is not valid Unicode (it has a lone surrogate such as \\ud800): "
            "send the text as UTF-8",
        ) from None
    fd, name = tempfile.mkstemp(prefix=prefix, suffix=".yaml")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise
    return Path(name)
